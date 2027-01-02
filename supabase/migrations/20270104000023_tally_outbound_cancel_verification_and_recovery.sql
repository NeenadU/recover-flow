-- ============================================================================
-- Migration 023: Outbound Sales Voucher Cancellation Verification & Dead-Letter Recovery
-- Forward-only migration correcting post-cancellation TallyPrime evidence handling
-- (Tally strips PARTYLEDGERNAME and clears bill allocations upon ACTION="Cancel")
-- and adding audited verification-only dead-letter recovery for cancel_sales_voucher.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Update ack_tally_outbound_operation (11-arg) for actual Tally cancelled-voucher evidence
-- ----------------------------------------------------------------------------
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
  v_evidence_master_id TEXT;
  v_trusted_master_id TEXT;
  v_evidence_party TEXT;
  v_evidence_version_text TEXT;
  v_evidence_version BIGINT;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF p_verified_in_tally IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Record must be verified in TallyPrime before acknowledging success'
      USING ERRCODE = '22023';
  END IF;

  IF v_guid IS NULL THEN
    RAISE EXCEPTION 'Tally GUID is required for outbound acknowledgement'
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
      RAISE EXCEPTION 'Tally company binding is required for Sales Voucher acknowledgement';
    END IF;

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
    -- cancel_sales_voucher: validate actual TallyPrime post-cancellation evidence
    -- (Tally clears PARTYLEDGERNAME and bill allocations on cancelled vouchers).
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

    IF (p_verification_evidence->>'bill_outstanding_verified_cleared') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence must confirm bill_outstanding_verified_cleared=true'
        USING ERRCODE = '22023';
    END IF;

    v_expected_date_ymd := pg_catalog.to_char((v_op.payload_snapshot->>'invoice_date')::date, 'YYYYMMDD');
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'date'), '') IS DISTINCT FROM v_expected_date_ymd THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence date mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_party_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name');
    v_evidence_party := NULLIF(pg_catalog.btrim(p_verification_evidence->>'party_ledger_name'), '');
    IF v_evidence_party IS NOT NULL AND lower(v_evidence_party) <> lower(v_expected_party_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence party ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_evidence_guid := NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_guid'), '');
    IF v_evidence_guid IS NOT NULL AND v_evidence_guid <> v_guid THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence GUID mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF v_master_id IS NULL OR v_master_id !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Numeric Tally Master ID is required for Sales Voucher cancellation acknowledgement'
        USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(
      NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_master_id'), ''),
      NULLIF(pg_catalog.btrim(v_op.tally_voucher_master_id), ''),
      (
        SELECT NULLIF(pg_catalog.btrim(exp_op.tally_voucher_master_id), '')
        FROM public.tally_outbound_operations exp_op
        WHERE exp_op.business_id = v_op.business_id
          AND exp_op.connection_id = v_op.connection_id
          AND pg_catalog.btrim(exp_op.external_company_id) = v_bound_company_id
          AND exp_op.invoice_id = v_op.invoice_id
          AND exp_op.operation_type = 'create_sales_voucher'
          AND exp_op.status = 'succeeded'
          AND pg_catalog.btrim(exp_op.tally_voucher_guid) = v_guid
        ORDER BY exp_op.created_at DESC
        LIMIT 1
      )
    ) INTO v_trusted_master_id;
    IF v_trusted_master_id IS NULL OR v_trusted_master_id !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Trusted original exported Sales Voucher Master ID is missing or invalid'
        USING ERRCODE = '22023';
    END IF;
    IF v_master_id <> v_trusted_master_id THEN
      RAISE EXCEPTION 'Sales Voucher cancellation Master ID does not match original exported voucher Master ID'
        USING ERRCODE = '22023';
    END IF;
    v_evidence_master_id := NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_master_id'), '');
    IF v_evidence_master_id IS NOT NULL AND v_evidence_master_id <> v_master_id THEN
      RAISE EXCEPTION 'Sales Voucher cancellation evidence Master ID mismatch'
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
        'tally_voucher_number', v_vch_num,
        'expected_tally_bill_ref', v_op.payload_snapshot->>'tally_bill_ref',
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
    'tally_ledger_guid', CASE WHEN v_op.operation_type = 'create_customer_ledger' THEN v_guid ELSE NULL END,
    'tally_voucher_number', COALESCE(v_vch_num, v_ledger_name)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ack_tally_outbound_operation(
  uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_tally_outbound_operation(
  uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean, jsonb
) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Audited verification-only dead-letter recovery for cancel_sales_voucher
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reconcile_tally_outbound_sales_cancel_dead_letter(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_invoice_id UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT,
  p_tally_voucher_number TEXT,
  p_verification_evidence JSONB,
  p_reconciliation_reason TEXT DEFAULT 'post_cancel_tally_verification_recovery',
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reconciliation_reason), ''), 'post_cancel_tally_verification_recovery');
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_agent RECORD;
  v_inv RECORD;
  v_existing_sm RECORD;
  v_sm_count INTEGER := 0;
  v_op RECORD;
  v_expected_date_ymd TEXT;
  v_expected_party_ledger TEXT;
  v_expected_vch_num TEXT;
  v_expected_bill_ref TEXT;
  v_evidence_party TEXT;
  v_evidence_guid TEXT;
  v_evidence_master_id TEXT;
  v_trusted_master_id TEXT;
  v_evidence_version_text TEXT;
  v_evidence_version BIGINT;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  IF v_guid IS NULL OR v_master_id IS NULL OR v_master_id !~ '^[0-9]+$' OR v_vch_num IS NULL THEN
    RAISE EXCEPTION 'Verified Tally GUID, numeric Master ID, and Voucher Number are required'
      USING ERRCODE = '22023';
  END IF;

  IF p_verification_evidence IS NULL OR jsonb_typeof(p_verification_evidence) <> 'object' THEN
    RAISE EXCEPTION 'verification_evidence object is required'
      USING ERRCODE = '22023';
  END IF;

  -- Strict lock order: L1 -> L2 -> L5 -> L7 -> L9 -> L11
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
    RAISE EXCEPTION 'Tally company binding is required for dead-letter recovery';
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

  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = p_invoice_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  PERFORM 1 FROM public.customers
  WHERE id = v_inv.customer_id AND business_id = p_business_id
  FOR SHARE;

  SELECT count(*) INTO v_sm_count
  FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND pg_catalog.btrim(external_company_id) = v_bound_company_id
    AND entity_type = 'invoice'
    AND (
      NULLIF(pg_catalog.btrim(external_id), '') = v_guid
      OR internal_record_id = p_invoice_id
    );
  IF v_sm_count <> 1 THEN
    RAISE EXCEPTION 'Unique invoice source_mappings record is required for cancellation dead-letter recovery'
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
      OR internal_record_id = p_invoice_id
    )
  FOR UPDATE;

  IF v_existing_sm.internal_record_id <> p_invoice_id
     OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid THEN
    RAISE EXCEPTION 'Conflicting invoice source_mappings record exists'
      USING ERRCODE = '23505';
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

  IF v_op.operation_type <> 'cancel_sales_voucher' OR v_op.invoice_id IS DISTINCT FROM p_invoice_id THEN
    RAISE EXCEPTION 'Operation is not a matching cancel_sales_voucher operation'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
    RAISE EXCEPTION 'Tally company binding mismatch for cancellation dead-letter recovery'
      USING ERRCODE = '23505';
  END IF;

  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid AND v_op.reconciled_at IS NOT NULL THEN
      RETURN jsonb_build_object(
        'operation_id', v_op.id,
        'status', 'succeeded',
        'already_reconciled', true,
        'tally_voucher_guid', v_op.tally_voucher_guid,
        'tally_voucher_master_id', v_op.tally_voucher_master_id,
        'tally_voucher_number', v_op.tally_voucher_number
      );
    END IF;
    RAISE EXCEPTION 'Operation already succeeded with different state'
      USING ERRCODE = '23505';
  END IF;

  IF v_op.status <> 'dead_letter' OR NOT COALESCE(v_op.requires_tally_lookup, false) THEN
    RAISE EXCEPTION 'Only dead_letter cancel_sales_voucher operations with requires_tally_lookup=true can be recovered'
      USING ERRCODE = '40001';
  END IF;

  IF v_guid IS DISTINCT FROM NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_guid'), '') THEN
    RAISE EXCEPTION 'Sales Voucher cancellation GUID mismatch'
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

  IF (p_verification_evidence->>'bill_outstanding_verified_cleared') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Sales Voucher cancellation evidence must confirm bill_outstanding_verified_cleared=true'
      USING ERRCODE = '22023';
  END IF;

  v_expected_date_ymd := pg_catalog.to_char((v_op.payload_snapshot->>'invoice_date')::date, 'YYYYMMDD');
  IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'date'), '') IS DISTINCT FROM v_expected_date_ymd THEN
    RAISE EXCEPTION 'Sales Voucher cancellation evidence date mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_expected_party_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name');
  v_evidence_party := NULLIF(pg_catalog.btrim(p_verification_evidence->>'party_ledger_name'), '');
  IF v_evidence_party IS NOT NULL AND lower(v_evidence_party) <> lower(v_expected_party_ledger) THEN
    RAISE EXCEPTION 'Sales Voucher cancellation evidence party ledger mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_evidence_guid := NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_guid'), '');
  IF v_evidence_guid IS NOT NULL AND v_evidence_guid <> v_guid THEN
    RAISE EXCEPTION 'Sales Voucher cancellation evidence GUID mismatch'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(
    NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_master_id'), ''),
    NULLIF(pg_catalog.btrim(v_op.tally_voucher_master_id), ''),
    (
      SELECT NULLIF(pg_catalog.btrim(exp_op.tally_voucher_master_id), '')
      FROM public.tally_outbound_operations exp_op
      WHERE exp_op.business_id = v_op.business_id
        AND exp_op.connection_id = v_op.connection_id
        AND pg_catalog.btrim(exp_op.external_company_id) = v_bound_company_id
        AND exp_op.invoice_id = v_op.invoice_id
        AND exp_op.operation_type = 'create_sales_voucher'
        AND exp_op.status = 'succeeded'
        AND pg_catalog.btrim(exp_op.tally_voucher_guid) = v_guid
      ORDER BY exp_op.created_at DESC
      LIMIT 1
    )
  ) INTO v_trusted_master_id;
  IF v_trusted_master_id IS NULL OR v_trusted_master_id !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'Trusted original exported Sales Voucher Master ID is missing or invalid'
      USING ERRCODE = '22023';
  END IF;
  IF v_master_id <> v_trusted_master_id THEN
    RAISE EXCEPTION 'Sales Voucher cancellation Master ID does not match original exported voucher Master ID'
      USING ERRCODE = '22023';
  END IF;

  v_evidence_master_id := NULLIF(pg_catalog.btrim(p_verification_evidence->>'tally_voucher_master_id'), '');
  IF v_evidence_master_id IS NOT NULL AND v_evidence_master_id <> v_master_id THEN
    RAISE EXCEPTION 'Sales Voucher cancellation evidence Master ID mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_expected_vch_num := NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_voucher_number'), '');
  IF v_expected_vch_num IS NOT NULL AND v_vch_num <> v_expected_vch_num THEN
    RAISE EXCEPTION 'Sales Voucher cancellation voucher number mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_expected_bill_ref := NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'), '');
  IF v_expected_bill_ref IS NOT NULL
     AND NULLIF(pg_catalog.btrim(v_existing_sm.tally_bill_ref), '') IS NOT NULL
     AND pg_catalog.btrim(v_existing_sm.tally_bill_ref) <> v_expected_bill_ref THEN
    RAISE EXCEPTION 'Sales Voucher cancellation bill reference mismatch'
      USING ERRCODE = '23505';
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
      tally_voucher_master_id = v_master_id,
      tally_voucher_number = v_vch_num,
      verified_at = v_now,
      completed_at = v_now,
      reconciled_at = v_now,
      reconciled_by = p_actor_id,
      reconciliation_reason = v_reason,
      reconciled_snapshot = p_verification_evidence,
      last_error_code = NULL,
      last_error = NULL,
      updated_at = v_now
  WHERE id = v_op.id;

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
      'reconciled', true,
      'reconciled_by', p_actor_id,
      'reconciliation_reason', v_reason,
      'tally_voucher_guid', v_guid,
      'tally_voucher_master_id', v_master_id,
      'tally_voucher_number', v_vch_num,
      'expected_tally_bill_ref', v_op.payload_snapshot->>'tally_bill_ref',
      'verification_evidence', p_verification_evidence
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'operation_type', v_op.operation_type,
    'status', 'succeeded',
    'reconciled', true,
    'tally_voucher_guid', v_guid,
    'tally_voucher_master_id', v_master_id,
    'tally_voucher_number', v_vch_num
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_tally_outbound_sales_cancel_dead_letter(
  uuid, uuid, uuid, uuid, uuid, text, text, text, jsonb, text, uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_tally_outbound_sales_cancel_dead_letter(
  uuid, uuid, uuid, uuid, uuid, text, text, text, jsonb, text, uuid
) TO service_role;

COMMIT;
