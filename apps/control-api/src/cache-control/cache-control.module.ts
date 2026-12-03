import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { SemanticCacheModule } from '../semantic-cache/semantic-cache.module.js';
import { CacheControlController } from './cache-control.controller.js';
import { CacheControlService } from './cache-control.service.js';

/** Exact-cache TTL cap and purges of an organization, semantic entries included (card 43.1). */
@Module({
  imports: [SemanticCacheModule],
  controllers: [CacheControlController],
  providers: [CacheControlService, OrgGuard],
})
export class CacheControlModule {}
