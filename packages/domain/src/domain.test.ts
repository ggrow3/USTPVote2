import { describe, expect, it } from 'vitest';
import { deleteTestVotersSchema } from './api.js';
import {
  checkCanApprove,
  isAwaitingDecision,
  checkCanChangeRole,
  checkCanDeleteAccount,
  checkCanDeleteTestVoters,
  checkCanRequest,
  checkOwnRequestConfirmed,
  decidesOwnRequests,
  SELF_APPROVAL,
  selfApprovalOf,
  selfApprovalWarning,
  type Actor,
  type PendingApproval,
} from './approvals.js';
import { electionDocPath, sequenceId } from './collections.js';
import { checkElectionDeletable, electionTransitionAuthority, isTerminal } from './election-state.js';
import { isUuidV7, uuidv7, uuidv7Timestamp } from './ids.js';
import { checkStatusChange, mayApply, type MemberStatus } from './membership/member-status.js';
import {
  administersSite,
  checkRoleChange,
  conflictingRoles,
  effectiveRoles,
  MAX_ROLES_PER_ACCOUNT,
  maxRolesFor,
  ROLES,
  SITE_ADMIN_ACTS_AS,
  SITE_ADMIN_MAX_ROLES,
  type Role,
} from './roles.js';
import { ADMIN_PERSONAS, checkActingRoleChange, MAX_TEST_VOTERS } from './testing.js';

describe('uuidv7', () => {
  it('produces RFC 9562 version 7 IDs that embed the timestamp', () => {
    const t = Date.UTC(2026, 9, 20, 12, 0, 0, 123);
    const id = uuidv7(t);
    expect(isUuidV7(id)).toBe(true);
    expect(uuidv7Timestamp(id)).toBe(t);
    expect(uuidv7(t)).not.toBe(id);
  });

  it('sorts by creation time across milliseconds', () => {
    const ids = [3, 1, 2].map((ms) => uuidv7(1_700_000_000_000 + ms));
    expect([...ids].sort().map(uuidv7Timestamp)).toEqual([1, 2, 3].map((ms) => 1_700_000_000_000 + ms));
  });

  it('rejects other UUID versions', () => {
    expect(isUuidV7('0b7a1c2e-9d4f-4e8a-9c1b-2f3e4d5c6b7a')).toBe(false);
  });
});

describe('membership status', () => {
  it('lets members apply and resign, and requires admins for everything else', () => {
    expect(checkStatusChange({ from: null, to: 'applicant', initiatedBy: 'member' }).ok).toBe(true);
    expect(checkStatusChange({ from: 'active', to: 'resigned', initiatedBy: 'member' }).ok).toBe(true);
    expect(checkStatusChange({ from: 'applicant', to: 'active', initiatedBy: 'member' })).toMatchObject({
      ok: false,
      reason: /Membership Admin/,
    });
  });

  it('lets only people with no membership, or a rejected or resigned one, apply', () => {
    const may: (MemberStatus | null)[] = [null, 'rejected', 'resigned'];
    const mayNot: MemberStatus[] = ['applicant', 'active', 'lapsed', 'suspended'];
    expect(may.map(mayApply)).toEqual([true, true, true]);
    expect(mayNot.map(mayApply)).toEqual([false, false, false, false]);
  });

  it('requires a written reason for admin decisions', () => {
    expect(checkStatusChange({ from: 'applicant', to: 'rejected', initiatedBy: 'admin', reason: '  ' }).ok).toBe(false);
    expect(
      checkStatusChange({ from: 'applicant', to: 'rejected', initiatedBy: 'admin', reason: 'Incomplete application' }).ok,
    ).toBe(true);
  });

  it('refuses transitions outside the state machine', () => {
    expect(checkStatusChange({ from: 'rejected', to: 'active', initiatedBy: 'admin', reason: 'x' }).ok).toBe(false);
    expect(checkStatusChange({ from: null, to: 'active', initiatedBy: 'admin', reason: 'x' }).ok).toBe(false);
  });
});

