-- Regression test for Migration 018: Safe Tally Connection Reconciliation Status Refresh
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_owner_id UUID := '11111111-1111-4111-8111-111111111018';
  v_viewer_id UUID := '22222222-2222-4222-8222-222222222018';
  v_other_user_id UUID := '33333333-3333-4333-8333-333333333018';
  v_biz_id UUID := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa018';
  v_other_biz_id UUID := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb018';
  v_conn_id UUID := 'cccccccc-cccc-4ccc-8ccc-ccccccccc018';
  v_other_conn_id UUID := 'dddddddd-dddd-4ddd-8ddd-ddddddddd018';
  v_issue_1 UUID := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeee001';
  v_issue_2 UUID := 'eeeeeeee-eeee-4eee-8eee-eeeeeeeee002';
  v_conflict_1 UUID := 'ffffffff-ffff-4fff-8fff-fffffffff001';
  v_cust_id UUID := '99999999-9999-4999-8999-999999999018';
  v_sync_log_id UUID := '88888888-8888-4888-8888-888888888018';
  v_res JSONB;
  v_status TEXT;
  v_s TEXT;
BEGIN
  -- Seed auth users
  INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_owner_id, 'owner018@example.com', '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_viewer_id, 'viewer018@example.com', '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_other_user_id, 'other018@example.com', '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.businesses (id, name, owner_id)
  VALUES
    (v_biz_id, 'Test Biz 018', v_owner_id),
    (v_other_biz_id, 'Other Biz 018', v_other_user_id)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.business_members (business_id, user_id, role)
  VALUES
    (v_biz_id, v_viewer_id, 'viewer')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.customers (id, business_id, name, phone, source)
  VALUES (v_cust_id, v_biz_id, 'Customer 018', '9999999018', 'manual')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.integration_connections (
    id, business_id, provider, status, external_company_id, external_company_name, last_error
  )
  VALUES
    (v_conn_id, v_biz_id, 'tallyprime', 'reconciliation_required', 'comp-018', 'Company 018', 'previous error'),
    (v_other_conn_id, v_other_biz_id, 'tallyprime', 'reconciliation_required', 'comp-other', 'Other Co', NULL)
  ON CONFLICT (id) DO NOTHING;

  -- Seed two open reconciliation issues and one pending field conflict
  INSERT INTO public.reconciliation_issues (
    id, business_id, connection_id, issue_type, entity_type, internal_record_id,
    external_id, description, status
  )
  VALUES
    (v_issue_1, v_biz_id, v_conn_id, 'missing_bill_details', 'invoice', NULL, 'ext-1', 'No due date', 'open'),
    (v_issue_2, v_biz_id, v_conn_id, 'balance_mismatch', 'customer', v_cust_id, 'ext-2', 'Stale mismatch', 'open');

  INSERT INTO public.sync_field_conflicts (
    id, business_id, connection_id, entity_type, internal_record_id, external_id,
    field_name, previous_value, incoming_value, status
  )
  VALUES
    (v_conflict_1, v_biz_id, v_conn_id, 'customer', v_cust_id, 'ext-2', 'phone', '111', '222', 'pending');

  -- 1. Unauthorized user / viewer / cross-business connection must fail closed
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_other_user_id, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
    RAISE EXCEPTION 'Expected unauthorized user to be rejected';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_viewer_id, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
    RAISE EXCEPTION 'Expected read-only viewer to be rejected';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_id, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.refresh_tally_connection_reconciliation_status(v_biz_id, v_other_conn_id);
    RAISE EXCEPTION 'Expected cross-business connection to be rejected';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;

  -- 2. Remaining open issues keep status in reconciliation_required
  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  IF (v_res->>'changed')::boolean IS NOT FALSE
     OR v_res->>'status' <> 'reconciliation_required'
     OR v_res->>'reason' <> 'blockers_remaining' THEN
    RAISE EXCEPTION 'Unexpected result with open blockers: %', v_res;
  END IF;

  -- Acknowledge/resolve issues, leaving pending conflict -> still blocked
  UPDATE public.reconciliation_issues SET status = 'acknowledged' WHERE id = v_issue_1;
  UPDATE public.reconciliation_issues SET status = 'resolved', resolved_at = now() WHERE id = v_issue_2;

  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  IF (v_res->>'changed')::boolean IS NOT FALSE
     OR (v_res->>'open_issues')::integer <> 0
     OR (v_res->>'pending_conflicts')::integer <> 1
     OR v_res->>'status' <> 'reconciliation_required' THEN
    RAISE EXCEPTION 'Expected pending conflict to block transition: %', v_res;
  END IF;

  -- Clear pending conflict
  UPDATE public.sync_field_conflicts SET status = 'kept_manual', resolved_at = now() WHERE id = v_conflict_1;

  -- 3. Running sync_log blocks transition
  INSERT INTO public.sync_logs (id, business_id, connection_id, sync_type, status)
  VALUES (v_sync_log_id, v_biz_id, v_conn_id, 'incremental', 'running');

  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  IF (v_res->>'changed')::boolean IS NOT FALSE OR v_res->>'reason' <> 'sync_running' THEN
    RAISE EXCEPTION 'Expected running sync to block transition: %', v_res;
  END IF;

  UPDATE public.sync_logs SET status = 'partial', completed_at = now() WHERE id = v_sync_log_id;

  -- 4. Empty company binding blocks transition
  UPDATE public.integration_connections SET external_company_id = '   ' WHERE id = v_conn_id;
  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  IF (v_res->>'changed')::boolean IS NOT FALSE OR v_res->>'reason' <> 'company_binding_missing' THEN
    RAISE EXCEPTION 'Expected empty company binding to block transition: %', v_res;
  END IF;
  UPDATE public.integration_connections SET external_company_id = 'comp-018' WHERE id = v_conn_id;

  -- 5. Non-reconciliation statuses must never be overridden
  FOREACH v_s IN ARRAY ARRAY['sync_failed', 'disconnected', 'not_connected', 'pairing_required', 'syncing']
  LOOP
    UPDATE public.integration_connections SET status = v_s WHERE id = v_conn_id;
    v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
    SELECT status INTO v_status FROM public.integration_connections WHERE id = v_conn_id;
    IF (v_res->>'changed')::boolean IS NOT FALSE OR v_status <> v_s THEN
      RAISE EXCEPTION 'Non-reconciliation status % was altered: % (db=%)', v_s, v_res, v_status;
    END IF;
  END LOOP;

  -- 6. Successful transition when all blockers cleared
  UPDATE public.integration_connections SET status = 'reconciliation_required', last_error = 'stale' WHERE id = v_conn_id;
  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  SELECT status INTO v_status FROM public.integration_connections WHERE id = v_conn_id;
  IF (v_res->>'changed')::boolean IS NOT TRUE
     OR v_res->>'status' <> 'connected'
     OR v_status <> 'connected' THEN
    RAISE EXCEPTION 'Expected transition to connected, got: % (db=%)', v_res, v_status;
  END IF;

  -- 7. Idempotent repeated invocation
  v_res := public.refresh_tally_connection_reconciliation_status(v_biz_id, v_conn_id);
  IF (v_res->>'changed')::boolean IS NOT FALSE OR v_res->>'status' <> 'connected' THEN
    RAISE EXCEPTION 'Expected idempotent no-op on connected: %', v_res;
  END IF;
END;
$$;

ROLLBACK;
