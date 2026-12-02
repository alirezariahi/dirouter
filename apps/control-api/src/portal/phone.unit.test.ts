import { describe, expect, it } from 'vitest';

import {
  hashOtp,
  maskPhone,
  nationalPhone,
  newOtpCode,
  normalizePhone,
  otpMatches,
  phoneHash,
} from './phone.js';

const PEPPER = 'p'.repeat(32);

describe('normalizePhone', () => {
  it('reads every common spelling of an Iranian mobile number as the same number', () => {
    for (const spelling of [
      '+989123456789',
      '+98 912 345 6789',
      '00989123456789',
      '0098 912-345-6789',
      '989123456789',
      '09123456789',
      '0912 345 67 89',
      '9123456789',
      '+98 0912 345 6789',
      '(0912) 345.6789',
      '۰۹۱۲۳۴۵۶۷۸۹',
      '+۹۸۹۱۲۳۴۵۶۷۸۹',
      '٠٩١٢٣٤٥٦٧٨٩',
    ])
      expect(normalizePhone(spelling), spelling).toBe('+989123456789');
  });

  it('refuses what is not a mobile number', () => {
    for (const bad of [
      '',
      '12345',
      '02122334455', // an Iranian landline
      '+982122334455',
      '0912345678', // one digit short
      '091234567890',
      '09a23456789',
      '+98912345678x',
      '4915112345678', // another country without its plus sign
    ])
      expect(normalizePhone(bad), bad).toBeUndefined();
  });

  it('accepts a number of another country only with its country code', () => {
    expect(normalizePhone('+49 151 1234 5678')).toBe('+4915112345678');
    expect(normalizePhone('004915112345678')).toBe('+4915112345678');
  });
});

describe('phone helpers', () => {
  it('hashes equal numbers equally, with the pepper', () => {
    const a = phoneHash(normalizePhone('09123456789') ?? '', PEPPER);
    expect(a).toBe(phoneHash(normalizePhone('+98 912 345 6789') ?? '', PEPPER));
    expect(a).not.toBe(phoneHash('+989123456780', PEPPER));
    expect(a).not.toBe(phoneHash('+989123456789', 'q'.repeat(32)));
    expect(a).not.toContain('9123456789');
  });

  it('formats a number for Iranian SMS services and for display', () => {
    expect(nationalPhone('+989123456789')).toBe('09123456789');
    expect(nationalPhone('+4915112345678')).toBe('+4915112345678');
    expect(maskPhone('+989123456789')).toBe('+98912***6789');
  });
});

describe('one-time codes', () => {
  it('are six digits', () => {
    for (let i = 0; i < 200; i++) expect(newOtpCode()).toMatch(/^\d{6}$/);
  });

  it('are stored as a keyed hash bound to their challenge', () => {
    const hash = hashOtp('otp_1', '123456', PEPPER);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('123456');
    expect(hashOtp('otp_2', '123456', PEPPER)).not.toBe(hash);
    expect(hashOtp('otp_1', '123456', 'q'.repeat(32))).not.toBe(hash);
  });

  it('match only the right code, also typed with Persian digits', () => {
    const hash = hashOtp('otp_1', '123456', PEPPER);
    expect(otpMatches(hash, 'otp_1', '123456', PEPPER)).toBe(true);
    expect(otpMatches(hash, 'otp_1', ' ۱۲۳۴۵۶ ', PEPPER)).toBe(true);
    expect(otpMatches(hash, 'otp_1', '123457', PEPPER)).toBe(false);
    expect(otpMatches(hash, 'otp_2', '123456', PEPPER)).toBe(false);
    // A damaged stored value is a mismatch, not an exception.
    expect(otpMatches('zz', 'otp_1', '123456', PEPPER)).toBe(false);
  });
});
