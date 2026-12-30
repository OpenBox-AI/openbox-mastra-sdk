import { GovernanceAPIError, OpenBoxClient } from "../../src/index.js";
import {
  generateWorkloadPem,
  json,
  WorkloadCoreFake,
  WORKLOAD_API_KEY,
  WORKLOAD_API_URL
} from "../helpers/workload-core.js";

const PEM = generateWorkloadPem();
const EVENT = {
  activity_id: "act-1",
  activity_type: "deleteRecord",
  event_type: "ActivityStarted",
  run_id: "run-1",
  source: "workflow-telemetry",
  workflow_id: "wf-1",
  workflow_type: "wf-1"
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fetch that honours the abort signal, like the real one. */
function abortable(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      const abort = () =>
        reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      fetchImpl(input, init).then(resolve, reject);
    });
}

/** A client whose every governance call gets the same answer. */
function answering(
  status: number,
  body: string,
  onApiError: "fail_open" | "fail_closed",
  calls = { count: 0 }
) {
  const fetchImpl = (async () => {
    calls.count += 1;
    return new Response(body, {
      headers: { "content-type": "application/json" },
      status
    });
  }) as typeof fetch;
  return new OpenBoxClient({
    apiKey: "obx_test_contract_rules",
    apiUrl: "http://127.0.0.1:1",
    evaluateMaxRetries: 2,
    evaluateRetryBaseDelayMs: 0,
    fetch: fetchImpl,
    onApiError,
    timeoutSeconds: 2
  });
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("evaluate: the first attempt keeps the full timeout", () => {
  it("does not let a slow workload token shorten it into a fail-open", async () => {
    const core = new WorkloadCoreFake();
    const mintToken = core.token;
    core.token = async (call) => {
      await sleep(700); // identity setup takes 70% of the 1 s timeout
      return mintToken(call);
    };
    core.evaluate = async () => {
      await sleep(500); // Core answers inside the 1 s timeout
      return json(200, { reason: "policy says no", verdict: "block" });
    };
    const client = new OpenBoxClient({
      apiKey: WORKLOAD_API_KEY,
      apiUrl: WORKLOAD_API_URL,
      fetch: abortable(core.fetchImpl),
      identityMethod: "keycloak_workload",
      onApiError: "fail_open",
      timeoutSeconds: 1,
      workloadPrivateKey: PEM
    });

    const verdict = await client.evaluate(EVENT);

    expect(verdict?.verdict).toBe("block");
    expect(core.evaluateCalls).toHaveLength(1);
    client.close();
  });
});

describe("evaluate: a 2xx that is not a verdict blocks under every policy", () => {
  it.each([
    ["{}", "{}"],
    ["null", "null"],
    ["[]", "[]"],
    ["an unknown verdict", JSON.stringify({ verdict: "bogus" })],
    ["a null verdict beside an action", JSON.stringify({ action: "allow", verdict: null })],
    ["a blank verdict beside an action", JSON.stringify({ action: "allow", verdict: " " })],
    ["a non-string verdict beside an action", JSON.stringify({ action: "allow", verdict: 3 })],
    ["a prototype key", JSON.stringify({ verdict: "constructor" })],
    ["a padded verdict", JSON.stringify({ verdict: " block" })],
    ["a non-JSON page", "<html>proxy login</html>"]
  ])("%s", async (_label, body) => {
    for (const policy of ["fail_open", "fail_closed"] as const) {
      const calls = { count: 0 };
      await expect(
        answering(200, body, policy, calls).evaluate(EVENT)
      ).rejects.toBeInstanceOf(GovernanceAPIError);
      // A contract violation is not an outage: no retry.
      expect(calls.count).toBe(1);
    }
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("without a known verdict")
    );
  });
});

describe("evaluate: another 4xx is not retried", () => {
  it.each([408, 425, 429])("HTTP %s follows onApiError once, logged at ERROR", async (status) => {
    const calls = { count: 0 };
    const body = JSON.stringify({ code: status, message: "slow down" });

    await expect(answering(status, body, "fail_open", calls).evaluate(EVENT)).resolves.toBeNull();

    expect(calls.count).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`allowed without policy evaluation (fail_open): Governance API error: HTTP ${status}`)
    );
  });
});
