/**
 * Credit grants on real services (card 35.2): spending order, model limits, expiry and the audit.
 * Runs with INTEGRATION_DATABASE_URL and INTEGRATION_VALKEY_URL set.
 */
import { USAGE_EVENT_SCHEMA_VERSION, type UsageEvent, usdToUnits } from '@dirouter/contracts';
import { WALLET_RESERVE_LUA, walletHoldsKey, walletKey } from '@dirouter/contracts/wallet';
import {
  chargeUsage,
  checkLedger,
  createPrismaClient,
  ensureWallet,
  expireGrants,
  grantCreditInTransaction,
  postTransaction,
  startSubscriptionPeriod,
  SYSTEM_WALLETS,
} from '@dirouter/db';
import { createLogger } from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chargeWallet, expireCredit, syncWallets } from './wallets.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const logger = createLogger({ service: 'test', level: 'silent' });
const RUN = Date.now().toString(36);
const HOUR = 3_600_000;

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('credit grants on real services', () => {
  const db = createPrismaClient({ databaseUrl: DATABASE_URL ?? '', maxConnections: 8 });
  const redis = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: null });
  let n = 0;

  /** A fresh organization and wallet per test, so the figures are exact. */
  const wallet = async () => {
    const id = `org_grant_${RUN}_${String(++n)}`;
    await db.organization.create({ data: { id, name: id, slug: id.replaceAll('_', '-') } });
    return { organizationId: id, walletId: (await ensureWallet(db, id)).id };
  };
  const fund = (walletId: string, amountUsd: string) =>
    postTransaction(db, {
      kind: 'topup',
      idempotencyKey: `test:${RUN}:fund:${walletId}:${String(++n)}`,
      legs: [
        { walletId, amountUsd },
        { walletId: SYSTEM_WALLETS.funding, amountUsd: `-${amountUsd}` },
      ],
    });
  const grant = async (
    walletId: string,
    amountUsd: string,
    options: { expiresAt?: Date; allowedModels?: string[] } = {},
  ) => {
    const result = await db.$transaction((tx) =>
      grantCreditInTransaction(tx, {
        walletId,
        source: 'manual',
        kind: 'gift',
        idempotencyKey: `test:${RUN}:grant:${walletId}:${String(++n)}`,
        funding: [{ walletId: SYSTEM_WALLETS.promo, amountUsd: `-${amountUsd}` }],
        ...options,
      }),
    );
    return result.grantId ?? '';
  };
  const balance = async (walletId: string) =>
    (await db.wallet.findUniqueOrThrow({ where: { id: walletId } })).balanceUsd.toFixed(8);
  const remaining = async (grantId: string) =>
    (await db.creditGrant.findUniqueOrThrow({ where: { id: grantId } })).remainingUsd.toFixed(8);
  const systemBalance = async (walletId: string) =>
    (
      await db.walletEntry.aggregate({ where: { walletId }, _sum: { amountUsd: true } })
    )._sum.amountUsd?.toFixed(8) ?? '0.00000000';
  const audit = async () => {
    const check = await checkLedger(db);
    return {
      totalUsd: check.totalUsd,
      unbalancedTransactions: check.unbalancedTransactions,
      driftedWallets: check.driftedWallets,
    };
  };
  const CLEAN = { totalUsd: '0.00000000', unbalancedTransactions: 0, driftedWallets: 0 };
  let requests = 0;
  const charge = (
    walletId: string,
    amountUsd: string,
    options: { modelId?: string; at?: Date } = {},
  ) =>
    chargeUsage(db, {
      requestId: `req_grant_${RUN}_${String(++requests)}`,
      walletId,
      amountUsd,
      ...options,
    });

  const usageEvent = (input: {
    organizationId: string;
    walletId: string;
    requestId: string;
    resolvedModelId: string;
  }): UsageEvent => ({
    schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
    eventId: '01JCW0000000000000000GRANT',
    idempotencyKey: input.requestId,
    requestId: input.requestId,
    occurredAt: new Date().toISOString(),
    gatewayInstance: 'test',
    configVersion: 1,
    organizationId: input.organizationId,
    teamId: null,
    projectId: 'prj',
    virtualKeyId: 'vk',
    inboundApi: 'openai.chat',
    requestedModel: 'm',
    resolvedModelId: input.resolvedModelId,
    providerId: 'p',
    credentialId: 'c',
    stream: false,
    status: 'success',
    httpStatus: 200,
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: '0.50000000',
    walletId: input.walletId,
    usageEstimated: false,
    latencyMs: 1,
    attempts: [],
  });

  beforeAll(async () => {
    // The system wallets come from the migrations; nothing else is shared between the tests.
    expect(await db.wallet.count({ where: { id: SYSTEM_WALLETS.expired } })).toBe(1);
  });
  afterAll(async () => {
    redis.disconnect();
    await db.$disconnect();
  });

  it('granting is idempotent and credits the wallet', async () => {
    const { walletId } = await wallet();
    const input = {
      walletId,
      source: 'manual',
      kind: 'gift' as const,
      idempotencyKey: `test:${RUN}:grant-once`,
      funding: [{ walletId: SYSTEM_WALLETS.promo, amountUsd: '-3' }],
    };
    const first = await db.$transaction((tx) => grantCreditInTransaction(tx, input));
    const second = await db.$transaction((tx) => grantCreditInTransaction(tx, input));
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, grantId: first.grantId });
    expect(await balance(walletId)).toBe('3.00000000');
    expect(await db.creditGrant.count({ where: { walletId } })).toBe(1);
  });

  it('usage spends the grant that expires first, then later grants, then the plain balance', async () => {
    const { walletId } = await wallet();
    await fund(walletId, '10');
    const now = Date.now();
    const late = await grant(walletId, '2', { expiresAt: new Date(now + 48 * HOUR) });
    const soon = await grant(walletId, '2', { expiresAt: new Date(now + HOUR) });
    const never = await grant(walletId, '2');

    const first = await charge(walletId, '3');
    expect(first).toMatchObject({ collectedUsd: '3.00000000', fromGrantsUsd: '3.00000000' });
    expect(await remaining(soon)).toBe('0.00000000');
    expect(await remaining(late)).toBe('1.00000000');
    expect(await remaining(never)).toBe('2.00000000');

    // 1 (late) + 2 (never expires) from grants, 2 from the plain balance.
    const second = await charge(walletId, '5');
    expect(second).toMatchObject({ collectedUsd: '5.00000000', fromGrantsUsd: '3.00000000' });
    expect(await remaining(late)).toBe('0.00000000');
    expect(await remaining(never)).toBe('0.00000000');
    expect(await balance(walletId)).toBe('8.00000000');
    expect(await audit()).toEqual(CLEAN);
  });

  it('expired credit is not spent, and its expiry is a balanced ledger posting', async () => {
    const { walletId } = await wallet();
    const expiresAt = new Date(Date.now() - HOUR);
    const gift = await grant(walletId, '5', { expiresAt });
    const expiredBefore = await systemBalance(SYSTEM_WALLETS.expired);

    // A request made after the expiry date, before the books were settled: the grant does not
    // pay, and with no plain balance the charge is written off instead.
    const late = await charge(walletId, '1');
    expect(late).toMatchObject({
      collectedUsd: '0.00000000',
      fromGrantsUsd: '0.00000000',
      writtenOffUsd: '1.00000000',
    });
    expect(await remaining(gift)).toBe('5.00000000');
    expect(await balance(walletId)).toBe('5.00000000');

    // A request made while the grant was still valid, charged late, is still paid from it.
    const early = await charge(walletId, '1', { at: new Date(expiresAt.getTime() - 60_000) });
    expect(early).toMatchObject({ collectedUsd: '1.00000000', fromGrantsUsd: '1.00000000' });

    const result = await expireGrants(db);
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect(await balance(walletId)).toBe('0.00000000');
    expect(await remaining(gift)).toBe('0.00000000');
    const row = await db.creditGrant.findUniqueOrThrow({ where: { id: gift } });
    expect(row.expiredAt).not.toBeNull();
    const entries = await db.walletEntry.findMany({
      where: { transactionId: row.expiryTransactionId ?? '' },
      include: { transaction: true },
    });
    expect(
      entries.map((e) => [e.walletId, e.amountUsd.toFixed(8), e.transaction.kind]).sort(),
    ).toEqual(
      [
        [walletId, '-4.00000000', 'expiry'],
        [SYSTEM_WALLETS.expired, '4.00000000', 'expiry'],
      ].sort(),
    );
    const moved = Number(await systemBalance(SYSTEM_WALLETS.expired)) - Number(expiredBefore);
    expect(moved).toBeGreaterThanOrEqual(4);

    // Running it again posts nothing.
    const again = await expireGrants(db);
    expect(again.wallets.find((w) => w.walletId === walletId)).toBeUndefined();
    expect(await db.walletTransaction.count({ where: { idempotencyKey: `expiry:${gift}` } })).toBe(
      1,
    );
  });

  it('the ledger audit stays zero-sum after expiry', async () => {
    const { walletId } = await wallet();
    await fund(walletId, '4');
    await grant(walletId, '6', { expiresAt: new Date(Date.now() + HOUR) });
    await grant(walletId, '1.5', { expiresAt: new Date(Date.now() + 2 * HOUR) });
    await charge(walletId, '2.25');
    expect(await audit()).toEqual(CLEAN);

    // Three hours later both grants are past their date.
    const later = new Date(Date.now() + 3 * HOUR);
    const result = await expireGrants(db, later);
    expect(result.wallets.find((w) => w.walletId === walletId)?.balanceUsd).toBe('4.00000000');
    expect(await balance(walletId)).toBe('4.00000000');
    expect(await db.creditGrant.count({ where: { walletId, remainingUsd: { gt: 0 } } })).toBe(0);
    expect(await audit()).toEqual(CLEAN);
  });

  it('a package limited to some models is spent only on those models', async () => {
    const { walletId } = await wallet();
    await fund(walletId, '1');
    const pack = await grant(walletId, '10', {
      expiresAt: new Date(Date.now() + 24 * HOUR),
      allowedModels: ['mdl_a', 'mdl_b'],
    });

    // Another model: the package is not touched; the plain balance pays what it can.
    const other = await charge(walletId, '3', { modelId: 'mdl_other' });
    expect(other).toMatchObject({
      collectedUsd: '1.00000000',
      fromGrantsUsd: '0.00000000',
      writtenOffUsd: '2.00000000',
    });
    expect(await remaining(pack)).toBe('10.00000000');
    // A request whose model is unknown is not a listed model either.
    expect(await charge(walletId, '1')).toMatchObject({ fromGrantsUsd: '0.00000000' });
    expect(await remaining(pack)).toBe('10.00000000');

    const allowed = await charge(walletId, '3', { modelId: 'mdl_b' });
    expect(allowed).toMatchObject({ collectedUsd: '3.00000000', fromGrantsUsd: '3.00000000' });
    expect(await remaining(pack)).toBe('7.00000000');
    expect(await balance(walletId)).toBe('7.00000000');
    const tx = await db.walletTransaction.findUniqueOrThrow({
      where: { id: allowed.transactionId },
    });
    expect((tx.metadata as { grants?: unknown }).grants).toEqual([
      { id: pack, amountUsd: '3.00000000' },
    ]);
    expect(await audit()).toEqual(CLEAN);
  });

  it('a debit that is not usage cannot spend granted credit', async () => {
    const { walletId, organizationId } = await wallet();
    await fund(walletId, '2');
    await grant(walletId, '10', { expiresAt: new Date(Date.now() + HOUR) });
    await expect(
      postTransaction(db, {
        kind: 'adjustment',
        idempotencyKey: `test:${RUN}:debit-grant`,
        legs: [
          { walletId, amountUsd: '-3' },
          { walletId: SYSTEM_WALLETS.funding, amountUsd: '3' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'insufficient_funds' });
    expect(await balance(walletId)).toBe('12.00000000');

    // A plan fee above the plain balance leaves the subscription past due instead of using it.
    const plan = await db.plan.create({
      data: { id: `pln_grant_${RUN}`, name: `Grant plan ${RUN}`, priceUsd: 5, includedUsd: 5 },
    });
    const sub = await db.subscription.create({
      data: {
        id: `sub_grant_${RUN}`,
        organizationId,
        planId: plan.id,
        periodStart: new Date(),
        periodEnd: new Date(Date.now() + 1),
      },
    });
    expect((await startSubscriptionPeriod(db, sub.id, new Date())).status).toBe('past_due');
    expect(await balance(walletId)).toBe('12.00000000');
  });

  it('a repeated charge of one request takes from the grant once, also when both run at once', async () => {
    const { walletId, organizationId } = await wallet();
    const grantId = await grant(walletId, '5', { expiresAt: new Date(Date.now() + HOUR) });

    // One after the other, straight at the ledger: the second posts nothing and takes nothing.
    const once = { requestId: `req_${RUN}_twice`, walletId, amountUsd: '1' };
    expect(await chargeUsage(db, once)).toMatchObject({
      created: true,
      fromGrantsUsd: '1.00000000',
    });
    expect(await chargeUsage(db, once)).toMatchObject({
      created: false,
      collectedUsd: '0.00000000',
      fromGrantsUsd: '0.00000000',
    });
    expect(await remaining(grantId)).toBe('4.00000000');
    expect(await balance(walletId)).toBe('4.00000000');

    // The same usage event delivered eight times at once (a redelivery racing the first try):
    // every worker passes the "already charged?" check before any of them has committed.
    const event = usageEvent({
      organizationId,
      walletId,
      requestId: `req_${RUN}_race`,
      resolvedModelId: 'mdl_any',
    });
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => chargeWallet(db, redis, event, logger)),
    );
    expect(outcomes.filter((o) => o.charged)).toHaveLength(1);
    expect(await remaining(grantId)).toBe('3.50000000');
    expect(await balance(walletId)).toBe('3.50000000');
    // What the grants hold is exactly what the wallet holds: nothing is locked or lost.
    expect(
      await db.walletTransaction.count({ where: { idempotencyKey: 'usage:' + event.requestId } }),
    ).toBe(1);
    expect(await audit()).toEqual(CLEAN);
  });

  it('the worker charges an event against the grant of its model and mirrors the grants', async () => {
    const { walletId, organizationId } = await wallet();
    const expiresAt = new Date(Date.now() + HOUR);
    await grant(walletId, '2', { expiresAt, allowedModels: ['mdl_gold'] });
    await syncWallets(db, redis);
    expect(JSON.parse((await redis.hget(walletKey(walletId), 'grants')) ?? 'null')).toEqual([
      [usdToUnits('2'), expiresAt.getTime(), ['mdl_gold']],
    ]);

    const event = (requestId: string, resolvedModelId: string) =>
      usageEvent({ organizationId, walletId, requestId, resolvedModelId });
    const paid = await chargeWallet(db, redis, event(`req_${RUN}_gold`, 'mdl_gold'), logger);
    expect(paid).toMatchObject({ charged: true, collectedUsd: '0.50000000' });
    const unpaid = await chargeWallet(db, redis, event(`req_${RUN}_tin`, 'mdl_tin'), logger);
    expect(unpaid).toMatchObject({ collectedUsd: '0.00000000', writtenOffUsd: '0.50000000' });
    expect(await balance(walletId)).toBe('1.50000000');
    expect(JSON.parse((await redis.hget(walletKey(walletId), 'grants')) ?? 'null')).toEqual([
      [usdToUnits('1.5'), expiresAt.getTime(), ['mdl_gold']],
    ]);

    // The gateway's reservation script sees the same thing: only the listed model may reserve.
    const reserve = (requestId: string, models: string, nowMs: number) =>
      redis.eval(
        WALLET_RESERVE_LUA,
        2,
        walletKey(walletId),
        walletHoldsKey(walletId),
        requestId,
        usdToUnits('1'),
        nowMs + HOUR,
        nowMs,
        models,
      ) as Promise<[number, number]>;
    expect((await reserve('r-tin', 'mdl_tin', Date.now()))[0]).toBe(0);
    expect((await reserve('r-mixed', 'mdl_gold,mdl_tin', Date.now()))[0]).toBe(0);
    expect((await reserve('r-late', 'mdl_gold', expiresAt.getTime() + 1))[0]).toBe(0);
    expect((await reserve('r-gold', 'mdl_gold', Date.now()))[0]).toBe(1);

    // The expiry job settles the books and the mirror forgets the grant.
    const run = await expireCredit(db, redis, new Date(expiresAt.getTime() + 1), 0);
    expect(run.expired).toBeGreaterThanOrEqual(1);
    expect(await balance(walletId)).toBe('0.00000000');
    expect(await redis.hget(walletKey(walletId), 'grants')).toBe('[]');
    expect(await redis.hget(walletKey(walletId), 'balance')).toBe('0');
    expect(await audit()).toEqual(CLEAN);
  });
});
