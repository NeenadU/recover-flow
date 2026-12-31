-- Migration 017: Controlled Dead-Letter Reconciliation for Outbound Tally Receipts
-- Forward-only migration built on top of migrations 000-016.
-- Does NOT modify migrations 000-016 or any applied remote migration.
--
-- Scope:
--   1. Adds non-destructive audit columns on `public.tally_outbound_operations`
--      (`reconciled_snapshot`, `reconciliation_reason`, `reconciled_by`,
--      `reconciled_at`) so original `payload_snapshot` remains immutable evidence.
--   2. Extends `public.fail_tally_outbound_operation` with optional `p_details JSONB`
--      to persist safe verification diagnostic details in `tally_outbound_attempts`.
--   3. Adds `public.reconcile_tally_outbound_dead_letter(...)` (service_role only,
--      entitlement-guarded, strict lock order L1 -> L2 -> L5 -> L6 -> L7 -> L8 -> L9 -> L11)
--      to reconcile an eligible `dead_letter` (`voucher_verification_mismatch`)
--      operation ONLY when:
--        - independent read-back verification evidence is present and valid,
--        - the live snapshot matches the original snapshot on every financial
--          and identity field except the historical `tally_bill_ref` correction,
--        - and the payment has not been reversed or re-mapped elsewhere.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Preserve original payload_snapshot; add reconciliation audit columns
-- ----------------------------------------------------------------------------

ALTER TABLE public.tally_outbound_operations
  ADD COLUMN IF NOT EXISTS reconciled_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS reconciliation_reason TEXT,
  ADD COLUMN IF NOT EXISTS reconciled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ;

-- ----------------------------------------------------------------------------
-- 2. Safe diagnostic persistence helper (preserves 9-arg fail_tally_outbound_operation)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_tally_outbound_verification_diagnostic(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_details JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_attempt_id UUID;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF p_details IS NULL OR pg_catalog.jsonb_typeof(p_details) <> 'object' THEN
    RAISE EXCEPTION 'Diagnostic details must be a JSON object' USING ERRCODE = '22023';
  END IF;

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

  SELECT id INTO v_attempt_id
  FROM public.tally_outbound_attempts
  WHERE operation_id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
    AND agent_id = p_agent_id
  ORDER BY created_at DESC, id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false);
  END IF;

  UPDATE public.tally_outbound_attempts
  SET details = COALESCE(details, '{}'::jsonb) || p_details
  WHERE id = v_attempt_id;

  RETURN jsonb_build_object('recorded', true, 'attempt_id', v_attempt_id);
END;
$$;

