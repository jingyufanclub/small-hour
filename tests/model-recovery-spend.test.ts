import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { EmptyMemorySource, SmallHourRuntime, StaticPersonaSource, type ModelProvider } from "../src/index.js";
import { SqliteModelCallStore, SqliteModelStepStore } from "../src/durable/sqlite.js";

const request = { scope: "app", id: "compose", kind: "compose", version: "1", input: { id: "item-7" } };
const input = { agentId: "app", input: "Describe item-7.", allowedTools: [] };
const recovery = { sideEffectFree: true as const, maxAttempts: 3, maxModelCalls: 3 };
const usage = { model: "fixture", freshInputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 };
const response = { content: [{ type: "text" as const, text: "Item-7 is saved." }], stopReason: "end_turn" as const, usage };
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "small-hour-recovery-spend-")), connections = new Set<DatabaseSync>();
  const open = () => {
    const db = new DatabaseSync(join(directory, "app.sqlite")); connections.add(db);
    const spend = new SqliteModelCallStore(db), steps = new SqliteModelStepStore(db);
    spend.initialize(); steps.initialize();
    return { db, spend, steps, close() { db.close(); connections.delete(db); } };
  };
  t.after(() => { for (const db of connections) db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { open };
}
function runtime(spend: SqliteModelCallStore, provider: ModelProvider, limit = 20) {
  return new SmallHourRuntime({ provider, persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    maxModelCalls: 1, retry: { attempts: 1 }, modelCalls: spend.hooks({ quote: () => ({ scope: "budget", limit, amount: 10, pricing: { revision: 1 } }),
      charge: tokens => tokens.freshInputTokens + tokens.outputTokens }) });
}
function decision(steps: SqliteModelStepStore) {
  return { action: "retry" as const, checkpoint: steps.inspect(request)!.checkpoint,
    reason: "Authorize another pure model attempt within the remaining budget", evidence: { policy: "pure-model-v1" } };
}

const single = { ...recovery, progress: "single-call" as const };

test("a single call checkpoints its ID before spending and reuses the final result", async () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db), steps = new SqliteModelStepStore(db);
  spend.initialize(); steps.initialize();
  const progress: string[] = [];
  db.function("observe_step", status => progress.push(String(status)));
  db.exec(`CREATE TEMP TRIGGER watch_step AFTER UPDATE ON small_hour_model_steps
    BEGIN SELECT observe_step(NEW.status); END`);
  let calls = 0;
  const model = new SmallHourRuntime({
    persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    maxModelCalls: 1, retry: { attempts: 1 },
    modelCalls: spend.hooks({
      quote(context) {
        assert.equal(steps.inspect(request)?.report.modelCalls[0]?.callId, context.callId);
        return { scope: "budget", limit: 10, amount: 10, pricing: {} };
      },
      charge: () => 3,
    }),
    provider: { name: "fixture", async complete() {
      calls++;
      const pending = steps.inspect(request)!.report.modelCalls[0]!;
      assert.equal(pending.status, "unknown");
      assert.equal(spend.inspect(pending.callId)?.status, "reserved");
      return response;
    } },
  });
  const completed = await steps.run(request, model, input, { recovery: single });
  const replay = await steps.run(request, model, input, { recovery: single });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, completed.result);
  assert.equal(calls, 1);
  assert.equal(spend.inspectBudget("budget").acceptedAmount, 3);
  assert.equal(spend.inspect(completed.result.modelCalls[0]!.callId)?.checks.output?.verdict, "accepted");
  assert.deepEqual(progress, ["started", "completed"]);
});

test("replacement during admission releases the stale reservation without dispatch", async t => {
  const f = fixture(t), app = f.open(), other = f.open();
  const hooks = app.spend.hooks({ quote: () => ({ scope: "budget", limit: 20, amount: 10, pricing: {} }), charge: () => 3 });
  let calls = 0;
  const model = new SmallHourRuntime({
    persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    maxModelCalls: 1, retry: { attempts: 1 },
    provider: { name: "fixture", async complete() { calls++; return response; } },
    modelCalls: { ...hooks, async admit(context) {
      const allowed = hooks.admit(context);
      const replacement = runtime(other.spend, { name: "fixture", async complete() { return response; } });
      await other.steps.recover(request, replacement, input, decision(other.steps));
      return allowed;
    } },
  });
  await assert.rejects(app.steps.run(request, model, input, { recovery: single }), { code: "step_changed" });
  assert.equal(calls, 0);
  const state = app.steps.inspect(request)!;
  assert.equal(state.status, "completed");
  const old = state.attempts[0]?.report.modelCalls[0];
  assert.ok(old);
  assert.equal(app.spend.inspect(old.callId)?.status, "rejected");
  assert.equal(app.spend.inspectBudget("budget").totalAmount, 3);
});

