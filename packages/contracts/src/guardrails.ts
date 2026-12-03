/**
 * Guardrail policies (card 15.1): rules evaluated on the request before routing or on the
 * response before it is sent back. Policies live in the config snapshot so the gateway evaluates
 * them without control-plane round trips.
 */
import { z } from 'zod';

/**
 * Where a policy runs. `request` and `response` are the prompt and the answer; `both` is the two.
 * The tool stages (card 39.3) look at tool use only: `tool_call` at the arguments of a tool call
 * the model asks for (before the client or the MCP server runs it), `tool_result` at what a tool
 * returned (before it reaches the model). `tools` is both tool stages and `all` every stage.
 */
export const GuardrailStage = z.enum([
  'request',
  'response',
  'both',
  'tool_call',
  'tool_result',
  'tools',
  'all',
]);
export type GuardrailStage = z.infer<typeof GuardrailStage>;

/** A single point of evaluation; a policy's `stage` may cover several. */
export type GuardrailEvalStage = 'request' | 'response' | 'tool_call' | 'tool_result';
export const GUARDRAIL_EVAL_STAGES: readonly GuardrailEvalStage[] = [
  'request',
  'response',
  'tool_call',
  'tool_result',
];

/** Whether a policy with `stage` runs at the evaluation point `at`. */
export function stageCovers(stage: GuardrailStage | undefined, at: GuardrailEvalStage): boolean {
  switch (stage ?? 'both') {
    case 'all':
      return true;
    case 'both':
      return at === 'request' || at === 'response';
    case 'tools':
      return at === 'tool_call' || at === 'tool_result';
    default:
      return stage === at;
  }
}

/**
 * `enforce` applies the action; `monitor` (card 39.4) only records what the policy would have done:
 * no block, no redaction, no replacement, so the request and the answer are never changed.
 */
export const GuardrailMode = z.enum(['enforce', 'monitor']);
export type GuardrailMode = z.infer<typeof GuardrailMode>;

/**
 * - `regex`: a regular expression in `config.pattern` (optional `flags`)
 * - `keyword`: comma or array of words in `config.terms`, optional `config.caseSensitive`
 * - `pii`: built-in detectors (`email`, `credit_card`, `iban`, `national_id`, `phone`)
 * - `max_input_tokens`: rejects requests whose estimated input exceeds `config.maxTokens`
 * - `prompt_injection`: heuristic score for instruction-override patterns
 * - `secret`: provider tokens, API keys and private-key material
 * - `json_schema`: response text must parse and satisfy a JSON Schema subset in `config.schema`
 * - `moderation`: the text is sent to a moderation model through the gateway (card 23.2);
 *   `config.model`, optional per-category `config.thresholds`, `timeoutMs` and `failMode`
 * - `prompt_injection` also takes an optional `config.classifier` (card 23.3) that asks a small
 *   model through the gateway in addition to the built-in patterns
 * - `external`: a guardrail service the organization already uses (card 39.1): Lakera Guard,
 *   Google Model Armor, AWS Bedrock Guardrails, Azure AI Content Safety or Microsoft Presidio,
 *   named in `config.provider`
 * - `webhook`: the customer's own endpoint gets the text, signed, and answers allow, block or a
 *   replacement text (card 39.2)
 * - `judge`: a small model judges the text against an instruction written in plain language
 *   (card 39.5)
 * - `topic`: a small model checks the text against allowed or forbidden topics described in
 *   plain language (card 39.5)
 *
 * The engine itself is in guardrail-engine.ts, shared by the gateway and the panel's live test.
 */
export const GuardrailType = z.enum([
  'regex',
  'keyword',
  'pii',
  'secret',
  'json_schema',
  'max_input_tokens',
  'prompt_injection',
  'moderation',
  'external',
  'webhook',
  'judge',
  'topic',
]);
export type GuardrailType = z.infer<typeof GuardrailType>;

/** `block` rejects the request; `redact` replaces the matched text; `flag` only records a hit. */
export const GuardrailAction = z.enum(['block', 'redact', 'flag']);
export type GuardrailAction = z.infer<typeof GuardrailAction>;

export const GuardrailPolicy = z.object({
  id: z.string(),
  organizationId: z.string(),
  /** Optional key/project scope; an unscoped policy applies to the whole organization. */
  virtualKeyId: z.string().optional(),
  projectId: z.string().optional(),
  name: z.string(),
  enabled: z.boolean(),
  stage: GuardrailStage.default('both'),
  /**
   * One of `GuardrailType` when written by this version. Any string is accepted in a snapshot, so
   * a policy type added by a newer control plane does not invalidate the whole snapshot: the
   * gateway skips it and reports it (log and metric) instead.
   */
  type: z.string(),
  config: z.record(z.string(), z.unknown()).default({}),
  action: GuardrailAction.default('block'),
  /** Message returned to the client on a block; a sane default is used when absent. */
  message: z.string().optional(),
  /** Absent means `enforce`; `monitor` records hits and changes nothing (card 39.4). */
  mode: GuardrailMode.optional(),
  /**
   * A platform baseline policy (card 39.4): set by the operator in the platform organization and
   * applied to every organization, which can only make it stricter.
   */
  baseline: z.boolean().optional(),
  /**
   * This organization's stricter copy of the baseline policy with this id (card 39.4); it replaces
   * the baseline for the organization and keeps its id, so hits are counted under the baseline.
   */
  baselineOf: z.string().optional(),
  /**
   * Credential of an `external` service or the signing secret of a `webhook` (cards 39.1 and
   * 39.2), encrypted with the master key (AAD `guardrail:<id>`); only the gateway decrypts it.
   */
  secret: z.string().optional(),
});
export type GuardrailPolicy = z.infer<typeof GuardrailPolicy>;

export const GuardrailHit = z.object({
  policyId: z.string(),
  name: z.string(),
  type: z.string(),
  action: GuardrailAction,
  /** Number of matches (for flag/redact) or the estimated amount (for max_input_tokens). */
  matches: z.int().nonnegative(),
  /** The policy is in monitor mode: the hit was recorded and nothing was changed (card 39.4). */
  monitor: z.boolean().optional(),
});
export type GuardrailHit = z.infer<typeof GuardrailHit>;
