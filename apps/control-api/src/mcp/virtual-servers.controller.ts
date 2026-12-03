import { McpVirtualTool } from '@dirouter/contracts';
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
import { McpVirtualServersService } from './virtual-servers.service.js';

const Ids = z.array(z.string().min(1).max(100)).max(200);
const VirtualServerFields = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'lowercase letters, digits and dashes'),
  description: z.string().max(1_000).nullable().optional(),
  enabled: z.boolean().optional(),
  tools: z.array(McpVirtualTool).max(500),
  teamIds: Ids.optional(),
  projectIds: Ids.optional(),
  keyIds: Ids.optional(),
});
const VirtualServerPatch = VirtualServerFields.partial().refine(
  (v) => Object.keys(v).length > 0,
  'empty patch',
);

/** Virtual MCP servers and toolsets (card 38.2). */
@ApiTags('mcp')
@ApiBearerAuth()
@Controller('orgs/:orgId/mcp/virtual-servers')
@UseGuards(AccessGuard, OrgGuard)
export class McpVirtualServersController {
  constructor(
    @Inject(McpVirtualServersService) private readonly servers: McpVirtualServersService,
  ) {}

  @Get()
  @RequirePermission('mcp:read')
  @ApiZodOk(JsonListSchema)
  list(@Org() org: OrgContext) {
    return this.servers.list(org);
  }

  @Post()
  @RequirePermission('mcp:write')
  @ApiZodBody(VirtualServerFields)
  @ApiZodOk(JsonObjectSchema)
  create(
    @Org() org: OrgContext,
    @Body(new ZodPipe(VirtualServerFields)) body: z.infer<typeof VirtualServerFields>,
  ) {
    return this.servers.create(org, body);
  }

  @Get(':id')
  @RequirePermission('mcp:read')
  @ApiZodOk(JsonObjectSchema)
  get(@Org() org: OrgContext, @Param('id') id: string) {
    return this.servers.get(org, id);
  }

  @Patch(':id')
  @RequirePermission('mcp:write')
  @ApiZodBody(VirtualServerPatch)
  @ApiZodOk(JsonObjectSchema)
  update(
    @Org() org: OrgContext,
    @Param('id') id: string,
    @Body(new ZodPipe(VirtualServerPatch)) body: z.infer<typeof VirtualServerPatch>,
  ) {
    return this.servers.update(org, id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('mcp:write')
  @ApiNoContentResponse()
  async remove(@Org() org: OrgContext, @Param('id') id: string) {
    await this.servers.remove(org, id);
  }
}
