/**
 * Online wallet top-ups (card 19.2).
 *
 * A payment row is created PENDING with the amount frozen in the provider's currency. Whatever
 * reports the outcome (Zarinpal's browser callback, Stripe's signed webhook, or the reconcile job),
 * the provider itself is asked or proven to have taken the money before anything is credited, and
 * the credit is posted in the same database transaction that marks the payment SUCCEEDED. The row
 * lock on that update plus the ledger's idempotency key (`payment:<id>`) make a repeated callback,
 * a webhook retry or a race between them credit exactly once. A failed payment only changes its own
 * status.
 */
import { effectiveIrrRate, fromUnits, type PostResult, rialsToUsd, toUnits } from '@dirouter/db';
import { DiRouterError, type Logger, prefixedId } from '@dirouter/shared';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';

import { ENV, type Env } from '../../env.js';
import { LOGGER } from '../../infra/tokens.js';
import { PrismaService } from '../../infra/prisma.service.js';
import { ValkeyService } from '../../infra/valkey.service.js';
import type { OrgContext } from '../../rbac/org.guard.js';
import { CreditsService } from '../credits.service.js';
import { BillingSettings, type BillingSettingsInput } from '../settings.js';
import { ledgerProblem, WalletsService } from '../wallets.service.js';
import { NextPayProvider, VandarProvider, ZibalProvider } from './iranian-providers.js';
import {
  PAYMENT_PROVIDERS,
  type PaymentProvider,
  type PaymentProviderName,
  PaymentProviderError,
  type PaymentState,
  type StoredMethod,
  type StoredMethodProvider,
  StripeProvider,
  supportsStoredMethods,
  ZarinpalProvider,
} from './providers.js';

const RECONCILE_EVERY_MS = 5 * 60_000;
const RECONCILE_LOCK = 'dirouter:billing:payments:reconcile';
/**
 * How long a stored-method charge without an answer is repeated with its idempotency key.
 * Stripe keeps a key for 24 hours; after that the same request would charge the card again.
 */
export const STORED_CHARGE_RETRY_MS = 23 * 3_600_000;
/**
 * Age at which a pending payment without a provider reference expires once it is certain that
 * nothing was paid: a checkout that never started (nobody got a page to pay on), or a stored-method
 * charge the provider says it never received. Without a limit such a row would block the
 * organization's auto-recharge for ever and stay at the front of reconciliation's window.
 */
export const UNANSWERED_EXPIRE_MS = 3_600_000;

type PaymentRow = NonNullable<
  Awaited<ReturnType<PrismaService['client']['payment']['findUnique']>>
>;

export function paymentView(p: PaymentRow) {
  return {
    id: p.id,
    organizationId: p.organizationId,
    provider: p.provider,
    status: p.status.toLowerCase(),
    amountUsd: p.amountUsd.toFixed(8),
    currency: p.currency,
    amountMinor: p.amountMinor.toString(),
    exchangeRate: p.exchangeRate.toFixed(8),
    rateSource: p.rateSource,
    rateStale: p.rateStale,
    providerTxId: p.providerTxId,
    failureReason: p.failureReason,
    transactionId: p.transactionId,
    packageId: p.packageId,
    /** Extra credit a coupon adds to what was paid (card 35.5). */
    discountUsd: p.discountUsd.toFixed(8),
    origin: p.origin,
    /** The provider's payment page while the payment can still be made. */
    checkoutUrl: p.status === 'PENDING' ? p.checkoutUrl : null,
    createdAt: p.createdAt.toISOString(),
    completedAt: p.completedAt?.toISOString() ?? null,
  };
}

/** amountUsd × rate in integer minor units, rounded up (the payer never pays less than the credit). */
export function minorUnits(
  amountUsd: string,
  rate: string,
  minorPerMajor: number,
  step = 1,
): bigint {
  const product = toUnits(amountUsd) * toUnits(rate) * BigInt(minorPerMajor);
  const scale = 10n ** 16n * BigInt(step);
  return ((product + scale - 1n) / scale) * BigInt(step);
}

const isProviderName = (name: string): name is PaymentProviderName =>
  (PAYMENT_PROVIDERS as readonly string[]).includes(name);

/** The provider could not start the checkout (outage or refusal); another gateway may. */
class CheckoutNotStarted extends Error {}

