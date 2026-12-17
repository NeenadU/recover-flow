-- ============================================================================
-- Migration 007: Business Settings Initialization, Least-Privilege Grants,
--                Atomic Invoice Numbering & Idempotent Demo Seeding
-- Date: 2026-12-16
-- ============================================================================
--
-- Forward-only migration building on 000-006 without modifying deployed history.
--
-- Addresses:
--   1. Idempotent least-privilege table & sequence GRANTs for authenticated &
--      service_role (preserving strict anon block, RPC-only writes on payments,
--      payment_allocations & invoice_items, and revoking unnecessary DELETEs).
--   2. Safe numeric invoice counter computation from existing invoices
--      (e.g. INV-1001..INV-1005, INV-1010 -> initializes counter at 1011).
--   3. Idempotent backfill of missing `business_settings` rows for all existing
--      businesses without touching existing customized settings or duplicating.
--   4. Trigger on `public.businesses` guaranteeing every newly created business
--      automatically receives one `business_settings` row with safe defaults.
--   5. `ensure_business_settings(p_business_id)` RPC for defensive initialization.
--   6. Atomic, concurrency-safe `create_invoice_with_items(...)` RPC using
--      row-level locking (`FOR UPDATE`) on `business_settings`, preserving
--      `idx_invoices_business_number_unique`, enforcing pre-discount line-item
--      GST calculation + `0 <= discount <= subtotal` + numeric bounds, and
--      rolling back items/counter on any failure.
--   7. Idempotent `seed_demo_business_data(p_business_id)` aligned with
--      pre-discount per-line GST calculation and bypassing paid-amount lock safely.
--   8. `enforce_invoice_financial_integrity()` trigger on `public.invoices`
--      blocking direct `paid_amount` manipulation, math bypasses, invalid
--      status/cancellation transitions, and any authenticated edits or reopening
--      on cancelled invoices on direct REST calls.
--   9. Transactional `update_invoice_details(...)`, `cancel_invoice(...)`, and
--      `import_invoices_batch(...)` RPCs guaranteeing atomic batch rollbacks,
--      due-date provenance preservation, and Tally source-protection.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Least-Privilege Schema, Sequence & Table Privileges (Idempotent)
-- ----------------------------------------------------------------------------

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;

REVOKE ALL ON TABLE
  public.profiles,
  public.businesses,
  public.business_members,
  public.business_settings,
  public.customers,
  public.invoices,
  public.invoice_items,
  public.payments,
  public.follow_ups,
  public.import_batches,
  public.customer_opening_balances,
  public.payment_allocations,
  public.integration_connections,
  public.tally_pairing_codes,
  public.sync_agents,
  public.source_mappings,
  public.sync_logs,
  public.sync_checkpoints,
  public.reconciliation_issues,
  public.sync_field_conflicts
FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE
  public.profiles,
  public.businesses,
  public.business_members,
  public.business_settings,
  public.customers,
  public.invoices,
  public.invoice_items,
  public.payments,
  public.follow_ups,
  public.import_batches,
  public.customer_opening_balances,
  public.payment_allocations,
  public.integration_connections,
  public.tally_pairing_codes,
  public.sync_agents,
  public.source_mappings,
  public.sync_logs,
  public.sync_checkpoints,
  public.reconciliation_issues,
  public.sync_field_conflicts
TO service_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;

-- Core workspace & onboarding tables (no DELETE granted to authenticated)
GRANT SELECT, INSERT, UPDATE ON TABLE public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.businesses TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.business_members TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.business_settings TO authenticated;

-- Customers: DELETE retained solely for Customers.tsx handleDeleteCustomer
-- (guarded by user_can_write_business RLS + ON DELETE RESTRICT on invoices/payments)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customers TO authenticated;

-- Invoices & operational ledgers (soft-cancelled or append-only; no DELETE granted)
GRANT SELECT, INSERT, UPDATE ON TABLE public.invoices TO authenticated;
GRANT SELECT ON TABLE public.invoice_items TO authenticated;
GRANT SELECT, INSERT ON TABLE public.follow_ups TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.customer_opening_balances TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.import_batches TO authenticated;

-- Integration management tables (created/disconnected via RPC or service_role)
GRANT SELECT, UPDATE ON TABLE public.integration_connections TO authenticated;
GRANT SELECT, UPDATE ON TABLE public.reconciliation_issues TO authenticated;

-- Financial payment tables remain strictly SELECT-only for authenticated (RPC-only writes per 005/006)
GRANT SELECT ON TABLE public.payments TO authenticated;
GRANT SELECT ON TABLE public.payment_allocations TO authenticated;

-- System / sync telemetry tables remain strictly SELECT-only for authenticated
GRANT SELECT ON TABLE public.tally_pairing_codes TO authenticated;
GRANT SELECT ON TABLE public.sync_agents TO authenticated;
GRANT SELECT ON TABLE public.source_mappings TO authenticated;
GRANT SELECT ON TABLE public.sync_logs TO authenticated;
GRANT SELECT ON TABLE public.sync_checkpoints TO authenticated;
GRANT SELECT ON TABLE public.sync_field_conflicts TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Safe Invoice Counter Computation Helper
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.compute_next_invoice_number(
  p_business_id UUID,
  p_prefix TEXT DEFAULT 'INV-'
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prefix TEXT;
  v_escaped_prefix TEXT;
  v_max_prefixed INTEGER;
  v_max_trailing INTEGER;
BEGIN
  v_prefix := COALESCE(NULLIF(TRIM(p_prefix), ''), 'INV-');
  v_escaped_prefix := regexp_replace(v_prefix, '([.*+?^${}()|[\]\\])', '\\\1', 'g');

  -- First check invoices matching the configured prefix followed by 1..9 digits
  SELECT MAX(
    (regexp_match(TRIM(i.invoice_number), '^' || v_escaped_prefix || '([0-9]{1,9})$', 'i'))[1]::INTEGER
  )
  INTO v_max_prefixed
  FROM public.invoices i
  WHERE i.business_id = p_business_id;

  IF v_max_prefixed IS NOT NULL THEN
    RETURN GREATEST(1001, v_max_prefixed + 1);
  END IF;

  -- Fallback: trailing 1..7 digit suffix (avoids integer overflow on external reference numbers)
  SELECT MAX(
    (substring(TRIM(i.invoice_number) FROM '([0-9]{1,7})$'))::INTEGER
  )
  INTO v_max_trailing
  FROM public.invoices i
  WHERE i.business_id = p_business_id
    AND substring(TRIM(i.invoice_number) FROM '([0-9]{1,7})$') IS NOT NULL;

  IF v_max_trailing IS NOT NULL THEN
    RETURN GREATEST(1001, v_max_trailing + 1);
  END IF;

  RETURN 1001;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Automatic Trigger Initialization on `public.businesses` INSERT
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.initialize_business_settings_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_name TEXT;
BEGIN
  v_name := COALESCE(NULLIF(TRIM(NEW.name), ''), 'Our Business');

  INSERT INTO public.business_settings (
    business_id,
    invoice_prefix,
    next_invoice_number,
    default_payment_terms_days,
    default_tax_rate,
    whatsapp_template,
    signature_text
  )
  VALUES (
    NEW.id,
    'INV-',
    1001,
    30,
    18.00,
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      v_name
    ),
    format('Thank you for your business! - %s', v_name)
  )
  ON CONFLICT (business_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_initialize_business_settings ON public.businesses;
CREATE TRIGGER trg_initialize_business_settings
  AFTER INSERT ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION public.initialize_business_settings_on_insert();

-- ----------------------------------------------------------------------------
-- 4. Backfill Missing `business_settings` for Existing Businesses
-- ----------------------------------------------------------------------------

INSERT INTO public.business_settings (
  business_id,
  invoice_prefix,
  next_invoice_number,
  default_payment_terms_days,
  default_tax_rate,
  whatsapp_template,
  signature_text
)
SELECT
  b.id,
  'INV-',
  private.compute_next_invoice_number(b.id, 'INV-'),
  30,
  18.00,
  format(
    E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
    COALESCE(NULLIF(TRIM(b.name), ''), 'Our Business')
  ),
  format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(b.name), ''), 'Our Business'))
