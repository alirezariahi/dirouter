/**
 * Credit grants (card 35.2): credit that may expire and may be limited to some models.
 *
 * A grant's amount is posted to the ledger like any other credit, so it is part of the wallet
 * balance; the `credit_grants` row earmarks it. Three rules keep the earmark honest:
 *
 * - Usage spends grants first, the one expiring soonest first, and only grants that allow the
 *   request's model and had not expired when it happened (`chargeUsageInTransaction`).
 * - Every other debit (plan fee, refund, manual debit) may only spend the plain balance
 *   (`postInTransaction` refuses to go below what the grants hold).
 * - At expiry the unused rest moves to the `expired` system wallet in one balanced posting
 *   (`expireGrants`), so the audit stays zero-sum.
 */
import type { PrismaClient } from '../generated/client/index.js';
import {
  fromUnits,
  type LedgerLeg,
  postInTransaction,
  type PostResult,
  SYSTEM_WALLETS,
  toUnits,
  type TransactionKind,
  type Tx,
  type WalletState,
} from './ledger.js';

const DAY_MS = 86_400_000;

export const daysFrom = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

export interface GrantInput {
  walletId: string;
  /** package | gift | manual | welcome | referral | coupon */
  source: string;
  sourceRef?: string | undefined;
  /** Model ids the credit pays for; empty or absent means every model. */
  allowedModels?: readonly string[] | undefined;
  expiresAt?: Date | null | undefined;
  /**
   * Where the credit comes from: negative legs on system wallets. The grant is their total, e.g.
   * a package bought for 10 with a 20% bonus is `funding -10` and `promo -2`.
   */
  funding: LedgerLeg[];
  /**
   * The part of the credit that carries no condition and stays plain balance: what the customer
   * paid in a discounted top-up (card 35.5). The grant is the rest.
   */
  plainUsd?: string | undefined;
  kind: TransactionKind;
  idempotencyKey: string;
  description?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  createdById?: string | undefined;
}

export interface GrantResult extends PostResult {
  grantId: string | null;
  /** The granted (earmarked) amount, without any plain part. */
  amountUsd: string;
}

/** Credits the wallet and earmarks the credit as a grant, in the caller's transaction. */
export async function grantCreditInTransaction(tx: Tx, input: GrantInput): Promise<GrantResult> {
  const total = -input.funding.reduce((sum, leg) => sum + toUnits(leg.amountUsd), 0n);
  const amountUsd = fromUnits(total - toUnits(input.plainUsd ?? '0'));
  const posted = await postInTransaction(tx, {
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    legs: [{ walletId: input.walletId, amountUsd: fromUnits(total) }, ...input.funding],
    ...(input.description ? { description: input.description } : {}),
    ...(input.createdById ? { createdById: input.createdById } : {}),
    metadata: {
      ...input.metadata,
      grant: {
        source: input.source,
        expiresAt: input.expiresAt?.toISOString() ?? null,
        allowedModels: [...(input.allowedModels ?? [])],
      },
    },
  });
  if (!posted.created) {
    const existing = await tx.creditGrant.findUnique({
      where: { transactionId: posted.transactionId },
      select: { id: true },
    });
    return { ...posted, grantId: existing?.id ?? null, amountUsd };
  }
  const grantId = `grt_${posted.transactionId.slice(4)}`;
  await tx.creditGrant.create({
    data: {
      id: grantId,
      walletId: input.walletId,
      source: input.source,
      sourceRef: input.sourceRef ?? null,
      amountUsd,
      remainingUsd: amountUsd,
      allowedModels: [...(input.allowedModels ?? [])],
      expiresAt: input.expiresAt ?? null,
      transactionId: posted.transactionId,
    },
  });
  return { ...posted, grantId, amountUsd };
}

export interface ExpiryResult {
  /** Grants closed by this run. */
  expired: number;
  /** Unused credit moved to the `expired` account. */
  expiredUsd: string;
  /** Customer wallets whose balance changed (for the Valkey mirror). */
  wallets: WalletState[];
}

