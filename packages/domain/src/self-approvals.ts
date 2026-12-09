import { selfApprovalOf } from './approvals.js';
import type { ElectionSelfApproval } from './elections.js';
import type { LedgerEntry, LedgerEventType } from './ledger-events.js';

/**
 * Steps of an election a Site Admin approved on their own request (design §10.2): what every page and report showing
 * the election says about them. They are allowed; they are never hidden.
 */

/** Each step in a sentence. */
export const SELF_APPROVED_STEP_NAMES: Readonly<Record<ElectionSelfApproval['action'], string>> = {
  'roll.approve': 'approving the voter roll',
  'election.schedule': 'scheduling',
  'election.cancel': 'cancelling the election',
  'election.certify': 'certifying the results',
};

/** The public ledger entry that records each step, marked `selfApproval` when its requester approved it. */
export const SELF_APPROVAL_ENTRY_TYPES: Readonly<Record<ElectionSelfApproval['action'], LedgerEventType>> = {
  'roll.approve': 'roll.approved',
  'election.schedule': 'election.scheduled',
  'election.cancel': 'election.cancelled',
  'election.certify': 'results.certified',
};

/** The warning shown with them, publicly and to admins alike. */
export const SELF_APPROVAL_PUBLIC_WARNING =
  'The Site Admin who requested these steps approved them too, so no independent Auditor checked them. ' +
  'Site Admins are allowed to, and the audit ledger records it; it is not recommended.';

/** "approving the voter roll (ledger entry 12), scheduling (entry 15)". */
export function selfApprovedStepsText(steps: readonly ElectionSelfApproval[]): string {
  return steps
    .map((s, i) => `${SELF_APPROVED_STEP_NAMES[s.action] ?? s.action} (${i === 0 ? 'ledger entry' : 'entry'} ${s.ledgerSeq})`)
    .join(', ');
}

/**
 * The election record's list of self-approved steps against its ledger entries (`entries`, the election's verified
 * public ones): every listed step's entry is this election's entry of that kind for that approval, marked; and every
 * marked entry of those kinds is listed, so the record cannot leave one out. `pending` lists steps whose entry is not
 * in a verified ledger block yet (`blockedThrough`, the last seq a verified block covers).
 */
export function selfApprovalProblems(
  electionId: string,
  listed: readonly ElectionSelfApproval[],
  entries: readonly LedgerEntry[],
  blockedThrough: number,
): { readonly problems: string[]; readonly pending: number[] } {
  const problems: string[] = [];
  const pending: number[] = [];
  const bySeq = new Map(entries.map((e) => [e.seq, e]));
  for (const step of listed) {
    const entry = bySeq.get(step.ledgerSeq);
    const name = SELF_APPROVED_STEP_NAMES[step.action] ?? step.action;
    if (!entry) {
      if (step.ledgerSeq > blockedThrough) pending.push(step.ledgerSeq);
      else problems.push(`${name}: ledger entry ${step.ledgerSeq} is not one of this election's verified public entries`);
      continue;
    }
    if (entry.type !== SELF_APPROVAL_ENTRY_TYPES[step.action] || (entry.subject !== electionId && entry.payload.electionId !== electionId)) {
      problems.push(`${name}: ledger entry ${step.ledgerSeq} is not this election's ${SELF_APPROVAL_ENTRY_TYPES[step.action] ?? 'entry'}`);
    } else if (entry.payload.approvalId !== step.approvalId) {
      problems.push(`${name}: ledger entry ${step.ledgerSeq} records approval ${String(entry.payload.approvalId)}, not ${step.approvalId}`);
    } else if (!selfApprovalOf(entry.payload)) {
      problems.push(`${name}: ledger entry ${step.ledgerSeq} does not record a self-approval`);
    }
  }
  const kinds = new Set<LedgerEventType>(Object.values(SELF_APPROVAL_ENTRY_TYPES));
  for (const entry of entries) {
    if (!kinds.has(entry.type) || !selfApprovalOf(entry.payload)) continue;
    if (!listed.some((s) => s.ledgerSeq === entry.seq)) {
      problems.push(`ledger entry ${entry.seq} (${entry.type}) records a self-approval the election record leaves out`);
    }
  }
  return { problems, pending };
}
