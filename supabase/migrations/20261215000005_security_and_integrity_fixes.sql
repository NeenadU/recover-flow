-- ============================================================================
-- RecoverFlow Corrective Security & Financial Integrity Migration (005)
-- Addresses all audit & independent PostgreSQL security review blockers:
--   1. Private, row/operation-scoped trigger bypass in `private` schema
--      (eliminates spoofable/transaction-leaking `recoverflow.bypass_manual_edit_trigger` GUC).
--   2. Explicit JWT-role / membership authorization on all SECURITY DEFINER RPCs
--      with uniform non-oracle errors and strict REVOKE/GRANT EXECUTE matrix.
--   3. Accounting-strict, allocation-aware, idempotent, audit-preserving payment
--      reversal (removes silent `GREATEST(0.00, ...)` clamping, validates
--      allocations + unallocated == amount, rejects cancelled-invoice allocations).
--   4. Prevent direct REST INSERT/UPDATE/DELETE mutations on `payments` and
--      `payment_allocations`, plus defensive drops of `payments_all` / `payment_allocations_all`.
--   5. Database-level cross-business isolation triggers + invoice `customer_id`
--      lock when financial/follow-up dependencies exist + `businesses.owner_id`
--      and `customer_opening_balances.business_id` protection.
--   6. Harden `business_settings` and `seed_demo_business_data` (admin-only,
--      monotonic `GREATEST(..., 1006)` invoice serials).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Service-Role Helper & Private Call-Scoped Trigger Bypass
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_service_role_request()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  ) = 'service_role';
$$;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS private.internal_trigger_bypass (
  txid BIGINT NOT NULL,
  pid INTEGER NOT NULL,
  target_table TEXT NOT NULL,
  target_id UUID NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, pid, target_table, target_id)
);
REVOKE ALL ON TABLE private.internal_trigger_bypass FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.enter_manual_edit_bypass(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, pg_catalog
AS $$
BEGIN
  IF p_target_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO private.internal_trigger_bypass (txid, pid, target_table, target_id, depth)
  VALUES (txid_current(), pg_backend_pid(), p_target_table, p_target_id, 1)
  ON CONFLICT (txid, pid, target_table, target_id)
  DO UPDATE SET depth = private.internal_trigger_bypass.depth + 1;
END;
$$;

CREATE OR REPLACE FUNCTION private.exit_manual_edit_bypass(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, pg_catalog
AS $$
BEGIN
  IF p_target_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE private.internal_trigger_bypass
  SET depth = depth - 1
  WHERE txid = txid_current()
    AND pid = pg_backend_pid()
    AND target_table = p_target_table
    AND target_id = p_target_id;

  DELETE FROM private.internal_trigger_bypass
  WHERE txid = txid_current()
    AND pid = pg_backend_pid()
    AND target_table = p_target_table
    AND target_id = p_target_id
    AND depth <= 0;
END;
$$;

CREATE OR REPLACE FUNCTION private.is_manual_edit_bypass_active(
  p_target_table TEXT,
  p_target_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = private, pg_catalog
AS $$
  SELECT p_target_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM private.internal_trigger_bypass b
      WHERE b.txid = txid_current_if_assigned()
        AND b.pid = pg_backend_pid()
        AND b.target_table = p_target_table
        AND b.target_id = p_target_id
        AND b.depth > 0
    );
$$;

-- ----------------------------------------------------------------------------
-- 2. Harden Financial & Integration RPCs (Authorization + Accounting Integrity)
-- ----------------------------------------------------------------------------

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
SET search_path = public, private
AS $$
DECLARE
  v_business_id UUID;
  v_invoice RECORD;
  v_amt NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_payment_id UUID;
BEGIN
  SELECT business_id INTO v_business_id
  FROM public.invoices
  WHERE id = p_invoice_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Invoice not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied or record not found';
    END IF;
  END IF;

  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_invoice.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment against a cancelled invoice';
  END IF;

  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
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

  PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
  BEGIN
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
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

  PERFORM private.enter_manual_edit_bypass('invoices', v_invoice.id);
  BEGIN
    UPDATE public.invoices
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = NOW()
    WHERE id = v_invoice.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('invoices', v_invoice.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('invoices', v_invoice.id);

  RETURN jsonb_build_object(
    'payment_id', v_payment_id,
    'invoice_id', v_invoice.id,
    'new_paid_amount', v_new_paid,
    'status', v_new_status
  );
END;
$$;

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
SET search_path = public, private
AS $$
DECLARE
  v_pay_amount NUMERIC(14,2);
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
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied for business %', p_business_id;
    END IF;
  END IF;

  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  v_pay_amount := ROUND(p_amount, 2);
  IF v_pay_amount IS NULL OR v_pay_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RAISE EXCEPTION 'p_allocations must be a JSON array';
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
    v_pay_amount,
    v_pay_amount,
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
      IF NULLIF(TRIM(v_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_alloc->>'amount'), '') IS NULL THEN
        RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
      END IF;

      v_alloc_invoice_id := (v_alloc->>'invoice_id')::UUID;
      v_alloc_amount := ROUND((v_alloc->>'amount')::NUMERIC, 2);

      IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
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
      IF v_total_allocated > v_pay_amount THEN
        RAISE EXCEPTION 'Total allocations (%) exceed payment amount (%)', v_total_allocated, v_pay_amount;
      END IF;

      PERFORM private.enter_manual_edit_bypass('payment_allocations', v_payment_id);
      BEGIN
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
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payment_allocations', v_payment_id);

      v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSE
        v_new_status := 'partially_paid';
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices', v_alloc_invoice_id);
      BEGIN
        UPDATE public.invoices
        SET paid_amount = v_new_paid,
            status = v_new_status,
            updated_at = now()
        WHERE id = v_alloc_invoice_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
    END LOOP;

    PERFORM private.enter_manual_edit_bypass('payments', v_payment_id);
    BEGIN
      UPDATE public.payments
      SET unallocated_amount = ROUND(v_pay_amount - v_total_allocated, 2)
      WHERE id = v_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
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
SET search_path = public, private
AS $$
DECLARE
  v_business_id UUID;
  v_pay RECORD;
  v_inv RECORD;
  v_alloc_amount NUMERIC(14,2);
  v_inv_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_new_unallocated NUMERIC(14,2);
  v_distinct_invoices INTEGER := 0;
BEGIN
  IF p_amount IS NULL THEN
    RAISE EXCEPTION 'Allocation amount must be greater than zero';
  END IF;

  v_alloc_amount := ROUND(p_amount, 2);
  IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
    RAISE EXCEPTION 'Allocation amount must be greater than zero';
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

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_pay.is_cancelled THEN
    RAISE EXCEPTION 'Cannot allocate a cancelled payment';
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

  -- Intentionally do NOT bypass `payment_allocations` edit trigger for user calls
  -- so manual allocation of a Tally receipt flags `manually_edited_after_sync = true`.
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

  PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
  BEGIN
    UPDATE public.invoices
    SET paid_amount = v_new_paid,
        status = v_new_status,
        updated_at = now()
    WHERE id = v_inv.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);

  v_new_unallocated := ROUND(v_pay.unallocated_amount - v_alloc_amount, 2);

  SELECT COUNT(DISTINCT invoice_id) INTO v_distinct_invoices
  FROM public.payment_allocations
  WHERE payment_id = v_pay.id;

  PERFORM private.enter_manual_edit_bypass('payments', v_pay.id);
  BEGIN
    UPDATE public.payments
    SET unallocated_amount = v_new_unallocated,
        invoice_id = CASE
          WHEN v_distinct_invoices = 1 AND v_new_unallocated = 0 THEN v_inv.id
          WHEN v_distinct_invoices > 1 THEN NULL
          ELSE v_pay.invoice_id
        END,
        manually_edited_after_sync = CASE
          WHEN v_pay.source = 'tally' AND NOT public.is_service_role_request() THEN true
          ELSE v_pay.manually_edited_after_sync
        END
    WHERE id = v_pay.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payments', v_pay.id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payments', v_pay.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_payment_with_allocations(p_payment_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_id UUID;
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
  v_allocated_sum NUMERIC(14,2) := 0;
  v_legacy_allocated NUMERIC(14,2);
  v_remaining_active_allocs NUMERIC(14,2);
BEGIN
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

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  -- Idempotent guard: never reverse an already-cancelled/reversed payment twice
  IF v_pay.is_cancelled THEN
    RETURN;
  END IF;

  -- Lock allocations and validate payment accounting invariant before mutating invoices
  FOR v_alloc IN
    SELECT *
    FROM public.payment_allocations
    WHERE payment_id = p_payment_id
    ORDER BY invoice_id
    FOR UPDATE
  LOOP
    v_has_allocations := true;
    v_allocated_sum := ROUND(v_allocated_sum + v_alloc.allocated_amount, 2);
  END LOOP;

  IF v_has_allocations THEN
    IF ROUND(v_allocated_sum + COALESCE(v_pay.unallocated_amount, 0), 2) <> ROUND(v_pay.amount, 2) THEN
      RAISE EXCEPTION 'Accounting integrity error: payment % allocations (%) + unallocated (%) do not match amount (%)',
        p_payment_id, v_allocated_sum, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
    END IF;

    FOR v_alloc IN
      SELECT *
      FROM public.payment_allocations
      WHERE payment_id = p_payment_id
      ORDER BY invoice_id
    LOOP
      SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Accounting integrity error: allocation references missing invoice %', v_alloc.invoice_id;
      END IF;

      IF v_inv.status = 'cancelled' THEN
        RAISE EXCEPTION 'Accounting integrity error: cannot reverse active allocation on cancelled invoice %', v_inv.invoice_number;
      END IF;

      IF v_inv.paid_amount < v_alloc.allocated_amount THEN
        RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below allocation (%)',
          v_inv.invoice_number, v_inv.paid_amount, v_alloc.allocated_amount;
      END IF;

      v_new_paid := ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2);

      SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
      FROM public.payment_allocations pa
      JOIN public.payments p ON p.id = pa.payment_id
      WHERE pa.invoice_id = v_inv.id
        AND pa.payment_id <> p_payment_id
        AND NOT p.is_cancelled;

      IF v_new_paid < v_remaining_active_allocs THEN
        RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
          v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
      END IF;

      IF v_new_paid >= v_inv.total_amount THEN
        v_new_status := 'paid';
      ELSIF v_inv.due_date IS NOT NULL
        AND v_inv.due_date_status NOT IN ('missing', 'unknown')
        AND v_inv.due_date < CURRENT_DATE THEN
        v_new_status := 'overdue';
      ELSIF v_new_paid > 0 THEN
        v_new_status := 'partially_paid';
      ELSE
        v_new_status := 'unpaid';
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
      BEGIN
        UPDATE public.invoices
        SET paid_amount = v_new_paid,
            status = v_new_status,
            updated_at = now()
        WHERE id = v_inv.id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
    END LOOP;
  ELSIF v_pay.invoice_id IS NOT NULL THEN
    -- Legacy 1-to-1 baseline payment without payment_allocations rows
    IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
      RAISE EXCEPTION 'Accounting integrity error: legacy 1-to-1 payment % has non-zero unallocated_amount (%) without allocation rows',
        p_payment_id, v_pay.unallocated_amount;
    END IF;

    v_legacy_allocated := ROUND(v_pay.amount, 2);
    SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Accounting integrity error: payment references missing invoice %', v_pay.invoice_id;
    END IF;

    IF v_inv.status = 'cancelled' THEN
      RAISE EXCEPTION 'Accounting integrity error: cannot reverse payment against cancelled invoice %', v_inv.invoice_number;
    END IF;

    IF v_inv.paid_amount < v_legacy_allocated THEN
      RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below legacy payment amount (%)',
        v_inv.invoice_number, v_inv.paid_amount, v_legacy_allocated;
    END IF;

    v_new_paid := ROUND(v_inv.paid_amount - v_legacy_allocated, 2);

    SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
    FROM public.payment_allocations pa
    JOIN public.payments p ON p.id = pa.payment_id
    WHERE pa.invoice_id = v_inv.id
      AND NOT p.is_cancelled;

    IF v_new_paid < v_remaining_active_allocs THEN
      RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
        v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
    END IF;

    IF v_new_paid >= v_inv.total_amount THEN
      v_new_status := 'paid';
    ELSIF v_inv.due_date IS NOT NULL
      AND v_inv.due_date_status NOT IN ('missing', 'unknown')
      AND v_inv.due_date < CURRENT_DATE THEN
      v_new_status := 'overdue';
    ELSIF v_new_paid > 0 THEN
      v_new_status := 'partially_paid';
    ELSE
      v_new_status := 'unpaid';
    END IF;

    PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
    BEGIN
      UPDATE public.invoices
      SET paid_amount = v_new_paid,
          status = v_new_status,
          updated_at = now()
      WHERE id = v_inv.id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
  ELSE
    -- Unallocated receipt: validate full amount is unallocated
    IF ROUND(COALESCE(v_pay.unallocated_amount, 0), 2) <> ROUND(v_pay.amount, 2) THEN
      RAISE EXCEPTION 'Accounting integrity error: unallocated payment % unallocated_amount (%) does not match amount (%)',
        p_payment_id, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
    END IF;
  END IF;

  PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
  BEGIN
    DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

  -- Preserve payment row for financial audit history while marking reversed/cancelled
  PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
  BEGIN
    UPDATE public.payments
    SET is_cancelled = true,
        cancelled_at = COALESCE(cancelled_at, now()),
        cancel_reason = COALESCE(NULLIF(TRIM(cancel_reason), ''), 'Reversed in RecoverFlow'),
        unallocated_amount = 0,
        invoice_id = NULL,
        manually_edited_after_sync = CASE
          WHEN source = 'tally' AND NOT public.is_service_role_request() THEN true
          ELSE manually_edited_after_sync
        END
    WHERE id = p_payment_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.reverse_invoice_payment(p_payment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_id UUID;
  v_payment RECORD;
  v_alloc_invoice_count INTEGER := 0;
  v_single_invoice_id UUID := NULL;
  v_was_cancelled BOOLEAN := false;
  v_inv RECORD;
BEGIN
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

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  v_was_cancelled := COALESCE(v_payment.is_cancelled, false);

  SELECT COUNT(DISTINCT invoice_id), MIN(invoice_id::text)::uuid
  INTO v_alloc_invoice_count, v_single_invoice_id
  FROM public.payment_allocations
  WHERE payment_id = p_payment_id;

  IF v_alloc_invoice_count = 0 THEN
    v_single_invoice_id := v_payment.invoice_id;
  ELSIF v_alloc_invoice_count > 1 THEN
    v_single_invoice_id := NULL;
  END IF;

  -- Always delegate to allocation-aware, accounting-strict, idempotent reversal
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
SET search_path = public, private
AS $$
DECLARE
  v_pay_amount NUMERIC(14,2);
  v_pay RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_new_alloc JSONB;
  v_alloc_invoice_id UUID;
  v_alloc_amount NUMERIC(14,2);
  v_total_allocated NUMERIC(14,2) := 0;
  v_prior_allocated_sum NUMERIC(14,2) := 0;
  v_remaining NUMERIC(14,2);
  v_new_paid NUMERIC(14,2);
  v_new_status TEXT;
  v_has_allocations BOOLEAN := false;
  v_has_manual_alloc BOOLEAN := false;
  v_single_invoice_id UUID := NULL;
  v_alloc_count INTEGER := 0;
  v_legacy_allocated NUMERIC(14,2);
  v_remaining_active_allocs NUMERIC(14,2);
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  SELECT * INTO v_pay FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_pay.business_id <> p_business_id THEN
    RAISE EXCEPTION 'Cross-business payment update rejected';
  END IF;

  -- Idempotent cancellation if already cancelled in RecoverFlow and Tally
  IF v_pay.is_cancelled AND p_is_cancelled THEN
    PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
    BEGIN
      UPDATE public.payments
      SET source_hash = p_source_hash
      WHERE id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
    RETURN jsonb_build_object('status', 'cancelled', 'payment_id', p_payment_id);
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

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) <> 'array' THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', 'Invalid allocations payload');
  END IF;

  BEGIN
    IF NOT v_pay.is_cancelled THEN
      FOR v_alloc IN
        SELECT *
        FROM public.payment_allocations
        WHERE payment_id = p_payment_id
        ORDER BY invoice_id
        FOR UPDATE
      LOOP
        v_has_allocations := true;
        v_prior_allocated_sum := ROUND(v_prior_allocated_sum + v_alloc.allocated_amount, 2);
      END LOOP;

      IF v_has_allocations THEN
        IF ROUND(v_prior_allocated_sum + COALESCE(v_pay.unallocated_amount, 0), 2) <> ROUND(v_pay.amount, 2) THEN
          RAISE EXCEPTION 'Accounting integrity error: existing allocations (%) + unallocated (%) do not match payment amount (%)',
            v_prior_allocated_sum, COALESCE(v_pay.unallocated_amount, 0), v_pay.amount;
        END IF;

        FOR v_alloc IN
          SELECT *
          FROM public.payment_allocations
          WHERE payment_id = p_payment_id
          ORDER BY invoice_id
        LOOP
          SELECT * INTO v_inv FROM public.invoices WHERE id = v_alloc.invoice_id FOR UPDATE;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'Accounting integrity error: allocation references missing invoice %', v_alloc.invoice_id;
          END IF;

          IF v_inv.status = 'cancelled' THEN
            RAISE EXCEPTION 'Accounting integrity error: cannot reverse active allocation on cancelled invoice %', v_inv.invoice_number;
          END IF;

          IF v_inv.paid_amount < v_alloc.allocated_amount THEN
            RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below allocation (%)',
              v_inv.invoice_number, v_inv.paid_amount, v_alloc.allocated_amount;
          END IF;

          v_new_paid := ROUND(v_inv.paid_amount - v_alloc.allocated_amount, 2);

          SELECT COALESCE(SUM(pa.allocated_amount), 0.00) INTO v_remaining_active_allocs
          FROM public.payment_allocations pa
          JOIN public.payments p ON p.id = pa.payment_id
          WHERE pa.invoice_id = v_inv.id
            AND pa.payment_id <> p_payment_id
            AND NOT p.is_cancelled;

          IF v_new_paid < v_remaining_active_allocs THEN
            RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) would fall below active allocations (%)',
              v_inv.invoice_number, v_new_paid, v_remaining_active_allocs;
          END IF;

          IF v_new_paid >= v_inv.total_amount THEN
            v_new_status := 'paid';
          ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
            v_new_status := 'overdue';
          ELSIF v_new_paid > 0 THEN
            v_new_status := 'partially_paid';
          ELSE
            v_new_status := 'unpaid';
          END IF;

          PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
          BEGIN
            UPDATE public.invoices
            SET paid_amount = v_new_paid,
                status = v_new_status,
                updated_at = now()
            WHERE id = v_inv.id;
          EXCEPTION WHEN OTHERS THEN
            PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
            RAISE;
          END;
          PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
        END LOOP;
      ELSIF v_pay.invoice_id IS NOT NULL THEN
        IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
          RAISE EXCEPTION 'Accounting integrity error: legacy 1-to-1 payment % has non-zero unallocated_amount (%)',
            p_payment_id, v_pay.unallocated_amount;
        END IF;

        v_legacy_allocated := ROUND(v_pay.amount, 2);
        SELECT * INTO v_inv FROM public.invoices WHERE id = v_pay.invoice_id FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Accounting integrity error: payment references missing invoice %', v_pay.invoice_id;
        END IF;

        IF v_inv.status = 'cancelled' THEN
          RAISE EXCEPTION 'Accounting integrity error: cannot reverse payment against cancelled invoice %', v_inv.invoice_number;
        END IF;

        IF v_inv.paid_amount < v_legacy_allocated THEN
          RAISE EXCEPTION 'Accounting integrity error: invoice % paid_amount (%) is below legacy payment amount (%)',
            v_inv.invoice_number, v_inv.paid_amount, v_legacy_allocated;
        END IF;

        v_new_paid := ROUND(v_inv.paid_amount - v_legacy_allocated, 2);

        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
          v_new_status := 'overdue';
        ELSIF v_new_paid > 0 THEN
          v_new_status := 'partially_paid';
        ELSE
          v_new_status := 'unpaid';
        END IF;

        PERFORM private.enter_manual_edit_bypass('invoices', v_inv.id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = now()
          WHERE id = v_inv.id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices', v_inv.id);
      END IF;
    END IF;

    PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
    BEGIN
      DELETE FROM public.payment_allocations WHERE payment_id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

    IF p_is_cancelled THEN
      PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
      BEGIN
        UPDATE public.payments
        SET is_cancelled = true,
            cancelled_at = COALESCE(cancelled_at, now()),
            cancel_reason = 'Cancelled in TallyPrime',
            unallocated_amount = 0,
            invoice_id = NULL,
            source_hash = p_source_hash
        WHERE id = p_payment_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);

      RETURN jsonb_build_object('status', 'cancelled', 'payment_id', p_payment_id);
    END IF;

    IF p_amount IS NULL THEN
      RAISE EXCEPTION 'Updated receipt amount must be greater than zero';
    END IF;

    v_pay_amount := ROUND(p_amount, 2);
    IF v_pay_amount IS NULL OR v_pay_amount <= 0 THEN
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
        IF NULLIF(TRIM(v_new_alloc->>'invoice_id'), '') IS NULL OR NULLIF(TRIM(v_new_alloc->>'amount'), '') IS NULL THEN
          RAISE EXCEPTION 'Each allocation must specify invoice_id and amount';
        END IF;

        v_alloc_invoice_id := (v_new_alloc->>'invoice_id')::UUID;
        v_alloc_amount := ROUND((v_new_alloc->>'amount')::NUMERIC, 2);

        IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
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
        IF v_total_allocated > v_pay_amount THEN
          RAISE EXCEPTION 'Total allocations (%) exceed receipt amount (%)', v_total_allocated, v_pay_amount;
        END IF;

        PERFORM private.enter_manual_edit_bypass('payment_allocations', p_payment_id);
        BEGIN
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
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('payment_allocations', p_payment_id);

        v_new_paid := ROUND(v_inv.paid_amount + v_alloc_amount, 2);
        IF v_new_paid >= v_inv.total_amount THEN
          v_new_status := 'paid';
        ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status NOT IN ('missing', 'unknown') AND v_inv.due_date < CURRENT_DATE THEN
          v_new_status := 'overdue';
        ELSE
          v_new_status := 'partially_paid';
        END IF;

        PERFORM private.enter_manual_edit_bypass('invoices', v_alloc_invoice_id);
        BEGIN
          UPDATE public.invoices
          SET paid_amount = v_new_paid,
              status = v_new_status,
              updated_at = now()
          WHERE id = v_alloc_invoice_id;
        EXCEPTION WHEN OTHERS THEN
          PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
          RAISE;
        END;
        PERFORM private.exit_manual_edit_bypass('invoices', v_alloc_invoice_id);
      END LOOP;
    END IF;

    PERFORM private.enter_manual_edit_bypass('payments', p_payment_id);
    BEGIN
      UPDATE public.payments
      SET customer_id = p_customer_id,
          invoice_id = v_single_invoice_id,
          amount = v_pay_amount,
          unallocated_amount = ROUND(v_pay_amount - v_total_allocated, 2),
          payment_date = p_payment_date,
          payment_method = COALESCE(NULLIF(TRIM(p_payment_method), ''), 'Other'),
          transaction_reference = NULLIF(TRIM(p_transaction_reference), ''),
          notes = NULLIF(TRIM(p_notes), ''),
          is_cancelled = false,
          cancelled_at = NULL,
          cancel_reason = NULL,
          source_hash = p_source_hash
      WHERE id = p_payment_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', p_payment_id);

    RETURN jsonb_build_object(
      'status', 'updated',
      'payment_id', p_payment_id,
      'unallocated_amount', ROUND(v_pay_amount - v_total_allocated, 2)
    );
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('status', 'allocation_conflict', 'reason', SQLERRM);
  END;
END;
$$;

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
  inv2_id UUID;
  inv3_id UUID;
  inv4_id UUID;
  inv5_id UUID;
  pay2_id UUID;
  pay4_id UUID;
BEGIN
  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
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

  INSERT INTO public.payments (business_id, customer_id, invoice_id, amount, unallocated_amount, payment_date, payment_method, transaction_reference, notes)
  VALUES (p_business_id, c4_id, inv4_id, 56640.00, 0.00, CURRENT_DATE - INTERVAL '8 days', 'Bank Transfer', 'NEFT-HDFC000129-9941', 'Full payment received into Current A/c')
  RETURNING id INTO pay4_id;

  PERFORM private.enter_manual_edit_bypass('payment_allocations', pay4_id);
  BEGIN
    INSERT INTO public.payment_allocations (business_id, payment_id, invoice_id, allocated_amount, source)
    VALUES (p_business_id, pay4_id, inv4_id, 56640.00, 'manual');
  EXCEPTION WHEN OTHERS THEN
    PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);
    RAISE;
  END;
  PERFORM private.exit_manual_edit_bypass('payment_allocations', pay4_id);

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
  SET next_invoice_number = GREATEST(COALESCE(next_invoice_number, 1001), 1006),
      updated_at = now()
  WHERE business_id = p_business_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_sync_field_conflict(
  p_conflict_id UUID,
  p_decision TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_business_id UUID;
  v_conf RECORD;
  v_inv RECORD;
  v_new_total NUMERIC(14,2);
  v_new_date DATE;
  v_parts TEXT[];
  v_op_main TEXT[];
  v_op_amt NUMERIC(14,2);
  v_op_dir TEXT;
  v_op_date DATE;
BEGIN
  IF p_decision NOT IN ('accepted_tally', 'kept_manual', 'dismissed') THEN
    RAISE EXCEPTION 'Invalid conflict resolution decision';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.sync_field_conflicts
  WHERE id = p_conflict_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Conflict record not found';
    END IF;
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF auth.uid() IS NULL OR NOT public.user_is_business_admin(v_business_id) THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_conf FROM public.sync_field_conflicts WHERE id = p_conflict_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_conf.status <> 'pending' THEN
    RAISE EXCEPTION 'Conflict is already resolved';
  END IF;

  IF p_decision = 'accepted_tally' THEN
    IF v_conf.entity_type = 'customer' THEN
      PERFORM private.enter_manual_edit_bypass('customers', v_conf.internal_record_id);
      BEGIN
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
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('customers', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('customers', v_conf.internal_record_id);
    ELSIF v_conf.entity_type = 'invoice' THEN
      SELECT * INTO v_inv
      FROM public.invoices
      WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Linked invoice not found';
      END IF;

      IF v_conf.field_name = 'total_amount' THEN
        IF NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN
          RAISE EXCEPTION 'Cannot accept empty total_amount';
        END IF;
        BEGIN
          v_new_total := ROUND(TRIM(v_conf.incoming_value)::NUMERIC, 2);
        EXCEPTION WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'Malformed numeric total_amount in conflict record';
        END;
        IF v_new_total < 0 THEN
          RAISE EXCEPTION 'Invoice total_amount cannot be negative';
        END IF;
        IF v_new_total < v_inv.paid_amount THEN
          RAISE EXCEPTION 'Cannot accept Tally total (%) below already-paid amount (%)',
            v_new_total, v_inv.paid_amount;
        END IF;
      END IF;

      IF v_conf.field_name = 'invoice_date' AND NULLIF(TRIM(v_conf.incoming_value), '') IS NOT NULL THEN
        BEGIN
          v_new_date := TRIM(v_conf.incoming_value)::DATE;
        EXCEPTION WHEN OTHERS THEN
          RAISE EXCEPTION 'Malformed invoice_date in conflict record';
        END;
      ELSIF v_conf.field_name = 'due_date' AND NULLIF(TRIM(v_conf.incoming_value), '') IS NOT NULL THEN
        BEGIN
          v_new_date := TRIM(v_conf.incoming_value)::DATE;
        EXCEPTION WHEN OTHERS THEN
          RAISE EXCEPTION 'Malformed due_date in conflict record';
        END;
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices', v_conf.internal_record_id);
      BEGIN
        UPDATE public.invoices
        SET
          invoice_date = CASE WHEN v_conf.field_name = 'invoice_date' AND v_new_date IS NOT NULL THEN v_new_date ELSE invoice_date END,
          due_date = CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN NULL ELSE v_new_date END) ELSE due_date END,
          due_date_status = CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN 'missing' ELSE 'actual' END) ELSE due_date_status END,
          due_date_source = CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN 'missing' ELSE 'tally_bill' END) ELSE due_date_source END,
          total_amount = CASE WHEN v_conf.field_name = 'total_amount' THEN v_new_total ELSE total_amount END,
          description = CASE WHEN v_conf.field_name = 'description' THEN NULLIF(v_conf.incoming_value, '') ELSE description END,
          status = CASE
            WHEN status = 'cancelled' THEN 'cancelled'
            WHEN paid_amount >= (CASE WHEN v_conf.field_name = 'total_amount' THEN v_new_total ELSE total_amount END) THEN 'paid'
            WHEN (CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN NULL ELSE v_new_date END) ELSE due_date END) IS NOT NULL
              AND (CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN 'missing' ELSE 'actual' END) ELSE due_date_status END) NOT IN ('missing', 'unknown')
              AND (CASE WHEN v_conf.field_name = 'due_date' THEN (CASE WHEN NULLIF(TRIM(v_conf.incoming_value), '') IS NULL THEN NULL ELSE v_new_date END) ELSE due_date END) < CURRENT_DATE THEN 'overdue'
            WHEN paid_amount > 0 THEN 'partially_paid'
            ELSE 'unpaid'
          END,
          manually_edited_fields = array_remove(manually_edited_fields, v_conf.field_name),
          field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), ARRAY[v_conf.field_name], '"tally"'::jsonb),
          manually_edited_after_sync = CASE WHEN array_length(array_remove(manually_edited_fields, v_conf.field_name), 1) IS NULL THEN false ELSE true END,
          updated_at = now()
        WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices', v_conf.internal_record_id);
    ELSIF v_conf.entity_type = 'opening_balance' THEN
      v_parts := string_to_array(COALESCE(v_conf.incoming_value, '0 debit'), '|');
      v_op_main := string_to_array(TRIM(COALESCE(v_parts[1], '0 debit')), ' ');
      BEGIN
        v_op_amt := ROUND(COALESCE(v_op_main[1]::NUMERIC, 0), 2);
      EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'Malformed opening balance amount in conflict record';
      END;
      IF v_op_amt < 0 THEN
        RAISE EXCEPTION 'Opening balance amount cannot be negative';
      END IF;
      v_op_dir := CASE WHEN COALESCE(v_op_main[2], 'debit') IN ('debit', 'credit') THEN v_op_main[2] ELSE 'debit' END;
      BEGIN
        v_op_date := NULLIF(TRIM(COALESCE(v_parts[2], '')), '')::DATE;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Malformed opening balance date in conflict record';
      END;

      PERFORM private.enter_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
      BEGIN
        UPDATE public.customer_opening_balances
        SET amount = v_op_amt,
            direction = v_op_dir,
            effective_date = COALESCE(v_op_date, effective_date),
            manually_edited_after_sync = false,
            updated_at = now()
        WHERE id = v_conf.internal_record_id AND business_id = v_conf.business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('customer_opening_balances', v_conf.internal_record_id);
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

