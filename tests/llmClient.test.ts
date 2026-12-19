import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResilientLlmClient } from '../src/llm/client.js';
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProvider } from '../src/llm/types.js';

const TestSchema = z.object({
  vendor: z.string(),
  amount: z.number().positive(),
});

describe('ResilientLlmClient', () => {
  it('retries and self-corrects when first JSON response fails Zod validation', async () => {
    let calls = 0;
    const flakyProvider: LlmProvider = {
      name: 'flaky',
      async complete(_req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
        calls += 1;
        return {
          content:
            calls === 1
              ? JSON.stringify({ vendor: 'Acme', amount: -50 }) // invalid negative amount
              : JSON.stringify({ vendor: 'Acme', amount: 50 }),
          tokensUsed: 100,
          costUsd: 0.0001,
          provider: 'flaky',
          model: 'test',
          latencyMs: 10,
        };
      },
    };

    const client = new ResilientLlmClient(flakyProvider);
    const res = await client.generateStructured(TestSchema, [
      { role: 'user', content: 'extract' },
    ]);

    expect(calls).toBe(2);
    expect(res.data).toEqual({ vendor: 'Acme', amount: 50 });
    expect(res.tokensUsed).toBe(200);
  });

  it('fails over to fallback provider when primary throws', async () => {
    const failingPrimary: LlmProvider = {
      name: 'primary-down',
      async complete(): Promise<LlmCompletionResponse> {
        throw new Error('429 Rate Limit');
      },
    };

    const healthyFallback: LlmProvider = {
      name: 'fallback-ok',
      async complete(): Promise<LlmCompletionResponse> {
        return {
          content: '```json\n{"vendor":"Northstar","amount":120}\n```',
          tokensUsed: 80,
          costUsd: 0.0001,
          provider: 'fallback-ok',
          model: 'fallback-v1',
          latencyMs: 12,
        };
      },
    };

    const client = new ResilientLlmClient(failingPrimary, healthyFallback);
    const res = await client.generateStructured(TestSchema, [
      { role: 'user', content: 'extract' },
    ]);

    expect(res.provider).toBe('fallback-ok');
    expect(res.data).toEqual({ vendor: 'Northstar', amount: 120 });
  });
});
