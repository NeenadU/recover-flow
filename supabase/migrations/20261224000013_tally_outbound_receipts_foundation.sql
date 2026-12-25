-- Migration 013: Outbound TallyPrime Receipt Voucher Synchronization Foundation
-- Forward-only migration built on top of migrations 000-012.
-- Does NOT modify migrations 000-012 or any applied remote migration.
--
-- Scope (Milestone 1 database foundation only):
--   1. Fail-closed server-side entitlement guard (returns false until an approved
--      subscription/entitlement model exists; zero billing/subscription tables).
--   2. Dedicated public.tally_ledger_mappings table (company/connection/method scoped).
--   3. Dedicated public.tally_outbound_operations durable queue + state machine,
--      including requires_tally_lookup flag for ambiguous network-timeout recovery.
--   4. Dedicated public.tally_outbound_attempts immutable audit trail.
--   5. Atomic, strictly lock-ordered RPCs:
--        L1  businesses
--        L2  integration_connections
--        L5  customers
--        L6  payments
--        L7  source_mappings
--        L8  payment_allocations
--        L9  invoices
--        L10 reconciliation_issues
--        L11 tally_outbound_operations / tally_ledger_mappings
--      - enqueue_tally_outbound_payment: checks existing deterministic idempotency_key
--        BEFORE building snapshot (safe after acknowledgement / duplicate clicks).
--      - claim_tally_outbound_operations: leases pending/retryable/expired ops via
--        SKIP LOCKED without entering send state.
--      - begin_tally_outbound_export: explicit pre-export gate (claimed -> verifying)
--        that revalidates live payment, allocations, mappings, and company binding,
--        rejects reversed payments and stale snapshots, and sets requires_tally_lookup.
--      - ack_tally_outbound_operation: locks L1 -> L2 -> L6 -> L7 -> L11, validates
--        claim token, updates status to succeeded, and registers source_mappings row
--        for inbound echo prevention.
--      - fail_tally_outbound_operation: retryable backoff or dead_letter (preserving
--        requires_tally_lookup on ambiguous timeouts).
--      - cancel_tally_outbound_operation: pre-export cancel only.
--   6. Payment reversal trigger: locks L10 -> L11 cleanly; auto-cancels pre-export
--      ops (pending / retryable_failed / claimed); preserves verifying / succeeded /
--      dead_letter ops and opens/updates 'outbound_reversal_review' issue.
--   7. Tight validate_source_mapping_ownership() exception allowing non-Tally
--      manual/excel/csv payments in source_mappings ONLY when backed by a matching
--      'succeeded' create_receipt_voucher outbound operation and exact voucher GUID.
--   8. Integrates new tables cleanly into public.cascade_business_financial_cleanup().

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Fail-Closed Entitlement Guard (No Subscription/Billing Tables Invented)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.is_tally_outbound_entitled(
  p_business_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  -- Fail-closed by design until an approved entitlement/subscription model exists.
  -- Environment variables or client flags must NEVER independently grant entitlement.
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION private.is_tally_outbound_entitled(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_tally_outbound_entitlement_status(
  p_business_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_has_business_access(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'enabled', private.is_tally_outbound_entitled(p_business_id),
    'reason', 'outbound_entitlement_not_configured'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. Extend reconciliation_issues issue_type CHECK with outbound_reversal_review
-- ----------------------------------------------------------------------------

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
      'version_hash_conflict',
      'outbound_reversal_review'
    )
  );

-- ----------------------------------------------------------------------------
-- 3. Dedicated Tally Cash/Bank Ledger Mappings
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tally_ledger_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL CHECK (length(pg_catalog.btrim(external_company_id)) > 0),
  payment_method TEXT NOT NULL CHECK (
    payment_method IN ('Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Other')
  ),
  tally_ledger_name TEXT NOT NULL CHECK (length(pg_catalog.btrim(tally_ledger_name)) > 0),
  tally_ledger_guid TEXT,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_ledger_mappings_unique
  ON public.tally_ledger_mappings (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id),
    payment_method
  );

ALTER TABLE public.tally_ledger_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_ledger_mappings_select" ON public.tally_ledger_mappings;
CREATE POLICY "tally_ledger_mappings_select" ON public.tally_ledger_mappings
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

REVOKE ALL ON TABLE public.tally_ledger_mappings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_ledger_mappings TO authenticated;
GRANT ALL ON TABLE public.tally_ledger_mappings TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Durable Outbound Operations Queue
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tally_outbound_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL CHECK (length(pg_catalog.btrim(external_company_id)) > 0),
  payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  operation_type TEXT NOT NULL DEFAULT 'create_receipt_voucher'
    CHECK (operation_type IN ('create_receipt_voucher')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (
      status IN (
        'pending',
        'claimed',
        'verifying',
        'succeeded',
        'retryable_failed',
        'dead_letter',
        'cancelled'
      )
    ),
  idempotency_key TEXT NOT NULL CHECK (length(pg_catalog.btrim(idempotency_key)) > 0),
  payload_snapshot JSONB NOT NULL,
  requires_tally_lookup BOOLEAN NOT NULL DEFAULT false,
  initiated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  claimed_by_agent_id UUID REFERENCES public.sync_agents(id) ON DELETE SET NULL,
  claim_token UUID,
  claimed_at TIMESTAMPTZ,
  claimed_until TIMESTAMPTZ,
  export_started_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1 AND max_attempts <= 20),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  last_error_code TEXT,
  last_error TEXT,
  tally_voucher_guid TEXT,
  tally_voucher_master_id TEXT,
  tally_voucher_number TEXT,
  verified_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

-- Forward-compatible column additions for idempotent re-application on local DBs
ALTER TABLE public.tally_outbound_operations
  ADD COLUMN IF NOT EXISTS requires_tally_lookup BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS export_started_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_outbound_ops_idempotency_unique
  ON public.tally_outbound_operations (idempotency_key);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_outbound_ops_payment_company_unique
  ON public.tally_outbound_operations (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id),
    operation_type,
    payment_id
  );

CREATE INDEX IF NOT EXISTS idx_tally_outbound_ops_claimable
  ON public.tally_outbound_operations (business_id, connection_id, status, next_attempt_at, claimed_until);

