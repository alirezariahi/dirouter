/**
 * The guardrail pipeline of a chat request and of an MCP tool call: which stages run where, in
 * what order, and what is recorded.
 *
 * - Chat request: the `request` stage, then `tool_result` on the tool results the client sends
 *   back (card 39.3), before routing.
 * - Chat answer (plain, cached or streamed): `response`, then `tool_call` on the arguments of the
 *   tool calls the model asks for, before the client sees them. A streamed tool call is held until
 *   its block ends, then released checked (and redacted) or the stream is stopped.
 * - MCP `tools/call`: `tool_call` on the arguments before they are forwarded, `tool_result` on what
 *   the server returned before it goes back to the client (and so to its model).
 *
 * Within a stage the policies that run locally go first; the ones that make a call (moderation,
 * classifiers, services, webhooks, judges) run after them, on the text they left, so a secret
 * redacted by a local policy never reaches a third-party service. Hits are logged (ids, actions
 * and counts, never text), counted in the guardrail statistics (card 39.4) and reported as
 * metrics.
 */
import {
  type CanonicalRequest,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type GuardrailEvalStage,
  type GuardrailHit,
  type GuardrailPolicy,
  stageCovers,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import {
  argumentTargets,
  evaluateGuardrails,
  externalPolicies,
  type GuardrailResult,
  guardrailSegments,
  policiesFor,
} from '@dirouter/contracts/guardrail-engine';
import type { FastifyRequest } from 'fastify';

import { externalVerdicts } from './classifiers.js';
import type { LoadedConfig } from './config-store.js';
import { hitCounts, recordGuardrailStats } from './guardrail-stats.js';
import { MAX_HELD_ANSWER } from './guardrails.js';
import type { ProxyDeps } from './proxy-deps.js';

export interface GuardContext {
  req: FastifyRequest;
  deps: ProxyDeps;
  requestId: string;
  key: Pick<VirtualKeyConfig, 'id' | 'organizationId' | 'projectId'>;
  /** The policies that apply to the key (`policiesFor`). */
  policies: readonly GuardrailPolicy[];
}

export function guardContext(
  req: FastifyRequest,
  deps: ProxyDeps,
  requestId: string,
  key: GuardContext['key'],
  policies: readonly GuardrailPolicy[],
): GuardContext {
  return { req, deps, requestId, key, policies };
}

/** Whether any enabled policy runs at a stage. */
export function covers(policies: readonly GuardrailPolicy[], stage: GuardrailEvalStage): boolean {
  return policies.some((p) => p.enabled && stageCovers(p.stage, stage));
}

/**
 * Logs the hits of a stage (policy ids, actions and counts, never the text), reports policies of
 * a type this gateway does not enforce, and counts the hits in the statistics.
 */
export function reportStage(
  ctx: Pick<GuardContext, 'deps' | 'requestId' | 'key' | 'policies'>,
  stage: GuardrailEvalStage,
  result: {
    hits: readonly GuardrailHit[];
    unknown: readonly GuardrailPolicy[];
    blocked?: { policy: GuardrailPolicy } | undefined;
  },
): void {
  const { deps, requestId } = ctx;
  if (result.hits.length > 0) {
    deps.logger.info(
      {
        requestId,
        stage,
        guardrails: result.hits.map((hit) => ({
          policyId: hit.policyId,
          type: hit.type,
          action: hit.action,
          matches: hit.matches,
          ...(hit.monitor ? { monitor: true } : {}),
        })),
      },
      'guardrail hits',
    );
    const byId = new Map(ctx.policies.map((p) => [p.id, p]));
    const counts = hitCounts(result.hits, result.blocked?.policy.id);
    recordGuardrailStats(
      deps.stateRedis,
      [...counts].flatMap(([policyId, c]) => {
        const policy = byId.get(policyId);
        return policy ? [{ organizationId: ctx.key.organizationId, policy, stage, counts: c }] : [];
      }),
      deps.logger,
    );
  }
  for (const policy of result.unknown) {
    deps.metrics?.guardrailUnknown(policy.type);
    deps.logger.warn(
      { requestId, stage, policyId: policy.id, type: policy.type },
      'guardrail policy of an unknown type was not enforced',
    );
  }
}

const merge = (a: GuardrailResult, b: GuardrailResult): GuardrailResult => ({
  hits: [...a.hits, ...b.hits],
  redactions: a.redactions + b.redactions,
  unknown: [...a.unknown, ...b.unknown],
  ...(a.replaced || b.replaced ? { replaced: [...(a.replaced ?? []), ...(b.replaced ?? [])] } : {}),
  ...(b.blocked ? { blocked: b.blocked } : a.blocked ? { blocked: a.blocked } : {}),
});

/** The tool calls an answer asks for: name and arguments. */
const toolCallsOf = (response: CanonicalResponse) =>
  response.content.flatMap((p) =>
    p.type === 'tool_call' ? [{ name: p.name, arguments: p.arguments }] : [],
  );

/**
 * One stage: local policies, then the calls on the text they left and the verdicts. Rewrites the
 * request or response in place (redaction, replacement) and returns what happened.
 */
export async function runStage(
  ctx: GuardContext,
  stage: GuardrailEvalStage,
  input: { request?: CanonicalRequest; response?: CanonicalResponse },
  opts: {
    estimatedInputTokens?: number;
    /**
     * What `judge` and `topic` policies read. A function is read after the local policies ran, so
     * it sees their redactions (a secret a local policy masked never reaches the judge).
     */
    focus?: string | (() => string | undefined);
    tool?: string;
  } = {},
): Promise<GuardrailResult> {
  const policies = ctx.policies.filter((p) => p.enabled && stageCovers(p.stage, stage));
  if (policies.length === 0) return { hits: [], redactions: 0, unknown: [] };
  const calling = new Set(externalPolicies(policies, stage).map((p) => p.id));
  const local = policies.filter((p) => !calling.has(p.id));
  const remote = policies.filter((p) => calling.has(p.id));
  let result = evaluateGuardrails(local, {
    stage,
    ...input,
    ...(opts.estimatedInputTokens !== undefined
      ? { estimatedInputTokens: opts.estimatedInputTokens }
      : {}),
  });
  if (!result.blocked && remote.length > 0) {
    const focus = typeof opts.focus === 'function' ? opts.focus() : opts.focus;
    const verdicts = await externalVerdicts(
      ctx.req,
      ctx.deps,
      remote,
      stage,
      guardrailSegments({ stage, ...input }),
      {
        organizationId: ctx.key.organizationId,
        projectId: ctx.key.projectId,
        virtualKeyId: ctx.key.id,
        ...(focus !== undefined ? { focus } : {}),
        ...(opts.tool !== undefined ? { tool: opts.tool } : {}),
        // The calls themselves (name and whole arguments, as the local policies left them):
        // arguments without any text still reach a webhook, a service or a judge.
        ...(stage === 'tool_call' && input.response
          ? { toolCalls: toolCallsOf(input.response) }
          : {}),
      },
    );
    result = merge(
      result,
      evaluateGuardrails(remote, {
        stage,
        ...input,
        ...(opts.estimatedInputTokens !== undefined
          ? { estimatedInputTokens: opts.estimatedInputTokens }
          : {}),
        external: verdicts,
      }),
    );
  }
  reportStage(ctx, stage, result);
  return result;
}

/** Text of the latest user message: what `judge` and `topic` policies read on a request. */
export function latestUserText(request: CanonicalRequest): string | undefined {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i];
    if (message?.role !== 'user') continue;
    const text = message.content
      .map((p) => (p.type === 'text' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
    if (text !== '') return text;
  }
  return undefined;
}

const toolNames = (names: Iterable<string>) => [...new Set(names)].join(',') || undefined;

/** Request guardrails of a chat request, then the tool results it carries (card 39.3). */
export async function guardChatRequest(
  ctx: GuardContext,
  request: CanonicalRequest,
  estimatedInputTokens: number,
): Promise<GuardrailResult> {
  // Read after the local policies redacted the request, never before.
  const first = await runStage(
    ctx,
    'request',
    { request },
    { estimatedInputTokens, focus: () => latestUserText(request) },
  );
  if (first.blocked || !covers(ctx.policies, 'tool_result')) return first;
  const results = request.messages.flatMap((m) =>
    m.content.flatMap((p) => (p.type === 'tool_result' ? [p.toolCallId] : [])),
  );
  if (results.length === 0) return first;
  const names = new Map<string, string>();
  for (const m of request.messages)
    for (const p of m.content) if (p.type === 'tool_call') names.set(p.id, p.name);
  const tool = toolNames(results.flatMap((id) => names.get(id) ?? []));
  return merge(first, await runStage(ctx, 'tool_result', { request }, tool ? { tool } : {}));
}

/** Response guardrails of an answer, then the arguments of the tool calls it asks for. */
export async function guardChatResponse(
  ctx: GuardContext,
  response: CanonicalResponse,
): Promise<GuardrailResult> {
  const first = await runStage(ctx, 'response', { response });
  if (first.blocked || !covers(ctx.policies, 'tool_call')) return first;
  const calls = response.content.flatMap((p) => (p.type === 'tool_call' ? [p.name] : []));
  if (calls.length === 0) return first;
  const tool = toolNames(calls);
  return merge(first, await runStage(ctx, 'tool_call', { response }, tool ? { tool } : {}));
}

/**
 * Tool calls of a streamed answer (card 39.3): the start and argument deltas of a call are held
 * until its block ends, then the whole arguments go through the `tool_call` stage and are released
 * as one delta, redacted where a policy redacts; a block stops the stream. Arguments are useless
 * to a client until they are complete, so holding them costs nothing.
 */
export class StreamToolCallGuard {
  readonly #pending = new Map<
    number,
    {
      start: Extract<CanonicalStreamEvent, { type: 'tool_call_start' }>;
      args: string;
      size: number;
    }
  >();

  constructor(private readonly ctx: GuardContext) {}

  /** A guard when some policy checks tool calls, otherwise undefined. */
  static for(ctx: GuardContext): StreamToolCallGuard | undefined {
    return covers(ctx.policies, 'tool_call') ? new StreamToolCallGuard(ctx) : undefined;
  }

  /** Whether this event goes through `push` rather than straight to the client. */
  handles(ev: CanonicalStreamEvent): boolean {
    switch (ev.type) {
      case 'tool_call_start':
        return true;
      case 'tool_call_delta':
      case 'content_end':
        return this.#pending.has(ev.index);
      case 'finish':
        return this.#pending.size > 0;
      default:
        return false;
    }
  }

  /** The events to send in place of `ev`, or the block message. */
  async push(
    ev: CanonicalStreamEvent,
  ): Promise<{ events: CanonicalStreamEvent[]; blocked?: string }> {
    if (ev.type === 'tool_call_start') {
      this.#pending.set(ev.index, { start: ev, args: '', size: 0 });
      return { events: [] };
    }
    if (ev.type === 'tool_call_delta') {
      const held = this.#pending.get(ev.index);
      if (!held) return { events: [ev] };
      held.size += ev.argumentsDelta.length;
      if (held.size > MAX_HELD_ANSWER)
        return {
          events: [],
          blocked: 'Response blocked: the tool call is too long to be checked by the guardrails',
        };
      held.args += ev.argumentsDelta;
      return { events: [] };
    }
    if (ev.type === 'content_end') {
      const released = await this.#release(ev.index);
      return released.blocked ? released : { events: [...released.events, ev] };
    }
    if (ev.type === 'finish') {
      const released = await this.flush();
      return released.blocked ? released : { events: [...released.events, ev] };
    }
    return { events: [ev] };
  }

  /** Releases every call still held (a stream that ended without closing its blocks). */
  async flush(): Promise<{ events: CanonicalStreamEvent[]; blocked?: string }> {
    const events: CanonicalStreamEvent[] = [];
    for (const index of [...this.#pending.keys()].sort((a, b) => a - b)) {
      const released = await this.#release(index);
      if (released.blocked) return released;
      events.push(...released.events);
    }
    return { events };
  }

  async #release(index: number): Promise<{ events: CanonicalStreamEvent[]; blocked?: string }> {
    const held = this.#pending.get(index);
    if (!held) return { events: [] };
    this.#pending.delete(index);
    const part = {
      type: 'tool_call' as const,
      id: held.start.id,
      name: held.start.name,
      arguments: held.args,
    };
    const response: CanonicalResponse = {
      id: 'stream',
      model: 'stream',
      content: [part],
      finishReason: 'tool_calls',
      created: 0,
    };
    const result = await runStage(this.ctx, 'tool_call', { response }, { tool: held.start.name });
    if (result.blocked) {
      this.ctx.deps.metrics?.reject('guardrail', result.blocked.policy.type);
      return { events: [], blocked: result.blocked.message };
    }
    return {
      events: [
        held.start,
        ...(part.arguments !== ''
          ? [{ type: 'tool_call_delta' as const, index, argumentsDelta: part.arguments }]
          : []),
      ],
    };
  }
}

// ───────────── MCP gateway ─────────────

/** The `tools/call` of the MCP gateway, guarded: what `McpGateway` calls around the upstream. */
export type McpToolGuard = (
  input: {
    req: FastifyRequest;
    key: VirtualKeyConfig;
    config: LoadedConfig;
    /** The tool's upstream name, `<server>__<tool>` (also when a virtual server aliases it). */
    tool: string;
    /**
     * Told when a policy blocks: at `tool_call` the call was not forwarded (the gateway refuses it
     * without a charge), at `tool_result` the tool ran but its result is withheld.
     */
    blocked?: (block: { stage: 'tool_call' | 'tool_result'; policyId: string }) => void;
    /** Only this stage (the other one ran, or runs, on its own); both by default. */
    stage?: 'tool_call' | 'tool_result';
  },
  args: Record<string, unknown>,
  forward: (args: Record<string, unknown>) => Promise<unknown>,
) => Promise<unknown>;

/** An MCP tool result that tells the client (and its model) the guardrail stopped the call. */
const blockedToolResult = (message: string) => ({
  content: [{ type: 'text', text: message }],
  isError: true,
});

type McpContent = Record<string, unknown> & { type?: unknown; text?: unknown; resource?: unknown };

/**
 * The text an MCP tool result carries, as canonical tool-result parts that write back into the
 * result: text items, the text of embedded resources, and every string in `structuredContent`.
 */
function mcpResultRequest(result: Record<string, unknown>): {
  request: CanonicalRequest;
  writeBack: () => Record<string, unknown>;
} {
  const content = Array.isArray(result.content)
    ? (structuredClone(result.content) as McpContent[])
    : [];
  const parts: { type: 'text'; text: string }[] = [];
  const writers: (() => void)[] = [];
  for (const item of content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      const part = { type: 'text' as const, text: item.text };
      parts.push(part);
      writers.push(() => {
        item.text = part.text;
      });
    } else if (item.type === 'resource' && typeof item.resource === 'object' && item.resource) {
      const resource = item.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') {
        const part = { type: 'text' as const, text: resource.text };
        parts.push(part);
        writers.push(() => {
          resource.text = part.text;
        });
      }
    }
  }
  let structured =
    result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : undefined;
  if (structured !== undefined) {
    const targets = argumentTargets(
      () => structured as string,
      (value) => {
        structured = value;
      },
    );
    for (const target of targets) {
      const part = { type: 'text' as const, text: target.get() };
      parts.push(part);
      writers.push(() => {
        if (part.text !== target.get()) target.set(part.text);
      });
    }
  }
  const request: CanonicalRequest = {
    inboundApi: 'openai.chat',
    model: 'mcp',
    system: [],
    messages: [
      { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'mcp', content: parts }] },
    ],
    stream: false,
  };
  return {
    request,
    writeBack: () => {
      for (const write of writers) write();
      const out: Record<string, unknown> = { ...result };
      if (Array.isArray(result.content)) out.content = content;
      if (structured !== undefined) {
        try {
          out.structuredContent = JSON.parse(structured) as unknown;
        } catch {
          delete out.structuredContent;
        }
      }
      return out;
    },
  };
}