describe('election lifecycle', () => {
  it('requires two people to schedule and certify, and the system to open and close', () => {
    expect(electionTransitionAuthority('draft', 'scheduled')).toBe('two_person');
    expect(electionTransitionAuthority('scheduled', 'open')).toBe('system');
    expect(electionTransitionAuthority('open', 'closed')).toBe('system');
    expect(electionTransitionAuthority('closed', 'certified')).toBe('two_person');
    expect(electionTransitionAuthority('draft', 'cancelled')).toBe('single');
  });

  it('forbids skipping states and leaving terminal states', () => {
    expect(electionTransitionAuthority('draft', 'open')).toBeNull();
    expect(electionTransitionAuthority('closed', 'cancelled')).toBeNull();
    expect(electionTransitionAuthority('certified', 'closed')).toBeNull();
    expect(isTerminal('certified')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('open')).toBe(false);
  });

  it('deletes only cancelled elections nobody voted in, once their pool key is destroyed', () => {
    const cancelled = { state: 'cancelled' as const, poolKeyVersion: null, poolKeyDestroyedAt: null };
    expect(checkElectionDeletable(cancelled, 0)).toEqual({ ok: true });
    expect(checkElectionDeletable({ ...cancelled, state: 'draft' }, 0)).toMatchObject({ ok: false, reason: expect.stringMatching(/only cancelled/) });
    expect(checkElectionDeletable({ ...cancelled, state: 'certified' }, 0).ok).toBe(false);
    expect(checkElectionDeletable(cancelled, 1)).toMatchObject({ ok: false, reason: expect.stringMatching(/^1 ballot was cast/) });
    expect(checkElectionDeletable(cancelled, 3)).toMatchObject({ ok: false, reason: expect.stringMatching(/^3 ballots were cast/) });
    const keyed = { ...cancelled, poolKeyVersion: 'emulator/pool/1' };
    expect(checkElectionDeletable(keyed, 0)).toMatchObject({ ok: false, reason: expect.stringMatching(/encryption key/) });
    expect(checkElectionDeletable({ ...keyed, poolKeyDestroyedAt: '2026-10-23T00:00:00Z' }, 0)).toEqual({ ok: true });
  });

  it('deletes a rehearsal once certified or cancelled, ballots and all, only where testing mode is on', () => {
    const certified = { state: 'certified' as const, poolKeyVersion: 'kms/pool/1', poolKeyDestroyedAt: '2026-10-26T00:00:00Z' };
    const rehearsal = { rehearsal: true, testingMode: true, officeTerms: 0 };
    expect(checkElectionDeletable(certified, 12, rehearsal)).toEqual({ ok: true });
    expect(checkElectionDeletable({ ...certified, state: 'cancelled' }, 3, rehearsal)).toEqual({ ok: true });
    expect(checkElectionDeletable({ ...certified, state: 'closed' }, 12, rehearsal)).toMatchObject({ ok: false, reason: /once its results are certified/ });
    expect(checkElectionDeletable({ ...certified, state: 'open' }, 12, rehearsal)).toMatchObject({ ok: false, reason: /an? open rehearsal cannot/ });
    expect(checkElectionDeletable({ ...certified, poolKeyDestroyedAt: null }, 12, rehearsal)).toMatchObject({ ok: false, reason: /encryption key/ });
    expect(checkElectionDeletable(certified, 12, { ...rehearsal, officeTerms: 1 })).toMatchObject({ ok: false, reason: /started a term of office/ });
    // A real election, or a rehearsal where testing mode is off (production), keeps the ordinary rule.
    expect(checkElectionDeletable(certified, 12, { ...rehearsal, rehearsal: false })).toMatchObject({ ok: false, reason: /only cancelled/ });
    expect(checkElectionDeletable(certified, 12, { ...rehearsal, testingMode: false })).toMatchObject({ ok: false, reason: /only cancelled/ });
    expect(checkElectionDeletable({ ...certified, state: 'cancelled' }, 3, { ...rehearsal, testingMode: false }).ok).toBe(false);
  });
});

