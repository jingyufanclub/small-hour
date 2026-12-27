import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EmptyMemorySource, SmallHourRuntime, StaticPersonaSource, type ModelCallContext, type ModelProvider } from "../src/index.js";
import { SqliteModelCallStore, type ModelSpendPolicy } from "../src/durable/sqlite.js";

const input = { agentId: "app", input: "Process selected work.", allowedTools: [] };
const usage = { model: "fixture", freshInputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 };
const response = { content: [{ type: "text" as const, text: "Processed." }], stopReason: "end_turn" as const, usage };
const limits = [{ scope: "app:month", limit: 10 }, { scope: "account:a:month", limit: 10 }];
function policy(scopes = limits, amount = 10): ModelSpendPolicy {
  return { quote: () => ({ scopes, amount, pricing: { revision: "1" } }), charge: () => 3 };
}
function runtime(spend: SqliteModelCallStore, provider: ModelProvider, p = policy()) {
  return new SmallHourRuntime({ persona: new StaticPersonaSource("Process supplied work."), memory: new EmptyMemorySource(),
    provider, modelCalls: spend.hooks(p), retry: { attempts: 1 } });
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "small-hour-scopes-")), path = join(directory, "app.sqlite");
  const connections = new Set<DatabaseSync>();
  const open = () => {
    const db = new DatabaseSync(path); connections.add(db); db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
    const spend = new SqliteModelCallStore(db); spend.initialize();
    return { db, spend, close: () => { db.close(); connections.delete(db); } };
  };
  t.after(() => { for (const db of connections) db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { path, open };
}
function context(callId: string): ModelCallContext {
  return { ...input, callId, turnId: "turn", provider: "fixture", attempt: 1, hop: 0, maxTokens: 10, signal: new AbortController().signal };
}

test("quoted budgets share one reservation and charge even with an application scope column", async t => {
  const app = fixture(t), first = app.open(), observer = app.open(); let calls = 0;
  first.db.exec("ALTER TABLE model_calls ADD COLUMN scope TEXT NOT NULL DEFAULT 'app-metadata'");
  const provider = { name: "fixture", async complete() {
    calls++;
    for (const { scope } of limits) assert.equal(observer.spend.inspectBudget(scope).reservedAmount, 10);
    assert.equal(observer.db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
    first.db.setAuthorizer((op, table, column) =>
      op === constants.SQLITE_READ && table === "model_calls" && (column === "model_input" || column === "model_output")
        ? constants.SQLITE_DENY : constants.SQLITE_OK);
    return response;
  } };
  const result = await new SmallHourRuntime({
    persona: new StaticPersonaSource("Answer."), memory: new EmptyMemorySource(), provider,
    modelCalls: first.spend.hooks(policy()),
    usage: { record() { first.db.exec("PRAGMA reverse_unordered_selects = ON"); } },
  }).turn(input);
  assert.equal(calls, 1);
  assert.ok(result.modelCalls[0]);
  const saved = observer.spend.inspect(result.modelCalls[0].callId);
  assert.deepEqual(saved?.quote, policy().quote(context("unused")));
  assert.equal(saved?.checks.output?.verdict, "accepted");
  for (const { scope } of limits) assert.equal(observer.spend.inspectBudget(scope).acceptedAmount, 3);
  assert.equal(observer.spend.inspectBudget("app-metadata").totalAmount, 0);
  assert.equal(observer.db.prepare("SELECT sum(charged_amount) n FROM model_calls").get()?.n, 3);
});

test("an exhausted allowance denies the whole quote in either position", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const full = { scope: "full", limit: 10 }, free = { scope: "free", limit: 10 };
  const single = { ...policy(), quote: () => ({ ...full, amount: 10, pricing: {} }) };
  assert.equal(spend.hooks(single).admit(context("prior")), true);
  for (const order of [[full, free], [free, full]]) {
    const id = order[0]!.scope;
    assert.equal(spend.hooks(policy(order)).admit(context(id)), false);
    assert.equal(spend.inspect(id)?.status, "denied");
  }
  assert.equal(spend.inspectBudget("full").reservedAmount, 10);
  assert.equal(spend.inspectBudget("free").totalAmount, 0);
});

test("a status or failure code alone cannot release an uncertain reservation", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const hooks = spend.hooks(policy(limits, 2));
  for (const attempt of [
    { status: "not_started", errorCode: "stopped" },
    { status: "unknown", errorCode: "dispatch_not_started" },
    { status: "not_started", errorCode: "dispatch_not_started", requestId: "provider-request" },
  ] as const) {
    const { errorCode, ...outcome } = attempt;
    const call = context(attempt.status + "-" + errorCode);
    assert.ok(hooks.admit(call));
    hooks.record({ callId: call.callId, provider: call.provider, attempt: 1, hop: 0,
      ...outcome, accounting: "unrecorded" }, call, { errorCode, durationMs: 1 });
    assert.equal(spend.inspect(call.callId)?.status, "unknown");
  }
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).unknownAmount, 6);
});

