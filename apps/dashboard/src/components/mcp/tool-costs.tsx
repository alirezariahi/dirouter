/** What priced MCP tools cost over the last 30 days (card 38.6), on Analytics and the tools page. */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { api } from '../../lib/api';
import { useFormat } from '../../lib/s2-format';
import { currentOrg } from '../../lib/session';
import { Section } from '../s2/common';
import { Loading } from '../ui/states';

interface ToolCosts {
  totalUsd: string;
  tools: { tool: string; calls: number; errors: number; costUsd: string }[];
}

export function ToolCostsSection() {
  const { t } = useTranslation();
  const { n, usd } = useFormat();
  const org = currentOrg();
  const costs = useQuery({
    queryKey: ['mcp-tool-costs', org?.id],
    queryFn: () => api<ToolCosts>(`/orgs/${org?.id ?? ''}/mcp/tool-costs?days=30`),
    enabled: Boolean(org),
  });
  const data = costs.data;
  return (
    <Section
      title={t('mcpControls.costs.title')}
      help={t('mcpControls.costs.help')}
      action={
        data && data.tools.length > 0 ? (
          <span className="text-sm text-fg-2" data-testid="tool-costs-total">
            {t('mcpControls.costs.total', { total: usd(data.totalUsd) })}
          </span>
        ) : undefined
      }
    >
      {costs.isPending ? (
        <Loading />
      ) : !data || data.tools.length === 0 ? (
        <p className="text-sm text-muted">{t('mcpControls.costs.empty')}</p>
      ) : (
        <table className="w-full text-sm" data-testid="tool-costs">
          <thead className="text-start text-xs text-muted">
            <tr>
              <th className="py-1 text-start font-normal">{t('mcpControls.costs.tool')}</th>
              <th className="py-1 text-end font-normal">{t('mcpControls.costs.calls')}</th>
              <th className="py-1 text-end font-normal">{t('mcpControls.costs.errors')}</th>
              <th className="py-1 text-end font-normal">{t('mcpControls.costs.cost')}</th>
            </tr>
          </thead>
          <tbody>
            {data.tools.map((row) => (
              <tr key={row.tool} className="border-t border-border">
                <td className="py-1.5">
                  <code dir="ltr">{row.tool}</code>
                </td>
                <td className="num py-1.5 text-end">{n(row.calls)}</td>
                <td className="num py-1.5 text-end">{n(row.errors)}</td>
                <td className="num py-1.5 text-end">{usd(row.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Section>
  );
}
