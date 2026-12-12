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
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { SessionSchema } from '../auth/auth.controller.js';
import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, ZodPipe } from '../common/zod.js';
import { HumanOnly, Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { OrgsService } from './orgs.service.js';
import { ChangeRequestsService } from '../change-requests/change-requests.service.js';
import { sendGated } from '../change-requests/gated.js';
import type { FastifyReply } from 'fastify';

const RoleSchema = z.enum(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']);
const Name = z.string().trim().min(1).max(100);
const SlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and dashes');

export const OrgPatch = z
  .object({
    name: Name.optional(),
    /** Card 31.4: drop parameters a model cannot take (true, default) or answer them with a 400. */
    dropParams: z.boolean().optional(),
  })
  .refine((body) => body.name !== undefined || body.dropParams !== undefined, {
    message: 'name or dropParams is required',
  });
const OrgView = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  role: RoleSchema,
  dropParams: z.boolean(),
});
export const RoleBody = z.object({
  role: RoleSchema,
  /** Optional custom role (card 14.3); null clears it. */
  customRoleId: z.string().nullable().optional(),
});
export const InviteBody = z.object({ email: z.email().max(254), role: RoleSchema });
export const TeamBody = z.object({ name: Name, slug: SlugSchema.optional() });
export const TeamPatch = TeamBody.partial();
export const ProjectBody = z.object({
  name: Name,
  slug: SlugSchema.optional(),
  teamId: z.string().nullable().optional(),
});
export const ProjectPatch = ProjectBody.partial();

const Team = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  createdAt: z.string(),
});
const Project = Team.extend({ teamId: z.string().nullable() });
const Member = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: RoleSchema,
  joinedAt: z.string(),
});
const Invitation = z.object({
  id: z.string(),
  email: z.string(),
  role: RoleSchema,
  expiresAt: z.string(),
});

@ApiTags('organizations')
@ApiBearerAuth()
@Controller('orgs/:orgId')
@UseGuards(AccessGuard, OrgGuard)
export class OrgsController {
  constructor(
    @Inject(OrgsService) private readonly orgs: OrgsService,
    @Inject(ChangeRequestsService) private readonly changes: ChangeRequestsService,
  ) {
    changes.register<{
      userId: string;
      role: z.infer<typeof RoleSchema>;
      customRoleId?: string | null;
    }>('member.role', {
      permission: 'members:write',
      targetId: (p) => p.userId,
      describe: async (ctx, p) => {
        const member = (await this.orgs.members(ctx)).find((m) => m.userId === p.userId);
        return `Change the role of ${member?.email ?? p.userId} to ${p.role}`;
      },
      apply: (ctx, p) => this.orgs.changeRole(ctx, p.userId, p.role, p.customRoleId),
    });
  }

  @Get()
  @RequirePermission('org:read')
  @ApiZodOk(OrgView)
  get(@Org() org: OrgContext) {
    return this.orgs.getOrg(org);
  }

  @Patch()
  @RequirePermission('org:write')
  @ApiZodBody(OrgPatch)
  @ApiZodOk(OrgView)
  rename(@Org() org: OrgContext, @Body(new ZodPipe(OrgPatch)) body: z.infer<typeof OrgPatch>) {
    return this.orgs.updateOrg(org, body);
  }

  @Get('members')
  @RequirePermission('members:read')
  @ApiZodOk(z.array(Member))
  members(@Org() org: OrgContext) {
    return this.orgs.members(org);
  }

  @Patch('members/:userId')
  @RequirePermission('members:write')
  @ApiZodBody(RoleBody)
  @ApiZodOk(z.object({ userId: z.string(), role: RoleSchema, customRoleId: z.string().nullable() }))
  async role(
    @Org() org: OrgContext,
    @Param('userId') userId: string,
    @Body(new ZodPipe(RoleBody)) body: z.infer<typeof RoleBody>,
    @Res() reply: FastifyReply,
  ) {
    const gate = await this.changes.gate(org, 'member.role', {
      userId,
      role: body.role,
      ...(body.customRoleId !== undefined ? { customRoleId: body.customRoleId } : {}),
    });
    return sendGated(reply, gate, () =>
      this.orgs.changeRole(org, userId, body.role, body.customRoleId),
    );
  }

  @Delete('members/:userId')
  @HttpCode(204)
  @RequirePermission('members:write')
  @ApiNoContentResponse()
  async removeMember(@Org() org: OrgContext, @Param('userId') userId: string) {
    await this.orgs.removeMember(org, userId);
  }

