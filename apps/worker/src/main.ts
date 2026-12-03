/**
 * worker (card 6.5): consumes the usage queue and batch-writes to Postgres (card 6.4), rollup,
 * partitioning and retention via the job scheduler, dead-letter for failed jobs, and /metrics.
 */
import { createServer } from 'node:http';

import { MCP_CALLS_QUEUE, QUEUES, REQUEST_BODIES_QUEUE, UsageEvent } from '@dirouter/contracts';
import { createPrismaClient } from '@dirouter/db';
import { connectValkey, createLogger, loadEnvOrExit } from '@dirouter/shared';
import { createMailer } from '@dirouter/shared/mail';
import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';

import { workerEnvSchema } from './env.js';
import {
  DIRTY_HOURS_KEY,
  dropOldPartitions,
  ensurePartitions,
  type MaintenanceDb,
  rollup,
} from './maintenance.js';
import { type BudgetDb, processBudgetAlerts, reconcileBudgets } from './budgets.js';
import { evaluateAlerts } from './alerts.js';
import { runCustomerNotifications } from './customer-notifications.js';
import { drainHealthSamples } from './health-samples.js';
import { drainBalances } from './balances.js';
import { createMetrics } from './metrics.js';
import { type ShadowDb, writeShadow } from './shadow.js';
import { type UsageDb, UsageBatchWriter } from './writer.js';
import { dropOldMcpCalls, mcpCallsProcessor } from './mcp-calls.js';
import { dropOldBodyPartitions, ensureBodyPartitions, writeRequestBody } from './request-bodies.js';
import { runCatalogSync } from './catalog-sync.js';
import {
  auditLedger,
  chargeWallet,
  expireCredit,
  issueMonthlyInvoices,
  renewPlans,
  settleReferralRewards,
  syncWallets,
} from './wallets.js';

const env = loadEnvOrExit(workerEnvSchema);
const logger = createLogger({ service: 'worker', level: env.LOG_LEVEL });
const db = createPrismaClient({
  databaseUrl: env.DATABASE_URL,
  maxConnections: env.DB_MAX_CONNECTIONS,
});
// BullMQ's Worker requires maxRetriesPerRequest=null (blocking connection).
const connection = connectValkey(Redis, env.VALKEY_URL, { maxRetriesPerRequest: null });
connection.on('error', (error: Error) => {
  logger.warn({ err: error }, 'valkey connection error');
});

// Alert email (card 24.2); an invalid SMTP_URL stops the worker at boot instead of at the first alert.
const mailer = createMailer({
  url: env.SMTP_URL,
  from: env.SMTP_FROM,
  production: env.NODE_ENV === 'production',
});

const usageQueue = new Queue(QUEUES.usage, { connection });
const deadQueue = new Queue(QUEUES.usageDead, { connection });
const maintenanceQueue = new Queue(QUEUES.maintenance, { connection });
const bodiesQueue = new Queue(REQUEST_BODIES_QUEUE, { connection });
const metrics = createMetrics(
  [usageQueue, deadQueue, maintenanceQueue, bodiesQueue].map((q) => ({
    name: q.name,
    counts: () => q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
  })),
);

// Each job waits for its batch to commit, so a batch never holds more events than there are
// concurrent jobs: above that the size is unreachable and only the timer would ever write.
const usageBatchSize = Math.min(env.USAGE_BATCH_SIZE, env.USAGE_CONCURRENCY);
if (usageBatchSize < env.USAGE_BATCH_SIZE)
  logger.info(
    { batchSize: usageBatchSize, configured: env.USAGE_BATCH_SIZE },
    'usage batch size capped at USAGE_CONCURRENCY',
  );
const writer = new UsageBatchWriter({
  db: db as unknown as UsageDb,
  logger,
  batchSize: usageBatchSize,
  flushMs: env.USAGE_FLUSH_MS,
  onWritten: async (hours) => {
    await connection.sadd(DIRTY_HOURS_KEY, ...hours);
  },
});

const usageWorker = new Worker(
  QUEUES.usage,
  async (job: Job) => {
    const end = metrics.jobDuration.startTimer({ job: 'usage' });
    const parsed = UsageEvent.safeParse(job.data);
    // an invalid event cannot be fixed by retrying: send it straight to dead-letter.
    if (!parsed.success) {
      end();
      throw new UnrecoverableError(`invalid usage event: ${parsed.error.message}`);
    }
    try {
      // A shadow copy (card 32.4) has its own table and is never charged.
      if (await writeShadow(db as unknown as ShadowDb, parsed.data)) {
        end({ outcome: 'success' });
        return;
      }
      await writer.add(parsed.data);
      // Prepaid debit after the usage row exists; both steps are idempotent, so a retry is safe.
      await chargeWallet(db, connection, parsed.data, logger);
      metrics.usageWritten.inc();
      end({ outcome: 'success' });
      logger.info(
        {
          requestId: parsed.data.requestId,
          jobId: job.id,
          status: 'written',
          latencyMs: parsed.data.latencyMs,
        },
        'usage event written',
      );
    } catch (error) {
      metrics.usageFailed.inc();
      end({ outcome: 'error' });
      logger.error(
        { requestId: parsed.data.requestId, jobId: job.id, err: error },
        'usage event write failed',
      );
      throw error;
    }
  },
  { connection, concurrency: env.USAGE_CONCURRENCY },
);

