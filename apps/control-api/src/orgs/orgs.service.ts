/**
 * Organization, members, invitations, teams, and projects (card 3.5). All queries are limited to the same organizationId
 * that the Guard has verified membership in.
 */
import { randomBytes } from 'node:crypto';

import { DiRouterError, ForbiddenError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { type SessionView, SessionsService } from '../auth/sessions.service.js';
import { hashInvite, slugify } from '../common/ids.js';
import { ENV, type Env } from '../env.js';
import { MailService } from '../infra/mail.service.js';
import { McpVaultService } from '../mcp/vault.service.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import {
  canManageMember,
  effectivePermissions,
  missingPermissions,
  type Role,
  ROLE_RANK,
} from '../rbac/permissions.js';

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
/** Device label an organization administrator sees on a member's session. */
export const HIDDEN_DEVICE = 'Hidden';

const notFound = () => new DiRouterError('not_found');

@Injectable()
export class OrgsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(McpVaultService) private readonly mcpVault: McpVaultService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(
    db: AuditClient,
    ctx: OrgContext,
    action: string,
    targetType: string,
    targetId: string,
    diff?: object,
  ) {
    return recordAudit(db, ctx, { action, targetType, targetId, diff });
  }

  async getOrg(ctx: OrgContext) {
    const org = await this.db.organization.findUnique({ where: { id: ctx.organizationId } });
    if (!org) throw notFound();
    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      role: ctx.role,
      dropParams: org.dropParams,
    };
  }

  async updateOrg(
    ctx: OrgContext,
    patch: { name?: string | undefined; dropParams?: boolean | undefined },
  ) {
    const data = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.dropParams !== undefined ? { dropParams: patch.dropParams } : {}),
    };
    await this.db.$transaction(async (tx) => {
      await tx.organization.update({ where: { id: ctx.organizationId }, data });
      await this.#audit(tx, ctx, 'org.updated', 'organization', ctx.organizationId, data);
    });
    return this.getOrg(ctx);
  }

  // ───── Members ─────
  async members(ctx: OrgContext) {
    const rows = await this.db.membership.findMany({
      // Service accounts (card 23.6) are managed on their own page.
      where: {
        organizationId: ctx.organizationId,
        user: { deletedAt: null, isServiceAccount: false },
      },
      include: { user: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({
      userId: m.userId,
      email: m.user.email,
      name: m.user.name,
      role: m.role,
      joinedAt: m.createdAt.toISOString(),
    }));
  }

  /**
   * Rules: you cannot grant a role higher than your own; only OWNER deals with OWNERs; the last OWNER
   * remains; and nobody modifies or removes a member who is more powerful than themselves, whether by
   * base role or by the permissions of a custom role.
   */
  async #checkMemberChange(ctx: OrgContext, userId: string, newRole?: Role) {
    const target = await this.db.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId: ctx.organizationId } },
      include: {
        customRole: { select: { permissions: true } },
        user: { select: { isServiceAccount: true } },
      },
    });
    // A service account's role is changed through /service-accounts, where its tokens are managed.
    if (!target || target.user.isServiceAccount) throw notFound();
    const touchesOwner = target.role === 'OWNER' || newRole === 'OWNER';
    if (touchesOwner && ctx.role !== 'OWNER')
      throw new ForbiddenError('forbidden', { message: 'Only an owner can change owners' });
    if (newRole && ROLE_RANK[newRole] > ROLE_RANK[ctx.role])
      throw new ForbiddenError('forbidden', { message: 'Cannot grant a role above your own' });
    if (
      userId !== ctx.userId &&
      !canManageMember(
        { role: ctx.role, customPermissions: ctx.customPermissions },
        { role: target.role, customPermissions: target.customRole?.permissions },
      )
    )
      throw new ForbiddenError('forbidden', {
        message: 'Cannot change a member with more access than your own',
      });
    if (target.role === 'OWNER' && newRole !== 'OWNER') {
      const owners = await this.db.membership.count({
        where: { organizationId: ctx.organizationId, role: 'OWNER' },
      });
      if (owners <= 1)
        throw new DiRouterError('conflict', {
          message: 'The organization must keep at least one owner',
        });
    }
    return target;
  }

  async changeRole(ctx: OrgContext, userId: string, role: Role, customRoleId?: string | null) {
    const target = await this.#checkMemberChange(ctx, userId, role);
    // Nobody edits their own access: a role change always needs a second, sufficiently powerful
    // member. (Checked after the rules above so the last-owner conflict is still reported as such.)
    if (userId === ctx.userId)
      throw new ForbiddenError('forbidden', { message: 'You cannot change your own role' });
    let nextCustomRoleId = target.customRoleId;
    if (customRoleId !== undefined) {
      if (customRoleId === null) nextCustomRoleId = null;
      else {
        const custom = await this.db.customRole.findFirst({
          where: { id: customRoleId, organizationId: ctx.organizationId },
          select: { id: true, permissions: true },
        });
        if (!custom) throw notFound();
        // Assigning a custom role grants its permissions, so the actor must hold all of them.
        const missing = missingPermissions(
          effectivePermissions(ctx.role, ctx.customPermissions),
          custom.permissions,
        );
        if (missing.length > 0)
          throw new ForbiddenError('forbidden', {
            message: `Cannot assign a custom role with permissions you do not hold: ${missing.join(', ')}`,
          });
        nextCustomRoleId = custom.id;
      }
    }
    const customRoleIdNext = nextCustomRoleId;
    await this.db.$transaction(async (tx) => {
      await tx.membership.update({
        where: { id: target.id },
        data: { role, customRoleId: customRoleIdNext },
      });
      await this.#audit(tx, ctx, 'member.role_changed', 'user', userId, {
        from: target.role,
        to: role,
        ...(customRoleId !== undefined ? { customRoleId: customRoleIdNext } : {}),
      });
    });
    return { userId, role, customRoleId: nextCustomRoleId };
  }

  /**
   * Removing a member also takes away what they can still act with in this organization: the API
   * keys and management tokens they created here are revoked in the same transaction as the
   * membership (as SCIM deactivation does), so a removed person keeps no working credential. Keys
   * and tokens of the member's other organizations are untouched.
   */
  async removeMember(ctx: OrgContext, userId: string) {
    const target = await this.#checkMemberChange(ctx, userId);
    // Their own connections to MCP servers (card 38.1) go with them; dropped first, so a failed
    // removal never leaves a removed member's connections behind.
    const connections = await this.mcpVault.dropMemberConnections(ctx.organizationId, userId);
    await this.db.$transaction(async (tx) => {
      await tx.membership.delete({ where: { id: target.id } });
      const now = new Date();
      const keys = await tx.apiKey.updateMany({
        where: {
          organizationId: ctx.organizationId,
          createdById: userId,
          status: { not: 'REVOKED' },
        },
        data: { status: 'REVOKED', revokedAt: now },
      });
      const tokens = await tx.managementToken.updateMany({
        where: { organizationId: ctx.organizationId, createdById: userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await this.#audit(tx, ctx, 'member.removed', 'user', userId, {
        revokedKeys: keys.count,
        revokedManagementTokens: tokens.count,
        ...(connections > 0 ? { mcpConnectionsRevoked: connections } : {}),
      });
    });
  }

  /**
   * Sessions of a member (card 23.5). Seeing where somebody is signed in, and signing them out, is
   * managing that member: the same "not above your own access" rule as role changes applies.
   */
  async #manageableMember(ctx: OrgContext, userId: string) {
    const target = await this.db.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId: ctx.organizationId } },
      include: { customRole: { select: { permissions: true } } },
    });
    if (!target) throw notFound();
    if (
      userId !== ctx.userId &&
      !canManageMember(
        { role: ctx.role, customPermissions: ctx.customPermissions },
        { role: target.role, customPermissions: target.customRole?.permissions },
      )
    )
      throw new ForbiddenError('forbidden', {
        message: 'Cannot manage a member with more access than your own',
      });
    return target;
  }

  /**
   * A session belongs to the person, not to an organization: one sign-in opens every organization
   * they are a member of. The administrator of one organization therefore sees how many sessions
   * there are, when they started and were last active, but not the address or device (that would
   * expose the member's activity in their other organizations).
   */
  async memberSessions(ctx: OrgContext, userId: string): Promise<SessionView[]> {
    await this.#manageableMember(ctx, userId);
    // The administrator's own current session is not marked: `current` is about the caller.
    return (await this.sessions.list(userId)).map((session) => ({
      ...session,
      device: HIDDEN_DEVICE,
      userAgent: null,
      ip: null,
    }));
  }

  /**
   * Signs the member out everywhere: every refresh token and access token stops working. Sessions
   * are not per organization, so this ends their sessions in other organizations too; the
   * alternative (removing the member) is the only organization-scoped way to cut access.
   */
  async revokeMemberSessions(ctx: OrgContext, userId: string) {
    await this.#manageableMember(ctx, userId);
    const result = await this.sessions.revokeAll(userId, { audit: false });
    await this.#audit(this.db, ctx, 'member.sessions_revoked', 'user', userId, {
      sessions: result.revoked,
    });
    return result;
  }

  // ───── Invitations ─────
  async invitations(ctx: OrgContext) {
    const rows = await this.db.invitation.findMany({
      where: {
        organizationId: ctx.organizationId,
        acceptedAt: null,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      expiresAt: i.expiresAt.toISOString(),
    }));
  }

  async invite(ctx: OrgContext, email: string, role: Role) {
    if (ROLE_RANK[role] > ROLE_RANK[ctx.role] || (role === 'OWNER' && ctx.role !== 'OWNER'))
      throw new ForbiddenError('forbidden', {
        message: 'Cannot invite with a role above your own',
      });
    const normalized = email.toLowerCase();
    const already = await this.db.membership.findFirst({
      where: { organizationId: ctx.organizationId, user: { email: normalized } },
    });
    if (already) throw new DiRouterError('conflict', { message: 'User is already a member' });
    // The DB stores only the token's hash; the token is in the email, or shown once to the inviter
    // when the email could not be sent.
    const token = randomBytes(24).toString('base64url');
    const invitation = await this.db.$transaction(async (tx) => {
      const created = await tx.invitation.create({
        data: {
          id: prefixedId('inv'),
          organizationId: ctx.organizationId,
          email: normalized,
          role,
          tokenHash: hashInvite(token),
          invitedById: ctx.userId,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        },
      });
      await this.#audit(tx, ctx, 'invitation.created', 'invitation', created.id, {
        email: normalized,
        role,
      });
      return created;
    });
    const url = `${this.env.PUBLIC_DASHBOARD_URL.replace(/\/+$/, '')}/invite/${token}`;
    const emailSent = await this.#sendInvite(ctx, invitation, url);
    return {
      id: invitation.id,
      email: normalized,
      role,
      expiresAt: invitation.expiresAt.toISOString(),
      // The link goes to the invitee alone when it was emailed; only an undelivered invitation
      // (no SMTP, or the server refused it) comes back for the inviter to pass on.
      ...(emailSent ? {} : { token, url }),
      emailSent,
    };
  }

  /**
   * Emails the invitation link (card 24.2). Without SMTP, or when the server refuses it, the
   * inviter gets the link in the response instead and can pass it on; that is reported as false.
   */
  async #sendInvite(
    ctx: OrgContext,
    invitation: { id: string; email: string; expiresAt: Date },
    url: string,
  ) {
    if (!this.mail.enabled) return false;
    const org = await this.db.organization.findUnique({
      where: { id: ctx.organizationId },
      select: { name: true },
    });
    const name = org?.name ?? 'DiRouter';
    const sent = await this.mail.send({
      to: invitation.email,
      subject: `You are invited to ${name} on DiRouter`,
      text: [
        `You have been invited to join ${name} on DiRouter.`,
        '',
        `Accept the invitation: ${url}`,
        '',
        `The link works once and expires on ${invitation.expiresAt.toISOString()}.`,
        'If you did not expect this email, you can ignore it.',
      ].join('\n'),
    });
    if (!sent.ok)
      await this.#audit(this.db, ctx, 'invitation.email_failed', 'invitation', invitation.id, {
        error: sent.error,
      });
    else
      await this.db.invitation.update({
        where: { id: invitation.id },
        data: { emailSentAt: new Date() },
      });
    return sent.ok;
  }

  async revokeInvitation(ctx: OrgContext, id: string) {
    await this.db.$transaction(async (tx) => {
      const r = await tx.invitation.updateMany({
        where: { id, organizationId: ctx.organizationId, acceptedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (r.count === 0) throw notFound();
      await this.#audit(tx, ctx, 'invitation.revoked', 'invitation', id);
    });
  }

  // ───── Teams and Projects ─────
  async teams(ctx: OrgContext) {
    return this.db.team.findMany({
      where: { organizationId: ctx.organizationId, deletedAt: null },
      select: { id: true, name: true, slug: true, createdAt: true },
      orderBy: { name: 'asc' },
    });
  }

  async createTeam(ctx: OrgContext, input: { name: string; slug?: string | undefined }) {
    return this.db.$transaction(async (tx) => {
      const team = await tx.team.create({
        data: {
          id: prefixedId('team'),
          organizationId: ctx.organizationId,
          name: input.name,
          slug: input.slug ?? slugify(input.name),
        },
        select: { id: true, name: true, slug: true, createdAt: true },
      });
      await this.#audit(tx, ctx, 'team.created', 'team', team.id, { name: team.name });
      return team;
    });
  }

  async updateTeam(
    ctx: OrgContext,
    id: string,
    input: { name?: string | undefined; slug?: string | undefined },
  ) {
    await this.#own('team', ctx, id);
    return this.db.$transaction(async (tx) => {
      const team = await tx.team.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
        },
        select: { id: true, name: true, slug: true, createdAt: true },
      });
      await this.#audit(tx, ctx, 'team.updated', 'team', id, input);
      return team;
    });
  }

  async deleteTeam(ctx: OrgContext, id: string) {
    await this.#own('team', ctx, id);
    // soft-delete; team projects remain without a team.
    await this.db.$transaction(async (tx) => {
      await tx.team.update({
        where: { id },
        data: { deletedAt: new Date(), slug: `deleted-${id}` },
      });
      await tx.project.updateMany({ where: { teamId: id }, data: { teamId: null } });
      await this.#audit(tx, ctx, 'team.deleted', 'team', id);
    });
  }

  async projects(ctx: OrgContext) {
    return this.db.project.findMany({
      where: { organizationId: ctx.organizationId, deletedAt: null },
      select: { id: true, name: true, slug: true, teamId: true, createdAt: true },
      orderBy: { name: 'asc' },
    });
  }

  async createProject(
    ctx: OrgContext,
    input: { name: string; slug?: string | undefined; teamId?: string | null | undefined },
  ) {
    if (input.teamId) await this.#own('team', ctx, input.teamId);
    return this.db.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          id: prefixedId('prj'),
          organizationId: ctx.organizationId,
          name: input.name,
          slug: input.slug ?? slugify(input.name),
          teamId: input.teamId ?? null,
        },
        select: { id: true, name: true, slug: true, teamId: true, createdAt: true },
      });
      await this.#audit(tx, ctx, 'project.created', 'project', project.id, {
        name: project.name,
      });
      return project;
    });
  }

  async updateProject(
    ctx: OrgContext,
    id: string,
    input: {
      name?: string | undefined;
      slug?: string | undefined;
      teamId?: string | null | undefined;
    },
  ) {
    await this.#own('project', ctx, id);
    if (input.teamId) await this.#own('team', ctx, input.teamId);
    return this.db.$transaction(async (tx) => {
      const project = await tx.project.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
          ...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
        },
        select: { id: true, name: true, slug: true, teamId: true, createdAt: true },
      });
      await this.#audit(tx, ctx, 'project.updated', 'project', id, input);
      return project;
    });
  }

  async deleteProject(ctx: OrgContext, id: string) {
    await this.#own('project', ctx, id);
    await this.db.$transaction(async (tx) => {
      await tx.project.update({
        where: { id },
        data: { deletedAt: new Date(), slug: `deleted-${id}` },
      });
      await this.#audit(tx, ctx, 'project.deleted', 'project', id);
    });
  }

  /** The record must belong to this organization and not be deleted; otherwise 404 (not 403). */
  async #own(kind: 'team' | 'project', ctx: OrgContext, id: string) {
    const where = { id, organizationId: ctx.organizationId, deletedAt: null };
    const found =
      kind === 'team'
        ? await this.db.team.findFirst({ where, select: { id: true } })
        : await this.db.project.findFirst({ where, select: { id: true } });
    if (!found) throw notFound();
  }
}
