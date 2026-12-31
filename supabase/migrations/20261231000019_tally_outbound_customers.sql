-- Migration 019: Outbound Customer Ledger Synchronization
-- Forward-only migration built on top of migrations 000-018.
-- Does NOT modify any applied migration.
--
-- Scope:
--   1. Generalizes public.tally_outbound_operations and public.tally_outbound_attempts
--      to support both 'create_receipt_voucher' (existing) and 'create_customer_ledger' (new):
--        - Makes payment_id nullable on both tables.
--        - Adds customer_id FK + tally_ledger_guid + tally_ledger_name on tally_outbound_operations.
--        - Adds customer_id FK on tally_outbound_attempts.
--        - Enforces entity-consistency CHECK constraints so every operation targets
--          exactly one entity (payment_id for receipts; customer_id for customer ledgers).
--        - Replaces receipt unique index with partial unique index (WHERE payment_id IS NOT NULL)
--          and adds customer unique index (WHERE customer_id IS NOT NULL).
--   2. Adds private.build_tally_outbound_customer_snapshot(...) and
--      public.enqueue_tally_outbound_customer(p_customer_id UUID).
--   3. Extends claim_tally_outbound_operations, begin_tally_outbound_export,
--      ack_tally_outbound_operation, and fail_tally_outbound_operation to handle
--      create_customer_ledger while keeping create_receipt_voucher 100% backward-compatible.
--   4. Hardens validate_source_mapping_ownership() for non-Tally customer mappings
--      outside service_role sync so outbound customer mappings require a verified
--      succeeded create_customer_ledger operation.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Generalize tally_outbound_operations & tally_outbound_attempts
-- ----------------------------------------------------------------------------

ALTER TABLE public.tally_outbound_operations
  ALTER COLUMN payment_id DROP NOT NULL;

ALTER TABLE public.tally_outbound_operations
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES public.customers(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS tally_ledger_guid TEXT,
  ADD COLUMN IF NOT EXISTS tally_ledger_name TEXT;

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_operation_type_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_operation_type_check
  CHECK (operation_type IN ('create_receipt_voucher', 'create_customer_ledger'));

ALTER TABLE public.tally_outbound_operations
  DROP CONSTRAINT IF EXISTS tally_outbound_operations_entity_target_check;
ALTER TABLE public.tally_outbound_operations
  ADD CONSTRAINT tally_outbound_operations_entity_target_check CHECK (
    (operation_type = 'create_receipt_voucher' AND payment_id IS NOT NULL AND customer_id IS NULL)
    OR
    (operation_type = 'create_customer_ledger' AND customer_id IS NOT NULL AND payment_id IS NULL)
  );

DROP INDEX IF EXISTS public.idx_tally_outbound_ops_payment_company_unique;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_outbound_ops_payment_company_unique
  ON public.tally_outbound_operations (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id),
    operation_type,
    payment_id
  )
  WHERE payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tally_outbound_ops_customer_company_unique
  ON public.tally_outbound_operations (
    business_id,
    connection_id,
    pg_catalog.btrim(external_company_id),
    operation_type,
    customer_id
  )
  WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tally_outbound_ops_customer
  ON public.tally_outbound_operations (customer_id)
  WHERE customer_id IS NOT NULL;

ALTER TABLE public.tally_outbound_attempts
  ALTER COLUMN payment_id DROP NOT NULL;

ALTER TABLE public.tally_outbound_attempts
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES public.customers(id) ON DELETE CASCADE;

ALTER TABLE public.tally_outbound_attempts
  DROP CONSTRAINT IF EXISTS tally_outbound_attempts_entity_target_check;
ALTER TABLE public.tally_outbound_attempts
  ADD CONSTRAINT tally_outbound_attempts_entity_target_check
  CHECK (
    (payment_id IS NOT NULL AND customer_id IS NULL)
    OR
    (customer_id IS NOT NULL AND payment_id IS NULL)
  );

