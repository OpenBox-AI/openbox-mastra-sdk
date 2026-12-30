/**
 * `MastraFrameworkAdapter` — Mastra's implementation of the base SDK's
 * `FrameworkAdapter` (`@openbox-ai/openbox-sdk/adapters`), the "ONE seam
 * where governance verdicts become framework-native effects" (base's own
 * doc comment). Mapping BLOCK/HALT/approval verdicts to Mastra-native error
 * classes lives HERE, not scattered across `wrap-*.ts`/`activity-runtime.ts`.
 *
 * Verdict -> error mapping is deliberately COARSER than base's default
 * `CoreAdapter`: base distinguishes BLOCK (`GovernanceBlockedError`) from
 * HALT (`GovernanceHaltError`); every existing Mastra call site has always
 * thrown `GovernanceHaltError` for BOTH (via `Verdict.shouldStop()`), and
 * consumers catch-by-class on it. Introducing a second, distinct error type
 * for BLOCK here would be an undocumented, unnecessary public API break, so
 * both verdicts map to `GovernanceHaltError` — see migration-notes.md.
 *
 * `waitForApproval` is the concrete "wire wrappers to base runtime" seam for
 * phase-06: it is the poll-until-decided implementation used both by
 * `handleApproval` (the base `FrameworkAdapter` contract: called BEFORE the
 * real operation runs, resolve = approved) AND by
 * `governance/activity-runtime.ts`'s inline-wait fallback (still local, but
 * no longer duplicating the loop) for Mastra's own completed-hook/approval
 * flow, which additionally needs `workflow.suspend()` context this generic
 * interface does not carry.
 */
import type { ActivityContext, EvaluationResult } from "@openbox-ai/openbox-sdk";
import type { FrameworkAdapter } from "@openbox-ai/openbox-sdk/adapters";

import {
  parseApprovalDecision,
  type ApprovalPollResponse,
  type OpenBoxClient
} from "../client/index.js";
import {
  ApprovalExpiredError,
  ApprovalPendingError,
  ApprovalRejectedError,
  GovernanceHaltError,
  Verdict
} from "../types/index.js";

export interface MastraApprovalWaitOptions {
  backoffMultiplier?: number;
  initialPollIntervalMs?: number;
  maxPollIntervalMs?: number;
  /**
   * Hard client-side limit (ms). When it runs out while Core still reports the
   * approval pending, the wait fails closed with `ApprovalPendingError`.
   * Unset: wait until Core decides or the approval expires.
   */
  timeoutMs?: number | undefined;
  /**
   * Limit (ms) used only when no hard limit is set and Core reported no
   * `approval_expiration_time`, so an approval with no known lifetime cannot
   * hang the run. Default 300 000.
   */
  fallbackTimeoutMs?: number | undefined;
}

export interface MastraFrameworkAdapterOptions {
  /** Default poll options `handleApproval` uses (the `FrameworkAdapter` interface method takes no options of its own). */
  approvalWaitOptions?: MastraApprovalWaitOptions;
  client: OpenBoxClient;
}

const DEFAULT_FALLBACK_TIMEOUT_MS = 300_000;
const DEFAULT_INITIAL_POLL_INTERVAL_MS = 2_500;
const DEFAULT_MAX_POLL_INTERVAL_MS = 15_000;
const DEFAULT_BACKOFF_MULTIPLIER = 2;

export class MastraFrameworkAdapter implements FrameworkAdapter {
  public readonly name = "mastra";
  readonly #client: OpenBoxClient;
  readonly #approvalWaitOptions: MastraApprovalWaitOptions;

  public constructor({ approvalWaitOptions, client }: MastraFrameworkAdapterOptions) {
    this.#client = client;
    this.#approvalWaitOptions = approvalWaitOptions ?? {};
  }

  public async handleApproval(
    result: EvaluationResult,
    context?: ActivityContext | null
  ): Promise<void> {
    // Core's evaluate response does NOT echo the workflow/run/activity IDs, so
    // the base runtime threads the originating context in. `result.raw` is only
    // a fallback for an older base runtime that predates the context argument.
    const workflowId = context?.workflowId || readRawString(result.raw, "workflow_id");
    const runId = context?.runId || readRawString(result.raw, "run_id");
    const activityId = context?.activityId || readRawString(result.raw, "activity_id");

    await this.waitForApproval(
      workflowId,
      runId,
      activityId,
      result.reason ?? undefined,
      this.#approvalWaitOptions,
      result.approvalExpirationTime
    );
  }

  public raiseLifecycleBlocked(result: EvaluationResult): never {
    throw new GovernanceHaltError(
      `Governance blocked: ${result.reason ?? "No reason provided"}`
    );
  }

