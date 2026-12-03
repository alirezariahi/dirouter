/* eslint-disable no-console */
/**
 * Sprint 6 end-to-end checks against the development stack (make up && make seed). Each card has
 * its own module in scripts/e2e/sprint-6/<key>.mjs that exports `register(ctx)` and declares its
 * scenarios with `ctx.scenario(name, fn)`; scenario names start with the card key.
 *
 * Card 37.1: after every scenario that ran, and once more at the end of the run, the operator's
 * ledger audit (`GET /orgs/{platform}/billing/ledger/check`) must report no mismatch; a scenario
 * whose audit fails is a failed scenario.
 *
 *   node scripts/e2e/sprint-6.mjs          # everything
 *   node scripts/e2e/sprint-6.mjs 35.1     # only scenarios whose name contains one of these
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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
const MOCK = 'http://mock-provider:8090';
const MAIL_URL = process.env.E2E_MAIL_URL ?? 'http://mail.localhost';
const PORTAL_URL = process.env.E2E_PORTAL_URL ?? 'http://portal.localhost';
/** The answer the mock captcha accepts; ignored while CAPTCHA_PROVIDER is not set. */
const CAPTCHA = 'mock-pass';
const TAG = randomUUID().slice(0, 6);
const runner = createRunner();
const { cleanups, finish } = runner;

/**
 * A control-api client that signs in again when its access token ran out (a full run is longer
 * than the token's 15 minutes). `expected` defaults to 200; null skips the status check.
 */
