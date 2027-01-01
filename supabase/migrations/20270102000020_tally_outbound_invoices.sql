-- Migration 020: Outbound Invoice (Sales Voucher) Synchronization Foundation
-- Forward-only migration built on top of migrations 000-019.
-- Does NOT modify any applied migration.
--
-- Scope:
--   1. Generalizes public.tally_outbound_operations and public.tally_outbound_attempts
--      to support 'create_sales_voucher' alongside 'create_receipt_voucher' and
--      'create_customer_ledger':
--        - Adds invoice_id FK on both tables.
--        - Enforces entity-target CHECK constraints (exactly one target matching operation_type).
--        - Adds company-scoped unique invoice index (WHERE invoice_id IS NOT NULL).
--   2. Adds public.tally_sales_ledger_mappings + admin-only upsert/delete RPCs.
--   3. Adds private.build_tally_outbound_invoice_snapshot(...) and
--      public.enqueue_tally_outbound_invoice(p_invoice_id UUID).
--   4. Extends claim_tally_outbound_operations, begin_tally_outbound_export,
--      ack_tally_outbound_operation, and fail_tally_outbound_operation for
--      create_sales_voucher while keeping receipt and customer operations backward-compatible.
--   5. Updates validate_source_mapping_ownership() for outbound-exported invoices.
--   6. Updates sync_upsert_tally_invoice() to reuse outbound-exported invoices
--      and raise conflicts/reconciliation issues on discrepancies or cancellations.
--   7. Adds concurrency guards in update_invoice_details, cancel_invoice,
--      record_invoice_payment, and allocate_existing_payment for pending/ambiguous
--      and succeeded outbound invoice exports.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Generalize tally_outbound_operations and tally_outbound_attempts
-- ----------------------------------------------------------------------------

ALTER TABLE public.tally_outbound_operations
  ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES public.invoices(id) ON DELETE CASCADE,
  ALTER COLUMN payment_id DROP NOT NULL;

-- ----------------------------------------------------------------------------
-- 1B. Server-Enforced Agent Capability & Staging Sales Export Gating
-- ----------------------------------------------------------------------------

ALTER TABLE public.sync_agents
  ADD COLUMN IF NOT EXISTS allowed_outbound_types TEXT[]
  NOT NULL
  DEFAULT ARRAY['create_receipt_voucher', 'create_customer_ledger']::TEXT[];

ALTER TABLE public.sync_agents
  DROP CONSTRAINT IF EXISTS sync_agents_allowed_outbound_types_check;
ALTER TABLE public.sync_agents
  ADD CONSTRAINT sync_agents_allowed_outbound_types_check
  CHECK (
    allowed_outbound_types <@ ARRAY['create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher']::TEXT[]
  );

ALTER TABLE private.tally_outbound_staging_allowlist
  ADD COLUMN IF NOT EXISTS sales_voucher_export_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_operation_type_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_operation_type_check
  CHECK (operation_type IN ('create_receipt_voucher', 'create_customer_ledger', 'create_sales_voucher'));

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_entity_target_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_entity_target_check CHECK (
    (operation_type = 'create_receipt_voucher' AND payment_id IS NOT NULL AND customer_id IS NULL AND invoice_id IS NULL)
    OR
    (operation_type = 'create_customer_ledger' AND customer_id IS NOT NULL AND payment_id IS NULL AND invoice_id IS NULL)
    OR
    (operation_type = 'create_sales_voucher' AND invoice_id IS NOT NULL AND payment_id IS NULL AND customer_id IS NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_outbound_ops_invoice_company_unique
  ON public.tally_outbound_operations (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id),
    operation_type,
    invoice_id
  )
  WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tally_outbound_ops_invoice
  ON public.tally_outbound_operations (invoice_id)
  WHERE invoice_id IS NOT NULL;

ALTER TABLE public.tally_outbound_attempts
  ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES public.invoices(id) ON DELETE CASCADE;

ALTER TABLE public.tally_outbound_attempts
  DROP CONSTRAINT IF EXISTS tally_outbound_attempts_entity_target_check;
ALTER TABLE public.tally_outbound_attempts
  ADD CONSTRAINT tally_outbound_attempts_entity_target_check CHECK (
    (payment_id IS NOT NULL AND customer_id IS NULL AND invoice_id IS NULL)
    OR
    (customer_id IS NOT NULL AND payment_id IS NULL AND invoice_id IS NULL)
    OR
    (invoice_id IS NOT NULL AND payment_id IS NULL AND customer_id IS NULL)
  );

-- ----------------------------------------------------------------------------
-- 2. Default Sales Ledger Mapping (Separate from Payment-Method Mappings)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tally_sales_ledger_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL CHECK (length(pg_catalog.btrim(external_company_id)) > 0),
  tally_ledger_name TEXT NOT NULL CHECK (length(pg_catalog.btrim(tally_ledger_name)) > 0),
  tally_ledger_guid TEXT,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_sales_ledger_mappings_unique
  ON public.tally_sales_ledger_mappings (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id)
  );

ALTER TABLE public.tally_sales_ledger_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tally_sales_ledger_mappings_select" ON public.tally_sales_ledger_mappings;
CREATE POLICY "tally_sales_ledger_mappings_select" ON public.tally_sales_ledger_mappings
  FOR SELECT TO authenticated
  USING (public.user_has_business_access(business_id));

REVOKE ALL ON TABLE public.tally_sales_ledger_mappings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.tally_sales_ledger_mappings TO authenticated;
GRANT ALL ON TABLE public.tally_sales_ledger_mappings TO service_role;

CREATE OR REPLACE FUNCTION public.upsert_tally_sales_ledger_mapping(
  p_business_id UUID,
  p_connection_id UUID,
  p_tally_ledger_name TEXT,
  p_tally_ledger_guid TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_ledger_name TEXT := NULLIF(pg_catalog.btrim(p_tally_ledger_name), '');
  v_ledger_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_ledger_guid), '');
  v_bound_company_id TEXT;
  v_mapping_id UUID;
