/**
 * Tool-call arguments as they may be logged (card 20.1): values under secret-looking names are
 * replaced, long strings are cut and deep or wide structures are trimmed, so the log keeps what
 * was asked without keeping what must not be stored. And the arguments' fingerprint: a hash of
 * their canonical JSON, which tells whether two calls carry exactly the same arguments.
 */
import { createHash } from 'node:crypto';

import { SECRET_PATTERNS } from '@dirouter/contracts/guardrail-engine';

const SECRET =
  /pass(word)?|secret|token|api[-_]?key|authorization|credential|private[-_]?key|cookie|session/i;
const MAX_STRING = 200;
const MAX_KEYS = 50;
const MAX_DEPTH = 4;

function mask(value: unknown, depth: number): unknown {
  if (typeof value === 'string')
    return value.length > MAX_STRING
      ? `${value.slice(0, MAX_STRING)}…(${String(value.length)})`
      : value;
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_KEYS).map((v) => mask(v, depth + 1));
    return value.length > MAX_KEYS ? [...items, `…(${String(value.length)})`] : items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value).slice(0, MAX_KEYS))
    out[k] = SECRET.test(k) ? '***' : mask(v, depth + 1);
  return out;
}

export function maskArguments(args: Record<string, unknown>): Record<string, unknown> {
  return mask(args, 0) as Record<string, unknown>;
}

// ───────────── what an approver sees (card 38.5) ─────────────

/** Names whose value is a credential when it looks like one (a single word, not prose or code). */
const CREDENTIAL_NAME =
  /^(pass(word|wd)?|secret|client[-_]?secret|(access|refresh|id|auth|api|bearer)?[-_]?token|api[-_]?key|apikey|authorization|credentials?|private[-_]?key|cookie)$/i;
const APPROVAL_MAX_STRING = 8_000;
const APPROVAL_MAX_KEYS = 1_000;
const APPROVAL_MAX_DEPTH = 20;
/** The key under which a cut object says how many keys it does not show. */
export const MORE_KEYS = '…';

/**
 * The arguments as an approver sees them: everything, so what is approved is what runs. Only real
 * secret values are masked: a known credential format anywhere in a string (the `secret`
 * guardrail's patterns), and a single-word value under a credential's own name (`password`,
 * `api_key`, …; a `session_sql` is shown). Whatever is too long, too wide or too deep to show is
 * cut with an explicit marker saying how much is missing, never silently, and `truncated` is set.
 */
export function approvalArguments(args: Record<string, unknown>): {
  value: Record<string, unknown>;
  truncated: boolean;
} {
  let truncated = false;
  const visit = (value: unknown, depth: number, name?: string): unknown => {
    if (typeof value === 'string') {
      if (name !== undefined && CREDENTIAL_NAME.test(name) && value && !/\s/.test(value))
        return `[secret masked: ${String(value.length)} characters]`;
      let shown = value;
      for (const { name: kind, regex } of SECRET_PATTERNS) {
        regex.lastIndex = 0;
        shown = shown.replace(regex, `[secret masked: ${kind}]`);
      }
      if (shown.length <= APPROVAL_MAX_STRING) return shown;
      truncated = true;
      return `${shown.slice(0, APPROVAL_MAX_STRING)}…[truncated: ${String(shown.length - APPROVAL_MAX_STRING)} more characters not shown]`;
    }
    if (typeof value !== 'object' || value === null) return value;
    if (depth >= APPROVAL_MAX_DEPTH) {
      truncated = true;
      return `[truncated: nested deeper than ${String(APPROVAL_MAX_DEPTH)} levels, not shown]`;
    }
    if (Array.isArray(value)) {
      const items = value.slice(0, APPROVAL_MAX_KEYS).map((v) => visit(v, depth + 1));
      if (value.length <= APPROVAL_MAX_KEYS) return items;
      truncated = true;
      return [
        ...items,
        `[truncated: ${String(value.length - APPROVAL_MAX_KEYS)} more items not shown]`,
      ];
    }
    const entries = Object.entries(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, APPROVAL_MAX_KEYS)) out[k] = visit(v, depth + 1, k);
    if (entries.length > APPROVAL_MAX_KEYS) {
      truncated = true;
      out[MORE_KEYS] =
        `[truncated: ${String(entries.length - APPROVAL_MAX_KEYS)} more keys not shown]`;
    }
    return out;
  };
  return { value: visit(args, 0) as Record<string, unknown>, truncated };
}

/** The value with every object's keys sorted, so equal arguments serialize the same way. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort())
    out[key] = canonical((value as Record<string, unknown>)[key]);
  return out;
}

/** SHA-256 of the arguments' canonical JSON (hex). */
export function argumentsHash(args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(args)))
    .digest('hex');
}
