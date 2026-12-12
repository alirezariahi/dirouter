/**
 * MCP gateway (card 20.1): one Streamable HTTP endpoint, `/mcp`, in front of every MCP server the
 * organization registered. Clients (Claude Code: `claude mcp add --transport http …`) authenticate
 * with the same virtual key as for models.
 *
 * - `tools/list` merges the tools of all enabled servers as `<server>__<tool>`, filtered by the
 *   key's `mcpTools` allowlist; a tool outside it is neither listed nor callable.
 * - `tools/call` routes by prefix and is logged (caller, masked arguments, latency, outcome).
 * - With `forwardIdentity`, the caller's organization, project and key ids go upstream as
 *   `X-DiRouter-*` headers.
 * - Resources, resource templates and prompts pass through too (card 28.1): prompt and resource
 *   names get the same `<server>__` prefix as tools, and resource URIs become `<server>+<uri>` so a
 *   `resources/read` (or a template the client expanded) finds its server again. Prompts follow
 *   the key allowlist by name; resources need the whole server (`<server>__*`, `*` or no list).
 * - An upstream protected by OAuth 2.1 is reached with the organization's shared credential;
 *   tokens are discovered, obtained and renewed by `McpOAuthSession`. A server set to per-user
 *   OAuth (card 38.1) is reached with the caller's own connection from the token vault instead
 *   (see vault.ts), one upstream client and one list cache per user.
 * - Protocol versions (card 38.3, protocol.ts): modern clients (2026-07-28) send their version and
 *   capabilities on every request; legacy clients (2025-11-25 down to 2024-11-05) initialize.
 *   Elicitation, sampling and roots requests of upstream servers reach the caller in whichever
 *   form it speaks (elicitation.ts).
 *
 * The endpoint is stateless: every POST stands alone. A legacy client's session id only carries
 * what its handshake negotiated, sealed with MASTER_KEY.
 */
import { randomUUID } from 'node:crypto';

