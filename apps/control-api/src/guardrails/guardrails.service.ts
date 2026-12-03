/**
 * Guardrail policy CRUD (card 15.1) and the live "test before save" preview (card 15.2).
 * The gateway is the enforcement point; the preview runs the same engine (card 23.1).
 *
 * Sprint 7:
 * - `external` and `webhook` policies (cards 39.1 and 39.2) carry a secret: encrypted with
 *   MASTER_KEY (AAD `guardrail:<id>`), never returned (`hasSecret` only). A webhook without one
 *   gets a generated signing secret, shown once in the create answer. Every address such a policy
 *   calls is checked against the outbound address policy (SSRF): http(s) without credentials, and,
 *   unless NODE_ENV is exactly development or test, https and public addresses only. The platform
 *   organization may reach private addresses (an internal Presidio, the dev mocks).
 * - Platform baseline policies (card 39.4): created by the platform organization with
 *   `baseline: true`, applied by the gateway to every organization. Other organizations see them
 *   read-only and can only make them stricter (`tighten`): a stronger action or enforcement instead
 *   of monitoring. Disabling, deleting, editing or weakening one is refused with 403.
 * - Hit statistics (card 39.4) are read from the counters the gateway keeps in Valkey.
 */
import { randomBytes } from 'node:crypto';
import { Script } from 'node:vm';

import { serviceUrls } from '@dirouter/contracts';
import {
  type GuardrailPreview,
  externalConfigProblem,
  jsonSchemaProblem,
  previewGuardrailText,
} from '@dirouter/contracts/guardrail-engine';
import { Prisma } from '@dirouter/db';
import { estimateRequestTokens, roughTokens } from '@dirouter/model-catalog';
import {
  DiRouterError,
  encrypt,
  ForbiddenError,
  prefixedId,
  ssrfGuardEnforced,
} from '@dirouter/shared';
import { Inject, Injectable } from '@nestjs/common';

import { checkOutboundUrl, type UrlPolicyOptions } from '../alerts/alert-url.js';
import { type AuditClient, recordAudit } from '../audit/record-audit.js';
import { ENV, type Env } from '../env.js';
import { PrismaService } from '../infra/prisma.service.js';
import { ValkeyService } from '../infra/valkey.service.js';
import { SnapshotService } from '../snapshot/snapshot.service.js';
import type { OrgContext } from '../rbac/org.guard.js';
import { unsafeRegexReason } from './regex-safety.js';

export type GuardrailStageInput =
  'request' | 'response' | 'both' | 'tool_call' | 'tool_result' | 'tools' | 'all';
export type GuardrailActionInput = 'block' | 'redact' | 'flag';
export type GuardrailModeInput = 'enforce' | 'monitor';

export interface GuardrailInput {
  name: string;
  enabled?: boolean;
  stage?: GuardrailStageInput;
  type: string;
  action?: GuardrailActionInput;
  mode?: GuardrailModeInput;
  config?: Record<string, unknown>;
  message?: string;
  virtualKeyId?: string;
  projectId?: string;
  /** Platform organization only (card 39.4). */
  baseline?: boolean;
  /** Write-only credential or signing secret (cards 39.1 and 39.2); `''` removes it. */
  secret?: string;
}

/** Wall-clock budget for one preview regex run; a slower pattern is refused. */
const PREVIEW_REGEX_TIMEOUT_MS = 100;
const matchAllScript = new Script('Array.from(text.matchAll(re), (m) => m[0])');

/** Strength of an action: a tenant may only move a baseline up this scale (card 39.4). */
const ACTION_RANK: Record<GuardrailActionInput, number> = { flag: 0, redact: 1, block: 2 };

/** Counters the gateway keeps per policy, stage and day (apps/gateway/src/guardrail-stats.ts). */
export const STAT_COUNTERS = [
  'hits',
  'blocked',
  'redacted',
  'flagged',
  'monitored',
  'calls',
  'failures',
  'cached',
  'skipped',
  'costMicros',
] as const;
type StatCounter = (typeof STAT_COUNTERS)[number];
type Counters = Record<StatCounter, number>;
const zero = (): Counters =>
  Object.fromEntries(STAT_COUNTERS.map((c) => [c, 0])) as unknown as Counters;