usageWorker.on('failed', (job, error) => {
  if (!job) return;
  const final = error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
  if (!final) return;
  metrics.usageDead.inc();
  logger.error(
    {
      err: error,
      jobId: job.id,
      ...((job.data as { requestId?: unknown }).requestId
        ? { requestId: (job.data as { requestId: string }).requestId }
        : {}),
    },
    'usage event moved to dead-letter queue',
  );
  void deadQueue
    .add(
      'dead',
      { event: job.data as unknown, error: error.message, failedAt: new Date().toISOString() },
      { ...(job.id ? { jobId: job.id } : {}), removeOnComplete: false, removeOnFail: false },
    )
    .catch((err: unknown) => {
      logger.error({ err }, 'failed to write dead-letter job');
    });
});
usageWorker.on('error', (error) => {
  logger.warn({ err: error }, 'usage worker error');
});

// MCP tool-call log (card 20.1) and approval requests of sensitive calls (card 38.5); a record
// that does not parse cannot be fixed by retrying.
const mcpWorker = new Worker(
  MCP_CALLS_QUEUE,
  mcpCallsProcessor(db, { logger, delivery: { mailer } }),
  { connection, concurrency: 4 },
);
mcpWorker.on('error', (error) => {
  logger.warn({ err: error }, 'MCP call worker error');
});

// Request bodies (card 24.1): their own queue and table, never the usage path.
const bodiesWorker = new Worker(
  REQUEST_BODIES_QUEUE,
  async (job: Job) => {
    try {
      await writeRequestBody(db, job.data);
    } catch (error) {
      if (error instanceof Error && error.name === 'ZodError')
        throw new UnrecoverableError(`invalid request body record: ${error.message}`);
      throw error;
    }
  },
  { connection, concurrency: 8 },
);
bodiesWorker.on('error', (error) => {
  logger.warn({ err: error }, 'request body worker error');
});

const mdb = db as unknown as MaintenanceDb;
const jobs: Record<string, () => Promise<unknown>> = {
  rollup: () => rollup(mdb, connection, logger),
  partitions: () => ensurePartitions(mdb, 3),
  retention: () => dropOldPartitions(mdb, env.REQUEST_LOG_RETENTION_MONTHS),
  'budget-alerts': () => processBudgetAlerts(db as unknown as BudgetDb, connection, logger),
  'budget-reconcile': () => reconcileBudgets(db as unknown as BudgetDb, connection, logger),
  'alerts-evaluate': () =>
    evaluateAlerts({
      db: db,
      logger,
      clock: { now: () => Date.now() },
      mailer,
      sources: {
        // The gateway writes breaker transitions to Valkey (card 24.2).
        breakers: connection,
        queueLength: async () => {
          const counts = await usageQueue.getJobCounts('waiting', 'delayed', 'prioritized');
          return Object.values(counts).reduce((sum, n) => sum + n, 0);
        },
      },
    }),
  // Customer notifications (card 36.2): price changes, new and retiring models, low balance.
  'customer-notifications': () =>
    runCustomerNotifications({
      db,
      logger,
      mailer,
      telegramBotToken: env.NOTIFY_TELEGRAM_BOT_TOKEN,
      portalUrl: env.PUBLIC_PORTAL_URL,
    }),
  'wallet-sync': () => syncWallets(db, connection),
  'ledger-audit': () => auditLedger(db, logger),
  'plan-renewals': () => renewPlans(db, connection),
  'credit-expiry': () => expireCredit(db, connection),
  'referral-rewards': () => settleReferralRewards(db, connection),
  'invoices-monthly': () => issueMonthlyInvoices(db),
  'mcp-retention': () => dropOldMcpCalls(db, env.MCP_CALL_RETENTION_DAYS),
  'body-partitions': () => ensureBodyPartitions(mdb, 3),
  'body-retention': () => dropOldBodyPartitions(mdb, env.REQUEST_BODY_RETENTION_DAYS),
  'health-samples': () =>
    drainHealthSamples(db, connection, logger, { retentionDays: env.HEALTH_SAMPLE_RETENTION_DAYS }),
  // Upstream balances from the gateway (card 32.9).
  balances: () => drainBalances(db, connection, logger),
  'catalog-sync': () =>
    runCatalogSync({
      db,
      logger,
      defaults: {
        enabled: env.CATALOG_SYNC_ENABLED,
        sources: env.CATALOG_SYNC_SOURCES,
        mode: env.CATALOG_SYNC_MODE,
        maxChangeFactor: env.CATALOG_SYNC_MAX_CHANGE_FACTOR,
        timeoutMs: env.CATALOG_SYNC_TIMEOUT_MS,
        maxBytes: 50 * 1024 * 1024,
      },
      // control-api's rebuild channel: repriced models reach the gateway in the next snapshot.
      requestRebuild: () => connection.publish('dirouter:config:rebuild', 'catalog-sync'),
    }),
};

