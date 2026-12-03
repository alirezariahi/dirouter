/**
 * Referral rewards (card 35.5).
 *
 * An organization that brings in another one earns a percentage of what the newcomer really
 * pays (basis `topup`) or of the paid credit it spends (basis `usage`). The reward is credit that
 * cannot be withdrawn: a grant from `promo` (`source: referral`), spent on usage only.
 *
 * Nothing is rewarded on promises. The reward is always derived again from the books:
 *
 * - `paid`: the referred organization's completed payments through a payment provider, minus its
 *   refunds. Gift codes, welcome credit and manual credit are not payments and count for nothing.
 * - Until `paid` reaches `minTopupUsd` the base is zero. From then on it is `paid` (basis
 *   `topup`), or the usage paid from plain credit, never more than `paid` (basis `usage`).
 * - `settleReferral` compares that base with the base already rewarded: a larger base grants the
 *   percentage of the difference (within the cap per referral), a smaller one (a refund) takes
 *   the same share of the reward back from what the referrer has not spent yet.
 * - What a refund calls back but the referrer has already spent stays on the referral as a debt
 *   (`rewardDebtUsd`). A later reward covers the debt first and only the rest is granted, so
 *   paying, spending the reward and refunding, again and again, earns one reward and no more:
 *   the reward still held plus the debt never exceeds the cap, over the referral's whole life.
 *
 * Abuse: a referral whose two organizations share a member is blocked, and nothing is granted
 * while either side has no owner with a verified email (it is granted once both have).
 */
import type { PrismaClient } from '../generated/client/index.js';
import { daysFrom, grantCreditInTransaction } from './grants.js';
import {
  ensureWallet,
  fromUnits,
  postInTransaction,
  SYSTEM_WALLETS,
  toUnits,
  type Tx,
  type WalletState,
} from './ledger.js';

export interface ReferralTerms {
  enabled: boolean;
  basis: 'topup' | 'usage';
  /** Percent of the base, at most 2 decimals. */
  rewardPercent: string;
  /** Real money the referred organization must have paid before anything is rewarded. */
  minTopupUsd: string;
  /** Most one referral can earn; `0` means no cap. */
  maxRewardUsd: string;
  /** Days a reward stays valid; 0 means it never expires. */
  rewardValidDays: number;
}

export const DEFAULT_REFERRAL_TERMS: ReferralTerms = {
  enabled: false,
  basis: 'topup',
  rewardPercent: '10',
  minTopupUsd: '5',
  maxRewardUsd: '0',
  rewardValidDays: 0,
};

const DECIMAL = /^\d{1,10}(\.\d{1,8})?$/;
const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;

/** The operator's referral terms from the billing settings; anything invalid is its default. */
export async function referralTerms(db: PrismaClient | Tx): Promise<ReferralTerms> {
  const row = await db.billingSetting.findUnique({ where: { id: 'global' } });
  const raw = ((row?.settings ?? {}) as { referral?: Record<string, unknown> }).referral ?? {};
  const text = (value: unknown, pattern: RegExp, fallback: string) =>
    typeof value === 'string' && pattern.test(value.trim()) ? value.trim() : fallback;
  const d = DEFAULT_REFERRAL_TERMS;
  return {
    enabled: raw.enabled === true,
    basis: raw.basis === 'usage' ? 'usage' : 'topup',
    rewardPercent: text(raw.rewardPercent, PERCENT, d.rewardPercent),
    minTopupUsd: text(raw.minTopupUsd, DECIMAL, d.minTopupUsd),
    maxRewardUsd: text(raw.maxRewardUsd, DECIMAL, d.maxRewardUsd),
    rewardValidDays:
      typeof raw.rewardValidDays === 'number' && Number.isInteger(raw.rewardValidDays)
        ? Math.max(0, raw.rewardValidDays)
        : d.rewardValidDays,
  };
}

export interface RewardInput {
  terms: Pick<ReferralTerms, 'basis' | 'rewardPercent' | 'minTopupUsd' | 'maxRewardUsd'>;
  /** Completed payments minus refunds of the referred organization. */
  paidUsd: string;
  /** Usage it paid from plain credit (only read on the usage basis). */
  usageUsd: string;
  /** The base rewarded so far, and what the referrer holds for it. */
  rewardBaseUsd: string;
  rewardedUsd: string;
}

/**
 * The reward base now and the change it calls for: positive to grant, negative to take back.
 * Pure, so the rules are tested without a database.
 */
