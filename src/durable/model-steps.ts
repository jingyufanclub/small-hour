import { createHash, randomUUID } from "node:crypto";
import { toUSVString, types } from "node:util";
import { checkAbort } from "../deadline.js";
import { readInputContent } from "../input.js";
import { readTraceInput } from "../tracing.js";
import type { SmallHourRuntime } from "../runtime.js";
import { RuntimeError, type StructuredTurnInput, type StructuredTurnResult, type TurnInput, type TurnReport, type TurnResult } from "../types.js";
import { canonicalJson } from "./json.js";
import { initializeTimestamps, readTimestamps, recordTime, type DurableClockOptions, type RecordTimestamps } from "./lifecycle.js";
import { readReport, readResult, reportValue, resultJson, type SavedTurn } from "./model-step-record.js";
import type { OperationRequest, SqliteDatabase } from "./sqlite.js";

export interface ModelRecoveryContract {
  sideEffectFree: true;
  maxAttempts: number;
  maxModelCalls: number;
  admissionDenials?: "pause";
  progress?: "single-call";
}
export interface ModelStepRecoveryDecision { action: "retry"; checkpoint: string; reason: string; evidence: unknown }
export type ModelStepAttempt = { attemptId: string; report: TurnReport } & (
  | { status: "started" | "completed"; recovery?: never; errorCode?: never }
  | { status: "failed"; errorCode: string; recovery?: ModelStepRecoveryDecision }
  | { status: "superseded"; recovery: ModelStepRecoveryDecision; errorCode?: never }
);
type ArchivedAttempt = ModelStepAttempt & { recovery: ModelStepRecoveryDecision };
export type ModelStepState = RecordTimestamps & { attemptId: string; report: TurnReport; checkpoint: string;
  attempts: ModelStepAttempt[]; recovery?: ModelRecoveryContract } & (
  | { status: "started" }
  | { status: "failed"; errorCode: string }
  | { status: "completed"; result: SavedTurn }
);
export interface ModelStepResult<Result> extends RecordTimestamps {
  attemptId: string;
  replayed: boolean;
  result: Result;
}
export interface ModelStepGuard { assertActive(phase?: "progress"): void }
export interface ModelStepOptions extends Partial<ModelStepGuard> { recovery?: ModelRecoveryContract }
export class ModelStepError extends Error {
  constructor(readonly code: "invalid_request" | "contract_conflict" | "step_unresolved" | "invalid_checkpoint" | "invalid_result" | "step_changed"
    | "recovery_not_allowed" | "recovery_limit" | "stale_checkpoint",
    message: string, options?: ErrorOptions & { state?: ModelStepState }) {
    super(message, options);
    this.name = "ModelStepError";
    if (options?.state !== undefined) this.state = options.state;
  }
  readonly state?: ModelStepState;
}

function checkedRequest(request: OperationRequest) {
  try {
    const { scope, id, kind, version, input } = request;
    if ([scope, id, kind, version].some(value => typeof value !== "string" || !value.trim())) throw new TypeError("Missing step identity");
    return { scope, id, kind, version, inputJson: canonicalJson(input) };
  } catch (cause) {
    throw new ModelStepError("invalid_request", "The model step needs an identity and JSON input.", { cause });
  }
}
type CheckedRequest = ReturnType<typeof checkedRequest>;
type AnyInput = TurnInput | StructuredTurnInput<unknown>;
type ActiveStep = Pick<ModelStepState, "attemptId" | "report" | "status" | "recovery" | "createdAt" | "updatedAt">;
type LoadedStep = { state: ModelStepState; turnJson: string; reportJson: string; archived: ArchivedAttempt[] };
type Progress = { archived: ArchivedAttempt[]; reportJson: string; updatedAt: number };
type StepWrite =
  | { status: "started" }
  | { status: "completed"; result: string; assertActive(): void }
  | { status: "failed"; errorCode: string };

export class TaskModelRun implements ModelStepOptions {
  recovery?: ModelRecoveryContract;
  completed?: Extract<ModelStepState, { status: "completed" }>;

  constructor(readonly assertActive: ModelStepGuard["assertActive"], readonly beforeAdmission: () => void, recovery?: ModelRecoveryContract) {
    if (recovery) this.recovery = recovery;
  }
}

