/**
 * MCP protocol versions and their per-request rules (card 38.3).
 *
 * The gateway is a dual-era server and a dual-era client:
 *
 * - Modern (2026-07-28): no `initialize` handshake. Every request carries its protocol version,
 *   client capabilities and client info in `params._meta`, mirrored into the `MCP-Protocol-Version`,
 *   `Mcp-Method` and `Mcp-Name` HTTP headers. Results carry `resultType`; the server identifies
 *   itself in each result's `_meta`; list and read results carry `ttlMs` and `cacheScope`.
 * - Legacy (2025-11-25 and earlier): an `initialize` handshake. The gateway stays stateless here
 *   too: what the handshake negotiated (version and client capabilities) is sealed with MASTER_KEY
 *   into the `Mcp-Session-Id` it returns, and read back from every later request.
 *
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28/changelog
 */
import type { Keyring } from '@dirouter/shared';
import { decrypt, encrypt } from '@dirouter/shared';

export const MODERN_PROTOCOL = '2026-07-28';
/** Newest first; `initialize` picks the client's version when listed, else the newest. */
export const LEGACY_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MODERN_PROTOCOLS = [MODERN_PROTOCOL];
export const SUPPORTED_PROTOCOLS = [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS];
/** A legacy request without `MCP-Protocol-Version` (spec: treat it as 2025-03-26). */
const DEFAULT_LEGACY = '2025-03-26';

export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  logLevel: 'io.modelcontextprotocol/logLevel',
} as const;

export const ERRORS = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  /** 2025-11-25 and earlier; 2026-07-28 uses -32602. */
  resourceNotFoundLegacy: -32002,
  headerMismatch: -32020,
  missingCapability: -32021,
  unsupportedVersion: -32022,
  /** 2025-11-25 only: the client must open a URL first. */
  urlElicitationRequired: -32042,
} as const;

export const SERVER_INFO = { name: 'DiRouter MCP gateway', version: '1.2.0' };

