BEGIN;

DO $$
DECLARE
  v_business_id UUID := '11111111-1111-4111-8111-111111111111';
  v_connection_id UUID := '22222222-2222-4222-8222-222222222222';
  v_other_connection_id UUID := '22222222-2222-4222-8222-222222222223';
  v_pending_log_id UUID := '33333333-3333-4333-8333-333333333331';
  v_item_log_id UUID := '33333333-3333-4333-8333-333333333332';
  v_failed_log_id UUID := '33333333-3333-4333-8333-333333333333';
  v_terminal_log_id UUID := '33333333-3333-4333-8333-333333333334';
  v_duplicate_log_id UUID := '33333333-3333-4333-8333-333333333335';
  v_duplicate_pending_status_log_id UUID := '33333333-3333-4333-8333-333333333336';
  v_customer_id UUID := '55555555-5555-4555-8555-555555555555';
  v_owner_id UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_result JSONB;
  v_rejected BOOLEAN;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', false);

  INSERT INTO auth.users(id, email, created_at, updated_at)
  VALUES (v_owner_id, 'migration011-regression@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  DELETE FROM public.sync_logs WHERE business_id = v_business_id;
  DELETE FROM public.integration_connections WHERE business_id = v_business_id;
  DELETE FROM public.businesses WHERE id = v_business_id;

  INSERT INTO public.businesses(id, name, owner_id)
  VALUES (v_business_id, 'Migration 011 Regression', v_owner_id);

  INSERT INTO public.integration_connections(
    id, business_id, provider, connection_name, status, external_company_id, configuration
  )
  VALUES (
    v_connection_id, v_business_id, 'tally', 'Regression',
    'syncing', 'COMPANY-011', '{}'::jsonb
  );

  INSERT INTO public.integration_connections(
    id, business_id, provider, connection_name, status, external_company_id, configuration
  )
  VALUES (
    v_other_connection_id, v_business_id, 'tally_secondary_test', 'Other Regression',
    'syncing', 'COMPANY-011', '{}'::jsonb
  );

  INSERT INTO public.customers(id, business_id, name, phone)
  VALUES (v_customer_id, v_business_id, 'Regression Customer', '9000000000');

  INSERT INTO public.sync_logs(
    id, business_id, connection_id, sync_type, status, records_failed
  )
  VALUES
    (v_pending_log_id, v_business_id, v_connection_id, 'incremental', 'running', 0),
    (v_item_log_id, v_business_id, v_connection_id, 'incremental', 'running', 0),
    (v_failed_log_id, v_business_id, v_connection_id, 'incremental', 'running', 1),
    (v_terminal_log_id, v_business_id, v_connection_id, 'incremental', 'running', 0),
    (v_duplicate_log_id, v_business_id, v_connection_id, 'incremental', 'running', 0),
    (v_duplicate_pending_status_log_id, v_business_id, v_connection_id, 'incremental', 'running', 0);

  v_rejected := false;
  BEGIN
    INSERT INTO public.sync_customer_balance_reconciliation_items(
      sync_log_id, business_id, connection_id, external_company_id, external_id,
      internal_record_id, closing_balance, closing_direction
    )
    VALUES (
      v_pending_log_id, v_business_id, v_connection_id, 'WRONG-COMPANY', 'ledger-wrong-company',
      v_customer_id, 125.00, 'debit'
    );
  EXCEPTION WHEN SQLSTATE '42501' THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'reconciliation item with a mismatched company was accepted';
  END IF;

  v_rejected := false;
  BEGIN
    INSERT INTO public.sync_customer_balance_reconciliation_items(
      sync_log_id, business_id, connection_id, external_company_id, external_id,
      internal_record_id, closing_balance, closing_direction
    )
    VALUES (
      v_pending_log_id, v_business_id, v_other_connection_id, 'COMPANY-011', 'ledger-wrong-connection',
      v_customer_id, 125.00, 'debit'
    );
  EXCEPTION WHEN SQLSTATE '42501' THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'reconciliation item with a mismatched connection was accepted';
  END IF;

  IF (
    SELECT customer_balance_reconciliation_status
    FROM public.sync_logs WHERE id = v_pending_log_id
  ) <> 'pending' THEN
    RAISE EXCEPTION 'new sync logs must start with pending customer-balance reconciliation';
  END IF;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_pending_log_id, 'completed'
  );
  IF v_result->>'status' <> 'reconciliation_incomplete' THEN
    RAISE EXCEPTION 'run without finalized reconciliation was accepted: %', v_result;
  END IF;

  INSERT INTO public.sync_customer_balance_reconciliation_items(
    sync_log_id, business_id, connection_id, external_company_id, external_id,
    internal_record_id, closing_balance, closing_direction
  )
  VALUES (
    v_item_log_id, v_business_id, v_connection_id, 'COMPANY-011', 'ledger-1',
    v_customer_id, 125.00, 'debit'
  );

  UPDATE public.sync_logs
  SET customer_balance_reconciliation_status = 'completed'
  WHERE id = v_item_log_id;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_item_log_id, 'completed'
  );
  IF v_result->>'status' <> 'reconciliation_incomplete' THEN
    RAISE EXCEPTION 'run with an unreconciled ledger item was accepted: %', v_result;
  END IF;

  UPDATE public.sync_customer_balance_reconciliation_items
  SET reconciled_at = clock_timestamp()
  WHERE sync_log_id = v_item_log_id;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_item_log_id, 'completed'
  );
  IF v_result->>'status' <> 'ok' THEN
    RAISE EXCEPTION 'fully reconciled run did not complete: %', v_result;
  END IF;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_failed_log_id, 'completed'
  );
  IF v_result->>'status' <> 'reconciliation_incomplete' THEN
    RAISE EXCEPTION 'run with failed entity records was accepted: %', v_result;
  END IF;

  IF (SELECT status FROM public.sync_logs WHERE id = v_failed_log_id) <> 'running' THEN
    RAISE EXCEPTION 'failed run was unexpectedly marked completed';
  END IF;

  -- Completion-first ordering: the trigger must reject a late registration.
  UPDATE public.sync_logs
  SET customer_balance_reconciliation_status = 'completed'
  WHERE id = v_terminal_log_id;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_terminal_log_id, 'completed'
  );
  IF v_result->>'status' <> 'ok' THEN
    RAISE EXCEPTION 'empty, finalized run did not complete: %', v_result;
  END IF;

  v_rejected := false;
  BEGIN
    INSERT INTO public.sync_customer_balance_reconciliation_items(
      sync_log_id, business_id, connection_id, external_company_id, external_id,
      internal_record_id, closing_balance, closing_direction
    )
    VALUES (
      v_terminal_log_id, v_business_id, v_connection_id, 'COMPANY-011', 'ledger-late',
      v_customer_id, 125.00, 'debit'
    );
  EXCEPTION WHEN SQLSTATE '55000' THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'reconciliation item was registered after sync completion';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.sync_customer_balance_reconciliation_items
    WHERE sync_log_id = v_terminal_log_id
  ) THEN
    RAISE EXCEPTION 'late reconciliation item remains after rejected registration';
  END IF;

  INSERT INTO public.sync_customer_balance_reconciliation_items(
    sync_log_id, business_id, connection_id, external_company_id, external_id,
    internal_record_id, closing_balance, closing_direction
  )
  VALUES (
    v_duplicate_log_id, v_business_id, v_connection_id, 'COMPANY-011', 'ledger-duplicate-pending',
    v_customer_id, 125.00, 'debit'
  );
  UPDATE public.sync_logs
  SET status = 'completed',
      customer_balance_reconciliation_status = 'completed'
  WHERE id = v_duplicate_log_id;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_duplicate_log_id, 'completed'
  );
  IF v_result->>'status' <> 'reconciliation_incomplete' THEN
    RAISE EXCEPTION 'duplicate completion accepted a terminal log with a pending item: %', v_result;
  END IF;

  UPDATE public.sync_logs
  SET status = 'completed'
  WHERE id = v_duplicate_pending_status_log_id;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_duplicate_pending_status_log_id, 'completed'
  );
  IF v_result->>'status' <> 'reconciliation_incomplete' THEN
    RAISE EXCEPTION 'duplicate completion bypassed a pending reconciliation status: %', v_result;
  END IF;
END
$$;

ROLLBACK;
