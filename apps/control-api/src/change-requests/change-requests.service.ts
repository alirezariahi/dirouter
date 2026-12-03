/**
 * Change requests: the four-eyes principle for sensitive changes (card 22.2).
 *
 * When an organization turns on `changeApprovalRequired`, the sensitive operations registered here
 * do not run when asked. A pending request is recorded instead, and the change is applied
 * automatically once a second person approves it:
 *
 * - the requester can never approve their own request (cancelling it is allowed). A request made
 *   with a management token is the service account's, so the person who created that token, and
 *   the person who created the service account, cannot approve it either;
 * - the approver needs the operation's permission, and the change is applied as the approver, so
 *   every check of the operation (e.g. "no role above your own") applies to them too;
 * - a request is decided once: the status moves away from PENDING atomically before anything runs;
 * - requests expire after seven days.
 *
 * Operations register themselves (see `register`) from their own modules, so this module depends
 * on none of them.
 */
import type { Prisma } from '@dirouter/db';
import { DiRouterError, ForbiddenError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { actingHumanId } from '../auth/acting-human.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { canAny, type Permission } from '../rbac/permissions.js';

export const CHANGE_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface SensitiveOperation<P> {
  /** Permission the approver needs; the requester needed it to ask. */
  permission: Permission;
  /** Human-readable summary for the list, e.g. "Delete provider OpenAI". */
  describe(ctx: OrgContext, payload: P): Promise<string> | string;
  targetId?(payload: P): string | undefined;
  apply(ctx: OrgContext, payload: P): Promise<unknown>;
}

export interface Gate {
  /** The pending request when approval is required; undefined when the change may run now. */
  changeRequest?: ReturnType<ChangeRequestsService['view']>;
}

/** The root client or a transaction client, for the request row. */
type RequestClient = Pick<Prisma.TransactionClient, 'changeRequest'>;

type Row = NonNullable<Awaited<ReturnType<PrismaService['client']['changeRequest']['findFirst']>>>;

@Injectable()
export class ChangeRequestsService {
  readonly #operations = new Map<string, SensitiveOperation<never>>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  get db() {
    return this.prisma.client;
  }

  register<P>(kind: string, operation: SensitiveOperation<P>): void {
    this.#operations.set(kind, operation);
  }

  view(row: Row) {
    return {
      id: row.id,
      kind: row.kind,
      targetId: row.targetId,
      summary: row.summary,
      payload: row.payload,
      status: row.status.toLowerCase(),
      requestedById: row.requestedById,
      requestedByHumanId: row.requestedByHumanId,
      decidedById: row.decidedById,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      reason: row.reason,
      error: row.error,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }

  #operation(kind: string) {
    const operation = this.#operations.get(kind);
    if (!operation) throw new Error(`unknown change request kind ${kind}`);
    return operation;
  }

  async approvalRequired(organizationId: string): Promise<boolean> {
    const org = await this.db.organization.findUnique({
      where: { id: organizationId },
      select: { changeApprovalRequired: true },
    });
    return org?.changeApprovalRequired === true;
  }

  /**
   * Called by a sensitive endpoint before it acts: records a request and returns it when the
   * organization requires approval; otherwise returns nothing and the endpoint goes ahead.
   */
  async gate(ctx: OrgContext, kind: string, payload: object): Promise<Gate> {
    if (!(await this.approvalRequired(ctx.organizationId))) return {};
    const operation = this.#operation(kind) as unknown as SensitiveOperation<object>;
    const id = prefixedId('chr');
    const summary = (await operation.describe(ctx, payload)).slice(0, 300);
    const human = ctx.tokenId ? await actingHumanId(this.db, ctx) : null;
    const row = await this.db.$transaction(async (tx) => {
      const created = await tx.changeRequest.create({
        data: {
          id,
          organizationId: ctx.organizationId,
          kind,
          targetId: operation.targetId?.(payload) ?? null,
          payload: payload as never,
          summary,
          requestedById: ctx.userId,
          requestedByHumanId: human,
          expiresAt: new Date(Date.now() + CHANGE_REQUEST_TTL_MS),
        },
      });
      await this.#audit(tx, ctx, 'change_request.created', id, { kind, summary });
      return created;
    });
    return { changeRequest: this.view(row) };
  }

  async list(ctx: OrgContext, status?: string) {
    await this.#expire(ctx.organizationId);
    const rows = await this.db.changeRequest.findMany({
      where: {
        organizationId: ctx.organizationId,
        ...(status ? { status: status.toUpperCase() as Row['status'] } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((row) => this.view(row));
  }

  async #expire(organizationId: string) {
    await this.db.changeRequest.updateMany({
      where: { organizationId, status: 'PENDING', expiresAt: { lt: new Date() } },
      data: { status: 'EXPIRED' },
    });
  }

  async #pending(ctx: OrgContext, id: string) {
    await this.#expire(ctx.organizationId);
    const row = await this.db.changeRequest.findFirst({
      where: { id, organizationId: ctx.organizationId },
    });
    if (!row) throw new DiRouterError('not_found');
    if (row.status !== 'PENDING')
      throw new DiRouterError('conflict', {
        message: `This request is already ${row.status.toLowerCase()}`,
      });
    return row;
  }

  /** Moves a pending request to its decided state once; false when someone else was faster. */
  async #decide(
    db: RequestClient,
    row: Row,
    ctx: OrgContext,
    status: Row['status'],
    reason?: string,
  ) {
    const claimed = await db.changeRequest.updateMany({
      where: { id: row.id, status: 'PENDING' },
      data: {
        status,
        decidedById: ctx.userId,
        decidedAt: new Date(),
        ...(reason ? { reason: reason.slice(0, 500) } : {}),
      },
    });
    if (claimed.count !== 1)
      throw new DiRouterError('conflict', { message: 'This request was already decided' });
  }

  async approve(ctx: OrgContext, id: string) {
    const row = await this.#pending(ctx, id);
    if (await this.#isRequester(row, ctx.userId))
      throw new ForbiddenError('forbidden', {
        message: 'A change request must be approved by someone other than its requester',
      });
    const operation = this.#operation(row.kind);
    if (!canAny(ctx.role, ctx.customPermissions, operation.permission))
      throw new ForbiddenError('forbidden', {
        message: `Approving this change needs the ${operation.permission} permission`,
      });
    // The claim and the approver's decision commit together, before the operation runs, so a
    // request is never applied twice and the approval is on record whatever happens next. The
    // operation writes its own change and audit row in its own transactions; `applied` or
    // `failed` below records its outcome.
    await this.db.$transaction(async (tx) => {
      await this.#decide(tx, row, ctx, 'APPLIED');
      await this.#audit(tx, ctx, 'change_request.approved', id, {
        kind: row.kind,
        summary: row.summary,
        requestedById: row.requestedById,
      });
    });
    try {
      await operation.apply(ctx, row.payload as never);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.db.$transaction(async (tx) => {
        await tx.changeRequest.update({
          where: { id },
          data: { status: 'FAILED', error: message.slice(0, 500) },
        });
        await this.#audit(tx, ctx, 'change_request.failed', id, { kind: row.kind, error: message });
      });
      return this.view(await this.db.changeRequest.findUniqueOrThrow({ where: { id } }));
    }
    await this.#audit(this.db, ctx, 'change_request.applied', id, {
      kind: row.kind,
      summary: row.summary,
      requestedById: row.requestedById,
    });
    return this.view(await this.db.changeRequest.findUniqueOrThrow({ where: { id } }));
  }

  /**
   * Whether `userId` is, or stands behind, the requester: the requester itself, the person whose
   * management token made the request, or the person who created the requesting service account.
   */
  async #isRequester(row: Row, userId: string): Promise<boolean> {
    if (row.requestedById === userId || row.requestedByHumanId === userId) return true;
    const account = await this.db.serviceAccount.findUnique({
      where: { userId: row.requestedById },
      select: { createdById: true },
    });
    return account !== null && account.createdById === userId;
  }

  /** Rejection by an approver, or cancellation by the requester. */
  async reject(ctx: OrgContext, id: string, reason?: string) {
    const row = await this.#pending(ctx, id);
    const own = row.requestedById === ctx.userId;
    if (!own && !canAny(ctx.role, ctx.customPermissions, this.#operation(row.kind).permission))
      throw new ForbiddenError('forbidden');
    await this.db.$transaction(async (tx) => {
      await this.#decide(tx, row, ctx, own ? 'CANCELLED' : 'REJECTED', reason);
      await this.#audit(tx, ctx, own ? 'change_request.cancelled' : 'change_request.rejected', id, {
        kind: row.kind,
        ...(reason ? { reason } : {}),
      });
    });
    return this.view(await this.db.changeRequest.findUniqueOrThrow({ where: { id } }));
  }

  #audit(db: AuditClient, ctx: OrgContext, action: string, targetId: string, diff: object) {
    return recordAudit(db, ctx, { action, targetType: 'change_request', targetId, diff });
  }
}
