import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://postgres:postgres@localhost:5432/reconcile_agent'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  LLM_PROVIDER: z.enum(['openai', 'anthropic', 'mock']).default('mock'),
  LLM_FALLBACK_PROVIDER: z.enum(['openai', 'anthropic', 'mock']).default('mock'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-3-5-haiku-latest'),

  AGENT_MAX_STEPS: z.coerce.number().int().positive().default(8),
  AGENT_TOKEN_BUDGET: z.coerce.number().int().positive().default(12000),
  AUTO_APPROVE_MAX_AMOUNT: z.coerce.number().positive().default(1000),

  RUN_WORKER_IN_PROCESS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  AUTO_MIGRATE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type Env = z.infer<typeof envSchema>;

export const env: Env = envSchema.parse(process.env);
