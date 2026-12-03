import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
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
import { McpToolLimitsService } from './tool-limits.service.js';

/** `*`, `<server>__*` or `<server>__<tool>`, like the key allowlist. */
const ToolPattern = z
  .string()
  .regex(
    /^(\*|[a-z0-9][a-z0-9-]{0,40}__(\*|[A-Za-z0-9_.-]{1,128}))$/,
    "'*', '<server>__*' or '<server>__<tool>'",
  );
const LimitFields = z.object({
  tool: ToolPattern,
  keyId: z.string().min(1).max(100).nullable().optional(),
  perKey: z.boolean().optional(),
  requestsPerMinute: z.int().min(1).max(1_000_000).nullable().optional(),
  maxConcurrency: z.int().min(1).max(10_000).nullable().optional(),
  priceUsd: z
    .string()
    .regex(/^\d{1,10}(\.\d{1,8})?$/, 'a dollar amount with up to 8 decimals')
    .nullable()
    .optional(),
});
const LimitPatch = LimitFields.partial().refine((v) => Object.keys(v).length > 0, 'empty patch');
const CostsQuery = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });
const CostsResult = z.object({
  from: z.string(),
  to: z.string(),
  totalUsd: z.string(),
  tools: z.array(
    z.object({ tool: z.string(), calls: z.int(), errors: z.int(), costUsd: z.string() }),
  ),
});

/** Per-tool rate limits, budgets and prices, and tool costs (card 38.6). */
@ApiTags('mcp')
@ApiBearerAuth()
@Controller('orgs/:orgId/mcp')
@UseGuards(AccessGuard, OrgGuard)
export class McpToolLimitsController {
  constructor(@Inject(McpToolLimitsService) private readonly limits: McpToolLimitsService) {}

  @Get('tool-limits')
  @RequirePermission('mcp:read')
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext) {
    return this.limits.list(org);
  }

  @Post('tool-limits')
  @RequirePermission('mcp:write')
  @ApiZodBody(LimitFields)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(LimitFields)) body: z.infer<typeof LimitFields>,
  ) {
    return this.limits.create(org, body);
  }

  @Patch('tool-limits/:id')
  @RequirePermission('mcp:write')
  @ApiZodBody(LimitPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(LimitPatch)) body: z.infer<typeof LimitPatch>,
  ) {
    return this.limits.update(org, id, body);
  }

  @Delete('tool-limits/:id')
  @HttpCode(204)
  @RequirePermission('mcp:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.limits.remove(org, id);
  }

  @Get('tool-costs')
  @RequirePermission('usage:read')
  @ApiZodQuery(CostsQuery)
  @ApiZodOk(CostsResult, 'What each priced MCP tool cost over the last days')
  costs(@Org() org: OrgContext, @Query(new ZodPipe(CostsQuery)) q: z.infer<typeof CostsQuery>) {
    const to = new Date();
    return this.limits.costs(org, new Date(to.getTime() - q.days * 86_400_000), to);
  }
}
