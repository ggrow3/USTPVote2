<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ADMIN_PERSONAS, MAX_TEST_VOTERS, type PersonaSummary } from 'ustp-domain';
import { personaStart } from '../../acting.js';
import { api } from '../../api.js';
import { roleLabel } from '../../approval-text.js';
import { attempt, dialog } from '../../dialogs.js';
import { actAs, hasRole, holdsRole, session } from '../../session.js';
import DemoElectionCard from './DemoElectionCard.vue';

/**
 * Testing mode (design §10.4): create test personas, act as them, and make a demo election. Shown to System and Site
 * Admins when the deployment allows it; only System Admins delete test voters.
 */
const router = useRouter();
const deletesVoters = computed(() => hasRole('system_admin'));
/** A Site Admin may approve their own requests after a warning (design §10.2), so rehearses with no admin persona. */
const approvesOwn = computed(() => holdsRole('site_admin'));
/**
 * Whether acting as a persona needs a second factor of this person (design §4, §10.4): always for a System Admin, and
 * for a Site Admin only while System Admins require it of Site Admins. The api checks the same rule (operatorFor).
 */
const needsSecondFactor = computed(() => !!session.me?.mfa.required);
const personas = ref<PersonaSummary[] | null>(null);
const voters = ref(5);
const hasAdmins = computed(() => personas.value?.some((p) => p.kind !== 'voter') ?? false);
/** Admin personas not made yet, such as one for a role added since the others were created. */
const missingAdmins = computed(() => ADMIN_PERSONAS.filter((a) => !personas.value?.some((p) => p.kind === a.kind)));
const testVoters = computed(() => personas.value?.filter((p) => p.kind === 'voter') ?? []);
const room = computed(() => MAX_TEST_VOTERS - testVoters.value.length);

function describe(p: PersonaSummary): string {
  if (p.roles.length) return p.roles.map(roleLabel).join(', ');
  return p.memberStatus ? `Voter · ${p.memberStatus} member` : 'Voter';
}

async function load() {
  await attempt(async () => {
    personas.value = await api<PersonaSummary[]>('GET', '/v1/testing/personas');
  });
}

async function create(count: number) {
  const done = count ? `Added ${count} test voter${count === 1 ? '' : 's'}` : 'Admin personas ready';
  await attempt(async () => {
    personas.value = await api<PersonaSummary[]>('POST', '/v1/testing/personas', { voters: count });
  }, done);
}

/**
 * Deletes test voters at once, whatever elections hold them (design §10.4). One System Admin's word is enough, so the
 * dialog says plainly what goes and what stays before it happens.
 */
async function removeVoters(chosen: readonly PersonaSummary[]) {
  const one = chosen.length === 1 ? chosen[0]! : null;
  const confirmed = await new Promise<boolean>((resolve) =>
    dialog({
      title: one ? `Delete ${one.label}?` : `Delete all ${chosen.length} test voters?`,
      message:
        `${one ? 'Its account, membership and persona are' : 'Their accounts, memberships and personas are'} deleted as soon as ` +
        'you confirm, with no other admin, and it cannot be undone. Elections keep their rolls, ballots and results as ' +
        'they are, so they still verify, and a roll lists a deleted voter as “(no member record)”. The audit ledger keeps ' +
        (one ? 'its entries about it and records the deletion.' : 'its entries about them and records each deletion.'),
      cancel: { flat: true, noCaps: true, label: 'Cancel' },
      ok: { unelevated: true, noCaps: true, color: 'negative', label: 'Delete' },
    })
      .onOk(() => resolve(true))
      .onCancel(() => resolve(false)),
  );
  if (!confirmed) return;
  const done = one ? `Deleted ${one.label}` : `Deleted ${chosen.length} test voters`;
  await attempt(async () => {
    personas.value = await api<PersonaSummary[]>('POST', '/v1/testing/personas/delete', { voters: chosen.map((v) => v.accountId) });
  }, done);
}

async function actAsPersona(p: PersonaSummary) {
  if (await attempt(() => actAs({ accountId: p.accountId, label: p.label }))) {
    await router.push(personaStart(p.kind));
  }
}

onMounted(load);
</script>

