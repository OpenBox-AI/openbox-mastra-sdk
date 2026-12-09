import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

import {
  ApprovalPendingError,
  ApprovalRejectedError,
  GovernanceHaltError,
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  wrapTool,
  wrapWorkflow
} from "../../src/index.js";
import { useFastApprovalPolls } from "../helpers/fast-approval-polls.js";
import {
  startOpenBoxServer,
  type OpenBoxServerHandlers,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

const EVALUATE = "/api/v1/governance/evaluate";
const APPROVAL = "/api/v1/governance/approval";

let server: OpenBoxTestServer | undefined;

beforeEach(() => {
  useFastApprovalPolls();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

async function governance(
  handlers: OpenBoxServerHandlers,
  configOverrides: Record<string, unknown> = {}
) {
  server = await startOpenBoxServer(handlers);
  const config = parseOpenBoxConfig({
    apiKey: "obx_test_run_entry_gates",
    apiUrl: server.url,
    ...configOverrides
  });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    onApiError: config.onApiError,
    timeoutSeconds: config.governanceTimeout
  });
  return {
    core: server,
    options: { client, config, spanProcessor: new OpenBoxSpanProcessor() }
  };
}

function evaluated(core: OpenBoxTestServer) {
  return core.requests
    .filter((r) => r.pathname === EVALUATE)
    .map((r) => r.body);
}

function polls(core: OpenBoxTestServer) {
  return core.requests
    .filter((r) => r.pathname === APPROVAL)
    .map((r) => r.body);
}

/** A wrapped one-step workflow; counts step executions. */
function oneStepWorkflow(
  options: Awaited<ReturnType<typeof governance>>["options"]
) {
  const steps = { count: 0 };
  const step = createStep({
    execute: async ({ inputData }) => {
      steps.count += 1;
      return { result: inputData.value.toUpperCase() };
    },
    id: "gated-step",
    inputSchema: z.object({ value: z.string() }),
    outputSchema: z.object({ result: z.string() }),
    resumeSchema: z.object({ approved: z.boolean() }).optional(),
    suspendSchema: z
      .object({
        openbox: z.object({
          approvalId: z.string().optional(),
          runId: z.string(),
          workflowId: z.string()
        })
      })
      .optional()
  });
  const workflow = wrapWorkflow(
    createWorkflow({
      id: "gated-workflow",
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({ result: z.string() })
    })
      .then(step)
      .commit(),
    options
  );
  const mastra = new Mastra({
    storage: new InMemoryStore(),
    workflows: { gated: workflow }
  });
  return { mastra, steps };
}

/** A wrapped tool called on its own, outside any agent or workflow run. */
function standaloneTool(
  options: Awaited<ReturnType<typeof governance>>["options"]
) {
  const runs = { count: 0 };
  const tool = wrapTool(
    createTool({
      description: "Delete a record",
      id: "delete-record",
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      async execute() {
        runs.count += 1;
        return { ok: true };
      }
    }),
    options
  );
  return { runs, tool };
}

const onStart =
  (verdict: Record<string, unknown>) => (body: Record<string, unknown>) =>
    body.event_type === "WorkflowStarted" ? verdict : { verdict: "allow" };

describe("wrapped workflow start", () => {
  it("runs no step while a WorkflowStarted approval is pending, then runs once after approval", async () => {
    let pendingPolls = 0;
    let stepRanWhilePending = false;
    const { core, options } = await governance({
      evaluate: onStart({ verdict: "require_approval" }),
      approval() {
        if (pendingPolls < 2) {
          pendingPolls += 1;
          stepRanWhilePending ||= steps.count > 0;
          return { verdict: "require_approval" };
        }
        return { verdict: "allow" };
      }
    });
    const { mastra, steps } = oneStepWorkflow(options);
    const run = await mastra.getWorkflow("gated").createRun();

    const result = await run.start({ inputData: { value: "hi" } });

    expect(polls(core)).toHaveLength(3);
    expect(stepRanWhilePending).toBe(false);
    expect(result.status).toBe("success");
    expect(steps.count).toBe(1);
    const started = evaluated(core).filter(
      (e) => e.event_type === "WorkflowStarted"
    );
    expect(started).toHaveLength(1);
    expect(
      polls(core).every((p) => p.activity_id === started[0]?.activity_id)
    ).toBe(true);
  });

  it("throws ApprovalRejectedError on rejection, runs no step and closes the run", async () => {
    const { core, options } = await governance({
      evaluate: onStart({ verdict: "require_approval" }),
      approval: () => ({ verdict: "block", reason: "no" })
    });
    const { mastra, steps } = oneStepWorkflow(options);
    const run = await mastra.getWorkflow("gated").createRun();

    await expect(
      run.start({ inputData: { value: "hi" } })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(steps.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "WorkflowFailed"
    ]);
  });

  it("sends WorkflowFailed after a BLOCK on WorkflowStarted", async () => {
    const { core, options } = await governance({
      evaluate: onStart({ verdict: "block", reason: "blocked workflow" })
    });
    const { mastra, steps } = oneStepWorkflow(options);
    const run = await mastra.getWorkflow("gated").createRun();

    await expect(
      run.start({ inputData: { value: "hi" } })
    ).rejects.toBeInstanceOf(GovernanceHaltError);

    expect(steps.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "WorkflowFailed"
    ]);
    expect(evaluated(core)[1]).toMatchObject({
      error: { message: "blocked workflow" },
      run_id: run.runId
    });
  });

  it("does not run when hitlEnabled is false", async () => {
    const { core, options } = await governance(
      { evaluate: onStart({ verdict: "require_approval" }) },
      { hitlEnabled: false }
    );
    const { mastra, steps } = oneStepWorkflow(options);
    const run = await mastra.getWorkflow("gated").createRun();

    await expect(
      run.start({ inputData: { value: "hi" } })
    ).rejects.toBeInstanceOf(ApprovalPendingError);

    expect(steps.count).toBe(0);
    expect(polls(core)).toHaveLength(0);
  });
});

