/**
 * Auto-recharge and the low-balance alert (card 35.1).
 *
 * Every minute one replica (Valkey lock) looks at the organizations with auto-recharge on. When a
 * wallet has fallen to its threshold the configured amount is charged to the payment method the
 * provider keeps for the organization (Stripe); a provider that keeps none gets a prepared checkout
 * whose link is emailed to the organization's owners and admins. The credit is posted by the same
 * `settle` as every other payment, so it is in the ledger exactly once.
 *
 * A charge whose outcome is not known (the provider did not answer, or the bank is still
 * processing it) is neither a success nor a failure: its payment stays pending, nothing new is
 * attempted while it is, and payment reconciliation asks the provider again with the same
 * idempotency key, so the card is charged at most once and a charge that went through is credited.
 *
 * It can never loop: an attempt is claimed on the settings row before anything is charged, a
 * prepared link blocks further attempts while it is still payable, failures back off (15 minutes,
 * doubling), the third failure in a row pauses auto-recharge until the customer saves the settings
 * again, and all attempts together are capped per 24 hours. Every failure is emailed once and kept
 * on the settings row for the portal.
 *
 * The low-balance alert is an ordinary alert rule (`wallet_balance_low`, evaluated and delivered by
 * the worker like every other rule); this service only keeps that rule and its email channel in
 * step with the threshold the customer types in the portal.
 */
import { fromUnits, type Prisma, toUnits } from '@dirouter/db';
import { DiRouterError, type Logger, prefixedId } from '@dirouter/shared';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';

import { recordAudit } from '../../audit/record-audit.js';
import { ENV, type Env } from '../../env.js';
import { MailService } from '../../infra/mail.service.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { LOGGER } from '../../infra/tokens.js';
import { ValkeyService } from '../../infra/valkey.service.js';
import type { OrgContext } from '../../rbac/org.guard.js';
import { PaymentsService } from './payments.service.js';
import type { PaymentProviderName } from './providers.js';

const RUN_EVERY_MS = 60_000;
const RUN_LOCK = 'dirouter:billing:auto-recharge:run';
const DAY_MS = 24 * 3_600_000;
/** Failures in a row after which auto-recharge stops until the customer saves the settings. */
export const MAX_CONSECUTIVE_FAILURES = 3;
const BACKOFF_BASE_MS = 15 * 60_000;
export const LOW_BALANCE_RULE = 'wallet_balance_low';
const LOW_BALANCE_RULE_NAME = 'Low wallet balance';
const DAILY_LIMIT_REASON = 'daily auto-recharge limit reached';
const AUTO_ORIGINS = ['auto_recharge', 'auto_recharge_link'];

/** Wait after the n-th failure in a row: 15 minutes, doubling. */
export function backoffMs(consecutiveFailures: number): number {
  return consecutiveFailures <= 0 ? 0 : BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1);
}

export type AttemptOutcome =
  | 'idle'
  | 'waiting'
  | 'pending'
  | 'capped'
  | 'raced'
  | 'charged'
  | 'link_sent'
  | 'failed'
  | 'paused';

export interface AutoRechargeInput {
  enabled: boolean;
  thresholdUsd: string;
  amountUsd: string;
  provider: PaymentProviderName;
  maxPerDay: number;
  /** Balance at which the low-balance alert fires; null removes it, undefined leaves it alone. */
  lowBalanceAlertUsd?: string | null | undefined;
}

type Row = NonNullable<Awaited<ReturnType<PrismaService['client']['autoRecharge']['findUnique']>>>;

