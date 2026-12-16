-- ============================================================================
-- RecoverFlow Core RLS & SECURITY DEFINER Hardening Migration
-- Addresses core authorization weaknesses observed in `baseline_schema.sql.txt`:
--   1. `business_members` privilege escalation (`user_id = auth.uid()` self-join
--      into arbitrary businesses, plus `viewer`/`member` update/delete rights).
--   2. `viewer` write bypass via legacy `is_business_member()` `*_all` policies
--      on `business_settings`, `customers`, `invoices`, `invoice_items`,
--      `payments`, and `follow_ups`.
--   3. Missing `SET search_path`, `cancelled` invoice guard, and `viewer`/`anon`
--      blocks in legacy `SECURITY DEFINER` RPCs (`record_invoice_payment`,
--      `reverse_invoice_payment`, `seed_demo_business_data`).
--
-- Preserves all intended application workflows:
--   - `Onboarding.tsx`: owner inserts `businesses` row, then self-inserts initial
--     `business_members` (`role = 'owner'`) row, then inserts `business_settings`.
--   - `Invoices.tsx`: `member`/`admin`/`owner` can increment `next_invoice_number`
--     in `business_settings` when issuing invoices without gaining permission to
--     modify GST rates, invoice prefixes, or reminder templates.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Fix `business_members` Privilege Escalation & Enforce Owner/Admin Control
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "members_select" ON public.business_members;
CREATE POLICY "members_select" ON public.business_members
  FOR SELECT TO authenticated
  USING ((user_id = auth.uid()) OR public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "members_insert" ON public.business_members;
CREATE POLICY "members_insert" ON public.business_members
  FOR INSERT TO authenticated
  WITH CHECK (
    (
      user_id = auth.uid()
      AND role = 'owner'
      AND EXISTS (
        SELECT 1
        FROM public.businesses b
        WHERE b.id = business_id
          AND b.owner_id = auth.uid()
      )
    )
    OR (
      public.user_is_business_admin(business_id)
      AND (
        role <> 'owner'
        OR EXISTS (
          SELECT 1
          FROM public.businesses b
          WHERE b.id = business_id
            AND b.owner_id = auth.uid()
        )
      )
    )
  );

DROP POLICY IF EXISTS "members_update" ON public.business_members;
CREATE POLICY "members_update" ON public.business_members
  FOR UPDATE TO authenticated
  USING (
    public.user_is_business_admin(business_id)
    AND (
      NOT EXISTS (
        SELECT 1
        FROM public.businesses b
        WHERE b.id = business_id
          AND b.owner_id = business_members.user_id
      )
      OR EXISTS (
        SELECT 1
        FROM public.businesses b
        WHERE b.id = business_id
          AND b.owner_id = auth.uid()
      )
    )
  )
  WITH CHECK (
    public.user_is_business_admin(business_id)
    AND (
      role <> 'owner'
      OR EXISTS (
        SELECT 1
        FROM public.businesses b
        WHERE b.id = business_id
          AND b.owner_id = auth.uid()
      )
    )
  );

DROP POLICY IF EXISTS "members_delete" ON public.business_members;
CREATE POLICY "members_delete" ON public.business_members
  FOR DELETE TO authenticated
  USING (
    public.user_is_business_admin(business_id)
    AND NOT EXISTS (
      SELECT 1
      FROM public.businesses b
      WHERE b.id = business_id
        AND b.owner_id = business_members.user_id
    )
  );

-- ----------------------------------------------------------------------------
-- 2. Harden `business_settings` (Admin Config vs Member Invoice Serial Increment)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "settings_all" ON public.business_settings;
DROP POLICY IF EXISTS "business_settings_select" ON public.business_settings;
CREATE POLICY "business_settings_select" ON public.business_settings
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "business_settings_insert" ON public.business_settings;
CREATE POLICY "business_settings_insert" ON public.business_settings
  FOR INSERT TO authenticated
  WITH CHECK (public.user_is_business_admin(business_id));

-- Allows `member` to increment `next_invoice_number` during invoice creation (`Invoices.tsx`),
-- while trigger `enforce_business_settings_admin_fields` blocks non-admin edits to settings fields.
DROP POLICY IF EXISTS "business_settings_update" ON public.business_settings;
CREATE POLICY "business_settings_update" ON public.business_settings
  FOR UPDATE TO authenticated
  USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "business_settings_delete" ON public.business_settings;
CREATE POLICY "business_settings_delete" ON public.business_settings
  FOR DELETE TO authenticated
  USING (public.user_is_business_admin(business_id));

CREATE OR REPLACE FUNCTION public.enforce_business_settings_admin_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR public.user_is_business_admin(OLD.business_id) THEN
    RETURN NEW;
  END IF;

  IF NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.invoice_prefix IS DISTINCT FROM OLD.invoice_prefix
     OR NEW.default_payment_terms_days IS DISTINCT FROM OLD.default_payment_terms_days
     OR NEW.default_tax_rate IS DISTINCT FROM OLD.default_tax_rate
     OR NEW.whatsapp_template IS DISTINCT FROM OLD.whatsapp_template
     OR NEW.signature_text IS DISTINCT FROM OLD.signature_text THEN
    RAISE EXCEPTION 'Only business owners or admins may modify business settings';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_business_settings_admin_fields ON public.business_settings;
CREATE TRIGGER trg_enforce_business_settings_admin_fields
  BEFORE UPDATE ON public.business_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_business_settings_admin_fields();

-- ----------------------------------------------------------------------------
-- 3. Replace Legacy Core `*_all` Policies (Enforce Viewer Read-Only Access)
-- ----------------------------------------------------------------------------

-- customers
DROP POLICY IF EXISTS "customers_all" ON public.customers;
DROP POLICY IF EXISTS "customers_select" ON public.customers;
CREATE POLICY "customers_select" ON public.customers
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "customers_write" ON public.customers;
CREATE POLICY "customers_write" ON public.customers
  FOR ALL TO authenticated
  USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- invoices
DROP POLICY IF EXISTS "invoices_all" ON public.invoices;
DROP POLICY IF EXISTS "invoices_select" ON public.invoices;
CREATE POLICY "invoices_select" ON public.invoices
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "invoices_write" ON public.invoices;
CREATE POLICY "invoices_write" ON public.invoices
  FOR ALL TO authenticated
  USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- invoice_items
DROP POLICY IF EXISTS "invoice_items_all" ON public.invoice_items;
DROP POLICY IF EXISTS "invoice_items_select" ON public.invoice_items;
CREATE POLICY "invoice_items_select" ON public.invoice_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.invoices inv
      WHERE inv.id = invoice_items.invoice_id
        AND public.user_has_business_access(inv.business_id)
    )
  );

