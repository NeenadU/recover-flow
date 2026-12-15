-- ============================================================================
-- RecoverFlow Migration 2: Stabilize Inbound TallyPrime -> RecoverFlow Sync
-- Additive migration preserving all existing tables, RPC signatures, and data.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Field-Level Ownership & Edit Tracking Columns
-- ----------------------------------------------------------------------------

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS field_sources JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS manually_edited_fields TEXT[] NOT NULL DEFAULT '{}';

-- Allow NULL due_date when Tally does not reliably provide one
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'invoices'
      AND column_name = 'due_date'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.invoices ALTER COLUMN due_date DROP NOT NULL;
  END IF;
END $$;

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS due_date_status TEXT NOT NULL DEFAULT 'actual',
  ADD COLUMN IF NOT EXISTS due_date_source TEXT NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS manually_edited_fields TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS field_sources JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_due_date_status_check;
ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_due_date_status_check
  CHECK (due_date_status IN ('actual', 'estimated', 'missing', 'unknown'));

-- Backfill pre-existing Tally-imported invoices conservatively:
-- Earlier imports could populate due_date using invoice_date fallbacks without provenance.
-- Never label unverified historical Tally due dates as 'actual'; mark 'unknown' (or 'missing'
-- when NULL) and reset false 'overdue' status unless the user manually edited due_date.
UPDATE public.invoices
SET
  due_date_status = CASE WHEN due_date IS NULL THEN 'missing' ELSE 'unknown' END,
  due_date_source = CASE WHEN due_date IS NULL THEN 'missing' ELSE 'unknown' END,
  status = CASE
    WHEN status = 'overdue' THEN
      CASE WHEN COALESCE(paid_amount, 0) > 0 THEN 'partially_paid' ELSE 'unpaid' END
    ELSE status
  END
WHERE source = 'tally'
  AND due_date_source = 'manual'
  AND NOT ('due_date' = ANY(COALESCE(manually_edited_fields, '{}'::TEXT[])))
  AND COALESCE(field_sources->>'due_date', '') <> 'manual';

INSERT INTO public.reconciliation_issues (
  business_id,
  connection_id,
  issue_type,
  entity_type,
  internal_record_id,
  external_id,
  external_reference,
  description,
  status
)
SELECT
  i.business_id,
  NULL,
  'missing_bill_details',
  'invoice',
  i.id,
  i.external_id,
  i.invoice_number,
  'Historical Tally invoice due date provenance could not be verified; marked unknown and excluded from overdue ageing until next bill-wise sync or manual confirmation.',
  'open'
FROM public.invoices i
WHERE i.source = 'tally'
  AND i.due_date_status IN ('unknown', 'missing')
  AND i.external_id IS NOT NULL
  AND i.status <> 'cancelled'
