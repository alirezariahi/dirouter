/**
 * More Iranian payment gateways (card 35.4): Zibal, NextPay and Vandar behind the same
 * `PaymentProvider` interface as Zarinpal. All three are redirect gateways that charge rials (or
 * tomans) and confirm with a server-side verify call; the browser callback is only a hint.
 *
 * - Zibal (v1 JSON): `request` gives a `trackId`, `verify` answers 100 (verified now) or 201
 *   (verified before); `inquiry` tells a paid-but-unverified payment from a failed one.
 * - NextPay (form-encoded): `token` answers code -1 with a `trans_id`, `verify` answers code 0.
 *   Amounts are sent in tomans with `currency=IRT`, the documented default, so the rial amount is
 *   always a multiple of ten.
 * - Vandar (v3 JSON): `send` gives a `token`, `verify` answers status 1 with the `transId`.
 */
import {
  callProvider,
  type Checkout,
  type CheckoutRequest,
  type PaymentProvider,
  PaymentProviderError,
  type PaymentState,
} from './providers.js';

const json = (body: Record<string, unknown>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify(body),
});

/** A gateway session can be paid for a limited time; after this an unverified payment is dead. */
const ABANDONED_MS = 30 * 60_000;

// ───────────── Zibal ─────────────

interface ZibalAnswer {
  result?: number;
  message?: string;
  trackId?: number | string;
  amount?: number;
  status?: number;
  refNumber?: number | string | null;
}

export class ZibalProvider implements PaymentProvider {
  readonly name = 'zibal' as const;
  readonly currency = 'IRR';
  readonly minorPerMajor = 1;
  readonly abandonAfterMs = ABANDONED_MS;

  constructor(
    private readonly options: {
      /** Merchant id; `zibal` is Zibal's own sandbox merchant. */
      merchant: string;
      /** https://gateway.zibal.ir */
      baseUrl: string;
    },
  ) {}

  async #post(path: string, body: Record<string, unknown>): Promise<ZibalAnswer> {
    const answer = await callProvider(
      this.name,
      `${this.options.baseUrl}/v1/${path}`,
      json({ merchant: this.options.merchant, ...body }),
    );
    return answer.body as ZibalAnswer;
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const body = await this.#post('request', {
      amount: Number(request.amountMinor),
      callbackUrl: request.callbackUrl,
      description: request.description,
      orderId: request.paymentId,
    });
    if (body.result !== 100 || body.trackId === undefined)
      throw new PaymentProviderError(
        this.name,
        `request refused (result ${String(body.result ?? '?')}: ${body.message ?? 'no message'})`,
      );
    const trackId = String(body.trackId);
    return { providerRef: trackId, redirectUrl: `${this.options.baseUrl}/start/${trackId}` };
  }

  callbackRef(params: Record<string, string>) {
    return { providerRef: params.trackId ?? '', cancelled: params.success !== '1' };
  }

  async confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState> {
    const trackId = Number(payment.providerRef);
    const body = await this.#post('verify', { trackId });
    // 100 = verified now, 201 = verified before: both mean the money arrived.
    if (body.result === 100 || body.result === 201) {
      if (body.amount !== undefined && BigInt(body.amount) !== payment.amountMinor)
        return { state: 'failed', reason: `amount mismatch (${String(body.amount)})` };
      return { state: 'paid', providerTxId: String(body.refNumber ?? payment.providerRef) };
    }
    // Not verifiable: ask what happened. Status 2 is "paid, not verified yet", so try again later.
    const inquiry = await this.#post('inquiry', { trackId });
    if (inquiry.result === 100 && inquiry.status === 2) return { state: 'pending' };
    return {
      state: 'failed',
      reason: `verify refused (result ${String(body.result ?? '?')}, status ${String(inquiry.status ?? '?')})`,
    };
  }
}

// ───────────── NextPay ─────────────

interface NextPayAnswer {
  code?: number;
  trans_id?: string;
  amount?: number;
  Shaparak_Ref_Id?: string | number | null;
}

export class NextPayProvider implements PaymentProvider {
  readonly name = 'nextpay' as const;
  readonly currency = 'IRR';
  readonly minorPerMajor = 1;
  /** NextPay counts in tomans: the rial amount is rounded up to a whole toman. */
  readonly minorStep = 10;
  /** An unverified NextPay payment is returned to the payer after 10 minutes. */
  readonly abandonAfterMs = 15 * 60_000;