  /**
   * Sessions are the member's account-wide sign-ins, not this organization's, so an administrator
   * sees when and how each was opened but not its address or device, and only from a dashboard
   * session (never with a management token).
   */
  @Get('members/:userId/sessions')
  @HumanOnly()
  @RequirePermission('members:write')
  @ApiZodOk(z.array(SessionSchema), 'Active sessions of a member, without IP address or device')
  memberSessions(@Org() org: OrgContext, @Param('userId') userId: string) {
    return this.orgs.memberSessions(org, userId);
  }

  @Post('members/:userId/sessions/revoke')
  @HumanOnly()
  @HttpCode(200)
  @RequirePermission('members:write')
  @ApiZodOk(z.object({ revoked: z.int() }), 'The member was signed out of all devices')
  revokeMemberSessions(@Org() org: OrgContext, @Param('userId') userId: string) {
    return this.orgs.revokeMemberSessions(org, userId);
  }

  @Get('invitations')
  @RequirePermission('members:read')
  @ApiZodOk(z.array(Invitation))
  invitations(@Org() org: OrgContext) {
    return this.orgs.invitations(org);
  }

  @Post('invitations')
  @RequirePermission('invites:write')
  @ApiZodBody(InviteBody)
  @ApiZodOk(
    Invitation.extend({
      /** Only when the invitation could not be emailed: the link for the inviter to pass on. */
      token: z.string().optional(),
      url: z.string().optional(),
      emailSent: z.boolean(),
    }),
    'Emailed to the invitee; when it could not be, the link is returned this once instead',
  )
  invite(@Org() org: OrgContext, @Body(new ZodPipe(InviteBody)) body: z.infer<typeof InviteBody>) {
    return this.orgs.invite(org, body.email, body.role);
  }

  @Delete('invitations/:id')
  @HttpCode(204)
  @RequirePermission('invites:write')
  @ApiNoContentResponse()
  async revoke(@Org() org: OrgContext, @Param('id') id: string) {
    await this.orgs.revokeInvitation(org, id);
  }

  @Get('teams')
  @RequirePermission('teams:read')
  @ApiZodOk(z.array(Team))
  teams(@Org() org: OrgContext) {
    return this.orgs.teams(org);
  }

  @Post('teams')
  @RequirePermission('teams:write')
  @ApiZodBody(TeamBody)
  @ApiZodOk(Team)
  createTeam(@Org() org: OrgContext, @Body(new ZodPipe(TeamBody)) body: z.infer<typeof TeamBody>) {
    return this.orgs.createTeam(org, body);
  }

  @Patch('teams/:id')
  @RequirePermission('teams:write')
  @ApiZodBody(TeamPatch)
  @ApiZodOk(Team)
  updateTeam(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(TeamPatch)) body: z.infer<typeof TeamPatch>,
  ) {
    return this.orgs.updateTeam(org, id, body);
  }

  @Delete('teams/:id')
  @HttpCode(204)
  @RequirePermission('teams:write')
  @ApiNoContentResponse()
  async deleteTeam(@Org() org: OrgContext, @Param('id') id: string) {
    await this.orgs.deleteTeam(org, id);
  }

  @Get('projects')
  @RequirePermission('projects:read')
  @ApiZodOk(z.array(Project))
  projects(@Org() org: OrgContext) {
    return this.orgs.projects(org);
  }

  @Post('projects')
  @RequirePermission('projects:write')
  @ApiZodBody(ProjectBody)
  @ApiZodOk(Project)
  createProject(
    @Org() org: OrgContext,
    @Body(new ZodPipe(ProjectBody)) body: z.infer<typeof ProjectBody>,
  ) {
    return this.orgs.createProject(org, body);
  }

  @Patch('projects/:id')
  @RequirePermission('projects:write')
  @ApiZodBody(ProjectPatch)
  @ApiZodOk(Project)
  updateProject(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(ProjectPatch)) body: z.infer<typeof ProjectPatch>,
  ) {
    return this.orgs.updateProject(org, id, body);
  }

  @Delete('projects/:id')
  @HttpCode(204)
  @RequirePermission('projects:write')
  @ApiNoContentResponse()
  async deleteProject(@Org() org: OrgContext, @Param('id') id: string) {
    await this.orgs.deleteProject(org, id);
  }
}
