import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { OpenBoxClient as BaseOpenBoxClient } from "@openbox-ai/openbox-sdk/client";
import type { JsonValue } from "@openbox-ai/openbox-sdk";
import type { OpenBoxConfig as BaseOpenBoxConfig } from "@openbox-ai/openbox-sdk/config";

import {
  GovernanceAPIError,
  GovernanceRefusalError,
  GovernanceVerdictResponse,
  OpenBoxAuthError,
  Verdict
} from "../types/index.js";
import {
  resolveBaseOpenBoxConfig,
  secretConfigFields,
  type OpenBoxIdentityOptions
} from "../config/base-config.js";
import type { OpenBoxConfig } from "../config/openbox-config.js";

export type {
  WorkloadBootstrapDocument,
  WorkloadIdentitySource,
  WorkloadTransitionProofOptions,
  WorkloadTransitionProofResult
} from "@openbox-ai/openbox-sdk/client";

export type OpenBoxApiErrorPolicy = "fail_open" | "fail_closed";

export interface OpenBoxClientOptions extends OpenBoxIdentityOptions {
  apiKey: string;
  apiUrl: string;
  evaluateMaxRetries?: number | undefined;
  evaluateRetryBaseDelayMs?: number | undefined;
  fetch?: typeof fetch;
  onApiError?: OpenBoxApiErrorPolicy | undefined;
  timeoutSeconds?: number | undefined;
}

export interface ApprovalPollRequest {
  activityId: string;
  runId: string;
  workflowId: string;
}

export interface ApprovalPollResponse {
  action?: string | undefined;
  approval_expiration_time?: string | null | undefined;
  expired?: boolean | undefined;
  reason?: string | undefined;
  verdict?: string | undefined;
  [key: string]: unknown;
}

/** Mastra response/payload compatibility over one base client and token cache. */
export class OpenBoxClient {
  public readonly agentDid: string | undefined;
  public readonly agentPrivateKey: string | undefined;
  public readonly apiKey: string;
  public readonly apiUrl: string;
  public readonly evaluateMaxRetries: number;
  public readonly evaluateRetryBaseDelayMs: number;
  public readonly onApiError: OpenBoxApiErrorPolicy;
  public readonly timeoutSeconds: number;
  /** Resolved connection identity; an injected client remains authoritative. */
  public readonly config: BaseOpenBoxConfig;

  readonly #client: BaseOpenBoxClient;
  readonly #debugEnabled = isOpenBoxDebugEnabled();

