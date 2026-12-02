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
import { CreditsService } from './credits.service.js';
import { PlatformGuard } from './platform.guard.js';

const Usd = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,8})?$/)
  .refine((v) => Number(v) > 0, 'must be positive');
const ModelIds = z.array(z.string().trim().min(1).max(100)).max(200);

export const PackageBody = z.object({
  name: z.string().trim().min(1).max(100),
  priceUsd: Usd,
  /** Extra credit on top of the price, in percent of it. */
  bonusPercent: z
    .string()
    .trim()
    .regex(/^\d{1,4}(\.\d{1,2})?$/, 'a percentage with at most 2 decimals')
    .default('0'),
  validityDays: z.int().min(1).max(3_650),
  /** Model ids the credit pays for; empty means every model. */
  allowedModels: ModelIds.default([]),
  active: z.boolean().optional(),
});
const PackagePatch = PackageBody.partial().refine((v) => Object.keys(v).length > 0, 'empty patch');

export const GrantBody = z
  .object({
    amountUsd: Usd,
    reason: z.string().trim().min(3).max(500),
    /** Client-chosen; posting the same key twice changes nothing the second time. */
    idempotencyKey: z.string().trim().min(8).max(100),
    expiresAt: z.iso.datetime().optional(),
    validDays: z.int().min(1).max(3_650).optional(),
    allowedModels: ModelIds.optional(),
  })
  .refine((v) => !(v.expiresAt && v.validDays), 'give expiresAt or validDays, not both');
const GrantsQuery = z.object({
  /** `true` also lists grants that are used up or expired. */
  all: z.enum(['true', 'false']).default('false'),
});

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/wallet')
@UseGuards(AccessGuard, OrgGuard)
export class WalletCreditsController {
  constructor(@Inject(CreditsService) private readonly credits: CreditsService) {}

  /** The customer's credit grants: what is left, until when, and for which models. */
  @Get('grants')
  @RequirePermission('billing:read')
  @ApiZodQuery(GrantsQuery)
  @ApiZodOk(JsonListSchema)
  grants(@Org() org: OrgContext, @Query(new ZodPipe(GrantsQuery)) q: z.infer<typeof GrantsQuery>) {
    return this.credits.grants(org.organizationId, q.all === 'true');
  }

  /** Packages on sale; buy one with `POST wallet/payments` and its `packageId`. */
  @Get('packages')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonListSchema)
  packages() {
    return this.credits.packages(true);
  }
}

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/billing')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class CreditsAdminController {
  constructor(@Inject(CreditsService) private readonly credits: CreditsService) {}

  @Get('packages')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonListSchema)
  packages() {
    return this.credits.packages();
  }

  @Post('packages')
  @RequirePermission('billing:write')
  @ApiZodBody(PackageBody)
  @ApiZodOk(JsonObjectSchema)
  createPackage(
    @Org() org: OrgContext,
    @Body(new ZodPipe(PackageBody)) body: z.infer<typeof PackageBody>,
  ) {
    return this.credits.createPackage(org, body);
  }

  @Patch('packages/:id')
  @RequirePermission('billing:write')
  @ApiZodBody(PackagePatch)
  @ApiZodOk(JsonObjectSchema)
  updatePackage(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(PackagePatch)) body: z.infer<typeof PackagePatch>,
  ) {
    return this.credits.updatePackage(org, id, body);
  }

  @Get('wallets/:customerOrgId/grants')
  @RequirePermission('billing:read')
  @ApiZodQuery(GrantsQuery)
  @ApiZodOk(JsonListSchema)
  grants(
    @Param('customerOrgId') customerOrgId: string,
    @Query(new ZodPipe(GrantsQuery)) q: z.infer<typeof GrantsQuery>,
  ) {
    return this.credits.grants(customerOrgId, q.all === 'true');
  }

  /** Gift credit with an expiry date (and optionally a model list) for one customer. */
  @Post('wallets/:customerOrgId/grants')
  @RequirePermission('billing:write')
  @ApiZodBody(GrantBody)
  @ApiZodOk(JsonObjectSchema)
  grant(
    @Org() org: OrgContext,
    @Param('customerOrgId') customerOrgId: string,
    @Body(new ZodPipe(GrantBody)) body: z.infer<typeof GrantBody>,
  ) {
    return this.credits.grantManually(org, customerOrgId, body);
  }

  /** Settles expired grants now instead of waiting for the worker's next run. */
  @Post('grants/expire')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodOk(JsonObjectSchema)
  expire() {
    return this.credits.expireNow();
  }
}
