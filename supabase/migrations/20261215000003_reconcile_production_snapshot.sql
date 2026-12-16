-- ============================================================================
-- RecoverFlow Production Snapshot Reconciliation Migration
-- Safely upgrades existing Production tables that pre-existed in
-- `baseline_schema.sql.txt` before Migration 1 (`20261215000001`) without
-- dropping tables/columns or losing existing rows, and acts as an idempotent
-- no-op on fresh Staging databases initialized from `20261214000000`.
--
-- IMPORTANT SAFETY NOTES:
--   - Does NOT drop `invoices_business_id_invoice_number_key`.
--   - Does NOT drop legacy columns (`error_details`, `pairing_code`, `agent_token`).
--   - Does NOT revoke or disconnect existing paired Tally agents.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Reconcile `public.import_batches`
-- ----------------------------------------------------------------------------
ALTER TABLE public.import_batches
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS worksheet_name TEXT,
  ADD COLUMN IF NOT EXISTS duplicate_strategy TEXT NOT NULL DEFAULT 'skip',
  ADD COLUMN IF NOT EXISTS skipped_records INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS error_report JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Preserve historical error payloads from legacy `error_details` column if present
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'import_batches'
      AND column_name = 'error_details'
  ) THEN
    EXECUTE $sql$
      UPDATE public.import_batches
      SET error_report = CASE
            WHEN jsonb_typeof(error_details) = 'array' THEN error_details
            ELSE jsonb_build_array(error_details)
          END
      WHERE error_details IS NOT NULL
        AND error_report = '[]'::jsonb
    $sql$;
  END IF;
END $$;

-- Normalize legacy `source = 'excel_csv'` rows non-destructively before constraint checks
UPDATE public.import_batches
SET source = CASE WHEN lower(file_type) = 'csv' THEN 'csv' ELSE 'excel' END
WHERE source = 'excel_csv';

