import { randomUUID } from "node:crypto";
import { turnDeadline, type TurnDeadline } from "./deadline.js";
import { readInputContent, validateImageMessages } from "./input.js";
import type { MemorySource } from "./memory/interface.js";
import { completeModelCall, type CallPhase } from "./model-calls.js";
import type { PersonaSource } from "./persona/interface.js";
import { AcceptAllOutput, type OutputPolicy, type OutputPolicyResult } from "./policy/output.js";
import { defaultRetryPolicy, type RetryPolicy } from "./retry.js";
import { ToolRegistry } from "./tools/registry.js";
import { readTraceInput, readTracingOptions, TurnTrace, type TraceSpan, type TracingOptions } from "./tracing.js";
import {
  ModelSafeToolError, RuntimeError, type AssistantBlock, type ModelCallHooks, type ModelCallRecord, type ModelProvider, type ProviderMessage,
  type StructuredTurnInput, type StructuredTurnResult, type SystemBlock, type ToolCallRecord,
  type ToolResultBlock, type ToolResultOverflowContext, type TurnContext, type TurnInput,
  type TurnReport, type TurnResult, type TurnObserver,
} from "./types.js";
import { NoopUsageSink, type UsageSink } from "./usage.js";

export interface RuntimeOptions {
  provider: ModelProvider;
  persona: PersonaSource;
  memory: MemorySource;
  tools?: ToolRegistry;
  outputPolicy?: OutputPolicy;
  usage?: UsageSink;
  modelCalls?: ModelCallHooks;
  retry?: Partial<RetryPolicy>;
  timeoutMs?: number;
  maxHops?: number;
  maxModelCalls?: number;
  maxTokens?: number;
  maxToolResultCharacters?: number;
  toolResultOverflow?: (value: unknown, context: ToolResultOverflowContext) => unknown | Promise<unknown>;
  toolErrorMode?: "result" | "throw";
  cachePersona?: boolean;
  tracing?: TracingOptions;
}

function systemBlocks(persona: string | SystemBlock[], cachePersona: boolean): SystemBlock[] {
  if (typeof persona === "string") return [{ text: persona, ...(cachePersona ? { cache: "ephemeral" as const } : {}) }];
  return persona;
}

function textFrom(content: AssistantBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type !== "opaque" && block.type !== "tool_use") {
      throw new RuntimeError("provider returned invalid assistant content", "invalid_provider_content");
    }
  }
  return parts.join("").trim();
}

function serialize(value: unknown): string {
  try { return JSON.stringify(value) ?? "null"; } catch (error) {
    throw new RuntimeError("tool result is not JSON-serializable", "tool_result_serialization_failed", { cause: error });
  }
}

function snapshot<TChoice>(report: TurnReport<TChoice>): TurnReport<TChoice> {
  return {
    ...report,
    ...(report.choice === undefined ? {} : { choice: structuredClone(report.choice) }),
    toolCalls: report.toolCalls.map((call) => ({ ...call, receiptIds: [...call.receiptIds] })),
    modelCalls: report.modelCalls.map((call) => structuredClone(call)),
    usage: report.usage.map((usage) => ({ ...usage })),
  };
}

export class SmallHourRuntime {
  private readonly tools: ToolRegistry;
  private readonly outputPolicy: OutputPolicy;
  private readonly usage: UsageSink;
  private readonly retry: RetryPolicy;
  private readonly timeoutMs: number;
  private readonly maxHops: number;
  private readonly maxModelCalls: number;
  private readonly maxTokens: number;
  private readonly maxToolResultCharacters: number;
  private readonly tracing: TracingOptions | undefined;

  constructor(private readonly options: RuntimeOptions) {
    this.tools = options.tools ?? new ToolRegistry();
    this.outputPolicy = options.outputPolicy ?? new AcceptAllOutput();
    this.usage = options.usage ?? new NoopUsageSink();
    this.retry = { ...defaultRetryPolicy, ...options.retry };
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxHops = options.maxHops ?? 6;
    this.maxModelCalls = options.maxModelCalls ?? this.maxHops * this.retry.attempts;
    this.maxTokens = options.maxTokens ?? 512;
    this.maxToolResultCharacters = options.maxToolResultCharacters ?? 4_000;
    this.tracing = readTracingOptions(options.tracing);
    const limits = [this.timeoutMs, this.maxHops, this.maxModelCalls, this.maxTokens, this.retry.attempts];
    if (limits.some((limit) => !Number.isSafeInteger(limit) || limit < 1) || this.timeoutMs > 2_147_483_647
      || !Number.isSafeInteger(this.maxToolResultCharacters) || this.maxToolResultCharacters < 80) {
      throw new TypeError("runtime limits must be positive integers and tool results must allow at least 80 characters");
    }
  }

