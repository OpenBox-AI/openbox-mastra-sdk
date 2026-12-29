# Changelog

All notable changes to `@openbox-ai/openbox-mastra-sdk` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- An evaluate response with a broken `verdict` (null, blank, not a string) blocks
  even when a valid v1.0 `action` sits beside it. The action used to win, so a
  corrupted BLOCK could run as ALLOW. `action` is read only when `verdict` is
  absent (PROD-926).
- A wrapped agent now enforces every entry verdict, in order, before it calls a
  model or a tool: `WorkflowStarted`, then the `user_input` signal (and the
  `resume` signal on resume). `require_approval` waits for the decision in
  place; approval continues the same run without re-sending the event, and
  rejection or expiry throws `ApprovalRejectedError` / `ApprovalExpiredError`.
  Before, these verdicts were ignored and the agent ran while the approval was
  pending (PROD-1247). With `hitlEnabled: false` the agent does not run and
  `ApprovalPendingError` is thrown. Entry events now carry an `activity_id` so
  their approval can be polled.
- A run stopped at its entry (BLOCK, HALT, a rejected or expired approval, a
  refusal) is closed with a best-effort `WorkflowFailed`, so Core ends the
  session (`blocked` after a BLOCK) instead of leaving it `pending`. A failed
  close never replaces the stop (PROD-1248).
- Wrapped workflows (`run.start`, `run.stream`, the resume signal) and a tool
  called on its own (its `WorkflowStarted`) follow the same entry rules: a
  `require_approval` waits before any step or tool runs, and a run stopped at
  its entry is closed with `WorkflowFailed` (PROD-1247, PROD-1248).
- With `hitlEnabled: false`, a tool or step that gets `require_approval` on
  `ActivityStarted` no longer runs: `ApprovalPendingError` (PROD-1247).
- The inline approval wait lasts as long as the approval: until Core approves,
  rejects or expires it, using the verdict's `approval_expiration_time` (new
  `GovernanceVerdictResponse.approvalExpirationTime`) and any newer one from a
  poll. Before, it gave up after a fixed 5 minutes while the approval stayed
  open. If the expiry passes with no answer the approval ends as expired, never
  allowed. The new `approvalMaxWaitMs` / `OPENBOX_APPROVAL_MAX_WAIT_MS` sets a
  hard limit that fails closed with `ApprovalPendingError` (still pending); the
  5-minute cap only applies when Core reports no expiry (PROD-1246).
- `require_approval` on the `agent_output` signal is logged at WARN and the
  output is kept: the output already exists, so the approval gates nothing.
- A deliberate Core refusal (HTTP 401, 402 or 403, or `refusal: true`) blocks
  every gating event whatever `onApiError` says, is never retried, and ends an
  approval wait. A 402 used to fail open. A 402 or `refusal: true` raises the
  new `GovernanceRefusalError` (Core's message, `refusalReason`, `httpStatus`,
  `upgradeUrl`); a 401/403 keeps the base SDK's auth error class (PROD-926).
- Evaluate outage retries stay inside `governanceTimeout`: the first attempt
  gets all of it, counted from its own request so a slow token or bootstrap
  never shortens it, and a retry only gets what a fast failure left. Before,
  each retry got a fresh full timeout. Every fail-open is now logged at ERROR
  (PROD-293). 408, 425 and 429 are no longer retried; they follow `onApiError`
  like any other 4xx. Every attempt of one evaluate sends the same
  `Idempotency-Key` and `X-Request-ID`, so Core replays its first verdict and
  meters the evaluate once; before, Core counted each attempt (PROD-293).
- Every error the client throws at an enforcing gate (agent, workflow and
  standalone-tool entries, `ActivityStarted`, started hooks) now blocks under
  either `onApiError` policy. Before, the gates failed closed only on a fixed
  list of error classes, so an Okta identity bootstrap that failed or was
  refused (for example 403 `agent_inactive`) let the operation run under the
  default `fail_open` (PROD-926; pre-existing).
- A 2xx evaluate answer without a known verdict (`{}`, `null`, `[]`, an unknown
  or padded verdict name, a body that is not JSON) blocks under every policy
  and is logged at ERROR. Before, it was read as ALLOW, even under
  `fail_closed` (PROD-926; pre-existing).
- An approval decided before its expiry is approved even when the poll that
  reads it lands after the expiry (PROD-1246).
- `run.stream()` stopped at its entry no longer leaves an unhandled promise
  rejection, which crashed Node by default, and `run.resumeStream()` no longer
  sends `WorkflowStarted` a second time, which asked for its approval twice
  (PROD-1247; pre-existing).
- A resume whose approval was still pending when `approvalMaxWaitMs` ran out
  polls that same approval on the next resume instead of opening a new one
  (PROD-1247).
- A tool or step approval found rejected or expired at resume now closes the
  run with `WorkflowFailed`, for workflows and agents (PROD-1248; pre-existing).
