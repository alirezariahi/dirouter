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
import { HumanOnly, Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { McpApprovalsService } from './approvals.service.js';

const ListQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const DecisionBody = z.object({ comment: z.string().trim().max(500).optional() });
const PendingCount = z.object({ pending: z.int() });

/**
 * Approvals inbox for sensitive MCP tool calls (card 38.5). Approvers are the members who may
 * manage MCP (`mcp:write`: owners, admins and custom roles that add it), deciding in person: a
 * management token cannot decide, and nobody decides a call made for themselves (four eyes).
 */
@ApiTags('mcp')
@ApiBearerAuth()
@Controller('orgs/:orgId/mcp/approvals')
@UseGuards(AccessGuard, OrgGuard)
export class McpApprovalsController {
  constructor(@Inject(McpApprovalsService) private readonly approvals: McpApprovalsService) {}

  @Get()
  @RequirePermission('mcp:read')
  @ApiZodQuery(ListQuery)
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.approvals.list(org, q);
  }

  @Get('pending-count')
  @RequirePermission('mcp:read')
  @ApiZodOk(PendingCount)
  pendingCount(@Org() org: OrgContext) {
    return this.approvals.pendingCount(org);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('mcp:write')
  @HumanOnly()
  @ApiZodBody(DecisionBody)
  @ApiZodOk(JsonObjectSchema)
  approve(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(DecisionBody)) body: z.infer<typeof DecisionBody>,
  ) {
    return this.approvals.decide(org, id, 'approved', body.comment);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermission('mcp:write')
  @HumanOnly()
  @ApiZodBody(DecisionBody)
  @ApiZodOk(JsonObjectSchema)
  reject(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(DecisionBody)) body: z.infer<typeof DecisionBody>,
  ) {
    return this.approvals.decide(org, id, 'rejected', body.comment);
  }
}