ALTER TABLE public.import_batches
  ALTER COLUMN source SET DEFAULT 'excel',
  ALTER COLUMN file_type SET DEFAULT 'xlsx';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batches_source_check') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.import_batches
      WHERE source NOT IN ('excel', 'csv', 'tally_file', 'tally_agent')
    ) THEN
      ALTER TABLE public.import_batches
        ADD CONSTRAINT import_batches_source_check
        CHECK (source IN ('excel', 'csv', 'tally_file', 'tally_agent'));
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batches_duplicate_strategy_check') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.import_batches
      WHERE duplicate_strategy NOT IN ('skip', 'update', 'create_new')
    ) THEN
      ALTER TABLE public.import_batches
        ADD CONSTRAINT import_batches_duplicate_strategy_check
        CHECK (duplicate_strategy IN ('skip', 'update', 'create_new'));
    END IF;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_import_batches_business_created
  ON public.import_batches (business_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 2. Reconcile `public.sync_agents` (Preserve Existing Paired Agents)
-- ----------------------------------------------------------------------------
-- Token hashing compatibility verified against:
--   - `supabase/functions/tally-pair/index.ts`: `'rfa_' + 32 random bytes hex` -> sha256Hex(plainToken)
--   - `supabase/functions/_shared/agentAuth.ts`: `sha256Hex(rawToken.trim())` via UTF-8 WebCrypto SHA-256 lowercase hex
--   - `tally-sync-agent/app/api_client.py`: sends `Authorization: Bearer <agent_token>`
-- PostgreSQL `encode(extensions.digest(convert_to(trim(agent_token), 'UTF8'), 'sha256'), 'hex')`
-- produces the exact same UTF-8 SHA-256 lowercase 64-char hex digest.

ALTER TABLE public.sync_agents
  ADD COLUMN IF NOT EXISTS token_hash TEXT,
  ADD COLUMN IF NOT EXISTS token_prefix TEXT DEFAULT 'rfa_legacy',
  ADD COLUMN IF NOT EXISTS machine_info JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

DO $$
DECLARE
  v_has_agent_token BOOLEAN;
  v_null_count INTEGER := 0;
  v_sha256_count INTEGER := 0;
  v_rfa_count INTEGER := 0;
  v_other_count INTEGER := 0;
  v_dup_hash_count INTEGER := 0;
  v_bad_statuses TEXT;
  v_bad_status_count INTEGER := 0;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'sync_agents'
      AND column_name = 'agent_token'
  ) INTO v_has_agent_token;

  IF v_has_agent_token THEN
    PERFORM set_config('search_path', 'public, extensions', true);

    -- Inspect legacy token formats prior to migration (counts only; never log raw tokens)
    EXECUTE $sql$
      SELECT
        COUNT(*) FILTER (WHERE NULLIF(trim(agent_token), '') IS NULL),
        COUNT(*) FILTER (WHERE trim(agent_token) ~ '^[0-9a-fA-F]{64}$'),
        COUNT(*) FILTER (WHERE trim(agent_token) ~ '^rfa_[0-9a-fA-F]+' AND trim(agent_token) !~ '^[0-9a-fA-F]{64}$'),
        COUNT(*) FILTER (
          WHERE NULLIF(trim(agent_token), '') IS NOT NULL
            AND trim(agent_token) !~ '^[0-9a-fA-F]{64}$'
            AND trim(agent_token) !~ '^rfa_[0-9a-fA-F]+'
        )
      FROM public.sync_agents
      WHERE token_hash IS NULL
    $sql$ INTO v_null_count, v_sha256_count, v_rfa_count, v_other_count;

    RAISE NOTICE 'sync_agents pre-migration token audit: null_or_empty=%, existing_sha256_hex=%, rfa_plaintext=%, other_plaintext=%',
      v_null_count, v_sha256_count, v_rfa_count, v_other_count;

    -- Preserve NULL tokens as NULL, avoid double-hashing existing 64-char SHA-256 hex strings,
    -- and hash legacy plaintext tokens using UTF-8 SHA-256 lowercase hex.
    EXECUTE $sql$
      UPDATE public.sync_agents
      SET token_hash = CASE
            WHEN trim(agent_token) ~ '^[0-9a-fA-F]{64}$'
              THEN lower(trim(agent_token))
            ELSE encode(digest(convert_to(trim(agent_token), 'UTF8'), 'sha256'), 'hex')
          END,
          token_prefix = CASE
            WHEN trim(agent_token) ~ '^[0-9a-fA-F]{64}$'
              THEN COALESCE(NULLIF(token_prefix, ''), 'rfa_legacy')
            WHEN COALESCE(NULLIF(token_prefix, ''), 'rfa_legacy') = 'rfa_legacy'
              THEN left(trim(agent_token), 12)
            ELSE token_prefix
          END
      WHERE token_hash IS NULL
        AND NULLIF(trim(agent_token), '') IS NOT NULL
    $sql$;
  END IF;

  -- Check for duplicate token_hash collisions before creating unique index (do not expose hash values)
  SELECT COUNT(*) INTO v_dup_hash_count
  FROM (
    SELECT token_hash
    FROM public.sync_agents
    WHERE token_hash IS NOT NULL
    GROUP BY token_hash
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_hash_count > 0 THEN
    RAISE EXCEPTION 'Migration 003 aborted: % duplicate sync_agents.token_hash group(s) detected.', v_dup_hash_count;
  END IF;

  -- Preserve 'revoked' and 'offline' states; map legacy 'idle' -> 'active' (only when token_hash exists)
  -- or 'offline' (when NULL); map legacy 'inactive' -> 'offline' without activating it.
  UPDATE public.sync_agents
  SET status = CASE
        WHEN status = 'idle' THEN CASE WHEN token_hash IS NOT NULL THEN 'active' ELSE 'offline' END
        WHEN status = 'inactive' THEN 'offline'
        ELSE status
      END
  WHERE status IN ('idle', 'inactive');

  -- Raise clear diagnostics if any unexpected legacy status remains instead of silently skipping CHECK
  SELECT COUNT(*), string_agg(DISTINCT COALESCE(status, '<NULL>'), ', ' ORDER BY COALESCE(status, '<NULL>'))
  INTO v_bad_status_count, v_bad_statuses
  FROM public.sync_agents
  WHERE status IS NULL OR status NOT IN ('active', 'revoked', 'offline');

  IF v_bad_status_count > 0 THEN
    RAISE EXCEPTION 'Migration 003 aborted: % sync_agents row(s) have unexpected legacy status value(s): [%]',
      v_bad_status_count, v_bad_statuses;
  END IF;
END $$;

ALTER TABLE public.sync_agents
  ALTER COLUMN status SET DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sync_agents_status_check') THEN
    ALTER TABLE public.sync_agents
      ADD CONSTRAINT sync_agents_status_check
      CHECK (status IN ('active', 'revoked', 'offline'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_agents_token_hash_unique
  ON public.sync_agents (token_hash)
  WHERE token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sync_agents_business_status
  ON public.sync_agents (business_id, status);

-- ----------------------------------------------------------------------------
-- 3. Reconcile `public.integration_connections`
-- ----------------------------------------------------------------------------
ALTER TABLE public.integration_connections
  ADD COLUMN IF NOT EXISTS last_error TEXT;

-- Normalize legacy `'tally_prime'` provider name only where no `'tallyprime'` row exists for that business
UPDATE public.integration_connections c1
SET provider = 'tallyprime'
WHERE c1.provider = 'tally_prime'
  AND NOT EXISTS (
    SELECT 1
    FROM public.integration_connections c2
    WHERE c2.business_id = c1.business_id
      AND c2.provider = 'tallyprime'
  );

ALTER TABLE public.integration_connections
  ALTER COLUMN provider SET DEFAULT 'tallyprime',
  ALTER COLUMN connection_name SET DEFAULT 'TallyPrime Local';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'integration_connections_status_check') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.integration_connections
      WHERE status NOT IN (
        'not_connected',
        'pairing_required',
        'connected',
        'syncing',
        'sync_failed',
        'reconciliation_required',
        'disconnected'
      )
    ) THEN
      ALTER TABLE public.integration_connections
        ADD CONSTRAINT integration_connections_status_check
        CHECK (
          status IN (
            'not_connected',
            'pairing_required',
            'connected',
            'syncing',
            'sync_failed',
            'reconciliation_required',
            'disconnected'
          )
        );
    END IF;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_connections_business_provider
  ON public.integration_connections (business_id, provider);

-- ----------------------------------------------------------------------------
-- 4. Reconcile `public.source_mappings` Multi-Company Uniqueness Safely
-- ----------------------------------------------------------------------------
-- Snapshot constraint `source_mappings_business_id_connection_id_entity_type_exter_key`
-- omits `external_company_id`, blocking multi-company sync for the same external_id.
-- Verify existing rows first before removing the narrower constraint.
DO $$
DECLARE
  v_dup_count INTEGER;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'source_mappings_business_id_connection_id_entity_type_exter_key'
      AND conrelid = 'public.source_mappings'::regclass
  ) THEN
    SELECT COUNT(*) INTO v_dup_count
    FROM (
      SELECT 1
      FROM public.source_mappings
      GROUP BY business_id, connection_id, external_company_id, entity_type, external_id
      HAVING COUNT(*) > 1
    ) d;

    IF v_dup_count > 0 THEN
      RAISE EXCEPTION 'Cannot safely switch source_mappings uniqueness: % duplicate multi-company keys exist.', v_dup_count;
    END IF;

    ALTER TABLE public.source_mappings
      DROP CONSTRAINT source_mappings_business_id_connection_id_entity_type_exter_key;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_identity_unique
  ON public.source_mappings (business_id, connection_id, external_company_id, entity_type, external_id);

