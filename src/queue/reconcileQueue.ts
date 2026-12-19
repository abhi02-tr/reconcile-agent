import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';

export const RECONCILE_QUEUE_NAME = 'invoice-reconciliation';

export type ReconcileJobPayload =
  | { type: 'reconcile'; runId: string }
  | { type: 'resume-decision'; runId: string; decision: 'approve' | 'reject'; notes?: string };

export function createRedisConnection(): Redis {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}

export function createReconcileQueue(connection: Redis): Queue<ReconcileJobPayload> {
  return new Queue<ReconcileJobPayload>(RECONCILE_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000,
      },
      removeOnComplete: 100,
      removeOnFail: 200,
    },
  });
}
