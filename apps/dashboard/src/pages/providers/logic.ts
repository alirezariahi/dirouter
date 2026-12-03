import type { TFunction } from 'i18next';
import { type CredentialBalanceView } from '../../components/upstream-balance';
import { errorMessage } from '../../lib/errors';
import { text } from '../../lib/form';

type ProviderType =
  | 'openai'
  | 'azure-openai'
  | 'openai-compatible'
  | 'anthropic'
  | 'gemini'
  | 'elevenlabs'
  | 'deepgram'
  | 'fal'
  | 'plugin';
export type CredentialStatus = 'ACTIVE' | 'DISABLED';

interface Timeouts {
  connectMs?: number;
  firstByteMs?: number;
  idleMs?: number;
  totalMs?: number;
}
export interface Credential {
  id: string;
  name: string;
  secret: string;
  weight: number;
  status: CredentialStatus;
  cooldownUntil: string | null;
  headers: string[];
  proxyUrl: string | null;
  /** Latest upstream balance (card 32.9). */
  balance?: CredentialBalanceView | null;
}
export interface Provider {
  id: string;
  slug: string;
  name: string;
  type: ProviderType | 'mock';
  baseUrl: string;
  enabled: boolean;
  proxyUrl: string | null;
  timeouts: Timeouts | null;
  options: Record<string, unknown>;
  maxConcurrency: number | null;
  /** Balance API of the provider, when it has one (card 32.9). */
  balanceKind?: string | null;
  credentials: Credential[];
  createdAt: string;
}
export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: { class: string; message: string };
  modelCount?: number;
}
export interface DiscoveredModel {
  upstreamModel: string;
  inCatalog: boolean;
  suggested: boolean;
  catalog?: { key: string; contextWindow?: number; pricing: unknown };
}
export interface Discovery extends ProbeResult {
  models: DiscoveredModel[];
}
export interface RuntimeHealth {
  gatewayReachable: boolean;
  nodes: unknown[];
  models: { id: string; slug: string; breaker: Breaker | null }[];
  providers: {
    id: string;
    name: string;
    slug: string;
    breaker: Breaker | null;
    credentials: {
      id: string;
      name: string;
      status: string;
      cooldownUntil: string | null;
      disabledUntil: string | null;
      disabledReason: string | null;
      lockouts: { modelId: string; until: string | null }[];
    }[];
  }[];
}
export interface Breaker {
  state: 'closed' | 'open' | 'half_open';
  total: number;
  errors: number;
  reopensAt: string | null;
}
export interface ProviderBody {
  name: string;
  type?: ProviderType;
  baseUrl?: string;
  enabled: boolean;
  proxyUrl?: string;
  timeouts?: Timeouts;
  options?: Record<string, unknown>;
  maxConcurrency?: number;
  credentials?: (CredentialBody & { secret: string })[];
  acceptTerms?: boolean;
}
export type CredentialBody = {
  name: string;
  weight: number;
  secret?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
};

export const PRESETS = [
  { id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { id: 'anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { id: 'gemini', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' },
  { id: 'azure-openai', type: 'azure-openai', baseUrl: '' },
  { id: 'elevenlabs', type: 'elevenlabs', baseUrl: 'https://api.elevenlabs.io/v1' },
  { id: 'deepgram', type: 'deepgram', baseUrl: 'https://api.deepgram.com/v1' },
  { id: 'fal', type: 'fal', baseUrl: 'https://fal.run' },
  { id: 'plugin', type: 'plugin', baseUrl: '' },
  { id: 'custom', type: 'openai-compatible', baseUrl: '' },
  { id: 'openrouter', type: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'deepseek', type: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'groq', type: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'together', type: 'openai-compatible', baseUrl: 'https://api.together.xyz/v1' },
  {
    id: 'fireworks',
    type: 'openai-compatible',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
  },
  { id: 'mistral', type: 'openai-compatible', baseUrl: 'https://api.mistral.ai/v1' },
  { id: 'xai', type: 'openai-compatible', baseUrl: 'https://api.x.ai/v1' },
  { id: 'cerebras', type: 'openai-compatible', baseUrl: 'https://api.cerebras.ai/v1' },
  { id: 'ollama', type: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' },
  { id: 'vllm', type: 'openai-compatible', baseUrl: 'http://localhost:8000/v1' },
  // Card 31.6.
  { id: 'perplexity', type: 'openai-compatible', baseUrl: 'https://api.perplexity.ai' },
  { id: 'deepinfra', type: 'openai-compatible', baseUrl: 'https://api.deepinfra.com/v1/openai' },
  { id: 'nvidia', type: 'openai-compatible', baseUrl: 'https://integrate.api.nvidia.com/v1' },
  { id: 'huggingface', type: 'openai-compatible', baseUrl: 'https://router.huggingface.co/v1' },
  { id: 'databricks', type: 'openai-compatible', baseUrl: '' },
  { id: 'replicate', type: 'openai-compatible', baseUrl: 'https://api.replicate.com/v1' },
  { id: 'watsonx', type: 'openai-compatible', baseUrl: 'https://us-south.ml.cloud.ibm.com' },
  { id: 'sagemaker', type: 'openai-compatible', baseUrl: '' },
] as const;
export type PresetId = (typeof PRESETS)[number]['id'];
const CUSTOM_PRESET = PRESETS.find((p) => p.id === 'custom') ?? PRESETS[0];
export const preset = (id: PresetId) => PRESETS.find((p) => p.id === id) ?? CUSTOM_PRESET;

export const PROVIDER_PATH = (org: string, id = '') =>
  `/orgs/${org}/providers${id ? `/${id}` : ''}`;
/** Key of the discovery mutation, so the page can tell a discovery is running. */
export const DISCOVER_MUTATION_KEY = (org: string) => ['provider-discovery', org];
/** A modal's form error: an API error's message, or a translation key thrown by a form helper. */
export const formErrorMessage = (error: unknown, t: TFunction) =>
  error ? t(errorMessage(error, t), { defaultValue: errorMessage(error, t) }) : undefined;
export const optionalText = (value: string) => value.trim() || undefined;
export const numberText = (value: string) => {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) ? parsed : undefined;
};
const timeoutKeys = ['connectMs', 'firstByteMs', 'idleMs', 'totalMs'] as const;
export function timeoutBody(form: FormData): Timeouts | undefined {
  const body: Timeouts = {};
  for (const key of timeoutKeys) {
    const value = numberText(text(form, key));
    if (value !== undefined) body[key] = value;
  }
  return Object.keys(body).length ? body : undefined;
}
function headersBody(value: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const line of value.split('\n')) {
    if (!line.trim()) continue;
    const separator = line.indexOf(':');
    if (separator < 1 || !/^[A-Za-z0-9-]{1,64}$/.test(line.slice(0, separator).trim()))
      throw new Error('providers.invalidHeaders');
    headers[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return Object.keys(headers).length ? headers : undefined;
}
export function credentialBody(form: FormData, secretRequired: boolean): CredentialBody {
  const secret = text(form, 'secret');
  const proxyUrl = text(form, 'credentialProxyUrl').trim();
  return {
    name: text(form, 'credentialName').trim(),
    weight: numberText(text(form, 'weight')) ?? 1,
    ...(secretRequired || secret ? { secret } : {}),
    ...(text(form, 'headers').trim() ? { headers: headersBody(text(form, 'headers')) } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
  };
}

export function passthroughPathsOf(provider?: Provider): string[] {
  const raw = provider?.options.passthroughPaths;
  return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [];
}

export function linesOf(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
