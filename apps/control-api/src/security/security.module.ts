import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { SecurityController } from './security.controller.js';
import { SecurityService } from './security.service.js';
import { SsoAdminController, SsoPublicController } from './sso.controller.js';
import { DnsTxtResolver, SsoDomainsService } from './sso-domains.js';
import { SsoService } from './sso.service.js';

@Module({
  controllers: [SecurityController, SsoAdminController, SsoPublicController],
  providers: [SecurityService, SsoService, SsoDomainsService, DnsTxtResolver, OrgGuard],
  exports: [SecurityService, SsoService, SsoDomainsService, DnsTxtResolver],
})
export class SecurityModule {}