CREATE INDEX IF NOT EXISTS idx_source_mappings_internal
  ON public.source_mappings (business_id, entity_type, internal_record_id);

-- ----------------------------------------------------------------------------
-- 5. Reconcile `public.sync_logs`
-- ----------------------------------------------------------------------------
UPDATE public.sync_logs
SET status = 'completed'
WHERE status = 'success';

ALTER TABLE public.sync_logs
  ALTER COLUMN status SET DEFAULT 'running',
  ALTER COLUMN completed_at DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sync_logs_sync_type_check') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.sync_logs
      WHERE sync_type NOT IN ('initial', 'incremental', 'reconciliation', 'manual')
    ) THEN
      ALTER TABLE public.sync_logs
        ADD CONSTRAINT sync_logs_sync_type_check
        CHECK (sync_type IN ('initial', 'incremental', 'reconciliation', 'manual'));
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sync_logs_status_check') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.sync_logs
      WHERE status NOT IN ('running', 'completed', 'partial', 'failed')
    ) THEN
      ALTER TABLE public.sync_logs
        ADD CONSTRAINT sync_logs_status_check
        CHECK (status IN ('running', 'completed', 'partial', 'failed'));
    END IF;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Drop Legacy Permissive `*_all` Tally/Portability RLS Policies
-- ----------------------------------------------------------------------------
-- PERMISSION IMPACT DOCUMENTED:
--   In `baseline_schema.sql.txt`, these 7 legacy `FOR ALL` policies used
--   `public.is_business_member(business_id)` and combined via OR with Migration 1's
--   role-scoped policies, allowing `'viewer'` and `'member'` roles to bypass
--   `user_is_business_admin` / `user_can_write_business`.
--   Dropping them enforces:
--     - `integration_connections`, `sync_agents`: owner/admin write; all members read.
--     - `import_batches`, `payment_allocations`, `source_mappings`, `sync_checkpoints`, `sync_logs`:
--       owner/admin/member write; viewer read-only.
DROP POLICY IF EXISTS "import_batches_all" ON public.import_batches;
DROP POLICY IF EXISTS "integration_connections_all" ON public.integration_connections;
DROP POLICY IF EXISTS "payment_allocations_all" ON public.payment_allocations;
DROP POLICY IF EXISTS "source_mappings_all" ON public.source_mappings;
DROP POLICY IF EXISTS "sync_agents_all" ON public.sync_agents;
DROP POLICY IF EXISTS "sync_checkpoints_all" ON public.sync_checkpoints;
DROP POLICY IF EXISTS "sync_logs_all" ON public.sync_logs;
