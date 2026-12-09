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
import {
  clearActivityApproval,
  markActivityApproved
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
