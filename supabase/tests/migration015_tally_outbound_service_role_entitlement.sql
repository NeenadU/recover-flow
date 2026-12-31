-- Regression tests for Migration 015: Strict Staging project-claim enforcement
-- Executed against a disposable local PostgreSQL 17 instance after replaying 000-015.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := '11111111-1111-4111-8111-111111111115';
  v_other_user_id UUID := '22222222-2222-4222-8222-222222222215';
  v_biz_allowed UUID := '33333333-3333-4333-8333-333333333315';
  v_biz_other UUID := '44444444-4444-4444-8444-444444444415';
  v_conn_allowed UUID := '55555555-5555-4555-8555-555555555515';
  v_conn_other UUID := '66666666-6666-4666-8666-666666666615';
  v_agent_allowed UUID := '77777777-7777-4777-8777-777777777715';
  v_agent_other UUID := '88888888-8888-4888-8888-888888888815';
  v_cust_allowed UUID := '99999999-9999-4999-8999-999999999915';
  v_cust_other UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa15';
  v_inv_allowed UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb15';
  v_inv_other UUID := 'cccccccc-cccc-4ccc-8ccc-cccccccccc15';
  v_pay_allowed UUID;
  v_pay_other UUID;
  v_allow_count INTEGER;
  v_status JSONB;
  v_enq JSONB;
  v_claim JSONB;
  v_gate JSONB;
  v_op_id UUID;
  v_claim_tok UUID;
