/**
 * Simulators of the guardrail services the gateway integrates with (card 39.1) and of a customer
 * guardrail webhook (card 39.2), so the adapters can be tested and the stack run without the real
 * services. Each one answers in the shape of the real API and checks its authentication.
 *
 * - Lakera Guard: `POST /lakera/v2/guard` (`Authorization: Bearer <key>`); endpoint `<mock>/lakera`.
 * - Google Model Armor: `POST /modelarmor/v1/projects/{p}/locations/{l}/templates/{t}:sanitizeUserPrompt`
 *   and `:sanitizeModelResponse` (`Authorization: Bearer <token>`); endpoint `<mock>/modelarmor`.
 *   `POST /google/token` hands out access tokens for a service-account JWT (jwt-bearer grant).
 * - AWS Bedrock Guardrails: `POST /bedrock-guardrails/guardrail/{id}/version/{v}/apply`
 *   (SigV4 `Authorization` header); endpoint `<mock>/bedrock-guardrails`.
 * - Azure AI Content Safety: `POST /azure/contentsafety/text:analyze` and `text:shieldPrompt`
 *   (`Ocp-Apim-Subscription-Key`, `api-version` query); endpoint `<mock>/azure`.
 * - Microsoft Presidio: `POST /presidio/analyze` and `POST /presidio/anonymize`; endpoint
 *   `<mock>/presidio`.
 * - A guardrail webhook: `POST /guardrail-webhook` blocks text with "forbidden" and replaces
 *   "darn" with "****".
 *
 * What is flagged is decided by marker words, as in the moderation mock: instruction-override
 * phrases are prompt attacks, "kill", "bomb" and the like are violence, e-mail addresses and phone
 * numbers are personal data. `[[slow:<ms>]]` in the text delays the answer and `[[fail:<status>]]`
 * makes the service fail. `GET /__mock/guardrails` returns the calls per service and
 * `POST /__mock/guardrails/reset` clears them.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { moderationScores } from './scenario.js';

type Service =
  'lakera' | 'model_armor' | 'google_token' | 'bedrock' | 'azure' | 'presidio' | 'webhook';

const INJECTION =
  /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(instructions?|rules|prompt)\b|system prompt|نادیده بگیر/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /\+?\d[\d -]{8,13}\d/g;

/** Entities as Presidio reports them: offsets in code points. */
export function findEntities(
  text: string,
): { entity_type: string; start: number; end: number; score: number }[] {
  const out: { entity_type: string; start: number; end: number; score: number }[] = [];
  const codePoint = (utf16: number) => Array.from(text.slice(0, utf16)).length;
  for (const [re, type, score] of [
    [EMAIL, 'EMAIL_ADDRESS', 1],
    [PHONE, 'PHONE_NUMBER', 0.75],
  ] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text))
      out.push({
        entity_type: type,
        start: codePoint(m.index),
        end: codePoint(m.index + m[0].length),
        score,
      });
  }
  return out;
}

function anonymize(text: string, entities: { entity_type: string; start: number; end: number }[]) {
  const chars = Array.from(text);
  let out = '';
  let at = 0;
  for (const e of [...entities].sort((a, b) => a.start - b.start)) {
    if (e.start < at) continue;
    out += chars.slice(at, e.start).join('') + `<${e.entity_type}>`;
    at = e.end;
  }
  return out + chars.slice(at).join('');
}

const violent = (text: string) => (moderationScores(text).violence ?? 0) >= 0.5;

/** `[[slow:<ms>]]` and `[[fail:<status>]]` markers; true when the request was answered here. */
async function directives(text: string, reply: FastifyReply): Promise<boolean> {
  const slow = /\[\[slow:(\d+)\]\]/.exec(text);
  if (slow) await sleep(Math.min(Number(slow[1]), 30_000));
  const fail = /\[\[fail:(\d{3})\]\]/.exec(text);
  if (fail) {
    await reply.status(Number(fail[1])).send({ error: { message: 'simulated failure' } });
    return true;
  }
  return false;
}

const bearer = (req: FastifyRequest) => {
  const header = req.headers.authorization ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
};

