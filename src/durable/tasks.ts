import { randomUUID } from "node:crypto";
import { types } from "node:util";
import type { SmallHourRuntime } from "../runtime.js";
import type { StructuredTurnInput, TurnInput } from "../types.js";
import { canonicalJson } from "./json.js";
import { DeliveryLedger, acceptedDelivery, conflictingDeliveryReceipts, deliveryKey, type DeliverySink, type DeliveryState, type DeliveryOutcome } from "./delivery.js";
import { SqliteModelStepStore, TaskModelRun, admissionPauseCount, isAdmissionPause, readModelRecoveryContract, readModelStepRecoveryDecision,
  type ModelRecoveryContract, type ModelStepRecoveryDecision, type ModelStepState } from "./model-steps.js";
import { SqliteOperationStore, type OperationReceipt, type OperationRequest, type SqliteDatabase } from "./sqlite.js";
import { initializeTimestamps, readTimestamps, recordTime, type RecordTimestamps } from "./lifecycle.js";

export type TaskStatus = "queued" | "running" | "deferred" | "paused" | "completed" | "cancelled" | "rejected" | "failed" | "uncertain";
export interface TaskSchedule { concurrencyScope: string; dueAt: number; maxAttempts: number }
type AdmissionPermission = { status: "allow" } | { status: "rejected"; reason: string };
export type TaskPermission = AdmissionPermission | { status: "deferred"; reason: string; dueAt: number };
export interface TaskContext {
  task: OperationRequest;
  stepId: string;
  results: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
  assertActive(): void;
}
export type TaskStep<Database> = { id: string } & (
  | { kind: "local"; execute(database: Database, context: TaskContext): unknown; parseResult(value: unknown): unknown }
  | { kind: "model"; recovery?: ModelRecoveryContract;
    authorizeAdmission?(context: TaskContext): AdmissionPermission;
    prepare(context: TaskContext): { runtime: SmallHourRuntime; input: TurnInput | StructuredTurnInput<unknown> } }
  | { kind: "delivery"; sink: DeliverySink }
);
export interface TaskWorkflow<Database> {
  kind: string;
  version: string;
  steps: readonly TaskStep<Database>[];
  authorize(context: TaskContext): TaskPermission;
  retry?(error: unknown, context: TaskContext): { dueAt: number; reason: string } | undefined;
}
export interface TaskClaim { token: string; workerId: string | null }
export interface TaskClaimRevocation { claim: TaskClaim; reason: string; evidence: unknown; revokedAt: number }
export interface TaskResolution { status: "failed" | "cancelled"; reason: string; evidence: unknown }
type CompletedDelivery = Extract<DeliveryState, { status: "accepted" | "confirmed" }>;
type CompletedModelStep = Extract<ModelStepState, { status: "completed" }>;
export type TaskStepState = {
  id: string;
  request: OperationRequest;
} & (
  | { kind: "local"; model?: never; delivery?: never } & (
    { status: "not_started"; result?: never; receipt?: never } | { status: "completed"; result: unknown; receipt: OperationReceipt<unknown> }
  )
  | { kind: "model"; delivery?: never } & (
    | { status: "not_started"; model?: never; result?: never }
    | { status: "unresolved"; model: Exclude<ModelStepState, CompletedModelStep>; result?: never }
    | { status: "completed"; model: CompletedModelStep; result: CompletedModelStep["result"] }
  )
  | { kind: "delivery"; model?: never; result?: never } & (
    | { status: "completed"; delivery: CompletedDelivery }
    | { status: "not_started" | "unresolved"; delivery: Exclude<DeliveryState, CompletedDelivery> }
  )
);
export interface TaskState extends OperationRequest, TaskSchedule, RecordTimestamps {
  status: TaskStatus;
  attempts: number;
  admissionPauses: number;
  reason: string | null;
  cancellationReason: string | null;
  leaseUntil: number | null;
  claim: TaskClaim | null;
  claimRevocations: TaskClaimRevocation[];
  resolution: TaskResolution | null;
  steps: TaskStepState[];
}
export interface TaskRunResult extends TaskState { error?: unknown }
export class TaskError extends Error {
  constructor(readonly code: "invalid_request" | "invalid_task" | "contract_conflict" | "claim_lost" | "task_changed" | "rollback_failed",
    message: string, options?: ErrorOptions) {
    super(message, options); this.name = "TaskError";
  }
}
type Stop = { status: "cancelled" | "rejected" | "deferred"; reason: string; dueAt?: number };
class TaskStopped extends Error { constructor(readonly outcome: Stop) { super(outcome.reason); } }
type Plan = ({ id: string; kind: "local" } | { id: string; kind: "model"; recovery?: ModelRecoveryContract }
  | { id: string; kind: "delivery"; idempotency: "key" | "none"; reconciliation: boolean })[];
type StoredTask = Omit<TaskState, "steps" | "claim"> & { plan: Plan; token: string | null; workerId: string | null; scheduleJson: string };
type Key = Pick<OperationRequest, "scope" | "id">;
type ModelRecovery = ModelStepRecoveryDecision & { stepId: string };
type ClaimSelection = { key?: Key; recovery?: never } | { key: Key; recovery: ModelRecovery | "delivery" };
type CompletedStep = Extract<TaskStepState, { status: "completed" }>;
type ClaimResult = { settled: TaskState } | { task: StoredTask; unresolvedModel: boolean; started: Map<string, string | undefined> };

const activeClaim = "scope = ? AND id = ? AND format_version = 2 AND status = 'running' AND token = ? AND lease_until > ?";