  public constructor(options: OpenBoxClientOptions) {
    // Direct construction is explicit-only; parseOpenBoxConfig resolves envs.
    this.config = resolveBaseOpenBoxConfig(options, {});
    this.agentDid = this.config.agentDid ?? undefined;
    this.agentPrivateKey = this.config.agentPrivateKey ?? undefined;
    this.apiKey = this.config.apiKey;
    this.apiUrl = this.config.apiUrl;
    this.evaluateMaxRetries = Math.max(
      0,
      Math.floor(options.evaluateMaxRetries ?? 0)
    );
    this.evaluateRetryBaseDelayMs = Math.max(
      0,
      Math.floor(options.evaluateRetryBaseDelayMs ?? 150)
    );
    this.onApiError = options.onApiError ?? "fail_open";
    this.timeoutSeconds = this.config.timeoutSeconds;
    const transport = options.fetch ?? globalThis.fetch;
    this.#client = BaseOpenBoxClient.fromConfig(this.config, {
      fetchImpl: async (input, init) => {
        // Retain Mastra's JSON content type for unsigned Core requests. The
        // base SDK's token exchange already sets its form content type.
        const headers = new Headers(init?.headers);
        if (!headers.has("Content-Type"))
          headers.set("Content-Type", "application/json");
        const call = coreCalls.getStore();
        if (!call || !isGovernanceRequest(input)) {
          return transport(input, { ...init, headers });
        }
        // The retry budget starts at the first governance request, so identity
        // setup (a token or bootstrap fetch) never shortens the first attempt:
        // it keeps the base SDK's full timeout. A retry gets what is left.
        const budget = call.budget;
        if (budget) {
          // One ID for every attempt of an evaluate: Core replays its first
          // verdict (Idempotency-Key) and meters it once (X-Request-ID; without
          // it Core mints one per attempt). Not part of the AIP signature.
          headers.set("Idempotency-Key", budget.requestId);
          headers.set("X-Request-ID", budget.requestId);
        }
        let signal = init?.signal;
        if (budget && budget.deadline === undefined) {
          budget.deadline = performance.now() + this.timeoutSeconds * 1000;
        } else if (budget?.deadline !== undefined) {
          signal = AbortSignal.any([
            ...(init?.signal ? [init.signal] : []),
            AbortSignal.timeout(
              Math.max(1, Math.floor(budget.deadline - performance.now()))
            )
          ]);
        }
        const response = await transport(input, {
          ...init,
          headers,
          ...(signal ? { signal } : {})
        });
        // The base SDK only sees a status; read Core's refusal body here.
        if (response.status !== 200) {
          call.refusal = refusalFromBody(
            response.status,
            await readJsonBody(response.clone())
          );
        }
        return response;
      }
    });
  }

  public static fromConfig(
    config: OpenBoxConfig,
    options: { fetch?: typeof fetch } = {}
  ): OpenBoxClient {
    return new OpenBoxClient({
      ...config,
      // Secret fields are non-enumerable on a redacted config, so a spread
      // drops them; pass them on explicitly.
      ...secretConfigFields(config),
      ...options,
      timeoutSeconds: config.governanceTimeout
    });
  }

  public async validateApiKey(): Promise<void> {
    await this.#client.validateApiKey();
  }

  public async evaluate(
    payload: Record<string, unknown>
  ): Promise<GovernanceVerdictResponse | null> {
    const normalized = normalizeEvaluatePayload(payload);
    if (this.#debugEnabled) {
      console.info(
        "[openbox-sdk] evaluate.request",
        summarizeEvaluatePayload(normalized)
      );
    }
    // Core's refusal contract: a refusal (401/402/403 or `refusal: true`)
    // always throws and is never retried, whatever `onApiError` says. An
    // outage is retried, but only inside the timeout: the first attempt gets
    // all of it, a retry only what a fast failure left. Then `onApiError`.
    // A credential failure (token, bootstrap, signing) throws from the base
    // SDK before any request; every gate blocks on a thrown error.
    const budget: RetryBudget = { requestId: randomUUID() };
    for (let attempt = 0; ; attempt += 1) {
      const call: CoreCall = { budget };
      let result: Awaited<ReturnType<BaseOpenBoxClient["evaluate"]>>;
      try {
        result = await coreCalls.run(call, () =>
          this.#client.evaluate(normalized as JsonValue)
        );
      } catch (error) {
        if (call.refusal) throw refusalError(call.refusal, error);
        if (isUnparseableBody(error)) throw notAVerdict(error.message);
        if (
          isRetryableEvaluateError(error) &&
          (await this.#retryWithinBudget(attempt, budget))
        )
          continue;
        throw error;
      }
      const refusal = call.refusal ?? refusalFromBody(200, result.raw);
      if (refusal) throw refusalError(refusal);
      // Keep Mastra's null-on-outage API. Retry by making a new base call so
      // each attempt prepares its own identity proof; never replay auth errors.
      // Only a locally synthesized outage result has no raw response. A
      // server verdict (including BLOCK) must survive its fallback flag.
      if (result.fallbackUsed && Object.keys(result.raw).length === 0) {
        const reason = result.reason ?? "Governance API unavailable";
        if (reason.startsWith(UNPARSEABLE_BODY)) throw notAVerdict(reason);
        if (
          isRetryableOutage(reason) &&
          (await this.#retryWithinBudget(attempt, budget))
        )
          continue;
        console.error(
          "[openbox-sdk] OpenBox governance unavailable — action allowed without " +
            `policy evaluation (${this.onApiError}): ${reason}`
        );
        return null;
      }
      // A 2xx without a known verdict would parse as a silent ALLOW.
      if (!isVerdictBody(result.raw)) {
        throw notAVerdict(JSON.stringify(result.raw).slice(0, 200));
      }
      if (this.#debugEnabled) {
        console.info("[openbox-sdk] evaluate.response", {
          event_type: normalized.event_type,
          verdict: result.verdict,
          action: result.action
        });
      }
      return GovernanceVerdictResponse.fromObject(result.raw);
    }
  }

  public async pollApproval(
    payload: ApprovalPollRequest,
    signal?: AbortSignal
  ): Promise<ApprovalPollResponse | null> {
    if (this.#debugEnabled) {
      console.info("[openbox-sdk] approval.request", {
        activity_id: payload.activityId,
        run_id: payload.runId,
        workflow_id: payload.workflowId
      });
    }
    const call: CoreCall = {};
    let result: Awaited<ReturnType<BaseOpenBoxClient["pollApproval"]>>;
    try {
      result = await coreCalls.run(call, () =>
        this.#client.pollApproval(
          payload.workflowId,
          payload.runId,
          payload.activityId,
          signal
        )
      );
    } catch (error) {
      if (call.refusal) throw refusalError(call.refusal, error);
      throw error;
    }
    // A refused poll is not "still pending": end the wait.
    const refusal = call.refusal ?? refusalFromBody(200, result?.raw);
    if (refusal) throw refusalError(refusal);
    if (this.#debugEnabled) {
      console.info("[openbox-sdk] approval.response", {
        action: result?.action,
        verdict: result?.verdict,
        expired: result?.expired
      });
    }
    // Base checks expiry before recording raw; keep Mastra's passthrough shape.
    return result ? result.raw : null;
  }

  /** Wait before an outage retry; false when no retry or budget is left. */
  async #retryWithinBudget(attempt: number, budget: RetryBudget): Promise<boolean> {
    const waitMs = this.evaluateRetryBaseDelayMs * 2 ** attempt;
    if (
      attempt >= this.evaluateMaxRetries ||
      budget.deadline === undefined ||
      budget.deadline - performance.now() <= waitMs
    ) {
      return false;
    }
    if (this.#debugEnabled) {
      console.warn("[openbox-sdk] evaluate.retry", {
        attempt: attempt + 1,
        wait_ms: waitMs
      });
    }
    await delay(waitMs);
    return true;
  }

  public identityMetadata(): ReturnType<BaseOpenBoxClient["identityMetadata"]> {
    return this.#client.identityMetadata();
  }

  public refreshIdentityMetadata(): ReturnType<
    BaseOpenBoxClient["refreshIdentityMetadata"]
  > {
    return this.#client.refreshIdentityMetadata();
  }

  public workloadIdentityMetadata(): ReturnType<
    BaseOpenBoxClient["workloadIdentityMetadata"]
  > {
    return this.#client.workloadIdentityMetadata();
  }

  public refreshWorkloadIdentity(): ReturnType<
    BaseOpenBoxClient["refreshWorkloadIdentity"]
  > {
    return this.#client.refreshWorkloadIdentity();
  }

  public proveWorkloadIdentityTransition(
    options: Parameters<BaseOpenBoxClient["proveWorkloadIdentityTransition"]>[0]
  ): ReturnType<BaseOpenBoxClient["proveWorkloadIdentityTransition"]> {
    return this.#client.proveWorkloadIdentityTransition(options);
  }

  public close(): void {
    this.#client.close();
  }

  public toJSON(): Record<string, unknown> {
    return this.#client.toJSON();
  }

  public [Symbol.for("nodejs.util.inspect.custom")](): Record<string, unknown> {
    return this.toJSON();
  }
}

