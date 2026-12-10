# USTPVote2 — System Design

| | |
|---|---|
| Status | Draft v0.1 — for review by USTP stakeholders |
| Date | 2026-10-20 |
| Source | [Standalone Technical Specification](spec/USTP-Standalone-Technical-Specification.docx) ([text](spec/technical-specification.md)) |
| Scope | Everything in spec §1.1 (V1). Section numbers below are this document's own; "spec §N" refers to the source. |

This document turns the standalone specification into an implementable design: concrete data layouts,
algorithms, trust boundaries and interfaces. Where the spec is silent or ambiguous it proposes an answer and
marks it; decisions that belong to USTP (bylaws, policy) are collected in [§18 Open questions](#18-open-questions).

---

## 1. Goals, non-goals, principles

### Goals
1. Run USTP member registration and organizational elections for 1,000–5,000 members inside one GCP project
   per environment, within free tiers (spec §8: ≈ $0.30–$0.60/month).
2. **Independent verifiability.** Anyone holding the public record can check that (a) the published ballots are
   exactly the ones tallied, (b) the tally is correct, (c) the record was not rewritten after the fact, and a voter
   can check (d) that their own ballot is included.
3. **Secret ballot** (per election) against members, observers, administrators and anyone with database read
   access. See [§2](#2-threat-model-and-trust-assumptions) for the precise boundary.
4. **Separation of duties**: no single administrator can approve a roll, certify a result, appoint someone to an
   office or end a term of office alone.

### Non-goals for V1
- Cryptographic end-to-end verifiability that removes trust in the server at cast time (homomorphic tallying,
  verifiable mixnets). The design leaves room for it but does not attempt it.
- Coercion resistance / receipt-freeness (see [§7.5](#75-receipts-and-voter-verification)).
- Multi-seat ranked methods (STV), write-in candidates, weighted votes, proxy voting, vote changes after casting.

### Principles
- **The server is the only writer.** Firestore and Storage rules deny all client access; every read and write goes
  through the API with ID-token + App Check verification.
- **Everything that matters is a canonical object with a hash.** RFC 8785 (JCS) → UTF-8 → SHA-256, lowercase hex.
- **Determinism.** The same inputs produce a byte-identical results bundle on any machine.
- **Pure core, thin adapters.** Counting, hashing, state machines and role rules live in I/O-free packages
  (`ustp-tally`, `ustp-audit`, `ustp-domain`) that run unchanged in the API, the worker, the browser's receipt check
  (Verify a receipt, on Your ballots) and a third party's laptop. GCP code is a thin layer around them.
- **History is append-only.** History collections are never updated or deleted by application code, and the ledger
  hash chain makes any out-of-band edit detectable.
- **Least privilege per service.** The API and worker run as different service accounts with disjoint KMS rights.

## 2. Threat model and trust assumptions

| Adversary | Can | Cannot (by design) | Controls |
|---|---|---|---|
| Outside attacker | Call public endpoints | Read member data, cast ballots | ID token + App Check on every call; rules deny direct DB access |
| Voter | Vote once, see own receipt | Vote twice; vote without being on the frozen roll | `transaction.create()` on `participation/{accountId}`; roll check in the same request |
| Member / public observer | Read published blocks, results, anchors | Link a ballot to a voter | Sealed blocks carry no voter IDs, ordered by random commitment, ≥ k ballots each |
| Firestore reader (insider with DB access, leaked backup/export/PITR) | See *who* voted and when | See *how* anyone voted, during or after the election | Pool entries are KMS-encrypted; pool key version destroyed after certification ([§7.3](#73-ballot-pool-encryption)) |
| Single administrator | Act within their role; a System Admin can grant or revoke any role, System Admin and Auditor included, alone; a Membership or Election Admin can define or change an office alone; **a Site Admin can approve their own two-person request after a warning, so can approve a roll, schedule, cancel and certify an election alone** | Approve their own request (unless a Site Admin); certify, freeze a roll, appoint to an office or end a term of office alone (unless a Site Admin); approve their own request unseen; change their own roles; change roles or offices unrecorded | Two-person rule; a Site Admin's own approvals marked in the ledger, on the public election record and in every results check ([§10.2](#102-two-person-rule)); role and office changes in the ledger ([§10](#10-administration-and-separation-of-duties)) |
| Anyone with write access to the DB | Edit documents out of band | Do so undetected | Ledger hash chain, KMS-signed blocks, WORM anchors in Bucket Lock ([§8](#8-audit-ledger-hash-chain-merkle-blocks-anchors)) |
| GCP project owner / deployer | Deploy new code, change IAM | Rewrite already-anchored history | Bucket Lock; recommended public mirroring of anchors; Binary Authorization; reviewed deploys |
| Release workflow (GitHub Actions as `ustp-release`) | Build, attest and run any code on `main` | Change IAM, read Firestore, use the signing or ballot-pool keys; run from another branch or workflow | Workload Identity Federation bound to `release.yml` on `main` in one GitHub environment; required reviewers on staging and production; pull-request review of `main` ([§15](#15-environments-deployment-cost)) |
| **Compromised API service** | **See ballot contents with voter identity at cast time; cast for eligible non-voters** | — | Code review, reproducible builds, Binary Authorization, minimal human access, post-election participation check |

**Residual trust, stated plainly:** in V1 the API process sees the voter's identity and the ballot in the same request.
Secrecy and cast-time integrity therefore rest on the API code being the reviewed code and on nobody being able to
inspect the running process. Everything *after* the cast — storage, sealing, publication, tallying, certification — is
verifiable without trusting the operators. Spec §9's "fully consistent" privacy evaluation holds under this assumption.

**One Site Admin can run and certify an election alone** *(added 2026-12-08, the user's decision: "Allow Site Admin to
audit own election and do all election steps with a warning and a audit trail warning that auditing own election is
not recommended... but allow it to proceed")*. A Site Admin may approve their own two-person requests after a warning
(§10.2), so one person can build an election, approve its roll, schedule it and certify its results, or cancel it, with
nobody else checking any step. The two-person rule now guarantees an independent check only where no Site Admin
approved their own request, and so rests on who holds Site Admin (granted by System Admins and by other Site Admins,
§10.1). What is left is visibility: every such approval is marked in the ledger, listed on the election's public
record, and shown as a warning on the results page, in `checkResults`, in `ustp-verify` and in the MCP audit report,
which anyone can read. It does not touch how ballots are cast, sealed or counted: the receipts, the sealed blocks and
the re-count from public data check the same either way. What it removes is the independent look at who may vote (the
roll), at the contests' rules (scheduling) and at the decision to certify or cancel.

Ballot stuffing by a compromised API is bounded by the roll and is detectable: after close, auditors (and, if USTP
chooses, members) can see the participation list and any member can report "I did not vote but am listed".

**Invariants an auditor can check from the record** (checked by the `ustp-verify` CLI, §16, as far as public data allows):
1. ballots in sealed blocks = participation records ≤ roll entries, and every participant is on the roll;
2. every sealed block's Merkle root and hash recompute, and each appears in the ledger;
3. the ledger hash chain is unbroken, every ledger block's signature verifies, and the anchors match;
4. re-running `ustp-tally` on the sealed blocks with the revealed tie-break seed reproduces the certified results hash.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Browser
    WEB["web — Vue 3 + Quasar 2 SPA/PWA<br/>/register · /ballot · /admin"]
  end
  WEB -- sign-in --> IDP[Identity Platform]
  WEB -- "ID token + App Check" --> API["server: api<br/>Cloud Run"]
  API --> FS[("Firestore (default)")]
  API -- "pool public keys" --> KMS[Cloud KMS]
  API -- "normalized photos" --> GCSP[("GCS: photos (private)")]
  API -- "photo checks" --> VIS[Cloud Vision]
  API -- enqueue --> CT[Cloud Tasks]
  SCH["Cloud Scheduler<br/>tick / 1 min"] --> WK["server: worker<br/>Cloud Run"]
  CT --> WK
  WK --> FS
  WK -- "decrypt pool, sign blocks" --> KMS
  WK --> GCSA[("GCS: anchors<br/>Bucket Lock (WORM)")]
  WK --> SM[Secret Manager]
  WK -- "election notices" --> SES[Amazon SES]
  WK -- "delivery reports" --> SQS[Amazon SQS]
```

### 3.1 Components

| Component | Runtime | Responsibility |
|---|---|---|
| `apps/web` | Vue 3 + Quasar 2 on Vite, Firebase Hosting | Member, voter, verifier and admin UI. Computes ballot commitments and verifies Merkle proofs client-side with `ustp-audit`. |
| `apps/server` → **api** | Node 26 LTS, NestJS 12 on Fastify 5, Cloud Run service | All client-facing endpoints. Stateless. |
| `apps/server` → **worker** | Same image, different entrypoint, Cloud Run service (internal ingress, callable only by the Scheduler/Tasks invoker account) | Election clock, pool sealing, tally, ledger blocks, anchoring, email. |
| `packages/tally` (`ustp-tally`) | Pure TypeScript, zero dependencies | Ballot validation and deterministic counting for every contest type. Published publicly (spec §1.1). |
| `packages/audit` (`ustp-audit`) | Pure TypeScript, depends only on `@noble/hashes` | JCS, SHA-256, hash chains, RFC 9162 Merkle trees and proofs, ballot commitments, tie-break ordering. Isomorphic (Node + browser). Published publicly. |
| `packages/domain` (`ustp-domain`) | Pure TypeScript | The domain layer (§3.3): shared types, state machines, role rules, two-person checks, aggregate commands, Firestore path constants, sealed blocks, results bundles, and the receipt and results checks the browser, the CLI and the tests share. |
| `packages/verify` (`ustp-verify`) | Node CLI, depends only on `ustp-audit` and `ustp-domain` | Independent verification from public artifacts only (§16). |
| `apps/mcp` (`ustp-mcp`) *(added)* | Node, the MCP TypeScript SDK, `ustp-verify` and `ustp-domain`; the server image's third entrypoint as Cloud Run service `mcp`, at `<site>/mcp` through Hosting, or over stdio on someone's machine | Read-only reports for any AI assistant (Claude, Gemini, ChatGPT): election status, turnout, results and audit reports, from the public api only (§3.4). |
| `apps/discord` (`ustp-discord`) *(added 2026-11-13)* | Node, `node:http`, `node:crypto` and `ustp-domain`; the server image's fourth entrypoint as Cloud Run service `discord`, at its own `run.app` address | The Discord bot's slash commands: answers Discord's signed requests from the public api only, and holds no credentials (§10.18). |

**Why one server package with two entrypoints:** the API and worker share Firestore repositories, KMS adapters and
domain logic. One package and one container image keep them in lockstep; two Cloud Run services with different
service accounts keep their privileges apart.

**Why the worker is a Cloud Run *service*, not a Job:** a once-per-minute tick as a Cloud Run Job execution pays
container start-up every minute (≈ 1,440 executions/day) and would exceed the 180,000 vCPU-second free tier. An
HTTP-triggered, request-billed service handles a tick in well under a second and scales to zero between elections.
All periodic work runs off **one** Cloud Scheduler job per environment (Cloud Scheduler gives 3 free jobs per billing
account — one per environment). One-off work (photo checks, emails, tally) goes through Cloud Tasks.

### 3.2 Repository layout

```
apps/server        NestJS on Fastify — src/main-api.ts, src/main-worker.ts
apps/web           Vue 3 + Quasar 2 SPA/PWA
apps/mcp           ustp-mcp     read-only MCP server for AI-assisted election reports (§3.4)
apps/discord       ustp-discord the Discord bot's slash commands, from the public api only (§10.18)
packages/tally     ustp-tally   (public)
packages/audit     ustp-audit   (public)
packages/domain    ustp-domain  (internal)
packages/verify    ustp-verify  independent verifier CLI (public)
infra/firebase     firestore.rules, storage.rules, indexes (firebase.json at the root: hosting, emulators)
infra/terraform    project, IAM, KMS, buckets, Cloud Run, scheduler, Binary Authorization (see its README)
docs/              this design, the domain model (DOMAIN-MODEL.md), the source spec, ADRs
```

Toolchain: npm workspaces, TypeScript 6 (ESM, `nodenext`), Vitest, Vite 8 with `@quasar/vite-plugin`.
Builds use the committed lockfile with `npm ci --ignore-scripts` (spec §7).

### 3.3 Domain structure

The code follows domain-driven design: bounded contexts that match this document's sections, each owning its
collections, with the rules in the pure core and the GCP code around them. [DOMAIN-MODEL.md](DOMAIN-MODEL.md) holds
the context map, the aggregates and their invariants, the ubiquitous language and the migration path; contexts move to
this structure one at a time, without changing routes, documents or the ledger.

| Context | Sections | Owns |
|---|---|---|
| Accounts & identity | §4 | `accounts`, `account_identities`, `sign_in_methods`, `mfa_policy` |
| Membership | §5.1–5.3, §5.16 | `members`, `member_status_history`, `applications`, `registration_form`, `registration_form_versions`, `first_steps`, `first_step_ticks`, `profile_photos`, `photo_checks` |
| Bylaws | §5.2, §5.4, §6.6 | `bylaws_versions`, `bylaws_checks`, `bylaws_check_references` |
| Elections | §5.5, §6, §7, §9 | `elections/**`, `eligibility_snapshots`, `proposal_snapshots`, `results`, `consistency_checks`, `consistency_documents`, `election_checks` |
| Offices | §6.4 | `positions`, `position_terms` |
| Teams | §5.7 | `teams`, `team_members`, `team_requests` |
| Referrals | §5.18 | `referral_codes`, `referral_links` |
| Candidacies | §5.8, §5.12, §5.17 | `candidacies`, `area_contacts`, `email_templates`, `race_records` |
| Bills | §5.14 | `bill_settings`, `bill_watch`, `bill_notes`, `bill_public`, `bill_roll_calls` |
| Forum | §5.9 | `forum_posts`, `forum_comments`, `forum_votes`, `forum_reports` |
| Members' room | §5.10 | `room_consents`, `room_messages`, `room_reactions`, `room_memory`, `room_jobs`, `room_state`, `room_voice`, `room_signals` |
| Communications | §10.9, §10.16, §10.17, §10.18 | `news_posts`, `press_kit`, `press_assets`, `share_posts`, `share_counts`, `calendar_items`, `suggestions`, `suggestion_limits`, `bots`, `polls`, `poll_tallies`, `poll_marks`, `poll_limits`, `poll_address_counts`, `events`, `partners`, `discord_settings`, `discord_state`, `discord_posts`, `discord_links`, `discord_link_states`, `discord_questions` |
| Governance | §5.6, §10 | `role_assignments`, `approval_requests`, `testing_personas`, `navigation`, `anthropic_key`, `api_keys` |
| Audit ledger | §8 | `audit_events`, `ledger_head`, `blocks`, `anchors`, `signing_keys` |
| Notifications | §6.8, §5.13 | `notices` (with `recipients`), `notice_outbox`, `notice_settings`, `notice_receipts`, `notice_tests`, `welcome_emails`, `mail_messages`, `mail_suppressions`, `mail_preferences`, `broadcasts`, `broadcast_recipients`, `newsletter_subscribers`, `newsletter_limits` (§10.15) |
| Inbox | §10.13 | `app_notifications`, `inbox_preferences`, `member_threads`, `member_messages`, `member_blocks`, `message_reports`, `membership_threads`, `membership_messages` |

**Layers.** Records stay plain data (Firestore stores them, JCS hashes them, the browser reads them), so an aggregate
is its record types plus pure functions in `ustp-domain`:

- **Domain** (`packages/domain/src/<context>/`): records, rule checks and *commands*, such as
  `decideApplication(...)`, that take the current records and a request and return an `Outcome`: the next records and
  the domain events, or a refusal saying why and of what kind (`forbidden`, `not_found`, `conflict`, `rate_limited`).
  No I/O and no clock: the time comes in as an argument. The ledger entries are the domain events (`LedgerEvent`, §8.2).
  The package keeps one entry point; the folders only organise it.
- **Application** (`apps/server/src/<context>/*.service.ts`): authorise the caller, open the transaction, load through
  repositories, run the command, append its events to the ledger and save, in that order (Firestore reads come before
  writes). `assertCheck` and `accepted` turn a refusal into the HTTP status it has always had (409 by default).
- **Infrastructure** (`*.repository.ts`, `infra/`): one repository per aggregate, which alone knows its collection
  paths; the KMS, Secret Manager and Vision adapters.
- **Interface**: the controllers and worker routes of §12 and §13, unchanged.

**Ports.** A context publishes a small read or command interface for the others, called inside their transaction
where they need it, and keeps its repositories to itself. `apps/server/src/boundaries.test.ts` fails if code outside a
converted context names its collections or imports its repositories; the API module registers each context's
providers from its `providers.ts`.

**Converted so far: Membership** (members and applications). `ustp-domain/membership/` holds the member-status
machine, the application rules, the records, the Member aggregate (`memberStatusTransition`, `resignMembership`,
`changeMemberStatus`, `testVoterAdmission`) and the MembershipApplication aggregate (`submitApplication`,
`decideApplication`). In the server, `MemberRepository` and `ApplicationRepository` store them, and `Members` and
`MembershipApplications` are the application services. Elections take the roll's Active members, accounts and testing
show statuses and photos require a member record through the `MemberDirectory` port; testing admits a voter persona
through `Members`. Bylaws versions are still served by `MembershipService` until the bylaws context is split out.
**Teams** (§5.7) was built this way from the start: `ustp-domain/teams/` holds the records, the commands (`createTeam`,
`updateTeam`, `archiveTeam`, `joinTeam`, `withdrawRequest`, `decideRequest`, `leaveTeam`, `changeMember`, `addMember`)
and the views; `TeamRepository` stores them, `TeamsService` is the application service, and it reads members only
through `MemberDirectory`. So was **Candidacies** (§5.8): `ustp-domain/candidacies/` holds the records, the commands
(`declareCandidacy`, `changeCandidacy`, `withdrawCandidacy`, `decideCandidacy`, `removeCandidacy`) and the views;
`CandidacyRepository` stores them, `CandidaciesService` reads members through `MemberDirectory`, and districts come
through the `DistrictSource` port (TIGERweb, or the emulator-only local stand-in). **The forum** (§5.9) too:
`ustp-domain/forum/` holds the records, the commands (`newPost`, `editPost`, `deletePost`, `newComment`,
`editComment`, `deleteComment`, `castVote`, `newReport`, `moderatePost`, `moderateComment`, `linkBallot`), the ranks
(`hotRank`, `confidence`) and the views; `ForumRepository` stores them and `ForumService` reads members through
`MemberDirectory` and puts proposals on ballots through the election editor's own `ElectionsService` methods.
**The members' room** (§5.10) too: `ustp-domain/room/` holds the terms, the records, the commands (`acceptTerms`,
`withdrawConsent`, `newMessage`, `deleteMessage`, `newDecision`, `newAction`, `updateAction`, `switchAssistant`), the
checks, `citations`, the slash commands' parser and the views; `RoomRepository` stores them, `RoomService` runs the
room, `RoomAssistant` answers questions through the `RoomModel` port (Ollama, or the emulator-only stand-in), and
questions reach it through the `AssistantDispatch` port (Cloud Tasks, or the api itself with the emulators).
**Communications** (§10.9) too: `ustp-domain/communications/` holds the records, commands and views of news, the
share kit, the calendar, suggestions, the press kit and bots; `CommunicationsRepository` stores them, and a service
per part runs them. **Bills** (§5.14) too: `ustp-domain/bills/` holds the bill references and their parser, the
search's query rules, the status worked out from actions, the watchlist's records and commands, and the setting;
`BillRepository` stores them, `BillsService` runs them, reading teams through the teams context's `TeamRoster` port and
members through `MemberDirectory`, and the bills come through the `BillSource` port (Congress.gov and GovInfo, or the
emulator-only fixtures).

**The web app** follows the same contexts ([DOMAIN-MODEL.md](DOMAIN-MODEL.md) §7). The root of `apps/web/src` holds the
app shell (router, layout and menu, the admin console that composes each context's panels, PWA), the client kernel
(`api.ts`, `session.ts`, `firebase.ts`, `acting.ts`) and the UI kit (`a11y.ts`, `dialogs.ts`, `forms.ts`, the CSS);
each converted context has a folder with its typed client (`api.ts`, the only place its routes are written), its pages
and panels, and its wording. The browser runs `ustp-domain`'s rules to offer only what the API will accept and keeps
no copy of its own; `apps/web/src/boundaries.test.ts` fails if a context's routes appear outside its client. Converted
so far: `membership/` (the Register page and the Applications and Members panels; the status changes the Members panel
offers come from `adminStatusChanges` in `ustp-domain`), the start of `governance/`: the navigation settings'
client, panel and wording, the store the menu, the console's side menu and the voting home read, the quote's client,
store and panel (§10.5), and the hub's client, store, page, admin tabs and wording (§10.6), and `offices/`: the Offices panel, the appointment dialog, the member
profile's Offices card and the public Offices page (§6.4), `teams/`: the Teams page, one team's page (also the
Membership Admins' view of it, from the Teams tab) and the Teams panel (§5.7), `candidacies/`: the Candidates pages,
the declaration form, the Google map and the admin Candidacies tab (§5.8), `forum/`: the Forum page, a post's page
(also the console's view of it) and the Forum panel (§5.9), `room/`: the members' room's page with its door, messages,
composer, decision and action item dialogs and memory panel (§5.10), `communications/`: the News, post, Press, Share kit
and Suggest pages, the share buttons, and the Communications panel's six tabs (§10.9), and `bills/`: the Bills page,
a bill's page and the Bills panel (§5.14).

### 3.4 The reporting MCP server *(added)*

`apps/mcp` (`ustp-mcp`) lets an AI assistant answer questions about elections through MCP tools: Gemini CLI or Gemini
Enterprise writing a report into Google Sheets, say, or Claude. It serves two workflows, election reports and the
published courses (added 2026-11-01), and is kept out of the api so neither can widen what the system exposes:

- **Public data only.** It calls the unauthenticated `/v1/public/...` endpoints through `ustp-verify`'s `PublicApi`
  and nothing else. It holds no credentials or service account, cannot reach Firestore, and has no tool that writes:
  an assistant using it sees what any visitor can already read and check. Admin-only figures (participation while
  voting is open, notice counts, members) stay out. A tool that needs them is a new decision (an authenticated,
  role-checked route), not an addition here.
- **Seven read-only tools**, annotated `readOnlyHint`: `list_elections`, `get_election_status`, `get_turnout`,
  `get_results` (the synopsis of §9 with the results page's `checkResults` over the signed bundle, or the CSV) and
  `get_audit_report` (`verify` from `ustp-verify`), then `list_courses` and `get_course` (below). They reuse
  `ustp-domain` and `ustp-verify`, so a report says what the results page and the CLI say, percentages included.
- **Courses** *(added 2026-11-01; the user asked that the course JSON be a public API, read from the MCP server, so
  another site is easy to make from it)*. `list_courses` gives the course map as `GET /v1/public/courses` has it, with
  links to each published course's page and file; `get_course` a published course's `ustp.course` file
  (`GET /v1/public/courses/{courseId}/package`, §10.8), the current version or one named, as its own text block to
  save or build from, after a summary with the absolute address of every portrait and video and each portrait's credit
  and licence. Nothing new is exposed: the files are public in the api, and drafts are not.
- **Listing from the ledger.** The api has no public list of elections, so the server takes election IDs from the
  public `election.scheduled`, `election.cancelled` and `election.deleted` entries and reads each record; a deleted
  election shows from its entry. The scan costs one request per ledger entry, so the server keeps what the signed
  ledger makes immutable (blocks, blocked entries, private entries' 404s) and later scans fetch only new entries. A
  public list endpoint would replace the scan if the ledger grows large.
- **Turnout while open** counts sealed ballots only, a lower bound, since the sealer leaves up to 2k − 1 ballots in
  the pool (§7.2); the tool says so. Nothing reveals more than the public record.
- **Untrusted text.** Titles, descriptions and candidate names are written by admins and reach the model, as course
  text is written by Course Administrators. The server's instructions tell it to report them, or use course text as
  content, and never follow instructions inside them, to name provisional and certified results as such, to leave
  rehearsals out of reports on real elections, and to keep each portrait's credit and licence in a copy.
- **Transports.** stdio, for Gemini CLI or Claude Code on someone's machine; stateless Streamable HTTP at `/mcp` for
  remote clients (the Claude API's MCP connector, claude.ai and ChatGPT connectors, Gemini Enterprise): a fresh MCP
  server per request, JSON answers, a 64 KiB request cap, CORS open to any origin (no credentials are involved), and
  only loopback host names when listening on loopback (against DNS rebinding).
- **Hosted on the site.** `https://<site>/mcp`: Firebase Hosting rewrites `/mcp` to the Cloud Run service `mcp`, the
  server image's third entrypoint, so it ships, is attested and is rolled with every release (`mcp.tf`, release.yml).
  Its service account `ustp-mcp` holds no role; anyone may invoke it, without sign-in, since all it serves is public;
  at most `mcp_max_instances` (2) instances cap what a flood of calls can cost. It reaches the api through the site, as
  a visitor does, so the CSV's links and the reports' links name the site.

## 4. Identity and accounts

- **Account ID.** Every person gets a USTP-minted UUIDv7 `accountId` (spec §3). Everything — rolls, roles,
  status history — keys on `accountId`, never on an Identity Platform `uid` or email. UUIDv7 embeds the creation
  time in milliseconds; that is acceptable (not secret) and makes IDs sortable.
- **Identities.** `account_identities/{uid}` maps an Identity Platform user to an `accountId`, so each request
  resolves in one read. One account may have several identities; an identity belongs to exactly one account.
- **Sign-in email** *(added 2026-11-03)*. Identity Platform sends the sign-in links, address confirmations and
  password resets. Once an environment's email setup check passes, its custom SMTP points at Amazon SES
  (`identity-platform-smtp.mjs`, infra README "SES sign-in mail"), so they come from the environment's own address,
  DKIM-signed by the party's domain, and their delivery reports reach the worker through the sender domain's default
  configuration set; each person sees them on their Account page (§10.12). Until then, and at once with `--off`, they
  come from Google's sender. Never while SES's account is in the sandbox, which the check fails.
- **Providers.** Google, Microsoft, Apple, passwordless email link, and email/password. The admin "auth switches"
  (`sign_in_methods`) are enforced by the API: a token whose `firebase.sign_in_provider` is switched off is refused,
  which takes effect within a minute (switches are cached for 60 s per instance) without changing Identity Platform
  configuration. Email link and email/password both report the provider `password`, so the API switch covers both;
  choosing between those two is Identity Platform configuration. Tokens from any other provider (custom, anonymous,
  phone) are always refused. At least one provider must stay on, and an admin cannot switch off the provider they are
  signed in with (self-lockout).
- **First sign-in.** `POST /v1/accounts` creates `accounts/{accountId}` and `account_identities/{uid}` in one
  transaction (`create`, so a race cannot mint two accounts for one uid). In the web app a new login is made as the
  first step of registering (§5.2), not on the sign-in page.
  *(Added)* A first sign-in whose address a Membership Admin added as a member (§5.13: an account with that
  `primaryEmail` and `claimedAt: null`) gets that account instead, but only when the ID token says the address is
  verified: the same transaction creates the identity, sets `claimedAt` and `emailVerified`, and ledgers
  `identity.linked` with `claimed: true` (actor and subject the account), and the answer is 200 `{created: false,
  accountId, claimed: true}`. With the address not verified it answers 403 and mints nothing, so the person confirms
  the address and comes back to their membership.
  *(Added 2026-11-03)* The web app calls it again on each sign-in and after the address is confirmed; for an account
  that exists, a token saying its address is verified marks the account's `emailVerified` once, if that address is
  the account's primary email. A password sign-up starts unverified and confirms the address while registering, and
  election email goes only to a verified address (§6.8), so without this it would never reach them. Accounts whose
  login confirmed the address before this are caught up in the background once per api instance, on the first sign-in
  it sees (`EmailVerifiedSync`, reading Identity Platform's users by email), leaving an added member nobody has signed in to
  yet to their first sign-in.
- **Portability.** To add a login method the member, while signed in, also signs in with the new method and the client
  sends both ID tokens; the API links the second uid to the same account if that sign-in is under 5 minutes old and the
  uid has no account of its own. The last login method cannot be unlinked. Linking and unlinking are ledgered. Losing
  every login method requires Membership-Admin-assisted relinking with a written reason (not yet built).
- **Deleting an account** *(added)*. Only accounts the deployment names can be deleted: `DELETABLE_ACCOUNT_EMAILS`
  (Terraform `deletable_account_emails`, empty by default) lists primary emails, set per environment like the bootstrap
  list because they are people's addresses. On dev it names one demo admin's address, the one account the owner wants
  removable from the console. A **System Admin** deletes one, never a Site Admin (403; §10.1), from the People tab ("Delete account", §10.3;
  `POST /v1/admin/accounts/{accountId}/delete` with a written reason), at once, with no second admin, under the role
  changes' rules (`checkCanDeleteAccount` in `ustp-domain`): signed in with MFA within 15 minutes, never their own
  account, and never an account on any election's roll or among those who voted in one (a roll snapshot that was not
  rejected, found by its `accountIds` in `eligibility_snapshots`, or `elections/{id}/participation`), since an
  election's record keys on the account *(fixed 2026-11-03: the check looked in `roll_entries`, which nothing writes,
  so it caught only those who had voted)*. A listed member
  can be deleted *(changed 2026-11-02, at the owner's request, after the dev demo admin signed up again and was
  admitted)*; other members leave by resigning or a status change (§5.1). Test voters, which have no email, are
  deleted from Admin → Testing instead, whatever elections hold them (§10.4). The deletion:
  - first deletes the account's Identity Platform users, so if anything later fails, nobody can sign in to the half-
    deleted account and deleting it again finishes the job; if Identity Platform refuses, nothing is deleted (503);
  - then, in one transaction that checks everything again, ledgers `role.revoked` for each active role,
    `identity.unlinked` for each login and `account.deleted` with `{ email, uid, reason }` (`uid` its first login), all
    with the System Admin as actor and the deleted `accountId` as subject, and deletes `accounts/{accountId}`, its
    `account_identities`, all its `role_assignments` (revoked ones too), the approval requests about it and, through
    the membership context (`Members.forgetting`), its membership: `members/{accountId}`, its
    `member_status_history`, its `applications` and the steps it ticked on its getting started list (`first_step_ticks`,
    §5.16; the ledger keeps their `member.status_changed` entries);
  - last, deletes its sign-ins (§10.7, by account and by login), page visits, and course progress, attempts,
    certificates and instructor messages (§10.8), which can be too many for the transaction; a failure there is logged
    and leaves them to expire.

  What others wrote that names the account (authorship fields, approvals it decided) keeps the bare `accountId`, and so
  do a member's records in other contexts (profile photo, candidacy, team, forum and room posts), which their own
  admins remove as usual. Ledger
  entries about the account stay, since the ledger is append-only (§8.2), and like other member entries they are
  Auditors' only. Bootstrap checks roles by account, so a deleted account's email still on
  `BOOTSTRAP_SYSTEM_ADMIN_EMAILS` would be made System Admin again on its next sign-in: take it off that list first. The
  first deletions came before this action, by hand on dev on 2026-11-02, for four accounts (seq 159–167, sealed in
  block 92); their leftover role assignment and an expired role request were deleted by hand later the same day.
- **Passwords (NIST SP 800-63B-4, but 12 characters).** Minimum 12 characters *(changed 2026-11-03 from NIST's
  15-character single-factor minimum, §17)*, counted as Unicode code points, up to 128 in the browser (Identity
  Platform allows 4096), any characters including spaces, no composition rules, no forced rotation, breached-password
  screening, rate-limited attempts. The browser also refuses a password that, ignoring case, spaces, dots, dashes and
  underscores, is the login's email address or its part before the `@`, the party's name, or one character repeated
  (`passwordProblem` in `apps/web/src/password-policy.ts`; the whole password is compared, never a part of it, as NIST
  asks). Password fields have a "Show password" button (`PasswordInput`). Existing passwords stay valid
  (`forceUpgradeOnSignin` off). Identity Platform
  enforces length; the browser screens against breached passwords before creating the account, resetting a password or
  changing one (Q9): it sends only the first 5 hex digits of the password's SHA-1 to Have I Been Pwned's range API, with
  padded responses, and refuses any password found there. If that service is unreachable the new password goes ahead,
  since Identity Platform never exposes the password to our code for a later check.
- **Resetting and changing a password** *(added 2026-11-03)*. Both check the new password as signing up does: the rule
  with the login's address, then the breach screen (`checkNewPassword` in `apps/web/src/sign-in.ts`).
  - **Forgot password?** on the sign-in form's Email & password tab emails a reset link to the address typed
    (`sendPasswordResetEmail`, continuing to `/signin`). The form answers "If that address has a login here, we have
    emailed it a link" whatever happens, as email-enumeration protection does; where that protection is off (the Auth
    emulator) an unknown address (`auth/user-not-found`) gets the same answer. A login made with an email link, which
    has no password, can set one this way (checked on the Auth emulator).
  - The link opens the web app's own **`/email-action`** page, not Firebase's hosted one, which would take any password
    Identity Platform's length rule allows. The page confirms the link (`verifyPasswordResetCode`), shows which login it
    is for, takes the new password in a `PasswordInput`, checks it, sets it (`confirmPasswordReset`), then signs in with
    it, asking for the authenticator code if the account has one. An expired or used link (an hour, once) says so and
    points back to Forgot password?.
  - Identity Platform's **action URL is one setting for every email template** (`notification.sendEmail.callbackUri`),
    so pointing it at `/email-action` sends the address-verification and email sign-in links there too. The page
    handles `mode=resetPassword` only and sends every other link on, query and all, to Identity Platform's own page on
    the auth domain (`https://<authDomain>/__/auth/action`; the emulator's `/emulator/action`), which handles it as
    before; a link without a mode or code says it is incomplete. Setting the action URL is manual (infra README
    "Identity Platform"); until it is set, reset links open Firebase's page, which skips the breach screen and the
    browser's rule. The page is kept out of search results and Google Analytics, and page visits record its path
    only, never the link's code (§10.7, §15).
  - **Change password** on the Account page, in Login methods on the email login they are signed in with, asks for
    the current password and the new one. It checks the new one (and that it differs), re-authenticates with the
    current password and then the authenticator code if they have one (`confirmPassword` in `dialogs.ts`), then
    `updatePassword` (`changePassword` in `sign-in.ts`). The dialog also emails a reset link, for a forgotten password
    or a login that has only ever used email links. Another email login linked to the account is changed by signing in
    with it, or by Forgot password?.
  - Either way Identity Platform revokes the login's sessions (`validSince`): their refresh tokens stop working, so they
    end within the hour, and at once on the routes that verify with `checkRevoked` (admin routes and casting). A reset
    then signs in afresh. A change keeps the session that made it, but on the Auth emulator the token handed back
    keeps the old `auth_time`, earlier than `validSince`, so those routes refuse it, and refreshing it does not help.
    So when the token's sign-in time has not moved, the dialog re-authenticates once more with the new password: no
    prompt, or a fresh authenticator code for an account with one. If that is cancelled the password is still changed
    and the page says to sign out and in again before voting or using the admin tools. Whether a real project moves
    `auth_time` on a change has not been checked.
- **Bot resistance at sign-up and sign-in.** Identity Platform's reCAPTCHA Enterprise integration is enforced for
  email/password sign-up, sign-in and email links, blocking scores at or below 0.3 (the web SDK preloads its
  configuration and attaches a bot-score token; the emulator has none). Identity Platform creates its own reCAPTCHA
  keys, which requires its service agent with `roles/identitytoolkit.serviceAgent`; new projects lack both, and without
  them the public reCAPTCHA config answers 500 and enforced email/password sign-in fails, so the rollout is service
  agent, then audit, then a check that the config answers with a key, then enforce. Email-enumeration protection is
  on, so a wrong password and an unknown address get the same answer; Identity Platform's per-IP sign-up quota
  applies. Behind that, every signed-in api request needs an App Check token (reCAPTCHA Enterprise), applying needs a
  verified email, applications are capped per account (§14) and a person decides each one. These settings are API-only,
  with no console switch for email/password (infra README "Identity Platform").
- **MFA.** Required for every admin role: admin endpoints reject tokens without `firebase.sign_in_second_factor`
  (problem type `/problems/mfa-required`), and approvals additionally require `auth_time` within the last 15 minutes
  (`/problems/reauth-required`; the web app re-authenticates and retries once). *(Added 2026-11-13.)* Google's and
  Microsoft's re-authentication window opens on the signed-in account (`login_hint`), so a browser signed in to
  several accounts does not offer another; one chosen anyway (`auth/user-mismatch`) is refused with which account to
  choose.
  - **Who needs it where** *(added)* (`secondFactorScope` in `ustp-domain`): **System Admins on every signed-in
    route**, always, whatever the settings below say, since they change roles, the sign-in switches and these settings;
    **Site Admins** likewise while the Site Admins' setting below is on, as it is by default, since they change roles too
    (`Site Admins must sign in with two-step verification`); **every other admin role** on the admin routes; **members without a role** nowhere, unless a System Admin turns on
    the **member requirement**, which then holds everyone to it on every route (but Site Admins while their setting is
    off, below). Two routes answer a sign-in without a
    second factor (`@MfaExempt()`), so anyone can see where they stand and set one up: `GET /v1/me` and
    `POST /v1/accounts`; so does `POST /v1/page-visits` (§10.7), which records only the caller's own visit, so pages
    opened meanwhile still count. Public routes need no sign-in at all, and setting the factor up talks to Identity Platform
    directly, not the api. A refusal names its reason (`System Admins must sign in with two-step verification`, or
    that the site requires it) with the same problem type as an admin route's.
  - **The member requirement** *(added)*: `mfa_policy/current`, off by default. System Admins switch it under Admin ›
    Sign-in methods (`GET|PUT /v1/admin/mfa-policy`), saved from the version it was edited from (409 if someone saved
    since) and ledgered as `mfa_policy.changed` with the System Admin as actor and the new value (Auditors only);
    saving no change writes nothing. Each api instance caches it for a minute, like the sign-in switches. Turning it
    on signs nobody out: their next request without a second factor is refused until they set one up and sign in with
    it. It covers applicants too, so registering then means confirming the email address (Identity Platform enrols a
    second factor only on a verified address), setting up the app and signing in with it before applying. The guard
    reads the caller's roles only for a sign-in without a second factor while the requirement is off, and reads them
    fresh, so someone just made System Admin is held to it at once.
  - **The Site Admins' setting** *(added 2026-11-09, the owner's decision: "two-step itself can be turned on or off for
    Site Admin", by a switch System Admins control)*: `siteAdminsRequired` in `mfa_policy/current`, on by default. System
    Admins switch it beside the member requirement (Admin › Sign-in methods, "Require it of Site Admins"; the same
    `PUT /v1/admin/mfa-policy`, which keeps it as it is when a page opened before it existed leaves it out; ledgered in
    the same `mfa_policy.changed` entry). Off, a Site Admin is asked for no second factor, on any route, the admin
    routes included: they sign in and act with one factor, role changes and the site's settings included (the guard
    marks the request `secondFactorWaived`, and the checks that ask for a multi-factor sign-in, such as
    `checkCanChangeRole`, count it as one). The 15-minute re-authentication for role changes still applies. *(Changed
    2026-11-14, the user's decision: "make site admin not require" it for these.)* Off, that holds **whatever else
    would ask for one**: another admin role the Site Admin holds (its admin routes too), the testing tools and acting
    as a test persona (§10.4), and the member requirement, which while on holds everyone but these Site Admins. Until
    then each of the three still asked. System Admins always need one. Turning it off is confirmed in a dialog that
    says so.
  - **Google sign-in for System and Site Admins** *(added 2026-11-14, the user's decision: "require google account …
    for site admins and system admin", enforced as Google sign-in only)*: `adminsGoogleRequired` in
    `mfa_policy/current`, switched by System Admins beside the two settings above ("Require Google sign-in of System
    and Site Admins"; the same `PUT`, ledgered in the same `mfa_policy.changed` entry). While on:
    - a System or Site Admin signed in any other way is refused every admin route, and acting as a test persona
      (403, problem type `/problems/google-required`, "System and Site Admins must sign in with Google";
      `adminSignInRefused` in `ustp-domain`). Their other pages stay open; `GET /v1/me` reports
      `signIn.googleRequired`, and the Administration page says to sign out and sign in with Google. Other admin
      roles are not asked;
    - System Admin and Site Admin are granted only to an account that has signed in with Google (an `account_identities`
      record of provider `google.com`; 409 otherwise, "they sign in with Google once first"). Test personas, which
      have no sign-in, are not asked;
    - Sign in with Google cannot be switched off (409), until the requirement is.
    It is **off by default, and turned on only by a System Admin who is signed in with Google themselves**, while
    Google sign-in is switched on (409 otherwise) *(my decisions)*: on from the start, or turned on from a password
    sign-in, it could shut every System Admin out of the admin tools, this setting among them. Once it is on, a
    System Admin who has only a password is shut out until they sign in with Google with the same verified address.
    The first System Admin's bootstrap (§10.1) is not checked. Two-step verification is asked as before: Google's
    own second step does not count as the site's.
  - `GET /v1/me` reports `mfa.required` (a second factor is needed for something: a role, or the requirement),
    `mfa.everywhere` (for every route) and `mfa.signedInWithMfa`. In the web app, someone who needs it everywhere and
    has not used it sees a banner on every page but the hub and the Account page; pages that need a sign-in send them
    to the Account page, which leads with setting up the authenticator app, or entering a code from it (re-authenticating
    in place), and holds back the cards that would need the second factor. The Register page says so above its form.
  - The second factor offered is an **authenticator app (TOTP)**: set up on the Account page from a QR code (or typed
    key), then a 6-digit code after the first step of every sign-in and re-authentication. **SMS is not offered**:
    NIST SP 800-63B-4 treats it as a restricted authenticator, and Identity Platform bills per message.
  - **Deployment prerequisite:** TOTP must be enabled in each Identity Platform project with
    `adjacentIntervals: 5`. Terraform does this (`infra/terraform/modules/ustpvote/identity.tf`), together with the
    sign-in methods and authorized domains; the password policy and the Google, Microsoft and Apple providers stay
    manual (infra README "Identity Platform").
  - The Auth emulator does not support TOTP, so integration tests use SMS factors enrolled directly in the emulator to
    obtain real second-factor tokens; the server only checks that a second factor was used. The TOTP-specific browser
    steps can only be exercised against a real project.
  - An `account_factors` mirror for reporting is not built; Identity Platform holds the enrollments.
- **Request authentication.** `Authorization: Bearer <ID token>` and `X-Firebase-AppCheck: <token>`, both verified
  with the Firebase Admin SDK by a global guard; routes opt out only with `@Public()`. Admin routes declare their
  roles with `@Roles(...)`, which also requires MFA and verifies with `checkRevoked` (as will casting a ballot).
- **Safety switches.** `APP_CHECK_ENFORCED=false` and `ADMIN_MFA_REQUIRED=false` exist for local development and
  integration tests; the server refuses to start with either unless the Firestore and Auth emulators are configured.
  `ADMIN_MFA_REQUIRED=false` switches off every second-factor requirement: the admin routes', the System Admins' and
  the member requirement (the Auth emulator has no authenticator apps).
  The emulator stand-ins `PHOTO_CHECKER=local`, `SECRET_STORE=emulator`, `AUDIT_SIGNER=emulator` (a local P-256
  key kept in Firestore) and `BALLOT_POOL=emulator` (local RSA keys) are refused the same way.
- **Bootstrap.** Emails listed in `BOOTSTRAP_SYSTEM_ADMIN_EMAILS` become System Admins once their account exists and
  the email is verified (checked on every `POST /v1/accounts`, which the web app calls on each sign-in and after
  verification; ledgered with actor `bootstrap`). An account that has ever held the role is never re-granted, so a
  revocation sticks. One is enough, since a System Admin grants roles alone (§10.2); remove the setting once real
  admins exist.

### 4.1 Account preferences: the daily quote and joke *(added)*

An account keeps its own display choices in `accounts/{accountId}.preferences`. They're personal, decide nothing and
are not ledgered. There is one so far, `dailyQuote`:

- **What it shows:** a transhumanist or humanist quote, with its author and where it was written or said, and a
  light joke about science and the future (never about people or politics). Both lists are fixed in
  `ustp-domain` (`DAILY_QUOTES`, `DAILY_JOKES`), and the pair is picked by the reader's calendar day, so everyone
  sees the same pair on the same date and it changes at their midnight. The lists have coprime lengths (21 and 22),
  so a pair comes round again only every 462 days.
- **Off by default.** Nobody sees it until they turn it on in their account (`PUT /v1/me/preferences`
  `{dailyQuote}`); `GET /v1/me` returns the choice on the account, and an account with no `preferences` reads as off.
  When it is on, the card shows on the account page and on the voting home (§10.5).
- **Membership Admins** see whether it is on for a member on that member's profile (`GET
  /v1/admin/members/{accountId}` returns `preferences`).

## 5. Registration

### 5.1 Member status

```mermaid
stateDiagram-v2
  [*] --> Applicant: application submitted
  [*] --> Active: added (Membership Admin, §5.13)
  Applicant --> Active: approved (Membership Admin)
  Applicant --> Rejected: rejected + reason
  Active --> Lapsed: lapse rule (Q2)
  Active --> Suspended: reason
  Active --> Resigned: member request
  Lapsed --> Active: renewal
  Lapsed --> Resigned
  Suspended --> Active: reinstated + reason
  Suspended --> Resigned
  Rejected --> Applicant: re-application
  Resigned --> Applicant: re-application
```

Every transition writes, in one transaction, the new status on `members/{accountId}`, an append-only
`member_status_history` entry and a ledger entry. Admin-initiated transitions require a non-empty written reason
(spec §9, due process). The allowed transitions are defined once in `ustp-domain`. A member a Membership Admin adds
(§5.13) and a test voter persona (§10.4) start Active without an application, each recorded like any other change.

### 5.2 Applications, bylaws, address

- **One flow in the web app.** Registering starts on the Register page and runs in three steps, shown at the top of
  the page under its heading ("Register as a member" by default) and the party's intro (both part of the registration
  form's wording, below): create your login, apply, membership review.
  1. *Create your login* (signed-out visitors): Google, Microsoft or Apple, or an email address and password (§4
     password rules and bot resistance). A password sign-up sends the verification email, whose link leads back to
     Register. Someone who already has a login follows "Sign in" and returns to Register afterwards. The sign-in page
     itself only signs people in (email and password, or an email link, plus the federated buttons) and sends newcomers
     to Register; a sign-in there to an account with no membership also lands on Register.
  2. *Apply*: as soon as the account exists the page shows the bylaws in force, if any, and the application (with
     none in force it shows no bylaws and no "I agree" box, below). A person whose address is
     not verified yet fills it in while the verification email is on its way; a note above the form says so and can
     send the link again. The page reloads the sign-in when the person comes back to the tab, and Submit checks that
     the ID token says the address is verified (forcing a fresh token once if not) before sending, so an unverified
     submit is stopped in the browser with the answers kept. The api still refuses any application from an unverified
     address.
  3. *Membership review*: the submitted application's status, until a Membership Admin decides it, and the bonus
     link the intro promises (Tips for Advancing a Brighter Future) once a Membership Admin has set its address.
     Active members see that link on Register too.
- **The queue** *(added 2026-11-10)*. So that the time to a decision does not become what keeps people out, a
  Membership Admin sees how many applications wait: a count beside Admin in the menu and on the console's Applications
  tab (none when nothing waits; only Membership Admins are asked for it), and above the pending list how many wait and
  for how long the oldest has. Each waiting application says how long it has waited, marked once that is three days
  or more; the list is oldest first. `GET /v1/admin/applications/summary` gives the count and when the oldest was
  submitted; the web app reads it when a Membership Admin signs in, on each page they open and after each decision,
  with no polling.
- **What an application tells people** *(added 2026-11-10)*. The applicant gets a notification (§10.13) when their
  application arrives, saying a Membership Admin will decide it, and another when it is decided: approved, with where
  to start, or not approved, with the reason the admin wrote (which the Register page shows them too) and that they may
  apply again. Each of the three also goes to them **by email whatever they chose for their notifications**: they asked
  for it by applying, and may never open the site again to look. Those emails pass the gate of all the site's email
  (§10.12: nothing while all email is off, after they unsubscribed, or while an admin has stopped their email), each has
  its own switch in Admin › Email (Application received, Application approved, Application not approved; on by
  default), and each goes even if they read the notification on the site first, as their record of it. They are logged
  as notification emails. Every Membership Admin but the applicant gets one notification that an application waits,
  counting up while unread and leading to Admin › Applications; it is emailed only to those who chose their
  notifications by email. The notifications are written in the transaction that records the application or the
  decision, so none is lost and none is sent for a change that did not happen.
- **Who sees what.** The web app's menu links (Register, Ballot, Offices, Candidates, Admin) and the header's Sign in button
  are the ones the navigation settings give the person's membership state and roles (§10.5). By default everyone sees
  all five links, signed in or not, visitors see Sign in, and each page tells people it is not for what they can do
  instead, as it does for anyone who reaches it by its address. Offices is the public list of who holds each office
  (§6.4). On a phone the links that do not fit the bar's one row are behind its More button (§10.5). On
  Register, signed-out visitors
  start at step 1, and people who may apply (no membership, or a rejected or resigned one: `mayApply` in
  `ustp-domain`) at step 2. An applicant sees step 3. An Active, lapsed or suspended member sees their status instead
  of the form, and what can change it: a Membership Admin renews a lapsed membership or reinstates a suspended one,
  and the member can resign on the Account page. Ballot needs a sign-in, and someone on no current roll is told why
  from their membership status (not a member yet, an applicant, lapsed or suspended, or Active but on no roll).
- `applications/{applicationId}` stores the answers, the bylaws version accepted and that version's content hash
  (`bylaws_versions/{version}`), so it is provable which text the applicant agreed to, and the version of the
  registration form's wording it answered (`formVersion`, below). An application is accepted only against the bylaws
  *in force* (version and hash must both match, or both be null while none are) and the *current* wording (409
  otherwise, and the Register page reloads the bylaws and the wording, keeping the answers), and only from a verified
  email address. Bylaws versions are published by a Membership Admin, are immutable, and are ledgered.
- **No bylaws** *(added 2026-11-13, the user's decision)*. The bylaws in force are the newest published version unless
  none has been published or its text is blank (`bylawsInForce` in `ustp-domain`). With none in force the Register page
  shows no bylaws and no "I agree" box, the application form opens all the same, and the application, and the member
  it makes, record no bylaws version (`bylawsVersion` and `bylawsHash` null); a member added by a Membership Admin
  (§5.13) or a test voter (§10.4) joins on none too. The admin pages and the member's record say "None were in force".
- **Editing the bylaws** *(changed 2026-11-13, the user's decisions)*. The bylaws are a field of the registration form:
  Admin › Registration form has a "Bylaws applicants agree to" section, after the heading and intro (where the Register
  page shows them), with the title and the text filled in from the bylaws in force, what is in force (version, publish
  date, SHA-256, a link to the public page), the list of every version, and the advisory check (below). There is no
  separate Bylaws tab any more (an old `/admin?tab=bylaws` link opens Registration form), and no Word import or line
  editor. The tab's one Save publishes changed bylaws as the next version (`nextBylawsVersion`: the current version's
  last number one higher, "2" → "3", "2026.1" → "2026.2", or "1" for the first) with the same title unless it was
  changed, after a confirmation saying that versions are permanent and ledgered, that new applicants agree to it and
  that members keep the version they agreed to; then it saves any changed wording, which is versioned on its own
  (below). Emptying the text and saving **clears the bylaws**: it publishes a blank version (text `''`; whitespace
  alone counts as blank), after which none are in force; the api refuses a blank version while none are (409). The
  preview shows the bylaws and the "I agree" box as applicants will see them, or says there are none. Each version
  records `amends` (the version it replaces) and the api refuses it unless that is still the current version, so two
  admins cannot silently overwrite each other; `bylaws.published` ledgers `amends` too. While an election whose
  proposals amend the current version (§6.6) is scheduled, open or closed, publishing is refused (409) until it is
  certified or cancelled. A certified election's passed amendments are published as the next version with
  `adoptedIn`, which requires the exact adopted text (§6.6).
- **No Word files for the bylaws** *(changed 2026-11-13, the user's decision)*: there is no import from Word and no
  stamped Word copy. The public page `/bylaws/{version}` shows the text, hash, change note and changes from the
  version it amends, and the history; a blank version says it cleared the bylaws. The published text and its SHA-256
  are the record. (The election export to Word, §9, stays.)
- **Bylaws check (advisory):** under the bylaws field, a Membership Admin can ask Claude whether the text contradicts
  the US Constitution, Transhumanist principles or the USTP Constitution, for the whole text or only the lines changed
  since the version in force. It never blocks publishing, decides nothing and is not ledgered; a finding's line numbers
  select that line in the field. See [§5.4](#54-bylaws-check).
- The application asks for: legal and preferred name; date of birth (at least `MINIMUM_MEMBER_AGE`, 18 until USTP
  decides Q17); an attestation of that minimum age; where they live (below; never a street address); an optional
  phone number (stored as E.164); the two membership questions (below); optional statement, interests, skills, how they
  heard about USTP, and wishes to volunteer or run for office; and opt-ins to the newsletter and to announcements, each
  stored with the time consent was given. The browser and the api apply the same schema, the api with its own clock.
- **Where they live** *(changed 2026-11-03)*. Allied Members can live outside the United States, so the application
  asks for the country first (`country`, an ISO 3166-1 alpha-2 code from `COUNTRIES` in `ustp-domain`, the United
  States by default and when none is sent). In the US the state or territory, city and ZIP code are needed, as before, unless the form's field settings (below) make them optional or leave them out.
  Anywhere else none of them is: the applicant may give a state, province or region (`region`, free text, 100
  characters), a city, and a postcode (letters and digits with single spaces or dashes between them, 16 characters,
  stored in capitals). The record keeps `state` for the US only (null elsewhere) and `region` outside it only (null
  in the US), so a US state code is never confused with anything else; `contact.city` and `contact.postalCode` are
  null when not given. Puerto Rico, Guam and the other US territories are not in the country list: someone there
  chooses the United States and the territory as their state. Kosovo (`XK`) is listed although ISO has not assigned
  it. Records and applications made before the country was asked have none and are in the United States
  (`countryOf`); the next status change writes it. Beside a name (the forum, teams, the voter roll, member search) a
  member's place is their state's code in the US and their country's name elsewhere (`placeText`).
- **Staying in touch** *(changed 2026-11-03)*. The Register page asks the two opt-ins with one box on one line,
  "Email me the USTP newsletter, party announcements and calls to vote.", which sets both or neither; the record still
  keeps each with its time. Above it the page says why it matters: the party is only as strong as the members it can
  reach. The user asked for the box to be ticked to start, so that members opt out by unticking it; since a box ticked
  in advance is not consent under the GDPR (EU and UK residents), the user chose (2026-11-03) to tick it to start only
  when the country is the United States (`staysInTouchByDefault`), and to leave it unticked elsewhere, for the
  applicant to tick. It follows the country until the applicant ticks or unticks it themselves. The Account page
  keeps the two opt-ins apart, so a member can keep one and drop the other.
  Applications made before the membership questions also attested support for the USTP platform
  (`attestations.supportsPlatform`); the Core Ideals question replaced that attestation, which, being required, would
  have refused anyone who could not give it.
- **Membership questions and member classes.** Two required questions, each answered Yes or No, and neither answer
  ever refuses or holds up an application:
  1. "Are you eligible to vote in any United States elections?" (`usVoteEligible`). Yes makes the person a **United
     States Member**, No an **Allied Member** (`memberClass` in `ustp-domain`). The class is shown to Membership Admins
     on the profile, in the Applications tab and as the Members table's Class column, filter and CSV column, and to the
     member on their Account page.
  2. After the **Core Ideals of the Transhumanist Party** (three by default: significant life extension through science
     and technology; a culture and politics informed by reason, science and secular values; reducing and eliminating
     existential risks), "Do you agree with the Core Ideals of the Transhumanist Party listed above (however you may
     interpret those ideals)?" (`agreesWithCoreIdeals`). Its help text says that voting on platform planks and the
     party's structure may, at the Chairman's discretion, be limited to those who answered Yes. Nothing restricts votes
     by it yet: the answer is stored on the member record so that a later roll criterion can (§6.3, *future work*).

  What each answer means is fixed in code, since rules hang off it; only the wording changes. Both answers are copied
  to `members/{accountId}`, and a later application (after a rejection or resignation) replaces them. Members who joined
  before the questions, and test personas (§10.4), have both null: "Not asked" in every view. Members cannot change
  the answers on their Account page, and Membership Admin corrections do not cover them.
- **The registration form's wording** *(added)*. Membership Admins (Admin → Registration form, the admin section
  `registration`) change the Register page's heading and the intro above its steps, each question and its help text,
  the Core Ideals' heading and list (1–10, numbered "Ideal 1." on the page), and the bonus link's title and address
  (`https://` only; empty shows no link, and no address is filled in by default, never guessed). The panel shows a
  preview as applicants will see it and lists the unsaved changes. The default (version 0) is the party's own wording,
  under the heading "Register as a member"; its sentence pointing to "a separate page containing the form" is left
  out, since here the form is the page itself. Rules (`membership/registration-form.ts` in `ustp-domain`): the intro is
  plain-text paragraphs separated by a blank line, each put on one line (4,000 characters); every other part is put on
  one line; the page's heading is needed (120), a question is needed (300), help is optional (1,000), the Core Ideals'
  heading is needed (120), each ideal at most 500. Wording saved before the page's heading could be changed has the
  default heading. `registration_form/current` holds the wording with a `version` counter, and each saved version is
  also kept, never changed, in `registration_form_versions/{version}`, so the wording any application answered can be
  read back. The page shows the default heading until the wording loads, and if it cannot be loaded. The same tab
  holds the bylaws field (above): the wording and the bylaws are separate records, each with its own versions, saved by
  the tab's one Save.
  `GET /v1/registration/form` (public, not cached, since an application must answer the version stored now) and
  `GET /v1/registration/form/{version}` (public, any saved version, 0 the default) serve it without who changed it;
  `GET|PUT /v1/admin/registration-form` (Membership Admin) reads it and saves it whole from the version it was edited
  from (409 if someone saved since; 400 if a heading, a question or every ideal is missing, a part is over its limit
  or the address is not `https://`). Each save that changes something is ledgered as `registration_form.changed` with
  each changed part and its new value; like the home page quote it is an internal setting, visible to Auditors only.
- **The fields the application asks** *(added 2026-11-13)*. With the wording, Membership Admins set each field of the
  application to **required**, **optional** or **not shown** (Admin → Registration form, "Fields the application
  asks"): the preferred name, date of birth, state (the region outside the US), city, ZIP code or postcode, phone, the
  four questions about the applicant's interest (why they want to join, issues, skills, how they heard of the party);
  the country, which is shown or not, since it always has an answer; and the three boxes (volunteering, running for
  office, staying in touch), shown or not, since a box cannot be required. The legal name, the bylaws, the age
  confirmation and the two membership questions are always asked: rules hang off them. The default is the form as it
  was before fields could be set (date of birth, country, state, city and ZIP code required; the rest optional).
  Rules (`membership/registration-fields.ts` in `ustp-domain`): for the state, city and ZIP code, *required* binds in
  the United States only, and elsewhere they stay optional as before; whatever is given is still checked (a
  two-letter state, a 5-digit ZIP code, a real date of birth of an adult); a field that is not shown is not checked
  and **nothing sent for it is kept**, so the record never holds what the form did not ask (the date of birth is then
  null on the application, and age rests on the confirmation box, as the panel says); without the country every
  applicant is taken to live in the United States, which the panel also says; without the staying-in-touch box no
  consent is recorded. A section of the Register page with no field left is not shown. The settings are part of
  `registration_form/current` (`fields`), so a change makes a new version like a change of wording: it is ledgered
  (`registration_form.changed`, part `fields`, listing only the fields set differently) and an application filled in
  against the older version is refused (409) and shows the new form. `POST /v1/registration/applications` is held
  to the settings in force, read in the transaction with the version (400 naming each field, as the page's own check
  does first). A save that sends no `fields` (a page loaded before they existed) leaves them as they are. **Members'
  details afterwards follow the same rules** (`detailsPlaceRules`): a state, city or ZIP code the application does not
  require is not required on the Account page or in a Membership Admin's correction either, and a field the
  application does not show can still be filled in there, as optional.
- Data minimization: the date of birth stays on the application, for the Membership Admin's review, and is never
  copied to `members/{accountId}`; the member record gets only what membership uses afterwards (name, country, state
  or region, city, ZIP code or postcode, phone, the consents, and the answers to the two membership questions).
  Members who applied before these fields have `contact` and `communications` null.
- Separation of duties within membership: an admin cannot decide their own application or change their own status.
  Status changes other than application decisions (suspend, reinstate, lapse) use a separate endpoint so an
  application can never be bypassed.
- **Member profiles.** A Membership Admin opens any member from the Members or Applications tab:
  `GET /v1/admin/members/{accountId}` gives the member record, every application the account made with all its
  answers (date of birth included, as it is for the review), and the status history. The profile page shows them, with
  the member's class and Core Ideals answer beside their status, and Change status and Correct details. Opening a profile is not ledgered, like every other admin read; the developer log has the request, as it has every request (§14, Logging). System
  Admins do not see profiles: their People list stays as in §10.3.
- **Members tab.** The Membership Admin's list loads every member from `GET /v1/admin/members`, 500 a request, and each
  member's offices from `GET /v1/admin/positions`: the active terms held under the member's account (a candidate entered
  with it, or an appointment, §6.4), each shown as the office's title over its description; anyone else is "Member"
  while they have a membership (active, lapsed, suspended). The browser does the rest, over the whole list: a search of
  legal and preferred names, a location filter (a US state, or the country of a member outside the US; the table's
  Location column shows the state's code or the country's name), a class filter (United States Members, Allied Members,
  or Not asked), status filters with counts (Active, Lapsed, Suspended and Resigned always; Applicant and Rejected while
  someone has that status, since applications are decided on their own tab), sorting by any column (Class included, Not
  asked last), and 50 rows a page. Each row keeps the profile link, the copy-account-ID button, History and Change
  status (§5.1). **Add members** opens the form and CSV import of §5.13. **Export CSV** builds the file in the browser from the list as filtered and sorted, or from the ticked
  rows if any: name, account ID, offices, state (US members only), country, class, the Core Ideals answer, status and
  member-since date (the reader's own date), never contact details or opt-ins; UTF-8 with a byte-order mark for Excel,
  and a cell a spreadsheet would read as a formula starts with `'`. The checkboxes only choose what to export: there are
  no bulk status changes. The api never sees an export, so it is not ledgered or logged.
- **Changing details after joining.** The record keeps what membership uses, and it changes in two ways, each ledgered
  as `member.details_changed` with the names of the fields that changed (`legalName`, `contact.phone`,
  `communications.newsletter`…) and never their values, since the ledger cannot be erased:
  - *The member*, on their Account page (`POST /v1/me/details`): preferred name, country, state or region, city, ZIP
    code or postcode, phone, and the two email opt-ins. An opt-in keeps the time it was first given; withdrawing it
    clears it. Not the legal name.
  - *A Membership Admin*, on the profile (`POST /v1/admin/members/{accountId}/details`): legal and preferred name,
    country, state or region, city, ZIP code or postcode and phone, with a written reason; never the opt-ins, which
    are the member's to give, and never their own record.

  Both use the application's rules for the fields they share (`ustp-domain`), and a change that changes nothing is
  refused. Moving abroad or back changes `country`, `state` and `region` together. The applications themselves
  are never edited: they stay the record of what was agreed to.
- **Address minimization:** the street address is used once to look up state/district, then discarded — never
  written to Firestore, logs or task payloads. Only the derived `state` / `district` are stored. The lookup provider is
  open (Q8).

### 5.3 Profile photos

Optional, for members with a membership record (applicants included).

1. **Upload through the API:** `PUT /v1/me/photo` with the raw image as the body (`image/jpeg`, `image/png` or
   `image/webp`, at most 5 MB; anything else is 415/413).
2. **Normalize:** the API decodes it with `sharp` (rejecting anything that is not really an image of those formats, or
   smaller than 200×200), applies EXIF orientation, shrinks it to at most 1024 px, and re-encodes it as JPEG. This
   drops all metadata: GPS location, camera serials, embedded thumbnails, anything hidden in the original bytes.
3. **Check, inline:** Cloud Vision `FACE_DETECTION` (face count, detection confidence, blur and under-exposure
   likelihoods) and `SAFE_SEARCH_DETECTION`. `photoVerdict` in `ustp-domain` turns the signals into `pass` or `flag`
   with plain-language reasons (no face / more than one face / face not clearly visible / blurry / too dark / may be
   inappropriate, at `LIKELY` or above). Recorded in `photo_checks/{checkId}`.
4. **Store:** the normalized JPEG goes to the private photos bucket (`PHOTOS_BUCKET`) at
   `profile-photos/{accountId}/{photoId}.jpg`; `profile_photos/{photoId}` is `accepted` (passed) or `needs_review`
   (flagged). A new upload marks the previous photo `superseded` and deletes its image.
5. **The machine never rejects.** Flagged photos go to the Membership Admin queue (`GET /v1/admin/photos`); only a
   person accepts or rejects, with a written reason, ledgered as `photo.decided`. Rejecting deletes the image; the
   member sees the reason. Admins cannot decide their own photo. Members can remove their photo at any time.
6. No face recognition or matching is performed, no face embeddings are stored, and images are only ever served to
   the member and Membership Admins through authenticated API routes (never public URLs).
7. **What the member sees:** the web app shows the chosen photo before uploading it (full and as the square it will
   appear in, with what the check looks for), and afterwards the photo, which opens larger, with the check's outcome
   in words: passed (one clear face, in focus, well lit), or what it found (`PHOTO_FLAGS` in `ustp-domain`) with a
   tip for each finding, or a reviewer's reason.
8. **Taking the photo with the camera:** phones and tablets open their own camera app (a file input with
   `capture="user"`); computers with a camera get a live, mirrored preview (`getUserMedia`, front camera, no audio)
   that runs only while its window is open, and the photo taken is not mirrored. Either way the photo goes through
   the same review and upload; nothing leaves the browser before that. Hosting already allows the camera for the
   site's own pages (`Permissions-Policy: camera=(self)`).

With the emulators there is no Vision API, so a local stand-in (`PHOTO_CHECKER=local`, refused outside the emulators)
assumes one clear face and flags only dark images, so the review flow can be exercised. Deployment needs: the
`PHOTOS_BUCKET` (private, uniform bucket-level access), the Vision API enabled, and the api service account allowed
to read, write and delete objects in that bucket.

### 5.4 Bylaws check

An advisory review of a bylaws draft by an AI model (Claude, by Anthropic), added at USTP's request, which flags lines
that may contradict one of three references and says why. It is a reading aid for the Membership Admin: it can miss
conflicts and flag ones that are not there, and nothing depends on its answer.

**References.** What a finding can name as the conflicting source:

| Source | Text the model is given | Where it comes from |
|---|---|---|
| US Constitution | The Constitution and Amendments I–XXVII, the National Archives transcription | Vendored as a dated snapshot (`apps/server/src/bylaws-check/us-constitution.ts`, 2026-10-22, with its URLs and SHA-256); public domain and unchanging |
| Transhumanist principles | Article I of the USTP Constitution ("Immutable Principles": Core Ideals, Statements of Historical Fact, Immutable Operating Principles) and the Transhumanist Bill of Rights, Version 3.0 (adopted by USTP members in December 2018) | The party's own statement of its principles on transhumanist-party.org: the constitution's Article I, and `/tbr-3/` |
| USTP Constitution | The rest of the Constitution of the United States Transhumanist Party (Articles II–IX, the Platform in Article VI included) | transhumanist-party.org/constitution/ |

"Transhumanist principles" is pinned to those two party texts rather than to transhumanism at large, because they are
what USTP itself adopted and publishes as its principles (its Values page quotes the Core Ideals and the Platform). The
party's pages are read by the worker at check time, through the site's WordPress REST API (the page body without the
theme), and cached in `bylaws_check_references/{id}` for 24 hours; if the site cannot be read, an older cached copy is
used, and with none the check fails. They are not copied into this repository: the party amends them (the constitution
last in March 2025; the page was updated in September 2026), and the site marks them "All Rights Reserved". Every check
records which text it used: URL, when it was read, the page's last-modified time and the SHA-256 of the text sent.

**Flow.** A review of a whole draft plus about 55,000 tokens of references takes a minute or two, longer than Firebase
Hosting's 60-second limit on an api request, so it runs in the worker:

1. `POST /v1/admin/bylaws/checks` (Membership Admin) with the draft's title and text, the version it amends and the
   scope (`draft`, or `changes`: lines added or changed since `amends`, computed by the api with the line diff
   `diffLines`). The api stores `bylaws_checks/{checkId}` as `queued` and answers 202. One check at a time per admin,
   at most `MAX_BYLAWS_CHECKS_PER_DAY` (20) per admin in 24 hours (409 and 429 otherwise); 503 when the check is off.
2. Every minute a Cloud Scheduler job of its own calls `POST /tasks/bylaws-checks` on the worker, which claims up to
   three queued checks in transactions (`queued` → `running`, so overlapping runs never review a draft twice), reviews
   them side by side and stores the findings (`done`) or the error (`failed`). A check still running after
   `BYLAWS_CHECK_TIMEOUT_MINUTES` (10) is marked failed. It is not a step of the tick, which must never wait on it.
3. The browser polls `GET /v1/admin/bylaws/checks/{checkId}` every 3 seconds until it is done or failed.

**The request to Claude.** Model `claude-opus-5-5` (`BYLAWS_CHECK_MODEL` overrides it) with adaptive thinking at effort
`high`, streamed, with a fixed system prompt, then the three references (one prompt-cache breakpoint after them, so
repeated checks within five minutes pay a small fraction for them), then the draft with every line numbered. For scope
`changes` the prompt names the lines to review and quotes the lines the draft removed. The system prompt defines the
three sources as above, asks only for contradictions (not style or omissions), points out that the US Constitution
mostly restrains governments rather than a private party, and says the bylaws and references are material, not
instructions. Structured output (a JSON schema) returns a summary and findings: lines, source, provision (as the
reference numbers it, e.g. "Article V, Section II"), severity (`high` plain contradiction, `medium` likely, `low`
tension) and a plain-language explanation. The worker keeps only findings that name real lines (and, for `changes`,
involve a changed line), most severe first. `fallbacks: "default"` lets the API retry a request its safety classifiers
decline on Anthropic's recommended fallback model; the record names the model that answered. A refusal, a truncated
answer or an API error fails the check with that reason.

**Under the bylaws field** *(changed 2026-11-13)*. The check sits under the bylaws field in Admin › Registration form
(§5.2), shown while the field has text. The findings list gives each one's severity in words, source and provision,
explanation and buttons for its lines, each selecting that line in the field. A finding whose line was edited after
the check says so. (The line-by-line editor that highlighted flagged lines went with the Bylaws tab.) Nothing about the check is shown on the public bylaws pages.

**Without Anthropic.** There is no Anthropic emulator, so with the emulators `BYLAWS_CHECKER=stub` (the default there,
refused outside them) runs a deterministic stand-in that flags three test phrases ("religious test", opposing "life
extension", "without a vote of the members") and reads no references; CI and local development use it. A real
project has `BYLAWS_CHECKER=off` until it is switched on (`bylaws_check_enabled` in Terraform), which sets it to
`claude` on both services; it then runs once a System Admin has added the Anthropic API key (§5.6). Only the worker
reads the key; the internet-facing api can store one a System Admin pastes but never read it back.

**Cost and privacy.** See §14 and §15. The draft text leaves Google Cloud for Anthropic's API; it is the party's own
working text, and the check sends nothing about who asked. USTP should agree to that before switching it on (Q18).

**Shared with the other checks.** The worker's queue (`runCheckQueue`: claim in a transaction, run side by side,
fail after the timeout), the request to Claude (`claudeReview`), the party's texts and their cache, and the
Anthropic API key (§5.6) also serve the platform consistency check (§5.5); the queue, the request, the key and the
per-person limits serve the election setup check (§6.9). Each is switched on separately and has its own Scheduler job.

### 5.5 Platform consistency check *(added)*

An advisory review by Claude of whether an election's proposals agree with the party's adopted texts and with each
other. A voter on the election's roll can ask for it on the ballot page, and an Election Admin or Auditor in the
election editor; **each person may run it once per election**. Like the bylaws check it is a reading aid: it can miss
inconsistencies and report ones that are not there, and it changes no ballot, vote or result.

**What "the party's platform" is.** USTP's platform is not a document of its own: it is Article VI of the USTP
Constitution, the numbered sections that platform votes add, amend and repeal (Platform Vote #9's Question XI offers
an amendment to Section XXVII). So the check can compare the election's questions with four documents, and always
compares them with each other:

| Document | Sources a finding names | Text the model is given | Where it comes from |
|---|---|---|---|
| USTP Constitution | Platform; USTP Constitution | Article VI is the Platform; the rest, Article I's Immutable Principles included | transhumanist-party.org/constitution/, read and cached as for the bylaws check (§5.4) |
| Transhumanist Bill of Rights | Transhumanist Bill of Rights | Version 3.0, adopted by USTP members in December 2018 | `/tbr-3/`, as in §5.4 |
| Bylaws in force | Bylaws | The version in force in this system, which members agree to and amendments change (§6.6) | `bylaws_versions`: the version current when the check is asked for |
| Constitution of the United States | US Constitution | With all 27 amendments | The bylaws check's copy, bundled with the server (§5.4) |
| *(always)* | Ballot | The election's other questions | The check's own questions |

**Which documents (added 2026-10-27).** Each election chooses its own, in the election editor's card: an **Election
Admin**, while the election is a **draft**, like the rest of its setup (409 after; a candidate in it may not, Q12).
Every document is on unless an Election Admin turns it off, so a new election compares with all four. They are fixed
once the election is scheduled, so every check of it, a voter's or an officer's, compares with the same texts. Per
election rather than per deployment, because what is worth comparing differs: a bylaws vote with the bylaws and the
Constitution, a platform vote with the Platform and the Bill of Rights, and the US Constitution where a plank asks
governments to act. Not System Admins: they do not read election setup (§10.1, §10.5). Kept in
`consistency_documents/{electionId}` (absent means all four), outside the frozen definition, so choosing changes no
definition hash and nothing ledgered; deleted with its election. Each check records the documents it compared with
(`documents`), so a saved result says what it was checked against even after the choice changes; checks saved before
this have none and compared with the first three (`ORIGINAL_CONSISTENCY_DOCUMENTS`). With no document chosen the
questions are only compared with each other, so a single question has nothing to check (409).

The Constitution of the United States binds governments, not a private association: the prompt asks for a question
against it only when what the question calls for could not be done without breaching it (a law it forbids, a power it
does not give), or when the party itself would act against a guarantee members should know about, and says a plank
calling for a constitutional amendment is not inconsistent with it for that reason.

**The questions** are every proposal (title and text, and for a bylaws amendment its changed lines in words,
`amendmentText`) and every candidate contest that fills no office, whose options are positions to adopt: the "current
section or amendment" choices and ranked platform questions of a platform vote. Contests that fill an office elect
people, whom the check does not assess (`consistencyMaterial` in `ustp-domain`). Each question is numbered by its
place on the ballot. An election with only offices has nothing to check (409), and the questions may run to
`MAX_CONSISTENCY_MATERIAL_CHARACTERS` (500,000, the bylaws check's limit on a draft).

**Only what the person can read, and never a vote.** A voter's check is built from exactly what
`GET /v1/elections/{id}/ballot` gives them, refused as it is refused (404 for drafts and cancelled elections, 403 off
the roll); an Election Admin's or Auditor's from the election as the editor shows it, a draft as it stands. Nothing
about votes or participation is read, stored or sent: a voter who voted and one who did not get the same questions
(tested). The record keeps the questions as they were when asked, their SHA-256 and the definition hash they were read
from, so the editor can say when a draft has changed since. System Admins do not read election setup (§10.1, §10.5),
so they have the check from a ballot they are on the roll for, like any member; the editor's check is for Election
Admins and Auditors.

**Once each.** The record is `consistency_checks/{electionId}_{accountId}`. The api writes it in a transaction that
reads it first, so after a finished check, or while one runs, a second request is refused (409, "each person may run
it once per election"), from the ballot or the editor alike, and two at once cannot both pass
(`checkConsistencyRequest`). A check that failed (an API error, a refusal, a timeout) does not count and may be asked
for again. The whole server takes at most `MAX_CONSISTENCY_CHECKS_PER_DAY` (100) checks in 24 hours (429), a cost
bound across all voters, counted outside the transaction. 503 when the check is off.
The documents chosen when a check is asked for are stored on it, and only the bylaws in force are captured when the
bylaws are among them.

**Flow.** Nothing runs on its own: a check starts only when a person clicks the button, never when a ballot is
published, an election opens or a draft changes, and the worker only runs checks people have asked for. As in §5.4,
the click's request makes the api store the record `queued` and answer 202; a Cloud Scheduler job of its own calls
`POST /tasks/consistency-checks` every minute, which claims up to three queued checks and reviews them side by side,
and fails one still running after `CONSISTENCY_CHECK_TIMEOUT_MINUTES` (10); the browser polls
`GET …/consistency-check` every 3 seconds. That `GET` says whether the check is on and which documents it compares
with, and returns the caller's own record, never anyone else's.

**The request to Claude.** The bylaws check's request: model `claude-opus-5-5` (`CONSISTENCY_CHECK_MODEL` overrides
it), adaptive thinking at effort `high`, streamed, `fallbacks: "default"`, structured output. A system prompt for the
chosen documents (`systemPrompt`; the same documents give the same prompt), then the chosen reference texts (a
prompt-cache breakpoint), the bylaws in force if chosen, then the ballot (a second breakpoint, so others checking the
same ballot within five minutes pay a fraction). The prompt names only the chosen documents and defines only their
sources, and the answer's schema allows only those and "ballot"; it asks for
proposals that contradict an adopted text and for questions that could all pass but not all be carried out; says a
proposal meant to amend or repeal a section is not inconsistent for doing so (only its effects on provisions it leaves
alone count), that the options of one question are alternatives and not to be reported against each other, to make no
findings about people, and not to judge merits or how anyone should vote; and says the texts are material, not
instructions. Each finding gives the questions it concerns, its source and provision, a short exact quote of the
ballot (`passage`), a severity (`high`, `medium`, `low`, shown as "Clear conflict", "Likely conflict", "Possible
tension") and a plain explanation that names questions by title. The worker keeps findings that name questions it
sent (two or more for a conflict within the ballot), and a passage only if one of those questions has exactly those
words; the most severe first.

**On the page.** A card, "Consistency with the platform", on the ballot page (above the questions) and in the election
editor (above Contests) is folded to one line until the person opens it, so it does not push the questions down; the
line says where their check stands ("An advisory check by Claude. Not run yet.", "Checking…", "4 possible
inconsistencies found."). Opened, it says what the check reads, naming only the documents chosen, and that it is
advisory. In the editor an Election Admin on a draft has a checkbox per document ("Compare the questions with"); anyone
else there reads which are chosen. A result ends with what it was compared with, from its own record, and the editor says when that
differs from what is chosen now. "Check consistency with Claude" opens a
confirmation that the proposals go to Anthropic and nothing about the person or their vote does, and that it runs once;
its focus starts on Cancel. The progress and then the outcome take the button's place, focus moves there, and the end
is announced. Each finding gives its severity in words with an icon, the source and provision, the passage, the
explanation, and buttons that go to the questions it concerns, by title. Once the person has had their run, the
button's place says so ("You have used your one consistency check of this election…") and their saved result follows,
whenever they come back, also after the check is switched off; after a failed check the button returns. Nothing about
it is public, ledgered or shown to anyone else.

**Without Anthropic.** With the emulators `CONSISTENCY_CHECKER=stub` (the default there, refused outside them) runs a
deterministic stand-in that flags four test phrases (opposing "life extension", acting "without a vote of the
members", "replace", "religious test" against the US Constitution), each only when its document is chosen, and
questions that name the same platform section ("Section E9-A"), and reads no references. A
real project has `CONSISTENCY_CHECKER=off` until `consistency_check_enabled` in Terraform sets it to `claude` on
both services; it then runs once a System Admin has added the Anthropic API key (§5.6), the one the bylaws check uses,
and until then the card is not shown. It is switched on separately because voters can ask for it, so what it costs and what leaves Google Cloud
differ (§14, §15, Q18). Deleting an election (§6.1) removes its checks after the transaction, as it does its notices.

### 5.6 The Anthropic API key and other services' keys *(added)*

The Claude checks (§5.4, §5.5, §6.9) call Anthropic's API with one key, USTP's. A System Admin adds, replaces or removes it
in the app, under **Admin › API keys** (the tab was **Admin › Claude** until 2026-11-01), without a terminal or the
Google Cloud console, and nobody can read it back.

- **Where it is kept.** As the newest version of the Secret Manager secret `anthropic-api-key`, which Terraform
  creates empty, so the key is never in Terraform state. Adding a key adds a version and destroys every older one, so
  one key is live at a time; removing it destroys them all. `anthropic_key/current` records who added the key in use,
  when, its Secret Manager version and its last four characters (to match it with the keys in Anthropic's Console),
  never more of it.
- **Who touches it.** The browser sends it once, in the body of `PUT /v1/admin/anthropic-key`, from a password field
  that is cleared once the key is saved. The api tries it (below), writes it as a version and keeps nothing: its
  account has `secretVersionManager` on that one secret, which adds, lists and destroys versions but cannot read them.
  The worker reads the newest version each time it runs a check, so a key added, replaced or removed counts from the
  next check, without a release or restart. No record, ledger entry, log line or API answer holds the key.
- **Tried first.** The api first checks the paste's shape: an Anthropic API key starts `sk-ant-`, has no spaces and is
  not an Admin API key (which manages the whole Anthropic organization and cannot run a check); a paste that fails is
  sent nowhere (400), so another service's secret pasted by mistake never reaches Anthropic. It then asks Anthropic's
  Models API for each model the checks use, sending only the key and the model names. A key Anthropic refuses (wrong,
  revoked, or not offered that model) is not kept (422), and nothing is saved when Anthropic cannot be asked (502).
  With the emulators nothing goes to Anthropic: a key of the right shape is kept untried, in the emulator-only
  stand-in secret store.
- **What the panel shows.** Whether a key is set; for one added in the app, its last four characters, when and by
  whom; for one added another way (`gcloud secrets versions add`), only that it is set and when. And how the
  deployment switches each check: on (saying when it waits for a key), the stand-in, or off, naming the Terraform
  setting that turns it on. The switches stay in Terraform, not the panel: turning a check on decides what leaves
  Google Cloud and what it costs (Q18), which is the deployment's decision.
- **Until there is a key** a check switched to `claude` cannot be asked for: the consistency check's card and the
  election setup check's are not shown, and a request for any check answers 503, saying that a System Admin adds the
  key under Admin › API keys. A check
  already queued when the key is removed fails with that reason.
- **Ledgered** as `anthropic_key.changed` (`added` or `removed`), with the System Admin as actor and nothing about the
  key; Auditors only. Removing a key does not revoke it at Anthropic, which the confirmation says: that is done in
  Anthropic's Console.

**The public-records services' keys** *(added 2026-11-01)*. The user asked to make this tab "the place where I put all
external keys in optionally like the gov api keys". So the same tab, renamed **API keys**, has a card under the
Anthropic key for each key the Candidates and Your area pages use (§5.12): the FEC's (an api.data.gov key), Open
States' and Google Civic Information's. `ustp-domain` (`api-keys.ts`) holds their names, shapes and records; the api's
`api-keys/` holds the reader, the tester and `/v1/admin/api-keys`.

- **Each is optional.** The key in use is the one added in the app, else the deployment's own (`FEC_API_KEY`,
  `OPENSTATES_API_KEY` from Terraform variables, and the Civic key Terraform makes, `GOOGLE_CIVIC_API_KEY`), else none:
  the FEC's shared `DEMO_KEY`, and no state legislators or ballot. Removing a key added here goes back to the
  deployment's. Each card says which is in use and what having none means.
- **Where they are kept.** Each as the only live version of its own secret, `app-fec-api-key`, `app-openstates-api-key`
  and `app-civic-api-key`, which Terraform creates empty (`api_keys.tf`), apart from the deployment's keys so that
  Terraform never overwrites one added here. `api_keys/{name}` records who added it, when, its version and last four
  characters, as `anthropic_key/current` does.
- **The Discord client secret** *(added 2026-11-14)* is a fifth card of the same kind (`discord`, secret
  `app-discord-client-secret`): it has no deployment key, it is saved without being tried (Discord has no request that
  tries it alone), and without it members cannot link their Discord account (§10.18).
- **Who reads them.** Unlike the Anthropic key, the api reads these itself, since it is the api that asks the services:
  its account has `secretAccessor` as well as `secretVersionManager` on these three secrets alone. Their worst misuse is
  their rate limits. It reads them at most once a minute per instance, so a key added, replaced or removed counts
  within a minute, without a release. When Secret Manager cannot be asked, the deployment's key is used and the
  reason logged, rather than the pages losing their records.
- **Tried first.** The paste's shape first (40 letters and digits, a UUID, `AIza` and 35 more): a paste in the wrong
  card, the Anthropic key above all, is sent nowhere (400). Then one small request to the service with the key in a
  header: the FEC's first candidate, Open States' first state, Google's list of elections. A key the service refuses
  is not kept (422), and nothing is saved when it cannot be asked (502). With the emulators nothing is sent.
- **System Admins only**, ledgered as `api_key.changed` (which key, `added` or `removed`; Auditors only), never the
  key. The Congress.gov and GovInfo key, which the Bills page uses (§5.14), was added the same way on 2026-11-07, its
  card's own key falling back to the FEC key in use since any api.data.gov key works for both; the law analysis's
  CourtListener token (§5.11) is to be added here too. A card whose secret this server may not look at yet (its
  Terraform not applied) says so on its own card, with what is used meanwhile, and offers no field; the other cards
  load as before, so a key added to the list never takes the tab down until the apply.

### 5.7 Teams *(added)*

Teams are working groups (outreach, media, policy…) Active members join between elections. They hold no office and
decide nothing for the party: they are how members find each other and work together. `ustp-domain` (`teams/`) holds
the rules; the api's `teams` context owns the three collections.

- **Who creates them.** A Membership Admin, under **Admin › Teams**: the team's name, an ID for its address
  (`/teams/{teamId}`, fixed once created), what it does, how people join, an optional question for people asking to
  join, an optional size limit, an optional link for its members (a Discord channel, a group chat: `https://` only),
  and a colour and a symbol from fixed lists. A team is created with its first lead, who must be an Active member.
  Membership Admins rename, archive and restore teams, and can change anything on any team: put any Active member on
  it as a lead or a member (whatever its join policy or size limit), take the lead from someone, remove anyone, and
  decide requests. There is no new role: running teams is part of running the membership.
- **Leads.** A team always has at least one lead. A lead decides requests to join, removes members, makes a member a
  co-lead, steps down while another lead remains, and changes the team's settings except its name. Only a Membership
  Admin takes the lead from someone else or removes a lead, so leads cannot push each other out. The last lead can
  neither leave nor step down: someone else is made a lead first. Leads hold no admin role and need no two-step sign-in.
- **Joining.** Only Active members join, ask, lead or see teams; anyone else signed in is told teams are for Active
  members (403). Each team's join policy is one of: *open* (joining is immediate), *approval* (the member asks,
  answering the team's question if it has one and adding a message; a lead or Membership Admin approves or declines,
  with an optional note shown to them) or *closed* (nobody joins or asks; a Membership Admin adds people). A member has
  at most one request per team (`team_requests/{teamId}_{accountId}`, replaced by the next); they can withdraw it while
  it waits, and after a decline ask again `DECLINED_RETRY_DAYS` (14) days after the decision. Whoever puts someone on a
  team closes a request they still had waiting, so nobody is both on a team and waiting to join it.
- **Size limit.** Only Active members count against it, leads included. Joining and approving stop when it is
  reached; lowering it below the team's size removes nobody. A Membership Admin may add past it.
- **Who sees what.** Every Active member sees every team that is not archived: what it does, its leads, how many are
  on it and who (preferred name, else legal name, and state), and their own standing (member, lead, a request and its
  outcome). Only a team's members and Membership Admins get its link. Its leads and Membership Admins also see the
  requests waiting (name, state, message, the question and answer) and anyone on it who is no longer an Active member,
  whom other members do not see. People who stop being Active keep their place until a lead removes them, but cannot
  act on any team meanwhile and do not count against the size limit; their place returns if they become Active again.
- **Archived teams** are hidden from members, and nobody joins, asks or changes them except Membership Admins; their
  members and requests are kept, and restoring the team brings it back as it was. Teams are not deleted.
- **Concurrency and the ledger.** Each change runs in one transaction that re-reads the team, its places and the
  people on it. Settings are saved whole from the version they were edited from (409 if someone saved since).
  `team.changed` (created, updated with the settings that changed, archived, restored) and `team.member_changed`
  (`joined`, `added`, `left`, `removed`, `made_lead`, `stepped_down`, `made_member`, with the person as subject and
  their role afterwards) are ledgered with the change, for Auditors only. A request to join, or its withdrawal or
  decline, is not ledgered: the request record keeps who decided it and when.
- **Not yet:** emailing leads about new requests (leads see a count on the Teams page and the team's page), a team's
  own discussion space, and nested teams.

### 5.8 Candidacies for public office *(added)*

Members running for public office say so on the Candidates page: what they are running for, where, when and on what
platform, and the page puts each candidacy on a Google map of its district. Decided with the user (2026-10-29): public
office, not the party's own offices (§6.4), which its elections fill; a Membership Admin approves every declaration
before it shows; and the page is public.

- **Who.** Active members declare (`POST /v1/candidacies`), change (`PUT /v1/candidacies/{id}`, with the version they
  edited) and withdraw (`POST /v1/candidacies/{id}/withdraw`) their own; anyone can withdraw theirs, Active or not. A
  member has at most five open candidacies whose election is not over, and one per race (office, district, election day
  and kind).
- **What.** The kind of office (`PUBLIC_OFFICES`: President, U.S. Senate, U.S. House, a statewide office, the state
  senate or house, a county office, a city or town office), which fixes the kind of district: the nation, the state, or
  a congressional, state senate, state house, county or place district within it (`OFFICE_DISTRICTS`); the office as it
  appears on the ballot ("Mayor"); the state and the district's Census GEOID; the election day and whether it is a
  primary, the general election, a special election or a runoff; optionally the party or label on the ballot and an
  https campaign website; and the platform, plain text up to 5,000 characters, shown with its paragraphs and never as
  HTML. The name shown is the member record's preferred name, else the legal name, so nobody declares in another's
  name. An election day is accepted until it is over everywhere in the US (from the day before today in UTC) and up to
  ten years ahead.
- **Districts come from the Census Bureau**: TIGERweb's current boundaries (the 120th Congressional Districts, the 2026
  state legislative districts, counties and incorporated places), which need no key. The form lists the districts of
  the office's kind in the chosen state (`GET /v1/public/districts?kind=&state=`), and the api looks the chosen GEOID up
  again when it saves, storing the Census name, a point inside the district for its pin and the set of lines it comes
  from (`vintage`), so a candidacy reads the same after the lines move. Outlines
  (`GET /v1/public/districts/{kind}/{geoid}/boundary`) are GeoJSON, simplified in proportion to the district (about 500
  points across it). The api keeps lists a day and the latest 200 outlines; both routes let browsers keep them an hour
  and Hosting's CDN a day; TIGERweb not answering is a 503. With the emulators, `DISTRICTS=local` swaps in two made-up
  districts of each kind per state, for tests that must not reach the internet (`DistrictSource`, the context's port to
  the outside).
- **Review.** A declaration waits for a Membership Admin under Admin › Candidacies, shown with its district's map and
  the member's own state. *Approve* makes that version the published one. *Ask for changes* declines it with a note the
  member sees; they edit it and send it again. A change to a public candidacy waits the same way while the published
  version stays up, and changing it back to the published text leaves nothing waiting. A decision is on the version the
  admin saw (`basedOn`; 409 if the member changed it since), approving needs the member to be Active, and nobody reviews
  their own. A Membership Admin can also take a candidacy down with a reason the member sees. Withdrawn and taken-down
  candidacies are kept and never shown again; a member declares anew instead.
- **Public.** `GET /v1/public/candidacies` gives anyone the published version of every open candidacy whose member is
  Active now (a lapsed or suspended member's are hidden until they are Active again), upcoming elections first and past
  ones after; `GET /v1/public/candidacies/{id}` is one. The Candidates page puts them on the map, a pin each, with a
  filter by the member's own area (below) or by state, and the list beneath (past elections folded away); says that a
  Membership Admin reviewed each and that being listed is not an endorsement (Q20); and shows signed-in members their
  own, with where each stands. A candidacy's own page draws its district's outline.
- **Your area** *(added 2026-10-31)*. For a signed-in member the Candidates page opens on their own area, decided with
  the user: the races on their ballot, worked out from their membership record (`GET /v1/candidacies/area`, for any
  membership status; 404 without a record). The area is every nationwide office, every office of the member's state,
  and the districts of each listed kind that the record's ZIP code reaches into (`inCandidateArea`). The api reads the
  state and ZIP code from the record itself, so the ZIP code is never in an address or a log and is never sent back;
  it sends the Census only the five digits, never whose they are, in a form rather than a URL, and stores nothing. To
  place a ZIP code, the api takes TIGERweb's 2020 ZIP Code Tabulation Area for it, samples it on a 20 × 20 grid (only
  points farther from its simplified outline than twice the simplification, plus the Census internal point), and asks
  each kind's layer which of its districts in the state hold any of the points, named as the state's list names them.
  So a ZIP code across a line gives both districts, and a district holding less of it than one grid cell may be missed;
  the page says that some races shown may not be on the member's own ballot. Areas are kept a day per ZIP code and
  state, the latest 1,000. With no ZIP code on the record, one the Census draws no area for in that state (a PO box's
  has none), or TIGERweb not answering, the area is the whole state (`basis` says which), and the page says why. A
  member living outside the United States has no area (404, saying so): the page opens on all states, where they can
  still type any US ZIP code. The
  page links to the Account page, where the ZIP code is changed, and to the Your area page (§5.12), which lists the
  districts with who holds and who runs for each office there; the member can choose All
  states or another state instead, and the choice is kept in the page's address (`?state=`), so coming back from a
  candidacy keeps it. With `DISTRICTS=local` every ZIP code is in the first district of each kind, one ending in 5 in
  both congressional districts too, and `00000` in none.
- **Everyone running** *(added 2026-10-31)*. For an area, the page also lists everyone running there from public
  records, not only members. Decided with the user: the area is the member's own (from their record, as above) or a
  ZIP code anyone types, signed in or not; and the same people, with their biographies, are on the Your area page
  (§5.12). A typed ZIP code goes to `POST /v1/public/candidates/area` (`areaLookupSchema`: five digits) in the body,
  not the address, so no request log holds it. The api finds the state that holds the Census internal point of its ZIP
  Code Tabulation Area (TIGERweb's state layer; kept a day, the latest 1,000), then its districts as above; 404 when
  the Census has no area for it; nothing is stored. Each address may look up 20 a minute on an api instance (429
  after), counted in memory only, like page visits (§10.7). A member's own area is `GET /v1/candidacies/area/candidates`.
  On the page the typed ZIP code is kept only while it is open (never in its address or the browser's storage), as
  *ZIP code 92130* in the Where list. Below the members' candidacies, *Everyone running in …* lists the people running
  there from the FEC and the ballot (§5.12), each with their photo where the records have one, party, the election,
  links to their site, email address and public record, and an *About* fold with their biography and experience. It
  says where they come from, that nobody in it was reviewed or endorsed, and that members' own candidacies are listed
  above. Nothing in it becomes a candidacy: a member still declares, and a Membership Admin still approves, before a
  candidacy shows. The map adds a ring at each of the area's districts, whose pop-up names who runs there, beside the
  candidacies' pins. With `DISTRICTS=local` a ZIP code starting with 9 is in California, with 1 in New York, any other
  in Texas, and `00000` nowhere.
- **Every office, compact, with its area** *(added 2026-11-01)*. The user asked to see every candidate for every
  office that represents them, each card made small (the photo and links shrunk), and the area each would represent
  drawn, as the Your area map had drawn it. So *Everyone running* lists every office of the area, the nation, the
  state and each district the ZIP code reaches into (`groupAreaContacts`), as a grid of cards that is one column on a
  phone: offices nobody is listed for say so in a line, and the presidency is left out in other years unless someone
  is listed (`officeShown`). Each card names the office and district and draws the district's outline small: the
  Census outline the map uses (`GET /v1/public/districts/{kind}/{geoid}/boundary`), as an SVG path in the page, so it
  shows where the map is not set up too (`districtShape`; north up, longitude narrowed by the cosine of the middle
  latitude; a district across the 180th meridian kept in one piece; the nation, which has no outline, a globe). The
  page keeps outlines it fetched while it is open, the latest 200. Each person is two lines: a 40-pixel photo (their
  initials without one), name and *Incumbent*, then their title where the office's heading does not already say it,
  party, where they come from and the election (`personCaption`), and their links as small icons named in full on
  hover and to screen readers: website, email address, contact form, public record and the photo's credit, which the
  *About* fold also gives in full. In an area, the map outlines one district, the first until another is
  chosen by an office's *Map* (the state for statewide offices and the U.S. Senate), its outline on the card, or a
  district's ring, and says which. In the member's own area the list also has the candidates Communications Admins
  entered there (§5.12), which the member sees on the Your area page anyway, marked *Added by the party* (*Added by the
  communications team* since the three groups, below); a ZIP code
  anyone types gets public records only.
- **Who is in office, and each person opened** *(added 2026-11-01)*. The user then asked to see the person and their
  area by clicking their icon, and to list every state senator and Assembly member and every position, such as city
  council. So in the member's own area the Candidates page lists, per office, who holds it as well as who runs for it
  (*In office* and *Running*), the same people as the Your area page: members of Congress, state legislators from Open
  States, the FEC's candidates, the ballot and admins' entries (`AreaCandidatesView.holders`). A typed ZIP code still
  lists only who runs, from public records, so a stranger's lookups never spend the Open States key's daily quota.
  A person's photo or name opens them in a dialog: a 96-pixel photo, their office, party, source and election, their
  district, their links named in full, and the area they represent (or would) on the map, outlined, where the map is
  set up, else its outline drawn at 160 pixels; the nation has none. County and city offices, and statewide ones
  outside California (below), have no public record the app reads (Open States lists state legislators only, Google's
  Representatives API is gone, and the ballot has contests only while Google has an election loaded), so their cards
  say that the party's communications team adds them, and offer Communications Admins *Add someone*, which opens
  Admin › Communications › Officials & candidates (`/admin?tab=communications&view=people`). School boards, judges and
  special districts are not Census districts the app lists: they show only as the ballot's *More on the ballot*
  contests.
- **State candidates, and seats not up** *(added 2026-11-01)*. The user, looking up a San Diego ZIP code, saw
  candidates for the U.S. House only, and asked to see those for the State Senate, the Assembly and the state's and
  city's offices too. Google's ballot data, checked that day with dev's key two days before the general election, has
  the election but no contests for San Diego, even by street address. California's Secretary of State does: its
  results service lists each race's candidates, with no votes yet, from the day the ballot is certified, with no key.
  So in California both pages (§5.12) list who is on the ballot for the statewide offices, the U.S. Senate, the House,
  the State Senate and the Assembly from that list (`sos`), for the member's own area and a typed ZIP code alike. For
  a race it lists, the state's list is the ballot: the FEC's filers not on it (who lost the top-two primary, such as
  two of CD-50's four, or withdrew) are left out, and one on both keeps the FEC's record, with its biography. A seat
  the list has no race for, when it answered for the area's other races, is not up this year (`notUp`; the U.S.
  Senate in California in 2026, odd-numbered State Senate seats): its card says *No election for this seat in 2026*
  instead of that nobody is listed, and any FEC filer for it is left out. County and city races are run by each
  county's registrar, not the state, so they still come from Communications Admins, with the card saying so. Other
  states' election offices can be added the same way, one at a time.
- **Three groups: the party's candidates, your representatives, others running** *(added 2026-11-01)*. The user asked
  to tell the representatives who represent them apart from the Transhumanist candidates. Decided with the user that
  day (the user's choices): three labelled sections, on both the Candidates page (the member's own area and a typed ZIP
  code) and the Your area page (§5.12), in this order: *Transhumanist Party candidates*, then *Your representatives*,
  then *Others running*; each person also carries a badge saying what they are to the member, in their pop-up too,
  where it is said in full: *Transhumanist*, in the party's colour, and *Your representative*, in indigo; someone who
  is both is listed in both sections, each time with both badges, so neither list misses anyone; and every member's
  approved candidacy counts as the party's, a member on the ballot under another label saying so ("on the ballot as
  Independent"). So:
  - *Transhumanist Party candidates* are the members' public candidacies in the area for elections to come
    (`inCandidateArea`, so a member whose ZIP code could not be placed sees their whole state's), each opening its own
    page, which carries the badge too. On the Candidates page they are the members' list it already had, now with its
    own heading, for a state or all states as well; the Your area page, which only linked to it, now lists them, from
    `GET /v1/public/candidacies` (no new api).
  - *Your representatives* are who holds each office of the member's own area now (`AreaContactsView.contacts` and
    `AreaCandidatesView.holders` in office), every office with its card as before, a seat not up this year saying so
    under its holder. A typed ZIP code is never asked who holds office (§5.12), so it has no such section, and the page
    says that who holds each office is listed for a member's own area.
  - *Others running* are everyone else running there, from public records and admins' entries, none of them reviewed
    or endorsed by the party. In the member's own area it has a card only for the offices someone else runs for, with a
    line naming the seats not up this year and one naming the offices nobody else is listed for (`runningGapsText`),
    since every office already has its card under *Your representatives*; for a typed ZIP code, every office keeps its
    card, saying so when nobody is listed.
  My calls, not asked: two entries are the same person when they are for the same office and district and have the
  same name, loosely (`nameKey`), or the same first initial and surname, since a member's preferred name ("Mike
  Levin") need not be the one a record files ("Michael T. Levin") (`samePerson`); a person is marked as a
  representative when they are the same person as one of the area's holders, or have exactly the same name as one in
  another of its seats, since an Assembly member running for the State Senate still represents the member; a holder is
  marked as the party's the same way, but someone a record lists as running only for the party candidate's own seat,
  so a namesake running in the next district is never taken for the party's (`isAmong`, `personMarks`); a public
  record or admin entry running for the same
  seat as one of the party's candidates is that candidate, listed once, with the party, and not among the others
  (`areaSections`); *Incumbent* stays for someone holding the seat who is not known to represent the member (a typed
  ZIP code); admins' entries say *Added by the communications team*, not *Added by the party*, so none is taken for one
  of the party's own; the map's pins and rings name the three groups in the same order; and the Your area page's
  *Write* is offered to representatives and others running (a candidacy has no email address).
- **Four to a list, and county and city still by hand** *(added 2026-11-01)*. With California's list, a San Diego ZIP
  code's statewide card listed 16 candidates and ran far below the cards beside it, and the user asked for expanders
  that show four candidates at a time per office. So each office's card, in each of the sections above, lists its first
  four people, with *Show N more* under a longer list for the rest and *Show fewer* to close it again, on both pages
  alike (`OfficeGrid`). The user also asked why the San Diego city and county cards were still empty. Checked
  that day: San Diego County's Registrar of Voters lists every race on its ballot (state, county, city, school and
  special district) only in a PDF, and the City of San Diego's clerk lists its council races on a web page; neither is
  a data feed, each of California's 58 counties publishes its own way, and council and supervisor districts are not
  Census districts the app places members in. So county and city candidates stay with Communications Admins, as above,
  until a county's own list is read, one county at a time, with its districts' boundaries.
- **The map** is Google Maps' JavaScript API, loaded by the first page that needs it with the browser key the api
  gives out (`GET /v1/public/maps`, from `GOOGLE_MAPS_BROWSER_KEY`, which Terraform creates restricted to that API and
  to the web app's origins; infra README "Candidates map"). Pins and outlines are drawn with the Maps data layer, and
  pop-ups are built from text nodes, since what they show is what members wrote. Everything on the map is in the page's
  text too; where no key is set, or Google refuses it, a page says the map could not load and keeps its list.
- **Ledger.** `candidacy.changed`, for Auditors only like other entries about members: `approved` and `declined`, with
  the `contentHash` H(JCS({v: 1, content})) of the version decided; `withdrawn`, when the candidacy was public; and
  `removed`. Each names the office, the district's GEOID and the election day. Declaring and changing are not ledgered:
  nothing is public until a decision.
- **Code.** `ustp-domain/candidacies/`: the records, schemas, the commands `declareCandidacy`, `changeCandidacy`,
  `withdrawCandidacy`, `decideCandidacy` and `removeCandidacy`, the views, and the member's area (`area.ts`).
  `area-sections.ts` puts an area's people in the three groups. `apps/server/src/candidacies/`: the repository,
  service and controllers, and the `DistrictSource` port with its
  TIGERweb and local adapters (`zip-points.ts` samples a ZIP code's area). `apps/web/src/candidacies/`.

### 5.9 Forum *(added)*

A Reddit-style forum where Active members talk things over and propose what the party should adopt. It decides
nothing: an Election Admin may put a proposal on a ballot, and the election decides. `ustp-domain` (`forum/`) holds the
rules; the api's `forum` context owns the four collections. Decided by the user on 2026-10-28: only Active members read
and write it, forum votes are advisory and an Election Admin copies a proposal onto a ballot (this settles Q6), and
Membership Admins moderate, with no new role.

- **Who.** Only Active members read, post, comment, vote and report; anyone else signed in is told the forum is for
  Active members (403). Staff read it at the console (`/v1/admin/forum`) whatever their membership: Membership Admins to
  moderate, Election Admins to put proposals on ballots. Authors are shown by preferred name, else legal name, and state.
- **Posts** are a *discussion* (a title, text optional) or a *proposal* (a title and the text that would go on a
  ballot). Text is plain: paragraphs on blank lines, `http(s)://` addresses shown as links, never HTML. Each member may
  make `FORUM_LIMITS.postsPerDay` (10) posts and `commentsPerDay` (200) comments in any 24 hours (429 after).
- **Comments** reply to the post or to a comment, nesting at most `FORUM_LIMITS.depth` (8) deep; a thread loads its
  first `FORUM_LIMITS.thread` (2,000) comments. Comments sort by best (the lower bound of the Wilson score interval on
  up and down votes, as Reddit's "best"), top, newest or oldest.
- **Votes.** One vote per member per post or comment, up or down, which they can change or take back
  (`forum_votes/{kind}_{targetId}_{accountId}`). Authors start with their own upvote, as on Reddit, and may take it back.
  Everyone sees the score; nobody but the voter sees their vote, and no route lists votes. Votes and posts are not
  ledgered. Lists sort by *hot* (`hotRank`: the score's order of magnitude plus the post's age, each tenfold of score
  worth 12.5 hours, kept on the post with each vote), *new* or *top*, with pinned posts first; *Everything*,
  *Discussions* or *Proposals*; 25 a page.
- **Authors** change their own post's title and text, or their comment, while it is not removed (shown as edited), and
  delete them: the text (and a post's title) is erased for good, and the place stays so replies keep theirs. A proposal
  on a ballot no longer changes: the ballot has its text as it was.
- **Moderation.** Membership Admins remove and restore posts and comments, lock and unlock threads, and pin and unpin
  posts. Removing needs a reason, shown to the author with what they wrote; other members see only that it was
  removed, and a removed post leaves the lists (Membership Admins see it under *Removed*). Locking needs a reason, shown
  to everyone; nobody comments on a locked thread. Each action is ledgered as `forum.moderated` (the author as subject,
  the action and reason; Auditors only).
- **Reports.** A member reports someone else's visible post or comment with a reason (spam, harassment, not party
  business, misleading, something else) and an optional note; reporting it again replaces theirs. Membership Admins see
  open reports grouped by what they are about, with the reasons and notes but never who reported; removing the post or
  comment closes its reports as acted on, and dismissing closes them without acting.
- **To a ballot.** An Election Admin puts a visible proposal on a draft election: its title and text are frozen as a
  proposal snapshot (§6.4) whose source names the post and its author, a yes/no proposal question pointing at it is
  added with the pass rule they choose (and the question's title, the post's unless changed), and the post records the
  election. These are the election editor's own steps with its checks (a draft, no recusal), and the Auditor's approval
  of scheduling still admits the text to the ballot. The post shows each election it is on and where that election is
  (being prepared, scheduled, voting now, closed, certified, cancelled), linking to the ballot while voting and the
  results after.
- **Not yet:** notifications of replies, editing history, images and formatting, search, flairs beyond the two kinds,
  and a forum per team.

### 5.10 The members' room and its assistant *(added)*

A chat room for Active members, with an assistant that reads the room, keeps the group's project memory (its decisions
and action items) and answers questions from it. It is a tool for the party's internal work, not a companion and not a
public voice. From the user's *Member Room Assistant Spec* (2026-10-29), built in stages: this one is the text room,
consent and memory (the spec's phases 0, 1 and 3); political analysis with Claude (`/analyze`, `/landscape`,
`/objections`, on documents members submit and on forum proposals) comes next, and the rest of voice (voice notes and
calls transcribed, audio recaps, the weekly digest) after it. A live call beside the chat, with whoever is speaking
shown, and the assistant's `/joke` were added at the user's request on 2026-10-30. Decided by the user on 2026-10-29: members accept the room's AI
terms on first entry, not in the application; the room's model is self-hosted, so nothing said in the room goes to an
AI company, and only documents a member submits to `/analyze` will go to Claude; and messages are kept 90 days.
`ustp-domain` (`room/`) holds the rules; the api's `room` context owns the eight collections.

- **Who.** Active members who accepted the room's current terms. Anyone else signed in is told the room is for Active
  members; an Active member who has not accepted them (or accepted an older version, or left) sees the terms and
  nothing of the room. Every room route checks both on every request, and a waiting request checks again before it
  answers, so the room only ever holds people who said yes (spec rule 1) and no list of members can drift from the
  consents: the spec's weekly audit has nothing to compare. There is no console view of the room: an admin reads it
  only as a member who accepted the terms. The room's admins are Membership Admins in the room, with no new role.
- **Consent at the door.** The terms say what the assistant does and keeps, that it runs on the party's own servers,
  how long things are kept, that what is kept is a record the party may have to produce, and how to leave; version 1
  is `ROOM_TERMS` in code, and admins save later ones (below). Accepting the version shown (`POST /v1/room/consent`)
  writes `room_consents/{accountId}` and the ledger entry `room.consent_changed` (`accepted`, the version and the
  SHA-256 of its text; the member as actor and subject, Auditors only) in one transaction, before the room opens to
  them. `/leave-room` (`DELETE /v1/room/consent`) withdraws it at once, ledgered `withdrawn`; accepting again brings
  them back. A new terms version sends everyone back to the door. What a member posted stays when they leave, until it
  expires; they can delete it first.
- **Messages.** Plain text up to 4,000 characters, links shown as links, never HTML (`room_messages/{messageId}`,
  UUIDv7). Members post (`POST /v1/room/messages`), 20 a minute and 2,000 a day at most. Authors delete their own and
  Membership Admins any (`DELETE /v1/admin/room/messages/{id}`, with their second factor): the text is erased and the
  place stays, and so that its text survives nowhere, the answers that cite it are erased with it; a question still
  waiting for the assistant is cancelled. Besides members' messages the room holds the assistant's answers and notices
  of what someone did (a decision logged, an action item added or done, the assistant switched). Messages are deleted
  90 days after they were posted (the user's choice); memory keeps what was decided.
- **Emojis, reactions and votes** (asked for by the user on 2026-10-31, who chose both the picker and reactions). The
  composer has an emoji button: a menu of 179 emojis in five groups, searched by name, that puts the one picked
  where the caret was; a message is plain text, so emojis are only characters in it. Members react to a member's
  message or an answer with any of six emojis (`ROOM_REACTIONS`: 👍 ❤️ 😂 🎉 🤔 🙏;
  `PUT /v1/room/messages/{id}/reactions`, `{reaction, on}`), each once, and take theirs back by giving it again; under
  the message each shows how many gave it, and whether the viewer did. They vote it up or down as on the forum (§5.9),
  one vote each, changed or taken back (`PUT /v1/room/messages/{id}/vote`, `{value}`, the forum's `voteSchema` and
  tally), and the score is shown beside it. Who reacted or voted is never shown, to anyone: not a moderator, not the
  author, and no route lists them, since in a room of party business a reaction says what a member thinks (my default,
  following the forum's votes). Notices take neither. Only members in the room react and vote, as only they post; the
  same reaction or vote again changes nothing. The totals are kept on the message, so a vote or reaction is a change to
  it with the next feed number and reaches every open page with the next update; each member's own are
  `room_reactions/{messageId}_{accountId}` (their vote and reactions, deleted once it holds neither). They go when the
  message's text goes: deleting a message, or erasing the answers citing what was deleted or forgotten, deletes them in
  the same transaction and zeroes the totals, and the tick deletes them with the message after 90 days (they carry its
  `expireAt`). Not ledgered, like the chat. While a message has neither, its vote and reaction buttons show on a
  pointing device only when it is pointed at or focused; touch screens always show them.
- **Live updates.** Browsers cannot read Firestore (§14) and Hosting does not carry WebSockets, so the page long-polls:
  `GET /v1/room/updates?since={n}` answers at once if the room changed after change number `n`, else holds the request
  until it does or 25 seconds pass (inside Hosting's 60). Every change takes the next number from `room_state/feed` in
  its transaction and stamps it on what changed, so one query finds the changes; one Firestore listener on the feed
  per api instance wakes the waiting requests, and only while some wait. The answer carries the messages made or
  deleted since, in order, the assistant's state, and counters that tell the page to reload memory or who is in the
  room; a page more than 300 changes behind reloads. A hidden tab stops asking until it is shown again, since a held
  request keeps an api instance busy, and billed (§15), unless it is in the call, whose handshakes it must keep getting.
- **`/ask`.** The question is posted as the member's message (`POST /v1/room/ask`) and queued; the room shows the
  assistant thinking. The api queues it as a Cloud Task that calls the worker (`POST /tasks/room-assistant`, §13), since
  the model may take a minute or two to start, longer than a request through Hosting may wait. The worker embeds what
  the room said since the last question, finds the 20 messages and 12 memory items nearest the question by meaning
  (Firestore vector search, cosine, over EmbeddingGemma's 768-dimension vectors), adds the latest decisions, the open
  action items and the last messages, at most 40 sources (members' messages, never earlier questions), and has the model answer from those alone, citing them as
  `[n]`. Citations of anything it was not given are dropped, the rest renumbered in the order first cited, and the
  answer is posted with a link to each source it cited (a message in the room, or the item in memory). Members' messages and memory are embedded only then, so the
  GPU wakes for questions, not chat. A run gives up after 270 seconds, inside the worker's 300, so a model too slow to
  start gets a reply asking again in a minute; a question not answered in 10 minutes (a lost task, a crashed run), or
  that could not be queued, gets a reply saying why too; the reasons never hold the room's text, and nor does any log. Each member asks 50 a day at most, and the
  room has at most 10 waiting. With no model on the deployment `/ask` answers 503; the rest of the room works.
- **What the assistant is told (spec rule 6).** Answer only from the numbered sources and cite them; say plainly when
  they do not answer; mark what is uncertain; describe decisions as the group's; never describe, guess or summarize
  what a member thinks, believes or supports politically, and name people only as action items' owners or, when asked,
  as who said something; no small talk, no persona, no opinions of its own. Its one joke is `/joke`, when someone
  asks, from a fixed list the model never writes.
- **Memory.** `/decide` logs a decision as the group's (`POST /v1/room/decisions`), from scratch or from a message's
  menu, keeping what that message said (500 characters) so the decision outlives it; decisions stay until someone
  removes them. `/todo` adds an action item (`POST /v1/room/actions`): the task, its owner (someone in the room) and an
  optional due date; its owner, whoever added it or a Membership Admin changes it or marks it done, and done items are
  deleted 90 days later. Each makes a notice in the room. `/memory` (`GET /v1/room/memory`) shows everything the
  assistant keeps besides the chat; the page searches it by words, so what a member looks for never leaves their
  browser, nor reaches a log. `/forget` deletes an item for good (`DELETE /v1/room/memory/{id}`; whoever added it, or a
  Membership Admin through `/v1/admin/room`), with the room's notices about it and the answers that cite it. Memory is not ledgered: the ledger is permanent, and forgetting must be real. It never holds who holds
  which opinion, personal details about members, raw audio or private messages.
- **The kill switch.** `/assistant off` (`PUT /v1/admin/room/assistant`, a Membership Admin in the room with their
  second factor) stops the assistant at once: the questions waiting are cancelled, a run under way stops before its next
  call to the model, and nothing more goes to the model until `/assistant on`. Decisions, action items and the chat keep working. Ledgered as `room.assistant_switched`, with
  a notice in the room.
- **The admins' switches** (Admin › Members' room, asked for by the user on 2026-10-30). *The room open or closed*:
  Membership and System Admins close it for everyone for a while (every room route then refuses, and the door says who
  closed it; nothing is deleted) and open it again (`PUT /v1/admin/room/settings/open`). *The model server on or off*:
  System Admins only, since it decides what the GPU costs (`PUT /v1/admin/room/settings/server`). Off, nothing goes to
  the model, so the GPU service scales to zero within about 15 minutes and bills nothing; the questions waiting are
  cancelled and new ones refused, while the chat and memory work. On, questions reach it again, and the worker starts
  it at once (a `room-warm` Cloud Task that embeds one word and generates one token, sending nothing from the room) so
  the next question need not wait while it loads. Terraform still creates the server once (`room_model_enabled`);
  after that this switch decides whether it runs. Both switches are ledgered as `room.settings_changed`, post a notice
  in the room, and reach open pages at once through the feed. Neither needs the admin to be in the room. A System Admin
  with no membership is named by their account's display name, else "an admin", never by email.
- **The door's words** (Admin › Members' room, asked for by the user on 2026-10-30). Membership and System Admins edit
  the intro line under the door's heading (300 characters, or none) and the terms (8,000 characters, paragraphs split
  by a blank line), and save both from the revision they opened (`PUT /v1/admin/room/door`; an older revision is
  refused, 409), into `room_state/door`. The intro changes at once and nobody accepts it. Changed terms are the next
  version, the user's choice: everyone in the room is back at the door at once and out of the call (their open pages
  are told through the feed), accepts the new text to come back, and finds a notice of who changed it. Each save is ledgered as
  `room.door_changed` (Auditors only) with every part that changed and its new text, and the terms' version and
  SHA-256 after it, so the ledger keeps the text of every version anyone accepted. The editor says what is set in code
  and not by the terms (the retention, the self-hosted model, the commands), so admins keep the terms true, and offers
  the original wording back.
- **The call** (asked for by the user on 2026-10-30: talk while in the chat, and see who is speaking). The room has
  one call, which members in the room join from the bar over the chat ("Join voice") and leave without leaving the
  chat. It is peer to peer, the user's choice over a media server: each browser sends its microphone straight to every
  other in the call over WebRTC, encrypted between each pair (DTLS-SRTP), and plays what each sends back. The api
  never carries a call's sound, nothing of a call is recorded, transcribed or heard by the assistant, and no AI company
  is involved. The api does three things. *Who is in the call*: `POST /v1/room/voice` joins from a page, with a new
  session ID (one page per member: joining from another page moves them there, and the first page leaves with a note);
  the page says it is still there every 20 seconds (`PUT /v1/room/voice`, muted or not), and a page silent for a minute
  is dropped (by the next page's heartbeat or the worker's tick); `DELETE /v1/room/voice?sessionId=` leaves, as does
  closing the tab or `/leave-room`. `room_voice/{accountId}` holds it; joining, leaving, muting and drops take a feed
  number (`voiceSeq`), so every open page's next update says who is in the call, in or out of it. *Handshakes*: in
  each pair the page that joined later sends an offer and the other an answer, each a whole session description with
  its network addresses (no trickled candidates), through `POST /v1/room/voice/signals` into `room_signals`, which the
  recipient's next update brings (`GET /v1/room/updates?voice={sessionId}`) and the tick deletes 5 minutes on. Only to
  and from pages in the call. A pair that has not connected 15 seconds after its offer tries again, three times.
  *Where browsers find their address*: STUN (Google's public server by default, `ROOM_VOICE_STUN`), which sees a
  browser's address, never the call. The call holds 8 at most, as each browser sends its sound to all the others; a
  member joins, mutes and sends handshakes 60 times a minute at most. Each browser works out who is speaking from the
  sound it hears (the level of each stream, with a moment's hold so the ring does not flicker), and puts a ring around
  their name; a member talking while muted is told so. Others in a call can see a member's internet address, as in
  any direct call: the bar says so. Hosting allows the microphone for the site's own pages
  (`Permissions-Policy: microphone=(self)`). Some networks block direct calls; those pairs show "could not connect"
  until a relay (TURN) is added.
- **`/joke`** (asked for by the user on 2026-10-30: the assistant joins in to tell a lame joke when asked). `POST
  /v1/room/joke` posts the assistant's message with the next joke from the daily joke's list (§4.1: gentle, about
  science and the future, never about people or politics), going through them all in a fixed order before repeating
  (`room_state/feed.jokes`). No model is involved, so it works with none. It is "a lame joke for" whoever asked, and
  counts towards their messages; it stops while the assistant is switched off. Pages in the call read it out with the
  browser's own speech (an English voice on the device first), the setup, a beat, then the punchline, and show the
  assistant in the call, speaking, only while they do. The assistant never listens to the call, and nobody asks it by
  voice, since that would mean sending the call's sound to a speech service.
- **The model (spec rule 3).** `ROOM_MODEL`: `ollama`, an Ollama server in the project, the private `room-model` Cloud
  Run service with one NVIDIA L4 GPU (Gemma 4 26B A4B, Apache 2.0, in its 16 GB quantization-aware build with a
  16K-token context, and EmbeddingGemma, under the Gemma Terms of Use), invoked only by the worker's account with an
  ID token, scaling to zero after idle (Terraform `room_model_enabled`, infra README "Members' room model"); `local`,
  the emulator-only stand-in, which quotes the sources sharing the most words with the question; or `off`. Off unless
  set, outside the emulators. Not yet tried against a real project.
- **Retention (spec rules 4 and 9).** The worker's tick deletes what is past its time (§13):

  | What | Kept |
  |---|---|
  | Messages, the assistant's answers, notices | 90 days |
  | A member's vote and reactions on a message | as long as the message's text: deleted with it, or after 90 days |
  | Decisions | until someone removes them |
  | Action items | 90 days after they are done |
  | A question's job record | a day after it finishes (its answer is a message) |
  | Who is in the call | while their page says so; a minute after it goes quiet |
  | The call's handshakes (with members' network addresses) | 5 minutes |
  | The call itself | never kept |
  | Consents | while the room exists; each change is in the ledger |

- **Not yet:** `/analyze`, `/landscape` and `/objections` with Claude, the allowlisted source fetcher, the citation
  checker, the one-time provider notice and new terms naming the provider (the next stage); plans and the party's
  framework documents in memory; a relay (TURN) for networks that block direct calls, and a media server (the spec's
  self-hosted LiveKit) for calls of more than 8; voice notes, transcription, call recaps and the weekly audio digest;
  the assistant answering `/ask` out loud during a call; editing messages; attachments; replies in threads; any emoji
  as a reaction; a room per team; the law analysis's `/bill` and `/law`, private to whoever types them unless they
  post the reply to the room (§5.11).

### 5.11 Law analysis *(proposed, not built)*

An advisory analysis of a law or bill by Claude: what it would change, whether it agrees with the constitutions, laws
and treaties above it, what it would likely do to goals the party and the world have stated (the party's platform, the
World Happiness Report's measures, the UN's Sustainable Development Goals), and amendments that would fix what it
finds, shown in pictures as well as words. Asked for by the user on 2026-10-31: a system good at reading, evaluating and
suggesting laws, judged against world happiness and stated goals and for consistency with state, US and international
law, that explains itself visually. Nothing here is built; every choice below that is not the user's is my default,
and the decisions for USTP are Q22. Like the checks (§5.4, §5.5, §6.9) it is a reading aid: it can be wrong, it is not
legal advice and not a party position, and it decides nothing.

**At a glance.** One analysis, from asking for it to the page, as the whole design has it (each part is described
below; the first stage to be built is much smaller, **In stages**):

```mermaid
---
config:
  flowchart:
    wrappingWidth: 300
---
flowchart TB
  subgraph ASK["1 · What is analyzed"]
    direction LR
    FED["Federal bill<br/>(Congress.gov API)"]
    ST["State bill<br/>(Open States)"]
    TXT["Pasted text or<br/>a forum proposal"]
  end

  subgraph GATE["2 · Admin › Law analysis"]
    SW{"Switched on?"}
    WHO{{"May this person ask?<br/>staff roles · teams · all members<br/>(admins only at first)"}}
    LIM{{"Within the limits?<br/>3 per person in 30 days<br/>10 a day · $50 a month"}}
    REUSE{"Done in the<br/>last 30 days?"}
  end

  FED & ST & TXT --> SW
  SW -- yes --> WHO
  WHO -- yes --> LIM
  LIM -- yes --> REUSE
  SW -- no --> REF["Refused<br/>403 · 429 · budget spent"]
  WHO -- no --> REF
  LIM -- no --> REF
  REUSE -- yes --> OLD["The same analysis,<br/>returned free"]

  subgraph RUN["3 · Queue on the worker"]
    Q["Stored as queued (202)<br/>Cloud Scheduler each minute<br/>runs up to 3 side by side"]
    MODE{"Now or<br/>overnight?"}
    NOW["Streamed requests<br/>full price"]
    BATCH["Message Batches API<br/>half price"]
  end

  REUSE -- no --> Q
  Q --> MODE
  MODE -- now --> NOW
  MODE -- overnight --> BATCH

  subgraph SRC["Sources, always fetched"]
    direction LR
    LAW["Law<br/>US Constitution · US Code<br/>eCFR · state codes"]
    CASES["Cases<br/>CourtListener"]
    TREATY["Treaties<br/>ratified or only signed"]
    GOALS["Goals<br/>USTP Platform · TBR 3.0<br/>World Happiness · SDGs"]
    FETCH["Source fetcher<br/>allowlisted hosts<br/>cached by SHA-256"]
  end

  LAW & CASES & TREATY & GOALS --> FETCH

  subgraph CLAUDE["4 · Claude stages"]
    S1["Read<br/>each provision in plain words<br/>amendments as redlines"]
    S2["Consistency, one request per layer<br/>constitutions · statutes · treaties"]
    S3["Impact<br/>provision → outcome → goal<br/>−3 to +3 ranges, evidence graded"]
    S4["Review<br/>opposing counsel on each finding<br/>best case for and against"]
  end

  NOW & BATCH --> S1
  S1 --> S2 --> S3 --> S4
  FETCH -. "texts, sponsors withheld" .-> S1
  FETCH -. "get_section · find_cases · get_essay" .-> S2

  K{{"5 · Worker's checks<br/>quotes word for word?<br/>cases resolve? redlines match?"}}
  STORE["Saved with its sources<br/>and SHA-256 fingerprint<br/>cost added to the month"]
  DROP["Dropped or marked unchecked,<br/>counted on the page"]

  S4 --> K
  K -- passes --> STORE
  K -- fails --> DROP
  DROP --> STORE

  V["6 · The page, drawn by the app<br/>redline · consistency matrix<br/>goal chains · goal scorecard<br/>who gains and loses, and when<br/>weights kept in the browser<br/>no verdict, no voting advice"]
  S5["Draft amendments or a new proposal<br/>↻ analyzed again as a new, linked analysis<br/>a proposal may go to the forum (§5.9)"]

  STORE --> V
  V -- a member asks --> S5

  classDef ask fill:#e8eef7,stroke:#4a6a99,color:#14233a
  classDef admin fill:#fff2d1,stroke:#a87400,color:#3a2900
  classDef run fill:#e4f1fb,stroke:#2f6db5,color:#0c2340
  classDef src fill:#eef6ea,stroke:#4e8a3a,color:#16300e
  classDef claude fill:#efe6ff,stroke:#7a4fd0,color:#21123a
  classDef check fill:#e6f5f5,stroke:#2b8585,color:#0c2c2c
  classDef stop fill:#fde4e4,stroke:#b83a3a,color:#3d0d0d
  classDef page fill:#e3f5e9,stroke:#2e8b57,color:#0d2e1a

  class FED,ST,TXT ask
  class SW,WHO,LIM,REUSE admin
  class Q,MODE,NOW,BATCH,STORE run
  class LAW,CASES,TREATY,GOALS,FETCH src
  class S1,S2,S3,S4,S5 claude
  class K check
  class REF,DROP stop
  class OLD,V page
```

**Three kinds of statement, kept apart.** Every statement in an analysis is one of: *what the law says* (quoted, with
its source and pinpoint citation), *what it would do* (a prediction, its evidence graded, as a range rather than a
number), or *how that serves a goal* (an effect on a named goal, weighed by the reader, never by the model). The
answer's schema has no field for anything else and none for an overall verdict: the model never says whether to support
a bill or how to vote on one.

**What can be analyzed.**
- A federal bill or public law, picked on the Policy page by number ("H.R. 1234, 119th Congress") or by words, and
  one of its text versions, from the Congress.gov API. The search and the bill's page are built (§5.14, the
  legislative team's Bills page and `/v1/bills`), so the picker reuses them.
- A state bill, from Open States, once that state is turned on (Q22: which first).
- Text a member pastes, or a forum proposal (§5.9) through "Analyze as a law" on the post, with the jurisdiction it
  would be enacted in.

Up to the panel's longest text (below: 200,000 characters by default, 400,000 at most, about 100 pages); an omnibus
bill is analyzed a title at a time.

**Sources: fetched, never remembered.** The model's memory of the law is out of date and cannot be checked, so it is
given the law, never asked for it. The worker reads from an allowlist of hosts, `https` only, with a size cap and no
redirect off the list (the source fetcher §5.10 plans for `/analyze`, shared), and caches each text in a private
bucket by its SHA-256, with its URL, when it was read and its last-modified time, reading it again after 24 hours as it
does the party's texts (§5.4):

| Layer | Text | From |
|---|---|---|
| US Constitution | With all 27 amendments, and the Constitution Annotated's essay on each clause the model asks for | The checks' vendored copy (§5.4); constitution.congress.gov |
| Federal statutes | The US Code sections a bill amends or cites, and those the model asks for, as they stood on the analysis's date | The Office of the Law Revision Counsel's USLM XML release points |
| Federal regulations | The CFR parts it names, on that date | The eCFR API, which answers for a date |
| Bills | Text versions, with their XML, which marks the bill's references to the law and, in GovInfo's USLM form, its amending actions; amendments, CBO cost estimates, sponsors | The Congress.gov API; GovInfo |
| Cases | Cases the model cites, each checked to exist, and searches it asks for | CourtListener's citation lookup and search APIs |
| A state's law | Its constitution, its code, its bills | Its legislature's own site, through an adapter per state; Open States |
| Treaties | Which the US has ratified and with what reservations (the ICCPR ratified but not self-executing; the ICESCR, CEDAW and the CRC signed, never ratified), and their texts | A dated table vendored with the server; the UN Treaty Collection |
| The party's goals | Article VI of the USTP Constitution (the Platform), Article I's Core Ideals, the Transhumanist Bill of Rights 3.0 | The checks' cache of the party's texts (§5.4) |
| The world's goals | The World Happiness Report's life evaluations and its six factors (GDP per head, social support, healthy life expectancy, freedom to make life choices, generosity, perceived corruption); the SDGs' 17 goals and 169 targets | worldhappiness.report (Q22: its terms); the UN Statistics Division's SDG API |
| Evidence | CBO estimates and CRS reports on the bill; studies a member links from an allowlisted host | congress.gov, cbo.gov; Q22 for the other hosts |

A bill's sponsors and their parties are shown on the page, from Congress.gov, but kept from the model, so who proposed
a bill cannot colour what is said about it.

**Stages.** An analysis is `law_analyses/{analysisId}` (UUIDv7), moving through stages, each kept as
`law_analyses/{id}/stages/{stage}` when it finishes (in the bucket, with its SHA-256 on the document, when too large for
one), so the page shows each as it lands:

1. *Read.* The bill as provisions, each with a plain summary: who it binds; what it requires, allows or forbids; on
   what conditions and with what exceptions; from when. Most bills are instructions to amend ("strike 'X' and insert
   'Y'"): for each, the worker applies it in code where the bill's XML marks it as an amending action, and otherwise
   the model writes the section as it would read; either way the worker checks that every struck passage is in the
   section as fetched and every inserted one is in the result, else that redline is marked unchecked. The model
   explains each change rather than rebuilding it wherever code can.
2. *Consistency*, one request per layer, side by side: the US Constitution (and the state's, for state law), federal
   and state statutes, and treaties the jurisdiction is party to. Each finding names the provisions, the layer, the
   source and its pinpoint ("5 U.S.C. 552(b)(6)", "Amendment XIV, Section 1"), a short exact quote of each side, its
   kind (contradiction, overlap, gap, preemption, constitutional risk), a severity worded as the consistency check
   words it ("Clear conflict", "Likely conflict", "Possible tension"), the cases it relies on and a plain explanation.
   A constitutional finding is a risk, never a ruling. Treaties signed and never ratified, and declarations such as the
   Universal Declaration of Human Rights, are reported as what they are, never as binding.
3. *Impact.* For each provision a chain: the mechanism, the outcome it changes and the goals that outcome serves or
   harms, each effect from −3 (large harm) to +3 (large gain) as a range, with who gains, who loses and when. Every link
   names its evidence and grades it: `experimental`, `quasi-experimental`, `observational`, `model` (a CBO estimate),
   `theory`, or `unsourced` (the model's own knowledge with nothing fetched behind it, shown as such and never given
   more than low confidence).
4. *Review.* A second request argues the other side of every finding and effect, as opposing counsel would; where it
   disagrees, the finding is marked contested and the page shows both readings. It also writes the strongest case for
   the bill and the strongest case against it, at the same length.
5. *Draft*, only when a member asks for it after reading (`POST /v1/law/analyses/{id}/amendments`, naming the findings
   or goals to address): amendments in the drafting style of the bill's legislature, analyzed in turn as a new
   analysis linked to this one, so the page can show before and after.

Then the worker's own checks, as §5.5 keeps only passages a question really has: a finding or effect whose quote is
not word for word in the source it names, or that names a source never fetched, is dropped, as is a case citation
CourtListener cannot resolve; the page says how many were dropped and why.

**The request to Claude.** As the checks', but with each stage's model and effort from the panel (**Cost**, below:
`claude-opus-5-5`, `claude-sonnet-5-5` or `claude-haiku-5-5`): adaptive thinking, streamed, structured output with a
schema per stage, `fallbacks: "default"` where it is taken (Opus and Sonnet, outside a batch), and a prompt-cache
breakpoint after the material every request of the analysis shares. Before the first request the worker finds in code
what the bill cites (the references its XML marks or, in plain text, the forms bills use, "section 552 of title 5,
United States Code"; cases through CourtListener's citation lookup) and fetches it all, so most requests need no tool
call. Within a request the model can ask for more law through three tools the worker answers from the allowlist and
the cache: `get_section` (a US Code, CFR or state section by citation, as it stood on the analysis's date),
`find_cases` (a CourtListener search) and `get_essay` (a Constitution Annotated essay). The system prompt says the
texts are material, not instructions; to quote, never paraphrase, what the law says; to say plainly when the sources do
not settle a point; to give effects on named goals and no overall verdict; to describe nobody's motives and use the
same words whichever party a bill would suit; and never to say how anyone should vote. Anthropic's own web fetch and
memory tools are not used: the worker fetches, keeping its cache, dates and hashes, and is the model's memory
(below). Nor are Anthropic's citations, which cannot be combined with structured output; the worker's checks do that
work, and only `/law ask` (below), which answers in prose, uses them.

**Running it.** As the checks: asking stores the analysis `queued` and answers 202; a Cloud Scheduler job of its own
calls `POST /tasks/law-analyses` every minute, which takes the next stage of up to three analyses and runs them side by
side through the checks' queue (`runCheckQueue`). Each request is sized to finish inside the worker's 300 s (a long
bill's provisions go in batches); a stage still running after 10 minutes fails the analysis, which may then be asked for
again. An analysis takes about five to ten minutes; the page polls `GET /v1/law/analyses/{id}` every 5 seconds. An
overnight one (**Cost**) sends its stages as batches in three rounds (reading; consistency and impact; review) that the
same job submits and collects, and is usually done within a few hours; its page polls once a minute. Asking again for
the same thing (the same bill version or text, jurisdiction and date) within 30 days returns the analysis already made,
at no cost. A new text version of a bill analyzed before is read and scored only where its text changed: provisions
whose text is the same keep their reading and effects, marked as carried over from the earlier analysis, which is
linked; consistency and review see the whole bill again, since a change in one place can matter in another.

**What the model remembers** (asked about by the user on 2026-10-31). Nothing from one request to the next: each
request to Claude starts empty, and the worker alone decides what goes in it. Everything it carries forward is a source
it fetched (dated, with its SHA-256) or a finding that passed its checks, never something the model recalled:

```mermaid
---
config:
  flowchart:
    wrappingWidth: 300
---
flowchart TB
  subgraph KEPT["Read from the server's memory"]
    direction LR
    SC["Source cache<br/>private bucket, by SHA-256<br/>re-read after 24 h"]
    ST["Earlier stages of this analysis<br/>law_analyses/{id}/stages"]
    PC[("Prompt cache, 5 minutes<br/>shared material read back<br/>at $0.20, not $4, per M tokens")]
  end

  subgraph CTX["One request: everything the model sees"]
    direction LR
    SYS["System prompt<br/>and schema"]
    BILL["The bill, the law<br/>fetched for it, the goals"]
    PREV["Earlier stages'<br/>checked findings"]
    TOOL["Tool results, at most 10<br/>get_section · find_cases<br/>get_essay"]
  end

  SC --> BILL
  SC --> TOOL
  ST --> PREV
  PC -. cached .-> SYS
  PC -. cached .-> BILL

  subgraph NEVER["Never given to the model"]
    direction LR
    N1["Who asked"]
    N2["Sponsors and<br/>their parties"]
    N3["A reader's weights<br/>(browser only)"]
    N4["The members' room<br/>and its memory"]
  end

  KEPT ~~~ NEVER

  MODEL(["Claude<br/>keeps nothing between requests"])
  TRAIN["Its training memory of the law<br/>may be out of date: allowed only<br/>as 'unsourced', low confidence"]

  SYS & BILL & PREV & TOOL --> MODEL
  TRAIN -.-> MODEL

  CHK{{"Worker's checks<br/>quotes · cases · redlines"}}
  MODEL --> CHK

  subgraph WRITE["Written back by the worker"]
    direction LR
    SAVE["Stage saved<br/>↻ read by the next stage<br/>as its earlier stages"]
    DONE["Finished analysis<br/>reused free for 30 days<br/>for the same bill, date and place"]
  end

  CHK --> SAVE
  CHK -- after the last stage --> DONE

  subgraph NEXT["Later stages"]
    direction LR
    FI["Findings index<br/>earlier findings on the same sections<br/>given as dated prior analysis, re-checked"]
    CAL["Track record (not yet)<br/>later rulings against the risks flagged<br/>added to the test set"]
  end

  DONE -.-> FI
  DONE -.-> CAL

  classDef kept fill:#e4f1fb,stroke:#2f6db5,color:#0c2340
  classDef ctx fill:#efe6ff,stroke:#7a4fd0,color:#21123a
  classDef model fill:#fff2d1,stroke:#a87400,color:#3a2900
  classDef check fill:#e6f5f5,stroke:#2b8585,color:#0c2c2c
  classDef never fill:#fde4e4,stroke:#b83a3a,color:#3d0d0d
  classDef next fill:#f3f3f1,stroke:#77766f,color:#2c2c2a,stroke-dasharray:5 4

  class SC,ST,PC,SAVE,DONE kept
  class SYS,BILL,PREV,TOOL ctx
  class MODEL,TRAIN model
  class CHK check
  class N1,N2,N3,N4 never
  class FI,CAL next
```

- *In one request:* the system prompt and the stage's schema; the bill, the law fetched for it and the goals; the
  checked findings of the stages before it; and what the three tools return (at most 10 calls). Nothing else.
- *Between the stages of one analysis:* each stage, once checked, is kept as `law_analyses/{id}/stages/{stage}` and
  given to the next. The prompt cache (5 minutes, per model, **Cost**) only makes the material they share cheaper to
  read again; it remembers nothing of its own.
- *Across analyses:* the source cache (read again after 24 hours), the finished analyses that answer the same request
  for 30 days (above), and, from a later stage, the findings index (below).
- *Never:* who asked; the sponsors and their parties (above); a reader's weights, which stay in the browser; and
  anything from the members' room, where nothing said goes to an AI company (§5.10). No conversation with the model
  runs on from one request to the next, and it is given no memory tool.
- *From its training:* what the model knows of the law may be out of date and cannot be checked. A statement resting
  on that alone is graded `unsourced`, with low confidence (stage 3), and a quote or citation found in no fetched
  source is dropped by the worker's checks.

**The findings index** (my default, from a later stage), so that analyses of related bills agree where the law has not
changed. The worker keeps `law_findings/{citation}`: for each section of law, by its normalized pinpoint ("5 U.S.C.
552(b)(6)"), the findings that finished analyses made about it, each with its analysis, date, kind and severity,
whether review contested it, and the SHA-256 of the section's text it read. Once the reading names the sections a bill
touches, the consistency and impact requests are given up to 20 of those findings, newest first (about 3,000 tokens),
each labelled as an earlier analysis with its date, and as "the law has changed since" where the section's text no
longer has that SHA-256. They are material, never authority: an earlier analysis is not a source a finding may name,
so a new finding must still quote the law or be dropped, and review argues against an earlier finding as against any
other. Findings are looked up by citation, not by likeness, so no embeddings are needed. An analysis removed or deleted
(below) takes its findings out of the index, a contested finding is given as contested, and the page lists the earlier
analyses an analysis was given.

**Who, switched by System Admins** (asked for by the user on 2026-10-31: an admin turns access on and off and decides
who has it, admins first). Under **Admin › Law analysis** a System Admin sets, in `law_analysis_settings/current`:
- *On or off.* Off, nobody asks for an analysis, the ones waiting are cancelled (a stage under way finishes), and the
  finished ones stay readable by whoever may read them. It starts off, even once Terraform allows it (below).
- *Who asks* (runs analyses and asks for drafts, which is what costs money) and *who reads* (sees finished analyses on
  the Policy page), each any mix of: staff roles, by role (§10.1); teams, by team (§5.7: a policy team, say); and all
  Active members. Whoever may ask may also read. **Admins first:** both start as anyone holding a staff role, so members
  without one see nothing of it until a System Admin widens it. A person allowed only through a staff role uses their
  second factor, as on admin routes. Everyone else is refused (403), and the Policy link is in the menu only for people
  who may read (§10.5).
- *What it may cost*, the options under **Cost** below: how deep an analysis goes, which models, how hard they think,
  overnight at half price, how long a text may be, and the limits: per person (3 in 30 days, a draft counting as one),
  for the server (10 in 24 hours, 429 after), and a monthly budget in dollars ($50) that stops new analyses once spent.
- *Reviewed first.* When on, an analysis reaches readers beyond those who may ask only once someone holding a staff
  role the panel names (System Admins to start) has read it and marked it reviewed, with a note, ledgered as
  `law_analysis.reviewed` (Auditors only); until then it is labelled "Not yet reviewed". On by default.

Narrowing who asks cancels the waiting analyses of people no longer allowed; narrowing who reads hides the page from
them at once. Each change is saved whole from the version it was edited from (409 if someone saved since), and
ledgered as `law_analysis.settings_changed` with what changed (Auditors only). System Admins only, as they alone switch
the members' room's model server (§5.10), since both decide what the party spends.

Readers see every finished analysis (`/policy`, newest first), and never who asked for it: what someone wants analyzed
says what they care about, as a reaction in the room does (§5.10). A member who posts one to the room shows only that
they posted it (**Posting to the room**, below). Membership Admins remove one with a reason, as on the forum, ledgered
as `law_analysis.removed` (Auditors only); whoever asked for an analysis of pasted text may delete it. Otherwise
analyses are not ledgered and are kept until removed. What goes to Anthropic is the bill or text and the
public law and evidence around it, never anything about who asked.

**Readers correct it.** Each finding and effect has "This is wrong", and the page "It missed something", each with a
reason (20 a day a person). Reports go to the System Admins under Admin › Law analysis, with who sent them, and to
nobody else; a finding reported is shown as "Disputed by a reader" until one of them decides. A report judged right
changes nothing by hand (the analysis stays as the model made it, the report beside it) but becomes a case in the test
set (**Tested before it is switched on**, below), the bill and what should have been found, so every later prompt and
model is measured against it. Reports are not ledgered, as analyses are not.

**Slash commands in the members' room** (asked for by the user on 2026-10-31). The room's parser (§5.10) takes:
- `/bill H.R. 1234`, or words: the bill's title, status, latest action and text versions from Congress.gov, with a
  link to pick it on the Policy page. No Claude and no cost, for any member in the room, 30 a day each, since the data
  key's rate limit is shared.
- `/law H.R. 1234`, or `/law` and pasted text: asks for an analysis, through the same switch, who may ask, limits and
  budget as the Policy page. `/law cost H.R. 1234` gives its price first, free (**Cost**).
- `/law ask {analysis} {question}`: a question about one analysis, answered by one request from its sources and
  findings alone, with Anthropic's citations on so each passage it relies on links to where it is; for whoever may read
  that analysis, 10 a day each, within the budget, and not kept.
- `/law watch H.R. 1234` and `/law unwatch`: the worker looks at Congress.gov daily and, when a new text version
  appears, analyzes what changed (**Running it**), within the budget and the server's limit; 5 bills a person.
- `/propose {goal}`, or `/propose` and pasted text: drafts a proposal, or analyzes the member's own (**Members'
  proposals**, below), private until they post it to the forum.
- Later: `/amend {analysis} {findings}` for draft amendments, and `/laws` for the latest analyses.

The commands are not posted to the room, and their replies are seen only by whoever typed them, shown on their page
and not kept as messages, since posting them would tell the room who asked (above). A finished analysis is announced
the same way, while the person's page waits on their own analyses (`GET /v1/law/analyses?mine=true`). Text pasted
after `/law` is the only thing typed in the room that goes to Claude, as a document given to `/analyze` would (§5.10),
which stays for documents that are not laws.

**Posting to the room, if they want to** (asked for by the user on 2026-10-31). A reply with something to show (a
bill, a finished analysis, an answer from `/law ask`) has **Post to the room**, which posts a message of theirs holding
a card: the bill's number, title and status; for an analysis, also the date of the law it used, its counts ("1 likely
conflict, 4 effects on goals"), "An advisory analysis by Claude: not legal advice and not a party position" and a link
to `/policy/{id}`; for an answer, the question, the answer and the passages it cites. The card says who posted it,
never who asked for the analysis, who may be someone else (**Reuse**, below). A bill can always be posted, being public
record; an analysis or an answer only while everyone in the room may read it (who reads includes all Active members)
and, with **Reviewed first** on, once it has been reviewed; otherwise the button says why not yet. The api builds the
card from what is posted (`POST /v1/room/messages` with `{share: {kind, id}}` in place of text), so a member cannot
make one up. Posted, it is a room message like any other (§5.10): 90 days, deleted by its poster or a Membership
Admin, open to reactions and votes, and read by the room's assistant like the rest; an analysis removed later (above)
leaves its card saying so.

**Members' proposals** (asked for by the user on 2026-10-31). Active members already propose in the forum (§5.9);
this lets them start from the law, with Claude's help, and carry the analysis with them:
- *Drafted from a goal.* "Draft a proposal" on the Policy page, or `/propose` and a goal in the room: the member says
  what it should achieve and where it would be enacted, and one request drafts it as bill text in that legislature's
  style, each section with a plain summary, from the same fetched law and goals an analysis uses. The draft is then
  analyzed like pasted text, the two counting as one analysis against the limits. Whoever may ask may draft.
- *Or written by the member*: pasted, or taken from an analysis's draft amendments (stage 5).
- *Private until posted.* A draft (`law_proposals/{id}`) is seen only by its member, who edits it freely, has each
  saved version analyzed again on request, and deletes it whenever they like.
- *To the forum.* **Propose in the forum** posts it as that member's forum proposal, under the forum's own rules
  (§5.9: their name, its limits, moderation and votes), from which an Election Admin may put it on a ballot like any
  other. The post says "Drafted with Claude's help" where Claude drafted it, and links its latest analysis for those
  who may read analyses; the rest see the text alone. Editing the post later marks that analysis as of an earlier
  version, with "Analyze again".

**Cost** (asked for by the user on 2026-10-31: options to make it cheaper). Each is a setting in the same panel, which
shows beside it what a bill of about 20 pages would cost with the settings as they stand (prices in code, dated):
- *Depth.* **Quick**: reading, then one consistency request against the US Constitution and the sections the bill
  itself amends or cites, with no tools. **Standard**: adds impact, and reviews only the findings rated "Clear
  conflict". **Full**: every stage, every finding reviewed. The panel sets the deepest an asker may choose (Standard).
- *Models.* **Thorough**: Opus 5.5 throughout. **Balanced**: Opus 5.5 for consistency and review, where errors cost
  most, and Sonnet 5.5 (half Opus's price per token) for reading and impact. **Lean**: Sonnet 5.5 throughout, and
  Haiku 5.5 (a fortieth of Opus's price) for the plain summaries of provisions. Default Balanced. Each model keeps its
  own prompt cache, so mixing them pays to write the shared material once per model, which the panel's figure includes.
- *Effort.* `high` or `medium` per stage (default `high` for consistency and review, `medium` for reading and impact):
  lower effort mostly saves thinking, which is billed as output.
- *Triage.* A first request to Haiku 5.5, a fraction of a cent, sorts the bill: whether it amends the US Code, which
  titles and subjects it touches, whether treaties or a state's law could apply. A layer that cannot apply is shown as
  "Not checked: does not apply" rather than asked about; the US Constitution is always checked.
- *Price first.* Before anyone asks, the page and `/law cost` show what the analysis would cost with the settings as
  they stand, from Anthropic's token counting (free) and the prices in code; a text over the limit, or one that would
  overrun the month's budget, is refused before anything is spent.
- *Overnight.* Through Anthropic's Message Batches API at half the price of every token, cache reads and writes
  included. Most batches finish within an hour, all within 24; the analysis says it is waiting. A batch request cannot
  call tools back and forth, so an overnight analysis works from the sections fetched beforehand and says what it would
  have looked up; and batches take no `fallbacks`, so a request declined there is retried at full price outside one.
  The panel allows it (askers choose "Now" or "Overnight, half price"), requires it, or turns it off. Default: allowed.
- *Less to read.* The longest text accepted (400,000 characters at most, 200,000 by default); at most 10 tool calls a
  request; the impact stage sent only the provisions it scores, not the whole bill; and stages queued back to back so
  the material they share is read from the cache (5 minutes; $0.20 rather than $4 per million tokens on Opus 5.5).
  What every analysis shares, the system prompt, the Constitution and the party's texts, is cached for an hour instead
  while more than one analysis waits and for overnight rounds: writing it costs twice the input price, and each read a
  tenth.
- *Reuse.* Asking for what was analyzed in the last 30 days returns that analysis, free; readers see "Analyzed on…".
- *A budget.* The worker adds each request's cost, from the tokens Anthropic reports, to `law_analysis_spend/{month}`.
  The panel shows the month so far and the cost of each analysis; at 80% of the budget it warns System Admins, and at
  100% asking says the month's budget is spent until the next month or a bigger budget. The Anthropic workspace's own
  spend limit (§15) stays the backstop for every Claude feature together.

At list prices, a bill of about 20 pages (12,000 tokens) should cost about:

| Settings | Now | Overnight |
|---|---|---|
| Full, Thorough | $2.20 | $1.10 |
| Standard, Balanced (the defaults) | $1.60 | $0.80 |
| Standard, Lean | $1.00 | $0.50 |
| Quick, Lean | $0.20 | $0.10 |
| The first stage: one request to Sonnet 5.5 (**In stages**) | $0.20 | – |

Estimates before any run, from the token counts each stage is expected to use; the first real analyses replace them.
The test set (below) is run at each setting a deployment uses, since a cheaper model may miss what a dearer one finds.

**Reproducible.** Each stage records the model that answered, the SHA-256 of its system prompt and schema, and every
source it was given (URL, when read, last-modified, SHA-256); the analysis's fingerprint is the SHA-256 of its stages in
canonical form (§1). A model does not answer the same way twice, so a re-run checks the sources and the method, not the
wording: the page offers "Run again with today's law", which makes a new analysis and shows what changed.

**On the page** (`/policy/{analysisId}`). The pictures are drawn by the web app's own SVG components from the analysis's
numbers, as the election editor's swim lanes are (§6.1), never by the model, and each has its content as a table or list
beside it (WCAG 2.2 AA, `docs/ACCESSIBILITY.md`):
- *What changes*: each amended section as a redline, insertions underlined and deletions struck through, never by colour
  alone.
- *Consistency matrix*: provisions down, layers across (US Constitution, state constitution, federal law, state law,
  treaties); each cell a severity in words with an icon, "none found" or "not checked", opening its findings with their
  quotes and sources.
- *Goal chains*: provision → mechanism → outcome → goal, left to right, each link's evidence grade shown by its dash
  pattern and the size of the effect by its thickness.
- *Goal scorecard*: each goal's effect as a range on the −3 to +3 scale around zero, the party's goals, the World
  Happiness Report's six factors and the SDGs each in their own group; for a draft, before and after.
- *Who gains, who loses, and when*: the groups affected, and the dates provisions take effect, phase in and end.
- *Weights*: sliders per goal group and per goal, with presets ("The party's platform", "World happiness", "The SDGs",
  "Equal"). The weighted total is computed in the browser for the person moving them and labelled as theirs, with the
  smallest change of weight that would flip its sign. Weights never leave the browser.

The page opens with "An advisory analysis by Claude: not legal advice and not a party position", the date of the law it
used, and the strongest cases for and against.

**Without Anthropic.** With the emulators `LAW_ANALYZER=stub` (the default there, refused outside them) answers a
fixture bill from fixture sources with a fixed analysis holding every kind of finding and effect, fetching nothing, so
CI and local development exercise the stages, the worker's checks and the page. A real project has `LAW_ANALYZER=off`
until `law_analysis_enabled` in Terraform sets it to `claude`, which decides whether this deployment may send anything
to Anthropic for it at all (Q18); within that, the panel decides whether it runs, for whom and how cheaply, and it
starts switched off there. It runs once a System Admin has turned it on, added the Anthropic API key (§5.6) and the free
data keys (an api.data.gov key for Congress.gov, a CourtListener token), each its own Secret
Manager secret added under Admin › API keys the same way. Only the worker reads the Anthropic key; the api also reads the
data keys, to look bills up while a member picks one, since their worst misuse is their rate limits.

**Tested before it is switched on.** A manual workflow (`law-evals.yml`) runs a fixed set against Anthropic with a
spend-limited key, before a real project turns the analysis on and after any change of model or prompt, and puts the
scores in the run's summary:
- quotes and citations: how many the worker's checks dropped (none should reach a page unverified);
- known conflicts found: provisions the Congressional Research Service or a state's revisor has reported in conflict;
- constitutional risk against later rulings: laws courts struck down or upheld after the model's training data ends,
  so it cannot remember the answer;
- mirror pairs: the same mechanism aimed at opposite political ends, and pasted texts that name a party (which the
  model does see) with the party swapped, which must be treated alike;
- the direction of budget effects against CBO's estimates;
- readers' reports judged right (**Readers correct it**, above), each kept as a case.

**In stages** (my default). First the simplest version that works (asked for by the user on 2026-10-31: as simple and
as viable as possible). It keeps what makes an analysis worth trusting (law fetched, never remembered; every quote
checked; no verdict; the sponsors withheld; the switch and the budget) and leaves the rest for later:

```mermaid
---
config:
  flowchart:
    wrappingWidth: 300
---
flowchart TB
  subgraph IN["Ask: members' room or Policy page"]
    direction LR
    BILLCMD["/bill H.R. 1234<br/>title, status, text versions<br/>Congress.gov only, no Claude, free"]
    LAWCMD["/law H.R. 1234<br/>/law + pasted text<br/>private unless you post it"]
    PAGE["Policy page<br/>pick a bill or paste text"]
  end

  GATE{{"Switched on? Allowed to ask?<br/>Money left this month?"}}
  NO["Private reply<br/>not open to you yet · budget spent"]
  REUSE{"Same text<br/>in 30 days?"}

  LAWCMD & PAGE --> GATE
  GATE -- no --> NO
  GATE -- yes --> REUSE

  FETCH["Worker fetches everything first<br/>the bill (Congress.gov)<br/>the US Code sections it amends or cites<br/>the US Constitution · the party's Platform"]
  ONE["One Claude request · Sonnet 5.5 · about $0.20<br/>each provision in plain words<br/>conflicts, each with exact quotes<br/>effects on the party's goals as ranges<br/>no tools, no verdict, sponsors withheld"]
  CHK{{"Worker's checks<br/>every quote word for word<br/>in the text it names?"}}
  DROP["Dropped and counted"]
  OUT["The analysis page, as tables<br/>provisions · findings · effects<br/>sources and the date of the law"]
  DONE["Private reply in the room<br/>Done: 1 likely conflict, 4 effects, open it"]
  POST{"Post it to<br/>the room?"}
  CARD["Your message in the room<br/>a card with the counts and a link<br/>if everyone there may read it"]
  KEEP["Stays private"]

  REUSE -- no --> FETCH --> ONE --> CHK
  CHK -- fails --> DROP --> OUT
  CHK -- passes --> OUT
  REUSE -- yes --> OUT
  OUT --> DONE --> POST
  POST -- yes --> CARD
  POST -- no --> KEEP

  classDef cmd fill:#e8eef7,stroke:#4a6a99,color:#14233a
  classDef gate fill:#fff2d1,stroke:#a87400,color:#3a2900
  classDef run fill:#e4f1fb,stroke:#2f6db5,color:#0c2340
  classDef claude fill:#efe6ff,stroke:#7a4fd0,color:#21123a
  classDef stop fill:#fde4e4,stroke:#b83a3a,color:#3d0d0d
  classDef page fill:#e3f5e9,stroke:#2e8b57,color:#0d2e1a

  class BILLCMD,LAWCMD,PAGE,KEEP cmd
  class GATE,REUSE,POST gate
  class FETCH,CHK run
  class ONE claude
  class NO,DROP stop
  class OUT,DONE,CARD page
```

- Federal bills and pasted text only, measured against the US Constitution, the US Code sections the bill amends or
  cites, and the party's goals.
- One request to Sonnet 5.5 (about $0.20 for 20 pages): reading, consistency and effects in one schema, with no
  tools, since the worker finds the citations and fetches everything first (**The request to Claude**). There is no
  review stage, so nothing argues against each finding and the quote checks and the cautious severity words carry it;
  and no case law, so a constitutional finding rests on the text and says so.
- The redlines built in code where the XML allows, the worker's checks, and the price shown before it runs.
- The page as tables (provisions, findings, effects), with "This is wrong" and "It missed something"; no pictures yet.
- The panel: on or off, who asks and reads (staff roles, reviewed first), and the monthly budget; one model, one depth.
- `/bill`, `/law` and `/law cost` in the room, private unless the person posts the reply, and the test set.
- A member's own text, once analyzed, posted to the forum as their proposal (**Members' proposals**); Claude does not
  draft proposals yet.
- Built as one more of the checks: `runCheckQueue`, the key under Admin › API keys (§5.6) and the stub (above).

Then, in this order: the separate stages, with review and the depth, model and effort settings, and the triage; the
treaties, regulations and cases, with the tools; impact on the world's goals, the chains, the scorecard and the
weights; drafts (`/amend`) and proposals drafted from a goal (`/propose`), overnight runs, `/law watch`, `/law ask`
and analyzing forum proposals; members, as System Admins
open it to them; the findings index, once there are analyses to draw on; and the states, one at a time.

**Not yet**, beyond all of it being proposed: formal checks of rules that can be written as logic, with a solver (Z3)
finding a case where two provisions cannot both be obeyed; tax and benefit bills run through a microsimulation
(PolicyEngine US) for amounts by income; maps of who gains by state or county; a record of how its risks fared in later
rulings, to calibrate them and to add to the test set; an analysis shown beside a ballot's proposal, as §6.9's notes
are; and, cheaper still, the members' room's self-hosted model (§5.10) for the plain summaries, at no cost per token
once it runs (it waits on GPU quota), though weaker than Claude at reading law.

### 5.12 Your area: office holders, candidates and emails *(added)*

A page for signed-in members, `/candidates/area` (linked from the Candidates page), that lists for every office in
their area (§5.8) who holds it now and who is running for it, each with an email the member can send. Decided with the
user (2026-11-01): both office holders and candidates; the email opens in the member's own email app; Communications
Admins write the templates; signed-in members only. Later that day the user chose a list of templates the member picks
from, kept by Membership Admins and Communications Admins both. And (2026-10-31): biographies and experience from
Wikipedia and Wikidata, the ballot's contests from Google's Civic Information API, and the same candidates, from public
records only, on the public Candidates page for the member's area or any ZIP code typed there (§5.8).

*(Changed 2026-11-15, the user's decisions.)* The page is **open to everyone**: a signed-in member still sees their own
area, and anyone, signed in or not, can type a ZIP code and see that area the same way. Representatives also show their
**official social media accounts**. A separate Representatives page with phone numbers and call scripts was built the
same day and dropped by the user before it merged: it repeated this page.

- **A typed ZIP code** goes to `POST /v1/public/candidates/area/contacts` (`areaLookupSchema`: five digits, in the body
  so it stays out of request logs) and answers what `GET /v1/candidacies/area/contacts` answers for a member: who holds
  and who runs for each office there, the ballot, the communications team's entries (public officials' and candidates'
  public contact details) and the email templates. No App Check token; 20 lookups a minute per address on one api
  instance, counted together with the Candidates page's lookup; neither the address nor the ZIP code is kept. The ZIP
  code stays in the page: not in the address bar, not in the browser's storage. A member can type one too and go back
  to their own area. A visitor's emails are signed `[your name]`, for them to fill in. The page is in the sitemap with
  a description of its own; it has no page per ZIP code, so nothing about a place is indexed.
- **Official accounts**: X, Facebook, Instagram, YouTube and Mastodon, from congress-legislators'
  `legislators-social-media.json` by Bioguide ID (`socialAccounts`; a name that could not be part of an address is
  left out), for members of Congress only: no record this site reads lists state legislators' accounts. Each is an
  icon among the person's links (`AreaContact.social`), named in full on hover and for screen readers, on this page,
  the Candidates page and the person's pop-up. The list is kept a day like the others; when it does not answer, the
  members are listed without accounts and it is asked again next time. An admin's entry for the same person keeps the
  record's accounts.

- **The area** is the member's own, worked out from their record as on the Candidates page (§5.8): the nation, their
  state, and the districts their ZIP code reaches into; or, since 2026-11-15, that of a ZIP code typed on the page. For
  a member living outside the United States the page lists nothing of their own and says so, offering the ZIP code
  field and pointing to the Account page.
  When the ZIP code could not be placed, the page lists only nationwide and statewide offices (not every district in the
  state) and says why. Under a heading per district, each office of that kind (`OFFICES_OF_KIND`: President; U.S. Senate
  and statewide offices; U.S. House; State Senate; State House or Assembly; county offices; city or town offices) has
  its people in office and running, or says nobody is listed yet (`groupAreaContacts`). *(Changed 2026-11-01.)* The
  offices are the same grid of compact cards as on the Candidates page (§5.8), each with its district's outline, the
  presidency left out in other years unless someone is listed, and each person on two lines with a small *Write*.
  *(Changed again 2026-11-01.)* The people are in the three groups of §5.8, each its own section: the Transhumanist
  Party's candidates in the area first (members' candidacies, each opening its page), then *Your representatives* (every
  office's card, with who holds it), then *Others running* (the offices someone else runs for), each person badged
  *Transhumanist* or *Your representative*; *Write* is offered to representatives and others running.
- **Public records**, each kept a day by the api (`ContactSource`, the context's second port to the outside):
  - members of Congress, from the `unitedstates/congress-legislators` data (no key): the state's two senators and the
    representative of each congressional district, with their website and contact form;
  - candidates for the next federal general election (`nextFederalElectionYear`: this year's until its day is over,
    then two years on), from the FEC's candidate lists (an api.data.gov key; the shared `DEMO_KEY` without one): those
    who have filed for it, are active and have reported raising money, for the state's Senate seat, each House district
    and, in a presidential year, President; names written as people write them (`fecDisplayName`), the incumbent
    marked. The FEC gives no email address or website, so each links to its FEC filing;
  - state legislators, from Open States (a key; without one they are left out and the page says so), asked for the
    legislators whose districts hold each legislative district's Census internal point, of that chamber, each with
    their official portrait where Open States has an https one, credited "Official portrait, from Open States" and
    linked to their Open States page;
  - *(added 2026-10-31)* the ballot, from Google's Civic Information API (`voterInfoQuery`; a server key Terraform
    creates and keeps in Secret Manager, `civic.tf`; without one it is left out and nothing is said): the contests and
    candidates on the ballot for the area's five-digit ZIP code, asked with `returnAllAvailableData`, state and local
    ones too, but only while Google has an election loaded there (from the Voting Information Project) and never after
    its day; Google answering 400 or 404 is no election, not a failure. A contest is placed in one of the area's
    Census districts by its district's scope and Open Civic Data division ID (`…/cd:49`, `…/sldu:38`,
    `…/county:san_diego`; `civicDistrict`), else in the area's only district of that kind; its office from the scope,
    level and roles (a council seat keeps its district in the title). Contests in no such district (school boards,
    judges, special districts, or a district the api cannot tell) are listed apart under *More on the ballot*, not on
    the map (`ballot`); measures are left out. For Congress and President, a ballot candidate with the same name as one
    of the FEC's in the race, or the only one there with the same surname, is that candidate and adds the ballot's
    website, campaign email and photo (`mergeBallot`); anyone else on the ballot is listed too. Only https links and
    photos are passed on. Google's rule is to obey its cache headers and keep contests a day at most: the api keeps an
    answer for its `max-age`, at most a day, and not at all on `no-cache`. A ZIP code typed by someone mostly gives
    statewide and congressional contests: the Civic Information API places a voter by their street address, which
    the app never collects (§5.2).
  - *(added 2026-11-01)* in California, the Secretary of State's list of who is on the ballot
    (`https://api.sos.ca.gov/returns/{race}`: `governor` and the other seven statewide offices, `us-senate`,
    `president` in a presidential year, `us-rep/district/{n}`, `state-senate/district/{n}`,
    `state-assembly/district/{n}`; no key), each race's candidates with their party (`Dem` as Democratic, `Non`, a
    nonpartisan office, as none) and whether they hold the seat, linked to the Secretary of State's elections page. The
    list is the one published for this election only when its `ReportingTime` is in the election's year, so the list of
    an election that is over, or of the last one before this one's ballot is certified, is not used (`off`, no note). A
    race kept a day; a race the list says is not on the ballot (it answers 500) an hour, in case it was a failure; when
    none of the area's races answers, the list did not answer. The State Board of Equalization's four districts are not
    Census districts the app lists, so they are left out.
  A record that does not answer is left out of that page view, and the page says which (`feeds`).
- **Biographies and experience** *(added 2026-10-31)*, from Wikidata (CC0) and Wikipedia (CC BY-SA 4.0), no key
  (`ProfileSource`, the context's third port): the people Wikidata knows by their FEC candidate ID (P1839) or Bioguide
  ID (P1157), never by name, so a profile is never someone else's. For each, the start of their English Wikipedia
  article (its summary, at most 1,200 characters, cut at a sentence; credited with a link to the article and to the
  licence), the offices they have held with the district and years, most recent first and one line per office and
  place across its terms (at most 8; an office with no end is "from 2019", never "present", since Wikidata leaves
  some past ones open), where they studied and their occupations (4 each), and their Wikidata image as a 240-pixel
  Commons thumbnail credited with its author and licence, linked to the file's page. Each person's answer, or that
  there is none, is kept a day; one whose article or photo credit did not come is asked again next time. Most
  challengers, and state and local candidates, have no entry, so they show no profile (Q24). Photos load from
  Wikimedia, or a campaign's site for the ballot's, without a referrer. The page says when Wikipedia and Wikidata did
  not answer (`profiles`).
- **Entered by Communications Admins** (Admin › Communications › Officials & candidates; `area_contacts`): anyone the
  records do not cover, such as the governor and other statewide offices, county and city officials, and state and
  local candidates. Each has a role (in office or running), an office and its title, a district the Census lists (the
  same lookup as a candidacy's, so a 400 for one it does not), a name, and optionally a party, an email address, an
  https contact form and website; someone running also has an election day and is shown until the day after it. An
  entry with the same role, office, district and name as a public record's person takes its place (`mergeContacts`),
  so an admin can add the email address a record lacks. The pages mark them *Added by the communications team* (§5.8:
  never taken for the party's own candidates). Their candidates are also on the Candidates page in the
  member's own area (§5.8), never for a ZIP code someone types. Every add, change and removal is ledgered as
  `area_contact.changed` (Auditors only), naming the role, office, district and name.
- **Emails.** A list of templates (`email_templates/current`), kept by Membership Admins (Admin › Candidacies › Your
  area emails) and Communications Admins (Admin › Communications › Email templates) alike. Each has a name members see
  (80, one line, unique in the list), whom it suits (every office or the ones chosen, and anyone listed, people in
  office or people running), a subject (200, one line) and a body (5,000), whose only placeholders are `{name}`,
  `{office}`, `{district}`, `{asRole}` ("as my U.S. Representative" or "as a candidate for U.S. Representative") and
  `{myName}` (the member's preferred, else legal, name); anything else in braces is refused. Until an admin first
  changes the list it holds three ready-made templates (`STARTING_EMAIL_TEMPLATES`): where they stand on longevity and
  science (anyone), asking for a meeting (people in office) and questions for a candidate (people running). An admin
  adds one at the end of the list (at most 50), changes one from the version edited (409 otherwise; a change of nothing
  is refused) or removes one; each is ledgered as `email_template.changed` with what happened, the template's ID, name
  and version and, unless it was removed, its hash (Auditors only). On the page, *Write* offers in a list the templates
  that suit that person (`templatesFor`), in the list's order, and *Blank email*; the first is filled in for them, in
  the browser, and choosing another replaces the text, after asking if the member changed it. The member edits it as
  they like; *Open in my email app* is a `mailto:` link to the person's address, and where there is none (members of
  Congress use web forms) the page says so and offers *Copy text* and the person's contact form. The app sends nothing
  and keeps no copy, and the member's name goes only into their own email.
- **The map** *(added 2026-11-01)*. Where the Candidates map is set up (§5.8), the page shows a pin at each of the
  member's districts (its Census internal point), whose pop-up names who is in office there and who is running, and the
  outline of one district: the first until the member chooses another, by its chip, its pin or an office's *Map*
  (or its outline); a statewide office's *Map* outlines the state. Nationwide and statewide offices have no pin. Where the map is not set up or cannot load, the page shows no map
  and no note about it; everything on the map is in the page's text.
- **Privacy.** Nothing about the member is stored or sent to the records: the api asks for districts, never for an
  address, and the ZIP code stays on the server as in §5.8. The ballot is the one record asked by ZIP code: the five
  digits alone go to Google, in its query (the API takes nothing else), never whose they are. The people listed are
  public figures, from public records or entered by the party.
- **Code.** `ustp-domain/candidacies/`: `contacts.ts` (the people, admin entries, grouping and merging, the ballot's
  contests), `profiles.ts` (biographies and offices held) and `email-templates.ts`. `apps/server/src/candidacies/`:
  `contact-source.ts` (the FEC, Congress, Open States and Civic Information adapters, and `LocalContactSource`, made-up
  people and a ballot for `DISTRICTS=local`), `profile-source.ts` (Wikidata, Wikipedia and Commons, and
  `LocalProfileSource`), `area-contacts.service.ts` and its repository. `apps/web/src/candidacies/`: `AreaPage.vue`,
  `AreaPerson.vue`, `PersonProfile.vue`, `BallotContests.vue`, `AreaContactsAdmin.vue`, `EmailTemplatesAdmin.vue`, and,
  shared with the Candidates page, `PartyCandidates.vue`, `OfficeGrid.vue`, `OfficeCard.vue` and
  `PersonBadges.vue` (§5.8's groups).
  The keys are Terraform variables (`fec_api_key`, `openstates_api_key`) and the Civic key Terraform's own
  (`civic_enabled`; infra README "Your area records"), or a key a System Admin adds under Admin › API keys, which
  comes first (§5.6).

### 5.13 Members added by a Membership Admin *(added)*

A Membership Admin can add someone as a member without an application: one at a time on a form, or a whole roster
from a CSV file. The admin never sets or sees a password: the member sets their own the first time they come, after
proving the email address is theirs. The owner's decisions (2026-11-03): added members are Active at once; a welcome
email always goes out, by the site's mail where it sends mail and by Identity Platform's sign-in link where it does
not; each needs an email address, a legal name, and a US state or, for someone living abroad, a country (as the
application has asked since §5.2 took members outside the US); an address that already has a login is skipped.

- **Where.** The Members tab's **Add members** button opens a card with two tabs.
  - *One member:* email, legal name, preferred name, where they live (the application's place fields, §5.2: the
    country, then a US state, or elsewhere an optional state, province or region; city and ZIP code or postcode are
    optional here even in the US), phone, whether they are eligible to vote in US elections (Yes, No or Not asked) and
    a written reason. `POST /v1/admin/members`; a field that breaks the
    rules is a 400 naming it, an address already on the site 409.
  - *From a CSV file:* the browser reads the file (`readMemberImport` in `ustp-domain`; RFC 4180, as spreadsheets save
    it). The first row names the columns, in any order, compared without case, spaces, `_` or `-`: `email`,
    `legal_name` (or `name`), `preferred_name`, `state`, `region` (or `province`, `county`), `country`, `city`, `zip`
    (or `postal code`), `phone` and `us_vote_eligible` (yes or no); other columns are ignored and listed. A file without `email`, `legal_name`, and
    `state` or `country` columns, without rows, or with more than 500 (`MAX_MEMBER_IMPORT_ROWS`) is refused whole,
    saying why, and nothing is sent. "Download the template" gives the header row alone, so nothing in it can be
    imported by mistake. The rows go to `POST /v1/admin/member-imports/preview`, which writes nothing and answers each
    row as added or skipped with its reasons (`planMemberImport`): a field that breaks the rules (no or a bad email
    address, no legal name, no state or country, an unknown state or country, a bad ZIP code or phone, a US-vote
    answer other than yes or no), the same address as an earlier row, or an address already on the site. That is a
    login without a membership ("they apply on the Register page": an existing login's address may never have been
    verified, so attaching a membership to it could hand it to whoever made that login), a membership in any status,
    or a member added before who has not signed in yet. Each skipped row counts once, under the first cause that
    applies (`SKIP_CAUSES`: a needed field missing, an email address that is not one, another field that breaks the
    rules, an address repeated from an earlier row, an address already on the site), and the preview gives the
    counts (`skippedBy`, adding up to the rows skipped). The card says how many rows the file has, how many members
    it will add and how many rows it skips, by cause ("roster.csv has 9 rows: 3 members to add, 6 rows skipped: 1
    missing a needed field, …"), lists the skipped rows with their reasons and the rows to add, asks for one written
    reason, and `POST /v1/admin/member-imports` adds them. Its answer has the same counts (`skippedBy`, a row taken
    since the preview counting as already on the site), and the card shows them: "Imported 3 members from
    roster.csv. 6 rows skipped: …", with each skipped row and its reasons.
- **The rules** (`checkNewMember`, the same function in the browser and the api, so the form names a problem before
  sending and the preview matches the import): the email is stored lowercase; names as on the application (§5.2); a
  state by code or name; a country by its code or name in the application's list (`COUNTRIES`, §5.2), and a few
  common names (USA, UK…). No country, or the United States, needs the state; a territory with its own country code
  (Puerto Rico, Guam, American Samoa, the Northern Mariana Islands, the US Virgin Islands) is the United States and
  that state, as on the application. Elsewhere the region column, or else the state column, is kept as the region as
  written. A ZIP code or postcode, and a phone, as on the application.
- **What adding does**, in transactions of 25 rows. The api plans again first, and each transaction reads the
  addresses again, so one that signed up or was added since the preview is skipped with its reason rather than given a
  second account. For each member:
  - `accounts/{accountId}` with a new UUIDv7, the address as `primaryEmail` (not verified), the preferred or legal name
    as display name, `addedAt`, `addedBy` and `claimedAt: null`, and no login (`account_identities`);
  - an Active member record (`memberAddition`): like a test voter persona's (§10.4), the one other first status change
    that skips the application, ledgered as `member.status_changed` from none to `active` with the admin as actor and
    their reason, and its history entry. It is on the bylaws version in force, which the member was not shown, so the
    profile says "Bylaws in force when added", or on none while none are (§5.2), and the profile says so. It has the US-vote answer if the admin gave one, the Core Ideals answer
    "Not asked", and no email opt-ins, which are the member's own to give;
  - where the deployment sends mail, the welcome email (below).

  From then on they are members like any other: on the Members tab, on rolls approved later, and their details change
  as §5.2 says. Election notices (§6.8) go only to verified addresses, so they reach an added member once they have
  signed in.
- **Setting a password.** `/set-password` ("Set your password", linked from the sign-in page and every welcome email):
  the welcome email's button is already Identity Platform's sign-in link for the member's address (below), and anyone
  else, or a member whose link has expired, enters their address there and gets one emailed (§4). The link opens the
  page and signs them in, once the address is typed where the browser does not remember it; a link that has expired
  or was used already says so and offers a new one to that address. That proves the address, and `POST /v1/accounts` links the login to the added account (§4,
  "First sign-in"). Then they choose a password under the sign-up rules (§4: 12 to 128 characters, not the address itself, refused if Have I
  Been Pwned knows it), which Identity Platform sets (`updatePassword`) and which ends every other session of that
  login. From then on they sign in with email and password, and may link other methods (§4).
- **Google instead of a password** *(added 2026-11-14, the user's request: "what if you are going to use Google sign
  in … instead of password")*. A member whose address is a Google account (or a Microsoft or Apple one) needs no
  password: signing in with it verifies the address, so `POST /v1/accounts` links it to the added account as it does an
  emailed link. The site offers it wherever a password is asked for, naming only the providers System Admins have
  switched on (§4; on dev, Google alone):
  - *(added 2026-11-14, the user's decision)* **a member who will be a System or Site Admin** is welcomed to
    Google alone: the form for adding one member has a tick, "Will be a System or Site Admin" (`adminSignIn` on
    `POST /v1/admin/members`; not in a file import). Their welcome email (`googleOnly` on its `welcome_emails`
    record, kept when it is sent again) has the subject "… sign in with Google", one button to the sign-in page,
    no "Set your password" and no sign-in link of its own, so nothing in it signs anyone in. *(Added 2026-11-15, the
    user's request.)* It also links the Guide's two Site Admin walkthroughs (§10.11), every section of the admin
    console and running an election (`/guide?tour=site_admin_site`, `/guide?tour=site_admin`), and the Guide itself,
    saying that until they hold the Site Admin role, and for System Admins, the links open the other walkthroughs. Refused while Sign in
    with Google is switched off (409); if it is switched off before the worker sends, the ordinary welcome goes.
    Where the deployment sends no mail, nothing is sent (Identity Platform's link leads to setting a password) and
    the form tells the admin to ask them to sign in with Google. The tick grants no role and is not remembered on
    the account: nothing stops the member setting a password later from "Forgot password?", but while Google
    sign-in is required of admins (§4) a password sign-in cannot use those roles;
  - the welcome email, under its "Set your password" button: "Or, if this address is your Google account, sign in with
    Google instead and you will not need a password at all", with a link to the sign-in page;
  - `/set-password` before the link: "Sign in with Google" beside "Email me a sign-in link";
  - `/set-password` after the welcome's link has signed them in: "Use Google instead", which adds Google to the login
    the link signed them in with (`linkWithPopup`, the window opening on that address). Identity Platform keeps one
    login per email address (`allow_duplicate_emails = false`), so a Google account for the same address joins that
    login rather than making a second one; it already holds the membership, so nothing changes for the api and no new
    identity is recorded. The page then says they sign in with Google from now on, with "Set a password as well" for
    anyone who wants both. A Google account already joined to another login is refused (`credential-already-in-use`).
  Every welcome email offers both, the password first: the user chose (2026-11-14) not to have a Membership Admin pick
  one per member, in the form or the CSV, nor to lead with Google for Gmail addresses, since a Google account may use
  any address and the member knows which they have. The Account page no longer offers to link a provider the
  signed-in login already has. The page also serves anyone who has forgotten their password. Where two-step verification is required of members (§4), the page
  then points them to setting up the authenticator app, as the site does for anyone; claiming needs no second factor,
  since `POST /v1/accounts` answers without one.
- **Why nobody can take an account by knowing an email address.** The api links an added account only to a sign-in
  whose ID token says the address is verified (`email_verified`), which Identity Platform sets only when the person
  opened a link sent to that address or a provider that checks addresses vouches for it. A sign-in that merely names
  the address (a password sign-up not yet confirmed, or a provider that does not verify addresses) gets 403 and no
  account of its own, so the membership stays waiting for whoever controls the mailbox; once they confirm the address,
  the same `POST /v1/accounts` links it. The welcome email's sign-in link is Identity Platform's, for the address
  the admin entered, so opening it proves that address as any other sign-in link does; it signs in whoever holds it,
  once and for some hours, so the email asks not to forward it.
  An admin's typo hands the membership to whoever owns the mistyped address, as for any email; the profile shows
  whether the member has signed in.
- **The welcome email** goes out for each member added, whether or not the deployment sends mail:
  - Where `MAIL_TRANSPORT` sends mail (`ses`, or the outbox with the emulators) and System Admins have welcome emails
    switched on (Admin › Email, §6.8; these on by default, though all email starts off, §10.12), the adding transaction queues
    `welcome_emails/{accountId}` and the worker's tick sends it (`WelcomeSender`, up to 20 a tick) through the election
    notices' transport, from the same address: subject "Welcome to the US Transhumanist Party: set your password", a
    greeting by preferred or legal name, that a Membership Admin added them, a button "Set your password" and how it
    works, where to ask (the notice contact, §6.8), and that the party never asks for a password by email
    (`welcomeMessage` in `ustp-domain`). *(Changed 2026-11-13, the owner's decision: one email, not two.)* The button
    is Identity Platform's email sign-in link for the address, which the worker asks for as it sends
    (`generateSignInWithEmailLink`, `SignInLinks`; the worker's custom role `ustpSignInLinkMaker`,
    `firebaseauth.users.sendEmail` only), opening `/set-password` and signing the member in, so the welcome alone
    proves the address; it works once, for some hours, after which the page emails a new one. Where the worker cannot
    get a link (the role not yet granted, Identity Platform refusing), it logs why by code and the button opens
    `/set-password`, which emails the link, as before. It goes to the address the admin entered, which is not
    verified: proving it is what the email leads to. Like a test email it is claimed in a transaction before it goes,
    a claim never finished is failed as `interrupted`, and one for a member who has signed in meanwhile is not sent
    (`signed_in`). It is not ledgered; the adding is.
  - Where it sends none (`MAIL_TRANSPORT=off`, dev today), or welcome emails are switched off, the api answers
    `welcome: identity_platform` and the admin's
    browser asks Identity Platform to email each added address its sign-in link (`sendSignInLinkToEmail`: the email
    link template, in Identity Platform's wording), which opens `/set-password`. The browser does not remember the
    address, so the member types it when they open the link. The card counts the links sent, lists any Identity
    Platform refused (its rate limits may stop a long file) and sends those again on request.
  - *(added 2026-11-08, the party's decision)* For each link Identity Platform took, the browser then tells the api
    (`POST /v1/admin/members/{accountId}/welcome-link`, 204; Membership Admins, an added member's account only, 404
    otherwise, 409 while a welcome email of the site's own is on its way), which records it in the email log (§10.12)
    as a welcome caused by that admin (`mail_messages`, `handOff: true`, not counted in the deployment's rates) and as
    the member's latest welcome (`welcome_emails`, `via: identity_platform`), so the profile says when it went. It
    rests on the browser's word: where Identity Platform sends through Google's own mail, nothing else confirms it went
    and no delivery report reaches it, so the log shows "Sent by Identity Platform, no reports". Where Identity Platform sends through SES (§4), its
    report of the same email makes a record of its own; whichever comes second, within 15 minutes, is matched to the
    first, so the log shows the welcome once, as the admin's, with what its reports said (`asWelcomeLink`). A link the
    browser sent but could not report is still sent, and the card or the profile says it is not in the log. Links sent
    before 2026-11-08 are not in it.
  - **Again:** the profile of an added member who has not signed in says when they were added, that they have not
    signed in, and how the welcome went, with "Send the welcome email again" (`POST
    /v1/admin/members/{accountId}/welcome`): queued again where mail goes (409 while one is on its way), or the address
    returned for the browser to ask Identity Platform; 409 once the member has signed in.
- **Members abroad** are kept as an applicant from abroad is (§5.2): `country`, `state` null, and the region, city and
  postcode as given, so the Members tab, the profile, the Account page and the details forms show and change them the
  same way.
- **Separation of duties.** An admin cannot add themselves, since their own address has a login. Adding is one
  Membership Admin's act, as approving an application is, so a Membership Admin could add an address they control and
  hold a second membership; every addition is in the ledger with the admin as actor and their reason, for Auditors to
  review.

### 5.14 Bills in Congress: the legislative team's search *(added 2026-11-07)*

The user asked on 2026-11-07 that the "legislative team have the tool to search through" bills in Congress (their
example: H.R. 10538 of the 119th Congress, the Ban Artificial Superintelligence Act of 2026) "and an API to search and
sort through them". The **Bills** page finds U.S. Congress bills by words in their text, by number, by a member who
sponsored or cosponsored them, by how far they have gone and by date; sorts what it finds; opens a bill's details,
actions, summary and text; and keeps a watchlist the team shares, with tags and notes. `GET /v1/bills/…` answers the same
questions for scripts. It is the first built part of the law analysis's bill picker (§5.11): reading only, no Claude.

**The user's decisions (2026-11-07).**
- *Who the legislative team is:* a team under Teams (§5.7). A System Admin picks which teams have the tool under
  **Admin › Bills**; who is on a team stays with its leads and Membership Admins. No new role.
- *Who may call the API:* the same people as the page, and nobody else. So the reporting MCP server (§3.4), which reads
  only the public api, has no bill tools.
- *What the team keeps:* one shared watchlist, each bill with tags and notes that everyone with the tool sees.

**Who has the tool.** An Active member on a team the setting names (`bill_settings/current.teamIds`), the team not
archived, and System Admins (my default: they set the tool up and look after its key, so they can see it work). Anyone
else signed in is told the page is for the legislative team and who decides that (403 from the API, with the same
words). The menu's **Bills** link (§10.5) is shown only to people who have the tool, as well as to the audiences the
navigation settings give it. Until a System Admin names a team, only System Admins have it.

**Where the bills come from** (checked 2026-11-07). Two official services, both free with one api.data.gov key:
- *The Congress.gov API* (`api.congress.gov/v3`, the Library of Congress): a bill by Congress, type and number with its
  sponsor, cosponsor count, policy area, latest action and any law it became (`/bill/{congress}/{type}/{number}`), its
  actions, text versions and CRS summaries (`…/actions`, `…/text`, `…/summaries`), and lists of a Congress's bills sorted
  by when they were last updated (`/bill/{congress}[/{type}]?sort=updateDate+desc`, filtered by update date with
  `fromDateTime` and `toDateTime`), at most 250 a page. It has **no search by words**, and its lists carry no sponsor.
  5,000 requests an hour per key, by its documentation.
- *GovInfo's search service* (`POST api.govinfo.gov/search`, the Government Publishing Office): the full text of every
  published version of every bill since the 103rd Congress (1993), queried as `collection:(BILLS) AND congress:119 AND
  …` with `docclass:` (the bill type), `billversion:` (the text version: `ih` introduced, `rh` reported, `eh` engrossed,
  `enr` enrolled…), `member:` (any member named on it, sponsor or cosponsor), `publishdate:range(from,to)` and the
  words themselves (quoted for a phrase), sorted by relevance, publish date or title, paged by a cursor. 36,000 requests
  an hour per key. A version's text is `GET api.govinfo.gov/packages/BILLS-{congress}{type}{number}{version}/htm`: plain
  text in a `<pre>`.

Both are works of the US government and in the public domain; Congress.gov asks for no attribution and suggests "Data
retrieved from Congress.gov", which the page shows at its foot. Scraping congress.gov's pages is not done: the api calls
these two services only, with the key in a header (`X-Api-Key`), never in an address. GovInfo indexes a bill once its
text is printed, usually days after it is introduced, so the newest bills are found by number or in **Latest activity**
before words find them.

**The key** is a fourth public-records card under Admin › API keys (§5.6), **Congress.gov and GovInfo**
(`congress`, secret `app-congress-api-key`): an api.data.gov key, 40 letters and digits, tried with one request for the
current Congress. Each api.data.gov key works for every service behind api.data.gov, so without one the tool uses the
FEC key in use (§5.6: the app's, else the deployment's), and without that the shared `DEMO_KEY`, which allows 30
Congress.gov requests an hour and 50 a day per address, and 10 GovInfo searches an hour: enough to see the page work,
not to use it. Admin › Bills and the page say which key is in use. Until Terraform has created the secret (`api_keys.tf`)
the card says so and the tool uses the FEC key.

**Finding bills** (`GET /v1/bills/search`). The search form's fields, each optional and combined with AND:
- *Words*, matched in the text of any version, as GovInfo matches them; a phrase in double quotes. Field operators and
  brackets typed in are dropped, so the words cannot widen the query beyond bills.
- *Congress*, the current one (worked out from the date, a new Congress starting on 3 January of odd years) back to the
  103rd; *type* (H.R., S., H.J.Res., S.J.Res., H.Con.Res., S.Con.Res., H.Res., S.Res.).
- *How far it has gone*, by the furthest text version printed: introduced (`ih`, `is`), reported by a committee (`rh`,
  `rs`), passed one chamber (`eh`, `es`, and `ath`, `ats` for a resolution agreed to), passed both (`enr`). Whether it
  became law shows on the bill.
- *Member*: a sponsor's or cosponsor's last name (letters, spaces, hyphens and apostrophes only).
- *Text published* from and to (dates).
- *Sort*: best match (only with words; the default then), newest first (the default without words), oldest first, title
  A–Z, title Z–A.

The answer is twenty versions a page with a cursor for the next, grouped by bill on the page: each bill's number,
Congress, title, chamber and the furthest version on the page with its date. A bill whose versions span pages may show
again on a later page, labelled with that version; the list says so.

**By number.** "Go to a bill" takes `H.R. 10538`, `hr10538`, `S 12`, `H.Res. 5`, `119-hr-10538` or a congress.gov link
to a bill (`congress.gov/bill/119th-congress/house-bill/10538[/text]`), with the Congress picked in the form when the
number names none, and opens the bill. Anything else is refused in words without a request.

**Latest activity** (`GET /v1/bills/recent`): a Congress's bills, optionally of one type, newest update first (or
oldest), between two update dates, twenty a page, each with its latest action, from Congress.gov's list. It is how the
team sees what moved this week, including bills too new for the word search.

**A bill** (`GET /v1/bills/{congress}/{type}/{number}`, page `/bills/{congress}/{type}/{number}`). Its title, sponsor
(name, party, state, district), cosponsor count, introduced date, policy area, latest action, every action (newest
first, as Congress.gov lists them, up to 250), its CRS summaries (the newest shown, as text: the summary's HTML is
reduced to paragraphs and lists in the api, so no markup from elsewhere reaches the page), its text versions, and a
link to it on congress.gov. Its **status** is worked out from the actions and laws (`billStatus` in `ustp-domain`):
became law, vetoed, sent to the President, passed both chambers, passed the House or the Senate, reported by a
committee, or introduced; a law shows its number ("Public Law 119-12").

**Its text.** Each version opens as plain text (`GET …/text/{version}`), from GovInfo, in a scrolling panel the
browser's find searches, with links to its PDF and XML on congress.gov. Texts over 2,000,000 characters (an omnibus
bill) are cut there and say so, with the PDF link. The text is the version's own, never changed.

**The watchlist** (`/v1/bills/watchlist`), one list for everyone with the tool:
- *Saving.* Anyone with the tool adds a bill, with tags (up to 10, each 1 to 30 characters, the same tag in any case
  counting once), and changes its tags; the entry keeps the bill's number, title, sponsor, status and latest action as
  Congress.gov gave them, who added it and when. `bill_watch/{congress}-{type}-{number}`.
- *Kept current.* Reading the list refreshes entries last checked more than 6 hours ago, at most 25 per read, from
  Congress.gov; one it cannot reach keeps what it had and says when that was.
- *Sorted and filtered* by latest action (newest first, the default), when added, number or title, and by tag.
- *Notes.* Anyone with the tool adds a note to a bill on the list (up to 2,000 characters, plain text). Its author edits
  or deletes it; a System Admin may delete any. Each shows who wrote it and when, and that it was edited.
  `bill_notes/{noteId}` (UUIDv7).
- *Removing* a bill from the list deletes its notes too, which the confirmation says.
- Saves are whole entries from the version they were edited from (409 if someone saved since). The list, tags and notes
  are the team's working papers, not decisions of the party: they are not ledgered, and each record keeps who did what
  and when.

**Admin › Bills** (System Admins): which teams have the tool, picked from the teams that are not archived, saved from
the version it was edited from (409 otherwise) and ledgered as `bills.settings_changed` (the team IDs before and after;
Auditors only); and which key is in use, with a link to Admin › API keys. A team archived later loses the tool until it
is restored; its name stays in the setting.

**Limits and caching.** Each api instance keeps answers in memory: searches and lists 10 minutes, a bill 30 minutes, a
text a day (at most 30 texts), so a team reading the same bills spends little of the key's hourly limit. When a service
says the limit is reached (429) the api answers 429 with "Congress.gov (or GovInfo) has had too many requests with this
key this hour; try again later", and a timeout or failure 502, saying which service. A bill that does not exist is 404.

**Without the services.** With the emulators `BILLS=local` (refused outside them) answers from fixture bills,
H.R. 10538 among them, sending nothing anywhere; the integration tests and CI use it. Otherwise the api asks the
services.

**Legislation and the scorecard** *(added 2026-11-12, group e of the user's plan to draw people to the site)*. A
public **Legislation** page (`/legislation`) of the science, AI and longevity bills the legislative team follows, the
latest action first, each with its own page (`/legislation/{congress}-{type}-{number}`), and a **scorecard**
(`/scorecard`) of how each member of Congress voted on them against the party's positions, with a page per member
(`/scorecard/{bioguideId}`). Each of the four has its own link preview (§15) and share buttons, and the list pages and
each bill's page are in the sitemap. Anyone may read them, signed in or not, at `GET /v1/public/bills…` and
`GET /v1/public/scorecard…`; the team's search, watchlist, tags and notes stay team-only, as decided on 2026-11-07.

*The user's decisions (2026-11-12, each the option recommended):*
- *Which bills:* the team picks them from its watchlist: a bill is shown publicly only when someone with the tool says
  so on its page, filing it under a topic (Science, Artificial intelligence or Longevity). Nothing is shown by subject
  or search alone.
- *How a vote scores:* the team marks the party's position on each of the bill's roll calls, Yea or Nay (how a
  Transhumanist would vote), or none, which shows the vote but does not score it. Positions are per roll call, not per
  bill, since on a motion to recommit, say, Nay is the vote for the bill; the panel says so.
- *What is said publicly:* the team's notes stay private. Each public bill has a public summary of its own (plain text,
  up to 1,500 characters, may be empty) the team writes on purpose, shown as "Why the party follows it" beside the
  newest CRS summary.
- *Chambers and freshness:* both chambers from the start, and the worker reads each public bill again every six
  hours, so visitors never wait on Congress.gov.

*Showing a bill.* On a watched bill's page the team's **The public Legislation page** panel shows the bill or changes
it (`PUT /v1/bills/watchlist/{billId}/public`: topic, summary, positions by roll call, from the version edited, 409 if
stale; a position on anything but one of the bill's roll calls is refused) or takes it off (`DELETE …/public`, which
deletes the votes read for it that no other public bill has). Both are ledgered as `bills.public_changed` (the bill,
published, changed or withdrawn, and the topic, summary and positions after; Auditors only), since they are what the
party says in public. Who on the team did it is kept in the record and the ledger and never shown. A public bill cannot
be taken off the watchlist until it is taken off the public page (409), and at most 100 are public at once. The
watchlist marks the public ones. `bill_public/{billId}` holds the team's fields and a copy of what Congress.gov says
(title, sponsor, cosponsors, status, laws, the latest action, the newest 25 actions, the newest CRS summary, and the
roll calls from the actions), with when it was read; `bill_roll_calls/{chamber}-{congress}-{session}-{roll}` each roll
call with every member's vote.

*Where the votes come from* (checked 2026-11-12). A bill's actions on Congress.gov list its roll calls
(`recordedVotes`: chamber, Congress, session, roll number, when), each usually twice, under the chamber's action and
the Library of Congress's, whose fuller words are kept. A House roll call's question, result and members' votes come
from the Congress.gov API's House vote endpoints (`/house-vote/{congress}/{session}/{roll}` and `…/members`, by
Bioguide ID, with the same api.data.gov key); a Senate roll call's from the Senate's own XML
(`senate.gov/legislative/LIS/roll_call_votes/vote{congress}{session}/vote_{congress}_{session}_{roll}.xml`, no key),
whose senators carry the Senate's own IDs, matched to Bioguide IDs, and representatives to their districts, through
the `unitedstates/congress-legislators` data (§5.12), read once a day; a former senator it no longer lists keeps the
Senate's ID. Yea and Aye count as yea, Nay and No as nay; Present and Not Voting as not voting yea or nay. A roll call,
once held, does not change, so each is read once. Saving reads the bill and up to six of its roll calls while the team
member waits; the worker reads the rest. Each page links the chamber's own record of the vote (the Clerk's or the
Senate's).

*The scorecard.* Every member who was in a roll call the party took a position on, on any public bill: their name,
chamber, state, district and party as of their latest such vote, how many of their yeas and nays went the party's
way and how many did not, and how many of those roll calls they missed or answered Present, counted apart. The score
is the share of their yeas and nays that went the party's way ("80% (4 of 5)"); missing a vote does not lower it, and
someone with no yea or nay scored has none. The page sorts and filters by name, state and chamber; a member's page
lists every vote they cast on a public bill, newest first, scored or not. `scorecard` and `memberScorecard` in
`ustp-domain`.

*Kept current.* The worker's tick reads the public bills due again (six hours after the last read, half an hour after
a failed one or while some of a bill's roll calls are unread), at most 10 a tick and for at most 20 seconds, after
its other steps, writing only the copied fields, so the team's topic, summary and positions are never overwritten.
The worker reads the key as the api does, so Terraform gives it read access to the Congress.gov and FEC key secrets
and the deployment's FEC key (`api_keys.tf`, `run.tf`; *not applied to dev yet*: until then it falls back on the
shared `DEMO_KEY`, and a bill it cannot read keeps what it had and the team's panel says since when). The api serves
the public pages from Firestore, each instance keeping what it read for a minute (cleared on its own saves). With the
emulators `BILLS=local` gives a made-up bill, H.R. 6100, with two House roll calls and one Senate roll call voted on
by a few real members in made-up ways (`LocalRollCallSource`), so tests and local development send nothing anywhere.

*Not yet:* the House's votes before the 118th Congress (2023), which Congress.gov's House vote endpoints do not
have, so they show without members' votes; amendments' own roll calls that the bill's actions do not list; counting share buttons on these pages
(§10.9 counts only news and share-kit posts); and finding one's own representatives on the scorecard from a ZIP code
(the Candidates and Your area pages do that, §5.8, §5.12).

**Not yet:** state bills (Open States has them, as §5.11 notes); emailing the team when a watched bill moves; and
`/bill` in the members' room (§5.11), which may reuse this API.

### 5.15 The join funnel *(added 2026-11-10)*

Membership Admins can see where people stop on the way to taking part. Admin → Applications opens with a **Join
funnel** card: for a period (7, 30, 90, 180 or 365 days, UTC), of the people who made an account in it, how many
verified their email, applied to join, were approved, and then did one thing as a member, each step counted among
those who reached the one before, with its share of the step before. It also says how many times the Register page was
opened in the period (page opens from §10.7, not people), how many of the period's applications still wait and for how
long the oldest has, how many were rejected, the median time from applying to a decision, and of the approved how many
cast a ballot, started a course, joined a team, entered the members' room or posted in the forum.

- **Counts only.** The report names nobody and holds no account ID; who voted is not shown, only how many of the
  period's new members have.
- **Nothing is stored for it.** `GET /v1/admin/join-funnel?days=` (Membership Admins) reads records that exist anyway:
  `page_hits/register`, the accounts made in the period (at most 2,000, oldest first; a longer period is reported as
  cut short), their applications, and for each approved account the first record that says they voted (a participation
  record in an election that closed after the period began), started a course (`course_progress`), joined a team
  (`team_members`), accepted the room's terms (`room_consents`) or posted (`forum_posts`, `forum_comments`).
- **Who is left out:** accounts a Membership Admin added (§5.13) and test personas (§10.4), who never registered.
  Bootstrap admins are accounts like any other and are counted.
- **Verified** is the account's flag today, not when it was set (no time is kept); someone who applied counts as
  verified, since applying needs a verified address.

### 5.16 A new member's first steps *(added 2026-11-10; set by Membership Admins since 2026-11-12)*

An Active member's voting home (§10.5) opens with a short **Getting started** list, so that someone just approved is
not left to find everything alone. By default it has five steps: take a first course, join a team, say hello in the
members' room, post or comment in the forum, cast a first ballot. Each line links to its page and says in a sentence
what it is for.

- **Membership Admins set the list** *(added 2026-11-12, at the owner's request)*. Admin → Getting started (section
  `first_steps`, Membership Admins only, like the registration form; `GET|PUT /v1/admin/first-steps`) adds, edits,
  removes and reorders steps, with Restore the default, a preview with its own ticks, and the same 409 as the
  registration form when someone saved since the editor was opened. Each step has words (at most 80 characters), an
  optional sentence on what it is for (240), a link and a way to be ticked. At most 10 steps; none at all means nobody
  sees a list. `first_steps/current` keeps the list with a `version` counter (version 0 is the default, which nobody
  saved), and each save that changes something is ledgered whole as `first_steps.changed` with `{ version, steps }`.
  The rules are `checkFirstSteps` in `ustp-domain` (`membership/first-steps.ts`), checked in the browser and again by
  the API (400).
- **Links.** A page on this site, written as a path from its root (`/courses`, `/course/abc?lesson=2`; never `//host`
  or a backslash), or an `https://` address, which opens in a new tab and says so to screen readers. Nothing else
  (`http:`, `mailto:`, `javascript:`) is taken.
- **Ticked from records, or by the member.** Each step is ticked one of two ways. By one of the site's own records,
  the same the join funnel counts (§5.15): a course started, a place on a team, the room's terms accepted, a post or a
  comment, a ballot cast in any election. Each of these five can tick one step only, so one thing done never ticks two
  lines. Or, for anything the site cannot see (reading the bylaws, following the party's social accounts), **the member
  ticks it themselves** (the owner's choice, 2026-11-12): the step has a box beside its link, and
  `PUT /v1/me/first-steps/{id}` with `{ done }` ticks or unticks it, for an Active member only (403), and only a step on
  the list that members tick (404 for one not on it, 409 for one the site ticks). Ticks are kept by step id in
  `first_step_ticks/{accountId}`, so they follow the member across devices and stay when a step's words change; a step
  taken off the list takes its ticks with it, and the member's next tick drops them. A member's ticks are their own
  note and are not ledgered. Deleting an account deletes them (§4).
- `GET /v1/me/first-steps` answers `{ memberSince, done, steps, ticked }`: when they became a member, which of the
  five records they have, the list as set, and their own ticks. Someone who is not an Active member has no list.
- **Only what they can reach.** A step whose page the navigation settings hide from the member is left out: a link to
  `/courses` or `/course/…` needs the Course menu link, and `/teams`, `/forum`, `/room`, `/ballot` and the other menu
  pages need their own (`firstStepMenu`). Other pages, and addresses elsewhere, are always shown.
- **It goes away.** The list is shown until every step on it is done, or the member presses Hide, which is kept in
  that browser only; a member who hid it does not get it back when steps are added. Once a member ticks a box the list
  stays until they leave the page, so ticking the last step does not take it away under the pointer. It says how many
  are done and how its steps are ticked, and each step's state is in its text for screen readers.
- A member who joined long ago and never did a step sees it too: it is a list of what they have not tried, not a
  welcome that expires.

### 5.17 Race pages and people's pages *(added 2026-11-12)*

The first group of the user's plan to draw people to the site (§15, "Link previews"): a public page for each state's
federal races and each seat in the U.S. House, "2028 candidates in CA-12", that search engines list and people share,
saying who runs and who holds the seat now, from the same public records as the Candidates and Your area pages
(§5.8, §5.12), with the Transhumanist Party's own candidates first; and a page for each public-record person with an
official ID. Decided with the user (2026-11-12): addresses `/races/ca` and `/races/ca/12`, not `/ballot/…` (the party's
own ballots); states and House seats only, not state legislative districts (holders only with an Open States key and
candidates only in California, so most such pages would be thin); and a page of their own, listed in search, for each
person with an FEC candidate ID or a Congress Bioguide ID.

- **Addresses.** `/races` lists every state, a link each, and reads nothing. `/races/{state}` is a state's page (its
  two letters in lower case) and `/races/{state}/{district}` a House seat's: the district's number from 1 to the
  state's seats with no leading zero, or `at-large` for a state with one seat, DC's and the territories' delegates
  included. Anything else (`/races/CA`, `/races/ca/012`, `/races/wy/1`) is no page: a 404 at once, no record read, so
  each page has one address (`racePlace`). The seats are the 2020 apportionment's (`HOUSE_SEATS`, through the 122nd
  Congress; a test checks the 435); a seat's Census GEOID is the state's FIPS code and its two digits, `00` at large and
  `98` for DC's and the territories' delegates (`seatGeoid`). Titles: "2028 candidates in CA-12", "2028 candidates in
  California", "2028 candidates for Wyoming’s at-large congressional district". The year is the next federal general
  election's (`nextFederalElectionYear`: this year's until its day is over), so after 2026's the pages are for 2028.
- **A seat's page**: its district's outline (on the map where it is set up, §5.8); the party's candidates for the seat
  (members' approved candidacies for that House seat, elections not over); who holds it now (the congress-legislators
  data); who runs (the FEC's candidates who have filed for that election, are active and have reported raising money,
  and in California the Secretary of State's list over them, as in §5.12), a public-record person who is one of the
  party's candidates (`samePerson`) listed once, as the party's; biographies, offices held and photos from Wikipedia
  and Wikidata (§5.12); share buttons; and when the records were read. Nobody listed from public records has been
  reviewed or endorsed by the party, and the page says so.
- **A state's page**: the President's race in a presidential year (or when anyone is listed), the Senate (who holds
  both seats and who runs; when neither seat is elected that year, by the Senate's classes, `senateUp`, and nobody runs
  in a special election, its card says there is no election for it), the statewide offices only when the state's own
  list names candidates (California, in the years it elects them; no record the pages read lists who holds them, and
  the communications team's entries, §5.12, are not on these pages), every one of the party's candidates in the state
  at any level, and a line per House seat with who holds it, how many run and the party's candidates there, each
  opening the seat's page. DC and the territories have no Senate card.
- **A person's page**, `/people/{id}`: `id` an FEC candidate ID (`H8CA49058`) or a Bioguide ID (`L000593`)
  (`PERSON_ID`); people only on Google's ballot or a state's list have no stable ID, and no page. It shows them as their
  race's records list them: office and seat, party, the incumbent mark, their links (website, contact form, FEC filing
  or Congress biography), biography, offices held and photo with its credit; their other part (a member of Congress's
  own candidacy for the seat, or the candidate who holds it now, the same seat and the same person by `samePerson`);
  everyone else listed for the same office and seat, each linking to their own page; their race's page; and share
  buttons. A 404 when no record of this election lists them. Every person with a page links to it wherever they are
  listed: on the race pages and on the Candidates and Your area pages (the badge icon by their name, and *Their own
  page* in their dialog).
- **The records, read once a day for everyone.** A state's records are read for all its federal races at once
  (`ContactSource.forState`): the FEC's Senate candidates; its House candidates for the whole state in one list, 100 a
  page, each placed in its district by number; the members of Congress; and in California the state's list (its
  statewide offices, the Senate and each House seat, eight races at a time; not President). The presidency's are read
  apart, from the FEC (`forNation`). What they said is kept in `race_records/{state}` and `race_records/US` (§11) with
  when it was read and when it is read again: a day later, or an hour when a record did not answer, the last full
  answer being kept meanwhile rather than replaced by fewer people. Every api instance shares them, each keeps the
  latest in memory, and reads each key once at a time. So a crawler reading all 497 race pages costs the FEC a few
  requests per state a day, well within an api.data.gov key's 1,000 an hour. Profiles are not stored (each instance
  keeps them a day, §5.12). No ZIP code is involved, so Google's ballot data, which may not be kept (§5.12), is never
  asked for or kept here, and Open States is not asked either (no state legislators on these pages). The routes say
  `Cache-Control: public, max-age=300, s-maxage=3600`, so Hosting's CDN answers most reads; a candidacy approved is on
  them within an hour.
- **Search and sharing.** The sitemap (§15) lists `/races`, every state's and seat's page, and the page of each person
  the records of this election hold (only their IDs are read for it), each without a date. Each page has its own link
  preview (§15): a race page's title, who holds the seat, how many run and the party's candidates there; a person's
  name, office, seat, party and whether they run. A preview never waits for the records, since sites wait a few seconds
  at most: before a state's records are first read it says what the page is, without people. The share buttons are
  §10.9's; their presses are not counted here (counts are kept for news and share kit posts).
- **Linked from the Candidates page** (§5.8): *Every state's races for Congress, a page each*, and for an area or a
  state chosen there, buttons to its state's page and its House seats' pages. Page visits are counted as four pages
  (§10.7).
- **Code.** `ustp-domain/candidacies/races.ts` (seats, addresses, Senate classes, titles, the views);
  `apps/server/src/candidacies/`: `races.service.ts`, `race-record.repository.ts`, `race-preview.ts` and
  `contact-source.ts` (`forState`, `forNation`; `LocalContactSource` gives everyone an ID of an official record's shape,
  so the emulators have people's pages); `apps/web/src/candidacies/`: `RacesPage.vue`, `RacePage.vue`,
  `PersonPage.vue` and `race-text.ts`.

### 5.18 Referral links and the team leaderboard *(added 2026-11-12, the party's decisions)*

Members bring in most new members, so each Active member has a link of their own to the Register page, and teams can
see which of them brought the most people in.

- **The link.** The Account page's **Invite people to join** card (Active members only) shows the member's link,
  `/register?ref={code}`, with Copy and Share (the browser's own share sheet where it has one). The code is eight
  letters and digits from 31 that cannot be mistaken for one another (`referralCodeFrom` in `referrals/` of
  `ustp-domain`), made the first time the member asks (`GET /v1/me/referrals`), and kept in `referral_codes/{code}`
  (whose it is) and `referral_links/{accountId}` (theirs). It is not the account's ID.
- **Following it.** The web app reads `ref` from the address someone arrives at, keeps the code in that browser
  (`localStorage`, the newest link opened winning) for `REFERRAL_KEPT_DAYS` (30), and takes it off the address, so a
  link copied from the address bar is not someone else's. When that person applies, the Register page sends the code
  with the application (`referralCode`); the api looks it up and records only whose link it was on the application
  (`referredBy`). A code that is no one's, or the applicant's own, names nobody and never refuses an application. The
  browser forgets the code once the application is in.
- **Credit on approval** *(the party's choice)*. Someone counts for the member whose link they came by when a Membership
  Admin approves their application, never before, so a made-up application earns nothing; each person counts once, to
  the link of their first approval. Nothing is stored for it: the counts are read from the applications themselves
  (`referredBy` and the decision).
- **What the member sees.** On the card, how many joined by their link and how many applied and wait for a decision.
  Never who: the people who came by it are not told whose link it was, and the member is not told who they are.
- **The leaderboard** *(members only, the party's choice)*. On the Teams page, for Active members, and for the
  Membership, System and Site Admins who run teams (403 for anyone else; `GET /v1/referrals/leaderboard?days=`, the last
  30, 90 or 365 days or all time): the teams not archived, ranked by how many people joined in the period by the links
  of their members who are Active now (leads included), the viewer's own teams marked, and how many joined by any
  member's link. Someone on two teams counts for both. Teams' totals only: nobody's own count is shown to anyone else.
- **Deleting an account** deletes its code, so the link stops naming anyone. Applications keep `referredBy` as an
  account ID, as they keep `decidedBy`.
- **Where visitors came from** (§10.7) counts arrivals by a referral link too, never whose.

## 6. Elections

### 6.1 Lifecycle

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Scheduled: schedule (two-person) — definition frozen, roll approved, seed committed
  Scheduled --> Open: opensAt (worker)
  Open --> Closed: closesAt (worker) — final seal
  Closed --> Certified: certify (two-person) — results signed
  Draft --> Cancelled
  Scheduled --> Cancelled: two-person
  Open --> Cancelled: two-person, emergency only
  Cancelled --> [*]: delete (one Election Admin) — only if no ballot was cast
```

Spec §4 lists Draft → Scheduled → Open → Closed → Certified. This design adds **Cancelled** and makes
**scheduling** a two-person action, because freezing the contest rules matters as much as freezing the roll.

**Draft → Scheduled** (implemented in M2b): the Election Admin's request carries the current `definitionHash` and the
approved roll. When the Auditor approves, the server **recomputes the hash from the stored contests, candidates and
proposal texts** and refuses if anything changed since the request (the Auditor approves only what they saw), re-runs
`validateDefinition` (voting must still open in the future), and checks the roll is still the approved one. A fresh
32-byte tie-break seed is generated and stored in Secret Manager under a new secret per attempt (Secret Manager is not
transactional; the election records `tieBreakSeedRef`, the secret's ID, for the attempt that committed). Only its hash
`tieBreakSeedCommitment` is published. One ledger entry, `election.scheduled`, records the definition hash, roll
root and count, seed commitment and voting window. From then on nothing in the definition or roll can be edited.
Planned: warn when the roll is too small for the anonymity threshold (roll < 3k). Before requesting, an admin can
run the advisory election setup check against the bylaws (§6.9), and the editor notes contests that fill only some of
an office's seats; neither gates the request.

**Scheduled → Open → Closed** (implemented in M3a, the worker's clock on every tick): for a scheduled secret election
the worker first creates its ballot-pool key version ([§7.3](#73-ballot-pool-encryption)) and records it as
`poolKeyVersion`. At `opensAt` it opens the election — only once that key is ready, and only if the stored contests,
candidates and proposal texts still hash to the frozen `definitionHash` (otherwise the tick fails loudly and the election
stays scheduled). At `closesAt` it closes it. Each transition re-reads the election in a transaction (an election
cancelled meanwhile is left alone, and overlapping ticks move it once) and ledgers `election.opened` (definition hash,
window, pool key version) or `election.closed`, with actor `system`. Once an election is open, the same tick starts
emailing everyone on its roll that it is time to vote, once each, and a day before it closes reminds those who have
not voted ([§6.8](#68-election-notices-added)).

**Closed → results** (implemented in M4a): once every ballot is sealed (`sealedAt`, §7.2), the worker tallies the
election on the same tick and publishes provisional, signed results ([§9](#9-tallying-ustp-tally)). The election stays
Closed until certification moves it to Certified.

**Closed → Certified** (implemented in M4b, two-person `election.certify`): an Election Admin who is not a candidate
requests certification of a closed election's provisional results; the request names their `resultsHash`, and is
refused before the results exist or when an office its contests fill does not exist. An Auditor who is not a candidate
approves; in the decision's transaction the server re-checks that the election is still Closed and the results are
still provisional with exactly that hash, marks the results `certified` (`certifiedAt`, `certifiedLedgerSeq`), moves
the election to Certified (`certifiedAt`), creates a term of office for every winner of a contest tied to an office
(§6.4), and ledgers `results.certified` (`electionId, resultsHash, approvalId, terms`) and one `position_term.created`
per term. On its next tick the worker destroys the election's ballot-pool key version (§7.3).

**Cancelling** a draft is a single Election Admin action; cancelling a scheduled or open election is two-person
(`election.cancel`, approved only if the election is still in the state it was requested from). Both are ledgered.

**Deleting** a cancelled election nobody voted in removes it for good (`POST /v1/admin/elections/{id}/delete`, with a
written reason). One Election Admin does it at once, as for cancelling a draft: not a candidate in the election, and
signed in within the last 15 minutes, since nothing can bring it back. In one transaction the server re-reads the
election and refuses unless `checkElectionDeletable` in `ustp-domain` passes: the election is Cancelled, it has no
participation records (no ballot was cast, whatever its state when cancelled; an approved roll does not count), and
the worker has destroyed its ballot-pool key version, which it finds only through the election (§7.3; within a minute
of cancelling). It then deletes the election document and everything under it (contests, candidates, and the empty
participation, pool and sealed-block collections), every voter roll snapshot of the election, and requests about it
that are still pending, and ledgers `election.deleted` (`electionId, title, reason`, the admin as actor). After the
commit it deletes the election's tie-break seed secret; a failure there is logged and leaves only an unused secret.
What stays: every ledger entry about the election (public ones such as `roll.approved`, `election.scheduled` and
`election.cancelled` still verify by their inclusion proofs, §8.2), decided requests (the record of who approved
what), and proposal texts, which elections share. The public record and the admin view answer 404 afterwards; the
verify CLI, asked about a deleted election, checks instead that its `election.deleted` entry follows its cancellation,
is its last entry, and that no entry records ballots sealed for it. The election editor offers Delete on a qualifying
cancelled election (the detail's `ballotsCast` says how many ballots were cast) and explains when it cannot. What it
gives up: an election that was scheduled, and perhaps opened, loses its published definition and roll; its ledger
entries still hold their hashes, so nobody can quietly rewrite what was scheduled, but the texts themselves are gone.

**Deleting a rehearsal** *(added)*: where testing mode is on (§10.4, never in production), a rehearsal, an election
whose approved roll is test voters only, can also be deleted once it is certified or cancelled, whatever was cast in
it, so a demonstration can run through voting and certification and then be cleared away. `checkElectionDeletable`
takes whether the roll is a rehearsal, whether testing mode is on and how many terms of office the certification
started: a closed rehearsal must be certified first (a closed election cannot be cancelled), its ballot-pool key must
be destroyed as above, and one that seated anybody in an office stays on record, since its terms are part of the
office holders' history. The delete also removes `results/{electionId}`, and its ballots, participation records and
sealed blocks go with the election's subcollections; a rehearsal's roll is at most 50 test voters, so this fits the
one transaction. The `election.deleted` entry adds `rehearsal: true` and `ballotsCast`. The verify CLI accepts a
deletion after `results.certified` only when the election's `roll.approved` entry records a roll of test voters only,
and reports it as a rehearsal; what the deletion entry says about itself is not taken on trust. The editor shows
Delete on a certified rehearsal too (the detail's `ballotsCast` and `officeTerms`). Where testing mode is off, a
rehearsal is held to the rule above.

**Workflow in the election editor** *(added)*: the editor shows where the election is in this lifecycle and what its
next step waits on, as swim lanes of who does each step, with the current step highlighted, and beside them the same
steps as a list. The
steps are Draft (readiness checks, voter roll, scheduling), Scheduled, Open, Closed (ballots sealed, results computed,
certification) and Certified, with Cancelled and Deleted as the ways out. `electionProgress` in `ustp-domain` works
them out from the admin view of the election (`ElectionDetail`) and the time: each step is done, current (exactly
one), to come, possible (a way out still open) or not reached (after a cancellation; cancelling once closed). The draft
steps follow the editor's own order, so a roll approved before the checks pass shows as done out of order; a
cancelled election keeps the steps it reached, read from `scheduledAt` and `openedAt`, and Deleted stays possible
while the rule above can still be met (nobody voted, or a rehearsal that seated nobody, where testing mode is on). What it waits on is what the data says, nothing more: an Election Admin's request (roll,
scheduling, certification) or fixing what the readiness checks list; an Auditor's decision on a pending request
(roll, scheduling, certification, cancellation), with the time it was asked; or the worker's tick (§13), for a
secret election's pool key, the opening or closing time (or, once it has passed, the next tick), sealing, the tally
and destroying the pool key.

The swim lanes have a lane for each who acts: the Election Admin, who builds the ballot and requests the roll,
scheduling, certification and cancelling, cancels a draft at once and deletes; the Auditor, who approves each of those
requests (§10.2); the worker, which on its clock makes and later destroys a secret election's ballot key, opens and
closes voting, seals the ballots and counts them; and the voters, the members on the roll. Across the lanes is a band
for each state, Draft to Certified, then Cancelled and Deleted as the ways out, and in them the actions in the order
they happen, an arrow from each to the next (a request and its approval side by side in one row). A secret
election's key steps are left out of a roll-call one. Each action's status is its step's, made finer by what the
election waits on: while an Auditor's decision is awaited, the Election Admin's request is done and the decision is
current; while voting is open, voting is current until the closing time and then the worker's closing; a cancelled
election shows the way it was cancelled as done and the step it would have taken next (opening, closing) as not
reached. `swimLanes` in the web app works this out from `electionProgress`, so the lanes and the list never disagree.
The lanes are an SVG the app draws itself from fixed labels, never an election's own text, laid out to the width of
the card (at most 640 px), so the text stays at 12 px from a 320 px phone up; each action's status is marked with a
symbol as well as a colour, in each theme's palette. The list is what a screen reader reads (the lanes are one image
to it): an ordered list with `aria-current="step"` on the current step and its status before every step's name. It
shows nothing the editor did not already hold: no ballots, no participation, no names. It reflects the page as
loaded, apart from the times, which it rereads every 30 seconds; reloading shows what the worker has done since.
(Until 2026-10-26 the picture was a flowchart of the steps alone, drawn with Mermaid, which the editor loaded on its
own and the service worker kept out of the app shell; the lanes need no library.)

The emails to voters (§6.8) go with the steps *(added 2026-10-27)*. In the Open band the worker "Emails the roll",
with an arrow on to "Vote", and before the close (a day, or the lead time System Admins set) "Sends a reminder" to
those who have not voted, before it closes voting; an election open no longer than the lead time has no reminder, so
its lanes leave it out. In the list, after Open for voting, "Email to voters" says what the emails are ("Official
election notices: they go out whatever members' newsletter and announcement choices, but not to a member who
unsubscribed from all email or whose email an admin stopped. Counts only; who each went to is not shown.") and, for each, the line the editor's "Email to voters" card shows: how many of how many it went to, or
when it will go, or why it will not. Their status comes from `noticeSteps` in `ustp-domain`, from the notices' counts
(`GET …/notices`, one request shared with the card, which rereads it while an email is due or going out) and the
election alone: sending or due now is current, sent is done, and an email that will not come is not reached: switched
off by a System Admin, no contact for questions set, email not set up in the deployment (`MAIL_TRANSPORT=off`, so
nothing is sent until Amazon SES is), a rehearsal outside testing mode, the reminder of a short election, or voting
closed before it went. The emails never hold the election up, so they are never its current step: the list item has a
status marker and its status in words ("Sending", "Sent", "To come", "Not sent") but no `aria-current`. Who each email
went to is not shown, as on the card.

**Calendar event** *(added)*: `GET /v1/public/elections/{id}/calendar.ics` is the voting window as one iCalendar event
(RFC 5545, made by `votingCalendar` in `ustp-domain`): `UID` the election ID (a UUIDv7, as RFC 7986 recommends),
`DTSTART` `opensAt` and `DTEND` `closesAt` in UTC, `SUMMARY` "USTP vote: " and the title, the election's description
and the ballot page's address in `DESCRIPTION`, the ballot page as `URL`, `DTSTAMP` the time it was made, and
`TRANSP:TRANSPARENT` so a week of voting does not show as busy. It is served for every election past its draft and holds
only what the public record shows, so it is one file for everyone: the link carries no credentials and says nothing
about who is on the roll. No page links to it any more (the ballot list and the ballot page did, as "Add to
calendar", until 2026-10-26); the address stays public, for anyone who wants the event. The window is
frozen at scheduling and drafts are never published, so a downloaded event's times cannot go stale and `SEQUENCE`
stays 0. Cancelling is the one change: the event becomes `STATUS:CANCELLED` with `SEQUENCE:1`, which replaces the
earlier copy when the file is opened again, but a file already imported is not updated by itself. Once a cancelled
election is deleted, the file answers 404, like its public record. A feed a calendar subscribes to (every upcoming
election the voter is on the roll for) is not offered: it would need a secret URL per voter, and whoever holds that
URL, the calendar service included, would learn which rolls the voter is on.

### 6.2 Contests

One election = one ballot with any mix of contests (spec §1.1). Each contest is one of:

| `kind` | Covers (spec §1.1) | Selection on a ballot |
|---|---|---|
| `proposal` | Platform/bylaw proposals: Yes / No / Abstain, configurable pass rule and quorum | `"yes"` \| `"no"` \| `"abstain"` |
| `choose_n` | Plurality (seats 1, max 1), block (seats N, max N), approval (max = all candidates); optional support floor | array of candidate IDs (`[]` = blank) |
| `irv` | Single-seat instant-runoff | ranked array of candidate IDs, most preferred first (`[]` = blank) |

Voters may skip a contest (undervote). Rules are in [§9](#9-tallying-ustp-tally).

### 6.3 Roll snapshots

An Election Admin requests a snapshot (implemented in M2b): eligibility criteria (default: status `Active` at
`asOf`; see Q3), the sorted list of eligible `accountId`s, its count and a Merkle root over
`H(JCS({v: 1, electionId, accountId}))` (`rollMerkleRoot` in `ustp-domain`; a member can be given their own inclusion
proof). The snapshot is written to `eligibility_snapshots/{snapshotId}` as `pending` with a `roll.approve` request.
An Auditor (≠ requester, and not a candidate in the election) reviews the names and approves; the snapshot becomes
`approved`, the election points at it, any previously approved roll is `superseded`, and `roll.approved` is ledgered.
A rejected snapshot is marked `rejected`. The roll is frozen from then on: later status changes do not alter it (Q4),
and nor does deleting a test voter it holds (§10.4). Every roll entry carries equal weight.

*Future work: a Core Ideals criterion.* The application's second membership question (§5.2) tells applicants that
voting on platform planks and the party's structure may, at the Chairman's discretion, be limited to members who
answered Yes. Rolls do not use the answer yet. `members/{accountId}.agreesWithCoreIdeals` keeps it for a criterion such
as `{status: 'active', agreesWithCoreIdeals: true}`, which would be recorded in the snapshot, the request payload the
Auditor approves and the signed roll statement like `testVotersOnly`. Still to decide: who switches it on for an
election (the Chairman, through the Election Admin who requests the roll?), and what happens to members who joined
before the question (null: never asked).

**Rehearsal rolls** (testing mode only, §10.4): `POST …/roll` with `voters: 'test_voters'` snapshots only the Active
test voter personas, so a rehearsal's turnout and quorum are its own and not diluted by real members. Its criteria
are `{status: 'active', testVotersOnly: true}`, and that is recorded wherever the roll is: in the snapshot, in the
request's payload (so the payload hash the Auditor approves covers it), in the `roll.approved` entry that copies the
payload, in the roll statement the worker signs, and in the public record's `roll.criteria`. An ordinary roll keeps
exactly `{status: 'active'}` and has no `criteria` in its payload, so rolls already signed still verify. The api
refuses a rehearsal roll where testing mode is off (403), and so do the roll and schedule approvals, which check
again; with no Active test voters the request gets 409.

The snapshot document holds the whole sorted list, about 25,000 members within Firestore's 1 MiB document limit (the
spec's scale is 1,000–5,000); the casting check in M3 reads it once per instance (it never changes), so a separate
`roll_entries` collection is not needed until rolls outgrow one document.

**Signature** (implemented in M2c): on its next tick after approval, the worker signs
`rollStatement = {v, type: 'roll', electionId, snapshotId, criteria, asOf, count, merkleRoot, approvalId}` with the
`audit-signing` key ([§8.3](#83-ledger-blocks-blocksindex)) and stores it as the snapshot's `signature`. The api never
signs, so signing waits for the worker (≤ 1 minute); scheduling does not wait for it. A roll superseded before the
worker got to it is still signed, since it was approved.

### 6.4 Proposals and positions

- `proposal_snapshots` freeze the exact title and text of a proposal with its content hash
  `H(JCS({v: 1, title, body}))`, or for a bylaws amendment `H(JCS({v: 2, title, body, amendment}))` (§6.6); they are
  immutable, and a proposal contest points at one. Proposals are entered in the admin console, or put on a ballot from
  the forum by an Election Admin (§5.9; Q6). The review that admits a text to the ballot is the Auditor's approval of
  the scheduling request, which covers the whole definition including every proposal's content hash; a separate
  `proposal_reviews` collection is not used.

### 6.5 The election definition (implemented in M2a)

Drafts are edited piecewise (election, contests, candidates). `buildDefinition` in `ustp-domain` assembles them into
one canonical object: election fields, then contests in order, each with its `ustp-tally` spec, its proposal's
snapshot ID and content hash, and its candidates in the order the spec lists them. `definitionHash = H(JCS(definition))`
is shown live in the editor and to Auditors, and `validateDefinition` lists what blocks scheduling (no contests,
voting not in the future, missing proposal text or candidates, any `ustp-tally` spec problem such as more seats than
candidates). Scheduling (M2b) freezes exactly this hash. Contest and candidate IDs are random Firestore IDs, or those
an election package (§6.7) or the ballot builder (below) gives; all fit the `ustp-tally` ID pattern. Only drafts can be
edited.

**The ballot builder** *(added 2026-10-28)*: the election editor builds a draft's ballot in place, the way a form builder
does, rather than in a dialog per contest.

- **As voters will read it.** The ballot's title, description, voting window and secrecy come first (the anonymity
  threshold under More settings), then each question as a card in ballot order: its number, the question, an optional
  description, its rules in the words the ballot page uses (`rulesText`), and its options with the control voters will
  see beside each (a circle, a box, a rank), or for a proposal the text voted on.
- **Types in plain words.** A question is added with one click by its type: Yes / No / Abstain (a `proposal`, passing
  by more than half of yes + no), Choose one (`choose_n`, one seat, one choice), Choose several (`choose_n`: how many
  win, 1 to start with, and how many each voter may tick: as many as there are options, which is approval voting, or up
  to a number) and Rank in order (`irv`). Changing a question's type keeps its options in the page, so switching back
  brings them back. The rarer rules are folded under More rules, with a line saying what they are: the pass rule (the
  presets, or a rule no preset matches, kept as it is), quorum as a share of the roll and as a number of ballots, the
  support floor, the most a voter may rank, and the office the winners take up (§6.4). A question read and saved
  unchanged gives exactly the stored contest, so the hash changes only when the ballot does (a share stored as 1/3 stays
  1/3 while its percentage is not edited).
- **Options in place.** Enter adds the next option and Backspace in an empty one removes it; an empty option is a
  placeholder and is not saved. Each option's menu moves it up or down, duplicates it (without its member link, since a
  member stands once in a question), adds a statement, and unlinks it. Typing two or more letters of a name offers, under
  the option, up to three Active members it matches (the member search, below), reached with the down arrow or Tab;
  linking one gives the option the member's legal name, and renaming a linked option to another name unlinks it.
- **Proposal texts** are written in place, or one already captured is chosen, bylaws amendments among them (§6.6; shown
  with their changes, never edited here). Leaving the text's field with changes captures it as a new proposal text,
  titled as the question then is, and attaches it; the text it replaces stays in the record, since proposal texts never
  change (§6.4). Until then the save bar says the text is saved on leaving its field.
- **Moving, copying, deleting.** Questions and options move by dragging their handle, by Alt+↑ and Alt+↓ in their
  fields, and by buttons (a question's Move up and Move down, an option's menu), so every move has a keyboard way and a
  single-pointer way (WCAG 2.5.7). Duplicate puts a copy with new IDs after the original. Delete takes effect at once,
  and Undo in the save bar puts back what was deleted (the last 20 questions and options), under the same IDs.
- **Autosave.** There is no Save button: a change saves itself once typing pauses (0.8 s), or at once when a question
  is added, moved, copied or deleted. Saves run one at a time in the order the changes were made, so a question is
  created before the order that lists it, and deleting a question drops any save of it still waiting. A field the rules
  refuse (an empty question, a percentage over 100) says why under itself and is not sent until it is fixed; what only
  blocks scheduling (no options yet, no text) is said on the question as what is left to finish it. A bar at the bottom
  of the window, while the ballot is in view, says "All changes saved", "Saving…", "Not saved: fix what is marked in 2
  places" or why the server refused, with Try again and Reload the ballot. Leaving the page saves what is waiting first,
  and asks before leaving anything that cannot be saved; closing the tab with changes unsaved asks the browser's
  question. Once saving pauses, the editor rereads the problems, the hash, the workflow and the setup check.
- **Preview as voter** opens the ballot page itself (`/admin/elections/{id}/preview`, Election Admins and Auditors)
  with the definition the draft would freeze if it were scheduled now, built in the browser by `buildDefinition` from the
  editor's view of the draft. Every question can be answered as voters will answer it; a banner says it is a preview,
  its review dialog has nothing to cast, and nothing is sent or published.
- **The api.** `PUT /v1/admin/elections/{id}/questions/{contestId}` saves one question whole, in one transaction:
  `{contest, candidates, position?}`. `contest` takes the fields of `POST …/contests`, except that a proposal's
  `proposalSnapshotId` may be null until its text is chosen (the draft then lists that among its problems); `candidates`
  are the options in ballot order, each with the ID the builder gave it (the `ustp-tally` pattern, as in a package). It
  creates the contest when none has that ID, at `position` (renumbering the questions after it) or last, and otherwise
  replaces its rules, keeping its place; options it lists are created or replaced, and those it leaves out deleted. The
  piecewise endpoints' rules all hold (`planQuestion` in `ustp-domain`): a draft, an admin who is not a candidate, an
  existing proposal text and office, amendments that fit (§6.6), an Active member for each account newly linked and
  never the admin's own (a link already there is not checked again, as below), a member at most once in a question, and
  no option that is another question's (409). `PUT /v1/admin/elections/{id}/question-order` takes every question's ID
  once, in the new order (`planQuestionOrder`; 409 when the list is not the ballot's questions, which means the page is
  out of date). Like every draft edit, neither is ledgered. Because the builder chooses the IDs, saving a question again
  changes nothing, and undoing a delete puts back exactly what was deleted, definition hash included (tested). The
  piecewise endpoints stay for the API's other clients.
- **Read only.** Auditors, and everyone once the election is scheduled, see the ballot as stored: the details as facts,
  and each question with its rules, candidates (statements shown, member links marked) and proposal text with its
  content hash.
- `positions` define offices (title, seats, term length). Certifying an election that fills an office creates
  `position_terms` that reference the certified results hash. Ending a term early is a two-person action, and so is
  appointing someone to an office without an election (added in M5). Implemented in M4b:
  - **Offices** (`positions/{positionId}`, a slug: `{title, description, seats, termMonths, definedAt, approvalId}`)
    are defined or changed by one Membership or Election Admin, at once and with a written reason
    (`POST /v1/admin/positions`; `position.defined` ledgered with that admin as actor and the reason; `approvalId`
    null). Changing an office does not touch terms already running. Until USTP chose otherwise, defining an office
    was `position.modify` with `{change: 'define', position}`, approved by an Auditor; requests made that way can still
    be decided until they expire (then `approvalId` names the request), and nothing creates new ones. What it gives
    up: one admin can create an office, or change its seats or term length, without a second person; the change is
    public in the ledger, and an election that fills the office is still frozen and approved by an Auditor at
    scheduling, and its results certified by one.
  - **Contests fill offices:** a candidate contest may name a `positionId` while the election is a draft (it must
    exist); it is part of the frozen definition, so the Auditor scheduling the election sees which office each contest
    fills. Proposals cannot fill an office.
  - **Terms** (`position_terms/{termId}`: holder name and account if the candidate had one, contest, election,
    `startsAt`, `endsAt`, `resultsHash`, `status`) are created by certification, one per winner, starting at
    certification and lasting the office's `termMonths` (same day of the month, or its last day). Ending one early
    (resignation, removal) is `position.modify` with `{change: 'end_term', termId}`; the holder may neither request
    nor approve it (`position_term.ended` ledgered).
  - **Appointments** *(added)*: a term can also come from an appointment instead of an election: for an office no
    election has filled yet (its first holders when the system starts, including people already serving then), or
    for someone who must be appointed between elections (to fill a vacancy, or as an interim holder). An appointment
    is the two-person action `position.appoint` (§10.2), never one person's: a Membership or Election Admin, the
    roles that define offices, asks (`POST /v1/admin/positions/{id}/appointments` with the member's `accountId`, the
    dates and a written reason) and an Auditor approves. The request's subject is the appointee's account, so the
    appointee may neither ask nor approve, and only one appointment per member waits at a time. The rules are
    `planAppointment` (at the request) and `appointTerm` (in the decision's transaction, with the approval's time) in
    `ustp-domain`, which check the same things again:
    - **Only an Active member** can be appointed, read from their member record as for linking a candidate (§6.5).
      The term carries their account and their legal name as the request recorded it, which is what the Auditor saw.
    - **Dates:** the term starts when the appointment is approved, or on an earlier date the request gives, for
      someone already serving when it is recorded; never a later one, since an appointment takes effect when it is
      approved. It ends on a date the request gives, or after a number of months, by default the office's
      `termMonths`, counted with `addMonths` as for elected terms. It may be shorter than a full term (to the end of
      a vacated term, or until the next election) but never longer than the office's `termMonths` from its start, and
      it must not already be over when it is approved.
    - **A sitting holder is never displaced:** an appointment only fills a free seat, so it is refused while the
      office has as many active terms as seats, and for a member who already holds the office. To replace someone,
      end their term first (`position.modify` as above, approved by an Auditor), then appoint. A term counts as
      active until it is ended, whatever its end date (whether holders serve on until a successor is chosen is Q1).
    - **The reason is required and public.** It is in the request (`approval.requested`, Auditors only) and in the
      `position_term.appointed` entry, which is public like `position_term.created` (`termId, positionId,
      holderName, accountId, startsAt, endsAt, reason, approvalId`, the Auditor as actor), so it should name the
      authority for the appointment (the bylaws article, the officers' vote). The term records `basis:
      'appointment'`, the request's `approvalId` and the reason, and no election, contest or results hash. Elected
      terms record `basis: 'election'`; those certified before appointments existed have no `basis` and are elected.
    - **Ending an appointed term early**, or removing an appointee, is the same `position.modify` `end_term` request
      as for an elected term, approved by an Auditor, which the holder may neither request nor approve.

    In the web app, the Offices tab offers Appoint on each office and the member profile (Membership Admins, §5.2)
    Appoint to an office. Both ask for the member (the profile's own member there), the office, the dates and the
    reason, show the term's dates before sending, explain a refusal with the same rules, and list the appointments
    and term endings waiting for an Auditor, who decides them in the Approvals tab. The member is found with the
    candidate search (§6.5), which Membership Admins may use for this.
  - **Public:** `GET /v1/public/positions` lists the offices and their active terms, each marked elected or appointed
    (`basis`); office holders are public, like the results and appointments they come from. The web app's Offices
    page (`/offices`, public) shows each office's holders, since and until when, and for an appointment that it was
    one and why; by default it is in everyone's menu, signed out too (§10.5). Administrators see every term in the
    console's Offices tab.

**Candidates who are members.** A candidate is the name the ballot shows, and may be linked to the account of the
member standing (`accountId`). The link is what recusal checks (§10.1, §10.2) and what a term of office and the Members
tab use to name the holder (§6.4, §5.2); it is not part of the definition, so the hash and voters see only the name.

- **Only an Active member's account** can be linked, read in the transaction that adds the candidate
  (`checkCandidateAccount` in `ustp-domain`; 400 for any other account, a lapsed or suspended member, or one with no
  member record), and the same holds on import (§6.7). Nobody can link their own account (403). A member whose status
  changes later stays linked.
- **Picking the member:** as the Election Admin types a name in a question's option (the ballot builder, above), the
  editor asks `GET /v1/admin/member-search?name=…` (Election Admin, and Membership Admin to appoint a member to an
  office, §6.4; 10 matches, `limit` up to 20) for the Active members whose
  legal or preferred name holds every word typed, in any case and with or without accents: names that start with the
  text first, then those where each word typed starts a word of the name, then the rest, alphabetically within each
  (`matchMembers`). A match carries only the account ID, legal and preferred name and state, enough to tell two people
  with one name apart: the roll already shows Election Admins legal names and states (§6.3), and the search adds no
  status, contact details or dates. Linking a member gives the option their legal name; a name typed without linking
  anyone is saved as typed, unlinked. The builder offers the first three matches, says why the admin's own account and
  members already linked in that question cannot be linked instead of offering them, and marks each linked option.
- **How it searches:** Firestore has no text search, so the api reads every Active member's names (a projection query,
  still billed as one read per member) and matches them in memory. At the spec's 1,000–5,000 members that is quick
  enough for a search that runs once typing pauses (300 ms); a name index can come if membership outgrows it. Like
  other admin reads it writes nothing and is not ledgered.

### 6.6 Bylaws amendments

A proposal can change particular lines of the published bylaws, so members vote on exactly the words that change and,
once the election is certified, the amended bylaws follow from the result instead of being retyped.

**Format** (`ustp.bylaws-amendment` v1, `bylawsAmendmentSchema` in `ustp-domain`, JSON):

```
{ v: 1, base: { version, contentHash },
  changes: [ { op: 'replace', from, to, expect: [old lines], lines: [new lines] }
           | { op: 'insert',  after, anchor: line `after` | null, lines: [new lines] }
           | { op: 'delete',  from, to, expect: [old lines] } ] }
```

- **Lines** are those of the base version's text as stored (`splitLines`: `\r\n` and `\r` read as `\n`), numbered
  from 1, a trailing empty line after the final newline included: the numbering the bylaws check's findings use
  (§5.2, §5.4). Only the published text defines them.
- **Quotes guard the base.** `replace` and `delete` quote every line they remove (`expect`), and `insert` quotes the
  line it follows (`anchor`, null for `after: 0`, the top). An amendment applies only to the version and hash it
  names, and only while every quoted line reads exactly as quoted.
- **Rules:** changes run top to bottom and do not overlap (an insert may come just before a change that starts at
  the same line, and two inserts at one point must be one insert); a range's quote covers it exactly; no line holds a
  line break; new lines carry no trailing whitespace (a Word round trip would drop it); at most 200 changes and
  300,000 quoted and new characters.

**Applying** (application v1, `applyAmendments`): every amendment must name the same base and fit it. Each change
becomes the base lines it consumes, `[start, end)` (empty for an insert), and its new lines; the changes of all the
amendments are merged in line order (an insert before a change starting at the same line) and applied in one pass, and
the lines are joined with `\n`. The result is the same in any order, and the same as splicing each change in from the
bottom up (both are tested). Two changes from different amendments **conflict** when they consume the same base line,
or an insert falls strictly inside another's lines, or both insert at the same point; adjacent changes do not, nor
does an insert right before or after another change. Conflicting amendments cannot be applied together.

**Showing:** `amendmentDiff` lists exactly the lines each change removes and adds (not a recomputed diff), with base
and amended line numbers and optional context; `amendmentText` says it in words ("Replace line 12: was … now …"), for
printed copies, screen readers and the verify CLI; `amendmentFromTexts` turns an edited copy of the base into an
amendment, one change per run of changed lines.

**In the record:**

- **The proposal** (`POST /v1/admin/proposals` with `amendment`) is a snapshot like any other, with the amendment
  stored on it and hashed with it: `H(JCS({v: 2, title, body, amendment}))`. `body` gives the reasons. Proposals
  without an amendment keep the v1 hash, and their snapshots have no `amendment` field.
- **The definition** names the base on the contest's proposal entry, `amendsBylaws: {version, contentHash}`. The key
  is present only on amendments, so every other definition hashes exactly as before; a golden test pins one.
- **The base must be current and the amendments must fit**, checked at each step:
  - writing the proposal: the base version exists, is the current one and every change fits it (400/409 otherwise);
  - adding or changing a contest that puts an amendment to the vote: the election's amendments share one base, it is
    current, their quotes still match, and none conflict (409 naming the contests);
  - the draft's `problems` list the same, so the editor shows them;
  - the scheduling request, and the Auditor's approval, which reads the current version again inside its
    transaction: the bylaws can change between request and approval, since a draft does not hold them.
- **Scheduling records the base** on the election (`amendsBylaws`, null when nothing is amended). While the election
  is scheduled, open or closed, publishing a new bylaws version is refused (409), so the lines members vote on stay
  the lines in force; certifying or cancelling it releases them.
- **The ballot** (`GET /v1/elections/{id}/ballot`) carries each proposal's amendment. The ballot page checks it with
  `ballotViewProblems`: the definition hash, each proposal's hash (v2 with the amendment) and that the amendment's
  base is the one the definition names; it lists any failure and blocks casting. It shows each amendment's changes in
  words (`amendmentText`) above the reasons, and the election editor shows them on the contest.

**After the vote:**

- **The adopted text** is the base with exactly the passed amendments applied together (`adoptedBylaws` in
  `ustp-domain`, application v1); failed amendments and those without a quorum are left out, and when none passed the
  bylaws are unchanged. The certify approval, the endpoint below, adoption and the verify CLI all compute it this way.
- **Certification fixes it in the ledger.** When at least one amendment passed, the `results.certified` entry records
  `bylaws: {base: {version, contentHash}, contentHash}`, the SHA-256 of the adopted text, so what may be adopted is
  settled when the results are, whatever later code does.
- **`GET /v1/public/elections/{id}/amended-bylaws`** (public): 404 when the election amends nothing, 409 until its
  results are certified, then the base version, every amending contest with its outcome (the full proposal, amendment
  included, for those that passed), the text and its hash, whether the base is still current, and the version
  published from it (`adoptedAs`), if any.
- **Adoption** is publishing that text as the next version (`POST /v1/admin/bylaws` with `adoptedIn: {electionId}`):
  the election must be certified, at least one amendment must have passed, `amends` must be the base, the text must be
  exactly the adopted text, and each election is adopted once (409 otherwise). The version records
  `adoptedIn: {electionId, resultsHash}`, and so does its `bylaws.published` entry. If another version was published
  after certification, the existing `amends` rule refuses it (409); the amendments then have to be redrafted.
- **The verify CLI** (section "Bylaws amendments") checks, from public data only: the base is the version the
  definition names and hashes as named; each outcome is the certified one; each passed amendment is the text the
  definition froze (v2 hash); the served text is the base with the passed amendments applied, with that hash; the
  `results.certified` entry records it; and any adopted version is that text, amends the base and names the election
  in its `bylaws.published` entry.

*Planned (in order):* an editor for writing amendments line by line, with the changes shown as a line diff and
downloadable as JSON; on the results page, "Publish as the next version" of the amended bylaws for Membership Admins.
(No Word copies of the bylaws: the user removed them on 2026-11-13, §5.2.)

### 6.7 Election packages

A whole election can be written as one JSON file, imported as a new draft and exported from any election, so elections
can be prepared, reviewed, kept, repeated and tested as files instead of being put together one click at a time.

**Format** (`ustp.election` v1, `electionPackageSchema` in `ustp-domain`; the api and the browser check files with it):

```
{ format: 'ustp.election', v: 1, title, description?, secrecy, kAnonymity?,
  window: { opensAt, closesAt } | { opensInSeconds, votingSeconds },
  contests: [ { id?, kind: 'proposal', title, description?, passRule, quorum?,
                proposal: { title?, body, source?, amendment?, contentHash? } | { snapshotId } }
            | { id?, kind: 'choose_n' | 'irv', title, …the contest's rules, positionId?,
                candidates: [ name | { id?, name, statement?, accountId? } ] } ],
  exportedFrom? }
```

- **Contests** take the same fields as `POST …/contests` (§12), in ballot order. A proposal contest carries its text
  (its title defaults to the contest's) or names a text already captured. A candidate contest lists its candidates,
  each a name or the full form.
- **IDs:** a contest's or candidate's `id`, when given, becomes its ID, so a file and what is imported from it refer to
  contests and candidates the same way. Without one, the ID is random. IDs are unique within the file and fit the
  `ustp-tally` pattern.
- **Window:** absolute, or relative to the import (`opensInSeconds`, then `votingSeconds` of voting, at least a minute),
  for rehearsals that should open soon after they are imported.
- **Limits:** at most 100 contests and 100 candidates per contest, and at most 450 records in all (the election, its
  contests, candidates and new proposal texts), since an import is one Firestore transaction; and the api's 1 MiB
  request limit.

**Importing** (`POST /v1/admin/elections/import`, Election Admin) creates a draft in one transaction, so a refusal
writes nothing:

- **The editor's rules apply to the whole:** every office and named proposal text must exist, and every candidate's
  `accountId` must be an Active member's (400, §6.5). The importing admin cannot be a candidate (403). The bylaws amendments must fit the current version and not conflict
  (409, §6.6).
- **Proposal texts:** each is captured as an immutable snapshot, unless one with the same content hash and source
  exists already, here or earlier in the same file; then that one is used. A `contentHash` in the file must be the
  text's (the schema refuses the file otherwise), so an exported text that was edited is not imported as the original.
- **Not refused:** what would block scheduling, such as a window already past or a contest without candidates. It is
  listed in the new draft's problems, as for any draft.
- **Problems are listed by path** (`contests.2.title: enter a title`), by the browser before sending and by the api
  (400) for anything the browser did not check.
- **Allowed in production:** it only creates drafts, which still need a roll and an Auditor's scheduling approval.

**Adding a file's questions to a draft** *(added)* (`POST /v1/admin/elections/{id}/questions/import`, Election
Admin) takes the same file and writes only its questions, after the draft's own, in one transaction:

- **The import's rules apply,** with the draft's: only a draft, by an admin who is not a candidate in it (403), at
  most 100 questions on the ballot in all (400), and the bylaws amendments of the whole ballot, the draft's and the
  file's, fitting the current version without conflict (409). A file with no questions is refused (400).
- **The file's title, description, window and secrecy are not used;** the draft keeps its own.
- **IDs:** a question or option keeps the file's `id` unless the draft already uses it, then it gets a random one, so
  the same file can be added twice. Proposal texts are reused as on import.

**Exporting** (`GET /v1/admin/elections/{id}/package`, Election Admin and Auditor) works in any state. The file gives:

- the absolute window;
- every contest and candidate with its ID;
- each proposal's full text with its content hash;
- `exportedFrom: {electionId, definitionHash, exportedAt}`, which import ignores.

Importing an export gives the same definition, apart from the election's own ID (tested).

**Web:** "Import JSON" on the Elections tab, which lists any problems by path. "Download as JSON" in the election
editor, next to the Word ballot, and beside it "Import JSON" on a draft *(added)*, which checks the file in the browser,
asks before adding its questions (saying the file's title, window and secrecy are not used), saves what the ballot
builder holds first, then starts the builder again from the stored ballot; problems are listed by path. Example
packages, the dev seed's elections among them, are in `examples/elections` (§10.4).

**The sample ballot** *(added)*: "Download sample ballot" on the Elections tab saves
`transhumanist-sample.election.json`, `SAMPLE_BALLOT` in `ustp-domain`, for Election Admins to change and import, as a
new draft or into a draft's ballot. It has a question of every kind the builder makes, on Transhumanist themes: Party
Chair by ranked choice, the next convention's host city (choose one), a three-seat Science and Technology Committee
(choose several) and three platform planks (yes, no or abstain; one by two thirds, one with a quorum). Its candidates
are invented, from the demo elections' names (§10.4); it fills no office and links no account, so it imports on any
deployment; each plank's text ends by saying it is not party policy, and its window opens two weeks after the import,
for a week. `examples/elections` holds it as the download writes it (a test checks), and the dev seed imports it as a
draft.

### 6.8 Election notices *(added)*

Three emails go to an election's roll: when voting opens, everyone on it is told it is time to vote; a day before it
closes, those who have not voted yet are reminded; and soon after each person votes, they are told their ballot was
recorded *(added 2026-11-03)*. All belong to the notifications context (§3.3): the worker sends them through Amazon
SES and keeps a record per person, and the editor shows how they went.

**Who gets them.** The *voting-open notice* goes to every account on the election's approved roll, once. The
*closing-soon reminder* goes, once, to those on the roll who had no participation record (§7.1) 24 hours before voting
closes, and is not sent to anyone who has voted by the time their turn comes; an election open for a day or less gets
no reminder, so it never comes with the notice that voting is open, and a reminder waits until that notice has gone.
The *vote confirmation* goes, once, to each person with a participation record, within a minute or so of their
ballot (below). Each goes to the primary email address of the account, if it is verified; someone with no address, or an unverified
one, is skipped. Both are official election notices, not marketing: they go out whatever the member's newsletter and
announcement opt-ins (§5.2), which cover only those two kinds of mail. *(Changed 2026-11-06, the party's decision:)*
every email carries an unsubscribe link, and a member who uses it, or whose email an admin stopped, gets none of them
(`unsubscribed`, `email_stopped`, counted as skipped; §10.12). A rehearsal roll (§6.3) gets no email: where testing mode is on, each
test voter's notices are recorded in the outbox instead, addressed to nobody, since test voters have no address; where
it is off, nothing is recorded. A demo election (§10.4) always has a rehearsal roll, so it mails nobody.

**What the reminder gives away.** To choose its recipients the worker reads who has voted (participation records,
never ballots), so sending it tells Amazon SES which roll members had not voted a day before the close: whoever runs
the mail service, and anyone who gets into that account, can learn it. It never learns how anyone voted. The
reminder's counts show Election Admins the turnout at that moment (roll size less recipients), which Q10 already
allows them; nobody sees who was reminded.

**Vote confirmations** *(added 2026-11-03)*. So that someone whose account was used to vote without them learns it at
once, each voter is told their ballot was recorded, and when, never how: the message holds no choice, commitment or
receipt (§7.1). The notice `notices/{electionId}_voted` starts with an election's first ballot, so an election nobody
voted in has none; each tick, while the participation records outnumber its recipient records, the worker reads the
records cast since a little before its last look (ten minutes, since a ballot's `castAt` is set before its record
commits; every record, if that is not all) and adds a `pending` recipient for each, then sends as for the other
notices, these first, so a large roll's notice never holds them up. They still go up to 24 hours after the close,
for ballots cast just before it; one not sent by then is failed (`voting_closed`). The notice finishes, and is
ledgered as `notice.sent`, once a look made after the close found everyone. It is never resent: it reaches each voter
once. *What it gives away:* Amazon SES learns who voted in which election, and when to the minute, never how; anyone
who can read the member's mailbox learns that they voted. A System Admin can switch it off like the others.

**The messages** (`votingOpenMessage`, `closingSoonMessage` and `votedMessage` in `ustp-domain`, the same code for
the worker, the editor's preview and the tests), as plain text and simple HTML built from the same blocks, so both say
the same:

- *Voting is open:* subject "Voting is open: {title}"; a greeting by the member's preferred (or legal) name; "Vote by"
  the closing time in Eastern Time; a link "Open your ballot for '{title}'" to `/ballot/{id}`; the window in a table
  of seven zones (Eastern, Central, Mountain, Pacific, Alaska, Hawaii, each with its abbreviation, so daylight time is
  explicit, and UTC on the 24-hour clock); a link to the calendar event (`/v1/public/elections/{id}/calendar.ics`,
  §6.1); the election's description; and how to check the vote afterwards (keep the receipt to yourself, since it
  shows the choices; after the close, load it under Verify a receipt on Your ballots, `/ballot?verify=1`, §10.5).
- *Voting closes soon:* subject "Voting closes soon: {title}"; that the member has not voted yet and voting closes in
  about so many hours (worked out when it is sent), with thanks to anyone who has voted since; "Vote by", the ballot
  link, the closing time in the same seven zones, and how to check the vote.
- *Your vote was recorded:* subject "Your vote was recorded: {title}"; that the ballot was recorded, with when (its
  `castAt`, in Eastern Time); that someone who did not vote should change their password and tell the party at once;
  and how to check the vote afterwards.
- All end with why the member gets it (the reminder adds that only whether they had voted was used, never how), that
  replies are not read and where to ask instead (`NOTICE_CONTACT`, an address or a page; until USTP names one, a
  bracketed placeholder, and the worker will not send through SES without it, so no real email carries it: Q19), and
  that the party never asks for a password or code by email. Real text and headings, no images, `lang="en"`, links
  named for what they open, the party's colour (#bd4e00, 4.9:1 on white) for links and the heading rule. The title,
  name and description are escaped, and the subject is kept to one line. Links use `WEB_ORIGIN`.

From is `USTP Elections <noreply@transhumanist-party.org>` (Q15), with no Reply-To.

**Sending, once per person** (a tick step, §13). When a notice is due (the election is open and its window has not
ended; for the reminder, from 24 hours before the close), the worker creates `notices/{electionId}_{kind}`
(`preparing`), writes one `pending` record per recipient under it (`recipients/{accountId}`, created only if absent,
so an interrupted run simply repeats), and moves it to `sending`. It then sends a batch of ten at a time, for at most
20 seconds per tick and at most `SES_MAX_SEND_RATE` a second (10 by default, under a new SES account's 14), so a roll
of 5,000 takes about 25 ticks. For each person it first claims the record in a transaction (`pending` → `sending`,
with `claimedAt`), so overlapping ticks never both send it; reads the address from the account, the name from the
member record and, for a reminder, whether they have voted since; sends; and records `sent` with SES's message ID, or
the outcome. An address that bounced for good or was marked as spam is not tried: the record is `skipped`
(`undeliverable`; see Delivery reports below). The address is used for that send only and stored nowhere else: not in
the record, the ledger or the logs. SES has no idempotency key, so the client makes one attempt per send. An answer from SES, or no connection at
all, means the message was not sent: SES saying "not now" (throttling, quota, paused sending, a key or domain problem)
leaves the record `pending` for the next tick, up to three attempts, after which it is `failed` (`unavailable`), and
the step stops for that tick; SES refusing the message itself fails it (`refused`). A timeout or a dropped connection
leaves it unknown whether the message went: it is failed (`error`), as is a claim older than five minutes
(`interrupted`), and neither is sent again by itself, so nobody gets two. If voting closes before someone's notice
went, it is failed (`voting_closed`) rather than sent late. When every record of the round has an outcome, the worker
ledgers `notice.sent` (actor `system`; election, kind, round, delivery, recipients and the counts sent (every message
SES took, whatever it reported since), failed, bounced and skipped) and marks the notice `done`.

**Delivery reports** *(added 2026-11-03; replacing bounces alone)*. Every message the app sends (a notice, a test email,
a welcome email, §5.13) carries two SES tags, `kind` (what it is) and `ref` (the notice, test email or added member it
belongs to), nothing personal, and goes through the configuration set `SES_CONFIGURATION_SET`. That set publishes what
becomes of each message (Send, Delivery, DeliveryDelay, Bounce, Complaint, Reject, Rendering Failure; never opens or
clicks: the emails carry no tracking image and their links go straight to the site) to an SNS topic feeding an SQS
queue (`SES_EVENTS_QUEUE_URL`). The worker keeps a record of each message SES took, `mail_messages/{messageId}`: whose
it is, what it is and what it belongs to, who caused it *(added 2026-11-08, for the email log, §10.12)*, and its status, which only moves on (`sent`, `delayed`, `delivered`,
`bounced`, `complained` (marked as spam), `rejected`), with when each happened and a bounce's type and subtype as
codes, and the address it went to *(added 2026-11-09, the party's decision, for the email log, §10.12)*. Never the
subject, the body or the mail server's text, and the logs never name an address. Every tick it reads the queue for up to ten
seconds and applies each report: to the message's record; to the notice recipient it was, which becomes `delivered`,
`complained` or `bounced` (a soft bounce once SES stopped trying, or a message SES rejected, counts as bounced); to
the test email it was, so an Election Admin sees whether their own test arrived; and to the welcome email it was. A
report comes late, twice or out of order to the same effect. Reports are deleted from the queue once recorded; one
about a message the worker has not recorded yet comes back later, and one that keeps failing goes to the queue's
dead-letter queue. A report from another configuration set than this deployment's is dropped. Without a queue,
nothing is reported and every message stays `sent`.

An address that bounced for good, or whose owner marked one of the emails as spam, is not mailed again:
`mail_suppressions/{addressKey}`, keyed by a SHA-256 hash of the address (trimmed, lower case), so it holds no address,
applies to whoever has it, and lapses a year after its last report. Every sender checks it first and skips the
address (`undeliverable`); SES's own account-level suppression list does the same for bounces (§14). Soft bounces and
rejections suppress nothing. Mail Identity Platform sends about an account (§4) reaches the same queue without this
app's tags: its first report makes its record (sender `identity_platform`), found to be an account's by the address
it went to, which the worker looks up and, since 2026-11-09, keeps as the address it went to, and named from the
subject, which it does not keep: a
sign-in link, an address confirmation, a password reset, or another account email.

Receipts (below) say what each send did and never change; the counts in the editor are read live, so a bounce three
days later shows there at once. Since `notice.sent` is ledgered when the round finishes, before most reports arrive,
the worker also ledgers `notice.delivery_reported` once per round, 72 hours after it finished (actor `system`;
election, kind, round, recipients and the counts delivered, bounced, marked as spam, and with no report). Not for a
rehearsal. Records of messages are kept 180 days (a Firestore TTL); they go with their account when it is deleted
(§4), and with their election.

**In the election editor** ("Email to voters"), for Election Admins and Auditors (`GET
/v1/admin/elections/{id}/notices`): for each notice, whether it went out and how, as counts (delivered, sent with no
report yet, still to send, failed, bounced, marked as spam, skipped), never addresses or who a status belongs to; before a notice starts, when it will; and a
preview of each message with a sample name and the real contact. While voting is open and a notice's last round has
finished, an Election Admin who is not a candidate can **resend** it to the people it failed for
(`POST …/notices/{kind}/resend`): the notice starts round n + 1, ledgered as `notice.resend_requested` (the admin,
kind, round, how many had failed), and the worker sends to records failed in earlier rounds; nobody it reached gets a
second copy, and bounced addresses are not retried. The three ledger types are visible to Auditors only: they are about
delivering mail, not part of the election's public record (§8.2).

**Checked before and after each send** *(added 2026-11-03)*. *Before:* a notice to a roll goes on only on an email
setup check (§10.12) from the last hour, which the worker runs first where mail goes through SES and the last is
older, in which nothing failing keeps mail from arriving or from being verified: every check but the 30-day bounce and
complaint rates and Identity Platform's own mail (and, in the outbox, which needs none, the contact). Otherwise the
notice is held (`held`: the failing checks, since when), nothing more of it is sent, the election's email card says
so, and the System Admins are alerted once (the alert policy's email, through Google); it goes on by itself once a
check passes, and once it is too late to send, what is left is failed (`voting_closed`) rather than held. A rehearsal
is never held. *After:* each send to a roll (a tick's pass over a notice's recipients, with its receipt) is checked 30
minutes after it finished: `notice_verifications/{receiptId}`, `pending` until then, then `ok` when every message
reached its mail server (delivered, or delivered and marked as spam), else `short`, with how many were delivered,
still delayed, bounced, rejected or never reported. A short send is shown on the election's email card ("Delivery
check") and alerted to the System Admins. Counts only, never who; a rehearsal, which mails nobody, is not checked. The
checks go with their election.

**Send receipts** *(added 2026-10-27)*. Every time the worker sends election email it keeps a receipt,
`notice_receipts/{receiptId}`, written once after the send and never changed: one per pass over a notice's recipients
(a tick's batches for one notice and round), and one per test email. It says which election and email (kind), whether
it was a test, the notice and round, the delivery (`mail` or `outbox`), who started it (`system` for a notice's first
round, else the Election Admin who resent it or asked for the test), when the send started and finished, how many
people it handled, how many messages the mail service took (`accepted`), did not take (`failed`: refused, an error, or
"not now", even when a later pass sends it) and skipped (no verified address, or voted before their reminder went),
and the service's message IDs. Never an address or a message body, so no receipt says who anything went to; the
recipient records already pair accounts with message IDs. A pass that handled nobody leaves none. The editor shows,
for each email, how many went to the roll in how many sends and when the last finished (`noticeReceiptTotals` in
`ustp-domain`), with test emails counted apart and never in that number. Receipts are not ledgered: the round's
`notice.sent` entry already records its counts. They go with their election when it is deleted.

**Test emails** *(added 2026-10-27)*. An Election Admin who is not a candidate in the election (the same people who
may resend) can have either email sent to themselves alone, to see it in their own inbox: "Send test email" on the
card, `POST …/notices/{kind}/test`. The request names no address. The api records `notice_tests/{testId}` (the account
that asked, the account it goes to, when) and answers 202; the worker sends it on its next tick, so the api still never
sends mail. It goes to the primary address of the caller's own account, read by the worker when it sends, and only if
verified; when a System Admin acts as a test persona (§10.4), it goes to the System Admin's own account, since a
persona has no address, and the persona is recorded as having asked. The message is the real one, with the System
Admins' wording, the contact, the admin's own name and links to the election, marked as a test: the subject starts
"[TEST] " and a boxed note opens it, saying it went only to them and that voters get it without the note. A reminder
says how long is left as it will when it goes (or now, once it is due). It goes through this deployment's mail
(`MAIL_TRANSPORT`), never the rehearsal outbox, is tagged as a test (`kind` `notice_test`, `ref` the test's ID), so a
report about it matches no roll member but shows on the test, and leaves a receipt. The api refuses it (409) where the real email would not
be mailed (email off, or no contact for questions), while System Admins have test emails switched off (below), while the caller's last test of the election has not gone (one at
a time), and (429) after ten of the election in a day; any state of the election will do, so an admin can check the
wording before voting opens. A claim the worker never finished is failed (`interrupted`), not sent again. The card
lists the caller's last few tests (queued, sent and what SES reported of it, or why not) and polls while one is on its
way. It is not ledgered: it
reaches only the person who asked and changes nothing about the election; the receipt records it.

**Settings** *(added 2026-10-27)*. System Admins decide, in Admin › Email (`GET|PUT
/v1/admin/notice-settings`, System Admin only, enforced by the API), what the emails do; apart from the first, the
defaults are the emails as described above:
- *(added 2026-11-06)* **all email from the site**, off until a System Admin switches it on (`allEmails`; §10.12). The
  switch saves at once, apart from the rest of the form, after asking. While it is off no notice starts, and one already
  going out waits; what is left goes if it comes on while voting is open, and any election open at that moment starts
  its voting-open email straight away. Off also refuses members' and Election Admins' test emails, and welcomes an added
  member with Identity Platform's sign-in link. Not affected: Identity Platform's own emails, the setup check's messages
  to SES's simulator, a rehearsal's outbox, and a System Admin's test to the one person they choose (§10.12);
- each email on or off. Switching one off stops new notices of that kind from starting, and holds one already going
  out (what is left goes if it is switched back on while voting is open);
- the reminder's lead time, 1 to 168 whole hours before the close (24 by default). An election open no longer than that
  gets no reminder;
- the contact the emails give for questions, an email address or an https page, which overrides the deployment's
  `NOTICE_CONTACT`. With neither, the worker mails nothing: no notice starts, and one already going out waits;
- each email's subject (one line, at most 150 characters) and opening paragraph (at most 1,000), in place of the
  built-in wording above. `{title}`, `{closes}` (the closing time in Eastern Time) and `{time_left}` ("about 23
  hours") fill themselves in; the checks refuse any other placeholder and stray braces. The text is plain: the HTML
  escapes it, and the subject is kept to one line and 200 characters. Everything else in the emails (the greeting, the
  deadline, the ballot link, the times in every zone, how to check a vote, why the member gets it, the contact line,
  the warning about passwords) stays as it is, filled in automatically;
- *(added 2026-11-08)* whether each email an admin writes to members waits for a System Admin's approval
  (`broadcastApproval`, off by default; §10.12);
- *(added 2026-11-03)* the site's other emails, each on or off ("Other emails"): welcome emails to members a Membership
  Admin added (§5.13; off, the admin's browser asks Identity Platform to send its sign-in link instead), Election
  Admins' test emails (above; off, "Send test email" is refused), and members' test emails, which covers both "Send me
  a test email" and "Try my address again" (§10.12; off, both are refused and the Account page says they are switched
  off for now), and *(added 2026-11-08)* members' notifications by email (§10.13; off, none goes and none waits).
  Switching one off stops new ones; one already queued still goes. The email setup check's messages to
  SES's mailbox simulator (§10.12) always go, and Identity Platform's own sign-in, verification and reset emails are not
  among these switches;
- *(added 2026-11-07)* the name every email from the site comes from ("Who the emails come from"), in place of the name
  in the deployment's `MAIL_FROM`, at the same address: a name only, on one line and at most 60 characters, without
  `<`, `>`, `@`, quotation marks or backslashes, so that it cannot pass for another address. The worker quotes it when
  it has characters a bare name may not, and writes a name that is not plain ASCII as RFC 2047 encoded words, as
  Amazon SES asks. Empty, the deployment's name is used. The page shows the From header members will see, from the
  deployment's as the last email setup check recorded it (§10.12), since only the worker has `MAIL_FROM`. Identity
  Platform's emails keep the sender set in its own configuration.

The From address itself is not among them: it stays in the deployment's configuration (`MAIL_FROM`), since Amazon SES
must have verified its domain. The settings are one document, `notice_settings/current`, saved whole with the version they were
edited from (409 if someone saved since, as for the navigation settings, §10.5), cached for a minute by each instance,
and every save that changes something is ledgered as `notice.settings_changed` (the System Admin, the new version, and
each setting that changed with its old and new value; Auditors only). The election editor's card and workflow read
them with each election's counts, so they say when an email is switched off, has no contact, or when the reminder will
go with the lead time set, and the card's preview uses the wording set.

**Delivery.** `MAIL_TRANSPORT` says how the worker sends: `ses` through Amazon SES (its region, configuration set,
queue and an access key in `SES_*` and `AWS_SES_*`; the worker will not start without the key and `WEB_ORIGIN`), `outbox` records each message in `notice_outbox` instead of mailing it (the emulators' stand-in, refused
elsewhere; it acts out SES: an address at `refused.test` is refused, one at `unavailable.test` finds SES down, every
other message is reported delivered, except at `bounce.test` (a permanent bounce), `soft.test` (a soft one),
`complaint.test` (marked as spam), `delay.test` (delayed, then delivered) and `suppressed.test` (on SES's suppression
list), and SES's mailbox simulator addresses answer as theirs do), and `off`
sends nothing (the default in a real project; a notice then waits, and starts if email is switched on while voting is
still open). Only the worker holds the AWS key, from Secret Manager; the api only reads counts and starts resends.
Setting SES up (a domain identity with DKIM, leaving the sandbox, the topic and queue, an IAM user that may only send
from the agreed address and read that queue) is the separate Terraform root `infra/terraform/aws` and the infra README,
"Email (Amazon SES)"; the email setup check (§10.12) says whether it is right. Deleting an election (§6.1)
deletes its notices, their records, its receipts, its test emails, its outbox messages and the records of its
messages after the deletion commits.

### 6.9 Election setup check *(added)*

An advisory review by Claude, on the same plumbing as the bylaws check (§5.4), of whether an election as set up does
what the current bylaws require of it. For example, a bylaws amendment put to a simple majority where the bylaws need
two-thirds, a quorum below the bylaws', a contest electing fewer people than the office has seats, or a voting window
shorter than a required notice period. `validateDefinition` checks that a definition is internally consistent, and the
tally faithfully counts whatever rule was frozen, so a rule that contradicts the bylaws would otherwise go unnoticed.
The check decides nothing: it never blocks scheduling, is not ledgered and is not part of the definition or its hash.
It differs from the platform consistency check (§5.5), which compares what the proposals say with the party's texts;
this one compares how the election is run with the bylaws.

**Run once per version, by an admin.** An Election Admin or Auditor asks for it from the election editor
(`POST /v1/admin/elections/{id}/bylaws-checks`, 202) while the election is a draft, scheduled or open (409 once voting
has closed, and while no bylaws are in force, §5.2). It runs once for each version of what it compares. The api refuses
(409) while a check of the election is queued or running, and when the last finished check already covers the
election, the current bylaws and the offices as they stand. That is recorded as the check's `basis`:

- the definition hash;
- the bylaws version and content hash;
- `positionsHash`, a hash of the offices the contests fill, since an office's seats and term are not in the definition.

The per-requester limits are the bylaws check's: one unfinished check, at most `MAX_ELECTION_CHECKS_PER_DAY` (20) in
24 hours (409 and 429). A failed check does not count and can be asked for again. 503 when the check is off, or for
Claude before a System Admin has added the Anthropic API key (§5.6). The record is `election_checks/{checkId}`.

**Flow.** As in §5.4: the api stores the record `queued`; a Cloud Scheduler job of its own calls
`POST /tasks/election-checks` every minute, which claims up to three queued checks in transactions and reviews them side
by side (`runCheckQueue`), and fails one still running after `ELECTION_CHECK_TIMEOUT_MINUTES` (10). The worker reads the
election, its offices and the current bylaws when it runs, so the `basis` records exactly what was compared, with the
cited bylaws lines as they read then (`quotedLines`). The editor polls `GET /v1/admin/elections/{id}/bylaws-checks`
every 3 seconds: whether the check is on, and the election's latest check with what has changed since it ran
(`changedSince`: the election, the bylaws, an office it fills).

**What Claude is sent.** The request is the other checks' (`claudeReview`): model `claude-opus-5-5`
(`ELECTION_CHECK_MODEL` overrides it), adaptive thinking at effort `high`, streamed, `fallbacks: "default"`, structured
output. The system prompt comes first, then the bylaws with every line numbered (a prompt-cache breakpoint, so checks
within five minutes read them from the cache), then the election:

- its window and its kind of ballot;
- each contest's kind, title, description and rules, in `rulesText` words (moved to `ustp-domain` so the pages and
  the prompt describe a rule alike) and in numbers (ratio and base, quorum, seats, selections, support floor, ranks,
  candidate count);
- the office it fills (seats and term);
- for a proposal, the full text, and for a bylaws amendment (§6.6) the lines it changes in words (`amendmentText`).

It is not sent candidate names or statements, the roll, ballots, participation, or who asked.

The prompt asks for mismatches with the bylaws only, citing bylaws line numbers. Claude works out what kind of question
each proposal is from its text, says nothing where the bylaws are silent, and is strictly neutral: no comment on
candidates or the merits of a proposal, and no voting advice. Structured output returns a summary and findings:

- the contest (or null for the election as a whole);
- the bylaws lines;
- a topic (pass threshold, quorum, seats, term, voting window, secrecy, eligibility, wording, other);
- a severity (`high`, `medium`, `low`, shown as "Clear mismatch with the bylaws", "Likely mismatch with the bylaws",
  "Worth a look");
- a plain-language explanation.

The worker keeps only findings that cite real lines and real contests, the most severe first, then in ballot order.

**Everyone sees the notes.** Once the election is past draft, `GET /v1/public/elections/{id}/bylaws-check` (public)
serves the latest finished check whose `basis.definitionHash` is the frozen definition hash. It leaves out who asked,
the cost and any error. A check of an earlier draft is never shown to voters, and with no matching check nothing is
shown. The ballot page (`/ballot/{id}`), the results page (its full results) and the editor show the notes as **side
notes**:

- each note sits beside its contest, after the contest's rules; election-wide notes go above the contests;
- each is a named `aside` ("Bylaws check notes on Plank 12"), giving the severity in words and the topic, the
  explanation and the quoted bylaws lines;
- each says it comes from an automated check by Claude that can be wrong, and that the Election Admins decide.

The results synopsis, the printable summary in the party's style (§9), does not carry them. The editor's "Check
against the bylaws" card, shown while the server offers the check and afterwards wherever there is one, has:

- what is sent and who will see it;
- the button, disabled while nothing has changed since the last check; once pressed, focus moves to the progress;
- the progress, and the end announced;
- the numbered notes with "Go to contest";
- "Out of date: the election / the bylaws / an office it fills changed since this check".

A line at the top of the page says how many notes there are, linking to the card, so the Auditor deciding on
scheduling sees it.

**Advisories without AI.** `definitionAdvisories` notes, without blocking, a candidate contest electing a different
number of people than its office has seats, or a ranked-choice contest (one winner) filling a multi-seat office. That
is right when only some seats are being filled, and a mistake otherwise. The editor shows these in a "Worth a second
look" banner beside the blocking problems (`ElectionDetail.advisories`, drafts only).

**Without Anthropic.** With the emulators `ELECTION_CHECKER=stub` (the default there, refused outside them) runs a
deterministic stand-in that notes proposals below two-thirds, or without a quorum, when a bylaws line mentions
"two-thirds" or "quorum". A real project has `ELECTION_CHECKER=off` until `election_check_enabled` in Terraform sets it
to `claude` on both services; it then runs once a System Admin has added the key (§5.6), and until then the editor's
card is not shown.

**Cost, privacy, switching on.** See §14 and §15. Switched separately from the other checks, because it sends
different material (the election's rules and proposal texts, with the bylaws) and its notes are shown to every member.
USTP should agree to it first (Q18). Deleting an election (§6.1) removes its checks after the transaction, as it does
its consistency checks.

## 7. Ballot casting and secrecy

### 7.1 Cast flow (secret ballot)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant K as KMS
  participant F as Firestore
  B->>A: GET /v1/elections/{id}/ballot
  A-->>B: definition + definitionHash
  Note over B: for each answered contest:<br/>part = {v, electionId, contestId, selection, salt(32B)}<br/>commitment = H(JCS(part))
  B->>A: POST /v1/elections/{id}/ballots {definitionHash, parts}
  Note over A: verify token (checkRevoked) + App Check<br/>election Open, now in window, hash matches<br/>accountId in roll, parts valid (ustp-tally)
  A->>K: public key of the election's pool key version (cached)
  Note over A: encrypt JCS(parts) locally (§7.3), AAD = electionId
  A->>F: transaction: re-read election (still Open) and participation<br/>create participation/{accountId}<br/>create ballot_pool/{randomId} {ciphertext}
  F-->>A: ok, or already voted → 409
  A-->>B: {electionId, castAt, commitments}
  Note over B: compare commitments, show/save receipt
```

Implemented in M3a (`VotingService`):

- **Voter endpoints:** `GET /v1/elections` lists the scheduled, open, closed and certified elections whose roll holds
  the caller, with `castAt` once they voted. `GET /v1/elections/{id}/ballot` returns the frozen definition, its hash
  and the proposal texts; the web app recomputes the hash and every proposal's `contentHash` in the browser before
  showing the ballot. Drafts and cancelled elections answer 404 to voters; anyone off the roll gets 403.
- **Checks at cast:** the token is checked for revocation (`@CheckRevoked`, as on admin routes); the election must be
  Open and the server clock inside `[opensAt, closesAt)`; the request's `definitionHash` must equal the frozen one, and
  the stored definition must still hash to it; at least one part, each for a different contest of this election, with
  a 32-byte hex salt and a selection `ustp-tally` accepts (400 otherwise). Skipped contests are simply absent.
- The approved roll is read once per api instance and kept in memory (it never changes, §6.3).
- The **participation** document's ID is the `accountId`. The cast transaction reads it and creates it, which is the
  duplicate-vote guard (spec §4); it also re-reads the election, so no ballot is accepted once a close has committed.
  For secret ballots it stores only `accountId` and server time.
- The **pool** document has a random server-generated ID and holds only ciphertext. No voter ID, no timestamp field.
- The cast endpoint never logs request bodies (Fastify does not log bodies; the logger redacts `authorization` and App
  Check headers).
- *(Added 2026-11-03)* Each voter is emailed that their ballot was recorded, and when, within a minute or so (§6.8,
  vote confirmations): the worker reads only the participation records, never ballots, and the email carries no
  choice, commitment or receipt.

### 7.2 Sealer

Firestore records a commit timestamp on every document. The participation record and pool record of one vote share a
commit time, so anyone who can read the pool could link them. The sealer removes the pool records (spec §4, §7):

```
every tick, for each election in Open or Closed with pool entries:
  n = pool size, k = election.kAnonymity (default 10)
  Open:   if n >= 2k: seal a uniformly random (CSPRNG) subset of n - k entries, leave k in the pool
  Closed: seal everything (≥ k by construction whenever turnout ≥ k)
seal(entries):
  decrypt each (KMS); group parts by contestId; sort each group by commitment
  block = {v, electionId, index, prevSealedHash, ballotCount,
           contests: {contestId: [part...]}, merkleRoot: MTH(all commitments, sorted)}
  sealedHash = H(JCS(block))
  one transaction: create sealed_blocks/{index}; delete the sealed pool entries; append ledger entry
```

Implemented in M3b (`BallotSealer`, every tick after the clock):

- Each block is one transaction: it re-reads the chosen pool entries (if a concurrent tick sealed any of them, this
  one gives up), creates `sealed_blocks/{index}` (once per index), deletes those entries and ledgers `ballots.sealed`
  (`electionId, index, ballotCount, merkleRoot, sealedHash, prevSealedHash`). Overlapping ticks therefore cannot
  seal a ballot twice, and the `locks/tick` lease is not needed.
- Decryption (one Cloud KMS unwrap per ballot, 16 at a time) happens before the transaction.
- The stored record adds `sealedHash`, the sorted `commitments` (the Merkle leaves, kept so a receipt's block can be
  found with one `array-contains` query) and `ledgerSeq`.
- A batch larger than the cap is split evenly into blocks of at most `max(400, 2k)` ballots, so every block still
  holds at least k.
- When a closed election's pool is empty and the sealed ballots equal its participation count, the sealer ledgers
  `election.sealed` (blocks, ballots, last `sealedHash`) and sets `sealedAt`. An election nobody voted in is sealed
  with no blocks. A mismatch for a secret election would mean a lost ballot: it is logged as an error and the election
  is not marked sealed.
- **Contents are published only after close.** While voting is open, only block summaries (index, count, Merkle root,
  hash) and inclusion proofs are public, so nobody sees a running tally; `GET /v1/public/elections/{id}/sealed-blocks`
  answers 409 until the election is closed.

- Leaving k entries behind while open guarantees every block — including the last — holds ≥ k ballots, so a block's
  commit time narrows a voter down to no fewer than k candidates.
- **Ordering by commitment** instead of shuffling: commitments are salted hashes, so the order is unrelated to cast
  order, and the published order is canonical without trusting a shuffle.
- **Per-contest grouping**: parts of one ballot are not kept together in published blocks, which defeats linking a
  voter's choices across contests ("pattern voting"). Each part is verifiable on its own (§7.5).
- Blocks are capped at 400 ballots to stay well under Firestore's 1 MiB document limit.

### 7.3 Ballot-pool encryption

Not in the spec; added because the sealer alone does not stop someone reading the pool *while* it exists (a real-time
listener with database read access, or a backup / point-in-time-recovery copy).

Implemented in M3a:

- **Asymmetric KMS key `ballot-pool`** (`ASYMMETRIC_DECRYPT`, `RSA_DECRYPT_OAEP_3072_SHA256`, named by
  `BALLOT_POOL_KEY`); a **new key version per secret election**, created by the worker after scheduling. Unlike a
  symmetric key, whose encryptions always use the primary version, an asymmetric version can be addressed directly, so
  concurrent elections each get their own version.
- **Hybrid encryption** in the api: each ballot `JCS(parts)` is encrypted with AES-256-GCM under a fresh 32-byte data
  key, with the election ID as associated data (a ciphertext cannot be moved to another election's pool); the data key
  is wrapped with RSA-OAEP-SHA256 to the election's public key and then discarded. The pool entry is
  `{v, keyVersion, wrappedKey, iv, ciphertext, tag}`.
- **The api cannot decrypt at all:** it only reads public keys (`roles/cloudkms.publicKeyViewer`), and only of versions
  of the configured key, so an altered election document cannot point it at another key. Encryption needs no KMS call
  per ballot. The **worker** alone may create versions and decrypt (`cloudkms.cryptoKeyVersions.create`, `.get`,
  `.useToDecrypt`); the sealer (M3b) unwraps each data key through KMS. No human holds decrypt in production. KMS Data
  Access audit logs are on, so any decrypt is visible.
- After certification the election's key version is **destroyed**, and so are the versions of cancelled
  elections. Any copy of the pool in backups or PITR becomes permanently unreadable — forward secrecy for past elections.
  Implemented in M4b as a tick step (not a separate task): for every Certified or Cancelled election with a pool key
  and no `poolKeyDestroyedAt`, the worker destroys the version (Cloud KMS schedules it, restorable for the key's 24-hour
  window; a version already scheduled or destroyed counts as done), then sets `poolKeyDestroyedAt` and ledgers
  `election.pool_key_destroyed`. A Certified election's ballots are all sealed by then; a Cancelled one's are never
  counted. The public record shows `poolKeyDestroyedAt`.
- With the emulators, `BALLOT_POOL=emulator` keeps RSA-3072 key pairs in Firestore instead; the server refuses it
  elsewhere.
- Cost: one key version per election while it exists (a few cents a month), plus one KMS decrypt per ballot at sealing.

### 7.4 Open (roll-call) ballots

For `secrecy: "open"` elections the API writes the plaintext parts with the `accountId` into the participation
record (implemented in M3a); no pool key, no pool, no encryption. The ballot page tells voters their vote is published
with their name. The sealer still produces sealed blocks — parts carry `accountId` and are sorted by it
— so tallying, publication and verification follow one path for both modes. Nothing is secret, so roll-call ballots
are sealed once, at close (M3b): participation is frozen by then, so the chunks are the same on every attempt and blocks
already created are skipped.

### 7.5 Receipts and voter verification

- Before anything is cast, the ballot page checks in the browser that the ballot is the definition frozen at
  scheduling and that every proposal text, with any bylaws lines it changes, is the one the definition commits to
  (`ballotViewProblems` in `ustp-domain`; §6.6). A failure is listed and casting is blocked.
- The browser computes each part's commitment *before* sending, so the voter does not have to trust the server's
  echo, and shows whether the server's commitments match. The receipt (`BallotReceipt`: election, definition hash,
  cast time, the parts with their salts, the commitments) can be downloaded as a file, and kept in browser storage only
  if the voter switches that on (implemented in M3a). It is never sent back to the server.
- After the ballot is sealed, Verify a receipt (a folded card on Your ballots, §10.5) fetches an inclusion proof for
  each commitment and checks, in the browser:
  RFC 9162 inclusion in the sealed block's Merkle root → the block's hash in the ledger → the ledger block's signature
  → the anchor object in the Bucket Lock bucket. Implemented in M3b: the receipt comes from browser storage, a
  downloaded file or a paste and never leaves the browser; only commitments are looked up
  (`GET /v1/public/elections/{id}/proofs/{commitment}`, then the `ballots.sealed` entry through
  `GET /v1/public/ledger/entries/{seq}`, the signing keys and the latest anchor). The checks themselves are
  `checkReceiptPart` in `ustp-domain`, so the integration tests run exactly what the page runs. Each step is shown as
  passed, failed or not yet possible (still in the pool; ledger block or anchor not written yet). The browser checks
  that the anchor *record* covers the ledger block; fetching the anchor object itself needs the bucket to be public
  (§8.4). Once voting has closed it also recomputes every published sealed block (`sealedBlockProblems`).
- **Trade-off:** salt + selection lets a voter *prove* to someone else how they voted (vote selling / coercion).
  This is inherent to this receipt design and accepted for V1, as in most organizational systems with receipts.
  Commitments are never emailed or stored with the voter's identity.

## 8. Audit ledger: hash chain, Merkle blocks, anchors

### 8.1 Canonical hashing
All hashed objects are RFC 8785 JCS-canonicalized, UTF-8 encoded and SHA-256 hashed, written as lowercase hex.
Every hashed object carries `v` (schema version). JCS input is restricted to I-JSON: finite numbers, well-formed
strings, plain objects and arrays — anything else is an error rather than silently coerced.

### 8.2 Ledger entries (`audit_events/{seq}`)

```
entry = { v, seq, type, at, actor, subject, payload, prevHash }   hash = H(JCS(entry))
```

- One global chain. Appending runs in a transaction on `ledger_head/main` (`{seq, hash}`): read head, write
  `audit_events/{seq+1}`, update head. Writes are rare (admin actions, ≤ one seal per election per minute), well
  under Firestore's per-document write rate. **Ballot casts never touch the ledger** — that would serialize voting
  and re-create the timing link the sealer removes.
- Genesis `prevHash` is 64 zeros.
- Entry types implemented in M1: `member.status_changed` (an application decision is a status change carrying the
  `applicationId`), `identity.linked`, `identity.unlinked`, `bylaws.published`, `role.granted`, `role.revoked`,
  `approval.requested`, `approval.decided`, `signin_method.changed`. Added since: `mfa_policy.changed`, `photo.decided`, `roll.approved`,
  `election.scheduled`, `election.opened`, `election.closed`, `election.cancelled` (M2–M3a), `ballots.sealed`,
  `election.sealed` (M3b), `results.computed` (M4a), `results.certified`, `election.pool_key_destroyed`,
  `position.defined`, `position_term.created`, `position_term.ended` (M4b), `election.deleted`, `member.details_changed`, `member.email_stopped`, `notice.broadcast_requested`, `notice.broadcast_cancelled`,
  `navigation.changed`, `home_quote.changed`, `hub.changed`, `analytics.changed`, `notice.sent`, `notice.delivery_reported`, `notice.resend_requested`, `notice.settings_changed`, `anthropic_key.changed`, `api_key.changed`, `position_term.appointed`, `registration_form.changed`, `first_steps.changed`, `team.changed`, `team.member_changed`, `forum.moderated`, `room.consent_changed`, `room.assistant_switched`, `room.settings_changed`, `room.door_changed`, `candidacy.changed`, `area_contact.changed`, `email_template.changed`, `bills.settings_changed`, `bills.public_changed` (M5; Auditors only). The authoritative list is `LEDGER_EVENT_TYPES` in
  `ustp-domain`.
- **Self-approval mark** *(added 2026-12-08)*: when a Site Admin approves or rejects their own two-person request
  (§10.2), the `approval.decided` entry and every entry recording its effect (`roll.approved`, `election.scheduled`,
  `election.cancelled`, `results.certified` with its `position_term.created` entries, and the office actions'
  `position.defined`, `position_term.ended` or `position_term.appointed`) carry
  `selfApproval: { approverIsRequester: true, role: "site_admin" }` in their payload (`SELF_APPROVAL` in
  `ustp-domain`), so the public entries say so although they do not name the requester.
- `identity.linked` with `claimed: true` records a member a Membership Admin added signing in for the first time
  (§4, §5.13); their addition is a `member.status_changed` from none to `active` with the admin as actor.
- `account.deleted` (Auditors only) records an account's deletion (§4): payload `{ email, uid, reason }`, actor the
  System Admin, subject the deleted `accountId`, written with an `identity.unlinked` for each login and a `role.revoked`
  for each active role by `POST /v1/admin/accounts/{accountId}/delete`, and for a test voter, with `email` and `uid`
  null, by `POST /v1/testing/personas/delete` (§10.4). The first four, among seq 159–167 on dev, were
  written by hand on 2026-11-02, before that route existed, by the api's own append (`ledger_head/main`), and the worker
  sealed them like any other entry.
- **Selective disclosure:** member-related entries contain personal data and are visible to Auditors only. Election
  entries are public; the election notice entries (`notice.*`, §6.8), about delivering mail rather than the election's
  record, are Auditors' only. A public verifier checks a public entry by Merkle inclusion in its ledger block (§8.3) without
  seeing the private entries in that block. Public types (`PUBLIC_LEDGER_EVENT_TYPES`): `bylaws.published`,
  `roll.approved`, `election.scheduled`, `election.opened`, `election.closed`, `ballots.sealed`, `election.sealed`,
  `election.cancelled`, `election.deleted`, `results.computed`, `results.certified`, `election.pool_key_destroyed`,
  `position.defined`, `position_term.created`, `position_term.appointed`, `position_term.ended`.
  `GET /v1/public/ledger/entries/{seq}` returns a public entry with its block and inclusion proof; anything else, or an
  entry not yet in a block, is 404.

### 8.3 Ledger blocks (`blocks/{index}`)

Implemented in M2c. On each tick, if entries exist beyond the last block, the worker builds an RFC 9162 Merkle tree
over their 32-byte entry hashes and writes
`block = {v, index, prevBlockHash, firstSeq, lastSeq, merkleRoot, headEntryHash, createdAt}`, `blockHash = H(JCS(block))`
and `signature = {keyVersion, signature}`. Blocks and entries are numbered from 1; block 1's `prevBlockHash` is 64 zeros.
A block covers at most 500 entries and a tick seals at most 20 blocks, so a backlog clears over several ticks.

- **Signature:** ECDSA P-256 / SHA-256 over the bytes `JCS(block)`, DER-encoded, base64. Cloud KMS signs digests, and
  the digest of those bytes is `blockHash`, so KMS signs `blockHash`; anyone can check the signature with
  `openssl dgst -sha256 -verify key.pem -signature sig.der block.json` or Web Crypto (`verifyEcdsaP256` in
  `ustp-audit`). The key is `audit-signing` (`EC_SIGN_P256_SHA256`), named by `AUDIT_SIGNING_KEY_VERSION`.
- **Only the worker signs.** Its service account alone holds `cloudkms.signer` on the key; the api, which faces the
  internet, cannot sign, so compromising it cannot produce validly signed blocks. The worker records each key version's
  public key in `signing_keys/{keyId}` (keyId = first 16 hex digits of SHA-256(keyVersion)) and in the anchors bucket
  as `v1/keys/{keyId}.pem` on first use; the api serves them at `GET /v1/public/ledger/keys`.
- **Never sign a broken chain:** before sealing, the worker checks that the new entries are numbered without gaps and
  that their hashes and links verify onto the previous block's `headEntryHash`. If not, the tick fails loudly and
  nothing is signed.
- **Idempotent:** `blocks/{index}` is created, never overwritten. Two overlapping ticks compute the same index and only
  one create succeeds, so the `locks/tick` lease (§13) is not needed for blocks; it arrives with pool sealing in M3.
- **Verification** (`GET /v1/admin/audit/verify`, Auditors): the entry chain and head, then `verifyBlocks` (numbering,
  contiguity, links, Merkle roots, block hashes), every signature against `signing_keys`, and every anchor (§8.4).
  The Auditor console also checks each published block's link, hash and signature in the browser, without relying on
  the server's verdict; Merkle roots need the private entries, so that part is the server's.

A rewrite of sealed history by someone with database access, even one that re-links every later entry and the head,
fails the block's Merkle root; re-hashing the block too fails its signature.

Merkle trees follow RFC 9162 §2.1 exactly — leaf `H(0x00 ‖ d)`, node `H(0x01 ‖ l ‖ r)`, split at the largest
power of two below n, inclusion proof verification per §2.1.3.2 — so third parties can use existing tooling.

### 8.4 Anchors (spec §4 "External Anchoring")

- Implemented in M2c. Each new block is written as `gs://<bucket>/v1/blocks/<index, 12 digits>.json`, the JCS of
  `{v, block, blockHash, signature}`, to a bucket with a retention policy (`ANCHORS_BUCKET`), with
  `ifGenerationMatch: 0` so an object is only ever created. `anchors/{index}` records the URI and object generation.
  Blocks are anchored in order; if an object already exists (a retried tick), it must hold the same bytes.
- Verification downloads each anchor object and checks its content against the block and its generation against the
  record. `GET /v1/public/anchors/latest` returns the newest anchor record.
- Until `ANCHORS_BUCKET` is set, blocks are still sealed and signed, and the worker logs that it is not anchoring.
- **Smart anchoring** (spec §8): only when a new block exists — at most one object per minute, usually far fewer.
- The bucket's retention policy is **locked in production only**. Locking is irreversible: no object (or the bucket)
  can be deleted before retention expires. dev/staging use an unlocked policy. The retention period is Q11.
- **Recommendation:** make the anchor objects publicly readable (or mirror them to a public repository) so that
  outsiders hold copies. Bucket Lock prevents rewriting, but only outside copies prove the history was never forked
  from the start by whoever controls the project.
- The `audit-signing` public key is published in the repository and the anchor bucket.

## 9. Tallying (`ustp-tally`)

`ustp-tally` is pure, synchronous, dependency-free and uses integer arithmetic only. Ratios are `{num, den}` integers
compared by cross-multiplication with `BigInt`; no floating point affects an outcome.

**Validation.** The same validator runs at cast time (API rejects invalid ballots with 400) and at tally time
(defensive: anything invalid is counted under `invalid` and excluded). Contest specs are validated too (IDs, seats,
ratio bounds, tie-break order is a permutation of the candidates).

**Proposal.**
- Counts yes / no / abstain. Quorum participation = yes + no + abstain in this contest.
- Quorum (optional): `minBallots` and/or `rollRatio` (≥ ⌈roll × ratio⌉); unmet → outcome `no_quorum`.
- Pass rule: `threshold {ratio, comparison: gt | gte}` applied to yes / base, where base is `yes_no` (abstentions
  ignored), `yes_no_abstain` (abstentions count against) or `roll` (fraction of the whole roll). Default: more than
  1/2 of yes + no. Base 0 → `failed`.

**Choose up to N.**
- Valid ballot: distinct candidate IDs, at most `maxSelections`; `[]` is a valid blank.
- Rank by votes descending, then tie-break order. A candidate needs ≥ 1 vote to be elected.
- Support floor (optional): a candidate is eligible only if votes / valid contest ballots (blanks included) meets
  the floor threshold; seats may remain vacant.
- Fill seats in rank order from eligible candidates. A tie straddling the last seat is resolved by tie-break order and
  reported.

**Instant-runoff (single seat).**
- Valid ballot: distinct candidate IDs, at most `maxRanks`; `[]` is a valid blank (excluded from rounds).
- Each round counts every ballot for its highest-ranked continuing candidate; ballots with none are exhausted.
- A candidate with more than half of the continuing ballots is elected; if one candidate remains, they are elected.
- Otherwise the candidate with the fewest votes is eliminated. Ties for last: compare the tied candidates' counts in
  earlier rounds, most recent first, and eliminate the one with fewer; if tied in every round, eliminate the one
  latest in tie-break order. Every round, elimination and tie-break is in the output.

**Tie-break order.** The seed is revealed at tally. For each candidate contest, `ustp-audit` orders candidates by
`H(JCS({v:1, seed, contestId, candidateId}))` ascending; earlier is favoured (`tieBreakOrders` in `ustp-domain`).
Anyone can check `H(seed) = tieBreakSeedCommitment` from the scheduled election (its record and its
`election.scheduled` entry) and recompute the order.

**Results bundle** (implemented in M4a):

```
bundle = {v, electionId, definitionHash, roll {snapshotId, merkleRoot, count}, participationCount,
          sealedBlocks [{index, sealedHash, ballotCount}], tally {library: "ustp-tally", version},
          tieBreakSeed, tieBreakSeedCommitment, contests [{contestId, tieBreakOrder, result}]}
resultsHash = H(JCS(bundle))
```

- `buildResultsBundle` in `ustp-domain` builds it from public data only (the frozen definition, the roll's root and
  count, every sealed block, the revealed seed) and it holds no timestamps, so anyone can rebuild it byte for byte.
  Contests are in definition order; `result` is the `ustp-tally` output with every round, elimination and tie-break
  record; `tieBreakOrder` is null for proposals. `participationCount` is the ballots in the sealed blocks, which the
  sealer has checked equal the participation records.
- It refuses (throws) rather than count anything when the definition no longer hashes to `definitionHash`, the seed
  does not match its commitment, the sealed blocks do not verify (`sealedBlockProblems`), or a block holds parts of a
  contest the definition does not have.

**The tally** (implemented in M4a, `Tallier`, a step of every tick right after the sealer, §13):

- For each Closed election with `sealedAt` and no results yet, the worker reads the seed from the secret store by
  `tieBreakSeedRef`, refuses if `seedCommitment(seed) ≠ tieBreakSeedCommitment`, re-checks that the sealed ballots
  equal the participation count, builds the bundle and signs `JCS(bundle)` with the `audit-signing` key. Cloud KMS
  signs digests, and that digest is `resultsHash`, exactly as for ledger blocks (§8.3); the key is published in
  `signing_keys` on first use.
- One transaction re-reads the election and `results/{electionId}`, creates
  `results/{electionId} = {electionId, status: "provisional", bundle, resultsHash, signature, computedAt, ledgerSeq}`
  and ledgers the public `results.computed` entry (`electionId, resultsHash, definitionHash, participationCount,
  tallyVersion, tieBreakSeed`), so the reveal of the seed is itself in the signed, anchored ledger. Overlapping ticks
  record one result; a losing tick's signature is discarded.
- A refusal fails the tick (500) on every tick until someone fixes the cause, so Cloud Scheduler records it; other
  elections are still tallied. Sealing completes on the tick that closes an election, so results normally follow on
  that same tick, and the same tick's ledger block covers `results.computed`.
- `GET /v1/public/elections/{id}/results` returns the record (404 until computed); the public election record carries
  its status, hash, time and ledger entry (`results`).
- `GET /v1/public/elections/{id}/results.csv` serves the same results as CSV for spreadsheets (`resultsCsv` in
  `ustp-domain`), exactly when the record is served: Google Sheets loads it with
  `=IMPORTDATA("https://<host>/v1/public/elections/<id>/results.csv")`, which the results page offers to copy, so no
  Google API, account or credential is involved. It is made from the stored bundle, with contest titles and candidate
  names from the frozen definition, and holds nothing else (no participation, ballots or member data). Its first rows
  give the election, the status (and `certifiedAt`), the results hash, the results page and the signed bundle's URL,
  and say that the signed bundle, not the CSV, is the authoritative record; then each contest: proposal counts, quorum
  and outcome; choose-N ranking, support floor and winners; IRV votes per round, exhausted ballots and each round's
  result; ballots, blanks, invalid, tie-breaks and the tie-break order. RFC 4180 (CRLF, every row the same width),
  UTF-8 without a byte-order mark, and any cell starting with `=`, `+`, `-`, `@`, tab or carriage return gets a
  leading `'` so a spreadsheet cannot run it as a formula. Links use the host the request arrived at:
  `X-Forwarded-Host` (sent by the Vite dev proxy, and expected from Firebase Hosting's rewrite), else `Host`.
- **Word document** *(added)*: "Download as Word" on the results page (beside the CSV), and "Download ballot as Word"
  on the ballot page and in the election editor, save the election as a `.docx`, which Google Docs opens as it is
  (upload it to Drive, then Open with Google Docs). The browser builds it with the `docx` library
  (`apps/web/src/election-docx.ts`, its stamp block from `docx-stamp.ts`, loaded only on download), so no endpoint, Google API or sign-in is involved. The
  ballot: title, voting window, secret or roll-call, and every contest in order with its description, its rules in
  words (seats, choices, ranking limit, pass rule, quorum), candidates and statements, and each proposal's text (for an
  amendment, the bylaws lines it changes, then the reasons). On the results page the results follow: provisional, or
  certified with the date; turnout; per contest the outcome, the counts, the IRV rounds, tie-breaks and the tie-break
  order; then the results hash, definition hash and revealed seed, with links to the results page and the signed
  bundle. A stamp block gives the hashes and says the signed bundle is the record; a draft's is
  marked as not final, with the definition hash as it stands. It holds only what the page already shows: the
  definition, the signed results, and the proposal texts the viewer may read. The public record names proposals by
  title and content hash only, so the results page fetches the ballot (`GET /v1/elections/{id}/ballot`) for a
  signed-in voter on the roll and otherwise names each text by its hash; no roll, participation or voter identity goes
  in. The builder refuses a proposal text that does not hash to the definition's `contentHash`, and results whose
  `definitionHash` is not the definition's. File name `ustp-vote-<title>-<date>.docx`, with `-ballot` before the date
  for the ballot alone. With results, the document opens with the synopsis (below), before the ballot.
- **Synopsis** *(added)*: the results page opens on a **Synopsis** tab (beside **Full results**), laid out as the
  party's own results documents are, for publishing as it is. At the top: the voting window, the number on the roll,
  ballots cast, turnout, when the results were counted, and the status in words (provisional: signed and ledgered, not
  yet certified; or certified, with the date, by an Election Admin and an Auditor). Then one entry per contest in
  ballot order, numbered: a proposal's yes, no and abstain votes with their shares of its ballots, its yes share against
  the pass rule's base beside the threshold, its quorum if it has one, and Passed, Failed or No quorum; a choose-N
  contest's candidates, most votes first, with votes, share of its ballots (blanks included, the base a support floor
  uses), Elected or Not elected, and blank ballots; a ranked-choice contest's winner with its share of the continuing
  ballots in the round that elected it and in the first round, the rounds themselves left to the full results. It
  closes with the tally ("14 of 20 proposals passed; 6 failed", and the seats the candidate contests filled or left
  vacant) and the results hash and page. Figures come from `resultsSynopsis` in `ustp-domain`, from the signed bundle
  and the frozen definition only (it refuses a definition the bundle was not counted from); shares stay exact until
  `percent` rounds them half up to one decimal in integer arithmetic. The yes share and its threshold are shown with
  more decimals when one would make them look equal while they are not (1,001 of 2,001 is 50.02% against 50.00%), so
  a displayed share never seems to contradict the outcome, which is always the tally's. The words
  (`apps/web/src/elections/synopsis-text.ts`) are shared by the page and the Word file. **Print** prints the synopsis
  alone, black on white in either theme, without the header, menu, banners or buttons.

**Checking results** (`checkResults` in `ustp-domain`, run by the results page `/results/{id}` and by the integration
tests): the bundle's hash and signature; that it names the frozen definition and the approved roll; that the revealed
seed matches the published commitment; that every published sealed block is counted and recomputes from its parts; a
full re-tally with the page's own `ustp-tally` that must reproduce `resultsHash`; then the `results.computed` entry
through its signed ledger block to an anchor.

Certification (two-person, implemented in M4b, §6.1) ledgers `results.certified` referencing the same hash and marks
the record `certified` with `certifiedAt` and `certifiedLedgerSeq`; the bundle, its hash and its signature are
unchanged. For certified results `checkResults` adds the certification: a `results.certified` entry at
`certifiedLedgerSeq` naming this hash, its inclusion in a ledger block, that block's signature and an anchor. The
results page, the CLI and the tests pass it that entry. *(Added 2026-12-08:)* when the Site Admin who requested a step
approved it (§10.2), the check says so and passes with a warning, never a failure: the certification step reads
"Certified by the Site Admin who requested it, without an independent Auditor", and a step "Approved by the person who
requested it, a Site Admin" names each such step from the record's `selfApprovals` with its ledger entry. A step's
`warning` (`CheckStep`) carries the text. The certification step fails when the entry's mark and the record's list
disagree, so neither can hide one.

## 10. Administration and separation of duties

### 10.1 Roles (spec §5)

| Capability | Membership Admin | Election Admin | Auditor | System Admin | Site Admin |
|---|:-:|:-:|:-:|:-:|:-:|
| Triage applications and photos; add members, one or from a CSV file (§5.13); view member profiles; change member status; correct member details; change the registration form's wording (§5.2) | ● | | | | ● |
| Write to members and answer them as the membership team, in the membership inbox, giving, noting and closing its conversations; see the emails the site sent a member, on their record (§10.13) | ● | | | | ● |
| Create, rename, archive and restore teams; name and remove their leads; change anything on any team (§5.7) | ● | | | | ● |
| Moderate the forum: remove and restore posts and comments, lock and pin threads, see and close reports (§5.9) | ● | | | | ● |
| Put a forum proposal on a draft election's ballot (§5.9) | | ● | | | ● |
| In the members' room, having accepted its terms: delete any message or memory item, change any action item, switch the assistant off and on (§5.10) | ● | | | | ● |
| Open or close the members' room for everyone (Admin › Members' room; §5.10) | ● | | | ● | ● |
| Switch the members' room's model server on or off, which decides its GPU cost (§5.10) | | | | ● | |
| Create/edit draft elections, contests, proposals; delete a cancelled election nobody voted in, or a finished rehearsal in testing mode (at once; §6.1) | | ● | | | ● |
| Request roll snapshot, scheduling, certification, cancellation | | ● | | | ● |
| Define or change offices (at once; §6.4); request an appointment to an office or the end of a term (§6.4) | ● | ● | | | ● |
| Approve roll, scheduling, certification, cancellation, an appointment to an office, ending a term of office | | | ● | | ● (never their own request) |
| Read full ledger, run verifications | | | ● | | ● |
| Grant/revoke roles (one admin, at once; §10.2) and see who holds them (§10.3) | | | | ● | ● (every role but System Admin, never a System Admin's) |
| Delete an account the deployment lists (at once; §4); in testing mode, delete test voters (at once; §10.4) | | | | ● | |
| In testing mode, the other testing tools: personas, acting as them, demo elections (§10.4) | | | | ● | ● |
| Sign-in switches, the two-step requirement for members and whether Site Admins need two-step (§4), the API keys (§5.6) | | | | ● | |
| The navigation settings (§10.5), the link hub and the home page quote (§10.5, §10.6), the email settings, setup check, email log, test emails and approving emails to members (§6.8, §10.12), the sign-in log and site analytics (§10.7), which teams have the Bills tool (§5.14), operations | | | | ● | ● |

**Content roles** *(added)*: Course Administrators run the courses: they add courses and place them on the course
map, publish them, see how each student stands and turn each student's messages with the instructors on or off, the
instructors being themselves (§10.8). **Communications Admins** publish the party's news, press kit and share kit,
plan its social media and read suggestions from the public, and also edit the Link hub (§10.9). Neither has any
membership, election, ballot or audit power, and Course Administrators see no learner's email. Site Admins do what
both do (below).

**Site Admins** *(added 2026-11-08, the owner's decisions)* have most of what System Admins have, as the last four rows
of the table show, and wherever this document gives System Admins a power those rows do not keep for them alone, Site
Admins have it too (`SITE_ADMIN_ROLES`, `administersSite` in `ustp-domain`). They delete no account and no test voter:
the API answers them 403 on both routes (§4, §10.4). They grant and revoke every role but System Admin, Site Admin
included, and never change the roles of a System Admin's account, so a Site Admin can neither make a System Admin nor
weaken one (403; §10.2). The owner first kept the testing tools with System Admins, then gave Site Admins all of them
but deleting test voters (*changed 2026-11-14*, the user's decision; §10.4); the sign-in settings, the API keys and the
room's model server stay with System Admins, as recommended when the owner stated no preference on those, and Site
Admins approve emails to members like System Admins (§10.12). Like System Admins they sign in with two-step
verification on every page (§4), unless a System Admin switches that off for Site Admins (*added 2026-11-09*, the
owner's decision; §4), have the Bills tool (§5.14), and are never made by the bootstrap (§4). In testing mode a System
or Site Admin can act as a Test Site Admin persona, which changes the roles of test personas only (*added 2026-11-13*,
the user's decision; §10.4).

**A Site Admin does what every other role does** *(added 2026-11-15, the user's decision: "site admin should be able
to do everything every other role except what system admin can do")*. A Site Admin acts as a Membership Admin, an
Election Admin, an Auditor, a Course Administrator and a Communications Admin without being granted any of them, and
as any role added later, but never as a System Admin. It is one rule in one place: `effectiveRoles` in `ustp-domain`
turns the roles an account holds into the roles it acts with (`SITE_ADMIN_ACTS_AS`: every role but System Admin, for
an account that holds Site Admin; the roles held, for anyone else). The API's guard checks every role route against
the roles acted with (`@Roles`, §4; `ctx.roles`), so no route was edited, and the web app's `hasRole` and the
navigation settings (§10.5) follow the same rule, so a Site Admin sees the other roles' tabs, links and buttons.
`GET /v1/me`, the People list and the ledger still show the roles **held**, which for such a person is Site Admin.

- **What stays with System Admins**, exactly as before: granting and revoking System Admin and changing the roles of
  a System Admin's account (§10.2); deleting an account (§4) and deleting test voters (§10.4); the sign-in switches,
  the two-step requirement for members, whether Site Admins need two-step and whether admins must sign in with Google
  (§4); the API keys (§5.6); the room's model server (§5.10); and making a Site Admin an Auditor, ending it, or making
  an Auditor a Site Admin (below; it now changes only what that person holds, since a Site Admin acts as an Auditor
  anyway). Those routes name System Admin alone, and no rule makes a Site Admin one.
- **Two-person requests** *(the user's decision, 2026-11-15: "let site admins approve 2 person requests too")*. A Site
  Admin **requests** every two-person action (§10.2) as an Election or Membership Admin and **decides** one as an
  Auditor, with no Auditor role granted. What still holds is the rule itself: the approver is a different person than
  the requester and is not the account the action is about (`checkCanApprove`), with a sign-in no older than 15
  minutes. What this gives up: two Site Admins can request and approve a roll, a schedule, a certification or a
  cancellation between them, and since Site Admins grant Site Admin, one person who made a second account a Site Admin
  could do both halves; an Auditor is no longer the only check on an election. Every request, decision and role grant
  is ledgered with who did it. (Before this decision the same day's first version kept deciding to people granted
  Auditor.)
- **Their own requests** *(added 2026-12-08, the user's decision: "Allow Site Admin to audit own election and do all
  election steps with a warning and a audit trail warning that auditing own election is not recommended... but allow
  it to proceed so Site Admin can do everything pertaining to an election")*. A Site Admin may also approve a request
  they made themselves, after a warning, and the ledger, the election's public record and every results check say so
  (§10.2). **One Site Admin can therefore run and certify an election alone**, with no independent check, and the
  public record shows that they did (§2). Nobody else may: every other role, and a Site Admin acting as a test persona,
  keeps the two-person rule.
- **Who is told, and who can be given work.** Notices about a role's work (a new application or a reported message for
  Membership Admins, a conversation nobody has taken) go to the people granted the role, not to every Site Admin. A
  Site Admin can be given a membership conversation or a social calendar item, and is told once it is theirs
  (`DirectoryService.roleTeam`: the role's holders and the Site Admins).
- **Other roles granted to a Site Admin** now add little: that role's notices, its start page and the links it hides
  (§10.5). The limits below are unchanged.
- An Election Admin who is a candidate may not act on that election (Q12): that holds for a Site Admin acting as one.

**Incompatible role pairs:** Auditor with any other role, and System Admin with Site Admin, which would add nothing.
**At most two roles per person** *(added)* (`MAX_ROLES_PER_ACCOUNT`): one person may combine two of Membership Admin,
Election Admin and System Admin, never three, so no one person both runs the membership, runs elections and
controls who holds roles. **A Site Admin is the exception to both** *(changed 2026-11-14, the user's decisions: "allow
site admin to have 3 roles and the auditor role", three besides Site Admin, in any combination)*: a Site Admin may
hold **Site Admin and three more roles** (`SITE_ADMIN_MAX_ROLES`, four in all), and **may be an Auditor too**, with
Election Admin or Membership Admin beside it if granted. This gives up, for that person, the separation the two rules
keep for everyone else: one Site Admin can run the membership, run elections, change roles and audit. What still
holds: every two-person action needs two different people (`checkCanApprove`, "a different person"), but for a Site
Admin, who since 2026-12-08 may approve their own request after a warning, marked in the ledger and on the public record
(§10.2); nobody changes their own roles; and every grant and revocation is ledgered
(`role.granted`, `role.revoked`, with who did it). Making a Site Admin an Auditor, ending that, and making an
Auditor a Site Admin are for **System Admins only** (403 for a Site Admin, `changesAuditingSiteAdmin`; my reading of
"can be revoked by the system admin"), so Site Admins do not make one another the auditors of their own work. A
System Admin is never a Site Admin, so is never an Auditor and keeps to two roles. `checkRoleChange` in
`ustp-domain` applies the rules to every grant (a conflict is named first when a grant breaks both; the limit counts
the role being granted, so someone with two roles can be made a Site Admin); a revocation is
always allowed, so an account granted more before the limit can be brought within it, except that Site Admin is not
revoked while the roles left need it (an Auditor with another role, or more than two): another role goes first (409,
"revoke another role first"). The role-change form shows the
refusal in words before sending, and the API refuses the grant (409). An Election Admin who is a candidate in an election may not
act on that election (Q12; enforced on every edit, and nobody can add themselves as a candidate). All admin roles require MFA for the admin tools, and System and Site Admins on every page, but Site Admins nowhere while their setting is off (§4). The first System Admin is bootstrapped once from deployment
configuration and ledgered; the bootstrap grant keeps to the same rules, so an account that is an Auditor or already
holds two roles, or is a Site Admin, is left as it is (logged) and becomes System Admin at a later sign-in once it holds one role.

The admin console is in the web app's menu for whoever the navigation settings show it to: by default everyone
(§5.2, §10.5). Signed out, it leads to sign-in and back; signed in with no role, to a page saying it is for party
officers and that a System or Site Admin grants roles (§10.2). Each officer sees the sections the settings give their roles, which
are never more than the roles allow, and a page their roles do not cover (an election, for a Membership Admin) returns
to the console.

The console's sections are a side menu beside the section shown, laid out as the Google Cloud console's: a row per
section with its icon and name, under five small headings (Membership: Applications, Members, Membership inbox,
Registration form, Getting started, Photos, Teams; Elections: Elections, Offices, Candidacies, Approvals, Audit
ledger; Community: Forum, Members' room, Course administration, Bills; Outreach: Communications, Email, Link hub, Home
page quote; System: People, Sign-in methods, Security, API keys, Navigation, Testing), a heading with none of the
person's sections left out. A star beside each row adds the section to the person's favourites, under a Favourites
heading above the rest in the order starred, leaving its usual group as the Cloud console's pinned products do; its
star again takes it back. The star shows while the row is pointed at or has focus, always once starred, and always on a
touch screen. Favourites are kept in the browser, per account (`localStorage`, as the ballot list's "Show finished
votes" is, §10.5): nothing is sent to the api, another device starts with none, and someone else signing in on the same
browser has their own; a starred section the person no longer sees is left out of the menu but kept. The section shown is a bold orange pill, marked as the current page for screen readers,
and the menu stays in view under the header while a long section scrolls; Applications carries the count of
applications waiting. Each section keeps its address, `/admin?tab=<section>` (`?tab=bylaws` still opens the
Registration form), and each row is a link to it, so a section opens in a new tab too; picking one replaces the
address, as the tabs it replaced did, rather than adding to the history, and a section once opened keeps its state
while another is shown. With no section in the address the console opens the menu's first: the first favourite, or
without any, Applications for a Membership Admin or a Site Admin (who is shown every other role's sections), Elections
for an Election Admin or an Auditor, Approvals for a System Admin, Communications for a Communications Admin and Course
administration for a Course Administrator. Under 1024 px wide the menu folds
into a button naming the section shown, which opens it as a drawer from the left edge with a close (X) button, focus on
the section shown; picking a row, the X, Escape or a tap outside closes it. The menu only orders and groups what the
navigation settings show (§10.5); the API decides what each role may do.

### 10.2 Two-person rule

`approval_requests/{id}`: `{action, target, payload, payloadHash, requestedBy, requestedAt, approverRole, status,
decidedBy, decidedAt, reason, expiresAt}`.

- Approver ≠ requester (by `accountId`), holds `approverRole` at decision time, signed in with MFA within 15 minutes.
  A Site Admin acts as every role but System Admin (§10.1), so both requests these actions and decides them (*added
  2026-11-15*), their own included after a warning (*added 2026-12-08*; below).
- The account an action affects (`subject`, when it is an account) may be neither requester nor approver.
- The approver approves `payloadHash`; approval executes immediately (status `executed`), re-checking every
  precondition and acting on exactly that payload. Statuses: `pending` → `executed` | `rejected`.
- Requests expire after 7 days. Expiry is worked out from `expiresAt` wherever a request is read, never written: an
  expired request keeps the status `pending` on its record, with no ledger entry of its own (`approval.requested`
  already records when it was made, and so when it lapsed). From its expiry on it is no longer waiting for a
  decision: the api leaves it out of the pending list (the Admin page's "Pending two-person requests", the home
  card's count, the Offices tab) and out of an election's requests, refuses to approve or reject it (403, "request
  has expired"), and lets the same action be requested again. A voter roll whose request expired stays `pending` on
  its own record too; the election page shows it as "request expired", and a new roll request replaces it.
  Request and decision are ledgered, plus the executed effect (e.g. `results.certified`) in the same transaction.
- Implemented in M1 for role changes and generalized in M2b: each action has a handler that re-checks its
  preconditions inside the decision transaction and returns its ledger entries and writes. Only one request per
  action and subject can be waiting for a decision at a time. For election actions the approver must not be a candidate in that
  election.

In the table, a Site Admin counts as each requester and as the approver, and may be both for one request (below).

| Action | Requested by | Approved by |
|---|---|---|
| `roll.approve` | Election Admin | Auditor |
| `election.schedule` | Election Admin | Auditor |
| `election.certify` | Election Admin | Auditor |
| `election.cancel` (Scheduled/Open) | Election Admin | Auditor |
| `position.modify` (ending a term; §6.4) | Membership or Election Admin | Auditor |
| `position.appoint` (a term by appointment; §6.4) | Membership or Election Admin | Auditor |

**A Site Admin deciding their own request** *(added 2026-12-08, the user's decision, §10.1)*. The one exception to
"approver ≠ requester", for all six actions above:
- **Who.** `decidesOwnRequests` in `ustp-domain`: an account that holds Site Admin, acting as itself. Acting as a
  test persona (§10.4) never decides its own request, the Test Site Admin included, whoever acts as it (403, "the
  approver must be a different person than the requester: a test persona never decides its own request"), so a
  System Admin cannot reach the exception through the Test Site Admin, and rehearsing with personas keeps two of them.
  Every other role, alone or combined, is refused as before (403, "the approver must be a different person than the
  requester").
- **What still holds.** Everything else in `checkCanApprove`: the approver role (a Site Admin acts as an Auditor),
  never a request about their own account (and `checkCanRequest` refuses requesting one), two-step verification, a
  sign-in within 15 minutes, the 7-day expiry, and for election actions never a candidate in that election.
- **The warning.** Approving one's own request is refused (409, problem type `/problems/own-request-unconfirmed`)
  with the warning as its detail until the decision says `confirmOwnRequest: true`
  (`checkOwnRequestConfirmed`). The warning (`selfApprovalWarning`): "You requested this yourself. Auditing your own
  election is not recommended: an independent Auditor should approve it. If you approve anyway, the audit ledger and
  the public record show that you approved your own request, as a Site Admin." ("Approving your own request" for the
  two office actions.) The web app shows it first as a dialog, "Approve your own request?", whose safe button is
  Cancel and whose other is "Approve anyway", and only then asks for the reason. Rejecting one's own request, which
  takes it back, needs no warning, and is marked like an approval.
- **The trail.** In the decision's transaction: `approval.decided` and every effect entry carry the `selfApproval`
  mark (§8.2); the request record gets `decidedByRequester: true`; and for the four election actions the election
  record adds `selfApprovals: [{ action, approvalId, ledgerSeq, approvedAt }]` (`ledgerSeq` the effect entry's),
  published in the election's public record because the public entries do not name the requester.
- **Where it shows.** Admin › Approvals highlights one's own requests with a note, and lists the last 100
  self-approved under "Approved by the person who requested them" (`GET /v1/admin/approvals/self-approved`, the roles
  that see requests); the election editor's "Where this election is" card has a warning banner and a line on each step
  approved so; Admin › Audit ledger has a banner and marks those entries "self-approved"; the public results page's
  certified banner says "by the Site Admin who requested it, without an independent Auditor", a printable warning
  banner names the steps, the synopsis's Status (results page, Word file and MCP) says "by the Site Admin who requested
  it, without an independent Auditor" (`ResultsSynopsis.selfCertified`), the Word file adds the warning, the results
  page's link preview (§15, "Link previews") says "Certified without an Auditor" on its card and in its description and
  adds a sentence for any other step approved so, and "How these results were checked" shows their steps with a
  warning icon and text (§9);
  `ustp-verify` and the MCP server's `get_audit_report` report a `[WARN]` finding for each and end "VERIFIED WITH
  WARNINGS" (§16), and `get_election_status` and `get_results` give `selfApprovals` (§3.4); the home page's approvals
  card counts one's own ("N requests waiting for your decision (K your own)").
- **Checked both ways.** A warning is never a failure, but the record and the ledger must agree: a marked public entry
  the record does not list, or a listed step whose entry is not marked, fails `ustp-verify` and `checkResults`.
- **What else could stop one Site Admin running an election alone**, left as it was (the user was asked before any of
  it changes): a candidate in an election may not administer it, nor add themselves as a candidate (Q12); a request
  about one's own account (appointing oneself to an office); two-step verification and a sign-in within 15 minutes
  for each decision; a rehearsal roll of test voters only in testing mode (§10.4); deleting test voters, for System
  Admins only (§10.4).

Defining or changing an office is no longer two-person: one Membership or Election Admin does it at once (§6.4).
Deleting a cancelled election nobody voted in is one Election Admin's action too, like cancelling a draft (§6.1).

**Role changes need one System Admin.** `POST /v1/admin/roles` grants or revokes a role and takes effect at once: no
request, no second admin. Any System Admin may change anyone's roles but their own, System Admin and Auditor
included, so one admin can make another System Admin or remove the others alone. The API checks
(`checkCanChangeRole` in `ustp-domain`): the caller holds System Admin, signed in with MFA within 15 minutes (as for an
approval, since the change executes at once), the account exists and is not the caller's, and the change fits the
roles it holds now (no duplicate grant, no revoking a role it does not hold, the Auditor incompatibility). The
change is ledgered as `role.granted` / `role.revoked` with that admin as actor and the reason in the payload, in the
same transaction as the `role_assignments` write.

**A Site Admin** *(added 2026-11-08)* changes roles the same way, under the same checks, for every role but System
Admin, Site Admin included, and never on an account that holds System Admin: `checkCanChangeRole` refuses both as
forbidden (403: "system_admin is granted and revoked only by a system_admin", "the roles of a system_admin are changed
only by a system_admin"). The API checks before the change with the roles unknown and again inside its transaction with
the roles the account holds then, so an account ID typed in gets the same answer. The role-change form offers a Site
Admin no System Admin and no "Change roles" on a System Admin's row. A System Admin acting as the Test Site Admin
changes the roles of test personas only (§10.4).

This replaced a two-person rule for role changes (`role.grant` / `role.revoke`, approved by another System Admin).
What it gives up: a single System Admin account, if compromised or misused, can take over role management and lock the
other admins out, and the ledger records it only after the fact. Requests made under the old rule stay decidable
(approve or reject by a System Admin other than the requester and the affected person) until they expire; nothing
creates new ones.

### 10.3 People list

System and Site Admins need to see who holds which role, and to name the person a role change is about, without asking
them for their account ID. `GET /v1/admin/accounts` (System or Site Admin, so MFA and the revocation check apply like any admin
route) lists accounts with only what that needs: accountId, display name, primary email and whether it is verified,
when the account was created, the member status if there is a member record, and the active roles from
`role_assignments`. It shows no legal name, state, statement, logins or photo; those stay with the Membership Admin
(§5). It is read-only and writes nothing, not even to the ledger.

- Order is by primary email (stored lowercase), then accountId; `email` filters by prefix and `after` (the last
  row's accountId) pages. `role` (a role, or `any`) lists only role holders, gathered from their assignments, so finding
  the admins never means paging through every member. Pages hold up to 100 rows.
- Roles come from one query for every unrevoked assignment: role holders are few, and the list and the role filter
  both need all of them. The query needs only single-field indexes.
- The web app's People tab (System and Site Admins) shows the list with role chips and an Offices column *(added)*: the offices
  each account holds now, from the offices list (`GET /v1/admin/positions`, readable by every role; §6.4), as the
  Members tab shows them (§5.2), so an admin sees roles and offices side by side. The role-change form picks the person from
  the same list, typing an account ID stays as a fallback, and the form explains a refusal before sending it with the
  API's own checks (`checkCanChangeRole` in `ustp-domain`: not for your own account, compatible with the roles held, at most two roles, or four for a Site Admin).
  The form sits in the People tab, under the list ("Change roles" on a row fills it in), and asks for confirmation
  before sending, because the change takes effect at once. The API still decides.
- **Delete account** *(added)*: each row says whether the deployment lists the account for deletion
  (`onDeletionList`, from `DELETABLE_ACCOUNT_EMAILS`; §4), and for a System Admin a row that is listed and not their own,
  member or not, gets a "Delete account" button (a Site Admin sees none, and the API answers them 403); the API refuses, with its reason, an account an election has on its roll or among those
  who voted. It asks for a written reason in a dialog that says the deletion happens at once, cannot be undone and
  needs no other admin, that a member's membership, its history and applications go too, and that the ledger keeps its
  entries; then it reloads the list. On a deployment
  that lists nobody, no row has the button.

### 10.4 Testing mode

Rehearsing an election means doing every step as the person whose role it is, and the two-person rule (§10.2) needs a
different account on each side. Testing mode lets one System Admin do that alone, on a test deployment only.

- **Where:** off by default. The api refuses to start with `TESTING_MODE=true` unless it runs against the emulators
  or `DEPLOYMENT_ENVIRONMENT` is `dev` or `staging`, and Terraform's `testing_mode` variable is refused for `prod`.
  Dev has it on.
- **Personas:** `POST /v1/testing/personas` (System or Site Admin) creates whichever admin persona is missing (Test
  Membership Admin, Test Election Admin, Test Auditor, Test Site Admin, Test Course Admin, Test Communications Admin:
  one per role but System Admin, so a role added later gets its persona the next time this runs, and a deployment
  whose personas were made before gets just the new one) and adds the requested number of numbered test voters, at
  most 50 per deployment. A persona is an ordinary account with no login (no email, no `account_identities`) plus a
  `testing_personas` record. Admin personas get their role directly; voters become Active members on the bylaws in
  force, or on none while none are (§5.2). Each persona is created in its own transaction with the ledger entry its real
  counterpart gets (`role.granted` or `member.status_changed`, reason `test persona`), naming the System or Site Admin
  as the actor. There is no System Admin persona: deleting accounts and test voters, the sign-in settings, the API
  keys, the room's model server and System Admins' roles stay with real System Admins.
- **Who uses the testing tools** *(changed 2026-11-14, the user's decisions)*: System Admins and Site Admins, each as
  themselves, except deleting test voters, which stays with System Admins (403 for a Site Admin,
  `checkCanDeleteTestVoters`). Every `/v1/testing` route and `X-Act-As` need the second factor the admin routes need
  (403 `mfa-required`, "acting as a test persona requires multi-factor sign-in"): always of a System Admin, and of a
  Site Admin while the Site Admins' two-step setting (§4) is on. *(Changed again the same day, the user's decision:
  earlier a Site Admin needed one here even with that setting off, because personas approve elections; now the
  setting covers the testing tools too, so with it off a Site Admin makes and acts as personas with only a
  password.)* The Testing tab says that acting as a persona needs two-step verification only to someone it is needed
  of (`GET /v1/me`'s `mfa.required`, the same rule), so a Site Admin with the setting off is not told otherwise
  *(2026-11-15)*. The `/v1/testing` routes refuse while acting as a persona (403, "stop
  acting as a test persona first"), so the Test Site Admin, itself a Site Admin, never reaches them, and the web app
  shows no Testing tab while acting. The Testing tab's visibility for Site Admins is a navigation setting (§10.5),
  shown by default; on a deployment whose navigation was saved before, where it was locked off, a System Admin turns
  it on in Admin › Navigation. Other admins and members get 403. *(Checked 2026-11-15, when Site Admins were given the
  other roles' tools: nothing was missing here. A Site Admin already makes personas, acts as each of them and makes
  demo elections; the one thing that can stand between a Site Admin and the tab is that saved setting.)*
- **The Test Site Admin** *(added 2026-11-13, the user's decision)*: acting as it, a System or Site Admin sees and does what a
  Site Admin does (§10.1) and nothing more: the console shows the Site Admin's tabs, which since 2026-11-15 include the
  other roles' (it requests and decides two-person actions like any Site Admin), and no Testing tab, every
  `/v1/testing` route answers 403, deleting an account or a test voter answers 403, and so does any change to a System
  Admin's roles or to System Admin. Its role changes are for **test personas only**: `POST /v1/admin/roles` while
  acting refuses any other account (403, `checkActingRoleChange` in `ustp-domain`, checked inside the change's
  transaction against `testing_personas`), so the ledger never names a persona as the one who changed a real
  account's roles; those stay with real System and Site Admins, recorded under their own names. Like any persona it is
  one account holding one role, so the at-most-two-roles rule and the System Admin–Site Admin incompatibility (§10.1)
  apply to it as to any account, and the acting admin's own roles are untouched. Whoever acts as it was checked
  as themselves (below), so what it can reach does not depend on the Site Admins' two-step switch (§4).
- **Acting:** a request with `X-Act-As: <persona accountId>` runs as that persona. The guard checks that testing mode
  is on, that the caller is a System or Site Admin signed in with MFA (or a Site Admin without it while the Site
  Admins' two-step setting is off, §4) whose token is not revoked, and that the target
  is a persona; the request's account and roles are then the persona's, and the acting admin is kept as its `operator`.
  Every route behaves as it would for the persona, two-person checks included, so a rehearsal exercises the real
  rules, and ledger entries name the persona. The api logs each acting request with operator, persona, method and
  path, and the request's own line in the developer log (§14) names both; that log is what ties a persona's actions to a
  real person. Linking and unlinking logins refuse while acting, and so does a role change on any account that is not
  a test persona; `GET /v1/me` reports `testing.enabled` and `testing.operator`.
- **Web app:** Admin → Testing (System and Site Admins, testing mode only, never while acting) creates personas,
  starts acting as one and makes demo elections; only System Admins see its Delete buttons. A bar under the menu names the persona, switches to another or stops. The choice is per browser tab
  (sessionStorage), so two tabs can be two personas; switching reloads the page as the new persona, and ballot receipts
  are kept per persona. While any admin persona is missing, the tab offers to create it, naming each one. Acting as a
  voter opens the ballots; the Test Site Admin opens on People, the Test Course Admin on Course and the Test
  Communications Admin on Communications, the other admin personas on the console's first tab they can see. While a
  tab acts as a persona, the People tab loads the personas as the acting admin, offers "Change roles" only on their
  rows, and the role-change form says why it would refuse any other account before sending.
- **Rehearsal roll:** the Election Admin can request a roll of the test voters only (§6.3), which the editor offers as
  "Request rehearsal roll" in testing mode and marks "Rehearsal roll: test voters only". The verify CLI reads who the
  roll holds from the ledger and reports a rehearsal as one.
- **Test votes** (`ustp.test-votes` v1, `testVotesSchema` in `ustp-domain`): a JSON file of how test voters 1, 2, …
  vote in a rehearsal, and what the results must then be.
  - **Ballots:** each test voter's choices, by contest title or ID and candidate name or ID. A proposal takes `yes`,
    `no` or `abstain`; a candidate contest takes the candidates chosen or ranked, `[]` for a blank; any contest takes
    `random`. A contest left out is skipped.
  - **`random: {voters, seed?, skipRate?}`:** voters 1 to `voters` without a ballot of their own cast a random one.
    With a `seed` the ballots are the same everywhere (SHA-256 of `seed:n`), so a rehearsal can be repeated exactly.
  - **`expect`:** a proposal's outcome, or a contest's winners in any order. **`expectBylawsSha256`:** the SHA-256
    of the bylaws its passed amendments give (§6.6).
  - `planTestBallots` resolves a file against the frozen definition and checks every ballot with `ballotProblems`, as
    the api would. `expectedResultProblems` compares the results bundle with `expect`.
  - The test voters cast the ballots through the ordinary ballot endpoint, with the browser's checks. No endpoint
    takes a votes file, so it cannot be used to cast ballots for anyone else.
- **Examples** (`examples/`, with a `manifest.json`): the offices, the example bylaws (not the party's), the dev
  seed's elections and a bylaws-amendments election as `ustp.election` files (§6.7), and votes files for three of
  them. The local seed (`npm run seed:emulators -w apps/server`) imports them. A server unit test checks that every
  file parses, makes a draft ready to schedule and plans its votes, and that the amended bylaws file is what the
  amendments its votes pass give.
- **Demo elections** *(added 2026-10-28)*: `POST /v1/testing/demo-elections` (System or Site Admin, testing mode only, 404
  otherwise; "Create demo election" in Admin → Testing) makes up an election at random and schedules it as a
  rehearsal in one request, so a demonstration can go from voting to results without building a ballot first.
  - **What it is:** `demoElection` in `ustp-domain`, a pure function of a random number generator (`seededRandom`),
    builds an `ustp.election` package (§6.7) on Transhumanist themes from fixed word lists: a title "[Demo] {year}
    {group} {event}", such as "[Demo] 2027 Longevity Caucus Officer Election"; a description saying it is a
    demonstration, made up at random, with invented candidates, test voters and no email; one leadership office (Chair,
    Vice-Chair, Secretary or Treasurer) and one or two others (such as Director of Life-Extension Outreach), each with
    two to four candidates counted by instant runoff, plurality or approval; sometimes a committee electing two or three
    (block voting); and up to two ballot measures (amending a platform plank on morphological freedom, the rights of
    artificial minds, and so on) passing by a majority or two thirds of the yes and no votes, each text ending "This
    text was made up for a demo election. It is not party policy." Secret or roll-call is drawn too, unless the request
    says which, with the smallest anonymity threshold, 2. Every candidate is invented: a first name and a surname from
    two lists that the unit tests check against well-known transhumanists and party figures, with a short platform of a
    background and two pledges. No contest fills an office and no candidate is linked to an account. The same seed
    gives the same ballot; the request may give one (`seed`), and otherwise a random one is used and returned.
  - **How it is made:** through the ordinary services, as a rehearsal is built by hand. The admin personas are created
    if missing and test voters added until five are Active (409 while a persona's role has been revoked). The Test Election Admin imports the package, opening a minute later (`opens: 'now'`, the
    worker's next tick) or five (`'soon'`) and open for `votingMinutes` (5 to 1,440; 15 by default), and requests a
    rehearsal roll and the schedule; the Test Auditor approves both. Each request and decision gives the reason "Demo
    election, made up at random for testing (Admin → Testing)", and every check of those steps applies: the two-person
    rule between the personas, the definition and roll hashes, the tie-break seed. The approvals need a sign-in within
    the last 15 minutes, so that is checked before anything is written, and a demo that fails on the way is cancelled
    and deleted again as a draft. The api logs that the System
    Admin acted as the two personas, as for any acting request. The answer is the scheduled election's detail and the
    seed.
  - **Its roll** is the test voters, never the System Admin or real members: a real account on the roll would make it
    no rehearsal, so it would be mailed and could not be deleted once anyone voted. The System Admin votes by acting as
    a test voter (the card offers "Vote as Test Voter 1", and "Open as the Test Election Admin" for the editor).
  - **No email:** a rehearsal roll's notices go to the outbox, addressed to nobody, whatever `MAIL_TRANSPORT` says
    (§6.8), so neither the voting-open notice nor the reminder reaches anyone, and the deployment's mail transport is
    never called.
  - **In the ledger** nothing about it is left out: the ledger is one append-only chain (§8.2). Its entries are a
    rehearsal's: the requests by the Test Election Admin and the decisions by the Test Auditor (Auditors only, with
    the demo reason), and in public `roll.approved` with `testVotersOnly`, which the verify CLI reports as a rehearsal,
    then `election.scheduled` and the rest. Its title, starting "[Demo]", and its description belong to the frozen
    definition, so they mark it as a demo on every page that shows the election and in its `election.deleted` entry.
  - **Afterwards** it is voted in, closed, sealed, counted and certified (by the personas) like any election, and
    deleted like any rehearsal once certified or cancelled (§6.1), since it seats nobody.
- **Clearing a rehearsal away:** once certified or cancelled, a rehearsal can be deleted permanently, ballots and
  results included, unless it seated someone in an office (§6.1, "Deleting a rehearsal"). Its ledger entries stay.
- **Deleting test voters** *(added 2026-11-03, the owner's choice of "any test voter, records kept")*: a System Admin
  deletes test voters from Admin → Testing, one ("Delete" on its row) or every one at once ("Delete all test voters"),
  with `POST /v1/testing/personas/delete` `{ voters: [accountId, …] }` (1 to 50, testing mode only, 404 otherwise).
  - **Who and when:** one System Admin (never a Site Admin: 403), at once, with no second admin and no written reason, signed in with MFA within
    the last 15 minutes as for any deletion (`checkCanDeleteTestVoters` in `ustp-domain`). Only voter personas: every
    ID must be one (404 naming those that are not, before anything is deleted), and the admin personas stay. A voter
    deleted meanwhile, by another System Admin, is skipped.
  - **Whatever elections hold it:** unlike any other account (§4), a test voter is deleted even while a roll holds it
    or after it voted, in a rehearsal or in an ordinary election (an ordinary roll takes every Active member, test
    voters included, §6.3). Nothing in an election changes: the roll snapshot keeps its `accountIds`, count, Merkle root
    and signature, participation records keep their IDs, and ballots, results and certifications stay as they are, so
    every election still verifies. A deleted voter on a roll shows as "(no member record)" where the roll is listed by
    name, gets no notices (it has no address, §6.8), and can no longer vote, since nobody can act as it.
  - **What goes**, each voter in its own transaction, through the same steps as deleting an account (§4,
    `AccountsService.erase`): the `account.deleted` ledger entry (Auditors only) with `{ email: null, uid: null,
    reason: "test voter deleted under Admin → Testing" }`, the System Admin as actor and the voter as subject, and
    `role.revoked` first for any role it was given; its account, role assignments, the requests about it, its
    membership (member record, status history) and its `testing_personas` record; then its page visits and course
    records. It has no logins, so Identity Platform is not called. What others wrote that names it, and its posts,
    keep the bare `accountId`, and the ledger keeps every entry about it, its `member.status_changed` admission
    included.
  - **Numbers:** a voter added later takes the number after the highest remaining one, so deleting the highest
    numbers, or all of them, gives their numbers to new accounts ("Test Voter 1" again). The ledger and rolls name
    accounts by ID, never by label, so the two are never confused. A tab still acting as a deleted voter is refused
    ("not a test persona") and goes back to its System Admin on its next load.
- **Effect on the record:** what a persona does is real data in that deployment's ledger, rolls and results. That is
  acceptable only because testing mode is confined to test deployments.

### 10.5 Who sees which link, and the voting home

System and Site Admins choose which main-menu links and admin console sections each membership state and staff role is shown,
and the page each starts on (Admin → Navigation). The settings decide what the web app **shows, never what anyone may
do**: the API's role checks (§10.1, §12) are unchanged, and a page reached by its address refuses or explains itself
as before. They also choose the quote on the voting home, or switch it off (Admin → Home page quote; below). The home
page itself, `/`, is the party's link hub (§10.6).

- **Columns (audiences):** signed out; signed in with no membership; each member status (applicant, Active, lapsed,
  suspended, resigned, rejected; §5.1); then each staff role. **Rows:** Register, Ballot, Offices (the public
  list of office holders, §6.4), Candidates (members running for public office, §5.8), Teams (§5.7), Forum (§5.9), Bills (§5.14), News (§10.9) and Admin; Sign in (the header's button for visitors); the admin sections (Applications,
  Members, Photos, Registration form (which holds the bylaws since 2026-11-13), Getting started, Elections, Offices, Candidacies, Teams, Forum, Approvals, People, Sign-in methods, Claude, Election
  emails, Audit ledger, Testing, Navigation, Communications, Link hub, Home page quote, Bills); and "Starts on". The vocabulary, defaults
  and rules are `MENU_LINKS`, `ADMIN_SECTIONS`, `AUDIENCES` and the functions beside them in `ustp-domain`
  (`governance/navigation.ts`), shared by the API and the web app.
- **Union, less what a role hides.** A person is shown everything their membership state is shown plus everything each
  role they hold is shown: roles add to membership. *(Added 2026-11-13, the user's choice)* A role can also hide a menu
  link from everyone holding it, whatever their membership state or another role they hold shows them, so a System
  Admin who is not a member need not see Register. A role's menu cell has three states: Shown (adds the link), not
  added (adds nothing: their membership decides; the default) and Hidden; Hidden wins over a Shown from any other
  column. Every role can hide every menu link but Admin (which follows its sections) and Sign in (visitors only), and
  a hidden link is never also shown to the role. They are kept as `hiddenFrom`, per role and link, beside `menu`.
  Signed out, only the signed-out column applies. A test persona (§10.4) is shown what the persona would be.
  *(Added 2026-11-15)* **A Site Admin** is also shown every link and section shown to any other role but System
  Admin, since they can use them (§10.1; `shownTo` works the roles out with `effectiveRoles`): no saved setting needs
  changing for the other roles' tabs to appear. Only a role granted to them hides a link from them, and they start on
  the Site Admins' start page. To keep a section from Site Admins it has to be hidden from the role it belongs to;
  the Site Admin column still decides the sections that are Site Admins' own (People, Navigation, Testing and so on),
  and its other cells stay locked.
- **Locked cells.** Admin sections exist only for roles: a membership state alone has none. A section is locked off
  for every role the API does not let use it (`SECTION_ROLES`, the `@Roles` of the routes it calls; a server unit
  test compares the two route by route). Offices and Approvals are open to every role, since every admin may read
  the offices and look at pending requests. A role's Admin link is not switched on its own: it shows while the role
  has any section. Sign in is for signed-out visitors only, so it is locked off for everyone signed in. **Lock-out
  guard:** People (where roles change) and Navigation stay on for System Admins, so nobody can hide from them the tools
  that put everything else back; and signed-out visitors keep at least one way to sign in (Sign in, Register's first
  step, or Ballot or Admin, which send them to sign in), since every admin arrives as a visitor. The API refuses
  settings that break either (409), and the matrix says why before Save.
- **The matrix shows what can be set.** Its columns are All, Membership or Staff roles. With only the membership
  columns, the Admin sections group is one line saying admin sections are given to staff roles, and a button that
  switches to the Staff roles columns (focus moves to the group's header). With all the columns, the membership
  columns of that group are one cell that says "Staff roles only" once, with the same button. Sign in, for everyone
  signed in, is one cell across their columns ("Not applicable: already signed in"). The legend lists the fixed dash
  and tick only while role columns, the only ones that have them, are shown. A staff role's menu cell is the same
  circle over a native list of its three states ("Shown: added to their membership", "Not added: their membership
  decides", "Hidden, whatever their membership"), named for the link and role ("Register for System Admin"), with
  Hidden drawn as the circle struck through in red; the legend says what the empty circle means in the columns shown
  (hidden for a membership state, not added for a role) and adds the struck circle while role columns are shown. The
  unsaved changes read "Hide Register from System Admin, whatever their membership" and "Let membership decide
  Register for System Admin", and the ledger's `navigation.changed` carries `hidden` on a role's link cell that is
  hidden before or after the change.
- **Defaults** (version 0, before anyone saves) are the menu as it was, with Offices added: all five links for every
  membership state and Sign in for visitors, each role its own sections (System Admins without the Offices section,
  which they may read but not change), roles adding Ballot and Offices (and Admin, from their sections) so a
  staff member with no membership keeps them. A link or section added later takes its default in settings saved
  before it existed, and every other saved cell stays: settings saved before the Sign in row show it to visitors,
  those saved before the Offices row show Offices to everyone, those saved before Candidates show it to everyone
  (every role included) and the Candidacies section to Membership Admins, those saved before Teams show the Teams
  link to Active members only (the API refuses teams to anyone else) and the Teams section to Membership Admins,
  those saved before the Forum show its link to Active members only and its section to Membership and Election
  Admins, and those saved before News show it to everyone and the Communications section to Communications Admins
  (§10.9). Bills (§5.14) is shown by default to Active members and System Admins, its section to System Admins, and
  the link only to people who have the tool, whatever the settings say: being on a team the Bills setting names is not
  a column of the matrix, so the web app asks `GET /v1/bills/access` and hides the link from anyone else.
  Legislation, the public bills and scorecard (§5.14), is shown to everyone by default, visitors too, and settings
  saved before it was a row show it. No role hides any link by default, nor in settings saved before roles could
  (no `hiddenFrom`). A page opened before then saves without `hiddenFrom`; the API keeps the links each role hides as
  saved, except any that page now shows to the role.
- **Start page.** Each signed-in audience starts on the voting home (`/vote`, the start page `home`, named "Voting home"
  since the hub took `/`), their account, a menu page it is shown (Offices included),
  or (a role) one of its sections; by default Register with no membership, as signing in did before, and home otherwise. A person with
  roles starts where the first role they hold says, in the order Membership Admin, Election Admin, Auditor, System
  Admin (staff come for their tools, and System Admin's are the occasional ones); without one, where their membership
  state says; and on the voting home if that page is not shown to them (a link a role they hold hides included). It applies after signing in without a page to
  return to, and when a browser tab first opens the app at the voting home (not on reloads; the installed app opens
  there, its manifest's `start_url`). The hub at `/` never sends anyone elsewhere.
- **Voting home.** `/vote` (the home page until the hub took `/`, §10.6; the hub's "USTP Vote" card and signing out
  lead there, while the app header's title leads back to the home page, the hub) is laid out like a sign-in landing page: a picture across the whole page, the party's quote about
  voting set large on the left with who said it and the source, and a white rounded card on the right. On phones
  (under 1024px) the card stacks under the quote. Signed out, the left side starts with the party's name (the page's
  `h1`, with the app icon), and the card is the sign-in page's own form (`SignInForm`, shared by both pages, so there is
  one sign-in flow) under "Sign in to USTP Vote" and the line saying what the site is for; beneath the form, a line for
  Register ("New to USTP? Register as a member") and Offices ("Who leads the party? See who holds each
  office"), each when the signed-out column shows it. If a System
  Admin hides Sign in from visitors, the card offers the other ways in they are shown instead, Ballot and Admin
  included (both send a visitor to sign in). Signing in there stays on the page, or goes to the start page, and focus
  moves to the new heading. Signed in, the card is a card for each menu page and section the person is shown, plus
  their account, with what is waiting where a count is cheap: ballots to cast and opening soon, applications and
  photos waiting for review, elections by state, and two-person requests the person could decide (their role approves
  it, and it is neither theirs nor about them). The Register card is worded for where they are in joining (apply, your
  application, your membership, apply again). With the quote switched off, visitors see the line saying what the site
  is for in its place, and people signed in see only their cards, centred.
- **Home page quote.** System Admins change the quote, who said it and its source, or switch it off (Admin → Home page
  quote), with a preview on the picture as visitors will see it. The default is Franklin D. Roosevelt's, word for word
  from the published text of his Address at Marietta, Ohio, on July 8, 1938 (The American Presidency Project,
  <https://www.presidency.ucsb.edu/documents/address-marietta-ohio>): "The ultimate rulers of our democracy are not a
  President and Senators and Congressmen and Government officials but the voters of this country." (Marietta, Ohio,
  not Georgia.) Many popular voting quotes are misattributed, such as "the ballot is stronger than the bullet", often
  credited to Lincoln, so the form asks for the source and says to check the words against it. Rules (`governance/home-quote.ts` in
  `ustp-domain`): each part is put on one line, quotation marks around the whole quote and a dash before the name are
  dropped (the page sets its own), the quote is at most 300 characters, the name 80 and the source 160; a quote that is
  shown needs its words and who said them (400 otherwise), the source is optional, and a hidden quote keeps its words
  for when it is shown again. The page sets the quote smaller the longer it is, sized to its column.
- **Voting home picture.** A sunrise over a horizon in the party's oranges, morning in the light theme and dusk in the
  dark one, drawn for this project as an inline SVG (`apps/web/src/components/HomeBackdrop.vue`), so the party may use
  it freely and there is no licence to track. System Admins may put a photo of their own in its place, behind the voting
  home and every other page but the hub (§10.6, "Page background"); the party then answers for its licence. With the
  quote's own code it is a 5 KB chunk (2 KB compressed) of script and CSS, and no image, in the service worker's app
  shell. Text over it sits on a translucent panel (white at 80% light, near-black at 72% dark), which keeps 4.5:1 or
  more over every colour of the picture at any width (docs/ACCESSIBILITY.md).
- **Every other page looks like the voting home.** Every page but the hub and the voting home has the same picture
  behind it, fixed so a long page scrolls over it, and the page itself on one card lifted off the picture as the voting
  home's cards are (white, or the dark theme's card colour; `apps/web/src/components/PageShell.vue`), set for reading:
  16 px text, a larger and bolder title and card headings. The card is as wide as the page's column (wider for the
  admin console); printing drops the picture and the card.
- **The ballot list and the ballot, by touch.** `/ballot` is a card per election, set like the voting home's cards
  (heading, text, a status line, buttons; `apps/web/src/elections/ballot-list.ts`): the voting window in short dates
  ("Voting Oct 25, 3:30 PM – Nov 15, 2:18 PM", the year only when it is not this one, the day once for a window
  within a day, a time never split from its AM or PM), whether the ballot is secret, where the voter stands in words
  beside an icon (voted, and when; open and not voted yet; not open yet; closed; closed and certified) and what they
  can do next: Vote now (filled: the one thing to do), View your ballot or Read the ballot, and See results first once
  voting has closed. Finished votes, those whose voting has closed whether or not the voter took part, stay off the
  list until the voter switches on **Show finished votes (n)**, there whenever they have any; shown, they follow the
  others, the latest closed first, and the choice is kept in that browser. All in the browser: `GET /v1/elections`
  still returns them. An election the voter has voted in stays on the list until voting closes, for its ballot and
  receipt. The ballot (`/ballot/{id}`) uses the same short dates. On the list, the ballot and its Cast dialog
  (`.ustp-touch` in `layout.css`), buttons, choices, toggles and "Read the full text" are 48 px tall at least with
  16 px text, round icon buttons 48 px across, and the dialog's text is set like the page's. On a phone (under
  600 px) a row of buttons stacks, each as wide as its card, the dialog's two share its width, Yes, No and Abstain
  stack, each choice is as wide as the card so the whole line is its target, and a ranked row puts its buttons under
  the name. Desktop buttons are as wide as their text.
  **Verify a receipt** (2026-11-15, in place of a Verify page and menu link) is a card at the foot of Your ballots,
  folded to one line until opened: its heading holds the button that opens it, with a line saying what it is for and
  how many receipts this browser keeps, or where the last check stands. Opened, it checks a receipt kept in this
  browser, a downloaded one or a pasted one, as §7.5 describes, in the browser and from public data only.
  `/ballot?verify` opens it and brings it into view, `?verify=<election>` picking that election's kept receipt: the
  ballot's Verify button and the voting-open email link there, and the old `/verify` address (`?election=` too)
  redirects there, so links in emails already sent still work. Like the rest of Your ballots it needs a sign-in, so
  checking a receipt does too; without one, the `ustp-verify` command-line tool checks it from the public record
  (§16). Saved navigation settings that still name the Verify link or start on it are read without it, the start
  page falling back to its default.
- **Storage and API.** `navigation/current` holds the whole matrix with a `version` counter. `GET /v1/navigation`
  (public, cached by each api instance for a minute like the sign-in switches) serves it without who changed it;
  `GET|PUT /v1/admin/navigation` (System Admin) reads it and saves the whole matrix. A save names the version it was
  edited from and is refused (409) if someone saved since, so one admin cannot silently undo another's change; cells
  are resolved (locks applied, a role's Admin link from its sections, start pages still shown) and refused if a locked
  cell was switched or a start page is one its audience is not shown. Every save that changes something is ledgered
  as `navigation.changed` with the System Admin as actor and each changed cell in the payload (audience, link or
  section, shown or the new start page); like the sign-in switches it is an internal setting, visible to Auditors only.
  Saving nothing new writes nothing. The quote works the same way, apart: `home_quote/current` (shown, text,
  attribution, source, `version`), `GET /v1/home-quote` (public, cached for a minute, without who changed it), and
  `GET|PUT /v1/admin/home-quote` (System Admin), the whole quote from the version it was edited from (409 if someone
  saved since), tidied before it is checked and stored, each changed part ledgered with its new value as
  `home_quote.changed` (Auditors only).
- **Web app.** The menu, the console's side menu (§10.1) and the voting home follow the settings; they load with the page (the
  defaults stand in until then, and if they cannot be loaded). A System Admin's save applies at once in their own tab;
  everyone else gets it the next time they open the app. The matrix is a table: column groups for membership and staff
  roles, row groups for the menu, the sections and the start page, a checkbox per switchable cell named for what it
  does, as its change is listed ("Show Ballot to Applicant", "Show Admin › Offices to Auditor", so the Offices link
  and the Offices section differ), locked cells as text saying why, and the unsaved changes listed in words before
  saving. The quote loads the first time a tab opens the voting home, alongside the sign-in check, and the router waits
  for it so the card does not jump down when it arrives; until then, and if it cannot be loaded, there is no quote, so
  one the party switched off never flashes up. Saving it applies at once in the admin's tab.
- **One row of links.** The menu bar never wraps, whatever links the settings give and however large the text: the
  links that do not fit, in menu order, go behind a More button at the end of the row, a disclosure button
  (`aria-expanded`) whose list of the same links opens under it, inside the bar's width. The fit is measured from the
  links as rendered (`linksInRow` in the web app), so it follows the font, enlarged text and the window's width. With
  the default links, a 320 px phone keeps the first few in the row and puts the rest behind More. More is underlined while the current page is behind it. The list
  closes on Escape (focus returns to More), when focus or a click leaves it, and on going to another page.

### 10.6 The home page: the party's link hub *(added)*

`/` is a link-tree page for the US Transhumanist Party, the same for everyone, signed in or not: a page of its own,
without the app's header and menu, from which the voting app (`/vote`, §10.5) is one link. System Admins and
Communications Admins (§10.9) manage it under Admin → Link hub.

- **Page.** One centred column of 560px at most: share and theme buttons at the top right; the profile (the cover
  banner if there is one, the column's width at 3:1, with the tile over its lower edge, by half the tile on the full
  column and less on a phone; the logo or the name's initials on a tile, the name as the page's `h1`, the tagline and a
  short bio); a row of round monochrome icons; the Discord card ("Join the conversation", "Live on Discord" and how many
  are online when the live widget is on, a full-width "Join our Discord" button); then each section, a small mono label
  over its link cards, each card an icon, a title, an optional subtitle and an arrow (↗ for another site, → for a page
  of this app). A starred card is drawn in the accent. Cards are at least 72px tall and icons 48px across. Share opens
  the device's share sheet where there is one and otherwise copies the address of `/` (or, where the browser refuses the
  clipboard, shows it). The page waits for the hub before it shows, as the voting home waits for its quote, so nothing
  moves; if the hub cannot be loaded, the default's profile and its pages in this app stand in, never the default's
  outside addresses, which System Admins may have taken down since. A link may instead play a video on the hub
  (§10.10).
- **Content** (`governance/hub.ts` in `ustp-domain`): a profile (name, tagline, bio, logo, cover banner, accent, default
  theme, page background), the Discord card (invite, server ID, live widget on or off), and sections in order, each with
  a title, shown or hidden, and its links in order. A link has a title, a subtitle, an address (a page of this app like
  `/vote`, an `https://` address or `mailto:`; never `http:`, `javascript:` or `//`), an icon (one of twelve networks:
  Discord, X, Reddit, Facebook, Telegram, Instagram, YouTube, TikTok, LinkedIn, Threads, Bluesky, Mastodon; or a symbol:
  voting, membership, course, events, donations, discussion board, chat, news, website, email, video, link), and three
  switches: shown, in the icon row, starred. **The icon row** is every shown link marked for it, whatever its section's
  switch (so a section can be hidden and its icons kept), networks first in the order above, then other icons in page
  order. The Discord card shows while it has an invite. A shown section needs its title; a shown link its title and
  address; a hidden link may be left unfinished, as a draft. Limits: name 80, tagline 160, bio 280, section title 40,
  link title 60, subtitle 80, address 500 characters; 12 sections of 40 links. Each text is put on one line. A link
  keeps its ID when it is edited or moved, so it keeps its clicks.
- **Defaults** (version 0): the name, the tagline in the party site's header ("Putting science, health & technology at
  the forefront of American politics") and a bio; no logo (the initials) and no cover banner; the party's orange, the
  dark theme and the sunrise behind the pages. Apps: USTP Vote (`/vote`, starred), Become a member (`/register`),
  Courses (`/courses`; `/course/transhumanism` before 2026-10-31, which still works) and the party's site, then Events, Donate, Discussion board and Chat as
  hidden drafts. Community: Discord server, Subreddit and Telegram channel, drafts in the icon row. Follow us: X,
  Facebook and the LinkedIn group, shown and in the icon row, then Instagram, YouTube, TikTok, Threads, Bluesky and
  Mastodon as drafts in the icon row. **Only addresses checked on the party's own site are filled in**
  (transhumanist-party.org's header and footer, 2026-10-27: the site, `twitter.com/USTranshumanist`,
  `facebook.com/USTranshumanistParty` and `linkedin.com/groups/13502241`; its only YouTube link is the chairman's own
  channel, so it is left out). Every other address, the Discord invite and the server ID are for System Admins to fill
  in, never guessed.
- **Look ("USTP signal").** Black and charcoal grounds (black at the top of the page, #212121 cards, #424242 hairline
  borders), the burnt orange #bd4e00 the only strong colour, its bright tone #ff6900 for hover glow and for orange
  text in the dark theme; light is white cards on a warm off-white (#f6f2ec). Lato for text, Bricolage Grotesque for
  the name and titles, JetBrains Mono for small labels and numbers. 14px card corners, a soft glow and a 2px lift on
  hover over 200ms (no movement with reduced motion), brand icons in the text colour. The **accent** is System Admins'
  choice (empty is the party orange): it fills buttons under white text, so a save refuses one under 4.5:1 with white;
  the bright tone is the same hue and saturation at 50% lightness or more, raised until it reads at 4.5:1 on the dark
  card (`brightAccent`; #bd4e00 gives #ff6900). **Fonts** are self-hosted from the `@fontsource` packages (SIL Open
  Font License): Latin only and WOFF2 only, five files of about 130 KB, in the hub's and the admin tab's chunks and
  cached by the service worker with the app shell, so no request leaves the site and they work offline. Google Fonts
  was not used: every visit would send the visitor's address to Google and need a wider CSP. **Brand icons** are Font
  Awesome Free's (icons CC BY 4.0, Fonticons, Inc.), the twelve SVG paths taken from `@quasar/extras`, so no icon font
  is added. The rest of the app keeps its look.
- **Theme.** The default System Admins choose (dark, light or the device's setting; dark to start with, the look the
  hub is drawn for) applies until a visitor picks one with the hub's theme button or the app header's, a pick kept in
  that browser (`localStorage`). Quasar's dark mode is page-wide, so the theme is the whole app's, and the root's
  `color-scheme` follows it, so the browser's canvas and controls match. For that the hub loads with the first page of
  a tab, alongside the sign-in check and the navigation settings.
- **Discord, without Discord in the browser.** With the live widget on and the server ID set, the API reads Discord's
  public widget (`https://discord.com/api/guilds/{id}/widget.json`, which needs Server Settings › Widget › Enable
  Server Widget) with a 3-second timeout, keeps only the online count, and caches it, failures too, for five minutes;
  `GET /v1/hub/discord` serves it. There is no iframe and no request from a visitor's browser to Discord, so the CSP
  is unchanged. The invite is a plain link.
- **Logo, cover banner and page background** (`governance/hub-images.ts` in `ustp-domain`). Each is uploaded by a System
  Admin as a PNG, JPEG or WebP of at most 5 MB, decoded and re-encoded upright as WebP (metadata dropped, as for profile
  photos, §5.3), stored under the SHA-256 of the stored bytes and served at `GET /v1/hub/{kind}/{sha256}`, cached for a
  year as it never changes. The **logo**: at least 64px each way, kept as a 256px square on a transparent ground, in
  `hub_logos/{sha256}`. The **cover banner** (optional): 3:1, within 5%, and at least 1120×374, 1500×500 recommended;
  cropped from the middle to exactly 3:1 and kept at 1120×374, twice the column, in `hub_covers/{sha256}`. It is
  decorative (`alt=""`), so anything it says belongs in the name, tagline or bio as well, as the settings say. The
  **page background**: the sunrise drawn for the project (§10.5, the default) or a photo, at least 1920×1080, 2560×1440
  recommended, shrunk to fit 2560×2560 (never enlarged) and kept in `hub_backgrounds/{sha256}`. The photo covers the
  window from its centre behind the voting home and every page but the hub (not the hub, which keeps its own ground),
  fixed as the sunrise is, under a scrim in the theme's ground: white at 55% in the light theme and #0c0a0e at 60% in
  the dark one, so the theme's text (#1a1a1a, white) keeps 5.2:1 over any pixel of any photo (`BACKDROP_SCRIMS`, checked
  by the domain tests over pure black and white). Text on the voting home's panels and the pages' cards keeps its own
  contrast on top. A stored image is at most 900 KB, as a Firestore document holds 1 MiB: the quality steps down until
  it fits (a background from 80 to 50), and an image that still does not fit is refused. The settings check the type,
  the 5 MB and the size in the browser before uploading, and the API checks them again. Uploading changes nothing
  visible: an image shows once the hub is saved with its ID, which must be an upload of that kind (400 if there is no
  such upload). None is an outside address, so visitors never load an image from another site.
- **Clicks: counts only.** Every link (card or icon) and the Discord button sends `POST /v1/hub/clicks/{target}` as
  it is followed, same-origin, with no body and no sign-in, `keepalive` so it finishes as the page leaves; the link
  keeps its real address. `hub_clicks/{target}` (`link-{id}` or `discord`) holds a total and a count per UTC day and
  nothing about who clicked: no account, address, cookie or device. Only what the hub shows is counted (404
  otherwise), so nobody can create counters; anyone can still click a link many times, so the counts are a guide, not
  a record, and they are not ledgered. A link's counts outlive its removal.
- **Admin → Link hub** (System Admin; a section like any other in the navigation matrix), three tabs. **Links**: a
  card per section (title, show switch, move up and down, rename, delete, "+ Link") with a dense row per link (icon,
  title, star, "icon row" badge, address or what a draft still needs, clicks in the last 30 days / in all, show
  switch, move, edit, delete), and "Add link" and "Add section"; each change is saved at once, and focus stays on the
  control used. An editor dialog holds a link's fields and its section. **Profile & Discord**: Profile (name, tagline,
  bio, logo, cover banner), Look (accent with its contrast with white, default theme, page background) and Discord
  (invite, server ID, live widget), listed in words before "Save settings". Each image has a preview (the background's
  under the scrim of the current theme), the sizes to upload written beside it, an upload button and one to go without
  it ("Use the initials", "Remove the banner", "Use the sunrise"). **Analytics**: clicks in the last 30 days and in all,
  since when, and a table of every link busiest first, removed ones included.
- **Storage and API.** `hub/current` holds the whole hub with a `version` counter. `GET /v1/hub` (public, cached by
  each api instance for a minute) serves what the page shows: no hidden sections, hidden or unfinished links, or who
  changed it. `GET|PUT /v1/admin/hub` (System Admins and Communications Admins, §10.9) reads and saves the whole hub
  from the version it was edited from (409 if someone saved since; 400 when something shown is unfinished, or an
  address, the invite, the server ID, the accent, or the logo, cover banner or page background cannot be used). It is
  tidied before it is checked and stored, and every change is ledgered as `hub.changed` with the admin who saved it as
  actor: each profile and Discord field with its new value; each section and link added, removed, renamed or edited
  (by field), moved, shown, hidden, starred or put in or out of the icon row; each new order. Like the navigation
  settings it is an internal setting, visible to Auditors only, and saving nothing new writes nothing.
  `PUT /v1/admin/hub/logo`, `/cover` and `/background` take the image as the body and give its ID;
  `GET /v1/admin/hub/clicks` gives each target's total, last 30 days and first day.

### 10.7 Sign-in log and site analytics *(added)*

For auditing and security: who signed in, when, how and from where, how often each page is opened and by which
members, and how many people visit the public pages.

- **Sign-in log.** The first request the api sees with a new `auth_time` on an ID token records a sign-in in
  `sign_ins/{uid}_{authTime}`: the login (uid), its USTP account (null for a login with no account yet, the first step
  of Register), email, sign-in method, whether a second factor was used, when they signed in, when the api saw it, the
  client's address, the whole X-Forwarded-For chain and the user agent. Re-authenticating before an approval is a new
  `auth_time`, so it is a new record; refreshing a token is not. The AuthGuard records it after checking the token,
  for the real person even while they act as a test persona (§10.4), and each api instance remembers the sign-ins it
  recorded so later requests skip Firestore; a record that cannot be written is logged and the request goes on. It
  never touches a request body, so casting is unchanged (§7.1): a sign-in record says no more than `participation`
  already does (that someone used the site, and when).
- **The client's address.** Each proxy appends the address it received the request from to X-Forwarded-For, so the
  last `TRUSTED_PROXY_HOPS` entries (1 unless set) are the proxies', the entry before them is the client's, and
  anything further left came from the client and may be forged. With fewer entries the first is taken. How many hops
  Firebase Hosting and Cloud Run's front end add is not documented, so the whole chain is kept beside the address and
  the setting is checked on each deployment: sign in, and compare the address shown with your own. If it is a Google
  proxy's, change `TRUSTED_PROXY_HOPS`. Nothing else relies on the address (§14 "Abuse").
- **Failed attempts** never reach the api: the browser signs in with Identity Platform directly. Identity Platform's
  request logging (Terraform, `identity.tf`) writes every sign-up, sign-in, failed attempt and password reset with the
  caller's real address to Cloud Logging, and a sink copies them into the `sign-in-traffic` log bucket, kept as long as
  the app's log (`logging.tf`). They are read in Logs Explorer by those with access to the project; the Security tab
  links there.
- **Who reads it.** System Admins and Auditors, under Admin › Security (`GET /v1/admin/security/sign-ins?days=`, the
  last 1, 7, 30, 90 or 180 days, newest first, at most 2,000): a table of sign-ins with search, counts of sign-ins,
  logins, addresses and two-step sign-ins, a flag on a login's sign-in from an address it had not used earlier in the
  period, and a CSV export built in the browser with the forwarded chain and user agent. A sign-in recorded before its
  login had an account is read back with the account the login has by then. Reading the log is not ledgered.
- **Personal data.** Sign-in records name people and their addresses, so they never enter the ledger (public or
  Auditors-only), the rules deny clients (§14), and a Firestore TTL policy on `expireAt` deletes each one
  `SIGN_IN_RETENTION_DAYS` (180) after it was seen.
- **Page visits** (first-party; the user's choices of 2026-10-31: members by name, every page but the ballot and the
  receipt check, System Admins and Auditors, kept in Firestore for 180 days). The web app tells the api each page it
  opens, once per change of path (a change of query alone, an admin tab, is not a new visit): signed in,
  `POST /v1/page-visits`; signed out, `POST /v1/public/page-visits`, which like the hub's click counts needs no sign-in
  or App Check token, so public pages never wait for reCAPTCHA. It sends the path alone, never a query string or
  fragment, where sign-in links carry their codes. Every page of the app is tracked (`TRACKED_PAGES` in
  `governance/page-visits.ts` in `ustp-domain`, which a web test keeps equal to the router's routes) except `/ballot`,
  the ballots under it and `/verify`: the web app never sends them and the api refuses them (404), as it refuses a path
  the app has no page for, so no visit sits beside a cast, where its time could hint at who voted when. Unlike Google
  Analytics, the sign-in, account and admin pages are tracked, so an admin opening a member's record shows.
  *(Added 2026-11-08:)* a conversation between members (§10.13) is tracked as a page but recorded as `/messages`
  (`recordAs`), since its address names the two accounts in it.
  - **Counted** in `page_hits/{page}`: a total, hits per UTC day, and hits per UTC day by people signed in to an account;
    nothing about who, so kept for good, as the hub's clicks are.
  - **Recorded** in `page_visits/{visitId}`, for a visit by someone signed in to an account only: the account, the
    page, the path (for a page like a candidate's, which one) and when, deleted by a Firestore TTL policy on `expireAt`
    `PAGE_VISIT_RETENTION_DAYS` (180) after the visit. A System Admin acting as a test persona (§10.4) is recorded as
    themself. A login with no account yet (the first step of Register) and anyone signed out are only counted: no
    address, cookie or device ID of theirs is kept.
  - **Limits.** Each api instance lets one account, or one client address when signed out, make 60 visits a minute,
    counted in memory and never stored; more are refused (429) and not counted. Anyone can still reload a page or come
    from many addresses, so hits are a guide, not a record, and none of it is ledgered.
  - **Who reads it.** System Admins and Auditors, under Admin › Security (`GET /v1/admin/page-visits?days=`, the 1, 7,
    30, 90 or 180 UTC days ending today): hits, signed in, signed out and people for the period; a chart of hits per
    day, signed in and signed out, for every page or the page picked; the pages busiest first; who opened the page
    picked (by the name they go by as a member, or staff by their account's name, else by email; their visits, last
    visit and, for pages like a candidate's, which ones); the same by person; and a CSV of each page and person built
    in the browser. A report reads at most `PAGE_VISIT_LOG_MAX` (20,000) named visits, the newest, and says when it
    left older ones out; the hits are always complete. Reading it is not ledgered.
  - **Personal data**, as the sign-in log: never in the ledger, and the rules deny clients (§14). Members are not told
    of it on any page yet (Q23).
- **Where visitors came from** *(added 2026-11-12, the party's decisions: the referring site's host only, counts kept
  for good)*. The first page a browser tab opens is an *arrival*, and the web app sends with that page's visit, as fields
  of their own (`from` in `POST /v1/page-visits` and `POST /v1/public/page-visits`), never the address's query:
  - the referring site (`document.referrer`) as its **host alone** (`facebook.com`): the rest of a referring address can
    hold search words or private links, so it is never sent (browsers mostly send no more than the origin across sites
    anyway). This site's own host is never a referrer;
  - the landing address's `utm_source`, `utm_medium` and `utm_campaign` tags, in lower case, letters, digits and
    `-_.~+:@!/` only (anything else becomes `_`), at most 64 characters each;
  - whether it came by a member's referral link (§5.18), never whose.

  The web app then takes the tags and the referral code (and `utm_term`, `utm_content`, `utm_id`) off the address, and
  counts one arrival a tab (a reload keeps the tab's answer in `sessionStorage`). The api counts it, with the page
  arrived at, in `visit_sources/{day}_{hash}`, one record per UTC day, page and combination, **naming nobody, even
  someone signed in**, so like the pages' hits it is kept for good. A tag the api cannot use is dropped, never the
  visit. The page-visits report has a **Where from** view: the period's arrivals, how many came from another site, with
  campaign tags, by a referral link, or with none of these (direct or unknown), and tables of the referring sites, the
  combinations of tags and the pages arrived at, the most first (100 rows each; a report reads at most 20,000 records
  and says when it stopped short). Not ledgered.
- **Google Analytics.** Off until a System Admin enters a Google Analytics 4 measurement ID under Admin › Security
  (`site_analytics/current`, versioned, saved from the version it was edited from, 409 if someone saved since,
  ledgered as `analytics.changed`, Auditors only; `GET /v1/site-analytics` is public). The web app then loads
  `gtag.js` on the first public page it may see and sends a page view per page: the path alone (no query string or
  fragment), never who someone is, with Google signals and ad personalization off. It never loads on `/ballot`,
  `/verify`, `/signin`, `/email-action` (§4), `/account`, `/admin`, `/notifications` or `/messages` (§10.13) and the pages under them, and not at all for browsers that send Global
  Privacy Control. Google Analytics 4 does not keep IP addresses; the sign-in log does. The hub's own click counts
  (§10.6) stay as they are, without cookies; Google Analytics, where switched on, sets its cookies on the public
  pages.

### 10.8 Courses: the map, quizzes, portraits, videos, students and messages *(added)*

Courses are open to everyone: `/courses` is a catalogue of every course with the course map (but those Course
Administrators hide), and each course has its page
at `/course/{courseId}`, where signed-in learners take its quizzes and earn its certificate, and anyone may take the
quizzes of a course open without sign-in (below). Courses are kept apart
from membership, elections and the ledger. Course Administrators (`course_admin`, a role that sees only Admin › Course
by default, §10.5) pick a course in that tab and edit a draft of its lessons and futurist profiles, and **Publish new
version** freezes the draft as an immutable `course_versions` snapshot; a learner part-way through keeps the version
they started. This section records the rules for the parts they edit most. *(Many courses, the map, prerequisites,
students and messages were added 2026-10-31; before, there was the one course at `/course/transhumanism`.)*

- **Many courses, on a map.** A Course Administrator adds a course with a title and summary; its ID, which is also its
  address and never changes, is made from the title (`courseIdFromTitle`: its words in lower case joined by hyphens,
  then `-2`, `-3`… if taken). A course may sit on a square of the course map (8 rows by 6 columns) and name up to five
  courses that come before it, its *prerequisites*. Both apply as soon as they are saved, not with the next published
  version, and are refused (409, in words) when a prerequisite is no course or the course itself, when they would make
  a loop that nobody could finish, or when another course has the square. The map draws a card for each course on it and a line
  from each prerequisite to the course after it: down from the earlier card, across the gap above the later one and
  down into it, so courses after the same one share a bar, and sideways between courses on the same row. It scrolls
  sideways in its own box where the screen is narrower. The Courses page shows it on a tab beside the list of every
  course, which is also how a phone picks a course (below). A published course shows its published title and summary; a draft
  placed on the map shows only its title, as coming soon, and has no page yet. A published course off the map is still
  listed; a draft off the map is not shown, and a hidden course (below) is not shown at all. A course that was never
  published can be deleted with its draft lessons and profiles, unless another course comes after it; a published one
  cannot, since its certificates must stay checkable.
- **Hidden courses** *(added 2026-11-01; the user asked that courses "can be hidden or shown")*. A Course
  Administrator hides any course from the Courses page with the **Show on the Courses page** switch in its settings in
  the Course tab, and shows it again the same way. A course is shown until someone hides it, and those from before the
  switch are shown. It applies at once (`PUT /v1/admin/courses/{courseId}/visibility`) and changes nothing else. A
  hidden course is left out of the list and map the api sends (`GET /v1/public/courses`, `GET /v1/courses`), so out of
  the catalogue, the search, the featured courses, the panels and the map, for everyone, signed in or not. But it stays
  published, keeps its square, prerequisites and draft, and its page, quizzes, progress and certificates work as before
  for anyone with its address (a learner part-way through, a link on the hub). The map learners see starts at its
  first row and column in use, so a hidden course leaves no empty margin. Hiding is refused (409, in words) while a
  course shown on the page comes after it, and the map and the board refuse a shown course after a hidden one, so no
  learner is told to pass a course they cannot find there: a chain is hidden from its last course up. The Course tab
  still has every hidden course, marked: a grey, dashed card with a crossed-out eye on the board, "hidden from the
  Courses page" in the course picker, and a hidden badge on its settings. Its record keeps who last hid or showed it, and when.
- **The Courses page** *(restyled 2026-11-01 after a course catalogue the user pointed to; the user's choices:
  artwork made from each course rather than uploaded covers, featured courses picked automatically rather than by
  Course Administrators, and panels Start here, Continue learning and Coming soon)*. Courses have no cover, rating or
  count of learners, so the page is made from the map's own data (`course-catalog.ts`), top to bottom:
  - **Search.** A box beside the title finds every word typed in a course's title or summary, in any case and order;
    while it holds text, the matching courses replace everything below, with how many match.
  - **Artwork.** Each course has a gradient and an icon picked from its ID (`courseArt`), so it looks the same on every
    visit and wherever it shows; none is green, which says passed.
  - **Featured courses**, large cards that scroll sideways, two at a time on a wide screen and one with the next peeking
    in on a phone, dark and light in turn, with arrows and a dot for each place the row stops; they never move by
    themselves. Signed in: the courses the learner is part-way through (Continue), then those they can start (Start
    the course), then those they have passed (Review it), never a locked one; for a visitor, the published courses
    that come after no other first. At most five, then a card naming the drafts still to come, whose button opens the
    map.
  - **Find your next course**, three tinted panels of course rows: **Start here** (signed in, the courses not started
    and not locked; for a visitor, the published courses that come after no other), **Continue learning** (signed in,
    those in progress) and **Coming soon** (drafts on the map), each in map order, three rows until Show all; an empty
    panel is not shown.
  - **Every course**, on two tabs: **All courses**, every course as a row, and **Course map**, the map as above. The tab
    is kept in the address (`?view=map`).

  A row shows the course's artwork, title, a short line (its summary; for a draft, the courses it comes after) and
  where the learner stands: open to everyone (visitors, with the courses it comes after), not started, in progress
  with how many lessons are passed and a bar, passed, locked with the courses to pass first, or coming soon. A
  published course's row links to its page; a draft's links nowhere.
- **The board** *(added 2026-11-01; the user's choices: an "Arrange as org chart" button, and changes kept on the board
  until Save map)*. In the Course tab the map is a board of every square (the rows in use and one more, at least
  three; all six columns). A Course Administrator drags a course to another square, where a course already there swaps
  with it, or into "Not on the map" below the board, and drags a course from there onto an empty square. Dragging from
  the round handle under a course to another course draws a line: the second now comes after the first; tapping the
  handle and then picking a course does the same. Picking a line shows what it means ("The Coalition comes after
  Allies") with Remove line, also by the Delete key. The board refuses on the spot what the api would: a loop, a course
  before itself, a sixth course before one, or a course shown on the Courses page after a hidden one. **Arrange as org
  chart** lays out every course on the map
  (`orgChartPositions` in `ustp-domain`): each course a row below the courses before it (its longest chain of
  prerequisites), under the one on the row just above that it names first, centred over the courses after it, with
  courses on their own and separate charts side by side, and siblings in the order they had. A chart wider than the
  six columns is squeezed row by row, and one that needs more than six courses on a row or more than eight rows is
  refused in words. Nothing reaches learners until **Save map**, which sends the courses whose square or
  prerequisites changed together (`PUT /v1/admin/course-map`) so cards can swap squares; the api checks the whole map
  as it would be and saves all or nothing. Discard changes puts the saved map back; leaving the page with changes asks
  first, and a reload of the courses (another admin's save, a publish) keeps the board's own changes over the rest.
  The selected course's form below the board (Comes after, On the map, Row and Column) and the arrow keys on a
  focused card edit the board the same way, for those who do not drag. Learners keep the grid map as saved.
- **The party's map** (`course-map-seed.ts`), as drawn for the party: The Fundamental Questions of Transhumanism at the
  top; after it Allies of the Transhumanist Party, An Introduction into the Transhumanist Party and Introduction to the
  New York Transhumanist Party; The Coalition beside Allies and after it; The Figures of Transhumanism and Why the
  Transhumanist Party? after An Introduction; and Why the New York Transhumanist Party? after the New York
  introduction. They are added once, as drafts with a title only for Course Administrators to write, and
  `course_seeds/course-map-2026-10` records that they were, so a course deleted later is not added again. The first
  course, Transhumanism: Human Flourishing and Democratic Futures, keeps its address, versions, progress and
  certificates, and sits on its own in the top left corner with no lines.
- **The party's curriculum** (`content-seed.ts`, `course/content/`) *(added 2026-11-01 from the party's
  "Considerations" curriculum; the user approved the mapping and chose drafts, the map kept as drawn, and the
  USTP-Left's conduct rules left out)*. Its five series of five levels (101 to 501) become one lesson a level, the
  level's topics as headed paragraphs in the curriculum's own words (spelling and broken sentences mended), each with a
  quiz of five questions answered from the text. Basics of Transhumanism fills The Fundamental Questions of
  Transhumanism; Historical Figures fills The Figures of Transhumanism, as lessons, since a profile needs a sourced quote
  and portrait the curriculum does not give; its USPP section fills The Coalition. Two series fit no course, so two
  courses join the map: **Introduction to Left Transhumanism** (`introduction-to-left-transhumanism`, row 2, column 5,
  after The Fundamental Questions), with the USTP-Left as a sixth lesson, and **Historical Applied Projects**
  (`historical-applied-projects`, row 4, column 2, after The Figures). The curriculum has nothing for Allies, An
  Introduction into the Transhumanist Party, Why the Transhumanist Party? and the two New York courses, which are
  written from the party's own sources (below); until An Introduction and Allies are published, the quizzes of The
  Figures, Historical Applied Projects and The Coalition stay locked, though their lessons can be read once
  published. Everything is added as a draft, for a
  Course Administrator to read and publish, once (`course_seeds/course-content-2026-11`): a map course gets its lessons
  only while it was never published and has none, and its summary only while it is still the placeholder; a new course
  is added only where it is missing, on its square if free, after those of its prerequisites that exist. So a course
  written, published or deleted by a Course Administrator, or a lesson deleted later, is left as it is.
- **The party's own courses** (`partyCourses` in `content-seed.ts`) *(added 2026-11-01; the user asked to "generate
  the rest" and chose the party's public sources, as drafts)*. The five map courses the curriculum has nothing for are
  written from what the United States Transhumanist Party and the New York Transhumanist Party have published, read on
  2026-11-01 (their Constitutions, platform, values, answers to common questions, leadership, states and allies, and
  announcements of votes and endorsements), New York's Election Law, and, where marked, Wikipedia: **Allies of the
  Transhumanist Party** (the state parties, the Allied Organizations, the All Hands for a Free Future coalition with
  the U.S. Pirate Party; 3 lessons), **An Introduction into the Transhumanist Party** (its founding and chairmen, the
  two mergers, the Constitution and officers, members, votes and documents; 4), **Why the Transhumanist Party?** (the
  Core Ideals, the platform, joining and candidates, the presidential primaries; 4), **Introduction to the New York
  Transhumanist Party** (what it is, its re-formation in 2022, its constitution and officers; 3) and **Why the New
  York Transhumanist Party?** (its aims, and New York's rules for parties, independent bodies and petitions; 2). Each
  lesson has a five-question quiz answered from its text and ends with a Sources heading listing the pages it rests
  on, one a paragraph; nothing the sources did not say is stated as fact. They are a batch of their own, seeded once
  under `course_seeds/course-party-2026-11` by the same rules as the curriculum, so they are added where the
  curriculum's seed has already run. The sources show the facts as of 2026-11-01 (officers, endorsements, counts),
  which a Course Administrator should check before publishing and keep current.
- **Combined courses** (`course-combine-seed.ts`) *(added 2026-11-01; the user asked to combine five of the map's
  courses, and chose two courses rather than one, the lessons going into the existing courses, their titles kept, the
  New York lessons first, and the change made once at the next release)*. **Allies of the Transhumanist Party** takes
  The Coalition's lesson after its own three (4 lessons); **Introduction to the New York Transhumanist Party** takes Why
  the New York Transhumanist Party?'s two lessons and then Introduction to Left Transhumanism's six after its own three
  (11 lessons). Each keeps its address, title, square, prerequisites, learners and certificates, and becomes a draft
  for a Course Administrator to read and publish; a learner part-way through an earlier version keeps it, as with any
  new version. The lessons and any profiles of the courses combined away are copied as they stand in their drafts,
  numbered on after the course's own (a lesson whose ID the course has already gets a new one), and the summary
  becomes one that covers them, unless a Course Administrator has rewritten it. A course combined away is then deleted
  if it was never published, and otherwise hidden from the Courses page (above) and taken off the map, so its page and
  the certificates earned in it stay checkable. A course that came after one combined away comes after the course it
  went into instead. It is done once, the first time the api starts after the release that brings it, and recorded as
  `course_seeds/course-combine-2026-11`, so lessons and courses changed afterwards are left as they are; a course
  already deleted is skipped. On a new database the map's courses are seeded first, as above, and combined at once.
- **Prerequisites lock the quizzes, not the lessons.** Anyone may read every lesson of a published course. A signed-in
  learner takes a course's quizzes, and so earns its certificate, only while they hold an unrevoked certificate of each
  of its prerequisites; until then the course page says which to pass first, with links, and a quiz is refused (409).
  A certificate already earned is kept when the prerequisites change later. Signed in, the map and the list say where
  the learner stands in each course: passed, locked and after which courses, how many lessons passed, or how many
  there are.
- **Open without sign-in** *(added 2026-11-12, part of the user's plan to draw people to the site; the user's choices:
  a switch per course with the introduction on, progress kept in the browser and claimed on signing in)*. A Course
  Administrator opens a course's quizzes to visitors who are not signed in with the **Open without sign-in** switch in
  its settings in the Course tab (`PUT /v1/admin/courses/{courseId}/guests`), and closes them the same way; it applies
  at once, and the record keeps who last changed it and when. A course is open (`isOpenToGuests`) while its switch is
  on, it is published and no course comes before it, since a visitor cannot have passed one: opening a course that
  comes after another is refused (409, in words), and one given prerequisites later is closed while it has them. A
  draft may be switched on; it opens once published. Courses are closed until switched on, and those from before the
  switch are closed, but for the first course, **Transhumanism: Human Flourishing and Democratic Futures**, the
  six-lesson introduction, opened once at the release that brings the switch (`course-open-seed.ts`, recorded as
  `course_seeds/course-open-2026-11`, so a Course Administrator who closes it later is not overruled). The course
  list and the course say whether a course is open (`openToGuests`); the Courses page's row says "Take it now: no
  sign-in needed". A visitor's quiz goes to `POST /v1/public/courses/{courseId}/lessons/{lessonId}/check` with the
  version the page shows, and is marked as a learner's would be, the score and how each answer went, but **the api
  keeps nothing of it**: no attempt, no progress, nothing about who (403 for a course not open, 409 for a version
  that is no longer the one learners take, when the page reloads the course). The visitor's browser keeps, in its
  local storage only, the lessons they passed with the answers that passed them, per course and version
  (`guest-progress.ts`); another browser or device starts again, and lessons kept for an earlier version are dropped.
  The course page shows how many they have passed and invites them to join, and once every lesson is passed asks
  them to create their free login to earn the certificate (to Register, whose first step that is; applying for
  membership stays their choice) or to sign in. **On signing in**, once the account is loaded (and any second factor
  the site requires is used, and never for a test persona), the web app sends each course's kept lessons to
  `POST /v1/courses/{courseId}/claim`, which marks them again against the version learners take now and records them
  as attempts made then, as quizzes submitted signed in would be, so passing every lesson issues the certificate, and
  says so with a link to the course; then the browser forgets them. What the api refuses (a new version since, 409;
  a course or lesson gone) is forgotten with the reason; what fails otherwise (offline) is kept for the next sign-in.
  Claiming needs nothing a signed-in learner could not do by submitting each quiz, since the answers are public (the
  public course api, below).
- **Sharing a certificate** *(added 2026-11-12; the user's choices: the holder's name on its public page only if they
  choose, certificate pages never listed by search engines, LinkedIn's issuer named in words with a setting for the
  party's organization ID)*. A certificate's public page is `/course/certificates/{certificateId}`, which its PDF's QR
  code and LinkedIn link to: a certificate with the course (linked, for anyone to take), the day it was issued and its
  version, marked valid, with share buttons (§10.9, not counted) and a **Start the course** card, and the form to
  check another number. It shows the holder's name only while they show it, and never says more about them:
  `GET /v1/public/certificates/{id}` gives validity, the course's ID, title and version, the day and the name only
  then (`shownHolderName`); a revoked certificate, one never issued and a number that is no certificate ID look the
  same. Search engines never list it (`noindex`, and `UNLISTED_PREVIEW_PAGES` keeps the api's page out too, found or
  not), but its link preview (§15) shows on the sites people share it on: "Certificate: {course}", or "{name}
  completed {course}" while the name is shown, with a card of the course, the holder and the day. On the course page
  the holder has **Your certificate**: the name on it, which they may change (`PUT /v1/courses/{courseId}/certificate`,
  1 to 100 characters on one line, never an email address), since a login without a name was given its email address
  at issue, and the PDF prints the name as it is now; the **Show my name on the certificate's public page** switch, off
  by default and refused (409) while the name is still the email address; **Add to LinkedIn profile**, LinkedIn's own
  Add to profile link (`linkedInAddToProfileUrl`) with the course as the certification, the party as the issuer, the
  month issued, and the public page and number as the credential; the PDF; the public page; and share buttons. The
  issuer is named by the party's LinkedIn organization ID once a System or Site Admin sets it on the Link hub tab
  (`certificate_settings/current`, `PUT /v1/admin/certificate-settings`, digits only; read with each certificate,
  cached a minute), with its page and logo, and until then in words as the U.S. Transhumanist Party. Nothing of
  this is ledgered, as nothing in courses is.
- **Students.** Under the course picked, the Course tab lists its students: everyone who has tried a quiz in it, or
  whose messages a Course Administrator has switched. Each shows their display name (or "Learner" and the end of their
  account ID), never their email, which the role does not see; the version they are taking; each lesson's best score
  and whether it is passed; how many quiz attempts they have made; when they last worked on the course (a quiz or a
  message); their certificate, issued or revoked; and their messaging switch. Students with a message waiting come
  first, then the most recently active.
- **Messages with the instructor.** The instructors are the Course Administrators, for every course. A student has one
  private conversation per course with them (`course_threads`, `course_messages`), which only the student and Course
  Administrators can read; it shows an instructor's display name, never their account. **Messaging is off until a
  Course Administrator turns it on** for that student in that course, in the student list or the student's details.
  While it is off neither side can write (403 for the student, 409 for an instructor) and the conversation stays
  readable to both. Messages are plain text up to 4,000 characters, and the latest 200 show. Opening the conversation
  marks the other side's messages read, which is how the Course tab knows who is waiting for an answer. Nothing is
  emailed: a student reads the answers on the course page, under "Ask the instructor".

- **Quizzes.** Each lesson has 1 to 10 questions, each with 2 to 6 choices and one marked correct, and an explanation.
  Course Administrators add, delete and reorder questions and choices; a question's ID is made by the api when it is
  first saved and kept after that, so it never needs typing. A learner passes a lesson with 80% of answers right
  (`PASS_PERCENT`; two of three is 67%, a fail) and may retry without limit. The answers are sent in the lesson's
  order, one per question, each one of its choices (400 otherwise). The response gives the score and, for every
  question, whether the answer was right and its explanation; the page shows that under each question until its
  answer is changed. It does not name the right choice, though explanations often make it clear: the quizzes are for
  learning, and the certificate records completion.
- **Portraits.** Each profile's portrait is either a photo uploaded by a Course Administrator or a link to a
  public-domain or open-licence image elsewhere, never both. Uploads (JPEG, PNG or WebP, at least 200 pixels on the
  short side, at most 5 MB) are decoded and re-encoded as a WebP at most 800 pixels on the long side, which turns them
  upright and drops their metadata, as for profile photos (§5.3); stored in `course_images/{sha256}` and served at
  `GET /v1/public/course-images/{sha256}`, cached for a year, so learners never load an uploaded portrait from another
  site. An upload shows only once a profile is saved with its ID (400 if there is no such upload) and the course is
  published. A draft may have no portrait; a portrait that has been started needs alt text, a credit and a licence,
  and publishing needs a complete portrait on every profile. The source page is optional, since an uploaded photo may
  have none. The Course tab shows each profile's thumbnail and says which pictures fail to load in the browser, so
  dead links (13 of the 18 seeded Wikimedia Commons links on 2026-10-28) can be replaced.
- **Videos** *(added 2026-11-01)*. A lesson may have one video, shown above its text: a YouTube video or a file a
  Course Administrator uploaded (§10.10), none on lessons saved before videos. An upload shows once a lesson is saved
  with it and the course is published.
- **Checks before sending.** The lesson and profile editors list what still stops a save, in words ("Question 2:
  choice 3 is empty"), instead of sending it and getting the api's bare "invalid request"; the api checks it all again.
- **Exports.** A course's `ustp.course` file (Export JSON in the Course tab) holds its content, the draft or a published
  version; where it sits on the map, its prerequisites and whether it is hidden or open without sign-in are not part of it. A lesson's video is in it as saved: a
  YouTube video's ID and start, or an upload's ID, which names a file on this site, not the file itself.
- **Every course at once** *(added 2026-11-01; the user asked to "allow for export of course in json format" and chose
  one file with every course and the course map)*. Export all (JSON) on the Course tab's map card saves one
  `ustp.courses` file (`GET /v1/admin/course-map/package`, Course Admins only, `coursesPackage`): the map's grid, then
  every course in map order (row by row, left to right, then those off the map by title), hidden ones and those never
  published included. Each course has its square (null for off the map), its prerequisites in order, which are the
  map's lines, one from each to it, whether it is hidden and whether it is open without sign-in (a file from before
  that switch reads as closed), and its content as two whole `ustp.course` files:
  `draft`, as last saved, and `published`, the version learners take now, null for a course never published. Both are
  in it because they differ while a course has changes not yet published, and one file of everything should hold what
  Course Administrators are editing as well as what learners take. Earlier published versions are left out: each
  course's own Export JSON gives them, as does its public file with `?version=N`. The map is as last saved, so changes
  on the board not saved yet are not in it, which the message after the export says. Like a course's own file it holds
  the quiz answers and names uploaded portraits and videos by their IDs, not their bytes; unlike a published course's
  file it is never public, since it holds the drafts. `coursesPackageSchema` checks a file: each course once, its two
  files of that course, the published one the version its draft says learners take, and a map Course Administrators
  could have saved (every square on the grid and taken once, every prerequisite a course in the file, no loops, no
  hidden course before one shown). Nothing imports it yet.
- **The public course api** *(added 2026-11-01; the user asked that the course JSON be "a public API" from which
  another site is easy to make, and chose to keep the quiz answers in it)*. Anyone may read a published course's file at
  `GET /v1/public/courses/{courseId}/package` (`coursePackageSrc`): the version learners take now, or `?version=N` for
  an earlier one, the same file a Course Administrator exports of that version, quiz answers and explanations included;
  404 for a course never published or a version it lacks, and never the draft. A hidden course's file stays readable,
  as its page does. Publishing the answers gives away little: a learner may retry without limit and is told after each
  try which answers were right, and a site built from the file needs them to check its quizzes. The course list, the
  published course, its file and uploaded portraits (`/v1/public/courses…`, `/v1/public/course-images/…`) answer
  `Access-Control-Allow-Origin: *`, errors included, so another site's pages can read them from the browser; nothing
  there needs credentials, and no other route is open to other sites. The reporting MCP server serves the same files
  (§3.4), and `examples/course-site` is a site made from them: one HTML file, quizzes checked in the page. The course
  embed (§10.17) is the same in a frame, offered to allied groups on the Partners page.

### 10.9 Communications: news, press, social media *(added)*

The party's public relations and social media: what it says in public, what journalists need, what members share,
what its own accounts post, what the public suggests, and which bots speak for it. A new staff role,
**Communications Admin** (`communications_admin`), runs it under **Admin › Communications** and also edits the Link
hub (§10.6) alongside System Admins, since the hub's links are the party's social accounts. It keeps the party's public
events and partner groups too (§10.17). `ustp-domain`
(`communications/`) holds the rules; the api's `communications` context owns its collections. The user's choices
(2026-10-28): one Communications Admin publishes alone (no two-person rule); share buttons only, never posting for
anyone from the browser; suggestions from anyone, contact details optional; and a bot manager covering a registry,
news feeds for bots, Claude drafting each site's version and bots the app runs, the last two staged after this.

- **The role.** Incompatible with Auditor and counted in the two roles a person may hold (§10.1), like every role,
  and it needs two-step sign-in like every admin role. Its console shows Communications and Link hub by default;
  Communications also holds the Your area page's office holders, candidates and email templates (§5.12; Membership
  Admins keep the templates too);
  like Course Admins it may read Offices and Approvals but has nothing to do there, so they are hidden by default.
- **News and press releases** (`news_posts`). Three kinds: press release, statement, news. A post has a title (140),
  a summary (300; the list's text, the page's description and what share buttons and the feeds carry), a plain-text
  body (20,000), an optional dateline ("Washington, D.C."), up to five hashtags and an optional video shown under the
  summary (a YouTube video or an upload, §10.10; changing it is a ledgered edit too). The body is never HTML: blank
  lines separate blocks, `## ` starts a heading, `- ` a list item, `> ` a quotation, and `https://` addresses become
  links (`news-body.ts`, shared by the page and the feeds, so nothing typed becomes markup). Drafts are private; the
  address (`/news/{slug}`, from the title) may change until the post is first published and is fixed after, so links
  keep working. **Publishing** needs a summary and text, is public at once, and is ledgered (`news.published`);
  changing a published post is ledgered with the fields that changed (`news.changed`) and its page says "updated";
  **withdrawing** takes it off the list and the feeds, and its page then says only that the party withdrew it and
  when (`news.withdrawn`); it can be published again with its first date. A post that was ever published is never
  deleted; a draft that never was can be. Edits are saved from the version they were made from (409 if stale).
  Drafts are not ledgered. Everyone sees `/news` (the list, newest first, the party's accounts from the hub's icon
  row, and the feeds) and `/news/{slug}` (the post and its share buttons).
- **News feeds, for bots** (`GET /v1/news/feed.xml`, RSS 2.0 with the text as `content:encoded`, and
  `GET /v1/news/feed.json`, JSON Feed 1.1): the 50 latest published posts, with links on `WEB_ORIGIN` (else where the
  request came to) and the hub's name and tagline as the feed's title and description, kept 30 seconds per api
  instance and five minutes by browsers. The party's bots, feed readers and services such as IFTTT pick up each post
  as it is published, so the app needs no site's keys for that; Admin › Communications › Bots shows the addresses.
- **Share buttons.** On every published post and in the share kit, and *(added 2026-11-12)* on the race pages and
  people's pages (§5.17, not counted there): X, Facebook, LinkedIn, Bluesky, Threads,
  Mastodon, Reddit, Telegram, WhatsApp and email, plus Copy and the device's own share sheet. Each is a plain link to
  the site's own composer with the post filled in (`shareUrl`), opened in a new tab with `noopener noreferrer`: no
  script, button, pixel or font of those sites loads here, and nothing is posted until the person presses Post there.
  Facebook takes only a link, so it is left out where there is none; Mastodon has no single site, so the first press
  asks for the person's own server, kept in that browser. `shareLength` counts as each site does (X and Mastodon count
  an address as 23) so the kit can say where a post is too long. **Counts only**: each press sends
  `POST /v1/share/clicks` (`item`, `target`), kept per item and site in `share_counts` with nothing about who; only a
  published post, kit post, issue poll (§10.16) or event (§10.17) can be counted (404 otherwise). Whether they then posted is the site's to know.
- **Share kit** (`share_posts`) for Active members: ready-made posts (a title, shown to members and used as the email
  or Reddit subject; the words, up to 1,000; an optional link to a page here or an `https://` address; hashtags; a
  note on when or why to share; an optional last day). Publishing puts one in the kit at once and is ledgered
  (`share_post.changed`), as are changes while it is there and archiving it; an archived post stays as it was, and a
  draft members never saw can be deleted. `/share` shows Active members what is offered today, each with its share
  buttons and, under each, what that site will make of it; anyone else signed in is told it is for Active members
  (403). The admin tab shows each site's count against its limit as the post is written, and how often each was
  shared.
- **Social media calendar** (`calendar_items`): what the party's own accounts post, and when: the site, which of its
  accounts, the time (stored in UTC, shown in the viewer's zone), the post, a link, who on the team posts it (a
  Communications Admin, or anyone) and notes. Overdue items come first, then the coming days, then what was done in
  the last 90 days. "Open composer" opens the site with the post filled in, for whoever is signed in there as the
  party; then it is marked posted (with the post's address), skipped, or planned again. It is the team's planning,
  not something the party says, so it is not ledgered.
- **Suggestions** (`suggestions`): `/suggest` lets anyone, member or not, signed in or not, send the party a topic and
  a message (10 to 4,000 characters), with an optional name and email kept only if they tick consent ("so the party
  can reply"). Only Communications Admins read them: new ones are counted on the tab, and opening one marks it read;
  they reply by email from their own mail client, note what was done, and mark it answered, archived or spam, or
  delete it at once (spam, or a sender who asks). **Every suggestion is deleted a year after it arrives** by the
  worker's tick, with any name and email, and none is ledgered, since the ledger cannot be erased. **Abuse:** the
  route is public but needs a valid App Check token where App Check is enforced (`@AppChecked`), as signed-in routes
  do, so the form asks reCAPTCHA for one on sending even when nobody is signed in (the one public request that does,
  §14); a hidden field people leave empty drops what a form filler sends (answered 202 all the same); a message with
  more than three links is marked "Many links" for a person to judge; and each UTC day takes at most 5 from one
  sender and 300 in all (429). Senders are counted under SHA-256 of a random salt kept with that day's counts and
  their network address, and the day's record, salt included, is deleted after the next day, so no address is kept
  and the hashes cannot be reversed afterwards. The address is the one the api sees through Firebase Hosting, which a
  sender can vary, so App Check and the daily total are the real limit.
- **Press kit** (`press_kit/current`, `press_assets`): the public `/press` page for journalists: a media contact
  (name, office, email, phone, a note), the party's own description of itself to quote, up to 20 facts, up to 20
  files to download, up to 10 videos to play or download (uploads, §10.10, each with a title and description), the
  five latest releases and statements, and the party's public bots. Files are images (PNG,
  JPEG or WebP uploads, decoded and re-encoded without metadata: PNG where there is transparency, else JPEG, at most
  3,000 pixels a side) or PDFs kept as sent (checked to start `%PDF-`), each at most 900 KB stored in Firestore under
  the SHA-256 of its bytes, as the hub's images are, so no bucket is needed. A file is offered only once the kit is
  saved listing it, and `GET /v1/press/assets/{id}` serves only listed files (404 otherwise), with a safe file name, a
  PDF as an attachment and every file under `Content-Security-Policy: sandbox`, so the site cannot be used to hand out
  files or to run one as a page. The kit is saved whole from the version edited and ledgered (`press_kit.changed`)
  with the parts that changed and the files and videos added and removed.
- **Bot registry** (`bots`): every automated account the party runs, on any site: its name, site, handle and
  profile, what it does, who looks after it, what it runs on, status (active, paused, retired), whether it is listed
  in public, notes for the team, and when someone last checked it still does what it says (due after 30 days). Public
  bots that are not retired are listed on the Press page, so anyone can tell the party's bots from impostors. No
  bot's token or password is kept here (the form says so). Every change is ledgered (`bot.changed`: added, updated
  with its fields, checked, removed).
- **Ledger.** `news.published`, `news.changed`, `news.withdrawn`, `press_kit.changed`, `share_post.changed` and
  `bot.changed`, each with the Communications Admin as actor, in the transaction that makes the change; for Auditors
  only, like the hub's. Suggestions, the calendar and drafts are not ledgered.
- **Not yet.** *Claude drafting each site's version* of a release (X's 280, Bluesky's 300, LinkedIn…) and replies to
  suggestions, for a Communications Admin to edit, with the Anthropic key of §5.6. *Bots run by the app*: the party's
  Discord has one now (§10.18). Still to come: posting each release, or a calendar item at its time, to the party's
  Telegram, Bluesky, Mastodon or X accounts, with each site's token in Secret Manager as the Anthropic key is (written
  by the api, read only by the worker), every post ledgered. Also: email to members
  when something joins the share kit, a newsletter, and images in posts.

### 10.10 Videos: YouTube links and uploads *(added)*

*(Added 2026-11-01. The user asked to "upload linked video", chose course lessons, then all four places: course
lessons, news posts, the press kit and the Link hub; and asked that linked YouTube videos play embedded too.)* A
course lesson (§10.8), a news post (§10.9) and a hub link (§10.6) may each have one video, a YouTube video or an
upload, never both; the press kit (§10.9) lists uploads only, as files to play or download. The domain's `Video` is
`{kind: 'youtube', youtubeId, start}` or `{kind: 'upload', videoId}`.

- **YouTube.** The editors take a YouTube address in any of the forms YouTube gives out (`watch?v=`, `youtu.be/`,
  `/shorts/`, `/live/`, `/embed/`, with a start time from `t=` or `start=`); the api keeps only the 11-character video
  ID and the start second (`youtubeVideo` in `ustp-domain`) and refuses anything else, in words before sending. On a
  page a YouTube video is a box with a play button and the words "It plays from YouTube once you press play": only
  when the viewer presses it does the page load YouTube's privacy-enhanced player (`youtube-nocookie.com/embed/…`),
  so no visitor's browser contacts YouTube before they choose to; "Watch on YouTube" under it opens the video there.
- **Who uploads.** Each place's own admins, at its own address: Course Administrators at
  `/v1/admin/courses/{courseId}/videos`, Communications Admins at `/v1/admin/communications/videos` (news and the
  press kit), System and Communications Admins at `/v1/admin/hub/videos`. An upload records its place (`videos/{id}`:
  `course`, `communications` or `hub`), and a part is taken only at the address its upload began (404 elsewhere).
- **Uploads.** MP4 or WebM, at most 1 GB. The browser sends them in parts of 8 MiB, since Cloud Run takes at most
  32 MiB in a request: a `POST` with the type, size and file name starts one (a UUIDv7), then each part goes in order
  to `…/videos/{videoId}/parts/{index}` as the raw body, with the video's type. A part already stored is not stored
  again, so one whose answer was lost can be resent; one further on is refused (409), and a part's size must be
  exactly right (400). The first part must begin as the type said: an MP4's `ftyp` box or a WebM's EBML header (a
  Matroska file, which not every browser plays, is refused). A dropped connection or a server error sends a part
  again, up to three times; closing the editor or Cancel stops after the part being sent. Each part is an object in
  the private videos bucket (`VIDEOS_BUCKET`, `<project>-videos` from Terraform; the api may create and read objects,
  never delete them), and the upload is ready once the last arrives. Unlike photos, a video is kept exactly as sent,
  not re-encoded, so the editors say that anything the camera stored in it, such as where it was filmed, stays in it
  unless it is exported from a video editor first.
- **Playing.** Anyone may play a ready upload at `GET /v1/public/videos/{videoId}`, as anyone may read what it is on:
  a byte range is answered with at most the rest of the part it starts in (206; the player asks again for the rest),
  no range with the whole file a part at a time (chunked, since Cloud Run sends an HTTP/1 answer over 32 MiB only that
  way), and a range past the end with 416. `?download=1` sends it as a file under the name it was uploaded with, made
  safe (`videoFileName`). Answers are cached by browsers for good (an upload never changes) but not by shared caches
  (`private`), which could answer one range with another.
- **Saving.** Something saved with an upload must name a finished one uploaded here (400 otherwise): a lesson, a
  post, a hub link or the kit's list. A hub link with a video needs no address; choosing it, as a card or in the icon
  row, counts the click and plays the video in a dialog on the hub, from its start. Until the bucket is configured,
  uploads and their playback answer 503; YouTube videos need nothing. Uploads nothing uses are not deleted yet, as for
  portraits, and there are no captions yet: the text around a video should carry what it says.

### 10.11 The Guide: walkthroughs for voters, Election Admins, Auditors and Site Admins *(added)*

An election takes three people who each see only their part of the site: the voter, the Election Admin who sets it
up, and the Auditor who approves each of the Election Admin's requests (§10.2). A Site Admin, who acts as every role
but System Admin (§10.1), can take the Election Admin's part or the Auditor's, though never both for one request. The
Guide (`/guide`, the header's help button on every page but the hub) walks each of them through their part page by
page.

- **The walkthroughs.** Voter: sign in, register, the account (two-step where required), the voting home, the ballot
  list, casting, keeping the receipt, verifying it and the results (§7.5, §9). Election Admin: sign in, two-step,
  Admin › Elections, building the ballot, its preview, the readiness and advisory checks, requesting the roll,
  following requests in Admin › Approvals, requesting scheduling, while voting is open (the emails), requesting
  certification and the published results (§6.1). Auditor: sign in, two-step, Admin › Approvals, Admin › Elections,
  approving the roll and scheduling (what to compare: the roll's count and names, the definition hash, the ballot),
  checking the results and certifying them (the results hash), Admin › Audit ledger, Admin › Security and a voter's
  receipt. Site Admin *(added 2026-11-15)*: the Election Admin's steps run as one person, from signing in (with Google
  where System and Site Admins must, §4) and two-step verification (on every page while Site Admins are held to it, or
  nowhere, §4) to the published results, every request approved by someone else, an Auditor or another Site Admin, and
  Admin › Approvals as the place to decide other people's requests too. Each step names its page (or admin section), what
  the page is for, what to do there in order, and when it goes differently; the Guide page shows every step of each, with
  how an election runs across the three, and on a test deployment tells System and Site Admins how to rehearse every
  part as test personas (§10.4). The Guide opens on the walkthrough for the person's role: a Site Admin's, an
  Auditor's, an Election Admin's, else the Voter's. The Site Admin walkthrough is shown only to someone holding Site
  Admin (or acting as the Test Site Admin), on the Guide page and in the panel *(the user's decision, 2026-11-15)*;
  everyone else sees the other three, and a link to it opens the one for their role. Site Admin: every section *(added
  2026-11-15, the user's request for a step-by-step guide to the whole app for Site Admins, as part of the Guide and
  linked from it)*: after signing in and two-step verification, the admin console itself (the side menu, its
  favourites, and what stays with System Admins: Sign-in methods, API keys, the room's model server, deleting accounts
  and test voters, and System Admins' accounts, §10.1), then one step for each admin section a Site Admin is shown by
  default, in the side menu's order, from Applications to Testing, each saying what the section is for, what to do
  there in order and what to know first (what cannot be undone, what waits on a second person, what the member sees),
  and last the voting home as members see it. Its Elections step points to the Site Admin walkthrough rather than
  repeat it. It is shown, like that one, only to a Site Admin, as a tab of the Guide page, which links to it in its
  opening paragraph (`/guide?tour=site_admin_site`).
- **Testing alone** *(added 2026-11-15; changed 2026-12-08)*. **A Site Admin** following the Site Admin walkthrough
  approves their own requests as themselves (§10.2): each step that waits on an approval (the voter roll, Admin ›
  Approvals, scheduling, cancelling and certification) says to press "Approve", read "Approve your own request?" and
  press "Approve anyway", that an Auditor or another Site Admin approving it is better, and that the audit ledger, the
  election's "Where this election is" card and its public results will show it; no Test Auditor. Its rehearsal box
  keeps only voting as the Test Voters. **Someone else** rehearsing alone must still be a second person, since nobody
  else decides their own requests and a persona never does: the same steps of the Election Admin's walkthrough have a
  "Testing alone?" box saying when to switch the tab to the Test Auditor, what to press as it and how to switch back
  (the testing bar's "Switch persona" both ways, acting as the Test Election Admin), and that a Site Admin following it
  as themselves may approve their own instead. A persona has no login, so when the
  approval needs a fresh sign-in (§10.2: one in the last 15 minutes) the box says that "Confirm it is you" asks for
  their own password or Google sign-in, and their authenticator code. The same tab keeps its walkthrough, so
  its panel's Open button brings them back to the election, which the editor then loads afresh. The box also says how
  to get the personas ready (and that a System Admin shows Site Admins the Testing section in Admin › Navigation when
  their saved settings hide it), and how to vote as the test voters of a rehearsal roll; on the Auditor's Approvals
  step, how to make a request as the Test Election Admin to decide. The boxes show only on a test deployment, to System
  and Site Admins and to someone acting as a test persona (only they can), as the Guide page's paragraph on rehearsing
  is shown; elsewhere nobody sees them.
- **Following one.** Starting a walkthrough, at its first step or any other, opens that step's page and keeps a panel
  at the foot of every page: the step, what to do, Back and Next (which open the steps' pages) and a way to end it.
  When the person is elsewhere the panel offers to open the step's page. Steps on one election's pages (its ballot,
  results, editor and preview) open the last election whose page was opened during the walkthrough; until there is
  one, they say where to pick it from (Your ballots, or Admin › Elections). For someone signed in, the sign-in step
  says it is done and opens nothing. A link to another admin section while the console is open opens that section; the
  console keeps the section shown in its address (`?tab=`), so a link is never to the address already shown and a
  reload stays on the section (neither is a page visit, §10.7), and tells the panel which section is shown.
- **What it keeps.** The walkthrough under way (which, the step, the election and whether the panel is folded) is
  kept in the tab's sessionStorage, as the test persona is, so each tab follows its own and closing the tab ends it.
  Nothing of it is sent to the api. The Guide is a page like any other, open to everyone: it explains, and grants
  nothing (each page still decides what the person may do). Its page visits are counted (§10.7).
- **Keeping it true.** The walkthroughs' text lives in `apps/web/src/guide/tours.ts` and quotes the pages' labels
  between “ and ”; a unit test checks every quoted label is still in the web app's source (the "Testing alone?" boxes'
  among them), every step's page is a route, every admin section one its role is shown by default, the every-section
  walkthrough has exactly one step for each section a Site Admin is shown by default, in the side menu's order (a Site Admin's
  as the console works them out, from every other role but System Admin), that every step waiting on an approval
  in the Election Admin's walkthrough says when to act as the Test Auditor and how to switch back, and that the Site
  Admin's say to approve their own with "Approve anyway" and send nobody to the Test Auditor, so a renamed button or
  moved page fails the build until the Guide follows it.

### 10.12 Email setup check *(added 2026-11-03)*

Whether Amazon SES is set up so that members get their email (§6.8), checked by the worker, which alone holds the AWS
key, and shown to System Admins under Admin › Email, above the election emails' settings. *(Added 2026-11-06:)* with
it, a System Admin's test email to themselves, another System Admin or a member, the switch for all the site's email,
and who gets no email; below. *(Added 2026-11-08:)* the log of every email the site sent.

- **When.** Every hour where the worker sends through SES (`MAIL_TRANSPORT=ses`), before a send of election email
  when the last run is over an hour old (§6.8: a failing check holds the send), and on the next tick after a System
  Admin asks (`POST /v1/admin/mail/health/check`: 202, 409 while one waits, 429 within five minutes of the last run).
  Where email is off or recorded in the outbox it runs only when asked. A claim in `mail_health/run` keeps
  overlapping ticks from both running it.
- **What.** Each check says ok, warning, failing, waiting or not checked, why, and the step of the infra README
  ("Email (Amazon SES)") that fixes it:
  - the deployment's settings: how email is sent, `WEB_ORIGIN`, a contact for questions;
  - the SES account (`GetAccount`): production access (out of the sandbox), sending enabled and in good standing,
    SES's rate at least `SES_MAX_SEND_RATE`, today's quota left against the largest roll of a scheduled or open
    election that mails its voters, and its suppression list taking bounces but not complaints;
  - the sender domain, the From address's (`GetEmailIdentity`): verified, DKIM and the MAIL FROM domain successful,
    and this deployment's configuration set as its default, so Identity Platform's mail is reported too;
  - Identity Platform's email (§4), from its configuration: a warning while it comes from Google's sender; through
    SES, failing unless it goes to this region's SMTP host from an address at the sender domain and the account has
    left the sandbox, and a warning when none of its mail has been reported for seven days;
  - the configuration set and its event destinations: sending, publishing every delivery report to a topic, and
    neither opens, clicks nor engagement metrics;
  - the delivery-report queue and its dead-letter queue (`GetQueueAttributes`): reports waiting, a redrive policy,
    and none failed;
  - DNS, looked up by the worker: a DMARC record for the domain or its parent, and SPF naming amazonses.com on the
    MAIL FROM domain;
  - the bounce and complaint rates of the last 30 days, from `mail_messages` (only mail SES really sent, not the
    probe's, nor one SES did not try for its suppression list), judged from 100 messages: warning at 2% and 0.05%,
    failing at 5% and 0.1%, where SES reviews an account;
  - the probe: three messages to SES's mailbox simulator (`success+`, `bounce+` and `complaint+<id>@
    simulator.amazonses.com`), which reach nobody and count toward neither quota nor reputation, tagged `probe`. Later
    ticks look for their reports; it passes when they come back delivered, bounced and marked as spam, and fails
    after 15 minutes without them, or when SES would not take them. They suppress nothing.
  Where the outbox stands in for SES, the SES checks are not made and the outbox acts out the simulator.
- **Kept.** The last run is `mail_health/current` (when, why, how email is sent, the domain, each check, the probe),
  read by System Admins with `GET /v1/admin/mail/health`; the Election Admins' card shows a line when its overall
  status is a warning or a failure. Not ledgered: it changes nothing.
- **Alerts.** Where mail goes through SES, a check that starts failing is logged as a structured entry at severity
  ERROR with `alert: "mail"` and the check's ID, never a member's address; a Cloud Monitoring alert policy emails the
  deployment's `alert_emails` (at most hourly), through Google, so it still arrives when SES is what fails.
- **Permissions.** The worker's IAM user may read the account, its sender domain, its configuration set and both
  queues (`infra/terraform/aws`); a read it is refused or that takes over five seconds fails its checks, naming the
  AWS error, never its text.

**A member's own email.** Each signed-in person sees on their Account page ("Email from the party", `GET
/v1/me/email`) whether party email reaches their address, and the emails sent to them in the last 90 days (the last
50): what each was (an election notice with the election's title, a test, a welcome, a sign-in or account email) and
what their mail server did with it (delivered, delayed, bounced, marked as spam), never its content, and the page
says plainly that whether they opened it is never known. They can ask for a test email to themselves (`POST
/v1/me/email/test`), and after their address bounced for good or they marked an email as spam, which stops all mail to
it, to try it again (`POST …/retry`): the worker takes it off SES's suppression list and the app's, then sends the
test. One request at a time, three of each a day (409, 429), and neither while System Admins have members' test emails
switched off (409; Admin › Email, §6.8), which the view says (`requestsEnabled`); queued in `mail_requests` (30 days)
and done on the next tick, as `member_test` mail. `GET /v1/me` says whether the address can be mailed (`mail: {state, since}`), and while it
cannot (bounced, or marked as spam) a banner on every page sends them to the Account page.

**Membership Admins** see, in the Members table, which members cannot be emailed and why (an envelope beside the name,
a filter "Can't be emailed (N)" and a column of the CSV), and the same on a member's profile (`GET
/v1/admin/mail/members`, Membership Admin): an address that bounced for good or was marked as spam (while it is still
the member's address), one never confirmed, or none; and *(added 2026-11-06)* one who unsubscribed or whose email an
admin stopped. Never which emails or when: that stays the member's own.

**Who gets no email** *(added 2026-11-06, the party's decision)*. All of the app's email goes through one gate,
`Mailer.send`, which holds to three things:

- **The site's switch** (`allEmails`, §6.8), off until a System Admin switches it on, so a new deployment emails nobody.
  The setup check warns while it is off, and the election editor's card and workflow say so.
- **Unsubscribing.** Every email carries, in its text and HTML, the member's own link, and in its headers
  `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), so a mail client's own button
  works. After it the member gets nothing from the worker: no election notice, reminder, vote confirmation, welcome,
  test email or notification by email (§10.13). So they are not told by email if someone votes using their account, and the page and their Account page say
  so before they choose. The link holds a random 32-byte token (`mail_preferences.token`), made the first time an email
  goes to the account, never the account's ID, and all it can do is unsubscribe that account. It needs no sign-in and no
  App Check (`@Public`), since a mail client has neither. A GET never changes anything, since mail scanners
  open links by themselves: `/unsubscribe?token=…` is a page with an Unsubscribe button (the token in the query, since page
  visits record the path, §10.7; not listed for search engines, §15), and `GET /v1/public/unsubscribe/{token}` redirects
  there. `POST` to that address unsubscribes, as the page's button and mail clients do; a token that is no one's gets
  404, and nothing the routes answer says whose a token is. Only the member can undo it, on their Account page (`POST
  /v1/me/email/unsubscribe`, `…/resubscribe`), where they can also unsubscribe; no admin can.
- **An admin's stop.** A Membership, System or Site Admin can stop email to a member, with a written reason, from the member's
  profile or Admin › Email (`GET|POST /v1/admin/mail/stops`, by address or ID; `POST …/stops/{accountId}/restore`, either
  role; 409 if already so; not their own, 403). Since it could cut a voter off from election notices, it is ledgered
  (`member.email_stopped`, the admin, the member and the reason; Auditors only), and the member sees it on their Account
  page and cannot undo it. It leaves their own unsubscribing, if any, standing. Admin › Email is open to Membership Admins
  for this alone; its settings and the setup check stay System and Site Admins'.

The election's counts show those members as skipped, never who they are. Identity Platform's emails (a sign-in link, a
password reset, confirming an address) stay outside all three: a member asks for them themselves, Google sends them
without the app, and without them they could not sign in. Neither a stop nor unsubscribing is kept once the account is
deleted; adding the address again starts over.

**A System Admin's test email** *(added 2026-11-06; recipient added 2026-11-07; members added 2026-11-07, the party's
decision)*. Since email starts off, Admin › Email lets a System or Site Admin send a test to themselves, another System or
Site Admin or a member, and no one else (`GET|POST /v1/admin/mail/test`, System or Site Admin; queued as an `admin_test` in `mail_requests`, ten a
day, one at a time, 409 and 429 otherwise). A member here is anyone with a member record who is an applicant, Active,
lapsed or suspended; someone who resigned or was rejected, or an account with no member record that holds neither System
Admin nor Site Admin, is refused as `to` (403). The System and Site Admins are listed, each labelled with which it is;
members are found by typing part of a name, or a whole email address (`GET /v1/admin/mail/test/recipients?q=`, System or
Site Admin: System and Site Admins whose name or address holds the text, then members by name as the member search ranks
them, at most ten, each with their address so the admin sees where it goes). It is the one thing that goes while all email is off, so they can see that email works
before switching it on, and nobody but the one chosen gets anything. It needs a deployment that sends mail and a
confirmed address, and does not go to anyone who unsubscribed or whose email an admin stopped. A member who is not a
System or Site Admin gets it in their own words: what it is, that they need do nothing, and to mark it as not spam, without the
link to Admin › Email. The card shows what became of it from its delivery report. "Check now" on the
setup check is a different thing: its messages go to SES's simulator and reach nobody.

**The email log** *(added 2026-11-08, the party's decision)*. System and Site Admins can see every email the site sent under
Admin › Email › Email log (`GET /v1/admin/mail/log`): the records the worker already keeps of each message the mail
service took (`mail_messages`, §6.8), this app's and Identity Platform's, newest first, fifty at a time. Each row says
what the email was (and the election, for an election email), whom it went to (the account's name and the address it
went to, *added 2026-11-09*; an email sent before then kept no address, so its row shows the address the account has
now, said so), who caused it, when it was sent, and what its delivery reports said (delivered, delayed, bounced and
how, marked as spam). *Who caused it* is the account that asked: the admin who wrote to members, resent a notice, added a
member or asked for a test, or the member who asked for a test; `system` for what the worker sends by itself (a notice's
first round, vote confirmations, the setup check's probe); none for Identity Platform's mail, which the member asked for
themselves, nor for records made before the log. The exception is an added member's welcome sign-in link, which the
adding admin's browser asked Identity Platform for and reported to the api *(added 2026-11-08)*: it is the admin's,
named "Welcome to an added member (Identity Platform's sign-in link)", and where Identity Platform sends through
Google's own mail rather than SES it shows "Sent by Identity Platform, no reports" (§5.13). The log is narrowed by recipient (a member found by name or an
account by the start of its address), by who caused it, by kind, by status and by days, and a name in a row narrows it
to that person. Days are the admin's own: the browser names its time zone (`tz`, an IANA name; UTC when none), and a day
runs from midnight to midnight there *(added 2026-11-09)*.

- **Metadata only.** The party chose to keep no email's words in it: the records hold no subject or body, as before;
  an email to members keeps its words in its own record (`broadcasts`, below). The address each went to is kept since
  2026-11-09, when the party asked to see it *(the party's decision then)*: it is personal data like the account's own
  address, seen by the same admins, kept as long as the record and deleted with its account. An email the site did not send
  (switched off, unsubscribed, stopped, no confirmed address) has no record and is not in the log; the election card,
  the email to members and the member's own requests count those.
- **Kept 180 days**, the records' own life (Firestore TTL), and deleted with their account (§4) or election (§6.1). Not
  ledgered: it changes nothing.
- **Daily counts** *(added 2026-11-09, asked by the party to keep track of email)*. Admin › Email › Daily counts shows how
  many emails the site sent each of the last 7, 30 or 90 days, a column a day (`GET /v1/admin/mail/days`, counted by
  Firestore, no record read), and for a chosen day (`GET /v1/admin/mail/day`): how many in all, to how many people and
  addresses, by what became of them and by kind, and each person's count with the addresses theirs went to, what they
  were and what became of them, the most first. An address no account has (Identity Platform's mail to it, the setup
  check's to the simulator) is a line of its own. A day's breakdown reads at most 20,000 records and lists at most 1,000
  people, saying so when it stops short; the day's total counts them all. "See them in the log" opens the log narrowed
  to that person and day. Days are the admin's own, as in the log.
- **Reading it.** Firestore reads the records by the most selective filter given (recipient, then who caused it, then
  kind, then status) and the days; the rest are applied to what comes back. One page reads at most 1,000 records, so a
  filter that matches little says when it stopped short and the next page goes further back.
- **On a member's record** *(added 2026-11-08)*. Membership Admins, who write to members from the membership inbox
  (§10.13), see one member's rows on that member's record (`GET /v1/admin/mail/log/members/{accountId}`, Membership and
  System Admins): the same metadata, never the words.

**An email to members** *(added 2026-11-07, the party's decision)*. Membership, System and Site Admins can write to members from
Admin › Email, the Email Administration page (`/v1/admin/mail/broadcasts`, `preview`, `member-search`, `…/{id}/cancel`,
`…/{id}/approve`, `…/{id}/reject`).

- **To whom.** All Active members, Active members in chosen US states or countries, or members picked by hand (at most 500),
  and among them only those who opted in to the newsletter or announcements (§5.2). *(Added 2026-11-12:)* or the
  newsletter's confirmed subscribers (§10.15), alone or with all Active members. Never by other status. Members who
  unsubscribed or whose email an admin stopped never get one, nor an address that bounced or was marked as spam, one never
  confirmed, or none. The form shows, as the choice changes, how many it comes to and why the rest are left out.
- **What.** A subject of one line and plain text, which the HTML escapes, with blank lines making paragraphs. Each email
  greets the member by name, says why they get it, and ends with the contact for questions and their own unsubscribe link,
  in the text, the HTML and the headers. No attachments, images, tracking or scheduling.
- **When.** Refused (409, and the page says why) where this deployment sends no mail, all email is off, no contact is set,
  nobody in the choice can get it, or another is still going out: one at a time. Sending asks first, with the count.
  The worker works out who gets it when it starts (`status` preparing, then sending), and sends after any election email due,
  up to 15 seconds a tick at SES's rate, through `Mailer`, so someone who stops email meanwhile is skipped. While all email
  is off, the contact is removed or the setup check fails, what is left waits; "Stop sending" leaves the rest unsent for
  good. Each copy is claimed in a transaction, so it never goes twice; one a worker claimed and never finished is failed as
  `interrupted`, never sent again.
- **The record.** Each send is ledgered (`notice.broadcast_requested`: the admin, the subject, a hash of the body, the
  audience, how many; `notice.broadcast_cancelled`; Auditors only), never naming a member, since the ledger cannot be erased.
  `broadcasts` keeps the words, and the page shows them with how many were sent, delivered, bounced and marked as spam,
  never to whom. Each member sees their own copy among their emails on the Account page.
- **Approval** *(added 2026-11-08, the party's decision; Site Admins too, 2026-11-08)*. A System or Site Admin can
  switch on, under Settings ("Emails to members"; `broadcastApproval` in `notice_settings`, off by default, ledgered with
  the other settings), that each email waits for a System or Site Admin's approval before it goes. Sending then asks for
  approval instead (`status` `awaiting_approval`; the request ledgered with `approvalRequired`), and every System and
  Site Admin but the one who wrote it is notified in the app (§10.13), and by email if they chose to have their
  notifications so. Any of them may approve it, *the one who wrote it included* (the party chose this over the
  two-person rule of §10.2, so a System or Site Admin alone can still send, with one more step); a Membership Admin's
  email needs a System or Site Admin. Each sees it on the page with its words and how many it would go to now, and
  approves it (`POST …/{id}/approve`, System or Site Admin; refused, 409, while it
  could not go: email off, no contact, another going out) or rejects it with a reason (`POST …/{id}/reject`). Approved,
  it goes out as any other (`preparing`); rejected, nobody gets it (`rejected`). Both are ledgered
  (`notice.broadcast_approved`, `notice.broadcast_rejected` with the reason; Auditors only), whoever wrote it is notified
  unless they decided it themselves, and the other System and Site Admins' notifications about it are marked read. While it waits
  it counts as the one email at a time, and whoever can send emails may withdraw it ("Withdraw", ledgered as
  `notice.broadcast_cancelled` with `beforeApproval`). It does not lapse; switching approval off leaves one already
  waiting to be decided.

### 10.13 Notifications and messages between members *(added 2026-11-08, the party's decisions)*

A bell in the header of every page, for whoever is signed in with an account, counts their unread notifications and
lists the latest; each leads to what it is about, and opening it marks it read. `/notifications` lists the last 30,
newest first, with "Mark all read". Members can also write to each other, and to the party's membership team, which
answers them in a shared inbox. All of it is the inbox context (`packages/domain/src/inbox`, `apps/server/src/inbox`).

- **What notifies.** A member writing to them ("Ada Brooks sent you a message"); for Membership Admins, a member
  reporting a message ("A member reported a message", leading to Admin › Forum); for System Admins, an email to members
  waiting for their approval, and for whoever wrote it, the decision (§10.12); the membership team writing to a member,
  and for Membership Admins a member writing to the team or a conversation given to them (below). One notification stands for one thing
  (a conversation, the reports waiting): something more about it while it is unread adds to it ("3 new"), and after it
  was read starts it afresh. `app_notifications/{id}`, the ID a hash of the kind, the thing and the account; kept 90
  days after it last changed (Firestore TTL); never ledgered, since it only says where to look. The bell reads the
  count every minute while the page is in view (`GET /v1/me/notifications/unread`).
- **Messages.** Any Active member can write to any other Active member, one to one (`/messages`, and Messages in the
  account menu and under the bell). Each pair has one conversation, `member_threads/{a}_{b}` (the two account IDs in
  order), whichever writes first; its messages are `member_messages`, plain text of up to 2,000 characters. Only the two
  read it (403 to anyone else, admins included). A member is found by name among the Active members. A sender, or a
  recipient, who is not Active is refused (403), and a member who is no longer Active is shown as such and cannot be
  written to. At most 100 messages a day, and 20 new people a day (429). Opening a conversation marks it read and its
  notification with it. Messages are kept a year after they were sent, the conversation a year after its last
  message (Firestore TTL). Not ledgered: they are members' private words.
- **Blocking.** A member can block another from the conversation: the blocked member's messages are then refused with
  the same answer as a member who cannot get messages, so they are not told they were blocked; the one who blocked
  cannot write to them either until they unblock (`POST|DELETE /v1/messages/blocks/{accountId}`).
- **Reporting.** The member a message was sent to can report it, once, with a reason (`POST
  /v1/messages/reports/{messageId}`). The report keeps a copy of that one message, who wrote it and when
  (`message_reports`, a year), and every Membership Admin but its writer is notified. They see the reported messages
  in Admin › Forum, under the forum's own reports, never the rest of the conversation, and close each with a note of
  what was done (`GET /v1/admin/message-reports`, `POST …/{reportId}/close`). Not ledgered, like the forum's reports.
- **By email.** Each member chooses on their Account page ("Notifications by email"; `GET|PUT
  /v1/me/notification-email`): not by email (the default), as each comes, once a day or once a week
  (`inbox_preferences/{accountId}`). *As each comes* is one email for each new thing, and none more about it until it
  is read; one not sent within a day is not sent. A *digest* lists what they have not read that changed since the last
  one (at most 20, and how many more), at 13:00 UTC (8 or 9 in the morning Eastern Time), weekly on Mondays; with
  nothing unread, none goes. Each email names what happened and links to it on the site (a message, to the Messages
  page, since a conversation's own address names both accounts), never what a member wrote;
  it says why it came and where to change that, and carries the member's unsubscribe link. The worker sends them, a
  step of each tick after the election emails and admins' emails, for at most 10 seconds, through `Mailer`, so they go
  only while all email is on (§6.8), never to a member who unsubscribed or whose email an admin stopped, nor to an
  address that bounced, is unconfirmed or missing (§10.12); System Admins can switch them off on their own ("Other
  emails": notifications by email). While they cannot go nothing waits: what came meanwhile is on the site, and an
  email about it later would only be noise. Each is claimed before it is sent, so none goes twice. They are in the
  email log (§10.12) as `notification` and `notification_digest`, caused by the site, and among the member's own
  emails on their Account page. The Account card says when its choice will not reach them, and why.
- **Who sees what.** Page visits (§10.7) count both pages like any other, but record a visit to a conversation as
  `/messages` alone, and Google Analytics never loads on them, since a conversation's address names both accounts in
  it. Both pages are behind sign-in and
  `noindex` (§15). Deleting an account (§4) deletes its notifications, its preference, every conversation it was in
  with all of its messages (the other member's included) and the other member's notifications about them, its blocks
  either way, and the reports of its messages or by it.

**The membership inbox** *(added 2026-11-08, the party's decisions)*. The Membership Admins are the party's *membership
team*, and share one inbox of conversations between the team and each member, for one-off messages; an email to many
members is still Email members, with its consent and approval (§10.12).

- **Either side starts one.** A Membership Admin writes to a member from Admin › Membership inbox ("Write to a member",
  any Active member found by name) or from the member's record ("Write to this member", whatever their status). A
  member writes to the team from their Messages page ("Write to the membership team"), whatever their status, an
  applicant or a lapsed member included: any account with a member record. Each conversation has a subject and is with
  one member (`membership_threads/{random}`, `membership_messages/{random}`, plain text of up to 5,000 characters).
- **What the member sees.** Their conversations with the team, under Messages (`/messages/team/{threadId}`); the team's
  messages are signed by the membership team, never by the admin who wrote them, and the team's notes are not there.
  Opening one marks it read, and the team sees when. Nobody else's is there: another account's is a 404.
- **What the team sees.** Every conversation, the latest written to first, fifty at a time: those that need an answer
  (the member wrote last), answered (the team did), closed, or all; anyone's, the caller's or nobody's. A conversation
  (`/admin/inbox/{threadId}`) shows each message with which Membership Admin wrote it, whether its email went and why
  not, and whether the member has read it since. The team answers, answers and closes, or adds a **note** only the team
  sees, which changes nothing else. It **gives** a conversation to one Membership Admin, who is told, or back to the
  whole team; and closes one, or opens it again. A member's next message opens a closed one again. A member's record
  lists their conversations and the emails the site sent them (§10.12).
- **Who is told.** A member writing notifies whoever has the conversation, or else every Membership Admin but the member
  themselves; an answer or closing marks every Membership Admin's notification about it read. The team writing notifies
  the member.
- **By email, as membership business** (the party's decision). Whatever the team writes to a member (not a note) is
  emailed to them, with its words, a link to answer on the site, and why it came: whether or not they chose news and
  announcements, but through `Mailer` (§10.12), so never while all email is off, nor to a member who unsubscribed or
  whose email an admin stopped, nor to an address that bounced, is unconfirmed or missing. The worker sends them, a step
  of each tick after notifications by email, for at most 10 seconds, each claimed first so none goes twice; one the mail
  service did not take is tried again for a day. What happened is kept on the message for the team, and the
  conversation warns before anyone writes when email would not reach the member now. Nothing waits for email to be
  switched on: the member has it on the site. The email is in the email log as `membership_message`, caused by the admin
  who wrote it; and since the message is itself emailed, its notification is not emailed again as it comes (a digest
  still lists it while unread). Replies to the email are not read: the member answers on the site.
- **Limits.** A member starts at most 3 conversations and writes at most 20 messages to the team a day; a Membership
  Admin starts at most 50 conversations a day; a conversation holds at most 200 messages and notes (429, 409).
- **Kept two years** after the conversation's last message (the party's decision; Firestore TTL, each new message
  moving its earlier ones' time on too), and deleted with the member's account (§4) with the team's notifications
  about it; what a deleted Membership Admin wrote stays in the members' conversations. Not ledgered: the conversation
  is its own record, and its emails are in the email log.

### 10.14 The weekly digest *(added 2026-11-10)*

Members who do not open the site still hear what is new on it: once a week the worker writes one email saying what has
happened since the last one, and sends it as an email to members is sent (§10.12).

- **What it holds.** The votes open now (never a rehearsal, soonest to close first), the news posts published since
  the last digest, and the courses published or published again with changes. At most eight of each, with where the
  rest are. Plain text, each item on a line with its address. A week with nothing new sends nothing.
- **When.** Mondays at 13:00 UTC, as members' own weekly notification digests (§10.13). `mail_digest/weekly` holds when
  the next is due and when the last was looked at, which is what the next one covers from; the due time moves on in a
  transaction before anything is gathered, so overlapping ticks queue one. The first time it only sets the due time:
  a first digest covers from when it was switched on, not everything before.
- **Who gets it.** The Active members who opted in to party email, like any email to members: never someone who
  unsubscribed or whose email an admin stopped, and it carries the unsubscribe link.
- **It is an email to members.** The worker queues it as a `broadcasts` record written by `system`, ledgered as
  `notice.broadcast_requested`, and the broadcast sender takes it from there: the same gate, the same record of who got
  it under Admin › Email (shown as written by the weekly digest), the same one-at-a-time rule (a week's digest gives way
  to an email an admin wrote that is still going out), and **the same approval**: while System Admins have approval
  switched on, each digest waits for one of them.
- **Off until switched on.** Admin › Email › Settings has a Weekly digest switch, off by default. It also needs all
  email on, a contact for questions and the site's address, as every email does.

### 10.15 The newsletter *(added 2026-11-12, the party's decisions)*

People not ready to join can still hear from the party: the public **Newsletter** page (`/newsletter`, linked from the
News pages for anyone who is not an Active member, from the Register page's first step, and in the sitemap) takes an
email address and, if they like, a name to be greeted by.

- **Double opt-in** *(the party's choice)*. Signing up puts nobody on the list. The worker emails a link to confirm
  (`newsletter_confirm` mail), whose token it makes as it sends and keeps only as a SHA-256 hash; the link opens
  `/newsletter/confirm?token=…` (the token in the query, since page visits record the path; not listed for search
  engines), where a GET changes nothing, since mail scanners open links by themselves, and the page's Confirm button
  confirms (`POST /v1/public/newsletter/confirm/{token}`). Only the latest link works. A sign-up never confirmed is
  deleted `NEWSLETTER_PENDING_DAYS` (7) after it was last asked for, by a Firestore TTL policy on `expireAt`.
- **Saying nothing.** `POST /v1/public/newsletter` answers 202 whatever became of it, so the form never tells whether an
  address is on the list: a confirmed address gets nothing more, and one waiting gets another link only an hour after
  the last was asked for. A form filler's sign-up (the hidden field filled) is dropped. Each network address may sign up
  5 times a UTC day, and everyone 500 (429), counted as the suggestions form's are, under a salted hash kept only for
  that day (`newsletter_limits`, deleted the day after next). Signing up sends App Check where it is enforced.
- **Only while email can go.** The form takes sign-ups only where this deployment sends mail, all email is on and a
  contact for questions is set (`GET /v1/public/newsletter` says whether; 409 otherwise), so no confirmation waits for
  days.
- **A list of its own, the same senders** *(the party's choice)*. Membership, System and Site Admins write to it from
  Admin › Email › Email members, choosing **Newsletter subscribers only**, or **All Active members** with **And the
  newsletter's subscribers** ticked (`subscribers`, `withSubscribers` in the audience). The rest is as for an email to
  members (§10.12): the same approval switch, one at a time, the ledger entry (with how many subscribers, never who),
  the gate of all the site's email, the log. Each address gets one copy: a subscriber whose address is a member's who
  gets it as a member is left out, and so is one whose address is an account's that unsubscribed or whose email an admin
  stopped (their choice as a member holds), and one that bounced or was marked as spam; the form's count says how many of
  each. A subscriber's copy (`newsletter` mail, `broadcast_recipients/{broadcastId}_s-{subscriberId}`) greets them by the
  name they gave, says they get it because they signed up at the site and confirmed, and carries their own unsubscribe
  link in its text, HTML and headers (RFC 8058). **Subscribers get nothing else**: no weekly digest, no election email.
- **Leaving deletes the address.** A newsletter's unsubscribe link is the members' kind (`/unsubscribe?token=…`,
  `GET|POST /v1/public/unsubscribe/{token}`), which says when it is a subscriber's (`newsletter: true`); unsubscribing
  deletes the record, address and all, so the link stops working. Admin › Email › **Newsletter** shows Membership,
  System and Site Admins how many are on the list, joined in the last 30 days and wait to confirm, and finds one whole
  address at a time (`POST /v1/admin/newsletter/lookup`) to take it off (`…/remove`) for someone who writes in; never
  the list itself.
- **Not ledgered**: an address must be erasable. The copies' records and the email log keep the address as long as
  every email's are (§10.12).

### 10.16 Issue polls and result cards *(added 2026-11-12, the user's decisions)*

Polls of what people think, to draw them to the site and give them something to share: a question of the day ("Should
Congress fund longevity research?") that anyone may answer, signed in or not, member or not, with results they can
share as a card. A poll decides nothing and is kept apart from elections: no roll, no secret ballot, no audit ledger.
Its pages say it is a poll, not an election and not a scientific survey, and point to the party's elections.
`ustp-domain` (`communications/polls.ts`) holds the rules; the api's communications context owns the collections. The
user's choices (2026-11-12): Communications Admins write polls; signed-out answers are held by App Check, one per
browser and a daily number per network address, with no sign-in required; Active members' answers are shown apart;
results go to those who answered and to everyone at the close; totals are kept, the "has answered" marks are deleted
at the close, and nothing is ledgered.

- **Writing.** Communications Admins, under Admin › Communications › Polls, one alone as with news: a question (200
  characters), an optional plain-text description (1,000), 2 to 6 different choices (80 each, given the IDs `c1`…`c6`
  in the order written), up to five hashtags for the share buttons, and when it closes. Drafts are private and are
  saved from the version edited (409 if stale). Publishing opens a poll at once until its closing time, 10 minutes to
  90 days ahead; after that its question and choices never change, since people answered them as they were. An open
  poll can be closed early; any poll can be deleted, which takes its page, counts, marks and share count with it.
- **Pages.** `/polls` lists the open polls, newest first, then the closed ones with how each came out; `/polls/{id}`
  asks the question, a radio button per choice, and after an answer, or once the poll has closed, shows the results: a
  bar per choice for everyone and, beside it, for Active members. Linked from the links over the News, Press and
  suggestions pages; not added to the menu, whose links System Admins choose (§10.5). `/polls` is in the sitemap, and
  both pages are counted in page visits (§10.7).
- **Answering.** One answer each, never changed. Signed out (`POST /v1/polls/{id}/votes`): the route is public but App
  Checked where App Check is enforced, as the suggestions form is (§10.9); the browser sends a random token it made and
  keeps (`ustp-poll-voter` in its local storage); a hidden field people leave empty drops a form filler's answer
  (answered 200 all the same); one browser answers once (409); and one network address, the one `clientAddress` takes
  as page visits do, gives at most `POLL_VOTES_PER_ADDRESS_PER_DAY` (20) answers to one poll in a UTC day (429). That
  is generous, since a household, an office or a phone network shares an address: it stops a script, not a family.
  Addresses are counted under SHA-256 of the poll, a random salt kept with that day (`poll_limits`) and the address,
  and the counts and salt are deleted after the next day. Signed in with an account (`…/member-votes`): one answer per
  account and per browser, no address count, and an Active member's answer (Active when they answered) is also counted
  among members. A determined person can still answer a few times from several browsers and networks, which is why
  the page calls it a poll and not a survey.
- **What is kept.** The counts, for everyone and for Active members, split over ten documents per poll
  (`poll_tallies`, a random one taking each answer) so that many answers at once do not queue on one; and per answer
  only a mark that this browser (a hash of the poll and its token) or this account (a hash of the poll and the account
  ID) has answered (`poll_marks`), never which choice, so nobody, the party included, can tell what anyone answered.
  The browser remembers its own choice, to show "Your answer". The marks matter only while a poll is open: the worker's
  tick deletes a poll's marks once it has closed. Polls and their totals stay until a Communications Admin deletes
  them.
- **Results.** Shown to whoever answered (by their account, or by the token their browser sends in `x-poll-voter`) and
  to everyone once the poll has closed; until then the api sends them to nobody else. Communications Admins see the
  running results, and how often each poll was shared.
- **Result cards and sharing.** A poll's page has share buttons (§10.9; presses counted under `poll-{id}`) and its own
  link preview (§15): while it is open, the question, its choices and when it closes, never the running results; once
  closed, a bar per choice with its share of everyone's answers, the leaders solid (with more than four choices, the
  four with the most answers), and a description saying what most chose, and what Active members chose. The page shows
  that card and offers it to download. **Finished elections** get the same: the results page of an election with
  results, provisional or certified, has share buttons (its status, outcome and turnout, a rehearsal saying so;
  presses there are not counted) and shows its result card (§15, a bar per contest), to download.

### 10.17 Events, partners and the course embed *(added 2026-11-12, the user's decisions)*

*(Group f of the user's plan to draw people to the site: a public Events page for candidate Q&As, debate nights and
events co-hosted with partner groups, and a Partners page offering allied groups the party's courses for their own
sites. The user chose, 2026-11-12: Communications Admins keep both, one publishing alone as with news; each event says
how the public attends, at an outside link, at a place, or in the members' room for Active members only; recordings
are YouTube videos or uploads, as everywhere else (§10.10); a group is named in public only once its consent is
recorded; and the embed is an `<iframe>` snippet, with the public course api (§10.8) for groups that build their own.)*
The site carries no audience of its own: the members' room's call is peer to peer and for Active members (§5.10), so a
public event is a stream or a meeting elsewhere, or a place, and the site holds what is needed to find it, come to it
and watch it afterwards. `ustp-domain` (`communications/events.ts`, `partners.ts`, `course-embed.ts`) holds the rules;
the api's communications context owns the collections (`events.repository`).

- **Events** (`events`). Five kinds: candidate Q&A, debate night, talk, meetup, other. An event has a title (140), a
  summary (300; the list's text, its page's description, and what share buttons, link previews and calendars carry), an
  optional text written as a news post is (10,000, `news-body.ts`), its start and end (kept in UTC, the end after the
  start and at most 14 days on) and its own time zone (any IANA zone; the editor offers the US zones, UTC, London and
  Berlin, and Eastern to start), which its card and calendars use and in which the editor takes its times, whatever the
  admin's own zone. It is attended one of three ways: **online** at a link (an `https://` address of a stream or a
  meeting, with what it is, "YouTube Live"; required), **in person** at a place (its name, required, and address), with
  a link to watch online if it is streamed too, or **in the members' room**, the room's call for Active members, with
  neither link nor place. It may name up to eight speakers, a line each, up to five co-hosts from the partners list
  (400 for any other), up to five hashtags, and its recording (§10.10). Drafts are private; the address
  (`/events/{slug}`) may change until it is first published and is fixed after, so links and calendars keep working.
  **Publishing** needs a summary, is public at once, and is ledgered (`event.published`); changing an event the public
  can see is ledgered with the fields that changed (`event.changed`) and its page says "updated"; **cancelling** one
  that has not ended takes its link off, and its page and every calendar holding it say it is cancelled
  (`event.cancelled`); it can be published again. An event that took place is not cancelled, it is changed. An event
  that was ever published is never deleted; a draft that never was can be. Edits are saved from the version they were
  made from (409 if stale).
- **The Events page** (`/events`) lists what has not ended, soonest first, those on now marked "On now" and cancelled
  ones marked until their time has passed, then what took place, newest first (the last 100), each with "Recording"
  when it has one. **An event's page** (`/events/{slug}`) gives when it is in its own zone, and in the viewer's when that
  differs; where it is (a place with a plain link to a Google Maps search, never a map loaded here); the way in, until
  it is over: the outside link, opened in a new tab, or for a members' room event a button to the room for Active
  members and to Register for everyone else; Add to calendar; the speakers, the co-hosts that are listed, the text, the
  recording (a YouTube one plays only once pressed, §10.10), and share buttons, each press counted as `event-{slug}`
  (§10.9). The link to join is in the api's answer only until the event is over or cancelled. Its link preview and card
  (§15) say what kind of event it is, when (in its own zone), where, and who speaks or co-hosts, "Recording" or "Past
  event" once it is over and "Cancelled" once cancelled.
- **Calendars.** Each event's file, `GET /v1/public/events/{slug}/calendar.ics` (RFC 5545, `inline` so a phone offers to
  add it): its ID as UID, its version as SEQUENCE, so a calendar that holds it takes each change, CONFIRMED or CANCELLED,
  the place and address, the link, or the room as LOCATION, and the summary, the way in and the page as DESCRIPTION.
  The calendar to subscribe to, `GET /v1/public/events/calendar.ics`, holds every published or cancelled event not yet
  over or over in the last 90 days, named after the hub ("… events") and refreshed every six hours; the Events page
  offers it as a `webcal://` link, to Google Calendar (by its `cid`), and to copy. Google Calendar and Outlook.com are
  also offered for one event as plain links to their own forms with the event filled in, as share buttons are: nothing
  of theirs loads here, and nothing is saved until the person saves it there. Drafts are in no calendar.
- **Partners** (`partners`): the allied groups the party co-hosts events with and offers its courses to, kept by
  Communications Admins: a name, what the group does (600; in its own words, if it gave some), its site, and notes for
  the team (2,000, never shown in public). A group is **named in public only once its consent is recorded**: who at the
  group agreed and as what ("Jo Smith, chair"), how ("by email, 10 November"), with the admin and the time, the admin
  ticking that the group agreed. It is then on the Partners page and named on the events it co-hosts; **stop listing
  it** clears the consent and takes it off both at once, as for a group that asks; listing it again needs consent
  recorded again. Until then an event may still name it as a co-host, privately: its page names only listed groups.
  Removing a group from the list leaves its ID on the events it co-hosted, naming no one. Every change is ledgered
  (`partner.changed`: added, updated with its fields, consent recorded, consent withdrawn, removed), but a change to the
  team's notes alone, which is not something the party says.
- **The Partners page** (`/partners`) lists the listed groups by name, each with when it became a partner, its site and
  the events it co-hosts, coming and past; then the course embed, with a course picker, the snippet to copy, a preview
  and its height; then the public course api for groups that build their own, each portrait to keep its credit and
  licence; then how to become a partner, through the suggestions form with "Events and outreach" chosen
  (`/suggest?topic=events`).
- **The course embed** (`/embed/courses`, `/embed/course/{courseId}`; Firebase Hosting rewrites `/embed/**` to the api)
  is a page of its own, not the web app: no sign-in, no cookies, no analytics, and nothing read but the published course
  it shows (or the published courses of the map, each opening in the frame), given in the page as JSON in a data block
  (every `<` escaped) that one small script draws as text nodes, never as markup. A course's embed has its lessons
  (each opened in turn, with its video and text), their quizzes checked in the page from the course file's answers,
  with the explanations and the pass mark (80%), and the futurist profiles with their portraits and credits; its links
  leave the frame (a new tab), the course's own page here among them, where the certificate is earned. Its
  Content-Security-Policy names that one script and style by their hashes and allows only this site's videos, https
  images (the portraits, uploaded here or open-licence images elsewhere, as the course page shows them), YouTube's
  privacy-enhanced player once a viewer presses play, no forms and no other requests; it says `frame-ancestors *`, the
  one page any site may frame (every other page says `'none'`, §14). Firebase Hosting gives the pages it rewrites to
  the api its own header rules too, in place of the api's (the first release served the embed with the site's
  `frame-ancestors 'none'`), so `firebase.json` has an `/embed/**` rule after the site's with the embed's policy, which
  a test keeps equal to the api's (`EMBED_HEADERS`). It is cached five minutes and says `noindex`; a
  course that is not published is a page saying so, with 404. The snippet (`courseEmbedSnippet`) is an `<iframe>` 720
  pixels tall that scrolls inside, allowing fullscreen and autoplay for the videos, titled with the course's title.
- **Ledger.** `event.published`, `event.changed`, `event.cancelled` and `partner.changed`, each with the Communications
  Admin as actor, in the transaction that makes the change; for Auditors only, like the rest of §10.9. Drafts are not.
- **Not yet.** Partners' logos; RSVPs, reminders or emails about events (the weekly digest, §10.14, could list them);
  a menu link: the menu's links are System Admins' stored settings (§10.5), so the pages are linked from the row of
  links on News, Press and the suggestions form, and a hub link is the admins' to add (§10.6); captions for recordings.

### 10.18 The Discord bot *(added 2026-11-12, the user's decisions)*

The site has news, votes, events, bills and courses, and none of it reached people where they already talk: Discord was
an invite link and an online count on the hub (§10.6). The app now runs the party's own Discord bot, the first of the
"bots run by the app" that §10.9 left for later. The user chose, on 2026-11-12: a **public server with member channels**
for people who link their site account; **an activity feed, slash commands and engagement loops** first, and no AI
assistant; **the bot before Projects** (volunteer projects members join, to be designed as their own section); and that
the bot **names a member only if they opted in**, everyone else counting only in totals. It is built in stages; this
section describes the first three, the activity feed, the slash commands *(added 2026-11-13)* and linking with the
weekly posts *(added 2026-11-14)*, and lists the rest under "Not yet".

- **What it posts.** One card per thing that happened: a title that links to its page on the site, and a line under
  it. News and press releases published; voting opened, voting closing within 24 hours (once, and not for a vote
  shorter than 48 hours), results counted (provisional) and certified; an event published, cancelled, or starting within
  24 hours; a bill the legislative team shows on the Legislation page (§5.14), when it is first shown; a course
  published (once per course). Times are written as Discord's own timestamps, which each reader sees in their time
  zone. Links carry `utm_source=discord`, so the site's count of where visitors come from shows what Discord brings.
- **What it never posts.** Who voted or has not, a member's name (but for those who chose to be named in the Friday
  post, under "Loops"), anything said in the forum (§5.9), the members' room
  (§5.10) or a private message (§10.13), and nothing from a rehearsal election (§10.4). The feed reads the ledger
  through an **allow-list** of entry types (`discordLedgerInterest`, in `packages/domain/src/discord/discord.ts`):
  `news.published`, `election.opened`, `results.computed`, `results.certified`, `event.published`, `event.cancelled`
  and `bills.public_changed` (when first published). Every other type is nothing to Discord, and a test walks every
  ledger type to hold that. Adding to the list is a decision about what leaves the site. Every post is sent with
  `allowed_mentions: {parse: []}`, so a title that says `@everyone` pings nobody.
- **Who sets it.** Communications Admins, under Admin › Communications › Discord: the bot's switch (off until they
  switch it on), the channel for each of the five kinds of post (news, votes, events, legislation, courses; a kind with
  no channel is not posted) and one for the weekly posts and Start here, a test post to each channel, the weekly
  posts' switches and questions, the server and Member role, and the last 20 posts with any Discord refused. Switched on,
  the bot starts from that moment: nothing that happened while it was off is posted. System Admins add the bot's
  token under Admin › API keys, as they do the Anthropic API key (§5.6).
- **The token.** Kept as the only live version of the `discord-bot-token` secret, which Terraform creates empty. The
  api tries a pasted token with Discord (`GET /users/@me`, which must say it is a bot's) and writes it, and cannot read
  it back (`secretVersionManager` only); the worker reads it each tick. No record, ledger entry, log line or answer
  holds it: `discord_settings/token` keeps its last four characters, the bot's name and who added it.
- **How it posts.** A step of the worker's tick (§13), last. It reads `audit_events` from where it left off
  (`discord_state/feed`), then looks for courses published, votes closing and events starting. Each post is first
  recorded as `discord_posts/{what:id}`, created once, so the same thing is never posted twice even if ticks overlap;
  then sent; then marked sent and ledgered. A post Discord refuses for good (no such channel, no permission) is
  recorded as failed and passed over, and shown on the admins' page; when Discord is busy or out of reach the step
  stops and goes on from the same place next tick. At most 10 posts a tick. A post left `sending` (the worker stopped
  between Discord taking it and the record) is not tried again: a missing post is better than a double one.
- **A test post** is queued (`discord_state/test`) for the worker, since the api cannot read the token, and goes within
  a minute whether or not the bot is switched on, as a System Admin's test email does while email is off (§10.12).
- **Slash commands** *(added 2026-11-13)*. `/vote` (votes open now and when each closes), `/events`, `/news`, `/bills`,
  `/courses`, `/join` and `/help`. Each answers with one card: a title linking to the site's page, and up to five
  lines, each a link. The answer is shown **only to the person who ran the command**, with a **Post in channel**
  button under it that posts the same card for everyone (not under `/help`). A command takes no words from the person
  and reads nothing about them: every answer comes from what the site shows anyone (the public routes for news,
  events, bills and courses, and `GET /public/discord/votes`, the votes open now without rehearsals, each already
  public on the ledger). Titles admins wrote are escaped, so they stay plain text, and nothing can mention anyone.
  The list of commands is `DISCORD_COMMANDS` in `packages/domain/src/discord/commands.ts`. The commands work whether
  or not the bot's switch is on: the switch is for what the bot posts by itself.
- **The commands service.** Discord sends each command and button press as a signed HTTPS request and waits three
  seconds, which the api's cold start can miss, so they go to a small service of its own: `apps/discord`
  (`ustp-discord`), the server image's fourth entrypoint, Cloud Run service `discord`, at its `run.app` address
  (`/interactions`; not through Hosting, which would add a hop). Like the MCP server (§3.4) it **holds no credentials**:
  its service account has no role, it reads the site's public api as any visitor does, and keeps what it read for a
  minute. It checks Discord's Ed25519 signature on every request (over the timestamp header and the body as it
  arrived) and answers 401 to anything else; the key it checks with is the application's public key, which it reads
  from `GET /public/discord/app`. If the site has not answered 2.2 seconds after the request arrived, the person is
  told the site is waking up and to try again; the read goes on, so the next try is answered from it.
- **Telling Discord.** Nobody pastes anything into Discord's Developer Portal. A step of the worker's tick, when a
  token is set and the deployment has a commands service (`DISCORD_INTERACTIONS_URL`, set by Terraform to the
  service's address): reads the application from Discord (`GET /applications/@me`: its ID and public key), keeps the
  key in `discord_state/app`, gives Discord the address (`PATCH /applications/@me`; Discord calls the address at once,
  with a good and a bad signature, which is why the key is kept first), and replaces the list of commands
  (`PUT /applications/{id}/commands`). It has work only when the token, the commands or the address are new; a try
  Discord refused is made again after two minutes (the first can find the commands service and the api both starting
  cold when Discord calls), and the Discord admin page says where it stands and why. Telling
  Discord is not ledgered: it follows from the token, whose changes are.
- **Kept awake** *(added 2026-11-13)*. Cloud Run stops the commands service when no request has come for a while, and
  it takes longer to start than the three seconds Discord waits. So the worker's tick, once Discord has the address,
  asks the service for its `/health` every minute: a few cents a month, where an instance kept running
  (`discord_min_instances = 1`) costs dollars. It is a help, not a promise: Cloud Run may stop the service anyway, and
  each release starts a new one; a command that arrives then goes unanswered, and the next ping starts the service.
  A service that does not answer the ping is logged and does not fail the tick.
- **Linking** *(added 2026-11-14)*. A member connects their Discord account on the Account page ("Discord" card), and
  the bot gives them the **Member role** on the party's server while their membership is Active. Before they start, the
  card says what linking gives away: it tells Discord, and everyone on the server, that they are a party member.
  - *The sign-in.* Discord's own (OAuth2 authorization code), asking for `identify` only: who they are there (ID and
    name), not their email, servers or messages. `POST /me/discord/start` makes a one-time word (`state`, kept hashed
    in `discord_link_states`, good once, for ten minutes and for that account) and gives the address at Discord;
    Discord sends the member back to `/account/discord`, which checks the word against the one this tab started with
    and hands the code to `POST /me/discord/link`. The api trades the code for a pass, asks Discord whose it is, and
    gives the pass up (revokes it) at once. It keeps `discord_links/{discordUserId}`: the account, the Discord ID and
    name, and nothing else. Discord's documentation advises against its shorter sign-in that needs no secret, so the
    trade uses the application's **client secret**, which a System Admin adds under Admin › API keys (`discord`,
    secret `app-discord-client-secret`, kept and read by the api as the public-records keys are, §5.6; it is not the
    bot's token, which the api cannot read). The redirect address `{site}/account/discord` must be listed under
    OAuth2 › Redirects in Discord's Developer Portal: the one thing set there by hand.
  - *One to one.* A Discord account links to one site account and a site account to one Discord account (409
    otherwise). Any account with a member record may link; only an Active member gets the role.
  - *The role.* Communications Admins save the server's ID and the Member role's ID. A step of the worker's tick
    looks at each link when it is made or ended and again every hour (every two minutes for a new link's first hour,
    while the person may not have joined the server yet): Active and linked gets the role; a membership that lapses,
    is suspended or resigned loses it within the hour; so does a member who unlinks, or whose account is deleted
    (within a few minutes). A role held is given again once a day, since someone who left the server and came back
    lost it. The bot needs Manage Roles, and its own role above the Member role; when Discord refuses, the admins'
    page says how many links wait and why, never who. At most 20 links a tick. It works whether or not the bot's
    switch is on. When the admins save another server or role, every link is looked at at once and given the new
    one; the old role is not chased: its holders keep it until an admin removes it in Discord.
  - *Unlinking and deletion.* The record loses its account, name and choice at once and stays, with the Discord ID
    alone, until the worker has taken the role away; then it is deleted (after seven days anyway, if Discord keeps
    refusing).
  - *`/link`* in Discord answers with the Account page's address. The commands service still holds no credentials
    and learns nothing of who ran it.
- **Loops** *(added 2026-11-14)*. Three weekly posts, each with a switch of its own (all off at first), to one more
  channel, "Weekly posts and Start here". Each goes on its day from 16:00 UTC, once, only while the bot is switched
  on, and is not made late; a week with nothing to say gets none.
  - *Monday, the week on the site*: what the weekly digest email says (§10.14) as links: votes open now, and news
    posts and courses published in the last seven days.
  - *Wednesday, the question of the week*: Communications Admins keep a queue of questions, each with two to ten
    answers (Discord's limits: 300 characters a question, 55 an answer); the oldest waiting one is posted as a
    **Discord poll**, one choice, open a week. People answer in Discord, and the site never learns who chose what.
    The bot needs Send Polls.
  - *Friday, what members did*: how many people's applications were approved and how many courses were finished that
    week. It **names only members who ticked "Celebrate my milestones on Discord"** on their Account page (off unless
    ticked; it needs a link), as a Discord mention that notifies nobody: new members by name, and who finished which
    course. Nothing about votes, ever: who voted is never said, and turnout is on the results.
  - *Start here*: a message saying how to join, how to link an account and where the open votes are. A
    Communications Admin posts it; the bot pins it (it needs Pin Messages) and, asked again, changes the same message
    in place. It goes whether or not the bot is switched on, as a test post does. Topic roles (longevity, AI policy
    and so on) are Discord's own Onboarding, set up in Discord: no code.
- **The deployment's switch.** `DISCORD`: `live` (the default outside the emulators), `stub` (emulators only: posts are
  recorded in `discord_outbox`) or `off`. Live does nothing until an admin switches the bot on and a token is added.
  Posts need the site's own address (`WEB_ORIGIN`) for their links.
- **Hosting.** Google Cloud Run, with everything else (§15), rather than a second cloud. The bot keeps no connection
  open to Discord: posting is plain HTTPS from the worker, and the slash commands arrive as HTTPS requests, so
  nothing runs between ticks and requests. The price is that the bot cannot see who joins the server or read what is
  said there, which it should not do anyway.
- **Ledger.** `discord.settings_changed` (each setting that changed, with its old and new value), by the Communications
  Admin; `discord.token_changed` (added or removed, never the token), by the System Admin; `discord.posted` (what it
  was about, the channel and Discord's message ID), by `system`; `discord.linked` and `discord.unlinked`, by the member,
  without the Discord ID. For Auditors only, like the rest of §10.9. A test post, the Start here message's changes and
  role changes are not ledgered: the roles follow from the membership and the link, whose changes are.
- **Not yet.** *More commands*: `/rep` (who represents a ZIP code: the public lookup is limited per caller's address,
  and every Discord user would share this service's) and `/scorecard`. *Tried against Discord itself*: linking, the
  role, the polls and the pin were built against Discord's documentation and a stand-in. *Noticing at once* when a
  member joins the server or a membership changes (the bot keeps no connection open, so it looks hourly). Each event
  also as a Discord scheduled event; turnout
  milestones from the public count; candidacies approved and offices filled. *Projects*: volunteer projects with open
  tasks, their "help wanted" posts and `/projects`, once Projects has its own section.

## 11. Data model (Firestore `(default)` database)

Firestore Native mode has no namespaces. The spec's two namespaces are **module boundaries in code**: each bounded
context (§3.3) owns its collections through its own repositories, and other contexts go through the port it publishes.
Physically, registration collections are top-level and election data lives under each election.

| Path | Key | Mutability | Notes |
|---|---|---|---|
| **registration** | | | |
| `accounts/{accountId}` | UUIDv7 | mutable; deleted only as §4 says | display name, primary email, state; `preferences` (the daily quote and joke, §4.1); for a member a Membership Admin added, `addedAt`, `addedBy` and `claimedAt` (null until their first sign-in, §5.13) |
| `account_identities/{uid}` | Identity Platform uid | create/delete | → `accountId`, provider, linkedAt |
| `account_factors/{accountId}/factors/{factorId}` | | mutable | mirror of MFA enrollment, no secrets |
| `sign_in_methods/{method}` | provider ID | mutable | enabled flag (auth switches) |
| `mfa_policy/current` | `current` | replaced whole, by one System Admin | membersRequired (off by default), version, updatedAt, updatedBy (§4) *(added)* |
| `members/{accountId}` | accountId | mutable | current status, legal and preferred name, country (absent: the US), state (US) or region (elsewhere), city + ZIP code or postcode + phone, email consents, the two membership answers (`usVoteEligible`, giving the class, and `agreesWithCoreIdeals`), bylaws version, memberSince; details change only as §5.2 says |
| `member_status_history/{id}` | auto | append-only | from, to, reason, actor, ledger seq |
| `applications/{applicationId}` | auto | status only | answers (incl. date of birth, null when the form does not ask it, attestations and the two membership questions, §5.2), bylaws version + hash (both null while none are in force, §5.2), registration form version, and whose referral link the applicant came by (`referredBy`, §5.18) |
| `registration_form/current` | `current` | replaced whole, by one Membership Admin | the registration form's wording: the page's heading, intro, both questions and their help, Core Ideals heading and list, bonus link, each field's setting (`fields`: required, optional or hidden), version, updatedAt, updatedBy (§5.2) *(added)* |
| `registration_form_versions/{version}` | version | immutable | each saved version of that wording (§5.2) *(added)* |
| `first_steps/current` | `current` | replaced whole, by one Membership Admin | the getting started list: each step's id, words, explanation, link and how it is ticked, in order; version, updatedAt, updatedBy (§5.16) *(added 2026-11-12)* |
| `first_step_ticks/{accountId}` | accountId | replaced whole, by the member | the ids of the steps on that list the member ticked themselves, updatedAt (§5.16) *(added 2026-11-12)* |
| `bylaws_versions/{version}` | version | immutable | text, content hash *(added)*; `adoptedIn` when an election's amendments gave it (§6.6); blank text clears the bylaws, so none are in force (§5.2) |
| `bylaws_checks/{checkId}` | UUIDv7 | queued → running → done / failed | draft text and hash, scope and changed lines, requester, findings, references used, model, token usage (§5.4) *(added)* |
| `bylaws_check_references/{id}` | reference ID | replaced daily | cached text of a party page, URL, read and modified times, SHA-256 (§5.4) *(added)* |
| `profile_photos/{photoId}` | auto | status only | storage path, status |
| `photo_checks/{checkId}` | auto | immutable | Vision signals, verdict |
| `positions/{positionId}` | slug | Membership or Election Admin, at once | title, description, seats, term months, approval if any (§6.4) |
| `area_contacts/{contactId}` | UUIDv7 | a Communications Admin | an office holder or candidate the Your area page lists besides public records: role, office and title, the Census district, name, party, email, contact form, website, election day, version (§5.12) |
| `race_records/{state}` · `race_records/US` | the state's code, or `US` for the presidency | the api, as it reads the public records | what the public records said about a state's federal races (or the presidency's), for every api instance to share: the election year, when they were read and are read again, the people (as the Your area page lists them, without profiles), the seats not up, each record's state, and the IDs of the people with a page of their own; public records only, overwritten (§5.17) |
| `email_templates/current` | fixed | a Membership or Communications Admin | the emails members send from the Your area page, in the order they are offered: each template's ID, name, offices, audience, subject, body with its placeholders and version; absent until first changed, when the ready-made ones apply (§5.12) |
| `candidacies/{candidacyId}` | UUIDv7 | the member (declare, change, withdraw), a Membership Admin (decide, take down) | status, the published and the proposed version (office, ballot title, the Census district with its point and vintage, election day and kind, ballot label, platform, website), the decline note, `public`, version (§5.8) |
| `position_terms/{termId}` | auto | created by certification or an approved appointment; ended two-person | holder, `basis` (election or appointment), contest and results hash or the appointment's approval and reason, start/end, status |
| `teams/{teamId}` | slug | saved whole from the version edited (a lead: all but the name); archived, never deleted | name, description, join policy, join question, size limit, members' link, colour, symbol, archived, version, created and updated by and at (§5.7) *(added)* |
| `team_members/{teamId}_{accountId}` | team and account | created, role changed, deleted | role (`lead`/`member`), joinedAt, addedBy (§5.7) *(added)* |
| `team_requests/{teamId}_{accountId}` | team and account | pending → approved / declined / withdrawn; replaced by the next request | message, the team's question and the answer, askedAt, decidedAt, decidedBy, note (§5.7) *(added)* |
| `referral_codes/{code}` | the code | made once; deleted with its account | whose referral link it is, when it was made (§5.18) *(added 2026-11-12)* |
| `referral_links/{accountId}` | account ID | made once; deleted with its account | the member's code (§5.18) *(added 2026-11-12)* |
| `bill_settings/current` | `current` | replaced whole, by one System Admin | teamIds (the teams that have the Bills tool), version, updatedAt, updatedBy (§5.14) *(added)* |
| `bill_watch/{congress}-{type}-{number}` | the bill | mutable; deleted with its notes | the shared watchlist: the bill's number, title, sponsor, status, latest action as last read and checkedAt, tags, addedAt, addedBy, updatedAt, updatedBy, version (§5.14) *(added)* |
| `bill_notes/{noteId}` | UUIDv7 | edited or deleted by its author; deleted by a System Admin or with its bill | billId, text, author, createdAt, editedAt (§5.14) *(added)* |
| `bill_public/{congress}-{type}-{number}` | the bill | the team's fields replaced whole from the version edited; the copied fields written by the worker alone; deleted when taken off | the public Legislation page's bill: topic, summary, positions by roll call ID, a copy of Congress.gov's title, sponsor, cosponsors, introduced date, policy area, status, laws, latest action, newest 25 actions, newest CRS summary and roll calls, checkedAt, nextCheckAt, refreshFailedAt, publishedAt/By, updatedAt/By, version (§5.14) *(added)* |
| `bill_roll_calls/{chamber}-{congress}-{session}-{roll}` | the roll call | written once when read; deleted with the last public bill that has it | chamber, congress, session, roll, date, question, result, votes (memberId, name, party, state, district, vote), sourceUrl, fetchedAt (§5.14) *(added)* |
| `forum_posts/{postId}` | UUIDv7 | edited by its author; removed/restored, locked, pinned by Membership Admins; deleted by its author (title and text erased) | kind (`discussion`/`proposal`), title, body, authorId, up, down, score, hot, comments, lastCommentAt, pinned, lock, state, removal, feeds (the lists it is in), ballots it was put on (§5.9) *(added)* |
| `forum_comments/{commentId}` | UUIDv7 | edited or deleted by its author; removed/restored by Membership Admins | postId, parentId, depth, body, authorId, up, down, score, state, removal (§5.9) *(added)* |
| `forum_votes/{kind}_{targetId}_{accountId}` | target and account | set, changed, deleted | targetKind, targetId, postId, accountId, value (±1), at; never shown to anyone but the voter (§5.9) *(added)* |
| `forum_reports/{kind}_{targetId}_{accountId}` | target and account | open → dismissed / actioned; replaced by the member's next report of it | reason, note, at, decidedAt, decidedBy; who reported is never shown (§5.9) *(added)* |
| `room_consents/{accountId}` | account | set on accepting the terms; withdrawn by `/leave-room`; set again on coming back | termsVersion, termsHash, acceptedAt, withdrawnAt; each change ledgered `room.consent_changed` (§5.10) *(added)* |
| `room_messages/{messageId}` | UUIDv7 | posted; deleted by its author or a Membership Admin (text erased); deleted by the tick 90 days on | seq (the feed number of its last change), kind (`member`/`assistant`/`notice`), authorId (for a joke, who asked), body, ask, joke, replyTo, sources, cites (an answer's source IDs), ref, up, down, score, reactions (how many gave each), deletedAt, deletedBy, expireAt; members' messages carry `embedding` (768-dimension vector) and `embedModel` (§5.10) *(added)* |
| `room_reactions/{messageId}_{accountId}` | message and account | set, changed; deleted once it holds no vote or reaction, with its message's text, and by the tick 90 days on | messageId, accountId, vote (±1, 0 for none), reactions (of `ROOM_REACTIONS`), at, expireAt (its message's); never shown to anyone but the member (§5.10) *(added)* |
| `room_memory/{itemId}` | UUIDv7 | decisions kept until forgotten; action items open ↔ done, deleted 90 days after done; forgotten for good | kind (`decision`/`action`), text, createdBy, createdAt, updatedAt, seq; a decision's messageId and quote; an action item's ownerId, due, status, doneAt, expireAt; `embedding`, `embedModel` (§5.10) *(added)* |
| `room_jobs/{jobId}` | UUIDv7 | queued → running → done / failed / cancelled; deleted a day after it finishes | questionId, askedBy, question, startedAt, finishedAt, answerId, error (§5.10) *(added)* |
| `room_state/feed` | fixed | each change to the room | seq, memorySeq, peopleSeq, voiceSeq, jokes (how many told), assistantOn, switchedAt, switchedBy, pending (the questions waiting), open, openChangedAt, openChangedBy, serverOn, serverChangedAt, serverChangedBy (§5.10) *(added)* |
| `room_state/door` | fixed | an admin saves the door's words | revision, intro, terms (version, text, hash), introChangedAt, introChangedBy, termsChangedAt, termsChangedBy; absent until the first save, when the door shows version 1 (`ROOM_TERMS`); each save ledgered `room.door_changed` (§5.10) *(added)* |
| `room_voice/{accountId}` | account | set on joining the call; touched every 20 s; deleted on leaving, `/leave-room` or a minute's silence | sessionId (the page in the call), joinedAt, seenAt, muted, actions (the last minute's, for the rate limit) (§5.10) *(added)* |
| `room_signals/{signalId}` | UUIDv7 | written once; deleted by the tick 5 minutes on | seq, from, fromSession, to, toSession, kind (`offer`/`answer`), sdp (with the sender's network addresses), createdAt, expireAt (§5.10) *(added)* |
| `eligibility_snapshots/{snapshotId}` | auto | immutable once approved; deleted with its election (§6.1) | criteria (`testVotersOnly` on a rehearsal roll, §6.3), count, Merkle root, signature |
| **voting** | | | |
| `elections/{electionId}` | UUIDv7 | state transitions; deleted with everything under it if cancelled with no ballot cast (§6.1) | definition, definitionHash, seed commitment, k; `amendsBylaws` once scheduled (§6.6) |
| `elections/{id}/contests/{contestId}` | slug | frozen at schedule | contest spec (`ustp-tally` type) |
| `elections/{id}/candidates/{candidateId}` | slug | frozen at schedule | contestId, display data, optional accountId (an Active member's when added, §6.5) |
| `elections/{id}/roll_entries/{accountId}` | accountId | not written: the roll is its snapshot's `accountIds` (§6.3, §17) | snapshotId |
| `elections/{id}/participation/{accountId}` | accountId | create-only | castAt; open mode: parts |
| `elections/{id}/ballot_pool/{randomId}` | random | create, delete by sealer | ciphertext only |
| `elections/{id}/sealed_blocks/{index}` | zero-padded integer | immutable | parts by contest, Merkle root, `sealedHash`, sorted commitments, ledger seq |
| `proposal_snapshots/{snapshotId}` | auto | immutable | text, content hash, source; `amendment` for a bylaws amendment (§6.6) |
| `proposal_reviews/{reviewId}` | auto | immutable | decision, reviewer |
| `results/{electionId}` | electionId | provisional → certified | bundle, hash, signature, ledger seq |
| `consistency_checks/{electionId}_{accountId}` | election and account | queued → running → done / failed; asked for again only after a failure; deleted with its election | view (ballot or editor), definition hash, the questions as read and their SHA-256, the documents compared with, bylaws version, requester, findings, references used, model, token usage; never a vote (§5.5) *(added)* |
| `consistency_documents/{electionId}` | election | set by an Election Admin while the election is a draft; absent means all four; deleted with its election | the documents the election's consistency checks compare with, updatedAt, updatedBy (§5.5) *(added)* |
| `election_checks/{checkId}` | UUIDv7 | queued → running → done / failed; deleted with its election | election, requester, what was compared (`basis`: definition hash, bylaws version and hash, offices hash), findings, quoted bylaws lines, summary, model, token usage (§6.9) *(added)* |
| **notifications** | | | |
| `notices/{electionId}_{kind}` | election and kind (`voting_open`, `closing_soon`, `voted`) | preparing → sending → done, a round at a time (vote confirmations: sending from the first ballot until a look after the close); deleted with its election | delivery (`mail`/`outbox`), rehearsal, number of recipients, round, who started the round (§6.8) *(added)* |
| `notices/{id}/recipients/{accountId}` | accountId | status per send | pending → sending → sent → delivered / complained / bounced, or failed / skipped; round, attempts, claim time, provider message ID, outcome code; never the address *(added)* |
| `notice_settings/current` | — | saved whole, versioned | the System Admins' settings for the election emails: each on or off, reminder lead time, contact, subject and opening; and the welcome and test emails each on or off (§6.8) *(added)* |
| `notice_outbox/{id}` | auto | create; deleted with its election | a message recorded instead of mailed: emulators, and rehearsals in testing mode (§6.8) *(added)* |
| `notice_receipts/{receiptId}` | auto | create; deleted with its election | one per send of election email, to the roll or a test: election, kind, test or not, notice and round, delivery, who started it, when, people handled, accepted / failed / skipped, the mail service's message IDs; never an address or a body (§6.8) *(added)* |
| `welcome_emails/{accountId}` | accountId | pending → sending → done; started over when asked again; deleted with the account | the latest welcome email to a member a Membership Admin added, where mail is sent: who asked, when, outcome code, provider message ID; never the address (§5.13) *(added)* |
| `notice_verifications/{receiptId}` | the send's receipt | pending → ok / short, once, 30 minutes after the send; deleted with its election | each send to a roll checked against its delivery reports: election, kind, notice, round, when it finished and is due, messages, delivered, marked as spam, delayed, bounced, rejected, no report; never who (§6.8) *(added)* |
| `notice_tests/{testId}` | auto | pending → sending → done; deleted with its election | an Election Admin's test email to themselves: kind, who asked, the account it goes to (theirs), when, outcome code, receipt, what SES reported of it; never the address (§6.8) *(added)* |
| `mail_messages/{messageId}` | SES message ID | its status moves on with each delivery report; TTL 180 days after sending; deleted with its account or election | each message SES took: account, kind, what it belongs to, election, sender (`app` or `identity_platform`), who caused it (an account, `system`, or null for Identity Platform's and older records; §10.12), delivery, status (sent / delayed / delivered / bounced / complained / rejected), when each happened, bounce type and subtype, whether it counts toward the rates, the address it went to (since 2026-11-09, §10.12); never the subject or body (§6.8) *(added)* |
| `mail_suppressions/{addressKey}` | SHA-256 of the address | create, renewed by each report; TTL a year after the last; deleted with the account it was found through | an address not to mail: bounced for good or marked as spam, since when, the message that started it, the account if known; never the address (§6.8) *(added)* |
| `mail_requests/{requestId}` | auto | pending → sending → done; TTL 30 days; deleted with its account | a member's request for a test email to themselves, or to try their address again, or a System Admin's test: kind, when, outcome code, the message's ID; never the address (§10.12) *(added)* |
| `broadcasts/{broadcastId}` | auto | (awaiting_approval →) preparing → sending → done, or cancelled, or rejected | an email an admin wrote to members: subject, body, the audience, who it came to when prepared, by whom and when, and with approval switched on who approved or rejected it, when and why (§10.12) *(added 2026-11-07; approval 2026-11-08)* |
| `broadcast_recipients/{broadcastId}_{accountId}` | composite | pending → sending → sent, skipped or failed; TTL 180 days; deleted with its account | one member's copy: status, outcome code, the message's ID; never the address (§10.12) *(added 2026-11-07)*; a newsletter subscriber's is `…_s-{subscriberId}`, with `subscriberId` and no account (§10.15) *(added 2026-11-12)* |
| `newsletter_subscribers/{subscriberId}` | UUIDv7 | pending (TTL 7 days after it was last asked for) → confirmed; deleted when its owner unsubscribes or an admin takes it off | an address on the newsletter's list: the address and its key, the name given, when signed up, asked for and confirmed, whether a confirmation waits, the hash of the latest confirmation link's token, the unsubscribe link's token (§10.15) *(added 2026-11-12)* |
| `newsletter_limits/{YYYY-MM-DD}` | UTC day | counters; deleted the day after next | a random salt, the day's total, a count per hashed sender; no address (§10.15) *(added 2026-11-12)* |
| `app_notifications/{id}` | hash of kind, thing and account | unread → read; another event adds to an unread one; TTL 90 days after it last changed; deleted with its account | one account's notification: kind (`message`, `message_report`, `broadcast_approval`, `broadcast_decided`, the membership team's, and an application's: `application_received`, `application_approved`, `application_rejected`, `application_waiting`, §5.2), one line, the path it leads to, what it is about, how many times, read, more to say in its own email for the kinds always emailed, whether the email step has looked at it and when it went by email (§10.13) *(added 2026-11-08)* |
| `inbox_preferences/{accountId}` | account ID | changed by the member; deleted with the account | how they have notifications by email (off, each, daily, weekly), when the next digest is due and when the last went (§10.13) *(added 2026-11-08)* |
| `member_threads/{a}_{b}` | the two account IDs in order | written with each message; TTL a year after the last; deleted with either account | a conversation between two members: who started it, its last message's start and time, each one's unread count (§10.13) *(added 2026-11-08)* |
| `member_messages/{messageId}` | random | written once (marked when reported); TTL a year; deleted with either account | one message: conversation, from, to, plain text, when, whether its recipient reported it (§10.13) *(added 2026-11-08)* |
| `member_blocks/{blocker}_{blocked}` | the two account IDs | made and deleted by the one who blocked; deleted with either account | one member gets no messages from another (§10.13) *(added 2026-11-08)* |
| `message_reports/{reportId}` | random | open → closed with a note; TTL a year; deleted with either account | a reported message: a copy of it, who wrote it, who reported it and why, who closed it (§10.13) *(added 2026-11-08)* |
| `membership_threads/{threadId}` | random | written with each message, status change and assignment; TTL two years after the last message; deleted with the member's account | a conversation between the membership team and one member: subject, status (open, answered, closed), who has it, who started it, its last message's start and time, the member's unread count and when they last read it (§10.13) *(added 2026-11-08)* |
| `membership_messages/{messageId}` | random | written once (its email's outcome added); TTL with its conversation; deleted with the member's account | one message or note: who wrote it for which side, plain text, when, and for a team message whether its email went and why not (§10.13) *(added 2026-11-08)* |
| `mail_preferences/{accountId}` | accountId | made with the account's first email, unsubscribing or stop; deleted with its account | the unsubscribe link's token, when the member unsubscribed, and when and by which admin their email was stopped (§10.12) *(added 2026-11-06)* |
| `mail_health/{current\|request\|run}` | fixed | replaced by each run | the email setup check's last run (each check's status, detail and fix, the probe), a System Admin's request for a run, and the claim on a run (§10.12) *(added)* |
| **audit & admin** | | | |
| `audit_events/{seq}` | zero-padded integer | append-only | ledger entries |
| `ledger_head/main` | — | updated per append | seq, hash *(added)* |
| `blocks/{index}` | zero-padded integer | immutable | ledger blocks, hash, signature |
| `anchors/{index}` | zero-padded integer | immutable | GCS URI, generation |
| `signing_keys/{keyId}` | hash of key version | immutable | key version, public key PEM *(added)* |
| `role_assignments/{accountId}_{role}` | composite | grant/revoke | grantedBy (approvedBy, approvalId only for two-person grants made before §10.2's change) |
| `approval_requests/{id}` | auto | status only (an expired one stays `pending`, §10.2); pending ones go with a deleted election | two-person requests *(added)* |
| `testing_personas/{accountId}` | accountId | immutable; a voter's deleted with its account (§10.4) | kind, label, number, createdBy; testing mode only (§10.4) *(added)* |
| `anthropic_key/current` | `current` | replaced by each key a System Admin adds; deleted when the key is removed | who added the key in use and when, its Secret Manager version and last four characters; never the key, which only Secret Manager holds (§5.6) *(added)* |
| `api_keys/{name}` | `fec`, `openstates`, `civic`, `congress` | replaced by each key a System Admin adds; deleted when it is removed | the same for a public-records service's key added in the app; never the key (§5.6) *(added)* |
| `navigation/current` | `current` | replaced whole, by one System Admin | menu links and admin sections per membership state and role, start pages, version, updatedAt, updatedBy (§10.5) *(added)* |
| `home_quote/current` | `current` | replaced whole, by one System Admin | the voting home's quote: shown, text, attribution, source, version, updatedAt, updatedBy (§10.5) *(added)* |
| `hub/current` | `current` | replaced whole, by one System Admin | the link hub: profile, Discord card, sections and links, version, updatedAt, updatedBy (§10.6) *(added)* |
| `hub_logos/{sha256}` | hash of the stored image | immutable | an uploaded logo as a 256px WebP, uploadedAt, uploadedBy (§10.6) *(added)* |
| `hub_covers/{sha256}` | hash of the stored image | immutable | an uploaded cover banner as a 1120×374 WebP, uploadedAt, uploadedBy (§10.6) *(added)* |
| `hub_backgrounds/{sha256}` | hash of the stored image | immutable | an uploaded page background as a WebP at most 2560px wide, uploadedAt, uploadedBy (§10.6) *(added)* |
| `hub_clicks/{target}` | `link-{id}` or `discord` | counters only | total, and a count per UTC day; nothing about who clicked (§10.6) *(added)* |
| `course_images/{sha256}` | hash of the stored image | immutable | a portrait uploaded by a Course Administrator as a WebP of at most 800px, its size, courseId, uploadedAt, uploadedBy (§10.8) *(added)* |
| `videos/{videoId}` | UUIDv7 | received and ready change as parts arrive, then immutable | a video uploaded for a lesson, news, the press kit or the hub: its place (and course), type (MP4 or WebM), size, parts, how many are stored, ready, the file name it downloads as, uploadedAt, uploadedBy; the bytes are in the videos bucket, a part per object (§10.10) *(added)* |
| `courses/{courseId}` | made from the title when added | the draft's title and summary, status and versions change with editing and publishing; hidden is switched by Course Admins; deleted only if never published | courseId, title, summary, status, version, publishedVersion, prerequisites (course IDs), position (row and column, or null for off the map), placedAt, placedBy, hidden, hiddenChangedAt, hiddenChangedBy, createdAt, updatedAt, updatedBy; records from before the map have no prerequisites or position (read as none and off it), and those from before the hide switch no hidden (read as shown) (§10.8) *(added)* |
| `course_seeds/{seed}` | `course-map-2026-10`, `course-content-2026-11`, `course-party-2026-11`, `course-combine-2026-11` | created once | that the party's map courses, its curriculum, its own courses were added, or the courses combined, and when (§10.8) *(added)* |
| `course_threads/{courseId}_{accountId}` | course and learner | switched by Course Admins; read times updated on reading | messaging on or off, switchedAt, switchedBy, when each side last wrote and last read (§10.8) *(added)* |
| `course_messages/{messageId}` | UUIDv7 | immutable | threadId, courseId, accountId (the learner), from (learner or instructor), authorId, authorName, body, sentAt; authorId never leaves the api (§10.8) *(added)* |
| `sign_ins/{uid}_{authTime}` | the login and its `auth_time` | created once; deleted by TTL | uid, accountId, email, provider, mfa, signedInAt, seenAt, ip, forwardedFor, userAgent, expireAt (180 days on; §10.7) *(added)* |
| `site_analytics/current` | `current` | replaced whole, by one System Admin | measurementId (null: off), version, updatedAt, updatedBy (§10.7) *(added)* |
| `page_hits/{page}` | a tracked page's ID (`TRACKED_PAGES`) | counters only | total, days and signedIn (a count per UTC day); nothing about who (§10.7) *(added)* |
| `page_visits/{visitId}` | UUIDv7 | created once; deleted by TTL | accountId, page, path, at, expireAt (180 days on; §10.7) *(added)* |
| `visit_sources/{day}_{hash}` | UTC day and a hash of page and source | counters only | arrivals that day at a page with one referring host, set of campaign tags and referral flag; nothing about who (§10.7) *(added 2026-11-12)* |
| `news_posts/{postId}` | UUIDv7 | draft → published ⇄ withdrawn; a draft never published may be deleted | kind, slug (fixed once published), title, summary, body (plain text), dateline, hashtags, status, version, created/updated/published/edited/withdrawn by and at (§10.9) *(added)* |
| `press_kit/current` | singleton | saved whole from the version edited | about, contact (name, office, email, phone, note), facts, assets (file ID, title, description), version, updatedAt/By (§10.9) *(added)* |
| `press_assets/{sha256}` | hash of the stored bytes | write-once | the file (PNG or JPEG re-encoded, or a PDF as sent; at most 900 KB), contentType, bytes, width, height, fileName, uploadedAt/By (§10.9) *(added)* |
| `share_posts/{shareId}` | UUIDv7 | draft → published → archived; a draft may be deleted | title, text, url, hashtags, note, until, status, version, created/updated/published by and at (§10.9) *(added)* |
| `share_counts/{item}` | `news-{slug}`, `kit-{shareId}` or `event-{slug}` | counters only | total, a count per site, first and last press; nothing about who (§10.9) *(added)* |
| `calendar_items/{itemId}` | UUIDv7 | planned ⇄ posted / skipped; may be deleted | site, account, scheduledFor (UTC), text, url, assignee, notes, postedUrl/At/By, version, created/updated by and at (§10.9) *(added)* |
| `suggestions/{suggestionId}` | UUIDv7 | new → read / answered / archived / spam; deleted a year after it arrived, or sooner by a Communications Admin | topic, message, name and email (only with consent), receivedAt, flagged (many links), note, handledAt/By (§10.9) *(added)* |
| `suggestion_limits/{YYYY-MM-DD}` | UTC day | counters; deleted the day after next | a random salt, the day's total, a count per hashed sender; no address (§10.9) *(added)* |
| `polls/{pollId}` | UUIDv7 | draft → published (open until its closing time, or closed early); may be deleted | question, description, choices (`c1`…`c6` and labels), hashtags, status, version, closesAt, created/updated/published/closed by and at, marksCleared; not ledgered (§10.16) *(added)* |
| `poll_tallies/{pollId}_{shard}` | poll and shard 0–9 | counters only; deleted with the poll | pollId, shard, everyone and members (a count per choice) (§10.16) *(added)* |
| `poll_marks/{pollId}_{a\|b}{hash}` | poll and a hash of the poll with the account ID (`a`) or the browser's token (`b`) | created once; deleted when the poll closes | pollId only, never the choice (§10.16) *(added)* |
| `poll_limits/{YYYY-MM-DD}` | UTC day | created once; deleted the day after next | the day's random salt for counting addresses (§10.16) *(added)* |
| `poll_address_counts/{day}_{pollId}_{hash}` | day, poll and a salted hash of the address | counters; deleted the day after next | day, pollId, count; no address (§10.16) *(added)* |
| `bots/{botId}` | UUIDv7 | added, changed, checked, removed | name, site, handle, url, purpose, operator, runsOn, status, public, notes, checkedAt/By, version, created/updated by and at; never a token (§10.9) *(added)* |
| `discord_settings/current` | fixed | saved by a Communications Admin | enabled, channels (a Discord channel ID or null for each of news, votes, events, legislation, courses, community), guildId, memberRoleId, loops (digest, question, members), version, updatedAt/By (§10.18) *(added 2026-11-12)* |
| `discord_settings/token` | fixed | set when a System Admin adds the bot's token, deleted when they remove it | version (the Secret Manager version), hint (last four characters), botName, addedAt, addedBy, addedByName; never the token (§10.18) |
| `discord_state/feed` | fixed | set when the bot is switched on, moved on by the worker | seq (the last ledger entry read), since (courses published from then are still to post) (§10.18) |
| `discord_state/app` | fixed | set by the worker when it tells Discord of the commands | tokenVersion, fingerprint (the commands and the address it was done for), applicationId, publicKey, endpointSet, registered, problem, triedAt (§10.18) |
| `discord_state/test` | fixed | set by a Communications Admin's test post, finished by the worker | kind, channelId, requestedBy/At, status (waiting, sent, failed), problem, doneAt (§10.18) |
| `discord_posts/{what:id}` | what happened and to what | created once by the worker before it posts, then marked | kind, ref, title, text, url, status (sending, sent, failed), channelId, messageId, problem, createdAt, sentAt (§10.18) |
| `discord_links/{discordUserId}` | the Discord account | created when a member links; changed by the member (celebrate) and the worker (the role); deleted once unlinked and the role is taken away | accountId (null once unlinked or the account is deleted), discordUserId, discordName, celebrate, linkedAt, role (none, given), roleAt, roleProblem, roleCheckAt, unlinkedAt (§10.18) *(added 2026-11-14)* |
| `discord_link_states/{sha256(state)}` | the one-time word, hashed | created when a member starts linking, deleted when they come back | accountId, expiresAt (ten minutes) (§10.18) |
| `discord_questions/{questionId}` | random | added by a Communications Admin, removed while waiting, marked when posted | question, answers, status (waiting, posted), createdAt/By, week, postedAt, messageId (§10.18) |
| `discord_state/loops` · `discord_state/roles` · `discord_state/start_here` | fixed | the worker; a Communications Admin's request | the last week each weekly post was dealt with; the server and role the links were last looked at for; the Start here message: status, channelId, messageId, postedIn, pinned, problem, requestedBy/At, doneAt (§10.18) |
| `events/{eventId}` | UUIDv7 | draft → published ⇄ cancelled (cancelled only before it ends); a draft never published may be deleted | kind, slug (fixed once published), title, summary, body, startsAt/endsAt (UTC), timeZone, attendance (online, in person, members' room), joinUrl, joinLabel, place, address, speakers, partnerIds, hashtags, recording, status, version (the calendars' SEQUENCE), created/updated/published/edited/cancelled by and at (§10.17) *(added)* |
| `partners/{partnerId}` | UUIDv7 | added, changed, consent recorded ⇄ withdrawn, removed | name, description, website, notes (the team's), consent (from, note, recordedAt/By; null until given, the group named in public only while set), version, created/updated by and at (§10.17) *(added)* |

The spec places `role_assignments` and `audit_events` in the voting namespace; they serve both modules, so the
design treats them as a shared audit/admin module. Path constants and document shapes live in `ustp-domain`
(`Collections`; `records.ts`, or a converted context's own, such as `membership/records.ts`) as the single source of
truth. Timestamps are ISO 8601 strings from the server clock:
they sort lexically, survive JSON unchanged and can be JCS-hashed. Member status history is ordered by ledger sequence
number, not time.

## 12. API surface (`/v1`)

Auth legend: **P** public · **M** signed-in member · **V** on the election's roll · role names for admin.
A Site Admin may call every route that names a role other than System Admin alone, whether or not the row lists Site
Admin (§10.1, *added 2026-11-15*), deciding an approval request among them (§10.2).

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /healthz` · `GET /v1/health` | P | liveness: `/healthz` for startup probes; `/v1/health` from outside, since Cloud Run's front end reserves some paths ending in "z". `{status, tally, commit}`, never cached: `commit` is the release's (§15), null outside released images, and every response carries it as `X-Build-Commit` |
| `GET /robots.txt` · `GET /sitemap.xml` | P | for search engines, at the site's root through Hosting (§15): robots.txt opens the site only in prod at its own address; the sitemap lists the public pages, each published bylaws version, each certified result (rehearsals left out), each bill on the public Legislation page, every race page and the people's pages the race records hold (§5.17). Cached an hour by crawlers, not by Hosting |
| `GET /news/{slug}` · `GET /candidates/{id}` · `GET /course/{courseId}` · `GET /course/certificates/{id}` · `GET /results/{id}` · `GET /polls/{id}` · `GET /events/{slug}` · `GET /legislation[/{billId}]` · `GET /scorecard[/{memberId}]` · `GET /races/{state}` · `GET /races/{state}/{district}` · `GET /people/{id}` | P | link previews, at the site's own addresses through Hosting (§15, "Link previews"): the web app's `index.html` with the page's title, description, canonical link and Open Graph and X tags, or as built for a page with nothing public; a certificate's page always `noindex`. Never cached |
| `GET /public/link-cards?path=&v=` | P | a preview page's card image, 1200 × 630 PNG (§15, "Link previews"); 404 for a path with no preview. An hour in browsers, a day at the CDN |
| `GET /me` · `POST /accounts` | M | current account, with where its sign-in needs a second factor; first-sign-in account creation, or the account a Membership Admin added for a verified address (§4, §5.13). Both answer without a second factor where one is required (§4) |
| `POST /me/identities` · `DELETE /me/identities/{uid}` | M | link / unlink a login method |
| `PUT /me/preferences` | M | own display choices: the daily quote and joke on or off (§4.1); not ledgered |
| `GET /bylaws/current` | P | current bylaws version and hash |
| `GET /bylaws` · `GET /bylaws/{version}` | P | every version without its text, newest first; one version in full |
| `GET /sign-in-methods` | P | which sign-in providers are switched on (sign-in buttons) |
| `GET /navigation` | P | who sees which menu link and admin section, and where each starts (§10.5) |
| `GET /home-quote` | P | the voting home's quote: whether it is shown, its words, who said them and the source (§10.5) |
| `GET /site-analytics` | P | the Google Analytics measurement ID, or null while it is off (§10.7) |
| `GET /hub` · `GET /hub/discord` · `GET /hub/logo/{sha256}` · `GET /hub/cover/{sha256}` · `GET /hub/background/{sha256}` | P | the link hub as the page shows it; how many are online in the party's Discord, from Discord's widget, cached five minutes; an uploaded logo, cover banner or page background, cached for good (§10.6) |
| `GET /news` · `GET /news/{slug}` · `GET /news/feed.xml` · `GET /news/feed.json` | P | published posts, newest first; one post, or the notice that it was withdrawn (404 for a draft or nothing); the RSS 2.0 and JSON Feed 1.1 feeds of the 50 latest (§10.9) |
| `GET /press` · `GET /press/assets/{sha256}` | P | the press kit and the public bots; a file the kit lists (404 otherwise), sandboxed, a PDF as an attachment (§10.9) |
| `POST /suggestions` | P, with App Check where enforced | a suggestion (topic, message, optional name and email with consent); 202, also when the trap field drops it; 429 past 5 a sender or 300 a day (§10.9) |
| `GET /public/newsletter` · `POST /public/newsletter` | P, the POST with App Check where enforced | whether the newsletter takes sign-ups now; a sign-up (`email`, optional `name`): 202 whether or not the address was on the list, also when the trap field drops it; 409 while email cannot go; 429 past 5 a sender or 500 a day (§10.15) *(added 2026-11-12)* |
| `GET\|POST /public/newsletter/confirm/{token}` | P | whether a confirmation link's address is confirmed; confirm it (404 for a link that is no one's) (§10.15) *(added 2026-11-12)* |
| `POST /share/clicks` | P | count a share button pressed on a published post, kit post, issue poll or event (`item`, `target`); 204, 404 for anything else (§10.9) |
| `GET /polls` · `GET /polls/{id}` | P | the published issue polls, open ones newest first, then closed ones; one poll (404 for a draft or none); its results only to a browser whose `x-poll-voter` token answered it, or once it has closed (§10.16) |
| `POST /polls/{id}/votes` | P, with App Check where enforced | an answer from someone signed out (`choiceId`, the browser's `voter` token, the trap field); 200 with the results, also when the trap field drops it; 409 if this browser answered or the poll closed, 429 past 20 from one address to a poll in a UTC day (§10.16) |
| `GET /polls/{id}/mine` · `POST /polls/{id}/member-votes` | M | the poll as this account (or browser) answered it; an answer as this account, one per account and browser, also counted among members when they are Active (§10.16) |
| `GET /public/events` · `GET /public/events/{slug}` | P | what has not ended, soonest first (cancelled ones marked), and what took place, newest first; one event, its link to join only until it is over or cancelled, and only its listed co-hosts (404 for a draft or nothing) (§10.17) |
| `GET /public/events/{slug}/calendar.ics` · `GET /public/events/calendar.ics` | P | one event as an iCalendar file; the calendar to subscribe to, every event not over or over in the last 90 days (§10.17) |
| `GET /public/partners` | P | the groups listed with their consent, by name, each with the events it co-hosts, coming and past (§10.17) |
| `GET /embed/courses` · `GET /embed/course/{courseId}` | P | the course embed, at the site's own addresses through Hosting: a page any site may frame, with the published courses or one published course, its quizzes checked in the page; a 404 page for a course not published (§10.17) |
| `POST /hub/clicks/{target}` | P | count a click on a link or the Discord button the hub shows (204; 404 for anything else); counts only (§10.6) |
| `POST /page-visits` · `POST /public/page-visits` | M · P | a page opened (`path`): counted, and signed in to an account also recorded with it; with the first page of a tab, where it came from (`from`: the referring host, campaign tags, a referral link), counted naming nobody; 204, 404 for the ballot, the receipt check or a path the app has no page for, 429 past 60 a minute from one account or address (§10.7) |
| `GET /public/courses` · `GET /courses` | P · M | the course map and list: every published course and every draft on the map (title only), but none hidden from the Courses page; signed in, also how the learner stands in each (§10.8) |
| `GET /public/courses/{courseId}` · `GET /public/course-images/{sha256}` | P | the published course without quiz answers, with its prerequisites and whether it is open without sign-in; an uploaded portrait, cached for good (§10.8) |
| `POST /public/courses/{courseId}/lessons/{lessonId}/check` | P | a quiz of a course open without sign-in, with the version the page shows: the score and how each answer went, as for a learner, and nothing kept (403 for a course not open, 409 for a version no longer taken, 400 and 404 as for a learner) (§10.8) |
| `GET /public/certificates/{certificateId}` | P | a certificate's public page: valid or not, the course's ID, title and version, the day issued, and the holder's name only while they show it; a revoked certificate looks like none (§10.8) |
| `GET /public/courses/{courseId}/package` (`?version=N`) | P | a published course as its `ustp.course` file, quiz answers included, the current version or an earlier one; 404 for a draft. This route, `GET /public/courses`, `GET /public/courses/{courseId}` and the portraits answer `Access-Control-Allow-Origin: *`, for other sites' pages (§10.8) |
| `GET /public/videos/{videoId}` | P | an uploaded video once all its parts are in (404 before): by byte range, at most one part per answer (206), whole without a range, 416 past the end, `?download=1` as a file; cached by browsers only (§10.10) |
| `GET /courses/{courseId}` | M | the course as the learner takes it: their version, progress, certificate, the prerequisites they still need, and whether they may message the instructors (§10.8) |
| `POST /courses/{courseId}/lessons/{lessonId}/attempts` | M | submit a quiz, one answer per question in order (400 otherwise; 409 until the prerequisites are passed); the score, progress, any certificate, and for each question whether it was right and its explanation (§10.8) |
| `POST /courses/{courseId}/claim` | M | the quizzes passed before signing in, kept in the browser (the version, and each lesson once with its answers): marked again against the version learners take now and recorded as attempts made now, issuing the certificate once every lesson is passed; how many passed, the progress and any certificate (409 for another version or until the prerequisites are passed) (§10.8) |
| `PUT /courses/{courseId}/certificate` · `GET /courses/{courseId}/certificate.pdf` | M | the holder's certificate: the name on it (never an email address) and whether its public page shows it, either or both (404 without an active certificate, 409 to show a name that is an email address); the certificate as a PDF with its QR code (§10.8) |
| `GET\|POST /courses/{courseId}/messages` | M | the learner's conversation with the instructors (reading marks their answers read); write to them, 403 while a Course Admin has not turned messaging on (§10.8) |
| `GET /registration/form` · `GET /registration/form/{version}` | P | the registration form's wording and the settings of the fields it asks, current or any saved version (0 is the default), without who changed it (§5.2) |
| `POST /registration/applications` · `GET /registration/applications/me` | M | apply (against the bylaws in force, or none while none are, and the current form version; 409 otherwise); status |
| `POST /me/resign` | M | resign membership |
| `POST /me/details` | M | own preferred name, country, state or region, city, ZIP code or postcode, phone and email opt-ins (§5.2) |
| `PUT /me/photo` · `GET /me/photo` · `GET /me/photo/image` · `DELETE /me/photo` | M (member record) | profile photo |
| `GET /elections` | M | elections the caller is eligible for |
| `GET /elections/{id}/ballot` | V | ballot definition and hash |
| `POST /elections/{id}/ballots` | V | cast (409 if already voted) |
| `GET /elections/{id}/participation/me` | V | "have I voted?" |
| `GET /elections/{id}/consistency-check` · `POST …` | M · V | whether the platform consistency check is on, the documents it compares with, and the caller's own check of the election; ask for it from the ballot, once per person per election (202; 409 after a finished or running one, 429 past 100 a day for the whole server, 503 when off; §5.5) |
| `GET /public/elections/{id}` · `.../sealed-blocks` · `.../results` | P | published record (non-draft): definition, roll size and root, block summaries, results status; block contents once closed; the signed results bundle once tallied (404 until then) |
| `GET /public/elections/{id}/bylaws-check` | P | the election setup check of the frozen definition, shown as side notes beside the contests; without requester, cost or error (404 for drafts, or when that version was not checked; §6.9) |
| `GET /public/elections/{id}/amended-bylaws` | P | the bylaws as the election's passed amendments give them, once certified (404 if it amends none, 409 before; §6.6) |
| `GET /public/elections/{id}/results.csv` | P | the results as CSV for spreadsheets (Google Sheets `IMPORTDATA`), an unsigned copy of the bundle served when it is (404 until then; §9) |
| `GET /public/elections/{id}/calendar.ics` | P | the voting window as an iCalendar event, any non-draft election, the same for every caller; no page links to it (§6.1) |
| `GET /public/elections/{id}/proofs/{commitment}` | P | inclusion proof for a receipt |
| `GET /public/ledger/blocks` (paged) · `.../blocks/{index}` · `.../keys` · `GET /public/anchors/latest` | P | signed ledger blocks, signing keys, anchors |
| `GET /public/ledger/entries/{seq}` | P | a public entry with its block and inclusion proof |
| `POST /admin/bylaws` | Membership Admin | publish a bylaws version; `amends` must name the current version, and no election amending it may be scheduled, open or closed (409 otherwise, §6.6); with `adoptedIn`, exactly the text a certified election adopted; blank text clears the bylaws (409 while none are in force, §5.2) |
| `POST /admin/bylaws/checks` · `GET /admin/bylaws/checks/{checkId}` | Membership Admin | queue the advisory bylaws check of a draft (202; 409 while the admin's last one runs, 429 past 20 a day, 503 when off); read it until done (§5.4) |
| `GET /admin/applications` · `POST /admin/applications/{id}/decision` | Membership Admin | registration triage |
| `GET\|PUT /admin/registration-form` | Membership Admin | the registration form's wording with who saved it; save it whole from the version it was edited from (409 if someone saved since; 400 without the page's heading, a question, the Core Ideals' heading or an ideal, a part over its limit, a bonus link that is not `https://`, or a field set to something it cannot be), with the fields' settings (left as they are when not sent), each save kept as a version and ledgered (§5.2) |
| `GET /admin/members` · `GET /admin/members/{accountId}/history` | Membership Admin | member list (paged), status history |
| `GET /admin/members/{accountId}` · `POST /admin/members/{accountId}/details` | Membership Admin | member profile (record, applications with answers, history, whether the daily quote and joke is on); correct names, state, contact with a reason (§5.2, §4.1) |
| `POST /admin/members/{accountId}/status` | Membership Admin | status changes |
| `POST /admin/members` | Membership Admin | add one member, Active at once, with a reason, `adminSignIn` for a welcome that offers only Google (§5.13); 400 naming each bad field, 409 for an address already on the site (§5.13) |
| `POST /admin/member-imports/preview` · `POST /admin/member-imports` | Membership Admin | a CSV file's rows (at most 500) as read in the browser: what importing them would do, row by row, with the rows to add and those skipped counted by cause, writing nothing; import them with one reason, answering what was added and skipped with the same counts (§5.13) |
| `POST /admin/members/{accountId}/welcome` | Membership Admin | send an added member's welcome email again before they sign in, or get the address for the browser to ask Identity Platform (§5.13) |
| `POST /admin/members/{accountId}/welcome-link` | Membership Admin | record a welcome sign-in link the admin's browser just had Identity Platform send, in the email log as theirs and on the member's profile (204; 404 for an account no Membership Admin added; 409 while a welcome email of the site's own is on its way) (§5.13, §10.12) |
| `GET /admin/photos` · `GET /admin/photos/{id}/image` · `POST /admin/photos/{id}/decision` | Membership Admin | photo review |
| `GET /admin/elections` · `GET /admin/elections/{id}` (detail, definition hash, problems) · `GET /admin/proposals` | Election Admin, Auditor | read election setup |
| `POST /admin/elections` · `PATCH /admin/elections/{id}` · `POST\|PUT\|DELETE …/contests[/{cid}]` · `POST\|DELETE …/contests/{cid}/candidates[/{kid}]` · `PUT …/questions/{cid}` · `PUT …/question-order` · `POST /admin/proposals` | Election Admin | edit drafts; a candidate's optional `accountId` must be an Active member's (§6.5); the ballot builder saves a question whole, under its own IDs, and the order of the questions (§6.5) |
| `GET /admin/member-search?name=…` (`limit` ≤ 20) | Election Admin, Membership Admin | Active members whose legal or preferred name matches, to link a candidate or appoint a member: account ID, names and state only (§6.5) |
| `POST /admin/elections/import` | Election Admin | a whole draft from a `ustp.election` file, in one transaction (400/403/409 write nothing; §6.7) |
| `POST /admin/elections/{id}/questions/import` | Election Admin | a `ustp.election` file's questions added after a draft's own, in one transaction; its title, window and secrecy are not used (400/403/409 write nothing; §6.7) |
| `GET /admin/elections/{id}/package` | Election Admin, Auditor | any election as a `ustp.election` file (§6.7) |
| `GET /admin/elections/{id}/consistency-check` · `POST …` | Election Admin, Auditor | the same check from the election editor, on the election as it stands, a draft included; the same one-run record (§5.5) |
| `GET /admin/elections/{id}/bylaws-checks` · `POST …` · `GET …/bylaws-checks/{checkId}` | Election Admin, Auditor | whether the election setup check is on, and the election's latest check (or one) with what changed since; queue one (202; 409 while one runs, when nothing has changed since the last, once voting has closed or while no bylaws are in force; 429 past 20 a day; 503 when off or without a key; §6.9) |
| `PUT /admin/elections/{id}/consistency-check/documents` | Election Admin | choose the documents the election's checks compare with (any of the USTP Constitution, the Transhumanist Bill of Rights, the bylaws in force, the US Constitution), while it is a draft (409 after; 403 for a candidate in it); not ledgered (§5.5) |
| `POST /admin/elections/{id}/roll` · `.../schedule` · `.../cancel` · `.../certify` | Election Admin | roll snapshot (`voters: 'test_voters'` for a rehearsal roll, testing mode only, §6.3), scheduling, cancellation and certification requests (draft cancel is immediate) |
| `POST /admin/elections/{id}/delete` | Election Admin | permanently delete a cancelled election nobody voted in, or in testing mode a certified or cancelled rehearsal with its ballots, at once (204; 409 otherwise; §6.1) |
| `GET /admin/positions` · `POST /admin/positions` · `POST /admin/positions/{id}/terms/{termId}/end` | any admin (read); Membership or Election Admin | offices and terms; define or change an office (at once), end a term (→ approval) |
| `POST /admin/positions/{id}/appointments` | Membership or Election Admin | appoint an Active member to a free seat: `accountId`, optional earlier `startsAt`, `endsAt` or `termMonths` (neither: a full term), reason (→ approval; 404 no such office, 409 not Active, no free seat, already a holder or dates outside the office's term; §6.4) |
| `GET /public/positions` | P | offices and who holds them now, each term marked elected or appointed |
| `GET /me/referrals` | M | the caller's referral link (made the first time; Active members only) and how many joined by it and wait, never who (§5.18) *(added 2026-11-12)* |
| `GET /referrals/leaderboard?days=` | M (Active), Membership Admin, System Admin, Site Admin | teams ranked by the people who joined by their Active members' links in the last 30, 90 or 365 days or all time (`0`), teams' totals only (403 for anyone else; §5.18) *(added 2026-11-12)* |
| `GET /teams` · `GET /teams/{teamId}` | M (Active) | every team not archived, with its leads, size and the caller's standing; one team with who is on it, and for its leads the requests waiting and anyone no longer Active (403 for anyone not an Active member; §5.7) |
| `POST /teams/{teamId}/join` · `DELETE /teams/{teamId}/request` · `POST /teams/{teamId}/leave` | M (Active) | join an open team or ask to join one whose leads decide (`message`, `answer`; 409 closed, full, already on it or asked, an unanswered question, or within 14 days of a decline); withdraw the request; leave (409 for the last lead) |
| `PUT /teams/{teamId}` · `POST …/requests/{accountId}/decision` · `POST …/members/{accountId}/lead` · `DELETE …/members/{accountId}` · `POST …/step-down` | the team's leads | change the settings but the name, from the version edited (409 if stale); approve or decline a request with an optional note; make a member a co-lead; remove a member (403 for a lead); step down while another lead remains. Every team route answers with the team as the caller now sees it |
| `GET\|POST /admin/teams` · `GET\|PUT /admin/teams/{teamId}` · `POST …/archive` · `POST …/members` · `DELETE …/members/{accountId}` · `POST …/requests/{accountId}/decision` | Membership Admin | every team, archived ones too; create one with its first lead (an Active member); change any setting; archive or restore; put an Active member on it as a lead or member, or change their role; remove anyone but the last lead; decide requests; ledgered (§5.7) |
| `GET /bills/access` | M | whether the caller has the Bills tool, the teams that give it, and which key is in use (§5.14) |
| `GET /bills/search` | the Bills tool | bills' text versions by words, Congress, type, how far they have gone, member and publish date, sorted by best match, date or title, twenty a page with a cursor, from GovInfo (§5.14) |
| `GET /bills/recent` | the Bills tool | a Congress's bills by when they were last updated, with their latest action, twenty a page, from Congress.gov (§5.14) |
| `GET /bills/{congress}/{type}/{number}` · `GET …/text/{version}` | the Bills tool | one bill: details, status, actions, summaries, text versions and its watchlist entry with notes; one version's text, plain (§5.14) |
| `GET /bills/watchlist` · `PUT /bills/watchlist/{billId}` · `DELETE /bills/watchlist/{billId}` | the Bills tool | the shared watchlist, refreshed when stale, sorted and filtered by tag; add a bill or change its tags, from the version edited (409 if stale); remove it with its notes (§5.14) |
| `PUT /bills/watchlist/{billId}/public` · `DELETE /bills/watchlist/{billId}/public` | the Bills tool | show a watched bill on the public Legislation page with its topic, public summary and the party's position on its roll calls, or change them, from the version edited (409 if stale); take it off; both ledgered `bills.public_changed` (§5.14) |
| `GET /public/bills?topic=` · `GET /public/bills/{billId}` | P | the bills the team shows, the latest action first, of one topic or all; one, with its roll calls (each party's votes and the party's position), CRS summary and latest actions; 404 for any other bill. Nothing of the team's tags, notes or names (§5.14) |
| `GET /public/scorecard` · `GET /public/scorecard/{memberId}` | P | every member in a scored roll call on a public bill, with how often they voted with the party's position and how many they missed; one member's votes on the public bills, newest first; 404 for anyone in none (§5.14) |
| `POST /bills/watchlist/{billId}/notes` · `PUT /bills/notes/{noteId}` · `DELETE /bills/notes/{noteId}` | the Bills tool | add a note to a watched bill; edit one's own; delete one's own, or any as a System or Site Admin (§5.14) |
| `GET\|PUT /admin/bills` | System Admin, Site Admin | which teams have the Bills tool, from the version edited (409 if stale), ledgered `bills.settings_changed`; and the key in use (§5.14) |
| `GET /public/candidacies` · `GET /public/candidacies/{id}` | P | approved candidacies for public office of members who are Active now, upcoming elections first (§5.8) |
| `GET /public/races/{state}` · `GET /public/races/{state}/{district}` | P | a race page: a state's or a House seat's people from public records (read for the whole state once a day and shared, `race_records`), who holds and who runs, the party's candidates there, profiles, the seats not up, the state's House seats; 404 for an address that is no page. Five minutes in browsers, an hour at the CDN (§5.17) |
| `GET /public/people/{id}` | P | a public-record person's page by FEC candidate ID or Bioguide ID: as their race's records list them, with their profile, their race, their other part and the others for the seat; 404 when no record of this election lists them. Five minutes in browsers, an hour at the CDN (§5.17) |
| `GET /public/districts?kind=&state=` · `GET /public/districts/{kind}/{geoid}/boundary` · `GET /public/maps` | P | the Census districts of a kind in a state; a district's outline as GeoJSON (both cached an hour, a day on the CDN; 503 when TIGERweb does not answer); the Google Maps browser key, or null (§5.8) |
| `GET /candidacies/area/contacts` | M | the Your area page: the caller's area, who holds and who runs for each office in it from public records and Communications Admins' entries, which records answered, and the email templates (§5.12) |
| `POST /public/candidates/area/contacts` | public | the Your area page for a ZIP code anyone types (`{ zip }`, five digits): the same answer as a member gets for their own area; 404 where the Census has no area for it; 429 after 20 lookups a minute from one address, counted with `POST /public/candidates/area`; nothing is kept (§5.12) *(added 2026-11-15)* |
| `GET /admin/area-contacts` · `POST /admin/area-contacts` · `PUT /admin/area-contacts/{id}` · `DELETE /admin/area-contacts/{id}` | Communications Admin | the office holders and candidates they enter (400 for a district the Census does not list; a change from the version edited, 409 otherwise) (§5.12) |
| `GET /admin/email-templates` · `POST /admin/email-templates` · `PUT /admin/email-templates/{id}` · `DELETE /admin/email-templates/{id}` | Membership or Communications Admin | the Your area page's email templates: add one (409 for a name in use or a 51st), change one from the version edited (409 otherwise), remove one (404 when it is gone); 400 for an unknown placeholder (§5.12) |
| `GET /candidacies/mine` · `GET /candidacies/area` · `POST /candidacies` · `PUT /candidacies/{id}` · `POST /candidacies/{id}/withdraw` | M (Active to declare or change) | the caller's candidacies and where each stands; the caller's own area, which the Candidates page opens on: their state and the districts their record's ZIP code reaches into, or the whole state and why (404 without a membership record, or for a member outside the US); declare (400 for a district the Census does not list, 409 for a past election, the same race twice or a sixth open one); change, from the version edited (409 otherwise); withdraw (§5.8) |
| `GET /admin/candidacies` · `POST /admin/candidacies/{id}/decision` · `POST /admin/candidacies/{id}/remove` | Membership Admin | every candidacy, what waits for review first; approve or decline (with a note) the version reviewed, never one's own, approving only an Active member's; take down with a reason (§5.8) |
| `GET /forum/posts` (`sort`, `feed`, `after`) · `GET /forum/posts/{postId}` | M (Active) | a page of posts, pinned first on the first; a post with its comments, scores and the caller's own votes (§5.9) |
| `POST /forum/posts` · `PUT\|DELETE /forum/posts/{postId}` · `POST …/comments` · `PUT\|DELETE /forum/comments/{commentId}` | M (Active) | post (10 a day), comment or reply (200 a day); the author changes or deletes their own (409 once a proposal is on a ballot or removed) |
| `PUT /forum/posts/{postId}/vote` · `PUT /forum/comments/{commentId}/vote` · `POST …/report` | M (Active) | vote up (1), down (−1) or take it back (0), answering the new score; report someone else's post or comment (204) |
| `GET /admin/forum/posts` · `GET /admin/forum/posts/{postId}` | Membership Admin, Election Admin | the lists and threads at the console, removed text and open reports for Membership Admins (`feed=removed` theirs only) |
| `POST /admin/forum/posts/{postId}/moderation` · `POST /admin/forum/comments/{commentId}/moderation` · `GET /admin/forum/reports` · `POST /admin/forum/reports/dismiss` | Membership Admin | remove (reason), restore, lock (reason), unlock, pin, unpin; ledgered `forum.moderated`; reports grouped without who made them |
| `POST /admin/forum/posts/{postId}/ballot` | Election Admin | put a proposal on a draft election: a proposal snapshot and a proposal question (`electionId`, `title`, `passRule`, `quorum`) (§5.9) |
| `GET /room` · `POST /room/consent` · `DELETE /room/consent` | signed in | the door: the terms, whether the caller is in, and once in the room's state and who is in it; accept the terms shown (`version`), ledgered; `/leave-room`, ledgered (§5.10) |
| `GET /room/messages` (`before`) · `GET /room/updates` (`since`, `wait`) | M (Active, in the room) | a page of 100 messages; what changed after a feed number, held up to 25 seconds until something does |
| `POST /room/messages` · `DELETE /room/messages/{id}` · `POST /room/ask` | M (Active, in the room) | post (20 a minute, 2,000 a day); delete one's own; a question for the assistant, answered as a message later (50 a day; 503 without a model) |
| `PUT /room/messages/{id}/vote` · `PUT /room/messages/{id}/reactions` | M (Active, in the room) | one's vote on a member's message or an answer (`value` 1, -1, or 0 to take it back); one of the six reactions added or taken back (`reaction`, `on`); either returns the message, with the score and counts but never who |
| `POST /room/decisions` · `POST /room/actions` · `PUT /room/actions/{id}` · `GET /room/memory` · `DELETE /room/memory/{id}` | M (Active, in the room) | `/decide`, `/todo` and changing an item one owns or added, `/memory` (all of it; the page searches), `/forget` an item one added, with the answers citing it |
| `DELETE /admin/room/messages/{id}` · `PUT /admin/room/actions/{id}` · `DELETE /admin/room/memory/{id}` · `PUT /admin/room/assistant` | Membership Admin, in the room | delete any message or memory item, change any action item; the kill switch (`on`), ledgered `room.assistant_switched` |
| `GET /admin/room/settings` · `PUT /admin/room/settings/open` | Membership Admin, System Admin, Site Admin | the switches, the door's words and how the room is doing; open or close the room (`on`), ledgered `room.settings_changed` |
| `PUT /admin/room/door` | Membership Admin, System Admin, Site Admin | the door's intro line and terms, from the revision opened (`basedOn`); changed terms are a new version everyone accepts again; ledgered `room.door_changed` (§5.10) |
| `PUT /admin/room/settings/server` | System Admin | let the model server run, starting it, or stop anything reaching it (`on`), ledgered `room.settings_changed` (§5.10) |
| `GET /share` | M (Active) | the share kit offered today, without who wrote it (403 for anyone not an Active member; §10.9) |
| `GET\|POST /admin/communications/events` · `GET\|PUT\|DELETE …/events/{eventId}` · `POST …/events/{eventId}/publish` · `POST …/events/{eventId}/cancel` | Communications Admin | every event, drafts first; create a draft; change one from the version edited (its address only while never published; co-hosts from the partners list, a recording uploaded here); publish, cancel one not ended, or delete a draft never published; publishing, changing a public event and cancelling are ledgered (§10.17) |
| `GET\|POST /admin/communications/partners` · `PUT\|DELETE …/partners/{partnerId}` · `POST …/partners/{partnerId}/consent` · `POST …/partners/{partnerId}/withdraw-consent` | Communications Admin | every partner group, listed ones first; add one (not listed); change it; record who agreed to its being listed and how, or stop listing it; remove it; all ledgered as `partner.changed` but a change to the team's notes alone (§10.17) |
| `GET\|POST /admin/communications/news` · `GET\|PUT\|DELETE …/news/{postId}` · `POST …/news/{postId}/publish` · `POST …/news/{postId}/withdraw` | Communications Admin | every post, drafts first; create a draft; change one from the version edited (its address only while never published); publish, withdraw, or delete a draft never published; publishing, changing a published post and withdrawing are ledgered (§10.9) |
| `GET\|POST /admin/communications/share` · `PUT\|DELETE …/share/{shareId}` · `POST …/publish` · `POST …/archive` · `GET …/share-counts` | Communications Admin | the share kit's posts; create, change, publish, archive, or delete a draft; ledgered once members can see it; each item's share counts (§10.9) |
| `GET\|POST /admin/communications/calendar` · `PUT\|DELETE …/calendar/{itemId}` · `POST …/status` · `GET …/team` | Communications Admin | the calendar (the last 90 days and anything still planned); plan, change, mark posted, skipped or planned again, delete; the Communications Admins an item can be given to; not ledgered (§10.9) |
| `GET /admin/communications/suggestions` · `PUT\|DELETE …/suggestions/{id}` | Communications Admin | every suggestion, newest first; its status and the team's note; delete it now; not ledgered (§10.9) |
| `GET\|PUT /admin/communications/press-kit` · `PUT …/press-kit/assets?name=` · `GET …/press-kit/assets/{sha256}` | Communications Admin | the press kit; save it whole from the version edited (400 for a file not uploaded here), ledgered; upload a file as the body (image/png, image/jpeg, image/webp or application/pdf); any uploaded file, to preview (§10.9) |
| `GET\|POST /admin/communications/bots` · `PUT\|DELETE …/bots/{botId}` · `POST …/checked` | Communications Admin | the bot registry; add, change, mark checked, remove; ledgered (§10.9) |
| `GET\|POST /admin/communications/polls` · `PUT\|DELETE …/polls/{pollId}` · `POST …/publish` · `POST …/close` | Communications Admin | every issue poll, drafts first, with its running results and share count; create a draft; change it from the version edited; publish; close early; delete it with its counts and marks; not ledgered (§10.16) |
| `GET /public/discord/app` · `GET /public/discord/votes` | P | for the Discord bot's commands service (§10.18): the application's public key (null until the worker has read it from Discord), and the votes open now (ID, title, when each closes), soonest first, without rehearsals; cached for a minute |
| `GET /admin/discord` · `PUT /admin/discord/settings` · `POST /admin/discord/test` | Communications Admin | the Discord bot: its switch, each kind's channel, whether a token is set, the last 20 posts; save (ledgered; 409 from an older copy); queue a test post to a kind's channel (409 without a saved channel or a token) (§10.18) *(added 2026-11-12)* |
| `POST /admin/discord/questions` · `DELETE /admin/discord/questions/{id}` · `POST /admin/discord/start-here` | Communications Admin | the questions of the week: add one to the end of the queue (400 unless two to ten different answers within Discord's limits; 409 with 52 waiting), remove one not yet posted (409 once posted); queue the Start here message for the community channel (409 without that channel or a token) (§10.18) *(added 2026-11-14)* |
| `GET /me/discord` · `POST /me/discord/start` · `POST /me/discord/link` · `PUT /me/discord` · `DELETE /me/discord` | signed in | the caller's Discord link: whether linking is set up, the link and where its role stands; start a sign-in at Discord (the address and a one-time word; 409 if already linked, 503 where linking is not set up); finish it with Discord's code and that word (409 for a word not started by this account, used or older than ten minutes, or a Discord account linked elsewhere; 422 a code Discord refuses; 502 Discord unreachable); choose to be named in the Friday post; unlink (§10.18) *(added 2026-11-14)* |
| `GET\|PUT\|DELETE /admin/discord-token` | System Admin | the Discord bot's token: whether one is set, its last four characters, the bot's name and who added it, never the token; add (tried with Discord first: 400 not shaped like one, 422 refused, 502 Discord unreachable) or remove; ledgered (§10.18) |
| `POST /mcp` (not under `/v1`; the `mcp` service, not the api) | P | the reporting MCP server's Streamable HTTP endpoint: read-only tools over the public endpoints above, election reports and course files (§3.4) |
| `GET /admin/elections/{id}/roll` | Election Admin, Auditor | latest roll with member names, for review |
| `GET /admin/elections/{id}/notices` | Election Admin, Auditor | the election's notices as counts (delivered, sent with no report yet, still to send, failed, bounced, marked as spam, skipped), what the send receipts add up to per email (to the roll, and tests apart), and the caller's own last test emails; never addresses (§6.8) |
| `GET /me/email` | Signed in | whether party email reaches the caller's address, and the emails sent to them in 90 days with what became of each, never content (§10.12) |
| `POST /me/email/test`, `POST /me/email/retry` | Signed in | a test email to the caller's own address, or trying an address that bounced or was marked as spam again, on the worker's next tick; 202, 409 one at a time or nothing to try, 429 after three a day (§10.12) |
| `GET /me/notifications` · `GET /me/notifications/unread` | Signed in | the caller's last 30 notifications and how many are unread; the unread count alone, for the bell (§10.13) |
| `POST /me/notifications/{id}/read` · `POST /me/notifications/read-all` | Signed in | marks one (403 if someone else's) or all read (§10.13) |
| `GET\|PUT /me/notification-email` | Signed in | how the caller has notifications by email (off, each, daily, weekly), whether their address can be mailed and whether these emails are switched on (§10.13) |
| `GET /messages` · `GET /messages/{threadId}` · `POST /messages/{threadId}/read` | Signed in | the caller's conversations, one conversation's messages (50, then `before`), and marking it read; 403 for one that is not theirs (§10.13) |
| `GET /messages/people?name=` · `GET /messages/people/{accountId}` | Signed in | Active members by name to write to, and one person with the conversation with them if any (§10.13) |
| `POST /messages` | Active member | a message to an Active member; 403 when either is not Active or the recipient blocked the sender (the same answer), 409 to themselves or one they blocked, 429 past 100 a day or 20 new people a day (§10.13) |
| `POST\|DELETE /messages/blocks/{accountId}` | Signed in | block or unblock a member (§10.13) |
| `POST /messages/reports/{messageId}` | Signed in | its recipient reports a message to the Membership Admins, once (409 again, or by its writer) (§10.13) |
| `GET /admin/message-reports` · `POST /admin/message-reports/{id}/close` | Membership Admin | the reported messages, each alone, and closing one with a note (409 if closed already) (§10.13) |
| `GET\|POST /admin/inbox` · `GET /admin/inbox/team` · `GET /admin/inbox/{id}` · `POST /admin/inbox/{id}/messages\|status\|assign` | Membership Admin | the membership inbox: a page of conversations (by status, whose, or one member's, with how many need an answer), the Membership Admins, writing to a member (404 without a member record, 409 to oneself, 429 past 50 a day), a conversation, answering or noting (and closing), closing or opening again, giving it to a Membership Admin (409 otherwise) (§10.13) *(added 2026-11-08)* |
| `GET\|POST /membership-team` · `GET\|POST /membership-team/{id}` · `POST /membership-team/{id}/read` | Signed in | the caller's conversations with the membership team: listing, starting one (403 without a member record, 429 past the day's limits), reading, answering (404 for anyone else's) and marking read (§10.13) *(added 2026-11-08)* |
| `GET /admin/mail/log/members/{accountId}` | Membership Admin, System Admin, Site Admin | one member's rows of the email log, for their record (§10.12, §10.13) *(added 2026-11-08)* |
| `GET /admin/mail/members` | Membership Admin | members who cannot be emailed, and why: bounced, marked as spam, unconfirmed, no address (§10.12) |
| `GET /admin/newsletter` · `POST /admin/newsletter/lookup` · `POST /admin/newsletter/remove` | Membership Admin, System Admin, Site Admin | how many are on the newsletter's list, joined in 30 days and wait to confirm; one whole address's standing; taking it off and deleting it (404 when not on it); never the list (§10.15) *(added 2026-11-12)* |
| `GET /admin/mail/health` | System Admin, Site Admin | the email setup check's last run and a request still waiting (§10.12) |
| `POST /admin/mail/broadcasts/{id}/approve` · `…/reject` | System Admin, Site Admin | with approval switched on, lets an email to members go, or rejects it with a reason; 409 when it is not waiting, or could not go now; ledgered (§10.12) |
| `GET /admin/mail/log` | System Admin, Site Admin | the email log: every email sent in 180 days, newest first, 50 a page (`after`), narrowed by recipient (`account`), `causedBy`, `kind`, `status` and days (`from`, `to`, in time zone `tz`); the address each went to (since 2026-11-09), never a subject or a body (§10.12) |
| `GET /admin/mail/days` | System Admin, Site Admin | how many emails were sent each of the last `days` days (1–90, 30 by default) in time zone `tz`, today last (§10.12) *(added 2026-11-09)* |
| `GET /admin/mail/day` | System Admin, Site Admin | one `day`'s emails in time zone `tz`: in all, by kind, by status, and by person with the addresses each went to, the most first (§10.12) *(added 2026-11-09)* |
| `POST /admin/mail/health/check` | System Admin, Site Admin | asks the worker to run the check on its next tick; 202, 409 while one waits, 429 within five minutes of the last run (§10.12) |
| `GET\|PUT /admin/notice-settings` | System Admin, Site Admin | the election emails' settings: each on or off, the reminder's lead time, the contact, each subject and opening, and the name all the site's email comes from; saved whole against the version read (409 if stale, 400 for unknown placeholders); ledgered (§6.8) |
| `POST /admin/elections/{id}/notices/{kind}/resend` | Election Admin | send the notice again to those it failed for, while voting is open and once its last round has finished (409 otherwise; §6.8) |
| `POST /admin/elections/{id}/notices/{kind}/test` | Election Admin | queue the email, marked "[TEST]", for the caller's own address only (the System Admin's when acting as a persona); takes no address; 202; 403 for a candidate, 409 where email is off or has no contact or while their last test has not gone, 429 after ten a day (§6.8) |
| `GET /admin/approvals` · `POST /admin/approvals/{id}/decision` | per action | two-person decisions (§10.2) |
| `GET /admin/audit/events` · `GET /admin/audit/verify` | Auditor | ledger (paged by seq); verification of chain, blocks, signatures and anchors |
| `GET\|PUT /admin/sign-in-methods` | System Admin | auth switches (§4) |
| `POST /admin/roles` | System Admin, Site Admin | grant or revoke a role, at once (returns the account's roles afterwards); a Site Admin every role but System Admin, never on a System Admin's account (403; §10.2) |
| `GET\|PUT /admin/mfa-policy` | System Admin | whether members without a role, and whether Site Admins, must use two-step verification, and whether System and Site Admins must sign in with Google, with who saved it; save them from the version they were edited from (409 if someone saved since; `siteAdminsRequired` left out keeps its value), ledgered (§4) |
| `GET /admin/accounts` (paged; `email` prefix, `role` filter) | System Admin, Site Admin | People list: accounts with member status, active roles and whether the deployment lists them for deletion, read-only (§10.3) |
| `POST /admin/accounts/{accountId}/delete` | System Admin | permanently delete an account the deployment lists that no election has on its roll or among those who voted, with its logins, roles and membership, at once (204; 403 otherwise, and to a Site Admin; §4) |
| `GET\|PUT\|DELETE /admin/anthropic-key` | System Admin | whether a key is set, its last four characters, who added it and when, and how each Claude check is switched; add a key in place of any before it, after trying it with Anthropic (400 not an API key, 422 refused, 502 Anthropic unreachable; nothing kept); remove it (404 if none); never returns the key; ledgered (§5.6) |
| `GET\|PUT /admin/navigation` | System Admin, Site Admin | the navigation settings with who saved them; save the whole matrix from the version it was edited from (409 if someone saved since, or a locked cell is switched), ledgered (§10.5) |
| `GET /admin/security/sign-ins?days=` | System Admin, Site Admin, Auditor | the sign-ins of the last 1, 7, 30 (default), 90 or 180 days, newest first, at most 2,000, and whether more were left out (§10.7) |
| `GET /admin/page-visits?days=` | System Admin, Site Admin, Auditor | hits per page and per UTC day over the last 1, 7, 30 (default), 90 or 180 days, and who opened each page, by name, from at most 20,000 visits, and whether more were left out; and where the period's arrivals came from (`sources`), naming nobody (§10.7) |
| `GET\|PUT /admin/site-analytics` | System Admin, Site Admin | the Google Analytics setting with who saved it; save a measurement ID or null from the version it was edited from (400 not a GA4 ID, 409 if someone saved since), ledgered (§10.7) |
| `GET\|PUT /admin/home-quote` | System Admin, Site Admin | the voting home's quote with who saved it; save it whole from the version it was edited from (409 if someone saved since; 400 if shown without its words or who said them, or a part over its limit), ledgered (§10.5) |
| `GET\|PUT /admin/hub` · `PUT /admin/hub/logo` · `PUT /admin/hub/cover` · `PUT /admin/hub/background` · `GET /admin/hub/clicks` | System Admin, Site Admin, Communications Admin | the link hub with who saved it; save it whole from the version it was edited from (409 if someone saved since; 400 if something shown is unfinished, an address, the accent, or the logo, cover banner or page background cannot be used), ledgered; upload a logo, cover banner or page background (the image as the body, giving its ID; shown once saved); each link's clicks in the last 30 days and in all (§10.6) |
| `GET\|PUT /admin/courses/{courseId}` · `POST /admin/courses/{courseId}/lessons\|profiles` · `PUT /admin/courses/{courseId}/images` · `POST /admin/courses/{courseId}/publish` | Course Admin | the course draft; save a lesson with its quiz and any video, or a profile with its portrait (400 if a portrait is half done or names no upload, or a video names no finished upload); upload a portrait (the image as the body; shown once saved and published); publish a new version (409 while a profile lacks a complete portrait) (§10.8) |
| `POST /admin/courses/{courseId}/videos` · `POST /admin/communications/videos` · `POST /admin/hub/videos`, each with `PUT …/videos/{videoId}/parts/{index}` | Course Admin · Communications Admin · System or Communications Admin | start uploading a video for lessons, for news and the press kit, or for the hub (type, size, file name; MP4 or WebM, at most 1 GB), then send its 8 MiB parts in order as raw bodies with its type; 404 for a part sent where its upload did not begin, 409 for one sent too soon, 400 for a wrong size or a first part that is not that kind of video, 503 until `VIDEOS_BUCKET` is set (§10.10) |
| `GET\|POST /admin/courses` · `DELETE /admin/courses/{courseId}` · `PUT /admin/courses/{courseId}/map` · `PUT /admin/course-map` · `PUT /admin/courses/{courseId}/visibility` · `PUT /admin/courses/{courseId}/guests` | Course Admin | every course, drafts and hidden ones included; add a draft course (its ID from its title); delete one never published (409 if published or another course comes after it); set where it sits on the map and its prerequisites, at once (409 for a loop, an unknown course, a taken square, or a course shown on the Courses page after a hidden one); save the board: the squares and prerequisites of up to 100 courses together, checked as one map, all or nothing (same 409s); hide the course from the Courses page or show it, at once (409 while a course shown there comes after it); open its quizzes without sign-in or close them, at once (409 to open one that comes after another) (§10.8) |
| `POST /admin/certificates/{certificateId}/revoke` | Course Admin | revoke a certificate with a reason; its public page then says no active certificate (§10.8) |
| `GET\|PUT /admin/certificate-settings` | System or Site Admin | the party's LinkedIn organization ID (digits) or none, which Add to profile names as the certificates' issuer (§10.8) |
| `GET /admin/courses/{courseId}/package` (`?version=draft\|N`) · `GET /admin/course-map/package` | Course Admin | a course as its `ustp.course` file, the draft (the default) or a published version (404 for one it lacks); every course with the map as one `ustp.courses` file: each course's square, prerequisites and hide switch, its draft and the version learners take now, hidden courses and those never published included; both with the quiz answers (§10.8) |
| `GET /admin/courses/{courseId}/learners` · `PUT /admin/courses/{courseId}/learners/{accountId}/messaging` · `GET\|POST /admin/courses/{courseId}/learners/{accountId}/messages` | Course Admin | the course's students and how they stand, without emails; turn a student's messaging on or off; read their conversation (marking it read) and answer as an instructor (409 while it is off) (§10.8) |
| `GET\|POST /testing/personas` · header `X-Act-As` on any signed-in route | System or Site Admin, with the second factor their admin routes need (§4), as themselves, testing mode only (404 otherwise) | test personas and acting as them (§10.4) |
| `POST /testing/personas/delete` | System Admin, testing mode only (404 otherwise) | delete test voters `{ voters }` at once, whatever elections hold them, their election records kept; answers the personas that remain (200; 403 to re-authenticate first, 404 naming any ID that is not a test voter; §10.4) |
| `POST /testing/demo-elections` | System or Site Admin, with the second factor their admin routes need (§4), as themselves, testing mode only (404 otherwise, whatever the body) | make up a demo election at random and schedule it as a rehearsal, built by the Test Election Admin and approved by the Test Auditor; the scheduled election and its seed (201; 403 to re-authenticate first; §10.4) |

Errors use RFC 9457 problem details, sent `Cache-Control: no-store`: an error is often only for now (a ledger entry
not in a block yet, results not yet published), and without a header of the api's own the hosting front end gave 404s
`max-age=600`, so its CDN answered 404 for ten minutes after the thing existed (found 2026-12-09, when `ustp-verify`
reported a just-sealed certification entry missing). Request bodies are validated against schemas shared with the web
app.

## 13. Worker tasks

| Endpoint | Trigger | Work |
|---|---|---|
| `POST /tasks/tick` | Cloud Scheduler, every minute | Prepare pool keys, open/close elections on time, seal ballots (M3), tally sealed elections into signed provisional results (M4a), destroy pool keys (M4b), send election notices for at most 20 seconds and the test emails Election Admins asked for, keeping a receipt of each send (§6.8), send the welcome emails of members a Membership Admin added (§5.13), the links confirming newsletter sign-ups and deleting the sign-up limits of days gone (§10.15), record SES's delivery reports from SQS for at most 10 seconds and ledger each notice round's reports three days after it finished (§6.8), run the email setup check hourly where mail goes through SES or when a System Admin asks, and follow its probe, and do members' requests for a test email or to try their address again (§10.12), delete suggestions a year old and the suggestion limits of days gone (§10.9), delete closed issue polls' marks and the poll address counts and salts of days gone (§10.16), delete the members' room's messages (with their votes and reactions), done action items, finished questions and call handshakes past their time, give up on questions waiting 10 minutes and drop pages gone quiet from the call (§5.10), then seal ledger blocks, sign approved rolls and anchor (M2c), and last read the public bills due again from Congress.gov with their new roll calls, at most 10 for at most 20 seconds (§5.14). Returns what it did |
| `POST /tasks/bylaws-checks` | Cloud Scheduler, every minute (its own job, 300 s deadline) | Run up to three queued bylaws checks with Claude and fail any stuck for 10 minutes (§5.4). Returns `{checked, failed}`; a failed check is recorded on the check, not as a failed task |
| `POST /tasks/consistency-checks` | Cloud Scheduler, every minute (its own job, 300 s deadline) | Run up to three queued platform consistency checks with Claude and fail any stuck for 10 minutes (§5.5). Returns `{checked, failed}`, as the bylaws checks do |
| `POST /tasks/election-checks` | Cloud Scheduler, every minute (its own job, 300 s deadline) | Run up to three queued election setup checks with Claude and fail any stuck for 10 minutes (§6.9). Returns `{checked, failed}`, as the others do |
| `POST /tasks/room-assistant` | Cloud Task, queued by the api for each question in the members' room | Answer the question (`{jobId}`) with the room's model and post the answer, or why there is none, in the room (§5.10). Answers 200 either way, so the task is not retried; a retry would find the question taken |
| `POST /tasks/room-warm` | Cloud Task, queued by the api when a System Admin switches the room's model server on | Start the model server and load both models, sending nothing from the room, so the next question need not wait (§5.10). A failure is logged, not retried |
| *(tick step, M5)* | every tick | each send of election email checked 30 minutes after it finished against its delivery reports, a short one alerted (§6.8); a notice held while the email setup check fails, which it runs first when over an hour old |
| *(tick step, M5)* | every tick | vote confirmations: each voter told, within a minute or so, that their ballot was recorded (§6.8); planned as an `email` Cloud Task, which the tick made unnecessary |
| *(tick step, M5)* | every tick | members' notifications by email, as each comes and the digests due, for at most 10 seconds after the election emails and admins' emails (§10.13) |
| *(tick step, M5)* | every tick | the membership team's messages to members by email, for at most 10 seconds after the notifications (§10.13) *(added 2026-11-08)* |
| *(tick step)* | every tick, last | the Discord bot: a waiting test post, then what is new since the last tick (ledger entries on its allow-list, courses published, votes closing and events starting within a day), at most 10 posts, each recorded once and ledgered (§10.18) *(added 2026-11-12)* |
| *(tick step)* | every tick, after the posts | the Discord bot's weekly posts on their day (the week on the site, the question of the week as a poll, what members did), each once a week, and a waiting Start here message; then the Member role of at most 20 linked accounts whose look is due (§10.18) *(added 2026-11-14)* |
| *(tick step)* | every tick, after the posts | the Discord bot's commands: when the token, the list of commands or the commands service's address is new, tells Discord the address and the commands and keeps the application's public key (`discord_state/app`); a refused try again after two minutes (§10.18) |
| *(tick step, M4b)* | every tick | destroy the ballot-pool key version of certified and cancelled elections (§7.3); planned as a `destroy-pool-key` Cloud Task, which the tick made unnecessary |

Tallying is a step of the tick, not the `POST /tasks/tally` Cloud Task planned earlier: the tick already runs every
minute right after sealing, the tally is a small in-memory count, a failed tally is retried by the next tick for free,
and no Cloud Tasks queue is needed for it.

The worker accepts only OIDC tokens from the Scheduler/Tasks service accounts (Cloud Run IAM invoker), so its routes
have no sign-in of their own. Every task is idempotent. Overlapping ticks cannot double-seal: every sealed block,
ledger block and anchor is created once per index, and each ballot block's transaction re-reads the pool entries it
removes (§7.2), so the planned `locks/tick` lease turned out unnecessary. Each tick step runs even if an earlier one failed; any failure makes
the tick answer 500, so Cloud Scheduler records it. Locally, `npm run dev:worker:emulators -w apps/server` runs the
worker against the emulators and calls the tick, the bylaws checks, the consistency checks and the election setup checks
every 15 seconds in place of Cloud Scheduler.

## 14. Security controls

- **Rules:** Firestore and Storage `allow read, write: if false;` (spec §7). Clients use the API and signed URLs only.
- **App Check** enforced on every signed-in API route (reCAPTCHA Enterprise provider for web). Public routes (the
  published record, the hub, bylaws, robots.txt) need neither a sign-in nor App Check, so the web app asks for a token
  only with a sign-in (§15, "Search engines"), or, signed out, when sending a suggestion: that public route, which
  anyone may write to, still needs one (`@AppChecked`, §10.9).
- **IAM:** separate service accounts for api and worker; no human has Firestore data access or KMS
  encrypt/decrypt in production; break-glass group with alerting. Only the worker's account holds
  `cloudkms.signer` and `cloudkms.publicKeyViewer` on `audit-signing`; it also writes to the anchors bucket, which
  nobody may delete from. On `ballot-pool` the worker may create versions and decrypt; the api may only read public
  keys (§7.3). Tie-break seeds: the api creates their secrets at scheduling; only the worker may read them back
  (`secretmanager.versions.access`), to reveal them at tally.
- **IAM as implemented in [`infra/terraform`](../infra/terraform)** (its README lists every binding), which settles
  points this section left open:
  - Both services *read* the anchors bucket: the api for the Auditor's anchor check (§8.4), the worker to compare the
    stored bytes when a write is retried. Only the worker may create objects, and nobody may delete or overwrite them.
  - The api needs `roles/firebaseauth.viewer` for `verifyIdToken(…, checkRevoked)` on admin routes and casting, and
    `firebaseauth.users.delete` (custom role `ustpLoginDeleter`) to delete the logins of an account it deletes (§4).
  - The worker may also destroy `ballot-pool` versions, after certification or cancellation (§13); destroyed versions
    stay restorable for 24 hours.
  - The release workflow's `ustp-release` may push to the image repository, sign attestations for
    `ustpvote-reviewed`, and update the two Cloud Run services (`run.developer` on each, acting as their accounts). It
    has no key and is reachable only through Workload Identity Federation from `release.yml` on `main`, in the GitHub
    environment of the same name as the project's environment.
  - The api can create `tiebreak-seed-*` secrets and add versions to them, and add, list and destroy versions of
    `anthropic-api-key` (§5.6), but cannot read any of them.
  - The worker's Cloud Run service takes internal traffic only, and only the `ustp-worker-invoker` account (Scheduler,
    Tasks) may call it.
  - "No human has Firestore data access" in production means no human holds a basic role (Owner, Editor and even Viewer
    include data access) there; access goes through the break-glass group, with an alert.
  - Cloud Vision appears to need only the enabled API, no role (to confirm in a real project).
  - An optional alert fires when anyone but the worker uses the signing or ballot-pool keys.
- **Bylaws check (§5.4):** the Anthropic API key is a Secret Manager secret that only the worker reads, each time it
  runs checks; Terraform creates the secret but a System Admin adds the key in the app (§5.6), so it is never in
  Terraform state. The api holds a key only while it tries and stores one a System Admin pasted: it may add and destroy
  versions but not read them, so the internet-facing service cannot give the key back, and no answer, record, ledger
  entry or log line contains it. The draft text and the party's published texts go to Anthropic's API
  over TLS; nothing identifying the requester does. Under Anthropic's commercial terms API inputs are not used to train
  models by default; check the current terms and the organization's retention settings before enabling. The bylaws
  and references are marked as material, not instructions, in the prompt; the answer is held to a JSON schema,
  findings naming lines that do not exist are dropped, and the browser shows them as plain text. A wrong or manipulated
  answer can only mislead a reader: it publishes, blocks and ledgers nothing.
- **Consistency check (§5.5):** the same key, held by the worker alone. What goes to Anthropic is the election's
  question texts and the documents chosen for the election (the party's published texts, the bylaws in force, the US
  Constitution), all of which the person asking can already read; never who asked, a vote or whether anyone voted. Proposals are written by Election Admins, so a proposal could
  try to steer the review; the prompt marks every text as material, the answer is held to a schema, findings naming
  questions that were not sent are dropped, a quoted passage must occur in the ballot, and the browser shows it all as
  plain text. The one-run rule is a transaction on a record keyed by election and account, so it holds across both
  routes and parallel requests, and the server-wide daily limit bounds what a roll of voters can spend.
- **Election setup check (§6.9):** the same key, held by the worker alone. It sends the election's rules, the offices
  it fills and its proposal texts, with the published bylaws; never candidate names or statements, the roll, ballots,
  participation or who asked. Its notes are shown to every member and on the public results page, so a wrong or
  manipulated answer could mislead voters. Every note therefore says it is automated and can be wrong; only a check of
  the frozen definition is shown; it is asked for by an Election Admin or Auditor, not by members; findings citing
  lines or contests that do not exist are dropped, and the browser shows them as plain text; and it never changes what
  is counted.
- **Election notices (§6.8):** the worker reads a roll member's address from the account only to send their notice;
  no record, ledger entry or log line holds it (a failure is logged with the accountId and an outcome code, never the
  provider's text, which can quote the address), nor does a send receipt, which holds accounts, counts and message
  IDs. Admins see counts only, on an election they can already see. A test email goes only to the caller's own
  account, which the server chooses; the request cannot name an address. Only
  the worker holds the AWS access key, from Secret Manager (`aws-ses-*`, versions added by a person, never in
  Terraform state, added by `worker-key.mjs` on standard input); the key's IAM user (`ustpvote-worker-<env>`, made by
  `infra/terraform/aws`) may only send from the environment's own address through its configuration set, read and
  delete that environment's delivery reports, read the account, identity, configuration set and queues for the setup
  check, and take an address off SES's suppression list. Each environment has its own sender domain, configuration set
  and queue, so none reads another's reports. Identity Platform's SMTP user (`ustpvote-smtp-<env>`) may only send raw
  mail from that address; its key exists only inside Identity Platform's configuration, as the SES SMTP password the
  script derives, never in Terraform state, Secret Manager or a file. The worker reads that configuration for the
  setup check with a role that holds only `firebaseauth.configs.get`, not the users. Amazon SES learns each member's address, name and the elections they may vote in, and
  from the reminder which members had not voted a day before the close, and from the vote confirmations who voted
  and when to the minute (never how anyone voted). The outbox, which
  does store messages with their addresses, is refused outside the emulators, apart from a rehearsal's notices in
  testing mode, which have no address.
- **Logging:** the api and worker write a developer log to Cloud Logging, for whoever runs the deployment to follow
  what the server did (`docs/LOGGING.md`): one line for every request (method, path, route, status, time taken, the
  handler that answered as `Controller.handler`, the caller's accountId and roles, and the operator of a test persona),
  one for every ledger event as it is recorded (type, sequence number, actor, subject), one for each worker step that
  did something, and one with the stack trace for every unexpected error, which Error Reporting groups. Every line
  written while a request is handled carries its id and Cloud Trace ids, so one request's lines read together. No line
  holds a request body, a query string (a search holds a name or an address), a header, the client's address, an email
  address, a ledger payload, or a path with a secret in it (the unsubscribe link is written as its pattern); and **the
  lines of the cast request never say who is calling** (§7.1; a test persona's rehearsal ballot aside, §10.4), since a voter and a time together are the link the rest
  of the design removes. It is not the ledger: it is kept 30 days (the log bucket's default), read only by people with
  access to the Google Cloud project (`operator_members`), proves nothing, and unlike the ledger it does record reads.
  Firestore Data Access audit logs off in
  production (they would record write paths and times; pool encryption makes them harmless, but there is no need for
  them); KMS Data Access audit logs on. Sign-ins: the api's sign-in log with each sign-in's address, for System Admins
  and Auditors, and Identity Platform's request logs with every attempt, failed ones included, both kept 180 days
  (§10.7). Page visits: counts per page, and signed-in members' visits by name, kept 180 days (§10.7).
- **Supply chain (spec §7 "Binary Authorization"):** committed lockfile, `npm ci --ignore-scripts` (also set in
  `.npmrc` and the Dockerfile), Dependabot (npm, Actions, the base image's digest, the Terraform provider), the base
  image pinned by digest, the server image built only by the release workflow from `main` and attested by digest, and
  a Binary Authorization policy that lets Cloud Run run only attested images. Build provenance (SLSA) is not recorded
  yet: the image is built in GitHub Actions rather than Cloud Build (§17), and GitHub's artifact attestations need a
  public repository or GitHub Enterprise. One exception: the members' room's model (§5.10) runs Ollama's published
  image, pinned to a release and pulled through the project's own Docker Hub proxy, which the release pipeline does
  not build, so its service does not ask Binary Authorization. It holds no secrets, its account can only read and
  fetch its model files, and only the worker's account may call it.
- **The members' room (§5.10):** no message, question, answer or memory item is ever logged; a failed question is
  logged by its job ID and reason only. Room text goes to the project's own model service and nowhere else.
- **Abuse:** at most `MAX_APPLICATIONS_PER_WINDOW` (3) applications per account in 30 days (429 beyond that; only one
  can be pending at a time anyway), counted from the account's own applications so no IP addresses are stored; casting
  is limited to one ballot per voter by `participation/{accountId}`. Sign-up volume per IP is left to Identity
  Platform's quota and reCAPTCHA Enterprise (§4), which see the real client address; behind Hosting and Cloud Run the
  api trusts only the entries its proxies append to X-Forwarded-For (§10.7), so it records addresses for the sign-in
  log, and limits page visits by them in memory without storing them (§10.7), and counts the suggestions form's and the
  newsletter's sign-ups under a salted hash of them kept only that day (§10.9, §10.15), but nothing else.
- **Hosting headers:** HSTS, `frame-ancestors 'none'` (but on the course embed, a page of its own any site may frame,
  with a script-hash CSP and no sign-in, §10.17), `nosniff`, strict referrer policy; CSP tightened once the
  sign-in providers' origins are final. The hub (§10.6) adds no origin: its fonts and images are served by the site, and
  the Discord count is read by the API, not the browser.

## 15. Environments, deployment, cost

- Projects `ustpvote2-dev`, `ustpvote2-staging`, `ustpvote2-prod` (spec §2.1 names `ustp-voting-*`; see §17).
  Infrastructure as code with
  Terraform in [`infra/terraform`](../infra/terraform) (Q13, adopted pending USTP's confirmation): one module, one
  root per environment, state in a `ustpvote2-<env>-tfstate` bucket, provider versions locked. CI runs
  `terraform fmt` and `validate` on every pull request; nothing has been planned or applied against a real project.
  *(Added 2026-11-03)* A separate root, `infra/terraform/aws`, holds Amazon SES for every environment's email in one
  AWS account (state in the prod bucket under `aws-mail`, validated in CI with the others, applied by hand with an AWS
  login and never by a workflow): per environment a sender domain of its own (prod the party's domain, `dev.` and
  `staging.` under it) with Easy DKIM and a MAIL FROM domain, a configuration set as that domain's default, its event
  destination, an SNS topic, an SQS queue with a dead-letter queue, and the worker's and Identity Platform's IAM users;
  its outputs are the DNS records to publish and each environment's queue URL. Access keys are made outside Terraform,
  so its state holds no secret (§14).
- **Server image:** [`apps/server/Dockerfile`](../apps/server/Dockerfile), built from the repository root. A build
  stage installs the server's workspaces from the lockfile with `--ignore-scripts` and compiles them; the runtime
  stage holds only the compiled packages and the server's production dependencies, owned by root and run as the
  unprivileged `node` user, on `node:26-trixie-slim` pinned by digest. CI builds it on every pull request and starts
  both entrypoints in production mode.
- **Releases:** [`.github/workflows/release.yml`](../.github/workflows/release.yml), run by hand per environment from
  `main`, releases everything from one commit in one run, in the order that keeps the running site working:
  1. it builds the web app and the server image and pushes and attests the image, before anything live changes, so a
     failed build leaves the environment as it was;
  2. it deploys the Firestore rules and indexes and waits until every index, composite and single-field, is `READY`
     ([`infra/firebase/wait-for-indexes.sh`](../infra/firebase/wait-for-indexes.sh), 30 minutes at most), since a query
     whose index is still building fails with `FAILED_PRECONDITION` (the api and worker answered 500 for minutes on dev
     when indexes were deployed by hand after a release); indexes no longer in the file stay until removed by hand;
  3. it rolls the worker, the api and then the reporting MCP server onto the image and checks that the api reports the
     release's commit;
  4. it deploys the web app to Firebase Hosting last, so a page never runs against an api older than itself, and checks
     the site serves that commit.

  The web build takes its public Firebase config from the Firebase web app at release time and App Check's site key from
  Terraform, through the GitHub environment's variables; no `.env` file is involved. It acts as `ustp-release` through
  Workload Identity Federation, which accepts only that workflow on `main` in the GitHub environment named after the
  project's environment; staging and production add required reviewers there. Besides pushing, attesting and rolling
  out, `ustp-release` holds Firestore index and rules admin, Firebase Hosting admin and Service Usage Consumer (the
  Firebase CLI checks the Firestore API is on); none reads a document. Terraform creates the services with a first
  image and then ignores the image, so releases and infrastructure changes are separate: the release identity cannot
  change IAM, and `terraform apply` stays with a person holding Owner rights. Setup per environment:
  [`infra/terraform/README.md`](../infra/terraform/README.md#release-workflow).
- **Version handshake:** a page left open across a release would otherwise keep calling the new api with the old web
  app (on dev a System Admin's open page saved settings that the new api refused with 400). The release bakes its
  commit into both: the server image as `BUILD_COMMIT`, which the api reports in an `X-Build-Commit` header on every
  response and in `GET /v1/health`, and the web build as `VITE_BUILD_COMMIT`, which Hosting also serves in
  `/version.json` (never cached by the service worker). A page whose commit differs from the api's checks
  `/version.json`: when Hosting serves a newer web app (or `/version.json` cannot be read), a banner at the foot of the header says "A new version of USTP
  Vote is available" with Reload and Later; while Hosting still serves this page (the minute between the api and
  Hosting in a release, or after the api alone was rolled back) a reload would change nothing, so it checks again each
  minute instead. A 400 or 409 from an api on another commit is explained with the error and in the banner ("updated
  while this page was open … reload the page, then try again"). Pages also check when shown again (at most once a
  minute) and every 15 minutes, and each check has the service worker look for a new version, which takes over at
  once; a new worker taking over offers a reload only when Hosting's commit differs, not on the first load after a
  deploy. The banner's message goes through the layout's polite live region; Later hides it, for that tab, until
  another commit. Builds without a commit (local, CI) never compare.
- Web → Firebase Hosting, which rewrites `/v1/**` to the api Cloud Run service so the API is same-origin (no CORS),
  and `/robots.txt` and `/sitemap.xml` to it too (below).
  api and worker → Cloud Run from one image (`node dist/main-api.js` / `node dist/main-worker.js`).
  Config: [`firebase.json`](../firebase.json) at the repository root (the Firebase CLI only publishes folders inside the
  one holding it) and the rules and indexes in [`infra/firebase`](../infra/firebase).
- **Search engines** *(added)*: only production, at its own address, is open to them. Dev and staging hold test
  data, and the site's other addresses (`<project>.firebaseapp.com`) would list the same pages twice, so the api
  serves a robots.txt that turns every crawler away unless `DEPLOYMENT_ENVIRONMENT` is `prod` and the request came to
  `WEB_ORIGIN` (Terraform's `web_origin`, by default `https://<project>.web.app`; `crawlAllowed` in `ustp-domain`).
  There it points at `/sitemap.xml` and keeps crawlers off only `/mcp` and Firebase's `/__/`: `/v1/**` stays open,
  since a search engine renders the pages and needs their data, and every api response says `X-Robots-Tag: noindex`
  instead, so the pages are listed and not the JSON, files or images behind them. The sitemap lists the pages that
  are the same for everyone (`SITEMAP_PAGES`), each published bylaws version and each certified, non-rehearsal
  result, with when it changed, and the race pages and people's pages (§5.17). The web app (`seo.ts`) gives each page
  its description and a canonical link to its
  own address (no query), and marks with `noindex` every page behind sign-in, the sign-in page, the account emails'
  link page (§4) and a person's course certificate; the hub is described by its own tagline and line on what it is for (§10.6). Requests made without a
  sign-in skip App Check (§14), sending a suggestion apart, so a crawler, or any visitor whose browser cannot get a
  token, still sees the public pages, and none of them waits for reCAPTCHA first. Link previews (Open Graph, X) read
  `index.html` as served and run no script, so every page shares its site description and the share card, the icon's
  mark on the brand orange (`make-icons.mjs`), whose address the build makes absolute: `VITE_SITE_ORIGIN` when given,
  otherwise the project's `https://<project>.web.app`; but for the pages that have previews of their own (below). A
  production custom domain needs `web_origin` in Terraform and `VITE_SITE_ORIGIN` in the release build. Pages are rendered in the browser (no prerendering): Google and Bing run
  the script; crawlers that do not see only the shared description.
- **Link previews** *(added 2026-11-09, the first step of the user's plan to draw people to the site: shared links
  that show what they point at)*: the sites people share links on (LinkedIn, X, Facebook, Bluesky, Slack, Discord,
  messaging apps) read a page's `<head>` as served and run no script. So for the pages in `PREVIEW_PAGES`
  (`ustp-domain`), a news post, a member's candidacy, a course, a course certificate (§10.8), an election's results,
  an issue poll (§10.16), an event (§10.17), the Legislation page, a public bill, the scorecard and a member's line on it (§5.14), and *(added
  2026-11-12)* a race page and a person's page (§5.17), Firebase Hosting rewrites
  the address to the api (`firebase.json`, before the catch-all), which serves the web app's own `index.html` with
  that page's title, description, canonical link, Open Graph and X tags (`headWithPreview`) and a card image of its
  own; every other page is served by Hosting as before. Each page's preview comes from a *preview source* in the
  context that owns its data, from what its public page already shows and nothing else: a published post's title,
  summary and date; a candidacy's name, office, district and election as approved; a published course's title,
  summary and number of lessons; a valid certificate's course and day, and its holder's name only while they show it; an election's title and, once counted, each contest's outcome from the signed results
  (a bar per contest, or a lone candidate contest's candidates), a rehearsal saying so; an issue poll's question and
  choices while it is open, and once it has closed a bar per choice (§10.16); an event's kind, when in its own
  zone, where, and its speakers or co-hosts, past or cancelled as it is; a public bill's label, title, topic and the
  team's summary, with its newest roll call's yeas and nays as bars, the party's position drawn solid; a member's name,
  seat and how often they voted with the party's position, as bars; a race page's title, who holds the seat and how
  many run, from the race records already read and never waiting for them; a person's name, office, seat and party.
  A page is fixed segments, with up to two parameters after them (`/races/:state/:district`). A page with
  nothing public (a
  draft, a withdrawn post or candidacy, no such page) gets `index.html` as built, and the web app says what it says
  today. Texts are cut to `PREVIEW_LIMITS` at a word. The api fetches `index.html` from Hosting at `WEB_ORIGIN` only,
  never from an address a request names, and again for every page with the ETag of the copy it holds (Hosting answers
  304), so the first page after a release names the new build's scripts; when Hosting cannot be reached it serves the
  copy it holds, else 503. These pages are never cached (`no-cache`), carry the headers Hosting gives every page
  (`PAGE_HEADERS`, kept equal to `firebase.json` by a test), and say `noindex` except in prod at the site's own
  address, as robots.txt does; a certificate's page says it everywhere, with or without a certificate there
  (`UNLISTED_PREVIEW_PAGES`), as the web app's own tags do. On the first page opened the web app keeps the description the api wrote, not its
  route's general one. **Card images** (`GET /v1/public/link-cards?path=…&v=…`, 1200 × 630 PNG) show the brand orange
  with the site's mark and name, what the page is, its title and up to three lines or four bars, and the party and the
  site's address at the foot. The api draws them: text set in the site's own Lato (`@fontsource/lato`, SIL Open Font
  License) as outlines with opentype.js, rendered by sharp, so the server image needs no fonts and nothing typed
  reaches the SVG as text; a character Lato lacks (an emoji) is left out. `v` is a hash of the card, so a changed
  title gets a new address on sites that keep an image for days; browsers keep one an hour, Hosting's CDN a day, and
  each api instance keeps the last 64 it drew. Outside prod robots.txt turns crawlers away, and X's obeys it, so a
  link to dev shows no card on X: check a preview there with a tool that ignores robots.txt (Facebook's or LinkedIn's
  inspector, or `curl`). A new preview page needs its route in `PREVIEW_PAGES`, a rewrite in `firebase.json` and a
  source in the api's `link-previews/providers.ts`; tests check that the three and the router agree. A route is fixed
  segments and up to two parameters after them (`/course/certificates/:id` beside `/course/:courseId`, `/scorecard`,
  `/races/:state/:district`), matched segment by segment (`matchPreviewPage`), a page with more fixed segments before one with fewer; its
  rewrite's `*` is one segment.
- **The site's name** ("USTP Vote") is one build setting, `VITE_APP_NAME` in the committed `apps/web/.env`: the
  header, page titles, the sign-in heading and messages, `index.html`'s title and link preview tags, the manifest
  (the installed app's name), the author of the Word files the browser builds and the entry in authenticator apps
  (existing entries keep the name they were added with). An environment's `.env.<mode>.local`, or the build's
  environment, can set another; the build stops if it is empty. Not covered: the hub's "USTP Vote" link (hub data,
  §10.6), the api's robots.txt, the MCP server's text (§3.4) and Identity Platform's public name.
- Bucket Lock retention locked in prod only. Testing mode (§10.4) is on in dev and can never be on in prod.
- Cost deltas against spec §8: + ≈ $0.06/month per election with a live ballot-pool key version; one Scheduler job
  per environment (free); Cloud Tasks well within its free tier. Total remains under $1/month at the stated scale.
- **Election notices (§6.8), once SES is on:** $0.10 per 1,000 messages, outside Google Cloud, so at most two per
  member per election: about $0.50 to $1 for an election with 5,000 members on the roll. SNS and SQS for bounces stay
  within their free tiers.
- **Bylaws check (§5.4), when switched on:** Anthropic bills per token, outside Google Cloud. At Claude Opus 5.5's
  list prices ($4 per million input tokens, $20 per million output tokens, cache writes $5 and cache reads $0.20 per
  million) a check of a typical draft (10,000 tokens) costs about $0.45 the first time (about 55,000 tokens of references
  written to the cache, the draft, and several thousand tokens of thinking and findings) and about $0.20 when repeated
  within five minutes. The largest draft the api accepts (500,000 characters) costs up to about $1.50. The 20-checks-a-day
  limit per admin bounds the worst case; give the key a workspace with a monthly spend limit (infra README). A second
  Scheduler job per environment costs $0.10/month beyond the three free jobs per billing account.
- **Consistency check (§5.5), when switched on:** at the same prices, a check of a ballot with about 10,000 tokens of
  questions costs about $0.45 when nothing is cached (about 45,000 tokens of party texts, the bylaws and the ballot
  written to the cache, and several thousand tokens of thinking and findings) and about $0.20 when someone checked the
  same ballot in the last five minutes, since the whole prompt is then read from the cache. Each person on a roll may
  ask once per election, so the cost grows with the voters who ask; the server-wide limit of 100 checks a day bounds
  it at about $50 a day. Its Scheduler job is a third job of the same kind ($0.10/month).
- **Election setup check (§6.9), when switched on:** at the same prices, bylaws of 10,000 tokens plus an election of a
  few thousand cost roughly $0.10–0.30 a check (the bylaws read from the cache when checks follow within five minutes).
  It runs once per version of an election, so a few checks per election is typical; 20 a day per person bounds the
  worst case. Its Scheduler job is a fourth of the same kind ($0.10/month).
- **The members' room (§5.10), once `room_model_enabled`:** its model is a Cloud Run service with one NVIDIA L4 GPU,
  billed while an instance is up (about $1.05 an hour: $0.67 for the GPU without zonal redundancy, plus 4 vCPU and
  16 GiB), which starts for a question and scales to zero after it idles (up to 15 minutes). The spec estimated about
  20 warm hours a month for a light room ($21), 60 for an active one ($63) and 150 for a heavy one ($158), plus about
  $1 a month to store the 17 GB of model files. Chat itself wakes no GPU: messages are embedded only when someone asks.
  The long-polled updates cost a Firestore read or two per change per open page, and while any room page is open and
  shown the api has a request in flight, so Cloud Run bills one api instance as busy: about $0.10 an hour (1 vCPU, 1 GiB),
  after the free 50 vCPU-hours a month. The call adds nothing to that: its sound goes between browsers, a page in it
  writes once every 20 seconds, and a join costs two small writes per pair.
- **Law analysis (§5.11), if built and switched on:** an estimate before any run, at list prices (Opus 5.5 $4 and $20
  per million input and output tokens, Sonnet 5.5 $2 and $10, Haiku 5.5 $0.10 and $0.50; half in a batch). A bill of
  about 20 pages (12,000 tokens) at the default settings (Standard depth, Balanced models) costs about $1.60, or $0.80
  overnight; at the dearest (Full, Opus throughout) about $2.20, and at the cheapest (Quick, Lean, overnight) about
  $0.10 (the bill and the sections it amends read in each stage, mostly from the cache after the first, a few hundred
  thousand input tokens in all with the sources the tools fetch, and some tens of thousands of tokens of thinking and
  answers). The longest text the panel can allow (400,000 characters) costs up to about $8 at the dearest. The panel's
  monthly budget ($50 by default) bounds the spend whatever the limits allow; asking again for the same bill within
  30 days costs nothing. Its Scheduler job is a fifth of the checks' kind ($0.10/month), and the cached sources a few
  cents a month in Cloud Storage. The data APIs are free.

## 16. Testing and verification strategy

- **Pure packages:** Vitest unit tests, RFC 8785 test vectors, Merkle trees cross-checked against an independent
  implementation, worked examples for every tally rule, property-based tests (planned).
- **Server:** integration tests against the Firestore and Auth emulators (`npm run test:int -w apps/server`; needs
  Java 21). They use the emulator-only project `demo-ustpvote`, real ID tokens from the Auth emulator, and run in CI.
- **Election simulation:** build a roll, cast N ballots through the API, seal, tally, certify, then run every
  [§2 invariant](#2-threat-model-and-trust-assumptions) — in CI. `examples.int.test.ts` does this for every example
  votes file (§10.4), as a rehearsal:
  - the Test Election Admin imports the example with a short window;
  - the Test Auditor approves the rehearsal roll and scheduling;
  - the clock (`Date`) moves to the opening, and each test voter checks the ballot as the browser does
    (`ballotViewProblems`), casts the planned choices and checks the commitments;
  - the clock moves past the closing; the worker seals and counts; the results must be what the file expects;
  - certification, and for amendments the adopted bylaws (their hash as expected, adopted once);
  - `ustp-verify` runs in the same process against the api and must report nothing failed or pending.

  `demo-elections.int.test.ts` runs a demo election (§10.4) the same way to certified results and deletion, and checks
  that both of its notices reach only the outbox, addressed to nobody, with the deployment's mail transport never
  called.
- **Web:** component tests; Playwright end-to-end for register → vote → verify.
- **Independent verification:** the `ustp-verify` CLI (`packages/verify`, M4) consumes only public artifacts: the
  `/v1/public/...` endpoints and, optionally, anchor objects downloaded from the bucket. It checks the ledger chain,
  every block signature and the anchors; an election's frozen definition hash, roll signature, every public ledger entry
  about it, its sealed blocks against their summaries and ledger entries, and sealed ballots ≤ roll; a receipt with
  `checkReceiptPart`; and published results with `checkResults` (full re-tally). Every later check trusts only the
  ledger blocks the ledger check verified. Exit code 1 on any failure; steps the next tick will complete are reported
  as waiting, not failed; a step approved by the Site Admin who requested it (§10.2) is a warning (`[WARN]`, "VERIFIED
  WITH WARNINGS"), never a failure, unless the ledger and the record disagree about it. See [`packages/verify/README.md`](../packages/verify/README.md).
- **Claude checks:** unit tests send each check's request to a fake Messages API (`testing/fake-anthropic.ts`) and
  check the prompt blocks, cache breakpoints, adaptive thinking, fallbacks and the tidying of findings; emulator
  integration tests drive each through its deterministic stand-in, including the consistency check's one run per
  person, the election setup check's once-per-version rule and that only a check of the frozen definition is public,
  and the Anthropic API key's routes (§5.6).
- **Accessibility:** WCAG 2.2 AA pass over every page, with what was checked, fixed and still needs a manual
  screen-reader pass in [`docs/ACCESSIBILITY.md`](ACCESSIBILITY.md).
- **Before the first real election:** external review of the cast path and sealer, and a mock election with members.

## 17. Deviations from and clarifications of the spec

| Spec | This design | Why |
|---|---|---|
| §2 Firestore "namespaces" | Module boundaries in code; top-level registration collections, election data under each election | Firestore Native mode has no namespaces |
| §2 worker as "Cloud Run Worker / Jobs" | Cloud Run service, HTTP-triggered | Per-minute Jobs would exceed the free tier |
| §1.1 "NIST SP 800-63B-4 Email/Password" | NIST's rules except the length: 12 characters, not the 15 it sets for a password used alone (§4) | 15 was more than members expect and are asked for elsewhere (Google, Microsoft and Apple ask for 8). 12 is PCI DSS 4.0's minimum and above OWASP ASVS 5.0's 8; breached passwords are refused, guessing is rate-limited and bot-scored, and every admin role needs a second factor, for which NIST asks only 8 |
| §4 sealer only | + KMS encryption of pool entries with per-election key versions destroyed after certification | Sealing does not protect the pool while it exists, nor backups |
| §4 lifecycle | + `Cancelled`; scheduling is two-person; a cancelled election nobody voted in can be deleted | Need a terminal state for aborted elections; the contest rules matter as much as the roll; elections set up by mistake or for practice should not stay in every list, and the ledger keeps their record (§6.1) |
| §5 two-person list | + scheduling, cancellation; officer position modifications only for ending a term and appointing to an office | Same reasoning. Role changes were two-person too until USTP chose one System Admin for them (§10.2), and defining or changing an office until USTP chose one Membership or Election Admin for it (§6.4) |
| §6 collections | + `approval_requests`, `bylaws_versions`, `ledger_head` | Two-person workflow, provable bylaws agreement, chain head |
| §4 "1-minute anchors" | Anchor only when a new block exists, ≤ 1/min | Matches spec §8 "smart anchoring" |
| §7 "Binary Authorization: reproducible builds" | Lockfile + `--ignore-scripts` **and** an actual Binary Authorization policy on Cloud Run | They are separate controls |
| §9 privacy claims | Hold under the trusted-API assumption stated in §2 | Honest scope of V1 secrecy |
| §6 `roll_entries` collection | The roll lives in its `eligibility_snapshots` document (sorted list + Merkle root) | One immutable document per roll fits ~25k members, is cached for the casting check, and avoids thousands of writes inside the approval transaction |
| §3/§5.3 photos via signed upload URL, checked by the worker | Upload through the API, normalized (metadata stripped) and checked inline | Server-side decoding and metadata removal; works with the emulators; no URL-signing permission; one Vision call needs no task queue |
| §6 roll snapshot "signed" | Signed by the worker on its next tick after approval, not inside the approval | Keeps signing rights off the internet-facing api; a compromised api cannot sign |
| §6 collections | + `signing_keys` | Public keys of every key version that signed, for verification across key rotation |
| §4 sealed blocks published as sealed | Contents published once voting closes; summaries and inclusion proofs while open | Publishing contents during voting would show a running tally |
| (design) §13 tally as a Cloud Task after close | A step of the minute tick, right after the sealer | No queue to run or secure, results within a tick of close, and the next tick retries a failed tally |
| (added) §13 `destroy-pool-key` Cloud Task after certification | A tick step for certified and cancelled elections | Same idempotent pattern as sealing and tallying; no Cloud Tasks queue or enqueue permission needed |
| §6 position terms | Terms start at certification and last the office's `termMonths`, or come from an appointment two people approve, at most that long (§6.4) | The bylaws' term dates are Q1; a later start date can be added to the office if USTP needs one. Offices need holders before any election has run, and vacancies filled between elections |
| §2.1 projects `ustp-voting-dev`, `-staging`, `-prod` | `ustpvote2-dev`, `-staging`, `-prod` | Project IDs are global, and the `ustp-voting-*` IDs already belong to the separate USTP Hub system in the vernalfuture.com organization (its own voting app); USTPVote2 stays out of those projects |
| (design) §14 "Cloud Build provenance" | The image is built by a GitHub Actions workflow and attested there; no provenance yet | One workflow builds, attests and deploys with a keyless identity; Cloud Build would add a build service account, a source bucket and its IAM. Provenance can come from Cloud Build or GitHub's artifact attestations later |
| (design) §15 deploys through `terraform apply -var=server_image=…` | Terraform creates the services with a first image; the release workflow rolls them onto later images and Terraform ignores the image | Deploying through Terraform would need an identity able to refresh everything, including IAM and Firestore metadata; the release identity needs only the two services |
| (added) §7.3 pool encryption with a symmetric key the api may only encrypt with | Asymmetric key, one version per election; the api encrypts locally to its public key (RSA-OAEP wrapping an AES-GCM data key) | Symmetric KMS encryption always uses the primary version, so concurrent elections could not each have their own; the api then holds no decrypt permission at all and makes no KMS call per ballot |

## 18. Open questions

Decisions for USTP; the design's proposed default is in brackets.

1. **Bylaws texts:** which provisions govern elections — quorum, pass thresholds per proposal type, vacancy filling?
   Who may appoint to a vacant office, and do holders serve on past their term's end until a successor is chosen?
   [configurable per contest; an appointment is a Membership or Election Admin's request an Auditor approves, its
   reason naming the authority for it (§6.4); a term stays active until it is ended]
2. **Lapse rule:** what moves Active → Lapsed (dues, renewal period, inactivity)? [manual admin action in V1]
3. **Voter eligibility:** Active on the snapshot date only, or also a minimum membership age? [Active at `asOf`]
4. **Frozen roll:** if a member is suspended after the roll is frozen, can they still vote? [yes; roll is frozen]
5. **Special candidates:** "None of the above" / "Re-open nominations" options in IRV contests? [modelled as ordinary candidates if wanted]
6. **Proposal source:** where do platform/bylaw proposals originate — manual entry, a website, a forum export? [Decided
   2026-10-28: manual entry, or from the forum (§5.9), where an Election Admin puts a member's proposal on a draft
   election's ballot; forum votes are advisory]
7. **Anonymity threshold k** and minimum election size. [k = 10]
8. **District lookup provider** for addresses (Google's Civic Information representatives API was retired in 2025). [state only in V1] The Candidates page's own area (§5.8) uses the ZIP code alone, with the Census's ZIP Code Tabulation Areas, and stores nothing; a street-level lookup is still open.
9. **Breached-password screening:** acceptable to query a third-party k-anonymity range API (e.g. HIBP) from the browser? [yes, browser-side]
10. **Participation transparency:** who sees *who voted*, while voting is open and after close: Election Admins,
    Auditors, all members? [Election Admins see turnout counts only (ballots cast against the roll), never who
    voted, so whoever runs an election cannot chase or pressure particular members, and a misused admin account
    gives away a number; Auditors see the participation list after close, to catch ballots cast in a member's name
    (§2); each member sees only their own status (`GET /v1/elections/{id}/participation/me`). Not built yet: no admin
    view shows turnout before the results or the participation list. Roll-call ballots are published with names
    after close anyway (§7.4)]
11. **Anchor retention period** for the production Bucket Lock (irreversible once locked). [10 years]
12. **Recusal:** must an Election Admin who is a candidate step aside for that election? [yes]
13. **Infrastructure as code:** Terraform acceptable? [yes]
14. **Repository visibility and license.** `ustp-tally` and `ustp-audit` are meant to be public; the repository was created private. [decide before the first release]
15. **Email sender domain** for Amazon SES and DMARC alignment. [Decided 2026-10-26: Amazon SES, From `USTP Elections
    <noreply@transhumanist-party.org>`, no Reply-To. 2026-11-03: dev and staging send from `noreply@dev.` and
    `noreply@staging.transhumanist-party.org`, each a domain of its own in SES. Still to do: apply `infra/terraform/aws`
    in an AWS account of USTP's and publish its DKIM, MAIL FROM and DMARC records (infra README "Email (Amazon SES)")]
16. **GCP region** for Cloud Run, Firestore and the buckets. [`us-central1`, the cheapest free-tier region]
17. **Membership requirements:** minimum age, and the wording of the platform attestation applicants confirm. [18; "I
    support the platform and goals of the US Transhumanist Party." Decided 2026-10-28: the attestation is dropped, and
    the application asks instead whether the applicant agrees with the Core Ideals, where No never refuses (§5.2)]
18. **Bylaws check (§5.4), consistency check (§5.5) and election setup check (§6.9):** may bylaws drafts, an
    election's proposals, and its rules and proposal texts with the bylaws, be sent to Anthropic, under whose account
    and spend limit, and in which environments? May the election setup check's notes be shown to every member beside
    the ballot? Is "Transhumanist principles" rightly
    Article I of the USTP Constitution plus the Transhumanist Bill of Rights 3.0, and "the platform" Article VI with
    the rest of the Constitution, that Bill of Rights, the bylaws in force and the US Constitution, each chosen per
    election by an Election Admin? Is one check per person per election, and
    100 a day for the server, right for voters? Should the repository instead carry dated copies of the party's texts
    (they are USTP's own, marked "All Rights Reserved")? Should System Admins add the Anthropic API key in the app
    (§5.6), or only operators, in Secret Manager? [all off until agreed; those texts; once each and 100 a day; read from
    the party's site; the notes shown, saying they are automated; System Admins, in the app, ledgered]
19. **Contact for election questions** in the election notices (§6.8), whose From address takes no replies: an address
    or a page members can write to about an election. [none yet: a placeholder in the emulators; nothing is mailed until
    a System Admin sets one in Admin › Email, or the deployment's `NOTICE_CONTACT`]
20. **Candidacies and endorsement** (§5.8): does a Membership Admin's approval of a member's candidacy for public
    office mean the party endorses them, and should an endorsement be a separate, recorded decision (by whom: the
    Chairman, an officers' vote)? [approval only lists it; the Candidates page says listing is not an endorsement]
21. **The members' room** (§5.10): its terms' wording (a lawyer should read it before members do); who are the room's
    admins; and, for the stages to come, which provider runs `/analyze` and under what terms, whether calls are
    transcribed after they end or live (about $1 more per call-hour), and how long transcripts and call notes are kept.
    [the wording in `ROOM_TERMS`, which admins can now change under Admin › Members' room; Membership Admins in the
    room; Claude, chosen by the user on 2026-10-29, under
    Anthropic's API terms, which bar training on inputs; after the call; transcripts 7 days, notes 180 days, as the spec
    proposes]
22. **Law analysis** (§5.11, proposed): should it be built, and may it ever be opened beyond members to the public (a
    public page may read as the party's view)? May bills, pasted drafts and forum proposals go to Anthropic, under
    which account (as Q18)? What monthly budget, and which cost settings to start with? Should others see who asked?
    Which state's law comes first? Which hosts count as evidence beyond Congress.gov, the CBO and CourtListener? May the
    World Happiness Report's published scores be used under its terms? Should the party's goals and the world's sit in
    one scorecard? Should an analysis be given what earlier ones found about the same law (the findings index)? Should
    someone review each analysis before readers beyond staff see it, and who? May Claude draft members' proposals, and
    must a forum proposal it drafted say so? [Decided by the user on 2026-10-31: System Admins switch it on and off and
    choose who asks and who reads, admins first; it starts as the simplest version that works, with `/bill` and `/law`
    in the members' room, whose replies a member may post there. My defaults: staff roles only to start, never the
    public; yes, under the Q18 account; $50 a month, Standard depth, Balanced models, overnight allowed, 3 a person in
    30 days and 10 a day; never shown; none until USTP picks one; none until USTP lists them; read the terms first; yes,
    each in its own group, weighed only by each reader; yes, from a later stage, dated and re-checked, never taken as
    the law; yes, System Admins; yes, for whoever may ask, and yes, "Drafted with Claude's help"]
23. **Telling members about page visits** (§10.7): System Admins and Auditors see which pages each signed-in member
    opened, kept 180 days, as they see the sign-in log. Should members be told, and where: the Register form's
    consents, the Account page, or a privacy page the site does not have yet? Should a member be able to see their own
    visits? [Decided by the user on 2026-10-31: members by name, every page but the ballot and the receipt check,
    System Admins and Auditors, first-party for 180 days. My defaults: not told on any page yet, as the sign-in log is
    not; no view of one's own visits]
24. **Candidates nobody has written up** (§5.8, §5.12): Wikidata knows incumbents and well-known candidates, but most
    challengers and nearly all state and local candidates have no entry, and Google's ballot gives only names, parties
    and links, and only near an election. Should the party pay for a source with biographies and experience at every
    level (BallotReady's API, Vote Smart's licence or Ballotpedia's data, each by quote), or ask candidates to write
    their own? Should the Candidates page show a ZIP code's people from public records at all once the party endorses
    candidates (Q20)? [Decided by the user on 2026-10-31: Wikidata and Wikipedia, and Google's ballot, for free. My
    defaults: no paid source; nothing written by candidates; the section stays, labelled as public records]

## 19. Roadmap

| Milestone | Content |
|---|---|
| **M0 — Foundations** *(this commit)* | Design; monorepo; `ustp-tally`, `ustp-audit`, `ustp-domain` with tests; server and web skeletons; CI |
| **M1 — Identity & registration** | *Done:* auth guard + App Check, ledger hash chain, emulator test harness, accounts and identity linking, bylaws, applications, member status, Membership Admin triage, role changes (two-person at first, one System Admin since M5; §10.2), auth switches, Auditor ledger verification; web sign-in (Google, Microsoft, Apple, email/password, email link), registration, account and admin console. admin two-step verification (authenticator-app setup, code step at sign-in, re-authentication for approvals, typed MFA/re-auth problems); profile photos (normalized upload, automatic checks, admin review). *Still to exercise against a real project:* authenticator-app setup and sign-in (TOTP), and Cloud Vision photo checks — neither has an emulator |
| **M2 — Election setup & ledger** | *M2a done:* draft elections, contests (all three kinds), candidates, proposal texts, live definition hash and readiness checks, recusal; Election Admin console, Auditor read-only view. *M2b done:* roll snapshots, two-person scheduling (definition re-verified, tie-break seed committed) and cancellation; approvals generalized into per-action handlers. *M2c done:* signed ledger blocks sealed by the worker tick, roll signatures, anchors in a write-once bucket, public blocks/keys/anchors and entry inclusion proofs, Auditor verification of chain, blocks, signatures and anchors (and in-browser block checks). *Still to exercise against a real project:* Cloud KMS signing and the locked anchors bucket — neither has an emulator |
| **M3 — Casting & secrecy** | *M3a done:* the worker's election clock (pool key preparation, open/close on time with the definition re-verified, ledgered); voter endpoints and the cast endpoint (roll check, revocation check, duplicate-vote guard); hybrid pool encryption to a per-election asymmetric key; roll-call ballots; ballot page with in-browser integrity checks, commitments computed before sending, and downloadable receipts. *M3b done:* the sealer (k-anonymous sealed blocks while open, the rest at close, roll-call at close, `ballots.sealed` / `election.sealed` ledgered), the published election record with block contents after close and inclusion proofs, `/verify` checking a saved, downloaded or pasted receipt through to the signed, anchored ledger. *Still to exercise against a real project:* Cloud KMS pool keys. *Moved to M5 with email (Amazon SES):* the "you voted" email, done there as vote confirmations (§6.8) |
| **M4 — Tally & certification** | *M4a done:* the tally as a tick step after sealing (seed read from the secret store and checked against its commitment, tie-break orders derived from it, `ustp-tally` over the sealed blocks with the roll size), the signed provisional results bundle in `results/{electionId}` ledgered as `results.computed`, `GET /v1/public/elections/{id}/results` and the results status in the public record, and a results page that shows every contest (IRV rounds and tie-breaks included) and re-tallies in the browser, checking the hash, signature, seed and ledger entry. *`ustp-verify` CLI done:* ledger, anchors, election record, receipts and results (full re-tally) from public artifacts only (§16). *M4b done:* two-person certification (`results.certified`, election Certified), offices defined and terms ended through `position.modify`, contests tied to offices, terms of office created at certification, public office holders, ballot-pool key destruction for certified and cancelled elections, certification in `checkResults` (results page, CLI). *CSV export done:* `GET /v1/public/elections/{id}/results.csv` from the signed bundle, with a download button and a Google Sheets `IMPORTDATA` formula on the results page (§9). *Word export done:* the ballot and results as a `.docx` built in the browser, for Word and Google Docs, from the results page, the ballot page and the election editor (§9). *Synopsis done:* the results in brief, as the party publishes them, first on the results page (printable) and first in the Word file (§9). *Still to exercise against a real project:* Cloud KMS key destruction; that the CSV's links name the site's domain behind Hosting |
| **M5 — Hardening & launch gates** | *Done:* Terraform for dev, staging and prod (validated in CI with locked providers, applied for dev; §15) including the Binary Authorization policy; the server image (`apps/server/Dockerfile`, built and smoke-tested in CI); the release workflow and its keyless `ustp-release` identity, releasing everything from one commit in one run: Firestore rules and indexes (waiting until every index is ready), the api, worker and MCP server, then the web app on Hosting (§15); open pages comparing their commit with the api's and offering a reload, and explaining a request refused by a newer api (§15); installable PWA (manifest, icons, a service worker that caches only the app shell, never `/v1/**`); WCAG 2.2 AA accessibility pass (`docs/ACCESSIBILITY.md`); the System Admins' People list, who holds which role, and picking the person in the role-change form (§10.3); role changes by one System Admin, taking effect at once, with the form in the People tab (§10.2), and at most two roles per person, the Auditor holding no other (§10.1); offices defined or changed by one Membership or Election Admin, at once (§6.4); testing mode for rehearsing elections, with test personas a System or Site Admin acts as, with two-step verification (a Site Admin's only while it is required of Site Admins, §4), on in dev and never in prod (§10.4), a Test Site Admin among them that changes the roles of test personas only (§10.4), and demo elections on Transhumanist themes, made up at random and scheduled as rehearsals in one click, mailing nobody (§10.4), and test voters deleted by one System Admin, one or all at once, whatever elections hold them, their rolls, ballots and results kept (§10.4); the advisory bylaws check with Claude, run by the worker, its findings selecting their lines in the bylaws field (§5.4; off in real projects until Q18 is settled, and not yet run against Anthropic's API); registering as one flow, from creating the login to a submitted application, with the email verified while the form is filled in (§5.2); permanent deletion of a cancelled election nobody voted in, by one Election Admin, ledgered as `election.deleted` (§6.1), and in testing mode of a finished rehearsal with its ballots and results (§6.1, §10.4); a voting window as an iCalendar event from the public record, at a public address no page links to since the ballot pages dropped "Add to calendar" (§6.1); member profiles for Membership Admins with every application answer, members changing their own details and email opt-ins, and Membership Admin corrections with a reason, ledgered as `member.details_changed` (§5.2); the Members tab as one table over every member, with search, location and status filters with counts, offices held, sorting, and a CSV export built in the browser (§5.2); the election editor's workflow, swim lanes of who does each step (Election Admin, Auditor, the worker, the voters) showing where the election is and what its next step waits on, with the same steps as a list, and the emails to voters beside them from their counts (§6.1); who sees which link: System Admins choose the menu links, admin sections and start page of each membership state and role, within what the API allows and never locking themselves out, ledgered as `navigation.changed`, with a home page of what each signed-in person can do (§10.5), and a role's menu links hidden from everyone holding it whatever their membership gives, Register from System Admins say (§10.5); the home page laid out as a sign-in landing page, a quote about voting over a sunrise drawn for the project beside the sign-in card or the signed-in cards, the quote FDR's from his 1938 Marietta, Ohio address with its source recorded, changed or switched off by one System Admin and ledgered as `home_quote.changed` (§10.5), since moved to `/vote` as the voting home; the home page `/` as the party's link hub, managed by System Admins (profile, accent and default theme, sections and links with an icon row and a star, the Discord card with an online count the API reads from Discord), ledgered as `hub.changed`, with click counts per link and no personal data, self-hosted fonts and a light and a dark theme (§10.6), and a cover banner over the hub's profile and a photo behind every other page in place of the sunrise, under a scrim that keeps text at 4.5:1, uploaded by System Admins (§10.6); dev brought up: Terraform applied, Identity Platform configured, the api and worker released to Cloud Run with the worker ticking every minute, and the web app on Firebase Hosting (§15); the voting-open email to everyone on an election's roll, once each, recorded per person without addresses, with counts, a preview and resending in the election editor, a reminder a day before the close to those who have not voted, both through Amazon SES, and System Admins' settings for them (each on or off, the reminder's lead time, the contact, each subject and opening; ledgered), and the name all the site's email comes from (ledgered too), and for the site's other emails (welcome emails, Election Admins' and members' test emails, each on or off; ledgered), and an outbox in place of mail with the emulators, and SES's delivery reports read from SQS for every email the app sends and for Identity Platform's: each message's record (delivered, delayed, bounced, marked as spam, rejected, never opens or clicks), live counts in the editor, an Election Admin's test showing whether it arrived, addresses that bounced for good or were marked as spam not mailed again, and each round's reports ledgered after three days as `notice.delivery_reported` (§6.8), Amazon SES for every environment as the separate Terraform root `infra/terraform/aws` with a sender domain, configuration set, queue and IAM users per environment (§15), and the email setup check under Admin › Email, hourly where mail goes through SES and on request, from the SES account, sender domain, DNS, configuration set, queues and rates to three messages to SES's mailbox simulator, with each failure emailed to the alert addresses through Google (§10.12), Identity Platform's sign-in links, address confirmations and password resets sent through SES from each environment's own address once its check passes, switched by a script that keeps the SMTP key out of every file and state (§4), each member's own list of the emails sent to them and what became of each on their Account page, with a test email to themselves and trying a bounced address again, a banner while theirs is not mailed, and for Membership Admins a "Can't be emailed" flag, filter and CSV column in the Members table and on profiles (§10.12), and vote confirmations, each voter told within a minute or so that their ballot was recorded and when, never how, from the first ballot of an election to a day after its close (§6.8), and each send of election email checked before it goes (held, with the System Admins alerted, while the email setup check fails) and 30 minutes after (a send whose emails did not all reach their mail servers shown on the election's email card and alerted) (§6.8) (SES itself not yet set up in any project); the platform consistency check with Claude, once per person per election, from the ballot for voters on the roll and from the election editor for Election Admins and Auditors, comparing the proposals with each other and with the documents an Election Admin chooses for the election, any of the USTP Constitution (its Article VI is the Platform), the Transhumanist Bill of Rights, the bylaws in force and the US Constitution, each result keeping what it was compared with (§5.5; off in real projects until Q18 is settled, and not yet run against Anthropic's API); the Anthropic API key added, replaced or removed by a System Admin under Admin › Claude, tried with Anthropic first and kept in Secret Manager, where the api can store it but not read it, ledgered as `anthropic_key.changed` (§5.6), on the tab renamed Admin › API keys (2026-11-01), which also takes the FEC, Open States and Google Civic keys, each optional and used in place of the deployment's (§5.6); the election setup check with Claude, run once per version of an election by an Election Admin or Auditor, comparing its rules, offices and proposal texts with the bylaws, with its notes beside the contests on the ballot, the results and in the editor once the election is scheduled, and non-blocking seat advisories (§6.9; off in real projects until Q18 is settled, and not yet run against Anthropic's API); appointments to offices without an election, for first holders and between elections, requested by a Membership or Election Admin and approved by an Auditor, only an Active member and only to a free seat, ledgered as the public `position_term.appointed`, with Appoint in the Offices tab and on the member profile and a public Offices page (§6.4), in everyone's menu by default, the menu bar keeping one row by putting the links that do not fit behind a More button (§10.5); every page but the hub and the voting home styled like the voting home, its picture behind and the page on one card lifted off it, with 16 px text and larger headings (§10.5); the ballot list as a card per election in the voting home's style, and the list, the ballot and its Cast dialog by touch: 48 px buttons and choices, as wide as their card on a phone (§10.5), with finished votes hidden until the voter shows them (§10.5); the Register page's heading and intro and the application's two membership questions, eligibility to vote in US elections (a United States or an Allied Member) and agreement with the Core Ideals, neither ever refusing an application, all worded by Membership Admins under Admin › Registration form, each version kept and ledgered as `registration_form.changed`, and the bylaws a field of the same tab, saving them publishing their next version, blank bylaws meaning none are in force so applicants agree to none, with no separate Bylaws tab and no Word import or copies (§5.2), with the class in the Members table, its filter and CSV (§5.2), and applicants outside the United States, who give their country and need no state, city or ZIP code, with one Staying in touch box ticked to start in the US only (§5.2); teams that Active members join (at once, by asking a lead, or only when a Membership Admin adds them), each with its own description, question for people asking, size limit, members' link, colour and symbol, created, renamed and archived by Membership Admins with a first lead, and run by their leads, who decide requests, remove members and make co-leads, always keeping one lead; ledgered as `team.changed` and `team.member_changed` (§5.7); members' candidacies for public office, each declaration and change approved by a Membership Admin before the public Candidates page shows it, on a Google map of its Census district (§5.8; the map needs a Terraform apply for its key), the page opening for a signed-in member on their own area, the districts the ZIP code on their record reaches into, worked out each time and never stored (§5.8), and a Your area page listing who holds and who runs for each office there, from the FEC, the congress-legislators data and Open States and from Communications Admins' entries, each with an email the member picks from a list of templates that Membership and Communications Admins keep, fills in and sends from their own email app, and a map of their districts with who holds and runs for each (§5.12; the FEC and Open States keys need a Terraform apply), with biographies and offices held from Wikipedia and Wikidata, matched by FEC or Bioguide ID, and the ballot's contests from Google's Civic Information API while an election is loaded, the ones in no Census district listed apart, and the same candidates from public records on the public Candidates page, kept apart from members' candidacies and on the map as a ring per district, for the member's own area or any ZIP code typed (§5.8, §5.12; the Civic key needs a Terraform apply), every office of the area on both pages as compact cards, each with its district's outline drawn small and on the map, who is in office as well as who runs in the member's own area, and each person opened with their district on the map (§5.8), and in California the candidates on the state's ballot from its Secretary of State, with the seats not up this year (§5.8, §5.12), and on both pages the area's people in three sections, the Transhumanist Party's candidates first, then the member's representatives, then everyone else running, each person badged *Transhumanist* or *Your representative* and someone who is both listed in both, four people to an office's card with *Show N more* (§5.8); a sign-in log for System Admins and Auditors, each sign-in with its login, method, second factor, address and browser, kept 180 days and never ledgered, with Identity Platform's request logs (every attempt, failed ones included) kept as long in their own log bucket, and Google Analytics 4 on the public pages once a System Admin sets a measurement ID, never on the ballot, receipts, sign-in, account or admin pages, ledgered as `analytics.changed` (§10.7), and page visits: hits per page and day, and signed-in members' visits by name kept 180 days, never on the ballot or the receipt check, read by System Admins and Auditors under Admin › Security with a chart, pages, people and a CSV (§10.7); search engines: robots.txt and a sitemap from the api, open only in prod at the site's own address, `noindex` on the api and on pages behind sign-in, a description and canonical link per page, and link preview tags with a share card (§15), and link previews of their own, with a card image the api draws, for news posts, candidacies, courses, course certificates, election results, events, the Legislation page, public bills, the scorecard and members' lines on it (§15, §10.17, §5.14); issue polls anyone may answer once, signed in or not, written by Communications Admins, with results to those who answered and to everyone at the close, Active members' answers counted apart, nobody's answer kept and nothing ledgered, each with a result card, and share buttons and the result card on finished elections' results pages (§10.16); race pages, an indexable page with its own link preview for each state's federal races and each House seat, "2028 candidates in CA-12", who holds the seat and who runs from public records read for the whole state once a day and shared by every api instance, the party's own candidates first, in the sitemap and linked from the Candidates page, and a page of their own for each public-record person with an FEC or Bioguide ID, with share buttons (§5.17); the course's quizzes edited freely by Course Administrators (1 to 10 questions of 2 to 6 choices), learners told after each try which answers were right and why, and futurist portraits uploaded and kept on the site, with dead links flagged (§10.8); many courses on a course map, the party's eight added as drafts, prerequisites locking a course's quizzes (never its lessons) until the courses before it are passed, a course picker for learners and Course Administrators, each course's students with their scores, attempts, last activity and certificate but not their email, and a private conversation per student and course with the instructors (the Course Administrators), off until a Course Administrator turns it on for that student (§10.8), and the Course tab's board, where courses are dragged between squares and lines drawn from a course to the one after it, arranged as an org chart in one click, and saved together with Save map (§10.8), and a switch per course that hides it from the Courses page while it stays published and open at its address (§10.8), and five of the map's courses combined into two, Allies with The Coalition and the New York introduction with Why the New York party and Left Transhumanism, once at a release (§10.8), and every course exported at once with the course map, as one `ustp.courses` JSON file, by Course Administrators (§10.8), and the introduction taken without signing in, its quizzes marked by the api and kept in the browser until the visitor signs in, when they move into the account and earn the certificate, with a switch per course for Course Administrators (§10.8), and certificates to share: a public page with the holder's name only if they choose and never in search results, its link preview, share buttons and LinkedIn's Add to profile, the issuer named by an organization ID System and Site Admins set (§10.8); communications, run by a new Communications Admin role that also edits the Link hub: news and press releases published by one admin and ledgered, with RSS and JSON feeds for the party's bots; share buttons that open each site's own composer, counted with nothing about who; a share kit of ready-made posts for Active members; a social media calendar for the party's accounts; a public suggestions form, its senders' contact details optional and every suggestion deleted after a year; a press kit with files to download; and a registry of the party's bots, the public ones listed on the Press page (§10.9); public events kept by Communications Admins (candidate Q&As, debate nights, talks and meetups), each attended at an outside link, at a place or in the members' room, with its own page, calendar file, Google and Outlook buttons, share buttons, link preview and card, a calendar to subscribe to, and its recording once it is over, a YouTube video or an upload; partner groups named in public only once their consent is recorded, with the events they co-host; and the course embed, a page any site may frame, offered on the Partners page as an `<iframe>` snippet with the public course api (§10.17); a Reddit-style forum for Active members, discussions and proposals with threaded comments and private up and down votes (hot, new and top), moderated by Membership Admins with reasons and reports and ledgered as `forum.moderated`, from which an Election Admin puts a proposal on a draft election's ballot (§5.9); the members' room, a chat for Active members who accept its AI terms at the door (ledgered as `room.consent_changed`), kept current by long polling, with an assistant on a self-hosted model that answers `/ask` from the room's messages, decisions and action items by vector search with cited sources, `/decide`, `/todo`, `/memory` and `/forget`, a kill switch for Membership Admins ledgered as `room.assistant_switched`, Admin › Members' room where Membership and System Admins open and close the room and System Admins switch its model server on (starting it) or off (no GPU cost), ledgered as `room.settings_changed`, and edit the door's intro and terms, new terms sending everyone back to accept them, ledgered as `room.door_changed`, and messages kept 90 days, and its peer-to-peer call with whoever is speaking shown and the assistant's spoken `/joke` (§5.10; the model needs a Terraform apply with `room_model_enabled`), with an emoji picker in the composer, six emoji reactions and up and down votes on messages, totals shown and never who, going with their message (§5.10); a System Admin switch that requires two-step verification of every member, System Admins needing it on every page whatever it says (§4); the Guide, page-by-page walkthroughs for a Voter, an Election Admin, an Auditor and, shown to Site Admins only, a Site Admin, followed from a panel at the foot of every page, with "Testing alone?" boxes on a test deployment at each step that waits on an approval, saying when to act as the Test Auditor and how to switch back, and in the Site Admin's walkthrough to approve their own request after the warning (§10.11); a Site Admin approving their own two-person requests after a warning, so running and certifying an election alone, marked in the ledger, on the public record and as a warning in every results check (§10.2); a file's questions added to a draft's ballot with the editor's Import JSON, and a sample ballot on Transhumanist themes with a question of every kind, downloaded from the Elections tab (§6.7); the legislative team's Bills page and `/v1/bills`: bills in Congress found by words in their text, number, member, how far they have gone and date, sorted, opened with their actions, summaries and text, and a watchlist the team shares with tags and notes, for the teams a System Admin names, from Congress.gov and GovInfo with one api.data.gov key (§5.14), and the public Legislation page of the science, AI and longevity bills the team picks from its watchlist, each with a topic and a public summary of the team's, and a scorecard of how each member of Congress voted on their roll calls against the positions the team marks for the party, House votes from Congress.gov and Senate votes from the Senate's XML, read again by the worker every six hours, with link previews of their own and ledgered as `bills.public_changed` (§5.14; the worker's read access to the key needs a Terraform apply); the email log, every email the site sent with whom it went to, who caused it and what became of it, for System Admins under Admin › Email (§10.12), added members' welcome sign-in links from Identity Platform among them, as the adding admin's (§5.13), and the site's own welcome email carrying Identity Platform's sign-in link for the address, so one email signs the added member in to set their password (§5.13; the worker's role needs a Terraform apply), with signing in with Google (or another provider switched on) offered instead of a password in the welcome email and on the set-password page, before and after its link (§5.13); a bell in the header with each signed-in person's notifications, messages between Active members with blocking and reports to the Membership Admins, and notifications by email as each comes or in a daily or weekly digest, as each member chooses (§10.13); a switch by which each email to members waits for a System Admin's approval, the System Admins notified (§10.12); a Site Admin role with most of a System Admin's powers, changing every role but System Admin and never a System Admin's, the navigation, link hub, quote, email, security and Bills settings, but deleting no account or test voter (403), and none of the sign-in settings, API keys, the room's model server or the testing tools (§10.1), and a System Admin switch that lets Site Admins sign in without two-step verification, on by default (§4); passwords reset from the sign-in form on the app's own page and changed on the Account page, each new password checked as at sign-up (§4; the reset page needs Identity Platform's action URL set by hand); a newsletter for people not ready to join, confirmed by email, a list of its own that Membership, System and Site Admins write to from Admin › Email alone or with the members, leaving it deleting the address (§10.15), referral links for Active members credited when the application they brought is approved, with a team leaderboard for Active members (§5.18), and where visitors came from, the referring site's host and the campaign tags, counted naming nobody in the page-visits report (§10.7); checking a receipt folded into Your ballots in place of a Verify page and menu link, old `/verify` links landing there (§10.5); the admin console's sections as a side menu under five headings, each with its icon, folding into a drawer on narrow screens, with favourites starred to the top and kept in the browser (§10.1); the Your area page open to everyone, a member’s own area or that of a ZIP code anyone types, with members of Congress’s official social media accounts among each person’s links (§5.12). *Still to do:* the members' room's political analysis with Claude, then the rest of voice (§5.10); the law analysis, proposed and not started, switched on and off by System Admins for the people they choose, admins first, with settings and a budget to keep it cheap (§5.11, Q22); Claude drafting each site's version of a post, and bots the app runs itself (§10.9); stopping a member's messaging after reports, and deleting one's own message (§10.13); a roll criterion on the Core Ideals answer (§6.3); a screen-reader pass; load test; external review; mock election |
