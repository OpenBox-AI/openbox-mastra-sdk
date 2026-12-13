import { randomUUID } from "node:crypto";

import { trace } from "@opentelemetry/api";
import type { ToolExecutionContext } from "@mastra/core/tools";

import {
  parseApprovalDecision,
  type ApprovalPollResponse,
  type OpenBoxClient
} from "../client/index.js";
import {
  resolveOpenBoxMultiAgentSessionId,
  type OpenBoxConfig
} from "../config/index.js";
import { MastraFrameworkAdapter } from "../mastra/framework-adapter.js";
import type { OpenBoxSpanProcessor } from "../span/index.js";
import {
  ApprovalExpiredError,
  ApprovalPendingError,
  ApprovalRejectedError,
  GovernanceVerdictResponse,
  GovernanceHaltError,
  GuardrailsValidationError,
  Verdict,
  WorkflowEventType,
  WorkflowSpanBuffer
} from "../types/index.js";
import {
  getOpenBoxExecutionContext,
  mergeOpenBoxEventMetadata,
  runWithOpenBoxExecutionContext
} from "./context.js";
import {
  clearActivityApproval,
  clearPendingApproval,
  getPendingApproval,
  grantHookApproval,
  isActivityApproved,
  markActivityApproved,
  rememberSuspendedActivity,
  setPendingApproval,
  takeHookApprovalRequest
} from "./approval-registry.js";

export interface WorkflowSuspendContext {
  /** This step execution's activity_id (unique per execution, reused on resume). */
  activityId?: string | undefined;
  runId: string;
  setState: (state: unknown) => void | Promise<void>;
  state: unknown;
  suspend: (
    payload: unknown,
    options?: Record<string, unknown>
  ) => unknown | Promise<unknown>;
  workflowId: string;
}

export interface ToolExecutionContextLike {
  agent?: ToolExecutionContext["agent"];
  requestContext?: ToolExecutionContext["requestContext"];
  workflow?: WorkflowSuspendContext | undefined;
}

export interface ActivityRuntimeDependencies {
  client: OpenBoxClient;
  config: OpenBoxConfig;
  spanProcessor: OpenBoxSpanProcessor;
}

export interface GovernedActivityOptions<TInput, TOutput> {
  dependencies: ActivityRuntimeDependencies;
  execute: (input: TInput) => Promise<TOutput>;
  input: TInput;
  metadata?: Record<string, unknown> | undefined;
  runtimeContext: ToolExecutionContextLike;
  type: string;
}

export async function executeGovernedActivity<TInput, TOutput>(
  options: GovernedActivityOptions<TInput, TOutput>
): Promise<TOutput | undefined> {
  const { dependencies, runtimeContext, type } = options;

  if (!isStandaloneToolCall(runtimeContext)) {
    return executeGovernedActivityInRun(options);
  }

  // A tool called directly, outside any workflow or agent run, has no run of
  // its own. Core opens a session on WorkflowStarted and rejects activity
  // events for a run it has no session for (SessionNotReady), so open and
  // close a run around the call, as the workflow and agent wrappers do.
  const workflowId = `tool:${type}`;
  const runContext = {
    runId: runtimeContext.agent?.toolCallId ?? randomUUID(),
    source: "tool" as const,
    taskQueue: "mastra",
    workflowId,
    workflowType: workflowId
  };
  const runFields = {
    run_id: runContext.runId,
    task_queue: runContext.taskQueue,
    workflow_id: runContext.workflowId,
    workflow_type: runContext.workflowType
  };

  if (dependencies.config.sendStartEvent) {
    const activityId = randomUUID();

    try {
      const startVerdict = await evaluateActivityEvent(
        dependencies,
        {
          activity_id: activityId,
          event_type: WorkflowEventType.WORKFLOW_STARTED,
          ...runFields
        },
        true
      );

      await enforceEntryVerdict(startVerdict, {
        activityId,
        client: dependencies.client,
        config: dependencies.config,
        label: "Tool",
        runId: runContext.runId,
        workflowId
      });
    } catch (error) {
      await closeStoppedRun(
        () =>
          evaluateActivityEvent(dependencies, {
            error: serializeError(error),
            event_type: WorkflowEventType.WORKFLOW_FAILED,
            ...runFields
          }),
        runContext.runId
      );
      throw error;
    }
  }

  let output: TOutput | undefined;

  try {
    output = await runWithOpenBoxExecutionContext(runContext, () =>
      executeGovernedActivityInRun(options)
    );
  } catch (error) {
    await evaluateActivityEvent(dependencies, {
      error: serializeError(error),
      event_type: WorkflowEventType.WORKFLOW_FAILED,
      ...runFields
    });
    throw error;
  }

  await evaluateActivityEvent(dependencies, {
    event_type: WorkflowEventType.WORKFLOW_COMPLETED,
    workflow_output: serializeValue(output),
    ...runFields
  });

  return output;
}

function isStandaloneToolCall(runtimeContext: ToolExecutionContextLike): boolean {
  const activeContext = getOpenBoxExecutionContext();

  return !(
    runtimeContext.workflow?.workflowId ??
    runtimeContext.workflow?.runId ??
    activeContext?.workflowId ??
    activeContext?.runId
  );
}

