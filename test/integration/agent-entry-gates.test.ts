import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import {
  ApprovalExpiredError,
  ApprovalPendingError,
  ApprovalRejectedError,
  GovernanceHaltError,
  GovernanceRefusalError,
  MastraFrameworkAdapter,
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  wrapAgent,
  wrapTool
} from "../../src/index.js";
import {
  startOpenBoxServer,
  type OpenBoxServerHandlers,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

const EVALUATE = "/api/v1/governance/evaluate";
const APPROVAL = "/api/v1/governance/approval";
const PAST = "2020-01-01T00:00:00+00:00";

let server: OpenBoxTestServer | undefined;

beforeEach(() => {
  // Same poll loop, shorter pauses, so a test waits milliseconds, not seconds.
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call(this) below
  const realWait = MastraFrameworkAdapter.prototype.waitForApproval;
  vi.spyOn(
    MastraFrameworkAdapter.prototype,
    "waitForApproval"
  ).mockImplementation(function (
    this: MastraFrameworkAdapter,
    workflowId,
    runId,
    activityId,
    reason
  ) {
    return realWait.call(this, workflowId, runId, activityId, reason, {
      initialPollIntervalMs: 5,
      maxPollIntervalMs: 10,
      timeoutMs: 5_000
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

/** An agent whose one model turn calls a governed tool; counts tool runs. */
async function governedAgent(
  handlers: OpenBoxServerHandlers,
  configOverrides: Record<string, unknown> = {}
) {
  server = await startOpenBoxServer(handlers);
  const config = parseOpenBoxConfig({
    apiKey: "obx_test_entry_gates",
    apiUrl: server.url,
    ...configOverrides
  });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    evaluateMaxRetries: 2,
    evaluateRetryBaseDelayMs: 0,
    onApiError: config.onApiError,
    timeoutSeconds: config.governanceTimeout
  });
  const options = { client, config, spanProcessor: new OpenBoxSpanProcessor() };
  const toolRuns = { count: 0 };
  const tool = wrapTool(
    createTool({
      description: "Look up a customer",
      id: "lookup-customer",
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      async execute() {
        toolRuns.count += 1;
        return { ok: true };
      }
    }),
    options
  );
  const generate = vi.fn(async (_messages?: unknown, _options?: unknown) => {
    await tool.execute?.({ id: "c-1" }, {
      agent: {
        suspend: async (payload: unknown) => payload,
        toolCallId: "tool-call-1"
      }
    } as never);
    return { finishReason: "stop", text: "done" };
  });
  const agent = wrapAgent(
    { generate, id: "entry-agent", name: "Entry Agent" },
    options
  );
  return { agent, generate, server, toolRuns };
}

function evaluated(target: OpenBoxTestServer) {
  return target.requests
    .filter((r) => r.pathname === EVALUATE)
    .map((r) => r.body);
}

function polls(target: OpenBoxTestServer) {
  return target.requests
    .filter((r) => r.pathname === APPROVAL)
    .map((r) => r.body);
}

function onUserInput(
  verdict: Record<string, unknown>
): (body: Record<string, unknown>) => Record<string, unknown> {
  return (body) =>
    body.event_type === "SignalReceived" && body.signal_name === "user_input"
      ? verdict
      : { verdict: "allow" };
}

describe("agent entry: REQUIRE_APPROVAL on the user_input SignalReceived", () => {
  it("runs nothing while the approval is pending, then runs the tool once after approval", async () => {
    let pendingPolls = 0;
    let toolRanWhilePending = false;
    const {
      agent,
      server: core,
      toolRuns
    } = await governedAgent({
      evaluate: onUserInput({
        verdict: "require_approval",
        reason: "needs review"
      }),
      approval() {
        if (pendingPolls < 3) {
          pendingPolls += 1;
          toolRanWhilePending ||= toolRuns.count > 0;
          return { verdict: "require_approval" };
        }
        return { verdict: "allow" };
      }
    });

    await expect(
      agent.generate("look up c-1", { runId: "run-approve" })
    ).resolves.toMatchObject({
      text: "done"
    });

    // The run waited for the decision: 3 pending polls, then the approval.
    expect(polls(core)).toHaveLength(4);
    expect(toolRanWhilePending).toBe(false);
    expect(toolRuns.count).toBe(1);
    const events = evaluated(core);
    const userInput = events.filter((e) => e.signal_name === "user_input");
    // Approval continues the same run: the prompt is sent once, so Core opens one approval.
    expect(userInput).toHaveLength(1);
    expect(userInput[0]).toMatchObject({
      run_id: "run-approve",
      workflow_id: "agent:entry-agent"
    });
    expect(userInput[0]?.activity_id).toEqual(expect.any(String));
    for (const poll of polls(core)) {
      expect(poll).toMatchObject({
        activity_id: userInput[0]?.activity_id,
        run_id: "run-approve",
        workflow_id: "agent:entry-agent"
      });
    }
    expect(events.map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "SignalReceived",
      "ActivityStarted",
      "ActivityCompleted",
      "SignalReceived",
      "WorkflowCompleted"
    ]);
  });

  it("throws ApprovalRejectedError on rejection; the tool never runs and the run is closed", async () => {
    const {
      agent,
      generate,
      server: core,
      toolRuns
    } = await governedAgent({
      evaluate: onUserInput({ verdict: "require_approval" }),
      approval: () => ({ verdict: "block", reason: "rejected by reviewer" })
    });

    await expect(
      agent.generate("look up c-1", { runId: "run-reject" })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(generate).not.toHaveBeenCalled();
    expect(toolRuns.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "SignalReceived",
      "WorkflowFailed"
    ]);
  });

  it("throws ApprovalExpiredError when the approval expires; the tool never runs", async () => {
    const { agent, generate, toolRuns } = await governedAgent({
      evaluate: onUserInput({ verdict: "require_approval" }),
      approval: () => ({
        verdict: "require_approval",
        approval_expiration_time: PAST
      })
    });

    await expect(
      agent.generate("look up c-1", { runId: "run-expire" })
    ).rejects.toBeInstanceOf(ApprovalExpiredError);

    expect(generate).not.toHaveBeenCalled();
    expect(toolRuns.count).toBe(0);
  });

  it("waits on a REQUIRE_APPROVAL WorkflowStarted before sending the prompt", async () => {
    const {
      agent,
      server: core,
      toolRuns
    } = await governedAgent({
      evaluate: (body) =>
        body.event_type === "WorkflowStarted"
          ? { verdict: "require_approval" }
          : { verdict: "allow" },
      approval: () => ({ verdict: "halt", reason: "not today" })
    });

    await expect(
      agent.generate("look up c-1", { runId: "run-start-approval" })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(toolRuns.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "WorkflowFailed"
    ]);
    expect(polls(core)[0]?.activity_id).toBe(evaluated(core)[0]?.activity_id);
  });

  it("does not run the agent when hitlEnabled is false, because nothing waits for the approval", async () => {
    const {
      agent,
      generate,
      server: core
    } = await governedAgent(
      { evaluate: onUserInput({ verdict: "require_approval" }) },
      { hitlEnabled: false }
    );

    await expect(
      agent.generate("look up c-1", { runId: "run-no-hitl" })
    ).rejects.toBeInstanceOf(ApprovalPendingError);

    expect(generate).not.toHaveBeenCalled();
    expect(polls(core)).toHaveLength(0);
  });

  it("ends the wait on a refused approval poll instead of polling on", async () => {
    const {
      agent,
      generate,
      server: core
    } = await governedAgent({
      evaluate: onUserInput({ verdict: "require_approval" }),
      approval: () => ({
        body: {
          code: 402,
          message: "evaluation limit reached",
          refusal: true,
          refusal_reason: "EVALUATION_CAP_REACHED"
        },
        statusCode: 402
      })
    });

    await expect(
      agent.generate("look up c-1", { runId: "run-poll-refused" })
    ).rejects.toBeInstanceOf(GovernanceRefusalError);

    expect(generate).not.toHaveBeenCalled();
    expect(polls(core)).toHaveLength(1);
  });
});

describe("agent entry: a stop closes the run with WorkflowFailed", () => {
  it("sends WorkflowFailed after a BLOCK on the user_input signal, so Core can mark the session blocked", async () => {
    const {
      agent,
      generate,
      server: core
    } = await governedAgent({
      evaluate: onUserInput({ verdict: "block", reason: "blocked marker" })
    });

    await expect(
      agent.generate("marker", { runId: "run-block" })
    ).rejects.toBeInstanceOf(GovernanceHaltError);

    expect(generate).not.toHaveBeenCalled();
    const events = evaluated(core);
    expect(events.map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "SignalReceived",
      "WorkflowFailed"
    ]);
    expect(events[2]).toMatchObject({
      error: { message: "blocked marker", type: "GovernanceHaltError" },
      run_id: "run-block",
      workflow_id: "agent:entry-agent"
    });
  });

  it("still raises the stop when the WorkflowFailed send itself fails", async () => {
    const { agent, server: core } = await governedAgent({
      evaluate: (body) =>
        body.event_type === "WorkflowStarted"
          ? { verdict: "halt", reason: "halted at start" }
          : { body: { code: 500, message: "boom" }, statusCode: 500 }
    });

    await expect(
      agent.generate("hello", { runId: "run-close-fails" })
    ).rejects.toThrow("halted at start");

    expect(evaluated(core).map((e) => e.event_type)).toContain(
      "WorkflowFailed"
    );
  });
});

describe("agent entry: Core refusals and outages", () => {
  it.each([
    [
      402,
      {
        code: 402,
        message: "evaluation limit reached (1000/1000 this month).",
        refusal: true,
        refusal_reason: "EVALUATION_CAP_REACHED",
        error: "quota_exceeded",
        current: 1000,
        limit: 1000,
        upgrade_url: "https://platform.openbox.ai/billing"
      }
    ],
    [
      503,
      {
        code: 503,
        message: "licence check failed",
        refusal: true,
        refusal_reason: "LICENSE_INVALID"
      }
    ]
  ])(
    "blocks on a %s refusal under fail_open, without a retry",
    async (statusCode, body) => {
      const {
        agent,
        generate,
        server: core
      } = await governedAgent({
        evaluate: () => ({ body, statusCode })
      });

      const run = agent.generate("hello", {
        runId: `run-refused-${statusCode}`
      });

      await expect(run).rejects.toBeInstanceOf(GovernanceRefusalError);
      await run.catch((error: GovernanceRefusalError) => {
        expect(error.httpStatus).toBe(statusCode);
        expect(error.refusalReason).toBe(body.refusal_reason);
        expect(error.message).toContain(body.message);
        expect(error.upgradeUrl).toBe(
          (body as { upgrade_url?: string }).upgrade_url ?? null
        );
      });
      expect(generate).not.toHaveBeenCalled();
      expect(
        evaluated(core).filter((e) => e.event_type === "WorkflowStarted")
      ).toHaveLength(1);
    }
  );
});

describe("agent_output: REQUIRE_APPROVAL after the output exists", () => {
  it("logs loudly, keeps the output and leaves no approval wait behind", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { agent, server: core } = await governedAgent({
      evaluate: (body) =>
        body.signal_name === "agent_output"
          ? { verdict: "require_approval", reason: "review output" }
          : { verdict: "allow" }
    });

    await expect(
      agent.generate("hello", { runId: "run-output-approval" })
    ).resolves.toMatchObject({
      text: "done"
    });

    expect(polls(core)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "REQUIRE_APPROVAL returned for the agent_output signal"
      )
    );
  });
});
