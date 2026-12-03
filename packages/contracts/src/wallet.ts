/**
 * Prepaid wallet mirror in Valkey (card 19.1).
 *
 * Postgres owns the ledger, but the gateway never queries Postgres on the hot path (ADR-006). It
 * reserves credit against a copy of each wallet kept in Valkey:
 *
 * - `dirouter:wallet:{id}`       hash: `balance`, `quota` (plan allowance left this period, card
 *                                19.4), `grants` (credit with an expiry date or a model list,
 *                                card 35.2) and `version` (copied from Postgres) and `held`
 * - `dirouter:wallet:{id}:holds` hash: requestId → `<units>:<expiresAtMs>:<modelIds>`
 *
 * Flow: the gateway reserves the request's worst-case charge (RESERVE), replaces it with the real
 * charge when the response ends (SETTLE), and the worker removes the hold when it has posted the
 * debit to Postgres and copies the new balance (APPLY). Balances carry the Postgres version, so an
 * older copy never overwrites a newer one. SYNC (the worker's reconcile) restores missing wallets
 * and drops holds whose owner died.
 *
 * Amounts are integer units (1 USD = 10^8), the same as the budget counters. Both keys share the
 * `{id}` hash tag so the scripts also work on a Valkey cluster.
 */

export const walletKey = (walletId: string) => `dirouter:wallet:{${walletId}}`;
export const walletHoldsKey = (walletId: string) => `dirouter:wallet:{${walletId}}:holds`;

/** A reservation outlives the longest request (streams included). */
export const WALLET_HOLD_TTL_MS = 30 * 60_000;
/** After settle, the hold waits this long for the worker to post the debit. */
export const WALLET_SETTLED_TTL_MS = 6 * 3_600_000;

/**
 * KEYS: wallet, holds. ARGV: requestId, units, expiresAtMs, nowMs, modelIds (comma separated).
 * Returns {status, available}: 1 reserved, 0 insufficient credit, -1 wallet unknown to Valkey.
 * A hold is stored as `<units>:<expiresAtMs>:<modelIds>`.
 *
 * Credit grants (card 35.2) are part of `balance`; `grants` lists the conditional ones as
 * `[units, expiresAtMs or 0, [modelId, ...]]`. An expired grant pays nobody. A grant with a model
 * list pays a request only when it allows every model the request may land on; without model ids
 * a model-limited grant never pays it (the safe side). Everything else is spent like plain credit.
 *
 * The request is reserved when every hold, the new one included, can be paid at the same time:
 *
 * 1. The holds together never exceed the spendable credit (balance and allowance, less expired
 *    grants).
 * 2. With conditional grants, the holds and the credit pools (plain credit, and each live grant)
 *    form a transport problem: a hold may draw on the pools that may pay it. A max-flow over holds
 *    grouped by the pools they may use decides whether all of them fit. Grant(A) = 10, grant(C) =
 *    10, nothing plain and a hold of 10 on model A therefore leaves 10 for a request on model C.
 *
 * `available` is what this request could still get with the other holds paid first.
 */
export const WALLET_RESERVE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1, 0} end
local spendable = tonumber(redis.call('HGET', KEYS[1], 'balance') or '0')
  + tonumber(redis.call('HGET', KEYS[1], 'quota') or '0')
local held = tonumber(redis.call('HGET', KEYS[1], 'held') or '0')
local amount = tonumber(ARGV[2])
local now = tonumber(ARGV[4] or '0') or 0
local models = ARGV[5] or ''
local raw = redis.call('HGET', KEYS[1], 'grants')
local live = {}
if raw and raw ~= '' and raw ~= '[]' then
  for _, grant in ipairs(cjson.decode(raw)) do
    if grant[2] > 0 and grant[2] <= now then
      spendable = spendable - grant[1]
    elseif grant[1] > 0 then
      live[#live + 1] = grant
    end
  end
end
local function reserve()
  redis.call('HINCRBY', KEYS[1], 'held', amount)
  redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ':' .. ARGV[3] .. ':' .. models)
end
local available = spendable - held
if available < amount then return {0, available} end
if #live == 0 then
  reserve()
  return {1, available - amount}
end

-- Pools: 1 is plain credit, 1 + i is live grant i.
local caps = {spendable}
for i, grant in ipairs(live) do
  caps[1] = caps[1] - grant[1]
  caps[i + 1] = grant[1]
