import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import {
  ApprovalExpiredError,
  ApprovalPendingError,
  GovernanceVerdictResponse,
  MastraFrameworkAdapter,
  OpenBoxClient,
  OpenBoxSpanProcessor,
  parseOpenBoxConfig,
  wrapAgent,
  wrapTool
} from "../../src/index.js";
import { useFastApprovalPolls } from "../helpers/fast-approval-polls.js";
import {
  startOpenBoxServer,
  type OpenBoxServerHandlers,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

const MINUTE = 60_000;

/** An adapter over a scripted poll, for fake-timer tests of the wait itself. */
function adapterWithPolls(poll: () => Record<string, unknown> | null) {
  const pollApproval = vi.fn(async () => poll());
  const adapter = new MastraFrameworkAdapter({
    client: { pollApproval } as unknown as OpenBoxClient
  });
  return { adapter, pollApproval };
}

function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

describe("inline approval wait: the approval's own lifetime (fake clock)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps waiting past the old 5-minute cap while Core's expiry is ahead, until approved", async () => {
    const startedAt = Date.now();
    const { adapter } = adapterWithPolls(() =>
      Date.now() - startedAt < 8 * MINUTE
        ? { verdict: "require_approval" }
        : { verdict: "allow" }
    );

    const wait = adapter.waitForApproval(
      "wf",
      "run",
      "act",
      "review",
      {},
      isoIn(30 * MINUTE)
    );
    const outcome = wait.then(
      () => "approved",
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    await expect(outcome).resolves.toBe("approved");
  });

  it("ends as expired, never allowed, when the expiry passes while polls fail", async () => {
    const { adapter } = adapterWithPolls(() => null);

    const wait = adapter.waitForApproval(
      "wf",
      "run",
      "act",
      "review",
      {},
      isoIn(2 * MINUTE)
    );
    const outcome = wait.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    await expect(outcome).resolves.toBeInstanceOf(ApprovalExpiredError);
  });

  it("takes a newer expiry from the poll response", async () => {
    const extended = isoIn(20 * MINUTE);
    const { adapter } = adapterWithPolls(() => ({
      approval_expiration_time: extended,
      verdict: "require_approval"
    }));

    const outcome = adapter
      .waitForApproval("wf", "run", "act", "review", {}, isoIn(1 * MINUTE))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    await expect(outcome).resolves.toBeInstanceOf(ApprovalExpiredError);
  });

  it("fails closed at the caller's hard limit, saying the approval is still pending", async () => {
    const { adapter } = adapterWithPolls(() => ({
      verdict: "require_approval"
    }));

    const outcome = adapter
      .waitForApproval(
        "wf",
        "run",
        "act",
        "review",
        { timeoutMs: 2 * MINUTE },
        isoIn(30 * MINUTE)
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);

    const error = await outcome;
    expect(error).toBeInstanceOf(ApprovalPendingError);
    expect((error as Error).message).toMatch(
      /still pending on the OpenBox platform .*client-side wait limit.*did not run/
    );
  });

  it("does not start a poll at the caller deadline", async () => {
    const { adapter, pollApproval } = adapterWithPolls(() => ({
      verdict: "allow"
    }));
    const outcome = adapter
      .waitForApproval(
        "wf",
        "run",
        "act",
        "review",
        { timeoutMs: 20 },
        isoIn(MINUTE)
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    await expect(outcome).resolves.toBeInstanceOf(ApprovalPendingError);
    expect(pollApproval).not.toHaveBeenCalled();
  });

  it("stops waiting for an in-flight poll and aborts it at the limit", async () => {
    const pollApproval = vi.fn(
      (_payload: unknown, _signal?: AbortSignal) =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ verdict: "allow" }), 100)
        )
    );
    const adapter = new MastraFrameworkAdapter({
      client: { pollApproval } as unknown as OpenBoxClient
    });
    const outcome = adapter
      .waitForApproval(
        "wf",
        "run",
        "act",
        "review",
        { initialPollIntervalMs: 1, timeoutMs: 20 },
        isoIn(MINUTE)
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(pollApproval.mock.calls[0]?.[1]?.aborted).toBe(true);
    await expect(outcome).resolves.toBeInstanceOf(ApprovalPendingError);
    await vi.advanceTimersByTimeAsync(100);
    expect(pollApproval).toHaveBeenCalledTimes(1);
  });

  it("rejects a late ALLOW even when the timer has not fired yet", async () => {
    const clock = vi.spyOn(performance, "now");
    const { adapter } = adapterWithPolls(() => {
      clock.mockReturnValue(25);
      return { verdict: "allow" };
    });
    const outcome = adapter
      .waitForApproval(
        "wf",
        "run",
        "act",
        "review",
        { initialPollIntervalMs: 1, timeoutMs: 20 },
        isoIn(MINUTE)
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    clock.mockRestore();
    await expect(outcome).resolves.toBeInstanceOf(ApprovalPendingError);
  });

  it("uses the fixed cap only when Core reported no expiry", async () => {
    const { adapter } = adapterWithPolls(() => ({
      verdict: "require_approval"
    }));

    const outcome = adapter
      .waitForApproval("wf", "run", "act", "review")
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);

    const error = await outcome;
    expect(error).toBeInstanceOf(ApprovalPendingError);
    expect((error as Error).message).toMatch(
      /Core reported no approval expiry/
    );
  });
});

