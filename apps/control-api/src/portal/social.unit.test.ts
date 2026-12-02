import { createHash, createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  githubAuthorizationUrl,
  TELEGRAM_MAX_AGE_SECONDS,
  type TelegramLogin,
  verifyTelegramLogin,
} from './social.js';

const BOT_TOKEN = '123456:telegram-bot-token';

/** Signs the fields the way Telegram's Login Widget does. */
export function signTelegram(fields: Record<string, string>, botToken = BOT_TOKEN): TelegramLogin {
  const check = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key] ?? ''}`)
    .join('\n');
  const secret = createHash('sha256').update(botToken).digest();
  return { ...fields, hash: createHmac('sha256', secret).update(check).digest('hex') };
}

describe('verifyTelegramLogin', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const fields = {
    id: '777',
    first_name: 'Sara',
    last_name: 'Ahmadi',
    username: 'sara',
    auth_date: String(now / 1000 - 30),
  };

  it('accepts data signed with the bot token', () => {
    expect(verifyTelegramLogin(signTelegram(fields), BOT_TOKEN, now)).toEqual({
      subject: '777',
      name: 'Sara Ahmadi',
    });
  });

  it('refuses a changed field, a foreign bot and a malformed signature', () => {
    const signed = signTelegram(fields);
    expect(() => verifyTelegramLogin({ ...signed, id: '778' }, BOT_TOKEN, now)).toThrow(
      /not signed/,
    );
    expect(() => verifyTelegramLogin(signTelegram(fields, 'other-bot'), BOT_TOKEN, now)).toThrow(
      /not signed/,
    );
    for (const hash of ['', 'zz', signed.hash.slice(2), `${signed.hash}00`])
      expect(() => verifyTelegramLogin({ ...signed, hash }, BOT_TOKEN, now)).toThrow(/not signed/);
  });

  it('refuses data that is too old or from the future', () => {
    const old = signTelegram({
      ...fields,
      auth_date: String(now / 1000 - TELEGRAM_MAX_AGE_SECONDS - 1),
    });
    expect(() => verifyTelegramLogin(old, BOT_TOKEN, now)).toThrow(/expired/);
    const future = signTelegram({ ...fields, auth_date: String(now / 1000 + 3600) });
    expect(() => verifyTelegramLogin(future, BOT_TOKEN, now)).toThrow(/expired/);
  });

  it('falls back to the username for the name', () => {
    const signed = signTelegram({ id: '9', username: 'nobody', auth_date: String(now / 1000) });
    expect(verifyTelegramLogin(signed, BOT_TOKEN, now).name).toBe('nobody');
  });
});

describe('githubAuthorizationUrl', () => {
  it('carries state and an S256 PKCE challenge', () => {
    const url = new URL(
      githubAuthorizationUrl(
        { clientId: 'gh-client', url: 'https://github.com/' },
        { redirectUri: 'https://portal.example.test/oauth/callback', state: 's1', challenge: 'c1' },
      ),
    );
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'gh-client',
      redirect_uri: 'https://portal.example.test/oauth/callback',
      scope: 'read:user user:email',
      state: 's1',
      code_challenge: 'c1',
      code_challenge_method: 'S256',
    });
  });
});
