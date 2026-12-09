import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_GUIDE_TOURS, DEFAULT_NAVIGATION, GUIDE_PATH, SECTION_ROLES, shownTo, type Role } from 'ustp-domain';
import { describe, expect, it } from 'vitest';
import {
  atPlace,
  canRehearse,
  electionOfPath,
  endTour,
  goToStep,
  guide,
  noteElection,
  parseProgress,
  routePattern,
  SITE_ADMIN_TOURS,
  startTour,
  stepAddress,
  stepDone,
  stepPlace,
  TOUR_IDS,
  toursFor,
  type TourStep,
} from './tour.js';
import { MENU_GROUPS } from '../components/admin/admin-menu.js';
import { TOURS } from './tours.js';

const SRC = join(import.meta.dirname, '..');
const steps = TOUR_IDS.flatMap((id) => TOURS[id].steps.map((step) => ({ tour: TOURS[id], step })));

/** A route with its parameters unnamed, so `/ballot/:election` and `/ballot/:id` compare equal. */
const unnamed = (page: string) => page.replace(/:\w+/g, ':');

describe('the walkthroughs', () => {
  it('cover a Voter, an Election Admin, an Auditor and a Site Admin (an election, and every section), each step named once in its tour', () => {
    expect(TOUR_IDS.map((id) => TOURS[id].id)).toEqual(['voter', 'election_admin', 'auditor', 'site_admin', 'site_admin_site']);
    for (const id of TOUR_IDS) {
      const ids = TOURS[id].steps.map((s) => s.id);
      expect(ids.length, id).toBeGreaterThan(5);
      expect(new Set(ids).size, id).toBe(ids.length);
      for (const s of TOURS[id].steps) expect(s.todo.length, `${id} ${s.id}`).toBeGreaterThan(0);
    }
  });

  // Every page in router.ts, as a full route: its children are written without the leading slash.
  const router = readFileSync(join(SRC, 'router.ts'), 'utf8');
  const routes = [...router.slice(router.indexOf('routes: ['), router.indexOf('router.beforeEach')).matchAll(/path: '([^']*)'(?!, redirect)/g)]
    .map((m) => m[1]!)
    .filter((path) => path !== '/' && !path.startsWith('/:pathMatch'))
    .map((path) => unnamed(`/${path}`));

  it('are on pages the router has, the Guide among them', () => {
    expect(routes).toContain('/guide');
    for (const { tour, step } of steps) {
      expect(routes, `${tour.id} ${step.id}`).toContain(unnamed(step.page));
      if (step.pick) expect(routes, `${tour.id} ${step.id} pick`).toContain(unnamed(step.pick.page));
    }
  });

  it('say where to pick the election for every step on an election’s page', () => {
    for (const { tour, step } of steps) {
      if (!step.page.includes(':election')) continue;
      expect(step.pick, `${tour.id} ${step.id}`).toBeDefined();
      expect(step.pick!.page).not.toContain(':');
    }
  });

  it('use only admin sections their role is shown by default', () => {
    for (const { tour, step } of steps) {
      for (const tab of [step.tab, step.pick?.tab]) {
        if (!tab) continue;
        expect(tour.role, `${tour.id} ${step.id}`).not.toBeNull();
        // A Site Admin is shown every section another role but System Admin is (design §10.1), as the console shows them.
        const shown = shownTo(DEFAULT_NAVIGATION, { membership: 'no_membership', roles: [tour.role!] }).sections;
        expect(shown, `${tour.id} ${step.id}`).toContain(tab);
        if (tour.role !== 'site_admin') expect(SECTION_ROLES[tab], `${tour.id} ${step.id}`).toContain(tour.role);
      }
    }
  });

  const WAITING = ['roll', 'approvals', 'schedule', 'open', 'certify'];

  // An Election Admin never decides their own requests (design §10.2), so rehearsing alone needs the Test Auditor here.
  it('say when an Election Admin acts as the Test Auditor at every step that waits on an approval, and how to switch back', () => {
    for (const stepId of WAITING) {
      const rehearse = TOURS.election_admin.steps.find((s) => s.id === stepId)?.rehearse?.join(' ') ?? '';
      expect(rehearse, stepId).toContain('Test Auditor');
      expect(rehearse, stepId).toMatch(/“Act as”|“Switch persona”/);
      expect(rehearse, stepId).toContain('“Approve”');
      expect(rehearse, stepId).toMatch(/“Stop acting”|switch back/i);
      // A persona has no login, so an approval's fresh sign-in is the person's own (APPROVAL_MAX_AUTH_AGE_SECONDS).
      expect(rehearse, stepId).toMatch(/“Confirm it is you”|confirm it is you with your own sign-in/);
    }
  });

  // A Site Admin approves their own requests after a warning (design §10.2): no Test Auditor, and never hidden.
  it('tell a Site Admin to approve their own requests after the warning, with no Test Auditor, and what the record shows', () => {
    const textOf = (s: TourStep) => [s.about, ...s.todo, ...(s.notes ?? [])].join(' ');
    for (const stepId of WAITING) {
      const s = TOURS.site_admin.steps.find((x) => x.id === stepId)!;
      expect((s.rehearse ?? []).join(' '), stepId).not.toContain('Test Auditor');
      expect(textOf(s), stepId).toMatch(/approve it yourself|approve your own/i);
      // Someone else approving is still the better way, and the walkthrough says so.
      expect(textOf(s), stepId).toMatch(/an Auditor or another Site Admin|someone else/);
    }
    for (const stepId of ['approvals', 'schedule', 'open', 'certify']) {
      const text = textOf(TOURS.site_admin.steps.find((x) => x.id === stepId)!);
      expect(text, stepId).toContain('“Approve your own request?”');
      expect(text, stepId).toContain('“Approve anyway”');
    }
    const all = TOURS.site_admin.steps.map(textOf).join(' ');
    expect(all).toContain('not recommended');
    expect(all).toContain('“self-approved”');
    expect(all).toContain('“Where this election is”');
    // Test voters still need a persona: the switch stays where it is needed, to vote.
    const open = TOURS.site_admin.steps.find((s) => s.id === 'open')!.rehearse!.join(' ');
    expect(open).toContain('Test Voter');
    expect(open).toContain('“Act as”');
    expect(open).toContain('“Stop acting”');
    // The testing tools are where a Site Admin's walkthrough sends them for test voters, so Site Admins are shown them.
    expect(DEFAULT_NAVIGATION.sections.site_admin.testing).toBe(true);
  });

  /** The web app's own source, but the Guide and the tests, with its spacing and `&amp;` as a page shows them. */
  const appText = (function read(dir: string): string {
    return readdirSync(dir, { withFileTypes: true })
      .map((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'guide' ? '' : read(path);
        return /\.(vue|ts)$/.test(entry.name) && !entry.name.endsWith('.test.ts') ? readFileSync(path, 'utf8') : '';
      })
      .join('\n');
  })(SRC)
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');

  it('quote labels the pages still show', () => {
    const texts = steps.flatMap(({ step }) => [
      step.title,
      step.about,
      ...step.todo,
      ...(step.notes ?? []),
      ...(step.rehearse ?? []),
      step.pick?.how ?? '',
    ]);
    const quoted = [...new Set(texts.flatMap((text) => [...text.matchAll(/“([^”]+)”/g)].map((m) => m[1]!)))];
    expect(quoted.length).toBeGreaterThan(40);
    expect(quoted.filter((label) => !appText.includes(label))).toEqual([]);
  });
});

