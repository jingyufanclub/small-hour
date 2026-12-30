import { randomUUID } from "node:crypto";
import type { TurnDeadline } from "./deadline.js";
import { dispatchNotStarted, readModelCallStop } from "./model-call-record.js";
import { withRetry, type RetryPolicy } from "./retry.js";
import type { TurnTrace } from "./tracing.js";
import { RuntimeError, type ModelCallContext, type ModelCallHooks, type ModelCallRecord,
  type ModelCallCompletion, type ModelProvider, type ProviderRequest, type ProviderResponse, type TurnContext, type TurnObserver, type TurnReport } from "./types.js";

class ProviderFailure extends Error {}

export type CallPhase = "admission" | "dispatch" | "settlement";

export async function completeModelCall(
  provider: ModelProvider,
  request: ProviderRequest,
  context: TurnContext,
  report: TurnReport,
  options: { retry: RetryPolicy; maxModelCalls: number; hooks?: ModelCallHooks; deadline: TurnDeadline;
    singleCall?: TurnObserver["singleCall"]; checkpoint?: (phase?: CallPhase) => Promise<void>; trace?: TurnTrace },
): Promise<{ response: ProviderResponse; call: ModelCallRecord }> {
  const { signal } = context;
  const { deadline } = options;
  try {
    return await withRetry(async () => {
      deadline.check();
      if (report.modelCalls.length >= options.maxModelCalls) throw new RuntimeError("model call limit reached", "model_call_limit");
      const trace = options.trace, span = trace?.child(), startedAt = performance.now();
      const model = provider.model;
      const callContext: ModelCallContext = {
        ...context, callId: randomUUID(), provider: provider.name,
        ...(model === undefined ? {} : { model }),
        attempt: report.modelCalls.length + 1, hop: report.hops,
        maxTokens: request.maxTokens, ...(request.thinking ? { thinking: request.thinking } : {}),
        ...(span ? { trace: span.context } : {}),
      };
      let call: ModelCallRecord = {
        callId: callContext.callId, provider: provider.name, attempt: callContext.attempt, hop: report.hops,
        status: "not_started", accounting: "unrecorded",
        ...(span ? { trace: span.context } : {}),
      };
      let failure: unknown;
      if (span) trace?.emit(span, { type: "model.started", callId: call.callId, provider: call.provider,
        ...(model === undefined ? {} : { model }), attempt: call.attempt, hop: call.hop });
      try {
        const callIndex = report.modelCalls.length;
        report.modelCalls.push(call);
        await options.checkpoint?.("admission");
        let admitted: boolean | undefined;
        if (options.hooks?.admit) {
          try {
            const { signal: _, trace: __, ...body } = request;
            admitted = await deadline.run(async () => {
              const pending = options.singleCall?.beforeAdmission?.();
              if (pending !== undefined) await pending;
              deadline.check();
              return options.hooks!.admit!(callContext, body);
            });
          }
          catch (error) {
            deadline.check();
            throw new RuntimeError("model admission failed", "model_call_admission_failed", { cause: error });
          }
          if (admitted !== true) {
            if (admitted === false) {
              call = { callId: call.callId, provider: call.provider, attempt: call.attempt, hop: call.hop,
                ...(call.trace ? { trace: call.trace } : {}), status: "not_started", admission: "denied", accounting: "unrecorded" };
              report.modelCalls[callIndex] = call;
              await options.checkpoint?.();
            }
            throw new RuntimeError("host denied model call", "model_call_denied");
          }
        }

        const record = async (completion: ModelCallCompletion) => {
          if (!options.hooks?.record) return;
          try {
            const outcome = await deadline.run(() => options.hooks!.record!(structuredClone(call), callContext, completion));
            if (outcome !== "unrecorded") call.accounting = "recorded";
          } catch (error) {
            deadline.check();
            throw new RuntimeError("model accounting failed", "model_call_accounting_failed", { cause: error });
          }
        };

        let response: ProviderResponse;
        try {
          // Explicit content capture must not expose the request before authorization.
          if (options.checkpoint && (!options.singleCall || trace?.capturesContent)) {
            call.status = "unknown";
            try { await options.checkpoint("dispatch"); }
            finally { call.status = "not_started"; }
          }
          response = await deadline.run(async () => {
            if (span && trace) {
              trace.emit(span, { type: "model.request", format: "runtime" }, () => {
                const { signal: _, trace: __, ...body } = request;
                return body;
              });
              deadline.check();
            }
            const observer = span && trace?.provider(span);
            if (options.singleCall) {
              try {
                const pending: unknown = options.singleCall.assertActive();
                if (pending !== undefined) await pending;
              } catch (cause) {
                throw new RuntimeError("turn checkpoint failed", "checkpoint_failed", { cause });
              }
              deadline.check();
            }
            call.status = "unknown";
            return provider.complete(observer ? { ...request, trace: observer } : request);
          });
        } catch (error) {
          deadline.check();
          if (call.status === "not_started") {
            if (admitted && options.hooks?.record) {
              await record({ errorCode: dispatchNotStarted, durationMs: Math.max(0, performance.now() - startedAt) });
              if (call.accounting === "unrecorded") throw new RuntimeError("unused reservation remains unsettled", "model_call_accounting_failed", { cause: error });
            }
            throw error;
          }
          const info = provider.failureInfo?.(error);
          call.status = info?.status ?? "unknown";
          if (info?.requestId !== undefined) call.requestId = info.requestId;
          await options.checkpoint?.("settlement");
          await record({ errorCode: "provider_failed", durationMs: Math.max(0, performance.now() - startedAt) });
          if (options.hooks?.record) {
            await options.checkpoint?.();
            if (call.accounting === "unrecorded") throw new RuntimeError("failed model call accounting remains unsettled", "model_call_accounting_failed", { cause: error });
          }
          throw new ProviderFailure("provider failed", { cause: error });
        }
        if (span) trace?.emit(span, { type: "model.response", format: "runtime" }, () => response);
        call = { ...call, status: "responded" };
        report.modelCalls[callIndex] = call;
        if (response.requestId !== undefined) call.requestId = response.requestId;
        if (response.responseId !== undefined) call.responseId = response.responseId;
        if (response.usage) {
          call.usage = { ...response.usage };
          report.usage.push({ ...response.usage });
        }
        let invalidStop: unknown;
        try {
          call.stop = readModelCallStop({ status: "responded", stop: { reason: response.stopReason,
            ...(response.nativeStopReason === undefined ? {} : { nativeReason: response.nativeStopReason }) } });
        } catch (cause) { invalidStop = cause; }
        await options.checkpoint?.("settlement");
        await record({ response, durationMs: Math.max(0, performance.now() - startedAt) });
        if (options.hooks?.record) await options.checkpoint?.();
        if (invalidStop) throw new RuntimeError("provider returned invalid stop evidence", "invalid_provider_stop", { cause: invalidStop });
        return { response, call };
      } catch (error) { failure = error; throw error; }
      finally {
        if (span && trace) {
          trace.emit(span, { type: "model.finished", record: call, durationMs: trace.duration(span),
            ...(failure === undefined ? {} : { errorCode: failure instanceof RuntimeError ? failure.code : "provider_failed" }) });
          span.closed = true;
          report.trace = trace.summary();
        }
      }
    }, {
      ...options.retry,
      retryable: (error) => error instanceof ProviderFailure
        && (options.retry.retryable?.(error.cause) ?? provider.isRetryable?.(error.cause) ?? false),
    }, signal);
  } catch (error) {
    deadline.check();
    if (error instanceof ProviderFailure) throw new RuntimeError("provider failed", "provider_failed", { cause: error.cause });
    throw error;
  }
}
