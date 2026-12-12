/**
 * Elicitation, sampling and roots through the gateway (card 38.3).
 *
 * An upstream MCP server asks its client for input in one of two ways:
 *
 * - legacy (2025-11-25 and earlier): a JSON-RPC request (`elicitation/create`,
 *   `sampling/createMessage`, `roots/list`) on the SSE stream of the call, answered by a POSTed
 *   JSON-RPC response;
 * - modern (2026-07-28, "multi round-trip requests"): an `InputRequiredResult` whose
 *   `inputRequests` the client fulfils and sends back as `inputResponses` on a retry of the call,
 *   echoing the opaque `requestState`.
 *
 * Clients speak one of the two as well, so the gateway bridges all four combinations:
 *
 * | client \ server | legacy                                  | modern                             |
 * | --------------- | --------------------------------------- | ---------------------------------- |
 * | legacy          | request relayed on the call's SSE       | input requests asked over SSE, the |
 * |                 | stream, the answer POSTed upstream      | call retried upstream              |
 * | modern          | the call is held open, the client gets  | passed through; `requestState`     |
 * |                 | `input_required`, its retry resumes it  | sealed to the caller and the call  |
 *
 * Every `requestState` the client sees is sealed with MASTER_KEY and bound to the key, the endpoint
 * (/mcp or one virtual server), the method and the tool/prompt/resource name, with a short expiry,
 * and the gate ticket of a tool call's state is single-use across replicas (`TicketLedger`). The answer to a relayed request, or the
 * retry of a held call, may reach another replica: with Valkey the replicas relay them to the
 * replica that waits (pub/sub, one channel per replica).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';

import type { Keyring, Logger } from '@dirouter/shared';
import { decrypt, encrypt } from '@dirouter/shared';
import type { FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';

import type { ClientCapabilities, ClientProtocol } from './protocol.js';

export interface InputRequest {
  method: string;
  params?: Record<string, unknown>;
}
export type InputRequests = Record<string, InputRequest>;
export type InputAnswer =
  { result: Record<string, unknown> } | { error: { code: number; message: string } };
export type InputAnswers = Record<string, InputAnswer>;
/** Asks the caller for input; resolves with one answer per request key. */
export type Ask = (requests: InputRequests) => Promise<InputAnswers>;

/** What one call through the gateway knows about its caller (AsyncLocalStorage). */
export interface CallContext {
  protocol: ClientProtocol;
  /** How to ask the caller; absent means nobody can be asked (requests are declined). */
  ask?: Ask | undefined;
  /** A modern caller receives a modern upstream's `input_required` as it is. */
  passThroughInput: boolean;
  /** `inputResponses` and the upstream's own `requestState` of a retry, for the upstream. */
  retry?:
    | { inputResponses?: unknown; requestState?: string | undefined; ticket?: GateTicket }
    | undefined;
  /**
   * Set by a tool call that ended a round with the upstream's `input_required`: where its gate
   * pass waits for the retry, sealed into the state the client gets.
   */
  held?: GateTicket | undefined;
  /** Who the caller is, for per-user connections (card 38.1). */
  user?: { id?: string | undefined; token?: string | undefined } | undefined;
  /** The tool guardrails on what the round trips of a tool call carry (card 39.3). */
  guard?: InputGuard | undefined;
}

/**
 * Guardrails on the input round trips of a tool call: what the upstream asks the caller
 * (elicitation messages, sampling prompts) passes the `tool_result` stage, what the caller sends
 * back (form data, sampling results) the `tool_call` stage.
 */
export interface InputGuard {
  /** The requests that may go to the caller (possibly redacted), and answers for those that may not. */
  outgoing(requests: InputRequests): Promise<{ requests: InputRequests; refused: InputAnswers }>;
  /** The answers as they may go upstream: redacted, or a refusal in place of a blocked one. */
  incoming(answers: InputAnswers): Promise<InputAnswers>;
}

