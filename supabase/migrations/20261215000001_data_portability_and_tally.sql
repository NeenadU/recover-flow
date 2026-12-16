-- ============================================================================
-- RecoverFlow Migration: Excel/CSV Data Portability & TallyPrime Integration
-- Idempotent migration extending existing schema while preserving all tables,
-- constraints, and existing financial RPC functions.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Multi-Tenant Access Helper Functions (RLS)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.user_has_business_access(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id AND bm.user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.user_can_write_business(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id
      AND bm.user_id = auth.uid()
      AND bm.role IN ('owner', 'admin', 'member')
  );
$$;

CREATE OR REPLACE FUNCTION public.user_is_business_admin(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = p_business_id AND b.owner_id = auth.uid()
  )
  OR EXISTS (
    SELECT 1 FROM public.business_members bm
    WHERE bm.business_id = p_business_id
      AND bm.user_id = auth.uid()
      AND bm.role IN ('owner', 'admin')
  );
$$;

-- ----------------------------------------------------------------------------
-- 2. Extend Existing Tables Safely (No Destructive Changes)
-- ----------------------------------------------------------------------------

-- Customers: source tracking + unreconciled customer-level balance support
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS import_batch_id UUID,
  ADD COLUMN IF NOT EXISTS unreconciled_outstanding NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unreconciled_as_of DATE,
  ADD COLUMN IF NOT EXISTS is_unreconciled BOOLEAN NOT NULL DEFAULT false;

-- Invoices: source tracking + sync conflict / cancellation metadata
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS import_batch_id UUID,
  ADD COLUMN IF NOT EXISTS source_hash TEXT,
  ADD COLUMN IF NOT EXISTS tally_cancelled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS manually_edited_after_sync BOOLEAN NOT NULL DEFAULT false;

-- Unique invoice number per business (non-cancelled) if not already enforced
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_business_number_unique
  ON public.invoices (business_id, lower(invoice_number))
  WHERE status <> 'cancelled';

-- Payments: allow unallocated receipts (nullable invoice_id) + tracking columns
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'payments'
      AND column_name = 'invoice_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.payments ALTER COLUMN invoice_id DROP NOT NULL;
  END IF;
END $$;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS unallocated_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS import_batch_id UUID,
  ADD COLUMN IF NOT EXISTS source_hash TEXT;

-- ----------------------------------------------------------------------------
-- 3. Import Batches (Shared across Excel, CSV, Tally File & Tally Agent)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL,
  worksheet_name TEXT,
  source TEXT NOT NULL CHECK (source IN ('excel', 'csv', 'tally_file', 'tally_agent')),
  file_type TEXT NOT NULL CHECK (file_type IN ('xlsx', 'xls', 'csv', 'xml', 'json')),
  import_type TEXT NOT NULL CHECK (
    import_type IN ('customers', 'invoices', 'payments', 'opening_balances', 'outstanding_balances', 'tally_sync')
  ),
  duplicate_strategy TEXT NOT NULL DEFAULT 'skip' CHECK (duplicate_strategy IN ('skip', 'update', 'create_new')),
  total_records INTEGER NOT NULL DEFAULT 0,
  successful_records INTEGER NOT NULL DEFAULT 0,
  failed_records INTEGER NOT NULL DEFAULT 0,
  skipped_records INTEGER NOT NULL DEFAULT 0,
  duplicate_records INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'processing', 'completed', 'partial', 'failed')),
  error_report JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_import_batches_business_created
  ON public.import_batches (business_id, created_at DESC);

ALTER TABLE public.import_batches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "import_batches_select" ON public.import_batches;
CREATE POLICY "import_batches_select" ON public.import_batches
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "import_batches_insert" ON public.import_batches;
CREATE POLICY "import_batches_insert" ON public.import_batches
  FOR INSERT WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "import_batches_update" ON public.import_batches;
CREATE POLICY "import_batches_update" ON public.import_batches
  FOR UPDATE USING (public.user_can_write_business(business_id));

