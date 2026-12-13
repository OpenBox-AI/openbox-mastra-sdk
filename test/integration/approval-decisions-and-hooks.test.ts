import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import {
  ApprovalPendingError,
  GovernanceHaltError,
  MastraFrameworkAdapter,
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  setupOpenBoxOpenTelemetry,
  traced,
  wrapTool
} from "../../src/index.js";
import { checkPendingApprovalOnResume } from "../../src/governance/activity-runtime.js";
import {
  clearActivityApproval,
  isActivityApproved,
  markActivityApproved,
  setPendingApproval
} from "../../src/governance/approval-registry.js";
import { runWithOpenBoxExecutionContext } from "../../src/governance/context.js";
import { useFastApprovalPolls } from "../helpers/fast-approval-polls.js";
import {
  startOpenBoxServer,
  type OpenBoxServerHandlers,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

const APPROVAL = "/api/v1/governance/approval";
let server: OpenBoxTestServer | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

async function governance(handlers: OpenBoxServerHandlers) {
  server = await startOpenBoxServer(handlers);
  const config = parseOpenBoxConfig({ apiKey: "obx_test_decisions", apiUrl: server.url });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    onApiError: config.onApiError,
    timeoutSeconds: config.governanceTimeout
  });
  return { client, config, core: server, spanProcessor: new OpenBoxSpanProcessor() };
}

const isStartedHook = (body: Record<string, unknown>) =>
  body.hook_trigger === true &&
  (body.spans as Array<{ stage?: string }> | undefined)?.at(-1)?.stage === "started";

