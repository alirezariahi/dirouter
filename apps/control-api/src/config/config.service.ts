/**
 * Versioned config: list/diff/rollback and YAML export/import (card 17.1).
 * YAML export is JSON text, which is valid YAML 1.2; import accepts JSON or a simple YAML subset.
 * Import validates the whole image before anything is written (atomic on invalid input).
 *
 * Scoping rule (the snapshot is one image for every organization, the routes are per organization):
 * - Reads return only the caller organization's slice, with credential ciphertexts and key hashes
 *   replaced by a placeholder (see config.scope.ts).
 * - Import and rollback replace only the caller organization's slice of the published image; other
 *   organizations' entities are carried over unchanged. When the instance has more than one
 *   organization they additionally require the OWNER role.
 * - Gateway `settings` are instance-wide (the gateway applies the proxy, tracing endpoints, body
 *   logging, prices, timeouts and fail modes to every organization), so they belong to the
 *   operator: reading them, and any write that changes them (PUT settings, or an import or
 *   rollback whose settings differ from the current ones), requires the platform organization,
 *   and a write also its OWNER role. Other organizations' version views, diffs and exports leave
 *   the settings out, their rollback keeps the current settings, and their version list shows
 *   only the reasons of versions they published.
 */
import { ConfigSnapshot, GatewaySettings } from '@dirouter/contracts';
import { DiRouterError, ForbiddenError, ssrfGuardEnforced } from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { ENV, type Env } from '../env.js';
import { assertGuardrailUrls } from '../guardrails/guardrails.service.js';
import { settingsUrlIssues } from './settings-urls.js';
import { PrismaService } from '../infra/prisma.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { diff, parseConfigText } from './config.diff.js';
import {
  mergeOrgSlice,
  type OrgOwnedIds,
  orgView,
  prepareImport,
  sliceForOrg,
  withCurrentBaselineCopies,
} from './config.scope.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';

