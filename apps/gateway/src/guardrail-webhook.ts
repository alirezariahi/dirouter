/**
 * Custom webhook guardrail (card 39.2): any logic of the customer's own, as a guardrail.
 *
 * The gateway POSTs the text of the stage to the policy's URL, signed like DiRouter's other
 * customer webhooks, and the endpoint answers with a decision:
 *
 *   { "decision": "allow" }
 *   { "decision": "block", "message": "optional text for the client" }
 *   { "decision": "replace", "segments": ["new text", null, …] }   one entry per segment sent
 *   { "decision": "replace", "text": "new text" }                  only when one segment was sent
 *
 * Headers: `x-dirouter-timestamp`, `x-dirouter-delivery` and `x-dirouter-signature`
 * (`v1=` HMAC-SHA256 in hex of `<timestamp>.<delivery>.<body>` with the policy's secret).
 *
 * The URL was checked against the outbound address policy when the policy was saved, and the
 * request leaves through `tenantFetch`, which refuses private addresses at connect time outside
 * development and test (SSRF) and never follows a redirect. The caller bounds the call by the
 * policy's timeout; any error, a non-2xx status or an answer that is not a decision is a failure,
 * settled by the policy's fail mode.
 */
import { createHmac, randomUUID } from 'node:crypto';

import type { GuardrailEvalStage, WebhookConfig } from '@dirouter/contracts';
import type { ExternalVerdict } from '@dirouter/contracts/guardrail-engine';

import { type FetchLike, GuardrailServiceError, readCapped } from './guardrail-external.js';

/** Largest answer read from a webhook; the connection is dropped once an answer is larger. */
const MAX_ANSWER = 1_048_576;

export interface WebhookCall {
  config: WebhookConfig;
  secret: string | undefined;
  policyId: string;
  stage: GuardrailEvalStage;
  segments: readonly string[];
  context: {
    requestId: string;
    organizationId?: string | undefined;
    projectId?: string | undefined;
    virtualKeyId?: string | undefined;
    /** The tool a `tool_call` or `tool_result` text belongs to. */
    tool?: string | undefined;
    /** On `tool_call`: each call's name and whole arguments (JSON text), text or not. */
    toolCalls?: readonly { name: string; arguments: string }[] | undefined;
  };
  fetch: FetchLike;
  signal: AbortSignal;
  now?: () => number;
}

/** The signature headers of a delivery (the scheme of DiRouter's customer webhooks). */
export function signedHeaders(
  body: string,
  secret: string | undefined,
  deliveryId: string,
  nowMs: number,
): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    'content-type': 'application/json',
    'user-agent': 'DiRouter-Guardrail/1',
    'x-dirouter-timestamp': timestamp,
    'x-dirouter-delivery': deliveryId,
    ...(secret
      ? {
          'x-dirouter-signature': `v1=${createHmac('sha256', secret)
            .update(`${timestamp}.${deliveryId}.${body}`)
            .digest('hex')}`,
        }
      : {}),
  };
}

/** Reads a webhook's answer into a verdict; throws when it is not a valid decision. */
export function webhookVerdict(answer: unknown, segments: readonly string[]): ExternalVerdict {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer))
    throw new GuardrailServiceError('webhook: the answer is not a JSON object');
  const a = answer as Record<string, unknown>;
  const message =
    typeof a.message === 'string' && a.message.trim() !== ''
      ? a.message.trim().slice(0, 500)
      : undefined;
  switch (a.decision) {
    case 'allow':
      return { flagged: false };
    case 'block':
      return { flagged: true, categories: ['webhook'], ...(message ? { message } : {}) };
    case 'replace': {
      if (Array.isArray(a.segments)) {
        if (a.segments.length !== segments.length)
          throw new GuardrailServiceError(
            `webhook: "segments" has ${String(a.segments.length)} entries, ${String(segments.length)} were sent`,
          );
        const replacements = a.segments.map((s) => {
          if (s === null || s === undefined) return undefined;
          if (typeof s !== 'string')
            throw new GuardrailServiceError('webhook: every segment must be a string or null');
          return s;
        });
        return { flagged: true, categories: ['webhook'], replacements };
      }
      if (typeof a.text === 'string') {
        if (segments.length !== 1)
          throw new GuardrailServiceError(
            'webhook: "text" replaces a single segment; answer with "segments"',
          );
        return { flagged: true, categories: ['webhook'], replacements: [a.text] };
      }
      throw new GuardrailServiceError('webhook: a replace decision needs "segments" or "text"');
    }
    default:
      throw new GuardrailServiceError('webhook: "decision" must be allow, block or replace');
  }
}

export async function callWebhook(call: WebhookCall): Promise<ExternalVerdict> {
  // A webhook is always signed (the control plane gives every one a secret): one without a
  // secret is never called unsigned, it is a failure settled by the fail mode.
  if (!call.secret) throw new GuardrailServiceError('webhook: the policy has no signing secret');
  const deliveryId = randomUUID();
  const body = JSON.stringify({
    id: deliveryId,
    type: 'guardrail.check',
    policyId: call.policyId,
    stage: call.stage,
    requestId: call.context.requestId,
    ...(call.context.organizationId ? { organizationId: call.context.organizationId } : {}),
    ...(call.context.projectId ? { projectId: call.context.projectId } : {}),
    ...(call.context.virtualKeyId ? { virtualKeyId: call.context.virtualKeyId } : {}),
    ...(call.context.tool ? { tool: call.context.tool } : {}),
    ...(call.context.toolCalls?.length
      ? {
          toolCalls: call.context.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments })),
        }
      : {}),
    segments: call.segments.map((text) => ({ text })),
    text: call.segments.filter((s) => s !== '').join('\n'),
  });
  const response = await call.fetch(call.config.url, {
    method: 'POST',
    headers: signedHeaders(body, call.secret, deliveryId, call.now?.() ?? Date.now()),
    body,
    signal: call.signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new GuardrailServiceError(`webhook answered ${String(response.status)}`, response.status);
  }
  const text = await readCapped(response, 'webhook', MAX_ANSWER);
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new GuardrailServiceError('webhook: the answer is not JSON');
  }
  return webhookVerdict(answer, call.segments);
}
