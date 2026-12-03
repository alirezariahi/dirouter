/**
 * Double-entry wallet ledger (card 19.1).
 *
 * Every money movement is one `wallet_transactions` row with two or more `wallet_entries` legs that
 * sum to zero. The database enforces the invariant too (deferred constraint trigger), so a bug here
 * fails the commit instead of creating or destroying money. Customer wallets cannot go below zero
 * (CHECK constraint); system wallets are the counter-accounts and may.
 *
 * Postings are idempotent: the transaction's `idempotency_key` is unique, and posting the same key
 * twice returns the first result without touching any balance.
 *
 * System wallet balances are not cached: every usage charge credits `revenue`, so locking that row
 * would serialize all postings of all customers. Their balance is the sum of their entries.
 */
import { randomBytes } from 'node:crypto';

import type { PrismaClient, Wallet } from '../generated/client/index.js';

export const SYSTEM_WALLETS = {
  /** Usage sold to customers. */
  revenue: 'wal_system_revenue',
  /** Money received from payment providers (card 19.2). */
  funding: 'wal_system_funding',
  /** Credit given away by gift codes (card 19.3). */
  promo: 'wal_system_promo',
  /** Usage that was served but could not be collected from the wallet. */
  writeoff: 'wal_system_writeoff',
  /** VAT collected for the tax office (card 26.1): split off revenue when an invoice is issued. */
  vat: 'wal_system_vat',
  /** Amounts invoiced to postpaid customers and not yet settled (card 26.1). */
  receivable: 'wal_system_receivable',
  /** Granted credit that reached its expiry date unused (card 35.2). */
  expired: 'wal_system_expired',
} as const;
export type SystemWallet = keyof typeof SYSTEM_WALLETS;

export type TransactionKind =
  | 'usage'
  | 'topup'
  | 'gift'
  | 'adjustment'
  | 'refund'
  | 'plan'
  /** An issued invoice's VAT split and, for postpaid customers, its sale (card 26.1). */
  | 'invoice'
  /** The unused rest of a credit grant, taken out of the wallet at its expiry (card 35.2). */
  | 'expiry';

export type LedgerErrorCode =
  'invalid_amount' | 'unbalanced' | 'wallet_not_found' | 'insufficient_funds';

export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

// ───────────── Fixed-point money (8 decimals, same as Decimal(18,8)) ─────────────

const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);
const AMOUNT = /^(-)?(\d{1,10})(?:\.(\d{1,8}))?$/;

/** Decimal string to integer units (1 USD = 10^8). Throws on anything else. */
export function toUnits(amount: string): bigint {
  const match = AMOUNT.exec(amount.trim());
  if (!match) throw new LedgerError('invalid_amount', `invalid amount: ${amount}`);
  const [, sign, whole = '0', fraction = ''] = match;
  const units = BigInt(whole) * FACTOR + BigInt(fraction.padEnd(SCALE, '0'));
  return sign ? -units : units;
}

export function fromUnits(units: bigint): string {
  const abs = units < 0n ? -units : units;
  const text = `${(abs / FACTOR).toString()}.${(abs % FACTOR).toString().padStart(SCALE, '0')}`;
  return units < 0n ? `-${text}` : text;
}

export interface LedgerLeg {
  walletId: string;
  /** Signed decimal: positive credits the wallet, negative debits it. */
  amountUsd: string;
}

/**
 * Validates legs: at least two, none zero, summing to zero. Pure, so the invariant is unit-tested
 * without a database; the trigger is the second line of defence.
 */
export function assertBalanced(legs: readonly LedgerLeg[]): bigint[] {
  if (legs.length < 2) throw new LedgerError('unbalanced', 'a transaction needs at least two legs');
  const units = legs.map((leg) => toUnits(leg.amountUsd));
  if (units.some((u) => u === 0n)) throw new LedgerError('invalid_amount', 'a leg cannot be zero');
  const total = units.reduce((sum, u) => sum + u, 0n);
  if (total !== 0n)
    throw new LedgerError('unbalanced', `legs sum to ${fromUnits(total)}, expected 0`);
  return units;
}

// ───────────── Posting ─────────────

export interface PostInput {
  kind: TransactionKind;
  idempotencyKey: string;
  legs: LedgerLeg[];
  description?: string;
  metadata?: Record<string, unknown>;
  createdById?: string;
  /**
   * The caller has already taken this debit out of the wallet's credit grants (usage and expiry
   * do). Every other debit may only spend the plain balance: what the grants hold stays put.
   */
  spendsGrants?: boolean;
}

export interface WalletState {
  walletId: string;
  balanceUsd: string;
  version: number;
}

