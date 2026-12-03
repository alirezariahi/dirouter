/**
 * Sign in and sign up: email and password, a mobile number with an SMS code, Google, GitHub, the
 * portal's OIDC provider and Telegram (card 36.4). Only what the server has configured is shown,
 * and the captcha appears in front of the forms a robot could abuse.
 */
import { useQuery } from '@tanstack/react-query';
import { type SyntheticEvent, useEffect, useState } from 'react';

import { api, ApiError } from '../lib/api';
import { Captcha, type CaptchaConfig } from '../lib/captcha';
import { usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { useSigninText } from '../lib/i18n-signin';
import { Link } from '../lib/link';
import { navigate, query } from '../lib/router';
import { type SessionResponse, start } from '../lib/session';
import { TelegramButton, type TelegramUser } from '../lib/telegram';
import { Button, Card, Field, Notice } from '../lib/ui';
import { PhoneFlow } from './phone';

interface PortalConfig {
  signupEnabled: boolean;
  /** False when the server cannot send the verification email (no SMTP). */
  passwordSignup?: boolean;
  oidc: { enabled: boolean; name?: string };
  google?: { enabled: boolean };
  github?: { enabled: boolean };
  telegram?: { enabled: boolean; botName?: string };
  phone?: { enabled: boolean };
  captcha?: CaptchaConfig;
  welcomeCreditUsd: string;
  /** The welcome credit waits for a verified mobile number instead of the email address. */
  welcomeRequiresPhone?: boolean;
}

export function AuthPage({
  mode,
  onSignedIn,
}: {
  mode: 'signin' | 'signup';
  onSignedIn: () => void;
}) {
  const { t } = useI18n();
  const s = useSigninText();
  const config = useQuery({
    queryKey: ['portal-config'],
    queryFn: () => api<PortalConfig>('/portal/config'),
  });
  const [form, setForm] = useState({ name: '', email: '', password: '', organizationName: '' });
  const [method, setMethod] = useState<'email' | 'phone'>();
  const [captchaToken, setCaptchaToken] = useState<string>();
  const [captchaRound, setCaptchaRound] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (field: keyof typeof form) => (e: { target: { value: string } }) => {
    setForm({ ...form, [field]: e.target.value });
  };
  const captcha = config.data?.captcha;
  const needsCaptcha = captcha?.enabled === true;

  const enter = async (session: SessionResponse) => {
    await start(session);
    onSignedIn();
    navigate('/app');
  };

  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (needsCaptcha && !captchaToken) {
      setError(s.captchaNeeded);
      return;
    }
    setBusy(true);
    setError(undefined);
    const answer = needsCaptcha ? { captchaToken } : {};
    try {
      const session =
        mode === 'signup'
          ? await api<SessionResponse>('/portal/signup', {
              method: 'POST',
              body: {
                name: form.name,
                email: form.email,
                password: form.password,
                ...(form.organizationName ? { organizationName: form.organizationName } : {}),
                ...answer,
              },
            })
          : await api<SessionResponse>('/auth/login', {
              method: 'POST',
              body: { email: form.email, password: form.password, ...answer },
            });
      await enter(session);
    } catch (e) {
      setError(e instanceof Error ? e.message : t.error);
      // A captcha answer is verified once; a second try needs a new one.
      if (needsCaptcha) {
        setCaptchaToken(undefined);
        setCaptchaRound((round) => round + 1);
      }
    } finally {
      setBusy(false);
    }
  };

  const oauth = async (provider: 'oidc' | 'google' | 'github') => {
    setError(undefined);
    try {
      const { authorizationUrl } = await api<{ authorizationUrl: string }>('/portal/oauth/start', {
        method: 'POST',
        body: { provider },
      });
      window.location.assign(authorizationUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : t.error);
    }
  };

  const telegram = async (user: TelegramUser) => {
    setError(undefined);
    try {
      await enter(await api<SessionResponse>('/portal/telegram', { method: 'POST', body: user }));
    } catch (e) {
      setError(e instanceof Error ? e.message : t.error);
    }
  };

  const data = config.data;
  const closed = mode === 'signup' && data && !data.signupEnabled;
  const phoneOn = data?.phone?.enabled === true;
  const emailOn = mode === 'signin' || data?.passwordSignup !== false;
  // The mobile number comes first where it is offered: it is the short way in.
  const active = method ?? (phoneOn ? 'phone' : 'email');
  const welcome = data?.welcomeCreditUsd;
  const social = !closed && data;
  const telegramBot = data?.telegram?.enabled ? data.telegram.botName : undefined;
  const anySocial =
    social && (data.oidc.enabled || data.google?.enabled || data.github?.enabled || telegramBot);
  return (
    <div className="mx-auto max-w-sm py-10">
      <Card title={mode === 'signup' ? t.signUp : t.signIn}>
        {closed ? (
          <Notice>{t.signupClosed}</Notice>
        ) : (
          <div className="space-y-3">
            {mode === 'signup' && welcome && Number(welcome) > 0 && (
              <Notice tone="success">
                {t.welcomeCredit}: {usd(welcome)} —{' '}
                {data.welcomeRequiresPhone ? s.welcomeAfterPhone : t.welcomeAfterVerify}
              </Notice>
            )}
            {phoneOn && emailOn && (
              <div className="grid grid-cols-2 gap-2" role="tablist">
                {(['phone', 'email'] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    role="tab"
                    aria-selected={active === kind}
                    className={`rounded-md border px-3 py-1.5 text-sm ${
                      active === kind
                        ? 'border-teal-700 bg-teal-50 font-medium text-teal-900'
                        : 'border-stone-300 text-stone-600 hover:bg-stone-100'
                    }`}
                    onClick={() => {
                      setMethod(kind);
                      setError(undefined);
                    }}
                  >
                    {kind === 'phone' ? s.withPhone : s.withEmail}
                  </button>
                ))}
              </div>
            )}
            {phoneOn && (active === 'phone' || !emailOn) ? (
              <PhoneFlow
                key={mode}
                mode={mode}
                captcha={captcha}
                onDone={(result) => enter({ accessToken: result.accessToken ?? '' })}
              />
            ) : !emailOn ? (
              <Notice>{t.passwordSignupOff}</Notice>
            ) : (
              <form className="space-y-3" onSubmit={(e) => void submit(e)}>
                {mode === 'signup' && (
                  <Field
                    label={t.name}
                    value={form.name}
                    onChange={set('name')}
                    required
                    autoComplete="name"
                  />
                )}
                <Field
                  label={t.email}
                  type="email"
                  value={form.email}
                  onChange={set('email')}
                  required
                  autoComplete="email"
                  dir="ltr"
                />
                <Field
                  label={t.password}
                  type="password"
                  value={form.password}
                  onChange={set('password')}
                  required
                  minLength={mode === 'signup' ? 10 : 1}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  dir="ltr"
                />
                {mode === 'signup' && (
                  <Field
                    label={t.workspace}
                    value={form.organizationName}
                    onChange={set('organizationName')}
                  />
                )}
                <Captcha config={captcha} onToken={setCaptchaToken} resetKey={captchaRound} />
                <Button type="submit" disabled={busy} className="w-full">
                  {mode === 'signup' ? t.createAccount : t.signIn}
                </Button>
              </form>
            )}
            {error && <Notice tone="error">{error}</Notice>}
          </div>
        )}
        {anySocial && (
          <div className="mt-4 space-y-2 border-t border-stone-100 pt-4">
            {data.google?.enabled && (
              <Button variant="quiet" className="w-full" onClick={() => void oauth('google')}>
                {t.continueWith} {s.google}
              </Button>
            )}
            {data.github?.enabled && (
              <Button variant="quiet" className="w-full" onClick={() => void oauth('github')}>
                {t.continueWith} {s.github}
              </Button>
            )}
            {data.oidc.enabled && (
              <Button variant="quiet" className="w-full" onClick={() => void oauth('oidc')}>
                {t.continueWith} {data.oidc.name}
              </Button>
            )}
            {telegramBot && (
              <TelegramButton botName={telegramBot} onAuth={(user) => void telegram(user)} />
            )}
          </div>
        )}
        <p className="mt-4 text-center text-sm">
          <Link
            href={mode === 'signup' ? '/signin' : '/signup'}
            className="text-teal-700 hover:underline"
          >
            {mode === 'signup' ? t.haveAccount : t.noAccount}
          </Link>
        </p>
      </Card>
    </div>
  );
}

