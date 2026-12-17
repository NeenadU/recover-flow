import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import {
  authenticateAgent,
  corsHeaders,
  jsonResponse,
  parseJsonBody,
  sanitizeErrorMessage,
} from '../_shared/agentAuth.ts';
import {
  deriveInvoiceStatusFromDueDate,
  DueDateStatus,
  InvoiceBalanceSnapshot,
  mergeProtectedFields,
  planReceiptAllocationResolution,
  reconcileInvoiceDueDate,
  reconcileOpeningBalanceDecision,
  shouldSuppressResolvedConflict,
} from './syncLogic.ts';

interface LedgerPayload {
  external_id: string;
  name: string;
  company_name?: string | null;
  phone?: string | null;
  email?: string | null;
  billing_address?: string | null;
  gstin?: string | null;
  opening_balance?: number;
  opening_direction?: 'debit' | 'credit';
  opening_date?: string | null;
  closing_balance?: number;
  closing_direction?: 'debit' | 'credit';
  source_hash: string;
}

interface SalesVoucherPayload {
  external_id: string;
  invoice_number: string;
  customer_external_id?: string | null;
  customer_name: string;
  invoice_date: string;
  due_date?: string | null;
  due_date_status?: 'actual' | 'estimated' | 'missing';
  due_date_source?: string;
  explicit_due_date_removed?: boolean;
  subtotal?: number;
  discount?: number;
  tax_amount?: number;
  total_amount: number;
  description?: string | null;
  is_cancelled?: boolean;
  source_hash: string;
}

interface ReceiptAllocationPayload {
  invoice_number?: string | null;
  invoice_external_id?: string | null;
  amount: number;
  external_allocation_id?: string | null;
}

interface ReceiptVoucherPayload {
  external_id: string;
  voucher_number: string;
  customer_external_id?: string | null;
  customer_name: string;
  payment_date: string;
  amount: number;
  payment_method?: string;
  transaction_reference?: string | null;
  notes?: string | null;
  is_cancelled?: boolean;
  allocations?: ReceiptAllocationPayload[];
  source_hash: string;
}

async function upsertOpenIssue(
  supabaseAdmin: SupabaseClient,
  params: {
    business_id: string;
    connection_id: string;
    sync_log_id: string | null;
    issue_type: string;
    entity_type: string;
    internal_record_id?: string | null;
    external_id: string;
    external_reference?: string | null;
    description: string;
    expected_value?: number | null;
    actual_value?: number | null;
    details?: Record<string, unknown>;
  }
) {
  const { data: existing } = await supabaseAdmin
    .from('reconciliation_issues')
    .select('id')
    .eq('business_id', params.business_id)
    .eq('issue_type', params.issue_type)
    .eq('entity_type', params.entity_type)
    .eq('external_id', params.external_id)
    .eq('status', 'open')
    .maybeSingle();

  if (existing) {
    await supabaseAdmin
      .from('reconciliation_issues')
      .update({
        sync_log_id: params.sync_log_id,
        internal_record_id: params.internal_record_id ?? null,
        external_reference: params.external_reference ?? null,
        description: params.description,
        expected_value: params.expected_value ?? null,
        actual_value: params.actual_value ?? null,
        details: params.details || {},
      })
      .eq('id', existing.id);
    return;
  }

  await supabaseAdmin.from('reconciliation_issues').insert({
    business_id: params.business_id,
    connection_id: params.connection_id,
    sync_log_id: params.sync_log_id,
    issue_type: params.issue_type,
    entity_type: params.entity_type,
    internal_record_id: params.internal_record_id ?? null,
    external_id: params.external_id,
    external_reference: params.external_reference ?? null,
    description: params.description,
    expected_value: params.expected_value ?? null,
    actual_value: params.actual_value ?? null,
    details: params.details || {},
    status: 'open',
  });
}

async function resolveOpenIssue(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  issueType: string,
  entityType: string,
  externalId: string
) {
  await supabaseAdmin
    .from('reconciliation_issues')
    .update({ status: 'resolved', resolved_at: new Date().toISOString() })
    .eq('business_id', businessId)
    .eq('issue_type', issueType)
    .eq('entity_type', entityType)
    .eq('external_id', externalId)
    .eq('status', 'open');
}

async function upsertFieldConflict(
  supabaseAdmin: SupabaseClient,
  params: {
    business_id: string;
    connection_id: string;
    sync_log_id: string | null;
    entity_type: 'customer' | 'invoice' | 'opening_balance';
    internal_record_id: string;
    external_id: string;
    external_reference?: string | null;
    field_name: string;
    previous_value: string | null;
    incoming_value: string | null;
  }
): Promise<boolean> {
  const { data: existing } = await supabaseAdmin
    .from('sync_field_conflicts')
    .select('id')
    .eq('business_id', params.business_id)
    .eq('entity_type', params.entity_type)
    .eq('internal_record_id', params.internal_record_id)
    .eq('field_name', params.field_name)
    .eq('status', 'pending')
    .maybeSingle();

  if (existing) {
    await supabaseAdmin
      .from('sync_field_conflicts')
      .update({
        sync_log_id: params.sync_log_id,
        previous_value: params.previous_value,
        incoming_value: params.incoming_value,
        external_reference: params.external_reference ?? null,
        detected_at: new Date().toISOString(),
      })
      .eq('id', existing.id);
    return true;
  }

  const { data: latestResolved } = await supabaseAdmin
    .from('sync_field_conflicts')
    .select('status, previous_value, incoming_value')
    .eq('business_id', params.business_id)
    .eq('entity_type', params.entity_type)
    .eq('internal_record_id', params.internal_record_id)
    .eq('field_name', params.field_name)
    .in('status', ['kept_manual', 'dismissed'])
    .order('resolved_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (shouldSuppressResolvedConflict(latestResolved, params.previous_value, params.incoming_value)) {
    return false;
  }

  await supabaseAdmin.from('sync_field_conflicts').insert({
    business_id: params.business_id,
    connection_id: params.connection_id,
    sync_log_id: params.sync_log_id,
    entity_type: params.entity_type,
    internal_record_id: params.internal_record_id,
    external_id: params.external_id,
    external_reference: params.external_reference ?? null,
    field_name: params.field_name,
    previous_value: params.previous_value,
    incoming_value: params.incoming_value,
    source: 'tally',
    status: 'pending',
  });
  return true;
}

