# Development guide

Everything a contributor needs to run, test and change SoulLedger locally. The front-page
[README](../README.md) is the short version; [`CONTRIBUTING.md`](../CONTRIBUTING.md) covers the workflow
for a pull request. `CLAUDE.md` at the repository root is the maintainer's working notes for AI coding
agents; you do not need to read it.

**Contents:** [Architecture](#architecture) · [Domain model notes](#domain-model-notes) · [Quick start](#quick-start) ·
[Signing in locally](#signing-in-locally) · [API and authentication](#api-and-authentication) ·
[Tech stack](#tech-stack) · [Engineering contracts](#engineering-contracts-and-design-system) ·
[Testing, gates and CI](#testing-gates-and-ci) · [Repository layout](#repository-layout)

---

## Architecture

```
Frontend (Next.js 16, App Router)  →  http://localhost:3333
Backend  (Django 5 + DRF)          →  http://localhost:8000/api/v1/
API docs (drf-spectacular)         →  http://localhost:8000/api/docs/
Health                             →  http://localhost:8000/health/  and /health/detailed/
WebSocket (channels + daphne)      →  ws://localhost:8000/ws/notifications/
Soul app (Expo / React Native)     →  expo start (mobile/, iOS and Android simulators; a dev client, not Expo Go)
Synapse (letters)                  →  :8008   (loopback only, no federation)
PostgreSQL 16                      →  :5432   (SQLite fallback for local dev)
Redis 7                            →  :6379   (channel layer + Celery broker)
```

**Multi-tenancy.** A `Tenant` is an administrative record; a civilization is a
claim about what happens to the dead. The mapping between them lives in exactly
one place, `TENANT_CIVILIZATION` in `backend/apps/souls/models.py`. Row-level
isolation is **not** in the ORM: `TenantManager` in `apps/tenants/managers.py`
filters soft deletes only (`is_deleted=False`); the name is a leftover. Isolation
lives entirely in the view layer, in `apps/core/tenant.py::scope_to_tenant`
(every request except the hall-less ADMIN's is narrowed to `request.tenant`, a missing field denies; since 2026-10-29 a hall-bound ADMIN is narrowed too),
and the meta-test in `tests/test_tenant_scoping_contract.py` pins every ViewSet to it.
The `contextvars` tenant exists so `apps/audit/signals.py` can attribute a
write, not so queries filter themselves.

**Permissions.** Six roles (ADMIN / MODERATOR / JUDGE / GUARDIAN / VIEWER / SOUL,
`backend/apps/authentication/models.py:56-67`; SOUL is the soul itself, never assignable
and kept out of every officer endpoint) over
codename-based permissions, plus `RoleDataScope` for row visibility and
`FieldPermission` for per-field visibility. API enforcement is via
`CodenameViewSetMixin`; the frontend mirrors it with `RequirePermission` /
`RequireButton` for UI gating. The frontend gate is cosmetic — the backend check
is the real one. `/permissions` is a role×codename matrix rather than a
per-role picker, with a three-tier save guard (privilege escalation, and a
paradoxical count/grant mismatch, among the checks) before a save is allowed
through. Each role carries a `user_count` and an optimistic-lock `version`; of
two concurrent saves, the one that lands second is rejected on a version
conflict instead of silently clobbering the first.

**Bilingual chrome.** Menu names, breadcrumbs and role names are free-text
database content with no translation field, so they stay in Chinese regardless
of the active locale (`en`/`egy`) — deliberately, not a missed translation.
Instead, the breadcrumb trail and each page's H1 pair the translated label with
the Chinese original when the locale differs
(see [`frontend/src/lib/menuI18n.ts`](../frontend/src/lib/menuI18n.ts)), and sidebar
icons are required to be unique within their parent, since the icon is the only
identification channel available in a locale that can't read the Chinese label.

**About `egy` (shown as Kemet).** It is an interface language assembled from
simplified transliterations of Middle Egyptian roots in modern word order, for
demonstration. **It is not real ancient Egyptian**: it has no Egyptian grammar,
some of its words are real words stretched far from their meaning, and some are
coinages. The root-by-root source check and the list of known problems are in
[`docs/lore-verification/egy-lexicon-roots.md`](lore-verification/egy-lexicon-roots.md)
(written in Chinese).

**Events and realtime.**

```
Service → EventBus → HandlerRegistry → ChannelLayer (Redis) → Consumer → Frontend cache invalidation
```

Handlers can subscribe by event type, by domain, or globally; dispatch is O(1)
through the registry. Domains currently emitting: soul, workflow, notification,
dispatch, deathsync, social, scheduler.

**WebSocket and webhooks do not subscribe to the same set.** scheduler is
WebSocket-only: a run heartbeat every five minutes is operator telemetry, not
something an external integration subscribes to. The one exception is registered
by event type — `SCHEDULER_RUN_FAILED` (a tenant's run reached FAILURE or LOST)
is delivered to webhooks; a GLOBAL run never emits it, because it belongs to no
tenant.

**Soul state machine** (`SoulState` in `backend/apps/souls/models.py`):

```
ALIVE → JUDGING → DISPOSED → REINCARNATING → ALIVE (next cycle)
                     ├──→ SETTLED   (absorbing — eternal disposition)
                     └──→ LOST      (suspended; the soul's app is read-only)
```

`SETTLED` is deliberately absorbing: unlike `DISPOSED`, it does not keep `LOST`
reachable. Settlement correction (the `souls/` row of the API table) is not a state
transition: it reverts a SETTLED soul to DISPOSED to fix a data-entry error, requires a
reason, and is audited separately.

## Domain model notes

The four readings are summarized in the [README](../README.md#why-the-four-civilizations-are-not-one-system); the code is
[`backend/apps/ledger/readings.py`](../backend/apps/ledger/readings.py).

A soul whose tenant is not mapped to a cosmology gets no reading at all — an
explicit refusal rather than a fallback to somebody else's arithmetic.

The same principle runs through the ledger's decay rule
(`backend/apps/ledger/services.py`): karma decays at 1%/year for Chinese and
Egyptian souls and **not at all** for European ones, because the published
European label denies decay outright. Decay is anchored to the soul's death date,
not to today, so a 612 BCE deed is not eroded to nothing by the mere passage of
civilizational time.

This distinction is not backend-only. The soul detail page's `SoulReadingPanel`
([`frontend/src/components/souls/SoulReadingPanel.tsx`](../frontend/src/components/souls/SoulReadingPanel.tsx))
switches on `reading.kind` and renders each shape differently: Chinese gets a net
figure with a trend, Egyptian renders "not heavier than" as a ratio rather than a
badge that would read "fail" for nearly every soul forever, European keeps culpa
and poena visually separate and, when poena is unavailable, shows why rather than
a 0. The souls list's Balance column follows the same rule — only Chinese souls
get a net number; every other civilization gets an em dash rather than a
borrowed reading.

Dates carry two severities. `death_before_birth`, `implausible_lifespan` and
`event_before_birth` are ERRORs — the write is refused outright.
`event_after_death` (a record entered after the soul's death — legitimately
common: posthumous judgments, deeds recorded after the fact) is a WARNING: it's
let through and stays visible in the detail page's `DateProblemsPanel`, where an
operator can mark it reviewed. That mark is bound to a fingerprint of the exact
pair of dates it was reviewed against — if either date is edited afterward, the
mark stops applying and the warning reappears, rather than a plain boolean
silently hiding a warning that is now about different dates. The souls list marks
affected rows with ⊘/△ and offers a one-click filter for them.

---

## Quick start

**Prerequisites:** Python 3.11+ (with `uv`), Node.js ≥ 20.9 (root `.nvmrc`), and Docker
if you want PostgreSQL and Redis locally.

### Backend

```bash
cd backend
cp .env.example .env
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python --no-deps -r requirements.lock -r requirements-dev.txt
.venv/bin/python manage.py migrate
.venv/bin/python manage.py runserver 0.0.0.0:8000
```

No `uv`: `python3.11 -m venv .venv`, then `.venv/bin/pip install --no-deps -r requirements.lock -r requirements-dev.txt`.

With no `DATABASE_URL` set, Django falls back to SQLite at `backend/db.sqlite3`,
so this works with nothing else running. (SQLite is rejected outright when
`DEBUG=False`.) Redis is only needed for WebSockets and Celery — the REST API
runs without it.

### Frontend

> **Node ≥ 20.9** (`frontend/package.json` `engines`). Next 16 requires it at build
> time, and `eslint.config.mjs` derives its root from `import.meta.url`. On Node 18
> this lint config once **crashed during rule loading and exited 2** — and exit 2 is
> indistinguishable from 0 once it passes through a pipe. If `npm run lint` behaves
> strangely, check `node --version` first.

> **Install at the repository root, not inside `frontend/`.** This is an npm workspaces
> repo (root + `frontend/` + `packages/*` + `mobile/`) and the only lockfile is the root
> `package-lock.json` — there is none under `frontend/`, so `cd frontend && npm ci`
> simply fails.
>
> Also: npm honours `overrides` only in the package it installs from. The pins in the
> root `package.json` (`sharp` closes an advisory, `nwsapi` closes a 40x test-speed
> regression) live there for that reason, with the evidence in `_overrides_notes` in
> the same file. Do not copy them into `frontend/package.json` — a copy used to sit
> there, did nothing, and looked like it was working.

```bash
# Repository root. Use npm 11, not the npm 10 that ships with nvm's node 20 (it exits 0
# yet installs no typescript and no .bin); measured 2026-09-17
npx -y npm@11 ci
npm rebuild @parcel/watcher unrs-resolver fsevents @sentry/cli   # npm 11 skips install scripts
git checkout -- package-lock.json   # npm ci strips the lockfile's libc fields; restore it
npm run dev --workspace frontend   # already pins PORT=3333
```

### Soul app and officer app

```bash
npm run --workspace mobile android              # soul app; or ios — that is expo run:*, which builds and installs the dev client
npm run --workspace @soulledger/officer android # officer app (`mobile-officer/`)
```

What the two apps share as code lives in `packages/mobile-ui` (the officer app takes it through
`mobile-officer/src/shared.ts`); the officer app imports no file under `mobile/`. It does use the soul app's
`jest.setup.shared.js`, `metro.base.js`, `plugins/` and `modules/`, so a change under `mobile/` can still affect it. After changing `app.json` plugins (permission strings, a new native
module) run `npx expo prebuild --platform ios|android --no-install` first. Rebuild the dev client only when a
native dependency or an `app.json` plugin changed; a JS change needs only Metro.

#### Two things left undone on purpose (decided 2026-10-10; do them before a real device)

Both apps are wired for these; only the step that needs your own account is missing. Neither affects
simulator work.

1. **Push on a real device: register the Expo projects.** Neither `app.json` has `extra.eas.projectId`,
   so on a real phone push is treated as unavailable (no crash, nothing arrives). Run `eas login`, then
   `eas init` in `mobile/` and in `mobile-officer/`, and commit the two `app.json` changes. This only
   registers the projects; it is not an EAS build. iOS push also needs a paid Apple developer account.
2. **Crash reports: set the Sentry DSNs.** Without a DSN the SDK is never initialised. Create two React
   Native projects on sentry.io, put `EXPO_PUBLIC_SENTRY_DSN_SOUL=<DSN>` in `mobile/.env` and
   `EXPO_PUBLIC_SENTRY_DSN_OFFICER=<DSN>` in `mobile-officer/.env` (both gitignored), and rebuild the dev
   clients. Uploading source maps at release time is not configured.

After a native dependency changes (e.g. `expo-image-picker`, `expo-image-manipulator`),
run that again to rebuild the dev client. `expo start --clear` only swaps the JS bundle;
it does not add native modules to the installed app.

### PostgreSQL + Redis (optional, matches CI)

```bash
docker compose up -d db redis   # postgres:16-alpine on :5432, redis:7-alpine on :6379
```

The ports are published by `docker-compose.override.yml`, which a bare
`docker compose up` reads on its own; `DB_PASSWORD` comes from the root `.env`
(see `.env.example`).

Then point the backend at it, e.g.
`DATABASE_URL=postgres://soulledger:devpassword@localhost:5432/soulledger`.

### Whole stack in Docker

```bash
docker compose up    # root docker-compose.yml: db, redis, backend, celery, celery-beat, synapse, frontend
```

Requires `DB_PASSWORD` and `SECRET_KEY` in the environment. This path runs
migrations and seeds all four civilizations on boot.

The production stack (nginx, first TLS issuance and renewal, backup and restore, off-site
copy and alerts, restore drill, RPO/RTO, rollback, `/metrics/` and log format, retention, key
rotation) is in [`docs/DEPLOYMENT.md`](DEPLOYMENT.md), whose first section is the go-live
checklist.

### Seed data

The root compose file's one-shot `migrate` service runs `python manage.py migrate`
then `python manage.py seed_mythology` before the backend starts; the latter loads realms and actors for all four
civilizations. It used to run `python scripts/seed_chinese_data.py` — a second
hand-maintained copy of the same tables, where every edit had to be remembered
twice and the copy docker ran was the one no test covered. That script is gone;
the command is the only seeding entry point. Further seeding also lives in
Django management commands:

```bash
cd backend   # the interpreter is backend/.venv, not whatever `python` is on PATH
.venv/bin/python manage.py seed_tenants               # CN_DIYU, EU_HEAVEN_HELL, EG_DUAT, GR_HADES
.venv/bin/python manage.py seed_mythology             # realms + actors, all four (idempotent)
.venv/bin/python manage.py seed_workflow_templates
.venv/bin/python manage.py seed_field_permissions
.venv/bin/python manage.py init_organizations
.venv/bin/python manage.py create_api_key             # for the Death Sync external API
.venv/bin/python manage.py sync_permissions           # create missing permission codenames and their
                                                      # default grants; run after a deploy that adds
                                                      # codenames (--dry-run lists, writes nothing)
```

Maintenance commands (can also be run by hand):

```bash
.venv/bin/python manage.py cleanup_orphan_post_media  # delete circle images uploaded but never attached to a post
.venv/bin/python manage.py process_workflow_timeouts  # fire due per-node workflow timeouts (escalate / auto-reject / notify)
.venv/bin/python manage.py reconcile_inbox            # recompute each hall-inbox conversation's latest message from Synapse
```

### Convenience scripts

```bash
bash scripts/install-hooks.sh  # installs the git hooks; see [Testing, gates and CI](#testing-gates-and-ci)
```

## Signing in locally

A fresh database has no officer who can sign in. Two ways to get one:

- **`seed_dev_users`**. One command that creates one
  sign-in account for each of the six roles (ADMIN, MODERATOR, JUDGE, GUARDIAN, VIEWER, and a SOUL account
  for the soul app). It refuses to run unless `DEBUG=True`, so it cannot create accounts on a real deployment.

  ```bash
  cd backend && .venv/bin/python manage.py seed_dev_users
  ```

  It prints the accounts it created. Sign in at <http://localhost:3333>.
- **Django's own command**, for a single admin account:

  ```bash
  cd backend && .venv/bin/python manage.py createsuperuser
  ```

Run `seed_tenants` and `seed_mythology` first (see [Seed data](#seed-data)) so there are halls to belong to.

You do not need a local backend to look around: the [live demo](https://soulledger.tardisyuan.ltd) is
the front end on recorded data, with a one-click sign-in for every role.

---

## API and authentication

Everything is under `/api/v1/`. The generated OpenAPI schema at `/api/schema/` and the
Swagger UI at `/api/docs/` are authoritative; the table below is a map, not a contract.

**Three kinds of credential, none accepted in another's place:**

| Who | How | Where it gets in |
|---|---|---|
| Officer | `Authorization: Bearer <access>` (a simplejwt token from `auth/`) | The default authentication class, `OfficerJWTAuthentication`: every officer endpoint; soul tokens and the SOUL role get 403 |
| The soul itself | `Authorization: Bearer <access>` (issued by `soul-auth/`, `token_type` `soul_access`) | Only the endpoints under `me/` (`SoulJWTAuthentication`) |
| External system | `Authorization: ApiKey <key>` | Only the `death-sync/` registration, status and webhook endpoints, gated by capability flags |

The tenant is read from the officer JWT's `tenant_code` claim; there is no separate
tenant header. The boundary between the three is written up at the top of
[`backend/apps/soul_accounts/authentication.py`](../backend/apps/soul_accounts/authentication.py).

| Prefix | App |
|---|---|
| `auth/`, `users/` | JWT login/refresh, officer two-step verification (`auth/mfa/`), user management, login log (`auth/login-logs/`, read-only, ADMIN only) |
| `recycle-bin/` | Recycle bin: list, restore and hard-delete soft-deleted records |
| `souls/` | Soul CRUD plus state transitions, settlement correction (`{id}/correct_settlement/`, SETTLED souls only, needs `soul.correct_settlement`) |
| `ledger/` | Merit/demerit records, balance, decay, per-civilization reading |
| `judgment/`, `disposition/`, `reincarnation/` | The judgment pipeline |
| `realms/`, `actors/` | Afterlife geography and its personnel |
| `dispatch/` | Cross-realm soul transfer, with approval |
| `workflows/`, `nodes/`, `workflow/templates/` | Approval workflow engine |
| `perm/`, `menus/`, `organizations/`, `tenants/` | RBAC, navigation, org chart, tenants (court settings at `tenants/{code}/settings/`, ADMIN only) |
| `audit-logs/`, `events/`, `notifications/` | Audit trail, event log, notifications |
| `death-sync/` | External death-registration API (API key + HMAC-signed webhooks; key management at `death-sync/api-keys/`); integration guide in [`docs/INTEGRATION.md`](INTEGRATION.md) |
| `social/`, `social-moderation/` | Posts, comments, reactions, follows, profiles, and content moderation |
| `sentence-plans/` | Sentence plans and their amendment requests |
| `scheduler/` | Scheduled jobs and run history (`runs/` takes several statuses, a time range and a search) |
| `soul-accounts/`, `soul-auth/`, `me/` | Soul account provisioning and credential handover (including the printable slip, `credentials/{id}/print-slip/`, which never returns the password), soul-side login (password, two-step `mfa/verify/`, this phone's credential `device-login/`), a soul's own endpoints (push tokens, letters, assistant, circle, two-step `me/mfa/`, face sign-in `me/device-login/`) |
| `chat/` | Letters: Matrix credentials minted by the backend, and Synapse's new-message hook |
| `assist/`, `assist-admin/` | The officer-side assistant; the assistant management page (ADMIN only) |
| `social-media/<uuid>/` | File exit for circle post images (signed URL, visibility re-checked on every request) |

The ledger reading described above is served from
`GET /api/v1/ledger/balance/{soul_id}/`. The response carries both
`karmic_balance` (the raw net total, which the rest of the system routes on) and
`reading` (the instrument this soul's own cosmology uses). **Anything shown to a
user should use `reading`.**

---

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 16, React 19, TypeScript 5, Tailwind CSS 4, TanStack Query v5, @xyflow/react (workflow canvas), class-variance-authority; charts are drawn with divs / CSS, no chart library |
| Type | next/font + Archivo / Source Serif 4 / IBM Plex Mono; `@fontsource-variable/noto-sans-sc` and `-serif-sc` self-hosted (101 `unicode-range` slices each, so a browser fetches only what a page uses) |
| Backend | Django 5, Django REST Framework, drf-spectacular, channels + daphne |
| Database | PostgreSQL 16 (Docker/production, pgvector for assistant retrieval), SQLite (local default) |
| Soul app | Expo SDK 57 + React Native (`mobile/`, sharing packages/core with the web) |
| Letters | Matrix / Synapse v1.161 (loopback only, no federation) |
| Realtime | WebSocket via channels with channels-redis |
| Async | Celery 5 + django-celery-beat, Redis broker |
| Auth | djangorestframework-simplejwt (separate officer and soul tokens), plus API keys for Death Sync |
| Testing | pytest + pytest-django + pytest-cov + factory-boy; Jest + React Testing Library; vitest; Playwright |
| Tooling | ruff, ESLint, TypeScript, Sentry, structlog |

**There are two copies of React here.** The web production build and jest use the
one Next vendors (`next/dist/compiled/react`; `frontend/jest.config.js` maps
`react` / `react-dom` onto it, and `jestRunsNextVendoredReact.test.ts` pins that);
`packages/core`'s vitest and `mobile/` use the installed react 19.2.3. Expo 57
pins 19.2.3 and every Next release vendors only a canary, so the two cannot be the
same version — upgrading next also swaps the React the web tests run on.

---

## Engineering contracts and design system

### Two conventions that bite

**The indentation of `packages/core/src/config/workflow-templates.ts` is a backend
contract.** Three backend tests (`test_workflow_template_cast.py`,
`test_workflow_preset_node_types.py`, `test_workflow_template_priority.py`) open
this frontend file by hardcoded path and regex its *layout* — two-space keys,
four-space fields, one-line node literals. All 499 of its lines (2026-10-08) are load-bearing text.
**Running `prettier` over it silently breaks those three backend tests.**

**`min-h-screen` belongs only to routes outside `AppLayout`.** `AppLayout` hands a
page a `min-h-[calc(100vh-4rem)]` slot; writing `min-h-screen` inside it nests 100vh
in 100vh−4rem, which is 64px of dead scroll on every route — no error, no type
error, no failing assertion. `src/__tests__/viewportHeightContract.test.ts` guards it.


### Type, colour and components

The numbers (type steps, spacing, radii, colours) live in
[`frontend/app/globals.css`](../frontend/app/globals.css); the reasons for them are in
[`DESIGN.md`](../DESIGN.md). They are not repeated here, because a copy in a README goes stale — this one did.

**Serif marks what someone said** — transcribed articles, confession text, the reasoning of a judgment, the
opinion of a cross-civilization panel. Every label, table, button and figure is sans.

**The four cosmologies are told apart by how each numbers its own articles, not by
colour**: 功過格 is `救濟門 · 十七` (gate and article in Han numerals — *not* 卷, which
《太微仙君功過格》 does not have); the *Inferno* is `IX · XXVI`; the Negative Confession
is `§ 27 / 42` (**the denominator is printed** — the system means nothing unless all
forty-two are answered); Plato is a Stephanus page, `523a`. See
[`packages/core/src/config/civilizationSigil.ts`](../packages/core/src/config/civilizationSigil.ts).

`/corpus` browses those 172 articles (Chinese 功過格 74, Egyptian Negative
Confession 42, European Deadly Sins 7 + Inferno 26, Greek Gorgias 12 + Republic/Er
11 — each count matches `CORPUS_PROVENANCE` in
`backend/apps/actors/mythology/__init__.py`, which
`backend/tests/test_corpus_provenance.py` checks against a real seed run). Before it they surfaced only inside the
judgment page's citation picker — 172 researched articles with nowhere to read them.
The right rail's "cited by" lists the judgments citing the article (count and list come from
the same set of judgments the caller can see), and an officer holding `judgment.execute` can
"insert into the judgment desk" to cite it on one of their open cases (`frontend/app/corpus/page.tsx`).

### The rules are enforced by lint, not by discipline

Tailwind's `theme.extend` can add and override but not remove: `text-sm` still
resolves, `rounded-lg` still resolves (to 0). So the type scale, the spacing
steps and the radii are all **restrictions**, and a restriction has no
expression in Tailwind — only lint can impose it. `frontend/eslint.config.mjs`
carries seven custom rules (type-scale / spacing-rhythm / dead-radius / no-page-shadow /
no-raw-palette / no-hex-colour / no-styles-in-csstext) plus jsx-a11y, all at `error`.

`npm run lint` is `eslint . --max-warnings 0` in both `frontend` and `packages/core`
(until 2026-09-05 it was a bare `eslint .`, which exits 0 when only warnings exist).
Migration relief is a **baseline**: `frontend/eslint.design-guard-baseline.json` records
each file's current violation count, and it fires in **both** directions — a count that
drops below its budget is as red as one that exceeds it, because a stale baseline is an
unwatched gap.

---

## Testing, gates and CI

**One workflow checks code, and not on pull requests.** (`pr-checks.yml`, a cheap per-PR check added
2026-11-14, never ran and was deleted on 2026-11-26.)

- **`ci.yml` is the full suite**: daily on main at 03:00 UTC (skipped only when main has no commit from the last
  24 hours *and* the previous scheduled run was green), on a pushed `v*` tag, and by hand. `security.yml` runs weekly (Monday 04:00 UTC) and by hand.
  The full suite does not run on pull requests or branch pushes: it once spent the whole Actions quota when
  nearly every push went to main. The repository is now public, so Linux runners bill no minutes; the
  daily cadence is a choice, not a limit.

So a green `ci.yml` badge speaks for the last daily run at most. The maintainer's per-push check is the
local gate, `scripts/run-gates.sh`, run on a separate build machine.
`.github/workflows/ci.yml` jobs (after a `changes` job that decides whether a scheduled run is skipped):

| Job | Steps |
|---|---|
| **backend** | 4 shards (`.github/ci_shard.py`): `makemigrations --check --dry-run`, `migrate`, `ruff check`, that shard's `pytest` |
| **backend-coverage** | combines the shards' coverage and checks the floor |
| **backend-sharded** | the multi-database (four civilization shards) tests under `settings_sharded` |
| **frontend** | `packages/core` typecheck / lint / vitest, then `tsc --noEmit`, `eslint`, `next build`, `npm run test:coverage` |
| **audit-pip** / **audit-npm** | `pip-audit` on `requirements.lock` / `npm audit --audit-level=high`, each its own job |
| **mobile** / **officer** | `mobile/` and `mobile-officer/` typecheck / lint / test (officer imports `mobile/src` in place) |
| **synapse** | the Matrix tests against a real Synapse |
| **e2e-build** → **e2e** | one build artifact, then a Playwright leg each for chromium / firefox / mobile-chrome, `fail-fast: false` |
| **e2e-demo** | the Vercel demo build and its E2E tests against recorded data |
| **stats** | after a green run on main, the suite counts as the `landing-stats` artifact |

Backend CI runs against real PostgreSQL 16 and Redis 7 service containers. Both audits **block**.
`npm audit` accepts nothing; `pip-audit` accepts one advisory by id (`CVE-2026-137940`, pillow, until a
fixed release exists). Read the comments next to each step in the workflow file before loosening anything.

**Local gates.** After `bash scripts/install-hooks.sh`, pre-commit runs ESLint on staged
frontend files and pre-push calls [`scripts/run-gates.sh`](../scripts/run-gates.sh), which
picks the backend / frontend / `packages/core` / `mobile` / `mobile-officer` gates by changed path, runs
frontend jest selectively, and picks backend pytest by the changed app (since 2026-10-27). The same gates run by hand:

```bash
scripts/run-gates.sh           # compare with the merge-base against origin/main; what a push would run
scripts/run-gates.sh --full    # jest in full as well
scripts/run-gates.sh --help
```

Individual gates:

```bash
cd backend && .venv/bin/python -m pytest --tb=short -q   # isolate DATABASE_URL and REDIS_URL first, see below
cd backend && .venv/bin/ruff check .
cd frontend && npx tsc --noEmit && npm run lint && npm run test:coverage
npm run --workspace packages/core typecheck && npm run --workspace packages/core lint && npm run --workspace packages/core test
npm run --workspace mobile typecheck && npm run --workspace mobile lint && npm run --workspace mobile test
npm run --workspace @soulledger/officer typecheck && npm run --workspace @soulledger/officer lint && npm run --workspace @soulledger/officer test
cd frontend && npm run build && npx playwright test   # all three projects; build first
```

Things that trip people up:

- **The interpreter is `backend/.venv/bin/python`**, not the `python` on PATH. That one
  usually has no Django, and its `ModuleNotFoundError` reads as a missing dependency when
  the real cause is the wrong interpreter.
- **`.env` points both `DATABASE_URL` and `REDIS_URL` at a shared test box**; override
  both before running tests. Overriding only the database still lets the suite write
  permission-cache keys into the shared Redis.
- **Backend tests live in two places** — `backend/tests/` and `test_*.py` / `tests.py`
  inside each app under `backend/apps/`. `pytest.ini` sets `testpaths = backend`, so
  running from the repo root collects both; pointing pytest at one of them gives a green
  run that proves less than it looks. Coverage is measured as `--cov=apps` (floor 80%).
- **Frontend uses `test:coverage`, not `npm test`**: the latter is bare jest, and
  `coverageThreshold` is only evaluated when `--coverage` is passed.
- **E2E has three projects and needs a build first**: `webServer` serves the build output
  (`start:e2e`), not `next dev` — a dev server compiles on demand, so `networkidle` waits
  on compilation and results turn random. Running only chromium is not "ran the E2E suite".
- **SQLite hides a whole class of defect** (aborted transactions, `varchar` length); run a
  change that touches transactions, constraints or column widths against real PostgreSQL too.

The incidents and measurements behind these rules are in [`docs/engineering-notes/`](engineering-notes/README.md)
(in Chinese); you do not need them to contribute.

---

## Repository layout

```
backend/
  apps/
    souls/          Soul model, state machine, tenant→civilization map
    ledger/         Merit/demerit records, time decay, per-cosmology readings
    judgment/       Judgment records and verdicts
    disposition/    Verdict → destination realm
    reincarnation/  Rebirth records
    actors/         Judges, guardians, psychopomps, plus the four corpora and their seeds
    realms/         Afterlife geography
    dispatch/       Cross-realm transfers (includes cross-tenant joint judgment)
    perm/           RBAC: Permission, Role, RoleDataScope, FieldPermission
    tenants/        Tenant model, court settings, TenantManager (soft deletes only)
    authentication/ JWT auth, User model, roles, login log
    workflow/       Approval workflow engine
    menus/          Tree navigation + MenuButton
    events/         EventBus, EventEnvelope, HandlerRegistry
    notifications/  Notifications + WebSocket consumer
    death_sync/     External death-registration API, API keys, webhooks
    social/         Posts, comments, reactions, follows, profiles, moderation
    sentence_plan/  Sentence plans: penalty nodes, amendment requests
    scheduler/      Job registry, TaskRun history, the reap and prune passes
    soul_accounts/  A soul's own account: provisioning, credential handover, login
                    throttles, the officer/soul token boundary
    soul_push/      Expo push tokens and delivery for the soul app
    soul_assist/    Ask: the soul-side and officer-side assistant, its management page
    chat/           Letters between souls: Matrix credentials, room policy, new-message hook
    org/            Organization chart
    audit/          Audit log with trace_id
    core/           Shared viewsets/mixins, permission classes, tenant scoping,
                    WebSocket auth, health checks (NOT in INSTALLED_APPS)
  config/           Settings, URLs, ASGI, Celery
  tests/            Cross-app pytest suite (half the backend tests live in apps/*/)
packages/core/      The platform-independent layer. **No DOM** — its tsconfig omits "dom"
  src/api/          One typed client per backend app
  src/hooks/        Data hooks (useSouls, useJudgments, useSocial …), shared by web and app
  src/platform/     Host-capability ports; the web impl is in frontend/lib/platform/web.ts
  src/config/       Domain config: the four-cosmology maps, civilizationSigil,
                    workflow-templates
  messages/         i18n: zh-Hans, en, egy
  openapi/          schema.yml — the source of the frontend's types, with a backend
                    gate asserting it byte-for-byte
frontend/
  app/              Next.js App Router pages
  src/hooks/        Hooks that belong to the web view layer only
  src/components/   UI, including the RBAC gating components
  src/__tests__/    The contract tests — these are the conventions that are enforced
  components/ui/    A third source root: data-table / data-grid / page-section / skeleton
  lib/platform/     The web implementation of the platform ports
  e2e/              Playwright specs
mobile/             The soul app (Expo SDK 57 / React Native). Everything
  src/              platform-independent comes from packages/core; only screens,
                    navigation and the mobile ports live here
mobile-officer/     The officer app (same Expo). To-do, queue, look-up, notices, replies;
  src/              UI parts and theme come from mobile/src through shared.ts
config/synapse/     Synapse homeserver template and the room-policy module (letters)
nginx.conf          the nginx main config the production merge mounts
scripts/            start/stop/status, gates (run-gates.sh), DB backup/restore, git hooks
docs/               Domain research, engineering docs, design handoff — see docs/README.md
```

Documentation starts at [`docs/README.md`](README.md), which indexes the whole
folder. The short version:

- **Domain research (Chinese-language).** ~20 files on the four afterlife
  systems — the Ten Courts of Diyu, Dante's circles and the Norse and Greek
  underworlds, the twelve gates of the Duat and the weighing of the heart. This
  is the source material the domain model was derived from, and it is why
  `readings.py` looks the way it does. These used to be mirrored byte-for-byte
  at the repo root under `地府结构研究/`, `欧洲天堂地狱/` and `埃及冥界/`;
  **de-duplicated on 2026-08-15** (`e4eee54`), which deleted the 19 copies and
  left each directory holding one README that maps the old filenames into
  `docs/`; those pointer READMEs and their directories were removed on
  2026-10-30.
- **Engineering docs.** Architecture, conventions, API notes, milestones, and a
  set of dated review/audit reports.
- **[`docs/INTEGRATION.md`](INTEGRATION.md)** — the guide for external systems (in Chinese): the
  death-registration API and webhooks (headers, V2 signature check, retries, address rules).
- **[`docs/design-handoff/`](design-handoff/)** — a design brief package sent
  to an external designer, with 29 full-page screenshots of the live UI, a design
  token inventory, and localized table samples. `ADDENDUM.md` records what changed
  after the package was assembled and should be read alongside `BRIEF.md`. This
  package is referenced externally; treat it as frozen.

Top level: [`SPEC.md`](../SPEC.md) is the original specification (a 2026-05 snapshot, not the current state),
[`DESIGN.md`](../DESIGN.md) the design system, [`CONTRIBUTING.md`](../CONTRIBUTING.md)
the workflow, [`SECURITY.md`](../SECURITY.md) the disclosure policy, and
[`CLAUDE.md`](../CLAUDE.md) the working notes for AI coding agents.
