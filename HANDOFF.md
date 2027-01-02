# RecoverFlow --- Engineering Handoff

> Last updated: 2027-01-01\
> Branch: `recoverflow-security-fixes`\
> Latest commit: `f989bcc` ---
> `fix: exclude Tally company metadata from ledger lookup` (preceded by `533440f` and `404e9d8`)\
> Remote status: `ahead 3` of `origin/recoverflow-security-fixes` (`404e9d8`, `533440f`, and `f989bcc` not pushed; 5 untracked scratch artifacts preserved)\
> Staging (`oxmxzisoysquoabnvlwu`) migrations: `000`--`019` verified as applied\
> Staging Edge Functions (verified `ACTIVE`, `verify_jwt: false`): `tally-pair` (v3, untouched), `tally-sync` (v6), `tally-outbound` (v6)\
> Production (`xboxpmihpscndexsxytq`): untouched; do not deploy without explicit owner
> authorization.

*Historical baseline snapshot (superseded): 2026-12-18, commit `8f9c738` ---
`Enforce Tally company binding and payment integrity`, remote push confirmed.*

## Mandatory instructions for future coding agents

1.  Read this file and inspect actual project files before changing
    code.
2.  Do not reimplement or ask the owner to recreate features marked
    `[DONE]`.
3.  Repository source, SQL migrations, generated types, tests, and
    lockfiles are authoritative. This handoff is a guide, not a
    substitute for inspecting them.
4.  Never invent table columns, enum values, RPC signatures,
    environment-variable names, routes, or file paths.
5.  Preserve existing naming, folder structure, imports, database
    schema, and coding conventions.
6.  Make the smallest scoped change. Avoid broad audits, repeated
    builds, unrelated formatting, and duplicate tests.
7.  Inspect `git status -sb` and relevant diffs before modifying files.
    Never overwrite or reset uncommitted work.
8.  Never use `git add .` for selective work.
9.  Never request or print secret values. Document environment-variable
    names only.
10. Never deploy to Production. Staging ref: `oxmxzisoysquoabnvlwu`;
    Production ref: `xboxpmihpscndexsxytq`.
11. Before deployment, verify the actual project ref. The CLI suffix
    `· production` is not the separate Production project ref.
12. Report only actions and tests actually performed.

------------------------------------------------------------------------

# 1. Core SaaS architecture and stack

## Product

RecoverFlow is a SaaS accounts-receivable (AR), payment-tracking, and
collections workflow platform for small businesses.

-   Must work for businesses that do not use TallyPrime.
-   Excel/CSV import and export are first-class data portability paths.
-   TallyPrime integration is optional.
-   RecoverFlow is not an accounting-system replacement.
-   Under the current integration, TallyPrime is the accounting source
    of truth; RecoverFlow owns collections workflows such as follow-ups,
    reminders, and collection notes.

## Stack verified in project context

  -----------------------------------------------------------------------
  Layer                               Technology
  ----------------------------------- -----------------------------------
  Frontend                            React 19, TypeScript, Vite 8

  UI                                  Tailwind CSS, shadcn/ui

  Backend platform                    Supabase

  Authentication                      Supabase Auth

  Database                            Supabase-managed PostgreSQL

  Server functions                    Supabase Edge Functions (Deno)

  Tally integration                   Local Python sync agent

  Data portability                    Excel and CSV

  Email verification                  Brevo was selected; inspect current
                                      implementation before modifying
  -----------------------------------------------------------------------

Verify exact package patch versions, Tailwind major version, Deno
version, Python version, payment provider/API version, and scripts in
`package.json`, lockfiles, Python dependency files, and source. Do not
infer them from this document.

## Architecture

``` text
React + TypeScript + Vite
          |
          v
     Supabase Auth
          |
          v
Supabase Postgres + RLS + RPCs
          |
     +----+----------------+
     |                     |
     v                     v
Supabase Edge         Excel / CSV
Functions             import/export
     |
     v
Local Python Tally agent
     |
     v
TallyPrime (optional)
```

------------------------------------------------------------------------

# 2. Database schema and data models

## Schema source of truth

The complete verbatim schema is intentionally not reconstructed from
memory. Before writing SQL or database code, inspect these migrations in
order and copy exact definitions from them as needed:

1.  `supabase/migrations/20261214000000_core_baseline.sql`
2.  `supabase/migrations/20261215000001_data_portability_and_tally.sql`
3.  `supabase/migrations/20261215000002_tally_inbound_sync_stabilization.sql`
4.  `supabase/migrations/20261215000003_reconcile_production_snapshot.sql`
5.  `supabase/migrations/20261215000004_core_rls_security_hardening.sql`
6.  `supabase/migrations/20261215000005_security_and_integrity_fixes.sql`
7.  `supabase/migrations/20261216000006_financial_integrity_audit_fixes.sql`
8.  `supabase/migrations/20261216000007_business_settings_and_atomic_invoicing.sql`
9.  `supabase/migrations/20261217000008_service_role_and_invoice_integrity.sql`
10. `supabase/migrations/20261218000009_restore_payment_source_validation.sql`
11. `supabase/migrations/20261218000010_enforce_tally_payment_company_binding.sql`

Also inspect `src/types/database.ts` and the actual Supabase
client/database module path. Do not assume this list includes every
table. Known entities include `profiles`, `businesses`, `customers`,
`invoices`, `payments`, `payment_allocations`, `import_batches`,
`sync_agents`, `integration_connections`, and `source_mappings`, plus
sync logs/checkpoints and reconciliation records. This is not an
exhaustive table inventory.

## Critical database rules

-   Tenant/business isolation is enforced with RLS and database-side
    validation.
-   Financial mutations must use the established transactional RPCs and
    triggers; do not bypass them with direct table writes.
-   Invoice calculations, paid amount bounds, status consistency,
    cancellation, and provenance are guarded by database logic.
-   Payment allocations may be partial or multi-invoice.
-   `payments.invoice_id` may be nullable; do not assume every payment
    belongs to one invoice.
-   External payment identity/idempotency is protected at the database
    layer.
-   Do not weaken `SECURITY DEFINER`, pinned `search_path`, RLS, grants,
    or revokes without security review.
-   Verify exact RPC signatures in SQL before calling them.

Migration 008 hardened/established RPCs including
`create_invoice_with_items`, `update_invoice_details`, `cancel_invoice`,
`import_invoices_batch`, `ensure_business_settings`,
`seed_demo_business_data`, and `record_payment_with_allocations`. Treat
this as a pointer only; inspect SQL for exact signatures and current
definitions.

## Migration 009 --- payment source trust boundary \[DONE\]

File:
`supabase/migrations/20261218000009_restore_payment_source_validation.sql`

-   Restores source allowlisting and `tally_agent` normalization for
    `record_payment_with_allocations`.
-   Places the Migration 008 implementation behind a private helper and
    exposes a guarded public wrapper.
-   Authenticated callers cannot claim the trusted Tally source.
-   Preserves manual, Tally, Excel, CSV, and Tally-file idempotency
    paths.
-   Restricts private helper execution.
-   SHA-256 at verification:
    `93A69164E4460B8C55B6D07A2097E24A1E08D3B189C6BD51EB5576F2CDC0B48D`.
-   Applied to Staging. Do not edit; use a new forward migration.

## Migration 010 --- Tally company binding \[DONE\]

File:
`supabase/migrations/20261218000010_enforce_tally_payment_company_binding.sql`

-   Requires an explicitly persisted company binding for Tally sync.
-   Payment RPC verifies connection/business ownership and that the
    persisted company binding matches the requested external company ID.
-   Preserves Migration 009 source trust protections.
-   SHA-256:
    `511CB401A3C86E69E2D17F1E22B56EA68CA94D04DDB39E4A05C7005CE85A2623`.
-   Applied to Staging. Do not edit; use a new forward migration.

------------------------------------------------------------------------

# 3. Completed features and file map

`[DONE]` means implemented and/or verified in the recorded project work.
It does not mean every possible edge case or real Tally workflow has
been tested.

## Core application \[DONE\]

-   Supabase Auth-based app flow. Inspect
    `src/contexts/AuthContext.tsx`, `src/pages/Auth.tsx`, and actual
    routing.
-   Customer, invoice, payment, dashboard, follow-up, reports, and
    settings workflows.
-   Known page paths: `src/pages/Dashboard.tsx`, `Customers.tsx`,
    `Invoices.tsx`, `FollowUps.tsx`, `Reports.tsx`, `Settings.tsx`;
    verify actual `Payments.tsx` path before use.
-   Invoice creation/editing, partial payment, settlement, overpayment
    protection, cancellation safeguards.
-   CSV invoice import, duplicate detection, customer validation,
    selective import.
-   Excel/CSV import/export and data portability.
-   Multi-tenant RLS and financial integrity hardening through
    migrations 000--010.

## Spreadsheet/data portability \[DONE\]

Known paths:

-   `src/lib/spreadsheet/parsers.ts`
-   `src/lib/spreadsheet/mappers.ts`
-   `src/lib/spreadsheet/validator.ts`
-   `src/lib/spreadsheet/importer.ts`
-   `src/lib/spreadsheet/exporter.ts`
-   `src/lib/spreadsheet/templates.ts`
-   `src/lib/spreadsheet/__tests__/spreadsheet.test.ts`
-   `src/components/settings/IntegrationsTab.tsx`
-   `src/pages/CsvImportExport.tsx`

Verify paths and exports in the working tree before editing. Excel/CSV
must continue working for customers without Tally.

## Tally integration \[DONE: inbound foundation\]

-   Optional TallyPrime integration and local Python agent.
-   Agent pairing/authentication and heartbeat.
-   Inbound sync hardening, tenant/company scoping, reconciliation
    safeguards, source mapping protections.
-   Explicit Tally company selection/binding requirement.
-   Payment source trust boundary and company-binding database
    enforcement.
-   Staging deployment of `tally-pair` and `tally-sync` on 2026-12-18.

Known paths:

-   `supabase/functions/tally-pair/index.ts`
-   `supabase/functions/tally-sync/index.ts`
-   `supabase/functions/tally-sync/syncLogic.ts`
-   `supabase/functions/_shared/agentAuth.ts` (verify actual location)
-   `tally-sync-agent/main.py`
-   `tally-sync-agent/config.py`
-   `tally-sync-agent/logger.py`
-   `tally-sync-agent/tally_client.py`
-   `tally-sync-agent/company_detector.py`
-   `tally-sync-agent/data_extractor.py`
-   `tally-sync-agent/data_transformer.py`
-   `tally-sync-agent/api_client.py`
-   `tally-sync-agent/checkpoint_manager.py`
-   `tally-sync-agent/retry_manager.py`
-   `tally-sync-agent/health_monitor.py`
-   `tally-sync-agent/sync_engine.py`

Confirm exact current paths before edits; this map is not permission to
rename modules.

------------------------------------------------------------------------

# 4. Active environments, configuration, and conventions

## Supabase projects

  ------------------------------------------------------------------------
  Environment             Project ref              Policy
  ----------------------- ------------------------ -----------------------
  Staging                 `oxmxzisoysquoabnvlwu`   Authorized for current
                                                   testing

  Production              `xboxpmihpscndexsxytq`   Do not access or modify
                                                   without explicit
                                                   authorization
  ------------------------------------------------------------------------

Staging URL: `https://oxmxzisoysquoabnvlwu.supabase.co`

The CLI may display `· production` after the project name. That suffix
is not the separate Production project ref. Always verify the actual
ref.

## Local configuration

-   Vite development port: `8080`.
-   Supabase Auth Site URL: `http://localhost:8080`.
-   Auth redirect: `http://localhost:8080/**`.
-   Recorded scripts: `dev:staging` = `vite --mode staging`;
    `build:staging` = `vite build --mode staging`. Verify
    `package.json`.
-   `.env.staging` is gitignored.
-   `tally-sync-agent/config.staging.json` is gitignored.
-   Never ask for or print secret values.

Exact environment-variable key names are intentionally not guessed here.
Inspect `.env.example`, Vite config, Edge Function code, and agent
config readers before adding or documenting variables.

## Coding conventions

-   React/TypeScript frontend with existing component and hook patterns.
-   Supabase access must follow existing client and RLS patterns.
-   Never trust client-supplied business/company IDs without server-side
    validation.
-   Preserve Edge Function authentication, payload validation, tenant
    scope, request limits, and idempotency.
-   Applied SQL migrations are immutable. Use new forward-only
    timestamped migrations.
-   Python agent changes must preserve retry, checkpoint, and
    health-monitor behavior.
-   Follow local naming conventions rather than imposing a new global
    convention.
-   Avoid new dependencies unless necessary.

------------------------------------------------------------------------

# 5. Tally integration direction and product plan

## Current capability \[DONE\]

Current synchronization direction is inbound:

``` text
TallyPrime ---> Local Python Agent ---> Supabase ---> RecoverFlow
```

TallyPrime remains the accounting source of truth. RecoverFlow manages
collections workflows. A paired agent heartbeat does not prove that a
Tally company is bound or that a sync succeeded.

## Outbound/bidirectional sync \[NOT IMPLEMENTED\]

The owner approved this product direction:

-   RecoverFlow works independently without Tally.
-   Tally integration is optional.
-   Bidirectional sync is intended as a premium subscription capability.
-   Do not advertise or claim outbound sync until implemented and
    tested.

Potential outbound architecture/tasks:

1.  Durable outbound sync queue and operation state.
2.  Local agent polling/claiming authorized operations.
3.  Tally voucher/master creation or alteration through supported Tally
    interfaces.
4.  Idempotency and duplicate voucher prevention.
5.  Conflict detection and resolution.
6.  Agent acknowledgement/result propagation to Supabase.
7.  Audit log for actor, source, target, operation, and outcome.
8.  Server-side subscription entitlement enforcement (not just hiding
    UI).
9.  Company binding, permission checks, validation, retry/dead-letter
    handling.
10. Explicit confirmation and accounting policy for sensitive actions.

Recommended first vertical slice: **RecoverFlow payment → validated
Tally receipt voucher**, with idempotency, retry safety, and auditable
acknowledgement. Do not begin with unrestricted two-way sync for every
entity.

------------------------------------------------------------------------

# 6. Current deployment and Git state

## Staging \[VERIFIED 2026-12-18\]

Remote migration history showed migrations `20261214000000` through
`20261218000010` in both Local and Remote columns.

-   `[DONE]` Migrations 000--008 were already applied.
-   `[DONE]` Migration 009 applied.
-   `[DONE]` Migration 010 applied.
-   `[DONE]` `tally-pair` deployed.
-   `[DONE]` `tally-sync` deployed.

Commands used:

``` powershell
npx supabase db push --remote
npx supabase functions deploy tally-pair --project-ref oxmxzisoysquoabnvlwu
npx supabase functions deploy tally-sync --project-ref oxmxzisoysquoabnvlwu
```

The CLI warned `--project-ref` is deprecated. Check
`npx supabase --help` for the current equivalent, but always pass the
explicit Staging ref.

## Production \[NOT DEPLOYED\]

No Production migrations or Edge Function deployment were performed in
this release sequence. Do not infer Production parity from Staging. A
future Production release requires its own reviewed migration
reconciliation plan and explicit owner authorization.

## Git \[VERIFIED 2026-12-18\]

-   Branch: `recoverflow-security-fixes`
-   Commit: `8f9c738`
-   Message: `Enforce Tally company binding and payment integrity`
-   Push to `origin/recoverflow-security-fixes` succeeded.
-   Branch was synchronized with origin immediately after push.
-   Commit contained 10 files, including migrations 008--010, Tally
    integration UI/Edge changes, and SQL regression tests.

## Uncommitted work at last observed status

Historical snapshot only; check current status before acting.

Tracked modified paths:

``` text
src/lib/edge/__tests__/completeRun.test.ts
src/lib/formatters.ts
src/lib/spreadsheet/__tests__/tallySyncStabilization.test.ts
src/lib/spreadsheet/exporter.ts
src/pages/CsvImportExport.tsx
src/pages/Customers.tsx
src/pages/Dashboard.tsx
src/pages/FollowUps.tsx
src/pages/Invoices.tsx
src/pages/Reports.tsx
src/types/database.ts
supabase/functions/tally-sync/syncLogic.ts
tally-sync-agent/app/data_transformer.py
tally-sync-agent/tests/test_tally_agent.py
```

Untracked paths:

``` text
baseline_schema.sql.txt
recoverflow-stage1-review-utf8.patch
recoverflow-stage1-review.patch
src/lib/spreadsheet/__tests__/invoiceStatusAndTimezone.test.ts
```

Do not stage, discard, clean, or overwrite these without owner approval.

### `syncLogic.ts` index anomaly

At the last investigation, `supabase/functions/tally-sync/syncLogic.ts`
was staged (`M`), with 3 insertions and 3 deletions reported by
`git diff --cached --numstat`; unstaged diff was empty. Blob hashes
differed from HEAD, but diff commands printed only the file header.
`git update-index --refresh` reported `needs update` for 14 modified
files. The current staged working version was deployed as part of
`tally-sync` to Staging on 2026-12-18. No resolution or commit of this
separate staged change was confirmed.

Do not repeat a long sequence of identical Git diagnostics. Do not reset
or restore this file. If this staged change matters to a future commit,
inspect the index blob and working file using an alternate byte-level
comparison while preserving all other changes.

------------------------------------------------------------------------

# 7. Tests, verified behavior, and limitations

## Staging UI tests \[DONE\]

Owner previously reported successful tests for:

-   Invoice creation and GST.
-   Invoice editing.
-   Partial payment and full settlement.
-   Overpayment rejection.
-   Unpaid invoice cancellation.
-   Cancelled invoice immutability.
-   CSV invoice import.
-   Duplicate detection.
-   Customer validation.
-   Selective import.

Do not ask to repeat these unless a relevant code change invalidates
them.

## Backend and migration verification

Prior implementation/audit work reported:

-   Disposable PostgreSQL 17.12 migration replay and payment regression
    through Migration 010 passed.
-   Migration 008 payment regression passed.
-   Migration 010 unbound/mismatched company cases tested.
-   Targeted Tally Edge tests for unbound connection rejection and
    company reporting validation: 2 passed, 0 failed.
-   Deno checks for `tally-sync/index.ts` and `tally-pair/index.ts`
    passed.
-   `npm run build` passed during Migration 010 validation.
-   A broader Tally Edge suite previously reported 54 passed, 1 failed.
    The known failure was an existing edited-conflict test with an
    unexpected conflict reason; it had already been inspected. Do not
    re-open without new evidence.

## Python agent

Prior Python test runs reported 18--19 passing tests, depending on the
snapshot. TallyPrime was not installed/reachable during the latest
Staging verification. Do not ask the owner to run real company
discovery, `test-tally`, `companies`, `sync-once`, or daemon sync until
TallyPrime is available.

## Latest Tally Staging UI verification \[PARTIAL\]

-   Agent connection displayed Connected and heartbeat was active.
-   Bound Tally Company displayed Not selected.
-   UI displayed: "Select a Tally company before starting
    synchronization."
-   No sync history existed; last sync showed never synced.
-   UI-level unbound synchronization block was observed and passed.
-   Backend HTTP 409 rejection was not independently verified through
    the UI.
-   Actual Tally company discovery and live voucher sync remain untested
    because TallyPrime is unavailable.

Do not claim a real Tally sync succeeded.

------------------------------------------------------------------------

# 8. Current stopping point and immediate next step

As of 2026-12-18:

-   Commit `8f9c738` is pushed.
-   Staging migrations 000--010 are applied.
-   Staging Edge Functions `tally-pair` and `tally-sync` are deployed.
-   Agent heartbeat works.
-   No Tally company is currently selected/discovered.
-   TallyPrime is unavailable locally, so live discovery and voucher
    sync cannot be completed.
-   Unbound synchronization UI block is confirmed.
-   Owner approved optional premium bidirectional Tally integration as a
    future product direction; outbound sync is not implemented.

**Owner decision (2026-12-18):** TallyPrime is still unavailable locally.
The owner is willing to install it on Windows to complete integration
validation. Recommend using the official TallyPrime 7-day trial first;
do not purchase a licence solely for development testing. Use a
disposable test company with fictional customers and transactions.

**Single immediate next step:** Owner installs TallyPrime from the
official Tally Solutions download page on the same Windows machine that
will run the local Python sync agent. Do not start live integration
checks until installation is confirmed. Do not use real business data
for this test company.

After installation, resume the Staging validation sequence:
company discovery → explicit company binding → inbound sync → backend
rejection test for unbound/mismatched company → successful inbound sync.
Do not repeat completed tests or run unrelated PowerShell/Git
diagnostics. If the owner decides not to install TallyPrime, inspect
any existing billing/subscription implementation and design
server-side entitlement foundations for premium Tally features. Do not
assume a payment provider or invent webhook configuration.

------------------------------------------------------------------------

# 9. Change and deployment protocol

1.  Read this handoff and inspect relevant current files.
2.  Check `git status -sb`.
3.  Identify the smallest relevant file set.
4.  Inspect exact schema/RPC/function signatures before coding.
5.  Implement one scoped task; do not recreate `[DONE]` features.
6.  Run targeted tests first; broader checks only when justified.
7.  Review diffs and stage only reviewed paths.
8.  Preserve user changes and scratch artifacts.
9.  Commit/push only when explicitly requested or approved.
10. Deploy only to Staging with explicit ref and after target
    verification.
11. Production requires a separate release plan and explicit owner
    authorization.

**Final rule:** When uncertain, inspect the actual source and
migrations. Do not guess. This document preserves context; the
repository remains the source of truth.

------------------------------------------------------------------------

# 10. Customer-balance reconciliation milestone — local validation (2026-12-19)

## Migration and workflow status

- `supabase/migrations/20261219000011_customer_balance_reconciliation_guard.sql`
  exists locally. It has not been applied to a persistent local database,
  Staging, or Production.
- The migration registers customer-ledger reconciliation items through a
  database trigger that validates business, connection, company, customer,
  and running sync-log ownership. Registration and completion serialize on
  the established business → connection → sync-log locks. Completion rejects
  failed records, incomplete reconciliation status, or pending items;
  terminal runs reject late registrations.
- `supabase/tests/migration008_completion_regression.sql` uses only the
  schema available after Migration 008. Reconciliation-specific completion
  assertions remain in
  `supabase/tests/migration011_customer_balance_reconciliation.sql`.
- No Staging or Production operation, migration, or deployment was performed
  for this milestone.

## Validation performed

- From `tally-sync-agent`, `python -m unittest discover -s tests -v`:
  **35 passed**.
- `deno test --no-check --allow-env --allow-read
  src/lib/edge/__tests__/completeRun.test.ts
  src/lib/edge/__tests__/tallySyncP0.test.ts`: **39 passed, 1 failed**.
  The remaining failure is `edited_conflict preserves reason semantics and
  financial context`: an unknown conflict reason is expected to produce a
  generic review-required message, while the current response says
  `Cancelled voucher ... conflicts with manual edits`. This conflict-message
  behavior is outside the balance-reconciliation changes and was not changed.
  Targeted rerun with `--filter "edited_conflict preserves reason semantics
  and financial context"`: **0 passed, 1 failed, 33 filtered out**, at the
  same `unknown conflict reason` assertion.