/** Methods whose modern results are `CacheableResult`s. */
const CACHEABLE = new Set([
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);
/** Methods that may answer with an `InputRequiredResult` (MRTR) and carry `Mcp-Name`. */
export const NAMED_METHODS = new Set(['tools/call', 'resources/read', 'prompts/get']);

export interface ClientCapabilities {
  elicitation?: { form?: object; url?: object } & Record<string, unknown>;
  sampling?: Record<string, unknown>;
  roots?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ClientProtocol {
  era: 'modern' | 'legacy';
  version: string;
  capabilities: ClientCapabilities;
  clientInfo?: { name?: string; version?: string } | undefined;
}

/** A request the gateway refuses before dispatch, with the HTTP status the spec asks for. */
export class ProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Headers = Record<string, string | string[] | undefined>;
const header = (headers: Headers, name: string): string | undefined => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const SENTINEL = /^=\?base64\?(.*)\?=$/;
const PLAIN_HEADER = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/** A header value as the transport spec encodes it: plain ASCII, else the Base64 sentinel. */
export function encodeHeaderValue(value: string): string {
  if (value === '' || (PLAIN_HEADER.test(value) && !SENTINEL.test(value))) return value;
  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** The reverse of `encodeHeaderValue`; undefined for a malformed sentinel. */
export function decodeHeaderValue(value: string): string | undefined {
  const match = SENTINEL.exec(value);
  if (!match) return value;
  const encoded = match[1] ?? '';
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return undefined;
  return Buffer.from(encoded, 'base64').toString('utf8');
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `Mcp-Name` source value of a request: `params.name` or `params.uri`. */
export function nameOf(method: string, params: Record<string, unknown> | undefined): string {
  if (method === 'resources/read') return typeof params?.uri === 'string' ? params.uri : '';
  return typeof params?.name === 'string' ? params.name : '';
}

/** Capabilities a legacy session sealed into its id; read from every later request. */
interface LegacySession {
  v: string;
  c: ClientCapabilities;
  k: string;
}
const SESSION_PREFIX = 'drs.';
const SESSION_AAD = 'mcp-legacy-session';

export function sealSession(
  keyring: Keyring,
  keyId: string,
  version: string,
  caps: unknown,
): string {
  const session: LegacySession = { v: version, c: interactiveCapabilities(caps), k: keyId };
  return SESSION_PREFIX + encrypt(keyring, JSON.stringify(session), SESSION_AAD);
}

function openSession(
  keyring: Keyring,
  keyId: string,
  value: string | undefined,
): LegacySession | undefined {
  if (!value?.startsWith(SESSION_PREFIX)) return undefined;
  try {
    const session = JSON.parse(
      decrypt(keyring, value.slice(SESSION_PREFIX.length), SESSION_AAD),
    ) as LegacySession;
    // A session id is bound to the key that opened it.
    return session.k === keyId ? session : undefined;
  } catch {
    return undefined;
  }
}

/** Only what the gateway can relay: elicitation, sampling and roots. */
export function interactiveCapabilities(caps: unknown): ClientCapabilities {
  if (!isObject(caps)) return {};
  const out: ClientCapabilities = {};
  if (isObject(caps.elicitation)) out.elicitation = caps.elicitation;
  if (isObject(caps.sampling)) out.sampling = caps.sampling;
  if (isObject(caps.roots)) out.roots = caps.roots;
  return out;
}

/**
 * The era, version and capabilities of one incoming message, validated as the transport spec
 * requires for modern requests (headers mirror the body, required `_meta` present).
 */
export function clientProtocol(
  message: { method?: unknown; params?: Record<string, unknown> | undefined },
  headers: Headers,
  keyring: Keyring,
  keyId: string,
): ClientProtocol {
  const method = typeof message.method === 'string' ? message.method : '';
  const meta = isObject(message.params?._meta) ? message.params._meta : undefined;
  const headerVersion = header(headers, 'mcp-protocol-version');
  const metaVersion = meta?.[META.protocolVersion];
  const modern =
    method !== 'initialize' &&
    (metaVersion !== undefined ||
      (headerVersion !== undefined && !LEGACY_PROTOCOLS.includes(headerVersion)));
  if (!modern) {
    const session = openSession(keyring, keyId, header(headers, 'mcp-session-id'));
    const version =
      session?.v ??
      (headerVersion && LEGACY_PROTOCOLS.includes(headerVersion) ? headerVersion : DEFAULT_LEGACY);
    return { era: 'legacy', version, capabilities: session?.c ?? {} };
  }
  if (typeof metaVersion !== 'string')
    throw new ProtocolError(400, ERRORS.invalidParams, `Missing _meta["${META.protocolVersion}"]`);
  if (!MODERN_PROTOCOLS.includes(metaVersion))
    throw new ProtocolError(400, ERRORS.unsupportedVersion, 'Unsupported protocol version', {
      supported: SUPPORTED_PROTOCOLS,
      requested: metaVersion,
    });
  if (headerVersion !== metaVersion)
    throw new ProtocolError(
      400,
      ERRORS.headerMismatch,
      `Header mismatch: MCP-Protocol-Version header value '${headerVersion ?? ''}' does not match body value '${metaVersion}'`,
    );
  const methodHeader = header(headers, 'mcp-method');
  if (methodHeader !== method)
    throw new ProtocolError(
      400,
      ERRORS.headerMismatch,
      `Header mismatch: Mcp-Method header value '${methodHeader ?? ''}' does not match body value '${method}'`,
    );
  if (NAMED_METHODS.has(method)) {
    const raw = header(headers, 'mcp-name');
    const decoded = raw === undefined ? undefined : decodeHeaderValue(raw);
    const expected = nameOf(method, message.params);
    if (decoded !== expected)
      throw new ProtocolError(
        400,
        ERRORS.headerMismatch,
        `Header mismatch: Mcp-Name header value '${raw ?? ''}' does not match body value '${expected}'`,
      );
  }
  const capabilities = meta?.[META.clientCapabilities];
  if (!isObject(capabilities))
    throw new ProtocolError(
      400,
      ERRORS.invalidParams,
      `Missing _meta["${META.clientCapabilities}"]`,
    );
  const info = meta?.[META.clientInfo];
  return {
    era: 'modern',
    version: metaVersion,
    capabilities,
    clientInfo: isObject(info) ? info : undefined,
  };
}

/** The version `initialize` answers with: the client's when supported, else the newest legacy. */
export function legacyVersionFor(requested: unknown): string {
  return typeof requested === 'string' && LEGACY_PROTOCOLS.includes(requested)
    ? requested
    : (LEGACY_PROTOCOLS[0] ?? DEFAULT_LEGACY);
}

/** Cache hints of list and read results: per caller, never for shared intermediaries. */
export const CACHE_TTL_MS = 60_000;

/** Adds what a modern result must carry; legacy results go out as they are. */
export function finishResult(
  protocol: ClientProtocol,
  method: string,
  result: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = isObject(result) ? { ...result } : {};
  if (protocol.era !== 'modern') {
    // Fields an older client does not know.
    delete out.resultType;
    delete out.ttlMs;
    delete out.cacheScope;
    return out;
  }
  out.resultType ??= 'complete';
  out._meta = { ...(isObject(out._meta) ? out._meta : {}), [META.serverInfo]: SERVER_INFO };
  if (CACHEABLE.has(method) && out.resultType === 'complete') {
    out.ttlMs = typeof out.ttlMs === 'number' ? Math.min(out.ttlMs, CACHE_TTL_MS) : CACHE_TTL_MS;
    // Lists and reads depend on the caller's key: never cache them in a shared intermediary.
    out.cacheScope = 'private';
  }
  return out;
}

/** Error codes renumbered in 2026-07-28: resource not found is Invalid Params now. */
export function finishErrorCode(protocol: ClientProtocol, code: number): number {
  if (protocol.era !== 'modern') return code;
  if (code === ERRORS.resourceNotFoundLegacy) return ERRORS.invalidParams;
  // 2025-11-25's "URL elicitation required" is not a 2026-07-28 code.
  if (code === ERRORS.urlElicitationRequired) return -32603;
  return code;
}

/** HTTP status of a modern JSON-RPC error answer (legacy answers are always 200). */
export function errorStatus(protocol: ClientProtocol, code: number): number {
  if (protocol.era !== 'modern') return 200;
  if (code === ERRORS.methodNotFound) return 404;
  if (
    code === ERRORS.headerMismatch ||
    code === ERRORS.missingCapability ||
    code === ERRORS.unsupportedVersion
  )
    return 400;
  return 200;
}

// ───────────── x-mcp-header (tool parameters mirrored into headers) ─────────────

export interface ParamHeader {
  name: string;
  path: string[];
  type: 'string' | 'integer' | 'boolean';
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function countAnnotations(node: unknown): number {
  if (Array.isArray(node)) return node.reduce<number>((n, item) => n + countAnnotations(item), 0);
  if (!isObject(node)) return 0;
  let count = 'x-mcp-header' in node ? 1 : 0;
  for (const value of Object.values(node)) count += countAnnotations(value);
  return count;
}

/**
 * The `x-mcp-header` annotations of a tool's input schema, or an error when they break the
 * constraints of the transport spec (such a tool must not be offered).
 */
export function paramHeaders(
  schema: unknown,
): { ok: true; headers: ParamHeader[] } | { ok: false; reason: string } {
  const headers: ParamHeader[] = [];
  const walk = (node: Record<string, unknown>, path: string[]): string | undefined => {
    const properties = node.properties;
    if (!isObject(properties)) return undefined;
    for (const [key, child] of Object.entries(properties)) {
      if (!isObject(child)) continue;
      const annotation = child['x-mcp-header'];
      if (annotation !== undefined) {
        if (typeof annotation !== 'string' || !TOKEN.test(annotation))
          return `invalid x-mcp-header on ${[...path, key].join('.')}`;
        const type = child.type;
        if (type !== 'string' && type !== 'integer' && type !== 'boolean')
          return `x-mcp-header on ${[...path, key].join('.')} needs a string, integer or boolean`;
        if (headers.some((h) => h.name.toLowerCase() === annotation.toLowerCase()))
          return `duplicate x-mcp-header ${annotation}`;
        headers.push({ name: annotation, path: [...path, key], type });
      }
      const nested = walk(child, [...path, key]);
      if (nested) return nested;
    }
    return undefined;
  };
  if (!isObject(schema)) return { ok: true, headers };
  const error = walk(schema, []);
  if (error) return { ok: false, reason: error };
  // An annotation reachable only through items, composition keywords or $ref is invalid.
  if (countAnnotations(schema) !== headers.length)
    return { ok: false, reason: 'x-mcp-header outside a plain properties chain' };
  return { ok: true, headers };
}

/** `Mcp-Param-*` headers for a call, from the tool's annotations; values that cannot go are left out. */
export function paramHeaderValues(
  annotations: ParamHeader[],
  args: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const annotation of annotations) {
    let value: unknown = args;
    for (const key of annotation.path) value = isObject(value) ? value[key] : undefined;
    if (value === undefined || value === null) continue;
    let text: string;
    if (typeof value === 'string') text = value;
    else if (typeof value === 'boolean') text = value ? 'true' : 'false';
    else if (typeof value === 'number' && Number.isSafeInteger(value)) text = String(value);
    else continue;
    out[`mcp-param-${annotation.name.toLowerCase()}`] = encodeHeaderValue(text);
  }
  return out;
}

/** Drops tools whose `x-mcp-header` annotations are invalid, as a conforming client must. */
export function withoutInvalidTools<T extends { inputSchema?: unknown }>(
  tools: T[],
  onRejected?: (tool: T, reason: string) => void,
): T[] {
  return tools.filter((tool) => {
    const check = paramHeaders(tool.inputSchema);
    if (!check.ok) onRejected?.(tool, check.reason);
    return check.ok;
  });
}

/**
 * Checks the `Mcp-Param-*` headers of a modern `tools/call` against the arguments: every annotated
 * value present in the body must be in a matching header. Unknown `Mcp-Param-*` headers are left
 * alone (an intermediary forwards what it does not recognize).
 */
export function checkParamHeaders(
  annotations: ParamHeader[],
  args: Record<string, unknown>,
  headers: Headers,
): void {
  const expected = paramHeaderValues(annotations, args);
  for (const annotation of annotations) {
    const name = `mcp-param-${annotation.name.toLowerCase()}`;
    const given = header(headers, name);
    const want = expected[name];
    if (want === undefined) continue;
    const decodedGiven = given === undefined ? undefined : decodeHeaderValue(given);
    const decodedWant = decodeHeaderValue(want);
    const same =
      decodedGiven !== undefined &&
      (annotation.type === 'integer'
        ? Number(decodedGiven) === Number(decodedWant)
        : decodedGiven === decodedWant);
    if (!same)
      throw new ProtocolError(
        400,
        ERRORS.headerMismatch,
        `Header mismatch: Mcp-Param-${annotation.name} does not match the arguments`,
      );
  }
}

// ───────────── server/discover ─────────────

export function discoverResult(capabilities: Record<string, unknown>, instructions: string) {
  return {
    supportedVersions: SUPPORTED_PROTOCOLS,
    capabilities,
    instructions,
  };
}
