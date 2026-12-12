import { parseObject } from "./fixtures/tool-input.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { EmptyMemorySource, RuntimeError, SmallHourRuntime, StaticPersonaSource, ToolRegistry,
  type ModelCallContext, type ModelCallRecord, type ModelProvider } from "../src/index.js";
import { SqliteModelCallStore, SqliteModelStepStore, type ModelSpendPolicy } from "../src/durable/sqlite.js";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.js";
import { callbackGate, deadlineClock } from "./deadline-clock.js";

const input = { agentId: "app-a", input: "Process the selected work.", allowedTools: [] };
const scope = "app-a:period-1";
const usage = { model: "fixture", freshInputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 };
const response = { content: [{ type: "text" as const, text: "Processed." }], stopReason: "end_turn" as const, usage };
function policy(limit = 10, amount = 10, selectedScope = scope): ModelSpendPolicy {
  return { quote: () => ({ scope: selectedScope, limit, amount, pricing: { perToken: 1 } }),
    charge: (tokens, pricing) => (tokens.freshInputTokens + tokens.outputTokens) * (pricing as { perToken: number }).perToken };
}
function runtime(spend: SqliteModelCallStore, provider: ModelProvider, options: Partial<ConstructorParameters<typeof SmallHourRuntime>[0]> = {}) {
  return new SmallHourRuntime({ persona: new StaticPersonaSource("Process supplied work."), memory: new EmptyMemorySource(),
    provider, modelCalls: spend.hooks(policy()), ...options });
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "small-hour-spend-"));
  const path = join(directory, "app.sqlite");
  const connections = new Set<DatabaseSync>();
  const open = () => {
    const db = new DatabaseSync(path); db.exec("PRAGMA busy_timeout = 5000"); connections.add(db);
    const spend = new SqliteModelCallStore(db), steps = new SqliteModelStepStore(db);
    spend.initialize(); steps.initialize();
    return { db, spend, steps, close: () => { db.close(); connections.delete(db); } };
  };
  const app = open();
  app.db.exec("CREATE TABLE provider_calls (id INTEGER PRIMARY KEY)");
  t.after(() => { for (const db of connections) db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { ...app, path, open };
}
function onlyCall(db: DatabaseSync): string {
  return String(db.prepare("SELECT call_id FROM model_calls WHERE status <> 'denied'").get()?.call_id);
}

test("concurrent jobs share one ceiling and every provider call sees its committed reservation", async t => {
  const app = fixture(t), other = app.open();
  let calls = 0, release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider: ModelProvider = { name: "fixture", async complete() {
    calls++;
    assert.equal(other.spend.inspectBudget(scope).reservedAmount, 10);
    entered(); if (calls === 1) await gate; return response;
  } };
  const first = runtime(app.spend, provider).turn(input);
  await started;
  try { await assert.rejects(runtime(other.spend, provider).turn(input), { code: "model_call_denied" }); }
  finally { release(); }
  const result = await first;
  assert.equal(calls, 1);
  assert.ok(result.modelCalls[0]);
  assert.equal(app.spend.inspect(result.modelCalls[0].callId)?.status, "accepted");
  assert.equal(other.spend.inspectBudget(scope).totalAmount, 3);
});

test("an unknown transport outcome consumes the retry budget instead of buying another call", async t => {
  const { spend } = fixture(t); let calls = 0;
  await assert.rejects(runtime(spend, { name: "fixture", isRetryable: () => true,
    async complete() { calls++; throw new Error("connection lost after submission"); } },
  { retry: { attempts: 3, delayMs: () => 0 } }).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 1);
  assert.equal(spend.inspectBudget(scope).unknownAmount, 10);
});

test("timeout after submission survives reopen and needs explicit evidence before releasing money", async t => {
  const clock = deadlineClock(t), callback = callbackGate();
  const app = fixture(t); let calls = 0;
  const pending = assert.rejects(runtime(app.spend, { name: "fixture", async complete() {
    calls++; await callback.wait(); throw new Error("connection closed after timeout");
  } }, { timeoutMs: 30 }).turn(input), (error: unknown) => {
    assert.ok(error instanceof RuntimeError);
    assert.equal(error.code, "turn_aborted");
    assert.deepEqual(error.report?.modelCalls.map(call => call.status), ["unknown"]);
    return true;
  });
  await callback.entered;
  assert.equal(calls, 1);
  assert.equal(app.spend.inspectBudget(scope).reservedAmount, 10);
  clock.tick(30);
  await pending;
  await callback.release();
  const callId = onlyCall(app.db); app.close(); const recovered = app.open();
  const provider: ModelProvider = { name: "fixture", async complete() { calls++; return response; } };
  await assert.rejects(runtime(recovered.spend, provider).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 1); assert.equal(recovered.spend.inspect(callId)?.status, "reserved");
  assert.throws(() => recovered.spend.reconcile(callId, { status: "rejected", evidence: "" }));
  assert.equal(recovered.spend.inspectBudget(scope).totalAmount, 10);
  const resolution = { status: "rejected" as const, evidence: "provider-review:no-charge-17" };
  recovered.spend.reconcile(callId, resolution); recovered.spend.reconcile(callId, resolution);
  assert.equal(recovered.spend.inspectBudget(scope).totalAmount, 0);
  const result = await runtime(recovered.spend, provider).turn(input);
  assert.equal(calls, 2);
  assert.equal(recovered.spend.inspect(callId)?.status, "rejected");
  assert.ok(result.modelCalls[0]);
  assert.equal(recovered.spend.inspect(result.modelCalls[0].callId)?.status, "accepted");
  assert.equal(recovered.spend.inspectBudget(scope).acceptedAmount, 3);
  assert.equal(recovered.spend.inspectBudget(scope).totalAmount, 3);
});

test("failed reservation writes and an enclosing transaction cannot let a paid call escape", async t => {
  const { db, spend } = fixture(t); let calls = 0;
  const model = runtime(spend, { name: "fixture", async complete() { calls++; return response; } });
  db.exec(`CREATE TRIGGER reject_reservation BEFORE INSERT ON model_calls
    BEGIN SELECT RAISE(ABORT, 'reservation unavailable'); END`);
  await assert.rejects(model.turn(input), { code: "model_call_admission_failed" });
  db.exec("DROP TRIGGER reject_reservation; BEGIN");
  db.prepare("INSERT INTO provider_calls DEFAULT VALUES").run();
  await assert.rejects(model.turn(input), { code: "model_call_admission_failed" });
  db.exec("COMMIT");
  assert.equal(db.prepare("SELECT count(*) n FROM provider_calls").get()?.n, 1);
  assert.equal(calls, 0); assert.equal(spend.inspectBudget(scope).totalAmount, 0);
});

test("a silently ignored reservation never authorizes a provider call", async t => {
  const { db, spend } = fixture(t); let calls = 0;
  db.exec(`CREATE TRIGGER ignore_reservation BEFORE INSERT ON model_calls BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } }).turn(input),
    { code: "model_call_admission_failed" });
  assert.equal(calls, 0);
});

test("a silently ignored settlement cannot report success or continue executing tools", async t => {
  const { db, spend } = fixture(t); let calls = 0, effects = 0;
  db.exec(`CREATE TRIGGER ignore_settlement BEFORE UPDATE ON model_calls BEGIN SELECT RAISE(IGNORE); END`);
  await assert.rejects(runtime(spend, { name: "fixture", async complete() {
    calls++; return { ...response, content: [{ type: "tool_use", id: "write-1", name: "save", input: {} }], stopReason: "tool_use" };
  } }, { tools: new ToolRegistry([{ name: "save", description: "Save", inputSchema: {}, parse: parseObject, execute() { effects++; } }]) })
    .turn({ ...input, allowedTools: ["save"] }), { code: "model_call_accounting_failed" });
  assert.equal(calls, 1); assert.equal(effects, 0);
  assert.throws(() => spend.reconcile(onlyCall(db), { status: "rejected", evidence: "provider:no-charge" }));
  assert.equal(spend.inspectBudget(scope).reservedAmount, 10);
});

test("a reservation that cannot commit starts no provider call", async t => {
  const { db, spend } = fixture(t); let calls = 0;
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE reservation_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE reservation_child (parent INTEGER REFERENCES reservation_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER defer_reservation_failure AFTER INSERT ON model_calls
      BEGIN INSERT INTO reservation_child VALUES (1); END`);
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } }).turn(input),
    { code: "model_call_admission_failed" });
  assert.equal(calls, 0); assert.equal(spend.inspectBudget(scope).totalAmount, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM reservation_child").get()?.n, 0);
});