describe('roles', () => {
  it('keeps the Auditor separate from every other role', () => {
    expect(conflictingRoles(['election_admin', 'system_admin'], 'auditor')).toEqual(['election_admin', 'system_admin']);
    expect(conflictingRoles(['auditor'], 'membership_admin')).toEqual(['auditor']);
    expect(conflictingRoles(['auditor'], 'course_admin')).toEqual(['auditor']);
    expect(conflictingRoles(['membership_admin'], 'election_admin')).toEqual([]);
    expect(checkRoleChange([], 'grant', 'course_admin').ok).toBe(true);
  });

  it('validates grants and revocations against the roles already held', () => {
    expect(checkRoleChange([], 'grant', 'auditor').ok).toBe(true);
    expect(checkRoleChange(['auditor'], 'grant', 'auditor')).toMatchObject({ ok: false, reason: /already holds/ });
    expect(checkRoleChange(['election_admin'], 'grant', 'auditor')).toMatchObject({ ok: false, reason: /election_admin/ });
    expect(checkRoleChange(['auditor'], 'revoke', 'auditor').ok).toBe(true);
    expect(checkRoleChange([], 'revoke', 'auditor')).toMatchObject({ ok: false, reason: /does not hold/ });
  });

  it('allows two compatible roles but never a third', () => {
    expect(MAX_ROLES_PER_ACCOUNT).toBe(2);
    expect(checkRoleChange(['membership_admin'], 'grant', 'election_admin').ok).toBe(true);
    expect(checkRoleChange(['election_admin'], 'grant', 'system_admin').ok).toBe(true);
    expect(checkRoleChange(['membership_admin', 'election_admin'], 'grant', 'system_admin')).toEqual({
      ok: false,
      reason: 'an account may hold at most 2 roles, and this one already holds membership_admin and election_admin',
    });
  });

  it('names the conflict before the limit when a grant breaks both', () => {
    expect(checkRoleChange(['membership_admin', 'system_admin'], 'grant', 'auditor')).toMatchObject({
      ok: false,
      reason: 'auditor cannot be held together with membership_admin, system_admin',
    });
  });

  it('always allows a revocation, so an account above the limit can be brought within it', () => {
    const three = ['membership_admin', 'election_admin', 'system_admin'] as const;
    expect(checkRoleChange(three, 'revoke', 'election_admin').ok).toBe(true);
    expect(checkRoleChange(three, 'grant', 'auditor').ok).toBe(false);
  });

  it('lets a Site Admin be an Auditor too, with any of the other roles beside it', () => {
    expect(conflictingRoles(['auditor'], 'site_admin')).toEqual([]);
    expect(conflictingRoles(['site_admin'], 'auditor')).toEqual([]);
    expect(checkRoleChange(['site_admin', 'election_admin'], 'grant', 'auditor').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'auditor'], 'grant', 'membership_admin').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'auditor', 'membership_admin'], 'grant', 'election_admin').ok).toBe(true);
    // Not without Site Admin, and never a System Admin, who is no Site Admin.
    expect(checkRoleChange(['election_admin', 'membership_admin'], 'grant', 'auditor').ok).toBe(false);
    expect(checkRoleChange(['auditor'], 'grant', 'system_admin')).toMatchObject({ ok: false, reason: /cannot be held together/ });
  });

  it('lets a Site Admin hold three roles besides Site Admin, and nobody else more than two', () => {
    expect(SITE_ADMIN_MAX_ROLES).toBe(4);
    expect(maxRolesFor(['site_admin'])).toBe(4);
    expect(maxRolesFor(['election_admin', 'membership_admin'])).toBe(2);
    expect(checkRoleChange(['site_admin', 'election_admin'], 'grant', 'course_admin').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'election_admin', 'course_admin'], 'grant', 'auditor').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'election_admin', 'course_admin', 'auditor'], 'grant', 'membership_admin')).toEqual({
      ok: false,
      reason: 'an account may hold at most 4 roles, and this one already holds site_admin, election_admin, course_admin and auditor',
    });
    // Making someone with two roles a Site Admin is itself within the limit.
    expect(checkRoleChange(['election_admin', 'membership_admin'], 'grant', 'site_admin').ok).toBe(true);
  });

  it('does not revoke Site Admin while the roles left need it', () => {
    expect(checkRoleChange(['site_admin', 'auditor'], 'revoke', 'site_admin').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'election_admin', 'membership_admin'], 'revoke', 'site_admin').ok).toBe(true);
    expect(checkRoleChange(['site_admin', 'auditor', 'election_admin'], 'revoke', 'site_admin')).toEqual({
      ok: false,
      reason: 'revoke another role first: auditor cannot be held together with election_admin without site_admin',
    });
    expect(checkRoleChange(['site_admin', 'election_admin', 'membership_admin', 'course_admin'], 'revoke', 'site_admin')).toEqual({
      ok: false,
      reason: 'revoke another role first: without site_admin an account may hold at most 2 roles',
    });
    expect(checkRoleChange(['site_admin', 'auditor', 'election_admin'], 'revoke', 'election_admin').ok).toBe(true);
  });

  it('keeps the Site Admin apart from the System Admin', () => {
    expect(checkRoleChange(['system_admin'], 'grant', 'site_admin')).toMatchObject({
      ok: false,
      reason: 'site_admin cannot be held together with system_admin',
    });
    expect(checkRoleChange(['site_admin'], 'grant', 'system_admin')).toMatchObject({ ok: false, reason: /cannot be held together/ });
    expect(checkRoleChange(['site_admin'], 'grant', 'membership_admin').ok).toBe(true);
  });

  it('counts System and Site Admins, and nobody else, as running the site', () => {
    expect(ROLES.filter((r) => administersSite([r]))).toEqual(['system_admin', 'site_admin']);
    expect(administersSite(['membership_admin', 'site_admin'])).toBe(true);
    expect(administersSite([])).toBe(false);
  });

  it('has a test persona for every role but System Admin, in role order', () => {
    expect(ADMIN_PERSONAS.map((p) => p.kind)).toEqual(ROLES.filter((r) => r !== 'system_admin'));
    expect(ADMIN_PERSONAS.find((p) => p.kind === 'site_admin')?.label).toBe('Test Site Admin');
  });

  it('lets a System Admin acting as a test persona change the roles of test personas only', () => {
    expect(checkActingRoleChange(false, false).ok).toBe(true);
    expect(checkActingRoleChange(true, true).ok).toBe(true);
    // Not known yet (the web app before it has the personas): the API decides.
    expect(checkActingRoleChange(true, null).ok).toBe(true);
    expect(checkActingRoleChange(true, false)).toMatchObject({ ok: false, refusal: 'forbidden', reason: /test personas only/ });
  });
});

