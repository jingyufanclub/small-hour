import { DatabaseSync } from "node:sqlite";
import { EmptyMemorySource, RuntimeError, SmallHourRuntime, StaticPersonaSource } from "../../src/index.js";
import { SqliteModelCallStore, type ModelSpendPolicy } from "../../src/durable/sqlite.js";

const [path, stage, account] = process.argv.slice(2);
if (!path || !stage || !account) throw new Error("Expected database path, stage and account");
const db = new DatabaseSync(path); db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
const spend = new SqliteModelCallStore(db);
const competing = stage === "compete";
if (competing) {
  if (!process.send) throw new Error("Expected worker IPC");
  const go = new Promise<void>(resolve => process.once("message", () => resolve()));
  process.send("ready"); await go;
}
const policy: ModelSpendPolicy = { quote: () => ({ scopes: [{ scope: `account:${account}:month`, limit: 10 },
  { scope: "app:month", limit: 10 }], amount: 10, pricing: {} }), charge: () => {
    if (stage === "before-settlement") process.kill(process.pid, "SIGKILL"); return 3;
  } };
try {
  await new SmallHourRuntime({ persona: new StaticPersonaSource("Process."), memory: new EmptyMemorySource(),
    modelCalls: spend.hooks(policy), provider: { name: "fixture", async complete() {
      db.prepare("INSERT INTO provider_calls DEFAULT VALUES").run();
      return { content: [{ type: "text", text: "Processed." }], stopReason: "end_turn",
        ...(competing ? {} : { usage: { model: "fixture", freshInputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 } }) };
    } } }).turn({ agentId: "app", input: "Process.", allowedTools: [] });
} catch (error) {
  if (!competing || !(error instanceof RuntimeError) || error.code !== "model_call_denied") throw error;
  process.exitCode = 2;
}
db.close(); if (process.connected) process.disconnect?.();
