-- ============================================================================
-- Migration 022: Phase 3A — Outbound Sales Voucher Cancellation Database Foundation
-- ============================================================================
-- Safety & Accounting Guarantees:
--   1. Adds separate disabled-by-default cancellation gates:
--      - private.tally_outbound_staging_allowlist.sales_voucher_cancel_enabled (DEFAULT false)
--      - public.sync_agents.allowed_outbound_types allows 'cancel_sales_voucher' (DEFAULT excludes it)
--      - public.get_tally_outbound_entitlement_status returns sales_voucher_cancel_enabled & has_compatible_sales_cancel_agent
--   2. Adds private.build_tally_outbound_sales_cancel_snapshot and
--      public.enqueue_tally_outbound_sales_cancellation(p_invoice_id, p_reason).
--   3. Preserves original RecoverFlow invoice, source_mappings, tally_voucher_guid,
--      tally_bill_ref, and attempt history; never marks invoice cancelled on enqueue.
--   4. Extends claim, begin_export, ack (requiring verified cancellation evidence),
--      and concurrency guards to block payments, edits, and conflicting ops while
--      cancellation is pending/ambiguous.
--   5. Preserves Migration 020/013 overload signatures and existing receipt/customer/sales behavior.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Extend Operation Types, Agent Capabilities & Separate Cancellation Gate
-- ----------------------------------------------------------------------------

ALTER TABLE public.sync_agents
  DROP CONSTRAINT IF EXISTS sync_agents_allowed_outbound_types_check;
ALTER TABLE public.sync_agents
  ADD CONSTRAINT sync_agents_allowed_outbound_types_check
  CHECK (
    allowed_outbound_types <@ ARRAY[
      'create_receipt_voucher',
      'create_customer_ledger',
      'create_sales_voucher',
      'cancel_sales_voucher'
    ]::TEXT[]
  );

ALTER TABLE private.tally_outbound_staging_allowlist
  ADD COLUMN IF NOT EXISTS sales_voucher_cancel_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_operation_type_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_operation_type_check
  CHECK (operation_type IN (
    'create_receipt_voucher',
    'create_customer_ledger',
    'create_sales_voucher',
    'cancel_sales_voucher'
  ));

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_entity_target_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_entity_target_check CHECK (
    (operation_type = 'create_receipt_voucher' AND payment_id IS NOT NULL AND customer_id IS NULL AND invoice_id IS NULL)
    OR
    (operation_type = 'create_customer_ledger' AND customer_id IS NOT NULL AND payment_id IS NULL AND invoice_id IS NULL)
    OR
    (operation_type IN ('create_sales_voucher', 'cancel_sales_voucher') AND invoice_id IS NOT NULL AND payment_id IS NULL AND customer_id IS NULL)
  );

