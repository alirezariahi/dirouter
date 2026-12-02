/**
 * Shared set-up of the sprint 6 billing integration tests: the real application on real Postgres
 * and Valkey, the fake payment providers of `@dirouter/mock-provider`, an operator and helpers to
 * create customers and pay. Not a test itself; each suite starts its own copy.
 */
import { registerPayments } from '@dirouter/mock-provider/payments';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import Fastify from 'fastify';

import { TokenService } from '../auth/crypto.js';
import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';

export const WEBHOOK_SECRET = 'whsec_integration';
const JWT_SECRET = 'j'.repeat(32);

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function startBillingApp(options: {
  databaseUrl: string;
  valkeyUrl: string;
  /** Email of the operator created by the set-up wizard (unique per suite). */
  operatorEmail: string;
}) {
  const mock = Fastify();
  // Ports are only known after listen; the mock reads these options lazily.
  const mockOptions: NonNullable<Parameters<typeof registerPayments>[1]> = {
    stripeWebhookSecret: WEBHOOK_SECRET,
  };
  registerPayments(mock, mockOptions);
  await mock.listen({ port: 0, host: '127.0.0.1' });
  const ma = mock.server.address();
  const mockUrl = `http://127.0.0.1:${String(typeof ma === 'object' && ma ? ma.port : 0)}`;
  mockOptions.publicUrl = mockUrl;

  const env = envSchema.parse({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: options.databaseUrl,
    VALKEY_URL: options.valkeyUrl,
    MASTER_KEY: generateKey(),
    KEY_PEPPER: 'q'.repeat(32),
    JWT_SECRET,
    INTERNAL_TOKEN: 'i'.repeat(32),
    PUBLIC_DASHBOARD_URL: 'https://app.example.test',
    PAYMENT_RETURN_ORIGINS: 'https://portal.example.test',
    ZARINPAL_MERCHANT_ID: '00000000-0000-0000-0000-000000000000',
    ZARINPAL_BASE_URL: `${mockUrl}/zarinpal`,
    STRIPE_SECRET_KEY: 'sk_test_integration',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_BASE_URL: `${mockUrl}/stripe`,
  });
  const app: NestFastifyApplication = await createApp(env);
  const db = app.get(PrismaService).client;
  await db.$executeRawUnsafe(
    'TRUNCATE refresh_tokens, invitations, memberships, audit_logs, api_keys, projects, teams, users, payments, billing_settings, gift_code_batches, credit_packages, plans, invoices, wallet_transactions, wallets, organizations CASCADE',
  );
  await app.init();
  await app.listen(0, '127.0.0.1');
  const aa = app.getHttpServer().address() as { port: number } | string | null;
  const apiUrl = `http://127.0.0.1:${String(typeof aa === 'object' && aa ? aa.port : 0)}`;
  // Provider callbacks must come back to this test server.
  (env as { PUBLIC_API_URL: string }).PUBLIC_API_URL = apiUrl;
  mockOptions.stripeWebhookUrl = `${apiUrl}/api/v1/payments/stripe/webhook`;

  const call = (method: Method, url: string, token?: string, body?: unknown) =>
    fetch(`${apiUrl}/api/v1/${url}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // The caller names the shape it expects, as with light-my-request's `json<T>()`.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  const json = async <T>(method: Method, url: string, token?: string, body?: unknown) => {
    const res = await call(method, url, token, body);
    return { status: res.status, body: (await res.json().catch(() => null)) as T };
  };

  const setup = await json<{ accessToken: string }>('POST', 'auth/setup', undefined, {
    organizationName: 'Operator',
    name: 'O',
    email: options.operatorEmail,
    password: 'a-long-enough-password',
  });
  const operator = setup.body.accessToken;
  const me = await json<{ organizations: { id: string }[] }>('GET', 'auth/me', operator);
  const platform = me.body.organizations[0]?.id ?? '';

  const tokens = new TokenService(JWT_SECRET);
  /** A customer organization with its owner; returns the owner's access token. */
  const customer = async (
    id: string,
    user: { email: string; verified?: boolean } = { email: `${id}@example.com` },
  ) => {
    const owner = await db.user.create({
      data: {
        id: `usr_${id}`,
        email: user.email,
        name: id,
        passwordHash: 'x',
        emailVerifiedAt: user.verified === false ? null : new Date(),
      },
    });
    await db.organization.create({
      data: {
        id,
        name: id,
        slug: id.replaceAll('_', '-'),
        prepaid: true,
        memberships: { create: { id: `mem_${id}`, userId: owner.id, role: 'OWNER' } },
      },
    });
    return tokens.signAccess({ sub: owner.id, email: owner.email });
  };

  /** The payer's browser: opens the provider page and follows it back; returns the landing URL. */
  const browse = async (url: string) => {
    const page = await fetch(url, { redirect: 'manual' });
    const back = page.headers.get('location') ?? '';
    const landing = await fetch(back, { redirect: 'manual' });
    return new URL(landing.headers.get('location') ?? '');
  };
  /** Starts a payment and pays it at the fake provider. */
  const pay = async (organizationId: string, token: string, body: Record<string, unknown>) => {
    const started = await json<{ paymentId: string; redirectUrl: string }>(
      'POST',
      `orgs/${organizationId}/wallet/payments`,
      token,
      body,
    );
    if (started.status !== 201) throw new Error(`payment refused: ${JSON.stringify(started.body)}`);
    const landing = await browse(started.body.redirectUrl);
    return { paymentId: started.body.paymentId, status: landing.searchParams.get('status') };
  };
  const balance = async (organizationId: string) =>
    (await db.wallet.findUnique({ where: { organizationId } }))?.balanceUsd.toFixed(8) ??
    '0.00000000';

  return {
    app,
    db,
    mock,
    mockUrl,
    apiUrl,
    call,
    json,
    operator,
    platform,
    customer,
    browse,
    pay,
    balance,
    close: async () => {
      await app.close();
      if (mock.server.listening) await mock.close();
    },
  };
}

export type BillingTestApp = Awaited<ReturnType<typeof startBillingApp>>;