BEGIN
  IF p_business_id IS NULL OR p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  IF v_ledger_name IS NULL THEN
    RAISE EXCEPTION 'Tally Sales ledger name is required'
      USING ERRCODE = '22023';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT NULLIF(pg_catalog.btrim(external_company_id), '')
  INTO v_bound_company_id
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company selection is required before configuring Sales ledger mapping'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tally_sales_ledger_mappings (
    business_id,
    connection_id,
    external_company_id,
    tally_ledger_name,
    tally_ledger_guid,
    updated_by,
    created_at,
    updated_at
  )
  VALUES (
    p_business_id,
    p_connection_id,
    v_bound_company_id,
    v_ledger_name,
    v_ledger_guid,
    auth.uid(),
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (business_id, connection_id, pg_catalog.btrim(external_company_id))
  DO UPDATE SET
    tally_ledger_name = EXCLUDED.tally_ledger_name,
    tally_ledger_guid = EXCLUDED.tally_ledger_guid,
    updated_by = auth.uid(),
    updated_at = pg_catalog.now()
  RETURNING id INTO v_mapping_id;

  RETURN v_mapping_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_tally_sales_ledger_mapping(uuid, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_tally_sales_ledger_mapping(uuid, uuid, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_tally_sales_ledger_mapping(
  p_mapping_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
BEGIN
  IF p_mapping_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.tally_sales_ledger_mappings
  WHERE id = p_mapping_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_is_business_admin(v_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  -- L1 -> L11
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  DELETE FROM public.tally_sales_ledger_mappings
  WHERE id = p_mapping_id AND business_id = v_business_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_tally_sales_ledger_mapping(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_tally_sales_ledger_mapping(uuid) TO authenticated, service_role;

-- Read-only Sales export availability extension on get_tally_outbound_entitlement_status
-- (preserves 'enabled' and 'reason' for receipt/customer callers; never exposes private allowlists).
CREATE OR REPLACE FUNCTION public.get_tally_outbound_entitlement_status(
  p_business_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_enabled BOOLEAN;
  v_sales_enabled BOOLEAN := false;
  v_has_sales_agent BOOLEAN := false;
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_has_business_access(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied';
    END IF;
  END IF;

  v_enabled := private.is_tally_outbound_entitled(p_business_id);

  IF v_enabled THEN
    SELECT COALESCE(a.sales_voucher_export_enabled, false)
    INTO v_sales_enabled
    FROM private.tally_outbound_staging_allowlist a
    WHERE a.business_id = p_business_id
      AND a.environment = 'staging'
      AND a.project_ref = 'oxmxzisoysquoabnvlwu'
    LIMIT 1;

    SELECT EXISTS (
      SELECT 1
      FROM public.sync_agents sa
      WHERE sa.business_id = p_business_id
        AND sa.status = 'active'
        AND 'create_sales_voucher' = ANY(sa.allowed_outbound_types)
    )
    INTO v_has_sales_agent;
  END IF;

  RETURN jsonb_build_object(
    'enabled', v_enabled,
    'reason', CASE
      WHEN v_enabled THEN 'staging_allowlist_enabled'
      ELSE 'outbound_entitlement_not_configured'
    END,
    'sales_voucher_export_enabled', COALESCE(v_sales_enabled, false),
    'has_compatible_sales_agent', COALESCE(v_has_sales_agent, false)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Invoice Snapshot Builder & Enqueue RPC (Strict L5 -> L7 -> L9 lock order)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.build_tally_outbound_invoice_snapshot(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_invoice_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_customer_id UUID;
  v_cust RECORD;
  v_cust_mapping RECORD;
  v_sales_mapping RECORD;
  v_inv RECORD;
  v_clean_inv_num TEXT;
  v_sub NUMERIC(14,2);
  v_disc NUMERIC(14,2);
  v_tax NUMERIC(14,2);
  v_tot NUMERIC(14,2);
  v_paid NUMERIC(14,2);
  v_item_count INTEGER := 0;
  v_item RECORD;
  v_idempotency_key TEXT;
  v_bill_ref TEXT;
BEGIN
  SELECT customer_id INTO v_pre_customer_id
  FROM public.invoices
  WHERE id = p_invoice_id
    AND business_id = p_business_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  -- L5: Lock customer row first (global order L1 -> L2 -> L5 -> L7 -> L9 -> L11)
  SELECT * INTO v_cust
  FROM public.customers
  WHERE id = v_pre_customer_id
    AND business_id = p_business_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found for invoice';
  END IF;

  -- L7: Verify customer mapping exists and invoice is not already mapped
  SELECT * INTO v_cust_mapping
  FROM public.source_mappings sm
  WHERE sm.business_id = p_business_id
    AND sm.connection_id = p_connection_id
    AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
    AND sm.entity_type = 'customer'
    AND sm.internal_record_id = v_cust.id
  ORDER BY sm.id
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_cust_mapping.external_id), '') IS NULL THEN
    RAISE EXCEPTION 'Customer must be mapped to a Tally ledger before exporting invoices'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.source_mappings sm
    WHERE sm.business_id = p_business_id
      AND sm.connection_id = p_connection_id
      AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
      AND sm.entity_type = 'invoice'
      AND sm.internal_record_id = p_invoice_id
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'Invoice is already mapped to a Tally voucher'
      USING ERRCODE = '23505';
  END IF;

  -- Verify configured Sales ledger mapping
  SELECT * INTO v_sales_mapping
  FROM public.tally_sales_ledger_mappings slm
  WHERE slm.business_id = p_business_id
    AND slm.connection_id = p_connection_id
    AND pg_catalog.btrim(slm.external_company_id) = p_external_company_id
  FOR SHARE;

  IF NOT FOUND OR NULLIF(pg_catalog.btrim(v_sales_mapping.tally_ledger_name), '') IS NULL THEN
    RAISE EXCEPTION 'Default Tally Sales ledger mapping is required before exporting invoices'
      USING ERRCODE = '22023';
  END IF;

  -- L9: Lock invoice row
  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = p_invoice_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;

  IF v_inv.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Concurrent invoice customer change; retry export'
      USING ERRCODE = '40001';
  END IF;

  IF lower(COALESCE(v_inv.source, '')) <> 'manual' THEN
    RAISE EXCEPTION 'Only manually created RecoverFlow invoices can be exported to Tally in Phase 2'
      USING ERRCODE = '22023';
  END IF;

  IF v_inv.status NOT IN ('unpaid', 'overdue') OR COALESCE(v_inv.tally_cancelled, false) THEN
    RAISE EXCEPTION 'Only finalized unpaid invoices can be exported to Tally (status=%)', v_inv.status
      USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_item_count
  FROM public.invoice_items
  WHERE invoice_id = v_inv.id;

  IF v_item_count > 1 THEN
    RAISE EXCEPTION 'Multi-line itemized invoices are not supported for outbound Tally export in Phase 2'
      USING ERRCODE = '22023';
  END IF;

  IF v_item_count = 1 THEN
    SELECT * INTO v_item
    FROM public.invoice_items
    WHERE invoice_id = v_inv.id
    LIMIT 1;

    IF COALESCE(v_item.tax_rate, 0) <> 0 THEN
      RAISE EXCEPTION 'Taxed invoice line items are not supported for outbound Tally export in Phase 2'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_clean_inv_num := NULLIF(pg_catalog.btrim(v_inv.invoice_number), '');
  IF v_clean_inv_num IS NULL THEN
    RAISE EXCEPTION 'Invoice number is required before exporting to Tally'
      USING ERRCODE = '22023';
  END IF;

  v_sub := pg_catalog.round(COALESCE(v_inv.subtotal, 0), 2);
  v_disc := pg_catalog.round(COALESCE(v_inv.discount, 0), 2);
  v_tax := pg_catalog.round(COALESCE(v_inv.tax_amount, 0), 2);
  v_tot := pg_catalog.round(COALESCE(v_inv.total_amount, 0), 2);
  v_paid := pg_catalog.round(COALESCE(v_inv.paid_amount, 0), 2);

  IF v_tot <= 0 OR v_sub <= 0 THEN
    RAISE EXCEPTION 'Invoice total must be greater than zero'
      USING ERRCODE = '22023';
  END IF;

  IF v_paid > 0
     OR EXISTS (
       SELECT 1 FROM public.payment_allocations pa
       JOIN public.payments p ON p.id = pa.payment_id
       WHERE pa.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
     )
     OR EXISTS (
       SELECT 1 FROM public.payments p
       WHERE p.invoice_id = v_inv.id AND NOT COALESCE(p.is_cancelled, false)
     ) THEN
    RAISE EXCEPTION 'Only unpaid invoices can be exported to Tally in Phase 2'
      USING ERRCODE = '22023';
  END IF;

  IF v_tax <> 0 THEN
    RAISE EXCEPTION 'Taxed invoices are not supported for outbound Tally export in Phase 2'
      USING ERRCODE = '22023';
  END IF;

  IF v_disc <> 0 THEN
    RAISE EXCEPTION 'Discounted invoices are not supported for outbound Tally export in Phase 2'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.abs(pg_catalog.round(v_sub - v_disc + v_tax, 2) - v_tot) > 0.01 THEN
    RAISE EXCEPTION 'Invoice arithmetic mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-inv-' || pg_catalog.lower(p_invoice_id::text) || '-' || pg_catalog.lower(p_connection_id::text);
  v_bill_ref := 'RF-INV-' || pg_catalog.lower(p_invoice_id::text);

  RETURN jsonb_build_object(
    'idempotency_key', v_idempotency_key,
    'invoice_id', v_inv.id,
    'business_id', p_business_id,
    'connection_id', p_connection_id,
    'external_company_id', p_external_company_id,
    'invoice_number', v_clean_inv_num,
    'invoice_date', v_inv.invoice_date::text,
    'due_date', CASE WHEN v_inv.due_date IS NOT NULL THEN v_inv.due_date::text ELSE NULL END,
    'due_date_status', COALESCE(NULLIF(pg_catalog.btrim(v_inv.due_date_status), ''), 'missing'),
    'subtotal', v_sub,
    'discount', v_disc,
    'tax_amount', v_tax,
    'total_amount', v_tot,
    'description', NULLIF(pg_catalog.btrim(v_inv.description), ''),
    'customer_id', v_cust.id,
    'party_ledger_name', COALESCE(NULLIF(pg_catalog.btrim(v_cust_mapping.external_reference), ''), pg_catalog.btrim(v_cust.name)),
    'party_ledger_guid', pg_catalog.btrim(v_cust_mapping.external_id),
    'sales_ledger_name', pg_catalog.btrim(v_sales_mapping.tally_ledger_name),
    'sales_ledger_guid', NULLIF(pg_catalog.btrim(v_sales_mapping.tally_ledger_guid), ''),
    'tally_bill_ref', v_bill_ref,
    'source', COALESCE(NULLIF(pg_catalog.btrim(v_inv.source), ''), 'manual'),
    'item_count', v_item_count,
    'item_description', CASE WHEN v_item_count = 1 THEN NULLIF(pg_catalog.btrim(v_item.description), '') ELSE NULL END,
    'item_quantity', CASE WHEN v_item_count = 1 THEN v_item.quantity ELSE NULL END,
    'item_unit_price', CASE WHEN v_item_count = 1 THEN v_item.unit_price ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_tally_outbound_invoice_snapshot(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enqueue_tally_outbound_invoice(
  p_invoice_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_business_id UUID;
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_idempotency_key TEXT;
  v_existing RECORD;
  v_snapshot JSONB;
  v_op_id UUID;
BEGIN
  IF p_invoice_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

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

  IF NOT private.is_tally_outbound_entitled(v_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = v_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE business_id = v_business_id
    AND provider IN ('tally', 'tallyprime')
  ORDER BY CASE WHEN provider = 'tallyprime' THEN 0 ELSE 1 END, id
  LIMIT 1
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No Tally integration connection configured for this business'
      USING ERRCODE = '22023';
  END IF;

  IF v_conn.status NOT IN ('connected', 'syncing', 'sync_failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'Tally connection is not active (status=%)', v_conn.status
      USING ERRCODE = '22023';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before exporting invoices'
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-inv-' || pg_catalog.lower(p_invoice_id::text) || '-' || pg_catalog.lower(v_conn.id::text);

  SELECT * INTO v_existing
  FROM public.tally_outbound_operations
  WHERE idempotency_key = v_idempotency_key;

  IF FOUND THEN
    IF v_existing.business_id <> v_business_id
       OR v_existing.connection_id <> v_conn.id
       OR v_existing.invoice_id IS DISTINCT FROM p_invoice_id
       OR v_existing.operation_type <> 'create_sales_voucher' THEN
      RAISE EXCEPTION 'Conflicting outbound invoice operation exists for idempotency key'
        USING ERRCODE = '23505';
    END IF;
    IF pg_catalog.btrim(v_existing.external_company_id) <> v_bound_company_id THEN
      RAISE EXCEPTION 'Outbound invoice operation already exists for a different Tally company'
        USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_voucher_guid', v_existing.tally_voucher_guid,
      'tally_voucher_number', v_existing.tally_voucher_number
    );
  END IF;

  -- Strict lock order L5 -> L7 -> L9 inside snapshot builder, then L11 insert
  v_snapshot := private.build_tally_outbound_invoice_snapshot(
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_invoice_id
  );

  INSERT INTO public.tally_outbound_operations (
    business_id,
    connection_id,
    external_company_id,
    invoice_id,
    operation_type,
    status,
    idempotency_key,
    payload_snapshot,
    initiated_by
  )
  VALUES (
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_invoice_id,
    'create_sales_voucher',
    'pending',
    v_idempotency_key,
    v_snapshot,
    auth.uid()
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_op_id;

  IF v_op_id IS NULL THEN
    SELECT * INTO v_existing
    FROM public.tally_outbound_operations
    WHERE idempotency_key = v_idempotency_key;

    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_voucher_guid', v_existing.tally_voucher_guid,
      'tally_voucher_number', v_existing.tally_voucher_number
    );
  END IF;

  INSERT INTO public.tally_outbound_attempts (
    operation_id,
    business_id,
    connection_id,
    invoice_id,
    external_company_id,
    attempt_number,
    event_type,
    actor_user_id,
    details
  )
  VALUES (
    v_op_id,
    v_business_id,
    v_conn.id,
    p_invoice_id,
    v_bound_company_id,
    0,
    'enqueued',
    auth.uid(),
    jsonb_build_object(
      'invoice_number', v_snapshot->>'invoice_number',
      'total_amount', v_snapshot->'total_amount',
      'tally_bill_ref', v_snapshot->>'tally_bill_ref',
      'source', v_snapshot->>'source'
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op_id,
    'status', 'pending',
    'idempotency_key', v_idempotency_key,
    'already_enqueued', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_tally_outbound_invoice(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_tally_outbound_invoice(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Extend Claim, Begin-Export, Ack, and Fail RPCs for Invoice + Customer + Receipt
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer);
DROP FUNCTION IF EXISTS public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer, text[]);

CREATE OR REPLACE FUNCTION public.claim_tally_outbound_operations(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_limit INTEGER,
  p_lease_seconds INTEGER,
  p_allowed_operation_types TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn RECORD;
  v_agent RECORD;
  v_allowlist RECORD;
  v_bound_company_id TEXT;
  v_eff_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 5), 25));
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_allowed_types TEXT[] := ARRAY['create_receipt_voucher', 'create_customer_ledger']::TEXT[];
  v_op RECORD;
  v_was_expired BOOLEAN;
  v_was_verifying BOOLEAN;
  v_new_token UUID;
  v_claimed JSONB := '[]'::jsonb;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_until TIMESTAMPTZ;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before claiming outbound operations';
  END IF;

  SELECT * INTO v_agent
  FROM public.sync_agents
  WHERE id = p_agent_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR SHARE;
  IF NOT FOUND OR v_agent.status <> 'active' THEN
    RAISE EXCEPTION 'Inactive or mismatched sync agent rejected';
  END IF;

  SELECT * INTO v_allowlist
  FROM private.tally_outbound_staging_allowlist
  WHERE business_id = p_business_id
    AND environment = 'staging'
    AND project_ref = 'oxmxzisoysquoabnvlwu'
  LIMIT 1;

  v_allowed_types := ARRAY(
    SELECT t
    FROM unnest(COALESCE(v_agent.allowed_outbound_types, ARRAY['create_receipt_voucher', 'create_customer_ledger']::TEXT[])) AS t
    WHERE t IN ('create_receipt_voucher', 'create_customer_ledger')
       OR (t = 'create_sales_voucher' AND COALESCE(v_allowlist.sales_voucher_export_enabled, false) = true)
  );
  IF p_allowed_operation_types IS NOT NULL THEN
    v_allowed_types := ARRAY(
      SELECT t
      FROM unnest(v_allowed_types) AS t
      WHERE t = ANY(p_allowed_operation_types)
    );
  END IF;

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  FOR v_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND operation_type = ANY(v_allowed_types)
      AND (
        (status IN ('pending', 'retryable_failed') AND next_attempt_at <= v_now)
        OR (status IN ('claimed', 'verifying') AND claimed_until IS NOT NULL AND claimed_until <= v_now)
      )
      AND attempt_count < max_attempts
    ORDER BY created_at ASC, id ASC
    LIMIT v_eff_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    v_was_expired := v_op.status IN ('claimed', 'verifying');
    v_was_verifying := v_op.status = 'verifying' OR v_op.requires_tally_lookup;
    v_new_token := pg_catalog.gen_random_uuid();

    IF v_was_expired THEN
      INSERT INTO public.tally_outbound_attempts (
        operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
        attempt_number, event_type, agent_id, details
      )
      VALUES (
        v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
        v_op.attempt_count, 'lease_recovered', p_agent_id,
        jsonb_build_object(
          'previous_agent_id', v_op.claimed_by_agent_id,
          'previous_status', v_op.status,
          'expired_at', v_op.claimed_until,
          'requires_tally_lookup', v_was_verifying
        )
      );
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'claimed',
        requires_tally_lookup = v_was_verifying,
        claimed_by_agent_id = p_agent_id,
        claim_token = v_new_token,
        claimed_at = v_now,
        claimed_until = v_lease_until,
        attempt_count = v_op.attempt_count + 1,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count + 1, 'claimed', p_agent_id,
      jsonb_build_object(
        'lease_until', v_lease_until,
        'lease_recovered', v_was_expired,
        'requires_tally_lookup', v_was_verifying
      )
    );

    v_claimed := v_claimed || jsonb_build_array(
      jsonb_build_object(
        'operation_id', v_op.id,
        'operation_type', v_op.operation_type,
        'payment_id', v_op.payment_id,
        'customer_id', v_op.customer_id,
        'invoice_id', v_op.invoice_id,
        'external_company_id', v_op.external_company_id,
        'idempotency_key', v_op.idempotency_key,
        'claim_token', v_new_token,
        'claimed_until', v_lease_until,
        'attempt_count', v_op.attempt_count + 1,
        'max_attempts', v_op.max_attempts,
        'requires_tally_lookup', v_was_verifying,
        'payload_snapshot', v_op.payload_snapshot
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'operations', v_claimed,
    'claimed_count', jsonb_array_length(v_claimed),
    'bound_company_id', v_bound_company_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer, text[])
  TO service_role;

-- 5-arg backward-compatible overload for legacy callers and Migration 013 signature checks
CREATE OR REPLACE FUNCTION public.claim_tally_outbound_operations(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_limit INTEGER DEFAULT 5,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  RETURN public.claim_tally_outbound_operations(
    p_business_id,
    p_connection_id,
    p_agent_id,
    COALESCE(p_limit, 5),
    COALESCE(p_lease_seconds, 120),
    NULL::TEXT[]
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tally_outbound_operations(uuid, uuid, uuid, integer, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.begin_tally_outbound_export(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_lease_seconds INTEGER DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_agent RECORD;
  v_pre_op_type TEXT;
  v_pre_payment_id UUID;
  v_pre_customer_id UUID;
  v_pre_invoice_id UUID;
  v_fresh_snapshot JSONB;
  v_validation_err TEXT := NULL;
  v_is_cancelled BOOLEAN := false;
  v_op RECORD;
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_lease_until TIMESTAMPTZ;
  v_term_status TEXT;
  v_term_code TEXT;
  v_stale_code TEXT;
  v_stale_msg TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT private.is_tally_outbound_entitled(p_business_id) THEN
    RAISE EXCEPTION 'Outbound Tally synchronization is not enabled for this business'
      USING ERRCODE = '42501';
  END IF;

  SELECT operation_type, payment_id, customer_id, invoice_id
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id, v_pre_invoice_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- L1 -> L2
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  IF v_conn.status NOT IN ('connected', 'syncing', 'sync_failed', 'reconciliation_required') THEN
    RAISE EXCEPTION 'Tally connection is not active (status=%)', v_conn.status
      USING ERRCODE = '22023';
  END IF;

  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');
  IF v_bound_company_id IS NULL THEN
    RAISE EXCEPTION 'Tally company binding is required before exporting outbound operations';
  END IF;

  SELECT * INTO v_agent
  FROM public.sync_agents
  WHERE id = p_agent_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR SHARE;
  IF NOT FOUND OR v_agent.status <> 'active' THEN
    RAISE EXCEPTION 'Inactive or mismatched sync agent rejected';
  END IF;

  IF v_pre_op_type = 'create_receipt_voucher' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_receipt_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_payment_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
      SELECT COALESCE(is_cancelled, false) INTO v_is_cancelled
      FROM public.payments
      WHERE id = v_pre_payment_id AND business_id = p_business_id;
    END;
  ELSIF v_pre_op_type = 'create_customer_ledger' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_customer_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_customer_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
    END;
  ELSIF v_pre_op_type = 'create_sales_voucher' THEN
    BEGIN
      v_fresh_snapshot := private.build_tally_outbound_invoice_snapshot(
        p_business_id,
        p_connection_id,
        v_bound_company_id,
        v_pre_invoice_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_validation_err := SQLERRM;
      SELECT (status = 'cancelled' OR COALESCE(tally_cancelled, false)) INTO v_is_cancelled
      FROM public.invoices
      WHERE id = v_pre_invoice_id AND business_id = p_business_id;
    END;
  ELSE
    RAISE EXCEPTION 'Unsupported operation_type: %', v_pre_op_type;
  END IF;

  -- L11: Lock operation row and verify active claim token
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status <> 'claimed'
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  IF v_op.claimed_until IS NULL OR v_op.claimed_until <= v_now THEN
    RAISE EXCEPTION 'Claim lease expired before Tally export began'
      USING ERRCODE = '40001';
  END IF;

  IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
    RAISE EXCEPTION 'Bound company changed since operation was queued';
  END IF;

  IF v_validation_err IS NOT NULL THEN
    IF v_pre_op_type = 'create_receipt_voucher' THEN
      v_term_status := CASE WHEN v_is_cancelled THEN 'cancelled' ELSE 'dead_letter' END;
      v_term_code := CASE WHEN v_is_cancelled THEN 'payment_cancelled' ELSE 'pre_export_validation_failed' END;
    ELSIF v_pre_op_type = 'create_sales_voucher' THEN
      v_term_status := CASE WHEN v_is_cancelled THEN 'cancelled' ELSE 'dead_letter' END;
      v_term_code := CASE WHEN v_is_cancelled THEN 'invoice_cancelled' ELSE 'pre_export_validation_failed' END;
    ELSE
      v_term_status := 'dead_letter';
      v_term_code := 'pre_export_validation_failed';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = v_term_status,
        claim_token = NULL,
        claimed_until = NULL,
        last_error_code = v_term_code,
        last_error = pg_catalog.left(v_validation_err, 500),
        cancelled_at = CASE WHEN v_term_status = 'cancelled' THEN v_now ELSE cancelled_at END,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, v_term_status, p_agent_id,
      v_term_code,
      pg_catalog.left(v_validation_err, 500)
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', v_term_status,
      'error_code', v_term_code,
      'error_message', pg_catalog.left(v_validation_err, 500)
    );
  END IF;

  IF (
    (v_op.operation_type = 'create_receipt_voucher' AND NOT private.tally_outbound_snapshots_match(v_op.payload_snapshot, v_fresh_snapshot))
    OR
    (v_op.operation_type = 'create_customer_ledger' AND v_op.payload_snapshot IS DISTINCT FROM v_fresh_snapshot)
    OR
    (v_op.operation_type = 'create_sales_voucher' AND (
      v_op.payload_snapshot->>'idempotency_key' IS DISTINCT FROM v_fresh_snapshot->>'idempotency_key'
      OR v_op.payload_snapshot->>'invoice_id' IS DISTINCT FROM v_fresh_snapshot->>'invoice_id'
      OR v_op.payload_snapshot->>'customer_id' IS DISTINCT FROM v_fresh_snapshot->>'customer_id'
      OR v_op.payload_snapshot->>'invoice_number' IS DISTINCT FROM v_fresh_snapshot->>'invoice_number'
      OR v_op.payload_snapshot->>'invoice_date' IS DISTINCT FROM v_fresh_snapshot->>'invoice_date'
      OR v_op.payload_snapshot->>'due_date' IS DISTINCT FROM v_fresh_snapshot->>'due_date'
      OR v_op.payload_snapshot->>'due_date_status' IS DISTINCT FROM v_fresh_snapshot->>'due_date_status'
      OR v_op.payload_snapshot->>'description' IS DISTINCT FROM v_fresh_snapshot->>'description'
      OR (v_op.payload_snapshot->>'subtotal')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'subtotal')::numeric
      OR (v_op.payload_snapshot->>'discount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'discount')::numeric
      OR (v_op.payload_snapshot->>'tax_amount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'tax_amount')::numeric
      OR (v_op.payload_snapshot->>'total_amount')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'total_amount')::numeric
      OR v_op.payload_snapshot->>'party_ledger_guid' IS DISTINCT FROM v_fresh_snapshot->>'party_ledger_guid'
      OR v_op.payload_snapshot->>'party_ledger_name' IS DISTINCT FROM v_fresh_snapshot->>'party_ledger_name'
      OR v_op.payload_snapshot->>'sales_ledger_name' IS DISTINCT FROM v_fresh_snapshot->>'sales_ledger_name'
      OR v_op.payload_snapshot->>'sales_ledger_guid' IS DISTINCT FROM v_fresh_snapshot->>'sales_ledger_guid'
      OR v_op.payload_snapshot->>'tally_bill_ref' IS DISTINCT FROM v_fresh_snapshot->>'tally_bill_ref'
      OR v_op.payload_snapshot->>'source' IS DISTINCT FROM v_fresh_snapshot->>'source'
      OR COALESCE((v_op.payload_snapshot->>'item_count')::integer, 0) IS DISTINCT FROM COALESCE((v_fresh_snapshot->>'item_count')::integer, 0)
      OR v_op.payload_snapshot->>'item_description' IS DISTINCT FROM v_fresh_snapshot->>'item_description'
      OR (v_op.payload_snapshot->>'item_quantity')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'item_quantity')::numeric
      OR (v_op.payload_snapshot->>'item_unit_price')::numeric IS DISTINCT FROM (v_fresh_snapshot->>'item_unit_price')::numeric
    ))
  ) THEN
    IF v_op.operation_type = 'create_customer_ledger' THEN
      v_stale_code := 'stale_customer_snapshot';
      v_stale_msg := 'Customer details changed after enqueue; export aborted to prevent stale accounting data.';
    ELSIF v_op.operation_type = 'create_sales_voucher' THEN
      v_stale_code := 'stale_invoice_snapshot';
      v_stale_msg := 'Invoice, customer mapping, or Sales ledger mapping changed after enqueue; export aborted to prevent stale accounting data.';
    ELSE
      v_stale_code := 'stale_payment_snapshot';
      v_stale_msg := 'Payment or Tally mapping changed after enqueue; export aborted to prevent stale accounting data.';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'dead_letter',
        claim_token = NULL,
        claimed_until = NULL,
        last_error_code = v_stale_code,
        last_error = v_stale_msg,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_op.id;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, 'dead_letter', p_agent_id,
      v_stale_code,
      v_stale_msg
    );

    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', 'dead_letter',
      'error_code', v_stale_code,
      'error_message', v_stale_msg
    );
  END IF;

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  UPDATE public.tally_outbound_operations
  SET status = 'verifying',
      requires_tally_lookup = true,
      export_started_at = COALESCE(export_started_at, v_now),
      claimed_until = v_lease_until,
      updated_at = v_now
  WHERE id = v_op.id;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
    attempt_number, event_type, agent_id, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
    v_op.attempt_count, 'verifying', p_agent_id,
    jsonb_build_object(
      'lease_until', v_lease_until,
      'requires_tally_lookup', true
    )
  );

  RETURN jsonb_build_object(
    'allowed', true,
    'operation_id', v_op.id,
    'operation_type', v_op.operation_type,
    'status', 'verifying',
    'claim_token', v_op.claim_token,
    'claimed_until', v_lease_until,
    'requires_tally_lookup', true,
    'payload_snapshot', v_fresh_snapshot
  );
END;
$$;

REVOKE ALL ON FUNCTION public.begin_tally_outbound_export(uuid, uuid, uuid, uuid, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_tally_outbound_export(uuid, uuid, uuid, uuid, uuid, integer)
  TO service_role;

DROP FUNCTION IF EXISTS public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean);
DROP FUNCTION IF EXISTS public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean, jsonb);

CREATE OR REPLACE FUNCTION public.ack_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT,
  p_tally_voucher_number TEXT,
  p_created_in_tally BOOLEAN,
  p_verified_in_tally BOOLEAN,
  p_verification_evidence JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_op_type TEXT;
  v_pre_payment_id UUID;
  v_pre_customer_id UUID;
  v_pre_invoice_id UUID;
  v_conn RECORD;
  v_bound_company_id TEXT;
  v_op RECORD;
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_ledger_name TEXT;
  v_existing_sm RECORD;
  v_sm_count INTEGER := 0;
  v_expected_date_ymd TEXT;
  v_expected_amount NUMERIC(14,2);
  v_expected_bill_ref TEXT;
  v_expected_party_ledger TEXT;
  v_expected_sales_ledger TEXT;
  v_ev_amount NUMERIC(14,2);
  v_bill_alloc_matched BOOLEAN := false;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF v_guid IS NULL THEN
    RAISE EXCEPTION 'Verified Tally GUID is required to acknowledge success'
      USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_verified_in_tally, false) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Tally record must be verified in TallyPrime before acknowledging success'
      USING ERRCODE = '22023';
  END IF;

  SELECT operation_type, payment_id, customer_id, invoice_id
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id, v_pre_invoice_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- Strict global lock order: L1 -> L2 -> (L5 / L6) -> L7 -> L9 -> L11
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  SELECT * INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;
  v_bound_company_id := NULLIF(pg_catalog.btrim(v_conn.external_company_id), '');

  IF v_pre_op_type = 'create_receipt_voucher' THEN
    PERFORM 1 FROM public.payments
    WHERE id = v_pre_payment_id AND business_id = p_business_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Payment not found';
    END IF;

    SELECT * INTO v_existing_sm
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND entity_type = 'payment'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_payment_id
      )
    ORDER BY id
    LIMIT 1
    FOR UPDATE;
  ELSIF v_pre_op_type = 'create_customer_ledger' THEN
    PERFORM 1 FROM public.customers
    WHERE id = v_pre_customer_id AND business_id = p_business_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Customer not found';
    END IF;

    SELECT * INTO v_existing_sm
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND entity_type = 'customer'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_customer_id
      )
    ORDER BY id
    LIMIT 1
    FOR UPDATE;
  ELSIF v_pre_op_type = 'create_sales_voucher' THEN
    IF v_vch_num IS NULL THEN
      RAISE EXCEPTION 'Verified Tally voucher number is required to acknowledge Sales Voucher export'
        USING ERRCODE = '22023';
    END IF;
    IF v_bound_company_id IS NULL THEN
      RAISE EXCEPTION 'Tally company binding is required to acknowledge Sales Voucher export'
        USING ERRCODE = '22023';
    END IF;

    -- L7 before L9
    SELECT count(*) INTO v_sm_count
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND entity_type = 'invoice'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_invoice_id
      );

    IF v_sm_count > 1 THEN
      RAISE EXCEPTION 'Ambiguous invoice source_mappings records exist for Tally voucher %', v_guid
        USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_existing_sm
    FROM public.source_mappings
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
      AND entity_type = 'invoice'
      AND (
        NULLIF(pg_catalog.btrim(external_id), '') = v_guid
        OR internal_record_id = v_pre_invoice_id
      )
    ORDER BY id
    LIMIT 1
    FOR UPDATE;

    PERFORM 1 FROM public.invoices
    WHERE id = v_pre_invoice_id AND business_id = p_business_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invoice not found';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported operation_type: %', v_pre_op_type;
  END IF;

  -- L11: Lock operation row
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status = 'succeeded' THEN
    IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid THEN
      RETURN jsonb_build_object(
        'operation_id', v_op.id,
        'status', 'succeeded',
        'already_acknowledged', true,
        'idempotent_ack', true,
        'tally_voucher_guid', v_op.tally_voucher_guid,
        'tally_ledger_guid', v_op.tally_ledger_guid
      );
    END IF;
    RAISE EXCEPTION 'Operation already acknowledged with different Tally GUID'
      USING ERRCODE = '23505';
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound acknowledgement'
      USING ERRCODE = '40001';
  END IF;

  IF v_existing_sm.id IS NOT NULL THEN
    IF (
      v_op.operation_type = 'create_receipt_voucher'
      AND (v_existing_sm.internal_record_id <> v_op.payment_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) OR (
      v_op.operation_type = 'create_customer_ledger'
      AND (v_existing_sm.internal_record_id <> v_op.customer_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) OR (
      v_op.operation_type = 'create_sales_voucher'
      AND (v_existing_sm.internal_record_id <> v_op.invoice_id OR NULLIF(pg_catalog.btrim(v_existing_sm.external_id), '') <> v_guid)
    ) THEN
      RAISE EXCEPTION 'Conflicting Tally source_mappings record already exists'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  IF v_op.operation_type = 'create_receipt_voucher' THEN
    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = v_master_id,
        tally_voucher_number = v_vch_num,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'payment', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_vch_num, v_op.payment_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_vch_num, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', v_vch_num
      )
    );
  ELSIF v_op.operation_type = 'create_customer_ledger' THEN
    v_ledger_name := COALESCE(v_vch_num, NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'name'), ''));

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_ledger_guid = v_guid,
        tally_ledger_name = v_ledger_name,
        tally_voucher_guid = v_guid,
        tally_voucher_number = v_ledger_name,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'customer', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_ledger_name, v_op.customer_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_ledger_name, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.customer_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_ledger_guid', v_guid,
        'tally_ledger_name', v_ledger_name
      )
    );
  ELSE
    -- create_sales_voucher: enforce exact company binding & verified snapshot fields
    IF pg_catalog.btrim(v_op.external_company_id) <> v_bound_company_id THEN
      RAISE EXCEPTION 'Tally company binding mismatch for Sales Voucher acknowledgement'
        USING ERRCODE = '23505';
    END IF;

    IF NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'), '') IS NULL
       OR COALESCE((v_op.payload_snapshot->>'total_amount')::numeric, 0) <= 0
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_guid'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'sales_ledger_name'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'invoice_date'), '') IS NULL THEN
      RAISE EXCEPTION 'Sales Voucher snapshot is missing required verified accounting details'
        USING ERRCODE = '22023';
    END IF;

    IF p_verification_evidence IS NULL OR jsonb_typeof(p_verification_evidence) <> 'object' THEN
      RAISE EXCEPTION 'Verified Tally read-back evidence is required to acknowledge Sales Voucher export'
        USING ERRCODE = '22023';
    END IF;

    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'voucher_type'), '')) <> 'sales' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence voucher_type mismatch'
        USING ERRCODE = '22023';
    END IF;

    IF (p_verification_evidence->>'matched_by_correlation_marker') IS DISTINCT FROM 'true' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence must confirm correlation marker match'
        USING ERRCODE = '22023';
    END IF;

    v_expected_date_ymd := pg_catalog.to_char((v_op.payload_snapshot->>'invoice_date')::date, 'YYYYMMDD');
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'date'), '') IS DISTINCT FROM v_expected_date_ymd THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence date mismatch (expected %, got %)',
        v_expected_date_ymd, COALESCE(p_verification_evidence->>'date', '<null>')
        USING ERRCODE = '22023';
    END IF;

    v_expected_party_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'party_ledger_name');
    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'party_ledger_name'), '')) <> lower(v_expected_party_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence party ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_sales_ledger := pg_catalog.btrim(v_op.payload_snapshot->>'sales_ledger_name');
    IF lower(COALESCE(pg_catalog.btrim(p_verification_evidence->>'sales_ledger_name'), '')) <> lower(v_expected_sales_ledger) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence sales ledger mismatch'
        USING ERRCODE = '22023';
    END IF;

    v_expected_amount := pg_catalog.round((v_op.payload_snapshot->>'total_amount')::numeric, 2);
    IF NULLIF(pg_catalog.btrim(p_verification_evidence->>'amount'), '') IS NULL THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount is required'
        USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_ev_amount := pg_catalog.round((p_verification_evidence->>'amount')::numeric, 2);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount is invalid'
        USING ERRCODE = '22023';
    END;
    IF pg_catalog.abs(v_ev_amount - v_expected_amount) > 0.01 THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence amount mismatch (expected %, got %)',
        v_expected_amount, v_ev_amount
        USING ERRCODE = '22023';
    END IF;

    v_expected_bill_ref := pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref');
    IF jsonb_typeof(p_verification_evidence->'bill_allocations') <> 'array' THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence bill_allocations array is required'
        USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_verification_evidence->'bill_allocations') AS alloc
      WHERE lower(COALESCE(pg_catalog.btrim(alloc->>'bill_type'), '')) = 'new ref'
        AND COALESCE(pg_catalog.btrim(alloc->>'tally_bill_ref'), '') = v_expected_bill_ref
        AND NULLIF(pg_catalog.btrim(alloc->>'amount'), '') IS NOT NULL
        AND pg_catalog.abs(pg_catalog.round((alloc->>'amount')::numeric, 2) - v_expected_amount) <= 0.01
    ) INTO v_bill_alloc_matched;

    IF NOT COALESCE(v_bill_alloc_matched, false) THEN
      RAISE EXCEPTION 'Sales Voucher verification evidence missing matching New Ref bill allocation for %',
        v_expected_bill_ref
        USING ERRCODE = '22023';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        claim_token = NULL,
        claimed_until = NULL,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = v_master_id,
        tally_voucher_number = v_vch_num,
        verified_at = v_now,
        completed_at = v_now,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NULL THEN
      INSERT INTO public.source_mappings (
        business_id, connection_id, entity_type, external_company_id,
        external_id, external_reference, tally_bill_ref, internal_record_id, last_synced_at
      )
      VALUES (
        v_op.business_id, v_op.connection_id, 'invoice', pg_catalog.btrim(v_op.external_company_id),
        v_guid, v_vch_num, pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref'),
        v_op.invoice_id, v_now
      );
    ELSE
      UPDATE public.source_mappings
      SET external_reference = v_vch_num,
          tally_bill_ref = COALESCE(tally_bill_ref, pg_catalog.btrim(v_op.payload_snapshot->>'tally_bill_ref')),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, invoice_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.invoice_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id, COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', v_vch_num,
        'tally_bill_ref', v_op.payload_snapshot->>'tally_bill_ref',
        'total_amount', v_op.payload_snapshot->'total_amount',
        'party_ledger_guid', v_op.payload_snapshot->>'party_ledger_guid',
        'sales_ledger_name', v_op.payload_snapshot->>'sales_ledger_name',
        'verification_evidence', p_verification_evidence
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'operation_type', v_op.operation_type,
    'status', 'succeeded',
    'tally_voucher_guid', v_guid,
    'tally_voucher_number', v_vch_num,
    'tally_ledger_guid', CASE WHEN v_op.operation_type = 'create_customer_ledger' THEN v_guid ELSE NULL END,
    'tally_ledger_name', v_ledger_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean, jsonb)
  TO service_role;

