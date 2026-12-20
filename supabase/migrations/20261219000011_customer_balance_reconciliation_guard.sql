BEGIN;

ALTER TABLE public.sync_logs
  ADD COLUMN customer_balance_reconciliation_status TEXT NOT NULL DEFAULT 'pending',
  ADD CONSTRAINT sync_logs_customer_balance_reconciliation_status_check
    CHECK (customer_balance_reconciliation_status IN ('pending', 'completed'));

CREATE TABLE public.sync_customer_balance_reconciliation_items (
  sync_log_id UUID NOT NULL REFERENCES public.sync_logs(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  external_company_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  internal_record_id UUID NOT NULL,
  closing_balance NUMERIC(14,2) NOT NULL CHECK (closing_balance >= 0),
  closing_direction TEXT NOT NULL CHECK (closing_direction IN ('debit', 'credit')),
  reconciled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (sync_log_id, external_company_id, external_id)
);

CREATE INDEX sync_customer_balance_reconciliation_items_pending_idx
  ON public.sync_customer_balance_reconciliation_items (sync_log_id)
  WHERE reconciled_at IS NULL;

ALTER TABLE public.sync_customer_balance_reconciliation_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sync_customer_balance_reconciliation_items FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.sync_customer_balance_reconciliation_items TO service_role;

CREATE OR REPLACE FUNCTION private.guard_customer_balance_reconciliation_item()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_connection_company_id TEXT;
  v_log_business_id UUID;
  v_log_connection_id UUID;
  v_log_status TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND (
    OLD.sync_log_id IS DISTINCT FROM NEW.sync_log_id
    OR OLD.business_id IS DISTINCT FROM NEW.business_id
    OR OLD.connection_id IS DISTINCT FROM NEW.connection_id
    OR OLD.external_company_id IS DISTINCT FROM NEW.external_company_id
    OR OLD.external_id IS DISTINCT FROM NEW.external_id
  ) THEN
    RAISE EXCEPTION 'Reconciliation item identity cannot be changed'
      USING ERRCODE = '42501';
  END IF;

  -- Match sync_complete_run's L1 business -> L2 connection -> sync-log order.
  PERFORM 1
  FROM public.businesses
  WHERE id = NEW.business_id
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reconciliation item business not found'
      USING ERRCODE = '42501';
  END IF;

  SELECT NULLIF(pg_catalog.btrim(external_company_id), '')
  INTO v_connection_company_id
  FROM public.integration_connections
  WHERE id = NEW.connection_id
    AND business_id = NEW.business_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reconciliation item connection does not belong to this business'
      USING ERRCODE = '42501';
  END IF;
  IF v_connection_company_id IS NULL
     OR v_connection_company_id IS DISTINCT FROM NULLIF(pg_catalog.btrim(NEW.external_company_id), '') THEN
    RAISE EXCEPTION 'Reconciliation item company does not match the bound connection company'
      USING ERRCODE = '42501';
  END IF;

  SELECT business_id, connection_id, status
  INTO v_log_business_id, v_log_connection_id, v_log_status
  FROM public.sync_logs
  WHERE id = NEW.sync_log_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reconciliation item sync log not found'
      USING ERRCODE = '42501';
  END IF;
  IF v_log_business_id IS DISTINCT FROM NEW.business_id
     OR v_log_connection_id IS DISTINCT FROM NEW.connection_id THEN
    RAISE EXCEPTION 'Reconciliation item sync log does not match its business and connection'
      USING ERRCODE = '42501';
  END IF;
  IF v_log_status <> 'running' THEN
    RAISE EXCEPTION 'Reconciliation items can only be registered for a running sync'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.customers
    WHERE id = NEW.internal_record_id
      AND business_id = NEW.business_id
  ) THEN
    RAISE EXCEPTION 'Reconciliation item customer does not belong to this business'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_customer_balance_reconciliation_item()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER sync_customer_balance_reconciliation_items_guard
  BEFORE INSERT OR UPDATE ON public.sync_customer_balance_reconciliation_items
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_customer_balance_reconciliation_item();

