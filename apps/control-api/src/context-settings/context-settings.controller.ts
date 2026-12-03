import { Body, Controller, Get, Inject, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, ZodPipe } from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { ContextSettingsService } from './context-settings.service.js';

const Settings = z
  .object({
    overflow: z
      .enum(['error', 'truncate', 'summarize'])
      .describe(
        'when no model has the context for a request: fail (default), drop the oldest turns, or summarize them',
      ),
    summaryModel: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .nullable()
      .describe('model, alias or combo that writes the summary (summarize only)'),
  })
  .refine((s) => s.overflow !== 'summarize' || s.summaryModel !== null, {
    message: 'summarize needs a summaryModel',
    path: ['summaryModel'],
  });

/** Context overflow handling of an organization (card 43.3). */
@ApiTags('context')
@ApiBearerAuth()
@Controller('orgs/:orgId/context/settings')
@UseGuards(AccessGuard, OrgGuard)
export class ContextSettingsController {
  constructor(@Inject(ContextSettingsService) private readonly service: ContextSettingsService) {}

  @Get()
  @RequirePermission('config:read')
  @ApiZodOk(Settings)
  get(@Org() org: OrgContext) {
    return this.service.get(org);
  }

  @Put()
  @RequirePermission('config:write')
  @ApiZodBody(Settings)
  @ApiZodOk(Settings)
  update(@Org() org: OrgContext, @Body(new ZodPipe(Settings)) body: z.infer<typeof Settings>) {
    return this.service.update(org, body);
  }
}