const maintenanceWorker = new Worker(
  QUEUES.maintenance,
  async (job: Job) => {
    const run = jobs[job.name];
    if (!run) throw new UnrecoverableError(`unknown maintenance job ${job.name}`);
    const end = metrics.jobDuration.startTimer({ job: job.name });
    try {
      const result = await run();
      end({ outcome: 'success' });
      logger.info(
        { job: job.name, result, instance: process.env.HOSTNAME },
        'maintenance job done',
      );
      return result;
    } catch (error) {
      end({ outcome: 'error' });
      throw error;
    }
  },
  { connection, concurrency: 1 },
);
maintenanceWorker.on('failed', (job, error) => {
  logger.error({ err: error, job: job?.name }, 'maintenance job failed');
});

// upsert is safe on every replica: the scheduler is single and each tick creates one job.
const schedule = {
  rollup: { every: env.ROLLUP_INTERVAL_MS },
  partitions: { every: 3_600_000 },
  retention: { pattern: '17 3 * * *', tz: 'UTC' },
  'budget-alerts': { every: 10_000 },
  'budget-reconcile': { every: 300_000 },
  'alerts-evaluate': { every: env.ALERT_EVALUATE_INTERVAL_MS },
  'health-samples': { every: 30_000 },
  'customer-notifications': { every: env.CUSTOMER_NOTIFY_INTERVAL_MS },
  balances: { every: 30_000 },
  'wallet-sync': { every: 60_000 },
  'ledger-audit': { every: 3_600_000 },
  'plan-renewals': { every: 300_000 },
  // Expired credit grants leave their wallets (card 35.2).
  'credit-expiry': { every: 60_000 },
  // Referral rewards follow real payments and usage (card 35.5).
  'referral-rewards': { every: 300_000 },
  // Daily, so a missed run (worker down on the 1st) is caught up the next day; issuing is idempotent.
  'invoices-monthly': { pattern: '30 2 * * *', tz: 'UTC' },
  'mcp-retention': { pattern: '47 3 * * *', tz: 'UTC' },
  'body-partitions': { every: 3_600_000 },
  'body-retention': { pattern: '27 3 * * *', tz: 'UTC' },
  // Admins can also run it at once from the dashboard (control-api adds a one-off job).
  'catalog-sync': { every: env.CATALOG_SYNC_INTERVAL_MS },
};
for (const [name, repeat] of Object.entries(schedule)) {
  await maintenanceQueue.upsertJobScheduler(name, repeat, {
    name,
    opts: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    },
  });
}

async function ready(): Promise<boolean> {
  try {
    await Promise.all([db.$queryRawUnsafe('SELECT 1'), connection.ping()]);
    return true;
  } catch {
    return false;
  }
}

const health = createServer((req, res) => {
  const send = (status: number, body: string, type = 'application/json') =>
    res.writeHead(status, { 'content-type': type }).end(body);
  if (req.url === '/healthz') return send(200, '{"status":"ok"}');
  if (req.url === '/readyz') {
    void ready().then((ok) => send(ok ? 200 : 503, JSON.stringify({ status: ok ? 'ok' : 'down' })));
    return;
  }
  if (req.url === '/metrics') {
    void metrics.registry
      .metrics()
      .then((body) => send(200, body, metrics.registry.contentType))
      .catch(() => send(500, ''));
    return;
  }
  send(404, '{}');
});
health.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'worker started');
});

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    // active jobs finish (the writer flushes its buffer), then connections are closed.
    void Promise.all([
      usageWorker.close(),
      mcpWorker.close(),
      bodiesWorker.close(),
      maintenanceWorker.close(),
      writer.drain(),
    ])
      .then(() =>
        Promise.all([
          usageQueue.close(),
          deadQueue.close(),
          maintenanceQueue.close(),
          bodiesQueue.close(),
        ]),
      )
      .then(() => db.$disconnect())
      .finally(() => {
        mailer.close();
        connection.disconnect();
        health.close(() => process.exit(0));
      });
  });
}
