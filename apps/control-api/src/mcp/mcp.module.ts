import { Module } from '@nestjs/common';

import { OrgGuard } from '../rbac/org.guard.js';
import { McpController } from './mcp.controller.js';
import { McpService } from './mcp.service.js';
import { McpVirtualServersController } from './virtual-servers.controller.js';
import { McpVirtualServersService } from './virtual-servers.service.js';

@Module({
  controllers: [McpController, McpVirtualServersController],
  providers: [McpService, McpVirtualServersService, OrgGuard],
})
export class McpModule {}