export interface PostResult {
  transactionId: string;
  /** false when the idempotency key was already posted (nothing changed). */
  created: boolean;
  /** Customer wallets touched by this posting, after it (empty when `created` is false). */
  wallets: WalletState[];
}

export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/**
 * A transaction that PostgreSQL gave up on because of another one (deadlock victim `40P01`,
 * serialization failure `40001`; Prisma reports both as `P2034` or inside a raw query error).
 * Nothing of it was committed, so running it again is safe and is the right answer.
 *
 * Lock order, so that this stays rare: the payment or refund row, then the wallet, then the
 * wallet's credit grants. Every code path that takes more than one of them takes them this way.
 */
export function isRetryableTransactionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message, meta } = error as { code?: unknown; message?: unknown; meta?: unknown };
  if (code === 'P2034') return true;
  let details = '';
  try {
    details = JSON.stringify(meta, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
  } catch {
    // A meta object that cannot be printed carries no SQLSTATE we could read anyway.
  }
  const text = [code, message, details].filter((part) => typeof part === 'string').join(' ');
  return /\b(40P01|40001)\b|deadlock detected|could not serialize access/i.test(text);
}

interface LockedWallet {
  id: string;
  kind: 'customer' | 'system';
  balance: string;
  version: number;
}

const newId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${randomBytes(10).toString('hex')}`;

async function lockWallets(tx: Tx, ids: string[]): Promise<Map<string, LockedWallet>> {
  // A fixed lock order (by id) prevents deadlocks between concurrent postings.
  const sorted = [...new Set(ids)].sort();
  const rows = await tx.$queryRaw<LockedWallet[]>`
    SELECT "id", "kind"::text AS "kind", "balance_usd"::text AS "balance", "version"
      FROM "wallets" WHERE "id" = ANY(${sorted}) ORDER BY "id" FOR UPDATE`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of sorted)
    if (!byId.has(id)) throw new LedgerError('wallet_not_found', `wallet ${id} does not exist`);
  return byId;
}

/**
 * Credit earmarked by the wallet's grants (card 35.2), in units. Part of the balance, but only
 * usage on the right models may spend it; expired grants count until the sweep posts them out.
 */
export async function grantedUnits(tx: Tx | PrismaClient, walletId: string): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ total: string }[]>`
    SELECT COALESCE(SUM("remaining_usd"), 0)::text AS "total"
      FROM "credit_grants" WHERE "wallet_id" = ${walletId} AND "remaining_usd" > 0`;
  return toUnits(row?.total ?? '0');
}

/** Posts inside an open transaction; the caller owns commit and rollback. */
export async function postInTransaction(tx: Tx, input: PostInput): Promise<PostResult> {
  const units = assertBalanced(input.legs);
  const transactionId = newId('wtx');
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "wallet_transactions"
      ("id", "kind", "idempotency_key", "description", "metadata", "created_by_id")
    VALUES (${transactionId}, ${input.kind}, ${input.idempotencyKey}, ${input.description ?? null},
            ${JSON.stringify(input.metadata ?? {})}::jsonb, ${input.createdById ?? null})
    ON CONFLICT ("idempotency_key") DO NOTHING
    RETURNING "id"`;
  if (inserted.length === 0) {
    const existing = await tx.walletTransaction.findUniqueOrThrow({
      where: { idempotencyKey: input.idempotencyKey },
      select: { id: true },
    });
    return { transactionId: existing.id, created: false, wallets: [] };
  }

  const locked = await lockWallets(
    tx,
    input.legs.map((l) => l.walletId),
  );
  const running = new Map<string, bigint>();
  const sequence = new Map<string, number>();
  for (const [id, w] of locked)
    if (w.kind === 'customer') {
      running.set(id, toUnits(w.balance));
      sequence.set(id, w.version + 1);
    }

  for (const [i, leg] of input.legs.entries()) {
    const amount = units[i] ?? 0n;
    const before = running.get(leg.walletId);
    let balanceAfter: string | null = null;
    if (before !== undefined) {
      const after = before + amount;
      if (after < 0n)
        throw new LedgerError(
          'insufficient_funds',
          `wallet ${leg.walletId} has ${fromUnits(before)}, needs ${fromUnits(-amount)}`,
        );
      if (amount < 0n && !input.spendsGrants) {
        // The wallet row is locked, so the grants cannot change under this check.
        const granted = await grantedUnits(tx, leg.walletId);
        if (after < granted)
          throw new LedgerError(
            'insufficient_funds',
            `wallet ${leg.walletId} has ${fromUnits(before - granted > 0n ? before - granted : 0n)} outside its credit grants, needs ${fromUnits(-amount)}`,
          );
      }
      running.set(leg.walletId, after);
      balanceAfter = fromUnits(after);
    }
    await tx.$executeRaw`
      INSERT INTO "wallet_entries"
        ("id", "transaction_id", "wallet_id", "amount_usd", "balance_after", "sequence")
      VALUES (${newId('wen')}, ${transactionId}, ${leg.walletId}, ${leg.amountUsd}::numeric,
              ${balanceAfter}::numeric, ${sequence.get(leg.walletId) ?? null}::int)`;
  }

  const wallets: WalletState[] = [];
  for (const [walletId, balance] of running) {
    const [row] = await tx.$queryRaw<{ version: number }[]>`
      UPDATE "wallets" SET "balance_usd" = ${fromUnits(balance)}::numeric,
             "version" = "version" + 1, "updated_at" = CURRENT_TIMESTAMP
       WHERE "id" = ${walletId} RETURNING "version"`;
    wallets.push({ walletId, balanceUsd: fromUnits(balance), version: row?.version ?? 0 });
  }
  return { transactionId, created: true, wallets };
}

