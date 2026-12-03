/**
 * The cost of a priced MCP tool call (card 38.6) through the worker, as the gateway publishes it
 * (`inboundApi` `mcp.tool`): written to the request log and the usage ledger, charged to the
 * prepaid wallet in the double-entry ledger, and the ledger audit stays zero-sum.
 * Runs with INTEGRATION_DATABASE_URL and INTEGRATION_VALKEY_URL.
 */
import { USAGE_EVENT_SCHEMA_VERSION, type UsageEvent } from '@dirouter/contracts';
import {
  checkLedger,
  createPrismaClient,
  ensureWallet,
  postTransaction,
  SYSTEM_WALLETS,
} from '@dirouter/db';
import { createLogger, ulid } from '@dirouter/shared';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensurePartitions } from './maintenance.js';
import { writeMcpCall } from './mcp-calls.js';
import { chargeWallet } from './wallets.js';
import { type UsageDb, UsageBatchWriter } from './writer.js';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const VALKEY_URL = process.env.INTEGRATION_VALKEY_URL;
const logger = createLogger({ service: 'test', level: 'silent' });
const RUN = Date.now().toString(36);
const ORG = `org_toolcost_${RUN}`;

describe.skipIf(!DATABASE_URL || !VALKEY_URL)('MCP tool cost in the ledger', () => {
  const db = createPrismaClient({ databaseUrl: DATABASE_URL ?? '', maxConnections: 4 });
  const redis = new Redis(VALKEY_URL ?? '', { maxRetriesPerRequest: null });
  let walletId = '';

  const toolCall = (requestId: string, costUsd: string): UsageEvent => ({
    schemaVersion: USAGE_EVENT_SCHEMA_VERSION,
    eventId: ulid(),
    idempotencyKey: requestId,
    requestId,
    occurredAt: new Date().toISOString(),
    gatewayInstance: 'gw-test',
    configVersion: 1,
    organizationId: ORG,
    teamId: null,
    projectId: 'prj_toolcost',
    virtualKeyId: 'key_toolcost',
    walletId,
    inboundApi: 'mcp.tool',
    requestedModel: 'mcp:github__create_issue',
    resolvedModelId: null,
    providerId: null,
    credentialId: null,
    stream: false,
    status: 'success',
    httpStatus: 200,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    costUsd,
    chargeUsd: costUsd,
    usageEstimated: false,
    latencyMs: 12,
    attempts: [],
  });

  beforeAll(async () => {
    await ensurePartitions(db, 3);
    await db.organization.create({
      data: { id: ORG, name: 'Tool cost', slug: `toolcost-${RUN}`, prepaid: true },
    });
    walletId = (await ensureWallet(db, ORG)).id;
    await postTransaction(db, {
      kind: 'topup',
      idempotencyKey: `toolcost:${RUN}:topup`,
      legs: [
        { walletId, amountUsd: '5' },
        { walletId: SYSTEM_WALLETS.funding, amountUsd: '-5' },
      ],
    });
  });
  afterAll(async () => {
    redis.disconnect();
    await db.$disconnect();
  });

  it('the tool cost is in the usage ledger and the wallet ledger, and the audit stays zero-sum', async () => {
    const writer = new UsageBatchWriter({
      db: db as unknown as UsageDb,
      logger,
      batchSize: 10,
      flushMs: 10,
    });
    const requestId = `mcp_${RUN}_1`;
    const event = toolCall(requestId, '0.25000000');
    // As the usage worker does: the row first, then the prepaid debit; a retry changes nothing.
    for (let attempt = 0; attempt < 2; attempt++) {
      await writer.add(event);
      await chargeWallet(db, redis, event, logger);
    }
    await writer.drain();

    const ledger = await db.usageLedger.findMany({ where: { requestId } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      organizationId: ORG,
      requestedModel: 'mcp:github__create_issue',
      modelId: null,
    });
    expect(ledger[0]?.costUsd.toFixed(8)).toBe('0.25000000');
    const log = await db.requestLog.findFirstOrThrow({ where: { id: requestId } });
    expect(log.inboundApi).toBe('mcp.tool');
    expect(log.chargeUsd.toFixed(8)).toBe('0.25000000');

    const wallet = await db.wallet.findUniqueOrThrow({ where: { id: walletId } });
    expect(wallet.balanceUsd.toFixed(8)).toBe('4.75000000');
    const check = await checkLedger(db);
    expect(check).toEqual({ totalUsd: '0.00000000', unbalancedTransactions: 0, driftedWallets: 0 });
  });

  it('keeps the price with the call log entry', async () => {
    const id = `call_${RUN}`;
    await writeMcpCall(db, {
      id,
      occurredAt: new Date().toISOString(),
      organizationId: ORG,
      projectId: 'prj_toolcost',
      virtualKeyId: 'key_toolcost',
      userId: 'usr_acting',
      serverId: 'mcp_github',
      tool: 'create_issue',
      arguments: {},
      status: 'success',
      latencyMs: 5,
      gatewayInstance: 'gw-test',
      costUsd: '0.25000000',
    });
    const row = await db.mcpToolCall.findUniqueOrThrow({ where: { id } });
    expect(row.costUsd?.toFixed(8)).toBe('0.25000000');
    // The member the call was made for (X-DiRouter-User-Token, or the key's user).
    expect(row.userId).toBe('usr_acting');
  });
});
