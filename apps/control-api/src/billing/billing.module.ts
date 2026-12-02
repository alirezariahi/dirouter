import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import {
  DisplayCurrencyController,
  FxAdminController,
  PublicFxController,
} from './fx/fx.controller.js';
import { FxService } from './fx/fx.service.js';
import { AutoRechargeController } from './payments/auto-recharge.controller.js';
import { AutoRechargeService } from './payments/auto-recharge.service.js';
import {
  BillingPaymentsAdminController,
  PaymentCallbacksController,
  WalletPaymentsController,
} from './payments/payments.controller.js';
import { PaymentsService } from './payments/payments.service.js';
import { CreditsAdminController, WalletCreditsController } from './credits.controller.js';
import { CreditsService } from './credits.service.js';
import { GiftBatchesController, RedeemController } from './gift-codes.controller.js';
import { GiftCodesService } from './gift-codes.service.js';
import {
  BillingProfileController,
  InvoicesAdminController,
  InvoicesController,
  TopupInvoicesAdminController,
  TopupInvoicesController,
} from './invoices.controller.js';
import { GrowthAdminController, WalletGrowthController } from './growth.controller.js';
import { GrowthService } from './growth.service.js';
import { InvoicesService } from './invoices.service.js';
import { TopupInvoicesService } from './topup-invoices.service.js';
import { PlatformGuard } from './platform.guard.js';
import { PricingAdminController, SubscriptionController } from './pricing.controller.js';
import { PricingService } from './pricing.service.js';
import { RefundsAdminController, WalletRefundsController } from './refunds.controller.js';
import { RefundsService } from './refunds.service.js';
import { UsageController } from './usage.controller.js';
import { UsageService } from './usage.service.js';
import { BillingAdminController, WalletController } from './wallets.controller.js';
import { WalletsService } from './wallets.service.js';

@Module({
  controllers: [
    WalletController,
    WalletPaymentsController,
    AutoRechargeController,
    DisplayCurrencyController,
    PublicFxController,
    FxAdminController,
    PaymentCallbacksController,
    BillingAdminController,
    BillingPaymentsAdminController,
    GiftBatchesController,
    RedeemController,
    PricingAdminController,
    SubscriptionController,
    InvoicesController,
    InvoicesAdminController,
    TopupInvoicesController,
    TopupInvoicesAdminController,
    BillingProfileController,
    UsageController,
    WalletCreditsController,
    CreditsAdminController,
    WalletRefundsController,
    RefundsAdminController,
    WalletGrowthController,
    GrowthAdminController,
  ],
  providers: [
    WalletsService,
    PaymentsService,
    AutoRechargeService,
    FxService,
    GiftCodesService,
    PricingService,
    InvoicesService,
    TopupInvoicesService,
    UsageService,
    CreditsService,
    RefundsService,
    GrowthService,
    OrgGuard,
    PlatformGuard,
  ],
  exports: [WalletsService, PaymentsService, CreditsService],
})
export class BillingModule {}
