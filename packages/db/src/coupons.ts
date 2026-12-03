/**
 * Discount coupons for wallet top-ups (card 35.5).
 *
 * A coupon lowers what the customer pays for a top-up: of a top-up of 20 with a 25% coupon the
 * customer pays 15 and `promo` pays 5. The 5 is credited as a grant (`source: coupon`), so it is
 * spent before the paid credit and can never be refunded as money.
 *
 * A refund of such a top-up takes the same share of the discount back out of the grant and
 * returns it to `promo` (`couponRevokeUnits`); the use of the coupon stays counted.
 *
 * A use is counted when the payment succeeds, in the payment's own transaction, under a row lock
 * on the coupon: concurrent payments cannot take more uses than the coupon has. A payment that
 * arrives after the last use was taken is credited with what was paid, without the discount.
 */
import type { PrismaClient } from '../generated/client/index.js';
import { fromUnits, toUnits, type Tx } from './ledger.js';

/** What must be left to pay after a discount: providers refuse smaller charges. */
export const MIN_PAYABLE_USD = '0.50000000';

export type CouponErrorCode = 'invalid' | 'below_minimum' | 'already_used';

export class CouponError extends Error {
  constructor(
    readonly code: CouponErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CouponError';
  }
}

export interface CouponTerms {
  kind: string;
  /** Percent with at most 2 decimals, for `percent` coupons. */
  percent: string | null;
  amountUsd: string | null;
  maxDiscountUsd: string | null;
}

/**
 * The discount of a coupon on a top-up, in units: the percentage of it (capped) or the fixed
 * amount, rounded down, and never so much that less than `MIN_PAYABLE_USD` is left to pay.
 */
export function couponDiscount(coupon: CouponTerms, topupUsd: string): bigint {
  const topup = toUnits(topupUsd);
  let discount =
    coupon.kind === 'percent'
      ? (topup * (toUnits(coupon.percent ?? '0') / 1_000_000n)) / 10_000n
      : toUnits(coupon.amountUsd ?? '0');
  if (coupon.maxDiscountUsd !== null && discount > toUnits(coupon.maxDiscountUsd))
    discount = toUnits(coupon.maxDiscountUsd);
  const most = topup - toUnits(MIN_PAYABLE_USD);
  if (discount > most) discount = most;
  return discount > 0n ? discount : 0n;
}

export interface CouponRefundInput {
  /** What was paid for the top-up, and the discount the coupon added to it as a grant. */
  paidUsd: string;
  discountUsd: string;
  /** What the coupon's grant still holds. */
  grantRemainingUsd: string;
  /** What of the payment has not been refunded yet. */
  leftUsd: string;
}

/**
 * The most of a coupon top-up that can still be refunded. A refund takes the same share of the
 * discount back as of the payment, out of the coupon's grant; a part of the discount that was
 * already spent cannot be taken back, so the matching share of the payment cannot be refunded.
 * With nothing spent this is everything that is left of the payment.
 */
export function couponRefundableUnits(input: CouponRefundInput): bigint {
  const paid = toUnits(input.paidUsd);
  const discount = toUnits(input.discountUsd);
  const left = toUnits(input.leftUsd);
  if (discount <= 0n || paid <= 0n) return left;
  const covered = (toUnits(input.grantRemainingUsd) * paid) / discount;
  return covered < left ? covered : left;
}

/**
 * The part of the coupon's grant a refund of `refundUsd` takes back: the same share of the
 * discount, rounded down, and whatever the grant still holds when the refund completes the
 * payment (so no fraction of the discount is left behind). Null when the grant no longer holds
 * that much, i.e. when the refund is more than `couponRefundableUnits`.
 */
export function couponRevokeUnits(input: CouponRefundInput & { refundUsd: string }): bigint | null {
  const paid = toUnits(input.paidUsd);
  const discount = toUnits(input.discountUsd);
  const remaining = toUnits(input.grantRemainingUsd);
  const refund = toUnits(input.refundUsd);
  if (discount <= 0n || paid <= 0n) return 0n;
  const share = (discount * refund) / paid;
  if (share > remaining) return null;
  return refund >= toUnits(input.leftUsd) ? remaining : share;
}

