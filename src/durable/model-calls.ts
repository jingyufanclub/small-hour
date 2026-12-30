import { types } from "node:util";
import { dispatchNotStarted, readModelCallAdmission, readModelCallStop } from "../model-call-record.js";
import type { ModelCallCheck, ModelCallCompletion, ModelCallContext, ModelCallRecord, TokenUsage } from "../types.js";
import { captureContent, readTraceContext, type TraceContent } from "../tracing.js";
import { canonicalJson } from "./json.js";
import type { SqliteDatabase } from "./sqlite.js";
import { readTimestamps, recordTime, type DurableClockOptions, type RecordTimestamps } from "./lifecycle.js";

export interface ModelSpendScope {
  scope: string;
  limit: number;
}

export type ModelSpendQuote = {
  amount: number;
  pricing: unknown;
  denied?: never;
} & (ModelSpendScope & { scopes?: never } | { scopes: readonly ModelSpendScope[]; scope?: never; limit?: never });

export interface ModelSpendDenial {
  denied: true;
  scopes: readonly string[];
  reason: string;
  evidence: string;
  amount?: never;
  pricing?: never;
  scope?: never;
  limit?: never;
}

export type ModelSpendDecision = ModelSpendQuote | ModelSpendDenial;

export interface ModelSpendPolicy {
  quote(context: ModelCallContext, request?: unknown): ModelSpendDecision;
  charge(usage: Readonly<TokenUsage>, pricing: unknown): number;
}

export type ModelSpendResolution = { evidence: string } & (
  { status: "accepted"; amount: number } | { status: "rejected" }
);

type ProviderResult = Omit<ModelCallRecord, "accounting">;

type CallIdentity = Pick<ModelCallContext, "agentId" | "turnId" | "callId" | "provider" | "model" | "attempt" | "hop" | "maxTokens" | "thinking" | "trace">;
export interface ModelCallEvidence {
  attributes: ModelCallAttributes;
  request: TraceContent;
  response: TraceContent | null;
  failure: { code: string } | null;
  durationMs: number | null;
  finishedAt: number | null;
  checks: Record<string, ModelCallCheck>;
}
export type ModelCallAttributes = Record<string, string | number | boolean | null>;
export interface ModelCallStoreOptions extends DurableClockOptions {
  content?: { maxBytes: number };
  recordSources?(callId: string): undefined;
  attributes?(identity: Readonly<CallIdentity>): ModelCallAttributes;
  limitAttributes?(exceeded: Readonly<ModelSpendScope & { totalAmount: number; amount: number }>): ModelCallAttributes;
}
type QuotedCall = RecordTimestamps & {
  context: CallIdentity;
  quote: ModelSpendQuote;
  denial?: never;
  record: ProviderResult | null;
  resolution: ModelSpendResolution | null;
} & (
  { status: "reserved" | "unknown"; chargedAmount: null }
  | { status: "accepted"; chargedAmount: number }
  | { status: "rejected" | "denied"; chargedAmount: 0 }
);

type Accounting = QuotedCall | (RecordTimestamps & {
  context: CallIdentity;
  quote: null;
  denial: ModelSpendDenial;
  status: "denied";
  chargedAmount: 0;
  record: null;
  resolution: null;
});

export type StoredModelCall = Accounting & ModelCallEvidence;

export interface ModelSpendBudget {
  acceptedAmount: number;
  reservedAmount: number;
  unknownAmount: number;
  totalAmount: number;
}

export class ModelSpendError extends Error {
  constructor(readonly code: "invalid_request" | "invalid_record" | "call_exists" | "call_missing" | "settlement_conflict",
    message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ModelSpendError";
  }
}

function amount(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new TypeError("Spending amounts must be nonnegative safe integers.");
}

function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Spending identifiers must be nonempty strings.");
}

function synchronous<T>(value: T): T {
  if (value && (typeof value === "object" || typeof value === "function") && "then" in value && typeof value.then === "function") {
    if (types.isPromise(value)) void value.catch(() => {});
    throw new TypeError("Spending policy callbacks must be synchronous.");
  }
  return value;
}

function identity(context: ModelCallContext): CallIdentity {
  const { agentId, turnId, callId, provider, model, attempt, hop, maxTokens, thinking, trace } = context;
  for (const value of [agentId, turnId, callId, provider]) text(value);
  if (model !== undefined) text(model);
  for (const value of [attempt, hop, maxTokens]) amount(value);
  if (attempt === 0 || maxTokens === 0) throw new TypeError("A model call needs positive attempt and token limits.");
  if (thinking !== undefined) {
    amount(thinking.budgetTokens);
    if (thinking.enabled !== true) throw new TypeError("Unsupported thinking configuration.");
  }
  return { agentId, turnId, callId, provider, attempt, hop, maxTokens,
    ...(model === undefined ? {} : { model }),
    ...(trace === undefined ? {} : { trace: readTraceContext(trace) }),
    ...(thinking === undefined ? {} : { thinking: { enabled: true, budgetTokens: thinking.budgetTokens } }) };
}

