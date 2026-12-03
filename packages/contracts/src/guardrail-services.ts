/**
 * Configuration of the guardrail types that call something outside the engine (sprint 7):
 * `external` services (card 39.1), the customer's `webhook` (card 39.2), and the `judge` and
 * `topic` model checks (card 39.5). The gateway makes the calls; this module only normalizes and
 * validates what a policy says, so the control plane refuses a policy the gateway could not run.
 */

export type ServiceFailMode = 'open' | 'closed';

/** Guardrail services with an adapter in the gateway (card 39.1). */
export const EXTERNAL_GUARDRAIL_PROVIDERS = [
  'lakera',
  'model_armor',
  'bedrock',
  'azure_content_safety',
  'presidio',
] as const;
export type ExternalGuardrailProvider = (typeof EXTERNAL_GUARDRAIL_PROVIDERS)[number];

interface CommonServiceConfig {
  timeoutMs: number;
  failMode: ServiceFailMode;
}

export interface ExternalServiceConfig extends CommonServiceConfig {
  provider: ExternalGuardrailProvider;
  /** Base address of the service; each provider has its public default where there is one. */
  endpoint?: string;
  /** Seconds a verdict on the same text is reused (0: never). */
  cacheTtlSeconds: number;
  /** What one call costs the organization, in USD, recorded with the statistics. */
  costPerCallUsd: number;
  /** Lakera: project; Model Armor: Google Cloud project. */
  projectId?: string;
  /** Model Armor: region of the template, such as `us-central1`. */
  location?: string;
  /** Model Armor: template id. */
  templateId?: string;
  /** Bedrock: AWS region. */
  region?: string;
  /** Bedrock: guardrail id or ARN. */
  guardrailId?: string;
  /** Bedrock: version number or `DRAFT`. */
  guardrailVersion?: string;
  /** Azure Content Safety: API version. */
  apiVersion?: string;
  /** Azure Content Safety: lowest severity (0 to 7) that counts as harmful. */
  severityThreshold?: number;
  /** Azure Content Safety: also run Prompt Shields on prompts and tool results. */
  promptShield?: boolean;
  /** Presidio: language of the text. */
  language?: string;
  /** Presidio: entity types to look for (all the analyzer knows when absent). */
  entities?: string[];
  /** Presidio: lowest score that counts. */
  scoreThreshold?: number;
  /** Presidio: anonymizer address; without it the gateway masks the spans itself. */
  anonymizerUrl?: string;
}

export interface WebhookConfig extends CommonServiceConfig {
  url: string;
}

export interface JudgeConfig extends CommonServiceConfig {
  model: string;
  instruction: string;
  /** Share of requests judged (0 to 1); the others pass unjudged. */
  sampleRate: number;
}

export interface TopicConfig extends CommonServiceConfig {
  model: string;
  allowed: string[];
  forbidden: string[];
  sampleRate: number;
}

const DEFAULT_TIMEOUT_MS = 2_000;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

function common(config: Record<string, unknown>): CommonServiceConfig {
  const t = config.timeoutMs;
  return {
    timeoutMs:
      typeof t === 'number' && Number.isInteger(t) && t >= 50 && t <= 30_000
        ? t
        : DEFAULT_TIMEOUT_MS,
    failMode: config.failMode === 'closed' ? 'closed' : 'open',
  };
}

function rate(value: unknown): number {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : 1;
}

function list(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string'
      ? value.split('\n')
      : [];
  return raw.map((v) => v.trim()).filter(Boolean);
}

/** Normalized `external` configuration, or undefined when the provider is unknown. */
export function externalServiceConfig(
  config: Record<string, unknown>,
): ExternalServiceConfig | undefined {
  const provider = config.provider;
  if (!EXTERNAL_GUARDRAIL_PROVIDERS.includes(provider as ExternalGuardrailProvider))
    return undefined;
  const ttl = config.cacheTtlSeconds;
  const cost = Number(config.costPerCallUsd ?? 0);
  const out: ExternalServiceConfig = {
    ...common(config),
    provider: provider as ExternalGuardrailProvider,
    cacheTtlSeconds:
      typeof ttl === 'number' && Number.isInteger(ttl) && ttl >= 0 && ttl <= 86_400 ? ttl : 300,
    costPerCallUsd: Number.isFinite(cost) && cost >= 0 ? cost : 0,
  };
  for (const field of [
    'endpoint',
    'projectId',
    'location',
    'templateId',
    'region',
    'guardrailId',
    'guardrailVersion',
    'apiVersion',
    'language',
    'anonymizerUrl',
  ] as const) {
    const value = text(config[field]);
    if (value !== undefined) out[field] = value.replace(/\/+$/, '');
  }
  if (typeof config.severityThreshold === 'number')
    out.severityThreshold = config.severityThreshold;
  if (typeof config.scoreThreshold === 'number') out.scoreThreshold = config.scoreThreshold;
  if (typeof config.promptShield === 'boolean') out.promptShield = config.promptShield;
  const entities = list(config.entities);
  if (entities.length > 0) out.entities = entities;
  return out;
}

export function webhookConfig(config: Record<string, unknown>): WebhookConfig | undefined {
  const url = text(config.url);
  return url ? { ...common(config), url } : undefined;
}

export function judgeConfig(config: Record<string, unknown>): JudgeConfig | undefined {
  const model = text(config.model);
  const instruction = text(config.instruction);
  if (!model || !instruction) return undefined;
  return { ...common(config), model, instruction, sampleRate: rate(config.sampleRate) };
}

export function topicConfig(config: Record<string, unknown>): TopicConfig | undefined {
  const model = text(config.model);
  const allowed = list(config.allowed);
  const forbidden = list(config.forbidden);
  if (!model || allowed.length + forbidden.length === 0) return undefined;
  return { ...common(config), model, allowed, forbidden, sampleRate: rate(config.sampleRate) };
}