test("an accounting write failure stops the tool loop and preserves usage for later reconciliation", async t => {
  const { db, spend, steps } = fixture(t); let calls = 0, effects = 0;
  let fail = true;
  db.function("accounting_fault", () => { const rejected = fail; fail = false; return rejected ? 1 : 0; });
  db.exec(`CREATE TRIGGER reject_accounting BEFORE UPDATE ON model_calls
    BEGIN SELECT CASE WHEN accounting_fault() = 1 THEN RAISE(ABORT, 'accounting unavailable') END; END`);
  const model = runtime(spend, { name: "fixture", async complete() {
    calls++; return { ...response, content: [{ type: "tool_use", id: "write-1", name: "save", input: {} }], stopReason: "tool_use" };
  } }, { tools: new ToolRegistry([{ name: "save", description: "Save", inputSchema: {}, parse: parseObject, execute() { effects++; } }]) });
  const request = { scope: "workflow-a", id: "step-1", kind: "process", version: "1", input: {} };
  await assert.rejects(steps.run(request, model, { ...input, allowedTools: ["save"] }), { code: "model_call_accounting_failed" });
  assert.equal(calls, 1); assert.equal(effects, 0);
  const report = steps.inspect(request)?.report;
  assert.ok(report?.modelCalls[0]);
  assert.deepEqual(report.modelCalls[0].usage, usage);
  assert.equal(report.modelCalls[0].accounting, "unrecorded");
  assert.equal(spend.inspectBudget(scope).reservedAmount, 10);
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } }).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 1);
  spend.reconcile(report.modelCalls[0].callId, { status: "accepted", amount: 3, evidence: "saved-step-1:provider-usage" });
  assert.equal(spend.inspectBudget(scope).totalAmount, 3);
});

