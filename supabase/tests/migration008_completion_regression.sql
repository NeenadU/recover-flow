DO $$
DECLARE
  v_business_id uuid := '11111111-1111-4111-8111-111111111111';
  v_connection_id uuid := '22222222-2222-4222-8222-222222222222';
  v_sync_log_id uuid := '33333333-3333-4333-8333-333333333333';
  v_grant_id uuid := '44444444-4444-4444-8444-444444444444';
  v_owner_id uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_result jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', false);

  INSERT INTO auth.users(id, email, created_at, updated_at)
  VALUES (v_owner_id, 'migration008-regression@example.test', now(), now())
  ON CONFLICT (id) DO NOTHING;

  DELETE FROM public.tally_reprocessing_grants WHERE business_id = v_business_id;
  DELETE FROM public.sync_logs WHERE business_id = v_business_id;
  DELETE FROM public.integration_connections WHERE business_id = v_business_id;
  DELETE FROM public.businesses WHERE id = v_business_id;

  INSERT INTO public.businesses(id, name, owner_id)
  VALUES (v_business_id, 'Migration 008 Regression', v_owner_id);

  INSERT INTO public.integration_connections(
    id, business_id, provider, connection_name, status, configuration
  )
  VALUES (
    v_connection_id, v_business_id, 'tally', 'Regression',
    'syncing', '{}'::jsonb
  );

  INSERT INTO public.sync_logs(
    id, business_id, connection_id, sync_type, status,
    records_processed, records_created, records_updated, records_failed,
    error_details
  )
  VALUES (
    v_sync_log_id, v_business_id, v_connection_id, 'manual', 'running',
    0, 0, 0, 0, '[]'::jsonb
  );

  INSERT INTO public.tally_reprocessing_grants(
    id, business_id, connection_id, sync_log_id, allowed_sync_type,
    status, reason, expires_at
  )
  VALUES (
    v_grant_id, v_business_id, v_connection_id, v_sync_log_id, 'manual',
    'active', 'Migration 008 regression test', now() + interval '1 hour'
  );

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_sync_log_id, 'completed'
  );
  IF v_result->>'status' <> 'ok' THEN
    RAISE EXCEPTION 'normal completion failed: %', v_result;
  END IF;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_sync_log_id, 'completed'
  );
  IF v_result->>'idempotent' <> 'true' THEN
    RAISE EXCEPTION 'duplicate completion was not idempotent: %', v_result;
  END IF;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id, v_sync_log_id, 'partial'
  );
  IF v_result->>'status' <> 'conflict' THEN
    RAISE EXCEPTION 'conflicting completion was accepted: %', v_result;
  END IF;

  v_result := public.sync_complete_run(
    v_business_id, v_connection_id,
    'ffffffff-ffff-4fff-8fff-ffffffffffff',
    'completed'
  );
  IF v_result->>'status' <> 'not_found' THEN
    RAISE EXCEPTION 'missing sync log was not rejected: %', v_result;
  END IF;

  v_result := public.sync_complete_run(
    v_business_id,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    v_sync_log_id,
    'completed'
  );
  IF v_result->>'status' <> 'not_found' THEN
    RAISE EXCEPTION 'tenant mismatch was not rejected: %', v_result;
  END IF;

  IF (SELECT status FROM public.sync_logs WHERE id = v_sync_log_id) <> 'completed' THEN
    RAISE EXCEPTION 'sync log did not remain completed';
  END IF;

  IF (SELECT status FROM public.tally_reprocessing_grants WHERE id = v_grant_id) <> 'consumed' THEN
    RAISE EXCEPTION 'reprocessing grant was not consumed exactly once';
  END IF;

  IF (
    SELECT p.provolatile
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private' AND p.proname = 'derive_invoice_status'
  ) <> 's' THEN
    RAISE EXCEPTION 'derive_invoice_status is not STABLE';
  END IF;
END
$$;
