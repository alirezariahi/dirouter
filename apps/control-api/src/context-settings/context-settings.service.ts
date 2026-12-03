/**
 * What the gateway does when no candidate has enough context for a request (card 43.3): fail
 * (`error`, the default), drop the oldest turns (`truncate`), or replace them with a summary
 * written by `summaryModel` (`summarize`). It reaches the gateway on every key of the
 * organization with the next config snapshot.
 */
import { DiRouterError, prefixedId } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

export type OverflowMode = 'error' | 'truncate' | 'summarize';

export interface ContextSettings {
  overflow: OverflowMode;
  summaryModel: string | null;
}

@Injectable()
export class ContextSettingsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  async get(org: OrgContext): Promise<ContextSettings> {
    const row = await this.db.organization.findUnique({
      where: { id: org.organizationId },
      select: { contextOverflow: true, contextSummaryModel: true },
    });
    if (!row) throw new DiRouterError('not_found');
    return {
      overflow: row.contextOverflow as OverflowMode,
      summaryModel: row.contextSummaryModel,
    };
  }

  async update(org: OrgContext, input: ContextSettings): Promise<ContextSettings> {
    if (input.overflow === 'summarize' && !input.summaryModel)
      throw new DiRouterError('validation_failed', {
        message: 'summarize needs a summaryModel',
        param: 'summaryModel',
      });
    await this.db.organization.update({
      where: { id: org.organizationId },
      data: { contextOverflow: input.overflow, contextSummaryModel: input.summaryModel },
    });
    await this.db.auditLog.create({
      data: {
        id: prefixedId('aud'),
        organizationId: org.organizationId,
        actorUserId: org.userId,
        ...(org.ip ? { ip: org.ip } : {}),
        action: 'context.settings_updated',
        targetType: 'organization',
        targetId: org.organizationId,
        diff: { overflow: input.overflow, summaryModel: input.summaryModel },
      },
    });
    this.snapshots.schedule('context settings updated', 0);
    return this.get(org);
  }
}
