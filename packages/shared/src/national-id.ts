/**
 * Iranian identifiers on invoices (card 36.7): the checksum of a person's national code (کد ملی, 10
 * digits) and of a company's national ID (شناسهٔ ملی, 11 digits). A mistyped identifier makes an
 * official invoice useless to the buyer, so it is refused when the legal details are saved.
 *
 * Browser-safe (no Node imports): the portal checks the same rules while the form is open.
 */

/** Persian or Arabic-Indic digits to ASCII, so `۱۲۳` and `123` are the same identifier. */
export const asciiDigits = (s: string) =>
  s.replace(/[۰-۹٠-٩]/g, (d) => String((d.codePointAt(0) ?? 0) & 0xf));

/**
 * A person's national code: the first nine digits weighted 10 down to 2, modulo 11; the tenth digit
 * is the remainder when it is below 2, otherwise 11 minus it. Ten equal digits pass the arithmetic
 * but are never issued.
 */
export function isNationalCode(code: string): boolean {
  if (!/^\d{10}$/.test(code) || /^(\d)\1{9}$/.test(code)) return false;
  const digits = Array.from(code, Number);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (digits[i] ?? 0) * (10 - i);
  const remainder = sum % 11;
  return digits[9] === (remainder < 2 ? remainder : 11 - remainder);
}

const LEGAL_WEIGHTS = [29, 27, 23, 19, 17, 29, 27, 23, 19, 17];

/**
 * A company's national ID: each of the first ten digits plus (the tenth digit + 2), weighted
 * 29, 27, 23, 19, 17 twice over, modulo 11 (10 counts as 0); the result is the eleventh digit.
 */
export function isLegalNationalId(id: string): boolean {
  if (!/^\d{11}$/.test(id) || /^(\d)\1{10}$/.test(id)) return false;
  const digits = Array.from(id, Number);
  const offset = (digits[9] ?? 0) + 2;
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += ((digits[i] ?? 0) + offset) * (LEGAL_WEIGHTS[i] ?? 0);
  const remainder = sum % 11;
  return digits[10] === (remainder === 10 ? 0 : remainder);
}

/** The identifier of a party: a company's national ID or a person's national code. */
export function isValidPartyId(partyType: 'legal' | 'natural', id: string): boolean {
  return partyType === 'legal' ? isLegalNationalId(id) : isNationalCode(id);
}

/** The kind of party an identifier names: 10 digits are a person, anything else a company. */
export function partyTypeFor(id: string): 'legal' | 'natural' {
  return asciiDigits(id).trim().length === 10 ? 'natural' : 'legal';
}

/** Checks an identifier as the party type its length implies (the portal's single field). */
export function isValidNationalId(value: string): boolean {
  const digits = asciiDigits(value).trim();
  return isValidPartyId(partyTypeFor(digits), digits);
}
