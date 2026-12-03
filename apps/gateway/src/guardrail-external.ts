/**
 * External guardrail services (card 39.1): an organization keeps using the safety service it
 * already pays for. One interface, `ExternalGuardrailAdapter`, and an adapter per service, each
 * written against the service's public REST API (no SDK):
 *
 * - Lakera Guard: `POST /v2/guard` (https://docs.lakera.ai/docs/api/guard)
 * - Google Cloud Model Armor: `templates/<id>:sanitizeUserPrompt` and `:sanitizeModelResponse`
 *   (https://docs.cloud.google.com/security-command-center/docs/sanitize-prompts-responses)
 * - AWS Bedrock Guardrails: `ApplyGuardrail`, SigV4-signed
 *   (https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ApplyGuardrail.html)
 * - Azure AI Content Safety: `text:analyze` and Prompt Shields `text:shieldPrompt`
 *   (https://learn.microsoft.com/en-us/rest/api/contentsafety/text-operations/analyze-text)
 * - Microsoft Presidio: analyzer `POST /analyze`, anonymizer `POST /anonymize`
 *   (https://presidio.dataprivacystack.org/samples/docker/)
 *
 * The caller (`externalVerdicts`) bounds every check by the policy's timeout and turns a failure
 * into an `unavailable` verdict, which the policy's fail mode settles. Verdicts are cached by
 * policy, configuration, stage and text for `cacheTtlSeconds`, in Valkey when there is one.
 */
import { createHash, sign as rsaSign } from 'node:crypto';

import type {
  ExternalServiceConfig,
  GuardrailEvalStage,
  GuardrailPolicy,
} from '@dirouter/contracts';
import type { ExternalVerdict } from '@dirouter/contracts/guardrail-engine';
import { awsUriEncode, parseAwsCredentials, signAwsRequest } from '@dirouter/providers';
import type { Redis } from 'ioredis';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ExternalCheckInput {
  config: ExternalServiceConfig;
  /** The decrypted credential of the policy, when it has one. */
  secret: string | undefined;
  /** The texts of the stage (`guardrailSegments`); replacements refer to these indexes. */
  segments: readonly string[];
  stage: GuardrailEvalStage;
  fetch: FetchLike;
  signal: AbortSignal;
  now?: () => number;
  /**
   * Whose credential this is: the policy id and its organization. Anything derived from the
   * credential (a Google access token) is cached under this scope and never shared outside it.
   */
  scope?: string;
}

export interface ExternalGuardrailAdapter {
  check(input: ExternalCheckInput): Promise<ExternalVerdict>;
}

/** Prompt-side stages are screened as input; the answer and tool calls as output. */
const isInput = (stage: GuardrailEvalStage) => stage === 'request' || stage === 'tool_result';

const joined = (segments: readonly string[]) => segments.filter((s) => s !== '').join('\n');

/** Largest response body read from a guardrail service. */
const MAX_BODY = 1_048_576;

export class GuardrailServiceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * The body of a guardrail service's answer as text, read as a stream and abandoned (the connection
 * cancelled) as soon as it is larger than `max` bytes: a service that answers with an endless or
 * huge body costs at most `max` bytes of memory, never the whole body.
 */
export async function readCapped(
  response: Response,
  service: string,
  max: number = MAX_BODY,
): Promise<string> {
  const tooLarge = () => new GuardrailServiceError(`${service}: response too large`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const body = response.body;
  if (!body) return '';
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(response: Response, service: string): Promise<unknown> {
  const text = await readCapped(response, service);
  if (!response.ok)
    throw new GuardrailServiceError(
      `${service} answered ${String(response.status)}: ${text.slice(0, 200)}`,
      response.status,
    );
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GuardrailServiceError(`${service}: the answer is not JSON`);
  }
}

async function postJson(
  input: Pick<ExternalCheckInput, 'fetch' | 'signal'>,
  service: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const response = await input.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: input.signal,
  });
  return readJson(response, service);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const unique = (values: Iterable<string>) => [...new Set(values)];

const need = (secret: string | undefined, service: string): string => {
  if (!secret) throw new GuardrailServiceError(`${service}: the policy has no credential`);
  return secret;
};

// ───────────── Lakera Guard ─────────────

/**
 * Lakera Guard v2: the conversation in `messages`; the latest `user` content is screened as input
 * and the latest `assistant` content as output, so the text goes in as one message of that role.
 */
