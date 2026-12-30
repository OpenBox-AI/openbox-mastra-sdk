export interface PendingApprovalEntry {
  activityId: string;
  activityType: string;
  approvalId?: string | undefined;
  // Set when a hook asked: the approval then covers that hook only (hookApprovalKey).
  hookKey?: string | undefined;
  requestedAt: string;
  runId: string;
  workflowId: string;
  workflowType: string;
}

const pendingApprovals = new Map<string, PendingApprovalEntry>();
const approvedActivities = new Set<string>();

function toApprovedActivityKey(runId: string, activityId: string): string {
  return `${runId}::${activityId}`;
}

export function getPendingApproval(runId: string): PendingApprovalEntry | undefined {
  return pendingApprovals.get(runId);
}

export function setPendingApproval(entry: PendingApprovalEntry): void {
  pendingApprovals.set(entry.runId, entry);
}

export function clearPendingApproval(runId: string): void {
  pendingApprovals.delete(runId);
}

export function markActivityApproved(runId: string, activityId: string): void {
  approvedActivities.add(toApprovedActivityKey(runId, activityId));
}

export function isActivityApproved(runId: string, activityId: string): boolean {
  return approvedActivities.has(toApprovedActivityKey(runId, activityId));
}

export function clearActivityApproval(runId: string, activityId: string): void {
  const key = toApprovedActivityKey(runId, activityId);
  approvedActivities.delete(key);
  hookApprovalRequests.delete(key);
  hookApprovalGrants.delete(key);
}

// A hook's approval covers that one operation, once, like Core's span-level
// grant (the approved span's fingerprint, single use). Marking the activity
// approved instead would let every other hook of the rerun through unasked.
// Keyed per run and activity: the hook that asked, then the approved one.
const hookApprovalRequests = new Map<string, string>();
const hookApprovalGrants = new Map<string, string>();

/** The operation a hook span performs, without its ids, times or results. */
export function hookApprovalKey(span: Record<string, unknown>): string {
  return JSON.stringify(
    [
      "semantic_type", "hook_type", "name",
      "http_method", "http_url", "request_body",
      "db_system", "db_name", "db_operation", "db_statement",
      "file_path", "file_mode", "file_operation",
      "function", "module", "args"
    ].map(field => span[field] ?? null)
  );
}

export function rememberHookApprovalRequest(
  runId: string,
  activityId: string,
  hookKey: string
): void {
  hookApprovalRequests.set(toApprovedActivityKey(runId, activityId), hookKey);
}

export function takeHookApprovalRequest(
  runId: string,
  activityId: string
): string | undefined {
  const key = toApprovedActivityKey(runId, activityId);
  const hookKey = hookApprovalRequests.get(key);
  hookApprovalRequests.delete(key);
  return hookKey;
}

export function grantHookApproval(
  runId: string,
  activityId: string,
  hookKey: string
): void {
  hookApprovalGrants.set(toApprovedActivityKey(runId, activityId), hookKey);
}

/** True once for the approved hook's operation; the grant is then spent. */
export function consumeHookApproval(
  runId: string,
  activityId: string,
  span: Record<string, unknown>
): boolean {
  const key = toApprovedActivityKey(runId, activityId);
  const granted = hookApprovalGrants.get(key);

  if (granted === undefined || granted !== hookApprovalKey(span)) {
    return false;
  }

  hookApprovalGrants.delete(key);
  return true;
}

// The activity id a workflow step suspended with, so the resumed execution of
// that step reuses it (its approval and Core's stored verdict are keyed by it)
// when the step's suspendSchema dropped `openbox.activityId`.
// ponytail: in-process only, one per run and step; a resume in another
// process with such a schema starts a new id (Core asks again).
const suspendedActivities = new Map<string, string>();

export function rememberSuspendedActivity(
  runId: string,
  stepId: string,
  activityId: string
): void {
  suspendedActivities.set(`${runId}::${stepId}`, activityId);
}

export function takeSuspendedActivity(
  runId: string,
  stepId: string
): string | undefined {
  const key = `${runId}::${stepId}`;
  const activityId = suspendedActivities.get(key);
  suspendedActivities.delete(key);
  return activityId;
}