-- ----------------------------------------------------------------------------
-- 2. Cancellation Entitlement Helper & Read-Only Status Projection
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.is_tally_outbound_sales_cancel_entitled(
  p_business_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
  SELECT COALESCE(
    p_business_id IS NOT NULL
    AND private.is_tally_outbound_entitled(p_business_id)
    AND EXISTS (
      SELECT 1
      FROM private.tally_outbound_staging_allowlist a
      WHERE a.business_id = p_business_id
        AND a.environment = 'staging'
        AND a.project_ref = 'oxmxzisoysquoabnvlwu'
        AND a.sales_voucher_cancel_enabled = true
    ),
    false
  );
$$;

REVOKE ALL ON FUNCTION private.is_tally_outbound_sales_cancel_entitled(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_tally_outbound_entitlement_status(
  p_business_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_enabled BOOLEAN;
  v_sales_enabled BOOLEAN := false;
  v_has_sales_agent BOOLEAN := false;
  v_cancel_enabled BOOLEAN := false;
  v_has_cancel_agent BOOLEAN := false;
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_has_business_access(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  v_enabled := private.is_tally_outbound_entitled(p_business_id);

  IF v_enabled THEN
    SELECT
      COALESCE(a.sales_voucher_export_enabled, false),
      COALESCE(a.sales_voucher_cancel_enabled, false)
    INTO v_sales_enabled, v_cancel_enabled
    FROM private.tally_outbound_staging_allowlist a
    WHERE a.business_id = p_business_id
      AND a.environment = 'staging'
      AND a.project_ref = 'oxmxzisoysquoabnvlwu'
    LIMIT 1;

    SELECT
      EXISTS (
        SELECT 1
        FROM public.sync_agents sa
        WHERE sa.business_id = p_business_id
          AND sa.status = 'active'
          AND 'create_sales_voucher' = ANY(sa.allowed_outbound_types)
      ),
      EXISTS (
        SELECT 1
        FROM public.sync_agents sa
        WHERE sa.business_id = p_business_id
          AND sa.status = 'active'
          AND 'cancel_sales_voucher' = ANY(sa.allowed_outbound_types)
      )
    INTO v_has_sales_agent, v_has_cancel_agent;
  END IF;

  RETURN jsonb_build_object(
    'enabled', v_enabled,
    'reason', CASE
      WHEN v_enabled THEN 'staging_allowlist_enabled'
      ELSE 'outbound_entitlement_not_configured'
    END,
    'sales_voucher_export_enabled', COALESCE(v_sales_enabled, false),
    'has_compatible_sales_agent', COALESCE(v_has_sales_agent, false),
    'sales_voucher_cancel_enabled', COALESCE(v_cancel_enabled, false),
    'has_compatible_sales_cancel_agent', COALESCE(v_has_cancel_agent, false)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Cancellation Snapshot Builder & Enqueue RPC (Strict L5 -> L7 -> L9 -> L11)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.build_tally_outbound_sales_cancel_snapshot(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_invoice_id UUID,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_clean_reason TEXT := NULLIF(pg_catalog.btrim(p_reason), '');
  v_pre_customer_id UUID;
  v_cust RECORD;
  v_cust_mapping RECORD;
  v_inv_sm RECORD;
  v_inv_sm_count INTEGER := 0;
  v_inv RECORD;
  v_export_op RECORD;
  v_idempotency_key TEXT;
BEGIN
  IF v_clean_reason IS NULL OR pg_catalog.length(v_clean_reason) < 3 OR pg_catalog.length(v_clean_reason) > 500 THEN
    RAISE EXCEPTION 'Explicit cancellation reason (3-500 characters) is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT customer_id INTO v_pre_customer_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND business_id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  -- L5: Lock customer row first (global order L1 -> L2 -> L5 -> L7 -> L9 -> L11)
  SELECT * INTO v_cust
  FROM public.customers
  WHERE id = v_pre_customer_id
    AND business_id = p_business_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found for invoice';
  END IF;

  -- L7: Verify customer mapping + unique verified invoice source mapping
  SELECT * INTO v_cust_mapping
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
    AND sm.entity_type = 'customer'
    AND sm.internal_record_id = v_cust.id
  ORDER BY sm.id
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cust_mapping.external_id), '') IS NULL THEN
    RAISE EXCEPTION 'Customer mapping is missing for this Tally company'
      USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_inv_sm_count
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
    AND sm.entity_type = 'invoice'
    AND sm.internal_record_id = p_invoice_id;

  IF v_inv_sm_count = 0 THEN
    RAISE EXCEPTION 'Invoice is not mapped to an exported Tally Sales Voucher'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv_sm_count > 1 THEN
    RAISE EXCEPTION 'Ambiguous invoice source_mappings exist for Tally cancellation'
      USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_inv_sm
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
    AND sm.entity_type = 'invoice'
    AND sm.internal_record_id = p_invoice_id
  FOR SHARE;

  IF NULLIF(pg_catalog.btrim(v_inv_sm.external_id), '') IS NULL
     OR NULLIF(pg_catalog.btrim(v_inv_sm.tally_bill_ref), '') IS NULL THEN
    RAISE EXCEPTION 'Verified Tally voucher GUID and bill reference are required for cancellation'
      USING ERRCODE = '22023';
  END IF;

  -- L9: Lock invoice row
  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = p_invoice_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF v_inv.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Concurrent invoice customer change; retry cancellation'
      USING ERRCODE = '40001';
  END IF;

  IF lower(COALESCE(v_inv.source, '')) <> 'manual' THEN
    RAISE EXCEPTION 'Only manually created RecoverFlow invoices exported to Tally can be cancelled via Phase 3'
      USING ERRCODE = '22023';
  END IF;

  IF v_inv.status NOT IN ('unpaid', 'overdue') OR COALESCE(v_inv.tally_cancelled, false) THEN
    RAISE EXCEPTION 'Only unpaid, non-cancelled invoices can be cancelled in Tally (status=%)', v_inv.status
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_inv.paid_amount, 0) > 0
     OR EXISTS (
       SELECT 1
       FROM public.payment_allocations pa
       JOIN public.payments p ON p.id = pa.payment_id
       WHERE pa.invoice_id = p_invoice_id
         AND NOT COALESCE(p.is_cancelled, false)
     )
     OR EXISTS (
       SELECT 1
       FROM public.payments p
       WHERE p.invoice_id = p_invoice_id
         AND NOT COALESCE(p.is_cancelled, false)
     ) THEN
    RAISE EXCEPTION 'Cannot cancel an invoice with recorded payments or allocations'
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_inv.manually_edited_after_sync, false) THEN
    RAISE EXCEPTION 'Externally or manually modified invoice requires reconciliation before cancellation'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.reconciliation_issues ri
    WHERE ri.business_id = p_business_id
      AND ri.connection_id = p_connection_id
      AND ri.internal_record_id = p_invoice_id
      AND ri.status = 'open'
      AND ri.issue_type <> 'missing_bill_details'
  ) OR EXISTS (
    SELECT 1
    FROM public.sync_field_conflicts sfc
    WHERE sfc.business_id = p_business_id
      AND sfc.internal_record_id = p_invoice_id
      AND sfc.status = 'pending'
  ) THEN
    RAISE EXCEPTION 'Invoice has unresolved Tally discrepancies or conflicts and cannot be cancelled automatically'
      USING ERRCODE = '22023';
  END IF;

  -- L11: Verify succeeded outbound export and zero conflicting unresolved operations
  SELECT * INTO v_export_op
  FROM public.tally_outbound_operations op
  WHERE op.business_id = p_business_id
    AND op.connection_id = p_connection_id
    AND pg_catalog.btrim(op.external_company_id) = p_external_company_id
    AND op.invoice_id = p_invoice_id
    AND op.operation_type = 'create_sales_voucher'
    AND op.status = 'succeeded'
    AND pg_catalog.btrim(op.tally_voucher_guid) = pg_catalog.btrim(v_inv_sm.external_id)
  ORDER BY op.created_at DESC
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verified succeeded outbound Sales Voucher export is required before cancellation'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.tally_outbound_operations op
    WHERE op.business_id = p_business_id
      AND op.connection_id = p_connection_id
      AND op.invoice_id = p_invoice_id
      AND op.operation_type = 'create_sales_voucher'
      AND (
        op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
        OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
      )
  ) THEN
    RAISE EXCEPTION 'Conflicting outbound invoice export operation is still unresolved'
      USING ERRCODE = '40001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.tally_outbound_operations op
    JOIN public.payments p ON p.id = op.payment_id
    WHERE op.business_id = p_business_id
      AND op.operation_type = 'create_receipt_voucher'
      AND (
        p.invoice_id = p_invoice_id
        OR EXISTS (
          SELECT 1 FROM public.payment_allocations pa
          WHERE pa.payment_id = p.id AND pa.invoice_id = p_invoice_id
        )
      )
      AND (
        op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
        OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
      )
  ) THEN
    RAISE EXCEPTION 'Conflicting outbound receipt operation exists for this invoice'
      USING ERRCODE = '40001';
  END IF;

  v_idempotency_key := 'rf-inv-cancel-' || pg_catalog.lower(p_invoice_id::text) || '-' || pg_catalog.lower(p_connection_id::text);

  RETURN jsonb_build_object(
    'idempotency_key', v_idempotency_key,
    'business_id', p_business_id,
    'connection_id', p_connection_id,
    'external_company_id', p_external_company_id,
    'invoice_id', v_inv.id,
    'invoice_number', v_inv.invoice_number,
    'invoice_date', v_inv.invoice_date::text,
    'total_amount', pg_catalog.round(v_inv.total_amount, 2),
    'tally_voucher_guid', pg_catalog.btrim(v_inv_sm.external_id),
    'tally_voucher_number', COALESCE(NULLIF(pg_catalog.btrim(v_export_op.tally_voucher_number), ''), NULLIF(pg_catalog.btrim(v_inv_sm.external_reference), '')),
    'tally_bill_ref', pg_catalog.btrim(v_inv_sm.tally_bill_ref),
    'party_ledger_name', COALESCE(NULLIF(pg_catalog.btrim(v_cust_mapping.external_reference), ''), pg_catalog.btrim(v_cust.name)),
    'party_ledger_guid', pg_catalog.btrim(v_cust_mapping.external_id),
    'cancellation_reason', v_clean_reason
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_tally_outbound_sales_cancel_snapshot(uuid, uuid, text, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enqueue_tally_outbound_sales_cancellation(
  p_invoice_id UUID,
  p_reason TEXT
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
  IF p_invoice_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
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

  IF NOT private.is_tally_outbound_sales_cancel_entitled(v_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally Sales Voucher cancellation is not enabled for this business'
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
    RAISE EXCEPTION 'Tally company binding is required before cancelling Tally invoices'
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-inv-cancel-' || pg_catalog.lower(p_invoice_id::text) || '-' || pg_catalog.lower(v_conn.id::text);

  SELECT * INTO v_existing
  FROM public.tally_outbound_operations
  WHERE idempotency_key = v_idempotency_key;

  IF FOUND THEN
    IF v_existing.business_id <> v_business_id
       OR v_existing.connection_id <> v_conn.id
       OR v_existing.invoice_id IS DISTINCT FROM p_invoice_id
       OR v_existing.operation_type <> 'cancel_sales_voucher' THEN
      RAISE EXCEPTION 'Conflicting outbound cancellation operation exists for idempotency key'
        USING ERRCODE = '23505';
    END IF;
    IF pg_catalog.btrim(v_existing.external_company_id) <> v_bound_company_id THEN
      RAISE EXCEPTION 'Outbound cancellation operation already exists for a different Tally company'
        USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_voucher_guid', v_existing.tally_voucher_guid,
      'tally_voucher_number', v_existing.tally_voucher_number
    );
  END IF;

  v_snapshot := private.build_tally_outbound_sales_cancel_snapshot(
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_invoice_id,
    p_reason
  );

  INSERT INTO public.tally_outbound_operations (
    business_id,
    connection_id,
    external_company_id,
    invoice_id,
    operation_type,
    status,
    idempotency_key,
    payload_snapshot,
    tally_voucher_guid,
    tally_voucher_number,
    initiated_by
  )
  VALUES (
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_invoice_id,
    'cancel_sales_voucher',
    'pending',
    v_idempotency_key,
    v_snapshot,
    v_snapshot->>'tally_voucher_guid',
    v_snapshot->>'tally_voucher_number',
    auth.uid()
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
    invoice_id,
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
    p_invoice_id,
    v_bound_company_id,
    0,
    'enqueued',
    auth.uid(),
    jsonb_build_object(
      'invoice_number', v_snapshot->>'invoice_number',
      'tally_voucher_guid', v_snapshot->>'tally_voucher_guid',
      'tally_voucher_number', v_snapshot->>'tally_voucher_number',
      'tally_bill_ref', v_snapshot->>'tally_bill_ref',
      'cancellation_reason', v_snapshot->>'cancellation_reason'
    )
  );

  -- Note: invoices.status remains unpaid/overdue until TallyPrime confirms cancellation via ack.
  RETURN jsonb_build_object(
    'operation_id', v_op_id,
    'status', 'pending',
    'idempotency_key', v_idempotency_key,
    'already_enqueued', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_tally_outbound_sales_cancellation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_tally_outbound_sales_cancellation(uuid, text) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Update Claim, Begin-Export, and Ack RPCs for cancel_sales_voucher
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_tally_outbound_operations(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_limit INTEGER,
  p_lease_seconds INTEGER,
  p_allowed_operation_types TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn RECORD;
  v_agent RECORD;
  v_allowlist RECORD;
  v_bound_company_id TEXT;
  v_eff_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 5), 25));
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_allowed_types TEXT[] := ARRAY['create_receipt_voucher', 'create_customer_ledger']::TEXT[];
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

  SELECT * INTO v_allowlist
  FROM private.tally_outbound_staging_allowlist
  WHERE business_id = p_business_id
    AND environment = 'staging'
    AND project_ref = 'oxmxzisoysquoabnvlwu'
  LIMIT 1;

  v_allowed_types := ARRAY(
    SELECT t
    FROM unnest(COALESCE(v_agent.allowed_outbound_types, ARRAY['create_receipt_voucher', 'create_customer_ledger']::TEXT[])) AS t
    WHERE t IN ('create_receipt_voucher', 'create_customer_ledger')
       OR (t = 'create_sales_voucher' AND COALESCE(v_allowlist.sales_voucher_export_enabled, false) = true)
       OR (t = 'cancel_sales_voucher' AND COALESCE(v_allowlist.sales_voucher_cancel_enabled, false) = true)
  );
  IF p_allowed_operation_types IS NOT NULL THEN
    v_allowed_types := ARRAY(
      SELECT t
      FROM unnest(v_allowed_types) AS t
      WHERE t = ANY(p_allowed_operation_types)
    );
  END IF;

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  FOR v_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND operation_type = ANY(v_allowed_types)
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
    v_was_verifying := (v_op.status = 'verifying') OR COALESCE(v_op.requires_tally_lookup, false);
    v_new_token := gen_random_uuid();

    UPDATE public.tally_outbound_operations
    SET status = 'claimed',
        claimed_by_agent_id = p_agent_id,
        claim_token = v_new_token,
        claimed_until = v_lease_until,
        attempt_count = v_op.attempt_count + 1,
        requires_tally_lookup = v_was_verifying,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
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
        'operation_type', v_op.operation_type,
        'payment_id', v_op.payment_id,
        'customer_id', v_op.customer_id,
        'invoice_id', v_op.invoice_id,
        'external_company_id', v_op.external_company_id,
        'idempotency_key', v_op.idempotency_key,
        'claim_token', v_new_token,
        'claimed_until', v_lease_until,
        'attempt_count', v_op.attempt_count + 1,
        'max_attempts', v_op.max_attempts,
        'requires_tally_lookup', v_was_verifying,
        'payload_snapshot', v_op.payload_snapshot
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'operations', v_claimed,
    'claimed_count', jsonb_array_length(v_claimed),
    'bound_company_id', v_bound_company_id
  );
END;
$$;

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
  v_pre_op_type TEXT;
  v_pre_payment_id UUID;
  v_pre_customer_id UUID;
  v_pre_invoice_id UUID;
  v_pre_reason TEXT;
  v_fresh_snapshot JSONB;
  v_validation_err TEXT := NULL;
  v_is_cancelled BOOLEAN := false;
  v_op RECORD;
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_until TIMESTAMPTZ;
  v_term_status TEXT;
  v_term_code TEXT;
  v_stale_code TEXT;
  v_stale_msg TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  SELECT operation_type, payment_id, customer_id, invoice_id, payload_snapshot->>'cancellation_reason'
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id, v_pre_invoice_id, v_pre_reason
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
    RAISE EXCEPTION 'Tally company binding is required before exporting outbound operations';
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

  IF v_pre_op_type = 'create_receipt_voucher' THEN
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
  ELSIF v_pre_op_type = 'create_customer_ledger' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_customer_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_customer_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
    END;
  ELSIF v_pre_op_type = 'create_sales_voucher' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_invoice_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_invoice_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
      SELECT (status = 'cancelled' OR COALESCE(tally_cancelled, false)) INTO v_is_cancelled
      FROM public.invoices
      WHERE id = v_pre_invoice_id AND business_id = p_business_id;
    END;
  ELSIF v_pre_op_type = 'cancel_sales_voucher' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_sales_cancel_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_invoice_id,
        v_pre_reason
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
    END;
  ELSE
    RAISE EXCEPTION 'Unsupported operation_type: %', v_pre_op_type;
  END IF;

  -- L11: Lock operation row and verify active claim token
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status <> 'claimed'
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  IF v_op.claimed_until IS NULL OR v_op.claimed_until <= v_now THEN
    RAISE EXCEPTION 'Claim lease expired before Tally export began'
      USING ERRCODE = '40001';
  END IF;

  IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
    RAISE EXCEPTION 'Bound company changed since operation was queued';
  END IF;

  IF v_validation_err IS NOT NULL THEN
    IF v_pre_op_type = 'create_receipt_voucher' THEN
      v_term_status := CASE WHEN v_is_cancelled THEN 'cancelled' ELSE 'dead_letter' END;
      v_term_code := CASE WHEN v_is_cancelled THEN 'payment_cancelled' ELSE 'pre_export_validation_failed' END;
    ELSIF v_pre_op_type = 'create_sales_voucher' THEN
      v_term_status := CASE WHEN v_is_cancelled THEN 'cancelled' ELSE 'dead_letter' END;
      v_term_code := CASE WHEN v_is_cancelled THEN 'invoice_cancelled' ELSE 'pre_export_validation_failed' END;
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
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, v_term_status, p_agent_id,
      v_term_code,
      pg_catalog.left(v_validation_err, 500)
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', v_term_status,
      'error_code', v_term_code,
      'error_message', pg_catalog.left(v_validation_err, 500)
    );
  END IF;

  IF (
    (v_op.operation_type = 'create_receipt_voucher' AND NOT private.tally_outbound_snapshots_match(v_op.payload_snapshot, v_fresh_snapshot))
    OR
    (v_op.operation_type = 'create_customer_ledger' AND v_op.payload_snapshot IS DISTINCT FROM v_fresh_snapshot)
    OR
    (v_op.operation_type = 'create_sales_voucher' AND (
      v_op.payload_snapshot->>'idempotency_key' IS DISTINCT FROM v_fresh_snapshot->>'idempotency_key'
      OR v_op.payload_snapshot->>'invoice_id' IS DISTINCT FROM v_fresh_snapshot->>'invoice_id'
      OR v_op.payload_snapshot->>'customer_id' IS DISTINCT FROM v_fresh_snapshot->>'customer_id'
      OR v_op.payload_snapshot->>'invoice_number' IS DISTINCT FROM v_fresh_snapshot->>'invoice_number'
      OR v_op.payload_snapshot->>'invoice_date' IS DISTINCT FROM v_fresh_snapshot->>'invoice_date'
      OR v_op.payload_snapshot->>'due_date' IS DISTINCT FROM v_fresh_snapshot->>'due_date'
      OR v_op.payload_snapshot->>'due_date_status' IS DISTINCT FROM v_fresh_snapshot->>'due_date_status'
      OR v_op.payload_snapshot->>'description' IS DISTINCT FROM v_fresh_snapshot->>'description'
      OR (v_op.payload_snapshot->>'subtotal')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'subtotal')::numeric
      OR (v_op.payload_snapshot->>'discount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'discount')::numeric
      OR (v_op.payload_snapshot->>'tax_amount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'tax_amount')::numeric
      OR (v_op.payload_snapshot->>'total_amount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'total_amount')::numeric
      OR v_op.payload_snapshot->>'party_ledger_guid' IS DISTINCT FROM v_fresh_snapshot->>'party_ledger_guid'
      OR v_op.payload_snapshot->>'party_ledger_name' IS DISTINCT FROM v_fresh_snapshot->>'party_ledger_name'
      OR v_op.payload_snapshot->>'sales_ledger_name' IS DISTINCT FROM v_fresh_snapshot->>'sales_ledger_name'
      OR v_op.payload_snapshot->>'sales_ledger_guid' IS DISTINCT FROM v_fresh_snapshot->>'sales_ledger_guid'
      OR v_op.payload_snapshot->>'tally_bill_ref' IS DISTINCT FROM v_fresh_snapshot->>'tally_bill_ref'
      OR v_op.payload_snapshot->>'source' IS DISTINCT FROM v_fresh_snapshot->>'source'
      OR COALESCE((v_op.payload_snapshot->>'item_count')::integer, 0) IS DISTINCT FROM COALESCE((v_fresh_snapshot->>'item_count')::integer, 0)
      OR v_op.payload_snapshot->>'item_description' IS DISTINCT FROM v_fresh_snapshot->>'item_description'
      OR (v_op.payload_snapshot->>'item_quantity')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'item_quantity')::numeric
      OR (v_op.payload_snapshot->>'item_unit_price')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'item_unit_price')::numeric
    ))
    OR
    (v_op.operation_type = 'cancel_sales_voucher' AND (
      v_op.payload_snapshot->>'idempotency_key' IS DISTINCT FROM v_fresh_snapshot->>'idempotency_key'
      OR v_op.payload_snapshot->>'invoice_id' IS DISTINCT FROM v_fresh_snapshot->>'invoice_id'
      OR v_op.payload_snapshot->>'tally_voucher_guid' IS DISTINCT FROM v_fresh_snapshot->>'tally_voucher_guid'
      OR v_op.payload_snapshot->>'tally_bill_ref' IS DISTINCT FROM v_fresh_snapshot->>'tally_bill_ref'
      OR (v_op.payload_snapshot->>'total_amount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'total_amount')::numeric
      OR v_op.payload_snapshot->>'party_ledger_guid' IS DISTINCT FROM v_fresh_snapshot->>'party_ledger_guid'
    ))
  ) THEN
    IF v_op.operation_type = 'create_customer_ledger' THEN
      v_stale_code := 'stale_customer_snapshot';
      v_stale_msg := 'Customer details changed after enqueue; export aborted to prevent stale accounting data.';
    ELSIF v_op.operation_type = 'create_sales_voucher' THEN
      v_stale_code := 'stale_invoice_snapshot';
      v_stale_msg := 'Invoice, customer mapping, or Sales ledger mapping changed after enqueue; export aborted to prevent stale accounting data.';
    ELSIF v_op.operation_type = 'cancel_sales_voucher' THEN
      v_stale_code := 'stale_invoice_cancellation_snapshot';
      v_stale_msg := 'Invoice state or Tally mapping changed after cancellation enqueue; cancellation aborted.';
    ELSE
      v_stale_code := 'stale_payment_snapshot';
      v_stale_msg := 'Payment or Tally mapping changed after enqueue; export aborted to prevent stale accounting data.';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'dead_letter',
        claim_token = NULL,
        claimed_until = NULL,
        last_error_code = v_stale_code,
        last_error = v_stale_msg,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, 'dead_letter', p_agent_id,
      v_stale_code,
      v_stale_msg
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', 'dead_letter',
      'error_code', v_stale_code,
      'error_message', v_stale_msg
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
    operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
    attempt_number, event_type, agent_id, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
    v_op.attempt_count, 'verifying', p_agent_id,
    jsonb_build_object(
      'lease_until', v_lease_until,
      'requires_tally_lookup', true
    )
  );

  RETURN jsonb_build_object(
    'allowed', true,
    'operation_id', v_op.id,
    'operation_type', v_op.operation_type,
    'status', 'verifying',
    'claim_token', v_op.claim_token,
    'claimed_until', v_lease_until,
    'requires_tally_lookup', true,
    'payload_snapshot', v_fresh_snapshot
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.ack_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT,
  p_tally_voucher_number TEXT,
  p_created_in_tally BOOLEAN,
  p_verified_in_tally BOOLEAN,
  p_verification_evidence JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_op_type TEXT;
  v_pre_payment_id UUID;
  v_pre_customer_id UUID;
  v_pre_invoice_id UUID;
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_op RECORD;
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_ledger_name TEXT;
  v_existing_sm RECORD;
  v_sm_count INTEGER := 0;
  v_expected_date_ymd TEXT;
  v_expected_amount NUMERIC(14,2);
  v_expected_bill_ref TEXT;
  v_expected_party_ledger TEXT;
  v_expected_sales_ledger TEXT;
  v_ev_amount NUMERIC(14,2);
  v_bill_alloc_matched BOOLEAN := false;
  v_expected_vch_num TEXT;
  v_evidence_guid TEXT;
  v_evidence_version_text TEXT;
  v_evidence_version BIGINT;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF v_guid IS NULL THEN
    RAISE EXCEPTION 'Verified Tally GUID is required to acknowledge success'
      USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_verified_in_tally, false) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Tally record must be verified in TallyPrime before acknowledging success'
      USING ERRCODE = '22023';
  END IF;

  SELECT operation_type, payment_id, customer_id, invoice_id
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id, v_pre_invoice_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- Strict global lock order: L1 -> L2 -> (L5 / L6) -> L7 -> L9 -> L11
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;
  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');

  IF v_pre_op_type = 'create_receipt_voucher' THEN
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
  ELSIF v_pre_op_type = 'create_customer_ledger' THEN
    PERFORM 1 FROM public.customers
    WHERE id = v_pre_customer_id AND business_id = p_business_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Customer not found';
    END IF;

    SELECT * INTO v_existing_sm
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND entity_type = 'customer'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_customer_id
      )
    ORDER BY id
    LIMIT 1
    FOR UPDATE;
  ELSIF v_pre_op_type IN ('create_sales_voucher', 'cancel_sales_voucher') THEN
    IF v_vch_num IS NULL AND v_pre_op_type = 'create_sales_voucher' THEN
      RAISE EXCEPTION 'Verified Tally voucher number is required to acknowledge Sales Voucher export'
        USING ERRCODE = '22023';
    END IF;
    IF v_bound_company_id IS NULL THEN
      RAISE EXCEPTION 'Tally company binding is required to acknowledge Sales Voucher operation'
        USING ERRCODE = '22023';
    END IF;

    -- L7 before L9
    SELECT count(*) INTO v_sm_count
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND entity_type = 'invoice'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_invoice_id
      );

    IF v_sm_count > 1 THEN
      RAISE EXCEPTION 'Ambiguous invoice source_mappings records exist for Tally voucher %', v_guid
        USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_existing_sm
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND entity_type = 'invoice'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_invoice_id
      )
    ORDER BY id
    LIMIT 1
    FOR UPDATE;

    IF v_pre_op_type = 'cancel_sales_voucher' AND v_existing_sm.id IS NULL THEN
      RAISE EXCEPTION 'Existing invoice source_mappings record is required to acknowledge cancellation'
        USING ERRCODE = '22023';
    END IF;

    PERFORM 1 FROM public.invoices
    WHERE id = v_pre_invoice_id AND business_id = p_business_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice not found';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported operation_type: %', v_pre_op_type;
  END IF;

  -- L11: Lock operation row
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid THEN
      RETURN jsonb_build_object(
        'operation_id', v_op.id,
        'status', 'succeeded',
        'already_acknowledged', true,
        'idempotent_ack', true,
        'tally_voucher_guid', v_op.tally_voucher_guid,
        'tally_ledger_guid', v_op.tally_ledger_guid
      );
    END IF;
    RAISE EXCEPTION 'Operation already acknowledged with different Tally GUID'
      USING ERRCODE = '23505';
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound acknowledgement'
      USING ERRCODE = '40001';
  END IF;

  IF v_existing_sm.id IS NOT NULL THEN
    IF (
      v_op.operation_type = 'create_receipt_voucher'
      AND (v_existing_sm.internal_record_id <> v_op.payment_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) OR (
      v_op.operation_type = 'create_customer_ledger'
      AND (v_existing_sm.internal_record_id <> v_op.customer_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) OR (
      v_op.operation_type IN ('create_sales_voucher', 'cancel_sales_voucher')
      AND (v_existing_sm.internal_record_id <> v_op.invoice_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) THEN
      RAISE EXCEPTION 'Conflicting Tally source_mappings record already exists'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  IF v_op.operation_type = 'create_receipt_voucher' THEN
    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = v_master_id,
        tally_voucher_number = v_vch_num,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'payment', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_vch_num, v_op.payment_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_vch_num, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', v_vch_num
      )
    );
  ELSIF v_op.operation_type = 'create_customer_ledger' THEN
    v_ledger_name := COALESCE(v_vch_num, NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'name'), ''));

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_ledger_guid = v_guid,
        tally_ledger_name = v_ledger_name,
        tally_voucher_guid = v_guid,
        tally_voucher_number = v_ledger_name,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'customer', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_ledger_name, v_op.customer_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_ledger_name, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.customer_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_ledger_guid', v_guid,
        'tally_ledger_name', v_ledger_name
      )
    );
  ELSIF v_op.operation_type = 'create_sales_voucher' THEN
    IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
      RAISE EXCEPTION 'Tally company binding mismatch for Sales Voucher acknowledgement'
        USING ERRCODE = '23505';
    END IF;

    IF NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'), '') IS NULL
       OR COALESCE((v_op.payload_snapshot->>'total_amount')::numeric, 0) <= 0
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_guid'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'sales_ledger_name'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'invoice_date'), '') IS NULL THEN
      RAISE EXCEPTION 'Sales Voucher snapshot is missing required verified accounting details'
        USING ERRCODE = '22023';
    END IF;

    IF p_verification_evidence IS NULL OR jsonb_typeof(p_verification_evidence) <> 'object' THEN
      RAISE EXCEPTION 'Verified Tally read-back evidence is required to acknowledge Sales Voucher export'
        USING ERRCODE = '22023';
    END IF;

    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'voucher_type'), '')) <> 'sales' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence voucher_type mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF (p_verification_evidence->>'matched_by_correlation_marker') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence must confirm correlation marker match'
        USING ERRCODE = '22023';
    END IF;

    v_expected_date_ymd := pg_catalog.to_char((v_op.payload_snapshot->>'invoice_date')::date, 'YYYYMMDD');
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'date'), '') IS DISTINCT FROM v_expected_date_ymd THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence date mismatch (expected %, got %)',
        v_expected_date_ymd, COALESCE(p_verification_evidence->>'date', '<null>')
        USING ERRCODE = '22023';
    END IF;

    v_expected_party_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name');
    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'party_ledger_name'), '')) <> lower(v_expected_party_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence party ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_sales_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'sales_ledger_name');
    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'sales_ledger_name'), '')) <> lower(v_expected_sales_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence sales ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_amount := pg_catalog.round((v_op.payload_snapshot->>'total_amount')::numeric, 2);
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'amount'), '') IS NULL THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount is required'
        USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_ev_amount := pg_catalog.round((p_verification_evidence->>'amount')::numeric, 2);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount is invalid'
        USING ERRCODE = '22023';
    END;
    IF pg_catalog.abs(v_ev_amount - v_expected_amount) > 0.01 THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount mismatch (expected %, got %)',
        v_expected_amount, v_ev_amount
        USING ERRCODE = '22023';
    END IF;

    v_expected_bill_ref := pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref');
    IF jsonb_typeof(p_verification_evidence->'bill_allocations') <> 'array' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence bill_allocations array is required'
        USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_verification_evidence->'bill_allocations') AS alloc
      WHERE lower(COALESCE(pg_catalog.btrim(alloc->>'bill_type'), '')) = 'new ref'
        AND COALESCE(pg_catalog.btrim(alloc->>'tally_bill_ref'), '') = v_expected_bill_ref
        AND NULLIF(pg_catalog.btrim(alloc->>'amount'), '') IS NOT NULL
        AND pg_catalog.abs(pg_catalog.round((alloc->>'amount')::numeric, 2) - v_expected_amount) <= 0.01
    ) INTO v_bill_alloc_matched;

    IF NOT COALESCE(v_bill_alloc_matched, false) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence missing matching New Ref bill allocation for %',
        v_expected_bill_ref
        USING ERRCODE = '22023';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = v_master_id,
        tally_voucher_number = v_vch_num,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, tally_bill_ref, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'invoice', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_vch_num, pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'),
        v_op.invoice_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = v_vch_num,
          tally_bill_ref = COALESCE(tally_bill_ref, pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref')),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', v_vch_num,
        'tally_bill_ref', v_op.payload_snapshot->>'tally_bill_ref',
        'total_amount', v_op.payload_snapshot->'total_amount',
        'party_ledger_guid', v_op.payload_snapshot->>'party_ledger_guid',
        'sales_ledger_name', v_op.payload_snapshot->>'sales_ledger_name',
        'verification_evidence', p_verification_evidence
      )
    );
  ELSE
    -- cancel_sales_voucher: require verified Tally cancellation evidence, preserve invoice/mapping,
    -- and atomically finalize local invoice status = 'cancelled', tally_cancelled = true.
    IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
      RAISE EXCEPTION 'Tally company binding mismatch for Sales Voucher cancellation acknowledgement'
        USING ERRCODE = '23505';
    END IF;

    IF v_guid IS DISTINCT FROM NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_guid'), '') THEN
      RAISE EXCEPTION 'Sales Voucher cancellation GUID mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF p_verification_evidence IS NULL OR jsonb_typeof(p_verification_evidence) <> 'object' THEN
      RAISE EXCEPTION 'Verified Tally cancellation evidence is required to acknowledge cancellation'
        USING ERRCODE = '22023';
    END IF;

    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'voucher_type'), '')) <> 'sales' THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence voucher_type mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF (p_verification_evidence->>'is_cancelled') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence must confirm is_cancelled=true in TallyPrime'
        USING ERRCODE = '22023';
    END IF;

    v_expected_date_ymd := pg_catalog.to_char((v_op.payload_snapshot->>'invoice_date')::date, 'YYYYMMDD');
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'date'), '') IS DISTINCT FROM v_expected_date_ymd THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence date mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_party_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name');
    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'party_ledger_name'), '')) <> lower(v_expected_party_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence party ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_evidence_guid := NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_guid'), '');
    IF v_evidence_guid IS NOT NULL AND v_evidence_guid <> v_guid THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence GUID mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_vch_num := NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_number'), '');
    IF v_expected_vch_num IS NOT NULL THEN
      IF v_vch_num IS NOT NULL AND v_vch_num <> v_expected_vch_num THEN
        RAISE EXCEPTION 'Sales Voucher cancellation voucher number mismatch'
          USING ERRCODE = '22023';
      END IF;
      IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_number'), '') IS NOT NULL
         AND pg_catalog.btrim(p_verification_evidence->>'tally_voucher_number') <> v_expected_vch_num THEN
        RAISE EXCEPTION 'Sales Voucher cancellation evidence voucher number mismatch'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    v_expected_bill_ref := NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'), '');
    IF v_expected_bill_ref IS NOT NULL
       AND NULLIF(pg_catalog.btrim(v_existing_sm.tally_bill_ref), '') IS NOT NULL
       AND pg_catalog.btrim(v_existing_sm.tally_bill_ref) <> v_expected_bill_ref THEN
      RAISE EXCEPTION 'Sales Voucher cancellation bill reference mismatch'
        USING ERRCODE = '23505';
    END IF;
    IF v_expected_bill_ref IS NOT NULL
       AND NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_bill_ref'), '') IS NOT NULL
       AND pg_catalog.btrim(p_verification_evidence->>'tally_bill_ref') <> v_expected_bill_ref THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence bill reference mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_evidence_version_text := COALESCE(
      NULLIF(pg_catalog.btrim(p_verification_evidence->>'alter_id'), ''),
      NULLIF(pg_catalog.btrim(p_verification_evidence->>'external_version'), '')
    );
    IF v_evidence_version_text IS NOT NULL THEN
      IF v_evidence_version_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'Sales Voucher cancellation evidence version must be a non-negative integer'
          USING ERRCODE = '22023';
      END IF;
      v_evidence_version := v_evidence_version_text::bigint;
      IF v_existing_sm.external_version IS NOT NULL AND v_evidence_version < v_existing_sm.external_version THEN
        RAISE EXCEPTION 'Stale Sales Voucher cancellation evidence version'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = COALESCE(v_master_id, tally_voucher_master_id),
        tally_voucher_number = COALESCE(v_vch_num, tally_voucher_number),
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    -- Preserve original invoice_number, source, financial values, and source_mappings.
    PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_op.invoice_id);
    BEGIN
      UPDATE public.invoices
      SET status = 'cancelled',
          updated_at = v_now
      WHERE id = v_op.invoice_id
        AND business_id = v_op.business_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_op.invoice_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_op.invoice_id);

    UPDATE public.source_mappings
    SET last_synced_at = v_now,
        external_version = COALESCE(v_evidence_version, external_version)
    WHERE id = v_existing_sm.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, false, true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', COALESCE(v_vch_num, v_op.payload_snapshot->>'tally_voucher_number'),
        'tally_bill_ref', v_op.payload_snapshot->>'tally_bill_ref',
        'cancellation_reason', v_op.payload_snapshot->>'cancellation_reason',
        'verification_evidence', p_verification_evidence
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'operation_type', v_op.operation_type,
    'status', 'succeeded',
    'tally_voucher_guid', v_guid,
    'tally_voucher_number', COALESCE(v_vch_num, v_op.tally_voucher_number),
    'tally_ledger_guid', CASE WHEN v_op.operation_type = 'create_customer_ledger' THEN v_guid ELSE NULL END,
    'tally_ledger_name', v_ledger_name
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Concurrency Guards: Block Payments, Edits & Line Mutations While Cancelling
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_outbound_invoice_concurrency_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_has_active_export BOOLEAN := false;
  v_has_succeeded_export BOOLEAN := false;
  v_has_active_cancel BOOLEAN := false;
  v_is_paid_bypass BOOLEAN := private.is_manual_edit_bypass_active('invoices_paid_amount', OLD.id);
  v_is_manual_bypass BOOLEAN := private.is_manual_edit_bypass_active('invoices_manual_edit', OLD.id);
  v_financial_changed BOOLEAN := (
    NEW.business_id IS DISTINCT FROM OLD.business_id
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
    OR NEW.status IS DISTINCT FROM OLD.status
  );
