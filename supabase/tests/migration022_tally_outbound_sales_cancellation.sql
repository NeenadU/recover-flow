-- ============================================================================
-- Migration 022 Regression Test: Phase 3A Outbound Sales Voucher Cancellation
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner UUID := '22222222-0000-4000-8000-000000000001';
  v_outsider UUID := '22222222-0000-4000-8000-000000000002';
  v_viewer UUID := '22222222-0000-4000-8000-000000000003';
  v_biz UUID := '22222222-0000-4000-8000-000000000011';
  v_other_biz UUID := '22222222-0000-4000-8000-000000000012';
  v_conn UUID := '22222222-0000-4000-8000-000000000021';
  v_agent UUID := '22222222-0000-4000-8000-000000000031';
  v_cust UUID := '22222222-0000-4000-8000-000000000041';
  v_inv_ok UUID := '22222222-0000-4000-8000-000000000051';
  v_inv_paid UUID := '22222222-0000-4000-8000-000000000052';
  v_inv_partial UUID := '22222222-0000-4000-8000-000000000053';
  v_inv_csv UUID := '22222222-0000-4000-8000-000000000054';
  v_inv_unmapped UUID := '22222222-0000-4000-8000-000000000055';
  v_inv_conflict UUID := '22222222-0000-4000-8000-000000000056';
  v_inv_dl UUID := '22222222-0000-4000-8000-000000000057';
  v_company TEXT := 'CO-M022-CANCEL';
  v_cust_guid TEXT := 'CO-M022-CANCEL-CUST-1';
  v_vch_guid_ok TEXT := 'CO-M022-CANCEL-VCH-1';
  v_vch_guid_paid TEXT := 'CO-M022-CANCEL-VCH-2';
  v_vch_guid_part TEXT := 'CO-M022-CANCEL-VCH-3';
  v_vch_guid_conf TEXT := 'CO-M022-CANCEL-VCH-4';
  v_vch_guid_dl TEXT := 'CO-M022-CANCEL-VCH-5';
  v_enq JSONB;
  v_dup JSONB;
  v_op_id UUID;
  v_op_dl_id UUID;
  v_claim JSONB;
  v_claim_token UUID;
  v_gate JSONB;
  v_ack JSONB;
  v_sync JSONB;
  v_ev_valid JSONB;
  v_inv_row public.invoices%ROWTYPE;
  v_sm_row public.source_mappings%ROWTYPE;
  v_blocked BOOLEAN;
  v_err_state TEXT;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES
    (v_owner, 'm022-owner@example.com'),
    (v_outsider, 'm022-outsider@example.com'),
    (v_viewer, 'm022-viewer@example.com')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz, 'M022 Biz', v_owner), (v_other_biz, 'M022 Other', v_outsider);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz, v_owner, 'owner'), (v_biz, v_viewer, 'viewer'), (v_other_biz, v_outsider, 'owner');

  INSERT INTO public.integration_connections (
    id, business_id, provider, connection_name, status, external_company_id, external_company_name
  ) VALUES (
    v_conn, v_biz, 'tallyprime', 'M022 Conn', 'connected', v_company, 'M022 Tally Co'
  );

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, token_hash, token_prefix, status, allowed_outbound_types
  ) VALUES (
    v_agent, v_biz, v_conn, 'M022 Agent', encode(digest('tok-m022', 'sha256'), 'hex'), 'rfa_m022', 'active',
    ARRAY['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher']
  );

  -- Allowlist with Sales export enabled, but cancellation DISABLED
  INSERT INTO private.tally_outbound_staging_allowlist (
    id, business_id, environment, project_ref, sales_voucher_export_enabled, sales_voucher_cancel_enabled, notes
  ) VALUES (
    true, v_biz, 'staging', 'oxmxzisoysquoabnvlwu', true, false, 'M022 test'
  )
  ON CONFLICT (id) DO UPDATE SET
    business_id = EXCLUDED.business_id,
    sales_voucher_export_enabled = true,
    sales_voucher_cancel_enabled = false;

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  INSERT INTO public.customers (id, business_id, name, phone, source, is_active)
  VALUES (v_cust, v_biz, 'M022 Cust', '9876543210', 'tally', true);

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, internal_record_id
  ) VALUES (
    v_biz, v_conn, 'customer', v_company, v_cust_guid, 'M022 Cust', v_cust
  );
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status, source, manually_edited_after_sync
  ) VALUES
    (v_inv_ok, v_biz, v_cust, 'INV-M022-OK', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual', false),
    (v_inv_paid, v_biz, v_cust, 'INV-M022-PAID', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual', false),
    (v_inv_partial, v_biz, v_cust, 'INV-M022-PART', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual', false),
    (v_inv_csv, v_biz, v_cust, 'INV-M022-CSV', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'csv', false),
    (v_inv_unmapped, v_biz, v_cust, 'INV-M022-UNMAP', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual', false),
    (v_inv_conflict, v_biz, v_cust, 'INV-M022-CONF', '2027-01-01', '2027-01-31', 100, 0, 0, 100, 0, 'unpaid', 'manual', true);

  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM public.record_invoice_payment(v_inv_paid, 100, '2027-01-02', 'Cash', NULL, 'Full payment');
  PERFORM public.record_invoice_payment(v_inv_partial, 25, '2027-01-02', 'Cash', NULL, 'Partial payment');
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', '', true);

  INSERT INTO public.tally_outbound_operations (
    business_id, connection_id, external_company_id, invoice_id, operation_type, status,
    idempotency_key, payload_snapshot, tally_voucher_guid, tally_voucher_master_id, tally_voucher_number
  ) VALUES
    (v_biz, v_conn, v_company, v_inv_ok, 'create_sales_voucher', 'succeeded', 'm022-exp-ok', '{}'::jsonb, v_vch_guid_ok, '9', '5'),
    (v_biz, v_conn, v_company, v_inv_paid, 'create_sales_voucher', 'succeeded', 'm022-exp-paid', '{}'::jsonb, v_vch_guid_paid, '10', '6'),
    (v_biz, v_conn, v_company, v_inv_partial, 'create_sales_voucher', 'succeeded', 'm022-exp-part', '{}'::jsonb, v_vch_guid_part, '11', '7'),
    (v_biz, v_conn, v_company, v_inv_conflict, 'create_sales_voucher', 'succeeded', 'm022-exp-conf', '{}'::jsonb, v_vch_guid_conf, '12', '8');

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  ) VALUES
    (v_biz, v_conn, 'invoice', v_company, v_vch_guid_ok, '5', 'RF-INV-' || v_inv_ok::text, v_inv_ok),
    (v_biz, v_conn, 'invoice', v_company, v_vch_guid_paid, '6', 'RF-INV-' || v_inv_paid::text, v_inv_paid),
    (v_biz, v_conn, 'invoice', v_company, v_vch_guid_part, '7', 'RF-INV-' || v_inv_partial::text, v_inv_partial),
    (v_biz, v_conn, 'invoice', v_company, v_vch_guid_conf, '8', 'RF-INV-' || v_inv_conflict::text, v_inv_conflict);

  -- 1. Sales export enablement alone must NOT enable cancellation
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  IF COALESCE((public.get_tally_outbound_entitlement_status(v_biz)->>'sales_voucher_cancel_enabled')::boolean, true) THEN
    RAISE EXCEPTION 'Expected sales_voucher_cancel_enabled=false when only export is enabled';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_sales_cancellation(v_inv_ok, 'Duplicate entry');
  EXCEPTION WHEN SQLSTATE '42501' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected disabled cancellation gate to block enqueue';
  END IF;

  -- Enable cancellation allowlist gate
  RESET ROLE;
  UPDATE private.tally_outbound_staging_allowlist SET sales_voucher_cancel_enabled = true WHERE id = true;

  -- 2. Outsider and viewer cannot enqueue
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_outsider::text, true);
  SET LOCAL ROLE authenticated;
  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_sales_cancellation(v_inv_ok, 'Outsider attempt');
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected outsider enqueue to fail';
  END IF;

  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_viewer::text, true);
  SET LOCAL ROLE authenticated;
  v_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_sales_cancellation(v_inv_ok, 'Viewer attempt');
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected viewer enqueue to fail';
  END IF;

  -- 3. Paid, partially paid, csv, unmapped, and externally modified invoices rejected
  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  FOREACH v_op_id IN ARRAY ARRAY[v_inv_paid, v_inv_partial, v_inv_csv, v_inv_unmapped, v_inv_conflict] LOOP
    v_blocked := false;
    BEGIN
      PERFORM public.enqueue_tally_outbound_sales_cancellation(v_op_id, 'Should fail');
    EXCEPTION WHEN OTHERS THEN
      v_blocked := true;
    END;
    IF NOT v_blocked THEN
      RAISE EXCEPTION 'Expected ineligible invoice % to be rejected for cancellation', v_op_id;
    END IF;
  END LOOP;

  -- 4. Authorized unpaid invoice cancellation enqueue succeeds, keeps invoice unpaid, prevents duplicate
  v_enq := public.enqueue_tally_outbound_sales_cancellation(v_inv_ok, 'Created in error');
  v_op_id := (v_enq->>'operation_id')::uuid;
  IF v_enq->>'status' <> 'pending' OR (v_enq->>'already_enqueued')::boolean THEN
    RAISE EXCEPTION 'Expected fresh pending cancellation op, got %', v_enq;
  END IF;

  SELECT * INTO v_inv_row FROM public.invoices WHERE id = v_inv_ok;
  IF v_inv_row.status <> 'unpaid' OR COALESCE(v_inv_row.tally_cancelled, false) THEN
    RAISE EXCEPTION 'Invoice must NOT be marked cancelled merely on enqueue';
  END IF;

  v_dup := public.enqueue_tally_outbound_sales_cancellation(v_inv_ok, 'Duplicate request');
  IF (v_dup->>'operation_id')::uuid <> v_op_id OR NOT (v_dup->>'already_enqueued')::boolean THEN
    RAISE EXCEPTION 'Expected duplicate cancellation request to return existing op, got %', v_dup;
  END IF;

  -- 5. Concurrency guards block payments and edits while cancellation is pending
  v_blocked := false;
  v_err_state := NULL;
  BEGIN
    PERFORM public.record_invoice_payment(v_inv_ok, 25, '2027-01-02', 'Cash', NULL, 'Race payment');
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected payment during pending cancellation to fail with 40001, got %', v_err_state;
  END IF;

  v_blocked := false;
  v_err_state := NULL;
  BEGIN
    PERFORM public.update_invoice_details(v_inv_ok, '2027-02-15', 100, 0, 0, 'Edit during cancel', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected edit during pending cancellation to fail with 40001, got %', v_err_state;
  END IF;

  -- 6. Incompatible agent (without cancel_sales_voucher capability) cannot claim cancellation
  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"service_role","ref":"oxmxzisoysquoabnvlwu"}', true);
  SET LOCAL ROLE service_role;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 0 THEN
    RAISE EXCEPTION 'Expected incompatible agent to claim 0 cancel_sales_voucher ops, got %', v_claim;
  END IF;

  -- Upgrade agent capability to include cancel_sales_voucher
  RESET ROLE;
  UPDATE public.sync_agents
  SET allowed_outbound_types = ARRAY['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher', 'cancel_sales_voucher']
  WHERE id = v_agent;
  SET LOCAL ROLE service_role;

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 1 THEN
    RAISE EXCEPTION 'Expected 1 claimed cancel_sales_voucher op, got %', v_claim;
  END IF;
  v_claim_token := ((v_claim->'operations'->0)->>'claim_token')::uuid;

  v_gate := public.begin_tally_outbound_export(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 120);
  IF NOT (v_gate->>'allowed')::boolean OR v_gate->>'status' <> 'verifying' THEN
    RAISE EXCEPTION 'Expected allowed verifying gate for cancellation, got %', v_gate;
  END IF;

  -- 6b. Expected inbound cancellation while cancel_sales_voucher is verifying must defer, not conflict
  v_sync := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid_ok, '5', v_cust,
    '2027-01-01'::date, NULL, 'missing', 'missing', false,
    100, 0, 0, 100, 'Outbound cancel in flight', true,
    'hash-m022-inflight', 12, NULL, 'RF-INV-' || v_inv_ok::text, NULL
  );
  IF v_sync->>'status' <> 'deferred_outbound_pending' OR (v_sync->>'outbound_operation_id')::uuid <> v_op_id THEN
    RAISE EXCEPTION 'Expected deferred_outbound_pending during verifying cancellation, got %', v_sync;
  END IF;

  -- 7. Unsafe acknowledgement (10-arg legacy, missing evidence, is_cancelled=false, wrong vch number, stale alter_id) rejected
  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid_ok, '9', '5', false, true
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected 10-arg legacy ack overload to fail for cancel_sales_voucher';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid_ok, '9', '5', false, true,
      jsonb_build_object('voucher_type', 'Sales', 'is_cancelled', false, 'date', '20270101', 'party_ledger_name', 'M022 Cust')
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected is_cancelled=false evidence to fail cancellation ack';
  END IF;

  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid_ok, '9', '999', false, true,
      jsonb_build_object('voucher_type', 'Sales', 'is_cancelled', true, 'date', '20270101', 'party_ledger_name', 'M022 Cust', 'tally_voucher_number', '999')
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected mismatched tally_voucher_number to fail cancellation ack';
  END IF;

  RESET ROLE;
  UPDATE public.source_mappings
  SET external_version = 10
  WHERE business_id = v_biz AND entity_type = 'invoice' AND internal_record_id = v_inv_ok;
  SET LOCAL ROLE service_role;

  v_blocked := false;
  BEGIN
    PERFORM public.ack_tally_outbound_operation(
      v_biz, v_conn, v_agent, v_op_id, v_claim_token,
      v_vch_guid_ok, '9', '5', false, true,
      jsonb_build_object('voucher_type', 'Sales', 'is_cancelled', true, 'date', '20270101', 'party_ledger_name', 'M022 Cust', 'alter_id', '5')
    );
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected stale alter_id evidence to fail cancellation ack';
  END IF;

  -- 8. Verified cancellation ack atomically marks invoice cancelled while preserving invoice & mapping
  v_ev_valid := jsonb_build_object(
    'voucher_type', 'Sales',
    'is_cancelled', true,
    'bill_outstanding_verified_cleared', true,
    'date', '20270101',
    'party_ledger_name', 'M022 Cust',
    'tally_voucher_master_id', '9',
    'tally_voucher_number', '5',
    'alter_id', '15'
  );
  v_ack := public.ack_tally_outbound_operation(
    v_biz, v_conn, v_agent, v_op_id, v_claim_token,
    v_vch_guid_ok, '9', '5', false, true, v_ev_valid
  );
  IF v_ack->>'status' <> 'succeeded' OR v_ack->>'operation_type' <> 'cancel_sales_voucher' THEN
    RAISE EXCEPTION 'Expected succeeded cancel_sales_voucher ack, got %', v_ack;
  END IF;

  SELECT * INTO v_inv_row FROM public.invoices WHERE id = v_inv_ok;
  IF v_inv_row.status <> 'cancelled' OR v_inv_row.source <> 'manual' OR v_inv_row.invoice_number <> 'INV-M022-OK' OR v_inv_row.total_amount <> 100 THEN
    RAISE EXCEPTION 'Unexpected invoice state after cancellation ack: %', to_jsonb(v_inv_row);
  END IF;

  SELECT * INTO v_sm_row FROM public.source_mappings WHERE business_id = v_biz AND entity_type = 'invoice' AND internal_record_id = v_inv_ok;
  IF NOT FOUND OR v_sm_row.external_id <> v_vch_guid_ok OR v_sm_row.tally_bill_ref <> ('RF-INV-' || v_inv_ok::text) OR v_sm_row.external_version <> 15 THEN
    RAISE EXCEPTION 'Expected source_mappings preserved with updated external_version=15 after cancellation ack';
  END IF;

  -- 9. Post-cancellation inbound sync: cancelled confirms noop, non-cancelled cannot resurrect
  v_sync := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid_ok, '5', v_cust,
    '2027-01-01'::date, NULL, 'missing', 'missing', false,
    100, 0, 0, 100, 'Post-cancel noop', true,
    'hash-m022-postcancel', 16, NULL, 'RF-INV-' || v_inv_ok::text, NULL
  );
  IF v_sync->>'status' <> 'noop' OR NOT (v_sync->>'outbound_cancelled_reused')::boolean THEN
    RAISE EXCEPTION 'Expected post-cancellation inbound sync to return noop with outbound_cancelled_reused, got %', v_sync;
  END IF;

  v_sync := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid_ok, '5', v_cust,
    '2027-01-01'::date, NULL, 'missing', 'missing', false,
    100, 0, 0, 100, 'Attempt reopen', false,
    'hash-m022-reopen', 17, NULL, 'RF-INV-' || v_inv_ok::text, NULL
  );
  IF v_sync->>'status' <> 'edited_conflict' OR v_sync->>'reason' <> 'outbound_cancelled_invoice_cannot_be_reopened' THEN
    RAISE EXCEPTION 'Expected non-cancelled inbound sync on outbound-cancelled invoice to return edited_conflict, got %', v_sync;
  END IF;
  SELECT * INTO v_inv_row FROM public.invoices WHERE id = v_inv_ok;
  IF v_inv_row.status <> 'cancelled' THEN
    RAISE EXCEPTION 'Expected cancelled invoice not to be resurrected, got status %', v_inv_row.status;
  END IF;

  -- 10. Dead-letter cancellation (even requires_tally_lookup=false) still blocks payments, and unexpected external cancellation still conflicts
  RESET ROLE;
  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  ) VALUES (
    v_inv_dl, v_biz, v_cust, 'INV-M022-DL', '2027-01-02', 100, 0, 0, 100, 0, 'unpaid', 'manual'
  );
  INSERT INTO public.tally_outbound_operations (
    business_id, connection_id, external_company_id, operation_type, invoice_id, idempotency_key,
    status, tally_voucher_guid, tally_voucher_number, verified_at, completed_at, payload_snapshot
  ) VALUES (
    v_biz, v_conn, v_company, 'create_sales_voucher', v_inv_dl, 'create-dl-' || v_inv_dl::text,
    'succeeded', v_vch_guid_dl, '6', pg_catalog.now(), pg_catalog.now(), jsonb_build_object('invoice_id', v_inv_dl)
  );
  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  ) VALUES (
    v_biz, v_conn, 'invoice', v_company, v_vch_guid_dl, '6', 'RF-INV-' || v_inv_dl::text, v_inv_dl
  );

  -- Unexpected external cancellation (no cancel_sales_voucher op) must still conflict
  SET LOCAL ROLE service_role;
  v_sync := public.sync_upsert_tally_invoice(
    v_biz, v_conn, v_company, v_vch_guid_dl, '6', v_cust,
    '2027-01-02'::date, NULL, 'missing', 'missing', false,
    100, 0, 0, 100, 'Unexpected cancel', true,
    'hash-m022-unexpected', 20, NULL, 'RF-INV-' || v_inv_dl::text, NULL
  );
  IF v_sync->>'status' <> 'edited_conflict' OR v_sync->>'reason' <> 'outbound_invoice_cancelled_in_tally' THEN
    RAISE EXCEPTION 'Expected unexpected external cancellation to return edited_conflict, got %', v_sync;
  END IF;

  -- Dead-letter cancel_sales_voucher with requires_tally_lookup = false must still block payments
  RESET ROLE;
  INSERT INTO public.tally_outbound_operations (
    business_id, connection_id, external_company_id, operation_type, invoice_id, idempotency_key,
    status, requires_tally_lookup, payload_snapshot
  ) VALUES (
    v_biz, v_conn, v_company, 'cancel_sales_voucher', v_inv_dl, 'cancel-dl-' || v_inv_dl::text,
    'dead_letter', false, jsonb_build_object('invoice_id', v_inv_dl, 'tally_voucher_guid', v_vch_guid_dl)
  ) RETURNING id INTO v_op_dl_id;

  PERFORM pg_catalog.set_config('request.jwt.claims', jsonb_build_object('role','authenticated','sub',v_owner)::text, true);
  SET LOCAL ROLE authenticated;

  v_blocked := false;
  v_err_state := NULL;
  BEGIN
    PERFORM public.record_invoice_payment(v_inv_dl, 10, '2027-01-03', 'Cash', NULL, 'Pay during dead_letter cancel');
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected payment during dead_letter cancellation to fail with 40001, got %', v_err_state;
  END IF;

  RAISE NOTICE 'Migration 022 regression test PASSED';
END $$;

ROLLBACK;