const step = (page: string, extra: Partial<TourStep> = {}): TourStep => ({ id: 's', title: 'A step', page, about: '', todo: ['x'], ...extra });

describe('the Site Admin’s walkthrough of every section', () => {
  const tabs = TOURS.site_admin_site.steps.flatMap((s) => (s.tab ? [s.tab] : []));

  it('has a step for every admin section a Site Admin is shown by default, each once, in the side menu’s order', () => {
    const shown = shownTo(DEFAULT_NAVIGATION, { membership: 'no_membership', roles: ['site_admin'] }).sections;
    const inMenuOrder = MENU_GROUPS.flatMap((g) => g.sections).filter((s) => shown.includes(s));
    expect(tabs).toEqual(inMenuOrder);
  });

  it('says what stays with System Admins', () => {
    // Sign-in methods and API keys are System Admins' alone (design §10.1).
    for (const section of ['signin', 'claude'] as const) expect(tabs).not.toContain(section);
    const text = TOURS.site_admin_site.steps.flatMap((s) => [s.about, ...s.todo, ...(s.notes ?? [])]).join(' ');
    expect(text).toContain('Sign-in methods and API keys');
    expect(text).toContain('Only System Admins delete accounts.');
    expect(text).toContain('Only System Admins delete test voters.');
  });
});