DROP POLICY IF EXISTS "invoice_items_write" ON public.invoice_items;
CREATE POLICY "invoice_items_write" ON public.invoice_items
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.invoices inv
      WHERE inv.id = invoice_items.invoice_id
        AND public.user_can_write_business(inv.business_id)
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.invoices inv
      WHERE inv.id = invoice_items.invoice_id
        AND public.user_can_write_business(inv.business_id)
    )
  );

-- payments
DROP POLICY IF EXISTS "payments_all" ON public.payments;
DROP POLICY IF EXISTS "payments_select" ON public.payments;
CREATE POLICY "payments_select" ON public.payments
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "payments_write" ON public.payments;
CREATE POLICY "payments_write" ON public.payments
  FOR ALL TO authenticated
  USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- follow_ups
DROP POLICY IF EXISTS "follow_ups_all" ON public.follow_ups;
DROP POLICY IF EXISTS "follow_ups_select" ON public.follow_ups;
CREATE POLICY "follow_ups_select" ON public.follow_ups
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "follow_ups_write" ON public.follow_ups;
CREATE POLICY "follow_ups_write" ON public.follow_ups
  FOR ALL TO authenticated
  USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- Restrict pairing code metadata visibility strictly to business owners/admins
DROP POLICY IF EXISTS "tally_pairing_codes_select" ON public.tally_pairing_codes;
CREATE POLICY "tally_pairing_codes_select" ON public.tally_pairing_codes
  FOR SELECT TO authenticated
  USING (public.user_is_business_admin(business_id));

