CREATE OR REPLACE FUNCTION public.record_payment_with_allocations(
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE DEFAULT CURRENT_DATE,
  p_payment_method TEXT DEFAULT 'Other'::TEXT,
  p_transaction_reference TEXT DEFAULT NULL::TEXT,
  p_notes TEXT DEFAULT NULL::TEXT,
  p_source TEXT DEFAULT 'manual'::TEXT,
  p_external_id TEXT DEFAULT NULL::TEXT,
  p_import_batch_id UUID DEFAULT NULL::UUID,
  p_source_hash TEXT DEFAULT NULL::TEXT,
  p_allocations JSONB DEFAULT '[]'::jsonb,
  p_connection_id UUID DEFAULT NULL::UUID,
  p_external_company_id TEXT DEFAULT NULL::TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_source TEXT := lower(COALESCE(NULLIF(TRIM(p_source), ''), 'manual'));
  v_external_id TEXT := NULLIF(TRIM(p_external_id), '');
  v_external_company_id TEXT := NULLIF(TRIM(p_external_company_id), '');
  v_payment_amount NUMERIC(14,2);
  v_lock_key TEXT;
  v_connection_business_id UUID;
  v_bound_company_id TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;

    IF v_source IN ('tally', 'tally_agent') THEN
      RAISE EXCEPTION 'Permission denied: Tally payment source requires server-side integration context';
    ELSIF v_source NOT IN ('manual', 'excel', 'csv', 'tally_file') THEN
      RAISE EXCEPTION 'Invalid payment source: %', v_source;
    END IF;
  ELSE
    IF v_source = 'tally_agent' THEN
      v_source := 'tally';
    END IF;

    IF v_source NOT IN ('manual', 'excel', 'csv', 'tally_file', 'tally') THEN
      RAISE EXCEPTION 'Invalid payment source: %', v_source;
    END IF;
  END IF;

  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;

  IF p_amount IS NULL
     OR p_amount = 'NaN'::numeric
     OR p_amount = 'Infinity'::numeric
     OR p_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Payment amount must be a finite number';
  END IF;

  IF p_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Payment amount exceeds maximum allowed value';
  END IF;

  v_payment_amount := pg_catalog.round(p_amount, 2);
  IF v_payment_amount IS NULL OR v_payment_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array';
  END IF;

  IF v_source = 'tally' THEN
    IF p_connection_id IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a valid connection_id';
    END IF;
    IF v_external_company_id IS NULL THEN
      RAISE EXCEPTION 'Tally payment creation requires a non-empty external_company_id';
    END IF;

    -- Match the implementation's L0 -> L1 -> L2 order before verifying the
    -- persisted company binding. The implementation reacquires the same
    -- transaction-scoped advisory lock before performing its normal writes.
    IF v_external_id IS NOT NULL THEN
      v_lock_key := p_business_id::text || '|tally|' || p_connection_id::text || '|' ||
        v_external_company_id || '|' || v_external_id;
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key));
    END IF;

    PERFORM 1
    FROM public.businesses
    WHERE id = p_business_id
    FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Business % not found', p_business_id;
    END IF;

    SELECT business_id, NULLIF(TRIM(external_company_id), '')
    INTO v_connection_business_id, v_bound_company_id
    FROM public.integration_connections
    WHERE id = p_connection_id
    FOR SHARE;

    IF NOT FOUND OR v_connection_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
    END IF;
    IF v_bound_company_id IS NULL THEN
      RAISE EXCEPTION 'Tally company selection is required for this connection';
    END IF;
    IF v_external_company_id IS DISTINCT FROM v_bound_company_id THEN
      RAISE EXCEPTION 'Tally company mismatch for this connection; select the bound company';
    END IF;
  END IF;

  RETURN private.record_payment_with_allocations_v008_impl(
    p_business_id,
    p_customer_id,
    p_amount,
    p_payment_date,
    p_payment_method,
    p_transaction_reference,
    p_notes,
    v_source,
    p_external_id,
    p_import_batch_id,
    p_source_hash,
    p_allocations,
    p_connection_id,
    p_external_company_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_payment_with_allocations(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_payment_with_allocations(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) TO authenticated, service_role;
