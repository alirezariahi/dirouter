/**
 * Client side of an upstream MCP server (card 20.1), for both HTTP transports:
 *
 * - Streamable HTTP (2025-03-26 and later): every message is a POST; the answer is JSON or an SSE
 *   stream carrying the response. The server may issue an `Mcp-Session-Id` at initialization, which
 *   is then sent on every request; a 404 means the session expired and the client starts again.
 * - HTTP+SSE (2024-11-05): a long-lived GET stream first announces a POST endpoint (`endpoint`
 *   event); requests are POSTed there and their responses arrive on the stream.
 *
 * Card 38.3: the client is dual-era. Over Streamable HTTP it first sends `server/discover` the
 * modern way (2026-07-28: `_meta` and `Mcp-*` headers on every request, no handshake); a server that
 * answers it, or answers with a modern error, is spoken to statelessly from then on. Anything else
 * is a legacy server and gets the `initialize` handshake (2025-11-25 down to 2024-11-05).
 *
 * Input the server needs from the caller (elicitation, sampling, roots) is asked through the call's
 * context (see elicitation.ts): a legacy server's request on the SSE stream of the call is answered
 * by a POSTed response, a modern server's `input_required` result by a retry with
 * `inputResponses`, unless the caller is modern too and gets that result as it is.
 *
 * One connection is kept per server (and, for per-user OAuth, per user) and gateway replica, and
 * initialized lazily.
 */
import { type Logger, OAuthError } from '@dirouter/shared';

import {
  askWithin,
  type CallContext,
  currentCall,
  fromInputResponses,
  INPUT_WAIT_MS,
  type InputAnswers,
  type InputRequests,
  refusal,
  toInputResponses,
} from './elicitation.js';
import {
  encodeHeaderValue,
  interactiveCapabilities,
  LEGACY_PROTOCOLS,
  META,
  MODERN_PROTOCOL,
  MODERN_PROTOCOLS,
  NAMED_METHODS,
  nameOf,
  type ParamHeader,
  paramHeaders,
  paramHeaderValues,
} from './protocol.js';

/** The legacy version the handshake asks for; the server may answer with an older one. */
export const CLIENT_PROTOCOL = LEGACY_PROTOCOLS[0] ?? '2025-11-25';
const CLIENT_INFO = { name: 'dirouter-gateway', version: '1.2.0' };
/** What the gateway can relay to its callers (asked per call; refused when the caller cannot). */
const LEGACY_CAPABILITIES = { elicitation: { form: {}, url: {} }, sampling: {} };
/** Rounds of `input_required` one call may go through. */
const MAX_INPUT_ROUNDS = 10;

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Asks the caller what the server needs, through the tool guardrails of the call when it has them:
 * the requests as they may be shown, the answers as they may go back.
 */
async function askGuarded(
  context: CallContext | undefined,
  requests: InputRequests,
): Promise<InputAnswers> {
  const guard = context?.guard;
  const checked = guard ? await guard.outgoing(requests) : { requests, refused: {} };
  const answers = await askWithin(
    context?.protocol.capabilities ?? {},
    context?.ask,
    checked.requests,
  );
  return { ...checked.refused, ...(guard ? await guard.incoming(answers) : answers) };
}

export class McpUpstreamError extends Error {
  constructor(
    message: string,
    readonly code = -32603,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'McpUpstreamError';
  }
}

/** Bearer tokens for an OAuth-protected server (card 28.1). */
export interface UpstreamAuth {
  token(): Promise<string>;
  /** The server answered 401 to `token`; `challenge` is its `WWW-Authenticate` header. */
  rejected(token: string, challenge: string | null): void;
}

export interface UpstreamTarget {
  url: string;
  transport: 'streamable-http' | 'sse';
  headers: Record<string, string>;
  timeoutMs: number;
  auth?: UpstreamAuth | undefined;
  /**
   * The server's address is tenant-supplied, so every call goes through `tenantFetch` of its
   * organization (SSRF guard, no redirects, card 22.3); never the global fetch.
   */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

/** Reads `data:` payloads of an SSE body one event at a time. */
async function* sseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replace(/\r\n/g, '\n');
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length > 0) yield { event, data: data.join('\n') };
    }
  }
}

/**
 * The timeout of one upstream request: the server's `timeoutMs` until the answer starts and between
 * two events of its stream, but while the server waits for the caller's input (an elicitation or
 * sampling request on the stream) as long as the caller may take to answer (card 38.3).
 */
