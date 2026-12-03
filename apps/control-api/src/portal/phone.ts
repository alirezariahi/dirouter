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
/**
 * Codes above the caps of a number that are kept for a requester who has asked for fewer than
 * this many in the window: whoever uses up a number's sends cannot lock its owner out alone.
 */
export const OTP_SENDS_RESERVED = 2;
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
 * Country codes whose national numbers are dialled with a trunk `0` that is not part of the
 * number: `+44 07911 123456` and `+44 7911 123456` are one phone. No number of these countries
 * starts with 0 after the country code, so a 0 there is always the trunk prefix kept by mistake.
 * Countries without a trunk zero are left alone, and so are those whose numbers really start
 * with 0 (Italy +39, Ivory Coast +225, Congo +242, Gabon +241).
 */
const TRUNK_ZERO_COUNTRIES = new Set(
  (
    '20 27 31 32 33 40 41 43 44 46 49 51 54 55 60 61 62 63 64 66 81 82 84 86 90 91 92 93 94 95 98 ' +
    '212 213 234 254 255 256 353 358 380 880 964 966 971 972'
  ).split(' '),
);

/**
 * `44 0 7911…` → `44 7911…` for the countries above; every other number is returned as is.
 * Undefined when a zero is left after that: no such number exists, and accepting it would give
 * the same phone yet another spelling.
 */
function stripTrunkZero(digits: string): string | undefined {
  // Country codes are prefix-free, so at most one of the three lengths is a code.
  for (const length of [1, 2, 3]) {
    if (!TRUNK_ZERO_COUNTRIES.has(digits.slice(0, length))) continue;
    if (digits[length] !== '0') return digits;
    const stripped = `${digits.slice(0, length)}${digits.slice(length + 1)}`;
    return stripped[length] === '0' ? undefined : stripped;
  }
  return digits;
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
  // `+98 0912…`, `+44 07911…`: the trunk zero is often kept after the country code by mistake.
  // Without this one phone has two spellings, two hashes and two welcome credits.
  const stripped = stripTrunkZero(digits);
  if (stripped === undefined) return undefined;
  digits = stripped;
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
