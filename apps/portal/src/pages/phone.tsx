/**
 * Mobile number with an SMS code (card 36.4): the two-step form used to sign in, to sign up and to
 * verify a number on an existing account, and the notice that asks a signed-in user for a number
 * while the welcome credit waits for it.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type SyntheticEvent, useEffect, useState } from 'react';

import { api, ApiError } from '../lib/api';
import { Captcha, type CaptchaConfig } from '../lib/captcha';
import { useI18n } from '../lib/i18n';
import { useSigninText } from '../lib/i18n-signin';
import { me, restore } from '../lib/session';
import { Button, Field, Mono, Notice } from '../lib/ui';

interface Challenge {
  challengeId: string;
  phone: string;
  resendAfterSeconds: number;
}

/** Seconds until `at`; the clock behind it ticks once a second while the form is on the page. */
function useCountdown(at: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

/** What a finished flow hands back: a session when it signed in, nothing of use when it linked. */
export interface PhoneResult {
  accessToken?: string;
}

export function PhoneFlow({
  mode,
  captcha,
  onDone,
}: {
  /** `link` verifies a number on the signed-in account; the others open a session. */
  mode: 'signin' | 'signup' | 'link';
  captcha?: CaptchaConfig | undefined;
  onDone: (result: PhoneResult) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const s = useSigninText();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<Challenge>();
  const [resendAt, setResendAt] = useState<number>();
  const [askName, setAskName] = useState(mode === 'signup');
  const [captchaToken, setCaptchaToken] = useState<string>();
  const [captchaRound, setCaptchaRound] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const wait = useCountdown(resendAt);
  const base = mode === 'link' ? '/portal/phone/link' : '/portal/phone';
  // Every code that is sent needs the captcha, also the one for a signed-in account.
  const needsCaptcha = captcha?.enabled === true;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : t.error);
    } finally {
      setBusy(false);
    }
  };

  const send = () =>
    run(async () => {
      if (needsCaptcha && !captchaToken) throw new Error(s.captchaNeeded);
      try {
        const sent = await api<Challenge>(`${base}/start`, {
          method: 'POST',
          body: { phone, ...(needsCaptcha ? { captchaToken } : {}) },
        });
        setChallenge(sent);
        setCode('');
        setResendAt(Date.now() + sent.resendAfterSeconds * 1000);
      } finally {
        // A captcha answer is verified once; the next send needs a new one.
        setCaptchaToken(undefined);
        setCaptchaRound((round) => round + 1);
      }
    });

  const confirm = () =>
    run(async () => {
      if (!challenge) return;
      try {
        const result = await api<PhoneResult>(`${base}/verify`, {
          method: 'POST',
          body: {
            challengeId: challenge.challengeId,
            code,
            ...(mode !== 'link' && askName && name ? { name } : {}),
          },
        });
        await onDone(result);
      } catch (e) {
        // The number has no account yet: ask for the name and send the same code again.
        if (e instanceof ApiError && e.status === 422 && mode === 'signin' && !askName) {
          setAskName(true);
          throw new Error(s.nameForNewAccount, { cause: e });
        }
        throw e;
      }
    });

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    void (challenge ? confirm() : send());
  };

  return (
    <form className="space-y-3" onSubmit={submit}>
      {!challenge ? (
        <>
          {mode === 'signup' && (
            <Field
              label={t.name}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
              required
              autoComplete="name"
            />
          )}
          <Field
            label={s.phone}
            type="tel"
            inputMode="tel"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
            }}
            placeholder={s.phoneHint}
            required
            minLength={8}
            maxLength={32}
            autoComplete="tel"
            dir="ltr"
          />
          {needsCaptcha && (
            <Captcha config={captcha} onToken={setCaptchaToken} resetKey={captchaRound} />
          )}
        </>
      ) : (
        <>
          <p className="text-sm text-stone-600">
            {s.codeSentTo} <Mono>{challenge.phone}</Mono>
          </p>
          {mode !== 'link' && askName && (
            <Field
              label={t.name}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
              required
              autoComplete="name"
            />
          )}
          <Field
            label={s.code}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
            }}
            required
            minLength={4}
            maxLength={12}
            inputMode="numeric"
            autoComplete="one-time-code"
            dir="ltr"
          />
        </>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <Button type="submit" disabled={busy} className="w-full">
        {challenge ? s.confirmCode : s.sendCode}
      </Button>
      {challenge && (
        <div className="flex items-center justify-between gap-3 text-sm">
          <button
            type="button"
            className="text-teal-700 hover:underline disabled:text-stone-400 disabled:no-underline"
            disabled={busy || wait > 0}
            onClick={() => {
              // A new code needs a new captcha answer, which the first step asks for.
              if (needsCaptcha) setChallenge(undefined);
              else void send();
            }}
          >
            {wait > 0 ? `${s.resendIn} ${String(wait)} ${s.seconds}` : s.resendCode}
          </button>
          <button
            type="button"
            className="text-stone-500 hover:text-stone-900"
            onClick={() => {
              setChallenge(undefined);
              setError(undefined);
            }}
          >
            {s.changeNumber}
          </button>
        </div>
      )}
    </form>
  );
}

/**
 * Shown on the signed-in pages while the welcome credit waits for a verified mobile number.
 * Nothing is shown when SMS codes are off or the number is already verified.
 */
export function PhoneNotice({ onVerified }: { onVerified: () => void }) {
  const s = useSigninText();
  const config = useQuery({
    queryKey: ['portal-config'],
    queryFn: () => api<{ phone?: { enabled: boolean }; captcha?: CaptchaConfig }>('/portal/config'),
  });
  const client = useQueryClient();
  const [done, setDone] = useState(false);
  if (done) return <Notice tone="success">{s.phoneVerified}</Notice>;
  if (!config.data?.phone?.enabled || me()?.phoneVerified !== false) return null;
  return (
    <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="font-medium">{s.phonePending}</p>
      <p className="mb-3 mt-1">{s.phonePendingHint}</p>
      <div className="max-w-sm">
        <PhoneFlow
          mode="link"
          captcha={config.data.captcha}
          onDone={async () => {
            await restore();
            // The welcome credit may just have been added.
            void client.invalidateQueries();
            setDone(true);
            onVerified();
          }}
        />
      </div>
    </div>
  );
}
