import type { WorkflowRunOutput } from "@mastra/core/stream";
import type { AnyWorkflow, Step, WorkflowResult } from "@mastra/core/workflows";

import { randomUUID } from "node:crypto";

import { takeSuspendedActivity } from "../governance/approval-registry.js";
import {
  checkPendingApprovalOnResume,
  closeStoppedRun,
  enforceEntryVerdict,
  enforceResumeEntry,
  executeGovernedActivity,
  serializeValue,
  type WorkflowSuspendContext
} from "../governance/activity-runtime.js";
import {
  getOpenBoxExecutionContext,
  mergeOpenBoxEventMetadata,
  runWithOpenBoxExecutionContext
} from "../governance/context.js";
import type { GovernanceVerdictResponse } from "../types/index.js";
import {
  ApprovalPendingError,
  GovernanceHaltError,
  Verdict,
  WorkflowEventType
} from "../types/index.js";
import { resolveOpenBoxActivityMetadata } from "./event-metadata.js";
import type { WrapToolOptions } from "./wrap-tool.js";

const OPENBOX_WRAPPED_WORKFLOW = Symbol.for("openbox.mastra.wrapWorkflow");
const OPENBOX_WRAPPED_STEP = Symbol.for("openbox.mastra.wrapWorkflow.step");

type WorkflowStep = Step<string, any, any, any, any, any, any, any> & {
  component?: string | undefined;
};

type WorkflowRunLike = Awaited<ReturnType<AnyWorkflow["createRun"]>>;

export function wrapWorkflow<TWorkflow>(workflow: TWorkflow, options: WrapToolOptions): TWorkflow {
  const baseWorkflow = workflow as AnyWorkflow & Record<PropertyKey, unknown> & {
    createRun: AnyWorkflow["createRun"];
    id: string;
    steps: Record<string, WorkflowStep>;
  };

  if (baseWorkflow[OPENBOX_WRAPPED_WORKFLOW]) {
    return workflow;
  }

  for (const step of Object.values(baseWorkflow.steps ?? {})) {
    if (
      step.component === "TOOL" ||
      ((step as unknown as Record<PropertyKey, unknown>)[OPENBOX_WRAPPED_STEP] ??
        false)
    ) {
      continue;
    }

    wrapStep(step, options);
  }

  const originalCreateRun = baseWorkflow.createRun.bind(baseWorkflow);

  baseWorkflow.createRun = (async (...args: Parameters<AnyWorkflow["createRun"]>) => {
    const run = (await originalCreateRun(...args)) as WorkflowRunLike;

    return wrapRun(run, baseWorkflow, options);
  }) as AnyWorkflow["createRun"];

  Object.defineProperty(baseWorkflow, OPENBOX_WRAPPED_WORKFLOW, {
    enumerable: false,
    value: true
  });

  return workflow;
}

function wrapStep(step: WorkflowStep, options: WrapToolOptions): void {
  const originalExecute = step.execute.bind(step);

  step.execute = (async params => {
    const executionContext = getOpenBoxExecutionContext();
    const workflowType = executionContext?.workflowType ?? params.workflowId;

    if (
      options.config.skipWorkflowTypes.has(workflowType) ||
      options.config.skipActivityTypes.has(step.id)
    ) {
      return originalExecute(params);
    }

    return executeGovernedActivity({
      dependencies: {
        client: options.client,
        config: options.config,
        spanProcessor: options.spanProcessor
      },
      execute: async governedInput => {
        return originalExecute({
          ...params,
          inputData: governedInput
        });
      },
      input: params.inputData,
      metadata: resolveOpenBoxActivityMetadata(step, params),
      runtimeContext: {
        workflow: {
          activityId: stepActivityId(params, step.id),
          runId: params.runId,
          setState: params.setState,
          state: params.state,
          suspend: params.suspend,
          workflowId: params.workflowId
        } satisfies WorkflowSuspendContext
      },
      type: step.id
    });
  }) as WorkflowStep["execute"];

  Object.defineProperty(step, OPENBOX_WRAPPED_STEP, {
    enumerable: false,
    value: true
  });
}