/**
 * Strict HITL approval-decision parsing (migration-notes.md "approval wire
 * format" — base wins). Mirrors base's `ApprovalResult`-internal decision
 * vocabulary: an explicit, closed set of accepted decision strings; anything
 * outside it (garbled/unknown/missing) resolves to `null` (still pending) —
 * NEVER an implicit ALLOW. Call sites previously used the lenient
 * evaluate-path parser (`Verdict.fromString`, which defaults unknown -> ALLOW)
 * for this human-approval trust boundary; that was too loose (an unrecognized
 * decision string would silently approve).
 */
const APPROVAL_DECISION_VOCABULARY = new Set<string>([
  "allow",
  "constrain",
  "require_approval",
  "request_approval",
  "block",
  "halt",
  "continue",
  "stop"
]);

export function parseApprovalDecision(
  approval: Pick<ApprovalPollResponse, "action" | "verdict">
): Verdict | null {
  // Match base's `ApprovalResult.fromDict`: an empty/whitespace `action` is
  // ABSENT, not present-but-blank — it must fall through to `verdict` rather
  // than shadow it. `approval.action ?? approval.verdict` was wrong here
  // because `??` only falls through on null/undefined, not on `""`, so
  // `{action:"", verdict:"allow"}` resolved to `""` (pending) forever instead
  // of reading the `verdict` fallback.
  const action =
    typeof approval.action === "string" && approval.action.trim().length > 0
      ? approval.action
      : undefined;
  const raw = action !== undefined ? action : approval.verdict;

  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }

  const normalized = raw.trim().toLowerCase().replaceAll("-", "_");

  return APPROVAL_DECISION_VOCABULARY.has(normalized)
    ? Verdict.fromString(normalized)
    : null;
}

