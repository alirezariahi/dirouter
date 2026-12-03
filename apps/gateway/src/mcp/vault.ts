/**
 * Per-user connections to MCP servers (card 38.1): the gateway side of the token vault.
 *
 * The vault lives in the control API (PostgreSQL, tokens encrypted with MASTER_KEY): it runs each
 * user's consent, keeps their access and refresh tokens, and renews an expired access token on its
 * own, under a row lock so a rotating authorization server never sees one refresh token twice. The
 * gateway asks it for a valid access token of (server, user) and keeps it in memory until shortly
 * before it expires; a 401 from the server sends the rejected token back, and the vault renews it.
 *
 * Callers are mapped to users by their key (the member who created it) or, when the request
 * carries `X-DiRouter-User-Token` (a DiRouter session token of a member of the key's
 * organization), by that token; the vault checks it.
 *
 * A user without a connection gets a "URL elicitation required" error (-32042) pointing at the
 * "My connections" page; modern clients get it as an `input_required` URL elicitation.
 */
import { createHash, randomUUID } from 'node:crypto';

import type { Logger } from '@dirouter/shared';

import type { UpstreamAuth } from './upstream.js';
import { McpUpstreamError } from './upstream.js';

export interface UserTokenTarget {
  organizationId: string;
  serverId: string;
  serverSlug: string;
  userId: string;
}

export interface McpUserTokens {
  /**
   * A valid access token of the user's connection to the server. `rejected`: the server refused
   * this token, renew it. Throws `McpUpstreamError` -32042 when the user has no connection.
   */
  token(target: UserTokenTarget & { rejected?: string | undefined }): Promise<string>;
  /** The user behind a DiRouter session token, if it is valid and a member of the organization. */
  resolveUser(organizationId: string, userToken: string): Promise<string | undefined>;
}

const MAX_SKEW_MS = 60_000;
const USER_CACHE_MS = 60_000;
/** A token is kept at most this long, so a revoked connection stops being used soon after. */
const TOKEN_CACHE_MS = 30_000;

/** The control API's vault, over its internal API. */
export class VaultClient implements McpUserTokens {
  readonly #url: string;
  readonly #tokens = new Map<string, { token: string; refreshAt: number }>();
  readonly #inflight = new Map<string, Promise<string>>();
  readonly #users = new Map<string, { userId: string | undefined; until: number }>();
  readonly #fetch: typeof fetch;

  constructor(
    private readonly options: {
      baseUrl: string;
      internalToken: string;
      logger: Logger;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.#url = options.baseUrl.replace(/\/+$/, '');
    this.#fetch = options.fetchImpl ?? fetch;
  }

  #post(path: string, body: object): Promise<Response> {
    return this.#fetch(`${this.#url}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.internalToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  }

  token(target: UserTokenTarget & { rejected?: string | undefined }): Promise<string> {
    const key = `${target.serverId}|${target.userId}`;
    const cached = this.#tokens.get(key);
    if (cached && cached.token === target.rejected) this.#tokens.delete(key);
    else if (cached && cached.refreshAt > Date.now()) return Promise.resolve(cached.token);
    let pending = this.#inflight.get(key);
    if (!pending) {
      pending = this.#fetchToken(key, target).finally(() => {
        this.#inflight.delete(key);
      });
      this.#inflight.set(key, pending);
    }
    return pending;
  }

  async #fetchToken(
    key: string,
    target: UserTokenTarget & { rejected?: string | undefined },
  ): Promise<string> {
    let res: Response;
    try {
      res = await this.#post('/internal/mcp/user-token', {
        organizationId: target.organizationId,
        serverId: target.serverId,
        userId: target.userId,
        ...(target.rejected ? { rejected: target.rejected } : {}),
      });
    } catch (error) {
      throw new McpUpstreamError(
        `the token vault is unreachable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    const body = (await res.json().catch(() => ({}))) as {
      accessToken?: string;
      expiresAt?: string | null;
      connectUrl?: string;
      message?: string;
    };
    if (res.status === 404 || res.status === 409) {
      const message =
        body.message ??
        `Connect your account to the MCP server '${target.serverSlug}' first, then try again`;
      throw new McpUpstreamError(message, -32042, {
        elicitations: [
          {
            mode: 'url',
            elicitationId: randomUUID(),
            url: body.connectUrl ?? '',
            message,
          },
        ],
      });
    }
    if (!res.ok || typeof body.accessToken !== 'string')
      throw new McpUpstreamError(`the token vault answered HTTP ${String(res.status)}`);
    const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : Date.now() + 3_600_000;
    const lifetime = Math.max(0, expiresAt - Date.now());
    this.#tokens.set(key, {
      token: body.accessToken,
      refreshAt: Math.min(
        expiresAt - Math.min(MAX_SKEW_MS, lifetime / 4),
        Date.now() + TOKEN_CACHE_MS,
      ),
    });
    if (this.#tokens.size > 10_000) this.#tokens.delete(this.#tokens.keys().next().value ?? '');
    return body.accessToken;
  }

  async resolveUser(organizationId: string, userToken: string): Promise<string | undefined> {
    const key = createHash('sha256').update(`${organizationId}|${userToken}`).digest('hex');
    const cached = this.#users.get(key);
    if (cached && cached.until > Date.now()) return cached.userId;
    let userId: string | undefined;
    try {
      const res = await this.#post('/internal/mcp/user', { organizationId, userToken });
      const body = (await res.json().catch(() => ({}))) as { userId?: string };
      userId = res.ok && typeof body.userId === 'string' ? body.userId : undefined;
    } catch (error) {
      this.options.logger.warn({ err: error }, 'MCP user token check failed');
      return undefined;
    }
    this.#users.set(key, { userId, until: Date.now() + USER_CACHE_MS });
    if (this.#users.size > 10_000) this.#users.delete(this.#users.keys().next().value ?? '');
    return userId;
  }
}

/** Bearer tokens of one user's connection, for `McpUpstream`. */
export class UserTokenAuth implements UpstreamAuth {
  #rejected: string | undefined;

  constructor(
    private readonly tokens: McpUserTokens | undefined,
    private readonly target: UserTokenTarget,
  ) {}

  async token(): Promise<string> {
    if (!this.tokens)
      throw new McpUpstreamError(
        'per-user MCP connections need the token vault (CONTROL_API_URL and INTERNAL_TOKEN)',
      );
    const token = await this.tokens.token({ ...this.target, rejected: this.#rejected });
    this.#rejected = undefined;
    return token;
  }

  rejected(token: string): void {
    this.#rejected = token;
  }
}
