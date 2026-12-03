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
 *   /stripe/v1/payment_intents/:id and /stripe/v1/payment_methods/:id read them back, and GET
 *   /stripe/v1/payment_intents/search?query=metadata['paymentId']:'…' finds the charge of a payment.
 * Zibal (card 35.4): POST /zibal/v1/{request,verify,inquiry} and the payer's page
 *   GET /zibal/start/:trackId?result=OK|NOK.
 * NextPay: POST /nextpay/nx/gateway/{token,verify} (form-encoded, tomans) and the payer's page
 *   GET /nextpay/nx/gateway/payment/:transId?result=OK|NOK.
 * Vandar: POST /vandar/api/v3/{send,verify} and the payer's page GET /vandar/v3/:token?result=OK|NOK.
 * Exchange rate (card 35.3): GET /fx/latest answers `{ "usd": { "sell": <rials>, "unit": "IRR" } }`;
 *   PUT /__fx `{ "rate": 1100000 }` sets it, `{ "down": true }` makes it answer 503 and
 *   `{ "garbage": true }` makes it answer something that is not a rate.
 * Outage: POST /__payments/outage `{ "provider": "zibal", "down": true }` makes every endpoint of
 *   that gateway (zarinpal, zibal, nextpay, vandar or stripe) answer 503 until switched back.
 * Test hooks: POST /__payments/stripe/:id/expire, POST /__payments/stripe/customers/:id/decline
 *   (`{ "declined": true }` makes the customer's card refuse every later charge), GET /__payments.
 *   POST /__payments/stripe/intents/next `{ "lostAnswer": 1 }` carries out the next off-session
 *   charge but answers 503 (the charge went through, the caller cannot know); `{ "processing": 1 }`
 *   leaves the next one `processing`, and POST /__payments/stripe/intents/:id/settle
 *   `{ "status": "succeeded" | "requires_payment_method" }` is the bank's late answer.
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
  status: 'succeeded' | 'requires_payment_method' | 'processing';
  paymentMethod: string | null;
  customer: string | null;
  /** `metadata[paymentId]` of an off-session charge. */
  paymentId?: string | undefined;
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
  /** Off-session charges still to be answered 503 after charging, or left `processing`. */
  const nextIntents = { lostAnswer: 0, processing: 0 };
  let refId = 100_000;

  if (!app.hasContentTypeParser('application/x-www-form-urlencoded'))
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

  // ───────────── Exchange rate source ─────────────

  const fx = { rate: 1_050_000, down: false, garbage: false };
  app.get('/fx/latest', (_req, reply) => {
    if (fx.down) return reply.status(503).send({ error: 'rate service unavailable' });
    if (fx.garbage) return { usd: { sell: 'n/a' } };
    return { usd: { sell: fx.rate, unit: 'IRR' }, updatedAt: new Date().toISOString() };
  });
  app.put<{ Body: { rate?: number; down?: boolean; garbage?: boolean } }>('/__fx', (req) => {
    if (typeof req.body.rate === 'number') fx.rate = req.body.rate;
    if (typeof req.body.down === 'boolean') fx.down = req.body.down;
    if (typeof req.body.garbage === 'boolean') fx.garbage = req.body.garbage;
    return fx;
  });

  // ───────────── Outage switch ─────────────

  const down = new Set<string>();
  app.addHook('onRequest', async (req, reply) => {
    const gateway = /^\/(zarinpal|zibal|nextpay|vandar|stripe)\//.exec(req.url)?.[1];
    if (gateway && down.has(gateway))
      await reply.status(503).type('text/html').send('<h1>503 Service Unavailable</h1>');
  });
  app.post<{ Body: { provider?: string; down?: boolean } }>('/__payments/outage', (req) => {
    const provider = req.body.provider ?? '';
    if (req.body.down === false) down.delete(provider);
    else down.add(provider);
    return { down: [...down] };
  });

  // ───────────── Zibal ─────────────

  interface RedirectPayment {
    amount: number;
    callbackUrl: string;
    orderId: string;
    paid: boolean;
    cancelled: boolean;
    verified: boolean;
    ref: number;
  }
  const blank = (amount: number, callbackUrl: string, orderId: string): RedirectPayment => ({
    amount,
    callbackUrl,
    orderId,
    paid: false,
    cancelled: false,
    verified: false,
    ref: 0,
  });
  /** The payer's page of a redirect gateway: pays (or not) and goes back to the callback. */
  const visit = (payment: RedirectPayment, result: string | undefined) => {
    if ((result ?? 'OK') === 'OK') {
      payment.paid = true;
      payment.ref = ++refId;
    } else payment.cancelled = true;
    return new URL(payment.callbackUrl);
  };

  const zibal = new Map<string, RedirectPayment>();
  let zibalTrack = 3_000_000_000;

  app.post<{
    Body: { merchant?: string; amount?: number; callbackUrl?: string; orderId?: string };
  }>('/zibal/v1/request', (req) => {
    const { merchant, amount, callbackUrl, orderId } = req.body;
    if (!merchant) return { result: 102, message: 'merchant not found' };
    if (!amount || amount < 1_000) return { result: 105, message: 'amount must be at least 1000' };
    if (!callbackUrl) return { result: 106, message: 'callbackUrl is invalid' };
    const trackId = ++zibalTrack;
    zibal.set(String(trackId), blank(amount, callbackUrl, orderId ?? ''));
    return { result: 100, message: 'success', trackId };
  });

  app.get<{ Params: { trackId: string }; Querystring: { result?: string } }>(
    '/zibal/start/:trackId',
    (req, reply) => {
      const payment = zibal.get(req.params.trackId);
      if (!payment) return reply.status(404).send({ error: 'unknown trackId' });
      const target = visit(payment, req.query.result);
      target.searchParams.set('success', payment.paid ? '1' : '0');
      target.searchParams.set('status', payment.paid ? '2' : '3');
      target.searchParams.set('trackId', req.params.trackId);
      target.searchParams.set('orderId', payment.orderId);
      return reply.redirect(target.toString(), 302);
    },
  );

  app.post<{ Body: { merchant?: string; trackId?: number } }>('/zibal/v1/verify', (req) => {
    const payment = zibal.get(String(req.body.trackId ?? ''));
    if (!payment) return { result: 203, message: 'trackId is invalid' };
    if (!payment.paid) return { result: 202, message: 'the order is not paid or has failed' };
    const result = payment.verified ? 201 : 100;
    payment.verified = true;
    return {
      result,
      message: result === 100 ? 'success' : 'already verified',
      amount: payment.amount,
      status: 1,
      refNumber: payment.ref,
      orderId: payment.orderId,
    };
  });

  app.post<{ Body: { merchant?: string; trackId?: number } }>('/zibal/v1/inquiry', (req) => {
    const payment = zibal.get(String(req.body.trackId ?? ''));
    if (!payment) return { result: 203, message: 'trackId is invalid' };
    return {
      result: 100,
      message: 'success',
      amount: payment.amount,
      // 1 paid and verified, 2 paid and not verified, 3 cancelled by the payer, -1 waiting.
      status: payment.verified ? 1 : payment.paid ? 2 : payment.cancelled ? 3 : -1,
      refNumber: payment.paid ? payment.ref : null,
      orderId: payment.orderId,
    };
  });

  // ───────────── NextPay ─────────────

  const nextpay = new Map<string, RedirectPayment>();

  app.post<{ Body: Record<string, string> }>('/nextpay/nx/gateway/token', (req) => {
    const { api_key: apiKey, amount, callback_uri: callbackUrl, order_id: orderId } = req.body;
    if (!apiKey) return { code: -20 };
    if (!orderId) return { code: -36 };
    if (!callbackUrl) return { code: -23 };
    // Tomans (`currency=IRT`, the default).
    if (!/^\d+$/.test(amount ?? '') || Number(amount) < 100) return { code: -24 };
    const transId = `${token('')}-np`;
    nextpay.set(transId, blank(Number(amount), callbackUrl, orderId));
    return { code: -1, trans_id: transId };
  });

  app.get<{ Params: { transId: string }; Querystring: { result?: string } }>(
    '/nextpay/nx/gateway/payment/:transId',
    (req, reply) => {
      const payment = nextpay.get(req.params.transId);
      if (!payment) return reply.status(404).send({ error: 'unknown trans_id' });
      // NextPay sends the payer back the same way whatever happened; only verify tells.
      const target = visit(payment, req.query.result);
      target.searchParams.set('trans_id', req.params.transId);
      target.searchParams.set('order_id', payment.orderId);
      target.searchParams.set('amount', String(payment.amount));
      return reply.redirect(target.toString(), 302);
    },
  );

  app.post<{ Body: Record<string, string> }>('/nextpay/nx/gateway/verify', (req) => {
    const payment = nextpay.get(req.body.trans_id ?? '');
    if (!req.body.api_key) return { code: -20 };
    if (!payment) return { code: -37 };
    if (Number(req.body.amount) !== payment.amount) return { code: -24 };
    if (payment.cancelled) return { code: -4 };
    if (!payment.paid) return { code: -1 };
    // A second verify of the same transaction is refused as a duplicate.
    if (payment.verified) return { code: -49 };
    payment.verified = true;
    return {
      code: 0,
      amount: payment.amount,
      order_id: payment.orderId,
      card_holder: '5022-29**-****-5020',
      Shaparak_Ref_Id: String(payment.ref),
    };
  });

  // ───────────── Vandar ─────────────

  const vandar = new Map<string, RedirectPayment>();

  app.post<{
    Body: { api_key?: string; amount?: number; callback_url?: string; factorNumber?: string };
  }>('/vandar/api/v3/send', (req, reply) => {
    const { api_key: apiKey, amount, callback_url: callbackUrl, factorNumber } = req.body;
    if (!apiKey) return reply.status(422).send({ status: 0, errors: ['api_key is required'] });
    if (!amount || amount < 10_000)
      return reply.status(422).send({ status: 0, errors: ['amount must be at least 10000'] });
    if (!callbackUrl)
      return reply.status(422).send({ status: 0, errors: ['callback_url is required'] });
    const id = token('');
    vandar.set(id, blank(amount, callbackUrl, factorNumber ?? ''));
    return { status: 1, token: id };
  });

  app.get<{ Params: { token: string }; Querystring: { result?: string } }>(
    '/vandar/v3/:token',
    (req, reply) => {
      const payment = vandar.get(req.params.token);
      if (!payment) return reply.status(404).send({ error: 'unknown token' });
      const target = visit(payment, req.query.result);
      target.searchParams.set('token', req.params.token);
      target.searchParams.set('payment_status', payment.paid ? 'OK' : 'FAILED');
      return reply.redirect(target.toString(), 302);
    },
  );

  app.post<{ Body: { api_key?: string; token?: string } }>(
    '/vandar/api/v3/verify',
    (req, reply) => {
      const payment = vandar.get(req.body.token ?? '');
      if (!payment) return reply.status(422).send({ status: 0, errors: ['token is invalid'] });
      if (!payment.paid)
        return reply.status(422).send({ status: 0, errors: ['the transaction is not paid'] });
      if (payment.verified)
        return reply
          .status(422)
          .send({ status: 0, errors: ['the transaction is already verified'] });
      payment.verified = true;
      return {
        status: 1,
        amount: `${String(payment.amount)}.00`,
        transId: payment.ref,
        factorNumber: payment.orderId,
        message: 'ok',
      };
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
      paymentId: req.body['metadata[paymentId]'],
    };
    if (intent.status === 'succeeded' && nextIntents.processing > 0) {
      nextIntents.processing--;
      intent.status = 'processing';
    }
    intents.set(intent.id, intent);
    if (typeof key === 'string') idempotent.set(key, intent);
    if (nextIntents.lostAnswer > 0) {
      // The charge is made; the answer never arrives.
      nextIntents.lostAnswer--;
      return reply.status(503).type('text/html').send('<h1>503 Service Unavailable</h1>');
    }
    if (intent.status === 'requires_payment_method')
      return reply.status(402).send({
        error: {
          code: 'card_declined',
          message: 'Your card was declined.',
          payment_intent: intentView(intent),
        },
      });
    return intentView(intent);
  });

  // Search, only on `metadata['paymentId']:'…'` (how a charge whose answer was lost is found).
  app.get<{ Querystring: { query?: string } }>(
    '/stripe/v1/payment_intents/search',
    (req, reply) => {
      if (!req.headers.authorization?.startsWith('Bearer sk_'))
        return reply.status(401).send({ error: { message: 'Invalid API Key provided' } });
      const paymentId = /^metadata\['paymentId'\]:'([^']*)'$/.exec(req.query.query ?? '')?.[1];
      if (paymentId === undefined)
        return reply.status(400).send({ error: { message: 'Unsupported search query' } });
      const data = [...intents.values()].filter((i) => i.paymentId === paymentId).map(intentView);
      return { object: 'search_result', data, has_more: false };
    },
  );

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

  app.post<{ Body: { lostAnswer?: number; processing?: number } | undefined }>(
    '/__payments/stripe/intents/next',
    (req) => {
      nextIntents.lostAnswer = req.body?.lostAnswer ?? 0;
      nextIntents.processing = req.body?.processing ?? 0;
      return nextIntents;
    },
  );

  app.post<{ Params: { id: string }; Body: { status?: string } | undefined }>(
    '/__payments/stripe/intents/:id/settle',
    (req, reply) => {
      const intent = intents.get(req.params.id);
      if (intent?.status !== 'processing')
        return reply.status(404).send({ error: 'not processing' });
      intent.status =
        req.body?.status === 'requires_payment_method' ? 'requires_payment_method' : 'succeeded';
      return intentView(intent);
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
    zibal: Object.fromEntries(zibal),
    nextpay: Object.fromEntries(nextpay),
    vandar: Object.fromEntries(vandar),
    stripe: Object.fromEntries([...stripe].map(([id, s]) => [id, sessionView(s)])),
    stripeRefunded: Object.fromEntries(refunded),
    /** Off-session charges: what was asked of the card, by intent id. */
    stripeIntents: Object.fromEntries(
      [...intents]
        .filter(([, i]) => i.paymentId !== undefined)
        .map(([id, i]) => [id, { amount: i.amount, status: i.status, paymentId: i.paymentId }]),
    ),
  }));
}
