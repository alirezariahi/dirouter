/**
 * Organization permissions (card 3.5): the one list the control-api guard enforces and the
 * dashboard's custom-role editor offers. Browser-safe (no Node imports).
 */
export const PERMISSIONS = [
  'org:read',
  'org:write',
  'members:read',
  'members:write',
  'invites:write',
  'teams:read',
  'teams:write',
  'projects:read',
  'projects:write',
  'providers:read',
  'providers:write',
  'keys:read',
  'keys:write',
  'models:read',
  'models:write',
  'usage:read',
  'audit:read',
  /** Guardrail policies (card 15.1), notification alerts (16.2) and config versions (17.1). */
  'guardrails:read',
  'guardrails:write',
  'alerts:read',
  'alerts:write',
  'config:read',
  'config:write',
  /** SSO, custom roles and MASTER_KEY rotation (cards 14.2-14.5). */
  'security:write',
  /** Wallets and the ledger (sprint 3). On the platform organization, `billing:write` runs billing
   * for every customer: credit adjustments, prepaid mode, gift codes, pricing and invoices. */
  'billing:read',
  'billing:write',
  /** MCP servers behind the gateway and their call log (card 20.1). */
  'mcp:read',
  'mcp:write',
  /** Manual reset of the breaker and cooldown on the Health page (card 7.8); OWNER and ADMIN only. */
  'health:write',
  /**
   * Stored request and answer bodies in the Log Explorer, and the capture level of the
   * organization, its projects and keys (card 24.1). Not a `:read` permission on purpose: MEMBER
   * and VIEWER do not get it unless a custom role adds it.
   */
  'logs:bodies',
] as const;
export type Permission = (typeof PERMISSIONS)[number];
