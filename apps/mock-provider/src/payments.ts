/**
 * Fake payment providers (card 19.2): just enough of Zarinpal v4 and Stripe Checkout to run the
 * top-up flow end to end in tests and on the dev stack, without real accounts.
 *
 * Zarinpal: POST /zarinpal/pg/v4/payment/{request,verify}.json and the payer's page
 *   GET /zarinpal/pg/StartPay/:authority?result=OK|NOK (redirects to the callback).
 * Stripe:   POST /stripe/v1/checkout/sessions, GET /stripe/v1/checkout/sessions/:id and the payer's
 *   page GET /stripe/pay/:id?result=paid|cancel, which also delivers a signed webhook.
 *   POST /stripe/v1/refunds returns money for a paid session (card 35.7).
 * Test hooks: POST /__payments/stripe/:id/expire, POST /__payments/stripe/refunds/fail,
 *   GET /__payments.
 *   Stored cards (card 35.1): a session created with `customer_creation=always` keeps a customer
 *   and a payment method; POST /stripe/v1/payment_intents charges it off-session, GET
 *   /stripe/v1/payment_intents/:id and /stripe/v1/payment_methods/:id read them back.
 * Test hooks: POST /__payments/stripe/:id/expire, POST /__payments/stripe/customers/:id/decline
 *   (`{ "declined": true }` makes the customer's card refuse every later charge), GET /__payments.
 */
