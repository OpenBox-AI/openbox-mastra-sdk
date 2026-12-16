import { OpenBoxClient as BaseOpenBoxClient } from "@openbox-ai/openbox-sdk/client";
import type { JsonValue } from "@openbox-ai/openbox-sdk";
import type { OpenBoxConfig as BaseOpenBoxConfig } from "@openbox-ai/openbox-sdk/config";

import {
  GovernanceAPIError,
  GovernanceVerdictResponse,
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

export type OpenBoxApiErrorPolicy = "fail_closed";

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
    this.onApiError = options.onApiError ?? "fail_closed";
    this.timeoutSeconds = this.config.timeoutSeconds;
    const transport = options.fetch ?? globalThis.fetch;
    if (BaseOpenBoxClient.protectedEvaluationVersion !== 1) {
      throw new Error(
        "Upgrade the OpenBox TypeScript SDK for protected evaluations"
      );
    }
    this.#client = BaseOpenBoxClient.fromConfig(this.config, {
      fetchImpl: (input, init) => {
        // Retain Mastra's JSON content type for unsigned Core requests. The
        // base SDK's token exchange already sets its form content type.
        const headers = new Headers(init?.headers);
        if (!headers.has("Content-Type"))
          headers.set("Content-Type", "application/json");
        return transport(input, { ...init, headers });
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
    // The base client owns the immutable action, signing and retry deadline.
    const result = await this.#client.evaluate(normalized as JsonValue);
    if (
      result.raw.verdict !== result.verdict ||
      result.verdict === "constrain"
    ) {
      throw new GovernanceAPIError(
        "Missing decision or unsupported governance constraint"
      );
    }
    return GovernanceVerdictResponse.fromObject(result.raw);
  }

  public async pollApproval(
    payload: ApprovalPollRequest
  ): Promise<ApprovalPollResponse | null> {
    if (this.#debugEnabled) {
      console.info("[openbox-sdk] approval.request", {
        activity_id: payload.activityId,
        run_id: payload.runId,
        workflow_id: payload.workflowId
      });
    }
    const result = await this.#client.pollApproval(
      payload.workflowId,
      payload.runId,
      payload.activityId
    );
    if (this.#debugEnabled) {
      console.info("[openbox-sdk] approval.response", {
        action: result?.action,
        verdict: result?.verdict,
        expired: result?.expired
      });
    }
    if (!result) return null;
    return {
      ...result.raw,
      action: result.action ?? undefined,
      verdict: result.verdict ?? undefined,
      expired: result.expired
    };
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

/** Only the current poll action can authorize resumption. */
export function parseApprovalDecision(
  approval: ApprovalPollResponse
): Verdict | null {
  const action = approval.action;
  if (
    !action ||
    !["allow", "block", "halt", "require_approval"].includes(action)
  )
    return null;
  if (approval.verdict !== undefined && action !== approval.verdict)
    return Verdict.BLOCK;
  if (
    action === "allow" &&
    (approval.expired ||
      !(
        approval.approval_expiration_time &&
        Date.parse(approval.approval_expiration_time) > Date.now()
      ))
  ) {
    return Verdict.BLOCK;
  }
  return Verdict.fromString(action);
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
