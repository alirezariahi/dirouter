/* eslint-disable no-console */
/**
 * Sprint 7 end-to-end checks against the development stack (make up && make seed). Each card has
 * its own module in scripts/e2e/sprint-7/<key>.mjs that exports `register(ctx)` and declares its
 * scenarios with `ctx.scenario(name, fn)`; scenario names start with the card key.
 *
 * MCP clients: the official MCP reference client (`@modelcontextprotocol/sdk`, Streamable HTTP)
 * for the 2025-11-25 era, and plain JSON-RPC requests for the 2026-07-28 era, which the SDK does
 * not speak yet. Card 39.6 adds Claude Code itself (skipped when `claude` is not on PATH).
 *
 * Like sprint 6, the operator's ledger audit (`GET /orgs/{platform}/billing/ledger/check`) must
 * report no mismatch after every scenario that ran and once more at the end of the run: tool
 * prices and guardrail model calls post to the ledger.
 *
 *   node scripts/e2e/sprint-7.mjs          # everything
 *   node scripts/e2e/sprint-7.mjs 38.1     # only scenarios whose name contains one of these
 *   E2E_ONLY=38.1,39.2 node scripts/e2e/sprint-7.mjs   # only these cards' modules
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CreateMessageRequestSchema,
  ElicitRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  adminClient,
  chat,
  createRunner,
  published,
  readEnv,
  request,
  root,
  skip,
  sql,
  urls,
  valkey,
  waitFor,
} from './harness.mjs';

const ORG = 'org_dev';
const PROJECT = 'prj_dev';
const MOCK = 'http://mock-provider:8090';
const MAIL_URL = process.env.E2E_MAIL_URL ?? 'http://mail.localhost';
const PORTAL_URL = process.env.E2E_PORTAL_URL ?? 'http://portal.localhost';
/** The answer the mock captcha accepts; ignored while CAPTCHA_PROVIDER is not set. */
const CAPTCHA = 'mock-pass';
/** The MCP revision of the 2026-07-28 era, which the clients below speak by hand. */
const MODERN = '2026-07-28';
const TAG = randomUUID().replaceAll('-', '').slice(0, 6);
const runner = createRunner();
const { cleanups, finish } = runner;
// A request a failed scenario left running (a held MCP call) must not end the run before cleanup.
process.on('unhandledRejection', (error) => {
  console.error('unhandled rejection:', error instanceof Error ? error.message : error);
});

/**
 * A control-api client that signs in again when its access token ran out (a full run is longer
 * than the token's 15 minutes). `expected` defaults to 200; null skips the status check.
 */
function sessionClient(signIn) {
  let token;
  const call = async (method, path, body, expected = 200) => {
    token ??= await signIn();
    let result = await adminClient(token)(method, path, body, null);
    if (result.response.status === 401 && !path.startsWith('auth/')) {
      token = await signIn();
      result = await adminClient(token)(method, path, body, null);
    }
    if (expected !== null)
      assert.equal(
        result.response.status,
        expected,
        `${method} ${path}: ${result.text.slice(0, 600)}`,
      );
    return result;
  };
  /** The current access token (for `X-DiRouter-User-Token`). */
  call.token = async () => (token ??= await signIn());
  return call;
}

const passwordSignIn = (email, password) => async () =>
  (await adminClient()('POST', 'auth/login', { email, password, captchaToken: CAPTCHA }, 200)).body
    .accessToken;

/** The newest Mailpit message to an address whose text matches, once it has arrived. */
async function mailTo(address, pattern, timeoutMs = 30_000) {
  return waitFor(
    `an email to ${address} matching ${String(pattern)}`,
    async () => {
      const { body } = await request(
        `${MAIL_URL}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`,
      );
      for (const found of body.messages ?? []) {
        const message = (await request(`${MAIL_URL}/api/v1/message/${found.ID}`, {}, 200)).body;
        if (pattern.test(`${message.Subject}\n${message.Text}`)) return message;
      }
      return undefined;
    },
    timeoutMs,
  );
}

/** Reads the JSON-RPC messages of an SSE body one by one. */
async function* sseMessages(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}

