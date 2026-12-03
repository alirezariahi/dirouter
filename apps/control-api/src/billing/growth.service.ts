/**
 * Coupons and referrals (card 35.5): the API around `@dirouter/db`'s coupons.ts and referrals.ts.
 *
 * - Coupons: the operator defines a code (a percentage or a fixed amount off a top-up, with a
 *   cap on uses, a limit per organization, a minimum top-up and an expiry date). A customer
 *   gives the code when starting a payment; the use is counted when the payment succeeds.
 * - Referrals: every customer organization has a code and a sign-up link. A new organization
 *   claims the code that brought it in, once, before its first payment. The reward follows the
 *   referred organization's real payments (see referrals.ts) and is settled right after each
 *   payment and refund, and by the worker every few minutes.
 *
 * Self-referral is refused when the code is claimed (the same organization, or a person who is
 * a member of both), and found again at every settlement.
 */
import { randomInt } from 'node:crypto';

import {
  fromUnits,
  normalizeCouponCode,
  referralTerms,
  settleAllReferrals,
  shareMember,
  toUnits,
} from '@dirouter/db';
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { CreditsService } from './credits.service.js';
import { WalletsService } from './wallets.service.js';

const dec = (d: { toFixed(n: number): string }) => d.toFixed(8);
/** Crockford-style alphabet without I, L, O and U, like gift codes. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const referralCode = () =>
  Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
/** One answer for every code that cannot be claimed, so codes and members cannot be probed. */
const CANNOT_CLAIM = 'This referral code cannot be used for this account';

export interface CouponInput {
  code: string;
  kind: 'percent' | 'amount';
  percent?: string | undefined;
  amountUsd?: string | undefined;
  maxDiscountUsd?: string | undefined;
  minTopupUsd?: string | undefined;
  maxRedemptions?: number | undefined;
  perOrganization?: number | undefined;
  expiresAt?: string | undefined;
}

type Db = PrismaService['client'];
type CouponRow = NonNullable<Awaited<ReturnType<Db['coupon']['findUnique']>>>;