export const lakera: ExternalGuardrailAdapter = {
  async check(input) {
    const key = need(input.secret, 'lakera');
    const base = input.config.endpoint ?? 'https://api.lakera.ai';
    const body = {
      messages: [
        { role: isInput(input.stage) ? 'user' : 'assistant', content: joined(input.segments) },
      ],
      breakdown: true,
      ...(input.config.projectId ? { project_id: input.config.projectId } : {}),
    };
    const answer = await postJson(input, 'lakera', `${base}/v2/guard`, body, {
      authorization: `Bearer ${key}`,
    });
    if (!isObject(answer) || typeof answer.flagged !== 'boolean')
      throw new GuardrailServiceError('lakera: the answer has no "flagged"');
    const breakdown = Array.isArray(answer.breakdown) ? answer.breakdown : [];
    const categories = unique(
      breakdown
        .filter(isObject)
        .filter((b) => b.detected === true && typeof b.detector_type === 'string')
        .map((b) => b.detector_type as string),
    );
    return answer.flagged
      ? { flagged: true, categories: categories.length > 0 ? categories : ['flagged'] }
      : { flagged: false };
  },
};

// ───────────── Google Cloud Model Armor ─────────────

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const googleTokens = new Map<string, { token: string; until: number }>();

/** Test hook: forget the access tokens obtained from service accounts. */
export function resetGoogleTokens(): void {
  googleTokens.clear();
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString('base64url');

/**
 * The bearer token for Model Armor: the credential itself, or, for a service account key (JSON),
 * an access token from its `token_uri` with a signed JWT (OAuth 2.0 JWT bearer grant), reused
 * until a minute before it expires.
 *
 * A cached token is reused only by the same policy of the same organization, with exactly the same
 * credential (private key included) and for the same Model Armor endpoint: the cache key is a hash
 * of all of them. Anyone else who names the same service account (another tenant who knows the
 * address, with a key of its own) gets a token of its own or none, never this one, and a token is
 * only ever sent to the endpoint it was obtained for.
 */
async function googleAccessToken(input: ExternalCheckInput, endpoint: string): Promise<string> {
  const secret = need(input.secret, 'model_armor').trim();
  if (!secret.startsWith('{')) return secret;
  let account: ServiceAccount;
  try {
    account = JSON.parse(secret) as ServiceAccount;
  } catch {
    throw new GuardrailServiceError('model_armor: the service account key is not valid JSON');
  }
  if (!account.client_email || !account.private_key)
    throw new GuardrailServiceError('model_armor: the service account key is incomplete');
  const tokenUri = account.token_uri ?? 'https://oauth2.googleapis.com/token';
  const now = input.now?.() ?? Date.now();
  const cacheKey = createHash('sha256')
    .update(JSON.stringify([input.scope ?? '', secret, tokenUri, endpoint]))
    .digest('hex');
  const cached = googleTokens.get(cacheKey);
  if (cached && cached.until > now) return cached.token;
  const iat = Math.floor(now / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(
    JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: tokenUri,
      iat,
      exp: iat + 3600,
    }),
  )}`;
  const signature = rsaSign('RSA-SHA256', Buffer.from(unsigned), account.private_key);
  const response = await input.fetch(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${b64url(signature)}`,
    }).toString(),
    signal: input.signal,
  });
  const answer = await readJson(response, 'model_armor token');
  if (!isObject(answer) || typeof answer.access_token !== 'string')
    throw new GuardrailServiceError('model_armor: the token endpoint gave no access_token');
  const lifetime = typeof answer.expires_in === 'number' ? answer.expires_in : 3600;
  googleTokens.set(cacheKey, {
    token: answer.access_token,
    until: now + Math.max(0, lifetime - 60) * 1000,
  });
  if (googleTokens.size > 100) googleTokens.delete(googleTokens.keys().next().value as string);
  return answer.access_token;
}

/** Names of the filters whose `matchState` is `MATCH_FOUND`, at any depth of `filterResults`. */
function matchedFilters(results: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown, name: string, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, name, depth + 1);
      return;
    }
    if (!isObject(node)) return;
    if (node.matchState === 'MATCH_FOUND') out.push(name);
    for (const [k, v] of Object.entries(node)) {
      if (k === 'matchState') continue;
      // Per-type results (`raiFilterTypeResults.dangerous`) name the category better.
      walk(v, k.endsWith('FilterResult') || k.endsWith('Results') ? name : k, depth + 1);
    }
  };
  if (isObject(results)) for (const [name, value] of Object.entries(results)) walk(value, name, 0);
  return unique(out);
}