import { createHmac, randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

export interface PaymentMockOptions {
  /** Public origin of this mock as the payer's browser sees it (Stripe session URLs). */
  publicUrl?: string | undefined;
  /** Where to deliver Stripe webhooks and the secret to sign them with. */
  stripeWebhookUrl?: string | undefined;
  stripeWebhookSecret?: string | undefined;
}

interface ZarinpalPayment {
  amount: number;
  callbackUrl: string;
  paid: boolean;
  verified: boolean;
  refId: number;
}
interface StripeSession {
  id: string;
  amount: number;
  successUrl: string;
  cancelUrl: string;
  clientReferenceId: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'paid' | 'unpaid';
  paymentIntent: string | null;
  saveMethod: boolean;
  customer: string | null;
}
interface StripeIntent {
  id: string;
  amount: number;
  status: 'succeeded' | 'requires_payment_method';
  paymentMethod: string | null;
  customer: string | null;
}

const token = (prefix: string) => `${prefix}${randomBytes(12).toString('hex')}`;

export function registerPayments(app: FastifyInstance, options: PaymentMockOptions = {}): void {
  const zarinpal = new Map<string, ZarinpalPayment>();
  const stripe = new Map<string, StripeSession>();
  /** Cents refunded per session, the answers by idempotency key, and refusals still to give. */
  const refunded = new Map<string, number>();
  const refunds = new Map<string, Record<string, unknown>>();
  let refundFailures = 0;
  const intents = new Map<string, StripeIntent>();
  /** Payment method id to its customer; a declined customer's card refuses off-session charges. */
  const methods = new Map<string, string>();
  const declined = new Set<string>();
  const idempotent = new Map<string, StripeIntent>();
  let refId = 100_000;

  if (!app.hasContentTypeParser('application/x-www-form-urlencoded'))
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

  // ───────────── Zarinpal ─────────────

  app.post<{ Body: { amount?: number; callback_url?: string; merchant_id?: string } }>(
    '/zarinpal/pg/v4/payment/request.json',
    (req) => {
      const { amount, callback_url: callbackUrl, merchant_id: merchant } = req.body;
      if (!merchant || !amount || amount < 1_000 || !callbackUrl)
        return { data: [], errors: { code: -9, message: 'The input params invalid' } };
      const authority = `A${randomBytes(17).toString('hex').toUpperCase()}`.slice(0, 36);
      zarinpal.set(authority, { amount, callbackUrl, paid: false, verified: false, refId: 0 });
      return { data: { code: 100, message: 'Success', authority, fee: 0 }, errors: [] };
    },
  );

  app.get<{ Params: { authority: string }; Querystring: { result?: string } }>(
    '/zarinpal/pg/StartPay/:authority',
    (req, reply) => {
      const payment = zarinpal.get(req.params.authority);
      if (!payment) return reply.status(404).send({ error: 'unknown authority' });
      const ok = (req.query.result ?? 'OK') === 'OK';
      if (ok) {
        payment.paid = true;
        payment.refId = ++refId;
      }
      const target = new URL(payment.callbackUrl);
      target.searchParams.set('Authority', req.params.authority);
      target.searchParams.set('Status', ok ? 'OK' : 'NOK');
      return reply.redirect(target.toString(), 302);
    },
  );

  app.post<{ Body: { authority?: string; amount?: number } }>(
    '/zarinpal/pg/v4/payment/verify.json',
    (req) => {
      const payment = zarinpal.get(req.body.authority ?? '');
      if (!payment || payment.amount !== req.body.amount)
        return { data: [], errors: { code: -50, message: 'Amount or authority mismatch' } };
      if (!payment.paid)
        return { data: [], errors: { code: -51, message: 'Session is not valid' } };
      const code = payment.verified ? 101 : 100;
      payment.verified = true;
      return {
        data: { code, message: code === 100 ? 'Paid' : 'Verified', ref_id: payment.refId },
        errors: [],
      };
    },
  );

  // ───────────── Stripe ─────────────

  const sessionView = (s: StripeSession) => ({
    id: s.id,
    object: 'checkout.session',
    url: s.status === 'open' ? `${options.publicUrl ?? ''}/stripe/pay/${s.id}` : null,
    status: s.status,
    payment_status: s.paymentStatus,
    payment_intent: s.paymentIntent,
    amount_total: s.amount,
    client_reference_id: s.clientReferenceId,
    customer: s.customer,
  });
  const intentView = (i: StripeIntent) => ({
    id: i.id,
    object: 'payment_intent',
    amount: i.amount,
    status: i.status,
    payment_method: i.paymentMethod,
    customer: i.customer,
  });

  async function deliver(session: StripeSession, type: string) {
    if (!options.stripeWebhookUrl || !options.stripeWebhookSecret) return;
    const payload = JSON.stringify({
      id: token('evt_'),
      type,
      data: { object: sessionView(session) },
    });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', options.stripeWebhookSecret)
      .update(`${String(t)}.${payload}`)
      .digest('hex');
    await fetch(options.stripeWebhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${String(t)},v1=${v1}`,
      },
      body: payload,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }

  app.post<{ Body: Record<string, string> }>('/stripe/v1/checkout/sessions', (req, reply) => {
    if (!req.headers.authorization?.startsWith('Bearer sk_'))
      return reply.status(401).send({ error: { message: 'Invalid API Key provided' } });
    const amount = Number(req.body['line_items[0][price_data][unit_amount]']);
    if (!Number.isInteger(amount) || amount < 50)
      return reply.status(400).send({ error: { message: 'Amount must be at least 50 cents' } });
    const session: StripeSession = {
      id: token('cs_test_'),
      amount,
      successUrl: req.body.success_url ?? '',
      cancelUrl: req.body.cancel_url ?? '',
      clientReferenceId: req.body.client_reference_id ?? '',
      status: 'open',
      paymentStatus: 'unpaid',
      paymentIntent: null,
      saveMethod: req.body.customer_creation === 'always',
      customer: null,
    };
    stripe.set(session.id, session);
    return sessionView(session);
  });

  app.get<{ Params: { id: string } }>('/stripe/v1/checkout/sessions/:id', (req, reply) => {
    const session = stripe.get(req.params.id);
    if (!session) return reply.status(404).send({ error: { message: 'No such checkout.session' } });
    return sessionView(session);
  });

  app.get<{ Params: { id: string }; Querystring: { result?: string; webhook?: string } }>(
    '/stripe/pay/:id',
    async (req, reply) => {
      const session = stripe.get(req.params.id);
      if (session?.status !== 'open') return reply.status(404).send({ error: 'session closed' });
      if ((req.query.result ?? 'paid') !== 'paid') return reply.redirect(session.cancelUrl, 302);
      session.status = 'complete';
      session.paymentStatus = 'paid';
      session.paymentIntent = token('pi_');
      const intent: StripeIntent = {
        id: session.paymentIntent,
        amount: session.amount,
        status: 'succeeded',
        paymentMethod: token('pm_'),
        customer: null,
      };
      if (session.saveMethod) {
        session.customer = token('cus_');
        intent.customer = session.customer;
        methods.set(intent.paymentMethod ?? '', session.customer);
      }
      intents.set(intent.id, intent);
      // ?webhook=none simulates a lost webhook (the return page or reconcile must credit).
      if (req.query.webhook !== 'none') await deliver(session, 'checkout.session.completed');
      return reply.redirect(session.successUrl, 302);
    },
  );

  // Refunds (card 35.7): at most what was paid, idempotent by the Idempotency-Key header.
  app.post<{ Body: Record<string, string> }>('/stripe/v1/refunds', (req, reply) => {
    if (!req.headers.authorization?.startsWith('Bearer sk_'))
      return reply.status(401).send({ error: { message: 'Invalid API Key provided' } });
    const key = String(req.headers['idempotency-key'] ?? '');
    const seen = key ? refunds.get(key) : undefined;
    if (seen) return seen;
    if (refundFailures > 0) {
      refundFailures--;
      return reply.status(400).send({ error: { message: 'Refund refused by the mock' } });
    }
    const session = [...stripe.values()].find(
      (s) => s.paymentIntent !== null && s.paymentIntent === req.body.payment_intent,
    );
    if (!session) return reply.status(404).send({ error: { message: 'No such payment_intent' } });
    const amount = Number(req.body.amount);
    const already = refunded.get(session.id) ?? 0;
    if (!Number.isInteger(amount) || amount < 1 || already + amount > session.amount)
      return reply
        .status(400)
        .send({ error: { message: 'Refund amount is greater than the unrefunded amount' } });
    refunded.set(session.id, already + amount);
    const refund = {
      id: token('re_'),
      object: 'refund',
      amount,
      status: 'succeeded',
      payment_intent: session.paymentIntent,
    };
    if (key) refunds.set(key, refund);
    return refund;
  });

  /** Test hook: the next `count` refunds are refused. */
  app.post<{ Querystring: { count?: string } }>('/__payments/stripe/refunds/fail', (req) => {
    refundFailures = Number(req.query.count ?? 1);
    return { failing: refundFailures };
  });

  // Off-session charge of a stored card.
  app.post<{ Body: Record<string, string> }>('/stripe/v1/payment_intents', (req, reply) => {
    if (!req.headers.authorization?.startsWith('Bearer sk_'))
      return reply.status(401).send({ error: { message: 'Invalid API Key provided' } });
    const key = req.headers['idempotency-key'];
    const seen = typeof key === 'string' ? idempotent.get(key) : undefined;
    if (seen) return intentView(seen);
    const amount = Number(req.body.amount);
    const customer = req.body.customer ?? '';
    const method = req.body.payment_method ?? '';
    if (!Number.isInteger(amount) || amount < 50)
      return reply.status(400).send({ error: { message: 'Amount must be at least 50 cents' } });
    if (methods.get(method) !== customer)
      return reply.status(400).send({ error: { message: 'No such PaymentMethod' } });
    const intent: StripeIntent = {
      id: token('pi_'),
      amount,
      status: declined.has(customer) ? 'requires_payment_method' : 'succeeded',
      paymentMethod: method,
      customer,
    };
    intents.set(intent.id, intent);
    if (typeof key === 'string') idempotent.set(key, intent);
    if (intent.status !== 'succeeded')
      return reply.status(402).send({
        error: {
          code: 'card_declined',
          message: 'Your card was declined.',
          payment_intent: intentView(intent),
        },
      });
    return intentView(intent);
  });

  app.get<{ Params: { id: string } }>('/stripe/v1/payment_intents/:id', (req, reply) => {
    const intent = intents.get(req.params.id);
    if (!intent) return reply.status(404).send({ error: { message: 'No such payment_intent' } });
    return intentView(intent);
  });

  app.get<{ Params: { id: string } }>('/stripe/v1/payment_methods/:id', (req, reply) => {
    if (!methods.has(req.params.id))
      return reply.status(404).send({ error: { message: 'No such PaymentMethod' } });
    return {
      id: req.params.id,
      object: 'payment_method',
      customer: methods.get(req.params.id),
      card: { brand: 'visa', last4: '4242' },
    };
  });

  app.post<{ Params: { id: string }; Body: { declined?: boolean } | undefined }>(
    '/__payments/stripe/customers/:id/decline',
    (req) => {
      if (req.body?.declined === false) declined.delete(req.params.id);
      else declined.add(req.params.id);
      return { customer: req.params.id, declined: declined.has(req.params.id) };
    },
  );

  app.post<{ Params: { id: string } }>('/__payments/stripe/:id/expire', async (req, reply) => {
    const session = stripe.get(req.params.id);
    if (session?.status !== 'open') return reply.status(404).send({ error: 'not open' });
    session.status = 'expired';
    await deliver(session, 'checkout.session.expired');
    return sessionView(session);
  });

  app.get('/__payments', () => ({
    zarinpal: Object.fromEntries(zarinpal),
    stripe: Object.fromEntries([...stripe].map(([id, s]) => [id, sessionView(s)])),
    stripeRefunded: Object.fromEntries(refunded),
  }));
}
