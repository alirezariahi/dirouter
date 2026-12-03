import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from '../../components/ui/field';
import { LabeledArea } from './fields';
import { passthroughPathsOf, type Provider } from './logic';

export function NetworkFields({ provider }: { provider?: Provider }) {
  const { t } = useTranslation();
  const [showSecrets, setShowSecrets] = useState(false);
  return (
    <fieldset className="flex flex-col gap-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm font-medium">{t('providers.network')}</legend>
      {provider?.proxyUrl ? (
        <p className="text-xs text-muted" dir="ltr">
          {t('providers.currentProxy')}: {provider.proxyUrl}
        </p>
      ) : null}
      <Field
        label={t('providers.proxyUrl')}
        name="proxyUrl"
        type={showSecrets ? 'text' : 'password'}
        defaultValue=""
        placeholder={provider ? t('providers.keepProxy') : 'socks5h://user:password@proxy:1080'}
        dir="ltr"
        autoComplete="off"
      />
      <label className="flex items-center gap-2 text-xs text-muted">
        <input
          type="checkbox"
          checked={showSecrets}
          onChange={(e) => {
            setShowSecrets(e.target.checked);
          }}
        />
        {t('providers.showProxy')}
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t('providers.connectMs')}
          name="connectMs"
          type="number"
          min={1}
          max={120000}
          defaultValue={provider?.timeouts?.connectMs}
          dir="ltr"
        />
        <Field
          label={t('providers.firstByteMs')}
          name="firstByteMs"
          type="number"
          min={1}
          max={900000}
          defaultValue={provider?.timeouts?.firstByteMs}
          dir="ltr"
        />
        <Field
          label={t('providers.idleMs')}
          name="idleMs"
          type="number"
          min={1}
          max={900000}
          defaultValue={provider?.timeouts?.idleMs}
          dir="ltr"
        />
        <Field
          label={t('providers.totalMs')}
          name="totalMs"
          type="number"
          min={1}
          max={3600000}
          defaultValue={provider?.timeouts?.totalMs}
          dir="ltr"
        />
      </div>
      <Field
        label={t('providers.maxConcurrency')}
        name="maxConcurrency"
        type="number"
        min={1}
        max={10000}
        defaultValue={provider?.maxConcurrency ?? ''}
        dir="ltr"
      />
      <LabeledArea
        label={t('upstreamServices.passthrough.paths')}
        name="passthroughPaths"
        defaultValue={passthroughPathsOf(provider).join('\n')}
        placeholder={'POST /batches\n/files/*'}
        dir="ltr"
      />
      <p className="-mt-2 text-xs text-muted">{t('upstreamServices.passthrough.pathsHint')}</p>
    </fieldset>
  );
}
/** The provider's pass-through allow-list (card 30.7), stored in `options.passthroughPaths`. */