function nonempty(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Expected a nonempty string");
}
function integer(value: unknown, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new TypeError("Expected a bounded nonnegative integer");
}
function sync<T>(value: T): T {
  if (value && (typeof value === "object" || typeof value === "function") && "then" in value && typeof value.then === "function") {
    if (types.isPromise(value)) void value.catch(() => {});
    throw new TypeError("Task definitions and policies must be synchronous");
  }
  return value;
}
function schedule(value: TaskSchedule): TaskSchedule {
  nonempty(value.concurrencyScope); integer(value.dueAt); integer(value.maxAttempts, 1);
  return { concurrencyScope: value.concurrencyScope, dueAt: value.dueAt, maxAttempts: value.maxAttempts };
}
function plan(steps: readonly { id: string; kind: string; sink?: DeliverySink; idempotency?: string; reconciliation?: boolean; recovery?: unknown }[]): Plan {
  if (!Array.isArray(steps) || !steps.length) throw new TypeError("A workflow requires ordered steps");
  const ids = new Set<string>();
  return steps.map(step => {
    nonempty(step.id);
    if (ids.has(step.id)) throw new TypeError("Repeated step");
    ids.add(step.id);
    if (step.recovery !== undefined && step.kind !== "model") throw new TypeError("Only model steps support model recovery");
    if (step.kind === "delivery") {
      if (steps.length !== 1) throw new TypeError("A delivery workflow must contain only its fixed output handoff");
      const idempotency = step.sink ? step.sink.idempotency : step.idempotency;
      const reconciliation = step.sink ? typeof step.sink.reconcile === "function" : step.reconciliation;
      if ((idempotency !== "key" && idempotency !== "none") || typeof reconciliation !== "boolean") throw new TypeError("Invalid delivery contract");
      return { id: step.id, kind: step.kind, idempotency, reconciliation };
    }
    if (step.kind !== "local" && step.kind !== "model") throw new TypeError("Invalid step");
    if (step.kind === "model" && step.recovery !== undefined) return { id: step.id, kind: step.kind, recovery: readModelRecoveryContract(step.recovery) };
    return { id: step.id, kind: step.kind };
  });
}
function identity(task: OperationRequest): OperationRequest {
  for (const field of [task.scope, task.id, task.kind, task.version]) nonempty(field);
  return { scope: task.scope, id: task.id, kind: task.kind, version: task.version, input: JSON.parse(canonicalJson(task.input)) };
}
function claimState(row: Record<string, unknown>) {
  if (Number(row.format_version) !== 2) throw new TypeError("Unsupported task format");
  const status = row.status as TaskStatus;
  if (!["queued", "running", "deferred", "paused", "completed", "cancelled", "rejected", "failed", "uncertain"].includes(status)) throw new TypeError("Invalid status");
  if (status === "running") { nonempty(row.token); integer(row.lease_until); }
  else if (row.token !== null || row.lease_until !== null || row.worker_id !== null) throw new TypeError("Unexpected claim");
  if (row.worker_id !== null) nonempty(row.worker_id);
  if (row.cancellation_reason !== null) nonempty(row.cancellation_reason);
  return { ...readTimestamps(row), status, token: row.token as string | null, workerId: row.worker_id,
    leaseUntil: row.lease_until as number | null, cancellationReason: row.cancellation_reason };
}
function operation(task: StoredTask, step: Plan[number]): OperationRequest {
  return { scope: canonicalJson(["small-hour-task", task.scope, task.id]), id: step.id,
    kind: task.kind, version: task.version, input: { input: task.input, steps: task.plan } };
}

function withDeliveryPolicy(state: TaskState): TaskState {
  const step = state.steps[0];
  if (step?.kind !== "delivery" || step.status === "completed") return state;
  const delivery = step.delivery;
  if (delivery.status !== "uncertain" && ["rejected", "deferred", "cancelled"].includes(state.status)
    && (delivery.status !== state.status || !("reason" in delivery) || delivery.reason !== state.reason
      || (delivery.status === "deferred" && delivery.dueAt !== state.dueAt))) {
    const { attempts, createdAt, updatedAt } = delivery;
    step.delivery = state.status === "deferred"
      ? { attempts, createdAt, updatedAt, status: "deferred", reason: state.reason!, dueAt: state.dueAt, evidence: { authority: "task_policy" } }
      : { attempts, createdAt, updatedAt, status: "rejected", reason: state.reason!, evidence: { authority: "task_policy" } };
  }
  return state;
}

function rejectedOutput(step: TaskStepState): boolean {
  return step.kind === "model" && step.status === "completed" && step.result.status === "rejected";
}

function savedOutcome(state: TaskState): Pick<TaskState, "status" | "reason"> | undefined {
  const delivery = state.steps[0]?.delivery;
  const exhausted = state.attempts - state.admissionPauses >= state.maxAttempts;
  if (delivery && !exhausted) return;
  const rejected = state.steps.some(rejectedOutput);
  if (rejected || state.steps.at(-1)?.status === "completed") {
    if (state.cancellationReason) return { status: "cancelled", reason: state.cancellationReason };
    return rejected ? { status: "rejected", reason: "model_output_rejected" } : { status: "completed", reason: null };
  }
  if (!exhausted) return;
  const uncertain = delivery ? delivery.status === "uncertain" : ["running", "uncertain", "paused"].includes(state.status);
  return { status: uncertain ? "uncertain" : "failed", reason: "attempt_limit" };
}

export class TaskLocalOperation<Database> {
  constructor(private readonly step: Extract<TaskStep<Database>, { kind: "local" }>,
    private readonly context: () => TaskContext, readonly parseResult: (value: unknown) => unknown) {}

  execute(database: Database): unknown { return sync(this.step.execute(database, this.context())); }
}

export class SqliteTaskRunner<Database extends SqliteDatabase> {
  private readonly workflows: TaskWorkflow<Database>[];
  private readonly operations: SqliteOperationStore<Database>;
  private readonly models: SqliteModelStepStore;
  private readonly deliveries: DeliveryLedger;
  private readonly leaseMs: number;
  private readonly minRemainingLeaseMs: number;
  private readonly now: () => number;
  private readonly workerId: string | null;

