import {
  ApprovalPendingError,
  ApprovalRejectedError,
  GovernanceHaltError,
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  wrapAgent
} from "../../src/index.js";
import { setPendingApproval } from "../../src/governance/approval-registry.js";
import { useFastApprovalPolls } from "../helpers/fast-approval-polls.js";
import {
  startOpenBoxServer,
  type OpenBoxServerHandlers,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

const EVALUATE = "/api/v1/governance/evaluate";
let server: OpenBoxTestServer | undefined;

beforeEach(() => {
  useFastApprovalPolls();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

async function governedAgent(
  handlers: OpenBoxServerHandlers,
  overrides: Record<string, unknown> = {}
) {
  server = await startOpenBoxServer(handlers);
  const config = parseOpenBoxConfig({
    apiKey: "obx_test_agent_resume",
    apiUrl: server.url,
    ...overrides
  });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    onApiError: config.onApiError,
    timeoutSeconds: config.governanceTimeout
  });
  const generate = vi.fn(async (_messages?: unknown, _options?: unknown) => ({
    finishReason: "stop",
    text: "done"
  }));
  const resumeGenerate = vi.fn(async (_resumeData?: unknown, _options?: unknown) => ({
    finishReason: "stop",
    text: "resumed"
  }));
  const agent = wrapAgent(
    { generate, id: "resume-agent", name: "Resume Agent", resumeGenerate },
    { client, config, spanProcessor: new OpenBoxSpanProcessor() }
  );
  return { agent, core: server, generate, resumeGenerate };
}

const evaluated = (core: OpenBoxTestServer) =>
  core.requests.filter((r) => r.pathname === EVALUATE).map((r) => r.body);

describe("agent resume after the wait limit ran out", () => {
  it("polls the original resume approval again instead of asking for a second one", async () => {
    let approved = false;
    const { agent, core, resumeGenerate } = await governedAgent(
      {
        approval: () => (approved ? { verdict: "allow" } : { verdict: "require_approval" }),
        evaluate: (body) =>
          body.signal_name === "resume"
            ? { reason: "review the resume", verdict: "require_approval" }
            : { verdict: "allow" }
      },
      { approvalMaxWaitMs: 30 }
    );

    await expect(
      agent.resumeGenerate({ approved: true }, { runId: "run-resume" })
    ).rejects.toBeInstanceOf(ApprovalPendingError);
    approved = true; // the reviewer approves the open approval

    await expect(
      agent.resumeGenerate({ approved: true }, { runId: "run-resume" })
    ).resolves.toMatchObject({ text: "resumed" });

    expect(resumeGenerate).toHaveBeenCalledTimes(1);
    expect(evaluated(core).filter((e) => e.signal_name === "resume")).toHaveLength(1);
    expect(evaluated(core).map((e) => e.event_type)).not.toContain("WorkflowFailed");
  });
});

describe("agent resume of a suspended tool approval", () => {
  it("closes the run with WorkflowFailed when the reviewer rejected it", async () => {
    const { agent, core, resumeGenerate } = await governedAgent({
      approval: () => ({ reason: "reviewer said no", verdict: "block" })
    });
    setPendingApproval({
      activityId: "tool-call-9",
      activityType: "deleteRecord",
      requestedAt: new Date().toISOString(),
      runId: "run-rejected",
      workflowId: "agent:resume-agent",
      workflowType: "resume-agent"
    });

    await expect(
      agent.resumeGenerate({ approved: true }, { runId: "run-rejected" })
    ).rejects.toBeInstanceOf(ApprovalRejectedError);

    expect(resumeGenerate).not.toHaveBeenCalled();
    const failed = evaluated(core).filter((e) => e.event_type === "WorkflowFailed");
    expect(failed).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ type: "ApprovalRejectedError" }),
        run_id: "run-rejected"
      })
    ]);
  });
});

describe("closing a run stopped at its entry", () => {
  it("raises the stop, not the close's own error, when the close throws", async () => {
    let blocked = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { agent, generate } = await governedAgent(
      {
        evaluate: (body) => {
          if (body.event_type === "WorkflowStarted") {
            blocked = true;
            return { reason: "halted at start", verdict: "halt" };
          }
          return { verdict: "allow" };
        }
      },
      {
        multiAgent: {
          enabled: true,
          // User code that throws once the run was stopped, while the
          // WorkflowFailed close is being built.
          multiAgentSessionId: () => {
            if (blocked) throw new Error("session resolver failed");
            return "mas-1";
          }
        }
      }
    );

    await expect(agent.generate("hello", { runId: "run-close-throws" })).rejects.toBeInstanceOf(
      GovernanceHaltError
    );

    expect(generate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not close the stopped run run-close-throws: session resolver failed")
    );
  });
});
