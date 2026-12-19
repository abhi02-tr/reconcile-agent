export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  image?: {
    base64: string;
    mimeType: string;
  };
}

export interface LlmCompletionRequest {
  messages: LlmMessage[];
  temperature?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

export interface LlmCompletionResponse {
  content: string;
  tokensUsed: number;
  costUsd: number;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface LlmProvider {
  readonly name: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}
