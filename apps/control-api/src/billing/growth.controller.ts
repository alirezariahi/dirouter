import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import {
  ApiZodBody,
  ApiZodOk,
  ApiZodQuery,
  JsonListSchema,
  JsonObjectSchema,
  ZodPipe,
} from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { GrowthService } from './growth.service.js';
import { PlatformGuard } from './platform.guard.js';

const Usd = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,8})?$/);
const PositiveUsd = Usd.refine((v) => Number(v) > 0, 'must be positive');
const Code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{2,40}$/, 'letters, digits, dash and underscore');

export const CouponBody = z
  .object({
    code: Code,
    kind: z.enum(['percent', 'amount']),
    /** For `percent`: 0.01 to 100. */
    percent: z
      .string()
      .trim()
      .regex(/^\d{1,3}(\.\d{1,2})?$/)
      .refine((v) => Number(v) > 0 && Number(v) <= 100, 'between 0 and 100')
      .optional(),
    /** For `amount`: the fixed discount. */
    amountUsd: PositiveUsd.optional(),
    /** Cap of a percentage discount. */
    maxDiscountUsd: PositiveUsd.optional(),
    minTopupUsd: Usd.optional(),
    /** Uses over all customers; without it unlimited. */
    maxRedemptions: z.int().min(1).max(10_000_000).optional(),
    perOrganization: z.int().min(1).max(1_000).default(1),
    expiresAt: z.iso.datetime().optional(),
  })
  .refine((v) => (v.kind === 'percent' ? v.percent !== undefined : v.amountUsd !== undefined), {
    message: 'a percent coupon needs percent, an amount coupon needs amountUsd',
  });
const CouponPatch = z
  .object({
    active: z.boolean(),
    maxRedemptions: z.int().min(1).max(10_000_000).nullable(),
    expiresAt: z.iso.datetime().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'empty patch');
export const CouponCheckQuery = z.object({
  code: Code,
  amountUsd: z
    .string()
    .trim()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, 'a USD amount with at most 2 decimals'),
});
export const ReferralClaimBody = z.object({ code: z.string().trim().min(4).max(40) });

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/wallet')
@UseGuards(AccessGuard, OrgGuard)
export class WalletGrowthController {
  constructor(@Inject(GrowthService) private readonly growth: GrowthService) {}

  /** What a coupon takes off a top-up, before paying. Reads only; nothing is used up. */
  @Get('coupons/check')
  @RequirePermission('billing:read')
  @ApiZodQuery(CouponCheckQuery)
  @ApiZodOk(JsonObjectSchema)
  check(
    @Org() org: OrgContext,
    @Query(new ZodPipe(CouponCheckQuery)) query: z.infer<typeof CouponCheckQuery>,
  ) {
    return this.growth.checkCoupon(org.organizationId, query.code, query.amountUsd);
  }

  /** The organization's referral code and link, the terms and its rewards. */
  @Get('referral')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  referral(@Org() org: OrgContext) {
    return this.growth.referralSummary(org.organizationId);
  }

  /** Names the code that brought this organization in (once, before its first payment). */
  @Post('referral/claim')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodBody(ReferralClaimBody)
  @ApiZodOk(JsonObjectSchema)
  claim(
    @Org() org: OrgContext,
    @Body(new ZodPipe(ReferralClaimBody)) body: z.infer<typeof ReferralClaimBody>,
  ) {
    return this.growth.claimReferral(org, body.code);
  }
}

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/billing')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class GrowthAdminController {
  constructor(@Inject(GrowthService) private readonly growth: GrowthService) {}

  @Get('coupons')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonListSchema)
  coupons() {
    return this.growth.coupons();
  }

  @Post('coupons')
  @RequirePermission('billing:write')
  @ApiZodBody(CouponBody)
  @ApiZodOk(JsonObjectSchema)
  createCoupon(
    @Org() org: OrgContext,
    @Body(new ZodPipe(CouponBody)) body: z.infer<typeof CouponBody>,
  ) {
    return this.growth.createCoupon(org, body);
  }

  @Patch('coupons/:id')
  @RequirePermission('billing:write')
  @ApiZodBody(CouponPatch)
  @ApiZodOk(JsonObjectSchema)
  updateCoupon(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(CouponPatch)) body: z.infer<typeof CouponPatch>,
  ) {
    return this.growth.updateCoupon(org, id, body);
  }

  @Get('referrals')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonListSchema)
  referrals() {
    return this.growth.referrals();
  }

  /** Brings every referral reward up to date now. */
  @Post('referrals/settle')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodOk(JsonObjectSchema)
  settle() {
    return this.growth.settleReferrals();
  }
}
