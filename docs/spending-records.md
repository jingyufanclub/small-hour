# Model-call records and cost

[`SqliteModelCallStore`](model-spending.md) keeps one row per attempted provider call, including denied attempts. Model input, output/failure, checks, usage and accounting share the call ID. Budget memberships point to that row; they carry no separate charge.

## Saved evidence

`inspect(callId)` returns:

- `context`: agent, turn, call and trace IDs, provider/model, attempt, hop and token configuration.
- `attributes`: immutable app-supplied source IDs, workflow/prompt versions or other scalar metadata. The store calls `attributes(identity)` before checking allowances. On a [budget refusal](model-spending.md#how-the-budget-works), `limitAttributes` can add fields or override matching keys. Both callbacks are optional and must be pure and synchronous. Invalid attributes or a thrown error abort admission without saving a call. Applications enforce source relationships and access.
- `request` and `response`: normalized model data, each with an explicit capture status. An unreturned response is `null`.
- `failure`: a safe error code when recorded; arbitrary exception text is excluded.
- `checks`: named accepted, rejected or unavailable validation outcomes.
- The quote or denial, provider outcome and token usage, charge/reconciliation, and lifecycle timestamps. `finishedAt` and `durationMs` remain null when completion was not recorded.

Enable content with `{ content: { maxBytes } }` on the store. The default saves metadata and marks content `omitted: disabled`. Oversized content is explicitly omitted with its byte size; unsafe serialization is unavailable. Nothing is silently clipped. Manually unsupplied content is `not_recorded`. Apps choose limits and access controls appropriate to their private evidence.

The runtime supplies complete normalized instructions, selected memory, conversation, tools and schema before dispatch. The provider response and charge commit together. Runtime structured-output and final-output checks are saved automatically. Application checks can call `recordCheck(callId, { name, verdict, issues })`; names identify immutable checks. Identical repeats are safe; changed verdicts need a new check identity. A check requires a recorded response.

Settlement reads the reservation and its budget memberships. The next check can use that settlement directly if the call, charge and memberships still match. Independent or interleaved checks read the current accounting and verdicts. Neither operation needs captured content for a new call. A failed check write leaves the charge and provider evidence intact.

A saved response is not proof of valid gameplay, permission or delivery. Recovery checkpoints and application records retain their respective accepted results. Obtain call IDs from execution reports or database queries; agent/turn and trace lookups are indexed. Shared trace identity does not group independent work into one transaction.

## Identity and storage names

`callId` identifies one runtime attempt. `requestId` identifies the provider's HTTP request when supplied; `responseId` identifies the generated message/response. Neither replaces the call ID. Providers may omit either external ID. Reports and saved provider results preserve them separately, including through checkpoint recovery.

The SQL columns `model_input` and `model_output` hold captured data sent to and returned by the model. `identity` holds runtime IDs/configuration, `application` holds app metadata, `validation` holds checks, `provider_result` holds provider IDs/outcome/tokens, and `budget_decision`/`reconciliation` hold spending evidence. Structured columns contain JSON without a type suffix. `model_call_budgets(call_id, budget_key)` indexes membership; it stores no second charge.

The call row's `status` and `charged_amount` own accounting. The saved provider result has no copied accounting flag. Runtime reports separately say whether their settlement callback completed; that report is execution evidence.

## Budget state

| State | Exposure |
| --- | --- |
| `denied` | Zero; no dispatch was authorized. |
| `reserved` | Estimated cost while dispatch/accounting is unresolved. |
| `accepted` | Calculated charge from usage and saved pricing, even if output validation failed. |
| `rejected` | Zero with confirmed non-dispatch, provider rejection or verified reconciliation. |
| `unknown` | Estimated cost until reconciliation. |

Admission commits before dispatch. Each retry gets a new call ID. Duplicate IDs fail at insert, so pure pricing and attribute callbacks can run again before a conflict is detected. Settlement uses the frozen price quote. `inspectBudget(scope)` reports accepted, reserved, unknown and total amounts. Do not sum overlapping budgets as overall spending.

`ModelSpendPolicy.quote` can return `{ denied: true, scopes, reason, evidence }` without invented pricing. A thrown policy error saves no decision. Scope selection is application-authorized.

If a checkpoint stops dispatch after admission, the runtime calls `record` with `not_started`, no provider request ID and failure code `dispatch_not_started`. The SQLite store records this evidence and a zero-cost `rejected` resolution together. Forward the complete record and completion through wrappers. Manual hook callers must supply this combination only when they know the provider was never invoked. A `not_started` report alone cannot release money.

## Recovery and retention

`reconcile(callId, { status: "accepted", amount, evidence })` or `{ status: "rejected", evidence }` resolves only reserved/unknown cost. Cancellation, timeout or silence cannot prove zero cost. Identical reconciliation changes nothing; contradictions fail. Reconciliation makes no provider call.

A crash can leave a reservation and missing completion/check evidence. Preserve that uncertainty; the application verifies it before authorizing recovery. Completed model-step replay neither dispatches nor charges again.

The store has no automatic expiry. Apps set explicit retention and access for evaluation evidence separately from routine diagnostics. Keep charges and budget memberships together. See [schema and upgrade requirements](storage-schema.md).