function quote(value: ModelSpendQuote): ModelSpendQuote {
  amount(value.amount);
  let selected: Pick<ModelSpendQuote, "scopes" | "scope" | "limit">;
  if ("scopes" in value) {
    if ("scope" in value || "limit" in value || !Array.isArray(value.scopes) || !value.scopes.length) {
      throw new TypeError("A spending quote needs either one scope or a nonempty scope list.");
    }
    const seen = new Set<string>();
    selected = { scopes: value.scopes.map(({ scope, limit }) => {
      text(scope); amount(limit);
      if (seen.has(scope)) throw new TypeError("A spending quote cannot repeat a scope.");
      seen.add(scope); return { scope, limit };
    }) };
  } else {
    text(value.scope); amount(value.limit); selected = { scope: value.scope, limit: value.limit };
  }
  return JSON.parse(canonicalJson({ ...selected, amount: value.amount, pricing: value.pricing })) as ModelSpendQuote;
}

function scopes(value: ModelSpendQuote): readonly ModelSpendScope[] {
  if (value.scopes !== undefined) return value.scopes;
  return [{ scope: value.scope, limit: value.limit }];
}

function requestedScopes(selected: readonly string[]): string {
  return `WITH requested(position, scope) AS (VALUES ${selected.map((_, i) => `(${i}, ?)`).join(",")})`;
}

function decision(value: ModelSpendDecision): ModelSpendDecision {
  if (!("denied" in value)) return quote(value);
  if (value.denied !== true || ["amount", "pricing", "scope", "limit"].some(key => key in value)) {
    throw new TypeError("An explicit spending denial cannot include a quote.");
  }
  text(value.reason); text(value.evidence);
  if (!Array.isArray(value.scopes) || !value.scopes.length) throw new TypeError("A spending denial needs a nonempty scope list.");
  const seen = new Set<string>();
  const selected = value.scopes.map(scope => {
    text(scope);
    if (seen.has(scope)) throw new TypeError("A spending denial cannot repeat a scope.");
    seen.add(scope); return scope;
  });
  return JSON.parse(canonicalJson({ denied: true, scopes: selected, reason: value.reason, evidence: value.evidence })) as ModelSpendDenial;
}

function record(value: Readonly<ProviderResult>, context: CallIdentity): ProviderResult {
  if (readModelCallAdmission(value)) throw new TypeError("An admission refusal cannot settle a reserved call.");
  if (value.callId !== context.callId || value.provider !== context.provider || value.attempt !== context.attempt || value.hop !== context.hop
    || !["not_started", "responded", "rejected", "unknown"].includes(value.status)) throw new TypeError("Model accounting must match its reserved call.");
  if (value.requestId !== undefined) text(value.requestId);
  if (value.responseId !== undefined) {
    text(value.responseId);
    if (value.status !== "responded") throw new TypeError("A response ID requires a provider response.");
  }
  if (canonicalJson(value.trace ?? null) !== canonicalJson(context.trace ?? null)) throw new TypeError("Model accounting changed the call trace.");
  let usage: TokenUsage | undefined;
  if (value.usage !== undefined) {
    if (value.status !== "responded") throw new TypeError("Only a provider response can supply token usage.");
    const { model, freshInputTokens, cacheWriteTokens, cacheReadTokens, outputTokens } = value.usage;
    text(model);
    for (const tokens of [freshInputTokens, cacheWriteTokens, cacheReadTokens, outputTokens]) amount(tokens);
    usage = { model, freshInputTokens, cacheWriteTokens, cacheReadTokens, outputTokens };
  }
  const stop = readModelCallStop(value);
  const base = { callId: value.callId, provider: value.provider, attempt: value.attempt, hop: value.hop,
    ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
    ...(value.responseId === undefined ? {} : { responseId: value.responseId }), ...(usage ? { usage } : {}),
    ...(value.trace === undefined ? {} : { trace: readTraceContext(value.trace) }) };
  return value.status === "responded" ? { ...base, status: value.status, ...(stop ? { stop } : {}) } : { ...base, status: value.status };
}

function resolution(value: ModelSpendResolution): ModelSpendResolution {
  text(value.evidence);
  if (value.status === "accepted") { amount(value.amount); return { status: "accepted", amount: value.amount, evidence: value.evidence }; }
  if (value.status === "rejected") return { status: "rejected", evidence: value.evidence };
  throw new TypeError("Reconciliation needs a confirmed charge or confirmed rejection.");
}