-- ----------------------------------------------------------------------------
-- 2. Customer Snapshot Builder & Enqueue RPC
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.build_tally_outbound_customer_snapshot(
  p_business_id UUID,
  p_connection_id UUID,
  p_external_company_id TEXT,
  p_customer_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_cust RECORD;
  v_clean_name TEXT;
  v_clean_phone TEXT;
  v_clean_email TEXT;
  v_idempotency_key TEXT;
BEGIN
  -- L5: Lock customer row
  SELECT * INTO v_cust
  FROM public.customers
  WHERE id = p_customer_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  IF NOT COALESCE(v_cust.is_active, true) THEN
    RAISE EXCEPTION 'Inactive customers cannot be exported to Tally'
      USING ERRCODE = '22023';
  END IF;

  v_clean_name := NULLIF(pg_catalog.btrim(v_cust.name), '');
  IF v_clean_name IS NULL THEN
    RAISE EXCEPTION 'Customer name is required before exporting to Tally'
      USING ERRCODE = '22023';
  END IF;

  v_clean_phone := NULLIF(pg_catalog.btrim(v_cust.phone), '');
  IF v_clean_phone IS NULL THEN
    RAISE EXCEPTION 'Customer phone is required before exporting to Tally'
      USING ERRCODE = '22023';
  END IF;

  v_clean_email := NULLIF(pg_catalog.btrim(v_cust.email), '');

  -- L7: Block if already mapped to a Tally customer ledger for the bound company
  IF EXISTS (
    SELECT 1
    FROM public.source_mappings sm
    WHERE sm.business_id = p_business_id
      AND sm.connection_id = p_connection_id
      AND pg_catalog.btrim(sm.external_company_id) = p_external_company_id
      AND sm.entity_type = 'customer'
      AND sm.internal_record_id = p_customer_id
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'Customer is already mapped to a Tally ledger'
      USING ERRCODE = '23505';
  END IF;

  v_idempotency_key := 'rf-cust-' || pg_catalog.lower(p_customer_id::text) || '-' || pg_catalog.lower(p_connection_id::text);

  RETURN jsonb_build_object(
    'idempotency_key', v_idempotency_key,
    'customer_id', v_cust.id,
    'business_id', p_business_id,
    'connection_id', p_connection_id,
    'external_company_id', p_external_company_id,
    'name', v_clean_name,
    'phone', v_clean_phone,
    'email', v_clean_email,
    'parent_group', 'Sundry Debtors',
    'source', COALESCE(NULLIF(pg_catalog.btrim(v_cust.source), ''), 'manual')
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_tally_outbound_customer_snapshot(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enqueue_tally_outbound_customer(
  p_customer_id UUID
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
  IF p_customer_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied or record not found';
  END IF;

  SELECT business_id INTO v_business_id
  FROM public.customers
  WHERE id = p_customer_id;

  IF NOT FOUND THEN
    IF public.is_service_role_request() THEN
      RAISE EXCEPTION 'Customer not found';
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
    RAISE EXCEPTION 'Tally company binding is required before exporting customers'
      USING ERRCODE = '22023';
  END IF;

  v_idempotency_key := 'rf-cust-' || pg_catalog.lower(p_customer_id::text) || '-' || pg_catalog.lower(v_conn.id::text);

  SELECT * INTO v_existing
  FROM public.tally_outbound_operations
  WHERE idempotency_key = v_idempotency_key;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'operation_id', v_existing.id,
      'status', v_existing.status,
      'idempotency_key', v_existing.idempotency_key,
      'already_enqueued', true,
      'tally_ledger_guid', v_existing.tally_ledger_guid,
      'tally_ledger_name', v_existing.tally_ledger_name
    );
  END IF;

  -- Strict lock order L5 -> L7 -> L11 inside snapshot builder
  v_snapshot := private.build_tally_outbound_customer_snapshot(
    v_business_id,
    v_conn.id,
    v_bound_company_id,
    p_customer_id
  );

  INSERT INTO public.tally_outbound_operations (
    business_id,
    connection_id,
    external_company_id,
    customer_id,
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
    p_customer_id,
    'create_customer_ledger',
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
      'tally_ledger_guid', v_existing.tally_ledger_guid,
      'tally_ledger_name', v_existing.tally_ledger_name
    );
  END IF;

  INSERT INTO public.tally_outbound_attempts (
    operation_id,
    business_id,
    connection_id,
    customer_id,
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
    p_customer_id,
    v_bound_company_id,
    0,
    'enqueued',
    auth.uid(),
    jsonb_build_object(
      'name', v_snapshot->>'name',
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

REVOKE ALL ON FUNCTION public.enqueue_tally_outbound_customer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_tally_outbound_customer(uuid) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Extend Claim, Begin-Export, Ack, and Fail RPCs for Customer + Receipt Ops
-- ----------------------------------------------------------------------------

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
DECLARE
  v_conn RECORD;
  v_agent RECORD;
  v_bound_company_id TEXT;
  v_eff_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 5), 25));
  v_eff_lease INTEGER := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 600));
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

  v_lease_until := v_now + pg_catalog.make_interval(secs => v_eff_lease);

  FOR v_op IN
    SELECT *
    FROM public.tally_outbound_operations
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND pg_catalog.btrim(external_company_id) = v_bound_company_id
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
        operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
        attempt_number, event_type, agent_id, details
      )
      VALUES (
        v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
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
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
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
        'claim_token', v_new_token,
        'operation_type', v_op.operation_type,
        'payment_id', v_op.payment_id,
        'customer_id', v_op.customer_id,
        'idempotency_key', v_op.idempotency_key,
        'attempt_count', v_op.attempt_count + 1,
        'max_attempts', v_op.max_attempts,
        'claimed_until', v_lease_until,
        'requires_tally_lookup', v_was_verifying,
        'payload_snapshot', v_op.payload_snapshot
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'operations', v_claimed,
    'claimed_count', jsonb_array_length(v_claimed)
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

  SELECT operation_type, payment_id, customer_id
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id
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
      v_is_cancelled := false;
    END;
  ELSE
    RAISE EXCEPTION 'Unsupported outbound operation_type: %', v_pre_op_type;
  END IF;

  -- L11: Lock outbound operation
  SELECT * INTO v_op
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  IF v_op.operation_type IS DISTINCT FROM v_pre_op_type
     OR v_op.payment_id IS DISTINCT FROM v_pre_payment_id
     OR v_op.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Outbound operation target changed concurrently' USING ERRCODE = '40001';
  END IF;

  IF v_op.status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'operation_id', v_op.id,
      'status', 'cancelled',
      'error_code', COALESCE(v_op.last_error_code, 'cancelled_before_export'),
      'error_message', COALESCE(v_op.last_error, 'Operation was cancelled before export')
    );
  END IF;

  IF v_op.status <> 'claimed'
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token
     OR (v_op.claimed_until IS NOT NULL AND v_op.claimed_until <= v_now) THEN
    RAISE EXCEPTION 'Stale, expired, or unauthorized claim token for outbound export'
      USING ERRCODE = '40001';
  END IF;

  IF v_validation_err IS NOT NULL THEN
    IF v_is_cancelled THEN
      v_term_status := 'cancelled';
      v_term_code := 'payment_reversed_before_export';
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
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
      v_op.attempt_count, v_term_status, p_agent_id, v_term_code, pg_catalog.left(v_validation_err, 500)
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
  ) THEN
    IF v_op.operation_type = 'create_customer_ledger' THEN
      v_stale_code := 'stale_customer_snapshot';
      v_stale_msg := 'Customer details changed after enqueue; export aborted to prevent stale accounting data.';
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
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, error_code, error_message
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
      v_op.attempt_count, 'dead_letter', p_agent_id, v_stale_code, v_stale_msg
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
    operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
    attempt_number, event_type, agent_id, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
    v_op.attempt_count, 'verifying', p_agent_id,
    jsonb_build_object('lease_until', v_lease_until, 'requires_tally_lookup', true)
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
  v_master_id TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_master_id), '');
  v_vch_num TEXT := NULLIF(pg_catalog.btrim(p_tally_voucher_number), '');
  v_ledger_name TEXT;
  v_existing_sm RECORD;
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

  SELECT operation_type, payment_id, customer_id
  INTO v_pre_op_type, v_pre_payment_id, v_pre_customer_id
  FROM public.tally_outbound_operations
  WHERE id = p_operation_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound operation not found';
  END IF;

  -- Strict global lock order: L1 -> L2 -> (L5 or L6) -> L7 -> L11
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
  ELSE
    RAISE EXCEPTION 'Unsupported outbound operation_type: %', v_pre_op_type;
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

  IF v_op.operation_type IS DISTINCT FROM v_pre_op_type
     OR v_op.payment_id IS DISTINCT FROM v_pre_payment_id
     OR v_op.customer_id IS DISTINCT FROM v_pre_customer_id THEN
    RAISE EXCEPTION 'Outbound operation target changed concurrently' USING ERRCODE = '40001';
  END IF;

  -- Idempotent replay on already-succeeded operation
  IF v_op.status = 'succeeded' THEN
    IF v_op.operation_type = 'create_receipt_voucher' THEN
      IF v_op.tally_voucher_guid IS NOT DISTINCT FROM v_guid THEN
        RETURN jsonb_build_object(
          'operation_id', v_op.id,
          'status', 'succeeded',
          'already_acknowledged', true,
          'tally_voucher_guid', v_op.tally_voucher_guid
        );
      END IF;
      RAISE EXCEPTION 'Operation already succeeded with a different Tally voucher GUID'
        USING ERRCODE = '23505';
    ELSE
      IF v_op.tally_ledger_guid IS NOT DISTINCT FROM v_guid THEN
        RETURN jsonb_build_object(
          'operation_id', v_op.id,
          'status', 'succeeded',
          'already_acknowledged', true,
          'tally_ledger_guid', v_op.tally_ledger_guid,
          'tally_ledger_name', v_op.tally_ledger_name
        );
      END IF;
      RAISE EXCEPTION 'Operation already succeeded with a different Tally ledger GUID'
        USING ERRCODE = '23505';
    END IF;
  END IF;

  IF v_op.status NOT IN ('claimed', 'verifying')
     OR v_op.claimed_by_agent_id IS DISTINCT FROM p_agent_id
     OR v_op.claim_token IS DISTINCT FROM p_claim_token THEN
    RAISE EXCEPTION 'Stale or unauthorized claim token for outbound operation'
      USING ERRCODE = '40001';
  END IF;

  IF v_op.operation_type = 'create_receipt_voucher' THEN
    IF v_existing_sm.id IS NOT NULL
       AND v_existing_sm.internal_record_id IS DISTINCT FROM v_op.payment_id THEN
      RAISE EXCEPTION 'Tally voucher GUID % is already mapped to a different payment %',
        v_guid, v_existing_sm.internal_record_id
        USING ERRCODE = '23505';
    END IF;

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        tally_voucher_guid = v_guid,
        tally_voucher_master_id = v_master_id,
        tally_voucher_number = v_vch_num,
        verified_at = v_now,
        completed_at = v_now,
        claimed_until = NULL,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NOT NULL THEN
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_vch_num, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    ELSE
      INSERT INTO public.source_mappings (
        business_id,
        connection_id,
        entity_type,
        external_company_id,
        external_id,
        external_reference,
        internal_record_id,
        last_synced_at
      )
      VALUES (
        v_op.business_id,
        v_op.connection_id,
        'payment',
        pg_catalog.btrim(v_op.external_company_id),
        v_guid,
        v_vch_num,
        v_op.payment_id,
        v_now
      );
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, NULL, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id,
      COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_voucher_guid', v_guid,
        'tally_voucher_master_id', v_master_id,
        'tally_voucher_number', v_vch_num
      )
    );

    RETURN jsonb_build_object(
      'operation_id', v_op.id,
      'status', 'succeeded',
      'already_acknowledged', false,
      'tally_voucher_guid', v_guid,
      'tally_voucher_number', v_vch_num
    );
  ELSE
    -- create_customer_ledger
    IF v_existing_sm.id IS NOT NULL
       AND v_existing_sm.internal_record_id IS DISTINCT FROM v_op.customer_id THEN
      RAISE EXCEPTION 'Tally ledger GUID % is already mapped to a different customer %',
        v_guid, v_existing_sm.internal_record_id
        USING ERRCODE = '23505';
    END IF;

    v_ledger_name := COALESCE(v_vch_num, NULLIF(pg_catalog.btrim(v_op.payload_snapshot->>'name'), ''));

    UPDATE public.tally_outbound_operations
    SET status = 'succeeded',
        requires_tally_lookup = false,
        tally_ledger_guid = v_guid,
        tally_ledger_name = v_ledger_name,
        verified_at = v_now,
        completed_at = v_now,
        claimed_until = NULL,
        last_error_code = NULL,
        last_error = NULL,
        updated_at = v_now
    WHERE id = v_op.id;

    IF v_existing_sm.id IS NOT NULL THEN
      UPDATE public.source_mappings
      SET external_reference = COALESCE(v_ledger_name, external_reference),
          last_synced_at = v_now
      WHERE id = v_existing_sm.id;
    ELSE
      INSERT INTO public.source_mappings (
        business_id,
        connection_id,
        entity_type,
        external_company_id,
        external_id,
        external_reference,
        internal_record_id,
        last_synced_at
      )
      VALUES (
        v_op.business_id,
        v_op.connection_id,
        'customer',
        pg_catalog.btrim(v_op.external_company_id),
        v_guid,
        v_ledger_name,
        v_op.customer_id,
        v_now
      );
    END IF;

    INSERT INTO public.tally_outbound_attempts (
      operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
      attempt_number, event_type, agent_id, created_in_tally, verified_in_tally, details
    )
    VALUES (
      v_op.id, v_op.business_id, v_op.connection_id, NULL, v_op.customer_id, v_op.external_company_id,
      v_op.attempt_count, 'succeeded', p_agent_id,
      COALESCE(p_created_in_tally, true), true,
      jsonb_build_object(
        'tally_ledger_guid', v_guid,
        'tally_ledger_name', v_ledger_name
      )
    );

    RETURN jsonb_build_object(
      'operation_id', v_op.id,
      'status', 'succeeded',
      'already_acknowledged', false,
      'tally_ledger_guid', v_guid,
      'tally_ledger_name', v_ledger_name
    );
  END IF;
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
    operation_id, business_id, connection_id, payment_id, customer_id, external_company_id,
    attempt_number, event_type, agent_id, error_code, error_message, details
  )
  VALUES (
    v_op.id, v_op.business_id, v_op.connection_id, v_op.payment_id, v_op.customer_id, v_op.external_company_id,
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
-- 4. Tighten validate_source_mapping_ownership() for Outbound Customers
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
      RAISE EXCEPTION 'Non-Tally invoice % cannot be bound to Tally source_mappings', NEW.internal_record_id;
    END IF;
    IF NULLIF(TRIM(v_inv.external_id), '') IS NOT NULL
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

COMMIT;
