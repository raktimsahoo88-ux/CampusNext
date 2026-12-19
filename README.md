# CampusNext — interactive campus application

A responsive campus application with Notion-backed opportunities, a Gemini assistant, and a Midnight Aurora interface. Student and coordinator access is session-authenticated when the Phase 1 server configuration is enabled.

## Run

From this directory:

```powershell
npm ci
npm start
```

Open http://127.0.0.1:4173. Run the tests with:

```powershell
npm test
```

### Configure campus authentication

The server uses PostgreSQL for campus accounts, profile preferences, OIDC login state, hashed sessions, security audit events, and persistent Campus Hub modules. Set `DATABASE_URL`, Google Workspace OIDC client credentials, `GOOGLE_OIDC_REDIRECT_URI`, and the exact `CAMPUS_EMAIL_DOMAINS` allowlist in the server environment or a secret manager. Set `PUBLIC_ORIGIN` to the canonical HTTPS origin when TLS terminates at a reverse proxy. Before deploying a release, run `npm run db:migrate` once as a release job using `DATABASE_MIGRATION_URL`; it is required in every environment and never falls back to `DATABASE_URL`. For local migrations, configure the separate migration URL in your local process environment or local environment file; `DATABASE_URL` remains exclusively for the runtime pool. The migration runner serializes releases with a PostgreSQL advisory lock. Web-server startup only verifies the migration ledger and exits before listening if migrations are missing or inconsistent; it never runs or repairs migrations. Configure the hosting pipeline to stop deployment when the release command fails. Production startup requires PostgreSQL; production cookies are Secure and the development demo login is disabled.

#### Database connection budget

`DATABASE_POOL_SIZE` is the maximum pool size per application process. Choose it using the maximum number of application replicas, and include connections reserved for migration and operational work. Keep the total within the database's usable connection limit using this formula:

`pool size × maximum application replicas + migration/operations connections ≤ usable database connection limit`

Check the usable limit and deployment replica maximum with the database and hosting provider administrators; this project does not assume fixed values.

Production API rate limits use shared PostgreSQL counters. Set `RATE_LIMIT_HMAC_KEY` to a randomly generated secret of at least 32 bytes in the deployment secret manager; do not reuse an OIDC or database credential. Forwarded client IP headers are ignored unless `TRUSTED_PROXY_CIDRS` lists verified proxy networks. Rate-limit counters use fixed windows and a bounded slot table; slot collisions can conservatively throttle unrelated clients. If the shared database counter store is unavailable, protected expensive requests fail closed. Initial per-route limits are conservative defaults and should be reviewed against real campus traffic before launch.

When event moderation is configured with `OPENAI_API_KEY`, normal successful approve/reject decisions continue through the existing flow. If moderation is unavailable or returns an invalid result, CampusNext stores the submission in Notion with **Published** unchecked and returns a pending-review response only after Notion confirms the draft. Review and publish the draft in the connected Notion database; a failed draft save is reported as unavailable and is never described as pending.

Coordinator access is managed by explicitly authorized identity administrators and is tied to a verified provider identity: Google issuer plus subject, or Microsoft tenant plus object ID. Email claims do not grant coordinator access. Existing identifiable coordinator identities enter a 60-day pending-review period; administrators must approve each grant to make it permanent. Unmapped accounts appear in the administrator review panel and are not granted access from email alone. A browser request or profile update cannot grant a coordinator role. Do not send credentials or secrets in chat or commit them to source control.

For local UI testing without Google or PostgreSQL, set `CAMPUSNEXT_DEMO_AUTH=true` in a non-production environment. This enables synthetic demo accounts, the **Create demo student profile** onboarding flow, and an email/password demo form. The form accepts any syntactically valid email and non-empty password as UI inputs only; those values are not sent to CampusNext, verified, or stored. It does not register real accounts, and demo sessions are temporary. Demo sign-in is disabled in production. The default server bind is `127.0.0.1`; set `HOST` explicitly only when a trusted deployment requires another interface.

The account profile and onboarding preferences are persisted in PostgreSQL. Existing prototype workspace activity remains browser-local and is namespaced per authenticated user; the development demo keeps the bundled sample workspace.

## Deploy to GitHub Pages

The repository includes a GitHub Actions workflow that publishes the static CampusNext interface when changes are pushed to `main` or `master`, or when run manually. In the repository's **Settings → Pages**, set the build and deployment source to **GitHub Actions**. The workflow publishes only the browser app files; it does not publish `.env.local`, the Node server, or the Notion adapter.

GitHub Pages does not run the Node server, so Notion sync and other `/api/notion/*` endpoints will remain unavailable on the Pages deployment. Keep using `node server.js` locally for the server-backed prototype, or deploy the server separately to enable those endpoints. Never put a Notion API key in browser code or GitHub Pages.

## Connect Notion