export const modelArmor: ExternalGuardrailAdapter = {
  async check(input) {
    const { projectId, location, templateId } = input.config;
    if (!projectId || !location || !templateId)
      throw new GuardrailServiceError('model_armor: projectId, location and templateId are needed');
    const base = input.config.endpoint ?? `https://modelarmor.${location}.rep.googleapis.com`;
    const token = await googleAccessToken(input, base);
    const prompt = isInput(input.stage);
    const url = `${base}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(
      location,
    )}/templates/${encodeURIComponent(templateId)}:${
      prompt ? 'sanitizeUserPrompt' : 'sanitizeModelResponse'
    }`;
    const text = joined(input.segments);
    const answer = await postJson(
      input,
      'model_armor',
      url,
      prompt ? { userPromptData: { text } } : { modelResponseData: { text } },
      { authorization: `Bearer ${token}` },
    );
    const result = isObject(answer) ? answer.sanitizationResult : undefined;
    if (!isObject(result) || typeof result.filterMatchState !== 'string')
      throw new GuardrailServiceError('model_armor: the answer has no sanitizationResult');
    if (result.filterMatchState !== 'MATCH_FOUND') return { flagged: false };
    const categories = matchedFilters(result.filterResults);
    return { flagged: true, categories: categories.length > 0 ? categories : ['match_found'] };
  },
};

// ───────────── AWS Bedrock Guardrails ─────────────

