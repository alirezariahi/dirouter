/**
 * Form fields of the sprint 7 guardrail types: external services (card 39.1), the custom webhook
 * (39.2), and the LLM judge and topic restriction (39.5). The secret of a service or webhook is
 * write-only: it is sent when typed and never shown again.
 */
import { useTranslation } from 'react-i18next';

import { selectClass, textareaClass } from '../components/s2/common';
import { Field } from '../components/ui/field';
import {
  EXTERNAL_FIELDS,
  EXTERNAL_PROVIDERS as PROVIDERS,
  type GuardrailDraft,
  SERVICE_TYPES,
} from '../lib/s2-helpers';

export interface ServiceDraft extends GuardrailDraft {
  secret: string;
}

export function ServiceFields<D extends ServiceDraft>({
  draft,
  set,
}: {
  draft: D;
  set: <K extends keyof D>(key: K, value: D[K]) => void;
}) {
  const { t } = useTranslation();
  if (!SERVICE_TYPES.has(draft.type)) return null;
  const text = (key: keyof ServiceDraft & keyof D, label: string, extra = {}) => (
    <Field
      key={key}
      name={`guardrail-${key}`}
      label={label}
      dir="ltr"
      value={draft[key] ?? ''}
      onChange={(event) => {
        set(key, event.target.value as D[typeof key]);
      }}
      {...extra}
    />
  );
  const provider = draft.provider ?? 'lakera';
  return (
    <div className="grid gap-3 sm:grid-cols-2" data-testid="guardrail-service-fields">
      {draft.type === 'external' ? (
        <>
          <label htmlFor="guardrail-provider" className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('s2.guardrails.provider')}</span>
            <select
              id="guardrail-provider"
              className={selectClass}
              value={provider}
              onChange={(event) => {
                set('provider', event.target.value as D['provider']);
              }}
            >
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {t(`s2.guardrails.providers.${p}`)}
                </option>
              ))}
            </select>
          </label>
          {(EXTERNAL_FIELDS[provider] ?? []).map((field) =>
            text(field as keyof ServiceDraft & keyof D, t(`s2.guardrails.fields.${field}`)),
          )}
          <label htmlFor="guardrail-secret" className="flex flex-col gap-1 text-sm sm:col-span-2">
            <span className="font-medium">{t('s2.guardrails.credential')}</span>
            <textarea
              id="guardrail-secret"
              dir="ltr"
              autoComplete="off"
              className={`${textareaClass} font-mono`}
              value={draft.secret}
              onChange={(event) => {
                set('secret', event.target.value as D['secret']);
              }}
            />
            <span className="text-xs text-muted">
              {t(`s2.guardrails.credentialHelp.${provider}`)}
            </span>
          </label>
          {text('cacheTtlSeconds', t('s2.guardrails.cacheTtlSeconds'), { type: 'number', min: 0 })}
          {text('costPerCallUsd', t('s2.guardrails.costPerCallUsd'), {
            type: 'number',
            min: 0,
            step: 'any',
          })}
          <p className="text-xs text-muted sm:col-span-2">{t('s2.guardrails.externalHelp')}</p>
        </>
      ) : null}
      {draft.type === 'webhook' ? (
        <>
          {text('url', t('s2.guardrails.webhookUrl'), { required: true, type: 'url' })}
          <Field
            name="guardrail-webhook-secret"
            label={t('s2.guardrails.webhookSecret')}
            dir="ltr"
            autoComplete="off"
            value={draft.secret}
            onChange={(event) => {
              set('secret', event.target.value as D['secret']);
            }}
          />
          <p className="text-xs text-muted sm:col-span-2">{t('s2.guardrails.webhookHelp')}</p>
        </>
      ) : null}
      {draft.type === 'judge' || draft.type === 'topic' ? (
        <>
          {text('model', t('s2.guardrails.judgeModel'), { required: true })}
          {text('sampleRate', t('s2.guardrails.sampleRate'), {
            type: 'number',
            min: 0,
            max: 1,
            step: 'any',
          })}
          {draft.type === 'judge' ? (
            <label
              htmlFor="guardrail-instruction"
              className="flex flex-col gap-1 text-sm sm:col-span-2"
            >
              <span className="font-medium">{t('s2.guardrails.instruction')}</span>
              <textarea
                id="guardrail-instruction"
                className={textareaClass}
                maxLength={4000}
                value={draft.instruction ?? ''}
                onChange={(event) => {
                  set('instruction', event.target.value as D['instruction']);
                }}
              />
            </label>
          ) : (
            (['allowed', 'forbidden'] as const).map((key) => (
              <label key={key} htmlFor={`guardrail-${key}`} className="flex flex-col gap-1 text-sm">
                <span className="font-medium">
                  {t(
                    key === 'allowed'
                      ? 's2.guardrails.allowedTopics'
                      : 's2.guardrails.forbiddenTopics',
                  )}
                </span>
                <textarea
                  id={`guardrail-${key}`}
                  className={textareaClass}
                  value={draft[key] ?? ''}
                  onChange={(event) => {
                    set(key, event.target.value as D[typeof key]);
                  }}
                />
              </label>
            ))
          )}
          <p className="text-xs text-muted sm:col-span-2">{t('s2.guardrails.judgeHelp')}</p>
        </>
      ) : null}
      {text('timeoutMs', t('s2.guardrails.timeoutMs'), { type: 'number', min: 50, max: 30000 })}
      <label htmlFor="guardrail-service-failmode" className="flex flex-col gap-1 text-sm">
        <span className="font-medium">{t('s2.guardrails.failMode')}</span>
        <select
          id="guardrail-service-failmode"
          className={selectClass}
          value={draft.failMode ?? 'open'}
          onChange={(event) => {
            set('failMode', event.target.value as D['failMode']);
          }}
        >
          <option value="open">{t('s2.guardrails.failModes.open')}</option>
          <option value="closed">{t('s2.guardrails.failModes.closed')}</option>
        </select>
      </label>
    </div>
  );
}