CampusNext uses a server-side Notion connection for opportunities and events. The API token stays in the ignored `.env.local` file. The Notion plugin in Codex and this application connection are separate.

The connected workspace page is [CampusNext](https://www.notion.so/3ed0267559c7808b9282c73280f3bef7). Its [Opportunities & Events database](https://app.notion.com/p/2518d85ee14b4716ab272abe6d559605) has been created and configured locally. No example events are automatically published to it.

### Use it

1. Run `npm start` and open http://127.0.0.1:4173.
2. In Coordinator → Settings, check the connection and use **Sync opportunities from Notion**. The app also syncs on load and every 60 seconds while the tab is visible and you are not editing a form or dialog.
3. In Coordinator → Opportunities, use **Publish to Notion** to copy an existing local opportunity, or **Import announcement** to review and publish a new one. Drafts and failed submissions are retained locally; a save is only reported after Notion acknowledges it.
4. Use **Open in Notion** to manage descriptions, dates, organizers, requirements and perk conditions. Check **Published** to include a record in student discovery. New Notion rows default to unpublished.
5. **Review / update** saves deadline changes to Notion. A changed deadline creates a review notice in CampusNext. Personal task dates change only after the student accepts them.

Sync retains local records and saved-plan references. Records removed from Notion leave discovery but keep their cached record for existing plans. Application IDs keep a repeated publish from creating another row within this local server. The server checks the last edited timestamp before deadline updates and reports a conflict for a stale record. Notion does not offer an atomic compare-and-set here, so a simultaneous edit between the check and write remains possible. Writes are serialized within one server process; distributed queues are not implemented.

### Set up another workspace

Copy [.env.example](.env.example) to `.env.local` and set `NOTION_API_KEY`. Create a Notion internal connection with read, insert and update content capabilities. Share the intended parent page with it using **••• → Connections**. See [Notion authorization](https://developers.notion.com/guides/get-started/authorization).

Run:

```powershell
npm run notion:setup -- --parent "YOUR_SHARED_NOTION_PAGE_URL"
npm run notion:check
npm start
```

The setup script creates an **Opportunities & Events** database with the schema in `notion-schema.js`, or reuses a matching child database. It stores its data-source ID and the parent ID in `.env.local` while preserving the token. Re-running setup does not seed data. Restart the server after changing settings. Alternatively set a known `NOTION_OPPORTUNITIES_DATA_SOURCE_ID` directly. API version defaults to `2026-03-11` and can be overridden with `NOTION_VERSION`.

The server only serves an explicit list of browser assets, rejects cross-origin writes, and requires a valid session for application APIs. Notion and Gemini API keys remain server-side. Use a dedicated Notion data source containing shareable campus opportunities.

The authenticated **Campus Hub** adds PostgreSQL-backed timetables and reminders, Notion-event registrations and waitlists, attendance QR codes, project teams/tasks/announcements, moderated community discussions, clubs, notes and resource links, verified campus locations, notifications, portfolios, lost-and-found claims, analytics, gamification and privacy/accessibility preferences. Coordinator-only tools manage event capacity, locations, clubs and content moderation. Campus-managed information starts empty; coordinators must enter verified campus locations and clubs. Documents are represented by HTTPS links; CampusNext does not store uploaded files. The pre-existing sample workspace (including its demo tasks and streak history) remains browser-local and is not mixed with persistent Campus Hub records. Development demo users cannot access persistent modules.

The prototype uses a fixed demonstration date of **3 October 2026**. Its bundled people, events and historical progress are synthetic. Profile → Reset demo restores that local dataset; it does not remove Notion records.

## Designed experiences

| Specification | Implemented experience |
| --- | --- |
| S02 Today | Personal greeting, featured discovery, streak summary, accepted tasks, source-change notice and calendar |
| S03 Explore | Search, category, saved view, independent food/goodies filters with AND behavior, event cards and conditions |
| S04/S05 Opportunity and readiness | Eligibility, source inspection, three-state self-reported checklist, suggested/accepted plans and editable dates |
| S06 Tasks | Upcoming, blocked and completed states; dependency checks; evidence submission and approval |
| S07 Teams | Opted-in sample collaborators, pending invitations, explicit acceptance/decline and membership withdrawal |
| S08 Streaks | Daily-credit ledger, weekly freezes, current/longest counts, badges and a sample buddy interaction |
| S09 Ask | Deterministic lookup of sample tasks, perks and changes, with links to source records and explicit unknown answers |
| S10 Changes | Previous/updated source deadline, impact explanation, reviewed task dates and keep-my-plan action |
| S11 Profile | Interests, skills, availability, discovery/streak privacy preferences, account role display, development-demo role switch and reset |
| S12 Outcomes | Self-reported participation, evidence and lessons; coordinator confirmation is separate |
| C01–C04 Coordinator | Overview, review queue, manual source review, local publication, deadline updates, participation and task approval |
| A01 Health | Explicit disconnected state and explanation of local persistence |

The light theme uses restrained teal, neutral surfaces, gentle sage/lavender/ochre artwork, reusable cards, semantic buttons and native dialogs. Desktop uses persistent left navigation; mobile uses bottom navigation. Illustrations are native SVG and the interface has no remote asset dependency. Reduced-motion preferences are supported.

## Demonstration sequence

1. Explore → enable Food and Goodies. Both conditions must hold; unknown stock remains disclosed.
2. Open Open Source Saturday → Save → Review suggested plan → Accept plan.
3. Tasks → complete an eligible task. Dependent work becomes available; repeated task completion does not earn additional credit.
4. Teams → accept Ishita's invitation. Outgoing invitations remain pending.
5. Today → Review change → accept reviewed dates or preserve the current plan.
6. On an opportunity, record an outcome with evidence.
7. Profile → Switch to coordinator → Participation → review evidence.
8. Coordinator → Import announcement → save an incomplete draft, reopen it, correct fields, verify the source and publish locally.

## Proposed production system

```mermaid
flowchart LR
  UI[Student / coordinator interface] --> API[Authenticated API and record authorization]
  API --> Services[Discovery, readiness, teams, tasks, outcomes]
  Services --> Queue[Idempotent operation queue]
  Queue --> Notion[Scoped Notion data sources and pages]
  Notion --> Sync[Revision polling / change detection]
  Sync --> Index[Authorized derived cache and search]
  Index --> Services
  Sync --> Proposals[Impact analysis and owner-reviewed proposals]
  Services --> Ledger[Activity / credit / freeze ledger]
  Ledger --> Queue
  API --> AI[Source-grounded extraction and draft proposals]
  AI --> Review[Human review]
  Review --> Services
```

For implementation, use the PRD's domain entities and authorization boundaries. Each record needs a stable application ID, institution and visibility scope, source revision, Notion page ID and synchronization state. Saves are unique per student/opportunity; invitations per pair/opportunity; activity by logical contribution; daily credit by student/campus date. A queue operation retains its identity across retries. Verified source edits update campus facts immediately while personal task edits remain proposals.

## Honest implementation boundary

Phase 1 provides a secure foundation: Google Workspace OIDC with state, nonce, and PKCE checks; campus-domain verification; PostgreSQL accounts and profile persistence; hashed, expiring sessions; server-assigned coordinator roles; authenticated APIs; and role checks for event and Notion writes. Workspace/demo actions that are not backed by these APIs remain local. The development demo is synthetic and is disabled in production.

### Phase 2: dashboard and campus assistant

The Today dashboard summarizes published upcoming opportunities, the signed-in student's local task and deadline state, pending deadline changes and invitations, and qualifying activity from the existing contribution ledger. Its event data uses the existing Notion sync; the prototype's fixed demonstration calendar remains unchanged. The activity chart is derived from recorded credits and does not add synthetic activity.

The Gemini assistant receives a bounded allowlist of published event details, the current student's own task summaries, and pending deadline updates. It does not receive account IDs, email addresses, other students' profiles, task evidence, or teammate names. The signed-in user's course, interests, skills, and availability are included only when that user asks about their own profile. Conversation history remains in memory for the current browser session and is cleared on sign-out. The model is instructed to avoid unsupported campus claims and label sample records, but generated text is not a deterministic source-of-truth validator.

### Phase 3: persistent Campus Hub modules

The hub uses the existing campus authentication and PostgreSQL account boundary; private records are filtered by owner or active team/club membership, while coordinator actions are checked on the server. Event listings continue to come from Notion. Registrations, capacity, waitlists, QR attendance, reminders, team work, moderation, clubs, resources, maps, notifications, portfolios, lost-and-found workflows, gamification and preferences are stored in PostgreSQL. Migration `003_team_announcements.sql` adds durable project-team updates. The public portfolio endpoint returns only enabled, explicitly public fields.

The installed implementation does not upload documents or photos; it accepts validated HTTPS resource/evidence/photo links. No campus locations, clubs, events or student records are seeded by the hub. A production PostgreSQL service, Google Workspace OAuth credentials and the institution's domain/coordinator allowlists still need to be configured and verified. Source OCR, AI extraction, distributed queueing and complete replay of the legacy local buddy/freeze history remain outside this phase.

The sample buddy count is seeded separately, with a clearly labeled simulation for today's contribution. It does not implement the PRD's complete historical pair replay. Real accounts start with an empty workspace and must complete onboarding; synthetic sample progress is available only through the opt-in development demo.

## Verification

The Node test suite covers domain rules, Notion mapping and synchronization, PGlite-backed migrations and profile/session persistence, mocked Google OIDC validation, authenticated Campus Hub persistence/authorization/privacy flows, security headers, and local HTTP boundaries. The OIDC provider is mocked in automated tests; live Google Workspace sign-in and a separately provisioned PostgreSQL service require campus credentials/infrastructure and have not been verified here.
