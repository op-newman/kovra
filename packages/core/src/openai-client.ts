export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAiToolCall[];
}

export interface OpenAiClientConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export interface OpenAiChatResponse {
  message: OpenAiChatMessage;
  finishReason: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  model?: string;
}

export class OpenAiCompatibleClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(config: OpenAiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  async listModels(): Promise<string[]> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/models`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`Failed to list models (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    return (json.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
  }

  async chatCompletion(params: {
    messages: OpenAiChatMessage[];
    tools?: OpenAiToolDefinition[];
    temperature?: number;
    model?: string;
  }): Promise<OpenAiChatResponse> {
    const body: Record<string, unknown> = {
      model: params.model ?? this.model,
      messages: params.messages,
    };
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools;
      body.tool_choice = "auto";
    }
    if (params.temperature !== undefined) {
      body.temperature = params.temperature;
    }

    const maxAttempts = 2;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          const errText = await res.text();
          const err = new Error(`Brain LLM request failed (${res.status}): ${errText.slice(0, 600)}`);
          const retryable = res.status === 429 || res.status >= 500;
          if (retryable && attempt < maxAttempts) {
            lastError = err;
            await new Promise((r) => setTimeout(r, 1500 * attempt));
            continue;
          }
          throw err;
        }

        const json = (await res.json()) as {
          model?: string;
          choices?: Array<{
            message?: OpenAiChatMessage;
            finish_reason?: string;
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        const choice = json.choices?.[0];
        if (!choice?.message) {
          throw new Error(`Brain LLM returned empty choices: ${JSON.stringify(json).slice(0, 400)}`);
        }

        return {
          message: {
            role: "assistant",
            content: choice.message.content ?? null,
            tool_calls: choice.message.tool_calls,
          },
          finishReason: choice.finish_reason ?? "stop",
          model: json.model ?? this.model,
          usage: json.usage
            ? {
                promptTokens: json.usage.prompt_tokens ?? 0,
                completionTokens: json.usage.completion_tokens ?? 0,
                totalTokens: json.usage.total_tokens ?? 0,
              }
            : undefined,
        };
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        const isAbortOrNetwork = error.name === "AbortError" || /fetch failed|ECONNRESET|ETIMEDOUT/i.test(error.message);
        if (isAbortOrNetwork && attempt < maxAttempts) {
          lastError = error;
          await new Promise((r) => setTimeout(r, 1500 * attempt));
          continue;
        }
        throw error;
      }
    }

    throw lastError ?? new Error("Brain LLM request failed");
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      h.Authorization = `Bearer ${this.apiKey}`;
    }
    return h;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
