/**
 * Per-request, tiered and expression-based sale prices (card 35.6): validation when saved, the
 * price preview, monthly volume tiers in the snapshot and the below-cost flag of the profit report.
 */
import { ModelPricing, SalePrice } from '@dirouter/contracts';
import { chargeUsd } from '@dirouter/routing';
import { generateKey } from '@dirouter/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../bootstrap.js';
import { envSchema } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const CUSTOMER = 'org_sale_customer';
const SalePriced = z.object({ pricing: ModelPricing, sale: SalePrice });

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('tiered and expression sale prices', () => {
  let app: NestFastifyApplication;
  let operator = '';
  let platform = '';
  let modelId = '';
  let providerId = '';

  const call = (method: string, url: string, t: string, body?: unknown) =>
    app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: method as 'GET',
        url: `/api/v1/${url}`,
        headers: { authorization: `Bearer ${t}` },
        ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
      });
  const admin = (method: string, path: string, body?: unknown) =>
    call(method, `orgs/${platform}/${path}`, operator, body);
  const snapshot = () => app.get(SnapshotService).build();
  const db = () => app.get(PrismaService).client;
  const saleOf = async () =>
    (await admin('GET', `models/${modelId}`)).json<{
      sale: { contextTiers: unknown[]; expression: string | null };
    }>().sale;

  beforeAll(async () => {
    app = await createApp(
      envSchema.parse({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL,
        VALKEY_URL,
        MASTER_KEY: generateKey(),
        KEY_PEPPER: 'q'.repeat(32),
        JWT_SECRET: 'j'.repeat(32),
        INTERNAL_TOKEN: 'i'.repeat(32),
      }),
    );
    await db().$executeRawUnsafe(
      'TRUNCATE refresh_tokens, memberships, audit_logs, users, subscription_usage, subscriptions, plans, customer_groups, api_keys, projects, models, providers, wallet_transactions, wallets, usage_daily, organizations CASCADE',
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    operator = (
      await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            organizationName: 'Operator',
            name: 'O',
            email: 'sale-op@example.com',
            password: 'a-long-enough-password',
          },
        })
    ).json<{ accessToken: string }>().accessToken;
    platform =
      (await call('GET', 'auth/me', operator)).json<{ organizations: { id: string }[] }>()
        .organizations[0]?.id ?? '';
    await db().organization.create({
      data: {
        id: CUSTOMER,
        name: 'Customer',
        slug: 'sale-customer',
        projects: { create: { id: 'prj_sale', name: 'P', slug: 'p' } },
        apiKeys: {
          create: {
            id: 'key_sale',
            projectId: 'prj_sale',
            name: 'k',
            prefix: 'dr-sale',
            hash: 'c'.repeat(64),
          },
        },
      },
    });
    providerId = (
      await admin('POST', 'providers', {
        name: 'Upstream',
        type: 'openai',
        credentials: [{ name: 'k', secret: 'sk-x' }],
      })
    ).json<{ id: string }>().id;
    modelId = (
      await admin('POST', 'models', {
        providerId,
        upstreamModel: 'gpt-4.1',
        slug: 'shop/tiered',
        pricing: { inputPerMTok: '2', outputPerMTok: '8' },
        isPublic: true,
        sale: { multiplier: '1.5' },
      })
    ).json<{ id: string }>().id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('an invalid or negative-making price expression is refused when saved', async () => {
    for (const expression of [
      'cost.usd *', // does not compile
      'usage.input_tokens > 10', // not a number
      'request.model', // not a price variable
      'cost.usd - 0.01', // negative for a free request
      'price.usd - cost.usd', // negative whenever the price is under the cost
      'cost.usd / usage.output_tokens', // no value without output
    ]) {
      const res = await admin('PATCH', `models/${modelId}`, { sale: { expression } });
      expect(res.statusCode, expression).toBe(422);
      expect(res.json<{ detail: string }>().detail, expression).toMatch(/^sale: /);
    }
    // Nothing was stored, and the snapshot still carries the plain multiplier only.
    expect((await saleOf()).expression).toBeNull();
    expect((await snapshot()).models.find((m) => m.id === modelId)?.sale).toEqual({
      multiplier: '1.5',
      cacheMultiplier: '0',
    });
    // The same check guards model creation.
    const created = await admin('POST', 'models', {
      providerId,
      upstreamModel: 'gpt-4.1-mini',
      slug: 'shop/negative',
      pricing: { inputPerMTok: '1', outputPerMTok: '1' },
      sale: { expression: '0 - 1' },
    });
    expect(created.statusCode).toBe(422);
    expect(await db().model.count({ where: { slug: 'shop/negative' } })).toBe(0);
  });

  it('context tiers must have distinct thresholds and a multiplier or a fixed price', async () => {
    const dup = await admin('PATCH', `models/${modelId}`, {
      sale: {
        contextTiers: [
          { aboveInputTokens: 1_000, multiplier: '2' },
          { aboveInputTokens: 1_000, multiplier: '3' },
        ],
      },
    });
    expect(dup.statusCode).toBe(422);
    const empty = await admin('PATCH', `models/${modelId}`, {
      sale: { contextTiers: [{ aboveInputTokens: 1_000 }] },
    });
    expect(empty.statusCode).toBe(422);
    expect((await saleOf()).contextTiers).toEqual([]);
  });

  it('tiers and a valid expression are saved, sorted, sent to the gateway, and cleared with null', async () => {
    const res = await admin('PATCH', `models/${modelId}`, {
      sale: {
        contextTiers: [
          { aboveInputTokens: 500_000, perRequestUsd: '9' },
          { aboveInputTokens: 200_000, multiplier: '2' },
        ],
        expression: ' max(price.usd, 0.0001) ',
      },
    });
    expect(res.statusCode).toBe(200);
    const sale = {
      multiplier: '1.5',
      cacheMultiplier: '0',
      contextTiers: [
        { aboveInputTokens: 200_000, multiplier: '2' },
        { aboveInputTokens: 500_000, perRequestUsd: '9' },
      ],
      expression: 'max(price.usd, 0.0001)',
    };
    expect(res.json()).toMatchObject({ sale: { ...sale, perRequestUsd: null } });
    expect((await snapshot()).models.find((m) => m.id === modelId)?.sale).toEqual(sale);
    // A patch of another sale field leaves the rules alone.
    await admin('PATCH', `models/${modelId}`, { sale: { cacheMultiplier: '0.5' } });
    expect((await saleOf()).contextTiers).toHaveLength(2);
    await admin('PATCH', `models/${modelId}`, { sale: { expression: null, cacheMultiplier: '0' } });
    expect((await snapshot()).models.find((m) => m.id === modelId)?.sale).toEqual({
      multiplier: '1.5',
      cacheMultiplier: '0',
      contextTiers: sale.contextTiers,
    });
  });

  it('the price preview is the gateway price of the sample, for saved settings and for a draft', async () => {
    const preview = async (body: Record<string, unknown>) =>
      (await admin('POST', `models/${modelId}/sale-preview`, body)).json<Record<string, unknown>>();
    const usage = (inputTokens: number, outputTokens = 0) => ({ inputTokens, outputTokens });
    // Under the threshold: 100k × $2/M = $0.20 cost, × 1.5.
    expect(await preview({ usage: usage(100_000) })).toEqual({
      costUsd: '0.20000000',
      listUsd: '0.30000000',
      chargeUsd: '0.30000000',
      profitUsd: '0.10000000',
      marginPercent: 33.33,
      contextTier: null,
      expressionApplied: false,
      belowCost: false,
    });
    // Over it: 300k × $2/M = $0.60, × 2; a group at 0.9 pays 1.08.
    expect(await preview({ usage: usage(300_000), groupMultiplier: '0.9' })).toMatchObject({
      costUsd: '0.60000000',
      listUsd: '1.20000000',
      chargeUsd: '1.08000000',
      contextTier: 200_000,
    });
    // A draft is priced without being saved, and a losing price is flagged.
    const draft = await preview({
      usage: usage(1_000_000, 1_000_000),
      sale: { contextTiers: [], expression: 'cost.usd * 0.5' },
    });
    expect(draft).toMatchObject({
      costUsd: '10.00000000',
      chargeUsd: '5.00000000',
      profitUsd: '-5.00000000',
      expressionApplied: true,
      belowCost: true,
    });
    expect((await saleOf()).expression).toBeNull();
    // The preview and the gateway run one function.
    const saved = (await snapshot()).models.find((m) => m.id === modelId);
    expect((await preview({ usage: usage(300_000, 50_000) })).chargeUsd).toBe(
      chargeUsd(
        {
          inputTokens: 300_000,
          outputTokens: 50_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
        SalePriced.parse({ pricing: saved?.pricing, sale: saved?.sale }),
      ),
    );
    // A draft the API would refuse is refused by the preview too.
    const bad = await admin('POST', `models/${modelId}/sale-preview`, {
      usage: usage(1),
      sale: { expression: 'cost.usd - 1' },
    });
    expect(bad.statusCode).toBe(422);
  });

  it("a group's monthly volume tier scales the multiplier of members past the threshold", async () => {
    const refused = await admin('POST', 'billing/groups', {
      name: 'Bad volume',
      multiplier: '1',
      volumeTiers: [
        { aboveMonthlyUsd: '100', multiplier: '0.9' },
        { aboveMonthlyUsd: '100.0', multiplier: '0.8' },
      ],
    });
    expect(refused.statusCode).toBe(422);
    const group = (
      await admin('POST', 'billing/groups', {
        name: 'Volume',
        multiplier: '1.2',
        volumeTiers: [
          { aboveMonthlyUsd: '1000', multiplier: '0.9' },
          { aboveMonthlyUsd: '100', multiplier: '0.95' },
        ],
      })
    ).json<{ id: string; volumeTiers: unknown[] }>();
    expect(group.volumeTiers).toEqual([
      { aboveMonthlyUsd: '100', multiplier: '0.95' },
      { aboveMonthlyUsd: '1000', multiplier: '0.9' },
    ]);
    await admin('PUT', `billing/wallets/${CUSTOMER}/group`, { customerGroupId: group.id });
    const multiplier = () =>
      snapshot().then((s) => s.virtualKeys.find((k) => k.id === 'key_sale')?.priceMultiplier);
    expect(await multiplier()).toBe('1.2');

    const now = new Date();
    const day = (offset: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1 + offset));
    const charged = (bucket: Date, model: string, chargeUsd: string) =>
      db().usageDaily.create({
        data: {
          bucket,
          organizationId: CUSTOMER,
          projectId: 'prj_sale',
          apiKeyId: 'key_sale',
          modelSlug: model,
          providerId,
          requests: 1,
          costUsd: '1',
          chargeUsd,
        },
      });
    // Last month's usage does not count toward this month's tier.
    await charged(day(-1), 'shop/tiered', '5000');
    await charged(day(0), 'shop/tiered', '100');
    expect(await multiplier()).toBe('1.2');
    await charged(day(0), 'shop/other', '0.5');
    expect(await multiplier()).toBe('1.14');
    await db().usageDaily.updateMany({
      where: { organizationId: CUSTOMER, modelSlug: 'shop/other' },
      data: { chargeUsd: '2000' },
    });
    expect(await multiplier()).toBe('1.08');
    // Clearing the tiers returns members to the plain group multiplier.
    await admin('PATCH', `billing/groups/${group.id}`, { volumeTiers: [] });
    expect(await multiplier()).toBe('1.2');
  });

  it('the profit report sets cost against revenue per model and flags sales below cost', async () => {
    await db().usageDaily.deleteMany({ where: { organizationId: CUSTOMER } });
    const now = new Date();
    const bucket = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const row = (modelSlug: string, costUsd: string, chargeUsd: string) => ({
      bucket,
      organizationId: CUSTOMER,
      projectId: 'prj_sale',
      apiKeyId: 'key_sale',
      modelSlug,
      providerId,
      requests: 2,
      costUsd,
      chargeUsd,
    });
    await db().usageDaily.createMany({
      data: [row('shop/tiered', '4', '8'), row('shop/loss', '3', '1.5')],
    });
    const from = bucket.toISOString().slice(0, 10);
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
    const report = (await admin('GET', `billing/reports/profit?from=${from}&to=${to}`)).json<{
      models: Record<string, unknown>[];
      totals: Record<string, string>;
      belowCostModels: string[];
    }>();
    expect(report.models).toEqual([
      expect.objectContaining({
        model: 'shop/tiered',
        costUsd: '4.00000000',
        revenueUsd: '8.00000000',
        profitUsd: '4.00000000',
        belowCost: false,
      }),
      expect.objectContaining({
        model: 'shop/loss',
        costUsd: '3.00000000',
        revenueUsd: '1.50000000',
        profitUsd: '-1.50000000',
        belowCost: true,
      }),
    ]);
    expect(report.belowCostModels).toEqual(['shop/loss']);
    expect(report.totals).toEqual({
      costUsd: '7.00000000',
      revenueUsd: '9.50000000',
      profitUsd: '2.50000000',
    });
  });
});
