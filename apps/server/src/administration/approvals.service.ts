import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'firebase-admin/firestore';
import { hashCanonical } from 'ustp-audit';
import {
  APPROVAL_TTL_DAYS,
  checkCanApprove,
  checkCanRequest,
  checkOwnRequestConfirmed,
  isAwaitingDecision,
  isOwnRequest,
  Collections,
  SELF_APPROVAL,
  TWO_PERSON_ACTIONS,
  type Actor,
  type ApprovalDecisionInput,
  type ApprovalRequestRecord,
  type ApprovalStatus,
  type LedgerEvent,
  type TwoPersonAction,
} from 'ustp-domain';
import { actorOf, type RequestContext } from '../auth/principal.js';
import { assertCheck } from '../common/validation.js';
import { CONFIG, type ServerConfig } from '../config.js';
import { ElectionApprovals } from '../elections/election-approvals.js';
import { Firebase } from '../infra/firebase.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { PositionApprovals } from '../positions/position-approvals.js';
import { NO_EFFECT, type ApprovalHandler } from './approval-handler.js';
import { RoleChanges } from './role-changes.js';

export interface NewRequest {
  readonly action: TwoPersonAction;
  /** The account or election the action affects. */
  readonly subject: string;
  readonly payload: object;
  readonly reason: string;
  readonly requestedBy: string;
  /** Pre-allocated request ID, when the caller needs it before the request exists. */
  readonly id?: string;
}

