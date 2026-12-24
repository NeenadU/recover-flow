-- Migration 012: Fix reverse_invoice_payment lock-order inversion (L6 -> L1)
-- Forward-only migration: never modify migrations 000-011.
--
-- Root cause:
--   public.reverse_invoice_payment(uuid) locked public.payments FOR UPDATE (L6)
--   before delegating to public.reverse_payment_with_allocations(uuid), which
--   acquires public.businesses FOR KEY SHARE (L1). Concurrent business deletion
--   (cascade_business_financial_cleanup locks L1 before waiting on L6) could
--   therefore deadlock (40P01) with reverse_invoice_payment.
--
-- Resolution:
--   1. Perform an unlocked lookup on public.payments purely to resolve business_id.
--   2. Enforce role / business write authorization before acquiring row locks.
--   3. Acquire L1 (public.businesses FOR KEY SHARE) BEFORE L6 (public.payments FOR UPDATE).
--   4. Re-verify payment existence and business_id after acquiring L1 -> L6.
--   5. Acquire L8 (public.payment_allocations ORDER BY invoice_id, id FOR UPDATE)
--      before summarizing allocation cardinality and delegating to
--      public.reverse_payment_with_allocations(p_payment_id).

BEGIN;

CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_payment RECORD;
  v_alloc_invoice_count INTEGER := 0;
  v_single_invoice_id UUID := NULL;
  v_was_cancelled BOOLEAN := false;
  v_inv RECORD;
BEGIN
  IF p_payment_id IS NULL THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.payments
  WHERE id = p_payment_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- Global lock order L1: lock parent business BEFORE locking L6 payment row.
  PERFORM 1
  FROM public.businesses
  WHERE id = v_business_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  -- Global lock order L6: lock payment row after L1 and re-verify ownership.
  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND OR v_payment.business_id IS DISTINCT FROM v_business_id THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  v_was_cancelled := COALESCE(v_payment.is_cancelled, false);

  -- Global lock order L8: lock allocations deterministically before reading cardinality.
  PERFORM 1
  FROM public.payment_allocations
  WHERE payment_id = p_payment_id
  ORDER BY invoice_id, id
  FOR UPDATE;

  SELECT COUNT(DISTINCT invoice_id), MIN(invoice_id::text)::uuid
  INTO v_alloc_invoice_count, v_single_invoice_id
  FROM public.payment_allocations
  WHERE payment_id = p_payment_id;

  IF v_alloc_invoice_count = 0 THEN
    v_single_invoice_id := v_payment.invoice_id;
  ELSIF v_alloc_invoice_count > 1 THEN
    v_single_invoice_id := NULL;
  END IF;

  PERFORM public.reverse_payment_with_allocations(p_payment_id);

  IF v_single_invoice_id IS NOT NULL THEN
    SELECT id, paid_amount, status INTO v_inv
    FROM public.invoices
    WHERE id = v_single_invoice_id;

    RETURN jsonb_build_object(
      'reversed_payment_id', p_payment_id,
      'invoice_id', v_single_invoice_id,
      'new_paid_amount', COALESCE(v_inv.paid_amount, 0),
      'status', COALESCE(v_inv.status, 'cancelled'),
      'already_cancelled', v_was_cancelled
    );
  END IF;

  RETURN jsonb_build_object(
    'reversed_payment_id', p_payment_id,
    'invoice_id', NULL,
    'status', 'cancelled',
    'already_cancelled', v_was_cancelled
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reverse_invoice_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_invoice_payment(uuid) TO authenticated, service_role;

COMMIT;
