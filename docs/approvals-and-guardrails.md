# Approvals And Guardrails

This document explains how OpenBox verdicts are enforced by the SDK and how guardrails behave in live runs.

## Verdicts

The SDK understands these primary verdicts:

| Verdict | Meaning | Runtime effect |
| --- | --- | --- |
| `allow` | continue normally | execution proceeds |
| `constrain` | continue with advisory constraints | execution proceeds and constraints remain available in the response |
| `require_approval` | human review required | execution suspends or polls for approval |
| `block` | operation must not continue | execution throws a stop-style error |
| `halt` | workflow or agent run must stop | execution throws a halt error |

Legacy action strings such as `continue`, `stop`, and `require-approval` are normalized into these verdicts.

## Enforcement Model

The SDK enforces verdicts at boundary events.

For governed activities:

1. `ActivityStarted` is evaluated first
2. input-side guardrail handling may apply
3. the underlying tool or step executes
4. `ActivityCompleted` is evaluated
5. output-side guardrail handling may apply
6. approval may be required on either side

For workflows and agents:

- `WorkflowStarted` can stop execution early
- `WorkflowCompleted` can still be evaluated for policy and telemetry
- `WorkflowFailed` records failure context

## Important Live-Run Behavior

In a standard OpenBox Core deployment, policy evaluates before guardrails for an event.

Operational consequence:

- if policy returns a non-`allow` verdict such as `require_approval`, `block`, or `halt`, guardrails for that event may not run
- if you are testing a guardrail live and it does not fire, inspect the policy verdict first

This is the most common reason a guardrail UI test passes while the live run still shows no guardrail result.

## Guardrail Input And Output Handling

OpenBox responses may contain `guardrails_result`.

The SDK uses it in two ways.

### Input Redaction

If the response for `ActivityStarted` includes:

- `guardrails_result.input_type = "activity_input"`
- `guardrails_result.redacted_input`

the SDK applies the redacted input before calling the underlying tool or step.

### Output Redaction

If the response for `ActivityCompleted` includes:

- `guardrails_result.input_type = "activity_output"`
- `guardrails_result.redacted_input`

the SDK applies that redacted output before returning it to the caller.

### Validation Failure

If `guardrails_result.validation_passed` is `false`, the SDK throws `GuardrailsValidationError`.

## Guardrail Field Selection Guidance

For live activity guardrails, match against `ActivityStarted` fields whenever possible.

Recommended field targets:

| Activity type | Field to check | Example use |
| --- | --- | --- |
| `writeFile` | `input.content` | banned content or PII in file contents |
| `writeFile` | `input.path` | path-based restrictions |
| `runCommand` | `input.command` | banned shell commands |

Important:

- agent prompts are emitted as `SignalReceived(user_input)`, not as `ActivityStarted`
- if your OpenBox deployment only evaluates guardrails on activity events, a `user_input` guardrail will not inspect agent prompts directly

## Human Approval Flow

The approval path depends on where execution is happening.

### Workflow-Backed Activity Execution

When a tool or step executes inside a workflow context and OpenBox returns `require_approval`:

- the SDK creates approval state
- the workflow suspends through Mastra suspend or resume behavior
- approval context is stored in the approval registry
- later resume paths emit `SignalReceived` and poll approval status
- a rejected or expired approval read at resume throws and closes the run with
  `WorkflowFailed`; a still-pending one throws `ApprovalPendingError` and the
  run stays open for another resume

This is the preferred path for long-running human review.

Every step execution (each `.foreach` or loop iteration, each retry) has its own
`activity_id`, so a verdict Core stored for one iteration is never reused for
another. The execution that resumes a suspension reuses the `activity_id` it
suspended with, which is stored in the suspend payload as
`openbox.activityId`. If a step declares a `suspendSchema`, keep
`openbox.activityId` in it (or allow unknown keys): otherwise a resume handled
by another process cannot find the approval and asks for it again.

### Non-Workflow Activity Execution

When there is no workflow suspend context available, the SDK polls approval inline.

The wait lasts as long as the approval itself:

