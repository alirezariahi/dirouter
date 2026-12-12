/**
 * Writing an answer to the client as a stream (card 4.9): SSE framing per inbound API, heartbeats,
 * the commit of the response on the first byte (a failure before it may fall back to another
 * target, one after it ends the stream with an error event), stream guardrails, and aborting the
 * upstream attempts when the client goes away.
 */
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CanonicalUsage,
  GuardrailHit,
  GuardrailPolicy,
  InboundApi,
} from '@dirouter/contracts';
import type { ExternalVerdict } from '@dirouter/contracts/guardrail-engine';
import { estimateUsage } from '@dirouter/model-catalog';
import {
  type ClassifiedError,
  type adapterForProvider,
  classifyNetworkError,
} from '@dirouter/providers';
import type { AttemptResult, Candidate } from '@dirouter/routing';
import {
  AnthropicStreamEncoder,
  GeminiInboundStreamEncoder,
  OpenAIStreamEncoder,
  ResponsesStreamEncoder,
  SSE_HEARTBEAT,
  SseParser,
} from '@dirouter/translator';
import type { FastifyReply } from 'fastify';

import { StreamAssembler } from './cache.js';
import type { StreamToolCallGuard } from './guardrail-pipeline.js';
import { MAX_HELD_ANSWER, StreamGuardrailBuffer } from './guardrails.js';
import type { ProxyDeps } from './proxy-deps.js';
import { withStreamCost } from './request-cost.js';
import { type callUpstream, UpstreamTimeout } from './upstream.js';

export interface StreamOutcome {
  usage: CanonicalUsage;
  /** Provider gave no usage and the value was estimated with the tokenizer. */
  usageEstimated: boolean;
  ttftMs: number;
  /** Complete response rebuilt from the stream; present only for a clean, unmodified stream. */
  response?: CanonicalResponse | undefined;
  /** What the provider said, for `previous_response_id` continuation (set even when guarded). */
  conversation?: CanonicalResponse | undefined;
  /** The whole answer as the provider streamed it, before stream guardrails (body capture). */
  assembled?: CanonicalResponse | undefined;
  /** The service tier the provider reported on the stream (card 31.5). */
  serviceTier?: string | undefined;
}

/** What one upstream attempt produced: a JSON answer, or a stream already written to the client. */
export type Outcome =
  | {
      kind: 'json';
      response: CanonicalResponse & { usage: CanonicalUsage };
      usageEstimated: boolean;
    }
  | { kind: 'stream'; result: StreamOutcome };

function replayEvents(response: CanonicalResponse): CanonicalStreamEvent[] {
  const events: CanonicalStreamEvent[] = [
    { type: 'start', id: response.id, model: response.model, created: response.created },
  ];
  response.content.forEach((part, index) => {
    if (part.type === 'text' && part.text)
      events.push({ type: 'text_delta', index, text: part.text });
    else if (part.type === 'reasoning' && part.text)
      events.push({ type: 'reasoning_delta', index, text: part.text });
    else if (part.type === 'tool_call') {
      events.push({ type: 'tool_call_start', index, id: part.id, name: part.name });
      if (part.arguments)
        events.push({ type: 'tool_call_delta', index, argumentsDelta: part.arguments });
    }
    events.push({ type: 'content_end', index });
  });
  events.push({
    type: 'finish',
    finishReason: response.finishReason,
    ...(response.rawFinishReason ? { rawFinishReason: response.rawFinishReason } : {}),
  });
  return events;
}

export function streamEncoderFor(
  api: InboundApi,
  canonical: CanonicalRequest,
  includeUsage: boolean,
):
  | OpenAIStreamEncoder
  | AnthropicStreamEncoder
  | GeminiInboundStreamEncoder
  | ResponsesStreamEncoder {
  if (api === 'gemini.generate') return new GeminiInboundStreamEncoder({ model: canonical.model });
  if (api === 'openai.responses')
    return new ResponsesStreamEncoder({ model: canonical.model, tools: canonical.tools });
  if (api === 'anthropic.messages') return new AnthropicStreamEncoder({ model: canonical.model });
  return new OpenAIStreamEncoder({ model: canonical.model, includeUsage });
}