function changed(result: { changes: number | bigint }, expected = 1): void {
  if (Number(result.changes) !== expected) throw new ModelSpendError("invalid_record", "The spending write affected an unexpected number of rows.");
}

const validAmounts = `typeof(reserved_amount) = 'integer' AND reserved_amount BETWEEN 0 AND 9007199254740991
  AND ((status IN ('reserved', 'unknown') AND charged_amount IS NULL)
    OR (status = 'accepted' AND typeof(charged_amount) = 'integer' AND charged_amount BETWEEN 0 AND 9007199254740991)
    OR (status IN ('rejected', 'denied') AND charged_amount = 0))`;

const notRecorded: TraceContent = { status: "unavailable", reason: "not_recorded" };

function content(value: unknown): TraceContent {
  const item = value as TraceContent | null;
  if (!item || typeof item !== "object") throw new TypeError("Invalid captured content.");
  if (item.status === "captured") {
    const captured = captureContent(() => item.value, { maxBytes: Number.MAX_SAFE_INTEGER });
    if (captured.status !== "captured" || captured.bytes !== item.bytes) throw new TypeError("Invalid captured content size.");
    return captured;
  }
  if (item.status === "omitted") {
    if (item.reason === "disabled") return { status: item.status, reason: item.reason };
    if (item.reason === "size_limit") {
      amount(item.bytes); amount(item.maxBytes);
      if (item.maxBytes > 0 && item.bytes > item.maxBytes) return { status: item.status, reason: item.reason, bytes: item.bytes, maxBytes: item.maxBytes };
    }
  }
  if (item.status === "unavailable" && (item.reason === "serialization_failed" || item.reason === "not_recorded")) return { status: item.status, reason: item.reason };
  throw new TypeError("Invalid content capture outcome.");
}

function check(value: ModelCallCheck): ModelCallCheck {
  text(value.name);
  if (!["accepted", "rejected", "unavailable"].includes(value.verdict) || !Array.isArray(value.issues)) throw new TypeError("Invalid model check.");
  if (value.issues.some(issue => typeof issue !== "string")) throw new TypeError("Model check issues must be strings.");
  return { name: value.name, verdict: value.verdict, issues: [...value.issues] };
}

function attributes(value: ModelCallAttributes): ModelCallAttributes {
  const selected = JSON.parse(canonicalJson(value));
  if (!selected || typeof selected !== "object" || Array.isArray(selected)
    || Object.values(selected).some(item => item !== null && !["string", "number", "boolean"].includes(typeof item))) {
    throw new TypeError("Call attributes must be a JSON object of scalar values.");
  }
  return selected;
}

function evidence(row: Record<string, unknown>): ModelCallEvidence {
  const request = content(JSON.parse(String(row.model_input)));
  const response = row.model_output == null ? null : content(JSON.parse(String(row.model_output)));
  const failure = row.failure_code == null ? null : { code: String(row.failure_code) };
  if (failure) text(row.failure_code);
  const durationMs = row.duration_ms ?? null, finishedAt = row.finished_at ?? null;
  if (durationMs !== null && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)) throw new TypeError("Invalid call duration.");
  if (finishedAt !== null) amount(finishedAt);
  if ((durationMs === null) !== (finishedAt === null) || (response !== null && failure !== null)) throw new TypeError("Inconsistent call completion.");
  return { request, response, failure, durationMs, finishedAt: finishedAt as number | null, checks: readChecks(row),
    attributes: attributes(JSON.parse(String(row.application))) };
}

function readChecks(row: Record<string, unknown>): Record<string, ModelCallCheck> {
  try {
    const checks = JSON.parse(String(row.validation));
    if (!checks || typeof checks !== "object" || Array.isArray(checks)) throw new TypeError("Invalid call checks.");
    for (const [name, value] of Object.entries(checks)) {
      const checked = check(value as ModelCallCheck);
      if (name !== checked.name) throw new TypeError("Model check identity changed.");
    }
    return checks;
  } catch (cause) {
    throw new ModelSpendError("invalid_record", "The stored model checks failed validation.", { cause });
  }
}

const budgetKeys = `(SELECT json_group_array(CASE WHEN typeof(budget_key) = 'text' THEN budget_key END)
    FROM (SELECT budget_key FROM model_call_budgets WHERE call_id = model_calls.call_id ORDER BY budget_key))`;
const accountingFields = `call_id, identity, budget_decision, reserved_amount, status, charged_amount, provider_result,
  reconciliation, format_version, created_at, updated_at, ${budgetKeys} AS budget_keys`;

