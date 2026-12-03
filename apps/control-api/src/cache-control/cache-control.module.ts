import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { CacheControlController } from './cache-control.controller.js';
import { CacheControlService } from './cache-control.service.js';

/** Exact-cache TTL cap and purges of an organization (card 43.1). */
@Module({
  controllers: [CacheControlController],
  providers: [CacheControlService, OrgGuard],
})
export class CacheControlModule {}
