/** "My connections" (card 38.1), in both languages. */
import { useI18n } from './i18n';

const fa = {
  nav: 'اتصال‌های من',
  title: 'اتصال‌های من',
  intro:
    'بعضی سرورهای MCP سازمان شما با حساب خود هر کاربر کار می‌کنند. حساب خودتان را یک بار وصل کنید؛ از آن به بعد ابزارهای آن سرور با کلید شما و فقط با دادهٔ خودتان کار می‌کنند. توکن‌ها رمزنگاری‌شده نگه داشته و خودکار تمدید می‌شوند.',
  none: 'هیچ سرور MCP با اتصال شخصی در این سازمان نیست.',
  connect: 'وصل کردن',
  reconnect: 'اتصال دوباره',
  revoke: 'قطع اتصال',
  revokeConfirm: 'اتصال به {name} قطع شود؟ توکن‌های شما از خزانه حذف می‌شوند.',
  status: {
    connected: 'وصل',
    expired: 'منقضی؛ دوباره وصل کنید',
    not_connected: 'وصل نشده',
  } as Record<string, string>,
  connectedAt: 'وصل‌شده از',
  refreshedAt: 'آخرین تمدید',
  lastUsed: 'آخرین استفاده',
  finishing: 'در حال تکمیل اتصال…',
  finished: 'اتصال برقرار شد.',
  failed: 'اتصال کامل نشد: {message}',
  requested: 'برای ادامه، این سرور را وصل کنید.',
};

type Text = typeof fa;

const en: Text = {
  nav: 'My connections',
  title: 'My connections',
  intro:
    "Some of your organization's MCP servers work with each user's own account. Connect yours once; from then on that server's tools run with your key and only see your data. Tokens are stored encrypted and renewed automatically.",
  none: 'Your organization has no MCP server with personal connections.',
  connect: 'Connect',
  reconnect: 'Connect again',
  revoke: 'Disconnect',
  revokeConfirm: 'Disconnect {name}? Your tokens are removed from the vault.',
  status: {
    connected: 'Connected',
    expired: 'Expired; connect again',
    not_connected: 'Not connected',
  },
  connectedAt: 'Connected since',
  refreshedAt: 'Last renewed',
  lastUsed: 'Last used',
  finishing: 'Finishing the connection…',
  finished: 'Connected.',
  failed: 'The connection did not complete: {message}',
  requested: 'Connect this server to continue.',
};

export function useConnectionsText(): Text {
  const { lang } = useI18n();
  return lang === 'en' ? en : fa;
}