async function executeGovernedActivityInRun<TInput, TOutput>({
  dependencies,
  execute,
  input,
  metadata: configuredMetadata,
  runtimeContext,
  type
}: GovernedActivityOptions<TInput, TOutput>): Promise<TOutput | undefined> {
  const descriptor = resolveActivityDescriptor(
    type,
    runtimeContext,
    dependencies.config.activityTypeFormat
  );
  const multiAgentSessionId = resolveOpenBoxMultiAgentSessionId(
    dependencies.config,
    {
      runId: descriptor.runId,
      workflowId: descriptor.workflowId,
      workflowType: descriptor.workflowType
    }
  );
  const eventMetadata = mergeOpenBoxEventMetadata(
    getOpenBoxExecutionContext()?.metadata,
    configuredMetadata
  );
  const startedInputForEvent = appendGoalToActivityInput(
    serializeActivityInputForStartEvent(input),
    descriptor.goal
  );
  let inputForExecution = cloneValue(input);

  ensureSpanBuffer(descriptor, dependencies.spanProcessor);
  dependencies.spanProcessor.clearActivityAbort(
    descriptor.workflowId,
    descriptor.activityId
  );
  dependencies.spanProcessor.clearHaltRequested(
    descriptor.workflowId,
    descriptor.activityId
  );
  dependencies.spanProcessor.setActivityContext(
    descriptor.workflowId,
    descriptor.activityId,
    {
      activity_id: descriptor.activityId,
      activity_input: startedInputForEvent,
      activity_type: descriptor.activityType,
      attempt: descriptor.attempt,
      ...(descriptor.goal ? { goal: descriptor.goal } : {}),
      ...(eventMetadata ? { metadata: eventMetadata } : {}),
      ...(multiAgentSessionId
        ? { multi_agent_session_id: multiAgentSessionId }
        : {}),
      run_id: descriptor.runId,
      task_queue: descriptor.taskQueue,
      workflow_id: descriptor.workflowId,
      workflow_type: descriptor.workflowType
    }
  );

  const startVerdict = dependencies.config.sendActivityStartEvent
    ? await evaluateActivityEvent(
        dependencies,
        {
          activity_id: descriptor.activityId,
          activity_input: startedInputForEvent,
          activity_type: descriptor.activityType,
          attempt: descriptor.attempt,
          event_type: WorkflowEventType.ACTIVITY_STARTED,
          ...(descriptor.goal ? { goal: descriptor.goal } : {}),
          ...(eventMetadata ? { metadata: eventMetadata } : {}),
          run_id: descriptor.runId,
          task_queue: descriptor.taskQueue,
          workflow_id: descriptor.workflowId,
          workflow_type: descriptor.workflowType
        },
        true
      )
    : null;

  applyStopVerdict(startVerdict);
  assertGuardrailsValid(startVerdict, "Guardrails validation failed");

  if (
    startVerdict?.guardrailsResult?.inputType === "activity_input" &&
    startVerdict.guardrailsResult.redactedInput !== undefined
  ) {
    const normalizedRedactedInput = normalizeRedactedActivityInput(
      inputForExecution,
      startVerdict.guardrailsResult.redactedInput
    );
    inputForExecution = applyRedaction(
      inputForExecution,
      normalizedRedactedInput
    ) as TInput;
  }

  // With HITL off nothing waits for the approval, so the tool must not run.
  if (
    !dependencies.config.hitlEnabled &&
    Verdict.requiresApproval(startVerdict?.verdict ?? Verdict.ALLOW)
  ) {
    throw approvalNotAwaitedError(
      `tool ${descriptor.activityType}`,
      startVerdict?.reason
    );
  }

  if (
    dependencies.config.hitlEnabled &&
    Verdict.requiresApproval(startVerdict?.verdict ?? Verdict.ALLOW)
  ) {
    const approvalPayload = {
      openbox: {
        activityId: descriptor.activityId,
        activityType: descriptor.activityType,
        approvalId: startVerdict?.approvalId,
        reason: startVerdict?.reason,
        requestedAt: rfc3339Now(),
        runId: descriptor.runId,
        workflowId: descriptor.workflowId,
        workflowType: descriptor.workflowType
      }
    };

    setPendingApproval({
      activityId: descriptor.activityId,
      activityType: descriptor.activityType,
      approvalId: startVerdict?.approvalId,
      requestedAt: approvalPayload.openbox.requestedAt,
      runId: descriptor.runId,
      workflowId: descriptor.workflowId,
      workflowType: descriptor.workflowType
    });

    const workflowSuspend = runtimeContext.workflow?.suspend;

    if (workflowSuspend) {
      rememberSuspendedActivity(descriptor.runId, type, descriptor.activityId);
      return (await workflowSuspend(approvalPayload)) as TOutput | undefined;
    }

    await waitForApprovalInline(
      dependencies,
      descriptor,
      startVerdict?.reason,
      startVerdict?.approvalExpirationTime
    );
  }

  return runWithOpenBoxExecutionContext(
    {
      activityId: descriptor.activityId,
      activityType: descriptor.activityType,
      attempt: descriptor.attempt,
      goal: descriptor.goal,
        runId: descriptor.runId,
        source: "tool",
        taskQueue: descriptor.taskQueue,
        ...(eventMetadata ? { metadata: eventMetadata } : {}),
        workflowId: descriptor.workflowId,
      workflowType: descriptor.workflowType
    },
    async () => {
      let error: Record<string, unknown> | undefined;
      let haltReason: string | undefined;
      let output: TOutput | undefined;
      const activityStartMs = Date.now();

      const runActivity = () =>
        trace
          .getTracer("openbox.mastra")
          .startActiveSpan(`activity.${descriptor.activityType}`, async activeSpan => {
            activeSpan.setAttribute("openbox.workflow_id", descriptor.workflowId);
            activeSpan.setAttribute("openbox.activity_id", descriptor.activityId);
            activeSpan.setAttribute("openbox.run_id", descriptor.runId);
            dependencies.spanProcessor.registerTrace(
              activeSpan.spanContext().traceId,
              descriptor.workflowId,
              descriptor.activityId,
              descriptor.runId
            );

            try {
              return await execute(inputForExecution);
            } finally {
              activeSpan.end();
            }
          });

      try {
        try {
          output = await runActivity();
        } catch (caughtError) {
          // A hook inside the activity asked for approval (ApprovalPendingError).
          if (
            !(caughtError instanceof ApprovalPendingError) ||
            !dependencies.config.hitlEnabled
          ) {
            throw caughtError;
          }

          // The approval covers that hook only. With no hook request recorded
          // for this activity (a nested activity's own error) nothing waits.
          const hookKey = takeHookApprovalRequest(
            descriptor.runId,
            descriptor.activityId
          );

          if (hookKey === undefined) {
            throw caughtError;
          }

          const approvalPayload = {
            openbox: {
              activityId: descriptor.activityId,
              activityType: descriptor.activityType,
              approvalId: undefined,
              reason: caughtError.message,
              requestedAt: rfc3339Now(),
              runId: descriptor.runId,
              workflowId: descriptor.workflowId,
              workflowType: descriptor.workflowType
            }
          };

          setPendingApproval({
            activityId: descriptor.activityId,
            activityType: descriptor.activityType,
            approvalId: undefined,
            hookKey,
            requestedAt: approvalPayload.openbox.requestedAt,
            runId: descriptor.runId,
            workflowId: descriptor.workflowId,
            workflowType: descriptor.workflowType
          });

          const workflowSuspend = runtimeContext.workflow?.suspend;

          if (workflowSuspend) {
            rememberSuspendedActivity(descriptor.runId, type, descriptor.activityId);
            return (await workflowSuspend(approvalPayload)) as TOutput | undefined;
          }

          const approval = await waitForApprovalInline(
            dependencies,
            descriptor,
            caughtError.message,
            undefined,
            hookKey
          );

          // Run the activity once more only on a decided approval. An allow
          // without `approval_expiration_time` is the activity's own verdict
          // (Core looks the approval up by activity_id), not an answer to the
          // hook's request, so it must not let the operation through.
          if (typeof approval.approval_expiration_time !== "string") {
            throw new ApprovalPendingError(
              `Approval for activity ${descriptor.activityType} was not decided on the ` +
                "OpenBox platform (the answer carries no approval_expiration_time); " +
                `failing closed, the operation did not run. ${caughtError.message}`
            );
          }

          // Approved: on the rerun only the hook that asked is let through,
          // once. Any other hook that needs approval fails closed (its poll would
          // read this same activity_id), and a hook BLOCK or HALT still blocks.
          dependencies.spanProcessor.clearActivityAbort(
            descriptor.workflowId,
            descriptor.activityId
          );
          output = await runActivity();
        }
      } catch (caughtError) {
        error = serializeError(caughtError);
        throw caughtError;
      } finally {
        try {
          const wasAborted = dependencies.spanProcessor.getActivityAbort(
            descriptor.workflowId,
            descriptor.activityId
          );
          const activityEndMs = Date.now();
          const durationMs = Math.max(0, activityEndMs - activityStartMs);

          const alreadyApproved = isActivityApproved(
            descriptor.runId,
            descriptor.activityId
          );

          if (!wasAborted) {
            const completedInputForEvent = appendGoalToActivityInput(
              serializeActivityInputForCompletedEvent(inputForExecution),
              descriptor.goal
            );
            const completedActivityTypePayload =
              dependencies.config.hitlEnabled ? {} : { activity_type: descriptor.activityType };
            const completedVerdict = await evaluateActivityEvent(dependencies, {
              activity_id: descriptor.activityId,
              activity_input: completedInputForEvent,
              activity_output: serializeValue(output),
              ...completedActivityTypePayload,
              attempt: descriptor.attempt,
              duration_ms: durationMs,
              end_time: activityEndMs,
              error,
              event_type: WorkflowEventType.ACTIVITY_COMPLETED,
              ...(descriptor.goal ? { goal: descriptor.goal } : {}),
              ...(eventMetadata ? { metadata: eventMetadata } : {}),
              run_id: descriptor.runId,
              span_count: 0,
              start_time: activityStartMs,
              status: error ? "failed" : "completed",
              task_queue: descriptor.taskQueue,
              workflow_id: descriptor.workflowId,
              workflow_type: descriptor.workflowType
            });

            applyStopVerdict(completedVerdict);
            assertGuardrailsValid(
              completedVerdict,
              "Guardrails output validation failed"
            );

            if (
              completedVerdict?.guardrailsResult?.inputType === "activity_output" &&
              completedVerdict.guardrailsResult.redactedInput !== undefined
            ) {
              output = applyRedaction(
                output,
                completedVerdict.guardrailsResult.redactedInput
              ) as TOutput;
            }

            if (
              Verdict.requiresApproval(completedVerdict?.verdict ?? Verdict.ALLOW) &&
              !alreadyApproved &&
              !isActivityApproved(descriptor.runId, descriptor.activityId)
            ) {
              // The activity already ran: an approval can no longer gate it,
              // and waiting (suspending the workflow, or polling inline) only
              // stalls the run until someone approves by hand. Log it and keep
              // the output — the same behavior as the other OpenBox SDKs.
              console.warn(
                `[openbox-sdk] REQUIRE_APPROVAL returned after activity ${descriptor.activityType} ` +
                  "completed; continuing without waiting. Match the rule on ActivityStarted to " +
                  "gate the activity." +
                  (completedVerdict?.reason ? ` Reason: ${completedVerdict.reason}` : "")
              );
            }
          }

          haltReason = dependencies.spanProcessor.getHaltRequested(
            descriptor.workflowId,
            descriptor.activityId
          );
        } finally {
          dependencies.spanProcessor.clearActivityAbort(
            descriptor.workflowId,
            descriptor.activityId
          );
          dependencies.spanProcessor.clearHaltRequested(
            descriptor.workflowId,
            descriptor.activityId
          );
          dependencies.spanProcessor.clearActivityContext(
            descriptor.workflowId,
            descriptor.activityId
          );
          clearActivityApproval(descriptor.runId, descriptor.activityId);
        }
      }

      if (haltReason) {
        throw new GovernanceHaltError(`Governance blocked: ${haltReason}`);
      }

      return output;
    }
  );
}

