import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { PlatformGuard } from '../billing/platform.guard.js';
import { ApiZodBody, ApiZodOk, JsonListSchema, JsonObjectSchema, ZodPipe } from '../common/zod.js';
import { PUBLIC_CACHE_CONTROL, PublicRateLimitGuard } from '../portal/public-access.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { INCIDENT_IMPACTS, INCIDENT_STATUSES, StatusPageService } from './status-page.service.js';

const Names = z.array(z.string().trim().min(1).max(200)).max(50);
const Message = z.string().trim().min(1).max(5000);
export const IncidentBody = z.object({
  title: z.string().trim().min(1).max(200),
  impact: z.enum(INCIDENT_IMPACTS),
  status: z.enum(INCIDENT_STATUSES).optional(),
  message: Message,
  /** Slugs of the affected providers and models, as the status page names them. */
  providers: Names.optional(),
  models: Names.optional(),
});
const IncidentPatch = IncidentBody.omit({ status: true, message: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'empty patch');
export const IncidentUpdateBody = z.object({ status: z.enum(INCIDENT_STATUSES), message: Message });
export const SubscribeBody = z.object({ url: z.string().trim().min(1).max(2000) });
const UnsubscribeBody = z.object({ token: z.string().min(16).max(256) });
export const SloBody = z.object({
  name: z.string().trim().min(1).max(100),
  /** Omitted or null: every provider of the organization together. */
  providerId: z.string().nullable().optional(),
  /** Target availability in percent: above 0, at most 100. */
  targetPercent: z.number().gt(0).max(100),
  windowDays: z.int().min(1).max(90).optional(),
});
const SloPatch = SloBody.partial().refine((v) => Object.keys(v).length > 0, 'empty patch');

/** The public status page (card 36.6): no session, rate limited per client address, cached. */
@ApiTags('status')
@Controller('portal/status')
@UseGuards(PublicRateLimitGuard)
export class PublicStatusController {
  constructor(@Inject(StatusPageService) private readonly service: StatusPageService) {}

  @Get()
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiZodOk(JsonObjectSchema)
  status() {
    return this.service.status();
  }

  @Get('rss')
  @Header('content-type', 'application/rss+xml; charset=utf-8')
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiOkResponse({ content: { 'application/rss+xml': { schema: { type: 'string' } } } })
  rss() {
    return this.service.rss();
  }

  /** The signing secret and the unsubscribe token are shown here once. */
  @Post('subscriptions')
  @ApiZodBody(SubscribeBody)
  @ApiZodOk(
    z.object({ id: z.string(), url: z.string(), secret: z.string(), unsubscribeToken: z.string() }),
  )
  subscribe(
    @Body(new ZodPipe(SubscribeBody)) body: z.infer<typeof SubscribeBody>,
    @Req() req: FastifyRequest,
  ) {
    return this.service.subscribe(body.url, req.ip);
  }

  @Post('unsubscribe')
  @HttpCode(204)
  @ApiZodBody(UnsubscribeBody)
  @ApiNoContentResponse()
  async unsubscribe(@Body(new ZodPipe(UnsubscribeBody)) body: z.infer<typeof UnsubscribeBody>) {
    await this.service.unsubscribe(body.token);
  }
}

/** Incidents and webhook subscriptions: the operator's side, on the platform organization only. */
@ApiTags('status')
@ApiBearerAuth()
@Controller('orgs/:orgId/status')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class StatusAdminController {
  constructor(@Inject(StatusPageService) private readonly service: StatusPageService) {}

  @Get('incidents')
  @RequirePermission('alerts:read')
  @ApiZodOk(JsonListSchema)
  incidents() {
    return this.service.incidents();
  }

  @Post('incidents')
  @RequirePermission('alerts:write')
  @ApiZodBody(IncidentBody)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(IncidentBody)) body: z.infer<typeof IncidentBody>,
  ) {
    return this.service.createIncident(org, body);
  }

  @Patch('incidents/:id')
  @RequirePermission('alerts:write')
  @ApiZodBody(IncidentPatch)
  @ApiZodOk(JsonObjectSchema)
  edit(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(IncidentPatch)) body: z.infer<typeof IncidentPatch>,
  ) {
    return this.service.editIncident(org, id, body);
  }

  @Post('incidents/:id/updates')
  @RequirePermission('alerts:write')
  @ApiZodBody(IncidentUpdateBody)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(IncidentUpdateBody)) body: z.infer<typeof IncidentUpdateBody>,
  ) {
    return this.service.addUpdate(org, id, body);
  }

  @Delete('incidents/:id')
  @HttpCode(204)
  @RequirePermission('alerts:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.service.removeIncident(org, id);
  }

  @Get('subscriptions')
  @RequirePermission('alerts:read')
  @ApiZodOk(JsonListSchema)
  subscriptions() {
    return this.service.subscriptions();
  }

  @Delete('subscriptions/:id')
  @HttpCode(204)
  @RequirePermission('alerts:write')
  @ApiNoContentResponse()
  async removeSubscription(@Param('id') id: string) {
    await this.service.removeSubscription(id);
  }
}

/** Availability objectives of an organization's own providers, with their error budgets. */
@ApiTags('status')
@ApiBearerAuth()
@Controller('orgs/:orgId/slos')
@UseGuards(AccessGuard, OrgGuard)
export class SloController {
  constructor(@Inject(StatusPageService) private readonly service: StatusPageService) {}

  @Get()
  @RequirePermission('alerts:read')
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext) {
    return this.service.slos(org);
  }

  @Post()
  @RequirePermission('alerts:write')
  @ApiZodBody(SloBody)
  @ApiZodOk(JsonObjectSchema)
  create(@Org() org: OrgContext, @Body(new ZodPipe(SloBody)) body: z.infer<typeof SloBody>) {
    return this.service.createSlo(org, body);
  }

  @Patch(':id')
  @RequirePermission('alerts:write')
  @ApiZodBody(SloPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(SloPatch)) body: z.infer<typeof SloPatch>,
  ) {
    return this.service.updateSlo(org, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('alerts:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.service.removeSlo(org, id);
  }
}
