/**
 * Credit packages and credit with an expiry date (card 35.2), shown on the billing page: what the
 * customer still holds, until when and for which models, and the packages on sale.
 */
import { useMutation, useQuery } from '@tanstack/react-query';

import { api } from '../lib/api';
import { date, usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, Mono, Notice } from '../lib/ui';

interface Grant {
  id: string;
  source: string;
  amountUsd: string;
  remainingUsd: string;
  allowedModelSlugs: string[];
  expiresAt: string | null;
  expired: boolean;
}
interface Package {
  id: string;
  name: string;
  priceUsd: string;
  bonusPercent: string;
  creditUsd: string;
  validityDays: number;
  allowedModelSlugs: string[];
}

const TEXT = {
  fa: {
    grants: 'اعتبارهای زمان‌دار',
    grantsHint: 'این اعتبارها پیش از موجودی اصلی خرج می‌شوند؛ اول آنکه زودتر منقضی می‌شود.',
    left: 'باقی‌مانده',
    of: 'از',
    until: 'تا',
    never: 'بدون انقضا',
    expired: 'منقضی شده',
    allModels: 'همهٔ مدل‌ها',
    onlyFor: 'فقط برای',
    packages: 'بسته‌های اعتباری',
    receive: 'اعتبار دریافتی',
    bonus: 'بونوس',
    days: 'روز اعتبار',
    buy: 'خرید با',
    source: {
      package: 'بسته',
      gift: 'کد هدیه',
      manual: 'هدیه',
      welcome: 'اعتبار شروع',
      referral: 'پاداش دعوت',
      coupon: 'کوپن',
    } as Record<string, string>,
  },
  en: {
    grants: 'Credit with an expiry date',
    grantsHint: 'Spent before your plain balance, the one that expires first going first.',
    left: 'left',
    of: 'of',
    until: 'until',
    never: 'never expires',
    expired: 'expired',
    allModels: 'all models',
    onlyFor: 'only for',
    packages: 'Credit packages',
    receive: 'credit you receive',
    bonus: 'bonus',
    days: 'days valid',
    buy: 'Buy with',
    source: {
      package: 'Package',
      gift: 'Gift code',
      manual: 'Gift',
      welcome: 'Welcome credit',
      referral: 'Referral reward',
      coupon: 'Coupon',
    } as Record<string, string>,
  },
};

const trim = (value: string) => value.replace(/\.?0+$/, '');

export function CreditsCards({ providers }: { providers: readonly string[] }) {
  const { lang } = useI18n();
  const text = TEXT[lang];
  const org = orgId();
  const grants = useQuery({
    queryKey: ['grants', org],
    queryFn: () => api<Grant[]>(`/orgs/${org}/wallet/grants`),
  });
  const packages = useQuery({
    queryKey: ['packages', org],
    queryFn: () => api<Package[]>(`/orgs/${org}/wallet/packages`),
  });
  const buy = useMutation({
    mutationFn: (input: { provider: string; packageId: string }) =>
      api<{ redirectUrl: string }>(`/orgs/${org}/wallet/payments`, {
        method: 'POST',
        body: { ...input, returnUrl: `${window.location.origin}/app/billing` },
      }),
    onSuccess: (r) => {
      window.location.assign(r.redirectUrl);
    },
  });
  const models = (slugs: string[]) =>
    slugs.length === 0 ? text.allModels : `${text.onlyFor} ${slugs.join(', ')}`;

  const held = grants.data ?? [];
  const onSale = packages.data ?? [];
  if (held.length === 0 && onSale.length === 0) return null;
  return (
    <>
      {held.length > 0 && (
        <Card title={text.grants}>
          <p className="mb-3 text-sm text-stone-600">{text.grantsHint}</p>
          <ul className="divide-y divide-stone-100 text-sm" data-testid="grants">
            {held.map((g) => (
              <li key={g.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
                <span>
                  {text.source[g.source] ?? g.source} ·{' '}
                  <bdi dir="ltr">{models(g.allowedModelSlugs)}</bdi>
                </span>
                <span className={g.expired ? 'text-stone-400' : ''}>
                  <Mono>{usd(g.remainingUsd)}</Mono> {text.left} {text.of}{' '}
                  <Mono>{usd(g.amountUsd)}</Mono> ·{' '}
                  {g.expired
                    ? text.expired
                    : g.expiresAt
                      ? `${text.until} ${date(g.expiresAt, lang)}`
                      : text.never}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {onSale.length > 0 && (
        <Card title={text.packages}>
          <ul className="grid gap-3 sm:grid-cols-3" data-testid="packages">
            {onSale.map((p) => (
              <li key={p.id} className="rounded-md border border-stone-200 p-4">
                <p className="font-medium">{p.name}</p>
                <p className="text-sm text-stone-600">
                  <Mono>{usd(p.priceUsd)}</Mono> → <Mono>{usd(p.creditUsd)}</Mono> {text.receive}
                </p>
                <p className="text-sm text-stone-600">
                  {Number(p.bonusPercent) > 0 && (
                    <>
                      <Mono>{trim(p.bonusPercent)}%</Mono> {text.bonus} ·{' '}
                    </>
                  )}
                  <Mono>{p.validityDays}</Mono> {text.days}
                </p>
                <p className="text-sm text-stone-600">
                  <bdi dir="ltr">{models(p.allowedModelSlugs)}</bdi>
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {providers.map((provider) => (
                    <Button
                      key={provider}
                      disabled={buy.isPending}
                      onClick={() => {
                        buy.mutate({ provider, packageId: p.id });
                      }}
                    >
                      {text.buy} {provider === 'zarinpal' ? 'زرین‌پال' : 'Stripe'}
                    </Button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          {buy.error && <Notice tone="error">{buy.error.message}</Notice>}
        </Card>
      )}
    </>
  );
}
