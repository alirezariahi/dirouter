/**
 * Monthly plans (card 19.4). Each period's fee is posted to the ledger when the period starts
 * (wallet → revenue, idempotent per subscription and period start); the plan's allowance is then
 * consumed by usage before the wallet is (see the worker's charge). A wallet that cannot pay the
 * fee puts the subscription PAST_DUE: no allowance until a later attempt succeeds.
 */
import { Prisma, type PrismaClient } from '../generated/client/index.js';
import {
  fromUnits,
  grantedUnits,
  postInTransaction,
  SYSTEM_WALLETS,
  toUnits,
  type Tx,
  type WalletState,
} from './ledger.js';

// ───────────── Allowance ─────────────

export interface ActiveSubscription {
  id: string;
  period_start: Date;
  used: string;
  included: string;
}

/** The organization's plan subscription covering `at`, optionally row-locked for update. */
export async function activeSubscription(
  tx: Tx | PrismaClient,
  organizationId: string,
  at: Date,
  lock = false,
): Promise<ActiveSubscription | undefined> {
  const [sub] = await tx.$queryRaw<ActiveSubscription[]>`
    SELECT s."id", s."period_start", s."used_usd"::text AS "used", p."included_usd"::text AS "included"
      FROM "subscriptions" s JOIN "plans" p ON p."id" = s."plan_id"
     WHERE s."organization_id" = ${organizationId} AND s."status" = 'active'
       AND s."period_start" <= ${at} AND s."period_end" > ${at}
     ${lock ? Prisma.sql`FOR UPDATE OF s` : Prisma.empty}`;
  return sub;
}

export const leftOf = (sub: ActiveSubscription | undefined) => {
  const left = sub ? toUnits(sub.included) - toUnits(sub.used) : 0n;
  return left > 0n ? left : 0n;
};

/** Plan allowance left for an organization right now, in units (0 without an active plan). */
export async function allowanceLeft(
  tx: Tx | PrismaClient,
  organizationId: string,
  at: Date,
): Promise<bigint> {
  return leftOf(await activeSubscription(tx, organizationId, at));
}

/** Same day next month, clamped to the month's last day (Jan 31 → Feb 28/29). */
export function addMonth(date: Date): Date {
  const next = new Date(date);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, last));
  return next;
}

export interface PeriodResult {
  status: 'active' | 'past_due' | 'cancelled';
  periodStart: Date;
  periodEnd: Date;
  /** Customer wallet after the fee, for the Valkey mirror (absent when nothing was posted). */
  wallet?: WalletState;
}

interface LockedSubscription {
  id: string;
  organization_id: string;
  status: 'active' | 'past_due' | 'cancelled';
  cancel_at_period_end: boolean;
  price: string;
  plan_name: string;
  wallet_id: string | null;
  balance: string | null;
}

/**
 * Starts the period beginning at `periodStart`: charges the fee and resets the allowance, or marks
 * the subscription past due (or cancelled, when cancellation was requested). Safe to repeat.
 */
export async function startSubscriptionPeriod(
  db: PrismaClient,
  subscriptionId: string,
  periodStart: Date,
): Promise<PeriodResult> {
  return db.$transaction((tx: Tx) => startSubscriptionPeriodIn(tx, subscriptionId, periodStart));
}

/**
 * `startSubscriptionPeriod` inside a transaction the caller holds, so other writes (the audit row,
 * the subscription row itself) commit or roll back with it.
 */
