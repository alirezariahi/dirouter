/**
 * Check digits of Iranian identifiers (card 36.7), so a typo is caught while the form is still
 * open. The same rules as `apps/control-api/src/billing/national-id.ts`; the API is the authority.
 */

/** Persian or Arabic-Indic digits to ASCII. */
export const asciiDigits = (s: string) =>
  s.replace(/[۰-۹٠-٩]/g, (d) => String((d.codePointAt(0) ?? 0) & 0xf));

/** A person's national code (کد ملی, 10 digits). */
export function isNationalCode(code: string): boolean {
  if (!/^\d{10}$/.test(code) || /^(\d)\1{9}$/.test(code)) return false;
  const digits = Array.from(code, Number);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (digits[i] ?? 0) * (10 - i);
  const remainder = sum % 11;
  return digits[9] === (remainder < 2 ? remainder : 11 - remainder);
}

const LEGAL_WEIGHTS = [29, 27, 23, 19, 17, 29, 27, 23, 19, 17];

/** A company's national ID (شناسهٔ ملی, 11 digits). */
export function isLegalNationalId(id: string): boolean {
  if (!/^\d{11}$/.test(id) || /^(\d)\1{10}$/.test(id)) return false;
  const digits = Array.from(id, Number);
  const offset = (digits[9] ?? 0) + 2;
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += ((digits[i] ?? 0) + offset) * (LEGAL_WEIGHTS[i] ?? 0);
  const remainder = sum % 11;
  return digits[10] === (remainder === 10 ? 0 : remainder);
}

/** 10 digits are a person's national code, 11 a company's national ID; anything else is neither. */
export function isValidNationalId(value: string): boolean {
  const digits = asciiDigits(value).trim();
  return digits.length === 10 ? isNationalCode(digits) : isLegalNationalId(digits);
}
