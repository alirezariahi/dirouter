/**
 * Customer BYOK (card 35.8): a customer organization brings its own key for a platform provider.
 *
 * - **Routing.** For a request of that organization, every route target on such a provider gets a
 *   twin that calls the same upstream model with the customer's key (and the customer's endpoint,
 *   when it gave one). The twins are tried first, in the route's order.
 * - **Fallback is optional and per key.** When every twin failed and all of the keys involved
 *   allow it, the request runs on the platform's own credentials as it would have without BYOK,
 *   at the normal price. Otherwise the customer's error is the answer and no platform credential
 *   is ever called. A request the upstream refused for what it contains (bad request, content
 *   filter, context length) is not sent again.
 * - **Billing.** A request served by a customer key costs the platform nothing (`costUsd` 0) and
 *   is charged `feePercent` of the normal sale price; the usage event names the key (`byok`).
 * - **Isolation.** A twin is built only from keys whose `organizationId` is the organization of
 *   the virtual key that authenticated the request. Keys are indexed per organization once per
 *   snapshot; there is no lookup by provider alone.
 * - **No shared state with platform traffic.** BYOK attempts do not feed the platform's circuit
 *   breakers, cooldowns, provider concurrency slots or sticky sessions: a customer's broken key
 *   cannot take a provider away from everyone else, and its traffic does not use platform
 *   capacity. A customer endpoint is reached under the SSRF guard (public addresses only, no
 *   redirects), without the platform's outbound proxy: neither the provider's nor the global one
 *   (`outboundProxyFor`).
 */
import type {
  ConfigSnapshot,
  CustomerKeyConfig,
  UpstreamErrorClass,
  VirtualKeyConfig,
} from '@dirouter/contracts';
import type { Candidate, ExecuteResult } from '@dirouter/routing';
import { parseUsd } from '@dirouter/shared';

export const BYOK_HEADER = 'x-dirouter-byok';

/** Failures of a customer key after which the platform's capacity may serve the request. */
const FALLBACK_CLASSES: ReadonlySet<UpstreamErrorClass> = new Set([
  'rate_limit',
  'overloaded',
  'server',
  'timeout',
  'connection',
  'auth',
  'not_found',
]);
/** Between a customer's own keys (a combo over several providers) every such failure moves on. */
export const BYOK_FALLBACK_ON: UpstreamErrorClass[] = [...FALLBACK_CLASSES];

type KeyIndex = Map<string, Map<string, CustomerKeyConfig>>;
const indexes = new WeakMap<ConfigSnapshot, KeyIndex>();

/** organization → provider → key, built once per snapshot. */
function keyIndex(snapshot: ConfigSnapshot): KeyIndex {
  let index = indexes.get(snapshot);
  if (!index) {
    index = new Map();
    for (const key of snapshot.byok?.keys ?? []) {
      const own = index.get(key.organizationId) ?? new Map<string, CustomerKeyConfig>();
      own.set(key.providerId, key);
      index.set(key.organizationId, own);
    }
    indexes.set(snapshot, index);
  }
  return index;
}

const served = new WeakMap<object, CustomerKeyConfig>();

/**
 * Provider options that carry or add credentials of the platform's own account: a session token
 * (Bedrock signs with `options.sessionToken` when the secret has none), extra headers (auth
 * headers of a gateway in front of the provider), keys, secrets, passwords, cookies. A twin calls
 * with the customer's key alone, so none of them goes along. `authMode` only says how a key is
 * used and stays.
 */
const CREDENTIAL_OPTION =
  /token$|secret|password|passwd|credential|cookie|header|bearer|signature|private[-_]?key|api[-_]?key|access[-_]?key|^key$|^auth(?!mode$)/i;

/** The platform provider's options without anything credential-like (see CREDENTIAL_OPTION). */
export function twinOptions(options: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).filter(([name]) => !CREDENTIAL_OPTION.test(name)),
  );
}

/** The customer key a candidate calls with, when it is a BYOK twin. */
export function byokKeyOf(candidate: Candidate | undefined): CustomerKeyConfig | undefined {
  return candidate ? served.get(candidate.credential) : undefined;
}

/** The customer key behind a twin's credential, when the credential is one (BYOK). */
export function byokKeyOfCredential(credential: object): CustomerKeyConfig | undefined {
  return served.get(credential);
}

export interface ByokPlan {
  /** The route's targets with the customer's keys, in route order. */
  candidates: Candidate[];
  /** Every key involved lets the platform's capacity take over when it fails. */
  fallback: boolean;
  /**
   * The platform has a candidate of its own to fall back to. False when its providers for this
   * route are unhealthy or out of budget: then the customer's error is the answer, as it is
   * without fallback.
   */
  platform: boolean;
  feePercent: string;
}

/** The plan as it runs once the platform's own candidates for the request are known. */
export function settleByokPlan(
  plan: ByokPlan | undefined,
  own: readonly Candidate[],
  platformCandidates: readonly Candidate[],
): ByokPlan | undefined {
  if (!plan || own.length === 0) return undefined;
  return {
    ...plan,
    candidates: [...own],
    platform: plan.fallback && platformCandidates.length > 0,
  };
}