- it ends when Core approves, rejects or expires the approval;
- the approval's lifetime is the verdict's `approval_expiration_time` (Core's
  default is 30 minutes, or the rule's approval timeout), updated by any poll
  that carries a newer one;
- if that time passes with no answer (for example while polls fail), the
  approval ends as expired (`ApprovalExpiredError`), never as allowed;
- `approvalMaxWaitMs` (`OPENBOX_APPROVAL_MAX_WAIT_MS`) sets an optional hard
  limit; when it runs out first, the SDK throws `ApprovalPendingError` saying
  the approval is still pending on the platform, and the operation does not run;
- only when Core reports no expiry at all does a 5-minute cap apply.

Polling starts after 2.5 seconds and backs off exponentially up to 15 seconds.

A hook inside a tool (an HTTP, database or `traced()` call) that gets
`require_approval` stops the call and the tool waits inline the same way. Once
a reviewer approves, the tool runs again and the approved call goes through
once, as Core's own grant for a hook approval covers only the approved
operation, once. Any other call in that rerun that gets `require_approval`
(or the same call made a second time) is not covered: the tool stops with
`ApprovalPendingError`. An allow that is not the answer to an approval (no
`approval_expiration_time`) does not let it through. Inside an activity whose
own `ActivityStarted` a human approved, a hook's `require_approval` is not
asked again, but a hook's `block` or `halt` still stops it.

## Approval Outcomes

While polling approval status:

- `allow` marks the activity approved and execution continues, also when the
  poll that reads it lands after the approval's expiry
- `block` or `halt` throws `ApprovalRejectedError`
- expired approval throws `ApprovalExpiredError`
- missing or temporary approval API failures retry with backoff until the
  approval expires or a wait limit runs out
- a Core refusal of the poll (HTTP 401, 402 or 403) ends the wait

## Output-Time Approval

If `ActivityCompleted` returns `require_approval`, the activity has already
run, so the approval can no longer gate it. The SDK logs a warning and returns
the output without waiting. Match the rule on `ActivityStarted` to gate the
activity.

## Agents, Workflows And Approval

A wrapped agent enforces its entry verdicts in order, before it calls a model
or a tool: `WorkflowStarted`, then the `user_input` signal (on
`generate()`/`stream()`), or the `resume` signal (on
`resumeGenerate()`/`resumeStream()`). A wrapped workflow does the same for its
`WorkflowStarted` (`run.start()`, `run.stream()`) and its resume signal, before
any step runs, and so does a tool called on its own, outside any agent or
workflow, for the `WorkflowStarted` of its one-call run.

- `block` or `halt` throws `GovernanceHaltError`.
- `require_approval` waits in place with the inline approval polling described
  above. Nothing runs while the approval is pending. An approval continues the
  same run; the event is not sent again, so no second approval is requested.
  A rejection throws `ApprovalRejectedError`, an expiry `ApprovalExpiredError`,
  and the agent never runs.
- With `hitlEnabled: false` nothing waits, so the agent, workflow or tool does
  not run and `ApprovalPendingError` is thrown. The same applies to a tool or
  step that gets `require_approval` on `ActivityStarted`.

Each entry event carries its own `activity_id`, which is what the approval poll
looks up. When `approvalMaxWaitMs` runs out on a resume signal's approval, the
run stays open; the next resume with the same resume data polls that same
approval again instead of sending a new signal, so the reviewer's decision on
it still counts. `resumeStream()` does not send `WorkflowStarted` again.

A run stopped at its entry is closed with a best-effort `WorkflowFailed`, so the
session ends (`blocked` after a BLOCK) instead of staying `pending`. A failed
close is logged and never replaces the original error.

### `agent_output` and approvals

The `agent_output` signal is sent after the agent produced its output. A
`require_approval` verdict on it can no longer gate anything: the SDK logs a
warning, keeps the output and does not wait or keep any pending approval state.
Core still records that approval. A policy on `SignalReceived` that should gate
the run must match `signal_name` `user_input` (or `resume`); a rule on
`signal_args` alone also matches `agent_output`, whose arguments repeat the
prompt as `goal`.

## Runtime Errors You Should Expect

| Error | Meaning |
| --- | --- |
| `GovernanceHaltError` | OpenBox returned a stop or halt verdict, or a fail-closed API failure was converted into a halt |
| `GuardrailsValidationError` | guardrail validation failed |
| `ApprovalPendingError` | approval is still pending or inline polling timed out |
| `ApprovalRejectedError` | approval explicitly rejected the activity |
| `ApprovalExpiredError` | approval expired before resolution |
| `GovernanceRefusalError` | OpenBox Core refused the request (HTTP 402 or `refusal: true`, e.g. evaluation quota reached); blocks under either `onApiError` policy |

## Production Recommendations

1. Keep approval policy focused on business boundary events.
2. Treat hook-triggered telemetry as internal by default.
3. When testing guardrails live, make sure policy returns `allow` for that event.
4. Use `ActivityStarted` field selectors for tool-input guardrails.
5. Do not rely on `SignalReceived(user_input)` guardrails unless your OpenBox deployment explicitly supports guardrails on signals.