/**
 * Closes every grant whose expiry date has passed: the unused rest leaves the wallet for the
 * `expired` system wallet (`expiry:<grantId>`, so a repeated run posts nothing twice).
 *
 * `graceMs` delays the posting a little: a request made just before the expiry is charged when
 * its usage event arrives, and by then the grant must still be there. The grant stops paying at
 * `expiresAt` either way (the charge and the gateway both compare against the request's time).
 *
 * A grant whose payment has a refund in progress is left for a later run: see the check below.
 */
export async function expireGrants(
  db: PrismaClient,
  now: Date = new Date(),
  options: { graceMs?: number; limit?: number } = {},
): Promise<ExpiryResult> {
  const cutoff = new Date(now.getTime() - (options.graceMs ?? 0));
  const due = await db.creditGrant.findMany({
    where: { expiredAt: null, expiresAt: { lte: cutoff } },
    select: { id: true, walletId: true },
    orderBy: { expiresAt: 'asc' },
    take: options.limit ?? 500,
  });
  let expired = 0;
  let total = 0n;
  const wallets = new Map<string, WalletState>();
  for (const grant of due) {
    const outcome = await db.$transaction(async (tx) => {
      // Same lock order as a usage charge: the wallet first, then its grants.
      await tx.$queryRaw`SELECT 1 FROM "wallets" WHERE "id" = ${grant.walletId} FOR UPDATE`;
      const [row] = await tx.$queryRaw<
        { remaining: string; expired_at: Date | null; source_ref: string | null }[]
      >`
        SELECT "remaining_usd"::text AS "remaining", "expired_at", "source_ref"
          FROM "credit_grants" WHERE "id" = ${grant.id} FOR UPDATE`;
      if (!row || row.expired_at) return undefined;
      // A refund of the grant's payment is under way: it has taken credit out of the grant and
      // will put it back if the provider refuses. Closing the grant now would leave that credit
      // in the wallet with no grant to expire it, so the grant waits for the refund's outcome.
      // (The refund takes the same wallet lock before it becomes `processing`.)
      if (row.source_ref) {
        const [inFlight] = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "refunds"
           WHERE "payment_id" = ${row.source_ref} AND "status" = 'processing' LIMIT 1`;
        if (inFlight) return undefined;
      }
      const remaining = toUnits(row.remaining);
      let posted: PostResult | undefined;
      if (remaining > 0n)
        posted = await postInTransaction(tx, {
          kind: 'expiry',
          idempotencyKey: `expiry:${grant.id}`,
          description: 'Credit expired',
          metadata: { grantId: grant.id },
          spendsGrants: true,
          legs: [
            { walletId: grant.walletId, amountUsd: fromUnits(-remaining) },
            { walletId: SYSTEM_WALLETS.expired, amountUsd: fromUnits(remaining) },
          ],
        });
      await tx.creditGrant.update({
        where: { id: grant.id },
        data: {
          remainingUsd: 0,
          expiredAt: now,
          expiryTransactionId: posted?.transactionId ?? null,
        },
      });
      return { remaining, wallets: posted?.wallets ?? [] };
    });
    if (!outcome) continue;
    expired++;
    total += outcome.remaining;
    for (const w of outcome.wallets) wallets.set(w.walletId, w);
  }
  return { expired, expiredUsd: fromUnits(total), wallets: [...wallets.values()] };
}

/**
 * The wallet's grants as the gateway needs them (the `grants` field of the Valkey wallet hash):
 * a JSON array of `[units, expiresAtMs or 0, [modelId, ...]]`. Only grants with a condition are
 * listed; credit without one is spent like the plain balance.
 */
export async function mirroredGrants(db: PrismaClient | Tx, walletId: string): Promise<string> {
  const rows = await db.creditGrant.findMany({
    where: { walletId, remainingUsd: { gt: 0 } },
    select: { remainingUsd: true, expiresAt: true, allowedModels: true },
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
  });
  return JSON.stringify(
    rows
      .filter((g) => g.expiresAt !== null || g.allowedModels.length > 0)
      .map((g) => [
        Number(toUnits(g.remainingUsd.toFixed(8))),
        g.expiresAt?.getTime() ?? 0,
        g.allowedModels,
      ]),
  );
}