/**
 * Validates a policy's config as it will be stored. Regex patterns that can backtrack
 * catastrophically are refused (see regex-safety.ts): the gateway runs them on every request.
 * A `json_schema` policy needs a schema the gateway's validator fully understands (card 23.1).
 */
export function assertValidPolicyConfig(type: string, config: unknown): void {
  const cfg = (config ?? {}) as Record<string, unknown>;
  // Moderation, the injection classifier (cards 23.2 and 23.3), services, webhooks, judges and
  // topics (cards 39.1, 39.2 and 39.5) name a model or an address and their limits.
  const external = externalConfigProblem(type, cfg);
  if (external) throw new DiRouterError('invalid_request', { message: external, status: 400 });
  if (type === 'json_schema') {
    if (cfg.schema === undefined)
      throw new DiRouterError('invalid_request', {
        message: 'json_schema policy requires config.schema',
        status: 400,
      });
    const problem = jsonSchemaProblem(cfg.schema);
    if (problem)
      throw new DiRouterError('invalid_request', {
        message: `invalid JSON Schema: ${problem}`,
        status: 400,
      });
    return;
  }
  if (type !== 'regex') return;
  if (typeof cfg.pattern !== 'string')
    throw new DiRouterError('invalid_request', {
      message: 'regex policy requires config.pattern',
      status: 400,
    });
  if (cfg.flags !== undefined && typeof cfg.flags !== 'string')
    throw new DiRouterError('invalid_request', { message: 'invalid regex flags', status: 400 });
  const reason = unsafeRegexReason(cfg.pattern, cfg.flags);
  if (reason)
    throw new DiRouterError('invalid_request', {
      message: `unsafe regex pattern: ${reason}`,
      status: 400,
    });
}

