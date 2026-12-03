/**
 * Human approval of sensitive MCP tool calls (card 38.5).
 *
 * A call an `approval` policy matched does not run yet. The gateway writes it to Valkey as a
 * pending approval (`mcpApprovalKey`), publishes a `requested` event (the worker stores it for the
 * dashboard's inbox and notifies the policy's channels: webhook, Telegram, Slack, email) and holds
 * the call, polling the approval, until an approver decides in control-api or the deadline passes.
 * Approved: the call runs. Rejected, or the deadline passed: the call is refused and never reaches
 * the upstream server. The expiry is atomic against a decision (both are Lua scripts on the same
 * hash), so a late approval cannot run a call the client was already told was refused.
 *
 * Without Valkey there is nobody to ask: a sensitive call is refused.
 */
import {
  MCP_APPROVAL_EXPIRE_LUA,
  type McpApprovalEvent,
  mcpApprovalKey,
} from '@dirouter/contracts';
import { type Logger, prefixedId } from '@dirouter/shared';
import type { Redis } from 'ioredis';

/** How long a decided or expired approval stays readable in Valkey after its deadline. */
const KEEP_MS = 24 * 3_600_000;

export type ApprovalOutcome =
  | { status: 'approved'; id: string; decidedBy: string }
  | { status: 'rejected'; id: string; decidedBy: string; comment: string }
  | { status: 'expired'; id: string }
  | { status: 'unavailable'; id?: undefined };

export interface ApprovalBrokerOptions {
  redis?: Redis | undefined;
  /** Destination of approval events (the `mcp-calls` queue); never awaited. */
  publish?: ((event: McpApprovalEvent) => void) | undefined;
  logger: Logger;
  /** How often a waiting call looks at its approval. */
  pollMs?: number;
}

export type ApprovalRequest = Omit<McpApprovalEvent, 'type' | 'id' | 'requestedAt' | 'deadline'> & {
  timeoutSeconds: number;
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export class ApprovalBroker {
  readonly stats = { requested: 0, approved: 0, rejected: 0, expired: 0 };

  constructor(private readonly options: ApprovalBrokerOptions) {}

  /**
   * Whether approval `id` of the organization was given for arguments of hash `argumentsHash` (a
   * later round of the same call).
   */
  async isApproved(id: string, organizationId: string, argumentsHash: string): Promise<boolean> {
    const redis = this.options.redis;
    if (!redis) return false;
    try {
      const [status, organization, hash] = await redis.hmget(
        mcpApprovalKey(id),
        'status',
        'organizationId',
        'argumentsHash',
      );
      return status === 'approved' && organization === organizationId && hash === argumentsHash;
    } catch {
      return false;
    }
  }

  /**
   * Asks for approval and waits for the decision or the deadline. `signal` (the client going
   * away) stops the wait early; the approval then simply expires unanswered.
   */
  async decide(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome> {
    const { redis, publish, logger } = this.options;
    if (!redis || !publish) return { status: 'unavailable' };
    const { timeoutSeconds, ...fields } = request;
    const id = prefixedId('mca');
    const requestedAt = Date.now();
    const deadline = requestedAt + timeoutSeconds * 1_000;
    const event: McpApprovalEvent = {
      type: 'requested',
      id,
      ...fields,
      requestedAt: new Date(requestedAt).toISOString(),
      deadline: new Date(deadline).toISOString(),
    };
    const key = mcpApprovalKey(id);
    try {
      await redis
        .multi()
        .hset(key, {
          status: 'pending',
          organizationId: request.organizationId,
          deadline: String(deadline),
          ...(request.argumentsHash ? { argumentsHash: request.argumentsHash } : {}),
          request: JSON.stringify(event),
        })
        .pexpireat(key, deadline + KEEP_MS)
        .exec();
    } catch (error) {
      logger.warn({ err: error }, 'MCP approval could not be stored');
      return { status: 'unavailable' };
    }
    this.stats.requested++;
    publish(event);

    const pollMs = this.options.pollMs ?? 1_000;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) break;
      await sleep(Math.min(pollMs, left), signal);
      try {
        const [status, decidedBy, comment] = await redis.hmget(
          key,
          'status',
          'decidedBy',
          'comment',
        );
        if (status === 'approved') {
          this.stats.approved++;
          return { status: 'approved', id, decidedBy: decidedBy ?? '' };
        }
        if (status === 'rejected') {
          this.stats.rejected++;
          return { status: 'rejected', id, decidedBy: decidedBy ?? '', comment: comment ?? '' };
        }
        if (status === 'expired') break;
      } catch (error) {
        // Valkey went away: keep trying until the deadline, then the call is refused.
        logger.warn({ err: error, approval: id }, 'MCP approval poll failed');
      }
    }
    // The deadline: expire it, unless a decision landed at the very last moment.
    try {
      const final = await redis.eval(MCP_APPROVAL_EXPIRE_LUA, 1, key);
      if (final === 'approved' || final === 'rejected') {
        const [decidedBy, comment] = await redis.hmget(key, 'decidedBy', 'comment');
        if (final === 'approved') {
          this.stats.approved++;
          return { status: 'approved', id, decidedBy: decidedBy ?? '' };
        }
        this.stats.rejected++;
        return { status: 'rejected', id, decidedBy: decidedBy ?? '', comment: comment ?? '' };
      }
    } catch (error) {
      logger.warn({ err: error, approval: id }, 'MCP approval expiry failed');
    }
    this.stats.expired++;
    publish({ ...event, type: 'expired' });
    return { status: 'expired', id };
  }
}