- `deno check supabase/functions/tally-sync/index.ts`: **passed**.
- CRLF-aware staged and unstaged whitespace checks:
  `git -c core.whitespace=cr-at-eol diff --check` and
  `git -c core.whitespace=cr-at-eol diff --cached --check`: both **passed**.
  The handoff and new Migration 011 SQL files also passed a trailing
  horizontal-whitespace check.
- Disposable PostgreSQL 17.12 validation was attempted with networking
  disabled. Migration 000 replayed as `supabase_admin`; Migration 001 stopped
  when the image's `graphql.increment_schema_version()` attempted to access
  the unavailable `graphql.seq_schema_version`. The disposable container was
  removed. A second attempt with a disposable GraphQL sequence bootstrap
  exited nonzero during Migration 000. The Migration 008 and Migration 011
  SQL regression files and concurrency checks were therefore **not executed**.
- Current SHA-256 of
  `supabase/migrations/20261219000011_customer_balance_reconciliation_guard.sql`:
  `5C9F4381FDAE80B198FD498DCCAB248AEA2C5D584010A2312C18AA530B8679ED`.

## Release status and limitations

- No commit was created because the Edge test suite has a failure and the
  database regression could not be run against the current files.
- The separately staged `supabase/functions/tally-sync/syncLogic.ts` change
  remains untouched and excluded from this milestone.
- Staging and Production remain unchanged. No push or deployment occurred.

------------------------------------------------------------------------

# 11. Inbound stabilization & lock-order audit (2026-12-24)

## Repository & environment state verified

- Current branch: `recoverflow-security-fixes` at local commit `f869091`
  (`ahead 1` of `origin/recoverflow-security-fixes`; the earlier
  uncommitted/staged Stage 1 work, `.patch` artifacts,
  `baseline_schema.sql.txt`, and `20261219000011` milestone files were
  already included in `f869091`).
- Read-only `npx supabase migration list --remote` against Staging
  (`oxmxzisoysquoabnvlwu`): migrations `20261214000000`--`20261218000010`
  (`000`--`010`) are applied; `20261219000011_customer_balance_reconciliation_guard.sql`
  is present locally and **not yet applied** to Staging.
- TallyPrime local connectivity status corrected: `127.0.0.1:9000` was
  verified reachable with HTTP 200 XML communication and company
  discovery succeeding. Outbound TallyPrime Receipt voucher `Import`
  remains unimplemented and untested.
- `src/pages/Settings.tsx` (`SaaS Plan` tab) remains a static UI
  placeholder without database billing/entitlement enforcement.

## Changes made (local working tree only, uncommitted)

1. **`supabase/functions/tally-sync/index.ts` (`edited_conflict` fix)**:
   - Updated `case 'edited_conflict':` error array push so
     `manual_edit_vs_cancel` reports
     `Cancelled voucher <invoice_number> conflicts with manual edits`,
     while unsupported or missing conflict reasons report
     `Invoice <invoice_number> returned an edited-conflict response that requires review`.
2. **`tally-sync-agent/app/sync_engine.py` &
   `tally-sync-agent/tests/test_tally_agent.py` (pending-batch replay completion guard)**:
   - Updated `_replay_pending_batches()` to inspect `push_batch` return
     counts/status (`ok === False` or `failed > 0`), retain failed batches
     in SQLite (`increment_batch_attempt`) instead of discarding or
     ignoring failures, clear succeeded batches (`mark_batch_succeeded`)
     for idempotency, and return a JSON-safe `pending_replay` summary.
   - Updated `run_sync()` so replay failures withhold entity checkpoints,
     skip `reconcile_missing` and `reconcile_customer_balances`, force
     `status = "partial"` (also checking remaining SQLite pending batches),
     and report `pending_replay` in the returned summary.

## Independent lock-order audit (read-only; no schema change applied)

- **`reverse_invoice_payment(p_payment_id)` (`20261217000008` L2319--2392)
  vs `reverse_payment_with_allocations(p_payment_id)` (`20261217000008` L2113--2317)**:
  - `reverse_payment_with_allocations` safely locks `L1 (businesses FOR KEY SHARE)`
    -> `L6 (payments FOR UPDATE)` -> `L8 (payment_allocations FOR UPDATE)`
    -> `L9 (invoices FOR UPDATE)`.
  - `reverse_invoice_payment` acquires `L6 (payments FOR UPDATE)` at
    L2349 **before** delegating to `reverse_payment_with_allocations`,
    which then acquires `L1 (businesses FOR KEY SHARE)` at L2144.
  - Because `cascade_business_financial_cleanup()` (`BEFORE DELETE ON public.businesses`)
    holds `L1` tuple delete lock and locks `L6 (payments FOR UPDATE)` at
    L1410, a genuine **L1 <-> L6 deadlock cycle (`40P01`)** is possible
    between concurrent business deletion and a direct call to
    `reverse_invoice_payment`.
  - Recommended forward-only fix (subsequently implemented locally as
    Migration 012; see Section 12): acquire
    `L1 (businesses FOR KEY SHARE)` in `reverse_invoice_payment` before
    locking `L6`, with a 2-session barrier concurrency test against
    `DELETE FROM public.businesses`.

## Verification performed (2026-12-24)

- Targeted Edge test (`deno test --no-check --allow-env --allow-read --filter "edited_conflict preserves reason semantics and financial context" src/lib/edge/__tests__/tallySyncP0.test.ts`): **1 passed, 0 failed**.
- Deno type-check (`deno check supabase/functions/tally-sync/index.ts`): **passed**.
- Edge regression suites (`deno test --no-check --allow-env --allow-read src/lib/edge/__tests__/completeRun.test.ts src/lib/edge/__tests__/tallySyncP0.test.ts`): **40 passed, 0 failed**.
- Focused Python replay lifecycle test (`test_pending_batch_replay_failure_partial_and_recovery_lifecycle`): **1 passed, 0 failed**.
- Full Python agent suite (`cd tally-sync-agent && python -m unittest discover -s tests -v`): **36 passed, 0 failed**.
- Not rerun in this task: PostgreSQL `migration008_completion_regression.sql` / `migration011_customer_balance_reconciliation.sql` (no DB container started; Staging M011 still unapplied) and frontend Vite build.
- Database/deployment state changed: **none** (no Staging push, no Edge deployment, no Production access, no Git stage/commit/push).

------------------------------------------------------------------------

# 12. Migration 012 --- `reverse_invoice_payment` lock-order fix (local only; unapplied & uncommitted)

## Changes implemented

1. **`supabase/migrations/20261224000012_fix_reverse_invoice_payment_lock_order.sql`**:
   - Forward-only `CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id UUID)`
     eliminating the `L6 -> L1` lock-order inversion identified in Section 11.
   - Performs an unlocked lookup on `public.payments` to resolve `v_business_id`,
     enforces `is_service_role_request()` / `user_can_write_business(v_business_id)`,
     then acquires `L1` (`SELECT 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE`)
     **before** `L6` (`SELECT * FROM public.payments WHERE id = p_payment_id FOR UPDATE`,
     re-verifying existence and `business_id` match), followed by deterministic `L8`
     (`public.payment_allocations WHERE payment_id = p_payment_id ORDER BY invoice_id, id FOR UPDATE`)
     before delegating to `public.reverse_payment_with_allocations(p_payment_id)`.
   - Preserves `SECURITY DEFINER`, `SET search_path = pg_catalog, public, private`,
     `REVOKE ALL ... FROM PUBLIC, anon`, `GRANT EXECUTE ... TO authenticated, service_role`,
     and the exact existing JSONB return contract (including `already_cancelled` idempotency).
2. **`supabase/tests/migration012_reverse_invoice_payment_lock_order.sql`**:
   - SQL regression suite verifying privilege/search_path hardening, lock statement ordering
     (`L1 -> L6 -> L8 -> delegate`), NULL/missing non-oracle error handling, viewer/outsider
     isolation, single-invoice / multi-invoice / unallocated / `record_invoice_payment` reversals,
     idempotent replays, and post-reversal `DELETE FROM public.businesses` cleanup.
   - Hardened SQL regression suite verifying privilege/search_path hardening, formatting-independent
     exact lock-clause checks (`public.businesses ... FOR KEY SHARE`, `public.payments ... FOR UPDATE`,
     `public.payment_allocations ... ORDER BY invoice_id, id FOR UPDATE`) in strict order
     `L1 -> L6 -> L8 -> delegate`, NULL/missing non-oracle error handling, viewer/outsider
     rejection with zero side effects on payment/allocations/invoices, single-invoice / multi-invoice /
     unallocated / `record_invoice_payment` reversals, idempotent replays, and post-reversal
     `DELETE FROM public.businesses` cleanup across `businesses`, `payments`, `payment_allocations`,
     and `invoices`.

## Verification performed (Migration 012, disposable local PostgreSQL 17)

- Fresh `postgres:17` container (restricted Supabase-compatible role/auth bootstrap) + full sequential
  replay of migrations `000`--`012` + idempotent re-apply of `20261224000012_fix_reverse_invoice_payment_lock_order.sql`: **passed**.
- Current SQL regression suites executed cleanly against `000`--`012`:
  - `supabase/tests/migration008_payment_regression.sql`: **passed**.
  - `supabase/tests/migration011_customer_balance_reconciliation.sql`: **passed**.
  - `supabase/tests/migration012_reverse_invoice_payment_lock_order.sql`: **passed**.
- **Latest test-hardening run (2026-12-24)**:
  - Fresh `postgres:17` container (restricted Supabase-compatible role/auth bootstrap) + sequential
    replay of migrations `000`--`012` + idempotent re-apply of Migration 012: **re-verified in this pass**.
  - `supabase/tests/migration008_payment_regression.sql`: **re-verified**.
  - `supabase/tests/migration011_customer_balance_reconciliation.sql`: **re-verified**.
  - `supabase/tests/migration012_reverse_invoice_payment_lock_order.sql` (hardened assertions): **re-verified**.
  - Note: legacy `supabase/tests/migration008_completion_regression.sql` fails with
    `{"status": "reconciliation_incomplete", ...}` because Migration 011 intentionally changed
    `sync_complete_run` to require customer-balance reconciliation completion (tested in `migration011_customer_balance_reconciliation.sql`).
- Genuine 2-session PostgreSQL 17 barrier concurrency tests (`psql` separate connections, zero SQLSTATE `40P01`):
  - **Scenario A**: `reverse_invoice_payment` acquires `L1 (FOR KEY SHARE)` first across a barrier while concurrent `DELETE FROM public.businesses` waits on `L1`; both sessions commit cleanly and remove the business/payments/allocations/invoices.
  - **Scenario B**: `DELETE FROM public.businesses` path holds exclusive `L1` first across a barrier before `L6` cleanup while concurrent `reverse_invoice_payment` blocks at `L1` and exits cleanly with non-oracle `Permission denied or record not found`.
  - **Scenario C**: 5 unpadded race trials (`0..16 ms` stagger) between `DELETE FROM public.businesses` and `reverse_invoice_payment`: **0 deadlocks**.
  - **Scenario D**: Concurrent double `reverse_invoice_payment` on the same payment: serialized cleanly (`already_cancelled: false` then `true`, invoice `paid_amount = 0.00`, `status = 'unpaid'`).
- Node/TS checks: `src/lib/spreadsheet/__tests__/securityAndPaymentIntegrity.test.ts` (**11/11 passed**) and `npx tsc --noEmit` (**passed**).
- Remote/Git state: **M011 and M012 remain local-only (not applied to Staging `oxmxzisoysquoabnvlwu` or Production `xboxpmihpscndexsxytq`, and uncommitted).**
- **Prior verification (initial Migration 012 implementation; NOT rerun in this test-hardening pass)**:
  - Genuine 2-session PostgreSQL 17 barrier concurrency tests (`psql` separate connections, zero SQLSTATE `40P01`):
    - **Scenario A**: `reverse_invoice_payment` acquires `L1 (FOR KEY SHARE)` first across a barrier while concurrent `DELETE FROM public.businesses` waits on `L1`; both sessions commit cleanly and remove the business/payments/allocations/invoices.
    - **Scenario B**: `DELETE FROM public.businesses` path holds exclusive `L1` first across a barrier before `L6` cleanup while concurrent `reverse_invoice_payment` blocks at `L1` and exits cleanly with non-oracle `Permission denied or record not found`.
    - **Scenario C**: 5 unpadded race trials (`0..16 ms` stagger) between `DELETE FROM public.businesses` and `reverse_invoice_payment`: **0 deadlocks**.
    - **Scenario D**: Concurrent double `reverse_invoice_payment` on the same payment: serialized cleanly (`already_cancelled: false` then `true`, invoice `paid_amount = 0.00`, `status = 'unpaid'`).
  - Node/TS checks: `src/lib/spreadsheet/__tests__/securityAndPaymentIntegrity.test.ts` (**11/11 passed**) and `npx tsc --noEmit` (**passed**).
- Remote/Git state: **M011 (local-only, unapplied to Staging) and M012 (local-only, unapplied to Staging, uncommitted) have not been applied to Staging `oxmxzisoysquoabnvlwu` or Production `xboxpmihpscndexsxytq`.**

------------------------------------------------------------------------

# 13. Outbound TallyPrime Receipt Voucher Foundation (2026-12-25; local only)

## Repository & deployment state

- **Migration 013 (`supabase/migrations/20261224000013_tally_outbound_receipts_foundation.sql`)**
  and **`supabase/tests/migration013_tally_outbound_receipts.sql`** remain
  local-only and unapplied to Staging (`oxmxzisoysquoabnvlwu`).
- **Edge Function `supabase/functions/tally-outbound/index.ts`** remains
  local-only and undeployed.
- **Entitlement remains fail-closed**: `private.is_tally_outbound_entitled()`
  returns `false` (`TALLY_OUTBOUND_ENABLED` in `tally-outbound/index.ts`
  acts strictly as an additional kill switch and never grants access).
- **Modified tracked files**: `tally-sync-agent/app/api_client.py`,
  `tally-sync-agent/app/main.py`, `tally-sync-agent/app/tally_client.py`.
- **Three newly accepted outbound Python files remain untracked**:
  - `tally-sync-agent/app/outbound_xml.py`
  - `tally-sync-agent/app/outbound_worker.py`
  - `tally-sync-agent/tests/test_outbound_receipt.py`
- **Staging and Production** have not been changed.

## Outbound compatibility & worker hardening

1. **`tally-sync-agent/app/outbound_xml.py`**:
   - `build_find_receipt_by_remote_id_xml()` now uses the narration-only
     `$Narration Containing "[RF-KEY:...]"` lookup predicate; the failing
     combined `$RemoteID = ... OR $Narration Containing ...` filter has been
     removed.
   - Retains explicit dotted `FETCH` paths
     (`ALLLEDGERENTRIES.BILLALLOCATIONS.NAME,BILLTYPE,AMOUNT`), strict exact
     correlation matching in `parse_receipt_lookup_xml()`, and no arbitrary
     `<GUID>` insertion on Create.
2. **`tally-sync-agent/app/outbound_worker.py`**:
   - `run_once()` now verifies the active Tally company via shared
     `_verify_active_company()` (`CompanyDetector.verify_company()`) before
     claiming outbound operations (`claim_outbound_operations()`),
     matching `dry_run()`.
   - Preserves strict isolation from inbound `SyncEngine` and SQLite
     checkpoints.
3. **`tally-sync-agent/tests/test_outbound_receipt.py`**:
   - Includes `test_run_once_company_mismatch_or_unavailable_prevents_claim_and_import`
     and narration-marker / nested bill-allocation / duplicate-conflict
     regression tests.

## Verification & remaining unverified items

- **Targeted outbound tests**: `python -m unittest tests/test_outbound_receipt.py -v`
  — **17/17 passed** (`0.007s`).
- **`git diff --check`**: **passed** (exit code `0`).
- **Live `[RF-KEY:...]` marker round-trip** (`Create` → `$Narration Containing "[RF-KEY:...]"` read-back → `verify_receipt_voucher()`): **live-verified** on 2026-12-25 (see subsection below).
- **Full ambiguous-timeout / ack-failure recovery** (`claim` → `begin_export`
  → timeout/ack failure → lease recovery → lookup → `ack`) **remains unverified**
  against a live Staging/TallyPrime environment.

### Live Tally marker round-trip --- 2026-12-25

- **Active company & GUID**: `RecoverFlow Test` (`4d846d77-d006-48ca-9e0c-d6835b048b6c`).
- **Prerequisite ₹1.00 Sales Voucher**: Voucher number `3`, `MASTERID` `4`, `GUID` `4d846d77-d006-48ca-9e0c-d6835b048b6c-00000004`, bill reference `RF-TEST-BILL-002` (`New Ref`, `-1.00`).
- **Outbound ₹1.00 Receipt Voucher**: Voucher number `2`, `MASTERID` `5`, `GUID` `4d846d77-d006-48ca-9e0c-d6835b048b6c-00000005`, `idempotency_key` `rf-marker-test-20270331-001`, marker `[RF-KEY:rf-marker-test-20270331-001]`, allocation `RF-TEST-BILL-002` (`Agst Ref`, `₹1.00`).
- **Marker-only query predicate**: `$Narration Containing "[RF-KEY:rf-marker-test-20270331-001]"`.
- **Read-back verification**:
  - Exactly **1** voucher matched; `matched_by_correlation_marker=true`.
  - `verify_receipt_voucher()` returned `VERIFY_OK=True`, `VERIFY_REASONS=[]`.
  - `RF-TEST-BILL-002` pending balance dropped to **₹0.00** (`0` pending bill nodes).
- **Ledger balances (before → after)**:
  - `RF Test Customer 1`: `-1000.00` → `-1000.00` (net `0.00`).
  - `RF Test Sales`: `500.00` → `501.00` (`+1.00 Cr`).
  - `RF Test Bank 1`: `-500.00` → `-501.00` (`+1.00 Dr`).
- **Existing test records unchanged**: Receipt Voucher `1` (`MASTERID` `3`, `500.00`), `RF-TEST-BILL-001`, and Sales Vouchers `1` and `2` remained untouched.
- **Test boundaries**: Exactly **2** vouchers created with **0** retries; no Staging or Production access; no source, configuration, migration, or deployment changes during the live test.
- **Receipt import task exit code 1 root cause (established)**: Caused solely by the one-off diagnostic runner script's `json.dumps(...)` failing on a nested `Decimal` inside `bill_allocations[0]["amount"]` (`TypeError: Object of type Decimal is not JSON serializable`) **after** both `import_receipt_voucher()` (`created: 1, errors: 0`) and `find_receipt_voucher_by_remote_id()` (`1` match) had already succeeded. Neither `outbound_xml.py`, `tally_client.py`, `outbound_worker.py`, nor `main.py` serializes raw parsed `Decimal` dicts to JSON, so no code change was required.

------------------------------------------------------------------------

# 14. Migration 014 --- Staging-only outbound allowlist entitlement (2026-12-25; local only)

## Changes implemented

1. **`supabase/migrations/20261225000014_tally_outbound_staging_allowlist.sql`**:
   - Creates `private.tally_outbound_staging_allowlist` with single-row cap (`id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id = true)`), `business_id UUID REFERENCES public.businesses(id) ON DELETE CASCADE`, `environment TEXT NOT NULL CHECK (environment = 'staging')`, and `project_ref TEXT NOT NULL DEFAULT 'oxmxzisoysquoabnvlwu' CHECK (project_ref = 'oxmxzisoysquoabnvlwu')`.
   - Leaves the allowlist **empty by default** (zero rows inserted).
   - Enables RLS with zero permissive policies and revokes all table privileges from `PUBLIC`, `anon`, `authenticated`, and `service_role`.
   - Updates `private.is_tally_outbound_entitled(uuid)` (`SECURITY DEFINER`, `SET search_path = pg_catalog, public, private`, all privileges revoked) to fail closed unless the allowlist row matches AND `request.jwt.claims` (verified by PostgREST) carries Staging identity (`ref = 'oxmxzisoysquoabnvlwu'` or `iss LIKE 'https://oxmxzisoysquoabnvlwu.supabase.co/%'`), using `COALESCE(..., false)` to prevent SQL three-valued logic bypasses when `ref` is null. Missing, malformed, or Production (`xboxpmihpscndexsxytq`) JWT claims return `false` even if an allowlist row exists.
   - Updates `public.get_tally_outbound_entitlement_status(uuid)` to report `'staging_allowlist_enabled'` when enabled and `'outbound_entitlement_not_configured'` when disabled.
2. **`supabase/tests/migration014_tally_outbound_staging_allowlist.sql`**:
   - Verifies empty allowlist by default, fail-closed `enqueue`/`claim` when empty, `authenticated` and `service_role` inability to read/insert/execute private allowlist/entitlement objects, single-row / `environment = 'staging'` / `project_ref = 'oxmxzisoysquoabnvlwu'` constraints, Production `service_role` and `authenticated` JWTs + missing/malformed `request.jwt.claims` failing closed even with an allowlist row present, designated business `enqueue` → `claim` → `begin_export` success under Staging JWTs, and non-designated business / cross-business rejection.

## Verification performed (disposable local PostgreSQL 17)

- Full sequential replay of migrations `000`--`014` (`15` migrations) + idempotent re-apply of Migration 014: **passed**.
- `supabase/tests/migration013_tally_outbound_receipts.sql`: **passed**.
- `supabase/tests/migration014_tally_outbound_staging_allowlist.sql`: **passed**.
- `SELECT COUNT(*) FROM private.tally_outbound_staging_allowlist`: **`0`** (empty by default).
- **Verified trust boundary (PostgreSQL 17)**:
  - Over **PostgREST / Supabase HTTP APIs** (the untrusted-client entry point), PostgREST verifies the JWT signature and overwrites `request.jwt.claims` per request, so genuine Production JWTs (`xboxpmihpscndexsxytq`) and missing/malformed claims **fail closed (`false`)** even if an allowlist row exists.
  - **Direct-SQL limitation (verified by test)**: `request.jwt.claims` is a PostgreSQL `USERSET` custom GUC. In a direct SQL session bypassing PostgREST, `SET LOCAL ROLE service_role` + `set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true)` **can** satisfy the GUC check if an allowlist row exists in that database. Therefore, the JWT check is a **PostgREST-boundary guard**, not unconditional database-level Production isolation: keeping `private.tally_outbound_staging_allowlist` empty in Production (and never deploying Migration 014 or inserting allowlist rows in Production) remains mandatory, alongside the platform-env `SUPABASE_URL` check in Edge Functions.
- Remote state: Migrations `011`--`014` and `tally-outbound` remain local-only and unapplied/undeployed on Staging (`oxmxzisoysquoabnvlwu`); Production (`xboxpmihpscndexsxytq`) untouched.

### Edge Function Staging-environment guard (2026-12-25; local only)

- **`supabase/functions/tally-outbound/index.ts`**:
  - Added `isAllowedStagingEnvironment()` reading platform-injected `Deno.env.get('SUPABASE_URL')` and permitting execution only when the normalized URL strictly equals `https://oxmxzisoysquoabnvlwu.supabase.co` (`https:`, exact origin, no credentials/path/query/fragment).
  - Enforced before `authenticateAgent(req)`, DB access, or RPC execution, returning HTTP `403` (`Outbound Tally synchronization is restricted to Staging.`) without exposing environment values or secrets.
