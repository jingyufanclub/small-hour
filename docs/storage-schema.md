# Storage reference

See [why storage is useful](storage.md).

## Relationships and authority

`scope` and `id` identify saved work. Local receipts and model steps may exist independently. Task-step identities derive from the task and step; delivery evidence shares its task's identity.

The ERD shows selected columns. Dotted lines show logical links. Each budget membership references its call by foreign key. A model call is one provider attempt, including denied attempts. A turn can contain several calls. These relationships do not make separate requests one transaction.

SQLite guards protect accepted task identity, input, steps, and original schedule, including concurrency scope. The runner validates the full task when claiming or inspecting it. During execution it checks running status, the claim token, lease and cancellation. Leave running-task progress to the runner. Direct edits to progress can go undetected until after a step commits.

```mermaid
erDiagram
    accTitle: Small Hour's saved records
    accDescr: Tasks link to local receipts, model steps or delivery evidence. Spending memberships reference a single charge through a SQL foreign key.
    small_hour_tasks |o..o{ small_hour_operation_receipts : "local steps (logical)"
    small_hour_tasks |o..o{ small_hour_model_steps : "model steps (logical)"
    small_hour_tasks ||..o| small_hour_deliveries : "delivery task (logical)"
    small_hour_model_steps |o..o{ model_calls : "report call IDs (logical)"
    model_calls ||--|{ model_call_budgets : indexes
    model_budget_balances ||..|{ model_call_budgets : "summarizes by key"
    small_hour_tasks {
        TEXT scope PK
        TEXT id PK
        TEXT input_json "fixed accepted input"
        TEXT plan_json "fixed workflow steps"
        TEXT schedule_json "fixed original schedule"
        TEXT status "execution progress"
        TEXT worker_id "current claim owner, optional"
        TEXT claim_revocations_json "verified claim release evidence"
        INTEGER attempts "all task claims"
        INTEGER admission_pauses "claims paused at admission"
    }
    small_hour_operation_receipts {
        TEXT scope PK
        TEXT id PK
        TEXT result_json "committed local result"
    }
    small_hour_model_steps {
        TEXT scope PK
        TEXT id PK
        TEXT input_json "fixed operation input"
        TEXT turn_json "fixed instructions and recovery contract"
        TEXT attempt_id "current attempt"
        TEXT report_json "calls, refusals and recovery evidence"
        TEXT result_json "completed result, if available"
    }
    small_hour_deliveries {
        TEXT scope PK
        TEXT id PK
        TEXT attempts_json "sending and receipt evidence"
    }
    model_calls {
        TEXT call_id PK
        TEXT identity "agent, turn, trace, model and call configuration"
        TEXT application "app-supplied identity and version snapshot"
        TEXT model_input "normalized input or explicit capture omission"
        TEXT model_output "normalized response or capture omission"
        TEXT failure_code "safe failure classification"
        TEXT validation "named validation outcomes"
        TEXT budget_decision "quote or explicit denial"
        TEXT provider_result "provider outcome, stop and token usage"
        INTEGER reserved_amount
        INTEGER charged_amount "null while unresolved"
        INTEGER finished_at "completion recorded, otherwise null"
        REAL duration_ms "attempt duration including admission"
    }
    model_budget_balances {
        TEXT budget_key PK
        INTEGER accepted
        INTEGER reserved
        INTEGER unknown
    }
    model_call_budgets {
        TEXT call_id PK,FK
        TEXT budget_key PK
    }
```

Enable SQLite foreign-key checks. Memberships index one call's charge under every applicable budget; they contain no independent balance. The call row owns input, response/failure, checks, tokens and accounting. Recovery reports reference its call ID and retain the progress/result required for replay. Applications own access and domain links; a trace ID grants no permission.

`admission_pauses` counts [claim credits](admission-pauses.md) backed by model refusals; credits cannot release money or erase history.

## Lifecycle timestamps

The six evidence and execution tables have `created_at` and `updated_at`, exposed as `createdAt` and `updatedAt`: integer milliseconds since the Unix epoch. The call and membership tables require them. Derived balances have no lifecycle timestamps. Older recovery tables allow `null` when historical time is unknown.

- `createdAt` records the first insertion. Recovery keeps that time.
- `updatedAt` records a saved change, including claim renewal or stronger delivery evidence.
- Reading, completed replay, duplicate enqueue, and identical reconciliation preserve times.
- Budget memberships keep their admission times; settlement updates the call row.
- Migrated records keep unknown historical times. A later change can set `updatedAt` while `createdAt` stays `null`.

Stores accept `{ now: () => milliseconds }`, defaulting to `Date.now`. The runner shares its clock with its stores. Times never move backward; equal times are possible. Timestamps cannot establish remote outcomes or authorize recovery.

Local receipts and enqueued tasks remain provisional until an enclosing transaction commits; these timestamps do not record that outer commit. Delivery timestamps describe local evidence, not remote receipt time. Unattempted deliveries have null times.

See [upgrades](releases.md#0100) before opening old data. Your app owns retention; no automatic cleanup runs.

[Initialize the call store](releases.md#spending-balances) before use. Each budget key has one derived row. SQLite triggers add a call’s contribution when its membership is inserted, then apply the difference on settlement or reconciliation in the same transaction. Admission reads only selected keys. Keep historical rows with their calls. Use a new key for a new period and keep an ongoing grant’s key stable across resets.
