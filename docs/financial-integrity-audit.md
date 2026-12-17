# RecoverFlow — Financial Integrity, Payment RPC & Database Security Audit

**Audit Date:** 2026-12-16
**Branch:** `recoverflow-security-fixes`
**Scope:** Static architecture, PostgreSQL schema/migration history (`000`–`006`), payment processing & allocation RPCs, RLS/trigger security, CSV/Excel/Tally-file import flows, TallyPrime sync Edge Function (`tally-sync`), and Python sync agent (`tally-sync-agent`).
**Execution Context:** Code-audit and forward-only remediation preparation. No SQL was executed against Staging or Production, no migrations were pushed/repaired, and no Edge Functions were deployed.

---

## 1. Confirmed Findings Summary

| ID | Severity | Area | Summary | Status |
|---|---|---|---|---|
| **F-01** | **Critical** | Source Trust (`record_payment_with_allocations`, `importer.ts`, entity triggers) | Authenticated callers could supply `p_source := 'tally'` directly via `record_payment_with_allocations`, and `importer.ts` mapped `tally_file` imports to `'tally'`. | **Fixed in 006 + `importer.ts`** |
| **F-02** | **High** | Tally Sync Ownership & Safety (`sync_update_tally_receipt`) | `sync_update_tally_receipt` verified `business_id` and `is_service_role_request()`, but did NOT verify `v_pay.source = 'tally'` or `connection_id` / `external_company_id` ownership at the database layer. | **Fixed in 006 + `tally-sync/index.ts`** |
| **F-03** | **High** | Legacy Payment Floor Invariant (`sync_update_tally_receipt`) | Legacy 1-to-1 branch (`v_pay.invoice_id IS NOT NULL` with no `payment_allocations`) checked `v_inv.paid_amount >= v_legacy_allocated`, but omitted the `v_remaining_active_allocs` floor check present in `reverse_payment_with_allocations`. | **Fixed in 006** |
| **F-04** | **High** | Import Batch Ownership (`payments.import_batch_id`, `invoices`, `customers`) | `import_batch_id` columns on `payments`, `invoices`, and `customers` had no FK to `import_batches(id)` and no trigger/RPC same-business validation; `record_invoice_payment` path in `importer.ts` dropped `import_batch_id` & `external_id`. | **Fixed in 006 + `importer.ts`** |
| **F-05** | **High** | Payment Idempotency & Scoped External Identity | `payments` lacked transactional DB uniqueness on external identity (`external_id`), `connection_id`, and `external_company_id`; concurrent duplicate sync/import submissions could race past pre-insert SELECTs. | **Fixed in 006 + `tally-sync/index.ts`** |
| **F-06** | **Medium** | Invoice Number Uniqueness Conflict | Baseline constraint `invoices_business_id_invoice_number_key` (`UNIQUE (business_id, invoice_number)`) conflicted with `idx_invoices_business_number_unique` (`UNIQUE (business_id, lower(invoice_number)) WHERE status <> 'cancelled'`), blocking reuse after cancellation while leaving case variants inconsistent. | **Fixed in 006** |
| **F-07** | **Medium** | Allocation & Customer Reassignment Invariants | `validate_payment_cross_business` did not check existing `payment_allocations` when `payments.customer_id` changed, and `validate_payment_allocation_cross_business` did not reject allocations against cancelled payments/invoices at trigger level; `sync_update_tally_receipt` cleared `is_cancelled` after allocation insertion when un-cancelling. | **Fixed in 006** |
| **F-08** | **Low** | `import_batches` Creator Attribution (`import_batches_insert` RLS) | `import_batches_insert` checked `user_can_write_business(business_id)` without ensuring `user_id IS NULL OR user_id = auth.uid()`. | **Fixed in 006** |

---

## 2. Detailed Payment Processing Flow & RPC Audit

