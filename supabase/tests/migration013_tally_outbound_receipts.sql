-- Migration 013 SQL regression suite for outbound TallyPrime receipt voucher foundation.
-- Runs cleanly inside a rollback transaction against any local database with migrations 000-013.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := 'a0130000-0000-4000-8000-000000000001';
  v_viewer_id UUID := 'a0130000-0000-4000-8000-000000000002';
  v_biz_id UUID := 'b0130000-0000-4000-8000-000000000001';
  v_other_biz_id UUID := 'b0130000-0000-4000-8000-000000000002';
  v_conn_id UUID := 'c0130000-0000-4000-8000-000000000001';
  v_other_conn_id UUID := 'c0130000-0000-4000-8000-000000000002';
  v_agent_id UUID := 'd0130000-0000-4000-8000-000000000001';
  v_cust_id UUID := 'e0130000-0000-4000-8000-000000000001';
  v_inv1_id UUID := 'f0130000-0000-4000-8000-000000000001';
  v_inv2_id UUID := 'f0130000-0000-4000-8000-000000000002';
  v_inv_unmapped_id UUID := 'f0130000-0000-4000-8000-000000000003';
  v_pay_ok_id UUID;
  v_pay_multi_id UUID;
  v_pay_retryable_id UUID;
  v_pay_claimed_id UUID;
  v_pay_verifying_id UUID;
  v_pay_dead_letter_id UUID;
  v_pay_unalloc_id UUID;
  v_pay_mixed_id UUID;
  v_pay_tally_id UUID;
  v_mapping_id UUID;
  v_snap JSONB;
  v_res JSONB;
  v_failed BOOLEAN;
  v_op_ok_id UUID;
  v_op_pending_id UUID;
  v_op_retryable_id UUID;
  v_op_claimed_id UUID;
  v_op_verifying_id UUID;
  v_op_dl_id UUID;
  v_existing_issue_id UUID;
  v_claim_token UUID;
  v_attempts_before INTEGER;
  v_src TEXT;
  p1 INTEGER; p2 INTEGER; p5 INTEGER; p6 INTEGER; p7 INTEGER; p8 INTEGER; p9 INTEGER;
  p10_sel INTEGER; p10_upd INTEGER; p10_ins INTEGER; p11_lock INTEGER; p11 INTEGER;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  -- 1. Privileges & fail-closed entitlement checks
  IF has_function_privilege('anon', 'public.enqueue_tally_outbound_payment(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.claim_tally_outbound_operations(uuid,uuid,uuid,integer,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.claim_tally_outbound_operations(uuid,uuid,uuid,integer,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.begin_tally_outbound_export(uuid,uuid,uuid,uuid,uuid,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.ack_tally_outbound_operation(uuid,uuid,uuid,uuid,uuid,text,text,text,boolean,boolean)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fail_tally_outbound_operation(uuid,uuid,uuid,uuid,uuid,text,text,boolean,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.is_tally_outbound_entitled(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.is_tally_outbound_entitled(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Outbound Tally function privileges are misconfigured';
  END IF;

  IF has_table_privilege('authenticated', 'public.tally_outbound_operations', 'INSERT')
     OR has_table_privilege('authenticated', 'public.tally_outbound_operations', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.tally_outbound_operations', 'DELETE')
     OR has_table_privilege('authenticated', 'public.tally_ledger_mappings', 'INSERT')
     OR has_table_privilege('authenticated', 'public.tally_outbound_attempts', 'INSERT') THEN
    RAISE EXCEPTION 'authenticated must not hold direct write privileges on outbound tables';
  END IF;

  -- 2. Structural lock-order verification
  SELECT lower(regexp_replace(prosrc, '\s+', ' ', 'g')) INTO v_src
  FROM pg_proc WHERE oid = 'public.ack_tally_outbound_operation(uuid,uuid,uuid,uuid,uuid,text,text,text,boolean,boolean)'::regprocedure;
  p1 := strpos(v_src, 'from public.businesses where id = p_business_id for key share');
  p2 := strpos(v_src, 'from public.integration_connections where id = p_connection_id and business_id = p_business_id for share');
  p6 := strpos(v_src, 'from public.payments where id = v_pre_payment_id and business_id = p_business_id for update');
  p7 := strpos(v_src, 'from public.source_mappings where business_id = p_business_id');
  p11 := strpos(v_src, 'select * into v_op from public.tally_outbound_operations where id = p_operation_id');
  IF NOT (p1 > 0 AND p1 < p2 AND p2 < p6 AND p6 < p7 AND p7 < p11) THEN
    RAISE EXCEPTION 'ack_tally_outbound_operation lock order is not L1->L2->L6->L7->L11 (% % % % %)', p1, p2, p6, p7, p11;
  END IF;

  -- Verify EVERY reconciliation_issues operation (SELECT FOR UPDATE, UPDATE, INSERT)
  -- happens strictly BEFORE the L11 FOR UPDATE lock on tally_outbound_operations.
  SELECT lower(regexp_replace(prosrc, '\s+', ' ', 'g')) INTO v_src
  FROM pg_proc WHERE oid = 'private.handle_payment_reversal_outbound()'::regprocedure;
  p10_sel := strpos(v_src, 'from public.reconciliation_issues where business_id = new.business_id');
  p10_upd := strpos(v_src, 'update public.reconciliation_issues');
  p10_ins := strpos(v_src, 'insert into public.reconciliation_issues');
  p11_lock := strpos(v_src, 'for v_op in select * from public.tally_outbound_operations');
  IF NOT (p10_sel > 0 AND p10_upd > 0 AND p10_ins > 0 AND p11_lock > 0
          AND p10_sel < p11_lock AND p10_upd < p11_lock AND p10_ins < p11_lock) THEN
    RAISE EXCEPTION 'handle_payment_reversal_outbound must finish all L10 ops before locking L11 (sel=% upd=% ins=% l11=%)',
      p10_sel, p10_upd, p10_ins, p11_lock;
  END IF;

  SELECT lower(regexp_replace(prosrc, '\s+', ' ', 'g')) INTO v_src
  FROM pg_proc WHERE oid = 'private.build_tally_outbound_receipt_snapshot(uuid,uuid,text,uuid)'::regprocedure;
  p5 := strpos(v_src, 'from public.customers where id = v_pre_customer_id');
  p6 := strpos(v_src, 'select * into v_pay from public.payments where id = p_payment_id for update');
  p7 := strpos(v_src, 'from public.source_mappings sm');
  p8 := strpos(v_src, 'from public.payment_allocations where payment_id = p_payment_id');
  p9 := strpos(v_src, 'from public.invoices where id = v_alloc.invoice_id for key share');
  p11 := strpos(v_src, 'from public.tally_ledger_mappings where business_id = p_business_id');
  IF NOT (p5 > 0 AND p5 < p6 AND p6 < p7 AND p7 < p8 AND p8 < p9 AND p9 < p11) THEN
    RAISE EXCEPTION 'build_tally_outbound_receipt_snapshot lock order is not L5->L6->L7->L8->L9->L11 (% % % % % %)', p5, p6, p7, p8, p9, p11;
  END IF;

  SELECT lower(regexp_replace(prosrc, '\s+', ' ', 'g')) INTO v_src
  FROM pg_proc WHERE oid = 'public.enqueue_tally_outbound_payment(uuid)'::regprocedure;
  p1 := strpos(v_src, 'from public.tally_outbound_operations where idempotency_key = v_idempotency_key');
  p2 := strpos(v_src, 'private.build_tally_outbound_receipt_snapshot(');
  IF NOT (p1 > 0 AND p2 > 0 AND p1 < p2) THEN
    RAISE EXCEPTION 'enqueue_tally_outbound_payment must check existing idempotency_key BEFORE building snapshot';
  END IF;

  -- 3. Seed clean test fixtures
  INSERT INTO auth.users(id, email, created_at, updated_at)
  VALUES
    (v_owner_id, 'm013-owner@example.test', now(), now()),
    (v_viewer_id, 'm013-viewer@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses(id, name, owner_id)
  VALUES
    (v_biz_id, 'M013 Biz A', v_owner_id),
    (v_other_biz_id, 'M013 Biz B', v_owner_id);

  INSERT INTO public.business_members(business_id, user_id, role)
  VALUES (v_biz_id, v_viewer_id, 'viewer');

  INSERT INTO public.integration_connections(
    id, business_id, provider, connection_name, status, external_company_id, external_company_name, configuration
  )
  VALUES
    (v_conn_id, v_biz_id, 'tallyprime', 'Conn A', 'connected', 'TALLY-CO-A', 'Company A', '{}'::jsonb),
    (v_other_conn_id, v_other_biz_id, 'tallyprime', 'Conn B', 'connected', 'TALLY-CO-B', 'Company B', '{}'::jsonb);

  INSERT INTO public.sync_agents(
    id, business_id, connection_id, agent_name, token_hash, token_prefix, status
  )
  VALUES (
    v_agent_id, v_biz_id, v_conn_id, 'M013 Agent',
    repeat('a', 64), 'rfa_test', 'active'
  );

  INSERT INTO public.customers(id, business_id, name, phone)
  VALUES (v_cust_id, v_biz_id, 'Mapped Customer', '9013000001');

  INSERT INTO public.invoices(
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status,
    source, external_id
  )
  VALUES
    (v_inv1_id, v_biz_id, v_cust_id, 'M013-INV-1', CURRENT_DATE, CURRENT_DATE + 30, 1000, 0, 0, 1000, 0, 'unpaid',
     'tally', 'INV-GUID-1'),
    (v_inv2_id, v_biz_id, v_cust_id, 'M013-INV-2', CURRENT_DATE, CURRENT_DATE + 30, 1000, 0, 0, 1000, 0, 'unpaid',
     'tally', 'INV-GUID-2'),
    (v_inv_unmapped_id, v_biz_id, v_cust_id, 'M013-INV-UNM', CURRENT_DATE, CURRENT_DATE + 30, 400, 0, 0, 400, 0, 'unpaid',
     'manual', NULL);

  INSERT INTO public.source_mappings(
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  )
  VALUES
    (v_biz_id, v_conn_id, 'customer', 'TALLY-CO-A', 'LEDGER-GUID-1', 'Mapped Customer Ledger', NULL, v_cust_id),
    (v_biz_id, v_conn_id, 'invoice', 'TALLY-CO-A', 'INV-GUID-1', 'SALE/001', 'SALE/001', v_inv1_id),
    (v_biz_id, v_conn_id, 'invoice', 'TALLY-CO-A', 'INV-GUID-2', 'SALE/002', 'SALE/002', v_inv2_id);

  -- 4. Entitlement status MUST be disabled (fail-closed)
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  v_res := public.get_tally_outbound_entitlement_status(v_biz_id);
  IF (v_res->>'enabled')::boolean IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Entitlement must fail closed: %', v_res;
  END IF;

  -- 5. Ledger mapping authorization & cross-company guard
  PERFORM set_config('request.jwt.claim.sub', v_viewer_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.upsert_tally_ledger_mapping(v_biz_id, v_conn_id, 'UPI', 'HDFC Bank');
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'viewer must not be allowed to configure ledger mappings';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.upsert_tally_ledger_mapping(v_biz_id, v_other_conn_id, 'UPI', 'HDFC Bank');
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'cross-business connection ledger mapping must be rejected';
  END IF;

  v_mapping_id := public.upsert_tally_ledger_mapping(v_biz_id, v_conn_id, 'UPI', 'HDFC Bank', 'BANK-GUID-1');
  IF v_mapping_id IS NULL THEN
    RAISE EXCEPTION 'owner ledger mapping upsert failed';
  END IF;

  -- Record test payments
  v_pay_ok_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 100,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv1_id, 'amount', 100))
  );
  v_pay_multi_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 200,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'excel',
    p_allocations => jsonb_build_array(
      jsonb_build_object('invoice_id', v_inv1_id, 'amount', 100),
      jsonb_build_object('invoice_id', v_inv2_id, 'amount', 100)
    )
  );
  v_pay_retryable_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 50,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv1_id, 'amount', 50))
  );
  v_pay_claimed_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 75,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv2_id, 'amount', 75))
  );
  v_pay_verifying_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 60,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv2_id, 'amount', 60))
  );
  v_pay_dead_letter_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 80,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'csv',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv2_id, 'amount', 80))
  );
  v_pay_unalloc_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 100,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'manual',
    p_allocations => '[]'::jsonb
  );
  v_pay_mixed_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 200,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'csv',
    p_allocations => jsonb_build_array(
      jsonb_build_object('invoice_id', v_inv2_id, 'amount', 100),
      jsonb_build_object('invoice_id', v_inv_unmapped_id, 'amount', 100)
    )
  );

  -- 6. Public enqueue, claim & begin_export RPCs MUST fail closed while unentitled
  v_failed := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_payment(v_pay_ok_id);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'enqueue_tally_outbound_payment must fail closed when unentitled';
  END IF;

  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', NULL, true);

  v_failed := false;
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_id, v_conn_id, v_agent_id, 5, 120);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'claim_tally_outbound_operations must fail closed when unentitled';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.begin_tally_outbound_export(v_biz_id, v_conn_id, v_agent_id, gen_random_uuid(), gen_random_uuid(), 120);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'begin_tally_outbound_export must fail closed when unentitled';
  END IF;

  -- 7. Snapshot validation tests
  v_pay_tally_id := public.record_payment_with_allocations(
    p_business_id => v_biz_id, p_customer_id => v_cust_id, p_amount => 50,
    p_payment_date => CURRENT_DATE, p_payment_method => 'UPI', p_source => 'tally',
    p_external_id => 'TALLY-RCPT-1', p_connection_id => v_conn_id, p_external_company_id => 'TALLY-CO-A',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv2_id, 'amount', 50))
  );

  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_ok_id);
  IF v_snap->>'cash_bank_ledger_name' <> 'HDFC Bank'
     OR jsonb_array_length(v_snap->'allocations') <> 1
     OR v_snap->'allocations'->0->>'tally_bill_ref' <> 'SALE/001' THEN
    RAISE EXCEPTION 'Unexpected single-invoice snapshot: %', v_snap;
  END IF;

  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_multi_id);
  IF jsonb_array_length(v_snap->'allocations') <> 2 THEN
    RAISE EXCEPTION 'Unexpected multi-invoice snapshot: %', v_snap;
  END IF;

  v_failed := false;
  BEGIN
    PERFORM private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_unalloc_id);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'Unallocated payment must be blocked';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_mixed_id);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'Mixed mapped/unmapped invoice payment must be blocked';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_tally_id);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'Tally-originated payment must be blocked';
  END IF;

  -- 8. Ack + ambiguous timeout + duplicate ack idempotency
  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_ok_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key,
    payload_snapshot, status, requires_tally_lookup, claimed_by_agent_id, claim_token, claimed_at, claimed_until, attempt_count
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_ok_id, v_snap->>'idempotency_key',
    v_snap, 'verifying', true, v_agent_id, '11111111-1111-4111-8111-111111111111', now(), now() + interval '2 minutes', 1
  )
  RETURNING id, claim_token INTO v_op_ok_id, v_claim_token;

  v_failed := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz_id, v_conn_id, v_agent_id, v_op_ok_id, '22222222-2222-4222-8222-222222222222',
      'VCH-GUID-OK', '101', 'RCPT/001', true, true
    );
  EXCEPTION WHEN serialization_failure THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'stale claim token must be rejected';
  END IF;

  v_res := public.fail_tally_outbound_operation(
    v_biz_id, v_conn_id, v_agent_id, v_op_ok_id, v_claim_token,
    'ambiguous_timeout', 'HTTP timeout after sending voucher XML', false, 30
  );
  IF v_res->>'status' <> 'retryable_failed'
     OR (v_res->>'requires_tally_lookup')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Ambiguous timeout must stay retryable with requires_tally_lookup=true: %', v_res;
  END IF;

  UPDATE public.tally_outbound_operations
  SET status = 'verifying', claim_token = v_claim_token, claimed_until = now() + interval '2 minutes', attempt_count = 2
  WHERE id = v_op_ok_id;

  v_res := public.ack_tally_outbound_operation(
    v_biz_id, v_conn_id, v_agent_id, v_op_ok_id, v_claim_token,
    'VCH-GUID-OK', '101', 'RCPT/001', false, true
  );
  IF v_res->>'status' <> 'succeeded' OR (v_res->>'already_acknowledged')::boolean <> false THEN
    RAISE EXCEPTION 'Unexpected ack result: %', v_res;
  END IF;
  IF (SELECT requires_tally_lookup FROM public.tally_outbound_operations WHERE id = v_op_ok_id) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Verified ack must clear requires_tally_lookup';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.source_mappings
    WHERE business_id = v_biz_id AND connection_id = v_conn_id
      AND entity_type = 'payment' AND external_id = 'VCH-GUID-OK'
      AND internal_record_id = v_pay_ok_id
  ) THEN
    RAISE EXCEPTION 'source_mappings row missing after verified outbound ack';
  END IF;

  v_res := public.ack_tally_outbound_operation(
    v_biz_id, v_conn_id, v_agent_id, v_op_ok_id, v_claim_token,
    'VCH-GUID-OK', '101', 'RCPT/001', false, true
  );
  IF (v_res->>'already_acknowledged')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Duplicate ack was not idempotent: %', v_res;
  END IF;

  -- 9A. Reversal when NO outbound_reversal_review issue exists (succeeded op)
  PERFORM public.reverse_invoice_payment(v_pay_ok_id);
  IF (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_ok_id) <> 'succeeded' THEN
    RAISE EXCEPTION 'Post-export reversal must preserve succeeded outbound operation';
  END IF;
  IF (SELECT COUNT(*) FROM public.reconciliation_issues
      WHERE business_id = v_biz_id AND issue_type = 'outbound_reversal_review'
        AND entity_type = 'payment' AND internal_record_id = v_pay_ok_id AND status = 'open') <> 1 THEN
    RAISE EXCEPTION 'Post-export reversal must create exactly one open outbound_reversal_review issue';
  END IF;

  -- Duplicate reversal idempotency: no extra issue or attempt rows
  SELECT COUNT(*) INTO v_attempts_before
  FROM public.tally_outbound_attempts WHERE operation_id = v_op_ok_id;
  v_res := public.reverse_invoice_payment(v_pay_ok_id);
  IF (v_res->>'already_cancelled')::boolean IS DISTINCT FROM true
     OR (SELECT COUNT(*) FROM public.tally_outbound_attempts WHERE operation_id = v_op_ok_id) <> v_attempts_before
     OR (SELECT COUNT(*) FROM public.reconciliation_issues
         WHERE business_id = v_biz_id AND issue_type = 'outbound_reversal_review'
           AND entity_type = 'payment' AND internal_record_id = v_pay_ok_id AND status = 'open') <> 1 THEN
    RAISE EXCEPTION 'Duplicate reversal altered outbound review issue or attempt history';
  END IF;

  -- 9B. Reversal when an outbound_reversal_review issue ALREADY exists (dead_letter op)
  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_dead_letter_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key,
    payload_snapshot, status, tally_voucher_guid, tally_voucher_number, attempt_count
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_dead_letter_id, v_snap->>'idempotency_key',
    v_snap, 'dead_letter', 'VCH-GUID-DL', 'RCPT/DL', 5
  )
  RETURNING id INTO v_op_dl_id;

  INSERT INTO public.reconciliation_issues(
    business_id, connection_id, issue_type, entity_type, internal_record_id,
    description, expected_value, actual_value, details, status
  )
  VALUES (
    v_biz_id, v_conn_id, 'outbound_reversal_review', 'payment', v_pay_dead_letter_id,
    'Pre-existing manual review issue', 80.00, 0.00, '{"preexisting": true}'::jsonb, 'open'
  )
  RETURNING id INTO v_existing_issue_id;

  PERFORM public.reverse_invoice_payment(v_pay_dead_letter_id);
  IF (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_dl_id) <> 'dead_letter' THEN
    RAISE EXCEPTION 'Reversal must preserve dead_letter outbound operation';
  END IF;
  IF (SELECT COUNT(*) FROM public.reconciliation_issues
      WHERE business_id = v_biz_id AND issue_type = 'outbound_reversal_review'
        AND entity_type = 'payment' AND internal_record_id = v_pay_dead_letter_id AND status = 'open') <> 1 THEN
    RAISE EXCEPTION 'Reversal must update existing review issue rather than duplicating it';
  END IF;
  IF (SELECT details->>'outbound_status' FROM public.reconciliation_issues WHERE id = v_existing_issue_id) <> 'dead_letter'
     OR (SELECT details->>'preexisting' FROM public.reconciliation_issues WHERE id = v_existing_issue_id) <> 'true' THEN
    RAISE EXCEPTION 'Existing review issue was not merged with dead_letter reversal details';
  END IF;

  -- 9C. Reversal preserves 'verifying' op and creates manual-review issue
  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_verifying_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key,
    payload_snapshot, status, requires_tally_lookup, claimed_by_agent_id, claim_token, claimed_at, claimed_until, attempt_count
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_verifying_id, v_snap->>'idempotency_key',
    v_snap, 'verifying', true, v_agent_id, '44444444-4444-4444-8444-444444444444', now(), now() + interval '2 minutes', 1
  )
  RETURNING id INTO v_op_verifying_id;

  PERFORM public.reverse_invoice_payment(v_pay_verifying_id);
  IF (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_verifying_id) <> 'verifying'
     OR (SELECT COUNT(*) FROM public.reconciliation_issues
         WHERE business_id = v_biz_id AND issue_type = 'outbound_reversal_review'
           AND internal_record_id = v_pay_verifying_id AND status = 'open') <> 1 THEN
    RAISE EXCEPTION 'Reversal must preserve verifying op and open outbound_reversal_review issue';
  END IF;

  -- 9D. Pre-export reversal cancels 'pending', 'retryable_failed', and 'claimed' ops with NO review issue
  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_multi_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key, payload_snapshot, status
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_multi_id, v_snap->>'idempotency_key', v_snap, 'pending'
  )
  RETURNING id INTO v_op_pending_id;

  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_retryable_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key, payload_snapshot, status, attempt_count
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_retryable_id, v_snap->>'idempotency_key', v_snap, 'retryable_failed', 1
  )
  RETURNING id INTO v_op_retryable_id;

  v_snap := private.build_tally_outbound_receipt_snapshot(v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_claimed_id);
  INSERT INTO public.tally_outbound_operations(
    business_id, connection_id, external_company_id, payment_id, idempotency_key,
    payload_snapshot, status, claimed_by_agent_id, claim_token, claimed_at, claimed_until, attempt_count
  )
  VALUES (
    v_biz_id, v_conn_id, 'TALLY-CO-A', v_pay_claimed_id, v_snap->>'idempotency_key',
    v_snap, 'claimed', v_agent_id, '33333333-3333-4333-8333-333333333333', now(), now() + interval '2 minutes', 1
  )
  RETURNING id INTO v_op_claimed_id;

  PERFORM public.reverse_invoice_payment(v_pay_multi_id);
  PERFORM public.reverse_invoice_payment(v_pay_retryable_id);
  PERFORM public.reverse_invoice_payment(v_pay_claimed_id);

  IF (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_pending_id) <> 'cancelled'
     OR (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_retryable_id) <> 'cancelled'
     OR (SELECT status FROM public.tally_outbound_operations WHERE id = v_op_claimed_id) <> 'cancelled'
     OR EXISTS (
       SELECT 1 FROM public.reconciliation_issues
       WHERE business_id = v_biz_id
         AND issue_type = 'outbound_reversal_review'
         AND internal_record_id IN (v_pay_multi_id, v_pay_retryable_id, v_pay_claimed_id)
     ) THEN
    RAISE EXCEPTION 'Pre-export ops (pending, retryable_failed, claimed) must auto-cancel without review issues';
  END IF;

  -- 10. Business deletion cascade removes all outbound tables cleanly
  DELETE FROM public.businesses WHERE id = v_biz_id;
  IF EXISTS (SELECT 1 FROM public.tally_outbound_attempts WHERE business_id = v_biz_id)
     OR EXISTS (SELECT 1 FROM public.tally_outbound_operations WHERE business_id = v_biz_id)
     OR EXISTS (SELECT 1 FROM public.tally_ledger_mappings WHERE business_id = v_biz_id)
     OR EXISTS (SELECT 1 FROM public.payments WHERE business_id = v_biz_id)
     OR EXISTS (SELECT 1 FROM public.businesses WHERE id = v_biz_id) THEN
    RAISE EXCEPTION 'Business deletion cascade failed to clean up outbound Tally tables';
  END IF;

  RAISE NOTICE 'Migration 013 outbound TallyPrime receipt voucher foundation checks passed';
END
$$;

ROLLBACK;