const inflightInlineApprovalWaits = new Map<string, Promise<ApprovalPollResponse>>();

/**
 * Enforce the verdict of a run's entry event (WorkflowStarted, or the signal
 * that starts or resumes the run) before the run does anything. BLOCK/HALT
 * throw `GovernanceHaltError`. REQUIRE_APPROVAL waits here with the inline
 * approval poll, so nothing runs while it is pending; an approval lets the run
 * continue, a rejection throws `ApprovalRejectedError` and an expiry
 * `ApprovalExpiredError`. With `hitlEnabled: false` nothing waits, so it fails
 * closed with `ApprovalPendingError`. The entry event must have carried
 * `activityId`: Core's approval poll looks the approval up by it.
 */
export async function enforceEntryVerdict(
  verdict: GovernanceVerdictResponse | null,
  entry: {
    activityId: string;
    client: OpenBoxClient;
    config: Pick<OpenBoxConfig, "approvalMaxWaitMs" | "hitlEnabled">;
    /** "Agent", "Workflow" or "Tool", for the error messages. */
    label: string;
    runId: string;
    workflowId: string;
  }
): Promise<void> {
  if (!verdict) {
    return;
  }

  if (Verdict.shouldStop(verdict.verdict)) {
    throw new GovernanceHaltError(
      verdict.reason ?? `${entry.label} blocked by governance`
    );
  }

  if (!Verdict.requiresApproval(verdict.verdict)) {
    return;
  }

  if (!entry.config.hitlEnabled) {
    throw approvalNotAwaitedError(
      `${entry.label.toLowerCase()} ${entry.workflowId}`,
      verdict.reason
    );
  }

  await new MastraFrameworkAdapter({ client: entry.client }).waitForApproval(
    entry.workflowId,
    entry.runId,
    entry.activityId,
    verdict.reason,
    { timeoutMs: entry.config.approvalMaxWaitMs },
    verdict.approvalExpirationTime
  );
}

