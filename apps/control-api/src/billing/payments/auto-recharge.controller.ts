import { Body, Controller, Delete, Get, Inject, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, JsonObjectSchema, ZodPipe } from '../../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../../rbac/org.guard.js';
import { AutoRechargeService } from './auto-recharge.service.js';
import { PAYMENT_PROVIDERS } from './providers.js';

const Usd = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,2})?$/, 'a USD amount with at most 2 decimals');

export const AutoRechargeBody = z.object({
  enabled: z.boolean(),
  /** Recharge when the balance is at or below this. */
  thresholdUsd: Usd,
  /** Credit bought by each recharge; within the operator's top-up limits. */
  amountUsd: Usd,
  provider: z.enum(PAYMENT_PROVIDERS),
  /** Attempts allowed in any 24 hours. */
  maxPerDay: z.int().min(1).max(10).default(3),
  /** Low-balance alert threshold; null switches the alert off, omitted leaves it as it is. */
  lowBalanceAlertUsd: Usd.nullable().optional(),
});

/** The customer's auto-recharge settings and low-balance alert (card 35.1). */
@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/wallet')
@UseGuards(AccessGuard, OrgGuard)
export class AutoRechargeController {
  constructor(@Inject(AutoRechargeService) private readonly autoRecharge: AutoRechargeService) {}

  @Get('auto-recharge')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  get(@Org() org: OrgContext) {
    return this.autoRecharge.get(org.organizationId);
  }

  @Put('auto-recharge')
  @RequirePermission('billing:write')
  @ApiZodBody(AutoRechargeBody)
  @ApiZodOk(JsonObjectSchema)
  put(
    @Org() org: OrgContext,
    @Body(new ZodPipe(AutoRechargeBody)) body: z.infer<typeof AutoRechargeBody>,
  ) {
    return this.autoRecharge.put(org, body);
  }

  @Delete('stored-methods/:provider')
  @RequirePermission('billing:write')
  @ApiZodOk(JsonObjectSchema)
  removeStoredMethod(@Org() org: OrgContext, @Param('provider') provider: string) {
    return this.autoRecharge.removeStoredMethod(org, provider);
  }
}