test("completed model-step replay neither dispatches nor charges again and the next step shares the remaining budget", async t => {
  const app = fixture(t); let calls = 0;
  const provider: ModelProvider = { name: "fixture", async complete() { calls++; return response; } };
  const request = { scope: "workflow-a", id: "step-1", kind: "process", version: "1", input: {} };
  const first = await app.steps.run(request, runtime(app.spend, provider), input);
  app.close(); const recovered = app.open();
  const replay = await recovered.steps.run(request, runtime(recovered.spend, provider), input);
  assert.deepEqual(replay.result, first.result); assert.equal(calls, 1);
  assert.equal(recovered.spend.inspectBudget(scope).acceptedAmount, 3);
  await assert.rejects(recovered.steps.run({ ...request, id: "step-2" }, runtime(recovered.spend, provider), input), { code: "model_call_denied" });
  assert.equal(calls, 1);
});

test("scopes remain isolated and changing a limit does not erase recorded or uncertain spending", async t => {
  const { spend } = fixture(t); let calls = 0;
  const provider: ModelProvider = { name: "fixture", async complete() { calls++; return { content: response.content, stopReason: response.stopReason }; } };
  await runtime(spend, provider).turn(input);
  await runtime(spend, provider, { modelCalls: spend.hooks(policy(10, 10, "app-b:period-1")) }).turn(input);
  await assert.rejects(runtime(spend, provider, { modelCalls: spend.hooks(policy(5, 1)) }).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 2);
  assert.equal(spend.inspectBudget(scope).totalAmount, 10);
  assert.equal(spend.inspectBudget("app-b:period-1").totalAmount, 10);
});

test("policy committed before reservation is read under the same spending transaction", async t => {
  const app = fixture(t), other = app.open(); let calls = 0, changed = false;
  app.db.exec("CREATE TABLE spending_policy (ceiling INTEGER NOT NULL); INSERT INTO spending_policy VALUES (10)");
  const spend = new SqliteModelCallStore({ prepare: sql => app.db.prepare(sql), exec(sql) {
    if (sql === "BEGIN IMMEDIATE" && !changed) {
      other.db.prepare("UPDATE spending_policy SET ceiling = 0").run(); changed = true;
    }
    app.db.exec(sql);
  } });
  const current = policy();
  current.quote = () => ({ scope, limit: Number(app.db.prepare("SELECT ceiling FROM spending_policy").get()?.ceiling), amount: 10, pricing: { perToken: 1 } });
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } },
    { modelCalls: spend.hooks(current) }).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 0);
});