BEGIN
  -- 1. Allowlist MUST remain empty by default after Migration 015
  SELECT COUNT(*) INTO v_allow_count FROM private.tally_outbound_staging_allowlist;
  IF v_allow_count <> 0 THEN
    RAISE EXCEPTION 'Expected empty allowlist by default, found % rows', v_allow_count;
  END IF;

  -- Seed two businesses, connections, agents, customers, invoices, payments
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  INSERT INTO auth.users (id, email, created_at, updated_at)
  VALUES
    (v_owner_id, 'm015_owner@example.test', now(), now()),
    (v_other_user_id, 'm015_other@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES
    (v_biz_allowed, 'M015 Allowed Staging Biz', v_owner_id),
    (v_biz_other, 'M015 Other Biz', v_other_user_id);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES
    (v_biz_allowed, v_owner_id, 'owner'),
    (v_biz_other, v_other_user_id, 'owner')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.integration_connections (
    id, business_id, provider, status, external_company_id, external_company_name
  )
  VALUES
    (v_conn_allowed, v_biz_allowed, 'tally', 'connected', 'CO-ALLOWED-15', 'Allowed Co 15'),
    (v_conn_other, v_biz_other, 'tally', 'connected', 'CO-OTHER-15', 'Other Co 15');

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, token_hash, token_prefix, status
  )
  VALUES
    (v_agent_allowed, v_biz_allowed, v_conn_allowed, 'Agent Allowed 15', 'hash-a-015', 'rfa_a015', 'active'),
    (v_agent_other, v_biz_other, v_conn_other, 'Agent Other 15', 'hash-b-015', 'rfa_b015', 'active');

  INSERT INTO public.customers (id, business_id, name, phone, source, external_id)
  VALUES
    (v_cust_allowed, v_biz_allowed, 'Cust Allowed 15', '+919999990115', 'tally', 'LED-A-15'),
    (v_cust_other, v_biz_other, 'Cust Other 15', '+919999990215', 'tally', 'LED-B-15');

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status,
    source, external_id
  )
  VALUES
    (v_inv_allowed, v_biz_allowed, v_cust_allowed, 'INV-A-15', CURRENT_DATE, CURRENT_DATE + 30,
     100, 0, 0, 100, 0, 'unpaid', 'tally', 'EXT-INV-A-15'),
    (v_inv_other, v_biz_other, v_cust_other, 'INV-B-15', CURRENT_DATE, CURRENT_DATE + 30,
     100, 0, 0, 100, 0, 'unpaid', 'tally', 'EXT-INV-B-15');

  v_pay_allowed := public.record_payment_with_allocations(
    p_business_id => v_biz_allowed, p_customer_id => v_cust_allowed, p_amount => 100,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_allowed, 'amount', 100))
  );
  v_pay_other := public.record_payment_with_allocations(
    p_business_id => v_biz_other, p_customer_id => v_cust_other, p_amount => 100,
    p_payment_date => CURRENT_DATE, p_payment_method => 'Bank Transfer', p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv_other, 'amount', 100))
  );

  INSERT INTO public.tally_ledger_mappings (
    business_id, connection_id, external_company_id, payment_method, tally_ledger_name
  )
  VALUES
    (v_biz_allowed, v_conn_allowed, 'CO-ALLOWED-15', 'Bank Transfer', 'Bank A 15'),
    (v_biz_other, v_conn_other, 'CO-OTHER-15', 'Bank Transfer', 'Bank B 15');

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  )
  VALUES
    (v_biz_allowed, v_conn_allowed, 'customer', 'CO-ALLOWED-15', 'LED-A-15', 'Cust Allowed 15', NULL, v_cust_allowed),
    (v_biz_allowed, v_conn_allowed, 'invoice', 'CO-ALLOWED-15', 'EXT-INV-A-15', 'INV-A-15', 'INV-A-15', v_inv_allowed),
    (v_biz_other, v_conn_other, 'customer', 'CO-OTHER-15', 'LED-B-15', 'Cust Other 15', NULL, v_cust_other),
    (v_biz_other, v_conn_other, 'invoice', 'CO-OTHER-15', 'EXT-INV-B-15', 'INV-B-15', 'INV-B-15', v_inv_other);

  -- 2. Missing allowlist MUST fail closed for both Staging service_role and authenticated
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );
  SET LOCAL ROLE service_role;
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'claim must fail closed when allowlist is empty';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object(
      'role', 'authenticated',
      'sub', v_owner_id,
      'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1'
    )::text,
    true
  );
  SET LOCAL ROLE authenticated;
  v_status := public.get_tally_outbound_entitlement_status(v_biz_allowed);
  IF (v_status->>'enabled')::boolean IS NOT false THEN
    RAISE EXCEPTION 'Expected disabled status when allowlist is empty, got %', v_status;
  END IF;
  RESET ROLE;

  -- 3. Designate single business in allowlist (simulating an accidental Production allowlist row too)
  INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment, notes)
  VALUES (v_biz_allowed, 'staging', 'M015 regression test');

  -- 4. CRITICAL: Production-like service_role caller with NO ref/iss (e.g. sb_secret_...
  --    or role-only claims) MUST BE DENIED even when a matching allowlist row exists
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  SET LOCAL ROLE service_role;
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'service_role without ref/iss MUST be denied even with matching allowlist row';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '', true);
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'service_role with empty request.jwt.claims MUST be denied';
  END IF;

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'iss', 'supabase')::text,
    true
  );
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'service_role with iss=supabase and no ref MUST be denied';
  END IF;

  -- 5. Production project claims & malformed/non-object JSON MUST fail closed
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'xboxpmihpscndexsxytq')::text,
    true
  );
  SET LOCAL ROLE service_role;
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'Production service_role ref MUST fail closed';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;
  RESET ROLE;

  PERFORM set_config(
    'request.jwt.claims',
    json_build_object(
      'role', 'authenticated',
      'sub', v_owner_id,
      'iss', 'https://xboxpmihpscndexsxytq.supabase.co/auth/v1'
    )::text,
    true
  );
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Production authenticated JWT MUST fail closed';
  END IF;

  PERFORM set_config('request.jwt.claims', '{malformed-json', true);
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Malformed request.jwt.claims MUST fail closed';
  END IF;

  PERFORM set_config('request.jwt.claims', '["array-not-object"]', true);
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Non-object JSON request.jwt.claims MUST fail closed';
  END IF;

  -- 6. Authenticated Staging user succeeds for allowlisted business; fails for mismatched business
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object(
      'role', 'authenticated',
      'sub', v_owner_id,
      'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1'
    )::text,
    true
  );
  SET LOCAL ROLE authenticated;

  v_status := public.get_tally_outbound_entitlement_status(v_biz_allowed);
  IF (v_status->>'enabled')::boolean IS NOT true OR v_status->>'reason' <> 'staging_allowlist_enabled' THEN
    RAISE EXCEPTION 'Authenticated Staging user expected enabled=true, got %', v_status;
  END IF;

  v_enq := public.enqueue_tally_outbound_payment(v_pay_allowed);
  v_op_id := (v_enq->>'operation_id')::uuid;
  IF v_op_id IS NULL THEN
    RAISE EXCEPTION 'Expected operation_id from authenticated enqueue';
  END IF;

  BEGIN
    PERFORM public.get_tally_outbound_entitlement_status(v_biz_other);
    RAISE EXCEPTION 'Non-member must not inspect another business entitlement status';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Permission denied%' THEN
      RAISE;
    END IF;
  END;

  BEGIN
    PERFORM private.is_tally_outbound_entitled(v_biz_allowed);
    RAISE EXCEPTION 'authenticated must not execute private.is_tally_outbound_entitled directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;

  -- 7. Staging service_role JWT (with ref='oxmxzisoysquoabnvlwu') succeeds for allowlisted business
  --    and fails closed for mismatched business
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'iss', 'supabase', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );
  SET LOCAL ROLE service_role;

  v_claim := public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 1 THEN
    RAISE EXCEPTION 'Expected Staging service_role JWT claim to succeed, got %', v_claim;
  END IF;
  v_claim_tok := (v_claim->'operations'->0->>'claim_token')::uuid;

  v_gate := public.begin_tally_outbound_export(v_biz_allowed, v_conn_allowed, v_agent_allowed, v_op_id, v_claim_tok, 120);
  IF (v_gate->>'allowed')::boolean IS NOT true OR (v_gate->>'status') <> 'verifying' THEN
    RAISE EXCEPTION 'Expected Staging service_role begin_tally_outbound_export to succeed, got %', v_gate;
  END IF;

  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_other, v_conn_other, v_agent_other, 5, 120);
    RAISE EXCEPTION 'Staging service_role claim must fail closed for mismatched business';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;
  RESET ROLE;

  -- 8. Unauthorized anon caller fails closed
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  SET LOCAL ROLE anon;
  BEGIN
    PERFORM public.get_tally_outbound_entitlement_status(v_biz_allowed);
    RAISE EXCEPTION 'anon must not execute get_tally_outbound_entitlement_status';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  RESET ROLE;
END $$;

ROLLBACK;
