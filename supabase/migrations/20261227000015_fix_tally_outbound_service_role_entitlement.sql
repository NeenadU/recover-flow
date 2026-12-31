-- Migration 015: Harden Tally Outbound Entitlement (Fail-Closed Without Weakening Service-Role Boundary)
-- Forward-only migration built on top of migrations 000-014.
-- Does NOT modify migrations 000-014 or any applied remote migration.
--
-- Architectural finding:
--   In Supabase's managed PostgreSQL architecture, both Staging (oxmxzisoysquoabnvlwu)
--   and Production (xboxpmihpscndexsxytq) run with `current_database() = 'postgres'`,
--   and PostgreSQL has no non-spoofable built-in GUC or catalog identifying the
--   Supabase project ref. Permitting `service_role` calls with missing `ref`/`iss`
--   claims in `private.is_tally_outbound_entitled()` would allow a `service_role`
--   caller in Production (if an allowlist row ever existed) to bypass the project
--   boundary.
--
--   Therefore, this migration MUST NOT allow missing `ref`/`iss` claims for
--   `service_role`. Instead, it preserves the strict Staging `ref`/`iss` check for
--   all callers (and additionally requires `v_claims` to be a JSON object), while
--   the Staging `tally-outbound` Edge Function must supply a Staging `service_role`
--   JWT carrying `ref = 'oxmxzisoysquoabnvlwu'` rather than a claimless `sb_secret_...`
--   key.

BEGIN;

CREATE OR REPLACE FUNCTION private.is_tally_outbound_entitled(
  p_business_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_claims_raw TEXT;
  v_claims JSONB;
  v_jwt_ref TEXT;
  v_jwt_iss TEXT;
BEGIN
  IF p_business_id IS NULL THEN
    RETURN false;
  END IF;

  -- Require PostgREST-verified request.jwt.claims JSON object carrying Staging
  -- project identity (oxmxzisoysquoabnvlwu) for ALL callers, including service_role.
  -- Missing, malformed, non-object, or Production claims fail closed.
  v_claims_raw := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('request.jwt.claims', true)), '');
  IF v_claims_raw IS NULL THEN
    RETURN false;
  END IF;

  BEGIN
    v_claims := v_claims_raw::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN false;
  END;

  IF pg_catalog.jsonb_typeof(v_claims) <> 'object' THEN
    RETURN false;
  END IF;

  v_jwt_ref := NULLIF(pg_catalog.btrim(v_claims ->> 'ref'), '');
  v_jwt_iss := NULLIF(pg_catalog.btrim(v_claims ->> 'iss'), '');

  IF NOT COALESCE(
    v_jwt_ref = 'oxmxzisoysquoabnvlwu'
    OR (
      v_jwt_iss IS NOT NULL
      AND v_jwt_iss LIKE 'https://oxmxzisoysquoabnvlwu.supabase.co/%'
    ),
    false
  ) THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM private.tally_outbound_staging_allowlist a
    WHERE a.id = true
      AND a.business_id = p_business_id
      AND a.environment = 'staging'
      AND a.project_ref = 'oxmxzisoysquoabnvlwu'
  );
END;
$$;

REVOKE ALL ON FUNCTION private.is_tally_outbound_entitled(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
