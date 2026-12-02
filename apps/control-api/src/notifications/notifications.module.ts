import { Module } from '@nestjs/common';

import { PlatformGuard } from '../billing/platform.guard.js';
import { PublicRateLimitGuard } from '../portal/public-access.js';
import { OrgGuard } from '../rbac/org.guard.js';
import {
  AnnouncementsAdminController,
  NotificationsController,
  PublicAnnouncementsController,
} from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';

/** Customer notification settings, the portal inbox and operator announcements (card 36.2). */
@Module({
  controllers: [
    NotificationsController,
    PublicAnnouncementsController,
    AnnouncementsAdminController,
  ],
  providers: [NotificationsService, PublicRateLimitGuard, OrgGuard, PlatformGuard],
})
export class NotificationsModule {}