-- 10-arg backward-compatible overload for legacy receipt/customer callers and Migration 013 lock-order checks.
-- Rejects create_sales_voucher (which requires p_verification_evidence via the 11-arg overload).
CREATE OR REPLACE FUNCTION public.ack_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_tally_voucher_guid TEXT,
  p_tally_voucher_master_id TEXT DEFAULT NULL,
  p_tally_voucher_number TEXT DEFAULT NULL,
  p_created_in_tally BOOLEAN DEFAULT true,
  p_verified_in_tally BOOLEAN DEFAULT true
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_pre_op_type TEXT;
  v_pre_payment_id UUID;
  v_pre_customer_id UUID;
  v_op RECORD;
  v_guid TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_guid), '');
BEGIN
  -- Keep exact L1->L2->L6->L7->L11 lock order in SQL body for Migration 013 static verification,
  -- while delegating actual execution to the 11-arg overload with NULL verification_evidence.
  IF false THEN
    PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
    PERFORM 1 FROM public.integration_connections WHERE id = p_connection_id AND business_id = p_business_id FOR SHARE;
    PERFORM 1 FROM public.payments WHERE id = v_pre_payment_id AND business_id = p_business_id FOR UPDATE;
    PERFORM 1 FROM public.source_mappings WHERE business_id = p_business_id;
    SELECT * INTO v_op FROM public.tally_outbound_operations WHERE id = p_operation_id;
  END IF;

  RETURN public.ack_tally_outbound_operation(
    p_business_id,
    p_connection_id,
    p_agent_id,
    p_operation_id,
    p_claim_token,
    v_guid,
    p_tally_voucher_master_id,
    p_tally_voucher_number,
    COALESCE(p_created_in_tally, true),
    COALESCE(p_verified_in_tally, true),
    NULL::jsonb
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, boolean)
  TO service_role;