/** REQUIRE_APPROVAL while `hitlEnabled` is false: nothing waits, so nothing runs. */
export function approvalNotAwaitedError(
  subject: string,
  reason: string | undefined
): ApprovalPendingError {
  return new ApprovalPendingError(
    `Approval required before ${subject} can run, and hitlEnabled is false, ` +
      "so the SDK does not wait for it" +
      (reason ? `: ${reason}` : "")
  );
}

/**
 * Close a run stopped at its entry with WorkflowFailed (`send`), so Core ends
 * the session (`blocked` after a BLOCK) instead of leaving it pending. Best
 * effort: a failed send is logged and never replaces the stop.
 */
export async function closeStoppedRun(
  send: () => Promise<unknown>,
  runId: string
): Promise<void> {
  try {
    await send();
  } catch (closeError) {
    console.warn(
      `[openbox-sdk] Could not close the stopped run ${runId}: ` +
        (closeError instanceof Error ? closeError.message : String(closeError))
    );
  }
}

/**
 * A resume approval still pending when the wait limit ran out, kept per run so
 * the next resume polls that same approval (same activity_id) instead of
 * sending a new signal that opens a second one. Reused only for the same
 * signal arguments: other resume data needs its own review.
 * ponytail: in-process only; a resume in another process sends a new signal.
 */
