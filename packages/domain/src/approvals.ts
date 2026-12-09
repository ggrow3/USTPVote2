import { deny, OK, refuse, type Check } from './check.js';
import { administersSite, changesAuditingSiteAdmin, checkRoleChange, type Role } from './roles.js';

interface ApprovalRule {
  readonly requesters: readonly Role[];
  readonly approver: Role;
}

/** Actions that need a second person (design §10.2). */
export const TWO_PERSON_ACTIONS = {
  'roll.approve': { requesters: ['election_admin'], approver: 'auditor' },
  'election.schedule': { requesters: ['election_admin'], approver: 'auditor' },
  'election.certify': { requesters: ['election_admin'], approver: 'auditor' },
  'election.cancel': { requesters: ['election_admin'], approver: 'auditor' },
  'position.modify': { requesters: ['membership_admin', 'election_admin'], approver: 'auditor' },
  // Appointing a member to an office without an election; the subject is the appointee (design §6.4).
  'position.appoint': { requesters: ['membership_admin', 'election_admin'], approver: 'auditor' },
  // Role changes now take effect on one System Admin's word (checkCanChangeRole). Nobody requests these any more;
  // they stay so that requests made before can still be decided until they expire.
  'role.grant': { requesters: [], approver: 'system_admin' },
  'role.revoke': { requesters: [], approver: 'system_admin' },
} as const satisfies Record<string, ApprovalRule>;

export type TwoPersonAction = keyof typeof TWO_PERSON_ACTIONS;

/** Approvals and role changes require a sign-in (with MFA) no older than this. */
export const APPROVAL_MAX_AUTH_AGE_SECONDS = 15 * 60;
export const APPROVAL_TTL_DAYS = 7;

export interface Actor {
  readonly accountId: string;
  /** The roles they act with: for a Site Admin, every role but System Admin (`effectiveRoles`). */
  readonly roles: readonly Role[];
  /** The ID token was issued after a second factor. */
  readonly mfa: boolean;
  /** Seconds since the ID token's `auth_time`. */
  readonly authAgeSeconds: number;
  /**
   * They act as a test persona (design §10.4), with a System or Site Admin behind it. A persona never decides its own
   * request, even the Test Site Admin: the exception below is for a Site Admin's own sign-in only.
   */
  readonly persona?: boolean;
}

export interface PendingApproval {
  readonly action: TwoPersonAction;
  readonly requestedBy: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed';
  readonly expiresAt: Date;
  /** The account the action affects, when it affects one (e.g. the person gaining a role). */
  readonly subject?: string;
}

/**
 * Whether a request is still waiting for a decision (design §10.2): `pending` and not yet at its expiry. Expiry is
 * never written to the record, so a request past it keeps the status `pending`; everything that lists or counts
 * waiting requests asks this instead of reading the status alone.
 */
export function isAwaitingDecision(
  request: { readonly status: string; readonly expiresAt: string | Date },
  now: Date = new Date(),
): boolean {
  return request.status === 'pending' && now < new Date(request.expiresAt);
}

export function checkCanRequest(action: TwoPersonAction, requester: Actor, subject?: string): Check {
  const rule: ApprovalRule = TWO_PERSON_ACTIONS[action];
  if (!requester.mfa) return deny('admin actions require multi-factor sign-in', 'mfaRequired');
  if (rule.requesters.length === 0) return deny(`${action} is no longer requested`);
  if (!rule.requesters.some((r) => requester.roles.includes(r))) {
    return deny(`${action} must be requested by ${rule.requesters.join(' or ')}`);
  }
  if (subject !== undefined && subject === requester.accountId) return deny('you cannot request this for your own account');
  return OK;
}

/**
 * Whether `changer` may grant or revoke `role` for `subject` (design §10.2). A role change needs no second admin: one
 * System Admin, signed in with MFA within the last 15 minutes, changes the roles of anyone but themselves, and it
 * takes effect at once. A Site Admin does the same for every role but System Admin, and never on a System Admin's
 * account, nor to make a Site Admin an Auditor or end that (all refused as forbidden, 403). The API checks this before the change and again inside its transaction
 * with the roles held then; the web app runs it, in the same order and with the same reasons, to explain a refusal
 * before sending. `roles` is null when the roles held are not known (an account ID typed in), which skips the checks
 * that need them.
 */
