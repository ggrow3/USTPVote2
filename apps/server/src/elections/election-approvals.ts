import { randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { seedCommitment } from 'ustp-audit';
import {
  adoptedBylaws,
  amendingContests,
  amendmentProblems,
  Collections,
  definitionHash,
  electionTransitionAuthority,
  isRehearsalRoll,
  termsFromResults,
  validateDefinition,
  type Actor,
  type ApprovalRequestRecord,
  type CancelPayload,
  type CertifyPayload,
  type ElectionRecord,
  type ElectionSelfApproval,
  type PositionRecord,
  type PositionTermRecord,
  type ResultsRecord,
  type RollApprovalPayload,
  type RollSnapshotRecord,
  type SchedulePayload,
} from 'ustp-domain';
import type { ApprovalHandler, PreparedDecision } from '../administration/approval-handler.js';
import { NO_EFFECT } from '../administration/approval-handler.js';
import { CONFIG, type ServerConfig } from '../config.js';
import { Firebase } from '../infra/firebase.js';
import { SECRET_STORE, type SecretStore } from '../infra/secret-store.js';
import { MembershipService } from '../membership/membership.service.js';
import { ElectionReader } from './election-reader.js';

interface PreparedSeed {
  readonly seedRef: string;
  readonly commitment: string;
}

/**
 * Executes the two-person election actions (design §6.1, §6.3, §10.2): approving a voter roll, scheduling (which
 * freezes the definition and commits to the tie-break seed), cancelling a scheduled or open election, and certifying
 * its results (which also creates the terms of office the results decide, §6.4).
 */
@Injectable()
export class ElectionApprovals implements ApprovalHandler {
  constructor(
    private readonly firebase: Firebase,
    private readonly reader: ElectionReader,
    private readonly membership: MembershipService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(CONFIG) private readonly config: ServerConfig,
  ) {}

  /**
   * Scheduling: generate the tie-break seed and store it secretly before the transaction (Secret Manager is not
   * transactional). Each attempt gets its own secret; the election records the one it committed to.
   */
  async beforeApprove(request: ApprovalRequestRecord): Promise<PreparedSeed | undefined> {
    if (request.action !== 'election.schedule') return undefined;
    const { electionId } = request.payload as unknown as SchedulePayload;
    const seed = randomBytes(32).toString('hex');
    const seedRef = await this.secrets.create(`tiebreak-seed-${electionId}`, seed);
    return { seedRef, commitment: seedCommitment(seed) };
  }

  async approve(tx: Transaction, request: ApprovalRequestRecord, approver: Actor, prepared: unknown): Promise<PreparedDecision> {
    switch (request.action) {
      case 'roll.approve':
        return this.approveRoll(tx, request, approver);
      case 'election.schedule':
        if (!prepared) throw new InternalServerErrorException('scheduling needs a prepared seed');
        return this.approveSchedule(tx, request, approver, prepared as PreparedSeed);
      case 'election.cancel':
        return this.approveCancel(tx, request, approver);
      case 'election.certify':
        return this.approveCertify(tx, request, approver);
      default:
        throw new ConflictException(`${request.action} is not an election action`);
    }
  }

  async reject(tx: Transaction, request: ApprovalRequestRecord): Promise<PreparedDecision> {
    if (request.action !== 'roll.approve') return NO_EFFECT;
    const { snapshotId } = request.payload as unknown as RollApprovalPayload;
    const ref = this.snapshotRef(snapshotId);
    const snapshot = (await tx.get(ref)).data() as RollSnapshotRecord | undefined;
    if (snapshot?.status !== 'pending') return NO_EFFECT;
    return { events: [], apply: () => tx.update(ref, { status: 'rejected', decidedAt: new Date().toISOString() }) };
  }

  private async approveRoll(tx: Transaction, request: ApprovalRequestRecord, approver: Actor): Promise<PreparedDecision> {
    const payload = request.payload as unknown as RollApprovalPayload;
    const election = await this.election(tx, payload.electionId);
    if (election.state !== 'draft') throw new ConflictException('the roll can only change while the election is a draft');
    const ref = this.snapshotRef(payload.snapshotId);
    const snapshot = (await tx.get(ref)).data() as RollSnapshotRecord | undefined;
    if (
      snapshot?.status !== 'pending' ||
      snapshot.electionId !== payload.electionId ||
      snapshot.merkleRoot !== payload.merkleRoot ||
      snapshot.count !== payload.count ||
      isRehearsalRoll(snapshot.criteria) !== isRehearsalRoll(payload.criteria)
    ) {
      throw new ConflictException('the roll no longer matches what was requested');
    }
    this.assertRehearsalAllowed(snapshot);
    await this.assertNotCandidate(tx, payload.electionId, approver.accountId);
    const previous = election.rollSnapshotId && election.rollSnapshotId !== snapshot.snapshotId ? election.rollSnapshotId : null;
    const now = new Date().toISOString();
    return {
      events: [
        {
          type: 'roll.approved',
          actor: approver.accountId,
          subject: payload.electionId,
          payload: { ...payload, asOf: snapshot.asOf, approvalId: request.id },
        },
      ],
      apply: () => {
        tx.update(ref, { status: 'approved', decidedBy: approver.accountId, decidedAt: now });
        if (previous) tx.update(this.snapshotRef(previous), { status: 'superseded' });
        tx.update(this.electionRef(payload.electionId), { rollSnapshotId: snapshot.snapshotId, updatedAt: now });
      },
    };
  }

  private async approveSchedule(
    tx: Transaction,
    request: ApprovalRequestRecord,
    approver: Actor,
    seed: PreparedSeed,
  ): Promise<PreparedDecision> {
    const payload = request.payload as unknown as SchedulePayload;
    const { election, definition, proposals } = await this.reader.load(payload.electionId, tx);
    if (election.state !== 'draft') throw new ConflictException(`the election is already ${election.state}`);
    if (definitionHash(definition) !== payload.definitionHash) {
      throw new ConflictException('the election changed after scheduling was requested; request scheduling again');
    }
    // The bylaws may have been republished since the request: amendments must still fit the current version.
    const amending = amendingContests(definition, proposals);
    const problems = [...validateDefinition(definition), ...amendmentProblems(amending, await this.membership.currentBylaws(tx))];
    if (problems.length) throw new ConflictException(`not ready to schedule: ${problems.join('; ')}`);
    if (election.rollSnapshotId !== payload.rollSnapshotId) throw new ConflictException('the voter roll changed since the request');
    const roll = (await tx.get(this.snapshotRef(payload.rollSnapshotId))).data() as RollSnapshotRecord | undefined;
    if (roll?.status !== 'approved' || roll.merkleRoot !== payload.rollMerkleRoot) {
      throw new ConflictException('the voter roll is no longer approved');
    }
    this.assertRehearsalAllowed(roll);
    await this.assertNotCandidate(tx, payload.electionId, approver.accountId);
    const now = new Date().toISOString();
    return {
      events: [
        {
          type: 'election.scheduled',
          actor: approver.accountId,
          subject: payload.electionId,
          payload: {
            ...payload,
            rollCount: roll.count,
            tieBreakSeedCommitment: seed.commitment,
            opensAt: election.opensAt,
            closesAt: election.closesAt,
            approvalId: request.id,
          },
        },
      ],
      apply: () =>
        tx.update(this.electionRef(payload.electionId), {
          state: 'scheduled',
          definitionHash: payload.definitionHash,
          tieBreakSeedCommitment: seed.commitment,
          tieBreakSeedRef: seed.seedRef,
          amendsBylaws: amending[0] ? { ...amending[0].amendment.base } : null,
          scheduledAt: now,
          updatedAt: now,
        }),
    };
  }

  private async approveCancel(tx: Transaction, request: ApprovalRequestRecord, approver: Actor): Promise<PreparedDecision> {
    const payload = request.payload as unknown as CancelPayload;
    const election = await this.election(tx, payload.electionId);
    if (election.state !== payload.fromState || electionTransitionAuthority(election.state, 'cancelled') !== 'two_person') {
      throw new ConflictException(`the election is now ${election.state}; request cancellation again if still needed`);
    }
    await this.assertNotCandidate(tx, payload.electionId, approver.accountId);
    const now = new Date().toISOString();
    return {
      events: [
        {
          type: 'election.cancelled',
          actor: approver.accountId,
          subject: payload.electionId,
          payload: { ...payload, approvalId: request.id, reason: request.reason },
        },
      ],
      apply: () => tx.update(this.electionRef(payload.electionId), { state: 'cancelled', cancelledAt: now, updatedAt: now }),
    };
  }

  /**
   * Certification (design §6.1, §9): only the provisional results the request named, for a closed election. The
   * results become certified, the election Certified, and every winner of a contest tied to an office gets a term from
   * now (§6.4), all ledgered in the decision's transaction.
   */
  private async approveCertify(tx: Transaction, request: ApprovalRequestRecord, approver: Actor): Promise<PreparedDecision> {
    const payload = request.payload as unknown as CertifyPayload;
    const { electionId } = payload;
    const { election, definition, candidates, proposals } = await this.reader.load(electionId, tx);
    if (election.state !== 'closed') throw new ConflictException(`the election is ${election.state}; only closed elections are certified`);
    const amending = amendingContests(definition, proposals);
    const bylawsBase = amending[0] ? await this.membership.bylawsRecord(amending[0].amendment.base.version, tx) : null;
    const resultsRef = this.firebase.db.collection(Collections.results).doc(electionId);
    const results = (await tx.get(resultsRef)).data() as ResultsRecord | undefined;
    if (!results || results.status !== 'provisional' || results.resultsHash !== payload.resultsHash) {
      throw new ConflictException('the results are no longer the ones certification was requested for');
    }
    const positionIds = [...new Set(definition.contests.map((c) => c.positionId).filter((id): id is string => !!id))];
    const positionSnaps = positionIds.length
      ? await tx.getAll(...positionIds.map((id) => this.firebase.db.collection(Collections.positions).doc(id)))
      : [];
    await this.assertNotCandidate(tx, electionId, approver.accountId);

    const now = new Date().toISOString();
    let terms;
    try {
      terms = termsFromResults({
        definition,
        bundle: results.bundle,
        resultsHash: results.resultsHash,
        candidates,
        positions: new Map(positionSnaps.filter((s) => s.exists).map((s) => [s.id, s.data() as PositionRecord])),
        startsAt: now,
      });
    } catch (e) {
      throw new ConflictException(e instanceof Error ? e.message : String(e));
    }
    // The bylaws the passed amendments give (design §6.6): their hash goes into the ledger with the certification, so
    // the text to adopt is fixed now, whatever happens to the code that computes it.
    let bylaws: { base: { version: string; contentHash: string }; contentHash: string } | null = null;
    if (amending[0]) {
      if (!bylawsBase) throw new ConflictException(`bylaws version ${amending[0].amendment.base.version}, which this election amends, is missing`);
      const result = adoptedBylaws({ definition, proposals, bundle: results.bundle, base: bylawsBase });
      if (!result.ok) throw new ConflictException(result.problems.join('; '));
      if (result.adopted.changed) {
        bylaws = { base: { version: bylawsBase.version, contentHash: bylawsBase.contentHash }, contentHash: result.adopted.contentHash };
      }
    }
    const termRefs = terms.map(() => this.firebase.db.collection(Collections.positionTerms).doc());
    return {
      events: [
        {
          type: 'results.certified',
          actor: approver.accountId,
          subject: electionId,
          payload: { electionId, resultsHash: results.resultsHash, approvalId: request.id, terms: terms.length, ...(bylaws && { bylaws }) },
        },
        ...terms.map((term, i) => ({
          type: 'position_term.created' as const,
          actor: approver.accountId,
          subject: term.positionId,
          payload: { termId: termRefs[i]!.id, ...term },
        })),
      ],
      apply: (seqs) => {
        tx.update(resultsRef, { status: 'certified', certifiedAt: now, certifiedLedgerSeq: seqs[0] });
        tx.update(this.electionRef(electionId), { state: 'certified', certifiedAt: now, updatedAt: now });
        terms.forEach((term, i) => {
          const record: PositionTermRecord = { ...term, termId: termRefs[i]!.id, status: 'active', endedAt: null, endReason: null };
          tx.create(termRefs[i]!, record);
        });
      },
    };
  }

  /**
   * A Site Admin approved their own request (design §10.2): the election keeps a list of such steps, each with the
   * public ledger entry recording it (`ledgerSeq`, marked `selfApproval`), so every page showing the election can warn.
   * Called in the decision's transaction, after the ledger append.
   */
  noteSelfApproval(tx: Transaction, request: ApprovalRequestRecord, ledgerSeq: number, approvedAt: string): void {
    const { electionId } = request.payload as { electionId: string };
    const note: ElectionSelfApproval = { action: request.action as ElectionSelfApproval['action'], approvalId: request.id, ledgerSeq, approvedAt };
    tx.update(this.electionRef(electionId), { selfApprovals: FieldValue.arrayUnion(note) });
  }

  /** A rehearsal roll (test voters only) is approved or scheduled only where testing mode is on (design §10.4). */
  private assertRehearsalAllowed(roll: RollSnapshotRecord): void {
    if (isRehearsalRoll(roll.criteria) && !this.config.testingMode) {
      throw new ForbiddenException('this is a rehearsal roll of test voters only, and testing mode is off on this deployment');
    }
  }

  private async election(tx: Transaction, electionId: string): Promise<ElectionRecord> {
    const snap = await tx.get(this.electionRef(electionId));
    if (!snap.exists) throw new ConflictException('the election no longer exists');
    return snap.data() as ElectionRecord;
  }

  private async assertNotCandidate(tx: Transaction, electionId: string, accountId: string): Promise<void> {
    if (await this.reader.isCandidate(tx, electionId, accountId)) {
      throw new ForbiddenException('you are a candidate in this election, so you cannot decide this');
    }
  }

  private electionRef(electionId: string) {
    return this.firebase.db.collection(Collections.elections).doc(electionId);
  }

  private snapshotRef(snapshotId: string) {
    return this.firebase.db.collection(Collections.eligibilitySnapshots).doc(snapshotId);
  }
}
