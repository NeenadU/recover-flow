-- ============================================================================
-- Migration 023 Regression Test: Cancelled-Voucher Evidence & Dead-Letter Recovery
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner UUID := '23232323-0000-4000-8000-000000000001';
  v_biz UUID := '23232323-0000-4000-8000-000000000011';
  v_conn UUID := '23232323-0000-4000-8000-000000000021';
  v_agent UUID := '23232323-0000-4000-8000-000000000031';
  v_cust UUID := '23232323-0000-4000-8000-000000000041';
  v_inv_ack UUID := '23232323-0000-4000-8000-000000000051';
  v_inv_dl UUID := '23232323-0000-4000-8000-000000000052';
  v_company TEXT := 'CO-M023-CANCEL';
  v_guid_ack TEXT := 'CO-M023-VCH-1';
  v_guid_dl TEXT := 'CO-M023-VCH-2';
  v_op_ack UUID := '23232323-0000-4000-8000-000000000061';
  v_op_dl UUID := '23232323-0000-4000-8000-000000000062';
  v_claim_tok UUID := '23232323-0000-4000-8000-000000000071';
  v_ack JSONB;
  v_rec JSONB;
  v_inv_row public.invoices%ROWTYPE;
  v_op_row public.tally_outbound_operations%ROWTYPE;
  v_sm_row public.source_mappings%ROWTYPE;
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES (v_owner, 'm023-owner@example.com')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz, 'M023 Biz', v_owner);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz, v_owner, 'owner');

  INSERT INTO public.integration_connections (
    id, business_id, provider, connection_name, status, external_company_id, external_company_name
  ) VALUES (
    v_conn, v_biz, 'tallyprime', 'M023 Conn', 'connected', v_company, 'M023 Tally Co'
  );

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, agent_version, token_hash, token_prefix, status, allowed_outbound_types
  ) VALUES (
    v_agent, v_biz, v_conn, 'M023 Agent', '1.0.0', 'hash-m023', 'rf_m023', 'active',
    ARRAY['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher', 'cancel_sales_voucher']
  );

  INSERT INTO private.tally_outbound_staging_allowlist (
    business_id, project_ref, environment, sales_voucher_export_enabled, sales_voucher_cancel_enabled
  ) VALUES (
    v_biz, 'oxmxzisoysquoabnvlwu', 'staging', true, true
  )
  ON CONFLICT (id) DO UPDATE SET
    business_id = v_biz,
    sales_voucher_export_enabled = true,
    sales_voucher_cancel_enabled = true;

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  INSERT INTO public.customers (id, business_id, name, phone, source, is_active)
  VALUES (v_cust, v_biz, 'RF Outbound Cust Test 001', '9876543210', 'tally', true);
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  ) VALUES
    (v_inv_ack, v_biz, v_cust, 'INV-M023-ACK', '2027-01-02', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual'),
    (v_inv_dl, v_biz, v_cust, 'INV-M023-DL', '2027-01-02', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual');

  INSERT INTO public.tally_outbound_operations (
    business_id, connection_id, external_company_id, invoice_id, operation_type, status,
    idempotency_key, tally_voucher_guid, tally_voucher_master_id, tally_voucher_number, verified_at, completed_at, payload_snapshot
  ) VALUES
    (
      v_biz, v_conn, v_company, v_inv_ack, 'create_sales_voucher', 'succeeded',
      'rf-inv-exp-' || v_inv_ack::text, v_guid_ack, '11', '6', pg_catalog.now(), pg_catalog.now(),
      jsonb_build_object('invoice_id', v_inv_ack)
    ),
    (
      v_biz, v_conn, v_company, v_inv_dl, 'create_sales_voucher', 'succeeded',
      'rf-inv-exp-' || v_inv_dl::text, v_guid_dl, '13', '7', pg_catalog.now(), pg_catalog.now(),
      jsonb_build_object('invoice_id', v_inv_dl)
    );

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  ) VALUES
    (v_biz, v_conn, 'invoice', v_company, v_guid_ack, '6', 'RF-INV-' || v_inv_ack::text, v_inv_ack),
    (v_biz, v_conn, 'invoice', v_company, v_guid_dl, '7', 'RF-INV-' || v_inv_dl::text, v_inv_dl);

  INSERT INTO public.tally_outbound_operations (
    id, business_id, connection_id, external_company_id, invoice_id, operation_type, status,
    requires_tally_lookup, attempt_count, claim_token, claimed_by_agent_id, claimed_until,
    idempotency_key, tally_voucher_guid, tally_voucher_number, payload_snapshot
  ) VALUES
    (
      v_op_ack, v_biz, v_conn, v_company, v_inv_ack, 'cancel_sales_voucher', 'verifying',
      true, 1, v_claim_tok, v_agent, pg_catalog.now() + interval '5 minutes',
      'rf-inv-cancel-' || v_inv_ack::text, v_guid_ack, '6',
      jsonb_build_object(
        'invoice_id', v_inv_ack,
        'invoice_date', '2027-01-02',
        'total_amount', 100,
        'tally_voucher_guid', v_guid_ack,
        'tally_voucher_number', '6',
        'tally_bill_ref', 'RF-INV-' || v_inv_ack::text,
        'party_ledger_name', 'RF Outbound Cust Test 001',
        'cancellation_reason', 'Test M023 ack'
      )
    ),
    (
      v_op_dl, v_biz, v_conn, v_company, v_inv_dl, 'cancel_sales_voucher', 'dead_letter',
      true, 1, NULL, v_agent, NULL,
      'rf-inv-cancel-' || v_inv_dl::text, v_guid_dl, '7',
      jsonb_build_object(
        'invoice_id', v_inv_dl,
        'invoice_date', '2027-01-02',
        'total_amount', 100,
        'tally_voucher_guid', v_guid_dl,
        'tally_voucher_number', '7',
        'tally_bill_ref', 'RF-INV-' || v_inv_dl::text,
        'party_ledger_name', 'RF Outbound Cust Test 001',
        'cancellation_reason', 'Test M023 dead_letter recovery'
      )
    );

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  -- 1. Reject mismatched non-empty party_ledger_name and missing bill_outstanding_verified_cleared
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_ack, v_claim_tok,
      v_guid_ack, '11', '6', false, true,
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', true,
        'date', '20270102',
        'party_ledger_name', 'Wrong Customer',
        'tally_voucher_guid', v_guid_ack,
        'tally_voucher_master_id', '11',
        'tally_voucher_number', '6',
        'alter_id', '12'
      )
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected mismatched non-empty party_ledger_name to fail';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_ack, v_claim_tok,
      v_guid_ack, '11', '6', false, true,
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', false,
        'date', '20270102',
        'party_ledger_name', '',
        'tally_voucher_guid', v_guid_ack,
        'tally_voucher_master_id', '11',
        'tally_voucher_number', '6',
        'alter_id', '12'
      )
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected bill_outstanding_verified_cleared=false to fail';
  END IF;

  -- 1b. Reject mismatched numeric Master ID vs trusted exported voucher Master ID
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_ack, v_claim_tok,
      v_guid_ack, '999', '6', false, true,
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', true,
        'date', '20270102',
        'party_ledger_name', '',
        'tally_voucher_guid', v_guid_ack,
        'tally_voucher_master_id', '999',
        'tally_voucher_number', '6',
        'alter_id', '12'
      )
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected mismatched numeric Master ID in ack to fail';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.reconcile_tally_outbound_sales_cancel_dead_letter(
      v_biz, v_conn, v_agent, v_op_dl, v_inv_dl,
      v_guid_dl, '999', '7',
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', true,
        'date', '20270102',
        'party_ledger_name', '',
        'tally_voucher_guid', v_guid_dl,
        'tally_voucher_master_id', '999',
        'tally_voucher_number', '7',
        'alter_id', '14'
      ),
      'post_cancel_tally_verification_recovery',
      v_owner
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected mismatched numeric Master ID in dead-letter recovery to fail';
  END IF;

  -- 1c. Reject missing trusted original Master ID in both ack and dead-letter recovery
  RESET ROLE;
  UPDATE public.tally_outbound_operations
  SET tally_voucher_master_id = NULL
  WHERE business_id = v_biz AND operation_type = 'create_sales_voucher';
  SET LOCAL ROLE service_role;

  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_ack, v_claim_tok,
      v_guid_ack, '11', '6', false, true,
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', true,
        'date', '20270102',
        'party_ledger_name', '',
        'tally_voucher_guid', v_guid_ack,
        'tally_voucher_master_id', '11',
        'tally_voucher_number', '6',
        'alter_id', '12'
      )
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected missing trusted Master ID in ack to fail';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.reconcile_tally_outbound_sales_cancel_dead_letter(
      v_biz, v_conn, v_agent, v_op_dl, v_inv_dl,
      v_guid_dl, '13', '7',
      jsonb_build_object(
        'voucher_type', 'Sales',
        'is_cancelled', true,
        'bill_outstanding_verified_cleared', true,
        'date', '20270102',
        'party_ledger_name', '',
        'tally_voucher_guid', v_guid_dl,
        'tally_voucher_master_id', '13',
        'tally_voucher_number', '7',
        'alter_id', '14'
      ),
      'post_cancel_tally_verification_recovery',
      v_owner
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected missing trusted Master ID in dead-letter recovery to fail';
  END IF;

  -- Restore trusted Master IDs for positive ack & recovery assertions
  RESET ROLE;
  UPDATE public.tally_outbound_operations
  SET tally_voucher_master_id = '11'
  WHERE business_id = v_biz AND invoice_id = v_inv_ack AND operation_type = 'create_sales_voucher';
  UPDATE public.tally_outbound_operations
  SET tally_voucher_master_id = '13'
  WHERE business_id = v_biz AND invoice_id = v_inv_dl AND operation_type = 'create_sales_voucher';
  SET LOCAL ROLE service_role;

  -- 2. Accept actual Tally cancelled-voucher evidence (empty party_ledger_name, bill cleared)
  v_ack := public.ack_tally_outbound_operation(
    v_biz, v_conn, v_agent, v_op_ack, v_claim_tok,
    v_guid_ack, '11', '6', false, true,
    jsonb_build_object(
      'voucher_type', 'Sales',
      'is_cancelled', true,
      'bill_outstanding_verified_cleared', true,
      'date', '20270102',
      'party_ledger_name', '',
      'tally_voucher_guid', v_guid_ack,
      'tally_voucher_master_id', '11',
      'tally_voucher_number', '6',
      'alter_id', '12'
    )
  );
  IF v_ack->>'status' <> 'succeeded' THEN
    RAISE EXCEPTION 'Expected succeeded ack for empty party_ledger_name, got %', v_ack;
  END IF;

  SELECT * INTO v_inv_row FROM public.invoices WHERE id = v_inv_ack;
  IF v_inv_row.status <> 'cancelled' THEN
    RAISE EXCEPTION 'Expected ack invoice cancelled, got %', v_inv_row.status;
  END IF;

  -- 3. Audited dead-letter recovery for cancel_sales_voucher
  v_rec := public.reconcile_tally_outbound_sales_cancel_dead_letter(
    v_biz, v_conn, v_agent, v_op_dl, v_inv_dl,
    v_guid_dl, '13', '7',
    jsonb_build_object(
      'voucher_type', 'Sales',
      'is_cancelled', true,
      'bill_outstanding_verified_cleared', true,
      'date', '20270102',
      'party_ledger_name', '',
      'tally_voucher_guid', v_guid_dl,
      'tally_voucher_master_id', '13',
      'tally_voucher_number', '7',
      'alter_id', '14'
    ),
    'post_cancel_tally_verification_recovery',
    v_owner
  );
  IF v_rec->>'status' <> 'succeeded' OR NOT (v_rec->>'reconciled')::boolean THEN
    RAISE EXCEPTION 'Expected succeeded dead-letter recovery, got %', v_rec;
  END IF;

  SELECT * INTO v_op_row FROM public.tally_outbound_operations WHERE id = v_op_dl;
  IF v_op_row.status <> 'succeeded' OR v_op_row.reconciled_by <> v_owner OR v_op_row.tally_voucher_master_id <> '13' THEN
    RAISE EXCEPTION 'Unexpected dead-letter operation state after recovery: %', to_jsonb(v_op_row);
  END IF;

  SELECT * INTO v_inv_row FROM public.invoices WHERE id = v_inv_dl;
  IF v_inv_row.status <> 'cancelled' OR v_inv_row.invoice_number <> 'INV-M023-DL' OR v_inv_row.source <> 'manual' THEN
    RAISE EXCEPTION 'Unexpected invoice state after dead-letter recovery: %', to_jsonb(v_inv_row);
  END IF;

  SELECT * INTO v_sm_row FROM public.source_mappings WHERE business_id = v_biz AND entity_type = 'invoice' AND internal_record_id = v_inv_dl;
  IF v_sm_row.external_version <> 14 OR v_sm_row.tally_bill_ref <> ('RF-INV-' || v_inv_dl::text) THEN
    RAISE EXCEPTION 'Expected source_mappings preserved with external_version=14';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.tally_outbound_attempts
    WHERE operation_id = v_op_dl
      AND event_type = 'succeeded'
      AND verified_in_tally = true
      AND (details->>'reconciled')::boolean = true
  ) THEN
    RAISE EXCEPTION 'Expected audited reconciled attempt row';
  END IF;

  RAISE NOTICE 'Migration 023 regression test PASSED';
END $$;

ROLLBACK;
