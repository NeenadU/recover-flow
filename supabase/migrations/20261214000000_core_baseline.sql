-- ============================================================================
-- RecoverFlow Core Pre-Tally Baseline Migration (Staging / Empty DB Only)
-- Source reference: baseline_schema.sql.txt (production dump), stripped of all
-- Data Portability (Excel/CSV) and TallyPrime objects introduced in Migration 1
-- (`20261215000001`) and Migration 2 (`20261215000002`).
--
-- RECONSTRUCTED / INFERRED DETAILS DOCUMENTED BELOW:
--   1. Platform prerequisites: Requires Supabase-managed `auth.users`,
--      `auth.uid()`, and `extensions` schema (`pgcrypto` enabled below).
--   2. `public.payments.invoice_id` is defined `NOT NULL` here to match the
--      original pre-Tally 1-to-1 invoice-payment schema (`src/types/database.ts`
--      & Migration 1 lines 96-108 `ALTER COLUMN invoice_id DROP NOT NULL`). In
--      `baseline_schema.sql.txt` (line 1013) this column was already nullable
--      because an earlier partial Migration 1 run altered it on Production.
--   3. Tally/portability columns on `customers`, `invoices`, and `payments`
--      observed in `baseline_schema.sql.txt` are intentionally omitted so
--      Migration 1 adds them cleanly via `ADD COLUMN IF NOT EXISTS`.
--   4. `invoices_business_id_invoice_number_key` UNIQUE(business_id, invoice_number)
--      is included as observed in `baseline_schema.sql.txt` (line 1255); its
--      pre-Tally origin cannot be verified independently from the dump.
--   5. Mojibake `'Γé╣'` observed in `baseline_schema.sql.txt` lines 280/704/712
--      has been restored to `'₹'` (`record_invoice_payment`, `seed_demo_business_data`).
--   6. No triggers existed in `public` in `baseline_schema.sql.txt`; any `auth`
--      schema triggers were outside the `--schema=public` export.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Empty-Database Safety Guard (Prevents Accidental Execution on Production)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.businesses') IS NOT NULL
     OR to_regclass('public.customers') IS NOT NULL
     OR to_regclass('public.invoices') IS NOT NULL
     OR to_regclass('public.payments') IS NOT NULL THEN
    RAISE EXCEPTION
      'ABORT: 20261214000000_core_baseline.sql is strictly for empty staging/local databases and must NOT run on an existing or production database.';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Required Extensions
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 2. Nine Original Pre-Tally Core Tables
-- ----------------------------------------------------------------------------

CREATE TABLE public.profiles (
  id uuid NOT NULL,
  first_name text,
  last_name text,
  email text,
  phone text,
  avatar_url text,
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE
);

CREATE TABLE public.businesses (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  name text NOT NULL,
  owner_id uuid NOT NULL,
  business_type text,
  phone text,
  email text,
  address text,
  gstin text,
  currency text DEFAULT 'INR'::text,
  financial_year_start date DEFAULT '2024-04-01'::date,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT businesses_pkey PRIMARY KEY (id),
  CONSTRAINT businesses_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE CASCADE
);

CREATE TABLE public.business_members (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text DEFAULT 'owner'::text,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT business_members_pkey PRIMARY KEY (id),
  CONSTRAINT business_members_business_id_user_id_key UNIQUE (business_id, user_id),
  CONSTRAINT business_members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text, 'viewer'::text]))),
  CONSTRAINT business_members_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE,
  CONSTRAINT business_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);

CREATE TABLE public.business_settings (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  invoice_prefix text DEFAULT 'INV-'::text,
  next_invoice_number integer DEFAULT 1001,
  default_payment_terms_days integer DEFAULT 30,
  default_tax_rate numeric(5,2) DEFAULT 18.00,
  whatsapp_template text DEFAULT 'Hello {customer_name},

This is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.

The outstanding amount is {amount}, and the due date was {due_date}.

Kindly let us know when we can expect the payment.

Thank you,
{business_name}'::text,
  signature_text text DEFAULT 'Thank you for your business!'::text,
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT business_settings_pkey PRIMARY KEY (id),
  CONSTRAINT business_settings_business_id_key UNIQUE (business_id),
  CONSTRAINT business_settings_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE
);

CREATE TABLE public.customers (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  name text NOT NULL,
  company_name text,
  phone text NOT NULL,
  email text,
  billing_address text,
  gstin text,
  credit_limit numeric(14,2) DEFAULT 0,
  payment_terms_days integer DEFAULT 30,
  notes text,
  is_active boolean DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT customers_pkey PRIMARY KEY (id),
  CONSTRAINT customers_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE
);