-- ----------------------------------------------------------------------------
-- 3. Harden `business_settings`, Business Ownership, & Tally Edit Triggers
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_business_settings_admin_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF public.is_service_role_request() OR public.user_is_business_admin(OLD.business_id) THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.invoice_prefix IS DISTINCT FROM OLD.invoice_prefix
     OR NEW.default_payment_terms_days IS DISTINCT FROM OLD.default_payment_terms_days
     OR NEW.default_tax_rate IS DISTINCT FROM OLD.default_tax_rate
     OR NEW.whatsapp_template IS DISTINCT FROM OLD.whatsapp_template
     OR NEW.signature_text IS DISTINCT FROM OLD.signature_text THEN
    RAISE EXCEPTION 'Only business owners or admins may modify business settings';
  END IF;

  IF NEW.next_invoice_number IS NULL OR NEW.next_invoice_number < 1 THEN
    RAISE EXCEPTION 'Only business owners or admins may clear or invalidate next_invoice_number';
  END IF;

  IF OLD.next_invoice_number IS NOT NULL AND NEW.next_invoice_number < OLD.next_invoice_number THEN
    RAISE EXCEPTION 'Only business owners or admins may decrease next_invoice_number';
  END IF;

  RETURN NEW;
END;
$$;

-- Protect `businesses.owner_id` against admin takeover
DROP POLICY IF EXISTS "businesses_update" ON public.businesses;
CREATE POLICY "businesses_update" ON public.businesses
  FOR UPDATE TO authenticated
  USING (
    owner_id = auth.uid()
    OR public.user_is_business_admin(id)
  )
  WITH CHECK (
    owner_id = auth.uid()
    OR public.user_is_business_admin(id)
  );