const keptResumeApprovals = new Map<
  string,
  { activityId: string; argsKey: string; verdict: GovernanceVerdictResponse }
>();

/**
 * Send a resume signal (`send`, with the activity_id to use) and enforce its
 * verdict like any entry (`enforceEntryVerdict`), or wait again on the
 * approval an earlier resume of this run left pending.
 */
export async function enforceResumeEntry(
  send: (activityId: string) => Promise<GovernanceVerdictResponse | null>,
  entry: Omit<Parameters<typeof enforceEntryVerdict>[1], "activityId"> & {
    signalArgs: unknown;
  }
): Promise<void> {
  const argsKey = JSON.stringify(entry.signalArgs ?? null);
  const kept = keptResumeApprovals.get(entry.runId);
  keptResumeApprovals.delete(entry.runId);
  const reuse = kept?.argsKey === argsKey ? kept : undefined;
  const activityId = reuse?.activityId ?? randomUUID();
  const verdict = reuse?.verdict ?? (await send(activityId));

  try {
    await enforceEntryVerdict(verdict, { ...entry, activityId });
  } catch (error) {
    // The wait limit ran out: the approval is still open on the platform.
    if (
      error instanceof ApprovalPendingError &&
      entry.config.hitlEnabled &&
      verdict
    ) {
      keptResumeApprovals.set(entry.runId, { activityId, argsKey, verdict });
    }
    throw error;
  }
}

/**
 * At resume, poll once for the tool or step approval the run suspended on.
 * Approved: the activity is marked approved. Rejected or expired: throws, and
 * the caller closes the run. Still pending, or the poll failed:
 * `ApprovalPendingError`, and the run stays open for another resume.
 */
export async function checkPendingApprovalOnResume(
  client: OpenBoxClient,
  runId: string
): Promise<void> {
  const pending = getPendingApproval(runId);

  if (!pending) {
    return;
  }

  const approval = await client.pollApproval({
    activityId: pending.activityId,
    runId: pending.runId,
    workflowId: pending.workflowId
  });

  if (!approval) {
    throw new ApprovalPendingError("Failed to check approval status, retrying...");
  }

  // Strict decision parsing at the human-approval trust boundary; the
  // decision is read before `expired` (an approval granted in time stays
  // approved when it is read after its expiry).
  const verdict = parseApprovalDecision(approval);

  if (verdict === Verdict.ALLOW) {
    approve(pending.runId, pending.activityId, pending.hookKey);
    clearPendingApproval(runId);
    return;
  }

  if (approval.expired) {
    clearPendingApproval(runId);
    throw new ApprovalExpiredError(
      `Approval expired for activity ${pending.activityType}`
    );
  }

  if (verdict !== null && Verdict.shouldStop(verdict)) {
    clearPendingApproval(runId);
    throw new ApprovalRejectedError(
      `Activity rejected: ${String(approval.reason ?? "Activity rejected")}`
    );
  }

  throw new ApprovalPendingError(
    `Awaiting approval for activity ${pending.activityType}`
  );
}

/**
 * Inline (non-suspending) approval wait, used when the caller has no
 * `workflow.suspend()` available. The actual poll-until-decided loop is
 * `MastraFrameworkAdapter.waitForApproval` (`../mastra/framework-adapter.js`)
 * — base's `FrameworkAdapter` seam, per phase-06 "wire wrappers to base
 * runtime". This wrapper keeps two Mastra-specific concerns the generic
 * adapter does not know about: de-duplicating concurrent waits for the same
 * run+activity, and the approval-registry side effects (mark-approved /
 * clear-pending), timed identically to the pre-migration implementation —
 * `clearPendingApproval` fires on resolution (allow) and on a terminal
 * rejection/expiry, but deliberately NOT on a timeout (`ApprovalPendingError`)
 * so a still-outstanding approval remains discoverable by a future resume.
 */