/** What goes upstream in place of an answer a guardrail blocked. */
export function blockedAnswer(answer: InputAnswer | InputRequest): InputAnswer {
  const elicitation =
    'method' in answer
      ? answer.method === 'elicitation/create'
      : 'result' in answer && 'action' in answer.result;
  if (elicitation) return { result: { action: 'decline' } };
  return { error: { code: -32003, message: 'Blocked by a guardrail' } };
}

const storage = new AsyncLocalStorage<CallContext>();
export const currentCall = (): CallContext | undefined => storage.getStore();
export const runInCall = <T>(context: CallContext, fn: () => T): T => storage.run(context, fn);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether the caller declared what `request` needs. */
export function canAsk(caps: ClientCapabilities, request: InputRequest): boolean {
  switch (request.method) {
    case 'elicitation/create': {
      const elicitation = caps.elicitation;
      if (!isObject(elicitation)) return false;
      const mode = request.params?.mode ?? 'form';
      const hasForm = 'form' in elicitation;
      const hasUrl = 'url' in elicitation;
      // An empty `elicitation: {}` (2025-06-18) means form mode only.
      if (mode === 'url') return hasUrl;
      return hasForm || !hasUrl;
    }
    case 'sampling/createMessage':
      return isObject(caps.sampling);
    case 'roots/list':
      return isObject(caps.roots);
    default:
      return false;
  }
}

/** The answer when the caller cannot be asked: a declined elicitation, otherwise an error. */
export function refusal(request: InputRequest): InputAnswer {
  if (request.method === 'elicitation/create') return { result: { action: 'decline' } };
  return {
    error: { code: -32601, message: `The MCP client does not support ${request.method}` },
  };
}

/** Asks only what the caller supports; everything else gets `refusal`. */
export async function askWithin(
  caps: ClientCapabilities,
  ask: Ask | undefined,
  requests: InputRequests,
): Promise<InputAnswers> {
  const supported: InputRequests = {};
  const answers: InputAnswers = {};
  for (const [key, request] of Object.entries(requests)) {
    if (ask && canAsk(caps, request)) supported[key] = request;
    else answers[key] = refusal(request);
  }
  if (Object.keys(supported).length > 0) Object.assign(answers, await (ask as Ask)(supported));
  return answers;
}

/** `inputResponses` for a modern server: results only (an error answer is left out). */
export function toInputResponses(answers: InputAnswers): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, answer] of Object.entries(answers))
    if ('result' in answer) out[key] = answer.result;
  return out;
}

/** A modern client's `inputResponses` as answers. */
export function fromInputResponses(value: unknown): InputAnswers {
  const out: InputAnswers = {};
  if (!isObject(value)) return out;
  for (const [key, result] of Object.entries(value)) if (isObject(result)) out[key] = { result };
  return out;
}

// ───────────── sealed request state ─────────────

const STATE_AAD = 'mcp-request-state';
/** How long a sealed state can be used for a retry. */
export const STATE_TTL_MS = 10 * 60_000;

/**
 * The gate pass of a tool call between two rounds of a modern upstream's `input_required` (card
 * 38.3): one logical call is admitted, approved and charged once, however many rounds it takes.
 */
export interface GateTicket {
  /** The pass, held on replica `n`. */
  p: string;
  n: string;
  /** Hash of the call's arguments: a retry must carry the same ones. */
  h: string;
  /** The approval the first round got, if it needed one. */
  a?: string | undefined;
  /** The logical call: the approval `a` was used by it, and by it alone. */
  c?: string | undefined;
}

const TICKET_KEY = 'dirouter:mcp-ticket:';
/** A used ticket is remembered past the life of any state that can carry it. */
const TICKET_KEEP_MS = STATE_TTL_MS + 60_000;

/**
 * Gate tickets are single-use (card 38.3): the first retry that carries one uses it, on whichever
 * replica it lands, and every later use of the same `requestState` is refused, so one round
 * resumes once and the approval and limits of a call are never replayed. Used tickets are
 * remembered in Valkey (`SET NX`), or in memory with a single replica and no Valkey.
 */
export class TicketLedger {
  readonly #local = new Map<string, number>();

  constructor(private readonly redis: () => Redis | undefined) {}

