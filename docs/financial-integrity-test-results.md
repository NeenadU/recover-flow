# RecoverFlow — Financial Integrity Test Results

**Test Run Date:** 2026-12-16
**Branch:** `recoverflow-security-fixes`
**Verified Migration File:** `supabase/migrations/20261216000006_financial_integrity_audit_fixes.sql`
**Migration 006 SHA-256 (post-test):** `D25CCE5C3DF8887E03A2CFB2BBF80BE2EA8B6E5EA388478057607C78DD3A3891`
**Local Environment:** Windows 11, Node.js `v24.11.1`, Python `unittest`, Vite `v8.0.10`, TypeScript (`tsc`), `esbuild` `0.27.7`, Docker `postgres:17` (`PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit`); remote CLI tools (`supabase`, `deno`) not used/installed.

---

## 1. Summary of Executed Checks & Automated Tests

| Suite / Check | Execution Method | Tests Run | Passed | Failed | Skipped | Status |
|---|---|---:|---:|---:|---:|---|
| TypeScript typecheck | `npx tsc --noEmit` | — | — | 0 | — | **PASSED** |
| Staging Vite production build | `npm run build:staging` | 2855 modules | — | 0 | — | **PASSED** (3.63s) |
| Spreadsheet parser/validator/export tests | Bundled via `esbuild` -> `node --test` (`src/lib/spreadsheet/__tests__/spreadsheet.test.ts`) | 8 | 8 | 0 | 0 | **PASSED** |
| Tally sync stabilization tests | Bundled via `esbuild --format=esm` -> `node --test` (`src/lib/spreadsheet/__tests__/tallySyncStabilization.test.ts`) | 10 | 10 | 0 | 0 | **PASSED** |
| Security & payment integrity tests | Bundled via `esbuild` -> `node --test` (`src/lib/spreadsheet/__tests__/securityAndPaymentIntegrity.test.ts`) | 11 | 11 | 0 | 0 | **PASSED** |
| Financial integrity audit tests | Bundled via `esbuild` -> `node --test` (`src/lib/spreadsheet/__tests__/financialIntegrityAudit.test.ts`) | 9 | 9 | 0 | 0 | **PASSED** |
| Python Tally sync agent unit tests | `python -m unittest discover -s tally-sync-agent/tests -v` | 15 | 15 | 0 | 0 | **PASSED** (0.361s) |

**Total Automated Unit / Static / In-Memory Simulation Tests Passed:** 53 (38 Node.js tests + 15 Python tests), 0 failed, 0 skipped.

---

## 2. Financial Integrity Test Coverage (`financialIntegrityAudit.test.ts`)

1. **Static SQL & Caller Verification (3 tests)**
   - Verifies `20261216000006_financial_integrity_audit_fixes.sql` adds `payments_import_batch_id_fkey`, `invoices_import_batch_id_fkey`, `customers_import_batch_id_fkey` (`ON DELETE SET NULL`), orphan/cross-business pre-checks, normalized `NULLIF(TRIM(external_id), '')` duplicate pre-checks, `source_mappings` ambiguity pre-check & `idx_source_mappings_payment_internal_unique`, `idx_payments_tally_external_identity` & `idx_payments_import_external_identity`, drops `invoices_business_id_invoice_number_key`, preserves `idx_invoices_business_number_unique` (`WHERE status <> 'cancelled'`), drops overloaded 12-arg/11-arg signatures cleanly, sets exact `REVOKE`/`GRANT` matrix (including `validate_source_mapping_ownership`), enforces `'tally'` source trust, requires `p_connection_id`/`p_external_company_id`, rejects ambiguous/missing `source_mappings`, and adds `v_remaining_active_allocs` to the legacy branch of `sync_update_tally_receipt`.
   - Verifies zero malformed SQL regressions: balanced `$$` dollar-quotes, single clean `CREATE TRIGGER` & `CREATE UNIQUE INDEX` declarations (`trg_validate_payment_cross_business` covering all 8 columns), single `SELECT format(...)` / `GROUP BY` / `RAISE EXCEPTION` in audits 1d/1e, `SELECT * INTO v_mapping` strictly preceding `v_mapping.*` usage, zero duplicate `SET` column assignments in `sync_update_tally_receipt`, and `1:2` `enter`/`exit` bypass balance.
   - Verifies `src/lib/spreadsheet/importer.ts` no longer maps `'tally_file'` to `'tally'` or strips batch/external metadata via `record_invoice_payment`, and `supabase/functions/tally-sync/index.ts` passes `p_connection_id` and `p_external_company_id` plus uses `source_mappings.upsert`.