<template>
  <div class="ustp-content">
    <q-card flat bordered>
      <q-card-section>
        <h2 class="text-subtitle1">Test personas</h2>
        <p class="q-mt-sm q-mb-none">
          This deployment lets System and Site Admins rehearse elections and try every admin role. Test personas are accounts
          with no login: one for each admin role but System Admin, and as many voters as you need. Act as one and the
          app shows and does exactly what that person could, so every two-person step is still done by two different
          accounts. Actions are recorded under the persona; the server log records that you were acting. The Test Site
          Admin changes the roles of test personas only, never a real account's. Open another browser tab to be a
          second persona at the same time.<template v-if="needsSecondFactor"> Acting as a persona needs two-step
          verification.</template><template v-if="!deletesVoters">
          Only System Admins delete test voters.</template>
        </p>
      </q-card-section>
      <q-card-section v-if="personas && missingAdmins.length" class="ustp-actions">
        <q-btn
          color="primary"
          no-caps
          :label="hasAdmins ? `Create ${missingAdmins.map((a) => a.label).join(', ')}` : 'Create admin personas'"
          @click="create(0)"
        />
      </q-card-section>
      <q-list v-if="personas?.length" separator>
        <q-item v-for="p in personas" :key="p.accountId">
          <q-item-section>
            <q-item-label>{{ p.label }}</q-item-label>
            <q-item-label caption>{{ describe(p) }}</q-item-label>
          </q-item-section>
          <q-item-section side>
            <div class="row no-wrap">
              <q-btn flat dense no-caps color="primary" label="Act as" :aria-label="`Act as ${p.label}`" @click="actAsPersona(p)" />
              <q-btn
                v-if="p.kind === 'voter' && deletesVoters"
                flat
                dense
                no-caps
                color="negative"
                label="Delete"
                class="q-ml-sm"
                :aria-label="`Delete ${p.label}`"
                @click="removeVoters([p])"
              />
            </div>
          </q-item-section>
        </q-item>
      </q-list>
      <q-card-section v-if="hasAdmins" class="ustp-row">
        <q-input
          v-model.number="voters"
          type="number"
          outlined
          dense
          hide-bottom-space
          :min="1"
          :max="room"
          label="Test voters to add"
          :hint="`Up to ${room} more`"
        />
        <q-btn color="primary" no-caps label="Add voters" :disable="!(voters >= 1 && voters <= room)" @click="create(voters)" />
        <q-btn
          v-if="testVoters.length > 1 && deletesVoters"
          flat
          no-caps
          color="negative"
          :label="`Delete all ${testVoters.length} test voters`"
          @click="removeVoters(testVoters)"
        />
      </q-card-section>
    </q-card>

    <DemoElectionCard :personas="personas" @created="load" />

    <q-card flat bordered>
      <q-card-section>
        <h2 class="text-subtitle1">Rehearse an election</h2>
        <ol class="q-mt-sm q-mb-none q-pl-md">
          <li>
            Test voters join on the bylaws in force, or on none while there are none. To give them bylaws, act as the
            Test Membership Admin and fill in the bylaws under Admin → Registration form first.
          </li>
          <li>Stop acting, come back here and add test voters.</li>
          <li>
            Act as the Test Election Admin: create an election under Admin → Elections, add its contests, then request the
            voter roll and the schedule.
          </li>
          <li>Act as the Test Auditor and approve both under Admin → Approvals.</li>
          <li>Once voting opens, act as each test voter and vote under Ballot.</li>
          <li>
            After voting closes and the results are in, the Test Election Admin requests certification and the Test
            Auditor approves it.
          </li>
          <li>To clear it away, the Test Election Admin deletes it from its page in the election editor.</li>
          <li>
            {{ deletesVoters ? 'Delete' : 'A System Admin deletes' }} test voters you no longer need, above. Elections keep
            them on their rolls, with their ballots and results.
          </li>
        </ol>
        <p class="q-mt-sm q-mb-none">Create demo election, above, does steps 2 to 4 for you with an election made up at random.</p>
        <p v-if="approvesOwn" class="q-mt-sm q-mb-none">
          As a Site Admin you can also run steps 3, 4 and 6 as yourself: you may approve your own requests, after a warning,
          and the election's record then shows that you did. Act as test voters only to vote.
        </p>
      </q-card-section>
    </q-card>
  </div>
</template>