@Injectable()
export class GrowthService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
    @Inject(CreditsService) private readonly credits: CreditsService,
  ) {}

  get db() {
    return this.prisma.client;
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

  // ───────────── Coupons ─────────────

  #couponView(c: CouponRow) {
    const now = Date.now();
    return {
      id: c.id,
      code: c.code,
      kind: c.kind,
      percent: c.percent?.toFixed(2) ?? null,
      amountUsd: c.amountUsd ? dec(c.amountUsd) : null,
      maxDiscountUsd: c.maxDiscountUsd ? dec(c.maxDiscountUsd) : null,
      minTopupUsd: dec(c.minTopupUsd),
      maxRedemptions: c.maxRedemptions,
      perOrganization: c.perOrganization,
      redemptions: c.redemptions,
      expiresAt: c.expiresAt?.toISOString() ?? null,
      active: c.active,
      /** Can still be used by someone right now. */
      usable:
        c.active &&
        (c.expiresAt === null || c.expiresAt.getTime() > now) &&
        (c.maxRedemptions === null || c.redemptions < c.maxRedemptions),
      createdAt: c.createdAt.toISOString(),
    };
  }

  async coupons() {
    const rows = await this.db.coupon.findMany({ orderBy: { createdAt: 'desc' } });
    return rows.map((c) => this.#couponView(c));
  }

  async createCoupon(ctx: OrgContext, input: CouponInput) {
    const id = prefixedId('cpn');
    const percent = input.kind === 'percent';
    try {
      const row = await this.db.$transaction(async (tx) => {
        const created = await tx.coupon.create({
          data: {
            id,
            code: normalizeCouponCode(input.code),
            kind: input.kind,
            percent: percent ? (input.percent ?? null) : null,
            amountUsd: percent ? null : (input.amountUsd ?? null),
            maxDiscountUsd: percent ? (input.maxDiscountUsd ?? null) : null,
            minTopupUsd: input.minTopupUsd ?? '0',
            maxRedemptions: input.maxRedemptions ?? null,
            perOrganization: input.perOrganization ?? 1,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            createdById: ctx.userId,
          },
        });
        await this.#audit(tx, ctx, 'billing.coupon_created', 'coupon', id, input);
        return created;
      });
      return this.#couponView(row);
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw new DiRouterError('conflict', { message: 'This coupon code already exists' });
      throw error;
    }
  }

  /** Switch a coupon off or on, or change its limits; its discount itself never changes. */
  async updateCoupon(
    ctx: OrgContext,
    id: string,
    input: {
      active?: boolean | undefined;
      maxRedemptions?: number | null | undefined;
      expiresAt?: string | null | undefined;
    },
  ) {
    const found = await this.db.coupon.findUnique({ where: { id } });
    if (!found) throw new DiRouterError('not_found', { message: 'Coupon not found' });
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.coupon.update({
        where: { id },
        data: {
          ...(input.active !== undefined ? { active: input.active } : {}),
          ...(input.maxRedemptions !== undefined ? { maxRedemptions: input.maxRedemptions } : {}),
          ...(input.expiresAt !== undefined
            ? { expiresAt: input.expiresAt ? new Date(input.expiresAt) : null }
            : {}),
        },
      });
      await this.#audit(tx, ctx, 'billing.coupon_updated', 'coupon', id, input);
      return updated;
    });
    return this.#couponView(row);
  }

  /** What the coupon would take off a top-up of `amountUsd` for this organization. */
  async checkCoupon(organizationId: string, code: string, amountUsd: string) {
    const quote = await this.credits.couponQuote(organizationId, code, amountUsd);
    return {
      code: quote.code,
      topupUsd: quote.topupUsd,
      discountUsd: quote.discountUsd,
      payUsd: quote.payUsd,
    };
  }

  // ───────────── Referrals ─────────────

  async #customer(organizationId: string) {
    const org = await this.db.organization.findFirst({
      where: { id: organizationId, deletedAt: null, isPlatform: false },
      select: { id: true },
    });
    if (!org)
      throw new DiRouterError('validation_failed', {
        message: 'the platform organization takes no part in referrals',
      });
    return org;
  }

  async #code(organizationId: string): Promise<string> {
    const existing = await this.db.referralCode.findUnique({ where: { organizationId } });
    if (existing) return existing.code;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const created = await this.db.referralCode.create({
          data: { organizationId, code: referralCode() },
        });
        return created.code;
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002') throw error;
        // The organization's code was created concurrently, or the random code is taken.
        const again = await this.db.referralCode.findUnique({ where: { organizationId } });
        if (again) return again.code;
      }
    }
    throw new DiRouterError('service_unavailable', { message: 'Could not create a referral code' });
  }

  /** The organization's code and link, the terms, and what its referrals have earned it. */
  async referralSummary(organizationId: string) {
    await this.#customer(organizationId);
    const terms = await referralTerms(this.db);
    const [referrals, referredBy] = await Promise.all([
      this.db.referral.findMany({
        where: { referrerOrganizationId: organizationId },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.db.referral.findUnique({
        where: { referredOrganizationId: organizationId },
        select: { id: true },
      }),
    ]);
    const code = terms.enabled ? await this.#code(organizationId) : null;
    const total = referrals.reduce((sum, r) => sum + toUnits(dec(r.rewardedUsd)), 0n);
    return {
      enabled: terms.enabled,
      code,
      link: code ? `${this.env.PUBLIC_PORTAL_URL}/signup?ref=${code}` : null,
      terms: {
        basis: terms.basis,
        rewardPercent: terms.rewardPercent,
        minTopupUsd: terms.minTopupUsd,
        maxRewardUsd: terms.maxRewardUsd,
        rewardValidDays: terms.rewardValidDays,
      },
      /** Who was referred stays private: only when, the state and the reward are shown. */
      referrals: referrals.map((r) => ({
        id: r.id,
        status: r.status,
        rewardedUsd: dec(r.rewardedUsd),
        createdAt: r.createdAt.toISOString(),
      })),
      totalRewardedUsd: fromUnits(total),
      /** This organization itself came through someone's code. */
      referred: referredBy !== null,
    };
  }

  /**
   * A new organization names the code that brought it in. Once, before its first payment, and
   * never its own code or the code of an organization it shares a member with.
   */
  async claimReferral(ctx: OrgContext, input: string) {
    const org = await this.#customer(ctx.organizationId);
    const terms = await referralTerms(this.db);
    if (!terms.enabled)
      throw new DiRouterError('validation_failed', { message: 'Referrals are switched off' });
    const refuse = async (reason: string): Promise<never> => {
      // Nothing changes on a refusal: the audit row is the only write.
      await this.#audit(this.db, ctx, 'billing.referral_refused', 'organization', org.id, {
        reason,
      });
      throw new DiRouterError('validation_failed', { message: CANNOT_CLAIM });
    };
    const owner = await this.db.referralCode.findUnique({
      where: { code: input.trim().toUpperCase() },
    });
    if (!owner) return refuse('unknown code');
    if (owner.organizationId === org.id) return refuse('own code');
    if (await shareMember(this.db, owner.organizationId, org.id)) return refuse('shared member');
    const paid = await this.db.payment.count({
      where: { organizationId: org.id, status: 'SUCCEEDED' },
    });
    if (paid > 0) return refuse('already a paying customer');
    try {
      await this.db.$transaction(async (tx) => {
        const referral = await tx.referral.create({
          data: {
            id: prefixedId('ref'),
            referrerOrganizationId: owner.organizationId,
            referredOrganizationId: org.id,
            code: owner.code,
          },
        });
        await this.#audit(tx, ctx, 'billing.referral_claimed', 'referral', referral.id, {
          referrerOrganizationId: owner.organizationId,
        });
      });
      return { claimed: true };
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw new DiRouterError('conflict', {
          message: 'A referral code was already used for this account',
        });
      throw error;
    }
  }

  /** Operator: every referral with both organizations and what it has earned. */
  async referrals() {
    const rows = await this.db.referral.findMany({ orderBy: { createdAt: 'desc' }, take: 500 });
    const ids = [
      ...new Set(rows.flatMap((r) => [r.referrerOrganizationId, r.referredOrganizationId])),
    ];
    const orgs = await this.db.organization.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    const name = new Map(orgs.map((o) => [o.id, o.name]));
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      referrerOrganizationId: r.referrerOrganizationId,
      referrerName: name.get(r.referrerOrganizationId) ?? r.referrerOrganizationId,
      referredOrganizationId: r.referredOrganizationId,
      referredName: name.get(r.referredOrganizationId) ?? r.referredOrganizationId,
      status: r.status,
      blockedReason: r.blockedReason,
      rewardBaseUsd: dec(r.rewardBaseUsd),
      rewardedUsd: dec(r.rewardedUsd),
      /** Reward a refund called back after it was spent; later rewards cover it first. */
      rewardDebtUsd: dec(r.rewardDebtUsd),
      /** Lifetime totals: everything ever granted and everything really taken back. */
      grantedTotalUsd: dec(r.grantedTotalUsd),
      takenBackTotalUsd: dec(r.takenBackTotalUsd),
      qualifiedAt: r.qualifiedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Settles every referral now instead of waiting for the worker's next run. */
  async settleReferrals() {
    const result = await settleAllReferrals(this.db);
    await this.wallets.mirror(result.wallets);
    return {
      referrals: result.referrals,
      grantedUsd: result.grantedUsd,
      takenBackUsd: result.takenBackUsd,
    };
  }
}