  /**
   * Uses ticket `id`: `ok` the first time, `used` after; `unavailable` when Valkey cannot say
   * (the retry is refused: a ticket is never honoured twice).
   */
  async use(id: string): Promise<'ok' | 'used' | 'unavailable'> {
    const redis = this.redis();
    if (redis) {
      try {
        const set = await redis.set(TICKET_KEY + id, '1', 'PX', TICKET_KEEP_MS, 'NX');
        return set === 'OK' ? 'ok' : 'used';
      } catch {
        return 'unavailable';
      }
    }
    const now = Date.now();
    // Kept in the order used, so with a fixed keep time the expired ones come first.
    for (const [used, until] of this.#local) {
      if (until > now) break;
      this.#local.delete(used);
    }
    if (this.#local.has(id)) return 'used';
    this.#local.set(id, now + TICKET_KEEP_MS);
    return 'ok';
  }
}

export type SealedState =
  /** A call held open on replica `node` (legacy upstream, modern client). */
  | { t: 'held'; node: string; x: string }
  /** A modern upstream's own state, carried for the retry, and the call's gate pass. */
  | { t: 'up'; u?: string | undefined; g?: GateTicket | undefined }
  /** Nothing to resume: the retry runs the call again (after a URL elicitation, say). */
  | { t: 'again' };

interface StateEnvelope {
  s: SealedState;
  k: string;
  /** The virtual server's id ('' on /mcp). */
  v: string;
  m: string;
  n: string;
  e: number;
}

/** What a state is bound to: the key, the endpoint (a virtual server's id, '' for /mcp) and the call. */
export interface StateBinding {
  keyId: string;
  endpoint: string;
  method: string;
  name: string;
}

export function sealState(keyring: Keyring, state: SealedState, bind: StateBinding): string {
  const envelope: StateEnvelope = {
    s: state,
    k: bind.keyId,
    v: bind.endpoint,
    m: bind.method,
    n: bind.name,
    e: Date.now() + STATE_TTL_MS,
  };
  return encrypt(keyring, JSON.stringify(envelope), STATE_AAD);
}

/**
 * The state of a retry, or undefined when it is forged, expired or from another call, key or
 * endpoint.
 */
export function openState(
  keyring: Keyring,
  value: string,
  bind: StateBinding,
): SealedState | undefined {
  try {
    const envelope = JSON.parse(decrypt(keyring, value, STATE_AAD)) as StateEnvelope;
    if (
      envelope.k !== bind.keyId ||
      envelope.v !== bind.endpoint ||
      envelope.m !== bind.method ||
      envelope.n !== bind.name
    )
      return undefined;
    if (envelope.e < Date.now()) return undefined;
    return envelope.s;
  } catch {
    return undefined;
  }
}

// ───────────── a call held open for a modern client ─────────────

export type Outcome =
  | { kind: 'final'; value: unknown }
  | { kind: 'error'; error: unknown }
  /** `x`: the id the call is held under again after a resume. */
  | { kind: 'input'; requests: InputRequests; x?: string };

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A call that may stop to ask its caller for input. `next()` resolves with its first outcome: the
 * result, an error, or the requests it waits on; `provide()` answers them and resolves with the
 * outcome after that.
 */
export class PendingCall {
  #next = deferred<Outcome>();
  #answer: Deferred<InputAnswers> | undefined;
  #done = false;

  constructor(run: (ask: Ask) => Promise<unknown>) {
    void run(this.#ask).then(
      (value) => {
        this.#settle({ kind: 'final', value });
      },
      (error: unknown) => {
        this.#settle({ kind: 'error', error });
      },
    );
  }

  get done(): boolean {
    return this.#done;
  }

  #settle(outcome: Outcome): void {
    this.#done = true;
    this.#next.resolve(outcome);
  }

