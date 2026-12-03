/**
 * Cache control of an organization (card 43.1): the ceiling on how long the gateway keeps an
 * exact-cache answer, and purges by model, project or namespace. A purge deletes the Valkey entries
 * at once and is logged for the gateway replicas, which drop their in-memory copies within a
 * second (`purgeExactCache` in @dirouter/shared). A purge of everything, a project or a model also
 * deletes the matching semantic cache entries (card 13.2); those have no namespace (a namespaced
 * request never uses the semantic cache), so a namespace purge leaves them alone.
 */
import { DiRouterError, purgeExactCache } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { SemanticCacheService } from '../semantic-cache/semantic-cache.service.js';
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
    @Inject(SemanticCacheService) private readonly semantic: SemanticCacheService,
  ) {}

  get db() {
    return this.prisma.client;
  }

  #audit(db: AuditClient, org: OrgContext, action: string, diff: object) {
    return recordAudit(db, org, {
      action,
      targetType: 'cache',
      targetId: org.organizationId,
      diff,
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
    await this.db.$transaction(async (tx) => {
      await tx.organization.update({
        where: { id: org.organizationId },
        data: { cacheMaxTtlSeconds: input.maxTtlSeconds },
      });
      await this.#audit(tx, org, 'cache.settings_updated', { maxTtlSeconds: input.maxTtlSeconds });
    });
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
    // Semantic entries are never namespaced: a namespace purge has nothing to remove there.
    let semanticDeleted = 0;
    if (input.namespace === undefined) {
      try {
        // The semantic delete is a database write: it and the audit row commit together.
        semanticDeleted = await this.db.$transaction(async (tx) => {
          const deleted = await this.semantic.purgeScope(
            { organizationId: org.organizationId, projectId, modelId },
            tx,
          );
          await this.#audit(tx, org, 'cache.purged', {
            ...purge,
            deleted: result.deleted,
            semanticDeleted: deleted,
          });
          return deleted;
        });
      } catch {
        // The exact purge already happened in Valkey and cannot be rolled back; the row says the
        // semantic part failed (best effort: the database may be what is down). A retry is safe.
        await this.#audit(this.db, org, 'cache.purged', {
          ...purge,
          deleted: result.deleted,
          semanticFailed: true,
        }).catch(() => undefined);
        throw new DiRouterError('service_unavailable', {
          message:
            'The exact cache was purged, but the semantic cache store is unavailable; retry the purge',
        });
      }
    } else {
      // Only Valkey changed: nothing in the database to pair the row with.
      await this.#audit(this.db, org, 'cache.purged', { ...purge, deleted: result.deleted });
    }
    return {
      purged: {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
      },
      deletedEntries: result.deleted,
      deletedSemanticEntries: semanticDeleted,
      seq: result.seq,
    };
  }
}
