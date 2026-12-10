import { newSalt, type BallotPart } from 'ustp-audit';
import {
  checkResults,
  definitionHash,
  PROBLEM_TYPES,
  SELF_APPROVAL,
  SELF_APPROVAL_PUBLIC_WARNING,
  type ElectionRecord,
  type PersonaSummary,
  type ResultsEvidence,
  type ResultsRecord,
} from 'ustp-domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ElectionReader } from './elections/election-reader.js';
import { ResultsPreviews } from './elections/results-preview.js';
import { minutes } from './testing/elections.js';
import { resetEmulators, TestApi, TestWorker, type User } from './testing/emulator.js';

/**
 * A Site Admin may approve their own two-person request, after a warning, and the ledger and the public record say so
 * (design §10.2); nobody else may, a Site Admin acting as a test persona included.
 */
let api: TestApi;
let worker: TestWorker;
beforeAll(async () => {
  process.env.TESTING_MODE = 'true';
  [api, worker] = await Promise.all([TestApi.start(), TestWorker.start()]);
});
afterAll(async () => {
  await Promise.all([api.close(), worker.close()]);
  delete process.env.TESTING_MODE;
});

type Member = User & { accountId: string };
let sa1: Member;
let site: Member;
let ea: Member;
let auditor: Member;
let voters: Member[];

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const MAJORITY = { threshold: { ratio: { num: 1, den: 2 }, comparison: 'gt' }, base: 'yes_no' };

const decide = (
  by: User,
  id: string,
  { decision = 'approve', confirm = false, headers = {} }: { decision?: 'approve' | 'reject'; confirm?: boolean; headers?: Record<string, string> } = {},
) =>
  api.call('POST', `/v1/admin/approvals/${id}/decision`, by, { decision, reason: 'reviewed', ...(confirm && { confirmOwnRequest: true }) }, headers);

async function makeActive(m: Member) {
  await api.firebase.db.collection('members').doc(m.accountId).set({
    accountId: m.accountId,
    status: 'active',
    legalName: m.email,
    preferredName: null,
    state: 'CA',
    bylawsVersion: '2026.1',
    memberSince: new Date().toISOString(),
    statusChangedAt: new Date().toISOString(),
  });
}

/** A draft ready to schedule (a proposal and a ranked contest), made through the api by `by`. */
async function readyElection(by: User, headers: Record<string, string> = {}): Promise<string> {
  const create = { title: 'Officers', secrecy: 'secret', opensAt: inDays(10), closesAt: inDays(17), kAnonymity: 2 };
  const { electionId } = (await api.call('POST', '/v1/admin/elections', by, create, headers)).body;
  const url = `/v1/admin/elections/${electionId}`;
  const text = (await api.call('POST', '/v1/admin/proposals', by, { title: 'Plank', body: 'Adopt it.' }, headers)).body;
  await api.call('POST', `${url}/contests`, by, { kind: 'proposal', title: 'Plank', proposalSnapshotId: text.snapshotId, passRule: MAJORITY }, headers);
  const chair = (await api.call('POST', `${url}/contests`, by, { kind: 'irv', title: 'Chair' }, headers)).body;
  await api.call('POST', `${url}/contests/${chair.contestId}/candidates`, by, { name: 'Alex' }, headers);
  await api.call('POST', `${url}/contests/${chair.contestId}/candidates`, by, { name: 'Blair' }, headers);
  expect((await api.call('GET', url, by, undefined, headers)).body.problems).toEqual([]);
  return electionId;
}

/** Moves the voting window, re-freezing the definition hash over it, as if it had been scheduled so. */
async function retime(electionId: string, window: { opensAt?: string; closesAt?: string }) {
  const ref = api.firebase.db.collection('elections').doc(electionId);
  await ref.update(window);
  const { definition } = await new ElectionReader(api.firebase).load(electionId);
  await ref.update({ definitionHash: definitionHash(definition) });
}

