/**
 * Texts of sign-in with a mobile number, social accounts and the captcha (card 36.4), and of
 * management keys (card 36.3). Kept apart from the main dictionary; same two languages.
 */
import { useI18n } from './i18n';

const fa = {
  withEmail: 'ایمیل',
  withPhone: 'شمارهٔ موبایل',
  phone: 'شمارهٔ موبایل',
  phoneHint: 'مثلاً ۰۹۱۲۳۴۵۶۷۸۹',
  sendCode: 'ارسال کد',
  code: 'کد تأیید',
  codeSentTo: 'کد تأیید به این شماره پیامک شد:',
  confirmCode: 'تأیید کد',
  resendCode: 'ارسال دوبارهٔ کد',
  resendIn: 'ارسال دوباره تا',
  seconds: 'ثانیهٔ دیگر',
  changeNumber: 'تغییر شماره',
  nameForNewAccount: 'این شماره هنوز حسابی ندارد؛ برای ساخت حساب نامتان را وارد کنید.',
  google: 'Google',
  github: 'GitHub',
  telegram: 'تلگرام',
  or: 'یا',
  secondFactor: 'کد تأیید دومرحله‌ای',
  secondFactorHint:
    'این حساب تأیید دومرحله‌ای دارد. کد برنامهٔ احراز هویت یا یک کد پشتیبان را وارد کنید.',
  captchaNeeded: 'ابتدا تأیید کنید که ربات نیستید.',
  welcomeAfterPhone: 'پس از تأیید شمارهٔ موبایل (هر شماره یک بار)',
  phonePending: 'شمارهٔ موبایل شما هنوز تأیید نشده است.',
  phonePendingHint:
    'اعتبار هدیهٔ شروع پس از تأیید شمارهٔ موبایل اضافه می‌شود؛ هر شماره فقط یک بار.',
  phoneVerified: 'شمارهٔ موبایل تأیید شد.',
  verifyPhone: 'تأیید شماره',
  verifyAccountFirst: 'برای ساخت کلید، اول ایمیل یا شمارهٔ موبایلتان را تأیید کنید.',
  managementKeys: 'کلیدهای مدیریتی',
  managementKeysHint:
    'با کلید مدیریتی، برنامهٔ شما برای کاربرانتان کلید می‌سازد، سقف و بودجه می‌گذارد و موجودی و مصرف را می‌خواند. این کلید نمی‌تواند درخواست مدل بفرستد.',
  managementKeyName: 'نام کلید مدیریتی',
  createManagementKey: 'ساخت کلید مدیریتی',
  managementKeyOnce: 'این کلید مدیریتی فقط همین یک بار نمایش داده می‌شود.',
  noManagementKeys: 'هنوز کلید مدیریتی ندارید.',
  expires: 'انقضا',
  never: 'بدون انقضا',
  lastUsed: 'آخرین استفاده',
  apiDocs: 'نمونهٔ استفاده',
};

const en: typeof fa = {
  withEmail: 'Email',
  withPhone: 'Mobile number',
  phone: 'Mobile number',
  phoneHint: 'For example 09123456789',
  sendCode: 'Send code',
  code: 'Verification code',
  codeSentTo: 'A verification code was sent by SMS to:',
  confirmCode: 'Confirm code',
  resendCode: 'Send the code again',
  resendIn: 'Send again in',
  seconds: 'seconds',
  changeNumber: 'Change number',
  nameForNewAccount: 'This number has no account yet; enter your name to create one.',
  google: 'Google',
  github: 'GitHub',
  telegram: 'Telegram',
  or: 'or',
  secondFactor: 'Two-factor code',
  secondFactorHint:
    'This account has two-factor authentication. Enter the code from your authenticator app, or a backup code.',
  captchaNeeded: 'Confirm that you are not a robot first.',
  welcomeAfterPhone: 'after you verify your mobile number (once per number)',
  phonePending: 'Your mobile number is not verified yet.',
  phonePendingHint:
    'The welcome credit is added once your mobile number is verified; each number gets it once.',
  phoneVerified: 'Your mobile number is verified.',
  verifyPhone: 'Verify number',
  verifyAccountFirst: 'Verify your email address or mobile number before creating keys.',
  managementKeys: 'Management keys',
  managementKeysHint:
    'With a management key your own application creates keys for your users, sets their limits and budgets, and reads the balance and usage. It cannot send model requests.',
  managementKeyName: 'Management key name',
  createManagementKey: 'Create management key',
  managementKeyOnce: 'This management key is shown only this once.',
  noManagementKeys: 'You have no management keys yet.',
  expires: 'Expires',
  never: 'Never',
  lastUsed: 'Last used',
  apiDocs: 'Example',
};

export function useSigninText() {
  return useI18n().lang === 'fa' ? fa : en;
}
