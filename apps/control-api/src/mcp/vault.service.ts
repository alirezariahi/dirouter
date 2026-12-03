/**
 * Per-user connections to MCP servers and their token vault (card 38.1).
 *
 * A server whose OAuth credential has `perUser` set is reached with each user's own account: the
 * credential only names the organization's OAuth client, and every member connects on their own
 * ("My connections"), following the MCP authorization spec (2026-07-28):
 *
 * - discovery of the authorization server from the server URL (RFC 9728, RFC 8414 / OpenID),
 *   PKCE S256 required, the RFC 8707 `resource` indicator on the authorization and token requests;
 * - the issuer of the discovered metadata is recorded with the PKCE verifier in the sealed `state`,
 *   and a returned `iss` (RFC 9207) must match it before the code is redeemed; if the server
 *   advertises `authorization_response_iss_parameter_supported`, a missing `iss` is refused;
 * - tokens are bound to the issuer that granted them: when the server's authorization server
 *   changes, the connection is not used with the new one and the user connects again.
 *
 * The vault keeps the access and refresh tokens encrypted with MASTER_KEY (AAD
 * `mcp-user-<kind>:<server>:<user>`). The gateway asks for a valid access token of (server, user)
 * over the internal API; an expired (or rejected) access token is renewed here with the refresh
 * token, under a row lock so concurrent gateway replicas never spend one refresh token twice. A
 * refused refresh token marks the connection `expired` and the user has to connect again.
 * Revoking a connection deletes it from the vault (and revokes the refresh token at the
 * authorization server when it offers RFC 7009 revocation).
 */
import type { McpOAuthConfig } from '@dirouter/contracts';
import {
  decrypt,
  DiRouterError,
  discoverOAuth,
  type DiscoveredOAuth,
  encrypt,
  type FetchLike,
  OAuthError,
  pkcePair,
  prefixedId,
  requestToken,
  type TokenResponse,
} from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { checkOutboundUrl } from '../alerts/alert-url.js';
import { TokenService } from '../auth/crypto.js';
import { appOrigins, onAppOrigin } from '../common/app-origins.js';
import { SessionsService } from '../auth/sessions.service.js';
import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';

const STATE_AAD = 'mcp-user-oauth-state';
const STATE_TTL_MS = 10 * 60_000;
/** An access token this close to its expiry is renewed before it is handed out. */
const RENEW_BEFORE_MS = 30_000;
const DEFAULT_LIFETIME_S = 3600;

type ServerRow = NonNullable<
  Awaited<ReturnType<PrismaService['client']['mcpServer']['findFirst']>>
>;
type ConnectionRow = NonNullable<
  Awaited<ReturnType<PrismaService['client']['mcpUserConnection']['findFirst']>>
>;

interface SealedState {
  s: string;
  o: string;
  u: string;
  v: string;
  r: string;
  /** The issuer the authorization response must name (RFC 9207). */
  i: string | null;
  /** Whether that issuer promised to send `iss`. */
  p: boolean;
  e: number;
}

/** The user has no usable connection: the gateway sends them to `connectUrl`. */
export class NotConnectedError extends DiRouterError {
  constructor(
    message: string,
    readonly connectUrl: string,
  ) {
    super('not_found', { message });
  }
}

