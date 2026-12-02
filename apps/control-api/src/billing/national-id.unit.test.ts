import { describe, expect, it } from 'vitest';

import { BillingProfileBody } from './invoices.controller.js';
import { asciiDigits, isLegalNationalId, isNationalCode, isValidPartyId } from './national-id.js';

describe('Iranian national identifiers (card 36.7)', () => {
  it('accepts a company national ID whose check digit is right', () => {
    for (const id of ['10380284790', '14005550005', '10103300001'])
      expect(isLegalNationalId(id), id).toBe(true);
  });

  it('refuses a company national ID with a wrong check digit, a wrong length or equal digits', () => {
    for (const id of [
      '10380284791', // last digit changed
      '10380284970', // two digits swapped
      '14000000001',
      '1038028479',
      '103802847900',
      '11111111111',
      '1038028479a',
      '',
    ])
      expect(isLegalNationalId(id), id).toBe(false);
  });

  it('accepts and refuses a person’s national code by its check digit', () => {
    for (const code of ['0067749828', '0499370899', '1234567891'])
      expect(isNationalCode(code), code).toBe(true);
    for (const code of ['0067749829', '1234567890', '0000000000', '1111111111', '006774982', ''])
      expect(isNationalCode(code), code).toBe(false);
  });

  it('catches every single-digit typo in a national code', () => {
    const valid = '0067749828';
    for (let i = 0; i < valid.length; i++)
      for (let d = 0; d < 10; d++) {
        const typo = `${valid.slice(0, i)}${String(d)}${valid.slice(i + 1)}`;
        if (typo !== valid) expect(isNationalCode(typo), typo).toBe(false);
      }
  });

  it('reads Persian and Arabic digits and picks the rule by party type', () => {
    expect(asciiDigits('۱۰۳۸۰۲۸۴۷۹۰')).toBe('10380284790');
    expect(asciiDigits('٠٠٦٧٧٤٩٨٢٨')).toBe('0067749828');
    expect(isValidPartyId('legal', '10380284790')).toBe(true);
    expect(isValidPartyId('natural', '10380284790')).toBe(false);
    expect(isValidPartyId('natural', '0067749828')).toBe(true);
  });
});

describe('the legal details form (card 36.7)', () => {
  const company = { partyType: 'legal', legalName: 'شرکت نمونه' };

  it('an invalid national ID is refused with a message on that field', () => {
    const wrong = BillingProfileBody.safeParse({ ...company, nationalId: '10380284791' });
    expect(wrong.success).toBe(false);
    expect(wrong.error?.issues[0]).toMatchObject({
      path: ['nationalId'],
      message: 'the national ID is not valid (its check digit does not match)',
    });
    expect(
      BillingProfileBody.safeParse({
        partyType: 'natural',
        legalName: 'علی',
        nationalId: '1234567890',
      }).success,
    ).toBe(false);
  });

  it('a valid one is accepted in Persian digits and stored in ASCII', () => {
    const ok = BillingProfileBody.safeParse({
      ...company,
      nationalId: '۱۰۳۸۰۲۸۴۷۹۰',
      economicCode: '۴۱۱۱۱۱۱۱۱۱۱۱',
      postalCode: '1234567890',
      address: 'تهران',
    });
    expect(ok.success).toBe(true);
    expect(ok.data).toMatchObject({ nationalId: '10380284790', economicCode: '411111111111' });
    expect(
      BillingProfileBody.safeParse({
        partyType: 'natural',
        legalName: 'علی',
        nationalId: '0067749828',
      }).success,
    ).toBe(true);
    // The identifier stays optional: a profile without one is saved, it just cannot get an
    // official invoice yet.
    expect(BillingProfileBody.safeParse(company).success).toBe(true);
  });
});