export async function startSubscriptionPeriodIn(
  tx: Tx,
  subscriptionId: string,
  periodStart: Date,
): Promise<PeriodResult> {
  const periodEnd = addMonth(periodStart);
  {
    const [sub] = await tx.$queryRaw<LockedSubscription[]>`
      SELECT s."id", s."organization_id", s."status"::text AS "status", s."cancel_at_period_end",
             p."price_usd"::text AS "price", p."name" AS "plan_name",
             w."id" AS "wallet_id", w."balance_usd"::text AS "balance"
        FROM "subscriptions" s
        JOIN "plans" p ON p."id" = s."plan_id"
        LEFT JOIN "wallets" w ON w."organization_id" = s."organization_id"
       WHERE s."id" = ${subscriptionId}
       FOR UPDATE OF s`;
    if (!sub) throw new Error(`subscription ${subscriptionId} does not exist`);
    if (sub.status === 'cancelled' || sub.cancel_at_period_end) {
      await tx.subscription.update({
        where: { id: sub.id },
        data: { status: 'CANCELLED', cancelAtPeriodEnd: false },
      });
      return { status: 'cancelled', periodStart, periodEnd };
    }
    const price = toUnits(sub.price);
    // The fee is paid from the plain balance; credit held by grants (card 35.2) only pays usage.
    const spendable = sub.wallet_id
      ? toUnits(sub.balance ?? '0') - (await grantedUnits(tx, sub.wallet_id))
      : 0n;
    if (price > 0n && spendable < price) {
      await tx.subscription.update({ where: { id: sub.id }, data: { status: 'PAST_DUE' } });
      return { status: 'past_due', periodStart, periodEnd };
    }
    let wallet: WalletState | undefined;
    if (price > 0n && sub.wallet_id) {
      const posted = await postInTransaction(tx, {
        kind: 'plan',
        idempotencyKey: `plan:${sub.id}:${periodStart.toISOString()}`,
        description: `Plan ${sub.plan_name}, ${periodStart.toISOString().slice(0, 10)} to ${periodEnd.toISOString().slice(0, 10)}`,
        metadata: { subscriptionId: sub.id, periodStart: periodStart.toISOString() },
        legs: [
          { walletId: sub.wallet_id, amountUsd: fromUnits(-price) },
          { walletId: SYSTEM_WALLETS.revenue, amountUsd: fromUnits(price) },
        ],
      });
      wallet = posted.wallets.find((w) => w.walletId === sub.wallet_id);
    }
    await tx.subscription.update({
      where: { id: sub.id },
      data: { status: 'ACTIVE', periodStart, periodEnd, usedUsd: 0 },
    });
    return { status: 'active', periodStart, periodEnd, ...(wallet ? { wallet } : {}) };
  }
}

/**
 * Renews every subscription whose period has ended, and retries past-due ones. A subscription
 * that lagged several periods (worker down) restarts from now instead of billing the gap.
 */
export async function renewSubscriptions(db: PrismaClient, now = new Date()) {
  const due = await db.subscription.findMany({
    where: {
      OR: [{ status: 'ACTIVE', periodEnd: { lte: now } }, { status: 'PAST_DUE' }],
    },
    select: { id: true, status: true, periodEnd: true },
    take: 500,
  });
  const results: (PeriodResult & { subscriptionId: string })[] = [];
  for (const sub of due) {
    const start = sub.status === 'ACTIVE' && addMonth(sub.periodEnd) > now ? sub.periodEnd : now;
    results.push({ subscriptionId: sub.id, ...(await startSubscriptionPeriod(db, sub.id, start)) });
  }
  return results;
}

// ───────────── Changing plan mid-period (card 35.7) ─────────────

export interface ProrationInput {
  oldPriceUsd: string;
  oldIncludedUsd: string;
  /** Allowance of the old plan used so far in this period. */
  usedUsd: string;
  newPriceUsd: string;
  newIncludedUsd: string;
  periodStart: Date;
  periodEnd: Date;
  at: Date;
}

export interface Proration {
  /** Milliseconds of the period left at the change, and the period's length. */
  remainingMs: number;
  periodMs: number;
  /** Given back for the unused part of the old plan's fee. */
  creditUsd: string;
  /** The new plan's fee for the rest of the period. */
  chargeUsd: string;
  /** `chargeUsd - creditUsd`: positive is paid from the wallet, negative is credited to it. */
  netUsd: string;
  /** The new plan's allowance for the rest of the period. */
  allowanceUsd: string;
  /** What `used_usd` becomes, so that exactly `allowanceUsd` of the new plan is left. */
  usedUsd: string;
}