@Injectable()
export class PaymentsService implements OnModuleInit, OnApplicationShutdown {
  readonly #providers = new Map<PaymentProviderName, PaymentProvider>();
  #timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
    @Inject(CreditsService) private readonly credits: CreditsService,
  ) {
    if (env.ZARINPAL_MERCHANT_ID)
      this.#providers.set(
        'zarinpal',
        new ZarinpalProvider({
          merchantId: env.ZARINPAL_MERCHANT_ID,
          baseUrl: env.ZARINPAL_BASE_URL,
        }),
      );
    if (env.ZIBAL_MERCHANT_ID)
      this.#providers.set(
        'zibal',
        new ZibalProvider({ merchant: env.ZIBAL_MERCHANT_ID, baseUrl: env.ZIBAL_BASE_URL }),
      );
    if (env.NEXTPAY_API_KEY)
      this.#providers.set(
        'nextpay',
        new NextPayProvider({ apiKey: env.NEXTPAY_API_KEY, baseUrl: env.NEXTPAY_BASE_URL }),
      );
    if (env.VANDAR_API_KEY)
      this.#providers.set(
        'vandar',
        new VandarProvider({ apiKey: env.VANDAR_API_KEY, baseUrl: env.VANDAR_BASE_URL }),
      );
    if (env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET)
      this.#providers.set(
        'stripe',
        new StripeProvider({
          secretKey: env.STRIPE_SECRET_KEY,
          webhookSecret: env.STRIPE_WEBHOOK_SECRET,
          baseUrl: env.STRIPE_BASE_URL,
        }),
      );
  }

  get db() {
    return this.prisma.client;
  }

  onModuleInit(): void {
    if (this.env.NODE_ENV === 'test') return;
    this.#timer = setInterval(() => {
      void this.reconcileOnce().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'payment reconcile failed');
      });
    }, RECONCILE_EVERY_MS);
    this.#timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.#timer);
  }

  /** The configured adapter of a provider (refunds, card 35.7, ask it for the money back). */
  providerFor(name: string): PaymentProvider | undefined {
    return this.#providers.get(name as PaymentProviderName);
  }

  // ───────────── Settings ─────────────

  async settings(): Promise<BillingSettings> {
    const row = await this.db.billingSetting.findUnique({ where: { id: 'global' } });
    const parsed = BillingSettings.safeParse(row?.settings ?? {});
    return parsed.success ? parsed.data : BillingSettings.parse({});
  }

  /**
   * Saves the settings. `sent` names the top-level sections the request really carried: the
   * others keep their stored value, so a page that edits one section (refunds, say) does not
   * reset the rest to their defaults. Without it the input replaces everything.
   */
  async putSettings(ctx: OrgContext, input: BillingSettingsInput, sent?: readonly string[]) {
    const kept = sent
      ? Object.fromEntries(
          Object.entries(await this.settings()).filter(([section]) => !sent.includes(section)),
        )
      : {};
    const settings = BillingSettings.parse({ ...input, ...kept });
    await this.db.billingSetting.upsert({
      where: { id: 'global' },
      create: { id: 'global', settings, updatedBy: ctx.userId },
      update: { settings, updatedBy: ctx.userId, updatedAt: new Date() },
    });
    await this.db.auditLog.create({
      data: {
        id: prefixedId('aud'),
        organizationId: ctx.organizationId,
        actorUserId: ctx.userId,
        ...(ctx.ip ? { ip: ctx.ip } : {}),
        action: 'billing.settings_changed',
        targetType: 'billing_settings',
        targetId: 'global',
        diff: settings,
      },
    });
    return this.publicSettings(settings);
  }

  /** What a customer may use: providers that are both offered and configured, and the limits. */
  async publicSettings(settings?: BillingSettings) {
    const s = settings ?? (await this.settings());
    // The rial rate in force: the operator's manual one, or the automatic one (card 35.3).
    const irr = await effectiveIrrRate(this.db);
    const effectiveRates: Record<string, string> = {
      ...s.exchangeRates,
      ...(irr ? { IRR: irr.rate } : {}),
    };
    return {
      ...s,
      /** The rates in force; `exchangeRates` stays what the operator typed. */
      effectiveRates,
      available: s.providers.filter((p) => {
        const provider = this.#providers.get(p);
        // A gateway that charges another currency needs that currency's rate.
        return (
          provider !== undefined &&
          (provider.currency === 'USD' || effectiveRates[provider.currency] !== undefined)
        );
      }),
    };
  }

  /** The rate a payment through `provider` is made at, and where it came from. */
  async #rate(provider: PaymentProvider) {
    if (provider.currency === 'USD')
      return { rate: '1', source: null, fetchedAt: null, stale: false };
    if (provider.currency === 'IRR') {
      const irr = await effectiveIrrRate(this.db);
      if (irr) {
        if (irr.stale)
          this.logger.warn(
            { provider: provider.name, rate: irr.rate, fetchedAt: irr.fetchedAt },
            'exchange rate source is not answering; charging at the last valid rate',
          );
        return { rate: irr.rate, source: irr.source, fetchedAt: irr.fetchedAt, stale: irr.stale };
      }
    }
    const rate = (await this.settings()).exchangeRates[provider.currency];
    if (!rate)
      throw new DiRouterError('validation_failed', {
        message: `no ${provider.currency} exchange rate is set`,
      });
    return { rate, source: 'manual', fetchedAt: null, stale: false };
  }

  // ───────────── Customer ─────────────

  #returnUrl(requested: string | undefined, paymentId: string): string {
    const allowed = new Set(
      [
        this.env.PUBLIC_DASHBOARD_URL,
        this.env.PUBLIC_PORTAL_URL,
        ...(this.env.PAYMENT_RETURN_ORIGINS ?? '').split(','),
      ]
        .map((u) => u.trim())
        .filter(Boolean)
        .map((u) => new URL(u).origin),
    );
    const fallback = `${this.env.PUBLIC_DASHBOARD_URL}/billing`;
    let target: URL;
    try {
      target = new URL(requested ?? fallback);
    } catch {
      throw new DiRouterError('validation_failed', { message: 'returnUrl is not a URL' });
    }
    // An open redirect would let anyone bounce payers to a phishing page.
    if (!allowed.has(target.origin))
      throw new DiRouterError('validation_failed', { message: 'returnUrl origin is not allowed' });
    target.searchParams.set('payment', paymentId);
    return target.toString();
  }

  /** Whether the provider can charge a kept payment method (card 35.1). */
  supportsStored(name: string): boolean {
    return supportsStoredMethods(this.#providers.get(name as PaymentProviderName));
  }

  async create(
    ctx: OrgContext,
    input: {
      provider: PaymentProviderName;
      /** Not needed with `packageId`: a package has its own price. */
      amountUsd?: string | undefined;
      /** Buys a credit package (card 35.2) instead of plain credit. */
      packageId?: string | undefined;
      /** Discount coupon (card 35.5): `amountUsd` is credited, less is charged. */
      couponCode?: string | undefined;
      amount?: string | undefined;
      currency?: 'IRT' | 'IRR' | undefined;
      returnUrl?: string | undefined;
      saveMethod?: boolean | undefined;
      /** Try the other gateways of the same currency when the chosen one is down (default). */
      fallback?: boolean | undefined;
    },
  ) {
    const user = await this.db.user.findUnique({
      where: { id: ctx.userId },
      select: { email: true },
    });
    const { fallback, ...request } = input;
    const base = {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      email: user?.email,
      origin: 'customer' as const,
    };
    const chosen = this.#providers.get(input.provider);
    // The customer's choice first; then, when it cannot start the checkout, every other offered
    // gateway that charges the same currency, in the operator's order (card 35.4).
    const others =
      fallback === false || !chosen
        ? []
        : (await this.publicSettings()).available.filter(
            (p) => p !== input.provider && this.#providers.get(p)?.currency === chosen.currency,
          );
    let failure: unknown;
    for (const provider of [input.provider, ...others]) {
      try {
        const started = await this.start({ ...base, ...request, provider });
        return {
          ...started,
          provider,
          ...(provider === input.provider ? {} : { fallbackFrom: input.provider }),
        };
      } catch (error) {
        if (!(error instanceof DiRouterError && error.cause instanceof CheckoutNotStarted))
          throw error;
        failure = error;
      }
    }
    throw failure;
  }

  /**
   * Starts a hosted checkout for an organization: the customer's own top-up, or a payment link
   * prepared by auto-recharge (card 35.1).
   */
  async start(input: {
    organizationId: string;
    userId?: string | undefined;
    email?: string | undefined;
    origin: 'customer' | 'auto_recharge_link';
    provider: PaymentProviderName;
    /** The credit to buy in USD, or `amount` in tomans or rials (card 35.3); one of the two. */
    amountUsd?: string | undefined;
    amount?: string | undefined;
    currency?: 'IRT' | 'IRR' | undefined;
    packageId?: string | undefined;
    couponCode?: string | undefined;
    returnUrl?: string | undefined;
    saveMethod?: boolean | undefined;
  }) {
    const ctx = { organizationId: input.organizationId, userId: input.userId };
    const settings = await this.publicSettings();
    const provider = this.#providers.get(input.provider);
    if (!provider || !settings.available.includes(input.provider))
      throw new DiRouterError('validation_failed', {
        message: `payment provider '${input.provider}' is not available`,
      });
    const { rate, ...rateOrigin } = await this.#rate(provider);
    // A toman or rial amount is what the payer will be charged; the USD credit follows from the
    // rate of this moment, rounded down so the credit never exceeds what was paid.
    let rials: bigint | undefined;
    if (input.amount !== undefined) {
      const irr = provider.currency === 'IRR' ? rate : (await effectiveIrrRate(this.db))?.rate;
      if (!irr)
        throw new DiRouterError('validation_failed', {
          message: 'no IRR exchange rate is set, so a toman or rial amount cannot be converted',
        });
      const step = BigInt(provider.currency === 'IRR' ? (provider.minorStep ?? 1) : 1);
      const typed = BigInt(input.amount) * (input.currency === 'IRR' ? 1n : 10n);
      rials = ((typed + step - 1n) / step) * step;
      const credit = rialsToUsd(rials, irr);
      // Far beyond any top-up limit (and beyond what the ledger can hold).
      if (!/^\d{1,10}\.\d{8}$/.test(credit))
        throw new DiRouterError('validation_failed', { message: 'the amount is too large' });
      input = { ...input, amountUsd: credit };
    }
    const pkg = input.packageId ? await this.credits.packageForSale(input.packageId) : undefined;
    const amount = toUnits(pkg?.priceUsd ?? input.amountUsd ?? '');
    // The operator set a package's price; the top-up limits are for free amounts.
    if (
      !pkg &&
      (amount < toUnits(settings.topup.minUsd) || amount > toUnits(settings.topup.maxUsd))
    )
      throw new DiRouterError('validation_failed', {
        message: `amount must be between USD ${settings.topup.minUsd} and ${settings.topup.maxUsd}`,
      });
    const org = await this.db.organization.findFirst({
      where: { id: ctx.organizationId, deletedAt: null, isPlatform: false },
      select: { id: true, name: true },
    });
    if (!org)
      throw new DiRouterError('validation_failed', {
        message: 'the platform organization has no wallet to top up',
      });
    await this.wallets.ensure(org.id);
    // With a coupon the customer is charged less than the credit asked for (card 35.5).
    const coupon =
      input.couponCode && !pkg
        ? await this.credits.couponQuote(org.id, input.couponCode, fromUnits(amount))
        : undefined;
    const charged = coupon ? toUnits(coupon.payUsd) : amount;
    const saveMethod = input.saveMethod === true && supportsStoredMethods(provider);

    // A typed toman or rial amount is charged as typed; a coupon lowers what is charged.
    const amountMinor =
      rials !== undefined && provider.currency === 'IRR' && !coupon
        ? rials
        : minorUnits(fromUnits(charged), rate, provider.minorPerMajor, provider.minorStep);
    const id = prefixedId('pay');
    const returnUrl = this.#returnUrl(input.returnUrl, id);
    await this.db.payment.create({
      data: {
        id,
        organizationId: org.id,
        provider: provider.name,
        amountUsd: fromUnits(charged),
        ...(coupon ? { couponId: coupon.couponId, discountUsd: coupon.discountUsd } : {}),
        currency: provider.currency,
        amountMinor,
        exchangeRate: rate,
        rateSource: rateOrigin.source,
        rateFetchedAt: rateOrigin.fetchedAt,
        rateStale: rateOrigin.stale,
        returnUrl,
        ...(pkg ? { packageId: pkg.id } : {}),
        origin: input.origin,
        saveMethod,
        ...(ctx.userId ? { createdById: ctx.userId } : {}),
      },
    });
    const base = `${this.env.PUBLIC_API_URL}/api/v1/payments/${provider.name}`;
    try {
      const checkout = await provider.createCheckout({
        paymentId: id,
        amountMinor,
        description: pkg
          ? `DiRouter package ${pkg.name} (${org.name})`
          : `DiRouter credit USD ${fromUnits(amount)} (${org.name})`,
        callbackUrl:
          provider.name === 'stripe' ? `${base}/return?payment=${id}` : `${base}/callback`,
        cancelUrl: `${base}/return?payment=${id}`,
        email: input.email,
        saveMethod,
      });
      await this.db.payment.update({
        where: { id },
        data: { providerRef: checkout.providerRef, checkoutUrl: checkout.redirectUrl },
      });
      return { paymentId: id, redirectUrl: checkout.redirectUrl };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.db.payment.update({
        where: { id },
        data: { status: 'FAILED', failureReason: reason, completedAt: new Date() },
      });
      this.logger.warn({ paymentId: id, err: error }, 'payment checkout could not be started');
      throw new DiRouterError('service_unavailable', {
        message: 'The payment provider could not start the checkout; try again later',
        cause: new CheckoutNotStarted(reason),
      });
    }
  }

  /**
   * Charges an organization's kept payment method (auto-recharge, card 35.1). The payment row is
   * created first and settled like any other, so the credit is posted once and a failed charge
   * only marks its own row. Never throws for a refused or unreachable provider.
   *
   * The answer's `status` is `succeeded`, `failed`, or `pending` when the outcome is not known
   * yet (the provider did not answer, or the bank is still processing the charge). A pending
   * charge is resolved by `reconcileOnce` and credited exactly once if it went through.
   */
  async chargeStored(input: {
    organizationId: string;
    provider: string;
    amountUsd: string;
    method: StoredMethod;
  }): Promise<{ paymentId: string; status: string; reason?: string | undefined }> {
    const provider = this.#providers.get(input.provider as PaymentProviderName);
    if (!supportsStoredMethods(provider))
      throw new DiRouterError('validation_failed', {
        message: `payment provider '${input.provider}' cannot charge a stored method`,
      });
    await this.wallets.ensure(input.organizationId);
    const amount = toUnits(input.amountUsd);
    const { rate, ...rateOrigin } = await this.#rate(provider);
    const amountMinor = minorUnits(fromUnits(amount), rate, provider.minorPerMajor);
    const id = prefixedId('pay');
    await this.db.payment.create({
      data: {
        id,
        organizationId: input.organizationId,
        provider: provider.name,
        amountUsd: fromUnits(amount),
        currency: provider.currency,
        amountMinor,
        exchangeRate: rate,
        rateSource: rateOrigin.source,
        rateFetchedAt: rateOrigin.fetchedAt,
        rateStale: rateOrigin.stale,
        origin: 'auto_recharge',
      },
    });
    const charged = await this.#chargeStoredOnce(
      { id, amountUsd: fromUnits(amount), amountMinor },
      provider,
      input.method,
    );
    const status = await this.settle(id, charged.state);
    return {
      paymentId: id,
      status,
      reason:
        charged.state.state === 'failed' || charged.state.state === 'expired'
          ? charged.state.reason
          : charged.unknown,
    };
  }

  /**
   * Asks the provider to charge a kept method for a payment row, with the payment id as the
   * idempotency key. Used for the first attempt and, by reconciliation, to find out what became
   * of an attempt whose answer never arrived: the same request returns the same result.
   *
   * An unreachable provider is not a failure. The card may have been charged, so the payment
   * stays `pending` (with the reason kept on the row) until the provider says what happened.
   */
  async #chargeStoredOnce(
    payment: { id: string; amountUsd: string; amountMinor: bigint },
    provider: PaymentProvider & StoredMethodProvider,
    method: StoredMethod,
  ): Promise<{ state: PaymentState; unknown?: string | undefined }> {
    try {
      const charged = await provider.chargeStored({
        paymentId: payment.id,
        amountMinor: payment.amountMinor,
        // Part of the idempotent request: it must be the same text on every attempt.
        description: `DiRouter auto-recharge USD ${payment.amountUsd}`,
        method,
      });
      if (charged.providerRef)
        await this.db.payment.updateMany({
          where: { id: payment.id, providerRef: null },
          data: { providerRef: charged.providerRef },
        });
      return { state: charged.state };
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      this.logger.warn(
        { paymentId: payment.id, err: error },
        'stored payment method charge has no known outcome; left pending',
      );
      await this.db.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: { failureReason: error.message },
      });
      return { state: { state: 'pending' }, unknown: error.message };
    }
  }

  /**
   * Reconciliation of a stored-method charge that has no provider reference: the request was
   * sent (or was about to be) and no answer came back. The same request is sent again; the
   * provider answers with the first attempt's result, or carries the charge out now if the
   * first attempt never reached it. Either way the card is charged at most once.
   */
  async #resumeStoredCharge(payment: PaymentRow, now: number): Promise<PaymentState> {
    const provider = this.#providers.get(payment.provider as PaymentProviderName);
    if (!supportsStoredMethods(provider)) return { state: 'pending' };
    const method = await this.db.storedPaymentMethod.findUnique({
      where: {
        organizationId_provider: {
          organizationId: payment.organizationId,
          provider: payment.provider,
        },
      },
    });
    // Past the provider's idempotency window the same key would be a new charge, and without the
    // method the request cannot be repeated as it was sent: the charge is looked up instead.
    if (now - payment.createdAt.getTime() >= STORED_CHARGE_RETRY_MS || !method)
      return this.#findStoredCharge(payment, provider, now);
    const charged = await this.#chargeStoredOnce(
      {
        id: payment.id,
        amountUsd: payment.amountUsd.toFixed(8),
        amountMinor: payment.amountMinor,
      },
      provider,
      {
        customerRef: method.customerRef,
        methodRef: method.methodRef,
        label: method.label ?? undefined,
      },
    );
    return charged.state;
  }

  /**
   * Finds what became of a stored-method charge by its payment id, without charging anything.
   * A charge found is followed like any other (its reference is kept, so `confirm` reads it from
   * then on). None found means the charge never reached the provider: the payment expires once
   * it is old enough for the provider's search to be trusted (`UNANSWERED_EXPIRE_MS`). No answer
   * leaves it pending, whatever its age: the card may have been charged.
   */
  async #findStoredCharge(
    payment: PaymentRow,
    provider: PaymentProvider & StoredMethodProvider,
    now: number,
  ): Promise<PaymentState> {
    let found;
    try {
      found = await provider.findStoredCharge({
        paymentId: payment.id,
        amountMinor: payment.amountMinor,
      });
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      this.logger.warn({ paymentId: payment.id, err: error }, 'stored charge lookup failed');
      return { state: 'pending' };
    }
    if (!found)
      return now - payment.createdAt.getTime() >= UNANSWERED_EXPIRE_MS
        ? { state: 'expired', reason: 'the charge never reached the provider' }
        : { state: 'pending' };
    await this.db.payment.updateMany({
      where: { id: payment.id, providerRef: null },
      data: { providerRef: found.providerRef },
    });
    return found.state;
  }

  /** Keeps the payment method of a paid checkout that asked for it; best effort. */
  async #rememberMethod(paymentId: string): Promise<void> {
    const payment = await this.db.payment.findUnique({ where: { id: paymentId } });
    if (!payment?.saveMethod || !payment.providerRef) return;
    const provider = this.#providers.get(payment.provider as PaymentProviderName);
    if (!supportsStoredMethods(provider)) return;
    try {
      const method = await provider.storedMethod(payment.providerRef);
      if (!method) return;
      const data = {
        customerRef: method.customerRef,
        methodRef: method.methodRef,
        label: method.label ?? null,
      };
      await this.db.storedPaymentMethod.upsert({
        where: {
          organizationId_provider: {
            organizationId: payment.organizationId,
            provider: payment.provider,
          },
        },
        create: {
          id: prefixedId('spm'),
          organizationId: payment.organizationId,
          provider: payment.provider,
          ...data,
        },
        update: data,
      });
    } catch (error) {
      this.logger.warn({ paymentId, err: error }, 'payment method could not be kept');
    }
  }

  async list(organizationId: string, limit = 50) {
    const rows = await this.db.payment.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(paymentView);
  }

  async get(organizationId: string, id: string) {
    const row = await this.db.payment.findFirst({ where: { id, organizationId } });
    if (!row) throw new DiRouterError('not_found');
    return paymentView(row);
  }

  async listAll(status: string | undefined, limit: number) {
    const rows = await this.db.payment.findMany({
      where: status ? { status: status.toUpperCase() as PaymentRow['status'] } : {},
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map(paymentView);
  }

  // ───────────── Provider callbacks ─────────────

  #withStatus(returnUrl: string | null, status: string): string {
    const url = new URL(returnUrl ?? `${this.env.PUBLIC_DASHBOARD_URL}/billing`);
    url.searchParams.set('status', status);
    return url.toString();
  }

  /**
   * A redirect gateway sends the payer back (Zarinpal with `Authority` and `Status`, Zibal with
   * `trackId` and `success`, NextPay with `trans_id`, Vandar with `token` and `payment_status`).
   * The parameters only say which payment it is: the gateway is asked before anything is
   * credited. Returns where to send the payer next.
   */
  async gatewayCallback(providerName: string, params: Record<string, string>): Promise<string> {
    const unknown = `${this.env.PUBLIC_DASHBOARD_URL}/billing?payment=unknown`;
    const provider = isProviderName(providerName) ? this.#providers.get(providerName) : undefined;
    const ref = provider?.callbackRef?.(params);
    if (!provider || !ref?.providerRef) return unknown;
    const payment = await this.db.payment.findUnique({
      where: {
        provider_providerRef: { provider: provider.name, providerRef: ref.providerRef },
      },
    });
    if (!payment) return unknown;
    const state: PaymentState = ref.cancelled
      ? { state: 'failed', reason: 'cancelled by the payer' }
      : await this.#confirm(payment);
    const final = await this.settle(payment.id, state);
    return this.#withStatus(payment.returnUrl, final);
  }

  /** Stripe's success and cancel pages; the webhook (or reconcile) does the crediting. */
  async stripeReturn(paymentId: string): Promise<string> {
    const payment = await this.db.payment.findUnique({ where: { id: paymentId } });
    if (payment?.provider !== 'stripe')
      return `${this.env.PUBLIC_DASHBOARD_URL}/billing?payment=unknown`;
    // Look it up now so the payer usually lands on a final status rather than "pending".
    const final =
      payment.status === 'PENDING'
        ? await this.settle(payment.id, await this.#confirm(payment))
        : payment.status.toLowerCase();
    return this.#withStatus(payment.returnUrl, final);
  }

  async stripeWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
    const stripe = this.#providers.get('stripe') as StripeProvider | undefined;
    if (!stripe || !rawBody) throw new DiRouterError('not_found');
    let event;
    try {
      event = stripe.parseWebhook(rawBody, signature, Math.floor(Date.now() / 1000));
    } catch (error) {
      throw new DiRouterError('invalid_request', {
        message: error instanceof Error ? error.message : 'invalid webhook',
      });
    }
    const session = event.data.object;
    if (!session.id || !event.type.startsWith('checkout.session.')) return { received: true };
    const payment = await this.db.payment.findUnique({
      where: { provider_providerRef: { provider: 'stripe', providerRef: session.id } },
    });
    if (!payment) return { received: true };
    // The signed event is proof enough, but the session is read back anyway: Stripe may deliver
    // events out of order, and the current session state is the single source of truth.
    const status = await this.settle(payment.id, await this.#confirm(payment));
    return { received: true, status };
  }

  async #confirm(payment: PaymentRow): Promise<PaymentState> {
    const provider = this.#providers.get(payment.provider as PaymentProviderName);
    if (!provider || !payment.providerRef) return { state: 'pending' };
    try {
      return await provider.confirm({
        providerRef: payment.providerRef,
        amountMinor: payment.amountMinor,
      });
    } catch (error) {
      // Provider unreachable: leave it pending for the reconcile job.
      if (error instanceof PaymentProviderError) {
        this.logger.warn({ paymentId: payment.id, err: error }, 'payment confirmation failed');
        return { state: 'pending' };
      }
      throw error;
    }
  }

  /**
   * Applies the provider's answer. Credits at most once: the status update and the ledger posting
   * share one transaction, and the update only matches a payment that is not yet succeeded.
   * Returns the payment's status afterwards.
   */
  async settle(paymentId: string, state: PaymentState): Promise<string> {
    if (state.state === 'pending') {
      const row = await this.db.payment.findUnique({ where: { id: paymentId } });
      return row?.status.toLowerCase() ?? 'unknown';
    }
    if (state.state !== 'paid') {
      await this.db.payment.updateMany({
        where: { id: paymentId, status: 'PENDING' },
        data: {
          status: state.state === 'expired' ? 'EXPIRED' : 'FAILED',
          failureReason: state.reason,
          completedAt: new Date(),
        },
      });
      const row = await this.db.payment.findUnique({ where: { id: paymentId } });
      return row?.status.toLowerCase() ?? 'unknown';
    }
    let mirrored: PostResult['wallets'] = [];
    let organizationId: string | undefined;
    try {
      await this.db.$transaction(async (tx) => {
        // A payment the payer completed after we gave up on it (expired, failed) is still credited:
        // the money has been taken.
        const claimed = await tx.payment.updateMany({
          where: { id: paymentId, status: { not: 'SUCCEEDED' } },
          data: {
            status: 'SUCCEEDED',
            providerTxId: state.providerTxId,
            failureReason: null,
            completedAt: new Date(),
          },
        });
        if (claimed.count === 0) return;
        const payment = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: { organization: { select: { wallet: { select: { id: true } } } } },
        });
        const walletId = payment.organization.wallet?.id;
        if (!walletId) throw new Error(`organization ${payment.organizationId} has no wallet`);
        // Plain credit, or a package's grant with its bonus (card 35.2).
        const posted = await this.credits.creditPayment(tx, payment, walletId, state.providerTxId);
        await tx.payment.update({
          where: { id: paymentId },
          data: { transactionId: posted.transactionId },
        });
        mirrored = posted.wallets;
        organizationId = payment.organizationId;
      });
    } catch (error) {
      throw ledgerProblem(error);
    }
    await this.wallets.mirror(mirrored);
    if (mirrored.length > 0) {
      this.logger.info({ paymentId }, 'payment credited');
      await this.#rememberMethod(paymentId);
    }
    // A real top-up may earn the organization's referrer its reward (card 35.5).
    if (organizationId) await this.credits.referralChanged(organizationId);
    return 'succeeded';
  }

  /**
   * Reconciliation: asks the provider about every payment still pending after two minutes.
   * One replica at a time (Valkey lock); everything it does is idempotent anyway.
   *
   * No payment that cannot have been paid stays pending for ever: one with a provider reference
   * follows the provider's state (sessions and authorities expire there), and one without a
   * reference expires here once it is certain nothing was paid (`UNANSWERED_EXPIRE_MS`).
   */
  async reconcileOnce(options: { now?: number; force?: boolean } = {}) {
    const now = options.now ?? Date.now();
    if (!options.force) {
      const locked = await this.valkey.client
        .set(RECONCILE_LOCK, '1', 'PX', RECONCILE_EVERY_MS - 10_000, 'NX')
        .catch(() => null);
      if (locked !== 'OK') return { checked: 0, skipped: true };
    }
    const pending = await this.db.payment.findMany({
      where: { status: 'PENDING', createdAt: { lt: new Date(now - 2 * 60_000) } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const outcome: Record<string, number> = {};
    for (const payment of pending) {
      let state: PaymentState;
      if (payment.providerRef) state = await this.#confirm(payment);
      // A stored-method charge without a reference was never answered: ask by repeating it.
      else if (payment.origin === 'auto_recharge')
        state = await this.#resumeStoredCharge(payment, now);
      // A checkout without a reference never started (the process stopped between creating the
      // row and the provider's answer): nobody was given a page to pay on, so nothing can have
      // been paid. It expires after a while instead of blocking auto-recharge for good.
      else
        state =
          now - payment.createdAt.getTime() >= UNANSWERED_EXPIRE_MS
            ? { state: 'expired', reason: 'the checkout was never started at the provider' }
            : { state: 'pending' };
      // A verify-only gateway refuses to verify an unpaid session; only give up once it can no
      // longer be paid.
      const abandonAfterMs = isProviderName(payment.provider)
        ? this.#providers.get(payment.provider)?.abandonAfterMs
        : undefined;
      if (abandonAfterMs !== undefined && state.state === 'failed')
        state =
          now - payment.createdAt.getTime() < abandonAfterMs
            ? { state: 'pending' }
            : { state: 'expired', reason: 'never verified' };
      const status = await this.settle(payment.id, state);
      outcome[status] = (outcome[status] ?? 0) + 1;
    }
    return { checked: pending.length, ...outcome };
  }
}