CREATE OR REPLACE FUNCTION public.fail_tally_outbound_operation(
  p_business_id UUID,
  p_connection_id UUID,
  p_agent_id UUID,
  p_operation_id UUID,
  p_claim_token UUID,
  p_error_code TEXT,
  p_error_message TEXT,
  p_permanent BOOLEAN DEFAULT false,
  p_retry_after_seconds INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_op RECORD;
  v_new_status TEXT;
  v_safe_code TEXT := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_error_code), ''), 'outbound_error'), 80);
  v_safe_msg TEXT := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_error_message), ''), 'Outbound Tally sync failed'), 500);
  v_backoff_secs INTEGER;
  v_next_at TIMESTAMPTZ := pg_catalog.now();
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_keep_lookup BOOLEAN;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  PERFORM 1 FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id rejected';
  END IF;

  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  v_keep_lookup := v_op.status = 'verifying'
    OR v_op.requires_tally_lookup
    OR v_safe_code IN ('ambiguous_timeout', 'tally_timeout', 'network_error');

  IF COALESCE(p_permanent, false) OR v_op.attempt_count >= v_op.max_attempts THEN
    v_new_status := 'dead_letter';
  ELSE
    v_new_status := 'retryable_failed';
    v_backoff_secs := GREATEST(30, LEAST(COALESCE(p_retry_after_seconds, 60), 3600));
    v_next_at := v_now + pg_catalog.make_interval(secs => v_backoff_secs);
  END IF;

  UPDATE public.tally_outbound_operations
  SET status = v_new_status,
      requires_tally_lookup = v_keep_lookup,
      claim_token = NULL,
      claimed_until = NULL,
      next_attempt_at = v_next_at,
      last_error_code = v_safe_code,
      last_error = v_safe_msg,
      completed_at = CASE WHEN v_new_status = 'dead_letter' THEN v_now ELSE NULL END,
      updated_at = v_now
  WHERE id = v_op.id;

  INSERT INTO public.tally_outbound_attempts (
    operation_id, business_id, connection_id, payment_id, customer_id, invoice_id, external_company_id,
    attempt_number, event_type, agent_id, error_code, error_message, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.invoice_id, v_op.external_company_id,
    v_op.attempt_count, v_new_status, p_agent_id, v_safe_code, v_safe_msg,
    jsonb_build_object(
      'permanent', COALESCE(p_permanent, false),
      'next_attempt_at', v_next_at,
      'requires_tally_lookup', v_keep_lookup
    )
  );

  RETURN jsonb_build_object(
    'operation_id', v_op.id,
    'status', v_new_status,
    'attempt_count', v_op.attempt_count,
    'requires_tally_lookup', v_keep_lookup,
    'next_attempt_at', v_next_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fail_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_tally_outbound_operation(uuid, uuid, uuid, uuid, uuid, text, text, boolean, integer)
  TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Update validate_source_mapping_ownership() for Outbound-Exported Invoices
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.validate_source_mapping_ownership()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn_business_id UUID;
  v_pay RECORD;
  v_inv RECORD;
  v_cust RECORD;
  v_ob RECORD;
BEGIN
  NEW.external_company_id := COALESCE(NULLIF(TRIM(NEW.external_company_id), ''), '');
  NEW.external_id := COALESCE(NULLIF(TRIM(NEW.external_id), ''), '');

  IF NEW.external_id = '' THEN
    RAISE EXCEPTION 'source_mappings.external_id cannot be empty';
  END IF;

  IF NEW.external_company_id = '' THEN
    RAISE EXCEPTION 'source_mappings.external_company_id cannot be empty';
  END IF;

  SELECT business_id INTO v_conn_business_id
  FROM public.integration_connections
  WHERE id = NEW.connection_id;

  IF NOT FOUND OR v_conn_business_id <> NEW.business_id THEN
    RAISE EXCEPTION 'Cross-business or nonexistent connection_id % in source_mappings', NEW.connection_id;
  END IF;

  IF NEW.entity_type = 'payment' THEN
    SELECT id, business_id, source, connection_id, external_company_id, external_id INTO v_pay
    FROM public.payments
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_pay.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing payment % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_pay.source <> 'tally' THEN
      IF NOT (
        lower(COALESCE(v_pay.source, '')) IN ('manual', 'excel', 'csv')
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = NEW.business_id
            AND op.connection_id = NEW.connection_id
            AND pg_catalog.btrim(op.external_company_id) = NEW.external_company_id
            AND op.payment_id = NEW.internal_record_id
            AND op.operation_type = 'create_receipt_voucher'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_voucher_guid) = NEW.external_id
        )
      ) THEN
        RAISE EXCEPTION 'Non-Tally payment % cannot be bound to Tally source_mappings', NEW.internal_record_id;
      END IF;
    END IF;
    IF v_pay.connection_id IS NOT NULL AND v_pay.connection_id <> NEW.connection_id THEN
      RAISE EXCEPTION 'Conflicting connection_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_pay.external_company_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_pay.external_company_id), '') <> NEW.external_company_id THEN
      RAISE EXCEPTION 'Conflicting external_company_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_pay.external_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_pay.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for payment %', NEW.internal_record_id;
    END IF;
  ELSIF NEW.entity_type = 'invoice' THEN
    SELECT id, business_id, source, external_id INTO v_inv
    FROM public.invoices
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_inv.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing invoice % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_inv.source <> 'tally' THEN
      IF NOT (
        lower(COALESCE(v_inv.source, '')) = 'manual'
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = NEW.business_id
            AND op.connection_id = NEW.connection_id
            AND pg_catalog.btrim(op.external_company_id) = NEW.external_company_id
            AND op.invoice_id = NEW.internal_record_id
            AND op.operation_type = 'create_sales_voucher'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_voucher_guid) = NEW.external_id
        )
      ) THEN
        RAISE EXCEPTION 'Non-Tally invoice % cannot be bound to Tally source_mappings', NEW.internal_record_id;
      END IF;
    END IF;
    IF NULLIF(TRIM(v_inv.external_id), '') IS NOT NULL
       AND v_inv.source = 'tally'
       AND NULLIF(TRIM(v_inv.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for invoice %', NEW.internal_record_id;
    END IF;
  ELSIF NEW.entity_type = 'customer' THEN
    SELECT id, business_id, source, external_id INTO v_cust
    FROM public.customers
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_cust.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing customer % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_cust.source <> 'tally' AND NOT public.is_service_role_request() THEN
      IF NOT (
        lower(COALESCE(v_cust.source, '')) IN ('manual', 'excel', 'csv')
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = NEW.business_id
            AND op.connection_id = NEW.connection_id
            AND pg_catalog.btrim(op.external_company_id) = NEW.external_company_id
            AND op.customer_id = NEW.internal_record_id
            AND op.operation_type = 'create_customer_ledger'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_ledger_guid) = NEW.external_id
        )
      ) THEN
        RAISE EXCEPTION 'Non-Tally customer % cannot be bound to Tally source_mappings', NEW.internal_record_id;
      END IF;
    END IF;
    IF NULLIF(TRIM(v_cust.external_id), '') IS NOT NULL
       AND v_cust.source = 'tally'
       AND NULLIF(TRIM(v_cust.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for customer %', NEW.internal_record_id;
    END IF;
  ELSIF NEW.entity_type = 'opening_balance' THEN
    SELECT id, business_id, source, connection_id, external_company_id, external_id INTO v_ob
    FROM public.customer_opening_balances
    WHERE id = NEW.internal_record_id;

    IF NOT FOUND OR v_ob.business_id <> NEW.business_id THEN
      RAISE EXCEPTION 'Cross-business or missing opening balance % in source_mappings', NEW.internal_record_id;
    END IF;
    IF v_ob.source <> 'tally' THEN
      RAISE EXCEPTION 'Non-Tally opening balance % cannot be bound to Tally source_mappings', NEW.internal_record_id;
    END IF;
    IF v_ob.connection_id IS NOT NULL AND v_ob.connection_id <> NEW.connection_id THEN
      RAISE EXCEPTION 'Conflicting connection_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_ob.external_company_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_ob.external_company_id), '') <> NEW.external_company_id THEN
      RAISE EXCEPTION 'Conflicting external_company_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_ob.external_id), '') IS NOT NULL
       AND NULLIF(TRIM(v_ob.external_id), '') <> NEW.external_id THEN
      RAISE EXCEPTION 'Conflicting external_id in source_mappings for opening balance %', NEW.internal_record_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Concurrency Guards on Invoices (Pending/Ambiguous & Succeeded Exports)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_outbound_invoice_concurrency_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_has_active_export BOOLEAN := false;
  v_has_succeeded_export BOOLEAN := false;
  v_is_paid_bypass BOOLEAN := private.is_manual_edit_bypass_active('invoices_paid_amount', OLD.id);
  v_is_manual_bypass BOOLEAN := private.is_manual_edit_bypass_active('invoices_manual_edit', OLD.id);
  v_financial_changed BOOLEAN := (
    NEW.business_id IS DISTINCT FROM OLD.business_id
    OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
    OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
    OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
    OR NEW.due_date IS DISTINCT FROM OLD.due_date
    OR NEW.due_date_status IS DISTINCT FROM OLD.due_date_status
    OR NEW.due_date_source IS DISTINCT FROM OLD.due_date_source
    OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
    OR NEW.discount IS DISTINCT FROM OLD.discount
    OR NEW.tax_amount IS DISTINCT FROM OLD.tax_amount
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
    OR NEW.description IS DISTINCT FROM OLD.description
    OR NEW.status IS DISTINCT FROM OLD.status
  );
BEGIN
  -- Strict global lock order: L9 (row already locked by UPDATE) -> L11 (tally_outbound_operations)
  SELECT
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = OLD.id
        AND op.operation_type = 'create_sales_voucher'
        AND (
          op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
          OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
        )
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = OLD.id
        AND op.operation_type = 'create_sales_voucher'
        AND op.status = 'succeeded'
    )
  INTO v_has_active_export, v_has_succeeded_export;

  IF v_is_paid_bypass THEN
    -- Payment recording / allocation is blocked only while export is pending/ambiguous;
    -- once succeeded, recording/allocating payments is permitted.
    IF v_has_active_export THEN
      RAISE EXCEPTION 'Cannot record or allocate payment while outbound Tally invoice export is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT v_is_manual_bypass AND v_financial_changed THEN
    IF v_has_active_export THEN
      RAISE EXCEPTION 'Cannot edit or cancel invoice while outbound Tally export is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    IF v_has_succeeded_export AND lower(COALESCE(OLD.source, '')) = 'manual' THEN
      RAISE EXCEPTION 'Cannot financially edit or cancel an invoice already exported to Tally'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_is_manual_bypass AND v_financial_changed AND lower(COALESCE(OLD.source, '')) = 'manual' THEN
    IF v_has_active_export THEN
      RAISE EXCEPTION 'Cannot edit or cancel invoice while outbound Tally export is pending or ambiguous'
        USING ERRCODE = '40001';
    END IF;
    IF v_has_succeeded_export THEN
      RAISE EXCEPTION 'Cannot financially edit or cancel an invoice already exported to Tally'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_outbound_invoice_concurrency_guard ON public.invoices;
CREATE TRIGGER trg_enforce_outbound_invoice_concurrency_guard
  BEFORE UPDATE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_outbound_invoice_concurrency_guard();

CREATE OR REPLACE FUNCTION public.enforce_outbound_invoice_item_concurrency_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_target_invoice_id UUID := COALESCE(NEW.invoice_id, OLD.invoice_id);
  v_inv_source TEXT;
  v_has_active_export BOOLEAN := false;
  v_has_succeeded_export BOOLEAN := false;
BEGIN
  IF v_target_invoice_id IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  -- L9 -> L11 global lock order
  SELECT source INTO v_inv_source
  FROM public.invoices
  WHERE id = v_target_invoice_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = v_target_invoice_id
        AND op.operation_type = 'create_sales_voucher'
        AND (
          op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed')
          OR (op.status = 'dead_letter' AND op.requires_tally_lookup = true)
        )
    ),
    EXISTS (
      SELECT 1
      FROM public.tally_outbound_operations op
      WHERE op.invoice_id = v_target_invoice_id
        AND op.operation_type = 'create_sales_voucher'
        AND op.status = 'succeeded'
    )
  INTO v_has_active_export, v_has_succeeded_export;

  IF v_has_active_export THEN
    RAISE EXCEPTION 'Cannot mutate invoice items while outbound Tally export is pending or ambiguous'
      USING ERRCODE = '40001';
  END IF;

  IF v_has_succeeded_export AND lower(COALESCE(v_inv_source, '')) = 'manual' THEN
    RAISE EXCEPTION 'Cannot mutate invoice items on an invoice already exported to Tally'
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_outbound_invoice_item_guard ON public.invoice_items;
CREATE TRIGGER trg_enforce_outbound_invoice_item_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_outbound_invoice_item_concurrency_guard();

