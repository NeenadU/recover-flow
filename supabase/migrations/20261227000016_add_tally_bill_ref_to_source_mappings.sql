-- Migration 016: Separate Tally Bill Reference Capture & Outbound Snapshot Enforcement
-- Forward-only migration built on top of migrations 000-015.
-- Does NOT modify migrations 000-015 or any applied remote migration.
--
-- Root cause addressed:
--   Inbound Sales voucher sync stores Tally VOUCHERNUMBER in
--   `public.source_mappings.external_reference` (e.g. '1'), while TallyPrime
--   bill-wise allocations require the Tally bill reference (e.g. 'RF-TEST-INV-001').
--   Reading `external_reference` into `tally_bill_ref` caused TallyPrime to record
--   `New Ref` instead of `Agst Ref`.
--
-- Changes:
--   1. Adds `tally_bill_ref TEXT` to `public.source_mappings` (preserving
--      `external_reference` and existing non-Tally / unmigrated mappings).
--   2. Updates `public.sync_upsert_tally_invoice(...)` with optional trailing
--      `p_tally_bill_ref TEXT DEFAULT NULL`, persisting `tally_bill_ref` without
--      overwriting an existing verified value with NULL during incremental sync.
--   3. Updates `private.build_tally_outbound_receipt_snapshot(...)` to read
--      `source_mappings.tally_bill_ref` exclusively and fail closed (22023) when
--      missing, with zero fallback to `invoice_number` or `external_reference`.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Add separate tally_bill_ref column on public.source_mappings
-- ----------------------------------------------------------------------------

ALTER TABLE public.source_mappings
  ADD COLUMN IF NOT EXISTS tally_bill_ref TEXT;

-- ----------------------------------------------------------------------------
-- 2. Update sync_upsert_tally_invoice to persist p_tally_bill_ref safely
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid
);