### 2.1 Entry Points & Callers Inspected
- **Frontend manual & UI payments**: `src/pages/Payments.tsx`, `src/pages/Invoices.tsx` (`record_invoice_payment`, `allocate_existing_payment`, `reverse_payment_with_allocations` with fallback to `reverse_invoice_payment`).
- **Spreadsheet / Tally-file import**: `src/lib/spreadsheet/importer.ts`, `src/lib/spreadsheet/validator.ts`, `src/components/import/GuidedImportWizard.tsx`.
- **Server-side TallyPrime sync**: `supabase/functions/tally-sync/index.ts`, `supabase/functions/tally-sync/syncLogic.ts`, `supabase/functions/_shared/agentAuth.ts`.
- **Python local agent**: `tally-sync-agent/app/sync_engine.py`, `tally-sync-agent/app/data_transformer.py`, `tally-sync-agent/app/api_client.py`.

### 2.2 Per-RPC Security & Accounting Matrix

| Property | `record_invoice_payment` | `record_payment_with_allocations` | `allocate_existing_payment` | `reverse_payment_with_allocations` | `reverse_invoice_payment` | `sync_update_tally_receipt` |
|---|---|---|---|---|---|---|
| **Allowed Callers** | `authenticated`, `service_role` (PUBLIC/anon revoked) | `authenticated`, `service_role` (PUBLIC/anon revoked) | `authenticated`, `service_role` (PUBLIC/anon revoked) | `authenticated`, `service_role` (PUBLIC/anon revoked) | `authenticated`, `service_role` (PUBLIC/anon revoked) | `service_role` ONLY (PUBLIC/anon/authenticated revoked) |
| **Business Validation** | `is_service_role_request()` OR `auth.uid() IS NOT NULL AND user_can_write_business(v_business_id)` | Same + `import_batch_id` & `connection_id` same-business checks (`006`) | Same + cross-business/cross-customer check | Same | Delegates to `reverse_payment_with_allocations` after same write check | `is_service_role_request()` + `v_pay.business_id = p_business_id` + `connection_id`/`external_company_id` (`006`) |
| **Row Locking** | `invoices FOR UPDATE` | `pg_advisory_xact_lock` on external key (`006`) + `invoices FOR UPDATE` `ORDER BY invoice_id` | `payments FOR UPDATE` -> `invoices FOR UPDATE` | `payments FOR UPDATE` -> `payment_allocations FOR UPDATE ORDER BY invoice_id` -> `invoices FOR UPDATE` | Delegated to `reverse_payment_with_allocations` | `payments FOR UPDATE` -> `payment_allocations FOR UPDATE ORDER BY invoice_id` -> `invoices FOR UPDATE` |
| **Invoice `paid_amount`** | `ROUND(paid_amount + amt, 2)` checked `<= total_amount` | Iterative `ROUND(paid_amount + alloc_amt, 2)` under bypass | `ROUND(paid_amount + alloc_amt, 2)` under bypass | Iterative `ROUND(paid_amount - alloc_amt, 2)` validated `>= remaining_active_allocs` | Delegated | Prior reversal + new allocation updates validated `>= remaining_active_allocs` (now also on legacy 1-to-1 branch in `006`) |
| **Allocation Management** | Inserts 1 `payment_allocations` row (`source = 'manual'`) | Loops `p_allocations` sorted by `invoice_id`; inserts `payment_allocations` | Inserts 1 `payment_allocations` row (`source = 'manual'`) | Deletes allocations under bypass after reversing invoices | Delegated | Deletes old allocations under bypass; inserts new `'tally'` allocations |
| **`unallocated_amount`** | `0.00` (`CHECK (unallocated_amount >= 0 AND unallocated_amount <= amount)`) | `ROUND(v_pay_amount - v_total_allocated, 2)` | `ROUND(v_pay.unallocated_amount - v_alloc_amount, 2)` | Reset to `0.00` alongside `is_cancelled = true` | Delegated | Reset to `0.00` on cancel, or `ROUND(v_pay_amount - v_total_allocated, 2)` on update |
| **Retry Safety** | Manual UI payment (`external_id IS NULL`) | Transactional advisory lock + partial unique indexes (`006`) returns existing ID on identical retry; rejects `23505` on payload change | Validated against `unallocated_amount` & invoice balance under lock | Idempotent no-op when `v_pay.is_cancelled` | Idempotent via delegation | Idempotent when cancelled+cancelled; Edge function skips matching `source_hash` |
| **Manual Edit Protection** | `'manual'` source; `invoices` updated under scoped bypass | `'manual'|'excel'|'csv'|'tally_file'` for users; `'tally'` restricted to `service_role` (`006`) | Intentionally omits `payment_allocations` bypass so allocating a `'tally'` payment sets `manually_edited_after_sync = true` | Uses scoped `private` table bypass with `EXCEPTION` cleanup | Delegated | Aborts with `edited_conflict` if `manually_edited_after_sync` or any `payment_allocations.source = 'manual'` |
| **Cancelled Handling** | Rejects `v_invoice.status = 'cancelled'` | Rejects `v_inv.status = 'cancelled'` | Rejects `v_pay.is_cancelled` and `v_inv.status = 'cancelled'` | Idempotent if payment cancelled; raises explicit exception if reversing against cancelled invoice | Delegated | Reverses cleanly if cancelled in Tally; clears `is_cancelled = false` before re-inserting allocations if un-cancelled (`006`) |

