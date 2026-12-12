/**
 * Proof that an organization controls the email domains its SSO connections serve.
 *
 * Listing a domain in `allowedDomains` proves nothing: any organization could name any domain and
 * then answer for its users on the login page and provision accounts for them. So each domain of an
 * organization's connections gets a row in `sso_domains` with a random token, and counts only once
 * the organization has published
 *
 *     _dirouter-challenge.<domain>  TXT  "dirouter-domain-verification=<token>"
 *
 * and asked for the check. A verified domain belongs to one organization only (a partial unique
 * index). Unverified domains stay configured but inert: the login page does not offer them and an
 * identity provider cannot sign anyone in with them.
 *
 * The platform organization is the operator's own installation, so its domains count as verified
 * as soon as they are added, unless another organization has already verified one.
 */
import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';

import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';

export const challengeName = (domain: string) => `_dirouter-challenge.${domain}`;
export const challengeValue = (token: string) => `dirouter-domain-verification=${token}`;

/** DNS TXT lookups, a provider of its own so tests can answer for a domain. */
@Injectable()
export class DnsTxtResolver {
  resolve(name: string): Promise<string[][]> {
    return resolveTxt(name);
  }
}

type Db = PrismaService['client'];
type SyncClient = Pick<Db, 'ssoDomain' | 'ssoConnection' | 'organization'>;

/**
 * Brings the organization's domain rows in line with its connections: a domain a connection lists
 * gets a row (and a token) if it has none; a row whose domain no connection lists any more is
 * removed, which also releases its verification. Run in the transaction that changes connections.
 */
export async function syncSsoDomains(tx: SyncClient, organizationId: string): Promise<void> {
  const connections = await tx.ssoConnection.findMany({
    where: { organizationId },
    select: { allowedDomains: true },
  });
  const wanted = new Set(connections.flatMap((c) => c.allowedDomains.map((d) => d.toLowerCase())));
  await tx.ssoDomain.deleteMany({ where: { organizationId, domain: { notIn: [...wanted] } } });
  const existing = new Set(
    (await tx.ssoDomain.findMany({ where: { organizationId }, select: { domain: true } })).map(
      (row) => row.domain,
    ),
  );
  const missing = [...wanted].filter((domain) => !existing.has(domain));
  if (missing.length === 0) return;
  const organization = await tx.organization.findUnique({
    where: { id: organizationId },
    select: { isPlatform: true },
  });
  const claimed = organization?.isPlatform
    ? new Set(
        (
          await tx.ssoDomain.findMany({
            where: { domain: { in: missing }, verifiedAt: { not: null } },
            select: { domain: true },
          })
        ).map((row) => row.domain),
      )
    : undefined;
  const now = new Date();
  await tx.ssoDomain.createMany({
    data: missing.map((domain) => ({
      id: prefixedId('ssod'),
      organizationId,
      domain,
      token: randomBytes(24).toString('base64url'),
      verifiedAt: claimed && !claimed.has(domain) ? now : null,
    })),
  });
}

/** The organization that verified `domain`, if any (and it still exists). */
export async function verifiedDomainOwner(db: Db, domain: string): Promise<string | undefined> {
  const row = await db.ssoDomain.findFirst({
    where: {
      domain: domain.toLowerCase(),
      verifiedAt: { not: null },
      organization: { deletedAt: null },
    },
    select: { organizationId: true },
  });
  return row?.organizationId;
}

export interface SsoDomainView {
  domain: string;
  /** The TXT record to publish: its name and its exact value. */
  txtName: string;
  txtValue: string;
  verified: boolean;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
}

@Injectable()
export class SsoDomainsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(DnsTxtResolver) private readonly dns: DnsTxtResolver,
  ) {}

  get #db() {
    return this.prisma.client;
  }

  async list(org: OrgContext): Promise<SsoDomainView[]> {
    const rows = await this.#db.ssoDomain.findMany({
      where: { organizationId: org.organizationId },
      orderBy: { domain: 'asc' },
    });
    return rows.map((row) => this.#view(row));
  }

  /**
   * Looks the challenge record up and, when it carries this organization's token, marks the
   * domain verified. Every attempt is audited; a domain another organization already verified
   * is refused (409).
   */
  async verify(org: OrgContext, domain: string): Promise<SsoDomainView> {
    const normalized = domain.trim().toLowerCase();
    const row = await this.#db.ssoDomain.findUnique({
      where: {
        organizationId_domain: { organizationId: org.organizationId, domain: normalized },
      },
    });
    if (!row)
      throw new DiRouterError('not_found', { message: 'No SSO connection uses this domain' });
    const expected = challengeValue(row.token);
    let records: string[][] = [];
    try {
      records = await this.dns.resolve(challengeName(normalized));
    } catch {
      // No such name, no TXT record or a failing resolver: all mean "not found yet".
      records = [];
    }
    // A TXT record may arrive split into several strings; they form one value.
    const found = records.some((chunks) => chunks.join('').trim() === expected);
    const now = new Date();
    if (!found) {
      await this.#db.$transaction(async (tx) => {
        await tx.ssoDomain.update({ where: { id: row.id }, data: { lastCheckedAt: now } });
        await recordAudit(tx, org, {
          action: 'sso.domain_verification_failed',
          targetType: 'sso_domain',
          targetId: row.id,
          diff: { domain: normalized, records: records.length },
        });
      });
      throw new DiRouterError('invalid_request', {
        message: `The TXT record ${challengeName(normalized)} does not contain ${expected} yet; DNS changes can take a while to appear`,
      });
    }
    if (row.verifiedAt) return this.#view(row);
    const owner = await verifiedDomainOwner(this.#db, normalized);
    if (owner && owner !== org.organizationId) throw claimedElsewhere(normalized);
    try {
      const updated = await this.#db.$transaction(async (tx) => {
        const next = await tx.ssoDomain.update({
          where: { id: row.id },
          data: { verifiedAt: now, lastCheckedAt: now },
        });
        await recordAudit(tx, org, {
          action: 'sso.domain_verified',
          targetType: 'sso_domain',
          targetId: row.id,
          diff: { domain: normalized },
        });
        return next;
      });
      return this.#view(updated);
    } catch (error) {
      // Two organizations verifying at once: the partial unique index lets one win.
      if ((error as { code?: string }).code === 'P2002') throw claimedElsewhere(normalized);
      throw error;
    }
  }

  #view(row: {
    domain: string;
    token: string;
    verifiedAt: Date | null;
    lastCheckedAt: Date | null;
  }): SsoDomainView {
    return {
      domain: row.domain,
      txtName: challengeName(row.domain),
      txtValue: challengeValue(row.token),
      verified: row.verifiedAt !== null,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    };
  }
}

function claimedElsewhere(domain: string): DiRouterError {
  return new DiRouterError('conflict', {
    message: `${domain} is already verified by another organization`,
  });
}