export function referralReward(input: RewardInput): { baseUsd: string; deltaUsd: string } {
  const paid = toUnits(input.paidUsd);
  const usage = toUnits(input.usageUsd);
  const before = toUnits(input.rewardBaseUsd);
  const rewarded = toUnits(input.rewardedUsd);
  let base = 0n;
  if (paid > 0n && paid >= toUnits(input.terms.minTopupUsd))
    base = input.terms.basis === 'usage' ? (usage < paid ? usage : paid) : paid;
  if (base < 0n) base = 0n;
  let delta = 0n;
  if (base > before) {
    // Percent has at most 2 decimals: hundredths of a percent as an integer.
    delta = ((base - before) * (toUnits(input.terms.rewardPercent) / 1_000_000n)) / 10_000n;
    const cap = toUnits(input.terms.maxRewardUsd);
    if (cap > 0n) {
      const room = cap > rewarded ? cap - rewarded : 0n;
      if (delta > room) delta = room;
    }
  } else if (base < before) {
    // The same share of the reward as of the base that went away.
    delta = (rewarded * base) / before - rewarded;
  }
  return { baseUsd: fromUnits(base), deltaUsd: fromUnits(delta) };
}

/**
 * A reward that was earned while the referral still owes a reward a refund could not take back:
 * the debt is covered first and only what is left of the reward is granted.
 */
export function coverRewardDebt(
  rewardUsd: string,
  debtUsd: string,
): { grantUsd: string; debtUsd: string } {
  const reward = toUnits(rewardUsd);
  const debt = toUnits(debtUsd);
  const covered = reward < debt ? reward : debt;
  return { grantUsd: fromUnits(reward - covered), debtUsd: fromUnits(debt - covered) };
}

export interface ReferralSettlement {
  referralId: string;
  status: string;
  /** Granted (positive) or taken back (negative) by this run. */
  deltaUsd: string;
  wallets: WalletState[];
}

const ZERO = '0.00000000';

/** Real money in: completed provider payments minus refunds that left or are leaving. */
async function paidUsd(tx: Tx, organizationId: string): Promise<string> {
  const [row] = await tx.$queryRaw<{ paid: string }[]>`
    SELECT (
      COALESCE((SELECT SUM("amount_usd") FROM "payments"
                 WHERE "organization_id" = ${organizationId} AND "status" = 'succeeded'), 0)
      - COALESCE((SELECT SUM("amount_usd") FROM "refunds"
                   WHERE "organization_id" = ${organizationId}
                     AND "status" IN ('succeeded', 'processing')), 0)
    )::text AS "paid"`;
  const paid = toUnits(fromUnits(toUnits(row?.paid ?? '0')));
  return fromUnits(paid > 0n ? paid : 0n);
}

/** Usage the organization paid from plain credit: what its grants paid is left out. */
async function plainUsageUsd(tx: Tx, organizationId: string): Promise<string> {
  const [row] = await tx.$queryRaw<{ usage: string }[]>`
    SELECT COALESCE(SUM(-e."amount_usd" - COALESCE((
             SELECT SUM((g->>'amountUsd')::numeric)
               FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(t."metadata"->'grants') = 'array'
                           THEN t."metadata"->'grants' ELSE '[]'::jsonb END) g), 0)), 0)::text AS "usage"
      FROM "wallet_entries" e
      JOIN "wallet_transactions" t ON t."id" = e."transaction_id"
      JOIN "wallets" w ON w."id" = e."wallet_id"
     WHERE w."organization_id" = ${organizationId} AND t."kind" = 'usage'`;
  const usage = toUnits(fromUnits(toUnits(row?.usage ?? '0')));
  return fromUnits(usage > 0n ? usage : 0n);
}

async function hasVerifiedOwner(tx: Tx, organizationId: string): Promise<boolean> {
  const owner = await tx.membership.findFirst({
    where: { organizationId, role: 'OWNER', user: { emailVerifiedAt: { not: null } } },
    select: { id: true },
  });
  return owner !== null;
}

