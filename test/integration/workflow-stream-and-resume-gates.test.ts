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

async function governed(handlers: OpenBoxServerHandlers, overrides: Record<string, unknown> = {}) {
  server = await startOpenBoxServer(handlers);
  const config = parseOpenBoxConfig({
    apiKey: "obx_test_workflow_gates",
    apiUrl: server.url,
    ...overrides
  });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    onApiError: config.onApiError,
    timeoutSeconds: config.governanceTimeout
  });
  return { client, config, core: server, spanProcessor: new OpenBoxSpanProcessor() };
}

type Options = Omit<Awaited<ReturnType<typeof governed>>, "core">;

/** A wrapped one-step workflow; counts step executions. */
function oneStep(options: Options) {
  const steps = { count: 0 };
  const step = createStep({
    execute: async ({ inputData }) => {
      steps.count += 1;
      return { result: inputData.value.toUpperCase() };
    },
    id: "gated-step",
    inputSchema: z.object({ value: z.string() }),
    outputSchema: z.object({ result: z.string() })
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
  const mastra = new Mastra({ storage: new InMemoryStore(), workflows: { gated: workflow } });
  return { mastra, steps };
}

const evaluated = (core: OpenBoxTestServer) =>
  core.requests.filter((r) => r.pathname === EVALUATE).map((r) => r.body);
const polls = (core: OpenBoxTestServer) =>
  core.requests.filter((r) => r.pathname === APPROVAL).map((r) => r.body);
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

/** Collect unhandled rejections while `body` runs (Node crashes on them by default). */
async function unhandledRejectionsDuring(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const record = (reason: unknown) => {
    seen.push(reason);
  };
  const saved = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", record);
  try {
    await body();
    await tick();
  } finally {
    process.removeListener("unhandledRejection", record);
    for (const listener of saved) process.on("unhandledRejection", listener);
  }
  return seen;
}

/** The first step execution asks for approval, so the run suspends. */
const stepNeedsApproval = () => {
  let stepStarts = 0;
  return (body: Record<string, unknown>) =>
    body.event_type === "ActivityStarted" && stepStarts++ === 0
      ? { reason: "review the step", verdict: "require_approval" }
      : { verdict: "allow" };
};

describe("run.stream entry", () => {
  it("a rejected WorkflowStarted approval stops the run with no unhandled rejection", async () => {
    const { core, ...options } = await governed({
      approval: () => ({ reason: "no", verdict: "block" }),
      evaluate: (body) =>
        body.event_type === "WorkflowStarted" ? { verdict: "require_approval" } : { verdict: "allow" }
    });
    const { mastra, steps } = oneStep(options);
    const run = await mastra.getWorkflow("gated").createRun();

    const unhandled = await unhandledRejectionsDuring(async () => {
      const output = run.stream({ inputData: { value: "hi" } }) as unknown as {
        result: () => Promise<unknown>;
      };
      await expect(output.result()).rejects.toBeInstanceOf(ApprovalRejectedError);
    });

    expect(unhandled).toEqual([]);
    expect(steps.count).toBe(0);
    expect(evaluated(core).map((e) => e.event_type)).toEqual(["WorkflowStarted", "WorkflowFailed"]);
  });
});

describe("run.resumeStream", () => {
  it("does not send WorkflowStarted again, so its approval is asked for once", async () => {
    let started = 0;
    const { core, ...options } = await governed({
      approval: () => ({ verdict: "allow" }),
      evaluate: (body) => {
        if (body.event_type === "WorkflowStarted" && started++ === 0) {
          return { verdict: "require_approval" };
        }
        return stepNeedsApprovalOnce(body);
      }
    });
    const stepNeedsApprovalOnce = stepNeedsApproval();
    const { mastra, steps } = oneStep(options);
    const run = await mastra.getWorkflow("gated").createRun();
    expect((await run.start({ inputData: { value: "hi" } })).status).toBe("suspended");

    run.resumeStream({ resumeData: {}, step: "gated-step" });
    await vi.waitFor(() => expect(steps.count).toBe(1));

    expect(evaluated(core).filter((e) => e.event_type === "WorkflowStarted")).toHaveLength(1);
    const startedId = evaluated(core)[0]?.activity_id;
    expect(polls(core).filter((p) => p.activity_id === startedId)).toHaveLength(1);
  });
});

describe("run.resume after the wait limit ran out", () => {
  it("polls the original resume approval again instead of asking for a second one", async () => {
    let firstResumeApproved = false;
    const { core, ...options } = await governed(
      {
        // The step's own approval is granted; the resume's is pending until
        // the reviewer acts.
        approval: (body) =>
          body.activity_id !== firstResumeId() || firstResumeApproved
            ? { verdict: "allow" }
            : { verdict: "require_approval" },
        evaluate: (body) =>
          body.event_type === "SignalReceived"
            ? { reason: "review the resume", verdict: "require_approval" }
            : stepGate(body)
      },
      { approvalMaxWaitMs: 30 }
    );
    const stepGate = stepNeedsApproval();
    const firstResumeId = () =>
      evaluated(core).find((e) => e.event_type === "SignalReceived")?.activity_id;
    const { mastra, steps } = oneStep(options);
    const run = await mastra.getWorkflow("gated").createRun();
    await run.start({ inputData: { value: "hi" } });

    await expect(
      run.resume({ resumeData: {}, step: "gated-step" })
    ).rejects.toBeInstanceOf(ApprovalPendingError);
    firstResumeApproved = true; // the reviewer approves the open approval

    const result = await run.resume({ resumeData: {}, step: "gated-step" });

    expect(result.status).toBe("success");
    expect(steps.count).toBe(1);
    expect(evaluated(core).filter((e) => e.event_type === "SignalReceived")).toHaveLength(1);
    expect(evaluated(core).map((e) => e.event_type)).not.toContain("WorkflowFailed");
    // The resumed step execution keeps the activity_id it suspended with.
    const stepIds = evaluated(core)
      .filter((e) => e.event_type === "ActivityStarted")
      .map((e) => e.activity_id);
    expect(stepIds).toHaveLength(2);
    expect(stepIds[1]).toBe(stepIds[0]);
  });
});

describe("run.resume of a suspended step approval", () => {
  it("closes the run with WorkflowFailed when the reviewer rejected it", async () => {
    const { core, ...options } = await governed({
      approval: () => ({ reason: "reviewer said no", verdict: "block" }),
      evaluate: stepNeedsApproval()
    });
    const { mastra, steps } = oneStep(options);
    const run = await mastra.getWorkflow("gated").createRun();
    expect((await run.start({ inputData: { value: "hi" } })).status).toBe("suspended");

    await expect(
      run.resume({ resumeData: {}, step: "gated-step" })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(steps.count).toBe(0);
    const events = evaluated(core);
    expect(events.map((e) => e.event_type)).toEqual([
      "WorkflowStarted",
      "ActivityStarted",
      "SignalReceived",
      "WorkflowFailed"
    ]);
    expect(events[3]).toMatchObject({
      error: { message: expect.stringContaining("reviewer said no"), type: "ApprovalRejectedError" },
      run_id: run.runId
    });
  });
});

describe("run.resume when Core stops the resume signal", () => {
  it.each(["block", "halt"] as const)(
    "a %s on the resume signal stops the resume, never runs the step, and closes the run",
    async (verdict) => {
      const { core, ...options } = await governed({
        approval: () => ({ verdict: "allow" }),
        evaluate: (body) =>
          body.event_type === "SignalReceived"
            ? { reason: "resume not allowed", verdict }
            : stepGate(body)
      });
      const stepGate = stepNeedsApproval();
      const { mastra, steps } = oneStep(options);
      const run = await mastra.getWorkflow("gated").createRun();
      expect((await run.start({ inputData: { value: "hi" } })).status).toBe("suspended");

      await expect(
        run.resume({ resumeData: {}, step: "gated-step" })
      ).rejects.toBeInstanceOf(GovernanceHaltError);

      expect(steps.count).toBe(0);
      expect(polls(core)).toHaveLength(0);
      expect(evaluated(core).map((e) => e.event_type)).toEqual([
        "WorkflowStarted",
        "ActivityStarted",
        "SignalReceived",
        "WorkflowFailed"
      ]);
      expect(evaluated(core)[3]).toMatchObject({
        error: { message: expect.stringContaining("resume not allowed"), type: "GovernanceHaltError" },
        run_id: run.runId
      });
    }
  );
});

describe("step activity_id", () => {
  it("is unique per .foreach iteration, so Core cannot replay one iteration's verdict for another", async () => {
    const { core, ...options } = await governed({ evaluate: () => ({ verdict: "allow" }) });
    const pay = createStep({
      execute: async ({ inputData }) => ({ paid: inputData.amount }),
      id: "pay-invoice",
      inputSchema: z.object({ amount: z.number() }),
      outputSchema: z.object({ paid: z.number() })
    });
    const workflow = wrapWorkflow(
      createWorkflow({
        id: "pay-all",
        inputSchema: z.array(z.object({ amount: z.number() })),
        outputSchema: z.array(z.object({ paid: z.number() }))
      })
        .foreach(pay)
        .commit(),
      options
    );
    const mastra = new Mastra({ storage: new InMemoryStore(), workflows: { payAll: workflow } });
    const run = await mastra.getWorkflow("payAll").createRun();

    expect((await run.start({ inputData: [{ amount: 5 }, { amount: 50_000 }] })).status).toBe("success");

    const started = evaluated(core).filter((e) => e.event_type === "ActivityStarted");
    expect(started.map((e) => e.activity_input)).toEqual([{ amount: 5 }, { amount: 50_000 }]);
    expect(started[0]?.activity_id).not.toBe(started[1]?.activity_id);
    const completed = evaluated(core).filter((e) => e.event_type === "ActivityCompleted");
    expect(new Set(completed.map((e) => e.activity_id))).toEqual(
      new Set(started.map((e) => e.activity_id))
    );
  });
  it("is the tool's own when a wrapped tool runs inside a wrapped step", async () => {
    const { core, ...options } = await governed({ evaluate: () => ({ verdict: "allow" }) });
    const wire = wrapTool(
      createTool({
        description: "Wire money",
        id: "wire-money",
        inputSchema: z.object({ amount: z.number() }),
        outputSchema: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: true };
        }
      }),
      options
    );
    const pay = createStep({
      execute: async ({ inputData }) =>
        (await wire.execute?.({ amount: inputData.amount }, {})) as { ok: boolean },
      id: "pay-step",
      inputSchema: z.object({ amount: z.number() }),
      outputSchema: z.object({ ok: z.boolean() })
    });
    const workflow = wrapWorkflow(
      createWorkflow({
        id: "pay-wf",
        inputSchema: z.object({ amount: z.number() }),
        outputSchema: z.object({ ok: z.boolean() })
      })
        .then(pay)
        .commit(),
      options
    );
    const mastra = new Mastra({ storage: new InMemoryStore(), workflows: { pay: workflow } });
    const run = await mastra.getWorkflow("pay").createRun();

    expect((await run.start({ inputData: { amount: 50_000 } })).status).toBe("success");

    const started = evaluated(core).filter((e) => e.event_type === "ActivityStarted");
    expect(started.map((e) => e.activity_type)).toEqual(["payStep", "wireMoney"]);
    expect(started.map((e) => e.run_id)).toEqual([run.runId, run.runId]);
    expect(started[1]?.activity_id).not.toBe(started[0]?.activity_id);
    // Each ActivityCompleted closes its own activity.
    const completed = evaluated(core).filter((e) => e.event_type === "ActivityCompleted");
    expect(new Set(completed.map((e) => e.activity_id))).toEqual(
      new Set(started.map((e) => e.activity_id))
    );
  });
});
