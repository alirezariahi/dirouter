/** Adds a credential to a provider's pool, or rotates the secret of an existing one. */
import { useMutation } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { FormError } from '../../components/ui/field';
import { api } from '../../lib/api';
import { CredentialFields } from './credential-fields';
import {
  type Credential,
  credentialBody,
  type CredentialBody,
  type CredentialStatus,
  formErrorMessage,
  type Provider,
  PROVIDER_PATH,
} from './logic';

export function CredentialModal({
  org,
  provider,
  rotating,
  onClose,
  onSaved,
}: {
  org: string;
  provider: Provider;
  /** The credential whose secret is rotated; a new credential is added when absent. */
  rotating?: Credential;
  onClose: () => void;
  /** The credential was added or rotated. */
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [formError, setFormError] = useState<unknown>();
  const saveCredential = useMutation({
    mutationFn: ({
      providerId,
      credentialId,
      body,
    }: {
      providerId: string;
      credentialId?: string;
      body: CredentialBody & { status?: CredentialStatus };
    }) =>
      api<Provider>(
        `${PROVIDER_PATH(org, providerId)}/credentials${credentialId ? `/${credentialId}` : ''}`,
        { method: credentialId ? 'PATCH' : 'POST', body },
      ),
    onSuccess: onSaved,
    onError: setFormError,
  });

  function submitCredential(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(undefined);
    try {
      saveCredential.mutate({
        providerId: provider.id,
        ...(rotating ? { credentialId: rotating.id } : {}),
        body: credentialBody(new FormData(event.currentTarget), !rotating),
      });
    } catch (error) {
      setFormError(error);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/50 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={rotating ? t('providers.rotateCredential') : t('providers.addCredential')}
    >
      <Card className="mx-auto my-8 w-full max-w-lg">
        <div className="mb-4 flex items-center gap-3">
          <h2 className="text-xl font-semibold">
            {rotating ? t('providers.rotateCredential') : t('providers.addCredential')}
          </h2>
          <Button
            variant="ghost"
            className="ms-auto"
            aria-label={t('providers.close')}
            onClick={onClose}
          >
            ×
          </Button>
        </div>
        <p className="mb-3 text-sm text-muted">
          {provider.name}
          {rotating ? ` · ${rotating.name} · ${rotating.secret}` : ''}
        </p>
        <FormError message={formErrorMessage(formError, t)} />
        <form className="mt-3 flex flex-col gap-3" onSubmit={submitCredential}>
          <CredentialFields credential={rotating} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t('providers.cancel')}
            </Button>
            <Button type="submit" disabled={saveCredential.isPending}>
              {rotating ? t('providers.rotateSave') : t('providers.save')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
