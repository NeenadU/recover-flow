-- ============================================================================
-- RecoverFlow Migration 8: Service-Role & Invoice Financial Integrity Hardening
-- Forward-only migration targeting Staging/Production safely after 000–007.
-- Preserves migrations 000–007 untouched.
--
-- Key fixes:
--   1. Stage 0 non-destructive integrity pre-checks (aborts on unexpected corrupt data)
--   2. Scoped bypass whitelist (7 scopes; rejects deprecated 'invoices')
--   3. Ordered non-bypassable invoice trigger pipeline (trg_01..trg_04)
--   4. Authoritative S1 canonical invoice status + business_settings.timezone ('Asia/Kolkata')
--   5. Audited S1 backfill for legacy partial overdue invoices (INV-1002 / INV-1005)
--   6. Atomic Tally invoice sync (sync_upsert_tally_invoice), ALTERID version ordering,
--      sync_log_id-bound tally_reprocessing_grants, sync_start_run, sync_complete_run,
--      reset_tally_mapping_versions, authorize/revoke_tally_reprocessing, recover_stale_sync_run
--   7. Source-mapping bidirectional uniqueness + multi-entity ownership validation
--   8. Complete global lock order (L0..L10) + business deletion topological cascade
--   9. Revoke direct authenticated invoice INSERT/UPDATE + Tally customer manual DELETE block
--  10. pg_catalog-first search_path & explicit service_role revocations on private/triggers
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Defensive Pre-Flight Integrity Assertions (Abort on Corrupt Data)
-- ----------------------------------------------------------------------------

DO $$
DECLARE
  v_dup_sm_internal INTEGER := 0;
  v_dup_sm_identity INTEGER := 0;
  v_orphan_sm INTEGER := 0;
  v_bad_inv_math INTEGER := 0;
  v_bad_inv_cancelled INTEGER := 0;
  v_bad_inv_status INTEGER := 0;
  v_bad_inv_provenance INTEGER := 0;
  v_s1_partial_overdue INTEGER := 0;
BEGIN
  -- 1a. Duplicate internal mappings per entity type
  SELECT COUNT(*) INTO v_dup_sm_internal
  FROM (
    SELECT entity_type, internal_record_id
    FROM public.source_mappings
    WHERE entity_type IN ('invoice', 'customer', 'opening_balance', 'payment')
    GROUP BY entity_type, internal_record_id
    HAVING COUNT(*) > 1
  ) s;
  IF v_dup_sm_internal > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % duplicate source_mappings internal_record_id group(s) detected.', v_dup_sm_internal;
  END IF;

  -- 1b. Normalized whitespace/empty external identity collisions in source_mappings
  SELECT COUNT(*) INTO v_dup_sm_identity
  FROM (
    SELECT
      business_id,
      connection_id,
      COALESCE(NULLIF(TRIM(external_company_id), ''), ''),
      entity_type,
      NULLIF(TRIM(external_id), '')
    FROM public.source_mappings
    GROUP BY 1, 2, 3, 4, 5
    HAVING COUNT(*) > 1 OR NULLIF(TRIM(external_id), '') IS NULL
  ) s;
  IF v_dup_sm_identity > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % normalized duplicate or empty external_id group(s) in source_mappings.', v_dup_sm_identity;
  END IF;

  -- 1c. Orphaned or cross-business source_mappings rows
  SELECT COUNT(*) INTO v_orphan_sm
  FROM public.source_mappings sm
  LEFT JOIN public.integration_connections ic ON ic.id = sm.connection_id
  LEFT JOIN public.invoices i ON sm.entity_type = 'invoice' AND i.id = sm.internal_record_id
  LEFT JOIN public.payments p ON sm.entity_type = 'payment' AND p.id = sm.internal_record_id
  LEFT JOIN public.customers c ON sm.entity_type = 'customer' AND c.id = sm.internal_record_id
  LEFT JOIN public.customer_opening_balances ob ON sm.entity_type = 'opening_balance' AND ob.id = sm.internal_record_id
  WHERE ic.id IS NULL
     OR ic.business_id <> sm.business_id
     OR (sm.entity_type = 'invoice' AND (i.id IS NULL OR i.business_id <> sm.business_id OR i.source <> 'tally'))
     OR (sm.entity_type = 'payment' AND (p.id IS NULL OR p.business_id <> sm.business_id OR p.source <> 'tally'))
     OR (sm.entity_type = 'customer' AND (c.id IS NULL OR c.business_id <> sm.business_id))
     OR (sm.entity_type = 'opening_balance' AND (ob.id IS NULL OR ob.business_id <> sm.business_id));
  IF v_orphan_sm > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % orphaned or mismatched source_mappings row(s) found.', v_orphan_sm;
  END IF;

  -- 1d. Invoice arithmetic & finite bounds
  SELECT COUNT(*) INTO v_bad_inv_math
  FROM public.invoices
  WHERE subtotal IS NULL OR discount IS NULL OR tax_amount IS NULL OR total_amount IS NULL OR paid_amount IS NULL
     OR subtotal = 'NaN'::numeric OR discount = 'NaN'::numeric OR tax_amount = 'NaN'::numeric
     OR total_amount = 'NaN'::numeric OR paid_amount = 'NaN'::numeric
     OR subtotal < 0 OR discount < 0 OR tax_amount < 0 OR total_amount < 0 OR paid_amount < 0
     OR discount > subtotal
     OR paid_amount > total_amount
     OR ABS(ROUND(subtotal - discount + tax_amount, 2) - ROUND(total_amount, 2)) > 0.01;
  IF v_bad_inv_math > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % invoice row(s) have invalid arithmetic or paid bounds.', v_bad_inv_math;
  END IF;

  -- 1e. Cancelled invoices with paid amounts or active payments/allocations
  SELECT COUNT(*) INTO v_bad_inv_cancelled
  FROM public.invoices i
  WHERE i.status = 'cancelled'
    AND (
      COALESCE(i.paid_amount, 0) <> 0
      OR EXISTS (
        SELECT 1 FROM public.payment_allocations pa
        JOIN public.payments p ON p.id = pa.payment_id
        WHERE pa.invoice_id = i.id AND NOT COALESCE(p.is_cancelled, false)
      )
      OR EXISTS (
        SELECT 1 FROM public.payments p
        WHERE p.invoice_id = i.id AND NOT COALESCE(p.is_cancelled, false)
      )
    );
  IF v_bad_inv_cancelled > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % cancelled invoice row(s) have non-zero payments or active allocations.', v_bad_inv_cancelled;
  END IF;

  -- 1f. Hard contradictory invoice statuses (not safely backfillable without losing data)
  SELECT COUNT(*) INTO v_bad_inv_status
  FROM public.invoices
  WHERE status <> 'cancelled'
    AND (
      (status = 'paid' AND paid_amount < total_amount)
      OR (status = 'partially_paid' AND (paid_amount <= 0 OR paid_amount >= total_amount))
      OR (status IN ('unpaid', 'overdue', 'draft') AND total_amount > 0 AND paid_amount >= total_amount)
      OR (status = 'draft' AND paid_amount > 0)
    );
  IF v_bad_inv_status > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % invoice row(s) have unrecoverable paid vs status contradictions.', v_bad_inv_status;
  END IF;

  -- 1g. Tally provenance contradictions
  SELECT COUNT(*) INTO v_bad_inv_provenance
  FROM public.invoices
  WHERE (tally_cancelled = true AND status <> 'cancelled')
     OR (tally_cancelled = true AND source <> 'tally')
     OR (source IN ('tally', 'tally_agent') AND NULLIF(TRIM(external_id), '') IS NULL);
  IF v_bad_inv_provenance > 0 THEN
    RAISE EXCEPTION 'Migration 008 aborted: % invoice row(s) have contradictory Tally provenance fields.', v_bad_inv_provenance;
  END IF;

  -- Log expected pre-S1 partially paid overdue invoices to be normalized in Section 6
  SELECT COUNT(*) INTO v_s1_partial_overdue
  FROM public.invoices
  WHERE status = 'overdue' AND paid_amount > 0 AND paid_amount < total_amount;
  RAISE NOTICE 'Stage 0 pre-flight check passed. Legacy partial-overdue invoices queued for S1 normalization: %', v_s1_partial_overdue;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Schema Extensions & New Governance Tables
-- ----------------------------------------------------------------------------

ALTER TABLE public.business_settings
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';

ALTER TABLE public.source_mappings
  ADD COLUMN IF NOT EXISTS external_version BIGINT CHECK (external_version IS NULL OR external_version >= 0),
  ADD COLUMN IF NOT EXISTS last_reprocessed_at TIMESTAMPTZ;

ALTER TABLE public.reconciliation_issues
  DROP CONSTRAINT IF EXISTS reconciliation_issues_issue_type_check;
ALTER TABLE public.reconciliation_issues
  ADD CONSTRAINT reconciliation_issues_issue_type_check CHECK (
    issue_type IN (
      'missing_invoice',
      'missing_receipt',
      'duplicate_voucher',
      'changed_amount',
      'cancelled_voucher',
      'balance_mismatch',
      'unallocated_receipt',
      'missing_bill_details',
      'unmatched_ledger',
      'edited_conflict',
      'stale_version',
      'unversioned_payload',
      'version_hash_conflict'
    )
  );

-- Normalized identity uniqueness + bidirectional internal uniqueness on source_mappings
CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_normalized_identity_unique
  ON public.source_mappings (
    business_id,
    connection_id,
    COALESCE(NULLIF(TRIM(external_company_id), ''), ''),
    entity_type,
    NULLIF(TRIM(external_id), '')
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_invoice_internal_unique
  ON public.source_mappings (internal_record_id)
  WHERE entity_type = 'invoice';

CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_customer_internal_unique
  ON public.source_mappings (internal_record_id)
  WHERE entity_type = 'customer';

CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_opening_balance_internal_unique
  ON public.source_mappings (internal_record_id)
  WHERE entity_type = 'opening_balance';

CREATE TABLE IF NOT EXISTS public.tally_reprocessing_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  sync_log_id UUID REFERENCES public.sync_logs(id) ON DELETE SET NULL,
  allowed_sync_type TEXT NOT NULL DEFAULT 'reconciliation'
    CHECK (allowed_sync_type IN ('reconciliation', 'manual')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'consumed', 'expired', 'failed', 'revoked')),
  reason TEXT NOT NULL CHECK (length(TRIM(reason)) >= 10),
  authorized_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_reprocessing_grants_one_open
  ON public.tally_reprocessing_grants (business_id, connection_id)
  WHERE status IN ('pending', 'active');

CREATE INDEX IF NOT EXISTS idx_tally_reprocessing_grants_sync_log
  ON public.tally_reprocessing_grants (sync_log_id)
  WHERE sync_log_id IS NOT NULL;

ALTER TABLE public.tally_reprocessing_grants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_reprocessing_grants_select" ON public.tally_reprocessing_grants;
CREATE POLICY "tally_reprocessing_grants_select" ON public.tally_reprocessing_grants
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

CREATE TABLE IF NOT EXISTS public.tally_version_reset_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL,
  external_company_name TEXT,
  mappings_reset_count INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL CHECK (length(TRIM(reason)) >= 10),
  reset_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reset_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tally_version_reset_logs_biz
  ON public.tally_version_reset_logs (business_id, reset_at DESC);

ALTER TABLE public.tally_version_reset_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_version_reset_logs_select" ON public.tally_version_reset_logs;
CREATE POLICY "tally_version_reset_logs_select" ON public.tally_version_reset_logs
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