function isOpenBoxDebugEnabled(): boolean {
  const value = process.env.OPENBOX_DEBUG?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function summarizeEvaluatePayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const spanSummary = summarizeSpans(payload.spans);

  return {
    activity_id: payload.activity_id,
    activity_type: payload.activity_type,
    event_type: payload.event_type,
    has_activity_input: payload.activity_input !== undefined,
    has_activity_output: payload.activity_output !== undefined,
    has_error: payload.error !== undefined,
    has_goal:
      typeof payload.goal === "string" && payload.goal.trim().length > 0,
    has_signal_args: payload.signal_args !== undefined,
    has_spans: spanSummary.hasSpans,
    has_workflow_input: payload.workflow_input !== undefined,
    has_workflow_output: payload.workflow_output !== undefined,
    hook_stage:
      payload.hook_trigger === true ? spanSummary.latestSpanStage : undefined,
    run_id: payload.run_id,
    span_count:
      typeof payload.span_count === "number"
        ? payload.span_count
        : spanSummary.detectedSpanCount,
    synthetic_model_usage_span: spanSummary.syntheticModelUsageSpan,
    workflow_model_id:
      typeof payload.model_id === "string" ? payload.model_id : undefined,
    workflow_model_provider:
      typeof payload.model_provider === "string"
        ? payload.model_provider
        : typeof payload.provider === "string"
          ? payload.provider
          : undefined,
    workflow_id: payload.workflow_id,
    workflow_type: payload.workflow_type
  };
}

function normalizeEvaluatePayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...payload };
  const eventType =
    typeof normalized.event_type === "string"
      ? normalized.event_type
      : undefined;
  const legacyHookSpan = extractLegacyHookSpanFromTrigger(
    normalized.hook_trigger
  );
  const normalizedHookTrigger = normalizeHookTrigger(normalized.hook_trigger);

  if (normalizedHookTrigger !== undefined) {
    normalized.hook_trigger = normalizedHookTrigger;
  }

  if (eventType === "ActivityCompleted") {
    const normalizedSpans =
      normalizeSpansField(normalized.spans) ??
      (legacyHookSpan ? [legacyHookSpan] : undefined);

    if (normalizedHookTrigger === true || legacyHookSpan !== undefined) {
      normalized.hook_trigger = true;
      normalized.spans = normalizedSpans ?? [];
      normalized.span_count = (normalized.spans as unknown[]).length;
      return normalized;
    }

    delete normalized.spans;
    delete normalized.hook_trigger;
    normalized.span_count = 0;

    return normalized;
  }

  if (eventType === "ActivityStarted") {
    const normalizedSpans =
      normalizeSpansField(normalized.spans) ??
      (legacyHookSpan ? [legacyHookSpan] : undefined);

    if (normalizedSpans !== undefined) {
      normalized.spans = normalizedSpans;
      normalized.span_count = normalizedSpans.length;
      return normalized;
    }

    if (normalized.hook_trigger === true) {
      normalized.spans = [];
      normalized.span_count = 0;
    }
  }

  return normalized;
}