const runningAttempt = "scope = ? AND id = ? AND attempt_id = ? AND status = 'started'";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected an object");
  return value as Record<string, unknown>;
}
function nonempty(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Expected a nonempty string");
}
function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new TypeError("Unexpected stored field");
}
export function readModelRecoveryContract(value: unknown): ModelRecoveryContract {
  const row = object(value);
  exact(row, ["sideEffectFree", "maxAttempts", "maxModelCalls", "admissionDenials", "progress"]);
  if (row.sideEffectFree !== true || ![row.maxAttempts, row.maxModelCalls].every(limit => Number.isSafeInteger(limit) && Number(limit) > 0)
    || (row.progress !== undefined && row.progress !== "single-call")
    || (row.admissionDenials !== undefined && row.admissionDenials !== "pause")) {
    throw new TypeError("Recovery requires side-effect-free execution and positive integer limits");
  }
  return { sideEffectFree: true, maxAttempts: row.maxAttempts as number, maxModelCalls: row.maxModelCalls as number,
    ...(row.admissionDenials === "pause" ? { admissionDenials: "pause" } : {}),
    ...(row.progress === "single-call" ? { progress: "single-call" } : {}) };
}
export function readModelStepRecoveryDecision(value: unknown): ModelStepRecoveryDecision {
  const row = object(value);
  exact(row, ["action", "checkpoint", "reason", "evidence"]);
  nonempty(row.reason);
  if (row.action !== "retry" || typeof row.checkpoint !== "string" || !/^sha256:[a-f0-9]{64}$/.test(row.checkpoint) || !("evidence" in row)) {
    throw new TypeError("Recovery needs a retry decision and the inspected checkpoint");
  }
  return JSON.parse(canonicalJson(row)) as ModelStepRecoveryDecision;
}
function toolFree(input: AnyInput): void {
  if (input.choice !== undefined || (!input.structuredOutput && (!Array.isArray(input.allowedTools) || input.allowedTools.length !== 0))
    || (input.structuredOutput && input.allowedTools !== undefined)) throw new TypeError("Recovery requires a tool-free turn without a choice");
}
function activeGuard(options?: ModelStepOptions): ModelStepGuard["assertActive"] {
  const guard = options?.assertActive;
  if (guard !== undefined && (typeof guard !== "function" || types.isAsyncFunction(guard))) {
    throw new ModelStepError("invalid_request", "Model-step guards must be synchronous.");
  }
  return phase => {
    const value: unknown = guard?.call(options, phase);
    if (value && (typeof value === "object" || typeof value === "function") && "then" in value && typeof value.then === "function") {
      if (types.isPromise(value)) void value.catch(() => {});
      throw new ModelStepError("invalid_request", "Model-step guards must be synchronous.");
    }
  };
}
function prepare(input: AnyInput) {
  if (input.signal) checkAbort(input.signal);
  if ([input.structuredOutput?.parse, input.choice?.parse].some(parse => types.isAsyncFunction(parse))) {
    throw new ModelStepError("invalid_request", "Model-step validators must be synchronous.");
  }
  let contract: string;
  try { contract = turnContract(input); } catch (cause) {
    throw new ModelStepError("invalid_request", "The model step turn needs JSON configuration.", { cause });
  }
  const selected = JSON.parse(contract) as AnyInput;
  if (input.trace !== undefined) selected.trace = readTraceInput(input.trace);
  if (input.signal !== undefined) selected.signal = input.signal;
  if (selected.choice && input.choice) {
    if (input.choice.parse !== undefined) selected.choice.parse = input.choice.parse;
    if (input.choice.authorizeWrite !== undefined) selected.choice.authorizeWrite = input.choice.authorizeWrite;
    if (input.choice.onChoice !== undefined) selected.choice.onChoice = input.choice.onChoice;
  }
  if (selected.structuredOutput && input.structuredOutput) selected.structuredOutput.parse = input.structuredOutput.parse;
  return { contract, selected };
}

function definedFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
}

function turnContract(input: AnyInput): string {
  const { choice, structuredOutput } = input;
  return canonicalJson(definedFields({
    agentId: input.agentId, input: readInputContent(input.input), turnId: input.turnId, maxTokens: input.maxTokens,
    thinking: input.thinking ? { budgetTokens: input.thinking.budgetTokens } : undefined,
    allowedTools: input.allowedTools,
    choice: choice ? definedFields({ name: choice.name, description: choice.description,
      inputSchema: choice.inputSchema, strict: choice.strict, required: choice.required, requiredFirst: choice.requiredFirst }) : undefined,
    structuredOutput: structuredOutput ? { schema: structuredOutput.schema } : undefined,
  }));
}

