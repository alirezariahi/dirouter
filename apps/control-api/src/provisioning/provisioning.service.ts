/**
 * A customer's management keys for the provisioning API (card 36.3).
 *
 * A management key is a management token (card 23.6) with a fixed, narrow set of scopes, issued
 * for a service account of its own. It can create, list, change and revoke the organization's API
 * keys and read the balance and usage; it cannot reach another organization, cannot manage
 * members, billing or other management keys, and is not an API key, so the gateway refuses it.
 * Revoking it deletes its service account as well.
 */
import { DiRouterError } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import type { Permission } from '../rbac/permissions.js';
import { ServiceAccountsService } from '../service-accounts/service-accounts.service.js';

/** Everything the provisioning API needs, and nothing else. */
export const PROVISIONING_SCOPES: readonly Permission[] = [
  'keys:read',
  'keys:write',
  'projects:read',
  'usage:read',
  'billing:read',
];

export const MAX_MANAGEMENT_KEYS = 20;

interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  allowedIps: string[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

const view = (row: TokenRow) => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  allowedIps: row.allowedIps,
  expiresAt: row.expiresAt?.toISOString() ?? null,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

@Injectable()
export class ProvisioningService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ServiceAccountsService) private readonly accounts: ServiceAccountsService,
  ) {}

  get #db() {
    return this.prisma.client;
  }

  /** The organization's management keys that still work; the secrets are never stored. */
  async list(ctx: OrgContext) {
    const rows = await this.#db.managementToken.findMany({
      where: { organizationId: ctx.organizationId, kind: 'provisioning', revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(view);
  }

  /** Creates a management key; the secret is in this answer only. */
  async create(
    ctx: OrgContext,
    input: { name: string; expiresInDays: number | null; allowedIps: string[] },
  ) {
    const existing = await this.#db.managementToken.count({
      where: { organizationId: ctx.organizationId, kind: 'provisioning', revokedAt: null },
    });
    if (existing >= MAX_MANAGEMENT_KEYS)
      throw new DiRouterError('conflict', {
        message: `An organization can have at most ${String(MAX_MANAGEMENT_KEYS)} management keys; revoke one first`,
      });
    // MEMBER holds every scope above and none of the organization's settings.
    const account = await this.accounts.create(ctx, {
      name: input.name,
      description: 'Management key of the provisioning API',
      role: 'MEMBER',
    });
    if (!account) throw new DiRouterError('internal_error');
    try {
      const token = await this.accounts.createToken(ctx, account.id, {
        name: input.name,
        scopes: [...PROVISIONING_SCOPES],
        expiresInDays: input.expiresInDays,
        allowedIps: input.allowedIps,
        kind: 'provisioning',
      });
      return {
        id: token.id,
        name: token.name,
        prefix: token.prefix,
        allowedIps: token.allowedIps,
        expiresAt: token.expiresAt,
        lastUsedAt: token.lastUsedAt,
        createdAt: token.createdAt,
        scopes: token.scopes,
        key: token.token,
      };
    } catch (error) {
      // No key was issued: do not leave its service account behind.
      await this.accounts.remove(ctx, account.id).catch(() => undefined);
      throw error;
    }
  }

  /** Revokes the key at once (its next request is refused) and removes its service account. */
  async revoke(ctx: OrgContext, id: string) {
    const row = await this.#db.managementToken.findFirst({
      where: { id, organizationId: ctx.organizationId, kind: 'provisioning' },
      select: { serviceAccountId: true, revokedAt: true },
    });
    if (!row) throw new DiRouterError('not_found');
    if (row.revokedAt) return;
    await this.accounts.remove(ctx, row.serviceAccountId);
  }
}
