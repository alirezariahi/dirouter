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
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { NOTIFY_CHANNELS, NOTIFY_EVENTS } from '@dirouter/db';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { PlatformGuard } from '../billing/platform.guard.js';
import {
  ApiZodBody,
  ApiZodOk,
  ApiZodQuery,
  JsonListSchema,
  JsonObjectSchema,
  ZodPipe,
} from '../common/zod.js';
import { PUBLIC_CACHE_CONTROL, PublicRateLimitGuard } from '../portal/public-access.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { ANNOUNCEMENT_SEVERITIES, NotificationsService } from './notifications.service.js';

const EventPreference = z.object({
  enabled: z.boolean(),
  channels: z.array(z.enum(NOTIFY_CHANNELS)).max(NOTIFY_CHANNELS.length),
});
export const PreferencesBody = z.object({
  events: z.partialRecord(z.enum(NOTIFY_EVENTS), EventPreference).optional(),
  webhookUrl: z.string().trim().min(1).max(2000).nullable().optional(),
  webhookSecret: z.string().max(200).nullable().optional(),
  /**
   * A numeric chat id. `@channelname` is refused: whoever types a public name does not have to
   * own it, and the operator's bot would then post one customer's notices into somebody else's
   * channel. A numeric id is not proof of ownership either (there is no confirmation step yet),
   * but the bot can only write where it was started or added, and the id of a chat is not public.
   */
  telegramChatId: z
    .string()
    .trim()
    .regex(/^-?\d{1,20}$/, 'a numeric chat id (a @channelname is not accepted)')
    .nullable()
    .optional(),
  /** Balance in USD at or below which `low_balance` is sent; `null` turns it off. */
  lowBalanceUsd: z
    .string()
    .trim()
    .regex(/^\d{1,10}(\.\d{1,8})?$/)
    .nullable()
    .optional(),
});
const InboxQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  unread: z.enum(['true', 'false']).optional(),
});
const Empty = z.object({}).optional();
export const AnnouncementBody = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().max(2000).default(''),
  severity: z.enum(ANNOUNCEMENT_SEVERITIES).optional(),
  startsAt: z.iso.datetime().optional(),
  endsAt: z.iso.datetime().nullable().optional(),
});
const AnnouncementPatch = AnnouncementBody.partial().refine(
  (v) => Object.keys(v).length > 0,
  'empty patch',
);

/** A customer's notification settings and portal inbox (card 36.2). */
@ApiTags('notifications')
@ApiBearerAuth()
@Controller('orgs/:orgId/notifications')
@UseGuards(AccessGuard, OrgGuard)
export class NotificationsController {
  constructor(@Inject(NotificationsService) private readonly service: NotificationsService) {}

  @Get()
  @RequirePermission('org:read')
  @ApiZodQuery(InboxQuery)
  @ApiZodOk(JsonObjectSchema)
  inbox(@Org() org: OrgContext, @Query(new ZodPipe(InboxQuery)) q: z.infer<typeof InboxQuery>) {
    return this.service.inbox(org, { limit: q.limit, unread: q.unread === 'true' });
  }

  @Get('preferences')
  @RequirePermission('org:read')
  @ApiZodOk(JsonObjectSchema)
  preferences(@Org() org: OrgContext) {
    return this.service.preferences(org);
  }

  @Put('preferences')
  @RequirePermission('org:write')
  @ApiZodBody(PreferencesBody)
  @ApiZodOk(JsonObjectSchema)
  updatePreferences(
    @Org() org: OrgContext,
    @Body(new ZodPipe(PreferencesBody)) body: z.infer<typeof PreferencesBody>,
  ) {
    return this.service.updatePreferences(org, body);
  }

  @Post('read-all')
  @HttpCode(200)
  @RequirePermission('org:write')
  @ApiZodBody(Empty)
  @ApiZodOk(z.object({ read: z.int() }))
  readAll(@Org() org: OrgContext) {
    return this.service.markAllRead(org);
  }

  @Post(':id/read')
  @HttpCode(200)
  @RequirePermission('org:write')
  @ApiZodBody(Empty)
  @ApiZodOk(z.object({ read: z.literal(true) }))
  read(@Org() org: OrgContext, @Param('id') id: string) {
    return this.service.markRead(org, id);
  }
}

/** The banner's content: public, rate limited per client address, cached. */
@ApiTags('notifications')
@Controller('portal/announcements')
@UseGuards(PublicRateLimitGuard)
export class PublicAnnouncementsController {
  constructor(@Inject(NotificationsService) private readonly service: NotificationsService) {}

  @Get()
  @Header('cache-control', PUBLIC_CACHE_CONTROL)
  @ApiZodOk(JsonListSchema)
  active() {
    return this.service.activeAnnouncements();
  }
}

/** Announcements are written by the operator, on the platform organization only. */
@ApiTags('notifications')
@ApiBearerAuth()
@Controller('orgs/:orgId/announcements')
@UseGuards(AccessGuard, OrgGuard, PlatformGuard)
export class AnnouncementsAdminController {
  constructor(@Inject(NotificationsService) private readonly service: NotificationsService) {}

  @Get()
  @RequirePermission('alerts:read')
  @ApiZodOk(JsonListSchema)
  list() {
    return this.service.announcements();
  }

  @Post()
  @RequirePermission('alerts:write')
  @ApiZodBody(AnnouncementBody)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(AnnouncementBody)) body: z.infer<typeof AnnouncementBody>,
  ) {
    return this.service.createAnnouncement(org, body);
  }

  @Patch(':id')
  @RequirePermission('alerts:write')
  @ApiZodBody(AnnouncementPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(AnnouncementPatch)) body: z.infer<typeof AnnouncementPatch>,
  ) {
    return this.service.updateAnnouncement(org, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('alerts:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.service.removeAnnouncement(org, id);
  }
}
