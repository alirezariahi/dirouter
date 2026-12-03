import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { McpController } from './mcp.controller.js';
import { McpService } from './mcp.service.js';
import { McpToolPoliciesController } from './tool-policies.controller.js';
import { McpToolPoliciesService } from './tool-policies.service.js';
import { McpVirtualServersController } from './virtual-servers.controller.js';
import { McpVirtualServersService } from './virtual-servers.service.js';

@Module({
  controllers: [McpController, McpVirtualServersController, McpToolPoliciesController],
  providers: [McpService, McpVirtualServersService, McpToolPoliciesService, OrgGuard],
})
export class McpModule {}