test("provider HTTP failures pass through durable admission without a hidden second request", async t => {
  for (const status of [429, 500]) await t.test(String(status), async t => {
    const app = fixture(t), observer = app.open(); let requests = 0;
    const provider = new OpenAICompatibleProvider({ model: "fixture", baseURL: "http://fixture.invalid/v1", fetch: async () => {
      requests++;
      assert.equal(observer.spend.inspectBudget(scope).reservedAmount, 10);
      if (requests === 1) return new Response("{}", { status });
      return new Response(JSON.stringify({ model: "fixture", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Processed." } }],
        usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    } });
    const pending = runtime(app.spend, provider, { retry: { attempts: 3, delayMs: () => 0 } }).turn(input);
    if (status === 429) { await pending; assert.equal(requests, 2); assert.equal(app.spend.inspectBudget(scope).acceptedAmount, 3); }
    else { await assert.rejects(pending, { code: "model_call_denied" }); assert.equal(requests, 1); assert.equal(app.spend.inspectBudget(scope).unknownAmount, 10); }
  });
});

test("output rejection and provider refusal do not refund a measured call", async t => {
  const { spend } = fixture(t);
  const rejected = await runtime(spend, { name: "fixture", async complete() { return response; } },
    { outputPolicy: { apply: () => ({ accepted: false, output: "", issues: ["invalid_fact"] }) } }).turn(input);
  assert.equal(rejected.status, "rejected");
  assert.ok(rejected.modelCalls[0]);
  assert.equal(spend.inspect(rejected.modelCalls[0].callId)?.status, "accepted");
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { return { ...response, stopReason: "refusal" }; } },
    { modelCalls: spend.hooks(policy(20)) }).turn(input), { code: "provider_refused" });
  assert.equal(spend.inspectBudget(scope).acceptedAmount, 6);
});

test("a late provider completion cannot silently release an aborted call's reservation", async t => {
  const { spend, db } = fixture(t); const controller = new AbortController();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = runtime(spend, { name: "fixture", async complete() { entered(); await gate; return response; } })
    .turn({ ...input, signal: controller.signal });
  await started; controller.abort(); await assert.rejects(pending, { code: "turn_aborted" });
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(spend.inspect(onlyCall(db))?.status, "reserved");
  assert.equal(spend.inspectBudget(scope).totalAmount, 10);
});

test("the persisted price quote owns settlement and duplicate accounting cannot charge twice", async t => {
  const app = fixture(t), { spend, db } = app;
  const pricing = { perToken: 1 }, p = policy(); let priced = 0;
  p.quote = () => ({ scope, limit: 10, amount: 10, pricing });
  p.charge = (tokens, saved) => { priced++; return tokens.outputTokens * (saved as typeof pricing).perToken; };
  const hooks = spend.hooks(p);
  const context: ModelCallContext = { ...input, callId: "call-fixed", turnId: "turn-a", provider: "fixture", attempt: 1, hop: 1,
    maxTokens: 10, signal: new AbortController().signal };
  assert.equal(await hooks.admit!(context), true); pricing.perToken = 90;
  assert.throws(() => hooks.admit!(context), { code: "call_exists" });
  const record: ModelCallRecord = { callId: context.callId, provider: "fixture", attempt: 1, hop: 1, status: "responded", usage,
    stop: { reason: "context_limit", nativeReason: "model_context_window_exceeded" }, accounting: "unrecorded" };
  await hooks.record!(record, context);
  assert.doesNotMatch(String(db.prepare("SELECT identity FROM model_calls").get()?.identity), /Process the selected work/);
  app.close();
  const recovered = app.open(), recoveredHooks = recovered.spend.hooks(p);
  assert.deepEqual(recovered.spend.inspect(context.callId)?.record?.stop, record.stop);
  await recoveredHooks.record!(record, context);
  assert.equal(priced, 1); assert.equal(recovered.spend.inspectBudget(scope).acceptedAmount, 1);
  for (const changed of [
    { ...record, usage: { ...usage, outputTokens: 0 } },
    { ...record, stop: { reason: "end_turn" as const, nativeReason: "model_context_window_exceeded" } },
    { ...record, stop: { reason: "context_limit" as const, nativeReason: "different_native_reason" } },
  ]) assert.throws(() => recoveredHooks.record!(changed, context), { code: "settlement_conflict" });
  assert.equal(priced, 1); assert.equal(recovered.spend.inspectBudget(scope).acceptedAmount, 1);
  assert.deepEqual(recovered.spend.inspect(context.callId)?.record?.stop, record.stop);
});