describe('two-person rule', () => {
  const now = new Date('2026-10-20T12:00:00Z');
  const electionAdmin: Actor = { accountId: 'ea', roles: ['election_admin'], mfa: true, authAgeSeconds: 60 };
  const auditor: Actor = { accountId: 'au', roles: ['auditor'], mfa: true, authAgeSeconds: 60 };
  const request: PendingApproval = {
    action: 'election.certify',
    requestedBy: 'ea',
    status: 'pending',
    expiresAt: new Date('2026-10-27T12:00:00Z'),
  };

  it('accepts a distinct approver with the right role and a fresh MFA sign-in', () => {
    expect(checkCanRequest('election.certify', electionAdmin).ok).toBe(true);
    expect(checkCanApprove(request, auditor, now).ok).toBe(true);
  });

  it('gives a Site Admin every role but System Admin, and nobody else more than they hold', () => {
    expect(SITE_ADMIN_ACTS_AS).toEqual(['membership_admin', 'election_admin', 'auditor', 'course_admin', 'communications_admin']);
    expect(effectiveRoles(['site_admin'])).toEqual(ROLES.filter((r) => r !== 'system_admin').sort());
    expect(effectiveRoles(['site_admin'])).not.toContain('system_admin');
    expect(effectiveRoles(['auditor', 'site_admin'])).toEqual(effectiveRoles(['site_admin']));
    for (const role of ROLES.filter((r) => r !== 'site_admin')) expect(effectiveRoles([role])).toEqual([role]);
    expect(effectiveRoles(['election_admin', 'system_admin'])).toEqual(['election_admin', 'system_admin']);
    expect(effectiveRoles([])).toEqual([]);
  });

  it('lets a Site Admin request as an Election Admin and decide as an Auditor, their own requests included', () => {
    const acting = effectiveRoles(['site_admin']);
    const site: Actor = { accountId: 'site1', roles: acting, mfa: true, authAgeSeconds: 60 };
    const other: Actor = { ...site, accountId: 'site2' };
    for (const action of ['roll.approve', 'election.schedule', 'election.certify', 'election.cancel', 'position.modify', 'position.appoint'] as const) {
      expect(checkCanRequest(action, site).ok).toBe(true);
    }
    // Another Site Admin decides it, and so does a Site Admin an Election Admin's request, and their own (design §10.2).
    const theirs: PendingApproval = { ...request, requestedBy: 'site1' };
    expect(checkCanApprove(theirs, other, now).ok).toBe(true);
    expect(checkCanApprove(request, site, now).ok).toBe(true);
    expect(checkCanApprove(theirs, site, now).ok).toBe(true);
    // Nor a request about their own account, nor with a stale sign-in.
    expect(checkCanApprove({ ...theirs, subject: 'site2' }, other, now)).toMatchObject({ ok: false, reason: /own account/ });
    expect(checkCanApprove(theirs, { ...other, authAgeSeconds: 16 * 60 }, now)).toMatchObject({ ok: false, reason: /sign in again/ });
    // An Auditor decides a Site Admin's request.
    expect(checkCanApprove(theirs, auditor, now).ok).toBe(true);
    // Acting as every other role gives none of System Admins' own powers.
    expect(checkCanDeleteTestVoters(site)).toMatchObject({ ok: false, reason: 'test voters are deleted by system_admin' });
    expect(checkCanChangeRole(site, { accountId: 'x', roles: [] }, 'grant', 'system_admin')).toMatchObject({ ok: false });
  });

  it('refuses self-approval even when the requester also holds the approver role', () => {
    const both: Actor = { ...electionAdmin, roles: ['election_admin', 'auditor'] };
    expect(checkCanApprove(request, both, now)).toMatchObject({ ok: false, reason: /different person/ });
  });

  describe('a Site Admin deciding their own request (design §10.2)', () => {
    const site: Actor = { accountId: 'site1', roles: effectiveRoles(['site_admin']), mfa: true, authAgeSeconds: 60 };
    const actions = ['roll.approve', 'election.schedule', 'election.certify', 'election.cancel', 'position.modify', 'position.appoint'] as const;
    const own = (action: (typeof actions)[number]): PendingApproval => ({ ...request, action, requestedBy: 'site1' });

    it('may, for every election step and office request, then only after confirming the warning', () => {
      expect(decidesOwnRequests(site)).toBe(true);
      for (const action of actions) {
        expect(checkCanApprove(own(action), site, now).ok, action).toBe(true);
        expect(checkOwnRequestConfirmed(own(action), site, { decision: 'approve' }), action).toMatchObject({
          ok: false,
          code: 'ownRequestUnconfirmed',
          reason: selfApprovalWarning(action),
        });
        expect(checkOwnRequestConfirmed(own(action), site, { decision: 'approve', confirmOwnRequest: true }).ok, action).toBe(true);
        // Taking their own request back needs no warning.
        expect(checkOwnRequestConfirmed(own(action), site, { decision: 'reject' }).ok, action).toBe(true);
      }
      expect(selfApprovalWarning('election.certify')).toBe(
        'You requested this yourself. Auditing your own election is not recommended: an independent Auditor should approve it. ' +
          'If you approve anyway, the audit ledger and the public record show that you approved your own request, as a Site Admin.',
      );
      expect(selfApprovalWarning('position.appoint')).toMatch(/^You requested this yourself\. Approving your own request is not recommended/);
      // Someone else's request needs no confirmation.
      expect(checkOwnRequestConfirmed(request, site, { decision: 'approve' }).ok).toBe(true);
    });

    it('still needs two-step, a recent sign-in, a request still waiting, and never one about their own account', () => {
      expect(checkCanApprove(own('election.certify'), { ...site, mfa: false }, now)).toMatchObject({ ok: false, code: 'mfaRequired' });
      expect(checkCanApprove(own('election.certify'), { ...site, authAgeSeconds: 16 * 60 }, now)).toMatchObject({
        ok: false,
        code: 'reauthRequired',
      });
      expect(checkCanApprove(own('election.certify'), site, new Date('2026-10-28T00:00:00Z'))).toMatchObject({ ok: false, reason: 'request has expired' });
      expect(checkCanApprove({ ...own('election.certify'), status: 'executed' }, site, now).ok).toBe(false);
      expect(checkCanApprove({ ...own('position.appoint'), subject: 'site1' }, site, now)).toMatchObject({ ok: false, reason: /own account/ });
    });

    it('is refused to everyone else, whatever roles they hold, and to anyone acting as a test persona', () => {
      for (const role of ROLES.filter((r) => r !== 'site_admin')) {
        const actor: Actor = { accountId: 'site1', roles: [role, 'auditor', 'election_admin'], mfa: true, authAgeSeconds: 60 };
        expect(decidesOwnRequests(actor), role).toBe(false);
        expect(checkCanApprove(own('election.certify'), actor, now), role).toMatchObject({ ok: false, reason: /different person/ });
      }
      // The Test Site Admin persona, or a Site Admin acting as any persona, is still held to two people.
      const persona: Actor = { ...site, persona: true };
      expect(decidesOwnRequests(persona)).toBe(false);
      expect(checkCanApprove(own('election.certify'), persona, now)).toMatchObject({
        ok: false,
        reason: 'the approver must be a different person than the requester: a test persona never decides its own request',
      });
      // A persona still decides someone else's request, as before.
      expect(checkCanApprove(request, persona, now).ok).toBe(true);
    });

    it('is recorded with a mark the public checks recognise', () => {
      expect(SELF_APPROVAL).toEqual({ approverIsRequester: true, role: 'site_admin' });
      expect(selfApprovalOf({ approvalId: 'a', selfApproval: SELF_APPROVAL })).toEqual(SELF_APPROVAL);
      expect(selfApprovalOf({ approvalId: 'a' })).toBeNull();
      expect(selfApprovalOf({ selfApproval: { approverIsRequester: true, role: 'election_admin' } })).toBeNull();
      expect(selfApprovalOf(null)).toBeNull();
    });
  });

  it('refuses wrong roles, stale or single-factor sign-ins, and expired or decided requests', () => {
    expect(checkCanRequest('election.certify', auditor).ok).toBe(false);
    expect(checkCanRequest('election.certify', { ...electionAdmin, mfa: false }).ok).toBe(false);
    expect(checkCanApprove(request, { ...auditor, roles: ['membership_admin'] }, now).ok).toBe(false);
    expect(checkCanApprove(request, { ...auditor, mfa: false }, now)).toMatchObject({ ok: false, code: 'mfaRequired' });
    expect(checkCanApprove(request, { ...auditor, authAgeSeconds: 3600 }, now)).toMatchObject({
      ok: false,
      code: 'reauthRequired',
    });
    expect(checkCanApprove(request, auditor, new Date('2026-10-28T00:00:00Z')).ok).toBe(false);
    expect(checkCanApprove({ ...request, status: 'approved' }, auditor, now).ok).toBe(false);
  });

  it('counts a request as waiting for a decision only while pending and before its expiry', () => {
    const record = { status: 'pending', expiresAt: '2026-10-27T12:00:00.000Z' };
    expect(isAwaitingDecision(record, now)).toBe(true);
    expect(isAwaitingDecision(record, new Date('2026-10-27T11:59:59Z'))).toBe(true);
    expect(isAwaitingDecision(record, new Date('2026-10-27T12:00:00Z'))).toBe(false);
    expect(isAwaitingDecision(record, new Date('2026-11-14T00:00:00Z'))).toBe(false);
    expect(isAwaitingDecision({ ...record, status: 'executed' }, now)).toBe(false);
    expect(isAwaitingDecision({ ...record, status: 'rejected' }, now)).toBe(false);
    expect(checkCanApprove(request, auditor, new Date('2026-10-27T12:00:00Z'))).toMatchObject({ ok: false, reason: 'request has expired' });
  });

  it('keeps role-change requests made before role changes needed one admin decidable, but takes no new ones', () => {
    const sa1: Actor = { accountId: 'sa1', roles: ['system_admin'], mfa: true, authAgeSeconds: 10 };
    const sa2: Actor = { ...sa1, accountId: 'sa2' };
    expect(checkCanRequest('role.grant', sa1, 'someone')).toMatchObject({ ok: false, reason: /no longer requested/ });
    expect(checkCanRequest('role.revoke', sa1, 'someone').ok).toBe(false);
    const grant: PendingApproval = { ...request, action: 'role.grant', requestedBy: 'sa1', subject: 'someone' };
    expect(checkCanApprove(grant, sa2, now).ok).toBe(true);
    expect(checkCanApprove(grant, sa1, now)).toMatchObject({ ok: false, reason: /different person/ });
    expect(checkCanApprove(grant, auditor, now).ok).toBe(false);
    const grantToSa2: PendingApproval = { ...grant, subject: 'sa2' };
    expect(checkCanApprove(grantToSa2, sa2, now)).toMatchObject({ ok: false, reason: /own account/ });
  });
});

