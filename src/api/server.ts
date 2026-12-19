import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { env } from '../config/env.js';
import { runMigrations } from '../db/migrate.js';
import { pool } from '../db/pool.js';
import { seedDatabase } from '../db/seed.js';
import { createReconcileQueue, createRedisConnection } from '../queue/reconcileQueue.js';
import { createReconcileWorker } from '../queue/workerFactory.js';
import { logger } from '../utils/logger.js';
import { registerRoutes } from './routes.js';

export async function buildServer() {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 5 * 1024 * 1024, // 5 MB max upload
      files: 1,
    },
  });

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(__dirname, '../../public');
  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: '/',
  });

  const redis = createRedisConnection();
  const queue = createReconcileQueue(redis);
  const inProcessWorker = env.RUN_WORKER_IN_PROCESS ? createReconcileWorker(pool) : null;

  await registerRoutes(app, { pool, queue, redis });

  app.addHook('onClose', async () => {
    if (inProcessWorker) {
      await inProcessWorker.close();
    }
    await queue.close();
    await redis.quit();
    await pool.end();
  });

  return app;
}

async function start() {
  if (env.AUTO_MIGRATE) {
    await runMigrations();
    await seedDatabase();
  }

  const app = await buildServer();
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  logger.info(
    { port: env.PORT, inProcessWorker: env.RUN_WORKER_IN_PROCESS },
    'Reconcile Agent API server listening'
  );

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