export interface CouponQuote {
  couponId: string;
  code: string;
  /** The credit the customer receives in total. */
  topupUsd: string;
  discountUsd: string;
  payUsd: string;
}

export const normalizeCouponCode = (code: string) => code.trim().toUpperCase();

/**
 * What a coupon is worth for this organization and top-up right now. Unknown, switched-off,
 * expired and used-up coupons all get the same answer, so codes cannot be probed.
 */
export async function quoteCoupon(
  db: PrismaClient | Tx,
  input: { code: string; organizationId: string; topupUsd: string; now?: Date },
): Promise<CouponQuote> {
  const now = input.now ?? new Date();
  const coupon = await db.coupon.findUnique({ where: { code: normalizeCouponCode(input.code) } });
  if (
    !coupon?.active ||
    (coupon.expiresAt !== null && coupon.expiresAt.getTime() <= now.getTime()) ||
    (coupon.maxRedemptions !== null && coupon.redemptions >= coupon.maxRedemptions)
  )
    throw new CouponError('invalid', 'This coupon is not valid');
  const used = await db.couponRedemption.count({
    where: { couponId: coupon.id, organizationId: input.organizationId },
  });
  if (used >= coupon.perOrganization)
    throw new CouponError('already_used', 'This coupon has already been used here');
  const topup = toUnits(input.topupUsd);
  if (topup < toUnits(coupon.minTopupUsd.toFixed(8)))
    throw new CouponError(
      'below_minimum',
      `This coupon applies to top-ups of USD ${coupon.minTopupUsd.toFixed(2)} or more`,
    );
  const discount = couponDiscount(
    {
      kind: coupon.kind,
      percent: coupon.percent?.toFixed(2) ?? null,
      amountUsd: coupon.amountUsd?.toFixed(8) ?? null,
      maxDiscountUsd: coupon.maxDiscountUsd?.toFixed(8) ?? null,
    },
    input.topupUsd,
  );
  if (discount <= 0n)
    throw new CouponError('below_minimum', 'The top-up is too small for this coupon');
  return {
    couponId: coupon.id,
    code: coupon.code,
    topupUsd: fromUnits(topup),
    discountUsd: fromUnits(discount),
    payUsd: fromUnits(topup - discount),
  };
}

/**
 * Takes one use of the coupon for a paid payment. False when the coupon has no use left for this
 * organization any more (the caller then credits only what was paid). Inside the payment's
 * transaction; the coupon row lock serializes concurrent payments.
 */
export async function redeemCouponInTransaction(
  tx: Tx,
  input: { couponId: string; organizationId: string; paymentId: string; discountUsd: string },
): Promise<boolean> {
  const [coupon] = await tx.$queryRaw<
    { redemptions: number; max_redemptions: number | null; per_organization: number }[]
  >`
    SELECT "redemptions", "max_redemptions", "per_organization"
      FROM "coupons" WHERE "id" = ${input.couponId} FOR UPDATE`;
  if (!coupon) return false;
  if (coupon.max_redemptions !== null && coupon.redemptions >= coupon.max_redemptions) return false;
  const used = await tx.couponRedemption.count({
    where: { couponId: input.couponId, organizationId: input.organizationId },
  });
  if (used >= coupon.per_organization) return false;
  const inserted = await tx.$executeRaw`
    INSERT INTO "coupon_redemptions" ("id", "coupon_id", "organization_id", "payment_id", "discount_usd")
    VALUES (${`cpr_${input.paymentId}`}, ${input.couponId}, ${input.organizationId},
            ${input.paymentId}, ${input.discountUsd}::numeric)
    ON CONFLICT ("payment_id") DO NOTHING`;
  if (inserted === 0) return false;
  await tx.$executeRaw`
    UPDATE "coupons" SET "redemptions" = "redemptions" + 1, "updated_at" = CURRENT_TIMESTAMP
     WHERE "id" = ${input.couponId}`;
  return true;
}
