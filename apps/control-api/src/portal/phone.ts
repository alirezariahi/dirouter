/**
 * Mobile numbers and one-time codes of the portal (card 36.4).
 *
 * - A number is stored and compared in one form (E.164), so `+98 912 345 6789`, `0098912…`,
 *   `0912…` and `۰۹۱۲…` are the same number. Without that, one phone could collect the welcome
 *   credit once per spelling.
 * - A code is six random digits. Only its HMAC (keyed with `KEY_PEPPER` and bound to the challenge
 *   id) is stored, and the comparison is constant-time.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/** Lifetime of a code, wrong answers it tolerates, and the send limits of one number. */
export const OTP_TTL_MS = 3 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_GAP_SECONDS = 60;
export const OTP_SENDS_PER_HOUR = 5;
export const OTP_SENDS_PER_DAY = 10;
/** Codes one client address may request per hour, whatever the numbers. */
export const OTP_SENDS_PER_IP_PER_HOUR = 20;

const PERSIAN_ZERO = 0x06f0;
const ARABIC_ZERO = 0x0660;

/** Persian and Arabic-Indic digits as ASCII digits. */
function asciiDigits(value: string): string {
  return value.replace(/[۰-۹٠-٩]/g, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code - (code >= PERSIAN_ZERO ? PERSIAN_ZERO : ARABIC_ZERO));
  });
}

/**
 * The E.164 form of a mobile number, or undefined when it is not one. Iranian numbers are accepted
 * in every common spelling (`+98…`, `0098…`, `98…`, `09…`, `9…`); a number of another country needs
 * its country code (`+…` or `00…`).
 */
export function normalizePhone(input: string): string | undefined {
  const compact = asciiDigits(input).replace(/[\s\-().‌‎‏]/g, '');
  if (!/^\+?\d{8,17}$/.test(compact)) return undefined;
  let digits: string;
  if (compact.startsWith('+')) digits = compact.slice(1);
  else if (compact.startsWith('00')) digits = compact.slice(2);
  else if (/^09\d{9}$/.test(compact)) digits = `98${compact.slice(1)}`;
  else if (/^9\d{9}$/.test(compact)) digits = `98${compact}`;
  else if (/^989\d{9}$/.test(compact)) digits = compact;
  else return undefined;
  // `+98 0912…`: the trunk zero is often kept after the country code by mistake.
  if (/^980\d{10}$/.test(digits)) digits = `98${digits.slice(3)}`;
  if (digits.startsWith('98')) return /^989\d{9}$/.test(digits) ? `+${digits}` : undefined;
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : undefined;
}

/** `09123456789` for an Iranian number (what Iranian SMS services expect), else the E.164 form. */
export function nationalPhone(phone: string): string {
  return phone.startsWith('+98') ? `0${phone.slice(3)}` : phone;
}

/** `+98912***6789`: enough to recognise the number, not enough to read it from a screen. */
export function maskPhone(phone: string): string {
  return phone.length <= 8 ? phone : `${phone.slice(0, 6)}***${phone.slice(-4)}`;
}

/** Keyed hash of a normalised number: the key of rate limits and of the welcome-credit registry. */
export function phoneHash(phone: string, pepper: string): string {
  return createHmac('sha256', pepper).update(`phone:${phone}`).digest('hex');
}

export function newOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** The stored form of a code; bound to its challenge so a hash is useless for another one. */
export function hashOtp(challengeId: string, code: string, pepper: string): string {
  return createHmac('sha256', pepper).update(`otp:${challengeId}:${code}`).digest('hex');
}

/** Constant-time check of an answer against the stored hash. */
export function otpMatches(
  storedHash: string,
  challengeId: string,
  code: string,
  pepper: string,
): boolean {
  const expected = Buffer.from(storedHash, 'hex');
  const presented = Buffer.from(hashOtp(challengeId, asciiDigits(code).trim(), pepper), 'hex');
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}
