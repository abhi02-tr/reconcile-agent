import { Worker } from 'bullmq';
import { ReconcileAgent } from './agent/reconcileAgent.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { ResilientLlmClient } from './llm/client.js';
import { createProvider } from './llm/providers.js';
import {
  RECONCILE_QUEUE_NAME,
  createRedisConnection,
  type ReconcileJobPayload,
} from './queue/reconcileQueue.js';
import { logger } from './utils/logger.js';

const redis = createRedisConnection();
const primaryLlm = createProvider(env.LLM_PROVIDER);
const fallbackLlm = createProvider(env.LLM_FALLBACK_PROVIDER);
const llmClient = new ResilientLlmClient(primaryLlm, fallbackLlm);
const agent = new ReconcileAgent(pool, llmClient, env.AUTO_APPROVE_MAX_AMOUNT);

const worker = new Worker<ReconcileJobPayload>(
  RECONCILE_QUEUE_NAME,
  async (job) => {
    logger.info({ jobId: job.id, data: job.data }, 'Processing reconciliation job');

    if (job.data.type === 'reconcile') {
      return agent.runReconciliation(job.data.runId);
    }

    if (job.data.type === 'resume-decision') {
      return agent.resumeAfterDecision(job.data.runId, job.data.decision, job.data.notes);
    }

    throw new Error('Unknown job type');
  },
  {
    connection: redis,
    concurrency: 5,
  }
);

worker.on('completed', (job, result) => {
  logger.info({ jobId: job.id, result }, 'Reconciliation job completed');
});

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err }, 'Reconciliation job failed');
});

async function shutdown() {
  logger.info('Shutting down reconciliation worker');
  await worker.close();
  await redis.quit();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
logger.info({ queue: RECONCILE_QUEUE_NAME }, 'Reconciliation worker started');