async function waitForApprovalInline(
  dependencies: ActivityRuntimeDependencies,
  descriptor: ReturnType<typeof resolveActivityDescriptor>,
  reason: string | undefined,
  expiresAt?: string,
  hookKey?: string
): Promise<ApprovalPollResponse> {
  const inflightKey = `${descriptor.runId}::${descriptor.activityId}`;
  const existingWait = inflightInlineApprovalWaits.get(inflightKey);

  if (existingWait) {
    return existingWait;
  }

  const waitPromise = (async () => {
    const adapter = new MastraFrameworkAdapter({ client: dependencies.client });

    try {
      const approval = await adapter.waitForApproval(
        descriptor.workflowId,
        descriptor.runId,
        descriptor.activityId,
        reason,
        { timeoutMs: dependencies.config.approvalMaxWaitMs },
        expiresAt
      );
      approve(descriptor.runId, descriptor.activityId, hookKey);
      clearPendingApproval(descriptor.runId);
      return approval;
    } catch (error) {
      if (
        error instanceof ApprovalExpiredError ||
        error instanceof ApprovalRejectedError
      ) {
        clearPendingApproval(descriptor.runId);
      }

      throw error;
    }
  })();

  inflightInlineApprovalWaits.set(inflightKey, waitPromise);

  try {
    return await waitPromise;
  } finally {
    inflightInlineApprovalWaits.delete(inflightKey);
  }
}

/**
 * Record an approval: a hook's covers that hook's operation once; one the
 * activity's own ActivityStarted asked for covers the whole activity.
 */
function approve(runId: string, activityId: string, hookKey: string | undefined): void {
  if (hookKey === undefined) {
    markActivityApproved(runId, activityId);
  } else {
    grantHookApproval(runId, activityId, hookKey);
  }
}

export function serializeValue(value: unknown): unknown {
  if (value == null) {
    return value;
  }

  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("utf8");
  }

  if (Array.isArray(value)) {
    return value.map(item => serializeValue(item));
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        serializeValue(entry)
      ])
    );
  }

  return String(value);
}

export function normalizeSpansForGovernance(
  spans: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return spans.map(span => normalizeSpanForGovernance(span));
}

function serializeActivityInputForStartEvent(value: unknown): unknown {
  const serialized = serializeValue(value);

  if (serialized == null) {
    return [];
  }

  return serialized;
}

// Guardrails need direct field access on ActivityStarted payloads, while the
// current AGE service still expects ActivityCompleted.activity_input as a list.
function serializeActivityInputForCompletedEvent(value: unknown): unknown[] {
  const serialized = serializeValue(value);

  if (serialized == null) {
    return [];
  }

  return Array.isArray(serialized) ? serialized : [serialized];
}

export function appendGoalToActivityInput(
  activityInput: unknown,
  goal: string | undefined
): unknown {
  if (!goal || goal.trim().length === 0) {
    return activityInput;
  }

  const trimmedGoal = goal.trim();

  if (trimmedGoal.length === 0) {
    return activityInput;
  }

  if (Array.isArray(activityInput)) {
    const inputItems = activityInput as unknown[];

    if (inputItems.length === 0) {
      return [{ goal: trimmedGoal }];
    }

    const [first, ...rest] = inputItems;

    if (first && typeof first === "object" && !Array.isArray(first)) {
      const firstRecord = first as Record<string, unknown>;
      const existingGoal = firstRecord.goal;

      if (typeof existingGoal === "string" && existingGoal.trim().length > 0) {
        return inputItems;
      }

      return [{ ...firstRecord, goal: trimmedGoal }, ...rest];
    }

    return [...inputItems, { goal: trimmedGoal }];
  }

  if (activityInput === undefined || activityInput === null) {
    return [{ goal: trimmedGoal }];
  }

  if (activityInput && typeof activityInput === "object") {
    const activityRecord = activityInput as Record<string, unknown>;
    const existingGoal = activityRecord.goal;

    if (typeof existingGoal === "string" && existingGoal.trim().length > 0) {
      return activityInput;
    }

    return {
      ...activityRecord,
      goal: trimmedGoal
    };
  }

  return [activityInput, { goal: trimmedGoal }];
}

function normalizeRedactedActivityInput(
  originalInput: unknown,
  redactedInput: unknown
): unknown {
  // Governance services may return activity_input redaction in list form.
  // For single-argument tools/steps, unwrap list->value so execution shape is preserved.
  if (!Array.isArray(originalInput) && Array.isArray(redactedInput)) {
    if (redactedInput.length === 0) {
      return redactedInput;
    }

    if (redactedInput.length === 1) {
      return redactedInput[0];
    }
  }

  return redactedInput;
}

export function applyRedaction(original: unknown, redacted: unknown): unknown {
  if (
    original &&
    redacted &&
    typeof original === "object" &&
    typeof redacted === "object" &&
    !Array.isArray(original) &&
    !Array.isArray(redacted)
  ) {
    const updated: Record<string, unknown> = {
      ...(original as Record<string, unknown>)
    };

    for (const [key, value] of Object.entries(redacted as Record<string, unknown>)) {
      updated[key] = applyRedaction(
        (original as Record<string, unknown>)[key],
        value
      );
    }

    return updated;
  }

  if (Array.isArray(redacted)) {
    return redacted.map((value, index) =>
      applyRedaction(Array.isArray(original) ? original[index] : undefined, value)
    );
  }

  return cloneValue(redacted);
}

function cloneValue<T>(value: T): T {
  if (value === undefined) {
    return value;
  }

  return structuredClone(value);
}

function rfc3339Now(): string {
  return new Date().toISOString();
}

