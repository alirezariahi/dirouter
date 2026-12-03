/**
 * Credit that expires and time-limited packages (card 35.2).
 *
 * A grant is credit inside the customer's wallet with conditions: an expiry date, a list of models
 * it pays for, or both. The ledger and the charge order live in `@dirouter/db` (grants.ts); this
 * service is the API around them:
 *
 * - packages the operator sells (price, bonus percent, validity, allowed models), bought through
 *   the ordinary payment flow: the payment's success posts the price from `funding` and the bonus
 *   from `promo` as one grant;
 * - gift credit an operator gives a customer by hand, with an expiry date;
 * - the customer's view of its grants, and the expiry run (the worker does it every minute; the
 *   operator can ask for it at once).
 */
import {
  CouponError,
  daysFrom,
  expireGrants,
  fromUnits,
  grantCreditInTransaction,
  type GrantResult,
  type LedgerLeg,
  postInTransaction,
  quoteCoupon,
  redeemCouponInTransaction,
  settleReferralOf,
  SYSTEM_WALLETS,
  toUnits,
  type Tx,
} from '@dirouter/db';
import { DiRouterError, type Logger, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import { LOGGER } from '../infra/tokens.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { ledgerProblem, WalletsService } from './wallets.service.js';

const dec = (d: { toFixed(n: number): string }) => d.toFixed(8);

/** `amount × percent / 100`, rounded down to the ledger's 8 decimals. */
export function percentOf(amountUsd: string, percent: string): string {
  // The percentage has at most 2 decimals: scale it to an integer of hundredths.
  const hundredths = toUnits(percent) / 1_000_000n;
  return fromUnits((toUnits(amountUsd) * hundredths) / 10_000n);
}

export interface PackageInput {
  name: string;
  priceUsd: string;
  bonusPercent: string;
  validityDays: number;
  allowedModels: string[];
  active?: boolean | undefined;
}

interface PaidPayment {
  id: string;
  organizationId: string;
  provider: string;
  amountUsd: { toFixed(n: number): string };
  currency: string;
  amountMinor: bigint;
  packageId: string | null;
  couponId: string | null;
  discountUsd: { toFixed(n: number): string };
  exchangeRate: { toFixed(n: number): string };
  rateSource: string | null;
  rateFetchedAt: Date | null;
  rateStale: boolean;
}

@Injectable()
export class CreditsService {
  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  /** What a coupon takes off a top-up for this organization (card 35.5); 422 when it does not apply. */
  async couponQuote(organizationId: string, code: string, topupUsd: string) {
    try {
      return await quoteCoupon(this.db, { code, organizationId, topupUsd });
    } catch (error) {
      if (error instanceof CouponError)
        throw new DiRouterError(error.code === 'already_used' ? 'conflict' : 'validation_failed', {
          message: error.message,
        });
      throw error;
    }
  }

  /**
   * The organization's real payments changed (a top-up was credited or refunded): brings the
   * reward of the referral that brought it in up to date (card 35.5). Never fails the caller;
   * the worker's periodic run settles whatever this one could not.
   */
  async referralChanged(organizationId: string): Promise<void> {
    try {
      const result = await settleReferralOf(this.db, organizationId);
      if (result) await this.wallets.mirror(result.wallets);
    } catch (error) {
      this.logger.warn({ err: error, organizationId }, 'referral reward not settled');
    }
  }

  #audit(
    db: AuditClient,
    ctx: OrgContext,
    action: string,
    targetType: string,
    targetId: string,
    diff = {},
  ) {
    return recordAudit(db, ctx, { action, targetType, targetId, diff });
  }

  /** Model ids must exist: a typo would sell credit that nothing can spend. */
  async #models(ids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const found = await this.db.model.findMany({
      where: { id: { in: unique }, deletedAt: null },
      select: { id: true },
    });
    const known = new Set(found.map((m) => m.id));
    const missing = unique.filter((id) => !known.has(id));
    if (missing.length > 0)
      throw new DiRouterError('validation_failed', {
        message: `unknown model: ${missing.join(', ')}`,
      });
    return unique;
  }

  /** Model ids to slugs, for people: an id that no longer exists stays as it is. */
  async #slugs(ids: readonly string[]): Promise<(id: string) => string> {
    const unique = [...new Set(ids)];
    const rows =
      unique.length > 0
        ? await this.db.model.findMany({
            where: { id: { in: unique } },
            select: { id: true, slug: true },
          })
        : [];
    const byId = new Map(rows.map((m) => [m.id, m.slug]));
    return (id) => byId.get(id) ?? id;
  }

  // ───────────── Packages ─────────────

  #packageView(p: {
    id: string;
    name: string;
    priceUsd: { toFixed(n: number): string };
    bonusPercent: { toFixed(n: number): string };
    validityDays: number;
    allowedModels: string[];
    active: boolean;
  }) {
    const priceUsd = dec(p.priceUsd);
    const bonusPercent = p.bonusPercent.toFixed(2);
    const bonusUsd = percentOf(priceUsd, bonusPercent);
    return {
      id: p.id,
      name: p.name,
      priceUsd,
      bonusPercent,
      bonusUsd,
      /** What the customer receives: the price plus the bonus. */
      creditUsd: fromUnits(toUnits(priceUsd) + toUnits(bonusUsd)),
      validityDays: p.validityDays,
      allowedModels: p.allowedModels,
      active: p.active,
    };
  }

  async packages(onlyActive = false) {
    const rows = await this.db.creditPackage.findMany({
      where: onlyActive ? { active: true } : {},
      orderBy: [{ priceUsd: 'asc' }, { name: 'asc' }],
    });
    const slug = await this.#slugs(rows.flatMap((p) => p.allowedModels));
    return rows.map((p) => ({
      ...this.#packageView(p),
      allowedModelSlugs: p.allowedModels.map(slug),
    }));
  }

  /** A package a customer can buy right now. */
  async packageForSale(id: string) {
    const row = await this.db.creditPackage.findFirst({ where: { id, active: true } });
    if (!row) throw new DiRouterError('not_found', { message: 'Package not found' });
    return this.#packageView(row);
  }

  async #unique<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw new DiRouterError('conflict', { message: 'The name is already in use' });
      throw error;
    }
  }

  async createPackage(ctx: OrgContext, input: PackageInput) {
    const id = prefixedId('pkg');
    const allowedModels = await this.#models(input.allowedModels);
    const row = await this.db.$transaction(async (tx) => {
      const created = await this.#unique(() =>
        tx.creditPackage.create({
          data: {
            id,
            name: input.name,
            priceUsd: input.priceUsd,
            bonusPercent: input.bonusPercent,
            validityDays: input.validityDays,
            allowedModels,
            active: input.active ?? true,
          },
        }),
      );
      await this.#audit(tx, ctx, 'billing.package_created', 'credit_package', id, input);
      return created;
    });
    return this.#packageView(row);
  }

  /** Changes apply to purchases completed from now on; grants already given keep their terms. */
  async updatePackage(ctx: OrgContext, id: string, input: Partial<PackageInput>) {
    const found = await this.db.creditPackage.findUnique({ where: { id } });
    if (!found) throw new DiRouterError('not_found', { message: 'Package not found' });
    const allowedModels =
      input.allowedModels !== undefined ? await this.#models(input.allowedModels) : undefined;
    const row = await this.db.$transaction(async (tx) => {
      const updated = await this.#unique(() =>
        tx.creditPackage.update({
          where: { id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.priceUsd !== undefined ? { priceUsd: input.priceUsd } : {}),
            ...(input.bonusPercent !== undefined ? { bonusPercent: input.bonusPercent } : {}),
            ...(input.validityDays !== undefined ? { validityDays: input.validityDays } : {}),
            ...(allowedModels !== undefined ? { allowedModels } : {}),
            ...(input.active !== undefined ? { active: input.active } : {}),
          },
        }),
      );
      await this.#audit(tx, ctx, 'billing.package_updated', 'credit_package', id, input);
      return updated;
    });
    return this.#packageView(row);
  }

  // ───────────── Grants ─────────────

  /** The organization's grants, the ones that still hold credit first, soonest expiry first. */
  async grants(organizationId: string, includeSpent = false) {
    const wallet = await this.db.wallet.findUnique({
      where: { organizationId },
      select: { id: true },
    });
    if (!wallet) return [];
    const rows = await this.db.creditGrant.findMany({
      where: { walletId: wallet.id, ...(includeSpent ? {} : { remainingUsd: { gt: 0 } }) },
      orderBy: [{ expiresAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: 200,
    });
    const now = Date.now();
    const slug = await this.#slugs(rows.flatMap((g) => g.allowedModels));
    return rows.map((g) => ({
      id: g.id,
      source: g.source,
      amountUsd: dec(g.amountUsd),
      remainingUsd: dec(g.remainingUsd),
      allowedModels: g.allowedModels,
      allowedModelSlugs: g.allowedModels.map(slug),
      expiresAt: g.expiresAt?.toISOString() ?? null,
      /** Past its date: it no longer pays for anything, whether or not the books are settled yet. */
      expired: g.expiresAt !== null && g.expiresAt.getTime() <= now,
      createdAt: g.createdAt.toISOString(),
    }));
  }

  /** Operator: gift credit for one customer, with an expiry date and optionally a model list. */
  async grantManually(
    ctx: OrgContext,
    organizationId: string,
    input: {
      amountUsd: string;
      reason: string;
      idempotencyKey: string;
      expiresAt?: string | undefined;
      validDays?: number | undefined;
      allowedModels?: string[] | undefined;
    },
  ) {
    const org = await this.db.organization.findFirst({
      where: { id: organizationId, deletedAt: null, isPlatform: false },
      select: { id: true },
    });
    if (!org) throw new DiRouterError('not_found', { message: 'Organization not found' });
    if (toUnits(input.amountUsd) <= 0n)
      throw new DiRouterError('validation_failed', { message: 'amount must be positive' });
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt)
      : input.validDays
        ? daysFrom(new Date(), input.validDays)
        : null;
    if (expiresAt && expiresAt.getTime() <= Date.now())
      throw new DiRouterError('validation_failed', { message: 'expiresAt is in the past' });
    const allowedModels = await this.#models(input.allowedModels ?? []);
    const wallet = await this.wallets.ensure(org.id);
    let result: GrantResult;
    try {
      result = await this.db.$transaction(async (tx) => {
        const granted = await grantCreditInTransaction(tx, {
          walletId: wallet.id,
          source: 'manual',
          allowedModels,
          expiresAt,
          kind: 'gift',
          idempotencyKey: `grant:${org.id}:${input.idempotencyKey}`,
          description: input.reason,
          createdById: ctx.userId,
          metadata: { organizationId: org.id },
          funding: [
            { walletId: SYSTEM_WALLETS.promo, amountUsd: fromUnits(-toUnits(input.amountUsd)) },
          ],
        });
        if (granted.created)
          await this.#audit(tx, ctx, 'billing.credit_granted', 'organization', org.id, {
            ...input,
            grantId: granted.grantId,
            transactionId: granted.transactionId,
          });
        return granted;
      });
    } catch (error) {
      throw ledgerProblem(error);
    }
    await this.wallets.mirror(result.wallets);
    return {
      grantId: result.grantId,
      transactionId: result.transactionId,
      created: result.created,
    };
  }

  /** Posts every expired grant out of its wallet now and mirrors the balances. */
  async expireNow(now = new Date()) {
    const result = await expireGrants(this.db, now);
    await this.wallets.mirror(result.wallets);
    return { expired: result.expired, expiredUsd: result.expiredUsd };
  }

  // ───────────── Payments ─────────────

  /**
   * Credits a paid payment inside the caller's transaction (called once per payment: the caller
   * holds the payment's row lock and the posting is idempotent by `payment:<id>`).
   *
   * A plain top-up credits the wallet from `funding`. A package purchase credits the price from
   * `funding` and the bonus from `promo` as one grant with the package's validity and model list,
   * as they are when the money arrives. A top-up with a coupon (card 35.5) credits what was
   * paid as plain balance and the discount from `promo` as a grant, when the coupon still has a
   * use left for this organization; otherwise only what was paid.
   */
  async creditPayment(tx: Tx, payment: PaidPayment, walletId: string, providerTxId: string) {
    const amount = payment.amountUsd.toFixed(8);
    const base = {
      kind: 'topup' as const,
      idempotencyKey: `payment:${payment.id}`,
      description: `${payment.provider} payment ${providerTxId}`,
      metadata: {
        paymentId: payment.id,
        provider: payment.provider,
        providerTxId,
        currency: payment.currency,
        amountMinor: payment.amountMinor.toString(),
        // The rate of the moment the top-up was made (card 35.3), for statements and invoices.
        exchangeRate: payment.exchangeRate.toFixed(8),
        rateSource: payment.rateSource,
        ...(payment.rateFetchedAt ? { rateFetchedAt: payment.rateFetchedAt.toISOString() } : {}),
        ...(payment.rateStale ? { rateStale: true } : {}),
      },
    };
    const funding: LedgerLeg[] = [{ walletId: SYSTEM_WALLETS.funding, amountUsd: `-${amount}` }];
    const pkg = payment.packageId
      ? await tx.creditPackage.findUnique({ where: { id: payment.packageId } })
      : null;
    const discount = payment.discountUsd.toFixed(8);
    if (
      !pkg &&
      payment.couponId &&
      toUnits(discount) > 0n &&
      (await redeemCouponInTransaction(tx, {
        couponId: payment.couponId,
        organizationId: payment.organizationId,
        paymentId: payment.id,
        discountUsd: discount,
      }))
    )
      return grantCreditInTransaction(tx, {
        ...base,
        walletId,
        source: 'coupon',
        sourceRef: payment.id,
        plainUsd: amount,
        funding: [...funding, { walletId: SYSTEM_WALLETS.promo, amountUsd: `-${discount}` }],
        metadata: { ...base.metadata, couponId: payment.couponId, discountUsd: discount },
      });
    if (!pkg)
      return postInTransaction(tx, {
        ...base,
        legs: [{ walletId, amountUsd: amount }, ...funding],
      });
    const bonus = percentOf(amount, pkg.bonusPercent.toFixed(2));
    if (toUnits(bonus) > 0n)
      funding.push({ walletId: SYSTEM_WALLETS.promo, amountUsd: `-${bonus}` });
    return grantCreditInTransaction(tx, {
      ...base,
      walletId,
      source: 'package',
      sourceRef: payment.id,
      allowedModels: pkg.allowedModels,
      expiresAt: daysFrom(new Date(), pkg.validityDays),
      funding,
      description: `Package ${pkg.name} (${base.description})`,
      metadata: { ...base.metadata, packageId: pkg.id, packageName: pkg.name, bonusUsd: bonus },
    });
  }
}
