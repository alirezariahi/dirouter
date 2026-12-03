import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { McpApprovalsController } from './approvals.controller.js';
import { McpApprovalsService } from './approvals.service.js';
import { McpController } from './mcp.controller.js';
import { McpService } from './mcp.service.js';
import { McpToolLimitsController } from './tool-limits.controller.js';
import { McpToolLimitsService } from './tool-limits.service.js';
import { McpToolPoliciesController } from './tool-policies.controller.js';
import { McpToolPoliciesService } from './tool-policies.service.js';
import { McpVirtualServersController } from './virtual-servers.controller.js';
import { McpVirtualServersService } from './virtual-servers.service.js';

@Module({
  controllers: [
    McpController,
    McpVirtualServersController,
    McpToolPoliciesController,
    McpApprovalsController,
    McpToolLimitsController,
  ],
  providers: [
    McpService,
    McpVirtualServersService,
    McpToolPoliciesService,
    McpApprovalsService,
    McpToolLimitsService,
    OrgGuard,
  ],
})
export class McpModule {}
