import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type Breaker, type ProbeResult } from './logic';

export function Badge({
  tone,
  children,
}: {
  tone: 'good' | 'bad' | 'warn' | 'muted';
  children: ReactNode;
}) {
  const color = {
    good: 'bg-good/15 text-good',
    bad: 'bg-danger/15 text-danger',
    warn: 'bg-warn/15 text-warn',
    muted: 'bg-border/50 text-muted',
  }[tone];
  return <span className={`rounded-full px-2 py-0.5 text-xs ${color}`}>{children}</span>;
}
export function BreakerBadge({ breaker }: { breaker: Breaker | null | undefined }) {
  const { t } = useTranslation();
  const state = breaker?.state ?? 'closed';
  return (
    <Badge tone={state === 'closed' ? 'good' : state === 'open' ? 'bad' : 'warn'}>
      {t(`providers.breaker.${state}`)}
    </Badge>
  );
}
export function LabeledSelect({
  label,
  children,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { label: string; children: ReactNode }) {
  const id = props.id ?? props.name;
  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <select
        id={id}
        className="h-10 rounded-lg border border-border bg-surface px-3 outline-none focus:border-brand"
        {...props}
      >
        {children}
      </select>
    </label>
  );
}
export function LabeledArea({
  label,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  const id = props.id ?? props.name;
  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <textarea
        id={id}
        className="min-h-20 rounded-lg border border-border bg-surface px-3 py-2 outline-none focus:border-brand"
        {...props}
      />
    </label>
  );
}
export function ProbeNotice({ result }: { result: ProbeResult }) {
  const { t } = useTranslation();
  return (
    <p role="status" className={`text-sm ${result.ok ? 'text-good' : 'text-danger'}`}>
      {result.ok
        ? t('providers.testOk', {
            latency: result.latencyMs,
            models: result.modelCount ?? 0,
          })
        : t('providers.testFailed', {
            class: result.error?.class ?? 'connection',
            message: result.error?.message ?? '',
          })}
      {result.status !== undefined ? ` (${result.status})` : ''}
    </p>
  );
}