/**
 * A cached answer replayed to a streaming client as a real SSE stream, never a JSON body
 * (card 13.1), with its cost on the last usage-carrying event when the client asked (card 36.5).
 */
export function sendReplayedStream(
  reply: FastifyReply,
  api: InboundApi,
  canonical: CanonicalRequest,
  cached: CanonicalResponse,
  includeUsage: boolean,
  cachedCost: string | undefined,
): void {
  const encoder = streamEncoderFor(api, canonical, includeUsage);
  let body = '';
  for (const ev of replayEvents(cached)) body += encoder.push(ev);
  if (encoder.usage === undefined && cached.usage)
    body += encoder.push({ type: 'usage', usage: cached.usage });
  body += cachedCost === undefined ? encoder.end() : withStreamCost(encoder.end(), cachedCost);
  void reply
    .header('content-type', 'text/event-stream; charset=utf-8')
    .header('cache-control', 'no-cache')
    .header('x-accel-buffering', 'no')
    .status(200)
    .send(body);
}

/**
 * Client disconnect → abort all attempts and upstream. The drain deadline of a shutdown (card 5.8)
 * cancels the remaining requests the same way.
 */
export function abortOnDisconnect(
  reply: FastifyReply,
  lifecycle: ProxyDeps['lifecycle'],
): AbortController {
  const clientGone = new AbortController();
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) clientGone.abort(new Error('client disconnected'));
  });
  // Drain deadline reached: remaining requests are cancelled like a client disconnect.
  const onShutdown = () => {
    clientGone.abort(new Error('gateway shutting down'));
  };
  lifecycle?.signal.addEventListener('abort', onShutdown, { once: true });
  reply.raw.once('close', () => lifecycle?.signal.removeEventListener('abort', onShutdown));
  return clientGone;
}

/** What a stream cut after its first byte had consumed, to be billed (see CommittedFailure). */
export interface CommittedSpend {
  usage: CanonicalUsage;
  /** The provider sent no usage before the cut: estimated from the request and the text streamed. */
  usageEstimated: boolean;
  serviceTier?: string | undefined;
}

/**
 * A failure after the response was committed to the client: no fallback is possible. Bytes went
 * out, so the provider generated (and bills) them: `spent` is what the stream consumed up to the
 * cut, charged like a finished answer. Unset when a guardrail withheld the answer, which is not
 * charged on any path.
 */
export class CommittedFailure extends Error {
  spent?: CommittedSpend | undefined;
  constructor(readonly classified: ClassifiedError) {
    super(classified.message);
  }
}

/** The client's connection closed while the stream was still being written. */
class ClientGone extends Error {
  constructor() {
    super('client disconnected');
  }
}

