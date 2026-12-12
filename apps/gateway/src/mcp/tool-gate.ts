/**
 * What a tool call passes through between "the tool exists for this key" and the upstream call
 * (epic 38), in this order: the tool access policies (card 38.4), the tool's rate limits, budgets
 * and wallet when it is priced (card 38.6), and, for a call a policy marks as sensitive, a human
 * approval (card 38.5). The MCP gateway asks `enter` once per call and reports the end of the call
 * to the pass it got back.
 */
import { randomUUID } from 'node:crypto';

import {
  MCP_APPROVAL_DEFAULT_TIMEOUT_SECONDS,
  type McpApprovalEvent,
  type McpCallRecord,
  type McpServerConfig,
  type McpVirtualServerConfig,
  type UsageEvent,
  type VirtualKeyConfig,
} from '@dirouter/contracts';
import type { Logger } from '@dirouter/shared';
import type { FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

import type { LoadedConfig } from '../config-store.js';
import { ApprovalBroker } from './approval.js';
import { approvalArguments, argumentsHash } from './mask.js';
import { checkTool, deniedMessage, policyTrace } from './policy.js';
import { type CallOutcome, type MeterPass, ToolMeter, type ToolMeterDeps } from './tool-limits.js';
import type { ToolTarget } from './toolset.js';
import { McpUpstreamError } from './upstream.js';

/** JSON-RPC error of a call the gate refused (a server error in the -32000 range). */
export const POLICY_DENIED = -32003;
/** JSON-RPC error of a call over a tool's rate limit, budget or credit (card 38.6). */
export const TOOL_LIMITED = -32004;

/** The HTTP answer of a refused call sent alone (429 for a full window), by request. */
const httpAnswers = new WeakMap<
  FastifyRequest,
  { status: number; headers: Record<string, string> }
>();

/** The HTTP status and headers a refused call asks for, if any. */
export function gateHttpAnswer(req: FastifyRequest) {
  return httpAnswers.get(req);
}

/** A refused call; the MCP gateway answers it like an upstream error. */
export class ToolGateError extends McpUpstreamError {
  constructor(code: number, message: string) {
    super(message, code);
    this.name = 'ToolGateError';
  }
}

/** Fields the gate adds to the call's log entry. */
export type GateFields = Pick<McpCallRecord, 'policy' | 'approvalId' | 'costUsd'>;

export type GatePass =
  | {
      ok: true;
      fields: GateFields;
      /**
       * Ends the call: `success`, `error` (the tool reported one), `failed` (no answer from the
       * server) or `denied` (refused before it was forwarded: not charged). Returns the fields it
       * adds to the log entry (the price charged).
       */
      finish(outcome: CallOutcome): GateFields;
      /**
       * The hash of the arguments an approver approved (card 38.5): the call may only run with
       * exactly these arguments.
       */
      approvedHash?: string | undefined;
      /**
       * The logical call this pass admits (card 38.3): the same over all its rounds, and the one
       * call its approval, if it needed one, was used by.
       */
      callId: string;
    }
  | { ok: false; fields: GateFields; error: ToolGateError };

export interface ToolCall {
  config: LoadedConfig;
  key: VirtualKeyConfig;
  req: FastifyRequest;
  vs: McpVirtualServerConfig | undefined;
  target: ToolTarget<McpServerConfig> & { server: McpServerConfig };
  args: Record<string, unknown>;
  /** The member the call is made for: the key's user, or the one X-DiRouter-User-Token named. */
  userId?: string | undefined;
  /**
   * A later round of a call whose pass is not held here (card 38.3), resumed with a sealed ticket
   * that was used just now for the first and only time. The approval its first round got is not
   * asked again: it was used by that logical call (`callId`) and is valid for it alone. The
   * tool's limits count the round like any call, since no held pass was taken over.
   */
  resume?: { approvalId?: string | undefined; callId?: string | undefined } | undefined;
}

/** A pass the gate let through. */
export type OpenGatePass = Extract<GatePass, { ok: true }>;

export interface ToolGateOptions extends Omit<ToolMeterDeps, 'emitUsage'> {
  logger: Logger;
  /** Usage events of priced tool calls (card 38.6). */
  emitUsage?: ((event: UsageEvent) => void) | undefined;
  /** Shared state between replicas: pending approvals. */
  redis?: Redis | undefined;
  /** Destination of approval events (the `mcp-calls` queue). */
  recordApproval?: ((event: McpApprovalEvent) => void) | undefined;
  /** How often a call waiting for approval looks at it (default 1 s). */
  approvalPollMs?: number | undefined;
}

const refuse = (fields: GateFields, message: string): GatePass => ({
  ok: false,
  fields,
  error: new ToolGateError(POLICY_DENIED, message),
});

export class ToolGate {
  #approvals: ApprovalBroker | undefined;
  readonly #meter: ToolMeter;

  /** Options are read when first needed, so the gate can be built before its owner is. */
  constructor(private readonly options: () => ToolGateOptions) {
    this.#meter = new ToolMeter(() => this.options());
  }

  get approvals(): ApprovalBroker {
    const options = this.options();
    return (this.#approvals ??= new ApprovalBroker({
      redis: options.redis,
      publish: options.recordApproval,
      logger: options.logger,
      ...(options.approvalPollMs ? { pollMs: options.approvalPollMs } : {}),
    }));
  }

  async enter(call: ToolCall): Promise<GatePass> {
    const fields: GateFields = {};
    const { key, target, req } = call;
    const decision = checkTool(
      call.config.snapshot,
      key,
      req,
      call.vs,
      target,
      call.args,
      'tools/call',
      call.userId,
    );
    if (decision) fields.policy = policyTrace(decision);
    if (decision?.effect === 'deny') return refuse(fields, deniedMessage(decision, target.name));

    // Rate limits, budgets and price of the tool (card 38.6), before anybody is asked to approve.
    // A resumed round counts too: it took over no held pass, so nothing of it was counted here.
    const metered = await this.#meter.enter(call.config, key, req, target.qualified);
    if (!metered.ok) {
      httpAnswers.set(req, { status: metered.status, headers: metered.headers });
      return { ok: false, fields, error: new ToolGateError(TOOL_LIMITED, metered.message) };
    }
    const meter: MeterPass = metered;

    // What an approval binds: the hash of the full arguments, and the one logical call using it.
    const hash = argumentsHash(call.args);
    const callId = call.resume?.callId ?? randomUUID();
    let approvedHash: string | undefined;
    const approvedBefore = call.resume?.approvalId;
    if (
      decision?.effect === 'approval' &&
      approvedBefore &&
      call.resume?.callId &&
      (await this.approvals.use(approvedBefore, key.organizationId, hash, callId))
    ) {
      fields.approvalId = approvedBefore;
      approvedHash = hash;
    } else if (decision?.effect === 'approval' && decision.decidedBy) {
      const shown = approvalArguments(call.args);
      const policy = decision.decidedBy;
      // A human is never asked to approve what they cannot see: when secrets would hide most of
      // the arguments (or a lot of them), the call is refused before anybody is asked.
      if (shown.tooMuchMasked) {
        meter.finish('denied');
        return refuse(
          fields,
          `Tool call '${target.name}' needs an approval, but ${String(shown.masked.characters)} of its ${String(shown.characters)} argument characters look like secrets an approver cannot be shown; send the secrets another way (a credential the gateway holds) and call again`,
        );
      }
      const endUser = req.headers['x-dirouter-user'];
      // The client going away ends the wait: nobody is left to run the call for.
      const gone = new AbortController();
      const onClose = () => {
        gone.abort();
      };
      const socket = req.raw.socket as typeof req.raw.socket | null;
      socket?.once('close', onClose);
      let outcome;
      try {
        outcome = await this.approvals.decide(
          {
            organizationId: key.organizationId,
            projectId: key.projectId,
            virtualKeyId: key.id,
            serverId: target.server.id,
            ...(call.vs ? { virtualServerId: call.vs.id } : {}),
            tool: target.tool,
            toolName: target.name,
            arguments: shown.value,
            argumentsHash: hash,
            ...(shown.truncated ? { argumentsTruncated: true } : {}),
            // The approver is told that something is hidden, and how much.
            ...(shown.masked.spans > 0
              ? {
                  maskedContent: true,
                  maskedSpans: shown.masked.spans,
                  maskedCharacters: shown.masked.characters,
                }
              : {}),
            policyId: policy.id,
            policyName: policy.name,
            channelIds: policy.approvalChannelIds ?? [],
            ...(typeof endUser === 'string' ? { endUser: endUser.slice(0, 200) } : {}),
            ...(call.userId ? { userId: call.userId } : {}),
            timeoutSeconds: policy.approvalTimeoutSeconds ?? MCP_APPROVAL_DEFAULT_TIMEOUT_SECONDS,
          },
          gone.signal,
        );
      } finally {
        socket?.off('close', onClose);
      }
      if (outcome.status !== 'approved') meter.finish('denied');
      if (outcome.id) fields.approvalId = outcome.id;
      if (outcome.status === 'unavailable')
        return refuse(fields, `Tool '${target.name}' needs an approval, which is unavailable`);
      if (outcome.status === 'expired')
        return refuse(fields, `Tool call '${target.name}' was not approved before the deadline`);
      if (outcome.status === 'rejected')
        return refuse(
          fields,
          `Tool call '${target.name}' was rejected by an approver${outcome.comment ? `: ${outcome.comment}` : ''}`,
        );
      // The approval is used by this call, atomically and once: no other call can run with it.
      if (!(await this.approvals.use(outcome.id, key.organizationId, hash, callId))) {
        meter.finish('denied');
        return refuse(
          fields,
          `Tool call '${target.name}' was approved, but the approval could not be used; send the request again`,
        );
      }
      approvedHash = hash;
    }
    return {
      ok: true,
      fields,
      callId,
      ...(approvedHash ? { approvedHash } : {}),
      finish: (outcome) => {
        const costUsd = meter.finish(outcome);
        return costUsd ? { costUsd } : {};
      },
    };
  }
}
