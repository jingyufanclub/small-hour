# Install and upgrade

Requires Node.js 26.10+ with ESM imports. Install the built [0.23.2 artifact](https://github.com/jingyufanclub/small-hour/releases/tag/v0.23.2):

```sh
npm install --save-exact https://github.com/jingyufanclub/small-hour/releases/download/v0.23.2/small-hour-0.23.2.tgz
```

Commit your manifest and lockfile; `npm ci` verifies recorded integrity. Releases include `SHA256SUMS`.

Artifacts include JavaScript and TypeScript declarations. Public npm publication is not configured. Source installs require `nvm use`, `npm ci`, and `npm run build` at a pinned commit.

## From 0.23.1

A worker interrupted after saving the final step can finish the task from that result, even at the attempt limit. The runner verifies the saved result and closes the task without a new claim. New work still requires a live claim and permission. This patch adds no provider attempts or storage changes.

## From 0.23.0

Local task steps save the effect and its receipt in the existing task transaction. Standalone operations keep their own savepoint. No application or storage changes are required.

## From 0.22.0

Single-call tasks check the worker immediately before the spending hook runs. A model step can [supply an admission policy](tasks.md#run-work) alongside that check. Upgrade the worker before relying on the policy. Older workers ignore it. No storage change is required.

## From 0.21.2

No storage change is required. Workers can opt into [reusing a claim between steps](tasks.md) and the application can [save source references with a spending decision](model-spending.md). Upgrade the library before using either option. Older builds ignore these options.

## Model step setup

Before starting workers, run `SqliteModelStepStore.initialize()` or initialize the task runner with its model steps registered. This installs two SQLite triggers, including on existing tables. They reject edits to the request and leave the original row in place on duplicate insert. The store checks any repeated request against that row. No rows need conversion. Keep deletion and maintenance outside active workflows. Previous readers can use the same records.

## Task authorization

Upgrading from 0.20.0 requires no storage changes. The [task runner](tasks.md) checks workflow permission before preparing a new model step, sending a request, executing a tool and accepting the result. The spending hook decides whether to reserve funds. Put any separate reservation policy in that hook.

Check direct [model-step guards](model-steps.md) before upgrading. They can receive `"progress"` during bookkeeping. A worker that still owns its claim can settle a paid call even if the application refuses the answer. A refusal before dispatch releases an unused reservation when settlement succeeds.

## Single-call progress

Upgrading from 0.19.0 requires no schema change. Detailed checkpoints remain the default. Upgrade all readers before enabling [single-call progress](model-steps.md#what-gets-saved) for new tool-free operations. Older readers reject that contract. Keep the original contract for unfinished work. After opting in, follow the [rollback procedure](#rollback-and-older-versions) before downgrading.

## Spending balances

When upgrading from before 0.19.0, stop writers, back up the whole database and run `SqliteModelCallStore.initialize()` before starting any calls. First setup builds `model_budget_balances` from format 4 calls and memberships. Allow space for one row per key and time for a one-time history read. Reopening skips the build. Start matching writers together.

Use well-formed Unicode budget keys. A split surrogate pair can leave a saved scope and its SQLite key inconsistent, blocking the build.

Keep accounting and membership writes inside the store. Direct edits, pruning or disabling triggers can invalidate totals without being detected on a read. With writers stopped, `initialize({ rebuildBalances: true })` reconstructs balances from intact call and membership records. Inconsistent amounts or scope links can prevent setup. Correct the source records from evidence before retrying. If setup fails, its changes roll back. Follow the [rollback procedure](#rollback-and-older-versions) before resuming on older code.

## Model-call evidence

Use `SqliteModelCallStore` in place of `SqliteModelSpendStore`; inspection returns `StoredModelCall`. The store creates `model_calls` and `model_call_budgets` on a fresh database. Legacy `small_hour_model_spend` tables and the earlier request schema are refused to prevent starting a second allowance. The balance build does not convert legacy stores.

Call-store hooks receive normalized request/completion evidence and support validation checks. Wrappers must forward the additional arguments and `check` hook. Content capture is opt-in and independent of diagnostic tracing. See the [current record contract](spending-records.md) and [schema](storage-schema.md).

## Worker claim recovery

Stop all task writers before upgrading and call `runner.initialize()`. It adds nullable `worker_id` and `claim_revocations_json` (an empty history for existing tasks) without changing saved steps or attempts. Start upgraded writers together; mixed-version task writers are unsupported. Historical running claims have no worker identity and retain lease-based recovery unless the host independently holds exact termination evidence.

## Task contract guards

After upgrading, stop task writers and call `runner.initialize()` to install [SQLite contract guards](storage-schema.md#relationships-and-authority) without rewriting rows. Already altered input needs application reconciliation. Setup supports enclosing transactions.

## Admission pauses

Stop workers and upgrade readers before enabling [admission pauses](admission-pauses.md). `runner.initialize()` adds `admission_pauses`, defaulting existing tasks to zero without changing their limits. Older packages reject opted-in contracts and paused tasks.

## 0.11.0

Spending schema initialization can join an app transaction or savepoint. Commit setup before execution; admission, settlement, and reconciliation still require independent transactions.

`ModelSpendPolicy.quote` returns a quote or [explicit denial](spending-records.md#deny-before-pricing). Inspection returns `quote: null` plus `denial` for explicit denials; narrow before reading quote fields.

No table migration from 0.10.0. Denials use the existing `quote_json` decision snapshot in format 3. **Upgrade all readers before writing explicit denials:** older readers reject them. Existing quoted records keep their meaning.

## 0.10.0

**Databases predating 0.10.0 require an upgrade.**

1. Stop users of the affected stores, including in-flight model and delivery work.
2. Take a verified database backup.
3. Upgrade the package and call each required store's `initialize()`.
4. Verify saved results, task recovery, and budgets before resuming work.

Initialization adds nullable timestamps and changes record formats:

| Records | Format change |
| --- | --- |
| Local receipts, tasks, deliveries | 1 → 2 |
| Ordinary model steps | 1 → 3 |
| Recovery-enabled model steps | 2 → 4 |
| Spending | 2 → 3 |

Earlier single-scope spending first follows its scope migration. IDs, results, charges, reservations, and recovery checkpoints remain intact. Unknown historical dates stay `null`; application data is not backfilled.

Each store's timestamp migration rolls back on failure. The runner may have initialized another store first. Keep execution stopped while correcting the failure and rerunning initialization, or restore the complete backup.

## Rollback and older versions

Older readers reject upgraded records. Mixed-version writers and automatic downgrade are unsupported. **Restoring only the old package is insufficient.**

Before any new work, restore the pre-upgrade database and package together. After new work, preserve and reconcile later effects, calls, charges, and delivery evidence before rollback.

When crossing earlier releases, also read [older-version upgrade requirements](upgrading.md). Keep workflow versions tied to provider settings, context, validators, and effect policy. Retain compatible handlers for queued work.

## Producing a release

Run `npm run check` and `npm run check:package`. The latter tests public exports and recovery in a separately installed consumer. CI uses `.nvmrc`.

Use `npm run check:package -- --out-dir /absolute/release-directory` to retain verified files. Tag the reviewed commit and attach its artifact and checksum. Applications upgrade separately.

Checks use controlled responses; live model quality and application integration need separate verification.