-- ----------------------------------------------------------------------------
-- 4. Harden Legacy SECURITY DEFINER RPCs (search_path + role & balance guards)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_business_member(check_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.user_has_business_access(check_business_id);
$$;

CREATE OR REPLACE FUNCTION public.record_invoice_payment(
  p_invoice_id uuid,
  p_amount numeric,
  p_payment_date date,
  p_payment_method text,
  p_transaction_reference text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice RECORD;
  v_amt NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_payment_id UUID;
BEGIN
  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_invoice.business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment against a cancelled invoice';
  END IF;

  v_amt := ROUND(p_amount, 2);
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF ROUND(v_invoice.paid_amount + v_amt, 2) > v_invoice.total_amount THEN
    RAISE EXCEPTION 'Payment of ₹% exceeds remaining balance of ₹%',
      v_amt, ROUND(v_invoice.total_amount - v_invoice.paid_amount, 2);
  END IF;

  v_new_paid := ROUND(v_invoice.paid_amount + v_amt, 2);
  IF v_new_paid >= v_invoice.total_amount THEN
    v_new_status := 'paid';
  ELSIF v_invoice.due_date IS NOT NULL
    AND v_invoice.due_date_status NOT IN ('missing', 'unknown')
    AND v_invoice.due_date < CURRENT_DATE THEN
    v_new_status := 'overdue';
  ELSE
    v_new_status := 'partially_paid';
  END IF;

  PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);

  INSERT INTO public.payments (
    business_id,
    customer_id,
    invoice_id,
    amount,
    unallocated_amount,
    payment_date,
    payment_method,
    transaction_reference,
    notes,
    source
  ) VALUES (
    v_invoice.business_id,
    v_invoice.customer_id,
    v_invoice.id,
    v_amt,
    0,
    p_payment_date,
    p_payment_method,
    p_transaction_reference,
    p_notes,
    'manual'
  ) RETURNING id INTO v_payment_id;

  INSERT INTO public.payment_allocations (
    business_id,
    payment_id,
    invoice_id,
    allocated_amount,
    source
  ) VALUES (
    v_invoice.business_id,
    v_payment_id,
    v_invoice.id,
    v_amt,
    'manual'
  );

  UPDATE public.invoices
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = NOW()
  WHERE id = v_invoice.id;

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment RECORD;
  v_invoice RECORD;
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;

  IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_payment.business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_payment.invoice_id IS NULL THEN
    RAISE EXCEPTION 'Use reverse_payment_with_allocations for unallocated or multi-invoice payments';
  END IF;

  SELECT * INTO v_invoice FROM public.invoices WHERE id = v_payment.invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Linked invoice not found';
  END IF;

  v_new_paid := GREATEST(0.00, ROUND(v_invoice.paid_amount - v_payment.amount, 2));

  IF v_invoice.status = 'cancelled' THEN
    v_new_status := 'cancelled';
  ELSIF v_new_paid >= v_invoice.total_amount THEN
    v_new_status := 'paid';
  ELSIF v_invoice.due_date IS NOT NULL
    AND v_invoice.due_date_status NOT IN ('missing', 'unknown')
    AND v_invoice.due_date < CURRENT_DATE THEN
    v_new_status := 'overdue';
  ELSIF v_new_paid > 0 THEN
    v_new_status := 'partially_paid';
  ELSE
    v_new_status := 'unpaid';
  END IF;

  PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);

  UPDATE public.invoices
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = NOW()
  WHERE id = v_invoice.id;

  DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
  DELETE FROM public.payments WHERE id = p_payment_id;

  RETURN jsonb_build_object(
    'reversed_payment_id', p_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.seed_demo_business_data(p_business_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c1_id UUID;
  c2_id UUID;
  c3_id UUID;
  c4_id UUID;
  inv1_id UUID;
  inv2_id UUID;
  inv3_id UUID;
  inv4_id UUID;
  inv5_id UUID;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
  VALUES (p_business_id, 'Rajesh Sharma', 'Sharma Electricals & Hardware', '9820123456', 'rajesh@sharmaelect.in', 'Shop 14, APMC Market, Vashi, Navi Mumbai, MH 400703', '27AABCS1429B1Z8', 250000.00, 30)
  RETURNING id INTO c1_id;

  INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
  VALUES (p_business_id, 'Vikram Mehta', 'Mehta Spares & Tools', '9811234567', 'sales@mehtatools.com', 'Plot 88, Okhla Industrial Area Phase 2, New Delhi 110020', '07AACCM9210K1ZZ', 150000.00, 15)
  RETURNING id INTO c2_id;

  INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
  VALUES (p_business_id, 'Anita Patel', 'Patel Polymers & Packaging', '9879123456', 'anita.patel@patelpoly.co.in', 'GIDC Estate, Phase 3, Vatva, Ahmedabad, GJ 382445', '24AAACP4920E1ZP', 300000.00, 45)
  RETURNING id INTO c3_id;

  INSERT INTO public.customers (business_id, name, company_name, phone, email, billing_address, gstin, credit_limit, payment_terms_days)
  VALUES (p_business_id, 'Suresh Reddy', 'Sri Balaji Agro Enterprises', '9440123456', 'suresh@balajiagro.in', 'Door 4-12, Main Road, Guntur, AP 522001', '37AABCS7712M1Z4', 100000.00, 30)
  RETURNING id INTO c4_id;

  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c1_id, 'INV-1001', CURRENT_DATE - INTERVAL '65 days', CURRENT_DATE - INTERVAL '35 days', 'Supply of Industrial Copper Wires & PVC Conduits', 120000.00, 0.00, 21600.00, 141600.00, 0.00, 'overdue', 'Order ref #PO-9921')
  RETURNING id INTO inv1_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv1_id, 'Heavy Duty Copper Cables 4 sq mm (100m roll)', 20, 4000.00, 18.00, 80000.00),
         (inv1_id, 'Rigid PVC Electrical Conduits 25mm', 400, 100.00, 18.00, 40000.00);

  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c2_id, 'INV-1002', CURRENT_DATE - INTERVAL '30 days', CURRENT_DATE - INTERVAL '15 days', 'Precision Carbide Cutting Tools batch #44', 75000.00, 5000.00, 12600.00, 82600.00, 30000.00, 'overdue', 'Customer promised balance by end of week')
  RETURNING id INTO inv2_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv2_id, 'Carbide End Mills 10mm (Pack of 5)', 15, 5000.00, 18.00, 75000.00);

  INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, payment_date, payment_method, transaction_reference, notes)
  VALUES (p_business_id, c2_id, inv2_id, 30000.00, CURRENT_DATE - INTERVAL '10 days', 'UPI', 'UPI/319208472910', 'First installment via PhonePe');

  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c3_id, 'INV-1003', CURRENT_DATE - INTERVAL '25 days', CURRENT_DATE + INTERVAL '5 days', 'HDPE Granules Grade B & Masterbatch', 180000.00, 0.00, 32400.00, 212400.00, 0.00, 'unpaid', 'Dispatched via VRL Logistics')
  RETURNING id INTO inv3_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv3_id, 'Virgin HDPE Blow Molding Granules (MT)', 2, 90000.00, 18.00, 180000.00);

  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c4_id, 'INV-1004', CURRENT_DATE - INTERVAL '40 days', CURRENT_DATE - INTERVAL '10 days', 'Agricultural Drip Irrigation Piping System', 50000.00, 2000.00, 8640.00, 56640.00, 56640.00, 'paid', 'Settled in full on delivery')
  RETURNING id INTO inv4_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv4_id, '16mm Inline Drip Laterals (500m)', 8, 6250.00, 18.00, 50000.00);

  INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, payment_date, payment_method, transaction_reference, notes)
  VALUES (p_business_id, c4_id, inv4_id, 56640.00, CURRENT_DATE - INTERVAL '8 days', 'Bank Transfer', 'NEFT-HDFC000129-9941', 'Full payment received into Current A/c');

  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c1_id, 'INV-1005', CURRENT_DATE - INTERVAL '15 days', CURRENT_DATE, 'Modular Switches & Distribution Boards', 64000.00, 0.00, 11520.00, 75520.00, 0.00, 'unpaid', 'Consignment delivered')
  RETURNING id INTO inv5_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv5_id, '16A Modular Switch Set', 160, 400.00, 18.00, 64000.00);

  INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
  VALUES (
    p_business_id, c1_id, inv1_id, CURRENT_DATE - INTERVAL '2 days', 'whatsapp',
    'Hello Rajesh Sharma, friendly reminder regarding invoice INV-1001 for ₹1,41,600.00. Overdue by 33 days.',
    'Rajesh mentioned accountant was out of town, promised payment by Thursday.', 'promised_payment', CURRENT_DATE + INTERVAL '2 days'
  );

  INSERT INTO public.follow_ups (business_id, customer_id, invoice_id, reminder_date, reminder_type, message_content, response_notes, status, next_follow_up_date)
  VALUES (
    p_business_id, c2_id, inv2_id, CURRENT_DATE - INTERVAL '4 days', 'call',
    'Follow up call regarding remaining balance on INV-1002 (₹52,600.00).',
    'Owner confirmed ₹30k paid, balance of ₹52.6k will be cleared this week.', 'promised_payment', CURRENT_DATE + INTERVAL '3 days'
  );

  UPDATE public.business_settings
  SET next_invoice_number = 1006
  WHERE business_id = p_business_id;
END;
$$;

-- Restrict legacy core RPCs from anonymous invocation
REVOKE ALL ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reverse_invoice_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_invoice_payment(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.seed_demo_business_data(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seed_demo_business_data(uuid) TO authenticated, service_role;
