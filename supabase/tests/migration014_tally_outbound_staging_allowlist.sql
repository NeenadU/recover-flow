-- Regression tests for Migration 014: Staging-only outbound allowlist entitlement
-- Executed against a disposable local PostgreSQL 17 instance after replaying 000-014.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := '11111111-1111-4111-8111-111111111114';
  v_other_user_id UUID := '22222222-2222-4222-8222-222222222214';
  v_biz_allowed UUID := '33333333-3333-4333-8333-333333333314';
  v_biz_other UUID := '44444444-4444-4444-8444-444444444414';
  v_conn_allowed UUID := '55555555-5555-4555-8555-555555555514';
  v_conn_other UUID := '66666666-6666-4666-8666-666666666614';
  v_agent_allowed UUID := '77777777-7777-4777-8777-777777777714';
  v_agent_other UUID := '88888888-8888-4888-8888-888888888814';
  v_cust_allowed UUID := '99999999-9999-4999-8999-999999999914';
  v_cust_other UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa14';
  v_inv_allowed UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb14';
  v_inv_other UUID := 'cccccccc-cccc-4ccc-8ccc-cccccccccc14';
  v_pay_allowed UUID := 'dddddddd-dddd-4ddd-8ddd-dddddddddd14';
  v_pay_other UUID := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee14';
  v_allow_count INTEGER;
  v_status JSONB;
  v_enq JSONB;
  v_claim JSONB;
  v_op_id UUID;
  v_claim_tok UUID;
  v_gate JSONB;
  v_err_state TEXT;