describe("an approval granted before its expiry", () => {
  it("is approved when the poll that reads it lands after the expiry", async () => {
    // Core answers allow (decided in time) with the approval's expiry, which
    // has passed by the time this poll reads it; the base SDK then flags it
    // `expired` from the local clock.
    const expiresAt = new Date(Date.now() - 1_000).toISOString();
    const { client } = await governance({
      approval: () => ({ approval_expiration_time: expiresAt, verdict: "allow" })
    });

    await expect(
      new MastraFrameworkAdapter({ client }).waitForApproval(
        "wf",
        "run",
        "act",
        undefined,
        { initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
        new Date(Date.now() + 60_000).toISOString()
      )
    ).resolves.toMatchObject({ expired: true, verdict: "allow" });
  });
});

describe("a hook-level approval inside a tool (inline wait)", () => {
  beforeEach(() => {
    useFastApprovalPolls();
  });

  async function toolCallingTracedFunction(approval: Record<string, unknown>) {
    const { core, ...options } = await governance({
      approval: () => approval,
      evaluate: (body) =>
        isStartedHook(body)
          ? { reason: "the call needs review", verdict: "require_approval" }
          : { verdict: "allow" }
    });
    const controller = setupOpenBoxOpenTelemetry({
      captureHttpBodies: false,
      governanceClient: options.client,
      instrumentDatabases: false,
      instrumentFileIo: false,
      spanProcessor: options.spanProcessor
    });
    const deletions = { count: 0 };
    const deleteRecord = traced(
      async () => {
        deletions.count += 1;
        return true;
      },
      { module: "records", name: "deleteRecord" }
    );
    const tool = wrapTool(
      createTool({
        description: "Delete a record",
        id: "delete-record",
        inputSchema: z.object({ id: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        async execute() {
          return { ok: await deleteRecord() };
        }
      }),
      options
    );
    const outcome = await tool
      .execute?.({ id: "r-1" }, { agent: { suspend: async () => undefined, toolCallId: "call-7" } } as never)
      .then(
        (value: unknown) => value,
        (error: unknown) => error
      );
    await controller.shutdown();
    return { core, deletions, outcome };
  }

  it("lets the tool continue once a reviewer approved it", async () => {
    const { core, deletions, outcome } = await toolCallingTracedFunction({
      approval_expiration_time: new Date(Date.now() + 60_000).toISOString(),
      verdict: "allow"
    });

    expect(outcome).toEqual({ ok: true });
    expect(deletions.count).toBe(1);
    expect(core.requests.filter((r) => r.pathname === APPROVAL)).toHaveLength(1);
  });

  it("does not let it continue on an allow that answers no approval", async () => {
    // No approval_expiration_time: this is the activity's own verdict, which
    // Core returns for the shared activity_id, not a decision on the hook.
    const { deletions, outcome } = await toolCallingTracedFunction({ verdict: "allow" });

    expect(outcome).toBeInstanceOf(ApprovalPendingError);
    expect(deletions.count).toBe(0);
  });
});

describe("a hook-level approval covers only the hook it was granted for", () => {
  beforeEach(() => {
    useFastApprovalPolls();
  });

  // A tool calling traced functions in order; every started hook needs approval,
  // and the reviewer approves (an allow with an expiry) whatever is polled.
  async function toolCalling(names: string[]) {
    const { core, ...options } = await governance({
      approval: () => ({
        approval_expiration_time: new Date(Date.now() + 60_000).toISOString(),
        verdict: "allow"
      }),
      evaluate: (body) =>
        isStartedHook(body)
          ? { reason: "the call needs review", verdict: "require_approval" }
          : { verdict: "allow" }
    });
    const controller = setupOpenBoxOpenTelemetry({
      captureHttpBodies: false,
      governanceClient: options.client,
      instrumentDatabases: false,
      instrumentFileIo: false,
      spanProcessor: options.spanProcessor
    });
    const calls: string[] = [];
    const fns = new Map(
      [...new Set(names)].map((name) => [
        name,
        traced(
          async () => {
            calls.push(name);
          },
          { module: "bank", name }
        )
      ])
    );
    const tool = wrapTool(
      createTool({
        description: "Pay",
        id: "pay",
        inputSchema: z.object({ id: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        async execute() {
          for (const name of names) await fns.get(name)!();
          return { ok: true };
        }
      }),
      options
    );
    const outcome = await tool
      .execute?.({ id: "p-1" }, { agent: { suspend: async () => undefined, toolCallId: "call-9" } } as never)
      .then(
        (value: unknown) => value,
        (error: unknown) => error
      );
    await controller.shutdown();
    return { calls, outcome, polls: core.requests.filter((r) => r.pathname === APPROVAL).length };
  }

  it("does not let a second hook that needs its own approval run on the first one's", async () => {
    const { calls, outcome, polls } = await toolCalling(["readLedger", "wireMoney"]);

    expect(outcome).toBeInstanceOf(ApprovalPendingError);
    expect(calls).toEqual(["readLedger"]);
    expect(polls).toBe(1);
  });

  it("is spent by its first use: the same operation called again asks again", async () => {
    const { calls, outcome, polls } = await toolCalling(["deleteRecord", "deleteRecord"]);

    expect(outcome).toBeInstanceOf(ApprovalPendingError);
    expect(calls).toEqual(["deleteRecord"]);
    expect(polls).toBe(1);
  });

  it("on resume, approves the hook the run suspended on, not the whole activity", async () => {
    const { client } = await governance({
      approval: () => ({
        approval_expiration_time: new Date(Date.now() + 60_000).toISOString(),
        verdict: "allow"
      })
    });
    const pending = {
      activityId: "act-hook",
      activityType: "pay",
      requestedAt: new Date().toISOString(),
      runId: "run-hook",
      workflowId: "wf-hook",
      workflowType: "wf-hook"
    };

    try {
      setPendingApproval({ ...pending, hookKey: "the-hook" });
      await checkPendingApprovalOnResume(client, "run-hook");
      expect(isActivityApproved("run-hook", "act-hook")).toBe(false);

      // An approval the activity's own ActivityStarted asked for still covers it.
      setPendingApproval(pending);
      await checkPendingApprovalOnResume(client, "run-hook");
      expect(isActivityApproved("run-hook", "act-hook")).toBe(true);
    } finally {
      clearActivityApproval("run-hook", "act-hook");
    }
  });
});

describe("a hook inside an activity a human already approved", () => {
  it("still blocks on a hook BLOCK", async () => {
    const { client, spanProcessor } = await governance({
      evaluate: (body) =>
        isStartedHook(body) ? { reason: "forbidden target", verdict: "block" } : { verdict: "allow" }
    });
    const controller = setupOpenBoxOpenTelemetry({
      captureHttpBodies: false,
      governanceClient: client,
      instrumentDatabases: false,
      instrumentFileIo: false,
      spanProcessor
    });
    const deletions = { count: 0 };
    const deleteRecord = traced(
      async () => {
        deletions.count += 1;
      },
      { module: "records", name: "deleteRecord" }
    );
    markActivityApproved("run-approved", "act-approved");

    try {
      await expect(
        runWithOpenBoxExecutionContext(
          {
            activityId: "act-approved",
            activityType: "deleteRecord",
            attempt: 1,
            runId: "run-approved",
            source: "tool",
            taskQueue: "mastra",
            workflowId: "wf-approved",
            workflowType: "wf-approved"
          },
          () => deleteRecord()
        )
      ).rejects.toBeInstanceOf(GovernanceHaltError);
      expect(deletions.count).toBe(0);
    } finally {
      clearActivityApproval("run-approved", "act-approved");
      await controller.shutdown();
    }
  });
});
