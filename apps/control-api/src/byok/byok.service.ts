/**
 * Customer BYOK (card 35.8): a customer organization registers its own key for a platform
 * provider; the gateway then serves that organization's requests on the provider with the
 * customer's key and charges a fee instead of the sale price.
 *
 * - The secret is encrypted exactly like a credential (AES-256-GCM with MASTER_KEY, AAD = the
 *   key's id) and is never returned: the API shows `••••last4`.
 * - A key belongs to the organization in the route, which OrgGuard has checked the caller is a
 *   member of; every query here is filtered by that organization.
 * - `baseUrl` (the customer's own endpoint, e.g. its Azure resource) must be http(s) without
 *   credentials, and (unless NODE_ENV is exactly development or test) https and resolving to
 *   public addresses only, so a customer cannot point the gateway at the platform's internal
 *   services. The gateway checks again when it connects (DNS rebinding).
 * - A service-account key (JSON) may name only Google's token endpoint in its `token_uri`: the
 *   gateway would otherwise send its token call there. The gateway ignores any other `token_uri`
 *   as well; refusing it here tells the customer at once.
 * - The operator switches BYOK on and sets the fee (a percentage of the normal sale price) in the
 *   single row of `byok_settings`, apart from the other billing settings.
 */
import { FeePercent } from '@dirouter/contracts';
import { GOOGLE_TOKEN_URL, isGoogleTokenUrl } from '@dirouter/providers';
import {
  DiRouterError,
  encrypt,
  keyVersionOf,
  prefixedId,
  ssrfGuardEnforced,
} from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';

import { ENV, type Env } from '../env.js';
import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import { assertPublicUrls } from '../providers/public-urls.js';
import type { OrgContext } from '../rbac/org.guard.js';

export const ByokSettings = z.object({
  /** Off by default: customers cannot register keys until the operator turns it on. */
  enabled: z.boolean().default(false),
  /** Share of the normal sale price charged when a customer key served the request. */
  feePercent: FeePercent.default('5'),
});
export type ByokSettings = z.infer<typeof ByokSettings>;

const SETTINGS_ID = 'global';
const invalid = (message: string) => new DiRouterError('validation_failed', { message });
const notFound = () => new DiRouterError('not_found', { message: 'Customer key not found' });
const mask = (last4: string) => `••••${last4}`;

/** Refuses, with 400, a secret `byokSecretProblem` objects to. */
function assertSecret(secret: string) {
  const problem = byokSecretProblem(secret);
  if (problem) throw new DiRouterError('invalid_request', { message: problem });
}

/**
 * What is wrong with a customer's endpoint URL, before any DNS lookup: undefined when its form is
 * acceptable. In production only https is accepted.
 */
export function byokBaseUrlProblem(value: string, production: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'baseUrl is not a valid URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'baseUrl must be http(s)';
  if (production && url.protocol !== 'https:') return 'baseUrl must use https';
  if (url.username !== '' || url.password !== '')
    return 'baseUrl must not contain a user name or password';
  if (url.hash !== '') return 'baseUrl must not contain a fragment';
  return undefined;
}

/**
 * What is wrong with a customer's secret, before it is stored: undefined when it is acceptable. A
 * JSON key (a Google service account) may name only Google's token endpoint in `token_uri`.
 */
export function byokSecretProblem(secret: string): string | undefined {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('{')) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || !('token_uri' in json)) return undefined;
  const tokenUri = (json as { token_uri?: unknown }).token_uri;
  if (typeof tokenUri === 'string' && isGoogleTokenUrl(tokenUri)) return undefined;
  return `token_uri must be Google's token endpoint (${GOOGLE_TOKEN_URL})`;
}

export interface CustomerKeyInput {
  providerId: string;
  name?: string | undefined;
  secret: string;
  baseUrl?: string | null | undefined;
  fallback?: boolean | undefined;
  enabled?: boolean | undefined;
}