test("each spending callback sees the committed progress of its own provider attempt", async t => {
  const f = fixture(t), app = f.open(), observer = f.open();
  const snapshots: (string | undefined)[][] = [];
  function observe() {
    const call = observer.steps.inspect(request)?.report.modelCalls[0];
    assert.ok(call);
    snapshots.push([call.callId, call.status, call.accounting, observer.spend.inspect(call.callId)?.status]);
  }
  const model = new SmallHourRuntime({
    persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    modelCalls: app.spend.hooks({
      quote() { observe(); return { scope: "budget", limit: 10, amount: 10, pricing: {} }; },
      charge() { observe(); return 3; },
    }),
    provider: { name: "fixture", async complete() { observe(); return response; } },
    usage: { record: observe },
  });
  const completed = await app.steps.run(request, model, input, { recovery });
  const id = completed.result.modelCalls[0]?.callId;
  assert.deepEqual(snapshots, [
    [id, "not_started", "unrecorded", undefined],
    [id, "unknown", "unrecorded", "reserved"],
    [id, "responded", "unrecorded", "reserved"],
    [id, "responded", "recorded", "accepted"],
  ]);
});

test("a corrupt progress record blocks dispatch without stranding the admitted call", async t => {
  const f = fixture(t), app = f.open(), writer = f.open();
  const hooks = app.spend.hooks({ quote: () => ({ scope: "budget", limit: 10, amount: 10, pricing: {} }), charge: () => 3 });
  let calls = 0;
  const model = new SmallHourRuntime({
    maxModelCalls: 1,
    persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    provider: { name: "fixture", async complete() { calls++; return response; } },
    modelCalls: { ...hooks, admit(context) {
      const allowed = hooks.admit(context);
      writer.db.exec("UPDATE small_hour_model_steps SET report_json = '{}'");
      return allowed;
    } },
  });
  await assert.rejects(app.steps.run(request, model, input, { recovery: single }));
  assert.equal(calls, 0);
  assert.throws(() => app.steps.inspect(request), { code: "invalid_checkpoint" });
  assert.equal(app.spend.inspectBudget("budget").totalAmount, 0);
});

test("a failed pre-dispatch release leaves a visible accounting failure and a reconcilable hold", async t => {
  const app = fixture(t).open();
  app.db.exec("CREATE TRIGGER block_release BEFORE UPDATE ON model_calls BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END");
  let calls = 0;
  const model = runtime(app.spend, { name: "fixture", async complete() { calls++; return response; } });
  await assert.rejects(app.steps.run(request, model, input, { recovery, assertActive() {
    if (app.spend.inspectBudget("budget").reservedAmount) throw new Error("access revoked");
  } }), { code: "model_call_accounting_failed" });
  const call = app.steps.inspect(request)!.report.modelCalls[0]!;
  assert.equal(calls, 0);
  assert.equal(call.status, "not_started");
  assert.equal(call.accounting, "unrecorded");
  assert.equal(app.spend.inspect(call.callId)?.status, "reserved");
  app.db.exec("DROP TRIGGER block_release");
  app.spend.reconcile(call.callId, { status: "rejected", evidence: "verified dispatch never started" });
  assert.equal(app.spend.inspectBudget("budget").totalAmount, 0);
});

test("a changed turn after settlement cannot receive the original result or a stale failure", async t => {
  const f = fixture(t), app = f.open(), writer = f.open();
  const model = new SmallHourRuntime({
    persona: new StaticPersonaSource("Describe supplied facts."), memory: new EmptyMemorySource(),
    provider: { name: "fixture", async complete() { return response; } },
    modelCalls: app.spend.hooks({ quote: () => ({ scope: "budget", limit: 10, amount: 10, pricing: {} }), charge: () => 3 }),
    usage: { record() {
      writer.db.exec("UPDATE small_hour_model_steps SET turn_json = json_set(turn_json, '$.turn.input', 'Different item.')");
    } },
  });
  await assert.rejects(app.steps.run(request, model, input, { recovery }), { code: "step_changed" });
  const saved = writer.steps.inspect(request)!;
  assert.equal(saved.status, "started");
  const call = saved.report.modelCalls[0]!;
  assert.equal(call.accounting, "recorded");
  assert.equal(writer.spend.inspect(call.callId)?.status, "accepted");
  assert.equal(writer.spend.inspectBudget("budget").totalAmount, 3);
});

