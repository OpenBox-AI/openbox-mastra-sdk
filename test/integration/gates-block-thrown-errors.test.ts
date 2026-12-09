import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

import {
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  setupOpenBoxOpenTelemetry,
  traced,
  wrapAgent,
  wrapTool,
  wrapWorkflow,
  type OpenBoxConfig
} from "../../src/index.js";
import { runWithOpenBoxExecutionContext } from "../../src/governance/context.js";
import { startOpenBoxServer, type OpenBoxTestServer } from "../helpers/openbox-server.js";
import { generateWorkloadPem } from "../helpers/workload-core.js";

const PEM = generateWorkloadPem();
let server: OpenBoxTestServer | undefined;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

type Governance = { client: OpenBoxClient; config: OpenBoxConfig };

/** okta_ai_agent in bootstrap mode, where Core's bootstrap route fails as given. */
function oktaBootstrap(answer: () => Promise<Response>): Governance {
  const config = parseOpenBoxConfig({
    apiKey: "obx_test_okta_bootstrap",
    apiUrl: "https://core.okta.test",
    identityMethod: "okta_ai_agent",
    oktaAgentPrivateKey: PEM
  });
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).pathname !== "/api/v2/auth/bootstrap") {
      throw new Error(`unexpected request ${url}`);
    }
    return answer();
  }) as typeof fetch;
  return { client: OpenBoxClient.fromConfig(config, { fetch: fetchImpl }), config };
}

const BOOTSTRAP_FAILURES: Array<[string, () => Governance]> = [
  [
    "unreachable",
    () =>
      oktaBootstrap(async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      })
  ],
  [
    "refused (403 agent_inactive)",
    () =>
      oktaBootstrap(
        async () =>
          new Response(JSON.stringify({ code: "agent_inactive", refusal: true }), {
            headers: { "content-type": "application/json" },
            status: 403
          })
      )
  ]
];

/** Core over HTTP; `evaluate` scripts the verdicts. Default policy fail_open. */
async function core(evaluate: (body: Record<string, unknown>) => Record<string, unknown>) {
  server = await startOpenBoxServer({ evaluate });
  const config = parseOpenBoxConfig({ apiKey: "obx_test_gates", apiUrl: server.url });
  const client = new OpenBoxClient({
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    onApiError: "fail_open",
    timeoutSeconds: 2
  });
  return { client, config };
}

const REFUSALS: Array<[string, Record<string, unknown>]> = [
  [
    "402",
    {
      body: { code: 402, message: "evaluation limit reached", refusal: true, refusal_reason: "EVALUATION_CAP_REACHED" },
      statusCode: 402
    }
  ],
  [
    "503 with refusal: true",
    {
      body: { code: 503, message: "licence check failed", refusal: true, refusal_reason: "LICENSE_INVALID" },
      statusCode: 503
    }
  ]
];

function countingTool(governance: Governance) {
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
    { ...governance, spanProcessor: new OpenBoxSpanProcessor() }
  );
  return { runs, tool };
}

