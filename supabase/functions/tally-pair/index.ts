import {
  authenticateAgent,
  checkRateLimit,
  corsHeaders,
  getAdminClient,
  jsonResponse,
  parseJsonBody,
  sha256Hex,
} from '../_shared/agentAuth.ts';

const PAIR_MAX_JSON_BODY_BYTES = 65_536; // 64 KiB
const PAIRING_CODE_REGEX = /^RF-[0-9A-Z]{4}-[0-9A-Z]{4}$/;
const AGENT_VERSION_REGEX = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

const MAX_AGENT_NAME_LENGTH = 120;
const MAX_MACHINE_INFO_KEYS = 20;
const MAX_MACHINE_INFO_BYTES = 4_096;
const MAX_MACHINE_INFO_STRING_LENGTH = 512;
const MAX_COMPANIES = 50;
const MAX_COMPANY_ID_LENGTH = 128;
const MAX_COMPANY_NAME_LENGTH = 200;

interface ValidatedCompany {
  id: string;
  name: string;
  gstin?: string | null;
  starting_from?: string | null;
  currency?: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeMachineInfoValue(value: unknown, depth: number): unknown | symbol {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : INVALID_VALUE;
  }
  if (typeof value === 'string') {
    if (CONTROL_CHAR_REGEX.test(value) || value.length > MAX_MACHINE_INFO_STRING_LENGTH) {
      return INVALID_VALUE;
    }
    return value;
  }
  if (depth >= 2) {
    return INVALID_VALUE;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_MACHINE_INFO_KEYS) {
      return INVALID_VALUE;
    }
    const items: unknown[] = [];
    for (const item of value) {
      const sanitized = sanitizeMachineInfoValue(item, depth + 1);
      if (sanitized === INVALID_VALUE) return INVALID_VALUE;
      items.push(sanitized);
    }
    return items;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length > MAX_MACHINE_INFO_KEYS) {
      return INVALID_VALUE;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of entries) {
      if (!key || key.length > 64 || CONTROL_CHAR_REGEX.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return INVALID_VALUE;
      }
      if (entryVal === undefined) continue;
      const sanitized = sanitizeMachineInfoValue(entryVal, depth + 1);
      if (sanitized === INVALID_VALUE) return INVALID_VALUE;
      out[key] = sanitized;
    }
    return out;
  }
  return INVALID_VALUE;
}

const INVALID_VALUE = Symbol('INVALID_VALUE');

function parseBoundedMachineInfo(raw: unknown): Record<string, unknown> | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const sanitized = sanitizeMachineInfoValue(raw, 0);
  if (sanitized === INVALID_VALUE || !isPlainObject(sanitized)) {
    return null;
  }
  const byteLength = new TextEncoder().encode(JSON.stringify(sanitized)).byteLength;
  if (byteLength > MAX_MACHINE_INFO_BYTES) {
    return null;
  }
  return sanitized;
}

function validateAgentName(raw: unknown): { value?: string; error?: string } {
  if (raw === undefined || raw === null) {
    return { value: 'Windows Tally Agent' };
  }
  if (typeof raw !== 'string') {
    return { error: 'agent_name must be a string' };
  }
  if (CONTROL_CHAR_REGEX.test(raw)) {
    return { error: 'agent_name contains invalid characters' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: 'agent_name must not be empty' };
  }
  if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
    return { error: `agent_name exceeds ${MAX_AGENT_NAME_LENGTH} characters` };
  }
  return { value: trimmed };
}

function validateAgentVersion(raw: unknown): { value?: string; error?: string } {
  if (raw === undefined || raw === null) {
    return { value: '1.0.0' };
  }
  if (typeof raw !== 'string') {
    return { error: 'agent_version must be a string' };
  }
  const trimmed = raw.trim();
  if (!AGENT_VERSION_REGEX.test(trimmed)) {
    return { error: 'Invalid agent_version format' };
  }
  return { value: trimmed };
}

