# Save and reuse a model result

Use `SqliteModelStepStore` when your app must remember a model operation across restarts. A completed result can be returned again without another model call or repeated tools. An unfinished operation stays unresolved until your app investigates.

Import the store from `small-hour/durable/sqlite`, supply a synchronous SQLite 3.35+ connection with `RETURNING` support, and call `initialize()`.

## Run and inspect

| Method | Result |
| --- | --- |
| `run(request, runtime, input)` | Runs new work or returns its completed result, with `attemptId`, `replayed`, and timestamps. |
| `inspect(request)` | Returns the saved state, or `undefined` if no step exists. |

`request` contains `scope`, `id`, `kind`, `version`, and JSON `input`. The combination of scope and ID identifies the operation. Reusing it with a different input or saved turn configuration raises `contract_conflict` before execution.

Version changing instructions, context sources, provider settings, validators and policy in your contract. The first attempt ID supplies a missing turn ID.

## What gets saved?

SQLite fixes the original request at insertion. Progress writes match the operation key, active attempt ID and running status. An interrupted attempt can still report usage after takeover, so recovery preserves that history. By default the store checkpoints progress through admission, dispatch, response, accounting and tools.

For tool-free [recovery](model-recovery.md) with a runtime limited to one model call per attempt, set `progress: "single-call"` inside `recovery`. The step records one call ID before admission. Dispatch and settlement check that the same attempt still owns the work. Until completion or failure, its report says `unknown`. Use that ID to verify the [actual charge](spending-records.md) before authorizing recovery. Use this contract only with compatible readers and a new operation identity.

Completion saves the full result, including reply, silence, structured, or rejected status. Replay requires a response record for the final hop. Older records may omit its stop reason. The charge may still need reconciliation. A saved rejection remains a rejection.

Explicit input, including image bytes, is stored. Retrieved memory and provider-native conversation history are not automatically copied. Your app controls [access and retention](security.md).

## What happens on repeat?

| Saved state | Behavior |
| --- | --- |
| `completed` | Return the saved result; skip context loading, model/tools, text policy, and accounting. |
| `started` | Work may still be running; raise `step_unresolved`. |
| `failed` | Costs or effects may be uncertain; raise `step_unresolved`. |
| Invalid saved data | Raise `invalid_checkpoint`; never regenerate automatically. |

Structured-result and choice parsers revalidate saved values. They must be pure, synchronous, and preserve the exact JSON values. Current permission to disclose a result remains your app's responsibility.

For eligible tool-free work, see [explicit recovery](model-recovery.md). A failed completion write can leave a received answer unresolved. Changing the ID does not make repetition safe.

## Transactions and cancellation

Each write uses its own short transaction. The progress guard checks a new or recovered attempt inside its start transaction and checks again after context loading, before admission. Only the creator runs new work. An outer transaction prevents execution.

The optional guard on `run` and `recover` receives `assertActive("progress")` for bookkeeping, including the pre-admission checkpoint. Check worker ownership there. At dispatch, tool execution and final acceptance, `assertActive()` can also enforce application permission. A [task](tasks.md) using single-call progress checks the claim at spending-hook entry after the call ID is saved. Without a spending hook, the next check is at dispatch. Completed replay skips the guard.

With single-call progress the runtime checks ownership and permission immediately before calling the provider. If trace content capture is enabled, it also checks before exporting the request. A metadata trace can describe an attempted request even if dispatch stops. Providers that wait before sending must recheck any required permission after that wait.

After cancellation, one synchronous save may preserve the failure report. Check [spending](spending-records.md) separately: a saved result does not prove complete accounting.

See [timestamps](storage-schema.md#lifecycle-timestamps) and [storage upgrades](releases.md#0100) before changing deployed versions.