- Each workflow step execution (every `.foreach` or loop iteration, every
  retry) has its own `activity_id`. Before, all executions of a step in one run
  shared `<workflowId>:<stepId>`, and Core replays its stored verdict for a
  repeated `activity_id`, so a later iteration could get an earlier
  iteration's verdict. A resumed execution keeps the `activity_id` it suspended
  with (PROD-1247; pre-existing). A wrapped tool executed inside a wrapped
  step (or another wrapped tool) also gets its own `activity_id`; before, it
  reused the enclosing step's, so Core could answer the tool with the step's
  stored verdict and the tool's cleanup cleared the step's approval and abort
  state (pre-existing).
- A hook-level approval waited for inline now lets the tool run again once a
  reviewer approves it; before, the tool failed after the approval. The
  approval covers only the hook operation it was granted for, once (inline and
  on a workflow resume), like Core's span-level grant: another hook in the
  rerun that needs approval stops the tool with `ApprovalPendingError`. Inside
  an activity whose own `ActivityStarted` was approved a hook's `block` or
  `halt` now blocks; before, every hook verdict there was ignored (PROD-1247;
  pre-existing).

## [2.0.0] - 2026-11-17

### Breaking

- `new OpenBoxClient()` now validates its options through the base SDK. A
  malformed API key raises `OpenBoxAuthError`, and a non-HTTPS `apiUrl` raises
  `OpenBoxInsecureURLError`, at construction time rather than on first use.
- Secret config fields (`apiKey` and private keys) are non-enumerable, so a copy
  of the config (`{ ...config }`) and any log of that copy no longer carry
  them. Read them as properties (`config.apiKey`) when you need them.
- Remove `validate` and `OPENBOX_VALIDATE`. `withOpenBox()` and
  `initializeOpenBox()` now always authenticate before returning; mock Core
  servers must implement authentication.
- Delegate runtime authentication and errors to base SDK `^2.1.0`.
  Unsigned runtime auth rejections now raise `GovernanceAPIError`; signed and
  workload errors retain their specialized base SDK types. Approval auth
  failures throw instead of being returned as a pending `null` response.
- Use base SDK headers branded `openbox-mastra-typescript-v<version>`.
  Runtime shutdown closes injected clients as well as owned clients.

### Added

- IAM v3 `keycloak_workload` identity, `workloadPrivateKey`, and Okta v2 options,
  with explicit / `OPENBOX_MASTRA_*` / global environment precedence and blank
  environment fallback. `OPENBOX_URL` remains supported.
- One base client and token cache for startup, gates, approvals, hooks, and
  telemetry; metadata, refresh, transition-proof, and close helpers.
- `OpenBoxWorkloadAuthError` and related public identity/workload types.
- `activityTypeFormat` / `OPENBOX_ACTIVITY_TYPE_FORMAT` (`camelCase` default,
  or `original`) to send tool and step ids unchanged as `activity_type`. See
  "Activity types and policies" in `docs/configuration.md`.

### Fixed

- The base SDK's `OPENBOX_MASTRA_ON_API_ERROR` / `OPENBOX_ON_API_ERROR` and
  `*_TIMEOUT_SECONDS` variables now apply when Mastra's own
  `OPENBOX_GOVERNANCE_POLICY` / `OPENBOX_GOVERNANCE_TIMEOUT` are unset. Before,
  Mastra always passed its own defaults, so `OPENBOX_ON_API_ERROR=fail_closed`
  was silently ignored.

- A REQUIRE_APPROVAL on `ActivityCompleted` no longer suspends the workflow or
  waits inline. The tool already ran, so the request is logged and its output
  kept, matching the other OpenBox SDKs. Start-stage approvals are unchanged.
- An HTTP 413 from Core now triggers the smaller-payload retry again, including
  under `fail_closed`.
- The client is closed if telemetry setup fails after authentication succeeds.
- A tool called outside any workflow or agent run now opens and closes a run
  of its own (`WorkflowStarted` / `WorkflowCompleted` or `WorkflowFailed` on
  `tool:<id>`). Core rejects activity events for a run with no session
  (`SessionNotReady`), so these calls were failing open without governance.

### Security

- Fail closed at instrumentation gates on authentication/contract errors under
  `fail_open`; workload authentication never downgrades or replays a rejection.
- Exclude internal Core/Keycloak HTTP traffic from capture and recursion, and
  redact credentials in config/client JSON and Node inspection.
- Update OpenTelemetry and locked dependencies to patched releases, and move
  the test runner to Vitest 4 to remove the vulnerable Tinypool dependency.

## [1.0.0] - 2026-07-20

First stable release. Mastra's governance internals now delegate to the shared
`@openbox-ai/openbox-sdk` base SDK; this package keeps only its Mastra lifecycle
mapping and public API. The public export surface is **additive** (81 → 91
symbols, no removals or renames), but governance now **fails closed** in cases
where it previously failed open — see Security.

### Security

- **Fail closed on auth/signing rejection at the pre-operation governance gate.**
  A persistent `401`/`403` from `/governance/evaluate` was treated as an ordinary
  API failure and, under the default `fail_open` policy, silently returned no
  verdict — a governance bypass. Auth and signing errors now always throw
  (`OpenBoxAuthError` / `OpenBoxSigningError`) and are never subject to
  `fail_open`, regardless of the `onApiError` setting; they remain non-retryable.
  Completed-event telemetry stays fail-open (unchanged).

