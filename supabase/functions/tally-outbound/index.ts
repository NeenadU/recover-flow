import {
  authenticateAgent,
  corsHeaders,
  jsonResponse,
  parseJsonBody,
  sanitizeErrorMessage,
} from '../_shared/agentAuth.ts';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseOptionalInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

const ALLOWED_STAGING_SUPABASE_ORIGIN = 'https://oxmxzisoysquoabnvlwu.supabase.co';

function isAllowedStagingEnvironment(): boolean {
  const rawUrl = (Deno.env.get('SUPABASE_URL') ?? '').trim();
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const normalized = rawUrl.replace(/\/+$/, '').toLowerCase();
    return (
      parsed.protocol === 'https:' &&
      parsed.origin === ALLOWED_STAGING_SUPABASE_ORIGIN &&
      !parsed.username &&
      !parsed.password &&
      (parsed.pathname === '' || parsed.pathname === '/') &&
      !parsed.search &&
      !parsed.hash &&
      normalized === ALLOWED_STAGING_SUPABASE_ORIGIN
    );
  } catch {
    return false;
  }
}

function isOutboundKillSwitchOff(): boolean {
  const flag = (Deno.env.get('TALLY_OUTBOUND_ENABLED') ?? '').trim().toLowerCase();
  return flag === 'false' || flag === '0';
}

function mapRpcErrorResponse(error: { code?: string; message?: string } | null): Response {
  const code = error?.code ?? '';
  const safeMsg = sanitizeErrorMessage(error, 'Outbound operation failed.');
  if (code === '42501') {
    return jsonResponse({ error: safeMsg }, 403);
  }
  if (code === '40001' || code === '23505') {
    return jsonResponse({ error: safeMsg }, 409);
  }
  if (code === '22023' || code === '55000') {
    return jsonResponse({ error: safeMsg }, 400);
  }
  return jsonResponse({ error: safeMsg }, 500);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  if (!isAllowedStagingEnvironment()) {
    return jsonResponse(
      { error: 'Outbound Tally synchronization is restricted to Staging.' },
      403,
    );
  }

  try {
    const authResult = await authenticateAgent(req);
    if (authResult instanceof Response) return authResult;
    const { supabaseAdmin, agent, connection } = authResult;

    const body = await parseJsonBody(req);
    if (body instanceof Response) return body;

    const action = typeof body.action === 'string' ? body.action.trim() : '';

    // Kill switch can ONLY disable outbound execution; it NEVER grants entitlement.
    // Real entitlement is enforced fail-closed inside Migration 013 SQL RPCs.
    if (isOutboundKillSwitchOff() && (action === 'claim_operations' || action === 'begin_export')) {
      return jsonResponse({ error: 'Outbound Tally synchronization is disabled.' }, 403);
    }

    const boundCompanyId = typeof connection.external_company_id === 'string'
      ? connection.external_company_id.trim()
      : '';
    if (!boundCompanyId) {
      return jsonResponse({ error: 'Tally company selection is required for this connection.' }, 409);
    }

    if (typeof body.external_company_id === 'string' && body.external_company_id.trim()) {
      if (body.external_company_id.trim() !== boundCompanyId) {
        return jsonResponse({ error: 'Tally company mismatch for this connection.' }, 409);
      }
    }

    if (action === 'claim_operations') {
      const limit = parseOptionalInt(body.limit, 5, 1, 25);
      const leaseSeconds = parseOptionalInt(body.lease_seconds, 120, 30, 600);
      const { data, error } = await supabaseAdmin.rpc('claim_tally_outbound_operations', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_limit: limit,
        p_lease_seconds: leaseSeconds,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? { operations: [], claimed_count: 0 });
    }

    if (action === 'begin_export') {
      const operationId = body.operation_id;
      const claimToken = body.claim_token;
      if (!isNonEmptyString(operationId) || !isNonEmptyString(claimToken)) {
        return jsonResponse({ error: 'operation_id and claim_token are required.' }, 400);
      }
      const leaseSeconds = parseOptionalInt(body.lease_seconds, 120, 30, 600);
      const { data, error } = await supabaseAdmin.rpc('begin_tally_outbound_export', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_operation_id: operationId.trim(),
        p_claim_token: claimToken.trim(),
        p_lease_seconds: leaseSeconds,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? {});
    }

    if (action === 'ack_operation') {
      const operationId = body.operation_id;
      const claimToken = body.claim_token;
      const voucherGuid = body.tally_voucher_guid;
      if (!isNonEmptyString(operationId) || !isNonEmptyString(claimToken) || !isNonEmptyString(voucherGuid)) {
        return jsonResponse(
          { error: 'operation_id, claim_token, and tally_voucher_guid are required.' },
          400,
        );
      }
      if (body.verified_in_tally !== true) {
        return jsonResponse(
          { error: 'Voucher must be verified in TallyPrime before acknowledging success.' },
          400,
        );
      }
      const { data, error } = await supabaseAdmin.rpc('ack_tally_outbound_operation', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_operation_id: operationId.trim(),
        p_claim_token: claimToken.trim(),
        p_tally_voucher_guid: voucherGuid.trim(),
        p_tally_voucher_master_id: isNonEmptyString(body.tally_voucher_master_id)
          ? body.tally_voucher_master_id.trim()
          : null,
        p_tally_voucher_number: isNonEmptyString(body.tally_voucher_number)
          ? body.tally_voucher_number.trim()
          : null,
        p_created_in_tally: body.created_in_tally !== false,
        p_verified_in_tally: true,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? {});
    }

    if (action === 'fail_operation') {
      const operationId = body.operation_id;
      const claimToken = body.claim_token;
      const errorCode = body.error_code;
      const errorMessage = body.error_message;
      if (!isNonEmptyString(operationId) || !isNonEmptyString(claimToken)) {
        return jsonResponse({ error: 'operation_id and claim_token are required.' }, 400);
      }
      const safeCode = isNonEmptyString(errorCode) ? errorCode.trim().slice(0, 80) : 'outbound_error';
      const safeMsg = sanitizeErrorMessage(
        isNonEmptyString(errorMessage) ? errorMessage.trim() : null,
        'Outbound Tally sync failed.',
      );
      const retryAfter = parseOptionalInt(body.retry_after_seconds, 60, 30, 3600);
      const { data, error } = await supabaseAdmin.rpc('fail_tally_outbound_operation', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_operation_id: operationId.trim(),
        p_claim_token: claimToken.trim(),
        p_error_code: safeCode,
        p_error_message: safeMsg,
        p_permanent: body.permanent === true,
        p_retry_after_seconds: retryAfter,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? {});
    }

    return jsonResponse({ error: 'Unsupported action' }, 400);
  } catch (err) {
    return jsonResponse({ error: sanitizeErrorMessage(err, 'Internal server error') }, 500);
  }
});