function resolveActivityDescriptor(
  type: string,
  runtimeContext: ToolExecutionContextLike,
  activityTypeFormat: OpenBoxConfig["activityTypeFormat"] = "camelCase"
): {
  activityId: string;
  activityType: string;
  attempt: number;
  goal?: string;
  runId: string;
  taskQueue: string;
  workflowId: string;
  workflowType: string;
} {
  const normalizedType =
    activityTypeFormat === "original" ? type.trim() || "activity" : normalizeActivityType(type);
  const activeContext = getOpenBoxExecutionContext();
  const runId =
    runtimeContext.workflow?.runId ??
    activeContext?.runId ??
    runtimeContext.agent?.toolCallId ??
    randomUUID();
  const workflowId =
    runtimeContext.workflow?.workflowId ??
    activeContext?.workflowId ??
    `tool:${type}`;
  const workflowType = activeContext?.workflowType ?? workflowId;
  // The active context's activityId belongs to the enclosing activity (a step
  // or tool this one runs inside). Core replays a stored verdict by
  // activity_id, so a nested activity inheriting it would get that verdict
  // and share its approval and abort state: it gets its own id instead.
  const activityId =
    runtimeContext.agent?.toolCallId ??
    runtimeContext.workflow?.activityId ??
    (activeContext?.activityId
      ? `${activeContext.activityId}:${type}:${randomUUID()}`
      : `${workflowId}:${type}`);

  return {
    activityId,
    activityType: normalizedType,
    attempt: activeContext?.attempt ?? 1,
    ...(activeContext?.goal ? { goal: activeContext.goal } : {}),
    runId,
    taskQueue: activeContext?.taskQueue ?? "mastra",
    workflowId,
    workflowType
  };
}

function normalizeActivityType(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "activity";
  }

  if (/^[a-z][A-Za-z0-9]*$/.test(trimmed)) {
    return trimmed;
  }

  const tokens = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(token => token.toLowerCase());

  if (tokens.length === 0) {
    return "activity";
  }

  const [first, ...rest] = tokens;
  return `${first}${rest
    .map(token => token.charAt(0).toUpperCase() + token.slice(1))
    .join("")}`;
}

async function evaluateActivityEvent(
  dependencies: ActivityRuntimeDependencies,
  payload: Record<string, unknown> & {
    event_type: WorkflowEventType;
  },
  isGatingEvent = false
): Promise<GovernanceVerdictResponse | null> {
  const body = {
    source: "workflow-telemetry",
    timestamp: rfc3339Now(),
    ...withMultiAgentSessionId(dependencies.config, payload)
  };

  try {
    return await dependencies.client.evaluate(body);
  } catch (error) {
    // A gating event (isGatingEvent=true) decides whether the operation runs.
    // Under fail_open the client never throws for an outage (it returns null),
    // so anything thrown here is a refusal, a contract violation or a
    // credential failure: it blocks under every policy. ACTIVITY_COMPLETED
    // (isGatingEvent=false) fires after the operation already ran — telemetry
    // only — and follows onApiError; a fail-open is logged at ERROR.
    if (isGatingEvent) {
      throw error;
    }

    if (dependencies.config.onApiError === "fail_closed") {
      return new GovernanceVerdictResponse({
        reason: `Governance API error: ${
          error instanceof Error ? error.message : String(error)
        }`,
        verdict: Verdict.HALT
      });
    }

    console.error(
      `[openbox-sdk] OpenBox governance unavailable — ${payload.event_type} allowed ` +
        "without policy evaluation (fail_open): " +
        (error instanceof Error ? error.message : String(error))
    );
    return null;
  }
}

function withMultiAgentSessionId<T extends Record<string, unknown> & {
  event_type: WorkflowEventType;
}>(
  config: OpenBoxConfig,
  payload: T
): T {
  if (getPayloadString(payload, "multi_agent_session_id")) {
    return payload;
  }

  const runId = getPayloadString(payload, "run_id");
  const workflowId = getPayloadString(payload, "workflow_id");
  const workflowType = getPayloadString(payload, "workflow_type");

  if (!runId || !workflowId || !workflowType) {
    return payload;
  }

  const multiAgentSessionId = resolveOpenBoxMultiAgentSessionId(config, {
    runId,
    workflowId,
    workflowType
  });

  if (!multiAgentSessionId) {
    return payload;
  }

  return {
    ...payload,
    multi_agent_session_id: multiAgentSessionId
  };
}

function getPayloadString(
  payload: Record<string, unknown>,
  field: string
): string | undefined {
  const value = payload[field];

  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function applyStopVerdict(
  verdict: GovernanceVerdictResponse | null
): void {
  if (verdict && Verdict.shouldStop(verdict.verdict)) {
    throw new GovernanceHaltError(
      `Governance blocked: ${verdict.reason ?? "No reason provided"}`
    );
  }
}

function assertGuardrailsValid(
  verdict: GovernanceVerdictResponse | null,
  fallbackMessage: string
): void {
  if (!verdict?.guardrailsResult || verdict.guardrailsResult.validationPassed) {
    return;
  }

  const reasons = verdict.guardrailsResult.getReasonStrings();
  const reason = reasons.length > 0 ? reasons.join("; ") : fallbackMessage;

  // Base's `GuardrailsValidationError` constructor takes `string[] | null`
  // and joins internally; `[reason].join("; ") === reason` reproduces the
  // exact original single-string message.
  throw new GuardrailsValidationError([reason]);
}

function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      message: error.message,
      type: error.name
    };
  }

  return {
    message: String(error),
    type: typeof error
  };
}