function normalizeHookTrigger(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return value !== 0;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();

    if (
      normalized === "true" ||
      normalized === "1" ||
      normalized === "yes" ||
      normalized === "on"
    ) {
      return true;
    }

    if (
      normalized === "false" ||
      normalized === "0" ||
      normalized === "no" ||
      normalized === "off" ||
      normalized.length === 0
    ) {
      return false;
    }
  }

  if (typeof value === "object") {
    return value !== null;
  }

  return Boolean(value);
}

function extractLegacyHookSpanFromTrigger(
  value: unknown
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const hasHookShape =
    typeof record.type === "string" ||
    typeof record.hook_type === "string" ||
    typeof record.stage === "string" ||
    typeof record.method === "string" ||
    typeof record.url === "string" ||
    typeof record.http_method === "string" ||
    typeof record.http_url === "string" ||
    typeof record.db_operation === "string" ||
    typeof record.db_statement === "string" ||
    typeof record.file_operation === "string" ||
    typeof record.file_path === "string" ||
    typeof record.function === "string";

  if (!hasHookShape) {
    return undefined;
  }

  const normalized: Record<string, unknown> = {
    ...record
  };

  if (
    typeof normalized.type === "string" &&
    typeof normalized.hook_type !== "string"
  ) {
    normalized.hook_type = normalized.type;
  }

  delete normalized.type;
  return normalized;
}

function normalizeSpansField(
  value: unknown
): Record<string, unknown>[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value.filter(
      (span) => span !== null && typeof span === "object"
    ) as Record<string, unknown>[];
  }

  if (value !== null && typeof value === "object") {
    return [value as Record<string, unknown>];
  }

  return [];
}

function summarizeSpans(spans: unknown): {
  detectedSpanCount: number;
  hasSpans: boolean;
  latestSpanStage: string | undefined;
  syntheticModelUsageSpan: boolean;
} {
  if (!Array.isArray(spans)) {
    return {
      detectedSpanCount: 0,
      hasSpans: false,
      latestSpanStage: undefined,
      syntheticModelUsageSpan: false
    };
  }

  const spanList = spans as unknown[];
  const latestSpan =
    spanList.length > 0 ? spanList[spanList.length - 1] : undefined;
  const latestSpanStage =
    latestSpan && typeof latestSpan === "object"
      ? (() => {
          const stage = (latestSpan as Record<string, unknown>).stage;

          return typeof stage === "string" ? stage : undefined;
        })()
      : undefined;

  return {
    detectedSpanCount: spanList.length,
    hasSpans: spanList.length > 0,
    latestSpanStage,
    syntheticModelUsageSpan: spanList.some((span) => {
      if (!span || typeof span !== "object") {
        return false;
      }

      return (
        (span as Record<string, unknown>).name ===
        "openbox.synthetic.model_usage"
      );
    })
  };
}

/** Per-call state shared between `evaluate`/`pollApproval` and the transport. */
interface CoreCall {
  /** Evaluate only: the retry budget shared by every attempt of one call. */
  budget?: RetryBudget;
  /** Set when Core refused the call. */
  refusal?: CoreRefusal | undefined;
}

interface RetryBudget {
  /** `performance.now()` deadline, set when the first governance request goes out. */
  deadline?: number;
  /** Sent as Idempotency-Key and X-Request-ID on every attempt. */
  requestId: string;
}

interface CoreRefusal {
  status: number;
  message: string;
  refusalReason: string | null;
  upgradeUrl: string | null;
}

const coreCalls = new AsyncLocalStorage<CoreCall>();
const REFUSAL_STATUSES = new Set([401, 402, 403]);
const UNPARSEABLE_BODY = "Governance API returned unparseable body";