test("a competing check and a rejected output retain both verdicts and the original charge", async t => {
  const app = fixture(t), writer = app.open(), peer = app.open();
  const review = { name: 'review."1"', verdict: "accepted" as const, issues: [] };
  const hooks = writer.spend.hooks(policy());
  const model = new SmallHourRuntime({
    persona: new StaticPersonaSource("Answer."), memory: new EmptyMemorySource(),
    provider: { name: "fixture", async complete() { return response; } },
    modelCalls: { ...hooks, check(id, result, accounting) {
      assert.equal(peer.spend.inspect(id)?.chargedAmount, 3);
      peer.spend.recordCheck(id, review);
      hooks.check(id, result, accounting);
    } },
    outputPolicy: { apply: () => ({ accepted: false, output: "", issues: ["unsupported"] }) },
  });
  const result = await model.turn(input);
  assert.ok(result.modelCalls[0]);
  const id = result.modelCalls[0].callId;
  writer.close();
  const saved = peer.spend.inspect(id);
  assert.deepEqual(saved?.checks, { [review.name]: review, output: { name: "output", verdict: "rejected", issues: ["unsupported"] } });
  peer.spend.recordCheck(id, review);
  assert.throws(() => peer.spend.recordCheck(id, { ...review, verdict: "rejected" }), { code: "settlement_conflict" });
  assert.deepEqual(peer.spend.inspect(id), saved);
  for (const { scope } of limits) assert.equal(peer.spend.inspectBudget(scope).acceptedAmount, 3);
});

test("each writer verifies the live call and exact memberships even after successful settlement", t => {
  const app = fixture(t), { spend, db } = app.open(), peer = app.open();
  const hooks = spend.hooks(policy()), call = context("quoted");
  const result = { callId: call.callId, provider: call.provider, attempt: 1, hop: 0,
    status: "responded" as const, usage, accounting: "unrecorded" as const };
  const verdict = { name: "output", verdict: "accepted" as const, issues: [] };
  const change = peer.db.prepare("UPDATE model_call_budgets SET budget_key = ? WHERE budget_key = ?");
  assert.equal(hooks.admit(call), true);
  assert.throws(() => spend.recordCheck(call.callId, verdict), { code: "settlement_conflict" });
  const original = db.prepare("SELECT budget_decision FROM model_calls").get()?.budget_decision;
  assert.ok(typeof original === "string");
  const replace = peer.db.prepare("UPDATE model_calls SET budget_decision = ?");
  replace.run(original.replace('"scope":"app:month"', '"scope":"app:month","scope":"other"'));
  assert.throws(() => hooks.record(result, call), { code: "invalid_record" });
  replace.run(original);
  change.run("swapped", "app:month");
  assert.throws(() => hooks.admit(call), { code: "invalid_record" });
  assert.throws(() => hooks.record(result, call), { code: "invalid_record" });
  change.run("app:month", "swapped");
  assert.equal(spend.inspect(call.callId)?.status, "reserved");
  db.close(); db.open(); spend.initialize();
  hooks.record(result, call);
  const saved = spend.inspect(call.callId);
  change.run("swapped", "app:month");
  assert.throws(() => hooks.check(call.callId, verdict, "recorded"), { code: "invalid_record" });
  change.run("app:month", "swapped");
  db.exec("CREATE TRIGGER ignore_check BEFORE UPDATE OF validation ON model_calls BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => hooks.check(call.callId, verdict, "recorded"), { code: "invalid_record" });
  assert.deepEqual(peer.spend.inspect(call.callId), saved);
});

test("a later call checks both allowances without totaling the earlier calls", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const hooks = spend.hooks(policy(limits, 6));
  assert.equal(hooks.admit(context("held")), true);
  db.setAuthorizer((op, _, name) =>
    op === constants.SQLITE_FUNCTION && name === "sum" ? constants.SQLITE_DENY : constants.SQLITE_OK);
  spend.initialize();
  db.exec("CREATE TRIGGER no_denied_write BEFORE UPDATE ON model_budget_balances BEGIN SELECT RAISE(ABORT, 'balance changed'); END");
  assert.equal(hooks.admit(context("over")), false);
  db.setAuthorizer((op, table) =>
    op === constants.SQLITE_READ && table === "model_calls" ? constants.SQLITE_DENY : constants.SQLITE_OK);
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).reservedAmount, 6);
});

