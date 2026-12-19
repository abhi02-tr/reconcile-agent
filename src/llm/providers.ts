import { env } from '../config/env.js';
import type { LlmCompletionRequest, LlmCompletionResponse, LlmProvider } from './types.js';

function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const rates: Record<string, { inPer1M: number; outPer1M: number }> = {
    'gpt-4o-mini': { inPer1M: 0.15, outPer1M: 0.6 },
    'gpt-4o': { inPer1M: 2.5, outPer1M: 10.0 },
    'claude-3-5-haiku-latest': { inPer1M: 0.8, outPer1M: 4.0 },
    'claude-3-5-sonnet-latest': { inPer1M: 3.0, outPer1M: 15.0 },
  };
  const rate = rates[model] ?? { inPer1M: 0.5, outPer1M: 1.5 };
  return (inputTokens * rate.inPer1M + outputTokens * rate.outPer1M) / 1_000_000;
}

export class OpenAiProvider implements LlmProvider {
  readonly name = 'openai';

  constructor(
    private readonly apiKey: string,
    private readonly model: string = env.OPENAI_MODEL
  ) {
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is required when using OpenAiProvider');
    }
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const started = Date.now();
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: req.temperature ?? 0,
        messages: req.messages.map((m) =>
          m.image
            ? {
                role: m.role,
                content: [
                  { type: 'text', text: m.content },
                  {
                    type: 'image_url',
                    image_url: { url: `data:${m.image.mimeType};base64,${m.image.base64}` },
                  },
                ],
              }
            : { role: m.role, content: m.content }
        ),
        ...(req.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(req.timeoutMs ?? env.LLM_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`OpenAI API error (${res.status}): ${body}`);
    }

    const data = (await res.json()) as {
      choices: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };

    const content = data.choices[0]?.message?.content ?? '';
    const promptTokens = data.usage?.prompt_tokens ?? 0;
    const completionTokens = data.usage?.completion_tokens ?? 0;
    const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;

