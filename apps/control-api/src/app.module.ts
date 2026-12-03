import type { Logger } from '@dirouter/shared';
import { type DynamicModule, Module } from '@nestjs/common';

import { AuthModule } from './auth/auth.module.js';
import { BodiesModule } from './bodies/bodies.module.js';
import { CacheControlModule } from './cache-control/cache-control.module.js';
import { ContextSettingsModule } from './context-settings/context-settings.module.js';
import { RoutingPoliciesModule } from './routing-policies/routing-policies.module.js';
import { AlertsModule } from './alerts/alerts.module.js';
import { BillingModule } from './billing/billing.module.js';
import { ByokModule } from './byok/byok.module.js';
import { PortalModule } from './portal/portal.module.js';
import { McpModule } from './mcp/mcp.module.js';
import { AdminMcpModule } from './admin-mcp/admin-mcp.module.js';
import { AgentProfilesModule } from './agent-profiles/agent-profiles.module.js';
import { ScimModule } from './scim/scim.module.js';
import { ServiceAccountsModule } from './service-accounts/service-accounts.module.js';
import { ChangeRequestsModule } from './change-requests/change-requests.module.js';
import { ConfigModule } from './config/config.module.js';
import { ENV, type Env } from './env.js';
import { GuardrailsModule } from './guardrails/guardrails.module.js';
import { LOGGER } from './infra/tokens.js';
import { SnapshotModule } from './snapshot/snapshot.module.js';
import { StatsModule } from './stats/stats.module.js';
import { StatusPageModule } from './status-page/status-page.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { HealthController } from './health/health.controller.js';
import { InfraModule } from './infra/infra.module.js';
import { KeysModule } from './keys/keys.module.js';
import { LimitsModule } from './limits/limits.module.js';
import { EndUsersModule } from './end-users/end-users.module.js';
import { ModelsModule } from './models/models.module.js';
import { OrgsModule } from './orgs/orgs.module.js';
import { ProvidersModule } from './providers/providers.module.js';
import { SecurityModule } from './security/security.module.js';
import { SemanticCacheModule } from './semantic-cache/semantic-cache.module.js';
import { PlaygroundModule } from './playground/playground.module.js';
import { ProvisioningModule } from './provisioning/provisioning.module.js';

@Module({})
export class AppModule {
  static forRoot(env: Env, logger: Logger): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [
        InfraModule,
        AuthModule,
        OrgsModule,
        ProvidersModule,
        KeysModule,
        ModelsModule,
        SnapshotModule,
        StatsModule,
        StatusPageModule,
        NotificationsModule,
        GuardrailsModule,
        AlertsModule,
        BillingModule,
        PortalModule,
        McpModule,
        AdminMcpModule,
        AgentProfilesModule,
        ScimModule,
        ServiceAccountsModule,
        ChangeRequestsModule,
        ConfigModule,
        SecurityModule,
        SemanticCacheModule,
        PlaygroundModule,
        BodiesModule,
        LimitsModule,
        EndUsersModule,
        RoutingPoliciesModule,
        ProvisioningModule,
        ByokModule,
        CacheControlModule,
        ContextSettingsModule,
      ],
      controllers: [HealthController],
      providers: [
        { provide: ENV, useValue: env },
        { provide: LOGGER, useValue: logger },
      ],
      exports: [ENV, LOGGER],
    };
  }
}
