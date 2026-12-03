/**
 * Public status page and provider SLOs (card 36.6).
 *
 * - The status page shows every provider of the platform that serves a public model, and those
 *   models: current state, uptime and latency of the last 30 days and a bar per day, all computed
 *   from `provider_health_samples` (the periodic probes of card 12.3). An outage therefore shows
 *   up by itself as soon as the probes fail, before anyone writes an incident.
 * - Incidents are written by the operator: a title, an impact, the affected providers and models,
 *   and a timeline of updates that ends with `resolved`.
 * - Subscriptions: an RSS feed of the incident updates, and webhooks that receive every incident
 *   change as signed JSON. A webhook URL is entered by an anonymous visitor, so it goes through the
 *   outbound URL policy, subscribing is rate limited, and a webhook that keeps failing is disabled.
 * - An SLO is an availability target for one provider (or all of an organization's providers)
 *   over a window; its error budget is computed from the same samples.
 *
 * A provider is public by slug and name only; ids, base URLs and credentials never leave here.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  DiRouterError,
  type Logger,
  prefixedId,
  RateLimitError,
  ssrfGuardEnforced,
} from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import {
  checkOutboundUrl,
  checkUrlSyntax,
  type PinnedPost,
  postPinned,
  safePost,
  signedWebhookHeaders,
} from '../alerts/alert-url.js';
import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { LOGGER } from '../infra/tokens.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { TtlCache } from '../portal/public-access.js';
import type { OrgContext } from '../rbac/org.guard.js';
import {
  bestState,
  type ComponentState,
  errorBudget,
  overallState,
  RECENT_MINUTES,
  rssFeed,
  stateFromRecent,
  uptimePercent,
} from './error-budget.js';

export const STATUS_WINDOW_DAYS = 30;
export const INCIDENT_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export const INCIDENT_IMPACTS = ['minor', 'major', 'critical', 'maintenance'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export type IncidentImpact = (typeof INCIDENT_IMPACTS)[number];
/** Webhook subscriptions one client address may create per hour, and the most there can be. */
export const SUBSCRIPTIONS_PER_HOUR = 5;
export const MAX_SUBSCRIPTIONS = 1000;
/** Webhooks one host can have: the page must not become a way to aim many requests at one site. */
export const MAX_SUBSCRIPTIONS_PER_HOST = 3;
/** Consecutive failed deliveries after which a webhook is disabled. */
export const MAX_DELIVERY_FAILURES = 10;
const DAY_MS = 86_400_000;
const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);

/**
 * One spelling of a webhook URL, so the "already subscribed" and per-host rules cannot be walked
 * around by writing the same address differently: scheme and host in lower case and without a
 * default port or a trailing dot, no fragment (it is never sent). Path and query are kept as they
 * are, since they can be case sensitive on the receiving side. Undefined for what is not a URL.
 */
export function canonicalWebhookUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  url.hash = '';
  if (url.hostname.endsWith('.')) url.hostname = url.hostname.replace(/\.+$/, '');
  return url.toString();
}

export interface IncidentInput {
  title: string;
  impact: IncidentImpact;
  status?: IncidentStatus | undefined;
  message: string;
  providers?: string[] | undefined;
  models?: string[] | undefined;
}

export interface SloInput {
  name: string;
  providerId?: string | null | undefined;
  targetPercent: number;
  windowDays?: number | undefined;
}

type IncidentRow = {
  id: string;
  title: string;
  status: string;
  impact: string;
  providers: string[];
  models: string[];
  startedAt: Date;
  resolvedAt: Date | null;
  updates: { id: string; status: string; message: string; createdAt: Date }[];
};

/** An incident as anyone may see it: no author, no internal ids beyond its own. */
function incidentView(row: IncidentRow) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    impact: row.impact,
    providers: row.providers,
    models: row.models,
    startedAt: row.startedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    updates: row.updates.map((u) => ({
      id: u.id,
      status: u.status,
      message: u.message,
      createdAt: u.createdAt.toISOString(),
    })),
  };
}
export type PublicIncident = ReturnType<typeof incidentView>;

const UPDATES = { orderBy: { createdAt: 'desc' as const } };