async function entries(type: string) {
  const snap = await api.firebase.db.collection('audit_events').where('type', '==', type).get();
  return snap.docs.map((d) => d.data()).sort((a, b) => a.seq - b.seq);
}

beforeEach(async () => {
  await resetEmulators();
  [sa1] = await api.systemAdmins();
  site = await api.member('site@example.test');
  ea = await api.member('election.admin@example.test');
  auditor = await api.member('auditor@example.test');
  await api.grant(site.accountId, 'site_admin', sa1);
  await api.grant(ea.accountId, 'election_admin', sa1);
  await api.grant(auditor.accountId, 'auditor', sa1);
  voters = [await api.member('v1@example.test'), await api.member('v2@example.test'), await api.member('v3@example.test')];
  for (const v of voters) await makeActive(v);
});

describe('a Site Admin approving their own request', () => {
  it('runs a whole election alone: warned before each approval, which the ledger and the public record then show', async () => {
    const electionId = await readyElection(site);
    const url = `/v1/admin/elections/${electionId}`;

    // The roll: refused with the warning until confirmed, then approved by the Site Admin who requested it.
    const roll = (await api.call('POST', `${url}/roll`, site, { reason: 'roll for 2026' })).body;
    expect(roll).toMatchObject({ status: 'pending', count: 3 });
    const unconfirmed = await decide(site, roll.approvalId);
    expect(unconfirmed).toMatchObject({
      status: 409,
      body: { type: PROBLEM_TYPES.ownRequestUnconfirmed, detail: expect.stringContaining('Auditing your own election is not recommended: an independent Auditor should approve it') },
    });
    expect((await api.call('GET', url, site)).body.roll.status).toBe('pending');
    expect((await decide(site, roll.approvalId, { confirm: true })).body).toMatchObject({ status: 'executed', decidedBy: site.accountId });

    // Scheduling, the same way; then voting opens, everyone votes, it closes and is counted.
    const schedule = (await api.call('POST', `${url}/schedule`, site, { reason: 'ready' })).body;
    expect((await decide(site, schedule.id)).status).toBe(409);
    expect((await decide(site, schedule.id, { confirm: true })).body.status).toBe('executed');
    await retime(electionId, { opensAt: minutes(-1), closesAt: minutes(60) });
    expect((await worker.tick()).body).toMatchObject({ electionsOpened: 1 });
    const contests = (await api.call('GET', url, site)).body.contests as { contestId: string; spec: { candidates?: string[] } }[];
    const ballot = (): BallotPart[] => [
      { v: 1, electionId, contestId: contests[0]!.contestId, selection: 'yes', salt: newSalt() },
      { v: 1, electionId, contestId: contests[1]!.contestId, selection: [...contests[1]!.spec.candidates!].reverse(), salt: newSalt() },
    ];
    for (const voter of voters) {
      const { definitionHash: hash } = (await api.call('GET', `/v1/elections/${electionId}/ballot`, voter)).body;
      expect((await api.call('POST', `/v1/elections/${electionId}/ballots`, voter, { definitionHash: hash, parts: ballot() })).status).toBe(201);
    }
    await retime(electionId, { closesAt: minutes(-1) });
    expect((await worker.tick()).body).toMatchObject({ resultsComputed: 1 });

    // Certification, the same way.
    const certify = await api.call('POST', `${url}/certify`, site, { reason: 'count reviewed' });
    expect(certify.status).toBe(201);
    expect((await decide(site, certify.body.id)).body.detail).toMatch(/You requested this yourself/);
    expect((await decide(site, certify.body.id, { confirm: true })).body.status).toBe('executed');
    expect(((await api.call('GET', url, site)).body.election as ElectionRecord).state).toBe('certified');
    // Until the worker seals its ledger block the certification entry is not public: a 404 that no cache may keep, or
    // a verifier goes on finding it missing after it is sealed (as dev's CDN did for ten minutes).
    const certifiedSeq = (await api.call('GET', `/v1/public/elections/${electionId}/results`)).body.certifiedLedgerSeq as number;
    const unsealed = await api.app.inject({ method: 'GET', url: `/v1/public/ledger/entries/${certifiedSeq}` });
    expect([unsealed.statusCode, unsealed.headers['cache-control']]).toEqual([404, 'no-store']);
    await worker.tick(); // destroys the pool key and seals the ledger block holding the certification
    expect((await api.call('GET', `/v1/public/ledger/entries/${certifiedSeq}`)).status).toBe(200);

    // The ledger: every decision and every effect says the approver requested it and was a Site Admin.
    const decided = await entries('approval.decided');
    expect(decided.map((e) => [e.actor, e.payload.selfApproval])).toEqual([
      [site.accountId, SELF_APPROVAL],
      [site.accountId, SELF_APPROVAL],
      [site.accountId, SELF_APPROVAL],
    ]);
    const effects = await Promise.all(['roll.approved', 'election.scheduled', 'results.certified'].map(entries));
    for (const [effect] of effects) expect(effect!.payload.selfApproval).toEqual(SELF_APPROVAL);
    const requests = await api.firebase.db.collection('approval_requests').get();
    expect(requests.docs.map((d) => d.data().decidedByRequester)).toEqual([true, true, true]);

    // The public record lists them, and the public check passes with a warning on each, never a failure.
    const publicUrl = `/v1/public/elections/${electionId}`;
    const record = (await api.call('GET', publicUrl)).body;
    expect(record.election.selfApprovals).toEqual([
      { action: 'roll.approve', approvalId: roll.approvalId, ledgerSeq: effects[0]![0]!.seq, approvedAt: expect.any(String) },
      { action: 'election.schedule', approvalId: schedule.id, ledgerSeq: effects[1]![0]!.seq, approvedAt: expect.any(String) },
      { action: 'election.certify', approvalId: certify.body.id, ledgerSeq: effects[2]![0]!.seq, approvedAt: expect.any(String) },
    ]);
    const results = (await api.call('GET', `${publicUrl}/results`)).body as ResultsRecord;
    expect(results.status).toBe('certified');
    const get = async (path: string) => {
      const res = await api.call('GET', path);
      return res.status === 200 ? res.body : null;
    };
    const evidence: ResultsEvidence = {
      election: record,
      results,
      blocks: await get(`${publicUrl}/sealed-blocks`),
      keys: await get('/v1/public/ledger/keys'),
      ledger: await get(`/v1/public/ledger/entries/${results.ledgerSeq}`),
      anchor: await get('/v1/public/anchors/latest'),
      certification: await get(`/v1/public/ledger/entries/${results.certifiedLedgerSeq}`),
    };
    const check = await checkResults(evidence);
    expect(check.steps.filter((s) => s.ok !== true)).toEqual([]);
    expect(check.steps.find((s) => s.label.startsWith('Certified by'))).toMatchObject({
      label: expect.stringMatching(/^Certified by the Site Admin who requested it, without an independent Auditor/),
      ok: true,
      warning: SELF_APPROVAL_PUBLIC_WARNING,
    });
    expect(check.steps.find((s) => s.label.startsWith('Approved by the person who requested it'))).toMatchObject({
      label: expect.stringContaining('approving the voter roll'),
      ok: true,
      warning: SELF_APPROVAL_PUBLIC_WARNING,
    });

    // Admin › Approvals lists them for every admin who decides requests, newest first.
    const listed = (await api.call('GET', '/v1/admin/approvals/self-approved', auditor)).body as { action: string; decidedByRequester: boolean }[];
    expect(listed.map((r) => [r.action, r.decidedByRequester])).toEqual([
      ['election.certify', true],
      ['election.schedule', true],
      ['roll.approve', true],
    ]);
    expect((await api.call('GET', '/v1/admin/approvals/self-approved', voters[0])).status).toBe(403);

    // A shared link to the results says so too, on its card and in its description.
    const preview = await api.app.get(ResultsPreviews).preview({ id: electionId });
    expect(preview?.card?.kicker).toBe('Election results · Certified without an Auditor');
    expect(preview?.description).toMatch(/certified by the Site Admin who requested it, without an independent Auditor: .* Earlier steps were approved the same way.$/);
  });

  it('cancels a scheduled election alone, and rejects their own request without the warning', async () => {
    const electionId = await readyElection(site);
    const url = `/v1/admin/elections/${electionId}`;
    const first = (await api.call('POST', `${url}/roll`, site, { reason: 'roll' })).body;
    expect((await decide(site, first.approvalId, { decision: 'reject' })).body).toMatchObject({ status: 'rejected', decidedBy: site.accountId });
    const [rejected] = await entries('approval.decided');
    expect(rejected!.payload).toMatchObject({ decision: 'reject', selfApproval: SELF_APPROVAL });

    const roll = (await api.call('POST', `${url}/roll`, site, { reason: 'roll' })).body;
    await decide(site, roll.approvalId, { confirm: true });
    const schedule = (await api.call('POST', `${url}/schedule`, site, { reason: 'go' })).body;
    await decide(site, schedule.id, { confirm: true });
    const cancel = (await api.call('POST', `${url}/cancel`, site, { reason: 'bylaws dispute' })).body;
    expect(cancel.request).toMatchObject({ action: 'election.cancel' });
    expect((await decide(site, cancel.request.id)).body.type).toBe(PROBLEM_TYPES.ownRequestUnconfirmed);
    expect((await decide(site, cancel.request.id, { confirm: true })).body.status).toBe('executed');
    expect((await api.call('GET', url, site)).body.election.state).toBe('cancelled');
    expect((await entries('election.cancelled'))[0]!.payload.selfApproval).toEqual(SELF_APPROVAL);
    const record = (await api.call('GET', `/v1/public/elections/${electionId}`)).body;
    expect(record.election.selfApprovals.map((s: { action: string }) => s.action)).toEqual(['roll.approve', 'election.schedule', 'election.cancel']);
  });

  it('leaves the two-person rule whole for everyone else, an Election Admin with another admin role included', async () => {
    const both = await api.member('both@example.test');
    await api.grant(both.accountId, 'election_admin', sa1);
    await api.grant(both.accountId, 'membership_admin', sa1);
    for (const requester of [ea, both]) {
      const roll = (await api.call('POST', `/v1/admin/elections/${await readyElection(requester)}/roll`, requester, { reason: 'roll' })).body;
      for (const decision of ['approve', 'reject'] as const) {
        expect(await decide(requester, roll.approvalId, { decision, confirm: true })).toMatchObject({
          status: 403,
          body: { detail: 'the approver must be a different person than the requester' },
        });
      }
    }
    const decided = await api.firebase.db.collection('approval_requests').where('decidedByRequester', '==', true).get();
    expect(decided.empty).toBe(true);
  });

  it('never lets a test persona decide its own request, even the Test Site Admin, whoever acts as it', async () => {
    const personas = (await api.call('POST', '/v1/testing/personas', sa1, {})).body as PersonaSummary[];
    const testSiteAdmin = { 'x-act-as': personas.find((p) => p.label === 'Test Site Admin')!.accountId };
    for (const operator of [sa1, site]) {
      const electionId = await readyElection(operator, testSiteAdmin);
      const roll = (await api.call('POST', `/v1/admin/elections/${electionId}/roll`, operator, { reason: 'rehearsal roll' }, testSiteAdmin)).body;
      expect(roll.status).toBe('pending');
      expect(await decide(operator, roll.approvalId, { confirm: true, headers: testSiteAdmin })).toMatchObject({
        status: 403,
        body: { detail: 'the approver must be a different person than the requester: a test persona never decides its own request' },
      });
    }
  });
});