class Deadline {
  readonly #controller = new AbortController();
  #timer: NodeJS.Timeout | undefined;

  constructor(ms: number) {
    this.arm(ms);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** From now on the request may take `ms` more. */
  arm(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#controller.abort(
        new DOMException('The upstream did not answer in time', 'TimeoutError'),
      );
    }, ms);
    this.#timer.unref();
  }

  clear(): void {
    clearTimeout(this.#timer);
  }
}

interface JsonRpcMessage extends Partial<JsonRpcResponse> {
  method?: string;
  params?: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export class McpUpstream {
  #nextId = 1;
  #session: string | undefined;
  #initialized: Promise<void> | undefined;
  /** Era of the server, found by the first request; `undefined` until then. */
  #era: 'modern' | 'legacy' | undefined;
  /** The legacy version the server agreed to. */
  #version = CLIENT_PROTOCOL;
  /** `x-mcp-header` annotations of the server's tools, learned from its tool lists. */
  readonly #paramHeaders = new Map<string, ParamHeader[]>();
  // HTTP+SSE transport state.
  #postUrl: string | undefined;
  #stream: AbortController | undefined;
  readonly #pending = new Map<string | number, (response: JsonRpcResponse) => void>();

  constructor(
    readonly target: UpstreamTarget,
    private readonly logger: Logger,
  ) {}

  /** Sends a request and returns its result; JSON-RPC errors become McpUpstreamError. */
  async request(method: string, params: unknown, extraHeaders: Record<string, string> = {}) {
    await this.#ensureInitialized();
    if (this.#era === 'modern')
      return this.#modernRequest(method, isRecord(params) ? params : {}, extraHeaders);
    let response: JsonRpcResponse;
    try {
      response = await this.#send(method, params, extraHeaders);
    } catch (error) {
      // Expired session: start over once.
      if (!(error instanceof SessionExpired)) throw error;
      this.reset();
      await this.#ensureInitialized();
      response = await this.#send(method, params, extraHeaders);
    }
    if (response.error)
      throw new McpUpstreamError(response.error.message, response.error.code, response.error.data);
    if (method === 'tools/list') this.#learnTools(response.result);
    return response.result;
  }

  /** The era the server speaks, once known. */
  get era(): 'modern' | 'legacy' | undefined {
    return this.#era;
  }

  reset(): void {
    this.#session = undefined;
    this.#initialized = undefined;
    this.#postUrl = undefined;
    this.#stream?.abort();
    this.#stream = undefined;
    for (const resolve of this.#pending.values())
      resolve({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'connection reset' } });
    this.#pending.clear();
  }

  #ensureInitialized(): Promise<void> {
    this.#initialized ??= this.#initialize().catch((error: unknown) => {
      this.#initialized = undefined;
      throw error;
    });
    return this.#initialized;
  }

  async #initialize(): Promise<void> {
    if (this.target.transport === 'sse') await this.#openStream();
    else if (this.#era !== 'legacy' && (await this.#probeModern())) {
      this.#era = 'modern';
      return;
    }
    this.#era = 'legacy';
    this.#version = CLIENT_PROTOCOL;
    const response = await this.#send('initialize', {
      protocolVersion: CLIENT_PROTOCOL,
      capabilities: LEGACY_CAPABILITIES,
      clientInfo: CLIENT_INFO,
    });
    if (response.error)
      throw new McpUpstreamError(
        `initialize failed: ${response.error.message}`,
        response.error.code,
      );
    const agreed = (response.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    if (typeof agreed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(agreed)) this.#version = agreed;
    await this.#notify('notifications/initialized');
  }

  /**
   * Era detection over Streamable HTTP: a modern `server/discover`. A discover result naming a
   * modern version, or a modern error listing one, means a modern server; anything else (a 4xx
   * without a modern error, a JSON-RPC error of another kind) a legacy one.
   */
  async #probeModern(): Promise<boolean> {
    const response = await this.#exchangeModern(this.#nextId++, 'server/discover', {}, {}, false);
    const result = response?.result;
    if (isRecord(result) && Array.isArray(result.supportedVersions))
      return result.supportedVersions.some((v) => MODERN_PROTOCOLS.includes(String(v)));
    const error = response?.error;
    if (error?.code === -32022 && isRecord(error.data) && Array.isArray(error.data.supported))
      return error.data.supported.some((v) => MODERN_PROTOCOLS.includes(String(v)));
    return false;
  }

  /** A modern request: `_meta` and `Mcp-*` headers, `input_required` handled per caller. */
  async #modernRequest(
    method: string,
    params: Record<string, unknown>,
    extraHeaders: Record<string, string>,
  ): Promise<unknown> {
    const context = currentCall();
    let current = { ...params };
    // The retry of a modern caller carries its answers and the server's state through.
    if (context?.retry && NAMED_METHODS.has(method)) {
      if (context.retry.inputResponses !== undefined)
        current.inputResponses = context.guard
          ? toInputResponses(
              await context.guard.incoming(fromInputResponses(context.retry.inputResponses)),
            )
          : context.retry.inputResponses;
      if (context.retry.requestState !== undefined)
        current.requestState = context.retry.requestState;
    }
    let relearned = false;
    for (let round = 0; round < MAX_INPUT_ROUNDS; round++) {
      let response = await this.#sendModern(method, current, extraHeaders);
      // HeaderMismatch on a call: the tool's annotations may have changed; list again, retry once.
      if (response.error?.code === -32020 && method === 'tools/call' && !relearned) {
        relearned = true;
        await this.#relearnTools();
        response = await this.#sendModern(method, current, extraHeaders);
      }
      if (response.error)
        throw new McpUpstreamError(
          response.error.message,
          response.error.code,
          response.error.data,
        );
      const result = response.result;
      if (method === 'tools/list') this.#learnTools(result);
      if (!isRecord(result) || result.resultType !== 'input_required') return result;
      if (!context || context.passThroughInput) return result;
      const requests = isRecord(result.inputRequests)
        ? (result.inputRequests as InputRequests)
        : {};
      const answers = await askGuarded(context, requests);
      current = {
        ...params,
        inputResponses: toInputResponses(answers),
        ...(typeof result.requestState === 'string' ? { requestState: result.requestState } : {}),
      };
    }
    throw new McpUpstreamError('upstream kept asking for input');
  }

  async #sendModern(
    method: string,
    params: Record<string, unknown>,
    extraHeaders: Record<string, string>,
  ): Promise<JsonRpcResponse> {
    const response = await this.#exchangeModern(this.#nextId++, method, params, extraHeaders, true);
    return response as JsonRpcResponse;
  }

  /**
   * POSTs one modern request. With `strict`, an answer that is not JSON-RPC is an error; without,
   * it is `undefined` (era detection).
   */
  async #exchangeModern(
    id: number,
    method: string,
    params: Record<string, unknown>,
    extraHeaders: Record<string, string>,
    strict: boolean,
  ): Promise<JsonRpcResponse | undefined> {
    const context = currentCall();
    // Only what the caller can be asked for; a list shared by every caller asks for nothing.
    const capabilities =
      context && (context.ask || context.passThroughInput)
        ? interactiveCapabilities(context.protocol.capabilities)
        : {};
    const meta = isRecord(params._meta) ? params._meta : {};
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          ...meta,
          [META.protocolVersion]: MODERN_PROTOCOL,
          [META.clientInfo]: CLIENT_INFO,
          [META.clientCapabilities]: capabilities,
        },
      },
    });
    const headers: Record<string, string> = {
      ...extraHeaders,
      'mcp-protocol-version': MODERN_PROTOCOL,
      'mcp-method': method,
    };
    if (NAMED_METHODS.has(method)) headers['mcp-name'] = encodeHeaderValue(nameOf(method, params));
    if (method === 'tools/call') {
      const annotations = this.#paramHeaders.get(String(params.name));
      const args = isRecord(params.arguments) ? params.arguments : {};
      if (annotations) Object.assign(headers, paramHeaderValues(annotations, args));
    }
    const deadline = new Deadline(this.target.timeoutMs);
    try {
      const res = await this.#post(this.target.url, body, headers, false, deadline);
      const type = res.headers.get('content-type') ?? '';
      if (type.includes('text/event-stream') && res.body) {
        for await (const event of sseEvents(res.body)) {
          deadline.arm(this.target.timeoutMs);
          const message = JSON.parse(event.data) as JsonRpcMessage;
          // A modern server sends no requests on the stream; notifications are not relayed.
          if (message.id === id && message.method === undefined) {
            await res.body.cancel().catch(() => undefined);
            return message as JsonRpcResponse;
          }
        }
        if (!strict) return undefined;
        throw new McpUpstreamError('stream ended without a response');
      }
      const json: unknown = type.includes('json')
        ? await res.json().catch(() => undefined)
        : undefined;
      if (json === undefined) await res.body?.cancel().catch(() => undefined);
      if (isRecord(json) && ('result' in json || 'error' in json))
        return json as unknown as JsonRpcResponse;
      if (!strict) return undefined;
      throw new McpUpstreamError(`upstream answered HTTP ${String(res.status)}`);
    } finally {
      deadline.clear();
    }
  }

  /** Records the `x-mcp-header` annotations of listed tools. */
  #learnTools(result: unknown): void {
    if (!isRecord(result) || !Array.isArray(result.tools)) return;
    for (const tool of result.tools as { name?: unknown; inputSchema?: unknown }[]) {
      if (typeof tool.name !== 'string') continue;
      const check = paramHeaders(tool.inputSchema);
      if (check.ok && check.headers.length > 0) this.#paramHeaders.set(tool.name, check.headers);
      else this.#paramHeaders.delete(tool.name);
    }
  }

  async #relearnTools(): Promise<void> {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = await this.#sendModern('tools/list', cursor ? { cursor } : {}, {});
      if (!isRecord(response.result)) return;
      this.#learnTools(response.result);
      cursor =
        typeof response.result.nextCursor === 'string' ? response.result.nextCursor : undefined;
      if (!cursor) return;
    }
  }

  /** Answers a legacy server's request (elicitation, sampling, roots) by asking the caller. */
  async #answerServer(message: JsonRpcMessage, url: string): Promise<void> {
    const context = currentCall();
    const request = { method: String(message.method), params: message.params ?? {} };
    const answers = await askGuarded(context, { request });
    const answer = answers.request ?? refusal(request);
    const res = await this.#post(
      url,
      JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }),
      {},
    );
    await res.body?.cancel().catch(() => undefined);
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': this.#version,
      ...this.target.headers,
      ...(this.#session ? { 'mcp-session-id': this.#session } : {}),
      ...extra,
    };
  }

  /** The Authorization header of an OAuth-protected server, or nothing. */
  async #auth(): Promise<{ token?: string; header: Record<string, string> }> {
    if (!this.target.auth) return { header: {} };
    let token: string;
    try {
      token = await this.target.auth.token();
    } catch (error) {
      if (error instanceof OAuthError)
        throw new McpUpstreamError(`upstream authorization failed: ${error.message}`);
      throw error;
    }
    return { token, header: { authorization: `Bearer ${token}` } };
  }

  /**
   * POSTs with the current token; a 401 drops the token and tries once more with a new one, which
   * is how a revoked or early-expired token is renewed.
   */
  async #post(
    url: string,
    body: string,
    extraHeaders: Record<string, string>,
    withSession = true,
    deadline?: Deadline,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const auth = await this.#auth();
      let res: Response;
      try {
        const headers = this.#headers({ ...extraHeaders, ...auth.header });
        if (!withSession) delete headers['mcp-session-id'];
        res = await this.target.fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: deadline?.signal ?? AbortSignal.timeout(this.target.timeoutMs),
        });
      } catch (error) {
        throw new McpUpstreamError(
          `upstream unreachable (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      if (res.status !== 401) return res;
      await res.body?.cancel().catch(() => undefined);
      if (!this.target.auth || !auth.token)
        throw new McpUpstreamError('upstream requires authorization (HTTP 401): configure OAuth');
      this.target.auth.rejected(auth.token, res.headers.get('www-authenticate'));
      if (attempt > 0)
        throw new McpUpstreamError('upstream refused a fresh OAuth token (HTTP 401)');
    }
  }

  async #notify(method: string): Promise<void> {
    const url = this.target.transport === 'sse' ? this.#postUrl : this.target.url;
    if (!url) throw new McpUpstreamError('no message endpoint');
    const res = await this.#post(url, JSON.stringify({ jsonrpc: '2.0', method }), {});
    await res.body?.cancel();
  }

  async #send(
    method: string,
    params: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<JsonRpcResponse> {
    const id = this.#nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    if (this.target.transport === 'sse') return this.#sendOverStream(id, body, extraHeaders);

    const deadline = new Deadline(this.target.timeoutMs);
    try {
      const res = await this.#post(this.target.url, body, extraHeaders, true, deadline);
      if (res.status === 404 && this.#session && method !== 'initialize') {
        await res.body?.cancel();
        throw new SessionExpired();
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 200);
        throw new McpUpstreamError(`upstream answered HTTP ${String(res.status)}: ${text}`);
      }
      const session = res.headers.get('mcp-session-id');
      if (method === 'initialize' && session) this.#session = session;
      const type = res.headers.get('content-type') ?? '';
      if (type.includes('text/event-stream') && res.body) {
        for await (const event of sseEvents(res.body)) {
          deadline.arm(this.target.timeoutMs);
          const message = JSON.parse(event.data) as JsonRpcMessage;
          if (message.id === id && message.method === undefined) {
            await res.body.cancel().catch(() => undefined);
            return message as JsonRpcResponse;
          }
          // A server request related to this call (card 38.3): ask the caller, answer, read on.
          // The server waits for the caller meanwhile: its timeout does not cut the wait short.
          if (
            typeof message.method === 'string' &&
            message.id !== undefined &&
            message.id !== null
          ) {
            deadline.arm(INPUT_WAIT_MS + this.target.timeoutMs);
            await this.#answerServer(message, this.target.url);
            deadline.arm(this.target.timeoutMs);
          }
        }
        throw new McpUpstreamError('stream ended without a response');
      }
      return (await res.json()) as JsonRpcResponse;
    } finally {
      deadline.clear();
    }
  }

  // ───────────── HTTP+SSE (2024-11-05) ─────────────

  async #openStream(): Promise<void> {
    const controller = new AbortController();
    this.#stream = controller;
    let res: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth = await this.#auth();
      res = await this.target.fetch(this.target.url, {
        headers: { accept: 'text/event-stream', ...this.target.headers, ...auth.header },
        signal: controller.signal,
      });
      if (res.status !== 401 || !this.target.auth || !auth.token) break;
      await res.body?.cancel().catch(() => undefined);
      this.target.auth.rejected(auth.token, res.headers.get('www-authenticate'));
    }
    if (!res) throw new McpUpstreamError('SSE stream refused');
    if (!res.ok || !res.body)
      throw new McpUpstreamError(`SSE stream refused (HTTP ${String(res.status)})`);
    const events = sseEvents(res.body);
    const first = await events.next();
    if (first.done || first.value.event !== 'endpoint')
      throw new McpUpstreamError('SSE stream did not announce an endpoint');
    this.#postUrl = new URL(first.value.data, this.target.url).toString();
    // The rest of the stream carries responses, matched to waiting requests by id.
    void (async () => {
      try {
        for await (const event of events) {
          if (event.event !== 'message') continue;
          const message = JSON.parse(event.data) as JsonRpcMessage;
          if (message.id === null || message.id === undefined) continue;
          // The stream is shared by every call, so a server request cannot be tied to its caller:
          // it is refused (2024-11-05 servers could ask for sampling and roots).
          if (typeof message.method === 'string') {
            this.#refuseOnStream(message);
            continue;
          }
          this.#pending.get(message.id)?.(message as JsonRpcResponse);
          this.#pending.delete(message.id);
        }
      } catch (error) {
        if (!controller.signal.aborted)
          this.logger.warn({ err: error, url: this.target.url }, 'MCP SSE stream failed');
      } finally {
        // Next request reconnects.
        if (this.#stream === controller) this.reset();
      }
    })();
  }

  #refuseOnStream(message: JsonRpcMessage): void {
    const url = this.#postUrl;
    if (!url) return;
    const answer = refusal({ method: String(message.method) });
    void this.#post(url, JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }), {})
      .then((res) => res.body?.cancel())
      .catch(() => undefined);
  }

  async #sendOverStream(
    id: number,
    body: string,
    extraHeaders: Record<string, string>,
  ): Promise<JsonRpcResponse> {
    const url = this.#postUrl;
    if (!url) throw new McpUpstreamError('no message endpoint');
    const answer = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new McpUpstreamError('upstream did not answer in time'));
      }, this.target.timeoutMs);
      this.#pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    const res = await this.#post(url, body, extraHeaders).catch((error: unknown) => {
      this.#pending.delete(id);
      throw error;
    });
    await res.body?.cancel();
    if (!res.ok) {
      this.#pending.delete(id);
      throw new McpUpstreamError(`upstream answered HTTP ${String(res.status)}`);
    }
    return answer;
  }
}

class SessionExpired extends Error {}