CREATE TABLE public.invoices (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  invoice_number text NOT NULL,
  invoice_date date DEFAULT CURRENT_DATE NOT NULL,
  due_date date NOT NULL,
  description text,
  subtotal numeric(14,2) DEFAULT 0.00 NOT NULL,
  discount numeric(14,2) DEFAULT 0.00 NOT NULL,
  tax_amount numeric(14,2) DEFAULT 0.00 NOT NULL,
  total_amount numeric(14,2) DEFAULT 0.00 NOT NULL,
  paid_amount numeric(14,2) DEFAULT 0.00 NOT NULL,
  status text DEFAULT 'unpaid'::text NOT NULL,
  notes text,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT invoices_pkey PRIMARY KEY (id),
  CONSTRAINT invoices_business_id_invoice_number_key UNIQUE (business_id, invoice_number),
  CONSTRAINT invoices_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'unpaid'::text, 'partially_paid'::text, 'paid'::text, 'overdue'::text, 'cancelled'::text]))),
  CONSTRAINT invoices_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE,
  CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT
);

CREATE TABLE public.invoice_items (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  invoice_id uuid NOT NULL,
  description text NOT NULL,
  quantity numeric(10,2) DEFAULT 1.00 NOT NULL,
  unit_price numeric(14,2) DEFAULT 0.00 NOT NULL,
  tax_rate numeric(5,2) DEFAULT 0.00 NOT NULL,
  amount numeric(14,2) DEFAULT 0.00 NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT invoice_items_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_items_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE
);

-- Reconstructed pre-Tally state: `invoice_id` starts NOT NULL; Migration 1 safely drops NOT NULL.
CREATE TABLE public.payments (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  amount numeric(14,2) NOT NULL,
  payment_date date DEFAULT CURRENT_DATE NOT NULL,
  payment_method text DEFAULT 'UPI'::text NOT NULL,
  transaction_reference text,
  notes text,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT payments_pkey PRIMARY KEY (id),
  CONSTRAINT payments_amount_check CHECK ((amount > (0)::numeric)),
  CONSTRAINT payments_payment_method_check CHECK ((payment_method = ANY (ARRAY['Cash'::text, 'UPI'::text, 'Bank Transfer'::text, 'Cheque'::text, 'Other'::text]))),
  CONSTRAINT payments_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE,
  CONSTRAINT payments_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT,
  CONSTRAINT payments_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE RESTRICT
);

CREATE TABLE public.follow_ups (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  invoice_id uuid,
  reminder_date timestamp with time zone DEFAULT now() NOT NULL,
  reminder_type text DEFAULT 'whatsapp'::text NOT NULL,
  message_content text,
  response_notes text,
  status text DEFAULT 'sent'::text NOT NULL,
  next_follow_up_date date,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT follow_ups_pkey PRIMARY KEY (id),
  CONSTRAINT follow_ups_reminder_type_check CHECK ((reminder_type = ANY (ARRAY['whatsapp'::text, 'call'::text, 'email'::text, 'sms'::text, 'in_person'::text]))),
  CONSTRAINT follow_ups_status_check CHECK ((status = ANY (ARRAY['sent'::text, 'promised_payment'::text, 'disputed'::text, 'no_answer'::text, 'completed'::text]))),
  CONSTRAINT follow_ups_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE,
  CONSTRAINT follow_ups_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE,
  CONSTRAINT follow_ups_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE
);

-- ----------------------------------------------------------------------------
-- 3. Four Original Pre-Tally Core Functions
-- ----------------------------------------------------------------------------

CREATE FUNCTION public.is_business_member(check_business_id uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.business_members
    WHERE business_id = check_business_id
      AND user_id = auth.uid()
  ) OR EXISTS (
    SELECT 1 FROM public.businesses
    WHERE id = check_business_id
      AND owner_id = auth.uid()
  );
$$;

