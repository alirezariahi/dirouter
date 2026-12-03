/**
 * Customer notifications in the control plane (card 36.2): each organization's settings and its
 * portal inbox, and the operator's announcement banner. Detecting events and delivering them to
 * email, webhook and Telegram is the worker's job (apps/worker/src/customer-notifications.ts);
 * this service only stores what the customer chose and shows what the worker wrote.
 */
import {
  type EventPreferences,
  NOTIFY_CHANNELS,
  NOTIFY_EVENTS,
  type NotifyChannel,
  type NotifyEvent,
  type Prisma,
  readEventPreferences,
} from '@dirouter/db';
import { DiRouterError, prefixedId, ssrfGuardEnforced } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { checkUrlSyntax } from '../alerts/alert-url.js';
import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { ENV, type Env } from '../env.js';
import { MailService } from '../infra/mail.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import { TtlCache } from '../portal/public-access.js';
import type { OrgContext } from '../rbac/org.guard.js';

export const ANNOUNCEMENT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type AnnouncementSeverity = (typeof ANNOUNCEMENT_SEVERITIES)[number];
/** Shown instead of the stored webhook secret; sending it back keeps the stored value. */
export const SECRET_PLACEHOLDER = '***';

export interface PreferenceInput {
  events?:
    Partial<Record<NotifyEvent, { enabled: boolean; channels: NotifyChannel[] }>> | undefined;
  /** `null` removes the value. */
  webhookUrl?: string | null | undefined;
  webhookSecret?: string | null | undefined;
  telegramChatId?: string | null | undefined;
  lowBalanceUsd?: string | null | undefined;
}

export interface AnnouncementInput {
  title: string;
  body: string;
  severity?: AnnouncementSeverity | undefined;
  startsAt?: string | undefined;
  endsAt?: string | null | undefined;
}

const invalid = (message: string) => new DiRouterError('invalid_request', { message, status: 400 });