### Added

- `MastraFrameworkAdapter` — implements the base SDK's `FrameworkAdapter` seam —
  plus `MastraApprovalWaitOptions` / `MastraFrameworkAdapterOptions`.
- `parseApprovalDecision` client helper (strict approval-decision parsing).
- Six error classes/functions re-exported from base, not previously exposed:
  `ContractError`, `OpenBoxSigningError`, `GovernanceBlockedError`,
  `ApprovalTimeoutError`, `mapSigningError`, `extractGovernanceError`.
- `GovernanceVerdictResponse#toEvaluationResult()` instance method.
- The base SDK conformance kit now runs in-suite against the real
  `MastraFrameworkAdapter`.

### Changed

- **Delegate shared governance behavior to `@openbox-ai/openbox-sdk`:** Ed25519
  signing, canonical-string + identity-header construction, verdict/result
  parsing, the error hierarchy, config validation, and event-type wire strings
  are now sourced from the base SDK.
- `Verdict` and `WorkflowEventType` are now compatibility wrappers over base's
  verdict helpers and `EventType` (same values and byte-identical wire strings).
- Identity validation messages now come from base (same error *type*, new text):
  `"Invalid agent DID format…"` (was `"Invalid OpenBox agent DID…"`) and
  `"Invalid agent private key…"` (was `"Invalid OpenBox agent private key…"`).
- `workflow-span-buffer.ts` repoints its `Verdict` type import directly to base
  (type-only; not externally observable).

### Fixed

- **Empty-string verdict no longer resolves to `ALLOW`.** A response like
  `{ verdict: "", action: "stop" }` previously resolved to `ALLOW` because `??`
  did not fall through on the empty string. Parsing now delegates to base's
  `EvaluationResult.fromDict`, which prefers a non-empty `action`.
- **Strict approval-decision parsing at the human-approval trust boundary.**
  Polled approval decisions that are unknown or empty now map to *pending* and
  never to an implicit `ALLOW`, at all three poll call sites and inside the
  adapter.
- **Approval polling now carries the originating workflow/run/activity IDs.**
  Core's evaluate response does not echo these IDs; approval handling now threads
  the originating `ActivityContext` through instead of falling back to
  `result.raw`, which could poll with empty IDs.

### Notes

- Base SDK dependency is now installed from npm
  (`@openbox-ai/openbox-sdk-ts@^1.0.1`, aliased to the `@openbox-ai/openbox-sdk`
  import name); the previous local `file:` path is gone.
- Test suite grew to 195 tests (+48). See
  [`docs/migration-notes-base-sdk-delegation.md`](docs/migration-notes-base-sdk-delegation.md)
  for what moved, what stayed local, and per-surface rollback notes.

## [0.2.1] - 2026-06-30

### Changed

- Mastra multi-agent session grouping for governed agent, workflow, and tool
  events. When enabled, the SDK emits `multi_agent_session_id` across evaluation
  payloads so related child-agent runs group together in OpenBox.
- `multiAgent` configuration via `OPENBOX_MULTI_AGENT_ENABLED`,
  `OPENBOX_MULTI_AGENT_SESSION_ID`, and custom resolver support; when enabled
  without an explicit session id, the SDK defaults to `mas:<runId>`.

### Notes

- Added unit coverage for multi-agent configuration and resolver behavior.

## [0.2.0] - 2026-05-19

### Added

- **Agent DID identity:** Ed25519 request signing and identity headers on
  governance calls; the agent, tool, and workflow wrappers emit signed requests.
- Workflow wrapping support and a runnable quickstart example.

### Changed

- Refreshed dependencies for security scanning.

## [0.1.0] - 2026-03-29

Initial release — the OpenBox governance and observability SDK for Mastra.

### Added

- OpenTelemetry-based observability: buffered span capture, agent-run OTel
  correlation, and model / token / latency telemetry with normalized model IDs.
- Hook-level governance aligned with the OpenBox core flow (agent LLM hooks
  routed to spans; function-level hook governance).
- Human-in-the-loop (HITL) approvals with duplicate-approval prevention that
  preserves `ActivityCompleted` lifecycle events.
- Agent, activity, and workflow observability payloads; a guardrail-friendly
  activity input shape.
- Production hardening for long-running sessions.

[2.0.0]: https://github.com/OpenBox-AI/openbox-mastra-sdk/compare/1.0.0...v2.0.0
[1.0.0]: https://github.com/OpenBox-AI/openbox-mastra-sdk/compare/0.2.1...1.0.0
[0.2.1]: https://github.com/OpenBox-AI/openbox-mastra-sdk/compare/0.2.0...0.2.1
[0.2.0]: https://github.com/OpenBox-AI/openbox-mastra-sdk/compare/v0.1.0...0.2.0
[0.1.0]: https://github.com/OpenBox-AI/openbox-mastra-sdk/releases/tag/v0.1.0