CREATE OR REPLACE FUNCTION public.protect_business_owner_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    IF NOT public.is_service_role_request() AND auth.uid() IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION 'Only the current business owner may transfer business ownership';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_business_owner_id ON public.businesses;
CREATE TRIGGER trg_protect_business_owner_id
  BEFORE UPDATE OF owner_id ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_business_owner_id();

CREATE OR REPLACE FUNCTION public.protect_tally_customer_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
BEGIN
  IF public.is_service_role_request() OR private.is_manual_edit_bypass_active('customers', OLD.id) THEN
    RETURN NEW;
  END IF;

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

CREATE OR REPLACE FUNCTION public.protect_tally_invoice_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  IF public.is_service_role_request() OR private.is_manual_edit_bypass_active('invoices', OLD.id) THEN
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

CREATE OR REPLACE FUNCTION public.protect_tally_opening_balance_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
BEGIN
  IF public.is_service_role_request() OR private.is_manual_edit_bypass_active('customer_opening_balances', OLD.id) THEN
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

CREATE OR REPLACE FUNCTION public.protect_tally_payment_manual_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_edited TEXT[] := COALESCE(NEW.manually_edited_fields, OLD.manually_edited_fields, '{}'::TEXT[]);
  v_sources JSONB := COALESCE(NEW.field_sources, OLD.field_sources, '{}'::JSONB);
  v_protected_changed BOOLEAN := false;
