/**
 * Shortening a conversation that no candidate has the context for (card 43.3).
 *
 * By default such a request fails with `context_length_exceeded`, as before. An organization can
 * choose instead to drop the oldest turns (`truncate`) or to replace them with a summary written
 * by a small model (`summarize`). Either way:
 *
 * - the system prompt and the tool definitions are kept whole;
 * - messages are only removed from the front, and only at a point where no tool call is separated
 *   from its result: a `tool_call` and its `tool_result` are removed together or not at all;
 * - the most recent user turn is always kept; if even that does not fit, the request fails with
 *   the same error as before;
 * - a short user message at the front says what happened (or carries the summary), so the model
 *   knows the history is incomplete and the conversation still starts with a user turn.
 *
 * The response carries `x-dirouter-context-truncated: <mode>; removed=<n>`, the gateway logs a
 * `context truncated` line, and the request log keeps the details in `route_decision`.
 */
import type {
  CanonicalMessage,
  CanonicalRequest,
  ModelConfig,
  VirtualKeyConfig,
} from '@dirouter/contracts';

export const TRUNCATION_HEADER = 'x-dirouter-context-truncated';
/** Lets a request (the gateway's own summary call, or a client) keep the error behaviour. */
export const OVERFLOW_HEADER = 'x-dirouter-context-overflow';

export type OverflowMode = 'truncate' | 'summarize';

export interface OverflowPolicy {
  mode: OverflowMode;
  summaryModel?: string | undefined;
}

/** The key's organization's choice, unless the request asks for the error. */
export function overflowPolicyFor(
  key: Pick<VirtualKeyConfig, 'contextOverflow'>,
  headers: Record<string, string | string[] | undefined>,
): OverflowPolicy | undefined {
  const policy = key.contextOverflow;
  if (!policy) return undefined;
  const asked = headers[OVERFLOW_HEADER];
  if ((Array.isArray(asked) ? asked[0] : asked)?.trim().toLowerCase() === 'error') return undefined;
  return policy;
}

/**
 * The largest context window among the models that can serve the request, or undefined when one
 * of them has no known limit (the router never skips such a model for its context). The caller
 * passes only models the route plan keeps (enabled providers, closed breakers, usable credentials,
 * the data policy and provider preferences); a disabled model is skipped here as well.
 */
export function largestContextWindow(models: readonly ModelConfig[]): number | undefined {
  let largest = 0;
  for (const model of models) {
    if (!model.enabled) continue;
    if (model.contextWindow === undefined) return undefined;
    largest = Math.max(largest, model.contextWindow);
  }
  return largest > 0 ? largest : undefined;
}

/**
 * The router's estimate counts about 4 characters per token, which holds for prose; JSON, code and
 * tool output tokenize nearer 3. A shortened request is cut to fit by this more cautious count, so
 * a request the gateway made fit does not still overflow at the provider (after paying for a
 * summary, say). Requests are still only shortened when the router's own estimate does not fit.
 */
export const CAUTIOUS_CHARS_PER_TOKEN = 3;
const ESTIMATE_CHARS_PER_TOKEN = 4;

/** The estimate as if every token were `CAUTIOUS_CHARS_PER_TOKEN` characters. */
export function cautiousEstimate(
  estimate: (request: CanonicalRequest) => number,
): (request: CanonicalRequest) => number {
  return (request) =>
    Math.ceil((estimate(request) * ESTIMATE_CHARS_PER_TOKEN) / CAUTIOUS_CHARS_PER_TOKEN);
}

/** Room for the prompt in a window: the window less the output cap and a safety margin. */
export function promptBudget(contextWindow: number, maxOutputTokens: number | undefined): number {
  const margin = Math.max(256, Math.ceil(contextWindow * 0.02));
  return contextWindow - (maxOutputTokens ?? 0) - margin;
}

/**
 * Indexes where the history may be cut: `messages.slice(cut)` keeps every tool call together with
 * its results, starts with a user or assistant message (never a tool result), and still holds the
 * most recent user turn. Ascending.
 */
export function safeCuts(messages: readonly CanonicalMessage[]): number[] {
  const callAt = new Map<string, number>();
  messages.forEach((m, i) => {
    for (const part of m.content) if (part.type === 'tool_call') callAt.set(part.id, i);
  });
  // A pair spans [call, result]; a cut inside (call < cut <= result) would split it.
  const spans: [number, number][] = [];
  messages.forEach((m, i) => {
    for (const part of m.content)
      if (part.type === 'tool_result') {
        const at = callAt.get(part.toolCallId);
        if (at !== undefined && at < i) spans.push([at, i]);
      }
  });
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user' && m.content.some((p) => p.type !== 'tool_result')) lastUser = i;
  });
  if (lastUser < 0) lastUser = messages.length - 1;
  const cuts: number[] = [];
  for (let cut = 1; cut <= lastUser; cut++) {
    if (messages[cut]?.role === 'tool') continue;
    if (messages[cut]?.content.some((p) => p.type === 'tool_result')) continue;
    if (spans.some(([call, result]) => call < cut && cut <= result)) continue;
    cuts.push(cut);
  }
  return cuts;
}

const notice = (text: string): CanonicalMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});

export const truncationNotice = (removed: number) =>
  notice(
    `[DiRouter: the ${String(removed)} oldest messages of this conversation were removed to fit the model's context window.]`,
  );
export const summaryNotice = (removed: number, summary: string) =>
  notice(
    `[DiRouter: the ${String(removed)} oldest messages of this conversation were replaced by this summary to fit the model's context window.]\n\n${summary}`,
  );

export interface Shortened {
  request: CanonicalRequest;
  mode: OverflowMode;
  removedMessages: number;
  inputTokensBefore: number;
  inputTokensAfter: number;
}

