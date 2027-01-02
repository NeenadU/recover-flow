-- ============================================================================
-- Migration 021 Regression Test: update_invoice_details zero-tax item alignment
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner UUID := '21212121-0000-4000-8000-000000000001';
  v_outsider UUID := '21212121-0000-4000-8000-000000000002';
  v_biz UUID := '21212121-0000-4000-8000-000000000011';
  v_cust UUID := '21212121-0000-4000-8000-000000000021';
  v_inv_zero UUID := '21212121-0000-4000-8000-000000000031';
  v_inv_taxed UUID := '21212121-0000-4000-8000-000000000032';
  v_inv_multi UUID := '21212121-0000-4000-8000-000000000033';
  v_inv_csv UUID := '21212121-0000-4000-8000-000000000034';
  v_inv_nulltax UUID := '21212121-0000-4000-8000-000000000035';
  v_inv_outbound UUID := '21212121-0000-4000-8000-000000000036';
  v_conn UUID := '21212121-0000-4000-8000-000000000041';
  v_tax_rate NUMERIC;
  v_multi_non_zero INTEGER := 0;
  v_blocked BOOLEAN := false;
  v_err_state TEXT;
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES (v_owner, 'm021-owner@example.com'), (v_outsider, 'm021-outsider@example.com')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES (v_biz, 'M021 Biz', v_owner);

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES (v_biz, v_owner, 'owner');

  INSERT INTO public.customers (id, business_id, name, phone, source, is_active)
  VALUES (v_cust, v_biz, 'M021 Customer', '9876543210', 'manual', true);

  INSERT INTO public.invoices (
    id, business_id, customer_id, invoice_number, invoice_date, due_date,
    subtotal, discount, tax_amount, total_amount, paid_amount, status, source
  ) VALUES
    (v_inv_zero, v_biz, v_cust, 'INV-M021-ZERO', '2027-01-01', '2027-01-15', 100, 0, 18, 118, 0, 'unpaid', 'manual'),
    (v_inv_taxed, v_biz, v_cust, 'INV-M021-TAXED', '2027-01-01', '2027-01-15', 100, 0, 18, 118, 0, 'unpaid', 'manual'),
    (v_inv_multi, v_biz, v_cust, 'INV-M021-MULTI', '2027-01-01', '2027-01-15', 200, 0, 36, 236, 0, 'unpaid', 'manual'),
    (v_inv_csv, v_biz, v_cust, 'INV-M021-CSV', '2027-01-01', '2027-01-15', 100, 0, 18, 118, 0, 'unpaid', 'csv'),
    (v_inv_nulltax, v_biz, v_cust, 'INV-M021-NULLTAX', '2027-01-01', '2027-01-15', 100, 0, 0, 100, 0, 'unpaid', 'manual'),
    (v_inv_outbound, v_biz, v_cust, 'INV-M021-OUTBOUND', '2027-01-01', '2027-01-15', 100, 0, 0, 100, 0, 'unpaid', 'manual');

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES
    (v_inv_zero, 'Goods', 1, 100, 18, 100),
    (v_inv_taxed, 'Taxed Goods', 1, 100, 18, 100),
    (v_inv_multi, 'Line 1', 1, 100, 18, 100),
    (v_inv_multi, 'Line 2', 1, 100, 18, 100),
    (v_inv_csv, 'CSV Goods', 1, 100, 18, 100),
    (v_inv_nulltax, 'Null Tax Edit', 1, 100, 18, 100),
    (v_inv_outbound, 'Outbound Protected', 1, 100, 0, 100);

  INSERT INTO public.integration_connections (
    id, business_id, provider, connection_name, status, external_company_id, external_company_name
  ) VALUES (
    v_conn, v_biz, 'tallyprime', 'M021 Conn', 'connected', 'CO-M021', 'M021 Tally Co'
  );

  INSERT INTO public.tally_outbound_operations (
    business_id, connection_id, external_company_id, invoice_id, operation_type, status, idempotency_key, payload_snapshot
  ) VALUES (
    v_biz, v_conn, 'CO-M021', v_inv_outbound, 'create_sales_voucher', 'pending', 'm021-op-1', '{}'::jsonb
  );

  -- 1. Outsider cannot call update_invoice_details
  PERFORM pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","ref":"oxmxzisoysquoabnvlwu"}', true);
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_outsider::text, true);
  SET LOCAL ROLE authenticated;

  BEGIN
    PERFORM public.update_invoice_details(v_inv_zero, '2027-01-15', 100, 0, 0, NULL, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  IF NOT v_blocked THEN
    RAISE EXCEPTION 'Expected outsider update_invoice_details to fail';
  END IF;

  -- 2. Owner editing tax_amount = 0 clears stale invoice_items.tax_rate
  RESET ROLE;
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_owner::text, true);
  SET LOCAL ROLE authenticated;

  PERFORM public.update_invoice_details(v_inv_zero, '2027-01-15', 100, 0, 0, 'Zero tax edit', NULL);

  SELECT tax_rate INTO v_tax_rate FROM public.invoice_items WHERE invoice_id = v_inv_zero;
  IF v_tax_rate IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'Expected invoice_items.tax_rate = 0 after zero-tax edit, got %', v_tax_rate;
  END IF;

  -- 3. Owner editing genuine taxed invoice preserves invoice_items.tax_rate = 18
  PERFORM public.update_invoice_details(v_inv_taxed, '2027-01-20', 100, 0, 18, 'Still taxed', NULL);

  SELECT tax_rate INTO v_tax_rate FROM public.invoice_items WHERE invoice_id = v_inv_taxed;
  IF v_tax_rate IS DISTINCT FROM 18 THEN
    RAISE EXCEPTION 'Expected taxed invoice_items.tax_rate = 18 to be preserved, got %', v_tax_rate;
  END IF;

  -- 4. Omitting p_tax_amount (NULL) does NOT clear invoice_items.tax_rate
  PERFORM public.update_invoice_details(v_inv_nulltax, '2027-01-25', 100, 0, NULL, 'Due date only', NULL);
  SELECT tax_rate INTO v_tax_rate FROM public.invoice_items WHERE invoice_id = v_inv_nulltax;
  IF v_tax_rate IS DISTINCT FROM 18 THEN
    RAISE EXCEPTION 'Expected NULL p_tax_amount edit to preserve tax_rate = 18, got %', v_tax_rate;
  END IF;

  -- 5. Multi-line manual invoice edited to p_tax_amount = 0 preserves item tax_rate
  PERFORM public.update_invoice_details(v_inv_multi, '2027-01-25', 200, 0, 0, 'Multi zero tax', NULL);
  SELECT count(*) INTO v_multi_non_zero FROM public.invoice_items WHERE invoice_id = v_inv_multi AND tax_rate = 18;
  IF v_multi_non_zero <> 2 THEN
    RAISE EXCEPTION 'Expected multi-line invoice items to preserve tax_rate = 18, count=%', v_multi_non_zero;
  END IF;

  -- 6. Imported (csv) invoice edited to p_tax_amount = 0 preserves item tax_rate
  PERFORM public.update_invoice_details(v_inv_csv, '2027-01-25', 100, 0, 0, 'CSV zero tax', NULL);
  SELECT tax_rate INTO v_tax_rate FROM public.invoice_items WHERE invoice_id = v_inv_csv;
  IF v_tax_rate IS DISTINCT FROM 18 THEN
    RAISE EXCEPTION 'Expected CSV invoice item tax_rate = 18 to be preserved, got %', v_tax_rate;
  END IF;

  -- 7. Outbound-protected invoice cannot be edited via update_invoice_details (40001)
  v_blocked := false;
  v_err_state := NULL;
  BEGIN
    PERFORM public.update_invoice_details(v_inv_outbound, '2027-01-25', 100, 0, 0, 'Blocked', NULL);
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
    v_err_state := SQLSTATE;
  END;
  IF NOT v_blocked OR v_err_state <> '40001' THEN
    RAISE EXCEPTION 'Expected outbound-protected invoice edit to fail with 40001, got %', v_err_state;
  END IF;

  RAISE NOTICE 'Migration 021 regression test PASSED';
END $$;

ROLLBACK;