/**
 * The activity_id of one step execution. Every execution (a loop or
 * `.foreach` iteration, a retry) gets its own: Core replays its stored verdict
 * for a repeated workflow/run/activity_id, so a shared id would hand one
 * iteration's verdict to another. The execution that resumes a suspension
 * reuses the id it suspended with, which its approval is filed under.
 */
function stepActivityId(
  params: { resumeData?: unknown; runId: string; suspendData?: unknown; workflowId: string },
  stepId: string
): string {
  const resuming = params.resumeData !== undefined || params.suspendData !== undefined;
  const remembered = resuming ? takeSuspendedActivity(params.runId, stepId) : undefined;
  const suspended = (params.suspendData as { openbox?: { activityId?: unknown } } | undefined)
    ?.openbox?.activityId;

  return typeof suspended === "string" && suspended
    ? suspended
    : (remembered ?? `${params.workflowId}:${stepId}:${randomUUID()}`);
}

function wrapRun(
  run: WorkflowRunLike,
  workflow: AnyWorkflow & { id: string },
  options: WrapToolOptions
): WorkflowRunLike {
  const baseRun = run as WorkflowRunLike & Record<string, unknown>;
  const originalStart = run.start.bind(run);
  const originalResume = run.resume.bind(run);
  const originalStream = run.stream.bind(run);
  const originalResumeStream = run.resumeStream.bind(run);

  baseRun.start = (async (...args: Parameters<typeof run.start>) => {
    const [startArgs] = args;

    return executeWorkflowRun(
      {
        run,
        workflow,
        options
      },
      "start",
      async () => originalStart(...args),
      startArgs?.inputData
    );
  }) as typeof run.start;

  baseRun.resume = (async (...args: Parameters<typeof run.resume>) => {
    const [resumeArgs] = args;

    await handleResume(run, workflow, options, resumeArgs);

    return executeWorkflowRun(
      {
        run,
        workflow,
        options
      },
      "resume",
      async () => originalResume(...args)
    );
  }) as typeof run.resume;

  baseRun.stream = ((...args: Parameters<typeof run.stream>) => {
    const [streamArgs] = args;

    return executeWorkflowStream(
      {
        run,
        workflow,
        options
      },
      "start",
      async () => originalStream(...args),
      streamArgs?.inputData
    );
  }) as typeof run.stream;

  baseRun.resumeStream = ((...args: Parameters<typeof run.resumeStream>) => {
    const [resumeArgs] = args;

    const streamFactory = async () => {
      await handleResume(run, workflow, options, resumeArgs);

      return originalResumeStream(...args);
    };

    return executeWorkflowStream(
      {
        run,
        workflow,
        options
      },
      "resume",
      streamFactory
    );
  }) as typeof run.resumeStream;

  return run;
}

async function executeWorkflowRun(
  context: {
    options: WrapToolOptions;
    run: WorkflowRunLike;
    workflow: AnyWorkflow & { id: string };
  },
  phase: "resume" | "start",
  operation: () => Promise<WorkflowResult<any, any, any, any>>,
  inputData?: unknown
): Promise<WorkflowResult<any, any, any, any>> {
  const { options, run, workflow } = context;

  if (
    phase === "start" &&
    !options.config.skipWorkflowTypes.has(workflow.id) &&
    options.config.sendStartEvent
  ) {
    await enforceWorkflowStart(context);
  }

  return runWithOpenBoxExecutionContext(
    {
      runId: run.runId,
      source: "workflow",
      taskQueue: "mastra",
      workflowId: workflow.id,
      workflowType: workflow.id
    },
    async () => {
      try {
        const result = await operation();

        await finalizeWorkflowResult(context, result, inputData);
        return result;
      } catch (error) {
        await sendWorkflowFailure(context, error);
        throw error;
      }
    }
  );
}