BEGIN
  -- Strict global lock order: L9 (row already locked by UPDATE) -> L11 (tally_outbound_operations)
  SELECT
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = OLD.id
        AND op.operation_type = 'create_sales_voucher'
        AND (
          op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
          OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
        )
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = OLD.id
        AND op.operation_type = 'create_sales_voucher'
        AND op.status = 'succeeded'
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = OLD.id
        AND op.operation_type = 'cancel_sales_voucher'
        AND op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed', 'dead_letter')
    )
  INTO v_has_active_export, v_has_succeeded_export, v_has_active_cancel;

  IF v_is_paid_bypass THEN
    IF v_has_active_export THEN
      RAISE EXCEPTION 'Cannot record or allocate payment while outbound Tally invoice export is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    IF v_has_active_cancel THEN
      RAISE EXCEPTION 'Cannot record or allocate payment while outbound Tally invoice cancellation is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT v_is_manual_bypass AND v_financial_changed THEN
    IF v_has_active_export OR v_has_active_cancel THEN
      RAISE EXCEPTION 'Cannot edit or cancel invoice while outbound Tally operation is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    IF v_has_succeeded_export AND lower(COALESCE(OLD.source, '')) = 'manual' THEN
      RAISE EXCEPTION 'Cannot financially edit or cancel an invoice already exported to Tally'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_is_manual_bypass AND v_financial_changed AND lower(COALESCE(OLD.source, '')) = 'manual' THEN
    IF v_has_active_export THEN
      RAISE EXCEPTION 'Cannot edit or cancel invoice while outbound Tally export is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    -- Allow verified cancel_sales_voucher ack (which holds invoices_manual_edit bypass)
    -- to transition status -> 'cancelled'.
    IF v_has_succeeded_export AND NOT (
      NEW.status = 'cancelled'
      AND EXISTS (
        SELECT 1
        FROM public.tally_outbound_operations op
        WHERE op.invoice_id = OLD.id
          AND op.operation_type = 'cancel_sales_voucher'
          AND op.status = 'succeeded'
      )
    ) THEN
      RAISE EXCEPTION 'Cannot financially edit or cancel an invoice already exported to Tally'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_outbound_invoice_item_concurrency_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_target_invoice_id UUID := COALESCE(NEW.invoice_id, OLD.invoice_id);
  v_inv_source TEXT;
  v_has_active_export BOOLEAN := false;
  v_has_succeeded_export BOOLEAN := false;
  v_has_active_cancel BOOLEAN := false;