describe("wrapped workflow resume", () => {
  it("waits on a REQUIRE_APPROVAL resume signal; a rejection stops the run before the step", async () => {
    let stepStarts = 0;
    const { core, options } = await governance({
      evaluate(body) {
        if (body.event_type === "ActivityStarted" && stepStarts++ === 0) {
          return { verdict: "require_approval", reason: "review the step" };
        }
        if (body.event_type === "SignalReceived") {
          return { verdict: "require_approval", reason: "review the resume" };
        }
        return { verdict: "allow" };
      },
      approval: (body) =>
        body.activity_id === resumeActivityId()
          ? { verdict: "halt", reason: "resume rejected" }
          : { verdict: "require_approval" }
    });
    const resumeActivityId = () =>
      evaluated(core).find((e) => e.event_type === "SignalReceived")
        ?.activity_id;
    const { mastra, steps } = oneStepWorkflow(options);
    const run = await mastra.getWorkflow("gated").createRun();
    const first = await run.start({ inputData: { value: "hi" } });
    expect(first.status).toBe("suspended");

    await expect(
      run.resume({ resumeData: { approved: true }, step: "gated-step" })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(steps.count).toBe(0);
    expect(polls(core).map((p) => p.activity_id)).toContain(resumeActivityId());
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "ActivityStarted",
      "SignalReceived",
      "WorkflowFailed"
    ]);
  });
});

describe("standalone tool run", () => {
  it("runs the tool only after its WorkflowStarted approval, once", async () => {
    let pendingPolls = 0;
    let ranWhilePending = false;
    const { core, options } = await governance({
      evaluate: onStart({ verdict: "require_approval" }),
      approval() {
        if (pendingPolls < 2) {
          pendingPolls += 1;
          ranWhilePending ||= runs.count > 0;
          return { verdict: "require_approval" };
        }
        return { verdict: "allow" };
      }
    });
    const { runs, tool } = standaloneTool(options);

    await expect(tool.execute?.({ id: "r-1" }, {})).resolves.toEqual({
      ok: true
    });

    expect(polls(core)).toHaveLength(3);
    expect(ranWhilePending).toBe(false);
    expect(runs.count).toBe(1);
  });

  it("sends WorkflowFailed after a BLOCK on its WorkflowStarted", async () => {
    const { core, options } = await governance({
      evaluate: onStart({ verdict: "block", reason: "no deletes" })
    });
    const { runs, tool } = standaloneTool(options);

    await expect(tool.execute?.({ id: "r-1" }, {})).rejects.toBeInstanceOf(
      GovernanceHaltError
    );

    expect(runs.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "WorkflowFailed"
    ]);
  });
});

describe("tool approval with hitlEnabled false", () => {
  it("does not run a tool that gets REQUIRE_APPROVAL on ActivityStarted", async () => {
    const { core, options } = await governance(
      {
        evaluate: (body) =>
          body.event_type === "ActivityStarted"
            ? { verdict: "require_approval", reason: "needs review" }
            : { verdict: "allow" }
      },
      { hitlEnabled: false }
    );
    const { runs, tool } = standaloneTool(options);

    await expect(
      tool.execute?.(
        { id: "r-1" },
        {
          workflow: {
            runId: "run-no-hitl",
            setState: vi.fn(),
            state: {},
            suspend: vi.fn(async () => undefined),
            workflowId: "wf-no-hitl"
          }
        }
      )
    ).rejects.toThrow(ApprovalPendingError);

    expect(runs.count).toBe(0);
    expect(polls(core)).toHaveLength(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual([
      "ActivityStarted"
    ]);
  });
});
