import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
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
import { PlatformGuard } from './platform.guard.js';
import { RefundsService } from './refunds.service.js';

const Usd = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,8})?$/, 'a USD amount with at most 8 decimals')
  .refine((v) => Number(v) > 0, 'must be positive');

export const RefundRequestBody = z.object({
  paymentId: z.string().trim().min(1).max(100),
  /** Without it, everything that can be refunded for the payment. */
  amountUsd: Usd.optional(),
  reason: z.string().trim().min(3).max(500).optional(),
});
export const OperatorRefundBody = RefundRequestBody.extend({
  /** For providers that cannot refund: the reference of the payout the operator made. */
  payoutReference: z.string().trim().min(1).max(200).optional(),
});
export const ApproveBody = z.object({
  payoutReference: z.string().trim().min(1).max(200).optional(),
});
export const RejectBody = z.object({ reason: z.string().trim().min(3).max(500) });
const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });
const AdminListQuery = ListQuery.extend({
  status: z.enum(['pending', 'processing', 'succeeded', 'failed', 'rejected']).optional(),
});

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/wallet')
@UseGuards(AccessGuard, OrgGuard)
export class WalletRefundsController {
  constructor(@Inject(RefundsService) private readonly refunds: RefundsService) {}

  /** How much of a payment can be refunded now, and whether a request is carried out at once. */
  @Get('payments/:id/refund-quote')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  quote(@Org() org: OrgContext, @Param('id') id: string) {
    return this.refunds.quote(org.organizationId, id);
  }

  @Post('refunds')
  @RequirePermission('billing:write')
  @ApiZodBody(RefundRequestBody)
  @ApiZodOk(JsonObjectSchema)
  request(
    @Org() org: OrgContext,
    @Body(new ZodPipe(RefundRequestBody)) body: z.infer<typeof RefundRequestBody>,
  ) {
    return this.refunds.request(org, body);
  }

  @Get('refunds')
  @RequirePermission('billing:read')
  @ApiZodQuery(ListQuery)
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.refunds.list(org.organizationId, q.limit);
  }

  /** The correcting documents of this organization's refunds. */
  @Get('credit-notes')
  @RequirePermission('billing:read')
  @ApiZodQuery(ListQuery)
  @ApiZodOk(JsonListSchema)
  creditNotes(@Org() org: OrgContext, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.refunds.creditNotes(org.organizationId, q.limit);
  }
}

@ApiTags('billing')
@ApiBearerAuth()
@Controller('orgs/:orgId/billing')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class RefundsAdminController {
  constructor(@Inject(RefundsService) private readonly refunds: RefundsService) {}

  @Get('refunds')
  @RequirePermission('billing:read')
  @ApiZodQuery(AdminListQuery)
  @ApiZodOk(JsonListSchema)
  list(@Query(new ZodPipe(AdminListQuery)) q: z.infer<typeof AdminListQuery>) {
    return this.refunds.listAll(q.status, q.limit);
  }

  /** What can be refunded for any customer's payment. */
  @Get('payments/:id/refund-quote')
  @RequirePermission('billing:read')
  @ApiZodOk(JsonObjectSchema)
  quote(@Param('id') id: string) {
    return this.refunds.quoteAny(id);
  }

  /** Refunds a payment now (the operator's own decision, no request needed). */
  @Post('refunds')
  @RequirePermission('billing:write')
  @ApiZodBody(OperatorRefundBody)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(OperatorRefundBody)) body: z.infer<typeof OperatorRefundBody>,
  ) {
    return this.refunds.createByOperator(org, body);
  }

  /** Carries out a waiting request, or asks the provider again for one still processing. */
  @Post('refunds/:id/approve')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodBody(ApproveBody)
  @ApiZodOk(JsonObjectSchema)
  approve(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(ApproveBody)) body: z.infer<typeof ApproveBody>,
  ) {
    return this.refunds.approve(org, id, body);
  }

  @Post('refunds/:id/reject')
  @HttpCode(200)
  @RequirePermission('billing:write')
  @ApiZodBody(RejectBody)
  @ApiZodOk(JsonObjectSchema)
  reject(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(RejectBody)) body: z.infer<typeof RejectBody>,
  ) {
    return this.refunds.reject(org, id, body.reason);
  }

  @Get('credit-notes')
  @RequirePermission('billing:read')
  @ApiZodQuery(ListQuery)
  @ApiZodOk(JsonListSchema)
  creditNotes(@Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.refunds.creditNotes(undefined, q.limit);
  }
}
