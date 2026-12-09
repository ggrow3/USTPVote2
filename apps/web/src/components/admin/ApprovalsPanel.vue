<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { isAwaitingDecision, type ApprovalRequestRecord } from 'ustp-domain';
import { api } from '../../api.js';
import { aRole, describeRequest, reviewLink } from '../../approval-text.js';
import { attempt } from '../../dialogs.js';
import { decideRequest, decidesOwnRequests, isMine, OWN_REQUEST_NOTE } from '../../own-request.js';
import { hasRole, session } from '../../session.js';

const pending = ref<ApprovalRequestRecord[]>([]);
/** An empty list only means "nothing pending" once a load has succeeded. */
const listState = ref<'loading' | 'ready' | 'failed'>('loading');
/** Requests a Site Admin approved themselves (design §10.2), newest first. */
const selfApproved = ref<ApprovalRequestRecord[]>([]);
const me = computed(() => session.me?.account?.accountId);

/** Why the current admin cannot decide a request, mirroring the server's two-person checks (design §10.2). */
function blocker(r: ApprovalRequestRecord): string | null {
  if (isMine(r) && !decidesOwnRequests()) return 'You requested this; another admin must decide.';
  if (r.subject === me.value) return 'This affects your own account.';
  if (!hasRole(r.approverRole)) return `Needs ${aRole(r.approverRole)} to decide.`;
  return null;
}

/** A Site Admin's own request, which they may decide after a warning. */
const ownDecidable = (r: ApprovalRequestRecord) => isMine(r) && !blocker(r);

const describe = describeRequest;

async function load() {
  const ok = await attempt(async () => {
    const [waiting, self] = await Promise.all([
      api<ApprovalRequestRecord[]>('GET', '/v1/admin/approvals?status=pending'),
      api<ApprovalRequestRecord[]>('GET', '/v1/admin/approvals/self-approved'),
    ]);
    // The api leaves expired requests out; the filter covers a response from before it did.
    pending.value = waiting.filter((r) => isAwaitingDecision(r));
    selfApproved.value = self;
  });
  listState.value = ok ? 'ready' : 'failed';
}

async function decide(r: ApprovalRequestRecord, decision: 'approve' | 'reject') {
  if (await decideRequest(r, decision, decision === 'approve' ? 'Approved and executed' : 'Rejected')) await load();
}

onMounted(load);
</script>

<template>
  <div class="ustp-content">
    <div class="ustp-header">
      <h2 class="text-subtitle1">Pending two-person requests</h2>
      <q-btn flat dense icon="refresh" aria-label="Refresh requests" @click="load" />
    </div>
    <p v-if="hasRole('system_admin', 'site_admin')" class="text-grey-7">
      Role changes no longer come here: make them in the People section, where they take effect at once.
    </p>
    <div v-if="listState === 'failed'" class="text-grey-7">Could not load requests.</div>
    <div v-else-if="listState === 'ready' && !pending.length" class="text-grey-7">Nothing waiting for a decision.</div>
    <q-list v-else bordered separator>
      <q-item v-for="r in pending" :key="r.id" :class="{ 'ustp-self-approved': ownDecidable(r) }">
        <q-item-section>
          <q-item-label>
            {{ describe(r) }} for <code>{{ r.subject }}</code>
            <router-link v-if="reviewLink(r)" :to="reviewLink(r)!" class="q-ml-sm">
              Review<span class="sr-only">&nbsp;{{ describe(r) }}</span>
            </router-link>
          </q-item-label>
          <q-item-label caption>
            Requested {{ new Date(r.requestedAt).toLocaleString() }} by <code>{{ r.requestedBy }}</code> · expires
            {{ new Date(r.expiresAt).toLocaleDateString() }}
          </q-item-label>
          <q-item-label class="q-mt-xs">“{{ r.reason }}”</q-item-label>
          <q-item-label v-if="ownDecidable(r)" caption class="ustp-self-approved__note row no-wrap items-start q-gutter-xs">
            <q-icon name="warning" size="16px" class="q-mt-xs" aria-hidden="true" /><span>{{ OWN_REQUEST_NOTE }}</span>
          </q-item-label>
          <q-item-label v-else-if="blocker(r)" caption class="text-deep-orange-10">{{ blocker(r) }}</q-item-label>
        </q-item-section>
        <q-item-section side>
          <div class="ustp-actions">
            <q-btn dense color="positive" label="Approve" :disable="!!blocker(r)" @click="decide(r, 'approve')">
              <span class="sr-only">&nbsp;{{ describe(r) }}</span>
            </q-btn>
            <q-btn dense flat color="negative" label="Reject" :disable="!!blocker(r)" @click="decide(r, 'reject')">
              <span class="sr-only">&nbsp;{{ describe(r) }}</span>
            </q-btn>
          </div>
        </q-item-section>
      </q-item>
    </q-list>

    <q-card v-if="selfApproved.length" flat bordered class="q-mt-md" tag="section" aria-labelledby="self-approved-title">
      <q-card-section class="bg-orange-2 text-black">
        <h2 id="self-approved-title" class="text-subtitle1 row items-center q-gutter-xs">
          <q-icon name="warning" color="deep-orange-10" aria-hidden="true" /><span>Approved by the person who requested them</span>
        </h2>
        <div class="text-body2">
          A Site Admin approved these requests themselves, so no independent Auditor checked them. Allowed for Site Admins,
          not recommended; the audit ledger marks each one, and an election's own page and public results show it.
        </div>
      </q-card-section>
      <q-list separator>
        <q-item v-for="r in selfApproved" :key="r.id">
          <q-item-section>
            <q-item-label>
              {{ describe(r) }} for <code>{{ r.subject }}</code>
              <router-link v-if="reviewLink(r)" :to="reviewLink(r)!" class="q-ml-sm">
                Open<span class="sr-only">&nbsp;{{ describe(r) }}</span>
              </router-link>
            </q-item-label>
            <q-item-label caption>
              Requested and approved by <code>{{ r.requestedBy }}</code> · approved
              {{ r.decidedAt ? new Date(r.decidedAt).toLocaleString() : '' }}
            </q-item-label>
            <q-item-label v-if="r.decisionReason" class="q-mt-xs">“{{ r.decisionReason }}”</q-item-label>
          </q-item-section>
        </q-item>
      </q-list>
    </q-card>
  </div>
</template>
