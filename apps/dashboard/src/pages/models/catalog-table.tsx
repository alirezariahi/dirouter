import { useTranslation } from 'react-i18next';
import { Card } from '../../components/ui/card';
import { Empty } from '../../components/ui/states';
import { formatNumber } from '../../lib/date';
import { Actions } from './fields';
import { CAPABILITIES, type Capability, type Model } from './logic';

export function CatalogTable({
  models,
  onEdit,
  onDelete,
}: {
  models: Model[];
  onEdit: (model: Model) => void;
  onDelete: (model: Model) => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language === 'fa' ? 'fa' : 'en';
  if (models.length === 0) return <Empty title={t('models.empty')} />;
  return (
    <Card className="overflow-x-auto p-0">
      <table className="w-full text-sm" data-testid="model-catalog-table">
        <thead className="text-xs text-muted">
          <tr className="border-b border-border">
            {['name', 'upstream', 'context', 'pricing', 'capabilities', 'status', 'actions'].map(
              (key) => (
                <th
                  key={key}
                  scope="col"
                  className="whitespace-nowrap px-3 py-2 text-start font-medium"
                >
                  {t(`models.column.${key}`)}
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {models.map((model) => {
            const capabilities = CAPABILITIES.filter(
              (key) =>
                model.capabilities &&
                typeof model.capabilities === 'object' &&
                (model.capabilities as Partial<Record<Capability, boolean>>)[key] === true,
            );
            return (
              <tr key={model.id} className="border-b border-border/60 align-top">
                <td className="px-3 py-2">
                  <div className="font-medium">{model.displayName || model.slug}</div>
                  <code className="text-xs text-muted" dir="ltr">
                    {model.slug}
                  </code>
                </td>
                <td className="px-3 py-2" dir="ltr">
                  {model.upstreamModel}
                </td>
                <td className="whitespace-nowrap px-3 py-2">
                  {model.contextWindow ? formatNumber(model.contextWindow, lang) : '—'}
                  <span className="block text-xs text-muted">
                    {t('models.maxOutput')}:{' '}
                    {model.maxOutputTokens ? formatNumber(model.maxOutputTokens, lang) : '—'}
                  </span>
                </td>
                <td className="whitespace-nowrap px-3 py-2" dir="ltr">
                  ${model.pricing.inputPerMTok} / ${model.pricing.outputPerMTok}
                  <span className="block text-xs text-muted">{t('models.perMTok')}</span>
                </td>
                <td className="px-3 py-2">
                  <div className="flex max-w-52 flex-wrap gap-1">
                    {capabilities.length === 0
                      ? '—'
                      : capabilities.map((key) => (
                          <span key={key} className="rounded bg-surface-2 px-1.5 py-0.5 text-xs">
                            {t(`models.capability.${key}`)}
                          </span>
                        ))}
                  </div>
                </td>
                <td className="px-3 py-2 text-xs">
                  {t(model.enabled ? 'models.enabled' : 'models.disabled')}
                </td>
                <td className="px-3 py-2">
                  <Actions
                    onEdit={() => {
                      onEdit(model);
                    }}
                    onDelete={() => {
                      onDelete(model);
                    }}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}
