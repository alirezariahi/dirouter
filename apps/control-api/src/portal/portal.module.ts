import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { SecurityModule } from '../security/security.module.js';
import { PortalController } from './portal.controller.js';
import { PortalPhoneService } from './portal-phone.service.js';
import { PortalSigninController } from './portal-signin.controller.js';
import { PortalService } from './portal.service.js';
import { PublicRateLimitGuard } from './public-access.js';
import { PublicModelsController } from './public-models.controller.js';
import { PublicModelsService } from './public-models.service.js';

@Module({
  imports: [AuthModule, BillingModule, SecurityModule],
  controllers: [PortalController, PortalSigninController, PublicModelsController],
  providers: [PortalService, PortalPhoneService, PublicRateLimitGuard, PublicModelsService],
  exports: [PublicRateLimitGuard],
})
export class PortalModule {}
