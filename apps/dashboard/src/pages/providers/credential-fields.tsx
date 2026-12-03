import { useTranslation } from 'react-i18next';
import { Field } from '../../components/ui/field';
import { LabeledArea } from './fields';
import { type Credential } from './logic';

export function CredentialFields({ credential }: { credential?: Credential }) {
  const { t } = useTranslation();
  const editing = Boolean(credential);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t('providers.credentialName')}
          name="credentialName"
          required
          defaultValue={credential?.name ?? ''}
        />
        <Field
          label={t('providers.weight')}
          name="weight"
          type="number"
          required
          min={0}
          max={1000}
          defaultValue={credential?.weight ?? 1}
          dir="ltr"
        />
      </div>
      <Field
        label={editing ? t('providers.newSecret') : t('providers.secret')}
        name="secret"
        type="password"
        required={!editing}
        maxLength={8192}
        dir="ltr"
        autoComplete="new-password"
      />
      <p className="text-xs text-muted">{t('providers.secretOnce')}</p>
      <LabeledArea
        label={t('providers.headers')}
        name="headers"
        placeholder={'x-organization: org_123\nx-project: project_123'}
        dir="ltr"
      />
      <Field
        label={t('providers.credentialProxy')}
        name="credentialProxyUrl"
        placeholder="http://proxy:8080"
        defaultValue=""
        dir="ltr"
        autoComplete="off"
      />
    </>
  );
}
