import { DatabaseSync } from "node:sqlite";
import { SqliteTaskRunner } from "../../src/durable/sqlite.js";
import { workerSchedule, workerTask, workerWorkflow } from "./task-workflow.js";

const [path, stage, method] = process.argv.slice(2);
if (!path || !stage) throw new Error("Expected database path and worker stage");
const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 5000");
const runner = new SqliteTaskRunner(db, [workerWorkflow(db, stage)], { leaseMs: 100, now: () => 100 });
runner.initialize();
runner.enqueue(workerTask, workerSchedule);
const result = method === "run" ? await runner.run(workerTask) : await runner.runNext();
process.send?.({ status: result?.status ?? "idle" });
db.close();
process.disconnect?.();