---

## 3. Finding Root Causes & Fixes Applied

### 3.1 Payment Source Trust & Authorization (F-01)
- **Root Cause:**
  1. `record_payment_with_allocations` (`005` L357) wrote `COALESCE(NULLIF(TRIM(p_source), ''), 'manual')` directly without checking caller role. Any authenticated user with write access could invoke `record_payment_with_allocations(..., p_source := 'tally')`.
  2. `src/lib/spreadsheet/importer.ts` (`getSourceTag`, L37–39) translated `ImportSource = 'tally_file'` into `'tally'`, conflating manual Tally spreadsheet exports with live server-side TallyPrime agent sync records.
  3. Direct PostgREST `INSERT` / `UPDATE` on `customers`, `invoices`, and `customer_opening_balances` allowed authenticated users to pass `source = 'tally'`.
- **Fix:**
  - Migration `006` restricts `'tally'` / `'tally_agent'` in `record_payment_with_allocations` AND in entity `BEFORE INSERT OR UPDATE` triggers (`validate_customer_source_and_batch`, `validate_invoice_cross_business`, `validate_opening_balance_cross_business`, `validate_payment_cross_business`) exclusively to `public.is_service_role_request()`. Authenticated callers may only use `'manual'`, `'excel'`, `'csv'`, or `'tally_file'`.
  - Updated `src/lib/spreadsheet/importer.ts` so `getSourceTag('tally_file')` returns `'tally_file'`, and historical `source = 'tally'` records remain untouched.

### 3.2 Import Batch Ownership Validation (F-04)
- **Root Cause:** `payments.import_batch_id`, `invoices.import_batch_id`, and `customers.import_batch_id` lacked foreign keys to `public.import_batches(id)` and lacked same-business ownership checks (`customer_opening_balances.import_batch_id` already had `ON DELETE SET NULL`). Additionally, `importer.ts` L309–319 called `record_invoice_payment` for invoice-matched spreadsheet rows, losing `import_batch_id`, `source`, and `external_id`.
- **Fix:**
  - Migration `006` performs a fail-safe pre-check for any orphaned or cross-business `import_batch_id` references across `payments`, `invoices`, and `customers` (aborting with diagnostic IDs rather than silently altering financial rows).
  - Adds `FOREIGN KEY (import_batch_id) REFERENCES public.import_batches(id) ON DELETE SET NULL` to `payments`, `invoices`, and `customers` to preserve financial audit records if batch metadata is pruned.
  - Validates same-business `import_batch_id` ownership in triggers (`validate_payment_cross_business`, `validate_invoice_cross_business`, `validate_customer_source_and_batch`, `validate_opening_balance_cross_business`) AND in `record_payment_with_allocations`.
  - Tightens `import_batches_insert` RLS so authenticated users must satisfy `(user_id IS NULL OR user_id = auth.uid())`.
  - Updated `src/lib/spreadsheet/importer.ts` so invoice-matched payment imports use `record_payment_with_allocations` with `p_import_batch_id`, `p_external_id`, and `p_source`.

