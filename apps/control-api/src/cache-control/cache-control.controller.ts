import { CACHE_NAMESPACE_PATTERN } from '@dirouter/shared';
import { Body, Controller, Get, HttpCode, Inject, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, ZodPipe } from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { CacheControlService } from './cache-control.service.js';

/** Longest TTL cap an organization can set: 30 days, the longest TTL a client can ask for. */
const MAX_TTL_SECONDS = 30 * 86_400;

const Settings = z.object({
  maxTtlSeconds: z
    .int()
    .min(1)
    .max(MAX_TTL_SECONDS)
    .nullable()
    .describe('ceiling on how long an exact-cache answer is kept, in seconds; null: no cap'),
});
const PurgeBody = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(256).optional().describe('model id or slug'),
    namespace: z
      .string()
      .regex(CACHE_NAMESPACE_PATTERN, '1-64 letters, digits, dot, underscore or dash')
      .optional(),
    all: z.literal(true).optional().describe('purge every entry of the organization'),
  })
  .refine(
    (b) =>
      b.all === true ||
      b.projectId !== undefined ||
      b.model !== undefined ||
      b.namespace !== undefined,
    { message: 'name a projectId, model or namespace, or set all: true' },
  );
const PurgeResult = z.object({
  purged: z.object({
    projectId: z.string().optional(),
    modelId: z.string().optional(),
    namespace: z.string().optional(),
  }),
  deletedEntries: z.int().describe('exact-cache entries deleted from Valkey'),
  deletedSemanticEntries: z
    .int()
    .describe('semantic-cache entries deleted (always 0 for a namespace purge)'),
  seq: z.int(),
});

/** Exact-cache control of an organization (card 43.1): TTL cap and purges. */
@ApiTags('cache')
@ApiBearerAuth()
@Controller('orgs/:orgId/cache')
@UseGuards(AccessGuard, OrgGuard)
export class CacheControlController {
  constructor(@Inject(CacheControlService) private readonly service: CacheControlService) {}

  @Get('settings')
  @RequirePermission('config:read')
  @ApiZodOk(Settings)
  settings(@Org() org: OrgContext) {
    return this.service.settings(org);
  }

  @Put('settings')
  @RequirePermission('config:write')
  @ApiZodBody(Settings)
  @ApiZodOk(Settings)
  update(@Org() org: OrgContext, @Body(new ZodPipe(Settings)) body: z.infer<typeof Settings>) {
    return this.service.updateSettings(org, body);
  }

  /**
   * Removes cached answers by project, model or namespace (all three narrow together), or every
   * answer of the organization; takes effect on every gateway replica within about a second.
   */
  @Post('purge')
  @HttpCode(200)
  @RequirePermission('config:write')
  @ApiZodBody(PurgeBody)
  @ApiZodOk(PurgeResult)
  purge(@Org() org: OrgContext, @Body(new ZodPipe(PurgeBody)) body: z.infer<typeof PurgeBody>) {
    return this.service.purge(org, {
      projectId: body.projectId,
      model: body.model,
      namespace: body.namespace,
    });
  }
}