export async function postTransaction(db: PrismaClient, input: PostInput): Promise<PostResult> {
  return db.$transaction((tx) => postInTransaction(tx, input));
}

export interface UsageCharge {
  requestId: string;
  walletId: string;
  amountUsd: string;
  metadata?: Record<string, unknown>;
  /** The model that served the request: grants limited to other models do not pay for it. */
  modelId?: string | null;
  /** When the request happened: a grant that had expired by then does not pay for it. */
  at?: Date;
}

export interface UsageChargeResult extends PostResult {
  /** Taken from the wallet. */
  collectedUsd: string;
  /** The part of `collectedUsd` paid from credit grants (card 35.2). */
  fromGrantsUsd: string;
  /** Served but not collectable (the wallet ran dry); booked to the write-off account. */
  writtenOffUsd: string;
}

/**
 * Debits one request's charge. The gateway reserves credit before the request, so the wallet
 * normally covers it; if it does not (Valkey was down with fail-open, or the request cost more than
 * its reservation), the wallet goes to exactly zero and the rest is written off. The ledger stays
 * balanced either way and the customer balance never goes negative.
 *
 * Credit grants (card 35.2) pay first, the one expiring soonest first, but only grants that were
 * still valid when the request happened and that allow its model. The plain balance pays the rest;
 * credit held by other grants is never touched, so a shortfall there is written off instead.
 *
 * Idempotent by request id: a second charge of the same request, also one that runs at the same
 * time as the first, posts nothing and takes nothing from any grant (`created` is false).
 */
export async function chargeUsage(
  db: PrismaClient,
  charge: UsageCharge,
): Promise<UsageChargeResult> {
  return db.$transaction((tx) => chargeUsageInTransaction(tx, charge));
}