BEGIN
  IF public.is_service_role_request() OR private.is_manual_edit_bypass_active('payments', OLD.id) THEN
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

CREATE OR REPLACE FUNCTION public.protect_tally_payment_allocation_edits()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_payment_id UUID;
BEGIN
  v_payment_id := COALESCE(NEW.payment_id, OLD.payment_id);

  IF public.is_service_role_request() OR private.is_manual_edit_bypass_active('payment_allocations', v_payment_id) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF v_payment_id IS NOT NULL AND (TG_OP IN ('UPDATE', 'DELETE') OR COALESCE(NEW.source, 'manual') <> 'tally') THEN
    PERFORM private.enter_manual_edit_bypass('payments', v_payment_id);
    BEGIN
      UPDATE public.payments
      SET manually_edited_after_sync = true,
          manually_edited_fields = CASE
            WHEN 'allocations' = ANY(COALESCE(manually_edited_fields, '{}'::TEXT[])) THEN COALESCE(manually_edited_fields, '{}'::TEXT[])
            ELSE array_append(COALESCE(manually_edited_fields, '{}'::TEXT[]), 'allocations')
          END,
          field_sources = jsonb_set(COALESCE(field_sources, '{}'::jsonb), '{allocations}', '"manual"'::jsonb)
      WHERE id = v_payment_id
        AND source = 'tally';
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('payments', v_payment_id);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Prevent Direct Financial Table Mutations (payments & payment_allocations)
-- ----------------------------------------------------------------------------

