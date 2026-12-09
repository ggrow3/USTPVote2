import { selfApprovalWarning, type ApprovalRequestRecord, type ApprovalDecisionInput } from 'ustp-domain';
import { acting } from './acting.js';
import { api } from './api.js';
import { describeRequest } from './approval-text.js';
import { askReason, attempt, dialog } from './dialogs.js';
import { holdsRole, session } from './session.js';

/**
 * A Site Admin deciding a two-person request they made themselves (design §10.2): allowed, after a warning they must
 * confirm, and marked in the audit ledger and the public record. Nobody else may, and nobody acting as a test persona.
 */

/** Whether the person signed in may decide their own requests: a Site Admin, on their own sign-in (`decidesOwnRequests`). */
export function decidesOwnRequests(): boolean {
  return holdsRole('site_admin') && !acting.persona;
}

/** Whether they made this request themselves. */
export function isMine(r: Pick<ApprovalRequestRecord, 'requestedBy'>): boolean {
  const me = session.me?.account?.accountId;
  return !!me && r.requestedBy === me;
}

/** Shown on a request of their own that a Site Admin may decide. */
export const OWN_REQUEST_NOTE =
  'You requested this. As a Site Admin you may decide it yourself, but an independent Auditor should approve it: ' +
  'if you approve it, the audit ledger and the public record show that you approved your own request.';

/** The warning a Site Admin confirms before approving their own request. Resolves whether they confirmed. */
export function confirmSelfApproval(r: Pick<ApprovalRequestRecord, 'action'>): Promise<boolean> {
  return new Promise((resolve) => {
    dialog({
      title: 'Approve your own request?',
      message: selfApprovalWarning(r.action),
      class: 'ustp-self-approval-dialog',
      persistent: true,
      focus: 'cancel',
      cancel: { label: 'Cancel', flat: true, noCaps: true },
      ok: { label: 'Approve anyway', color: 'warning', textColor: 'black', noCaps: true, icon: 'warning' },
    })
      .onOk(() => resolve(true))
      .onCancel(() => resolve(false));
  });
}

/**
 * Decides a request: the written reason, and first, for a Site Admin approving their own request, the warning. Resolves
 * whether it was decided.
 */
export async function decideRequest(r: ApprovalRequestRecord, decision: 'approve' | 'reject', success: string): Promise<boolean> {
  const own = decision === 'approve' && isMine(r);
  if (own && !(await confirmSelfApproval(r))) return false;
  const reason = await askReason(`${decision === 'approve' ? 'Approve' : 'Reject'}: ${describeRequest(r)}`, r.reason);
  if (reason === null) return false;
  const body: ApprovalDecisionInput = { decision, reason, ...(own && { confirmOwnRequest: true as const }) };
  return attempt(() => api('POST', `/v1/admin/approvals/${r.id}/decision`, body), success);
}
