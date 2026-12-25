# RecoverFlow --- Engineering Handoff

> Last updated: 2026-12-25\
> Branch: `recoverflow-security-fixes`\
> Latest commit: `51817ae` ---
> `fix: correct reverse invoice payment lock ordering`\
> Remote status: ahead of `origin/recoverflow-security-fixes` by 3 commits at last verified check\
> Staging migrations: `000`--`010` applied\
> Local-only migrations (unapplied to Staging): `011`, `012` (committed), `013`, `014` (untracked/local-only)\
> Staging Edge Functions: `tally-pair` and `tally-sync` deployed (`tally-outbound` local-only, undeployed)\
> Production: untouched; do not deploy without explicit owner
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
- **Remaining deployment prerequisites**: Owner approval to push Migrations `011`--`014` to Staging (`oxmxzisoysquoabnvlwu`), deploy `tally-outbound` to Staging, insert the single designated Staging test business UUID into `private.tally_outbound_staging_allowlist`, and configure `tally_ledger_mappings`.
