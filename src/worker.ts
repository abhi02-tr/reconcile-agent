import { pool } from './db/pool.js';
import { RECONCILE_QUEUE_NAME } from './queue/reconcileQueue.js';
import { createReconcileWorker } from './queue/workerFactory.js';
import { logger } from './utils/logger.js';

const { close } = createReconcileWorker(pool);

async function shutdown() {
  logger.info('Shutting down reconciliation worker');
  await close();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
logger.info({ queue: RECONCILE_QUEUE_NAME }, 'Reconciliation worker started');