// Every decision name Core sends (v1.1 verdicts + v1.0 actions), normalized the
// way the base SDK's `verdictFromString` normalizes (lower-case, `-` → `_`).
const KNOWN_DECISIONS = new Set([
  "allow",
  "constrain",
  "require_approval",
  "request_approval",
  "block",
  "halt",
  "continue",
  "stop"
]);

/**
 * True when `body` is a verdict the base parser reads as Core meant it: a JSON
 * object whose decision is a known name. The v1.0 `action` counts only when the
 * `verdict` key is absent: a broken verdict is never replaced by the action
 * beside it. Anything else would parse lenient as ALLOW.
 *
 * ponytail: copy of `isVerdictBody` in OpenBox-AI/openbox-sdk-ts#9
 * (unreleased); the base client does this check itself once it is the
 * dependency, and this copy can go.
 */
function isVerdictBody(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  const decision = "verdict" in record ? record.verdict : record.action;
  return (
    typeof decision === "string" &&
    KNOWN_DECISIONS.has(decision.toLowerCase().replace(/-/g, "_"))
  );
}

function isUnparseableBody(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(UNPARSEABLE_BODY);
}

/**
 * A 2xx that is not a verdict (an empty body, `null`, an unknown verdict name,
 * not JSON) is a contract violation, not an outage: it blocks under every
 * `onApiError` policy. ponytail: a body that breaks off while being read also
 * lands here (the base SDK reports both as unparseable); #9 retries that one
 * as an outage.
 */
function notAVerdict(detail: string): GovernanceAPIError {
  console.error(
    "[openbox-sdk] OpenBox Core answered evaluate without a known verdict " +
      `(${detail}); contract violation, blocking regardless of onApiError.`
  );
  return new GovernanceAPIError(
    `OpenBox Core answered evaluate without a known verdict (${detail}). This is a ` +
      "contract violation, not an outage, so it blocks under every onApiError policy."
  );
}

function isGovernanceRequest(input: Parameters<typeof fetch>[0]): boolean {
  const url = input instanceof Request ? input.url : String(input);
  return /\/governance\/(evaluate|approval)$/.test(new URL(url).pathname);
}

/**
 * A refusal is status 401/402/403 or `refusal: true` (which wins over the
 * status). Lenient: a missing or non-JSON body still refuses on the status.
 */
function refusalFromBody(status: number, body: unknown): CoreRefusal | undefined {
  const record =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  if (record.refusal !== true && !REFUSAL_STATUSES.has(status)) return undefined;
  const text = (key: string): string | null => {
    const value = record[key];
    return typeof value === "string" && value ? value : null;
  };
  return {
    status,
    message: text("message") ?? `HTTP ${status}`,
    refusalReason: text("refusal_reason"),
    upgradeUrl: text("upgrade_url")
  };
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown;
  } catch {
    return null;
  }
}

/**
 * The error a refusal throws. A 401/403 keeps the base SDK's auth error, which
 * callers catch by class (the base already logged it at ERROR); anything else
 * becomes `GovernanceRefusalError` with Core's message and reason.
 */
function refusalError(refusal: CoreRefusal, cause?: unknown): Error {
  if (cause instanceof Error && (refusal.status === 401 || refusal.status === 403)) {
    return cause;
  }
  const error = new GovernanceRefusalError(refusal.message, {
    httpStatus: refusal.status,
    refusalReason: refusal.refusalReason,
    upgradeUrl: refusal.upgradeUrl,
    cause
  });
  console.error(
    `[openbox-sdk] ${error.message} Blocking regardless of onApiError; not retried.`
  );
  return error;
}

function isRetryableEvaluateError(error: unknown): boolean {
  // Workload acquisition errors inherit OpenBoxAuthError, even for outages.
  return (
    !(error instanceof OpenBoxAuthError) &&
    error instanceof GovernanceAPIError &&
    isRetryableOutage(error.message)
  );
}

/** Timeouts, network errors and 5xx; another 4xx (408/425/429 too) is not retried. */
function isRetryableOutage(message: string): boolean {
  return (
    /^Governance API unreachable:/.test(message) ||
    /^Governance API error: HTTP 5\d\d\b/.test(message)
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