function sessionClient(signIn) {
  let token;
  return async (method, path, body, expected = 200) => {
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

let crashed = false;
try {
  const seedAdmin = await readEnv('.data/seed-admin.env');
  const api = sessionClient(
    passwordSignIn(seedAdmin.SEED_ADMIN_EMAIL, seedAdmin.SEED_ADMIN_PASSWORD),
  );
  const org = (method, path, body, expected) => api(method, `orgs/${ORG}/${path}`, body, expected);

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

  // ── Billing settings: saved now, put back at the end ──────────────────────────────────────
  const original = (await org('GET', 'billing/settings')).body;
  const sections = ['exchangeRates', 'topup', 'fx', 'providers', 'portal', 'referral', 'refunds'];
  cleanups.push(() =>
    org('PUT', 'billing/settings', Object.fromEntries(sections.map((s) => [s, original[s]])), null),
  );
  /** Changes some sections of the billing settings; the sections left out keep their value. */
  const billing = async (patch) => (await org('PUT', 'billing/settings', patch)).body;
  const GATEWAYS = ['zarinpal', 'zibal', 'nextpay', 'vandar', 'stripe'];
  await billing({
    exchangeRates: { IRR: '1000000' },
    fx: { source: 'manual', marginPercent: '0', staleAfterMinutes: 120 },
    topup: { minUsd: '1', maxUsd: '1000' },
    providers: GATEWAYS,
    portal: { signupEnabled: true, welcomeCreditUsd: '0' },
  });

  // ── Customers ─────────────────────────────────────────────────────────────────────────────
  let customers = 0;
  /**
   * A new portal customer (its own prepaid organization), signed up through the public API like a
   * visitor and, unless `verify` is false, verified with the link emailed to Mailpit.
   */
  async function customer(label, { verify = true } = {}) {
    customers += 1;
    // The sign-up limit per client address: this run signs up more than a visitor would.
    await valkey(
      'EVAL',
      "for _, k in ipairs(redis.call('KEYS', 'portal:signups:*')) do redis.call('DEL', k) end",
      '0',
    );
    const email = `s6-${label}-${TAG}-${String(customers)}@example.com`;
    const password = `s6-e2e-${randomUUID()}`;
    const signup = await request(
      `${urls.admin}/api/v1/portal/signup`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PORTAL_URL },
        body: JSON.stringify({
          name: `S6 ${label}`,
          email,
          password,
          captchaToken: CAPTCHA,
        }),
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
    const self = {
      id,
      email,
      password,
      user,
      cust,
      verified: false,
      async verify() {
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
        self.verified = true;
      },
      /** The wallet summary (`balanceUsd`, `grantedUsd`, …). */
      wallet: async () => (await cust('GET', 'wallet')).body.wallet,
      balance: async () => Number((await cust('GET', 'wallet')).body.wallet.balanceUsd),
      /** An API key in the default project, once the gateway knows it. */
      async key(name = 'key') {
        const project = (await cust('GET', 'projects')).body.find((p) => p.slug === 'default');
        const created = (
          await published(() =>
            cust('POST', 'keys', { name: `${name}-${TAG}`, projectId: project.id }, 201),
          )
        ).body;
        await waitFor(`gateway to know key ${created.id}`, async () => {
          const probe = await fetch(`${urls.gateway}/v1/models`, {
            headers: { authorization: `Bearer ${created.key}` },
          });
          return probe.status === 200;
        });
        return created;
      },
    };
    if (verify) await self.verify();
    return self;
  }

  /** Operator credit (or debit, with a minus sign) on a customer's plain balance. */
  const adjust = (customerId, amountUsd, reason = 's6 e2e') =>
    org(
      'POST',
      `billing/wallets/${customerId}/adjustments`,
      { amountUsd, reason, idempotencyKey: randomUUID() },
      201,
    );

  // ── Payments through the mock gateways ────────────────────────────────────────────────────
  /**
   * The payer's browser after `POST wallet/payments`: the gateway's page (the mock's address
   * inside Compose is swapped for Traefik's), our callback, then the return page.
   */
  async function follow(redirectUrl, query = '') {
    const page = await fetch(`${redirectUrl.replace(MOCK, urls.mock)}${query}`, {
      redirect: 'manual',
    });
    const callback = page.headers.get('location');
    assert.ok(callback, `the gateway page sent the payer back (${String(page.status)})`);
    const landing = await fetch(callback, { redirect: 'manual' });
    const location = landing.headers.get('location');
    return {
      callback,
      landing: location ? new URL(location) : undefined,
      status: location ? new URL(location).searchParams.get('status') : undefined,
    };
  }

  /** Starts a top-up for a customer and pays it (or cancels it with `result: 'NOK'`). */
  async function pay(who, body, { result } = {}) {
    const started = (await who.cust('POST', 'wallet/payments', body, 201)).body;
    const query = result
      ? `?result=${started.provider === 'stripe' && result === 'OK' ? 'paid' : result}`
      : '';
    const run = await follow(started.redirectUrl, query);
    const payment = (await who.cust('GET', `wallet/payments/${started.paymentId}`)).body;
    return { ...started, ...run, payment };
  }

  /** Ledger transactions (kind and metadata) by idempotency key. */
  async function ledgerTransaction(key) {
    const row = await sql(
      `SELECT id || '|' || kind || '|' || coalesce(metadata::text, 'null') FROM wallet_transactions WHERE idempotency_key = '${key}'`,
    );
    if (!row) return undefined;
    const lines = row.split('\n');
    const [id, kind, ...meta] = lines[0].split('|');
    return { id, kind, metadata: JSON.parse(meta.join('|')), count: lines.length };
  }

  /** A customer wallet's entry for a ledger transaction, in USD. */
  const walletEntry = async (customerId, key) =>
    sql(`SELECT e.amount_usd FROM wallet_entries e
      JOIN wallet_transactions t ON t.id = e.transaction_id
      JOIN wallets w ON w.id = e.wallet_id AND w.organization_id = '${customerId}'
      WHERE t.idempotency_key = '${key}'`);

  // ── Public platform models on the mock provider ──────────────────────────────────────────
  /**
   * A platform provider on the mock and one public model on it, both removed at the end. `secret`
   * is the platform credential (a `mock:` directive steers the mock), `sale` the sale price.
   */
  async function publicModel(label, { secret, pricing, sale, type = 'openai-compatible' } = {}) {
    const slug = `s6-${label}-${TAG}`;
    const provider = (
      await org(
        'POST',
        'providers',
        {
          name: slug,
          slug,
          type,
          baseUrl: `${MOCK}/v1`,
          credentials: [{ name: 'platform', secret: secret ?? `s6-platform-${label}-${TAG}` }],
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
            slug: `s6/${label}-${TAG}`,
            isPublic: true,
            pricing: pricing ?? { inputPerMTok: '1000', outputPerMTok: '2000' },
            ...(sale ? { sale } : {}),
          },
          201,
        ),
      )
    ).body;
    cleanups.push(() => org('DELETE', `models/${model.id}`, undefined, null));
    return { provider, model, slug: model.slug, secret: secret ?? `s6-platform-${label}-${TAG}` };
  }

  /** A request on a model, with a prompt of `words` words. */
  const ask = (key, model, { words = 3, max = 16, headers = {}, extra = {} } = {}) =>
    chat(
      key,
      {
        model,
        max_tokens: max,
        messages: [
          { role: 'user', content: Array.from({ length: words }, (_, i) => `w${i}`).join(' ') },
        ],
        ...extra,
      },
      headers,
    );

  /** The request log row of a request once the worker wrote it: cost, charge, tokens. */
  const logged = (id) =>
    waitFor(`request ${String(id)} in request_log`, async () => {
      const row = await sql(
        `SELECT cost_usd, charge_usd, input_tokens, output_tokens, coalesce(byok_key_id, '') FROM request_log WHERE id = '${String(id)}'`,
      );
      if (!row) return undefined;
      const [cost, charge, input, output, byok] = row.split('|');
      return { cost, charge, input: Number(input), output: Number(output), byok };
    });

  /** The wallet debit of a request's usage, once the worker posted it. */
  const usageDebit = (customerId, requestId) =>
    waitFor(`the usage debit of ${String(requestId)}`, async () => {
      const amount = await walletEntry(customerId, `usage:${String(requestId)}`);
      return amount === '' ? undefined : amount;
    });

  const mockStats = async () => (await request(`${urls.mock}/__mock/stats`, {}, 200)).body;

  /**
   * Runs `fn` while the gateway probes every credential every 10 s (the source of the uptime on
   * model pages and the status page), then puts the gateway settings back.
   */
  async function withHealthProbes(fn) {
    const { stored } = (await org('GET', 'config/settings')).body;
    await published(() =>
      org('PUT', 'config/settings', {
        ...stored,
        healthProbe: { enabled: true, intervalSeconds: 10 },
      }),
    );
    try {
      return await fn();
    } finally {
      await published(() => org('PUT', 'config/settings', stored));
    }
  }

  const ctx = {
    scenario,
    cleanups,
    api,
    org,
    ORG,
    TAG,
    MOCK,
    PORTAL_URL,
    MAIL_URL,
    CAPTCHA,
    GATEWAYS,
    billing,
    customer,
    adjust,
    follow,
    pay,
    ledgerAudit,
    ledgerTransaction,
    walletEntry,
    publicModel,
    ask,
    logged,
    usageDebit,
    mockStats,
    withHealthProbes,
    mailTo,
    skip,
  };
  const dir = join(root, 'scripts/e2e/sprint-6');
  // E2E_ONLY=35.4,36.1 runs only those cards' modules (the closing ledger audit always runs).
  const only = (process.env.E2E_ONLY ?? '').split(',').filter(Boolean);
  const modules = readdirSync(dir)
    .filter((f) => f.endsWith('.mjs'))
    .filter((f) => only.length === 0 || only.some((card) => f === `${card}.mjs`))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const file of modules) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    await mod.register(ctx);
  }

  // Card 37.1: the whole run leaves the books balanced.
  await runner.scenario(
    '37.1 the ledger audit after the whole run reports no mismatch',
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
