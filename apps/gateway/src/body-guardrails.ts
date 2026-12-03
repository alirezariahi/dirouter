/**
 * Request guardrails (cards 15.1 and 23.1) for endpoints whose body is sent upstream as the client
 * wrote it rather than through the canonical chat request: the legacy `/v1/completions` (card
 * 30.4) and the lines of a batch (card 30.1). The same pipeline as chat runs on the body's text
 * (`guardChatRequest`): the `request` stage with local policies first and the calls (moderation,
 * classifiers, services, webhooks, judges) on the text they left, then the `tool_result` stage on
 * the tool results the body carries (card 39.3). A blocking policy refuses the request before
 * anything reaches a provider, redaction rewrites the text in the body itself, so the provider only
 * sees the redacted text, and the calls are counted in the organization's statistics.
 */
import type { CanonicalRequest, GuardrailPolicy, VirtualKeyConfig } from '@dirouter/contracts';
import { estimateRequestTokens, roughTokens } from '@dirouter/model-catalog';
import type { FastifyRequest } from 'fastify';

import type { LoadedConfig } from './config-store.js';
import { guardChatRequest, guardContext } from './guardrail-pipeline.js';
import { policiesFor } from './guardrails.js';
import type { ProxyDeps } from './proxy-deps.js';

/** One piece of prompt text in a request body, readable and writable in place. */
interface TextSlot {
  get(): string;
  set(value: string): void;
  /** The text is a tool result: what the tool with this call id returned. */
  toolCallId?: string;
}

/** Body fields that carry prompt text, in the OpenAI request shapes a batch line may use. */
const TEXT_FIELDS = ['system', 'instructions', 'messages', 'input', 'prompt', 'suffix'] as const;

/** The call id when `part` is a tool result: a `tool` message or a `function_call_output` item. */
function toolResultId(part: Record<string, unknown>): string | undefined {
  if (part.role === 'tool' && typeof part.tool_call_id === 'string') return part.tool_call_id;
  if (part.type === 'function_call_output' && typeof part.call_id === 'string') return part.call_id;
  return undefined;
}

function collect(
  holder: Record<string | number, unknown>,
  at: string | number,
  out: TextSlot[],
  toolCallId?: string,
) {
  const value = holder[at];
  if (typeof value === 'string') {
    out.push({
      get: () => holder[at] as string,
      set: (v) => {
        holder[at] = v;
      },
      ...(toolCallId !== undefined ? { toolCallId } : {}),
    });
    return;
  }
  if (!Array.isArray(value)) return;
  const list = value as unknown[];
  list.forEach((item, i) => {
    if (typeof item === 'string') {
      collect(list as unknown as Record<number, unknown>, i, out, toolCallId);
      return;
    }
    if (!item || typeof item !== 'object') return;
    const part = item as Record<string, unknown>;
    const tool = toolResultId(part) ?? toolCallId;
    // A content part (`text`, `input_text`) or a message / input item with its own content.
    if (typeof part.text === 'string') collect(part, 'text', out, tool);
    if (part.content !== undefined) collect(part, 'content', out, tool);
    // A Responses API tool result.
    if (part.type === 'function_call_output') collect(part, 'output', out, tool);
  });
}

/** Every prompt text of a request body (messages, input, prompt, suffix, instructions). */
export function bodyTextSlots(body: Record<string, unknown>): TextSlot[] {
  const out: TextSlot[] = [];
  for (const field of TEXT_FIELDS) collect(body, field, out);
  return out;
}

/** The tools a body's earlier turns called, by call id (chat `tool_calls`, Responses items). */
function toolNames(body: Record<string, unknown>): Map<string, string> {
  const names = new Map<string, string>();
  for (const field of ['messages', 'input'] as const) {
    const list = body[field];
    if (!Array.isArray(list)) continue;
    for (const item of list as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (entry.type === 'function_call' && typeof entry.call_id === 'string')
        names.set(entry.call_id, typeof entry.name === 'string' ? entry.name : '');
      if (!Array.isArray(entry.tool_calls)) continue;
      for (const call of entry.tool_calls as unknown[]) {
        const c = (call ?? {}) as { id?: unknown; function?: { name?: unknown } };
        if (typeof c.id === 'string')
          names.set(c.id, typeof c.function?.name === 'string' ? c.function.name : '');
      }
    }
  }
  return names;
}

