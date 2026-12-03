/**
 * Card 36.7: legal details and official top-up invoices. An identifier with a wrong check digit
 * is refused; the official invoice of a top-up carries the customer's legal details as they were
 * when it was issued, once per payment, and is a document only (the ledger audit stays clean).
 */
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';

import { request, urls } from '../harness.mjs';

const WEIGHTS = [29, 27, 23, 19, 17, 29, 27, 23, 19, 17];
/** A company national ID (11 digits) with a valid check digit. */
function companyId() {
  const digits = [randomInt(1, 10), ...Array.from({ length: 9 }, () => randomInt(0, 10))];
  const add = digits[9] + 2;
  const sum = digits.reduce((s, d, i) => s + (d + add) * WEIGHTS[i], 0);
  return `${digits.join('')}${String(sum % 11 === 10 ? 0 : sum % 11)}`;
}
const wrongCheckDigit = (id) => `${id.slice(0, -1)}${String((Number(id.at(-1)) + 1) % 10)}`;

export async function register({ scenario, TAG, customer, pay }) {
  await scenario(
    '36.7 a wrong national ID is refused; the official invoice of a top-up carries the legal details it was issued with',
    async () => {
      const who = await customer('legal');
      const nationalId = companyId();
      const profile = {
        partyType: 'legal',
        legalName: `S6 Legal ${TAG} Co.`,
        nationalId,
        economicCode: '411111111111',
        registrationNumber: '123456',
        address: 'Tehran, Valiasr St., No. 1',
        postalCode: '1234567890',
        phone: '021-12345678',
      };
      for (const bad of [wrongCheckDigit(nationalId), '1111111111', '12345']) {
        const refused = await who.cust(
          'PUT',
          'billing-profile',
          { ...profile, nationalId: bad },
          null,
        );
        assert.equal(refused.response.status, 422, `${bad}: ${refused.text}`);
        assert.match(refused.text, /nationalId/);
      }

      const paid = await pay(who, { provider: 'zibal', amountUsd: '2' }, { result: 'OK' });
      assert.equal(paid.status, 'succeeded');
      // Without legal details there is nothing to put on the invoice.
      const missing = await who.cust(
        'POST',
        `wallet/payments/${paid.paymentId}/official-invoice`,
        undefined,
        422,
      );
      assert.match(missing.body.detail, /legalName, nationalId, address, postalCode/);

      // Persian digits are accepted and stored as ASCII.
      const persian = nationalId.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]);
      const saved = (await who.cust('PUT', 'billing-profile', { ...profile, nationalId: persian }))
        .body;
      assert.equal(saved.nationalId, nationalId);

      const issued = await who.cust(
        'POST',
        `wallet/payments/${paid.paymentId}/official-invoice`,
        undefined,
        null,
      );
      assert.ok([200, 201].includes(issued.response.status), issued.text);
      const invoice = issued.body;
      assert.match(invoice.number, /^TOP-\d{4}-\d{6}$/);
      const text = JSON.stringify(invoice);
      for (const value of [profile.legalName, nationalId, profile.economicCode, profile.postalCode])
        assert.ok(text.includes(value), `${value} on the invoice`);

      // A later change of the profile leaves the issued invoice alone; asking again returns it.
      await who.cust('PUT', 'billing-profile', { ...profile, legalName: `Renamed ${TAG}` });
      const again = (
        await who.cust(
          'POST',
          `wallet/payments/${paid.paymentId}/official-invoice`,
          undefined,
          null,
        )
      ).body;
      assert.equal(again.id, invoice.id);
      assert.equal(again.number, invoice.number);
      assert.ok(JSON.stringify(again).includes(profile.legalName));
      const list = (await who.cust('GET', 'official-invoices')).body;
      assert.equal((list.items ?? list).length, 1);

      const pdf = await fetch(
        `${urls.admin}/api/v1/orgs/${who.id}/official-invoices/${invoice.id}/pdf`,
        {
          headers: { authorization: `Bearer ${await tokenOf(who)}` },
        },
      );
      assert.equal(pdf.status, 200);
      assert.match(pdf.headers.get('content-type') ?? '', /application\/pdf/);
      assert.equal(
        Buffer.from(await pdf.arrayBuffer())
          .subarray(0, 4)
          .toString(),
        '%PDF',
      );

      // Another organization's payment is not this customer's to invoice.
      const stranger = await customer('legal-stranger');
      await stranger.cust(
        'POST',
        `wallet/payments/${paid.paymentId}/official-invoice`,
        undefined,
        404,
      );
    },
  );
}

/** A fresh access token of a customer (the PDF route is read with fetch, not as JSON). */
async function tokenOf(who) {
  const { body } = await request(
    `${urls.admin}/api/v1/auth/login`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: who.email, password: who.password, captchaToken: 'mock-pass' }),
    },
    200,
  );
  return body.accessToken;
}