CREATE INDEX IF NOT EXISTS idx_tally_outbound_ops_payment
  ON public.tally_outbound_operations (payment_id);

ALTER TABLE public.tally_outbound_operations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_outbound_operations_select" ON public.tally_outbound_operations;
CREATE POLICY "tally_outbound_operations_select" ON public.tally_outbound_operations
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

REVOKE ALL ON TABLE public.tally_outbound_operations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_outbound_operations TO authenticated;
GRANT ALL ON TABLE public.tally_outbound_operations TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Immutable Outbound Operation Audit Trail
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tally_outbound_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES public.tally_outbound_operations(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL CHECK (length(pg_catalog.btrim(external_company_id)) > 0),
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 0),
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'enqueued',
      'claimed',
      'lease_recovered',
      'verifying',
      'succeeded',
      'retryable_failed',
      'dead_letter',
      'cancelled',
      'reversal_detected'
    )
  ),
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  agent_id UUID REFERENCES public.sync_agents(id) ON DELETE SET NULL,
  created_in_tally BOOLEAN,
  verified_in_tally BOOLEAN,
  error_code TEXT,
  error_message TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_tally_outbound_attempts_op
  ON public.tally_outbound_attempts (operation_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_tally_outbound_attempts_business
  ON public.tally_outbound_attempts (business_id, created_at DESC);

ALTER TABLE public.tally_outbound_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_outbound_attempts_select" ON public.tally_outbound_attempts;
CREATE POLICY "tally_outbound_attempts_select" ON public.tally_outbound_attempts
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

REVOKE ALL ON TABLE public.tally_outbound_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_outbound_attempts TO authenticated;
GRANT ALL ON TABLE public.tally_outbound_attempts TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Ledger Mapping Scope Guard & RPCs
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.guard_tally_ledger_mapping()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn_business_id UUID;
  v_bound_company_id TEXT;
BEGIN
  IF NULLIF(pg_catalog.btrim(NEW.external_company_id), '') IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required for ledger mapping';
  END IF;
  IF NULLIF(pg_catalog.btrim(NEW.tally_ledger_name), '') IS NULL THEN
    RAISE EXCEPTION 'Tally ledger name cannot be empty';
  END IF;

  NEW.external_company_id := pg_catalog.btrim(NEW.external_company_id);
  NEW.tally_ledger_name := pg_catalog.btrim(NEW.tally_ledger_name);
  NEW.tally_ledger_guid := NULLIF(pg_catalog.btrim(NEW.tally_ledger_guid), '');
  NEW.updated_at := pg_catalog.now();

  SELECT business_id, NULLIF(pg_catalog.btrim(external_company_id), '')
  INTO v_conn_business_id, v_bound_company_id
  FROM public.integration_connections
  WHERE id = NEW.connection_id
  FOR SHARE;

  IF NOT FOUND OR v_conn_business_id IS DISTINCT FROM NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;
  IF v_bound_company_id IS NULL OR v_bound_company_id IS DISTINCT FROM NEW.external_company_id THEN
    RAISE EXCEPTION 'Ledger mapping company does not match the bound Tally connection company';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_tally_ledger_mapping() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_tally_ledger_mapping ON public.tally_ledger_mappings;
CREATE TRIGGER trg_guard_tally_ledger_mapping
  BEFORE INSERT OR UPDATE ON public.tally_ledger_mappings
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_tally_ledger_mapping();

CREATE OR REPLACE FUNCTION public.upsert_tally_ledger_mapping(
  p_business_id UUID,
  p_connection_id UUID,
  p_payment_method TEXT,
  p_tally_ledger_name TEXT,
  p_tally_ledger_guid TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_bound_company_id TEXT;
  v_ledger_name TEXT := NULLIF(pg_catalog.btrim(p_tally_ledger_name), '');
  v_ledger_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_ledger_guid), '');
  v_mapping_id UUID;
