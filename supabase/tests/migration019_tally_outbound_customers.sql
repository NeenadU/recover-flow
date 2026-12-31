-- Regression test for Migration 019: Outbound Customer Ledger Synchronization
BEGIN;

DO $$
DECLARE
  v_owner UUID := '19191919-0000-4000-8000-000000000001';
  v_outsider UUID := '19191919-0000-4000-8000-000000000002';
  v_biz UUID := '19191919-0000-4000-8000-000000000010';
  v_conn UUID := '19191919-0000-4000-8000-000000000020';
  v_agent UUID := '19191919-0000-4000-8000-000000000030';
  v_cust UUID := '19191919-0000-4000-8000-000000000040';
  v_company TEXT := '35ca8353-db28-48f6-9e3e-eba6315b5bfe';
  v_enq JSONB;
  v_dup JSONB;
  v_op_id UUID;
  v_claim JSONB;
  v_claim_token UUID;
  v_gate JSONB;
  v_fail JSONB;
  v_ack JSONB;
  v_sm_ext TEXT;
  v_outsider_blocked BOOLEAN := false;
  v_both_null_rejected BOOLEAN := false;
  v_both_set_rejected BOOLEAN := false;
  v_pay_id UUID := '19191919-0000-4000-8000-000000000050';
  v_inv_id UUID := '19191919-0000-4000-8000-000000000060';
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES (v_owner, 'm019-owner@example.com'), (v_outsider, 'm019-outsider@example.com')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz, 'M019 Customer Outbound Biz', v_owner);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz, v_owner, 'owner');

  INSERT INTO public.integration_connections (
    id, business_id, provider, connection_name, status, external_company_id, external_company_name
  )
  VALUES (
    v_conn, v_biz, 'tallyprime', 'TallyPrime', 'connected', v_company, 'M019 Company'
  );

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, agent_version, token_hash, token_prefix, status
  )
  VALUES (
    v_agent, v_biz, v_conn, 'M019 Agent', '1.0.0', 'hash-m019', 'rf_m019', 'active'
  );

  INSERT INTO public.customers (
    id, business_id, name, phone, email, source, is_active
  )
  VALUES (
    v_cust, v_biz, 'M019 Outbound Customer', '9876543210', 'm019@example.com', 'manual', true
  );

  -- Allowlist business in Staging context
  INSERT INTO private.tally_outbound_staging_allowlist (id, business_id, environment, project_ref, notes)
  VALUES (true, v_biz, 'staging', 'oxmxzisoysquoabnvlwu', 'M019 test')
  ON CONFLICT (id) DO UPDATE
  SET business_id = EXCLUDED.business_id,
      environment = EXCLUDED.environment,
      project_ref = EXCLUDED.project_ref;

  -- Outsider cannot enqueue (avoid swallowing our own assertion)
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_outsider, 'ref', 'oxmxzisoysquoabnvlwu')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_outsider::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_outsider_blocked := false;
  BEGIN
    PERFORM public.enqueue_tally_outbound_customer(v_cust);
  EXCEPTION WHEN raise_exception OR insufficient_privilege THEN
    v_outsider_blocked := true;
  END;
  ASSERT v_outsider_blocked, 'Expected outsider enqueue to be rejected by authorization check';

  -- Owner enqueues customer
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_owner, 'ref', 'oxmxzisoysquoabnvlwu')::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_enq := public.enqueue_tally_outbound_customer(v_cust);
  ASSERT (v_enq->>'status') = 'pending', 'Expected pending status on enqueue';
  ASSERT (v_enq->>'already_enqueued')::boolean = false, 'Expected already_enqueued = false';
  v_op_id := (v_enq->>'operation_id')::uuid;

  -- Duplicate enqueue is idempotent
  v_dup := public.enqueue_tally_outbound_customer(v_cust);
  ASSERT (v_dup->>'operation_id')::uuid = v_op_id, 'Expected same operation_id on duplicate enqueue';
  ASSERT (v_dup->>'already_enqueued')::boolean = true, 'Expected already_enqueued = true';

  -- Service-role claim -> begin_export -> retryable fail -> reclaim -> begin_export -> ack
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text, true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  ASSERT (v_claim->>'claimed_count')::int = 1, 'Expected 1 claimed customer op';
  ASSERT (v_claim->'operations'->0->>'operation_type') = 'create_customer_ledger', 'Expected create_customer_ledger';
  v_claim_token := (v_claim->'operations'->0->>'claim_token')::uuid;

  v_gate := public.begin_tally_outbound_export(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 120);
  ASSERT (v_gate->>'allowed')::boolean = true, 'Expected begin_export allowed = true';
  ASSERT (v_gate->>'operation_type') = 'create_customer_ledger', 'Expected operation_type in gate';

  -- Ambiguous timeout keeps requires_tally_lookup = true
  v_fail := public.fail_tally_outbound_operation(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 'ambiguous_timeout', 'timeout', false, 30);
  ASSERT (v_fail->>'status') = 'retryable_failed', 'Expected retryable_failed';
  ASSERT (v_fail->>'requires_tally_lookup')::boolean = true, 'Expected requires_tally_lookup = true';

  -- Rewind next_attempt_at and reclaim
  UPDATE public.tally_outbound_operations SET next_attempt_at = pg_catalog.now() - interval '1 second' WHERE id = v_op_id;
  v_claim := public.claim_tally_outbound_operations(v_biz, v_conn, v_agent, 5, 120);
  ASSERT (v_claim->'operations'->0->>'requires_tally_lookup')::boolean = true, 'Expected requires_tally_lookup preserved on reclaim';
  v_claim_token := (v_claim->'operations'->0->>'claim_token')::uuid;

  v_gate := public.begin_tally_outbound_export(v_biz, v_conn, v_agent, v_op_id, v_claim_token, 120);
  ASSERT (v_gate->>'allowed')::boolean = true, 'Expected second begin_export allowed = true';

  v_ack := public.ack_tally_outbound_operation(
    v_biz, v_conn, v_agent, v_op_id, v_claim_token,
    v_company || '-000000d1', NULL, 'M019 Outbound Customer', true, true
  );
  ASSERT (v_ack->>'status') = 'succeeded', 'Expected succeeded ack';
  ASSERT (v_ack->>'tally_ledger_guid') = v_company || '-000000d1', 'Expected tally_ledger_guid';

  SELECT external_id INTO v_sm_ext
  FROM public.source_mappings
  WHERE business_id = v_biz
    AND connection_id = v_conn
    AND entity_type = 'customer'
    AND internal_record_id = v_cust;
  ASSERT v_sm_ext = v_company || '-000000d1', 'Expected customer source_mappings row';

  -- Attempts-table target constraint:
  -- 1) Customer-only already succeeded above; 2) Receipt-only allowed; 3) Both NULL rejected; 4) Both populated rejected.
  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  )
  VALUES (
    v_inv_id, v_biz, v_cust, 'INV-M019-1', '2026-12-31', 100.00, 0.00, 0.00, 100.00, 0.00, 'unpaid', 'manual'
  );
  INSERT INTO public.payments (
    id, business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, source
  )
  VALUES (
    v_pay_id, v_biz, v_cust, v_inv_id, 100.00, 0.00, '2026-12-31', 'Cash', 'manual'
  );

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
    attempt_number, event_type
  )
  VALUES (
    v_op_id, v_biz, v_conn, v_pay_id, NULL, v_company, 1, 'enqueued'
  );

  BEGIN
    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type
    )
    VALUES (
      v_op_id, v_biz, v_conn, NULL, NULL, v_company, 1, 'enqueued'
    );
  EXCEPTION WHEN check_violation THEN
    v_both_null_rejected := true;
  END;
  ASSERT v_both_null_rejected, 'Expected attempts row with both payment_id and customer_id NULL to be rejected';

  BEGIN
    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type
    )
    VALUES (
      v_op_id, v_biz, v_conn, v_pay_id, v_cust, v_company, 1, 'enqueued'
    );
  EXCEPTION WHEN check_violation THEN
    v_both_set_rejected := true;
  END;
  ASSERT v_both_set_rejected, 'Expected attempts row with both payment_id and customer_id populated to be rejected';
END;
$$;

ROLLBACK;