function validatePreserved(parse: (value: unknown) => unknown, value: unknown): void {
  const parsed = parse(structuredClone(value));
  if (types.isPromise(parsed)) {
    void parsed.catch(() => {});
    throw new TypeError("Model-step validators must be synchronous");
  }
  if (canonicalJson(parsed) !== canonicalJson(value)) throw new TypeError("Validation changed the saved value");
}

function validateResult(saved: SavedTurn | string, input: AnyInput, code: "invalid_result" | "invalid_checkpoint"): SavedTurn {
  try {
    const result = typeof saved === "string" ? readResult(JSON.parse(saved)) : saved;
    if (result.status === "structured") {
      if (!input.structuredOutput) throw new TypeError("Unexpected structured result");
      validatePreserved(input.structuredOutput.parse, result.value);
    } else {
      if (input.structuredOutput) throw new TypeError("Missing structured result");
      if (result.choice !== undefined && input.choice?.parse) {
        validatePreserved(input.choice.parse, result.choice);
      }
      if (input.choice && (input.choice.required ?? true) && result.choice === undefined) throw new TypeError("Missing required choice");
    }
    return result;
  } catch (cause) {
    throw new ModelStepError(code, "The model step result failed validation.", { cause });
  }
}

function admissionOnly(attempt: Pick<ModelStepAttempt, "status" | "errorCode" | "report">): boolean {
  return attempt.status === "failed" && attempt.errorCode === "model_call_denied" && attempt.report.modelCalls.length === 1
    && attempt.report.modelCalls[0]?.admission === "denied" && attempt.report.toolCalls.length === 0;
}
export function isAdmissionPause(state: ModelStepState): boolean {
  return state.recovery?.admissionDenials === "pause" && state.status === "failed" && admissionOnly(state);
}
export function admissionPauseCount(state: ModelStepState): number {
  return state.recovery?.admissionDenials === "pause" ? state.attempts.filter(admissionOnly).length : 0;
}
function attemptCount(attempts: readonly ModelStepAttempt[], recovery: ModelRecoveryContract): number {
  return attempts.filter(attempt => recovery.admissionDenials !== "pause" || !admissionOnly(attempt)).length;
}
function callCount(attempts: readonly { report: TurnReport }[], recovery: ModelRecoveryContract): number {
  return attempts.reduce((count, attempt) => count + attempt.report.modelCalls.filter(call =>
    recovery.admissionDenials !== "pause" || call.admission !== "denied").length, 0);
}
function recoveryReport(report: TurnReport, agentId: string, turnId: string): TurnReport {
  if (report.agentId !== agentId || report.turnId !== turnId || report.choice !== undefined
    || report.toolCalls.some(call => call.status !== "not_started")) throw new TypeError("Recovery report contains incompatible work");
  return report;
}
function distinctCalls(attempts: readonly { report: TurnReport }[]): void {
  const ids = new Set<string>();
  for (const { report } of attempts) {
    for (const { callId } of report.modelCalls) {
      if (ids.has(callId)) throw new ModelStepError("invalid_checkpoint", "Repeated model call identity.");
      ids.add(callId);
    }
  }
}
function preservedReport(previous: TurnReport, next: TurnReport): TurnReport {
  const merged = structuredClone(next);
  if (previous.agentId !== next.agentId || previous.turnId !== next.turnId || previous.modelCalls.length > next.modelCalls.length
    || previous.toolCalls.length > next.toolCalls.length) throw new TypeError("Attempt progress lost previously saved work");
  for (const [index, old] of previous.modelCalls.entries()) {
    const current = merged.modelCalls[index];
    if (!current || old.callId !== current.callId || old.provider !== current.provider || old.attempt !== current.attempt || old.hop !== current.hop) {
      throw new TypeError("Attempt progress changed a provider call identity");
    }
    if (old.admission === "denied" && current.admission !== "denied") throw new TypeError("Attempt progress changed an admission refusal");
    if (old.status === "responded" && current.status !== "responded") merged.modelCalls[index] = old;
    else {
      if (old.usage && !current.usage) current.usage = old.usage;
      if (old.requestId && !current.requestId) current.requestId = old.requestId;
      if (old.responseId && !current.responseId) current.responseId = old.responseId;
      if (old.status === "responded" && current.status === "responded" && old.stop && !current.stop) current.stop = old.stop;
      if (old.accounting === "recorded") current.accounting = "recorded";
    }
  }
  if (previous.usage.length > merged.usage.length) merged.usage = structuredClone(previous.usage);
  merged.hops = Math.max(previous.hops, merged.hops);
  return merged;
}