  constructor(
    private readonly options: {
      apiKey: string;
      /** https://nextpay.org */
      baseUrl: string;
    },
  ) {}

  async #post(path: string, fields: Record<string, string>): Promise<NextPayAnswer> {
    const answer = await callProvider(this.name, `${this.options.baseUrl}/nx/gateway/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ api_key: this.options.apiKey, ...fields }).toString(),
    });
    return answer.body as NextPayAnswer;
  }

  #tomans(amountMinor: bigint): string {
    return (amountMinor / 10n).toString();
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const body = await this.#post('token', {
      order_id: request.paymentId,
      amount: this.#tomans(request.amountMinor),
      currency: 'IRT',
      callback_uri: request.callbackUrl,
      payer_desc: request.description.slice(0, 150),
    });
    // -1 is NextPay's "token issued".
    if (body.code !== -1 || !body.trans_id)
      throw new PaymentProviderError(this.name, `token refused (code ${String(body.code ?? '?')})`);
    return {
      providerRef: body.trans_id,
      redirectUrl: `${this.options.baseUrl}/nx/gateway/payment/${body.trans_id}`,
    };
  }

  /** NextPay's callback carries no status: only verify tells whether it was paid. */
  callbackRef(params: Record<string, string>) {
    return { providerRef: params.trans_id ?? '', cancelled: false };
  }

  async confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState> {
    const body = await this.#post('verify', {
      trans_id: payment.providerRef,
      amount: this.#tomans(payment.amountMinor),
      currency: 'IRT',
    });
    if (body.code === 0) {
      if (body.amount !== undefined && BigInt(body.amount) * 10n !== payment.amountMinor)
        return { state: 'failed', reason: `amount mismatch (${String(body.amount)} tomans)` };
      return { state: 'paid', providerTxId: String(body.Shaparak_Ref_Id ?? payment.providerRef) };
    }
    return { state: 'failed', reason: `verify refused (code ${String(body.code ?? '?')})` };
  }
}

// ───────────── Vandar ─────────────

interface VandarAnswer {
  status?: number;
  token?: string;
  amount?: number | string;
  transId?: number | string;
  errors?: string[] | string;
}

const vandarErrors = (body: VandarAnswer) =>
  (Array.isArray(body.errors) ? body.errors.join('; ') : body.errors) ?? 'no message';

export class VandarProvider implements PaymentProvider {
  readonly name = 'vandar' as const;
  readonly currency = 'IRR';
  readonly minorPerMajor = 1;
  readonly abandonAfterMs = ABANDONED_MS;

  constructor(
    private readonly options: {
      apiKey: string;
      /** https://ipg.vandar.io */
      baseUrl: string;
    },
  ) {}

  async #post(path: string, body: Record<string, unknown>): Promise<VandarAnswer> {
    const answer = await callProvider(
      this.name,
      `${this.options.baseUrl}/api/v3/${path}`,
      json({ api_key: this.options.apiKey, ...body }),
    );
    return answer.body as VandarAnswer;
  }

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const body = await this.#post('send', {
      amount: Number(request.amountMinor),
      callback_url: request.callbackUrl,
      factorNumber: request.paymentId,
      description: request.description,
    });
    if (body.status !== 1 || !body.token)
      throw new PaymentProviderError(this.name, `send refused (${vandarErrors(body)})`);
    return { providerRef: body.token, redirectUrl: `${this.options.baseUrl}/v3/${body.token}` };
  }

  callbackRef(params: Record<string, string>) {
    return { providerRef: params.token ?? '', cancelled: params.payment_status !== 'OK' };
  }

  async confirm(payment: { providerRef: string; amountMinor: bigint }): Promise<PaymentState> {
    const body = await this.#post('verify', { token: payment.providerRef });
    if (body.status === 1) {
      // Vandar reports the amount as a decimal string ("50000.00").
      const amount = body.amount === undefined ? undefined : Math.round(Number(body.amount));
      if (amount !== undefined && BigInt(amount) !== payment.amountMinor)
        return { state: 'failed', reason: `amount mismatch (${String(body.amount)})` };
      return { state: 'paid', providerTxId: String(body.transId ?? payment.providerRef) };
    }
    return { state: 'failed', reason: `verify refused (${vandarErrors(body)})` };
  }
}
