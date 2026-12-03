import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { ContextSettingsController } from './context-settings.controller.js';
import { ContextSettingsService } from './context-settings.service.js';

/** What the gateway does when no candidate has enough context (card 43.3). */
@Module({
  controllers: [ContextSettingsController],
  providers: [ContextSettingsService, OrgGuard],
})
export class ContextSettingsModule {}