@Injectable()
export class NotificationsService {
  readonly #cache = new TtlCache();

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MailService) private readonly mail: MailService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  clearCache(): void {
    this.#cache.clear();
  }

  // ───────────── preferences ─────────────

  #view(
    row: {
      events: unknown;
      webhookUrl: string | null;
      webhookSecret: string | null;
      telegramChatId: string | null;
      lowBalanceUsd: { toFixed(digits: number): string } | null;
    } | null,
  ) {
    return {
      events: readEventPreferences(row?.events),
      webhookUrl: row?.webhookUrl ?? null,
      // The secret is never read back; the portal shows a placeholder when one is stored.
      hasWebhookSecret: Boolean(row?.webhookSecret),
      telegramChatId: row?.telegramChatId ?? null,
      lowBalanceUsd: row?.lowBalanceUsd ? row.lowBalanceUsd.toFixed(8) : null,
      // What the deployment can deliver: the portal greys out the rest.
      available: {
        email: this.mail.enabled,
        webhook: true,
        telegram: Boolean(this.env.NOTIFY_TELEGRAM_BOT_TOKEN),
      },
      eventTypes: NOTIFY_EVENTS,
      channelTypes: NOTIFY_CHANNELS,
    };
  }

  async preferences(org: OrgContext) {
    return this.#view(
      await this.db.notificationPreference.findUnique({
        where: { organizationId: org.organizationId },
      }),
    );
  }

  /** Stores the whole of what was sent; fields left out keep their value. */
  async updatePreferences(org: OrgContext, input: PreferenceInput) {
    const stored = await this.db.notificationPreference.findUnique({
      where: { organizationId: org.organizationId },
    });
    const webhookUrl =
      input.webhookUrl === undefined ? (stored?.webhookUrl ?? null) : input.webhookUrl;
    const telegramChatId =
      input.telegramChatId === undefined ? (stored?.telegramChatId ?? null) : input.telegramChatId;
    if (input.webhookUrl) {
      const check = checkUrlSyntax(input.webhookUrl, ssrfGuardEnforced(this.env.NODE_ENV));
      if (!check.ok) throw invalid(`webhookUrl: ${check.error}`);
    }
    // Events left out of the request keep what is stored.
    const events: EventPreferences = readEventPreferences({
      ...readEventPreferences(stored?.events),
      ...input.events,
    });
    // A channel that cannot reach anyone is refused now, not silently skipped at delivery.
    for (const event of NOTIFY_EVENTS) {
      const channels = events[event].channels;
      if (channels.includes('webhook') && !webhookUrl)
        throw invalid(`events.${event}: the webhook channel needs a webhook URL`);
      if (channels.includes('telegram') && !telegramChatId)
        throw invalid(`events.${event}: the Telegram channel needs a chat id`);
    }
    const webhookSecret =
      input.webhookSecret === undefined || input.webhookSecret === SECRET_PLACEHOLDER
        ? undefined
        : input.webhookSecret || null;
    const data = {
      events: events as unknown as Prisma.InputJsonValue,
      webhookUrl,
      telegramChatId,
      ...(webhookSecret !== undefined ? { webhookSecret } : {}),
      // Without a URL the secret has nothing to sign.
      ...(webhookUrl === null ? { webhookSecret: null } : {}),
      ...(input.lowBalanceUsd !== undefined
        ? // A new threshold starts a new watch: the next dip below it notifies.
          { lowBalanceUsd: input.lowBalanceUsd, lowBalanceNotifiedAt: null }
        : {}),
    };
    const row = await this.db.$transaction(async (tx) => {
      const saved = await tx.notificationPreference.upsert({
        where: { organizationId: org.organizationId },
        create: { organizationId: org.organizationId, ...data },
        update: data,
      });
      await recordAudit(tx, org, {
        action: 'notification_preferences.updated',
        targetType: 'organization',
        targetId: org.organizationId,
        // Field names only: the webhook secret and URL do not belong in the audit trail.
        diff: { fields: Object.keys(input) },
      });
      return saved;
    });
    return this.#view(row);
  }

  // ───────────── inbox ─────────────

  async inbox(org: OrgContext, query: { limit: number; unread?: boolean | undefined }) {
    const where = { organizationId: org.organizationId };
    const [items, unread] = await Promise.all([
      this.db.customerNotification.findMany({
        where: { ...where, ...(query.unread ? { readAt: null } : {}) },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
      }),
      this.db.customerNotification.count({ where: { ...where, readAt: null } }),
    ]);
    return {
      unread,
      items: items.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        body: n.body,
        data: n.data,
        readAt: n.readAt?.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }

  async markRead(org: OrgContext, id: string) {
    const changed = await this.db.customerNotification.updateMany({
      where: { id, organizationId: org.organizationId },
      data: { readAt: new Date() },
    });
    if (changed.count === 0)
      throw new DiRouterError('not_found', { message: 'notification not found', status: 404 });
    return { read: true };
  }

  async markAllRead(org: OrgContext) {
    const changed = await this.db.customerNotification.updateMany({
      where: { organizationId: org.organizationId, readAt: null },
      data: { readAt: new Date() },
    });
    return { read: changed.count };
  }

  // ───────────── announcements ─────────────

  /** What the portal's banner shows now: started and not yet ended, newest first. */
  activeAnnouncements() {
    return this.#cache.get('announcements', async () => {
      const now = new Date();
      const rows = await this.db.announcement.findMany({
        where: { startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        orderBy: { startsAt: 'desc' },
        take: 5,
      });
      return rows.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body,
        severity: a.severity,
        startsAt: a.startsAt.toISOString(),
        endsAt: a.endsAt?.toISOString() ?? null,
      }));
    });
  }

  announcements() {
    return this.db.announcement.findMany({ orderBy: { startsAt: 'desc' }, take: 200 });
  }

  #window(startsAt: Date, endsAt: Date | null) {
    if (endsAt && endsAt.getTime() <= startsAt.getTime())
      throw invalid('endsAt must be after startsAt');
  }

  async #auditAnnouncement(
    db: AuditClient,
    org: OrgContext,
    action: string,
    id: string,
    title: string,
  ) {
    await recordAudit(db, org, {
      action,
      targetType: 'announcement',
      targetId: id,
      diff: { title },
    });
  }

  async createAnnouncement(org: OrgContext, input: AnnouncementInput) {
    const startsAt = input.startsAt ? new Date(input.startsAt) : new Date();
    const endsAt = input.endsAt ? new Date(input.endsAt) : null;
    this.#window(startsAt, endsAt);
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.announcement.create({
        data: {
          id: prefixedId('ann'),
          title: input.title,
          body: input.body,
          severity: input.severity ?? 'info',
          startsAt,
          endsAt,
          createdById: org.userId,
        },
      });
      await this.#auditAnnouncement(tx, org, 'announcement.created', created.id, created.title);
      return created;
    });
    this.clearCache();
    return row;
  }

  async #announcement(id: string) {
    const row = await this.db.announcement.findUnique({ where: { id } });
    if (!row)
      throw new DiRouterError('not_found', { message: 'announcement not found', status: 404 });
    return row;
  }

  async updateAnnouncement(org: OrgContext, id: string, input: Partial<AnnouncementInput>) {
    const stored = await this.#announcement(id);
    const startsAt = input.startsAt ? new Date(input.startsAt) : stored.startsAt;
    const endsAt =
      input.endsAt === undefined ? stored.endsAt : input.endsAt ? new Date(input.endsAt) : null;
    this.#window(startsAt, endsAt);
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.announcement.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.severity !== undefined ? { severity: input.severity } : {}),
          startsAt,
          endsAt,
        },
      });
      await this.#auditAnnouncement(tx, org, 'announcement.updated', id, updated.title);
      return updated;
    });
    this.clearCache();
    return row;
  }

  async removeAnnouncement(org: OrgContext, id: string): Promise<void> {
    const stored = await this.#announcement(id);
    await this.db.$transaction(async (tx) => {
      await tx.announcement.delete({ where: { id } });
      await this.#auditAnnouncement(tx, org, 'announcement.deleted', id, stored.title);
    });
    this.clearCache();
  }
}
