/**
 * Coupons and referrals in the portal (card 35.5): the coupon field of the top-up form, the
 * customer's referral link with what it has earned. The code a visitor arrives with is claimed
 * in `lib/referral.ts`.
 */
import { useMutation, useQuery } from '@tanstack/react-query';

import { api } from '../lib/api';
import { usd } from '../lib/format';
import { useI18n } from '../lib/i18n';
import { orgId } from '../lib/session';
import { Button, Card, CopyBlock, Field, Mono, Notice } from '../lib/ui';

const TEXT = {
  fa: {
    coupon: 'کد تخفیف (اختیاری)',
    check: 'بررسی کد',
    youPay: 'پرداخت شما',
    discount: 'تخفیف',
    referral: 'دعوت از دوستان',
    referralHint: (percent: string, basis: string, min: string) =>
      `این پیوند را به اشتراک بگذارید. پس از آنکه دعوت‌شده دست‌کم ${min} دلار واقعاً شارژ کند، ${percent}٪ از ${
        basis === 'usage' ? 'مصرف پولی' : 'شارژ'
      } او به‌صورت اعتبار غیرقابل برداشت به شما می‌رسد.`,
    earned: 'پاداش دریافتی',
    invited: 'دعوت‌شده‌ها',
    status: { pending: 'در انتظار شارژ', qualified: 'پاداش داده شد', blocked: 'نامعتبر' } as Record<
      string,
      string
    >,
  },
  en: {
    coupon: 'Coupon code (optional)',
    check: 'Check code',
    youPay: 'You pay',
    discount: 'discount',
    referral: 'Invite friends',
    referralHint: (percent: string, basis: string, min: string) =>
      `Share this link. Once the person you invite has really topped up at least $${min}, you receive ${percent}% of their ${
        basis === 'usage' ? 'paid usage' : 'top-ups'
      } as credit that cannot be withdrawn.`,
    earned: 'Rewards earned',
    invited: 'Invited',
    status: {
      pending: 'waiting for a top-up',
      qualified: 'rewarded',
      blocked: 'not valid',
    } as Record<string, string>,
  },
};

interface CouponQuote {
  discountUsd: string;
  payUsd: string;
}

/** The coupon input of the top-up form; the code goes along with the payment. */
export function CouponField({
  amount,
  value,
  onChange,
}: {
  amount: string;
  value: string;
  onChange: (code: string) => void;
}) {
  const { lang } = useI18n();
  const text = TEXT[lang];
  const check = useMutation({
    mutationFn: () =>
      api<CouponQuote>(
        `/orgs/${orgId()}/wallet/coupons/check?${new URLSearchParams({
          code: value.trim(),
          amountUsd: amount,
        }).toString()}`,
      ),
  });
  return (
    <div className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="grow">
          <Field
            label={text.coupon}
            value={value}
            onChange={(e) => {
              check.reset();
              onChange(e.target.value);
            }}
            dir="ltr"
          />
        </div>
        <Button
          variant="quiet"
          disabled={value.trim() === '' || check.isPending}
          onClick={() => {
            check.mutate();
          }}
        >
          {text.check}
        </Button>
      </div>
      {check.data && (
        <Notice tone="success">
          {text.youPay}: <Mono>{usd(check.data.payUsd)}</Mono> (
          <Mono>{usd(check.data.discountUsd)}</Mono> {text.discount})
        </Notice>
      )}
      {check.error && <Notice tone="error">{check.error.message}</Notice>}
    </div>
  );
}

interface Referral {
  enabled: boolean;
  code: string | null;
  link: string | null;
  terms: { basis: string; rewardPercent: string; minTopupUsd: string };
  referrals: { id: string; status: string; rewardedUsd: string }[];
  totalRewardedUsd: string;
}

/** The customer's referral link and what its referrals have earned; hidden while switched off. */
export function ReferralCard() {
  const { lang } = useI18n();
  const text = TEXT[lang];
  const org = orgId();
  const referral = useQuery({
    queryKey: ['referral', org],
    queryFn: () => api<Referral>(`/orgs/${org}/wallet/referral`),
    retry: false,
  });
  const data = referral.data;
  if (!data?.enabled || !data.link) return null;
  return (
    <Card title={text.referral}>
      <p className="mb-3 text-sm text-stone-600">
        {text.referralHint(data.terms.rewardPercent, data.terms.basis, data.terms.minTopupUsd)}
      </p>
      <CopyBlock text={data.link} />
      <p className="mt-3 text-sm" data-testid="referral-earned">
        {text.earned}: <Mono>{usd(data.totalRewardedUsd)}</Mono> · {text.invited}:{' '}
        <Mono>{data.referrals.length}</Mono>
      </p>
      {data.referrals.length > 0 && (
        <ul className="mt-2 divide-y divide-stone-100 text-sm" data-testid="referrals">
          {data.referrals.map((r) => (
            <li key={r.id} className="flex justify-between gap-4 py-2">
              <span>{text.status[r.status] ?? r.status}</span>
              <Mono>{usd(r.rewardedUsd)}</Mono>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
