-- Migration 012 SQL regression suite for public.reverse_invoice_payment(uuid)
-- Runs cleanly inside a rollback transaction against any database with migrations 000-012 applied.

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := 'a0120000-0000-4000-8000-000000000001';
  v_viewer_id UUID := 'a0120000-0000-4000-8000-000000000002';
  v_outsider_id UUID := 'a0120000-0000-4000-8000-000000000003';
  v_business_id UUID := 'b0120000-0000-4000-8000-000000000001';
  v_customer_id UUID := 'c0120000-0000-4000-8000-000000000001';
  v_inv1_id UUID := 'd0120000-0000-4000-8000-000000000001';
  v_inv2_id UUID := 'd0120000-0000-4000-8000-000000000002';
  v_pay_single_id UUID;
  v_pay_multi_id UUID;
  v_pay_legacy_id UUID := 'e0120000-0000-4000-8000-000000000099';
  v_res JSONB;
  v_failed BOOLEAN;
  v_err TEXT;
  v_src TEXT;
  v_norm_src TEXT;
  v_auth_pos INTEGER;
  v_l1_pos INTEGER;
  v_l6_pos INTEGER;
  v_l8_pos INTEGER;
  v_delegate_pos INTEGER;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  -- 1. Verify function security attributes and privileges
  IF NOT has_function_privilege('authenticated', 'public.reverse_invoice_payment(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.reverse_invoice_payment(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.reverse_invoice_payment(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'reverse_invoice_payment EXECUTE privileges are misconfigured';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc
    WHERE oid = 'public.reverse_invoice_payment(uuid)'::regprocedure
      AND prosecdef
      AND proconfig @> ARRAY['search_path=pg_catalog, public, private']::text[]
  ) THEN
    RAISE EXCEPTION 'reverse_invoice_payment must remain SECURITY DEFINER with pinned search_path';
  END IF;

  -- 2. Structural check inside prosrc (whitespace/case-normalized):
  --    verify exact lock modes and deterministic ORDER BY, in order L1 -> L6 -> L8 -> delegate
  SELECT prosrc INTO v_src
  FROM pg_proc
  WHERE oid = 'public.reverse_invoice_payment(uuid)'::regprocedure;

  v_norm_src := lower(regexp_replace(v_src, '\s+', ' ', 'g'));
  v_auth_pos := strpos(
    v_norm_src,
    'if not public.is_service_role_request() then if auth.uid() is null or not public.user_can_write_business(v_business_id) then'
  );
  v_l1_pos := strpos(v_norm_src, 'from public.businesses where id = v_business_id for key share');
  v_l6_pos := strpos(v_norm_src, 'from public.payments where id = p_payment_id for update');
  v_l8_pos := strpos(v_norm_src, 'from public.payment_allocations where payment_id = p_payment_id order by invoice_id, id for update');
  v_delegate_pos := strpos(v_norm_src, 'perform public.reverse_payment_with_allocations(p_payment_id)');

  IF v_auth_pos = 0 THEN
    RAISE EXCEPTION 'reverse_invoice_payment missing expected authorization check before locking';
  END IF;
  IF v_l1_pos = 0 THEN
    RAISE EXCEPTION 'reverse_invoice_payment missing expected L1 lock clause (businesses FOR KEY SHARE)';
  END IF;
  IF v_l6_pos = 0 THEN
    RAISE EXCEPTION 'reverse_invoice_payment missing expected L6 lock clause (payments FOR UPDATE)';
  END IF;
  IF v_l8_pos = 0 THEN
    RAISE EXCEPTION 'reverse_invoice_payment missing expected L8 lock clause (payment_allocations ORDER BY invoice_id, id FOR UPDATE)';
  END IF;
  IF v_delegate_pos = 0 THEN
    RAISE EXCEPTION 'reverse_invoice_payment missing delegation call to reverse_payment_with_allocations';
  END IF;
  IF NOT (v_auth_pos < v_l1_pos AND v_l1_pos < v_l6_pos AND v_l6_pos < v_l8_pos AND v_l8_pos < v_delegate_pos) THEN
    RAISE EXCEPTION 'Authorization/lock order inside reverse_invoice_payment is not auth -> L1 -> L6 -> L8 -> delegate (% / % / % / % / %)',
      v_auth_pos, v_l1_pos, v_l6_pos, v_l8_pos, v_delegate_pos;
  END IF;

  -- 3. Seed test users, business, memberships, customer, and invoices
  INSERT INTO auth.users(id, email, created_at, updated_at)
  VALUES
    (v_owner_id, 'm012-owner@example.test', now(), now()),
    (v_viewer_id, 'm012-viewer@example.test', now(), now()),
    (v_outsider_id, 'm012-outsider@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses(id, name, owner_id)
  VALUES (v_business_id, 'Migration 012 Regression Biz', v_owner_id);

  INSERT INTO public.business_members(business_id, user_id, role)
  VALUES (v_business_id, v_viewer_id, 'viewer');

  INSERT INTO public.customers(id, business_id, name, phone)
  VALUES (v_customer_id, v_business_id, 'Migration 012 Customer', '9012000001');

  INSERT INTO public.invoices(
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status
  )
  VALUES
    (v_inv1_id, v_business_id, v_customer_id, 'M012-INV-1', CURRENT_DATE, CURRENT_DATE + 30, 1000, 0, 0, 1000, 0, 'unpaid'),
    (v_inv2_id, v_business_id, v_customer_id, 'M012-INV-2', CURRENT_DATE, CURRENT_DATE + 30, 500, 0, 0, 500, 0, 'unpaid');

  -- 4. Missing & NULL payment checks (non-oracle for authenticated, explicit for service_role)
  v_failed := false;
  BEGIN
    PERFORM public.reverse_invoice_payment(NULL);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
    v_err := SQLERRM;
  END;
  IF NOT v_failed OR v_err <> 'Payment not found' THEN
    RAISE EXCEPTION 'service_role NULL payment unexpected error: %', v_err;
  END IF;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);

  v_failed := false;
  BEGIN
    PERFORM public.reverse_invoice_payment('f0120000-0000-4000-8000-000000000999');
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
    v_err := SQLERRM;
  END;
  IF NOT v_failed OR v_err <> 'Permission denied or record not found' THEN
    RAISE EXCEPTION 'authenticated missing payment leaked oracle error: %', v_err;
  END IF;

  -- Record single-invoice and multi-invoice payments as owner
  v_pay_single_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 400,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'UPI',
    p_source => 'manual',
    p_allocations => jsonb_build_array(jsonb_build_object('invoice_id', v_inv1_id, 'amount', 400))
  );

  v_pay_multi_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 500,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Bank Transfer',
    p_source => 'manual',
    p_allocations => jsonb_build_array(
      jsonb_build_object('invoice_id', v_inv1_id, 'amount', 200),
      jsonb_build_object('invoice_id', v_inv2_id, 'amount', 300)
    )
  );

  -- 5. Viewer & outsider must be denied (same non-oracle error, zero side effects)
  PERFORM set_config('request.jwt.claim.sub', v_viewer_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.reverse_invoice_payment(v_pay_single_id);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
    v_err := SQLERRM;
  END;
  IF NOT v_failed OR v_err <> 'Permission denied or record not found' THEN
    RAISE EXCEPTION 'viewer was allowed to reverse or got wrong error: %', v_err;
  END IF;

  -- Inspect real table state as owner after viewer rejection (avoids RLS hiding rows)
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  IF (SELECT is_cancelled FROM public.payments WHERE id = v_pay_single_id) IS DISTINCT FROM false
     OR (SELECT COUNT(*) FROM public.payment_allocations WHERE payment_id = v_pay_single_id) <> 1
     OR (SELECT COALESCE(SUM(allocated_amount), 0) FROM public.payment_allocations WHERE payment_id = v_pay_single_id) <> 400
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv1_id) <> 600
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv2_id) <> 300 THEN
    RAISE EXCEPTION 'viewer rejection left side effects on payment, allocations, or invoice paid_amount';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_outsider_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.reverse_invoice_payment(v_pay_single_id);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
    v_err := SQLERRM;
  END;
  IF NOT v_failed OR v_err <> 'Permission denied or record not found' THEN
    RAISE EXCEPTION 'outsider was allowed to reverse or got wrong error: %', v_err;
  END IF;

  -- Inspect real table state as owner after outsider rejection (avoids RLS hiding rows)
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  IF (SELECT is_cancelled FROM public.payments WHERE id = v_pay_single_id) IS DISTINCT FROM false
     OR (SELECT COUNT(*) FROM public.payment_allocations WHERE payment_id = v_pay_single_id) <> 1
     OR (SELECT COALESCE(SUM(allocated_amount), 0) FROM public.payment_allocations WHERE payment_id = v_pay_single_id) <> 400
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv1_id) <> 600
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv2_id) <> 300 THEN
    RAISE EXCEPTION 'outsider rejection left side effects on payment, allocations, or invoice paid_amount';
  END IF;

  -- 6. Single-invoice reversal + idempotent replay as owner
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  v_res := public.reverse_invoice_payment(v_pay_single_id);
  IF v_res->>'reversed_payment_id' <> v_pay_single_id::text
     OR v_res->>'invoice_id' <> v_inv1_id::text
     OR (v_res->>'new_paid_amount')::numeric <> 200
     OR v_res->>'status' <> 'partially_paid'
     OR (v_res->>'already_cancelled')::boolean <> false THEN
    RAISE EXCEPTION 'Unexpected single-invoice reversal result: %', v_res;
  END IF;

  v_res := public.reverse_invoice_payment(v_pay_single_id);
  IF (v_res->>'already_cancelled')::boolean IS DISTINCT FROM true
     OR v_res->>'invoice_id' IS NOT NULL
     OR v_res->>'status' IS DISTINCT FROM 'cancelled' THEN
    RAISE EXCEPTION 'Unexpected idempotent single-invoice replay result: %', v_res;
  END IF;

  -- 7. Multi-invoice reversal + idempotent replay
  v_res := public.reverse_invoice_payment(v_pay_multi_id);
  IF v_res->>'invoice_id' IS NOT NULL
     OR v_res->>'status' <> 'cancelled'
     OR (v_res->>'already_cancelled')::boolean <> false THEN
    RAISE EXCEPTION 'Unexpected multi-invoice reversal result: %', v_res;
  END IF;

  IF (SELECT is_cancelled FROM public.payments WHERE id = v_pay_multi_id) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Multi-invoice payment row was not marked cancelled after first reversal';
  END IF;

  IF (SELECT paid_amount FROM public.invoices WHERE id = v_inv1_id) <> 0
     OR (SELECT status FROM public.invoices WHERE id = v_inv1_id) <> 'unpaid'
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv2_id) <> 0
     OR (SELECT status FROM public.invoices WHERE id = v_inv2_id) <> 'unpaid' THEN
    RAISE EXCEPTION 'Invoices did not return to unpaid / 0 paid_amount after multi-invoice reversal';
  END IF;

  v_res := public.reverse_invoice_payment(v_pay_multi_id);
  IF (v_res->>'already_cancelled')::boolean IS DISTINCT FROM true
     OR v_res->>'invoice_id' IS NOT NULL
     OR v_res->>'status' IS DISTINCT FROM 'cancelled' THEN
    RAISE EXCEPTION 'Unexpected idempotent multi-invoice replay result: %', v_res;
  END IF;

  IF (SELECT is_cancelled FROM public.payments WHERE id = v_pay_multi_id) IS DISTINCT FROM true
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv1_id) <> 0
     OR (SELECT status FROM public.invoices WHERE id = v_inv1_id) <> 'unpaid'
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_inv2_id) <> 0
     OR (SELECT status FROM public.invoices WHERE id = v_inv2_id) <> 'unpaid' THEN
    RAISE EXCEPTION 'Multi-invoice replay altered cancelled payment or invoice balances/statuses';
  END IF;

  -- 8. Unallocated payment reversal and record_invoice_payment roundtrip + sequential business deletion
  v_pay_legacy_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 150,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Cash',
    p_source => 'manual',
    p_allocations => '[]'::jsonb
  );
  v_res := public.reverse_invoice_payment(v_pay_legacy_id);
  IF v_res->>'invoice_id' IS NOT NULL
     OR v_res->>'status' <> 'cancelled'
     OR (v_res->>'already_cancelled')::boolean <> false
     OR (SELECT is_cancelled FROM public.payments WHERE id = v_pay_legacy_id) <> true
     OR (SELECT unallocated_amount FROM public.payments WHERE id = v_pay_legacy_id) <> 0 THEN
    RAISE EXCEPTION 'Unexpected unallocated payment reversal result: %', v_res;
  END IF;

  v_res := public.record_invoice_payment(
    v_inv2_id, 100, CURRENT_DATE, 'Cash', 'M012-SINGLE-1', 'Single invoice payment'
  );
  v_pay_legacy_id := (v_res->>'payment_id')::uuid;
  v_res := public.reverse_invoice_payment(v_pay_legacy_id);
  IF v_res->>'invoice_id' <> v_inv2_id::text
     OR (v_res->>'new_paid_amount')::numeric <> 0
     OR v_res->>'status' <> 'unpaid'
     OR (v_res->>'already_cancelled')::boolean <> false THEN
    RAISE EXCEPTION 'Unexpected record_invoice_payment reversal result: %', v_res;
  END IF;

  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', NULL, true);

  DELETE FROM public.businesses WHERE id = v_business_id;
  IF EXISTS (SELECT 1 FROM public.businesses WHERE id = v_business_id)
     OR EXISTS (SELECT 1 FROM public.payments WHERE business_id = v_business_id)
     OR EXISTS (SELECT 1 FROM public.payment_allocations WHERE business_id = v_business_id)
     OR EXISTS (SELECT 1 FROM public.invoices WHERE business_id = v_business_id) THEN
    RAISE EXCEPTION 'Business deletion cleanup failed after reverse_invoice_payment';
  END IF;

  RAISE NOTICE 'Migration 012 reverse_invoice_payment regression checks passed';
END
$$;

ROLLBACK;