@Injectable()
export class AutoRechargeService implements OnModuleInit, OnApplicationShutdown {
  #timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  onModuleInit(): void {
    if (this.env.NODE_ENV === 'test') return;
    this.#timer = setInterval(() => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'auto-recharge run failed');
      });
    }, RUN_EVERY_MS);
    this.#timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.#timer);
  }

  // ───────────── Customer settings ─────────────

  async get(organizationId: string, now = Date.now()) {
    const [row, methods, rule, attempts, pending] = await Promise.all([
      this.db.autoRecharge.findUnique({ where: { organizationId } }),
      this.db.storedPaymentMethod.findMany({ where: { organizationId } }),
      this.db.alertRule.findFirst({
        where: { organizationId, type: LOW_BALANCE_RULE },
        orderBy: { createdAt: 'asc' },
      }),
      this.#attempts(organizationId, now),
      this.db.payment.findFirst({
        where: { organizationId, origin: 'auto_recharge_link', status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return {
      enabled: row?.enabled ?? false,
      thresholdUsd: row?.thresholdUsd.toFixed(8) ?? null,
      amountUsd: row?.amountUsd.toFixed(8) ?? null,
      provider: row?.provider ?? null,
      maxPerDay: row?.maxPerDay ?? 3,
      /** How the next recharge is paid: a kept payment method, or a link sent by email. */
      mode: row
        ? methods.some((m) => m.provider === row.provider) &&
          this.payments.supportsStored(row.provider)
          ? 'stored_method'
          : 'payment_link'
        : null,
      storedMethods: methods.map((m) => ({
        provider: m.provider,
        label: m.label,
        createdAt: m.createdAt.toISOString(),
      })),
      attemptsToday: attempts,
      consecutiveFailures: row?.consecutiveFailures ?? 0,
      lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
      lastFailureReason: row?.lastFailureReason ?? null,
      pausedAt: row?.pausedAt?.toISOString() ?? null,
      /** A link prepared by auto-recharge that is still waiting to be paid. */
      pendingPayment: pending?.checkoutUrl
        ? { paymentId: pending.id, checkoutUrl: pending.checkoutUrl }
        : null,
      lowBalanceAlertUsd: rule?.enabled && rule.threshold ? rule.threshold.toFixed(8) : null,
    };
  }

  async put(ctx: OrgContext, input: AutoRechargeInput) {
    const settings = await this.payments.publicSettings();
    if (input.enabled) {
      if (!settings.available.includes(input.provider))
        throw new DiRouterError('validation_failed', {
          message: `payment provider '${input.provider}' is not available`,
        });
      const amount = toUnits(input.amountUsd);
      if (amount < toUnits(settings.topup.minUsd) || amount > toUnits(settings.topup.maxUsd))
        throw new DiRouterError('validation_failed', {
          message: `amount must be between USD ${settings.topup.minUsd} and ${settings.topup.maxUsd}`,
        });
    }
    const org = await this.db.organization.findFirst({
      where: { id: ctx.organizationId, deletedAt: null, isPlatform: false },
      select: { id: true },
    });
    if (!org)
      throw new DiRouterError('validation_failed', {
        message: 'the platform organization has no wallet to recharge',
      });
    const data = {
      enabled: input.enabled,
      thresholdUsd: fromUnits(toUnits(input.thresholdUsd)),
      amountUsd: fromUnits(toUnits(input.amountUsd)),
      provider: input.provider,
      maxPerDay: input.maxPerDay,
      // Saving the settings is the customer's "try again": the failure state starts over.
      consecutiveFailures: 0,
      lastFailureReason: null,
      pausedAt: null,
      updatedById: ctx.userId,
    };
    const organizationId = org.id;
    const lowBalanceAlertUsd = input.lowBalanceAlertUsd;
    await this.db.$transaction(async (tx) => {
      await tx.autoRecharge.upsert({
        where: { organizationId },
        create: { organizationId, ...data },
        update: data,
      });
      if (lowBalanceAlertUsd !== undefined)
        await this.#syncLowBalanceRule(tx, ctx, lowBalanceAlertUsd);
      await recordAudit(
        tx,
        { organizationId, userId: ctx.userId, ip: ctx.ip },
        {
          action: 'billing.auto_recharge_changed',
          targetType: 'auto_recharge',
          targetId: organizationId,
          diff: {
            enabled: data.enabled,
            thresholdUsd: data.thresholdUsd,
            amountUsd: data.amountUsd,
            provider: data.provider,
            maxPerDay: data.maxPerDay,
            lowBalanceAlertUsd: lowBalanceAlertUsd ?? null,
          },
        },
      );
    });
    return this.get(organizationId);
  }

  /** Forgets a kept payment method; auto-recharge through that provider falls back to links. */
  async removeStoredMethod(ctx: OrgContext, provider: string) {
    await this.db.$transaction(async (tx) => {
      const removed = await tx.storedPaymentMethod.deleteMany({
        where: { organizationId: ctx.organizationId, provider },
      });
      if (removed.count === 0) throw new DiRouterError('not_found');
      await recordAudit(tx, ctx, {
        action: 'billing.stored_method_removed',
        targetType: 'stored_payment_method',
        targetId: provider,
      });
    });
    return this.get(ctx.organizationId);
  }

  /**
   * The customer's low-balance threshold as an alert rule of the organization, delivered to an
   * email channel (the saving user's address unless the rule already has a channel).
   */
  async #syncLowBalanceRule(
    db: Prisma.TransactionClient,
    ctx: OrgContext,
    thresholdUsd: string | null,
  ): Promise<void> {
    const organizationId = ctx.organizationId;
    const rule = await db.alertRule.findFirst({
      where: { organizationId, type: LOW_BALANCE_RULE },
      orderBy: { createdAt: 'asc' },
    });
    if (thresholdUsd === null) {
      if (rule) await db.alertRule.update({ where: { id: rule.id }, data: { enabled: false } });
      return;
    }
    const threshold = fromUnits(toUnits(thresholdUsd));
    if (rule) {
      await db.alertRule.update({
        where: { id: rule.id },
        data: { threshold, enabled: true },
      });
      return;
    }
    const user = await db.user.findUnique({
      where: { id: ctx.userId },
      select: { email: true },
    });
    const channel = user
      ? await db.notificationChannel.create({
          data: {
            id: prefixedId('chn'),
            organizationId,
            name: 'Billing contact',
            type: 'email',
            config: { to: user.email },
          },
        })
      : undefined;
    await db.alertRule.create({
      data: {
        id: prefixedId('alr'),
        organizationId,
        name: LOW_BALANCE_RULE_NAME,
        type: LOW_BALANCE_RULE,
        threshold,
        windowMinutes: 15,
        // One reminder a day while the balance stays low.
        silenceMinutes: 1_440,
        channelId: channel?.id ?? null,
      },
    });
  }

  // ───────────── The run ─────────────

  #attempts(organizationId: string, now: number): Promise<number> {
    return this.db.payment.count({
      where: {
        organizationId,
        origin: { in: AUTO_ORIGINS },
        createdAt: { gt: new Date(now - DAY_MS) },
      },
    });
  }

  async runOnce(options: { now?: number; force?: boolean } = {}) {
    const now = options.now ?? Date.now();
    if (!options.force) {
      const locked = await this.valkey.client
        .set(RUN_LOCK, '1', 'PX', RUN_EVERY_MS - 5_000, 'NX')
        .catch(() => null);
      if (locked !== 'OK') return { checked: 0, skipped: true };
    }
    const rows = await this.db.autoRecharge.findMany({ where: { enabled: true, pausedAt: null } });
    const outcome: Partial<Record<AttemptOutcome, number>> = {};
    for (const row of rows) {
      let result: AttemptOutcome;
      const started = new Date();
      try {
        result = await this.#attempt(row, now);
      } catch (error) {
        this.logger.warn(
          { organizationId: row.organizationId, err: error },
          'auto-recharge attempt failed',
        );
        // An error after the payment row was written may follow a charge that went through: the
        // payment stays pending for reconciliation, and the customer is not told it failed.
        const open = await this.db.payment
          .findFirst({
            where: {
              organizationId: row.organizationId,
              origin: 'auto_recharge',
              status: 'PENDING',
              createdAt: { gte: started },
            },
            select: { id: true },
          })
          .catch(() => null);
        result = open
          ? 'pending'
          : await this.#fail(row, now, error instanceof Error ? error.message : String(error));
      }
      outcome[result] = (outcome[result] ?? 0) + 1;
    }
    return { checked: rows.length, ...outcome };
  }

  async #attempt(row: Row, now: number): Promise<AttemptOutcome> {
    const organizationId = row.organizationId;
    const wallet = await this.db.wallet.findUnique({ where: { organizationId } });
    if (!wallet || toUnits(wallet.balanceUsd.toFixed(8)) > toUnits(row.thresholdUsd.toFixed(8)))
      return 'idle';
    const wait = backoffMs(row.consecutiveFailures);
    if (wait > 0 && row.lastAttemptAt && now - row.lastAttemptAt.getTime() < wait) return 'waiting';
    // A charge in flight, or a link the customer can still pay: nothing new until it is settled.
    const pending = await this.db.payment.count({
      where: { organizationId, origin: { in: AUTO_ORIGINS }, status: 'PENDING' },
    });
    if (pending > 0) return 'pending';
    if ((await this.#attempts(organizationId, now)) >= row.maxPerDay) {
      if (row.lastFailureReason !== DAILY_LIMIT_REASON) {
        await this.db.autoRecharge.update({
          where: { organizationId },
          data: { lastFailureReason: DAILY_LIMIT_REASON },
        });
        await this.#notify(organizationId, 'Auto-recharge reached its daily limit', [
          `Auto-recharge has already run ${String(row.maxPerDay)} times in the last 24 hours and the`,
          'balance is at or below your threshold again, so it will not charge again today.',
          'Top up manually to keep your service running:',
          this.#billingUrl(),
        ]);
      }
      return 'capped';
    }
    // Claim the attempt: two replicas (or a run that overlaps a forced one) cannot both charge.
    const claimed = await this.db.autoRecharge.updateMany({
      where: { organizationId, enabled: true, pausedAt: null, lastAttemptAt: row.lastAttemptAt },
      data: { lastAttemptAt: new Date(now) },
    });
    if (claimed.count === 0) return 'raced';

    const amountUsd = row.amountUsd.toFixed(8);
    const method = await this.db.storedPaymentMethod.findUnique({
      where: { organizationId_provider: { organizationId, provider: row.provider } },
    });
    if (method && this.payments.supportsStored(row.provider)) {
      const charged = await this.payments.chargeStored({
        organizationId,
        provider: row.provider,
        amountUsd,
        method: {
          customerRef: method.customerRef,
          methodRef: method.methodRef,
          label: method.label ?? undefined,
        },
      });
      if (charged.status === 'pending') {
        // No answer, or the bank is still deciding: the card may have been charged. This is
        // not a failure and nothing is retried here; the pending payment blocks new attempts
        // (above) until payment reconciliation has found out and credited it if it was paid.
        this.logger.warn(
          { organizationId, paymentId: charged.paymentId, reason: charged.reason },
          'auto-recharge charge has no outcome yet',
        );
        return 'pending';
      }
      if (charged.status !== 'succeeded')
        return this.#fail(row, now, charged.reason ?? `payment ${charged.status}`);
      await this.db.autoRecharge.update({
        where: { organizationId },
        data: { consecutiveFailures: 0, lastFailureReason: null },
      });
      this.logger.info({ organizationId, paymentId: charged.paymentId }, 'wallet auto-recharged');
      return 'charged';
    }

    // No kept payment method at this provider: prepare the checkout and send the link.
    const checkout = await this.payments.start({
      organizationId,
      origin: 'auto_recharge_link',
      provider: row.provider as PaymentProviderName,
      amountUsd: fromUnits(toUnits(amountUsd)),
      returnUrl: this.#billingUrl(),
    });
    await this.db.autoRecharge.update({
      where: { organizationId },
      data: { consecutiveFailures: 0, lastFailureReason: null },
    });
    await this.#notify(organizationId, 'Your DiRouter balance is low: payment link', [
      `Your balance has fallen to your auto-recharge threshold (USD ${row.thresholdUsd.toFixed(2)}).`,
      `${row.provider} cannot charge a stored payment method, so a payment of USD`,
      `${row.amountUsd.toFixed(2)} is ready for you. Open this link to pay it:`,
      checkout.redirectUrl,
    ]);
    return 'link_sent';
  }

  /** Records a failed attempt, tells the customer, and pauses after too many in a row. */
  async #fail(row: Row, now: number, reason: string): Promise<AttemptOutcome> {
    const failures = row.consecutiveFailures + 1;
    const paused = failures >= MAX_CONSECUTIVE_FAILURES;
    await this.db.$transaction(async (tx) => {
      await tx.autoRecharge.update({
        where: { organizationId: row.organizationId },
        data: {
          consecutiveFailures: failures,
          lastFailureReason: reason.slice(0, 500),
          lastAttemptAt: new Date(now),
          ...(paused ? { pausedAt: new Date(now) } : {}),
        },
      });
      await recordAudit(
        tx,
        { organizationId: row.organizationId },
        {
          action: 'billing.auto_recharge_failed',
          targetType: 'auto_recharge',
          targetId: row.organizationId,
          diff: { reason: reason.slice(0, 500), consecutiveFailures: failures, paused },
        },
      );
    });
    await this.#notify(row.organizationId, 'Auto-recharge failed', [
      `Auto-recharge of USD ${row.amountUsd.toFixed(2)} through ${row.provider} failed:`,
      reason,
      '',
      paused
        ? `This was failure ${String(failures)} in a row, so auto-recharge is now paused. Check your payment method and save the auto-recharge settings again to resume it.`
        : `It will be tried again in ${String(Math.round(backoffMs(failures) / 60_000))} minutes.`,
      'To keep your service running you can top up manually:',
      this.#billingUrl(),
    ]);
    return paused ? 'paused' : 'failed';
  }

  #billingUrl(): string {
    return `${this.env.PUBLIC_PORTAL_URL.replace(/\/+$/, '')}/app/billing`;
  }

  /** Emails the organization's owners and admins; a mail problem never fails the run. */
  async #notify(organizationId: string, subject: string, lines: string[]): Promise<void> {
    const members = await this.db.membership.findMany({
      where: { organizationId, role: { in: ['OWNER', 'ADMIN'] } },
      select: { user: { select: { email: true } } },
      take: 20,
    });
    const to = [...new Set(members.map((m) => m.user.email))];
    if (to.length === 0 || !this.mail.enabled) {
      this.logger.warn({ organizationId, subject }, 'auto-recharge notice could not be emailed');
      return;
    }
    const sent = await this.mail
      .send({ to, subject: `[DiRouter] ${subject}`, text: lines.join('\n') })
      .catch((error: unknown) => ({ ok: false as const, error: String(error) }));
    if (!sent.ok)
      this.logger.warn({ organizationId, subject, err: sent.error }, 'auto-recharge email failed');
  }
}