function checkpoint(request: CheckedRequest, turn: unknown, recovery: ModelRecoveryContract | undefined,
  attempt: ModelStepAttempt, archived: ArchivedAttempt[], result: SavedTurn | undefined): string {
  return "sha256:" + createHash("sha256").update(canonicalJson({ scope: request.scope, id: request.id,
    kind: request.kind, version: request.version, input: JSON.parse(request.inputJson), turn,
    format: recovery ? 2 : 1, attempt, archived, result: result ?? null })).digest("hex");
}

export class SqliteModelStepStore {
  private readonly now: () => number;
  constructor(private readonly database: SqliteDatabase, options: DurableClockOptions = {}) { this.now = options.now ?? Date.now; }

  initialize(): void {
    this.database.exec(`CREATE TABLE IF NOT EXISTS small_hour_model_steps (
      scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, version TEXT NOT NULL,
      input_json TEXT NOT NULL, turn_json TEXT NOT NULL, attempt_id TEXT NOT NULL,
      status TEXT NOT NULL, report_json TEXT NOT NULL, result_json TEXT, error_code TEXT,
      format_version INTEGER NOT NULL, PRIMARY KEY (scope, id)
    )`);
    initializeTimestamps(this.database, "small_hour_model_steps", [[1, 3], [2, 4]]);
    this.database.exec(`CREATE TRIGGER IF NOT EXISTS small_hour_model_steps_contract_update
      BEFORE UPDATE OF scope, id, kind, version, input_json, turn_json, format_version, created_at ON small_hour_model_steps
      BEGIN SELECT RAISE(ABORT, 'The model step contract is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS small_hour_model_steps_contract_insert
      BEFORE INSERT ON small_hour_model_steps
      WHEN EXISTS (SELECT 1 FROM small_hour_model_steps WHERE scope = NEW.scope AND id = NEW.id)
      BEGIN SELECT RAISE(IGNORE); END`);
  }

  inspect(request: OperationRequest): ModelStepState | undefined {
    const checked = checkedRequest(request);
    const row = this.row(checked);
    return row === undefined ? undefined : this.load(checked, row).state;
  }

  async run<T>(request: OperationRequest, runtime: SmallHourRuntime, input: StructuredTurnInput<T>, options?: ModelStepOptions): Promise<ModelStepResult<StructuredTurnResult<T>>>;
  async run<T = unknown>(request: OperationRequest, runtime: SmallHourRuntime, input: TurnInput<T>, options?: ModelStepOptions): Promise<ModelStepResult<TurnResult<T>>>;
  async run(request: OperationRequest, runtime: SmallHourRuntime, input: AnyInput, options?: ModelStepOptions): Promise<ModelStepResult<SavedTurn>> {
    const assertActive = activeGuard(options), { contract, selected } = prepare(input);
    let recovery: ModelRecoveryContract | undefined;
    try {
      if (options?.recovery !== undefined) { recovery = readModelRecoveryContract(options.recovery); toolFree(selected); }
    } catch (cause) { throw new ModelStepError("invalid_request", "The recovery contract requires bounded, side-effect-free model work.", { cause }); }
    const checked = checkedRequest(request);
    const started = this.transaction(() => {
      const attemptId = randomUUID(), turnId = selected.turnId ?? attemptId;
      const report: TurnReport = { agentId: selected.agentId, turnId, hops: 0, toolCalls: [], modelCalls: [], usage: [] };
      readReport(report);
      if (toUSVString(checked.kind) !== checked.kind || toUSVString(checked.version) !== checked.version) {
        throw new ModelStepError("contract_conflict", "The step kind and version must round-trip through SQLite text.");
      }
      if (recovery && (!report.agentId.trim() || !turnId.trim() || selected.turnId === null)) {
        throw new ModelStepError("invalid_checkpoint", "Recovery requires a nonempty agent ID and turn ID.");
      }
      const storedTurn = recovery ? canonicalJson({ turn: JSON.parse(contract), recovery, turnId }) : contract;
      const storedReport = recovery ? canonicalJson({ report, attempts: [] }) : canonicalJson(report);
      const createdAt = recordTime(this.now);
      const inserted = this.database.prepare(`INSERT INTO small_hour_model_steps
        (scope, id, kind, version, input_json, turn_json, attempt_id, status, report_json, format_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?, ?) ON CONFLICT(scope, id) DO NOTHING`)
        .run(checked.scope, checked.id, checked.kind, checked.version, checked.inputJson, storedTurn, attemptId, storedReport, recovery ? 4 : 3, createdAt, createdAt);
      if (Number(inserted.changes) === 0) {
        const saved = this.load(checked, this.row(checked));
        if (saved.turnJson !== contract || canonicalJson(saved.state.recovery ?? null) !== canonicalJson(recovery ?? null)) {
          throw new ModelStepError("contract_conflict", "This step identity is already bound to a different turn contract.");
        }
        return { state: saved.state };
      }
      if (Number(inserted.changes) !== 1) throw new ModelStepError("step_changed", "The started model step was not recorded.");
      assertActive("progress");
      return { storedTurn, state: { attemptId, report, status: "started" as const, createdAt, updatedAt: createdAt, ...(recovery && { recovery }) },
        previous: { archived: [], reportJson: storedReport, updatedAt: createdAt } };
    });
    if (!started.previous) return this.replay(started.state, selected);
    const saved = await this.execute(checked, runtime, selected, started.state, assertActive, started.previous,
      options instanceof TaskModelRun ? options.beforeAdmission : undefined);
    if (options instanceof TaskModelRun && saved.result.status !== "rejected") {
      const { attemptId, createdAt, updatedAt, result } = saved;
      const report = structuredClone(reportValue(result));
      const current = { attemptId, status: "completed" as const, report };
      options.completed = { ...current, result, attempts: [current], createdAt, updatedAt, ...(recovery && { recovery }),
        checkpoint: checkpoint(checked, JSON.parse(started.storedTurn), recovery, current, [], result) };
    }
    return saved;
  }