test("a damaged membership cannot impersonate a quoted Unicode key during pricing or validation", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const call = context("unicode"), scope = "scope-\uFFFD";
  let prices = 0;
  const hooks = spend.hooks({ ...policy([{ scope, limit: 10 }, { scope: "a\0b", limit: 10 }]), charge() { prices++; return 3; } });
  assert.ok(hooks.admit(call));
  const settle = () => hooks.record({ callId: call.callId, provider: call.provider, attempt: 1, hop: 0,
    status: "responded", usage, accounting: "unrecorded" }, call);
  const corrupt = () => db.prepare("UPDATE model_call_budgets SET budget_key = 'scope-' || CAST(X'FF' AS TEXT) WHERE budget_key = ?").run(scope);
  const restore = () => db.prepare("UPDATE model_call_budgets SET budget_key = ? WHERE budget_key = 'scope-' || CAST(X'FF' AS TEXT)").run(scope);
  corrupt();
  assert.throws(settle, { code: "invalid_record" });
  assert.equal(prices, 0);
  restore(); settle(); corrupt();
  assert.throws(() => spend.recordCheck(call.callId, { name: "output", verdict: "accepted", issues: [] }), { code: "invalid_record" });
  restore();
  assert.deepEqual(spend.inspect(call.callId)?.checks, {});
  assert.equal(prices, 1);
});

test("a sliced scope settles against its SQLite binding without matching two keys to one membership", async () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const scope = "scope-\u{1F600}".slice(0, -1);
  const selected = [{ scope, limit: 10 }, { scope: "second", limit: 10 }];
  const result = await runtime(spend, { name: "fixture", async complete() { return response; } }, policy(selected)).turn(input);
  const id = result.modelCalls[0]!.callId;
  assert.equal(spend.inspectBudget(scope).acceptedAmount, 3);
  assert.equal(spend.inspect(id)?.checks.output?.verdict, "accepted");
  const duplicate = policy([selected[0]!, { scope: "scope-\uFFFD", limit: 10 }]).quote(context(id));
  db.prepare("UPDATE model_calls SET budget_decision = ?").run(JSON.stringify(duplicate));
  assert.throws(() => spend.inspect(id), { code: "invalid_record" });
});

test("upgrading keeps earlier charges and unresolved holds on each allowance", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const hooks = spend.hooks(policy(limits, 3));
  for (const id of ["paid", "held", "uncertain"]) assert.equal(hooks.admit(context(id)), true);
  spend.reconcile("paid", { status: "accepted", amount: 2, evidence: "invoice:1" });
  hooks.record({ callId: "uncertain", provider: "fixture", attempt: 1, hop: 0,
    status: "unknown", accounting: "unrecorded" }, context("uncertain"));

  db.exec("DROP TRIGGER model_budget_add; DROP TRIGGER model_budget_settle; DROP TABLE model_budget_balances");
  db.exec("SAVEPOINT damaged; DELETE FROM model_call_budgets WHERE call_id = 'paid' AND budget_key = 'app:month'");
  assert.throws(() => spend.initialize(), { code: "invalid_record" });
  db.exec("ROLLBACK TO damaged; RELEASE damaged");
  spend.initialize();
  for (const { scope } of limits) assert.deepEqual(spend.inspectBudget(scope),
    { acceptedAmount: 2, reservedAmount: 3, unknownAmount: 3, totalAmount: 8 });
  assert.equal(hooks.admit(context("over")), false);
  spend.reconcile("uncertain", { status: "rejected", evidence: "invoice:2" });
  assert.equal(hooks.admit(context("fits")), true);
  db.exec("DELETE FROM model_budget_balances WHERE budget_key = 'app:month'");
  assert.throws(() => hooks.admit(context("missing")), { code: "invalid_record" });
  spend.initialize({ rebuildBalances: true });
  assert.equal(spend.inspectBudget("app:month").totalAmount, 8);
});