-- ----------------------------------------------------------------------------
-- 4. Customer Opening Balances (Distinct from Sales Invoices)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.customer_opening_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  effective_date DATE NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  description TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  external_id TEXT,
  import_batch_id UUID REFERENCES public.import_batches(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_opening_balance_customer_date_unique
  ON public.customer_opening_balances (business_id, customer_id, effective_date);

CREATE INDEX IF NOT EXISTS idx_opening_balance_business
  ON public.customer_opening_balances (business_id, customer_id);

ALTER TABLE public.customer_opening_balances ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "opening_balances_select" ON public.customer_opening_balances;
CREATE POLICY "opening_balances_select" ON public.customer_opening_balances
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "opening_balances_write" ON public.customer_opening_balances;
CREATE POLICY "opening_balances_write" ON public.customer_opening_balances
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- ----------------------------------------------------------------------------
-- 5. Payment Allocations (Multi-Invoice Receipt Allocation & Unallocated Pool)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.payment_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  allocated_amount NUMERIC(14,2) NOT NULL CHECK (allocated_amount > 0),
  source TEXT NOT NULL DEFAULT 'manual',
  external_allocation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_payment
  ON public.payment_allocations (payment_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_invoice
  ON public.payment_allocations (invoice_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_business
  ON public.payment_allocations (business_id);

ALTER TABLE public.payment_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "payment_allocations_select" ON public.payment_allocations;
CREATE POLICY "payment_allocations_select" ON public.payment_allocations
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "payment_allocations_write" ON public.payment_allocations;
CREATE POLICY "payment_allocations_write" ON public.payment_allocations
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- ----------------------------------------------------------------------------
-- 6. Transactional Payment & Allocation RPCs
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_payment_with_allocations(
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT DEFAULT 'Bank Transfer',
  p_transaction_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_source TEXT DEFAULT 'manual',
  p_external_id TEXT DEFAULT NULL,
  p_import_batch_id UUID DEFAULT NULL,
  p_source_hash TEXT DEFAULT NULL,
  p_allocations JSONB DEFAULT '[]'::jsonb
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment_id UUID;
  v_total_allocated NUMERIC(14,2) := 0;
  v_alloc JSONB;
  v_inv RECORD;
  v_alloc_invoice_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
BEGIN
  -- Enforce caller access unless invoked by service_role (auth.uid() IS NULL)
  IF auth.uid() IS NOT NULL AND NOT public.user_can_write_business(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied for business %', p_business_id;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  -- Verify customer belongs to business
  IF NOT EXISTS (
    SELECT 1 FROM public.customers c
    WHERE c.id = p_customer_id AND c.business_id = p_business_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this business';
  END IF;

  v_alloc_count := COALESCE(jsonb_array_length(p_allocations), 0);

  IF v_alloc_count = 1 AND NULLIF(TRIM(p_allocations->0->>'invoice_id'), '') IS NOT NULL THEN
    v_single_invoice_id := (p_allocations->0->>'invoice_id')::UUID;
  END IF;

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
    source,
    external_id,
    import_batch_id,
    source_hash
  )
  VALUES (
    p_business_id,
    p_customer_id,
    v_single_invoice_id,
    ROUND(p_amount, 2),
    ROUND(p_amount, 2),
    p_payment_date,
    COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
    NULLIF(TRIM(p_transaction_reference), ''),
    NULLIF(TRIM(p_notes), ''),
    COALESCE(NULLIF(TRIM(p_source), ''), 'manual'),
    NULLIF(TRIM(p_external_id), ''),
    p_import_batch_id,
    p_source_hash
  )
  RETURNING id INTO v_payment_id;

  IF v_alloc_count > 0 THEN
    FOR v_alloc IN
      SELECT value
      FROM jsonb_array_elements(p_allocations) AS value
      ORDER BY (value->>'invoice_id')
    LOOP
      v_alloc_invoice_id := (v_alloc->>'invoice_id')::UUID;
      v_alloc_amount := ROUND((v_alloc->>'amount')::NUMERIC, 2);

      IF v_alloc_amount <= 0 THEN
        RAISE EXCEPTION 'Allocation amount must be greater than zero';
      END IF;

      SELECT * INTO v_inv
      FROM public.invoices
      WHERE id = v_alloc_invoice_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice % not found', v_alloc_invoice_id;
      END IF;

      IF v_inv.business_id <> p_business_id OR v_inv.customer_id <> p_customer_id THEN
        RAISE EXCEPTION 'Cross-business or cross-customer allocation is not allowed';
      END IF;

      IF v_inv.status = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot allocate payment to cancelled invoice %', v_inv.invoice_number;
      END IF;

      v_remaining := ROUND(v_inv.total_amount - v_inv.paid_amount, 2);
      IF v_alloc_amount > v_remaining THEN
        RAISE EXCEPTION 'Allocation % exceeds remaining invoice balance % for %',
          v_alloc_amount, v_remaining, v_inv.invoice_number;
      END IF;

      v_total_allocated := ROUND(v_total_allocated + v_alloc_amount, 2);
      IF v_total_allocated > ROUND(p_amount, 2) THEN
        RAISE EXCEPTION 'Total allocations (%) exceed payment amount (%)', v_total_allocated, p_amount;
      END IF;

      INSERT INTO public.payment_allocations (
        business_id,
        payment_id,
        invoice_id,
        allocated_amount,
        source,
        external_allocation_id
      )
      VALUES (
        p_business_id,
        v_payment_id,
        v_alloc_invoice_id,
        v_alloc_amount,
        COALESCE(NULLIF(TRIM(p_source), ''), 'manual'),
        NULLIF(TRIM(v_alloc->>'external_allocation_id'), '')
      );

      v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSE
        v_new_status := 'partially_paid';
      END IF;

      UPDATE public.invoices
      SET paid_amount = v_new_paid,
          status = v_new_status,
          updated_at = now()
      WHERE id = v_alloc_invoice_id;
    END LOOP;

    UPDATE public.payments
    SET unallocated_amount = ROUND(p_amount - v_total_allocated, 2)
    WHERE id = v_payment_id;
  END IF;

  RETURN v_payment_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.allocate_existing_payment(
  p_payment_id UUID,
  p_invoice_id UUID,
  p_amount NUMERIC
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay RECORD;
  v_inv RECORD;
  v_alloc_amount NUMERIC(14,2);
  v_inv_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_new_unallocated NUMERIC(14,2);
BEGIN
  v_alloc_amount := ROUND(p_amount, 2);
  IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
    RAISE EXCEPTION 'Allocation amount must be greater than zero';
  END IF;

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT public.user_can_write_business(v_pay.business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  SELECT * INTO v_inv FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF v_inv.business_id <> v_pay.business_id OR v_inv.customer_id <> v_pay.customer_id THEN
    RAISE EXCEPTION 'Cross-business or cross-customer allocation is not allowed';
  END IF;

  IF v_inv.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot allocate to cancelled invoice';
  END IF;

  IF v_alloc_amount > v_pay.unallocated_amount THEN
    RAISE EXCEPTION 'Allocation (%) exceeds unallocated balance (%)', v_alloc_amount, v_pay.unallocated_amount;
  END IF;

  v_inv_remaining := ROUND(v_inv.total_amount - v_inv.paid_amount, 2);
  IF v_alloc_amount > v_inv_remaining THEN
    RAISE EXCEPTION 'Allocation (%) exceeds invoice balance (%)', v_alloc_amount, v_inv_remaining;
  END IF;

  INSERT INTO public.payment_allocations (
    business_id,
    payment_id,
    invoice_id,
    allocated_amount,
    source
  )
  VALUES (
    v_pay.business_id,
    v_pay.id,
    v_inv.id,
    v_alloc_amount,
    'manual'
  );

  v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
  IF v_new_paid >= v_inv.total_amount THEN
    v_new_status := 'paid';
  ELSIF v_inv.due_date < CURRENT_DATE THEN
    v_new_status := 'overdue';
  ELSE
    v_new_status := 'partially_paid';
  END IF;

  UPDATE public.invoices
  SET paid_amount = v_new_paid,
      status = v_new_status,
      updated_at = now()
  WHERE id = v_inv.id;

  v_new_unallocated := ROUND(v_pay.unallocated_amount - v_alloc_amount, 2);
  UPDATE public.payments
  SET unallocated_amount = v_new_unallocated,
      invoice_id = CASE
        WHEN v_pay.invoice_id IS NULL AND v_new_unallocated = 0 THEN v_inv.id
        ELSE v_pay.invoice_id
      END
  WHERE id = v_pay.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_payment_with_allocations(p_payment_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
BEGIN
  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment not found';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT public.user_can_write_business(v_pay.business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  FOR v_alloc IN
    SELECT * FROM public.payment_allocations WHERE payment_id = p_payment_id ORDER BY invoice_id
  LOOP
    v_has_allocations := true;
    SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
    IF FOUND AND v_inv.status <> 'cancelled' THEN
      v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2));
      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSIF v_new_paid > 0 THEN
        v_new_status := 'partially_paid';
      ELSE
        v_new_status := 'unpaid';
      END IF;

      UPDATE public.invoices
      SET paid_amount = v_new_paid,
          status = v_new_status,
          updated_at = now()
      WHERE id = v_inv.id;
    END IF;
  END LOOP;

  -- Fallback for legacy 1-to-1 payments without payment_allocations rows
  IF NOT v_has_allocations AND v_pay.invoice_id IS NOT NULL THEN
    SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
    IF FOUND AND v_inv.status <> 'cancelled' THEN
      v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_pay.amount, 2));
      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSIF v_new_paid > 0 THEN
        v_new_status := 'partially_paid';
      ELSE
        v_new_status := 'unpaid';
      END IF;

      UPDATE public.invoices
      SET paid_amount = v_new_paid,
          status = v_new_status,
          updated_at = now()
      WHERE id = v_inv.id;
    END IF;
  END IF;

  DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
  DELETE FROM public.payments WHERE id = p_payment_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. TallyPrime Integration & Agent Sync Tables
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.integration_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'tallyprime',
  connection_name TEXT NOT NULL DEFAULT 'TallyPrime Local',
  status TEXT NOT NULL DEFAULT 'not_connected' CHECK (
    status IN (
      'not_connected',
      'pairing_required',
      'connected',
      'syncing',
      'sync_failed',
      'reconciliation_required',
      'disconnected'
    )
  ),
  external_company_id TEXT,
  external_company_name TEXT,
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  configuration JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_connections_business_provider
  ON public.integration_connections (business_id, provider);

ALTER TABLE public.integration_connections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "integration_connections_select" ON public.integration_connections;
CREATE POLICY "integration_connections_select" ON public.integration_connections
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "integration_connections_write" ON public.integration_connections;
CREATE POLICY "integration_connections_write" ON public.integration_connections
  FOR ALL USING (public.user_is_business_admin(business_id))
  WITH CHECK (public.user_is_business_admin(business_id));

CREATE TABLE IF NOT EXISTS public.tally_pairing_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  code_hash TEXT NOT NULL UNIQUE,
  code_prefix TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tally_pairing_codes_business
  ON public.tally_pairing_codes (business_id, created_at DESC);

ALTER TABLE public.tally_pairing_codes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_pairing_codes_select" ON public.tally_pairing_codes;
CREATE POLICY "tally_pairing_codes_select" ON public.tally_pairing_codes
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "tally_pairing_codes_write" ON public.tally_pairing_codes;
CREATE POLICY "tally_pairing_codes_write" ON public.tally_pairing_codes
  FOR ALL USING (public.user_is_business_admin(business_id))
  WITH CHECK (public.user_is_business_admin(business_id));

CREATE TABLE IF NOT EXISTS public.sync_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  agent_name TEXT NOT NULL,
  agent_version TEXT NOT NULL DEFAULT '1.0.0',
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'offline')),
  last_heartbeat_at TIMESTAMPTZ,
  machine_info JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sync_agents_business_status
  ON public.sync_agents (business_id, status);

ALTER TABLE public.sync_agents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sync_agents_select" ON public.sync_agents;
CREATE POLICY "sync_agents_select" ON public.sync_agents
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "sync_agents_write" ON public.sync_agents;
CREATE POLICY "sync_agents_write" ON public.sync_agents
  FOR ALL USING (public.user_is_business_admin(business_id))
  WITH CHECK (public.user_is_business_admin(business_id));

CREATE TABLE IF NOT EXISTS public.source_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('customer', 'invoice', 'payment', 'opening_balance')),
  external_company_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  external_reference TEXT,
  internal_record_id UUID NOT NULL,
  source_hash TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_identity_unique
  ON public.source_mappings (business_id, connection_id, external_company_id, entity_type, external_id);

CREATE INDEX IF NOT EXISTS idx_source_mappings_internal
  ON public.source_mappings (business_id, entity_type, internal_record_id);

ALTER TABLE public.source_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "source_mappings_select" ON public.source_mappings;
CREATE POLICY "source_mappings_select" ON public.source_mappings
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "source_mappings_write" ON public.source_mappings;
CREATE POLICY "source_mappings_write" ON public.source_mappings
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

CREATE TABLE IF NOT EXISTS public.sync_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  agent_id UUID REFERENCES public.sync_agents(id) ON DELETE SET NULL,
  sync_type TEXT NOT NULL CHECK (sync_type IN ('initial', 'incremental', 'reconciliation', 'manual')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  records_processed INTEGER NOT NULL DEFAULT 0,
  records_created INTEGER NOT NULL DEFAULT 0,
  records_updated INTEGER NOT NULL DEFAULT 0,
  records_failed INTEGER NOT NULL DEFAULT 0,
  error_details JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sync_logs_business_started
  ON public.sync_logs (business_id, started_at DESC);

ALTER TABLE public.sync_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sync_logs_select" ON public.sync_logs;
CREATE POLICY "sync_logs_select" ON public.sync_logs
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "sync_logs_write" ON public.sync_logs;
CREATE POLICY "sync_logs_write" ON public.sync_logs
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

CREATE TABLE IF NOT EXISTS public.sync_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  last_successful_checkpoint TEXT,
  last_successful_run_id UUID REFERENCES public.sync_logs(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_checkpoints_unique
  ON public.sync_checkpoints (business_id, connection_id, entity_type);

ALTER TABLE public.sync_checkpoints ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sync_checkpoints_select" ON public.sync_checkpoints;
CREATE POLICY "sync_checkpoints_select" ON public.sync_checkpoints
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "sync_checkpoints_write" ON public.sync_checkpoints;
CREATE POLICY "sync_checkpoints_write" ON public.sync_checkpoints
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

CREATE TABLE IF NOT EXISTS public.reconciliation_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  sync_log_id UUID REFERENCES public.sync_logs(id) ON DELETE SET NULL,
  issue_type TEXT NOT NULL CHECK (
    issue_type IN (
      'missing_invoice',
      'missing_receipt',
      'duplicate_voucher',
      'changed_amount',
      'cancelled_voucher',
      'balance_mismatch',
      'unallocated_receipt',
      'missing_bill_details',
      'unmatched_ledger',
      'edited_conflict'
    )
  ),
  entity_type TEXT,
  internal_record_id UUID,
  external_id TEXT,
  external_reference TEXT,
  description TEXT NOT NULL,
  expected_value NUMERIC(14,2),
  actual_value NUMERIC(14,2),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'ignored')),
  resolved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_issues_business_status
  ON public.reconciliation_issues (business_id, status, created_at DESC);

ALTER TABLE public.reconciliation_issues ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "reconciliation_issues_select" ON public.reconciliation_issues;
CREATE POLICY "reconciliation_issues_select" ON public.reconciliation_issues
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "reconciliation_issues_write" ON public.reconciliation_issues;
CREATE POLICY "reconciliation_issues_write" ON public.reconciliation_issues
  FOR ALL USING (public.user_can_write_business(business_id))
  WITH CHECK (public.user_can_write_business(business_id));

-- ----------------------------------------------------------------------------
-- 8. Single-Use Pairing Code Generator & Revocation RPCs
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_tally_pairing_code(
  p_business_id UUID,
  p_connection_name TEXT DEFAULT 'TallyPrime Local'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_connection_id UUID;
  v_raw_hex TEXT;
  v_plain_code TEXT;
  v_code_hash TEXT;
  v_expires_at TIMESTAMPTZ := now() + INTERVAL '15 minutes';
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  INSERT INTO public.integration_connections (business_id, provider, connection_name, status)
  VALUES (p_business_id, 'tallyprime', COALESCE(NULLIF(TRIM(p_connection_name), ''), 'TallyPrime Local'), 'pairing_required')
  ON CONFLICT (business_id, provider)
  DO UPDATE SET
    connection_name = COALESCE(NULLIF(TRIM(p_connection_name), ''), integration_connections.connection_name),
    status = CASE
      WHEN integration_connections.status IN ('not_connected', 'disconnected') THEN 'pairing_required'
      ELSE integration_connections.status
    END,
    updated_at = now()
  RETURNING id INTO v_connection_id;

  -- Revoke previous unused codes for this business
  UPDATE public.tally_pairing_codes
  SET revoked_at = now()
  WHERE business_id = p_business_id
    AND used_at IS NULL
    AND revoked_at IS NULL;

  v_raw_hex := upper(encode(gen_random_bytes(4), 'hex'));
  v_plain_code := 'RF-' || substr(v_raw_hex, 1, 4) || '-' || substr(v_raw_hex, 5, 4);
  v_code_hash := encode(digest(v_plain_code, 'sha256'), 'hex');

  INSERT INTO public.tally_pairing_codes (
    business_id,
    connection_id,
    created_by,
    code_hash,
    code_prefix,
    expires_at
  )
  VALUES (
    p_business_id,
    v_connection_id,
    auth.uid(),
    v_code_hash,
    substr(v_plain_code, 1, 7),
    v_expires_at
  );

  RETURN jsonb_build_object(
    'connection_id', v_connection_id,
    'pairing_code', v_plain_code,
    'expires_at', v_expires_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.disconnect_tally_integration(p_business_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  UPDATE public.sync_agents
  SET status = 'revoked',
      revoked_at = now()
  WHERE business_id = p_business_id
    AND status <> 'revoked';

  UPDATE public.tally_pairing_codes
  SET revoked_at = now()
  WHERE business_id = p_business_id
    AND used_at IS NULL
    AND revoked_at IS NULL;

  UPDATE public.integration_connections
  SET status = 'disconnected',
      updated_at = now()
  WHERE business_id = p_business_id
    AND provider = 'tallyprime';
END;
$$;