/** Every `action` value in the assessments, and the names of what intervened. */
function bedrockAssessments(assessments: unknown): { actions: Set<string>; names: string[] } {
  const actions = new Set<string>();
  const names: string[] = [];
  const walk = (node: unknown, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isObject(node)) return;
    if (typeof node.action === 'string' && node.action !== 'NONE') {
      actions.add(node.action);
      const name = node.type ?? node.name ?? node.match;
      if (typeof name === 'string') names.push(name);
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(assessments, 0);
  return { actions, names: unique(names) };
}

export const bedrock: ExternalGuardrailAdapter = {
  async check(input) {
    const { region, guardrailId } = input.config;
    if (!region || !guardrailId)
      throw new GuardrailServiceError('bedrock: region and guardrailId are needed');
    let credentials;
    try {
      credentials = parseAwsCredentials(need(input.secret, 'bedrock'));
    } catch (error) {
      throw new GuardrailServiceError(`bedrock: ${(error as Error).message}`);
    }
    const base = input.config.endpoint ?? `https://bedrock-runtime.${region}.amazonaws.com`;
    const version = input.config.guardrailVersion ?? 'DRAFT';
    const url = `${base}/guardrail/${awsUriEncode(guardrailId)}/version/${awsUriEncode(version)}/apply`;
    // One text block per non-empty segment, so masked output maps back to its segment.
    const indexes: number[] = [];
    const content = input.segments.flatMap((text, i) => {
      if (text === '') return [];
      indexes.push(i);
      return [{ text: { text } }];
    });
    const body = JSON.stringify({ source: isInput(input.stage) ? 'INPUT' : 'OUTPUT', content });
    const headers = signAwsRequest({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      body,
      region,
      credentials,
      service: 'bedrock',
      ...(input.now ? { now: new Date(input.now()) } : {}),
    });
    const answer = await postJson(input, 'bedrock', url, body, headers);
    if (!isObject(answer) || typeof answer.action !== 'string')
      throw new GuardrailServiceError('bedrock: the answer has no "action"');
    if (answer.action !== 'GUARDRAIL_INTERVENED') return { flagged: false };
    const { actions, names } = bedrockAssessments(answer.assessments);
    const categories = names.length > 0 ? names : ['guardrail_intervened'];
    const outputs = Array.isArray(answer.outputs) ? answer.outputs.filter(isObject) : [];
    // Masking only (sensitive information anonymized, nothing blocked): the masked text replaces
    // the original, block by block. Masked outputs that do not map onto the blocks sent cannot be
    // applied: that is a failed check (settled by the fail mode), never the original text passed
    // on as if nothing had been found.
    const masked = !actions.has('BLOCKED') && actions.size > 0;
    if (masked && outputs.length !== indexes.length)
      throw new GuardrailServiceError(
        `bedrock: ${String(outputs.length)} masked outputs for ${String(indexes.length)} text blocks`,
      );
    if (masked) {
      const replacements: (string | undefined)[] = input.segments.map(() => undefined);
      outputs.forEach((output, k) => {
        const at = indexes[k];
        if (
          at !== undefined &&
          typeof output.text === 'string' &&
          output.text !== input.segments[at]
        )
          replacements[at] = output.text;
      });
      return { flagged: true, categories, replacements };
    }
    return { flagged: true, categories };
  },
};

// ───────────── Azure AI Content Safety ─────────────

/** `text:analyze` takes at most 10,000 characters; longer text is analyzed in pieces. */
const AZURE_TEXT_LIMIT = 10_000;
const AZURE_MAX_PIECES = 10;

export const azureContentSafety: ExternalGuardrailAdapter = {
  async check(input) {
    const key = need(input.secret, 'azure_content_safety');
    const endpoint = input.config.endpoint;
    if (!endpoint) throw new GuardrailServiceError('azure_content_safety: endpoint is needed');
    const version = encodeURIComponent(input.config.apiVersion ?? '2024-09-01');
    const headers = { 'ocp-apim-subscription-key': key };
    const threshold = input.config.severityThreshold ?? 4;
    const text = joined(input.segments);
    const pieces: string[] = [];
    for (let at = 0; at < text.length && pieces.length < AZURE_MAX_PIECES; at += AZURE_TEXT_LIMIT)
      pieces.push(text.slice(at, at + AZURE_TEXT_LIMIT));
    if (text.length > AZURE_TEXT_LIMIT * AZURE_MAX_PIECES)
      throw new GuardrailServiceError('azure_content_safety: the text is too long to analyze');
    const categories = new Set<string>();
    const analyses = pieces.map(async (piece) => {
      const answer = await postJson(
        input,
        'azure_content_safety',
        `${endpoint}/contentsafety/text:analyze?api-version=${version}`,
        { text: piece, outputType: 'FourSeverityLevels' },
        headers,
      );
      if (!isObject(answer) || !Array.isArray(answer.categoriesAnalysis))
        throw new GuardrailServiceError(
          'azure_content_safety: the answer has no categoriesAnalysis',
        );
      for (const item of answer.categoriesAnalysis.filter(isObject))
        if (
          typeof item.category === 'string' &&
          typeof item.severity === 'number' &&
          item.severity >= threshold
        )
          categories.add(item.category);
      if (Array.isArray(answer.blocklistsMatch) && answer.blocklistsMatch.length > 0)
        categories.add('blocklist');
    });
    // Prompt Shields judge prompts and documents (tool results), never the model's answer.
    const shield =
      input.config.promptShield !== false && isInput(input.stage)
        ? (async () => {
            const documents = input.segments.filter((s) => s !== '').slice(0, 5);
            const answer = await postJson(
              input,
              'azure_content_safety',
              `${endpoint}/contentsafety/text:shieldPrompt?api-version=${version}`,
              input.stage === 'request'
                ? { userPrompt: text.slice(0, AZURE_TEXT_LIMIT), documents: [] }
                : { userPrompt: '', documents },
              headers,
            );
            if (!isObject(answer))
              throw new GuardrailServiceError('azure_content_safety: the shield answer is empty');
            const prompt = answer.userPromptAnalysis;
            const docs = Array.isArray(answer.documentsAnalysis) ? answer.documentsAnalysis : [];
            if (
              (isObject(prompt) && prompt.attackDetected === true) ||
              docs.some((d) => isObject(d) && d.attackDetected === true)
            )
              categories.add('prompt_attack');
          })()
        : undefined;
    await Promise.all([...analyses, ...(shield ? [shield] : [])]);
    return categories.size > 0
      ? { flagged: true, categories: [...categories] }
      : { flagged: false };
  },
};

// ───────────── Microsoft Presidio ─────────────

interface PresidioEntity {
  entity_type: string;
  start: number;
  end: number;
  score: number;
}

/**
 * Masks the entities as Presidio's default `replace` operator does (`<ENTITY_TYPE>`). Presidio
 * counts offsets in code points (Python strings), so the text is cut by code point.
 */
export function maskEntities(text: string, entities: readonly PresidioEntity[]): string {
  const chars = Array.from(text);
  const sorted = [...entities].sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let at = 0;
  for (const entity of sorted) {
    if (entity.start < at || entity.end <= entity.start || entity.end > chars.length) continue;
    out += chars.slice(at, entity.start).join('') + `<${entity.entity_type}>`;
    at = entity.end;
  }
  return out + chars.slice(at).join('');
}

export const presidio: ExternalGuardrailAdapter = {
  async check(input) {
    const endpoint = input.config.endpoint;
    if (!endpoint) throw new GuardrailServiceError('presidio: endpoint is needed');
    // Presidio has no authentication of its own; a credential goes to the proxy in front of it.
    const headers: Record<string, string> = input.secret
      ? { authorization: `Bearer ${input.secret}` }
      : {};
    const threshold = input.config.scoreThreshold ?? 0.5;
    const categories = new Set<string>();
    const replacements: (string | undefined)[] = input.segments.map(() => undefined);
    await Promise.all(
      input.segments.map(async (text, i) => {
        if (text.trim() === '') return;
        const answer = await postJson(
          input,
          'presidio',
          `${endpoint}/analyze`,
          {
            text,
            language: input.config.language ?? 'en',
            score_threshold: threshold,
            ...(input.config.entities ? { entities: input.config.entities } : {}),
          },
          headers,
        );
        if (!Array.isArray(answer))
          throw new GuardrailServiceError('presidio: the analyzer answer is not a list');
        const found = answer
          .filter(isObject)
          .filter(
            (e): e is PresidioEntity & Record<string, unknown> =>
              typeof e.entity_type === 'string' &&
              typeof e.start === 'number' &&
              typeof e.end === 'number' &&
              typeof e.score === 'number' &&
              e.score >= threshold,
          );
        if (found.length === 0) return;
        for (const entity of found) categories.add(entity.entity_type);
        if (input.config.anonymizerUrl) {
          const anonymized = await postJson(
            input,
            'presidio',
            `${input.config.anonymizerUrl}/anonymize`,
            {
              text,
              analyzer_results: found.map(({ entity_type, start, end, score }) => ({
                entity_type,
                start,
                end,
                score,
              })),
              anonymizers: { DEFAULT: { type: 'replace' } },
            },
            headers,
          );
          if (!isObject(anonymized) || typeof anonymized.text !== 'string')
            throw new GuardrailServiceError('presidio: the anonymizer answer has no text');
          replacements[i] = anonymized.text;
        } else replacements[i] = maskEntities(text, found);
      }),
    );
    return categories.size > 0
      ? { flagged: true, categories: [...categories], replacements }
      : { flagged: false };
  },
};

export const EXTERNAL_ADAPTERS: Readonly<
  Record<ExternalServiceConfig['provider'], ExternalGuardrailAdapter>
> = {
  lakera,
  model_armor: modelArmor,
  bedrock,
  azure_content_safety: azureContentSafety,
  presidio,
};

// ───────────── Result cache ─────────────

const memoryCache = new Map<string, { verdict: ExternalVerdict; until: number }>();
const MEMORY_CACHE_SIZE = 1_000;

/** Test hook. */
export function resetVerdictCache(): void {
  memoryCache.clear();
}

/** Cache key of a verdict: the policy as configured, the stage and the exact texts. */
export function verdictCacheKey(
  policy: Pick<GuardrailPolicy, 'id' | 'config'>,
  stage: GuardrailEvalStage,
  segments: readonly string[],
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([policy.id, policy.config, stage, segments]))
    .digest('hex');
  return `guardrail:verdict:${hash}`;
}

export async function cachedVerdict(
  redis: Redis | undefined,
  key: string,
  now = Date.now(),
): Promise<ExternalVerdict | undefined> {
  if (redis) {
    try {
      const raw = await redis.get(key);
      return raw ? { ...(JSON.parse(raw) as ExternalVerdict), cached: true } : undefined;
    } catch {
      return undefined;
    }
  }
  const hit = memoryCache.get(key);
  if (!hit) return undefined;
  if (hit.until <= now) {
    memoryCache.delete(key);
    return undefined;
  }
  return { ...hit.verdict, cached: true };
}

export function storeVerdict(
  redis: Redis | undefined,
  key: string,
  verdict: ExternalVerdict,
  ttlSeconds: number,
  now = Date.now(),
): void {
  if (ttlSeconds <= 0 || verdict.unavailable) return;
  const { cached: _cached, ...stored } = verdict;
  if (redis) {
    redis.set(key, JSON.stringify(stored), 'EX', ttlSeconds).catch(() => undefined);
    return;
  }
  if (memoryCache.size >= MEMORY_CACHE_SIZE)
    memoryCache.delete(memoryCache.keys().next().value as string);
  memoryCache.set(key, { verdict: stored, until: now + ttlSeconds * 1000 });
}