- **`src/lib/edge/__tests__/tallyOutbound.test.ts`**:
  - Added 8 focused Deno tests verifying Staging URL acceptance and HTTP `403` fail-closed rejection (with zero auth, DB, or RPC calls) for Production URL (`xboxpmihpscndexsxytq`), missing/empty/malformed URLs, non-HTTPS URL, unexpected project URL, and lookalike subdomain.
- **Validation**: `deno check supabase/functions/tally-outbound/index.ts` (**passed**), `deno test --no-check --allow-env --allow-read src/lib/edge/__tests__/tallyOutbound.test.ts` (**8 passed, 0 failed**), `git diff --check` (**passed**).
- **Staging deployment verified (2026-12-25, `oxmxzisoysquoabnvlwu`)**:
  - `npx supabase migration list --remote`: Migrations `000`--`014` (`20261214000000` through `20261225000014`) are **applied** on Staging.
  - `npx supabase functions list --project-ref oxmxzisoysquoabnvlwu`:
    - `tally-pair`: `ACTIVE` (v2, `verify_jwt: false`)
    - `tally-sync`: `ACTIVE` (v2, `verify_jwt: false`)
    - `tally-outbound`: `ACTIVE` (v2, `verify_jwt: false`, redeployed via `npx supabase functions deploy tally-outbound --no-verify-jwt --project-ref oxmxzisoysquoabnvlwu --yes` so `Bearer rfa_...` agent tokens reach `authenticateAgent()`).
  - **Read-only DB inspection limitation**: `.env.staging` contains only `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (no `service_role` key or DB password locally), and local `CredentialStore` has no paired credentials (`None`). Consequently, `RecoverFlow Test` business UUID, `tally_ledger_mappings`, and `private.tally_outbound_staging_allowlist` row count could not be queried directly from this workspace and remain **pending** verification in Staging SQL Editor.
- **Exact pending steps before live Staging outbound test**:
  1. Run read-only SQL in Staging SQL Editor (`oxmxzisoysquoabnvlwu`) to confirm the `RecoverFlow Test` business UUID, verify `private.tally_outbound_staging_allowlist` is empty (`0` rows), and inspect `integration_connections` / `tally_ledger_mappings`.
  2. Insert the single designated Staging test business UUID into `private.tally_outbound_staging_allowlist` (`environment = 'staging'`, `project_ref = 'oxmxzisoysquoabnvlwu'`).
  3. Configure `tally_ledger_mappings` (e.g., mapping payment method to `RF Test Bank 1`).
  4. Verify local agent pairing (`config.staging.json`), run `--dry-run`, and execute a controlled live Staging outbound Receipt test + recovery checks.

------------------------------------------------------------------------

# 15. Tally Bill-Reference Capture & Staging Entitlement State (2026-12-28; local M016 pending)

## Current Staging state (`oxmxzisoysquoabnvlwu`)

- **Migrations applied on Staging**: `000`--`016` (`20261214000000` through `20261227000016`; all 17 migrations in parity).
  - Migration 015 (`20261227000015_fix_tally_outbound_service_role_entitlement.sql`) keeps strict Staging `ref`/`iss` enforcement (`jsonb_typeof(v_claims) = 'object'`) for all callers.
  - Migration 016 (`20261227000016_add_tally_bill_ref_to_source_mappings.sql`) added `source_mappings.tally_bill_ref`, updated `sync_upsert_tally_invoice`, and updated `private.build_tally_outbound_receipt_snapshot`.
- **Local-only migrations**: none.
- **Staging Edge Functions**:
  - `tally-outbound`: `ACTIVE`, **v4**, `verify_jwt: false`, using Staging secret `TALLY_OUTBOUND_SERVICE_ROLE_JWT` (no fallback to `SUPABASE_SERVICE_ROLE_KEY`).
  - `tally-sync`: `ACTIVE`, **v4**, `verify_jwt: false` (deployed with `p_tally_bill_ref` support).
  - `tally-pair`: `ACTIVE`, **v3**, `verify_jwt: false`.
- **Production (`xboxpmihpscndexsxytq`)**: untouched.
- **Existing Staging test transaction (unresolved & untouched)**:
  - Dead-letter operation: `3581ff44-3b73-4120-b468-06448cb4237e` (`payment_id`: `e2ca4019-d21e-48ce-8038-dbea94d86e3a`, error `voucher_verification_mismatch`).
  - Local Tally receipt (`RecoverFlow Test`): Receipt No. `3`, `MASTERID` `6`, ₹1.00 (`New Ref` `"1"` instead of `Agst Ref` `"RF-TEST-INV-001"`).

## Completed locally (Migration 016 & inbound/outbound fix)

- **Dedicated `source_mappings.tally_bill_ref` column** (`supabase/migrations/20261227000016_add_tally_bill_ref_to_source_mappings.sql`):
  - Preserves `source_mappings.external_reference` (Tally `VOUCHERNUMBER`) and existing non-Tally rows.
  - Updates `public.sync_upsert_tally_invoice(...)` (dropping the 20-arg overload; single 21-arg signature with trailing `p_tally_bill_ref TEXT DEFAULT NULL`) using `COALESCE(v_tally_bill_ref, tally_bill_ref)` so incremental syncs never overwrite a verified `tally_bill_ref` with `NULL`.
  - Updates `private.build_tally_outbound_receipt_snapshot(...)` to read `source_mappings.tally_bill_ref` exclusively and fail closed (`22023`) when missing, with zero fallback to `invoice_number` or `external_reference`.
- **Inbound XML extraction & transformation**:
  - `tally-sync-agent/app/data_extractor.py`: fetches dotted nested `ALLLEDGERENTRIES.BILLALLOCATIONS.*` paths and tags allocations with `ledger_name` and `is_party_ledger`.
  - `tally-sync-agent/app/data_transformer.py`: filters to customer-side `New Ref` allocations, returns `None` when missing or ambiguous (`>1` distinct `New Ref`), and attaches `tally_bill_ref` **after** `compute_source_hash(payload)` (matching `external_version`) so unchanged invoices reach `noop` and safely backfill `tally_bill_ref` without triggering `version_hash_conflict`.
  - `supabase/functions/tally-sync/index.ts`: accepts optional `tally_bill_ref` on `SalesVoucherPayload` and passes `p_tally_bill_ref` to `sync_upsert_tally_invoice`.

## Latest local verification results

- Python unit tests (`python -m unittest discover -s tests -v`): **58/58 passed** (`0.896s`, exit `0`).
- Node Edge tests (`node --test src/lib/edge/__tests__/tallySyncP0.test.ts src/lib/edge/__tests__/tallyOutbound.test.ts`): **50/50 passed** (`exit 0`).
- `deno check` (`tally-sync/index.ts`, `tally-outbound/index.ts`, `_shared/agentAuth.ts`): **passed** (`exit 0`).
- TypeScript (`npx tsc --noEmit`): **passed** (`exit 0`).
- Disposable PostgreSQL 17 replay (`000`--`016`): **passed** (`exit 0`).
- Migration 016 SQL regression suite (`supabase/tests/migration016_tally_bill_ref_capture.sql`): **passed** (`exit 0`).
- `git diff --check`: **passed** (`exit 0`).

------------------------------------------------------------------------

# 16. Controlled Tally Outbound Dead-Letter Reconciliation (2026-12-28; Migration 017 local only)

## Migration 017 (`supabase/migrations/20261228000017_tally_outbound_dead_letter_reconciliation.sql`)

- **SQL regression test**: `supabase/tests/migration017_tally_outbound_dead_letter_reconciliation.sql`.
- **Audit columns added on `public.tally_outbound_operations`** (preserving original `payload_snapshot` untouched as historical evidence):
  - `reconciled_snapshot JSONB`
  - `reconciliation_reason TEXT`
  - `reconciled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL`
  - `reconciled_at TIMESTAMPTZ`
- **Controlled reconciliation RPC**: `public.reconcile_tally_outbound_dead_letter(...)` (`SECURITY DEFINER`, `SET search_path = pg_catalog, public, private`, `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, `GRANT EXECUTE ... TO service_role`):
  - Enforces `public.is_service_role_request()` and `private.is_tally_outbound_entitled(p_business_id)` (Staging `ref`/`iss` JWT + allowlist row).
  - Requires `verification_evidence` JSON object with `verified = true`, `match_count = 1`, `marker_matched = true`, `bill_type_agst_ref = true`, and exact match on `tally_voucher_guid`, `master_id`, and `voucher_number`.
  - Eligible only for `status = 'dead_letter'`, `last_error_code = 'voucher_verification_mismatch'`, `requires_tally_lookup = true`, and `reconciliation_reason = 'historical_bill_ref_correction'`.
  - Uses an unlocked idempotency pre-check followed by strict global lock order `L1 (businesses FOR KEY SHARE) -> L2 (integration_connections FOR SHARE) -> L5..L11 (build_tally_outbound_receipt_snapshot) -> L7 (payment source_mappings FOR UPDATE) -> L11 (tally_outbound_operations FOR UPDATE)`.
  - Rebuilds the live snapshot (`private.build_tally_outbound_receipt_snapshot`), enforces equality across all top-level financial/identity fields and per-allocation `allocation_id`, `invoice_id`, `invoice_number`, `tally_invoice_external_id`, and `amount`, and allows **only** `tally_bill_ref` changing from `invoice_number` to the verified `tally_bill_ref`.
  - Preserves original `payload_snapshot` and prior `tally_outbound_attempts` rows, records `reconciled_snapshot` + audit metadata, creates/updates `source_mappings` (`entity_type = 'payment'`), appends a `succeeded` audit row in `tally_outbound_attempts`, and is idempotent on replay (`already_reconciled: true`; conflicting GUID raises `23505`).
- **Diagnostic RPC**: `public.record_tally_outbound_verification_diagnostic(...)` (`service_role` only) preserves the existing 9-argument `public.fail_tally_outbound_operation` signature while merging safe diagnostic details into the latest `tally_outbound_attempts.details`.

## Edge Function & Python agent updates (local only)

- **`supabase/functions/tally-outbound/index.ts`**:
  - Added `reconcile_dead_letter` action (enforcing `isAllowedStagingEnvironment()`, `getValidatedStagingServiceRoleJwt()`, `authenticateAgent()`, `isOutboundKillSwitchOff()`, and `boundCompanyId`), routing to `reconcile_tally_outbound_dead_letter`.
  - Updated `fail_operation` to call `record_tally_outbound_verification_diagnostic` when `details` is provided.
- **`tally-sync-agent/app/outbound_xml.py`**: Added `verify_existing_receipt_for_reconciliation()` enforcing all 13 read-back checks (single match, exact GUID, `MASTERID`, voucher number, `[RF-KEY:...]` correlation marker, `Receipt`, not cancelled, company, date, amount, party ledger, bank ledger, and `Agst Ref` bill allocation).
- **`tally-sync-agent/app/outbound_worker.py` & `api_client.py`**:
  - `_lookup_and_ack_existing()` passes safe diagnostic `details` (`matched_voucher_guid`, `master_id`, `voucher_number`, `reasons`, `marker_matched`, `expected_bill_refs`, `actual_bill_refs`) on `voucher_verification_mismatch`.
  - Added `reconcile_dead_letter_operation()` which never calls `import_receipt_voucher()` and invokes `reconcile_dead_letter` only after `verify_existing_receipt_for_reconciliation()` passes.
- **`tally-sync-agent/app/main.py`**: Added `reconcile-dead-letter` CLI subcommand (never invokes `run_once()` or voucher creation).

## Latest local verification results (Migration 017)

- Python unit tests (`python -m unittest discover -s tests -v`): **59/59 passed** (`0.939s`, exit `0`).
- Node Edge tests (`node --test src/lib/edge/__tests__/tallyOutbound.test.ts src/lib/edge/__tests__/tallySyncP0.test.ts`): **51/51 passed** (exit `0`).
- `deno check` (`tally-outbound/index.ts`, `tally-sync/index.ts`, `_shared/agentAuth.ts`): **passed** (exit `0`).
- TypeScript (`npx tsc --noEmit`): **passed** (exit `0`).
- `git diff --check`: **passed** (exit `0`).
- Disposable PostgreSQL 17 sequential replay (`000`--`017`) + idempotent re-application of Migration 017: **passed** (exit `0`).
- SQL regression suites `008`, `011`, `012`, `013`, `014`, `015`, `016`, and `017`: **all 8 passed** (exit `0`).

## PRE-RECONCILIATION CHECKPOINT — Historical deployment & financial state (as of 2026-12-28, prior to Staging deployment)

> **PRE-RECONCILIATION CHECKPOINT (Superseded on 2026-12-28):** The pending deployment, Tally Receipt Voucher correction, and dead-letter reconciliation steps recorded below were **completed on 2026-12-28**. Historical details are preserved here for auditability; see [Section 17 (`Staging Deployment & Successful Dead-Letter Reconciliation`)](#17-staging-deployment--successful-dead-letter-reconciliation-2026-12-28) — specifically `## Completed Staging dead-letter reconciliation` — for the final completed record.

- **Staging (`oxmxzisoysquoabnvlwu`)**:
  - Migrations `000`--`016` deployed; **Migration 017 is local only** (Staging deployment pending at this checkpoint; later deployed).
  - `tally-outbound` v4 deployed; **updated `tally-outbound` (`reconcile_dead_letter`) is local only** (Staging deployment pending at this checkpoint; later deployed as v5).
  - `tally-sync` v4 and `tally-pair` v3 deployed.
- **Production (`xboxpmihpscndexsxytq`)**: untouched.
- **Existing ₹1 test transaction (unresolved & untouched at this checkpoint; reconciled on 2026-12-28)**:
  - TallyPrime `RecoverFlow Test` Receipt Voucher No. `3` (`MASTERID 6`): correction from `New Ref "1"` to `Agst Ref "RF-TEST-INV-001"` pending user action and verification at this checkpoint.
  - Dead-letter operation `3581ff44-3b73-4120-b468-06448cb4237e` (`payment_id`: `e2ca4019-d21e-48ce-8038-dbea94d86e3a`): not reconciled at this checkpoint; no retry, requeue, voucher creation, or remote database mutation performed.

## Remaining steps & prerequisites for controlled Staging reconciliation (Historical checkpoint — completed 2026-12-28)

1. Apply Migration 017 to Staging (`npx supabase db push --linked --yes` targeting `oxmxzisoysquoabnvlwu` only).
2. Deploy updated `tally-outbound` to Staging (`npx supabase functions deploy tally-outbound --no-verify-jwt --project-ref oxmxzisoysquoabnvlwu --yes`).
3. Confirm `source_mappings.tally_bill_ref = 'RF-TEST-INV-001'` for Invoice `1` (`80971a03-34da-4fbd-882c-e43e962667f0`).
4. In TallyPrime (`RecoverFlow Test`), alter Receipt Voucher No. `3` (`MASTERID 6`) bill allocation from `New Ref "1"` to `Agst Ref "RF-TEST-INV-001"` (`₹1.00`), preserving the `[RF-KEY:...]` narration.
5. Run `python -m app.main --config config.staging.json reconcile-dead-letter` for `3581ff44-3b73-4120-b468-06448cb4237e` (`MASTERID 6`, Voucher No. `3`, `GUID 4d846d77-d006-48ca-9e0c-d6835b048b6c-00000006`) after explicit authorization.

------------------------------------------------------------------------

# 17. Staging Deployment & Successful Dead-Letter Reconciliation (2026-12-28)

## Verified Staging deployment state (`recover-flow-staging` / `oxmxzisoysquoabnvlwu`)

- **Database migrations**: `000`--`017` (`20261214000000` through `20261228000017`) are applied on Staging (`oxmxzisoysquoabnvlwu`).
  - Migration 017 (`20261228000017_tally_outbound_dead_letter_reconciliation.sql`) adds `reconciled_snapshot`, `reconciliation_reason`, `reconciled_by`, and `reconciled_at` on `public.tally_outbound_operations`, adds `public.reconcile_tally_outbound_dead_letter(...)` and `public.record_tally_outbound_verification_diagnostic(...)`, and preserves the existing 9-argument `public.fail_tally_outbound_operation` signature.
- **Edge Functions**:
  - `tally-outbound`: `ACTIVE`, **v5** (deployed to Staging on `2026-12-28`, `verify_jwt: false`).
  - `tally-sync`: `ACTIVE`, **v4** (`verify_jwt: false`, unchanged).
  - `tally-pair`: `ACTIVE`, **v3** (`verify_jwt: false`, unchanged).
- **Production (`xboxpmihpscndexsxytq`)**: untouched.

## Completed Staging dead-letter reconciliation

- **Staging business**: `tpTraders` (`11d0760e-eda2-40c0-9fad-4e88a856672d`).
- **Tally company**: `RecoverFlow Test` (`4d846d77-d006-48ca-9e0c-d6835b048b6c`).
- **Payment**: `e2ca4019-d21e-48ce-8038-dbea94d86e3a` (₹1.00, reference `RF-STG-OUTBOUND-TEST-001`).
- **Outbound operation**: `3581ff44-3b73-4120-b468-06448cb4237e`
  - Previous status: `dead_letter` (`voucher_verification_mismatch`).
  - Final status: `succeeded` (`already_reconciled: false`, `reconciliation_reason: historical_bill_ref_correction`).
- **Existing Tally voucher (corrected in place; no duplicate created)**:
  - Voucher type: `Receipt`, Voucher number: `3`, `MASTERID`: `6`, `GUID`: `4d846d77-d006-48ca-9e0c-d6835b048b6c-00000006`.
  - Customer ledger: `RF Test Customer 1`, Bank ledger: `RF Test Bank 1`, Amount: ₹1.00.
  - Bill allocation: `Agst Ref` → `RF-TEST-INV-001`; `[RF-KEY:...]` correlation marker matched once (`match_count = 1`).
- **Snapshot & audit trail**:
  - Original `payload_snapshot` (`tally_bill_ref = "1"`) remains preserved as historical evidence; `reconciled_snapshot` and reconciliation audit fields were persisted.
  - The owner independently verified the final `tally_outbound_operations` row via read-only Staging SQL. (By implementation in Migration 017, `reconcile_tally_outbound_dead_letter` also inserts/updates the `payment` row in `public.source_mappings` and appends a `succeeded` row in `public.tally_outbound_attempts`.)

## Local CLI fix (`reconcile-dead-letter`)

- `tally-sync-agent/app/main.py` previously contained a premature duplicate `reconcile-dead-letter` dispatch block before `outbound_worker = OutboundReceiptWorker(...)` initialization (causing `UnboundLocalError`).
- Removed the premature dispatch block so `reconcile-dead-letter` runs after `outbound_worker` initialization (local agent fix only; not an Edge Function deployment).
- Added regression test `test_cli_reconcile_dead_letter_initializes_outbound_worker_cleanly` in `tally-sync-agent/tests/test_outbound_receipt.py`.

## Validation & scope summary

- **Rerun after local CLI fix**:
  - Python unit tests (`python -m unittest discover -s tests -v`): **60/60 passed** (`0.983s`, exit `0`).
  - `git diff --check`: **passed** (exit `0`).
- **Earlier pre-deployment checks (not rerun during this doc pass)**:
  - Node Edge tests (`tallyOutbound.test.ts`, `tallySyncP0.test.ts`): **51/51 passed** (exit `0`).
  - `deno check` (`tally-outbound/index.ts`, `tally-sync/index.ts`, `_shared/agentAuth.ts`) and `npx tsc --noEmit`: **passed** (exit `0`).
  - Disposable PostgreSQL 17 sequential replay (`000`--`017`) + idempotent re-application of Migration 017 + SQL regression suites `008`, `011`, `012`, `013`, `014`, `015`, `016`, `017`: **all passed** (exit `0`).
- **Reconciliation safety**: Verified the corrected Receipt voucher via read-only Tally lookup before invoking `reconcile_dead_letter`; `reconcile-dead-letter` never creates vouchers or runs the normal outbound worker. Production untouched; no Git commit or push performed.

## Implemented outbound scope & remaining work

- **Implemented outbound scope**:
  - RecoverFlow payment → Tally Receipt Voucher (`tally-outbound` + `OutboundReceiptWorker`).
  - Controlled dead-letter reconciliation of an existing verified Receipt voucher (`reconcile_tally_outbound_dead_letter` + `reconcile-dead-letter`).
- **Not implemented**: Customer creation in Tally, invoice creation/update in Tally, payment reversal in Tally, general-purpose voucher export, or other outbound CRUD operations.
- **Remaining work / unverified items**:
  - Live end-to-end ambiguous-timeout / ack-failure recovery (`claim` → `begin_export` → timeout/ack failure → lease recovery → lookup → `ack`) remains unverified against live Staging/TallyPrime.
  - Full Staging clean end-to-end outbound Receipt test for a newly created invoice/payment post-M016 (`tally_bill_ref` captured by inbound sync) and Production readiness/deployment remain pending explicit owner authorization.

------------------------------------------------------------------------

# 18. Targeted Inbound Sales Voucher Sync & Staging Verification (2026-12-29)

> **Current status note (2026-12-29):** This section records the latest verified Staging state and supersedes any conflicting historical status statements in earlier sections, while preserving the historical incident and checkpoint records above.

## A. Current Staging deployment (`oxmxzisoysquoabnvlwu`)

- **Staging project**: `oxmxzisoysquoabnvlwu` (`recover-flow-staging`).
- **Migrations**: `000`--`017` applied (all 18 migrations in parity; zero local-only migrations).
- **Edge Functions**:
  - `tally-pair`: `ACTIVE` v3 (`verify_jwt: false`).
  - `tally-sync`: `ACTIVE` v4 (`verify_jwt: false`).
  - `tally-outbound`: `ACTIVE` v5 (`verify_jwt: false`).
- **Production (`xboxpmihpscndexsxytq`)**: untouched.

## B. Outbound dead-letter reconciliation status

- The specifically authorized dead-letter operation `3581ff44-3b73-4120-b468-06448cb4237e` was successfully reconciled (`status = 'succeeded'`).
- **Tally voucher**: Receipt Voucher No. `3`, `MASTERID` `6` — existing voucher was corrected in place (not recreated) with bill allocation `Agst Ref` → `RF-TEST-INV-001` and passed read-back verification evidence.
- **Authorization consumed**: This one-time authorization is consumed; do not retry or repeat `3581ff44-3b73-4120-b468-06448cb4237e`. This record does not imply that any other dead-letter operations are reconciled.

## C. Targeted inbound Sales Voucher sync (`sync-sales-voucher`)

- **Command**:
  ```powershell
  python -m app.main --config config.staging.json sync-sales-voucher --voucher-guid "<TALLY_SALES_VOUCHER_GUID>"
  ```
- **Implementation files**: `tally-sync-agent/app/data_extractor.py`, `tally-sync-agent/app/sync_engine.py`, `tally-sync-agent/app/main.py`, and `tally-sync-agent/tests/test_targeted_sales_sync.py`.
- **Safety properties**:
  - Imports **exactly one** identified Tally Sales Voucher (by `GUID`) without altering `sync-once`.
  - Validates backend company binding and active Tally company/voucher ownership (failing closed on missing, ambiguous, or cross-company vouchers, or missing/ambiguous `New Ref` `tally_bill_ref`).
  - Resolves/creates only the single customer ledger required by the voucher, using existing `source_mappings`, `source_hash`, manual-edit, and idempotency safeguards.
  - Does **not** import Receipt Vouchers or payments.
  - Does **not** perform company-wide `reconcile_customer_balances` or `reconcile_missing`.
  - Does **not** replay unrelated `pending_batches` or advance regular full-sync checkpoints (`checkpoint=None`).

## D. Successful Staging targeted inbound test (`2026-12-29`)

- **Tally Sales Voucher (`RecoverFlow Test`, `4d846d77-d006-48ca-9e0c-d6835b048b6c`)**:
  - Voucher No. `4`, GUID `4d846d77-d006-48ca-9e0c-d6835b048b6c-00000007`.
  - Customer: `RF Test Customer 1`, Amount: ₹1.00, Bill allocation: `New Ref` → `RF-TEST-INBOUND-003`.
- **RecoverFlow invoice (`tpTraders`, `11d0760e-eda2-40c0-9fad-4e88a856672d`)**:
  - Invoice ID: `2ce110a5-8661-454d-ab56-ef1e2d426c9d`, Invoice number: `4`.
  - Total: ₹1.00, Paid: ₹0.00, Outstanding: ₹1.00, Status: `unpaid`.
  - `tally_bill_ref`: `RF-TEST-INBOUND-003`.
- **Customer**:
  - ID: `5d684ed9-5438-4eb1-aecc-39de307def44` (`RF Test Customer 1`); existing customer reused, no duplicate created.
- **Sync log**:
  - ID: `ab770314-f74a-4ead-8075-77ac793ebe17`.
  - Records processed: `2`, Created: `1`, Updated: `0`, Failed: `0`.
  - Database `sync_logs.status`: `partial` (expected for the targeted path to omit company-wide `reconcile_customer_balances`); CLI command result: `completed` (`exit 0`).
- **Payment isolation**:
  - No `payment_allocations` linked to invoice `2ce110a5-8661-454d-ab56-ef1e2d426c9d`.
  - Recent `payments` query returned no rows.

## E. Tests & remaining limitations

- **Targeted tests (`tests.test_targeted_sales_sync`)**: **7/7 passed** (`0.569s`, exit `0`).
- **Full Python test suite (`python -m unittest discover -s tests -v`)**: **67/67 passed** (`1.512s`, exit `0`).
- **Local checkpoint state**: `agent_state.staging.db` checkpoint rows unchanged (`2026-12-19`), `pending_batches = 0`.
- **Connection state**: `integration_connections.status` remains `reconciliation_required`.
- **Remaining limitation**: Live Tally `$Guid` filter evaluation remains not independently verified against multi-voucher edge cases beyond the single-voucher test run (Python exact-match + count check backstops it).
- **Production**: No Production changes.

------------------------------------------------------------------------

# 19. Inbound Tally Bill-Reference Allocation Correction & Isolated Incremental Test Setup (2026-12-30)

## Inbound Tally bill-reference allocation correction

- **Root cause**: `transform_receipt_voucher()` emitted the Tally bill reference (e.g., `RF-INC-INV-001`) in `allocations[].invoice_number`, while `supabase/functions/tally-sync/index.ts` (`resolveAllocs`) previously resolved allocations only against `invoices.invoice_number` (e.g., `1`).
- **Schema**: `public.source_mappings.tally_bill_ref` already exists from Migration 016; no new SQL migration was needed.
- **Implementation**:
  - `supabase/functions/tally-sync/syncLogic.ts`: Extended `planReceiptAllocationResolution()` with an optional `invoicesByLowerBillRef` index so `Agst Ref` bill references resolve via `tally_bill_ref` first and fail closed on `null` (ambiguous `tally_bill_ref`).
  - `supabase/functions/tally-sync/index.ts`: Updated `resolveAllocs()` to query `public.source_mappings` scoped to `(business_id, connection_id, external_company_id, entity_type = 'invoice')` and use `tally_bill_ref` for authoritative receipt allocation matching.
  - Ambiguous `tally_bill_ref` values fail closed (`invoice_not_found` / unallocated + `missing_bill_details`).
  - Invoices that have an authoritative `tally_bill_ref` are excluded from `invoicesByLowerNum` so they cannot be silently substituted through a coincidental `invoice_number` match.
  - Legacy/manual invoices without a `tally_bill_ref` retain the existing `invoice_number` fallback behavior.
  - Missing due-date information remains `NULL` (`due_date_status = 'missing'`); no due date is invented.
- **Changed files**:
  - `supabase/functions/tally-sync/syncLogic.ts`
  - `supabase/functions/tally-sync/index.ts`
  - `src/lib/edge/__tests__/tallySyncP0.test.ts`
  - `tally-sync-agent/tests/test_tally_agent.py`

## Local verification results (verified before Staging `tally-sync` deployment)

- Node Edge tests (`node --test src/lib/edge/__tests__/tallySyncP0.test.ts`): **35/35 passed** (`exit 0`).
- `deno check supabase/functions/tally-sync/index.ts supabase/functions/tally-sync/syncLogic.ts`: **passed** (`exit 0`).
- `npx tsc --noEmit`: **passed** (`exit 0`).
- Python tests (`python -m unittest discover -s tests -v`): **68/68 passed** (`exit 0`).
- `git diff --check`: **passed** (`exit 0`).

## Isolated Tally incremental test setup (`RecoverFlow Incrremental Test`)

- **Company**: `RecoverFlow Incrremental Test` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe`).
- **Business ID**: `a6d62442-0abc-4581-b34d-ceea943690eb`.
- **Connection ID**: `11a2a77d-34ec-4594-8a85-a92360ad533a`.
- **Agent ID**: `790dd165-3083-4c43-b57f-617082c200a2`.
- **Local config**: `tally-sync-agent/config.staging.isolated.json` (SQLite state: `agent_state.staging.isolated.db`).
- **Four Tally test records created & verified read-only**:
  - Customer: `RF Incremental Test Customer 001` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000ce`)
  - Sales ledger: `RF Incremental Test Sales` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000cf`)
  - Sales voucher No. `1` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000001`), `2026-12-01`, ₹1,000, `New Ref` → `RF-INC-INV-001`
  - Receipt voucher No. `1` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000002`), `2026-12-01`, ₹1,000, `Agst Ref` → `RF-INC-INV-001`
- **Sync status**: The first isolated incremental sync (`f3372eca-c86a-473b-a839-8c756eb6f235`) completed with `0` records before dataset creation. No sync has been run against these four records yet at that checkpoint (see the live verification below).

## Live isolated Staging incremental-sync verification (2026-12-30)

- **Isolated Staging environment**:
  - Staging project ref: `oxmxzisoysquoabnvlwu` (`tally-sync` ACTIVE **v5**, `verify_jwt: false`).
  - Tally company: `RecoverFlow Incrremental Test` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe`).
  - Business ID: `a6d62442-0abc-4581-b34d-ceea943690eb`.
  - Connection ID: `11a2a77d-34ec-4594-8a85-a92360ad533a`.
  - Agent ID: `790dd165-3083-4c43-b57f-617082c200a2`.
  - Config: `tally-sync-agent/config.staging.isolated.json` (isolated agent state: `agent_state.staging.isolated.db`).
