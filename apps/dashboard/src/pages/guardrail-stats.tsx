/**
 * Guardrail hit statistics (card 39.4): per policy, what it hit and what it did (blocked,
 * redacted, recorded, or only monitored), the calls an external check made and their recorded
 * cost. The platform organization can also see its baseline policies over every organization.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Section, selectClass } from '../components/s2/common';
import { Loading } from '../components/ui/states';
import { api } from '../lib/api';
import { useFormat } from '../lib/s2-format';

const COLUMNS = [
  'hits',
  'blocked',
  'redacted',
  'flagged',
  'monitored',
  'calls',
  'failures',
  'cached',
] as const;
type Column = (typeof COLUMNS)[number];

export interface GuardrailStatsResponse {
  scope: 'organization' | 'baseline';
  from: string;
  to: string;
  policies: {
    policyId: string;
    name?: string;
    type?: string;
    baseline?: boolean;
    mode?: string;
    deleted?: boolean;
    totals: Record<Column | 'costMicros' | 'skipped', number>;
    costUsd: number;
  }[];
  daily: ({ date: string } & Record<Column, number>)[];
}

export function GuardrailStats({ base, platform }: { base: string; platform: boolean }) {
  const { t } = useTranslation();
  const { n } = useFormat();
  const [days, setDays] = useState(7);
  const [scope, setScope] = useState<'organization' | 'baseline'>('organization');
  const query = useQuery({
    queryKey: ['guardrail-stats', base, days, scope],
    queryFn: () => api<GuardrailStatsResponse>(`${base}/stats?days=${String(days)}&scope=${scope}`),
  });
  const policies = query.data?.policies ?? [];

  return (
    <Section title={t('s2.guardrails.stats.title')}>
      <div className="mb-3 flex flex-wrap gap-3">
        <label htmlFor="guardrail-stats-days" className="flex flex-col gap-1 text-sm">
          <span className="font-medium">{t('s2.guardrails.stats.days')}</span>
          <select
            id="guardrail-stats-days"
            className={selectClass}
            value={days}
            onChange={(event) => {
              setDays(Number(event.target.value));
            }}
          >
            {[1, 7, 30, 90].map((d) => (
              <option key={d} value={d}>
                {t('s2.guardrails.stats.daysOption', { n: n(d) })}
              </option>
            ))}
          </select>
        </label>
        {platform ? (
          <label htmlFor="guardrail-stats-scope" className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('s2.guardrails.stats.scope')}</span>
            <select
              id="guardrail-stats-scope"
              className={selectClass}
              value={scope}
              onChange={(event) => {
                setScope(event.target.value as typeof scope);
              }}
            >
              <option value="organization">{t('s2.guardrails.stats.scopes.organization')}</option>
              <option value="baseline">{t('s2.guardrails.stats.scopes.baseline')}</option>
            </select>
          </label>
        ) : null}
      </div>
      {query.isPending ? (
        <Loading />
      ) : policies.length === 0 ? (
        <p className="text-sm text-muted">{t('s2.guardrails.stats.empty')}</p>
      ) : (
        <div className="overflow-x-auto">
          <table data-testid="guardrail-stats" className="w-full text-sm">
            <thead>
              <tr className="text-start text-xs text-muted">
                <th className="py-1 text-start">{t('s2.guardrails.stats.policy')}</th>
                {COLUMNS.map((c) => (
                  <th key={c} className="px-2 py-1 text-end">
                    {t(`s2.guardrails.stats.${c}`)}
                  </th>
                ))}
                <th className="px-2 py-1 text-end">{t('s2.guardrails.stats.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.policyId} className="border-t border-border">
                  <td className="py-1">
                    {policy.deleted ? (
                      <span className="text-muted">{t('s2.guardrails.stats.deleted')}</span>
                    ) : (
                      policy.name
                    )}
                    {policy.baseline ? (
                      <span className="ms-2 rounded bg-border/50 px-1 text-xs">
                        {t('s2.guardrails.baselineBadge')}
                      </span>
                    ) : null}
                  </td>
                  {COLUMNS.map((c) => (
                    <td key={c} className="px-2 py-1 text-end tabular-nums">
                      {n(policy.totals[c])}
                    </td>
                  ))}
                  <td className="px-2 py-1 text-end tabular-nums" dir="ltr">
                    ${policy.costUsd.toFixed(4)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}
