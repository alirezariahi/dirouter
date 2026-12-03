/**
 * Payment providers (card 19.2). Each adapter starts a hosted checkout and can tell, from the
 * provider itself, whether a payment was really made: the browser redirect and the webhook are only
 * hints, and nothing is credited without the provider's own confirmation.
 *
 * - Zarinpal (v4 REST): charges rials; `verify` is the confirmation and is idempotent on their side
 *   (code 101 = already verified).
 * - Stripe (Checkout): charges cents; the signed webhook carries the session, and `lookup` reads
 *   the session back for reconciliation.
 * - Zibal, NextPay and Vandar (card 35.4) are in `iranian-providers.ts`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Every payment provider there is an adapter for. */
export const PAYMENT_PROVIDERS = ['zarinpal', 'stripe', 'zibal', 'nextpay', 'vandar'] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];

export interface CheckoutRequest {
  paymentId: string;
  /** Integer minor units of the provider's currency. */
  amountMinor: bigint;
  description: string;
  /** Where the provider sends the browser back. */
  callbackUrl: string;
  cancelUrl: string;
  email?: string | undefined;
  /** Ask the provider to keep the payment method for later charges (card 35.1). */
  saveMethod?: boolean | undefined;
}

export interface Checkout {
  providerRef: string;
  redirectUrl: string;
}

/** The provider's answer about one payment. */
export type PaymentState =
  | { state: 'paid'; providerTxId: string }
  | { state: 'pending' }
  | { state: 'failed' | 'expired'; reason: string };

/** A refund asked of the provider (card 35.7). */
export interface RefundRequest {
  /** Our refund id: the provider's idempotency key, so a retry never refunds twice. */
  refundId: string;
  /** The provider's id of the paid payment (Stripe payment_intent). */
  providerTxId: string;
  /** Integer minor units of the provider's currency. */
  amountMinor: bigint;
}

/** The provider's answer about a refund; an unreachable provider throws instead. */
export type RefundState =
  { state: 'refunded'; providerRefundId: string } | { state: 'failed'; reason: string };

export interface PaymentProvider {
  readonly name: PaymentProviderName;
  /** ISO 4217 code of what the provider charges. */
  readonly currency: string;
  /** Minor units per major unit (rial: 1, cent: 100). */
  readonly minorPerMajor: number;
  /** The amount is rounded up to a multiple of this many minor units (a toman is 10 rials). */
  readonly minorStep?: number;
  /**
   * Redirect gateways whose `confirm` is a verify call that cannot tell "not paid yet" from
   * "failed": reconciliation keeps such a payment pending until it is this old, then expires it.
   */
  readonly abandonAfterMs?: number;
  /**
   * Reads the gateway's browser callback (query or form fields): which payment it is about and
   * whether the gateway already says the payer gave up. Absent on providers without one (Stripe).
   */
  callbackRef?(params: Record<string, string>): { providerRef: string; cancelled: boolean };
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /** Asks the provider whether the payment was made (Zarinpal verify, Stripe session lookup). */
  confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState>;
  /**
   * Returns money through the provider (card 35.7). A provider without it is refunded by hand:
   * the operator pays the customer back and records the payout reference.
   */
  refund?(request: RefundRequest): Promise<RefundState>;
}

/** The provider's own references to a kept payment method; never card data. */
export interface StoredMethod {
  customerRef: string;
  methodRef: string;
  label?: string | undefined;
}

