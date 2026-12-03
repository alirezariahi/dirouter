/** Per-user MCP connections on the MCP page (card 38.1), in both languages. */
import type { Widen } from './s2/types';

export const mcpConnectionsFa = {
  mine: 'اتصال‌های من',
  mineHelp:
    'سرورهایی که با حساب خود هر کاربر کار می‌کنند. حساب خودتان را وصل کنید تا ابزارهای آن‌ها با کلیدهای شما فقط دادهٔ شما را ببینند. توکن‌ها رمزنگاری‌شده نگه داشته و خودکار تمدید می‌شوند.',
  none: 'هیچ سروری با اتصال شخصی تنظیم نشده است.',
  status: {
    connected: 'وصل',
    expired: 'منقضی؛ دوباره وصل کنید',
    not_connected: 'وصل نشده',
  },
  connect: 'وصل کردن',
  reconnect: 'اتصال دوباره',
  disconnect: 'قطع اتصال',
  finishing: 'در حال تکمیل اتصال…',
  finished: 'اتصال برقرار شد.',
  requested: 'برای ادامه، این سرور را وصل کنید.',
  perUser: 'OAuth برای هر کاربر',
  perUserHelp:
    'هر کاربر با حساب خودش به سرور وصل می‌شود (grant از نوع authorization code). client ثبت‌شدهٔ سازمان نزد authorization server را وارد کنید؛ redirect URI آن باید صفحهٔ اتصال‌های من در داشبورد و پورتال باشد.',
  server: 'سرور MCP برای اتصال شخصی',
  clientId: 'Client ID',
  clientSecret: 'Client secret (اختیاری)',
  scope: 'Scope (اختیاری)',
  enable: 'فعال کردن اتصال شخصی',
  users: 'اتصال کاربران',
  noUsers: 'هنوز کاربری وصل نشده است.',
  revokeUser: 'ابطال',
  connectedAt: 'وصل‌شده از {{date}}',
};

export const mcpConnectionsEn: Widen<typeof mcpConnectionsFa> = {
  mine: 'My connections',
  mineHelp:
    "Servers that work with each user's own account. Connect yours so their tools, used with your keys, only see your data. Tokens are stored encrypted and renewed automatically.",
  none: 'No server is set up for personal connections.',
  status: {
    connected: 'Connected',
    expired: 'Expired; connect again',
    not_connected: 'Not connected',
  },
  connect: 'Connect',
  reconnect: 'Connect again',
  disconnect: 'Disconnect',
  finishing: 'Finishing the connection…',
  finished: 'Connected.',
  requested: 'Connect this server to continue.',
  perUser: 'Per-user OAuth',
  perUserHelp:
    "Every user connects with their own account (authorization code grant). Enter the organization's client registered at the authorization server; its redirect URIs must be the My connections pages of the dashboard and the portal.",
  server: 'Server for personal connections',
  clientId: 'Client ID',
  clientSecret: 'Client secret (optional)',
  scope: 'Scope (optional)',
  enable: 'Turn on personal connections',
  users: 'User connections',
  noUsers: 'No user has connected yet.',
  revokeUser: 'Revoke',
  connectedAt: 'Connected since {{date}}',
};