/** A person in both organizations: the referral is the same customer twice. */
export async function shareMember(
  db: PrismaClient | Tx,
  first: string,
  second: string,
): Promise<boolean> {
  const [row] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS "n" FROM "memberships" a
      JOIN "memberships" b ON b."user_id" = a."user_id"
     WHERE a."organization_id" = ${first} AND b."organization_id" = ${second}`;
  return Number(row?.n ?? 0) > 0;
}

/**
 * Brings one referral's reward in line with the books (see the file comment). Safe to run at any
 * time and any number of times: with nothing new it changes nothing.
 */
export async function settleReferral(
  db: PrismaClient,
  referralId: string,
  terms: ReferralTerms,
  now: Date = new Date(),
): Promise<ReferralSettlement> {
  const found = await db.referral.findUnique({ where: { id: referralId } });
  if (!found) throw new Error(`referral ${referralId} does not exist`);
  const wallet = await ensureWallet(db, found.referrerOrganizationId);
  return db.$transaction(async (tx): Promise<ReferralSettlement> => {
    await tx.$queryRaw`SELECT 1 FROM "referrals" WHERE "id" = ${referralId} FOR UPDATE`;
    const referral = await tx.referral.findUniqueOrThrow({ where: { id: referralId } });
    const nothing = (status: string): ReferralSettlement => ({
      referralId,
      status,
      deltaUsd: ZERO,
      wallets: [],
    });
    if (referral.status === 'blocked') return nothing('blocked');
    if (await shareMember(tx, referral.referrerOrganizationId, referral.referredOrganizationId)) {
      await tx.referral.update({
        where: { id: referralId },
        data: { status: 'blocked', blockedReason: 'the two organizations share a member' },
      });
      return nothing('blocked');
    }
    const { baseUsd, deltaUsd } = referralReward({
      terms,
      paidUsd: await paidUsd(tx, referral.referredOrganizationId),
      usageUsd:
        terms.basis === 'usage' ? await plainUsageUsd(tx, referral.referredOrganizationId) : ZERO,
      rewardBaseUsd: referral.rewardBaseUsd.toFixed(8),
      rewardedUsd: referral.rewardedUsd.toFixed(8),
    });
    const delta = toUnits(deltaUsd);
    const sequence = (await tx.referralReward.count({ where: { referralId } })) + 1;

    if (delta > 0n) {
      const eligible =
        terms.enabled &&
        (await hasVerifiedOwner(tx, referral.referredOrganizationId)) &&
        (await hasVerifiedOwner(tx, referral.referrerOrganizationId));
      // Not yet: the base stays unrewarded, so a later run grants it once both are verified.
      if (!eligible) return nothing(referral.status);
      // A reward a refund could not take back is still owed: this one pays it off first.
      const settled = coverRewardDebt(deltaUsd, referral.rewardDebtUsd.toFixed(8));
      const grant = toUnits(settled.grantUsd);
      const books = {
        status: 'qualified',
        qualifiedAt: referral.qualifiedAt ?? now,
        rewardBaseUsd: baseUsd,
        rewardedUsd: fromUnits(toUnits(referral.rewardedUsd.toFixed(8)) + delta),
        rewardDebtUsd: settled.debtUsd,
      };
      if (grant === 0n) {
        await tx.referral.update({ where: { id: referralId }, data: books });
        return nothing('qualified');
      }
      const granted = await grantCreditInTransaction(tx, {
        walletId: wallet.id,
        source: 'referral',
        sourceRef: referralId,
        expiresAt: terms.rewardValidDays > 0 ? daysFrom(now, terms.rewardValidDays) : null,
        kind: 'gift',
        idempotencyKey: `referral:${referralId}:${String(sequence)}`,
        description: 'Referral reward',
        metadata: { referralId, baseUsd, basis: terms.basis, percent: terms.rewardPercent },
        funding: [{ walletId: SYSTEM_WALLETS.promo, amountUsd: fromUnits(-grant) }],
      });
      await tx.referralReward.create({
        data: {
          id: `rrw_${granted.transactionId.slice(4)}`,
          referralId,
          amountUsd: settled.grantUsd,
          baseUsd,
          transactionId: granted.transactionId,
          grantId: granted.grantId,
        },
      });
      await tx.referral.update({
        where: { id: referralId },
        data: {
          ...books,
          grantedTotalUsd: fromUnits(toUnits(referral.grantedTotalUsd.toFixed(8)) + grant),
        },
      });
      return {
        referralId,
        status: 'qualified',
        deltaUsd: settled.grantUsd,
        wallets: granted.wallets,
      };
    }

    if (delta < 0n) {
      // Take back what the referrer still holds of this referral's rewards, newest first.
      await tx.$queryRaw`SELECT 1 FROM "wallets" WHERE "id" = ${wallet.id} FOR UPDATE`;
      const grants = await tx.$queryRaw<{ id: string; remaining: string }[]>`
        SELECT "id", "remaining_usd"::text AS "remaining" FROM "credit_grants"
         WHERE "wallet_id" = ${wallet.id} AND "source" = 'referral'
           AND "source_ref" = ${referralId} AND "remaining_usd" > 0
         ORDER BY "created_at" DESC, "id" DESC FOR UPDATE`;
      let taken = 0n;
      for (const grant of grants) {
        const left = -delta - taken;
        if (left <= 0n) break;
        const remaining = toUnits(grant.remaining);
        const take = remaining < left ? remaining : left;
        await tx.$executeRaw`
          UPDATE "credit_grants" SET "remaining_usd" = "remaining_usd" - ${fromUnits(take)}::numeric,
                 "updated_at" = CURRENT_TIMESTAMP WHERE "id" = ${grant.id}`;
        taken += take;
      }
      let wallets: WalletState[] = [];
      if (taken > 0n) {
        const posted = await postInTransaction(tx, {
          kind: 'gift',
          idempotencyKey: `referral-clawback:${referralId}:${String(sequence)}`,
          description: 'Referral reward taken back (the referred payment was refunded)',
          metadata: { referralId, baseUsd },
          spendsGrants: true,
          legs: [
            { walletId: wallet.id, amountUsd: fromUnits(-taken) },
            { walletId: SYSTEM_WALLETS.promo, amountUsd: fromUnits(taken) },
          ],
        });
        wallets = posted.wallets;
        await tx.referralReward.create({
          data: {
            id: `rrw_${posted.transactionId.slice(4)}`,
            referralId,
            amountUsd: fromUnits(-taken),
            baseUsd,
            transactionId: posted.transactionId,
          },
        });
      }
      // The books follow the base even when part of the reward was already spent; that part is
      // kept as a debt, so the cap does not open again for it.
      await tx.referral.update({
        where: { id: referralId },
        data: {
          rewardBaseUsd: baseUsd,
          rewardedUsd: fromUnits(toUnits(referral.rewardedUsd.toFixed(8)) + delta),
          rewardDebtUsd: fromUnits(toUnits(referral.rewardDebtUsd.toFixed(8)) - delta - taken),
          takenBackTotalUsd: fromUnits(toUnits(referral.takenBackTotalUsd.toFixed(8)) + taken),
        },
      });
      return { referralId, status: referral.status, deltaUsd: fromUnits(-taken), wallets };
    }

    if (baseUsd !== referral.rewardBaseUsd.toFixed(8) && toUnits(baseUsd) > 0n) {
      // The cap is reached: remember the base so later refunds are measured against it.
      await tx.referral.update({ where: { id: referralId }, data: { rewardBaseUsd: baseUsd } });
    }
    return nothing(referral.status);
  });
}

/** Settles the referral an organization was brought in by, if it has one. */
export async function settleReferralOf(
  db: PrismaClient,
  referredOrganizationId: string,
  terms?: ReferralTerms,
  now: Date = new Date(),
): Promise<ReferralSettlement | undefined> {
  const referral = await db.referral.findUnique({
    where: { referredOrganizationId },
    select: { id: true },
  });
  if (!referral) return undefined;
  return settleReferral(db, referral.id, terms ?? (await referralTerms(db)), now);
}

/** Settles every open referral (the worker's periodic run, and the usage basis' only trigger). */
export async function settleAllReferrals(
  db: PrismaClient,
  terms?: ReferralTerms,
  now: Date = new Date(),
): Promise<{
  referrals: number;
  grantedUsd: string;
  takenBackUsd: string;
  wallets: WalletState[];
}> {
  const active = terms ?? (await referralTerms(db));
  const open = await db.referral.findMany({
    where: { status: { not: 'blocked' } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  let granted = 0n;
  let taken = 0n;
  const wallets = new Map<string, WalletState>();
  for (const referral of open) {
    const result = await settleReferral(db, referral.id, active, now);
    const delta = toUnits(result.deltaUsd);
    if (delta > 0n) granted += delta;
    else taken -= delta;
    for (const w of result.wallets) wallets.set(w.walletId, w);
  }
  return {
    referrals: open.length,
    grantedUsd: fromUnits(granted),
    takenBackUsd: fromUnits(taken),
    wallets: [...wallets.values()],
  };
}