  public raiseHookBlocked(result: EvaluationResult): never {
    throw new GovernanceHaltError(
      `Governance blocked: ${result.reason ?? "No reason provided"}`
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- intentional no-op; params kept to match the FrameworkAdapter call signature
  public onCompletedHookResult(_result: EvaluationResult, _context?: ActivityContext | null): void {
    // Mastra's completed-hook handling drives its OWN approval-suspend flow
    // (workflow.suspend / setPendingApproval) inline in
    // governance/activity-runtime.ts and otel/setup-openbox-opentelemetry.ts,
    // because it needs Mastra's workflow-suspend context, which this generic
    // seam does not carry. No-op here, matching base's default `CoreAdapter`.
  }

  /**
   * Poll until Core decides (allow-shaped -> resolve with Core's answer; rejected ->
   * `ApprovalRejectedError`) or the approval expires (`ApprovalExpiredError`).
   * The approval's lifetime is Core's: `expiresAt` (the verdict's
   * `approval_expiration_time`, updated by every poll that carries one). Once
   * it has passed with no terminal answer (polls failing or silent), the
   * approval is expired, never allowed. A client-side limit — the caller's
   * `timeoutMs`, else `fallbackTimeoutMs` when Core gave no expiry — fails
   * closed with `ApprovalPendingError`: the approval is still pending and the
   * operation does not run. Strict decision parsing (`parseApprovalDecision`)
   * at this human-approval trust boundary.
   */
  public async waitForApproval(
    workflowId: string,
    runId: string,
    activityId: string,
    pendingReason?: string,
    options: MastraApprovalWaitOptions = {},
    expiresAt?: string | null
  ): Promise<ApprovalPollResponse> {
    const startedAt = performance.now();
    const pendingError = () =>
      new ApprovalPendingError(
        `Approval for activity ${activityId} is still pending on the OpenBox ` +
          `platform after ${Math.round(performance.now() - startedAt)} ms ` +
          (options.timeoutMs !== undefined
            ? "(the client-side wait limit)"
            : "(Core reported no approval expiry)") +
          "; failing closed, the operation did not run." +
          (pendingReason ? ` Reason: ${pendingReason}` : "")
      );
    const maxPollIntervalMs = options.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS;
    const backoffMultiplier = options.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER;
    let pollIntervalMs = options.initialPollIntervalMs ?? DEFAULT_INITIAL_POLL_INTERVAL_MS;
    let expiresAtMs = parseApprovalExpiration(expiresAt);

    for (;;) {
      const limitMs =
        options.timeoutMs ??
        (expiresAtMs === null
          ? (options.fallbackTimeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS)
          : undefined);
      const limitAt = limitMs === undefined ? Infinity : startedAt + limitMs;

      // Only the caller's limit is monotonic. Core's expiry is wall-clock time.
      await delay(
        Math.ceil(
          Math.min(
            pollIntervalMs,
            limitAt - performance.now(),
            (expiresAtMs ?? Infinity) - Date.now()
          )
        )
      );

      const approval = await pollBeforeDeadline(
        signal =>
          this.#client.pollApproval({ activityId, runId, workflowId }, signal),
        limitAt,
        pendingError
      );

      if (approval) {
        const verdict = parseApprovalDecision(approval);

        // Decision first: an approval granted before its expiry is still
        // approved when the poll that reads it lands after the expiry (the
        // base SDK flags `expired` from the local clock alone).
        if (verdict === Verdict.ALLOW) {
          return approval;
        }

        if (approval.expired) {
          throw new ApprovalExpiredError(`Approval expired for activity ${activityId}`);
        }

        if (verdict !== null && Verdict.shouldStop(verdict)) {
          throw new ApprovalRejectedError(
            `Activity rejected: ${String(approval.reason ?? "Activity rejected")}`
          );
        }

        expiresAtMs =
          parseApprovalExpiration(approval.approval_expiration_time) ?? expiresAtMs;
      }

      if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
        throw new ApprovalExpiredError(`Approval expired for activity ${activityId}`);
      }

      pollIntervalMs = Math.min(
        maxPollIntervalMs,
        Math.ceil(pollIntervalMs * backoffMultiplier)
      );
    }
  }
}

async function pollBeforeDeadline(
  poll: (signal?: AbortSignal) => Promise<ApprovalPollResponse | null>,
  limitAt: number,
  pendingError: () => ApprovalPendingError
): Promise<ApprovalPollResponse | null> {
  if (limitAt === Infinity) return poll();
  const remaining = limitAt - performance.now();
  if (remaining <= 0) throw pendingError();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    function schedule(ms: number) {
      // Node truncates fractional delays and overflows above 2^31 - 1 ms.
      timer = setTimeout(() => {
        const left = limitAt - performance.now();
        if (left > 0) {
          schedule(left);
          return;
        }
        reject(pendingError());
        controller.abort();
      }, Math.min(Math.ceil(ms), 2_147_483_647));
    }
    schedule(remaining);
  });
  try {
    const response = await Promise.race([poll(controller.signal), timeout]);
    // A blocked event loop can deliver the response before a due timer.
    if (performance.now() >= limitAt) throw pendingError();
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Core's `approval_expiration_time` as epoch ms, or null when absent or
 * unparseable. Accepts ISO `Z`/offset and the space-separated DB form; a
 * zone-less time is UTC.
 *
 * ponytail: copy of the base SDK's `parseApprovalExpiration`
 * (OpenBox-AI/openbox-sdk-ts#9, unreleased); import it once that release is
 * the dependency.
 */
function parseApprovalExpiration(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw) {
    return null;
  }

  let normalized = raw.replace("Z", "+00:00").replace(" ", "T");

  if (!/[+-]\d{2}:?\d{2}$/.test(normalized)) {
    normalized += "+00:00";
  }

  const ms = new Date(normalized).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function readRawString(raw: Readonly<Record<string, unknown>>, key: string): string {
  const value = raw[key];
  return typeof value === "string" ? value : "";
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}