### 3.3 Payment Idempotency & Scoped External Identity (F-05)
- **Root Cause:** `public.payments` had no database-level unique index on external identity and lacked `connection_id` / `external_company_id` columns for multi-company Tally disambiguation. Deduplication relied solely on client-side `validator.ts` filtering or Edge Function pre-insert `SELECT` on `source_mappings`, creating a race window on concurrent submissions or post-timeout retries.
- **Fix:**
  - Added nullable `connection_id` (`REFERENCES public.integration_connections(id) ON DELETE SET NULL`) and `external_company_id TEXT` to `public.payments` (`006` + `src/types/database.ts`).
  - Added pre-constraint normalized duplicate audits (`NULLIF(TRIM(external_id), '')`) and an ambiguous `source_mappings` conflict audit (`entity_type = 'payment'`), failing safely with diagnostic IDs/counts without mutating financial rows.
  - Added three partial/scoped unique indexes:
    1. `idx_payments_tally_external_identity`: unique on `(business_id, COALESCE(connection_id, zero-uuid), COALESCE(NULLIF(TRIM(external_company_id), ''), ''), NULLIF(TRIM(external_id), '')) WHERE source = 'tally' AND NULLIF(TRIM(external_id), '') IS NOT NULL` (scopes Tally receipts to business + connection + company and prevents whitespace-padded duplicates).
    2. `idx_payments_import_external_identity`: unique on `(business_id, source, NULLIF(TRIM(external_id), '')) WHERE source IN ('excel', 'csv', 'tally_file') AND NULLIF(TRIM(external_id), '') IS NOT NULL`.
    3. `idx_source_mappings_payment_internal_unique`: unique on `(internal_record_id) WHERE entity_type = 'payment'`, plus `validate_source_mapping_ownership()` trigger preventing conflicting connections/companies on one payment.
  - Historical manual payments (`external_id IS NULL` or whitespace-only) remain completely unrestricted.
  - `record_payment_with_allocations` requires valid non-null `p_connection_id` and non-empty `p_external_company_id` when `source = 'tally'`, normalizes `external_id` on insert/trigger, uses `pg_advisory_xact_lock` + `FOR UPDATE` normalized lookup (`NULLIF(TRIM(p.external_id), '')`), returns existing `payment_id` on exact payload/allocation/hash retries, and raises `23505` on payload collisions.
  - `tally-sync/index.ts` now passes `p_connection_id` and `p_external_company_id` and uses idempotent `source_mappings.upsert(..., { onConflict: 'business_id,connection_id,external_company_id,entity_type,external_id' })`.

### 3.4 Invoice Number Uniqueness Conflict (F-06)
- **Root Cause:** Baseline `000` created `invoices_business_id_invoice_number_key UNIQUE (business_id, invoice_number)`, while `001` L91 created `idx_invoices_business_number_unique` on `(business_id, lower(invoice_number)) WHERE status <> 'cancelled'`. Both `validator.ts` L294–296 and `tally-sync/index.ts` L1290 filter `.neq('status', 'cancelled')`, confirming that cancelled invoices are not intended to block invoice number reuse, whereas active statuses (`draft`, `unpaid`, `partially_paid`, `paid`, `overdue`) must remain case-insensitively unique.
- **Fix:**
  - Migration `006` verifies no foreign keys reference `invoices_business_id_invoice_number_key` and no duplicate active case-insensitive numbers exist, then drops `invoices_business_id_invoice_number_key` while preserving `idx_invoices_business_number_unique`.