/** Providers that can charge a kept payment method without the payer present (card 35.1). */
export interface StoredMethodProvider {
  /** The method kept by a paid checkout that asked for it, if the provider kept one. */
  storedMethod(providerRef: string): Promise<StoredMethod | undefined>;
  /**
   * Charges the kept method. `paymentId` is the provider's idempotency key: calling again with
   * the same request returns the first call's result and never charges twice, which is how an
   * unknown outcome is resolved.
   *
   * - `paid` / `failed`: the provider's final answer.
   * - `pending`: the provider has the charge and will decide later; `providerRef` is set and
   *   `confirm` reads the result.
   * - It **throws** `PaymentProviderError` when the outcome is unknown (timeout, network error,
   *   5xx): the card may or may not have been charged, so the caller must not treat it as failed.
   */
  chargeStored(request: {
    paymentId: string;
    amountMinor: bigint;
    description: string;
    method: StoredMethod;
  }): Promise<{ providerRef: string | undefined; state: PaymentState }>;
  /**
   * Looks up the charge made for one of our payments by its `paymentId` (sent with the charge),
   * without charging anything. It resolves a charge whose answer was lost once the request can
   * no longer be repeated (the idempotency key expired, or the kept method is gone).
   *
   * Answers `undefined` when the provider has no charge for the payment; it **throws**
   * `PaymentProviderError` when it cannot tell (unreachable).
   */
  findStoredCharge(payment: {
    paymentId: string;
    amountMinor: bigint;
  }): Promise<{ providerRef: string; state: PaymentState } | undefined>;
}

export function supportsStoredMethods(
  provider: PaymentProvider | undefined,
): provider is PaymentProvider & StoredMethodProvider {
  return provider !== undefined && 'chargeStored' in provider && 'storedMethod' in provider;
}

export class PaymentProviderError extends Error {
  constructor(
    readonly provider: PaymentProviderName,
    message: string,
  ) {
    super(`${provider}: ${message}`);
    this.name = 'PaymentProviderError';
  }
}

const TIMEOUT_MS = 15_000;

export async function callProvider(
  provider: PaymentProviderName,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new PaymentProviderError(
      provider,
      `unreachable (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const text = await response.text();
  // A gateway that is down answers 5xx (often with an HTML page): that is an outage, not a refusal.
  if (response.status >= 500)
    throw new PaymentProviderError(provider, `unreachable (HTTP ${String(response.status)})`);
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new PaymentProviderError(provider, `non-JSON answer (HTTP ${String(response.status)})`);
  }
}

// ───────────── Zarinpal ─────────────

interface ZarinpalAnswer {
  data?: { code?: number; authority?: string; ref_id?: number | string; message?: string } | [];
  errors?: { code?: number; message?: string } | [];
}

export class ZarinpalProvider implements PaymentProvider {
  readonly name = 'zarinpal' as const;
  readonly currency = 'IRR';
  readonly minorPerMajor = 1;
  /** A Zarinpal authority lives about 15 minutes; after that an unverified payment is dead. */
  readonly abandonAfterMs = 30 * 60_000;

  callbackRef(params: Record<string, string>) {
    return { providerRef: params.Authority ?? '', cancelled: params.Status !== 'OK' };
  }

  constructor(
    private readonly options: {
      merchantId: string;
      /** e.g. https://payment.zarinpal.com or https://sandbox.zarinpal.com */
      baseUrl: string;
    },
  ) {}

  #post(path: string, body: Record<string, unknown>) {
    return callProvider(this.name, `${this.options.baseUrl}/pg/v4/payment/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ merchant_id: this.options.merchantId, ...body }),
    }) as Promise<{ status: number; body: ZarinpalAnswer }>;
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const { body } = await this.#post('request.json', {
      amount: Number(request.amountMinor),
      currency: 'IRR',
      description: request.description,
      callback_url: request.callbackUrl,
      metadata: { order_id: request.paymentId, ...(request.email ? { email: request.email } : {}) },
    });
    const data = Array.isArray(body.data) ? undefined : body.data;
    if (data?.code !== 100 || !data.authority)
      throw new PaymentProviderError(this.name, `request refused (${errorText(body)})`);
    return {
      providerRef: data.authority,
      redirectUrl: `${this.options.baseUrl}/pg/StartPay/${data.authority}`,
    };
  }

  async confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState> {
    const { body } = await this.#post('verify.json', {
      amount: Number(payment.amountMinor),
      authority: payment.providerRef,
    });
    const data = Array.isArray(body.data) ? undefined : body.data;
    // 100 = verified now, 101 = verified before: both mean the money arrived.
    if ((data?.code === 100 || data?.code === 101) && data.ref_id !== undefined)
      return { state: 'paid', providerTxId: String(data.ref_id) };
    const errors = Array.isArray(body.errors) ? undefined : body.errors;
    // -51: the payment failed or was cancelled by the payer.
    if (errors?.code === -51)
      return { state: 'failed', reason: 'cancelled or failed by the payer' };
    return { state: 'failed', reason: `verify refused (${errorText(body)})` };
  }
}

