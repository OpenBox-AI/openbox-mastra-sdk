/**
 * Error hierarchy — delegated to the base SDK (`@openbox-ai/openbox-sdk`).
 *
 * Base owns the full hierarchy (constructors, `name` assignment via
 * `new.target`, and message-building for `GuardrailsValidationError`). Only
 * two Mastra-specific pieces remain local:
 *  - `ApprovalPendingError`: no base equivalent — Mastra uses it to signal
 *    "still waiting" control flow (workflow-suspend retries), a concept the
 *    base SDK's blocking `ApprovalPoller` does not model.
 *  - `GuardrailsValidationError` re-export: base's constructor takes
 *    `string[] | null` (joins internally); every Mastra call site already
 *    passes one pre-joined message string. `[message]` reproduces the exact
 *    original message text (`[x].join("; ") === x`), so no wrapper is needed
 *    beyond re-exporting the class directly — callers pass the string as-is.
 */
export {
  ApprovalExpiredError,
  ApprovalRejectedError,
  ApprovalTimeoutError,
  ContractError,
  GovernanceAPIError,
  GovernanceBlockedError,
  GovernanceHaltError,
  GuardrailsValidationError,
  OpenBoxAuthError,
  OpenBoxConfigError,
  OpenBoxError,
  OpenBoxInsecureURLError,
  OpenBoxNetworkError,
  OpenBoxSigningError,
  OpenBoxWorkloadAuthError,
  extractGovernanceError,
  mapSigningError
} from "@openbox-ai/openbox-sdk";

import { GovernanceBlockedError, OpenBoxError } from "@openbox-ai/openbox-sdk";

/**
 * Raised while a HITL approval is still outstanding (no base equivalent).
 * Mastra-specific: signals "not yet decided" so callers can suspend/retry
 * instead of failing the operation outright.
 */
export class ApprovalPendingError extends OpenBoxError {}

/**
 * Raised when OpenBox Core deliberately refuses a governance request: HTTP
 * 402, or any error body with `refusal: true` (e.g. `EVALUATION_CAP_REACHED`,
 * `LICENSE_INVALID`). A refusal is not an outage: it always blocks, is never
 * retried, and `onApiError` does not apply. A 401/403 keeps the base SDK's
 * auth error class and is treated the same way.
 *
 * ponytail: local copy of the base SDK's `GovernanceRefusalError`
 * (OpenBox-AI/openbox-sdk-ts#9, unreleased); delete it and re-export base's
 * once the dependency is bumped to that release.
 */
export class GovernanceRefusalError extends GovernanceBlockedError {
  readonly httpStatus: number;
  readonly refusalReason: string | null;
  readonly upgradeUrl: string | null;

  constructor(
    message: string,
    options: {
      httpStatus: number;
      refusalReason?: string | null;
      upgradeUrl?: string | null;
      cause?: unknown;
    }
  ) {
    const refusalReason = options.refusalReason ?? null;
    const upgradeUrl = options.upgradeUrl ?? null;
    const detail = refusalReason
      ? `HTTP ${options.httpStatus}, ${refusalReason}`
      : `HTTP ${options.httpStatus}`;
    super(
      "halt",
      `OpenBox Core refused the request (${detail}): ${message}` +
        (upgradeUrl ? ` Upgrade: ${upgradeUrl}` : ""),
      upgradeUrl ?? ""
    );
    this.httpStatus = options.httpStatus;
    this.refusalReason = refusalReason;
    this.upgradeUrl = upgradeUrl;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export type {
  WorkloadAuthStage,
  OpenBoxWorkloadAuthErrorDetails
} from "@openbox-ai/openbox-sdk";
