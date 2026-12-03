import { type RequestPolicy } from '../../lib/request-policy';
import { estimateMicroUsd, staticOrder } from '@dirouter/routing/order';

/**
 * Types, drafts, validation and the routing preview of the models page (no React). All
 * user-facing strings are under models.*; the resource shape and preview rules mirror
 * ModelsController and Router.
 */

/** Every strategy the gateway router implements (packages/routing, ComboStrategy). */
export const STRATEGIES = [
  'priority',
  'weighted',
  'round-robin',
  'latency',
  'cost',
  'least-used',
  'headroom',
] as const;
export type Strategy = (typeof STRATEGIES)[number];
export type Capability =
  | 'streaming'
  | 'tools'
  | 'vision'
  | 'reasoning'
  | 'jsonMode'
  | 'images'
  | 'speech'
  | 'transcription'
  | 'realtime'
  | 'completions'
  | 'video'
  | 'rerank';
type TimeoutKey = 'connectMs' | 'firstByteMs' | 'idleMs' | 'totalMs';

export interface Pricing {
  inputPerMTok: string;
  outputPerMTok: string;
  cacheReadPerMTok?: string;
  cacheWritePerMTok?: string;
  reasoningPerMTok?: string;
  perImageUsd?: string;
  perMCharUsd?: string;
  perSecondUsd?: string;
  perRequestUsd?: string;
  perSearchUsd?: string;
  audioInputPerMTok?: string;
  audioOutputPerMTok?: string;
}
export interface Model {
  id: string;
  slug: string;
  providerId: string;
  upstreamModel: string;
  displayName: string | null;
  enabled: boolean;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  pricing: Pricing;
  capabilities: unknown;
  catalogKey: string | null;
  /** Priced by hand: catalog price changes leave it alone (card 27.5). */
  priceOverride?: boolean;
  /** Request shaping (epic 31). */
  requestPolicy?: RequestPolicy | null;
}
export interface Provider {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
}
export interface Alias {
  id: string;
  slug: string;
  target: { kind: 'model'; modelId: string } | { kind: 'combo'; comboId: string };
  requestPolicy?: RequestPolicy | null;
}
interface Target {
  modelId: string;
  order: number;
  weight: number;
}
export interface Combo {
  id: string;
  slug: string;
  strategy: Strategy;
  targets: Target[];
  fallbackOn: string[];
  retryMaxAttempts: number;
  timeouts: unknown;
}
interface CatalogEntry {
  key: string;
  upstreamModel?: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: Partial<Pricing>;
  capabilities?: Partial<Record<Capability, boolean>>;
}
export interface Catalog {
  version: string;
  currency: string;
  models: CatalogEntry[];
}
export interface Resources {
  models: Model[];
  aliases: Alias[];
  combos: Combo[];
  providers: Provider[];
  catalog: Catalog;
}