export interface BodyGuardResult {
  /** The first body a policy blocks, with the client-facing message. */
  blocked?: { index: number; message: string; policy: GuardrailPolicy };
  redactions: number;
}

/** How many bodies have their guardrail calls made at once. */
const EXTERNAL_CONCURRENCY = 8;

/** A body as a canonical request, and how its text goes back into the body. */
function prepare(body: Record<string, unknown>): {
  request: CanonicalRequest;
  writeBack: () => void;
} {
  const slots = bodyTextSlots(body);
  const names = toolNames(body);
  const parts: { slot: TextSlot; part: { type: 'text'; text: string } }[] = [];
  const messages: CanonicalRequest['messages'] = [];
  // The calls the tool results answer, so the tool stage knows which tool a result is from.
  const calls = [...new Set(slots.flatMap((s) => (s.toolCallId ? [s.toolCallId] : [])))];
  if (calls.length > 0)
    messages.push({
      role: 'assistant',
      content: calls.map((id) => ({
        type: 'tool_call' as const,
        id,
        name: names.get(id) ?? '',
        arguments: '',
      })),
    });
  for (const slot of slots) {
    const part = { type: 'text' as const, text: slot.get() };
    parts.push({ slot, part });
    messages.push(
      slot.toolCallId !== undefined
        ? {
            role: 'tool',
            content: [{ type: 'tool_result', toolCallId: slot.toolCallId, content: [part] }],
          }
        : { role: 'user', content: [part] },
    );
  }
  return {
    request: {
      inboundApi: 'openai.chat',
      model: typeof body.model === 'string' ? body.model : '',
      system: [],
      messages,
      stream: false,
    },
    writeBack: () => {
      for (const { slot, part } of parts) if (part.text !== slot.get()) slot.set(part.text);
    },
  };
}

/**
 * Runs the key's request guardrails on each body, in place. Stops at the first blocked body.
 * Policies that make a call make it per body, billed to the key and counted in the organization's
 * statistics like the chat path's.
 */
export async function guardBodies(
  req: FastifyRequest,
  deps: ProxyDeps,
  config: LoadedConfig,
  key: VirtualKeyConfig,
  bodies: readonly Record<string, unknown>[],
): Promise<BodyGuardResult> {
  const policies = policiesFor(config.snapshot.guardrails, key);
  const result: BodyGuardResult = { redactions: 0 };
  if (policies.length === 0) return result;

  // A call of its own per body: its request id must not collide with another body's.
  const requestFor = (i: number): FastifyRequest =>
    bodies.length === 1
      ? req
      : (Object.create(req, { id: { value: `${req.id}-line-${String(i)}` } }) as FastifyRequest);

  for (let start = 0; start < bodies.length; start += EXTERNAL_CONCURRENCY) {
    const chunk = await Promise.all(
      bodies.slice(start, start + EXTERNAL_CONCURRENCY).map(async (body, j) => {
        const index = start + j;
        const line = requestFor(index);
        const { request, writeBack } = prepare(body);
        const guard = await guardChatRequest(
          guardContext(line, deps, line.id, key, policies),
          request,
          estimateRequestTokens(request, roughTokens),
        );
        if (!guard.blocked && guard.redactions > 0) writeBack();
        return { index, guard };
      }),
    );
    for (const { index, guard } of chunk) {
      if (guard.blocked) {
        deps.metrics?.reject('guardrail', guard.blocked.policy.type);
        return { ...result, blocked: { index, ...guard.blocked } };
      }
      result.redactions += guard.redactions;
    }
  }
  if (result.redactions > 0)
    deps.logger.info(
      { requestId: req.id, redactions: result.redactions },
      'guardrail redactions applied',
    );
  return result;
}
