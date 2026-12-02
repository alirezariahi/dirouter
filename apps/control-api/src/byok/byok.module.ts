import { Module } from '@nestjs/common';

import { PlatformGuard } from '../billing/platform.guard.js';
import { OrgGuard } from '../rbac/org.guard.js';
import { ByokAdminController, ByokController } from './byok.controller.js';
import { ByokService } from './byok.service.js';

@Module({
  controllers: [ByokController, ByokAdminController],
  providers: [ByokService, OrgGuard, PlatformGuard],
  exports: [ByokService],
})
export class ByokModule {}
