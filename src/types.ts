import type { ProviderTraceObserver, TraceContext, TraceInput, TraceSummary } from "./tracing.js";

export type JsonSchema = Record<string, unknown>;

export interface SystemBlock {
  text: string;
  cache?: "ephemeral";
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ImageBlock {
  readonly type: "image";
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly data: string;
}

export type InputBlock = Readonly<TextBlock> | ImageBlock;
export type InputContent = string | readonly InputBlock[];

export const IMAGE_INPUT_LIMITS = Object.freeze({
  maxImages: 20,
  maxImageBytes: 3 * 1024 * 1024,
  maxTotalImageBytes: 12 * 1024 * 1024,
});

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
}

export interface OpaqueProviderBlock {
  type: "opaque";
  value: unknown;
}

export type AssistantBlock = TextBlock | ToolUseBlock | OpaqueProviderBlock;
export type UserBlock = TextBlock | ImageBlock | ToolResultBlock;

export type ProviderMessage =
  | { role: "user"; content: string | readonly UserBlock[] }
  | { role: "assistant"; content: string | AssistantBlock[] };

export interface ProviderTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  strict?: boolean;
}

export interface TokenUsage {
  model: string;
  freshInputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface ProviderRequest {
  system: SystemBlock[];
  messages: ProviderMessage[];
  tools: ProviderTool[];
  maxTokens: number;
  thinking?: { enabled: true; budgetTokens: number };
  outputSchema?: JsonSchema;
  signal: AbortSignal;
  trace?: ProviderTraceObserver;
}

export type ProviderStopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence" | "refusal"
  | "content_filter" | "context_limit" | "pause" | "unknown";

export interface ProviderStop {
  reason: ProviderStopReason;
  nativeReason?: string;
}

export interface ProviderResponse {
  content: AssistantBlock[];
  stopReason: ProviderStopReason;
  nativeStopReason?: string;
  usage?: TokenUsage;
  requestId?: string;
  responseId?: string;
}

export interface ModelProvider {
  readonly name: string;
  readonly model?: string;
  readonly capabilities?: { structuredOutput?: boolean; tools?: boolean; thinkingBudget?: boolean; images?: boolean };
  complete(request: ProviderRequest): Promise<ProviderResponse>;
  isRetryable?(error: unknown): boolean;
  failureInfo?(error: unknown): { status: "rejected" | "unknown"; requestId?: string };
}

export interface TurnContext {
  agentId: string;
  turnId: string;
  input: InputContent;
  signal: AbortSignal;
  trace?: TraceContext;
}

export interface ToolContext extends TurnContext {
  toolCallId: string;
  recordReceipt(receiptId: string): void;
}

export interface ToolResultOverflowContext extends TurnContext {
  toolCallId: string;
  toolName: string;
  maxCharacters: number;
}

export interface ModelCallContext extends TurnContext {
  callId: string;
  provider: string;
  model?: string;
  attempt: number;
  hop: number;
  maxTokens: number;
  thinking?: { enabled: true; budgetTokens: number };
}

interface ModelCallIdentity {
  callId: string;
  provider: string;
  attempt: number;
  hop: number;
  requestId?: string;
  responseId?: string;
  usage?: TokenUsage;
  accounting: "unrecorded" | "recorded";
  trace?: TraceContext;
}

export type ModelCallRecord = ModelCallIdentity & (
  | { status: "responded"; stop?: ProviderStop; admission?: never }
  | { status: "not_started" | "rejected" | "unknown"; stop?: never; admission?: never }
  | { status: "not_started"; admission: "denied"; accounting: "unrecorded"; requestId?: never; responseId?: never; usage?: never; stop?: never }
);

export interface ModelCallHooks {
  admit?(context: ModelCallContext, request?: ModelCallRequest): boolean | Promise<boolean>;
  record?(call: Readonly<ModelCallRecord>, context: ModelCallContext, completion?: ModelCallCompletion): void | "unrecorded" | Promise<void | "unrecorded">;
  check?(callId: string, result: ModelCallCheck, accounting?: ModelCallRecord["accounting"]): void | Promise<void>;
}

export type ModelCallRequest = Omit<ProviderRequest, "signal" | "trace">;
export type ModelCallCompletion<TResponse = ProviderResponse> = { durationMs: number } & (
  | { response: TResponse; errorCode?: never }
  | { errorCode: string; response?: never }
);
export interface ModelCallCheck {
  name: string;
  verdict: "accepted" | "rejected" | "unavailable";
  issues: readonly string[];
}

export interface StructuredOutputSpec<TValue> {
  schema: JsonSchema;
  parse(value: unknown): TValue;
}

export interface StructuredChoiceSpec<TChoice = unknown> {
  name?: string;
  description: string;
  inputSchema: JsonSchema;
  strict?: boolean;
  required?: boolean;
  requiredFirst?: boolean;
  parse?: (input: unknown) => TChoice;
  authorizeWrite?: (
    choice: TChoice,
    tool: { name: string; input: unknown },
    context: TurnContext,
  ) => boolean | Promise<boolean>;
  onChoice?: (choice: TChoice, context: TurnContext) => void | Promise<void>;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  input: unknown;
  ok: boolean;
  status: "not_started" | "completed" | "unknown";
  receiptIds: string[];
  errorCode?: string;
  trace?: TraceContext;
}

export interface TurnObserver {
  singleCall?: { beforeAdmission?(): void | Promise<void>; assertActive(phase?: "progress"): void };
  checkpoint(report: Readonly<TurnReport>, phase?: "progress"): void | Promise<void>;
}

export interface TurnInputBase {
  agentId: string;
  input: InputContent;
  turnId?: string;
  signal?: AbortSignal;
  maxTokens?: number;
  thinking?: { budgetTokens: number };
  trace?: TraceInput;
}

export interface TurnInput<TChoice = unknown> extends TurnInputBase {
  allowedTools?: string[];
  choice?: StructuredChoiceSpec<TChoice>;
  structuredOutput?: never;
}

export interface StructuredTurnInput<TValue> extends TurnInputBase {
  structuredOutput: StructuredOutputSpec<TValue>;
  allowedTools?: never;
  choice?: never;
}

export interface TurnReport<TChoice = unknown> {
  agentId: string;
  turnId: string;
  choice?: TChoice;
  toolCalls: ToolCallRecord[];
  modelCalls: ModelCallRecord[];
  usage: TokenUsage[];
  hops: number;
  trace?: TraceSummary;
}

export interface TurnResult<TChoice = unknown> extends TurnReport<TChoice> {
  status: "reply" | "silence" | "rejected";
  output: string;
  accepted: boolean;
  issues: string[];
  finishReason: ProviderResponse["stopReason"] | "max_hops";
}

export interface StructuredTurnResult<TValue> extends TurnReport<never> {
  status: "structured";
  value: TValue;
  output: string;
  accepted: true;
  issues: [];
  finishReason: ProviderResponse["stopReason"];
}

export class RuntimeError extends Error {
  readonly report?: TurnReport;

  constructor(message: string, readonly code: string, options?: ErrorOptions & { report?: TurnReport }) {
    super(message, options);
    this.name = "RuntimeError";
    if (options?.report !== undefined) this.report = options.report;
  }
}

export class ModelSafeToolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelSafeToolError";
  }
}