CREATE OR REPLACE FUNCTION public.sync_complete_run(
  p_business_id UUID,
  p_connection_id UUID,
  p_sync_log_id UUID,
  p_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status TEXT := TRIM(COALESCE(p_status, ''));
  v_log public.sync_logs%ROWTYPE;
  v_open_issues INTEGER := 0;
  v_pending_conflicts INTEGER := 0;
  v_next_conn_status TEXT;
  v_last_error TEXT;
BEGIN
  IF NOT public.is_service_role_request() THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  IF v_status NOT IN ('completed', 'partial', 'failed') THEN
    RAISE EXCEPTION 'Unsupported sync run status: %', v_status;
  END IF;

  -- Keep the established L1 business -> L2 connection -> sync-log lock order.
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Business % not found', p_business_id;
  END IF;

  PERFORM 1 FROM public.integration_connections
  WHERE id = p_connection_id AND business_id = p_business_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  SELECT * INTO v_log
  FROM public.sync_logs
  WHERE id = p_sync_log_id
    AND business_id = p_business_id
    AND connection_id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_log.status <> 'running' THEN
    IF v_log.status = v_status THEN
      IF v_status = 'completed' AND (
        v_log.records_failed > 0
        OR v_log.customer_balance_reconciliation_status <> 'completed'
        OR EXISTS (
          SELECT 1
          FROM public.sync_customer_balance_reconciliation_items AS item
          WHERE item.sync_log_id = p_sync_log_id
            AND item.business_id = p_business_id
            AND item.connection_id = p_connection_id
            AND item.reconciled_at IS NULL
        )
      ) THEN
        RETURN jsonb_build_object(
          'status', 'reconciliation_incomplete',
          'records_failed', v_log.records_failed,
          'customer_balance_reconciliation_status', v_log.customer_balance_reconciliation_status
        );
      END IF;

      RETURN jsonb_build_object(
        'status', 'ok',
        'idempotent', true,
        'connection_status',
          CASE
            WHEN v_status = 'failed' THEN 'sync_failed'
            WHEN EXISTS (
              SELECT 1 FROM public.reconciliation_issues
              WHERE business_id = p_business_id AND status = 'open'
            ) OR EXISTS (
              SELECT 1 FROM public.sync_field_conflicts
              WHERE business_id = p_business_id AND status = 'pending'
            ) THEN 'reconciliation_required'
            ELSE 'connected'
          END
      );
    END IF;

    RETURN jsonb_build_object(
      'status', 'conflict',
      'existing_status', v_log.status,
      'requested_status', v_status
    );
  END IF;

  IF v_status = 'completed' AND (
    v_log.records_failed > 0
    OR v_log.customer_balance_reconciliation_status <> 'completed'
    OR EXISTS (
      SELECT 1
      FROM public.sync_customer_balance_reconciliation_items AS item
      WHERE item.sync_log_id = p_sync_log_id
        AND item.business_id = p_business_id
        AND item.connection_id = p_connection_id
        AND item.reconciled_at IS NULL
    )
  ) THEN
    RETURN jsonb_build_object(
      'status', 'reconciliation_incomplete',
      'records_failed', v_log.records_failed,
      'customer_balance_reconciliation_status', v_log.customer_balance_reconciliation_status
    );
  END IF;

  UPDATE public.sync_logs
  SET status = v_status,
      completed_at = pg_catalog.clock_timestamp()
  WHERE id = p_sync_log_id;

  UPDATE public.tally_reprocessing_grants
  SET status = CASE WHEN v_status = 'failed' THEN 'failed' ELSE 'consumed' END,
      completed_at = pg_catalog.clock_timestamp()
  WHERE business_id = p_business_id
    AND connection_id = p_connection_id
    AND sync_log_id = p_sync_log_id
    AND status = 'active';

  SELECT COUNT(*) INTO v_open_issues
  FROM public.reconciliation_issues
  WHERE business_id = p_business_id AND status = 'open';

  SELECT COUNT(*) INTO v_pending_conflicts
  FROM public.sync_field_conflicts
  WHERE business_id = p_business_id AND status = 'pending';

  v_next_conn_status := CASE
    WHEN v_status = 'failed' THEN 'sync_failed'
    WHEN (v_open_issues + v_pending_conflicts) > 0 THEN 'reconciliation_required'
    ELSE 'connected'
  END;

  v_last_error := CASE
    WHEN v_status = 'failed' THEN 'Tally sync failed. Check the local agent logs for details.'
    ELSE NULL
  END;

  UPDATE public.integration_connections
  SET status = v_next_conn_status,
      last_error = v_last_error,
      last_sync_at = CASE
        WHEN v_status <> 'failed' THEN pg_catalog.clock_timestamp()
        ELSE last_sync_at
      END,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_connection_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'connection_status', v_next_conn_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_complete_run(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_complete_run(UUID, UUID, UUID, TEXT) TO service_role;

COMMIT;