  readonly #ask: Ask = (requests) => {
    const answer = deferred<InputAnswers>();
    this.#answer = answer;
    this.#next.resolve({ kind: 'input', requests });
    return answer.promise;
  };

  next(): Promise<Outcome> {
    return this.#next.promise;
  }

  provide(answers: InputAnswers): Promise<Outcome> {
    const answer = this.#answer;
    if (!answer) return this.#next.promise;
    this.#answer = undefined;
    this.#next = deferred<Outcome>();
    answer.resolve(answers);
    return this.#next.promise;
  }

  /** The caller never came back: the upstream call ends with an error. */
  abandon(reason: string): void {
    this.#answer?.reject(new Error(reason));
    this.#answer = undefined;
  }
}

// ───────────── relay between replicas ─────────────

/** A JSON-RPC error as it crosses replicas. */
export class RelayedError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Wire =
  | { t: 'answer'; id: string; keyId: string; answer: InputAnswer }
  | { t: 'resume'; x: string; keyId: string; answers: InputAnswers; reply: string; corr: string }
  | { t: 'release'; p: string; keyId: string; reply: string; corr: string }
  | { t: 'outcome'; corr: string; outcome: WireOutcome };
type WireOutcome =
  | { kind: 'final'; value: unknown }
  | { kind: 'error'; code: number; message: string; data?: unknown }
  | { kind: 'input'; requests: InputRequests; x?: string };

const CHANNEL = 'mcp:relay:';
/** How long a held call or a relayed request waits for its caller, by default. */
export const INPUT_WAIT_MS = 5 * 60_000;
const ID_PREFIX = 'dr~';

export interface InputRelayOptions {
  instance: string;
  logger: Logger;
  redis?: Redis | undefined;
  /** How long a held call or a relayed request waits for its caller. */
  waitMs?: number;
  /** Turns an error into a JSON-RPC code and message for another replica. */
  describe: (error: unknown) => { code: number; message: string; data?: unknown };
  /**
   * Gives back gate pass `p` of key `keyId` held on this replica: a later round of its call was
   * resumed on another replica, which admitted it there (card 38.3).
   */
  onRelease?: ((p: string, keyId: string) => void) | undefined;
}

/** How long a replica waits for another to give back a held pass before it goes on anyway. */
const RELEASE_WAIT_MS = 2_000;

export class InputRelay {
  readonly node: string;
  readonly #waiters = new Map<
    string,
    { keyId: string; resolve: (a: InputAnswer) => void; timer: NodeJS.Timeout }
  >();
  readonly #held = new Map<string, { call: PendingCall; keyId: string; timer: NodeJS.Timeout }>();
  readonly #replies = new Map<
    string,
    { resolve: (o: Outcome) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }
  >();
  #subscriber: Redis | undefined;
  #started: Promise<void> | undefined;
  readonly #waitMs: number;