-- ----------------------------------------------------------------------------
-- 3. Harden Private Schema, Scoped Bypass Helpers, Timezone & S1 Status Helpers
-- ----------------------------------------------------------------------------

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE private.internal_trigger_bypass FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.enter_manual_edit_bypass(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private
AS $$
DECLARE
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid INTEGER := pg_catalog.pg_backend_pid();
BEGIN
  IF p_target_table NOT IN (
    'invoices_paid_amount',
    'invoices_manual_edit',
    'payments',
    'payment_allocations',
    'customers',
    'customer_opening_balances',
    'business_cascade_delete'
  ) THEN
    RAISE EXCEPTION 'Invalid trigger bypass target table: %', COALESCE(p_target_table, '<null>');
  END IF;

  IF p_target_id IS NULL THEN
    RAISE EXCEPTION 'Trigger bypass requires non-null target ID for scope %', p_target_table;
  END IF;

  INSERT INTO private.internal_trigger_bypass (txid, pid, target_table, target_id, depth)
  VALUES (v_txid, v_pid, p_target_table, p_target_id, 1)
  ON CONFLICT (txid, pid, target_table, target_id)
  DO UPDATE SET depth = private.internal_trigger_bypass.depth + 1;
END;
$$;

CREATE OR REPLACE FUNCTION private.exit_manual_edit_bypass(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private
AS $$
DECLARE
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid INTEGER := pg_catalog.pg_backend_pid();
  v_new_depth INTEGER;
BEGIN
  IF p_target_id IS NULL OR p_target_table NOT IN (
    'invoices_paid_amount',
    'invoices_manual_edit',
    'payments',
    'payment_allocations',
    'customers',
    'customer_opening_balances',
    'business_cascade_delete'
  ) THEN
    RETURN;
  END IF;

  UPDATE private.internal_trigger_bypass
  SET depth = depth - 1
  WHERE txid = v_txid
    AND pid = v_pid
    AND target_table = p_target_table
    AND target_id = p_target_id
  RETURNING depth INTO v_new_depth;

  IF FOUND AND v_new_depth <= 0 THEN
    DELETE FROM private.internal_trigger_bypass
    WHERE txid = v_txid
      AND pid = v_pid
      AND target_table = p_target_table
      AND target_id = p_target_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.is_manual_edit_bypass_active(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private
AS $$
DECLARE
  v_active BOOLEAN := false;
BEGIN
  IF p_target_id IS NULL OR p_target_table NOT IN (
    'invoices_paid_amount',
    'invoices_manual_edit',
    'payments',
    'payment_allocations',
    'customers',
    'customer_opening_balances',
    'business_cascade_delete'
  ) THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM private.internal_trigger_bypass b
    WHERE b.txid = pg_catalog.txid_current()
      AND b.pid = pg_catalog.pg_backend_pid()
      AND b.target_table = p_target_table
      AND b.target_id = p_target_id
      AND b.depth > 0
  ) INTO v_active;

  RETURN COALESCE(v_active, false);
END;
$$;

CREATE OR REPLACE FUNCTION private.compute_next_invoice_number(
  p_business_id UUID,
  p_prefix TEXT DEFAULT 'INV-'
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prefix TEXT;
  v_escaped_prefix TEXT;
  v_max_prefixed INTEGER;
  v_max_trailing INTEGER;
BEGIN
  v_prefix := COALESCE(NULLIF(TRIM(p_prefix), ''), 'INV-');
  v_escaped_prefix := pg_catalog.regexp_replace(v_prefix, '([.*+?^${}()|[\]\\])', '\\\1', 'g');

  SELECT pg_catalog.max(
    (pg_catalog.regexp_match(TRIM(i.invoice_number), '^' || v_escaped_prefix || '([0-9]{1,9})$', 'i'))[1]::INTEGER
  )
  INTO v_max_prefixed
  FROM public.invoices i
  WHERE i.business_id = p_business_id
    AND i.status <> 'cancelled'
    AND TRIM(i.invoice_number) ~* ('^' || v_escaped_prefix || '[0-9]{1,9}$');

  SELECT pg_catalog.max(
    (pg_catalog.regexp_match(TRIM(i.invoice_number), '([0-9]{1,9})$'))[1]::INTEGER
  )
  INTO v_max_trailing
  FROM public.invoices i
  WHERE i.business_id = p_business_id
    AND i.status <> 'cancelled'
    AND TRIM(i.invoice_number) ~ '^(INV|inv)[-_]?[0-9]{1,9}$';

  RETURN GREATEST(1001, COALESCE(v_max_prefixed, 0) + 1, COALESCE(v_max_trailing, 0) + 1);
END;
$$;

CREATE OR REPLACE FUNCTION private.business_local_date(
  p_business_id UUID,
  p_reference_ts TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS DATE
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tz TEXT;
BEGIN
  SELECT COALESCE(NULLIF(TRIM(bs.timezone), ''), 'Asia/Kolkata')
  INTO v_tz
  FROM public.business_settings bs
  WHERE bs.business_id = p_business_id;

  IF v_tz IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names t WHERE t.name = v_tz
  ) THEN
    v_tz := 'Asia/Kolkata';
  END IF;

  RETURN (p_reference_ts AT TIME ZONE v_tz)::DATE;
END;
$$;

CREATE OR REPLACE FUNCTION private.derive_invoice_status(
  p_total_amount NUMERIC,
  p_paid_amount NUMERIC,
  p_due_date DATE,
  p_due_date_status TEXT,
  p_is_cancelled BOOLEAN DEFAULT false,
  p_allow_draft BOOLEAN DEFAULT false,
  p_reference_date DATE DEFAULT CURRENT_DATE
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_ref DATE := COALESCE(p_reference_date, CURRENT_DATE);
BEGIN
  IF COALESCE(p_is_cancelled, false) THEN
    RETURN 'cancelled';
  END IF;

  v_tot := pg_catalog.round(COALESCE(p_total_amount, 0), 2);
  v_paid := pg_catalog.round(COALESCE(p_paid_amount, 0), 2);

  IF COALESCE(p_allow_draft, false) AND v_paid = 0 THEN
    RETURN 'draft';
  END IF;

  -- Canonical S1: paid (incl. 0/0) > partially_paid > overdue > unpaid
  IF v_paid >= v_tot THEN
    RETURN 'paid';
  ELSIF v_paid > 0 THEN
    RETURN 'partially_paid';
  ELSIF p_due_date IS NOT NULL
    AND COALESCE(p_due_date_status, 'unknown') NOT IN ('missing', 'unknown')
    AND p_due_date < v_ref THEN
    RETURN 'overdue';
  ELSE
    RETURN 'unpaid';
  END IF;
END;
$$;

-- Harden search_path on auth helpers (pg_catalog first)
CREATE OR REPLACE FUNCTION public.is_service_role_request()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT := '';
  v_claims_raw TEXT := '';
  v_claims JSONB;
BEGIN
  IF current_user IN ('service_role', 'supabase_admin') THEN
    RETURN true;
  END IF;

  v_role := COALESCE(NULLIF(TRIM(pg_catalog.current_setting('request.jwt.claim.role', true)), ''), '');
  IF v_role = 'service_role' THEN
    RETURN true;
  END IF;

  v_claims_raw := COALESCE(NULLIF(TRIM(pg_catalog.current_setting('request.jwt.claims', true)), ''), '');
  IF v_claims_raw <> '' THEN
    BEGIN
      v_claims := v_claims_raw::jsonb;
      IF COALESCE(v_claims->>'role', '') = 'service_role' THEN
        RETURN true;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RETURN false;
    END;
  END IF;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_business_member(check_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT public.user_has_business_access(check_business_id);
$$;

CREATE OR REPLACE FUNCTION public.user_has_business_access(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id AND bm.user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.user_can_write_business(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id
      AND bm.user_id = auth.uid()
      AND bm.role IN ('owner', 'admin', 'member')
  );
$$;

CREATE OR REPLACE FUNCTION public.user_is_business_admin(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id
      AND bm.user_id = auth.uid()
      AND bm.role IN ('owner', 'admin')
  );
$$;

-- ----------------------------------------------------------------------------
-- 4. Audited Legacy S1 Backfill (Before Stricter Invoice Integrity Trigger)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_updated_count INTEGER := 0;
BEGIN
  UPDATE public.invoices
  SET status = 'partially_paid',
      updated_at = pg_catalog.now()
  WHERE status = 'overdue'
    AND paid_amount > 0
    AND paid_amount < total_amount;
  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  RAISE NOTICE 'Migration 008 S1 backfill: normalized % partially_paid overdue invoice(s)', v_updated_count;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Authoritative Ordered Triggers (Invoices, Payments, Customers, Source Mappings, Settings, Business Cascade)
-- ----------------------------------------------------------------------------

-- Drop old unordered invoice triggers
DROP TRIGGER IF EXISTS trg_validate_invoice_cross_business ON public.invoices;
DROP TRIGGER IF EXISTS trg_protect_tally_invoice_manual_edits ON public.invoices;
DROP TRIGGER IF EXISTS trg_enforce_invoice_financial_integrity ON public.invoices;
DROP TRIGGER IF EXISTS trg_01_validate_invoice_cross_business ON public.invoices;
DROP TRIGGER IF EXISTS trg_02_protect_tally_invoice_manual_edits ON public.invoices;
DROP TRIGGER IF EXISTS trg_03_enforce_invoice_financial_integrity ON public.invoices;
DROP TRIGGER IF EXISTS trg_04_prevent_invoice_delete ON public.invoices;

-- trg_01: Identity & Cross-Business Normalization/Validation (fires 1st alphabetically)
CREATE OR REPLACE FUNCTION public.validate_invoice_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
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
    -- Block arbitrary direct UPDATE of customer_id outside controlled sync/import RPCs
    IF NOT private.is_manual_edit_bypass_active('invoices_manual_edit', OLD.id) THEN
      RAISE EXCEPTION 'Invoice customer reassignment requires controlled sync or import RPC';
    END IF;

    IF EXISTS (SELECT 1 FROM public.payments p WHERE p.invoice_id = OLD.id AND NOT COALESCE(p.is_cancelled, false))
       OR EXISTS (
         SELECT 1 FROM public.payment_allocations pa
         JOIN public.payments p ON p.id = pa.payment_id
         WHERE pa.invoice_id = OLD.id AND NOT COALESCE(p.is_cancelled, false)
       )
       OR EXISTS (SELECT 1 FROM public.follow_ups f WHERE f.invoice_id = OLD.id AND f.customer_id <> NEW.customer_id) THEN
      RAISE EXCEPTION 'Cannot reassign customer on invoice % while active payments, allocations, or follow-ups depend on it', OLD.id;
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
    IF lower(COALESCE(NULLIF(TRIM(NEW.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Tally-sourced invoice cannot carry import_batch_id';
    END IF;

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

CREATE TRIGGER trg_01_validate_invoice_cross_business
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_invoice_cross_business();

-- trg_02: Tally Manual Edit & Provenance Protection (fires 2nd; NO raw service_role bypass!)
CREATE OR REPLACE FUNCTION public.protect_tally_invoice_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  IF private.is_manual_edit_bypass_active('invoices_manual_edit', OLD.id) THEN
    RETURN NEW;
  END IF;

  IF OLD.source = 'tally' THEN
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
  END IF;

  -- Payment/allocation RPCs using invoices_paid_amount cannot touch non-payment fields
  IF private.is_manual_edit_bypass_active('invoices_paid_amount', OLD.id) THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
       OR NEW.due_date IS DISTINCT FROM OLD.due_date
       OR NEW.due_date_status IS DISTINCT FROM OLD.due_date_status
       OR NEW.due_date_source IS DISTINCT FROM OLD.due_date_source
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.discount IS DISTINCT FROM OLD.discount
       OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
       OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.source IS DISTINCT FROM OLD.source
       OR NEW.external_id IS DISTINCT FROM OLD.external_id
       OR NEW.import_batch_id IS DISTINCT FROM OLD.import_batch_id
       OR NEW.source_hash IS DISTINCT FROM OLD.source_hash
       OR NEW.tally_cancelled IS DISTINCT FROM OLD.tally_cancelled
       OR NEW.manually_edited_after_sync IS DISTINCT FROM OLD.manually_edited_after_sync
       OR NEW.manually_edited_fields IS DISTINCT FROM OLD.manually_edited_fields
       OR NEW.field_sources IS DISTINCT FROM OLD.field_sources THEN
      RAISE EXCEPTION 'Payment bypass cannot modify non-payment fields on invoice %', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.invoice_number IS DISTINCT FROM OLD.invoice_number THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{invoice_number}', '"manual"'::jsonb);
    IF NOT ('invoice_number' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'invoice_number'); END IF;
  END IF;
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{customer_id}', '"manual"'::jsonb);
    IF NOT ('customer_id' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'customer_id'); END IF;
  END IF;
  IF NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{invoice_date}', '"manual"'::jsonb);
    IF NOT ('invoice_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'invoice_date'); END IF;
  END IF;
  IF NEW.due_date IS DISTINCT FROM OLD.due_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{due_date}', '"manual"'::jsonb);
    IF NOT ('due_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'due_date'); END IF;
    IF NEW.due_date IS NOT NULL THEN
      NEW.due_date_status := 'actual';
      NEW.due_date_source := 'manual';
    ELSE
      NEW.due_date_status := 'missing';
      NEW.due_date_source := 'manual';
    END IF;
  END IF;
  IF NEW.subtotal IS DISTINCT FROM OLD.subtotal THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{subtotal}', '"manual"'::jsonb);
    IF NOT ('subtotal' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'subtotal'); END IF;
  END IF;
  IF NEW.discount IS DISTINCT FROM OLD.discount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{discount}', '"manual"'::jsonb);
    IF NOT ('discount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'discount'); END IF;
  END IF;
  IF NEW.tax_amount IS DISTINCT FROM OLD.tax_amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{tax_amount}', '"manual"'::jsonb);
    IF NOT ('tax_amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'tax_amount'); END IF;
  END IF;
  IF NEW.total_amount IS DISTINCT FROM OLD.total_amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{total_amount}', '"manual"'::jsonb);
    IF NOT ('total_amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'total_amount'); END IF;
  END IF;
  IF NEW.description IS DISTINCT FROM OLD.description THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{description}', '"manual"'::jsonb);
    IF NOT ('description' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'description'); END IF;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{notes}', '"manual"'::jsonb);
    IF NOT ('notes' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'notes'); END IF;
  END IF;
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{status}', '"manual"'::jsonb);
    IF NOT ('status' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'status'); END IF;
  END IF;

  IF v_protected_changed AND OLD.source = 'tally' THEN
    NEW.manually_edited_after_sync := true;
  END IF;

  NEW.manually_edited_fields := v_edited;
  NEW.field_sources := v_sources;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_02_protect_tally_invoice_manual_edits
  BEFORE UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_invoice_manual_edits();

-- trg_03: Authoritative Final Financial Integrity Trigger (fires 3rd after normalization; NO raw service_role bypass!)
CREATE OR REPLACE FUNCTION public.enforce_invoice_financial_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_biz_today DATE;
  v_allow_draft BOOLEAN := false;
  v_expected_status TEXT;
BEGIN
  -- 1. Cancelled invoices are strictly immutable (applies to BOTH authenticated and service_role)
  IF TG_OP = 'UPDATE' AND OLD.status = 'cancelled' THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
       OR NEW.due_date IS DISTINCT FROM OLD.due_date
       OR NEW.due_date_status IS DISTINCT FROM OLD.due_date_status
       OR NEW.due_date_source IS DISTINCT FROM OLD.due_date_source
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.discount IS DISTINCT FROM OLD.discount
       OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
       OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
       OR NEW.paid_amount IS DISTINCT FROM OLD.paid_amount
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.source IS DISTINCT FROM OLD.source
       OR NEW.external_id IS DISTINCT FROM OLD.external_id
       OR NEW.import_batch_id IS DISTINCT FROM OLD.import_batch_id
       OR NEW.source_hash IS DISTINCT FROM OLD.source_hash
       OR NEW.tally_cancelled IS DISTINCT FROM OLD.tally_cancelled
       OR NEW.manually_edited_after_sync IS DISTINCT FROM OLD.manually_edited_after_sync
       OR NEW.manually_edited_fields IS DISTINCT FROM OLD.manually_edited_fields
       OR NEW.field_sources IS DISTINCT FROM OLD.field_sources THEN
      RAISE EXCEPTION 'Cancelled invoice % is strictly immutable and cannot be modified or reopened', OLD.id;
    END IF;
    RETURN NEW;
  END IF;

  -- 2. Validate finite & non-negative numeric amounts
  IF NEW.subtotal IS NULL OR NEW.discount IS NULL OR NEW.tax_amount IS NULL OR NEW.total_amount IS NULL
     OR NEW.subtotal = 'NaN'::numeric OR NEW.subtotal = 'Infinity'::numeric OR NEW.subtotal = '-Infinity'::numeric
     OR NEW.discount = 'NaN'::numeric OR NEW.discount = 'Infinity'::numeric OR NEW.discount = '-Infinity'::numeric
     OR NEW.tax_amount = 'NaN'::numeric OR NEW.tax_amount = 'Infinity'::numeric OR NEW.tax_amount = '-Infinity'::numeric
     OR NEW.total_amount = 'NaN'::numeric OR NEW.total_amount = 'Infinity'::numeric OR NEW.total_amount = '-Infinity'::numeric
     OR (NEW.paid_amount IS NOT NULL AND (NEW.paid_amount = 'NaN'::numeric OR NEW.paid_amount = 'Infinity'::numeric OR NEW.paid_amount = '-Infinity'::numeric)) THEN
    RAISE EXCEPTION 'Invoice financial values must be finite numbers';
  END IF;

  IF NEW.subtotal < 0 OR NEW.discount < 0 OR NEW.tax_amount < 0 OR NEW.total_amount < 0 OR COALESCE(NEW.paid_amount, 0) < 0 THEN
    RAISE EXCEPTION 'Invoice amounts cannot be negative';
  END IF;

  IF NEW.subtotal > 999999999999.99 OR NEW.discount > 999999999999.99
     OR NEW.tax_amount > 999999999999.99 OR NEW.total_amount > 999999999999.99
     OR COALESCE(NEW.paid_amount, 0) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice financial value exceeds maximum allowed numeric bounds';
  END IF;

  v_sub := pg_catalog.round(NEW.subtotal, 2);
  v_disc := pg_catalog.round(NEW.discount, 2);
  v_tax := pg_catalog.round(NEW.tax_amount, 2);
  v_tot := pg_catalog.round(NEW.total_amount, 2);
  v_paid := pg_catalog.round(COALESCE(NEW.paid_amount, 0), 2);

  NEW.subtotal := v_sub;
  NEW.discount := v_disc;
  NEW.tax_amount := v_tax;
  NEW.total_amount := v_tot;

  -- 3. Strict paid_amount lock (scoped ONLY to invoices_paid_amount)
  IF TG_OP = 'INSERT' THEN
    IF v_paid <> 0 AND NOT private.is_manual_edit_bypass_active('invoices_paid_amount', NEW.id) THEN
      RAISE EXCEPTION 'Direct invoice inserts cannot specify a non-zero paid_amount';
    END IF;
    NEW.paid_amount := v_paid;
  ELSE
    IF v_paid IS DISTINCT FROM pg_catalog.round(COALESCE(OLD.paid_amount, 0), 2)
       AND NOT private.is_manual_edit_bypass_active('invoices_paid_amount', OLD.id) THEN
      RAISE EXCEPTION 'Direct updates to invoice paid_amount are prohibited; use payment RPCs';
    END IF;
    NEW.paid_amount := v_paid;
  END IF;

  -- 4. Tally cancelled provenance consistency
  IF NEW.tally_cancelled THEN
    IF COALESCE(NEW.source, '') <> 'tally' OR NEW.status <> 'cancelled' THEN
      RAISE EXCEPTION 'tally_cancelled=true is only permitted for Tally invoices in cancelled status';
    END IF;
  END IF;

  -- 5. Safe cancellation enforcement (check paid_amount and active payments/allocations)
  IF NEW.status = 'cancelled' AND (TG_OP = 'INSERT' OR OLD.status <> 'cancelled') THEN
    IF v_paid > 0
       OR (TG_OP = 'UPDATE' AND (
         EXISTS (
           SELECT 1 FROM public.payment_allocations pa
           JOIN public.payments p ON p.id = pa.payment_id
           WHERE pa.invoice_id = OLD.id AND NOT COALESCE(p.is_cancelled, false)
         )
         OR EXISTS (
           SELECT 1 FROM public.payments p
           WHERE p.invoice_id = OLD.id AND NOT COALESCE(p.is_cancelled, false)
         )
       )) THEN
      RAISE EXCEPTION 'Cannot cancel invoice % with recorded payments or active allocations', NEW.id;
    END IF;
  END IF;

  -- 6. Arithmetic invariants
  IF v_disc > v_sub THEN
    RAISE EXCEPTION 'Invoice discount (%) cannot exceed subtotal (%)', v_disc, v_sub;
  END IF;

  IF pg_catalog.abs(pg_catalog.round(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
    RAISE EXCEPTION 'Invoice arithmetic mismatch: subtotal (%) - discount (%) + tax (%) != total (%)',
      v_sub, v_disc, v_tax, v_tot;
  END IF;

  IF v_tot < v_paid THEN
    RAISE EXCEPTION 'Invoice total_amount (%) cannot be less than already paid_amount (%)', v_tot, v_paid;
  END IF;

  -- 7. Deferred Draft Protection (cannot introduce or downgrade to 'draft')
  IF NEW.status = 'draft' THEN
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Draft invoice creation is currently disabled';
    ELSIF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'Active invoice cannot be downgraded to draft status';
    ELSIF v_paid > 0 OR COALESCE(NEW.source, '') IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Invoice with payments or Tally source cannot remain in draft status';
    ELSE
      v_allow_draft := true;
    END IF;
  END IF;

  -- 8. Authoritative S1 status validation in business-local timezone
  v_biz_today := private.business_local_date(NEW.business_id);
  v_expected_status := private.derive_invoice_status(
    v_tot,
    v_paid,
    NEW.due_date,
    NEW.due_date_status,
    (NEW.status = 'cancelled'),
    v_allow_draft,
    v_biz_today
  );

  IF NEW.status IS DISTINCT FROM v_expected_status THEN
    RAISE EXCEPTION 'Invalid invoice status % (expected canonical status % for paid=%, total=%, due_date=%, local_today=%)',
      NEW.status, v_expected_status, v_paid, v_tot, NEW.due_date, v_biz_today;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_03_enforce_invoice_financial_integrity
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_invoice_financial_integrity();

-- trg_04: Block direct invoice deletion (even by service_role) outside business cascade delete
CREATE OR REPLACE FUNCTION public.prevent_invoice_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF private.is_manual_edit_bypass_active('business_cascade_delete', OLD.business_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Direct deletion of invoice % is prohibited; use cancel_invoice instead', OLD.id;
END;
$$;

CREATE TRIGGER trg_04_prevent_invoice_delete
  BEFORE DELETE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_invoice_delete();

-- Harden payments, payment_allocations, and customers triggers (no raw service_role bypass on payment triggers; safe cascade deletes)
CREATE OR REPLACE FUNCTION public.protect_tally_payment_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  IF private.is_manual_edit_bypass_active('payments', OLD.id) THEN
    RETURN NEW;
  END IF;

  IF OLD.source = 'tally' THEN
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
  END IF;

  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{customer_id}', '"manual"'::jsonb);
    IF NOT ('customer_id' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'customer_id'); END IF;
  END IF;
  IF NEW.amount IS DISTINCT FROM OLD.amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{amount}', '"manual"'::jsonb);
    IF NOT ('amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'amount'); END IF;
  END IF;
  IF NEW.payment_date IS DISTINCT FROM OLD.payment_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{payment_date}', '"manual"'::jsonb);
    IF NOT ('payment_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'payment_date'); END IF;
  END IF;
  IF NEW.payment_method IS DISTINCT FROM OLD.payment_method THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{payment_method}', '"manual"'::jsonb);
    IF NOT ('payment_method' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'payment_method'); END IF;
  END IF;
  IF NEW.transaction_reference IS DISTINCT FROM OLD.transaction_reference THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{transaction_reference}', '"manual"'::jsonb);
    IF NOT ('transaction_reference' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'transaction_reference'); END IF;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{notes}', '"manual"'::jsonb);
    IF NOT ('notes' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'notes'); END IF;
  END IF;
  IF NEW.is_cancelled IS DISTINCT FROM OLD.is_cancelled THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{is_cancelled}', '"manual"'::jsonb);
    IF NOT ('is_cancelled' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'is_cancelled'); END IF;
  END IF;
  IF NEW.unallocated_amount IS DISTINCT FROM OLD.unallocated_amount OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{allocations}', '"manual"'::jsonb);
    IF NOT ('allocations' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'allocations'); END IF;
  END IF;

  IF v_protected_changed AND OLD.source = 'tally' THEN
    NEW.manually_edited_after_sync := true;
  END IF;

  NEW.manually_edited_fields := v_edited;
  NEW.field_sources := v_sources;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_tally_payment_allocation_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_payment_id UUID;
BEGIN
  IF TG_OP = 'DELETE' AND private.is_manual_edit_bypass_active('business_cascade_delete', OLD.business_id) THEN
    RETURN OLD;
  END IF;

  v_payment_id := COALESCE(NEW.payment_id, OLD.payment_id);

  IF private.is_manual_edit_bypass_active('payment_allocations', v_payment_id) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF v_payment_id IS NOT NULL AND (TG_OP IN ('UPDATE', 'DELETE') OR COALESCE(NEW.source, 'manual') <> 'tally') THEN
    PERFORM private.enter_manual_edit_bypass('payments', v_payment_id);
    BEGIN
      UPDATE public.payments
      SET manually_edited_after_sync = true,
          manually_edited_fields = CASE
            WHEN 'allocations' = ANY(COALESCE(manually_edited_fields, '{}'::TEXT[])) THEN COALESCE(manually_edited_fields, '{}'::TEXT[])
            ELSE array_append(COALESCE(manually_edited_fields, '{}'::TEXT[]), 'allocations')
          END,
          field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), '{allocations}', '"manual"'::jsonb)
      WHERE id = v_payment_id
        AND source = 'tally';
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_payment_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF private.is_manual_edit_bypass_active('business_cascade_delete', OLD.business_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Direct deletion of payment % is prohibited; reverse payment instead', OLD.id;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_payment_delete ON public.payments;
CREATE TRIGGER trg_prevent_payment_delete
  BEFORE DELETE ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_payment_delete();

CREATE OR REPLACE FUNCTION public.prevent_payment_allocation_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF private.is_manual_edit_bypass_active('business_cascade_delete', OLD.business_id)
     OR private.is_manual_edit_bypass_active('payment_allocations', OLD.payment_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Direct deletion of payment_allocation % is prohibited; reverse payment instead', OLD.id;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_payment_allocation_delete ON public.payment_allocations;
CREATE TRIGGER trg_prevent_payment_allocation_delete
  BEFORE DELETE ON public.payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_payment_allocation_delete();

-- Block manual deletion of Tally-originated customers (Decision 4)
CREATE OR REPLACE FUNCTION public.prevent_tally_customer_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF private.is_manual_edit_bypass_active('business_cascade_delete', OLD.business_id) THEN
    RETURN OLD;
  END IF;

  IF lower(COALESCE(NULLIF(TRIM(OLD.source), ''), 'manual')) IN ('tally', 'tally_agent') THEN
    RAISE EXCEPTION 'Tally-originated customer % cannot be deleted manually', OLD.id;
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_tally_customer_delete ON public.customers;
CREATE TRIGGER trg_prevent_tally_customer_delete
  BEFORE DELETE ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_tally_customer_delete();

-- Extend source_mappings ownership trigger across all 4 entity types
CREATE OR REPLACE FUNCTION public.validate_source_mapping_ownership()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn_business_id UUID;
  v_pay RECORD;
  v_inv RECORD;
  v_cust RECORD;
  v_ob RECORD;
BEGIN
  NEW.external_company_id := COALESCE(NULLIF(TRIM(NEW.external_company_id), ''), '');
  NEW.external_id := COALESCE(NULLIF(TRIM(NEW.external_id), ''), '');

  IF NEW.external_id = '' THEN
    RAISE EXCEPTION 'source_mappings.external_id cannot be empty';
  END IF;

  IF NEW.external_company_id = '' THEN
    RAISE EXCEPTION 'source_mappings.external_company_id cannot be empty';
  END IF;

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
  ELSIF NEW.entity_type = 'invoice' THEN
    SELECT id, business_id, source, external_id INTO v_inv
    FROM public.invoices
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_inv.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing invoice % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_inv.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally invoice % cannot be bound to Tally source_mappings', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_inv.external_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_inv.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for invoice %', NEW.internal_record_id;
    END IF;
  ELSIF NEW.entity_type = 'customer' THEN
    SELECT id, business_id, source, external_id INTO v_cust
    FROM public.customers
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_cust.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing customer % in source_mappings', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_cust.external_id), '') IS NOT NULL
       AND v_cust.source = 'tally'
       AND NULLIF(TRIM(v_cust.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for customer %', NEW.internal_record_id;
    END IF;
  ELSIF NEW.entity_type = 'opening_balance' THEN
    SELECT id, business_id, source, connection_id, external_company_id, external_id INTO v_ob
    FROM public.customer_opening_balances
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_ob.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing opening balance % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_ob.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally opening balance % cannot be bound to Tally source_mappings', NEW.internal_record_id;
    END IF;
    IF v_ob.connection_id IS NOT NULL AND v_ob.connection_id <> NEW.connection_id THEN
      RAISE EXCEPTION 'Conflicting connection_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_ob.external_company_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_ob.external_company_id), '') <> NEW.external_company_id THEN
      RAISE EXCEPTION 'Conflicting external_company_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_ob.external_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_ob.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Validate timezone & protect admin-only fields in business_settings
CREATE OR REPLACE FUNCTION public.enforce_business_settings_admin_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.timezone IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names t WHERE t.name = NEW.timezone
  ) THEN
    RAISE EXCEPTION 'Invalid business timezone: %', COALESCE(NEW.timezone, '<null>');
  END IF;

  IF public.is_service_role_request() OR public.user_is_business_admin(OLD.business_id) THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.invoice_prefix IS DISTINCT FROM OLD.invoice_prefix
     OR NEW.default_payment_terms_days IS DISTINCT FROM OLD.default_payment_terms_days
     OR NEW.default_tax_rate IS DISTINCT FROM OLD.default_tax_rate
     OR NEW.whatsapp_template IS DISTINCT FROM OLD.whatsapp_template
     OR NEW.signature_text IS DISTINCT FROM OLD.signature_text
     OR NEW.timezone IS DISTINCT FROM OLD.timezone THEN
    RAISE EXCEPTION 'Only business owners or admins may modify business settings';
  END IF;

  IF NEW.next_invoice_number IS NULL OR NEW.next_invoice_number < 1 THEN
    RAISE EXCEPTION 'Only business owners or admins may clear or invalidate next_invoice_number';
  END IF;

  IF OLD.next_invoice_number IS NOT NULL AND NEW.next_invoice_number < OLD.next_invoice_number THEN
    RAISE EXCEPTION 'Only business owners or admins may decrease next_invoice_number';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.initialize_business_settings_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  INSERT INTO public.business_settings (
    business_id,
    invoice_prefix,
    next_invoice_number,
    default_payment_terms_days,
    default_tax_rate,
    timezone,
    whatsapp_template,
    signature_text
  )
  VALUES (
    NEW.id,
    'INV-',
    private.compute_next_invoice_number(NEW.id, 'INV-'),
    30,
    18.00,
    'Asia/Kolkata',
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(NEW.name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(NEW.name), ''), 'Our Business'))
  )
  ON CONFLICT (business_id) DO NOTHING;

  RETURN NEW;
END;
$$;

-- Controlled Business Cascade Deletion (L1 already held by DELETE; locks L2..L10 upfront; topological 20-table cleanup)
CREATE OR REPLACE FUNCTION public.cascade_business_financial_cleanup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  -- Acquire monotonic locks L2..L10 upfront matching global lock order
  PERFORM 1 FROM public.integration_connections WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.business_settings WHERE business_id = OLD.id FOR UPDATE;
  PERFORM 1 FROM public.sync_field_conflicts WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.customers WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.source_mappings WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.payment_allocations WHERE business_id = OLD.id ORDER BY invoice_id, id FOR UPDATE;
  PERFORM 1 FROM public.invoices WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.reconciliation_issues WHERE business_id = OLD.id ORDER BY id FOR UPDATE;

  PERFORM private.enter_manual_edit_bypass('business_cascade_delete', OLD.id);
  BEGIN
    DELETE FROM public.tally_reprocessing_grants WHERE business_id = OLD.id;
    DELETE FROM public.tally_version_reset_logs WHERE business_id = OLD.id;
    DELETE FROM public.sync_field_conflicts WHERE business_id = OLD.id;
    DELETE FROM public.reconciliation_issues WHERE business_id = OLD.id;
    DELETE FROM public.sync_checkpoints WHERE business_id = OLD.id;
    DELETE FROM public.sync_logs WHERE business_id = OLD.id;
    DELETE FROM public.source_mappings WHERE business_id = OLD.id;
    DELETE FROM public.sync_agents WHERE business_id = OLD.id;
    DELETE FROM public.tally_pairing_codes WHERE business_id = OLD.id;
    DELETE FROM public.follow_ups WHERE business_id = OLD.id;
    DELETE FROM public.payment_allocations WHERE business_id = OLD.id;
    DELETE FROM public.payments WHERE business_id = OLD.id;
    DELETE FROM public.invoice_items
      WHERE invoice_id IN (SELECT id FROM public.invoices WHERE business_id = OLD.id);
    DELETE FROM public.invoices WHERE business_id = OLD.id;
    DELETE FROM public.customer_opening_balances WHERE business_id = OLD.id;
    DELETE FROM public.customers WHERE business_id = OLD.id;
    DELETE FROM public.import_batches WHERE business_id = OLD.id;
    DELETE FROM public.integration_connections WHERE business_id = OLD.id;
    DELETE FROM public.business_settings WHERE business_id = OLD.id;
    DELETE FROM public.business_members WHERE business_id = OLD.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('business_cascade_delete', OLD.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('business_cascade_delete', OLD.id);

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_cascade_business_financial_cleanup ON public.businesses;
CREATE TRIGGER trg_cascade_business_financial_cleanup
  BEFORE DELETE ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION public.cascade_business_financial_cleanup();

-- Harden search_path on remaining existing trigger functions
ALTER FUNCTION public.protect_business_owner_id() SET search_path = pg_catalog, public;
ALTER FUNCTION public.prevent_customer_business_reassignment() SET search_path = pg_catalog, public;
ALTER FUNCTION public.protect_tally_customer_manual_edits() SET search_path = pg_catalog, public, private;
ALTER FUNCTION public.protect_tally_opening_balance_manual_edits() SET search_path = pg_catalog, public, private;
ALTER FUNCTION public.validate_customer_source_and_batch() SET search_path = pg_catalog, public;
ALTER FUNCTION public.validate_opening_balance_cross_business() SET search_path = pg_catalog, public;
ALTER FUNCTION public.validate_payment_cross_business() SET search_path = pg_catalog, public;
ALTER FUNCTION public.validate_follow_up_cross_business() SET search_path = pg_catalog, public;
ALTER FUNCTION public.validate_payment_allocation_cross_business() SET search_path = pg_catalog, public;

-- ----------------------------------------------------------------------------
-- 6. Hardened Payment RPCs (L0..L10 Global Lock Order, Finite Bounds, S1, Invoices Bypass Fix)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_invoice_payment(
  p_invoice_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT,
  p_transaction_reference TEXT DEFAULT NULL::TEXT,
  p_notes TEXT DEFAULT NULL::TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_pre_customer_id UUID;
  v_invoice public.invoices%ROWTYPE;
  v_amt NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_payment_id UUID;
  v_biz_today DATE;
BEGIN
  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;

  IF p_amount IS NULL
     OR p_amount = 'NaN'::numeric
     OR p_amount = 'Infinity'::numeric
     OR p_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Payment amount must be a finite number';
  END IF;

  IF p_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Payment amount exceeds maximum allowed value';
  END IF;

  v_amt := pg_catalog.round(p_amount, 2);
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  SELECT business_id, customer_id INTO v_business_id, v_pre_customer_id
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

  -- L1 -> L5 -> L9 global lock order before any insert/update
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  PERFORM 1 FROM public.customers WHERE id = v_pre_customer_id FOR KEY SHARE;

  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_invoice.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Concurrent invoice customer reassignment; retry payment'
      USING ERRCODE = '40001';
  END IF;

  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment against a cancelled invoice';
  END IF;

  IF pg_catalog.round(v_invoice.paid_amount + v_amt, 2) > v_invoice.total_amount THEN
    RAISE EXCEPTION 'Payment of ₹% exceeds remaining balance of ₹%',
      v_amt, pg_catalog.round(v_invoice.total_amount - v_invoice.paid_amount, 2);
  END IF;

  v_new_paid := pg_catalog.round(v_invoice.paid_amount + v_amt, 2);
  v_biz_today := private.business_local_date(v_invoice.business_id);
  v_new_status := private.derive_invoice_status(
    v_invoice.total_amount,
    v_new_paid,
    v_invoice.due_date,
    v_invoice.due_date_status,
    false,
    false,
    v_biz_today
  );

  INSERT INTO public.payments (
    business_id, customer_id, invoice_id, amount, unallocated_amount,
    payment_date, payment_method, transaction_reference, notes, source
  ) VALUES (
    v_invoice.business_id, v_invoice.customer_id, v_invoice.id, v_amt, 0,
    p_payment_date,
    COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
    NULLIF(TRIM(p_transaction_reference), ''),
    NULLIF(TRIM(p_notes), ''),
    'manual'
  ) RETURNING id INTO v_payment_id;

  PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
  BEGIN
    INSERT INTO public.payment_allocations (
      business_id, payment_id, invoice_id, allocated_amount, source
    ) VALUES (
      v_invoice.business_id, v_payment_id, v_invoice.id, v_amt, 'manual'
    );
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

  PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_invoice.id);
  BEGIN
    UPDATE public.invoices
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = pg_catalog.now()
    WHERE id = v_invoice.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_invoice.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_invoice.id);

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_payment_with_allocations(
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE DEFAULT CURRENT_DATE,
  p_payment_method TEXT DEFAULT 'Other'::TEXT,
  p_transaction_reference TEXT DEFAULT NULL::TEXT,
  p_notes TEXT DEFAULT NULL::TEXT,
  p_source TEXT DEFAULT 'manual'::TEXT,
  p_external_id TEXT DEFAULT NULL::TEXT,
  p_import_batch_id UUID DEFAULT NULL::UUID,
  p_source_hash TEXT DEFAULT NULL::TEXT,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_connection_id UUID DEFAULT NULL::UUID,
  p_external_company_id TEXT DEFAULT NULL::TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pay_amount NUMERIC(14,2);
  v_source TEXT := lower(COALESCE(NULLIF(TRIM(p_source), ''), 'manual'));
  v_payment_id UUID;
  v_alloc JSONB;
  v_alloc_invoice_id UUID;
  v_raw_alloc_amt NUMERIC;
  v_alloc_amount NUMERIC(14,2);
  v_total_allocated NUMERIC(14,2) := 0;
  v_inv RECORD;
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
  v_existing RECORD;
  v_existing_found BOOLEAN := false;
  v_external_id TEXT;
  v_ext_company TEXT;
  v_lock_key TEXT;
  v_payment_method TEXT;
  v_tx_ref TEXT;
  v_notes TEXT;
  v_incoming_alloc_sig TEXT := '';
  v_existing_alloc_sig TEXT := '';
  v_batch_business_id UUID;
  v_conn_business_id UUID;
  v_biz_today DATE;
  v_alloc_ids UUID[];
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
    IF v_source IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally payment source requires server-side integration context';
    END IF;
  END IF;

  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;

  IF p_amount IS NULL
     OR p_amount = 'NaN'::numeric
     OR p_amount = 'Infinity'::numeric
     OR p_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Payment amount must be a finite number';
  END IF;

  IF p_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Payment amount exceeds maximum allowed value';
  END IF;

  v_pay_amount := pg_catalog.round(p_amount, 2);
  IF v_pay_amount IS NULL OR v_pay_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array';
  END IF;

  v_external_id := NULLIF(TRIM(p_external_id), '');
  v_ext_company := NULLIF(TRIM(p_external_company_id), '');
  v_payment_method := COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other');
  v_tx_ref := NULLIF(TRIM(p_transaction_reference), '');
  v_notes := NULLIF(TRIM(p_notes), '');

  IF v_source = 'tally' THEN
    IF p_connection_id IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a valid connection_id';
    END IF;
    IF v_ext_company IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a non-empty external_company_id';
    END IF;
  END IF;

  -- L0 -> L1 -> L2 -> L5 lock order before reading/locking L6/L9
  IF v_external_id IS NOT NULL THEN
    IF v_source = 'tally' THEN
      v_lock_key := p_business_id::text || '|tally|' || p_connection_id::text || '|' || v_ext_company || '|' || v_external_id;
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key));
    ELSIF v_source IN ('manual', 'excel', 'csv', 'tally_file') THEN
      v_lock_key := p_business_id::text || '|' || v_source || '|' || v_external_id;
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key));
    END IF;
  END IF;

  -- L1
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  -- L2
  IF p_connection_id IS NOT NULL THEN
    SELECT business_id INTO v_conn_business_id
    FROM public.integration_connections
    WHERE id = p_connection_id
    FOR KEY SHARE;
    IF NOT FOUND OR v_conn_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
    END IF;
  END IF;

  -- L5
  IF NOT EXISTS (
    SELECT 1 FROM public.customers c
    WHERE c.id = p_customer_id AND c.business_id = p_business_id
    FOR KEY SHARE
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

  -- L6: Idempotent duplicate check
  IF v_external_id IS NOT NULL THEN
    IF v_source = 'tally' THEN
      SELECT * INTO v_existing
      FROM public.payments p
      WHERE p.business_id = p_business_id
        AND p.source = 'tally'
        AND p.connection_id = p_connection_id
        AND COALESCE(NULLIF(TRIM(p.external_company_id), ''), '') = v_ext_company
        AND NULLIF(TRIM(p.external_id), '') = v_external_id
      FOR UPDATE;
        v_existing_found := FOUND;
    ELSIF v_source IN ('excel', 'csv', 'tally_file') THEN
      SELECT * INTO v_existing
      FROM public.payments p
      WHERE p.business_id = p_business_id
        AND p.source = v_source
        AND NULLIF(TRIM(p.external_id), '') = v_external_id
      FOR UPDATE;
      v_existing_found := FOUND;
    ELSIF v_source = 'manual' THEN
      SELECT * INTO v_existing
      FROM public.payments p
      WHERE p.business_id = p_business_id
        AND p.source = 'manual'
        AND NULLIF(TRIM(p.external_id), '') = v_external_id
      FOR UPDATE;
      v_existing_found := FOUND;
    END IF;

    IF v_existing_found THEN
      IF p_source_hash IS NULL THEN
        SELECT COALESCE(
          pg_catalog.string_agg(
            COALESCE(NULLIF(TRIM(a->>'invoice_id'), ''), '')
            || ':'
            || COALESCE(pg_catalog.round(NULLIF(TRIM(a->>'amount'), '')::NUMERIC, 2)::text, ''),
            ','
            ORDER BY COALESCE(NULLIF(TRIM(a->>'invoice_id'), ''), ''),
                     COALESCE(pg_catalog.round(NULLIF(TRIM(a->>'amount'), '')::NUMERIC, 2), 0)
          ),
          ''
        ) INTO v_incoming_alloc_sig
        FROM jsonb_array_elements(COALESCE(p_allocations, '[]'::jsonb)) AS a;

        SELECT COALESCE(
          pg_catalog.string_agg(
            pa.invoice_id::text || ':' || pg_catalog.round(pa.allocated_amount, 2)::text,
            ','
            ORDER BY pa.invoice_id::text, pg_catalog.round(pa.allocated_amount, 2)
          ),
          ''
        ) INTO v_existing_alloc_sig
        FROM public.payment_allocations pa
        WHERE pa.payment_id = v_existing.id;
      END IF;

      IF NOT v_existing.is_cancelled
         AND v_existing.customer_id = p_customer_id
         AND pg_catalog.round(v_existing.amount, 2) = v_pay_amount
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

  -- L6: insert payment row
  INSERT INTO public.payments (
    business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date,
    payment_method, transaction_reference, notes, source, external_id,
    import_batch_id, source_hash, connection_id, external_company_id
  ) VALUES (
    p_business_id, p_customer_id, v_single_invoice_id, v_pay_amount, v_pay_amount, p_payment_date,
    v_payment_method, v_tx_ref, v_notes, v_source, v_external_id,
    p_import_batch_id, p_source_hash, p_connection_id, v_ext_company
  ) RETURNING id INTO v_payment_id;

  IF v_alloc_count > 0 THEN
    -- Validate all allocation amounts & collect sorted distinct invoice_ids upfront for L9 lock
    FOR v_alloc IN SELECT value FROM jsonb_array_elements(p_allocations) AS value
    LOOP
      IF NULLIF(TRIM(v_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_alloc->>'amount'), '') IS NULL THEN
        RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
      END IF;
      v_raw_alloc_amt := (v_alloc->>'amount')::NUMERIC;
      IF v_raw_alloc_amt IS NULL
         OR v_raw_alloc_amt = 'NaN'::numeric
         OR v_raw_alloc_amt = 'Infinity'::numeric
         OR v_raw_alloc_amt = '-Infinity'::numeric
         OR v_raw_alloc_amt > 999999999999.99 THEN
        RAISE EXCEPTION 'Allocation amount must be a valid finite number';
      END IF;
      v_alloc_amount := pg_catalog.round(v_raw_alloc_amt, 2);
      IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
        RAISE EXCEPTION 'Allocation amount must be greater than zero';
      END IF;
      v_alloc_ids := array_append(v_alloc_ids, (v_alloc->>'invoice_id')::UUID);
    END LOOP;

    -- L9: lock all target invoices upfront in strict ORDER BY id ASC
    PERFORM 1 FROM public.invoices WHERE id = ANY(v_alloc_ids) ORDER BY id FOR UPDATE;

    v_biz_today := private.business_local_date(p_business_id);

    FOR v_alloc IN
      SELECT value
      FROM jsonb_array_elements(p_allocations) AS value
      ORDER BY (value->>'invoice_id')
    LOOP
      v_alloc_invoice_id := (v_alloc->>'invoice_id')::UUID;
      v_alloc_amount := pg_catalog.round((v_alloc->>'amount')::NUMERIC, 2);

      SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc_invoice_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice % not found', v_alloc_invoice_id;
      END IF;
      IF v_inv.business_id <> p_business_id OR v_inv.customer_id <> p_customer_id THEN
        RAISE EXCEPTION 'Cross-business or cross-customer allocation is not allowed';
      END IF;
      IF v_inv.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot allocate payment to cancelled invoice %', v_inv.invoice_number;
      END IF;

      v_remaining := pg_catalog.round(v_inv.total_amount - v_inv.paid_amount, 2);
      IF v_alloc_amount > v_remaining THEN
        RAISE EXCEPTION 'Allocation % exceeds remaining invoice balance % for %',
          v_alloc_amount, v_remaining, v_inv.invoice_number;
      END IF;

      v_total_allocated := pg_catalog.round(v_total_allocated + v_alloc_amount, 2);
      IF v_total_allocated > v_pay_amount THEN
        RAISE EXCEPTION 'Total allocations (%) exceed payment amount (%)', v_total_allocated, v_pay_amount;
      END IF;

      PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
      BEGIN
        INSERT INTO public.payment_allocations (
          business_id, payment_id, invoice_id, allocated_amount, source, external_allocation_id
        ) VALUES (
          p_business_id, v_payment_id, v_alloc_invoice_id, v_alloc_amount, v_source,
          NULLIF(TRIM(v_alloc->>'external_allocation_id'), '')
        );
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

      v_new_paid := pg_catalog.round(v_inv.paid_amount + v_alloc_amount, 2);
      v_new_status := private.derive_invoice_status(
        v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
      );

      PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
      BEGIN
        UPDATE public.invoices
        SET paid_amount = v_new_paid,
            status = v_new_status,
            updated_at = pg_catalog.now()
        WHERE id = v_alloc_invoice_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
    END LOOP;

    PERFORM private.enter_manual_edit_bypass('payments', v_payment_id);
    BEGIN
      UPDATE public.payments
      SET unallocated_amount = pg_catalog.round(v_pay_amount - v_total_allocated, 2)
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

CREATE OR REPLACE FUNCTION public.allocate_existing_payment(
  p_payment_id UUID,
  p_invoice_id UUID,
  p_amount NUMERIC
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_pre_customer_id UUID;
  v_pay RECORD;
  v_inv RECORD;
  v_alloc_amount NUMERIC(14,2);
  v_inv_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_new_unallocated NUMERIC(14,2);
  v_distinct_invoices INTEGER := 0;
  v_biz_today DATE;
BEGIN
  IF p_amount IS NULL
     OR p_amount = 'NaN'::numeric
     OR p_amount = 'Infinity'::numeric
     OR p_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Allocation amount must be a finite number';
  END IF;

  IF p_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Allocation amount exceeds maximum allowed value';
  END IF;

  v_alloc_amount := pg_catalog.round(p_amount, 2);
  IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
    RAISE EXCEPTION 'Allocation amount must be greater than zero';
  END IF;

  SELECT business_id, customer_id INTO v_business_id, v_pre_customer_id
  FROM public.payments
  WHERE id = p_payment_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L5 -> L6 -> L9
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  PERFORM 1 FROM public.customers WHERE id = v_pre_customer_id FOR KEY SHARE;

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  IF v_pay.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Concurrent payment customer reassignment; retry allocation' USING ERRCODE = '40001';
  END IF;
  IF v_pay.is_cancelled THEN
    RAISE EXCEPTION 'Cannot allocate a cancelled payment';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;
  IF v_inv.business_id <> v_pay.business_id OR v_inv.customer_id <> v_pay.customer_id THEN
    RAISE EXCEPTION 'Cross-business or cross-customer allocation is not allowed';
  END IF;
  IF v_inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate to cancelled invoice';
  END IF;

  IF v_alloc_amount > v_pay.unallocated_amount THEN
    RAISE EXCEPTION 'Allocation (%) exceeds unallocated balance (%)', v_alloc_amount, v_pay.unallocated_amount;
  END IF;

  v_inv_remaining := pg_catalog.round(v_inv.total_amount - v_inv.paid_amount, 2);
  IF v_alloc_amount > v_inv_remaining THEN
    RAISE EXCEPTION 'Allocation (%) exceeds invoice balance (%)', v_alloc_amount, v_inv_remaining;
  END IF;

  -- Do NOT bypass payment_allocations edit trigger so manual allocation marks Tally receipt edited
  INSERT INTO public.payment_allocations (
    business_id, payment_id, invoice_id, allocated_amount, source
  ) VALUES (
    v_pay.business_id, v_pay.id, v_inv.id, v_alloc_amount, 'manual'
  );

  v_new_paid := pg_catalog.round(v_inv.paid_amount + v_alloc_amount, 2);
  v_biz_today := private.business_local_date(v_inv.business_id);
  v_new_status := private.derive_invoice_status(
    v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
  );

  PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_inv.id);
  BEGIN
    UPDATE public.invoices
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = pg_catalog.now()
    WHERE id = v_inv.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);

  v_new_unallocated := pg_catalog.round(v_pay.unallocated_amount - v_alloc_amount, 2);

  SELECT COUNT(DISTINCT invoice_id) INTO v_distinct_invoices
  FROM public.payment_allocations
  WHERE payment_id = v_pay.id;

  PERFORM private.enter_manual_edit_bypass('payments', v_pay.id);
  BEGIN
    UPDATE public.payments
    SET unallocated_amount = v_new_unallocated,
        invoice_id = CASE
          WHEN v_distinct_invoices = 1 AND v_new_unallocated = 0 THEN v_inv.id
          WHEN v_distinct_invoices > 1 THEN NULL
          ELSE v_pay.invoice_id
        END,
        manually_edited_after_sync = CASE
          WHEN v_pay.source = 'tally' AND NOT public.is_service_role_request() THEN true
          ELSE v_pay.manually_edited_after_sync
        END
    WHERE id = v_pay.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payments', v_pay.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payments', v_pay.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_payment_with_allocations(p_payment_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
  v_allocated_sum NUMERIC(14,2) := 0;
  v_legacy_allocated NUMERIC(14,2);
  v_remaining_active_allocs NUMERIC(14,2);
  v_biz_today DATE;
BEGIN
  SELECT business_id INTO v_business_id
  FROM public.payments
  WHERE id = p_payment_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L6 -> L8 -> L9
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_pay.is_cancelled THEN
    RETURN;
  END IF;

  v_biz_today := private.business_local_date(v_pay.business_id);

  FOR v_alloc IN
    SELECT * FROM public.payment_allocations
    WHERE payment_id = p_payment_id
    ORDER BY invoice_id, id
    FOR UPDATE
  LOOP
    v_has_allocations := true;
    v_allocated_sum := pg_catalog.round(v_allocated_sum + v_alloc.allocated_amount, 2);
  END LOOP;

  IF v_has_allocations THEN
    IF pg_catalog.round(v_allocated_sum + COALESCE(v_pay.unallocated_amount, 0), 2) <> pg_catalog.round(v_pay.amount, 2) THEN
      RAISE EXCEPTION 'Accounting integrity error: payment % allocations (%) + unallocated (%) do not match amount (%)',
        p_payment_id, v_allocated_sum, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
    END IF;

    -- Lock all target invoices sorted ORDER BY id ASC
    PERFORM 1 FROM public.invoices
    WHERE id IN (SELECT DISTINCT invoice_id FROM public.payment_allocations WHERE payment_id = p_payment_id)
    ORDER BY id FOR UPDATE;

    FOR v_alloc IN
      SELECT * FROM public.payment_allocations
      WHERE payment_id = p_payment_id
      ORDER BY invoice_id, id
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

      v_new_paid := pg_catalog.round(v_inv.paid_amount - v_alloc.allocated_amount, 2);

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

      v_new_status := private.derive_invoice_status(
        v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
      );

      PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_inv.id);
      BEGIN
        UPDATE public.invoices
        SET paid_amount = v_new_paid,
            status = v_new_status,
            updated_at = pg_catalog.now()
        WHERE id = v_inv.id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
    END LOOP;
  ELSIF v_pay.invoice_id IS NOT NULL THEN
    IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
      RAISE EXCEPTION 'Accounting integrity error: legacy 1-to-1 payment % has non-zero unallocated_amount (%) without allocation rows',
        p_payment_id, v_pay.unallocated_amount;
    END IF;

    v_legacy_allocated := pg_catalog.round(v_pay.amount, 2);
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

    v_new_paid := pg_catalog.round(v_inv.paid_amount - v_legacy_allocated, 2);

    SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
    FROM public.payment_allocations pa
    JOIN public.payments p ON p.id = pa.payment_id
    WHERE pa.invoice_id = v_inv.id AND NOT p.is_cancelled;

    IF v_new_paid < v_remaining_active_allocs THEN
      RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
        v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
    END IF;

    v_new_status := private.derive_invoice_status(
      v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
    );

    PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_inv.id);
    BEGIN
      UPDATE public.invoices
      SET paid_amount = v_new_paid,
          status = v_new_status,
          updated_at = pg_catalog.now()
      WHERE id = v_inv.id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
  ELSE
    IF pg_catalog.round(COALESCE(v_pay.unallocated_amount, 0), 2) <> pg_catalog.round(v_pay.amount, 2) THEN
      RAISE EXCEPTION 'Accounting integrity error: unallocated payment % unallocated_amount (%) does not match amount (%)',
        p_payment_id, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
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

  PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
  BEGIN
    UPDATE public.payments
    SET is_cancelled = true,
        cancelled_at = COALESCE(cancelled_at, pg_catalog.now()),
        cancel_reason = COALESCE(cancel_reason, 'Reversed by user'),
        unallocated_amount = 0,
        invoice_id = NULL,
        manually_edited_after_sync = CASE
          WHEN source = 'tally' AND NOT public.is_service_role_request() THEN true
          ELSE manually_edited_after_sync
        END
    WHERE id = p_payment_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_payment RECORD;
  v_alloc_invoice_count INTEGER := 0;
  v_single_invoice_id UUID := NULL;
  v_was_cancelled BOOLEAN := false;
  v_inv RECORD;
BEGIN
  SELECT business_id INTO v_business_id
  FROM public.payments
  WHERE id = p_payment_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  v_was_cancelled := COALESCE(v_payment.is_cancelled, false);

  SELECT COUNT(DISTINCT invoice_id), MIN(invoice_id::text)::uuid
  INTO v_alloc_invoice_count, v_single_invoice_id
  FROM public.payment_allocations
  WHERE payment_id = p_payment_id;

  IF v_alloc_invoice_count = 0 THEN
    v_single_invoice_id := v_payment.invoice_id;
  ELSIF v_alloc_invoice_count > 1 THEN
    v_single_invoice_id := NULL;
  END IF;

  PERFORM public.reverse_payment_with_allocations(p_payment_id);

  IF v_single_invoice_id IS NOT NULL THEN
    SELECT id, paid_amount, status INTO v_inv
    FROM public.invoices
    WHERE id = v_single_invoice_id;

    RETURN jsonb_build_object(
      'reversed_payment_id', p_payment_id,
      'invoice_id', v_single_invoice_id,
      'new_paid_amount', COALESCE(v_inv.paid_amount, 0),
      'status', COALESCE(v_inv.status, 'cancelled'),
      'already_cancelled', v_was_cancelled
    );
  END IF;

  RETURN jsonb_build_object(
    'reversed_payment_id', p_payment_id,
    'invoice_id', NULL,
    'status', 'cancelled',
    'already_cancelled', v_was_cancelled
  );
END;
$$;

-- Fix sync_update_tally_receipt: L1->L2->L5->L6->L7->L8->L9 (unified old ∪ new invoice lock sort!), finite bounds, S1, invoices_paid_amount bypass
CREATE OR REPLACE FUNCTION public.sync_update_tally_receipt(
  p_payment_id UUID,
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT DEFAULT 'Other'::TEXT,
  p_transaction_reference TEXT DEFAULT NULL::TEXT,
  p_notes TEXT DEFAULT NULL::TEXT,
  p_is_cancelled BOOLEAN DEFAULT false,
  p_source_hash TEXT DEFAULT NULL::TEXT,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_connection_id UUID DEFAULT NULL::UUID,
  p_external_company_id TEXT DEFAULT NULL::TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_raw_pay_amount NUMERIC;
  v_pay_amount NUMERIC(14,2);
  v_pay RECORD;
  v_pre_pay_cust_id UUID;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_alloc JSONB;
  v_alloc_invoice_id UUID;
  v_raw_alloc_amt NUMERIC;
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
  v_biz_today DATE;
  v_all_lock_invoice_ids UUID[] := '{}'::UUID[];
  v_cust_lock_ids UUID[] := '{}'::UUID[];
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  v_ext_company := NULLIF(TRIM(p_external_company_id), '');
  IF p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Tally receipt sync requires a valid connection_id';
  END IF;
  IF v_ext_company IS NULL THEN
    RAISE EXCEPTION 'Tally receipt sync requires a non-empty external_company_id';
  END IF;

  -- L1 -> L2 -> L5
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT business_id INTO v_conn_business_id
  FROM public.integration_connections
  WHERE id = p_connection_id
  FOR KEY SHARE;

  IF NOT FOUND OR v_conn_business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
  END IF;

  SELECT customer_id INTO v_pre_pay_cust_id
  FROM public.payments
  WHERE id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_pre_pay_cust_id IS NOT NULL THEN v_cust_lock_ids := array_append(v_cust_lock_ids, v_pre_pay_cust_id); END IF;
  IF p_customer_id IS NOT NULL AND NOT (p_customer_id = ANY(v_cust_lock_ids)) THEN
    v_cust_lock_ids := array_append(v_cust_lock_ids, p_customer_id);
  END IF;
  IF array_length(v_cust_lock_ids, 1) > 0 THEN
    PERFORM 1 FROM public.customers WHERE id = ANY(v_cust_lock_ids) ORDER BY id FOR KEY SHARE;
  END IF;

  -- L6
  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_pay.customer_id IS DISTINCT FROM v_pre_pay_cust_id THEN
    RAISE EXCEPTION 'Concurrent payment customer change; retry receipt sync' USING ERRCODE = '40001';
  END IF;
  IF v_pay.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business payment update rejected';
  END IF;
  IF v_pay.source <> 'tally' THEN
    RAISE EXCEPTION 'Cannot update non-Tally payment % (source=%) via Tally receipt sync', p_payment_id, v_pay.source;
  END IF;

  -- L7
  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE business_id <> p_business_id),
    COUNT(DISTINCT (business_id::text || '|' || connection_id::text || '|' || COALESCE(NULLIF(TRIM(external_company_id), ''), '')))
  INTO v_mapping_count, v_cross_biz_mappings, v_distinct_targets
  FROM public.source_mappings
  WHERE entity_type = 'payment' AND internal_record_id = p_payment_id;

  IF v_cross_biz_mappings > 0 THEN
    RAISE EXCEPTION 'Cross-business source_mappings conflict for payment %', p_payment_id;
  END IF;
  IF v_mapping_count > 1 OR v_distinct_targets > 1 THEN
    RAISE EXCEPTION 'Ambiguous source_mappings conflict: payment % maps to multiple Tally connections or companies', p_payment_id;
  END IF;
  IF v_mapping_count = 0 THEN
    RAISE EXCEPTION 'Cannot verify Tally ownership for payment %: missing source_mappings record', p_payment_id;
  END IF;

  SELECT * INTO v_mapping
  FROM public.source_mappings
  WHERE entity_type = 'payment' AND internal_record_id = p_payment_id
  FOR UPDATE;

  IF v_mapping.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business source_mappings conflict for payment %', p_payment_id;
  END IF;
  IF v_mapping.connection_id <> p_connection_id THEN
    RAISE EXCEPTION 'Cross-connection payment update rejected: payment % belongs to connection % in source_mappings', p_payment_id, v_mapping.connection_id;
  END IF;
  IF COALESCE(NULLIF(TRIM(v_mapping.external_company_id), ''), '') <> v_ext_company THEN
    RAISE EXCEPTION 'Cross-company payment update rejected: payment % belongs to company % in source_mappings', p_payment_id, v_mapping.external_company_id;
  END IF;

  v_pay_ext_company := NULLIF(TRIM(v_pay.external_company_id), '');
  v_pay_ext_id := NULLIF(TRIM(v_pay.external_id), '');

  IF v_pay_ext_id IS NOT NULL AND COALESCE(NULLIF(TRIM(v_mapping.external_id), ''), '') <> v_pay_ext_id THEN
    RAISE EXCEPTION 'Conflicting external_id between payment % and source_mappings', p_payment_id;
  END IF;

  IF v_pay.connection_id IS NOT NULL OR v_pay_ext_company IS NOT NULL THEN
    IF v_pay.connection_id IS NULL OR v_pay.connection_id <> p_connection_id THEN
      RAISE EXCEPTION 'Cross-connection payment update rejected for payment %', p_payment_id;
    END IF;
    IF v_pay_ext_company IS NULL OR v_pay_ext_company <> v_ext_company THEN
      RAISE EXCEPTION 'Cross-company payment update rejected for payment %', p_payment_id;
    END IF;
  END IF;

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

  v_biz_today := private.business_local_date(p_business_id);

  BEGIN
    -- L8: Lock existing payment_allocations first
    IF NOT v_pay.is_cancelled THEN
      FOR v_alloc IN
        SELECT * FROM public.payment_allocations
        WHERE payment_id = p_payment_id
        ORDER BY invoice_id, id
        FOR UPDATE
      LOOP
        v_has_allocations := true;
        v_prior_allocated_sum := pg_catalog.round(v_prior_allocated_sum + v_alloc.allocated_amount, 2);
        v_all_lock_invoice_ids := array_append(v_all_lock_invoice_ids, v_alloc.invoice_id);
      END LOOP;

      IF NOT v_has_allocations AND v_pay.invoice_id IS NOT NULL THEN
        v_all_lock_invoice_ids := array_append(v_all_lock_invoice_ids, v_pay.invoice_id);
      END IF;
    END IF;

    -- Collect incoming allocation invoice_ids BEFORE locking L9 so ALL old ∪ new invoices lock sorted together
    IF NOT p_is_cancelled AND p_allocations IS NOT NULL AND jsonb_array_length(p_allocations) > 0 THEN
      FOR v_new_alloc IN SELECT value FROM jsonb_array_elements(p_allocations) AS value
      LOOP
        IF NULLIF(TRIM(v_new_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_new_alloc->>'amount'), '') IS NULL THEN
          RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
        END IF;
        v_raw_alloc_amt := (v_new_alloc->>'amount')::NUMERIC;
        IF v_raw_alloc_amt IS NULL
           OR v_raw_alloc_amt = 'NaN'::numeric
           OR v_raw_alloc_amt = 'Infinity'::numeric
           OR v_raw_alloc_amt = '-Infinity'::numeric
           OR v_raw_alloc_amt > 999999999999.99 THEN
          RAISE EXCEPTION 'Allocation amount must be a finite numeric value';
        END IF;
        v_alloc_invoice_id := (v_new_alloc->>'invoice_id')::UUID;
        v_all_lock_invoice_ids := array_append(v_all_lock_invoice_ids, v_alloc_invoice_id);
      END LOOP;
    END IF;

    -- L9: Single sorted FOR UPDATE lock acquisition across union of old and new invoices
    IF array_length(v_all_lock_invoice_ids, 1) > 0 THEN
      PERFORM 1 FROM public.invoices WHERE id = ANY(v_all_lock_invoice_ids) ORDER BY id FOR UPDATE;
    END IF;

    IF NOT v_pay.is_cancelled THEN
      IF v_has_allocations THEN
        IF pg_catalog.round(v_prior_allocated_sum + COALESCE(v_pay.unallocated_amount, 0), 2) <> pg_catalog.round(v_pay.amount, 2) THEN
          RAISE EXCEPTION 'Accounting integrity error: existing allocations (%) + unallocated (%) do not match payment amount (%)',
            v_prior_allocated_sum, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
        END IF;

        FOR v_alloc IN
          SELECT * FROM public.payment_allocations
          WHERE payment_id = p_payment_id
          ORDER BY invoice_id, id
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

          v_new_paid := pg_catalog.round(v_inv.paid_amount - v_alloc.allocated_amount, 2);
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

          v_new_status := private.derive_invoice_status(
            v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
          );

          PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_inv.id);
          BEGIN
            UPDATE public.invoices
            SET paid_amount = v_new_paid,
                status = v_new_status,
                updated_at = pg_catalog.now()
            WHERE id = v_inv.id;
          EXCEPTION WHEN OTHERS THEN
            PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
            RAISE;
          END;
          PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
        END LOOP;
      ELSIF v_pay.invoice_id IS NOT NULL THEN
        IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
          RAISE EXCEPTION 'Accounting integrity error: legacy 1-to-1 payment % has non-zero unallocated_amount (%)',
            p_payment_id, v_pay.unallocated_amount;
        END IF;

        v_legacy_allocated := pg_catalog.round(v_pay.amount, 2);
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

        v_new_paid := pg_catalog.round(v_inv.paid_amount - v_legacy_allocated, 2);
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

        v_new_status := private.derive_invoice_status(
          v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
        );

        PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_inv.id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = pg_catalog.now()
          WHERE id = v_inv.id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_inv.id);
      ELSE
        IF pg_catalog.round(COALESCE(v_pay.unallocated_amount, 0), 2) <> pg_catalog.round(v_pay.amount, 2) THEN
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
            cancelled_at = COALESCE(cancelled_at, pg_catalog.now()),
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

    v_raw_pay_amount := p_amount;
    IF v_raw_pay_amount IS NULL
       OR v_raw_pay_amount = 'NaN'::numeric
       OR v_raw_pay_amount = 'Infinity'::numeric
       OR v_raw_pay_amount = '-Infinity'::numeric
       OR v_raw_pay_amount > 999999999999.99 THEN
      RAISE EXCEPTION 'Updated receipt amount must be a valid finite number';
    END IF;

    v_pay_amount := pg_catalog.round(v_raw_pay_amount, 2);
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
        SELECT value FROM jsonb_array_elements(p_allocations) AS value ORDER BY (value->>'invoice_id')
      LOOP
        v_alloc_invoice_id := (v_new_alloc->>'invoice_id')::UUID;
        v_alloc_amount := pg_catalog.round((v_new_alloc->>'amount')::NUMERIC, 2);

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

        v_remaining := pg_catalog.round(v_inv.total_amount - v_inv.paid_amount, 2);
        IF v_alloc_amount > v_remaining THEN
          RAISE EXCEPTION 'Allocation (%) exceeds remaining balance (%) on %', v_alloc_amount, v_remaining, v_inv.invoice_number;
        END IF;

        v_total_allocated := pg_catalog.round(v_total_allocated + v_alloc_amount, 2);
        IF v_total_allocated > v_pay_amount THEN
          RAISE EXCEPTION 'Total allocations (%) exceed receipt amount (%)', v_total_allocated, v_pay_amount;
        END IF;

        PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
        BEGIN
          INSERT INTO public.payment_allocations (
            business_id, payment_id, invoice_id, allocated_amount, source, external_allocation_id
          ) VALUES (
            p_business_id, p_payment_id, v_alloc_invoice_id, v_alloc_amount, 'tally',
            NULLIF(TRIM(v_new_alloc->>'external_allocation_id'), '')
          );
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

        v_new_paid := pg_catalog.round(v_inv.paid_amount + v_alloc_amount, 2);
        v_new_status := private.derive_invoice_status(
          v_inv.total_amount, v_new_paid, v_inv.due_date, v_inv.due_date_status, false, false, v_biz_today
        );

        PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = pg_catalog.now()
          WHERE id = v_alloc_invoice_id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', v_alloc_invoice_id);
      END LOOP;

      PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
      BEGIN
        UPDATE public.payments
        SET unallocated_amount = pg_catalog.round(v_pay_amount - v_total_allocated, 2)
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
      'unallocated_amount', pg_catalog.round(v_pay_amount - v_total_allocated, 2)
    );
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', SQLERRM);
  END;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. Invoice, Conflict, Demo Seed & Import RPCs (L1->L3->L5->L9, S1, Hardened search_path)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ensure_business_settings(p_business_id UUID)
RETURNS public.business_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_name TEXT;
  v_settings public.business_settings%ROWTYPE;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_has_business_access(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_settings
  FROM public.business_settings
  WHERE business_id = p_business_id;

  IF FOUND THEN
    RETURN v_settings;
  END IF;

  SELECT name INTO v_business_name FROM public.businesses WHERE id = p_business_id;

  INSERT INTO public.business_settings (
    business_id, invoice_prefix, next_invoice_number, default_payment_terms_days,
    default_tax_rate, timezone, whatsapp_template, signature_text
  ) VALUES (
    p_business_id, 'INV-', private.compute_next_invoice_number(p_business_id, 'INV-'),
    30, 18.00, 'Asia/Kolkata',
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  ) ON CONFLICT (business_id) DO NOTHING;

  SELECT * INTO v_settings FROM public.business_settings WHERE business_id = p_business_id;
  RETURN v_settings;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_invoice_with_items(
  p_business_id UUID,
  p_customer_id UUID,
  p_invoice_number TEXT DEFAULT NULL,
  p_invoice_date DATE DEFAULT CURRENT_DATE,
  p_due_date DATE DEFAULT NULL,
  p_discount NUMERIC DEFAULT 0,
  p_notes TEXT DEFAULT NULL,
  p_items JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_name TEXT;
  v_cust_business_id UUID;
  v_settings public.business_settings%ROWTYPE;
  v_prefix TEXT;
  v_escaped_prefix TEXT;
  v_invoice_date DATE;
  v_due_date DATE;
  v_biz_today DATE;
  v_raw_discount NUMERIC;
  v_discount NUMERIC(14,2);
  v_subtotal NUMERIC(14,2) := 0;
  v_tax_amount NUMERIC(14,2) := 0;
  v_total_amount NUMERIC(14,2) := 0;
  v_item JSONB;
  v_item_desc TEXT;
  v_raw_qty NUMERIC;
  v_raw_price NUMERIC;
  v_raw_tax_rate NUMERIC;
  v_item_qty NUMERIC(10,2);
  v_item_price NUMERIC(14,2);
  v_item_tax_rate NUMERIC(5,2);
  v_raw_line_amount NUMERIC;
  v_raw_line_tax NUMERIC;
  v_line_amount NUMERIC(14,2);
  v_line_tax NUMERIC(14,2);
  v_first_desc TEXT := NULL;
  v_counter INTEGER;
  v_min_existing_next INTEGER;
  v_final_invoice_number TEXT;
  v_next_counter INTEGER;
  v_parsed_num_match TEXT[];
  v_parsed_num INTEGER;
  v_derived_status TEXT;
  v_inv public.invoices%ROWTYPE;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  -- L1 -> L3 -> L5 lock order before INSERT L9
  SELECT name INTO v_business_name FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one invoice line item is required';
  END IF;

  v_raw_discount := COALESCE(p_discount, 0);
  IF v_raw_discount = 'NaN'::numeric OR v_raw_discount = 'Infinity'::numeric OR v_raw_discount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Discount must be a finite numeric value';
  END IF;
  IF v_raw_discount < 0 THEN
    RAISE EXCEPTION 'Discount cannot be negative';
  END IF;
  IF v_raw_discount > 999999999999.99 THEN
    RAISE EXCEPTION 'Discount exceeds maximum allowed amount';
  END IF;
  v_discount := pg_catalog.round(v_raw_discount, 2);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) AS value
  LOOP
    IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each invoice line item must be a valid JSON object';
    END IF;
    v_item_desc := COALESCE(NULLIF(TRIM(v_item->>'description'), ''), 'Item');
    IF v_first_desc IS NULL THEN v_first_desc := v_item_desc; END IF;

    BEGIN
      v_raw_qty := NULLIF(TRIM(v_item->>'quantity'), '')::NUMERIC;
      v_raw_price := NULLIF(TRIM(v_item->>'unit_price'), '')::NUMERIC;
      v_raw_tax_rate := COALESCE(NULLIF(TRIM(v_item->>'tax_rate'), '')::NUMERIC, 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
      RAISE EXCEPTION 'Invalid numeric value in invoice line item';
    END;

    IF v_raw_qty IS NULL OR v_raw_qty = 'NaN'::numeric OR v_raw_qty = 'Infinity'::numeric OR v_raw_qty = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item quantity must be a finite numeric value';
    END IF;
    IF v_raw_price IS NULL OR v_raw_price = 'NaN'::numeric OR v_raw_price = 'Infinity'::numeric OR v_raw_price = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item unit price must be a finite numeric value';
    END IF;
    IF v_raw_tax_rate = 'NaN'::numeric OR v_raw_tax_rate = 'Infinity'::numeric OR v_raw_tax_rate = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item tax rate must be a finite numeric value';
    END IF;
    IF v_raw_qty <= 0 THEN RAISE EXCEPTION 'Line item quantity must be greater than zero'; END IF;
    IF v_raw_qty > 99999999.99 THEN RAISE EXCEPTION 'Line item quantity exceeds maximum allowed precision (99,999,999.99)'; END IF;
    IF v_raw_price < 0 THEN RAISE EXCEPTION 'Line item unit price cannot be negative'; END IF;
    IF v_raw_price > 999999999999.99 THEN RAISE EXCEPTION 'Line item unit price exceeds maximum allowed value'; END IF;
    IF v_raw_tax_rate < 0 OR v_raw_tax_rate > 100 THEN RAISE EXCEPTION 'Line item tax rate must be between 0 and 100'; END IF;

    v_item_qty := pg_catalog.round(v_raw_qty, 2);
    v_item_price := pg_catalog.round(v_raw_price, 2);
    v_item_tax_rate := pg_catalog.round(v_raw_tax_rate, 2);
    IF v_item_qty <= 0 THEN RAISE EXCEPTION 'Line item quantity must be greater than zero after rounding to 2 decimals'; END IF;

    v_raw_line_amount := pg_catalog.round(v_item_qty * v_item_price, 2);
    IF v_raw_line_amount > 999999999999.99 THEN RAISE EXCEPTION 'Line item amount exceeds maximum allowed numeric value'; END IF;
    v_line_amount := v_raw_line_amount;

    v_raw_line_tax := pg_catalog.round((v_line_amount * v_item_tax_rate) / 100.0, 2);
    IF (v_subtotal::numeric + v_line_amount) > 999999999999.99 OR (v_tax_amount::numeric + v_raw_line_tax) > 999999999999.99 THEN
      RAISE EXCEPTION 'Invoice subtotal or tax amount exceeds maximum allowed numeric value';
    END IF;
    v_line_tax := v_raw_line_tax;
    v_subtotal := pg_catalog.round(v_subtotal + v_line_amount, 2);
    v_tax_amount := pg_catalog.round(v_tax_amount + v_line_tax, 2);
  END LOOP;

  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_discount, v_subtotal;
  END IF;
  IF (v_subtotal::numeric - v_discount::numeric + v_tax_amount::numeric) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice total amount exceeds maximum allowed numeric value';
  END IF;
  v_total_amount := pg_catalog.round(v_subtotal - v_discount + v_tax_amount, 2);

  -- L3: business_settings FOR UPDATE
  INSERT INTO public.business_settings (
    business_id, invoice_prefix, next_invoice_number, default_payment_terms_days,
    default_tax_rate, timezone, whatsapp_template, signature_text
  ) VALUES (
    p_business_id, 'INV-', private.compute_next_invoice_number(p_business_id, 'INV-'),
    30, 18.00, 'Asia/Kolkata',
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  ) ON CONFLICT (business_id) DO NOTHING;

  SELECT * INTO v_settings
  FROM public.business_settings
  WHERE business_id = p_business_id
  FOR UPDATE;

  -- L5: customers FOR KEY SHARE
  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = p_customer_id
  FOR KEY SHARE;
  IF NOT FOUND OR v_cust_business_id <> p_business_id THEN
    RAISE EXCEPTION 'Customer does not belong to this business';
  END IF;

  v_biz_today := private.business_local_date(p_business_id);
  v_prefix := COALESCE(NULLIF(TRIM(v_settings.invoice_prefix), ''), 'INV-');
  v_escaped_prefix := pg_catalog.regexp_replace(v_prefix, '([.*+?^${}()|[\]\\])', '\\\1', 'g');
  v_invoice_date := COALESCE(p_invoice_date, v_biz_today);
  v_due_date := COALESCE(
    p_due_date,
    v_invoice_date + GREATEST(COALESCE(v_settings.default_payment_terms_days, 30), 0)
  );

  IF NULLIF(TRIM(p_invoice_number), '') IS NULL THEN
    v_min_existing_next := private.compute_next_invoice_number(p_business_id, v_prefix);
    v_counter := GREATEST(COALESCE(v_settings.next_invoice_number, 1001), v_min_existing_next, 1);
    WHILE EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.business_id = p_business_id
        AND lower(i.invoice_number) = lower(v_prefix || v_counter::text)
        AND i.status <> 'cancelled'
    ) LOOP
      v_counter := v_counter + 1;
    END LOOP;
    v_final_invoice_number := v_prefix || v_counter::text;
    v_next_counter := v_counter + 1;
  ELSE
    v_final_invoice_number := TRIM(p_invoice_number);
    v_next_counter := GREATEST(COALESCE(v_settings.next_invoice_number, 1001), 1);
    v_parsed_num_match := pg_catalog.regexp_match(v_final_invoice_number, '^' || v_escaped_prefix || '([0-9]{1,9})$', 'i');
    IF v_parsed_num_match IS NOT NULL THEN
      v_parsed_num := v_parsed_num_match[1]::INTEGER;
      IF v_parsed_num + 1 > v_next_counter THEN v_next_counter := v_parsed_num + 1; END IF;
    END IF;
  END IF;

  v_derived_status := private.derive_invoice_status(
    v_total_amount, 0.00, v_due_date, 'actual', false, false, v_biz_today
  );

  INSERT INTO public.invoices (
    business_id, customer_id, invoice_number, invoice_date, due_date, due_date_status, due_date_source,
    description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes, source
  ) VALUES (
    p_business_id, p_customer_id, v_final_invoice_number, v_invoice_date, v_due_date, 'actual', 'manual',
    COALESCE(v_first_desc, 'Invoice'), v_subtotal, v_discount, v_tax_amount, v_total_amount, 0.00,
    v_derived_status, NULLIF(TRIM(p_notes), ''), 'manual'
  ) RETURNING * INTO v_inv;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) AS value
  LOOP
    v_item_desc := COALESCE(NULLIF(TRIM(v_item->>'description'), ''), 'Item');
    v_item_qty := pg_catalog.round(NULLIF(TRIM(v_item->>'quantity'), '')::NUMERIC, 2);
    v_item_price := pg_catalog.round(NULLIF(TRIM(v_item->>'unit_price'), '')::NUMERIC, 2);
    v_item_tax_rate := pg_catalog.round(COALESCE(NULLIF(TRIM(v_item->>'tax_rate'), '')::NUMERIC, 0), 2);
    v_line_amount := pg_catalog.round(v_item_qty * v_item_price, 2);

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (v_inv.id, v_item_desc, v_item_qty, v_item_price, v_item_tax_rate, v_line_amount);
  END LOOP;

  UPDATE public.business_settings
  SET next_invoice_number = v_next_counter,
      updated_at = pg_catalog.now()
  WHERE business_id = p_business_id;

  RETURN jsonb_build_object(
    'invoice', to_jsonb(v_inv),
    'next_invoice_number', v_next_counter
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_invoice_details(
  p_invoice_id UUID,
  p_due_date DATE DEFAULT NULL,
  p_subtotal NUMERIC DEFAULT NULL,
  p_discount NUMERIC DEFAULT NULL,
  p_tax_amount NUMERIC DEFAULT NULL,
  p_description TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_inv public.invoices%ROWTYPE;
  v_updated public.invoices%ROWTYPE;
  v_raw_sub NUMERIC;
  v_raw_disc NUMERIC;
  v_raw_tax NUMERIC;
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_next_status TEXT;
  v_biz_today DATE;
BEGIN
  SELECT business_id INTO v_business_id FROM public.invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L9
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot edit a cancelled invoice';
  END IF;

  v_raw_sub := COALESCE(p_subtotal, v_inv.subtotal);
  v_raw_disc := COALESCE(p_discount, v_inv.discount);
  v_raw_tax := COALESCE(p_tax_amount, v_inv.tax_amount);

  IF v_raw_sub = 'NaN'::numeric OR v_raw_sub = 'Infinity'::numeric OR v_raw_sub = '-Infinity'::numeric
     OR v_raw_disc = 'NaN'::numeric OR v_raw_disc = 'Infinity'::numeric OR v_raw_disc = '-Infinity'::numeric
     OR v_raw_tax = 'NaN'::numeric OR v_raw_tax = 'Infinity'::numeric OR v_raw_tax = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Invoice financial values must be finite numbers';
  END IF;
  IF v_raw_sub < 0 OR v_raw_disc < 0 OR v_raw_tax < 0 THEN
    RAISE EXCEPTION 'Subtotal, discount, and tax_amount cannot be negative';
  END IF;
  IF v_raw_sub > 999999999999.99 OR v_raw_disc > 999999999999.99 OR v_raw_tax > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice financial amount exceeds maximum allowed numeric value';
  END IF;

  v_sub := pg_catalog.round(v_raw_sub, 2);
  v_disc := pg_catalog.round(v_raw_disc, 2);
  v_tax := pg_catalog.round(v_raw_tax, 2);
  IF v_disc > v_sub THEN
    RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_disc, v_sub;
  END IF;
  IF (v_sub::numeric - v_disc::numeric + v_tax::numeric) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice total amount exceeds maximum allowed numeric value';
  END IF;

  v_tot := pg_catalog.round(v_sub - v_disc + v_tax, 2);
  v_paid := pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2);
  IF v_tot < v_paid THEN
    RAISE EXCEPTION 'Invoice total (%) cannot be less than already paid amount (%)', v_tot, v_paid;
  END IF;

  IF p_due_date IS DISTINCT FROM v_inv.due_date THEN
    v_next_due_status := CASE WHEN p_due_date IS NOT NULL THEN 'actual' ELSE 'missing' END;
    v_next_due_source := CASE WHEN p_due_date IS NOT NULL THEN 'manual' ELSE 'missing' END;
  ELSE
    v_next_due_status := v_inv.due_date_status;
    v_next_due_source := v_inv.due_date_source;
  END IF;

  v_biz_today := private.business_local_date(v_inv.business_id);
  v_next_status := private.derive_invoice_status(
    v_tot, v_paid, p_due_date, v_next_due_status, false, (v_inv.status = 'draft' AND v_paid = 0), v_biz_today
  );

  UPDATE public.invoices
  SET due_date = p_due_date,
      subtotal = v_sub,
      discount = v_disc,
      tax_amount = v_tax,
      total_amount = v_tot,
      description = NULLIF(TRIM(p_description), ''),
      notes = NULLIF(TRIM(p_notes), ''),
      status = v_next_status,
      due_date_status = v_next_due_status,
      due_date_source = v_next_due_source,
      updated_at = pg_catalog.now()
  WHERE id = p_invoice_id
  RETURNING * INTO v_updated;

  RETURN to_jsonb(v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_invoice(p_invoice_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_inv public.invoices%ROWTYPE;
  v_updated public.invoices%ROWTYPE;
BEGIN
  SELECT business_id INTO v_business_id FROM public.invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L9
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RETURN to_jsonb(v_inv);
  END IF;

  IF COALESCE(v_inv.paid_amount, 0) > 0
     OR EXISTS (
       SELECT 1 FROM public.payment_allocations pa
       JOIN public.payments p ON p.id = pa.payment_id
       WHERE pa.invoice_id = p_invoice_id AND NOT COALESCE(p.is_cancelled, false)
     )
     OR EXISTS (
       SELECT 1 FROM public.payments p
       WHERE p.invoice_id = p_invoice_id AND NOT COALESCE(p.is_cancelled, false)
     ) THEN
    RAISE EXCEPTION 'Cannot cancel an invoice with existing recorded payments. Reverse payments first.';
  END IF;

  UPDATE public.invoices
  SET status = 'cancelled',
      updated_at = pg_catalog.now()
  WHERE id = p_invoice_id
  RETURNING * INTO v_updated;

  RETURN to_jsonb(v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.import_invoices_batch(
  p_business_id UUID,
  p_batch_id UUID DEFAULT NULL,
  p_source TEXT DEFAULT 'csv',
  p_duplicate_strategy TEXT DEFAULT 'skip',
  p_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_source TEXT;
  v_strategy TEXT;
  v_batch_business_id UUID;
  v_row JSONB;
  v_customer_id UUID;
  v_cust_business_id UUID;
  v_invoice_number TEXT;
  v_invoice_date DATE;
  v_due_date DATE;
  v_raw_sub NUMERIC;
  v_raw_disc NUMERIC;
  v_raw_tax NUMERIC;
  v_raw_tot NUMERIC;
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_desc TEXT;
  v_notes TEXT;
  v_external_id TEXT;
  v_existing public.invoices%ROWTYPE;
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_next_status TEXT;
  v_paid NUMERIC(14,2);
  v_successful INTEGER := 0;
  v_skipped INTEGER := 0;
  v_duplicate INTEGER := 0;
  v_counter INTEGER := 0;
  v_prefix TEXT := 'INV-';
  v_min_next INTEGER;
  v_biz_today DATE;
  v_customer_ids UUID[] := '{}'::UUID[];
  v_inv_nums TEXT[] := '{}'::TEXT[];
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  v_source := lower(COALESCE(NULLIF(TRIM(p_source), ''), 'csv'));
  IF v_source NOT IN ('manual', 'csv', 'excel', 'tally_file') THEN
    RAISE EXCEPTION 'Generic invoice import supports only manual, csv, excel, or tally_file sources (got %)', v_source;
  END IF;

  v_strategy := lower(COALESCE(NULLIF(TRIM(p_duplicate_strategy), ''), 'skip'));
  IF v_strategy NOT IN ('skip', 'update', 'create_new') THEN
    RAISE EXCEPTION 'Invalid duplicate strategy: %', v_strategy;
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_rows must be a JSON array';
  END IF;

  -- L1 -> L3 lock order
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  IF p_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id FROM public.import_batches WHERE id = p_batch_id;
    IF NOT FOUND OR v_batch_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Import batch % does not belong to business %', p_batch_id, p_business_id;
    END IF;
  END IF;

  SELECT COALESCE(NULLIF(TRIM(invoice_prefix), ''), 'INV-') INTO v_prefix
  FROM public.business_settings
  WHERE business_id = p_business_id
  FOR UPDATE;

  v_biz_today := private.business_local_date(p_business_id);

  -- Pre-collect customer IDs & normalized invoice numbers for sorted locking (L5 -> L9)
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows) AS value
  LOOP
    IF v_row IS NOT NULL AND jsonb_typeof(v_row) = 'object' THEN
      BEGIN
        IF NULLIF(TRIM(v_row->>'customer_id'), '') IS NOT NULL THEN
          v_customer_ids := array_append(v_customer_ids, (TRIM(v_row->>'customer_id'))::UUID);
        END IF;
      EXCEPTION WHEN invalid_text_representation THEN
        NULL;
      END;
      IF NULLIF(TRIM(v_row->>'invoice_number'), '') IS NOT NULL THEN
        v_inv_nums := array_append(v_inv_nums, lower(TRIM(v_row->>'invoice_number')));
      END IF;
    END IF;
  END LOOP;

  IF array_length(v_customer_ids, 1) > 0 THEN
    PERFORM 1 FROM public.customers WHERE id = ANY(v_customer_ids) ORDER BY id FOR KEY SHARE;
  END IF;

  IF array_length(v_inv_nums, 1) > 0 THEN
    PERFORM 1 FROM public.invoices
    WHERE business_id = p_business_id
      AND status <> 'cancelled'
      AND lower(invoice_number) = ANY(v_inv_nums)
    ORDER BY id FOR UPDATE;
  END IF;

  -- Deterministic sorted loop prevents cross-batch deadlocks
  FOR v_row IN
    SELECT value
    FROM jsonb_array_elements(p_rows) AS value
    ORDER BY lower(COALESCE(NULLIF(TRIM(value->>'invoice_number'), ''), ''))
  LOOP
    v_counter := v_counter + 1;
    IF v_row IS NULL OR jsonb_typeof(v_row) <> 'object' THEN
      RAISE EXCEPTION 'Row % must be a valid JSON object', v_counter;
    END IF;

    BEGIN
      v_customer_id := NULLIF(TRIM(v_row->>'customer_id'), '')::UUID;
      v_invoice_date := NULLIF(TRIM(v_row->>'invoice_date'), '')::DATE;
      v_due_date := NULLIF(TRIM(v_row->>'due_date'), '')::DATE;
      v_raw_sub := NULLIF(TRIM(v_row->>'subtotal'), '')::NUMERIC;
      v_raw_disc := COALESCE(NULLIF(TRIM(v_row->>'discount'), '')::NUMERIC, 0);
      v_raw_tax := COALESCE(NULLIF(TRIM(v_row->>'tax_amount'), '')::NUMERIC, 0);
      v_raw_tot := NULLIF(TRIM(v_row->>'total_amount'), '')::NUMERIC;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
      RAISE EXCEPTION 'Invalid field format at import row %', v_counter;
    END;

    v_invoice_number := NULLIF(TRIM(v_row->>'invoice_number'), '');
    v_desc := COALESCE(NULLIF(TRIM(v_row->>'description'), ''), 'Imported invoice');
    v_notes := NULLIF(TRIM(v_row->>'notes'), '');
    v_external_id := NULLIF(TRIM(v_row->>'external_id'), '');

    IF v_customer_id IS NULL OR v_invoice_number IS NULL OR v_invoice_date IS NULL OR v_due_date IS NULL THEN
      RAISE EXCEPTION 'Missing required invoice fields at import row %', v_counter;
    END IF;
    IF v_due_date < v_invoice_date THEN
      RAISE EXCEPTION 'Due date cannot precede invoice date for invoice %', v_invoice_number;
    END IF;

    SELECT business_id INTO v_cust_business_id FROM public.customers WHERE id = v_customer_id;
    IF NOT FOUND OR v_cust_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Customer does not belong to business for invoice %', v_invoice_number;
    END IF;

    IF v_raw_tot IS NULL
       OR v_raw_tot = 'NaN'::numeric OR v_raw_tot = 'Infinity'::numeric OR v_raw_tot = '-Infinity'::numeric
       OR v_raw_disc = 'NaN'::numeric OR v_raw_disc = 'Infinity'::numeric OR v_raw_disc = '-Infinity'::numeric
       OR v_raw_tax = 'NaN'::numeric OR v_raw_tax = 'Infinity'::numeric OR v_raw_tax = '-Infinity'::numeric
       OR (v_raw_sub IS NOT NULL AND (v_raw_sub = 'NaN'::numeric OR v_raw_sub = 'Infinity'::numeric OR v_raw_sub = '-Infinity'::numeric)) THEN
      RAISE EXCEPTION 'Non-finite numeric value for invoice %', v_invoice_number;
    END IF;
    IF v_raw_tot <= 0 OR v_raw_disc < 0 OR v_raw_tax < 0 THEN
      RAISE EXCEPTION 'Invalid negative or zero invoice amount for invoice %', v_invoice_number;
    END IF;
    IF v_raw_tot > 999999999999.99 OR v_raw_disc > 999999999999.99 OR v_raw_tax > 999999999999.99 THEN
      RAISE EXCEPTION 'Invoice amount exceeds maximum precision for invoice %', v_invoice_number;
    END IF;

    v_tot := pg_catalog.round(v_raw_tot, 2);
    v_disc := pg_catalog.round(v_raw_disc, 2);
    v_tax := pg_catalog.round(v_raw_tax, 2);

    IF v_raw_sub IS NULL THEN
      IF (v_tot - v_tax + v_disc) < 0 THEN
        RAISE EXCEPTION 'Tax amount (%) exceeds total (%) plus discount (%) for invoice %', v_tax, v_tot, v_disc, v_invoice_number;
      END IF;
      IF (v_tot::numeric - v_tax::numeric + v_disc::numeric) > 999999999999.99 THEN
        RAISE EXCEPTION 'Derived subtotal exceeds maximum precision for invoice %', v_invoice_number;
      END IF;
      v_sub := pg_catalog.round(v_tot - v_tax + v_disc, 2);
    ELSE
      IF v_raw_sub < 0 OR v_raw_sub > 999999999999.99 THEN
        RAISE EXCEPTION 'Invalid subtotal for invoice %', v_invoice_number;
      END IF;
      v_sub := pg_catalog.round(v_raw_sub, 2);
    END IF;

    IF v_disc > v_sub THEN
      RAISE EXCEPTION 'Discount (%) cannot exceed subtotal (%) for invoice %', v_disc, v_sub, v_invoice_number;
    END IF;
    IF pg_catalog.abs(pg_catalog.round(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
      RAISE EXCEPTION 'Financial mismatch on invoice %: subtotal (%) - discount (%) + tax (%) != total (%)',
        v_invoice_number, v_sub, v_disc, v_tax, v_tot;
    END IF;

    SELECT * INTO v_existing
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_invoice_number)
      AND status <> 'cancelled'
    FOR UPDATE;

    IF FOUND THEN
      v_duplicate := v_duplicate + 1;
      IF v_strategy = 'skip' THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      ELSIF v_strategy = 'create_new' THEN
        RAISE EXCEPTION 'Duplicate invoice numbers cannot be created twice in the same business (%)', v_invoice_number;
      END IF;

      IF v_existing.source = 'tally' THEN
        RAISE EXCEPTION 'Cannot overwrite Tally-originated invoice % via spreadsheet import', v_invoice_number;
      END IF;

      v_paid := pg_catalog.round(COALESCE(v_existing.paid_amount, 0), 2);
      IF v_tot < v_paid THEN
        RAISE EXCEPTION 'Cannot update % total (%) below already paid amount (%)', v_invoice_number, v_tot, v_paid;
      END IF;

      IF v_due_date IS DISTINCT FROM v_existing.due_date THEN
        v_next_due_status := 'actual';
        v_next_due_source := v_source;
      ELSE
        v_next_due_status := v_existing.due_date_status;
        v_next_due_source := v_existing.due_date_source;
      END IF;

      v_next_status := private.derive_invoice_status(
        v_tot, v_paid, v_due_date, v_next_due_status, false, (v_existing.status = 'draft' AND v_paid = 0), v_biz_today
      );

      PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_existing.id);
      BEGIN
        UPDATE public.invoices
        SET customer_id = v_customer_id,
            invoice_date = v_invoice_date,
            due_date = v_due_date,
            description = v_desc,
            subtotal = v_sub,
            discount = v_disc,
            tax_amount = v_tax,
            total_amount = v_tot,
            notes = v_notes,
            status = v_next_status,
            due_date_status = v_next_due_status,
            due_date_source = v_next_due_source,
            updated_at = pg_catalog.now()
        WHERE id = v_existing.id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_existing.id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_existing.id);

      v_successful := v_successful + 1;
    ELSE
      v_next_status := private.derive_invoice_status(
        v_tot, 0.00, v_due_date, 'actual', false, false, v_biz_today
      );

      INSERT INTO public.invoices (
        business_id, customer_id, invoice_number, invoice_date, due_date, due_date_status, due_date_source,
        description, subtotal, discount, tax_amount, total_amount, paid_amount,
        status, notes, source, external_id, import_batch_id
      ) VALUES (
        p_business_id, v_customer_id, v_invoice_number, v_invoice_date, v_due_date, 'actual', v_source,
        v_desc, v_sub, v_disc, v_tax, v_tot, 0.00,
        v_next_status, v_notes, v_source, v_external_id, p_batch_id
      );

      v_successful := v_successful + 1;
    END IF;
  END LOOP;

  IF v_prefix IS NOT NULL THEN
    v_min_next := private.compute_next_invoice_number(p_business_id, v_prefix);
    UPDATE public.business_settings
    SET next_invoice_number = GREATEST(COALESCE(next_invoice_number, 1001), v_min_next),
        updated_at = pg_catalog.now()
    WHERE business_id = p_business_id;
  END IF;

  RETURN jsonb_build_object(
    'successful_count', v_successful,
    'skipped_count', v_skipped,
    'duplicate_count', v_duplicate
  );
END;
$$;

-- Fix seed_demo_business_data: S1 status (INV-1002 = partially_paid), invoices_paid_amount bypass, L1->L3
CREATE OR REPLACE FUNCTION public.seed_demo_business_data(p_business_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  c1_id UUID;
  c2_id UUID;
  c3_id UUID;
  c4_id UUID;
  inv1_id UUID;
  inv1_cust_id UUID;
  inv2_id UUID;
  inv2_cust_id UUID;
  inv3_id UUID;
  inv4_id UUID;
  inv5_id UUID;
  pay2_id UUID;
  pay4_id UUID;
  v_business_name TEXT;
  v_prefix TEXT := 'INV-';
  v_next_num INTEGER := 1006;
  v_biz_today DATE;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  SELECT name INTO v_business_name FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  INSERT INTO public.business_settings (
    business_id, invoice_prefix, next_invoice_number, default_payment_terms_days,
    default_tax_rate, timezone, whatsapp_template, signature_text
  ) VALUES (
    p_business_id, 'INV-', private.compute_next_invoice_number(p_business_id, 'INV-'),
    30, 18.00, 'Asia/Kolkata',
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  ) ON CONFLICT (business_id) DO NOTHING;

  PERFORM 1 FROM public.business_settings WHERE business_id = p_business_id FOR UPDATE;
  v_biz_today := private.business_local_date(p_business_id);

  SELECT id INTO c1_id FROM public.customers WHERE business_id = p_business_id AND lower(name) = lower('Rajesh Sharma') AND phone = '9820123456' LIMIT 1;
  IF c1_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Rajesh Sharma', 'Sharma Electricals & Hardware', '9820123456', 'rajesh@sharmaelect.in', 'Shop 14, APMC Market, Vashi, Navi Mumbai, MH 400703', '27AABCS1429B1Z8', 250000.00, 30)
    RETURNING id INTO c1_id;
  END IF;

  SELECT id INTO c2_id FROM public.customers WHERE business_id = p_business_id AND lower(name) = lower('Vikram Mehta') AND phone = '9811234567' LIMIT 1;
  IF c2_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Vikram Mehta', 'Mehta Spares & Tools', '9811234567', 'sales@mehtatools.com', 'Plot 88, Okhla Industrial Area Phase 2, New Delhi 110020', '07AACCM9210K1ZZ', 150000.00, 15)
    RETURNING id INTO c2_id;
  END IF;

  SELECT id INTO c3_id FROM public.customers WHERE business_id = p_business_id AND lower(name) = lower('Anita Patel') AND phone = '9879123456' LIMIT 1;
  IF c3_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Anita Patel', 'Patel Polymers & Packaging', '9879123456', 'anita.patel@patelpoly.co.in', 'GIDC Estate, Phase 3, Vatva, Ahmedabad, GJ 382445', '24AAACP4920E1ZP', 300000.00, 45)
    RETURNING id INTO c3_id;
  END IF;

  SELECT id INTO c4_id FROM public.customers WHERE business_id = p_business_id AND lower(name) = lower('Suresh Reddy') AND phone = '9440123456' LIMIT 1;
  IF c4_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Suresh Reddy', 'Sri Balaji Agro Enterprises', '9440123456', 'suresh@balajiagro.in', 'Door 4-12, Main Road, Guntur, AP 522001', '37AABCS7712M1Z4', 100000.00, 30)
    RETURNING id INTO c4_id;
  END IF;

  -- INV-1001
  SELECT id, customer_id INTO inv1_id, inv1_cust_id FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1001' AND status <> 'cancelled' LIMIT 1;
  IF inv1_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c1_id, 'INV-1001', v_biz_today - 65, v_biz_today - 35, 'Supply of Industrial Copper Wires & PVC Conduits', 120000.00, 0.00, 21600.00, 141600.00, 0.00, 'overdue', 'Order ref #PO-9921')
    RETURNING id INTO inv1_id;
    inv1_cust_id := c1_id;
    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv1_id, 'Heavy Duty Copper Cables 4 sq mm (100m roll)', 20, 4000.00, 18.00, 80000.00),
           (inv1_id, 'Rigid PVC Electrical Conduits 25mm', 400, 100.00, 18.00, 40000.00);
  END IF;

  -- INV-1002: S1 canonical status = 'partially_paid' (past due_date remains surfaced by UI/aging)
  SELECT id, customer_id INTO inv2_id, inv2_cust_id FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1002' AND status <> 'cancelled' LIMIT 1;
  IF inv2_id IS NULL THEN
    inv2_id := pg_catalog.gen_random_uuid();
    inv2_cust_id := c2_id;
    PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', inv2_id);
    BEGIN
      INSERT INTO public.invoices (id, business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
      VALUES (inv2_id, p_business_id, c2_id, 'INV-1002', v_biz_today - 30, v_biz_today - 15, 'Precision Carbide Cutting Tools batch #44', 75000.00, 5000.00, 13500.00, 83500.00, 30000.00, 'partially_paid', 'Customer promised balance by end of week');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', inv2_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', inv2_id);

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv2_id, 'Carbide End Mills 10mm (Pack of 5)', 15, 5000.00, 18.00, 75000.00);

    INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, transaction_reference, notes, source)
    VALUES (p_business_id, c2_id, inv2_id, 30000.00, 0.00, v_biz_today - 10, 'UPI', 'UPI/319208472910', 'First installment via PhonePe', 'manual')
    RETURNING id INTO pay2_id;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', pay2_id);
    BEGIN
      INSERT INTO public.payment_allocations (business_id, payment_id, invoice_id, allocated_amount, source)
      VALUES (p_business_id, pay2_id, inv2_id, 30000.00, 'manual');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', pay2_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', pay2_id);
  END IF;

  -- INV-1003
  SELECT id INTO inv3_id FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1003' AND status <> 'cancelled' LIMIT 1;
  IF inv3_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c3_id, 'INV-1003', v_biz_today - 25, v_biz_today + 5, 'HDPE Granules Grade B & Masterbatch', 180000.00, 0.00, 32400.00, 212400.00, 0.00, 'unpaid', 'Dispatched via VRL Logistics')
    RETURNING id INTO inv3_id;
    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv3_id, 'Virgin HDPE Blow Molding Granules (MT)', 2, 90000.00, 18.00, 180000.00);
  END IF;

  -- INV-1004
  SELECT id INTO inv4_id FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1004' AND status <> 'cancelled' LIMIT 1;
  IF inv4_id IS NULL THEN
    inv4_id := pg_catalog.gen_random_uuid();
    PERFORM private.enter_manual_edit_bypass('invoices_paid_amount', inv4_id);
    BEGIN
      INSERT INTO public.invoices (id, business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
      VALUES (inv4_id, p_business_id, c4_id, 'INV-1004', v_biz_today - 40, v_biz_today - 10, 'Agricultural Drip Irrigation Piping System', 50000.00, 2000.00, 9000.00, 57000.00, 57000.00, 'paid', 'Settled in full on delivery');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', inv4_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_paid_amount', inv4_id);

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv4_id, '16mm Inline Drip Laterals (500m)', 8, 6250.00, 18.00, 50000.00);

    INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, transaction_reference, notes, source)
    VALUES (p_business_id, c4_id, inv4_id, 57000.00, 0.00, v_biz_today - 8, 'Bank Transfer', 'NEFT-HDFC000129-9941', 'Full payment received into Current A/c', 'manual')
    RETURNING id INTO pay4_id;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', pay4_id);
    BEGIN
      INSERT INTO public.payment_allocations (business_id, payment_id, invoice_id, allocated_amount, source)
      VALUES (p_business_id, pay4_id, inv4_id, 57000.00, 'manual');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);
  END IF;

  -- INV-1005
  SELECT id INTO inv5_id FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1005' AND status <> 'cancelled' LIMIT 1;
  IF inv5_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c1_id, 'INV-1005', v_biz_today - 15, v_biz_today, 'Modular Switches & Distribution Boards', 64000.00, 0.00, 11520.00, 75520.00, 0.00, 'unpaid', 'Consignment delivered')
    RETURNING id INTO inv5_id;
    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv5_id, '16A Modular Switch Set', 160, 400.00, 18.00, 64000.00);
  END IF;

  IF inv1_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.follow_ups WHERE business_id = p_business_id AND invoice_id = inv1_id) THEN
    INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
    VALUES (p_business_id, inv1_cust_id, inv1_id, v_biz_today - 2, 'whatsapp',
      'Hello Rajesh Sharma, friendly reminder regarding invoice INV-1001 for ₹1,41,600.00. Overdue by 33 days.',
      'Rajesh mentioned accountant was out of town, promised payment by Thursday.', 'promised_payment', v_biz_today + 2);
  END IF;

  IF inv2_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.follow_ups WHERE business_id = p_business_id AND invoice_id = inv2_id) THEN
    INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
    VALUES (p_business_id, inv2_cust_id, inv2_id, v_biz_today - 4, 'call',
      'Follow up call regarding remaining balance on INV-1002 (₹53,500.00).',
      'Owner confirmed ₹30k paid, balance of ₹53.5k will be cleared this week.', 'promised_payment', v_biz_today + 3);
  END IF;

  SELECT COALESCE(NULLIF(TRIM(invoice_prefix), ''), 'INV-') INTO v_prefix FROM public.business_settings WHERE business_id = p_business_id;
  v_next_num := private.compute_next_invoice_number(p_business_id, v_prefix);
  UPDATE public.business_settings
  SET next_invoice_number = GREATEST(COALESCE(next_invoice_number, 1001), v_next_num),
      updated_at = pg_catalog.now()
  WHERE business_id = p_business_id;
END;
$$;

-- Fix resolve_sync_field_conflict: L1->L4->L5/L9, reject cancelled invoices, maintain arithmetic consistency
CREATE OR REPLACE FUNCTION public.resolve_sync_field_conflict(
  p_conflict_id UUID,
  p_decision TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_conf RECORD;
  v_inv RECORD;
  v_new_total NUMERIC(14,2);
  v_new_sub NUMERIC(14,2);
  v_new_date DATE;
  v_next_due_date DATE;
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_next_status TEXT;
  v_parts TEXT[];
  v_op_main TEXT[];
  v_op_amt NUMERIC(14,2);
  v_op_dir TEXT;
  v_op_date DATE;
  v_biz_today DATE;
BEGIN
  IF p_decision NOT IN ('accepted_tally', 'kept_manual', 'dismissed') THEN
    RAISE EXCEPTION 'Invalid conflict resolution decision';
  END IF;

  SELECT business_id INTO v_business_id FROM public.sync_field_conflicts WHERE id = p_conflict_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(v_business_id) THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  -- L1 -> L4
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_conf FROM public.sync_field_conflicts WHERE id = p_conflict_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  IF v_conf.status <> 'pending' THEN
    RAISE EXCEPTION 'Conflict is already resolved';
  END IF;

  IF p_decision = 'accepted_tally' THEN
    IF v_conf.entity_type = 'customer' THEN
      PERFORM private.enter_manual_edit_bypass('customers', v_conf.internal_record_id);
      BEGIN
        UPDATE public.customers
        SET
          name = CASE WHEN v_conf.field_name = 'name' THEN COALESCE(NULLIF(v_conf.incoming_value, ''), name) ELSE name END,
          company_name = CASE WHEN v_conf.field_name = 'company_name' THEN NULLIF(v_conf.incoming_value, '') ELSE company_name END,
          phone = CASE WHEN v_conf.field_name = 'phone' THEN COALESCE(v_conf.incoming_value, '') ELSE phone END,
          email = CASE WHEN v_conf.field_name = 'email' THEN NULLIF(v_conf.incoming_value, '') ELSE email END,
          billing_address = CASE WHEN v_conf.field_name = 'billing_address' THEN NULLIF(v_conf.incoming_value, '') ELSE billing_address END,
          gstin = CASE WHEN v_conf.field_name = 'gstin' THEN NULLIF(upper(v_conf.incoming_value), '') ELSE gstin END,
          notes = CASE WHEN v_conf.field_name = 'notes' THEN NULLIF(v_conf.incoming_value, '') ELSE notes END,
          manually_edited_fields = array_remove(manually_edited_fields, v_conf.field_name),
          field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), ARRAY[v_conf.field_name], '"tally"'::jsonb),
          updated_at = pg_catalog.now()
        WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('customers', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('customers', v_conf.internal_record_id);

    ELSIF v_conf.entity_type = 'invoice' THEN
      SELECT * INTO v_inv
      FROM public.invoices
      WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Linked invoice not found';
      END IF;
      IF v_inv.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cancelled invoice % is immutable; cannot apply conflict change', v_inv.invoice_number;
      END IF;

      v_biz_today := private.business_local_date(v_conf.business_id);
      v_new_total := v_inv.total_amount;
      v_new_sub := v_inv.subtotal;

      IF v_conf.field_name = 'total_amount' THEN
        IF NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN
          RAISE EXCEPTION 'Cannot accept empty total_amount';
        END IF;
        BEGIN
          v_new_total := pg_catalog.round(TRIM(v_conf.incoming_value)::NUMERIC, 2);
        EXCEPTION WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'Malformed numeric total_amount in conflict record';
        END;
        IF v_new_total = 'NaN'::numeric OR v_new_total = 'Infinity'::numeric OR v_new_total < 0 THEN
          RAISE EXCEPTION 'Invoice total_amount must be a finite non-negative number';
        END IF;
        IF v_new_total < v_inv.paid_amount THEN
          RAISE EXCEPTION 'Cannot accept Tally total (%) below already-paid amount (%)', v_new_total, v_inv.paid_amount;
        END IF;
        -- Adjust subtotal to preserve arithmetic equation when accepting total_amount resolution
        v_new_sub := pg_catalog.round(v_new_total + v_inv.discount - v_inv.tax_amount, 2);
        IF v_new_sub < v_inv.discount THEN
          RAISE EXCEPTION 'Accepting Tally total (%) would invalidate subtotal/discount/tax arithmetic', v_new_total;
        END IF;
      END IF;

      IF v_conf.field_name = 'invoice_date' AND NULLIF(TRIM(v_conf.incoming_value), '') IS NOT NULL THEN
        BEGIN
          v_new_date := TRIM(v_conf.incoming_value)::DATE;
        EXCEPTION WHEN OTHERS THEN
          RAISE EXCEPTION 'Malformed invoice_date in conflict record';
        END;
      ELSIF v_conf.field_name = 'due_date' AND NULLIF(TRIM(v_conf.incoming_value), '') IS NOT NULL THEN
        BEGIN
          v_new_date := TRIM(v_conf.incoming_value)::DATE;
        EXCEPTION WHEN OTHERS THEN
          RAISE EXCEPTION 'Malformed due_date in conflict record';
        END;
      END IF;

      IF v_conf.field_name = 'due_date' THEN
        v_next_due_date := CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN NULL ELSE v_new_date END;
        v_next_due_status := CASE WHEN v_next_due_date IS NULL THEN 'missing' ELSE 'actual' END;
        v_next_due_source := CASE WHEN v_next_due_date IS NULL THEN 'missing' ELSE 'tally_bill' END;
      ELSE
        v_next_due_date := v_inv.due_date;
        v_next_due_status := v_inv.due_date_status;
        v_next_due_source := v_inv.due_date_source;
      END IF;

      v_next_status := private.derive_invoice_status(
        v_new_total, v_inv.paid_amount, v_next_due_date, v_next_due_status,
        false, (v_inv.status = 'draft' AND v_inv.paid_amount = 0), v_biz_today
      );

      PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_conf.internal_record_id);
      BEGIN
        UPDATE public.invoices
        SET
          invoice_date = CASE WHEN v_conf.field_name = 'invoice_date' AND v_new_date IS NOT NULL THEN v_new_date ELSE invoice_date END,
          due_date = v_next_due_date,
          due_date_status = v_next_due_status,
          due_date_source = v_next_due_source,
          subtotal = CASE WHEN v_conf.field_name = 'total_amount' THEN v_new_sub ELSE subtotal END,
          total_amount = v_new_total,
          description = CASE WHEN v_conf.field_name = 'description' THEN NULLIF(v_conf.incoming_value, '') ELSE description END,
          status = v_next_status,
          manually_edited_fields = array_remove(manually_edited_fields, v_conf.field_name),
          field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), ARRAY[v_conf.field_name], '"tally"'::jsonb),
          manually_edited_after_sync = CASE WHEN array_length(array_remove(manually_edited_fields, v_conf.field_name), 1) IS NULL THEN false ELSE true END,
          updated_at = pg_catalog.now()
        WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_conf.internal_record_id);

    ELSIF v_conf.entity_type = 'opening_balance' THEN
      v_parts := pg_catalog.string_to_array(COALESCE(v_conf.incoming_value, '0 debit'), '|');
      v_op_main := pg_catalog.string_to_array(TRIM(COALESCE(v_parts[1], '0 debit')), ' ');
      BEGIN
        v_op_amt := pg_catalog.round(COALESCE(v_op_main[1]::NUMERIC, 0), 2);
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Malformed opening balance amount in conflict record';
      END;
      IF v_op_amt = 'NaN'::numeric OR v_op_amt = 'Infinity'::numeric OR v_op_amt < 0 THEN
        RAISE EXCEPTION 'Opening balance amount must be finite and non-negative';
      END IF;
      v_op_dir := CASE WHEN COALESCE(v_op_main[2], 'debit') IN ('debit', 'credit') THEN v_op_main[2] ELSE 'debit' END;
      BEGIN
        v_op_date := NULLIF(TRIM(COALESCE(v_parts[2], '')), '')::DATE;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Malformed opening balance date in conflict record';
      END;

      PERFORM private.enter_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
      BEGIN
        UPDATE public.customer_opening_balances
        SET amount = v_op_amt,
            direction = v_op_dir,
            effective_date = COALESCE(v_op_date, effective_date),
            manually_edited_after_sync = false,
            updated_at = pg_catalog.now()
        WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
    END IF;
  END IF;

  UPDATE public.sync_field_conflicts
  SET status = p_decision,
      resolved_by = auth.uid(),
      resolved_at = pg_catalog.now()
  WHERE id = p_conflict_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.sync_field_conflicts
    WHERE business_id = v_conf.business_id
      AND entity_type = v_conf.entity_type
      AND internal_record_id = v_conf.internal_record_id
      AND status = 'pending'
  ) THEN
    UPDATE public.reconciliation_issues
    SET status = 'resolved',
        resolved_by = auth.uid(),
        resolved_at = pg_catalog.now()
    WHERE business_id = v_conf.business_id
      AND issue_type = 'edited_conflict'
      AND entity_type = v_conf.entity_type
      AND external_id = v_conf.external_id
      AND status = 'open';
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. Sync Governance & Atomic Tally Invoice Upsert RPCs
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_tally_pairing_code(
  p_business_id UUID,
  p_connection_name TEXT DEFAULT 'TallyPrime Local'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_connection_id UUID;
  v_raw_hex TEXT;
  v_plain_code TEXT;
  v_code_hash TEXT;
  v_expires_at TIMESTAMPTZ := pg_catalog.now() + INTERVAL '15 minutes';
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  INSERT INTO public.integration_connections (business_id, provider, connection_name, status)
  VALUES (p_business_id, 'tallyprime', COALESCE(NULLIF(TRIM(p_connection_name), ''), 'TallyPrime Local'), 'pairing_required')
  ON CONFLICT (business_id, provider)
  DO UPDATE SET
    connection_name = COALESCE(NULLIF(TRIM(p_connection_name), ''), integration_connections.connection_name),
    status = CASE
      WHEN integration_connections.status IN ('not_connected', 'disconnected') THEN 'pairing_required'
      ELSE integration_connections.status
    END,
    updated_at = pg_catalog.now()
  RETURNING id INTO v_connection_id;

  UPDATE public.tally_pairing_codes
  SET revoked_at = pg_catalog.now()
  WHERE business_id = p_business_id AND used_at IS NULL AND revoked_at IS NULL;

  v_raw_hex := upper(pg_catalog.encode(gen_random_bytes(4), 'hex'));
  v_plain_code := 'RF-' || substr(v_raw_hex, 1, 4) || '-' || substr(v_raw_hex, 5, 4);
  v_code_hash := pg_catalog.encode(digest(v_plain_code, 'sha256'), 'hex');

  INSERT INTO public.tally_pairing_codes (business_id, connection_id, created_by, code_hash, code_prefix, expires_at)
  VALUES (p_business_id, v_connection_id, auth.uid(), v_code_hash, substr(v_plain_code, 1, 7), v_expires_at);

  RETURN jsonb_build_object('connection_id', v_connection_id, 'pairing_code', v_plain_code, 'expires_at', v_expires_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.disconnect_tally_integration(p_business_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM 1 FROM public.integration_connections WHERE business_id = p_business_id AND provider = 'tallyprime' ORDER BY id FOR UPDATE;

  UPDATE public.sync_agents SET status = 'revoked', revoked_at = pg_catalog.now()
  WHERE business_id = p_business_id AND status <> 'revoked';

  UPDATE public.tally_pairing_codes SET revoked_at = pg_catalog.now()
  WHERE business_id = p_business_id AND used_at IS NULL AND revoked_at IS NULL;

  UPDATE public.tally_reprocessing_grants
  SET status = 'revoked', completed_at = pg_catalog.now()
  WHERE business_id = p_business_id AND status IN ('pending', 'active');

  UPDATE public.integration_connections
  SET status = 'disconnected', updated_at = pg_catalog.now()
  WHERE business_id = p_business_id AND provider = 'tallyprime';
END;
$$;

CREATE OR REPLACE FUNCTION public.authorize_tally_reprocessing(
  p_business_id UUID,
  p_connection_id UUID,
  p_reason TEXT,
  p_allowed_sync_type TEXT DEFAULT 'reconciliation',
  p_ttl_minutes INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn public.integration_connections%ROWTYPE;
  v_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_ttl INTEGER := COALESCE(p_ttl_minutes, 60);
  v_grant public.tally_reprocessing_grants%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF length(v_reason) < 10 THEN
    RAISE EXCEPTION 'Reprocessing authorization requires a reason of at least 10 characters';
  END IF;

  IF p_allowed_sync_type NOT IN ('reconciliation', 'manual') THEN
    RAISE EXCEPTION 'Reprocessing grant allowed_sync_type must be reconciliation or manual';
  END IF;

  IF v_ttl < 5 OR v_ttl > 120 THEN
    RAISE EXCEPTION 'Reprocessing grant TTL must be between 5 and 120 minutes';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration connection % not found for business %', p_connection_id, p_business_id;
  END IF;

  UPDATE public.tally_reprocessing_grants
  SET status = 'expired', completed_at = COALESCE(completed_at, pg_catalog.clock_timestamp())
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND status IN ('pending', 'active')
    AND expires_at <= pg_catalog.clock_timestamp();

  IF EXISTS (
    SELECT 1 FROM public.tally_reprocessing_grants
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND status IN ('pending', 'active')
  ) THEN
    RAISE EXCEPTION 'An active or pending reprocessing grant already exists for connection %', p_connection_id;
  END IF;

  INSERT INTO public.tally_reprocessing_grants (
    business_id, connection_id, allowed_sync_type, status, reason, authorized_by, expires_at
  ) VALUES (
    p_business_id, p_connection_id, p_allowed_sync_type, 'pending', v_reason, auth.uid(),
    pg_catalog.clock_timestamp() + pg_catalog.make_interval(mins => v_ttl)
  ) RETURNING * INTO v_grant;

  RETURN to_jsonb(v_grant);
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_tally_reprocessing(
  p_business_id UUID,
  p_grant_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_grant public.tally_reprocessing_grants%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_grant FROM public.tally_reprocessing_grants WHERE id = p_grant_id AND business_id = p_business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reprocessing grant % not found', p_grant_id;
  END IF;

  -- Acquire L2 FOR UPDATE before updating L10 grant to stay strictly in L1->L2->L10 order
  PERFORM 1 FROM public.integration_connections WHERE id = v_grant.connection_id AND business_id = p_business_id FOR UPDATE;

  UPDATE public.tally_reprocessing_grants
  SET status = 'revoked',
      completed_at = pg_catalog.clock_timestamp()
  WHERE id = p_grant_id AND business_id = p_business_id AND status IN ('pending', 'active')
  RETURNING * INTO v_grant;

  IF NOT FOUND THEN
    SELECT * INTO v_grant FROM public.tally_reprocessing_grants WHERE id = p_grant_id AND business_id = p_business_id;
  END IF;

  RETURN to_jsonb(v_grant);
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_tally_mapping_versions(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_reason TEXT,
  p_confirm_company_name TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn public.integration_connections%ROWTYPE;
  v_ext_company TEXT := NULLIF(TRIM(p_external_company_id), '');
  v_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_confirm TEXT := TRIM(COALESCE(p_confirm_company_name, ''));
  v_reset_count INTEGER := 0;
  v_log_id UUID;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_ext_company IS NULL THEN
    RAISE EXCEPTION 'external_company_id is required';
  END IF;
  IF length(v_reason) < 10 THEN
    RAISE EXCEPTION 'Version reset requires a detailed reason (at least 10 characters)';
  END IF;

  -- L1 -> L2 -> L7
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration connection % not found for business %', p_connection_id, p_business_id;
  END IF;

  IF COALESCE(NULLIF(TRIM(v_conn.external_company_id), ''), '') <> v_ext_company THEN
    RAISE EXCEPTION 'Company ID mismatch: connection is bound to %', COALESCE(v_conn.external_company_id, '<unbound>');
  END IF;

  IF NULLIF(TRIM(v_conn.external_company_name), '') IS NOT NULL
     AND lower(v_confirm) <> lower(TRIM(v_conn.external_company_name)) THEN
    RAISE EXCEPTION 'Company name confirmation mismatch for %', v_conn.external_company_name;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sync_logs
    WHERE business_id = p_business_id AND connection_id = p_connection_id AND status = 'running'
  ) THEN
    RAISE EXCEPTION 'Cannot reset Tally mapping versions while a sync run is actively running';
  END IF;

  PERFORM 1 FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND COALESCE(NULLIF(TRIM(external_company_id), ''), '') = v_ext_company
  ORDER BY id FOR UPDATE;

  UPDATE public.source_mappings
  SET external_version = NULL,
      source_hash = NULL
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND COALESCE(NULLIF(TRIM(external_company_id), ''), '') = v_ext_company
    AND (external_version IS NOT NULL OR source_hash IS NOT NULL);
  GET DIAGNOSTICS v_reset_count = ROW_COUNT;

  INSERT INTO public.tally_version_reset_logs (
    business_id, connection_id, external_company_id, external_company_name,
    mappings_reset_count, reason, reset_by
  ) VALUES (
    p_business_id, p_connection_id, v_ext_company, v_conn.external_company_name,
    v_reset_count, v_reason, auth.uid()
  ) RETURNING id INTO v_log_id;

  RETURN jsonb_build_object(
    'reset_log_id', v_log_id,
    'mappings_reset_count', v_reset_count,
    'external_company_id', v_ext_company
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.recover_stale_sync_run(
  p_business_id UUID,
  p_connection_id UUID,
  p_sync_log_id UUID,
  p_reason TEXT DEFAULT 'Manual stale sync recovery after agent timeout'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn public.integration_connections%ROWTYPE;
  v_log public.sync_logs%ROWTYPE;
  v_agent_hb TIMESTAMPTZ;
  v_reason TEXT := TRIM(COALESCE(p_reason, ''));
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  IF length(v_reason) < 10 THEN
    RAISE EXCEPTION 'Stale sync recovery requires a reason of at least 10 characters';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration connection % not found for business %', p_connection_id, p_business_id;
  END IF;

  SELECT * INTO v_log
  FROM public.sync_logs
  WHERE id = p_sync_log_id AND business_id = p_business_id AND connection_id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sync run % not found for connection %', p_sync_log_id, p_connection_id;
  END IF;

  IF v_log.status <> 'running' THEN
    RAISE EXCEPTION 'Sync run % is already finished (status=%)', p_sync_log_id, v_log.status;
  END IF;

  -- Enforce 6-hour stale threshold
  IF v_log.started_at > pg_catalog.clock_timestamp() - INTERVAL '6 hours' THEN
    RAISE EXCEPTION 'Sync run % is not stale yet (must run longer than 6 hours before recovery)', p_sync_log_id;
  END IF;

  -- Enforce 10-minute recent-heartbeat safeguard across linked/active agents on connection
  SELECT MAX(sa.last_heartbeat_at) INTO v_agent_hb
  FROM public.sync_agents sa
  WHERE sa.business_id = p_business_id
    AND sa.connection_id = p_connection_id
    AND (v_log.agent_id IS NULL OR sa.id = v_log.agent_id)
    AND sa.status = 'active';

  IF v_agent_hb IS NOT NULL AND v_agent_hb > pg_catalog.clock_timestamp() - INTERVAL '10 minutes' THEN
    RAISE EXCEPTION 'Cannot recover sync run % while agent sent a heartbeat within the last 10 minutes', p_sync_log_id;
  END IF;

  UPDATE public.sync_logs
  SET status = 'failed',
      completed_at = pg_catalog.clock_timestamp(),
      error_details = COALESCE(error_details, '[]'::jsonb) || jsonb_build_array(
        jsonb_build_object('event', 'stale_recovery', 'reason', left(v_reason, 200), 'recovered_at', pg_catalog.clock_timestamp())
      )
  WHERE id = p_sync_log_id;

  UPDATE public.tally_reprocessing_grants
  SET status = 'failed',
      completed_at = pg_catalog.clock_timestamp()
  WHERE sync_log_id = p_sync_log_id
    AND status IN ('pending', 'active');

  IF v_conn.status = 'syncing'
     AND NOT EXISTS (
       SELECT 1 FROM public.sync_logs
       WHERE business_id = p_business_id AND connection_id = p_connection_id AND status = 'running'
     ) THEN
    UPDATE public.integration_connections
    SET status = 'sync_failed',
        last_error = 'Stale sync run recovered by administrator.',
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_connection_id;
  END IF;

  RETURN jsonb_build_object(
    'recovered_sync_log_id', p_sync_log_id,
    'status', 'failed'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_start_run(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_sync_type TEXT DEFAULT 'incremental',
  p_external_company_id TEXT DEFAULT NULL,
  p_external_company_name TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn public.integration_connections%ROWTYPE;
  v_company_id TEXT := NULLIF(TRIM(p_external_company_id), '');
  v_company_name TEXT := NULLIF(TRIM(p_external_company_name), '');
  v_sync_type TEXT := COALESCE(NULLIF(TRIM(p_sync_type), ''), 'incremental');
  v_log_id UUID;
  v_claimed_grant_id UUID := NULL;
  v_checkpoints JSONB := '[]'::jsonb;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_sync_type NOT IN ('initial', 'incremental', 'reconciliation', 'manual') THEN
    RAISE EXCEPTION 'Unsupported sync_type: %', v_sync_type;
  END IF;

  -- L1 -> L2 FOR UPDATE (serializes atomically with reset_tally_mapping_versions & grants)
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Integration connection % not found for business %', p_connection_id, p_business_id;
  END IF;

  IF NULLIF(TRIM(v_conn.external_company_id), '') IS NOT NULL
     AND v_company_id IS NOT NULL
     AND TRIM(v_conn.external_company_id) <> v_company_id THEN
    INSERT INTO public.reconciliation_issues (
      business_id, connection_id, sync_log_id, issue_type, entity_type,
      external_id, external_reference, description, status
    ) VALUES (
      p_business_id, p_connection_id, NULL, 'unmatched_ledger', 'company',
      v_company_id, COALESCE(v_company_name, v_company_id),
      format('Active Tally company changed from "%s" to "%s". Sync paused until company binding is verified.',
        COALESCE(v_conn.external_company_name, v_conn.external_company_id), COALESCE(v_company_name, v_company_id)),
      'open'
    ) ON CONFLICT DO NOTHING;

    UPDATE public.integration_connections
    SET status = 'reconciliation_required',
        last_error = format('Tally company mismatch: expected %s', COALESCE(v_conn.external_company_name, v_conn.external_company_id)),
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_connection_id;

    RETURN jsonb_build_object('status', 'company_mismatch');
  END IF;

  INSERT INTO public.sync_logs (business_id, connection_id, agent_id, sync_type, status)
  VALUES (p_business_id, p_connection_id, p_agent_id, v_sync_type, 'running')
  RETURNING id INTO v_log_id;

  -- Expire past-due pending grants, then atomically claim at most one pending grant matching run type
  UPDATE public.tally_reprocessing_grants
  SET status = 'expired', completed_at = COALESCE(completed_at, pg_catalog.clock_timestamp())
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND status = 'pending'
    AND expires_at <= pg_catalog.clock_timestamp();

  IF v_sync_type IN ('reconciliation', 'manual') THEN
    UPDATE public.tally_reprocessing_grants
    SET status = 'active',
        sync_log_id = v_log_id,
        claimed_at = pg_catalog.clock_timestamp()
    WHERE id = (
      SELECT g.id FROM public.tally_reprocessing_grants g
      WHERE g.business_id = p_business_id
        AND g.connection_id = p_connection_id
        AND g.status = 'pending'
        AND g.allowed_sync_type = v_sync_type
        AND g.expires_at > pg_catalog.clock_timestamp()
      ORDER BY g.created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id INTO v_claimed_grant_id;
  END IF;

  UPDATE public.integration_connections
  SET status = 'syncing',
      external_company_id = COALESCE(NULLIF(TRIM(external_company_id), ''), v_company_id),
      external_company_name = COALESCE(NULLIF(TRIM(external_company_name), ''), v_company_name),
      last_error = NULL,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_connection_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'entity_type', sc.entity_type,
    'last_successful_checkpoint', sc.last_successful_checkpoint
  )), '[]'::jsonb)
  INTO v_checkpoints
  FROM public.sync_checkpoints sc
  WHERE sc.business_id = p_business_id AND sc.connection_id = p_connection_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'sync_log_id', v_log_id,
    'reprocessing_grant_id', v_claimed_grant_id,
    'checkpoints', v_checkpoints
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_complete_run(
  p_business_id UUID,
  p_connection_id UUID,
  p_sync_log_id UUID,
  p_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status TEXT := TRIM(COALESCE(p_status, ''));
  v_log public.sync_logs%ROWTYPE;
  v_open_issues INTEGER := 0;
  v_pending_conflicts INTEGER := 0;
  v_next_conn_status TEXT;
  v_last_error TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_status NOT IN ('completed', 'partial', 'failed') THEN
    RAISE EXCEPTION 'Unsupported sync run status: %', v_status;
  END IF;

  -- L1 -> L2 FOR UPDATE (serializes cleanly with in-flight sync_upsert_tally_invoice holding L2 FOR KEY SHARE)
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  PERFORM 1 FROM public.integration_connections WHERE id = p_connection_id AND business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  SELECT * INTO v_log
  FROM public.sync_logs
  WHERE id = p_sync_log_id AND business_id = p_business_id AND connection_id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_log.status <> 'running' THEN
    IF v_log.status = v_status THEN
      RETURN jsonb_build_object(
        'status', 'ok',
        'idempotent', true,
        'connection_status',
          CASE
            WHEN v_status = 'failed' THEN 'sync_failed'
            WHEN EXISTS (
              SELECT 1 FROM public.reconciliation_issues
              WHERE business_id = p_business_id AND status = 'open'
            ) OR EXISTS (
              SELECT 1 FROM public.sync_field_conflicts
              WHERE business_id = p_business_id AND status = 'pending'
            ) THEN 'reconciliation_required'
            ELSE 'connected'
          END
      );
    END IF;

    RETURN jsonb_build_object(
      'status', 'conflict',
      'existing_status', v_log.status,
      'requested_status', v_status
    );
  END IF;

  UPDATE public.sync_logs
  SET status = v_status,
      completed_at = pg_catalog.clock_timestamp()
  WHERE id = p_sync_log_id;

  -- Close any active reprocessing grant bound to this sync run
  UPDATE public.tally_reprocessing_grants
  SET status = CASE WHEN v_status = 'failed' THEN 'failed' ELSE 'consumed' END,
      completed_at = pg_catalog.clock_timestamp()
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND sync_log_id = p_sync_log_id
    AND status = 'active';

  SELECT COUNT(*) INTO v_open_issues
  FROM public.reconciliation_issues
  WHERE business_id = p_business_id AND status = 'open';

  SELECT COUNT(*) INTO v_pending_conflicts
  FROM public.sync_field_conflicts
  WHERE business_id = p_business_id AND status = 'pending';

  v_next_conn_status := CASE
    WHEN v_status = 'failed' THEN 'sync_failed'
    WHEN (v_open_issues + v_pending_conflicts) > 0 THEN 'reconciliation_required'
    ELSE 'connected'
  END;

  v_last_error := CASE WHEN v_status = 'failed' THEN 'Tally sync failed. Check the local agent logs for details.' ELSE NULL END;

  UPDATE public.integration_connections
  SET status = v_next_conn_status,
      last_error = v_last_error,
      last_sync_at = CASE WHEN v_status <> 'failed' THEN pg_catalog.clock_timestamp() ELSE last_sync_at END,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_connection_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'connection_status', v_next_conn_status
  );
END;
$$;

-- Atomic Service-Role-Only Tally Invoice Upsert RPC (L0 -> L1 -> L2 -> L5 -> L7 -> L9 -> L10)
CREATE OR REPLACE FUNCTION public.sync_upsert_tally_invoice(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_external_id TEXT,
  p_invoice_number TEXT,
  p_customer_id UUID,
  p_invoice_date DATE,
  p_due_date DATE DEFAULT NULL,
  p_due_date_status TEXT DEFAULT 'missing',
  p_due_date_source TEXT DEFAULT 'missing',
  p_explicit_due_date_removed BOOLEAN DEFAULT false,
  p_subtotal NUMERIC DEFAULT 0,
  p_discount NUMERIC DEFAULT 0,
  p_tax_amount NUMERIC DEFAULT 0,
  p_total_amount NUMERIC DEFAULT 0,
  p_description TEXT DEFAULT NULL,
  p_is_cancelled BOOLEAN DEFAULT false,
  p_source_hash TEXT DEFAULT NULL,
  p_external_version BIGINT DEFAULT NULL,
  p_sync_log_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_ext_company TEXT := NULLIF(TRIM(p_external_company_id), '');
  v_ext_id TEXT := NULLIF(TRIM(p_external_id), '');
  v_inv_number TEXT := NULLIF(TRIM(p_invoice_number), '');
  v_due_status TEXT := COALESCE(NULLIF(TRIM(p_due_date_status), ''), 'missing');
  v_due_source TEXT := COALESCE(NULLIF(TRIM(p_due_date_source), ''), 'missing');
  v_desc TEXT := COALESCE(NULLIF(TRIM(p_description), ''), 'TallyPrime Sales Voucher');
  v_source_hash TEXT := NULLIF(TRIM(p_source_hash), '');
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_conn public.integration_connections%ROWTYPE;
  v_cust_biz_id UUID;
  v_map public.source_mappings%ROWTYPE;
  v_has_map BOOLEAN := false;
  v_inv public.invoices%ROWTYPE;
  v_dup_inv RECORD;
  v_new_id UUID;
  v_biz_today DATE;
  v_lock_key TEXT;
  v_lock_inv_ids UUID[] := '{}'::UUID[];
  v_reprocess_ok BOOLEAN := false;
  v_grant_check_id UUID;
  v_grant_log_id UUID;
  v_manual_fields TEXT[] := '{}'::TEXT[];
  v_existing_sources JSONB := '{}'::jsonb;
  v_next_sources JSONB := '{}'::jsonb;
  v_conflicts JSONB := '[]'::jsonb;
  v_f TEXT;
  v_inc_val TEXT;
  v_prev_val TEXT;
  v_next_inv_num TEXT;
  v_next_cust_id UUID;
  v_next_inv_date DATE;
  v_next_sub NUMERIC(14,2);
  v_next_disc NUMERIC(14,2);
  v_next_tax NUMERIC(14,2);
  v_next_tot NUMERIC(14,2);
  v_next_desc TEXT;
  v_due_protected BOOLEAN := false;
  v_next_due_date DATE;
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_reconcile_note TEXT := NULL;
  v_next_status TEXT;
  v_existing_paid NUMERIC(14,2);
  v_initial_status TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Tally invoice sync requires a valid connection_id';
  END IF;
  IF v_ext_company IS NULL OR v_ext_id IS NULL OR v_inv_number IS NULL OR p_invoice_date IS NULL THEN
    RAISE EXCEPTION 'Missing required Tally invoice identity or invoice_date';
  END IF;
  IF v_source_hash IS NULL THEN
    RAISE EXCEPTION 'Tally invoice source_hash is required';
  END IF;
  IF p_external_version IS NOT NULL AND p_external_version < 0 THEN
    RAISE EXCEPTION 'Tally invoice external_version cannot be negative';
  END IF;

  IF p_subtotal IS NULL OR p_discount IS NULL OR p_tax_amount IS NULL OR p_total_amount IS NULL
     OR p_subtotal = 'NaN'::numeric OR p_subtotal = 'Infinity'::numeric OR p_subtotal = '-Infinity'::numeric
     OR p_discount = 'NaN'::numeric OR p_discount = 'Infinity'::numeric OR p_discount = '-Infinity'::numeric
     OR p_tax_amount = 'NaN'::numeric OR p_tax_amount = 'Infinity'::numeric OR p_tax_amount = '-Infinity'::numeric
     OR p_total_amount = 'NaN'::numeric OR p_total_amount = 'Infinity'::numeric OR p_total_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Tally invoice % amounts must be finite numbers', v_inv_number;
  END IF;

  IF p_subtotal < 0 OR p_discount < 0 OR p_tax_amount < 0 OR p_total_amount < 0 THEN
    RAISE EXCEPTION 'Tally invoice % amounts cannot be negative', v_inv_number;
  END IF;
  IF p_subtotal > 999999999999.99 OR p_discount > 999999999999.99 OR p_tax_amount > 999999999999.99 OR p_total_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Tally invoice % amounts exceed maximum numeric bounds', v_inv_number;
  END IF;

  v_sub := pg_catalog.round(p_subtotal, 2);
  v_disc := pg_catalog.round(p_discount, 2);
  v_tax := pg_catalog.round(p_tax_amount, 2);
  v_tot := pg_catalog.round(p_total_amount, 2);

  IF v_disc > v_sub OR pg_catalog.abs(pg_catalog.round(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
    RAISE EXCEPTION 'Tally invoice % arithmetic mismatch (% - % + % != %)', v_inv_number, v_sub, v_disc, v_tax, v_tot;
  END IF;

  IF v_due_status NOT IN ('actual', 'estimated', 'missing') THEN
    RAISE EXCEPTION 'Unsupported incoming due_date_status: %', v_due_status;
  END IF;

  -- L0: Serialize concurrent upserts for the same Tally voucher
  v_lock_key := p_business_id::text || '|inv|' || p_connection_id::text || '|' || v_ext_company || '|' || v_ext_id;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key));

  -- L1 -> L2 -> L5
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
  END IF;

  IF NULLIF(TRIM(v_conn.external_company_id), '') IS NOT NULL
     AND TRIM(v_conn.external_company_id) <> v_ext_company THEN
    RAISE EXCEPTION 'Cross-company invoice sync rejected: connection % belongs to company %', p_connection_id, v_conn.external_company_id;
  END IF;

  SELECT business_id INTO v_cust_biz_id FROM public.customers WHERE id = p_customer_id FOR KEY SHARE;
  IF NOT FOUND OR v_cust_biz_id <> p_business_id THEN
    RAISE EXCEPTION 'Target customer % does not belong to business %', p_customer_id, p_business_id;
  END IF;

  -- L7: Lock existing source mapping
  SELECT * INTO v_map
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND COALESCE(NULLIF(TRIM(sm.external_company_id), ''), '') = v_ext_company
    AND sm.entity_type = 'invoice'
    AND NULLIF(TRIM(sm.external_id), '') = v_ext_id
  FOR UPDATE;
  v_has_map := FOUND;

  v_biz_today := private.business_local_date(p_business_id);

  IF v_has_map THEN
    -- Collect any potential duplicate-number conflict invoice + mapped invoice to lock L9 sorted
    SELECT id INTO v_dup_inv
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_inv_number)
      AND status <> 'cancelled'
      AND id <> v_map.internal_record_id
    LIMIT 1;

    v_lock_inv_ids := array_append(v_lock_inv_ids, v_map.internal_record_id);
    IF v_dup_inv.id IS NOT NULL THEN
      v_lock_inv_ids := array_append(v_lock_inv_ids, v_dup_inv.id);
    END IF;
    PERFORM 1 FROM public.invoices WHERE id = ANY(v_lock_inv_ids) ORDER BY id FOR UPDATE;

    SELECT * INTO v_inv FROM public.invoices WHERE id = v_map.internal_record_id AND business_id = p_business_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Mapped invoice record % not found', v_map.internal_record_id;
    END IF;
    IF v_inv.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally invoice % cannot be overwritten by Tally sync', v_inv.id;
    END IF;

    -- ALTERID 6-case matrix
    IF v_map.external_version IS NOT NULL THEN
      IF p_external_version IS NULL THEN
        RETURN jsonb_build_object('status', 'unversioned_rejected', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version);
      ELSIF p_external_version < v_map.external_version THEN
        RETURN jsonb_build_object('status', 'stale_ignored', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version, 'incoming_version', p_external_version);
      ELSIF p_external_version = v_map.external_version THEN
        IF v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
          UPDATE public.source_mappings SET last_synced_at = pg_catalog.clock_timestamp() WHERE id = v_map.id;
          RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
        ELSE
          -- Case 2B vs 2C: require active server-verified grant bound strictly to p_sync_log_id
          IF p_sync_log_id IS NOT NULL THEN
            SELECT g.id, sl.id INTO v_grant_check_id, v_grant_log_id
            FROM public.tally_reprocessing_grants g
            JOIN public.sync_logs sl ON sl.id = g.sync_log_id
            WHERE g.business_id = p_business_id
              AND g.connection_id = p_connection_id
              AND g.sync_log_id = p_sync_log_id
              AND g.status = 'active'
              AND pg_catalog.clock_timestamp() < g.expires_at
              AND sl.business_id = p_business_id
              AND sl.connection_id = p_connection_id
              AND sl.status = 'running'
              AND sl.sync_type = g.allowed_sync_type
            FOR SHARE OF g, sl;
            v_reprocess_ok := FOUND;
          END IF;

          IF NOT v_reprocess_ok THEN
            RETURN jsonb_build_object(
              'status', 'version_hash_conflict',
              'internal_record_id', v_inv.id,
              'external_version', v_map.external_version
            );
          END IF;
        END IF;
      END IF;
    ELSE
      -- Stored version is NULL: upgrade if incoming version present, else legacy hash equality
      IF p_external_version IS NULL AND v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
        UPDATE public.source_mappings SET last_synced_at = pg_catalog.clock_timestamp() WHERE id = v_map.id;
        RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
      END IF;
    END IF;

    -- Immutable cancelled check (note matching identical hash already returned 'noop' above)
    IF v_inv.status = 'cancelled' THEN
      RETURN jsonb_build_object(
        'status', 'cancelled_immutable',
        'internal_record_id', v_inv.id,
        'existing_invoice_number', v_inv.invoice_number,
        'has_active_manual_conflict', v_inv.manually_edited_after_sync
      );
    END IF;

    -- Tally cancellation check
    IF COALESCE(p_is_cancelled, false) THEN
      IF v_inv.manually_edited_after_sync THEN
        RETURN jsonb_build_object(
          'status', 'edited_conflict',
          'internal_record_id', v_inv.id,
          'existing_total', v_inv.total_amount,
          'reason', 'manual_edit_vs_cancel'
        );
      END IF;

      IF pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2) > 0
         OR EXISTS (
           SELECT 1 FROM public.payment_allocations pa
           JOIN public.payments p ON p.id = pa.payment_id
           WHERE pa.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
         )
         OR EXISTS (
           SELECT 1 FROM public.payments p
           WHERE p.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
         ) THEN
        RETURN jsonb_build_object(
          'status', 'has_payments',
          'internal_record_id', v_inv.id,
          'paid_amount', v_inv.paid_amount
        );
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_inv.id);
      BEGIN
        UPDATE public.invoices
        SET status = 'cancelled',
            tally_cancelled = true,
            source_hash = v_source_hash,
            updated_at = pg_catalog.now()
        WHERE id = v_inv.id AND business_id = p_business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);

      UPDATE public.source_mappings
      SET source_hash = v_source_hash,
          external_version = COALESCE(p_external_version, external_version),
          external_reference = v_inv_number,
          last_reprocessed_at = CASE WHEN v_reprocess_ok THEN pg_catalog.clock_timestamp() ELSE last_reprocessed_at END,
          last_synced_at = pg_catalog.clock_timestamp()
      WHERE id = v_map.id;

      RETURN jsonb_build_object('status', 'cancelled', 'internal_record_id', v_inv.id);
    END IF;

    -- Manual edit field protection & conflict detection
    v_manual_fields := COALESCE(v_inv.manually_edited_fields, '{}'::TEXT[]);
    v_existing_sources := COALESCE(v_inv.field_sources, '{}'::jsonb);
    v_next_sources := v_existing_sources;
    v_existing_paid := pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2);

    -- Check duplicate invoice_number if invoice_number is not manually protected and would change
    IF NOT ('invoice_number' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_number', '') = 'manual')
       AND lower(v_inv_number) IS DISTINCT FROM lower(v_inv.invoice_number)
       AND v_dup_inv.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'status', 'duplicate_invoice_number',
        'internal_record_id', v_inv.id,
        'conflicting_invoice_id', v_dup_inv.id
      );
    END IF;

    -- Merge non-due-date protected fields
    IF ('invoice_number' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_number', '') = 'manual') THEN
      v_next_inv_num := v_inv.invoice_number;
      IF v_inv_number IS DISTINCT FROM v_inv.invoice_number THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','invoice_number','previous_value',v_inv.invoice_number,'incoming_value',v_inv_number));
      END IF;
    ELSE
      v_next_inv_num := v_inv_number;
      v_next_sources := jsonb_set(v_next_sources, '{invoice_number}', '"tally"'::jsonb);
    END IF;

    IF ('customer_id' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'customer_id', '') = 'manual') THEN
      v_next_cust_id := v_inv.customer_id;
      IF p_customer_id IS DISTINCT FROM v_inv.customer_id THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','customer_id','previous_value',v_inv.customer_id::text,'incoming_value',p_customer_id::text));
      END IF;
    ELSE
      v_next_cust_id := p_customer_id;
      v_next_sources := jsonb_set(v_next_sources, '{customer_id}', '"tally"'::jsonb);
    END IF;

    IF ('invoice_date' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_date', '') = 'manual') THEN
      v_next_inv_date := v_inv.invoice_date;
      IF p_invoice_date IS DISTINCT FROM v_inv.invoice_date THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','invoice_date','previous_value',v_inv.invoice_date::text,'incoming_value',p_invoice_date::text));
      END IF;
    ELSE
      v_next_inv_date := p_invoice_date;
      v_next_sources := jsonb_set(v_next_sources, '{invoice_date}', '"tally"'::jsonb);
    END IF;

    IF ('description' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'description', '') = 'manual') THEN
      v_next_desc := v_inv.description;
      IF NULLIF(v_desc, '') IS DISTINCT FROM NULLIF(COALESCE(v_inv.description, ''), '') THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','description','previous_value',v_inv.description,'incoming_value',v_desc));
      END IF;
    ELSE
      v_next_desc := v_desc;
      v_next_sources := jsonb_set(v_next_sources, '{description}', '"tally"'::jsonb);
    END IF;

    -- Financial fields merge (preserve all 4 if any financial component is protected & breaks equation)
    v_next_sub := CASE WHEN ('subtotal' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'subtotal', '') = 'manual') THEN v_inv.subtotal ELSE v_sub END;
    v_next_disc := CASE WHEN ('discount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'discount', '') = 'manual') THEN v_inv.discount ELSE v_disc END;
    v_next_tax := CASE WHEN ('tax_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'tax_amount', '') = 'manual') THEN v_inv.tax_amount ELSE v_tax END;
    v_next_tot := CASE WHEN ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN v_inv.total_amount ELSE v_tot END;

    IF v_next_disc > v_next_sub OR pg_catalog.abs(pg_catalog.round(v_next_sub - v_next_disc + v_next_tax, 2) - v_next_tot) > 0.01 THEN
      -- Preserve existing financial tuple atomically rather than breaking arithmetic
      v_next_sub := v_inv.subtotal;
      v_next_disc := v_inv.discount;
      v_next_tax := v_inv.tax_amount;
      v_next_tot := v_inv.total_amount;
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','total_amount','previous_value',v_inv.total_amount::text,'incoming_value',v_tot::text));
    ELSE
      IF v_next_tot IS DISTINCT FROM v_tot AND ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','total_amount','previous_value',v_inv.total_amount::text,'incoming_value',v_tot::text));
      ELSE
        IF NOT ('subtotal' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'subtotal', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{subtotal}', '"tally"'::jsonb); END IF;
        IF NOT ('discount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'discount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{discount}', '"tally"'::jsonb); END IF;
        IF NOT ('tax_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'tax_amount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{tax_amount}', '"tally"'::jsonb); END IF;
        IF NOT ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{total_amount}', '"tally"'::jsonb); END IF;
      END IF;
    END IF;

    IF v_next_tot < v_existing_paid THEN
      RETURN jsonb_build_object(
        'status', 'balance_conflict',
        'internal_record_id', v_inv.id,
        'expected_total', v_next_tot,
        'paid_amount', v_existing_paid
      );
    END IF;

    -- Due date provenance reconciliation
    v_due_protected := ('due_date' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'due_date', '') = 'manual');
    IF v_due_protected THEN
      v_next_due_date := v_inv.due_date;
      v_next_due_status := v_inv.due_date_status;
      v_next_due_source := v_inv.due_date_source;
      IF p_due_date IS NOT NULL AND p_due_date IS DISTINCT FROM v_inv.due_date THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','due_date','previous_value',COALESCE(v_inv.due_date::text, ''),'incoming_value',p_due_date::text));
      END IF;
    ELSE
      IF COALESCE(p_explicit_due_date_removed, false) AND p_due_date IS NULL THEN
        v_next_due_date := NULL;
        v_next_due_status := 'missing';
        v_next_due_source := 'missing';
        v_reconcile_note := 'Due date explicitly removed in Tally.';
      ELSIF p_due_date IS NOT NULL AND v_due_status IN ('actual', 'estimated') THEN
        v_next_due_date := p_due_date;
        v_next_due_status := v_due_status;
        v_next_due_source := v_due_source;
      ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status IN ('actual', 'estimated') THEN
        v_next_due_date := v_inv.due_date;
        v_next_due_status := v_inv.due_date_status;
        v_next_due_source := v_inv.due_date_source;
        v_reconcile_note := 'Preserved existing reliable due date when incoming Tally payload lacked bill due date.';
      ELSE
        v_next_due_date := NULL;
        v_next_due_status := 'missing';
        v_next_due_source := 'missing';
        v_reconcile_note := 'No reliable bill due date available from Tally; excluded from overdue aging.';
      END IF;
      v_next_sources := jsonb_set(
        v_next_sources,
        '{due_date}',
        to_jsonb(CASE WHEN v_next_due_date IS NOT NULL AND v_next_due_status IN ('actual', 'estimated') THEN 'tally' ELSE v_next_due_status END)
      );
    END IF;

    v_next_status := private.derive_invoice_status(
      v_next_tot, v_existing_paid, v_next_due_date, v_next_due_status,
      false, (v_inv.status = 'draft' AND v_existing_paid = 0), v_biz_today
    );

    PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_inv.id);
    BEGIN
      UPDATE public.invoices
      SET invoice_number = v_next_inv_num,
          customer_id = v_next_cust_id,
          invoice_date = v_next_inv_date,
          due_date = v_next_due_date,
          due_date_status = v_next_due_status,
          due_date_source = v_next_due_source,
          subtotal = v_next_sub,
          discount = v_next_disc,
          tax_amount = v_next_tax,
          total_amount = v_next_tot,
          description = v_next_desc,
          status = v_next_status,
          field_sources = v_next_sources,
          source_hash = v_source_hash,
          updated_at = pg_catalog.now()
      WHERE id = v_inv.id AND business_id = p_business_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);

    UPDATE public.source_mappings
    SET source_hash = v_source_hash,
        external_version = COALESCE(p_external_version, external_version),
        external_reference = v_next_inv_num,
        last_reprocessed_at = CASE WHEN v_reprocess_ok THEN pg_catalog.clock_timestamp() ELSE last_reprocessed_at END,
        last_synced_at = pg_catalog.clock_timestamp()
    WHERE id = v_map.id;

    RETURN jsonb_build_object(
      'status', 'updated',
      'internal_record_id', v_inv.id,
      'conflicts', v_conflicts,
      'total_changed', (v_next_tot IS DISTINCT FROM v_inv.total_amount),
      'previous_total', v_inv.total_amount,
      'new_total', v_next_tot,
      'due_date_reliable', (v_next_due_date IS NOT NULL AND v_next_due_status IN ('actual', 'estimated')),
      'reconcile_note', v_reconcile_note
    );
  ELSE
    -- New Tally invoice path
    IF COALESCE(p_is_cancelled, false) THEN
      RETURN jsonb_build_object('status', 'skipped_new_cancelled');
    END IF;

    SELECT id, source, external_id INTO v_dup_inv
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_inv_number)
      AND status <> 'cancelled'
    FOR UPDATE;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'status', 'duplicate_invoice_number',
        'conflicting_invoice_id', v_dup_inv.id
      );
    END IF;

    v_next_due_date := CASE WHEN v_due_status IN ('actual', 'estimated') AND p_due_date IS NOT NULL THEN p_due_date ELSE NULL END;
    v_next_due_status := CASE WHEN v_next_due_date IS NOT NULL THEN v_due_status ELSE 'missing' END;
    v_next_due_source := CASE WHEN v_next_due_date IS NOT NULL THEN v_due_source ELSE 'missing' END;

    v_initial_status := private.derive_invoice_status(
      v_tot, 0.00, v_next_due_date, v_next_due_status, false, false, v_biz_today
    );

    INSERT INTO public.invoices (
      business_id, customer_id, invoice_number, invoice_date, due_date,
      due_date_status, due_date_source, description,
      subtotal, discount, tax_amount, total_amount, paid_amount, status,
      source, external_id, source_hash, tally_cancelled, field_sources, manually_edited_fields
    ) VALUES (
      p_business_id, p_customer_id, v_inv_number, p_invoice_date, v_next_due_date,
      v_next_due_status, v_next_due_source, v_desc,
      v_sub, v_disc, v_tax, v_tot, 0.00, v_initial_status,
      'tally', v_ext_id, v_source_hash, false,
      jsonb_build_object(
        'invoice_number', 'tally',
        'customer_id', 'tally',
        'invoice_date', 'tally',
        'due_date', CASE WHEN v_next_due_date IS NOT NULL THEN 'tally' ELSE 'missing' END,
        'subtotal', 'tally',
        'discount', 'tally',
        'tax_amount', 'tally',
        'total_amount', 'tally',
        'description', 'tally'
      ),
      '{}'::TEXT[]
    ) RETURNING id INTO v_new_id;

    INSERT INTO public.source_mappings (
      business_id, connection_id, entity_type, external_company_id, external_id,
      external_reference, internal_record_id, source_hash, external_version
    ) VALUES (
      p_business_id, p_connection_id, 'invoice', v_ext_company, v_ext_id,
      v_inv_number, v_new_id, v_source_hash, p_external_version
    );

    RETURN jsonb_build_object(
      'status', 'created',
      'internal_record_id', v_new_id,
      'due_date_reliable', (v_next_due_date IS NOT NULL)
    );
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. Strict Least-Privilege Table, Helper, Trigger & RPC Permission Matrix
-- ----------------------------------------------------------------------------

-- Decision 1: Revoke direct INSERT and UPDATE on public.invoices from authenticated
REVOKE INSERT, UPDATE ON TABLE public.invoices FROM authenticated;
GRANT SELECT ON TABLE public.invoices TO authenticated;

-- Governance & audit tables: SELECT only for authenticated
REVOKE ALL ON TABLE public.tally_reprocessing_grants FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_reprocessing_grants TO authenticated;
GRANT ALL ON TABLE public.tally_reprocessing_grants TO service_role;

REVOKE ALL ON TABLE public.tally_version_reset_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_version_reset_logs TO authenticated;
GRANT ALL ON TABLE public.tally_version_reset_logs TO service_role;

-- Private helpers: REVOKE from PUBLIC, anon, authenticated, AND service_role
REVOKE ALL ON FUNCTION private.enter_manual_edit_bypass(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.exit_manual_edit_bypass(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.is_manual_edit_bypass_active(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.compute_next_invoice_number(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.business_local_date(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.derive_invoice_status(numeric, numeric, date, text, boolean, boolean, date) FROM PUBLIC, anon, authenticated, service_role;

-- ALL Trigger functions: REVOKE from PUBLIC, anon, authenticated, AND service_role
REVOKE ALL ON FUNCTION public.initialize_business_settings_on_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_business_settings_admin_fields() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_business_owner_id() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_customer_business_reassignment() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_tally_customer_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_tally_customer_manual_edits() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_tally_invoice_manual_edits() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_tally_opening_balance_manual_edits() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_tally_payment_manual_edits() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protect_tally_payment_allocation_edits() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_invoice_financial_integrity() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_invoice_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_payment_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_payment_allocation_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cascade_business_financial_cleanup() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_customer_source_and_batch() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_opening_balance_cross_business() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_invoice_cross_business() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_payment_cross_business() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_follow_up_cross_business() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_payment_allocation_cross_business() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.validate_source_mapping_ownership() FROM PUBLIC, anon, authenticated, service_role;

-- Auth / membership helpers
REVOKE ALL ON FUNCTION public.is_service_role_request() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_service_role_request() TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_business_member(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_business_member(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.user_has_business_access(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_has_business_access(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.user_can_write_business(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_can_write_business(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.user_is_business_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_is_business_admin(uuid) TO authenticated, service_role;

-- Standard payment & invoice RPCs
REVOKE ALL ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.allocate_existing_payment(uuid, uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_existing_payment(uuid, uuid, numeric) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.reverse_payment_with_allocations(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_payment_with_allocations(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.reverse_invoice_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_invoice_payment(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.ensure_business_settings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_business_settings(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.create_invoice_with_items(uuid, uuid, text, date, date, numeric, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_with_items(uuid, uuid, text, date, date, numeric, text, jsonb) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.update_invoice_details(uuid, date, numeric, numeric, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_invoice_details(uuid, date, numeric, numeric, numeric, text, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.cancel_invoice(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_invoice(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.import_invoices_batch(uuid, uuid, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_invoices_batch(uuid, uuid, text, text, jsonb) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.seed_demo_business_data(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seed_demo_business_data(uuid) TO authenticated, service_role;

-- Admin-only governance RPCs (explicitly NOT granted to service_role)
REVOKE ALL ON FUNCTION public.create_tally_pairing_code(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.create_tally_pairing_code(uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.disconnect_tally_integration(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.disconnect_tally_integration(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_sync_field_conflict(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_sync_field_conflict(uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.authorize_tally_reprocessing(uuid, uuid, text, text, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.authorize_tally_reprocessing(uuid, uuid, text, text, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.revoke_tally_reprocessing(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_tally_reprocessing(uuid, uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.reset_tally_mapping_versions(uuid, uuid, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reset_tally_mapping_versions(uuid, uuid, text, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.recover_stale_sync_run(uuid, uuid, uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.recover_stale_sync_run(uuid, uuid, uuid, text) TO authenticated;

-- Service-role-only Edge sync RPCs
REVOKE ALL ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.sync_start_run(uuid, uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_start_run(uuid, uuid, uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.sync_complete_run(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_complete_run(uuid, uuid, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_tally_invoice(uuid, uuid, text, text, text, uuid, date, date, text, text, boolean, numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_tally_invoice(uuid, uuid, text, text, text, uuid, date, date, text, text, boolean, numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid) TO service_role;
