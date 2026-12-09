import { OpenBoxClient } from "../../src/index.js";
import {
  startOpenBoxServer,
  type OpenBoxTestServer
} from "../helpers/openbox-server.js";

let server: OpenBoxTestServer | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

function evaluateAttempts(target: OpenBoxTestServer): number {
  return target.requests.filter(
    (r) => r.pathname === "/api/v1/governance/evaluate"
  ).length;
}

describe("OpenBoxClient.evaluate outages (fail_open)", () => {
  it("retries a timed-out outage only inside the timeout, then fails open with an ERROR log", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let calls = 0;
    server = await startOpenBoxServer({
      async evaluate() {
        calls += 1;
        if (calls === 1) {
          // A fast failure leaves most of the budget for a retry.
          return {
            body: { code: 503, message: "unavailable" },
            statusCode: 503
          };
        }
        // The retry hangs past the budget: it gets only what is left of it.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return { verdict: "allow" };
      }
    });
    const client = new OpenBoxClient({
      apiKey: "obx_test_outage_budget",
      apiUrl: server.url,
      evaluateMaxRetries: 2,
      evaluateRetryBaseDelayMs: 20,
      onApiError: "fail_open",
      timeoutSeconds: 0.6
    });

    const startedAt = performance.now();
    const verdict = await client.evaluate({ event_type: "WorkflowStarted" });
    const elapsedMs = performance.now() - startedAt;

    expect(verdict).toBeNull();
    // One retry, cut at the deadline; no third attempt with a fresh timeout.
    expect(evaluateAttempts(server)).toBe(2);
    expect(elapsedMs).toBeLessThan(950);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("allowed without policy evaluation (fail_open)")
    );
  });

  it("does not retry another 4xx, and logs the fail-open at ERROR", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    server = await startOpenBoxServer({
      evaluate: () => ({
        body: { code: 400, message: "invalid event_type" },
        statusCode: 400
      })
    });
    const client = new OpenBoxClient({
      apiKey: "obx_test_request_error",
      apiUrl: server.url,
      evaluateMaxRetries: 2,
      evaluateRetryBaseDelayMs: 0,
      onApiError: "fail_open"
    });

    await expect(
      client.evaluate({ event_type: "WorkflowStarted" })
    ).resolves.toBeNull();

    expect(evaluateAttempts(server)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /allowed without policy evaluation \(fail_open\): .*HTTP 400/
      )
    );
  });
});
