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

/*
 * Bounds on what may be hidden from an approver. A span longer than its bound is shown, never
 * masked: a real credential is short, and a long "secret" is where a payload would hide.
 */
/** A PEM private key's base64 body (a 16,384-bit RSA key fits). */
const MAX_PEM_BODY = 16_384;
/** A token of a known credential format (`sk-…`, a JWT, …). */
const MAX_TOKEN = 4_096;
/** A single-word value under a credential's own name. */
const MAX_NAMED = 512;
/**
 * No approval is asked when more than this many characters are masked in all, or when more than
 * `MAX_MASKED_SHARE` of the arguments' text is masked and that is over `MASKED_SHARE_FLOOR`
 * characters: a human is never asked to approve what they cannot see.
 */
export const MAX_MASKED_CHARACTERS = 16_384;
export const MAX_MASKED_SHARE = 0.5;
export const MASKED_SHARE_FLOOR = 256;

/** The guardrail's credential formats but PEM keys, which `maskPem` masks bounded. */
const TOKEN_PATTERNS = SECRET_PATTERNS.filter((p) => !p.name.startsWith('private_key'));

const PEM_BEGIN = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;
/** RFC 1421 headers of a legacy encrypted key, or a PGP armor's headers: shown, not masked. */
const PEM_HEADERS = /(?:[ \t]*\r?\n[ \t]*[A-Za-z][A-Za-z-]*: [^\r\n]{0,200})*/y;
/** Base64 words separated by whitespace (line breaks, or spaces where a key was flattened). */
const PEM_BODY = /\s*([A-Za-z0-9+/]+={0,2}(?:\s+=?[A-Za-z0-9+/]+={0,2})*)/y;

/** Whether `der` is a DER SEQUENCE of its declared length (or, cut off, the start of one). */
function derSequence(der: Buffer, complete: boolean): boolean {
  if (der.length < 2 || der[0] !== 0x30) return false;
  const first = der[1] ?? 0;
  let length = first;
  let header = 2;
  if (first & 0x80) {
    const bytes = first & 0x7f;
    if (bytes < 1 || bytes > 3 || der.length < 2 + bytes) return false;
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + (der[2 + i] ?? 0);
    header += bytes;
  }
  const total = header + length;
  return complete ? total === der.length : total >= der.length;
}

/** Whether the body of a `kind` block (`RSA PRIVATE KEY`, …) decodes to such a key. */
function looksLikeKey(kind: string, body: string, complete: boolean): boolean {
  const bytes = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  if (bytes.length < 16) return false;
  if (kind === 'OPENSSH PRIVATE KEY')
    return bytes.subarray(0, 15).toString('latin1') === 'openssh-key-v1\0';
  if (kind === 'PGP PRIVATE KEY BLOCK') {
    // A secret-key packet (tag 5), in the new or the old packet format.
    const tag = bytes[0] ?? 0;
    return tag === 0xc5 || (tag & 0xfc) === 0x94;
  }
  return derSequence(bytes, complete);
}

/** One string as shown, and what of it was masked. */
interface Masked {
  shown: string;
  spans: number;
  characters: number;
}

/**
 * Masks the base64 body of each PEM private key in `text`, and only that: the BEGIN and END lines
 * and everything around them stay visible. A body is masked only when it decodes to what such a
 * key is (a DER structure of exactly its length, an OpenSSH or OpenPGP secret key) and is at most
 * `MAX_PEM_BODY` characters long; a BEGIN line followed by anything else hides nothing.
 */
function maskPem(text: string): Masked {
  let shown = '';
  let from = 0;
  let spans = 0;
  let characters = 0;
  PEM_BEGIN.lastIndex = 0;
  let begin: RegExpExecArray | null;
  while ((begin = PEM_BEGIN.exec(text)) !== null) {
    const kind = begin[1] ?? '';
    PEM_HEADERS.lastIndex = PEM_BEGIN.lastIndex;
    PEM_HEADERS.exec(text);
    PEM_BODY.lastIndex = PEM_HEADERS.lastIndex;
    const body = PEM_BODY.exec(text);
    const words = body?.[1];
    if (!body || !words || words.length > MAX_PEM_BODY) continue;
    const end = body.index + body[0].length;
    const start = end - words.length;
    // `kind` holds only capitals, digits and spaces.
    const complete = new RegExp(`^\\s*-----END ${kind}-----`).test(text.slice(end));
    if (!looksLikeKey(kind, words, complete)) continue;
    shown += `${text.slice(from, start)}[secret masked: private key, ${String(words.length)} characters]`;
    from = end;
    spans++;
    characters += words.length;
    PEM_BEGIN.lastIndex = end;
  }
  return { shown: shown + text.slice(from), spans, characters };
}

/** Masks the real secrets of one string, each span bounded (`maskPem`, `MAX_TOKEN`). */
function maskSecrets(text: string): Masked {
  let { shown, spans, characters } = maskPem(text);
  for (const { name: kind, regex } of TOKEN_PATTERNS) {
    regex.lastIndex = 0;
    shown = shown.replace(regex, (match) => {
      if (match.length > MAX_TOKEN) return match;
      spans++;
      characters += match.length;
      return `[secret masked: ${kind}]`;
    });
  }
  return { shown, spans, characters };
}

/** The arguments as an approver sees them, and what of them they cannot see. */
export interface ApprovalView {
  value: Record<string, unknown>;
  /** Something too long, wide or deep was cut (and marked). */
  truncated: boolean;
  /** Secrets masked: how many spans, and how many characters of the arguments they hide. */
  masked: { spans: number; characters: number };
  /** Characters of text (string values) in the arguments: the base of the masked share. */
  characters: number;
  /**
   * So much is masked that an approver could not judge the call: no approval may be asked (see
   * `MAX_MASKED_CHARACTERS` and `MAX_MASKED_SHARE`).
   */
  tooMuchMasked: boolean;
}

/**
 * The arguments as an approver sees them: everything, so what is approved is what runs. Only real
 * secret values are masked, each a bounded span: the body of a PEM private key that decodes as
 * one, a token of a known credential format (the `secret` guardrail's patterns) of at most
 * `MAX_TOKEN` characters, and a single-word value of at most `MAX_NAMED` characters under a
 * credential's own name (`password`, `api_key`, …; a `session_sql` is shown). Every masked span is
 * counted, so the approver is told that something is hidden and how much, and `tooMuchMasked`
 * says when that is too much to ask anybody. Whatever is too long, too wide or too deep to show is
 * cut with an explicit marker saying how much is missing, never silently, and `truncated` is set.
 */
export function approvalArguments(args: Record<string, unknown>): ApprovalView {
  let truncated = false;
  const masked = { spans: 0, characters: 0 };
  let characters = 0;
  const visit = (value: unknown, depth: number, name?: string): unknown => {
    if (typeof value === 'string') {
      characters += value.length;
      if (
        name !== undefined &&
        CREDENTIAL_NAME.test(name) &&
        value &&
        value.length <= MAX_NAMED &&
        !/\s/.test(value)
      ) {
        masked.spans++;
        masked.characters += value.length;
        return `[secret masked: ${String(value.length)} characters]`;
      }
      const secrets = maskSecrets(value);
      masked.spans += secrets.spans;
      masked.characters += secrets.characters;
      const shown = secrets.shown;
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
  const value = visit(args, 0) as Record<string, unknown>;
  const tooMuchMasked =
    masked.characters > MAX_MASKED_CHARACTERS ||
    (masked.characters > MASKED_SHARE_FLOOR && masked.characters > characters * MAX_MASKED_SHARE);
  return { value, truncated, masked, characters, tooMuchMasked };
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
