import { z } from 'zod';
import { logger } from '../utils/logger.js';
import type { LlmMessage, LlmProvider } from './types.js';

export interface StructuredResult<T> {
  data: T;
  tokensUsed: number;
  costUsd: number;
  provider: string;
  model: string;
  latencyMs: number;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

export class ResilientLlmClient {
  constructor(
    private readonly primary: LlmProvider,
    private readonly fallback?: LlmProvider
  ) {}

  async generateStructured<TSchema extends z.ZodTypeAny>(
    schema: TSchema,
    messages: LlmMessage[],
    options: { maxValidationRetries?: number; temperature?: number } = {}
  ): Promise<StructuredResult<z.infer<TSchema>>> {
    const maxRetries = options.maxValidationRetries ?? 1;
    let totalTokens = 0;
    let totalCost = 0;
    let totalLatency = 0;
    let activeMessages = [...messages];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const response = await this.completeWithFailover(activeMessages, options.temperature);
      totalTokens += response.tokensUsed;
      totalCost += response.costUsd;
      totalLatency += response.latencyMs;

      try {
        const cleaned = stripJsonFences(response.content);
        const parsedJson = JSON.parse(cleaned);
        const validated = schema.parse(parsedJson);

        return {
          data: validated,
          tokensUsed: totalTokens,
          costUsd: totalCost,
          provider: response.provider,
          model: response.model,
          latencyMs: totalLatency,
        };
      } catch (err) {
        const errorDetail = err instanceof Error ? err.message : String(err);
        logger.warn(
          { attempt, provider: response.provider, errorDetail },
          'LLM structured output validation failed'
        );

        if (attempt === maxRetries) {
          throw new Error(
            `LLM output failed schema validation after ${maxRetries + 1} attempts: ${errorDetail}`
          );
        }

        // Feed the validation error back to the LLM for self-correction
        activeMessages = [
          ...activeMessages,
          { role: 'assistant', content: response.content },
          {
            role: 'user',
            content: `Your previous JSON response failed schema validation with error: ${errorDetail}. Return ONLY valid JSON matching the required schema.`,
          },
        ];
      }
    }

    throw new Error('Unreachable');
  }

  private async completeWithFailover(messages: LlmMessage[], temperature?: number) {
    try {
      return await this.primary.complete({
        messages,
        temperature: temperature ?? 0,
        jsonMode: true,
      });
    } catch (primaryErr) {
      logger.warn(
        { err: primaryErr, primary: this.primary.name, fallback: this.fallback?.name },
        'Primary LLM provider failed; attempting fallback'
      );

      if (!this.fallback || this.fallback === this.primary) {
        throw primaryErr;
      }

      return await this.fallback.complete({
        messages,
        temperature: temperature ?? 0,
        jsonMode: true,
      });
    }
  }
}