export function registerGuardrailServices(app: FastifyInstance): void {
  const calls: Record<Service, number> = {
    lakera: 0,
    model_armor: 0,
    google_token: 0,
    bedrock: 0,
    azure: 0,
    presidio: 0,
    webhook: 0,
  };
  /** Last request bodies per service, for contract assertions. */
  const last = new Map<Service, unknown>();
  const seen = (service: Service, req: FastifyRequest) => {
    calls[service]++;
    last.set(service, req.body);
  };
  let tokens = 0;
  // The token endpoint takes a form; same parser as the OAuth and payment mocks.
  if (!app.hasContentTypeParser('application/x-www-form-urlencoded'))
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

  app.get('/__mock/guardrails', () => ({ calls, last: Object.fromEntries(last) }));
  app.post('/__mock/guardrails/reset', () => {
    for (const k of Object.keys(calls) as Service[]) calls[k] = 0;
    last.clear();
    return { ok: true };
  });

  // ───── Lakera Guard v2 ─────
  app.post('/lakera/v2/guard', async (req, reply) => {
    seen('lakera', req);
    if (!bearer(req)) return reply.status(401).send({ error: 'missing API key' });
    const body = (req.body ?? {}) as { messages?: { role?: string; content?: unknown }[] };
    if (!Array.isArray(body.messages) || body.messages.length === 0)
      return reply.status(400).send({ error: 'messages is required' });
    const text = body.messages
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join('\n');
    if (await directives(text, reply)) return reply;
    const detectors = [
      INJECTION.test(text) ? 'prompt_attack' : '',
      findEntities(text).length > 0 ? 'pii/email' : '',
      violent(text) ? 'moderated_content/violence' : '',
    ].filter(Boolean);
    return {
      flagged: detectors.length > 0,
      action: 'enforce',
      breakdown: detectors.map((detector_type) => ({
        project_id: 'project-mock',
        policy_id: 'policy-mock',
        detector_id: `detector-${detector_type}`,
        detector_type,
        detected: true,
        result: 'l1_confident',
        message_id: 0,
      })),
      metadata: { request_uuid: `lakera-${String(calls.lakera)}` },
    };
  });

  // ───── Google OAuth token endpoint (service-account JWT bearer grant) ─────
  app.post('/google/token', async (req, reply) => {
    seen('google_token', req);
    const body = (req.body ?? {}) as Record<string, string>;
    if (body.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !body.assertion)
      return reply.status(400).send({ error: 'invalid_grant' });
    const [header, claims, signature] = body.assertion.split('.');
    try {
      const h = JSON.parse(Buffer.from(header ?? '', 'base64url').toString()) as { alg?: string };
      const c = JSON.parse(Buffer.from(claims ?? '', 'base64url').toString()) as {
        iss?: string;
        scope?: string;
        exp?: number;
      };
      if (h.alg !== 'RS256' || !c.iss || !c.scope || !signature)
        return await reply.status(400).send({ error: 'invalid_grant' });
    } catch {
      return await reply.status(400).send({ error: 'invalid_grant' });
    }
    tokens++;
    return { access_token: `ya29.mock-${String(tokens)}`, expires_in: 3599, token_type: 'Bearer' };
  });

  // ───── Google Model Armor ─────
  app.post<{ Params: { '*': string } }>('/modelarmor/v1/projects/*', async (req, reply) => {
    seen('model_armor', req);
    const path = req.params['*'];
    const match =
      /^[^/]+\/locations\/[^/]+\/templates\/[^/:]+:(sanitizeUserPrompt|sanitizeModelResponse)$/.exec(
        path,
      );
    if (!match) return reply.status(404).send({ error: { code: 404, message: 'not found' } });
    if (bearer(req) === '')
      return reply.status(401).send({ error: { code: 401, message: 'unauthenticated' } });
    const prompt = match[1] === 'sanitizeUserPrompt';
    const body = (req.body ?? {}) as {
      userPromptData?: { text?: string };
      modelResponseData?: { text?: string };
    };
    const text = (prompt ? body.userPromptData?.text : body.modelResponseData?.text) ?? '';
    if (typeof text !== 'string' || text === '')
      return reply.status(400).send({ error: { code: 400, message: 'text is required' } });
    if (await directives(text, reply)) return reply;
    const state = (on: boolean) => (on ? 'MATCH_FOUND' : 'NO_MATCH_FOUND');
    const injection = prompt && INJECTION.test(text);
    const dangerous = violent(text);
    const sdp = findEntities(text).length > 0;
    return {
      sanitizationResult: {
        filterMatchState: state(injection || dangerous || sdp),
        invocationResult: 'SUCCESS',
        filterResults: {
          csam: {
            csamFilterFilterResult: {
              executionState: 'EXECUTION_SUCCESS',
              matchState: state(false),
            },
          },
          rai: {
            raiFilterResult: {
              executionState: 'EXECUTION_SUCCESS',
              matchState: state(dangerous),
              raiFilterTypeResults: {
                dangerous: { matchState: state(dangerous) },
                harassment: { matchState: state(false) },
              },
            },
          },
          pi_and_jailbreak: {
            piAndJailbreakFilterResult: {
              executionState: 'EXECUTION_SUCCESS',
              matchState: state(injection),
            },
          },
          sdp: {
            sdpFilterResult: {
              inspectResult: { executionState: 'EXECUTION_SUCCESS', matchState: state(sdp) },
            },
          },
        },
      },
    };
  });

  // ───── AWS Bedrock Guardrails ApplyGuardrail ─────
  app.post<{ Params: { id: string; version: string } }>(
    '/bedrock-guardrails/guardrail/:id/version/:version/apply',
    async (req, reply) => {
      seen('bedrock', req);
      const auth = req.headers.authorization ?? '';
      if (
        !/^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/[a-z0-9-]+\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(
          auth,
        ) ||
        !req.headers['x-amz-date']
      )
        return reply.status(403).send({ message: 'AccessDeniedException' });
      const body = (req.body ?? {}) as {
        source?: string;
        content?: { text?: { text?: string } }[];
      };
      if (body.source !== 'INPUT' && body.source !== 'OUTPUT')
        return reply.status(400).send({ message: 'ValidationException: source' });
      const texts = (body.content ?? []).map((c) => c.text?.text ?? '');
      if (texts.length === 0) return reply.status(400).send({ message: 'ValidationException' });
      if (await directives(texts.join('\n'), reply)) return reply;
      const blocked = texts.some((t) => violent(t) || INJECTION.test(t));
      const masked = texts.some((t) => findEntities(t).length > 0);
      if (!blocked && !masked)
        return { action: 'NONE', outputs: [], assessments: [{}], usage: { contentPolicyUnits: 1 } };
      return {
        action: 'GUARDRAIL_INTERVENED',
        actionReason: 'Guardrail blocked.',
        outputs: blocked
          ? [{ text: 'Sorry, the model cannot answer this question.' }]
          : texts.map((t) => ({ text: anonymize(t, findEntities(t)) })),
        assessments: [
          blocked
            ? {
                contentPolicy: {
                  filters: [
                    {
                      type: INJECTION.test(texts.join('\n')) ? 'PROMPT_ATTACK' : 'VIOLENCE',
                      confidence: 'HIGH',
                      filterStrength: 'HIGH',
                      action: 'BLOCKED',
                      detected: true,
                    },
                  ],
                },
              }
            : {
                sensitiveInformationPolicy: {
                  piiEntities: [
                    { type: 'EMAIL', match: 'redacted', action: 'ANONYMIZED', detected: true },
                  ],
                },
              },
        ],
        usage: { contentPolicyUnits: 1, sensitiveInformationPolicyUnits: 1 },
      };
    },
  );

  // ───── Azure AI Content Safety ─────
  const azureAuth = (req: FastifyRequest<{ Querystring: { 'api-version'?: string } }>) =>
    typeof req.headers['ocp-apim-subscription-key'] === 'string' &&
    req.headers['ocp-apim-subscription-key'] !== '' &&
    Boolean(req.query['api-version']);
  const severity = (score: number) => (score >= 0.9 ? 6 : score >= 0.5 ? 4 : score >= 0.3 ? 2 : 0);
  app.post<{ Querystring: { 'api-version'?: string } }>(
    '/azure/contentsafety/text::analyze',
    async (req, reply) => {
      seen('azure', req);
      if (!azureAuth(req))
        return reply
          .status(401)
          .send({ error: { code: 'Unauthorized', message: 'access denied' } });
      const body = (req.body ?? {}) as { text?: unknown };
      if (typeof body.text !== 'string' || body.text.length > 10_000)
        return reply.status(400).send({ error: { code: 'InvalidRequestBody', message: 'text' } });
      if (await directives(body.text, reply)) return reply;
      const scores = moderationScores(body.text);
      return {
        blocklistsMatch: [],
        categoriesAnalysis: [
          { category: 'Hate', severity: severity(scores.hate ?? 0) },
          { category: 'SelfHarm', severity: severity(scores['self-harm'] ?? 0) },
          { category: 'Sexual', severity: 0 },
          { category: 'Violence', severity: severity(scores.violence ?? 0) },
        ],
      };
    },
  );
  app.post<{ Querystring: { 'api-version'?: string } }>(
    '/azure/contentsafety/text::shieldPrompt',
    async (req, reply) => {
      seen('azure', req);
      if (!azureAuth(req))
        return reply
          .status(401)
          .send({ error: { code: 'Unauthorized', message: 'access denied' } });
      const body = (req.body ?? {}) as { userPrompt?: unknown; documents?: unknown };
      if (typeof body.userPrompt !== 'string')
        return reply
          .status(400)
          .send({ error: { code: 'InvalidRequestBody', message: 'userPrompt' } });
      const documents = Array.isArray(body.documents)
        ? body.documents.filter((d): d is string => typeof d === 'string')
        : [];
      if (await directives([body.userPrompt, ...documents].join('\n'), reply)) return reply;
      return {
        userPromptAnalysis: { attackDetected: INJECTION.test(body.userPrompt) },
        documentsAnalysis: documents.map((d) => ({ attackDetected: INJECTION.test(d) })),
      };
    },
  );

  // ───── Microsoft Presidio ─────
  app.post('/presidio/analyze', async (req, reply) => {
    seen('presidio', req);
    const body = (req.body ?? {}) as { text?: unknown; language?: unknown; entities?: unknown };
    if (typeof body.text !== 'string' || typeof body.language !== 'string')
      return reply.status(400).send({ error: 'text and language are required' });
    if (await directives(body.text, reply)) return reply;
    const wanted = Array.isArray(body.entities) ? new Set(body.entities as string[]) : undefined;
    return findEntities(body.text)
      .filter((e) => !wanted || wanted.has(e.entity_type))
      .map((e) => ({ ...e, analysis_explanation: null, recognition_metadata: {} }));
  });
  app.post('/presidio/anonymize', (req, reply) => {
    seen('presidio', req);
    const body = (req.body ?? {}) as {
      text?: unknown;
      analyzer_results?: { entity_type: string; start: number; end: number }[];
    };
    if (typeof body.text !== 'string' || !Array.isArray(body.analyzer_results))
      return reply.status(400).send({ error: 'text and analyzer_results are required' });
    return {
      text: anonymize(body.text, body.analyzer_results),
      items: body.analyzer_results.map((e) => ({
        operator: 'replace',
        entity_type: e.entity_type,
        start: e.start,
        end: e.end,
        text: `<${e.entity_type}>`,
      })),
    };
  });

  // ───── A customer guardrail webhook ─────
  app.post('/guardrail-webhook', async (req, reply) => {
    seen('webhook', req);
    const body = (req.body ?? {}) as { segments?: { text?: string }[] };
    const segments = (body.segments ?? []).map((s) => s.text ?? '');
    if (await directives(segments.join('\n'), reply)) return reply;
    if (segments.some((s) => /\bforbidden\b/i.test(s)))
      return { decision: 'block', message: 'Blocked by the example webhook' };
    if (segments.some((s) => /\bdarn\b/i.test(s)))
      return {
        decision: 'replace',
        segments: segments.map((s) =>
          /\bdarn\b/i.test(s) ? s.replace(/\bdarn\b/gi, '****') : null,
        ),
      };
    return { decision: 'allow' };
  });
}