@Injectable()
export class StatusPageService {
  readonly #cache = new TtlCache();
  /** Deliveries still on their way; awaited by `idle()` in tests and on shutdown. */
  readonly #pending = new Set<Promise<unknown>>();
  /** The DNS part of the outbound URL policy; replaced in tests to see when it is asked. */
  outboundCheck: typeof checkOutboundUrl = checkOutboundUrl;
  /** The request of a delivery; replaced in tests so none leaves the process. */
  post: PinnedPost = postPinned;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  get db() {
    return this.prisma.client;
  }

  clearCache(): void {
    this.#cache.clear();
  }

  /** Resolves when every webhook delivery started so far has finished. */
  async idle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  // ───────────── public status ─────────────

  status() {
    return this.#cache.get('status', () => this.#loadStatus());
  }

  async #loadStatus() {
    const now = Date.now();
    const from = new Date(now - STATUS_WINDOW_DAYS * DAY_MS);
    const recent = new Date(now - RECENT_MINUTES * 60_000);
    const platform = await this.db.organization.findFirst({
      where: { isPlatform: true, deletedAt: null },
      select: { id: true },
    });
    const incidents = await this.db.statusIncident.findMany({
      where: { OR: [{ resolvedAt: null }, { resolvedAt: { gte: from } }] },
      orderBy: { startedAt: 'desc' },
      include: { updates: UPDATES },
      take: 100,
    });
    const active = incidents.filter((i) => i.resolvedAt === null);
    const base = {
      generatedAt: new Date(now).toISOString(),
      windowDays: STATUS_WINDOW_DAYS,
      incidents: {
        active: active.map(incidentView),
        recent: incidents.filter((i) => i.resolvedAt !== null).map(incidentView),
      },
    };
    if (!platform)
      return {
        ...base,
        state: overallState(
          [],
          active.map((i) => i.impact),
        ),
        providers: [],
        models: [],
      };

    const [totals, daily, models] = await Promise.all([
      this.db.$queryRaw<Record<string, unknown>[]>`
        SELECT p."id", p."slug", p."name",
               count(s."id")::int AS samples,
               count(s."id") FILTER (WHERE s."ok")::int AS ok,
               avg(s."latency_ms") FILTER (WHERE s."ok") AS latency_ms,
               max(s."checked_at") AS last_checked_at,
               max(s."checked_at") FILTER (WHERE s."ok") AS last_ok_at
        FROM "providers" p
        LEFT JOIN "provider_health_samples" s
          ON s."provider_id" = p."id" AND s."checked_at" >= ${from}
        WHERE p."organization_id" = ${platform.id} AND p."deleted_at" IS NULL AND p."enabled"
          AND EXISTS (
            SELECT 1 FROM "models" m
            WHERE m."provider_id" = p."id" AND m."is_public" AND m."enabled"
              AND m."deleted_at" IS NULL)
        GROUP BY p."id", p."slug", p."name"
        ORDER BY p."slug"`,
      this.db.$queryRaw<Record<string, unknown>[]>`
        SELECT s."provider_id",
               to_char(date_trunc('day', s."checked_at" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
               count(*)::int AS samples, count(*) FILTER (WHERE s."ok")::int AS ok
        FROM "provider_health_samples" s
        JOIN "providers" p ON p."id" = s."provider_id"
        WHERE p."organization_id" = ${platform.id} AND s."checked_at" >= ${from}
        GROUP BY s."provider_id", 2
        ORDER BY 2`,
      this.db.model.findMany({
        where: { organizationId: platform.id, isPublic: true, enabled: true, deletedAt: null },
        orderBy: { slug: 'asc' },
        select: { slug: true, displayName: true, providerId: true },
      }),
    ]);