function validateOptionalCompanyField(raw: unknown, fieldName: string, maxLength: number): {
  present: boolean;
  value?: string | null;
  error?: string;
} {
  if (raw === undefined) {
    return { present: false };
  }
  if (raw === null) {
    return { present: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { present: true, error: `Company ${fieldName} must be a string or null` };
  }
  if (CONTROL_CHAR_REGEX.test(raw)) {
    return { present: true, error: `Company ${fieldName} contains invalid characters` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) {
    return { present: true, error: `Company ${fieldName} exceeds ${maxLength} characters` };
  }
  return { present: true, value: trimmed || null };
}

function validateCompanies(raw: unknown): { companies?: ValidatedCompany[]; error?: string } {
  if (!Array.isArray(raw)) {
    return { error: 'companies must be an array' };
  }
  if (raw.length > MAX_COMPANIES) {
    return { error: `Too many companies supplied (maximum ${MAX_COMPANIES})` };
  }

  const seenIds = new Set<string>();
  const validated: ValidatedCompany[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      return { error: `Company entry at index ${i} must be an object` };
    }
    if (typeof item.id !== 'string' || CONTROL_CHAR_REGEX.test(item.id)) {
      return { error: `Company entry at index ${i} has an invalid id` };
    }
    const id = item.id.trim();
    if (!id || id.length > MAX_COMPANY_ID_LENGTH) {
      return { error: `Company entry at index ${i} id must be 1-${MAX_COMPANY_ID_LENGTH} characters` };
    }

    const dedupeKey = id.toLowerCase();
    if (seenIds.has(dedupeKey)) {
      return { error: 'Duplicate company IDs are not allowed' };
    }
    seenIds.add(dedupeKey);

    if (typeof item.name !== 'string' || CONTROL_CHAR_REGEX.test(item.name)) {
      return { error: `Company entry at index ${i} has an invalid name` };
    }
    const name = item.name.trim();
    if (!name || name.length > MAX_COMPANY_NAME_LENGTH) {
      return { error: `Company entry at index ${i} name must be 1-${MAX_COMPANY_NAME_LENGTH} characters` };
    }

    const gstin = validateOptionalCompanyField(item.gstin, 'gstin', 32);
    if (gstin.error) return { error: gstin.error };

    const startingFrom = validateOptionalCompanyField(item.starting_from, 'starting_from', 32);
    if (startingFrom.error) return { error: startingFrom.error };

    const currency = validateOptionalCompanyField(item.currency, 'currency', 16);
    if (currency.error) return { error: currency.error };

    const sanitizedCompany: ValidatedCompany = { id, name };
    if (gstin.present) sanitizedCompany.gstin = gstin.value;
    if (startingFrom.present) sanitizedCompany.starting_from = startingFrom.value;
    if (currency.present) sanitizedCompany.currency = currency.value;
    validated.push(sanitizedCompany);
  }

  return { companies: validated };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const bodyOrErr = await parseJsonBody(req, PAIR_MAX_JSON_BODY_BYTES);
    if (bodyOrErr instanceof Response) return bodyOrErr;
    const body = bodyOrErr;

    if (typeof body.action !== 'string' || !body.action.trim()) {
      return jsonResponse({ error: 'action is required' }, 400);
    }
    const action = body.action.trim();

    // 1. Exchange single-use pairing code for a scoped device credential
    if (action === 'exchange') {
      // Do NOT trust client-supplied x-forwarded-for headers as an unforgeable identity.
      // Per-isolate in-memory rate limits below are best-effort only and do not provide
      // distributed protection across isolates or edge nodes.
      if (!checkRateLimit('pair:exchange:global', 60, 60_000)) {
        return jsonResponse({ error: 'Too many pairing attempts. Try again in a minute.' }, 429);
      }

      if (typeof body.pairing_code !== 'string') {
        return jsonResponse({ error: 'pairing_code is required' }, 400);
      }
      const pairingCode = body.pairing_code.trim().toUpperCase();
      if (!pairingCode) {
        return jsonResponse({ error: 'pairing_code is required' }, 400);
      }
      if (!PAIRING_CODE_REGEX.test(pairingCode)) {
        return jsonResponse({ error: 'Invalid pairing code format' }, 400);
      }

      const nameResult = validateAgentName(body.agent_name);
      if (nameResult.error || !nameResult.value) {
        return jsonResponse({ error: nameResult.error || 'Invalid agent_name' }, 400);
      }

      const versionResult = validateAgentVersion(body.agent_version);
      if (versionResult.error || !versionResult.value) {
        return jsonResponse({ error: versionResult.error || 'Invalid agent_version' }, 400);
      }

      let machineInfo: Record<string, unknown> = {};
      if (body.machine_info !== undefined) {
        const parsedInfo = parseBoundedMachineInfo(body.machine_info);
        if (!parsedInfo) {
          return jsonResponse({ error: 'Invalid machine_info payload' }, 400);
        }
        machineInfo = parsedInfo;
      }

      const codeHash = await sha256Hex(pairingCode);
      if (!checkRateLimit(`pair:exchange:code:${codeHash}`, 10, 60_000)) {
        return jsonResponse({ error: 'Too many pairing attempts. Try again in a minute.' }, 429);
      }

      const supabaseAdmin = getAdminClient();

      const { data: codeRow, error: codeErr } = await supabaseAdmin
        .from('tally_pairing_codes')
        .select('*')
        .eq('code_hash', codeHash)
        .is('used_at', null)
        .is('revoked_at', null)
        .maybeSingle();

      if (codeErr) {
        return jsonResponse({ error: 'Pairing service unavailable' }, 500);
      }

      if (!codeRow) {
        return jsonResponse({ error: 'Invalid or already used pairing code' }, 401);
      }

      const expiresAtMs = new Date(codeRow.expires_at).getTime();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs < Date.now()) {
        return jsonResponse({ error: 'Pairing code has expired. Generate a new code in RecoverFlow Settings.' }, 401);
      }

      // Atomically mark pairing code as used before provisioning the credential.
      const { data: consumedRow, error: consumeErr } = await supabaseAdmin
        .from('tally_pairing_codes')
        .update({ used_at: new Date().toISOString() })
        .eq('id', codeRow.id)
        .is('used_at', null)
        .is('revoked_at', null)
        .gt('expires_at', new Date().toISOString())
        .select('id')
        .maybeSingle();

      if (consumeErr) {
        return jsonResponse({ error: 'Failed to process pairing code' }, 500);
      }
      if (!consumedRow) {
        return jsonResponse({ error: 'Pairing code already consumed or expired' }, 409);
      }

      // Generate scoped device token (plaintext returned once, SHA-256 stored)
      const randomBytes = new Uint8Array(32);
      crypto.getRandomValues(randomBytes);
      const tokenHex = Array.from(randomBytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      const plainToken = `rfa_${tokenHex}`;
      const tokenHash = await sha256Hex(plainToken);

      const { data: agentRow, error: agentErr } = await supabaseAdmin
        .from('sync_agents')
        .insert({
          business_id: codeRow.business_id,
          connection_id: codeRow.connection_id,
          agent_name: nameResult.value,
          agent_version: versionResult.value,
          token_hash: tokenHash,
          token_prefix: plainToken.slice(0, 12),
          status: 'active',
          last_heartbeat_at: new Date().toISOString(),
          machine_info: machineInfo,
        })
        .select('id, business_id, connection_id')
        .single();

      if (agentErr || !agentRow) {
        return jsonResponse({ error: 'Failed to provision sync agent' }, 500);
      }

      const { data: updatedConn, error: connUpdErr } = await supabaseAdmin
        .from('integration_connections')
        .update({
          status: 'connected',
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', codeRow.connection_id)
        .eq('business_id', codeRow.business_id)
        .select('id')
        .maybeSingle();

      if (connUpdErr || !updatedConn) {
        // Best-effort compensation: multiple PostgREST calls are NOT single-transaction atomic.
        // True pairing atomicity requires a dedicated SECURITY DEFINER RPC in a future migration.
        const { error: revokeErr } = await supabaseAdmin
          .from('sync_agents')
          .update({
            status: 'revoked',
            revoked_at: new Date().toISOString(),
          })
          .eq('id', agentRow.id)
          .eq('business_id', codeRow.business_id)
          .eq('connection_id', codeRow.connection_id);

        if (revokeErr) {
          console.error('tally-pair compensation failed while revoking sync_agent');
        }
        return jsonResponse({ error: 'Failed to finalize integration connection' }, 500);
      }

      return jsonResponse({
        agent_id: agentRow.id,
        business_id: agentRow.business_id,
        connection_id: agentRow.connection_id,
        agent_token: plainToken,
      });
    }

    // Authenticated agent endpoints
    const authCtx = await authenticateAgent(req);
    if (authCtx instanceof Response) return authCtx;
    const { supabaseAdmin, agent, connection } = authCtx;

    if (action === 'heartbeat') {
      let machineInfo: Record<string, unknown> | undefined;
      if (body.machine_info !== undefined) {
        const parsedInfo = parseBoundedMachineInfo(body.machine_info);
        if (!parsedInfo) {
          return jsonResponse({ error: 'Invalid machine_info payload' }, 400);
        }
        machineInfo = parsedInfo;
      }

      const { data: updatedAgent, error: hbErr } = await supabaseAdmin
        .from('sync_agents')
        .update({
          last_heartbeat_at: new Date().toISOString(),
          ...(machineInfo !== undefined ? { machine_info: machineInfo } : {}),
        })
        .eq('id', agent.id)
        .eq('business_id', agent.business_id)
        .eq('connection_id', agent.connection_id)
        .select('id')
        .maybeSingle();

      if (hbErr) {
        return jsonResponse({ error: 'Failed to record agent heartbeat' }, 500);
      }
      if (!updatedAgent) {
        return jsonResponse({ error: 'Sync agent not found' }, 404);
      }

      return jsonResponse({
        ok: true,
        business_id: agent.business_id,
        connection_id: agent.connection_id,
        connection_status: connection.status,
        external_company_id: connection.external_company_id,
        external_company_name: connection.external_company_name,
        sync_requested_at: connection.configuration?.sync_requested_at || null,
      });
    }

    if (action === 'report_companies') {
      const companiesResult = validateCompanies(body.companies);
      if (companiesResult.error || !companiesResult.companies) {
        return jsonResponse({ error: companiesResult.error || 'Invalid companies payload' }, 400);
      }
      const companies = companiesResult.companies;

      const existingConfig = isPlainObject(connection.configuration) ? connection.configuration : {};
      const nextConfig = {
        ...existingConfig,
        discovered_companies: companies,
      };

      const updatePayload: Record<string, unknown> = {
        configuration: nextConfig,
        updated_at: new Date().toISOString(),
      };

      // Auto-bind only if no company is bound yet and exactly one company exists
      if (!connection.external_company_id && companies.length === 1) {
        updatePayload.external_company_id = companies[0].id;
        updatePayload.external_company_name = companies[0].name;
      }

      const { data: updatedConn, error: reportErr } = await supabaseAdmin
        .from('integration_connections')
        .update(updatePayload)
        .eq('id', connection.id)
        .eq('business_id', agent.business_id)
        .select('id')
        .maybeSingle();

      if (reportErr) {
        return jsonResponse({ error: 'Failed to update discovered companies' }, 500);
      }
      if (!updatedConn) {
        return jsonResponse({ error: 'Integration connection not found' }, 404);
      }

      return jsonResponse({ ok: true, count: companies.length });
    }

    return jsonResponse({ error: 'Unsupported action' }, 400);
  } catch (err) {
    console.error('tally-pair unexpected error:', err instanceof Error ? err.name : 'UnknownError');
    return jsonResponse({ error: 'Unexpected server error' }, 500);
  }
});