    return {
      content,
      tokensUsed: totalTokens,
      costUsd: estimateCostUsd(this.model, promptTokens, completionTokens),
      provider: this.name,
      model: this.model,
      latencyMs: Date.now() - started,
    };
  }
}

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';

  constructor(
    private readonly apiKey: string,
    private readonly model: string = env.ANTHROPIC_MODEL
  ) {
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is required when using AnthropicProvider');
    }
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const started = Date.now();
    const systemPrompt = req.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const chatMessages = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) =>
        m.image
          ? {
              role: m.role,
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: m.image.mimeType,
                    data: m.image.base64,
                  },
                },
                { type: 'text', text: m.content },
              ],
            }
          : { role: m.role, content: m.content }
      );

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1500,
        temperature: req.temperature ?? 0,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: chatMessages,
      }),
      signal: AbortSignal.timeout(req.timeoutMs ?? env.LLM_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${body}`);
    }

    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const content = data.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;

    return {
      content,
      tokensUsed: inputTokens + outputTokens,
      costUsd: estimateCostUsd(this.model, inputTokens, outputTokens),
      provider: this.name,
      model: this.model,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * Deterministic mock provider for local development, demos, and automated tests
 * without requiring paid API credentials.
 */
export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock';

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const started = Date.now();
    const systemText = req.messages.find((m) => m.role === 'system')?.content ?? '';
    const userText = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';

    let payload: unknown;

    if (systemText.includes('INVOICE_EXTRACTOR')) {
      const lastMsg = [...req.messages].reverse().find((m) => m.role === 'user');
      payload = lastMsg?.image
        ? this.mockExtractImageInvoice(userText)
        : this.mockExtractInvoice(userText);
    } else if (systemText.includes('POLICY_EVALUATOR')) {
      payload = this.mockEvaluatePolicy(userText);
    } else {
      payload = { ok: true, message: 'Mock response' };
    }

    const content = JSON.stringify(payload);
    const approxTokens = Math.ceil((systemText.length + userText.length + content.length) / 4);

    return {
      content,
      tokensUsed: approxTokens,
      costUsd: Number((approxTokens * 0.0000005).toFixed(6)),
      provider: this.name,
      model: 'mock-deterministic-v1',
      latencyMs: Math.max(5, Date.now() - started),
    };
  }

  private mockExtractImageInvoice(promptText: string) {
    const isMismatch = /mismatch|920|over/i.test(promptText);
    const total = isMismatch ? 920 : 750;
    return {
      vendorName: 'Acme Cloud Services',
      invoiceNumber: `INV-IMG-${Date.now().toString().slice(-4)}`,
      poNumber: 'PO-2026-1001',
      currency: 'USD',
      lineItems: [
        {
          description: 'Extracted from uploaded invoice image',
          quantity: 1,
          unitPrice: total,
          lineTotal: total,
        },
      ],
      subtotal: total,
      taxAmount: 0,
      totalAmount: total,
      invoiceDate: '2026-12-19',
    };
  }

  private mockExtractInvoice(raw: string) {
    // Support JSON payloads directly if submitted as structured JSON string
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && 'vendorName' in parsed) {
        return {
          vendorName: String(parsed.vendorName),
          invoiceNumber: String(parsed.invoiceNumber ?? 'INV-UNKNOWN'),
          poNumber: parsed.poNumber ? String(parsed.poNumber) : null,
          currency: String(parsed.currency ?? 'USD'),
          lineItems: Array.isArray(parsed.lineItems) ? parsed.lineItems : [],
          subtotal: Number(parsed.subtotal ?? parsed.totalAmount ?? 0),
          taxAmount: Number(parsed.taxAmount ?? 0),
          totalAmount: Number(parsed.totalAmount ?? 0),
          invoiceDate: String(parsed.invoiceDate ?? '2026-12-19'),
        };
      }
    } catch {
      // Fall through to regex-based text extraction
    }

    const vendorMatch = raw.match(/Vendor:\s*(.+)/i);
    const invMatch = raw.match(/Invoice(?:\s*#|\s*Number)?:\s*([A-Z0-9-]+)/i);
    const poMatch = raw.match(/PO(?:\s*#|\s*Number)?:\s*([A-Z0-9-]+)/i);
    const totalMatch = raw.match(/Total:\s*\$?([\d,]+\.?\d*)/i);
    const total = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : 0;

    return {
      vendorName: vendorMatch ? vendorMatch[1].trim() : 'Unknown Vendor',
      invoiceNumber: invMatch ? invMatch[1].trim() : `INV-${Date.now()}`,
      poNumber: poMatch ? poMatch[1].trim() : null,
      currency: 'USD',
      lineItems: [
        {
          description: 'Extracted invoice line item',
          quantity: 1,
          unitPrice: total,
          lineTotal: total,
        },
      ],
      subtotal: total,
      taxAmount: 0,
      totalAmount: total,
      invoiceDate: '2026-12-19',
    };
  }

  private mockEvaluatePolicy(contextJson: string) {
    const ctx = JSON.parse(contextJson) as {
      discrepancies?: Array<{ severity: string; code: string }>;
      vendor?: { riskTier: string } | null;
      invoice?: { totalAmount: number };
      autoApproveMaxAmount?: number;
    };

    const discrepancies = ctx.discrepancies ?? [];
    const hasBlocking = discrepancies.some(
      (d) => d.severity === 'high' || d.severity === 'critical'
    );
    const amount = ctx.invoice?.totalAmount ?? 0;
    const threshold = ctx.autoApproveMaxAmount ?? 1000;
    const highRiskVendor = ctx.vendor?.riskTier === 'high';

    if (hasBlocking || highRiskVendor || amount > threshold || discrepancies.length > 0) {
      return {
        action: 'require_approval',
        confidence: hasBlocking ? 0.92 : 0.85,
        summary: hasBlocking
          ? 'Blocking discrepancies detected against purchase order or vendor master. Routing to human finance reviewer.'
          : 'Invoice exceeds auto-approval threshold or has minor variance. Requesting human approval.',
      };
    }

    return {
      action: 'auto_approve',
      confidence: 0.97,
      summary: 'Invoice matches PO and vendor master within policy limits. Safe for automatic ledger posting.',
    };
  }
}

export function createProvider(kind: 'openai' | 'anthropic' | 'mock'): LlmProvider {
  if (kind === 'openai' && env.OPENAI_API_KEY) {
    return new OpenAiProvider(env.OPENAI_API_KEY, env.OPENAI_MODEL);
  }
  if (kind === 'anthropic' && env.ANTHROPIC_API_KEY) {
    return new AnthropicProvider(env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL);
  }
  return new MockLlmProvider();
}