/**
 * The money of a plan change in the middle of a period. The period itself does not move.
 *
 * - The unused part of the old fee comes back: `oldPrice × time left / period`, but never more
 *   than the share of the old allowance that is still unused (a customer who used the whole
 *   allowance on day one gets nothing back for the remaining days). Rounded down.
 * - The new plan is paid for the time left: `newPrice × time left / period`, rounded up, and
 *   brings the same share of its allowance (rounded down).
 *
 * Pure and exact (integer arithmetic on 10^-8 dollars and milliseconds).
 */
export function prorate(input: ProrationInput): Proration {
  const periodMs = input.periodEnd.getTime() - input.periodStart.getTime();
  if (periodMs <= 0) throw new Error('the period has no length');
  const remainingMs = Math.min(
    periodMs,
    Math.max(0, input.periodEnd.getTime() - input.at.getTime()),
  );
  const period = BigInt(periodMs);
  const remaining = BigInt(remainingMs);
  const oldPrice = toUnits(input.oldPriceUsd);
  const oldIncluded = toUnits(input.oldIncludedUsd);
  const used = toUnits(input.usedUsd);
  const newPrice = toUnits(input.newPriceUsd);
  const newIncluded = toUnits(input.newIncludedUsd);

  const byTime = (oldPrice * remaining) / period;
  const unused = oldIncluded > used ? oldIncluded - used : 0n;
  // A plan without an allowance sells time only.
  const byAllowance = oldIncluded > 0n ? (oldPrice * unused) / oldIncluded : byTime;
  const credit = byTime < byAllowance ? byTime : byAllowance;
  const charge = (newPrice * remaining + period - 1n) / period;
  const allowance = (newIncluded * remaining) / period;
  return {
    remainingMs,
    periodMs,
    creditUsd: fromUnits(credit),
    chargeUsd: fromUnits(charge),
    netUsd: fromUnits(charge - credit),
    allowanceUsd: fromUnits(allowance),
    usedUsd: fromUnits(newIncluded - allowance),
  };
}

export type PlanChangeErrorCode = 'no_subscription' | 'same_plan' | 'plan_not_found';

export class PlanChangeError extends Error {
  constructor(
    readonly code: PlanChangeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PlanChangeError';
  }
}

export interface PlanChangeResult {
  proration: Proration;
  fromPlanId: string;
  toPlanId: string;
  transactionId: string | null;
  /** Customer wallet after the posting, for the Valkey mirror (absent when no money moved). */
  wallet?: WalletState;
}

interface ChangeRow {
  id: string;
  organization_id: string;
  plan_id: string;
  status: string;
  period_start: Date;
  period_end: Date;
  used: string;
  price: string;
  included: string;
  plan_name: string;
  wallet_id: string | null;
}

