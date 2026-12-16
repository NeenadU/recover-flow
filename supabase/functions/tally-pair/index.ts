import {
  authenticateAgent,
  checkRateLimit,
  corsHeaders,
  getAdminClient,
  jsonResponse,
  parseJsonBody,
  sha256Hex,
} from '../_shared/agentAuth.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const bodyOrErr = await parseJsonBody(req);
    if (bodyOrErr instanceof Response) return bodyOrErr;
    const body = bodyOrErr;
    const action = String(body?.action || '');

    // 1. Exchange single-use pairing code for a scoped device credential
    if (action === 'exchange') {
      const ipKey = req.headers.get('x-forwarded-for') || 'unknown';
      if (!checkRateLimit(`pair:${ipKey}`, 10, 60_000)) {
        return jsonResponse({ error: 'Too many pairing attempts. Try again in a minute.' }, 429);
      }

      const pairingCode = String(body?.pairing_code || '').trim().toUpperCase();
      const agentName = String(body?.agent_name || 'Windows Tally Agent').slice(0, 120);
      const agentVersion = String(body?.agent_version || '1.0.0').slice(0, 32);
      const machineInfo = typeof body?.machine_info === 'object' && body.machine_info ? body.machine_info : {};

      if (!pairingCode) {
        return jsonResponse({ error: 'pairing_code is required' }, 400);
      }

      const supabaseAdmin = getAdminClient();
      const codeHash = await sha256Hex(pairingCode);

      const { data: codeRow, error: codeErr } = await supabaseAdmin
        .from('tally_pairing_codes')
        .select('*')
        .eq('code_hash', codeHash)
        .is('used_at', null)
        .is('revoked_at', null)
        .maybeSingle();

      if (codeErr || !codeRow) {
        return jsonResponse({ error: 'Invalid or already used pairing code' }, 401);
      }

      if (new Date(codeRow.expires_at).getTime() < Date.now()) {
        return jsonResponse({ error: 'Pairing code has expired. Generate a new code in RecoverFlow Settings.' }, 401);
      }

      // Atomically mark pairing code as used
      const { data: consumedRow, error: consumeErr } = await supabaseAdmin
        .from('tally_pairing_codes')
        .update({ used_at: new Date().toISOString() })
        .eq('id', codeRow.id)
        .is('used_at', null)
        .select('id')
        .maybeSingle();

      if (consumeErr || !consumedRow) {
        return jsonResponse({ error: 'Pairing code already consumed' }, 409);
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
          agent_name: agentName,
          agent_version: agentVersion,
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

      await supabaseAdmin
        .from('integration_connections')
        .update({
          status: 'connected',
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', codeRow.connection_id);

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
      const machineInfo = typeof body?.machine_info === 'object' && body.machine_info ? body.machine_info : undefined;
      await supabaseAdmin
        .from('sync_agents')
        .update({
          last_heartbeat_at: new Date().toISOString(),
          ...(machineInfo ? { machine_info: machineInfo } : {}),
        })
        .eq('id', agent.id);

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
      const companies = Array.isArray(body?.companies) ? body.companies : [];
      const nextConfig = {
        ...(connection.configuration || {}),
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

      await supabaseAdmin
        .from('integration_connections')
        .update(updatePayload)
        .eq('id', connection.id);

      return jsonResponse({ ok: true, count: companies.length });
    }

    return jsonResponse({ error: `Unsupported action: ${action}` }, 400);
  } catch (err) {
    console.error('tally-pair unexpected error:', err instanceof Error ? err.name : 'UnknownError');
    return jsonResponse({ error: 'Unexpected server error' }, 500);
  }
});
