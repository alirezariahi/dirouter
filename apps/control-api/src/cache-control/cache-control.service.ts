/**
 * Cache control of an organization (card 43.1): the ceiling on how long the gateway keeps an
 * exact-cache answer, and purges by model, project or namespace. A purge deletes the Valkey entries
 * at once and is logged for the gateway replicas, which drop their in-memory copies within a
 * second (`purgeExactCache` in @dirouter/shared).
 */
import { DiRouterError, prefixedId, purgeExactCache } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

export interface PurgeInput {
  projectId?: string | undefined;
  /** A model id or slug of the organization (or a public platform model it uses). */
  model?: string | undefined;
  namespace?: string | undefined;
}

@Injectable()
export class CacheControlService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  async #audit(org: OrgContext, action: string, diff: object) {
    await this.db.auditLog.create({
      data: {
        id: prefixedId('aud'),
        organizationId: org.organizationId,
        actorUserId: org.userId,
        ...(org.ip ? { ip: org.ip } : {}),
        action,
        targetType: 'cache',
        targetId: org.organizationId,
        diff,
      },
    });
  }

  async settings(org: OrgContext) {
    const row = await this.db.organization.findUnique({
      where: { id: org.organizationId },
      select: { cacheMaxTtlSeconds: true },
    });
    if (!row) throw new DiRouterError('not_found');
    return { maxTtlSeconds: row.cacheMaxTtlSeconds };
  }

  async updateSettings(org: OrgContext, input: { maxTtlSeconds: number | null }) {
    await this.db.organization.update({
      where: { id: org.organizationId },
      data: { cacheMaxTtlSeconds: input.maxTtlSeconds },
    });
    await this.#audit(org, 'cache.settings_updated', { maxTtlSeconds: input.maxTtlSeconds });
    this.snapshots.schedule('cache settings updated', 0);
    return this.settings(org);
  }

  async purge(org: OrgContext, input: PurgeInput) {
    let projectId: string | undefined;
    if (input.projectId !== undefined) {
      const project = await this.db.project.findFirst({
        where: { id: input.projectId, organizationId: org.organizationId },
        select: { id: true },
      });
      if (!project)
        throw new DiRouterError('not_found', { message: 'Project not found', param: 'projectId' });
      projectId = project.id;
    }
    let modelId: string | undefined;
    if (input.model !== undefined) {
      const platform = await this.db.organization.findFirst({
        where: { isPlatform: true },
        select: { id: true },
      });
      const models = await this.db.model.findMany({
        where: {
          deletedAt: null,
          OR: [{ id: input.model }, { slug: input.model }],
        },
        select: { id: true, organizationId: true, isPublic: true },
      });
      // The organization's own model first; a public platform model it uses keeps its answers
      // in entries of this organization too.
      const model =
        models.find((m) => m.organizationId === org.organizationId) ??
        models.find((m) => m.organizationId === platform?.id && m.isPublic);
      if (!model)
        throw new DiRouterError('not_found', { message: 'Model not found', param: 'model' });
      modelId = model.id;
    }
    const purge = {
      organizationId: org.organizationId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    };
    let result: { seq: number; deleted: number };
    try {
      result = await purgeExactCache(this.valkey.client, purge);
    } catch {
      throw new DiRouterError('service_unavailable', {
        message: 'The cache store (Valkey) is unavailable; nothing was purged',
      });
    }
    await this.#audit(org, 'cache.purged', { ...purge, deleted: result.deleted });
    return {
      purged: {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
      },
      deletedEntries: result.deleted,
      seq: result.seq,
    };
  }
}