function countingWorkflow(governance: Governance) {
  const steps = { count: 0 };
  const step = createStep({
    execute: async ({ inputData }) => {
      steps.count += 1;
      return { result: inputData.value };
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
    { ...governance, spanProcessor: new OpenBoxSpanProcessor() }
  );
  const mastra = new Mastra({ storage: new InMemoryStore(), workflows: { gated: workflow } });
  return { mastra, steps };
}

/** A traced function called inside a governed activity: its started hook gates it. */
async function runTracedHook(governance: Governance) {
  const controller = setupOpenBoxOpenTelemetry({
    captureHttpBodies: false,
    governanceClient: governance.client,
    instrumentDatabases: false,
    instrumentFileIo: false,
    spanProcessor: new OpenBoxSpanProcessor()
  });
  const calls = { count: 0 };
  const operation = traced(
    async () => {
      calls.count += 1;
      return "done";
    },
    { module: "records", name: "deleteRecord" }
  );
  try {
    const outcome = await runWithOpenBoxExecutionContext(
      {
        activityId: "act-hook",
        activityType: "deleteRecord",
        attempt: 1,
        runId: "run-hook",
        source: "tool",
        taskQueue: "mastra",
        workflowId: "wf-hook",
        workflowType: "wf-hook"
      },
      () => operation()
    ).then(
      () => "ran",
      (error: unknown) => error
    );
    return { calls, outcome };
  } finally {
    await controller.shutdown();
  }
}

describe("a credential failure blocks every gate under fail_open", () => {
  it.each(BOOTSTRAP_FAILURES)("tool ActivityStarted: bootstrap %s", async (_label, make) => {
    const { runs, tool } = countingTool(make());

    await expect(
      tool.execute?.({ id: "r-1" }, {
        workflow: { runId: "run-1", setState: vi.fn(), state: {}, suspend: vi.fn(), workflowId: "wf-1" }
      })
    ).rejects.toThrow(/Identity bootstrap failed/);
    expect(runs.count).toBe(0);
  });

  it.each(BOOTSTRAP_FAILURES)("workflow WorkflowStarted: bootstrap %s", async (_label, make) => {
    const { mastra, steps } = countingWorkflow(make());
    const run = await mastra.getWorkflow("gated").createRun();

    await expect(run.start({ inputData: { value: "x" } })).rejects.toThrow(/Identity bootstrap failed/);
    expect(steps.count).toBe(0);
  });

  it.each(BOOTSTRAP_FAILURES)("agent WorkflowStarted: bootstrap %s", async (_label, make) => {
    const generate = vi.fn(async (_messages?: unknown, _options?: unknown) => ({
      finishReason: "stop",
      text: "done"
    }));
    const agent = wrapAgent(
      { generate, id: "gated-agent", name: "Gated Agent" },
      { ...make(), spanProcessor: new OpenBoxSpanProcessor() }
    );

    await expect(agent.generate("hello", { runId: "run-okta" })).rejects.toThrow(
      /Identity bootstrap failed/
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(BOOTSTRAP_FAILURES)("started hook: bootstrap %s", async (_label, make) => {
    const { calls, outcome } = await runTracedHook(make());

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/Identity bootstrap failed/);
    expect(calls.count).toBe(0);
  });
});

describe("a 2xx that is not a verdict blocks a gate under fail_open", () => {
  it("a tool does not run when Core answers its ActivityStarted with {}", async () => {
    const { runs, tool } = countingTool(
      await core((body) => (body.event_type === "ActivityStarted" ? {} : { verdict: "allow" }))
    );

    await expect(tool.execute?.({ id: "r-1" }, {})).rejects.toThrow(/without a known verdict/);
    expect(runs.count).toBe(0);
  });
});

describe("a Core refusal blocks every gate under fail_open", () => {
  it.each(REFUSALS)("tool ActivityStarted: %s", async (_label, answer) => {
    const { runs, tool } = countingTool(
      await core((body) => (body.event_type === "ActivityStarted" ? answer : { verdict: "allow" }))
    );

    await expect(
      tool.execute?.({ id: "r-1" }, {
        workflow: { runId: "run-1", setState: vi.fn(), state: {}, suspend: vi.fn(), workflowId: "wf-1" }
      })
    ).rejects.toThrow(/refused the request/);
    expect(runs.count).toBe(0);
  });

  it.each(REFUSALS)("workflow step ActivityStarted: %s", async (_label, answer) => {
    const { mastra, steps } = countingWorkflow(
      await core((body) => (body.event_type === "ActivityStarted" ? answer : { verdict: "allow" }))
    );
    const run = await mastra.getWorkflow("gated").createRun();

    const result = await run.start({ inputData: { value: "x" } });

    expect(result.status).toBe("failed");
    expect((result as { error?: { message?: string } }).error?.message).toMatch(
      /refused the request/
    );
    expect(steps.count).toBe(0);
  });

  it.each(REFUSALS)("workflow WorkflowStarted: %s", async (_label, answer) => {
    const { mastra, steps } = countingWorkflow(
      await core((body) => (body.event_type === "WorkflowStarted" ? answer : { verdict: "allow" }))
    );
    const run = await mastra.getWorkflow("gated").createRun();

    await expect(run.start({ inputData: { value: "x" } })).rejects.toThrow(/refused the request/);
    expect(steps.count).toBe(0);
  });

  it.each(REFUSALS)("workflow resume signal: %s", async (_label, answer) => {
    let stepStarts = 0;
    const governance = await core((body) => {
      if (body.event_type === "ActivityStarted" && stepStarts++ === 0) {
        return { reason: "review", verdict: "require_approval" };
      }
      return body.event_type === "SignalReceived" ? answer : { verdict: "allow" };
    });
    const { mastra, steps } = countingWorkflow(governance);
    const run = await mastra.getWorkflow("gated").createRun();
    expect((await run.start({ inputData: { value: "x" } })).status).toBe("suspended");

    await expect(run.resume({ resumeData: {}, step: "gated-step" })).rejects.toThrow(
      /refused the request/
    );
    expect(steps.count).toBe(0);
  });

  it.each(REFUSALS)("started hook: %s", async (_label, answer) => {
    const { calls, outcome } = await runTracedHook(
      await core((body) => (body.hook_trigger === true ? answer : { verdict: "allow" }))
    );

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/refused the request/);
    expect(calls.count).toBe(0);
  });
});
