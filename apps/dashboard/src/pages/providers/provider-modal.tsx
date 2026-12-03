/** The add-provider wizard (preset → network → first credential) and the edit-provider form. */
import { useMutation } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PluginPicker } from '../../components/plugin-picker';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Field, FormError } from '../../components/ui/field';
import { api } from '../../lib/api';
import { text } from '../../lib/form';
import { type PluginChoice, pluginChoiceReady } from '../../lib/plugins';
import { CredentialFields } from './credential-fields';
import { LabeledSelect } from './fields';
import {
  credentialBody,
  type CredentialBody,
  formErrorMessage,
  linesOf,
  numberText,
  optionalText,
  passthroughPathsOf,
  preset,
  type PresetId,
  PRESETS,
  type Provider,
  PROVIDER_PATH,
  type ProviderBody,
  timeoutBody,
} from './logic';
import { NetworkFields } from './network-fields';

interface ProviderModalProps {
  org: string;
  /** `'new'` opens the add wizard, a provider opens its edit form; nothing is shown otherwise. */
  target: 'new' | Provider | undefined;
  onClose: () => void;
  /** The provider was created or saved. */
  onSaved: () => void;
}

/**
 * Stays mounted while closed so the chosen preset and plugin survive a close: reopening the
 * wizard starts at step 1 with the last preset still selected.
 */
export function ProviderModal({ target, ...props }: ProviderModalProps) {
  const [presetId, setPresetId] = useState<PresetId>('openai');
  const [pluginChoice, setPluginChoice] = useState<PluginChoice>({ acceptTerms: false });
  if (!target) return null;
  return (
    <ProviderDialog
      {...props}
      editing={target === 'new' ? undefined : target}
      presetId={presetId}
      setPresetId={setPresetId}
      pluginChoice={pluginChoice}
      setPluginChoice={setPluginChoice}
    />
  );
}