describe('the welcome email to a member who will be an admin', () => {
  it('links walkthroughs the Guide has, the Site Admin’s two, at the Guide’s address', () => {
    expect(GUIDE_PATH).toBe('/guide');
    expect(ADMIN_GUIDE_TOURS.map((t) => t.tour).sort()).toEqual([...SITE_ADMIN_TOURS].sort());
    for (const { tour } of ADMIN_GUIDE_TOURS) expect(TOUR_IDS).toContain(tour);
  });
});

describe('stepAddress', () => {
  const cast = step('/ballot/:election', { pick: { page: '/ballot', title: 'Your ballots', how: 'Pick it.' } });

  it('opens the election the walkthrough follows, or the list to pick it from', () => {
    expect(stepAddress(cast, 'e 1')).toEqual({ path: '/ballot/e%201' });
    expect(stepAddress(cast, null)).toEqual({ path: '/ballot' });
    expect(stepPlace(cast, null)).toBe(cast.pick);
    expect(stepPlace(cast, 'e1')).toBe(cast);
  });

  it('opens an admin tab by the query the console reads', () => {
    expect(stepAddress(step('/admin', { tab: 'approvals' }), null)).toEqual({ path: '/admin', query: { tab: 'approvals' } });
    const editor = step('/admin/elections/:election', { pick: { page: '/admin', tab: 'elections', title: 'Admin › Elections', how: '' } });
    expect(stepAddress(editor, null)).toEqual({ path: '/admin', query: { tab: 'elections' } });
    expect(stepAddress(editor, 'e1')).toEqual({ path: '/admin/elections/e1' });
  });
});

describe('stepDone', () => {
  it('is signing in, for someone signed in', () => {
    expect(stepDone(TOURS.voter.steps[0]!, true)).toBe(true);
    expect(stepDone(TOURS.voter.steps[0]!, false)).toBe(false);
    expect(stepDone(TOURS.voter.steps[1]!, true)).toBe(false);
  });
});

describe('canRehearse', () => {
  const me = (roles: Role[], enabled = true, operator: string | null = null) => ({ roles, testing: { enabled, operator } });

  it('is a System or Site Admin on a test deployment, or someone acting as a test persona there', () => {
    expect(canRehearse(me(['site_admin']))).toBe(true);
    expect(canRehearse(me(['system_admin']))).toBe(true);
    // Acting as the Test Auditor, the roles are the persona's; only System and Site Admins act.
    expect(canRehearse(me(['auditor'], true, 'operator-1'))).toBe(true);
  });

  it('is nobody where testing is off, nor an Election Admin or Auditor as themselves', () => {
    expect(canRehearse(me(['site_admin'], false))).toBe(false);
    expect(canRehearse(me(['election_admin']))).toBe(false);
    expect(canRehearse(me(['auditor']))).toBe(false);
    expect(canRehearse(null)).toBe(false);
  });
});

