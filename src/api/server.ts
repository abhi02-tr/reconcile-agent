import cors from '@fastify/cors';
import Fastify from 'fastify';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { createReconcileQueue, createRedisConnection } from '../queue/reconcileQueue.js';
import { logger } from '../utils/logger.js';
import { registerRoutes } from './routes.js';

export async function buildServer() {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  const redis = createRedisConnection();
  const queue = createReconcileQueue(redis);

  await registerRoutes(app, { pool, queue, redis });

  app.addHook('onClose', async () => {
    await queue.close();
    await redis.quit();
    await pool.end();
  });

  return app;
}

async function start() {
  const app = await buildServer();
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  logger.info({ port: env.PORT }, 'Reconcile Agent API server listening');

  const shutdown = async () => {
    logger.info('Shutting down API server');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  logger.error({ err }, 'Failed to start API server');
  process.exit(1);
});