describe('role changes (one System Admin)', () => {
  const sa1: Actor = { accountId: 'sa1', roles: ['system_admin'], mfa: true, authAgeSeconds: 10 };
  const pat = { accountId: 'pat', roles: ['auditor' as const] };

  it('lets one System Admin change the roles of anyone else, System Admin and Auditor included', () => {
    expect(checkCanChangeRole(sa1, pat, 'revoke', 'auditor').ok).toBe(true);
    expect(checkCanChangeRole(sa1, { accountId: 'pat', roles: [] }, 'grant', 'system_admin').ok).toBe(true);
    expect(checkCanChangeRole(sa1, { accountId: 'sa2', roles: ['system_admin'] }, 'revoke', 'system_admin').ok).toBe(true);
    expect(checkCanChangeRole(sa1, { accountId: 'pat', roles: [] }, 'grant', 'auditor').ok).toBe(true);
  });

  it('refuses in the order the API checks, with its reasons', () => {
    expect(checkCanChangeRole({ ...sa1, mfa: false }, pat, 'grant', 'election_admin')).toMatchObject({ code: 'mfaRequired' });
    expect(checkCanChangeRole({ ...sa1, roles: ['membership_admin'] }, pat, 'revoke', 'auditor')).toMatchObject({
      ok: false,
      reason: /system_admin/,
    });
    expect(checkCanChangeRole(sa1, { accountId: 'sa1', roles: null }, 'grant', 'auditor')).toMatchObject({ reason: /own account/ });
    expect(checkCanChangeRole(sa1, { accountId: 'sa1', roles: ['system_admin'] }, 'revoke', 'system_admin')).toMatchObject({
      reason: /own account/,
    });
    expect(checkCanChangeRole(sa1, pat, 'grant', 'auditor')).toMatchObject({ reason: /already holds auditor/ });
    expect(checkCanChangeRole(sa1, pat, 'grant', 'election_admin')).toMatchObject({ reason: /cannot be held together/ });
    expect(checkCanChangeRole(sa1, pat, 'revoke', 'system_admin')).toMatchObject({ reason: /does not hold/ });
    // A change takes effect at once, so it needs a recent sign-in, as an approval does; asked for last.
    expect(checkCanChangeRole({ ...sa1, authAgeSeconds: 3600 }, pat, 'revoke', 'auditor')).toMatchObject({ code: 'reauthRequired' });
    expect(checkCanChangeRole({ ...sa1, authAgeSeconds: 3600 }, pat, 'grant', 'auditor')).toMatchObject({ reason: /already holds/ });
  });

  it('leaves the roles check to the API when the roles held are unknown', () => {
    expect(checkCanChangeRole(sa1, { accountId: 'pat', roles: null }, 'grant', 'election_admin').ok).toBe(true);
    expect(checkCanChangeRole(sa1, { accountId: 'pat', roles: null }, 'revoke', 'system_admin').ok).toBe(true);
  });
});

