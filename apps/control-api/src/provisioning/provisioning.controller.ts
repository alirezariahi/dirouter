/**
 * The provisioning API (card 36.3): what a customer's own backend calls with a management key to
 * give each of its users an API key with limits and a budget, and to read the balance and usage.
 * The same services as the dashboard and the portal do the work, so a key created here is the
 * same kind of key, with the same checks and the same audit trail.
 *
 * `ManagementKeysController` below is the other half: the routes people use (in the portal) to
 * create and revoke the management keys themselves. A management key can never use them.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { DiRouterError } from '@dirouter/shared';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { parseIpRule } from '../auth/management-token.js';
import { UsageService } from '../billing/usage.service.js';
import { WalletsService } from '../billing/wallets.service.js';
import { ChangeRequestsService } from '../change-requests/change-requests.service.js';
import { sendGated } from '../change-requests/gated.js';
import {
  ApiZodBody,
  ApiZodOk,
  ApiZodQuery,
  JsonListSchema,
  JsonObjectSchema,
  ZodPipe,
} from '../common/zod.js';
import { PrismaService } from '../infra/prisma.service.js';
import { KeyBody, KeyPatch } from '../keys/keys.controller.js';
import { KeysService } from '../keys/keys.service.js';
import { HumanOnly, Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { ProvisioningGuard } from './provisioning.guard.js';
import { ProvisioningService } from './provisioning.service.js';

/** Like a key of the dashboard, but the project is optional: the default project is used. */
export const ProvisionKeyBody = KeyBody.omit({ projectId: true }).extend({
  projectId: z.string().min(1).optional(),
});
const ListQuery = z.object({
  projectId: z.string().optional(),
  /** Revoked and expired keys are left out unless asked for. */
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});
const UsageQuery = z.object({
  /** First UTC day, inclusive (default: 30 days before `to`). */
  from: z.iso.date().optional(),
  /** Day after the last one, exclusive (default: tomorrow). */
  to: z.iso.date().optional(),
});
const Balance = z.object({
  currency: z.literal('USD'),
  /** Prepaid organizations stop at zero; others are invoiced. */
  prepaid: z.boolean(),
  balanceUsd: z.string(),
  /** Reserved by requests that are still running. */
  heldUsd: z.string(),
  availableUsd: z.string(),
});

@ApiTags('provisioning')
@ApiBearerAuth()
@Controller('provisioning')
@UseGuards(ProvisioningGuard)
export class ProvisioningController {
  constructor(
    @Inject(KeysService) private readonly keys: KeysService,
    @Inject(ChangeRequestsService) private readonly changes: ChangeRequestsService,
    @Inject(WalletsService) private readonly wallets: WalletsService,
    @Inject(UsageService) private readonly usage: UsageService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  /** The project named in the request, or the organization's default project. */
  async #project(org: OrgContext, projectId?: string): Promise<string> {
    if (projectId) return projectId;
    const projects = await this.prisma.client.project.findMany({
      where: { organizationId: org.organizationId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, slug: true },
    });
    const project = projects.find((p) => p.slug === 'default') ?? projects[0];
    if (!project)
      throw new DiRouterError('validation_failed', {
        message: 'The organization has no project; name one with projectId',
      });
    return project.id;
  }

  @Get('keys')
  @RequirePermission('keys:read')
  @ApiZodQuery(ListQuery)
  @ApiZodOk(JsonListSchema, 'The API keys of the organization, without their secrets')
  async list(@Org() org: OrgContext, @Query(new ZodPipe(ListQuery)) q: z.infer<typeof ListQuery>) {
    const keys = await this.keys.list(org, q.projectId);
    return q.includeInactive
      ? keys
      : keys.filter((key) => key.state === 'active' || key.state === 'rotating');
  }