/**
 * The first cut whose remainder, with `front` before it, fits the budget; undefined when even the
 * last cut does not.
 */
function firstFitting(
  request: CanonicalRequest,
  budget: number,
  estimate: (request: CanonicalRequest) => number,
  front: (removed: number) => CanonicalMessage,
): number | undefined {
  for (const cut of safeCuts(request.messages)) {
    const candidate = { ...request, messages: [front(cut), ...request.messages.slice(cut)] };
    if (estimate(candidate) <= budget) return cut;
  }
  return undefined;
}

/** Drops the oldest turns until the request fits `budget` prompt tokens. */
export function truncateToFit(
  request: CanonicalRequest,
  budget: number,
  estimate: (request: CanonicalRequest) => number,
): Shortened | undefined {
  const cut = firstFitting(request, budget, estimate, truncationNotice);
  if (cut === undefined) return undefined;
  const shortened = {
    ...request,
    messages: [truncationNotice(cut), ...request.messages.slice(cut)],
  };
  return {
    request: shortened,
    mode: 'truncate',
    removedMessages: cut,
    inputTokensBefore: estimate(request),
    inputTokensAfter: estimate(shortened),
  };
}

/** Room left for the summary when choosing the cut. */
export const SUMMARY_ALLOWANCE_CHARS = 6_000;
const MAX_TRANSCRIPT_CHARS = 48_000;
const PER_PART_CHARS = 2_000;

/** The dropped messages as plain text for the summarizer, the most recent part if too long. */
export function transcriptOf(messages: readonly CanonicalMessage[]): string {
  const names = new Map<string, string>();
  const lines: string[] = [];
  const clip = (text: string) =>
    text.length > PER_PART_CHARS ? `${text.slice(0, PER_PART_CHARS)} […]` : text;
  for (const message of messages)
    for (const part of message.content) {
      if (part.type === 'text') lines.push(`${message.role}: ${clip(part.text)}`);
      else if (part.type === 'tool_call') {
        names.set(part.id, part.name);
        lines.push(`assistant called ${part.name}(${clip(part.arguments)})`);
      } else if (part.type === 'tool_result') {
        const text = part.content.map((c) => (c.type === 'text' ? c.text : '[image]')).join('\n');
        lines.push(`result of ${names.get(part.toolCallId) ?? 'a tool'}: ${clip(text)}`);
      } else if (part.type !== 'reasoning') lines.push(`${message.role}: [${part.type}]`);
    }
  const text = lines.join('\n');
  return text.length > MAX_TRANSCRIPT_CHARS ? text.slice(-MAX_TRANSCRIPT_CHARS) : text;
}

/**
 * Replaces the oldest turns by a summary until the request fits. `summarize` writes the summary of
 * a transcript (undefined when it could not); then the request is truncated instead.
 */
export async function summarizeToFit(
  request: CanonicalRequest,
  budget: number,
  estimate: (request: CanonicalRequest) => number,
  summarize: (transcript: string) => Promise<string | undefined>,
): Promise<Shortened | undefined> {
  const placeholder = 'x'.repeat(SUMMARY_ALLOWANCE_CHARS);
  const cut = firstFitting(request, budget, estimate, (n) => summaryNotice(n, placeholder));
  if (cut !== undefined) {
    const summary = (await summarize(transcriptOf(request.messages.slice(0, cut))))?.trim();
    if (summary) {
      const shortened = {
        ...request,
        messages: [summaryNotice(cut, summary), ...request.messages.slice(cut)],
      };
      if (estimate(shortened) <= budget)
        return {
          request: shortened,
          mode: 'summarize',
          removedMessages: cut,
          inputTokensBefore: estimate(request),
          inputTokensAfter: estimate(shortened),
        };
    }
  }
  // No summary (the model failed, or it was too long): drop the turns instead.
  return truncateToFit(request, budget, estimate);
}

/**
 * Shortens the request when it is too long for every model it may go to, per the organization's
 * policy; undefined when it fits somewhere, or cannot be made to fit.
 */
export async function shortenForContext(
  request: CanonicalRequest,
  policy: OverflowPolicy,
  options: {
    /**
     * The models that can serve the request: the requested name and its fallbacks as the route
     * plan resolves them, before the context filter.
     */
    models: readonly ModelConfig[];
    estimate: (request: CanonicalRequest) => number;
    summarize: (summaryModel: string, transcript: string) => Promise<string | undefined>;
  },
): Promise<Shortened | undefined> {
  const window = largestContextWindow(options.models);
  if (window === undefined) return undefined;
  if (options.estimate(request) + (request.maxOutputTokens ?? 0) <= window) return undefined;
  const budget = promptBudget(window, request.maxOutputTokens);
  if (budget <= 0) return undefined;
  // The cut is chosen by the cautious count; what is reported (and routed on) is the estimate.
  const fit = cautiousEstimate(options.estimate);
  const summaryModel = policy.summaryModel;
  const shortened =
    policy.mode === 'summarize' && summaryModel
      ? await summarizeToFit(request, budget, fit, (transcript) =>
          options.summarize(summaryModel, transcript),
        )
      : truncateToFit(request, budget, fit);
  if (!shortened) return undefined;
  return {
    ...shortened,
    inputTokensBefore: options.estimate(request),
    inputTokensAfter: options.estimate(shortened.request),
  };
}

export const SUMMARY_SYSTEM_PROMPT =
  'You summarize the earlier part of a conversation between a user and an AI assistant so the assistant can continue it without that part. Keep the goals, decisions, facts, names of files, functions and tools, results that still matter, and open tasks. Write plain text, at most 300 words, without preamble.';