  constructor(private readonly options: InputRelayOptions) {
    const safe = options.instance.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 40);
    this.node = `${safe}-${randomBytes(4).toString('hex')}`;
    this.#waitMs = options.waitMs ?? INPUT_WAIT_MS;
  }

  /** Subscribes this replica's channel (once, lazily); without Valkey everything stays local. */
  start(): Promise<void> {
    const redis = this.options.redis;
    if (!redis) return Promise.resolve();
    this.#started ??= (async () => {
      // Its own connection (a subscriber can do nothing else), which waits for Valkey to come up and
      // subscribes again after a reconnect, whatever the options of the shared one.
      const subscriber = redis.duplicate({
        enableOfflineQueue: true,
        maxRetriesPerRequest: null,
        autoResubscribe: true,
      });
      subscriber.on('error', () => undefined);
      this.#subscriber = subscriber;
      subscriber.on('message', (_channel: string, raw: string) => {
        void this.#onWire(raw);
      });
      await subscriber.subscribe(CHANNEL + this.node);
    })().catch((error: unknown) => {
      this.options.logger.warn({ err: error }, 'MCP relay subscription failed');
      // The next call tries again.
      this.#subscriber?.disconnect();
      this.#started = undefined;
    });
    return this.#started;
  }

  close(): void {
    for (const { timer } of this.#waiters.values()) clearTimeout(timer);
    for (const { timer, call } of this.#held.values()) {
      clearTimeout(timer);
      call.abandon('gateway shutting down');
    }
    for (const { timer, reject } of this.#replies.values()) {
      clearTimeout(timer);
      reject(new RelayedError(-32603, 'gateway shutting down'));
    }
    this.#waiters.clear();
    this.#held.clear();
    this.#replies.clear();
    this.#subscriber?.disconnect();
  }

  async #publish(node: string, wire: Wire): Promise<boolean> {
    const redis = this.options.redis;
    if (!redis) return false;
    const receivers = await redis.publish(CHANNEL + node, JSON.stringify(wire)).catch(() => 0);
    return receivers > 0;
  }

  async #onWire(raw: string): Promise<void> {
    let wire: Wire;
    try {
      wire = JSON.parse(raw) as Wire;
    } catch {
      return;
    }
    if (wire.t === 'answer') this.#answerLocal(wire.id, wire.keyId, wire.answer);
    else if (wire.t === 'outcome') {
      const reply = this.#replies.get(wire.corr);
      if (!reply) return;
      this.#replies.delete(wire.corr);
      clearTimeout(reply.timer);
      reply.resolve(fromWire(wire.outcome));
    } else if (wire.t === 'release') {
      this.options.onRelease?.(wire.p, wire.keyId);
      await this.#publish(wire.reply, {
        t: 'outcome',
        corr: wire.corr,
        outcome: { kind: 'final', value: null },
      });
    } else {
      let outcome: WireOutcome;
      try {
        outcome = this.#toWire(await this.#resumeLocal(wire.x, wire.keyId, wire.answers));
      } catch (error) {
        const { code, message, data } = this.options.describe(error);
        outcome = { kind: 'error', code, message, ...(data !== undefined ? { data } : {}) };
      }
      await this.#publish(wire.reply, { t: 'outcome', corr: wire.corr, outcome });
    }
  }

  #toWire(outcome: Outcome): WireOutcome {
    if (outcome.kind !== 'error') return outcome;
    const { code, message, data } = this.options.describe(outcome.error);
    return { kind: 'error', code, message, ...(data !== undefined ? { data } : {}) };
  }

  // Legacy clients: a request on the call's SSE stream, its answer POSTed to any replica.

  /** A JSON-RPC id for a request to the caller; it names the replica that waits for the answer. */
  newRequestId(): string {
    return `${ID_PREFIX}${this.node}~${randomUUID()}`;
  }

  /** Waits for the answer to request `id` (an error answer once the wait is over). */
  wait(id: string, keyId: string): Promise<InputAnswer> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        resolve({ error: { code: -32001, message: 'The MCP client did not answer in time' } });
      }, this.#waitMs);
      timer.unref();
      this.#waiters.set(id, { keyId, resolve, timer });
    });
  }

  #answerLocal(id: string, keyId: string, answer: InputAnswer): boolean {
    const waiter = this.#waiters.get(id);
    // Only the key the request went to may answer it.
    if (!waiter || waiter.keyId !== keyId) return false;
    this.#waiters.delete(id);
    clearTimeout(waiter.timer);
    waiter.resolve(answer);
    return true;
  }

  /** Delivers a client's answer to whichever replica asked; false when nobody waits for it. */
  async deliver(id: string, keyId: string, answer: InputAnswer): Promise<boolean> {
    if (!id.startsWith(ID_PREFIX)) return false;
    const node = id.slice(ID_PREFIX.length).split('~', 1)[0] ?? '';
    if (node === this.node) return this.#answerLocal(id, keyId, answer);
    return this.#publish(node, { t: 'answer', id, keyId, answer });
  }

  // Modern clients: a held call, resumed by the client's retry on any replica.

  /** Keeps `call` until its caller retries; returns the id the sealed state carries. */
  hold(call: PendingCall, keyId: string): string {
    const x = randomUUID();
    const timer = setTimeout(() => {
      this.#held.delete(x);
      call.abandon('The MCP client did not retry the request in time');
    }, this.#waitMs);
    timer.unref();
    this.#held.set(x, { call, keyId, timer });
    return x;
  }

  async #resumeLocal(x: string, keyId: string, answers: InputAnswers): Promise<Outcome> {
    const held = this.#held.get(x);
    if (!held || held.keyId !== keyId)
      throw new RelayedError(
        -32602,
        'The request state is no longer valid; send the request again',
      );
    // One retry resumes the call; a second retry with the same state finds nothing.
    this.#held.delete(x);
    clearTimeout(held.timer);
    const outcome = await held.call.provide(answers);
    // It asks again: held under a new id, so the previous state cannot resume it twice.
    if (outcome.kind === 'input') return { ...outcome, x: this.hold(held.call, keyId) };
    return outcome;
  }

  /** Answers a held call (here or on its replica) and returns what it does next. */
  async resume(node: string, x: string, keyId: string, answers: InputAnswers): Promise<Outcome> {
    if (node === this.node) return this.#resumeLocal(x, keyId, answers);
    await this.start();
    const corr = randomUUID();
    const outcome = new Promise<Outcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#replies.delete(corr);
        reject(new RelayedError(-32603, 'The replica holding the request did not answer'));
      }, this.#waitMs);
      timer.unref();
      this.#replies.set(corr, { resolve, reject, timer });
    });
    const sent = await this.#publish(node, {
      t: 'resume',
      x,
      keyId,
      answers,
      reply: this.node,
      corr,
    });
    if (!sent) {
      const reply = this.#replies.get(corr);
      this.#replies.delete(corr);
      if (reply) clearTimeout(reply.timer);
      throw new RelayedError(
        -32602,
        'The request state is no longer valid; send the request again',
      );
    }
    return outcome;
  }

  /**
   * Asks replica `node` to give back gate pass `p` of key `keyId`, and waits for it (at most
   * RELEASE_WAIT_MS): its slots are free again before this replica admits the next round. A
   * replica that is gone holds nothing any more.
   */
  async release(node: string, p: string, keyId: string): Promise<void> {
    if (node === this.node) {
      this.options.onRelease?.(p, keyId);
      return;
    }
    if (!this.options.redis) return;
    await this.start();
    const corr = randomUUID();
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#replies.delete(corr);
        resolve();
      }, RELEASE_WAIT_MS);
      timer.unref();
      this.#replies.set(corr, {
        resolve: () => {
          resolve();
        },
        reject: () => {
          resolve();
        },
        timer,
      });
    });
    const sent = await this.#publish(node, { t: 'release', p, keyId, reply: this.node, corr });
    if (!sent) {
      const reply = this.#replies.get(corr);
      this.#replies.delete(corr);
      if (reply) clearTimeout(reply.timer);
      return;
    }
    await done;
  }
}