let crashed = false;
try {
  const seedAdmin = await readEnv('.data/seed-admin.env');
  const api = sessionClient(
    passwordSignIn(seedAdmin.SEED_ADMIN_EMAIL, seedAdmin.SEED_ADMIN_PASSWORD),
  );
  const org = (method, path, body, expected) => api(method, `orgs/${ORG}/${path}`, body, expected);
  const operatorId = (await api('GET', 'auth/me')).body.id;

  /** The ledger audit must be clean: zero-sum, every transaction balanced, no wallet drifted. */
  async function ledgerAudit() {
    const check = (await org('GET', 'billing/ledger/check')).body;
    assert.deepEqual(
      check,
      { totalUsd: '0.00000000', unbalancedTransactions: 0, driftedWallets: 0, ok: true },
      `ledger audit: ${JSON.stringify(check)}`,
    );
    return check;
  }

  async function scenario(name, run) {
    await runner.scenario(name, async () => {
      await run();
      await ledgerAudit();
    });
  }

  // ── Gateway settings: saved now, put back at the end ──────────────────────────────────────
  const { stored: originalSettings } = (await org('GET', 'config/settings')).body;
  let currentSettings = originalSettings;
  cleanups.push(() => published(() => org('PUT', 'config/settings', originalSettings, null)));
  /** Changes top-level sections of the gateway-wide settings until the end of the run. */
  async function gatewaySettings(patch) {
    currentSettings = { ...currentSettings, ...patch };
    await published(() => org('PUT', 'config/settings', currentSettings));
  }

  // ── Billing settings that a portal sign-up needs ─────────────────────────────────────────
  const originalBilling = (await org('GET', 'billing/settings')).body;
  cleanups.push(() =>
    org('PUT', 'billing/settings', {
      portal: originalBilling.portal,
      topup: originalBilling.topup,
    }),
  );
  await org('PUT', 'billing/settings', {
    portal: { signupEnabled: true, welcomeCreditUsd: '0' },
    topup: { minUsd: '1', maxUsd: '1000' },
  });

  // ── Keys and members of the platform organization ────────────────────────────────────────
  /** Waits until the gateway accepts a new key. */
  const known = (raw, id) =>
    waitFor(`gateway to know key ${id}`, async () => {
      const probe = await fetch(`${urls.gateway}/v1/models`, {
        headers: { authorization: `Bearer ${raw}` },
      });
      return probe.status === 200;
    });

  /**
   * A virtual key of `prj_dev`, revoked at the end. `call` is the control-api client that creates
   * it (the operator by default, or a member's), so the key belongs to that user.
   */
  async function key(label, extra = {}, call = org) {
    const created = (
      await published(() =>
        call('POST', 'keys', { name: `s7-${label}-${TAG}`, projectId: PROJECT, ...extra }, 201),
      )
    ).body;
    cleanups.push(() => org('POST', `keys/${created.id}/revoke`, undefined, null));
    await known(created.key, created.id);
    return created;
  }

  let members = 0;
  /** A new member of the platform organization (invited and accepted), removed at the end. */
  async function member(role = 'MEMBER') {
    members += 1;
    const email = `s7-${role.toLowerCase()}-${TAG}-${String(members)}@e2e.test`;
    const password = `s7-e2e-${randomUUID()}`;
    const invite = (await org('POST', 'invitations', { email, role }, 201)).body;
    const accepted = (
      await adminClient()(
        'POST',
        'auth/invitations/accept',
        { token: invite.token, name: `S7 ${role}`, password },
        200,
      )
    ).body;
    cleanups.push(() => org('DELETE', `members/${accepted.user.id}`, undefined, null));
    let first = accepted.accessToken;
    const user = sessionClient(async () => {
      if (first) {
        const token = first;
        first = undefined;
        return token;
      }
      return passwordSignIn(email, password)();
    });
    const call = (method, path, body, expected) =>
      user(method, `orgs/${ORG}/${path}`, body, expected);
    return { id: accepted.user.id, email, user, org: call };
  }

  // ── Portal customers (prepaid organizations) ─────────────────────────────────────────────
  let customers = 0;
  /** A new verified portal customer, signed up through the public API like a visitor. */
  async function customer(label) {
    customers += 1;
    await valkey(
      'EVAL',
      "for _, k in ipairs(redis.call('KEYS', 'portal:signups:*')) do redis.call('DEL', k) end",
      '0',
    );
    const email = `s7-${label}-${TAG}-${String(customers)}@example.com`;
    const password = `s7-e2e-${randomUUID()}`;
    const signup = await request(
      `${urls.admin}/api/v1/portal/signup`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PORTAL_URL },
        body: JSON.stringify({ name: `S7 ${label}`, email, password, captchaToken: CAPTCHA }),
      },
      201,
    );
    let first = signup.body.accessToken;
    const user = sessionClient(async () => {
      if (first) {
        const token = first;
        first = undefined;
        return token;
      }
      return passwordSignIn(email, password)();
    });
    const me = (await user('GET', 'auth/me')).body;
    const id = me.organizations[0].id;
    const cust = (method, path, body, expected) =>
      user(method, `orgs/${id}/${path}`, body, expected);
    const message = await mailTo(email, /verify-email\?token=/);
    const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(message.Text)?.[1];
    await request(
      `${urls.admin}/api/v1/portal/verify-email`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PORTAL_URL },
        body: JSON.stringify({ token }),
      },
      200,
    );
    return {
      id,
      email,
      user,
      cust,
      balance: async () => Number((await cust('GET', 'wallet')).body.wallet.balanceUsd),
      /** An API key in the default project, once the gateway knows it. */
      async key(name = 'key', extra = {}) {
        const project = (await cust('GET', 'projects')).body.find((p) => p.slug === 'default');
        const created = (
          await published(() =>
            cust('POST', 'keys', { name: `${name}-${TAG}`, projectId: project.id, ...extra }, 201),
          )
        ).body;
        await known(created.key, created.id);
        return created;
      },
    };
  }

  /** Operator credit on a customer's balance. */
  const adjust = (customerId, amountUsd, reason = 's7 e2e') =>
    org(
      'POST',
      `billing/wallets/${customerId}/adjustments`,
      { amountUsd, reason, idempotencyKey: randomUUID() },
      201,
    );

  /** A platform provider on the mock and one public model on it, both removed at the end. */
  async function publicModel(label, { secret, pricing, type = 'openai-compatible' } = {}) {
    const slug = `s7-${label}-${TAG}`;
    const provider = (
      await org(
        'POST',
        'providers',
        {
          name: slug,
          slug,
          type,
          baseUrl: `${MOCK}/v1`,
          credentials: [{ name: 'platform', secret: secret ?? `s7-platform-${label}-${TAG}` }],
        },
        201,
      )
    ).body;
    cleanups.push(() => org('DELETE', `providers/${provider.id}`, undefined, null));
    const model = (
      await published(() =>
        org(
          'POST',
          'models',
          {
            providerId: provider.id,
            upstreamModel: 'mock-small',
            slug: `s7/${label}-${TAG}`,
            isPublic: true,
            pricing: pricing ?? { inputPerMTok: '1000', outputPerMTok: '2000' },
          },
          201,
        ),
      )
    ).body;
    cleanups.push(() => org('DELETE', `models/${model.id}`, undefined, null));
    return { provider, model, slug: model.slug };
  }

  /**
   * A private provider and model of the platform organization on the mock. `secret` steers the
   * mock (`mock:<directives>`); `type` `anthropic` sends the Messages API to the mock;
   * `providerOptions` are the provider's options (for example `allowedBetas`).
   */
  async function privateModel(
    label,
    { secret, type = 'openai-compatible', upstream, extra, providerOptions } = {},
  ) {
    const slug = `s7-${label}-${TAG}`;
    const provider = (
      await org(
        'POST',
        'providers',
        {
          name: slug,
          slug,
          type,
          baseUrl: type === 'anthropic' ? MOCK : `${MOCK}/v1`,
          credentials: [{ name: 'mock', secret: secret ?? `s7-${label}-${TAG}` }],
          ...(providerOptions ? { options: providerOptions } : {}),
        },
        201,
      )
    ).body;
    cleanups.push(() => org('DELETE', `providers/${provider.id}`, undefined, null));
    const model = (
      await published(() =>
        org(
          'POST',
          'models',
          {
            providerId: provider.id,
            upstreamModel: upstream ?? 'mock-small',
            slug: `s7/${label}-${TAG}`,
            pricing: { inputPerMTok: '1', outputPerMTok: '2' },
            ...extra,
          },
          201,
        ),
      )
    ).body;
    cleanups.push(() => org('DELETE', `models/${model.id}`, undefined, null));
    return { provider, model, slug: model.slug };
  }

  // ── MCP ───────────────────────────────────────────────────────────────────────────────────
  /** An MCP server registered by `call` (the operator by default), deleted at the end. */
  async function mcpServer(label, path, extra = {}, call = org) {
    const slug = `s7${label}${TAG}`;
    const server = (
      await published(() =>
        call(
          'POST',
          'mcp/servers',
          { name: `S7 ${label}`, slug, url: `${MOCK}${path}`, ...extra },
          201,
        ),
      )
    ).body;
    cleanups.push(() => call('DELETE', `mcp/servers/${server.id}`, undefined, null));
    return server;
  }

  /**
   * One JSON-RPC message to an MCP endpoint of the gateway (`/mcp` by default), as a plain
   * client would send it. The answer may be JSON or a one-message SSE stream.
   */
  async function rpc(raw, method, params, { path = '/mcp', headers = {}, id = 1 } = {}) {
    const response = await fetch(`${urls.gateway}${path}`, {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
      headers: {
        authorization: `Bearer ${raw}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    const text = await response.text();
    let body;
    if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const messages = text
        .split('\n\n')
        .map((frame) =>
          frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n'),
        )
        .filter(Boolean)
        .map((data) => JSON.parse(data));
      body = messages.find((m) => m.id === id) ?? messages.at(-1);
    } else {
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
    }
    return { status: response.status, headers: response.headers, body, text };
  }

  /** Sorted tool names `raw` sees at `path` (a plain `tools/list`). */
  const toolNames = async (raw, path = '/mcp', headers = {}) => {
    const answer = await rpc(raw, 'tools/list', {}, { path, headers });
    assert.equal(answer.status, 200, answer.text.slice(0, 400));
    return (answer.body.result?.tools ?? []).map((t) => t.name).sort();
  };

  /**
   * A 2026-07-28 client (no handshake; `_meta` and the `Mcp-*` headers on every request), which
   * the SDK does not speak yet.
   */
  function modernClient(raw, capabilities = {}, path = '/mcp') {
    let id = 100;
    const send = (method, params = {}, extraHeaders = {}) => {
      const name =
        method === 'resources/read'
          ? params.uri
          : method === 'tools/call' || method === 'prompts/get'
            ? params.name
            : undefined;
      id += 1;
      return rpc(
        raw,
        method,
        {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN,
            'io.modelcontextprotocol/clientInfo': { name: 'dirouter-e2e', version: '7' },
            'io.modelcontextprotocol/clientCapabilities': capabilities,
          },
        },
        {
          path,
          id,
          headers: {
            'mcp-protocol-version': MODERN,
            'mcp-method': method,
            ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
            ...extraHeaders,
          },
        },
      );
    };
    return { send };
  }

  /**
   * The official MCP reference client (`@modelcontextprotocol/sdk`) over Streamable HTTP,
   * connected to `path` with `raw`. `onElicit` and `onSample` answer the server's requests and
   * declare the capabilities. Closed at the end of the run if the scenario does not.
   */
  async function sdkClient(raw, path = '/mcp', { onElicit, onSample, headers = {} } = {}) {
    const client = new Client(
      { name: 'dirouter-e2e', version: '7.0.0' },
      {
        capabilities: {
          ...(onElicit ? { elicitation: { form: {}, url: {} } } : {}),
          ...(onSample ? { sampling: {} } : {}),
        },
      },
    );
    if (onElicit) client.setRequestHandler(ElicitRequestSchema, (req) => onElicit(req.params));
    if (onSample)
      client.setRequestHandler(CreateMessageRequestSchema, (req) => onSample(req.params));
    const transport = new StreamableHTTPClientTransport(new URL(`${urls.gateway}${path}`), {
      requestInit: { headers: { authorization: `Bearer ${raw}`, ...headers } },
    });
    await client.connect(transport);
    cleanups.push(() => client.close());
    return client;
  }

  /** The gateway's MCP call log of a key, once it holds at least `count` calls. */
  const mcpCalls = (apiKeyId, count = 1, call = org) =>
    waitFor(
      `${String(count)} MCP call(s) of ${apiKeyId} in the log`,
      async () => {
        const calls = (await call('GET', `mcp/calls?apiKeyId=${apiKeyId}&limit=200`)).body;
        return calls.length >= count ? calls : undefined;
      },
      30_000,
    );

  // ── Guardrails ────────────────────────────────────────────────────────────────────────────
  /** A guardrail policy created by `call` (the operator by default), deleted at the end. */
  async function guardrail(body, call = org) {
    const created = (
      await published(() => call('POST', 'guardrails', { name: `s7 ${TAG}`, ...body }, 201))
    ).body;
    cleanups.push(() => call('DELETE', `guardrails/${created.id}`, undefined, null));
    return created;
  }

  // ── Requests and the mock ────────────────────────────────────────────────────────────────
  /** A chat request with one user message. */
  const ask = (raw, model, content, { headers = {}, extra = {}, max = 16 } = {}) =>
    chat(raw, { model, max_tokens: max, messages: [{ role: 'user', content }], ...extra }, headers);

  /** The request log row of a request once the worker wrote it. */
  const logged = (id) =>
    waitFor(`request ${String(id)} in request_log`, async () => {
      const row = await sql(
        `SELECT cost_usd, charge_usd, coalesce(requested_model, ''), coalesce(route_decision::text, 'null') FROM request_log WHERE id = '${String(id)}'`,
      );
      if (!row) return undefined;
      const [cost, charge, requestedModel, ...decision] = row.split('|');
      return { cost, charge, requestedModel, routeDecision: JSON.parse(decision.join('|')) };
    });

  const mockStats = async () => (await request(`${urls.mock}/__mock/stats`, {}, 200)).body;
  /** The last body the mock received whose JSON contains `marker`. */
  const mockBody = async (marker) =>
    [...(await mockStats()).last].reverse().find((b) => JSON.stringify(b).includes(marker));
  const guardrailServices = async () =>
    (await request(`${urls.mock}/__mock/guardrails`, {}, 200)).body;

  const ctx = {
    scenario,
    cleanups,
    api,
    org,
    ORG,
    PROJECT,
    TAG,
    MOCK,
    MODERN,
    PORTAL_URL,
    operatorId,
    gatewaySettings,
    key,
    member,
    customer,
    adjust,
    publicModel,
    privateModel,
    mcpServer,
    rpc,
    toolNames,
    modernClient,
    sdkClient,
    sseMessages,
    mcpCalls,
    guardrail,
    ask,
    logged,
    mockStats,
    mockBody,
    guardrailServices,
    ledgerAudit,
    skip,
  };
  const dir = join(root, 'scripts/e2e/sprint-7');
  // E2E_ONLY=38.1,39.2 runs only those cards' modules (the closing ledger audit always runs).
  const only = (process.env.E2E_ONLY ?? '').split(',').filter(Boolean);
  const modules = readdirSync(dir)
    .filter((f) => f.endsWith('.mjs'))
    .filter((f) => only.length === 0 || only.some((card) => f === `${card}.mjs`))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const file of modules) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    await mod.register(ctx);
  }

  await runner.scenario(
    '39.6 the ledger audit after the whole run reports no mismatch',
    async () => {
      await ledgerAudit();
    },
  );
} catch (error) {
  crashed = true;
  console.error(error);
} finally {
  await finish(crashed);
}