/** Fail mode of any policy type that makes a call (moderation and classifier included). */
export function serviceFailMode(type: string, config: Record<string, unknown>): ServiceFailMode {
  if (type === 'prompt_injection')
    return isObject(config.classifier) && config.classifier.failMode === 'closed'
      ? 'closed'
      : 'open';
  return config.failMode === 'closed' ? 'closed' : 'open';
}

const urlProblem = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return `config.${field} must be a URL`;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      return `config.${field} must use http or https`;
    if (url.username || url.password) return `config.${field} must not contain credentials`;
  } catch {
    return `config.${field} must be an absolute URL`;
  }
  return undefined;
};

function commonProblem(config: Record<string, unknown>): string | undefined {
  const t = config.timeoutMs;
  if (t !== undefined && !(typeof t === 'number' && Number.isInteger(t) && t >= 50 && t <= 30_000))
    return 'config.timeoutMs must be an integer between 50 and 30000';
  if (config.failMode !== undefined && config.failMode !== 'open' && config.failMode !== 'closed')
    return 'config.failMode must be "open" or "closed"';
  if (
    config.sampleRate !== undefined &&
    !(typeof config.sampleRate === 'number' && config.sampleRate >= 0 && config.sampleRate <= 1)
  )
    return 'config.sampleRate must be a number between 0 and 1';
  return undefined;
}

/**
 * Problem with the configuration of an `external`, `webhook`, `judge` or `topic` policy, checked
 * when the policy is saved; undefined for a valid one and for other types. Addresses are only
 * checked for syntax here: the control plane also applies its outbound address policy (SSRF).
 */
export function serviceConfigProblem(
  type: string,
  config: Record<string, unknown>,
): string | undefined {
  if (type === 'external') {
    if (!EXTERNAL_GUARDRAIL_PROVIDERS.includes(config.provider as ExternalGuardrailProvider))
      return `config.provider must be one of ${EXTERNAL_GUARDRAIL_PROVIDERS.join(', ')}`;
    const ttl = config.cacheTtlSeconds;
    if (
      ttl !== undefined &&
      !(typeof ttl === 'number' && Number.isInteger(ttl) && ttl >= 0 && ttl <= 86_400)
    )
      return 'config.cacheTtlSeconds must be an integer between 0 and 86400';
    if (config.costPerCallUsd !== undefined) {
      const cost = Number(config.costPerCallUsd);
      if (!Number.isFinite(cost) || cost < 0)
        return 'config.costPerCallUsd must be a non-negative number';
    }
    const need = (field: string) =>
      text(config[field]) ? undefined : `config.${field} is required`;
    const checks: (string | undefined)[] = [
      urlProblem(config.endpoint, 'endpoint'),
      urlProblem(config.anonymizerUrl, 'anonymizerUrl'),
    ];
    switch (config.provider) {
      case 'model_armor':
        checks.push(need('projectId'), need('location'), need('templateId'));
        break;
      case 'bedrock':
        checks.push(need('region'), need('guardrailId'));
        break;
      case 'azure_content_safety':
        checks.push(need('endpoint'));
        if (
          config.severityThreshold !== undefined &&
          !(
            typeof config.severityThreshold === 'number' &&
            Number.isInteger(config.severityThreshold) &&
            config.severityThreshold >= 0 &&
            config.severityThreshold <= 7
          )
        )
          checks.push('config.severityThreshold must be an integer between 0 and 7');
        break;
      case 'presidio':
        checks.push(need('endpoint'));
        if (
          config.scoreThreshold !== undefined &&
          !(
            typeof config.scoreThreshold === 'number' &&
            config.scoreThreshold >= 0 &&
            config.scoreThreshold <= 1
          )
        )
          checks.push('config.scoreThreshold must be a number between 0 and 1');
        break;
      default:
        break;
    }
    return checks.find(Boolean) ?? commonProblem(config);
  }
  if (type === 'webhook') {
    if (!text(config.url)) return 'webhook policy requires config.url';
    return urlProblem(config.url, 'url') ?? commonProblem(config);
  }
  if (type === 'judge') {
    if (!text(config.model)) return 'judge policy requires config.model';
    if (!text(config.instruction)) return 'judge policy requires config.instruction';
    if (typeof config.instruction === 'string' && config.instruction.length > 4_000)
      return 'config.instruction must be at most 4000 characters';
    return commonProblem(config);
  }
  if (type === 'topic') {
    if (!text(config.model)) return 'topic policy requires config.model';
    const allowed = list(config.allowed);
    const forbidden = list(config.forbidden);
    if (allowed.length + forbidden.length === 0)
      return 'topic policy requires config.allowed or config.forbidden topics';
    if ([...allowed, ...forbidden].some((t) => t.length > 500))
      return 'each topic must be at most 500 characters';
    if (allowed.length + forbidden.length > 50) return 'at most 50 topics';
    return commonProblem(config);
  }
  return undefined;
}

/** Addresses in a policy's configuration that the gateway will call. */
export function serviceUrls(type: string, config: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (type === 'webhook' && typeof config.url === 'string') out.push(config.url);
  if (type === 'external') {
    if (typeof config.endpoint === 'string') out.push(config.endpoint);
    if (typeof config.anonymizerUrl === 'string') out.push(config.anonymizerUrl);
  }
  return out;
}

/** Policy types that need a secret: required for `webhook`, optional for `external`. */
export function needsSecret(type: string, config: Record<string, unknown>): boolean {
  return type === 'webhook' || (type === 'external' && config.provider !== 'presidio');
}