/**
 * The guard the MCP gateway calls around `tools/call` (card 39.3): the arguments through the
 * `tool_call` stage before they are forwarded, the result through `tool_result` before it is
 * returned. A block becomes a tool error result with the policy's message, so the client's model
 * learns the call was refused instead of reading what the tool returned.
 */
export function mcpToolGuard(deps: ProxyDeps): McpToolGuard {
  return async ({ req, key, config, tool, blocked, stage }, args, forward) => {
    const policies = policiesFor(config.snapshot.guardrails, key);
    const onCall = stage !== 'tool_result' && covers(policies, 'tool_call');
    const onResult = stage !== 'tool_call' && covers(policies, 'tool_result');
    if (!onCall && !onResult) return forward(args);
    const ctx = guardContext(req, deps, req.id, key, policies);
    let forwarded = args;
    if (onCall) {
      const part = {
        type: 'tool_call' as const,
        id: 'mcp',
        name: tool,
        arguments: JSON.stringify(args),
      };
      const response: CanonicalResponse = {
        id: 'mcp',
        model: 'mcp',
        content: [part],
        finishReason: 'tool_calls',
        created: 0,
      };
      const guard = await runStage(ctx, 'tool_call', { response }, { tool });
      if (guard.blocked) {
        deps.metrics?.reject('guardrail', guard.blocked.policy.type);
        blocked?.({ stage: 'tool_call', policyId: guard.blocked.policy.id });
        return blockedToolResult(guard.blocked.message);
      }
      if (guard.redactions > 0) forwarded = JSON.parse(part.arguments) as Record<string, unknown>;
    }
    const result = await forward(forwarded);
    if (!onResult || typeof result !== 'object' || result === null) return result;
    const { request, writeBack } = mcpResultRequest(result as Record<string, unknown>);
    const guard = await runStage(ctx, 'tool_result', { request }, { tool });
    if (guard.blocked) {
      deps.metrics?.reject('guardrail', guard.blocked.policy.type);
      blocked?.({ stage: 'tool_result', policyId: guard.blocked.policy.id });
      return blockedToolResult(guard.blocked.message);
    }
    return guard.redactions > 0 ? writeBack() : result;
  };
}