    // The last minutes, per credential: a provider is probed once per credential.
    const providerIds = totals.map((row) => String(row.id));
    const recentRows = await this.db.$queryRaw<Record<string, unknown>[]>`
      WITH r AS (
        SELECT s."provider_id", s."credential_id", s."ok", s."checked_at",
               max(s."checked_at") FILTER (WHERE s."ok")
                 OVER (PARTITION BY s."provider_id", s."credential_id") AS last_ok
        FROM "provider_health_samples" s
        WHERE s."provider_id" = ANY(${providerIds}) AND s."checked_at" >= ${recent})
      SELECT r."provider_id",
             count(*)::int AS samples,
             count(*) FILTER (WHERE r."ok")::int AS ok,
             count(*) FILTER (WHERE NOT r."ok" AND (r.last_ok IS NULL OR r."checked_at" > r.last_ok))::int
               AS trailing_failures
      FROM r
      GROUP BY r."provider_id", r."credential_id"`;
    const stateOf = (providerId: string): ComponentState =>
      bestState(
        recentRows
          .filter((row) => row.provider_id === providerId)
          .map((row) =>
            stateFromRecent({
              samples: Number(row.samples),
              ok: Number(row.ok),
              trailingFailures: Number(row.trailing_failures),
            }),
          ),
      );

