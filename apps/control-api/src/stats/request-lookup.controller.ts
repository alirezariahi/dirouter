/**
 * One request's cost, provider and tokens by its id (card 36.5), read from the request log.
 *
 * - `GET /internal/requests/:id` is the gateway's side of `GET /v1/requests/:id`: authenticated
 *   with the internal token and always scoped to the calling key's organization and project.
 * - `GET /orgs/:orgId/requests/:id` is the same answer for a signed-in member or a management
 *   token with `usage:read`, over the whole organization.
 *
 * Both return what the organization was charged (`charge_usd` of the row), never the platform's
 * purchase cost.
 */
import { timingSafeEqual } from 'node:crypto';

import { DiRouterError } from '@dirouter/shared';
import { Controller, Get, Headers, Inject, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodOk, ZodPipe } from '../common/zod.js';
import { ENV, type Env } from '../env.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { StatsService } from './stats.service.js';

const Scope = z.object({
  organizationId: z.string().min(1).max(200),
  projectId: z.string().min(1).max(200),
});

export const RequestDetails = z.object({
  id: z.string(),
  object: z.literal('request'),
  created_at: z.string(),
  status: z.string(),
  http_status: z.int(),
  error_code: z.string().nullable(),
  api: z.string(),
  model: z.string(),
  resolved_model: z.string().nullable(),
  provider: z.string().nullable(),
  stream: z.boolean(),
  usage: z.object({
    input_tokens: z.int(),
    output_tokens: z.int(),
    total_tokens: z.int(),
    cache_read_tokens: z.int(),
    cache_write_tokens: z.int(),
    reasoning_tokens: z.int(),
    estimated: z.boolean(),
  }),
  cost_usd: z.string(),
  cost: z.number(),
  cache_hit: z.boolean(),
  latency_ms: z.int(),
  ttft_ms: z.int().nullable(),
  source: z.literal('log'),
});

@ApiExcludeController()
@Controller('internal/requests')
export class RequestLookupInternalController {
  constructor(
    @Inject(StatsService) private readonly stats: StatsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get(':id')
  async find(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
    @Query(new ZodPipe(Scope)) scope: z.infer<typeof Scope>,
  ) {
    const expected = Buffer.from(`Bearer ${this.env.INTERNAL_TOKEN}`);
    const given = Buffer.from(authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      throw new DiRouterError('not_found');
    return this.stats.requestDetails(scope.organizationId, id, scope.projectId);
  }
}

@ApiTags('stats')
@ApiBearerAuth()
@Controller('orgs/:orgId')
@UseGuards(AccessGuard, OrgGuard)
export class RequestLookupController {
  constructor(@Inject(StatsService) private readonly stats: StatsService) {}

  /** Cost, provider and tokens of one request by the id of its `x-request-id` header. */
  @Get('requests/:id')
  @RequirePermission('usage:read')
  @ApiZodOk(RequestDetails, 'What the organization was charged for the request')
  find(@Org() org: OrgContext, @Param('id') id: string) {
    return this.stats.requestDetails(org.organizationId, id);
  }
}