describe('role changes by a Site Admin', () => {
  const site: Actor = { accountId: 'site', roles: ['site_admin'], mfa: true, authAgeSeconds: 10 };
  const pat = { accountId: 'pat', roles: [] as const };

  it('lets a Site Admin change every role but System Admin, Site Admin and Auditor included', () => {
    expect(checkCanChangeRole(site, pat, 'grant', 'membership_admin').ok).toBe(true);
    expect(checkCanChangeRole(site, pat, 'grant', 'auditor').ok).toBe(true);
    expect(checkCanChangeRole(site, pat, 'grant', 'site_admin').ok).toBe(true);
    expect(checkCanChangeRole(site, { accountId: 'other', roles: ['site_admin'] }, 'revoke', 'site_admin').ok).toBe(true);
    expect(checkCanChangeRole({ ...site, roles: ['site_admin', 'membership_admin'] }, pat, 'grant', 'course_admin').ok).toBe(true);
  });

  it('leaves making a Site Admin an Auditor, and ending it, to System Admins', () => {
    const only = { ok: false, reason: 'only a system_admin makes a site_admin an auditor, or ends it', refusal: 'forbidden' };
    const other = (roles: Role[]) => ({ accountId: 'other', roles });
    expect(checkCanChangeRole(site, other(['site_admin']), 'grant', 'auditor')).toEqual(only);
    expect(checkCanChangeRole(site, other(['site_admin', 'auditor']), 'revoke', 'auditor')).toEqual(only);
    expect(checkCanChangeRole(site, other(['auditor']), 'grant', 'site_admin')).toEqual(only);
    const sa: Actor = { ...site, accountId: 'sa', roles: ['system_admin'] };
    expect(checkCanChangeRole(sa, other(['site_admin']), 'grant', 'auditor').ok).toBe(true);
    expect(checkCanChangeRole(sa, other(['site_admin', 'auditor']), 'revoke', 'auditor').ok).toBe(true);
    expect(checkCanChangeRole(sa, other(['auditor']), 'grant', 'site_admin').ok).toBe(true);
    // A Site Admin still ends the Site Admin role of an Auditor, and changes their other roles.
    expect(checkCanChangeRole(site, other(['site_admin', 'auditor']), 'revoke', 'site_admin').ok).toBe(true);
    expect(checkCanChangeRole(site, other(['site_admin', 'auditor']), 'grant', 'course_admin').ok).toBe(true);
  });

  it('refuses System Admin, and a System Admin’s roles, as forbidden', () => {
    expect(checkCanChangeRole(site, pat, 'grant', 'system_admin')).toEqual({
      ok: false,
      reason: 'system_admin is granted and revoked only by a system_admin',
      refusal: 'forbidden',
    });
    expect(checkCanChangeRole(site, { accountId: 'sa1', roles: null }, 'revoke', 'system_admin')).toMatchObject({ refusal: 'forbidden' });
    expect(checkCanChangeRole(site, { accountId: 'sa1', roles: ['system_admin'] }, 'grant', 'membership_admin')).toEqual({
      ok: false,
      reason: 'the roles of a system_admin are changed only by a system_admin',
      refusal: 'forbidden',
    });
    // An account ID typed in: the API checks again with the roles it holds.
    expect(checkCanChangeRole(site, { accountId: 'sa1', roles: null }, 'grant', 'membership_admin').ok).toBe(true);
  });

  it('refuses their own account, a stale sign-in and a sign-in without MFA, as for System Admins', () => {
    expect(checkCanChangeRole(site, { accountId: 'site', roles: ['site_admin'] }, 'revoke', 'site_admin')).toMatchObject({ reason: /own account/ });
    expect(checkCanChangeRole({ ...site, mfa: false }, pat, 'grant', 'election_admin')).toMatchObject({ code: 'mfaRequired' });
    expect(checkCanChangeRole({ ...site, authAgeSeconds: 3600 }, pat, 'grant', 'election_admin')).toMatchObject({ code: 'reauthRequired' });
  });
});