CREATE OR REPLACE FUNCTION public.sync_upsert_tally_invoice(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_external_id TEXT,
  p_invoice_number TEXT,
  p_customer_id UUID,
  p_invoice_date DATE,
  p_due_date DATE DEFAULT NULL,
  p_due_date_status TEXT DEFAULT 'missing',
  p_due_date_source TEXT DEFAULT 'missing',
  p_explicit_due_date_removed BOOLEAN DEFAULT false,
  p_subtotal NUMERIC DEFAULT 0,
  p_discount NUMERIC DEFAULT 0,
  p_tax_amount NUMERIC DEFAULT 0,
  p_total_amount NUMERIC DEFAULT 0,
  p_description TEXT DEFAULT NULL,
  p_is_cancelled BOOLEAN DEFAULT false,
  p_source_hash TEXT DEFAULT NULL,
  p_external_version BIGINT DEFAULT NULL,
  p_sync_log_id UUID DEFAULT NULL,
  p_tally_bill_ref TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_ext_company TEXT := NULLIF(TRIM(p_external_company_id), '');
  v_ext_id TEXT := NULLIF(TRIM(p_external_id), '');
  v_inv_number TEXT := NULLIF(TRIM(p_invoice_number), '');
  v_tally_bill_ref TEXT := NULLIF(pg_catalog.btrim(p_tally_bill_ref), '');
  v_due_status TEXT := COALESCE(NULLIF(TRIM(p_due_date_status), ''), 'missing');
  v_due_source TEXT := COALESCE(NULLIF(TRIM(p_due_date_source), ''), 'missing');
  v_desc TEXT := COALESCE(NULLIF(TRIM(p_description), ''), 'TallyPrime Sales Voucher');
  v_source_hash TEXT := NULLIF(TRIM(p_source_hash), '');
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_conn public.integration_connections%ROWTYPE;
  v_cust_biz_id UUID;
  v_map public.source_mappings%ROWTYPE;
  v_has_map BOOLEAN := false;
  v_inv public.invoices%ROWTYPE;
  v_dup_inv RECORD;
  v_new_id UUID;
  v_biz_today DATE;
  v_lock_key TEXT;
  v_lock_inv_ids UUID[] := '{}'::UUID[];
  v_reprocess_ok BOOLEAN := false;
  v_grant_check_id UUID;
  v_grant_log_id UUID;
  v_manual_fields TEXT[] := '{}'::TEXT[];
  v_existing_sources JSONB := '{}'::jsonb;
  v_next_sources JSONB := '{}'::jsonb;
  v_conflicts JSONB := '[]'::jsonb;
  v_f TEXT;
  v_inc_val TEXT;
  v_prev_val TEXT;
  v_next_inv_num TEXT;
  v_next_cust_id UUID;
  v_next_inv_date DATE;
  v_next_sub NUMERIC(14,2);
  v_next_disc NUMERIC(14,2);
  v_next_tax NUMERIC(14,2);
  v_next_tot NUMERIC(14,2);
  v_next_desc TEXT;
  v_due_protected BOOLEAN := false;
  v_next_due_date DATE;
  v_next_due_status TEXT;
  v_next_due_source TEXT;
  v_reconcile_note TEXT := NULL;
  v_next_status TEXT;
  v_existing_paid NUMERIC(14,2);
  v_initial_status TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Tally invoice sync requires a valid connection_id';
  END IF;
  IF v_ext_company IS NULL OR v_ext_id IS NULL OR v_inv_number IS NULL OR p_invoice_date IS NULL THEN
    RAISE EXCEPTION 'Missing required Tally invoice identity or invoice_date';
  END IF;
  IF v_source_hash IS NULL THEN
    RAISE EXCEPTION 'Tally invoice source_hash is required';
  END IF;
  IF p_external_version IS NOT NULL AND p_external_version < 0 THEN
    RAISE EXCEPTION 'Tally invoice external_version cannot be negative';
  END IF;

  IF p_subtotal IS NULL OR p_discount IS NULL OR p_tax_amount IS NULL OR p_total_amount IS NULL
     OR p_subtotal = 'NaN'::numeric OR p_subtotal = 'Infinity'::numeric OR p_subtotal = '-Infinity'::numeric
     OR p_discount = 'NaN'::numeric OR p_discount = 'Infinity'::numeric OR p_discount = '-Infinity'::numeric
     OR p_tax_amount = 'NaN'::numeric OR p_tax_amount = 'Infinity'::numeric OR p_tax_amount = '-Infinity'::numeric
     OR p_total_amount = 'NaN'::numeric OR p_total_amount = 'Infinity'::numeric OR p_total_amount = '-Infinity'::numeric THEN
    RAISE EXCEPTION 'Tally invoice % amounts must be finite numbers', v_inv_number;
  END IF;

  IF p_subtotal < 0 OR p_discount < 0 OR p_tax_amount < 0 OR p_total_amount < 0 THEN
    RAISE EXCEPTION 'Tally invoice % amounts cannot be negative', v_inv_number;
  END IF;
  IF p_subtotal > 999999999999.99 OR p_discount > 999999999999.99 OR p_tax_amount > 999999999999.99 OR p_total_amount > 999999999999.99 THEN
    RAISE EXCEPTION 'Tally invoice % amounts exceed maximum numeric bounds', v_inv_number;
  END IF;

  v_sub := pg_catalog.round(p_subtotal, 2);
  v_disc := pg_catalog.round(p_discount, 2);
  v_tax := pg_catalog.round(p_tax_amount, 2);
  v_tot := pg_catalog.round(p_total_amount, 2);

  IF v_disc > v_sub OR pg_catalog.abs(pg_catalog.round(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
    RAISE EXCEPTION 'Tally invoice % arithmetic mismatch (% - % + % != %)', v_inv_number, v_sub, v_disc, v_tax, v_tot;
  END IF;

  IF v_due_status NOT IN ('actual', 'estimated', 'missing') THEN
    RAISE EXCEPTION 'Unsupported incoming due_date_status: %', v_due_status;
  END IF;

  -- L0: Serialize concurrent upserts for the same Tally voucher
  v_lock_key := p_business_id::text || '|inv|' || p_connection_id::text || '|' || v_ext_company || '|' || v_ext_id;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_lock_key));

  -- L1 -> L2 -> L5
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % rejected', p_connection_id;
  END IF;

  IF NULLIF(TRIM(v_conn.external_company_id), '') IS NOT NULL
     AND TRIM(v_conn.external_company_id) <> v_ext_company THEN
    RAISE EXCEPTION 'Cross-company invoice sync rejected: connection % belongs to company %', p_connection_id, v_conn.external_company_id;
  END IF;

  SELECT business_id INTO v_cust_biz_id FROM public.customers WHERE id = p_customer_id FOR KEY SHARE;
  IF NOT FOUND OR v_cust_biz_id <> p_business_id THEN
    RAISE EXCEPTION 'Target customer % does not belong to business %', p_customer_id, p_business_id;
  END IF;

  -- L7: Lock existing source mapping
  SELECT * INTO v_map
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND COALESCE(NULLIF(TRIM(sm.external_company_id), ''), '') = v_ext_company
    AND sm.entity_type = 'invoice'
    AND NULLIF(TRIM(sm.external_id), '') = v_ext_id
  FOR UPDATE;
  v_has_map := FOUND;

  v_biz_today := private.business_local_date(p_business_id);

  IF v_has_map THEN
    -- Collect any potential duplicate-number conflict invoice + mapped invoice to lock L9 sorted
    SELECT id INTO v_dup_inv
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_inv_number)
      AND status <> 'cancelled'
      AND id <> v_map.internal_record_id
    LIMIT 1;

    v_lock_inv_ids := array_append(v_lock_inv_ids, v_map.internal_record_id);
    IF v_dup_inv.id IS NOT NULL THEN
      v_lock_inv_ids := array_append(v_lock_inv_ids, v_dup_inv.id);
    END IF;
    PERFORM 1 FROM public.invoices WHERE id = ANY(v_lock_inv_ids) ORDER BY id FOR UPDATE;

    SELECT * INTO v_inv FROM public.invoices WHERE id = v_map.internal_record_id AND business_id = p_business_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Mapped invoice record % not found', v_map.internal_record_id;
    END IF;
    IF v_inv.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally invoice % cannot be overwritten by Tally sync', v_inv.id;
    END IF;

    -- ALTERID 6-case matrix
    IF v_map.external_version IS NOT NULL THEN
      IF p_external_version IS NULL THEN
        RETURN jsonb_build_object('status', 'unversioned_rejected', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version);
      ELSIF p_external_version < v_map.external_version THEN
        RETURN jsonb_build_object('status', 'stale_ignored', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version, 'incoming_version', p_external_version);
      ELSIF p_external_version = v_map.external_version THEN
        IF v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
          UPDATE public.source_mappings
          SET last_synced_at = pg_catalog.clock_timestamp(),
              tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
          WHERE id = v_map.id;
          RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
        ELSE
          -- Case 2B vs 2C: require active server-verified grant bound strictly to p_sync_log_id
          IF p_sync_log_id IS NOT NULL THEN
            SELECT g.id, sl.id INTO v_grant_check_id, v_grant_log_id
            FROM public.tally_reprocessing_grants g
            JOIN public.sync_logs sl ON sl.id = g.sync_log_id
            WHERE g.business_id = p_business_id
              AND g.connection_id = p_connection_id
              AND g.sync_log_id = p_sync_log_id
              AND g.status = 'active'
              AND pg_catalog.clock_timestamp() < g.expires_at
              AND sl.business_id = p_business_id
              AND sl.connection_id = p_connection_id
              AND sl.status = 'running'
              AND sl.sync_type = g.allowed_sync_type
            FOR SHARE OF g, sl;
            v_reprocess_ok := FOUND;
          END IF;

          IF NOT v_reprocess_ok THEN
            RETURN jsonb_build_object(
              'status', 'version_hash_conflict',
              'internal_record_id', v_inv.id,
              'external_version', v_map.external_version
            );
          END IF;
        END IF;
      END IF;
    ELSE
      -- Stored version is NULL: upgrade if incoming version present, else legacy hash equality
      IF p_external_version IS NULL AND v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
        UPDATE public.source_mappings
        SET last_synced_at = pg_catalog.clock_timestamp(),
            tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
        WHERE id = v_map.id;
        RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
      END IF;
    END IF;

    -- Immutable cancelled check (note matching identical hash already returned 'noop' above)
    IF v_inv.status = 'cancelled' THEN
      RETURN jsonb_build_object(
        'status', 'cancelled_immutable',
        'internal_record_id', v_inv.id,
        'existing_invoice_number', v_inv.invoice_number,
        'has_active_manual_conflict', v_inv.manually_edited_after_sync
      );
    END IF;

    -- Tally cancellation check
    IF COALESCE(p_is_cancelled, false) THEN
      IF v_inv.manually_edited_after_sync THEN
        RETURN jsonb_build_object(
          'status', 'edited_conflict',
          'internal_record_id', v_inv.id,
          'existing_total', v_inv.total_amount,
          'reason', 'manual_edit_vs_cancel'
        );
      END IF;

      IF pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2) > 0
         OR EXISTS (
           SELECT 1 FROM public.payment_allocations pa
           JOIN public.payments p ON p.id = pa.payment_id
           WHERE pa.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
         )
         OR EXISTS (
           SELECT 1 FROM public.payments p
           WHERE p.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
         ) THEN
        RETURN jsonb_build_object(
          'status', 'has_payments',
          'internal_record_id', v_inv.id,
          'paid_amount', v_inv.paid_amount
        );
      END IF;

      PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_inv.id);
      BEGIN
        UPDATE public.invoices
        SET status = 'cancelled',
            tally_cancelled = true,
            source_hash = v_source_hash,
            updated_at = pg_catalog.now()
        WHERE id = v_inv.id AND business_id = p_business_id;
      EXCEPTION WHEN OTHERS THEN
        PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);
        RAISE;
      END;
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);

      UPDATE public.source_mappings
      SET source_hash = v_source_hash,
          external_version = COALESCE(p_external_version, external_version),
          external_reference = v_inv_number,
          tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref),
          last_reprocessed_at = CASE WHEN v_reprocess_ok THEN pg_catalog.clock_timestamp() ELSE last_reprocessed_at END,
          last_synced_at = pg_catalog.clock_timestamp()
      WHERE id = v_map.id;

      RETURN jsonb_build_object('status', 'cancelled', 'internal_record_id', v_inv.id);
    END IF;

    -- Manual edit field protection & conflict detection
    v_manual_fields := COALESCE(v_inv.manually_edited_fields, '{}'::TEXT[]);
    v_existing_sources := COALESCE(v_inv.field_sources, '{}'::jsonb);
    v_next_sources := v_existing_sources;
    v_existing_paid := pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2);

    IF NOT ('invoice_number' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_number', '') = 'manual')
       AND lower(v_inv_number) IS DISTINCT FROM lower(v_inv.invoice_number)
       AND v_dup_inv.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'status', 'duplicate_invoice_number',
        'internal_record_id', v_inv.id,
        'conflicting_invoice_id', v_dup_inv.id
      );
    END IF;

    IF ('invoice_number' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_number', '') = 'manual') THEN
      v_next_inv_num := v_inv.invoice_number;
      IF v_inv_number IS DISTINCT FROM v_inv.invoice_number THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','invoice_number','previous_value',v_inv.invoice_number,'incoming_value',v_inv_number));
      END IF;
    ELSE
      v_next_inv_num := v_inv_number;
      v_next_sources := jsonb_set(v_next_sources, '{invoice_number}', '"tally"'::jsonb);
    END IF;

    IF ('customer_id' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'customer_id', '') = 'manual') THEN
      v_next_cust_id := v_inv.customer_id;
      IF p_customer_id IS DISTINCT FROM v_inv.customer_id THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','customer_id','previous_value',v_inv.customer_id::text,'incoming_value',p_customer_id::text));
      END IF;
    ELSE
      v_next_cust_id := p_customer_id;
      v_next_sources := jsonb_set(v_next_sources, '{customer_id}', '"tally"'::jsonb);
    END IF;

    IF ('invoice_date' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'invoice_date', '') = 'manual') THEN
      v_next_inv_date := v_inv.invoice_date;
      IF p_invoice_date IS DISTINCT FROM v_inv.invoice_date THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','invoice_date','previous_value',v_inv.invoice_date::text,'incoming_value',p_invoice_date::text));
      END IF;
    ELSE
      v_next_inv_date := p_invoice_date;
      v_next_sources := jsonb_set(v_next_sources, '{invoice_date}', '"tally"'::jsonb);
    END IF;

    IF ('description' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'description', '') = 'manual') THEN
      v_next_desc := v_inv.description;
      IF NULLIF(v_desc, '') IS DISTINCT FROM NULLIF(COALESCE(v_inv.description, ''), '') THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','description','previous_value',v_inv.description,'incoming_value',v_desc));
      END IF;
    ELSE
      v_next_desc := v_desc;
      v_next_sources := jsonb_set(v_next_sources, '{description}', '"tally"'::jsonb);
    END IF;

    v_next_sub := CASE WHEN ('subtotal' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'subtotal', '') = 'manual') THEN v_inv.subtotal ELSE v_sub END;
    v_next_disc := CASE WHEN ('discount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'discount', '') = 'manual') THEN v_inv.discount ELSE v_disc END;
    v_next_tax := CASE WHEN ('tax_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'tax_amount', '') = 'manual') THEN v_inv.tax_amount ELSE v_tax END;
    v_next_tot := CASE WHEN ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN v_inv.total_amount ELSE v_tot END;

    IF v_next_disc > v_next_sub OR pg_catalog.abs(pg_catalog.round(v_next_sub - v_next_disc + v_next_tax, 2) - v_next_tot) > 0.01 THEN
      v_next_sub := v_inv.subtotal;
      v_next_disc := v_inv.discount;
      v_next_tax := v_inv.tax_amount;
      v_next_tot := v_inv.total_amount;
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','total_amount','previous_value',v_inv.total_amount::text,'incoming_value',v_tot::text));
    ELSE
      IF v_next_tot IS DISTINCT FROM v_tot AND ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','total_amount','previous_value',v_inv.total_amount::text,'incoming_value',v_tot::text));
      ELSE
        IF NOT ('subtotal' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'subtotal', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{subtotal}', '"tally"'::jsonb); END IF;
        IF NOT ('discount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'discount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{discount}', '"tally"'::jsonb); END IF;
        IF NOT ('tax_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'tax_amount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{tax_amount}', '"tally"'::jsonb); END IF;
        IF NOT ('total_amount' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'total_amount', '') = 'manual') THEN v_next_sources := jsonb_set(v_next_sources, '{total_amount}', '"tally"'::jsonb); END IF;
      END IF;
    END IF;

    IF v_next_tot < v_existing_paid THEN
      RETURN jsonb_build_object(
        'status', 'balance_conflict',
        'internal_record_id', v_inv.id,
        'expected_total', v_next_tot,
        'paid_amount', v_existing_paid
      );
    END IF;

    v_due_protected := ('due_date' = ANY(v_manual_fields) OR COALESCE(v_existing_sources->>'due_date', '') = 'manual');
    IF v_due_protected THEN
      v_next_due_date := v_inv.due_date;
      v_next_due_status := v_inv.due_date_status;
      v_next_due_source := v_inv.due_date_source;
      IF p_due_date IS NOT NULL AND p_due_date IS DISTINCT FROM v_inv.due_date THEN
        v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('field_name','due_date','previous_value',COALESCE(v_inv.due_date::text, ''),'incoming_value',p_due_date::text));
      END IF;
    ELSE
      IF COALESCE(p_explicit_due_date_removed, false) AND p_due_date IS NULL THEN
        v_next_due_date := NULL;
        v_next_due_status := 'missing';
        v_next_due_source := 'missing';
        v_reconcile_note := 'Due date explicitly removed in Tally.';
      ELSIF p_due_date IS NOT NULL AND v_due_status IN ('actual', 'estimated') THEN
        v_next_due_date := p_due_date;
        v_next_due_status := v_due_status;
        v_next_due_source := v_due_source;
      ELSIF v_inv.due_date IS NOT NULL AND v_inv.due_date_status IN ('actual', 'estimated') THEN
        v_next_due_date := v_inv.due_date;
        v_next_due_status := v_inv.due_date_status;
        v_next_due_source := v_inv.due_date_source;
        v_reconcile_note := 'Preserved existing reliable due date when incoming Tally payload lacked bill due date.';
      ELSE
        v_next_due_date := NULL;
        v_next_due_status := 'missing';
        v_next_due_source := 'missing';
        v_reconcile_note := 'No reliable bill due date available from Tally; excluded from overdue aging.';
      END IF;
      v_next_sources := jsonb_set(
        v_next_sources,
        '{due_date}',
        to_jsonb(CASE WHEN v_next_due_date IS NOT NULL AND v_next_due_status IN ('actual', 'estimated') THEN 'tally' ELSE v_next_due_status END)
      );
    END IF;

    v_next_status := private.derive_invoice_status(
      v_next_tot, v_existing_paid, v_next_due_date, v_next_due_status,
      false, (v_inv.status = 'draft' AND v_existing_paid = 0), v_biz_today
    );

    PERFORM private.enter_manual_edit_bypass('invoices_manual_edit', v_inv.id);
    BEGIN
      UPDATE public.invoices
      SET invoice_number = v_next_inv_num,
          customer_id = v_next_cust_id,
          invoice_date = v_next_inv_date,
          due_date = v_next_due_date,
          due_date_status = v_next_due_status,
          due_date_source = v_next_due_source,
          subtotal = v_next_sub,
          discount = v_next_disc,
          tax_amount = v_next_tax,
          total_amount = v_next_tot,
          description = v_next_desc,
          status = v_next_status,
          field_sources = v_next_sources,
          source_hash = v_source_hash,
          updated_at = pg_catalog.now()
      WHERE id = v_inv.id AND business_id = p_business_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);
      RAISE;
    END;
    PERFORM private.exit_manual_edit_bypass('invoices_manual_edit', v_inv.id);

    UPDATE public.source_mappings
    SET source_hash = v_source_hash,
        external_version = COALESCE(p_external_version, external_version),
        external_reference = v_next_inv_num,
        tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref),
        last_reprocessed_at = CASE WHEN v_reprocess_ok THEN pg_catalog.clock_timestamp() ELSE last_reprocessed_at END,
        last_synced_at = pg_catalog.clock_timestamp()
    WHERE id = v_map.id;

    RETURN jsonb_build_object(
      'status', 'updated',
      'internal_record_id', v_inv.id,
      'conflicts', v_conflicts,
      'total_changed', (v_next_tot IS DISTINCT FROM v_inv.total_amount),
      'previous_total', v_inv.total_amount,
      'new_total', v_next_tot,
      'due_date_reliable', (v_next_due_date IS NOT NULL AND v_next_due_status IN ('actual', 'estimated')),
      'reconcile_note', v_reconcile_note
    );
  ELSE
    -- New Tally invoice path
    IF COALESCE(p_is_cancelled, false) THEN
      RETURN jsonb_build_object('status', 'skipped_new_cancelled');
    END IF;

    SELECT id, source, external_id INTO v_dup_inv
    FROM public.invoices
    WHERE business_id = p_business_id
      AND lower(invoice_number) = lower(v_inv_number)
      AND status <> 'cancelled'
    FOR UPDATE;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'status', 'duplicate_invoice_number',
        'conflicting_invoice_id', v_dup_inv.id
      );
    END IF;

    v_next_due_date := CASE WHEN v_due_status IN ('actual', 'estimated') AND p_due_date IS NOT NULL THEN p_due_date ELSE NULL END;
    v_next_due_status := CASE WHEN v_next_due_date IS NOT NULL THEN v_due_status ELSE 'missing' END;
    v_next_due_source := CASE WHEN v_next_due_date IS NOT NULL THEN v_due_source ELSE 'missing' END;

    v_initial_status := private.derive_invoice_status(
      v_tot, 0.00, v_next_due_date, v_next_due_status, false, false, v_biz_today
    );

    INSERT INTO public.invoices (
      business_id, customer_id, invoice_number, invoice_date, due_date,
      due_date_status, due_date_source, description,
      subtotal, discount, tax_amount, total_amount, paid_amount, status,
      source, external_id, source_hash, tally_cancelled, field_sources, manually_edited_fields
    ) VALUES (
      p_business_id, p_customer_id, v_inv_number, p_invoice_date, v_next_due_date,
      v_next_due_status, v_next_due_source, v_desc,
      v_sub, v_disc, v_tax, v_tot, 0.00, v_initial_status,
      'tally', v_ext_id, v_source_hash, false,
      jsonb_build_object(
        'invoice_number', 'tally',
        'customer_id', 'tally',
        'invoice_date', 'tally',
        'due_date', CASE WHEN v_next_due_date IS NOT NULL THEN 'tally' ELSE 'missing' END,
        'subtotal', 'tally',
        'discount', 'tally',
        'tax_amount', 'tally',
        'total_amount', 'tally',
        'description', 'tally'
      ),
      '{}'::TEXT[]
    ) RETURNING id INTO v_new_id;

    INSERT INTO public.source_mappings (
      business_id, connection_id, entity_type, external_company_id, external_id,
      external_reference, tally_bill_ref, internal_record_id, source_hash, external_version
    ) VALUES (
      p_business_id, p_connection_id, 'invoice', v_ext_company, v_ext_id,
      v_inv_number, v_tally_bill_ref, v_new_id, v_source_hash, p_external_version
    );

    RETURN jsonb_build_object(
      'status', 'created',
      'internal_record_id', v_new_id,
      'due_date_reliable', (v_next_due_date IS NOT NULL)
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text
) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Update outbound snapshot builder to require dedicated tally_bill_ref
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.build_tally_outbound_receipt_snapshot(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_payment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_customer_id UUID;
  v_customer RECORD;
  v_pay RECORD;
  v_cust_mapping RECORD;
  v_cash_bank_mapping RECORD;
  v_alloc RECORD;
  v_inv RECORD;
  v_inv_mapping RECORD;
  v_alloc_sum NUMERIC(14,2) := 0.00;
  v_alloc_count INTEGER := 0;
  v_alloc_json JSONB := '[]'::jsonb;
  v_idempotency_key TEXT;
BEGIN
  SELECT customer_id INTO v_pre_customer_id
  FROM public.payments
  WHERE id = p_payment_id
    AND business_id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  -- L5: Lock customer row FIRST.
  SELECT id, name INTO v_customer
  FROM public.customers
  WHERE id = v_pre_customer_id
    AND business_id = p_business_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment customer does not belong to this business'
      USING ERRCODE = '22023';
  END IF;

  -- L6: Lock payment row and verify customer_id did not change concurrently.
  SELECT * INTO v_pay
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND OR v_pay.business_id IS DISTINCT FROM p_business_id THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF v_pay.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Payment customer changed concurrently; please retry'
      USING ERRCODE = '40001';
  END IF;

  IF COALESCE(v_pay.is_cancelled, false) THEN
    RAISE EXCEPTION 'Payment is cancelled/reversed and cannot be exported to Tally'
      USING ERRCODE = '22023';
  END IF;

  IF v_pay.amount IS NULL OR v_pay.amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF lower(COALESCE(v_pay.source, '')) NOT IN ('manual', 'excel', 'csv') THEN
    RAISE EXCEPTION 'Only manual, excel, or csv payments can be exported to Tally (source=%)',
      COALESCE(v_pay.source, '<null>')
      USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_pay.unallocated_amount, 0) <> 0 THEN
    RAISE EXCEPTION 'Unallocated or partially allocated payments cannot be exported in Milestone 1 (unallocated_amount=%)',
      v_pay.unallocated_amount
      USING ERRCODE = '22023';
  END IF;

  -- L7: Block if already mapped to a Tally payment in source_mappings
  IF EXISTS (
    SELECT 1
    FROM public.source_mappings sm
    WHERE sm.business_id = p_business_id
      AND sm.entity_type = 'payment'
      AND sm.internal_record_id = p_payment_id
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'Payment is already mapped to a Tally receipt voucher'
      USING ERRCODE = '23505';
  END IF;

  -- L7: Customer must have a verified Tally ledger mapping for bound company
  SELECT * INTO v_cust_mapping
  FROM public.source_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND pg_catalog.btrim(external_company_id) = p_external_company_id
    AND entity_type = 'customer'
    AND internal_record_id = v_pay.customer_id
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cust_mapping.external_id), '') IS NULL THEN
    RAISE EXCEPTION 'Customer does not have a verified Tally ledger mapping for the bound company'
      USING ERRCODE = '22023';
  END IF;

  -- L8: Lock allocations deterministically and verify each allocated invoice (L9)
  FOR v_alloc IN
    SELECT *
    FROM public.payment_allocations
    WHERE payment_id = p_payment_id
      AND business_id = p_business_id
    ORDER BY invoice_id, id
    FOR SHARE
  LOOP
    v_alloc_count := v_alloc_count + 1;

    IF v_alloc.allocated_amount IS NULL OR v_alloc.allocated_amount <= 0 THEN
      RAISE EXCEPTION 'Invalid payment allocation amount for invoice %', v_alloc.invoice_id
        USING ERRCODE = '22023';
    END IF;

    -- L9: Lock invoice row
    SELECT id, business_id, customer_id, invoice_number, status
    INTO v_inv
    FROM public.invoices
    WHERE id = v_alloc.invoice_id
    FOR KEY SHARE;

    IF NOT FOUND OR v_inv.business_id IS DISTINCT FROM p_business_id THEN
      RAISE EXCEPTION 'Allocation references missing or cross-business invoice %', v_alloc.invoice_id
        USING ERRCODE = '22023';
    END IF;

    IF v_inv.customer_id IS DISTINCT FROM v_pay.customer_id THEN
      RAISE EXCEPTION 'Allocation invoice % does not belong to the payment customer', v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    IF v_inv.status = 'cancelled' THEN
      RAISE EXCEPTION 'Cannot export payment allocated to cancelled invoice %', v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_inv_mapping
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = p_external_company_id
      AND entity_type = 'invoice'
      AND internal_record_id = v_alloc.invoice_id;

    -- Require dedicated tally_bill_ref; NEVER fall back to invoice_number or external_reference.
    IF NOT FOUND
       OR NULLIF(pg_catalog.btrim(v_inv_mapping.external_id), '') IS NULL
       OR NULLIF(pg_catalog.btrim(COALESCE(v_inv_mapping.tally_bill_ref, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Invoice % does not have a verified Tally bill reference (tally_bill_ref) for the bound company',
        v_inv.invoice_number
        USING ERRCODE = '22023';
    END IF;

    v_alloc_sum := pg_catalog.round(v_alloc_sum + v_alloc.allocated_amount, 2);
    v_alloc_json := v_alloc_json || jsonb_build_array(
      jsonb_build_object(
        'allocation_id', v_alloc.id,
        'invoice_id', v_inv.id,
        'invoice_number', v_inv.invoice_number,
        'tally_invoice_external_id', pg_catalog.btrim(v_inv_mapping.external_id),
        'tally_bill_ref', pg_catalog.btrim(v_inv_mapping.tally_bill_ref),
        'amount', pg_catalog.round(v_alloc.allocated_amount, 2)
      )
    );
  END LOOP;

  IF v_alloc_count = 0 THEN
    RAISE EXCEPTION 'Payment must be fully allocated to Tally-mapped invoices before export'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.round(v_alloc_sum, 2) <> pg_catalog.round(v_pay.amount, 2) THEN
    RAISE EXCEPTION 'Payment allocations (%) do not equal payment amount (%)',
      v_alloc_sum, v_pay.amount
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_cash_bank_mapping
  FROM public.tally_ledger_mappings
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND pg_catalog.btrim(external_company_id) = p_external_company_id
    AND payment_method = v_pay.payment_method
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cash_bank_mapping.tally_ledger_name), '') IS NULL THEN
    RAISE EXCEPTION 'No Tally cash/bank ledger mapping configured for payment method "%"',
      v_pay.payment_method
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-rcpt-' || pg_catalog.lower(p_payment_id::text) || '-' || pg_catalog.lower(p_connection_id::text);

  RETURN jsonb_build_object(
    'idempotency_key', v_idempotency_key,
    'payment_id', v_pay.id,
    'business_id', p_business_id,
    'connection_id', p_connection_id,
    'external_company_id', p_external_company_id,
    'payment_date', v_pay.payment_date,
    'amount', pg_catalog.round(v_pay.amount, 2),
    'payment_method', v_pay.payment_method,
    'transaction_reference', v_pay.transaction_reference,
    'notes', v_pay.notes,
    'source', v_pay.source,
    'customer_id', v_customer.id,
    'party_ledger_name', COALESCE(NULLIF(pg_catalog.btrim(v_cust_mapping.external_reference), ''), v_customer.name),
    'party_ledger_external_id', pg_catalog.btrim(v_cust_mapping.external_id),
    'cash_bank_ledger_name', v_cash_bank_mapping.tally_ledger_name,
    'cash_bank_ledger_guid', v_cash_bank_mapping.tally_ledger_guid,
    'allocations', v_alloc_json
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_tally_outbound_receipt_snapshot(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
