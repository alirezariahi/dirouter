import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '../../components/ui/card';
import { api } from '../../lib/api';
import { type SubmitEvent } from '../../lib/form';
import { currentOrg } from '../../lib/session';
import { RequestPolicyFields } from '../../components/request-policy';
import { policyBody, type RequestPolicy } from '../../lib/request-policy';
import { Select } from './fields';
import { targetId, type Alias, type AliasDraft, type Resources, validateAlias } from './logic';

export function AliasEditor({
  initial,
  resources,
  names,
  onCancel,
  onSaved,
}: {
  initial?: Alias;
  resources: Resources;
  names: string[];
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const org = currentOrg();
  const [draft, setDraft] = useState<AliasDraft>(() => ({
    ...(initial ? { id: initial.id } : {}),
    slug: initial?.slug ?? '',
    target: initial ? targetId(initial.target) : '',
  }));
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [policy, setPolicy] = useState<RequestPolicy>(initial?.requestPolicy ?? {});
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const validation = validateAlias(
      draft,
      initial ? names.filter((name) => name !== initial.slug) : names,
    );
    if (validation) {
      setError(validation);
      return;
    }
    const [kind, ...id] = draft.target.split(':');
    setBusy(true);
    setError(undefined);
    try {
      await api(`/orgs/${org?.id ?? ''}/aliases${initial ? `/${initial.id}` : ''}`, {
        method: initial ? 'PATCH' : 'POST',
        body: {
          slug: draft.slug,
          ...(kind === 'model' ? { modelId: id.join(':') } : { comboId: id.join(':') }),
          requestPolicy: policyBody(policy),
        },
      });
      await onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('state.error'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <form
        onSubmit={(event) => void submit(event)}
        className="flex flex-col gap-3"
        data-testid="alias-editor"
      >
        <h2 className="font-medium">{t(initial ? 'models.editAlias' : 'models.newAlias')}</h2>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {t(error, error)}
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('models.slug')}</span>
            <input
              required
              dir="ltr"
              value={draft.slug}
              onChange={(event) => {
                setDraft({ ...draft, slug: event.target.value });
              }}
              className="h-10 rounded border border-border bg-surface px-3"
            />
          </label>
          <Select
            label={t('models.aliasTarget')}
            value={draft.target}
            onChange={(event) => {
              setDraft({ ...draft, target: event.target.value });
            }}
          >
            <option value="">{t('models.chooseTarget')}</option>
            <optgroup label={t('models.models')}>
              {resources.models.map((model) => (
                <option key={model.id} value={`model:${model.id}`}>
                  {model.slug}
                </option>
              ))}
            </optgroup>
            <optgroup label={t('models.combos')}>
              {resources.combos.map((combo) => (
                <option key={combo.id} value={`combo:${combo.id}`}>
                  {combo.slug}
                </option>
              ))}
            </optgroup>
          </Select>
        </div>
        <RequestPolicyFields value={policy} onChange={setPolicy} />
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy}
            className="h-9 rounded bg-brand px-3 text-sm text-brand-fg"
          >
            {t('models.save')}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="h-9 rounded border border-border px-3 text-sm"
          >
            {t('models.cancel')}
          </button>
        </div>
      </form>
    </Card>
  );
}