FROM public.businesses b
WHERE NOT EXISTS (
  SELECT 1 FROM public.business_settings bs WHERE bs.business_id = b.id
)
ON CONFLICT (business_id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 5. Defensive `ensure_business_settings` RPC
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ensure_business_settings(p_business_id UUID)
RETURNS public.business_settings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_name TEXT;
  v_settings public.business_settings%ROWTYPE;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_has_business_access(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  SELECT * INTO v_settings
  FROM public.business_settings
  WHERE business_id = p_business_id;

  IF FOUND THEN
    RETURN v_settings;
  END IF;

  SELECT name INTO v_business_name
  FROM public.businesses
  WHERE id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  INSERT INTO public.business_settings (
    business_id,
    invoice_prefix,
    next_invoice_number,
    default_payment_terms_days,
    default_tax_rate,
    whatsapp_template,
    signature_text
  )
  VALUES (
    p_business_id,
    'INV-',
    private.compute_next_invoice_number(p_business_id, 'INV-'),
    30,
    18.00,
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  )
  ON CONFLICT (business_id) DO NOTHING;

  SELECT * INTO v_settings
  FROM public.business_settings
  WHERE business_id = p_business_id;

  RETURN v_settings;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Atomic, Concurrency-Safe Invoice Creation & Numbering RPC
-- ----------------------------------------------------------------------------
-- Financial Calculation Specification (matches `src/pages/Invoices.tsx`):
--   * Line item amount  = ROUND(quantity * unit_price, 2)
--   * Line item GST     = ROUND((line_amount * tax_rate) / 100.0, 2)
--     (GST is calculated per line item on the pre-discount line amount.)
--   * Invoice subtotal  = SUM(line_amount)
--   * Invoice tax       = SUM(line_tax)
--   * Invoice discount  = ROUND(COALESCE(p_discount, 0), 2), a post-tax cash
--     discount constrained to [0.00, subtotal]. Values > subtotal are rejected.
--   * Invoice total     = ROUND(subtotal - discount + tax_amount, 2)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_invoice_with_items(
  p_business_id UUID,
  p_customer_id UUID,
  p_invoice_number TEXT DEFAULT NULL,
  p_invoice_date DATE DEFAULT CURRENT_DATE,
  p_due_date DATE DEFAULT NULL,
  p_discount NUMERIC DEFAULT 0,
  p_notes TEXT DEFAULT NULL,
  p_items JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_name TEXT;
  v_cust_business_id UUID;
  v_settings public.business_settings%ROWTYPE;
  v_prefix TEXT;
  v_escaped_prefix TEXT;
  v_invoice_date DATE;
  v_due_date DATE;
  v_raw_discount NUMERIC;
  v_discount NUMERIC(14,2);
  v_subtotal NUMERIC(14,2) := 0;
  v_tax_amount NUMERIC(14,2) := 0;
  v_total_amount NUMERIC(14,2) := 0;
  v_item JSONB;
  v_item_desc TEXT;
  v_raw_qty NUMERIC;
  v_raw_price NUMERIC;
  v_raw_tax_rate NUMERIC;
  v_item_qty NUMERIC(10,2);
  v_item_price NUMERIC(14,2);
  v_item_tax_rate NUMERIC(5,2);
  v_raw_line_amount NUMERIC;
  v_raw_line_tax NUMERIC;
  v_line_amount NUMERIC(14,2);
  v_line_tax NUMERIC(14,2);
  v_first_desc TEXT := NULL;
  v_counter INTEGER;
  v_min_existing_next INTEGER;
  v_final_invoice_number TEXT;
  v_next_counter INTEGER;
  v_parsed_num_match TEXT[];
  v_parsed_num INTEGER;
  v_inv public.invoices%ROWTYPE;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  SELECT name INTO v_business_name
  FROM public.businesses
  WHERE id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = p_customer_id;

  IF NOT FOUND OR v_cust_business_id <> p_business_id THEN
    RAISE EXCEPTION 'Customer does not belong to this business';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one invoice line item is required';
  END IF;

  v_raw_discount := COALESCE(p_discount, 0);
  IF v_raw_discount = 'NaN'::numeric
     OR v_raw_discount = 'Infinity'::numeric
     OR v_raw_discount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Discount must be a finite numeric value';
  END IF;
  IF v_raw_discount < 0 THEN
    RAISE EXCEPTION 'Discount cannot be negative';
  END IF;
  IF v_raw_discount > 999999999999.99 THEN
    RAISE EXCEPTION 'Discount exceeds maximum allowed amount';
  END IF;
  v_discount := ROUND(v_raw_discount, 2);

  -- Validate items and calculate exact totals before allocating a serial number
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) AS value
  LOOP
    IF v_item IS NULL OR jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each invoice line item must be a valid JSON object';
    END IF;

    v_item_desc := COALESCE(NULLIF(TRIM(v_item->>'description'), ''), 'Item');
    IF v_first_desc IS NULL THEN
      v_first_desc := v_item_desc;
    END IF;

    BEGIN
      v_raw_qty := NULLIF(TRIM(v_item->>'quantity'), '')::NUMERIC;
      v_raw_price := NULLIF(TRIM(v_item->>'unit_price'), '')::NUMERIC;
      v_raw_tax_rate := COALESCE(NULLIF(TRIM(v_item->>'tax_rate'), '')::NUMERIC, 0);
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
      RAISE EXCEPTION 'Invalid numeric value in invoice line item';
    END;

    IF v_raw_qty IS NULL
       OR v_raw_qty = 'NaN'::numeric
       OR v_raw_qty = 'Infinity'::numeric
       OR v_raw_qty = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item quantity must be a finite numeric value';
    END IF;
    IF v_raw_price IS NULL
       OR v_raw_price = 'NaN'::numeric
       OR v_raw_price = 'Infinity'::numeric
       OR v_raw_price = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item unit price must be a finite numeric value';
    END IF;
    IF v_raw_tax_rate = 'NaN'::numeric
       OR v_raw_tax_rate = 'Infinity'::numeric
       OR v_raw_tax_rate = '-Infinity'::numeric THEN
      RAISE EXCEPTION 'Line item tax rate must be a finite numeric value';
    END IF;

    IF v_raw_qty <= 0 THEN
      RAISE EXCEPTION 'Line item quantity must be greater than zero';
    END IF;
    IF v_raw_qty > 99999999.99 THEN
      RAISE EXCEPTION 'Line item quantity exceeds maximum allowed precision (99,999,999.99)';
    END IF;
    IF v_raw_price < 0 THEN
      RAISE EXCEPTION 'Line item unit price cannot be negative';
    END IF;
    IF v_raw_price > 999999999999.99 THEN
      RAISE EXCEPTION 'Line item unit price exceeds maximum allowed value';
    END IF;
    IF v_raw_tax_rate < 0 OR v_raw_tax_rate > 100 THEN
      RAISE EXCEPTION 'Line item tax rate must be between 0 and 100';
    END IF;

    v_item_qty := ROUND(v_raw_qty, 2);
    v_item_price := ROUND(v_raw_price, 2);
    v_item_tax_rate := ROUND(v_raw_tax_rate, 2);

    IF v_item_qty <= 0 THEN
      RAISE EXCEPTION 'Line item quantity must be greater than zero after rounding to 2 decimals';
    END IF;

    v_raw_line_amount := ROUND(v_item_qty * v_item_price, 2);
    IF v_raw_line_amount > 999999999999.99 THEN
      RAISE EXCEPTION 'Line item amount exceeds maximum allowed numeric value';
    END IF;
    v_line_amount := v_raw_line_amount;

    v_raw_line_tax := ROUND((v_line_amount * v_item_tax_rate) / 100.0, 2);
    IF (v_subtotal::numeric + v_line_amount) > 999999999999.99
       OR (v_tax_amount::numeric + v_raw_line_tax) > 999999999999.99 THEN
      RAISE EXCEPTION 'Invoice subtotal or tax amount exceeds maximum allowed numeric value';
    END IF;
    v_line_tax := v_raw_line_tax;

    v_subtotal := ROUND(v_subtotal + v_line_amount, 2);
    v_tax_amount := ROUND(v_tax_amount + v_line_tax, 2);
  END LOOP;

  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_discount, v_subtotal;
  END IF;

  IF (v_subtotal::numeric - v_discount::numeric + v_tax_amount::numeric) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice total amount exceeds maximum allowed numeric value';
  END IF;

  v_total_amount := ROUND(v_subtotal - v_discount + v_tax_amount, 2);

  -- Ensure business_settings exists and acquire row lock to serialize invoice numbering per business
  INSERT INTO public.business_settings (
    business_id,
    invoice_prefix,
    next_invoice_number,
    default_payment_terms_days,
    default_tax_rate,
    whatsapp_template,
    signature_text
  )
  VALUES (
    p_business_id,
    'INV-',
    private.compute_next_invoice_number(p_business_id, 'INV-'),
    30,
    18.00,
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  )
  ON CONFLICT (business_id) DO NOTHING;

  SELECT * INTO v_settings
  FROM public.business_settings
  WHERE business_id = p_business_id
  FOR UPDATE;

  v_prefix := COALESCE(NULLIF(TRIM(v_settings.invoice_prefix), ''), 'INV-');
  v_escaped_prefix := regexp_replace(v_prefix, '([.*+?^${}()|[\]\\])', '\\\1', 'g');
  v_invoice_date := COALESCE(p_invoice_date, CURRENT_DATE);
  v_due_date := COALESCE(
    p_due_date,
    v_invoice_date + GREATEST(COALESCE(v_settings.default_payment_terms_days, 30), 0)
  );

  IF NULLIF(TRIM(p_invoice_number), '') IS NULL THEN
    -- Automatic serial assignment: advance past both configured counter and existing active invoices
    v_min_existing_next := private.compute_next_invoice_number(p_business_id, v_prefix);
    v_counter := GREATEST(COALESCE(v_settings.next_invoice_number, 1001), v_min_existing_next, 1);

    WHILE EXISTS (
      SELECT 1
      FROM public.invoices i
      WHERE i.business_id = p_business_id
        AND lower(i.invoice_number) = lower(v_prefix || v_counter::text)
        AND i.status <> 'cancelled'
    ) LOOP
      v_counter := v_counter + 1;
    END LOOP;

    v_final_invoice_number := v_prefix || v_counter::text;
    v_next_counter := v_counter + 1;
  ELSE
    v_final_invoice_number := TRIM(p_invoice_number);
    v_next_counter := GREATEST(COALESCE(v_settings.next_invoice_number, 1001), 1);

    v_parsed_num_match := regexp_match(
      v_final_invoice_number,
      '^' || v_escaped_prefix || '([0-9]{1,9})$',
      'i'
    );
    IF v_parsed_num_match IS NOT NULL THEN
      v_parsed_num := v_parsed_num_match[1]::INTEGER;
      IF v_parsed_num + 1 > v_next_counter THEN
        v_next_counter := v_parsed_num + 1;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.invoices (
    business_id,
    customer_id,
    invoice_number,
    invoice_date,
    due_date,
    description,
    subtotal,
    discount,
    tax_amount,
    total_amount,
    paid_amount,
    status,
    notes,
    source
  )
  VALUES (
    p_business_id,
    p_customer_id,
    v_final_invoice_number,
    v_invoice_date,
    v_due_date,
    COALESCE(v_first_desc, 'Invoice'),
    v_subtotal,
    v_discount,
    v_tax_amount,
    v_total_amount,
    0.00,
    'unpaid',
    NULLIF(TRIM(p_notes), ''),
    'manual'
  )
  RETURNING * INTO v_inv;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) AS value
  LOOP
    v_item_desc := COALESCE(NULLIF(TRIM(v_item->>'description'), ''), 'Item');
    v_item_qty := ROUND(NULLIF(TRIM(v_item->>'quantity'), '')::NUMERIC, 2);
    v_item_price := ROUND(NULLIF(TRIM(v_item->>'unit_price'), '')::NUMERIC, 2);
    v_item_tax_rate := ROUND(COALESCE(NULLIF(TRIM(v_item->>'tax_rate'), '')::NUMERIC, 0), 2);
    v_line_amount := ROUND(v_item_qty * v_item_price, 2);

    INSERT INTO public.invoice_items (
      invoice_id,
      description,
      quantity,
      unit_price,
      tax_rate,
      amount
    )
    VALUES (
      v_inv.id,
      v_item_desc,
      v_item_qty,
      v_item_price,
      v_item_tax_rate,
      v_line_amount
    );
  END LOOP;

  UPDATE public.business_settings
  SET next_invoice_number = v_next_counter,
      updated_at = now()
  WHERE business_id = p_business_id;

  RETURN jsonb_build_object(
    'invoice', to_jsonb(v_inv),
    'next_invoice_number', v_next_counter
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. Idempotent `seed_demo_business_data(p_business_id)`
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.seed_demo_business_data(p_business_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  c1_id UUID;
  c2_id UUID;
  c3_id UUID;
  c4_id UUID;
  inv1_id UUID;
  inv1_cust_id UUID;
  inv2_id UUID;
  inv2_cust_id UUID;
  inv3_id UUID;
  inv4_id UUID;
  inv5_id UUID;
  pay2_id UUID;
  pay4_id UUID;
  v_business_name TEXT;
  v_prefix TEXT := 'INV-';
  v_next_num INTEGER := 1006;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  SELECT name INTO v_business_name
  FROM public.businesses
  WHERE id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  -- Ensure business_settings exists before updating counter
  INSERT INTO public.business_settings (
    business_id,
    invoice_prefix,
    next_invoice_number,
    default_payment_terms_days,
    default_tax_rate,
    whatsapp_template,
    signature_text
  )
  VALUES (
    p_business_id,
    'INV-',
    private.compute_next_invoice_number(p_business_id, 'INV-'),
    30,
    18.00,
    format(
      E'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding balance is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n%s',
      COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business')
    ),
    format('Thank you for your business! - %s', COALESCE(NULLIF(TRIM(v_business_name), ''), 'Our Business'))
  )
  ON CONFLICT (business_id) DO NOTHING;

  -- Reuse or insert demo customers idempotently (keyed by business + name + phone)
  SELECT id INTO c1_id
  FROM public.customers
  WHERE business_id = p_business_id AND lower(name) = lower('Rajesh Sharma') AND phone = '9820123456'
  LIMIT 1;
  IF c1_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Rajesh Sharma', 'Sharma Electricals & Hardware', '9820123456', 'rajesh@sharmaelect.in', 'Shop 14, APMC Market, Vashi, Navi Mumbai, MH 400703', '27AABCS1429B1Z8', 250000.00, 30)
    RETURNING id INTO c1_id;
  END IF;

  SELECT id INTO c2_id
  FROM public.customers
  WHERE business_id = p_business_id AND lower(name) = lower('Vikram Mehta') AND phone = '9811234567'
  LIMIT 1;
  IF c2_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Vikram Mehta', 'Mehta Spares & Tools', '9811234567', 'sales@mehtatools.com', 'Plot 88, Okhla Industrial Area Phase 2, New Delhi 110020', '07AACCM9210K1ZZ', 150000.00, 15)
    RETURNING id INTO c2_id;
  END IF;

  SELECT id INTO c3_id
  FROM public.customers
  WHERE business_id = p_business_id AND lower(name) = lower('Anita Patel') AND phone = '9879123456'
  LIMIT 1;
  IF c3_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Anita Patel', 'Patel Polymers & Packaging', '9879123456', 'anita.patel@patelpoly.co.in', 'GIDC Estate, Phase 3, Vatva, Ahmedabad, GJ 382445', '24AAACP4920E1ZP', 300000.00, 45)
    RETURNING id INTO c3_id;
  END IF;

  SELECT id INTO c4_id
  FROM public.customers
  WHERE business_id = p_business_id AND lower(name) = lower('Suresh Reddy') AND phone = '9440123456'
  LIMIT 1;
  IF c4_id IS NULL THEN
    INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
    VALUES (p_business_id, 'Suresh Reddy', 'Sri Balaji Agro Enterprises', '9440123456', 'suresh@balajiagro.in', 'Door 4-12, Main Road, Guntur, AP 522001', '37AABCS7712M1Z4', 100000.00, 30)
    RETURNING id INTO c4_id;
  END IF;

  -- INV-1001
  SELECT id, customer_id INTO inv1_id, inv1_cust_id
  FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1001' AND status <> 'cancelled'
  LIMIT 1;
  IF inv1_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c1_id, 'INV-1001', CURRENT_DATE - INTERVAL '65 days', CURRENT_DATE - INTERVAL '35 days', 'Supply of Industrial Copper Wires & PVC Conduits', 120000.00, 0.00, 21600.00, 141600.00, 0.00, 'overdue', 'Order ref #PO-9921')
    RETURNING id INTO inv1_id;
    inv1_cust_id := c1_id;

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv1_id, 'Heavy Duty Copper Cables 4 sq mm (100m roll)', 20, 4000.00, 18.00, 80000.00),
           (inv1_id, 'Rigid PVC Electrical Conduits 25mm', 400, 100.00, 18.00, 40000.00);
  END IF;

  -- INV-1002
  SELECT id, customer_id INTO inv2_id, inv2_cust_id
  FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1002' AND status <> 'cancelled'
  LIMIT 1;
  IF inv2_id IS NULL THEN
    inv2_id := gen_random_uuid();
    inv2_cust_id := c2_id;

    -- Subtotal 75,000.00; Cash Discount 5,000.00; Pre-discount 18% GST = 13,500.00; Total = 83,500.00
    PERFORM private.enter_manual_edit_bypass('invoices', inv2_id);
    BEGIN
      INSERT INTO public.invoices (id, business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
      VALUES (inv2_id, p_business_id, c2_id, 'INV-1002', CURRENT_DATE - INTERVAL '30 days', CURRENT_DATE - INTERVAL '15 days', 'Precision Carbide Cutting Tools batch #44', 75000.00, 5000.00, 13500.00, 83500.00, 30000.00, 'overdue', 'Customer promised balance by end of week');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices', inv2_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices', inv2_id);

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv2_id, 'Carbide End Mills 10mm (Pack of 5)', 15, 5000.00, 18.00, 75000.00);

    INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, transaction_reference, notes)
    VALUES (p_business_id, c2_id, inv2_id, 30000.00, 0.00, CURRENT_DATE - INTERVAL '10 days', 'UPI', 'UPI/319208472910', 'First installment via PhonePe')
    RETURNING id INTO pay2_id;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', pay2_id);
    BEGIN
      INSERT INTO public.payment_allocations (business_id, payment_id, invoice_id, allocated_amount, source)
      VALUES (p_business_id, pay2_id, inv2_id, 30000.00, 'manual');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', pay2_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', pay2_id);
  END IF;

  -- INV-1003
  SELECT id INTO inv3_id
  FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1003' AND status <> 'cancelled'
  LIMIT 1;
  IF inv3_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c3_id, 'INV-1003', CURRENT_DATE - INTERVAL '25 days', CURRENT_DATE + INTERVAL '5 days', 'HDPE Granules Grade B & Masterbatch', 180000.00, 0.00, 32400.00, 212400.00, 0.00, 'unpaid', 'Dispatched via VRL Logistics')
    RETURNING id INTO inv3_id;

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv3_id, 'Virgin HDPE Blow Molding Granules (MT)', 2, 90000.00, 18.00, 180000.00);
  END IF;

  -- INV-1004
  SELECT id INTO inv4_id
  FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1004' AND status <> 'cancelled'
  LIMIT 1;
  IF inv4_id IS NULL THEN
    inv4_id := gen_random_uuid();

    -- Subtotal 50,000.00; Cash Discount 2,000.00; Pre-discount 18% GST = 9,000.00; Total = 57,000.00
    PERFORM private.enter_manual_edit_bypass('invoices', inv4_id);
    BEGIN
      INSERT INTO public.invoices (id, business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
      VALUES (inv4_id, p_business_id, c4_id, 'INV-1004', CURRENT_DATE - INTERVAL '40 days', CURRENT_DATE - INTERVAL '10 days', 'Agricultural Drip Irrigation Piping System', 50000.00, 2000.00, 9000.00, 57000.00, 57000.00, 'paid', 'Settled in full on delivery');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices', inv4_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices', inv4_id);

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv4_id, '16mm Inline Drip Laterals (500m)', 8, 6250.00, 18.00, 50000.00);

    INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, transaction_reference, notes)
    VALUES (p_business_id, c4_id, inv4_id, 57000.00, 0.00, CURRENT_DATE - INTERVAL '8 days', 'Bank Transfer', 'NEFT-HDFC000129-9941', 'Full payment received into Current A/c')
    RETURNING id INTO pay4_id;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', pay4_id);
    BEGIN
      INSERT INTO public.payment_allocations (business_id, payment_id, invoice_id, allocated_amount, source)
      VALUES (p_business_id, pay4_id, inv4_id, 57000.00, 'manual');
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);
  END IF;

  -- INV-1005
  SELECT id INTO inv5_id
  FROM public.invoices
  WHERE business_id = p_business_id AND lower(invoice_number) = 'inv-1005' AND status <> 'cancelled'
  LIMIT 1;
  IF inv5_id IS NULL THEN
    INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
    VALUES (p_business_id, c1_id, 'INV-1005', CURRENT_DATE - INTERVAL '15 days', CURRENT_DATE, 'Modular Switches & Distribution Boards', 64000.00, 0.00, 11520.00, 75520.00, 0.00, 'unpaid', 'Consignment delivered')
    RETURNING id INTO inv5_id;

    INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
    VALUES (inv5_id, '16A Modular Switch Set', 160, 400.00, 18.00, 64000.00);
  END IF;

  -- Idempotent follow-ups (only attach to demo invoices owned by the corresponding demo customers)
  IF inv1_cust_id = c1_id AND NOT EXISTS (
    SELECT 1 FROM public.follow_ups
    WHERE business_id = p_business_id AND invoice_id = inv1_id AND reminder_type = 'whatsapp'
      AND message_content LIKE '%INV-1001%'
  ) THEN
    INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
    VALUES (
      p_business_id, c1_id, inv1_id, CURRENT_DATE - INTERVAL '2 days', 'whatsapp',
      'Hello Rajesh Sharma, friendly reminder regarding invoice INV-1001 for ₹1,41,600.00. Overdue by 33 days.',
      'Rajesh mentioned accountant was out of town, promised payment by Thursday.', 'promised_payment', CURRENT_DATE + INTERVAL '2 days'
    );
  END IF;

  IF inv2_cust_id = c2_id AND NOT EXISTS (
    SELECT 1 FROM public.follow_ups
    WHERE business_id = p_business_id AND invoice_id = inv2_id AND reminder_type = 'call'
      AND message_content LIKE '%INV-1002%'
  ) THEN
    INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
    VALUES (
      p_business_id, c2_id, inv2_id, CURRENT_DATE - INTERVAL '4 days', 'call',
      'Follow up call regarding remaining balance on INV-1002 (₹53,500.00).',
      'Owner confirmed ₹30k paid, balance of ₹53.5k will be cleared this week.', 'promised_payment', CURRENT_DATE + INTERVAL '3 days'
    );
  END IF;

  SELECT COALESCE(NULLIF(TRIM(invoice_prefix), ''), 'INV-') INTO v_prefix
  FROM public.business_settings
  WHERE business_id = p_business_id;

  v_next_num := GREATEST(1006, private.compute_next_invoice_number(p_business_id, v_prefix));

  UPDATE public.business_settings
  SET next_invoice_number = GREATEST(COALESCE(next_invoice_number, 1001), v_next_num),
      updated_at = now()
  WHERE business_id = p_business_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. Database Trigger Guarding Invoice Financial Integrity & Paid Amount
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_invoice_financial_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_financials_changed BOOLEAN;
BEGIN
  IF public.is_service_role_request()
     OR private.is_manual_edit_bypass_active('invoices', COALESCE(NEW.id, OLD.id)) THEN
    RETURN NEW;
  END IF;

  IF NEW.subtotal = 'NaN'::numeric OR NEW.subtotal = 'Infinity'::numeric OR NEW.subtotal = '-Infinity'::numeric
     OR NEW.discount = 'NaN'::numeric OR NEW.discount = 'Infinity'::numeric OR NEW.discount = '-Infinity'::numeric
     OR NEW.tax_amount = 'NaN'::numeric OR NEW.tax_amount = 'Infinity'::numeric OR NEW.tax_amount = '-Infinity'::numeric
     OR NEW.total_amount = 'NaN'::numeric OR NEW.total_amount = 'Infinity'::numeric OR NEW.total_amount = '-Infinity'::numeric
     OR NEW.paid_amount = 'NaN'::numeric OR NEW.paid_amount = 'Infinity'::numeric OR NEW.paid_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Invoice financial values must be finite numbers';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.paid_amount, 0) <> 0 THEN
      RAISE EXCEPTION 'Direct invoice inserts cannot specify a non-zero paid_amount';
    END IF;
    NEW.paid_amount := 0.00;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.paid_amount IS DISTINCT FROM OLD.paid_amount THEN
      RAISE EXCEPTION 'Direct updates to invoice paid_amount are prohibited; use payment RPCs';
    END IF;

    IF OLD.source = 'tally' AND NEW.source IS DISTINCT FROM OLD.source THEN
      RAISE EXCEPTION 'Cannot overwrite source of Tally-synced invoice %', OLD.id;
    END IF;

    IF OLD.status = 'cancelled' THEN
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        RAISE EXCEPTION 'Cancelled invoice % cannot be reopened or have its status changed', OLD.id;
      END IF;
      IF (to_jsonb(NEW) - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at') THEN
        RAISE EXCEPTION 'Cancelled invoice % is immutable and cannot be modified', OLD.id;
      END IF;
      RETURN NEW;
    END IF;

    IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' AND COALESCE(OLD.paid_amount, 0) > 0 THEN
      RAISE EXCEPTION 'Cannot cancel an invoice with existing recorded payments. Reverse payments first.';
    END IF;
  END IF;

  v_sub := ROUND(COALESCE(NEW.subtotal, 0), 2);
  v_disc := ROUND(COALESCE(NEW.discount, 0), 2);
  v_tax := ROUND(COALESCE(NEW.tax_amount, 0), 2);
  v_tot := ROUND(COALESCE(NEW.total_amount, 0), 2);
  v_paid := ROUND(COALESCE(NEW.paid_amount, 0), 2);

  v_financials_changed := (TG_OP = 'INSERT') OR (
    NEW.subtotal IS DISTINCT FROM OLD.subtotal
    OR NEW.discount IS DISTINCT FROM OLD.discount
    OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
  );

  IF v_financials_changed THEN
    IF v_sub < 0 OR v_disc < 0 OR v_tax < 0 OR v_tot < 0 THEN
      RAISE EXCEPTION 'Invoice subtotal, discount, tax_amount, and total_amount cannot be negative';
    END IF;
    IF v_disc > v_sub THEN
      RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_disc, v_sub;
    END IF;
    IF ABS(ROUND(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
      RAISE EXCEPTION 'Invoice financial mismatch: subtotal (%) - discount (%) + tax_amount (%) must equal total_amount (%)',
        v_sub, v_disc, v_tax, v_tot;
    END IF;
    IF v_tot < v_paid THEN
      RAISE EXCEPTION 'Invoice total_amount (%) cannot be less than already paid_amount (%)', v_tot, v_paid;
    END IF;
  END IF;

  IF NEW.status <> 'cancelled' THEN
    IF NEW.status = 'paid' AND v_paid < v_tot THEN
      RAISE EXCEPTION 'Invoice status cannot be marked paid when paid_amount (%) is below total_amount (%)', v_paid, v_tot;
    END IF;
    IF NEW.status = 'partially_paid' AND v_paid <= 0 THEN
      RAISE EXCEPTION 'Invoice status cannot be marked partially_paid when paid_amount is zero';
    END IF;
    IF NEW.status IN ('unpaid', 'overdue', 'draft') AND v_tot > 0 AND v_paid >= v_tot THEN
      RAISE EXCEPTION 'Fully paid invoice cannot be set to % status', NEW.status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_invoice_financial_integrity ON public.invoices;
CREATE TRIGGER trg_enforce_invoice_financial_integrity
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_invoice_financial_integrity();

-- ----------------------------------------------------------------------------
-- 9. Transactional Invoice Edit, Cancel & Spreadsheet Batch Import RPCs
-- ----------------------------------------------------------------------------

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
SET search_path = public, private
AS $$
DECLARE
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
BEGIN
  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_inv.business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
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

  v_sub := ROUND(v_raw_sub, 2);
  v_disc := ROUND(v_raw_disc, 2);
  v_tax := ROUND(v_raw_tax, 2);

  IF v_disc > v_sub THEN
    RAISE EXCEPTION 'Discount (%) cannot exceed invoice subtotal (%)', v_disc, v_sub;
  END IF;

  IF (v_sub::numeric - v_disc::numeric + v_tax::numeric) > 999999999999.99 THEN
    RAISE EXCEPTION 'Invoice total amount exceeds maximum allowed numeric value';
  END IF;

  v_tot := ROUND(v_sub - v_disc + v_tax, 2);
  v_paid := ROUND(COALESCE(v_inv.paid_amount, 0), 2);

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

  IF v_paid >= v_tot THEN
    v_next_status := 'paid';
  ELSIF p_due_date IS NOT NULL
    AND v_next_due_status NOT IN ('missing', 'unknown')
    AND p_due_date < CURRENT_DATE THEN
    v_next_status := 'overdue';
  ELSIF v_paid > 0 THEN
    v_next_status := 'partially_paid';
  ELSE
    v_next_status := 'unpaid';
  END IF;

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
      updated_at = now()
  WHERE id = p_invoice_id
  RETURNING * INTO v_updated;

  RETURN to_jsonb(v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_invoice(p_invoice_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
  v_updated public.invoices%ROWTYPE;
BEGIN
  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_inv.business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RETURN to_jsonb(v_inv);
  END IF;

  IF COALESCE(v_inv.paid_amount, 0) > 0
     OR EXISTS (
       SELECT 1 FROM public.payment_allocations pa
       JOIN public.payments p ON p.id = pa.payment_id
       WHERE pa.invoice_id = p_invoice_id AND NOT COALESCE(p.is_cancelled, false)
     )
     OR EXISTS (
       SELECT 1 FROM public.payments p
       WHERE p.invoice_id = p_invoice_id AND NOT COALESCE(p.is_cancelled, false)
     ) THEN
    RAISE EXCEPTION 'Cannot cancel an invoice with existing recorded payments. Reverse payments first.';
  END IF;

  UPDATE public.invoices
  SET status = 'cancelled',
      updated_at = now()
  WHERE id = p_invoice_id
  RETURNING * INTO v_updated;

  RETURN to_jsonb(v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.import_invoices_batch(
  p_business_id UUID,
  p_batch_id UUID DEFAULT NULL,
  p_source TEXT DEFAULT 'csv',
  p_duplicate_strategy TEXT DEFAULT 'skip',
  p_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_source TEXT;
  v_strategy TEXT;
  v_batch_business_id UUID;
  v_row JSONB;
  v_customer_id UUID;
  v_cust_business_id UUID;
  v_invoice_number TEXT;
  v_invoice_date DATE;
  v_due_date DATE;
  v_raw_sub NUMERIC;
  v_raw_disc NUMERIC;
  v_raw_tax NUMERIC;
  v_raw_tot NUMERIC;
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_desc TEXT;
  v_notes TEXT;
  v_external_id TEXT;
  v_existing public.invoices%ROWTYPE;
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_next_status TEXT;
  v_paid NUMERIC(14,2);
  v_successful INTEGER := 0;
  v_skipped INTEGER := 0;
  v_duplicate INTEGER := 0;
  v_counter INTEGER := 0;
  v_prefix TEXT := 'INV-';
  v_min_next INTEGER;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  v_source := lower(COALESCE(NULLIF(TRIM(p_source), ''), 'csv'));
  IF NOT public.is_service_role_request() AND v_source IN ('tally', 'tally_agent') THEN
    RAISE EXCEPTION 'Permission denied: Tally source requires server-side integration context';
  END IF;

  v_strategy := lower(COALESCE(NULLIF(TRIM(p_duplicate_strategy), ''), 'skip'));
  IF v_strategy NOT IN ('skip', 'update', 'create_new') THEN
    RAISE EXCEPTION 'Invalid duplicate strategy: %', v_strategy;
  END IF;

  IF p_batch_id IS NOT NULL THEN
    SELECT business_id INTO v_batch_business_id
    FROM public.import_batches
    WHERE id = p_batch_id;

    IF NOT FOUND OR v_batch_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Import batch % does not belong to business %', p_batch_id, p_business_id;
    END IF;
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_rows must be a JSON array';
  END IF;

  -- Lock business_settings to coordinate counter monotonicity safely
  SELECT COALESCE(NULLIF(TRIM(invoice_prefix), ''), 'INV-') INTO v_prefix
  FROM public.business_settings
  WHERE business_id = p_business_id
  FOR UPDATE;

  FOR v_row IN SELECT value FROM jsonb_array_elements(p_rows) AS value
  LOOP
    v_counter := v_counter + 1;
    IF v_row IS NULL OR jsonb_typeof(v_row) <> 'object' THEN
      RAISE EXCEPTION 'Row % must be a valid JSON object', v_counter;
    END IF;

    BEGIN
      v_customer_id := NULLIF(TRIM(v_row->>'customer_id'), '')::UUID;
      v_invoice_date := NULLIF(TRIM(v_row->>'invoice_date'), '')::DATE;
      v_due_date := NULLIF(TRIM(v_row->>'due_date'), '')::DATE;
      v_raw_sub := NULLIF(TRIM(v_row->>'subtotal'), '')::NUMERIC;
      v_raw_disc := COALESCE(NULLIF(TRIM(v_row->>'discount'), '')::NUMERIC, 0);
      v_raw_tax := COALESCE(NULLIF(TRIM(v_row->>'tax_amount'), '')::NUMERIC, 0);
      v_raw_tot := NULLIF(TRIM(v_row->>'total_amount'), '')::NUMERIC;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR data_exception THEN
      RAISE EXCEPTION 'Invalid field format at import row %', v_counter;
    END;

    v_invoice_number := NULLIF(TRIM(v_row->>'invoice_number'), '');
    v_desc := COALESCE(NULLIF(TRIM(v_row->>'description'), ''), 'Imported invoice');
    v_notes := NULLIF(TRIM(v_row->>'notes'), '');
    v_external_id := NULLIF(TRIM(v_row->>'external_id'), '');

    IF v_customer_id IS NULL OR v_invoice_number IS NULL OR v_invoice_date IS NULL OR v_due_date IS NULL THEN
      RAISE EXCEPTION 'Missing required invoice fields at import row %', v_counter;
    END IF;
    IF v_due_date < v_invoice_date THEN
      RAISE EXCEPTION 'Due date cannot precede invoice date for invoice %', v_invoice_number;
    END IF;

    SELECT business_id INTO v_cust_business_id
    FROM public.customers
    WHERE id = v_customer_id;

    IF NOT FOUND OR v_cust_business_id <> p_business_id THEN
      RAISE EXCEPTION 'Customer does not belong to business for invoice %', v_invoice_number;
    END IF;

    IF v_raw_tot IS NULL
       OR v_raw_tot = 'NaN'::numeric OR v_raw_tot = 'Infinity'::numeric OR v_raw_tot = '-Infinity'::numeric
       OR v_raw_disc = 'NaN'::numeric OR v_raw_disc = 'Infinity'::numeric OR v_raw_disc = '-Infinity'::numeric
       OR v_raw_tax = 'NaN'::numeric OR v_raw_tax = 'Infinity'::numeric OR v_raw_tax = '-Infinity'::numeric
       OR (v_raw_sub IS NOT NULL AND (v_raw_sub = 'NaN'::numeric OR v_raw_sub = 'Infinity'::numeric OR v_raw_sub = '-Infinity'::numeric)) THEN
      RAISE EXCEPTION 'Non-finite numeric value for invoice %', v_invoice_number;
    END IF;

    IF v_raw_tot <= 0 OR v_raw_disc < 0 OR v_raw_tax < 0 THEN
      RAISE EXCEPTION 'Invalid negative or zero invoice amount for invoice %', v_invoice_number;
    END IF;
    IF v_raw_tot > 999999999999.99 OR v_raw_disc > 999999999999.99 OR v_raw_tax > 999999999999.99 THEN
      RAISE EXCEPTION 'Invoice amount exceeds maximum precision for invoice %', v_invoice_number;
    END IF;

    v_tot := ROUND(v_raw_tot, 2);
    v_disc := ROUND(v_raw_disc, 2);
    v_tax := ROUND(v_raw_tax, 2);

    IF v_raw_sub IS NULL THEN
      IF (v_tot - v_tax + v_disc) < 0 THEN
        RAISE EXCEPTION 'Tax amount (%) exceeds total (%) plus discount (%) for invoice %', v_tax, v_tot, v_disc, v_invoice_number;
      END IF;
      IF (v_tot::numeric - v_tax::numeric + v_disc::numeric) > 999999999999.99 THEN
        RAISE EXCEPTION 'Derived subtotal exceeds maximum precision for invoice %', v_invoice_number;
      END IF;
      v_sub := ROUND(v_tot - v_tax + v_disc, 2);
    ELSE
      IF v_raw_sub < 0 OR v_raw_sub > 999999999999.99 THEN
        RAISE EXCEPTION 'Invalid subtotal for invoice %', v_invoice_number;
      END IF;
      v_sub := ROUND(v_raw_sub, 2);
    END IF;

    IF v_disc > v_sub THEN
      RAISE EXCEPTION 'Discount (%) cannot exceed subtotal (%) for invoice %', v_disc, v_sub, v_invoice_number;
    END IF;

    IF ABS(ROUND(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
      RAISE EXCEPTION 'Financial mismatch on invoice %: subtotal (%) - discount (%) + tax (%) != total (%)',
        v_invoice_number, v_sub, v_disc, v_tax, v_tot;
    END IF;

    SELECT * INTO v_existing
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_invoice_number)
      AND status <> 'cancelled'
    FOR UPDATE;

    IF FOUND THEN
      v_duplicate := v_duplicate + 1;
      IF v_strategy = 'skip' THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      ELSIF v_strategy = 'create_new' THEN
        RAISE EXCEPTION 'Duplicate invoice numbers cannot be created twice in the same business (%)', v_invoice_number;
      END IF;

      v_paid := ROUND(COALESCE(v_existing.paid_amount, 0), 2);
      IF v_tot < v_paid THEN
        RAISE EXCEPTION 'Cannot update % total (%) below already paid amount (%)', v_invoice_number, v_tot, v_paid;
      END IF;

      IF v_due_date IS DISTINCT FROM v_existing.due_date THEN
        v_next_due_status := CASE WHEN v_due_date IS NOT NULL THEN 'actual' ELSE 'missing' END;
        v_next_due_source := CASE WHEN v_due_date IS NOT NULL THEN 'manual' ELSE 'missing' END;
      ELSE
        v_next_due_status := v_existing.due_date_status;
        v_next_due_source := v_existing.due_date_source;
      END IF;

      IF v_paid >= v_tot THEN
        v_next_status := 'paid';
      ELSIF v_due_date IS NOT NULL
        AND v_next_due_status NOT IN ('missing', 'unknown')
        AND v_due_date < CURRENT_DATE THEN
        v_next_status := 'overdue';
      ELSIF v_paid > 0 THEN
        v_next_status := 'partially_paid';
      ELSE
        v_next_status := 'unpaid';
      END IF;

      UPDATE public.invoices
      SET customer_id = v_customer_id,
          invoice_date = v_invoice_date,
          due_date = v_due_date,
          description = v_desc,
          subtotal = v_sub,
          discount = v_disc,
          tax_amount = v_tax,
          total_amount = v_tot,
          notes = v_notes,
          status = v_next_status,
          due_date_status = v_next_due_status,
          due_date_source = v_next_due_source,
          updated_at = now()
      WHERE id = v_existing.id;

      v_successful := v_successful + 1;
    ELSE
      v_next_status := CASE WHEN v_due_date < CURRENT_DATE THEN 'overdue' ELSE 'unpaid' END;

      INSERT INTO public.invoices (
        business_id,
        customer_id,
        invoice_number,
        invoice_date,
        due_date,
        description,
        subtotal,
        discount,
        tax_amount,
        total_amount,
        paid_amount,
        status,
        notes,
        source,
        external_id,
        import_batch_id
      )
      VALUES (
        p_business_id,
        v_customer_id,
        v_invoice_number,
        v_invoice_date,
        v_due_date,
        v_desc,
        v_sub,
        v_disc,
        v_tax,
        v_tot,
        0.00,
        v_next_status,
        v_notes,
        v_source,
        v_external_id,
        p_batch_id
      );

      v_successful := v_successful + 1;
    END IF;
  END LOOP;

  IF v_prefix IS NOT NULL THEN
    v_min_next := private.compute_next_invoice_number(p_business_id, v_prefix);
    UPDATE public.business_settings
    SET next_invoice_number = GREATEST(COALESCE(next_invoice_number, 1001), v_min_next),
        updated_at = now()
    WHERE business_id = p_business_id;
  END IF;

  RETURN jsonb_build_object(
    'successful_count', v_successful,
    'skipped_count', v_skipped,
    'duplicate_count', v_duplicate
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. Function Privilege Matrix (Strict LEAST PRIVILEGE)
-- ----------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.compute_next_invoice_number(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.initialize_business_settings_on_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_invoice_financial_integrity() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.ensure_business_settings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_business_settings(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.create_invoice_with_items(uuid, uuid, text, date, date, numeric, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_invoice_with_items(uuid, uuid, text, date, date, numeric, text, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_invoice_details(uuid, date, numeric, numeric, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_invoice_details(uuid, date, numeric, numeric, numeric, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.cancel_invoice(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_invoice(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.import_invoices_batch(uuid, uuid, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_invoices_batch(uuid, uuid, text, text, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.seed_demo_business_data(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seed_demo_business_data(uuid) TO authenticated, service_role;
