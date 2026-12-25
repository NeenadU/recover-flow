-- Migration 014: Staging-Only Allowlist Entitlement for Outbound Tally Sync
-- Forward-only migration built on top of migrations 000-013.
-- Does NOT modify migrations 000-013 or any applied remote migration.
--
-- Scope:
--   1. Creates private.tally_outbound_staging_allowlist in the private schema,
--      enforcing at most one explicitly designated Staging test business
--      (id = true single-row constraint, environment = 'staging',
--      project_ref = 'oxmxzisoysquoabnvlwu').
--   2. Empty by default: no business is enabled until an explicit, separately
--      approved Staging SQL operation inserts the single test business UUID.
--   3. Revokes ALL privileges on the allowlist table from PUBLIC, anon,
--      authenticated, and service_role, with RLS enabled (zero permissive policies).
--   4. Updates private.is_tally_outbound_entitled(uuid) to fail closed unless:
--      - the allowlist row matches p_business_id, environment='staging', and
--        project_ref='oxmxzisoysquoabnvlwu', AND
--      - the PostgREST-verified request.jwt.claims carries Staging project
--        identity (ref='oxmxzisoysquoabnvlwu' or
--        iss='https://oxmxzisoysquoabnvlwu.supabase.co/auth/v1').
--      Any missing, malformed, or Production (xboxpmihpscndexsxytq) JWT
--      identity fails closed (returns false), even if an allowlist row exists.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Private Staging-Only Allowlist Table (Empty by Default; Single-Row Cap)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS private.tally_outbound_staging_allowlist (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id = true),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  environment TEXT NOT NULL CHECK (environment = 'staging'),
  project_ref TEXT NOT NULL DEFAULT 'oxmxzisoysquoabnvlwu'
    CHECK (project_ref = 'oxmxzisoysquoabnvlwu'),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE private.tally_outbound_staging_allowlist ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.tally_outbound_staging_allowlist
  FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. Integrate Allowlist + Staging JWT Identity Guard
-- ----------------------------------------------------------------------------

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

  -- Verify PostgREST-injected JWT claims belong strictly to Staging
  -- (oxmxzisoysquoabnvlwu). Fail closed if missing, malformed, or Production.
  v_claims_raw := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('request.jwt.claims', true)), '');
  IF v_claims_raw IS NULL THEN
    RETURN false;
  END IF;

  BEGIN
    v_claims := v_claims_raw::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN false;
  END;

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

  RETURN jsonb_build_object(
    'enabled', v_enabled,
    'reason', CASE
      WHEN v_enabled THEN 'staging_allowlist_enabled'
      ELSE 'outbound_entitlement_not_configured'
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tally_outbound_entitlement_status(uuid) TO authenticated, service_role;

COMMIT;