2. **In-Memory Simulation Tests Mirroring Migration `006` (6 test suites)**
   - **Payment creation & source trust (`Section 11.1`)**: fully allocated payment, partially allocated payment, unallocated receipt, zero/negative amount rejection, invalid payment method rejection, null date rejection, cancelled invoice rejection, cross-business invoice rejection, cross-customer invoice rejection, rejection of authenticated user spoofing `source = 'tally'` / `'tally_agent'`, acceptance of `'tally_file'`.
   - **Allocation & concurrency (`Section 11.2`)**: multi-invoice + remainder allocation, multiple staged allocations to same invoice, over-unallocated rejection, over-invoice-balance rejection, cancelled invoice rejection, cross-business rejection, serialized concurrent `Promise.allSettled` allocation race preventing invoice over-crediting.
   - **Reversal (`Section 11.3`)**: reverse fully allocated, reverse partially allocated, reverse unallocated, idempotent repeat reversal, reverse multi-allocation receipt, verify `paid_amount`/`status`/`unallocated_amount` and preserved audit columns (`is_cancelled`, `cancelled_at`, `cancel_reason`).
   - **Imports, batch ownership, external-id idempotency & invoice uniqueness (`Section 11.4`)**: idempotent identical payment re-import, conflict rejection on changed metadata without overwriting, cross-business same `external_id`, multi-company Tally same `external_id`, missing `external_id` manual payments, simulated timeout retry & concurrent duplicate Tally receipt submission, nonexistent `import_batch_id` rejection, cross-business `import_batch_id` rejection, active case-insensitive invoice uniqueness (`draft`..`overdue`) + reuse after `cancelled`.
   - **Tally synchronization (`Section 11.5`)**: non-Tally (`manual`) payment supplied to `sync_update_tally_receipt` rejected, first sync, wrong `connection_id` rejected, changed receipt amount & allocation re-balancing, `edited_conflict` on `manually_edited_after_sync`, receipt cancellation reversal, legacy 1-to-1 Tally payment failing safely with `allocation_conflict` when reversal would drop `paid_amount` below remaining active allocations.
   - **Migration `006` Review Additions (`Section 4` coverage)**: external IDs with leading/trailing whitespace (`'  CSV-WS-1  '`, `'  HIST-RAW-1 '`), empty/whitespace-only external IDs (`''`, `'   '`) stored as NULL without colliding, concurrent duplicate submissions with whitespace normalization, same voucher ID across different Tally companies and different connections, missing `connection_id`/`external_company_id` rejected in both `record_payment_with_allocations` (`source = 'tally'`) and `sync_update_tally_receipt`, wrong-business `connection_id` rejected, conflicting/ambiguous `source_mappings` rejected explicitly, and legacy Tally payments without connection metadata (rejected when unmapped or mapped to another connection; permitted and safely backfilled solely from verified `v_mapping` when unambiguously mapped).

---

## 3. Tests NOT Executed & Runtime Limitations

| Category | Status | Details |
|---|---|---|
| Disposable PostgreSQL 17 migration execution (`000` -> `006`) + dirty-data prechecks (`1d`/`1e`/`1f`) + single-session RPC/trigger/RLS assertions | **EXECUTED & PASSED locally** | Executed in isolated, ephemeral `postgres:17` Docker containers (`PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit`) with Supabase-compatible roles (`anon`, `authenticated`, `service_role`), `extensions.pgcrypto`, and `auth.*` helpers. Dirty-data pre-checks cleanly aborted Migration `006`: `1d` null conn/comp whitespace dup (`conn=null comp=null norm_ext=VCH-100`, exit 3), `1d` non-null conn/comp whitespace dup (`conn=99999999-... comp=CompA norm_ext=VCH-TRIM-1`, exit 3), `1e` CSV whitespace dup (`source=csv norm_ext=IMP-200`, exit 3), `1f` ambiguous `source_mappings` (exit 3). Full clean `000`–`006` migration chain applied cleanly (`LIVE_EXIT=0`, `NOTICE: ALL_LIVE_PG17_BEHAVIORAL_TESTS_PASSED`). All disposable containers were removed afterward (`CONTAINERS_CLEANED_UP`). |
| Staging / Production remote database execution | **NOT EXECUTED** | Strictly prohibited during this task (`db push` / `migration repair` not run; Staging and Production untouched). |
| Multi-session PostgreSQL `FOR UPDATE` / `pg_advisory_xact_lock` concurrency race test | **NOT EXECUTED** | Node tests covered serialized async contention in-memory; multi-connection PostgreSQL lock contention remains unexecuted against live Postgres. |
| Live Deno Edge Function runtime (`tally-sync`, `tally-pair`) | **NOT EXECUTED** | `deno` CLI and Supabase Edge runtime are not installed locally. |
| Live TallyPrime XML Server end-to-end sync | **NOT EXECUTED** | Prohibited during this task and no TallyPrime instance connected. |

All Staging database verification steps must be executed against an isolated Staging PostgreSQL instance (starting from empty Staging) prior to Production promotion.
