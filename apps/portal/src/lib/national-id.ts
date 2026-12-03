/**
 * Check digits of Iranian identifiers (card 36.7), so a typo is caught while the form is still
 * open. The rules are shared with control-api; the API is the authority.
 */
export { isValidNationalId, partyTypeFor } from '@dirouter/shared/national-id';
