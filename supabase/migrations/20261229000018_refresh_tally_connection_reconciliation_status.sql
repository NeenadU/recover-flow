-- Migration 018: Safe Tally Connection Reconciliation Status Refresh
-- Forward-only migration built on top of migrations 000-017.
-- Does NOT modify migrations 000-017 or any applied remote migration.
--
-- Scope:
--   Adds public.refresh_tally_connection_reconciliation_status(p_business_id, p_connection_id)
--   so an authenticated business writer (or service_role) can safely recalculate
--   an integration connection's status from 'reconciliation_required' -> 'connected'
--   after resolving/acknowledging reconciliation_issues or sync_field_conflicts
--   in the UI, without initiating a dummy sync run or touching financial/Tally state.

BEGIN;

CREATE OR REPLACE FUNCTION public.refresh_tally_connection_reconciliation_status(
  p_business_id UUID,
  p_connection_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conn public.integration_connections%ROWTYPE;
  v_has_running_sync BOOLEAN := false;
  v_open_issues INTEGER := 0;
  v_pending_conflicts INTEGER := 0;
BEGIN
  IF p_business_id IS NULL OR p_connection_id IS NULL THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  IF NOT public.is_service_role_request() THEN
    IF auth.uid() IS NULL OR NOT public.user_can_write_business(p_business_id) THEN
      RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Established global lock order: L1 (businesses) -> L2 (integration_connections) -> sync_logs
  PERFORM 1
  FROM public.businesses
  WHERE id = p_business_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_conn
  FROM public.integration_connections
  WHERE id = p_connection_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tally connection not found for business' USING ERRCODE = '22023';
  END IF;

  IF v_conn.provider NOT IN ('tally', 'tallyprime', 'tally_prime') THEN
    RAISE EXCEPTION 'Connection is not a TallyPrime integration' USING ERRCODE = '22023';
  END IF;

  -- Never override sync_failed, disconnected, not_connected, pairing, syncing, or connected.
  IF v_conn.status IS DISTINCT FROM 'reconciliation_required' THEN
    RETURN jsonb_build_object(
      'changed', false,
      'previous_status', v_conn.status,
      'status', v_conn.status,
      'reason', 'not_in_reconciliation_required'
    );
  END IF;

  -- Require valid persisted company binding before allowing transition to connected.
  IF NULLIF(pg_catalog.btrim(v_conn.external_company_id), '') IS NULL THEN
    RETURN jsonb_build_object(
      'changed', false,
      'previous_status', v_conn.status,
      'status', v_conn.status,
      'reason', 'company_binding_missing'
    );
  END IF;

  -- Do not transition while a sync run is actively running.
  SELECT EXISTS (
    SELECT 1
    FROM public.sync_logs
    WHERE business_id = p_business_id
      AND connection_id = p_connection_id
      AND status = 'running'
  ) INTO v_has_running_sync;

  IF v_has_running_sync THEN
    RETURN jsonb_build_object(
      'changed', false,
      'previous_status', v_conn.status,
      'status', v_conn.status,
      'reason', 'sync_running'
    );
  END IF;

  -- Count blockers using the exact predicates from public.sync_complete_run() (Migration 011).
  SELECT COUNT(*)
  INTO v_open_issues
  FROM public.reconciliation_issues
  WHERE business_id = p_business_id
    AND status = 'open';

  SELECT COUNT(*)
  INTO v_pending_conflicts
  FROM public.sync_field_conflicts
  WHERE business_id = p_business_id
    AND status = 'pending';

  IF (v_open_issues + v_pending_conflicts) > 0 THEN
    RETURN jsonb_build_object(
      'changed', false,
      'previous_status', v_conn.status,
      'status', v_conn.status,
      'reason', 'blockers_remaining',
      'open_issues', v_open_issues,
      'pending_conflicts', v_pending_conflicts
    );
  END IF;

  UPDATE public.integration_connections
  SET status = 'connected',
      last_error = NULL,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_connection_id
    AND business_id = p_business_id
    AND status = 'reconciliation_required';

  RETURN jsonb_build_object(
    'changed', true,
    'previous_status', 'reconciliation_required',
    'status', 'connected',
    'reason', 'all_blockers_cleared',
    'open_issues', 0,
    'pending_conflicts', 0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_tally_connection_reconciliation_status(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.refresh_tally_connection_reconciliation_status(uuid, uuid)
  TO authenticated, service_role;

COMMIT;