/** `chargeUsage` inside an open transaction (the worker combines it with plan allowance). */
export async function chargeUsageInTransaction(
  tx: Tx,
  charge: UsageCharge,
): Promise<UsageChargeResult> {
  const amount = toUnits(charge.amountUsd);
  if (amount <= 0n) throw new LedgerError('invalid_amount', 'usage charge must be positive');
  const locked = await lockWallets(tx, [charge.walletId]);
  const wallet = locked.get(charge.walletId);
  if (wallet?.kind !== 'customer')
    throw new LedgerError('wallet_not_found', `${charge.walletId} is not a customer wallet`);
  // A repeated request must change nothing, its grants included. Every charge of a request waits
  // for the wallet lock above, so a duplicate that raced the first one sees its posting here.
  const idempotencyKey = `usage:${charge.requestId}`;
  const [posted] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "wallet_transactions" WHERE "idempotency_key" = ${idempotencyKey}`;
  if (posted)
    return {
      transactionId: posted.id,
      created: false,
      wallets: [],
      collectedUsd: fromUnits(0n),
      fromGrantsUsd: fromUnits(0n),
      writtenOffUsd: fromUnits(0n),
    };
  const balance = toUnits(wallet.balance);
  const at = charge.at ?? new Date();
  const grants = await tx.$queryRaw<
    { id: string; remaining: string; expires_at: Date | null; allowed_models: string[] }[]
  >`
    SELECT "id", "remaining_usd"::text AS "remaining", "expires_at", "allowed_models"
      FROM "credit_grants"
     WHERE "wallet_id" = ${charge.walletId} AND "remaining_usd" > 0
     ORDER BY "expires_at" ASC NULLS LAST, "created_at" ASC, "id" ASC
       FOR UPDATE`;
  let granted = 0n;
  let fromGrants = 0n;
  const used: { id: string; amountUsd: string }[] = [];
  for (const grant of grants) {
    const remaining = toUnits(grant.remaining);
    granted += remaining;
    const left = amount - fromGrants;
    if (left <= 0n) continue;
    if (grant.expires_at && grant.expires_at.getTime() <= at.getTime()) continue;
    if (
      grant.allowed_models.length > 0 &&
      !(charge.modelId && grant.allowed_models.includes(charge.modelId))
    )
      continue;
    const take = remaining < left ? remaining : left;
    await tx.$executeRaw`
      UPDATE "credit_grants" SET "remaining_usd" = "remaining_usd" - ${fromUnits(take)}::numeric,
             "updated_at" = CURRENT_TIMESTAMP WHERE "id" = ${grant.id}`;
    fromGrants += take;
    used.push({ id: grant.id, amountUsd: fromUnits(take) });
  }
  const plain = balance > granted ? balance - granted : 0n;
  const rest = amount - fromGrants;
  const collected = fromGrants + (plain < rest ? plain : rest);
  const writtenOff = amount - collected;
  const legs: LedgerLeg[] = [{ walletId: SYSTEM_WALLETS.revenue, amountUsd: fromUnits(amount) }];
  if (collected > 0n) legs.push({ walletId: charge.walletId, amountUsd: fromUnits(-collected) });
  if (writtenOff > 0n)
    legs.push({ walletId: SYSTEM_WALLETS.writeoff, amountUsd: fromUnits(-writtenOff) });
  const result = await postInTransaction(tx, {
    kind: 'usage',
    idempotencyKey,
    legs,
    spendsGrants: true,
    metadata: {
      requestId: charge.requestId,
      ...charge.metadata,
      ...(used.length > 0 ? { grants: used } : {}),
    },
  });
  return {
    ...result,
    collectedUsd: fromUnits(collected),
    fromGrantsUsd: fromUnits(fromGrants),
    writtenOffUsd: fromUnits(writtenOff),
  };
}

/** Creates any missing system wallet (the migration seeds them; this heals a truncated table). */
export async function ensureSystemWallets(db: PrismaClient): Promise<void> {
  for (const [code, id] of Object.entries(SYSTEM_WALLETS))
    await db.$executeRaw`
      INSERT INTO "wallets" ("id", "kind", "code", "updated_at")
      VALUES (${id}, 'system', ${code}, CURRENT_TIMESTAMP)
      ON CONFLICT DO NOTHING`;
}

/** The organization's customer wallet, created on first use. */
export async function ensureWallet(db: PrismaClient, organizationId: string): Promise<Wallet> {
  const existing = await db.wallet.findUnique({ where: { organizationId } });
  if (existing) return existing;
  await db.$executeRaw`
    INSERT INTO "wallets" ("id", "kind", "organization_id", "updated_at")
    VALUES (${newId('wal')}, 'customer', ${organizationId}, CURRENT_TIMESTAMP)
    ON CONFLICT ("organization_id") DO NOTHING`;
  return db.wallet.findUniqueOrThrow({ where: { organizationId } });
}

export interface LedgerCheck {
  /** Sum of every entry ever posted; must be exactly 0. */
  totalUsd: string;
  unbalancedTransactions: number;
  /** Customer wallets whose cached balance differs from the sum of their entries. */
  driftedWallets: number;
}

/** Full audit of the invariants (used by tests, the worker's reconcile and the admin API). */
export async function checkLedger(db: PrismaClient | Tx): Promise<LedgerCheck> {
  const [row] = await db.$queryRaw<{ total: string; unbalanced: bigint; drifted: bigint }[]>`
    SELECT
      (SELECT COALESCE(SUM("amount_usd"), 0)::text FROM "wallet_entries") AS "total",
      (SELECT COUNT(*) FROM (
         SELECT 1 FROM "wallet_entries" GROUP BY "transaction_id"
         HAVING SUM("amount_usd") <> 0 OR COUNT(*) < 2) t) AS "unbalanced",
      (SELECT COUNT(*) FROM "wallets" w
        WHERE w."kind" = 'customer' AND w."balance_usd" <> COALESCE(
          (SELECT SUM(e."amount_usd") FROM "wallet_entries" e WHERE e."wallet_id" = w."id"), 0)
      ) AS "drifted"`;
  return {
    totalUsd: fromUnits(toUnits(row?.total ?? '0')),
    unbalancedTransactions: Number(row?.unbalanced ?? 0),
    driftedWallets: Number(row?.drifted ?? 0),
  };
}
