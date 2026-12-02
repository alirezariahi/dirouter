import { Module } from '@nestjs/common';

import { PlatformGuard } from '../billing/platform.guard.js';
import { PublicRateLimitGuard } from '../portal/public-access.js';
import { OrgGuard } from '../rbac/org.guard.js';
import {
  PublicStatusController,
  SloController,
  StatusAdminController,
} from './status-page.controller.js';
import { StatusPageService } from './status-page.service.js';

/** Public status page, operator incidents and provider SLOs (card 36.6). */
@Module({
  controllers: [PublicStatusController, StatusAdminController, SloController],
  providers: [StatusPageService, PublicRateLimitGuard, OrgGuard, PlatformGuard],
  exports: [StatusPageService],
})
export class StatusPageModule {}