test("only a quoted refusal records the first insufficient allowance in quote order", () => {
  using db = new DatabaseSync(":memory:");
  let explanations = 0;
  const spend = new SqliteModelCallStore(db, {
    attributes: ({ callId }) => ({ source: callId, reason: null }),
    limitAttributes: ({ scope, limit, totalAmount, amount }) => {
      assert.ok(db.isTransaction);
      explanations++;
      return { reason: scope, limit, totalAmount, amount };
    },
  });
  spend.initialize();
  assert.equal(spend.hooks(policy([{ scope: "app:month", limit: 10 }], 7)).admit(context("held")), true);
  assert.equal(spend.hooks({ ...policy(), quote: () => ({
    denied: true, scopes: ["app:month"], reason: "paused", evidence: "policy-v1",
  }) }).admit(context("paused")), false);
  assert.equal(explanations, 0);

  const hooks = spend.hooks(policy([{ scope: "app:month", limit: 10 }, { scope: "account:a:month", limit: 1 }], 4));
  assert.equal(hooks.admit(context("over")), false);
  assert.equal(explanations, 1);
  assert.deepEqual(spend.inspect("over")?.attributes,
    { source: "over", reason: "app:month", limit: 10, totalAmount: 7, amount: 4 });
  assert.equal(spend.inspectBudget("app:month").totalAmount, 7);
  assert.equal(spend.inspectBudget("account:a:month").totalAmount, 0);
});

test("an earlier exhausted scope cannot disguise a later corrupt balance as a policy refusal", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db, { limitAttributes: () => assert.fail("No valid refusal") });
  spend.initialize();
  assert.equal(spend.hooks(policy([{ scope: "account:a:month", limit: 10 }])).admit(context("held")), true);
  db.exec("PRAGMA ignore_check_constraints = ON; UPDATE model_calls SET reserved_amount = -1");
  assert.throws(() => spend.hooks(policy(limits, 11)).admit(context("invalid")), { code: "invalid_record" });
  assert.equal(spend.inspect("invalid"), undefined);
});

