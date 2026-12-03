/**
 * Refunds of wallet top-ups (card 35.7).
 *
 * Only unspent paid credit can go back. It is found in the wallet's plain balance (what is left
 * outside its credit grants and the gateway's open reservations), but the plain balance may also
 * hold credit that was given without conditions, and that never leaves as money: across the
 * organization at most `paid − refunded − spent from the plain balance` is refundable
 * (`paidCreditLeft`), so spending uses up the paid money first. A refund of one payment is
 * further limited to what was paid for it and not yet refunded.
 *
 * Order of operations, so that money can never leave twice:
 *
 * 1. In one database transaction the payment row is locked, the limits are checked again and the
 *    credit leaves the wallet (`refund:<id>`: wallet −, `funding` +). The ledger refuses a debit
 *    beyond the plain balance, so a concurrent request or usage charge cannot overdraw it.
 *    Locks are taken in one order everywhere (refund, payment, wallet, grants); a transaction
 *    the database still rolls back for a deadlock is run again instead of failing the refund.
 * 2. The money is returned: through the payment provider when its adapter can refund (Stripe;
 *    the refund id is the provider's idempotency key), otherwise by the operator, who records the
 *    payout reference.
 * 3. On success the refund is closed and its credit note is issued in the same transaction. When
 *    the provider refuses, the ledger posting is reversed and the credit is back in the wallet.
 *    When the provider cannot be reached, the refund stays `processing` and approving it again
 *    repeats step 2 with the same idempotency key.
 *
 * A customer may ask within `refunds.requestWindowDays` of the payment. Inside
 * `refunds.autoWindowDays` a request the provider can carry out is executed at once; every other
 * request waits for the operator. A package purchase (card 35.2) is refunded only in full and
 * only while its grant is untouched; the grant is taken back with its bonus.
 */