/** Runs the pattern in a V8 context with a time limit, so a slow pattern cannot hold the event loop. */
function boundedMatchAll(pattern: string, flags: string, text: string): string[] {
  // matchAll needs the global flag.
  const re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`);
  try {
    const found = matchAllScript.runInNewContext(
      { text, re },
      { timeout: PREVIEW_REGEX_TIMEOUT_MS },
    ) as string[];
    return [...found];
  } catch {
    throw new DiRouterError('invalid_request', {
      message: 'regex pattern is too slow on this text',
      status: 400,
    });
  }
}

/**
 * The live test (card 15.2). It runs the gateway's own engine from @dirouter/contracts on the
 * sample (card 23.1), so the verdict here is the verdict in real traffic. A regex is first run
 * once under a time limit, because the sample is caller-supplied.
 */
export function previewGuardrail(input: GuardrailInput, text: string): GuardrailPreview {
  const config = input.config ?? {};
  assertValidPolicyConfig(input.type, config);
  if (input.type === 'regex' && typeof config.pattern === 'string')
    boundedMatchAll(config.pattern, typeof config.flags === 'string' ? config.flags : 'g', text);
  return previewGuardrailText(
    {
      type: input.type,
      config,
      action: input.action ?? 'block',
      ...(input.message ? { message: input.message } : {}),
    },
    text,
    (request) => estimateRequestTokens(request, roughTokens),
  );
}

/**
 * The outbound address policy on every address a service or webhook policy calls (SSRF, cards
 * 39.1 and 39.2): http(s) without credentials; with `production`, https only and every address the
 * host resolves to must be public (no loopback, private, link-local or metadata ranges).
 */
export async function assertGuardrailUrls(
  type: string,
  config: Record<string, unknown>,
  options: UrlPolicyOptions,
): Promise<void> {
  for (const url of serviceUrls(type, config)) {
    const check = await checkOutboundUrl(url, options);
    if (!check.ok)
      throw new DiRouterError('invalid_request', {
        message: `${check.error} (${url})`,
        status: 400,
      });
  }
}

type Row = Prisma.GuardrailPolicyGetPayload<object>;

/** A policy as the API shows it: the secret never leaves the control plane. */
function view(row: Row, extra: Record<string, unknown> = {}) {
  const { secretEnc, ...rest } = row;
  return { ...rest, hasSecret: secretEnc !== null, ...extra };
}

const baselineError = () =>
  new ForbiddenError('forbidden', {
    message:
      'This is a platform baseline guardrail: only the platform operator can change it. ' +
      'Your organization can make it stricter with POST …/guardrails/{id}/tighten.',
  });

@Injectable()
export class GuardrailsService {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(SnapshotService) private readonly snapshots: SnapshotService,
    @Inject(ENV) private readonly env: Env,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
  ) {}

  /**
   * The organization's policies, then the platform baseline (read-only, with this organization's
   * stricter setting when it has one). The platform organization sees its baseline among its own.
   */
  async list(org: OrgContext) {
    const [own, platform] = await Promise.all([
      this.db.client.guardrailPolicy.findMany({
        where: { organizationId: org.organizationId },
        orderBy: { createdAt: 'asc' },
      }),
      this.#isPlatform(org.organizationId),
    ]);
    if (platform) return own.map((row) => view(row));
    const baseline = await this.db.client.guardrailPolicy.findMany({
      where: { baseline: true, enabled: true, organization: { isPlatform: true, deletedAt: null } },
      orderBy: { createdAt: 'asc' },
      include: { baselineOverrides: { where: { organizationId: org.organizationId } } },
    });
    return [
      ...own.map((row) => view(row)),
      ...baseline.map(({ baselineOverrides, ...row }) =>
        view(row, {
          readOnly: true,
          ...(baselineOverrides[0]
            ? {
                override: {
                  action: baselineOverrides[0].action,
                  mode: baselineOverrides[0].mode,
                },
              }
            : {}),
        }),
      ),
    ];
  }

  async create(org: OrgContext, input: GuardrailInput) {
    assertValidPolicyConfig(input.type, input.config);
    const platform = await this.#isPlatform(org.organizationId);
    if (input.baseline && !platform)
      throw new ForbiddenError('forbidden', {
        message: 'Only the platform organization can create baseline guardrails',
      });
    if (input.baseline && (input.virtualKeyId || input.projectId))
      throw new DiRouterError('invalid_request', {
        message: 'A baseline guardrail applies to every organization; it has no key or project',
        status: 400,
      });
    await this.#checkUrls(input.type, input.config ?? {}, platform);
    const id = prefixedId('grd');
    // A webhook is always signed: without a secret of its own it gets one, shown once.
    const generated =
      input.type === 'webhook' && !input.secret
        ? `whsec_${randomBytes(24).toString('base64url')}`
        : undefined;
    const secret = input.secret || generated;
    const row = await this.db.client.$transaction(async (tx) => {
      const created = await tx.guardrailPolicy.create({
        data: {
          id,
          organizationId: org.organizationId,
          name: input.name,
          enabled: input.enabled ?? true,
          stage: input.stage ?? 'both',
          type: input.type,
          action: input.action ?? 'block',
          mode: input.mode ?? 'enforce',
          baseline: input.baseline ?? false,
          config: (input.config ?? {}) as Prisma.InputJsonValue,
          ...(input.message ? { message: input.message } : {}),
          ...(input.virtualKeyId ? { virtualKeyId: input.virtualKeyId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(secret ? { secretEnc: this.#seal(id, secret) } : {}),
        },
      });
      await this.#audit(tx, org, 'guardrail.created', id, {
        name: created.name,
        type: created.type,
        ...(created.baseline ? { baseline: true } : {}),
        ...(created.mode !== 'enforce' ? { mode: created.mode } : {}),
      });
      return created;
    });
    void this.snapshots.rebuild('guardrail created').catch(() => undefined);
    return view(row, generated ? { secret: generated } : {});
  }

  async update(org: OrgContext, id: string, patch: Partial<GuardrailInput>) {
    const stored = await this.owned(org, id);
    const platform = await this.#isPlatform(org.organizationId);
    if (patch.baseline && !platform)
      throw new ForbiddenError('forbidden', {
        message: 'Only the platform organization can create baseline guardrails',
      });
    const type = patch.type ?? stored.type;
    const config = (patch.config ?? stored.config) as Record<string, unknown>;
    // Validate the policy as it will be stored, not just the patch.
    if (patch.type !== undefined || patch.config !== undefined) {
      assertValidPolicyConfig(type, config);
      await this.#checkUrls(type, config, platform);
    }
    if (type === 'webhook' && patch.secret === '')
      throw new DiRouterError('invalid_request', {
        message: 'A webhook guardrail needs a signing secret',
        status: 400,
      });
    // A webhook is always signed: a policy that becomes one without a secret of its own gets one,
    // shown once in this answer, as on create.
    const generated =
      type === 'webhook' && !patch.secret && stored.secretEnc === null
        ? `whsec_${randomBytes(24).toString('base64url')}`
        : undefined;
    const secret = patch.secret ?? generated;
    const { secret: _secret, ...fields } = patch;
    const row = await this.db.client.$transaction(async (tx) => {
      const updated = await tx.guardrailPolicy.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
          ...(patch.type !== undefined ? { type: patch.type } : {}),
          ...(patch.action !== undefined ? { action: patch.action } : {}),
          ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
          ...(patch.baseline !== undefined ? { baseline: patch.baseline } : {}),
          ...(patch.config !== undefined ? { config: patch.config as Prisma.InputJsonValue } : {}),
          ...(patch.message !== undefined ? { message: patch.message } : {}),
          ...(patch.virtualKeyId !== undefined ? { virtualKeyId: patch.virtualKeyId || null } : {}),
          ...(patch.projectId !== undefined ? { projectId: patch.projectId || null } : {}),
          ...(secret !== undefined
            ? { secretEnc: secret === '' ? null : this.#seal(id, secret) }
            : {}),
        },
      });
      await this.#audit(tx, org, 'guardrail.updated', id, {
        fields: Object.keys(patch),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(Object.keys(fields).length < Object.keys(patch).length
          ? { secret: 'changed' }
          : generated
            ? { secret: 'generated' }
            : {}),
      });
      return updated;
    });
    void this.snapshots.rebuild('guardrail updated').catch(() => undefined);
    return view(row, generated ? { secret: generated } : {});
  }

  async remove(org: OrgContext, id: string) {
    await this.owned(org, id);
    await this.db.client.$transaction(async (tx) => {
      await tx.guardrailPolicy.delete({ where: { id } });
      await this.#audit(tx, org, 'guardrail.deleted', id);
    });
    void this.snapshots.rebuild('guardrail deleted').catch(() => undefined);
  }

  /**
   * Makes a platform baseline policy stricter for this organization (card 39.4): a stronger
   * action, or enforcement of a policy the operator only monitors. Anything weaker than the
   * baseline is refused with 403; the gateway also applies the stricter of the two, so a later
   * change of the baseline can never be weakened by an older override.
   */
  async tighten(
    org: OrgContext,
    id: string,
    input: { action?: GuardrailActionInput; mode?: GuardrailModeInput },
  ) {
    const base = await this.#baseline(id);
    if (base.organizationId === org.organizationId)
      throw new DiRouterError('invalid_request', {
        message: 'The platform organization edits its baseline policies directly',
        status: 400,
      });
    const baseAction = base.action as GuardrailActionInput;
    if (input.action !== undefined && ACTION_RANK[input.action] < ACTION_RANK[baseAction])
      throw new ForbiddenError('forbidden', {
        message: `A baseline guardrail can only be made stricter: '${input.action}' is weaker than '${baseAction}'`,
      });
    if (input.mode === 'monitor' && base.mode === 'enforce')
      throw new ForbiddenError('forbidden', {
        message: 'A baseline guardrail can only be made stricter: it is enforced, not monitored',
      });
    const data = {
      action: input.action ?? null,
      mode: input.mode === 'enforce' ? 'enforce' : null,
    };
    const row = await this.db.client.$transaction(async (tx) => {
      const upserted = await tx.guardrailBaselineOverride.upsert({
        where: { organizationId_policyId: { organizationId: org.organizationId, policyId: id } },
        create: { organizationId: org.organizationId, policyId: id, ...data },
        update: data,
      });
      await this.#audit(tx, org, 'guardrail.baseline_tightened', id, data);
      return upserted;
    });
    void this.snapshots.rebuild('guardrail baseline tightened').catch(() => undefined);
    return { policyId: id, action: row.action, mode: row.mode };
  }

  /** Back to the baseline as the operator set it (never below it). */
  async loosenToBaseline(org: OrgContext, id: string) {
    await this.#baseline(id);
    await this.db.client.$transaction(async (tx) => {
      await tx.guardrailBaselineOverride.deleteMany({
        where: { organizationId: org.organizationId, policyId: id },
      });
      await this.#audit(tx, org, 'guardrail.baseline_override_removed', id);
    });
    void this.snapshots.rebuild('guardrail baseline override removed').catch(() => undefined);
  }

  /**
   * Hit statistics of the last `days` days (card 39.4), from the gateway's daily counters: per
   * policy (totals and per stage) and per day. `baseline` (platform organization only) adds up the
   * baseline policies over every organization.
   */
  async stats(org: OrgContext, days: number, scope: 'organization' | 'baseline') {
    if (scope === 'baseline' && !(await this.#isPlatform(org.organizationId)))
      throw new ForbiddenError('forbidden', {
        message: 'Baseline statistics are for the platform organization',
      });
    const key = scope === 'baseline' ? 'baseline' : `org:${org.organizationId}`;
    const today = new Date();
    const dates = Array.from({ length: days }, (_, i) =>
      new Date(today.getTime() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
    );
    const pipeline = this.valkey.client.pipeline();
    for (const date of dates) pipeline.hgetall(`guardrail:stats:${date}:${key}`);
    const answers = (await pipeline.exec()) ?? [];
    const policies = new Map<string, { totals: Counters; stages: Record<string, Counters> }>();
    const daily = dates.map((date, i) => {
      const hash = (answers[i]?.[1] ?? {}) as Record<string, string>;
      const day = { date, ...zero() };
      for (const [field, raw] of Object.entries(hash)) {
        const [policyId, stage, counter] = field.split('|');
        if (!policyId || !stage || !STAT_COUNTERS.includes(counter as StatCounter)) continue;
        const value = Number(raw) || 0;
        const c = counter as StatCounter;
        day[c] += value;
        let entry = policies.get(policyId);
        if (!entry) policies.set(policyId, (entry = { totals: zero(), stages: {} }));
        entry.totals[c] += value;
        (entry.stages[stage] ??= zero())[c] += value;
      }
      return day;
    });
    const rows = await this.db.client.guardrailPolicy.findMany({
      where: { id: { in: [...policies.keys()] } },
      select: { id: true, name: true, type: true, baseline: true, mode: true, action: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      scope,
      from: dates[0],
      to: dates.at(-1),
      policies: [...policies.entries()]
        .map(([policyId, entry]) => {
          const row = byId.get(policyId);
          return {
            policyId,
            ...(row
              ? {
                  name: row.name,
                  type: row.type,
                  baseline: row.baseline,
                  mode: row.mode,
                  action: row.action,
                }
              : { deleted: true }),
            totals: entry.totals,
            costUsd: entry.totals.costMicros / 1_000_000,
            stages: entry.stages,
          };
        })
        .sort((a, b) => b.totals.hits - a.totals.hits),
      daily,
    };
  }

  private async owned(org: OrgContext, id: string) {
    const row = await this.db.client.guardrailPolicy.findFirst({
      where: { id, organizationId: org.organizationId },
      select: { id: true, type: true, config: true, secretEnc: true },
    });
    if (row) return row;
    // Someone else's baseline: say why it cannot be changed instead of pretending it is absent.
    if (await this.#baseline(id).catch(() => undefined)) throw baselineError();
    throw new DiRouterError('not_found', { message: 'guardrail not found', status: 404 });
  }

  async #baseline(id: string) {
    const row = await this.db.client.guardrailPolicy.findFirst({
      where: { id, baseline: true, organization: { isPlatform: true, deletedAt: null } },
    });
    if (!row)
      throw new DiRouterError('not_found', {
        message: 'baseline guardrail not found',
        status: 404,
      });
    return row;
  }

  async #isPlatform(organizationId: string): Promise<boolean> {
    const org = await this.db.client.organization.findUnique({
      where: { id: organizationId },
      select: { isPlatform: true },
    });
    return org?.isPlatform === true;
  }

  #seal(id: string, secret: string): string {
    return encrypt(this.env.MASTER_KEY, secret, `guardrail:${id}`);
  }

  /**
   * SSRF guard on the addresses a service or webhook policy calls (cards 39.1 and 39.2):
   * enforced unless NODE_ENV is exactly development or test; the platform organization may reach
   * private addresses. The gateway checks again when it connects.
   */
  async #checkUrls(type: string, config: Record<string, unknown>, platform: boolean) {
    await assertGuardrailUrls(type, config, {
      production: ssrfGuardEnforced(this.env.NODE_ENV) && !platform,
    });
  }

  #audit(db: AuditClient, org: OrgContext, action: string, targetId: string, diff?: object) {
    return recordAudit(db, org, { action, targetType: 'guardrail', targetId, diff });
  }
}