DROP POLICY IF EXISTS "payments_all" ON public.payments;
DROP POLICY IF EXISTS "payments_write" ON public.payments;
DROP POLICY IF EXISTS "payments_select" ON public.payments;
CREATE POLICY "payments_select" ON public.payments
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

DROP POLICY IF EXISTS "payment_allocations_all" ON public.payment_allocations;
DROP POLICY IF EXISTS "payment_allocations_write" ON public.payment_allocations;
DROP POLICY IF EXISTS "payment_allocations_select" ON public.payment_allocations;
CREATE POLICY "payment_allocations_select" ON public.payment_allocations
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;
GRANT ALL ON TABLE public.payments TO service_role;

REVOKE ALL ON TABLE public.payment_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.payment_allocations TO authenticated;
GRANT ALL ON TABLE public.payment_allocations TO service_role;

-- Ensure 001/002 RLS policies explicitly scope to `TO authenticated`
DROP POLICY IF EXISTS "import_batches_select" ON public.import_batches;
CREATE POLICY "import_batches_select" ON public.import_batches
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "import_batches_insert" ON public.import_batches;
CREATE POLICY "import_batches_insert" ON public.import_batches
  FOR INSERT TO authenticated WITH CHECK (public.user_can_write_business(business_id));
DROP POLICY IF EXISTS "import_batches_update" ON public.import_batches;
CREATE POLICY "import_batches_update" ON public.import_batches
  FOR UPDATE TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "opening_balances_select" ON public.customer_opening_balances;