function errorText(body: ZarinpalAnswer): string {
  const errors = Array.isArray(body.errors) ? undefined : body.errors;
  const data = Array.isArray(body.data) ? undefined : body.data;
  return `code ${String(errors?.code ?? data?.code ?? '?')}: ${errors?.message ?? data?.message ?? 'no message'}`;
}

// ───────────── Stripe ─────────────

interface StripeSession {
  id?: string;
  url?: string;
  status?: 'open' | 'complete' | 'expired';
  payment_status?: 'paid' | 'unpaid' | 'no_payment_required';
  payment_intent?: string | null;
  amount_total?: number;
  client_reference_id?: string | null;
  customer?: string | null;
  error?: { message?: string };
}

export interface StripeIntent {
  id?: string;
  status?: string;
  amount?: number;
  payment_method?: string | null;
  last_payment_error?: { message?: string } | null;
  error?: { message?: string; code?: string; type?: string; payment_intent?: { id?: string } };
}

interface StripeMethod {
  card?: { brand?: string; last4?: string };
  error?: { message?: string };
}

export interface StripeEvent {
  id: string;
  type: string;
  data: { object: StripeSession };
}

interface StripeReply<T> {
  status: number;
  body: T;
}

export class StripeProvider implements PaymentProvider, StoredMethodProvider {
  readonly name = 'stripe' as const;
  readonly currency = 'USD';
  readonly minorPerMajor = 100;

  constructor(
    private readonly options: {
      secretKey: string;
      webhookSecret: string;
      /** https://api.stripe.com (overridable for tests and the dev mock). */
      baseUrl: string;
      /** Accepted age of a webhook signature (replay protection). */
      toleranceSeconds?: number;
    },
  ) {}