  constructor(private readonly database: Database, workflows: readonly TaskWorkflow<Database>[], options: {
    leaseMs: number; minRemainingLeaseMs?: number; now?: () => number; workerId?: string;
  }) {
    integer(options.leaseMs, 1);
    const { minRemainingLeaseMs = options.leaseMs } = options;
    integer(minRemainingLeaseMs, 1);
    if (minRemainingLeaseMs > options.leaseMs) throw new TypeError("Minimum remaining time exceeds the lease duration.");
    this.minRemainingLeaseMs = minRemainingLeaseMs;
    if (options.workerId !== undefined) nonempty(options.workerId);
    this.workerId = options.workerId ?? null;
    this.leaseMs = options.leaseMs; this.now = options.now ?? Date.now;
    const keys = new Set<string>();
    this.workflows = workflows.map(workflow => {
      nonempty(workflow.kind); nonempty(workflow.version); plan(workflow.steps);
      const key = canonicalJson([workflow.kind, workflow.version]);
      if (keys.has(key)) throw new TypeError("Repeated workflow version");
      keys.add(key);
      const callbacks = [workflow.authorize, ...(workflow.retry ? [workflow.retry] : []),
        ...workflow.steps.flatMap<unknown>(step => step.kind === "local" ? [step.execute, step.parseResult] : step.kind === "model" ? [step.prepare] : [])];
      if (callbacks.some(callback => typeof callback !== "function" || types.isAsyncFunction(callback))) throw new TypeError("Task definitions require synchronous callbacks");
      for (const step of workflow.steps) if (step.kind === "delivery" && (typeof step.sink.send !== "function"
        || (step.sink.reconcile !== undefined && typeof step.sink.reconcile !== "function") || workflow.retry)) throw new TypeError("Delivery retries require sink evidence");
      const steps = workflow.steps.map(step => {
        if (step.kind === "delivery") return { ...step, sink: {
          idempotency: step.sink.idempotency, send: step.sink.send.bind(step.sink),
          ...(step.sink.reconcile && { reconcile: step.sink.reconcile.bind(step.sink) }),
        } };
        if (step.kind === "local") return { ...step };
        const { id, kind, prepare, recovery, authorizeAdmission } = step;
        if (authorizeAdmission !== undefined && (recovery?.progress !== "single-call"
          || typeof authorizeAdmission !== "function" || types.isAsyncFunction(authorizeAdmission))) {
          throw new TypeError("Admission authorization requires a synchronous policy and single-call progress.");
        }
        return { id, kind, prepare: prepare.bind(step),
          ...(recovery !== undefined && { recovery: readModelRecoveryContract(recovery) }),
          ...(authorizeAdmission && { authorizeAdmission: authorizeAdmission.bind(step) }) };
      });
      return { ...workflow, steps };
    });
    this.operations = new SqliteOperationStore(database, { now: this.now }); this.models = new SqliteModelStepStore(database, { now: this.now });
    this.deliveries = new DeliveryLedger(database, { now: this.now });
  }

  initialize(): void {
    const kinds = new Set(this.workflows.flatMap(workflow => workflow.steps.map(step => step.kind)));
    if (kinds.has("local")) this.operations.initialize();
    if (kinds.has("model")) this.models.initialize();
    if (kinds.has("delivery")) this.deliveries.initialize();
    this.database.exec(`CREATE TABLE IF NOT EXISTS small_hour_tasks (
      scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, version TEXT NOT NULL,
      input_json TEXT NOT NULL, plan_json TEXT NOT NULL, schedule_json TEXT NOT NULL,
      concurrency_scope TEXT NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL,
      status TEXT NOT NULL, token TEXT, lease_until INTEGER, reason TEXT, cancellation_reason TEXT,
      resolution_json TEXT, format_version INTEGER NOT NULL, PRIMARY KEY (scope, id)
    );
    CREATE INDEX IF NOT EXISTS small_hour_tasks_due ON small_hour_tasks (kind, version, status, due_at);
    CREATE INDEX IF NOT EXISTS small_hour_tasks_scope ON small_hour_tasks (concurrency_scope, status)`);
    initializeTimestamps(this.database, "small_hour_tasks", [[1, 2]]);
    if (!this.database.prepare("SELECT name FROM pragma_table_info('small_hour_tasks') WHERE name = 'admission_pauses'").get()) {
      this.database.exec(`ALTER TABLE small_hour_tasks ADD COLUMN admission_pauses INTEGER NOT NULL DEFAULT 0
        CHECK (typeof(admission_pauses) = 'integer' AND admission_pauses BETWEEN 0 AND 9007199254740991)`);
    }
    if (!this.database.prepare("SELECT name FROM pragma_table_info('small_hour_tasks') WHERE name = 'worker_id'").get()) {
      this.database.exec("ALTER TABLE small_hour_tasks ADD COLUMN worker_id TEXT");
    }
    if (!this.database.prepare("SELECT name FROM pragma_table_info('small_hour_tasks') WHERE name = 'claim_revocations_json'").get()) {
      this.database.exec("ALTER TABLE small_hour_tasks ADD COLUMN claim_revocations_json TEXT NOT NULL DEFAULT '[]'");
    }
    this.database.exec(`CREATE TRIGGER IF NOT EXISTS small_hour_tasks_contract_update
      BEFORE UPDATE OF scope, id, kind, version, input_json, plan_json, schedule_json, concurrency_scope ON small_hour_tasks
      WHEN NEW.scope IS NOT OLD.scope OR NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.version IS NOT OLD.version
        OR NEW.input_json IS NOT OLD.input_json OR NEW.plan_json IS NOT OLD.plan_json
        OR NEW.schedule_json IS NOT OLD.schedule_json OR NEW.concurrency_scope IS NOT OLD.concurrency_scope
      BEGIN SELECT RAISE(ABORT, 'The task contract is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS small_hour_tasks_contract_insert
      BEFORE INSERT ON small_hour_tasks
      WHEN EXISTS (SELECT 1 FROM small_hour_tasks previous WHERE previous.scope = NEW.scope AND previous.id = NEW.id
        AND (NEW.kind IS NOT previous.kind OR NEW.version IS NOT previous.version
          OR NEW.input_json IS NOT previous.input_json OR NEW.plan_json IS NOT previous.plan_json
          OR NEW.schedule_json IS NOT previous.schedule_json OR NEW.concurrency_scope IS NOT previous.concurrency_scope))
      BEGIN SELECT RAISE(ABORT, 'The task contract is immutable.'); END`);
  }

  enqueue(request: OperationRequest, timing: TaskSchedule): TaskState {
    let selected: OperationRequest, selectedSchedule: TaskSchedule;
    try { selected = identity(request); selectedSchedule = schedule(timing); }
    catch (cause) { throw new TaskError("invalid_request", "Tasks require a scoped versioned identity, JSON input and a bounded schedule.", { cause }); }
    const workflow = this.definition(selected);
    const expectedPlan = canonicalJson(plan(workflow.steps)), expectedSchedule = canonicalJson(selectedSchedule);
    return this.savepoint(() => {
      const existing = this.read(selected);
      if (existing) {
        if (canonicalJson(identity(existing)) !== canonicalJson(selected) || canonicalJson(existing.plan) !== expectedPlan || existing.scheduleJson !== expectedSchedule) {
          throw new TaskError("contract_conflict", "This task identity is already bound to a different contract.");
        }
        return withDeliveryPolicy(this.readProgress(existing));
      }
      const time = recordTime(this.now);
      const inserted = this.database.prepare(`INSERT INTO small_hour_tasks
        (scope, id, kind, version, input_json, plan_json, schedule_json, concurrency_scope, due_at, attempts, status, format_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued', 2, ?, ?) RETURNING *`)
        .get(selected.scope, selected.id, selected.kind, selected.version, canonicalJson(selected.input), expectedPlan, expectedSchedule,
          selectedSchedule.concurrencyScope, selectedSchedule.dueAt, time, time);
      if (!inserted) throw new TaskError("claim_lost", "The task transition did not commit one row.");
      return this.readProgress(this.decode(inserted));
    });
  }