CREATE FUNCTION public.record_invoice_payment(
  p_invoice_id uuid,
  p_amount numeric,
  p_payment_date date,
  p_payment_method text,
  p_transaction_reference text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_invoice RECORD;
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_payment_id UUID;
BEGIN
  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF NOT public.is_business_member(v_invoice.business_id) THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF (v_invoice.paid_amount + p_amount) > v_invoice.total_amount THEN
    RAISE EXCEPTION 'Payment of ₹% exceeds remaining balance of ₹%',
      p_amount, (v_invoice.total_amount - v_invoice.paid_amount);
  END IF;

  v_new_paid := v_invoice.paid_amount + p_amount;
  IF v_new_paid >= v_invoice.total_amount THEN
    v_new_status := 'paid';
  ELSE
    v_new_status := 'partially_paid';
  END IF;

  INSERT INTO public.payments (
    business_id, customer_id, invoice_id, amount, payment_date, payment_method, transaction_reference, notes
  ) VALUES (
    v_invoice.business_id, v_invoice.customer_id, v_invoice.id, p_amount, p_payment_date, p_payment_method, p_transaction_reference, p_notes
  ) RETURNING id INTO v_payment_id;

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

CREATE FUNCTION public.reverse_invoice_payment(p_payment_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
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

  IF NOT public.is_business_member(v_payment.business_id) THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  SELECT * INTO v_invoice FROM public.invoices WHERE id = v_payment.invoice_id FOR UPDATE;

  v_new_paid := GREATEST(0.00, v_invoice.paid_amount - v_payment.amount);

  IF v_new_paid = 0 THEN
    IF v_invoice.due_date < CURRENT_DATE THEN
      v_new_status := 'overdue';
    ELSE
      v_new_status := 'unpaid';
    END IF;
  ELSE
    IF v_new_paid < v_invoice.total_amount THEN
      IF v_invoice.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSE
        v_new_status := 'partially_paid';
      END IF;
    ELSE
      v_new_status := 'paid';
    END IF;
  END IF;

  UPDATE public.invoices
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = NOW()
  WHERE id = v_invoice.id;

  DELETE FROM public.payments WHERE id = p_payment_id;

  RETURN jsonb_build_object(
    'reversed_payment_id', p_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

CREATE FUNCTION public.seed_demo_business_data(p_business_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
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
  IF NOT public.is_business_member(p_business_id) THEN
    RAISE EXCEPTION 'Access denied';
  END IF;

  -- Create Customers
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

  -- Invoice 1: overdue (Sharma Electricals)
  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c1_id, 'INV-1001', CURRENT_DATE - INTERVAL '65 days', CURRENT_DATE - INTERVAL '35 days', 'Supply of Industrial Copper Wires & PVC Conduits', 120000.00, 0.00, 21600.00, 141600.00, 0.00, 'overdue', 'Order ref #PO-9921')
  RETURNING id INTO inv1_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv1_id, 'Heavy Duty Copper Cables 4 sq mm (100m roll)', 20, 4000.00, 18.00, 80000.00),
         (inv1_id, 'Rigid PVC Electrical Conduits 25mm', 400, 100.00, 18.00, 40000.00);

  -- Invoice 2: overdue, partially paid (Mehta Spares)
  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c2_id, 'INV-1002', CURRENT_DATE - INTERVAL '30 days', CURRENT_DATE - INTERVAL '15 days', 'Precision Carbide Cutting Tools batch #44', 75000.00, 5000.00, 12600.00, 82600.00, 30000.00, 'overdue', 'Customer promised balance by end of week')
  RETURNING id INTO inv2_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv2_id, 'Carbide End Mills 10mm (Pack of 5)', 15, 5000.00, 18.00, 75000.00);

  INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, payment_date, payment_method, transaction_reference, notes)
  VALUES (p_business_id, c2_id, inv2_id, 30000.00, CURRENT_DATE - INTERVAL '10 days', 'UPI', 'UPI/319208472910', 'First installment via PhonePe');

  -- Invoice 3: Due in 5 days (Patel Polymers)
  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c3_id, 'INV-1003', CURRENT_DATE - INTERVAL '25 days', CURRENT_DATE + INTERVAL '5 days', 'HDPE Granules Grade B & Masterbatch', 180000.00, 0.00, 32400.00, 212400.00, 0.00, 'unpaid', 'Dispatched via VRL Logistics')
  RETURNING id INTO inv3_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv3_id, 'Virgin HDPE Blow Molding Granules (MT)', 2, 90000.00, 18.00, 180000.00);

  -- Invoice 4: Fully paid (Suresh Reddy)
  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c4_id, 'INV-1004', CURRENT_DATE - INTERVAL '40 days', CURRENT_DATE - INTERVAL '10 days', 'Agricultural Drip Irrigation Piping System', 50000.00, 2000.00, 8640.00, 56640.00, 56640.00, 'paid', 'Settled in full on delivery')
  RETURNING id INTO inv4_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv4_id, '16mm Inline Drip Laterals (500m)', 8, 6250.00, 18.00, 50000.00);

  INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, payment_date, payment_method, transaction_reference, notes)
  VALUES (p_business_id, c4_id, inv4_id, 56640.00, CURRENT_DATE - INTERVAL '8 days', 'Bank Transfer', 'NEFT-HDFC000129-9941', 'Full payment received into Current A/c');

  -- Invoice 5: Due Today (Sharma Electricals)
  INSERT INTO public.invoices (business_id, customer_id, invoice_number, invoice_date, due_date, description, subtotal, discount, tax_amount, total_amount, paid_amount, status, notes)
  VALUES (p_business_id, c1_id, 'INV-1005', CURRENT_DATE - INTERVAL '15 days', CURRENT_DATE, 'Modular Switches & Distribution Boards', 64000.00, 0.00, 11520.00, 75520.00, 0.00, 'unpaid', 'Consignment delivered')
  RETURNING id INTO inv5_id;

  INSERT INTO public.invoice_items (invoice_id, description, quantity, unit_price, tax_rate, amount)
  VALUES (inv5_id, '16A Modular Switch Set', 160, 400.00, 18.00, 64000.00);

  -- Insert sample follow-ups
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

