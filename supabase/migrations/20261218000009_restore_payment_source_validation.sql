-- Restore the payment-source trust boundary while keeping Migration 008's
-- payment implementation, including its manual external-ID idempotency fix.
ALTER FUNCTION public.record_payment_with_allocations(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) SET SCHEMA private;

ALTER FUNCTION private.record_payment_with_allocations(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) RENAME TO record_payment_with_allocations_v008_impl;

REVOKE ALL ON FUNCTION private.record_payment_with_allocations_v008_impl(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.record_payment_with_allocations_v008_impl(
  uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text
) TO CURRENT_USER;

CREATE FUNCTION public.record_payment_with_allocations(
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
