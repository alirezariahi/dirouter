import { Module } from '@nestjs/common';

import { BillingModule } from '../billing/billing.module.js';
import { UsageService } from '../billing/usage.service.js';
import { KeysModule } from '../keys/keys.module.js';
import { OrgGuard } from '../rbac/org.guard.js';
import { ServiceAccountsService } from '../service-accounts/service-accounts.service.js';
import { ManagementKeysController, ProvisioningController } from './provisioning.controller.js';
import { ProvisioningGuard } from './provisioning.guard.js';
import { ProvisioningService } from './provisioning.service.js';

/**
 * Card 36.3. `UsageService` and `ServiceAccountsService` keep no state of their own (they only
 * read and write the database), so this module has its own instances instead of changing what
 * their modules export.
 */
@Module({
  imports: [BillingModule, KeysModule],
  controllers: [ProvisioningController, ManagementKeysController],
  providers: [
    ProvisioningService,
    ProvisioningGuard,
    OrgGuard,
    UsageService,
    ServiceAccountsService,
  ],
})
export class ProvisioningModule {}