  async recover<T>(request: OperationRequest, runtime: SmallHourRuntime, input: StructuredTurnInput<T>, decision: ModelStepRecoveryDecision, guard?: ModelStepGuard): Promise<ModelStepResult<StructuredTurnResult<T>>>;
  async recover<T = unknown>(request: OperationRequest, runtime: SmallHourRuntime, input: TurnInput<T>, decision: ModelStepRecoveryDecision, guard?: ModelStepGuard): Promise<ModelStepResult<TurnResult<T>>>;
  async recover(request: OperationRequest, runtime: SmallHourRuntime, input: AnyInput, decision: ModelStepRecoveryDecision, guard?: ModelStepGuard): Promise<ModelStepResult<SavedTurn>> {
    const assertActive = activeGuard(guard), { contract, selected } = prepare(input), checked = checkedRequest(request);
    let approved: ModelStepRecoveryDecision;
    try { approved = readModelStepRecoveryDecision(decision); }
    catch (cause) { throw new ModelStepError("invalid_request", "Recovery needs an explicit decision with JSON evidence.", { cause }); }
    const started = this.transaction(() => {
      const saved = this.load(checked, this.row(checked)), { state } = saved;
      if (saved.turnJson !== contract) throw new ModelStepError("contract_conflict", "Recovery cannot change the saved turn contract.");
      if (state.checkpoint !== approved.checkpoint) throw new ModelStepError("stale_checkpoint", "The inspected model step has changed.", { state });
      if (state.status === "completed") return { state, replayed: true as const };
      if (!state.recovery) throw new ModelStepError("recovery_not_allowed", "This model step did not opt into recovery before execution.", { state });
      if (attemptCount(state.attempts, state.recovery) >= state.recovery.maxAttempts
        || callCount(state.attempts, state.recovery) >= state.recovery.maxModelCalls) {
        throw new ModelStepError("recovery_limit", "The model step has exhausted its recovery allowance.", { state });
      }
      const archived: ArchivedAttempt = state.status === "failed"
        ? { attemptId: state.attemptId, status: "failed", errorCode: state.errorCode, report: state.report, recovery: approved }
        : { attemptId: state.attemptId, status: "superseded", report: state.report, recovery: approved };
      const attemptId = randomUUID();
      const report: TurnReport = { agentId: state.report.agentId, turnId: state.report.turnId, hops: 0, toolCalls: [], modelCalls: [], usage: [] };
      const updatedAt = recordTime(this.now, state.updatedAt);
      const attempts = [...saved.archived, archived];
      const reportJson = canonicalJson({ report, attempts });
      const changed = this.database.prepare(`UPDATE small_hour_model_steps
        SET attempt_id = ?, status = 'started', report_json = ?, result_json = NULL, error_code = NULL, updated_at = ?
        WHERE scope = ? AND id = ? AND attempt_id = ? AND status <> 'completed'`)
        .run(attemptId, reportJson, updatedAt, checked.scope, checked.id, state.attemptId);
      if (Number(changed.changes) !== 1) throw new ModelStepError("step_changed", "The recovery attempt was not recorded.");
      assertActive("progress");
      // A superseded worker can still report usage. Failed attempts have already stopped.
      const previous = attempts.some(a => a.status === "superseded") ? undefined : { archived: attempts, reportJson, updatedAt };
      return { replayed: false as const, previous, state: { attemptId, report, status: "started" as const,
        createdAt: state.createdAt, updatedAt, recovery: state.recovery } };
    });
    if (started.replayed) return this.replay(started.state, selected);
    return this.execute(checked, runtime, selected, started.state, assertActive, started.previous,
      guard instanceof TaskModelRun ? guard.beforeAdmission : undefined);
  }