export function checkCanChangeRole(
  changer: Actor,
  subject: { readonly accountId: string; readonly roles: readonly Role[] | null },
  change: 'grant' | 'revoke',
  role: Role,
): Check {
  if (!changer.mfa) return deny('admin actions require multi-factor sign-in', 'mfaRequired');
  if (!administersSite(changer.roles)) return deny('roles are changed by system_admin or site_admin');
  if (subject.accountId === changer.accountId) return deny('you cannot change the roles of your own account');
  if (!changer.roles.includes('system_admin')) {
    if (role === 'system_admin') return refuse('forbidden', 'system_admin is granted and revoked only by a system_admin');
    if (subject.roles?.includes('system_admin')) return refuse('forbidden', 'the roles of a system_admin are changed only by a system_admin');
    if (subject.roles && changesAuditingSiteAdmin(subject.roles, change, role)) {
      return refuse('forbidden', 'only a system_admin makes a site_admin an auditor, or ends it');
    }
  }
  const fits = subject.roles ? checkRoleChange(subject.roles, change, role) : OK;
  if (!fits.ok) return fits;
  if (changer.authAgeSeconds > APPROVAL_MAX_AUTH_AGE_SECONDS) return deny('sign in again to change roles', 'reauthRequired');
  return OK;
}

/**
 * Deleting an account (design §4): one System Admin, signed in with MFA within the last 15 minutes, deletes an account
 * whose primary email is on the deployment's `DELETABLE_ACCOUNT_EMAILS`, member or not, unless it is on an election's
 * roll or has voted, never their own, and it takes effect at once. The API checks this again inside its transaction.
 * A Site Admin deletes no account (403).
 */
export function checkCanDeleteAccount(
  deleter: Actor,
  subject: { readonly accountId: string; readonly onDeletionList: boolean; readonly inElections: boolean },
): Check {
  if (!deleter.mfa) return deny('admin actions require multi-factor sign-in', 'mfaRequired');
  if (!deleter.roles.includes('system_admin')) return refuse('forbidden', 'accounts are deleted by system_admin');
  if (subject.accountId === deleter.accountId) return deny('you cannot delete your own account');
  if (!subject.onDeletionList) return deny("only accounts whose email is on the deployment's deletion list can be deleted");
  if (subject.inElections) return deny('an account on an election roll, or that has voted, cannot be deleted');
  if (deleter.authAgeSeconds > APPROVAL_MAX_AUTH_AGE_SECONDS) return deny('sign in again to delete an account', 'reauthRequired');
  return OK;
}

/**
 * Deleting test voters (design §10.4): one System Admin, signed in with MFA within the last 15 minutes, at once, and
 * never a Site Admin (403). Unlike
 * other accounts, whatever elections hold them, so there is nothing about the voters to check here; the API checks that
 * each is a test voter, and answers 404 where testing mode is off.
 */
export function checkCanDeleteTestVoters(deleter: Actor): Check {
  if (!deleter.mfa) return deny('admin actions require multi-factor sign-in', 'mfaRequired');
  if (!deleter.roles.includes('system_admin')) return refuse('forbidden', 'test voters are deleted by system_admin');
  if (deleter.authAgeSeconds > APPROVAL_MAX_AUTH_AGE_SECONDS) return deny('sign in again to delete test voters', 'reauthRequired');
  return OK;
}

/**
 * Whether `actor` may decide requests they made themselves (design §10.2, the user's decision 2026-12-08: "allow Site
 * Admin to audit own election and do all election steps with a warning"): a Site Admin, signed in as themselves. Nobody
 * else, and nobody acting as a test persona, the Test Site Admin included, so a System Admin never gets it that way.
 */
export function decidesOwnRequests(actor: Actor): boolean {
  return actor.roles.includes('site_admin') && actor.persona !== true;
}

/** Whether `approver` is deciding a request they made themselves, which only a Site Admin may (`checkCanApprove`). */
export function isOwnRequest(request: { readonly requestedBy: string }, approver: { readonly accountId: string }): boolean {
  return approver.accountId === request.requestedBy;
}