function ensureSpanBuffer(
  descriptor: {
    runId: string;
    taskQueue: string;
    workflowId: string;
    workflowType: string;
  },
  spanProcessor: OpenBoxSpanProcessor
): void {
  const existing = spanProcessor.getBuffer(
    descriptor.workflowId,
    descriptor.runId
  );

  if (!existing || existing.runId !== descriptor.runId) {
    spanProcessor.registerWorkflow(
      descriptor.workflowId,
      new WorkflowSpanBuffer({
        runId: descriptor.runId,
        taskQueue: descriptor.taskQueue,
        workflowId: descriptor.workflowId,
        workflowType: descriptor.workflowType
      })
    );
  }
}

function normalizeSpanForGovernance(
  span: Record<string, unknown>
): Record<string, unknown> {
  const attributes = asRecord(span.attributes);
  const normalizedAttributes = {
    ...attributes
  };
  const urlFull = toStringOrUndefined(normalizedAttributes["url.full"]);

  if (!toStringOrUndefined(normalizedAttributes["http.url"]) && urlFull) {
    normalizedAttributes["http.url"] = urlFull;
  }

  const normalized: Record<string, unknown> = {
    attributes: normalizedAttributes,
    end_time: toFiniteNumber(span.end_time ?? span.endTime),
    events: normalizeSpanEvents(span.events),
    name: toStringOrUndefined(span.name),
    span_id: toStringOrUndefined(span.span_id ?? span.spanId),
    start_time: toFiniteNumber(span.start_time ?? span.startTime),
    trace_id: toStringOrUndefined(span.trace_id ?? span.traceId)
  };
  const parentSpanId = toStringOrUndefined(
    span.parent_span_id ?? span.parentSpanId
  );
  const kind = toStringOrUndefined(span.kind);
  const durationNs =
    toFiniteNumber(span.duration_ns ?? span.durationNs) ??
    calculateDurationNs(normalized.start_time, normalized.end_time);
  const status = normalizeSpanStatus(span.status);
  const requestHeaders = toStringRecord(
    span.request_headers ?? span.requestHeaders
  );
  const responseHeaders = toStringRecord(
    span.response_headers ?? span.responseHeaders
  );
  const requestBody = toStringOrUndefined(span.request_body ?? span.requestBody);
  const responseBody = toStringOrUndefined(span.response_body ?? span.responseBody);
  const semanticType = toStringOrUndefined(
    span.semantic_type ?? span.semanticType
  );

  if (parentSpanId) {
    normalized.parent_span_id = parentSpanId;
  }

  if (kind) {
    normalized.kind = kind;
  }

  if (durationNs !== undefined) {
    normalized.duration_ns = durationNs;
  }

  if (status) {
    normalized.status = status;
  }

  if (requestHeaders) {
    normalized.request_headers = requestHeaders;
  }

  if (responseHeaders) {
    normalized.response_headers = responseHeaders;
  }

  if (requestBody !== undefined) {
    normalized.request_body = requestBody;
  }

  if (responseBody !== undefined) {
    normalized.response_body = responseBody;
  }

  if (semanticType) {
    normalized.semantic_type = semanticType;
  }

  return normalized;
}

function calculateDurationNs(
  startTime: unknown,
  endTime: unknown
): number | undefined {
  if (typeof startTime !== "number" || typeof endTime !== "number") {
    return undefined;
  }

  return Math.max(0, endTime - startTime);
}

function normalizeSpanEvents(events: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(events)) {
    return [];
  }

  return events.map(event => {
    const eventRecord = asRecord(event);

    return {
      attributes: asRecord(eventRecord.attributes),
      name: toStringOrUndefined(eventRecord.name) ?? "",
      timestamp: toFiniteNumber(eventRecord.timestamp) ?? 0
    };
  });
}

function normalizeSpanStatus(
  status: unknown
): Record<string, unknown> | undefined {
  const statusRecord = asRecord(status);
  const code = toStringOrUndefined(statusRecord.code);
  const description = toStringOrUndefined(statusRecord.description);

  if (!code && !description) {
    return undefined;
  }

  return {
    ...(code ? { code } : {}),
    ...(description ? { description } : {})
  };
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toStringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as Record<string, unknown>;
}

function toStringRecord(
  value: unknown
): Record<string, string> | undefined {
  const record = asRecord(value);

  if (Object.keys(record).length === 0) {
    return undefined;
  }

  const serialized = Object.fromEntries(
    Object.entries(record).flatMap(([key, entry]) =>
      typeof entry === "string" ? ([[key, entry]] as const) : []
    )
  );

  return Object.keys(serialized).length > 0 ? serialized : undefined;
}
