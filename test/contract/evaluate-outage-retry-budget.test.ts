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

describe("OpenBoxClient.evaluate retry identity", () => {
  it("sends one X-Request-ID and Idempotency-Key on every attempt, so Core meters the evaluate once", async () => {
    const seen: Array<{ idempotencyKey: string | null; requestId: string | null }> = [];
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith("/governance/evaluate")) {
        return new Response("{}", { status: 404 });
      }
      const headers = new Headers(init?.headers);
      seen.push({
        idempotencyKey: headers.get("idempotency-key"),
        requestId: headers.get("x-request-id")
      });
      calls += 1;
      return calls === 1 || calls === 2
        ? new Response(JSON.stringify({ message: "down" }), { status: 503 })
        : new Response(JSON.stringify({ verdict: "allow" }), { status: 200 });
    };
    const client = new OpenBoxClient({
      apiKey: "obx_test_request_id",
      apiUrl: "http://127.0.0.1:9",
      evaluateMaxRetries: 2,
      evaluateRetryBaseDelayMs: 1,
      fetch: fetchImpl,
      onApiError: "fail_open",
      timeoutSeconds: 5
    });

    await client.evaluate({ event_type: "WorkflowStarted" });
    await client.evaluate({ event_type: "WorkflowStarted" });

    expect(seen).toHaveLength(4);
    const first = seen[0]!;
    expect(first.requestId).toBeTruthy();
    expect(first.idempotencyKey).toBe(first.requestId);
    expect(seen.slice(0, 3)).toEqual([first, first, first]);
    // A new evaluate is a new request.
    expect(seen[3]!.requestId).toBeTruthy();
    expect(seen[3]!.requestId).not.toBe(first.requestId);
  });
});
