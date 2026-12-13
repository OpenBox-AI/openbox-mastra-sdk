import { MastraFrameworkAdapter } from "../../src/index.js";

/**
 * Keep the real approval poll loop, with millisecond pauses and (unless the
 * caller set one) a 5 s hard limit, so a test waits milliseconds and can
 * never hang. Call it in
 * `beforeEach`; `vi.restoreAllMocks()` undoes it.
 */
export function useFastApprovalPolls(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call(this) below
  const realWait = MastraFrameworkAdapter.prototype.waitForApproval;
  vi.spyOn(
    MastraFrameworkAdapter.prototype,
    "waitForApproval"
  ).mockImplementation(function (
    this: MastraFrameworkAdapter,
    ...args: Parameters<typeof realWait>
  ) {
    const [workflowId, runId, activityId, reason, options, ...rest] = args;
    return realWait.call(
      this,
      workflowId,
      runId,
      activityId,
      reason,
      {
        ...options,
        initialPollIntervalMs: 5,
        maxPollIntervalMs: 10,
        timeoutMs: options?.timeoutMs ?? 5_000
      },
      ...rest
    );
  });
}