function executeWorkflowStream(
  context: {
    options: WrapToolOptions;
    run: WorkflowRunLike;
    workflow: AnyWorkflow & { id: string };
  },
  phase: "resume" | "start",
  operation: () => Promise<WorkflowRunOutput<WorkflowResult<any, any, any, any>>>,
  inputData?: unknown
): WorkflowRunOutput<WorkflowResult<any, any, any, any>> {
  const { options, run, workflow } = context;
  const streamPromise = runWithOpenBoxExecutionContext(
    {
      runId: run.runId,
      source: "workflow",
      taskQueue: "mastra",
      workflowId: workflow.id,
      workflowType: workflow.id
    },
    async () => {
      // A resumed run already started: WorkflowStarted is sent once, on start.
      if (
        phase === "start" &&
        !options.config.skipWorkflowTypes.has(workflow.id) &&
        options.config.sendStartEvent
      ) {
        await enforceWorkflowStart(context);
      }

      return operation();
    }
  );
  const placeholder = Object.create(null) as WorkflowRunOutput<
    WorkflowResult<any, any, any, any>
  >;

  // A stop at the entry rejects streamPromise; the caller gets the error from
  // the proxy below, so this side branch only has to not leave it unhandled.
  streamPromise.then(
    output => {
      Object.assign(placeholder, output);

      void output.result
        .then(result => finalizeWorkflowResult(context, result, inputData))
        .catch(error => sendWorkflowFailure(context, error));
    },
    () => undefined
  );

  return new Proxy(placeholder, {
    get(_target, property, receiver) {
      if (property in placeholder) {
        return Reflect.get(placeholder, property, receiver);
      }

      return async (...args: unknown[]) => {
        const output = await streamPromise;
        const value = Reflect.get(output, property, receiver);

        if (typeof value === "function") {
          return Reflect.apply(value, output, args);
        }

        return value;
      };
    }
  });
}

/**
 * Send WorkflowStarted and enforce its verdict before any step runs (see
 * `enforceEntryVerdict`). A run stopped here is closed with WorkflowFailed.
 */
async function enforceWorkflowStart(context: {
  options: WrapToolOptions;
  run: WorkflowRunLike;
  workflow: AnyWorkflow & { id: string };
}): Promise<void> {
  const { options, run, workflow } = context;
  const activityId = randomUUID();

  try {
    const startVerdict = await evaluateWorkflowEvent(
      context,
      {
        activity_id: activityId,
        event_type: WorkflowEventType.WORKFLOW_STARTED,
        run_id: run.runId,
        task_queue: "mastra",
        workflow_id: workflow.id,
        workflow_type: workflow.id
      },
      true
    );

    await enforceEntryVerdict(startVerdict, {
      activityId,
      client: options.client,
      config: options.config,
      label: "Workflow",
      runId: run.runId,
      workflowId: workflow.id
    });
  } catch (error) {
    await closeStoppedRun(() => sendWorkflowFailure(context, error), run.runId);
    throw error;
  }
}

async function finalizeWorkflowResult(
  context: {
    options: WrapToolOptions;
    run: WorkflowRunLike;
    workflow: AnyWorkflow & { id: string };
  },
  result: WorkflowResult<any, any, any, any>,
  inputData?: unknown
): Promise<void> {
  if (result.status === "success") {
    const completedVerdict = await evaluateWorkflowEvent(context, {
      event_type: WorkflowEventType.WORKFLOW_COMPLETED,
      run_id: context.run.runId,
      workflow_id: context.workflow.id,
      workflow_output: serializeValue(result.result),
      workflow_type: context.workflow.id
    });

    if (completedVerdict && Verdict.shouldStop(completedVerdict.verdict)) {
      throw new GovernanceHaltError(
        completedVerdict.reason ?? "Workflow blocked by governance"
      );
    }
    return;
  }

  if (result.status === "failed" || result.status === "tripwire") {
    await sendWorkflowFailure(
      context,
      result.status === "failed"
        ? result.error
        : new Error("Workflow failed due to tripwire")
    );
    return;
  }

  void inputData;
}

async function sendWorkflowFailure(
  context: {
    options: WrapToolOptions;
    run: WorkflowRunLike;
    workflow: AnyWorkflow & { id: string };
  },
  error: unknown
): Promise<void> {
  await evaluateWorkflowEvent(context, {
    error: serializeError(error),
    event_type: WorkflowEventType.WORKFLOW_FAILED,
    run_id: context.run.runId,
    workflow_id: context.workflow.id,
    workflow_type: context.workflow.id
  });
}