test("a skipped second allowance cannot leave a partial reservation or settlement", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const hooks = spend.hooks(policy());
  db.exec(`CREATE TRIGGER skip_hold BEFORE INSERT ON model_budget_balances
    WHEN NEW.budget_key = 'account:a:month' BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => hooks.admit(context("held")));
  assert.equal(spend.inspect("held"), undefined);
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).totalAmount, 0);

  db.exec(`DROP TRIGGER skip_hold;
    CREATE TRIGGER skip_charge BEFORE UPDATE ON model_budget_balances
    WHEN NEW.budget_key = 'account:a:month' BEGIN SELECT RAISE(IGNORE); END`);
  assert.equal(hooks.admit(context("held")), true);
  assert.throws(() => spend.reconcile("held", { status: "accepted", amount: 3, evidence: "invoice:3" }));
  assert.equal(spend.inspect("held")?.status, "reserved");
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).reservedAmount, 10);
});

test("unknown calls keep every allowance across restart until one evidenced reconciliation settles them", async t => {
  const app = fixture(t), first = app.open(); let calls = 0;
  const result = await runtime(first.spend, { name: "fixture", async complete() { calls++; return { content: response.content, stopReason: response.stopReason }; } }).turn(input);
  assert.ok(result.modelCalls[0]);
  const id = result.modelCalls[0].callId; first.close(); const reopened = app.open();
  assert.equal(reopened.spend.inspect(id)?.status, "unknown");
  assert.equal(reopened.spend.inspect(id)?.record?.status, "responded");
  for (const { scope } of limits) assert.equal(reopened.spend.inspectBudget(scope).unknownAmount, 10);
  const provider: ModelProvider = { name: "fixture", async complete() { calls++; return response; } };
  await assert.rejects(runtime(reopened.spend, provider).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 1);
  const resolution = { status: "accepted" as const, amount: 4, evidence: "provider-invoice:line-3" };
  reopened.spend.reconcile(id, resolution); reopened.spend.reconcile(id, resolution);
  assert.throws(() => reopened.spend.reconcile(id, { ...resolution, amount: 0 }), { code: "settlement_conflict" });
  for (const { scope } of limits) assert.deepEqual(reopened.spend.inspectBudget(scope),
    { acceptedAmount: 4, reservedAmount: 0, unknownAmount: 0, totalAmount: 4 });
  await runtime(reopened.spend, provider, policy(limits, 6)).turn(input);
  for (const { scope } of limits) assert.equal(reopened.spend.inspectBudget(scope).totalAmount, 7);
});

test("known rejection releases every hold for a bounded retry and repeated settlement never charges twice", async () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  let calls = 0, prices = 0;
  const p = policy(); p.charge = () => { prices++; return 3; };
  const hooks = spend.hooks(p);
  const model = new SmallHourRuntime({ persona: new StaticPersonaSource("Process."), memory: new EmptyMemorySource(),
    modelCalls: { admit: hooks.admit, record: async (record, context) => { await hooks.record!(record, context); await hooks.record!(record, context); } },
    provider: { name: "fixture", isRetryable: () => true, failureInfo: () => ({ status: "rejected" }), async complete() {
      if (++calls === 1) throw new Error("not processed"); return response;
    } }, retry: { attempts: 2, delayMs: () => 0 } });
  const result = await model.turn(input);
  assert.equal(calls, 2); assert.equal(prices, 1);
  assert.deepEqual(result.modelCalls.map(call => spend.inspect(call.callId)?.status), ["rejected", "accepted"]);
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).totalAmount, 3);
});

test("lowered limits and underestimated charges preserve exposure in all budgets", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  const paid = context("paid");
  const under = spend.hooks({ ...policy(limits, 7), charge: () => 20 });
  assert.equal(under.admit(paid), true);
  assert.ok(limits[0] && limits[1]);
  assert.equal(spend.hooks(policy([{ ...limits[0], limit: 6 }, limits[1]], 1)).admit(context("lower")), false);
  under.record({ callId: paid.callId, provider: "fixture", attempt: 1, hop: 0,
    status: "responded", usage, accounting: "unrecorded" }, paid);
  for (const { scope } of limits) assert.equal(spend.inspectBudget(scope).totalAmount, 20);
  assert.equal(spend.hooks(policy(limits, 0)).admit(context("over")), false);
});

test("empty, duplicate, mixed and malformed scope policies cannot reserve money", () => {
  using db = new DatabaseSync(":memory:");
  const spend = new SqliteModelCallStore(db);
  spend.initialize();
  for (const fields of [
    { scopes: [] }, { scopes: [limits[0], limits[0]] }, { scopes: [limits[0], { ...limits[0], limit: 20 }] },
    { scopes: limits, scope: "legacy", limit: 10 }, { scopes: [{ scope: "", limit: 10 }] },
    { scopes: [{ scope: "app", limit: -1 }] }, { scopes: [{ scope: "app" }] }, { scopes: null }, {},
  ]) {
    const p = { quote: () => ({ ...fields, amount: 1, pricing: {} }), charge: () => 1 } as ModelSpendPolicy;
    assert.throws(() => spend.hooks(p).admit(context("invalid")), TypeError);
  }
  assert.equal(spend.inspect("invalid"), undefined);
});

test("independent accounts competing for the last shared allowance can dispatch only once", { timeout: 15000 }, async t => {
  const app = fixture(t), { db, spend } = app.open(); db.exec("CREATE TABLE provider_calls (id INTEGER PRIMARY KEY)");
  const children = ["a", "b"].map(account => spawn(process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./fixtures/model-spend-scopes-worker.ts", import.meta.url)), app.path, "compete", account],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] }));
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill("SIGKILL"); });
  let errors = ""; for (const child of children) child.stderr?.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const exits = children.map(child => once(child, "close"));
  await Promise.all(children.map(child => once(child, "message")));
  for (const child of children) child.send("go");
  const results = await Promise.all(exits);
  assert.deepEqual(results.map(([code]) => code).sort(), [0, 2], errors);
  assert.equal(db.prepare("SELECT count(*) n FROM provider_calls").get()?.n, 1);
  assert.equal(spend.inspectBudget("app:month").unknownAmount, 10);
  assert.equal(spend.inspectBudget("account:a:month").totalAmount + spend.inspectBudget("account:b:month").totalAmount, 10);
});

test("process death during settlement retains every committed allowance", { timeout: 15000 }, async t => {
  const app = fixture(t), first = app.open(); first.db.exec("CREATE TABLE provider_calls (id INTEGER PRIMARY KEY)");
  const child = spawn(process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./fixtures/model-spend-scopes-worker.ts", import.meta.url)), app.path, "before-settlement", "a"],
    { stdio: ["ignore", "ignore", "pipe"] });
  let errors = ""; child.stderr?.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const [code, signal] = await once(child, "close"); assert.equal(signal, "SIGKILL", `${code}: ${errors}`);
  first.close(); const recovered = app.open(); let calls = 0;
  await assert.rejects(runtime(recovered.spend, { name: "fixture", async complete() { calls++; return response; } }).turn(input), { code: "model_call_denied" });
  assert.equal(calls, 0);
  for (const { scope } of limits) assert.equal(recovered.spend.inspectBudget(scope).reservedAmount, 10);
  assert.equal(recovered.db.prepare("SELECT count(*) n FROM provider_calls").get()?.n, 1);
});