describe('deleting an account (one System Admin)', () => {
  const sa1: Actor = { accountId: 'sa1', roles: ['system_admin'], mfa: true, authAgeSeconds: 10 };
  const listed = { accountId: 'demo', onDeletionList: true, inElections: false };

  it('lets one System Admin delete a listed account, member or not, that no election names', () => {
    expect(checkCanDeleteAccount(sa1, listed).ok).toBe(true);
  });

  it('refuses in the order the API checks, with its reasons', () => {
    expect(checkCanDeleteAccount({ ...sa1, mfa: false }, listed)).toMatchObject({ code: 'mfaRequired' });
    expect(checkCanDeleteAccount({ ...sa1, roles: ['membership_admin'] }, listed)).toMatchObject({ reason: /system_admin/ });
    expect(checkCanDeleteAccount({ ...sa1, roles: ['site_admin'] }, listed)).toEqual({
      ok: false,
      reason: 'accounts are deleted by system_admin',
      refusal: 'forbidden',
    });
    expect(checkCanDeleteAccount(sa1, { ...listed, accountId: 'sa1' })).toMatchObject({ reason: /own account/ });
    expect(checkCanDeleteAccount(sa1, { ...listed, onDeletionList: false })).toMatchObject({ reason: /deletion list/ });
    expect(checkCanDeleteAccount(sa1, { ...listed, inElections: true })).toMatchObject({ reason: /election roll/ });
    expect(checkCanDeleteAccount({ ...sa1, authAgeSeconds: 3600 }, listed)).toMatchObject({ code: 'reauthRequired' });
  });
});