### 3.5 Allocation Integrity & Tally Receipt Sync Safety (F-02, F-03, F-07)
- **Why multiple `(payment_id, invoice_id)` allocation rows are valid:** Operators can stage multiple partial allocations over time from one unallocated receipt (`allocate_existing_payment`), and `reverse_payment_with_allocations` / `syncLogic.ts` aggregate via `SUM(allocated_amount)`. No single-pair `(payment_id, invoice_id)` unique constraint was added.
- **Why `protect_tally_payment_allocation_edits` is an AFTER trigger:** As an `AFTER INSERT OR UPDATE OR DELETE` trigger (`002` L470, `005` L1940), it only flags `payments.manually_edited_after_sync = true` after the allocation row has cleared `BEFORE` cross-business/status triggers, `CHECK` constraints, and FK checks, avoiding premature side effects on failed mutations. Direct execution of the trigger function by `PUBLIC`, `anon`, and `authenticated` remains revoked.
- **Fixes in `006`:**
  - `sync_update_tally_receipt` now requires non-null `p_connection_id` (matching `p_business_id`) and non-empty `p_external_company_id`, verifies `v_pay.source = 'tally'`, rejects ambiguous/missing/conflicting `source_mappings` rows (`COUNT(*) <> 1`), verifies strict connection & company ownership on scoped payments, and restricts legacy `connection_id IS NULL` Tally payments strictly to cases with a single unambiguous matching `source_mappings` row (backfilling solely from verified `v_mapping` instead of guessing an arbitrary connection).
  - Added the missing `v_remaining_active_allocs` invariant check to `sync_update_tally_receipt`'s legacy 1-to-1 branch (`ELSIF v_pay.invoice_id IS NOT NULL`), plus prior unallocated invariant verification.
  - Cleared `payments.is_cancelled = false` prior to inserting new allocations when un-cancelling a Tally receipt so `validate_payment_allocation_cross_business` can strictly enforce `NOT v_pay.is_cancelled` and `v_inv.status <> 'cancelled'` on every `INSERT`/`UPDATE` of `payment_allocations`.
  - Added guard in `validate_payment_cross_business` rejecting `payments.customer_id` updates if existing `payment_allocations` point to another customer's invoices.

---

## 4. Database Security Verification (Migrations `000`–`006`)
- `PUBLIC` and `anon` execute privileges are revoked on all financial RPCs, `is_service_role_request()`, `is_business_member()`, access helpers, onboarding/sync RPCs, and all trigger functions.
- `sync_update_tally_receipt` (updated 13-arg signature) is granted exclusively to `service_role`.
- `private.internal_trigger_bypass` and `private.*_manual_edit_bypass` functions remain completely inaccessible (`REVOKE ALL ... FROM PUBLIC, anon, authenticated`), with `enter`/`exit` balanced across normal and `EXCEPTION` paths.
- Legacy overload cleanup: `006` explicitly `DROP FUNCTION IF EXISTS` the 12-arg `record_payment_with_allocations` and 11-arg `sync_update_tally_receipt` before recreating them with two optional `DEFAULT NULL` parameters so PostgREST named-argument calls never encounter overload ambiguity.

---

## 5. Unresolved Assumptions Requiring Live PostgreSQL / Staging Validation
1. **PostgreSQL Runtime Execution:** Local environment lacks `psql`, `supabase` CLI, and `deno`; live PL/pgSQL execution, `FOR UPDATE` multi-session lock contention, `pg_advisory_xact_lock`, RLS policy evaluation, and `UNIQUE` partial index enforcement remain **NOT RUN** against PostgreSQL.
2. **Existing Staging/Production Data Pre-Checks:** Migration `006` intentionally aborts if pre-existing `payments`/`invoices`/`customers` rows contain orphaned/cross-business `import_batch_id`, duplicate normalized `NULLIF(TRIM(external_id), '')` groups, duplicate active case-insensitive `invoice_number` pairs, or ambiguous/cross-business `source_mappings` for payments. Note also that historical `source_mappings` compatibility assumes legacy Tally-synced payments already carry a unique `source_mappings` row; any orphaned `source = 'tally'` record without a mapping (e.g., pre-fix `tally_file` imports) will intentionally fail `sync_update_tally_receipt` until reconciled manually.
3. **UI Legacy Payment History Note:** Old spreadsheet imports performed prior to this update stored invoice-matched payments via `record_invoice_payment` with `source = 'manual'` and `import_batch_id = NULL`; in accordance with audit rules, historical records were not altered retroactively.
