/**
 * Provider-side context editing (card 43.2).
 *
 * Anthropic can clear old tool results from a long conversation on its side before the prompt
 * reaches the model ("context editing", `context_management` with the `clear_tool_uses_20250919`
 * strategy and the `context-management-2025-06-27` beta; see
 * https://platform.claude.com/docs/en/build-with-claude/context-editing). For keys whose agent
 * profile turns it on, the gateway adds that configuration to requests for Claude models on an
 * Anthropic provider, so long coding-agent sessions send fewer input tokens.
 *
 * - A request that already carries `context_management` is never changed.
 * - The configuration is written as an upstream default (`upstreamFields.defaults`), so it only
 *   fills the field when the provider body has none.
 * - Nothing is added while the conversation has no more tool results than the profile keeps:
 *   there would be nothing to clear, and the prompt cache stays untouched.
 * - When the provider answers 400 to the edited request because of that configuration (an
 *   unknown or unsupported `context_management`, strategy or beta flag: `refusesContextEditing`),
 *   the gateway sends it once more without it. Any other 400 is returned as it is.
 */
import type {
  CanonicalRequest,
  ContextEditingConfig,
  ProviderConfig,
  ModelConfig,
  VirtualKeyConfig,
} from '@dirouter/contracts';

export const CONTEXT_EDITING_BETA = 'context-management-2025-06-27';
export const CLEAR_TOOL_USES = 'clear_tool_uses_20250919';
const CONTEXT_MANAGEMENT = 'context_management';

/** Anthropic's own Messages API serves Claude models; context editing needs both. */
export function offersContextEditing(
  provider: Pick<ProviderConfig, 'type' | 'options'>,
  model: Pick<ModelConfig, 'upstreamModel'>,
): boolean {
  if (provider.type !== 'anthropic') return false;
  // An operator can switch it off for a provider whose endpoint does not take it.
  if (provider.options.contextEditing === false) return false;
  return /^claude-/i.test(model.upstreamModel);
}

/** The request already decides about context management itself. */
export function hasOwnContextManagement(request: CanonicalRequest): boolean {
  return (
    request.passthrough?.[CONTEXT_MANAGEMENT] !== undefined ||
    request.upstreamFields?.set?.[CONTEXT_MANAGEMENT] !== undefined ||
    request.upstreamFields?.defaults?.[CONTEXT_MANAGEMENT] !== undefined
  );
}

const toolResultCount = (request: CanonicalRequest) =>
  request.messages.reduce(
    (n, m) => n + m.content.filter((part) => part.type === 'tool_result').length,
    0,
  );

/** Anthropic's `clear_tool_uses_20250919` edit for a profile's settings. */
export function clearToolUsesEdit(config: ContextEditingConfig): Record<string, unknown> {
  return {
    type: CLEAR_TOOL_USES,
    trigger: { type: 'input_tokens', value: config.triggerInputTokens },
    keep: { type: 'tool_uses', value: config.keepToolUses },
    ...(config.clearAtLeastTokens !== undefined
      ? { clear_at_least: { type: 'input_tokens', value: config.clearAtLeastTokens } }
      : {}),
    ...(config.excludeTools?.length ? { exclude_tools: config.excludeTools } : {}),
    ...(config.clearToolInputs ? { clear_tool_inputs: true } : {}),
  };
}

export interface ContextEditingDecision {
  /** The request with the configuration as an upstream default. */
  request: CanonicalRequest;
  /** Beta flag to add to `anthropic-beta`. */
  beta: string;
}

/** The request for one candidate with context editing added, or undefined to leave it as it is. */
export function withContextEditing(
  request: CanonicalRequest,
  key: Pick<VirtualKeyConfig, 'contextEditing'>,
  candidate: {
    provider: Pick<ProviderConfig, 'type' | 'options'>;
    model: Pick<ModelConfig, 'upstreamModel'>;
  },
): ContextEditingDecision | undefined {
  const config = key.contextEditing;
  if (!config) return undefined;
  if (!offersContextEditing(candidate.provider, candidate.model)) return undefined;
  if (hasOwnContextManagement(request)) return undefined;
  if (toolResultCount(request) <= config.keepToolUses) return undefined;
  const fields = request.upstreamFields ?? {};
  return {
    request: {
      ...request,
      upstreamFields: {
        ...fields,
        defaults: {
          ...fields.defaults,
          [CONTEXT_MANAGEMENT]: { edits: [clearToolUsesEdit(config)] },
        },
      },
    },
    beta: CONTEXT_EDITING_BETA,
  };
}

/** Adds a beta flag to an `anthropic-beta` header value, keeping the ones already there. */
export function withBeta(headers: Record<string, string>, beta: string): Record<string, string> {
  const name = Object.keys(headers).find((h) => h.toLowerCase() === 'anthropic-beta');
  const current = name ? (headers[name] ?? '') : '';
  const flags = current
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean);
  if (flags.includes(beta)) return headers;
  return {
    ...Object.fromEntries(Object.entries(headers).filter(([h]) => h !== name)),
    'anthropic-beta': [...flags, beta].join(','),
  };
}

/**
 * Whether a provider's 400 is about the context editing the gateway added: the error names the
 * `context_management` field, its `context-management-…` beta flag or the clearing strategy, as
 * Anthropic's do (`context_management: Extra inputs are not permitted`, `Unexpected value(s)
 * \`context-management-2025-06-27\` for the \`anthropic-beta\` header`, an unknown strategy).
 * Only then is the request worth sending again without it.
 */
export function refusesContextEditing(errorBody: string): boolean {
  return /context[_ -]management|clear_tool_uses/i.test(errorBody);
}