describe('deleting test voters (one System Admin, testing mode)', () => {
  const sa1: Actor = { accountId: 'sa1', roles: ['system_admin'], mfa: true, authAgeSeconds: 10 };

  it('lets one System Admin delete them at once, whatever elections hold them', () => {
    expect(checkCanDeleteTestVoters(sa1).ok).toBe(true);
  });

  it('refuses without MFA, to anyone but a System Admin, and after 15 minutes without signing in', () => {
    expect(checkCanDeleteTestVoters({ ...sa1, mfa: false })).toMatchObject({ code: 'mfaRequired' });
    expect(checkCanDeleteTestVoters({ ...sa1, roles: ['membership_admin', 'election_admin'] })).toMatchObject({ reason: /system_admin/ });
    expect(checkCanDeleteTestVoters({ ...sa1, roles: ['site_admin'] })).toMatchObject({ refusal: 'forbidden', reason: /system_admin/ });
    expect(checkCanDeleteTestVoters({ ...sa1, authAgeSeconds: 15 * 60 }).ok).toBe(true);
    expect(checkCanDeleteTestVoters({ ...sa1, authAgeSeconds: 15 * 60 + 1 })).toMatchObject({ code: 'reauthRequired' });
  });

  it('takes 1 to 50 distinct account IDs', () => {
    const id = (n: number) => `01a19f3e-411a-7701-be68-${String(n).padStart(12, '0')}`;
    const ids = (count: number) => Array.from({ length: count }, (_, i) => id(i));
    expect(deleteTestVotersSchema.safeParse({ voters: ids(1) }).success).toBe(true);
    expect(deleteTestVotersSchema.safeParse({ voters: ids(MAX_TEST_VOTERS) }).success).toBe(true);
    expect(deleteTestVotersSchema.safeParse({ voters: ids(MAX_TEST_VOTERS + 1) }).success).toBe(false);
    expect(deleteTestVotersSchema.safeParse({ voters: [] }).success).toBe(false);
    expect(deleteTestVotersSchema.safeParse({ voters: [id(1), id(1)] }).success).toBe(false);
    expect(deleteTestVotersSchema.safeParse({ voters: ['Test Voter 1'] }).success).toBe(false);
    expect(deleteTestVotersSchema.safeParse({ voters: ids(1), reason: 'x' }).success).toBe(false);
  });
});

describe('firestore paths', () => {
  it('builds election subcollection paths and sortable sequence IDs', () => {
    expect(electionDocPath('e1', 'participation', 'acct')).toBe('elections/e1/participation/acct');
    expect(sequenceId(42)).toBe('000000000042');
    expect(() => sequenceId(-1)).toThrow(RangeError);
  });
});