- **Sync execution**:
  - Sync log ID: `72701d12-6eea-41c5-88c0-c5c289d29235`.
  - Ledgers: `1` processed, `1` created, `0` failed.
  - Sales vouchers: `1` processed, `1` created, `0` failed.
  - Receipt vouchers: `1` processed, `1` created, `0` failed.
  - Pending replay: `0` processed, `0` failed.
  - `reconciliation_failed`: `false`.
  - Overall status: `completed`.
- **RecoverFlow UI verification (two screenshots on 2026-12-30)**:
  - Customer `RF Incremental Test Customer 001` appears in Payment Settlements.
  - Invoice `1` appears in Invoice Management for `RF Incremental Test Customer 001`: Total ₹1,000, Paid ₹1,000, Outstanding ₹0, Status `Paid`.
  - Payment appears with mode `Cash`, reference `1`, amount ₹1,000.
  - The UI confirms the payment is reflected against Invoice `1` and the invoice is fully settled.
  - **Qualification**: The UI screenshots do not independently establish the underlying `source_mappings` row or database `unallocated_amount` (those columns were not directly queried in this verification). Invoice `1` displays `Missing Due Date` because the Tally source did not provide a due date; this did not prevent settlement.
- **Safety boundaries**:
  - Do not touch the old `RecoverFlow Test` business (`tpTraders`) or its historical reconciliation data.
  - Do not modify or recreate the isolated test records, and do not run another sync merely for verification.
  - No outbound sync was tested as part of this milestone.
  - Production (`xboxpmihpscndexsxytq`) remains untouched; no migrations, deployments, commits, or pushes are authorized by this documentation update.

## Tally incremental voucher date-filtering fix (2026-12-30, local)

- **Root cause**: `TallyDataExtractor.fetch_vouchers()` in `tally-sync-agent/app/data_extractor.py` previously sent `<SVFROMDATE>` / `<SVTODATE>` without a `$Date` condition in `RecoverFlowVchFilter`, which TallyPrime ignored on `TYPE=Collection` `Voucher` queries and returned historical vouchers older than `from_date`.
- **Implemented fix (`tally-sync-agent/app/data_extractor.py`)**:
  - Validated `from_date` and `to_date` via `normalize_tally_date()` (`_normalize_date_bound()`, raising `ValueError` on invalid non-empty date bounds).
  - Added TDL `$Date >= $$Date:"YYYYMMDD"` (for `from_date`) and `$Date <= $$Date:"YYYYMMDD"` (for `to_date`) to `RecoverFlowVchFilter` alongside `<SVFROMDATE>` / `<SVTODATE>`.
  - Added fail-closed Python-side `_filter_vouchers_by_date()` for both XML and JSON protocols when `from_date` or `to_date` is set (excluding missing/malformed voucher dates when bounded, while preserving unfiltered behavior when both bounds are `None`).
- **Tests & live read-only verification**:
  - Added `TestFetchVouchersDateFiltering` (4 tests) in `tally-sync-agent/tests/test_tally_agent.py`.
  - `python -m unittest tests.test_tally_agent -v` and `python -m unittest discover -s tests -v`: **72/72 passed** (`exit 0`).
  - `git diff --check`: **passed** (`exit 0`).
  - Live read-only TallyPrime check (`RecoverFlow Incrremental Test`, `config.staging.isolated.json`): `fetch_vouchers("Sales", from_date=None)` returned `[('', ''), ('2', '20260401'), ('1', '20261201')]`; `from_date="20261201"` returned `[('1', '20261201')]`; `from_date="20261223"` returned `[]`.

------------------------------------------------------------------------

# 20. Clean Tally Outbound Receipt & Persisted Payments UI Verification (2026-12-31)

> **Current status note (2026-12-31):** This section records the latest verified Staging outbound receipt test and Payments UI enhancement, and supersedes conflicting older status statements (such as earlier notes that a clean post-M016 outbound receipt test remained pending), while preserving all historical records above.

## A. Completed clean Staging outbound Receipt test

- **Staging environment**:
  - Staging project: `oxmxzisoysquoabnvlwu` (`recover-flow-staging`)
  - Business ID: `a6d62442-0abc-4581-b34d-ceea943690eb` (`ninadTrader`)
  - Tally company: `RecoverFlow Incrremental Test` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe`)
  - Connection ID: `11a2a77d-34ec-4594-8a85-a92360ad533a`
  - Agent ID: `790dd165-3083-4c43-b57f-617082c200a2`
- **Test transaction**:
  - Payment ID: `2083f59e-874e-486f-aea5-6f82a80ebb7a`
  - Outbound operation ID: `6336aa7a-5687-42be-a4ec-88e3fcba03c8`
  - Invoice: Invoice `3` (`tally_bill_ref`: `RF-INC-INV-003`)
  - Customer: `RF Incremental Test Customer 001`
  - Amount: `₹2,000`
  - Date: `31 December 2026`
  - Payment method: `Cash`
  - RecoverFlow reference: `RF-OUT-TEST-003`
- **Outbound worker execution**:
  - Command:
    ```powershell
    python -m app.main --config config.staging.isolated.json push-outbound-once --limit 1
    ```
  - Reported result: `claimed: 1`, `succeeded: 1`, `skipped: 0`, `failed: 0`, `conflicts: 0`, `ambiguous: 0`, `errors: none`.
- **TallyPrime verification**:
  - Receipt Voucher No. `3` created in `RecoverFlow Incrremental Test`.
  - Customer (`RF Incremental Test Customer 001`) and `Cash` ledger matched.
  - Amount: `₹2,000` receipt.
  - Bill allocation: `Agst Ref → RF-INC-INV-003`, bill balance `₹0.00 Cr`.
  - Reference `RF-OUT-TEST-003` and idempotency marker `[RF-KEY:...]` present.
- **Read-only Staging backend audit**:
  - Confirmed persisted `public.tally_outbound_operations.status = 'succeeded'` on `6336aa7a-5687-42be-a4ec-88e3fcba03c8`.
  - Confirmed populated `completed_at` and `verified_at` timestamps, matching `public.source_mappings` (`entity_type = 'payment'`) record, and complete `public.tally_outbound_attempts` history (`enqueued` → `claimed` → `verifying` → `succeeded`).

## B. Persisted Tally outbound status in Payments UI

- **Files**:
  - `src/lib/tally/outboundPaymentStatus.ts`
  - `src/pages/Payments.tsx`
  - `src/lib/edge/__tests__/outboundPaymentStatus.test.ts`
  - `src/types/database.ts` (`TallyOutboundOperationSummary` / `TallyOutboundOperationStatus`)
- **Implemented behavior**:
  - Fetches persisted `tally_outbound_operations` for the current business alongside `integration_connections` using the authenticated Supabase client.
  - Associates operations with the selected Tally connection and bound `external_company_id` (without letting an older `succeeded` operation on another connection/company override a newer operation).
  - Displays persisted operation status after page refresh, including the Tally voucher number for `succeeded` operations (`Synced to Tally · Voucher #<n>`).
  - Hides `Push to Tally` whenever an operation already exists for the payment.
  - Fails closed (hides `Push to Tally` and shows a non-destructive unavailable state) if the status or connection query fails or is loading.
  - Mirrors Migration 013's Tally connection selection ordering (`tallyprime` before `tally`, then lowest `id`) and readiness checks (`status` in `('connected', 'syncing', 'sync_failed', 'reconciliation_required')` and non-empty `external_company_id`), without skipping an unusable first-selected connection in favor of a second connection.
  - Invalidates stale asynchronous fetches by incrementing `fetchRequestIdRef.current` at the start of `fetchData()` before the `!currentBusiness` early return.
- **Previous validation run results** *(attributed to the validation run immediately preceding this HANDOFF update; not rerun during this documentation edit)*:
  - `node --test src/lib/edge/__tests__/outboundPaymentStatus.test.ts`: **6/6 passed** (`exit 0`).
  - `npx tsc --noEmit`: **passed** (`exit 0`).
  - `npm run build:staging`: **passed** (`exit 0`).
  - `git diff --check`: **passed** (`exit 0`).

## C. Visual Staging UI verification

- **Browser screenshot verification**:
  - Date: `31/12/2026`
  - Customer: `RF Incremental Test Customer 001`
  - Invoice: `3`
  - Reference: `RF-OUT-TEST-003`
  - Amount: `₹2,000`
  - Status displayed: `Synced to Tally · Voucher #3`
  - Other eligible payments without outbound operations continued to display `Push to Tally`.
- **Refresh behavior**: Polling and realtime subscriptions are not implemented; outbound status refreshes through the existing `fetchData()` / page reload and after `enqueue_tally_outbound_payment`.

## D. Milestone conclusion & boundaries

- **First clean outbound receipt milestone**:
  - **Backend**: `PASS`
  - **TallyPrime**: `PASS`
  - **RecoverFlow Payments UI**: `PASS`
- **Out-of-scope operations**: Customer creation in Tally, invoice creation/update in Tally, payment reversal in Tally, and general-purpose voucher export remain outside the implemented scope.
- **Deployment & Git boundaries**:
  - Production (`xboxpmihpscndexsxytq`) remains untouched.
  - No migration or Edge Function deployment was performed as part of this frontend enhancement (and no Migration 018 deployment state is inferred from historical records).
  - No Git commit or push has been performed; all uncommitted working-tree changes remain preserved.

------------------------------------------------------------------------

# 21. Outbound Customer Synchronization (Local Implementation, 2026-12-31)

> **Status note (2026-12-31):** Implemented and tested **locally only**. Migration 019 and the updated `tally-outbound` / `tally-sync` Edge Functions have **not** been deployed to Staging (`oxmxzisoysquoabnvlwu`) or Production (`xboxpmihpscndexsxytq`), and end-to-end live TallyPrime customer ledger creation has **not** been executed yet.

## A. Migration 019 & Database Changes (Local-only)

- **Migration**: `supabase/migrations/20261231000019_tally_outbound_customers.sql`
- **SQL test**: `supabase/tests/migration019_tally_outbound_customers.sql`
- **Schema & RPC changes**:
  - Generalized `public.tally_outbound_operations` and `public.tally_outbound_attempts` to make `payment_id` nullable, add `customer_id UUID REFERENCES public.customers(id)`, add `tally_ledger_guid` and `tally_ledger_name`, extend `operation_type CHECK` to `('create_receipt_voucher', 'create_customer_ledger')`, enforce entity-target `CHECK` constraints, and replace `idx_tally_outbound_ops_payment_company_unique` with partial unique indexes for `payment_id IS NOT NULL` and `customer_id IS NOT NULL`.
  - Added `private.build_tally_outbound_customer_snapshot(...)` and `public.enqueue_tally_outbound_customer(p_customer_id UUID)` (`rf-cust-<customer_id>-<connection_id>` idempotency key, entitlement guard, active connection/company checks, `source_mappings` duplicate guard).
  - Extended `claim_tally_outbound_operations`, `begin_tally_outbound_export`, `ack_tally_outbound_operation` (preserving the 10-arg signature and writing `source_mappings` `entity_type = 'customer'` atomically), and `fail_tally_outbound_operation` while keeping `create_receipt_voucher` 100% backward-compatible.
  - Hardened `validate_source_mapping_ownership()` for non-`tally` customer mappings outside `service_role` sync.

## B. Edge Functions, Python Agent & Customers UI (Local-only)

- **Edge Functions**:
  - `supabase/functions/tally-outbound/index.ts`: Extended `ack_operation` to accept `tally_ledger_guid` / `tally_ledger_name` alongside `tally_voucher_guid` / `tally_voucher_number`.
  - `supabase/functions/tally-sync/index.ts`: Added an inbound/outbound race guard skipping name/GSTIN adoption of a `manual`/`excel`/`csv` customer while an active `create_customer_ledger` operation exists for that customer/connection/company.
- **Python Agent**:
  - `tally-sync-agent/app/outbound_xml.py`: Added `format_customer_correlation_marker()`, `validate_customer_snapshot()`, `build_customer_ledger_import_xml()` (`NAME`, `PARENT = Sundry Debtors`, `LEDGERMOBILE`, optional `EMAIL`, `NARRATION` marker `[RF-CUST-KEY:...]`), `build_find_ledger_by_marker_xml()` (`$Narration Containing`), `parse_ledger_marker_lookup_xml()`, and `verify_customer_ledger()`.
  - `tally-sync-agent/app/tally_client.py`: Added `import_customer_ledger()` and `find_customer_ledger_by_marker()`.
  - `tally-sync-agent/app/outbound_worker.py`: Added `_lookup_and_ack_existing_customer()` and `_process_customer_operation()` with pre-export `fetch_ledger_by_name()` collision guard and marker-based ambiguous-timeout recovery.
- **Frontend**:
  - `src/types/database.ts`, `src/lib/tally/outboundCustomerStatus.ts`, `src/pages/Customers.tsx`: Added connection/company-scoped persisted customer outbound status, `source_mappings` link status, fail-closed loading/error handling, stale-request invalidation, and **Push to Tally** action.

## C. Local Validation Results (Not Deployed / Not Live-Verified)

- **Migration 019 corrections applied locally**:
  - Fixed the outsider authorization test false-positive in `supabase/tests/migration019_tally_outbound_customers.sql` using a `v_outsider_blocked` boolean flag (preventing `EXCEPTION WHEN OTHERS` from swallowing its own assertion).
  - Tightened `tally_outbound_attempts_entity_target_check` in `supabase/migrations/20261231000019_tally_outbound_customers.sql` to enforce exactly one target (`(payment_id IS NOT NULL AND customer_id IS NULL) OR (customer_id IS NOT NULL AND payment_id IS NULL)`), with SQL tests covering all 4 cases.
  - Strengthened Tally customer read-back verification in `tally-sync-agent/app/outbound_xml.py` (`_normalize_phone_for_compare`, `_normalize_email_for_compare`, `verify_customer_ledger`).
  - Added customer regression tests in `tally-sync-agent/tests/test_outbound_customer.py`, including phone/email match & mismatch, missing optional email, missing required phone, missing/incorrect marker, incorrect parent group, and `CREATED=0, ALTERED=1` imports without verified markers.