/**
 * The two-person rule (design §10.2): one admin requests, a different admin with the approving role decides, and
 * the action executes on exactly the payload that was approved. Each action's effect lives in its handler. The one
 * exception, a Site Admin deciding their own request (`decidesOwnRequests`), is warned first and marked in the ledger
 * (`SELF_APPROVAL`) on the decision and on every entry recording its effect.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly firebase: Firebase,
    private readonly ledger: LedgerService,
    @Inject(CONFIG) private readonly config: ServerConfig,
    private readonly roles: RoleChanges,
    private readonly elections: ElectionApprovals,
    private readonly positions: PositionApprovals,
  ) {}

  /** Checks the caller may request `action` about `subject`; call before opening the request's transaction. */
  assertCanRequest(ctx: RequestContext, action: TwoPersonAction, subject?: string): Actor {
    const actor = actorOf(ctx, this.config.adminMfaRequired);
    assertCheck(checkCanRequest(action, actor, subject), ForbiddenException);
    return actor;
  }

  /**
   * Records a request inside the caller's transaction. Refuses a second request for the same action and subject
   * while one is waiting for a decision; one that expired undecided no longer stands in the way. Call after the
   * transaction's own reads and before its writes.
   */
  async createRequest(tx: Transaction, input: NewRequest): Promise<ApprovalRequestRecord> {
    const db = this.firebase.db;
    const duplicate = await tx.get(
      db
        .collection(Collections.approvalRequests)
        .where('action', '==', input.action)
        .where('subject', '==', input.subject)
        .where('status', '==', 'pending'),
    );
    const now = new Date();
    if (duplicate.docs.some((d) => isAwaitingDecision(d.data() as ApprovalRequestRecord, now))) {
      throw new ConflictException('a request for this is already waiting for a decision');
    }

    const ref = input.id ? db.collection(Collections.approvalRequests).doc(input.id) : db.collection(Collections.approvalRequests).doc();
    const record: ApprovalRequestRecord = {
      id: ref.id,
      action: input.action,
      subject: input.subject,
      payload: { ...input.payload },
      payloadHash: hashCanonical(input.payload),
      reason: input.reason,
      requestedBy: input.requestedBy,
      requestedAt: now.toISOString(),
      approverRole: TWO_PERSON_ACTIONS[input.action].approver,
      status: 'pending',
      expiresAt: new Date(now.getTime() + APPROVAL_TTL_DAYS * 86_400_000).toISOString(),
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
    };
    await this.ledger.record(tx, [
      {
        type: 'approval.requested',
        actor: input.requestedBy,
        subject: input.subject,
        payload: { approvalId: record.id, action: input.action, payloadHash: record.payloadHash, reason: input.reason },
      },
    ]);
    tx.create(ref, record);
    return record;
  }

  allocateId(): string {
    return this.firebase.db.collection(Collections.approvalRequests).doc().id;
  }

  /**
   * Requests by status, oldest first. `pending` means waiting for a decision: a request past its expiry keeps that
   * status on its record (nothing rewrites it) but is left out. Every request expires `APPROVAL_TTL_DAYS` after it
   * was made, so the query skips the expired by `requestedAt` (the index it already uses) and the filter is exact.
   */
  async list(status: ApprovalStatus): Promise<ApprovalRequestRecord[]> {
    const now = new Date();
    let query = this.firebase.db.collection(Collections.approvalRequests).where('status', '==', status);
    if (status === 'pending') {
      query = query.where('requestedAt', '>', new Date(now.getTime() - APPROVAL_TTL_DAYS * 86_400_000).toISOString());
    }
    const snap = await query.orderBy('requestedAt').limit(200).get();
    const requests = snap.docs.map((d) => d.data() as ApprovalRequestRecord);
    return status === 'pending' ? requests.filter((r) => isAwaitingDecision(r, now)) : requests;
  }

  /**
   * Requests a Site Admin approved themselves (design §10.2), newest first: Admin › Approvals lists them under a warning.
   * Equality on one field needs no composite index; there are few, so they are ordered here.
   */
  async selfApproved(): Promise<ApprovalRequestRecord[]> {
    const snap = await this.firebase.db.collection(Collections.approvalRequests).where('decidedByRequester', '==', true).limit(500).get();
    return snap.docs
      .map((d) => d.data() as ApprovalRequestRecord)
      .filter((r) => r.status === 'executed')
      .sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? ''))
      .slice(0, 100);
  }

  async decide(ctx: RequestContext, id: string, input: ApprovalDecisionInput): Promise<ApprovalRequestRecord> {
    const actor = actorOf(ctx, this.config.adminMfaRequired);
    const db = this.firebase.db;
    const ref = db.collection(Collections.approvalRequests).doc(id);

    // Authorize before any side effect a handler performs outside the transaction.
    const before = (await ref.get()).data() as ApprovalRequestRecord | undefined;
    if (!before) throw new NotFoundException('no such approval request');
    this.assertCanDecide(before, actor);
    // A Site Admin approving their own request has seen the warning (design §10.2); refused with its text until then.
    assertCheck(checkOwnRequestConfirmed(before, actor, input));
    const handler = this.handlerFor(before.action);
    const prepared = input.decision === 'approve' && handler.beforeApprove ? await handler.beforeApprove(before) : undefined;

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const request = snap.data() as ApprovalRequestRecord;
      this.assertCanDecide(request, actor);
      if (hashCanonical(request.payload) !== request.payloadHash) {
        throw new ConflictException('the request payload no longer matches what was requested');
      }

      const effect =
        input.decision === 'approve'
          ? await handler.approve(tx, request, actor, prepared)
          : handler.reject
            ? await handler.reject(tx, request)
            : NO_EFFECT;
      // Only a Site Admin gets this far deciding their own request (checkCanApprove); every entry says so.
      const own = isOwnRequest(request, actor);
      const marked = (event: LedgerEvent): LedgerEvent => (own ? { ...event, payload: { ...event.payload, selfApproval: SELF_APPROVAL } } : event);
      const seqs = await this.ledger.record(tx, [
        marked({
          type: 'approval.decided',
          actor: actor.accountId,
          subject: request.subject,
          payload: { approvalId: id, action: request.action, decision: input.decision, reason: input.reason },
        }),
        ...effect.events.map(marked),
      ]);
      effect.apply(seqs.slice(1));
      const decidedAt = new Date().toISOString();
      if (own && input.decision === 'approve' && handler === this.elections) {
        this.elections.noteSelfApproval(tx, request, seqs[1]!, decidedAt);
      }
      const decided: ApprovalRequestRecord = {
        ...request,
        status: input.decision === 'approve' ? 'executed' : 'rejected',
        decidedBy: actor.accountId,
        decidedAt,
        decisionReason: input.reason,
        ...(own && { decidedByRequester: true as const }),
      };
      tx.set(ref, decided);
      return decided;
    });
  }

  private assertCanDecide(request: ApprovalRequestRecord, actor: Actor): void {
    assertCheck(
      checkCanApprove(
        {
          action: request.action,
          requestedBy: request.requestedBy,
          status: request.status,
          expiresAt: new Date(request.expiresAt),
          subject: request.subject,
        },
        actor,
      ),
      ForbiddenException,
    );
  }

  private handlerFor(action: TwoPersonAction): ApprovalHandler {
    // Role requests come only from before role changes needed one admin (design §10.2).
    if (action === 'role.grant' || action === 'role.revoke') return this.roles;
    if (action === 'position.modify' || action === 'position.appoint') return this.positions;
    return this.elections; // roll.approve, election.schedule, election.certify, election.cancel
  }
}