  inspect(key: Key): TaskState | undefined {
    return this.withReadSnapshot(() => {
      const task = this.read(key);
      return task && withDeliveryPolicy(this.readProgress(task));
    });
  }

  private withReadSnapshot<T>(read: () => T): T {
    this.database.exec("SAVEPOINT small_hour_task_inspect");
    try { return read(); }
    finally { this.database.exec("RELEASE SAVEPOINT small_hour_task_inspect"); }
  }

  private readProgress(task: StoredTask, receipts?: ReadonlyMap<string, CompletedStep>): TaskState {
    const { plan, token, workerId, scheduleJson: _schedule, ...state } = task;
    const steps: TaskStepState[] = plan.map(step => {
      const completed = receipts?.get(step.id);
      if (completed) return completed;
      const request = step.kind === "delivery" ? identity(task) : operation(task, step);
      if (step.kind === "delivery") {
        const delivery = this.deliveries.inspect(task);
        if (delivery.attempts.length > task.attempts) throw new TaskError("invalid_task", "Delivery attempts exceed task claims.");
        return acceptedDelivery(delivery) ? { id: step.id, kind: "delivery", request, delivery, status: "completed" }
          : { id: step.id, kind: "delivery", request, delivery, status: delivery.attempts.length ? "unresolved" : "not_started" };
      }
      if (task.attempts === 0) return { id: step.id, kind: step.kind, request, status: "not_started" };
      if (step.kind === "local") {
        const receipt = this.operations.find(request, value => value);
        return receipt ? { id: step.id, kind: "local", request, status: "completed", result: receipt.result, receipt }
          : { id: step.id, kind: "local", request, status: "not_started" };
      }
      const model = this.models.inspect(request);
      if (!model) return { id: step.id, kind: "model", request, status: "not_started" };
      return model.status === "completed" ? { id: step.id, kind: "model", request, status: "completed", model, result: model.result }
        : { id: step.id, kind: "model", request, status: "unresolved", model };
    });
    let unfinished = false;
    for (const step of steps) {
      if (unfinished && step.status !== "not_started") throw new TaskError("invalid_task", "Stored steps are out of order.");
      if (step.status !== "completed" || rejectedOutput(step)) unfinished = true;
    }
    if (state.status === "completed" && unfinished) throw new TaskError("invalid_task", "Completed tasks require every step to have an accepted result.");
    const pauses = steps.reduce((count, step) => count + (step.model ? admissionPauseCount(step.model) : 0), 0);
    if (state.admissionPauses > pauses) throw new TaskError("invalid_task", "Task admission credits require model refusal evidence.");
    if (state.status === "paused") {
      const step = steps.find(step => step.status !== "completed");
      if (!step?.model || !isAdmissionPause(step.model) || state.reason !== "model_admission_denied") {
        throw new TaskError("invalid_task", "A paused task requires a refused model admission.");
      }
    }
    return { ...state, claim: token === null ? null : { token, workerId }, steps };
  }

