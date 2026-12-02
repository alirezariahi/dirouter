/**
 * Guard of the provisioning API (card 36.3). Its routes carry no `:orgId`: the management key
 * itself names the organization. The guard looks that organization up, puts it where the regular
 * guards expect it, and then runs exactly those guards, so a management key gets the same checks
 * here as on `/orgs/:orgId/...`: expiry and revocation, the address allowlist, the audit entry,
 * the service account's role and the key's scopes.
 */
import { AuthenticationError } from '@dirouter/shared';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { AccessGuard } from '../auth/auth.guard.js';
import { isManagementToken, ManagementTokenAuth } from '../auth/management-token.js';
import { OrgGuard } from '../rbac/org.guard.js';

@Injectable()
export class ProvisioningGuard implements CanActivate {
  constructor(
    @Inject(ManagementTokenAuth) private readonly management: ManagementTokenAuth,
    @Inject(AccessGuard) private readonly access: AccessGuard,
    @Inject(OrgGuard) private readonly org: OrgGuard,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const header = req.headers.authorization;
    const token = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header)?.[1] : undefined;
    // A dashboard session belongs to a person with several organizations; only a management key
    // names exactly one.
    if (!token || !isManagementToken(token))
      throw new AuthenticationError('unauthenticated', {
        message: 'The provisioning API needs a management key: Authorization: Bearer drm_…',
      });
    const organizationId = await this.management.organizationOf(token);
    if (!organizationId)
      throw new AuthenticationError('unauthenticated', {
        message: 'The management token is invalid, expired or revoked',
      });
    (req.params as Record<string, string>).orgId = organizationId;
    await this.access.canActivate(context);
    return this.org.canActivate(context);
  }
}