test("older spending records without stop evidence survive reopen without a new charge or invented reason", async t => {
  const app = fixture(t); let calls = 0;
  const result = await runtime(app.spend, { name: "fixture", async complete() { calls++; return response; } }).turn(input);
  assert.ok(result.modelCalls[0]);
  const callId = result.modelCalls[0].callId;
  const saved = JSON.parse(String(app.db.prepare("SELECT provider_result FROM model_calls WHERE call_id = ?").get(callId)?.provider_result));
  assert.deepEqual(saved.stop, { reason: "end_turn" });
  delete saved.stop;
  const legacy = JSON.stringify(saved);
  app.db.prepare("UPDATE model_calls SET provider_result = ? WHERE call_id = ?").run(legacy, callId);
  app.close();
  const recovered = app.open();
  assert.equal(recovered.spend.inspect(callId)?.record?.stop, undefined);
  assert.equal(recovered.spend.inspect(callId)?.status, "accepted");
  assert.equal(recovered.spend.inspectBudget(scope).acceptedAmount, 3);
  assert.equal(recovered.db.prepare("SELECT provider_result FROM model_calls WHERE call_id = ?").get(callId)?.provider_result, legacy);
  assert.equal(calls, 1);
});

test("invalid stop evidence cannot settle or disguise a corrupt spending record", async t => {
  const app = fixture(t); let priced = 0;
  const p = policy(); p.charge = () => { priced++; return 3; };
  const hooks = app.spend.hooks(p);
  const context: ModelCallContext = { ...input, callId: "call-fixed", turnId: "turn-a", provider: "fixture", attempt: 1, hop: 1,
    maxTokens: 10, signal: new AbortController().signal };
  const record: ModelCallRecord = { callId: context.callId, provider: "fixture", attempt: 1, hop: 1, status: "responded", usage,
    stop: { reason: "end_turn" }, accounting: "unrecorded" };
  const invalid = [
    { stop: { reason: "invented" } },
    { stop: { reason: "end_turn", nativeReason: 7 } },
    { stop: { reason: "end_turn", nativeReason: " " } },
    { stop: { reason: "end_turn", output: "private response" } },
    { status: "unknown", usage: undefined, stop: { reason: "end_turn" } },
  ];
  assert.equal(await hooks.admit!(context), true);
  for (const update of invalid) {
    assert.throws(() => hooks.record!({ ...record, ...update } as ModelCallRecord, context), TypeError);
    assert.equal(app.spend.inspect(context.callId)?.status, "reserved");
    assert.equal(app.spend.inspect(context.callId)?.record, null);
    assert.equal(app.spend.inspectBudget(scope).reservedAmount, 10);
  }
  assert.equal(priced, 0);
  await hooks.record!(record, context);
  for (const update of invalid) {
    app.db.prepare("UPDATE model_calls SET provider_result = ? WHERE call_id = ?")
      .run(JSON.stringify({ ...record, ...update }), context.callId);
    assert.throws(() => app.spend.inspect(context.callId), { code: "invalid_record" });
    assert.throws(() => hooks.record!(record, context), { code: "invalid_record" });
  }
  assert.equal(priced, 1);
});

test("invalid quotes stop dispatch and invalid prices or usage preserve the reservation", async t => {
  const { spend } = fixture(t); let calls = 0;
  for (const amount of [-1, NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } },
      { modelCalls: spend.hooks(policy(10, amount)) }).turn(input), { code: "model_call_admission_failed" });
  }
  assert.equal(calls, 0);
  const p = policy(); p.charge = () => NaN;
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return response; } },
    { modelCalls: spend.hooks(p) }).turn(input), { code: "model_call_accounting_failed" });
  assert.equal(calls, 1); assert.equal(spend.inspectBudget(scope).reservedAmount, 10);
  const other = policy(10, 10, "invalid-usage"); other.charge = () => 0;
  await assert.rejects(runtime(spend, { name: "fixture", async complete() { calls++; return { ...response, usage: { ...usage, outputTokens: -1 } }; } },
    { modelCalls: spend.hooks(other) }).turn(input), { code: "model_call_accounting_failed" });
  assert.equal(spend.inspectBudget("invalid-usage").totalAmount, 10);
});

test("corrupt persisted amounts fail closed before the next provider attempt", async t => {
  const { spend, db } = fixture(t); let calls = 0;
  const provider: ModelProvider = { name: "fixture", async complete() { calls++; return response; } };
  const result = await runtime(spend, provider).turn(input);
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare("UPDATE model_calls SET charged_amount = -3").run();
  const call = result.modelCalls[0];
  assert.ok(call);
  assert.throws(() => spend.inspect(call.callId), { code: "invalid_record" });
  await assert.rejects(runtime(spend, provider).turn(input), { code: "model_call_admission_failed" });
  assert.equal(calls, 1);
});