export interface LiveSimulation {
  ok: boolean;
  combo?: { strategy: Strategy };
  candidates?: { modelId: string; model: string; credentialId: string }[];
  error?: { code?: string };
}
export interface ComboDraft {
  id?: string;
  slug: string;
  strategy: Strategy;
  targets: Target[];
  fallbackOn: string[];
  retryMaxAttempts: string;
  timeouts: Record<TimeoutKey, string>;
}
export interface ModelDraft {
  id?: string;
  providerId: string;
  upstreamModel: string;
  slug: string;
  displayName: string;
  enabled: boolean;
  contextWindow: string;
  maxOutputTokens: string;
  inputPerMTok: string;
  outputPerMTok: string;
  cacheReadPerMTok: string;
  cacheWritePerMTok: string;
  reasoningPerMTok: string;
  perImageUsd: string;
  perMCharUsd: string;
  perSecondUsd: string;
  perRequestUsd: string;
  perSearchUsd: string;
  audioInputPerMTok: string;
  audioOutputPerMTok: string;
  capabilities: Record<Capability, boolean>;
  catalogKey: string;
}
export interface AliasDraft {
  id?: string;
  slug: string;
  target: string;
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/i;
export const PRICE_PATTERN = /^\d{1,10}(\.\d{1,8})?$/;
export const FALLBACK_CLASSES = [
  'rate_limit',
  'overloaded',
  'server',
  'timeout',
  'connection',
  'auth',
  'bad_request',
  'context_length',
  'content_filter',
  'not_found',
] as const;
export const CAPABILITIES: Capability[] = [
  'streaming',
  'tools',
  'vision',
  'reasoning',
  'jsonMode',
  'images',
  'speech',
  'transcription',
  'realtime',
  'completions',
  'video',
  'rerank',
];
export const TIMEOUT_KEYS: TimeoutKey[] = ['connectMs', 'firstByteMs', 'idleMs', 'totalMs'];

export const integer = (value: string) =>
  /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
export const targetId = (target: Alias['target']) =>
  `${target.kind}:${target.kind === 'model' ? target.modelId : target.comboId}`;

function asTimeouts(value: unknown): Record<TimeoutKey, string> {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(
    TIMEOUT_KEYS.map((key) => [key, typeof source[key] === 'number' ? String(source[key]) : '']),
  ) as Record<TimeoutKey, string>;
}

export function comboDraft(combo?: Combo): ComboDraft {
  return {
    ...(combo ? { id: combo.id } : {}),
    slug: combo?.slug ?? '',
    strategy: combo?.strategy ?? 'priority',
    targets: (combo?.targets ?? []).map((target) => ({ ...target })),
    fallbackOn: [...(combo?.fallbackOn ?? [])],
    retryMaxAttempts: String(combo?.retryMaxAttempts ?? 2),
    timeouts: asTimeouts(combo?.timeouts),
  };
}

export function modelDraft(model: Model | undefined, providers: Provider[]): ModelDraft {
  const caps =
    model?.capabilities && typeof model.capabilities === 'object'
      ? (model.capabilities as Partial<Record<Capability, boolean>>)
      : {};
  return {
    ...(model ? { id: model.id } : {}),
    providerId: model?.providerId ?? providers[0]?.id ?? '',
    upstreamModel: model?.upstreamModel ?? '',
    slug: model?.slug ?? '',
    displayName: model?.displayName ?? '',
    enabled: model?.enabled ?? true,
    contextWindow: model?.contextWindow ? String(model.contextWindow) : '',
    maxOutputTokens: model?.maxOutputTokens ? String(model.maxOutputTokens) : '',
    inputPerMTok: model?.pricing.inputPerMTok ?? '',
    outputPerMTok: model?.pricing.outputPerMTok ?? '',
    cacheReadPerMTok: model?.pricing.cacheReadPerMTok ?? '',
    cacheWritePerMTok: model?.pricing.cacheWritePerMTok ?? '',
    reasoningPerMTok: model?.pricing.reasoningPerMTok ?? '',
    perImageUsd: model?.pricing.perImageUsd ?? '',
    perMCharUsd: model?.pricing.perMCharUsd ?? '',
    perSecondUsd: model?.pricing.perSecondUsd ?? '',
    perRequestUsd: model?.pricing.perRequestUsd ?? '',
    perSearchUsd: model?.pricing.perSearchUsd ?? '',
    audioInputPerMTok: model?.pricing.audioInputPerMTok ?? '',
    audioOutputPerMTok: model?.pricing.audioOutputPerMTok ?? '',
    capabilities: Object.fromEntries(
      CAPABILITIES.map((key) => [key, caps[key] === true]),
    ) as Record<Capability, boolean>,
    catalogKey: model?.catalogKey ?? '',
  };
}

/** Client-side equivalent of the server Zod bodies; returned keys are translation keys. */
export function validateCombo(draft: ComboDraft): string | undefined {
  if (!SLUG_PATTERN.test(draft.slug)) return 'models.validation.slug';
  if (draft.targets.length < 1 || draft.targets.length > 20) return 'models.validation.targets';
  if (new Set(draft.targets.map((target) => target.modelId)).size !== draft.targets.length)
    return 'models.validation.duplicateTarget';
  if (
    draft.targets.some(
      (target) =>
        !target.modelId ||
        !Number.isInteger(target.weight) ||
        target.weight < 0 ||
        target.weight > 1000,
    )
  )
    return 'models.validation.weight';
  const attempts = Number(draft.retryMaxAttempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10)
    return 'models.validation.attempts';
  if (TIMEOUT_KEYS.some((key) => draft.timeouts[key] !== '' && !integer(draft.timeouts[key])))
    return 'models.validation.timeout';
  return undefined;
}

export function validateAlias(draft: AliasDraft, names: string[]): string | undefined {
  if (!SLUG_PATTERN.test(draft.slug)) return 'models.validation.slug';
  if (!draft.target) return 'models.validation.aliasTarget';
  if (!draft.id && names.includes(draft.slug)) return 'models.validation.nameTaken';
  return undefined;
}

type PreviewModel = Pick<Model, 'id' | 'contextWindow' | 'pricing'>;
/** Token counts the cost preview assumes for one request. */
export const PREVIEW_TOKENS = { input: 1000, output: 1000 };

/** Estimated micro-dollars of one preview request: the router's own estimate. */
export function previewCost(model: PreviewModel | undefined): number {
  if (!model) return Number.POSITIVE_INFINITY;
  return estimateMicroUsd(model, PREVIEW_TOKENS.input, PREVIEW_TOKENS.output);
}

/**
 * The router's target order (the same `staticOrder` the gateway runs) for the saved draft.
 * Latency and least-used depend on live statistics the dashboard does not have, so they return
 * the saved order; the gateway simulation in the editor shows their real result. A target whose
 * model is unknown here keeps its place for the strategies that ignore the model and sorts last
 * for cost and headroom (the router leaves it out).
 */
export function executionOrder(
  draft: ComboDraft,
  requestNumber = 0,
  random = Math.random,
  models: PreviewModel[] = [],
): Target[] {
  const byId = new Map(models.map((model) => [model.id, model]));
  const unknown: PreviewModel = {
    id: '',
    contextWindow: null,
    pricing: { inputPerMTok: '', outputPerMTok: '' },
  };
  const byOrder = [...draft.targets]
    .sort((a, b) => a.order - b.order)
    .map((target) => ({
      target,
      order: target.order,
      weight: target.weight,
      model: byId.get(target.modelId) ?? unknown,
      known: byId.has(target.modelId),
    }));
  const needsModel = draft.strategy === 'cost' || draft.strategy === 'headroom';
  const entries = needsModel ? byOrder.filter((entry) => entry.known) : byOrder;
  const ordered =
    staticOrder(draft.strategy, entries, {
      random,
      rotation: requestNumber,
      estimatedInputTokens: PREVIEW_TOKENS.input,
      maxOutputTokens: PREVIEW_TOKENS.output,
    }) ?? entries;
  const rest = needsModel ? byOrder.filter((entry) => !entry.known) : [];
  return [...ordered, ...rest].map((entry) => entry.target);
}