/**
 * The most a request can be charged under a plan, given the worst sale price over the customer's
 * targets and over the platform's candidates: the fee on the customer's own keys, or the platform
 * price when the platform may still serve it.
 */
export function byokWorstCaseUnits(
  plan: ByokPlan,
  ownWorst: bigint,
  platformWorst: bigint,
): bigint {
  const fee = byokFeeUnits(ownWorst, plan.feePercent);
  return plan.platform && platformWorst > fee ? platformWorst : fee;
}

/** Whether the organization of `key` has any provider key of its own in this snapshot. */
export function hasCustomerKeys(
  snapshot: ConfigSnapshot,
  key: Pick<VirtualKeyConfig, 'organizationId'>,
): boolean {
  return snapshot.byok !== undefined && keyIndex(snapshot).has(key.organizationId);
}

/**
 * The BYOK twins of a route for the organization of `key`; undefined when that organization has
 * no key for any provider on the route.
 *
 * `targets` are the route's targets as resolved with `ignoreHealth` (router.ts): a twin calls the
 * provider with the customer's credentials, so the platform's breaker, the state of the platform's
 * credentials and the platform's own budgets on that provider say nothing about it and must not
 * take it out of the route.
 */
export function byokPlan(
  snapshot: ConfigSnapshot,
  key: Pick<VirtualKeyConfig, 'organizationId'>,
  targets: readonly Candidate[],
): ByokPlan | undefined {
  const own = snapshot.byok ? keyIndex(snapshot).get(key.organizationId) : undefined;
  if (!own || !snapshot.byok) return undefined;
  const twins: Candidate[] = [];
  const seen = new Set<string>();
  let fallback = true;
  for (const candidate of targets) {
    const customerKey = own.get(candidate.provider.id);
    // The index is per organization already; this is the isolation rule stated once more where
    // the key is about to be used.
    if (customerKey?.organizationId !== key.organizationId) continue;
    // One twin per model: the platform's several credentials are one customer key here.
    const id = `${candidate.model.id}|${customerKey.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    fallback &&= customerKey.fallback;
    const credential = {
      id: customerKey.id,
      name: 'customer key',
      secret: customerKey.secret,
      enabled: true,
      weight: 1,
      headers: {},
    };
    served.set(credential, customerKey);
    // The platform's budgets on its own upstream account do not count a customer's key.
    const {
      proxy: platformProxy,
      budgets: _platformBudgets,
      ...platformProvider
    } = candidate.provider;
    // Nothing of the platform's credentials goes with the customer's key.
    const provider = { ...platformProvider, options: twinOptions(platformProvider.options) };
    twins.push({
      model: candidate.model,
      provider: customerKey.baseUrl
        ? {
            ...provider,
            // The customer's endpoint is the customer's address: the SSRF guard treats it so.
            organizationId: customerKey.organizationId,
            baseUrl: customerKey.baseUrl,
            credentials: [credential],
          }
        : {
            ...provider,
            // The platform's own endpoint, reached the way the platform reaches it.
            ...(platformProxy ? { proxy: platformProxy } : {}),
            credentials: [credential],
          },
      credential,
    });
  }
  return twins.length > 0
    ? { candidates: twins, fallback, platform: fallback, feePercent: snapshot.byok.feePercent }
    : undefined;
}

/**
 * Runs the customer's keys first, then (only when the plan allows it and the failure is one the
 * platform could do better on) the platform route. The attempts of both are reported together.
 */
export async function executeWithByok<T>(
  plan: ByokPlan | undefined,
  runByok: (candidates: Candidate[]) => Promise<ExecuteResult<T>>,
  runPlatform: () => Promise<ExecuteResult<T>>,
): Promise<ExecuteResult<T>> {
  if (!plan) return runPlatform();
  const own = await runByok(plan.candidates);
  if (own.ok) return own;
  const retriable =
    (own.reason === 'exhausted' || own.reason === 'no_fallback') &&
    (own.error === undefined ||
      (own.error.fallbackAllowed && FALLBACK_CLASSES.has(own.error.class)));
  if (!plan.fallback || !plan.platform || !retriable) return own;
  const platform = await runPlatform();
  return { ...platform, attempts: [...own.attempts, ...platform.attempts] };
}

/**
 * The outbound proxy of an attempt: the credential's, then the provider's, then the global one.
 * A customer's own endpoint never goes through a proxy of the platform: the proxy would resolve
 * the address itself, out of the SSRF guard's sight, from inside the platform's network.
 */
export function outboundProxyFor(
  candidate: Candidate,
  globalProxyUrl: string | undefined,
): string | undefined {
  if (byokKeyOf(candidate)?.baseUrl) return undefined;
  return candidate.credential.proxy?.url ?? candidate.provider.proxy?.url ?? globalProxyUrl;
}

const HUNDRED = parseUsd('100');

/** `feePercent` of an amount in USD units, rounded half up. */
export function byokFeeUnits(units: bigint, feePercent: string): bigint {
  return (units * parseUsd(feePercent) + HUNDRED / 2n) / HUNDRED;
}
