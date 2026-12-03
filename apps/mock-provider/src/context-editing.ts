/**
 * Anthropic context editing in the mock (card 43.2), the way Anthropic documents it
 * (https://platform.claude.com/docs/en/build-with-claude/context-editing):
 *
 * - `context_management.edits` needs the `context-management-2025-06-27` beta, else a 400;
 * - `clear_tool_uses_20250919` applies once the prompt has more input tokens than `trigger`
 *   (default 100 000), and then clears the oldest tool results first, keeping the last `keep`
 *   tool uses (default 3) and the tools named in `exclude_tools`; each cleared result is replaced
 *   by a short placeholder, and with `clear_tool_inputs` the call's input is cleared as well;
 * - with `clear_at_least`, nothing is cleared unless at least that many tokens would be;
 * - the answer reports what was applied in `context_management.applied_edits`.
 *
 * The mock counts tokens as JSON length / 4, like the rest of the mock. The `no_context_management`
 * directive makes it refuse the field like an endpoint without the feature.
 */

export const CONTEXT_EDITING_BETA = 'context-management-2025-06-27';
export const CLEARED_PLACEHOLDER = '[tool result cleared by context management]';

type Block = Record<string, unknown> & { type?: unknown };
type Message = { role?: unknown; content?: unknown };

export interface AppliedEdit {
  type: string;
  cleared_tool_uses: number;
  cleared_input_tokens: number;
}

export type ContextEditingOutcome =
  { error: string } | { body: Record<string, unknown>; applied: AppliedEdit[] };

const valueOf = (spec: unknown, type: string, fallback: number): number => {
  const s = spec as { type?: unknown; value?: unknown } | undefined;
  return s && s.type === type && typeof s.value === 'number' ? s.value : fallback;
};

/**
 * Applies the request's `context_management` and returns the body the model would see, or the
 * 400 message. A body without the field comes back unchanged.
 */
export function applyContextManagement(
  body: Record<string, unknown>,
  betaHeader: string | undefined,
  tokens: (value: unknown) => number,
  refuse = false,
): ContextEditingOutcome {
  const cm = body.context_management as { edits?: unknown } | undefined;
  if (cm === undefined) return { body, applied: [] };
  if (refuse) return { error: 'context_management: Extra inputs are not permitted' };
  const betas = (betaHeader ?? '').split(',').map((b) => b.trim());
  if (!betas.includes(CONTEXT_EDITING_BETA))
    return {
      error: `context_management requires the anthropic-beta header ${CONTEXT_EDITING_BETA}`,
    };
  const edits = Array.isArray(cm.edits) ? (cm.edits as Record<string, unknown>[]) : [];
  let current: Record<string, unknown> = { ...body };
  delete current.context_management;
  const applied: AppliedEdit[] = [];
  for (const edit of edits) {
    if (edit.type !== 'clear_tool_uses_20250919')
      return { error: `context_management.edits: unknown strategy '${String(edit.type)}'` };
    const trigger = valueOf(edit.trigger, 'input_tokens', 100_000);
    const keep = valueOf(edit.keep, 'tool_uses', 3);
    const atLeast = valueOf(edit.clear_at_least, 'input_tokens', 0);
    const exclude = new Set(
      Array.isArray(edit.exclude_tools) ? (edit.exclude_tools as string[]) : [],
    );
    const clearInputs = edit.clear_tool_inputs === true;
    const before = tokens([current.system, current.messages]);
    if (before <= trigger) continue;

    const messages = structuredClone(
      Array.isArray(current.messages) ? (current.messages as Message[]) : [],
    );
    const toolNames = new Map<string, string>();
    const toolUses = new Map<string, Block>();
    const results: Block[] = [];
    for (const message of messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as Block[]) {
        if (block.type === 'tool_use' && typeof block.id === 'string') {
          toolNames.set(block.id, typeof block.name === 'string' ? block.name : '');
          toolUses.set(block.id, block);
        }
        if (block.type === 'tool_result') results.push(block);
      }
    }
    // Oldest first, the last `keep` tool uses stay, excluded tools always stay.
    const clearable = results
      .slice(0, Math.max(0, results.length - keep))
      .filter(
        (r) =>
          !exclude.has(toolNames.get(String(r.tool_use_id)) ?? '') &&
          r.content !== CLEARED_PLACEHOLDER,
      );
    for (const result of clearable) {
      result.content = CLEARED_PLACEHOLDER;
      if (clearInputs) {
        const use = toolUses.get(String(result.tool_use_id));
        if (use) use.input = {};
      }
    }
    const next: Record<string, unknown> = { ...current, messages };
    const cleared = before - tokens([next.system, next.messages]);
    if (clearable.length === 0 || cleared < atLeast) continue;
    current = next;
    applied.push({
      type: 'clear_tool_uses_20250919',
      cleared_tool_uses: clearable.length,
      cleared_input_tokens: cleared,
    });
  }
  return { body: current, applied };
}