CREATE POLICY "opening_balances_select" ON public.customer_opening_balances
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "opening_balances_write" ON public.customer_opening_balances;
CREATE POLICY "opening_balances_write" ON public.customer_opening_balances
  FOR ALL TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "integration_connections_select" ON public.integration_connections;
CREATE POLICY "integration_connections_select" ON public.integration_connections
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "integration_connections_write" ON public.integration_connections;
CREATE POLICY "integration_connections_write" ON public.integration_connections
  FOR ALL TO authenticated USING (public.user_is_business_admin(business_id)) WITH CHECK (public.user_is_business_admin(business_id));

DROP POLICY IF EXISTS "tally_pairing_codes_write" ON public.tally_pairing_codes;
CREATE POLICY "tally_pairing_codes_write" ON public.tally_pairing_codes
  FOR ALL TO authenticated USING (public.user_is_business_admin(business_id)) WITH CHECK (public.user_is_business_admin(business_id));

DROP POLICY IF EXISTS "sync_agents_select" ON public.sync_agents;
CREATE POLICY "sync_agents_select" ON public.sync_agents
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "sync_agents_write" ON public.sync_agents;
CREATE POLICY "sync_agents_write" ON public.sync_agents
  FOR ALL TO authenticated USING (public.user_is_business_admin(business_id)) WITH CHECK (public.user_is_business_admin(business_id));