@Injectable()
export class McpVaultService {
  readonly #tokens: TokenService;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {
    this.#tokens = new TokenService(env.JWT_SECRET);
  }

  get #db() {
    return this.prisma.client;
  }

  /** Endpoints found in metadata obey the same outbound policy as the server URL. */
  readonly #fetch: FetchLike = async (url, init) => {
    const check = await checkOutboundUrl(url, { production: this.env.NODE_ENV === 'production' });
    if (!check.ok) throw new OAuthError(`${url}: ${check.error}`);
    return fetch(url, { ...init, redirect: 'manual' });
  };

  #oauth(row: ServerRow): McpOAuthConfig | undefined {
    if (!row.oauthEnc) return undefined;
    return JSON.parse(
      decrypt(this.env.MASTER_KEY, row.oauthEnc, `mcp-oauth:${row.id}`),
    ) as McpOAuthConfig;
  }

  #aad(kind: 'at' | 'rt', serverId: string, userId: string) {
    return `mcp-user-${kind}:${serverId}:${userId}`;
  }

  async #perUserServer(organizationId: string, serverId: string) {
    const row = await this.#db.mcpServer.findFirst({
      where: { id: serverId, organizationId, deletedAt: null },
    });
    if (!row) throw new DiRouterError('not_found', { message: 'MCP server not found' });
    const config = this.#oauth(row);
    if (!config?.perUser || config.grantType !== 'authorization_code')
      throw new DiRouterError('validation_failed', {
        message: 'this MCP server does not connect users with their own accounts',
      });
    return { row, config };
  }

  async #discover(row: ServerRow, config: McpOAuthConfig): Promise<DiscoveredOAuth> {
    try {
      return await discoverOAuth(row.url, config, { fetchImpl: this.#fetch });
    } catch (error) {
      throw new DiRouterError('validation_failed', {
        message: `OAuth discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  #client(config: McpOAuthConfig) {
    return {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      authMethod: config.tokenEndpointAuthMethod,
    };
  }

  async #audit(ctx: OrgContext, action: string, serverId: string, diff?: object) {
    await this.#db.auditLog.create({
      data: {
        id: prefixedId('aud'),
        organizationId: ctx.organizationId,
        actorUserId: ctx.userId,
        ...(ctx.ip ? { ip: ctx.ip } : {}),
        action,
        targetType: 'mcp_server',
        targetId: serverId,
        ...(diff ? { diff } : {}),
      },
    });
  }

  /** Where a user connects a server: the portal for customers, the dashboard for operators. */
  async connectUrl(organizationId: string, serverId: string): Promise<string> {
    const org = await this.#db.organization.findUnique({
      where: { id: organizationId },
      select: { isPlatform: true },
    });
    const base = org?.isPlatform ? this.env.PUBLIC_DASHBOARD_URL : this.env.PUBLIC_PORTAL_URL;
    const path = org?.isPlatform ? '/mcp' : '/app/connections';
    return `${base.replace(/\/+$/, '')}${path}?connect=${encodeURIComponent(serverId)}`;
  }

  #view(
    server: { id: string; name: string; slug: string; url: string; enabled: boolean },
    connection: ConnectionRow | undefined,
  ) {
    return {
      serverId: server.id,
      name: server.name,
      slug: server.slug,
      url: server.url,
      enabled: server.enabled,
      status: connection ? connection.status : 'not_connected',
      scope: connection?.scope ?? null,
      issuer: connection?.issuer ?? null,
      expiresAt: connection?.expiresAt?.toISOString() ?? null,
      connectedAt: connection?.createdAt.toISOString() ?? null,
      lastRefreshedAt: connection?.lastRefreshedAt?.toISOString() ?? null,
      lastUsedAt: connection?.lastUsedAt?.toISOString() ?? null,
    };
  }

  /** "My connections": every per-user server of the organization and the caller's connection. */
  async listMine(ctx: OrgContext) {
    const rows = await this.#db.mcpServer.findMany({
      where: { organizationId: ctx.organizationId, deletedAt: null, oauthEnc: { not: null } },
      orderBy: { slug: 'asc' },
    });
    const servers = rows.filter((row) => this.#oauth(row)?.perUser);
    const connections = await this.#db.mcpUserConnection.findMany({
      where: { userId: ctx.userId, serverId: { in: servers.map((s) => s.id) } },
    });
    return servers.map((server) =>
      this.#view(
        server,
        connections.find((c) => c.serverId === server.id),
      ),
    );
  }

  /** Starts the caller's own consent: the authorization URL to open. */
  async authorize(ctx: OrgContext, serverId: string, redirectUri: string) {
    // The authorization code goes to this address: only DiRouter's own dashboard or portal.
    if (!onAppOrigin(redirectUri, appOrigins(this.env)))
      throw new DiRouterError('validation_failed', {
        message: 'redirectUri must be an address of the dashboard or the portal',
      });
    const { row, config } = await this.#perUserServer(ctx.organizationId, serverId);
    const { resource, server } = await this.#discover(row, config);
    if (!server.authorization_endpoint)
      throw new DiRouterError('validation_failed', {
        message: 'the authorization server publishes no authorization endpoint',
      });
    if (!config.authorizationEndpoint && !server.code_challenge_methods_supported?.includes('S256'))
      throw new DiRouterError('validation_failed', {
        message: 'the authorization server does not advertise PKCE S256',
      });
    const pkce = pkcePair();
    const sealed: SealedState = {
      s: serverId,
      o: ctx.organizationId,
      u: ctx.userId,
      v: pkce.verifier,
      r: redirectUri,
      i: server.issuer ?? config.issuer ?? null,
      p:
        (server as { authorization_response_iss_parameter_supported?: boolean })
          .authorization_response_iss_parameter_supported === true,
      e: Date.now() + STATE_TTL_MS,
    };
    const state = encrypt(this.env.MASTER_KEY, JSON.stringify(sealed), STATE_AAD);
    const url = new URL(server.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', pkce.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    url.searchParams.set('resource', resource);
    if (config.scope) url.searchParams.set('scope', config.scope);
    return { authorizationUrl: url.toString(), state };
  }

  /** Finishes the consent: checks `iss`, redeems the code and stores the tokens in the vault. */
  async callback(
    ctx: OrgContext,
    serverId: string,
    input: { code: string; state: string; iss?: string | undefined },
  ) {
    let state: SealedState;
    try {
      state = JSON.parse(decrypt(this.env.MASTER_KEY, input.state, STATE_AAD)) as SealedState;
    } catch {
      throw new DiRouterError('validation_failed', { message: 'invalid state' });
    }
    // The state belongs to this user, server and organization, and is fresh.
    if (
      state.s !== serverId ||
      state.o !== ctx.organizationId ||
      state.u !== ctx.userId ||
      state.e < Date.now()
    )
      throw new DiRouterError('validation_failed', { message: 'invalid or expired state' });
    // RFC 9207 as the MCP authorization spec applies it: a present `iss` must equal the recorded
    // issuer exactly (no normalization); a missing one is refused when the server promised it.
    if (input.iss !== undefined ? input.iss !== state.i : state.p)
      throw new DiRouterError('validation_failed', {
        message: 'the authorization response came from another issuer',
      });
    const { row, config } = await this.#perUserServer(ctx.organizationId, serverId);
    const { resource, server } = await this.#discover(row, config);
    const issuer = server.issuer ?? config.issuer ?? null;
    if (issuer !== state.i)
      throw new DiRouterError('validation_failed', {
        message: 'the authorization server changed during the connection; connect again',
      });
    let tokens: TokenResponse;
    try {
      tokens = await requestToken(
        server,
        this.#client(config),
        {
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: state.v,
          redirect_uri: state.r,
          resource,
        },
        { fetchImpl: this.#fetch },
      );
    } catch (error) {
      throw new DiRouterError('validation_failed', {
        message: `code exchange failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    const data = {
      issuer,
      scope: tokens.scope ?? config.scope ?? null,
      accessTokenEnc: encrypt(
        this.env.MASTER_KEY,
        tokens.access_token,
        this.#aad('at', serverId, ctx.userId),
      ),
      refreshTokenEnc: tokens.refresh_token
        ? encrypt(this.env.MASTER_KEY, tokens.refresh_token, this.#aad('rt', serverId, ctx.userId))
        : null,
      expiresAt: new Date(Date.now() + (tokens.expires_in ?? DEFAULT_LIFETIME_S) * 1000),
      status: 'connected',
      lastRefreshedAt: null,
    };
    const saved = await this.#db.mcpUserConnection.upsert({
      where: { serverId_userId: { serverId, userId: ctx.userId } },
      create: {
        id: prefixedId('mcu'),
        organizationId: ctx.organizationId,
        serverId,
        userId: ctx.userId,
        ...data,
      },
      update: data,
    });
    await this.#audit(ctx, 'mcp_connection.connected', serverId, { userId: ctx.userId });
    return this.#view(row, saved);
  }

  /** Revokes the caller's own connection (or, for an administrator, `userId`'s). */
  async revoke(ctx: OrgContext, serverId: string, userId = ctx.userId) {
    // Out of the vault first: from now on the gateway gets no token for this user. Under the row
    // lock a renewal holds, so a renewal in flight ends first and the tokens read here (and
    // revoked at the server) are the ones it rotated to, not the ones it replaced.
    const connection = await this.#db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM mcp_user_connections WHERE server_id = ${serverId} AND user_id = ${userId} FOR UPDATE`;
        const row = await tx.mcpUserConnection.findFirst({
          where: { serverId, userId, organizationId: ctx.organizationId },
        });
        if (row) await tx.mcpUserConnection.delete({ where: { id: row.id } });
        return row;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    if (!connection) throw new DiRouterError('not_found', { message: 'no such connection' });
    await this.#revokeAtServer(ctx.organizationId, serverId, connection);
    await this.#audit(ctx, 'mcp_connection.revoked', serverId, { userId });
  }

  /**
   * A member left the organization: their connections leave the vault, and their tokens are
   * revoked at the authorization servers (best effort).
   */
  async dropMemberConnections(organizationId: string, userId: string): Promise<number> {
    const connections = await this.#db.$transaction(async (tx) => {
      // The renewal's row locks: a renewal in flight ends first, its new tokens are the ones read.
      await tx.$queryRaw`SELECT id FROM mcp_user_connections WHERE organization_id = ${organizationId} AND user_id = ${userId} FOR UPDATE`;
      const rows = await tx.mcpUserConnection.findMany({ where: { organizationId, userId } });
      await tx.mcpUserConnection.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      return rows;
    });
    for (const connection of connections)
      await this.#revokeAtServer(organizationId, connection.serverId, connection);
    return connections.length;
  }

  /** RFC 7009, best effort: the authorization server forgets the refresh token too. */
  async #revokeAtServer(organizationId: string, serverId: string, connection: ConnectionRow) {
    try {
      const row = await this.#db.mcpServer.findFirst({ where: { id: serverId, organizationId } });
      const config = row && this.#oauth(row);
      if (!row || !config) return;
      const { server } = await discoverOAuth(row.url, config, { fetchImpl: this.#fetch });
      const endpoint = (server as { revocation_endpoint?: string }).revocation_endpoint;
      if (!endpoint) return;
      // The refresh token first (it ends the grant), then the access token still in use.
      const tokens = [
        ['refresh_token', connection.refreshTokenEnc, 'rt'],
        ['access_token', connection.accessTokenEnc, 'at'],
      ] as const;
      for (const [hint, sealed, kind] of tokens) {
        if (!sealed) continue;
        const token = decrypt(
          this.env.MASTER_KEY,
          sealed,
          this.#aad(kind, serverId, connection.userId),
        );
        const form = new URLSearchParams({ token, token_type_hint: hint });
        form.set('client_id', config.clientId);
        if (config.clientSecret) form.set('client_secret', config.clientSecret);
        const res = await this.#fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel().catch(() => undefined);
      }
    } catch {
      // The connection is already gone from the vault; the server's copy expires on its own.
    }
  }

  /** The connections of one server, for its administrators (no tokens). */
  async listForServer(ctx: OrgContext, serverId: string) {
    const server = await this.#db.mcpServer.findFirst({
      where: { id: serverId, organizationId: ctx.organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!server) throw new DiRouterError('not_found', { message: 'MCP server not found' });
    const rows = await this.#db.mcpUserConnection.findMany({
      where: { serverId },
      include: { user: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((c) => ({
      userId: c.userId,
      email: c.user.email,
      name: c.user.name,
      status: c.status,
      scope: c.scope,
      expiresAt: c.expiresAt?.toISOString() ?? null,
      connectedAt: c.createdAt.toISOString(),
      lastRefreshedAt: c.lastRefreshedAt?.toISOString() ?? null,
      lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
    }));
  }

  // ───────────── the gateway's side (internal API) ─────────────

  /**
   * A valid access token of `userId`'s connection to `serverId`, renewed when it expired or the
   * server refused `rejected`. Throws `NotConnectedError` when there is nothing usable.
   */
  async accessToken(input: {
    organizationId: string;
    serverId: string;
    userId: string;
    rejected?: string | undefined;
  }): Promise<{ accessToken: string; expiresAt: string | null }> {
    const { organizationId, serverId, userId } = input;
    const connectUrl = () => this.connectUrl(organizationId, serverId);
    const result = await this.#db.$transaction(
      async (tx) => {
        // One renewal at a time per connection, across every gateway replica.
        await tx.$queryRaw`SELECT id FROM mcp_user_connections WHERE server_id = ${serverId} AND user_id = ${userId} FOR UPDATE`;
        const connection = await tx.mcpUserConnection.findFirst({
          where: { serverId, userId, organizationId },
        });
        if (!connection) return { missing: true as const };
        // A connection outlives nobody's membership: a member who left has none.
        const member = await tx.membership.findUnique({
          where: { userId_organizationId: { userId, organizationId } },
          select: { id: true },
        });
        if (!member) {
          await tx.mcpUserConnection.delete({ where: { id: connection.id } });
          return { missing: true as const, gone: connection };
        }
        if (connection.status !== 'connected') return { missing: true as const };
        const access = connection.accessTokenEnc
          ? decrypt(
              this.env.MASTER_KEY,
              connection.accessTokenEnc,
              this.#aad('at', serverId, userId),
            )
          : undefined;
        const fresh =
          access !== undefined &&
          access !== input.rejected &&
          (!connection.expiresAt || connection.expiresAt.getTime() > Date.now() + RENEW_BEFORE_MS);
        if (fresh) {
          await tx.mcpUserConnection.update({
            where: { id: connection.id },
            data: { lastUsedAt: new Date() },
          });
          return { accessToken: access, expiresAt: connection.expiresAt?.toISOString() ?? null };
        }
        const renewed = await this.#renew(connection);
        if (!renewed) {
          await tx.mcpUserConnection.update({
            where: { id: connection.id },
            data: { status: 'expired', accessTokenEnc: null, refreshTokenEnc: null },
          });
          return { missing: true as const };
        }
        const expiresAt = new Date(Date.now() + (renewed.expires_in ?? DEFAULT_LIFETIME_S) * 1000);
        await tx.mcpUserConnection.update({
          where: { id: connection.id },
          data: {
            accessTokenEnc: encrypt(
              this.env.MASTER_KEY,
              renewed.access_token,
              this.#aad('at', serverId, userId),
            ),
            // A rotated refresh token replaces the old one, which the server no longer accepts.
            ...(renewed.refresh_token
              ? {
                  refreshTokenEnc: encrypt(
                    this.env.MASTER_KEY,
                    renewed.refresh_token,
                    this.#aad('rt', serverId, userId),
                  ),
                }
              : {}),
            expiresAt,
            lastRefreshedAt: new Date(),
            lastUsedAt: new Date(),
          },
        });
        return { accessToken: renewed.access_token, expiresAt: expiresAt.toISOString() };
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    if ('gone' in result && result.gone)
      await this.#revokeAtServer(organizationId, serverId, result.gone);
    if ('missing' in result)
      throw new NotConnectedError(
        'Connect your account to this MCP server first (My connections), then try again',
        await connectUrl(),
      );
    return result;
  }

  /**
   * Renews with the refresh token; undefined when the server refused it (or there is none, or the
   * server now uses another authorization server), so the user has to connect again.
   */
  async #renew(connection: ConnectionRow): Promise<TokenResponse | undefined> {
    if (!connection.refreshTokenEnc) return undefined;
    const row = await this.#db.mcpServer.findFirst({
      where: { id: connection.serverId, deletedAt: null },
    });
    const config = row && this.#oauth(row);
    if (!row || !config?.perUser) return undefined;
    const refreshToken = decrypt(
      this.env.MASTER_KEY,
      connection.refreshTokenEnc,
      this.#aad('rt', connection.serverId, connection.userId),
    );
    let discovered: DiscoveredOAuth;
    try {
      discovered = await discoverOAuth(row.url, config, { fetchImpl: this.#fetch });
    } catch (error) {
      throw new DiRouterError('service_unavailable', {
        message: `OAuth discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    // Credentials are bound to the authorization server that issued them.
    const issuer = discovered.server.issuer ?? config.issuer ?? null;
    if (connection.issuer && issuer !== connection.issuer) return undefined;
    try {
      return await requestToken(
        discovered.server,
        this.#client(config),
        { grant_type: 'refresh_token', refresh_token: refreshToken, resource: discovered.resource },
        { fetchImpl: this.#fetch },
      );
    } catch (error) {
      // invalid_grant (or any 4xx answer): the grant is gone. Anything else may be passing.
      if (error instanceof OAuthError && error.status !== undefined && error.status < 500)
        return undefined;
      throw new DiRouterError('service_unavailable', {
        message: `token refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** The member behind a DiRouter session token, for the gateway (`X-DiRouter-User-Token`). */
  async resolveUser(organizationId: string, userToken: string): Promise<string | undefined> {
    const claims = await this.#tokens.verifyAccess(userToken);
    if (!claims || claims.token) return undefined;
    if (claims.sid && !(await this.sessions.isActive(claims.sid))) return undefined;
    // An SSO session counts only for the organization that vouched for it.
    if (claims.org && claims.org !== organizationId) return undefined;
    const membership = await this.#db.membership.findFirst({
      where: { userId: claims.sub, organizationId },
      select: { userId: true },
    });
    return membership?.userId;
  }
}