  cancel(key: Key, reason: string): TaskState {
    nonempty(reason);
    this.transaction(() => {
      const task = this.required(key);
      if (!["queued", "deferred", "paused", "running", "uncertain"].includes(task.status)) return;
      if (task.cancellationReason !== null) return;
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET cancellation_reason = ?,
        status = CASE WHEN status IN ('running', 'uncertain') THEN status ELSE 'cancelled' END,
        reason = CASE WHEN status IN ('running', 'uncertain') THEN reason ELSE ? END, updated_at = ? WHERE scope = ? AND id = ?`)
        .run(reason, reason, recordTime(this.now, task.updatedAt), key.scope, key.id));
    });
    return this.inspect(key)!;
  }

  revokeClaim(key: Key, decision: Omit<TaskClaimRevocation, "revokedAt">): TaskState {
    let selected: Omit<TaskClaimRevocation, "revokedAt">;
    try {
      nonempty(decision.claim.token); nonempty(decision.reason);
      if (decision.claim.workerId !== null) nonempty(decision.claim.workerId);
      if (decision.evidence == null) throw new TypeError("Worker termination requires evidence");
      selected = JSON.parse(canonicalJson({ claim: decision.claim, reason: decision.reason, evidence: decision.evidence }));
    } catch (cause) { throw new TaskError("invalid_request", "Claim revocation requires the inspected claim and verified worker-stop evidence.", { cause }); }
    return this.transaction(() => {
      const task = this.required(key);
      if (task.status !== "running" || task.token !== selected.claim.token || task.workerId !== selected.claim.workerId) {
        throw new TaskError("task_changed", "The inspected claim is no longer current.");
      }
      const state = this.readProgress(task);
      const unresolved = state.steps.some(step => step.status === "unresolved");
      const status = unresolved ? "uncertain" : task.cancellationReason ? "cancelled" : "deferred";
      const dueAt = this.time(), reason = task.cancellationReason ?? selected.reason;
      const time = recordTime(() => dueAt, task.updatedAt);
      const history = [...task.claimRevocations, { ...selected, revokedAt: time }];
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET status = ?, reason = ?, due_at = ?,
        token = NULL, worker_id = NULL, lease_until = NULL, claim_revocations_json = ?, updated_at = ?
        WHERE scope = ? AND id = ? AND token = ?`)
        .run(status, reason, dueAt, canonicalJson(history), time, key.scope, key.id, selected.claim.token));
      return withDeliveryPolicy({ ...state, status, reason, dueAt, claim: null, leaseUntil: null,
        claimRevocations: history, updatedAt: time });
    });
  }

  resolve(key: Key, resolution: TaskResolution): TaskState {
    nonempty(resolution.reason);
    if (!["failed", "cancelled"].includes(resolution.status) || resolution.evidence == null) throw new TaskError("invalid_request", "Resolution requires a terminal outcome and verified evidence.");
    const json = canonicalJson({ status: resolution.status, reason: resolution.reason, evidence: resolution.evidence });
    this.transaction(() => {
      const task = this.required(key);
      if (task.resolution && canonicalJson(task.resolution) === json) return;
      if (task.status !== "uncertain") throw new TaskError("task_changed", "Only uncertain tasks accept a resolution.");
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET status = ?, reason = ?, resolution_json = ?, updated_at = ? WHERE scope = ? AND id = ?`)
        .run(resolution.status, resolution.reason, json, recordTime(this.now, task.updatedAt), key.scope, key.id));
    });
    return this.inspect(key)!;
  }

  async runNext(options: { signal?: AbortSignal } = {}): Promise<TaskRunResult | undefined> {
    if (options.signal?.aborted) return undefined;
    const claimed = this.claim();
    if (!claimed) return undefined;
    return this.executeClaimed(claimed, options);
  }

  async run(key: Key, options: { signal?: AbortSignal } = {}): Promise<TaskRunResult | undefined> {
    if (options.signal?.aborted) return undefined;
    nonempty(key.scope); nonempty(key.id);
    const claimed = this.claim({ key });
    if (!claimed) return undefined;
    return this.executeClaimed(claimed, options);
  }

  private async executeClaimed(selection: ClaimResult, options: { signal?: AbortSignal }, recovery?: ModelRecovery): Promise<TaskRunResult | undefined> {
    if ("settled" in selection) return selection.settled;
    const { task: claimed, unresolvedModel, started } = selection;
    if (!recovery && unresolvedModel) {
      return this.finish(claimed, "uncertain", "model_step_unresolved");
    }
    const workflow = this.definition(claimed);
    const results = new Map<string, unknown>();
    const receipts = new Map<string, CompletedStep>();
    const first = workflow.steps[0];
    if (!first) throw new TaskError("invalid_task", "A workflow requires ordered steps.");
    let stepId = first.id, stopped: TaskStopped | undefined;
    const { scope, id, kind, version, input: taskInput } = claimed;
    const context = (): TaskContext => ({ task: { scope, id, kind, version, input: structuredClone(taskInput) }, stepId,
      results: structuredClone(Object.fromEntries(results)), ...(options.signal && { signal: options.signal }), assertActive });
    const stop = (outcome: Stop): never => { stopped = new TaskStopped(outcome); throw stopped; };
    const checkClaim = () => {
      const { cancellationReason } = this.fenced(claimed);
      if (cancellationReason) stop({ status: "cancelled", reason: cancellationReason });
    };
    const authorize = (admission?: (context: TaskContext) => TaskPermission) => {
      if (options.signal?.aborted) stop({ status: "deferred", dueAt: this.time(), reason: "worker_aborted" });
      const permission = sync(admission ? admission(context()) : workflow.authorize(context()));
      if (permission.status !== "allow") {
        if (permission.status !== "rejected" && (admission || permission.status !== "deferred")) throw new TypeError("Invalid task permission");
        nonempty(permission.reason);
        if (permission.status === "deferred") integer(permission.dueAt);
        stop(permission);
      }
    };
    const checkPermission = (admission?: (context: TaskContext) => TaskPermission) => {
      try { authorize(admission); }
      finally {
        // Claim loss and cancellation take precedence even when the synchronous policy fails.
        checkClaim();
      }
    };
    const assertActive = () => checkPermission();
    if (first.kind === "delivery") return this.dispatchDelivery(claimed, first.sink, assertActive, options.signal);
    for (const step of workflow.steps) {
      if (step.kind === "delivery") throw new TaskError("invalid_task", "Unexpected delivery step");
      stepId = step.id;
      const request = operation(claimed, step);
      let localAttempt = false;
      const previousAttempt = started.get(step.id);
      try {
        let result: unknown;
        if (step.kind === "local") {
          const replay = started.has(step.id);
          if (replay) checkClaim();
          const parse = step.parseResult;
          const parseResult = (value: unknown) => {
            // The parser can retain its argument. Keep the original JSON for later steps and the final receipt.
            result = value;
            return parse(structuredClone(value));
          };
          let receipt = replay ? this.operations.find(request, parseResult) : undefined;
          if (!receipt) {
            localAttempt = true;
            receipt = this.transaction(() => {
              assertActive();
              const saved = this.operations.commit(request, new TaskLocalOperation(step, context, parseResult));
              // BEGIN IMMEDIATE excludes other claim writers, but local work can change permission or outlast the lease.
              authorize();
              this.checkLease(claimed.leaseUntil);
              return saved.receipt;
            });
            localAttempt = false;
          }
          receipts.set(step.id, { id: step.id, request, kind: "local", status: "completed", result, receipt: { ...receipt, result } });
        } else {
          const recovering = recovery?.stepId === step.id;
          if (previousAttempt && !recovering) checkClaim();
          else if (recovering || !step.authorizeAdmission) assertActive();
          else {
            // Preparation has no effects. The attempt's first write checks the live claim inside its transaction.
            authorize();
            this.checkLease(claimed.leaseUntil);
          }
          const prepared = sync(step.prepare(context()));
          const signal = options.signal && prepared.input.signal ? AbortSignal.any([options.signal, prepared.input.signal]) : options.signal ?? prepared.input.signal;
          const input = signal ? { ...prepared.input, signal } : prepared.input;
          const guard = new TaskModelRun(phase => phase === "progress" ? checkClaim() : assertActive(),
            step.authorizeAdmission ? () => checkPermission(step.authorizeAdmission) : checkClaim, step.recovery);
          let saved;
          if (recovery && recovering) {
            const { stepId: _stepId, ...decision } = recovery;
            saved = input.structuredOutput
              ? await this.models.recover(request, prepared.runtime, input, decision, guard)
              : await this.models.recover(request, prepared.runtime, input, decision, guard);
          } else {
            saved = input.structuredOutput
              ? await this.models.run(request, prepared.runtime, input, guard)
              : await this.models.run(request, prepared.runtime, input, guard);
          }
          result = saved.result;
          if (guard.completed) receipts.set(step.id, { id: step.id, request, kind: "model", status: "completed",
            result: guard.completed.result, model: guard.completed });
          if (saved.result.status === "rejected") return this.finish(claimed, "rejected", "model_output_rejected");
        }
        results.set(step.id, result);
        if (step !== workflow.steps.at(-1)) this.renew(claimed);
      } catch (error) {
        if (error instanceof TaskError && error.code === "rollback_failed") throw error;
        const { cancellationReason } = this.fenced(claimed);
        if (cancellationReason && step.kind === "model" && step.authorizeAdmission) {
          stopped = new TaskStopped({ status: "cancelled", reason: cancellationReason });
        } else if (error instanceof TaskStopped) stopped = error;
        const model = step.kind === "model" ? this.models.inspect(request) : undefined;
        if (model && model.attemptId !== previousAttempt && isAdmissionPause(model)) {
          return { ...this.pauseAdmission(claimed, request, model.checkpoint), error };
        }
        const unknown = model && (model.status === "started" || model.report.modelCalls.some(call => call.status === "unknown")
          || model.report.toolCalls.some(call => call.status === "unknown"));
        if (unknown || (model && model.status !== "completed" && (!stopped || stopped.outcome.status === "deferred"))) {
          return { ...this.finish(claimed, "uncertain", "model_step_unresolved"), error };
        }
        if (stopped) return this.finish(claimed, stopped.outcome.status, stopped.outcome.reason, stopped.outcome.dueAt);
        if (localAttempt && workflow.retry && claimed.attempts - claimed.admissionPauses < claimed.maxAttempts) {
          const retry = sync(workflow.retry(error, context()));
          if (retry) { integer(retry.dueAt); nonempty(retry.reason); return { ...this.finish(claimed, "deferred", retry.reason, retry.dueAt), error }; }
        }
        if (!localAttempt) throw error;
        return { ...this.finish(claimed, "failed", claimed.attempts - claimed.admissionPauses >= claimed.maxAttempts ? "attempt_limit" : "step_failed"), error };
      }
    }
    return this.finish(claimed, "completed", null, claimed.dueAt, receipts);
  }

  async retryModel(key: Key, decision: ModelRecovery, options: { signal?: AbortSignal } = {}): Promise<TaskRunResult | undefined> {
    if (options.signal?.aborted) return undefined;
    let recovery: ModelRecovery;
    try {
      const { stepId, ...record } = decision;
      nonempty(stepId);
      recovery = { stepId, ...readModelStepRecoveryDecision(record) };
    } catch (cause) { throw new TaskError("invalid_request", "Model recovery requires a step, inspected checkpoint and application decision.", { cause }); }
    const task = this.required(key);
    if (task.status !== "uncertain" && task.status !== "paused") throw new TaskError("task_changed", "Only unfinished model tasks accept recovery.");
    if (task.cancellationReason) return this.inspect(task);
    const claimed = this.claim({ key, recovery });
    return claimed ? this.executeClaimed(claimed, options, recovery) : undefined;
  }

  async retryDelivery(key: Key, options: { signal?: AbortSignal } = {}): Promise<TaskRunResult | undefined> {
    if (options.signal?.aborted) return undefined;
    const task = this.required(key), workflow = this.definition(task), step = workflow.steps[0];
    if (step?.kind !== "delivery") throw new TaskError("invalid_request", "Only fixed-output delivery tasks support delivery recovery.");
    if (task.status !== "uncertain") return this.inspect(task);
    const state = this.deliveries.inspect(task);
    if (state.status === "uncertain" && (conflictingDeliveryReceipts(state.attempts) || (step.sink.idempotency === "none" && !step.sink.reconcile))) return this.inspect(task);
    const claimed = this.claim({ key, recovery: "delivery" });
    return claimed ? this.executeClaimed(claimed, options) : undefined;
  }

  recordDeliveryOutcome(key: Key, record: { attemptId: string; outcome: DeliveryOutcome }): TaskState {
    this.transaction(() => {
      const task = this.required(key);
      if (task.plan[0]?.kind !== "delivery") throw new TaskError("invalid_request", "This task does not deliver a fixed output.");
      this.deliveries.record(task, record.attemptId, record.outcome);
    });
    return this.inspect(key)!;
  }

  private async dispatchDelivery(task: StoredTask, sink: DeliverySink, assertActive: () => void, signal?: AbortSignal): Promise<TaskRunResult> {
    let state = this.deliveries.inspect(task);
    const finish = (): TaskRunResult => {
      state = this.deliveries.inspect(task);
      if (acceptedDelivery(state)) return this.finish(task, "completed", null);
      if (state.status === "deferred") return this.finish(task, task.attempts < task.maxAttempts ? "deferred" : "failed",
        task.attempts < task.maxAttempts ? state.reason : "attempt_limit", state.dueAt);
      if (state.status === "rejected") return this.finish(task, "rejected", state.reason);
      return this.finish(task, "uncertain", state.status === "uncertain" ? state.reason : "delivery_unresolved");
    };
    const context = { idempotencyKey: deliveryKey(task), ...(signal && { signal }), assertActive };
    try {
      if (acceptedDelivery(state) || state.status === "rejected") return finish();
      if (state.status !== "queued") assertActive();
      if (state.status === "deferred" && state.dueAt > this.time()) return finish();
      if (state.status === "uncertain") {
        if (conflictingDeliveryReceipts(state.attempts)) return finish();
        if (sink.reconcile) {
          const pending = state.attempts.filter(attempt => attempt.outcome.status === "uncertain");
          const outcome = await sink.reconcile(identity(task), context);
          this.transaction(() => { for (const attempt of pending) this.deliveries.record(task, attempt.id, outcome); });
          return finish();
        }
        if (sink.idempotency === "none") return finish();
      }
      this.transaction(() => { assertActive(); this.deliveries.start(task, task.token!); });
      let outcome: DeliveryOutcome;
      try { outcome = await sink.send(identity(task), context); }
      catch (error) {
        return { ...finish(), error };
      }
      this.transaction(() => this.deliveries.record(task, task.token!, outcome));
      return finish();
    } catch (error) {
      if (error instanceof TaskError && error.code === "rollback_failed") throw error;
      this.fenced(task);
      if (error instanceof TaskStopped) {
        state = this.deliveries.inspect(task);
        if (state.status === "uncertain") return this.finish(task, "uncertain", error.outcome.reason);
        return this.finish(task, error.outcome.status, error.outcome.reason, error.outcome.dueAt);
      }
      throw error;
    }
  }

  private claim(selection: ClaimSelection = {}): ClaimResult | undefined {
    if (!this.workflows.length) return undefined;
    const { key } = selection;
    const recovery = selection.recovery === "delivery" ? undefined : selection.recovery;
    return this.transaction(() => {
      const now = this.time();
      const supported = this.workflows.map(() => "(t.kind = ? AND t.version = ?)").join(" OR ");
      const candidate = this.database.prepare(`SELECT t.* FROM small_hour_tasks t
        WHERE (${supported}) ${key ? "AND t.scope = ? AND t.id = ?" : ""}
        AND ${selection.recovery ? (recovery ? "t.status IN ('uncertain', 'paused')" : "t.status = 'uncertain'")
          : "((t.status IN ('queued', 'deferred') AND t.due_at <= ?) OR (t.status = 'running' AND t.lease_until <= ?))"}
        AND NOT EXISTS (SELECT 1 FROM small_hour_tasks other WHERE other.concurrency_scope = t.concurrency_scope
          AND (other.scope != t.scope OR other.id != t.id) AND other.status IN ('running', 'uncertain'))
        ORDER BY t.due_at, t.scope, t.id LIMIT 1`)
        .get(...this.workflows.flatMap(workflow => [workflow.kind, workflow.version]),
          ...(key ? [key.scope, key.id] : []), ...(selection.recovery ? [] : [now, now]));
      if (!candidate) {
        if (key && recovery && !["uncertain", "paused"].includes(this.required(key).status)) {
          throw new TaskError("task_changed", "The task is no longer available for model recovery.");
        }
        return undefined;
      }
      const task = this.decode(candidate);
      const saved = task.attempts === 0 && task.plan[0]?.kind !== "delivery" ? undefined : this.readProgress(task);
      const steps = saved?.steps ?? [];
      const workflow = this.definition(task);
      if (canonicalJson(plan(workflow.steps)) !== canonicalJson(task.plan)) throw new TaskError("contract_conflict", "The stored task requires its original step manifest.");
      if (recovery) {
        const step = steps.find(step => step.status !== "completed");
        if (step?.kind !== "model" || step.status !== "unresolved" || step.id !== recovery.stepId) {
          throw new TaskError("task_changed", "The selected model step is no longer awaiting recovery.");
        }
        if (!step.model.recovery) throw new TaskError("invalid_request", "This model step did not opt in to recovery.");
        if (step.model.checkpoint !== recovery.checkpoint) throw new TaskError("task_changed", "Model recovery requires the current inspected checkpoint.");
      }
      const outcome = saved && savedOutcome(saved);
      if (saved && outcome) {
        const { status, reason } = outcome;
        if (task.status === status && task.reason === reason) return { settled: saved };
        const updatedAt = recordTime(this.now, task.updatedAt);
        this.changed(this.database.prepare(`UPDATE small_hour_tasks SET status = ?, reason = ?, token = NULL,
          worker_id = NULL, lease_until = NULL, updated_at = ? WHERE scope = ? AND id = ?`)
          .run(status, reason, updatedAt, task.scope, task.id));
        return { settled: { ...saved, status, reason, claim: null, leaseUntil: null, updatedAt } };
      }
      const started = new Map<string, string | undefined>();
      let unresolvedModel = false;
      for (const step of steps) {
        if (step.status === "not_started") break;
        started.set(step.id, step.model?.attemptId);
        if (step.kind === "model" && step.status === "unresolved") unresolvedModel = true;
      }
      const leaseUntil = now + this.leaseMs; integer(leaseUntil);
      const token = randomUUID(), updatedAt = recordTime(this.now, task.updatedAt);
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET status = 'running', token = ?, worker_id = ?, lease_until = ?, attempts = attempts + 1, reason = NULL, updated_at = ? WHERE scope = ? AND id = ?`)
        .run(token, this.workerId, leaseUntil, updatedAt, task.scope, task.id));
      return { task: { ...task, status: "running" as const, token, workerId: this.workerId, leaseUntil,
        attempts: task.attempts + 1, reason: null, updatedAt }, unresolvedModel, started };
    });
  }

  private fenced(task: StoredTask) {
    const row = this.database.prepare(`SELECT format_version, status, token, worker_id, lease_until, cancellation_reason, created_at, updated_at
      FROM small_hour_tasks WHERE scope = ? AND id = ?`).get(task.scope, task.id) as Record<string, unknown> | undefined;
    if (!row) throw new TaskError("invalid_task", "The task record is unavailable.");
    let current;
    try { current = claimState(row); }
    catch (cause) { throw new TaskError("invalid_task", "The saved task failed validation.", { cause }); }
    if (current.status !== "running" || current.token !== task.token) throw new TaskError("claim_lost", "This worker no longer owns the task.");
    this.checkLease(current.leaseUntil);
    return current;
  }
  private checkLease(leaseUntil: number | null): void {
    if (leaseUntil === null || leaseUntil <= this.time()) throw new TaskError("claim_lost", "This worker no longer owns the task.");
  }
  private renew(task: StoredTask): void {
    const remaining = (task.leaseUntil ?? 0) - this.time();
    if (remaining >= this.minRemainingLeaseMs && remaining <= this.leaseMs) return;
    task.leaseUntil = this.transaction(() => {
      const now = this.time(), expires = now + this.leaseMs; integer(expires);
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET lease_until = ?, updated_at = max(coalesce(updated_at, 0), ?)
        WHERE ${activeClaim}`)
        .run(expires, now, task.scope, task.id, task.token, now));
      return expires;
    });
  }
  private pauseAdmission(task: StoredTask, request: OperationRequest, checkpoint: string): TaskState {
    this.transaction(() => {
      const current = this.fenced(task), model = this.models.inspect(request);
      if (!model || model.checkpoint !== checkpoint || !isAdmissionPause(model)) {
        throw new TaskError("task_changed", "The refused admission changed before the task could pause.");
      }
      this.changed(this.database.prepare(`UPDATE small_hour_tasks SET status = ?, reason = ?, admission_pauses = admission_pauses + 1,
        token = NULL, worker_id = NULL, lease_until = NULL, updated_at = ? WHERE scope = ? AND id = ? AND token = ?`)
        .run(current.cancellationReason ? "cancelled" : "paused", current.cancellationReason ?? "model_admission_denied",
          recordTime(this.now, current.updatedAt), task.scope, task.id, task.token));
    });
    return this.inspect(task)!;
  }
  private finish(task: StoredTask, status: Exclude<TaskStatus, "queued" | "running">, reason: string | null,
    dueAt = task.dueAt, receipts?: ReadonlyMap<string, CompletedStep>): TaskState {
    const saved = this.transaction(() => {
      const now = this.time();
      const row = this.database.prepare(`UPDATE small_hour_tasks SET
        status = CASE WHEN cancellation_reason IS NOT NULL AND ? <> 'uncertain' THEN 'cancelled' ELSE ? END,
        reason = CASE WHEN ? = 'uncertain' THEN ? ELSE coalesce(cancellation_reason, ?) END,
        due_at = ?, token = NULL, worker_id = NULL, lease_until = NULL, updated_at = max(coalesce(updated_at, 0), ?)
        WHERE ${activeClaim}
        RETURNING status, reason, cancellation_reason AS cancellationReason, updated_at AS updatedAt`)
        .get(status, status, status, reason, reason, dueAt, now, task.scope, task.id, task.token, now) as
          Pick<StoredTask, "status" | "reason" | "cancellationReason" | "updatedAt"> | undefined;
      if (!row) throw new TaskError("claim_lost", "This worker no longer owns the task.");
      return row;
    });
    if (!receipts) return this.inspect(task)!;
    const completed = () => this.readProgress({ ...task, ...saved, dueAt, token: null, workerId: null, leaseUntil: null }, receipts);
    // Multiple models can receive late attempt evidence. Read them from the same SQLite snapshot.
    return task.plan.length - receipts.size > 1 ? this.withReadSnapshot(completed) : completed();
  }
  private definition(task: Pick<OperationRequest, "kind" | "version">): TaskWorkflow<Database> {
    const workflow = this.workflows.find(value => value.kind === task.kind && value.version === task.version);
    if (!workflow) throw new TaskError("invalid_request", "This runner has no matching workflow version.");
    return workflow;
  }
  private time(): number { const now = this.now(); integer(now); return now; }
  private changed(result: { changes: number | bigint }): void {
    if (Number(result.changes) !== 1) throw new TaskError("claim_lost", "The task transition did not commit one row.");
  }
  private required(key: Key): StoredTask {
    const task = this.read(key);
    if (!task) throw new TaskError("invalid_task", "The task record is unavailable.");
    return task;
  }
  private read(key: Key): StoredTask | undefined {
    nonempty(key.scope); nonempty(key.id);
    const row = this.database.prepare("SELECT * FROM small_hour_tasks WHERE scope = ? AND id = ?").get(key.scope, key.id);
    return row === undefined ? undefined : this.decode(row);
  }
  private decode(value: unknown): StoredTask {
    const row = value as Record<string, unknown>;
    try {
      const claim = claimState(row);
      for (const field of ["input_json", "plan_json", "schedule_json"]) nonempty(row[field]);
      const request = identity({ scope: row.scope as string, id: row.id as string, kind: row.kind as string, version: row.version as string, input: JSON.parse(row.input_json as string) });
      const timing = schedule(JSON.parse(row.schedule_json as string));
      const steps = plan(JSON.parse(row.plan_json as string));
      if (canonicalJson(steps) !== row.plan_json || canonicalJson(timing) !== row.schedule_json || canonicalJson(request.input) !== row.input_json
        || row.concurrency_scope !== timing.concurrencyScope) throw new TypeError("Inconsistent task contract");
      integer(row.attempts); integer(row.due_at); integer(row.admission_pauses);
      if (row.admission_pauses > row.attempts || row.attempts - row.admission_pauses > timing.maxAttempts
        || (row.admission_pauses > 0 && !steps.some(step => step.kind === "model" && step.recovery?.admissionDenials === "pause"))) {
        throw new TypeError("Invalid attempts");
      }
      const { status } = claim;
      if (status === "queued" ? row.attempts !== 0 : status !== "cancelled" && row.attempts === 0) throw new TypeError("Status and attempts disagree");
      const revocations = JSON.parse(row.claim_revocations_json as string) as TaskClaimRevocation[];
      if (!Array.isArray(revocations) || revocations.length > row.attempts || canonicalJson(revocations) !== row.claim_revocations_json) throw new TypeError("Invalid claim history");
      const tokens = new Set<string>();
      for (const revoked of revocations) {
        nonempty(revoked.claim.token); nonempty(revoked.reason); integer(revoked.revokedAt);
        if (revoked.claim.workerId !== null) nonempty(revoked.claim.workerId);
        if (revoked.evidence == null || tokens.has(revoked.claim.token) || revoked.claim.token === row.token) throw new TypeError("Invalid revoked claim");
        tokens.add(revoked.claim.token);
      }
      if (["deferred", "paused", "cancelled", "rejected", "failed", "uncertain"].includes(status)) nonempty(row.reason);
      else if (row.reason !== null) throw new TypeError("Unexpected reason");
      const resolution = row.resolution_json === null ? null : JSON.parse(row.resolution_json as string) as TaskResolution;
      if (row.resolution_json !== null && (!resolution || !["failed", "cancelled"].includes(resolution.status) || resolution.status !== status
        || resolution.reason !== row.reason || resolution.evidence == null || canonicalJson(resolution) !== row.resolution_json)) throw new TypeError("Invalid resolution");
      return { ...request, ...timing, ...claim, dueAt: row.due_at, plan: steps, attempts: row.attempts,
        admissionPauses: row.admission_pauses, reason: row.reason as string | null,
        claimRevocations: revocations, resolution, scheduleJson: row.schedule_json as string };
    } catch (cause) { throw new TaskError("invalid_task", "The saved task failed validation.", { cause }); }
  }
  private savepoint<T>(work: () => T): T {
    this.database.exec("SAVEPOINT small_hour_task_enqueue");
    try { const value = work(); this.database.exec("RELEASE SAVEPOINT small_hour_task_enqueue"); return value; }
    catch (cause) {
      try { this.database.exec("ROLLBACK TO SAVEPOINT small_hour_task_enqueue"); this.database.exec("RELEASE SAVEPOINT small_hour_task_enqueue"); }
      catch (rollback) { throw new TaskError("rollback_failed", "Task staging rollback could not be confirmed.", { cause: new AggregateError([cause, rollback]) }); }
      throw cause;
    }
  }
  private transaction<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try { const value = work(); this.database.exec("COMMIT"); return value; }
    catch (cause) {
      try { this.database.exec("ROLLBACK"); }
      catch (rollback) { throw new TaskError("rollback_failed", "The task transaction failed and rollback could not be confirmed.", { cause: new AggregateError([cause, rollback]) }); }
      throw cause;
    }
  }
}