- **Exact local validation results**:
  - Disposable PostgreSQL 17 replay (`000`–`019`): **PASS**
  - Migration 013 (`supabase/tests/migration013_tally_outbound_receipts.sql`): **PASS** (`exit 0`)
  - Migration 014 (`supabase/tests/migration014_tally_outbound_staging_allowlist.sql`): **PASS** (`exit 0`)
  - Migration 015 (`supabase/tests/migration015_tally_outbound_service_role_entitlement.sql`): **PASS** (`exit 0`)
  - Migration 016 (`supabase/tests/migration016_tally_bill_ref_capture.sql`): **PASS** (`exit 0`)
  - Migration 017 (`supabase/tests/migration017_tally_outbound_dead_letter_reconciliation.sql`): **PASS (3/3 independent runs, `exit 0`)** after test-only fixture fix:
    - *Root cause*: Both `v_op_id` and `v_op_inelig` were enqueued in the same transaction (`created_at = pg_catalog.now()`), causing `claim_tally_outbound_operations(..., limit=1)` (`ORDER BY created_at ASC, id ASC`) to break ties nondeterministically by random `gen_random_uuid()`. (Disposable Postgres 17 harness also requires `CREATE ROLE service_role NOLOGIN BYPASSRLS;` to match Supabase's `service_role` role.)
    - *Test-only correction*: Updated `supabase/tests/migration017_tally_outbound_dead_letter_reconciliation.sql` after `RESET ROLE;` to offset `v_op_inelig.created_at` by `+ interval '1 millisecond'` scoped by `id = v_op_inelig AND business_id = v_biz_id`. No migration or application code was changed.
    - *Independent runs (fresh disposable `postgres:17`, `000`–`019` replayed)*: `M017_RUN_1 EXIT=0`, `M017_RUN_2 EXIT=0`, `M017_RUN_3 EXIT=0`.
  - Migration 018 (`supabase/tests/migration018_tally_connection_status_refresh.sql`): **PASS** (`exit 0`)
  - Migration 019 (`supabase/tests/migration019_tally_outbound_customers.sql`): **PASS** (`exit 0`)
  - Python `unittest` discovery (`python -m unittest discover -s tests -v`): **PASS** (`exit 0`)
  - Deno checks (`deno check supabase/functions/tally-outbound/index.ts supabase/functions/tally-sync/index.ts`): **PASS** (`exit 0`)
  - Node tests (`node --test src/lib/edge/__tests__/outboundCustomerStatus.test.ts src/lib/edge/__tests__/outboundPaymentStatus.test.ts src/lib/edge/__tests__/tallyOutbound.test.ts src/lib/edge/__tests__/tallySyncP0.test.ts`): **63/63 PASS** (`exit 0`)
  - `npx tsc --noEmit`: **PASS** (`exit 0`)
  - `npm run build:staging`: **PASS** (`exit 0`)
  - `git diff --check`: **PASS** (`exit 0`)
- **Deployment status (separate from Section 20's verified payment-to-Receipt-Voucher milestone)**:
  - Migration 019 has **NOT** been applied to Staging (`oxmxzisoysquoabnvlwu`).
  - Edge Functions (`tally-outbound`, `tally-sync`) have **NOT** been deployed as part of this correction pass.
  - Production (`xboxpmihpscndexsxytq`) has **NOT** been touched.
  - No live Tally customer import was performed (customer outbound synchronization is **not** live or Staging-verified).
  - No Git commit or push was performed.
- **Unsupported / excluded Tally fields**: `billing_address`, `gstin`, `credit_limit`, and `payment_terms_days` remain excluded from Milestone 1 outbound customer XML pending verified TallyPrime write-side XML structure.

## D. Next Steps

1. Review the final Git diff and working tree.
2. Keep Migration 019 local until ready for deployment.
3. Prepare a separate Staging deployment plan (`oxmxzisoysquoabnvlwu`) with explicit owner authorization.

------------------------------------------------------------------------

# 22. Local Commit `404e9d8` & Pre-Staging Milestone State (2027-01-01)

> **Status note (2027-01-01):** Outbound customer synchronization and the preceding Tally outbound/reconciliation work have been committed locally in `404e9d8` (`recoverflow-security-fixes`, `ahead 1` of `origin/recoverflow-security-fixes`, **not pushed**). This section supersedes the pre-commit working-tree status in Section 21 where applicable, while preserving all historical records. Customer outbound synchronization remains **not** Staging-deployed and **not** live-verified.

## A. Commit & Deployment State

- **Local commit**: `404e9d8` — `feat: add outbound Tally customer sync and reconciliation` (`41 files changed, 10,115 insertions(+), 151 deletions(-)`), **not pushed**.
- **Staging (`oxmxzisoysquoabnvlwu`)**:
  - Migrations `000`–`018` were previously verified as applied to Staging.
  - Migration 019 (`supabase/migrations/20261231000019_tally_outbound_customers.sql`) is committed locally in `404e9d8` and has **NOT** been applied to Staging.
  - Latest local changes to `supabase/functions/tally-outbound/index.ts` and `supabase/functions/tally-sync/index.ts` have **NOT** been deployed as part of the outbound customer-sync milestone.
  - Last-recorded Staging Edge Function versions (`tally-pair` v3, `tally-sync` v5, `tally-outbound` v5) are preserved as historical records, not newly verified deployment results.
- **Production (`xboxpmihpscndexsxytq`)**: untouched.
- **Untracked scratch artifacts (5, excluded from commit `404e9d8`, preserved locally)**:
  - `handoff-full-diff.txt`
  - `migration013-enqueue-selection.txt`
  - `payments-diff-remaining.txt`
  - `recoverflow-review.diff`
  - `tally-sync-agent/reconcile_op_3581ff44_snapshot.json`

## B. Outbound Customer Sync & Final Filter Correction

- Committed in `404e9d8`:
  - Migration 019 (`supabase/migrations/20261231000019_tally_outbound_customers.sql`) and SQL regression test (`supabase/tests/migration019_tally_outbound_customers.sql`).
  - Generalized `tally_outbound_operations` and `tally_outbound_attempts` supporting both `create_customer_ledger` and `create_receipt_voucher`.
  - Customer snapshot (`private.build_tally_outbound_customer_snapshot`) and enqueue RPC (`public.enqueue_tally_outbound_customer`), plus `source_mappings` persistence on acknowledgement.
  - Edge Function acknowledgement (`tally-outbound/index.ts`) and inbound/outbound race protection (`tally-sync/index.ts`).
  - Python customer-ledger XML generation, marker lookup, verification, and ambiguous-timeout recovery (`outbound_xml.py`, `tally_client.py`, `outbound_worker.py`).
  - Customers UI **Push to Tally** action and persisted operation status (`src/pages/Customers.tsx`, `src/lib/tally/outboundCustomerStatus.ts`).
- **Final customer status filter correction (included in `404e9d8`)**:
  - In `src/lib/tally/outboundCustomerStatus.ts`, `selectAuthoritativeOutboundCustomerOperations()` now uses:
    ```ts
    if (row.operation_type !== 'create_customer_ledger') continue;
    ```
    excluding rows with missing or different operation types.

## C. Validation Results (Commit `404e9d8`)

- **Run after the final one-line filter correction**:
  - `npx tsc --noEmit`: **PASS**
  - `npm run build:staging`: **PASS** *(emitted non-fatal warnings: deprecated `esbuild` option, outdated Browserslist data, and a bundle larger than 500 kB)*
  - `git diff --cached --check`: **PASS**
- **Broader previous validation run *(not rerun after the final one-line filter correction)***:
  - Disposable PostgreSQL 17 replay (`000`–`019`): **PASS**
  - SQL regression suites `013`–`019`: **PASS** (including Migration 017 independent runs: **3/3 PASS**)
  - Python `unittest` suite: **PASS**
  - Deno checks: **PASS**
  - Node tests: **63/63 PASS**

## D. Next Milestone

1. Prepare a separately reviewed Staging deployment plan for Migration 019 and the corresponding Edge Function updates (`tally-outbound`, `tally-sync`).
2. Before any remote operation:
   - Verify the current Staging project ref (`oxmxzisoysquoabnvlwu`).
   - Check the current remote migration list.
   - Check deployed Edge Function versions.
   - Obtain explicit owner authorization.
3. After deployment, perform a controlled outbound customer-ledger test using a **fresh test customer** (do not reuse or mutate existing receipt-test records) and verify:
   - TallyPrime ledger creation.
   - Backend operation status (`succeeded`).
   - Customer `source_mappings` record.
   - RecoverFlow UI status.

------------------------------------------------------------------------

# 23. Phase 1C/1D: Collision Safety Fix & Controlled Staging Deployment (2027-01-01)

> **Status note (2027-01-01):** Commit `533440f` and controlled Staging deployment of Migration 019 + `tally-outbound` v6 + `tally-sync` v6 to `oxmxzisoysquoabnvlwu` are complete and verified. Production (`xboxpmihpscndexsxytq`) remains untouched. Live Tally customer export has **not** been executed yet.

## A. Commit `533440f` & Python Validation

- **Commit**: `533440f` — `fix: prevent outbound Tally customer ledger name collisions` (unpushed; branch `recoverflow-security-fixes` is `ahead 2` of `origin/recoverflow-security-fixes`).
- **Modified Python files**:
  - `tally-sync-agent/app/data_extractor.py`
  - `tally-sync-agent/app/outbound_worker.py`
  - `tally-sync-agent/tests/test_outbound_customer.py`
- **Fresh test & build results**:
  - `python -m unittest tests.test_outbound_customer -v`: **13/13 PASS**
  - `python -m unittest discover -s tests -v`: **85/85 PASS**
  - `npm run build:staging`: **PASS** (`dist/` built in 3.20s; non-fatal Vite/Browserslist/chunk-size warnings only)

## B. Staging Preflight & Reconciliation Diagnostics (`oxmxzisoysquoabnvlwu`)

- Scoped to isolated test business `a6d62442-0abc-4581-b34d-ceea943690eb`, connection `11a2a77d-34ec-4594-8a85-a92360ad533a`, company GUID `35ca8353-db28-48f6-9e3e-eba6315b5bfe` (`RecoverFlow Incrremental Test`):
  - Connection status: `reconciliation_required` (`last_sync_at`: `2026-12-30 18:43:42.74343+00`).
  - Open `reconciliation_issues`: **3** (`missing_bill_details` on Invoices 1, 2, and 3 because Tally vouchers omitted a bill due date; no financial integrity issues).
  - Pending `sync_field_conflicts`: **0**.
  - Running `sync_logs`: **0** (latest syncs: 4 `completed`, 1 `partial` targeted sync with `records_failed = 0`).
  - Outbound queue before deployment: **2** `create_receipt_voucher` operations (`succeeded`), **0** unfinished operations.

## C. Recovery Checkpoint & Deployment Verification

- **Backup location (outside repository, restricted ACL)**: `C:\Users\ninad\.recover-flow-backups\staging-m019-20270101-153941`
  - `schema_public_private.sql`: **407,973 bytes** (`public` and `private` schemas)
  - `data_public_private.sql`: **69,567 bytes** (`--data-only`, `public` and `private` schemas)
  - Verified exact table & row coverage against live Staging counts: `private.tally_outbound_staging_allowlist` (1/1), `public.integration_connections` (2/2), `public.source_mappings` (11/11), `public.tally_outbound_operations` (2/2), `public.tally_outbound_attempts` (9/9).
- **Migration 019**: `20261231000019_tally_outbound_customers.sql` applied via `npx supabase db push --linked --yes`; `npx supabase migration list --linked` confirms **000–019** parity on `oxmxzisoysquoabnvlwu`.
- **Edge Functions deployed (`--no-verify-jwt --project-ref oxmxzisoysquoabnvlwu`)**:
  - `tally-outbound`: **ACTIVE**, version **6**, `verify_jwt: false`
  - `tally-sync`: **ACTIVE**, version **6**, `verify_jwt: false`
  - `tally-pair`: **ACTIVE**, version **3**, `verify_jwt: false` (untouched)
- **Post-deployment Staging data verification**:
  - `tally_outbound_operations`: 2 total (`create_receipt_voucher` `succeeded`: 2, `create_customer_ledger`: 0).
  - `source_mappings`: 11 total.
  - `private.tally_outbound_staging_allowlist`: 1 row (`a6d62442-0abc-4581-b34d-ceea943690eb`).

## D. Remaining Risks & Next Steps

- **Git state**: `recoverflow-security-fixes` is `ahead 2` (`404e9d8`, `533440f`), unpushed; `HANDOFF.md` has unstaged updates; 5 scratch artifacts remain untracked.
- **Reconciliation status**: The 3 open `missing_bill_details` issues on the isolated connection remain intentionally untouched; if `Push to Tally` or UI gating requires `connected` status or issue acknowledgement, resolve/acknowledge them only under explicit authorization.
- **Next step**: Execute a controlled live outbound customer-ledger test on Staging using a fresh test customer after separate owner authorization.

------------------------------------------------------------------------

# 24. Phase 1E Pre-Test Blocker: `<CMPINFO><LEDGER>` Metadata Matched by `parse_ledgers_xml()` (2027-01-01)

> **Status note (2027-01-01):** Phase 1E live outbound customer test **stopped during pre-test checks** before starting `dev:staging`, creating any customer, enqueueing any operation, or importing to TallyPrime. No application source code was modified.

- **Pre-test verification results**:
  - Staging ref (`oxmxzisoysquoabnvlwu`), `HEAD` (`533440f`), active Tally company (`RecoverFlow Incrremental Test`, GUID `35ca8353-db28-48f6-9e3e-eba6315b5bfe`), outbound entitlement (`a6d62442-0abc-4581-b34d-ceea943690eb`), and `.env.staging` URL (`https://oxmxzisoysquoabnvlwu.supabase.co`) all verified.
  - `RF Outbound Cust Test 001` does **not** exist in RecoverFlow (`0` rows) or TallyPrime (`<DATA><COLLECTION>` empty) or `tally_outbound_operations` (`0` customer ops, `0` unfinished ops, `2` succeeded receipts, `11` source mappings).
- **Root cause of blocker**:
  - `TallyDataExtractor.parse_ledgers_xml()` (`tally-sync-agent/app/data_extractor.py`) uses `root.findall(".//LEDGER")`.
  - Live TallyPrime XML Collection responses include `<BODY><DESC><CMPINFO><LEDGER>27</LEDGER></CMPINFO>` alongside `<BODY><DATA><COLLECTION>...</COLLECTION></DATA>`.
  - Previously (`filter_customer_group=True`), `<CMPINFO><LEDGER>` was silently skipped because `parent=""` is not in `Sundry Debtors`.
  - With `filter_customer_group=False` (outbound collision check in `fetch_ledger_by_name()`), `<CMPINFO><LEDGER>27</LEDGER>` is parsed as a ledger entry with `name=""`, causing `fetch_ledger_by_name(..., filter_customer_group=False)` to raise `TallyProtocolError: Malformed Tally ledger lookup response for 'RF Outbound Cust Test 001': missing ledger name`.
- **Required fix (awaiting authorization)**: Scope `parse_ledgers_xml()` (or `fetch_ledger_by_name()` XML parsing) to `<DATA>//LEDGER` / `<COLLECTION>/LEDGER` instead of `.//LEDGER` so `<CMPINFO>` summary counts are excluded while malformed `<LEDGER>` elements inside `<COLLECTION>` still fail closed.

------------------------------------------------------------------------

# 25. Phase 1E Live Outbound Customer Synchronization Verified (`PASS`, 2027-01-01)

> **Status note (2027-01-01):** Live end-to-end outbound customer synchronization (`RecoverFlow Staging -> TallyPrime`) **PASSED** on `oxmxzisoysquoabnvlwu` using commit `f989bcc`. Production (`xboxpmihpscndexsxytq`) remains untouched.

## A. Commit `f989bcc` Fix & Regression Verification

- **Commit**: `f989bcc` — `fix: exclude Tally company metadata from ledger lookup` (unpushed; branch `recoverflow-security-fixes` is `ahead 3` of `origin/recoverflow-security-fixes`).
- **Fix summary**: `TallyDataExtractor.fetch_ledger_by_name()` (`tally-sync-agent/app/data_extractor.py`) now validates `len(root.findall(".//DATA/COLLECTION")) == 1` and passes `collections[0]` to `parse_ledgers_xml()`, excluding `<CMPINFO><LEDGER>` metadata while keeping missing/ambiguous collection checks and nameless-entry validation intact.
- **Fresh Python tests**: `tests.test_outbound_customer` (**14/14 PASS**), full suite `discover -s tests` (**86/86 PASS**).

## B. Live Outbound Customer Test Evidence (`2027-01-01`)

- **Environment**: Staging `oxmxzisoysquoabnvlwu`, business `ninadTrader` (`a6d62442-0abc-4581-b34d-ceea943690eb`), connection `11a2a77d-34ec-4594-8a85-a92360ad533a`, Tally company `RecoverFlow Incrremental Test` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe`), agent `790dd165-3083-4c43-b57f-617082c200a2` (`config.staging.isolated.json`).
- **Customer created (Customers UI)**:
  - **Customer UUID**: `9f72fd78-e91d-426c-972a-e48691613e6d`
  - **Name**: `RF Outbound Cust Test 001` (`phone`: `9876543299`, `email`: `rf-outbound-cust-001@example.com`, `source`: `manual`)
- **Outbound operation**:
  - **Operation UUID**: `6b20852d-b8b4-47cf-b9f3-583f39365171`
  - **Operation type**: `create_customer_ledger`, **Status**: `succeeded`, **Attempt count**: `1`
  - **Idempotency key**: `rf-cust-9f72fd78-e91d-426c-972a-e48691613e6d-11a2a77d-34ec-4594-8a85-a92360ad533a`
  - **Timestamps**: `created_at`: `2027-01-01 10:33:46.290711+00`, `verified_at` / `completed_at`: `2027-01-01 10:34:27.029694+00`
- **Agent execution (`push-outbound-once --limit 1`)**:
  - `{"status": "ok", "claimed": 1, "succeeded": 1, "skipped": 0, "failed": 0, "conflicts": 0, "ambiguous": 0, "errors": []}`
- **TallyPrime independent verification**:
  - **Ledger Name**: `RF Outbound Cust Test 001`, **Parent**: `Sundry Debtors`
  - **Ledger GUID**: `35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1`
  - **Phone**: `9876543299`, **Email**: `rf-outbound-cust-001@example.com`
  - **Narration / Marker**: `[RF-CUST-KEY:rf-cust-9f72fd78-e91d-426c-972a-e48691613e6d-11a2a77d-34ec-4594-8a85-a92360ad533a]` (`matched_by_correlation_marker: true`)
- **Customer `source_mappings` record**:
  - **Mapping ID**: `2d8f9c80-e7ec-40ec-a65a-399372413e61` (`entity_type`: `customer`, `external_id`: `35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1`, `external_reference`: `RF Outbound Cust Test 001`, `internal_record_id`: `9f72fd78-e91d-426c-972a-e48691613e6d`, `last_synced_at`: `2027-01-01 10:34:27.029694+00`)
- **Outbound attempt history (`tally_outbound_attempts`)**:
  1. `e66e1b4e-593c-409c-8f1c-c27a32dfdfaf` — `enqueued` (`attempt_number`: `0`)
  2. `0cdf45dd-31a3-41b8-aaf8-0f44adcf2b40` — `claimed` (`attempt_number`: `1`)
  3. `b2264f12-1360-4fc7-ad34-8b13f5b94b8d` — `verifying` (`attempt_number`: `1`, `requires_tally_lookup`: `true`)
  4. `c3d1f7dc-14cd-4398-b705-fa16cb06f91e` — `succeeded` (`attempt_number`: `1`, `created_in_tally`: `true`, `verified_in_tally`: `true`)
- **Existing records intact**: `2` existing `create_receipt_voucher` `succeeded` operations untouched.
- **Customers UI verification (owner-confirmed after refresh on `http://localhost:8081/`)**:
  - `RF Outbound Cust Test 001` visible, displays **`Synced to Tally`** with ledger name `RF Outbound Cust Test 001`, and **Push to Tally** action is no longer shown.
- **Duplicate prevention evidence (non-destructive)**:
  - `public.enqueue_tally_outbound_customer` returns `already_enqueued: true` on matching `idempotency_key` without inserting.
  - `idx_tally_outbound_ops_customer_company_unique` enforces uniqueness per `(business_id, connection_id, external_company_id, operation_type, customer_id)`.
  - `private.build_tally_outbound_customer_snapshot` raises `23505` if `source_mappings` already maps the customer.
  - `canShowPushCustomerToTally()` returns `false` whenever `operation || mapping` is present.

## C. Pending Inbound Round-Trip Plan

- No standalone `sync-customer` CLI subcommand exists; the agent supports `sync-sales-voucher --voucher-guid <guid>` (targeted) and `sync-once` (full incremental).
- Next controlled test (awaiting separate authorization): create one Sales Voucher in `RecoverFlow Incrremental Test` for `RF Outbound Cust Test 001` and run `python -m app.main --config config.staging.isolated.json sync-sales-voucher --voucher-guid <guid>` to verify inbound round-trip reuse of `9f72fd78-e91d-426c-972a-e48691613e6d` without creating a duplicate customer.

------------------------------------------------------------------------

# 26. Phase 1F Controlled Customer Round-Trip Verification (`PASS`, 2027-01-01)

> **Status note (2027-01-01):** Controlled inbound round-trip verification (`TallyPrime Sales Voucher -> RecoverFlow Staging`) for previously exported customer `RF Outbound Cust Test 001` **PASSED** on `oxmxzisoysquoabnvlwu`. Production (`xboxpmihpscndexsxytq`) remains untouched.

## A. Test Sales Voucher & Targeted Sync Execution

- **TallyPrime Sales Voucher created** (`RecoverFlow Incrremental Test`, `35ca8353-db28-48f6-9e3e-eba6315b5bfe`):
  - **Voucher GUID**: `35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000007` (`voucher_number`: `4`, `date`: `20261231`)
  - **Customer**: `RF Outbound Cust Test 001` (`ISBILLWISEON`: `Yes`, `Sundry Debtors`), **Sales ledger**: `RF Incremental Test Sales`
  - **Amount**: `₹100.00`, **Bill allocation**: `New Ref` → `RF-CUST-ROUNDTRIP-001`
- **Targeted inbound sync command**:
  - `python -m app.main --config config.staging.isolated.json sync-sales-voucher --voucher-guid "35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000007"`
  - **CLI result**: `status = "completed"`, `sync_log_id = "7e1c45aa-5179-4255-b3b9-16f031787468"`, `ledgers = {processed: 1, created: 0, updated: 1, failed: 0}`, `sales_vouchers = {processed: 1, created: 1, updated: 0, failed: 0}`
  - **`sync_logs` record**: `status = "partial"` (expected for targeted `sync-sales-voucher`), `records_processed = 2`, `records_created = 1`, `records_updated = 1`, `records_failed = 0`, `error_details = []`.

## B. Persisted Backend & UI Verification

- **Customer reuse confirmed**:
  - `customers_count`: **6** before → **6** after (`matching_cust_count`: **1**, UUID `9f72fd78-e91d-426c-972a-e48691613e6d`).
  - Existing customer `source_mappings` row `2d8f9c80-e7ec-40ec-a65a-399372413e61` remains linked to `9f72fd78-e91d-426c-972a-e48691613e6d` / `35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1`.
  - Existing customer outbound operation `6b20852d-b8b4-47cf-b9f3-583f39365171` remains `succeeded`.
- **Imported invoice & mapping**:
  - **Invoice UUID**: `46f551c7-8f64-4e2c-b8d8-709ad0048a6c` (`invoice_number`: `4`, `customer_id`: `9f72fd78-e91d-426c-972a-e48691613e6d`, `invoice_date`: `2026-12-31`, `total_amount`: `100.00`, `paid_amount`: `0.00`, `status`: `unpaid`, `source`: `tally`)
  - **Invoice `source_mappings` ID**: `5ef3e819-9215-44b3-8cc6-df74547554b5` (`entity_type`: `invoice`, `external_id`: `35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000007`, `tally_bill_ref`: `RF-CUST-ROUNDTRIP-001`)
- **Existing payment & receipt isolation**: `payments_count` = **5** before → **5** after; `2` existing `create_receipt_voucher` `succeeded` operations remain intact.
- **Invoices UI verification (owner-confirmed on `http://localhost:8081/`)**: Invoice #4 displayed under `RF Outbound Cust Test 001` with `₹100` total, `₹0` paid, `₹100` outstanding, and `Unpaid` status.
- **Note / limitation**: `due_date` on Invoice #4 is `null` because TallyPrime's `fetch_bills_outstanding_for_party` returned `credit_period: ""` / no due date for the newly created bill.

## C. Next Milestone

- Push verified local commits (`404e9d8`, `533440f`, `f989bcc`) and finalize `HANDOFF.md` commit when authorized by the owner.
- Optional: test an outbound `create_receipt_voucher` payment against Invoice #4 (`RF-CUST-ROUNDTRIP-001`) if end-to-end customer + invoice + receipt round-trip coverage is desired.

------------------------------------------------------------------------

# 27. Post-Phase 1F Handoff Reconciliation & Null Due-Date Assessment (2027-01-01)

> **Status note (2027-01-01):** Read-only reconciliation of Git, Staging deployment, and null `due_date` behavior completed after Phase 1F `PASS`. No code, database, or deployment changes were made.

- **Git & deployment summary**:
  - Branch `recoverflow-security-fixes`, `HEAD` = `f989bcc`, `ahead 3` (`404e9d8`, `533440f`, `f989bcc`), unpushed.
  - Staging (`oxmxzisoysquoabnvlwu`): Migrations `000`–`019` applied; `tally-outbound` v6, `tally-sync` v6, `tally-pair` v3 (`ACTIVE`, `verify_jwt: false`).
  - Phase 1E (outbound customer sync) and Phase 1F (inbound round-trip reuse) verified `PASS`.
  - Existing `missing_bill_details` reconciliation issues on connection `11a2a77d-34ec-4594-8a85-a92360ad533a` remain untouched.
  - Production (`xboxpmihpscndexsxytq`) remains untouched.
  - External Staging frontend hosting deployment remains unverified (only local `npm run build:staging` and `npm run dev:staging` were run).
- **Null invoice `due_date` assessment (no code change required)**:
  - `TallyDataTransformer.transform_sales_voucher()` (`tally-sync-agent/app/data_transformer.py`) leaves `due_date = None`, `due_date_status = 'missing'`, and `due_date_source = 'missing'` when TallyPrime's `BILLDUE` and `BILLCREDITPERIOD` are both empty; it intentionally never falls back to `invoice_date` or customer `payment_terms_days`.
  - `hasReliableDueDate()`, `isInvoiceOverdue()`, `deriveCanonicalInvoiceStatus()`, `getInvoiceOverdueDays()` (`src/lib/formatters.ts`), and `FollowUps.tsx` / `Dashboard.tsx` / `Invoices.tsx` / `Reports.tsx` exclude `due_date_status = 'missing'` from overdue aging and reminders.
  - Confirmed as expected source-data behavior; no code change is needed.

------------------------------------------------------------------------

# 28. Phase 1G End-to-End Receipt Against Round-Trip Invoice (`PASS`, 2027-01-01)

> **Status note (2027-01-01):** Full `Customer -> Invoice -> Receipt` round-trip verification **PASSED** on Staging (`oxmxzisoysquoabnvlwu`) and TallyPrime (`RecoverFlow Incrremental Test`). Production (`xboxpmihpscndexsxytq`) remains untouched.

## A. Payment, Allocation & Invoice State

- **Payment UUID**: `19d9e93e-a488-4fa1-ba52-de21069d0239` (`₹25.00`, `Cash`, `payment_date: 2027-01-01`, `RF Outbound Cust Test 001` `9f72fd78-e91d-426c-972a-e48691613e6d`).
- **Payment allocation** (`7e892e62-cc82-4663-a634-68a294988941`): `allocated_amount = 25.00`, `invoice_id = 46f551c7-8f64-4e2c-b8d8-709ad0048a6c`, `source = 'manual'`.
- **Invoice #4** (`46f551c7-8f64-4e2c-b8d8-709ad0048a6c`): `total_amount = 100.00`, `paid_amount = 25.00`, `outstanding_amount = 75.00`, `status = 'partially_paid'`.

## B. Outbound Operation, Attempts & Source Mapping

- **Outbound operation** (`bdbd7bc6-44c4-4711-80ca-383fafbb2c02`): `operation_type = 'create_receipt_voucher'`, `status = 'succeeded'`, `attempt_count = 1`, `tally_voucher_guid = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000008'`, `tally_voucher_master_id = '8'`, `tally_voucher_number = '4'`, `verified_at = completed_at = '2027-01-01 11:27:58.43161+00'`.
- **Attempt history (`tally_outbound_attempts`)**:
  1. `a4c621d0-36fd-42b3-bd15-8a580c8f53dc` — `enqueued` (`attempt_number = 0`)
  2. `471903a6-1db2-43d2-87b3-7e8a2bebb161` — `claimed` (`attempt_number = 1`)
  3. `56dc83b6-2804-4895-bf5d-2bd6afd08f5e` — `verifying` (`attempt_number = 1`, `requires_tally_lookup = true`)
  4. `da5d653e-1c02-48cd-b04b-d87317285f62` — `succeeded` (`attempt_number = 1`, `created_in_tally = true`, `verified_in_tally = true`)
- **Payment `source_mappings`** (`4b1426e5-486a-4ec1-9c5d-ec3e757942a4`): `entity_type = 'payment'`, `external_id = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000008'`, `external_reference = '4'`, `internal_record_id = '19d9e93e-a488-4fa1-ba52-de21069d0239'`.

## C. TallyPrime & Record-Count Verification

- **Tally Receipt Voucher #4** (`35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000008`, `master_id = '8'`): `amount = 25.00`, `cash_bank_ledger_name = 'Cash'`, `bill_allocations = [{tally_bill_ref: 'RF-CUST-ROUNDTRIP-001', bill_type: 'Agst Ref', amount: '25.00'}]`, `matched_by_correlation_marker = true`.
- **Bill-wise outstanding (`RF-CUST-ROUNDTRIP-001`)**: `opening_amount = -100.00`, `outstanding_amount = -75.00`.
- **Customer ledger balance (`RF Outbound Cust Test 001`)**: `closing_balance = -75.00` (`₹75.00 Dr`).
- **Business record counts (`a6d62442-0abc-4581-b34d-ceea943690eb`)**: `customers_count = 6` (unchanged), `invoices_count = 9` (unchanged), `payments_count = 6` (+1), `unfinished_ops = 0`, `succeeded_receipts = 3` (+1), `succeeded_customers = 1` (unchanged). No duplicate or unrelated changes.

------------------------------------------------------------------------

# 29. Phase 2B: Local Outbound Invoice Database Foundation (2027-01-01)

> **Status note (2027-01-01):** Implemented and tested **locally only**. Migration 020 has **NOT** been deployed to Staging (`oxmxzisoysquoabnvlwu`) or Production (`xboxpmihpscndexsxytq`), and live Sales Voucher XML transmission / Invoices UI **Push to Tally** are **not** yet implemented or live-verified.

## A. Migration 020 & SQL Regression Suite (Local-only)

- **Migration**: `supabase/migrations/20270102000020_tally_outbound_invoices.sql`
- **SQL test**: `supabase/tests/migration020_tally_outbound_invoices.sql`
- **Schema & RPC changes**:
  - Generalized `public.tally_outbound_operations` and `public.tally_outbound_attempts` with `invoice_id` FK, `operation_type IN ('create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher')`, strict single-target `entity_target_check` constraints, and partial unique index `idx_tally_outbound_ops_invoice_company_unique`.
  - Added `public.tally_sales_ledger_mappings` + admin-only `upsert_tally_sales_ledger_mapping()` / `delete_tally_sales_ledger_mapping()` (separate from `tally_ledger_mappings` payment-method mappings).
  - Added `private.build_tally_outbound_invoice_snapshot()` and `public.enqueue_tally_outbound_invoice(p_invoice_id UUID)` (`rf-inv-<invoice_id>-<connection_id>` idempotency key, `RF-INV-<invoice_id>` bill ref, entitlement/company/tenant checks, `manual`-only + finalized `unpaid`/`overdue` + `paid_amount = 0` + `tax_amount = 0` + `discount = 0` + `total_amount > 0` + single-line/no-multi-line `invoice_items` + mapped-customer + mapped-sales-ledger gates).
  - Extended `claim_tally_outbound_operations`, `begin_tally_outbound_export` (revalidates all exported snapshot fields including `due_date_status`, `description`, `source`, and single-line `invoice_items`), `ack_tally_outbound_operation` (preserves 10-arg signature, requires verified Tally `v_vch_num` without substituting `invoice_number`, enforces company/GUID binding, atomically writes `source_mappings` `entity_type = 'invoice'` + `tally_bill_ref`), and `fail_tally_outbound_operation` while preserving `already_acknowledged: true` compatibility.
  - Updated `validate_source_mapping_ownership()` for `entity_type = 'invoice'` to permit `manual` invoices only when a matching `succeeded` `create_sales_voucher` operation exists.
  - Added `enforce_outbound_invoice_concurrency_guard()` (`BEFORE UPDATE` on `public.invoices`, lock order `L9 -> L11`) and `enforce_outbound_invoice_item_concurrency_guard()` (`BEFORE INSERT OR UPDATE OR DELETE` on `public.invoice_items`) blocking edits, item mutations, cancellations, and payments while `create_sales_voucher` is pending/ambiguous (`40001`), blocking post-export financial edits/cancellations/item mutations (`42501`), and permitting `record_invoice_payment` / `allocate_existing_payment` after export succeeds.
  - Updated `sync_upsert_tally_invoice()` so outbound-exported invoices pass through the existing `ALTERID` 6-case matrix (`unversioned_rejected`, `stale_ignored`, `version_hash_conflict`) first, preserve verified `tally_bill_ref` / `external_version` / `source_hash` on discrepancies, and report conflicts (`updated` + `conflicts` or `edited_conflict` on cancellation) without overwriting or duplicating the RecoverFlow invoice.

## B. Local PostgreSQL 17 Validation Results

- Disposable `postgres:17` replay (`000`–`020`): **PASS**
- `supabase/tests/migration020_tally_outbound_invoices.sql`: **PASS**
- `supabase/tests/migration019_tally_outbound_customers.sql`: **PASS**
- `supabase/tests/migration013_tally_outbound_receipts.sql`: **PASS**
- `supabase/tests/migration014_tally_outbound_staging_allowlist.sql`: **PASS**
- `supabase/tests/migration015_tally_outbound_service_role_entitlement.sql`: **PASS**
- `supabase/tests/migration016_tally_bill_ref_capture.sql`: **PASS**
- `supabase/tests/migration017_tally_outbound_dead_letter_reconciliation.sql`: **PASS**
- `supabase/tests/migration018_tally_connection_status_refresh.sql`: **PASS**

## C. Remaining Work (Phase 2C)

- Implement `create_sales_voucher` XML builder/verification/worker (`outbound_xml.py`, `tally_client.py`, `outbound_worker.py`), `tally-sync` active `create_sales_voucher` race guard, `tally-outbound` Edge Function/UI support (`Invoices.tsx`, `outboundInvoiceStatus.ts`, Sales ledger mapping UI), and Staging deployment upon explicit authorization.

------------------------------------------------------------------------

# 30. Phase 2C: Python Sales Voucher Outbound Agent (Local & Mocked Only, 2027-01-01)

> **Status note (2027-01-01):** Implemented and tested **locally with mocked Tally/API clients only**. Live Tally Sales Voucher export remains **disabled** pending Phase 2D Edge Function / RPC `verification_evidence` contract enforcement, compatible-agent gating, and Staging deployment.

## A. Modified & Created Files

- `tally-sync-agent/app/outbound_xml.py`: Added `format_invoice_correlation_marker()` (`[RF-INV-KEY:<id>]`), `validate_invoice_snapshot()`, `build_sales_voucher_import_xml()` (Accounting Voucher View, customer debit + `New Ref` `tally_bill_ref`, Sales ledger credit, Tally-assigned voucher number), `build_find_sales_voucher_by_remote_id_xml()`, `parse_sales_voucher_lookup_xml()`, and `verify_sales_voucher()`.
- `tally-sync-agent/app/tally_client.py`: Added `import_sales_voucher()` and `find_sales_voucher_by_remote_id()`.
- `tally-sync-agent/app/api_client.py`: Extended `ack_outbound_operation()` with optional `verification_evidence` payload (omitted when `None` to preserve receipt/customer compatibility).
- `tally-sync-agent/app/outbound_worker.py`: Added `_lookup_and_ack_existing_invoice()`, `_process_invoice_operation()` (authoritative pre-export existence lookup, timeout/error read-only recovery, mandatory read-back verification), and `create_sales_voucher` dispatch in `run_once()`.
- `tally-sync-agent/tests/test_outbound_invoice.py` *(new)*: 6 mocked test suites covering XML generation, snapshot validation, read-back mismatch/missing-identity rejection, verified creation + evidence ack, duplicate-free recovery, and fail-closed timeout/lookup/rejected-ack handling.

## B. Local Validation Results

- `python -m unittest tests.test_outbound_invoice -v`: **6/6 PASS**
- `python -m unittest discover -s tests -v`: **92/92 PASS**
- `git diff --check`: **PASS**

## C. Phase 2D Backend Contract & Remaining Work

- **Backend acknowledgement contract gap**: `tally-outbound/index.ts` (`ack_operation`) and `ack_tally_outbound_operation` currently accept the 10-argument receipt/customer contract and do **not** validate `verification_evidence` (party/sales ledger identities, amount, `New Ref` `tally_bill_ref`) server-side. Phase 2D must add server-side validation of `verification_evidence` (backward-compatible for receipt/customer ops) and compatible-agent gating before enabling live Sales Voucher export.
- **Remaining Phase 2D scope**: `tally-sync/index.ts` active `create_sales_voucher` race guard, `tally-outbound/index.ts` `verification_evidence` validation, frontend `outboundInvoiceStatus.ts` / `Invoices.tsx` **Push to Tally** + Sales ledger mapping UI, and authorized Staging deployment.

------------------------------------------------------------------------

# 31. Phase 2D.1: Outbound Sales Voucher Backend Integration & Inbound Safety (Local Only, 2027-01-01)

> **Status note (2027-01-01):** Implemented and verified **locally only** (disposable PG17, Deno/TypeScript checks, Node VM tests, and Python `unittest`). Migration 020 remains unapplied to Staging, `tally-outbound` / `tally-sync` Edge Functions remain undeployed, and live Sales Voucher export remains **disabled** (`sales_voucher_export_enabled = false`, `TALLY_OUTBOUND_SALES_ENABLED` unset, `sync_agents.allowed_outbound_types` excluding `create_sales_voucher` by default).

## A. Implemented Changes

1. **Server-Side Acknowledgement Verification (`20270102000020_tally_outbound_invoices.sql`, `tally-outbound/index.ts`)**:
   - Extended `ack_tally_outbound_operation` with an 11-argument overload (`p_verification_evidence JSONB`) while preserving the 10-argument overload for Migration 013 lock-order and receipt/customer compatibility.
   - For `create_sales_voucher`, `ack_tally_outbound_operation` now requires `p_verification_evidence` and validates `voucher_type` (`Sales`), `matched_by_correlation_marker = true`, `date` (`YYYYMMDD`), `party_ledger_name`, `sales_ledger_name`, `amount` (within `0.01`), and `bill_allocations` containing a `New Ref` entry matching `tally_bill_ref` and `total_amount` against `payload_snapshot`, persisting `verification_evidence` in `tally_outbound_attempts.details`.
   - `tally-outbound/index.ts` (`ack_operation`) rejects non-object `verification_evidence` with HTTP 400 and forwards `p_verification_evidence`.
2. **Server-Enforced Agent Compatibility & Sales Export Feature Gating (`20270102000020_tally_outbound_invoices.sql`, `tally-outbound/index.ts`)**:
   - Added `public.sync_agents.allowed_outbound_types TEXT[] NOT NULL DEFAULT ARRAY['create_receipt_voucher', 'create_customer_ledger']` and `private.tally_outbound_staging_allowlist.sales_voucher_export_enabled BOOLEAN NOT NULL DEFAULT false`.
   - Added 6-argument `claim_tally_outbound_operations(..., p_allowed_operation_types TEXT[])` (keeping 5-argument backward-compatible overload) intersecting `p_allowed_operation_types`, `sync_agents.allowed_outbound_types`, and `allowlist.sales_voucher_export_enabled` for `create_sales_voucher`.
   - `tally-outbound/index.ts` (`claim_operations`) gates `create_sales_voucher` behind `TALLY_OUTBOUND_SALES_ENABLED === 'true'`.
3. **Inbound/Outbound Race Protection (`data_transformer.py`, `sync_engine.py`, `tally-sync/index.ts`, `20270102000020_tally_outbound_invoices.sql`)**:
   - `TallyDataTransformer.transform_sales_voucher()` extracts `[RF-INV-KEY:<id>]` from `narration` into `outbound_correlation_key` after `compute_source_hash(payload)` (leaving existing hashes unchanged).
   - `tally-sync/index.ts` parses `outbound_correlation_key` (or `[RF-INV-KEY:...]` in `description`), forwards `p_outbound_correlation_key` to `sync_upsert_tally_invoice`, handles `deferred_outbound_pending` (`deferred++`), returns `deferred` in `push_batch`, and withholds `sync_checkpoints` advancement when `deferred > 0`.
   - `SyncEngine._push_with_retry_and_recovery()` and `run_once()` withhold local SQLite checkpoint advancement and missing-voucher reconciliation checkpoint advancement when `deferred > 0` without enqueuing a failed batch.
   - `sync_upsert_tally_invoice()` (`p_outbound_correlation_key TEXT DEFAULT NULL`) defers unmapped inbound Sales Vouchers matching an active/unresolved or concurrently committed `create_sales_voucher` operation (`pending`, `claimed`, `verifying`, `retryable_failed`, `dead_letter`, `succeeded`) under `FOR KEY SHARE` by `idempotency_key` or `tally_bill_ref`, returning `status = 'deferred_outbound_pending'` without creating duplicate invoices.

## B. Local Verification Results

- Fresh disposable `postgres:17` migration replay (`000`–`020`): **PASS** (`exit=0`)
- Individual SQL regression suites on the same fresh `postgres:17` instance:
  - `supabase/tests/migration013_tally_outbound_receipts.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration014_tally_outbound_staging_allowlist.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration015_tally_outbound_service_role_entitlement.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration016_tally_bill_ref_capture.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration017_tally_outbound_dead_letter_reconciliation.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration018_tally_connection_status_refresh.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration019_tally_outbound_customers.sql`: **PASS** (`exit=0`)
  - `supabase/tests/migration020_tally_outbound_invoices.sql`: **PASS** (`exit=0`, including legacy 10-arg `ack_tally_outbound_operation` rejection for `create_sales_voucher` and 5-arg `claim_tally_outbound_operations` capability/allowlist gating)
- `deno check supabase/functions/tally-outbound/index.ts supabase/functions/tally-sync/index.ts`: **PASS** (`exit=0`)
- `node --test src/lib/edge/__tests__/tallyOutbound.test.ts src/lib/edge/__tests__/tallySyncP0.test.ts`: **54/54 PASS** (`exit=0`)
- `python -m unittest discover -s tests -v` (in `tally-sync-agent`): **93/93 PASS** (`exit=0`)
- `npx tsc --noEmit`: **PASS** (`exit=0`)
- `git diff --check`: **PASS** (`exit=0`)

## C. Remaining Phase 2D.2 Scope

- Completed below in Section 32.

------------------------------------------------------------------------

# 32. Phase 2D.2: Frontend Sales Ledger Mapping & Invoices Push to Tally (Local Only, 2027-01-01)

> **Status note (2027-01-01):** Implemented and verified **locally only** (`tsc --noEmit`, `vite build --mode staging`, Node outbound tests, and disposable PG17 SQL tests for the read-only entitlement extension). Migration 020 and Edge Functions remain unapplied/undeployed on Staging, live Sales export remains **disabled**, and Production remains untouched.

## A. Changed & Created Files

- `supabase/migrations/20270102000020_tally_outbound_invoices.sql`: Extended `public.get_tally_outbound_entitlement_status(p_business_id)` (read-only, preserving `enabled` and `reason`) to return `sales_voucher_export_enabled` and `has_compatible_sales_agent` without exposing `private.tally_outbound_staging_allowlist`.
- `supabase/tests/migration020_tally_outbound_invoices.sql`: Added assertions verifying `get_tally_outbound_entitlement_status` reports `sales_voucher_export_enabled` and `has_compatible_sales_agent` accurately.
- `src/types/database.ts`: Added `invoice_id` and `'create_sales_voucher'` to `TallyOutboundOperationSummary`, plus `TallyInvoiceSourceMappingSummary`, `TallySalesLedgerMapping`, and `TallyOutboundEntitlementStatus`.
- `src/lib/tally/outboundInvoiceStatus.ts` *(new)*: Implemented `isSalesVoucherOutboundAvailable()`, `selectAuthoritativeOutboundInvoiceOperations()`, `selectInvoiceSourceMappings()`, `selectSalesLedgerMapping()`, `getOutboundInvoiceStatusPresentation()`, and `canShowPushInvoiceToTally()`.
- `src/components/settings/IntegrationsTab.tsx`: Added the **Default Sales Ledger Mapping (Sales Ledger for Outbound Invoices)** section scoped to `(business_id, connection_id, external_company_id)` using `tally_sales_ledger_mappings`, `upsert_tally_sales_ledger_mapping`, and `delete_tally_sales_ledger_mapping` (owner/admin-only edits, stale-request `fetchRequestIdRef` guard, clearly separated from Cash/Bank payment-method mappings).
- `src/pages/Invoices.tsx`: Added **Push to Tally** (`enqueue_tally_outbound_invoice`), persisted Sales Voucher sync status pills (`Not synced`, `Queued`, `Syncing`, `Verifying`, `Synced to Tally — #<voucher_number>`, `Retry required`, `Needs review`), duplicate-submission guard, and `fetchRequestIdRef` stale-request guard while preserving RecoverFlow's original `invoice_number`.
- `src/lib/edge/__tests__/outboundInvoiceStatus.test.ts` *(new)*: Added 5 unit/static-invariant tests covering Sales availability fail-closed gating, invoice/mapping/role/duplicate eligibility, cross-company isolation, status labels, and stale-request/allowlist invariants.

## B. Local Verification Results

- `node --test src/lib/edge/__tests__/outboundInvoiceStatus.test.ts src/lib/edge/__tests__/outboundCustomerStatus.test.ts src/lib/edge/__tests__/outboundPaymentStatus.test.ts`: **16/16 PASS** (`exit=0`)
- `npx tsc --noEmit`: **PASS** (`exit=0`)
- `npm run build:staging`: **PASS** (`exit=0`)
- Disposable `postgres:17` SQL tests for `get_tally_outbound_entitlement_status` extension (`migration014`, `migration015`, `migration020`): **3/3 PASS** (`exit=0`)
- `git diff --check`: **PASS** (`exit=0`)

## C. Frontend Behaviour & Limitations

- **Fail-closed gating**: `Invoices.tsx` hides **Push to Tally** unless `get_tally_outbound_entitlement_status` returns `enabled === true`, `sales_voucher_export_enabled === true`, and `has_compatible_sales_agent === true`; it never infers Sales readiness from receipt/customer entitlement.
- **No ledger auto-creation**: `IntegrationsTab.tsx` requires manual selection/entry of an existing Tally Sales ledger name (and optional GUID) per bound company; it never invents ledger GUIDs or auto-creates Tally ledgers.
- **Non-Tally & existing workflows preserved**: Excel/CSV, PDF, WhatsApp reminders, payment recording, customer sync, and receipt sync remain unchanged.

## D. Git Status & Phase 2E Requirements

- Branch: `recoverflow-security-fixes` (in sync with `origin/recoverflow-security-fixes` at `abee21a`), uncommitted Phase 2B–2D.2 changes + 5 preserved scratch artifacts (`handoff-full-diff.txt`, `migration013-enqueue-selection.txt`, `payments-diff-remaining.txt`, `recoverflow-review.diff`, `tally-sync-agent/reconcile_op_3581ff44_snapshot.json`).
- **Remaining Phase 2E scope**: Authorized Staging deployment of Migration 020, `tally-outbound`, and `tally-sync`; Staging allowlist & agent capability enablement for isolated test business (`ninadTrader`); and controlled live end-to-end Sales Voucher export + round-trip verification.

------------------------------------------------------------------------

# 33. Phase 2E.1: Local Release-Readiness Verification (2027-01-01)

> **Verdict:** **READY** for local release checkpoint (`recoverflow-security-fixes`). Live Sales Voucher export remains **disabled** by default; Staging deployment, remote migrations, and live Tally testing require explicit owner authorization.

## A. Complete Validation Suite Results

- Fresh disposable `postgres:17` replay (`000`–`020`): **PASS** (`MIGRATIONS_000_020_EXIT=0`)
- SQL regression suites on fresh `postgres:17`:
  - `migration013_tally_outbound_receipts.sql`: **PASS** (`exit=0`)
  - `migration014_tally_outbound_staging_allowlist.sql`: **PASS** (`exit=0`)
  - `migration015_tally_outbound_service_role_entitlement.sql`: **PASS** (`exit=0`)
  - `migration016_tally_bill_ref_capture.sql`: **PASS** (`exit=0`)
  - `migration017_tally_outbound_dead_letter_reconciliation.sql`: **PASS** (`exit=0`)
  - `migration018_tally_connection_status_refresh.sql`: **PASS** (`exit=0`)
  - `migration019_tally_outbound_customers.sql`: **PASS** (`exit=0`)
  - `migration020_tally_outbound_invoices.sql`: **PASS** (`exit=0`)
- `node --test src/lib/edge/__tests__/tallyOutbound.test.ts src/lib/edge/__tests__/tallySyncP0.test.ts src/lib/edge/__tests__/outboundInvoiceStatus.test.ts src/lib/edge/__tests__/outboundCustomerStatus.test.ts src/lib/edge/__tests__/outboundPaymentStatus.test.ts`: **70/70 PASS** (`exit=0`)
- `python -m unittest discover -s tests -v` (in `tally-sync-agent`): **93/93 PASS** (`exit=0`)
- `deno check supabase/functions/tally-outbound/index.ts supabase/functions/tally-sync/index.ts`: **PASS** (`exit=0`)
- `npx tsc --noEmit`: **PASS** (`exit=0`)
- `npm run build:staging`: **PASS** (`exit=0`, warnings only: `esbuild` deprecated option in `vite:react-swc` and >500 kB chunk warning)
- `git diff --check`: **PASS** (`exit=0`)

## B. Proposed Checkpoint Commit Message

`feat: add outbound Tally sales voucher sync, safety gates, and UI`

## C. Remaining Live Verification & Staging Rollout Sequence

1. **Pre-deploy**: Commit only the reviewed Phase 2B–2E.1 files (excluding the 5 scratch artifacts).
2. **Database**: Apply `20270102000020_tally_outbound_invoices.sql` to Staging (`oxmxzisoysquoabnvlwu`); confirm `sales_voucher_export_enabled = false` and existing `sync_agents.allowed_outbound_types` exclude `create_sales_voucher`.
3. **Edge Functions**: Deploy `tally-outbound` (with `TALLY_OUTBOUND_SALES_ENABLED` initially unset/false) and `tally-sync` to Staging (`verify_jwt = false`, explicit `authenticateAgent`).
4. **Controlled Enablement (`ninadTrader` only)**: Configure default Sales ledger in Integrations Settings, enable `sales_voucher_export_enabled = true` on `private.tally_outbound_staging_allowlist`, set `TALLY_OUTBOUND_SALES_ENABLED=true`, and enable `create_sales_voucher` on the isolated `sync_agents` row.
5. **Live Verification**: Export one eligible manual unpaid invoice, verify `create_sales_voucher` read-back + `ack_operation` + `source_mappings`, run inbound incremental sync to confirm `outbound_reused` `noop` without duplication, and verify a subsequent Receipt Voucher payment against the exported invoice.
6. **Recovery**: To halt Sales export immediately without affecting receipts/customers, unset `TALLY_OUTBOUND_SALES_ENABLED` and set `sales_voucher_export_enabled = false`.

------------------------------------------------------------------------

# 34. Phase 2E.3: Controlled Staging Deployment (2027-01-01)

> **Verdict:** **PASS** — Migration 020 and updated Edge Functions `tally-outbound` (v7) and `tally-sync` (v7) are deployed to Staging (`oxmxzisoysquoabnvlwu`) with all Sales Voucher export gates **disabled**. Production (`xboxpmihpscndexsxytq`) remains completely untouched.

## A. Preflight & Exact Deployment Commands

- **Git state**: Branch `recoverflow-security-fixes`, `HEAD` and `origin/recoverflow-security-fixes` = `a8006a8a9bd858a1aa07f2e7343f2562a6022dc2`, zero unexpected tracked changes, all 5 scratch artifacts preserved.
- **Linked project**: `recover-flow-staging` (`oxmxzisoysquoabnvlwu`).
- **Pre-deploy migration dry-run** (`npx supabase db push --linked --dry-run`): **PASS** (`exit=0`) — only `20270102000020_tally_outbound_invoices.sql` pending.
- **Apply Migration 020** (`npx supabase db push --linked --yes`): **PASS** (`exit=0`).
- **Migration parity check** (`npx supabase migration list --linked`): **PASS** (`exit=0`) — `000`–`020` matched between local and Staging.
- **Post-push dry-run** (`npx supabase db push --linked --dry-run`): **PASS** (`exit=0`, `upToDate: true`).
- **Deploy Edge Functions**:
  - `npx supabase functions deploy tally-outbound --no-verify-jwt --project-ref oxmxzisoysquoabnvlwu --yes`: **PASS** (`exit=0`)
  - `npx supabase functions deploy tally-sync --no-verify-jwt --project-ref oxmxzisoysquoabnvlwu --yes`: **PASS** (`exit=0`)

## B. Edge Function Versions & Sales Export Gate States

- **`tally-outbound`**: v6 → **v7** (`ACTIVE`, `verify_jwt: false`, application-level `authenticateAgent`).
- **`tally-sync`**: v6 → **v7** (`ACTIVE`, `verify_jwt: false`, application-level `authenticateAgent`).
- **`tally-pair`**: **v3** (unchanged, `ACTIVE`, `verify_jwt: false`).
- **Sales export gates (verified disabled)**:
  - `TALLY_OUTBOUND_SALES_ENABLED` secret on Staging: **unset** (`secrets list` confirmed absent).
  - `private.tally_outbound_staging_allowlist.sales_voucher_export_enabled`: **`false` by default** (Migration 020).
  - `public.sync_agents.allowed_outbound_types`: **`DEFAULT ARRAY['create_receipt_voucher', 'create_customer_ledger']`** (excludes `create_sales_voucher`).

## C. Post-Deployment Compatibility & Remaining Limitations

- **Isolated agent compatibility (`config.staging.isolated.json`)**:
  - `send_heartbeat()` → `{"ok": true, "connection_status": "reconciliation_required", "external_company_id": "35ca8353-db28-48f6-9e3e-eba6315b5bfe", "external_company_name": "RecoverFlow Incrremental Test"}` (`exit=0`).
  - `claim_outbound_operations(limit=1)` against `tally-outbound` v7 → `{"claimed_count": 0, "bound_company_id": "35ca8353-db28-48f6-9e3e-eba6315b5bfe"}` (`exit=0`).
- **Remaining limitations / next steps**:
  - Live Sales Voucher export remains disabled until explicit Phase 2E.4 enablement for `ninadTrader` (`sales_voucher_export_enabled = true`, `TALLY_OUTBOUND_SALES_ENABLED=true`, `create_sales_voucher` on isolated agent, and default Sales ledger mapping in Settings).
  - No external frontend hosting deployment was performed; local Staging dev/build uses the updated UI.
  - Production (`xboxpmihpscndexsxytq`) was not accessed or modified.

------------------------------------------------------------------------

# 35. Phase 2E.4 Pre-Enablement Verification (Read-Only, 2027-01-01)

> **Verdict:** **READY** for isolated enablement on Staging (`oxmxzisoysquoabnvlwu` / `ninadTrader`). No defects or unintended queue side effects found.

## A. Actual Staging Gate Values (`oxmxzisoysquoabnvlwu`)

- `private.tally_outbound_staging_allowlist`: 1 row (`id = true`, `business_id = a6d62442-0abc-4581-b34d-ceea943690eb`, `environment = 'staging'`, `project_ref = 'oxmxzisoysquoabnvlwu'`, `sales_voucher_export_enabled = false`).
- `public.sync_agents` (`790dd165-3083-4c43-b57f-617082c200a2`): `status = 'active'`, `agent_version = '1.0.0'`, `allowed_outbound_types = ["create_receipt_voucher", "create_customer_ledger"]`.
- `TALLY_OUTBOUND_SALES_ENABLED` secret: **unset**.
- `public.tally_sales_ledger_mappings` (`a6d62442-0abc-4581-b34d-ceea943690eb`): **0 rows** (no default Sales ledger configured yet).

## B. Isolated Identity & Reconciliation Findings

- **Business**: `ninadTrader` (`a6d62442-0abc-4581-b34d-ceea943690eb`).
- **Connection**: `11a2a77d-34ec-4594-8a85-a92360ad533a` (`provider = 'tallyprime'`, `status = 'reconciliation_required'`, `external_company_id = '35ca8353-db28-48f6-9e3e-eba6315b5bfe'`, `external_company_name = 'RecoverFlow Incrremental Test'`).
- **Open reconciliation issues (4)** / **Pending field conflicts (0)**: All 4 open issues on `11a2a77d-34ec-4594-8a85-a92360ad533a` are `issue_type = 'missing_bill_details'` (`entity_type = 'invoice'`, Vouchers 1–4 missing bill due date in Tally).
- **Eligibility impact**: **Does not block** invoice export — both `enqueue_tally_outbound_invoice` (Migration 020) and `isTallyConnectionOutboundReady` (`outboundPaymentStatus.ts`) explicitly permit `status = 'reconciliation_required'`.

## C. Outbound Queue, Local Frontend & Agent Readiness

- `tally_outbound_operations`: Only historical `succeeded` operations exist (`1` receipt on `11d0760e-...`; `1` customer + `2` receipts on `a6d62442-...`). Zero unresolved operations and zero active leases (`unresolved_or_active_leases = []`).
- **Local Staging frontend**: Vite Staging dev server running on `http://localhost:8081/`.
- **Isolated agent (`tally-sync-agent/config.staging.isolated.json`)**: Configured for `https://oxmxzisoysquoabnvlwu.supabase.co/functions/v1` with `agent_state.staging.isolated.db` (`checkpoints: 3`, `pending_batches: 0`).
- **Remaining intentional enablement steps**: Set `sales_voucher_export_enabled = true`, set `TALLY_OUTBOUND_SALES_ENABLED=true`, add `'create_sales_voucher'` to `sync_agents.allowed_outbound_types` for `790dd165-3083-4c43-b57f-617082c200a2`, and configure default Sales ledger mapping in Integrations Settings.

------------------------------------------------------------------------

# 36. Phase 2E.4: Isolated Sales Export Enablement (Staging Only, 2027-01-01)

> **Verdict:** **PASS** — Isolated Sales Voucher export is enabled for `ninadTrader` (`a6d62442-0abc-4581-b34d-ceea943690eb`) on Staging (`oxmxzisoysquoabnvlwu`). Production (`xboxpmihpscndexsxytq`) remains untouched.

## A. Precheck & Phase 1G Integrity

- **Phase 1G operation (`bdbd7bc6-44c4-4711-80ca-383fafbb2c02`)**: `status = 'succeeded'`, `payment_id = 19d9e93e-a488-4fa1-ba52-de21069d0239`, `tally_voucher_guid = 35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000008`, `tally_voucher_number = '4'`, payment `source_mappings` row `4b1426e5-486a-4ec1-9c5d-ec3e757942a4` intact.
- **Receipt count clarification**: 3 total succeeded `create_receipt_voucher` operations globally across Staging (`1` on `11d0760e-eda2-40c0-9fad-4e88a856672d`, `2` on `a6d62442-0abc-4581-b34d-ceea943690eb`), plus `1` succeeded `create_customer_ledger` on `a6d62442-0abc-4581-b34d-ceea943690eb`. Zero unresolved operations or active leases.
- **Tally ledger verification**: Read-only TallyPrime lookup in `RecoverFlow Incrremental Test` (`35ca8353-db28-48f6-9e3e-eba6315b5bfe`) confirmed `RF Incremental Test Sales` (`guid = 35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000cf`, `parent = 'Sales Accounts'`).

## B. Applied Configuration Changes (Before → After)

1. **Default Sales Ledger Mapping (`upsert_tally_sales_ledger_mapping`)**:
   - Before: 0 rows for `ninadTrader`.
   - After: `id = d79080b7-cf74-46ee-ba24-899098420381`, `connection_id = 11a2a77d-34ec-4594-8a85-a92360ad533a`, `external_company_id = 35ca8353-db28-48f6-9e3e-eba6315b5bfe`, `tally_ledger_name = 'RF Incremental Test Sales'`, `tally_ledger_guid = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000cf'`.
2. **Isolated Agent Capability (`public.sync_agents` `790dd165-3083-4c43-b57f-617082c200a2`)**:
   - Before: `["create_receipt_voucher", "create_customer_ledger"]`
   - After (1 row updated): `["create_receipt_voucher", "create_customer_ledger", "create_sales_voucher"]`
3. **Staging Allowlist (`private.tally_outbound_staging_allowlist` `id = true`, `business_id = a6d62442-...`)**:
   - Before: `sales_voucher_export_enabled = false`
   - After (1 row updated): `sales_voucher_export_enabled = true`
4. **Global Edge Flag (`npx supabase secrets set TALLY_OUTBOUND_SALES_ENABLED=true --project-ref oxmxzisoysquoabnvlwu --yes`)**:
   - Before: unset
   - After: `TALLY_OUTBOUND_SALES_ENABLED` set (`secrets list` shows `updated_at = 2027-01-01T13:46:57.159Z`; runtime `Deno.env.get` value will be exercised during Phase 2E.5 live export).

## C. Verification & Isolation

- Other businesses and agents remain excluded (`other_agents = []`, `other_allowlist = []`).
- Queue remains unchanged (`unresolved = []`, identical succeeded counts).
- Runtime limitation: `supabase secrets list` returns a hashed value rather than plaintext, and `--read-only` SQL inspection does not execute `authenticated`-granted `get_tally_outbound_entitlement_status`; authenticated UI/runtime verification happens in Phase 2E.5.

------------------------------------------------------------------------

# 37. Phase 2E.5: Live Outbound Sales Voucher Export & Inbound Round-Trip Verification (2027-01-02)

> **Verdict:** **PASS** — RecoverFlow invoice `INV-1008` was exported to TallyPrime as Sales Voucher `#5` and reused cleanly during targeted inbound synchronization without duplication, invoice-number overwrite, or accounting drift.

## A. Migration 021 & Commit `47ce4c1`

- **Commit**: `47ce4c1` (`fix: synchronize invoice item tax rate on explicit zero-tax edits`) on `recoverflow-security-fixes`.
- **Migration 021**: `supabase/migrations/20270103000021_fix_update_invoice_details_zero_tax_items.sql` + regression test `supabase/tests/migration021_update_invoice_details_zero_tax.sql` applied to Staging (`oxmxzisoysquoabnvlwu`); clears `invoice_items.tax_rate` to `0` only on explicit `p_tax_amount = 0` edits of single-line `manual` invoices, enabling `INV-1008` (`4fb8a65f-e863-46e0-b476-92e04900183f`) to be corrected via the normal Edit Invoice UI.

## B. Live Outbound Export Verification (`INV-1008` → Tally Sales Voucher `#5`)

- **Outbound operation**: `id = 928808d9-8a6b-4b0b-9d51-998547bf9638`, `operation_type = 'create_sales_voucher'`, `status = 'succeeded'`, `idempotency_key = 'rf-inv-4fb8a65f-e863-46e0-b476-92e04900183f-11a2a77d-34ec-4594-8a85-a92360ad533a'`, `tally_voucher_guid = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000009'`, `tally_voucher_master_id = '9'`, `tally_voucher_number = '5'`, `tally_bill_ref = 'RF-INV-4fb8a65f-e863-46e0-b476-92e04900183f'`, `verified_at = completed_at = 2027-01-02T09:10:35.652104+00:00`.
- **Attempts lifecycle**: `enqueued` (`0`) → `claimed` (`1`) → `verifying` (`1`) → `succeeded` (`1`, `created_in_tally = true`, `verified_in_tally = true`).
- **Source mapping**: `id = 96146cf2-5513-4ef5-a058-68f0b627b58d` (`entity_type = 'invoice'`, `external_id = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000009'`, `external_reference = '5'`, `tally_bill_ref = 'RF-INV-4fb8a65f-e863-46e0-b476-92e04900183f'`).
- **TallyPrime verification**: Unique Sales Voucher `#5` (`guid = 35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000009`, `alter_id = '9'`, `date = 20270101`, `party_name = 'RF Outbound Cust Test 001'`, `amount = -100.00`, `New Ref = 'RF-INV-4fb8a65f-e863-46e0-b476-92e04900183f'`, correlation marker `[RF-INV-KEY:rf-inv-4fb8a65f-e863-46e0-b476-92e04900183f-11a2a77d-34ec-4594-8a85-a92360ad533a]`).

## C. Targeted Inbound Round-Trip Verification

- **Command**: `python -m app.main --config config.staging.isolated.json sync-sales-voucher --voucher-guid 35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000009` (`exit=0`, `sync_log_id = 689c8d50-7d85-417f-8944-0fea05cf37bd`, `sales_vouchers: {processed: 1, created: 0, updated: 0, failed: 0}`).
- **Before → After counts (`ninadTrader`)**: `total_invoices: 12 → 12`, `total_invoice_mappings: 5 → 5` (zero duplicates).
- **Invoice & mapping after sync**: `INV-1008` preserved (`invoice_number = 'INV-1008'`, `source = 'manual'`, `subtotal = 100`, `discount = 0`, `tax_amount = 0`, `total_amount = 100`, `paid_amount = 0`, `status = 'unpaid'`, `updated_at` unchanged); `source_mappings` row `96146cf2-...` backfilled `external_version = 9` and `source_hash = 4a524b9e3cb242374793a26690b21eb004de2f1d190a7350a811a9545871dc27`; `0` reconciliation issues and `0` field conflicts on `INV-1008`.

------------------------------------------------------------------------

# 38. Phase 2E.6: Final Receipt Settlement & Phase 2 Completion Verification (2027-01-02)

> **Final Phase 2 Verdict:** **PASS** — Full end-to-end Phase 2 cycle verified on Staging (`oxmxzisoysquoabnvlwu`): `INV-1008` exported to Tally Sales Voucher `#5`, round-trip synced without duplication, partially settled via ₹25 UPI payment exported to Tally Receipt Voucher `#5` (`Agst Ref` against `RF-INV-4fb8a65f-e863-46e0-b476-92e04900183f`), with exact ₹75 + ₹75 = ₹150 customer outstanding parity across RecoverFlow and TallyPrime.

## A. Phase 2E.6 Payment & Receipt Verification

- **UPI Ledger Mapping (`tally_ledger_mappings`)**: `id = 00227ce1-c250-4daa-9009-384853cd3fde`, `payment_method = 'UPI'`, `tally_ledger_name = 'RF Incremental Test Bank'`, `external_company_id = '35ca8353-db28-48f6-9e3e-eba6315b5bfe'`, `updated_at = 2027-01-02T09:35:27.712517+00:00`.
- **Payment (`b9b75411-7e46-4168-9414-feb91eafe5b7`)**: `amount = 25`, `unallocated_amount = 0`, `payment_date = '2027-01-02'`, `payment_method = 'UPI'`, `transaction_reference = 'UPI/803443756649'`, `source = 'manual'`, `is_cancelled = false`.
- **Allocation (`36cbc2e9-e274-48c7-b185-fa872ece2f89`)**: `invoice_id = 4fb8a65f-e863-46e0-b476-92e04900183f` (`INV-1008`), `allocated_amount = 25`, `source = 'manual'`.
- **Outbound Operation (`d28f8bc1-e3e6-42c2-960a-836f7e6d20b4`)**: `operation_type = 'create_receipt_voucher'`, `status = 'succeeded'`, `tally_voucher_guid = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-0000000a'`, `tally_voucher_master_id = '10'`, `tally_voucher_number = '5'`, `verified_at = completed_at = 2027-01-02T09:36:39.014399+00:00`.
- **Attempt History**: `enqueued` (`0`) → `claimed` (`1`) → `verifying` (`1`) → `succeeded` (`1`, `created_in_tally = true`, `verified_in_tally = true`).
- **Source Mapping (`4a06a794-6faf-44bb-9ce7-e4c6b6a413f2`)**: `entity_type = 'payment'`, `external_id = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-0000000a'`, `external_reference = '5'`.
- **TallyPrime Receipt Voucher `#5`**: Unique (`count = 1`), `guid = '35ca8353-db28-48f6-9e3e-eba6315b5bfe-0000000a'`, `alter_id = '10'`, `date = '20270102'`, `amount = '25.00'`, `Agst Ref = 'RF-INV-4fb8a65f-e863-46e0-b476-92e04900183f'` (`25.00`).

## B. Customer Balances & Parity (`RF Outbound Cust Test 001`)

- **Previous Bill (`#4`, `46f551c7-8f64-4e2c-b8d8-709ad0048a6c`)**: `total = 100`, `paid = 25`, `outstanding = 75`, `status = 'partially_paid'`.
- **`INV-1008` (`4fb8a65f-e863-46e0-b476-92e04900183f`)**: `total = 100`, `paid = 25`, `outstanding = 75`, `status = 'partially_paid'`.
- **Total Customer Outstanding**: **₹150** in RecoverFlow, matching TallyPrime `RF Outbound Cust Test 001` `closing_balance = -150.00` (₹150 Dr).
- **Queue & Migrations**: `unresolved_ops = []`; Staging migrations `000`–`021` (including `20270103000021`) all applied and in parity.

## C. Final Git State

- Branch: `recoverflow-security-fixes`, `HEAD` = `47ce4c1` (`fix: synchronize invoice item tax rate on explicit zero-tax edits`), in sync with `origin/recoverflow-security-fixes`.
- Uncommitted changes: `M HANDOFF.md` + 5 preserved scratch artifacts (`handoff-full-diff.txt`, `migration013-enqueue-selection.txt`, `payments-diff-remaining.txt`, `recoverflow-review.diff`, `tally-sync-agent/reconcile_op_3581ff44_snapshot.json`). Production (`xboxpmihpscndexsxytq`) untouched.

------------------------------------------------------------------------

# 39. Phase 3A: Outbound Sales Voucher Cancellation Database Foundation (Local Only, 2027-01-02)

> **Status note (2027-01-02):** Implemented and verified **locally only** on disposable `postgres:17`. Migration 022 remains unapplied to Staging, cancellation gates remain **disabled by default**, and no live Tally cancellation XML or Edge/UI changes are included yet.

## A. Changed & Created Files

- `supabase/migrations/20270104000022_tally_outbound_sales_cancellation.sql` *(new)*:
  - Extends `tally_outbound_operations` and `sync_agents.allowed_outbound_types` to support `'cancel_sales_voucher'` (keeping `DEFAULT ARRAY['create_receipt_voucher', 'create_customer_ledger']`).
  - Adds `private.tally_outbound_staging_allowlist.sales_voucher_cancel_enabled BOOLEAN NOT NULL DEFAULT false` and `private.is_tally_outbound_sales_cancel_entitled(p_business_id)` (independent of `sales_voucher_export_enabled`), plus `sales_voucher_cancel_enabled` and `has_compatible_sales_cancel_agent` in `get_tally_outbound_entitlement_status(p_business_id)`.
  - Adds `private.build_tally_outbound_sales_cancel_snapshot()` and `public.enqueue_tally_outbound_sales_cancellation(p_invoice_id, p_reason)` requiring a manual, unpaid, unallocated, non-cancelled, unconflicted invoice with a verified succeeded `create_sales_voucher` operation and unique `source_mappings` entry (`external_id` + `tally_bill_ref`), explicit 3–500 char reason, and `rf-inv-cancel-<inv>-<conn>` idempotency. Leaves `invoices.status` unchanged on enqueue.
  - Extends `claim_tally_outbound_operations`, `begin_tally_outbound_export`, and `ack_tally_outbound_operation` (requiring verified cancellation evidence `is_cancelled = true`, `voucher_type = 'sales'`, matching GUID, date, party ledger, `tally_voucher_number`, `tally_bill_ref`, and non-stale `alter_id`/`external_version` when provided, persisting `external_version` to `source_mappings`; atomically setting `invoices.status = 'cancelled'` while preserving `invoice_number`, `source = 'manual'`, financial amounts, and `source_mappings`).
  - Extends `enforce_outbound_invoice_concurrency_guard()` and `enforce_outbound_invoice_item_concurrency_guard()` to block payments, allocations, edits, and line-item mutations (`40001`) across all unresolved `cancel_sales_voucher` states (`pending`, `claimed`, `verifying`, `retryable_failed`, `dead_letter`).
  - Updates `public.sync_upsert_tally_invoice()` (22-arg signature preserved) so expected cancellations while `cancel_sales_voucher` is unresolved return `deferred_outbound_pending`, post-cancellation inbound syncs return `noop` (`outbound_cancelled_reused: true`) when `p_is_cancelled = true` or `edited_conflict` (`outbound_cancelled_invoice_cannot_be_reopened`) when `p_is_cancelled = false` without resurrecting the invoice, and unexpected external cancellations without a `cancel_sales_voucher` operation continue returning `edited_conflict` (`outbound_invoice_cancelled_in_tally`).
- `supabase/tests/migration022_tally_outbound_sales_cancellation.sql` *(new)*: Verifies disabled-gate isolation, RBAC/tenant checks, rejection of paid/partially-paid/csv/unmapped/conflicted invoices, duplicate enqueue idempotency, payment/edit/dead-letter concurrency blocking (`40001`), incompatible-agent blocking, unsafe 10-arg/`is_cancelled=false`/mismatched voucher number/stale `alter_id` ack rejection, atomic verified cancellation preserving invoice/mapping, inbound `deferred_outbound_pending` during verifying cancellation, post-cancellation `noop` & non-resurrection, and unexpected external cancellation conflict.

## B. Local PG17 Validation Results

- Disposable `postgres:17` replay (`000`–`022`): **PASS** (`MIGRATIONS_000_022_EXIT=0`)
- All 10 SQL regression suites (`013`–`022`, including `016`, `017`, `018`): **PASS** (`exit=0` each: `013`, `014`, `015`, `016`, `017`, `018`, `019`, `020`, `021`, `022`)
- `git diff --check`: **PASS** (`exit=0`)

## C. Limitations & Next Step

- **Limitation**: `invoices.tally_cancelled` remains `false` for outbound-exported `manual` invoices because `enforce_invoice_financial_integrity()` restricts `tally_cancelled = true` to `source = 'tally'`; Tally cancellation is tracked authoritatively on `tally_outbound_operations` (`cancel_sales_voucher`, `succeeded`).
- **Next step**: **Phase 3B** — Python agent TallyPrime Sales Voucher cancellation XML builder, read-back verification (`is_cancelled == True`), and `outbound_worker.py` dispatch, followed by `tally-outbound` Edge gating (`TALLY_OUTBOUND_SALES_CANCEL_ENABLED`) and Invoices UI cancellation flow.

------------------------------------------------------------------------

# 40. Phase 3B: Local Sales Voucher Cancellation Worker (Local Only, 2027-01-02)

> **Status note (2027-01-02):** Implemented and verified **locally only** with mocked TallyPrime and API responses. Cancellation gates remain **disabled** in all live environments, and no deployment, commit, push, or live Tally cancellation was performed.

## A. Changed & Created Files

- `tally-sync-agent/app/outbound_xml.py`:
  - Added `validate_sales_cancel_snapshot()`, `build_find_sales_voucher_by_guid_xml()`, `parse_sales_voucher_by_guid_xml()`, `build_sales_voucher_cancel_xml()` (documented TallyPrime `Import Data` `<VOUCHER VCHTYPE="Sales" ACTION="Cancel">` targeting exact `GUID`, `DATE`, `VOUCHERTYPENAME`, `VOUCHERNUMBER`, and `NARRATION` — never `Delete` or `Create`), `verify_sales_voucher_pre_cancel()`, and `verify_sales_voucher_post_cancel()` (building Migration 022 `verification_evidence` including `voucher_type`, `is_cancelled`, `date`, `party_ledger_name`, `tally_voucher_guid`, `tally_voucher_number`, `tally_bill_ref`, and `alter_id` when present).
  - Updated `parse_sales_voucher_lookup_xml()` / `parse_receipt_lookup_xml()` to track `is_cancelled_flag`, `is_deleted_flag`, and `alter_id` distinctly.
- `tally-sync-agent/app/tally_client.py`:
  - Added `find_sales_voucher_by_guid()` and `cancel_sales_voucher()`.
- `tally-sync-agent/app/outbound_worker.py`:
  - Added `cancel_sales_voucher` dispatch in `OutboundReceiptWorker.run_once()` -> `_process_sales_cancel_operation()` and `_ack_verified_sales_cancel()`:
    - Performs pre-cancellation GUID read-back; rejects missing, duplicate, deleted, altered (`amount`, `alter_id`), allocated (`Agst Ref` / non-`New Ref`), or identity-mismatched vouchers without sending `Cancel`.
    - Safely recovers already-cancelled (`ISCANCELLED=Yes`, `ISDELETED=No`) vouchers by verifying post-cancel evidence and acknowledging (`created_in_tally=False`) without re-sending `Cancel`.
    - Performs post-cancellation GUID read-back and Migration 022 `ack_outbound_operation` with `verification_evidence`; reports timeouts/protocol errors as `ambiguous_timeout` (non-permanent) and ack rejections/errors as `ack_rejected`/`ack_failed`.
- `tally-sync-agent/tests/test_outbound_sales_cancel.py` *(new)*:
  - Mocked unit tests covering `ACTION="Cancel"` XML, GUID/ALTERID parsing, snapshot validation, successful end-to-end cancellation + `verification_evidence`, identity mismatches, altered/allocated/deleted/stale-version rejections, already-cancelled recovery, pre/cancel/post timeouts, and permanent/transient ack failures.

## B. Local Validation Results

- Complete Python agent test suite (`python -m unittest discover -s tests -v` in `tally-sync-agent`): **PASS** (`Ran 102 tests`, `OK`, `exit=0`).

## C. Limitations & Next Step

- **Limitations**:
  - `tally-outbound` Edge Function (`supabase/functions/tally-outbound/index.ts`) and `Invoices.tsx` UI cancellation gating/controls are not yet implemented; `allowed_outbound_types` in `tally-outbound` still requires update when enabling `cancel_sales_voucher` in Staging.
  - All Phase 3B tests are mocked locally; live TallyPrime `ACTION="Cancel"` XML behavior has not yet been exercised against TallyPrime.
- **Next step**: Implement `tally-outbound` Edge Function cancellation gating (`TALLY_OUTBOUND_SALES_CANCEL_ENABLED`) and `Invoices.tsx` cancellation action, followed by controlled Staging deployment and isolated live verification.

------------------------------------------------------------------------

# 41. Phase 3C: Sales Voucher Cancellation Safeguards, Edge Gating & Frontend Integration (Local Only, 2027-01-02)

> **Status note (2027-01-02):** Implemented and verified **locally only**. `TALLY_OUTBOUND_SALES_CANCEL_ENABLED` defaults to disabled, Migration 022 remains unapplied to Staging, and no deployment, commit, push, remote operation, or live Tally cancellation was performed.

## A. Changed Files

1. **Final Agent Safeguards**:
   - `tally-sync-agent/app/outbound_xml.py`: Updated `build_sales_voucher_cancel_xml()` to use TallySolutions documented `Import` / `Data` / `Vouchers` envelope with `<VOUCHER DATE="DD-Mon-YYYY" TAGNAME="MASTER ID" TAGVALUE="<master_id>" ACTION="Cancel" VCHTYPE="Sales">` (validated against verified `master_id`, `guid`, `date`, and `company`). Added `build_find_bill_outstanding_xml()`, `parse_bill_outstanding_xml()`, and `verify_bill_wise_outstanding_for_cancel()` to verify Tally bill-wise outstanding equals the original unpaid invoice amount before cancellation.
   - `tally-sync-agent/app/tally_client.py`: Added `find_bill_outstanding_for_cancel()`.
   - `tally-sync-agent/app/outbound_worker.py`: `_process_sales_cancel_operation()` now requires verified numeric `master_id` and exact bill-wise outstanding parity (`bill_outstanding_mismatch` on missing, ambiguous, or partially settled bills) before sending `ACTION="Cancel"`.
   - `tally-sync-agent/tests/test_outbound_sales_cancel.py`: Added mocked tests for `TAGNAME="MASTER ID"` XML, missing/mismatched `master_id`, and missing/partial/ambiguous/timed-out bill-wise outstanding checks.
2. **Edge Function Gating**:
   - `supabase/functions/tally-outbound/index.ts`: Added independent `TALLY_OUTBOUND_SALES_CANCEL_ENABLED === 'true'` gating in `claim_operations` so `TALLY_OUTBOUND_SALES_ENABLED` does not enable `cancel_sales_voucher`. Preserved `begin_export`, `ack_operation`, `fail_operation`, and `reconcile_dead_letter` for safe verification/reconciliation of previously attempted cancellations.
   - `src/lib/edge/__tests__/tallyOutbound.test.ts`: Added unit tests verifying independent `TALLY_OUTBOUND_SALES_CANCEL_ENABLED` gating.
3. **Frontend Integration**:
   - `src/types/database.ts`: Added `'cancel_sales_voucher'` to `TallyOutboundOperationSummary.operation_type` and `sales_voucher_cancel_enabled` / `has_compatible_sales_cancel_agent` to `TallyOutboundEntitlementStatus`.
   - `src/lib/tally/outboundInvoiceStatus.ts`: Added `isSalesVoucherCancelAvailable()`, `isOutboundInvoiceOperationUnresolved()`, `selectAuthoritativeOutboundSalesCancelOperations()`, `canShowCancelInvoiceInTally()`, and cancellation status presentations (`Cancellation queued`, `Cancelling in Tally`, `Cancel retry required`, `Cancel needs review`, `Cancelled in Tally`).
   - `src/pages/Invoices.tsx`: Added **Cancel in Tally** action and confirmation dialog (requiring 3–500 char reason) calling `enqueue_tally_outbound_sales_cancellation`, without marking the invoice cancelled locally prior to verified Tally acknowledgement; blocked `Pay` and `Edit Invoice Details` while export/cancellation operations are unresolved; preserved standalone `Cancel Invoice` for non-exported invoices and protected paid/partially-paid exported invoices.
   - `src/lib/edge/__tests__/outboundInvoiceStatus.test.ts`: Added unit tests for `isSalesVoucherCancelAvailable`, `canShowCancelInvoiceInTally`, `selectAuthoritativeOutboundSalesCancelOperations`, `isOutboundInvoiceOperationUnresolved`, and cancellation status badges.

## B. Local Validation Results

- **Python agent test suite** (`python -m unittest discover -s tests -v` in `tally-sync-agent`): **PASS** (`Ran 103 tests`, `OK`, `exit=0`).
- **Edge & frontend unit tests** (`node --experimental-strip-types --test src/lib/edge/__tests__/outboundInvoiceStatus.test.ts src/lib/edge/__tests__/tallyOutbound.test.ts`): **PASS** (`27/27`, `exit=0`).
- **TypeScript check** (`npx tsc --noEmit`): **PASS** (`exit=0`).
- **Deno check** (`deno check supabase/functions/tally-outbound/index.ts`): **PASS** (`exit=0`).
- **Staging build** (`npm run build:staging`): **PASS** (`exit=0`).
- **`git diff --check`**: **PASS** (`exit=0`).

## C. Remaining Limitations

- All Phase 3B/3C tests use mocked TallyPrime XML and API responses; live TallyPrime `TAGNAME="MASTER ID"` `ACTION="Cancel"` and `TYPE=Bill` outstanding queries have not yet been executed against a running TallyPrime instance.
- Migration 022, updated `tally-outbound`, and updated frontend remain local-only and undeployed.

------------------------------------------------------------------------

# 42. Phase 3D: Final Local Release Readiness (2027-01-02)

> **Release Readiness Verdict:** **READY** (local implementation & verification complete; cancellation gates remain disabled, and no commit, push, deployment, or live Tally execution has been performed).

## A. Phase 3D Hardening Fixes

1. **`begin_export` Gate Enforcement (`supabase/functions/tally-outbound/index.ts`)**:
   - When `TALLY_OUTBOUND_SALES_CANCEL_ENABLED !== 'true'`, `begin_export` now inspects `tally_outbound_operations` and rejects fresh, unattempted `cancel_sales_voucher` operations (`requires_tally_lookup = false` and `export_started_at IS NULL`) with HTTP `403` before invoking `begin_tally_outbound_export`. Previously attempted cancellations (`requires_tally_lookup = true` or `export_started_at IS NOT NULL`) remain permitted so verification, acknowledgement, and reconciliation can complete safely.
2. **External Cancellation Protection (`tally-sync-agent/app/outbound_worker.py`)**:
   - `_process_sales_cancel_operation()` now receives `was_previously_attempted=bool(op.get("requires_tally_lookup"))` captured prior to `begin_outbound_export`. On a fresh, unattempted operation (`was_previously_attempted = False`), an already-cancelled voucher in TallyPrime fails closed permanently as `external_cancellation_conflict` instead of being acknowledged as a RecoverFlow cancellation.

## B. Final Validation Results

- **PostgreSQL 17 replay (`000`–`022`, 23 migrations) & SQL suites (`013`–`022`)**: **PASS** (`exit=0` for migrations and all 10 suites `013`–`022`).
- **Node Edge & outbound frontend tests** (`outboundInvoiceStatus.test.ts`, `outboundPaymentStatus.test.ts`, `outboundCustomerStatus.test.ts`, `tallyOutbound.test.ts`, `tallySyncP0.test.ts`): **PASS** (`75/75`, `exit=0`).
- **Complete Python agent test suite** (`python -m unittest discover -s tests -v`): **PASS** (`104/104`, `exit=0`).
- **Deno check** (`deno check supabase/functions/tally-outbound/index.ts`): **PASS** (`exit=0`).
- **TypeScript check** (`npx tsc --noEmit`): **PASS** (`exit=0`).
- **Staging build** (`npm run build:staging`): **PASS** (`exit=0`).
- **`git diff --check`**: **PASS** (`exit=0`).

## C. Preserved Scratch Artifacts & Proposed Commit

- All five untracked scratch artifacts remain preserved untouched (`handoff-full-diff.txt`, `migration013-enqueue-selection.txt`, `payments-diff-remaining.txt`, `recoverflow-review.diff`, `tally-sync-agent/reconcile_op_3581ff44_snapshot.json`).
- **Proposed commit message**: `feat: add outbound Tally Sales Voucher cancellation workflow`

------------------------------------------------------------------------

# 43. Phase 3E.1: Controlled Staging Deployment of Migration 022 & `tally-outbound` v9 (2027-01-02)

> **Status note (2027-01-02):** Deployed to **Staging (`oxmxzisoysquoabnvlwu`) only** from commit `f305430` (`recoverflow-security-fixes`). Sales Voucher cancellation remains **disabled at every gate**, Production (`xboxpmihpscndexsxytq`) remains untouched, and no live Tally writes were executed.

## A. Deployed State (`oxmxzisoysquoabnvlwu`)

- **Migration 022 (`20270104000022_tally_outbound_sales_cancellation.sql`)**:
  - Dry run (`npx supabase db push --remote --dry-run`): confirmed `20270104000022_tally_outbound_sales_cancellation.sql` as the sole pending migration.
  - Applied (`npx supabase db push --remote --yes`): **PASS (`exit=0`)**.
  - Post-deploy `migration list`: `000`–`022` (`20261214000000`–`20270104000022`) all in parity between local and remote.
- **Edge Function `tally-outbound`**:
  - Deployed (`npx supabase functions deploy tally-outbound --project-ref oxmxzisoysquoabnvlwu --no-verify-jwt --yes`): **PASS (`exit=0`)**.
  - Active version: **v9**, `status = ACTIVE`, `verify_jwt = false`, `ezbr_sha256 = 34622d4ea69241cb37b0b33789e7445e5de82d9b29a75622a22e7bb09c53abd9`.
  - Unchanged functions preserved: `tally-sync` v8 (`ACTIVE`, `verify_jwt = false`), `tally-pair` v4 (`ACTIVE`, `verify_jwt = false`).

## B. Post-Deployment Gate Verification

- **Edge Secret (`secrets list`)**: `TALLY_OUTBOUND_SALES_CANCEL_ENABLED` is **unset**; `TALLY_OUTBOUND_SALES_ENABLED` and `TALLY_OUTBOUND_SERVICE_ROLE_JWT` remain intact.
- **Staging Allowlist (`private.tally_outbound_staging_allowlist`)**: Single row for `ninadTrader` (`a6d62442-0abc-4581-b34d-ceea943690eb`, `project_ref = oxmxzisoysquoabnvlwu`, `environment = staging`) has `sales_voucher_cancel_enabled = false`, `sales_voucher_export_enabled = true`.
- **Agent Capability (`public.sync_agents`, `790dd165-3083-4c43-b57f-617082c200a2`)**: `allowed_outbound_types = ['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher']` (`cancel_sales_voucher` excluded).
- **Local agent & frontend**: Python agent at `f305430` and local Staging frontend (`npm run dev:staging`) remain ready for controlled Phase 3E.2 isolated enablement when authorized.

------------------------------------------------------------------------

# 44. Phase 3E.3: Cancelled-Voucher Verification & Safe Dead-Letter Recovery (2027-01-02)

> **Status note (2027-01-02):** Staging cancellation gates were disabled (`TALLY_OUTBOUND_SALES_CANCEL_ENABLED=false`, `sales_voucher_cancel_enabled=false`, `cancel_sales_voucher` removed from isolated agent `allowed_outbound_types`), while Sales, customer, and receipt exports remain preserved. Migration 023 and the updated `tally-outbound` / Python agent changes are implemented and verified **locally only** (not deployed or executed yet).

## A. Root Cause Resolved

- Live TallyPrime (`INV-1009`, Sales Voucher `#6`, `guid = 35ca8353-db28-48f6-9e3e-eba6315b5bfe-0000000b`, `master_id = 11`, `alter_id = 12`) cancelled the voucher cleanly via `ACTION="Cancel"`, clearing `PARTYLEDGERNAME` (`""`), `AMOUNT` (`null`), and bill allocations (`[]`), which caused `verify_sales_voucher_post_cancel()` to fail `c4bcb711-4e0c-4891-9460-c300514eb477` into `dead_letter` (`tally_verification_mismatch`).

## B. Local Implementation

- **Python Agent**:
  - `tally-sync-agent/app/outbound_xml.py`: Updated `verify_sales_voucher_post_cancel()` to accept Tally's cancelled-voucher representation (`party_ledger_name = ""`, `amount = None` or `0.00`, `bill_allocations = []`) while rejecting mismatched non-empty party names, non-zero amounts, non-empty bill allocations, or identity/version mismatches, and never fabricating missing Tally fields in `verification_evidence`. Added `verify_bill_cleared_after_cancel()` requiring verified zero remaining bill outstanding.
  - `tally-sync-agent/app/outbound_worker.py` & `api_client.py`: Updated `_ack_verified_sales_cancel()` to verify post-cancel bill clearing before ack; added verification-only `reconcile_dead_letter_sales_cancel()` (never sends `ACTION="Cancel"`).
  - `tally-sync-agent/tests/test_outbound_sales_cancel.py`: Updated/added mocked tests using the actual Tally cancelled-voucher representation, identity mismatch, failed/uncleared bill lookup, and dead-letter recovery.
- **Forward-Only Migration 023 (`supabase/migrations/20270104000023_tally_outbound_cancel_verification_and_recovery.sql`)**:
  - Deployed Migration 022 left untouched.
  - Updates `ack_tally_outbound_operation()` (`cancel_sales_voucher` branch) to allow empty/omitted `party_ledger_name`, require numeric `tally_voucher_master_id`, require `bill_outstanding_verified_cleared = true`, and reject mismatched non-empty party details.
  - Adds `public.reconcile_tally_outbound_sales_cancel_dead_letter()` (`service_role` only, strict lock order `L1 -> L2 -> L5 -> L7 -> L9 -> L11`) to atomically recover `dead_letter` (`requires_tally_lookup = true`) `cancel_sales_voucher` operations without modifying original `payload_snapshot`, `invoice_number`, `source`, or `source_mappings`.
  - Regression test: `supabase/tests/migration023_tally_outbound_cancel_verification_and_recovery.sql`.
- **Edge Function (`supabase/functions/tally-outbound/index.ts`)**:
  - Added `action = 'reconcile_sales_cancel_dead_letter'` routing to `reconcile_tally_outbound_sales_cancel_dead_letter`.

## C. Validation Results

- **PostgreSQL 17 replay (`000`–`023`, 24 migrations) & SQL suites (`013`–`023`)**: **PASS** (`exit=0` for migrations and all 11 suites `013`–`023`).
- **Complete Python agent test suite** (`python -m unittest discover -s tests -v`): **PASS** (`107/107`, `exit=0`).
- **Node Edge & outbound frontend tests** (`outboundInvoiceStatus.test.ts`, `outboundPaymentStatus.test.ts`, `outboundCustomerStatus.test.ts`, `tallyOutbound.test.ts`, `tallySyncP0.test.ts`): **PASS** (`76/76`, `exit=0`).
- **Deno check** (`deno check supabase/functions/tally-outbound/index.ts`): **PASS** (`exit=0`).
- **TypeScript check** (`npx tsc --noEmit`): **PASS** (`exit=0`).
- **`git diff --check`**: **PASS** (`exit=0`).
