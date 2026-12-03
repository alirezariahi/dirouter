/**
 * One place for the shape of an audit row. Pass the transaction client of the change it records,
 * so the change and its history commit together or not at all.
 */
import type { Prisma } from '@dirouter/db';
import { prefixedId } from '@dirouter/shared';

/** The root client or an interactive transaction client. */
export type AuditClient = Pick<Prisma.TransactionClient, 'auditLog'>;

export interface AuditActor {
  organizationId: string;
  /** User or service account; absent for system actions. */
  userId?: string | null | undefined;
  ip?: string | undefined;
}

export interface AuditEntry {
  action: string;
  targetType: string;
  targetId?: string | null | undefined;
  /** Stored as JSON; `undefined` fields are dropped. */
  diff?: object | undefined;
  /** When the event happened, if not now (e.g. a decision taken before it was stored). */
  at?: Date | undefined;
}

export async function recordAudit(
  db: AuditClient,
  actor: AuditActor,
  entry: AuditEntry,
): Promise<void> {
  await db.auditLog.create({
    data: {
      id: prefixedId('aud'),
      organizationId: actor.organizationId,
      ...(actor.userId ? { actorUserId: actor.userId } : {}),
      ...(actor.ip ? { ip: actor.ip } : {}),
      action: entry.action,
      targetType: entry.targetType,
      ...(entry.targetId ? { targetId: entry.targetId } : {}),
      ...(entry.at ? { createdAt: entry.at } : {}),
      ...(entry.diff
        ? { diff: JSON.parse(JSON.stringify(entry.diff)) as Prisma.InputJsonObject }
        : {}),
    },
  });
}