  @Post('keys')
  @RequirePermission('keys:write')
  @ApiZodBody(ProvisionKeyBody)
  @ApiZodOk(JsonObjectSchema, 'The key with its secret in `key`; the secret is shown only here')
  async create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(ProvisionKeyBody)) body: z.infer<typeof ProvisionKeyBody>,
  ) {
    return this.keys.create(org, { ...body, projectId: await this.#project(org, body.projectId) });
  }

  @Get('keys/:id')
  @RequirePermission('keys:read')
  @ApiZodOk(JsonObjectSchema)
  get(@Org() org: OrgContext, @Param('id') id: string) {
    return this.keys.get(org, id);
  }

  /** Changes name, limits, expiry or budgets; an organization with approvals on gets 202. */
  @Patch('keys/:id')
  @RequirePermission('keys:write')
  @ApiZodBody(KeyPatch)
  @ApiZodOk(JsonObjectSchema)
  async update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(KeyPatch)) body: z.infer<typeof KeyPatch>,
    @Res() reply: FastifyReply,
  ) {
    await this.keys.get(org, id);
    // The same rule as in the dashboard: a budget change may need a second person (card 22.2).
    const gate =
      body.budgets !== undefined || (await this.keys.changesModelBudgets(org, id, body))
        ? await this.changes.gate(org, 'key.budgets', { keyId: id, patch: body })
        : {};
    return sendGated(reply, gate, () => this.keys.update(org, id, body));
  }

  /** Revokes the key; the gateway refuses it from its next configuration snapshot on. */
  @Delete('keys/:id')
  @HttpCode(200)
  @RequirePermission('keys:write')
  @ApiZodOk(JsonObjectSchema, 'The key, now with state `revoked`')
  revoke(@Org() org: OrgContext, @Param('id') id: string) {
    return this.keys.revoke(org, id);
  }

  @Get('balance')
  @RequirePermission('billing:read')
  @ApiZodOk(Balance)
  async balance(@Org() org: OrgContext): Promise<z.infer<typeof Balance>> {
    const { prepaid, wallet } = await this.wallets.summary(org.organizationId);
    const zero = '0.00000000';
    return {
      currency: 'USD',
      prepaid,
      balanceUsd: wallet?.balanceUsd ?? zero,
      heldUsd: wallet?.heldUsd ?? zero,
      availableUsd: wallet?.availableUsd ?? zero,
    };
  }

  /** Usage and what it cost, in total and per day, model and key. */
  @Get('usage')
  @RequirePermission('usage:read')
  @ApiZodQuery(UsageQuery)
  @ApiZodOk(JsonObjectSchema)
  usageReport(
    @Org() org: OrgContext,
    @Query(new ZodPipe(UsageQuery)) q: z.infer<typeof UsageQuery>,
  ) {
    return this.usage.usage(org.organizationId, q.from, q.to);
  }
}

export const ManagementKeyBody = z.object({
  name: z.string().trim().min(1).max(100),
  /** Days until the key expires; null means it never expires. */
  expiresInDays: z.int().min(1).max(730).nullable().default(null),
  /** Addresses or CIDR ranges the key may be used from; empty allows every address. */
  allowedIps: z
    .array(
      z
        .string()
        .trim()
        .max(64)
        .refine((value) => parseIpRule(value) !== undefined, 'Not an IP address or CIDR range'),
    )
    .max(50)
    .default([]),
});
const ManagementKeyView = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  allowedIps: z.array(z.string()),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});

/** Management keys themselves: created and revoked by people, never with a management key. */
@ApiTags('provisioning')
@ApiBearerAuth()
@Controller('orgs/:orgId/management-keys')
@UseGuards(AccessGuard, OrgGuard)
@HumanOnly()
export class ManagementKeysController {
  constructor(@Inject(ProvisioningService) private readonly provisioning: ProvisioningService) {}

  @Get()
  @RequirePermission('members:read')
  @ApiZodOk(z.array(ManagementKeyView), 'Management keys that still work, without their secrets')
  list(@Org() org: OrgContext) {
    return this.provisioning.list(org);
  }

  @Post()
  @RequirePermission('security:write')
  @ApiZodBody(ManagementKeyBody)
  @ApiZodOk(
    ManagementKeyView.extend({ scopes: z.array(z.string()), key: z.string() }),
    'The management key is in `key`, only this once',
  )
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(ManagementKeyBody)) body: z.infer<typeof ManagementKeyBody>,
  ) {
    return this.provisioning.create(org, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('security:write')
  @ApiNoContentResponse({ description: 'Revoked; its next request is refused' })
  async revoke(@Org() org: OrgContext, @Param('id') id: string) {
    await this.provisioning.revoke(org, id);
  }
}
