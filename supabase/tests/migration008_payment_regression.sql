BEGIN;

DO $$
DECLARE
  v_owner_id UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_business_id UUID := '11111111-1111-4111-8111-111111111111';
  v_other_business_id UUID := '12111111-1111-4111-8111-111111111111';
  v_customer_id UUID := '21111111-1111-4111-8111-111111111111';
  v_other_customer_id UUID := '22111111-1111-4111-8111-111111111111';
  v_invoice_id UUID := '31111111-1111-4111-8111-111111111111';
  v_other_invoice_id UUID := '32111111-1111-4111-8111-111111111111';
  v_connection_id UUID := '41111111-1111-4111-8111-111111111111';
  v_other_connection_id UUID := '42111111-1111-4111-8111-111111111111';
  v_manual_id UUID;
  v_retry_id UUID;
  v_agent_payment_id UUID;
  v_import_payment_id UUID;
  v_payment_count INTEGER;
  v_allocation_count INTEGER;
  v_failed BOOLEAN;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);

  IF NOT has_function_privilege(
       'authenticated',
       'public.record_payment_with_allocations(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)',
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'service_role',
       'public.record_payment_with_allocations(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'anon',
       'public.record_payment_with_allocations(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'private.record_payment_with_allocations_v008_impl(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'service_role',
       'private.record_payment_with_allocations_v008_impl(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'Payment RPC execution privileges are not restricted to the public wrapper';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc
    WHERE oid = 'public.record_payment_with_allocations(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)'::regprocedure
      AND prosecdef
      AND proconfig @> ARRAY['search_path=pg_catalog, public, private']::text[]
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_proc
    WHERE oid = 'private.record_payment_with_allocations_v008_impl(uuid,uuid,numeric,date,text,text,text,text,text,uuid,text,jsonb,uuid,text)'::regprocedure
      AND prosecdef
      AND proconfig @> ARRAY['search_path=pg_catalog, public, private']::text[]
  ) THEN
    RAISE EXCEPTION 'Payment RPC SECURITY DEFINER search_path is not pinned';
  END IF;

  INSERT INTO auth.users(id, email, created_at, updated_at)
  VALUES (v_owner_id, 'migration008-payment-regression@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses(id, name, owner_id)
  VALUES
    (v_business_id, 'Migration 008 Payment Regression', v_owner_id),
    (v_other_business_id, 'Migration 008 Payment Regression Other', v_owner_id);

  INSERT INTO public.customers(id, business_id, name, phone)
  VALUES
    (v_customer_id, v_business_id, 'Payment Regression Customer', '1000000001'),
    (v_other_customer_id, v_other_business_id, 'Other Regression Customer', '1000000002');

  INSERT INTO public.invoices(
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status
  )
  VALUES
    (v_invoice_id, v_business_id, v_customer_id, 'PAY-REG-1', CURRENT_DATE, CURRENT_DATE + 30,
     1000, 0, 0, 1000, 0, 'unpaid'),
    (v_other_invoice_id, v_other_business_id, v_other_customer_id, 'PAY-REG-2', CURRENT_DATE, CURRENT_DATE + 30,
     1000, 0, 0, 1000, 0, 'unpaid');

  INSERT INTO public.integration_connections(
    id, business_id, provider, connection_name, status, external_company_id,
    external_company_name, configuration
  )
  VALUES
    (v_connection_id, v_business_id, 'tally', 'Regression A', 'syncing', NULL, NULL, '{}'::jsonb),
    (v_other_connection_id, v_other_business_id, 'tally', 'Regression B', 'syncing',
     'Tally Company B', 'Regression Company B', '{}'::jsonb);

  v_manual_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 120,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'manual',
    p_external_id => 'manual-payment-1',
    p_allocations => jsonb_build_array(jsonb_build_object(
      'invoice_id', v_invoice_id,
      'amount', '120.00'
    ))
  );

  v_retry_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 120,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'manual',
    p_external_id => 'manual-payment-1',
    p_allocations => jsonb_build_array(jsonb_build_object(
      'invoice_id', v_invoice_id,
      'amount', '120.00'
    ))
  );
  IF v_retry_id <> v_manual_id THEN
    RAISE EXCEPTION 'manual external-ID retry did not return the existing payment';
  END IF;

  SELECT count(*) INTO v_payment_count
  FROM public.payments
  WHERE business_id = v_business_id AND source = 'manual' AND external_id = 'manual-payment-1';
  SELECT count(*) INTO v_allocation_count
  FROM public.payment_allocations
  WHERE payment_id = v_manual_id;
  IF v_payment_count <> 1 OR v_allocation_count <> 1 THEN
    RAISE EXCEPTION 'manual retry duplicated payment/allocation: %, %', v_payment_count, v_allocation_count;
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 121,
      p_payment_date => CURRENT_DATE,
      p_payment_method => 'Other',
      p_source => 'manual',
      p_external_id => 'manual-payment-1',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN unique_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'conflicting manual external-ID reuse was not rejected';
  END IF;

  v_retry_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 25,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'manual',
    p_allocations => '[]'::jsonb
  );
  IF (SELECT count(*) FROM public.payments WHERE id = v_retry_id) <> 1 THEN
    RAISE EXCEPTION 'manual payment without external ID was not created';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 20,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally',
      p_external_id => 'tally-payment-unbound-connection',
      p_connection_id => v_connection_id,
      p_external_company_id => 'Tally Company A',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := SQLERRM LIKE '%company selection is required%';
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'tally-payment-unbound-connection'
  ) THEN
    RAISE EXCEPTION 'Tally payment was accepted before an explicit company selection';
  END IF;

  UPDATE public.integration_connections
  SET external_company_id = 'Tally Company A',
      external_company_name = 'Regression Company A'
  WHERE id = v_connection_id AND business_id = v_business_id;

  v_retry_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 40,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'tally',
    p_external_id => 'tally-payment-1',
    p_connection_id => v_connection_id,
    p_external_company_id => 'Tally Company A',
    p_allocations => '[]'::jsonb
  );
  IF public.record_payment_with_allocations(
       p_business_id => v_business_id,
       p_customer_id => v_customer_id,
       p_amount => 40,
       p_payment_date => CURRENT_DATE,
       p_payment_method => 'Other',
       p_source => 'tally',
       p_external_id => 'tally-payment-1',
       p_connection_id => v_connection_id,
       p_external_company_id => 'Tally Company A',
       p_allocations => '[]'::jsonb
     ) <> v_retry_id THEN
    RAISE EXCEPTION 'Tally duplicate behavior changed';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 20,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally',
      p_external_id => 'tally-payment-mismatched-company',
      p_connection_id => v_connection_id,
      p_external_company_id => 'Agent-Only Company',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := SQLERRM LIKE '%company mismatch%';
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'tally-payment-mismatched-company'
  ) THEN
    RAISE EXCEPTION 'Tally payment with an agent-only company ID was accepted';
  END IF;
  IF (SELECT external_company_id FROM public.integration_connections WHERE id = v_connection_id)
       IS DISTINCT FROM 'Tally Company A' THEN
    RAISE EXCEPTION 'ordinary payment request changed the persisted company binding';
  END IF;

  v_agent_payment_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 35,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'tally_agent',
    p_external_id => 'tally-agent-payment-1',
    p_connection_id => v_connection_id,
    p_external_company_id => 'Tally Company A',
    p_allocations => '[]'::jsonb
  );
  IF (SELECT source FROM public.payments WHERE id = v_agent_payment_id) IS DISTINCT FROM 'tally' THEN
    RAISE EXCEPTION 'service-role tally_agent source was not normalized to tally';
  END IF;
  IF public.record_payment_with_allocations(
       p_business_id => v_business_id,
       p_customer_id => v_customer_id,
       p_amount => 35,
       p_payment_date => CURRENT_DATE,
       p_payment_method => 'Other',
       p_source => 'tally',
       p_external_id => 'tally-agent-payment-1',
       p_connection_id => v_connection_id,
       p_external_company_id => 'Tally Company A',
       p_allocations => '[]'::jsonb
     ) <> v_agent_payment_id
     OR (SELECT count(*) FROM public.payments
         WHERE business_id = v_business_id AND source = 'tally' AND external_id = 'tally-agent-payment-1') <> 1 THEN
    RAISE EXCEPTION 'normalized tally_agent retry did not preserve Tally idempotency';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 35,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally_agent',
      p_external_id => 'tally-agent-wrong-connection',
      p_connection_id => v_other_connection_id,
      p_external_company_id => 'Tally Company A',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'tally-agent-wrong-connection'
  ) THEN
    RAISE EXCEPTION 'tally_agent normalization bypassed Tally connection ownership validation';
  END IF;

  IF public.record_payment_with_allocations(
       p_business_id => v_other_business_id,
       p_customer_id => v_other_customer_id,
       p_amount => 40,
       p_payment_date => CURRENT_DATE,
       p_payment_method => 'Other',
       p_source => 'tally',
       p_external_id => 'tally-payment-1',
       p_connection_id => v_other_connection_id,
       p_external_company_id => 'Tally Company B',
       p_allocations => '[]'::jsonb
     ) = v_retry_id THEN
    RAISE EXCEPTION 'cross-business external identity reused another business payment';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 12,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally',
      p_external_id => 'tally-payment-missing-connection',
      p_external_company_id => 'Tally Company A',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'tally-payment-missing-connection'
  ) THEN
    RAISE EXCEPTION 'Tally payment without a connection was not rejected before insertion';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 12,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally',
      p_external_id => 'tally-payment-missing-company',
      p_connection_id => v_connection_id,
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'tally-payment-missing-company'
  ) THEN
    RAISE EXCEPTION 'Tally payment without an external company was not rejected before insertion';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 12,
      p_payment_date => CURRENT_DATE,
      p_source => 'unsupported_source',
      p_external_id => 'unsupported-payment-1',
      p_allocations => jsonb_build_array(jsonb_build_object(
        'invoice_id', v_invoice_id,
        'amount', '5.00'
      ))
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'unsupported-payment-1'
  ) OR EXISTS (
    SELECT 1 FROM public.payment_allocations pa
    JOIN public.payments p ON p.id = pa.payment_id
    WHERE p.external_id = 'unsupported-payment-1'
  ) THEN
    RAISE EXCEPTION 'unsupported payment source was not rejected before payment/allocation mutation';
  END IF;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 12,
      p_payment_date => CURRENT_DATE,
      p_source => 'tally_agent',
      p_external_id => 'authenticated-tally-agent-1',
      p_connection_id => v_connection_id,
      p_external_company_id => 'Tally Company A',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'authenticated-tally-agent-1'
  ) THEN
    RAISE EXCEPTION 'authenticated tally_agent payment bypassed the Tally trust boundary';
  END IF;

  v_import_payment_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'excel',
    p_external_id => 'excel-payment-1',
    p_allocations => '[]'::jsonb
  );
  IF public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'excel',
    p_external_id => 'excel-payment-1',
    p_allocations => '[]'::jsonb
  ) <> v_import_payment_id OR (SELECT count(*) FROM public.payments
                       WHERE business_id = v_business_id AND source = 'excel' AND external_id = 'excel-payment-1') <> 1 THEN
    RAISE EXCEPTION 'Excel duplicate behavior changed';
  END IF;

  v_import_payment_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'csv',
    p_external_id => 'csv-payment-1',
    p_allocations => '[]'::jsonb
  );
  IF public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'csv',
    p_external_id => 'csv-payment-1',
    p_allocations => '[]'::jsonb
  ) <> v_import_payment_id OR (SELECT count(*) FROM public.payments
                       WHERE business_id = v_business_id AND source = 'csv' AND external_id = 'csv-payment-1') <> 1 THEN
    RAISE EXCEPTION 'CSV duplicate behavior changed';
  END IF;

  v_import_payment_id := public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'tally_file',
    p_external_id => 'tally-file-payment-1',
    p_allocations => '[]'::jsonb
  );
  IF public.record_payment_with_allocations(
    p_business_id => v_business_id,
    p_customer_id => v_customer_id,
    p_amount => 30,
    p_payment_date => CURRENT_DATE,
    p_payment_method => 'Other',
    p_source => 'tally_file',
    p_external_id => 'tally-file-payment-1',
    p_allocations => '[]'::jsonb
  ) <> v_import_payment_id OR (SELECT count(*) FROM public.payments
                       WHERE business_id = v_business_id AND source = 'tally_file' AND external_id = 'tally-file-payment-1') <> 1 THEN
    RAISE EXCEPTION 'Tally-file duplicate behavior changed';
  END IF;

  v_payment_count := (SELECT count(*) FROM public.payments WHERE business_id = v_business_id);
  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 10,
      p_payment_date => CURRENT_DATE,
      p_payment_method => 'Other',
      p_source => 'manual',
      p_external_id => 'invalid-allocation-payment',
      p_allocations => jsonb_build_array(jsonb_build_object(
        'invoice_id', v_invoice_id,
        'amount', '20.00'
      ))
    );
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'allocation greater than payment amount was accepted';
  END IF;
  IF (SELECT count(*) FROM public.payments WHERE business_id = v_business_id) <> v_payment_count
     OR (SELECT paid_amount FROM public.invoices WHERE id = v_invoice_id) <> 120 THEN
    RAISE EXCEPTION 'invalid allocation did not roll back payment and invoice changes';
  END IF;

  v_failed := false;
  BEGIN
    PERFORM public.record_payment_with_allocations(
      p_business_id => v_business_id,
      p_customer_id => v_customer_id,
      p_amount => 40,
      p_payment_date => CURRENT_DATE,
      p_payment_method => 'Other',
      p_source => 'tally',
      p_external_id => 'wrong-connection-payment',
      p_connection_id => v_other_connection_id,
      p_external_company_id => 'Tally Company A',
      p_allocations => '[]'::jsonb
    );
  EXCEPTION WHEN raise_exception THEN
    v_failed := true;
  END;
  IF NOT v_failed OR EXISTS (
    SELECT 1 FROM public.payments WHERE external_id = 'wrong-connection-payment'
  ) THEN
    RAISE EXCEPTION 'cross-business connection was accepted or inserted a payment';
  END IF;

  RAISE NOTICE 'Payment-source and company-binding regression cases passed: source allowlist, tally_agent normalization/trust boundary, explicit company binding, manual retries, Tally/Excel/CSV/Tally-file idempotency, allocation rollback, execution grants, and connection ownership';
END
$$;

ROLLBACK;
