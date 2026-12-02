/**
 * The captcha widget of the configured provider (card 36.4); the same component as the portal's
 * (the two apps share no UI package). Turnstile, hCaptcha and reCAPTCHA
 * share one browser API: a script that defines a global with `render(element, options)`, which
 * calls back with a token the server then verifies. Nothing loads while captcha is off.
 */
import { useEffect, useRef } from 'react';

export type CaptchaConfig =
  { enabled: false } | { enabled: true; provider: string; siteKey: string };

interface WidgetApi {
  render(
    element: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => void;
    },
  ): unknown;
  remove?(id: unknown): void;
  reset?(id: unknown): void;
}

const PROVIDERS: Record<string, { script: string; global: string }> = {
  turnstile: {
    script: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    global: 'turnstile',
  },
  hcaptcha: { script: 'https://js.hcaptcha.com/1/api.js?render=explicit', global: 'hcaptcha' },
  recaptcha: {
    script: 'https://www.google.com/recaptcha/api.js?render=explicit',
    global: 'grecaptcha',
  },
};

const widget = (name: string) => (window as unknown as Record<string, WidgetApi | undefined>)[name];

const loading = new Map<string, Promise<void>>();

function load(src: string): Promise<void> {
  let pending = loading.get(src);
  if (!pending) {
    pending = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => {
        resolve();
      };
      script.onerror = () => {
        loading.delete(src);
        reject(new Error('captcha script failed to load'));
      };
      document.head.append(script);
    });
    loading.set(src, pending);
  }
  return pending;
}

/** The API once its script has run; reCAPTCHA defines `render` a moment after the script loads. */
async function ready(provider: { script: string; global: string }): Promise<WidgetApi> {
  const present = widget(provider.global);
  if (present && typeof present.render === 'function') return present;
  await load(provider.script);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const api = widget(provider.global);
    if (api && typeof api.render === 'function') return api;
    if (Date.now() > deadline) throw new Error('captcha did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Renders the widget and reports its token; `undefined` again when the token expires. A new
 * `resetKey` asks for a fresh answer, since a token can be verified only once.
 */
export function Captcha({
  config,
  onToken,
  resetKey = 0,
}: {
  config: CaptchaConfig | undefined;
  onToken: (token: string | undefined) => void;
  resetKey?: number;
}) {
  const element = useRef<HTMLDivElement>(null);
  const report = useRef(onToken);
  useEffect(() => {
    report.current = onToken;
  });
  const provider = config?.enabled ? PROVIDERS[config.provider] : undefined;
  const siteKey = config?.enabled ? config.siteKey : '';

  useEffect(() => {
    if (!provider || !element.current) return;
    const target = element.current;
    let cancelled = false;
    let api: WidgetApi | undefined;
    let id: unknown;
    report.current(undefined);
    void ready(provider)
      .then((loaded) => {
        if (cancelled) return;
        api = loaded;
        id = loaded.render(target, {
          sitekey: siteKey,
          callback: (token) => {
            report.current(token);
          },
          'expired-callback': () => {
            report.current(undefined);
          },
          'error-callback': () => {
            report.current(undefined);
          },
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (api?.remove && id !== undefined) api.remove(id);
      target.replaceChildren();
    };
  }, [provider, siteKey, resetKey]);

  if (!provider) return null;
  return <div ref={element} data-testid="captcha" className="flex min-h-16 justify-center" />;
}
