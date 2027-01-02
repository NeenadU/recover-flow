import {
  authenticateAgent,
  corsHeaders,
  createAdminClientWithKey,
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

const STAGING_PROJECT_REF = 'oxmxzisoysquoabnvlwu';
const ALLOWED_STAGING_SUPABASE_ORIGIN = 'https://oxmxzisoysquoabnvlwu.supabase.co';

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return null;
  }
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function getValidatedStagingServiceRoleJwt(): string | null {
  const rawToken = (Deno.env.get('TALLY_OUTBOUND_SERVICE_ROLE_JWT') ?? '').trim();
  if (!rawToken) return null;

  const payload = decodeJwtPayload(rawToken);
  if (!payload) return null;

  if (payload.role !== 'service_role') return null;
  if (payload.ref !== STAGING_PROJECT_REF) return null;

  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return null;
    }
    if (payload.exp * 1000 <= Date.now()) {
      return null;
    }
  }

  return rawToken;
}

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
    const stagingJwt = getValidatedStagingServiceRoleJwt();
    if (!stagingJwt) {
      return jsonResponse(
        { error: 'Outbound Tally service credential is not configured or invalid.' },
        500,
      );
    }

    const outboundAdmin = createAdminClientWithKey(stagingJwt);
    const authResult = await authenticateAgent(req, { supabaseAdmin: outboundAdmin });
    if (authResult instanceof Response) return authResult;
    const { supabaseAdmin, agent, connection } = authResult;

    const body = await parseJsonBody(req);
    if (body instanceof Response) return body;

    const action = typeof body.action === 'string' ? body.action.trim() : '';

    // Kill switch can ONLY disable outbound execution; it NEVER grants entitlement.
    // Real entitlement is enforced fail-closed inside Migration 013/017 SQL RPCs.
    if (
      isOutboundKillSwitchOff() &&
      (action === 'claim_operations' ||
        action === 'begin_export' ||
        action === 'reconcile_dead_letter' ||
        action === 'reconcile_sales_cancel_dead_letter')
    ) {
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
      const salesEnabled = Deno.env.get('TALLY_OUTBOUND_SALES_ENABLED') === 'true';
      const salesCancelEnabled = Deno.env.get('TALLY_OUTBOUND_SALES_CANCEL_ENABLED') === 'true';
      const allowedOperationTypes = [
        'create_receipt_voucher',
        'create_customer_ledger',
        ...(salesEnabled ? ['create_sales_voucher'] : []),
        ...(salesCancelEnabled ? ['cancel_sales_voucher'] : []),
      ];
      const { data, error } = await supabaseAdmin.rpc('claim_tally_outbound_operations', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_limit: limit,
        p_lease_seconds: leaseSeconds,
        p_allowed_operation_types: allowedOperationTypes,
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
      const salesCancelEnabled = Deno.env.get('TALLY_OUTBOUND_SALES_CANCEL_ENABLED') === 'true';
      if (!salesCancelEnabled) {
        const { data: opRow, error: opErr } = await supabaseAdmin
          .from('tally_outbound_operations')
          .select('operation_type, requires_tally_lookup, export_started_at')
          .eq('id', operationId.trim())
          .eq('business_id', agent.business_id)
          .eq('connection_id', connection.id)
          .maybeSingle();
        if (opErr) return mapRpcErrorResponse(opErr);
        if (
          opRow &&
          opRow.operation_type === 'cancel_sales_voucher' &&
          !opRow.requires_tally_lookup &&
          !opRow.export_started_at
        ) {
          return jsonResponse({ error: 'Sales Voucher cancellation is disabled.' }, 403);
        }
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
      const responsePayload = data && typeof data === 'object' ? { ...data } as Record<string, unknown> : {};
      if (!salesCancelEnabled && responsePayload.operation_type === 'cancel_sales_voucher') {
        responsePayload.verify_only = true;
      }
      return jsonResponse(responsePayload);
    }

    if (action === 'ack_operation') {
      const operationId = body.operation_id;
      const claimToken = body.claim_token;
      const voucherGuid = isNonEmptyString(body.tally_voucher_guid)
        ? body.tally_voucher_guid
        : body.tally_ledger_guid;
      if (!isNonEmptyString(operationId) || !isNonEmptyString(claimToken) || !isNonEmptyString(voucherGuid)) {
        return jsonResponse(
          { error: 'operation_id, claim_token, and tally_voucher_guid (or tally_ledger_guid) are required.' },
          400,
        );
      }
      if (body.verified_in_tally !== true) {
        return jsonResponse(
          { error: 'Record must be verified in TallyPrime before acknowledging success.' },
          400,
        );
      }
      if (
        body.verification_evidence !== undefined &&
        body.verification_evidence !== null &&
        (typeof body.verification_evidence !== 'object' || Array.isArray(body.verification_evidence))
      ) {
        return jsonResponse({ error: 'verification_evidence must be a JSON object.' }, 400);
      }
      const verificationEvidence =
        body.verification_evidence && typeof body.verification_evidence === 'object' && !Array.isArray(body.verification_evidence)
          ? body.verification_evidence
          : null;
      const externalRef = isNonEmptyString(body.tally_voucher_number)
        ? body.tally_voucher_number.trim()
        : isNonEmptyString(body.tally_ledger_name)
          ? body.tally_ledger_name.trim()
          : null;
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
        p_tally_voucher_number: externalRef,
        p_created_in_tally: body.created_in_tally !== false,
        p_verified_in_tally: true,
        p_verification_evidence: verificationEvidence,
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
      const details =
        body.details && typeof body.details === 'object' && !Array.isArray(body.details)
          ? body.details
          : null;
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
      if (details) {
        await supabaseAdmin.rpc('record_tally_outbound_verification_diagnostic', {
          p_business_id: agent.business_id,
          p_connection_id: connection.id,
          p_agent_id: agent.id,
          p_operation_id: operationId.trim(),
          p_details: details,
        });
      }
      return jsonResponse(data ?? {});
    }

    if (action === 'reconcile_dead_letter') {
      const operationId = body.operation_id;
      const paymentId = body.payment_id;
      const voucherGuid = body.tally_voucher_guid;
      const masterId = body.tally_voucher_master_id;
      const voucherNumber = body.tally_voucher_number;
      const evidence = body.verification_evidence;
      if (
        !isNonEmptyString(operationId) ||
        !isNonEmptyString(paymentId) ||
        !isNonEmptyString(voucherGuid) ||
        !isNonEmptyString(masterId) ||
        !isNonEmptyString(voucherNumber)
      ) {
        return jsonResponse(
          {
            error:
              'operation_id, payment_id, tally_voucher_guid, tally_voucher_master_id, and tally_voucher_number are required.',
          },
          400,
        );
      }
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
        return jsonResponse({ error: 'verification_evidence object is required.' }, 400);
      }
      const reason = isNonEmptyString(body.reconciliation_reason)
        ? body.reconciliation_reason.trim()
        : 'historical_bill_ref_correction';

      const { data, error } = await supabaseAdmin.rpc('reconcile_tally_outbound_dead_letter', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_operation_id: operationId.trim(),
        p_payment_id: paymentId.trim(),
        p_tally_voucher_guid: voucherGuid.trim(),
        p_tally_voucher_master_id: masterId.trim(),
        p_tally_voucher_number: voucherNumber.trim(),
        p_verification_evidence: evidence,
        p_reconciliation_reason: reason,
        p_actor_id: isNonEmptyString(body.actor_id) ? body.actor_id.trim() : null,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? {});
    }

    if (action === 'reconcile_sales_cancel_dead_letter') {
      const operationId = body.operation_id;
      const invoiceId = body.invoice_id;
      const voucherGuid = body.tally_voucher_guid;
      const masterId = body.tally_voucher_master_id;
      const voucherNumber = body.tally_voucher_number;
      const evidence = body.verification_evidence;
      if (
        !isNonEmptyString(operationId) ||
        !isNonEmptyString(invoiceId) ||
        !isNonEmptyString(voucherGuid) ||
        !isNonEmptyString(masterId) ||
        !isNonEmptyString(voucherNumber)
      ) {
        return jsonResponse(
          {
            error:
              'operation_id, invoice_id, tally_voucher_guid, tally_voucher_master_id, and tally_voucher_number are required.',
          },
          400,
        );
      }
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
        return jsonResponse({ error: 'verification_evidence object is required.' }, 400);
      }
      const reason = isNonEmptyString(body.reconciliation_reason)
        ? body.reconciliation_reason.trim()
        : 'post_cancel_tally_verification_recovery';

      const { data, error } = await supabaseAdmin.rpc('reconcile_tally_outbound_sales_cancel_dead_letter', {
        p_business_id: agent.business_id,
        p_connection_id: connection.id,
        p_agent_id: agent.id,
        p_operation_id: operationId.trim(),
        p_invoice_id: invoiceId.trim(),
        p_tally_voucher_guid: voucherGuid.trim(),
        p_tally_voucher_master_id: masterId.trim(),
        p_tally_voucher_number: voucherNumber.trim(),
        p_verification_evidence: evidence,
        p_reconciliation_reason: reason,
        p_actor_id: isNonEmptyString(body.actor_id) ? body.actor_id.trim() : null,
      });
      if (error) return mapRpcErrorResponse(error);
      return jsonResponse(data ?? {});
    }

    return jsonResponse({ error: 'Unsupported action' }, 400);
  } catch (err) {
    return jsonResponse({ error: sanitizeErrorMessage(err, 'Internal server error') }, 500);
  }
});