  #request(
    method: 'GET' | 'POST',
    path: string,
    form?: URLSearchParams,
    headers: Record<string, string> = {},
  ) {
    return callProvider(this.name, `${this.options.baseUrl}/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.secretKey}`,
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      ...(form ? { body: form.toString() } : {}),
    });
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const form = new URLSearchParams({
      mode: 'payment',
      client_reference_id: request.paymentId,
      'metadata[paymentId]': request.paymentId,
      success_url: request.callbackUrl,
      cancel_url: request.cancelUrl,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': request.amountMinor.toString(),
      'line_items[0][price_data][product_data][name]': request.description,
      ...(request.email ? { customer_email: request.email } : {}),
      // Keeping the card needs a Stripe customer and the payer's consent for off-session use.
      ...(request.saveMethod
        ? {
            customer_creation: 'always',
            'payment_intent_data[setup_future_usage]': 'off_session',
          }
        : {}),
    });
    // Stripe's own idempotency: a retried create returns the same session.
    const { status, body } = (await this.#request(
      'POST',
      'checkout/sessions',
      form,
    )) as StripeReply<StripeSession>;
    if (status >= 400 || !body.id || !body.url)
      throw new PaymentProviderError(this.name, body.error?.message ?? `HTTP ${String(status)}`);
    return { providerRef: body.id, redirectUrl: body.url };
  }

  async confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState> {
    // A charge to a stored method is a PaymentIntent, not a Checkout Session.
    if (payment.providerRef.startsWith('pi_')) {
      const intent = (await this.#request(
        'GET',
        `payment_intents/${encodeURIComponent(payment.providerRef)}`,
      )) as StripeReply<StripeIntent>;
      if (intent.status >= 400)
        throw new PaymentProviderError(
          this.name,
          intent.body.error?.message ?? `HTTP ${String(intent.status)}`,
        );
      return intentState(intent.body, payment.amountMinor);
    }
    const { status, body } = (await this.#request(
      'GET',
      `checkout/sessions/${encodeURIComponent(payment.providerRef)}`,
    )) as StripeReply<StripeSession>;
    if (status >= 400)
      throw new PaymentProviderError(this.name, body.error?.message ?? `HTTP ${String(status)}`);
    return stripeState(body, payment.amountMinor);
  }

  /**
   * Stripe Refunds API. The refund id is sent as `Idempotency-Key`, so repeating the call after a
   * timeout returns the first refund. A 4xx is a refusal (nothing was returned); a 5xx or a
   * network error is unknown and throws, and the caller tries again later.
   */
  async refund(request: RefundRequest): Promise<RefundState> {
    const form = new URLSearchParams({
      payment_intent: request.providerTxId,
      amount: request.amountMinor.toString(),
      'metadata[refundId]': request.refundId,
    });
    const { status, body } = (await this.#request('POST', 'refunds', form, {
      'idempotency-key': request.refundId,
    })) as { status: number; body: { id?: string; status?: string; error?: { message?: string } } };
    if (status >= 500)
      throw new PaymentProviderError(this.name, body.error?.message ?? `HTTP ${String(status)}`);
    if (status >= 400 || !body.id || body.status === 'failed' || body.status === 'canceled')
      return {
        state: 'failed',
        reason: body.error?.message ?? `refund ${body.status ?? 'refused'}`,
      };
    return { state: 'refunded', providerRefundId: body.id };
  }

  async storedMethod(providerRef: string): Promise<StoredMethod | undefined> {
    const session = (await this.#request(
      'GET',
      `checkout/sessions/${encodeURIComponent(providerRef)}`,
    )) as StripeReply<StripeSession>;
    const { customer, payment_intent: intentId } = session.body;
    if (session.status >= 400 || !customer || !intentId) return undefined;
    const intent = (await this.#request(
      'GET',
      `payment_intents/${encodeURIComponent(intentId)}`,
    )) as StripeReply<StripeIntent>;
    const methodRef = intent.body.payment_method;
    if (intent.status >= 400 || !methodRef) return undefined;
    const method = (await this.#request(
      'GET',
      `payment_methods/${encodeURIComponent(methodRef)}`,
    )) as StripeReply<StripeMethod>;
    const card = method.status < 400 ? method.body.card : undefined;
    return {
      customerRef: customer,
      methodRef,
      label: card?.last4 ? `${card.brand ?? 'card'} •••• ${card.last4}` : undefined,
    };
  }

  async chargeStored(request: {
    paymentId: string;
    amountMinor: bigint;
    description: string;
    method: StoredMethod;
  }): Promise<{ providerRef: string | undefined; state: PaymentState }> {
    const form = new URLSearchParams({
      amount: request.amountMinor.toString(),
      currency: 'usd',
      customer: request.method.customerRef,
      payment_method: request.method.methodRef,
      off_session: 'true',
      confirm: 'true',
      description: request.description,
      'metadata[paymentId]': request.paymentId,
    });
    // The payment id is the idempotency key: a retried request never charges the card twice,
    // and repeating it after a lost answer returns the first attempt's result.
    const { status, body } = (await this.#request('POST', 'payment_intents', form, {
      'idempotency-key': request.paymentId,
    })) as StripeReply<StripeIntent>;
    // The key is in use by a request that has not finished, or was used with other parameters:
    // this answer says nothing about what the first request did.
    if (status === 409 || body.error?.type === 'idempotency_error')
      throw new PaymentProviderError(
        this.name,
        `outcome unknown (${body.error?.message ?? `HTTP ${String(status)}`})`,
      );
    if (status >= 400)
      // A declined card is a 402 whose error carries the intent that failed.
      return {
        providerRef: body.error?.payment_intent?.id,
        state: {
          state: 'failed',
          reason: body.error?.message ?? `HTTP ${String(status)}`,
        },
      };
    return { providerRef: body.id, state: offSessionState(body, request.amountMinor) };
  }

  /**
   * Stripe's PaymentIntent search on `metadata['paymentId']`. Search results lag a write by up to
   * a minute, so the caller only trusts "no charge" for an attempt older than that.
   */
  async findStoredCharge(payment: {
    paymentId: string;
    amountMinor: bigint;
  }): Promise<{ providerRef: string; state: PaymentState } | undefined> {
    const query = new URLSearchParams({
      query: `metadata['paymentId']:'${payment.paymentId.replace(/['\\]/g, '')}'`,
    });
    const { status, body } = (await this.#request(
      'GET',
      `payment_intents/search?${query.toString()}`,
    )) as StripeReply<{ data?: StripeIntent[]; error?: { message?: string } }>;
    if (status >= 400)
      throw new PaymentProviderError(this.name, body.error?.message ?? `HTTP ${String(status)}`);
    const found = (body.data ?? []).filter((intent) => intent.id);
    // Only one charge is ever made per payment; should there be more, a paid one decides.
    const intent = found.find((i) => i.status === 'succeeded') ?? found[0];
    if (!intent?.id) return undefined;
    return { providerRef: intent.id, state: offSessionState(intent, payment.amountMinor) };
  }

  /** Verifies `Stripe-Signature` (HMAC-SHA256 of `t.payload`) and parses the event. */
  parseWebhook(rawBody: Buffer, signature: string | undefined, nowSeconds: number): StripeEvent {
    const parts = new Map<string, string[]>();
    for (const item of (signature ?? '').split(',')) {
      const [k, v] = item.split('=');
      if (k && v) parts.set(k.trim(), [...(parts.get(k.trim()) ?? []), v.trim()]);
    }
    const timestamp = Number(parts.get('t')?.[0]);
    if (!Number.isInteger(timestamp))
      throw new PaymentProviderError(this.name, 'webhook signature missing');
    if (Math.abs(nowSeconds - timestamp) > (this.options.toleranceSeconds ?? 300))
      throw new PaymentProviderError(this.name, 'webhook signature too old');
    const expected = createHmac('sha256', this.options.webhookSecret)
      .update(`${String(timestamp)}.`)
      .update(rawBody)
      .digest();
    const valid = (parts.get('v1') ?? []).some((hex) => {
      const given = Buffer.from(hex, 'hex');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!valid) throw new PaymentProviderError(this.name, 'webhook signature invalid');
    return JSON.parse(rawBody.toString('utf8')) as StripeEvent;
  }
}