DROP POLICY IF EXISTS "source_mappings_select" ON public.source_mappings;
CREATE POLICY "source_mappings_select" ON public.source_mappings
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "source_mappings_write" ON public.source_mappings;
CREATE POLICY "source_mappings_write" ON public.source_mappings
  FOR ALL TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "sync_logs_select" ON public.sync_logs;
CREATE POLICY "sync_logs_select" ON public.sync_logs
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "sync_logs_write" ON public.sync_logs;
CREATE POLICY "sync_logs_write" ON public.sync_logs
  FOR ALL TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "sync_checkpoints_select" ON public.sync_checkpoints;
CREATE POLICY "sync_checkpoints_select" ON public.sync_checkpoints
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "sync_checkpoints_write" ON public.sync_checkpoints;
CREATE POLICY "sync_checkpoints_write" ON public.sync_checkpoints
  FOR ALL TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "reconciliation_issues_select" ON public.reconciliation_issues;
CREATE POLICY "reconciliation_issues_select" ON public.reconciliation_issues
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "reconciliation_issues_write" ON public.reconciliation_issues;
CREATE POLICY "reconciliation_issues_write" ON public.reconciliation_issues
  FOR ALL TO authenticated USING (public.user_can_write_business(business_id)) WITH CHECK (public.user_can_write_business(business_id));

DROP POLICY IF EXISTS "sync_field_conflicts_select" ON public.sync_field_conflicts;
CREATE POLICY "sync_field_conflicts_select" ON public.sync_field_conflicts
  FOR SELECT TO authenticated USING (public.user_has_business_access(business_id));
DROP POLICY IF EXISTS "sync_field_conflicts_write" ON public.sync_field_conflicts;
CREATE POLICY "sync_field_conflicts_write" ON public.sync_field_conflicts
  FOR ALL TO authenticated USING (public.user_is_business_admin(business_id)) WITH CHECK (public.user_is_business_admin(business_id));

-- Verify existing data cleanly before adding financial CHECK constraints
DO $$
DECLARE
  v_bad_unalloc INTEGER := 0;
  v_bad_paid_neg INTEGER := 0;
  v_bad_paid_over INTEGER := 0;
BEGIN
  SELECT COUNT(*) INTO v_bad_unalloc
  FROM public.payments
  WHERE unallocated_amount < 0 OR unallocated_amount > amount;

  IF v_bad_unalloc = 0 THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_unallocated_amount_check') THEN
      ALTER TABLE public.payments
        ADD CONSTRAINT payments_unallocated_amount_check
        CHECK (unallocated_amount >= 0 AND unallocated_amount <= amount);
    END IF;
  ELSE
    RAISE WARNING 'Skipped payments_unallocated_amount_check: % existing payment row(s) out of [0, amount] range.', v_bad_unalloc;
  END IF;

  SELECT COUNT(*) INTO v_bad_paid_neg
  FROM public.invoices
  WHERE paid_amount < 0;

  IF v_bad_paid_neg = 0 THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_paid_amount_non_negative_check') THEN
      ALTER TABLE public.invoices
        ADD CONSTRAINT invoices_paid_amount_non_negative_check
        CHECK (paid_amount >= 0);
    END IF;
  ELSE
    RAISE WARNING 'Skipped invoices_paid_amount_non_negative_check: % existing invoice row(s) have negative paid_amount.', v_bad_paid_neg;
  END IF;

  SELECT COUNT(*) INTO v_bad_paid_over
  FROM public.invoices
  WHERE paid_amount > total_amount;

  IF v_bad_paid_over = 0 THEN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_paid_amount_lte_total_check') THEN
      ALTER TABLE public.invoices
        ADD CONSTRAINT invoices_paid_amount_lte_total_check
        CHECK (paid_amount <= total_amount);
    END IF;
  ELSE
    RAISE WARNING 'Skipped invoices_paid_amount_lte_total_check: % existing invoice row(s) have paid_amount > total_amount.', v_bad_paid_over;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Cross-Business Data Isolation & Invoice-Customer Dependency Guards
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.prevent_customer_business_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of customer % is not allowed', OLD.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_customer_business_reassignment ON public.customers;
CREATE TRIGGER trg_prevent_customer_business_reassignment
  BEFORE UPDATE OF business_id ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_customer_business_reassignment();

CREATE OR REPLACE FUNCTION public.validate_invoice_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of invoice % is not allowed', OLD.id;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.customer_id IS DISTINCT FROM OLD.customer_id THEN
    IF EXISTS (SELECT 1 FROM public.payments p WHERE p.invoice_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.invoice_id = OLD.id)
       OR EXISTS (SELECT 1 FROM public.follow_ups f WHERE f.invoice_id = OLD.id AND f.customer_id <> NEW.customer_id) THEN
      RAISE EXCEPTION 'Cannot reassign customer on invoice % while payments, allocations, or follow-ups depend on it', OLD.id;
    END IF;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL THEN
    RAISE EXCEPTION 'Referenced customer % does not exist', NEW.customer_id;
  END IF;

  IF v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: customer % does not belong to business %',
      NEW.customer_id, NEW.business_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_invoice_cross_business ON public.invoices;
