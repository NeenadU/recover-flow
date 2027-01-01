-- Regression test for Migration 020: Outbound Invoice (Sales Voucher) Synchronization Foundation
BEGIN;

DO $$
DECLARE
  v_owner UUID := '20202020-0000-4000-8000-000000000001';
  v_outsider UUID := '20202020-0000-4000-8000-000000000002';
  v_biz UUID := '20202020-0000-4000-8000-000000000010';
  v_other_biz UUID := '20202020-0000-4000-8000-000000000011';
  v_conn UUID := '20202020-0000-4000-8000-000000000020';
  v_other_conn UUID := '20202020-0000-4000-8000-000000000021';
  v_agent UUID := '20202020-0000-4000-8000-000000000030';
  v_cust UUID := '20202020-0000-4000-8000-000000000040';
  v_unmapped_cust UUID := '20202020-0000-4000-8000-000000000041';
  v_inv_ok UUID := '20202020-0000-4000-8000-000000000050';
  v_inv_draft UUID := '20202020-0000-4000-8000-000000000051';
  v_inv_cancel UUID := '20202020-0000-4000-8000-000000000052';
  v_inv_paid UUID := '20202020-0000-4000-8000-000000000053';
  v_inv_zero UUID := '20202020-0000-4000-8000-000000000054';
  v_inv_tax UUID := '20202020-0000-4000-8000-000000000055';
  v_inv_disc UUID := '20202020-0000-4000-8000-000000000056';
  v_inv_unmapped_c UUID := '20202020-0000-4000-8000-000000000057';
  v_inv_snap_chg UUID := '20202020-0000-4000-8000-000000000058';
  v_inv_other_biz UUID := '20202020-0000-4000-8000-000000000059';
  v_inv_csv UUID := '20202020-0000-4000-8000-00000000005a';
  v_inv_multi UUID := '20202020-0000-4000-8000-00000000005b';
  v_err_msg TEXT;
  v_err_state TEXT;
  v_company TEXT := '35ca8353-db28-48f6-9e3e-eba6315b5bfe';
  v_cust_guid TEXT := '35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1';
  v_vch_guid TEXT := '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000099';
  v_sales_map_id UUID;
  v_enq JSONB;
  v_dup JSONB;
  v_op_id UUID;
  v_claim JSONB;
  v_claim_token UUID;
  v_gate JSONB;
  v_ack JSONB;
  v_sm RECORD;
  v_pay_res JSONB;
  v_pay_id UUID;
  v_rcpt_enq JSONB;
  v_rt_noop JSONB;
  v_rt_diff JSONB;
  v_rt_cancel JSONB;
  v_rt_defer JSONB;
  v_ev_valid JSONB;
  v_blocked BOOLEAN;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES (v_owner, 'm020-owner@example.com'), (v_outsider, 'm020-outsider@example.com')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz, 'M020 Outbound Invoice Biz', v_owner),
         (v_other_biz, 'M020 Other Biz', v_outsider);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz, v_owner, 'owner'), (v_other_biz, v_outsider, 'owner');

  INSERT INTO public.integration_connections (
    id, business_id, provider, connection_name, status, external_company_id, external_company_name
  )
  VALUES (
    v_conn, v_biz, 'tallyprime', 'TallyPrime', 'connected', v_company, 'M020 Company'
  ), (
    v_other_conn, v_other_biz, 'tallyprime', 'TallyPrime Other', 'connected', v_company, 'M020 Other Co'
  );

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, agent_version, token_hash, token_prefix, status
  )
  VALUES (
    v_agent, v_biz, v_conn, 'M020 Agent', '1.0.0', 'hash-m020', 'rf_m020', 'active'
  );

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  INSERT INTO public.customers (id, business_id, name, phone, email, source, is_active)
  VALUES
    (v_cust, v_biz, 'M020 Mapped Cust', '9876543210', 'm020@example.com', 'tally', true),
    (v_unmapped_cust, v_biz, 'M020 Unmapped Cust', '9876543211', NULL, 'manual', true);

  -- Map v_cust to Tally ledger
  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id,
    external_id, external_reference, internal_record_id
  )
  VALUES (
    v_biz, v_conn, 'customer', v_company,
    v_cust_guid, 'M020 Mapped Cust', v_cust
  );

  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);

  -- Seed manual invoices for all edge cases
  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  ) VALUES
    (v_inv_ok, v_biz, v_cust, 'INV-M020-OK', '2027-01-01', '2027-01-31', 500, 0, 0, 500, 0, 'unpaid', 'manual'),
    (v_inv_cancel, v_biz, v_cust, 'INV-M020-CANCEL', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual'),
    (v_inv_paid, v_biz, v_cust, 'INV-M020-PAID', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual'),
    (v_inv_tax, v_biz, v_cust, 'INV-M020-TAX', '2027-01-01', '2027-01-31', 100, 0, 18, 118, 0, 'unpaid', 'manual'),
    (v_inv_disc, v_biz, v_cust, 'INV-M020-DISC', '2027-01-01', '2027-01-31', 100, 10, 0, 90, 0, 'unpaid', 'manual'),
    (v_inv_unmapped_c, v_biz, v_unmapped_cust, 'INV-M020-UNMAP', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual'),
    (v_inv_snap_chg, v_biz, v_cust, 'INV-M020-CHG', '2027-01-01', '2027-01-31', 200, 0, 0, 200, 0, 'unpaid', 'manual'),
    (v_inv_csv, v_biz, v_cust, 'INV-M020-CSV', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'csv'),
    (v_inv_multi, v_biz, v_cust, 'INV-M020-MULTI', '2027-01-01', '2027-01-31', 200, 0, 0, 200, 0, 'unpaid', 'manual');

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES
    (v_inv_ok, 'Service A', 1, 500, 0, 500),
    (v_inv_multi, 'Line 1', 1, 100, 0, 100),
    (v_inv_multi, 'Line 2', 1, 100, 0, 100);

  INSERT INTO public.customers (id, business_id, name, phone, source, is_active)
  VALUES ('20202020-0000-4000-8000-000000000042', v_other_biz, 'Other Biz Cust', '9000000000', 'manual', true);
  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  ) VALUES (
    v_inv_other_biz, v_other_biz, '20202020-0000-4000-8000-000000000042', 'INV-OTHER', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual'
  );

  -- 1. Staging JWT context + disabled entitlement rejection
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_invoice(v_inv_ok);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected disabled entitlement to block enqueue_tally_outbound_invoice';
  END IF;

  -- Allowlist v_biz
  RESET ROLE;
  INSERT INTO private.tally_outbound_staging_allowlist (id, business_id, environment, project_ref, notes)
  VALUES (true, v_biz, 'staging', 'oxmxzisoysquoabnvlwu', 'M020 test')
  ON CONFLICT (id) DO UPDATE SET business_id = EXCLUDED.business_id;

  -- 2. Outsider rejection (enqueue & sales ledger mapping)
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_outsider::text, true);
  SET LOCAL ROLE authenticated;

  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_invoice(v_inv_ok);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected outsider to be blocked from enqueue_tally_outbound_invoice';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.upsert_tally_sales_ledger_mapping(v_biz, v_conn, 'Sales', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected outsider to be blocked from upsert_tally_sales_ledger_mapping';
  END IF;

  -- 3. Owner configures Sales ledger mapping, then tests missing-mapping & ineligible invoice rejections
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);

  -- Missing sales ledger mapping first
  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_invoice(v_inv_ok);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected missing Sales ledger mapping to reject enqueue';
  END IF;

  -- Configure Sales ledger mapping + Cash payment ledger mapping (for later receipt compatibility)
  v_sales_map_id := public.upsert_tally_sales_ledger_mapping(v_biz, v_conn, 'RF Test Sales', 'sales-guid-1');
  IF v_sales_map_id IS NULL THEN
    RAISE EXCEPTION 'Expected valid sales ledger mapping ID';
  END IF;
  PERFORM public.upsert_tally_ledger_mapping(v_biz, v_conn, 'Cash', 'Cash', 'cash-guid-1');

  -- Cross-business connection rejection on sales ledger mapping
  v_blocked := false;
  BEGIN
    PERFORM public.upsert_tally_sales_ledger_mapping(v_biz, v_other_conn, 'Sales', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected cross-business connection to be rejected on sales ledger mapping';
  END IF;

  -- Transition v_inv_cancel to cancelled and v_inv_paid to partially_paid via RPCs
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM public.cancel_invoice(v_inv_cancel);
  PERFORM public.record_invoice_payment(v_inv_paid, 50, '2027-01-01', 'Cash', NULL, 'Partial');
  RESET ROLE;

  -- Reject cancelled, paid, taxed, discounted, unmapped-customer, csv-imported, and multi-line invoices
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;
  FOR v_op_id IN
    SELECT unnest(ARRAY[v_inv_cancel, v_inv_paid, v_inv_tax, v_inv_disc, v_inv_unmapped_c, v_inv_csv, v_inv_multi])
  LOOP
    v_blocked := false;
    BEGIN
      PERFORM public.enqueue_tally_outbound_invoice(v_op_id);
    EXCEPTION WHEN OTHERS THEN
      v_blocked := true;
    END;
    IF NOT v_blocked THEN
      RAISE EXCEPTION 'Expected ineligible invoice % to be rejected', v_op_id;
    END IF;
  END LOOP;

  -- 4. Valid invoice enqueue + duplicate idempotency
  v_enq := public.enqueue_tally_outbound_invoice(v_inv_ok);
  IF v_enq->>'status' <> 'pending' OR (v_enq->>'already_enqueued')::boolean THEN
    RAISE EXCEPTION 'Expected fresh pending enqueue, got %', v_enq;
  END IF;
  v_op_id := (v_enq->>'operation_id')::uuid;

  v_dup := public.enqueue_tally_outbound_invoice(v_inv_ok);
  IF NOT (v_dup->>'already_enqueued')::boolean OR (v_dup->>'operation_id')::uuid <> v_op_id THEN
    RAISE EXCEPTION 'Expected idempotent duplicate enqueue, got %', v_dup;
  END IF;

  -- 5. Concurrent edit, cancellation, and payment blocked while export is pending
  v_blocked := false;
  BEGIN
    PERFORM public.update_invoice_details(v_inv_ok, '2027-02-15', 550, 0, 0, 'Edited', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected update_invoice_details to be blocked while export is pending';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.cancel_invoice(v_inv_ok);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected cancel_invoice to be blocked while export is pending';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.record_invoice_payment(v_inv_ok, 100, '2027-01-02', 'Cash', NULL, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected record_invoice_payment to be blocked with 40001 while export is pending, got %', v_err_state;
  END IF;

  -- Direct invoice_items mutation blocked while export is pending (even for service_role)
  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;
  v_blocked := false;
  BEGIN
    UPDATE public.invoice_items SET unit_price = 600, amount = 600 WHERE invoice_id = v_inv_ok;
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected invoice_items update to be blocked with 40001 while export is pending, got %', v_err_state;
  END IF;
  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  -- 6. Invalid operation/target combinations rejected
  RESET ROLE;
  v_blocked := false;
  BEGIN
    INSERT INTO public.tally_outbound_operations (
      business_id, connection_id, external_company_id, invoice_id, customer_id, operation_type, idempotency_key, payload_snapshot
    ) VALUES (
      v_biz, v_conn, v_company, v_inv_ok, v_cust, 'create_sales_voucher', 'bad-combo-1', '{}'::jsonb
    );
  EXCEPTION WHEN check_violation THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected check_violation on invalid operation/target combo';
  END IF;

  -- 7. Service role claim, begin_export, and atomic ack
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  -- Legacy agent (default allowed_outbound_types) and disabled sales_voucher_export_enabled must NOT claim create_sales_voucher
  IF COALESCE((public.get_tally_outbound_entitlement_status(v_biz)->>'sales_voucher_export_enabled')::boolean, true) THEN
    RAISE EXCEPTION 'Expected get_tally_outbound_entitlement_status.sales_voucher_export_enabled=false initially';
  END IF;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 0 THEN
    RAISE EXCEPTION 'Expected 0 claimed ops when sales_voucher_export_enabled=false and legacy agent, got %', v_claim;
  END IF;

  -- Enable allowlist flag only: legacy agent still must NOT claim create_sales_voucher
  RESET ROLE;
  UPDATE private.tally_outbound_staging_allowlist
  SET sales_voucher_export_enabled = true
  WHERE id = true;
  SET LOCAL ROLE service_role;

  IF NOT COALESCE((public.get_tally_outbound_entitlement_status(v_biz)->>'sales_voucher_export_enabled')::boolean, false)
     OR COALESCE((public.get_tally_outbound_entitlement_status(v_biz)->>'has_compatible_sales_agent')::boolean, true) THEN
    RAISE EXCEPTION 'Expected sales_voucher_export_enabled=true and has_compatible_sales_agent=false for legacy agent';
  END IF;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 0 THEN
    RAISE EXCEPTION 'Expected 0 claimed ops for legacy agent without create_sales_voucher capability, got %', v_claim;
  END IF;

  -- Upgrade agent capability to include create_sales_voucher
  RESET ROLE;
  UPDATE public.sync_agents
  SET allowed_outbound_types = ARRAY['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher']
  WHERE id = v_agent;
  SET LOCAL ROLE service_role;

  IF NOT COALESCE((public.get_tally_outbound_entitlement_status(v_biz)->>'has_compatible_sales_agent')::boolean, false) THEN
    RAISE EXCEPTION 'Expected has_compatible_sales_agent=true after agent capability update';
  END IF;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 1 THEN
    RAISE EXCEPTION 'Expected 1 claimed op, got %', v_claim;
  END IF;
  v_claim_token := ((v_claim->'operations'->0)->>'claim_token')::uuid;

  v_gate := public.begin_tally_outbound_export(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 120);
  IF NOT (v_gate->>'allowed')::boolean OR v_gate->>'status' <> 'verifying' THEN
    RAISE EXCEPTION 'Expected allowed verifying gate, got %', v_gate;
  END IF;

  -- Inbound/outbound race protection: unmapped voucher with matching correlation key or bill ref must defer
  v_rt_defer := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    500, 0, 0, 500, 'Race check', false, 'hash-defer-1', 10, NULL,
    'RF-INV-' || v_inv_ok::text,
    ((v_claim->'operations'->0)->>'idempotency_key')
  );
  IF v_rt_defer->>'status' <> 'deferred_outbound_pending' THEN
    RAISE EXCEPTION 'Expected deferred_outbound_pending during active outbound export, got %', v_rt_defer;
  END IF;

  v_ev_valid := jsonb_build_object(
    'voucher_type', 'Sales',
    'date', '20270101',
    'party_ledger_name', 'M020 Mapped Cust',
    'sales_ledger_name', 'RF Test Sales',
    'amount', '500.00',
    'matched_by_correlation_marker', true,
    'bill_allocations', jsonb_build_array(
      jsonb_build_object(
        'tally_bill_ref', 'RF-INV-' || v_inv_ok::text,
        'bill_type', 'New Ref',
        'amount', '500.00'
      )
    )
  );

  -- Ack with missing Tally voucher number must fail (never substitute invoice_number)
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid, '99', NULL, true, true, v_ev_valid
    );
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '22023' THEN
    RAISE EXCEPTION 'Expected ack without tally_voucher_number to fail with 22023, got %', v_err_state;
  END IF;

  -- Ack with missing verification_evidence must fail (22023)
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid, '99', 'TALLY-VCH-99', true, true, NULL
    );
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '22023' THEN
    RAISE EXCEPTION 'Expected ack without verification_evidence to fail with 22023, got %', v_err_state;
  END IF;

  -- Legacy 10-arg ack overload must also fail closed for create_sales_voucher (22023)
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid, '99', 'TALLY-VCH-99', true, true
    );
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '22023' THEN
    RAISE EXCEPTION 'Expected 10-arg legacy ack overload for create_sales_voucher to fail with 22023, got %', v_err_state;
  END IF;

  -- Ack with mismatched verification_evidence amount must fail (22023)
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid, '99', 'TALLY-VCH-99', true, true,
      jsonb_set(v_ev_valid, '{amount}', '"999.00"'::jsonb)
    );
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '22023' THEN
    RAISE EXCEPTION 'Expected ack with mismatched verification_evidence amount to fail with 22023, got %', v_err_state;
  END IF;

  v_ack := public.ack_tally_outbound_operation(
    v_biz, v_conn, v_agent, v_op_id, v_claim_token,
    v_vch_guid, '99', 'TALLY-VCH-99', true, true, v_ev_valid
  );
  IF v_ack->>'status' <> 'succeeded' OR v_ack->>'tally_voucher_guid' <> v_vch_guid OR v_ack->>'tally_voucher_number' <> 'TALLY-VCH-99' THEN
    RAISE EXCEPTION 'Expected succeeded ack with TALLY-VCH-99, got %', v_ack;
  END IF;

  -- Verify source_mappings created atomically with expected bill ref & provenance preserved
  SELECT * INTO v_sm
  FROM public.source_mappings
  WHERE business_id = v_biz AND entity_type = 'invoice' AND internal_record_id = v_inv_ok;
  IF NOT FOUND OR v_sm.external_id <> v_vch_guid OR v_sm.tally_bill_ref <> ('RF-INV-' || v_inv_ok::text) THEN
    RAISE EXCEPTION 'Unexpected invoice source_mappings row: %', to_jsonb(v_sm);
  END IF;

  -- 8. Post-export edit/cancel blocked, while payment + receipt export succeeds
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  v_blocked := false;
  BEGIN
    PERFORM public.update_invoice_details(v_inv_ok, '2027-02-20', 600, 0, 0, 'After export', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected post-export invoice edit to be blocked';
  END IF;

  v_pay_res := public.record_invoice_payment(v_inv_ok, 100, '2027-01-03', 'Cash', NULL, 'Against exported inv');
  v_pay_id := (v_pay_res->>'payment_id')::uuid;
  IF v_pay_id IS NULL THEN
    RAISE EXCEPTION 'Expected payment against exported invoice to succeed';
  END IF;

  v_rcpt_enq := public.enqueue_tally_outbound_payment(v_pay_id);
  IF v_rcpt_enq->>'status' <> 'pending' THEN
    RAISE EXCEPTION 'Expected receipt enqueue against exported invoice to succeed, got %', v_rcpt_enq;
  END IF;

  -- 9. Inbound round-trip reuse, discrepancy conflict, and cancelled conflict
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  v_rt_noop := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    500, 0, 0, 500, 'Synced back', false, 'hash-rt-1', 10, NULL, v_sm.tally_bill_ref
  );
  IF v_rt_noop->>'status' <> 'noop' OR NOT (v_rt_noop->>'outbound_reused')::boolean THEN
    RAISE EXCEPTION 'Expected outbound_reused noop on matching round-trip, got %', v_rt_noop;
  END IF;

  v_rt_diff := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    600, 0, 0, 600, 'Changed in Tally', false, 'hash-rt-2', 11, NULL, 'WRONG-BILL-REF'
  );
  IF v_rt_diff->>'status' <> 'updated' OR NOT (v_rt_diff->>'total_changed')::boolean THEN
    RAISE EXCEPTION 'Expected updated + total_changed conflict on discrepancy, got %', v_rt_diff;
  END IF;

  -- Verify discrepancy did NOT overwrite tally_bill_ref or external_version
  SELECT * INTO v_sm
  FROM public.source_mappings
  WHERE business_id = v_biz AND entity_type = 'invoice' AND internal_record_id = v_inv_ok;
  IF v_sm.tally_bill_ref <> ('RF-INV-' || v_inv_ok::text) OR v_sm.external_version <> 10 THEN
    RAISE EXCEPTION 'Expected verified mapping values preserved on discrepancy, got %', to_jsonb(v_sm);
  END IF;

  -- Stale version and unversioned inbound payloads must be rejected/ignored
  IF (public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    500, 0, 0, 500, 'Stale', false, 'hash-rt-stale', 9, NULL, v_sm.tally_bill_ref
  ))->>'status' <> 'stale_ignored' THEN
    RAISE EXCEPTION 'Expected stale_ignored for older external_version on outbound-exported invoice';
  END IF;

  IF (public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    500, 0, 0, 500, 'Unversioned', false, 'hash-rt-unver', NULL, NULL, v_sm.tally_bill_ref
  ))->>'status' <> 'unversioned_rejected' THEN
    RAISE EXCEPTION 'Expected unversioned_rejected when external_version is missing on outbound-exported invoice';
  END IF;

  v_rt_cancel := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid, 'TALLY-VCH-99', v_cust,
    '2027-01-01', '2027-01-31', 'actual', 'tally_bill', false,
    500, 0, 0, 500, 'Cancelled in Tally', true, 'hash-rt-3', 12, NULL, v_sm.tally_bill_ref
  );
  IF v_rt_cancel->>'status' <> 'edited_conflict' OR v_rt_cancel->>'reason' <> 'outbound_invoice_cancelled_in_tally' THEN
    RAISE EXCEPTION 'Expected edited_conflict on cancelled Tally voucher, got %', v_rt_cancel;
  END IF;

  -- 10. Changed invoice snapshot rejection in begin_tally_outbound_export
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  v_enq := public.enqueue_tally_outbound_invoice(v_inv_snap_chg);
  v_op_id := (v_enq->>'operation_id')::uuid;

  RESET ROLE;
  -- Simulate admin changing Sales ledger mapping after enqueue
  UPDATE public.tally_sales_ledger_mappings
  SET tally_ledger_name = 'Different Sales Ledger'
  WHERE id = v_sales_map_id;

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  SELECT (elem->>'claim_token')::uuid
  INTO v_claim_token
  FROM jsonb_array_elements(v_claim->'operations') AS elem
  WHERE (elem->>'operation_id')::uuid = v_op_id;
  v_gate := public.begin_tally_outbound_export(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 120);
  IF (v_gate->>'allowed')::boolean OR v_gate->>'status' <> 'dead_letter' OR v_gate->>'error_code' <> 'stale_invoice_snapshot' THEN
    RAISE EXCEPTION 'Expected stale_invoice_snapshot dead_letter, got %', v_gate;
  END IF;

  RAISE NOTICE 'Migration 020 regression test PASSED';
END $$;

ROLLBACK;
