/**
 * Telegram's Login Widget (card 36.4): a script from telegram.org draws the button and, after the
 * user confirms in Telegram, calls a global function with the signed account data. The server
 * checks the signature; nothing here is trusted.
 */
import { useEffect, useRef } from 'react';

export type TelegramUser = Record<string, string | number>;

declare global {
  interface Window {
    __dirouterTelegramAuth?: (user: TelegramUser) => void;
  }
}

export function TelegramButton({
  botName,
  onAuth,
}: {
  botName: string;
  onAuth: (user: TelegramUser) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const handler = useRef(onAuth);
  useEffect(() => {
    handler.current = onAuth;
  });

  useEffect(() => {
    const target = element.current;
    if (!target) return;
    window.__dirouterTelegramAuth = (user) => {
      handler.current(user);
    };
    const script = document.createElement('script');
    script.src = 'https://telegram.org/js/telegram-widget.js?22';
    script.async = true;
    script.dataset.telegramLogin = botName;
    script.dataset.size = 'large';
    script.dataset.userpic = 'false';
    script.dataset.onauth = '__dirouterTelegramAuth(user)';
    target.append(script);
    return () => {
      delete window.__dirouterTelegramAuth;
      target.replaceChildren();
    };
  }, [botName]);

  return <div ref={element} data-testid="telegram-login" className="flex justify-center" />;
}