ON CONFLICT DO NOTHING;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS is_cancelled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
  ADD COLUMN IF NOT EXISTS manually_edited_after_sync BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS manually_edited_fields TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS field_sources JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.customer_opening_balances
  ADD COLUMN IF NOT EXISTS connection_id UUID REFERENCES public.integration_connections(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_company_id TEXT,
  ADD COLUMN IF NOT EXISTS source_hash TEXT,
  ADD COLUMN IF NOT EXISTS manually_edited_after_sync BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS previous_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS previous_direction TEXT;

-- Replace date-only uniqueness for Tally rows with stable source identity across companies
-- while keeping (business_id, customer_id, effective_date) unique for manual/spreadsheet entries.
DROP INDEX IF EXISTS public.idx_opening_balance_customer_date_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_opening_balance_manual_customer_date_unique
  ON public.customer_opening_balances (business_id, customer_id, effective_date)
  WHERE connection_id IS NULL AND source <> 'tally';

CREATE UNIQUE INDEX IF NOT EXISTS idx_opening_balance_tally_source_unique
  ON public.customer_opening_balances (business_id, connection_id, COALESCE(external_company_id, ''), external_id)
  WHERE connection_id IS NOT NULL AND external_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Field-Level Sync Conflict Queue (Explicit User Resolution)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.sync_field_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  sync_log_id UUID REFERENCES public.sync_logs(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('customer', 'invoice', 'opening_balance')),
  internal_record_id UUID NOT NULL,
  external_id TEXT NOT NULL,
  external_reference TEXT,
  field_name TEXT NOT NULL,
  previous_value TEXT,
  incoming_value TEXT,
  source TEXT NOT NULL DEFAULT 'tally',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted_tally', 'kept_manual', 'dismissed')),
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_field_conflicts_pending_unique
  ON public.sync_field_conflicts (business_id, entity_type, internal_record_id, field_name)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_sync_field_conflicts_business_status
  ON public.sync_field_conflicts (business_id, status, detected_at DESC);

ALTER TABLE public.sync_field_conflicts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sync_field_conflicts_select" ON public.sync_field_conflicts;
CREATE POLICY "sync_field_conflicts_select" ON public.sync_field_conflicts
  FOR SELECT USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "sync_field_conflicts_write" ON public.sync_field_conflicts;
CREATE POLICY "sync_field_conflicts_write" ON public.sync_field_conflicts
  FOR ALL USING (public.user_is_business_admin(business_id))
  WITH CHECK (public.user_is_business_admin(business_id));

-- Prevent duplicate unresolved reconciliation_issues for the same external record & issue type
CREATE UNIQUE INDEX IF NOT EXISTS idx_reconciliation_issues_open_unique
  ON public.reconciliation_issues (business_id, issue_type, COALESCE(entity_type, ''), external_id)
  WHERE status = 'open' AND external_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Automatic Manual-Edit Protection Triggers (User Updates Only)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.protect_tally_customer_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
BEGIN
  -- Automated Tally sync runs with auth.uid() IS NULL (service_role) or conflict acceptance RPC
  IF auth.uid() IS NULL OR current_setting('recoverflow.bypass_manual_edit_trigger', true) = 'on' THEN
    RETURN NEW;
  END IF;

  -- Preserve original Tally identifiers
  IF OLD.source = 'tally' THEN
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
  END IF;

  IF NEW.name IS DISTINCT FROM OLD.name THEN
    v_sources := jsonb_set(v_sources, '{name}', '"manual"'::jsonb);
    IF NOT ('name' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'name'); END IF;
  END IF;
  IF NEW.company_name IS DISTINCT FROM OLD.company_name THEN
    v_sources := jsonb_set(v_sources, '{company_name}', '"manual"'::jsonb);
    IF NOT ('company_name' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'company_name'); END IF;
  END IF;
  IF NEW.phone IS DISTINCT FROM OLD.phone THEN
    v_sources := jsonb_set(v_sources, '{phone}', '"manual"'::jsonb);
    IF NOT ('phone' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'phone'); END IF;
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    v_sources := jsonb_set(v_sources, '{email}', '"manual"'::jsonb);
    IF NOT ('email' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'email'); END IF;
  END IF;
  IF NEW.billing_address IS DISTINCT FROM OLD.billing_address THEN
    v_sources := jsonb_set(v_sources, '{billing_address}', '"manual"'::jsonb);
    IF NOT ('billing_address' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'billing_address'); END IF;
  END IF;
  IF NEW.gstin IS DISTINCT FROM OLD.gstin THEN
    v_sources := jsonb_set(v_sources, '{gstin}', '"manual"'::jsonb);
    IF NOT ('gstin' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'gstin'); END IF;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_sources := jsonb_set(v_sources, '{notes}', '"manual"'::jsonb);
    IF NOT ('notes' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'notes'); END IF;
  END IF;

  NEW.manually_edited_fields := v_edited;
  NEW.field_sources := v_sources;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_tally_customer_manual_edits ON public.customers;
CREATE TRIGGER trg_protect_tally_customer_manual_edits
  BEFORE UPDATE ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_customer_manual_edits();

CREATE OR REPLACE FUNCTION public.protect_tally_invoice_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  -- Do not mark manual edits during service_role Tally sync, internal RPCs, or conflict acceptance
  IF auth.uid() IS NULL OR current_setting('recoverflow.bypass_manual_edit_trigger', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF OLD.source = 'tally' THEN
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
  END IF;

  IF NEW.invoice_number IS DISTINCT FROM OLD.invoice_number THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{invoice_number}', '"manual"'::jsonb);
    IF NOT ('invoice_number' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'invoice_number'); END IF;
  END IF;
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{customer_id}', '"manual"'::jsonb);
    IF NOT ('customer_id' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'customer_id'); END IF;
  END IF;
  IF NEW.invoice_date IS DISTINCT FROM OLD.invoice_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{invoice_date}', '"manual"'::jsonb);
    IF NOT ('invoice_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'invoice_date'); END IF;
  END IF;
  IF NEW.due_date IS DISTINCT FROM OLD.due_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{due_date}', '"manual"'::jsonb);
    IF NOT ('due_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'due_date'); END IF;
    IF NEW.due_date IS NOT NULL THEN
      NEW.due_date_status := 'actual';
      NEW.due_date_source := 'manual';
    ELSE
      NEW.due_date_status := 'missing';
      NEW.due_date_source := 'manual';
    END IF;
  END IF;
  IF NEW.subtotal IS DISTINCT FROM OLD.subtotal THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{subtotal}', '"manual"'::jsonb);
    IF NOT ('subtotal' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'subtotal'); END IF;
  END IF;
  IF NEW.discount IS DISTINCT FROM OLD.discount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{discount}', '"manual"'::jsonb);
    IF NOT ('discount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'discount'); END IF;
  END IF;
  IF NEW.tax_amount IS DISTINCT FROM OLD.tax_amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{tax_amount}', '"manual"'::jsonb);
    IF NOT ('tax_amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'tax_amount'); END IF;
  END IF;
  IF NEW.total_amount IS DISTINCT FROM OLD.total_amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{total_amount}', '"manual"'::jsonb);
    IF NOT ('total_amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'total_amount'); END IF;
  END IF;
  IF NEW.description IS DISTINCT FROM OLD.description THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{description}', '"manual"'::jsonb);
    IF NOT ('description' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'description'); END IF;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{notes}', '"manual"'::jsonb);
    IF NOT ('notes' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'notes'); END IF;
  END IF;
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{status}', '"manual"'::jsonb);
    IF NOT ('status' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'status'); END IF;
  END IF;

  IF v_protected_changed AND OLD.source = 'tally' THEN
    NEW.manually_edited_after_sync := true;
  END IF;

  NEW.manually_edited_fields := v_edited;
  NEW.field_sources := v_sources;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_tally_invoice_manual_edits ON public.invoices;
CREATE TRIGGER trg_protect_tally_invoice_manual_edits
  BEFORE UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_invoice_manual_edits();

CREATE OR REPLACE FUNCTION public.protect_tally_opening_balance_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR current_setting('recoverflow.bypass_manual_edit_trigger', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF OLD.source = 'tally' AND (
    NEW.amount IS DISTINCT FROM OLD.amount OR
    NEW.direction IS DISTINCT FROM OLD.direction OR
    NEW.effective_date IS DISTINCT FROM OLD.effective_date OR
    NEW.description IS DISTINCT FROM OLD.description
  ) THEN
    NEW.manually_edited_after_sync := true;
    NEW.previous_amount := OLD.amount;
    NEW.previous_direction := OLD.direction;
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
    NEW.connection_id := OLD.connection_id;
    NEW.external_company_id := OLD.external_company_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_tally_opening_balance_manual_edits ON public.customer_opening_balances;
CREATE TRIGGER trg_protect_tally_opening_balance_manual_edits
  BEFORE UPDATE ON public.customer_opening_balances
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_opening_balance_manual_edits();

CREATE OR REPLACE FUNCTION public.protect_tally_payment_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  -- Automated Tally sync runs as service_role (auth.uid() IS NULL) or atomic internal RPCs
  IF auth.uid() IS NULL OR current_setting('recoverflow.bypass_manual_edit_trigger', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF OLD.source = 'tally' THEN
    NEW.source := OLD.source;
    NEW.external_id := OLD.external_id;
  END IF;

  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{customer_id}', '"manual"'::jsonb);
    IF NOT ('customer_id' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'customer_id'); END IF;
  END IF;
  IF NEW.amount IS DISTINCT FROM OLD.amount THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{amount}', '"manual"'::jsonb);
    IF NOT ('amount' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'amount'); END IF;
  END IF;
  IF NEW.payment_date IS DISTINCT FROM OLD.payment_date THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{payment_date}', '"manual"'::jsonb);
    IF NOT ('payment_date' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'payment_date'); END IF;
  END IF;
  IF NEW.payment_method IS DISTINCT FROM OLD.payment_method THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{payment_method}', '"manual"'::jsonb);
    IF NOT ('payment_method' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'payment_method'); END IF;
  END IF;
  IF NEW.transaction_reference IS DISTINCT FROM OLD.transaction_reference THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{transaction_reference}', '"manual"'::jsonb);
    IF NOT ('transaction_reference' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'transaction_reference'); END IF;
  END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{notes}', '"manual"'::jsonb);
    IF NOT ('notes' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'notes'); END IF;
  END IF;
  IF NEW.is_cancelled IS DISTINCT FROM OLD.is_cancelled THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{is_cancelled}', '"manual"'::jsonb);
    IF NOT ('is_cancelled' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'is_cancelled'); END IF;
  END IF;
  IF NEW.unallocated_amount IS DISTINCT FROM OLD.unallocated_amount OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    v_protected_changed := true;
    v_sources := jsonb_set(v_sources, '{allocations}', '"manual"'::jsonb);
    IF NOT ('allocations' = ANY(v_edited)) THEN v_edited := array_append(v_edited, 'allocations'); END IF;
  END IF;

  IF v_protected_changed AND OLD.source = 'tally' THEN
    NEW.manually_edited_after_sync := true;
  END IF;

  NEW.manually_edited_fields := v_edited;
  NEW.field_sources := v_sources;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_tally_payment_manual_edits ON public.payments;
CREATE TRIGGER trg_protect_tally_payment_manual_edits
  BEFORE UPDATE ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_payment_manual_edits();

CREATE OR REPLACE FUNCTION public.protect_tally_payment_allocation_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment_id UUID;
BEGIN
  IF auth.uid() IS NULL OR current_setting('recoverflow.bypass_manual_edit_trigger', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  v_payment_id := COALESCE(NEW.payment_id, OLD.payment_id);
  IF v_payment_id IS NOT NULL AND (TG_OP IN ('UPDATE', 'DELETE') OR COALESCE(NEW.source, 'manual') <> 'tally') THEN
    PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);
    UPDATE public.payments
    SET manually_edited_after_sync = true,
        manually_edited_fields = CASE
          WHEN 'allocations' = ANY(COALESCE(manually_edited_fields, '{}'::TEXT[])) THEN COALESCE(manually_edited_fields, '{}'::TEXT[])
          ELSE array_append(COALESCE(manually_edited_fields, '{}'::TEXT[]), 'allocations')
        END,
        field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), '{allocations}', '"manual"'::jsonb)
    WHERE id = v_payment_id
      AND source = 'tally';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_tally_payment_allocation_edits ON public.payment_allocations;
CREATE TRIGGER trg_protect_tally_payment_allocation_edits
  AFTER INSERT OR UPDATE OR DELETE ON public.payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tally_payment_allocation_edits();

-- ----------------------------------------------------------------------------
-- 4. Update Payment RPCs to Respect Missing Due Dates & Cancelled Payments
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
  IF auth.uid() IS NOT NULL AND NOT public.user_can_write_business(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied for business %', p_business_id;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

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
      ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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

  IF v_pay.is_cancelled THEN
    RAISE EXCEPTION 'Cannot allocate a cancelled payment';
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
  ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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

  PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);

  IF NOT v_pay.is_cancelled THEN
    FOR v_alloc IN
      SELECT * FROM public.payment_allocations WHERE payment_id = p_payment_id ORDER BY invoice_id
    LOOP
      v_has_allocations := true;
      SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
      IF FOUND AND v_inv.status <> 'cancelled' THEN
        v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2));
        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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

    IF NOT v_has_allocations AND v_pay.invoice_id IS NOT NULL THEN
      SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
      IF FOUND AND v_inv.status <> 'cancelled' THEN
        v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_pay.amount, 2));
        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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
  END IF;

  DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
  DELETE FROM public.payments WHERE id = p_payment_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Atomic Tally Receipt Update & Cancellation RPC (Preserves Payment Row)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sync_update_tally_receipt(
  p_payment_id UUID,
  p_business_id UUID,
  p_customer_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE,
  p_payment_method TEXT,
  p_transaction_reference TEXT,
  p_notes TEXT,
  p_is_cancelled BOOLEAN,
  p_source_hash TEXT,
  p_allocations JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_alloc JSONB;
  v_alloc_invoice_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_total_allocated NUMERIC(14,2) := 0;
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
  v_has_manual_alloc BOOLEAN := false;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_is_business_admin(p_business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_pay.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business payment update rejected';
  END IF;

  IF v_pay.manually_edited_after_sync THEN
    RETURN jsonb_build_object('status', 'edited_conflict', 'reason', 'Payment was manually modified in RecoverFlow');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.payment_allocations
    WHERE payment_id = p_payment_id AND source = 'manual'
  ) INTO v_has_manual_alloc;

  IF v_has_manual_alloc THEN
    RETURN jsonb_build_object('status', 'edited_conflict', 'reason', 'Payment has manual invoice allocations in RecoverFlow');
  END IF;

  -- Perform reversal + re-application in a subtransaction so conflicts roll back atomically
  BEGIN
    PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);
    -- 1. Reverse prior active allocations onto their invoices
    IF NOT v_pay.is_cancelled THEN
      FOR v_alloc IN
        SELECT * FROM public.payment_allocations WHERE payment_id = p_payment_id ORDER BY invoice_id
      LOOP
        v_has_allocations := true;
        SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
        IF FOUND AND v_inv.status <> 'cancelled' THEN
          v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2));
          IF v_new_paid >= v_inv.total_amount THEN
            v_new_status := 'paid';
          ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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

      IF NOT v_has_allocations AND v_pay.invoice_id IS NOT NULL THEN
        SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
        IF FOUND AND v_inv.status <> 'cancelled' THEN
          v_new_paid := GREATEST(0, ROUND(v_inv.paid_amount - v_pay.amount, 2));
          IF v_new_paid >= v_inv.total_amount THEN
            v_new_status := 'paid';
          ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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
    END IF;

    DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;

    -- 2. Handle Cancelled Tally Receipt (preserve payment record for audit history)
    IF p_is_cancelled THEN
      UPDATE public.payments
      SET is_cancelled = true,
          cancelled_at = COALESCE(cancelled_at, now()),
          cancel_reason = 'Cancelled in TallyPrime',
          unallocated_amount = 0,
          invoice_id = NULL,
          source_hash = p_source_hash
      WHERE id = p_payment_id;

      RETURN jsonb_build_object('status', 'cancelled', 'payment_id', p_payment_id);
    END IF;

    -- 3. Validate new receipt payload & allocations
    IF p_amount IS NULL OR p_amount <= 0 THEN
      RAISE EXCEPTION 'Updated receipt amount must be greater than zero';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.customers c
      WHERE c.id = p_customer_id AND c.business_id = p_business_id
    ) THEN
      RAISE EXCEPTION 'Target customer does not belong to business %', p_business_id;
    END IF;

    v_alloc_count := COALESCE(jsonb_array_length(p_allocations), 0);
    IF v_alloc_count = 1 AND NULLIF(TRIM(p_allocations->0->>'invoice_id'), '') IS NOT NULL THEN
      v_single_invoice_id := (p_allocations->0->>'invoice_id')::UUID;
    END IF;

    IF v_alloc_count > 0 THEN
      FOR v_new_alloc IN
        SELECT value
        FROM jsonb_array_elements(p_allocations) AS value
        ORDER BY (value->>'invoice_id')
      LOOP
        v_alloc_invoice_id := (v_new_alloc->>'invoice_id')::UUID;
        v_alloc_amount := ROUND((v_new_alloc->>'amount')::NUMERIC, 2);

        IF v_alloc_amount <= 0 THEN
          RAISE EXCEPTION 'Allocation amount must be greater than zero';
        END IF;

        SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc_invoice_id FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Target invoice % not found', v_alloc_invoice_id;
        END IF;

        IF v_inv.business_id <> p_business_id OR v_inv.customer_id <> p_customer_id THEN
          RAISE EXCEPTION 'Cross-business or cross-customer allocation rejected';
        END IF;

        IF v_inv.status = 'cancelled' THEN
          RAISE EXCEPTION 'Cannot allocate to cancelled invoice %', v_inv.invoice_number;
        END IF;

        v_remaining := ROUND(v_inv.total_amount - v_inv.paid_amount, 2);
        IF v_alloc_amount > v_remaining THEN
          RAISE EXCEPTION 'Allocation (%) exceeds remaining balance (%) on %', v_alloc_amount, v_remaining, v_inv.invoice_number;
        END IF;

        v_total_allocated := ROUND(v_total_allocated + v_alloc_amount, 2);
        IF v_total_allocated > ROUND(p_amount, 2) THEN
          RAISE EXCEPTION 'Total allocations (%) exceed receipt amount (%)', v_total_allocated, p_amount;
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
          p_payment_id,
          v_alloc_invoice_id,
          v_alloc_amount,
          'tally',
          NULLIF(TRIM(v_new_alloc->>'external_allocation_id'), '')
        );

        v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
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
    END IF;

    UPDATE public.payments
    SET customer_id = p_customer_id,
        invoice_id = v_single_invoice_id,
        amount = ROUND(p_amount, 2),
        unallocated_amount = ROUND(p_amount - v_total_allocated, 2),
        payment_date = p_payment_date,
        payment_method = COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
        transaction_reference = NULLIF(TRIM(p_transaction_reference), ''),
        notes = NULLIF(TRIM(p_notes), ''),
        is_cancelled = false,
        cancelled_at = NULL,
        cancel_reason = NULL,
        source_hash = p_source_hash
    WHERE id = p_payment_id;

    RETURN jsonb_build_object(
      'status', 'updated',
      'payment_id', p_payment_id,
      'unallocated_amount', ROUND(p_amount - v_total_allocated, 2)
    );
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', SQLERRM);
  END;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Explicit Field Conflict Resolution RPC (Accept Tally vs Keep Manual)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_sync_field_conflict(
  p_conflict_id UUID,
  p_decision TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_conf RECORD;
  v_parts TEXT[];
  v_op_main TEXT[];
  v_op_amt NUMERIC(14,2);
  v_op_dir TEXT;
  v_op_date DATE;
BEGIN
  IF p_decision NOT IN ('accepted_tally', 'kept_manual', 'dismissed') THEN
    RAISE EXCEPTION 'Invalid conflict resolution decision';
  END IF;

  SELECT * INTO v_conf FROM public.sync_field_conflicts WHERE id = p_conflict_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conflict record not found';
  END IF;

  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(v_conf.business_id) THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_conf.status <> 'pending' THEN
    RAISE EXCEPTION 'Conflict is already resolved';
  END IF;

  IF p_decision = 'accepted_tally' THEN
    PERFORM set_config('recoverflow.bypass_manual_edit_trigger', 'on', true);
    IF v_conf.entity_type = 'customer' THEN
      UPDATE public.customers
      SET
        name = CASE WHEN v_conf.field_name = 'name' THEN COALESCE(NULLIF(v_conf.incoming_value, ''), name) ELSE name END,
        company_name = CASE WHEN v_conf.field_name = 'company_name' THEN NULLIF(v_conf.incoming_value, '') ELSE company_name END,
        phone = CASE WHEN v_conf.field_name = 'phone' THEN COALESCE(v_conf.incoming_value, '') ELSE phone END,
        email = CASE WHEN v_conf.field_name = 'email' THEN NULLIF(v_conf.incoming_value, '') ELSE email END,
        billing_address = CASE WHEN v_conf.field_name = 'billing_address' THEN NULLIF(v_conf.incoming_value, '') ELSE billing_address END,
        gstin = CASE WHEN v_conf.field_name = 'gstin' THEN NULLIF(UPPER(v_conf.incoming_value), '') ELSE gstin END,
        notes = CASE WHEN v_conf.field_name = 'notes' THEN NULLIF(v_conf.incoming_value, '') ELSE notes END,
        manually_edited_fields = array_remove(manually_edited_fields, v_conf.field_name),
        field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), ARRAY[v_conf.field_name], '"tally"'::jsonb),
        updated_at = now()
      WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
    ELSIF v_conf.entity_type = 'invoice' THEN
      UPDATE public.invoices
      SET
        invoice_date = CASE WHEN v_conf.field_name = 'invoice_date' AND NULLIF(v_conf.incoming_value, '') IS NOT NULL THEN v_conf.incoming_value::DATE ELSE invoice_date END,
        due_date = CASE WHEN v_conf.field_name = 'due_date' THEN NULLIF(v_conf.incoming_value, '')::DATE ELSE due_date END,
        due_date_status = CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(v_conf.incoming_value, '') IS NULL THEN 'missing' ELSE 'actual' END) ELSE due_date_status END,
        due_date_source = CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(v_conf.incoming_value, '') IS NULL THEN 'missing' ELSE 'tally_bill' END) ELSE due_date_source END,
        total_amount = CASE WHEN v_conf.field_name = 'total_amount' AND NULLIF(v_conf.incoming_value, '') IS NOT NULL THEN v_conf.incoming_value::NUMERIC ELSE total_amount END,
        description = CASE WHEN v_conf.field_name = 'description' THEN NULLIF(v_conf.incoming_value, '') ELSE description END,
        status = CASE
          WHEN status = 'cancelled' THEN 'cancelled'
          WHEN paid_amount >= (CASE WHEN v_conf.field_name = 'total_amount' AND NULLIF(v_conf.incoming_value, '') IS NOT NULL THEN v_conf.incoming_value::NUMERIC ELSE total_amount END) THEN 'paid'
          WHEN (CASE WHEN v_conf.field_name = 'due_date' THEN NULLIF(v_conf.incoming_value, '')::DATE ELSE due_date END) IS NOT NULL
            AND (CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(v_conf.incoming_value, '') IS NULL THEN 'missing' ELSE 'actual' END) ELSE due_date_status END) NOT IN ('missing', 'unknown')
            AND (CASE WHEN v_conf.field_name = 'due_date' THEN NULLIF(v_conf.incoming_value, '')::DATE ELSE due_date END) < CURRENT_DATE THEN 'overdue'
          WHEN paid_amount > 0 THEN 'partially_paid'
          ELSE 'unpaid'
        END,
        manually_edited_fields = array_remove(manually_edited_fields, v_conf.field_name),
        field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), ARRAY[v_conf.field_name], '"tally"'::jsonb),
        manually_edited_after_sync = CASE WHEN array_length(array_remove(manually_edited_fields, v_conf.field_name), 1) IS NULL THEN false ELSE true END,
        updated_at = now()
      WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
    ELSIF v_conf.entity_type = 'opening_balance' THEN
      -- Format may be "15000 debit | 2026-04-01" or legacy "15000 debit"
      v_parts := string_to_array(COALESCE(v_conf.incoming_value, '0 debit'), '|');
      v_op_main := string_to_array(TRIM(COALESCE(v_parts[1], '0 debit')), ' ');
      v_op_amt := COALESCE(v_op_main[1]::NUMERIC, 0);
      v_op_dir := CASE WHEN COALESCE(v_op_main[2], 'debit') IN ('debit', 'credit') THEN v_op_main[2] ELSE 'debit' END;
      v_op_date := NULLIF(TRIM(COALESCE(v_parts[2], '')), '')::DATE;

      UPDATE public.customer_opening_balances
      SET amount = v_op_amt,
          direction = v_op_dir,
          effective_date = COALESCE(v_op_date, effective_date),
          manually_edited_after_sync = false,
          updated_at = now()
      WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
    END IF;
  END IF;

  UPDATE public.sync_field_conflicts
  SET status = p_decision,
      resolved_by = auth.uid(),
      resolved_at = now()
  WHERE id = p_conflict_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.sync_field_conflicts
    WHERE business_id = v_conf.business_id
      AND entity_type = v_conf.entity_type
      AND internal_record_id = v_conf.internal_record_id
      AND status = 'pending'
  ) THEN
    UPDATE public.reconciliation_issues
    SET status = 'resolved',
        resolved_by = auth.uid(),
        resolved_at = now()
    WHERE business_id = v_conf.business_id
      AND issue_type = 'edited_conflict'
      AND entity_type = v_conf.entity_type
      AND external_id = v_conf.external_id
      AND status = 'open';
  END IF;
END;
$$;