describe("approval expiry and hard limit reach the waits", () => {
  let server: OpenBoxTestServer | undefined;

  beforeEach(() => {
    useFastApprovalPolls();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  async function options(
    handlers: OpenBoxServerHandlers,
    configOverrides: Record<string, unknown> = {}
  ) {
    server = await startOpenBoxServer(handlers);
    const config = parseOpenBoxConfig({
      apiKey: "obx_test_approval_lifetime",
      apiUrl: server.url,
      ...configOverrides
    });
    const client = new OpenBoxClient({
      apiKey: config.apiKey,
      apiUrl: config.apiUrl
    });
    return { client, config, spanProcessor: new OpenBoxSpanProcessor() };
  }

  it("reads approval_expiration_time from the verdict", () => {
    const verdict = GovernanceVerdictResponse.fromObject({
      approval_expiration_time: "2026-12-09T10:00:00Z",
      verdict: "require_approval"
    });

    expect(verdict.approvalExpirationTime).toBe("2026-12-09T10:00:00Z");
  });

  it("reads the hard limit from approvalMaxWaitMs or OPENBOX_APPROVAL_MAX_WAIT_MS", () => {
    const base = {
      apiKey: "obx_test_approval_limit",
      apiUrl: "http://localhost:8086"
    };

    expect(
      parseOpenBoxConfig({ ...base, approvalMaxWaitMs: 90_000 }, {})
        .approvalMaxWaitMs
    ).toBe(90_000);
    expect(
      parseOpenBoxConfig(base, { OPENBOX_APPROVAL_MAX_WAIT_MS: "45000" })
        .approvalMaxWaitMs
    ).toBe(45_000);
    expect(parseOpenBoxConfig(base, {}).approvalMaxWaitMs).toBeUndefined();
  });

  it("ends an agent's entry wait as expired at the verdict's expiry", async () => {
    const generate = vi.fn(async (_messages?: unknown, _options?: unknown) => ({
      text: "ran"
    }));
    const agent = wrapAgent(
      { generate, id: "expiring-agent", name: "Expiring Agent" },
      await options({
        evaluate: (body) =>
          body.signal_name === "user_input"
            ? {
                approval_expiration_time: isoIn(300),
                verdict: "require_approval"
              }
            : { verdict: "allow" },
        // Pending, with no expiry in the poll, so only the verdict's expiry can end the wait.
        approval: () => ({ verdict: "require_approval" })
      })
    );

    await expect(
      agent.generate("hello", { runId: "run-expiring" })
    ).rejects.toBeInstanceOf(ApprovalExpiredError);
    expect(generate).not.toHaveBeenCalled();
  });

  it("ends a tool's wait as expired at the verdict's expiry", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const tool = wrapTool(
      createTool({
        description: "Delete a record",
        id: "delete-record",
        inputSchema: z.object({ id: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        execute
      }),
      await options({
        evaluate: (body) =>
          body.event_type === "ActivityStarted"
            ? {
                approval_expiration_time: isoIn(300),
                verdict: "require_approval"
              }
            : { verdict: "allow" },
        approval: () => ({ verdict: "require_approval" })
      })
    );

    await expect(
      tool.execute?.({ id: "r-1" }, { agent: { toolCallId: "tc-1" } } as never)
    ).rejects.toBeInstanceOf(ApprovalExpiredError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("applies approvalMaxWaitMs as the hard limit of an entry wait", async () => {
    const generate = vi.fn(async (_messages?: unknown, _options?: unknown) => ({
      text: "ran"
    }));
    const agent = wrapAgent(
      { generate, id: "limited-agent", name: "Limited Agent" },
      await options(
        {
          evaluate: (body) =>
            body.signal_name === "user_input"
              ? {
                  approval_expiration_time: isoIn(30 * MINUTE),
                  verdict: "require_approval"
                }
              : { verdict: "allow" },
          approval: () => ({ verdict: "require_approval" })
        },
        { approvalMaxWaitMs: 200 }
      )
    );

    const started = Date.now();
    const run = agent.generate("hello", { runId: "run-limited" });

    await expect(run).rejects.toThrow(/still pending on the OpenBox platform/);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(generate).not.toHaveBeenCalled();
  });
});
