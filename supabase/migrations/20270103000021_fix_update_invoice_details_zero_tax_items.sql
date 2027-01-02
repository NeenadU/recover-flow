-- ============================================================================
-- Migration 021: Reconcile invoice_items.tax_rate when update_invoice_details sets tax_amount = 0
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.update_invoice_details(
  p_invoice_id UUID,
  p_due_date DATE DEFAULT NULL,
  p_subtotal NUMERIC DEFAULT NULL,
  p_discount NUMERIC DEFAULT NULL,
  p_tax_amount NUMERIC DEFAULT NULL,
  p_description TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_inv public.invoices%ROWTYPE;
  v_updated public.invoices%ROWTYPE;
  v_raw_sub NUMERIC;
  v_raw_disc NUMERIC;
  v_raw_tax NUMERIC;
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_next_status TEXT;
  v_biz_today DATE;
  v_item_count INTEGER := 0;
BEGIN
  SELECT business_id INTO v_business_id FROM public.invoices WHERE id = p_invoice_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  -- L1 -> L9
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot edit a cancelled invoice';
  END IF;

  v_raw_sub := COALESCE(p_subtotal, v_inv.subtotal);
  v_raw_disc := COALESCE(p_discount, v_inv.discount);
  v_raw_tax := COALESCE(p_tax_amount, v_inv.tax_amount);

  IF v_raw_sub = 'NaN'::numeric OR v_raw_sub = 'Infinity'::numeric OR v_raw_sub = '-Infinity'::numeric
     OR v_raw_disc = 'NaN'::numeric OR v_raw_disc = 'Infinity'::numeric OR v_raw_disc = '-Infinity'::numeric
     OR v_raw_tax = 'NaN'::numeric OR v_raw_tax = 'Infinity'::numeric OR v_raw_tax = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Invoice financial values must be finite numbers';
  END IF;
  IF v_raw_sub < 0 OR v_raw_disc < 0 OR v_raw_tax < 0 THEN
    RAISE EXCEPTION 'Subtotal, discount, and tax_amount cannot be negative';
  END IF;
  IF v_raw_sub > 999999999999.99 OR v_raw_disc > 999999999999.99 OR v_raw_tax > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice financial amount exceeds maximum allowed numeric value';
  END IF;

  v_sub := pg_catalog.round(v_raw_sub, 2);
  v_disc := pg_catalog.round(v_raw_disc, 2);
  v_tax := pg_catalog.round(v_raw_tax, 2);
  IF v_disc > v_sub THEN
    RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_disc, v_sub;
  END IF;
  IF (v_sub::numeric - v_disc::numeric + v_tax::numeric) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice total amount exceeds maximum allowed numeric value';
  END IF;

  v_tot := pg_catalog.round(v_sub - v_disc + v_tax, 2);
  v_paid := pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2);
  IF v_tot < v_paid THEN
    RAISE EXCEPTION 'Invoice total (%) cannot be less than already paid amount (%)', v_tot, v_paid;
  END IF;

  IF p_due_date IS DISTINCT FROM v_inv.due_date THEN
    v_next_due_status := CASE WHEN p_due_date IS NOT NULL THEN 'actual' ELSE 'missing' END;
    v_next_due_source := CASE WHEN p_due_date IS NOT NULL THEN 'manual' ELSE 'missing' END;
  ELSE
    v_next_due_status := v_inv.due_date_status;
    v_next_due_source := v_inv.due_date_source;
  END IF;

  v_biz_today := private.business_local_date(v_inv.business_id);
  v_next_status := private.derive_invoice_status(
    v_tot, v_paid, p_due_date, v_next_due_status, false, (v_inv.status = 'draft' AND v_paid = 0), v_biz_today
  );

  UPDATE public.invoices
  SET due_date = p_due_date,
      subtotal = v_sub,
      discount = v_disc,
      tax_amount = v_tax,
      total_amount = v_tot,
      description = NULLIF(TRIM(p_description), ''),
      notes = NULLIF(TRIM(p_notes), ''),
      status = v_next_status,
      due_date_status = v_next_due_status,
      due_date_source = v_next_due_source,
      updated_at = pg_catalog.now()
  WHERE id = p_invoice_id
  RETURNING * INTO v_updated;

  -- Only when a manual invoice is explicitly edited to zero header tax AND has a single
  -- line item, clear stale item tax_rate so line items stay aligned with tax_amount = 0.
  IF p_tax_amount IS NOT NULL
     AND v_tax = 0
     AND lower(COALESCE(v_inv.source, '')) = 'manual' THEN
    SELECT count(*) INTO v_item_count
    FROM public.invoice_items
    WHERE invoice_id = p_invoice_id;

    IF v_item_count = 1 THEN
      UPDATE public.invoice_items
      SET tax_rate = 0
      WHERE invoice_id = p_invoice_id
        AND COALESCE(tax_rate, 0) <> 0;
    END IF;
  END IF;

  RETURN to_jsonb(v_updated);
END;
$$;

COMMIT;
