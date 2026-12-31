-- Regression tests for Migration 017: Controlled Dead-Letter Reconciliation
-- Executed against a disposable local PostgreSQL 17 instance after replaying 000-017.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := '11111111-1111-4111-8111-111111111117';
  v_biz_id UUID := '22222222-2222-4222-8222-222222222217';
  v_conn_id UUID := '33333333-3333-4333-8333-333333333317';
  v_agent_id UUID := '44444444-4444-4444-8444-444444444417';
  v_cust_id UUID := '55555555-5555-4555-8555-555555555517';
  v_inv_id UUID := '66666666-6666-4666-8666-666666666617';
  v_pay_id UUID;
  v_pay_inelig UUID;
  v_op_id UUID;
  v_op_inelig UUID;
  v_claim JSONB;
  v_claim_tok UUID;
  v_gate JSONB;
  v_fail JSONB;
  v_rec JSONB;
  v_rec2 JSONB;
  v_op_row RECORD;
  v_sm_count INTEGER;
  v_att_count INTEGER;
  v_valid_evidence JSONB;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );

  INSERT INTO auth.users (id, email, created_at, updated_at)
  VALUES (v_owner_id, 'm017_owner@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz_id, 'M017 Biz', v_owner_id);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz_id, v_owner_id, 'owner')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.integration_connections (
    id, business_id, provider, status, external_company_id, external_company_name
  )
  VALUES (v_conn_id, v_biz_id, 'tally', 'connected', 'CO-017', 'RecoverFlow Test');

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, token_hash, token_prefix, status
  )
  VALUES (v_agent_id, v_biz_id, v_conn_id, 'Agent 017', 'hash-017', 'rfa_017', 'active');

  INSERT INTO public.customers (id, business_id, name, phone, source, external_id)
  VALUES (v_cust_id, v_biz_id, 'RF Test Customer 1', '+919999990017', 'tally', 'CUST-GUID-017');

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status,
    source, external_id
  )
  VALUES (
    v_inv_id, v_biz_id, v_cust_id, '1', CURRENT_DATE, CURRENT_DATE + 30,
    1000, 0, 0, 1000, 0, 'unpaid', 'tally', 'VCH-GUID-017-1'
  );

  -- Initially seed source_mappings with historical fallback tally_bill_ref = '1'
  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id,
    external_reference, tally_bill_ref, internal_record_id
  )
  VALUES
    (v_biz_id, v_conn_id, 'customer', 'CO-017', 'CUST-GUID-017', 'RF Test Customer 1', NULL, v_cust_id),
    (v_biz_id, v_conn_id, 'invoice', 'CO-017', 'VCH-GUID-017-1', '1', '1', v_inv_id);

  INSERT INTO public.tally_ledger_mappings (
    business_id, connection_id, external_company_id, payment_method, tally_ledger_name
  )
  VALUES (v_biz_id, v_conn_id, 'CO-017', 'Bank Transfer', 'RF Test Bank 1');

  INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment, notes)
  VALUES (v_biz_id, 'staging', 'M017 regression test');

  v_pay_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 1,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_id, 'amount', 1))
  );
  v_pay_inelig := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 2,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_id, 'amount', 2))
  );

  -- Enqueue both as authenticated Staging user
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_id, 'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1')::text,
    true
  );
  SET LOCAL ROLE authenticated;

  v_op_id := (public.enqueue_tally_outbound_payment(v_pay_id)->>'operation_id')::uuid;
  v_op_inelig := (public.enqueue_tally_outbound_payment(v_pay_inelig)->>'operation_id')::uuid;

  -- Authenticated caller MUST NOT execute reconcile_tally_outbound_dead_letter
  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
      'TALLY-GUID-3', '6', '3', '{"verified":true}'::jsonb
    );
    RAISE EXCEPTION 'authenticated must not execute reconcile_tally_outbound_dead_letter';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;

  -- Ensure deterministic claim ordering (both ops were enqueued in the same transaction
  -- with identical pg_catalog.now() created_at; claim orders by created_at ASC, id ASC).
  UPDATE public.tally_outbound_operations
  SET created_at = created_at + interval '1 millisecond'
  WHERE id = v_op_inelig
    AND business_id = v_biz_id;

  -- Move v_op_id through claim -> begin_export -> dead_letter(voucher_verification_mismatch)
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );
  SET LOCAL ROLE service_role;

  v_claim := public.claim_tally_outbound_operations(v_biz_id, v_conn_id, v_agent_id, 1, 120);
  v_claim_tok := (v_claim->'operations'->0->>'claim_token')::uuid;
  IF (v_claim->'operations'->0->>'operation_id')::uuid <> v_op_id THEN
    RAISE EXCEPTION 'Expected first claimed op to be v_op_id';
  END IF;

  v_gate := public.begin_tally_outbound_export(v_biz_id, v_conn_id, v_agent_id, v_op_id, v_claim_tok, 120);
  IF (v_gate->>'allowed')::boolean IS NOT true THEN
    RAISE EXCEPTION 'Expected begin_export allowed=true, got %', v_gate;
  END IF;

  v_fail := public.fail_tally_outbound_operation(
    v_biz_id, v_conn_id, v_agent_id, v_op_id, v_claim_tok,
    'voucher_verification_mismatch',
    'Existing Tally voucher did not match expected snapshot: bill_allocations_mismatch',
    true, 60
  );
  IF v_fail->>'status' <> 'dead_letter' THEN
    RAISE EXCEPTION 'Expected dead_letter status, got %', v_fail;
  END IF;
  PERFORM public.record_tally_outbound_verification_diagnostic(
    v_biz_id, v_conn_id, v_agent_id, v_op_id,
    jsonb_build_object('matched_voucher_guid', 'TALLY-GUID-3', 'master_id', '6', 'voucher_number', '3')
  );

  -- Backfill source_mappings.tally_bill_ref to RF-TEST-INV-001
  RESET ROLE;
  UPDATE public.source_mappings
  SET tally_bill_ref = 'RF-TEST-INV-001'
  WHERE business_id = v_biz_id
    AND entity_type = 'invoice'
    AND internal_record_id = v_inv_id;
  SET LOCAL ROLE service_role;

  v_valid_evidence := jsonb_build_object(
    'verified', true,
    'match_count', 1,
    'marker_matched', true,
    'bill_type_agst_ref', true,
    'tally_voucher_guid', 'TALLY-GUID-3',
    'master_id', '6',
    'voucher_number', '3'
  );

  -- 1. Rejects reconciliation without valid independent verification evidence
  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
      'TALLY-GUID-3', '6', '3',
      v_valid_evidence || jsonb_build_object('bill_type_agst_ref', false)
    );
    RAISE EXCEPTION 'Expected rejection when bill_type_agst_ref=false';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;

  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
      'TALLY-GUID-3', '6', '3',
      v_valid_evidence || jsonb_build_object('match_count', 2)
    );
    RAISE EXCEPTION 'Expected rejection when match_count=2';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;

  -- 2. Rejects ineligible (pending) operation
  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_inelig, v_pay_inelig,
      'TALLY-GUID-99', '99', '99',
      jsonb_build_object(
        'verified', true, 'match_count', 1, 'marker_matched', true, 'bill_type_agst_ref', true,
        'tally_voucher_guid', 'TALLY-GUID-99', 'master_id', '99', 'voucher_number', '99'
      )
    );
    RAISE EXCEPTION 'Expected rejection for pending ineligible operation';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;

  -- 3. Rejects unrelated snapshot difference (e.g. changed payment amount)
  RESET ROLE;
  PERFORM private.enter_manual_edit_bypass('payments', v_pay_id);
  UPDATE public.payments SET amount = 2.00 WHERE id = v_pay_id;
  PERFORM private.exit_manual_edit_bypass('payments', v_pay_id);
  SET LOCAL ROLE service_role;

  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
      'TALLY-GUID-3', '6', '3', v_valid_evidence
    );
    RAISE EXCEPTION 'Expected rejection when payment amount changed';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;

  -- Restore exact payment amount = 1.00
  RESET ROLE;
  PERFORM private.enter_manual_edit_bypass('payments', v_pay_id);
  UPDATE public.payments SET amount = 1.00 WHERE id = v_pay_id;
  PERFORM private.exit_manual_edit_bypass('payments', v_pay_id);
  SET LOCAL ROLE service_role;

  -- 4. Valid reconciliation succeeds, preserves original payload_snapshot, writes audit trail
  v_rec := public.reconcile_tally_outbound_dead_letter(
    v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
    'TALLY-GUID-3', '6', '3', v_valid_evidence, 'historical_bill_ref_correction', v_owner_id
  );
  IF v_rec->>'status' <> 'succeeded' OR (v_rec->>'already_reconciled')::boolean IS NOT false THEN
    RAISE EXCEPTION 'Expected first reconciliation to succeed, got %', v_rec;
  END IF;

  SELECT * INTO v_op_row FROM public.tally_outbound_operations WHERE id = v_op_id;
  IF v_op_row.status <> 'succeeded'
     OR v_op_row.requires_tally_lookup IS NOT false
     OR v_op_row.tally_voucher_guid <> 'TALLY-GUID-3'
     OR v_op_row.tally_voucher_master_id <> '6'
     OR v_op_row.tally_voucher_number <> '3'
     OR v_op_row.reconciliation_reason <> 'historical_bill_ref_correction'
     OR v_op_row.reconciled_by <> v_owner_id
     OR v_op_row.reconciled_at IS NULL
     OR (v_op_row.payload_snapshot->'allocations'->0->>'tally_bill_ref') <> '1'
     OR (v_op_row.reconciled_snapshot->'allocations'->0->>'tally_bill_ref') <> 'RF-TEST-INV-001' THEN
    RAISE EXCEPTION 'Unexpected reconciled operation state: %', to_jsonb(v_op_row);
  END IF;

  -- 5. Idempotent replay succeeds without duplicate mappings or attempts
  v_rec2 := public.reconcile_tally_outbound_dead_letter(
    v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
    'TALLY-GUID-3', '6', '3', v_valid_evidence, 'historical_bill_ref_correction', v_owner_id
  );
  IF (v_rec2->>'already_reconciled')::boolean IS NOT true THEN
    RAISE EXCEPTION 'Expected idempotent replay already_reconciled=true, got %', v_rec2;
  END IF;

  SELECT COUNT(*) INTO v_sm_count
  FROM public.source_mappings
  WHERE business_id = v_biz_id AND entity_type = 'payment' AND internal_record_id = v_pay_id;
  IF v_sm_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 payment source_mapping, got %', v_sm_count;
  END IF;

  SELECT COUNT(*) INTO v_att_count
  FROM public.tally_outbound_attempts
  WHERE operation_id = v_op_id AND event_type = 'succeeded';
  IF v_att_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 succeeded attempt row, got %', v_att_count;
  END IF;

  -- Replay with conflicting voucher GUID MUST fail (23505)
  BEGIN
    PERFORM public.reconcile_tally_outbound_dead_letter(
      v_biz_id, v_conn_id, v_agent_id, v_op_id, v_pay_id,
      'TALLY-GUID-OTHER', '7', '4',
      v_valid_evidence || jsonb_build_object('tally_voucher_guid', 'TALLY-GUID-OTHER', 'master_id', '7', 'voucher_number', '4')
    );
    RAISE EXCEPTION 'Expected 23505 when replaying with different voucher GUID';
  EXCEPTION WHEN SQLSTATE '23505' THEN
    NULL;
  END;

  RESET ROLE;
END $$;

ROLLBACK;