/** The two-person actions about an election (design §6.1): what "auditing your own election" means. */
const ELECTION_ACTIONS: readonly TwoPersonAction[] = ['roll.approve', 'election.schedule', 'election.cancel', 'election.certify'];

/**
 * What a Site Admin approving their own request is told first and must confirm (design §10.2). The api refuses the
 * approval until they have (`checkOwnRequestConfirmed`), so every client shows it, not only the web app.
 */
export function selfApprovalWarning(action: TwoPersonAction): string {
  const what = ELECTION_ACTIONS.includes(action) ? 'Auditing your own election' : 'Approving your own request';
  return (
    `You requested this yourself. ${what} is not recommended: an independent Auditor should approve it. ` +
    'If you approve anyway, the audit ledger and the public record show that you approved your own request, as a Site Admin.'
  );
}

/**
 * Recorded on a decision whose approver also made the request, a Site Admin (design §10.2, §8.2): on the
 * `approval.decided` entry, and on every entry recording what the approval did (`roll.approved`,
 * `election.scheduled`, `election.cancelled`, `results.certified`, terms of office), which are public. The public
 * checks show it as a warning; it never makes them fail.
 */
export interface SelfApproval {
  /** The approver was also the requester. */
  readonly approverIsRequester: true;
  /** The role that let them: only a Site Admin decides their own request. */
  readonly role: 'site_admin';
}

export const SELF_APPROVAL: SelfApproval = { approverIsRequester: true, role: 'site_admin' };

/** The self-approval a ledger entry's payload records, or null. */
export function selfApprovalOf(payload: Readonly<Record<string, unknown>> | null | undefined): SelfApproval | null {
  const mark = payload?.selfApproval as Partial<SelfApproval> | undefined;
  return mark?.approverIsRequester === true && mark.role === 'site_admin' ? SELF_APPROVAL : null;
}

/**
 * A Site Admin approving their own request has confirmed the warning (`selfApprovalWarning`); refused with its text
 * until they have. Rejecting their own request takes it back, which needs no warning.
 */
export function checkOwnRequestConfirmed(
  request: { readonly action: TwoPersonAction; readonly requestedBy: string },
  approver: Actor,
  decision: { readonly decision: 'approve' | 'reject'; readonly confirmOwnRequest?: boolean },
): Check {
  if (!isOwnRequest(request, approver) || decision.decision !== 'approve' || decision.confirmOwnRequest === true) return OK;
  return deny(selfApprovalWarning(request.action), 'ownRequestUnconfirmed');
}

/**
 * Whether `approver` may decide a two-person request (design §10.2): a different person than the requester, never the
 * account it is about, and acting with the approver's role. A Site Admin acts as an Auditor (design §10.1, the user's
 * decision 2026-11-15), so decides any request; since 2026-12-08 their own as well (`decidesOwnRequests`), after a
 * warning (`checkOwnRequestConfirmed`), and the ledger marks it (`SELF_APPROVAL`). For everyone else, one person
 * never decides their own request, whatever roles they hold.
 */
export function checkCanApprove(request: PendingApproval, approver: Actor, now: Date = new Date()): Check {
  const rule: ApprovalRule = TWO_PERSON_ACTIONS[request.action];
  if (request.status !== 'pending') return deny(`request is ${request.status}`);
  if (!isAwaitingDecision(request, now)) return deny('request has expired');
  if (isOwnRequest(request, approver) && !decidesOwnRequests(approver)) {
    return deny(
      approver.persona && approver.roles.includes('site_admin')
        ? 'the approver must be a different person than the requester: a test persona never decides its own request'
        : 'the approver must be a different person than the requester',
    );
  }
  if (request.subject !== undefined && approver.accountId === request.subject) {
    return deny('you cannot approve an action on your own account');
  }
  if (!approver.roles.includes(rule.approver)) return deny(`${request.action} must be approved by ${rule.approver}`);
  if (!approver.mfa) return deny('approvals require multi-factor sign-in', 'mfaRequired');
  if (approver.authAgeSeconds > APPROVAL_MAX_AUTH_AGE_SECONDS) return deny('sign in again to approve', 'reauthRequired');
  return OK;
}
