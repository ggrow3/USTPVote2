import { beforeEach, describe, expect, it, vi } from 'vitest';
import { selfApprovalWarning, type ApprovalRequestRecord, type Role } from 'ustp-domain';

/** What the person answers in the dialogs, and who they are. */
const ui = vi.hoisted(() => ({
  confirm: true,
  reason: 'checked the roll' as string | null,
  dialogs: [] as Record<string, unknown>[],
  held: ['site_admin'] as string[],
  me: 'sa1',
  persona: null as { accountId: string; label: string } | null,
}));
const client = vi.hoisted(() => ({ api: vi.fn() }));

vi.mock('./api.js', () => client);
vi.mock('./dialogs.js', () => ({
  dialog: vi.fn((options: Record<string, unknown>) => {
    ui.dialogs.push(options);
    const chain = {
      onOk: (fn: () => void) => (ui.confirm && fn(), chain),
      onCancel: (fn: () => void) => (!ui.confirm && fn(), chain),
    };
    return chain;
  }),
  askReason: vi.fn(async () => ui.reason),
  attempt: vi.fn(async (action: () => Promise<unknown>) => (await action(), true)),
}));
vi.mock('./session.js', () => ({
  holdsRole: (...roles: Role[]) => roles.some((r) => ui.held.includes(r)),
  session: {
    get me() {
      return { account: { accountId: ui.me } };
    },
  },
}));
vi.mock('./acting.js', () => ({
  acting: {
    get persona() {
      return ui.persona;
    },
  },
}));

const { decideRequest, decidesOwnRequests, isMine } = await import('./own-request.js');

const request = (requestedBy: string): ApprovalRequestRecord => ({
  id: 'req1',
  action: 'election.certify',
  subject: 'e1',
  payload: { electionId: 'e1', resultsHash: 'abc123' },
  payloadHash: 'h',
  reason: 'voting closed',
  requestedBy,
  requestedAt: '2026-12-01T00:00:00.000Z',
  approverRole: 'auditor',
  status: 'pending',
  expiresAt: '2026-12-08T00:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
});

beforeEach(() => {
  Object.assign(ui, { confirm: true, reason: 'checked the roll', dialogs: [], held: ['site_admin'], me: 'sa1', persona: null });
  client.api.mockReset().mockResolvedValue({});
});

describe('a Site Admin deciding their own request (design §10.2)', () => {
  it('may, on their own sign-in; nobody else, and not while acting as a test persona', () => {
    expect(decidesOwnRequests()).toBe(true);
    ui.persona = { accountId: 'persona-site', label: 'Test Site Admin' };
    expect(decidesOwnRequests()).toBe(false);
    ui.persona = null;
    for (const held of [['election_admin', 'auditor'], ['auditor'], ['system_admin'], ['election_admin']]) {
      ui.held = held;
      expect(decidesOwnRequests(), held.join()).toBe(false);
    }
  });

  it('is warned first, must confirm, and then sends the confirmation with the decision', async () => {
    expect(isMine(request('sa1'))).toBe(true);
    expect(await decideRequest(request('sa1'), 'approve', 'Approved')).toBe(true);
    expect(ui.dialogs).toHaveLength(1);
    expect(ui.dialogs[0]).toMatchObject({
      title: 'Approve your own request?',
      message: selfApprovalWarning('election.certify'),
      focus: 'cancel',
      ok: { label: 'Approve anyway' },
    });
    expect(String(ui.dialogs[0]!.message)).toContain('Auditing your own election is not recommended');
    expect(client.api).toHaveBeenCalledWith('POST', '/v1/admin/approvals/req1/decision', {
      decision: 'approve',
      reason: 'checked the roll',
      confirmOwnRequest: true,
    });
  });

  it('approves nothing when they cancel the warning or give no reason', async () => {
    ui.confirm = false;
    expect(await decideRequest(request('sa1'), 'approve', 'Approved')).toBe(false);
    ui.confirm = true;
    ui.reason = null;
    expect(await decideRequest(request('sa1'), 'approve', 'Approved')).toBe(false);
    expect(client.api).not.toHaveBeenCalled();
  });

  it('takes their own request back with no warning, and decides others’ requests as before', async () => {
    expect(await decideRequest(request('sa1'), 'reject', 'Rejected')).toBe(true);
    expect(await decideRequest(request('ea1'), 'approve', 'Approved')).toBe(true);
    expect(ui.dialogs).toHaveLength(0);
    expect(client.api.mock.calls.map((c) => c[2])).toEqual([
      { decision: 'reject', reason: 'checked the roll' },
      { decision: 'approve', reason: 'checked the roll' },
    ]);
  });
});