  private replay(state: ModelStepState, input: AnyInput): ModelStepResult<SavedTurn> {
    if (state.status !== "completed") throw new ModelStepError("step_unresolved",
      "This model step has no completed checkpoint; the application must reconcile it before starting new work.", { state });
    return { attemptId: state.attemptId, replayed: true, result: validateResult(state.result, input, "invalid_checkpoint"),
      createdAt: state.createdAt, updatedAt: state.updatedAt };
  }

  private async execute(checked: CheckedRequest, runtime: SmallHourRuntime, selected: AnyInput, state: ActiveStep,
    assertActive: ModelStepGuard["assertActive"], previous?: Progress, beforeAdmission?: () => void): Promise<ModelStepResult<SavedTurn>> {
    let lastReport = state.report;
    try {
      const invoke = { ...selected, turnId: state.report.turnId };
      const current = state.recovery?.progress === "single-call"
        ? this.database.prepare(`SELECT 1 FROM small_hour_model_steps WHERE ${runningAttempt}`) : undefined;
      const observer = {
        ...(current && { singleCall: { ...(beforeAdmission && { beforeAdmission }), assertActive(phase?: "progress") {
          if (!current.get(checked.scope, checked.id, state.attemptId)) {
            throw new ModelStepError("step_changed", "The model step is no longer the active attempt.");
          }
          assertActive(phase);
        } } }),
        checkpoint: (report: TurnReport, phase?: "progress") => {
          lastReport = report;
          this.update(checked, state, report, { status: "started" }, previous);
          // The single-call runner checks the live claim when the spending hook actually runs.
          if (!current || !beforeAdmission) assertActive(phase);
        },
      };
      const result = invoke.structuredOutput
        ? await runtime.turn(invoke as StructuredTurnInput<unknown>, observer)
        : await runtime.turn(invoke as TurnInput, observer);
      lastReport = result;
      const json = resultJson(result), validated = validateResult(json, selected, "invalid_result");
      const completed = this.update(checked, state, validated, { status: "completed", result: json, assertActive }, previous);
      return { attemptId: state.attemptId, replayed: false, result: validated, createdAt: completed.createdAt, updatedAt: completed.updatedAt };
    } catch (cause) {
      const failure = cause instanceof RuntimeError && cause.cause instanceof ModelStepError ? cause.cause : cause;
      try {
        const report = cause instanceof RuntimeError && cause.report ? cause.report : lastReport;
        this.update(checked, state, report, { status: "failed",
          errorCode: failure instanceof RuntimeError || failure instanceof ModelStepError ? failure.code : "step_failed" }, previous);
      } catch (saveFailure) {
        if (saveFailure instanceof ModelStepError && saveFailure.code === "step_changed") throw saveFailure;
        throw new AggregateError([cause, saveFailure], "The model step failed and its final state could not be saved.", { cause });
      }
      throw failure;
    }
  }

