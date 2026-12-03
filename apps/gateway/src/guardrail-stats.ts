/**
 * Guardrail statistics (cards 39.1 and 39.4): how often each policy hit, what it did (blocked,
 * redacted, flagged, or only monitored), and the calls an external check made, with their failures
 * and recorded cost. Counters live in Valkey, one hash per day and organization, so every replica
 * adds to the same numbers and the control plane reads them for the panel:
 *
 *   guardrail:stats:<YYYY-MM-DD>:org:<organizationId>   field `<policyId>|<stage>|<counter>`
 *   guardrail:stats:<YYYY-MM-DD>:baseline               the same, for platform baseline policies
 *
 * Nothing here is awaited on the request path and a failure is only logged: statistics never
 * slow down or fail a request. Without Valkey (tests, a single local replica) the counters are
 * kept in memory.
 */
import type { GuardrailEvalStage, GuardrailHit, GuardrailPolicy } from '@dirouter/contracts';
import type { Logger } from '@dirouter/shared';
import type { Redis } from 'ioredis';

export const GUARDRAIL_STAT_COUNTERS = [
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
export type GuardrailStatCounter = (typeof GUARDRAIL_STAT_COUNTERS)[number];

/** Days a daily hash is kept. */
export const GUARDRAIL_STATS_TTL_SECONDS = 100 * 86_400;

export const guardrailStatsKey = (day: string, scope: string) => `guardrail:stats:${day}:${scope}`;

export interface GuardrailStatEntry {
  /** The organization the request belongs to; a baseline policy is counted under it as well. */
  organizationId: string;
  policy: Pick<GuardrailPolicy, 'id' | 'baseline' | 'baselineOf'>;
  stage: GuardrailEvalStage;
  counts: Partial<Record<GuardrailStatCounter, number>>;
}

/** In-memory counters when there is no Valkey: hash key → field → value. */
const memory = new Map<string, Map<string, number>>();

/** The in-memory counters (tests and replicas without Valkey). */
export function memoryGuardrailStats(): ReadonlyMap<string, ReadonlyMap<string, number>> {
  return memory;
}

export function resetMemoryGuardrailStats(): void {
  memory.clear();
}

const dayOf = (now: Date) => now.toISOString().slice(0, 10);

/** Adds the entries to the day's counters; never throws and is never awaited by callers. */
export function recordGuardrailStats(
  redis: Redis | undefined,
  entries: readonly GuardrailStatEntry[],
  logger?: Pick<Logger, 'warn'>,
  now = new Date(),
): void {
  const increments: { key: string; field: string; by: number }[] = [];
  const day = dayOf(now);
  for (const entry of entries) {
    const scopes = [`org:${entry.organizationId}`];
    if (entry.policy.baseline || entry.policy.baselineOf !== undefined) scopes.push('baseline');
    for (const [counter, by] of Object.entries(entry.counts)) {
      if (!by) continue;
      const rounded = Math.round(by);
      if (rounded === 0) continue;
      for (const scope of scopes)
        increments.push({
          key: guardrailStatsKey(day, scope),
          field: `${entry.policy.id}|${entry.stage}|${counter}`,
          by: rounded,
        });
    }
  }
  if (increments.length === 0) return;
  if (!redis) {
    for (const { key, field, by } of increments) {
      let hash = memory.get(key);
      if (!hash) memory.set(key, (hash = new Map<string, number>()));
      hash.set(field, (hash.get(field) ?? 0) + by);
    }
    return;
  }
  const pipeline = redis.pipeline();
  const keys = new Set<string>();
  for (const { key, field, by } of increments) {
    pipeline.hincrby(key, field, by);
    keys.add(key);
  }
  for (const key of keys) pipeline.expire(key, GUARDRAIL_STATS_TTL_SECONDS);
  pipeline.exec().catch((error: unknown) => {
    logger?.warn({ error: (error as Error).message }, 'guardrail statistics not recorded');
  });
}

/** The counters a set of hits adds: one `hits` each, plus what the policy did. */
export function hitCounts(
  hits: readonly GuardrailHit[],
  blockedPolicyId: string | undefined,
): Map<string, Partial<Record<GuardrailStatCounter, number>>> {
  const out = new Map<string, Partial<Record<GuardrailStatCounter, number>>>();
  for (const hit of hits) {
    const counts = out.get(hit.policyId) ?? {};
    counts.hits = (counts.hits ?? 0) + 1;
    const outcome: GuardrailStatCounter = hit.monitor
      ? 'monitored'
      : hit.action === 'block'
        ? hit.policyId === blockedPolicyId
          ? 'blocked'
          : 'flagged'
        : hit.action === 'redact'
          ? 'redacted'
          : 'flagged';
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    out.set(hit.policyId, counts);
  }
  return out;
}