/**
 * The sign-in provider sends the browser here with `code` and `state`. An account with a second
 * factor answers `mfa_required`; the same call is then sent again with the code the user types.
 */
export function OAuthCallbackPage({ onSignedIn }: { onSignedIn: () => void }) {
  const { t } = useI18n();
  const s = useSigninText();
  const code = query('code');
  const state = query('state');
  // A provider error comes back without a code; show it at once.
  const [error, setError] = useState<string | undefined>(() =>
    code && state ? undefined : (query('error_description') ?? query('error') ?? t.error),
  );
  const [needsFactor, setNeedsFactor] = useState(false);
  const [factor, setFactor] = useState('');
  const [busy, setBusy] = useState(false);
  const finish = (mfaCode?: string) => {
    if (!code || !state) return;
    // A POST body: the code and the second factor stay out of server logs and proxies.
    api<SessionResponse>('/portal/oauth/callback', {
      method: 'POST',
      body: { code, state, ...(mfaCode ? { mfaCode } : {}) },
    })
      .then(start)
      .then(() => {
        onSignedIn();
        navigate('/app', true);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === 'mfa_required') {
          setNeedsFactor(true);
          setError(undefined);
        } else setError(e instanceof ApiError ? e.message : t.error);
      })
      .finally(() => {
        setBusy(false);
      });
  };
  useEffect(() => {
    finish();
    // Runs once: the code is single use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    setBusy(true);
    finish(factor.trim());
  };
  return (
    <div className="mx-auto max-w-sm py-10">
      {error && <Notice tone="error">{error}</Notice>}
      {needsFactor ? (
        <form className="mt-3 space-y-3" onSubmit={submit}>
          <p className="text-sm text-stone-600">{s.secondFactorHint}</p>
          <Field
            label={s.secondFactor}
            value={factor}
            onChange={(e) => {
              setFactor(e.target.value);
            }}
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            minLength={6}
            maxLength={16}
          />
          <Button type="submit" className="w-full" disabled={busy}>
            {s.confirmCode}
          </Button>
        </form>
      ) : (
        !error && <p className="text-stone-500">{t.loading}</p>
      )}
    </div>
  );
}
