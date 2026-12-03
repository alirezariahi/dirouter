/**
 * What a tool call passes through between "the tool exists for this key" and the upstream call
 * (epic 38): the tool access policies (card 38.4). The MCP gateway asks `enter` once per call and
 * reports the end of the call to the pass it got back.
 */
import type {
  McpCallRecord,
  McpServerConfig,
  McpVirtualServerConfig,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import type { FastifyRequest } from 'fastify';

import type { LoadedConfig } from '../config-store.js';
import { checkTool, deniedMessage, policyTrace } from './policy.js';
import type { ToolTarget } from './toolset.js';
import { McpUpstreamError } from './upstream.js';

/** JSON-RPC error of a call the gate refused (a server error in the -32000 range). */
export const POLICY_DENIED = -32003;

/** A refused call; the MCP gateway answers it like an upstream error. */
export class ToolGateError extends McpUpstreamError {
  constructor(code: number, message: string) {
    super(message, code);
    this.name = 'ToolGateError';
  }
}

/** Fields the gate adds to the call's log entry. */
export type GateFields = Pick<McpCallRecord, 'policy'>;

export type GatePass =
  | { ok: true; fields: GateFields; finish(outcome: 'success' | 'error'): void }
  | { ok: false; fields: GateFields; error: ToolGateError };

export interface ToolCall {
  config: LoadedConfig;
  key: VirtualKeyConfig;
  req: FastifyRequest;
  vs: McpVirtualServerConfig | undefined;
  target: ToolTarget<McpServerConfig> & { server: McpServerConfig };
  args: Record<string, unknown>;
}

export class ToolGate {
  // eslint-disable-next-line @typescript-eslint/require-await
  async enter(call: ToolCall): Promise<GatePass> {
    const fields: GateFields = {};
    const decision = checkTool(
      call.config.snapshot,
      call.key,
      call.req,
      call.vs,
      call.target,
      call.args,
      'tools/call',
    );
    if (decision) fields.policy = policyTrace(decision);
    if (decision?.effect === 'deny')
      return {
        ok: false,
        fields,
        error: new ToolGateError(POLICY_DENIED, deniedMessage(decision, call.target.name)),
      };
    return { ok: true, fields, finish: () => undefined };
  }
}