describe('toursFor', () => {
  it('shows the Site Admin walkthroughs to Site Admins only', () => {
    expect(toursFor(['site_admin'])).toEqual(['voter', 'election_admin', 'auditor', 'site_admin', 'site_admin_site']);
    expect(toursFor(['site_admin', 'auditor'])).toContain('site_admin');
    expect(toursFor(['site_admin', 'auditor'])).toContain('site_admin_site');
    for (const roles of [[], ['system_admin'], ['election_admin'], ['auditor'], ['membership_admin', 'election_admin']] as Role[][]) {
      expect(toursFor(roles), roles.join(',') || 'no role').toEqual(['voter', 'election_admin', 'auditor']);
    }
  });
});

describe('atPlace', () => {
  it('matches the page, any election, and the tab when the step has one', () => {
    expect(atPlace(step('/ballot/:election'), '/ballot/abc', null)).toBe(true);
    expect(atPlace(step('/ballot/:election'), '/ballot', null)).toBe(false);
    expect(atPlace(step('/ballot'), '/ballot/', null)).toBe(true);
    expect(atPlace(step('/admin', { tab: 'audit' }), '/admin', 'audit')).toBe(true);
    expect(atPlace(step('/admin', { tab: 'audit' }), '/admin', 'approvals')).toBe(false);
    expect(atPlace(step('/admin', { tab: 'audit' }), '/admin', null)).toBe(false);
    expect(atPlace(step('/admin/elections/:election'), '/admin/elections/e1/preview', null)).toBe(false);
  });

  it('reads optional parameters as the router does', () => {
    expect(routePattern('/bylaws/:version?').test('/bylaws')).toBe(true);
    expect(routePattern('/bylaws/:version?').test('/bylaws/3')).toBe(true);
    expect(routePattern('/').test('/')).toBe(true);
  });
});

describe('electionOfPath', () => {
  it('finds the election of its ballot, results, editor and preview', () => {
    expect(electionOfPath('/ballot/e1')).toBe('e1');
    expect(electionOfPath('/results/e%201')).toBe('e 1');
    expect(electionOfPath('/admin/elections/e1')).toBe('e1');
    expect(electionOfPath('/admin/elections/e1/preview/')).toBe('e1');
  });

  it('finds none elsewhere, or in a path the router could not have made', () => {
    expect(electionOfPath('/ballot')).toBeNull();
    expect(electionOfPath('/admin')).toBeNull();
    expect(electionOfPath('/results/%E0')).toBeNull();
  });
});

describe('the walkthrough under way', () => {
  it('is read back only as a known tour, at a step it has', () => {
    expect(parseProgress({ tour: 'auditor', step: 2, election: 'e1', folded: true })).toEqual({
      tour: 'auditor',
      step: 2,
      election: 'e1',
      folded: true,
    });
    expect(parseProgress({ tour: 'system_admin', step: 0 })).toBeNull();
    expect(parseProgress(null)).toBeNull();
    expect(parseProgress({ tour: 'voter', step: 99, election: 5 })).toEqual({ tour: 'voter', step: 0, election: null, folded: false });
  });

  it('starts, moves, remembers the election opened and ends', () => {
    startTour('election_admin', 3);
    expect(guide.progress).toEqual({ tour: 'election_admin', step: 3, election: null, folded: false });
    noteElection('/admin');
    expect(guide.progress?.election).toBeNull();
    noteElection('/admin/elections/e1');
    expect(guide.progress?.election).toBe('e1');
    goToStep(4);
    goToStep(TOURS.election_admin.steps.length);
    expect(guide.progress?.step).toBe(4);
    // Another walkthrough in the same tab keeps following the same election.
    startTour('auditor');
    expect(guide.progress).toEqual({ tour: 'auditor', step: 0, election: 'e1', folded: false });
    endTour();
    expect(guide.progress).toBeNull();
  });
});
