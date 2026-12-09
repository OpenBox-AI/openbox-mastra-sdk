export interface PendingApprovalEntry {
  activityId: string;
  activityType: string;
  approvalId?: string | undefined;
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
  approvedActivities.delete(toApprovedActivityKey(runId, activityId));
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