type Settlement = {
  callId: string; identity: string; decision: string; keys: string; reserved: number;
  status: "accepted" | "unknown"; charged: number | null; result: string;
};

function readAccounting(row: Record<string, unknown>): Accounting {
  try {
    text(row.call_id);
    if (row.format_version !== 4) throw new TypeError("Unsupported spending record.");
    const context = identity(JSON.parse(String(row.identity))), offered = decision(JSON.parse(String(row.budget_decision)));
    if (context.callId !== row.call_id) throw new TypeError("Spending identity changed.");
    if (offered.denied) {
      if (row.status !== "denied" || row.reserved_amount !== 0 || row.charged_amount !== 0
        || row.provider_result !== null || row.reconciliation !== null) throw new TypeError("Inconsistent spending denial.");
      return { context, quote: null, denial: offered, status: "denied", chargedAmount: 0, record: null, resolution: null, ...readTimestamps(row) };
    }
    if (offered.amount !== row.reserved_amount) throw new TypeError("Spending identity changed.");
    const savedRecord = row.provider_result === null ? null : record(JSON.parse(String(row.provider_result)), context);
    const resolved = row.reconciliation === null ? null : resolution(JSON.parse(String(row.reconciliation)));
    const status = row.status, chargedAmount = row.charged_amount;
    if (chargedAmount !== null) amount(chargedAmount);
    const expectedStatus = resolved?.status ?? (savedRecord
      ? savedRecord.status === "responded" && savedRecord.usage ? "accepted" : savedRecord.status === "rejected" ? "rejected" : "unknown"
      : status === "denied" ? "denied" : "reserved");
    if (status !== expectedStatus || ((status === "reserved" || status === "unknown") ? chargedAmount !== null : chargedAmount === null)
      || ((status === "rejected" || status === "denied") && chargedAmount !== 0)
      || (resolved?.status === "accepted" && chargedAmount !== resolved.amount)) throw new TypeError("Inconsistent spending outcome.");
    return { context, quote: offered, status: expectedStatus, chargedAmount, record: savedRecord, resolution: resolved,
      ...readTimestamps(row) } as Accounting;
  } catch (cause) {
    throw new ModelSpendError("invalid_record", "The stored spending record failed validation.", { cause });
  }
}

function contribution(state: "accepted" | "reserved" | "unknown", row: "c" | "NEW" | "OLD"): string {
  const value = state === "accepted" ? "charged_amount" : "reserved_amount";
  return `CASE WHEN ${row}.status = '${state}' THEN ${row}.${value} ELSE 0 END`;
}