BEGIN
  -- 1. Allowlist MUST start completely empty after Migration 014
  SELECT COUNT(*) INTO v_allow_count FROM private.tally_outbound_staging_allowlist;
  IF v_allow_count <> 0 THEN
    RAISE EXCEPTION 'Expected empty allowlist by default, found % rows', v_allow_count;
  END IF;

  -- Seed auth users, two businesses, connections, agents, customers, invoices, payments
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  INSERT INTO auth.users (id, email, created_at, updated_at)
  VALUES
    (v_owner_id, 'm014_owner@example.test', now(), now()),
    (v_other_user_id, 'm014_other@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES
    (v_biz_allowed, 'M014 Allowed Staging Biz', v_owner_id),
    (v_biz_other, 'M014 Other Biz', v_other_user_id);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES
    (v_biz_allowed, v_owner_id, 'owner'),
    (v_biz_other, v_other_user_id, 'owner')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.integration_connections (
    id, business_id, provider, status, external_company_id, external_company_name
  )
  VALUES
    (v_conn_allowed, v_biz_allowed, 'tally', 'connected', 'CO-ALLOWED', 'Allowed Co'),
    (v_conn_other, v_biz_other, 'tally', 'connected', 'CO-OTHER', 'Other Co');

  INSERT INTO public.sync_agents (
    id, business_id, connection_id, agent_name, token_hash, token_prefix, status
  )
  VALUES
    (v_agent_allowed, v_biz_allowed, v_conn_allowed, 'Agent Allowed', 'hash-a-014', 'rfa_a014', 'active'),
    (v_agent_other, v_biz_other, v_conn_other, 'Agent Other', 'hash-b-014', 'rfa_b014', 'active');

  INSERT INTO public.customers (id, business_id, name, phone, source, external_id)
  VALUES
    (v_cust_allowed, v_biz_allowed, 'Cust Allowed', '+919999990014', 'tally', 'LED-A'),
    (v_cust_other, v_biz_other, 'Cust Other', '+919999990015', 'tally', 'LED-B');

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status,
    source, external_id
  )
  VALUES
    (v_inv_allowed, v_biz_allowed, v_cust_allowed, 'INV-A-1', CURRENT_DATE, CURRENT_DATE + 30,
     100, 0, 0, 100, 0, 'unpaid', 'tally', 'EXT-INV-A'),
    (v_inv_other, v_biz_other, v_cust_other, 'INV-B-1', CURRENT_DATE, CURRENT_DATE + 30,
     100, 0, 0, 100, 0, 'unpaid', 'tally', 'EXT-INV-B');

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
    (v_biz_allowed, v_conn_allowed, 'CO-ALLOWED', 'Bank Transfer', 'Bank A'),
    (v_biz_other, v_conn_other, 'CO-OTHER', 'Bank Transfer', 'Bank B');

  INSERT INTO public.source_mappings (
    business_id, connection_id, entity_type, external_company_id, external_id, external_reference, tally_bill_ref, internal_record_id
  )
  VALUES
    (v_biz_allowed, v_conn_allowed, 'customer', 'CO-ALLOWED', 'LED-A', 'Cust Allowed', NULL, v_cust_allowed),
    (v_biz_allowed, v_conn_allowed, 'invoice', 'CO-ALLOWED', 'EXT-INV-A', 'INV-A-1', 'INV-A-1', v_inv_allowed),
    (v_biz_other, v_conn_other, 'customer', 'CO-OTHER', 'LED-B', 'Cust Other', NULL, v_cust_other),
    (v_biz_other, v_conn_other, 'invoice', 'CO-OTHER', 'EXT-INV-B', 'INV-B-1', 'INV-B-1', v_inv_other);

  PERFORM set_config('request.jwt.claim.role', '', true);

  -- 2. Empty allowlist => both businesses are NOT entitled; enqueue/claim fail closed
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Empty allowlist must return false';
  END IF;
  IF private.is_tally_outbound_entitled(NULL) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'NULL business_id must return false';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_owner_id)::text, true);
  SET LOCAL ROLE authenticated;

  v_status := public.get_tally_outbound_entitlement_status(v_biz_allowed);
  IF (v_status->>'enabled')::boolean IS NOT false THEN
    RAISE EXCEPTION 'Expected disabled status when allowlist is empty, got %', v_status;
  END IF;

  BEGIN
    PERFORM public.enqueue_tally_outbound_payment(v_pay_allowed);
    RAISE EXCEPTION 'enqueue_tally_outbound_payment must fail when allowlist is empty';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  -- 3. Authenticated user cannot inspect or modify private.tally_outbound_staging_allowlist
  BEGIN
    EXECUTE 'SELECT COUNT(*) FROM private.tally_outbound_staging_allowlist';
    RAISE EXCEPTION 'authenticated must not be able to SELECT private.tally_outbound_staging_allowlist';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment)
    VALUES (v_biz_allowed, 'staging');
    RAISE EXCEPTION 'authenticated must not be able to INSERT private.tally_outbound_staging_allowlist';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    PERFORM private.is_tally_outbound_entitled(v_biz_allowed);
    RAISE EXCEPTION 'authenticated must not be able to execute private.is_tally_outbound_entitled directly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  RESET ROLE;

  -- 4. service_role also cannot read/write allowlist or claim when allowlist is empty
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  SET LOCAL ROLE service_role;

  BEGIN
    INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment)
    VALUES (v_biz_allowed, 'staging');
    RAISE EXCEPTION 'service_role must not be able to INSERT private.tally_outbound_staging_allowlist';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'claim must fail closed when allowlist is empty';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  RESET ROLE;

  -- 5. Server-side (postgres) designates the single Staging test business
  INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment, notes)
  VALUES (v_biz_allowed, 'staging', 'Regression test designation');

  -- Single-row constraint prevents adding a second allowlisted business
  BEGIN
    INSERT INTO private.tally_outbound_staging_allowlist (business_id, environment)
    VALUES (v_biz_other, 'staging');
    RAISE EXCEPTION 'Single-row allowlist constraint failed to reject second entry';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Non-staging environment or non-staging project_ref rejected by CHECK constraint
  BEGIN
    UPDATE private.tally_outbound_staging_allowlist SET environment = 'production';
    RAISE EXCEPTION 'CHECK constraint must reject non-staging environment';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE private.tally_outbound_staging_allowlist SET project_ref = 'xboxpmihpscndexsxytq';
    RAISE EXCEPTION 'CHECK constraint must reject Production project_ref';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- 5b. Even with allowlist row present, missing/malformed/Production JWT claims MUST fail closed
  PERFORM set_config('request.jwt.claims', '', true);
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Missing request.jwt.claims must fail closed';
  END IF;

  PERFORM set_config('request.jwt.claims', '{not-json', true);
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Malformed request.jwt.claims must fail closed';
  END IF;

  -- Simulate Production service_role JWT (xboxpmihpscndexsxytq)
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'xboxpmihpscndexsxytq')::text,
    true
  );
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Production service_role JWT must fail closed even with allowlist row';
  END IF;

  -- Simulate Production authenticated JWT (xboxpmihpscndexsxytq)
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
    RAISE EXCEPTION 'Production authenticated JWT must fail closed even with allowlist row';
  END IF;

  -- 6. Designated business is entitled ONLY under Staging JWT identity; other business remains ineligible
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object(
      'role', 'authenticated',
      'sub', v_owner_id,
      'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1'
    )::text,
    true
  );
  IF private.is_tally_outbound_entitled(v_biz_allowed) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Designated business must be entitled under Staging JWT';
  END IF;
  IF private.is_tally_outbound_entitled(v_biz_other) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Non-designated business must remain ineligible';
  END IF;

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
    RAISE EXCEPTION 'Unexpected enabled status for designated business: %', v_status;
  END IF;

  v_enq := public.enqueue_tally_outbound_payment(v_pay_allowed);
  v_op_id := (v_enq->>'operation_id')::uuid;
  IF v_op_id IS NULL THEN
    RAISE EXCEPTION 'Expected operation_id from enqueue for designated business';
  END IF;

  RESET ROLE;

  -- Non-allowlisted business still fails closed on enqueue, claim, and begin_export
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_other_user_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object(
      'role', 'authenticated',
      'sub', v_other_user_id,
      'iss', 'https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1'
    )::text,
    true
  );
  SET LOCAL ROLE authenticated;

  v_status := public.get_tally_outbound_entitlement_status(v_biz_other);
  IF (v_status->>'enabled')::boolean IS NOT false THEN
    RAISE EXCEPTION 'Non-designated business status must remain disabled';
  END IF;

  BEGIN
    PERFORM public.enqueue_tally_outbound_payment(v_pay_other);
    RAISE EXCEPTION 'enqueue must fail closed for non-designated business';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  RESET ROLE;

  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'xboxpmihpscndexsxytq')::text,
    true
  );
  SET LOCAL ROLE service_role;

  -- Even for designated business, Production service_role JWT fails closed on claim
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'claim must fail closed under Production service_role JWT';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  -- 5c. Direct-SQL trust-boundary proof:
  -- request.jwt.claims is a PostgreSQL USERSET GUC. A direct SQL session (bypassing
  -- PostgREST) that manually calls set_config('request.jwt.claims', ...) with a forged
  -- Staging ref CAN satisfy the GUC check if an allowlist row exists in that DB.
  -- Therefore, keeping the allowlist empty in Production (and never deploying M014 to
  -- Production) remains mandatory; the JWT check enforces the PostgREST HTTP boundary.
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('role', 'service_role', 'ref', 'oxmxzisoysquoabnvlwu')::text,
    true
  );

  v_claim := public.claim_tally_outbound_operations(v_biz_allowed, v_conn_allowed, v_agent_allowed, 5, 120);
  IF (v_claim->>'claimed_count')::int <> 1 THEN
    RAISE EXCEPTION 'Expected forged direct-SQL claim to demonstrate USERSET GUC boundary, got %', v_claim;
  END IF;
  -- Release/verify the claimed op in this same test flow via begin_export below
  v_claim_tok := (v_claim->'operations'->0->>'claim_token')::uuid;

  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_other, v_conn_other, v_agent_other, 5, 120);
    RAISE EXCEPTION 'claim must fail closed for non-designated business';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  -- Cross-business / mismatched connection company binding still rejected on claim
  BEGIN
    PERFORM public.claim_tally_outbound_operations(v_biz_allowed, v_conn_other, v_agent_allowed, 5, 120);
    RAISE EXCEPTION 'Cross-business connection must be rejected';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Cross-business or nonexistent connection_id rejected%' THEN
      RAISE;
    END IF;
  END;

  -- Designated business succeeds through begin_export using the claimed token above
  v_gate := public.begin_tally_outbound_export(
    v_biz_allowed, v_conn_allowed, v_agent_allowed, v_op_id, v_claim_tok, 120
  );
  IF (v_gate->>'allowed')::boolean IS NOT true THEN
    RAISE EXCEPTION 'Expected begin_tally_outbound_export allowed=true for designated business, got %', v_gate;
  END IF;

  RESET ROLE;
END;
$$;

ROLLBACK;
