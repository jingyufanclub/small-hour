# Run an ordered workflow

Use `SqliteTaskRunner` for fixed steps that must survive interruption: save a database change, ask a model to analyze it, then save the result.

Your app defines and submits tasks and decides when to call the runner. **Small Hour starts no polling loop or worker.**

## Define and submit

Construct it with a synchronous SQLite 3.35+ connection with `RETURNING` support, workflows, and `{ leaseMs, minRemainingLeaseMs?, now?, workerId? }`. `initialize()` prepares their stores; initialize spending separately.

A workflow has `kind`, `version`, ordered unique step IDs, and synchronous `authorize(context)`.

| Step | Callback |
| --- | --- |
| `local` | Synchronous SQL `execute(database, context)` and JSON-preserving `parseResult`. |
| `model` | Synchronous `prepare(context)` returns `{ runtime, input }`. |
| `delivery` | App-supplied sending function; must be the only step. See [delivery](delivery.md). |

Context includes the task, step ID, preceding results, signal, and `assertActive()`. Preparation, parsing, authorization, and retry selection must have no effects. The runner checks the live claim and cancellation after evaluating permission, so `authorize` can run for a task another worker has just cancelled or taken over.

`enqueue(request, { concurrencyScope, dueAt, maxAttempts })` saves the [identity](local-operations.md#identity-and-results), input, steps, and original schedule. Exact duplicates return existing state. SQLite rejects contract updates and conflicting replacements. Enqueue can join a transaction; acceptance requires commit.

## Run work

`run({ scope, id }, { signal? })` selects only that task. `runNext({ signal? })` selects the next eligible task. Both return task state with any transient `error`, or `undefined` when none is eligible. Targeting never falls through to another task.

```mermaid
flowchart LR
    App[Application] -->|"run(key)"| Exact[Exact scoped task]
    App -->|runNext| Next[Next eligible task]
    Exact --> Claim[Same claim checks]
    Next --> Claim
    Claim -->|All local and model work finished, or output rejected| Close[Return the saved outcome without a new claim]
    Claim -->|claimed| Steps[Authorize and verify the live claim before effects]
    Claim -->|unavailable| Idle[Return undefined]
    Steps -->|Single-call spending| Admission[Check reservation policy and live claim]
    Admission --> Send[Check dispatch permission and send]
    Send --> Record
    Steps -->|Provider responds| Record[Check the claim and record usage]
    Record --> Accept{Still authorized to accept the result?}
    Accept -->|Yes| Done[Step complete]
    Accept -->|No| Stop[Withhold the result]
    Steps -->|Local, delivery or replayed| Done
    Done -->|More steps| Time{Enough lease time left?}
    Time -->|Yes| Steps
    Time -->|No| Renew[Renew the current unexpired lease]
    Renew --> Steps
    Done -->|Finished| Saved[Clear the live claim with a guarded update and return state]
    Steps -->|Opted-in admission refusal| Pause[Pause]
    Pause -->|Application retryModel| Claim
```

Both enforce due times and skip unknown workflow versions; retain definitions for pending tasks. Selecting a key grants no permission.

A **claim** gives temporary ownership until its **lease** expires after `leaseMs`. A **concurrency scope** prevents overlapping work; running or uncertain tasks hold it.

Claims consume attempts, including permission deferrals and recovery. [Opted-in admission pauses](admission-pauses.md) preserve the allowance and require explicit resumption. Permission returns `allow`, `rejected` with a reason, or `deferred` with a reason/due time.

A task must be claimed before its steps can start. The first claim starts with empty steps. After interruption the runner checks saved results before spending another attempt. When all local and model steps have finished or an output check has rejected a result, the runner closes the task even at the attempt limit. Closing uses the saved receipts without running preparation or application parsers again. A recorded cancellation takes precedence. Each new local step checks ownership and cancellation inside its write transaction. The transaction excludes competing writers. Permission, worker abort and expiry are checked again before commit. On completion the runner returns committed local receipts and model evidence with the final task status. It reuses newly completed results and reads recovered model histories to include late reports. Rejected model output rejects the task. Deferral reserves no ordering.

The application authorizes each new model step before preparation, each provider send or tool execution, and acceptance of the result. Progress and accounting check worker ownership and cancellation independently.

The spending hook decides whether to reserve funds. For a task using single-call progress, the runner checks the claim at the entrance to the hook. A model step can supply a synchronous `authorizeAdmission(context)` for a rule that must hold before reserving. It runs only when the runtime has a spending hook. Return `allow` or `rejected`. Defer in the workflow before preparation, while no call ID has been allocated. The runner checks ownership after that rule and calls the hook without yielding. A hook that waits must recheck after its own wait.

With this policy, fresh model preparation checks application permission and the known expiry. A concurrent cancellation can overlap pure preparation. The attempt cannot commit its first write without verifying the live claim and cancellation inside the transaction. Explicit recovery and replay retain the earlier live check.

A refusal at dispatch releases an unused reservation when settlement succeeds. A current worker can settle usage from a paid call even when the application refuses the result.

By default, the runner renews between steps to provide a full lease. To skip renewals while enough time remains, set `minRemainingLeaseMs` to an integer from 1 through `leaseMs`. The runner renews only when less than this much time remains. Allow longer than the longest step, including authorization, waiting and saving, because there is no heartbeat.

After the last step, the runner verifies the lease and cancellation state before clearing the claim in the same transaction. Stale workers cannot commit later local steps or finalize work. Remote effects need duplicate protection.

## Inspect, cancel, recover

- `inspect(key)`: progress, reasons, attempts, timestamps, and step evidence, including local receipts.
- `cancel(key, reason)`: stop queued/deferred/paused work or request cancellation of running/uncertain work. Completed effects remain.
- `retry(error, context)`: optional scheduling of rolled-back local work within its attempt limit.
- `retryModel(...)`: explicit [recovery of eligible model work](model-recovery.md#through-the-task-runner); unfinished model work never repeats automatically.
- `revokeClaim(key, { claim, reason, evidence })`: invalidate the exact inspected claim after the host verifies its worker stopped.
- `resolve(key, { status, reason, evidence })`: close verified uncertain work as failed/cancelled without replay or refund.

Storage errors propagate. Replace or restore the connection after `rollback_failed`. Retain evidence and compatible handlers through [upgrades](releases.md).

## Confirmed worker loss

An optional opaque `workerId` identifies each claim's owner. `inspect(key).claim` supplies that identity and the exact token. After the host proves that owner stopped, `revokeClaim` atomically invalidates the token and saves the decision in `claimRevocations`. A stale decision cannot revoke a replacement worker. No lease timeout must elapse first.

The host owns proof of termination. A disconnected client, slow call, expired health check or newly started server is insufficient. The runtime performs no process detection and starts no worker. Without verified termination, retain normal lease protection.

Revocation preserves completed steps, original input, attempt limits and spending evidence. Unfinished model or delivery steps become uncertain and still require explicit reconciliation/recovery. Otherwise the task becomes immediately eligible, unless cancelled. A late revoked worker cannot commit later steps or accept output; remote charges/effects may still need reconciliation. New work still requires permission.

```mermaid
flowchart LR
    Host[Host verifies worker stopped] --> Revoke[Revoke exact inspected claim]
    Revoke --> Fence[Old token cannot commit]
    Revoke --> Inspect[Preserve saved step evidence]
    Inspect -->|Unfinished remote work| Uncertain[Explicit recovery or reconciliation]
    Inspect -->|No uncertain step| Eligible[Resume with completed results]
```
