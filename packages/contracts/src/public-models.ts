/**
 * Responses of the public model pages (card 36.1): the control-api routes document themselves with
 * these schemas, and the portal reads the same types, so a renamed or removed field fails the
 * build instead of a visitor's page. Browser-safe (zod only); exported as
 * `@dirouter/contracts/public-models`, not from the package root.
 */
import { z } from 'zod';

/** Sale price: per request, or per million tokens (USD, decimal strings). */
export const PublicPrice = z.union([
  z.object({ perRequestUsd: z.string() }),
  z.object({
    inputPerMTok: z.string(),
    outputPerMTok: z.string(),
    cacheReadPerMTok: z.string().optional(),
  }),
]);
export type PublicPrice = z.infer<typeof PublicPrice>;

export const PublicModelStats = z.object({
  windowDays: z.int(),
  /** Share of the provider's health probes that succeeded, 0–100; null without samples. */
  uptimePercent: z.number().nullable(),
  samples: z.int(),
  /** Average and 95th percentile of successful probes, in milliseconds. */
  latencyMs: z.number().nullable(),
  latencyP95Ms: z.number().nullable(),
  lastCheckedAt: z.string().nullable(),
  /** Output tokens per second and time to first token of real requests; null without traffic. */
  tokensPerSecond: z.number().nullable(),
  ttftMs: z.number().nullable(),
});
export type PublicModelStats = z.infer<typeof PublicModelStats>;

export const PublicModel = z.object({
  slug: z.string(),
  name: z.string(),
  provider: z.object({ name: z.string(), type: z.string() }),
  contextWindow: z.int().nullable(),
  maxOutputTokens: z.int().nullable(),
  capabilities: z.array(z.string()),
  /** `YYYY-MM-DD` */
  deprecationDate: z.string().nullable(),
  price: PublicPrice,
  stats: PublicModelStats,
});
export type PublicModel = z.infer<typeof PublicModel>;

export const PublicModelDay = z.object({
  day: z.string(),
  samples: z.int(),
  uptimePercent: z.number().nullable(),
  latencyMs: z.number().nullable(),
});
export type PublicModelDay = z.infer<typeof PublicModelDay>;

/** `GET /portal/models` */
export const PublicModelList = z.object({
  windowDays: z.int(),
  total: z.int(),
  /** What the filter controls can offer, from the whole catalog. */
  capabilities: z.array(z.string()),
  providers: z.array(z.string()),
  models: z.array(PublicModel),
});
export type PublicModelList = z.infer<typeof PublicModelList>;

/** `GET /portal/models/detail` */
export const PublicModelDetail = PublicModel.extend({ daily: z.array(PublicModelDay) });
export type PublicModelDetail = z.infer<typeof PublicModelDetail>;

/** `GET /portal/models/compare` */
export const PublicModelCompare = z.object({
  windowDays: z.int(),
  models: z.array(PublicModel),
});
export type PublicModelCompare = z.infer<typeof PublicModelCompare>;