/**
 * Gate a resume before any step runs: the resume signal (its verdict enforced
 * like any entry, an approval still pending from an earlier resume polled
 * again), then the tool or step approval the run suspended on. A run stopped
 * here is closed with WorkflowFailed; one still waiting for an approval
 * (`ApprovalPendingError`) stays open so it can be resumed again.
 */
async function handleResume(
  run: WorkflowRunLike,
  workflow: AnyWorkflow & { id: string },
  options: WrapToolOptions,
  resumeArgs: {
    forEachIndex?: number | undefined;
    label?: string | undefined;
    resumeData?: unknown;
    step?: string | string[] | unknown;
  } | undefined
): Promise<void> {
  const signalName = resumeArgs?.label ?? "resume";
  const context = { options, run, workflow };

  try {
    if (
      !options.config.skipWorkflowTypes.has(workflow.id) &&
      !options.config.skipSignals.has(signalName)
    ) {
      const signalArgs = serializeValue({
        forEachIndex: resumeArgs?.forEachIndex,
        resumeData: resumeArgs?.resumeData,
        step: resumeArgs?.step
      });

      await enforceResumeEntry(
        async activityId => {
          const verdict = await evaluateWorkflowEvent(
            context,
            {
              activity_id: activityId,
              event_type: WorkflowEventType.SIGNAL_RECEIVED,
              run_id: run.runId,
              signal_args: signalArgs,
              signal_name: signalName,
              task_queue: "mastra",
              workflow_id: workflow.id,
              workflow_type: workflow.id
            },
            true
          );

          if (verdict && Verdict.shouldStop(verdict.verdict)) {
            options.spanProcessor.setVerdict(
              workflow.id,
              verdict.verdict,
              verdict.reason,
              run.runId
            );
          }

          return verdict;
        },
        {
          client: options.client,
          config: options.config,
          label: "Workflow",
          runId: run.runId,
          signalArgs,
          workflowId: workflow.id
        }
      );
    }

    await checkPendingApprovalOnResume(options.client, run.runId);
  } catch (error) {
    if (!(error instanceof ApprovalPendingError)) {
      await closeStoppedRun(() => sendWorkflowFailure(context, error), run.runId);
    }
    throw error;
  }
}

async function evaluateWorkflowEvent(
  context: {
    options: WrapToolOptions;
    run: WorkflowRunLike;
    workflow: AnyWorkflow & { id: string };
  },
  payload: Record<string, unknown> & { event_type: WorkflowEventType },
  isGatingEvent = false
): Promise<GovernanceVerdictResponse | null> {
  if (context.options.config.skipWorkflowTypes.has(context.workflow.id)) {
    return null;
  }

  const metadata = mergeOpenBoxEventMetadata(
    undefined,
    getOpenBoxExecutionContext()?.metadata
  );

  try {
    return await context.options.client.evaluate({
      source: "workflow-telemetry",
      timestamp: new Date().toISOString(),
      ...(metadata ? { metadata } : {}),
      ...payload
    });
  } catch (error) {
    // WorkflowStarted and the resume signal (isGatingEvent=true) decide
    // whether the run proceeds. Under fail_open the client never throws for an
    // outage (it returns null), so anything thrown here is a refusal, a
    // contract violation or a credential failure: it blocks under every
    // policy. WorkflowCompleted/WorkflowFailed (isGatingEvent=false) fire after
    // the run finished: they follow onApiError, and a fail-open is logged at
    // ERROR.
    if (isGatingEvent) {
      throw error;
    }

    if (context.options.config.onApiError === "fail_closed") {
      return {
        action: "stop",
        alignmentScore: undefined,
        approvalId: undefined,
        behavioralViolations: undefined,
        constraints: undefined,
        governanceEventId: undefined,
        guardrailsResult: undefined,
        metadata: undefined,
        policyId: undefined,
        reason: `Governance API error: ${
          error instanceof Error ? error.message : String(error)
        }`,
        riskScore: 0,
        trustTier: undefined,
        verdict: Verdict.HALT
      } as GovernanceVerdictResponse;
    }

    console.error(
      `[openbox-sdk] OpenBox governance unavailable — ${payload.event_type} allowed ` +
        "without policy evaluation (fail_open): " +
        (error instanceof Error ? error.message : String(error))
    );
    return null;
  }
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