  private async toolResult(value: unknown, call: ToolCallRecord, context: TurnContext, deadline: TurnDeadline,
    trace?: TurnTrace, span?: TraceSpan): Promise<string> {
    let content: string;
    try { content = serialize(value); }
    catch (error) {
      if (span) trace?.emit(span, { type: "tool.result", toolCallId: call.id, stage: "original" }, () => { throw error; });
      throw error;
    }
    if (span) trace?.emit(span, { type: "tool.result", toolCallId: call.id, stage: "original" }, () => JSON.parse(content));
    if (content.length > this.maxToolResultCharacters && this.options.toolResultOverflow) {
      const compact = await deadline.run(() => this.options.toolResultOverflow!(value, {
        ...context, toolCallId: call.id, toolName: call.name, maxCharacters: this.maxToolResultCharacters,
      }));
      content = serialize(compact);
    }
    if (content.length > this.maxToolResultCharacters) throw new RuntimeError("tool result exceeds the configured limit", "tool_result_too_large");
    deadline.check();
    if (span) trace?.emit(span, { type: "tool.result", toolCallId: call.id, stage: "model" }, () => content);
    return content;
  }

  async turn<TValue>(input: StructuredTurnInput<TValue>, observer?: TurnObserver): Promise<StructuredTurnResult<TValue>>;
  async turn<TChoice = unknown>(input: TurnInput<TChoice>, observer?: TurnObserver): Promise<TurnResult<TChoice>>;
  async turn<TChoice, TValue>(input: TurnInput<TChoice> | StructuredTurnInput<TValue>, observer?: TurnObserver): Promise<TurnResult<TChoice> | StructuredTurnResult<TValue>> {
    const traceInput = input.trace === undefined ? undefined : readTraceInput(input.trace);
    const timeout = turnDeadline(input.signal, this.timeoutMs);
    const context: TurnContext = { agentId: input.agentId, turnId: input.turnId ?? randomUUID(), input: input.input, signal: timeout.signal };
    const trace = this.tracing || this.options.modelCalls || traceInput
      ? new TurnTrace(this.tracing, { agentId: context.agentId, turnId: context.turnId }, traceInput) : undefined;
    if (trace) context.trace = trace.root.context;
    const report: TurnReport<TChoice> = { agentId: context.agentId, turnId: context.turnId, toolCalls: [], modelCalls: [], usage: [], hops: 0 };
    const toolSpans = new Map<string, TraceSpan>();
    const updateTrace = () => { if (trace) report.trace = trace.summary(); };
    const finishTool = (call: ToolCallRecord) => {
      const span = toolSpans.get(call.id);
      if (!span || !trace || span.closed) return;
      const { input: _, ...record } = call;
      trace.emit(span, { type: "tool.finished", record, durationMs: trace.duration(span) });
      span.closed = true;
    };
    const finish = (result: TurnResult<TChoice> | StructuredTurnResult<TValue>) => {
      if (!trace) return result;
      report.toolCalls.forEach(finishTool);
      trace.emit(trace.root, { type: "turn.finished", status: result.status, durationMs: trace.duration(trace.root) },
        () => ({ output: result.output, issues: result.issues, ...(result.status === "structured" ? { value: result.value } : {}) }));
      trace.close(); updateTrace();
      return { ...result, trace: trace.summary() };
    };
    const { signal } = context;
    const recordCheck = async (call: ModelCallRecord, name: string, verdict: "accepted" | "rejected" | "unavailable", issues: readonly string[] = []) => {
      if (!this.options.modelCalls?.check) return;
      try { await timeout.run(() => this.options.modelCalls!.check!(call.callId, { name, verdict, issues },
        this.options.modelCalls!.record ? call.accounting : undefined)); }
      catch (cause) {
        timeout.check();
        throw new RuntimeError("model validation evidence could not be saved", "model_call_check_failed", { cause });
      }
    };
    const checkpoint = async (phase?: CallPhase | "tool") => {
      if (!observer || (observer.singleCall && !phase)) return;
      const reason = phase === "dispatch" || phase === "tool" ? undefined : "progress";
      updateTrace();
      try {
        await timeout.run(() => {
          if (observer.singleCall && phase !== "admission") return observer.singleCall.assertActive(reason);
          const progress = structuredClone(report);
          // This is the only intermediate snapshot. It must never imply that dispatch is still safe.
          if (observer.singleCall) progress.modelCalls[0]!.status = "unknown";
          return observer.checkpoint(progress, reason);
        });
      } catch (cause) {
        timeout.check();
        throw new RuntimeError("turn checkpoint failed", "checkpoint_failed", { cause });
      }
    };
    const checkpointToolStart = async (call: ToolCallRecord) => {
      call.status = "unknown";
      try { await checkpoint("tool"); }
      catch (cause) { call.status = "not_started"; throw cause; }
    };
    try {
      if (trace) trace.emit(trace.root, { type: "turn.started" }, () => context.input);
      updateTrace();
      timeout.check();
      context.input = readInputContent(input.input);
      Object.freeze(context);
      validateImageMessages([{ role: "user", content: context.input }], this.options.provider.capabilities?.images === true);
      if (!input.agentId.trim() || !context.turnId.trim()) throw new TypeError("agentId and turnId are required");
      if (input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1)) throw new TypeError("maxTokens must be a positive integer");
      if (input.thinking && (!Number.isSafeInteger(input.thinking.budgetTokens) || input.thinking.budgetTokens < 1)) throw new TypeError("thinking budget must be a positive integer");
      if (input.thinking && this.options.provider.capabilities?.thinkingBudget === false) throw new RuntimeError("provider does not support a thinking token budget", "thinking_unsupported");
      if (input.structuredOutput) {
        if (input.choice || input.allowedTools !== undefined) throw new RuntimeError("structured output cannot be combined with tools or choice", "structured_output_conflict");
        if (!this.options.provider.capabilities?.structuredOutput) throw new RuntimeError("provider does not support structured output", "structured_output_unsupported");
        if (typeof input.structuredOutput.parse !== "function") throw new TypeError("structured output requires a host parser");
      }
      const tools = input.structuredOutput ? [] : this.tools.providerTools(input.allowedTools);
      const choiceName = input.choice?.name ?? "small_hour_choose";
      if (input.choice) {
        if (this.tools.has(choiceName)) throw new RuntimeError(`choice tool conflicts with registered tool: ${choiceName}`, "choice_tool_conflict");
        tools.unshift({ name: choiceName, description: input.choice.description, inputSchema: input.choice.inputSchema, strict: input.choice.strict ?? true });
      }
      if (observer?.singleCall && (this.maxModelCalls !== 1 || tools.length)) {
        throw new TypeError("Single-call progress requires a tool-free turn limited to one model call.");
      }
      if (tools.length && this.options.provider.capabilities?.tools === false) throw new RuntimeError("provider does not support tools", "tools_unsupported");
      const [persona, memory] = await Promise.all([
        timeout.run(() => this.options.persona.load(context)),
        timeout.run(async () => structuredClone(await this.options.memory.load(context))),
      ]);
      const messages: ProviderMessage[] = [...memory, { role: "user", content: context.input }];
      validateImageMessages(messages, this.options.provider.capabilities?.images === true);
      let awaitingToolAnswer = false;

      for (let hop = 0; hop < this.maxHops; hop++) {
        report.hops = hop + 1;
        const offeredTools = report.choice === undefined ? tools : tools.filter((tool) => tool.name !== choiceName);
        const allowed = new Set(offeredTools.map((tool) => tool.name));
        const { response, call: modelCall } = await completeModelCall(this.options.provider, {
          system: systemBlocks(persona, this.options.cachePersona ?? true), messages, tools: offeredTools,
          maxTokens: input.maxTokens ?? this.maxTokens,
          ...(input.thinking ? { thinking: { enabled: true as const, budgetTokens: input.thinking.budgetTokens } } : {}),
          ...(input.structuredOutput ? { outputSchema: input.structuredOutput.schema } : {}), signal,
        }, context, report, { retry: this.retry, maxModelCalls: this.maxModelCalls, deadline: timeout,
          ...(this.options.modelCalls ? { hooks: this.options.modelCalls } : {}), ...(observer ? { checkpoint, singleCall: observer.singleCall } : {}), ...(trace ? { trace } : {}) });
        const { usage } = response;
        if (usage) await timeout.run(() => this.usage.record(usage, context));
        if (!Array.isArray(response.content)) throw new RuntimeError("provider content must be an array", "invalid_provider_content");
        const usedIds = new Set(report.toolCalls.map((call) => call.id));
        const pending: { call: ToolCallRecord; toolInput: unknown }[] = [];
        for (const block of response.content) {
          if (block.type !== "tool_use") continue;
          const { id, name, input: toolInput } = block;
          if (typeof id !== "string" || !id.trim() || usedIds.has(id)) {
            throw new RuntimeError("provider tool call IDs must be nonempty and unique within a turn", "invalid_tool_call");
          }
          if (typeof name !== "string" || !name.trim() || toolInput === undefined) {
            if (response.stopReason === "refusal" || response.stopReason === "content_filter") continue;
            throw new RuntimeError("provider tool call requires a name and input", "invalid_tool_call");
          }
          usedIds.add(id);
          const call: ToolCallRecord = { id, name, input: structuredClone(toolInput), ok: false, status: "not_started", receiptIds: [] };
          pending.push({ call, toolInput });
        }
        if (trace) for (const { call } of pending) {
          const span = trace.child(modelCall.trace?.spanId);
          toolSpans.set(call.id, span); call.trace = span.context;
          trace.emit(span, { type: "tool.requested", toolCallId: call.id, toolName: call.name }, () => call.input);
        }
        report.toolCalls.push(...pending.map(({ call }) => call));
        if (pending.length) await checkpoint();
        if (response.stopReason === "refusal") throw new RuntimeError("provider refused the request", "provider_refused");
        if (response.stopReason === "content_filter") throw new RuntimeError("provider filtered the response", "provider_filtered");
        const said = textFrom(response.content);
        if (input.structuredOutput && (pending.length || response.stopReason === "tool_use")) throw new RuntimeError("structured output returned a tool call", "unexpected_tool_use");
        if (response.stopReason !== "tool_use") {
          if (pending.length) throw new RuntimeError("provider returned tool calls without a tool-use stop", "unexpected_tool_use");
          if (response.stopReason !== "end_turn" && response.stopReason !== "stop_sequence") throw new RuntimeError(`provider stopped before completing the turn: ${response.stopReason}`, "incomplete_stop");
          if (input.structuredOutput) {
            let value: TValue;
            const span = trace?.child();
            if (span) trace?.emit(span, { type: "check.started", check: "structured_output" }, () => said);
            try {
              value = await timeout.run(() => input.structuredOutput!.parse(JSON.parse(said)));
              if (span) trace?.emit(span, { type: "check.finished", check: "structured_output", verdict: "accepted", durationMs: trace.duration(span) }, () => value);
            }
            catch (error) {
              if (span) trace?.emit(span, { type: "check.finished", check: "structured_output", verdict: signal.aborted ? "unavailable" : "rejected", durationMs: trace.duration(span) });
              timeout.check();
              await recordCheck(modelCall, "structured_output", "rejected", ["structured_output_invalid"]);
              throw new RuntimeError("structured output failed validation", "structured_output_invalid", { cause: error });
            }
            await recordCheck(modelCall, "structured_output", "accepted");
            const { choice: _, ...base } = snapshot(report);
            return finish({ ...base, status: "structured", value, output: said, accepted: true, issues: [], finishReason: response.stopReason });
          }
          if (input.choice && (input.choice.required ?? true) && report.choice === undefined) throw new RuntimeError(`turn ended without required choice ${choiceName}`, "choice_required");
          if (awaitingToolAnswer && !said && report.choice === undefined) throw new RuntimeError("provider ended without answering after a tool result", "missing_tool_answer");
          const span = trace?.child();
          if (span) trace?.emit(span, { type: "check.started", check: "output" }, () => said);
          let policy: OutputPolicyResult;
          try {
            policy = await timeout.run(() => this.outputPolicy.apply(said, context));
            if (span) trace?.emit(span, { type: "check.finished", check: "output", verdict: policy.accepted ? "accepted" : "rejected", durationMs: trace.duration(span) }, () => policy);
          } catch (error) {
            if (span) trace?.emit(span, { type: "check.finished", check: "output", verdict: "unavailable", durationMs: trace.duration(span) });
            if (!signal.aborted) await recordCheck(modelCall, "output", "unavailable", ["output_policy_failed"]);
            throw error;
          }
          await recordCheck(modelCall, "output", policy.accepted ? "accepted" : "rejected", policy.issues ?? []);
          return finish({
            ...snapshot(report), status: policy.accepted ? (policy.output ? "reply" : "silence") : "rejected",
            output: policy.output, accepted: policy.accepted, issues: policy.issues ?? [], finishReason: response.stopReason,
          });
        }
        if (!pending.length) throw new RuntimeError("provider stopped for tool use without a tool call", "missing_tool_call");
        if (hop + 1 >= this.maxHops) throw new RuntimeError("tool hop limit reached before executing another tool", "tool_hop_limit");
        if (report.modelCalls.length >= this.maxModelCalls) throw new RuntimeError("no model call remains to interpret a tool result", "model_call_limit");
        messages.push({ role: "assistant", content: response.content });
        const results: ToolResultBlock[] = [];

        for (const { call, toolInput } of pending) {
          timeout.check();
          const span = toolSpans.get(call.id);
          try {
            let value: unknown;
            let mode: "read" | "write" = "write";
            try {
              if (!allowed.has(call.name)) throw new RuntimeError(`tool is not allowed in this turn: ${call.name}`, "tool_not_allowed");
              if (call.name === choiceName && input.choice) {
                if (report.choice !== undefined) throw new RuntimeError("choice already made", "choice_already_made");
                value = await timeout.run(() => input.choice!.parse ? input.choice!.parse(toolInput) : toolInput as TChoice);
                if (value === undefined) throw new RuntimeError("choice cannot be undefined", "choice_invalid");
                report.choice = structuredClone(value as TChoice);
                await checkpoint();
                if (input.choice.onChoice) {
                  await checkpointToolStart(call);
                  if (span) trace?.emit(span, { type: "tool.started", toolCallId: call.id, toolName: call.name }, () => report.choice);
                  await timeout.run(() => input.choice!.onChoice!(structuredClone(report.choice!), context));
                }
                value = { ok: true, chosen: structuredClone(report.choice) };
              } else {
                mode = this.tools.mode(call.name);
                if (input.choice && mode === "write") {
                  if (report.choice === undefined && input.choice.requiredFirst) throw new RuntimeError(`write tool ${call.name} requires ${choiceName} first`, "choice_required_before_write");
                  if (report.choice !== undefined) {
                    const authorized = await timeout.run(() => input.choice!.authorizeWrite?.(structuredClone(report.choice!), { name: call.name, input: toolInput }, context) ?? false);
                    if (authorized !== true) throw new RuntimeError(`choice did not authorize write tool ${call.name}`, "choice_write_not_authorized");
                  }
                }
                value = await timeout.run(() => this.tools.execute(call.name, toolInput, {
                  ...context, toolCallId: call.id,
                  ...(span ? { trace: span.context } : {}),
                  recordReceipt: (receiptId) => {
                    if (typeof receiptId !== "string" || !receiptId.trim()) throw new TypeError("receiptId must be a nonempty string");
                    call.receiptIds.push(receiptId);
                  },
                }, () => { timeout.check(); return checkpointToolStart(call); }, span && trace ? parsed => {
                  trace.emit(span, { type: "tool.started", toolCallId: call.id, toolName: call.name }, () => parsed);
                  timeout.check();
                } : undefined));
              }
              call.status = "completed";
              call.ok = true;
              await checkpoint();
            } catch (error) {
              timeout.check();
              if (error instanceof RuntimeError && error.code === "checkpoint_failed") throw error;
              call.errorCode = error instanceof RuntimeError && ["tool_not_allowed", "choice_already_made", "choice_invalid",
                "choice_required_before_write", "choice_write_not_authorized"].includes(error.code) ? error.code : "tool_failed";
              if (call.status === "unknown" && mode === "write") throw new RuntimeError(`tool ${call.name} may have caused effects`, "tool_outcome_unknown", { cause: error });
              if ((call.name === choiceName && report.choice !== undefined) || this.options.toolErrorMode === "throw") throw new RuntimeError(`tool ${call.name} failed`, "tool_failed", { cause: error });
              results.push({ type: "tool_result", toolUseId: call.id, isError: true,
                content: await this.toolResult({ error: error instanceof ModelSafeToolError ? error.message : "Tool failed.", code: call.errorCode }, call, context, timeout, trace, span) });
              continue;
            }
            results.push({ type: "tool_result", toolUseId: call.id, content: await this.toolResult(value, call, context, timeout, trace, span) });
          } finally { finishTool(call); }
        }
        messages.push({ role: "user", content: results });
        awaitingToolAnswer = true;
      }
      throw new RuntimeError("tool hop limit exhausted", "tool_hop_limit");
    } catch (error) {
      report.toolCalls.forEach(finishTool);
      if (trace) trace.emit(trace.root, { type: "turn.finished", status: "failed",
        errorCode: error instanceof RuntimeError ? error.code : "turn_failed", durationMs: trace.duration(trace.root) });
      trace?.close(); updateTrace();
      throw new RuntimeError(error instanceof Error ? error.message : "turn failed",
        error instanceof RuntimeError ? error.code : "turn_failed", {
          cause: error instanceof RuntimeError ? error.cause ?? error : error,
          report: snapshot(report),
        });
    } finally {
      trace?.close();
      timeout.dispose();
    }
  }
}