REVOKE ALL ON FUNCTION public.record_tally_outbound_verification_diagnostic(
  uuid, uuid, uuid, uuid, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_tally_outbound_verification_diagnostic(
  uuid, uuid, uuid, uuid, jsonb
) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Narrowly scoped controlled dead-letter reconciliation RPC
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.reconcile_tally_outbound_dead_letter(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_payment_id UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT,
  p_tally_voucher_number TEXT,
  p_verification_evidence JSONB,
  p_reconciliation_reason TEXT DEFAULT 'historical_bill_ref_correction',
  p_actor_id UUID DEFAULT NULL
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
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_reason TEXT := NULLIF(pg_catalog.btrim(p_reconciliation_reason), '');
  v_live_snapshot JSONB;
  v_existing_sm RECORD;
  v_op RECORD;
  v_old_allocs JSONB;
  v_new_allocs JSONB;
  v_alloc_count INTEGER;
  v_i INTEGER;
  v_old_a JSONB;
  v_new_a JSONB;
  v_bill_ref_changed BOOLEAN := false;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_actor UUID;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  IF p_operation_id IS NULL OR p_payment_id IS NULL OR p_connection_id IS NULL OR p_agent_id IS NULL THEN
    RAISE EXCEPTION 'operation_id, payment_id, connection_id, and agent_id are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_guid IS NULL OR v_master_id IS NULL OR v_vch_num IS NULL THEN
    RAISE EXCEPTION 'Verified Tally voucher GUID, MASTERID, and voucher number are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_reason IS NULL OR v_reason <> 'historical_bill_ref_correction' THEN
    RAISE EXCEPTION 'Unsupported reconciliation_reason: %', COALESCE(v_reason, '<null>')
      USING ERRCODE = '22023';
  END IF;

  -- Require explicit independent read-back verification evidence
  IF p_verification_evidence IS NULL
     OR pg_catalog.jsonb_typeof(p_verification_evidence) <> 'object'
     OR COALESCE((p_verification_evidence->>'verified')::boolean, false) IS DISTINCT FROM true
     OR COALESCE((p_verification_evidence->>'match_count')::integer, 0) <> 1
     OR COALESCE((p_verification_evidence->>'marker_matched')::boolean, false) IS DISTINCT FROM true
     OR COALESCE((p_verification_evidence->>'bill_type_agst_ref')::boolean, false) IS DISTINCT FROM true
     OR NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_guid'), '') IS DISTINCT FROM v_guid
     OR NULLIF(pg_catalog.btrim(p_verification_evidence->>'master_id'), '') IS DISTINCT FROM v_master_id
     OR NULLIF(pg_catalog.btrim(p_verification_evidence->>'voucher_number'), '') IS DISTINCT FROM v_vch_num THEN
    RAISE EXCEPTION 'Independent Tally read-back verification evidence is missing or inconsistent'
      USING ERRCODE = '22023';
  END IF;

  -- L1 -> L2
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
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required for reconciliation';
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

  -- Unlocked pre-check for idempotent replay on already-reconciled operation
  -- (strict lock order L1 -> L2 -> L5 -> L6 -> L7 -> L8 -> L9 -> L11 is preserved below).
  SELECT status, payment_id, tally_voucher_guid, tally_voucher_master_id, tally_voucher_number
  INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.payment_id IS DISTINCT FROM p_payment_id THEN
    RAISE EXCEPTION 'Operation payment_id mismatch rejected' USING ERRCODE = '22023';
  END IF;

  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid
       AND v_op.tally_voucher_master_id IS NOT DISTINCT FROM v_master_id
       AND v_op.tally_voucher_number IS NOT DISTINCT FROM v_vch_num THEN
      RETURN jsonb_build_object(
        'operation_id', p_operation_id,
        'status', 'succeeded',
        'already_reconciled', true,
        'tally_voucher_guid', v_op.tally_voucher_guid,
        'tally_voucher_master_id', v_op.tally_voucher_master_id,
        'tally_voucher_number', v_op.tally_voucher_number
      );
    END IF;
    RAISE EXCEPTION 'Operation already succeeded with a different Tally voucher'
      USING ERRCODE = '23505';
  END IF;

  -- L5 -> L6 -> L7 -> L8 -> L9 -> L11 (validates payment, customer, allocations,
  -- invoice source_mappings.tally_bill_ref, and cash/bank ledger mapping)
  v_live_snapshot := private.build_tally_outbound_receipt_snapshot(
    p_business_id,
    p_connection_id,
    v_bound_company_id,
    p_payment_id
  );

  -- L7: Lock payment source_mappings if any
  SELECT * INTO v_existing_sm
  FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND entity_type = 'payment'
    AND (
      NULLIF(pg_catalog.btrim(external_id), '') = v_guid
      OR internal_record_id = p_payment_id
    )
  ORDER BY id
  LIMIT 1
  FOR UPDATE;

  -- L11: Lock outbound operation
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.payment_id IS DISTINCT FROM p_payment_id THEN
    RAISE EXCEPTION 'Operation payment_id mismatch rejected' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.btrim(v_op.external_company_id) IS DISTINCT FROM v_bound_company_id THEN
    RAISE EXCEPTION 'Operation external_company_id mismatch rejected' USING ERRCODE = '22023';
  END IF;

  -- Idempotent replay on already-reconciled / succeeded operation with identical voucher
  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid
       AND v_op.tally_voucher_master_id IS NOT DISTINCT FROM v_master_id
       AND v_op.tally_voucher_number IS NOT DISTINCT FROM v_vch_num THEN
      RETURN jsonb_build_object(
        'operation_id', v_op.id,
        'status', 'succeeded',
        'already_reconciled', true,
        'tally_voucher_guid', v_op.tally_voucher_guid,
        'tally_voucher_master_id', v_op.tally_voucher_master_id,
        'tally_voucher_number', v_op.tally_voucher_number
      );
    END IF;
    RAISE EXCEPTION 'Operation already succeeded with a different Tally voucher'
      USING ERRCODE = '23505';
  END IF;

  -- Only eligible dead_letter voucher_verification_mismatch operations may be reconciled
  IF v_op.status <> 'dead_letter'
     OR v_op.last_error_code IS DISTINCT FROM 'voucher_verification_mismatch'
     OR COALESCE(v_op.requires_tally_lookup, false) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Operation is not eligible for dead-letter reconciliation (status=%, error=%)',
      v_op.status, COALESCE(v_op.last_error_code, '<null>')
      USING ERRCODE = '22023';
  END IF;

  -- Verify all top-level financial & identity fields match identically
  IF v_op.payload_snapshot->>'payment_id' IS DISTINCT FROM v_live_snapshot->>'payment_id'
     OR v_op.payload_snapshot->>'business_id' IS DISTINCT FROM v_live_snapshot->>'business_id'
     OR v_op.payload_snapshot->>'connection_id' IS DISTINCT FROM v_live_snapshot->>'connection_id'
     OR v_op.payload_snapshot->>'external_company_id' IS DISTINCT FROM v_live_snapshot->>'external_company_id'
     OR v_op.payload_snapshot->>'payment_date' IS DISTINCT FROM v_live_snapshot->>'payment_date'
     OR v_op.payload_snapshot->'amount' IS DISTINCT FROM v_live_snapshot->'amount'
     OR v_op.payload_snapshot->>'payment_method' IS DISTINCT FROM v_live_snapshot->>'payment_method'
     OR v_op.payload_snapshot->>'customer_id' IS DISTINCT FROM v_live_snapshot->>'customer_id'
     OR v_op.payload_snapshot->>'party_ledger_name' IS DISTINCT FROM v_live_snapshot->>'party_ledger_name'
     OR v_op.payload_snapshot->>'party_ledger_external_id' IS DISTINCT FROM v_live_snapshot->>'party_ledger_external_id'
     OR v_op.payload_snapshot->>'cash_bank_ledger_name' IS DISTINCT FROM v_live_snapshot->>'cash_bank_ledger_name'
     OR v_op.payload_snapshot->>'cash_bank_ledger_guid' IS DISTINCT FROM v_live_snapshot->>'cash_bank_ledger_guid' THEN
    RAISE EXCEPTION 'Live payment or ledger metadata changed; dead-letter reconciliation rejected'
      USING ERRCODE = '22023';
  END IF;

  -- Verify allocations differ ONLY in tally_bill_ref (and old tally_bill_ref == invoice_number)
  v_old_allocs := COALESCE(v_op.payload_snapshot->'allocations', '[]'::jsonb);
  v_new_allocs := COALESCE(v_live_snapshot->'allocations', '[]'::jsonb);
  v_alloc_count := pg_catalog.jsonb_array_length(v_new_allocs);

  IF v_alloc_count = 0 OR pg_catalog.jsonb_array_length(v_old_allocs) <> v_alloc_count THEN
    RAISE EXCEPTION 'Allocation count changed; dead-letter reconciliation rejected'
      USING ERRCODE = '22023';
  END IF;

  FOR v_i IN 0..(v_alloc_count - 1) LOOP
    v_old_a := v_old_allocs->v_i;
    v_new_a := v_new_allocs->v_i;

    IF v_old_a->>'allocation_id' IS DISTINCT FROM v_new_a->>'allocation_id'
       OR v_old_a->>'invoice_id' IS DISTINCT FROM v_new_a->>'invoice_id'
       OR v_old_a->>'invoice_number' IS DISTINCT FROM v_new_a->>'invoice_number'
       OR v_old_a->>'tally_invoice_external_id' IS DISTINCT FROM v_new_a->>'tally_invoice_external_id'
       OR v_old_a->'amount' IS DISTINCT FROM v_new_a->'amount' THEN
      RAISE EXCEPTION 'Allocation financial or invoice identity changed; dead-letter reconciliation rejected'
        USING ERRCODE = '22023';
    END IF;

    IF v_old_a->>'tally_bill_ref' IS DISTINCT FROM v_new_a->>'tally_bill_ref' THEN
      IF v_old_a->>'tally_bill_ref' IS DISTINCT FROM v_old_a->>'invoice_number' THEN
        RAISE EXCEPTION 'Original snapshot tally_bill_ref (%) was not a historical invoice_number fallback',
          COALESCE(v_old_a->>'tally_bill_ref', '<null>')
          USING ERRCODE = '22023';
      END IF;
      v_bill_ref_changed := true;
    END IF;
  END LOOP;

  IF NOT v_bill_ref_changed THEN
    RAISE EXCEPTION 'No historical bill-reference correction detected between original and live snapshots'
      USING ERRCODE = '22023';
  END IF;

  IF v_existing_sm.id IS NOT NULL
     AND v_existing_sm.internal_record_id IS DISTINCT FROM v_op.payment_id THEN
    RAISE EXCEPTION 'Tally voucher GUID % is already mapped to a different payment %',
      v_guid, v_existing_sm.internal_record_id
      USING ERRCODE = '23505';
  END IF;

  v_actor := COALESCE(p_actor_id, v_op.initiated_by);

  -- Preserve original payload_snapshot untouched; store reconciled_snapshot + audit fields
  UPDATE public.tally_outbound_operations
  SET status = 'succeeded',
      requires_tally_lookup = false,
      reconciled_snapshot = v_live_snapshot,
      reconciliation_reason = v_reason,
      reconciled_by = v_actor,
      reconciled_at = v_now,
      tally_voucher_guid = v_guid,
      tally_voucher_master_id = v_master_id,
      tally_voucher_number = v_vch_num,
      verified_at = v_now,
      completed_at = v_now,
      claim_token = NULL,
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
      v_bound_company_id,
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
    v_op.attempt_count, 'succeeded', p_agent_id, true, true,
    jsonb_build_object(
      'reconciliation', true,
      'reconciliation_reason', v_reason,
      'reconciled_by', v_actor,
      'reconciled_at', v_now,
      'tally_voucher_guid', v_guid,
      'tally_voucher_master_id', v_master_id,
      'tally_voucher_number', v_vch_num,
      'verification_evidence', p_verification_evidence
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'status', 'succeeded',
    'already_reconciled', false,
    'reconciled_snapshot', v_live_snapshot,
    'tally_voucher_guid', v_guid,
    'tally_voucher_master_id', v_master_id,
    'tally_voucher_number', v_vch_num
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_tally_outbound_dead_letter(
  uuid, uuid, uuid, uuid, uuid, text, text, text, jsonb, text, uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_tally_outbound_dead_letter(
  uuid, uuid, uuid, uuid, uuid, text, text, text, jsonb, text, uuid
) TO service_role;

COMMIT;