/** The figures of switching the organization's active subscription to `newPlanId` at `at`. */
async function planChange(
  tx: Tx,
  organizationId: string,
  newPlanId: string,
  at: Date,
  lock: boolean,
) {
  const [sub] = await tx.$queryRaw<ChangeRow[]>`
    SELECT s."id", s."organization_id", s."plan_id", s."status"::text AS "status",
           s."period_start", s."period_end", s."used_usd"::text AS "used",
           p."price_usd"::text AS "price", p."included_usd"::text AS "included",
           p."name" AS "plan_name", w."id" AS "wallet_id"
      FROM "subscriptions" s
      JOIN "plans" p ON p."id" = s."plan_id"
      LEFT JOIN "wallets" w ON w."organization_id" = s."organization_id"
     WHERE s."organization_id" = ${organizationId}
     ${lock ? Prisma.sql`FOR UPDATE OF s` : Prisma.empty}`;
  if (sub?.status !== 'active' || sub.period_end.getTime() <= at.getTime())
    throw new PlanChangeError('no_subscription', 'no active subscription period to change');
  if (sub.plan_id === newPlanId)
    throw new PlanChangeError('same_plan', 'already subscribed to this plan');
  const plan = await tx.plan.findFirst({ where: { id: newPlanId, active: true } });
  if (!plan) throw new PlanChangeError('plan_not_found', 'plan not found');
  const proration = prorate({
    oldPriceUsd: sub.price,
    oldIncludedUsd: sub.included,
    usedUsd: sub.used,
    newPriceUsd: plan.priceUsd.toFixed(8),
    newIncludedUsd: plan.includedUsd.toFixed(8),
    periodStart: sub.period_start,
    periodEnd: sub.period_end,
    at,
  });
  return { sub, plan, proration };
}

/** What a plan change would cost or give back right now; changes nothing. */
export async function quotePlanChange(
  db: PrismaClient,
  organizationId: string,
  newPlanId: string,
  at: Date = new Date(),
): Promise<Proration> {
  return db.$transaction(
    async (tx) => (await planChange(tx, organizationId, newPlanId, at, false)).proration,
  );
}

/**
 * Switches the active subscription to another plan now, keeping its period. The difference is
 * one ledger posting of kind `plan` between the wallet and `revenue` (an upgrade is paid from the
 * plain balance and refused when it does not cover it; a downgrade credits the wallet). A cancel
 * request is cleared: the customer chose a plan again.
 */
export async function changeSubscriptionPlan(
  db: PrismaClient,
  organizationId: string,
  newPlanId: string,
  at: Date = new Date(),
): Promise<PlanChangeResult> {
  return db.$transaction((tx: Tx) => changeSubscriptionPlanIn(tx, organizationId, newPlanId, at));
}

/** `changeSubscriptionPlan` inside a transaction the caller holds (the audit row joins it). */
export async function changeSubscriptionPlanIn(
  tx: Tx,
  organizationId: string,
  newPlanId: string,
  at: Date = new Date(),
): Promise<PlanChangeResult> {
  {
    const { sub, plan, proration } = await planChange(tx, organizationId, newPlanId, at, true);
    const net = toUnits(proration.netUsd);
    let transactionId: string | null = null;
    let wallet: WalletState | undefined;
    if (net !== 0n) {
      if (!sub.wallet_id) throw new Error(`organization ${organizationId} has no wallet`);
      const posted = await postInTransaction(tx, {
        kind: 'plan',
        idempotencyKey: `plan-change:${sub.id}:${sub.plan_id}:${plan.id}:${at.toISOString()}`,
        description: `Plan change ${sub.plan_name} to ${plan.name}`,
        metadata: {
          subscriptionId: sub.id,
          fromPlanId: sub.plan_id,
          toPlanId: plan.id,
          periodStart: sub.period_start.toISOString(),
          periodEnd: sub.period_end.toISOString(),
          creditUsd: proration.creditUsd,
          chargeUsd: proration.chargeUsd,
        },
        legs: [
          { walletId: sub.wallet_id, amountUsd: fromUnits(-net) },
          { walletId: SYSTEM_WALLETS.revenue, amountUsd: fromUnits(net) },
        ],
      });
      transactionId = posted.transactionId;
      wallet = posted.wallets.find((w) => w.walletId === sub.wallet_id);
    }
    await tx.subscription.update({
      where: { id: sub.id },
      data: { planId: plan.id, usedUsd: proration.usedUsd, cancelAtPeriodEnd: false },
    });
    return {
      proration,
      fromPlanId: sub.plan_id,
      toPlanId: plan.id,
      transactionId,
      ...(wallet ? { wallet } : {}),
    };
  }
}