for (const failure of ["transport", "missing-usage", "settlement-write"] as const) {
  test(`recovery after ${failure} retains the old charge and spends only remaining allowance`, async t => {
    const f = fixture(t), app = f.open(); let calls = 0;
    if (failure === "settlement-write") app.db.exec(`CREATE TRIGGER reject_settlement BEFORE UPDATE ON model_calls
      BEGIN SELECT RAISE(ABORT, 'settlement unavailable'); END`);
    const provider: ModelProvider = { name: "fixture", async complete() {
      calls++;
      if (failure === "transport") throw new Error("response lost");
      return failure === "missing-usage" ? { content: response.content, stopReason: "max_tokens" } : response;
    } };
    await assert.rejects(app.steps.run(request, runtime(app.spend, provider), input, { recovery }),
      { code: failure === "transport" ? "provider_failed" : failure === "missing-usage" ? "incomplete_stop" : "model_call_accounting_failed" });
    const first = app.steps.inspect(request);
    const oldCall = first?.report.modelCalls[0];
    assert.ok(first && oldCall);
    const oldSpend = app.spend.inspect(oldCall.callId);
    assert.equal(oldSpend?.status, failure === "settlement-write" ? "reserved" : "unknown");
    assert.equal(app.spend.inspectBudget("budget").totalAmount, 10);
    if (failure === "settlement-write") {
      assert.equal(oldCall.status, "responded"); assert.deepEqual(oldCall.usage, usage);
      assert.equal(oldCall.accounting, "unrecorded"); app.db.exec("DROP TRIGGER reject_settlement");
    }
    app.close(); const reopened = f.open();
    const model = runtime(reopened.spend, { name: "fixture", async complete() {
      calls++; assert.equal(reopened.spend.inspectBudget("budget").totalAmount, 20); return response;
    } });
    const accepted = await reopened.steps.recover(request, model, input, decision(reopened.steps));
    assert.equal(accepted.result.accepted, true);
    assert.deepEqual(reopened.spend.inspect(oldCall.callId), oldSpend);
    assert.deepEqual(reopened.steps.inspect(request)?.attempts[0]?.report, first.report);
    assert.equal(reopened.spend.inspectBudget("budget").totalAmount, 13);
    const newCall = accepted.result.modelCalls[0];
    assert.ok(newCall);
    assert.equal(reopened.spend.inspect(newCall.callId)?.status, "accepted"); assert.notEqual(newCall.callId, oldCall.callId);
    await reopened.steps.run(request, model, input, { recovery });
    assert.equal(calls, 2); assert.equal(reopened.spend.inspectBudget("budget").totalAmount, 13);
  });
}

test("an explicit recovery decision cannot release unknown money to buy another provider call", async t => {
  const app = fixture(t).open(); let calls = 0;
  const model = runtime(app.spend, { name: "fixture", async complete() { calls++; throw new Error("response lost"); } }, 10);
  await assert.rejects(app.steps.run(request, model, input, { recovery: single }), { code: "provider_failed" });
  const oldCall = app.steps.inspect(request)?.report.modelCalls[0];
  assert.ok(oldCall);
  await assert.rejects(app.steps.recover(request, model, input, decision(app.steps)), { code: "model_call_denied" });
  assert.equal(calls, 1); assert.equal(app.spend.inspect(oldCall.callId)?.status, "unknown");
  assert.equal(app.spend.inspectBudget("budget").totalAmount, 10);
  const current = app.steps.inspect(request)!;
  assert.ok(current.report.modelCalls[0]);
  assert.equal(current.attempts.length, 2); assert.equal(current.report.modelCalls[0].status, "not_started");
  assert.equal(app.spend.inspect(current.report.modelCalls[0].callId)?.status, "denied");
});

for (const mode of [recovery, single]) {
  test(`a superseded response preserves the held allowance with ${mode === single ? "single-call" : "default"} progress`, async t => {
    const app = fixture(t).open(); let release!: () => void, entered!: () => void, calls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const old = app.steps.run(request, runtime(app.spend, { name: "fixture", async complete() {
      calls++; entered(); await gate; return { ...response, requestId: "late-response" };
    } }), input, { recovery: mode });
    const oldFailure = assert.rejects(old, { code: "step_changed" }); await started;
    const oldCall = app.steps.inspect(request)?.report.modelCalls[0];
    assert.ok(oldCall);
    assert.equal(app.spend.inspect(oldCall.callId)?.status, "reserved");
    await app.steps.recover(request, runtime(app.spend, { name: "fixture", async complete() { calls++; return response; } }), input, decision(app.steps));
    release(); await oldFailure;
    const state = app.steps.inspect(request)!;
    assert.equal(state.status, "completed");
    assert.ok(state.attempts[0]?.report.modelCalls[0]);
    assert.equal(state.attempts[0].report.modelCalls[0].requestId, "late-response");
    assert.deepEqual(state.attempts[0].report.modelCalls[0].usage, usage);
    assert.equal(app.spend.inspect(oldCall.callId)?.status, "reserved");
    assert.equal(app.spend.inspectBudget("budget").totalAmount, 13); assert.equal(calls, 2);
  });
}