export async function pipeStream(
  api: InboundApi,
  canonical: CanonicalRequest,
  candidate: Candidate,
  decoder: ReturnType<ReturnType<typeof adapterForProvider>['createStreamDecoder']>,
  call: Awaited<ReturnType<typeof callUpstream>>,
  reply: FastifyReply,
  opts: {
    includeUsage: boolean;
    /** What the caller is charged for this usage; set when the client asked for it (card 36.5). */
    cost?: (usage: CanonicalUsage, serviceTier: string | undefined) => string;
    started: number;
    requestId: string;
    heartbeatMs: number;
    draining: () => boolean;
    shuttingDown: () => boolean;
    /** Headers added when the stream starts (the routing explanation, card 32.7). */
    extraHeaders?: () => Record<string, string>;
    guardrails?: readonly GuardrailPolicy[];
    /** Makes the model calls of moderation and classifier policies on the held answer. */
    judge?: (
      policies: readonly GuardrailPolicy[],
      text: string,
    ) => Promise<ReadonlyMap<string, ExternalVerdict>>;
    /** Called once the stream ends with the response guardrail hits and unknown policies. */
    onGuardrails?: (result: {
      hits: readonly GuardrailHit[];
      unknown: readonly GuardrailPolicy[];
    }) => void;
    /** Holds each tool call until it is complete and checks its arguments (card 39.3). */
    toolGuard?: StreamToolCallGuard | undefined;
    /** Hedging: claims the client response for this attempt; false when another one owns it. */
    claim?: () => boolean;
  },
): Promise<AttemptResult<Outcome>> {
  const encoder = streamEncoderFor(api, canonical, opts.includeUsage);
  const streamGuard = new StreamGuardrailBuffer(opts.guardrails ?? []);
  const parser = new SseParser();
  const raw = reply.raw;
  // Kept in state because it is changed inside the commit closure.
  const state = { committed: false, ttftMs: 0 };
  // Output text for estimating usage when upstream does not send it.
  const output: string[] = [];
  // Rebuilds the full response so a clean stream can be cached and replayed (card 13.1).
  const assembler = new StreamAssembler();
  const collect = (ev: CanonicalStreamEvent) => {
    assembler.push(ev);
    if (ev.type === 'text_delta') output.push(ev.text);
    else if (ev.type === 'reasoning_delta' && ev.text) output.push(ev.text);
    else if (ev.type === 'tool_call_start') output.push(ev.name, ' ');
    else if (ev.type === 'tool_call_delta') output.push(ev.argumentsDelta);
  };
  let heartbeat: NodeJS.Timeout | undefined;
  let lastTextIndex = 0;
  // Events a whole-answer guardrail is still holding (see `holdWhole` below).
  const held: CanonicalStreamEvent[] = [];
  /**
   * What a stream cut after its first byte consumed: the provider's usage when it already sent
   * it, otherwise the request's input plus the output generated so far (what the client received
   * and what a guardrail still held), estimated with the tokenizer.
   */
  const spent = (): CommittedSpend => {
    if (encoder.usage)
      return { usage: encoder.usage, usageEstimated: false, serviceTier: decoder.serviceTier };
    const pending = held.flatMap((ev) =>
      ev.type === 'text_delta' || ev.type === 'reasoning_delta'
        ? [ev.text ?? '']
        : ev.type === 'tool_call_delta'
          ? [ev.argumentsDelta]
          : [],
    );
    return {
      usage: estimateUsage(canonical, [...output, ...pending].join('')),
      usageEstimated: true,
      serviceTier: decoder.serviceTier,
    };
  };

  // A destroyed socket emits 'close' but never 'drain'; once it closed nothing more is written.
  let closed = false;
  const onClose = () => {
    closed = true;
  };
  raw.once('close', onClose);
  const gone = () => closed || raw.destroyed;
  /**
   * Writes to the client and, when its buffer is full, waits for it to drain. The wait also ends
   * when the connection closes or fails, or the attempt is aborted: a client that went away never
   * drains, and waiting for it would hold the request open for good (its concurrency slots, its
   * wallet hold, its usage event). A client gone during the wait ends the stream as a cut.
   */
  const write = async (text: string) => {
    if (text === '' || gone()) return;
    if (raw.write(text)) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        raw.off('drain', done);
        raw.off('close', done);
        raw.off('error', done);
        call.signal.removeEventListener('abort', done);
        resolve();
      };
      raw.once('drain', done);
      raw.once('close', done);
      raw.once('error', done);
      call.signal.addEventListener('abort', done, { once: true });
      if (gone() || call.signal.aborted) done();
    });
    if (gone()) throw new ClientGone();
  };
  /** A write whose failure changes nothing: a heartbeat, or the error event of a stream that ends. */
  const writeQuietly = (text: string) => write(text).catch(() => undefined);
  const commit = () => {
    // Hedged requests: only one attempt may write to the client; a loser stops here, before a
    // single byte is sent, and is reported as an ordinary (uncommitted) failure.
    if (opts.claim && !opts.claim()) throw new Error('superseded by another hedged attempt');
    state.committed = true;
    state.ttftMs = Date.now() - opts.started;
    reply.hijack();
    // Global headers (x-request-id, x-dirouter-instance) must also remain in the stream.
    const base = Object.fromEntries(
      Object.entries(reply.getHeaders()).filter(
        (e): e is [string, string | number | string[]] => e[1] !== undefined,
      ),
    );
    raw.writeHead(200, {
      ...base,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: opts.draining() ? 'close' : 'keep-alive',
      'x-accel-buffering': 'no',
      // The client's own id when it sent one (request-id.ts), set with the request's headers.
      'x-request-id': base['x-request-id'] ?? opts.requestId,
      'x-dirouter-model': candidate.model.slug,
      'x-dirouter-provider': candidate.provider.slug,
      ...opts.extraHeaders?.(),
    });
    heartbeat = setInterval(() => {
      void writeQuietly(encoder instanceof AnthropicStreamEncoder ? encoder.ping() : SSE_HEARTBEAT);
    }, opts.heartbeatMs);
    heartbeat.unref();
  };

  const blockStream = async (message: string): Promise<never> => {
    if (!state.committed) commit();
    await write(encoder.push({ type: 'error', code: 'content_filter', message }));
    raw.end();
    throw new CommittedFailure({
      class: 'content_filter',
      retryable: false,
      fallbackAllowed: false,
      message,
    });
  };
  // Releases the text the stream guardrail is still holding back. It runs before every non-text
  // event: once a block is closed or the finish event is out, the client formats have no place
  // left for that text (an Anthropic block cannot be reopened, OpenAI already sent finish_reason).
  const releaseHeld = async (final = false) => {
    if (!streamGuard.active) return;
    const pending = streamGuard.pendingJudgement(final);
    if (pending && opts.judge)
      streamGuard.setVerdicts(await opts.judge(pending.policies, pending.text));
    const tail = streamGuard.finish(final);
    if (tail.blocked) await blockStream(tail.blocked);
    if (tail.text === '') return;
    if (!state.committed) commit();
    streamGuard.observe(tail.text);
    await write(encoder.push({ type: 'text_delta', index: lastTextIndex, text: tail.text }));
  };
  // A blocking policy that judges the whole answer (json_schema, moderation, a classifier):
  // every event is held, not only text, and replayed in order once the full answer passed.
  // Releasing anything earlier would let text in a later block (Anthropic citations, text after a
  // tool call) reach the client without the verdict.
  const holdWhole = streamGuard.holdsWholeAnswer;
  let heldChars = 0;
  const emit = async (ev: CanonicalStreamEvent) => {
    if (!state.committed) commit();
    collect(ev);
    if (ev.type === 'text_delta') streamGuard.observe(ev.text);
    await write(encoder.push(ev));
  };
  const replayHeld = async () => {
    // The chunk policies (redaction, secrets) run first, one text block at a time, so the calls
    // below (webhooks, services, judges) only ever see the text they left (cards 39.1 to 39.5).
    const guarded: CanonicalStreamEvent[] = [];
    for (let i = 0; i < held.length;) {
      const ev = held[i];
      if (!ev) break;
      if (ev.type !== 'text_delta') {
        guarded.push(ev);
        i++;
        continue;
      }
      let block = '';
      let j = i;
      for (
        let next = held[j];
        next?.type === 'text_delta' && next.index === ev.index;
        next = held[++j]
      )
        block += next.text;
      const checked = streamGuard.guardBlock(block);
      if (checked.blocked) await blockStream(checked.blocked);
      guarded.push({ type: 'text_delta', index: ev.index, text: checked.text });
      i = j;
    }
    held.length = 0;
    const text = guarded.map((ev) => (ev.type === 'text_delta' ? ev.text : '')).join('');
    const external = streamGuard.externalPolicies;
    if (external.length > 0 && opts.judge && text.length <= MAX_HELD_ANSWER)
      streamGuard.setVerdicts(await opts.judge(external, text));
    const verdict = streamGuard.judgeWhole(text);
    if (verdict.blocked) await blockStream(verdict.blocked);
    if (verdict.replaced !== undefined) {
      // A webhook or a service rewrote the answer (cards 39.1 and 39.2): its text goes out once,
      // in place of the first text block, and the other events keep their order.
      let sent = false;
      for (const ev of guarded) {
        if (ev.type !== 'text_delta') await emit(ev);
        else if (!sent) {
          sent = true;
          const replaced = streamGuard.guardBlock(verdict.replaced);
          if (replaced.blocked) await blockStream(replaced.blocked);
          if (replaced.text !== '')
            await emit({ type: 'text_delta', index: ev.index, text: replaced.text });
        }
      }
      return;
    }
    for (const ev of guarded) if (ev.type !== 'text_delta' || ev.text !== '') await emit(ev);
  };
  /**
   * Forwards one canonical event; returns the error when upstream failed before any byte was sent.
   * A tool call goes through the tool guard first (card 39.3), which holds it until it is complete.
   */
  const forward = async (ev: CanonicalStreamEvent): Promise<ClassifiedError | undefined> => {
    const toolGuard = opts.toolGuard;
    if (!toolGuard?.handles(ev)) return forwardEvent(ev);
    const guarded = await toolGuard.push(ev);
    if (guarded.blocked) await blockStream(guarded.blocked);
    for (const next of guarded.events) {
      const failed = await forwardEvent(next);
      if (failed) return failed;
    }
    return undefined;
  };
  const forwardEvent = async (ev: CanonicalStreamEvent): Promise<ClassifiedError | undefined> => {
    if (ev.type === 'error') {
      // Adapters name the failure in the event code; anything unknown is a server error.
      const classified: ClassifiedError = /overload/i.test(ev.code)
        ? { class: 'overloaded', retryable: true, fallbackAllowed: true, message: ev.message }
        : ev.code === 'rate_limit'
          ? { class: 'rate_limit', retryable: true, fallbackAllowed: true, message: ev.message }
          : ev.code === 'timeout'
            ? { class: 'timeout', retryable: true, fallbackAllowed: true, message: ev.message }
            : ev.code === 'bad_request'
              ? {
                  class: 'bad_request',
                  retryable: false,
                  fallbackAllowed: false,
                  message: ev.message,
                }
              : { class: 'server', retryable: true, fallbackAllowed: true, message: ev.message };
      if (!state.committed) return classified;
      await write(encoder.push(ev));
      throw new CommittedFailure(classified);
    }
    if (holdWhole) {
      // Headers and heartbeats go out at once so the client does not time out while it waits.
      if (!state.committed) commit();
      if (ev.type === 'text_delta') {
        heldChars += ev.text.length;
        if (heldChars > MAX_HELD_ANSWER)
          await blockStream(
            'Response blocked: the answer is too long to be checked by the guardrails',
          );
      }
      held.push(ev);
      return undefined;
    }
    // Cross-chunk response redaction (card 15.1): text deltas are buffered briefly so a match
    // split across two SSE events is still caught before it reaches the client.
    if (streamGuard.active && ev.type === 'text_delta') {
      collect(ev);
      lastTextIndex = ev.index;
      const guarded = streamGuard.push(ev.text);
      if (guarded.blocked) await blockStream(guarded.blocked);
      if (!state.committed) commit();
      if (guarded.text !== '') {
        streamGuard.observe(guarded.text);
        await write(encoder.push({ ...ev, text: guarded.text }));
      }
      return undefined;
    }
    if (ev.type !== 'usage') await releaseHeld();
    if (!state.committed) commit();
    collect(ev);
    if (ev.type === 'text_delta') streamGuard.observe(ev.text);
    await write(encoder.push(ev));
    return undefined;
  };

  try {
    const body = call.response.body;
    if (!body) throw new Error('empty upstream body');
    for await (const chunk of body) {
      call.touch();
      // Binary upstream framing (AWS event stream) is decoded by the adapter itself.
      const events = decoder.feedChunk
        ? decoder.feedChunk(chunk as Uint8Array)
        : parser.feed(chunk as Uint8Array).flatMap((event) => decoder.push(event));
      for (const ev of events) {
        const failed = await forward(ev);
        if (failed) return { ok: false, error: failed };
      }
    }
    const rest = decoder.feedChunk
      ? (decoder.flushChunks?.() ?? [])
      : parser.flush().flatMap((event) => decoder.push(event));
    for (const ev of rest) {
      const failed = await forward(ev);
      if (failed) return { ok: false, error: failed };
    }
    if (opts.toolGuard) {
      const tail = await opts.toolGuard.flush();
      if (tail.blocked) await blockStream(tail.blocked);
      for (const ev of tail.events) {
        const failed = await forwardEvent(ev);
        if (failed) return { ok: false, error: failed };
      }
    }
    if (holdWhole) await replayHeld();
    else await releaseHeld(true);
    if (streamGuard.active)
      opts.onGuardrails?.({ hits: streamGuard.hits, unknown: streamGuard.unknown });
    // Monitored policies (card 39.4) judge the answer as the client received it, on the side:
    // their calls never delay the end of the stream.
    if (streamGuard.observing) {
      const monitor = streamGuard.monitorJudgement();
      const judge = opts.judge;
      void (async () => {
        const verdicts = monitor && judge ? await judge(monitor.policies, monitor.text) : undefined;
        opts.onGuardrails?.(streamGuard.finishMonitor(verdicts));
      })().catch(() => undefined);
    }
    if (!state.committed) commit();
    const usageEstimated = encoder.usage === undefined;
    const usage = encoder.usage ?? estimateUsage(canonical, output.join(''));
    if (usageEstimated) await write(encoder.push({ type: 'usage', usage }));
    // The last usage-carrying event of the stream also carries the cost (card 36.5).
    await write(
      opts.cost
        ? withStreamCost(encoder.end(), opts.cost(usage, decoder.serviceTier))
        : encoder.end(),
    );
    raw.end();
    const assembled = assembler.result(usage);
    return {
      ok: true,
      value: {
        kind: 'stream',
        result: {
          usage,
          usageEstimated,
          ttftMs: state.ttftMs,
          // Never cache text that a stream guardrail rewrote: a replay would skip that guardrail.
          ...(streamGuard.active ? {} : { response: assembled }),
          ...(api === 'openai.responses' ? { conversation: assembled } : {}),
          assembled,
          ...(decoder.serviceTier ? { serviceTier: decoder.serviceTier } : {}),
        },
      },
    };
  } catch (error) {
    if (error instanceof CommittedFailure) {
      raw.end();
      // A guardrail block is not charged, as a withheld JSON answer is not.
      if (error.classified.class !== 'content_filter') error.spent ??= spent();
      throw error;
    }
    if (state.committed) {
      // Upstream cut (or the client gone) after bytes were sent: standard error and end, no
      // fallback. The client may be gone, so that last write must not throw.
      const classified = classifyNetworkError(error, call.signal.reason instanceof UpstreamTimeout);
      await writeQuietly(
        encoder.push({
          type: 'error',
          code: classified.class,
          message: opts.shuttingDown()
            ? 'gateway shutting down, retry the request'
            : 'upstream stream interrupted',
        }),
      );
      raw.end();
      const failure = new CommittedFailure(classified);
      failure.spent = spent();
      throw failure;
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    raw.off('close', onClose);
  }
}
