-- ============================================================================
-- Migration 006: Financial Integrity, Payment RPC, Idempotency & Security Audit Fixes
-- Date: 2026-12-16
-- ============================================================================
--
-- Forward-only migration building on 000-005 without rewriting deployed history.
-- Addresses confirmed audit findings:
--   1. Payment & entity source trust enforcement (blocks authenticated 'tally' spoofing)
--   2. Import batch ownership FK & same-business validation (payments, invoices, customers)
--   3. Normalized source-aware payment external identity & transactional idempotency
--   4. Invoice number uniqueness conflict resolution (active-only case-insensitive)
--   5. Payment allocation, customer reassignment & source_mappings ambiguity hardening
--   6. Tally receipt sync ownership, source verification & legacy balance floor fix
--   7. Strict GRANT / REVOKE matrix on updated and new functions
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Payment Scoped External Identity Columns & Pre-Constraint Data Audits
-- ----------------------------------------------------------------------------

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS connection_id UUID REFERENCES public.integration_connections(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_company_id TEXT;

CREATE INDEX IF NOT EXISTS idx_payments_connection_id
  ON public.payments (connection_id)
  WHERE connection_id IS NOT NULL;

-- Fail safely (without deleting or mutating financial records) if existing data
-- has orphaned or cross-business import_batch_id references, duplicate normalized
-- external IDs, or ambiguous payment source_mappings.
DO $$
DECLARE
  v_orphan_pay_batches INTEGER := 0;
  v_cross_pay_batches INTEGER := 0;
  v_orphan_inv_batches INTEGER := 0;
  v_cross_inv_batches INTEGER := 0;
  v_orphan_cust_batches INTEGER := 0;
  v_cross_cust_batches INTEGER := 0;
  v_dup_tally_ext INTEGER := 0;
  v_dup_import_ext INTEGER := 0;
  v_ambig_pay_mappings INTEGER := 0;
  v_cross_biz_mappings INTEGER := 0;
  v_sample TEXT := '';
BEGIN
  -- 1a. Payments -> import_batches audit
  SELECT COUNT(*) INTO v_orphan_pay_batches
  FROM public.payments p
  LEFT JOIN public.import_batches b ON b.id = p.import_batch_id
  WHERE p.import_batch_id IS NOT NULL
    AND b.id IS NULL;

  IF v_orphan_pay_batches > 0 THEN
    SELECT COALESCE(string_agg(id::text, ', '), '') INTO v_sample
    FROM (
      SELECT p.id
      FROM public.payments p
      LEFT JOIN public.import_batches b ON b.id = p.import_batch_id
      WHERE p.import_batch_id IS NOT NULL AND b.id IS NULL
      LIMIT 5
    ) s;
    RAISE EXCEPTION 'Migration 006 aborted: % payment row(s) reference missing import_batch_id (sample payment IDs: %). Resolve before applying FK.',
      v_orphan_pay_batches, v_sample;
  END IF;

  SELECT COUNT(*) INTO v_cross_pay_batches
  FROM public.payments p
  JOIN public.import_batches b ON b.id = p.import_batch_id
  WHERE p.business_id <> b.business_id;

  IF v_cross_pay_batches > 0 THEN
    SELECT COALESCE(string_agg(id::text, ', '), '') INTO v_sample
    FROM (
      SELECT p.id
      FROM public.payments p
      JOIN public.import_batches b ON b.id = p.import_batch_id
      WHERE p.business_id <> b.business_id
      LIMIT 5
    ) s;
    RAISE EXCEPTION 'Migration 006 aborted: % payment row(s) reference an import_batch_id from a different business (sample payment IDs: %).',
      v_cross_pay_batches, v_sample;
  END IF;

  -- 1b. Invoices -> import_batches audit
  SELECT COUNT(*) INTO v_orphan_inv_batches
  FROM public.invoices i
  LEFT JOIN public.import_batches b ON b.id = i.import_batch_id
  WHERE i.import_batch_id IS NOT NULL
    AND b.id IS NULL;

  IF v_orphan_inv_batches > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % invoice row(s) reference missing import_batch_id.',
      v_orphan_inv_batches;
  END IF;

  SELECT COUNT(*) INTO v_cross_inv_batches
  FROM public.invoices i
  JOIN public.import_batches b ON b.id = i.import_batch_id
  WHERE i.business_id <> b.business_id;

  IF v_cross_inv_batches > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % invoice row(s) reference an import_batch_id from a different business.',
      v_cross_inv_batches;
  END IF;

  -- 1c. Customers -> import_batches audit
  SELECT COUNT(*) INTO v_orphan_cust_batches
  FROM public.customers c
  LEFT JOIN public.import_batches b ON b.id = c.import_batch_id
  WHERE c.import_batch_id IS NOT NULL
    AND b.id IS NULL;

  IF v_orphan_cust_batches > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % customer row(s) reference missing import_batch_id.',
      v_orphan_cust_batches;
  END IF;

  SELECT COUNT(*) INTO v_cross_cust_batches
  FROM public.customers c
  JOIN public.import_batches b ON b.id = c.import_batch_id
  WHERE c.business_id <> b.business_id;

  IF v_cross_cust_batches > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % customer row(s) reference an import_batch_id from a different business.',
      v_cross_cust_batches;
  END IF;

  -- 1d. Duplicate Tally payment external identity audit (normalized external_id)
  SELECT COUNT(*) INTO v_dup_tally_ext
  FROM (
    SELECT
      business_id,
      COALESCE(connection_id, '00000000-0000-0000-0000-000000000000'::uuid) AS conn_key,
      COALESCE(NULLIF(TRIM(external_company_id), ''), '') AS comp_key,
      NULLIF(TRIM(external_id), '') AS norm_ext_id
    FROM public.payments
    WHERE source = 'tally'
      AND NULLIF(TRIM(external_id), '') IS NOT NULL
    GROUP BY 1, 2, 3, 4
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_tally_ext > 0 THEN
    SELECT COALESCE(string_agg(detail, '; '), '') INTO v_sample
    FROM (
      SELECT format(
               'business=%s conn=%s comp=%s norm_ext=%s ids=[%s] (count=%s)',
               grouped.business_id,
               grouped.conn_label,
               grouped.comp_label,
               grouped.norm_ext_id,
               grouped.id_list,
               grouped.dup_count
             ) AS detail
      FROM (
        SELECT
          sub.business_id,
          COALESCE(sub.conn_key::text, 'null') AS conn_label,
          COALESCE(NULLIF(sub.comp_key, ''), 'null') AS comp_label,
          sub.norm_ext_id,
          string_agg(sub.id::text, ',' ORDER BY sub.created_at, sub.id) AS id_list,
          COUNT(*) AS dup_count
        FROM (
          SELECT
            id,
            created_at,
            business_id,
            connection_id AS conn_key,
            COALESCE(NULLIF(TRIM(external_company_id), ''), '') AS comp_key,
            NULLIF(TRIM(external_id), '') AS norm_ext_id
          FROM public.payments
          WHERE source = 'tally'
            AND NULLIF(TRIM(external_id), '') IS NOT NULL
        ) sub
        GROUP BY sub.business_id, sub.conn_key, sub.comp_key, sub.norm_ext_id
        HAVING COUNT(*) > 1
        LIMIT 5
      ) grouped
    ) s;
    RAISE EXCEPTION 'Migration 006 aborted: % duplicate Tally normalized external_id payment group(s) found (%). Reconcile manually before adding unique index.',
      v_dup_tally_ext, v_sample;
  END IF;

  -- 1e. Duplicate CSV/Excel/Tally-file payment external identity audit (normalized external_id)
  SELECT COUNT(*) INTO v_dup_import_ext
  FROM (
    SELECT
      business_id,
      source,
      NULLIF(TRIM(external_id), '') AS norm_ext_id
    FROM public.payments
    WHERE source IN ('excel', 'csv', 'tally_file')
      AND NULLIF(TRIM(external_id), '') IS NOT NULL
    GROUP BY 1, 2, 3
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_import_ext > 0 THEN
    SELECT COALESCE(string_agg(detail, '; '), '') INTO v_sample
    FROM (
      SELECT format(
               'business=%s source=%s norm_ext=%s ids=[%s] (count=%s)',
               business_id,
               source,
               NULLIF(TRIM(external_id), ''),
               string_agg(id::text, ',' ORDER BY created_at, id),
               COUNT(*)
             ) AS detail
      FROM public.payments
      WHERE source IN ('excel', 'csv', 'tally_file')
        AND NULLIF(TRIM(external_id), '') IS NOT NULL
      GROUP BY
        business_id,
        source,
        NULLIF(TRIM(external_id), '')
      HAVING COUNT(*) > 1
      LIMIT 5
    ) s;
    RAISE EXCEPTION 'Migration 006 aborted: % duplicate file-import normalized external_id payment group(s) found (%). Reconcile manually before adding unique index.',
      v_dup_import_ext, v_sample;
  END IF;

  -- 1f. Ambiguous or cross-business source_mappings audit for payments
  SELECT COUNT(*) INTO v_ambig_pay_mappings
  FROM (
    SELECT internal_record_id
    FROM public.source_mappings
    WHERE entity_type = 'payment'
    GROUP BY internal_record_id
    HAVING COUNT(*) > 1
       OR COUNT(DISTINCT (business_id::text || '|' || connection_id::text || '|' || COALESCE(NULLIF(TRIM(external_company_id), ''), ''))) > 1
  ) m;

  IF v_ambig_pay_mappings > 0 THEN
    SELECT COALESCE(string_agg(detail, '; '), '') INTO v_sample
    FROM (
      SELECT format(
               'payment=%s connections=[%s] companies=[%s] (count=%s)',
               internal_record_id,
               string_agg(DISTINCT connection_id::text, ',' ORDER BY connection_id::text),
               string_agg(DISTINCT COALESCE(NULLIF(TRIM(external_company_id), ''), 'null'), ','),
               COUNT(*)
             ) AS detail
      FROM public.source_mappings
      WHERE entity_type = 'payment'
      GROUP BY internal_record_id
      HAVING COUNT(*) > 1
         OR COUNT(DISTINCT (business_id::text || '|' || connection_id::text || '|' || COALESCE(NULLIF(TRIM(external_company_id), ''), ''))) > 1
      LIMIT 5
    ) s;
    RAISE EXCEPTION 'Migration 006 aborted: % payment record(s) have ambiguous/conflicting source_mappings (%). Resolve manually before deploying.',
      v_ambig_pay_mappings, v_sample;
  END IF;

  SELECT COUNT(*) INTO v_cross_biz_mappings
  FROM public.source_mappings sm
  LEFT JOIN public.payments p ON p.id = sm.internal_record_id
  LEFT JOIN public.integration_connections ic ON ic.id = sm.connection_id
  WHERE sm.entity_type = 'payment'
    AND (
      p.id IS NULL
      OR p.business_id <> sm.business_id
      OR ic.id IS NULL
      OR ic.business_id <> sm.business_id
    );

  IF v_cross_biz_mappings > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % payment source_mappings row(s) have missing targets or cross-business payment/connection mismatches.',
      v_cross_biz_mappings;
  END IF;
END $$;

-- Add audit-safe foreign keys (ON DELETE SET NULL preserves financial records if an import batch log is pruned)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_import_batch_id_fkey') THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_import_batch_id_fkey
      FOREIGN KEY (import_batch_id)
      REFERENCES public.import_batches(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_import_batch_id_fkey') THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT invoices_import_batch_id_fkey
      FOREIGN KEY (import_batch_id)
      REFERENCES public.import_batches(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_import_batch_id_fkey') THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_import_batch_id_fkey
      FOREIGN KEY (import_batch_id)
      REFERENCES public.import_batches(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payments_import_batch_id
  ON public.payments (import_batch_id)
  WHERE import_batch_id IS NOT NULL;

-- Partial unique indexes for normalized payment external identity:
-- - Allows manual payments without external_id (and treats whitespace-only external_id as NULL)
-- - Scopes Tally receipts by (business_id, normalized connection_id, normalized external_company_id, NULLIF(TRIM(external_id), ''))
--   so multiple businesses and multiple Tally companies can share voucher identifiers safely
-- - Scopes spreadsheet imports by (business_id, source, NULLIF(TRIM(external_id), ''))
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tally_external_identity
  ON public.payments (
    business_id,
    COALESCE(connection_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(NULLIF(TRIM(external_company_id), ''), ''),
    NULLIF(TRIM(external_id), '')
  )
  WHERE source = 'tally'
    AND NULLIF(TRIM(external_id), '') IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_import_external_identity
  ON public.payments (
    business_id,
    source,
    NULLIF(TRIM(external_id), '')
  )
  WHERE source IN ('excel', 'csv', 'tally_file')
    AND NULLIF(TRIM(external_id), '') IS NOT NULL;

-- Ensure one RecoverFlow payment can never be associated with multiple conflicting Tally mappings
CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_payment_internal_unique
  ON public.source_mappings (internal_record_id)
  WHERE entity_type = 'payment';

-- ----------------------------------------------------------------------------
-- 2. Resolve Invoice Number Uniqueness Conflict
-- ----------------------------------------------------------------------------
-- Baseline 000 defined `invoices_business_id_invoice_number_key` UNIQUE (business_id, invoice_number).
-- Migration 001 introduced `idx_invoices_business_number_unique` on (business_id, lower(invoice_number))
-- WHERE status <> 'cancelled', matching validator.ts and tally-sync (cancelled invoices do not block reuse,
-- while all active statuses: draft, unpaid, partially_paid, paid, overdue remain case-insensitively unique).

DO $$
DECLARE
  v_dep_fk_count INTEGER := 0;
  v_dup_active_invs INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_dep_fk_count
  FROM pg_constraint fk
  JOIN pg_constraint uq
    ON fk.confrelid = uq.conrelid
   AND fk.confkey = uq.conkey
  WHERE uq.conname = 'invoices_business_id_invoice_number_key'
    AND uq.contype = 'u'
    AND fk.contype = 'f';

  IF v_dep_fk_count > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % foreign key constraint(s) unexpectedly depend on invoices_business_id_invoice_number_key.',
      v_dep_fk_count;
  END IF;

  SELECT COUNT(*) INTO v_dup_active_invs
  FROM (
    SELECT business_id, lower(invoice_number)
    FROM public.invoices
    WHERE status <> 'cancelled'
    GROUP BY 1, 2
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_active_invs > 0 THEN
    RAISE EXCEPTION 'Migration 006 aborted: % duplicate active case-insensitive invoice_number pair(s) exist.',
      v_dup_active_invs;
  END IF;
END $$;

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_business_id_invoice_number_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_business_number_unique
  ON public.invoices (business_id, lower(invoice_number))
  WHERE status <> 'cancelled';

-- ----------------------------------------------------------------------------
-- 3. Source Trust, Import Batch Ownership & Allocation Triggers + RLS Hardening
-- ----------------------------------------------------------------------------

-- Prevent authenticated callers from impersonating another creator user_id in import_batches
DROP POLICY IF EXISTS "import_batches_insert" ON public.import_batches;
CREATE POLICY "import_batches_insert" ON public.import_batches
  FOR INSERT TO authenticated
  WITH CHECK (
    public.user_can_write_business(business_id)
    AND (user_id IS NULL OR user_id = auth.uid())
  );

-- Guard customers against authenticated source spoofing ('tally'/'tally_agent')
-- and cross-business import_batch_id references.
CREATE OR REPLACE FUNCTION public.validate_customer_source_and_batch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_batch_business_id UUID;
BEGIN
  IF (TG_OP = 'INSERT' OR NEW.external_id IS DISTINCT FROM OLD.external_id) THEN
    NEW.external_id := NULLIF(TRIM(NEW.external_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.source IS DISTINCT FROM OLD.source) THEN
    IF NOT public.is_service_role_request()
       AND lower(COALESCE(NULLIF(TRIM(NEW.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally source requires server-side integration context';
    END IF;
  END IF;

  IF NEW.import_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = NEW.import_batch_id;

    IF NOT FOUND OR v_batch_business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent import_batch_id % rejected for business %',
        NEW.import_batch_id, NEW.business_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_customer_source_and_batch ON public.customers;
CREATE TRIGGER trg_validate_customer_source_and_batch
  BEFORE INSERT OR UPDATE OF business_id, source, import_batch_id, external_id ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_customer_source_and_batch();

-- Guard customer_opening_balances against business reassignment, source spoofing,
-- cross-business customers, and cross-business import_batch_id references.
CREATE OR REPLACE FUNCTION public.validate_opening_balance_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
  v_batch_business_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of opening balance % is not allowed', OLD.id;
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.external_id IS DISTINCT FROM OLD.external_id) THEN
    NEW.external_id := NULLIF(TRIM(NEW.external_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.external_company_id IS DISTINCT FROM OLD.external_company_id) THEN
    NEW.external_company_id := NULLIF(TRIM(NEW.external_company_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.source IS DISTINCT FROM OLD.source) THEN
    IF NOT public.is_service_role_request()
       AND lower(COALESCE(NULLIF(TRIM(NEW.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally source requires server-side integration context';
    END IF;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL OR v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected for customer_opening_balances';
  END IF;

  IF NEW.import_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = NEW.import_batch_id;

    IF NOT FOUND OR v_batch_business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent import_batch_id % rejected for business %',
        NEW.import_batch_id, NEW.business_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_opening_balance_cross_business ON public.customer_opening_balances;
CREATE TRIGGER trg_validate_opening_balance_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id, source, import_batch_id, external_id, external_company_id ON public.customer_opening_balances
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_opening_balance_cross_business();

-- Guard invoices against business reassignment, source spoofing, customer dependency splits,
-- cross-business customers, and cross-business import_batch_id references.
CREATE OR REPLACE FUNCTION public.validate_invoice_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
  v_batch_business_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of invoice % is not allowed', OLD.id;
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.external_id IS DISTINCT FROM OLD.external_id) THEN
    NEW.external_id := NULLIF(TRIM(NEW.external_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.source IS DISTINCT FROM OLD.source) THEN
    IF NOT public.is_service_role_request()
       AND lower(COALESCE(NULLIF(TRIM(NEW.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally source requires server-side integration context';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    IF EXISTS (SELECT 1 FROM public.payments p WHERE p.invoice_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.invoice_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.follow_ups f WHERE f.invoice_id = OLD.id AND f.customer_id <> NEW.customer_id) THEN
      RAISE EXCEPTION 'Cannot reassign customer on invoice % while payments, allocations, or follow-ups depend on it', OLD.id;
    END IF;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL THEN
    RAISE EXCEPTION 'Referenced customer % does not exist', NEW.customer_id;
  END IF;

  IF v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: customer % does not belong to business %',
      NEW.customer_id, NEW.business_id;
  END IF;

  IF NEW.import_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = NEW.import_batch_id;

    IF NOT FOUND OR v_batch_business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent import_batch_id % rejected for business %',
        NEW.import_batch_id, NEW.business_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_invoice_cross_business ON public.invoices;
CREATE TRIGGER trg_validate_invoice_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id, source, import_batch_id, external_id ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_invoice_cross_business();

-- Strengthen payment validation trigger:
--   - Immutable business_id
--   - Normalized external_id and external_company_id
--   - Non-service callers cannot set source = 'tally' / 'tally_agent'
--   - Same-business customer, invoice (plus same customer), import_batch_id, and connection_id
--   - Blocks changing payment customer_id if payment_allocations point to another customer's invoices
CREATE OR REPLACE FUNCTION public.validate_payment_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
  v_batch_business_id UUID;
  v_conn_business_id UUID;
  v_inv RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of payment % is not allowed', OLD.id;
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.external_id IS DISTINCT FROM OLD.external_id) THEN
    NEW.external_id := NULLIF(TRIM(NEW.external_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.external_company_id IS DISTINCT FROM OLD.external_company_id) THEN
    NEW.external_company_id := NULLIF(TRIM(NEW.external_company_id), '');
  END IF;

  IF (TG_OP = 'INSERT' OR NEW.source IS DISTINCT FROM OLD.source) THEN
    IF NOT public.is_service_role_request()
       AND lower(COALESCE(NULLIF(TRIM(NEW.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally payment source requires server-side integration context';
    END IF;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL THEN
    RAISE EXCEPTION 'Referenced customer % does not exist', NEW.customer_id;
  END IF;

  IF v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: customer % does not belong to business %',
      NEW.customer_id, NEW.business_id;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    IF EXISTS (
      SELECT 1
      FROM public.payment_allocations pa
      JOIN public.invoices i ON i.id = pa.invoice_id
      WHERE pa.payment_id = OLD.id
        AND i.customer_id <> NEW.customer_id
    ) THEN
      RAISE EXCEPTION 'Cannot reassign customer on payment % while allocations reference another customer invoice', OLD.id;
    END IF;
  END IF;

  IF NEW.invoice_id IS NOT NULL THEN
    SELECT business_id, customer_id INTO v_inv
    FROM public.invoices
    WHERE id = NEW.invoice_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced invoice % does not exist', NEW.invoice_id;
    END IF;

    IF v_inv.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business reference rejected: invoice % does not belong to business %',
        NEW.invoice_id, NEW.business_id;
    END IF;

    IF v_inv.customer_id <> NEW.customer_id THEN
      RAISE EXCEPTION 'Cross-customer reference rejected: invoice % does not belong to customer %',
        NEW.invoice_id, NEW.customer_id;
    END IF;
  END IF;

  IF NEW.import_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = NEW.import_batch_id;

    IF NOT FOUND OR v_batch_business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent import_batch_id % rejected for business %',
        NEW.import_batch_id, NEW.business_id;
    END IF;
  END IF;

  IF NEW.connection_id IS NOT NULL THEN
    SELECT business_id INTO v_conn_business_id
    FROM public.integration_connections
    WHERE id = NEW.connection_id;

    IF NOT FOUND OR v_conn_business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected for business %',
        NEW.connection_id, NEW.business_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_cross_business ON public.payments;
CREATE TRIGGER trg_validate_payment_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id, invoice_id, import_batch_id, connection_id, external_company_id, external_id, source ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_payment_cross_business();

-- Ensure payment source_mappings always match target payment & connection business/identity
CREATE OR REPLACE FUNCTION public.validate_source_mapping_ownership()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conn_business_id UUID;
  v_pay RECORD;
BEGIN
  NEW.external_company_id := COALESCE(NULLIF(TRIM(NEW.external_company_id), ''), '');
  NEW.external_id := COALESCE(NULLIF(TRIM(NEW.external_id), ''), '');

  SELECT business_id INTO v_conn_business_id
  FROM public.integration_connections
  WHERE id = NEW.connection_id;

  IF NOT FOUND OR v_conn_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % in source_mappings', NEW.connection_id;
  END IF;

  IF NEW.entity_type = 'payment' THEN
    SELECT id, business_id, source, connection_id, external_company_id, external_id INTO v_pay
    FROM public.payments
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_pay.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing payment % in source_mappings', NEW.internal_record_id;
    END IF;

    IF v_pay.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally payment % cannot be bound to Tally source_mappings', NEW.internal_record_id;
    END IF;

    IF v_pay.connection_id IS NOT NULL AND v_pay.connection_id <> NEW.connection_id THEN
      RAISE EXCEPTION 'Conflicting connection_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;

    IF NULLIF(TRIM(v_pay.external_company_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_pay.external_company_id), '') <> NEW.external_company_id THEN
      RAISE EXCEPTION 'Conflicting external_company_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;

    IF NULLIF(TRIM(v_pay.external_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_pay.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_source_mapping_ownership ON public.source_mappings;
CREATE TRIGGER trg_validate_source_mapping_ownership
  BEFORE INSERT OR UPDATE OF business_id, connection_id, entity_type, external_company_id, external_id, internal_record_id ON public.source_mappings
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_source_mapping_ownership();

-- Strengthen payment allocation validation trigger:
--   - Same business & same customer between payment and invoice
--   - Cancelled payments and cancelled invoices cannot receive allocations
CREATE OR REPLACE FUNCTION public.validate_payment_allocation_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay RECORD;
  v_inv RECORD;
BEGIN
  SELECT business_id, customer_id, is_cancelled INTO v_pay
  FROM public.payments
  WHERE id = NEW.payment_id;

  IF NOT FOUND OR v_pay.business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: payment % does not belong to business %',
      NEW.payment_id, NEW.business_id;
  END IF;

  IF v_pay.is_cancelled THEN
    RAISE EXCEPTION 'Cannot allocate a cancelled payment (%)', NEW.payment_id;
  END IF;

  SELECT business_id, customer_id, status INTO v_inv
  FROM public.invoices
  WHERE id = NEW.invoice_id;

  IF NOT FOUND OR v_inv.business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: invoice % does not belong to business %',
      NEW.invoice_id, NEW.business_id;
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate payment to cancelled invoice %', NEW.invoice_id;
  END IF;

  IF v_pay.customer_id <> v_inv.customer_id THEN
    RAISE EXCEPTION 'Cross-customer allocation rejected between payment % and invoice %',
      NEW.payment_id, NEW.invoice_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_allocation_cross_business ON public.payment_allocations;
CREATE TRIGGER trg_validate_payment_allocation_cross_business
  BEFORE INSERT OR UPDATE OF business_id, payment_id, invoice_id ON public.payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_payment_allocation_cross_business();

-- ----------------------------------------------------------------------------
-- 4. Hardened Financial & Tally Sync RPCs
-- ----------------------------------------------------------------------------

-- Ensure record_invoice_payment explicitly rejects null payment_date as well.
CREATE OR REPLACE FUNCTION public.record_invoice_payment(
  p_invoice_id uuid,
  p_amount numeric,
  p_payment_date date,
  p_payment_method text,
  p_transaction_reference text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_id uuid;
  v_invoice public.invoices%ROWTYPE;
  v_amt numeric(14,2);
  v_new_paid numeric(14,2);
  v_new_status text;
  v_payment_id uuid;
BEGIN
  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;

  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  v_amt := ROUND(p_amount, 2);
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.invoices
  WHERE id = p_invoice_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Invoice not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment against a cancelled invoice';
  END IF;

  IF ROUND(v_invoice.paid_amount + v_amt, 2) > v_invoice.total_amount THEN
    RAISE EXCEPTION 'Payment of ₹% exceeds remaining balance of ₹%',
      v_amt, ROUND(v_invoice.total_amount - v_invoice.paid_amount, 2);
  END IF;

  v_new_paid := ROUND(v_invoice.paid_amount + v_amt, 2);
  IF v_new_paid >= v_invoice.total_amount THEN
    v_new_status := 'paid';
  ELSIF v_invoice.due_date IS NOT NULL
    AND v_invoice.due_date_status NOT IN ('missing', 'unknown')
    AND v_invoice.due_date < CURRENT_DATE THEN
    v_new_status := 'overdue';
  ELSE
    v_new_status := 'partially_paid';
  END IF;

  INSERT INTO public.payments (
    business_id,
    customer_id,
    invoice_id,
    amount,
    unallocated_amount,
    payment_date,
    payment_method,
    transaction_reference,
    notes,
    source
  ) VALUES (
    v_invoice.business_id,
    v_invoice.customer_id,
    v_invoice.id,
    v_amt,
    0,
    p_payment_date,
    COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
    NULLIF(TRIM(p_transaction_reference), ''),
    NULLIF(TRIM(p_notes), ''),
    'manual'
  ) RETURNING id INTO v_payment_id;

  PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
  BEGIN
    INSERT INTO public.payment_allocations (
      business_id,
      payment_id,
      invoice_id,
      allocated_amount,
      source
    ) VALUES (
      v_invoice.business_id,
      v_payment_id,
      v_invoice.id,
      v_amt,
      'manual'
    );
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

  PERFORM private.enter_manual_edit_bypass('invoices', v_invoice.id);
  BEGIN
    UPDATE public.invoices
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = NOW()
    WHERE id = v_invoice.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('invoices', v_invoice.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('invoices', v_invoice.id);

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

-- Replace record_payment_with_allocations cleanly (DROP old 12-arg signature first
-- so PostgREST named-arg resolution never hits an ambiguous overload).
DROP FUNCTION IF EXISTS public.record_payment_with_allocations(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb
);

CREATE OR REPLACE FUNCTION public.record_payment_with_allocations(
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT DEFAULT 'Bank Transfer',
  p_transaction_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_source TEXT DEFAULT 'manual',
  p_external_id TEXT DEFAULT NULL,
  p_import_batch_id UUID DEFAULT NULL,
  p_source_hash TEXT DEFAULT NULL,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_connection_id UUID DEFAULT NULL,
  p_external_company_id TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_source TEXT;
  v_external_id TEXT;
  v_ext_company TEXT;
  v_payment_method TEXT;
  v_tx_ref TEXT;
  v_notes TEXT;
  v_pay_amount NUMERIC(14,2);
  v_payment_id UUID;
  v_existing RECORD;
  v_batch_business_id UUID;
  v_conn_business_id UUID;
  v_total_allocated NUMERIC(14,2) := 0;
  v_alloc JSONB;
  v_inv RECORD;
  v_alloc_invoice_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
  v_lock_key TEXT;
  v_incoming_alloc_sig TEXT;
  v_existing_alloc_sig TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  -- Enforce source trust boundary: authenticated callers may never create 'tally' records
  v_source := lower(COALESCE(NULLIF(TRIM(p_source), ''), 'manual'));
  IF NOT public.is_service_role_request() THEN
    IF v_source IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally payment source requires server-side integration context';
    ELSIF v_source NOT IN ('manual', 'excel', 'csv', 'tally_file') THEN
      RAISE EXCEPTION 'Invalid payment source: %', v_source;
    END IF;
  ELSE
    IF v_source = 'tally_agent' THEN
      v_source := 'tally';
    END IF;
    IF v_source NOT IN ('manual', 'excel', 'csv', 'tally_file', 'tally') THEN
      RAISE EXCEPTION 'Invalid payment source: %', v_source;
    END IF;
  END IF;

  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;

  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  v_pay_amount := ROUND(p_amount, 2);
  IF v_pay_amount IS NULL OR v_pay_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.customers c
    WHERE c.id = p_customer_id AND c.business_id = p_business_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this business';
  END IF;

  IF p_import_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = p_import_batch_id;

    IF NOT FOUND OR v_batch_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent import_batch_id % rejected', p_import_batch_id;
    END IF;
  END IF;

  v_external_id := NULLIF(TRIM(p_external_id), '');
  v_ext_company := NULLIF(TRIM(p_external_company_id), '');
  v_payment_method := COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other');
  v_tx_ref := NULLIF(TRIM(p_transaction_reference), '');
  v_notes := NULLIF(TRIM(p_notes), '');

  -- Require valid connection_id and external_company_id for new Tally-originated payments
  IF v_source = 'tally' THEN
    IF p_connection_id IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a valid connection_id';
    END IF;
    IF v_ext_company IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a non-empty external_company_id';
    END IF;
  END IF;

  IF p_connection_id IS NOT NULL THEN
    SELECT business_id INTO v_conn_business_id
    FROM public.integration_connections
    WHERE id = p_connection_id;

    IF NOT FOUND OR v_conn_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
    END IF;
  END IF;

  -- Transactional normalized external identity idempotency & collision protection
  IF v_external_id IS NOT NULL THEN
    IF v_source = 'tally' THEN
      v_lock_key := p_business_id::text || '|tally|' || p_connection_id::text || '|' || v_ext_company || '|' || v_external_id;
      PERFORM pg_advisory_xact_lock(hashtext(v_lock_key));

      SELECT * INTO v_existing
      FROM public.payments p
      WHERE p.business_id = p_business_id
        AND p.source = 'tally'
        AND p.connection_id = p_connection_id
        AND COALESCE(NULLIF(TRIM(p.external_company_id), ''), '') = v_ext_company
        AND NULLIF(TRIM(p.external_id), '') = v_external_id
      FOR UPDATE;
    ELSIF v_source IN ('excel', 'csv', 'tally_file') THEN
      v_lock_key := p_business_id::text || '|' || v_source || '|' || v_external_id;
      PERFORM pg_advisory_xact_lock(hashtext(v_lock_key));

      SELECT * INTO v_existing
      FROM public.payments p
      WHERE p.business_id = p_business_id
        AND p.source = v_source
        AND NULLIF(TRIM(p.external_id), '') = v_external_id
      FOR UPDATE;
    END IF;

    IF FOUND THEN
      IF p_source_hash IS NULL THEN
        SELECT COALESCE(
          string_agg(
            COALESCE(NULLIF(TRIM(a->>'invoice_id'), ''), '')
            || ':'
            || COALESCE(ROUND(NULLIF(TRIM(a->>'amount'), '')::NUMERIC, 2)::text, ''),
            ','
            ORDER BY COALESCE(NULLIF(TRIM(a->>'invoice_id'), ''), ''),
                     COALESCE(ROUND(NULLIF(TRIM(a->>'amount'), '')::NUMERIC, 2), 0)
          ),
          ''
        ) INTO v_incoming_alloc_sig
        FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb)) AS a;

        SELECT COALESCE(
          string_agg(
            pa.invoice_id::text || ':' || ROUND(pa.allocated_amount, 2)::text,
            ','
            ORDER BY pa.invoice_id::text, ROUND(pa.allocated_amount, 2)
          ),
          ''
        ) INTO v_existing_alloc_sig
        FROM public.payment_allocations pa
        WHERE pa.payment_id = v_existing.id;
      END IF;

      IF NOT v_existing.is_cancelled
         AND v_existing.customer_id = p_customer_id
         AND ROUND(v_existing.amount, 2) = v_pay_amount
         AND v_existing.payment_date = p_payment_date
         AND NULLIF(TRIM(v_existing.external_id), '') IS NOT DISTINCT FROM v_external_id
         AND v_existing.connection_id IS NOT DISTINCT FROM p_connection_id
         AND NULLIF(TRIM(v_existing.external_company_id), '') IS NOT DISTINCT FROM v_ext_company
         AND (
           (p_source_hash IS NOT NULL AND v_existing.source_hash IS NOT DISTINCT FROM p_source_hash)
           OR (
             p_source_hash IS NULL
             AND COALESCE(NULLIF(TRIM(v_existing.payment_method), ''), 'Other') = v_payment_method
             AND COALESCE(NULLIF(TRIM(v_existing.transaction_reference), ''), '') = COALESCE(v_tx_ref, '')
             AND COALESCE(NULLIF(TRIM(v_existing.notes), ''), '') = COALESCE(v_notes, '')
             AND v_existing_alloc_sig = v_incoming_alloc_sig
           )
         ) THEN
        RETURN v_existing.id;
      END IF;

      RAISE EXCEPTION 'Duplicate external payment identity % for business % and source %',
        v_external_id, p_business_id, v_source
        USING ERRCODE = '23505';
    END IF;
  END IF;

  v_alloc_count := COALESCE(jsonb_array_length(p_allocations), 0);

  IF v_alloc_count = 1 AND NULLIF(TRIM(p_allocations->0->>'invoice_id'), '') IS NOT NULL THEN
    v_single_invoice_id := (p_allocations->0->>'invoice_id')::UUID;
  END IF;

  INSERT INTO public.payments (
    business_id,
    customer_id,
    invoice_id,
    amount,
    unallocated_amount,
    payment_date,
    payment_method,
    transaction_reference,
    notes,
    source,
    external_id,
    import_batch_id,
    source_hash,
    connection_id,
    external_company_id
  )
  VALUES (
    p_business_id,
    p_customer_id,
    v_single_invoice_id,
    v_pay_amount,
    v_pay_amount,
    p_payment_date,
    v_payment_method,
    v_tx_ref,
    v_notes,
    v_source,
    v_external_id,
    p_import_batch_id,
    p_source_hash,
    p_connection_id,
    v_ext_company
  )
  RETURNING id INTO v_payment_id;

  IF v_alloc_count > 0 THEN
    FOR v_alloc IN
      SELECT value
      FROM jsonb_array_elements(p_allocations) AS value
      ORDER BY (value->>'invoice_id')
    LOOP
      IF NULLIF(TRIM(v_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_alloc->>'amount'), '') IS NULL THEN
        RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
      END IF;

      v_alloc_invoice_id := (v_alloc->>'invoice_id')::UUID;
      v_alloc_amount := ROUND((v_alloc->>'amount')::NUMERIC, 2);

      IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
        RAISE EXCEPTION 'Allocation amount must be greater than zero';
      END IF;

      SELECT * INTO v_inv
      FROM public.invoices
      WHERE id = v_alloc_invoice_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice % not found', v_alloc_invoice_id;
      END IF;

      IF v_inv.business_id <> p_business_id OR v_inv.customer_id <> p_customer_id THEN
        RAISE EXCEPTION 'Cross-business or cross-customer allocation is not allowed';
      END IF;

      IF v_inv.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot allocate payment to cancelled invoice %', v_inv.invoice_number;
      END IF;

      v_remaining := ROUND(v_inv.total_amount - v_inv.paid_amount, 2);
      IF v_alloc_amount > v_remaining THEN
        RAISE EXCEPTION 'Allocation % exceeds remaining invoice balance % for %',
          v_alloc_amount, v_remaining, v_inv.invoice_number;
      END IF;

      v_total_allocated := ROUND(v_total_allocated + v_alloc_amount, 2);
      IF v_total_allocated > v_pay_amount THEN
        RAISE EXCEPTION 'Total allocations (%) exceed payment amount (%)', v_total_allocated, v_pay_amount;
      END IF;

      PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
      BEGIN
        INSERT INTO public.payment_allocations (
          business_id,
          payment_id,
          invoice_id,
          allocated_amount,
          source,
          external_allocation_id
        )
        VALUES (
          p_business_id,
          v_payment_id,
          v_alloc_invoice_id,
          v_alloc_amount,
          v_source,
          NULLIF(TRIM(v_alloc->>'external_allocation_id'), '')
        );
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

      v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date IS NOT NULL
        AND v_inv.due_date_status NOT IN ('missing', 'unknown')
        AND v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSE
        v_new_status := 'partially_paid';
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices', v_alloc_invoice_id);
      BEGIN
        UPDATE public.invoices
        SET paid_amount = v_new_paid,
            status = v_new_status,
            updated_at = now()
        WHERE id = v_alloc_invoice_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
    END LOOP;

    PERFORM private.enter_manual_edit_bypass('payments', v_payment_id);
    BEGIN
      UPDATE public.payments
      SET unallocated_amount = ROUND(v_pay_amount - v_total_allocated, 2)
      WHERE id = v_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
  END IF;

  RETURN v_payment_id;
END;
$$;

-- Replace sync_update_tally_receipt cleanly:
--   - Enforce service_role execution, non-null connection_id and non-empty external_company_id
--   - Enforce v_pay.source = 'tally' and exact business ownership
--   - Reject missing, cross-business or ambiguous payment source_mappings
--   - Permit legacy Tally payments lacking metadata only when one unambiguous mapping proves ownership
--   - Backfill legacy metadata solely from verified v_mapping
--   - Fix missing v_remaining_active_allocs check in legacy 1-to-1 branch
--   - Clear is_cancelled before re-inserting allocations when un-cancelling a receipt
--   - Single coherent UPDATE per branch, preserving subtransaction rollback on allocation errors
DROP FUNCTION IF EXISTS public.sync_update_tally_receipt(
  uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb
);

CREATE OR REPLACE FUNCTION public.sync_update_tally_receipt(
  p_payment_id UUID,
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT,
  p_transaction_reference TEXT,
  p_notes TEXT,
  p_is_cancelled BOOLEAN,
  p_source_hash TEXT,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_connection_id UUID DEFAULT NULL,
  p_external_company_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_pay_amount NUMERIC(14,2);
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_alloc JSONB;
  v_alloc_invoice_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_total_allocated NUMERIC(14,2) := 0;
  v_prior_allocated_sum NUMERIC(14,2) := 0;
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
  v_has_manual_alloc BOOLEAN := false;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
  v_legacy_allocated NUMERIC(14,2);
  v_remaining_active_allocs NUMERIC(14,2);
  v_ext_company TEXT;
  v_conn_business_id UUID;
  v_mapping RECORD;
  v_mapping_count INTEGER := 0;
  v_cross_biz_mappings INTEGER := 0;
  v_distinct_targets INTEGER := 0;
  v_pay_ext_company TEXT;
  v_pay_ext_id TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  v_ext_company := NULLIF(TRIM(p_external_company_id), '');

  -- Never allow a null connection_id or empty external_company_id to bypass ownership checks
  IF p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Tally receipt sync requires a valid connection_id';
  END IF;

  IF v_ext_company IS NULL THEN
    RAISE EXCEPTION 'Tally receipt sync requires a non-empty external_company_id';
  END IF;

  SELECT business_id INTO v_conn_business_id
  FROM public.integration_connections
  WHERE id = p_connection_id;

  IF NOT FOUND OR v_conn_business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
  END IF;

  SELECT * INTO v_pay
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_pay.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business payment update rejected';
  END IF;

  IF v_pay.source <> 'tally' THEN
    RAISE EXCEPTION 'Cannot update non-Tally payment % (source=%) via Tally receipt sync',
      p_payment_id, v_pay.source;
  END IF;

  -- Detect missing, cross-business, or ambiguous source_mappings associations for this payment
  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE business_id <> p_business_id),
    COUNT(DISTINCT (business_id::text || '|' || connection_id::text || '|' || COALESCE(NULLIF(TRIM(external_company_id), ''), '')))
  INTO v_mapping_count, v_cross_biz_mappings, v_distinct_targets
  FROM public.source_mappings
  WHERE entity_type = 'payment'
    AND internal_record_id = p_payment_id;

  IF v_cross_biz_mappings > 0 THEN
    RAISE EXCEPTION 'Cross-business source_mappings conflict for payment %', p_payment_id;
  END IF;

  IF v_mapping_count > 1 OR v_distinct_targets > 1 THEN
    RAISE EXCEPTION 'Ambiguous source_mappings conflict: payment % maps to multiple Tally connections or companies', p_payment_id;
  END IF;

  IF v_mapping_count = 0 THEN
    RAISE EXCEPTION 'Cannot verify Tally ownership for payment %: missing source_mappings record', p_payment_id;
  END IF;

  -- Populate and lock v_mapping after unambiguous existence check
  SELECT * INTO v_mapping
  FROM public.source_mappings
  WHERE entity_type = 'payment'
    AND internal_record_id = p_payment_id
  FOR UPDATE;

  IF v_mapping.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business source_mappings conflict for payment %', p_payment_id;
  END IF;

  IF v_mapping.connection_id <> p_connection_id THEN
    RAISE EXCEPTION 'Cross-connection payment update rejected: payment % belongs to connection % in source_mappings',
      p_payment_id, v_mapping.connection_id;
  END IF;

  IF COALESCE(NULLIF(TRIM(v_mapping.external_company_id), ''), '') <> v_ext_company THEN
    RAISE EXCEPTION 'Cross-company payment update rejected: payment % belongs to company % in source_mappings',
      p_payment_id, v_mapping.external_company_id;
  END IF;

  v_pay_ext_company := NULLIF(TRIM(v_pay.external_company_id), '');
  v_pay_ext_id := NULLIF(TRIM(v_pay.external_id), '');

  IF v_pay_ext_id IS NOT NULL
     AND COALESCE(NULLIF(TRIM(v_mapping.external_id), ''), '') <> v_pay_ext_id THEN
    RAISE EXCEPTION 'Conflicting external_id between payment % and source_mappings', p_payment_id;
  END IF;

  -- Scoped payments must match connection_id and external_company_id strictly;
  -- legacy Tally payments lacking metadata are permitted only via the single verified v_mapping row.
  IF v_pay.connection_id IS NOT NULL OR v_pay_ext_company IS NOT NULL THEN
    IF v_pay.connection_id IS NULL OR v_pay.connection_id <> p_connection_id THEN
      RAISE EXCEPTION 'Cross-connection payment update rejected for payment %', p_payment_id;
    END IF;

    IF v_pay_ext_company IS NULL OR v_pay_ext_company <> v_ext_company THEN
      RAISE EXCEPTION 'Cross-company payment update rejected for payment %', p_payment_id;
    END IF;
  END IF;

  -- Idempotent cancellation if already cancelled in RecoverFlow and Tally
  IF v_pay.is_cancelled AND p_is_cancelled THEN
    PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
    BEGIN
      UPDATE public.payments
      SET source_hash = p_source_hash,
          connection_id = COALESCE(connection_id, v_mapping.connection_id),
          external_company_id = COALESCE(NULLIF(TRIM(external_company_id), ''), NULLIF(TRIM(v_mapping.external_company_id), '')),
          external_id = COALESCE(NULLIF(TRIM(external_id), ''), NULLIF(TRIM(v_mapping.external_id), ''))
      WHERE id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);

    RETURN jsonb_build_object('status', 'cancelled', 'payment_id', p_payment_id);
  END IF;

  IF v_pay.manually_edited_after_sync THEN
    RETURN jsonb_build_object('status', 'edited_conflict', 'reason', 'Payment was manually modified in RecoverFlow');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.payment_allocations
    WHERE payment_id = p_payment_id AND source = 'manual'
  ) INTO v_has_manual_alloc;

  IF v_has_manual_alloc THEN
    RETURN jsonb_build_object('status', 'edited_conflict', 'reason', 'Payment has manual invoice allocations in RecoverFlow');
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', 'Invalid allocations payload');
  END IF;

  BEGIN
    IF NOT v_pay.is_cancelled THEN
      FOR v_alloc IN
        SELECT *
        FROM public.payment_allocations
        WHERE payment_id = p_payment_id
        ORDER BY invoice_id
        FOR UPDATE
      LOOP
        v_has_allocations := true;
        v_prior_allocated_sum := ROUND(v_prior_allocated_sum + v_alloc.allocated_amount, 2);
      END LOOP;

      IF v_has_allocations THEN
        IF ROUND(v_prior_allocated_sum + COALESCE(v_pay.unallocated_amount, 0), 2) <> ROUND(v_pay.amount, 2) THEN
          RAISE EXCEPTION 'Accounting integrity error: existing allocations (%) + unallocated (%) do not match payment amount (%)',
            v_prior_allocated_sum, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
        END IF;

        FOR v_alloc IN
          SELECT *
          FROM public.payment_allocations
          WHERE payment_id = p_payment_id
          ORDER BY invoice_id
        LOOP
          SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'Accounting integrity error: allocation references missing invoice %', v_alloc.invoice_id;
          END IF;

          IF v_inv.status = 'cancelled' THEN
            RAISE EXCEPTION 'Accounting integrity error: cannot reverse active allocation on cancelled invoice %', v_inv.invoice_number;
          END IF;

          IF v_inv.paid_amount < v_alloc.allocated_amount THEN
            RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below allocation (%)',
              v_inv.invoice_number, v_inv.paid_amount, v_alloc.allocated_amount;
          END IF;

          v_new_paid := ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2);

          SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
          FROM public.payment_allocations pa
          JOIN public.payments p ON p.id = pa.payment_id
          WHERE pa.invoice_id = v_inv.id
            AND pa.payment_id <> p_payment_id
            AND NOT p.is_cancelled;

          IF v_new_paid < v_remaining_active_allocs THEN
            RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
              v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
          END IF;

          IF v_new_paid >= v_inv.total_amount THEN
            v_new_status := 'paid';
          ELSIF v_inv.due_date IS NOT NULL
            AND v_inv.due_date_status NOT IN ('missing', 'unknown')
            AND v_inv.due_date < CURRENT_DATE THEN
            v_new_status := 'overdue';
          ELSIF v_new_paid > 0 THEN
            v_new_status := 'partially_paid';
          ELSE
            v_new_status := 'unpaid';
          END IF;

          PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
          BEGIN
            UPDATE public.invoices
            SET paid_amount = v_new_paid,
                status = v_new_status,
                updated_at = now()
            WHERE id = v_inv.id;
          EXCEPTION WHEN OTHERS THEN
            PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
            RAISE;
          END;
          PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
        END LOOP;
      ELSIF v_pay.invoice_id IS NOT NULL THEN
        IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
          RAISE EXCEPTION 'Accounting integrity error: legacy 1-to-1 payment % has non-zero unallocated_amount (%)',
            p_payment_id, v_pay.unallocated_amount;
        END IF;

        v_legacy_allocated := ROUND(v_pay.amount, 2);
        SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Accounting integrity error: payment references missing invoice %', v_pay.invoice_id;
        END IF;

        IF v_inv.status = 'cancelled' THEN
          RAISE EXCEPTION 'Accounting integrity error: cannot reverse payment against cancelled invoice %', v_inv.invoice_number;
        END IF;

        IF v_inv.paid_amount < v_legacy_allocated THEN
          RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below legacy payment amount (%)',
            v_inv.invoice_number, v_inv.paid_amount, v_legacy_allocated;
        END IF;

        v_new_paid := ROUND(v_inv.paid_amount - v_legacy_allocated, 2);

        -- Ensure legacy reversal cannot drop invoice paid_amount below remaining active allocations
        SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
        FROM public.payment_allocations pa
        JOIN public.payments p ON p.id = pa.payment_id
        WHERE pa.invoice_id = v_inv.id
          AND pa.payment_id <> p_payment_id
          AND NOT p.is_cancelled;

        IF v_new_paid < v_remaining_active_allocs THEN
          RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
            v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
        END IF;

        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL
          AND v_inv.due_date_status NOT IN ('missing', 'unknown')
          AND v_inv.due_date < CURRENT_DATE THEN
          v_new_status := 'overdue';
        ELSIF v_new_paid > 0 THEN
          v_new_status := 'partially_paid';
        ELSE
          v_new_status := 'unpaid';
        END IF;

        PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = now()
          WHERE id = v_inv.id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
      ELSE
        IF ROUND(COALESCE(v_pay.unallocated_amount, 0), 2) <> ROUND(v_pay.amount, 2) THEN
          RAISE EXCEPTION 'Accounting integrity error: unallocated payment % unallocated_amount (%) does not match amount (%)',
            p_payment_id, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
        END IF;
      END IF;
    END IF;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
    BEGIN
      DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

    IF p_is_cancelled THEN
      PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
      BEGIN
        UPDATE public.payments
        SET is_cancelled = true,
            cancelled_at = COALESCE(cancelled_at, now()),
            cancel_reason = 'Cancelled in TallyPrime',
            unallocated_amount = 0,
            invoice_id = NULL,
            source_hash = p_source_hash,
            connection_id = COALESCE(connection_id, v_mapping.connection_id),
            external_company_id = COALESCE(NULLIF(TRIM(external_company_id), ''), NULLIF(TRIM(v_mapping.external_company_id), '')),
            external_id = COALESCE(NULLIF(TRIM(external_id), ''), NULLIF(TRIM(v_mapping.external_id), ''))
        WHERE id = p_payment_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);

      RETURN jsonb_build_object('status', 'cancelled', 'payment_id', p_payment_id);
    END IF;

    IF p_payment_date IS NULL THEN
      RAISE EXCEPTION 'Updated receipt payment_date is required';
    END IF;

    IF p_amount IS NULL THEN
      RAISE EXCEPTION 'Updated receipt amount must be greater than zero';
    END IF;

    v_pay_amount := ROUND(p_amount, 2);
    IF v_pay_amount IS NULL OR v_pay_amount <= 0 THEN
      RAISE EXCEPTION 'Updated receipt amount must be greater than zero';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.customers c
      WHERE c.id = p_customer_id AND c.business_id = p_business_id
    ) THEN
      RAISE EXCEPTION 'Target customer does not belong to business %', p_business_id;
    END IF;

    v_alloc_count := COALESCE(jsonb_array_length(p_allocations), 0);
    IF v_alloc_count = 1 AND NULLIF(TRIM(p_allocations->0->>'invoice_id'), '') IS NOT NULL THEN
      v_single_invoice_id := (p_allocations->0->>'invoice_id')::UUID;
    END IF;

    -- Update core payment row (clearing is_cancelled before inserting new allocations
    -- when un-cancelling a receipt) so allocation validation trigger sees consistent state.
    PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
    BEGIN
      UPDATE public.payments
      SET customer_id = p_customer_id,
          invoice_id = v_single_invoice_id,
          amount = v_pay_amount,
          unallocated_amount = v_pay_amount,
          payment_date = p_payment_date,
          payment_method = COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
          transaction_reference = NULLIF(TRIM(p_transaction_reference), ''),
          notes = NULLIF(TRIM(p_notes), ''),
          is_cancelled = false,
          cancelled_at = NULL,
          cancel_reason = NULL,
          source_hash = p_source_hash,
          connection_id = COALESCE(connection_id, v_mapping.connection_id),
          external_company_id = COALESCE(NULLIF(TRIM(external_company_id), ''), NULLIF(TRIM(v_mapping.external_company_id), '')),
          external_id = COALESCE(NULLIF(TRIM(external_id), ''), NULLIF(TRIM(v_mapping.external_id), ''))
      WHERE id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);

    IF v_alloc_count > 0 THEN
      FOR v_new_alloc IN
        SELECT value
        FROM jsonb_array_elements(p_allocations) AS value
        ORDER BY (value->>'invoice_id')
      LOOP
        IF NULLIF(TRIM(v_new_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_new_alloc->>'amount'), '') IS NULL THEN
          RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
        END IF;

        v_alloc_invoice_id := (v_new_alloc->>'invoice_id')::UUID;
        v_alloc_amount := ROUND((v_new_alloc->>'amount')::NUMERIC, 2);

        IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
          RAISE EXCEPTION 'Allocation amount must be greater than zero';
        END IF;

        SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc_invoice_id FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Target invoice % not found', v_alloc_invoice_id;
        END IF;

        IF v_inv.business_id <> p_business_id OR v_inv.customer_id <> p_customer_id THEN
          RAISE EXCEPTION 'Cross-business or cross-customer allocation rejected';
        END IF;

        IF v_inv.status = 'cancelled' THEN
          RAISE EXCEPTION 'Cannot allocate to cancelled invoice %', v_inv.invoice_number;
        END IF;

        v_remaining := ROUND(v_inv.total_amount - v_inv.paid_amount, 2);
        IF v_alloc_amount > v_remaining THEN
          RAISE EXCEPTION 'Allocation (%) exceeds remaining balance (%) on %', v_alloc_amount, v_remaining, v_inv.invoice_number;
        END IF;

        v_total_allocated := ROUND(v_total_allocated + v_alloc_amount, 2);
        IF v_total_allocated > v_pay_amount THEN
          RAISE EXCEPTION 'Total allocations (%) exceed receipt amount (%)', v_total_allocated, v_pay_amount;
        END IF;

        PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
        BEGIN
          INSERT INTO public.payment_allocations (
            business_id,
            payment_id,
            invoice_id,
            allocated_amount,
            source,
            external_allocation_id
          )
          VALUES (
            p_business_id,
            p_payment_id,
            v_alloc_invoice_id,
            v_alloc_amount,
            'tally',
            NULLIF(TRIM(v_new_alloc->>'external_allocation_id'), '')
          );
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

        v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL
          AND v_inv.due_date_status NOT IN ('missing', 'unknown')
          AND v_inv.due_date < CURRENT_DATE THEN
          v_new_status := 'overdue';
        ELSE
          v_new_status := 'partially_paid';
        END IF;

        PERFORM private.enter_manual_edit_bypass('invoices', v_alloc_invoice_id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = now()
          WHERE id = v_alloc_invoice_id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
      END LOOP;

      PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
      BEGIN
        UPDATE public.payments
        SET unallocated_amount = ROUND(v_pay_amount - v_total_allocated, 2)
        WHERE id = p_payment_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
    END IF;

    RETURN jsonb_build_object(
      'status', 'updated',
      'payment_id', p_payment_id,
      'unallocated_amount', ROUND(v_pay_amount - v_total_allocated, 2)
    );
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', SQLERRM);
  END;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Complete GRANT / REVOKE Matrix for Modified & New Functions
-- ----------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.validate_customer_source_and_batch() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_opening_balance_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_invoice_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_payment_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_payment_allocation_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_source_mapping_ownership() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text) TO service_role;
