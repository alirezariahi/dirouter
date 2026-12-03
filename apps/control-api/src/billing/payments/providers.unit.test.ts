import { afterEach, describe, expect, it, vi } from 'vitest';

import { minorUnits } from './payments.service.js';
import {
  PaymentProviderError,
  signStripePayload,
  StripeProvider,
  stripeState,
} from './providers.js';

describe('payment amounts', () => {
  it('converts USD to minor units, rounding up so the payer never pays less than the credit', () => {
    expect(minorUnits('5', '1000000.5', 1)).toBe(5_000_003n);
    expect(minorUnits('12.5', '1', 100)).toBe(1_250n);
    expect(minorUnits('0.00000001', '1', 100)).toBe(1n);
  });

  it('rounds up to the gateway step: a toman gateway never gets a rial amount it cannot charge', () => {
    expect(minorUnits('5', '1000000.5', 1, 10)).toBe(5_000_010n);
    expect(minorUnits('5', '1000000', 1, 10)).toBe(5_000_000n);
    expect(minorUnits('0.00000001', '1', 1, 10)).toBe(10n);
  });
});

describe('Stripe charge of a stored method', () => {
  const stripe = new StripeProvider({
    secretKey: 'sk_test',
    webhookSecret: 'whsec_x',
    baseUrl: 'http://stripe.invalid',
  });
  const request = {
    paymentId: 'pay_1',
    amountMinor: 500n,
    description: 'test',
    method: { customerRef: 'cus_1', methodRef: 'pm_1' },
  };
  /** Runs one charge against a canned HTTP answer (or a network error). */
  const charge = async (answer: { status: number; body: unknown } | Error) => {
    const fetching = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(
            new Response(
              typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body),
              {
                status: answer.status,
              },
            ),
          ),
    );
    try {
      return await stripe.chargeStored(request);
    } finally {
      fetching.mockRestore();
    }
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a paid or declined intent is final', async () => {
    expect(
      await charge({ status: 200, body: { id: 'pi_1', status: 'succeeded', amount: 500 } }),
    ).toEqual({ providerRef: 'pi_1', state: { state: 'paid', providerTxId: 'pi_1' } });
    expect(
      await charge({
        status: 402,
        body: { error: { message: 'Your card was declined.', payment_intent: { id: 'pi_2' } } },
      }),
    ).toEqual({
      providerRef: 'pi_2',
      state: { state: 'failed', reason: 'Your card was declined.' },
    });
  });

  it('an intent the bank is still processing is pending, not failed', async () => {
    expect(
      await charge({ status: 200, body: { id: 'pi_3', status: 'processing', amount: 500 } }),
    ).toEqual({ providerRef: 'pi_3', state: { state: 'pending' } });
  });

  it('an intent that waits for the payer is a failure: nobody is there', async () => {
    const result = await charge({
      status: 200,
      body: { id: 'pi_4', status: 'requires_action', amount: 500 },
    });
    expect(result.state).toMatchObject({ state: 'failed' });
  });

  it.each([
    ['a network error', new TypeError('fetch failed')],
    ['a 5xx answer', { status: 503, body: '<h1>503</h1>' }],
    ['an answer that is not JSON', { status: 200, body: 'ok' }],
    ['a request still in progress under the same key', { status: 409, body: { error: {} } }],
    [
      'an idempotency error',
      { status: 400, body: { error: { type: 'idempotency_error', message: 'keys differ' } } },
    ],
  ])(
    '%s is an unknown outcome and throws instead of reporting a failure',
    async (_name, answer) => {
      await expect(charge(answer)).rejects.toThrow(PaymentProviderError);
    },
  );

  it('finds the charge of a payment by its id without charging, and tells "none" from "no answer"', async () => {
    const find = async (answer: { status: number; body: unknown }) => {
      const fetching = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify(answer.body), { status: answer.status }));
      try {
        const found = await stripe.findStoredCharge({ paymentId: 'pay_1', amountMinor: 500n });
        const [url, init] = fetching.mock.calls[0] ?? [];
        expect(init?.method).toBe('GET');
        expect(decodeURIComponent(url as string)).toContain(
          "payment_intents/search?query=metadata['paymentId']:'pay_1'",
        );
        return found;
      } finally {
        fetching.mockRestore();
      }
    };
    expect(
      await find({
        status: 200,
        body: { data: [{ id: 'pi_5', status: 'succeeded', amount: 500 }] },
      }),
    ).toEqual({ providerRef: 'pi_5', state: { state: 'paid', providerTxId: 'pi_5' } });
    expect(await find({ status: 200, body: { data: [] } })).toBeUndefined();
    await expect(find({ status: 400, body: { error: { message: 'bad' } } })).rejects.toThrow(
      PaymentProviderError,
    );
  });
});

describe('Stripe webhooks', () => {
  const stripe = new StripeProvider({
    secretKey: 'sk_test',
    webhookSecret: 'whsec_x',
    baseUrl: 'http://stripe.invalid',
  });
  const body = JSON.stringify({
    id: 'evt',
    type: 'checkout.session.completed',
    data: { object: {} },
  });

  it('accepts a fresh, correctly signed event', () => {
    const sig = signStripePayload(body, 'whsec_x', 1_000);
    expect(stripe.parseWebhook(Buffer.from(body), sig, 1_010).id).toBe('evt');
  });

  it.each([
    ['a wrong secret', signStripePayload(body, 'whsec_y', 1_000), 1_000],
    ['an old signature', signStripePayload(body, 'whsec_x', 1_000), 2_000],
    ['no signature', undefined, 1_000],
  ])('refuses %s', (_name, sig, now) => {
    expect(() => stripe.parseWebhook(Buffer.from(body), sig, now)).toThrow(/stripe/);
  });

  it('refuses a body changed after signing', () => {
    const sig = signStripePayload(body, 'whsec_x', 1_000);
    expect(() => stripe.parseWebhook(Buffer.from(`${body} `), sig, 1_000)).toThrow(/invalid/);
  });

  it('maps session states and checks the amount', () => {
    expect(
      stripeState({ payment_status: 'paid', amount_total: 500, payment_intent: 'pi' }, 500n),
    ).toEqual({ state: 'paid', providerTxId: 'pi' });
    expect(stripeState({ payment_status: 'paid', amount_total: 400 }, 500n).state).toBe('failed');
    expect(stripeState({ status: 'expired' }, 500n).state).toBe('expired');
    expect(stripeState({ status: 'open', payment_status: 'unpaid' }, 500n).state).toBe('pending');
  });
});
