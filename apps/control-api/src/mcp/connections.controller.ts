/**
 * Per-user MCP connections (card 38.1): "My connections" of the signed-in member, the connections
 * of a server for its administrators, and the gateway's internal access to the token vault.
 */
import { timingSafeEqual } from 'node:crypto';

import { DiRouterError } from '@dirouter/shared';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExcludeController,
  ApiNoContentResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, JsonListSchema, JsonObjectSchema, ZodPipe } from '../common/zod.js';
import { ENV, type Env } from '../env.js';
import { HumanOnly, Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { McpVaultService, NotConnectedError } from './vault.service.js';

const AuthorizeBody = z.object({
  /** Where the authorization server sends the user back with `code`, `state` and `iss`. */
  redirectUri: z.url().max(1000),
});
const CallbackBody = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(4096),
  /** RFC 9207: the issuer named in the authorization response, when it sent one. */
  iss: z.string().max(1000).optional(),
});

@ApiTags('mcp')
@ApiBearerAuth()
@Controller('orgs/:orgId/mcp')
@UseGuards(AccessGuard, OrgGuard)
export class McpConnectionsController {
  constructor(@Inject(McpVaultService) private readonly vault: McpVaultService) {}

  @Get('connections')
  @RequirePermission('mcp:read')
  @ApiZodOk(JsonListSchema, 'Per-user MCP servers and the caller’s own connection to each')
  mine(@Org() org: OrgContext) {
    return this.vault.listMine(org);
  }

  @Post('connections/:serverId/authorize')
  @HttpCode(200)
  @RequirePermission('mcp:read')
  @HumanOnly()
  @ApiZodBody(AuthorizeBody)
  @ApiZodOk(JsonObjectSchema)
  authorize(
    @Org() org: OrgContext,
    @Param('serverId') serverId: string,
    @Body(new ZodPipe(AuthorizeBody)) body: z.infer<typeof AuthorizeBody>,
  ) {
    return this.vault.authorize(org, serverId, body.redirectUri);
  }

  @Post('connections/:serverId/callback')
  @HttpCode(200)
  @RequirePermission('mcp:read')
  @HumanOnly()
  @ApiZodBody(CallbackBody)
  @ApiZodOk(JsonObjectSchema)
  callback(
    @Org() org: OrgContext,
    @Param('serverId') serverId: string,
    @Body(new ZodPipe(CallbackBody)) body: z.infer<typeof CallbackBody>,
  ) {
    return this.vault.callback(org, serverId, body);
  }

  @Delete('connections/:serverId')
  @HttpCode(204)
  @RequirePermission('mcp:read')
  @HumanOnly()
  @ApiNoContentResponse()
  async revoke(@Org() org: OrgContext, @Param('serverId') serverId: string) {
    await this.vault.revoke(org, serverId);
  }

  @Get('servers/:id/connections')
  @RequirePermission('mcp:write')
  @ApiZodOk(JsonListSchema, 'Who connected their own account to the server (no tokens)')
  connections(@Org() org: OrgContext, @Param('id') id: string) {
    return this.vault.listForServer(org, id);
  }

  @Delete('servers/:id/connections/:userId')
  @HttpCode(204)
  @RequirePermission('mcp:write')
  @ApiNoContentResponse()
  async revokeFor(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    await this.vault.revoke(org, id, userId);
  }
}

const TokenBody = z.object({
  organizationId: z.string().min(1),
  serverId: z.string().min(1),
  userId: z.string().min(1),
  rejected: z.string().max(16_384).optional(),
});
const UserBody = z.object({
  organizationId: z.string().min(1),
  userToken: z.string().min(1).max(16_384),
});

/** The gateway's access to the vault, with the internal token. */
@ApiExcludeController()
@Controller('internal/mcp')
export class McpVaultInternalController {
  constructor(
    @Inject(McpVaultService) private readonly vault: McpVaultService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  #authorized(authorization: string | undefined): void {
    const expected = Buffer.from(`Bearer ${this.env.INTERNAL_TOKEN}`);
    const given = Buffer.from(authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      throw new DiRouterError('not_found');
  }

  @Post('user-token')
  @HttpCode(200)
  async token(
    @Headers('authorization') authorization: string | undefined,
    @Body(new ZodPipe(TokenBody)) body: z.infer<typeof TokenBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.#authorized(authorization);
    try {
      return await this.vault.accessToken(body);
    } catch (error) {
      if (!(error instanceof NotConnectedError)) throw error;
      void reply.status(404);
      return { error: 'not_connected', message: error.message, connectUrl: error.connectUrl };
    }
  }

  @Post('user')
  @HttpCode(200)
  async user(
    @Headers('authorization') authorization: string | undefined,
    @Body(new ZodPipe(UserBody)) body: z.infer<typeof UserBody>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.#authorized(authorization);
    const userId = await this.vault.resolveUser(body.organizationId, body.userToken);
    if (!userId) {
      void reply.status(401);
      return { error: 'unauthenticated' };
    }
    return { userId };
  }
}
