-- Regression tests for Migration 016: Tally bill reference capture & outbound enforcement
-- Executed against a disposable local PostgreSQL 17 instance after replaying 000-016.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := '11111111-1111-4111-8111-111111111116';
  v_biz_id UUID := '22222222-2222-4222-8222-222222222216';
  v_conn_id UUID := '33333333-3333-4333-8333-333333333316';
  v_cust_id UUID := '44444444-4444-4444-8444-444444444416';
  v_inv_id UUID;
  v_inv_no_bill_id UUID;
  v_pay_ok UUID;
  v_pay_missing_bill UUID;
  v_res JSONB;
  v_enq JSONB;
  v_map RECORD;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );

  INSERT INTO auth.users (id, email, created_at, updated_at)
  VALUES (v_owner_id, 'm016_owner@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz_id, 'M016 Biz', v_owner_id);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz_id, v_owner_id, 'owner')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.integration_connections (
    id, business_id, provider, status, external_company_id, external_company_name
  )
  VALUES (v_conn_id, v_biz_id, 'tally', 'connected', 'CO-016', 'M016 Co');

  INSERT INTO public.customers (id, business_id, name, phone, source, external_id)
  VALUES (v_cust_id, v_biz_id, 'RF Test Customer 1', '+919999990016', 'tally', 'CUST-GUID-016');

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, internal_record_id
  )
  VALUES (v_biz_id, v_conn_id, 'customer', 'CO-016', 'CUST-GUID-016', 'RF Test Customer 1', v_cust_id);

  INSERT INTO public.tally_ledger_mappings (
    business_id, connection_id, external_company_id, payment_method, tally_ledger_name
  )
  VALUES (v_biz_id, v_conn_id, 'CO-016', 'Bank Transfer', 'RF Test Bank 1');

  INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment, notes)
  VALUES (v_biz_id, 'staging', 'M016 regression test');

  -- 1. Sync invoice with voucher_number '1' and tally_bill_ref 'RF-TEST-INV-001'
  v_res := public.sync_upsert_tally_invoice(
    p_business_id => v_biz_id,
    p_connection_id => v_conn_id,
    p_external_company_id => 'CO-016',
    p_external_id => 'VCH-GUID-1',
    p_invoice_number => '1',
    p_customer_id => v_cust_id,
    p_invoice_date => CURRENT_DATE,
    p_subtotal => 1000,
    p_total_amount => 1000,
    p_source_hash => 'hash-v1',
    p_external_version => 1,
    p_tally_bill_ref => 'RF-TEST-INV-001'
  );
  IF v_res->>'status' <> 'created' THEN
    RAISE EXCEPTION 'Expected created status, got %', v_res;
  END IF;
  v_inv_id := (v_res->>'internal_record_id')::uuid;

  SELECT * INTO v_map FROM public.source_mappings WHERE internal_record_id = v_inv_id AND entity_type = 'invoice';
  IF v_map.external_reference <> '1' OR v_map.tally_bill_ref <> 'RF-TEST-INV-001' THEN
    RAISE EXCEPTION 'Expected external_reference=1 and tally_bill_ref=RF-TEST-INV-001, got ref=% bill=%',
      v_map.external_reference, v_map.tally_bill_ref;
  END IF;

  -- 2. Incremental sync with NULL p_tally_bill_ref MUST NOT erase verified tally_bill_ref
  v_res := public.sync_upsert_tally_invoice(
    p_business_id => v_biz_id,
    p_connection_id => v_conn_id,
    p_external_company_id => 'CO-016',
    p_external_id => 'VCH-GUID-1',
    p_invoice_number => '1',
    p_customer_id => v_cust_id,
    p_invoice_date => CURRENT_DATE,
    p_subtotal => 1000,
    p_total_amount => 1000,
    p_source_hash => 'hash-v2',
    p_external_version => 2,
    p_tally_bill_ref => NULL
  );
  IF v_res->>'status' <> 'updated' THEN
    RAISE EXCEPTION 'Expected updated status, got %', v_res;
  END IF;

  SELECT * INTO v_map FROM public.source_mappings WHERE internal_record_id = v_inv_id AND entity_type = 'invoice';
  IF v_map.tally_bill_ref <> 'RF-TEST-INV-001' OR v_map.external_reference <> '1' THEN
    RAISE EXCEPTION 'Incremental sync erased tally_bill_ref or mutated external_reference: % / %',
      v_map.tally_bill_ref, v_map.external_reference;
  END IF;

  -- 3. Sync invoice WITHOUT tally_bill_ref (backward-compatible 20-arg style / NULL)
  v_res := public.sync_upsert_tally_invoice(
    p_business_id => v_biz_id,
    p_connection_id => v_conn_id,
    p_external_company_id => 'CO-016',
    p_external_id => 'VCH-GUID-2',
    p_invoice_number => '2',
    p_customer_id => v_cust_id,
    p_invoice_date => CURRENT_DATE,
    p_subtotal => 500,
    p_total_amount => 500,
    p_source_hash => 'hash-2-v1',
    p_external_version => 1
  );
  v_inv_no_bill_id := (v_res->>'internal_record_id')::uuid;

  -- 4. Outbound enqueue for invoice with tally_bill_ref uses RF-TEST-INV-001 (NOT '1')
  v_pay_ok := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 1,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_id, 'amount', 1))
  );

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_id, 'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1')::text,
    true
  );
  SET LOCAL ROLE authenticated;

  v_enq := public.enqueue_tally_outbound_payment(v_pay_ok);
  IF v_enq->'snapshot'->'allocations'->0->>'tally_bill_ref' <> 'RF-TEST-INV-001' THEN
    RAISE EXCEPTION 'Expected snapshot tally_bill_ref=RF-TEST-INV-001, got %',
      v_enq->'snapshot'->'allocations'->0->>'tally_bill_ref';
  END IF;
  IF v_enq->'snapshot'->'allocations'->0->>'invoice_number' <> '1' THEN
    RAISE EXCEPTION 'Expected snapshot invoice_number=1, got %',
      v_enq->'snapshot'->'allocations'->0->>'invoice_number';
  END IF;
  RESET ROLE;

  -- 5. Outbound enqueue for invoice WITHOUT tally_bill_ref MUST FAIL CLOSED (22023)
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_pay_missing_bill := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 1,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_no_bill_id, 'amount', 1))
  );

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'authenticated', 'sub', v_owner_id, 'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1')::text,
    true
  );
  SET LOCAL ROLE authenticated;

  BEGIN
    PERFORM public.enqueue_tally_outbound_payment(v_pay_missing_bill);
    RAISE EXCEPTION 'Expected enqueue to fail closed when tally_bill_ref is missing';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;
  RESET ROLE;

  -- 6. Unchanged invoice (same ALTERID & same source_hash) reaches noop and backfills
  --    missing tally_bill_ref, while genuine hash conflict still returns version_hash_conflict
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_res := public.sync_upsert_tally_invoice(
    p_business_id => v_biz_id,
    p_connection_id => v_conn_id,
    p_external_company_id => 'CO-016',
    p_external_id => 'VCH-GUID-2',
    p_invoice_number => '2',
    p_customer_id => v_cust_id,
    p_invoice_date => CURRENT_DATE,
    p_subtotal => 500,
    p_total_amount => 500,
    p_source_hash => 'hash-2-v1',
    p_external_version => 1,
    p_tally_bill_ref => 'RF-TEST-BILL-001'
  );
  IF v_res->>'status' <> 'noop' THEN
    RAISE EXCEPTION 'Expected noop backfill status, got %', v_res;
  END IF;
  SELECT * INTO v_map FROM public.source_mappings WHERE internal_record_id = v_inv_no_bill_id AND entity_type = 'invoice';
  IF v_map.tally_bill_ref <> 'RF-TEST-BILL-001' THEN
    RAISE EXCEPTION 'Expected noop to backfill tally_bill_ref=RF-TEST-BILL-001, got %', v_map.tally_bill_ref;
  END IF;

  -- Genuine hash conflict at unchanged ALTERID=1 must still return version_hash_conflict
  v_res := public.sync_upsert_tally_invoice(
    p_business_id => v_biz_id,
    p_connection_id => v_conn_id,
    p_external_company_id => 'CO-016',
    p_external_id => 'VCH-GUID-2',
    p_invoice_number => '2',
    p_customer_id => v_cust_id,
    p_invoice_date => CURRENT_DATE,
    p_subtotal => 550,
    p_total_amount => 550,
    p_source_hash => 'hash-2-tampered',
    p_external_version => 1,
    p_tally_bill_ref => 'RF-TEST-BILL-001'
  );
  IF v_res->>'status' <> 'version_hash_conflict' THEN
    RAISE EXCEPTION 'Expected version_hash_conflict for genuine hash mismatch, got %', v_res;
  END IF;
END $$;

ROLLBACK;
