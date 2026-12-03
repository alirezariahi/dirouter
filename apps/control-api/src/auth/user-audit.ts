/**
 * Audit rows for account-level security events (MFA, passkeys). The audit log is organization
 * scoped, so the event is recorded in every organization the user belongs to; each organization's
 * auditors then see changes to the second factors of their own members.
 *
 * Pass the transaction client of the change the event records, so the change and its rows commit
 * together or not at all; the service itself is still accepted for callers not yet converted.
 */
import type { Prisma } from '@dirouter/db';
import { prefixedId } from '@dirouter/shared';

import type { PrismaService } from '../infra/prisma.service.js';

/** The root client's service or an interactive transaction client. */
export type UserAuditClient =
  PrismaService | Pick<Prisma.TransactionClient, 'membership' | 'auditLog'>;

export interface UserAuditEvent {
  userId: string;
  action: string;
  targetType: string;
  targetId: string;
  ip?: string | undefined;
  /** Never put secrets, codes or key material here. */
  diff?: Record<string, string | number | boolean | null>;
}

export async function auditUserEvent(
  client: UserAuditClient,
  event: UserAuditEvent,
): Promise<void> {
  const db = 'client' in client ? client.client : client;
  const memberships = await db.membership.findMany({
    where: { userId: event.userId, organization: { deletedAt: null } },
    select: { organizationId: true },
  });
  if (memberships.length === 0) return;
  await db.auditLog.createMany({
    data: memberships.map((membership) => ({
      id: prefixedId('aud'),
      organizationId: membership.organizationId,
      actorUserId: event.userId,
      ...(event.ip ? { ip: event.ip } : {}),
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      ...(event.diff ? { diff: event.diff } : {}),
    })),
  });
}