function fromWire(outcome: WireOutcome): Outcome {
  if (outcome.kind !== 'error') return outcome;
  return { kind: 'error', error: new RelayedError(outcome.code, outcome.message, outcome.data) };
}

// ───────────── legacy clients: requests on the call's SSE stream ─────────────

/**
 * The answer to a legacy client's POST, switched to an SSE stream the first time the call needs
 * to ask it something; the final response then ends the stream.
 */
export class SseClientChannel {
  #streaming = false;

  constructor(
    private readonly reply: FastifyReply,
    private readonly relay: InputRelay,
    private readonly keyId: string,
    private readonly headers: Record<string, string>,
  ) {}

  get streaming(): boolean {
    return this.#streaming;
  }

  #write(message: unknown): void {
    this.reply.raw.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  }

  readonly ask: Ask = async (requests) => {
    if (!this.#streaming) {
      this.#streaming = true;
      await this.relay.start();
      this.reply.hijack();
      this.reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
        ...this.headers,
      });
    }
    const answers: InputAnswers = {};
    // One at a time, as a legacy server would ask.
    for (const [key, request] of Object.entries(requests)) {
      const id = this.relay.newRequestId();
      const answer = this.relay.wait(id, this.keyId);
      this.#write({ jsonrpc: '2.0', id, method: request.method, params: request.params ?? {} });
      answers[key] = await answer;
    }
    return answers;
  };

  finish(response: unknown): void {
    this.#write(response);
    this.reply.raw.end();
  }
}