CREATE TRIGGER trg_validate_invoice_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_invoice_cross_business();

CREATE OR REPLACE FUNCTION public.validate_payment_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
  v_inv RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of payment % is not allowed', OLD.id;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL THEN
    RAISE EXCEPTION 'Referenced customer % does not exist', NEW.customer_id;
  END IF;

  IF v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: customer % does not belong to business %',
      NEW.customer_id, NEW.business_id;
  END IF;

  IF NEW.invoice_id IS NOT NULL THEN
    SELECT business_id, customer_id INTO v_inv
    FROM public.invoices
    WHERE id = NEW.invoice_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced invoice % does not exist', NEW.invoice_id;
    END IF;

    IF v_inv.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business reference rejected: invoice % does not belong to business %',
        NEW.invoice_id, NEW.business_id;
    END IF;

    IF v_inv.customer_id <> NEW.customer_id THEN
      RAISE EXCEPTION 'Cross-customer reference rejected: invoice % does not belong to customer %',
        NEW.invoice_id, NEW.customer_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_cross_business ON public.payments;
CREATE TRIGGER trg_validate_payment_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id, invoice_id ON public.payments
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_payment_cross_business();

CREATE OR REPLACE FUNCTION public.validate_follow_up_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
  v_inv RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of follow-up % is not allowed', OLD.id;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL THEN
    RAISE EXCEPTION 'Referenced customer % does not exist', NEW.customer_id;
  END IF;

  IF v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: customer % does not belong to business %',
      NEW.customer_id, NEW.business_id;
  END IF;

  IF NEW.invoice_id IS NOT NULL THEN
    SELECT business_id, customer_id INTO v_inv
    FROM public.invoices
    WHERE id = NEW.invoice_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced invoice % does not exist', NEW.invoice_id;
    END IF;

    IF v_inv.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business reference rejected: invoice % does not belong to business %',
        NEW.invoice_id, NEW.business_id;
    END IF;

    IF v_inv.customer_id <> NEW.customer_id THEN
      RAISE EXCEPTION 'Cross-customer reference rejected: invoice % does not belong to customer %',
        NEW.invoice_id, NEW.customer_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_follow_up_cross_business ON public.follow_ups;
CREATE TRIGGER trg_validate_follow_up_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id, invoice_id ON public.follow_ups
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_follow_up_cross_business();

CREATE OR REPLACE FUNCTION public.validate_opening_balance_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cust_business_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'Cross-business reassignment of opening balance % is not allowed', OLD.id;
  END IF;

  SELECT business_id INTO v_cust_business_id
  FROM public.customers
  WHERE id = NEW.customer_id;

  IF v_cust_business_id IS NULL OR v_cust_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected for customer_opening_balances';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_opening_balance_cross_business ON public.customer_opening_balances;
CREATE TRIGGER trg_validate_opening_balance_cross_business
  BEFORE INSERT OR UPDATE OF business_id, customer_id ON public.customer_opening_balances
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_opening_balance_cross_business();

CREATE OR REPLACE FUNCTION public.validate_payment_allocation_cross_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay RECORD;
  v_inv RECORD;
BEGIN
  SELECT business_id, customer_id INTO v_pay
  FROM public.payments
  WHERE id = NEW.payment_id;

  IF NOT FOUND OR v_pay.business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: payment % does not belong to business %',
      NEW.payment_id, NEW.business_id;
  END IF;

  SELECT business_id, customer_id INTO v_inv
  FROM public.invoices
  WHERE id = NEW.invoice_id;

  IF NOT FOUND OR v_inv.business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business reference rejected: invoice % does not belong to business %',
      NEW.invoice_id, NEW.business_id;
  END IF;

  IF v_pay.customer_id <> v_inv.customer_id THEN
    RAISE EXCEPTION 'Cross-customer allocation rejected between payment % and invoice %',
      NEW.payment_id, NEW.invoice_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_allocation_cross_business ON public.payment_allocations;
CREATE TRIGGER trg_validate_payment_allocation_cross_business
  BEFORE INSERT OR UPDATE OF business_id, payment_id, invoice_id ON public.payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_payment_allocation_cross_business();

-- ----------------------------------------------------------------------------
-- 6. Complete RPC, Private Helper, & Trigger Function REVOKE / GRANT Matrix
-- ----------------------------------------------------------------------------

-- Private bypass helpers (never callable by PUBLIC, anon, or authenticated)
REVOKE ALL ON FUNCTION private.enter_manual_edit_bypass(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.exit_manual_edit_bypass(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.is_manual_edit_bypass_active(text, uuid) FROM PUBLIC, anon, authenticated;

-- Public JWT/access helpers
REVOKE ALL ON FUNCTION public.is_service_role_request() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_service_role_request() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_business_member(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_business_member(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.user_has_business_access(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_has_business_access(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.user_can_write_business(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_can_write_business(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.user_is_business_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_is_business_admin(uuid) TO authenticated, service_role;

-- Financial RPCs
REVOKE ALL ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_invoice_payment(uuid, numeric, date, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reverse_invoice_payment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_invoice_payment(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.allocate_existing_payment(uuid, uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_existing_payment(uuid, uuid, numeric) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reverse_payment_with_allocations(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverse_payment_with_allocations(uuid) TO authenticated, service_role;

-- Service-role-only Edge Function RPC
REVOKE ALL ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb) TO service_role;

-- Onboarding / Admin RPCs
REVOKE ALL ON FUNCTION public.seed_demo_business_data(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seed_demo_business_data(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.create_tally_pairing_code(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_tally_pairing_code(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.disconnect_tally_integration(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.disconnect_tally_integration(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.resolve_sync_field_conflict(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_sync_field_conflict(uuid, text) TO authenticated;

-- Trigger functions (not directly invocable via RPC)
REVOKE ALL ON FUNCTION public.enforce_business_settings_admin_fields() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_business_owner_id() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_tally_customer_manual_edits() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_tally_invoice_manual_edits() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_tally_opening_balance_manual_edits() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_tally_payment_manual_edits() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_tally_payment_allocation_edits() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_customer_business_reassignment() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_invoice_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_payment_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_follow_up_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_opening_balance_cross_business() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_payment_allocation_cross_business() FROM PUBLIC, anon, authenticated;