/** Session to payment state; the amount must match what we asked for. */
export function stripeState(session: StripeSession, amountMinor: bigint): PaymentState {
  if (session.status === 'expired') return { state: 'expired', reason: 'checkout session expired' };
  if (session.payment_status === 'paid') {
    if (session.amount_total !== undefined && BigInt(session.amount_total) !== amountMinor)
      return { state: 'failed', reason: `amount mismatch (${String(session.amount_total)})` };
    return { state: 'paid', providerTxId: session.payment_intent ?? session.id ?? '' };
  }
  return { state: 'pending' };
}

/** PaymentIntent to payment state (charges to a stored method). */
export function intentState(intent: StripeIntent, amountMinor: bigint): PaymentState {
  if (intent.status === 'succeeded') {
    if (intent.amount !== undefined && BigInt(intent.amount) !== amountMinor)
      return { state: 'failed', reason: `amount mismatch (${String(intent.amount)})` };
    return { state: 'paid', providerTxId: intent.id ?? '' };
  }
  if (intent.status === 'canceled' || intent.status === 'requires_payment_method')
    return {
      state: 'failed',
      reason: intent.last_payment_error?.message ?? `payment intent ${intent.status}`,
    };
  return { state: 'pending' };
}

/** An off-session PaymentIntent to payment state: nobody is there to complete a 3-D Secure step. */
function offSessionState(intent: StripeIntent, amountMinor: bigint): PaymentState {
  const state = intentState(intent, amountMinor);
  // The bank has the charge and has not answered yet: it may still take the money, so this is
  // not a failure. The intent is confirmed later (`confirm` reads it back).
  if (state.state !== 'pending' || intent.status === 'processing') return state;
  // Any other open state waits for the payer (3-D Secure), and nobody is there: without that
  // step no money moves, so it is a failure here.
  return { state: 'failed', reason: `the card needs the payer (${intent.status ?? 'unknown'})` };
}

/** Signs a payload like Stripe does (tests and the dev mock). */
export function signStripePayload(payload: string, secret: string, timestamp: number): string {
  const v1 = createHmac('sha256', secret)
    .update(`${String(timestamp)}.${payload}`)
    .digest('hex');
  return `t=${String(timestamp)},v1=${v1}`;
}