import {
  couponRefundableUnits,
  couponRevokeUnits,
  fromUnits,
  grantedUnits,
  LedgerError,
  isRetryableTransactionError,
  issueCreditNote,
  type LedgerLeg,
  paidCreditLeft,
  postInTransaction,
  SYSTEM_WALLETS,
  toUnits,
  type Tx,
  type WalletState,
} from '@dirouter/db';
import { unitsToUsd } from '@dirouter/contracts';
import { walletKey } from '@dirouter/contracts/wallet';
import { DiRouterError, type Logger, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import { LOGGER } from '../infra/tokens.js';
import { ValkeyService } from '../infra/valkey.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { CreditsService } from './credits.service.js';
import { PaymentsService } from './payments/payments.service.js';
import { PaymentProviderError } from './payments/providers.js';
import { ledgerProblem, WalletsService } from './wallets.service.js';

const DAY_MS = 86_400_000;
const dec = (d: { toFixed(n: number): string }) => d.toFixed(8);

type Db = PrismaService['client'];
type RefundRow = NonNullable<Awaited<ReturnType<Db['refund']['findUnique']>>>;
type PaymentRow = NonNullable<Awaited<ReturnType<Db['payment']['findUnique']>>>;

/**
 * What goes back to the payer for refunding `refund` of a payment of `paid` credit that cost
 * `paidMinor`: the same share, rounded down, and exactly the rest when the refund uses up what
 * was still refundable (so no minor unit is ever left over or returned twice).
 */
export function refundMinor(input: {
  refundUsd: string;
  paidUsd: string;
  paidMinor: bigint;
  /** Already returned for this payment, in credit and in minor units. */
  refundedUsd: string;
  refundedMinor: bigint;
}): bigint {
  const refund = toUnits(input.refundUsd);
  const paid = toUnits(input.paidUsd);
  if (refund + toUnits(input.refundedUsd) >= paid) return input.paidMinor - input.refundedMinor;
  return (input.paidMinor * refund) / paid;
}

export function refundView(r: RefundRow & { creditNote?: { number: string } | null }) {
  return {
    id: r.id,
    paymentId: r.paymentId,
    organizationId: r.organizationId,
    status: r.status.toLowerCase(),
    amountUsd: dec(r.amountUsd),
    currency: r.currency,
    amountMinor: r.amountMinor.toString(),
    method: r.method,
    automatic: r.automatic,
    reason: r.reason,
    providerRef: r.providerRef,
    failureReason: r.failureReason,
    transactionId: r.transactionId,
    creditNoteNumber: r.creditNote?.number ?? null,
    createdAt: r.createdAt.toISOString(),
    completedAt: r.completedAt?.toISOString() ?? null,
  };
}

const MANUAL_NEEDS_REFERENCE =
  'this payment provider cannot refund; pay the customer back and give the payout reference';

const NOT_PAID_CREDIT =
  'the paid credit has been spent; the balance that is left was given, not paid, and cannot be refunded';

const COUPON_SPENT =
  'the discount of the coupon used for this payment has been spent, so the payment cannot be refunded';

/** How often the debit transaction is run when the database rolls it back for a deadlock. */
const DEBIT_ATTEMPTS = 4;

/** Refunds that hold part of a payment: decided ones, and with `pending` also open requests. */
const HOLDING = ['PROCESSING', 'SUCCEEDED'] as const;

@Injectable()
export class RefundsService {
  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(CreditsService) private readonly credits: CreditsService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(db: AuditClient, ctx: OrgContext, action: string, targetId: string, diff: object) {
    return recordAudit(db, ctx, { action, targetType: 'refund', targetId, diff });
  }

  // ───────────── What can be refunded ─────────────

  /** Credit and minor units already held by refunds of the payment. */
  async #held(db: Db | Tx, paymentId: string, withPending: boolean, exceptId?: string) {
    const rows = await db.refund.findMany({
      where: {
        paymentId,
        status: { in: withPending ? [...HOLDING, 'PENDING'] : [...HOLDING] },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { amountUsd: true, amountMinor: true },
    });
    return {
      usd: rows.reduce((sum, r) => sum + toUnits(dec(r.amountUsd)), 0n),
      minor: rows.reduce((sum, r) => sum + r.amountMinor, 0n),
    };
  }

  /** The untouched grant of a package purchase, or null when any of it was spent or expired. */
  async #packageGrant(db: Db | Tx, payment: PaymentRow) {
    const grant = await db.creditGrant.findFirst({
      where: { source: 'package', sourceRef: payment.id },
    });
    if (!grant || grant.expiredAt) return null;
    if (grant.expiresAt && grant.expiresAt.getTime() <= Date.now()) return null;
    return grant.remainingUsd.equals(grant.amountUsd) ? grant : null;
  }

  /**
   * The grant that holds the discount of a top-up paid with a coupon (card 35.5), with the
   * figures the refund arithmetic needs. Null for a payment without a coupon, and for one that
   * was credited without its discount because the coupon had no use left.
   */
  async #couponGrant(db: Db | Tx, payment: PaymentRow) {
    if (!payment.couponId || payment.packageId) return null;
    const grant = await db.creditGrant.findFirst({
      where: { source: 'coupon', sourceRef: payment.id },
    });
    if (!grant) return null;
    return {
      id: grant.id,
      terms: {
        paidUsd: dec(payment.amountUsd),
        discountUsd: dec(grant.amountUsd),
        grantRemainingUsd: dec(grant.remainingUsd),
      },
    };
  }

  /**
   * How much of the payment can be refunded right now and how. `refundableUsd` is never more
   * than the wallet's unspent plain credit.
   */
  async quote(organizationId: string, paymentId: string) {
    const payment = await this.db.payment.findFirst({ where: { id: paymentId, organizationId } });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    const settings = (await this.payments.settings()).refunds;
    const paid = toUnits(dec(payment.amountUsd));
    const held = await this.#held(this.db, payment.id, true);
    const left = paid > held.usd ? paid - held.usd : 0n;
    const gateway = this.payments.providerFor(payment.provider)?.refund !== undefined;
    const age = Date.now() - (payment.completedAt?.getTime() ?? 0);
    const view = (refundable: bigint, blocked?: string) => ({
      paymentId: payment.id,
      paidUsd: fromUnits(paid),
      refundedUsd: fromUnits(held.usd),
      refundableUsd: fromUnits(refundable > 0n ? refundable : 0n),
      method: gateway ? 'gateway' : 'manual',
      /** A package is given back whole or not at all. */
      fullOnly: payment.packageId !== null,
      /** The customer may still ask (the operator always may). */
      requestable: payment.status === 'SUCCEEDED' && age <= settings.requestWindowDays * DAY_MS,
      /** A request now is carried out without waiting for the operator. */
      automatic:
        payment.status === 'SUCCEEDED' &&
        gateway &&
        settings.autoWindowDays > 0 &&
        age <= settings.autoWindowDays * DAY_MS,
      ...(blocked ? { blocked } : {}),
    });
    if (payment.status !== 'SUCCEEDED') return view(0n, 'the payment was not completed');
    if (payment.packageId) {
      const grant = await this.#packageGrant(this.db, payment);
      if (!grant) return view(0n, 'the package credit has been used or has expired');
      return view(held.usd === 0n ? paid : 0n);
    }
    const wallet = await this.db.wallet.findUnique({ where: { organizationId } });
    if (!wallet) return view(0n, 'no wallet');
    const reserved = await this.valkey.client.hget(walletKey(wallet.id), 'held').catch(() => null);
    const plain =
      toUnits(dec(wallet.balanceUsd)) -
      (await grantedUnits(this.db, wallet.id)) -
      toUnits(unitsToUsd(Math.max(0, Number(reserved ?? 0))));
    // Of the plain balance only the customer's own paid money can go back: credit that was
    // given without conditions (a gift code, a manual credit) is spent last and never refunded.
    const cash = toUnits((await paidCreditLeft(this.db, organizationId)).leftUsd);
    // A coupon's discount goes back with the payment; where it was spent, the payment stays.
    const coupon = await this.#couponGrant(this.db, payment);
    const withDiscount = coupon
      ? couponRefundableUnits({ ...coupon.terms, leftUsd: fromUnits(left) })
      : left;
    const refundable = [withDiscount, plain, cash].reduce((least, x) => (x < least ? x : least));
    return view(
      refundable,
      refundable > 0n
        ? undefined
        : left > 0n && withDiscount <= 0n
          ? COUPON_SPENT
          : plain > 0n && left > 0n
            ? NOT_PAID_CREDIT
            : 'no unspent credit to refund',
    );
  }

  /** The operator's quote: any customer's payment. */
  async quoteAny(paymentId: string) {
    const payment = await this.db.payment.findUnique({
      where: { id: paymentId },
      select: { organizationId: true },
    });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    return this.quote(payment.organizationId, paymentId);
  }

  // ───────────── Requests ─────────────

  async #create(
    payment: PaymentRow,
    input: { amountUsd?: string | undefined; reason?: string | undefined },
    by: { userId: string; automatic: boolean },
    /** Writes the audit row of the new refund, in the transaction that creates it. */
    audit: (db: AuditClient, refund: RefundRow) => Promise<void>,
  ): Promise<RefundRow> {
    const quote = await this.quote(payment.organizationId, payment.id);
    const refundable = toUnits(quote.refundableUsd);
    const amount = input.amountUsd ? toUnits(input.amountUsd) : refundable;
    if (amount <= 0n)
      throw new DiRouterError('validation_failed', {
        message: quote.blocked ?? 'nothing can be refunded for this payment',
      });
    if (amount > refundable)
      throw new DiRouterError('validation_failed', {
        message: `at most USD ${quote.refundableUsd} of unspent credit can be refunded for this payment`,
      });
    if (quote.fullOnly && amount !== refundable)
      throw new DiRouterError('validation_failed', {
        message: 'a package purchase can only be refunded in full',
      });
    const held = await this.#held(this.db, payment.id, true);
    const amountMinor = refundMinor({
      refundUsd: fromUnits(amount),
      paidUsd: quote.paidUsd,
      paidMinor: payment.amountMinor,
      refundedUsd: fromUnits(held.usd),
      refundedMinor: held.minor,
    });
    if (amountMinor < 1n)
      throw new DiRouterError('validation_failed', {
        message: `the amount is below one unit of ${payment.currency}`,
      });
    return this.db.$transaction(async (tx) => {
      const refund = await tx.refund.create({
        data: {
          id: prefixedId('rfd'),
          paymentId: payment.id,
          organizationId: payment.organizationId,
          amountUsd: fromUnits(amount),
          currency: payment.currency,
          amountMinor,
          method: quote.method,
          automatic: by.automatic,
          reason: input.reason ?? null,
          requestedById: by.userId,
        },
      });
      await audit(tx, refund);
      return refund;
    });
  }

  /** A customer asks for a refund: carried out at once inside the automatic window. */
  async request(
    ctx: OrgContext,
    input: { paymentId: string; amountUsd?: string | undefined; reason?: string | undefined },
  ) {
    const payment = await this.db.payment.findFirst({
      where: { id: input.paymentId, organizationId: ctx.organizationId },
    });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    const quote = await this.quote(ctx.organizationId, payment.id);
    if (!quote.requestable)
      throw new DiRouterError('validation_failed', {
        message: quote.blocked ?? 'the refund period of this payment has ended',
      });
    const refund = await this.#create(
      payment,
      input,
      { userId: ctx.userId, automatic: quote.automatic },
      (db, created) =>
        this.#audit(db, ctx, 'billing.refund_requested', created.id, {
          paymentId: payment.id,
          amountUsd: dec(created.amountUsd),
          automatic: quote.automatic,
        }),
    );
    if (!quote.automatic) return this.get(refund.id);
    return this.#execute(refund.id, { userId: ctx.userId });
  }

  /** The operator refunds a payment directly. */
  async createByOperator(
    ctx: OrgContext,
    input: {
      paymentId: string;
      amountUsd?: string | undefined;
      reason?: string | undefined;
      payoutReference?: string | undefined;
    },
  ) {
    const payment = await this.db.payment.findUnique({ where: { id: input.paymentId } });
    if (!payment) throw new DiRouterError('not_found', { message: 'Payment not found' });
    if (!this.payments.providerFor(payment.provider)?.refund && !input.payoutReference)
      throw new DiRouterError('validation_failed', { message: MANUAL_NEEDS_REFERENCE });
    const refund = await this.#create(
      payment,
      input,
      { userId: ctx.userId, automatic: false },
      (db, created) =>
        this.#audit(db, ctx, 'billing.refund_created', created.id, {
          paymentId: payment.id,
          amountUsd: dec(created.amountUsd),
        }),
    );
    return this.approve(ctx, refund.id, { payoutReference: input.payoutReference });
  }

  /**
   * Carries out a waiting request, or tries the provider again for one that is still
   * `processing`. A manual refund needs the reference of the payout the operator made.
   */
  async approve(ctx: OrgContext, id: string, input: { payoutReference?: string | undefined }) {
    const refund = await this.db.refund.findUnique({ where: { id } });
    if (!refund) throw new DiRouterError('not_found', { message: 'Refund not found' });
    if (refund.status !== 'PENDING' && refund.status !== 'PROCESSING')
      throw new DiRouterError('conflict', {
        message: `the refund is already ${refund.status.toLowerCase()}`,
      });
    if (refund.method === 'manual' && !input.payoutReference)
      throw new DiRouterError('validation_failed', { message: MANUAL_NEEDS_REFERENCE });
    const result = await this.#execute(id, {
      userId: ctx.userId,
      payoutReference: input.payoutReference,
    });
    // Outside a transaction: carrying the refund out spans several transactions and a provider
    // call, and the row records where it ended.
    await this.#audit(this.db, ctx, 'billing.refund_approved', id, { status: result.status });
    return result;
  }

  async reject(ctx: OrgContext, id: string, reason: string) {
    const rejected = await this.db.$transaction(async (tx) => {
      const updated = await tx.refund.updateMany({
        where: { id, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          failureReason: reason,
          decidedById: ctx.userId,
          completedAt: new Date(),
        },
      });
      if (updated.count === 0) return false;
      await this.#audit(tx, ctx, 'billing.refund_rejected', id, { reason });
      return true;
    });
    if (!rejected) {
      const found = await this.db.refund.findUnique({ where: { id }, select: { status: true } });
      if (!found) throw new DiRouterError('not_found', { message: 'Refund not found' });
      throw new DiRouterError('conflict', {
        message: `the refund is already ${found.status.toLowerCase()}`,
      });
    }
    return this.get(id);
  }

  // ───────────── Carrying a refund out ─────────────

  /** Step 1: the credit leaves the wallet. Returns the wallets to mirror. */
  async #debit(tx: Tx, refundId: string, decidedById: string): Promise<WalletState[]> {
    const [locked] = await tx.$queryRaw<{ payment_id: string; status: string }[]>`
      SELECT "payment_id", "status"::text AS "status" FROM "refunds"
       WHERE "id" = ${refundId} FOR UPDATE`;
    if (locked?.status !== 'pending') return [];
    // One refund of a payment at a time: the sum check below must see the others' final state.
    await tx.$queryRaw`SELECT 1 FROM "payments" WHERE "id" = ${locked.payment_id} FOR UPDATE`;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: refund.paymentId },
      include: { organization: { select: { wallet: { select: { id: true } } } } },
    });
    const walletId = payment.organization.wallet?.id;
    if (payment.status !== 'SUCCEEDED' || !walletId)
      throw new DiRouterError('validation_failed', { message: 'the payment was not completed' });
    // The wallet before any of its grants, like a usage charge and the expiry run: a refund that
    // took a grant first could deadlock with them.
    await tx.$queryRaw`SELECT 1 FROM "wallets" WHERE "id" = ${walletId} FOR UPDATE`;
    const amount = toUnits(dec(refund.amountUsd));
    const paid = toUnits(dec(payment.amountUsd));
    const held = await this.#held(tx, payment.id, false, refund.id);
    if (held.usd + amount > paid)
      throw new DiRouterError('validation_failed', {
        message: `only USD ${fromUnits(paid - held.usd)} of this payment is left to refund`,
      });

    if (!payment.packageId) {
      // Checked again under the wallet lock, where no usage charge can slip in: the refund may
      // only take the organization's own paid money, whatever else the plain balance holds.
      const cash = toUnits((await paidCreditLeft(tx, payment.organizationId)).leftUsd);
      if (amount > cash)
        throw new DiRouterError('validation_failed', {
          message:
            cash > 0n
              ? `only USD ${fromUnits(cash)} of paid credit is unspent and can be refunded`
              : NOT_PAID_CREDIT,
        });
    }

    let legs: LedgerLeg[] = [
      { walletId, amountUsd: fromUnits(-amount) },
      { walletId: SYSTEM_WALLETS.funding, amountUsd: fromUnits(amount) },
    ];
    let grantId: string | undefined;
    /** What this refund takes out of the grant, so a reversal can put exactly that back. */
    let grantTaken = 0n;
    const coupon = await this.#couponGrant(tx, payment);
    if (coupon) {
      // The same share of the coupon's discount goes back to promo with the money.
      const terms = { ...coupon.terms, leftUsd: fromUnits(paid - held.usd) };
      const revoke = couponRevokeUnits({ ...terms, refundUsd: fromUnits(amount) });
      if (revoke === null) {
        const most = couponRefundableUnits(terms);
        throw new DiRouterError('validation_failed', {
          message:
            most > 0n
              ? `part of the coupon discount of this payment has been spent; at most USD ${fromUnits(most)} can be refunded`
              : COUPON_SPENT,
        });
      }
      if (revoke > 0n) {
        // The ledger's own check is off for a debit that takes from a grant, so the paid part
        // is checked here: it may only come out of the plain balance.
        const [state] = await tx.$queryRaw<{ balance: string }[]>`
          SELECT "balance_usd"::text AS "balance" FROM "wallets" WHERE "id" = ${walletId}`;
        const plain = toUnits(state?.balance ?? '0') - (await grantedUnits(tx, walletId));
        if (amount > plain)
          throw new LedgerError(
            'insufficient_funds',
            `wallet ${walletId} has ${fromUnits(plain > 0n ? plain : 0n)} outside its credit grants, needs ${fromUnits(amount)}`,
          );
        legs = [
          { walletId, amountUsd: fromUnits(-(amount + revoke)) },
          { walletId: SYSTEM_WALLETS.funding, amountUsd: fromUnits(amount) },
          { walletId: SYSTEM_WALLETS.promo, amountUsd: fromUnits(revoke) },
        ];
        grantId = coupon.id;
        grantTaken = revoke;
        await tx.$executeRaw`
          UPDATE "credit_grants" SET "remaining_usd" = "remaining_usd" - ${fromUnits(revoke)}::numeric,
                 "updated_at" = CURRENT_TIMESTAMP WHERE "id" = ${coupon.id}`;
      }
    }
    if (payment.packageId) {
      // The whole grant goes back: the price to funding, the bonus to promo.
      const grant = await this.#packageGrant(tx, payment);
      if (!grant || amount !== paid)
        throw new DiRouterError('validation_failed', {
          message: 'the package credit has been used or has expired',
        });
      const total = toUnits(dec(grant.amountUsd));
      legs = [
        { walletId, amountUsd: fromUnits(-total) },
        { walletId: SYSTEM_WALLETS.funding, amountUsd: fromUnits(paid) },
        ...(total > paid
          ? [{ walletId: SYSTEM_WALLETS.promo, amountUsd: fromUnits(total - paid) }]
          : []),
      ];
      grantId = grant.id;
      grantTaken = total;
      await tx.creditGrant.update({ where: { id: grant.id }, data: { remainingUsd: 0 } });
    }
    const posted = await postInTransaction(tx, {
      kind: 'refund',
      idempotencyKey: `refund:${refund.id}`,
      description: `Refund of ${payment.provider} payment ${payment.providerTxId ?? payment.id}`,
      createdById: decidedById,
      metadata: {
        refundId: refund.id,
        paymentId: payment.id,
        currency: refund.currency,
        amountMinor: refund.amountMinor.toString(),
        ...(grantId ? { grantId, grantTakenUsd: fromUnits(grantTaken) } : {}),
      },
      legs,
      ...(grantId ? { spendsGrants: true } : {}),
    });
    await tx.refund.update({
      where: { id: refund.id },
      data: { status: 'PROCESSING', transactionId: posted.transactionId, decidedById },
    });
    return posted.wallets;
  }

  /** Step 3a: closes the refund and issues its credit note. */
  async #complete(refundId: string, providerRef: string) {
    await this.db.$transaction(async (tx) => {
      const claimed = await tx.refund.updateMany({
        where: { id: refundId, status: 'PROCESSING' },
        data: { status: 'SUCCEEDED', providerRef, failureReason: null, completedAt: new Date() },
      });
      if (claimed.count === 0) return;
      const refund = await tx.refund.findUniqueOrThrow({
        where: { id: refundId },
        include: { payment: { select: { completedAt: true, createdAt: true } } },
      });
      await issueCreditNote(tx, {
        refundId: refund.id,
        paymentId: refund.paymentId,
        organizationId: refund.organizationId,
        amountUsd: dec(refund.amountUsd),
        currency: refund.currency,
        amountMinor: refund.amountMinor,
        reason: refund.reason,
        ledgerTransactionId: refund.transactionId ?? '',
        paidAt: refund.payment.completedAt ?? refund.payment.createdAt,
      });
    });
  }

  /** Step 3b: the provider refused; every leg of the debit is posted back. */
  async #reverse(refundId: string, reason: string) {
    const wallets = await this.db.$transaction(async (tx) => {
      const claimed = await tx.refund.updateMany({
        where: { id: refundId, status: 'PROCESSING' },
        data: { status: 'FAILED', failureReason: reason, completedAt: new Date() },
      });
      if (claimed.count === 0) return [];
      const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
      const original = await tx.walletTransaction.findUniqueOrThrow({
        where: { id: refund.transactionId ?? '' },
        include: { entries: true },
      });
      const { grantId, grantTakenUsd } = original.metadata as {
        grantId?: string;
        grantTakenUsd?: string;
      };
      const posted = await postInTransaction(tx, {
        kind: 'refund',
        idempotencyKey: `refund-reversal:${refund.id}`,
        description: `Refund not carried out: ${reason}`,
        metadata: { refundId: refund.id, paymentId: refund.paymentId, reverses: original.id },
        legs: original.entries.map((e) => ({
          walletId: e.walletId,
          amountUsd: fromUnits(-toUnits(dec(e.amountUsd))),
        })),
      });
      let wallets = posted.wallets;
      if (grantId) {
        // The wallet is locked by the posting above; now its grant.
        const [grant] = await tx.$queryRaw<
          { wallet_id: string; amount: string; expired_at: Date | null }[]
        >`
          SELECT "wallet_id", "amount_usd"::text AS "amount", "expired_at"
            FROM "credit_grants" WHERE "id" = ${grantId} FOR UPDATE`;
        // What the refund took from the grant: a package's whole credit, or the share of a
        // coupon's discount. (Refunds posted before the amount was recorded were package
        // refunds, which take everything.)
        const taken = toUnits(grantTakenUsd ?? grant?.amount ?? '0');
        if (grant && !grant.expired_at) {
          // The grant holds it again; if its date has passed, the expiry run posts it out.
          await tx.$executeRaw`
            UPDATE "credit_grants"
               SET "remaining_usd" = "remaining_usd" + ${fromUnits(taken)}::numeric,
                   "updated_at" = CURRENT_TIMESTAMP
             WHERE "id" = ${grantId}`;
        } else if (grant && taken > 0n) {
          // The grant was closed while the refund was under way (the expiry run skips such a
          // grant, so this is a grant closed by other means). Nothing would ever expire the
          // credit that just came back, and nothing may spend it: it expires here and now, in
          // the same transaction, so the wallet holds no credit without a live grant.
          const expired = await postInTransaction(tx, {
            kind: 'expiry',
            idempotencyKey: `refund-reversal-expiry:${refund.id}`,
            description: 'Credit expired',
            metadata: { grantId, refundId: refund.id },
            spendsGrants: true,
            legs: [
              { walletId: grant.wallet_id, amountUsd: fromUnits(-taken) },
              { walletId: SYSTEM_WALLETS.expired, amountUsd: fromUnits(taken) },
            ],
          });
          wallets = expired.wallets;
        }
      }
      await tx.refund.update({
        where: { id: refundId },
        data: { reversalTransactionId: posted.transactionId },
      });
      return wallets;
    });
    await this.wallets.mirror(wallets);
  }

  /**
   * Step 1 in its own transaction. A deadlock or serialization failure rolled everything back,
   * so the same step is simply run again, a few times with a short pause.
   */
  async #debitWithRetry(refundId: string, decidedById: string): Promise<WalletState[]> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db.$transaction((tx) => this.#debit(tx, refundId, decidedById));
      } catch (error) {
        if (!isRetryableTransactionError(error) || attempt >= DEBIT_ATTEMPTS) throw error;
        this.logger.warn({ refundId, attempt, err: error }, 'refund debit rolled back; retrying');
        await new Promise((resolve) => setTimeout(resolve, attempt * 50 + Math.random() * 100));
      }
    }
  }

  async #execute(refundId: string, by: { userId: string; payoutReference?: string | undefined }) {
    let wallets: WalletState[];
    try {
      wallets = await this.#debitWithRetry(refundId, by.userId);
    } catch (error) {
      const problem = ledgerProblem(error);
      // Only a refusal closes the request (so it is not tried forever). Anything else, a
      // database that kept deadlocking or went away, says nothing about the refund itself:
      // nothing was posted and the request stays pending, to be approved again.
      if (!(problem instanceof DiRouterError)) {
        this.logger.error({ refundId, err: error }, 'refund debit failed; left pending');
        throw isRetryableTransactionError(error)
          ? new DiRouterError('service_unavailable', {
              message: 'The refund could not be started right now; approve it again',
              cause: error,
            })
          : problem;
      }
      await this.db.refund.updateMany({
        where: { id: refundId, status: 'PENDING' },
        data: { status: 'FAILED', failureReason: problem.message, completedAt: new Date() },
      });
      throw problem;
    }
    await this.wallets.mirror(wallets);

    const refund = await this.db.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { payment: true },
    });
    if (refund.status !== 'PROCESSING') return this.get(refundId);
    if (refund.method === 'manual') {
      if (!by.payoutReference) return this.get(refundId);
      await this.#complete(refundId, by.payoutReference);
      await this.credits.referralChanged(refund.organizationId);
      return this.get(refundId);
    }
    const provider = this.payments.providerFor(refund.payment.provider);
    if (!provider?.refund || !refund.payment.providerTxId) {
      await this.#reverse(refundId, 'the payment provider is not configured for refunds');
      return this.get(refundId);
    }
    try {
      const answer = await provider.refund({
        refundId,
        providerTxId: refund.payment.providerTxId,
        amountMinor: refund.amountMinor,
      });
      if (answer.state === 'refunded') await this.#complete(refundId, answer.providerRefundId);
      else await this.#reverse(refundId, answer.reason);
      // Less real money paid: a referral reward earned on it shrinks with it (card 35.5).
      await this.credits.referralChanged(refund.organizationId);
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      // Unknown outcome: the credit stays out of the wallet until the provider answers.
      this.logger.warn({ refundId, err: error }, 'refund left processing: provider unreachable');
      await this.db.refund.update({
        where: { id: refundId },
        data: { failureReason: error.message },
      });
    }
    return this.get(refundId);
  }

  // ───────────── Reading ─────────────

  async get(id: string) {
    const row = await this.db.refund.findUnique({
      where: { id },
      include: { creditNote: { select: { number: true } } },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'Refund not found' });
    return refundView(row);
  }

  async list(organizationId: string, limit = 50) {
    const rows = await this.db.refund.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { creditNote: { select: { number: true } } },
    });
    return rows.map(refundView);
  }

  async listAll(status: string | undefined, limit: number) {
    const rows = await this.db.refund.findMany({
      where: status ? { status: status.toUpperCase() as RefundRow['status'] } : {},
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        creditNote: { select: { number: true } },
        payment: { select: { provider: true, organization: { select: { name: true } } } },
      },
    });
    return rows.map((r) => ({
      ...refundView(r),
      provider: r.payment.provider,
      organizationName: r.payment.organization.name,
    }));
  }

  /** Credit notes of one organization, or of every organization for the operator. */
  async creditNotes(organizationId: string | undefined, limit = 100) {
    const rows = await this.db.creditNote.findMany({
      where: organizationId ? { organizationId } : {},
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((n) => ({
      id: n.id,
      number: n.number,
      organizationId: n.organizationId,
      refundId: n.refundId,
      paymentId: n.paymentId,
      invoiceId: n.invoiceId,
      invoiceNumber: n.invoiceNumber,
      amountUsd: dec(n.amountUsd),
      currency: n.currency,
      amountMinor: n.amountMinor.toString(),
      reason: n.reason,
      seller: n.seller,
      buyer: n.buyer,
      ledgerTransactionId: n.ledgerTransactionId,
      issuedAt: n.createdAt.toISOString(),
    }));
  }
}