end
if caps[1] < 0 then caps[1] = 0 end
local signatures = {}
local function poolsFor(list)
  if signatures[list] then return signatures[list] end
  local wanted = {}
  local count = 0
  for id in string.gmatch(list, '[^,]+') do
    wanted[id] = true
    count = count + 1
  end
  local pools = {1}
  local key = '1'
  for i, grant in ipairs(live) do
    local usable = true
    if type(grant[3]) == 'table' and #grant[3] > 0 then
      if count == 0 then
        usable = false
      else
        local allowed = {}
        for _, id in ipairs(grant[3]) do allowed[id] = true end
        for id in pairs(wanted) do
          if not allowed[id] then usable = false end
        end
      end
    end
    if usable then
      pools[#pools + 1] = i + 1
      key = key .. ',' .. (i + 1)
    end
  end
  signatures[list] = {pools = pools, key = key}
  return signatures[list]
end

-- Groups of holds that may use the same pools; the new request is a group of its own (last).
local groups = {}
local byKey = {}
local holds = redis.call('HGETALL', KEYS[2])
for i = 1, #holds, 2 do
  local units, rest = string.match(holds[i + 1], '^(%-?%d+):(.*)$')
  units = tonumber(units or '0') or 0
  if units > 0 then
    local list = string.match(rest or '', '^%d+:(.*)$') or ''
    local sig = poolsFor(list)
    local g = byKey[sig.key]
    if not g then
      g = {pools = sig.pools, demand = 0, flow = {}, sent = 0}
      groups[#groups + 1] = g
      byKey[sig.key] = g
    end
    g.demand = g.demand + units
  end
end
local mine = {pools = poolsFor(models).pools, demand = amount, flow = {}, sent = 0}
groups[#groups + 1] = mine
local used = {}
for p = 1, #caps do used[p] = 0 end

-- Shortest augmenting path from group s: group -> pool it may use, pool -> group already sending
-- to it (the reverse edge), until a pool with room is reached.
local function augment(s)
  local fromPool = {}
  local fromGroup = {}
  local seenGroup = {[s] = true}
  local queue = {s}
  local head = 1
  while head <= #queue do
    local g = queue[head]
    head = head + 1
    for _, p in ipairs(groups[g].pools) do
      if fromPool[p] == nil then
        fromPool[p] = g
        if used[p] < caps[p] then
          local push = groups[s].demand - groups[s].sent
          local room = caps[p] - used[p]
          if room < push then push = room end
          local q = p
          while true do
            local back = fromPool[q]
            if back == s then break end
            local prev = fromGroup[back]
            local f = groups[back].flow[prev] or 0
            if f < push then push = f end
            q = prev
          end
          q = p
          used[p] = used[p] + push
          while true do
            local back = fromPool[q]
            groups[back].flow[q] = (groups[back].flow[q] or 0) + push
            if back == s then break end
            local prev = fromGroup[back]
            groups[back].flow[prev] = groups[back].flow[prev] - push
            q = prev
          end
          groups[s].sent = groups[s].sent + push
          return push
        end
        for h, other in ipairs(groups) do
          if not seenGroup[h] and (other.flow[p] or 0) > 0 then
            seenGroup[h] = true
            fromGroup[h] = p
            queue[#queue + 1] = h
          end
        end
      end
    end
  end
  return 0
end
local function fill(g)
  while groups[g].sent < groups[g].demand do
    if augment(g) <= 0 then return end
  end
end
local unpaid = 0
for g = 1, #groups - 1 do
  fill(g)
  unpaid = unpaid + groups[g].demand - groups[g].sent
end
fill(#groups)
local room = mine.sent - unpaid
if room < amount then return {0, room} end
reserve()
return {1, available - amount}
`;

/**
 * KEYS: wallet, holds. ARGV: requestId, actualUnits, expiresAtMs.
 * Replaces the reservation with the real charge (or drops it when nothing is charged); the hold
 * keeps the models it was reserved for.
 */
export const WALLET_SETTLE_LUA = `
local hold = redis.call('HGET', KEYS[2], ARGV[1])
if not hold then return 0 end
local reserved = tonumber(string.match(hold, '^(%-?%d+)'))
local actual = tonumber(ARGV[2])
if actual <= 0 then
  redis.call('HDEL', KEYS[2], ARGV[1])
  redis.call('HINCRBY', KEYS[1], 'held', -reserved)
  return 1
end
local models = string.match(hold, '^%-?%d+:%d+:(.*)$')
redis.call('HINCRBY', KEYS[1], 'held', actual - reserved)
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ':' .. ARGV[3] .. (models and (':' .. models) or ''))
return 1
`;

/**
 * KEYS: wallet, holds. ARGV: requestId ('' for none), balanceUnits, version, quotaUnits,
 * grantsJson. Called after a posting commits: drops the request's hold and stores the newer
 * balance.
 */
export const WALLET_APPLY_LUA = `
if ARGV[1] ~= '' then
  local hold = redis.call('HGET', KEYS[2], ARGV[1])
  if hold then
    redis.call('HDEL', KEYS[2], ARGV[1])
    redis.call('HINCRBY', KEYS[1], 'held', -tonumber(string.match(hold, '^(%-?%d+)')))
  end
end
local current = tonumber(redis.call('HGET', KEYS[1], 'version') or '-1')
if tonumber(ARGV[3]) > current then
  redis.call('HSET', KEYS[1], 'balance', ARGV[2], 'version', ARGV[3], 'quota', ARGV[4] or '0',
    'grants', ARGV[5] or '[]')
end
if not redis.call('HGET', KEYS[1], 'held') then redis.call('HSET', KEYS[1], 'held', 0) end
return 1
`;

/**
 * KEYS: wallet, holds. ARGV: balanceUnits, version, nowMs, quotaUnits, grantsJson.
 * Reconcile: stores the balance unless Valkey already has a newer one, drops expired holds and
 * recomputes `held` from the holds that remain. Returns the held units.
 */
export const WALLET_SYNC_LUA = `
local current = tonumber(redis.call('HGET', KEYS[1], 'version') or '-1')
if tonumber(ARGV[2]) >= current then
  redis.call('HSET', KEYS[1], 'balance', ARGV[1], 'version', ARGV[2], 'quota', ARGV[4] or '0',
    'grants', ARGV[5] or '[]')
end
local now = tonumber(ARGV[3])
local held = 0
local holds = redis.call('HGETALL', KEYS[2])
for i = 1, #holds, 2 do
  local units, expires = string.match(holds[i + 1], '^(%-?%d+):(%d+)')
  if not units or tonumber(expires) <= now then
    redis.call('HDEL', KEYS[2], holds[i])
  else
    held = held + tonumber(units)
  end
end
redis.call('HSET', KEYS[1], 'held', held)
return held
`;
