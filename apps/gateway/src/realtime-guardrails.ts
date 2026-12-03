/**
 * Guardrails on realtime sessions (card 30.5, review fix): the text a client sends over the
 * session goes through the key's `request` and `tool_result` policies before the provider sees it.
 *
 * - `session.update`: the session's `instructions`;
 * - `conversation.item.create`: a message item's text parts, and a `function_call_output` item's
 *   `output` (a tool result, so the `tool_result` stage too);
 * - `response.create`: the response's `instructions` and its `input` items, read like the above.
 *
 * A block answers the client with an `error` event and drops the event; a redaction rewrites the
 * event before it is relayed. Audio is not text and is not checked, and neither are the provider's
 * answers: response-stage policies do not apply to realtime sessions.
 *
 * Only the policies that run locally are applied: a realtime event is relayed as it arrives and
 * cannot wait for a call. A session is therefore refused when an enforced policy that would check
 * this text needs a call that is a platform baseline (or an organization's copy of one) or fails
 * closed: it cannot be honoured, and it must not be skipped. A fail-open policy of the
 * organization's own that needs a call is skipped, as its fail mode allows, and logged.
 */
import {
  type CanonicalRequest,
  type GuardrailPolicy,
  serviceFailMode,
  stageCovers,
} from '@dirouter/contracts';
import {
  evaluateGuardrails,
  type GuardrailResult,
  injectionClassifier,
  needsCall,
} from '@dirouter/contracts/guardrail-engine';

/** Stages a realtime client's text goes through. */
const STAGES = ['request', 'tool_result'] as const;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Policies that check a realtime client's text. */
export function realtimePolicies(policies: readonly GuardrailPolicy[]): GuardrailPolicy[] {
  return policies.filter((p) => p.enabled && STAGES.some((stage) => stageCovers(p.stage, stage)));
}

/**
 * Enforced policies that need a call a realtime session cannot make and may not skip: platform
 * baseline policies and fail-closed ones. A session with any of them is refused.
 */
export function realtimeUncheckable(policies: readonly GuardrailPolicy[]): GuardrailPolicy[] {
  return realtimePolicies(policies).filter((p) => {
    if (p.mode === 'monitor' || !needsCall(p)) return false;
    const failMode =
      p.type === 'prompt_injection'
        ? (injectionClassifier(p.config)?.failMode ?? 'open')
        : serviceFailMode(p.type, p.config);
    return failMode === 'closed' || p.baseline === true || p.baselineOf !== undefined;
  });
}

interface Slot {
  get(): string;
  set(value: string): void;
  tool: boolean;
}

function textSlot(holder: Json, field: string, tool: boolean, out: Slot[]): void {
  if (typeof holder[field] !== 'string') return;
  out.push({
    get: () => holder[field] as string,
    set: (value) => {
      holder[field] = value;
    },
    tool,
  });
}

/** The text of a conversation item: a message's text parts, or a function call's output. */
function itemSlots(item: unknown, out: Slot[]): void {
  if (!isObject(item)) return;
  if (item.type === 'function_call_output') {
    textSlot(item, 'output', true, out);
    return;
  }
  if (!Array.isArray(item.content)) return;
  for (const part of item.content as unknown[])
    if (isObject(part)) {
      // `input_text`, `text` and the like carry `text`; `audio` parts only a `transcript`.
      textSlot(part, 'text', false, out);
      textSlot(part, 'transcript', false, out);
    }
}

/** The text a client event carries for the guardrails, writable in place. */
export function realtimeSlots(event: Json): Slot[] {
  const out: Slot[] = [];
  switch (event.type) {
    case 'session.update':
      if (isObject(event.session)) textSlot(event.session, 'instructions', false, out);
      break;
    case 'conversation.item.create':
      itemSlots(event.item, out);
      break;
    case 'response.create':
      if (isObject(event.response)) {
        textSlot(event.response, 'instructions', false, out);
        if (Array.isArray(event.response.input))
          for (const item of event.response.input as unknown[]) itemSlots(item, out);
      }
      break;
    default:
      break;
  }
  return out;
}

export interface RealtimeGuard {
  /** The event a policy blocks, with the client-facing message. */
  blocked?: { message: string; policy: GuardrailPolicy };
  /** The event was rewritten in place (a redaction). */
  changed: boolean;
  /** Each stage's outcome, for logs and statistics. */
  results: { stage: (typeof STAGES)[number]; result: GuardrailResult }[];
}

/** Runs the local `request` and `tool_result` policies on a client event, in place. */
export function guardRealtimeEvent(
  policies: readonly GuardrailPolicy[],
  event: Json,
): RealtimeGuard {
  const guard: RealtimeGuard = { changed: false, results: [] };
  const slots = realtimeSlots(event);
  if (slots.length === 0 || policies.length === 0) return guard;
  const parts = slots.map((slot) => ({ slot, part: { type: 'text' as const, text: slot.get() } }));
  const request: CanonicalRequest = {
    inboundApi: 'openai.responses',
    model: 'realtime',
    system: [],
    messages: parts.map(({ slot, part }) =>
      slot.tool
        ? {
            role: 'tool' as const,
            content: [{ type: 'tool_result' as const, toolCallId: 'realtime', content: [part] }],
          }
        : { role: 'user' as const, content: [part] },
    ),
    stream: false,
  };
  for (const stage of STAGES) {
    if (stage === 'tool_result' && !slots.some((s) => s.tool)) continue;
    // Without verdicts the engine leaves out what needs a call: only local policies apply.
    const result = evaluateGuardrails(policies, { stage, request });
    guard.results.push({ stage, result });
    if (result.blocked) {
      guard.blocked = result.blocked;
      return guard;
    }
  }
  for (const { slot, part } of parts)
    if (part.text !== slot.get()) {
      slot.set(part.text);
      guard.changed = true;
    }
  return guard;
}
