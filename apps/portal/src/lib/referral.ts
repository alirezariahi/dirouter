/** Claiming the referral code a visitor arrived with (card 35.5). */
import { useEffect } from 'react';

import { api } from './api';
import { orgId } from './session';

export const REFERRAL_STORAGE = 'dirouter.portal.ref';

/**
 * Remembers the `?ref=` code a visitor arrives with and, once they are signed in, claims it for
 * their organization. The API decides whether the code counts (a new organization, not its own
 * code); either way the stored code is used up, so it is offered only once.
 */
export function useReferralClaim(signedIn: boolean) {
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('ref');
    if (code && /^[0-9A-Za-z]{4,40}$/.test(code)) localStorage.setItem(REFERRAL_STORAGE, code);
  }, []);
  useEffect(() => {
    const code = localStorage.getItem(REFERRAL_STORAGE);
    const org = orgId();
    if (!signedIn || !code || !org) return;
    localStorage.removeItem(REFERRAL_STORAGE);
    void api(`/orgs/${org}/wallet/referral/claim`, { method: 'POST', body: { code } }).catch(
      () => undefined,
    );
  }, [signedIn]);
}