async function resolveCustomerId(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  connectionId: string,
  companyId: string,
  customerExternalId?: string | null,
  customerName?: string
): Promise<string | null> {
  if (customerExternalId) {
    const { data: custMap } = await supabaseAdmin
      .from('source_mappings')
      .select('internal_record_id')
      .eq('business_id', businessId)
      .eq('connection_id', connectionId)
      .eq('external_company_id', companyId)
      .eq('entity_type', 'customer')
      .eq('external_id', customerExternalId)
      .maybeSingle();
    if (custMap?.internal_record_id) return custMap.internal_record_id;
  }

  if (customerName) {
    const { data: custByName } = await supabaseAdmin
      .from('customers')
      .select('id')
      .eq('business_id', businessId)
      .ilike('name', customerName)
      .limit(1)
      .maybeSingle();
    if (custByName?.id) return custByName.id;
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const authCtx = await authenticateAgent(req);
    if (authCtx instanceof Response) return authCtx;

    const { supabaseAdmin, agent, connection } = authCtx;
    const businessId = agent.business_id;
    const connectionId = connection.id;

    const bodyOrErr = await parseJsonBody(req);
    if (bodyOrErr instanceof Response) return bodyOrErr;
    const body = bodyOrErr;
    const action = String(body?.action || '');

    if (action === 'start_run') {
      const companyId = String(body?.external_company_id || '');
      const companyName = String(body?.external_company_name || '');
      const syncType = String(body?.sync_type || 'incremental');

      if (connection.external_company_id && companyId && connection.external_company_id !== companyId) {
        await upsertOpenIssue(supabaseAdmin, {
          business_id: businessId,
          connection_id: connectionId,
          sync_log_id: null,
          issue_type: 'unmatched_ledger',
          entity_type: 'company',
          external_id: companyId,
          external_reference: companyName,
          description: `Active Tally company changed from "${connection.external_company_name}" to "${companyName}". Sync paused until company binding is verified.`,
        });

        await supabaseAdmin
          .from('integration_connections')
          .update({
            status: 'reconciliation_required',
            last_error: `Tally company mismatch: expected ${connection.external_company_name}`,
            updated_at: new Date().toISOString(),
          })
          .eq('id', connectionId);

        return jsonResponse({ error: 'Active Tally company mismatch. Sync paused for verification.' }, 409);
      }

      const { data: logRow, error: logErr } = await supabaseAdmin
        .from('sync_logs')
        .insert({
          business_id: businessId,
          connection_id: connectionId,
          agent_id: agent.id,
          sync_type: syncType,
          status: 'running',
        })
        .select('id')
        .single();

      if (logErr || !logRow) {
        return jsonResponse({ error: 'Failed to create sync log' }, 500);
      }

      await supabaseAdmin
        .from('integration_connections')
        .update({
          status: 'syncing',
          external_company_id: connection.external_company_id || companyId || null,
          external_company_name: connection.external_company_name || companyName || null,
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connectionId);

      const { data: checkpoints } = await supabaseAdmin
        .from('sync_checkpoints')
        .select('entity_type, last_successful_checkpoint')
        .eq('business_id', businessId)
        .eq('connection_id', connectionId);

      return jsonResponse({
        sync_log_id: logRow.id,
        checkpoints: checkpoints || [],
      });
    }

    if (action === 'push_batch') {
      const entityType = String(body?.entity_type || '');
      const companyId = String(body?.external_company_id || connection.external_company_id || '');
      const syncLogId = body?.sync_log_id ? String(body.sync_log_id) : null;
      const records = Array.isArray(body?.records) ? body.records : [];

      if (!companyId) {
        return jsonResponse({ error: 'external_company_id is required' }, 400);
      }

      if (connection.external_company_id && connection.external_company_id !== companyId) {
        return jsonResponse({ error: 'Cross-company batch rejected' }, 409);
      }

      const { data: bizRow } = await supabaseAdmin
        .from('businesses')
        .select('financial_year_start')
        .eq('id', businessId)
        .maybeSingle();
      const defaultFyStart = bizRow?.financial_year_start || '2026-04-01';

      let processed = 0;
      let created = 0;
      let updated = 0;
      let failed = 0;
      const errors: Array<{ external_id: string; message: string }> = [];

      if (entityType === 'ledgers') {
        for (const rec of records as LedgerPayload[]) {
          processed++;
          try {
            const { data: mapping } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'customer')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            let targetCustomerId: string;

            if (mapping) {
              targetCustomerId = mapping.internal_record_id;

              if (mapping.source_hash !== rec.source_hash) {
                const { data: existingCust } = await supabaseAdmin
                  .from('customers')
                  .select('*')
                  .eq('id', targetCustomerId)
                  .eq('business_id', businessId)
                  .single();

                if (existingCust) {
                  const incomingCustFields: Record<string, unknown> = {
                    name: rec.name,
                    company_name: rec.company_name || null,
                    phone: rec.phone || '',
                    email: rec.email || null,
                    billing_address: rec.billing_address || null,
                    gstin: rec.gstin ? rec.gstin.toUpperCase() : null,
                  };

                  const merged = mergeProtectedFields(
                    existingCust as Record<string, unknown>,
                    incomingCustFields,
                    ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin'],
                    String(existingCust.source || 'manual')
                  );

                  if (Object.keys(merged.updates).length > 0 || merged.conflicts.length === 0) {
                    await supabaseAdmin
                      .from('customers')
                      .update({
                        ...merged.updates,
                        field_sources: merged.nextFieldSources,
                        updated_at: new Date().toISOString(),
                      })
                      .eq('id', targetCustomerId)
                      .eq('business_id', businessId);
                  }

                  let hasPendingConflict = false;
                  for (const conf of merged.conflicts) {
                    const active = await upsertFieldConflict(supabaseAdmin, {
                      business_id: businessId,
                      connection_id: connectionId,
                      sync_log_id: syncLogId,
                      entity_type: 'customer',
                      internal_record_id: targetCustomerId,
                      external_id: rec.external_id,
                      external_reference: rec.name,
                      field_name: conf.field_name,
                      previous_value: conf.previous_value,
                      incoming_value: conf.incoming_value,
                    });
                    if (active) hasPendingConflict = true;
                  }

                  if (hasPendingConflict) {
                    await upsertOpenIssue(supabaseAdmin, {
                      business_id: businessId,
                      connection_id: connectionId,
                      sync_log_id: syncLogId,
                      issue_type: 'edited_conflict',
                      entity_type: 'customer',
                      internal_record_id: targetCustomerId,
                      external_id: rec.external_id,
                      external_reference: rec.name,
                      description: `Customer "${rec.name}" has protected field conflict(s) (${merged.conflicts.map((c) => c.field_name).join(', ')}). Review in Settings → Integrations.`,
                    });
                  }

                  if (rec.phone || existingCust.phone) {
                    await resolveOpenIssue(supabaseAdmin, businessId, 'unmatched_ledger', 'customer', rec.external_id);
                  }
                }

                await supabaseAdmin
                  .from('source_mappings')
                  .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                  .eq('id', mapping.id);
                updated++;
              }
            } else {
              // Check if an existing RecoverFlow customer matches by GSTIN or normalized phone/name before creating
              let matchedCust: Record<string, unknown> | null = null;
              if (rec.gstin) {
                const { data } = await supabaseAdmin
                  .from('customers')
                  .select('*')
                  .eq('business_id', businessId)
                  .ilike('gstin', rec.gstin)
                  .limit(1)
                  .maybeSingle();
                matchedCust = data as Record<string, unknown> | null;
              }
              if (!matchedCust && rec.name) {
                const { data } = await supabaseAdmin
                  .from('customers')
                  .select('*')
                  .eq('business_id', businessId)
                  .ilike('name', rec.name)
                  .limit(1)
                  .maybeSingle();
                matchedCust = data as Record<string, unknown> | null;
              }

              if (matchedCust) {
                targetCustomerId = String(matchedCust.id);
                const merged = mergeProtectedFields(
                  matchedCust,
                  {
                    name: rec.name,
                    company_name: rec.company_name || null,
                    phone: rec.phone || '',
                    email: rec.email || null,
                    billing_address: rec.billing_address || null,
                    gstin: rec.gstin ? rec.gstin.toUpperCase() : null,
                  },
                  ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin'],
                  String(matchedCust.source || 'manual')
                );
                if (Object.keys(merged.updates).length > 0) {
                  await supabaseAdmin
                    .from('customers')
                    .update({
                      ...merged.updates,
                      field_sources: merged.nextFieldSources,
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', targetCustomerId)
                    .eq('business_id', businessId);
                }
                let hasPendingConflict = false;
                for (const conf of merged.conflicts) {
                  const active = await upsertFieldConflict(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    entity_type: 'customer',
                    internal_record_id: targetCustomerId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    field_name: conf.field_name,
                    previous_value: conf.previous_value,
                    incoming_value: conf.incoming_value,
                  });
                  if (active) hasPendingConflict = true;
                }
                if (hasPendingConflict) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'edited_conflict',
                    entity_type: 'customer',
                    internal_record_id: targetCustomerId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    description: `Customer "${rec.name}" has protected field conflict(s) (${merged.conflicts.map((c) => c.field_name).join(', ')}). Review in Settings → Integrations.`,
                  });
                }
                await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'customer',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: targetCustomerId,
                  source_hash: rec.source_hash,
                });
                updated++;
              } else {
                const initialFieldSources: Record<string, string> = {};
                if (rec.name) initialFieldSources.name = 'tally';
                if (rec.company_name) initialFieldSources.company_name = 'tally';
                if (rec.phone) initialFieldSources.phone = 'tally';
                if (rec.email) initialFieldSources.email = 'tally';
                if (rec.billing_address) initialFieldSources.billing_address = 'tally';
                if (rec.gstin) initialFieldSources.gstin = 'tally';

                const { data: newCust, error: custErr } = await supabaseAdmin
                  .from('customers')
                  .insert({
                    business_id: businessId,
                    name: rec.name,
                    company_name: rec.company_name || null,
                    phone: rec.phone || '',
                    email: rec.email || null,
                    billing_address: rec.billing_address || null,
                    gstin: rec.gstin ? rec.gstin.toUpperCase() : null,
                    source: 'tally',
                    external_id: rec.external_id,
                    field_sources: initialFieldSources,
                    manually_edited_fields: [],
                  })
                  .select('id')
                  .single();

                if (custErr || !newCust) throw custErr || new Error('Insert customer failed');
                targetCustomerId = newCust.id;

                await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'customer',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: targetCustomerId,
                  source_hash: rec.source_hash,
                });

                if (!rec.phone) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'unmatched_ledger',
                    entity_type: 'customer',
                    internal_record_id: targetCustomerId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    description: `Tally ledger "${rec.name}" has no phone/mobile number. Add phone in RecoverFlow or Tally for WhatsApp reminders.`,
                  });
                }

                created++;
              }
            }

            // Opening Balance Synchronization using stable source identity (business + connection + company + external ledger)
            if (typeof rec.opening_balance === 'number') {
              const opDate = rec.opening_date || defaultFyStart;
              const opAmt = Math.round(Math.abs(rec.opening_balance) * 100) / 100;
              const opDir = rec.opening_direction || 'debit';

              const { data: opMap } = await supabaseAdmin
                .from('source_mappings')
                .select('id, internal_record_id, source_hash')
                .eq('business_id', businessId)
                .eq('connection_id', connectionId)
                .eq('external_company_id', companyId)
                .eq('entity_type', 'opening_balance')
                .eq('external_id', rec.external_id)
                .maybeSingle();

              let existingOp: Record<string, unknown> | null = null;
              if (opMap?.internal_record_id) {
                const { data } = await supabaseAdmin
                  .from('customer_opening_balances')
                  .select('*')
                  .eq('id', opMap.internal_record_id)
                  .eq('business_id', businessId)
                  .maybeSingle();
                existingOp = data as Record<string, unknown> | null;
              } else {
                // Associate legacy unmapped opening balance safely (legacy Tally row or manual date match)
                const { data: legacyOp } = await supabaseAdmin
                  .from('customer_opening_balances')
                  .select('*')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .is('connection_id', null)
                  .or(`external_id.eq.${rec.external_id},effective_date.eq.${opDate}`)
                  .limit(1)
                  .maybeSingle();
                if (legacyOp) {
                  existingOp = legacyOp as Record<string, unknown>;
                  await supabaseAdmin.from('source_mappings').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    entity_type: 'opening_balance',
                    external_company_id: companyId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    internal_record_id: legacyOp.id,
                    source_hash: rec.source_hash,
                  });
                }
              }

              const decision = reconcileOpeningBalanceDecision(
                existingOp
                  ? {
                      id: String(existingOp.id),
                      amount: Number(existingOp.amount),
                      direction: existingOp.direction as 'debit' | 'credit',
                      effective_date: String(existingOp.effective_date || ''),
                      source: String(existingOp.source || 'manual'),
                      manually_edited_after_sync: !!existingOp.manually_edited_after_sync,
                    }
                  : null,
                opAmt,
                opDir,
                opDate
              );

              if (decision === 'insert') {
                const { data: newOp, error: opErr } = await supabaseAdmin
                  .from('customer_opening_balances')
                  .insert({
                    business_id: businessId,
                    customer_id: targetCustomerId,
                    connection_id: connectionId,
                    external_company_id: companyId,
                    effective_date: opDate,
                    direction: opDir,
                    amount: opAmt,
                    description: 'TallyPrime Opening Balance',
                    source: 'tally',
                    external_id: rec.external_id,
                    source_hash: rec.source_hash,
                  })
                  .select('id')
                  .single();
                if (opErr || !newOp) throw opErr || new Error('Insert opening balance failed');

                await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'opening_balance',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: newOp.id,
                  source_hash: rec.source_hash,
                });
              } else if (decision === 'conflict' && existingOp) {
                const prevStr = `${existingOp.amount} ${existingOp.direction} | ${existingOp.effective_date}`;
                const incStr = `${opAmt} ${opDir} | ${opDate}`;
                const hasPendingOpConflict = await upsertFieldConflict(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  entity_type: 'opening_balance',
                  internal_record_id: String(existingOp.id),
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  field_name: 'opening_balance',
                  previous_value: prevStr,
                  incoming_value: incStr,
                });
                if (hasPendingOpConflict) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'edited_conflict',
                    entity_type: 'opening_balance',
                    internal_record_id: String(existingOp.id),
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    description: `Opening balance for "${rec.name}" was edited manually (${prevStr}) and changed in Tally (${incStr}).`,
                    expected_value: opAmt,
                    actual_value: Number(existingOp.amount),
                  });
                }
              } else if (decision === 'update' && existingOp) {
                await supabaseAdmin
                  .from('customer_opening_balances')
                  .update({
                    customer_id: targetCustomerId,
                    connection_id: connectionId,
                    external_company_id: companyId,
                    external_id: rec.external_id,
                    effective_date: opDate,
                    previous_amount: existingOp.amount,
                    previous_direction: existingOp.direction,
                    amount: opAmt,
                    direction: opDir,
                    source_hash: rec.source_hash,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', String(existingOp.id))
                  .eq('business_id', businessId);

                if (opMap?.id) {
                  await supabaseAdmin
                    .from('source_mappings')
                    .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                    .eq('id', opMap.id);
                }
              }
            }

            // Reconcile Customer Closing Balance (non-destructive)
            if (typeof rec.closing_balance === 'number') {
              const [{ data: custInvs }, { data: unallocPays }, { data: opRows }] = await Promise.all([
                supabaseAdmin
                  .from('invoices')
                  .select('total_amount, paid_amount')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .neq('status', 'cancelled'),
                supabaseAdmin
                  .from('payments')
                  .select('unallocated_amount')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .eq('is_cancelled', false)
                  .gt('unallocated_amount', 0),
                supabaseAdmin
                  .from('customer_opening_balances')
                  .select('amount, direction')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId),
              ]);

              const opNet = (opRows || []).reduce(
                (s, o) => s + (o.direction === 'debit' ? Number(o.amount) : -Number(o.amount)),
                0
              );
              const invNet = (custInvs || []).reduce(
                (s, i) => s + Math.max(0, Number(i.total_amount) - Number(i.paid_amount)),
                0
              );
              const unallocNet = (unallocPays || []).reduce(
                (s, p) => s + Number(p.unallocated_amount || 0),
                0
              );
              const rfNet = Math.round((opNet + invNet - unallocNet) * 100) / 100;
              const tallySigned =
                rec.closing_direction === 'credit' ? -rec.closing_balance : rec.closing_balance;

              if (Math.abs(rfNet - tallySigned) > 1) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'balance_mismatch',
                  entity_type: 'customer',
                  internal_record_id: targetCustomerId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  description: `Customer "${rec.name}" balance differs between TallyPrime (${tallySigned}) and RecoverFlow (${rfNet}).`,
                  expected_value: tallySigned,
                  actual_value: rfNet,
                });
              } else {
                await resolveOpenIssue(supabaseAdmin, businessId, 'balance_mismatch', 'customer', rec.external_id);
              }
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: sanitizeErrorMessage(e, 'Ledger sync failed'),
            });
          }
        }
      } else if (entityType === 'sales_vouchers') {
        for (const rec of records as SalesVoucherPayload[]) {
          processed++;
          try {
            const customerId = await resolveCustomerId(
              supabaseAdmin,
              businessId,
              connectionId,
              companyId,
              rec.customer_external_id,
              rec.customer_name
            );

            if (!customerId) {
              await upsertOpenIssue(supabaseAdmin, {
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'invoice',
                external_id: rec.external_id,
                external_reference: rec.invoice_number,
                description: `Sales voucher ${rec.invoice_number} references unknown Tally ledger "${rec.customer_name}".`,
                expected_value: rec.total_amount,
              });
              failed++;
              continue;
            }

            const dueDate = rec.due_date || null;
            const dueDateStatus = dueDate ? (rec.due_date_status || 'actual') : 'missing';
            const dueDateSource = dueDate ? (rec.due_date_source || 'tally_bill') : 'missing';

            const { data: invMap } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'invoice')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            if (invMap) {
              if (invMap.source_hash === rec.source_hash) {
                continue; // Idempotent no-op
              }

              const { data: existingInv } = await supabaseAdmin
                .from('invoices')
                .select('*')
                .eq('id', invMap.internal_record_id)
                .eq('business_id', businessId)
                .maybeSingle();

              if (!existingInv) continue;

              if (rec.is_cancelled) {
                if (existingInv.manually_edited_after_sync) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'edited_conflict',
                    entity_type: 'invoice',
                    internal_record_id: existingInv.id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Invoice ${rec.invoice_number} was cancelled in TallyPrime, but has manual edits in RecoverFlow. Review required.`,
                    expected_value: 0,
                    actual_value: Number(existingInv.total_amount),
                  });
                } else if (Number(existingInv.paid_amount) > 0) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'cancelled_voucher',
                    entity_type: 'invoice',
                    internal_record_id: existingInv.id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Sales voucher ${rec.invoice_number} was cancelled in TallyPrime, but already has payments (${existingInv.paid_amount}) in RecoverFlow. Review required.`,
                    expected_value: 0,
                    actual_value: Number(existingInv.paid_amount),
                  });
                } else {
                  await supabaseAdmin
                    .from('invoices')
                    .update({
                      tally_cancelled: true,
                      status: 'cancelled',
                      source_hash: rec.source_hash,
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', existingInv.id)
                    .eq('business_id', businessId);

                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'cancelled_voucher',
                    entity_type: 'invoice',
                    internal_record_id: existingInv.id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Sales voucher ${rec.invoice_number} was cancelled in TallyPrime.`,
                  });
                }

                await supabaseAdmin
                  .from('source_mappings')
                  .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                  .eq('id', invMap.id);
                updated++;
                continue;
              }

              const incomingInvFields: Record<string, unknown> = {
                invoice_number: rec.invoice_number,
                customer_id: customerId,
                invoice_date: rec.invoice_date,
                subtotal: rec.subtotal ?? rec.total_amount,
                discount: rec.discount ?? 0,
                tax_amount: rec.tax_amount ?? 0,
                total_amount: rec.total_amount,
                description: rec.description || 'TallyPrime Sales Voucher',
              };

              const merged = mergeProtectedFields(
                existingInv as Record<string, unknown>,
                incomingInvFields,
                ['invoice_number', 'customer_id', 'invoice_date', 'subtotal', 'discount', 'tax_amount', 'total_amount', 'description'],
                String(existingInv.source || 'tally')
              );

              const manualListInv = Array.isArray(existingInv.manually_edited_fields)
                ? (existingInv.manually_edited_fields as string[])
                : [];
              const existingDueSourceMap =
                existingInv.field_sources && typeof existingInv.field_sources === 'object'
                  ? (existingInv.field_sources as Record<string, string>)
                  : {};
              const isDueDateProtected =
                manualListInv.includes('due_date') ||
                existingDueSourceMap.due_date === 'manual' ||
                (String(existingInv.source || 'tally') !== 'tally' && Boolean(existingInv.due_date));

              const dueDatePlan = reconcileInvoiceDueDate({
                existingDueDate: (existingInv.due_date as string | null) ?? null,
                existingStatus: ((existingInv.due_date_status as DueDateStatus) || 'unknown'),
                existingSource: String(existingInv.due_date_source || 'unknown'),
                isManuallyProtected: isDueDateProtected,
                incomingDueDate: dueDate,
                incomingStatus: dueDateStatus as 'actual' | 'estimated' | 'missing',
                incomingSource: dueDateSource,
                explicitRemoval: Boolean(rec.explicit_due_date_removed),
              });

              const allConflicts = dueDatePlan.conflict
                ? [...merged.conflicts, dueDatePlan.conflict]
                : merged.conflicts;

              let hasPendingInvConflict = false;
              for (const conf of allConflicts) {
                const active = await upsertFieldConflict(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  field_name: conf.field_name,
                  previous_value: conf.previous_value,
                  incoming_value: conf.incoming_value,
                });
                if (active) hasPendingInvConflict = true;
              }

              if (hasPendingInvConflict) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'edited_conflict',
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Invoice ${rec.invoice_number} has protected manual edits (${allConflicts.map((c) => c.field_name).join(', ')}) conflicting with TallyPrime.`,
                  expected_value: rec.total_amount,
                  actual_value: Number(existingInv.total_amount),
                });
              }

              const nextFieldSources = { ...merged.nextFieldSources };
              if (!isDueDateProtected) {
                nextFieldSources.due_date =
                  dueDatePlan.dueDate && (dueDatePlan.dueDateStatus === 'actual' || dueDatePlan.dueDateStatus === 'estimated')
                    ? 'tally'
                    : dueDatePlan.dueDateStatus;
              }

              const updatePayload: Record<string, unknown> = {
                ...merged.updates,
                field_sources: nextFieldSources,
                source_hash: rec.source_hash,
                updated_at: new Date().toISOString(),
              };

              if (dueDatePlan.changed) {
                updatePayload.due_date = dueDatePlan.dueDate;
                updatePayload.due_date_status = dueDatePlan.dueDateStatus;
                updatePayload.due_date_source = dueDatePlan.dueDateSource;
              }

              const nextTotal =
                'total_amount' in merged.updates
                  ? Number(merged.updates.total_amount)
                  : Number(existingInv.total_amount);
              const existingPaid = Number(existingInv.paid_amount || 0);

              if ('total_amount' in merged.updates && nextTotal < existingPaid) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'balance_mismatch',
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Tally invoice ${rec.invoice_number} total (${nextTotal}) is less than already-recorded payments (${existingPaid}) in RecoverFlow.`,
                  expected_value: nextTotal,
                  actual_value: existingPaid,
                });
                delete updatePayload.total_amount;
              } else {
                updatePayload.status = deriveInvoiceStatusFromDueDate({
                  totalAmount: nextTotal,
                  paidAmount: existingPaid,
                  dueDate: dueDatePlan.dueDate,
                  dueDateStatus: dueDatePlan.dueDateStatus,
                  isCancelled: existingInv.status === 'cancelled',
                });
              }

              if ('total_amount' in updatePayload && Number(existingInv.total_amount) !== Number(updatePayload.total_amount)) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'changed_amount',
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Invoice ${rec.invoice_number} amount updated from ${existingInv.total_amount} to ${updatePayload.total_amount} per TallyPrime.`,
                  expected_value: Number(updatePayload.total_amount),
                  actual_value: Number(existingInv.total_amount),
                });
              }

              await supabaseAdmin
                .from('invoices')
                .update(updatePayload)
                .eq('id', existingInv.id)
                .eq('business_id', businessId);

              if (dueDatePlan.reconciliationNote) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'missing_bill_details',
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `${rec.invoice_number}: ${dueDatePlan.reconciliationNote}`,
                });
              } else if (
                dueDatePlan.dueDate &&
                (dueDatePlan.dueDateStatus === 'actual' || dueDatePlan.dueDateStatus === 'estimated')
              ) {
                await resolveOpenIssue(supabaseAdmin, businessId, 'missing_bill_details', 'invoice', rec.external_id);
              }

              await supabaseAdmin
                .from('source_mappings')
                .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                .eq('id', invMap.id);

              updated++;
            } else {
              const initialStatus = deriveInvoiceStatusFromDueDate({
                totalAmount: rec.total_amount,
                paidAmount: 0,
                dueDate,
                dueDateStatus,
                isCancelled: !!rec.is_cancelled,
              });

              const { data: newInv, error: invErr } = await supabaseAdmin
                .from('invoices')
                .insert({
                  business_id: businessId,
                  customer_id: customerId,
                  invoice_number: rec.invoice_number,
                  invoice_date: rec.invoice_date,
                  due_date: dueDate,
                  due_date_status: dueDateStatus,
                  due_date_source: dueDateSource,
                  description: rec.description || 'TallyPrime Sales Voucher',
                  subtotal: rec.subtotal ?? rec.total_amount,
                  discount: rec.discount ?? 0,
                  tax_amount: rec.tax_amount ?? 0,
                  total_amount: rec.total_amount,
                  paid_amount: 0,
                  status: initialStatus,
                  source: 'tally',
                  external_id: rec.external_id,
                  source_hash: rec.source_hash,
                  tally_cancelled: !!rec.is_cancelled,
                  field_sources: {
                    invoice_number: 'tally',
                    customer_id: 'tally',
                    invoice_date: 'tally',
                    due_date: dueDate ? 'tally' : 'missing',
                    total_amount: 'tally',
                    description: 'tally',
                  },
                  manually_edited_fields: [],
                })
                .select('id')
                .single();

              if (invErr || !newInv) throw invErr || new Error('Insert invoice failed');

              await supabaseAdmin.from('source_mappings').insert({
                business_id: businessId,
                connection_id: connectionId,
                entity_type: 'invoice',
                external_company_id: companyId,
                external_id: rec.external_id,
                external_reference: rec.invoice_number,
                internal_record_id: newInv.id,
                source_hash: rec.source_hash,
              });

              if (!dueDate) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'missing_bill_details',
                  entity_type: 'invoice',
                  internal_record_id: newInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Voucher ${rec.invoice_number} did not specify a bill due date in Tally; kept unknown and excluded from overdue aging.`,
                });
              }

              created++;
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: sanitizeErrorMessage(e, 'Sales voucher sync failed'),
            });
          }
        }
      } else if (entityType === 'receipt_vouchers') {
        for (const rec of records as ReceiptVoucherPayload[]) {
          processed++;
          try {
            const { data: payMap } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'payment')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            if (payMap && payMap.source_hash === rec.source_hash) {
              continue; // 100% idempotent no-op
            }

            if (!payMap && rec.is_cancelled) {
              continue; // Do not insert a brand-new cancelled receipt as active
            }

            const customerId = await resolveCustomerId(
              supabaseAdmin,
              businessId,
              connectionId,
              companyId,
              rec.customer_external_id,
              rec.customer_name
            );

            if (!customerId && !rec.is_cancelled) {
              await upsertOpenIssue(supabaseAdmin, {
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'payment',
                external_id: rec.external_id,
                external_reference: rec.voucher_number,
                description: `Receipt ${rec.voucher_number} references unknown Tally ledger "${rec.customer_name}".`,
                expected_value: rec.amount,
              });
              failed++;
              continue;
            }

            // Helper to resolve bill allocations for either insert or update
            const resolveAllocs = async (existingPaymentId?: string) => {
              const existingAllocMap = new Map<string, number>();
              if (existingPaymentId) {
                const { data: oldAllocs } = await supabaseAdmin
                  .from('payment_allocations')
                  .select('invoice_id, allocated_amount')
                  .eq('payment_id', existingPaymentId);
                (oldAllocs || []).forEach((a) => {
                  existingAllocMap.set(
                    a.invoice_id,
                    (existingAllocMap.get(a.invoice_id) || 0) + Number(a.allocated_amount)
                  );
                });
              }

              const invoicesByLowerNum = new Map<string, InvoiceBalanceSnapshot>();
              if (customerId) {
                const { data: custInvs } = await supabaseAdmin
                  .from('invoices')
                  .select('id, invoice_number, total_amount, paid_amount')
                  .eq('business_id', businessId)
                  .eq('customer_id', customerId)
                  .neq('status', 'cancelled');

                (custInvs || []).forEach((inv) => {
                  invoicesByLowerNum.set(String(inv.invoice_number).trim().toLowerCase(), {
                    id: inv.id,
                    invoice_number: inv.invoice_number,
                    total_amount: Number(inv.total_amount),
                    paid_amount: Number(inv.paid_amount),
                    prior_payment_credit: existingAllocMap.get(inv.id) || 0,
                  });
                });
              }

              return planReceiptAllocationResolution(
                rec.amount,
                rec.allocations || [],
                invoicesByLowerNum
              );
            };

            if (payMap) {
              // Existing mapped receipt changed in Tally -> update atomically without duplicating!
              const { resolved, remainingToAllocate, skippedCount } = rec.is_cancelled
                ? { resolved: [], remainingToAllocate: 0, skippedCount: 0 }
                : await resolveAllocs(payMap.internal_record_id);

              const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('sync_update_tally_receipt', {
                p_payment_id: payMap.internal_record_id,
                p_business_id: businessId,
                p_customer_id: customerId,
                p_amount: rec.amount,
                p_payment_date: rec.payment_date,
                p_payment_method: rec.payment_method || 'Bank Transfer',
                p_transaction_reference: rec.transaction_reference || rec.voucher_number,
                p_notes: rec.notes || `Tally Receipt ${rec.voucher_number}`,
                p_is_cancelled: !!rec.is_cancelled,
                p_source_hash: rec.source_hash,
                p_allocations: resolved,
                p_connection_id: connectionId,
                p_external_company_id: companyId,
              });

              if (rpcErr) throw rpcErr;

              const statusOut = (rpcRes as { status?: string; reason?: string })?.status;
              if (statusOut === 'edited_conflict' || statusOut === 'allocation_conflict') {
                const safeReason = sanitizeErrorMessage(
                  { message: (rpcRes as { reason?: string })?.reason || '' },
                  statusOut
                );
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: statusOut === 'edited_conflict' ? 'edited_conflict' : 'balance_mismatch',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  description: `Receipt ${rec.voucher_number} update could not be applied automatically: ${safeReason}`,
                  expected_value: rec.amount,
                });
                failed++;
                continue;
              }

              if (statusOut === 'cancelled') {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'cancelled_voucher',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  description: `Receipt voucher ${rec.voucher_number} was cancelled in TallyPrime; invoice allocations reversed and receipt preserved as cancelled.`,
                  expected_value: 0,
                  actual_value: rec.amount,
                });
              } else if (resolved.length === 0 || remainingToAllocate > 0 || skippedCount > 0) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: resolved.length === 0 ? 'unallocated_receipt' : 'missing_bill_details',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  description: `Updated receipt ${rec.voucher_number} has ${remainingToAllocate} unallocated or ${skippedCount} unmatched bill reference(s).`,
                  expected_value: rec.amount,
                  actual_value: remainingToAllocate,
                });
              } else {
                await resolveOpenIssue(supabaseAdmin, businessId, 'unallocated_receipt', 'payment', rec.external_id);
                await resolveOpenIssue(supabaseAdmin, businessId, 'missing_bill_details', 'payment', rec.external_id);
              }

              await supabaseAdmin
                .from('source_mappings')
                .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                .eq('id', payMap.id);

              updated++;
            } else {
              // New receipt voucher
              const { resolved, remainingToAllocate, skippedCount } = await resolveAllocs();

              const { data: paymentId, error: payErr } = await supabaseAdmin.rpc(
                'record_payment_with_allocations',
                {
                  p_business_id: businessId,
                  p_customer_id: customerId,
                  p_amount: rec.amount,
                  p_payment_date: rec.payment_date,
                  p_payment_method: rec.payment_method || 'Bank Transfer',
                  p_transaction_reference: rec.transaction_reference || rec.voucher_number,
                  p_notes: rec.notes || `Tally Receipt ${rec.voucher_number}`,
                  p_source: 'tally',
                  p_external_id: rec.external_id,
                  p_import_batch_id: null,
                  p_source_hash: rec.source_hash,
                  p_allocations: resolved,
                  p_connection_id: connectionId,
                  p_external_company_id: companyId,
                }
              );

              if (payErr || !paymentId) throw payErr || new Error('Payment RPC failed');

              await supabaseAdmin.from('source_mappings').upsert(
                {
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'payment',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  internal_record_id: paymentId,
                  source_hash: rec.source_hash,
                  last_synced_at: new Date().toISOString(),
                },
                {
                  onConflict: 'business_id,connection_id,external_company_id,entity_type,external_id',
                }
              );

              if (resolved.length === 0 || remainingToAllocate > 0 || skippedCount > 0) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: resolved.length === 0 ? 'unallocated_receipt' : 'missing_bill_details',
                  entity_type: 'payment',
                  internal_record_id: paymentId,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  description:
                    resolved.length === 0
                      ? `Tally receipt ${rec.voucher_number} (${rec.amount}) had no matching bill-wise invoice reference and was recorded as unallocated.`
                      : `Tally receipt ${rec.voucher_number} has ${remainingToAllocate} unallocated or ${skippedCount} unmatched bill reference(s).`,
                  expected_value: rec.amount,
                  actual_value: remainingToAllocate,
                });
              }

              created++;
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: sanitizeErrorMessage(e, 'Receipt voucher sync failed'),
            });
          }
        }
      }

      if (syncLogId) {
        const { data: existingLog } = await supabaseAdmin
          .from('sync_logs')
          .select('records_processed, records_created, records_updated, records_failed, error_details')
          .eq('id', syncLogId)
          .single();

        if (existingLog) {
          const prevErrs = Array.isArray(existingLog.error_details) ? existingLog.error_details : [];
          await supabaseAdmin
            .from('sync_logs')
            .update({
              records_processed: Number(existingLog.records_processed || 0) + processed,
              records_created: Number(existingLog.records_created || 0) + created,
              records_updated: Number(existingLog.records_updated || 0) + updated,
              records_failed: Number(existingLog.records_failed || 0) + failed,
              error_details: [...prevErrs, ...errors].slice(0, 200),
            })
            .eq('id', syncLogId);
        }
      }

      if (body?.checkpoint && failed === 0) {
        await supabaseAdmin.from('sync_checkpoints').upsert(
          {
            business_id: businessId,
            connection_id: connectionId,
            entity_type: entityType,
            last_successful_checkpoint: String(body.checkpoint),
            last_successful_run_id: syncLogId,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'business_id,connection_id,entity_type' }
        );
      }

      return jsonResponse({ ok: true, processed, created, updated, failed, errors });
    }

    if (action === 'reconcile_missing') {
      const companyId = String(body?.external_company_id || connection.external_company_id || '');
      const syncLogId = body?.sync_log_id ? String(body.sync_log_id) : null;
      const entityType = body?.entity_type === 'payment' ? 'payment' : 'invoice';
      const seenExternalIds = new Set<string>(
        Array.isArray(body?.seen_external_ids) ? body.seen_external_ids.map(String) : []
      );

      if (!companyId) {
        return jsonResponse({ error: 'external_company_id is required' }, 400);
      }

      if (connection.external_company_id && connection.external_company_id !== companyId) {
        return jsonResponse({ error: 'Cross-company reconciliation rejected' }, 409);
      }

      const { data: mappedRows } = await supabaseAdmin
        .from('source_mappings')
        .select('external_id, external_reference, internal_record_id')
        .eq('business_id', businessId)
        .eq('connection_id', connectionId)
        .eq('external_company_id', companyId)
        .eq('entity_type', entityType);

      let missingFlagged = 0;
      for (const row of mappedRows || []) {
        if (!seenExternalIds.has(row.external_id)) {
          await upsertOpenIssue(supabaseAdmin, {
            business_id: businessId,
            connection_id: connectionId,
            sync_log_id: syncLogId,
            issue_type: entityType === 'payment' ? 'missing_receipt' : 'missing_invoice',
            entity_type: entityType,
            internal_record_id: row.internal_record_id,
            external_id: row.external_id,
            external_reference: row.external_reference,
            description: `Previously synced Tally ${entityType} "${row.external_reference || row.external_id}" was not present in the latest full Tally scan. Record preserved for review.`,
          });
          missingFlagged++;
        } else {
          await resolveOpenIssue(
            supabaseAdmin,
            businessId,
            entityType === 'payment' ? 'missing_receipt' : 'missing_invoice',
            entityType,
            row.external_id
          );
        }
      }

      return jsonResponse({ ok: true, missing_flagged: missingFlagged });
    }

    if (action === 'complete_run') {
      const syncLogId = String(body?.sync_log_id || '');
      const status = String(body?.status || 'completed');
      const errorMessage = body?.error_message ? String(body.error_message) : null;

      if (syncLogId) {
        await supabaseAdmin
          .from('sync_logs')
          .update({
            status,
            completed_at: new Date().toISOString(),
          })
          .eq('id', syncLogId)
          .eq('business_id', businessId);
      }

      const [{ count: openIssuesCount }, { count: pendingConflictsCount }] = await Promise.all([
        supabaseAdmin
          .from('reconciliation_issues')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', businessId)
          .eq('status', 'open'),
        supabaseAdmin
          .from('sync_field_conflicts')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', businessId)
          .eq('status', 'pending'),
      ]);

      const nextConnStatus =
        status === 'failed'
          ? 'sync_failed'
          : (openIssuesCount || 0) + (pendingConflictsCount || 0) > 0
            ? 'reconciliation_required'
            : 'connected';

      const connUpdate: Record<string, unknown> = {
        status: nextConnStatus,
        last_error: errorMessage,
        updated_at: new Date().toISOString(),
      };
      if (status !== 'failed') {
        connUpdate.last_sync_at = new Date().toISOString();
      }

      await supabaseAdmin
        .from('integration_connections')
        .update(connUpdate)
        .eq('id', connectionId);

      return jsonResponse({ ok: true, connection_status: nextConnStatus });
    }

    return jsonResponse({ error: `Unsupported action: ${action}` }, 400);
  } catch (err) {
    console.error('tally-sync unexpected error:', err instanceof Error ? err.name : 'UnknownError');
    return jsonResponse({ error: 'Unexpected sync error' }, 500);
  }
});