import {
  MCP_TOOL_SEPARATOR,
  MCP_URI_SEPARATOR,
  type McpApprovalEvent,
  type McpCallRecord,
  McpOAuthConfig,
  type McpServerConfig,
  mcpToolAllowed,
  type UsageEvent,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import type { Keyring, Logger } from '@dirouter/shared';
import { DiRouterError } from '@dirouter/shared';
import type { Redis } from 'ioredis';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { authenticate, extractApiKey } from '../auth.js';
import type { BudgetGuard } from '../budget-guard.js';
import type { RateLimiter } from '../rate-limiter.js';
import type { WalletGuard } from '../wallet-guard.js';
import type { ConfigStore, LoadedConfig } from '../config-store.js';
import type { McpToolGuard } from '../guardrail-pipeline.js';
import { tenantFetch } from '../upstream.js';
import {
  type CallContext,
  currentCall,
  fromInputResponses,
  blockedAnswer,
  type GateTicket,
  type InputAnswers,
  type InputGuard,
  type InputRequests,
  InputRelay,
  type Outcome,
  openState,
  PendingCall,
  RelayedError,
  runInCall,
  sealState,
  SseClientChannel,
  type StateBinding,
  STATE_TTL_MS,
  TicketLedger,
} from './elicitation.js';
import { argumentsHash, maskArguments } from './mask.js';
import { ListCache } from './list-cache.js';
import { McpOAuthSession } from './oauth.js';
import { listedByPolicy } from './policy.js';
import {
  type GateFields,
  gateHttpAnswer,
  type OpenGatePass,
  POLICY_DENIED,
  ToolGate,
} from './tool-gate.js';
import { listVirtualTools, resolveTool, toolsetOnly, virtualServerOf } from './toolset.js';
import {
  checkParamHeaders,
  clientProtocol,
  type ClientProtocol,
  discoverResult,
  errorStatus,
  ERRORS,
  finishErrorCode,
  finishResult,
  legacyVersionFor,
  nameOf,
  paramHeaders,
  ProtocolError,
  sealSession,
  SERVER_INFO,
  withoutInvalidTools,
} from './protocol.js';
import { McpUpstream, McpUpstreamError } from './upstream.js';
import { type McpUserTokens, UserTokenAuth } from './vault.js';

const TOOL_CACHE_MS = 60_000;
/** Per-user upstream clients kept per replica; the oldest is dropped beyond this. */
const MAX_USER_UPSTREAMS = 2_000;
/** Cached lists (server × method × user of a per-user server) per replica; see ListCache. */
const MAX_LISTS = 5_000;
/** Tool calls waiting for a client's next round, per replica; the oldest is dropped beyond this. */
const MAX_HELD_PASSES = 10_000;
const CAPABILITIES = {
  tools: { listChanged: false },
  resources: { listChanged: false, subscribe: false },
  prompts: { listChanged: false },
};
const INSTRUCTIONS =
  'Tools and prompts of the MCP servers registered in DiRouter are named <server>__<name>; their resource URIs are <server>+<uri>.';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface Tool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

/** What an upstream server lists, by method: the result field holding the items. */
const LISTS = {
  'tools/list': 'tools',
  'resources/list': 'resources',
  'resources/templates/list': 'resourceTemplates',
  'prompts/list': 'prompts',
} as const;
type ListMethod = keyof typeof LISTS;
type Item = Record<string, unknown> & { name?: string };

type McpServer = McpServerConfig & { transport: 'streamable-http' | 'sse' };

const rpcError = (id: JsonRpcRequest['id'], code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0' as const,
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

type Answer = ReturnType<typeof rpcError> | { jsonrpc: string; id: unknown; result: unknown };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** A modern upstream's answer that asks the client for input (a round, not the end of the call). */
const isInputRequired = (value: unknown) =>
  isRecord(value) && value.resultType === 'input_required';

/** The gate pass of a tool call between two rounds (card 38.3), with what its log entry needs. */
interface HeldPass {
  pass: OpenGatePass;
  gated: GateFields;
  started: number;
  keyId: string;
  hash: string;
  timer: NodeJS.Timeout;
}

export interface McpGatewayOptions {
  store: ConfigStore;
  pepper: string;
  logger: Logger;
  instance: string;
  /** Destination of tool-call records (the `mcp-calls` queue); never awaited. */
  record?: (call: McpCallRecord) => void;
  /** Encrypts the OAuth tokens shared through Valkey. */
  keyring: Keyring;
  /**
   * Shares OAuth tokens between replicas (card 28.1) and relays elicitation answers to the replica
   * that waits for them (card 38.3); without it each replica keeps its own.
   */
  redis?: Redis | undefined;
  /** Guardrails on tool-call arguments and tool results (card 39.3), around the upstream call. */
  guardTools?: McpToolGuard | undefined;
  /** Destination of approval events (card 38.5, the `mcp-calls` queue); never awaited. */
  recordApproval?: (event: McpApprovalEvent) => void;
  /** How often a call waiting for approval looks at it; only shortened for tests. */
  approvalPollMs?: number;
  /** Per-tool limits and prices (card 38.6): the gateway's own guards and usage pipeline. */
  limiter?: RateLimiter | undefined;
  budgets?: BudgetGuard | undefined;
  wallets?: WalletGuard | undefined;
  emitUsage?: ((event: UsageEvent) => void) | undefined;
  /** The token vault of per-user connections (card 38.1); without it such servers are unusable. */
  userTokens?: McpUserTokens | undefined;
  /**
   * Browser origins allowed to call the endpoint. The MCP transport spec requires servers to
   * check `Origin` against DNS rebinding: a request that has one must name an allowed origin.
   */
  allowedOrigins?: readonly string[] | undefined;
}

export class McpGateway {
  readonly #upstreams = new Map<
    string,
    { fingerprint: string; client: McpUpstream; oauth?: McpOAuthSession }
  >();
  /** What servers list, per server, method and (per-user servers) user; bounded, see MAX_LISTS. */
  readonly #lists = new ListCache<{ fingerprint: string; items: Item[] }>(MAX_LISTS);
  readonly #oauthConfigs = new Map<string, McpOAuthConfig>();
  readonly #relay: InputRelay;
  readonly stats = { requests: 0, calls: 0, denied: 0, upstreamErrors: 0 };
  /** Policies and approvals on tool calls (epic 38). */
  readonly #gate = new ToolGate(() => this.options);
  /** Gate passes of tool calls waiting for a modern client's next round (card 38.3). */
  readonly #passes = new Map<string, HeldPass>();
  /** Gate tickets already used by a retry, on every replica (card 38.3). */
  readonly #tickets = new TicketLedger(() => this.options.redis);

  readonly #origins: Set<string>;

  constructor(private readonly options: McpGatewayOptions) {
    this.#origins = new Set(
      (options.allowedOrigins ?? []).flatMap((value) => {
        const origin = normalizedOrigin(value);
        return origin ? [origin] : [];
      }),
    );
    this.#relay = new InputRelay({
      instance: options.instance,
      logger: options.logger,
      redis: options.redis,
      describe: describeError,
      // A later round went to another replica: the pass held here is given back at once.
      onRelease: (p, keyId) => {
        if (this.#passes.get(p)?.keyId === keyId) this.#dropPass(p);
      },
    });
    // Subscribed up front so a retry or an answer from another replica finds this one.
    void this.#relay.start();
  }

  /**
   * The tool guardrails on the input round trips of one tool call (card 39.3), through the same
   * hook as its arguments and result: what the server asks the caller is checked like a tool
   * result, what the caller answers like tool arguments.
   */
  #inputGuard(
    guardTools: McpToolGuard,
    input: Omit<Parameters<McpToolGuard>[0], 'blocked' | 'stage'>,
  ): InputGuard {
    return {
      outgoing: async (requests) => {
        const allowed: InputRequests = {};
        const refused: InputAnswers = {};
        for (const [name, request] of Object.entries(requests)) {
          const seen = { blocked: false };
          const out = (await guardTools(
            {
              ...input,
              stage: 'tool_result',
              blocked: (block) => {
                if (block.stage === 'tool_result') seen.blocked = true;
              },
            },
            {},
            () => Promise.resolve({ content: [], structuredContent: request.params ?? {} }),
          )) as { structuredContent?: unknown };
          if (seen.blocked) refused[name] = blockedAnswer(request);
          else
            allowed[name] = isRecord(out.structuredContent)
              ? { ...request, params: out.structuredContent }
              : request;
        }
        return { requests: allowed, refused };
      },
      incoming: async (answers) => {
        const out: InputAnswers = {};
        for (const [name, answer] of Object.entries(answers)) {
          if (!('result' in answer)) {
            out[name] = answer;
            continue;
          }
          const seen = { blocked: false };
          let sent = answer.result;
          await guardTools(
            {
              ...input,
              stage: 'tool_call',
              blocked: (block) => {
                if (block.stage === 'tool_call') seen.blocked = true;
              },
            },
            answer.result,
            (checked) => {
              sent = checked;
              return Promise.resolve({});
            },
          );
          out[name] = seen.blocked ? blockedAnswer(answer) : { result: sent };
        }
        return out;
      },
    };
  }

  /** Closes upstream connections (the HTTP+SSE transport keeps a stream open). */
  close(): void {
    for (const { client } of this.#upstreams.values()) client.reset();
    this.#upstreams.clear();
    this.#relay.close();
    for (const id of [...this.#passes.keys()]) this.#dropPass(id);
  }

  /**
   * Keeps the pass of a call whose upstream asked for input until the client's retry (at most as
   * long as the sealed state lives). Returns the ticket the state carries.
   */
  #holdPass(held: Omit<HeldPass, 'timer'>): GateTicket {
    const id = randomUUID();
    const timer = setTimeout(() => {
      this.#dropPass(id);
    }, STATE_TTL_MS);
    timer.unref();
    // Many waiting calls: the oldest gives its pass back.
    if (this.#passes.size >= MAX_HELD_PASSES) {
      const oldest = this.#passes.keys().next().value;
      if (oldest !== undefined) this.#dropPass(oldest);
    }
    this.#passes.set(id, { ...held, timer });
    return {
      p: id,
      n: this.#relay.node,
      h: held.hash,
      ...(held.gated.approvalId ? { a: held.gated.approvalId } : {}),
      c: held.pass.callId,
    };
  }

  /** The held pass a retry's ticket names, when it waits on this replica for this key. */
  #takePass(ticket: GateTicket, keyId: string): HeldPass | undefined {
    if (ticket.n !== this.#relay.node) return undefined;
    const held = this.#passes.get(ticket.p);
    if (held?.keyId !== keyId || held.hash !== ticket.h) return undefined;
    this.#passes.delete(ticket.p);
    clearTimeout(held.timer);
    return held;
  }

  /**
   * The client never came back for its next round: the call ended unfinished, so its slots, budget
   * admission and wallet reservation are given back without a charge or a call record.
   */
  #dropPass(id: string): void {
    const held = this.#passes.get(id);
    if (!held) return;
    this.#passes.delete(id);
    clearTimeout(held.timer);
    held.pass.finish('denied');
  }

  /**
   * Refuses (403) a browser request from an origin that is not allowed (DNS rebinding); returns
   * whether it did. A request without `Origin` does not come from a browser page and passes.
   */
  async refuseOrigin(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const origin = req.headers.origin;
    if (origin === undefined) return false;
    const normalized = normalizedOrigin(origin);
    if (normalized && this.#origins.has(normalized)) return false;
    await reply
      .status(403)
      .send(rpcError(null, -32001, `Origin ${origin.slice(0, 200)} is not allowed`));
    return true;
  }

  async handle(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (await this.refuseOrigin(req, reply)) return;
    if (req.method !== 'POST') {
      // Stateless: no server-initiated stream (GET) and no session to end (DELETE).
      await reply.status(405).header('allow', 'POST').send({ error: 'Method not allowed' });
      return;
    }
    const config = this.options.store.current;
    if (!config) {
      await reply.status(503).send(rpcError(null, -32603, 'Gateway has no configuration yet'));
      return;
    }
    let key: VirtualKeyConfig;
    try {
      key = authenticate(config, extractApiKey(req.headers), this.options.pepper, req.ip);
    } catch (error) {
      const status = error instanceof DiRouterError ? error.status : 401;
      await reply
        .status(status)
        .send(rpcError(null, -32001, error instanceof Error ? error.message : 'unauthenticated'));
      return;
    }
    this.stats.requests++;
    const batch = Array.isArray(req.body);
    const messages = (batch ? req.body : [req.body]) as JsonRpcRequest[];
    const answers = (
      await Promise.all(messages.map((m) => this.#answer(config, key, m, req, reply, batch)))
    ).filter((a) => a !== undefined);
    if (answers.length === 0) {
      await reply.status(202).send();
      return;
    }
    const single = answers[0];
    // The call asked the caller something on an SSE stream: the answer ends that stream.
    if (!batch && single?.channel?.streaming) {
      single.channel.finish(single.body);
      return;
    }
    // A call refused by a tool's rate limit (card 38.6) is a 429 when it was sent alone.
    const http = batch ? undefined : gateHttpAnswer(req);
    await reply
      .status(batch ? 200 : (http?.status ?? single?.status ?? 200))
      .headers(http?.headers ?? {})
      .send(batch ? answers.map((a) => a.body) : single?.body);
  }

  /**
   * One message of a POST (card 38.3): its protocol era and metadata checked, dispatched in its
   * call context, and its answer finished for that era.
   */
  async #answer(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
    reply: FastifyReply,
    batch: boolean,
  ): Promise<{ status: number; body: Answer; channel?: SseClientChannel } | undefined> {
    // A legacy client's answer to a request the gateway relayed (elicitation, sampling, roots).
    const response = message as JsonRpcRequest & { result?: unknown; error?: unknown };
    if (
      isRecord(response) &&
      response.method === undefined &&
      typeof response.id === 'string' &&
      ('result' in response || 'error' in response)
    ) {
      const answer = isRecord(response.result)
        ? { result: response.result }
        : {
            error: isRecord(response.error)
              ? {
                  code: typeof response.error.code === 'number' ? response.error.code : -32603,
                  message:
                    typeof response.error.message === 'string' ? response.error.message : 'error',
                }
              : { code: -32603, message: 'error' },
          };
      await this.#relay.deliver(response.id, key.id, answer);
      return undefined;
    }
    let protocol: ClientProtocol;
    try {
      protocol = clientProtocol(
        isRecord(message) ? message : {},
        req.headers,
        this.options.keyring,
        key.id,
      );
      if (protocol.era === 'modern' && batch)
        throw new ProtocolError(400, ERRORS.invalidRequest, 'JSON-RPC batches are not supported');
      if (protocol.era === 'modern' && message.method === 'tools/call')
        this.#checkParamHeaders(config, key, message, req);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      return {
        status: error.status,
        body: rpcError(
          isRecord(message) ? (message as JsonRpcRequest).id : null,
          error.code,
          error.message,
          error.data,
        ),
      };
    }
    // Who the caller is, for servers that connect every user on their own (card 38.1).
    let userId = key.userId;
    const userToken = req.headers['x-dirouter-user-token'];
    if (typeof userToken === 'string' && userToken && this.options.userTokens) {
      const resolved = await this.options.userTokens.resolveUser(key.organizationId, userToken);
      if (!resolved)
        return {
          status: 401,
          body: rpcError(message.id, -32001, 'X-DiRouter-User-Token is invalid or expired'),
        };
      userId = resolved;
    }
    const channel =
      protocol.era === 'legacy' && !batch
        ? new SseClientChannel(reply, this.#relay, key.id, {})
        : undefined;
    const context: CallContext = {
      protocol,
      ask: channel?.ask,
      passThroughInput: protocol.era === 'modern',
      user: { id: userId },
    };
    const answer = await runInCall(context, () => this.#dispatch(config, key, message, req));
    if (!answer) return undefined;
    if ('result' in answer) {
      let result = finishResult(protocol, message.method ?? '', answer.result);
      if (message.method === 'tools/list' && Array.isArray(result.tools))
        result = { ...result, tools: withoutInvalidTools(result.tools as Tool[]) };
      if (message.method === 'initialize' && protocol.era === 'legacy' && !channel?.streaming)
        void reply.header(
          'mcp-session-id',
          sealSession(
            this.options.keyring,
            key.id,
            String(result.protocolVersion),
            message.params?.capabilities,
          ),
        );
      return { status: 200, body: { ...answer, result }, ...(channel ? { channel } : {}) };
    }
    const code = finishErrorCode(protocol, answer.error.code);
    return {
      status: errorStatus(protocol, code),
      body: { ...answer, error: { ...answer.error, code } },
      ...(channel ? { channel } : {}),
    };
  }

  /** A modern `tools/call` must mirror the tool's `x-mcp-header` arguments (when the tool is known). */
  #checkParamHeaders(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
  ): void {
    const name = typeof message.params?.name === 'string' ? message.params.name : '';
    const split = name.indexOf(MCP_TOOL_SEPARATOR);
    if (split <= 0) return;
    const server = this.#servers(config, key.organizationId).find(
      (s) => s.slug === name.slice(0, split),
    );
    if (!server) return;
    const tool = name.slice(split + MCP_TOOL_SEPARATOR.length);
    const listed = this.#lists
      .peek(this.#listKey(config, server, 'tools/list'))
      ?.items.find((item) => item.name === tool);
    if (!listed) return;
    const check = paramHeaders(listed.inputSchema);
    if (!check.ok) return;
    const args = isRecord(message.params?.arguments) ? message.params.arguments : {};
    checkParamHeaders(check.headers, args, req.headers);
  }

  /**
   * MRTR (card 38.3) around a call that may need the caller's input. A modern caller's retry
   * either resumes a call held open here (or on another replica), or carries a modern upstream's
   * state back to it. Every `requestState` the caller gets is sealed to its key and request.
   */
  async #interactive(
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
    run: () => Promise<unknown>,
  ) {
    const context = currentCall();
    if (context?.protocol.era !== 'modern') return run();
    const method = message.method ?? '';
    const bind: StateBinding = {
      keyId: key.id,
      endpoint: virtualServerOf(req)?.id ?? '',
      method,
      name: nameOf(method, message.params),
    };
    const raw = message.params?.requestState;
    if (typeof raw === 'string') {
      const state = openState(this.options.keyring, raw, bind);
      if (!state)
        throw new ToolError(
          ERRORS.invalidParams,
          'requestState is invalid or expired; send the request again without it',
        );
      const answers = fromInputResponses(message.params?.inputResponses);
      if (state.t === 'held')
        return this.#settle(
          await this.#relay.resume(state.node, state.x, key.id, answers),
          bind,
          undefined,
          state.node,
        );
      if (state.t === 'up')
        context.retry = {
          inputResponses: message.params?.inputResponses,
          requestState: state.u,
          ...(state.g ? { ticket: state.g } : {}),
        };
    }
    const call = new PendingCall((ask) => {
      context.ask = ask;
      return run();
    });
    return this.#settle(await call.next(), bind, call, this.#relay.node);
  }

  /** What a modern caller gets for an outcome: the result, or `input_required` with sealed state. */
  #settle(
    outcome: Outcome,
    bind: StateBinding,
    call: PendingCall | undefined,
    node: string,
  ): unknown {
    const keyring = this.options.keyring;
    if (outcome.kind === 'input') {
      const x = outcome.x ?? (call ? this.#relay.hold(call, bind.keyId) : '');
      return {
        resultType: 'input_required',
        inputRequests: outcome.requests,
        requestState: sealState(keyring, { t: 'held', node, x }, bind),
      };
    }
    if (outcome.kind === 'error') {
      const error = outcome.error;
      // A URL the user must open first (2025-11-25 servers, and per-user connections): the modern
      // form is an `input_required` URL elicitation; the retry runs the request again.
      if (
        (error instanceof McpUpstreamError || error instanceof RelayedError) &&
        error.code === ERRORS.urlElicitationRequired
      ) {
        const elicitations =
          isRecord(error.data) && Array.isArray(error.data.elicitations)
            ? (error.data.elicitations as Record<string, unknown>[])
            : [];
        const caps = currentCall()?.protocol.capabilities;
        if (elicitations.length > 0 && isRecord(caps?.elicitation) && 'url' in caps.elicitation)
          return {
            resultType: 'input_required',
            inputRequests: Object.fromEntries(
              elicitations.map((e, i) => {
                const { elicitationId: _unused, ...params } = e;
                return [`url_${String(i)}`, { method: 'elicitation/create', params }];
              }),
            ),
            requestState: sealState(keyring, { t: 'again' }, bind),
          };
        throw new ToolError(ERRORS.missingCapability, error.message, {
          requiredCapabilities: { elicitation: { url: {} } },
        });
      }
      throw error;
    }
    const value = outcome.value;
    // A modern upstream's own `input_required`, passed through with its state sealed.
    if (isRecord(value) && value.resultType === 'input_required')
      return {
        ...value,
        requestState: sealState(
          keyring,
          {
            t: 'up',
            ...(typeof value.requestState === 'string' ? { u: value.requestState } : {}),
            ...(currentCall()?.held ? { g: currentCall()?.held } : {}),
          },
          bind,
        ),
      };
    return value;
  }

  async #dispatch(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
  ) {
    if (
      typeof message !== 'object' ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    )
      return rpcError(message.id ?? null, -32600, 'Invalid request');
    // Notifications get no answer.
    if (message.id === undefined || message.id === null) return undefined;
    const id = message.id;
    // A virtual server (card 38.2) is a toolset: no resources or prompts.
    const toolsetAnswer = toolsetOnly(req, message.method, id);
    // Shaped like any answer of this gateway: a result, or an error with code and message.
    if (toolsetAnswer) return toolsetAnswer as Answer;
    try {
      switch (message.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: legacyVersionFor(message.params?.protocolVersion),
              capabilities: CAPABILITIES,
              serverInfo: SERVER_INFO,
              instructions: INSTRUCTIONS,
            },
          };
        case 'server/discover':
          return { jsonrpc: '2.0', id, result: discoverResult(CAPABILITIES, INSTRUCTIONS) };
        case 'ping':
          // Removed in 2026-07-28.
          if (currentCall()?.protocol.era === 'modern')
            return rpcError(id, -32601, 'Method not found: ping');
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: await this.#listTools(config, key, req) } };
        case 'tools/call':
          return {
            jsonrpc: '2.0',
            id,
            result: await this.#interactive(key, message, req, () =>
              this.#callTool(config, key, message, req),
            ),
          };
        case 'resources/list':
        case 'resources/templates/list':
        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { [LISTS[message.method]]: await this.#listOther(config, key, message.method) },
          };
        case 'resources/read':
          return {
            jsonrpc: '2.0',
            id,
            result: await this.#interactive(key, message, req, () =>
              this.#read(config, key, message, req),
            ),
          };
        case 'prompts/get':
          return {
            jsonrpc: '2.0',
            id,
            result: await this.#interactive(key, message, req, () =>
              this.#getPrompt(config, key, message, req),
            ),
          };
        default:
          return rpcError(id, -32601, `Method not found: ${message.method}`);
      }
    } catch (error) {
      if (
        error instanceof McpUpstreamError ||
        error instanceof ToolError ||
        error instanceof RelayedError
      )
        return rpcError(id, error.code, error.message, error.data);
      this.options.logger.error({ err: error }, 'MCP gateway error');
      return rpcError(id, -32603, 'Internal error');
    }
  }

  /** The organization's enabled MCP servers (A2A agents share the registry but not /mcp). */
  #servers(config: LoadedConfig, organizationId: string): McpServer[] {
    return config.snapshot.mcpServers.filter(
      (s): s is McpServer =>
        s.enabled && s.organizationId === organizationId && s.transport !== 'a2a',
    );
  }

  /** The server's OAuth credential, parsed once per ciphertext. */
  #oauthConfig(config: LoadedConfig, server: McpServer): McpOAuthConfig | undefined {
    if (!server.oauth) return undefined;
    let parsed = this.#oauthConfigs.get(server.oauth);
    if (!parsed) {
      parsed = McpOAuthConfig.parse(
        JSON.parse(config.secret(`mcp-oauth:${server.id}`, server.oauth)),
      );
      if (this.#oauthConfigs.size > 500) this.#oauthConfigs.clear();
      this.#oauthConfigs.set(server.oauth, parsed);
    }
    return parsed;
  }

  /**
   * Whose connection a server is used with: the server's own (`server.id`), or for per-user OAuth
   * (card 38.1) the caller's (`server.id|u:<user>`). Upstream clients and list caches are kept per
   * scope, so one user never sees what another user's connection returned.
   */
  #scope(config: LoadedConfig, server: McpServer): string {
    if (!this.#oauthConfig(config, server)?.perUser) return server.id;
    const user = currentCall()?.user?.id;
    if (!user)
      throw new McpUpstreamError(
        `MCP server '${server.slug}' connects every user with their own account; this key has no user (create it as a member, or send X-DiRouter-User-Token)`,
      );
    return `${server.id}|u:${user}`;
  }

  #listKey(config: LoadedConfig, server: McpServer, method: ListMethod): string {
    try {
      return `${this.#scope(config, server)}|${method}`;
    } catch {
      return `${server.id}|nobody|${method}`;
    }
  }

  /** One client per server (and user), rebuilt when its address, transport or headers change. */
  #upstream(config: LoadedConfig, server: McpServer): McpUpstream {
    const fingerprint = `${server.transport}|${server.url}|${server.headers ?? ''}|${server.oauth ?? ''}|${String(server.timeoutMs)}`;
    const scope = this.#scope(config, server);
    const cached = this.#upstreams.get(scope);
    if (cached?.fingerprint === fingerprint) return cached.client;
    cached?.client.reset();
    const headers = server.headers
      ? (JSON.parse(config.secret(`mcp:${server.id}`, server.headers)) as Record<string, string>)
      : {};
    const oauthConfig = this.#oauthConfig(config, server);
    const userId = scope === server.id ? undefined : currentCall()?.user?.id;
    if (userId) {
      const client = new McpUpstream(
        {
          url: server.url,
          transport: server.transport,
          headers,
          timeoutMs: server.timeoutMs,
          auth: new UserTokenAuth(this.options.userTokens, {
            organizationId: server.organizationId,
            serverId: server.id,
            serverSlug: server.slug,
            userId,
          }),
          fetch: tenantFetch(server.organizationId),
        },
        this.options.logger,
      );
      // Many users: keep the most recent ones.
      if (this.#upstreams.size >= MAX_USER_UPSTREAMS) {
        const oldest = [...this.#upstreams.keys()].find((k) => k.includes('|u:'));
        if (oldest) {
          this.#upstreams.get(oldest)?.client.reset();
          this.#upstreams.delete(oldest);
        }
      }
      this.#upstreams.set(scope, { fingerprint, client });
      return client;
    }
    const oauth =
      oauthConfig && server.oauth
        ? new McpOAuthSession({
            serverId: server.id,
            url: server.url,
            config: oauthConfig,
            // The plaintext, so replicas (and a re-encrypted snapshot) share one cache.
            fingerprint: config.secret(`mcp-oauth:${server.id}`, server.oauth),
            timeoutMs: Math.min(server.timeoutMs, 30_000),
            fetchImpl: tenantFetch(server.organizationId),
            keyring: this.options.keyring,
            logger: this.options.logger,
            redis: this.options.redis,
          })
        : undefined;
    const client = new McpUpstream(
      {
        url: server.url,
        transport: server.transport,
        headers,
        timeoutMs: server.timeoutMs,
        auth: oauth,
        fetch: tenantFetch(server.organizationId),
      },
      this.options.logger,
    );
    this.#upstreams.set(server.id, { fingerprint, client, ...(oauth ? { oauth } : {}) });
    return client;
  }

  /** The OAuth session of a server, for tests and diagnostics. */
  oauthSession(serverId: string): McpOAuthSession | undefined {
    return this.#upstreams.get(serverId)?.oauth;
  }

  /** Everything one server lists for `method`, following pagination; cached for a minute. */
  async #serverList(config: LoadedConfig, server: McpServer, method: ListMethod): Promise<Item[]> {
    const fingerprint = `${server.url}|${server.transport}|${server.headers ?? ''}|${server.oauth ?? ''}`;
    const cacheKey = this.#listKey(config, server, method);
    const cached = this.#lists.get(cacheKey);
    if (cached?.fingerprint === fingerprint) return cached.items;
    const client = this.#upstream(config, server);
    const items: Item[] = [];
    let cursor: string | undefined;
    // Follow pagination, with a hard stop against a server that never ends it.
    for (let page = 0; page < 20; page++) {
      let result: Record<string, unknown>;
      try {
        result = (await client.request(method, cursor ? { cursor } : {})) as Record<
          string,
          unknown
        >;
      } catch (error) {
        // A server without resources or prompts simply has none.
        if (method !== 'tools/list' && error instanceof McpUpstreamError && error.code === -32601)
          break;
        throw error;
      }
      const list = result[LISTS[method]];
      if (Array.isArray(list)) items.push(...(list as Item[]));
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    this.#lists.set(cacheKey, { fingerprint, items }, TOOL_CACHE_MS);
    return items;
  }

  /** `method` across every server, one broken server hiding only its own items. */
  async #gather(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    method: ListMethod,
    map: (server: McpServer, item: Item) => Item,
  ): Promise<Item[]> {
    const lists = await Promise.all(
      this.#servers(config, key.organizationId).map(async (server) => {
        try {
          return (await this.#serverList(config, server, method)).map((item) => map(server, item));
        } catch (error) {
          this.stats.upstreamErrors++;
          this.options.logger.warn({ err: error, server: server.slug }, `MCP ${method} failed`);
          return [];
        }
      }),
    );
    return lists.flat();
  }

  async #listTools(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    req: FastifyRequest,
  ): Promise<Tool[]> {
    const vs = virtualServerOf(req);
    const servers = this.#servers(config, key.organizationId);
    const tools = vs
      ? ((await listVirtualTools(vs, servers, key, (server) =>
          this.#serverList(config, server, 'tools/list').catch((error: unknown) => {
            this.stats.upstreamErrors++;
            this.options.logger.warn({ err: error, server: server.slug }, 'MCP tools/list failed');
            return [];
          }),
        )) as Tool[])
      : (
          (await this.#gather(config, key, 'tools/list', (server, tool) => ({
            ...tool,
            name: `${server.slug}${MCP_TOOL_SEPARATOR}${String(tool.name)}`,
          }))) as Tool[]
        ).filter((tool) => mcpToolAllowed(key.mcpTools, tool.name));
    // Tool access policies (card 38.4): a tool denied to this caller is not listed.
    return listedByPolicy(
      config.snapshot,
      key,
      req,
      vs,
      tools,
      (n) => resolveTool(servers, vs, n),
      currentCall()?.user?.id,
    );
  }

  /** Resources, resource templates and prompts, namespaced and filtered by the allowlist. */
  async #listOther(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    method: Exclude<ListMethod, 'tools/list'>,
  ): Promise<Item[]> {
    const items = await this.#gather(config, key, method, (server, item) => {
      const named = { ...item, name: `${server.slug}${MCP_TOOL_SEPARATOR}${String(item.name)}` };
      if (method === 'resources/list' && typeof item.uri === 'string')
        return { ...named, uri: prefixUri(server.slug, item.uri) };
      if (method === 'resources/templates/list' && typeof item.uriTemplate === 'string')
        return { ...named, uriTemplate: prefixUri(server.slug, item.uriTemplate) };
      return named;
    });
    return items.filter((item) => {
      const slug = String(item.name).split(MCP_TOOL_SEPARATOR, 1)[0] ?? '';
      return method === 'prompts/list'
        ? mcpToolAllowed(key.mcpTools, String(item.name))
        : serverAllowed(key, slug);
    });
  }

  /** The record function of one call, for the `mcp-calls` log. */
  #recorder(key: VirtualKeyConfig, serverId: string, tool: string, args: Record<string, unknown>) {
    const started = Date.now();
    return (status: McpCallRecord['status'], errorMessage?: string) => {
      this.options.record?.({
        id: randomUUID(),
        occurredAt: new Date(started).toISOString(),
        organizationId: key.organizationId,
        projectId: key.projectId,
        virtualKeyId: key.id,
        ...actingUser(key),
        serverId,
        tool,
        arguments: maskArguments(args),
        status,
        ...(errorMessage ? { errorMessage: errorMessage.slice(0, 500) } : {}),
        latencyMs: Date.now() - started,
        gatewayInstance: this.options.instance,
      });
    };
  }

  async #read(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
  ) {
    const uri = typeof message.params?.uri === 'string' ? message.params.uri : '';
    const split = uri.indexOf(MCP_URI_SEPARATOR);
    const slug = split > 0 ? uri.slice(0, split) : '';
    const upstreamUri = split > 0 ? uri.slice(split + 1) : '';
    const server = this.#servers(config, key.organizationId).find((s) => s.slug === slug);
    const record = this.#recorder(
      key,
      server?.id ?? slug,
      `resource:${upstreamUri.slice(0, 200)}`,
      {},
    );
    // MCP's "resource not found" (-32002); a resource outside the allowlist looks the same.
    if (!server || !upstreamUri || !serverAllowed(key, slug)) {
      if (server) {
        this.stats.denied++;
        record('denied');
      }
      throw new ToolError(-32002, `Resource not found: ${uri}`);
    }
    try {
      const result = (await this.#upstream(config, server).request(
        'resources/read',
        { uri: upstreamUri },
        this.#identity(server, key, req),
      )) as { contents?: Item[] };
      if (!isInputRequired(result)) record('success');
      return {
        ...result,
        contents: (result.contents ?? []).map((c) =>
          typeof c.uri === 'string' ? { ...c, uri: prefixUri(slug, c.uri) } : c,
        ),
      };
    } catch (error) {
      this.stats.upstreamErrors++;
      record('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async #getPrompt(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
  ) {
    const name = typeof message.params?.name === 'string' ? message.params.name : '';
    const args =
      message.params?.arguments && typeof message.params.arguments === 'object'
        ? (message.params.arguments as Record<string, unknown>)
        : {};
    const split = name.indexOf(MCP_TOOL_SEPARATOR);
    const slug = split > 0 ? name.slice(0, split) : '';
    const prompt = split > 0 ? name.slice(split + MCP_TOOL_SEPARATOR.length) : '';
    const server = this.#servers(config, key.organizationId).find((s) => s.slug === slug);
    const record = this.#recorder(key, server?.id ?? slug, `prompt:${prompt || name}`, args);
    if (!server || !prompt || !mcpToolAllowed(key.mcpTools, name)) {
      if (server) {
        this.stats.denied++;
        record('denied');
      }
      throw new ToolError(-32602, `Unknown prompt: ${name}`);
    }
    try {
      const result = (await this.#upstream(config, server).request(
        'prompts/get',
        { name: prompt, arguments: args },
        this.#identity(server, key, req),
      )) as { messages?: { content?: unknown }[] };
      if (!isInputRequired(result)) record('success');
      return {
        ...result,
        messages: (result.messages ?? []).map((m) => ({
          ...m,
          content: prefixContent(slug, m.content),
        })),
      };
    } catch (error) {
      this.stats.upstreamErrors++;
      record('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  #identity(server: McpServer, key: VirtualKeyConfig, req: FastifyRequest): Record<string, string> {
    return server.forwardIdentity
      ? {
          'x-dirouter-organization-id': key.organizationId,
          'x-dirouter-project-id': key.projectId,
          'x-dirouter-key-id': key.id,
          ...(typeof req.headers['x-dirouter-user'] === 'string'
            ? { 'x-dirouter-user': req.headers['x-dirouter-user'].slice(0, 200) }
            : {}),
        }
      : {};
  }

  async #callTool(
    config: LoadedConfig,
    key: VirtualKeyConfig,
    message: JsonRpcRequest,
    req: FastifyRequest,
  ) {
    const name = typeof message.params?.name === 'string' ? message.params.name : '';
    const args =
      message.params?.arguments && typeof message.params.arguments === 'object'
        ? (message.params.arguments as Record<string, unknown>)
        : {};
    // `<server>__<tool>`, or an entry of the virtual server's toolset (card 38.2).
    const vs = virtualServerOf(req);
    const target = resolveTool(this.#servers(config, key.organizationId), vs, name);
    const { server, slug, tool } = target;
    const ticket = currentCall()?.retry?.ticket;
    let started = Date.now();
    let gated: GateFields = {};
    // What runs: the arguments as the tool_call guardrails leave them (redacted, say).
    let runArgs = args;
    const record = (status: McpCallRecord['status'], errorMessage?: string) => {
      this.options.record?.({
        id: randomUUID(),
        occurredAt: new Date(started).toISOString(),
        organizationId: key.organizationId,
        projectId: key.projectId,
        virtualKeyId: key.id,
        ...actingUser(key),
        serverId: server?.id ?? slug,
        tool: tool || name,
        arguments: maskArguments(runArgs),
        status,
        ...(errorMessage ? { errorMessage: errorMessage.slice(0, 500) } : {}),
        latencyMs: Date.now() - started,
        gatewayInstance: this.options.instance,
        ...(vs ? { virtualServerId: vs.id } : {}),
        ...gated,
      });
    };
    // A tool outside the allowlist looks exactly like one that does not exist.
    if (!server || !tool || !mcpToolAllowed(key.mcpTools, target.qualified)) {
      if (server) {
        this.stats.denied++;
        record('denied');
      }
      throw new ToolError(-32602, `Unknown tool: ${name}`);
    }
    const guardTools = this.options.guardTools;
    const guardInput = { req, key, config, tool: target.qualified };
    // The tool_call guardrails first (card 39.3): a blocked call is denied before anything else
    // (no limit counted, no approval asked), and the policies, the approver and the upstream all
    // see the same arguments, as the guardrails left them.
    if (guardTools) {
      let refused: string | undefined;
      const blockedResult = await guardTools(
        {
          ...guardInput,
          stage: 'tool_call',
          blocked: (block) => {
            if (block.stage === 'tool_call') refused = block.policyId;
          },
        },
        args,
        (checked) => {
          runArgs = checked;
          return Promise.resolve(undefined);
        },
      );
      if (refused !== undefined) {
        // A later round blocked now: the call ends, its ticket with it, and the pass its first
        // round left waiting is given back.
        if (ticket) await this.#tickets.use(ticket.p);
        const stale = ticket ? this.#takePass(ticket, key.id) : undefined;
        if (stale) {
          ({ started, gated } = stale);
          Object.assign(gated, stale.pass.finish('denied'));
        }
        this.stats.denied++;
        record('denied', `blocked by guardrail policy ${refused}`);
        return blockedResult;
      }
    }
    const hash = argumentsHash(runArgs);
    // A later round of a call a modern upstream asked input for (card 38.3): same call, same pass.
    if (ticket && ticket.h !== hash)
      throw new ToolError(
        ERRORS.invalidParams,
        'A retry must carry the arguments of the request that asked for input',
      );
    // A ticket resumes its call once, on whichever replica (card 38.3): a replayed requestState
    // would otherwise run an approved call again, past the tool's limits.
    let held: HeldPass | undefined;
    if (ticket) {
      const used = await this.#tickets.use(ticket.p);
      if (used !== 'ok') {
        // Valkey cannot say whether it was used: the call ends here, its pass given back.
        if (used === 'unavailable') this.#takePass(ticket, key.id)?.pass.finish('denied');
        throw new ToolError(
          ERRORS.invalidParams,
          used === 'used'
            ? 'requestState was already used; send the request again without it'
            : 'requestState could not be checked; send the request again without it',
        );
      }
      held = this.#takePass(ticket, key.id);
      // Held on another replica: given back there before this one admits the round.
      if (!held && ticket.n !== this.#relay.node)
        await this.#relay.release(ticket.n, ticket.p, key.id);
    }
    if (held) ({ started, gated } = held);
    // Tool access policies (epic 38), once per logical call.
    let pass: OpenGatePass;
    if (held) pass = held.pass;
    else {
      const entered = await this.#gate.enter({
        config,
        key,
        req,
        vs,
        target: { ...target, server },
        args: runArgs,
        userId: currentCall()?.user?.id,
        ...(ticket ? { resume: { approvalId: ticket.a, callId: ticket.c } } : {}),
      });
      Object.assign(gated, entered.fields);
      if (!entered.ok) {
        this.stats.denied++;
        record('denied', entered.error.message);
        throw entered.error;
      }
      pass = entered;
      this.stats.calls++;
    }
    try {
      const call = (checked: Record<string, unknown>) => {
        // An approved call runs with exactly the arguments the approver saw, or not at all.
        if (pass.approvedHash && argumentsHash(checked) !== pass.approvedHash)
          throw new ArgumentsChanged(name);
        return this.#upstream(config, server).request(
          'tools/call',
          { name: tool, arguments: checked },
          this.#identity(server, key, req),
        );
      };
      const context = currentCall();
      if (context && guardTools) context.guard = this.#inputGuard(guardTools, guardInput);
      // The arguments were checked above; the result goes through the tool_result guardrails.
      const result = (await (guardTools
        ? guardTools({ ...guardInput, stage: 'tool_result' }, runArgs, call)
        : call(runArgs))) as { isError?: boolean; content?: unknown } | undefined;
      // The upstream asks the (modern) client for input: not finished, so neither charged nor
      // logged; the pass waits for the retry, which the sealed state leads back to it.
      if (isInputRequired(result)) {
        // What the server asks the caller passes the guardrails too; a blocked request ends the
        // call, since the caller cannot be asked something else in its place.
        const asked = (result as Record<string, unknown>).inputRequests;
        const checked =
          context?.guard && isRecord(asked)
            ? await context.guard.outgoing(asked as InputRequests)
            : undefined;
        if (checked && Object.keys(checked.refused).length > 0) {
          Object.assign(gated, pass.finish('error'));
          record('error', 'an input request of the server was blocked by a guardrail');
          return {
            content: [
              { type: 'text', text: 'The tool asked for input that a guardrail does not allow' },
            ],
            isError: true,
          };
        }
        if (context) context.held = this.#holdPass({ pass, gated, started, keyId: key.id, hash });
        return checked ? { ...result, inputRequests: checked.requests } : result;
      }
      const isError = result?.isError === true;
      Object.assign(gated, pass.finish(isError ? 'error' : 'success'));
      record(isError ? 'error' : 'success', isError ? 'tool reported an error' : undefined);
      // Resource links and embedded resources point back through the gateway.
      return result && Array.isArray(result.content)
        ? { ...result, content: prefixContent(server.slug, result.content) }
        : result;
    } catch (error) {
      if (error instanceof ArgumentsChanged) {
        this.stats.denied++;
        Object.assign(gated, pass.finish('denied'));
        record('denied', error.message);
        throw error;
      }
      this.stats.upstreamErrors++;
      Object.assign(gated, pass.finish('failed'));
      record('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

/**
 * The browser origins of settings that may each hold one URL or a comma-separated list (as
 * DASHBOARD_ORIGIN does), for `allowedOrigins`.
 */
export function originList(...settings: (string | undefined)[]): string[] {
  return settings
    .flatMap((setting) => (setting ?? '').split(','))
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/** The serialized origin of a URL or an `Origin` header (`scheme://host[:port]`), or undefined. */
function normalizedOrigin(value: string): string | undefined {
  try {
    const origin = new URL(value.trim()).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** The member a call is made for, for its log entry: the token's, or the key's user. */
function actingUser(key: VirtualKeyConfig): { userId?: string } {
  const userId = currentCall()?.user?.id ?? key.userId;
  return userId ? { userId } : {};
}

/** `<slug>+<uri>`: the server's resource URI, routable back to it. */
export function prefixUri(slug: string, uri: string): string {
  return `${slug}${MCP_URI_SEPARATOR}${uri}`;
}

/** Resources are granted per server: `<slug>__*`, `*` or an empty allowlist. */
function serverAllowed(key: VirtualKeyConfig, slug: string): boolean {
  return mcpToolAllowed(key.mcpTools, `${slug}${MCP_TOOL_SEPARATOR}*`);
}

/** Rewrites resource URIs inside content blocks (a list or a single block). */
function prefixContent(slug: string, content: unknown): unknown {
  if (Array.isArray(content)) return content.map((c) => prefixContent(slug, c));
  if (!content || typeof content !== 'object') return content;
  const block = content as Record<string, unknown>;
  if (block.type === 'resource_link' && typeof block.uri === 'string')
    return { ...block, uri: prefixUri(slug, block.uri) };
  const resource = block.resource as Record<string, unknown> | undefined;
  if (block.type === 'resource' && resource && typeof resource.uri === 'string')
    return { ...block, resource: { ...resource, uri: prefixUri(slug, resource.uri) } };
  return block;
}

class ToolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** The arguments that would run are not those an approver approved (a guardrail rewrote them). */
class ArgumentsChanged extends ToolError {
  constructor(name: string) {
    super(
      POLICY_DENIED,
      `Tool call '${name}' was not run: its arguments differ from those that were approved`,
    );
  }
}

/** An error as a JSON-RPC code and message, for a caller on another replica. */
function describeError(error: unknown): { code: number; message: string; data?: unknown } {
  if (
    error instanceof McpUpstreamError ||
    error instanceof ToolError ||
    error instanceof RelayedError
  )
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    };
  return { code: -32603, message: 'Internal error' };
}