    const providers = await Promise.all(
      totals.map(async (row) => {
        const id = String(row.id);
        const samples = Number(row.samples);
        const state = stateOf(id);
        // When the trouble began: the first failed probe after the last one that succeeded.
        let since: string | null = null;
        if (state === 'outage' || state === 'degraded') {
          const lastOk = row.last_ok_at instanceof Date ? row.last_ok_at : from;
          const first = await this.db.providerHealthSample.findFirst({
            where: { providerId: id, ok: false, checkedAt: { gt: lastOk } },
            orderBy: { checkedAt: 'asc' },
            select: { checkedAt: true },
          });
          since = first?.checkedAt.toISOString() ?? null;
        }
        return {
          id,
          slug: String(row.slug),
          name: String(row.name),
          state,
          since,
          samples,
          uptimePercent: uptimePercent(Number(row.ok), samples),
          latencyMs: row.latency_ms === null ? null : Math.round(Number(row.latency_ms)),
          lastCheckedAt: iso(row.last_checked_at),
          daily: daily
            .filter((d) => d.provider_id === id)
            .map((d) => ({
              day: String(d.day),
              samples: Number(d.samples),
              uptimePercent: uptimePercent(Number(d.ok), Number(d.samples)),
            })),
        };
      }),
    );
    const byId = new Map(providers.map((p) => [p.id, p]));
    return {
      ...base,
      state: overallState(
        providers.map((p) => p.state),
        active.map((i) => i.impact),
      ),
      // The internal id was only needed to join; it is not part of the answer.
      providers: providers.map(({ id: _id, ...rest }) => rest),
      models: models.flatMap((m) => {
        const p = byId.get(m.providerId);
        if (!p) return [];
        return {
          slug: m.slug,
          name: m.displayName ?? m.slug,
          provider: p.slug,
          state: p.state,
          uptimePercent: p.uptimePercent,
          latencyMs: p.latencyMs,
        };
      }),
    };
  }

  /** RSS 2.0: one item per incident update, newest first. */
  rss(): Promise<string> {
    return this.#cache.get('rss', async () => {
      const updates = await this.db.statusIncidentUpdate.findMany({
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: { incident: { select: { title: true, impact: true } } },
      });
      const link = `${this.env.PUBLIC_PORTAL_URL.replace(/\/+$/, '')}/status`;
      return rssFeed(
        { title: 'DiRouter status', link, description: 'Incidents and maintenance of the service' },
        updates.map((u) => ({
          id: u.id,
          title: `[${u.status}] ${u.incident.title}`,
          description: u.message,
          at: u.createdAt,
        })),
      );
    });
  }

  // ───────────── webhook subscriptions ─────────────

  /**
   * Subscribes a webhook. The answer is the only time the signing secret and the unsubscribe token
   * are shown. Subscribing the same URL again is refused, so nobody can reset another's secret.
   */
  async subscribe(raw: string, ip: string) {
    const production = this.env.NODE_ENV === 'production';
    const refuse = (error: string) =>
      new DiRouterError('invalid_request', { message: `url: ${error}`, status: 400 });
    const check = checkUrlSyntax(raw, production);
    const url = check.ok ? canonicalWebhookUrl(raw) : undefined;
    if (!check.ok || !url) throw refuse(check.ok ? 'url is not a valid absolute URL' : check.error);
    // Counted before anything that costs a lookup: an anonymous visitor must not be able to make
    // the server resolve names without limit.
    const key = `portal:status-subscribe:${ip}`;
    const count = await this.valkey.client.incr(key).catch(() => 0);
    if (count === 1) await this.valkey.client.expire(key, 3_600).catch(() => undefined);
    if (count > SUBSCRIPTIONS_PER_HOUR)
      throw new RateLimitError({
        message: 'Too many subscriptions from this address; try again later',
        retryAfterMs: 3_600_000,
      });
    if ((await this.db.statusSubscription.count()) >= MAX_SUBSCRIPTIONS)
      throw new DiRouterError('service_unavailable', {
        message: 'No more webhook subscriptions can be added; use the RSS feed',
      });
    if (await this.db.statusSubscription.findUnique({ where: { url }, select: { id: true } }))
      throw new DiRouterError('conflict', { message: 'This URL is already subscribed' });
    // Stored URLs are canonical, so every URL of a host starts with one of these.
    const { hostname } = new URL(url);
    const sameHost = await this.db.statusSubscription.count({
      where: {
        OR: ['http', 'https'].flatMap((scheme) =>
          ['/', ':'].map((end) => ({ url: { startsWith: `${scheme}://${hostname}${end}` } })),
        ),
      },
    });
    if (sameHost >= MAX_SUBSCRIPTIONS_PER_HOST)
      throw new DiRouterError('conflict', {
        message: `This host already has ${String(MAX_SUBSCRIPTIONS_PER_HOST)} webhook subscriptions`,
      });
    // In production the host must also resolve to public addresses only, now and at every delivery.
    const allowed = await this.outboundCheck(url, { production });
    if (!allowed.ok) throw refuse(allowed.error);
    const secret = randomBytes(24).toString('base64url');
    const token = randomBytes(24).toString('base64url');
    const row = await this.db.statusSubscription.create({
      data: { id: prefixedId('sub'), url, secret, tokenHash: sha256(token) },
    });
    return { id: row.id, url: row.url, secret, unsubscribeToken: token };
  }

  async unsubscribe(token: string): Promise<void> {
    const removed = await this.db.statusSubscription.deleteMany({
      where: { tokenHash: sha256(token) },
    });
    if (removed.count === 0)
      throw new DiRouterError('not_found', { message: 'subscription not found', status: 404 });
  }

  /** Operator view: where incidents are sent, without the signing secrets. */
  async subscriptions() {
    const rows = await this.db.statusSubscription.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(({ secret: _secret, tokenHash: _tokenHash, ...rest }) => rest);
  }

  async removeSubscription(id: string): Promise<void> {
    const removed = await this.db.statusSubscription.deleteMany({ where: { id } });
    if (removed.count === 0)
      throw new DiRouterError('not_found', { message: 'subscription not found', status: 404 });
  }

  /** Sends an incident change to every enabled webhook, in the background. */
  #notify(type: 'incident.created' | 'incident.updated', incident: PublicIncident): void {
    const run = this.#deliverAll(type, incident).catch((error: unknown) => {
      this.logger.warn({ err: error }, 'status webhook delivery failed');
    });
    this.#pending.add(run);
    void run.finally(() => this.#pending.delete(run));
  }

  async #deliverAll(type: string, incident: PublicIncident): Promise<void> {
    const subscriptions = await this.db.statusSubscription.findMany({ where: { enabled: true } });
    const body = JSON.stringify({ type, sentAt: new Date().toISOString(), incident });
    // One id for this change of the incident; every subscriber gets it under its own signature.
    const deliveryId = prefixedId('dlv');
    await Promise.all(
      subscriptions.map(async (sub) => {
        const error = await this.#post(sub.url, sub.secret, body, deliveryId);
        if (error === undefined)
          await this.db.statusSubscription.update({
            where: { id: sub.id },
            data: { failures: 0, lastDeliveredAt: new Date(), lastError: null },
          });
        else
          await this.db.statusSubscription.update({
            where: { id: sub.id },
            data: {
              failures: { increment: 1 },
              lastError: error.slice(0, 200),
              enabled: sub.failures + 1 < MAX_DELIVERY_FAILURES,
            },
          });
      }),
    );
  }

  /**
   * One signed POST. The URL was entered by an anonymous visitor, so it is checked again at every
   * delivery and the connection goes to the address that was checked (a name that resolves
   * differently the second time gets nowhere); a redirect is a failed delivery. Returns the
   * error, or undefined on success.
   */
  async #post(
    url: string,
    secret: string,
    body: string,
    deliveryId: string,
  ): Promise<string | undefined> {
    const sent = await safePost(
      url,
      {
        // Signed over the time, the delivery id and the body (`signedWebhookHeaders`).
        headers: signedWebhookHeaders(body, secret, deliveryId),
        body,
        timeoutMs: 10_000,
      },
      { production: ssrfGuardEnforced(this.env.NODE_ENV), post: this.post },
    );
    return sent.ok ? undefined : sent.error;
  }

  // ───────────── incidents (operator) ─────────────

  #audit(
    db: AuditClient,
    org: OrgContext,
    action: string,
    targetType: string,
    targetId: string,
    diff?: object,
  ) {
    return recordAudit(db, org, { action, targetType, targetId, diff });
  }

  async incidents() {
    const rows = await this.db.statusIncident.findMany({
      orderBy: { startedAt: 'desc' },
      include: { updates: UPDATES },
      take: 200,
    });
    return rows.map(incidentView);
  }

  async #incident(id: string) {
    const row = await this.db.statusIncident.findUnique({
      where: { id },
      include: { updates: UPDATES },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'incident not found', status: 404 });
    return row;
  }

  async createIncident(org: OrgContext, input: IncidentInput) {
    const status = input.status ?? 'investigating';
    const now = new Date();
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.statusIncident.create({
        data: {
          id: prefixedId('inc'),
          title: input.title,
          impact: input.impact,
          status,
          providers: input.providers ?? [],
          models: input.models ?? [],
          startedAt: now,
          resolvedAt: status === 'resolved' ? now : null,
          createdById: org.userId,
          updates: {
            create: {
              id: prefixedId('inu'),
              status,
              message: input.message,
              createdById: org.userId,
              createdAt: now,
            },
          },
        },
        include: { updates: UPDATES },
      });
      await this.#audit(tx, org, 'status_incident.created', 'status_incident', created.id, {
        title: created.title,
        impact: created.impact,
      });
      return created;
    });
    this.clearCache();
    const view = incidentView(row);
    this.#notify('incident.created', view);
    return view;
  }

  /** A new line on the incident's timeline; `resolved` closes it, any other status reopens it. */
  async addUpdate(org: OrgContext, id: string, input: { status: IncidentStatus; message: string }) {
    await this.#incident(id);
    const now = new Date();
    await this.db.$transaction(async (tx) => {
      await tx.statusIncidentUpdate.create({
        data: {
          id: prefixedId('inu'),
          incidentId: id,
          status: input.status,
          message: input.message,
          createdById: org.userId,
          createdAt: now,
        },
      });
      await tx.statusIncident.update({
        where: { id },
        data: { status: input.status, resolvedAt: input.status === 'resolved' ? now : null },
      });
      await this.#audit(tx, org, 'status_incident.updated', 'status_incident', id, {
        status: input.status,
      });
    });
    this.clearCache();
    const view = incidentView(await this.#incident(id));
    this.#notify('incident.updated', view);
    return view;
  }

  /** Corrects the title, impact or affected components without adding to the timeline. */
  async editIncident(
    org: OrgContext,
    id: string,
    input: Partial<Pick<IncidentInput, 'title' | 'impact' | 'providers' | 'models'>>,
  ) {
    await this.#incident(id);
    await this.db.$transaction(async (tx) => {
      await tx.statusIncident.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.impact !== undefined ? { impact: input.impact } : {}),
          ...(input.providers !== undefined ? { providers: input.providers } : {}),
          ...(input.models !== undefined ? { models: input.models } : {}),
        },
      });
      await this.#audit(tx, org, 'status_incident.edited', 'status_incident', id, {
        fields: Object.keys(input),
      });
    });
    this.clearCache();
    return incidentView(await this.#incident(id));
  }

  async removeIncident(org: OrgContext, id: string): Promise<void> {
    const row = await this.#incident(id);
    await this.db.$transaction(async (tx) => {
      await tx.statusIncident.delete({ where: { id } });
      await this.#audit(tx, org, 'status_incident.deleted', 'status_incident', id, {
        title: row.title,
      });
    });
    this.clearCache();
  }

  // ───────────── SLOs ─────────────

  async #sloProvider(org: OrgContext, providerId: string | null | undefined) {
    if (!providerId) return;
    const found = await this.db.provider.findFirst({
      where: { id: providerId, organizationId: org.organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!found)
      throw new DiRouterError('not_found', { message: 'provider not found', status: 404 });
  }

  /** Every SLO of the organization with its error budget over the SLO's own window. */
  async slos(org: OrgContext) {
    const rows = await this.db.providerSlo.findMany({
      where: { organizationId: org.organizationId },
      orderBy: { createdAt: 'asc' },
    });
    const providers = await this.db.provider.findMany({
      where: { organizationId: org.organizationId, deletedAt: null },
      select: { id: true, name: true, slug: true },
    });
    const now = Date.now();
    return Promise.all(
      rows.map(async (slo) => {
        const provider = providers.find((p) => p.id === slo.providerId);
        const ids = slo.providerId ? [slo.providerId] : providers.map((p) => p.id);
        const from = new Date(now - slo.windowDays * DAY_MS);
        const [totals] = await this.db.$queryRaw<Record<string, unknown>[]>`
          SELECT count(*)::int AS samples, count(*) FILTER (WHERE NOT s."ok")::int AS failures
          FROM "provider_health_samples" s
          WHERE s."provider_id" = ANY(${ids}) AND s."checked_at" >= ${from}`;
        const targetPercent = Number(slo.targetPercent);
        return {
          id: slo.id,
          name: slo.name,
          providerId: slo.providerId,
          providerName: slo.providerId ? (provider?.name ?? null) : null,
          targetPercent,
          windowDays: slo.windowDays,
          createdAt: slo.createdAt.toISOString(),
          budget: errorBudget({
            samples: Number(totals?.samples ?? 0),
            failures: Number(totals?.failures ?? 0),
            targetPercent,
            windowDays: slo.windowDays,
          }),
        };
      }),
    );
  }

  async createSlo(org: OrgContext, input: SloInput) {
    await this.#sloProvider(org, input.providerId);
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.providerSlo.create({
        data: {
          id: prefixedId('slo'),
          organizationId: org.organizationId,
          name: input.name,
          providerId: input.providerId ?? null,
          targetPercent: input.targetPercent,
          windowDays: input.windowDays ?? STATUS_WINDOW_DAYS,
        },
      });
      await this.#audit(tx, org, 'slo.created', 'slo', created.id, {
        name: created.name,
        targetPercent: input.targetPercent,
      });
      return created;
    });
    return (await this.slos(org)).find((slo) => slo.id === row.id);
  }

  async #sloOwned(org: OrgContext, id: string) {
    const row = await this.db.providerSlo.findFirst({
      where: { id, organizationId: org.organizationId },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'SLO not found', status: 404 });
    return row;
  }

  async updateSlo(org: OrgContext, id: string, input: Partial<SloInput>) {
    await this.#sloOwned(org, id);
    await this.#sloProvider(org, input.providerId);
    await this.db.$transaction(async (tx) => {
      await tx.providerSlo.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
          ...(input.targetPercent !== undefined ? { targetPercent: input.targetPercent } : {}),
          ...(input.windowDays !== undefined ? { windowDays: input.windowDays } : {}),
        },
      });
      await this.#audit(tx, org, 'slo.updated', 'slo', id, { fields: Object.keys(input) });
    });
    return (await this.slos(org)).find((slo) => slo.id === id);
  }

  async removeSlo(org: OrgContext, id: string): Promise<void> {
    const row = await this.#sloOwned(org, id);
    await this.db.$transaction(async (tx) => {
      await tx.providerSlo.delete({ where: { id } });
      await this.#audit(tx, org, 'slo.deleted', 'slo', id, { name: row.name });
    });
  }
}