  private transaction<T>(work: () => T): T {
    const db = this.database;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      try { db.exec("ROLLBACK"); } catch (rollbackError) {
        throw new AggregateError([cause, rollbackError], "The checkpoint failed and SQLite rollback could not be confirmed.", { cause });
      }
      throw cause;
    }
  }

  private saveLateReport(request: CheckedRequest, attemptId: string, incoming: TurnReport,
    { state, archived, reportJson }: LoadedStep) {
    const attempt = archived.find(item => item.attemptId === attemptId);
    if (!attempt) return;
    recoveryReport(incoming, state.report.agentId, state.report.turnId);
    attempt.report = preservedReport(attempt.report, incoming);
    distinctCalls(state.attempts);
    const encoded = canonicalJson({ report: state.report, attempts: archived });
    if (encoded === reportJson) return;
    const changed = this.database.prepare(`UPDATE small_hour_model_steps
      SET updated_at = ?, report_json = ?
      WHERE scope = ? AND id = ? AND attempt_id = ?`)
      .run(recordTime(this.now, state.updatedAt), encoded, request.scope, request.id, state.attemptId);
    if (Number(changed.changes) !== 1) throw new ModelStepError("step_changed", "The superseded attempt's evidence could not be saved.");
  }

  private update(request: CheckedRequest, active: ActiveStep, report: TurnReport, write: StepWrite, previous?: Progress) {
    const { attemptId } = active, { status } = write;
    const result = status === "completed" ? write.result : null, errorCode = status === "failed" ? write.errorCode : null;
    const incoming = reportValue(report);
    if (status !== "completed") readReport(incoming);
    const outcome = this.transaction(() => {
      // A recovered attempt must read live history because late workers can update their archived evidence.
      const saved = previous ? undefined : this.load(request, this.row(request));
      if (saved && saved.state.attemptId !== attemptId) {
        this.saveLateReport(request, attemptId, incoming, saved);
        return "changed";
      }
      const state = saved?.state ?? active, archived = previous?.archived ?? saved?.archived ?? [];
      if (state.recovery) recoveryReport(incoming, state.report.agentId, state.report.turnId);
      if (state.status !== "started") return "changed";
      if (incoming.agentId !== state.report.agentId || incoming.turnId !== state.report.turnId) throw new TypeError("Attempt identity changed");
      if (archived.length) distinctCalls([...archived, { report: incoming }]);
      const encoded = canonicalJson(state.recovery ? { report: incoming, attempts: archived } : incoming);
      if (status === "completed") write.assertActive();
      const priorTime = previous?.updatedAt ?? state.updatedAt;
      const updatedAt = recordTime(this.now, priorTime);
      const unchanged = status === "started" && encoded === (previous?.reportJson ?? saved?.reportJson);
      const key = [request.scope, request.id, attemptId];
      const matched = unchanged
        ? this.database.prepare(`SELECT 1 FROM small_hour_model_steps WHERE ${runningAttempt}`).get(...key)
        : Number(this.database.prepare(`UPDATE small_hour_model_steps
          SET updated_at = ?, status = ?, report_json = ?, result_json = ?, error_code = ?
          WHERE ${runningAttempt}`)
          .run(updatedAt, status, encoded, result, errorCode, ...key).changes) === 1;
      if (!matched) {
        if (previous) {
          const latest = this.load(request, this.row(request));
          if (latest.state.attemptId !== attemptId) {
            this.saveLateReport(request, attemptId, incoming, latest);
            return "changed";
          }
        }
        throw new ModelStepError("step_changed", "The model step is no longer the active attempt.");
      }
      const limit = status === "started" && state.recovery
        && callCount([...archived, { report: incoming }], state.recovery) > state.recovery.maxModelCalls;
      return { createdAt: state.createdAt, limit, updatedAt, unchanged, encoded };
    });
    if (outcome === "changed") throw new ModelStepError("step_changed", "The model step is no longer the active attempt.");
    if (previous && !outcome.unchanged) {
      previous.reportJson = outcome.encoded;
      previous.updatedAt = outcome.updatedAt;
    }
    if (outcome.limit) throw new ModelStepError("recovery_limit", "The model step has exhausted its cumulative call allowance.");
    return outcome;
  }

  private row(request: CheckedRequest): unknown {
    return this.database.prepare("SELECT * FROM small_hour_model_steps WHERE scope = ? AND id = ?").get(request.scope, request.id);
  }

  private load(request: CheckedRequest, value: unknown): LoadedStep {
    if (!value || typeof value !== "object") throw new ModelStepError("invalid_checkpoint", "The model step record is unavailable.");
    const row = value as Record<string, unknown>;
    // Recovery checkpoints bind the payload format independently of timestamp storage.
    const format = Number(row.format_version) - 2;
    if (typeof row.kind !== "string" || typeof row.version !== "string" || typeof row.input_json !== "string"
      || (format !== 1 && format !== 2)) {
      throw new ModelStepError("invalid_checkpoint", "The model step format is unavailable or unsupported.");
    }
    if (row.kind !== request.kind || row.version !== request.version || row.input_json !== request.inputJson) {
      throw new ModelStepError("contract_conflict", "This step identity is already bound to a different workflow contract.");
    }
    try {
      nonempty(row.attempt_id);
      if (typeof row.report_json !== "string" || typeof row.turn_json !== "string") throw new TypeError("Missing step fields");
      const storedTurn = object(JSON.parse(row.turn_json)), storedReport = JSON.parse(row.report_json);
      let turn = storedTurn, report: TurnReport, recovery: ModelRecoveryContract | undefined, turnId: string;
      const archived: ArchivedAttempt[] = [];
      if (format === 2) {
        exact(storedTurn, ["turn", "recovery", "turnId"]);
        turn = object(storedTurn.turn); nonempty(storedTurn.turnId); turnId = storedTurn.turnId;
        recovery = readModelRecoveryContract(storedTurn.recovery);
        toolFree(turn as unknown as AnyInput);
        if (turn.turnId !== undefined && turn.turnId !== turnId) throw new TypeError("Changed logical turn identity");
        const envelope = object(storedReport); exact(envelope, ["report", "attempts"]);
        if (!Array.isArray(envelope.attempts)) throw new TypeError("Invalid attempt history");
        nonempty(turn.agentId);
        for (const value of envelope.attempts) {
          const attempt = object(value); exact(attempt, ["attemptId", "report", "status", "errorCode", "recovery"]);
          nonempty(attempt.attemptId);
          const base = { attemptId: attempt.attemptId, report: recoveryReport(readReport(attempt.report), turn.agentId, turnId), recovery: readModelStepRecoveryDecision(attempt.recovery) };
          if (attempt.status === "failed") { nonempty(attempt.errorCode); archived.push({ ...base, status: "failed", errorCode: attempt.errorCode }); }
          else if (attempt.status === "superseded" && attempt.errorCode === undefined) archived.push({ ...base, status: "superseded" });
          else throw new TypeError("Invalid archived attempt");
        }
        if (attemptCount(archived, recovery) >= recovery.maxAttempts) throw new TypeError("Invalid attempt history");
        report = recoveryReport(readReport(envelope.report), turn.agentId, turnId);
      } else {
        report = readReport(storedReport);
        turnId = typeof turn.turnId === "string" ? turn.turnId : row.attempt_id;
      }
      if (report.agentId !== turn.agentId || report.turnId !== turnId) throw new TypeError("Mismatched turn identity");
      readInputContent(turn.input);
      let current: ModelStepAttempt, result: SavedTurn | undefined;
      if (row.status === "completed") {
        if (typeof row.result_json !== "string" || row.error_code !== null) throw new TypeError("Missing completion");
        result = readResult(JSON.parse(row.result_json));
        if (canonicalJson(reportValue(result)) !== canonicalJson(report)) throw new TypeError("Mismatched completion report");
        current = { attemptId: row.attempt_id, report, status: "completed" };
      } else {
        if (row.result_json !== null) throw new TypeError("Unexpected result");
        if (row.status === "started" && row.error_code === null) current = { attemptId: row.attempt_id, report, status: "started" };
        else if (row.status === "failed") { nonempty(row.error_code); current = { attemptId: row.attempt_id, report, status: "failed", errorCode: row.error_code }; }
        else throw new TypeError("Invalid step state");
      }
      const attempts = [...archived, current];
      if (new Set(attempts.map(attempt => attempt.attemptId)).size !== attempts.length) throw new TypeError("Repeated model attempt identity");
      if (archived.length) distinctCalls(attempts);
      const base = { attemptId: row.attempt_id, report, attempts, ...readTimestamps(row), ...(recovery ? { recovery } : {}),
        checkpoint: checkpoint(request, storedTurn, recovery, current, archived, result) };
      const state: ModelStepState = current.status === "completed" ? { ...base, status: "completed", result: result! }
        : current.status === "failed" ? { ...base, status: "failed", errorCode: current.errorCode } : { ...base, status: "started" };
      return { state, turnJson: canonicalJson(turn), reportJson: row.report_json, archived };
    } catch (cause) {
      throw new ModelStepError("invalid_checkpoint", "The saved model step failed validation.", { cause });
    }
  }
}