function ProviderDialog({
  org,
  editing,
  onClose,
  onSaved,
  presetId,
  setPresetId,
  pluginChoice,
  setPluginChoice,
}: Omit<ProviderModalProps, 'target'> & {
  editing: Provider | undefined;
  presetId: PresetId;
  setPresetId: (id: PresetId) => void;
  pluginChoice: PluginChoice;
  setPluginChoice: (choice: PluginChoice) => void;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [wizardProvider, setWizardProvider] = useState<ProviderBody>();
  const [formError, setFormError] = useState<unknown>();
  const saveProvider = useMutation({
    mutationFn: ({ id, body }: { id?: string; body: ProviderBody }) =>
      api<Provider>(PROVIDER_PATH(org, id), { method: id ? 'PATCH' : 'POST', body }),
    onSuccess: onSaved,
    onError: setFormError,
  });

  function submitProvider(event: SyntheticEvent<HTMLFormElement>, id?: string) {
    event.preventDefault();
    setFormError(undefined);
    const form = new FormData(event.currentTarget);
    const selected = preset(presetId);
    const baseUrl = text(form, 'baseUrl').trim();
    const proxyUrl = optionalText(text(form, 'proxyUrl'));
    const body: ProviderBody = {
      name: text(form, 'name').trim(),
      ...(!id ? { type: selected.type } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      enabled: id && editing ? editing.enabled : true,
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(timeoutBody(form) ? { timeouts: timeoutBody(form) } : {}),
      ...(numberText(text(form, 'maxConcurrency'))
        ? { maxConcurrency: numberText(text(form, 'maxConcurrency')) }
        : {}),
    };
    if (!id && selected.type === 'openai-compatible' && selected.id !== 'custom')
      body.options = { preset: selected.id };
    // Pass-through paths live in `options`, which a save replaces as a whole (card 30.7): only a
    // changed list is sent, merged into the provider's other options.
    const paths = linesOf(text(form, 'passthroughPaths'));
    if (id && editing && paths.join('\n') !== passthroughPathsOf(editing).join('\n')) {
      const { passthroughPaths: _old, ...rest } = editing.options;
      body.options = { ...rest, ...(paths.length > 0 ? { passthroughPaths: paths } : {}) };
    }
    saveProvider.mutate({ ...(id ? { id } : {}), body });
  }

  const activePreset = preset(presetId);
  const message = formErrorMessage(formError, t);

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/50 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={editing ? t('providers.editProvider') : t('providers.add')}
    >
      <Card className="mx-auto my-8 w-full max-w-2xl">
        <div className="mb-4 flex items-center gap-3">
          <div>
            <h2 className="text-xl font-semibold">
              {editing ? t('providers.editProvider') : t('providers.add')}
            </h2>
            {!editing ? (
              <p className="text-xs text-muted">{t('providers.step', { step })}</p>
            ) : null}
          </div>
          <Button
            variant="ghost"
            className="ms-auto"
            aria-label={t('providers.close')}
            onClick={onClose}
          >
            ×
          </Button>
        </div>
        <FormError message={message} />
        {editing ? (
          <form
            className="mt-3 flex flex-col gap-3"
            onSubmit={(e) => {
              submitProvider(e, editing.id);
            }}
          >
            <Field
              label={t('providers.name')}
              name="name"
              required
              maxLength={100}
              defaultValue={editing.name}
            />
            <Field
              label={t('providers.baseUrl')}
              name="baseUrl"
              type="url"
              required
              dir="ltr"
              defaultValue={editing.baseUrl}
            />
            <NetworkFields provider={editing} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                {t('providers.cancel')}
              </Button>
              <Button type="submit" disabled={saveProvider.isPending}>
                {t('providers.save')}
              </Button>
            </div>
          </form>
        ) : (
          <>
            {step === 1 ? (
              <div className="mt-3 flex flex-col gap-3">
                <LabeledSelect
                  label={t('providers.preset')}
                  value={presetId}
                  onChange={(e) => {
                    setPresetId(e.target.value as PresetId);
                  }}
                >
                  {PRESETS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {t(`providers.presets.${item.id}`)}
                    </option>
                  ))}
                </LabeledSelect>
                <p className="rounded-lg bg-border/30 p-3 text-sm text-muted">
                  {t(`providers.presetHelp.${activePreset.type}`)}
                </p>
                {activePreset.type === 'plugin' ? (
                  <PluginPicker org={org} choice={pluginChoice} onChange={setPluginChoice} />
                ) : null}
                <div className="flex justify-end">
                  <Button
                    disabled={activePreset.type === 'plugin' && !pluginChoiceReady(pluginChoice)}
                    onClick={() => {
                      setStep(2);
                    }}
                  >
                    {t('providers.next')}
                  </Button>
                </div>
              </div>
            ) : null}
            {step === 2 ? (
              <form
                className="mt-3 flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  const baseUrl = text(form, 'baseUrl').trim();
                  const paths = linesOf(text(form, 'passthroughPaths'));
                  const options: Record<string, unknown> = {
                    ...(activePreset.type === 'openai-compatible' && activePreset.id !== 'custom'
                      ? { preset: activePreset.id }
                      : {}),
                    ...(activePreset.type === 'plugin' && pluginChoice.plugin
                      ? { plugin: pluginChoice.plugin.name }
                      : {}),
                    ...(paths.length > 0 ? { passthroughPaths: paths } : {}),
                  };
                  setWizardProvider({
                    name: text(form, 'name').trim(),
                    type: activePreset.type,
                    ...(baseUrl ? { baseUrl } : {}),
                    enabled: true,
                    ...(optionalText(text(form, 'proxyUrl'))
                      ? { proxyUrl: optionalText(text(form, 'proxyUrl')) }
                      : {}),
                    ...(timeoutBody(form) ? { timeouts: timeoutBody(form) } : {}),
                    ...(numberText(text(form, 'maxConcurrency'))
                      ? { maxConcurrency: numberText(text(form, 'maxConcurrency')) }
                      : {}),
                    ...(Object.keys(options).length > 0 ? { options } : {}),
                    ...(activePreset.type === 'plugin' && pluginChoice.plugin?.termsWarning
                      ? { acceptTerms: true }
                      : {}),
                  });
                  setStep(3);
                }}
              >
                <Field
                  label={t('providers.name')}
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={wizardProvider?.name ?? t(`providers.presets.${activePreset.id}`)}
                />
                <Field
                  label={t('providers.baseUrl')}
                  name="baseUrl"
                  type="url"
                  required
                  dir="ltr"
                  defaultValue={
                    wizardProvider?.baseUrl ??
                    (activePreset.type === 'plugin'
                      ? (pluginChoice.plugin?.defaultBaseUrl ?? '')
                      : activePreset.baseUrl)
                  }
                />
                <NetworkFields />
                <div className="flex justify-between">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setStep(1);
                    }}
                  >
                    {t('providers.back')}
                  </Button>
                  <Button type="submit">{t('providers.next')}</Button>
                </div>
              </form>
            ) : null}
            {step === 3 ? (
              <form
                className="mt-3 flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  setFormError(undefined);
                  try {
                    const credential = credentialBody(
                      new FormData(e.currentTarget),
                      true,
                    ) as CredentialBody & { secret: string };
                    if (wizardProvider)
                      saveProvider.mutate({
                        body: {
                          ...wizardProvider,
                          credentials: [credential],
                        },
                      });
                  } catch (error) {
                    setFormError(error);
                  }
                }}
              >
                <p className="text-sm text-muted">{t('providers.firstCredential')}</p>
                <CredentialFields />
                <div className="flex justify-between">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setStep(2);
                    }}
                  >
                    {t('providers.back')}
                  </Button>
                  <Button type="submit" disabled={saveProvider.isPending}>
                    {t('providers.create')}
                  </Button>
                </div>
              </form>
            ) : null}
          </>
        )}
      </Card>
    </div>
  );
}