BEGIN
  IF v_target_invoice_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  -- L9 -> L11 global lock order
  SELECT source INTO v_inv_source
  FROM public.invoices
  WHERE id = v_target_invoice_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = v_target_invoice_id
        AND op.operation_type = 'create_sales_voucher'
        AND (
          op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
          OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
        )
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = v_target_invoice_id
        AND op.operation_type = 'create_sales_voucher'
        AND op.status = 'succeeded'
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = v_target_invoice_id
        AND op.operation_type = 'cancel_sales_voucher'
        AND op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed', 'dead_letter')
    )
  INTO v_has_active_export, v_has_succeeded_export, v_has_active_cancel;

  IF v_has_active_export OR v_has_active_cancel THEN
    RAISE EXCEPTION 'Cannot mutate invoice items while outbound Tally operation is pending or ambiguous'
      USING ERRCODE = '40001';
  END IF;

  IF v_has_succeeded_export AND lower(COALESCE(v_inv_source, '')) = 'manual' THEN
    RAISE EXCEPTION 'Cannot mutate invoice items on an invoice already exported to Tally'
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Inbound synchronization safety for outbound-cancelled Sales Vouchers
-- ----------------------------------------------------------------------------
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
  p_sync_log_id UUID DEFAULT NULL,
  p_tally_bill_ref TEXT DEFAULT NULL,
  p_outbound_correlation_key TEXT DEFAULT NULL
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
  v_tally_bill_ref TEXT := NULLIF(pg_catalog.btrim(p_tally_bill_ref), '');
  v_outbound_corr_key TEXT := NULLIF(pg_catalog.btrim(p_outbound_correlation_key), '');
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
  v_is_outbound_exported BOOLEAN := false;
  v_is_outbound_cancelled BOOLEAN := false;
  v_outbound_conflicts JSONB := '[]'::jsonb;
  v_pending_outbound_op RECORD;
  v_pending_cancel_op RECORD;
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
      v_is_outbound_exported := (
        lower(COALESCE(v_inv.source, '')) = 'manual'
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = p_business_id
            AND op.connection_id = p_connection_id
            AND pg_catalog.btrim(op.external_company_id) = v_ext_company
            AND op.invoice_id = v_inv.id
            AND op.operation_type = 'create_sales_voucher'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_voucher_guid) = v_ext_id
        )
      );

      IF NOT v_is_outbound_exported THEN
        RAISE EXCEPTION 'Non-Tally invoice % cannot be overwritten by Tally sync', v_inv.id;
      END IF;
    END IF;

    IF v_is_outbound_exported THEN
      -- Defer inbound sync while an outbound cancellation is pending/unresolved so expected
      -- Tally cancellations do not raise false edited_conflict or duplicate records.
      SELECT op.id, op.status, op.invoice_id
      INTO v_pending_cancel_op
      FROM public.tally_outbound_operations op
      WHERE op.business_id = p_business_id
        AND op.connection_id = p_connection_id
        AND pg_catalog.btrim(op.external_company_id) = v_ext_company
        AND op.invoice_id = v_inv.id
        AND op.operation_type = 'cancel_sales_voucher'
        AND op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed', 'dead_letter')
      ORDER BY op.created_at DESC
      LIMIT 1
      FOR KEY SHARE;

      IF FOUND THEN
        RETURN jsonb_build_object(
          'status', 'deferred_outbound_pending',
          'outbound_operation_id', v_pending_cancel_op.id,
          'outbound_status', v_pending_cancel_op.status,
          'invoice_id', v_pending_cancel_op.invoice_id
        );
      END IF;

      v_is_outbound_cancelled := (
        v_inv.status = 'cancelled'
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = p_business_id
            AND op.connection_id = p_connection_id
            AND pg_catalog.btrim(op.external_company_id) = v_ext_company
            AND op.invoice_id = v_inv.id
            AND op.operation_type = 'cancel_sales_voucher'
            AND op.status = 'succeeded'
        )
      );
    END IF;

    -- ALTERID 6-case matrix (enforced for both Tally-origin and outbound-exported invoices)
    IF v_map.external_version IS NOT NULL THEN
      IF p_external_version IS NULL THEN
        RETURN jsonb_build_object('status', 'unversioned_rejected', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version);
      ELSIF p_external_version < v_map.external_version THEN
        RETURN jsonb_build_object('status', 'stale_ignored', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version, 'incoming_version', p_external_version);
      ELSIF p_external_version = v_map.external_version THEN
        IF v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
          IF NOT v_is_outbound_exported THEN
            UPDATE public.source_mappings
            SET last_synced_at = pg_catalog.clock_timestamp(),
                tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
            WHERE id = v_map.id;
            RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
          END IF;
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
      IF p_external_version IS NULL AND v_map.source_hash IS NOT DISTINCT FROM v_source_hash AND NOT v_is_outbound_exported THEN
        UPDATE public.source_mappings
        SET last_synced_at = pg_catalog.clock_timestamp(),
            tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
        WHERE id = v_map.id;
        RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
      END IF;
    END IF;

    IF v_is_outbound_exported THEN
      -- Outbound-cancelled RecoverFlow invoice: never resurrect or reopen on subsequent inbound sync.
      IF v_is_outbound_cancelled THEN
        IF COALESCE(p_is_cancelled, false) THEN
          UPDATE public.source_mappings
          SET source_hash = COALESCE(source_hash, v_source_hash),
              external_version = COALESCE(p_external_version, external_version),
              last_synced_at = pg_catalog.clock_timestamp()
          WHERE id = v_map.id;

          RETURN jsonb_build_object(
            'status', 'noop',
            'internal_record_id', v_inv.id,
            'outbound_reused', true,
            'outbound_cancelled_reused', true
          );
        END IF;

        RETURN jsonb_build_object(
          'status', 'edited_conflict',
          'internal_record_id', v_inv.id,
          'existing_total', v_inv.total_amount,
          'reason', 'outbound_cancelled_invoice_cannot_be_reopened'
        );
      END IF;

      -- Outbound-exported RecoverFlow invoice round-trip handling:
      -- Preserve v_inv.source, financial fields, and verified tally_bill_ref; never overwrite or duplicate.
      IF COALESCE(p_is_cancelled, false) THEN
        RETURN jsonb_build_object(
          'status', 'edited_conflict',
          'internal_record_id', v_inv.id,
          'existing_total', v_inv.total_amount,
          'reason', 'outbound_invoice_cancelled_in_tally'
        );
      END IF;

      IF p_customer_id IS DISTINCT FROM v_inv.customer_id THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'customer_id', 'previous_value', v_inv.customer_id::text, 'incoming_value', p_customer_id::text)
        );
      END IF;
      IF p_invoice_date IS DISTINCT FROM v_inv.invoice_date THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'invoice_date', 'previous_value', v_inv.invoice_date::text, 'incoming_value', p_invoice_date::text)
        );
      END IF;
      IF pg_catalog.abs(v_sub - v_inv.subtotal) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'subtotal', 'previous_value', v_inv.subtotal::text, 'incoming_value', v_sub::text)
        );
      END IF;
      IF pg_catalog.abs(v_disc - v_inv.discount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'discount', 'previous_value', v_inv.discount::text, 'incoming_value', v_disc::text)
        );
      END IF;
      IF pg_catalog.abs(v_tax - v_inv.tax_amount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'tax_amount', 'previous_value', v_inv.tax_amount::text, 'incoming_value', v_tax::text)
        );
      END IF;
      IF pg_catalog.abs(v_tot - v_inv.total_amount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'total_amount', 'previous_value', v_inv.total_amount::text, 'incoming_value', v_tot::text)
        );
      END IF;
      IF NULLIF(pg_catalog.btrim(v_map.tally_bill_ref), '') IS NOT NULL
         AND v_tally_bill_ref IS DISTINCT FROM pg_catalog.btrim(v_map.tally_bill_ref) THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'tally_bill_ref', 'previous_value', pg_catalog.btrim(v_map.tally_bill_ref), 'incoming_value', COALESCE(v_tally_bill_ref, ''))
        );
      END IF;

      IF jsonb_array_length(v_outbound_conflicts) > 0 THEN
        -- Preserve verified mapping values (do NOT overwrite tally_bill_ref, external_version, or source_hash)
        RETURN jsonb_build_object(
          'status', 'updated',
          'internal_record_id', v_inv.id,
          'outbound_reused', true,
          'conflicts', v_outbound_conflicts,
          'total_changed', (pg_catalog.abs(v_tot - v_inv.total_amount) > 0.01),
          'previous_total', v_inv.total_amount,
          'new_total', v_tot,
          'due_date_reliable', (v_inv.due_date IS NOT NULL AND v_inv.due_date_status IN ('actual', 'estimated')),
          'reconcile_note', NULL
        );
      END IF;

      UPDATE public.source_mappings
      SET source_hash = COALESCE(source_hash, v_source_hash),
          external_version = COALESCE(p_external_version, external_version),
          external_reference = COALESCE(NULLIF(v_inv_number, ''), external_reference),
          tally_bill_ref = COALESCE(tally_bill_ref, v_tally_bill_ref),
          last_synced_at = pg_catalog.clock_timestamp()
      WHERE id = v_map.id;

      RETURN jsonb_build_object(
        'status', 'noop',
        'internal_record_id', v_inv.id,
        'outbound_reused', true
      );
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
          tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref),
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

    IF NOT ('invoice_number' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_number', '') = 'manual')
       AND lower(v_inv_number) IS DISTINCT FROM lower(v_inv.invoice_number)
       AND v_dup_inv.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'status', 'duplicate_invoice_number',
        'internal_record_id', v_inv.id,
        'conflicting_invoice_id', v_dup_inv.id
      );
    END IF;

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

    v_next_sub := CASE WHEN ('subtotal' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'subtotal', '') = 'manual') THEN v_inv.subtotal ELSE v_sub END;
    v_next_disc := CASE WHEN ('discount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'discount', '') = 'manual') THEN v_inv.discount ELSE v_disc END;
    v_next_tax := CASE WHEN ('tax_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'tax_amount', '') = 'manual') THEN v_inv.tax_amount ELSE v_tax END;
    v_next_tot := CASE WHEN ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN v_inv.total_amount ELSE v_tot END;

    IF v_next_disc > v_next_sub OR pg_catalog.abs(pg_catalog.round(v_next_sub - v_next_disc + v_next_tax, 2) - v_next_tot) > 0.01 THEN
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
        tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref),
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

    -- Inbound/outbound race protection: if this unmapped voucher carries an active/unresolved
    -- outbound Sales Voucher correlation key or deterministic tally_bill_ref, defer it until
    -- outbound ack completes and writes source_mappings.
    IF v_outbound_corr_key IS NOT NULL OR v_tally_bill_ref IS NOT NULL THEN
      SELECT op.id, op.status, op.invoice_id
      INTO v_pending_outbound_op
      FROM public.tally_outbound_operations op
      WHERE op.business_id = p_business_id
        AND op.connection_id = p_connection_id
        AND pg_catalog.btrim(op.external_company_id) = v_ext_company
        AND op.operation_type = 'create_sales_voucher'
        AND op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed', 'dead_letter', 'succeeded')
        AND (
          (v_outbound_corr_key IS NOT NULL AND op.idempotency_key = v_outbound_corr_key)
          OR (
            v_tally_bill_ref IS NOT NULL
            AND NULLIF(pg_catalog.btrim(op.payload_snapshot->>'tally_bill_ref'), '') = v_tally_bill_ref
          )
        )
      ORDER BY op.created_at DESC
      LIMIT 1
      FOR KEY SHARE;

      IF FOUND THEN
        RETURN jsonb_build_object(
          'status', 'deferred_outbound_pending',
          'outbound_operation_id', v_pending_outbound_op.id,
          'outbound_status', v_pending_outbound_op.status,
          'invoice_id', v_pending_outbound_op.invoice_id
        );
      END IF;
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
      external_reference, tally_bill_ref, internal_record_id, source_hash, external_version
    ) VALUES (
      p_business_id, p_connection_id, 'invoice', v_ext_company, v_ext_id,
      v_inv_number, v_tally_bill_ref, v_new_id, v_source_hash, p_external_version
    );

    RETURN jsonb_build_object(
      'status', 'created',
      'internal_record_id', v_new_id,
      'due_date_reliable', (v_next_due_date IS NOT NULL)
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text, text
) TO service_role;

COMMIT;