function initializeBalances(db: SqliteDatabase, rebuild: boolean): void {
  const installed = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
    WHERE (type = 'table' AND name = 'model_budget_balances')
       OR (type = 'trigger' AND name IN ('model_budget_add','model_budget_settle'))`).get() as { n: number };
  if (installed.n !== 0 && installed.n !== 3) {
    throw new ModelSpendError("invalid_record", "Incomplete spending balance schema.");
  }
  if (!rebuild && installed.n === 3) return;

  const invalid = db.prepare(`WITH decisions AS (
    SELECT call_id, COALESCE(json_extract(budget_decision, '$.scopes'),
      json_array(json_extract(budget_decision, '$.scope'))) AS keys
    FROM model_calls
  )
  SELECT 1 FROM model_calls WHERE format_version <> 4 OR (${validAmounts}) IS NOT TRUE
  UNION ALL SELECT 1 FROM decisions d
    WHERE json_array_length(d.keys) = 0
       OR json_array_length(d.keys) <> (SELECT count(*) FROM model_call_budgets WHERE call_id = d.call_id)
       OR json_array_length(d.keys) <> (
         SELECT count(DISTINCT b.budget_key) FROM json_each(d.keys) k
         JOIN model_call_budgets b ON b.call_id = d.call_id
           AND b.budget_key = CASE k.type WHEN 'object' THEN json_extract(k.value, '$.scope') ELSE k.value END)
  UNION ALL SELECT 1 FROM model_call_budgets b WHERE NOT EXISTS (SELECT 1 FROM model_calls WHERE call_id = b.call_id)
  LIMIT 1`).get();
  if (invalid) throw new ModelSpendError("invalid_record", "Cannot rebuild balances from inconsistent spending records.");

  if (installed.n === 0) db.exec(`
    CREATE TABLE model_budget_balances (
      budget_key TEXT PRIMARY KEY,
      accepted INTEGER NOT NULL CHECK (accepted >= 0),
      reserved INTEGER NOT NULL CHECK (reserved >= 0),
      unknown INTEGER NOT NULL CHECK (unknown >= 0)
    ) STRICT, WITHOUT ROWID;

    CREATE TRIGGER model_budget_add AFTER INSERT ON model_call_budgets BEGIN
      INSERT INTO model_budget_balances
        SELECT NEW.budget_key, ${contribution("accepted", "c")}, ${contribution("reserved", "c")}, ${contribution("unknown", "c")}
        FROM model_calls c WHERE c.call_id = NEW.call_id
          AND (c.status <> 'denied' OR NOT EXISTS (
            SELECT 1 FROM model_call_budgets WHERE budget_key = NEW.budget_key AND call_id <> NEW.call_id))
        ON CONFLICT(budget_key) DO UPDATE SET accepted = accepted + excluded.accepted,
          reserved = reserved + excluded.reserved, unknown = unknown + excluded.unknown;
      SELECT RAISE(ABORT, 'Missing budget reservation') WHERE changes() <> 1
        AND (SELECT status FROM model_calls WHERE call_id = NEW.call_id) <> 'denied';
    END;

    CREATE TRIGGER model_budget_settle AFTER UPDATE OF status, charged_amount, reserved_amount ON model_calls BEGIN
      UPDATE model_budget_balances SET
        accepted = accepted - ${contribution("accepted", "OLD")} + ${contribution("accepted", "NEW")},
        reserved = reserved - ${contribution("reserved", "OLD")} + ${contribution("reserved", "NEW")},
        unknown = unknown - ${contribution("unknown", "OLD")} + ${contribution("unknown", "NEW")}
      WHERE budget_key IN (SELECT budget_key FROM model_call_budgets WHERE call_id = NEW.call_id);
      SELECT RAISE(ABORT, 'Missing budget settlement') WHERE changes() <>
        (SELECT count(*) FROM model_call_budgets WHERE call_id = NEW.call_id);
    END;`);

  db.exec(`DELETE FROM model_budget_balances;
    INSERT INTO model_budget_balances
      SELECT b.budget_key, sum(${contribution("accepted", "c")}), sum(${contribution("reserved", "c")}), sum(${contribution("unknown", "c")})
      FROM model_call_budgets b JOIN model_calls c ON c.call_id = b.call_id GROUP BY b.budget_key;`);
}

export class SqliteModelCallStore {
  private readonly now: () => number;
  private readonly capture?: { maxBytes: number };
  private readonly recordSources?: ModelCallStoreOptions["recordSources"];
  private readonly describe?: ModelCallStoreOptions["attributes"];
  private readonly limitAttributes?: ModelCallStoreOptions["limitAttributes"];
  constructor(private readonly database: SqliteDatabase, options: ModelCallStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    if (options.recordSources !== undefined && (typeof options.recordSources !== "function" || types.isAsyncFunction(options.recordSources)))
      throw new TypeError("Recording call sources must be synchronous.");
    this.recordSources = options.recordSources;
    this.describe = options.attributes;
    this.limitAttributes = options.limitAttributes;
    if (options.content) {
      amount(options.content.maxBytes);
      if (!options.content.maxBytes) throw new TypeError("Content capture requires a positive byte limit.");
      this.capture = { ...options.content };
    }
  }

  initialize(options: { rebuildBalances?: boolean } = {}): void {
    const db = this.database;
    db.exec("SAVEPOINT small_hour_spending_schema");
    try {
      if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('small_hour_model_spend', 'small_hour_model_spend_scopes')").get()) {
        throw new ModelSpendError("invalid_record", "The model-call store requires a fresh schema; old spending records cannot become a new allowance.");
      }
      const oldSchema = db.prepare("SELECT 1 FROM pragma_table_info('model_calls') WHERE name = 'request_json'").get();
      if (oldSchema) {
        throw new ModelSpendError("invalid_record", "The model-call store requires the current schema; existing accounting must be migrated explicitly.");
      }
      db.exec(`CREATE TABLE IF NOT EXISTS model_calls (
        call_id TEXT PRIMARY KEY NOT NULL,
        identity TEXT NOT NULL,
        application TEXT NOT NULL DEFAULT '{}',
        model_input TEXT NOT NULL,
        model_output TEXT,
        failure_code TEXT,
        validation TEXT NOT NULL DEFAULT '{}',
        budget_decision TEXT NOT NULL,
        reserved_amount INTEGER NOT NULL,
        status TEXT NOT NULL,
        charged_amount INTEGER,
        provider_result TEXT,
        reconciliation TEXT,
        format_version INTEGER NOT NULL CHECK (format_version = 4),
        duration_ms REAL CHECK (duration_ms IS NULL OR duration_ms >= 0),
        finished_at INTEGER CHECK (finished_at IS NULL OR (typeof(finished_at) = 'integer' AND finished_at BETWEEN 0 AND 9007199254740991)),
        created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
          CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
        updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
          CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 9007199254740991),
        CHECK (${validAmounts})
      );
      CREATE TABLE IF NOT EXISTS model_call_budgets (
        call_id TEXT NOT NULL REFERENCES model_calls(call_id) ON DELETE RESTRICT,
        budget_key TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
          CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
        updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))
          CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 9007199254740991),
        PRIMARY KEY (call_id, budget_key)
      );
      CREATE INDEX IF NOT EXISTS model_call_budgets_lookup ON model_call_budgets (budget_key, call_id);
      CREATE INDEX IF NOT EXISTS model_calls_turn ON model_calls (json_extract(identity, '$.agentId'), json_extract(identity, '$.turnId'));
      CREATE INDEX IF NOT EXISTS model_calls_trace ON model_calls (json_extract(identity, '$.trace.traceId'));`);
      initializeBalances(db, options.rebuildBalances === true);
      db.exec("RELEASE SAVEPOINT small_hour_spending_schema");
    } catch (cause) {
      try { db.exec("ROLLBACK TO SAVEPOINT small_hour_spending_schema"); db.exec("RELEASE SAVEPOINT small_hour_spending_schema"); }
      catch (rollback) { throw new AggregateError([cause, rollback], "Spending schema setup could not be rolled back.", { cause }); }
      throw cause;
    }
  }

  hooks(policy: ModelSpendPolicy) {
    if (typeof policy.quote !== "function" || typeof policy.charge !== "function"
      || types.isAsyncFunction(policy.quote) || types.isAsyncFunction(policy.charge)) {
      throw new ModelSpendError("invalid_request", "Spending requires synchronous quote and charge functions.");
    }
    // A single handoff, never a collection of outstanding calls. Interleaved checks use the stored record.
    let settled: Settlement | undefined;
    return {
      admit: (context: ModelCallContext, request?: unknown) => {
        settled = undefined;
        const call = identity(context);
        const captured = request === undefined ? notRecorded : captureContent(() => request, this.capture);
        return this.transaction(() => {
          const offered = decision(synchronous(policy.quote(context, request)));
          let details = this.describe ? attributes(synchronous(this.describe(structuredClone(call)))) : {};
          const time = recordTime(this.now);
          let selected: readonly string[];
          let admitted = !offered.denied;
          if (offered.denied) {
            selected = offered.scopes;
          } else {
            const allowances = scopes(offered);
            selected = allowances.map(value => value.scope);
            const budgets = this.readBudgets(selected);
            for (const [i, { scope, limit }] of allowances.entries()) {
              const { totalAmount } = budgets[i]!;
              if (offered.amount <= limit - totalAmount) continue;
              admitted = false;
              if (this.limitAttributes) {
                const extra = this.limitAttributes({ scope, limit, totalAmount, amount: offered.amount });
                details = { ...details, ...attributes(synchronous(extra)) };
              }
              break;
            }
          }
          const inserted = this.database.prepare(`INSERT INTO model_calls
            (call_id, identity, budget_decision, reserved_amount, status, charged_amount, format_version, created_at, updated_at, model_input, application)
            VALUES (?, ?, ?, ?, ?, ?, 4, ?, ?, ?, ?) ON CONFLICT(call_id) DO NOTHING`)
            .run(call.callId, canonicalJson(call), canonicalJson(offered), offered.denied ? 0 : offered.amount,
              admitted ? "reserved" : "denied", admitted ? null : 0, time, time, canonicalJson(captured), canonicalJson(details));
          if (Number(inserted.changes) === 0) {
            this.require(call.callId);
            throw new ModelSpendError("call_exists", "This call already has a spending decision.");
          }
          changed(inserted);
          changed(this.database.prepare(`INSERT INTO model_call_budgets (call_id, budget_key, created_at, updated_at)
            ${requestedScopes(selected)}
            SELECT ?, scope, ?, ? FROM requested`)
            .run(...selected, call.callId, time, time), selected.length);
          if (this.recordSources) synchronous(this.recordSources(call.callId));
          return admitted;
        });
      },
      record: (value: Readonly<ModelCallRecord>, context: ModelCallContext, completion?: ModelCallCompletion<unknown>) => {
        const hasResponse = completion !== undefined && Object.hasOwn(completion, "response");
        const capturedResponse = hasResponse ? captureContent(() => completion.response, this.capture) : null;
        settled = this.transaction((): Settlement | undefined => {
          const call = identity(context);
          const reservation = this.database.prepare(`SELECT ${accountingFields} FROM model_calls WHERE call_id = ? AND status = 'reserved'`)
            .get(call.callId) as Record<string, unknown> | undefined;
          const replay = reservation ? undefined : this.require(call.callId);
          const saved = replay ?? this.verify(reservation!);
          if (canonicalJson(call) !== canonicalJson(saved.context)) throw new ModelSpendError("settlement_conflict", "Accounting changed the reserved call identity.");
          const checked = record(value, call), json = canonicalJson(checked);
          const response = hasResponse ? capturedResponse : checked.status === "responded" ? notRecorded : null;
          const failure = completion?.errorCode ? { code: completion.errorCode } : null;
          const durationMs = completion?.durationMs ?? null;
          if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs < 0)) throw new TypeError("Invalid call duration.");
          if (failure) text(failure.code);
          if ((hasResponse && checked.status !== "responded") || (failure && checked.status === "responded")) throw new TypeError("Completion contradicts the call outcome.");
          if (replay?.record && canonicalJson(replay.record) === json && canonicalJson(replay.response) === canonicalJson(response)
            && canonicalJson(replay.failure) === canonicalJson(failure) && replay.durationMs === durationMs) return;
          if (!reservation || saved.status !== "reserved") throw new ModelSpendError("settlement_conflict", "This call already has a different spending outcome.");
          const unused = checked.status === "not_started" && checked.requestId === undefined && failure?.code === dispatchNotStarted;
          let status: StoredModelCall["status"] = "unknown", charged: number | null = null;
          if (checked.status === "responded" && checked.usage) {
            charged = synchronous(policy.charge(checked.usage, saved.quote.pricing)); amount(charged); status = "accepted";
          } else if (checked.status === "rejected" || unused) { status = "rejected"; charged = 0; }
          const time = recordTime(this.now, saved.updatedAt);
          changed(this.database.prepare(`UPDATE model_calls SET status = ?, charged_amount = ?, provider_result = ?, updated_at = ?,
            model_output = ?, failure_code = ?, duration_ms = ?, finished_at = ?${unused ? ", reconciliation = ?" : ""} WHERE call_id = ?`)
            .run(status, charged, json, time, response === null ? null : canonicalJson(response), failure?.code ?? null, durationMs,
              completion === undefined ? null : time, ...(unused ? [canonicalJson({ status: "rejected", evidence: dispatchNotStarted })] : []), call.callId));
          if (checked.status !== "responded" || status === "rejected") return;
          return { callId: call.callId, identity: String(reservation.identity), decision: String(reservation.budget_decision),
            keys: String(reservation.budget_keys), reserved: saved.quote.amount, status, charged, result: json };
        });
      },
      check: (callId: string, result: ModelCallCheck, accounting?: ModelCallRecord["accounting"]) => {
        const receipt = settled?.callId === callId ? settled : undefined;
        settled = undefined;
        if (accounting !== "unrecorded") this.writeCheck(callId, result, receipt);
      },
    };
  }

  recordCheck(callId: string, result: ModelCallCheck): void {
    this.writeCheck(callId, result);
  }

  private writeCheck(callId: string, result: ModelCallCheck, receipt?: Settlement): void {
    const checked = check(result);
    text(callId);
    this.transaction(() => {
      if (receipt) {
        const written = this.database.prepare(`UPDATE model_calls SET validation = ?, updated_at = max(updated_at, ?)
          WHERE call_id = ? AND validation = '{}' AND identity = ? AND provider_result = ? AND format_version = 4
            AND status = ? AND charged_amount IS ? AND reconciliation IS NULL
            AND budget_decision = ? AND reserved_amount = ? AND ${budgetKeys} = ?`)
          .run(canonicalJson({ [checked.name]: checked }), recordTime(this.now), callId, receipt.identity, receipt.result,
            receipt.status, receipt.charged, receipt.decision, receipt.reserved, receipt.keys);
        if (Number(written.changes) === 1) return;
      }
      const row = this.database.prepare(`SELECT ${accountingFields}, validation FROM model_calls WHERE call_id = ?`)
        .get(callId) as Record<string, unknown> | undefined;
      if (!row) throw new ModelSpendError("call_missing", "This model call has no spending reservation.");
      const saved = this.verify(row);
      if (saved.record?.status !== "responded") throw new ModelSpendError("settlement_conflict", "Validation requires a recorded provider response.");
      if (receipt && (row.provider_result !== receipt.result || row.identity !== receipt.identity
        || row.budget_decision !== receipt.decision || (row.validation === "{}" && saved.resolution === null))) {
        throw new ModelSpendError("invalid_record", "The settled response changed or the model check was not saved.");
      }
      const checks = readChecks(row);
      if (Object.hasOwn(checks, checked.name)) {
        if (canonicalJson(checks[checked.name]) === canonicalJson(checked)) return;
        throw new ModelSpendError("settlement_conflict", "A model check already has a different outcome.");
      }
      changed(this.database.prepare("UPDATE model_calls SET validation = ?, updated_at = ? WHERE call_id = ?")
        .run(canonicalJson({ ...checks, [checked.name]: checked }), recordTime(this.now, saved.updatedAt), callId));
    });
  }

  inspect(callId: string): StoredModelCall | undefined {
    text(callId);
    const row = this.database.prepare(`SELECT ${accountingFields}, application, model_input, model_output, failure_code, validation,
      duration_ms, finished_at FROM model_calls WHERE call_id = ?`).get(callId) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const saved = this.verify(row);
    try { return { ...saved, ...evidence(row) }; }
    catch (cause) { throw new ModelSpendError("invalid_record", "The stored call evidence failed validation.", { cause }); }
  }

  private verify(row: Record<string, unknown>): Accounting {
    const saved = readAccounting(row), callId = saved.context.callId;
    const selected = saved.quote === null ? saved.denial.scopes : scopes(saved.quote).map(value => value.scope);
    const indexed: unknown[] = JSON.parse(String(row.budget_keys));
    const keys = new Set(indexed);
    // U+FFFD can come from binding a lone surrogate or decoding damaged text. Count distinct stored matches in SQLite.
    const matches = indexed.some(key => typeof key === "string" && key.includes("\uFFFD"))
      ? (this.database.prepare(`SELECT COUNT(*) AS matched FROM model_call_budgets
          WHERE call_id = ? AND budget_key IN (${selected.map(() => "?").join(",")})`)
        .get(callId, ...selected) as { matched: number }).matched === selected.length
      : selected.every(scope => keys.has(scope));
    if (indexed.length !== selected.length || !matches) {
      throw new ModelSpendError("invalid_record", "The spending scope index does not match its decision.");
    }
    return saved;
  }

  inspectBudget(scope: string): ModelSpendBudget {
    text(scope);
    return this.readBudgets([scope])[0]!;
  }

  private readBudgets(selected: readonly string[]): ModelSpendBudget[] {
    const result = this.database.prepare(`${requestedScopes(selected)}
    SELECT json_group_object(requested.position, json_object(
      'accepted', coalesce(b.accepted, 0), 'reserved', coalesce(b.reserved, 0), 'unknown', coalesce(b.unknown, 0),
      'invalid', CASE WHEN b.budget_key IS NULL THEN EXISTS (
        SELECT 1 FROM model_call_budgets WHERE budget_key = requested.scope) ELSE 0 END
    )) AS totals FROM requested LEFT JOIN model_budget_balances b ON b.budget_key = requested.scope`).get(...selected) as { totals: string };
    try {
      const totals = JSON.parse(result.totals) as Record<string, Record<string, unknown>>;
      return selected.map((_, index) => {
        const row = totals[index];
        if (!row || row.invalid !== 0) throw new TypeError("Unsupported spending totals.");
        amount(row.accepted); amount(row.reserved); amount(row.unknown);
        const totalAmount = row.accepted + row.reserved + row.unknown; amount(totalAmount);
        return { acceptedAmount: row.accepted, reservedAmount: row.reserved, unknownAmount: row.unknown, totalAmount };
      });
    } catch (cause) {
      throw new ModelSpendError("invalid_record", "The stored budget failed validation.", { cause });
    }
  }

  reconcile(callId: string, outcome: ModelSpendResolution): StoredModelCall {
    const checked = resolution(outcome), json = canonicalJson(checked);
    return this.transaction(() => {
      const saved = this.require(callId);
      if (saved.resolution && canonicalJson(saved.resolution) === json) return saved;
      if (saved.status !== "reserved" && saved.status !== "unknown") throw new ModelSpendError("settlement_conflict", "Only unresolved spending can be reconciled.");
      changed(this.database.prepare("UPDATE model_calls SET status = ?, charged_amount = ?, reconciliation = ?, updated_at = ? WHERE call_id = ?")
        .run(checked.status, checked.status === "accepted" ? checked.amount : 0, json, recordTime(this.now, saved.updatedAt), callId));
      return this.require(callId);
    });
  }

  private require(callId: string): StoredModelCall {
    const saved = this.inspect(callId);
    if (!saved) throw new ModelSpendError("call_missing", "This model call has no spending reservation.");
    return saved;
  }

  private transaction<T>(operation: () => T): T {
    const db = this.database;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(); db.exec("COMMIT"); return result;
    } catch (cause) {
      try { db.exec("ROLLBACK"); }
      catch (rollbackError) { throw new AggregateError([cause, rollbackError], "Spending failed and rollback could not be confirmed.", { cause }); }
      throw cause;
    }
  }
}