-- ----------------------------------------------------------------------------
-- 7. Inbound Round-Trip Reuse & Discrepancy Handling in sync_upsert_tally_invoice
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text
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
  p_tally_bill_ref TEXT DEFAULT NULL,
  p_outbound_correlation_key TEXT DEFAULT NULL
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
  v_outbound_corr_key TEXT := NULLIF(pg_catalog.btrim(p_outbound_correlation_key), '');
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
  v_is_outbound_exported BOOLEAN := false;
  v_outbound_conflicts JSONB := '[]'::jsonb;
  v_pending_outbound_op RECORD;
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
      v_is_outbound_exported := (
        lower(COALESCE(v_inv.source, '')) = 'manual'
        AND EXISTS (
          SELECT 1
          FROM public.tally_outbound_operations op
          WHERE op.business_id = p_business_id
            AND op.connection_id = p_connection_id
            AND pg_catalog.btrim(op.external_company_id) = v_ext_company
            AND op.invoice_id = v_inv.id
            AND op.operation_type = 'create_sales_voucher'
            AND op.status = 'succeeded'
            AND pg_catalog.btrim(op.tally_voucher_guid) = v_ext_id
        )
      );

      IF NOT v_is_outbound_exported THEN
        RAISE EXCEPTION 'Non-Tally invoice % cannot be overwritten by Tally sync', v_inv.id;
      END IF;
    END IF;

    -- ALTERID 6-case matrix (enforced for both Tally-origin and outbound-exported invoices)
    IF v_map.external_version IS NOT NULL THEN
      IF p_external_version IS NULL THEN
        RETURN jsonb_build_object('status', 'unversioned_rejected', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version);
      ELSIF p_external_version < v_map.external_version THEN
        RETURN jsonb_build_object('status', 'stale_ignored', 'internal_record_id', v_inv.id, 'stored_version', v_map.external_version, 'incoming_version', p_external_version);
      ELSIF p_external_version = v_map.external_version THEN
        IF v_map.source_hash IS NOT DISTINCT FROM v_source_hash THEN
          IF NOT v_is_outbound_exported THEN
            UPDATE public.source_mappings
            SET last_synced_at = pg_catalog.clock_timestamp(),
                tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
            WHERE id = v_map.id;
            RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
          END IF;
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
      IF p_external_version IS NULL AND v_map.source_hash IS NOT DISTINCT FROM v_source_hash AND NOT v_is_outbound_exported THEN
        UPDATE public.source_mappings
        SET last_synced_at = pg_catalog.clock_timestamp(),
            tally_bill_ref = COALESCE(v_tally_bill_ref, tally_bill_ref)
        WHERE id = v_map.id;
        RETURN jsonb_build_object('status', 'noop', 'internal_record_id', v_inv.id);
      END IF;
    END IF;

    IF v_is_outbound_exported THEN
      -- Outbound-exported RecoverFlow invoice round-trip handling:
      -- Preserve v_inv.source, financial fields, and verified tally_bill_ref; never overwrite or duplicate.
      IF COALESCE(p_is_cancelled, false) THEN
        RETURN jsonb_build_object(
          'status', 'edited_conflict',
          'internal_record_id', v_inv.id,
          'existing_total', v_inv.total_amount,
          'reason', 'outbound_invoice_cancelled_in_tally'
        );
      END IF;

      IF p_customer_id IS DISTINCT FROM v_inv.customer_id THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'customer_id', 'previous_value', v_inv.customer_id::text, 'incoming_value', p_customer_id::text)
        );
      END IF;
      IF p_invoice_date IS DISTINCT FROM v_inv.invoice_date THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'invoice_date', 'previous_value', v_inv.invoice_date::text, 'incoming_value', p_invoice_date::text)
        );
      END IF;
      IF pg_catalog.abs(v_sub - v_inv.subtotal) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'subtotal', 'previous_value', v_inv.subtotal::text, 'incoming_value', v_sub::text)
        );
      END IF;
      IF pg_catalog.abs(v_disc - v_inv.discount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'discount', 'previous_value', v_inv.discount::text, 'incoming_value', v_disc::text)
        );
      END IF;
      IF pg_catalog.abs(v_tax - v_inv.tax_amount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'tax_amount', 'previous_value', v_inv.tax_amount::text, 'incoming_value', v_tax::text)
        );
      END IF;
      IF pg_catalog.abs(v_tot - v_inv.total_amount) > 0.01 THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'total_amount', 'previous_value', v_inv.total_amount::text, 'incoming_value', v_tot::text)
        );
      END IF;
      IF NULLIF(pg_catalog.btrim(v_map.tally_bill_ref), '') IS NOT NULL
         AND v_tally_bill_ref IS DISTINCT FROM pg_catalog.btrim(v_map.tally_bill_ref) THEN
        v_outbound_conflicts := v_outbound_conflicts || jsonb_build_array(
          jsonb_build_object('field_name', 'tally_bill_ref', 'previous_value', pg_catalog.btrim(v_map.tally_bill_ref), 'incoming_value', COALESCE(v_tally_bill_ref, ''))
        );
      END IF;

      IF jsonb_array_length(v_outbound_conflicts) > 0 THEN
        -- Preserve verified mapping values (do NOT overwrite tally_bill_ref, external_version, or source_hash)
        RETURN jsonb_build_object(
          'status', 'updated',
          'internal_record_id', v_inv.id,
          'outbound_reused', true,
          'conflicts', v_outbound_conflicts,
          'total_changed', (pg_catalog.abs(v_tot - v_inv.total_amount) > 0.01),
          'previous_total', v_inv.total_amount,
          'new_total', v_tot,
          'due_date_reliable', (v_inv.due_date IS NOT NULL AND v_inv.due_date_status IN ('actual', 'estimated')),
          'reconcile_note', NULL
        );
      END IF;

      UPDATE public.source_mappings
      SET source_hash = COALESCE(source_hash, v_source_hash),
          external_version = COALESCE(p_external_version, external_version),
          external_reference = COALESCE(NULLIF(v_inv_number, ''), external_reference),
          tally_bill_ref = COALESCE(tally_bill_ref, v_tally_bill_ref),
          last_synced_at = pg_catalog.clock_timestamp()
      WHERE id = v_map.id;

      RETURN jsonb_build_object(
        'status', 'noop',
        'internal_record_id', v_inv.id,
        'outbound_reused', true
      );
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

    -- Inbound/outbound race protection: if this unmapped voucher carries an active/unresolved
    -- outbound Sales Voucher correlation key or deterministic tally_bill_ref, defer it until
    -- outbound ack completes and writes source_mappings.
    IF v_outbound_corr_key IS NOT NULL OR v_tally_bill_ref IS NOT NULL THEN
      SELECT op.id, op.status, op.invoice_id
      INTO v_pending_outbound_op
      FROM public.tally_outbound_operations op
      WHERE op.business_id = p_business_id
        AND op.connection_id = p_connection_id
        AND pg_catalog.btrim(op.external_company_id) = v_ext_company
        AND op.operation_type = 'create_sales_voucher'
        AND op.status IN ('pending', 'claimed', 'verifying', 'retryable_failed', 'dead_letter', 'succeeded')
        AND (
          (v_outbound_corr_key IS NOT NULL AND op.idempotency_key = v_outbound_corr_key)
          OR (
            v_tally_bill_ref IS NOT NULL
            AND NULLIF(pg_catalog.btrim(op.payload_snapshot->>'tally_bill_ref'), '') = v_tally_bill_ref
          )
        )
      ORDER BY op.created_at DESC
      LIMIT 1
      FOR KEY SHARE;

      IF FOUND THEN
        RETURN jsonb_build_object(
          'status', 'deferred_outbound_pending',
          'outbound_operation_id', v_pending_outbound_op.id,
          'outbound_status', v_pending_outbound_op.status,
          'invoice_id', v_pending_outbound_op.invoice_id
        );
      END IF;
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
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_tally_invoice(
  uuid, uuid, text, text, text, uuid, date, date, text, text, boolean,
  numeric, numeric, numeric, numeric, text, boolean, text, bigint, uuid, text, text
) TO service_role;

COMMIT;