@Injectable()
export class ByokService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  get db() {
    return this.prisma.client;
  }

  // ───── Operator settings ─────

  async settings(): Promise<ByokSettings> {
    const row = await this.db.byokSetting.findUnique({ where: { id: SETTINGS_ID } });
    const parsed = ByokSettings.safeParse(row?.settings ?? {});
    return parsed.success ? parsed.data : ByokSettings.parse({});
  }

  /** The settings with how many keys customers have registered. */
  async adminView() {
    const [settings, keys, customers] = await Promise.all([
      this.settings(),
      this.db.customerProviderKey.count(),
      this.db.customerProviderKey.groupBy({ by: ['organizationId'] }),
    ]);
    return { ...settings, keys, customers: customers.length };
  }

  async putSettings(ctx: OrgContext, input: z.input<typeof ByokSettings>) {
    const settings = ByokSettings.parse(input);
    await this.db.$transaction(async (tx) => {
      await tx.byokSetting.upsert({
        where: { id: SETTINGS_ID },
        create: { id: SETTINGS_ID, settings, updatedBy: ctx.userId },
        update: { settings, updatedBy: ctx.userId, updatedAt: new Date() },
      });
      await this.#audit(tx, ctx, 'byok.settings_changed', 'byok_settings', SETTINGS_ID, settings);
    });
    return this.adminView();
  }

  // ───── Customer keys ─────

  /** Platform providers a customer can bring a key for: those that serve a public model. */
  async #offeredProviders() {
    const platform = await this.db.organization.findFirst({
      where: { isPlatform: true, deletedAt: null },
      select: { id: true },
    });
    if (!platform) return [];
    const providers = await this.db.provider.findMany({
      where: {
        organizationId: platform.id,
        deletedAt: null,
        enabled: true,
        models: { some: { isPublic: true, enabled: true, deletedAt: null } },
      },
      select: {
        id: true,
        slug: true,
        name: true,
        type: true,
        models: {
          where: { isPublic: true, enabled: true, deletedAt: null },
          select: { slug: true },
          orderBy: { slug: 'asc' },
        },
      },
      orderBy: { slug: 'asc' },
    });
    return providers.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      type: p.type.toLowerCase().replaceAll('_', '-'),
      models: p.models.map((m) => m.slug),
    }));
  }

  /** What the portal shows: whether BYOK is on, the fee, the providers on offer and own keys. */
  async overview(ctx: OrgContext) {
    const [settings, providers, keys] = await Promise.all([
      this.settings(),
      this.#offeredProviders(),
      this.db.customerProviderKey.findMany({
        where: { organizationId: ctx.organizationId },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const providerOf = new Map(providers.map((p) => [p.id, p]));
    return {
      enabled: settings.enabled,
      feePercent: settings.feePercent,
      providers,
      keys: keys.map((k) => this.#view(k, providerOf.get(k.providerId))),
    };
  }

  #view(
    k: {
      id: string;
      providerId: string;
      name: string;
      last4: string;
      baseUrl: string | null;
      enabled: boolean;
      fallback: boolean;
      createdAt: Date;
      updatedAt: Date;
    },
    provider?: { slug: string; name: string },
  ) {
    return {
      id: k.id,
      providerId: k.providerId,
      // Null when the operator stopped offering the provider: the key is then unused.
      provider: provider ? { slug: provider.slug, name: provider.name } : null,
      name: k.name,
      secret: mask(k.last4),
      baseUrl: k.baseUrl,
      enabled: k.enabled,
      fallback: k.fallback,
      createdAt: k.createdAt.toISOString(),
      updatedAt: k.updatedAt.toISOString(),
    };
  }

  async create(ctx: OrgContext, input: CustomerKeyInput) {
    const settings = await this.settings();
    if (!settings.enabled)
      throw new DiRouterError('forbidden', {
        message: 'Bringing your own provider key is not enabled on this platform',
      });
    const org = await this.db.organization.findUnique({
      where: { id: ctx.organizationId },
      select: { isPlatform: true },
    });
    if (org?.isPlatform)
      throw invalid('The platform organization uses provider credentials, not customer keys');
    const provider = (await this.#offeredProviders()).find((p) => p.id === input.providerId);
    if (!provider) throw invalid('providerId is not a provider this platform offers');
    assertSecret(input.secret);
    await this.#assertBaseUrl(input.baseUrl);
    const id = prefixedId('cpk');
    try {
      await this.db.$transaction(async (tx) => {
        await tx.customerProviderKey.create({
          data: {
            id,
            organizationId: ctx.organizationId,
            providerId: provider.id,
            name: input.name?.trim() || provider.name,
            ...this.#encrypt(id, input.secret),
            baseUrl: input.baseUrl ?? null,
            fallback: input.fallback ?? false,
            enabled: input.enabled ?? true,
            createdById: ctx.userId,
          },
        });
        await this.#audit(tx, ctx, 'byok.key_created', 'customer_provider_key', id, {
          providerId: provider.id,
          fallback: input.fallback ?? false,
          baseUrl: input.baseUrl ?? null,
        });
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw new DiRouterError('conflict', {
          message: 'This organization already has a key for that provider; change or delete it',
        });
      throw error;
    }
    return this.#one(ctx, id);
  }

  async update(ctx: OrgContext, id: string, input: Partial<Omit<CustomerKeyInput, 'providerId'>>) {
    await this.#load(ctx, id);
    if (input.secret !== undefined) assertSecret(input.secret);
    if (input.baseUrl !== undefined) await this.#assertBaseUrl(input.baseUrl);
    // The secret itself never reaches the audit log.
    const { secret, ...changed } = input;
    await this.db.$transaction(async (tx) => {
      await tx.customerProviderKey.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(secret !== undefined ? this.#encrypt(id, secret) : {}),
          ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
          ...(input.fallback !== undefined ? { fallback: input.fallback } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        },
      });
      await this.#audit(tx, ctx, 'byok.key_updated', 'customer_provider_key', id, {
        ...changed,
        ...(secret !== undefined ? { secret: 'replaced' } : {}),
      });
    });
    return this.#one(ctx, id);
  }

  async remove(ctx: OrgContext, id: string) {
    await this.#load(ctx, id);
    await this.db.$transaction(async (tx) => {
      await tx.customerProviderKey.delete({ where: { id } });
      await this.#audit(tx, ctx, 'byok.key_deleted', 'customer_provider_key', id);
    });
  }

  /** The key of this organization, or 404: another organization's key does not exist here. */
  async #load(ctx: OrgContext, id: string) {
    const key = await this.db.customerProviderKey.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    if (!key) throw notFound();
    return key;
  }

  async #one(ctx: OrgContext, id: string) {
    const key = await this.#load(ctx, id);
    const provider = await this.db.provider.findUnique({
      where: { id: key.providerId },
      select: { slug: true, name: true },
    });
    return this.#view(key, provider ?? undefined);
  }

  #encrypt(id: string, secret: string) {
    const secretEnc = encrypt(this.env.MASTER_KEY, secret, id);
    return { secretEnc, keyVersion: keyVersionOf(secretEnc), last4: secret.slice(-4) };
  }

  /** SSRF guard on the customer's endpoint (see the file comment). */
  async #assertBaseUrl(baseUrl: string | null | undefined) {
    if (baseUrl === null || baseUrl === undefined) return;
    // Enforced unless NODE_ENV is exactly development or test; an unset value enforces.
    const production = ssrfGuardEnforced(this.env.NODE_ENV);
    const problem = byokBaseUrlProblem(baseUrl, production);
    if (problem) throw invalid(problem);
    if (production) await assertPublicUrls([baseUrl]);
  }

  #audit(
    db: AuditClient,
    ctx: OrgContext,
    action: string,
    targetType: string,
    targetId: string,
    diff?: object,
  ) {
    return recordAudit(db, ctx, { action, targetType, targetId, diff });
  }
}