@Injectable()
export class ConfigService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * The latest versions. A reason is free text of whoever published the version (an import or a
   * rollback reason, or the request that changed the configuration), so the platform organization
   * sees every reason and another organization only those of the versions it published itself.
   */
  async list(org: OrgContext) {
    const rows = await this.prisma.client.configVersion.findMany({
      orderBy: { version: 'desc' },
      select: { version: true, checksum: true, reason: true, createdAt: true },
      take: 100,
    });
    if (await this.#isPlatform(org)) return rows;
    const own = await this.#ownVersions(
      org,
      rows.map((row) => row.version),
    );
    return rows.map((row) => ({ ...row, reason: own.has(row.version) ? row.reason : null }));
  }

  /** Versions among `versions` that the organization published itself (import or rollback). */
  async #ownVersions(org: OrgContext, versions: number[]): Promise<Set<number>> {
    const rows = await this.prisma.client.auditLog.findMany({
      where: {
        organizationId: org.organizationId,
        action: { in: ['config.imported', 'config.rolled_back'] },
        targetId: { in: versions.map(String) },
      },
      select: { targetId: true },
    });
    return new Set(rows.map((row) => Number(row.targetId)));
  }

  async #isPlatform(org: OrgContext): Promise<boolean> {
    const home = await this.prisma.client.organization.findUnique({
      where: { id: org.organizationId },
      select: { isPlatform: true },
    });
    return home?.isPlatform === true;
  }

  async #row(version: number) {
    const row = Number.isInteger(version)
      ? await this.prisma.client.configVersion.findUnique({ where: { version } })
      : null;
    if (!row) throw new DiRouterError('not_found', { message: 'version not found', status: 404 });
    return row;
  }

  async #latest() {
    const latest = await this.prisma.client.configVersion.findFirst({
      orderBy: { version: 'desc' },
    });
    if (!latest)
      throw new DiRouterError('not_found', { message: 'no config version yet', status: 404 });
    return latest;
  }

  /** The caller organization's view: its own slice, and the gateway settings for the operator. */
  async #view(org: OrgContext) {
    const settings = await this.#isPlatform(org);
    return (snapshot: unknown) => orgView(snapshot, org.organizationId, { settings });
  }

  /**
   * One version as the caller organization may see it: own slice, secrets replaced, and the
   * reason under the rule of `list`.
   */
  async get(org: OrgContext, version: number) {
    const [row, view] = await Promise.all([this.#row(version), this.#view(org)]);
    const { baseChecksum: _baseChecksum, ...rest } = row;
    const reason =
      (await this.#isPlatform(org)) ||
      (await this.#ownVersions(org, [row.version])).has(row.version)
        ? row.reason
        : null;
    return { ...rest, reason, snapshot: view(row.snapshot) };
  }

  async diff(org: OrgContext, from: number, to: number) {
    const [a, b, view] = await Promise.all([this.#row(from), this.#row(to), this.#view(org)]);
    return { from, to, changes: diff(view(a.snapshot), view(b.snapshot)).slice(0, 1000) };
  }

  #requireOwner(org: OrgContext, why: string): void {
    if (org.role !== 'OWNER')
      throw new ForbiddenError('forbidden', { message: `Requires the OWNER role: ${why}` });
  }

  /**
   * The gateway settings apply to every organization of the instance, so only the operator may
   * read them, and only the operator's OWNER may change them. The owner of a customer
   * organization (every self-service sign-up is one) is refused like any other member.
   */
  async #requireOperator(org: OrgContext, write: boolean): Promise<void> {
    if (!(await this.#isPlatform(org)))
      throw new ForbiddenError('forbidden', {
        message:
          "The gateway settings are instance-wide: only the operator's organization can use them",
      });
    if (write) this.#requireOwner(org, 'the gateway settings are instance-wide');
  }

  /**
   * The addresses in the settings that the gateway connects to pass the outbound address policy
   * (see settings-urls.ts). Only the operator writes them, and it may use private addresses.
   */
  async #checkSettingsUrls(org: OrgContext, settings: unknown): Promise<void> {
    const issues = await settingsUrlIssues(settings, {
      production: ssrfGuardEnforced(this.env.NODE_ENV) && !(await this.#isPlatform(org)),
    });
    const [first] = issues;
    if (first) this.#invalid(`invalid gateway settings at ${first.path}: ${first.message}`, issues);
  }

  /**
   * Import and rollback publish an image for the whole instance. With a single organization the
   * `config:write` permission is enough; with several, only an OWNER may do it (and even then
   * only the caller organization's slice is replaced). Changing the instance-wide gateway
   * settings always requires the OWNER of the platform organization.
   */
  async #authorizeImageWrite(
    org: OrgContext,
    settingsChange: boolean,
    settings: unknown,
  ): Promise<void> {
    if (settingsChange) {
      await this.#requireOperator(org, true);
      await this.#checkSettingsUrls(org, settings);
    }
    const organizations = await this.prisma.client.organization.count({
      where: { deletedAt: null },
    });
    if (organizations > 1) this.#requireOwner(org, 'the instance has more than one organization');
  }

  async #ownedIds(org: OrgContext): Promise<OrgOwnedIds> {
    const where = { organizationId: org.organizationId };
    const db = this.prisma.client;
    const [projects, teams, keys, budgets, members] = await Promise.all([
      db.project.findMany({ where, select: { id: true } }),
      db.team.findMany({ where, select: { id: true } }),
      db.apiKey.findMany({
        where: {
          ...where,
          status: 'ACTIVE',
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        select: { id: true },
      }),
      db.budget.findMany({ where, select: { id: true } }),
      db.membership.findMany({ where, select: { userId: true } }),
    ]);
    const ids = (rows: { id: string }[]) => new Set(rows.map((row) => row.id));
    return {
      projectIds: ids(projects),
      teamIds: ids(teams),
      keyIds: ids(keys),
      budgetIds: ids(budgets),
      userIds: new Set(members.map((m) => m.userId)),
    };
  }

  #invalid(message: string, issues: { path: string; message: string }[]): never {
    throw new DiRouterError('invalid_request', {
      message,
      status: 400,
      meta: { issues: issues.slice(0, 20) },
    });
  }

  /**
   * The addresses the imported service and webhook guardrails call pass the outbound address
   * policy exactly as when a policy is saved through the guardrails API (SSRF, cards 39.1 and
   * 39.2): an import is no way around it.
   */
  async #checkGuardrailUrls(org: OrgContext, slice: Record<string, unknown>): Promise<void> {
    const guardrails = Array.isArray(slice.guardrails)
      ? (slice.guardrails as Record<string, unknown>[])
      : [];
    const platform = await this.#isPlatform(org);
    const issues: { path: string; message: string }[] = [];
    for (const [index, guardrail] of guardrails.entries()) {
      if (guardrail.baselineOf !== undefined) continue;
      const config =
        guardrail.config && typeof guardrail.config === 'object'
          ? (guardrail.config as Record<string, unknown>)
          : {};
      try {
        await assertGuardrailUrls(String(guardrail.type), config, {
          production: ssrfGuardEnforced(this.env.NODE_ENV) && !platform,
        });
      } catch (error) {
        issues.push({
          path: `guardrails.${String(index)}.config`,
          message: (error as Error).message,
        });
      }
    }
    const [first] = issues;
    if (first)
      this.#invalid(`invalid guardrail address at ${first.path}: ${first.message}`, issues);
  }

  #audit(db: AuditClient, org: OrgContext, action: string, targetId: string, diff: object) {
    return recordAudit(db, org, { action, targetType: 'config', targetId, diff });
  }

  async rollback(org: OrgContext, version: number, reason: string) {
    const [target, latest] = await Promise.all([this.#row(version), this.#latest()]);
    const current = latest.snapshot as { settings?: unknown };
    // The gateway settings are not part of another organization's view (nor its diff), so its
    // rollback leaves them as they are; only the operator's rollback takes them back too (and then
    // needs its OWNER when they differ).
    const settings = (await this.#isPlatform(org))
      ? ((target.snapshot as { settings?: unknown }).settings ?? {})
      : (current.settings ?? {});
    const settingsChange = diff(current.settings ?? {}, settings).length > 0;
    await this.#authorizeImageWrite(org, settingsChange, settings);
    // Only the caller organization's slice goes back in time. A key that was revoked or has
    // expired since that version stays out: rollback must not bring a revoked key back to life.
    // Stricter copies of baseline guardrails stay as they are now (an old one may be weaker than
    // the baseline is now), as on import.
    const slice = withCurrentBaselineCopies(
      sliceForOrg(target.snapshot, org.organizationId),
      latest.snapshot,
      org.organizationId,
    );
    const { keyIds } = await this.#ownedIds(org);
    slice.virtualKeys = (slice.virtualKeys as { id?: unknown }[]).filter((key) =>
      keyIds.has(String(key.id)),
    );
    const parsed = ConfigSnapshot.safeParse(
      mergeOrgSlice(latest.snapshot, slice, org.organizationId, settings),
    );
    if (!parsed.success)
      throw new DiRouterError('invalid_request', {
        message: 'stored snapshot is invalid',
        status: 400,
      });
    const published = await this.snapshots.publishSnapshot(
      parsed.data,
      `rollback to v${String(version)}: ${reason}`,
    );
    // SnapshotService commits the image in its own transaction; the audit row follows it.
    await this.#audit(this.prisma.client, org, 'config.rolled_back', String(published), {
      rolledBackTo: version,
      reason,
      settingsChanged: settingsChange,
    });
    return { version: published, rolledBackTo: version };
  }

  /** Stored gateway settings plus the effective values after defaults (card 17.1); operator only. */
  async getSettings(org: OrgContext) {
    await this.#requireOperator(org, false);
    const stored = await this.snapshots.gatewaySettings();
    return { stored, effective: GatewaySettings.parse(stored) };
  }

  /**
   * Replace the gateway settings. The whole object is validated first, so an invalid payload
   * changes nothing; a valid one is stored and published as a new config version immediately.
   * The settings apply to every organization of the instance, so only the OWNER of the platform
   * organization may write them.
   */
  async putSettings(org: OrgContext, input: unknown) {
    await this.#requireOperator(org, true);
    const parsed = GatewaySettings.safeParse(input);
    if (!parsed.success)
      this.#invalid(
        'invalid gateway settings',
        parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      );
    await this.#checkSettingsUrls(org, parsed.data);
    const before = await this.snapshots.gatewaySettings();
    // Store what the user sent (not the defaulted form) so later default changes still apply.
    const json = JSON.stringify(input ?? {});
    await this.prisma.client.$executeRaw`
      INSERT INTO "gateway_settings" ("id", "settings", "updated_by", "updated_at")
      VALUES ('global', ${json}::jsonb, ${org.userId}, now())
      ON CONFLICT ("id") DO UPDATE
        SET "settings" = EXCLUDED."settings",
            "updated_by" = EXCLUDED."updated_by",
            "updated_at" = now()`;
    const version = await this.snapshots.rebuild('gateway settings updated');
    // Paths only: a proxy URL may carry credentials, so values stay out of the audit trail.
    // The row records the version the rebuild published, so it can only follow that commit.
    await this.#audit(this.prisma.client, org, 'config.settings_updated', 'global', {
      version,
      changed: diff(before, input ?? {})
        .map((change) => change.path)
        .slice(0, 100),
    });
    return { version, stored: input ?? {}, effective: parsed.data };
  }

  /** Export of the caller organization's slice; secrets are placeholders that import restores. */
  async exportYaml(org: OrgContext) {
    const [latest, view] = await Promise.all([this.#latest(), this.#view(org)]);
    return { version: latest.version, yaml: JSON.stringify(view(latest.snapshot), null, 2) };
  }

  async importYaml(org: OrgContext, text: string, reason: string) {
    const raw = parseConfigText(text);
    const latest = await this.#latest();
    const currentSettings = (latest.snapshot as { settings?: unknown }).settings ?? {};
    const settings = (raw as { settings?: unknown } | null)?.settings ?? currentSettings;
    const settingsChange = diff(currentSettings, settings).length > 0;
    await this.#authorizeImageWrite(org, settingsChange, settings);
    const prepared = prepareImport(
      raw,
      latest.snapshot,
      org.organizationId,
      await this.#ownedIds(org),
    );
    if (!prepared.slice) this.#invalid('invalid config snapshot', prepared.problems);
    await this.#checkGuardrailUrls(org, prepared.slice);
    const parsed = ConfigSnapshot.safeParse(
      mergeOrgSlice(latest.snapshot, prepared.slice, org.organizationId, settings),
    );
    if (!parsed.success)
      this.#invalid(
        'invalid config snapshot',
        parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      );
    const version = await this.snapshots.publishSnapshot(parsed.data, `import: ${reason}`);
    // SnapshotService commits the image in its own transaction; the audit row follows it.
    await this.#audit(this.prisma.client, org, 'config.imported', String(version), {
      reason,
      settingsChanged: settingsChange,
    });
    return { version };
  }
}
