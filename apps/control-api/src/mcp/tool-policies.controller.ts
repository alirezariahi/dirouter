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
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';

import { AccessGuard } from '../auth/auth.guard.js';
import { ApiZodBody, ApiZodOk, JsonListSchema, JsonObjectSchema, ZodPipe } from '../common/zod.js';
import { Org, OrgGuard, type OrgContext, RequirePermission } from '../rbac/org.guard.js';
import { McpToolPoliciesService } from './tool-policies.service.js';

const PolicyFields = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().optional(),
  priority: z.int().min(0).max(1_000_000).optional(),
  mode: z.enum(['enforce', 'log_only']).optional(),
  /** `approval` (card 38.5): the call waits for an approver. */
  effect: z.enum(['allow', 'deny', 'approval']),
  condition: z.string().trim().min(1).max(2_000),
  message: z.string().max(500).nullable().optional(),
  approvalTimeoutSeconds: z.int().min(10).max(86_400).nullable().optional(),
  approvalChannelIds: z.array(z.string().min(1).max(100)).max(20).optional(),
});
const PolicyPatch = PolicyFields.partial().refine((v) => Object.keys(v).length > 0, 'empty patch');
const Text = z.string().max(500);
/** A sample call to try the policies on (card 38.4). */
const EvaluateBody = z.object({
  identity: z
    .object({
      key: Text,
      user: Text,
      role: Text,
      team: Text,
      project: Text,
      organization: Text,
      end_user: Text,
    })
    .partial()
    .default({}),
  tool: z.object({
    name: z.string().max(300),
    server: Text.optional(),
    upstream: Text.optional(),
    full_name: Text.optional(),
    virtual_server: Text.optional(),
    args: z.record(z.string(), z.unknown()).default({}),
  }),
  method: z.enum(['tools/list', 'tools/call']).default('tools/call'),
  /** Unsaved policies to try instead of the stored ones. */
  policies: z
    .array(PolicyFields.extend({ id: z.string().optional() }))
    .max(200)
    .optional(),
});
const EvaluateResult = z.object({
  effect: z.string(),
  decidedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  logOnly: z.array(z.object({ id: z.string(), name: z.string(), effect: z.string() })),
});

/** Tool access policies with expressions and a log-only mode (card 38.4). */
@ApiTags('mcp')
@ApiBearerAuth()
@Controller('orgs/:orgId/mcp/policies')
@UseGuards(AccessGuard, OrgGuard)
export class McpToolPoliciesController {
  constructor(@Inject(McpToolPoliciesService) private readonly policies: McpToolPoliciesService) {}

  @Get()
  @RequirePermission('mcp:read')
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext) {
    return this.policies.list(org);
  }

  @Post()
  @RequirePermission('mcp:write')
  @ApiZodBody(PolicyFields)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(PolicyFields)) body: z.infer<typeof PolicyFields>,
  ) {
    return this.policies.create(org, body);
  }

  @Post('evaluate')
  @HttpCode(200)
  @RequirePermission('mcp:write')
  @ApiZodBody(EvaluateBody)
  @ApiZodOk(EvaluateResult, 'What the policies decide for one sample call')
  evaluate(
    @Org() org: OrgContext,
    @Body(new ZodPipe(EvaluateBody)) body: z.infer<typeof EvaluateBody>,
  ) {
    const name = body.tool.name;
    const split = name.indexOf('__');
    const server = body.tool.server ?? (split > 0 ? name.slice(0, split) : '');
    const upstream = body.tool.upstream ?? (split > 0 ? name.slice(split + 2) : name);
    return this.policies.evaluate(
      org,
      {
        identity: {
          key: '',
          user: '',
          role: '',
          team: '',
          project: '',
          end_user: '',
          ...body.identity,
          organization: body.identity.organization ?? org.organizationId,
        },
        tool: {
          name,
          server,
          upstream,
          full_name: body.tool.full_name ?? (server ? `${server}__${upstream}` : name),
          virtual_server: body.tool.virtual_server ?? '',
          args: body.tool.args,
        },
        request: { method: body.method },
      },
      body.policies,
    );
  }

  @Patch(':id')
  @RequirePermission('mcp:write')
  @ApiZodBody(PolicyPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(PolicyPatch)) body: z.infer<typeof PolicyPatch>,
  ) {
    return this.policies.update(org, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('mcp:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.policies.remove(org, id);
  }
}