-- ----------------------------------------------------------------------------
-- 4. Original Core Row-Level Security Policies (Pre-Hardening Snapshot)
-- ----------------------------------------------------------------------------
-- Note: Legacy core policies are reproduced faithfully here so Staging tests
-- the exact historical baseline; `20261215000004_core_rls_security_hardening.sql`
-- subsequently tightens member management and viewer read-only permissions.

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY profiles_insert_policy ON public.profiles FOR INSERT TO authenticated WITH CHECK ((auth.uid() = id));
CREATE POLICY profiles_select_policy ON public.profiles FOR SELECT TO authenticated USING ((auth.uid() = id));
CREATE POLICY profiles_update_policy ON public.profiles FOR UPDATE TO authenticated USING ((auth.uid() = id));

ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
CREATE POLICY businesses_delete ON public.businesses FOR DELETE TO authenticated USING ((owner_id = auth.uid()));
CREATE POLICY businesses_insert ON public.businesses FOR INSERT TO authenticated WITH CHECK ((owner_id = auth.uid()));
CREATE POLICY businesses_select ON public.businesses FOR SELECT TO authenticated USING (((owner_id = auth.uid()) OR (id IN ( SELECT business_members.business_id FROM public.business_members WHERE (business_members.user_id = auth.uid())))));
CREATE POLICY businesses_update ON public.businesses FOR UPDATE TO authenticated USING (((owner_id = auth.uid()) OR (id IN ( SELECT business_members.business_id FROM public.business_members WHERE ((business_members.user_id = auth.uid()) AND (business_members.role = ANY (ARRAY['owner'::text, 'admin'::text])))))));

ALTER TABLE public.business_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY members_delete ON public.business_members FOR DELETE TO authenticated USING (public.is_business_member(business_id));
CREATE POLICY members_insert ON public.business_members FOR INSERT TO authenticated WITH CHECK (((user_id = auth.uid()) OR public.is_business_member(business_id)));
CREATE POLICY members_select ON public.business_members FOR SELECT TO authenticated USING (((user_id = auth.uid()) OR public.is_business_member(business_id)));
CREATE POLICY members_update ON public.business_members FOR UPDATE TO authenticated USING (public.is_business_member(business_id));

ALTER TABLE public.business_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY settings_all ON public.business_settings TO authenticated USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
CREATE POLICY customers_all ON public.customers TO authenticated USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
CREATE POLICY invoices_all ON public.invoices TO authenticated USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY invoice_items_all ON public.invoice_items TO authenticated USING ((EXISTS ( SELECT 1 FROM public.invoices inv WHERE ((inv.id = invoice_items.invoice_id) AND public.is_business_member(inv.business_id))))) WITH CHECK ((EXISTS ( SELECT 1 FROM public.invoices inv WHERE ((inv.id = invoice_items.invoice_id) AND public.is_business_member(inv.business_id)))));

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY payments_all ON public.payments TO authenticated USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

ALTER TABLE public.follow_ups ENABLE ROW LEVEL SECURITY;
CREATE POLICY follow_ups_all ON public.follow_ups TO authenticated USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));