BEGIN
  IF p_business_id IS NULL OR p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  IF p_payment_method IS NULL OR p_payment_method NOT IN ('Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Other') THEN
    RAISE EXCEPTION 'Invalid payment method: %', COALESCE(p_payment_method, '<null>');
  END IF;
  IF v_ledger_name IS NULL THEN
    RAISE EXCEPTION 'Tally ledger name is required';
  END IF;

  -- L1 -> L2 -> L11
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT NULLIF(pg_catalog.btrim(external_company_id), '')
  INTO v_bound_company_id
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company selection is required before configuring ledger mappings';
  END IF;

  INSERT INTO public.tally_ledger_mappings (
    business_id,
    connection_id,
    external_company_id,
    payment_method,
    tally_ledger_name,
    tally_ledger_guid,
    updated_by,
    created_at,
    updated_at
  )
  VALUES (
    p_business_id,
    p_connection_id,
    v_bound_company_id,
    p_payment_method,
    v_ledger_name,
    v_ledger_guid,
    auth.uid(),
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (business_id, connection_id, pg_catalog.btrim(external_company_id), payment_method)
  DO UPDATE SET
    tally_ledger_name = EXCLUDED.tally_ledger_name,
    tally_ledger_guid = EXCLUDED.tally_ledger_guid,
    updated_by = auth.uid(),
    updated_at = pg_catalog.now()
  RETURNING id INTO v_mapping_id;

  RETURN v_mapping_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_tally_ledger_mapping(uuid, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_tally_ledger_mapping(uuid, uuid, text, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_tally_ledger_mapping(
  p_mapping_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
BEGIN
  IF p_mapping_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.tally_ledger_mappings
  WHERE id = p_mapping_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  -- L1 -> L11
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  DELETE FROM public.tally_ledger_mappings
  WHERE id = p_mapping_id AND business_id = v_business_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_tally_ledger_mapping(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_tally_ledger_mapping(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 7. Internal Payload Validation & Snapshot Builder (Strict L5 -> L6 -> L7 -> L8 -> L9)
--    Caller MUST already hold L1 -> L2.
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.build_tally_outbound_receipt_snapshot(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_payment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_customer_id UUID;
  v_customer RECORD;
  v_pay RECORD;
  v_cust_mapping RECORD;
  v_cash_bank_mapping RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_inv_mapping RECORD;
  v_alloc_sum NUMERIC(14,2) := 0.00;
  v_alloc_count INTEGER := 0;
  v_alloc_json JSONB := '[]'::jsonb;
  v_idempotency_key TEXT;
BEGIN
  -- Unlocked lookup purely to acquire L5 (customers) BEFORE L6 (payments).
  SELECT customer_id INTO v_pre_customer_id
  FROM public.payments
  WHERE id = p_payment_id
    AND business_id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  -- L5: Lock customer row FIRST.
  SELECT id, name INTO v_customer
  FROM public.customers
  WHERE id = v_pre_customer_id
    AND business_id = p_business_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment customer does not belong to this business'
      USING ERRCODE = '22023';
  END IF;

  -- L6: Lock payment row and verify customer_id did not change concurrently.
  SELECT * INTO v_pay
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND OR v_pay.business_id IS DISTINCT FROM p_business_id THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_pay.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Payment customer changed concurrently; please retry'
      USING ERRCODE = '40001';
  END IF;

  IF COALESCE(v_pay.is_cancelled, false) THEN
    RAISE EXCEPTION 'Payment is cancelled/reversed and cannot be exported to Tally'
      USING ERRCODE = '22023';
  END IF;

  IF v_pay.amount IS NULL OR v_pay.amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF lower(COALESCE(v_pay.source, '')) NOT IN ('manual', 'excel', 'csv') THEN
    RAISE EXCEPTION 'Only manual, excel, or csv payments can be exported to Tally (source=%)',
      COALESCE(v_pay.source, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
    RAISE EXCEPTION 'Unallocated or partially allocated payments cannot be exported in Milestone 1 (unallocated_amount=%)',
      v_pay.unallocated_amount
      USING ERRCODE = '22023';
  END IF;

  -- L7: Block if already mapped to a Tally payment in source_mappings
  IF EXISTS (
    SELECT 1
    FROM public.source_mappings sm
    WHERE sm.business_id = p_business_id
      AND sm.entity_type = 'payment'
      AND sm.internal_record_id = p_payment_id
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'Payment is already mapped to a Tally receipt voucher'
      USING ERRCODE = '23505';
  END IF;

  -- L7: Customer must have a verified Tally ledger mapping for bound company
  SELECT * INTO v_cust_mapping
  FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND pg_catalog.btrim(external_company_id) = p_external_company_id
    AND entity_type = 'customer'
    AND internal_record_id = v_pay.customer_id
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cust_mapping.external_id), '') IS NULL THEN
    RAISE EXCEPTION 'Customer does not have a verified Tally ledger mapping for the bound company'
      USING ERRCODE = '22023';
  END IF;

  -- L8: Lock allocations deterministically and verify each allocated invoice (L9)
  FOR v_alloc IN
    SELECT *
    FROM public.payment_allocations
    WHERE payment_id = p_payment_id
      AND business_id = p_business_id
    ORDER BY invoice_id, id
    FOR SHARE
  LOOP
    v_alloc_count := v_alloc_count + 1;

    IF v_alloc.allocated_amount IS NULL OR v_alloc.allocated_amount <= 0 THEN
      RAISE EXCEPTION 'Invalid payment allocation amount for invoice %', v_alloc.invoice_id
        USING ERRCODE = '22023';
    END IF;

    -- L9: Lock invoice row
    SELECT id, business_id, customer_id, invoice_number, status
    INTO v_inv
    FROM public.invoices
    WHERE id = v_alloc.invoice_id
    FOR KEY SHARE;

    IF NOT FOUND OR v_inv.business_id IS DISTINCT FROM p_business_id THEN
      RAISE EXCEPTION 'Allocation references missing or cross-business invoice %', v_alloc.invoice_id
        USING ERRCODE = '22023';
    END IF;

    IF v_inv.customer_id IS DISTINCT FROM v_pay.customer_id THEN
      RAISE EXCEPTION 'Allocation invoice % does not belong to the payment customer', v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    IF v_inv.status = 'cancelled' THEN
      RAISE EXCEPTION 'Cannot export payment allocated to cancelled invoice %', v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    -- Read invoice mapping (L7 already precedes L8/L9; unlocked read verified below)
    SELECT * INTO v_inv_mapping
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = p_external_company_id
      AND entity_type = 'invoice'
      AND internal_record_id = v_alloc.invoice_id;

    IF NOT FOUND
       OR NULLIF(pg_catalog.btrim(v_inv_mapping.external_id), '') IS NULL
       OR NULLIF(pg_catalog.btrim(COALESCE(v_inv_mapping.external_reference, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Invoice % does not have a verified Tally bill/voucher mapping for the bound company',
        v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    v_alloc_sum := pg_catalog.round(v_alloc_sum + v_alloc.allocated_amount, 2);
    v_alloc_json := v_alloc_json || jsonb_build_array(
      jsonb_build_object(
        'allocation_id', v_alloc.id,
        'invoice_id', v_inv.id,
        'invoice_number', v_inv.invoice_number,
        'tally_invoice_external_id', pg_catalog.btrim(v_inv_mapping.external_id),
        'tally_bill_ref', pg_catalog.btrim(v_inv_mapping.external_reference),
        'amount', pg_catalog.round(v_alloc.allocated_amount, 2)
      )
    );
  END LOOP;

  IF v_alloc_count = 0 THEN
    RAISE EXCEPTION 'Payment must be fully allocated to Tally-mapped invoices before export'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.round(v_alloc_sum, 2) <> pg_catalog.round(v_pay.amount, 2) THEN
    RAISE EXCEPTION 'Payment allocations (%) do not equal payment amount (%)',
      v_alloc_sum, v_pay.amount
      USING ERRCODE = '22023';
  END IF;

  -- L11: Cash/bank ledger mapping must exist explicitly for connection + company + payment_method
  SELECT * INTO v_cash_bank_mapping
  FROM public.tally_ledger_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND pg_catalog.btrim(external_company_id) = p_external_company_id
    AND payment_method = v_pay.payment_method
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cash_bank_mapping.tally_ledger_name), '') IS NULL THEN
    RAISE EXCEPTION 'No Tally cash/bank ledger mapping configured for payment method "%"',
      v_pay.payment_method
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-rcpt-' || pg_catalog.lower(p_payment_id::text) || '-' || pg_catalog.lower(p_connection_id::text);

  RETURN jsonb_build_object(
    'idempotency_key', v_idempotency_key,
    'payment_id', v_pay.id,
    'business_id', p_business_id,
    'connection_id', p_connection_id,
    'external_company_id', p_external_company_id,
    'payment_date', v_pay.payment_date,
    'amount', pg_catalog.round(v_pay.amount, 2),
    'payment_method', v_pay.payment_method,
    'transaction_reference', v_pay.transaction_reference,
    'notes', v_pay.notes,
    'source', v_pay.source,
    'customer_id', v_customer.id,
    'party_ledger_name', COALESCE(NULLIF(pg_catalog.btrim(v_cust_mapping.external_reference), ''), v_customer.name),
    'party_ledger_external_id', pg_catalog.btrim(v_cust_mapping.external_id),
    'cash_bank_ledger_name', v_cash_bank_mapping.tally_ledger_name,
    'cash_bank_ledger_guid', v_cash_bank_mapping.tally_ledger_guid,
    'allocations', v_alloc_json
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_tally_outbound_receipt_snapshot(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Compare accounting-relevant fields between enqueued snapshot and live revalidated snapshot.
CREATE OR REPLACE FUNCTION private.tally_outbound_snapshots_match(
  p_enqueued JSONB,
  p_live JSONB
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    p_enqueued->>'payment_id' IS NOT DISTINCT FROM p_live->>'payment_id'
    AND p_enqueued->>'business_id' IS NOT DISTINCT FROM p_live->>'business_id'
    AND p_enqueued->>'connection_id' IS NOT DISTINCT FROM p_live->>'connection_id'
    AND p_enqueued->>'external_company_id' IS NOT DISTINCT FROM p_live->>'external_company_id'
    AND p_enqueued->>'payment_date' IS NOT DISTINCT FROM p_live->>'payment_date'
    AND p_enqueued->'amount' IS NOT DISTINCT FROM p_live->'amount'
    AND p_enqueued->>'payment_method' IS NOT DISTINCT FROM p_live->>'payment_method'
    AND p_enqueued->>'customer_id' IS NOT DISTINCT FROM p_live->>'customer_id'
    AND p_enqueued->>'party_ledger_name' IS NOT DISTINCT FROM p_live->>'party_ledger_name'
    AND p_enqueued->>'party_ledger_external_id' IS NOT DISTINCT FROM p_live->>'party_ledger_external_id'
    AND p_enqueued->>'cash_bank_ledger_name' IS NOT DISTINCT FROM p_live->>'cash_bank_ledger_name'
    AND p_enqueued->>'cash_bank_ledger_guid' IS NOT DISTINCT FROM p_live->>'cash_bank_ledger_guid'
    AND p_enqueued->'allocations' IS NOT DISTINCT FROM p_live->'allocations';
$$;

REVOKE ALL ON FUNCTION private.tally_outbound_snapshots_match(jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. Outbound Queue RPCs (Enqueue, Claim, Begin-Export Gate, Ack, Fail, Cancel)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enqueue_tally_outbound_payment(
  p_payment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_idempotency_key TEXT;
  v_existing RECORD;
  v_snapshot JSONB;
  v_op_id UUID;
BEGIN
  IF p_payment_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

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

  -- Fail-closed server-side entitlement check (cannot be bypassed by env vars or UI)
  IF NOT private.is_tally_outbound_entitled(v_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE business_id = v_business_id
    AND provider IN ('tally', 'tallyprime')
  ORDER BY CASE WHEN provider = 'tallyprime' THEN 0 ELSE 1 END, id
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No Tally integration connection configured for this business'
      USING ERRCODE = '22023';
  END IF;

  IF v_conn.status NOT IN ('connected', 'syncing', 'sync_failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'Tally connection is not active (status=%)', v_conn.status
      USING ERRCODE = '22023';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before exporting payments'
      USING ERRCODE = '22023';
  END IF;

  -- Fix 4: Check existing deterministic idempotency_key BEFORE building snapshot!
  -- Safe for duplicate clicks and after successful acknowledgement (when source_mappings exists).
  v_idempotency_key := 'rf-rcpt-' || pg_catalog.lower(p_payment_id::text) || '-' || pg_catalog.lower(v_conn.id::text);

  SELECT * INTO v_existing
  FROM public.tally_outbound_operations
  WHERE idempotency_key = v_idempotency_key;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_voucher_guid', v_existing.tally_voucher_guid,
      'tally_voucher_number', v_existing.tally_voucher_number
    );
  END IF;

  -- Strict lock order L5 -> L6 -> L7 -> L8 -> L9 -> L11 inside snapshot builder
  v_snapshot := private.build_tally_outbound_receipt_snapshot(
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_payment_id
  );

  -- Atomic insert with conflict safety for concurrent duplicate enqueue
  INSERT INTO public.tally_outbound_operations (
    business_id,
    connection_id,
    external_company_id,
    payment_id,
    operation_type,
    status,
    idempotency_key,
    payload_snapshot,
    requires_tally_lookup,
    initiated_by,
    next_attempt_at,
    created_at,
    updated_at
  )
  VALUES (
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_payment_id,
    'create_receipt_voucher',
    'pending',
    v_idempotency_key,
    v_snapshot,
    false,
    auth.uid(),
    pg_catalog.now(),
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_op_id;

  IF v_op_id IS NULL THEN
    SELECT * INTO v_existing
    FROM public.tally_outbound_operations
    WHERE idempotency_key = v_idempotency_key;

    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_voucher_guid', v_existing.tally_voucher_guid,
      'tally_voucher_number', v_existing.tally_voucher_number
    );
  END IF;

  INSERT INTO public.tally_outbound_attempts (
    operation_id,
    business_id,
    connection_id,
    payment_id,
    external_company_id,
    attempt_number,
    event_type,
    actor_user_id,
    details
  )
  VALUES (
    v_op_id,
    v_business_id,
    v_conn.id,
    p_payment_id,
    v_bound_company_id,
    0,
    'enqueued',
    auth.uid(),
    jsonb_build_object('source', v_snapshot->>'source', 'amount', v_snapshot->'amount')
  );

  RETURN jsonb_build_object(
    'operation_id', v_op_id,
    'status', 'pending',
    'idempotency_key', v_idempotency_key,
    'already_enqueued', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_tally_outbound_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_tally_outbound_payment(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_tally_outbound_operations(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_limit INTEGER DEFAULT 5,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn RECORD;
  v_agent RECORD;
  v_bound_company_id TEXT;
  v_eff_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 5), 25));
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_op RECORD;
  v_was_expired BOOLEAN;
  v_was_verifying BOOLEAN;
  v_new_token UUID;
  v_claimed JSONB := '[]'::jsonb;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_until TIMESTAMPTZ;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before claiming outbound operations';
  END IF;

  SELECT * INTO v_agent
  FROM public.sync_agents
  WHERE id = p_agent_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR SHARE;
  IF NOT FOUND OR v_agent.status <> 'active' THEN
    RAISE EXCEPTION 'Inactive or mismatched sync agent rejected';
  END IF;

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  -- L11: Claim lease via SKIP LOCKED. Agent MUST call begin_tally_outbound_export()
  -- to revalidate live payment data and enter 'verifying' before sending to TallyPrime.
  FOR v_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND (
        (status IN ('pending', 'retryable_failed') AND next_attempt_at <= v_now)
        OR (status IN ('claimed', 'verifying') AND claimed_until IS NOT NULL AND claimed_until <= v_now)
      )
      AND attempt_count < max_attempts
    ORDER BY created_at ASC, id ASC
    LIMIT v_eff_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    v_was_expired := v_op.status IN ('claimed', 'verifying');
    v_was_verifying := v_op.status = 'verifying' OR v_op.requires_tally_lookup;
    v_new_token := pg_catalog.gen_random_uuid();

    IF v_was_expired THEN
      INSERT INTO public.tally_outbound_attempts (
        operation_id, business_id, connection_id, payment_id, external_company_id,
        attempt_number, event_type, agent_id, details
      )
      VALUES (
        v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
        v_op.attempt_count, 'lease_recovered', p_agent_id,
        jsonb_build_object(
          'previous_agent_id', v_op.claimed_by_agent_id,
          'previous_status', v_op.status,
          'expired_at', v_op.claimed_until,
          'requires_tally_lookup', v_was_verifying
        )
      );
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'claimed',
        requires_tally_lookup = v_was_verifying,
        claimed_by_agent_id = p_agent_id,
        claim_token = v_new_token,
        claimed_at = v_now,
        claimed_until = v_lease_until,
        attempt_count = v_op.attempt_count + 1,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, external_company_id,
      attempt_number, event_type, agent_id, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
      v_op.attempt_count + 1, 'claimed', p_agent_id,
      jsonb_build_object(
        'lease_until', v_lease_until,
        'lease_recovered', v_was_expired,
        'requires_tally_lookup', v_was_verifying
      )
    );

    v_claimed := v_claimed || jsonb_build_array(
      jsonb_build_object(
        'operation_id', v_op.id,
        'claim_token', v_new_token,
        'operation_type', v_op.operation_type,
        'idempotency_key', v_op.idempotency_key,
        'attempt_count', v_op.attempt_count + 1,
        'max_attempts', v_op.max_attempts,
        'claimed_until', v_lease_until,
        'requires_tally_lookup', v_was_verifying,
        'payload_snapshot', v_op.payload_snapshot
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'operations', v_claimed,
    'claimed_count', jsonb_array_length(v_claimed)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer)
  TO service_role;

-- Explicit pre-export gate (claimed -> verifying):
-- Acquires L1 -> L2 -> L5 -> L6 -> L7 -> L8 -> L9 -> L11 strictly in order,
-- revalidates live payment & Tally mappings, blocks cancelled/reversed payments
-- and stale snapshots, and sets requires_tally_lookup = true for timeout safety.
CREATE OR REPLACE FUNCTION public.begin_tally_outbound_export(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_agent RECORD;
  v_pre_payment_id UUID;
  v_fresh_snapshot JSONB;
  v_validation_err TEXT := NULL;
  v_is_cancelled BOOLEAN := false;
  v_op RECORD;
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_until TIMESTAMPTZ;
  v_term_status TEXT;
  v_term_code TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  -- Unlocked lookup purely to resolve payment_id before acquiring L1 -> L2 -> L5 -> L6 -> L7 -> L8 -> L9 -> L11
  SELECT payment_id INTO v_pre_payment_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  IF v_conn.status NOT IN ('connected', 'syncing', 'sync_failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'Tally connection is not active (status=%)', v_conn.status
      USING ERRCODE = '22023';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before exporting payments';
  END IF;

  SELECT * INTO v_agent
  FROM public.sync_agents
  WHERE id = p_agent_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR SHARE;
  IF NOT FOUND OR v_agent.status <> 'active' THEN
    RAISE EXCEPTION 'Inactive or mismatched sync agent rejected';
  END IF;

  -- Revalidate live payment, customer, allocations, invoices, and mappings (L5 -> L6 -> L7 -> L8 -> L9 -> L11).
  BEGIN
    v_fresh_snapshot := private.build_tally_outbound_receipt_snapshot(
      p_business_id,
      p_connection_id,
      v_bound_company_id,
      v_pre_payment_id
    );
  EXCEPTION WHEN OTHERS THEN
    v_validation_err := SQLERRM;
    SELECT COALESCE(is_cancelled, false) INTO v_is_cancelled
    FROM public.payments
    WHERE id = v_pre_payment_id AND business_id = p_business_id;
  END;

  -- L11: Lock outbound operation and validate active claim lease & token
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.payment_id IS DISTINCT FROM v_pre_payment_id THEN
    RAISE EXCEPTION 'Outbound operation payment changed concurrently' USING ERRCODE = '40001';
  END IF;

  IF v_op.status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', 'cancelled',
      'error_code', COALESCE(v_op.last_error_code, 'cancelled_before_export'),
      'error_message', COALESCE(v_op.last_error, 'Operation was cancelled before export')
    );
  END IF;

  IF v_op.status <> 'claimed'
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token
     OR (v_op.claimed_until IS NOT NULL AND v_op.claimed_until <= v_now) THEN
    RAISE EXCEPTION 'Stale, expired, or unauthorized claim token for outbound export'
      USING ERRCODE = '40001';
  END IF;

  IF v_validation_err IS NOT NULL THEN
    IF v_is_cancelled THEN
      v_term_status := 'cancelled';
      v_term_code := 'payment_reversed_before_export';
    ELSE
      v_term_status := 'dead_letter';
      v_term_code := 'pre_export_validation_failed';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = v_term_status,
        claim_token = NULL,
        claimed_until = NULL,
        last_error_code = v_term_code,
        last_error = pg_catalog.left(v_validation_err, 500),
        cancelled_at = CASE WHEN v_term_status = 'cancelled' THEN v_now ELSE cancelled_at END,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
      v_op.attempt_count, v_term_status, p_agent_id, v_term_code, pg_catalog.left(v_validation_err, 500)
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', v_term_status,
      'error_code', v_term_code,
      'error_message', pg_catalog.left(v_validation_err, 500)
    );
  END IF;

  -- Fix 3: Reject stale snapshots if payment or Tally mappings changed after enqueue
  IF NOT private.tally_outbound_snapshots_match(v_op.payload_snapshot, v_fresh_snapshot) THEN
    UPDATE public.tally_outbound_operations
    SET status = 'dead_letter',
        claim_token = NULL,
        claimed_until = NULL,
        last_error_code = 'stale_payment_snapshot',
        last_error = 'Payment or Tally mapping changed after enqueue; export aborted to prevent stale accounting data.',
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
      v_op.attempt_count, 'dead_letter', p_agent_id, 'stale_payment_snapshot',
      'Payment or Tally mapping changed after enqueue; export aborted to prevent stale accounting data.'
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', 'dead_letter',
      'error_code', 'stale_payment_snapshot',
      'error_message', 'Payment or Tally mapping changed after enqueue; export aborted to prevent stale accounting data.'
    );
  END IF;

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  UPDATE public.tally_outbound_operations
  SET status = 'verifying',
      requires_tally_lookup = true,
      export_started_at = COALESCE(export_started_at, v_now),
      claimed_until = v_lease_until,
      updated_at = v_now
  WHERE id = v_op.id;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, external_company_id,
    attempt_number, event_type, agent_id, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
    v_op.attempt_count, 'verifying', p_agent_id,
    jsonb_build_object('lease_until', v_lease_until, 'requires_tally_lookup', true)
  );

  RETURN jsonb_build_object(
    'allowed', true,
    'operation_id', v_op.id,
    'status', 'verifying',
    'claim_token', v_op.claim_token,
    'claimed_until', v_lease_until,
    'requires_tally_lookup', true,
    'payload_snapshot', v_fresh_snapshot
  );
END;
$$;

REVOKE ALL ON FUNCTION public.begin_tally_outbound_export(uuid, uuid, uuid, uuid, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_tally_outbound_export(uuid, uuid, uuid, uuid, uuid, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.ack_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT DEFAULT NULL,
  p_tally_voucher_number TEXT DEFAULT NULL,
  p_created_in_tally BOOLEAN DEFAULT true,
  p_verified_in_tally BOOLEAN DEFAULT true
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_payment_id UUID;
  v_op RECORD;
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_existing_sm RECORD;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF v_guid IS NULL THEN
    RAISE EXCEPTION 'Verified Tally voucher GUID is required to acknowledge success'
      USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_verified_in_tally, false) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Voucher must be verified in TallyPrime before acknowledging success'
      USING ERRCODE = '22023';
  END IF;

  -- Unlocked lookup purely to resolve payment_id before strict L1 -> L2 -> L6 -> L7 -> L11 locking
  SELECT payment_id INTO v_pre_payment_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- Fix 1: Strict global lock order L1 -> L2 -> L6 -> L7 -> L11
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  PERFORM 1 FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  PERFORM 1 FROM public.payments
  WHERE id = v_pre_payment_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;

  SELECT * INTO v_existing_sm
  FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND entity_type = 'payment'
    AND (
      NULLIF(pg_catalog.btrim(external_id), '') = v_guid
      OR internal_record_id = v_pre_payment_id
    )
  ORDER BY id
  LIMIT 1
  FOR UPDATE;

  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.payment_id IS DISTINCT FROM v_pre_payment_id THEN
    RAISE EXCEPTION 'Outbound operation payment changed concurrently' USING ERRCODE = '40001';
  END IF;

  -- Idempotent replay on already-succeeded operation with same GUID
  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid THEN
      RETURN jsonb_build_object(
        'operation_id', v_op.id,
        'status', 'succeeded',
        'already_acknowledged', true,
        'tally_voucher_guid', v_op.tally_voucher_guid
      );
    END IF;
    RAISE EXCEPTION 'Operation already succeeded with a different Tally voucher GUID'
      USING ERRCODE = '23505';
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  IF v_existing_sm.id IS NOT NULL
     AND v_existing_sm.internal_record_id IS DISTINCT FROM v_op.payment_id THEN
    RAISE EXCEPTION 'Tally voucher GUID % is already mapped to a different payment %',
      v_guid, v_existing_sm.internal_record_id
      USING ERRCODE = '23505';
  END IF;

  -- Mark operation succeeded before inserting source_mappings so
  -- validate_source_mapping_ownership() verifies the exact bound voucher GUID.
  UPDATE public.tally_outbound_operations
  SET status = 'succeeded',
      requires_tally_lookup = false,
      tally_voucher_guid = v_guid,
      tally_voucher_master_id = v_master_id,
      tally_voucher_number = v_vch_num,
      verified_at = v_now,
      completed_at = v_now,
      claimed_until = NULL,
      last_error_code = NULL,
      last_error = NULL,
      updated_at = v_now
  WHERE id = v_op.id;

  IF v_existing_sm.id IS NOT NULL THEN
    UPDATE public.source_mappings
    SET external_reference = COALESCE(v_vch_num, external_reference),
        last_synced_at = v_now
    WHERE id = v_existing_sm.id;
  ELSE
    INSERT INTO public.source_mappings (
      business_id,
      connection_id,
      entity_type,
      external_company_id,
      external_id,
      external_reference,
      internal_record_id,
      last_synced_at
    )
    VALUES (
      v_op.business_id,
      v_op.connection_id,
      'payment',
      pg_catalog.btrim(v_op.external_company_id),
      v_guid,
      v_vch_num,
      v_op.payment_id,
      v_now
    );
  END IF;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, external_company_id,
    attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
    v_op.attempt_count, 'succeeded', p_agent_id,
    COALESCE(p_created_in_tally, true), true,
    jsonb_build_object(
      'tally_voucher_guid', v_guid,
      'tally_voucher_master_id', v_master_id,
      'tally_voucher_number', v_vch_num
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'status', 'succeeded',
    'already_acknowledged', false,
    'tally_voucher_guid', v_guid,
    'tally_voucher_number', v_vch_num
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean)
  TO service_role;

CREATE OR REPLACE FUNCTION public.fail_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_error_code TEXT,
  p_error_message TEXT,
  p_permanent BOOLEAN DEFAULT false,
  p_retry_after_seconds INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_op RECORD;
  v_new_status TEXT;
  v_safe_code TEXT := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_error_code), ''), 'outbound_error'), 80);
  v_safe_msg TEXT := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_error_message), ''), 'Outbound Tally sync failed'), 500);
  v_backoff_secs INTEGER;
  v_next_at TIMESTAMPTZ := pg_catalog.now();
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_keep_lookup BOOLEAN;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  -- L1 -> L2 -> L11
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  PERFORM 1 FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  -- Never assume a failed HTTP/network response during 'verifying' means Tally did not create the voucher.
  v_keep_lookup := v_op.status = 'verifying'
    OR v_op.requires_tally_lookup
    OR v_safe_code IN ('ambiguous_timeout', 'tally_timeout', 'network_error');

  IF COALESCE(p_permanent, false) OR v_op.attempt_count >= v_op.max_attempts THEN
    v_new_status := 'dead_letter';
  ELSE
    v_new_status := 'retryable_failed';
    v_backoff_secs := GREATEST(30, LEAST(COALESCE(p_retry_after_seconds, 60), 3600));
    v_next_at := v_now + pg_catalog.make_interval(secs => v_backoff_secs);
  END IF;

  UPDATE public.tally_outbound_operations
  SET status = v_new_status,
      requires_tally_lookup = v_keep_lookup,
      claim_token = NULL,
      claimed_until = NULL,
      next_attempt_at = v_next_at,
      last_error_code = v_safe_code,
      last_error = v_safe_msg,
      completed_at = CASE WHEN v_new_status = 'dead_letter' THEN v_now ELSE NULL END,
      updated_at = v_now
  WHERE id = v_op.id;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, external_company_id,
    attempt_number, event_type, agent_id, error_code, error_message, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
    v_op.attempt_count, v_new_status, p_agent_id, v_safe_code, v_safe_msg,
    jsonb_build_object(
      'permanent', COALESCE(p_permanent, false),
      'next_attempt_at', v_next_at,
      'requires_tally_lookup', v_keep_lookup
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'status', v_new_status,
    'attempt_count', v_op.attempt_count,
    'requires_tally_lookup', v_keep_lookup,
    'next_attempt_at', v_next_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fail_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, boolean, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.cancel_tally_outbound_operation(
  p_operation_id UUID,
  p_reason TEXT DEFAULT 'Cancelled before export'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_op RECORD;
  v_safe_reason TEXT := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Cancelled before export'), 300);
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF p_operation_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L11
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_op.status = 'cancelled' THEN
    RETURN jsonb_build_object('operation_id', v_op.id, 'status', 'cancelled', 'already_cancelled', true);
  END IF;

  IF v_op.status NOT IN ('pending', 'retryable_failed', 'claimed') THEN
    RAISE EXCEPTION 'Cannot cancel outbound operation in status "%"', v_op.status
      USING ERRCODE = '55000';
  END IF;

  UPDATE public.tally_outbound_operations
  SET status = 'cancelled',
      claim_token = NULL,
      claimed_until = NULL,
      cancelled_at = v_now,
      completed_at = v_now,
      last_error_code = 'cancelled_by_user',
      last_error = v_safe_reason,
      updated_at = v_now
  WHERE id = v_op.id;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, external_company_id,
    attempt_number, event_type, actor_user_id, error_code, error_message
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
    v_op.attempt_count, 'cancelled', auth.uid(), 'cancelled_by_user', v_safe_reason
  );

  RETURN jsonb_build_object('operation_id', v_op.id, 'status', 'cancelled', 'already_cancelled', false);
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_tally_outbound_operation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_tally_outbound_operation(uuid, text) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 9. Payment Reversal Trigger (Strict L10 -> L11 Order; Pre- vs Post-Export)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.handle_payment_reversal_outbound()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_review_op RECORD;
  v_op RECORD;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_existing_issue_id UUID;
BEGIN
  IF NOT (COALESCE(OLD.is_cancelled, false) = false AND COALESCE(NEW.is_cancelled, false) = true) THEN
    RETURN NEW;
  END IF;

  -- Caller already holds L1 (businesses) and L6 (payments FOR UPDATE) [+ L8/L9].
  -- Concurrent reversals and begin_tally_outbound_export() serialize on L6, so
  -- the set of outbound ops and their statuses cannot change while this trigger runs.
  --
  -- Phase A (L10 ONLY — before acquiring any L11 lock):
  -- Lock any existing open outbound_reversal_review issue (L10) first.
  SELECT id INTO v_existing_issue_id
  FROM public.reconciliation_issues
  WHERE business_id = NEW.business_id
    AND issue_type = 'outbound_reversal_review'
    AND entity_type = 'payment'
    AND internal_record_id = NEW.id
    AND status = 'open'
  ORDER BY id
  LIMIT 1
  FOR UPDATE;

  -- Perform unlocked reads for ALL potentially exported operations
  -- ('verifying', 'succeeded', 'dead_letter') and complete all L10
  -- INSERT/UPDATE work BEFORE acquiring any L11 lock in Phase B.
  FOR v_review_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE payment_id = NEW.id
      AND business_id = NEW.business_id
      AND status IN ('verifying', 'succeeded', 'dead_letter')
    ORDER BY CASE status WHEN 'succeeded' THEN 0 WHEN 'verifying' THEN 1 ELSE 2 END, id
  LOOP
    IF v_existing_issue_id IS NOT NULL THEN
      UPDATE public.reconciliation_issues
      SET description = 'RecoverFlow payment was reversed after outbound Tally sync (' || v_review_op.status || '). Manual review in TallyPrime is required; RecoverFlow will not delete or alter the Tally voucher.',
          expected_value = NEW.amount,
          actual_value = 0.00,
          external_id = COALESCE(v_review_op.tally_voucher_guid, external_id),
          external_reference = COALESCE(v_review_op.tally_voucher_number, external_reference),
          details = COALESCE(details, '{}'::jsonb) || jsonb_build_object(
            'outbound_operation_id', v_review_op.id,
            'outbound_status', v_review_op.status,
            'external_company_id', v_review_op.external_company_id,
            'tally_voucher_guid', v_review_op.tally_voucher_guid,
            'tally_voucher_number', v_review_op.tally_voucher_number,
            'reversed_at', v_now
          )
      WHERE id = v_existing_issue_id;
    ELSE
      INSERT INTO public.reconciliation_issues (
        business_id,
        connection_id,
        issue_type,
        entity_type,
        internal_record_id,
        external_id,
        external_reference,
        description,
        expected_value,
        actual_value,
        details,
        status
      )
      VALUES (
        v_review_op.business_id,
        v_review_op.connection_id,
        'outbound_reversal_review',
        'payment',
        v_review_op.payment_id,
        v_review_op.tally_voucher_guid,
        v_review_op.tally_voucher_number,
        'RecoverFlow payment was reversed after outbound Tally sync (' || v_review_op.status || '). Manual review in TallyPrime is required; RecoverFlow will not delete or alter the Tally voucher.',
        NEW.amount,
        0.00,
        jsonb_build_object(
          'outbound_operation_id', v_review_op.id,
          'outbound_status', v_review_op.status,
          'external_company_id', v_review_op.external_company_id,
          'tally_voucher_guid', v_review_op.tally_voucher_guid,
          'tally_voucher_number', v_review_op.tally_voucher_number,
          'reversed_at', v_now
        ),
        'open'
      )
      RETURNING id INTO v_existing_issue_id;
    END IF;
  END LOOP;

  -- Phase B (L11 ONLY — no further L10 operations after this lock):
  FOR v_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE payment_id = NEW.id
      AND business_id = NEW.business_id
    ORDER BY id
    FOR UPDATE
  LOOP
    -- Pre-export operations ('pending', 'retryable_failed', 'claimed') have NOT
    -- passed begin_tally_outbound_export(), so cancel them automatically.
    IF v_op.status IN ('pending', 'retryable_failed', 'claimed') THEN
      UPDATE public.tally_outbound_operations
      SET status = 'cancelled',
          claim_token = NULL,
          claimed_until = NULL,
          cancelled_at = v_now,
          completed_at = v_now,
          last_error_code = 'payment_reversed_before_export',
          last_error = 'Payment was reversed before Tally export; operation cancelled automatically.',
          updated_at = v_now
      WHERE id = v_op.id;

      INSERT INTO public.tally_outbound_attempts (
        operation_id, business_id, connection_id, payment_id, external_company_id,
        attempt_number, event_type, error_code, error_message
      )
      VALUES (
        v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
        v_op.attempt_count, 'cancelled', 'payment_reversed_before_export',
        'Payment was reversed before Tally export; operation cancelled automatically.'
      );
    ELSIF v_op.status IN ('verifying', 'succeeded', 'dead_letter') THEN
      -- Post-export / in-flight operations are preserved; never auto-delete or alter Tally vouchers.
      INSERT INTO public.tally_outbound_attempts (
        operation_id, business_id, connection_id, payment_id, external_company_id,
        attempt_number, event_type, error_code, error_message, details
      )
      VALUES (
        v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
        v_op.attempt_count, 'reversal_detected', 'payment_reversed_after_export',
        'Payment reversed after outbound operation entered status ' || v_op.status || '; manual Tally review required.',
        jsonb_build_object(
          'outbound_status', v_op.status,
          'tally_voucher_guid', v_op.tally_voucher_guid,
          'reconciliation_issue_id', v_existing_issue_id
        )
      );
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_payment_reversal_outbound() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_handle_payment_reversal_outbound ON public.payments;
CREATE TRIGGER trg_handle_payment_reversal_outbound
  AFTER UPDATE OF is_cancelled ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_payment_reversal_outbound();

-- ----------------------------------------------------------------------------
-- 9b. Allow Verified Outbound Receipt Mappings in validate_source_mapping_ownership()
-- ----------------------------------------------------------------------------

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
      IF NOT (
        lower(COALESCE(v_pay.source, '')) IN ('manual', 'excel', 'csv')
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = NEW.business_id
            AND op.connection_id = NEW.connection_id
            AND pg_catalog.btrim(op.external_company_id) = NEW.external_company_id
            AND op.payment_id = NEW.internal_record_id
            AND op.operation_type = 'create_receipt_voucher'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_voucher_guid) = NEW.external_id
        )
      ) THEN
        RAISE EXCEPTION 'Non-Tally payment % cannot be bound to Tally source_mappings', NEW.internal_record_id;
      END IF;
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

-- ----------------------------------------------------------------------------
-- 10. Extend cascade_business_financial_cleanup() with Outbound Tables (L11)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cascade_business_financial_cleanup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  -- Acquire monotonic locks L2..L11 upfront matching global lock order
  PERFORM 1 FROM public.integration_connections WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.business_settings WHERE business_id = OLD.id FOR UPDATE;
  PERFORM 1 FROM public.sync_field_conflicts WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.customers WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.source_mappings WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.payment_allocations WHERE business_id = OLD.id ORDER BY invoice_id, id FOR UPDATE;
  PERFORM 1 FROM public.invoices WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.reconciliation_issues WHERE business_id = OLD.id ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.tally_outbound_operations WHERE business_id = OLD.id ORDER BY id FOR UPDATE;

  PERFORM private.enter_manual_edit_bypass('business_cascade_delete', OLD.id);
  BEGIN
    DELETE FROM public.tally_outbound_attempts WHERE business_id = OLD.id;
    DELETE FROM public.tally_outbound_operations WHERE business_id = OLD.id;
    DELETE FROM public.tally_ledger_mappings WHERE business_id = OLD.id;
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

COMMIT;
