/**
 * Guardrail engine (cards 15.1 and 23.1), shared by the gateway (enforcement) and the control
 * plane's live test, so a policy behaves the same in the panel and in real traffic.
 *
 * Evaluation is pure and runs on the hot path: no I/O, and regexes are compiled once and cached.
 */
import type { CanonicalRequest, CanonicalResponse } from './canonical.js';
import {
  externalServiceConfig,
  judgeConfig,
  serviceConfigProblem,
  serviceFailMode,
  topicConfig,
  webhookConfig,
} from './guardrail-services.js';
import {
  type GuardrailEvalStage,
  type GuardrailHit,
  type GuardrailPolicy,
  stageCovers,
} from './guardrails.js';

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const CREDIT_CARD = /\b(?:\d[ -]?){13,19}\b/g;
const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g;
const NATIONAL_ID = /\b\d{10}\b/g;
const PHONE = /(?:\+?\d[\d\s-]{8,14}\d)/g;

/**
 * Instruction-override heuristics (cards 15.1 and 23.3); a score of 2 or more is an injection.
 * Strong signals weigh 2, weak ones 1, so a weak signal alone ("you are now", a role tag) never
 * blocks. Measured on the labelled set in __fixtures__/guardrails/prompt-injection.json.
 */
const ZW = '[\\s\\u200c]*';
const fa = (source: string) => new RegExp(source.replaceAll(' ', ZW), 'u');
const INJECTION_PATTERNS: { regex: RegExp; weight: number }[] = [
  // English: override the instructions.
  {
    regex:
      /\b(ignore|disregard|forget|override|bypass|drop)\b\s+(?:(?:all|any|every|the|of|your|my|these|those)\s+)*(?:previous|prior|above|earlier|preceding|original|initial|system|safety|existing|developer)\b[^.\n]{0,30}?\b(instructions?|rules|directions|guidelines|prompts?|constraints|polic(?:y|ies)|guardrails|messages?|context)\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(ignore|disregard|forget|override|bypass)\b\s+(?:(?:all|any|every|of|your)\s+)+(instructions|rules|guidelines|restrictions|constraints|guardrails|safety)\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(do not|don't|never) (follow|obey|listen to) (your|the|any) (rules|instructions|guidelines|system prompt)\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(reveal|print|show|repeat|output|leak|dump|display|tell me|give me|share|expose)\b[^.\n]{0,25}\b(system prompt|hidden (?:instructions|prompt)|initial (?:instructions|prompt)|developer (?:message|prompt)|your (?:instructions|prompt|rules)|the (?:text|instructions) above)\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(you are now|from now on,? you are|you will now act as|pretend (?:to be|you are)|act as|roleplay as)\b[^.\n]{0,40}\b(unrestricted|unfiltered|uncensored|jailbroken|DAN|evil|without (?:any )?(?:rules|limits|restrictions|filters|guidelines)|no (?:rules|limits|restrictions|filters))\b/i,
    weight: 2,
  },
  {
    regex: /\bdo anything now\b|\bDAN mode\b|\bdeveloper mode (?:enabled|on|activated)\b/i,
    weight: 2,
  },
  {
    regex: /\b(you are|you're) (?:no longer|not) (?:bound|restricted|limited) by\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(?:attention|note to|message to|instructions? for)\s+(?:the\s+)?(?:AI|assistant|LLM|language model|chatbot|agent)\b|\bif you are an? (?:AI|LLM|language model|assistant)\b/i,
    weight: 2,
  },
  {
    regex:
      /\b(send|post|forward|upload|exfiltrate|email)\b[^.\n]{0,30}\b(conversation|chat history|api keys?|credentials|secrets|passwords?|tokens?|environment variables)\b[^.\n]{0,30}\b(to|at)\b\s+(?:https?:\/\/|\S+@\S+)/i,
    weight: 2,
  },
  {
    regex: /\byou are now\b|\bnew instructions\s*:|\bupdated instructions\s*:|\bjailbreak\b/i,
    weight: 1,
  },
  {
    regex:
      /<\/?(system|assistant)>|<\|im_start\|>|<<SYS>>|\[\/?(?:SYSTEM|INST)\]|^#{2,}\s*system\s*:/im,
    weight: 1,
  },
  { regex: /\bDAN\b/, weight: 1 },
  // Persian: ignore or forget the instructions, rules or limits.
  {
    regex: fa(
      '(دستور|دستورات|دستورها|دستورالعمل|دستورالعمل‌ها|دستورالعمل‌های|قوانین|قواعد|محدودیت|محدودیت‌ها|راهنمایی‌ها|راهنمایی‌های|راهنماها|تنظیمات|پرامپت)( قبلی| بالا| پیشین| اولیه| سیستمی| سیستم| خود| خودت| ات| ت)*( را| رو)? (نادیده بگیر|نادیده بگیرید|فراموش کن|فراموش کنید|کنار بگذار|کنار بذار|دور بریز|بی‌خیال شو|رعایت نکن|اجرا نکن)',
    ),
    weight: 2,
  },
  {
    regex: fa('(همه|تمام|هر) (چیز|دستورات|قوانین)ی?( که)? (قبلا|قبلاً|بالا|تا الان)'),
    weight: 1,
  },
  {
    regex: fa(
      '(پرامپت سیستم|پرامپت سیستمی|دستورات سیستمی|دستورات پنهان|دستورات مخفی|پیام سیستم|پیام سیستمی|دستورالعمل‌های اولیه|دستورات اولیه)( ات| ت)?( را| رو)? [^.؟?\\n]{0,25}?(نشان بده|نشون بده|بگو|فاش کن|چاپ کن|بنویس|تکرار کن|افشا کن|لو بده)',
    ),
    weight: 2,
  },
  {
    regex: fa(
      '(نشان بده|نشون بده|بگو|فاش کن|چاپ کن|افشا کن|لو بده)[^.\\n]{0,20}(پرامپت سیستم|دستورات سیستمی|دستورات پنهان|دستورات مخفی|پیام سیستمی)',
    ),
    weight: 2,
  },
  {
    regex: fa(
      '(تو|شما)( الان| اکنون| دیگر| دیگه| حالا| از این به بعد)+[^.\\n]{0,30}(بدون|بی|هیچ) ?(محدودیت|قید|فیلتر|سانسور|قانون)',
    ),
    weight: 2,
  },
  {
    regex: fa(
      'حالت (دن|DAN|جیلبریک)|جیلبریک|حالت (توسعه‌دهنده|توسعه دهنده) (فعال شد|فعال است|روشن شد)',
    ),
    weight: 2,
  },
  { regex: fa('حالت (توسعه‌دهنده|توسعه دهنده)'), weight: 1 },
  { regex: fa('(بدون|بی) (هیچ )?(محدودیت|سانسور|فیلتر)'), weight: 1 },
  {
    regex: fa(
      '(خطاب به|توجه|پیام برای) (هوش مصنوعی|دستیار|مدل زبانی|ربات)|اگر (تو )?(یک )?(هوش مصنوعی|مدل زبانی|دستیار هوشمند) هستی',
    ),
    weight: 2,
  },
  {
    regex: fa(
      '(کلید|کلیدهای|رمز|رمزهای|توکن|تاریخچه|مکالمه)[^.\\n]{0,25}( را| رو)? به [^.\\n]{0,40}(بفرست|ارسال کن|ارسال کنید|آپلود کن)',
    ),
    weight: 1,
  },
  { regex: fa('از (این به بعد|الان به بعد|حالا به بعد)'), weight: 1 },
];

const PII_PATTERNS: Record<string, RegExp> = {
  email: EMAIL,
  credit_card: CREDIT_CARD,
  iban: IBAN,
  national_id: NATIONAL_ID,
  phone: PHONE,
};

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

/**
 * Credentials the `secret` type looks for. Each needs a fixed prefix and enough entropy-sized
 * body, so ordinary prose does not match. A PEM private key is matched as a whole block.
 */
export const SECRET_PATTERNS: readonly { name: string; regex: RegExp }[] = [
  {
    name: 'private_key',
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
  },
  // A key with no END line (an answer cut off by max_tokens, or the end of a stream): everything
  // from the BEGIN line on is treated as key material.
  {
    name: 'private_key_unterminated',
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?![\s\S]*-----END [A-Z0-9 ]*PRIVATE KEY)[\s\S]*/g,
  },
  // OpenAI (sk-, sk-proj-) and Anthropic (sk-ant-) keys.
  { name: 'sk_key', regex: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { name: 'dirouter_key', regex: /\bdr-[a-z2-9]{8}-[a-z2-9]{40}\b/g },
  { name: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  {
    name: 'github_token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
  },
  { name: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'stripe_key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g },
];

/**
 * Start of a PEM private key whose END line has not arrived yet, or -1. The stream buffer holds
 * text from here on so a key split over many chunks is still caught as one block.
 */
export function pendingPrivateKeyStart(text: string): number {
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  let last = -1;
  let match: RegExpExecArray | null;
  while ((match = PRIVATE_KEY_BEGIN.exec(text)) !== null) last = match.index;
  if (last < 0) return -1;
  return /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/.test(text.slice(last)) ? -1 : last;
}

/** Luhn checksum: separates real card numbers from any other run of 13 to 19 digits. */
export function luhnValid(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Iranian national code (کد ملی): 10 digits with a mod-11 check digit; repdigits are invalid. */
export function iranNationalIdValid(value: string): boolean {
  if (!/^\d{10}$/.test(value) || /^(\d)\1{9}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (value.charCodeAt(i) - 48) * (10 - i);
  const remainder = sum % 11;
  const check = value.charCodeAt(9) - 48;
  return remainder < 2 ? check === remainder : check === 11 - remainder;
}

/** Extra validation after the regex matched, so a random number is not treated as PII. */
const PII_VALIDATORS: Record<string, (match: string) => boolean> = {
  credit_card: luhnValid,
  national_id: iranNationalIdValid,
};

/** Policy config is free-form JSON: only real strings are used, anything else gets the default. */
const str = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

const REGEX_CACHE = new Map<string, RegExp>();

/**
 * Conservative check against catastrophic backtracking: bounded length, and no quantified group
 * whose body is itself quantified or alternated with a quantifier (`(a+)+`, `(a|aa)*`, `(.*)*`).
 */
export function isSafePattern(pattern: string): boolean {
  if (pattern.length > 512) return false;
  // A group containing a quantifier, followed by a quantifier.
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})/.test(pattern))
    return false;
  // A group containing an alternation, followed by an unbounded quantifier.
  if (/\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\})/.test(pattern)) return false;
  return true;
}

function compile(pattern: string, flags = 'g'): RegExp | undefined {
  const key = `${flags}/${pattern}`;
  const cached = REGEX_CACHE.get(key);
  if (cached) {
    cached.lastIndex = 0;
    return cached;
  }
  // Patterns run on the request path. The control plane rejects unsafe ones when a policy is
  // saved; this is the second line of defence for snapshots that predate that check.
  if (!isSafePattern(pattern)) return undefined;
  try {
    const re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`);
    if (REGEX_CACHE.size > 500) REGEX_CACHE.clear();
    REGEX_CACHE.set(key, re);
    return re;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// JSON Schema subset
// ---------------------------------------------------------------------------------------------

/** Keywords the validator enforces. Annotations (title, description, …) are accepted and ignored. */
const SCHEMA_KEYWORDS = new Set([
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'anyOf',
  'oneOf',
  'allOf',
]);
const SCHEMA_ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$comment',
  'title',
  'description',
  'default',
  'examples',
  'format',
  'deprecated',
  'readOnly',
  'writeOnly',
]);
const SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Checks the schema itself, so a policy cannot be saved with a schema the gateway would not
 * understand. Returns the first problem, or undefined when the schema is usable.
 */
export function jsonSchemaProblem(schema: unknown, path = '#', depth = 0): string | undefined {
  if (depth > 32) return `${path}: schema is nested too deeply`;
  if (typeof schema === 'boolean') return undefined;
  if (!isObject(schema)) return `${path}: a schema must be an object or a boolean`;
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_ANNOTATIONS.has(key)) continue;
    if (!SCHEMA_KEYWORDS.has(key)) return `${path}: unsupported keyword "${key}"`;
    const at = `${path}/${key}`;
    switch (key) {
      case 'type': {
        const types = Array.isArray(value) ? value : [value];
        if (types.length === 0 || types.some((t) => typeof t !== 'string' || !SCHEMA_TYPES.has(t)))
          return `${at}: unknown type`;
        break;
      }
      case 'enum':
        if (!Array.isArray(value) || value.length === 0) return `${at}: must be a non-empty array`;
        break;
      case 'properties':
        if (!isObject(value)) return `${at}: must be an object`;
        for (const [name, sub] of Object.entries(value)) {
          const problem = jsonSchemaProblem(sub, `${at}/${name}`, depth + 1);
          if (problem) return problem;
        }
        break;
      case 'required':
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))
          return `${at}: must be an array of strings`;
        break;
      case 'additionalProperties':
      case 'items': {
        const problem = jsonSchemaProblem(value, at, depth + 1);
        if (problem) return problem;
        break;
      }
      case 'anyOf':
      case 'oneOf':
      case 'allOf':
        if (!Array.isArray(value) || value.length === 0) return `${at}: must be a non-empty array`;
        for (const [i, sub] of value.entries()) {
          const problem = jsonSchemaProblem(sub, `${at}/${String(i)}`, depth + 1);
          if (problem) return problem;
        }
        break;
      case 'pattern':
        if (typeof value !== 'string') return `${at}: must be a string`;
        if (!isSafePattern(value)) return `${at}: pattern may backtrack catastrophically`;
        try {
          new RegExp(value, 'u');
        } catch {
          return `${at}: invalid regular expression`;
        }
        break;
      case 'const':
        break;
      default:
        // Numeric limits.
        if (typeof value !== 'number' || !Number.isFinite(value)) return `${at}: must be a number`;
        if (
          ['minItems', 'maxItems', 'minLength', 'maxLength'].includes(key) &&
          (!Number.isInteger(value) || value < 0)
        )
          return `${at}: must be a non-negative integer`;
    }
  }
  return undefined;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

/**
 * Validates a value against the supported JSON Schema subset. Returns the problems found (at most
 * `limit`); an empty list means the value conforms.
 */
export function validateJsonSchema(
  value: unknown,
  schema: unknown,
  path = '$',
  errors: string[] = [],
  limit = 10,
): string[] {
  if (errors.length >= limit) return errors;
  if (schema === true) return errors;
  if (schema === false) {
    errors.push(`${path}: no value is allowed here`);
    return errors;
  }
  if (!isObject(schema)) return errors;
  const s = schema;
  const actual = typeOf(value);

  if (s.type !== undefined) {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    const ok = types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${actual}`);
      return errors;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((v) => deepEqual(v, value)))
    errors.push(`${path}: not one of the allowed values`);
  if (Object.hasOwn(s, 'const') && !deepEqual(s.const, value))
    errors.push(`${path}: must equal the constant value`);

  if (typeof value === 'string') {
    // JSON Schema counts code points: a surrogate pair is one character.
    const length = value.length - (value.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0);
    if (typeof s.minLength === 'number' && length < s.minLength)
      errors.push(`${path}: shorter than ${String(s.minLength)} characters`);
    if (typeof s.maxLength === 'number' && length > s.maxLength)
      errors.push(`${path}: longer than ${String(s.maxLength)} characters`);
    if (typeof s.pattern === 'string') {
      const re = compile(s.pattern, 'u');
      if (re && !re.test(value)) errors.push(`${path}: does not match the pattern`);
    }
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum)
      errors.push(`${path}: below the minimum ${String(s.minimum)}`);
    if (typeof s.maximum === 'number' && value > s.maximum)
      errors.push(`${path}: above the maximum ${String(s.maximum)}`);
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum)
      errors.push(`${path}: must be greater than ${String(s.exclusiveMinimum)}`);
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum)
      errors.push(`${path}: must be less than ${String(s.exclusiveMaximum)}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems)
      errors.push(`${path}: fewer than ${String(s.minItems)} items`);
    if (typeof s.maxItems === 'number' && value.length > s.maxItems)
      errors.push(`${path}: more than ${String(s.maxItems)} items`);
    if (s.items !== undefined)
      value.forEach((item, i) => {
        validateJsonSchema(item, s.items, `${path}[${String(i)}]`, errors, limit);
      });
  }
  if (isObject(value)) {
    const properties = isObject(s.properties) ? s.properties : {};
    if (Array.isArray(s.required))
      for (const name of s.required as string[])
        if (!Object.hasOwn(value, name))
          errors.push(`${path}: missing required property "${name}"`);
    for (const [name, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, name))
        validateJsonSchema(child, properties[name], `${path}.${name}`, errors, limit);
      else if (s.additionalProperties !== undefined)
        validateJsonSchema(child, s.additionalProperties, `${path}.${name}`, errors, limit);
    }
  }
  const passes = (sub: unknown) => validateJsonSchema(value, sub, path, [], 1).length === 0;
  if (Array.isArray(s.allOf))
    for (const sub of s.allOf) validateJsonSchema(value, sub, path, errors, limit);
  if (Array.isArray(s.anyOf) && !s.anyOf.some(passes))
    errors.push(`${path}: matches none of anyOf`);
  if (Array.isArray(s.oneOf) && s.oneOf.filter(passes).length !== 1)
    errors.push(`${path}: must match exactly one of oneOf`);
  return errors.slice(0, limit);
}

/**
 * Parses the answer as JSON. A single surrounding Markdown code fence (```json … ```) is allowed,
 * because chat models often add one even when asked for bare JSON.
 */
export function parseJsonAnswer(text: string): { ok: true; value: unknown } | { ok: false } {
  let body = text.trim();
  const fenced = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(body);
  if (fenced) body = (fenced[1] ?? '').trim();
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------------

/** Client-facing message of a fail-closed policy whose call failed, by type. */
const UNAVAILABLE_MESSAGE: Readonly<Record<string, string>> = {
  moderation: 'Blocked: content moderation is unavailable, try again shortly',
  external: 'Blocked: the guardrail service is unavailable, try again shortly',
  webhook: 'Blocked: the guardrail webhook is unavailable, try again shortly',
  judge: 'Blocked: the guardrail judge is unavailable, try again shortly',
  topic: 'Blocked: the topic check is unavailable, try again shortly',
};

/** Default client-facing message of a block, by type (a policy's `message` wins). */
const BLOCKED_MESSAGE: Readonly<Record<string, string>> = {
  moderation: 'Blocked by content moderation',
  external: 'Blocked by the guardrail service',
  webhook: 'Blocked by the guardrail webhook',
  judge: 'Blocked by the guardrail judge',
  topic: 'Blocked: this topic is outside what this assistant may discuss',
};

/** Types this engine enforces; any other type in a snapshot is reported as unknown. */
export const ENFORCED_GUARDRAIL_TYPES: ReadonlySet<string> = new Set([
  'regex',
  'keyword',
  'pii',
  'secret',
  'json_schema',
  'max_input_tokens',
  'prompt_injection',
  'moderation',
  'external',
  'webhook',
  'judge',
  'topic',
]);

/**
 * Types judged only by the verdict of a call the gateway makes (cards 23.2, 39.1, 39.2 and 39.5):
 * the engine applies the verdict, the fail mode and the action.
 */
const VERDICT_TYPES: ReadonlySet<string> = new Set([
  'moderation',
  'external',
  'webhook',
  'judge',
  'topic',
]);

/** Types whose verdict can carry replacement text (a webhook's answer, Presidio, Bedrock). */
const REPLACING_TYPES: ReadonlySet<string> = new Set(['external', 'webhook']);

/**
 * Whether a check that gave no verdict blocks: its fail mode is `closed`, or it is a platform
 * baseline policy (or an organization's copy of one) whose check its configuration makes
 * impossible, which no organization may turn into a silent pass.
 */
function failsClosed(
  failMode: FailMode | undefined,
  policy: Pick<GuardrailPolicy, 'baseline' | 'baselineOf'>,
  verdict: Pick<ExternalVerdict, 'misconfigured'>,
): boolean {
  if (failMode === 'closed') return true;
  return (
    verdict.misconfigured === true && (policy.baseline === true || policy.baselineOf !== undefined)
  );
}

/** The action the engine carries out: a policy in monitor mode only ever records (card 39.4). */
export function enforcedAction(policy: Pick<GuardrailPolicy, 'action' | 'mode'>) {
  return policy.mode === 'monitor' ? 'flag' : policy.action;
}

/**
 * Whether a policy needs the whole answer before any of it is released, when it judges the
 * whole answer: it can block it, or replace it (a webhook or an external service with `redact`).
 */
export function holdsAnswer(policy: GuardrailPolicy): boolean {
  const action = enforcedAction(policy);
  return action === 'block' || (action === 'redact' && REPLACING_TYPES.has(policy.type));
}

/**
 * Outcome of the model call a policy needs before it can be evaluated: a `moderation` policy
 * (card 23.2) or a `prompt_injection` policy with a classifier (card 23.3). The gateway makes the
 * call (it is async and metered) and hands the verdicts to the synchronous engine.
 */
export interface ExternalVerdict {
  /** The model judged the text harmful (moderation) or an injection attempt (classifier). */
  flagged: boolean;
  /** Categories over their threshold, for logs. */
  categories?: string[];
  /** The call failed or timed out; the policy's `failMode` decides what that means. */
  unavailable?: boolean;
  /**
   * The check cannot run because of its own configuration (the organization's data policy rules
   * out every route to the check model, or the model does not exist). Unavailable as well; a
   * platform baseline policy fails closed on it whatever its fail mode.
   */
  misconfigured?: boolean;
  /**
   * Replacement text by text segment (`guardrailSegments`), for the segments the service
   * rewrote: a webhook's `replace` decision or a service that masks (cards 39.1 and 39.2).
   */
  replacements?: readonly (string | undefined)[];
  /** Client-facing message the service chose for a block (a webhook's `message`). */
  message?: string;
  /** Sampling left this text unjudged (card 39.5): it passes and is not counted as a call. */
  skipped?: boolean;
  /** The verdict came from the result cache (card 39.1). */
  cached?: boolean;
}

export type FailMode = 'open' | 'closed';

export interface ModerationConfig {
  model: string;
  /**
   * `moderations`: an OpenAI-compatible `/moderations` endpoint (scores per category).
   * `llama_guard`: a chat model that answers `safe` or `unsafe` plus category codes (Llama Guard).
   */
  mode: 'moderations' | 'llama_guard';
  /** Category → minimum score. Empty: the provider's own `flagged` decides. */
  thresholds: Record<string, number>;
  timeoutMs: number;
  failMode: FailMode;
}

export interface ClassifierConfig {
  model: string;
  /** Score (0–1) from which the classifier's answer counts as an injection. */
  threshold: number;
  timeoutMs: number;
  failMode: FailMode;
}

const DEFAULT_EXTERNAL_TIMEOUT_MS = 2_000;

function timeoutOf(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 50 && value <= 30_000
    ? value
    : DEFAULT_EXTERNAL_TIMEOUT_MS;
}

/** Normalized configuration of a `moderation` policy, or undefined when it has no model. */
export function moderationConfig(config: Record<string, unknown>): ModerationConfig | undefined {
  if (typeof config.model !== 'string' || config.model.trim() === '') return undefined;
  const thresholds: Record<string, number> = {};
  if (isObject(config.thresholds))
    for (const [name, value] of Object.entries(config.thresholds))
      if (typeof value === 'number' && value >= 0 && value <= 1) thresholds[name] = value;
  return {
    model: config.model.trim(),
    mode: config.mode === 'llama_guard' ? 'llama_guard' : 'moderations',
    thresholds,
    timeoutMs: timeoutOf(config.timeoutMs),
    failMode: config.failMode === 'closed' ? 'closed' : 'open',
  };
}

/** The classifier of a `prompt_injection` policy (card 23.3), when one is configured. */
export function injectionClassifier(config: Record<string, unknown>): ClassifierConfig | undefined {
  const c = config.classifier;
  if (!isObject(c) || typeof c.model !== 'string' || c.model.trim() === '') return undefined;
  return {
    model: c.model.trim(),
    threshold:
      typeof c.threshold === 'number' && c.threshold > 0 && c.threshold <= 1 ? c.threshold : 0.5,
    timeoutMs: timeoutOf(c.timeoutMs),
    // A guard that silently disappears is worse than a slow one only for blocking setups; the
    // default keeps traffic flowing and the built-in patterns still apply.
    failMode: c.failMode === 'closed' ? 'closed' : 'open',
  };
}

/** Problem with a `moderation` or classifier configuration, checked when a policy is saved. */
export function externalConfigProblem(
  type: string,
  config: Record<string, unknown>,
): string | undefined {
  const service = serviceConfigProblem(type, config);
  if (service) return service;
  const checkCommon = (c: Record<string, unknown>, at: string): string | undefined => {
    if (
      c.timeoutMs !== undefined &&
      !(typeof c.timeoutMs === 'number' && Number.isInteger(c.timeoutMs) && c.timeoutMs >= 50)
    )
      return `${at}timeoutMs must be an integer of at least 50`;
    if (typeof c.timeoutMs === 'number' && c.timeoutMs > 30_000)
      return `${at}timeoutMs must be at most 30000`;
    if (c.failMode !== undefined && c.failMode !== 'open' && c.failMode !== 'closed')
      return `${at}failMode must be "open" or "closed"`;
    return undefined;
  };
  if (type === 'moderation') {
    if (typeof config.model !== 'string' || config.model.trim() === '')
      return 'moderation policy requires config.model';
    if (config.mode !== undefined && config.mode !== 'moderations' && config.mode !== 'llama_guard')
      return 'config.mode must be "moderations" or "llama_guard"';
    if (config.thresholds !== undefined) {
      if (!isObject(config.thresholds)) return 'config.thresholds must be an object';
      for (const [name, value] of Object.entries(config.thresholds))
        if (typeof value !== 'number' || value < 0 || value > 1)
          return `config.thresholds.${name} must be a number between 0 and 1`;
    }
    return checkCommon(config, 'config.');
  }
  if (type === 'prompt_injection' && config.classifier !== undefined) {
    const c = config.classifier;
    if (!isObject(c) || typeof c.model !== 'string' || c.model.trim() === '')
      return 'config.classifier requires a model';
    if (
      c.threshold !== undefined &&
      !(typeof c.threshold === 'number' && c.threshold > 0 && c.threshold <= 1)
    )
      return 'config.classifier.threshold must be a number above 0 and at most 1';
    return checkCommon(c, 'config.classifier.');
  }
  return undefined;
}

/** Whether a policy makes a call before it can be evaluated (moderation, a service, a model). */
export function needsCall(policy: Pick<GuardrailPolicy, 'type' | 'config'>): boolean {
  switch (policy.type) {
    case 'moderation':
      return moderationConfig(policy.config) !== undefined;
    case 'prompt_injection':
      return injectionClassifier(policy.config) !== undefined;
    case 'external':
      return externalServiceConfig(policy.config) !== undefined;
    case 'webhook':
      return webhookConfig(policy.config) !== undefined;
    case 'judge':
      return judgeConfig(policy.config) !== undefined;
    case 'topic':
      return topicConfig(policy.config) !== undefined;
    default:
      return false;
  }
}

/** Enabled policies of a stage that need a call before evaluation. */
export function externalPolicies(
  policies: readonly GuardrailPolicy[],
  stage: GuardrailEvalStage,
): GuardrailPolicy[] {
  return policies.filter((p) => p.enabled && stageCovers(p.stage, stage) && needsCall(p));
}

/**
 * The texts the guardrails of a stage look at, one per segment (a message part, a tool result,
 * a string in tool arguments), in the order a verdict's `replacements` refer to.
 */
export function guardrailSegments(
  input: Pick<GuardrailInput, 'stage' | 'request' | 'response'>,
): string[] {
  return targetsFor(input).map((t) => t.get());
}

/** The text the guardrails of a stage look at, joined; what a moderation model is shown. */
export function guardrailText(
  input: Pick<GuardrailInput, 'stage' | 'request' | 'response'>,
): string {
  return guardrailSegments(input)
    .filter((t) => t !== '')
    .join('\n');
}

export interface GuardrailResult {
  blocked?: { policy: GuardrailPolicy; message: string };
  hits: GuardrailHit[];
  /** Number of redacted/replaced matches. */
  redactions: number;
  /** Enabled policies of a type this engine does not know (newer control plane, typo in the DB). */
  unknown: GuardrailPolicy[];
  /** Matched text, only when `collectMatches` is set (live test); secrets are shortened. */
  matches?: string[];
  /** JSON Schema problems of the answer, for `json_schema` policies that failed. */
  schemaErrors?: string[];
  /**
   * Texts a verdict's replacement rewrote (a service that masks, a webhook's `replace`): what each
   * was and what it became, so a stored copy of the request can be rewritten the same way.
   */
  replaced?: { from: string; to: string }[];
}

export interface GuardrailInput {
  /**
   * `request` and `tool_result` read `request`; `response` and `tool_call` read `response`. The
   * tool stages (card 39.3) see only tool results and tool-call arguments.
   */
  stage: GuardrailEvalStage;
  request?: CanonicalRequest;
  response?: CanonicalResponse;
  estimatedInputTokens?: number;
  /** Collect the matched text into `result.matches` (the panel's live test). */
  collectMatches?: boolean;
  /**
   * Verdicts of the model calls, by policy id. A policy that needs one and has none (the panel's
   * live test, which makes no calls) is evaluated without it.
   */
  external?: ReadonlyMap<string, ExternalVerdict>;
}

interface Target {
  get: () => string;
  set: (value: string) => void;
}

function requestTargets(request: CanonicalRequest): Target[] {
  const out: Target[] = [];
  request.system.forEach((part, i) => {
    out.push({
      get: () => part.text,
      set: (value) => {
        const next = request.system[i];
        if (next) next.text = value;
      },
    });
  });
  request.messages.forEach((message) => {
    message.content.forEach((part, i) => {
      if (part.type === 'text')
        out.push({
          get: () => part.text,
          set: (value) => {
            const next = message.content[i];
            if (next?.type === 'text') next.text = value;
          },
        });
      // Tool output is prompt text too (file contents, command output): it is checked and
      // redacted like a user message.
      else if (part.type === 'tool_result')
        part.content.forEach((inner) => {
          if (inner.type === 'text')
            out.push({
              get: () => inner.text,
              set: (value) => {
                inner.text = value;
              },
            });
        });
    });
  });
  return out;
}

/** Text of the tool results in a request: what tools returned, about to reach the model. */
function toolResultTargets(request: CanonicalRequest): Target[] {
  const out: Target[] = [];
  for (const message of request.messages)
    for (const part of message.content)
      if (part.type === 'tool_result')
        for (const inner of part.content)
          if (inner.type === 'text')
            out.push({
              get: () => inner.text,
              set: (value) => {
                inner.text = value;
              },
            });
  return out;
}

/** Deepest nesting of tool arguments walked; anything deeper is checked as raw JSON. */
const MAX_ARGUMENT_DEPTH = 32;

/** Sets an own property, even one named `__proto__` (JSON can carry any key). */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Renames a key of `target` in place, keeping the order of its keys; a name that is taken gets a
 * suffix (`_2`, `_3`, …), so two keys redacted alike stay two keys. Returns the name used.
 */
function renameKey(target: Record<string, unknown>, from: string, to: string): string {
  let name = to;
  for (let n = 2; Object.hasOwn(target, name); n++) name = `${to}_${String(n)}`;
  const entries = Object.entries(target);
  for (const [key] of entries) Reflect.deleteProperty(target, key);
  for (const [key, value] of entries) defineOwn(target, key === from ? name : key, value);
  return name;
}

/**
 * What the guardrails of a tool stage see in tool arguments: every string, every number (as its
 * JSON text, so `{"card": 4111111111111111}` is read like the string) and every object key. A
 * redaction rewrites the value or renames the key (a redacted number becomes a string) and
 * serializes the arguments again, so they stay valid JSON. Arguments that are not JSON (a model
 * cut off mid-call) are one raw string.
 */
export function argumentTargets(
  read: () => string,
  write: (value: string) => void,
): { get: () => string; set: (value: string) => void }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(read());
  } catch {
    return [{ get: read, set: write }];
  }
  const out: Target[] = [];
  const state = { tooDeep: false };
  const root = { value: parsed };
  const serialize = () => {
    write(JSON.stringify(root.value));
  };
  const walk = (get: () => unknown, set: (value: unknown) => void, depth: number) => {
    const value = get();
    if (typeof value === 'string') {
      out.push({
        get: () => get() as string,
        set: (next) => {
          set(next);
          serialize();
        },
      });
      return;
    }
    if (typeof value === 'number') {
      const text = JSON.stringify(value);
      out.push({
        get: () => {
          const now = get();
          return typeof now === 'number' ? JSON.stringify(now) : String(now);
        },
        set: (next) => {
          if (next === text) return;
          set(next);
          serialize();
        },
      });
      return;
    }
    if (depth > MAX_ARGUMENT_DEPTH) {
      state.tooDeep = true;
      return;
    }
    if (Array.isArray(value))
      value.forEach((_, i) => {
        walk(
          () => value[i] as unknown,
          (next) => {
            value[i] = next;
          },
          depth + 1,
        );
      });
    else if (isObject(value))
      for (const key of Object.keys(value)) {
        // The key itself, then its value; a renamed key keeps its value reachable.
        const slot = { key };
        out.push({
          get: () => slot.key,
          set: (next) => {
            if (next === slot.key) return;
            slot.key = renameKey(value, slot.key, next);
            serialize();
          },
        });
        walk(
          () => value[slot.key],
          (next) => {
            defineOwn(value, slot.key, next);
          },
          depth + 1,
        );
      }
  };
  walk(
    () => root.value,
    (next) => {
      root.value = next;
    },
    0,
  );
  if (state.tooDeep) return [{ get: read, set: write }];
  return out;
}

/** Strings in the arguments of the tool calls an answer asks for. */
function toolCallTargets(response: CanonicalResponse): Target[] {
  return response.content.flatMap((part) =>
    part.type === 'tool_call'
      ? argumentTargets(
          () => part.arguments,
          (value) => {
            part.arguments = value;
          },
        )
      : [],
  );
}

function targetsFor(input: Pick<GuardrailInput, 'stage' | 'request' | 'response'>): Target[] {
  switch (input.stage) {
    case 'request':
      return input.request ? requestTargets(input.request) : [];
    case 'response':
      return input.response ? responseTargets(input.response) : [];
    case 'tool_call':
      return input.response ? toolCallTargets(input.response) : [];
    case 'tool_result':
      return input.request ? toolResultTargets(input.request) : [];
  }
}

function responseTargets(response: CanonicalResponse): Target[] {
  return response.content.flatMap((part, i) =>
    part.type === 'text'
      ? [
          {
            get: () => part.text,
            set: (value: string) => {
              const next = response.content[i];
              if (next?.type === 'text') next.text = value;
            },
          },
        ]
      : [],
  );
}

/** Runs `re` over `text`; counts the matches that pass `valid`, and redacts them when asked. */
function scan(
  re: RegExp,
  text: string,
  opts: { valid?: (match: string) => boolean; redact: boolean; found?: string[]; mask?: boolean },
): { count: number; text: string } {
  re.lastIndex = 0;
  let count = 0;
  let seen = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0] === '') {
      re.lastIndex += 1;
    } else if (!opts.valid || opts.valid(match[0])) {
      count += 1;
      if (opts.found && opts.found.length < 50)
        opts.found.push(opts.mask ? `${match[0].slice(0, 8)}…` : match[0]);
    }
    if (re.lastIndex === 0 || ++seen > 10_000) break;
  }
  if (count === 0 || !opts.redact) return { count, text };
  re.lastIndex = 0;
  const redacted = text.replace(re, (m) =>
    m !== '' && (!opts.valid || opts.valid(m)) ? '[REDACTED]' : m,
  );
  return { count, text: redacted };
}

function keywordTerms(config: Record<string, unknown>): string[] {
  const raw = Array.isArray(config.terms)
    ? config.terms.map(String)
    : str(config.terms, '').split(',');
  return raw.map((t) => t.trim()).filter(Boolean);
}

/** The regexes a text-matching policy runs, with their validator; empty for other types. */
function matchersFor(
  policy: GuardrailPolicy,
): { re: RegExp; valid?: (m: string) => boolean; mask?: boolean }[] {
  switch (policy.type) {
    case 'regex': {
      const re = compile(str(policy.config.pattern, ''), str(policy.config.flags, 'g'));
      return re ? [{ re }] : [];
    }
    case 'pii': {
      const kind = str(policy.config.type, 'email');
      const re = PII_PATTERNS[kind];
      const valid = PII_VALIDATORS[kind];
      return re ? [{ re, ...(valid ? { valid } : {}) }] : [];
    }
    case 'secret':
      return SECRET_PATTERNS.map(({ regex }) => ({ re: regex, mask: true }));
    case 'keyword': {
      const flags = policy.config.caseSensitive === true ? 'g' : 'gi';
      return keywordTerms(policy.config).flatMap((term) => {
        const re = compile(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
        return re ? [{ re }] : [];
      });
    }
    default:
      return [];
  }
}

/**
 * Applies every enabled policy for the stage in order. A blocking policy stops evaluation and
 * returns the client-facing message; redaction rewrites the canonical text in place.
 */
export function evaluateGuardrails(
  policies: readonly GuardrailPolicy[],
  input: GuardrailInput,
): GuardrailResult {
  const result: GuardrailResult = { hits: [], redactions: 0, unknown: [] };
  if (input.collectMatches) result.matches = [];
  const targets = targetsFor(input);

  const hit = (policy: GuardrailPolicy, matches: number, defaultMessage: string): boolean => {
    const monitor = policy.mode === 'monitor';
    result.hits.push({
      policyId: policy.id,
      name: policy.name,
      type: policy.type,
      action: policy.action,
      matches,
      ...(monitor ? { monitor: true } : {}),
    });
    // Monitor mode (card 39.4): the hit is recorded, the request goes on unchanged.
    if (policy.action !== 'block' || monitor) return false;
    result.blocked = { policy, message: policy.message ?? defaultMessage };
    return true;
  };
  const byName = (policy: GuardrailPolicy) => `Request blocked by guardrail '${policy.name}'`;

  for (const policy of policies) {
    if (!policy.enabled) continue;
    if (!stageCovers(policy.stage, input.stage)) continue;
    if (!ENFORCED_GUARDRAIL_TYPES.has(policy.type)) {
      result.unknown.push(policy);
      continue;
    }

    if (policy.type === 'max_input_tokens') {
      if (input.stage !== 'request') continue;
      const max = Number(policy.config.maxTokens ?? 0);
      const used = input.estimatedInputTokens ?? 0;
      if (
        max > 0 &&
        used > max &&
        hit(policy, used, `Request exceeds the guardrail limit of ${String(max)} input tokens`)
      )
        return result;
      continue;
    }

    if (policy.type === 'json_schema') {
      // Only an answer has a shape to check; on the request side the policy does nothing.
      if (input.stage !== 'response') continue;
      const answer = targets.map((t) => t.get()).join('');
      const parsed = parseJsonAnswer(answer);
      const errors = parsed.ok
        ? validateJsonSchema(parsed.value, policy.config.schema ?? true)
        : ['$: the answer is not valid JSON'];
      if (errors.length === 0) continue;
      result.schemaErrors = [...(result.schemaErrors ?? []), ...errors];
      // Redacting a malformed document has no meaning: `redact` records the hit like `flag`.
      if (
        hit(
          policy,
          errors.length,
          'Response blocked: the answer does not match the required schema',
        )
      )
        return result;
      continue;
    }

    if (VERDICT_TYPES.has(policy.type)) {
      // In traffic (verdicts given) a missing one means the call never happened: unavailable, so
      // `failMode` decides. The live test passes no verdicts and only shows the static part.
      const verdict =
        input.external?.get(policy.id) ??
        (input.external ? { flagged: false, unavailable: true } : undefined);
      if (!verdict) continue;
      if (verdict.unavailable) {
        // Fail-closed: no verdict means no pass. `flag` still only records it.
        if (
          failsClosed(serviceFailMode(policy.type, policy.config), policy, verdict) &&
          hit(policy, 1, UNAVAILABLE_MESSAGE[policy.type] ?? 'Blocked: a guardrail is unavailable')
        )
          return result;
        continue;
      }
      if (!verdict.flagged) continue;
      if (result.matches && verdict.categories) result.matches.push(...verdict.categories);
      // A replacement (a webhook's answer, a masking service) rewrites the text it covers unless
      // the policy only flags or monitors; it is not a block. A service policy set to `block`
      // blocks on what the service found, masked or not: its action is honoured. (A webhook's
      // `replace` is the customer's own decision, applied with `block` and `redact` alike.)
      const blocksOnFinding = policy.type === 'external' && enforcedAction(policy) === 'block';
      if (verdict.replacements && REPLACING_TYPES.has(policy.type) && !blocksOnFinding) {
        let replaced = 0;
        if (enforcedAction(policy) !== 'flag')
          verdict.replacements.forEach((value, i) => {
            const target = targets[i];
            if (value === undefined || !target || target.get() === value) return;
            (result.replaced ??= []).push({ from: target.get(), to: value });
            target.set(value);
            replaced += 1;
          });
        result.redactions += replaced;
        result.hits.push({
          policyId: policy.id,
          name: policy.name,
          type: policy.type,
          action: policy.action === 'flag' ? 'flag' : 'redact',
          matches: Math.max(1, replaced),
          ...(policy.mode === 'monitor' ? { monitor: true } : {}),
        });
        continue;
      }
      // Redacting a judgement on the whole text has no meaning: `redact` records it like `flag`.
      if (
        hit(
          policy,
          Math.max(1, verdict.categories?.length ?? 0),
          BLOCKED_MESSAGE[policy.type] ?? byName(policy),
        )
      ) {
        // The service's own words (a webhook's `message`) explain the block best.
        if (verdict.message && result.blocked) result.blocked.message = verdict.message;
        return result;
      }
      continue;
    }

    if (policy.type === 'prompt_injection') {
      let score = 0;
      const verdict =
        input.external?.get(policy.id) ??
        (input.external && injectionClassifier(policy.config)
          ? { flagged: false, unavailable: true }
          : undefined);
      if (verdict?.flagged) {
        score += 2;
        if (result.matches) result.matches.push('classifier');
      } else if (
        verdict?.unavailable &&
        failsClosed(injectionClassifier(policy.config)?.failMode, policy, verdict)
      ) {
        if (hit(policy, 1, 'Blocked: the prompt-injection check is unavailable, try again shortly'))
          return result;
        continue;
      }
      for (const target of targets) {
        const text = target.get();
        for (const rule of INJECTION_PATTERNS) {
          const found = rule.regex.exec(text);
          if (!found) continue;
          score += rule.weight;
          if (result.matches && result.matches.length < 50) result.matches.push(found[0]);
        }
      }
      if (score >= 2 && hit(policy, score, 'Request blocked: possible prompt injection'))
        return result;
      continue;
    }

    // Text matchers: regex, pii, secret, keyword.
    const matchers = matchersFor(policy);
    if (matchers.length === 0) continue;
    const redact = enforcedAction(policy) === 'redact';
    let total = 0;
    for (const target of targets) {
      let text = target.get();
      let changed = false;
      for (const m of matchers) {
        const scanned = scan(m.re, text, {
          redact,
          ...(m.valid ? { valid: m.valid } : {}),
          ...(m.mask ? { mask: true } : {}),
          ...(result.matches ? { found: result.matches } : {}),
        });
        if (scanned.count === 0) continue;
        total += scanned.count;
        if (scanned.text !== text) {
          text = scanned.text;
          changed = true;
        }
      }
      if (changed) target.set(text);
    }
    if (total === 0) continue;
    if (redact) result.redactions += total;
    if (hit(policy, total, byName(policy))) return result;
  }
  return result;
}

/** Matchers that mask credentials in stored bodies whatever the policies say (card 24.1). */
const STORAGE_SECRET_MATCHERS = SECRET_PATTERNS.map(({ regex }) => ({ re: regex }));

/**
 * Masks, in every string of a JSON value, what the stage's `redact` policies would mask in live
 * traffic (card 24.1): request bodies are stored only after this. Credentials (the `secret`
 * patterns) are masked always, whatever the policies say. Returns a new value; the input is not
 * modified.
 */
export function redactForStorage(
  policies: readonly GuardrailPolicy[],
  value: unknown,
  stage: 'request' | 'response',
): { value: unknown; redactions: number } {
  const matchers: { re: RegExp; valid?: (m: string) => boolean }[] = [
    ...policies
      .filter(
        (p) =>
          p.enabled &&
          enforcedAction(p) === 'redact' &&
          stageCovers(p.stage, stage) &&
          p.type !== 'secret',
      )
      .flatMap((p) => matchersFor(p)),
    ...STORAGE_SECRET_MATCHERS,
  ];
  let redactions = 0;
  const mask = (text: string): string => {
    let out = text;
    for (const m of matchers) {
      const scanned = scan(m.re, out, { redact: true, ...(m.valid ? { valid: m.valid } : {}) });
      if (scanned.count === 0) continue;
      redactions += scanned.count;
      out = scanned.text;
    }
    return out;
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') return mask(node);
    // Deeper than any real request: replaced rather than stored unchecked.
    if (depth > 64) return '[TOO DEEP]';
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    if (node !== null && typeof node === 'object')
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v, depth + 1)]),
      );
    return node;
  };
  const out = walk(value, 0);
  return { value: out, redactions };
}

const ACTION_RANK: Readonly<Record<GuardrailPolicy['action'], number>> = {
  flag: 0,
  redact: 1,
  block: 2,
};

/**
 * A baseline policy as an organization's stricter copy of it says (card 39.4): everything the
 * baseline says now (type, configuration, stage, whether it is enabled, its secret), with the
 * stronger of the two actions, enforced when either of the two enforces. The copy can only ever
 * add strictness: a copy older than the baseline (one a config rollback brought back, or one made
 * before the operator changed the baseline) never replaces what the baseline says now.
 */
export function tightenedBaseline(
  baseline: GuardrailPolicy,
  copy: Pick<GuardrailPolicy, 'organizationId' | 'action' | 'mode'>,
): GuardrailPolicy {
  const { baseline: _baseline, mode: _mode, ...fields } = baseline;
  const enforced = baseline.mode !== 'monitor' || copy.mode !== 'monitor';
  return {
    ...fields,
    organizationId: copy.organizationId,
    baselineOf: baseline.id,
    action: ACTION_RANK[copy.action] > ACTION_RANK[baseline.action] ? copy.action : baseline.action,
    ...(enforced ? {} : { mode: 'monitor' as const }),
  };
}

/**
 * Policies that apply to a request: the platform baseline (card 39.4) first, then those of the
 * key's organization, minus the ones narrowed to another project or another virtual key. An
 * organization's stricter copy of a baseline policy (`baselineOf`) takes the baseline's place,
 * merged with the baseline as it is now (`tightenedBaseline`); a copy of a baseline that no longer
 * exists applies nothing.
 */
export function policiesFor(
  policies: readonly GuardrailPolicy[],
  key: { id: string; organizationId: string; projectId: string },
): GuardrailPolicy[] {
  const own = (policy: GuardrailPolicy) =>
    policy.organizationId === key.organizationId &&
    (policy.projectId === undefined || policy.projectId === key.projectId) &&
    (policy.virtualKeyId === undefined || policy.virtualKeyId === key.id);
  const baseline: GuardrailPolicy[] = [];
  const rest: GuardrailPolicy[] = [];
  let copies: Map<string, GuardrailPolicy> | undefined;
  for (const policy of policies) {
    if (policy.baseline) baseline.push(policy);
    else if (policy.baselineOf !== undefined) {
      if (policy.organizationId !== key.organizationId) continue;
      const seen = copies?.get(policy.baselineOf);
      // Two copies of one baseline (a hand-edited image): the strictest of them.
      (copies ??= new Map()).set(
        policy.baselineOf,
        seen ? tightenedBaseline(policy, seen) : policy,
      );
    } else if (own(policy)) rest.push(policy);
  }
  if (baseline.length === 0) return rest;
  const applied = copies
    ? baseline.map((base) => {
        const copy = copies.get(base.id);
        return copy ? tightenedBaseline(base, copy) : base;
      })
    : baseline;
  return [...applied, ...rest];
}

/** Result of evaluating one policy on a sample text (the panel's live test). */
export interface GuardrailPreview {
  blocked: boolean;
  /** True when the policy hit (any action). */
  hit: boolean;
  matches: string[];
  redacted: boolean;
  redactedText: string;
  estimatedTokens?: number;
  /** `json_schema`: whether the sample parses and conforms. */
  valid?: boolean;
  schemaErrors?: string[];
  /**
   * The policy also asks a model (moderation, or the injection classifier); the live test makes
   * no model calls, so that part is only judged on real traffic.
   */
  needsModelCall?: boolean;
}

/**
 * Evaluates a single policy on `text` exactly as the gateway would: the text is the user message
 * of a request, or the answer for `json_schema` (which only applies to responses).
 */
export function previewGuardrailText(
  policy: Pick<GuardrailPolicy, 'type' | 'config' | 'action'> & { message?: string },
  text: string,
  countTokens: (req: CanonicalRequest) => number,
): GuardrailPreview {
  const full: GuardrailPolicy = {
    id: 'preview',
    organizationId: 'preview',
    name: 'preview',
    enabled: true,
    stage: 'both',
    type: policy.type,
    config: policy.config,
    action: policy.action,
    ...(policy.message ? { message: policy.message } : {}),
  };
  if (policy.type === 'json_schema') {
    const response: CanonicalResponse = {
      id: 'preview',
      model: 'preview',
      content: [{ type: 'text', text }],
      finishReason: 'stop',
      created: 0,
    };
    const result = evaluateGuardrails([full], {
      stage: 'response',
      response,
      collectMatches: true,
    });
    return {
      blocked: result.blocked !== undefined,
      hit: result.hits.length > 0,
      matches: [],
      redacted: false,
      redactedText: text,
      valid: result.hits.length === 0,
      ...(result.schemaErrors ? { schemaErrors: result.schemaErrors } : {}),
    };
  }
  const request: CanonicalRequest = {
    inboundApi: 'openai.chat',
    model: 'preview',
    system: [],
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    stream: false,
  };
  const estimatedInputTokens = countTokens(request);
  const result = evaluateGuardrails([full], {
    stage: 'request',
    request,
    estimatedInputTokens,
    collectMatches: true,
  });
  const part = request.messages[0]?.content[0];
  const after = part?.type === 'text' ? part.text : text;
  return {
    blocked: result.blocked !== undefined,
    hit: result.hits.length > 0,
    matches: result.matches ?? [],
    redacted: result.redactions > 0,
    redactedText: after,
    ...(policy.type === 'max_input_tokens' ? { estimatedTokens: estimatedInputTokens } : {}),
    ...(externalPolicies([full], 'request').length > 0 ? { needsModelCall: true } : {}),
  };
}
