import Anthropic from "@anthropic-ai/sdk";
import { responseMetadata } from "./http.js";
import { validateImageMessages } from "../input.js";
import {
  RuntimeError,
  type AssistantBlock,
  type ModelProvider,
  type ProviderMessage,
  type ProviderRequest,
  type ProviderResponse,
  type SystemBlock,
} from "../types.js";

export interface AnthropicProviderOptions {
  model: string;
  client?: Anthropic;
  apiKey?: string;
  temperature?: number;
  thinking?: { type: "adaptive"; effort?: "low" | "medium" | "high" | "xhigh" | "max" };
}

function anthropicSystem(blocks: SystemBlock[]): Anthropic.TextBlockParam[] {
  return blocks.map((block) => ({
    type: "text",
    text: block.text,
    ...(block.cache ? { cache_control: { type: block.cache } } : {}),
  }));
}

function anthropicMessages(messages: readonly ProviderMessage[]): Anthropic.MessageParam[] {
  return messages.map((message) => {
    if (typeof message.content === "string") return { role: message.role, content: message.content };
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content.map((block) => {
          if (block.type === "text") return { type: "text", text: block.text };
          if (block.type === "tool_use") return { type: "tool_use", id: block.id, name: block.name, input: block.input };
          return block.value;
        }) as Anthropic.ContentBlockParam[],
      };
    }
    return {
      role: "user",
      content: message.content.map((block) => block.type === "text"
        ? { type: "text", text: block.text }
        : block.type === "image"
          ? { type: "image", source: { type: "base64", media_type: block.mediaType, data: block.data } }
          : { type: "tool_result", tool_use_id: block.toolUseId, content: block.content, ...(block.isError ? { is_error: true } : {}) }) as Anthropic.ContentBlockParam[],
    };
  });
}

function genericContent(content: Anthropic.ContentBlock[]): AssistantBlock[] {
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "tool_use") return { type: "tool_use", id: block.id, name: block.name, input: block.input };
    return { type: "opaque", value: block };
  });
}

function stopReason(reason: unknown): ProviderResponse["stopReason"] {
  if (reason === "end_turn" || reason === "tool_use" || reason === "max_tokens" || reason === "stop_sequence" || reason === "refusal") return reason;
  if (reason === "model_context_window_exceeded") return "context_limit";
  if (reason === "pause_turn") return "pause";
  return "unknown";
}

function tokenUsage(message: Anthropic.Message): ProviderResponse["usage"] {
  if (!message.usage || typeof message.model !== "string" || !message.model.trim()) return undefined;
  const usage = {
    model: message.model,
    freshInputTokens: message.usage.input_tokens,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    outputTokens: message.usage.output_tokens,
  };
  const counts = [usage.freshInputTokens, usage.cacheWriteTokens, usage.cacheReadTokens, usage.outputTokens];
  return counts.every((count) => Number.isSafeInteger(count) && count >= 0) ? usage : undefined;
}

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: { structuredOutput: true; thinkingBudget: boolean; images: true };
  private readonly client: Anthropic;
  private readonly thinking?: AnthropicProviderOptions["thinking"];
  private readonly temperature?: number;

  get model(): string { return this.options.model; }

  constructor(private readonly options: AnthropicProviderOptions) {
    if (!options.model.trim()) throw new TypeError("Anthropic model is required");
    if (options.temperature !== undefined) {
      if (typeof options.temperature !== "number" || !Number.isFinite(options.temperature)
        || options.temperature < 0 || options.temperature > 1) {
        throw new TypeError("Anthropic temperature must be a finite number from 0 to 1");
      }
      if (options.thinking !== undefined) throw new TypeError("Anthropic temperature cannot be combined with thinking");
      this.temperature = options.temperature;
    }
    const thinking = options.thinking;
    if (thinking !== undefined) {
      if (!thinking || typeof thinking !== "object" || Array.isArray(thinking) || thinking.type !== "adaptive"
        || Object.keys(thinking).some(key => key !== "type" && key !== "effort")
        || (thinking.effort !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(thinking.effort))) {
        throw new TypeError("Anthropic thinking requires adaptive mode and an optional supported effort");
      }
      this.thinking = { type: "adaptive", ...(thinking.effort === undefined ? {} : { effort: thinking.effort }) };
    }
    this.capabilities = { structuredOutput: true, thinkingBudget: this.thinking === undefined && this.temperature === undefined, images: true };
    if (options.client) {
      this.client = options.client;
    } else {
      const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
      if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError("Anthropic API key is required");
      if (process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
        throw new TypeError("ANTHROPIC_CUSTOM_HEADERS requires an application-owned Anthropic client");
      }
      this.client = new Anthropic({ apiKey, authToken: null, baseURL: "https://api.anthropic.com", maxRetries: 0, logLevel: "off" });
    }
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    validateImageMessages(request.messages, true);
    if (this.thinking && request.thinking) throw new RuntimeError("adaptive thinking cannot use a manual thinking budget", "thinking_unsupported");
    if (this.temperature !== undefined && request.thinking) throw new RuntimeError("Anthropic temperature cannot be combined with thinking", "thinking_unsupported");
    const body: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.options.model,
      max_tokens: request.maxTokens + (request.thinking?.budgetTokens ?? 0),
      ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
      system: anthropicSystem(request.system),
      ...(request.tools.length ? {
        tools: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
          strict: tool.strict ?? true,
        })),
      } : {}),
      ...(this.thinking ? { thinking: { type: "adaptive" as const } }
        : request.thinking ? { thinking: { type: "enabled" as const, budget_tokens: request.thinking.budgetTokens } } : {}),
      ...(this.thinking?.effort || request.outputSchema ? { output_config: {
        ...(this.thinking?.effort ? { effort: this.thinking.effort } : {}),
        ...(request.outputSchema ? { format: { type: "json_schema" as const, schema: request.outputSchema } } : {}),
      } } : {}),
      messages: anthropicMessages(request.messages),
    };
    request.trace?.request(body);
    const message = await this.client.messages.create(body, { signal: request.signal, maxRetries: 0, fetchOptions: { redirect: "error" } });
    request.trace?.response(message);

    return {
      content: genericContent(message.content),
      stopReason: stopReason(message.stop_reason),
      ...(typeof message.stop_reason === "string" && message.stop_reason.trim() ? { nativeStopReason: message.stop_reason } : {}),
      ...responseMetadata(message._request_id, message.id, tokenUsage(message)),
    };
  }

  failureInfo(error: unknown): { status: "rejected" | "unknown"; requestId?: string } {
    const failure = error as { status?: unknown; requestID?: unknown } | null;
    const status = Number(failure?.status ?? 0);
    return {
      status: status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown",
      ...(typeof failure?.requestID === "string" ? { requestId: failure.requestID } : {}),
    };
  }

  isRetryable(error: unknown): boolean {
    const status = Number((error as { status?: number })?.status ?? 0);
    const name = String((error as { constructor?: { name?: string }; name?: string })?.constructor?.name
      ?? (error as { name?: string })?.name
      ?? "");
    return name === "APIConnectionError" || name === "APIConnectionTimeoutError"
      || status === 408 || status === 409 || status === 429 || status >= 500;
  }
}
