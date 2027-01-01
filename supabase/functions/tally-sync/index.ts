import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import {
  authenticateAgent,
  corsHeaders,
  jsonResponse,
  parseJsonBody,
  sanitizeErrorMessage,
} from '../_shared/agentAuth.ts';
import {
  classifyAllocationDiagnostics,
  InvoiceBalanceSnapshot,
  mergeProtectedFields,
  normalizeValidYmdDate,
  planReceiptAllocationResolution,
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
  closing_balance: number;
  closing_direction: 'debit' | 'credit';
  source_hash: string;
}

interface SalesVoucherPayload {
  external_id: string;
  invoice_number: string;
  tally_bill_ref?: string | null;
  outbound_correlation_key?: string | null;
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
  external_version?: number | null;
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

type CustomerBalanceReconciliationErrorCode =
  | 'INVALID_RECORD'
  | 'BALANCE_NOT_REGISTERED'
  | 'BALANCE_RECORD_MISMATCH'
  | 'CUSTOMER_MAPPING_MISSING'
  | 'CUSTOMER_MAPPING_CHANGED'
  | 'CUSTOMER_NOT_FOUND'
  | 'RECONCILIATION_INCOMPLETE'
  | 'SYNC_RUN_NOT_ACTIVE'
  | 'ENTITY_BATCH_FAILED'
  | 'TRANSIENT_PROCESSING_ERROR'
  | 'TRANSIENT_FINALIZATION_ERROR';

class CustomerBalanceReconciliationError extends Error {
  constructor(
    public readonly code: CustomerBalanceReconciliationErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CustomerBalanceReconciliationError';
  }
}

function resolveBoundCompany(
  persistedCompanyId: string | null,
  requestedCompanyId: unknown
): { companyId: string } | { errorResponse: Response } {
  const boundCompanyId = typeof persistedCompanyId === 'string' ? persistedCompanyId.trim() : '';
  if (!boundCompanyId) {
    return {
      errorResponse: jsonResponse(
        {
          code: 'TALLY_COMPANY_UNBOUND',
          error: 'Tally company selection required. Select a company in RecoverFlow Settings before syncing.',
        },
        409
      ),
    };
  }

  if (requestedCompanyId !== undefined && requestedCompanyId !== null) {
    if (typeof requestedCompanyId !== 'string') {
      return {
        errorResponse: jsonResponse({
          code: 'INVALID_REQUEST',
          error: 'external_company_id must be a string',
        }, 400),
      };
    }

    const requested = requestedCompanyId.trim();
    if (requested && requested !== boundCompanyId) {
      return {
        errorResponse: jsonResponse(
          {
            code: 'TALLY_COMPANY_MISMATCH',
            error: 'Tally company mismatch. Re-select the authorized company in RecoverFlow Settings.',
          },
          409
        ),
      };
    }
  }

  return { companyId: boundCompanyId };
}

const ALLOWED_INCOMING_DUE_DATE_STATUSES = new Set<'actual' | 'estimated' | 'missing'>([
  'actual',
  'estimated',
  'missing',
]);
// public.invoices.due_date_source has no CHECK constraint in migrations 000–007;
// enforce Tally-specific provenance values for inbound Tally vouchers.
const ALLOWED_INCOMING_DUE_DATE_SOURCES = new Set<string>([
  'tally_bill',
  'tally_credit_period',
  'missing',
]);
// Matches public.invoices CONSTRAINT invoices_status_check (Migration 000 L154)
const ALLOWED_INVOICE_STATUSES = new Set<string>([
  'draft',
  'unpaid',
  'partially_paid',
  'paid',
  'overdue',
  'cancelled',
]);

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

interface ValidatedSalesVoucher {
  externalId: string;
  invoiceNumber: string;
  tallyBillRef: string | null;
  outboundCorrelationKey: string | null;
  customerExternalId: string | null;
  customerName: string;
  invoiceDate: string;
  dueDate: string | null;
  dueDateStatus: 'actual' | 'estimated' | 'missing';
  dueDateSource: string;
  explicitDueDateRemoved: boolean;
  subtotal: number;
  discount: number;
  taxAmount: number;
  totalAmount: number;
  description: string | null;
  isCancelled: boolean;
  incomingStatus: string | null;
  externalVersion: number | null;
  sourceHash: string;
}

function validateSalesVoucherPayload(rec: SalesVoucherPayload): ValidatedSalesVoucher {
  const rawRecord = rec as unknown as Record<string, unknown>;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new Error('Invalid sales voucher record');
  }

  const externalId = typeof rec.external_id === 'string' ? rec.external_id.trim() : '';
  if (!externalId) throw new Error('Sales voucher external_id is required');

  const invoiceNumber = typeof rec.invoice_number === 'string' ? rec.invoice_number.trim() : '';
  if (!invoiceNumber) throw new Error('Sales voucher invoice_number is required');

  const customerName = typeof rec.customer_name === 'string' ? rec.customer_name.trim() : '';
  if (!customerName) throw new Error('Sales voucher customer_name is required');

  const sourceHash = typeof rec.source_hash === 'string' ? rec.source_hash.trim() : '';
  if (!sourceHash) throw new Error('Sales voucher source_hash is required');

  if (typeof rec.total_amount !== 'number' || !Number.isFinite(rec.total_amount) || rec.total_amount < 0) {
    throw new Error(`Invalid total_amount for invoice ${invoiceNumber}: must be a finite non-negative number`);
  }
  const totalAmount = roundCurrency(rec.total_amount);

  const rawSubtotal = rec.subtotal === undefined ? totalAmount : rec.subtotal;
  if (typeof rawSubtotal !== 'number' || !Number.isFinite(rawSubtotal) || rawSubtotal < 0) {
    throw new Error(`Invalid subtotal for invoice ${invoiceNumber}: must be a finite non-negative number`);
  }
  const subtotal = roundCurrency(rawSubtotal);

  const rawDiscount = rec.discount === undefined ? 0 : rec.discount;
  if (typeof rawDiscount !== 'number' || !Number.isFinite(rawDiscount) || rawDiscount < 0) {
    throw new Error(`Invalid discount for invoice ${invoiceNumber}: must be a finite non-negative number`);
  }
  const discount = roundCurrency(rawDiscount);

  if (discount > subtotal) {
    throw new Error(`Invalid invoice ${invoiceNumber}: discount (${discount}) cannot exceed subtotal (${subtotal})`);
  }

  const rawTax = rec.tax_amount === undefined ? 0 : rec.tax_amount;
  if (typeof rawTax !== 'number' || !Number.isFinite(rawTax) || rawTax < 0) {
    throw new Error(`Invalid tax_amount for invoice ${invoiceNumber}: must be a finite non-negative number`);
  }
  const taxAmount = roundCurrency(rawTax);

  if (Math.abs(roundCurrency(subtotal - discount + taxAmount) - totalAmount) > 0.01) {
    throw new Error(
      `Invoice ${invoiceNumber} arithmetic mismatch: subtotal (${subtotal}) - discount (${discount}) + tax_amount (${taxAmount}) must equal total_amount (${totalAmount})`
    );
  }

  if (rawRecord.paid_amount !== undefined) {
    const rawPaid = rawRecord.paid_amount;
    if (typeof rawPaid !== 'number' || !Number.isFinite(rawPaid) || rawPaid < 0 || roundCurrency(rawPaid) > totalAmount) {
      throw new Error(`Invalid paid_amount for invoice ${invoiceNumber}: must be finite and within [0, ${totalAmount}]`);
    }
  }

  if (typeof rec.invoice_date !== 'string') {
    throw new Error(`Invalid invoice_date for invoice ${invoiceNumber}`);
  }
  const invoiceDate = normalizeValidYmdDate(rec.invoice_date, 'invoice_date');
  if (!invoiceDate) {
    throw new Error(`invoice_date is required for invoice ${invoiceNumber}`);
  }

  let dueDate: string | null = null;
  if (rec.due_date !== undefined && rec.due_date !== null) {
    if (typeof rec.due_date !== 'string') {
      throw new Error(`Invalid due_date for invoice ${invoiceNumber}`);
    }
    dueDate = normalizeValidYmdDate(rec.due_date, 'due_date');
  }

  let dueDateStatus: 'actual' | 'estimated' | 'missing';
  if (rec.due_date_status === undefined || rec.due_date_status === null) {
    dueDateStatus = dueDate ? 'actual' : 'missing';
  } else if (
    typeof rec.due_date_status === 'string' &&
    ALLOWED_INCOMING_DUE_DATE_STATUSES.has(rec.due_date_status as 'actual' | 'estimated' | 'missing')
  ) {
    dueDateStatus = rec.due_date_status as 'actual' | 'estimated' | 'missing';
  } else {
    throw new Error(`Unsupported due_date_status "${String(rec.due_date_status)}" for invoice ${invoiceNumber}`);
  }

  let dueDateSource: string;
  if (rec.due_date_source === undefined || rec.due_date_source === null) {
    dueDateSource = dueDate ? 'tally_bill' : 'missing';
  } else if (
    typeof rec.due_date_source === 'string' &&
    ALLOWED_INCOMING_DUE_DATE_SOURCES.has(rec.due_date_source)
  ) {
    dueDateSource = rec.due_date_source;
  } else {
    throw new Error(`Unsupported due_date_source "${String(rec.due_date_source)}" for invoice ${invoiceNumber}`);
  }

  let incomingStatus: string | null = null;
  if (rawRecord.status !== undefined && rawRecord.status !== null) {
    if (typeof rawRecord.status !== 'string' || !ALLOWED_INVOICE_STATUSES.has(rawRecord.status)) {
      throw new Error(`Unsupported invoice status "${String(rawRecord.status)}" for invoice ${invoiceNumber}`);
    }
    incomingStatus = rawRecord.status;
  }

  if (rec.is_cancelled === true && incomingStatus !== null && incomingStatus !== 'cancelled') {
    throw new Error(`Contradictory status "${incomingStatus}" with is_cancelled=true for invoice ${invoiceNumber}`);
  }
  if (rec.is_cancelled === false && incomingStatus === 'cancelled') {
    throw new Error(`Contradictory status "cancelled" with is_cancelled=false for invoice ${invoiceNumber}`);
  }

  const isCancelled = Boolean(rec.is_cancelled) || incomingStatus === 'cancelled';

  let externalVersion: number | null = null;
  if (rawRecord.external_version !== undefined && rawRecord.external_version !== null) {
    const rawVer = rawRecord.external_version;
    if (
      typeof rawVer !== 'number' ||
      !Number.isFinite(rawVer) ||
      !Number.isInteger(rawVer) ||
      rawVer < 0 ||
      rawVer > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error(`Invalid external_version for invoice ${invoiceNumber}: must be a non-negative integer`);
    }
    externalVersion = rawVer;
  }

  const tallyBillRef =
    typeof rec.tally_bill_ref === 'string' && rec.tally_bill_ref.trim().length > 0
      ? rec.tally_bill_ref.trim()
      : null;

  const descriptionStr = typeof rec.description === 'string' ? rec.description : null;
  let outboundCorrelationKey =
    typeof rec.outbound_correlation_key === 'string' && rec.outbound_correlation_key.trim().length > 0
      ? rec.outbound_correlation_key.trim()
      : null;
  if (!outboundCorrelationKey && descriptionStr) {
    const corrMatch = descriptionStr.match(/\[RF-INV-KEY:([^\]]+)\]/);
    if (corrMatch && corrMatch[1] && corrMatch[1].trim().length > 0) {
      outboundCorrelationKey = corrMatch[1].trim();
    }
  }

  return {
    externalId,
    invoiceNumber,
    tallyBillRef,
    outboundCorrelationKey,
    customerExternalId: typeof rec.customer_external_id === 'string' ? rec.customer_external_id.trim() || null : null,
    customerName,
    invoiceDate,
    dueDate,
    dueDateStatus,
    dueDateSource,
    explicitDueDateRemoved: Boolean(rec.explicit_due_date_removed),
    subtotal,
    discount,
    taxAmount,
    totalAmount,
    description: descriptionStr,
    isCancelled,
    incomingStatus,
    externalVersion,
    sourceHash,
  };
}

function escapeIlikePattern(value: string): string {
  // Escape \, %, and _ for PostgreSQL ILIKE, and convert '*' to '_' because
  // PostgREST translates '*' into '%' wildcard inside like/ilike filters.
  // Callers also verify exact case-insensitive equality on fetched rows.
  return value
    .replace(/[\\%_]/g, (ch) => `\\${ch}`)
    .replace(/\*/g, '_');
}

async function findCustomerExactCaseInsensitive(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  column: 'name' | 'gstin',
  rawValue: string
): Promise<Record<string, unknown> | null> {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  const { data, error } = await supabaseAdmin
    .from('customers')
    .select('*')
    .eq('business_id', businessId)
    .ilike(column, escapeIlikePattern(trimmed))
    .limit(25);

  if (error) throw error;

  const targetLower = trimmed.toLowerCase();
  const rows = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
  return (
    rows.find((row) => String(row[column] ?? '').trim().toLowerCase() === targetLower) ?? null
  );
}

const KEYSET_PAGE_SIZE = 500;
const MAX_KEYSET_PAGES = 1000;
const MAX_RECONCILE_SEEN_IDS = 50_000;
const MAX_EXTERNAL_ID_LENGTH = 512;

interface SyncLogRowSummary {
  id: string;
  sync_type: string | null;
  status: string | null;
  records_failed: number | null;
  customer_balance_reconciliation_status: string | null;
}

async function fetchAllByKeyset<T extends { id: string }>(
  fetchPage: (
    lastId: string | null,
    pageSize: number
  ) => Promise<{ data: T[] | null; error: unknown }>,
  pageSize = KEYSET_PAGE_SIZE,
  maxPages = MAX_KEYSET_PAGES
): Promise<{ rows: T[]; error: unknown | null }> {
  const allRows: T[] = [];
  const seenIds = new Set<string>();
  let lastId: string | null = null;
  let pageCount = 0;

  while (true) {
    pageCount += 1;
    if (pageCount > maxPages) {
      return {
        rows: [],
        error: new Error('Pagination limit exceeded during keyset scan'),
      };
    }

    const { data, error } = await fetchPage(lastId, pageSize);
    if (error) {
      return { rows: [], error };
    }

    const pageRows = Array.isArray(data) ? data : [];
    if (pageRows.length === 0) {
      break;
    }

    let nextLastId: string | null = null;
    for (const row of pageRows) {
      if (!row || typeof row.id !== 'string' || !row.id) {
        return {
          rows: [],
          error: new Error('Keyset pagination row is missing a valid id'),
        };
      }
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        allRows.push(row);
      }
      nextLastId = row.id;
    }

    if (!nextLastId || (lastId !== null && nextLastId <= lastId)) {
      return {
        rows: [],
        error: new Error('Non-monotonic keyset boundary detected'),
      };
    }

    if (pageRows.length < pageSize) {
      break;
    }

    lastId = nextLastId;
  }

  return { rows: allRows, error: null };
}

async function verifySyncLogOwnership(
  supabaseAdmin: SupabaseClient,
  rawSyncLogId: unknown,
  businessId: string,
  connectionId: string
): Promise<{
  syncLogId: string | null;
  syncLog?: SyncLogRowSummary | null;
  errorResponse?: Response;
}> {
  if (rawSyncLogId === undefined || rawSyncLogId === null) {
    return { syncLogId: null, syncLog: null };
  }
  if (typeof rawSyncLogId !== 'string') {
    return { syncLogId: null, errorResponse: jsonResponse({ error: 'Invalid sync_log_id' }, 400) };
  }
  const syncLogId = rawSyncLogId.trim();
  if (!syncLogId) {
    return { syncLogId: null, errorResponse: jsonResponse({ error: 'Invalid sync_log_id' }, 400) };
  }

  const { data: syncLogRow, error: syncLogErr } = await supabaseAdmin
    .from('sync_logs')
    .select('id, sync_type, status, records_failed, customer_balance_reconciliation_status')
    .eq('id', syncLogId)
    .eq('business_id', businessId)
    .eq('connection_id', connectionId)
    .maybeSingle();

  if (syncLogErr) {
    return { syncLogId: null, errorResponse: jsonResponse({ error: 'Failed to verify sync run log' }, 500) };
  }
  if (!syncLogRow) {
    return { syncLogId: null, errorResponse: jsonResponse({ error: 'Sync run log not found' }, 404) };
  }

  return {
    syncLogId,
    syncLog: syncLogRow as SyncLogRowSummary,
  };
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
    status?: 'open' | 'resolved';
  }
) {
  const issueStatus = params.status || 'open';
  let lookup = supabaseAdmin
    .from('reconciliation_issues')
    .select('id')
    .eq('business_id', params.business_id)
    .eq('connection_id', params.connection_id)
    .eq('issue_type', params.issue_type)
    .eq('entity_type', params.entity_type)
    .eq('external_id', params.external_id)
    .eq('status', issueStatus);
  if (params.internal_record_id) {
    lookup = lookup.eq('internal_record_id', params.internal_record_id);
  }
  const externalCompanyId = params.details?.external_company_id;
  if (typeof externalCompanyId === 'string') {
    lookup = lookup.contains('details', { external_company_id: externalCompanyId });
  }
  const { data: existing, error: lookupErr } = await lookup.maybeSingle();

  if (lookupErr) throw lookupErr;

  if (existing) {
    const { error: updErr } = await supabaseAdmin
      .from('reconciliation_issues')
      .update({
        sync_log_id: params.sync_log_id,
        internal_record_id: params.internal_record_id ?? null,
        external_reference: params.external_reference ?? null,
        description: params.description,
        expected_value: params.expected_value ?? null,
        actual_value: params.actual_value ?? null,
        details: params.details || {},
        status: issueStatus,
        ...(issueStatus === 'resolved'
          ? { resolved_at: new Date().toISOString() }
          : {}),
      })
      .eq('id', existing.id)
      .eq('business_id', params.business_id);
    if (updErr) throw updErr;
    return;
  }

  const { error: insErr } = await supabaseAdmin.from('reconciliation_issues').insert({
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
    status: issueStatus,
    ...(issueStatus === 'resolved'
      ? { resolved_at: new Date().toISOString() }
      : {}),
  });
  if (insErr) throw insErr;
}

async function resolveOpenIssue(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  issueType: string,
  entityType: string,
  externalId: string,
  connectionId?: string,
  scope?: { internalRecordId: string; externalCompanyId: string }
) {
  let query = supabaseAdmin
    .from('reconciliation_issues')
    .update({ status: 'resolved', resolved_at: new Date().toISOString() })
    .eq('business_id', businessId)
    .eq('issue_type', issueType)
    .eq('entity_type', entityType)
    .eq('external_id', externalId)
    .eq('status', 'open');
  if (connectionId) {
    query = query.eq('connection_id', connectionId);
  }
  if (scope) {
    query = query
      .eq('internal_record_id', scope.internalRecordId)
      .contains('details', { external_company_id: scope.externalCompanyId });
  }
  const { error } = await query;
  if (error) throw error;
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
  const { data: existing, error: lookupErr } = await supabaseAdmin
    .from('sync_field_conflicts')
    .select('id')
    .eq('business_id', params.business_id)
    .eq('entity_type', params.entity_type)
    .eq('internal_record_id', params.internal_record_id)
    .eq('field_name', params.field_name)
    .eq('status', 'pending')
    .maybeSingle();

  if (lookupErr) throw lookupErr;

  if (existing) {
    const { error: updErr } = await supabaseAdmin
      .from('sync_field_conflicts')
      .update({
        sync_log_id: params.sync_log_id,
        previous_value: params.previous_value,
        incoming_value: params.incoming_value,
        external_reference: params.external_reference ?? null,
        detected_at: new Date().toISOString(),
      })
      .eq('id', existing.id)
      .eq('business_id', params.business_id);
    if (updErr) throw updErr;
    return true;
  }

  const { data: latestResolved, error: resolvedErr } = await supabaseAdmin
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

  if (resolvedErr) throw resolvedErr;

  if (shouldSuppressResolvedConflict(latestResolved, params.previous_value, params.incoming_value)) {
    return false;
  }

  const { error: insErr } = await supabaseAdmin.from('sync_field_conflicts').insert({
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
  if (insErr) throw insErr;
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
    const { data: custMap, error: mapErr } = await supabaseAdmin
      .from('source_mappings')
      .select('internal_record_id')
      .eq('business_id', businessId)
      .eq('connection_id', connectionId)
      .eq('external_company_id', companyId)
      .eq('entity_type', 'customer')
      .eq('external_id', customerExternalId)
      .maybeSingle();
    if (mapErr) throw mapErr;
    if (custMap?.internal_record_id) return custMap.internal_record_id;
  }

  const trimmedName = typeof customerName === 'string' ? customerName.trim() : '';
  if (trimmedName) {
    const custByName = await findCustomerExactCaseInsensitive(
      supabaseAdmin,
      businessId,
      'name',
      trimmedName
    );
    if (custByName?.id) return String(custByName.id);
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
      const companyBinding = resolveBoundCompany(connection.external_company_id, body?.external_company_id);
      if ('errorResponse' in companyBinding) return companyBinding.errorResponse;
      const companyId = companyBinding.companyId;
      const companyName = connection.external_company_name?.trim() || companyId;
      const syncType = String(body?.sync_type || 'incremental');

      const { data: startData, error: startErr } = await supabaseAdmin.rpc('sync_start_run', {
        p_business_id: businessId,
        p_connection_id: connectionId,
        p_agent_id: agent.id,
        p_sync_type: syncType,
        p_external_company_id: companyId || null,
        p_external_company_name: companyName || null,
      });

      if (startErr) {
        return jsonResponse({ error: sanitizeErrorMessage(startErr, 'Failed to start sync run') }, 500);
      }

      const startRes = (startData || {}) as Record<string, unknown>;
      if (startRes.status === 'company_mismatch') {
        return jsonResponse({ error: 'Active Tally company mismatch. Sync paused for verification.' }, 409);
      }
      if (startRes.status !== 'ok' || typeof startRes.sync_log_id !== 'string') {
        return jsonResponse({ error: 'Failed to initialize sync run' }, 500);
      }

      return jsonResponse({
        sync_log_id: startRes.sync_log_id,
        reprocessing_grant_id: startRes.reprocessing_grant_id ?? null,
        checkpoints: Array.isArray(startRes.checkpoints) ? startRes.checkpoints : [],
      });
    }

    if (action === 'push_batch') {
      const entityType = String(body?.entity_type || '');
      const companyBinding = resolveBoundCompany(connection.external_company_id, body?.external_company_id);
      if ('errorResponse' in companyBinding) return companyBinding.errorResponse;
      const companyId = companyBinding.companyId;
      const records = Array.isArray(body?.records) ? body.records : [];

      const syncLogCheck = await verifySyncLogOwnership(
        supabaseAdmin,
        body?.sync_log_id,
        businessId,
        connectionId
      );
      if (syncLogCheck.errorResponse) return syncLogCheck.errorResponse;
      if (syncLogCheck.syncLog?.status !== 'running') {
        return jsonResponse({ error: 'Batches can only be pushed during a running sync' }, 409);
      }
      const syncLogId = syncLogCheck.syncLogId;

      const { data: bizRow, error: bizErr } = await supabaseAdmin
        .from('businesses')
        .select('financial_year_start')
        .eq('id', businessId)
        .maybeSingle();
      if (bizErr) {
        return jsonResponse({ error: 'Failed to load business configuration' }, 500);
      }
      const defaultFyStart = bizRow?.financial_year_start || '2026-04-01';

      let processed = 0;
      let created = 0;
      let updated = 0;
      let failed = 0;
      let deferred = 0;
      let hasUnresolvedAllocations = false;
      const errors: Array<{ external_id: string; message: string }> = [];
      const warnings: Array<{ external_id: string; message: string }> = [];

      if (entityType === 'ledgers') {
        for (const rec of records as LedgerPayload[]) {
          processed++;
          try {
            if (
              typeof rec.external_id !== 'string' ||
              !rec.external_id.trim() ||
              rec.external_id !== rec.external_id.trim() ||
              typeof rec.closing_balance !== 'number' ||
              !Number.isFinite(rec.closing_balance) ||
              rec.closing_balance < 0 ||
              !['debit', 'credit'].includes(rec.closing_direction)
            ) {
              throw new Error('Ledger requires a valid external ID and closing balance');
            }

            let ledgerOutcome: 'none' | 'created' | 'updated' = 'none';

            const { data: mapping, error: mappingErr } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'customer')
              .eq('external_id', rec.external_id)
              .maybeSingle();
            if (mappingErr) throw mappingErr;

            let targetCustomerId: string;

            if (mapping) {
              targetCustomerId = mapping.internal_record_id;

              if (mapping.source_hash !== rec.source_hash) {
                const { data: existingCust, error: custFetchErr } = await supabaseAdmin
                  .from('customers')
                  .select('*')
                  .eq('id', targetCustomerId)
                  .eq('business_id', businessId)
                  .maybeSingle();
                if (custFetchErr) throw custFetchErr;
                if (!existingCust) throw new Error('Mapped customer record not found');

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
                  const { data: updatedCust, error: custUpdErr } = await supabaseAdmin
                    .from('customers')
                    .update({
                      ...merged.updates,
                      field_sources: merged.nextFieldSources,
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', targetCustomerId)
                    .eq('business_id', businessId)
                    .select('id')
                    .maybeSingle();
                  if (custUpdErr) throw custUpdErr;
                  if (!updatedCust) throw new Error('Target customer record not found');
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

                const { data: updatedMap, error: mapUpdErr } = await supabaseAdmin
                  .from('source_mappings')
                  .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                  .eq('id', mapping.id)
                  .eq('business_id', businessId)
                  .eq('connection_id', connectionId)
                  .select('id')
                  .maybeSingle();
                if (mapUpdErr) throw mapUpdErr;
                if (!updatedMap) throw new Error('Source mapping record not found');
                ledgerOutcome = 'updated';
              }
            } else {
              // Check if an existing RecoverFlow customer matches by GSTIN or normalized name before creating
              let matchedCust: Record<string, unknown> | null = null;
              const trimmedGstin = typeof rec.gstin === 'string' ? rec.gstin.trim() : '';
              if (trimmedGstin) {
                matchedCust = await findCustomerExactCaseInsensitive(
                  supabaseAdmin,
                  businessId,
                  'gstin',
                  trimmedGstin
                );
              }
              const trimmedLedgerName = typeof rec.name === 'string' ? rec.name.trim() : '';
              if (!matchedCust && trimmedLedgerName) {
                matchedCust = await findCustomerExactCaseInsensitive(
                  supabaseAdmin,
                  businessId,
                  'name',
                  trimmedLedgerName
                );
              }

              // Guard against inbound/outbound race: if the matched customer already has an active
              // outbound create_customer_ledger operation for this connection/company, do not adopt
              // or overwrite it from inbound name/GSTIN matching before outbound ack finishes.
              if (matchedCust && typeof matchedCust.id === 'string') {
                const { data: activeOutboundCustOp, error: outOpErr } = await supabaseAdmin
                  .from('tally_outbound_operations')
                  .select('id, status')
                  .eq('business_id', businessId)
                  .eq('connection_id', connectionId)
                  .eq('external_company_id', companyId)
                  .eq('operation_type', 'create_customer_ledger')
                  .eq('customer_id', matchedCust.id)
                  .in('status', ['pending', 'claimed', 'verifying', 'retryable_failed'])
                  .maybeSingle();
                if (outOpErr) throw outOpErr;
                if (activeOutboundCustOp) {
                  matchedCust = null;
                }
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
                  const { data: updatedCust, error: custUpdErr } = await supabaseAdmin
                    .from('customers')
                    .update({
                      ...merged.updates,
                      field_sources: merged.nextFieldSources,
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', targetCustomerId)
                    .eq('business_id', businessId)
                    .select('id')
                    .maybeSingle();
                  if (custUpdErr) throw custUpdErr;
                  if (!updatedCust) throw new Error('Target customer record not found');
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
                const { error: mapInsErr } = await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'customer',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: targetCustomerId,
                  source_hash: rec.source_hash,
                });
                if (mapInsErr) throw mapInsErr;
                ledgerOutcome = 'updated';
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

                const { error: mapInsErr } = await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'customer',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: targetCustomerId,
                  source_hash: rec.source_hash,
                });
                if (mapInsErr) throw mapInsErr;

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

                ledgerOutcome = 'created';
              }
            }

            // Opening Balance Synchronization using stable source identity (business + connection + company + external ledger)
            if (typeof rec.opening_balance === 'number') {
              const opDate = rec.opening_date || defaultFyStart;
              const opAmt = Math.round(Math.abs(rec.opening_balance) * 100) / 100;
              const opDir = rec.opening_direction || 'debit';

              const { data: opMap, error: opMapErr } = await supabaseAdmin
                .from('source_mappings')
                .select('id, internal_record_id, source_hash')
                .eq('business_id', businessId)
                .eq('connection_id', connectionId)
                .eq('external_company_id', companyId)
                .eq('entity_type', 'opening_balance')
                .eq('external_id', rec.external_id)
                .maybeSingle();
              if (opMapErr) throw opMapErr;

              let existingOp: Record<string, unknown> | null = null;
              if (opMap?.internal_record_id) {
                const { data, error: existingOpErr } = await supabaseAdmin
                  .from('customer_opening_balances')
                  .select('*')
                  .eq('id', opMap.internal_record_id)
                  .eq('business_id', businessId)
                  .maybeSingle();
                if (existingOpErr) throw existingOpErr;
                existingOp = data as Record<string, unknown> | null;
              } else {
                // Associate legacy unmapped opening balance safely without raw .or() filter interpolation
                const { data: legacyByExt, error: legacyExtErr } = await supabaseAdmin
                  .from('customer_opening_balances')
                  .select('*')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .is('connection_id', null)
                  .eq('external_id', rec.external_id)
                  .limit(1)
                  .maybeSingle();
                if (legacyExtErr) throw legacyExtErr;

                let legacyOp = legacyByExt as Record<string, unknown> | null;
                if (!legacyOp && opDate) {
                  const { data: legacyByDate, error: legacyDateErr } = await supabaseAdmin
                    .from('customer_opening_balances')
                    .select('*')
                    .eq('business_id', businessId)
                    .eq('customer_id', targetCustomerId)
                    .is('connection_id', null)
                    .eq('effective_date', opDate)
                    .limit(1)
                    .maybeSingle();
                  if (legacyDateErr) throw legacyDateErr;
                  legacyOp = legacyByDate as Record<string, unknown> | null;
                }

                if (legacyOp) {
                  existingOp = legacyOp;
                  const { error: legacyMapErr } = await supabaseAdmin.from('source_mappings').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    entity_type: 'opening_balance',
                    external_company_id: companyId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    internal_record_id: legacyOp.id,
                    source_hash: rec.source_hash,
                  });
                  if (legacyMapErr) throw legacyMapErr;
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

                const { error: opMapInsErr } = await supabaseAdmin.from('source_mappings').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'opening_balance',
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  internal_record_id: newOp.id,
                  source_hash: rec.source_hash,
                });
                if (opMapInsErr) throw opMapInsErr;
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
                const { data: updatedOp, error: opUpdErr } = await supabaseAdmin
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
                  .eq('business_id', businessId)
                  .select('id')
                  .maybeSingle();
                if (opUpdErr) throw opUpdErr;
                if (!updatedOp) throw new Error('Opening balance record not found');

                if (opMap?.id) {
                  const { data: updatedOpMap, error: opMapUpdErr } = await supabaseAdmin
                    .from('source_mappings')
                    .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                    .eq('id', opMap.id)
                    .eq('business_id', businessId)
                    .eq('connection_id', connectionId)
                    .select('id')
                    .maybeSingle();
                  if (opMapUpdErr) throw opMapUpdErr;
                  if (!updatedOpMap) throw new Error('Source mapping record not found');
                }
              }
            }

            const { error: balanceItemErr } = await supabaseAdmin
              .from('sync_customer_balance_reconciliation_items')
              .upsert(
                {
                  sync_log_id: syncLogId,
                  business_id: businessId,
                  connection_id: connectionId,
                  external_company_id: companyId,
                  external_id: rec.external_id,
                  internal_record_id: targetCustomerId,
                  closing_balance: rec.closing_balance,
                  closing_direction: rec.closing_direction,
                  reconciled_at: null,
                },
                { onConflict: 'sync_log_id,external_company_id,external_id' }
              );
            if (balanceItemErr) throw balanceItemErr;

            if (ledgerOutcome === 'created') created++;
            else if (ledgerOutcome === 'updated') updated++;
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
            const v = validateSalesVoucherPayload(rec);

            const customerId = await resolveCustomerId(
              supabaseAdmin,
              businessId,
              connectionId,
              companyId,
              v.customerExternalId,
              v.customerName
            );

            if (!customerId) {
              await upsertOpenIssue(supabaseAdmin, {
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'invoice',
                external_id: v.externalId,
                external_reference: v.invoiceNumber,
                description: `Sales voucher ${v.invoiceNumber} references unknown Tally ledger "${v.customerName}".`,
                expected_value: v.totalAmount,
              });
              failed++;
              continue;
            }

            const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('sync_upsert_tally_invoice', {
              p_business_id: businessId,
              p_connection_id: connectionId,
              p_external_company_id: companyId,
              p_external_id: v.externalId,
              p_invoice_number: v.invoiceNumber,
              p_customer_id: customerId,
              p_invoice_date: v.invoiceDate,
              p_due_date: v.dueDate,
              p_due_date_status: v.dueDateStatus,
              p_due_date_source: v.dueDateSource,
              p_explicit_due_date_removed: v.explicitDueDateRemoved,
              p_subtotal: v.subtotal,
              p_discount: v.discount,
              p_tax_amount: v.taxAmount,
              p_total_amount: v.totalAmount,
              p_description: v.description || 'TallyPrime Sales Voucher',
              p_is_cancelled: v.isCancelled,
              p_source_hash: v.sourceHash,
              p_external_version: v.externalVersion,
              p_sync_log_id: syncLogId,
              p_tally_bill_ref: v.tallyBillRef,
              p_outbound_correlation_key: v.outboundCorrelationKey,
            });

            if (rpcErr) throw rpcErr;

            const rpcRes = (rpcData || {}) as Record<string, unknown>;
            const outcome = typeof rpcRes.status === 'string' ? rpcRes.status : '';
            const internalRecordId = typeof rpcRes.internal_record_id === 'string' ? rpcRes.internal_record_id : null;

            switch (outcome) {
              case 'noop':
              case 'skipped_new_cancelled': {
                break;
              }
              case 'deferred_outbound_pending': {
                deferred++;
                break;
              }
              case 'created': {
                if (rpcRes.due_date_reliable === false && internalRecordId) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'missing_bill_details',
                    entity_type: 'invoice',
                    internal_record_id: internalRecordId,
                    external_id: v.externalId,
                    external_reference: v.invoiceNumber,
                    description: `Voucher ${v.invoiceNumber} did not specify a bill due date in Tally; kept unknown and excluded from overdue aging.`,
                  });
                }
                created++;
                break;
              }
              case 'updated': {
                if (!internalRecordId) throw new Error('sync_upsert_tally_invoice updated response missing internal_record_id');
                const conflictsList = Array.isArray(rpcRes.conflicts)
                  ? (rpcRes.conflicts as Array<{ field_name: string; previous_value: string | null; incoming_value: string | null }>)
                  : [];

                let hasPendingInvConflict = false;
                for (const conf of conflictsList) {
                  const active = await upsertFieldConflict(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    entity_type: 'invoice',
                    internal_record_id: internalRecordId,
                    external_id: v.externalId,
                    external_reference: v.invoiceNumber,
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
                    internal_record_id: internalRecordId,
                    external_id: v.externalId,
                    external_reference: v.invoiceNumber,
                    description: `Invoice ${v.invoiceNumber} has protected manual edits (${conflictsList.map((c) => c.field_name).join(', ')}) conflicting with TallyPrime.`,
                    expected_value: v.totalAmount,
                    actual_value: typeof rpcRes.previous_total === 'number' ? rpcRes.previous_total : undefined,
                  });
                }

                if (rpcRes.total_changed === true) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'changed_amount',
                    entity_type: 'invoice',
                    internal_record_id: internalRecordId,
                    external_id: v.externalId,
                    external_reference: v.invoiceNumber,
                    description: `Invoice ${v.invoiceNumber} amount updated from ${String(rpcRes.previous_total ?? '')} to ${String(rpcRes.new_total ?? v.totalAmount)} per TallyPrime.`,
                    expected_value: typeof rpcRes.new_total === 'number' ? rpcRes.new_total : v.totalAmount,
                    actual_value: typeof rpcRes.previous_total === 'number' ? rpcRes.previous_total : undefined,
                  });
                }

                if (typeof rpcRes.reconcile_note === 'string' && rpcRes.reconcile_note) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'missing_bill_details',
                    entity_type: 'invoice',
                    internal_record_id: internalRecordId,
                    external_id: v.externalId,
                    external_reference: v.invoiceNumber,
                    description: `${v.invoiceNumber}: ${rpcRes.reconcile_note}`,
                  });
                } else if (rpcRes.due_date_reliable === true) {
                  await resolveOpenIssue(supabaseAdmin, businessId, 'missing_bill_details', 'invoice', v.externalId);
                }

                updated++;
                break;
              }
              case 'cancelled': {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'cancelled_voucher',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Sales voucher ${v.invoiceNumber} was cancelled in TallyPrime.`,
                });
                updated++;
                break;
              }
              case 'stale_ignored': {
                await resolveOpenIssue(
                  supabaseAdmin,
                  businessId,
                  'stale_version',
                  'invoice',
                  v.externalId,
                  connectionId
                );
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'stale_version',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Invoice ${v.invoiceNumber} incoming Tally version (${String(rpcRes.incoming_version ?? '')}) is older than stored version (${String(rpcRes.stored_version ?? '')}); ignored.`,
                  details: {
                    incoming_version: rpcRes.incoming_version ?? null,
                    stored_version: rpcRes.stored_version ?? null,
                  },
                  status: 'resolved',
                });
                break;
              }
              case 'unversioned_rejected': {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'unversioned_payload',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Invoice ${v.invoiceNumber} payload lacked external_version even though stored mapping tracks version ${String(rpcRes.stored_version ?? '')}.`,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Unversioned Tally payload rejected for invoice ${v.invoiceNumber}`,
                });
                break;
              }
              case 'version_hash_conflict': {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'version_hash_conflict',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Invoice ${v.invoiceNumber} hash changed at unchanged Tally version (${String(rpcRes.external_version ?? '')}) without an active reprocessing grant.`,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Version hash conflict for invoice ${v.invoiceNumber}`,
                });
                break;
              }
              case 'cancelled_immutable': {
                const existingNum = typeof rpcRes.existing_invoice_number === 'string' ? rpcRes.existing_invoice_number : v.invoiceNumber;
                const hasManual = Boolean(rpcRes.has_active_manual_conflict);
                const reasonDesc = !v.isCancelled
                  ? `Cancelled invoice ${existingNum} in RecoverFlow cannot be reopened or modified by active Tally voucher ${v.invoiceNumber}.`
                  : `Cancelled invoice ${existingNum} in RecoverFlow is immutable and cannot be modified by Tally update ${v.invoiceNumber}.`;
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: hasManual ? 'edited_conflict' : 'cancelled_voucher',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: reasonDesc,
                  expected_value: v.isCancelled ? 0 : v.totalAmount,
                  actual_value: 0,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Cancelled invoice ${existingNum} is immutable`,
                });
                break;
              }
              case 'edited_conflict': {
                const conflictReason =
                  typeof rpcRes.reason === 'string' && rpcRes.reason.trim()
                    ? rpcRes.reason.trim()
                    : null;
                const isKnownCancellationConflict = conflictReason === 'manual_edit_vs_cancel';
                const conflictDescription = isKnownCancellationConflict
                  ? `Invoice ${v.invoiceNumber} was cancelled in TallyPrime, but has manual edits in RecoverFlow. Review required.`
                  : conflictReason
                    ? `Invoice ${v.invoiceNumber} returned an unsupported edited-conflict reason. Review required.`
                    : `Invoice ${v.invoiceNumber} returned an edited conflict without a reason. Review required.`;
                const existingTotal = typeof rpcRes.existing_total === 'number'
                  ? rpcRes.existing_total
                  : null;
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'edited_conflict',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: conflictDescription,
                  ...(isKnownCancellationConflict && existingTotal !== null
                    ? { expected_value: 0, actual_value: existingTotal }
                    : {}),
                  details: {
                    reason: conflictReason || 'missing',
                    conflict_type: isKnownCancellationConflict
                      ? 'manual_edit_vs_cancel'
                      : 'unsupported',
                  },
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: isKnownCancellationConflict
                    ? `Cancelled voucher ${v.invoiceNumber} conflicts with manual edits`
                    : `Invoice ${v.invoiceNumber} returned an edited-conflict response that requires review`,
                });
                break;
              }
              case 'has_payments': {
                const paidVal = typeof rpcRes.paid_amount === 'number' ? rpcRes.paid_amount : undefined;
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'cancelled_voucher',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Sales voucher ${v.invoiceNumber} was cancelled in TallyPrime, but already has payments (${String(paidVal ?? '')}) in RecoverFlow. Review required.`,
                  expected_value: 0,
                  actual_value: paidVal,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Cannot cancel invoice ${v.invoiceNumber} with recorded payments`,
                });
                break;
              }
              case 'balance_conflict': {
                const expTotal = typeof rpcRes.expected_total === 'number' ? rpcRes.expected_total : v.totalAmount;
                const paidVal = typeof rpcRes.paid_amount === 'number' ? rpcRes.paid_amount : 0;
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'balance_mismatch',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Tally invoice ${v.invoiceNumber} total (${expTotal}) is less than already-recorded payments (${paidVal}) in RecoverFlow.`,
                  expected_value: expTotal,
                  actual_value: paidVal,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Invoice ${v.invoiceNumber} total (${expTotal}) is below paid_amount (${paidVal})`,
                });
                break;
              }
              case 'duplicate_invoice_number': {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'duplicate_voucher',
                  entity_type: 'invoice',
                  internal_record_id: internalRecordId ?? undefined,
                  external_id: v.externalId,
                  external_reference: v.invoiceNumber,
                  description: `Invoice number ${v.invoiceNumber} collides with an existing invoice in RecoverFlow and could not be mapped automatically.`,
                });
                failed++;
                errors.push({
                  external_id: v.externalId,
                  message: `Duplicate invoice number ${v.invoiceNumber} conflict`,
                });
                break;
              }
              default: {
                throw new Error(`Unexpected sync_upsert_tally_invoice outcome: ${outcome || 'empty'}`);
              }
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec?.external_id ? String(rec.external_id) : '',
              message: sanitizeErrorMessage(e, 'Sales voucher sync failed'),
            });
          }
        }
      } else if (entityType === 'receipt_vouchers') {
        const buildSafeAllocationDetails = (
          plan: ReturnType<typeof planReceiptAllocationResolution>
        ): Record<string, unknown> => ({
          resolved_count: plan.resolved.length,
          skipped_count: plan.skippedCount,
          remaining_to_allocate: plan.remainingToAllocate,
          validation_errors: plan.validationErrors
            .slice(0, 25)
            .map((msg) => sanitizeErrorMessage({ message: msg }, 'Allocation validation issue')),
          skipped_allocations: plan.skippedDetails.slice(0, 25).map((d) => ({
            invoice_number: d.invoice_number,
            amount: d.amount,
            external_allocation_id: d.external_allocation_id,
            reason: d.reason,
            message: sanitizeErrorMessage({ message: d.message }, d.reason),
          })),
        });

        for (const rec of records as ReceiptVoucherPayload[]) {
          processed++;
          try {
            const externalId = typeof rec?.external_id === 'string' ? rec.external_id.trim() : '';
            if (!externalId) throw new Error('Receipt external_id is required');

            const voucherNumber = typeof rec?.voucher_number === 'string' ? rec.voucher_number.trim() : '';
            if (!voucherNumber) throw new Error('Receipt voucher_number is required');

            const sourceHash = typeof rec?.source_hash === 'string' ? rec.source_hash.trim() : '';
            if (!sourceHash) throw new Error('Receipt source_hash is required');

            const isCancelled = Boolean(rec.is_cancelled);
            if (!isCancelled) {
              if (typeof rec.payment_date !== 'string') {
                throw new Error(`Invalid payment_date for receipt ${voucherNumber}`);
              }
              const validPayDate = normalizeValidYmdDate(rec.payment_date, 'payment_date');
              if (!validPayDate) {
                throw new Error(`payment_date is required for receipt ${voucherNumber}`);
              }
              if (typeof rec.amount !== 'number' || !Number.isFinite(rec.amount) || roundCurrency(rec.amount) <= 0) {
                throw new Error(`Invalid payment amount for receipt ${voucherNumber}`);
              }
            }

            const { data: payMap, error: payMapErr } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'payment')
              .eq('external_id', externalId)
              .maybeSingle();
            if (payMapErr) throw payMapErr;

            if (payMap && payMap.source_hash === sourceHash) {
              continue; // 100% idempotent no-op
            }

            if (!payMap && isCancelled) {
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

            if (!customerId && !isCancelled) {
              await upsertOpenIssue(supabaseAdmin, {
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'payment',
                external_id: externalId,
                external_reference: voucherNumber,
                description: `Receipt ${voucherNumber} references unknown Tally ledger "${rec.customer_name}".`,
                expected_value: rec.amount,
              });
              failed++;
              errors.push({
                external_id: externalId,
                message: `Receipt ${voucherNumber} references unknown customer ledger`,
              });
              continue;
            }

            // Helper to resolve bill allocations for either insert or update
            const resolveAllocs = async (existingPaymentId?: string) => {
              const existingAllocMap = new Map<string, number>();
              if (existingPaymentId) {
                const { rows: oldAllocs, error: oldAllocsErr } = await fetchAllByKeyset<{
                  id: string;
                  invoice_id: string;
                  allocated_amount: number | string;
                }>(async (lastId, pageSize) => {
                  let query = supabaseAdmin
                    .from('payment_allocations')
                    .select('id, invoice_id, allocated_amount')
                    .eq('business_id', businessId)
                    .eq('payment_id', existingPaymentId)
                    .order('id', { ascending: true })
                    .limit(pageSize);
                  if (lastId !== null) {
                    query = query.gt('id', lastId);
                  }
                  return await query;
                });
                if (oldAllocsErr) throw oldAllocsErr;

                oldAllocs.forEach((a) => {
                  existingAllocMap.set(
                    a.invoice_id,
                    (existingAllocMap.get(a.invoice_id) || 0) + Number(a.allocated_amount)
                  );
                });
              }

              const invoicesByLowerNum = new Map<string, InvoiceBalanceSnapshot>();
              const invoicesByLowerBillRef = new Map<string, InvoiceBalanceSnapshot | null>();
              if (customerId) {
                const { rows: custInvs, error: custInvsErr } = await fetchAllByKeyset<{
                  id: string;
                  invoice_number: string;
                  total_amount: number | string;
                  paid_amount: number | string;
                }>(async (lastId, pageSize) => {
                  let query = supabaseAdmin
                    .from('invoices')
                    .select('id, invoice_number, total_amount, paid_amount')
                    .eq('business_id', businessId)
                    .eq('customer_id', customerId)
                    .neq('status', 'cancelled')
                    .order('id', { ascending: true })
                    .limit(pageSize);
                  if (lastId !== null) {
                    query = query.gt('id', lastId);
                  }
                  return await query;
                });
                if (custInvsErr) throw custInvsErr;

                const invSnapById = new Map<string, InvoiceBalanceSnapshot>();
                (custInvs || []).forEach((inv) => {
                  invSnapById.set(inv.id, {
                    id: inv.id,
                    invoice_number: inv.invoice_number,
                    total_amount: Number(inv.total_amount),
                    paid_amount: Number(inv.paid_amount),
                    prior_payment_credit: existingAllocMap.get(inv.id) || 0,
                  });
                });

                const invoiceIdsWithBillRef = new Set<string>();
                if (invSnapById.size > 0) {
                  const { rows: invMappings, error: invMapErr } = await fetchAllByKeyset<{
                    id: string;
                    internal_record_id: string;
                    tally_bill_ref: string | null;
                  }>(async (lastId, pageSize) => {
                    let query = supabaseAdmin
                      .from('source_mappings')
                      .select('id, internal_record_id, tally_bill_ref')
                      .eq('business_id', businessId)
                      .eq('connection_id', connectionId)
                      .eq('external_company_id', companyId)
                      .eq('entity_type', 'invoice')
                      .order('id', { ascending: true })
                      .limit(pageSize);
                    if (lastId !== null) {
                      query = query.gt('id', lastId);
                    }
                    return await query;
                  });
                  if (invMapErr) throw invMapErr;

                  (invMappings || []).forEach((m) => {
                    const invSnap = invSnapById.get(String(m.internal_record_id));
                    if (!invSnap) return;
                    const rawBillRef = typeof m.tally_bill_ref === 'string' ? m.tally_bill_ref.trim() : '';
                    if (!rawBillRef) return;

                    invoiceIdsWithBillRef.add(invSnap.id);
                    const refKey = rawBillRef.toLowerCase();
                    if (invoicesByLowerBillRef.has(refKey)) {
                      const existingSnap = invoicesByLowerBillRef.get(refKey);
                      if (existingSnap && existingSnap.id !== invSnap.id) {
                        // Ambiguous tally_bill_ref across multiple invoices: fail closed.
                        invoicesByLowerBillRef.set(refKey, null);
                      }
                    } else {
                      invoicesByLowerBillRef.set(refKey, invSnap);
                    }
                  });
                }

                invSnapById.forEach((invSnap) => {
                  if (!invoiceIdsWithBillRef.has(invSnap.id)) {
                    invoicesByLowerNum.set(String(invSnap.invoice_number).trim().toLowerCase(), invSnap);
                  }
                });
              }

              return planReceiptAllocationResolution(
                rec.amount,
                rec.allocations || [],
                invoicesByLowerNum,
                invoicesByLowerBillRef
              );
            };

            if (payMap) {
              // Existing mapped receipt changed in Tally -> update atomically without duplicating!
              const plan = isCancelled
                ? {
                    resolved: [],
                    remainingToAllocate: 0,
                    skippedCount: 0,
                    skippedDetails: [],
                    validationErrors: [],
                  }
                : await resolveAllocs(payMap.internal_record_id);

              const diag = isCancelled
                ? null
                : classifyAllocationDiagnostics(plan);

              if (diag?.hasSevereErrors) {
                const safeDetails = buildSafeAllocationDetails(plan);
                const firstErr = sanitizeErrorMessage(
                  { message: plan.validationErrors[0] || '' },
                  'Receipt allocation validation failed'
                );
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: diag.recommendedIssueType || 'balance_mismatch',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt ${voucherNumber} allocation validation failed: ${firstErr}`,
                  expected_value: rec.amount,
                  actual_value: plan.remainingToAllocate,
                  details: safeDetails,
                });
                failed++;
                errors.push({
                  external_id: externalId,
                  message: firstErr,
                });
                continue;
              }

              const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('sync_update_tally_receipt', {
                p_payment_id: payMap.internal_record_id,
                p_business_id: businessId,
                p_customer_id: customerId,
                p_amount: rec.amount,
                p_payment_date: rec.payment_date,
                p_payment_method: rec.payment_method || 'Bank Transfer',
                p_transaction_reference: rec.transaction_reference || voucherNumber,
                p_notes: rec.notes || `Tally Receipt ${voucherNumber}`,
                p_is_cancelled: isCancelled,
                p_source_hash: sourceHash,
                p_allocations: plan.resolved,
                p_connection_id: connectionId,
                p_external_company_id: companyId,
              });

              if (rpcErr) throw rpcErr;

              const statusOut = (rpcRes as { status?: string; reason?: string } | null)?.status;
              if (statusOut === 'edited_conflict' || statusOut === 'allocation_conflict') {
                const safeReason = sanitizeErrorMessage(
                  { message: (rpcRes as { reason?: string } | null)?.reason || '' },
                  statusOut
                );
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: statusOut === 'edited_conflict' ? 'edited_conflict' : 'balance_mismatch',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt ${voucherNumber} update could not be applied automatically: ${safeReason}`,
                  expected_value: rec.amount,
                  details: { rpc_status: statusOut, reason: safeReason },
                });
                failed++;
                errors.push({
                  external_id: externalId,
                  message: safeReason,
                });
                continue;
              }

              if (statusOut === 'not_found') {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'missing_receipt',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt ${voucherNumber} could not be updated because mapped payment record was not found in RecoverFlow.`,
                  expected_value: rec.amount,
                  details: { rpc_status: 'not_found', mapped_payment_id: payMap.internal_record_id },
                });
                failed++;
                errors.push({
                  external_id: externalId,
                  message: 'Mapped payment record not found',
                });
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
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt voucher ${voucherNumber} was cancelled in TallyPrime; invoice allocations reversed and receipt preserved as cancelled.`,
                  expected_value: 0,
                  actual_value: rec.amount,
                });
              } else if (statusOut === 'updated') {
                if (diag?.hasUnmatchedBillRefs) {
                  hasUnresolvedAllocations = true;
                  const safeDetails = buildSafeAllocationDetails(plan);
                  const warnMsg = `Updated receipt ${voucherNumber} has ${plan.remainingToAllocate} unallocated and ${diag.unmatchedDetails.length} unmatched bill reference(s).`;
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'missing_bill_details',
                    entity_type: 'payment',
                    internal_record_id: payMap.internal_record_id,
                    external_id: externalId,
                    external_reference: voucherNumber,
                    description: warnMsg,
                    expected_value: rec.amount,
                    actual_value: plan.remainingToAllocate,
                    details: safeDetails,
                  });
                  warnings.push({ external_id: externalId, message: warnMsg });
                  await resolveOpenIssue(supabaseAdmin, businessId, 'balance_mismatch', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'duplicate_voucher', 'payment', externalId);
                } else if (plan.resolved.length === 0 || plan.remainingToAllocate > 0) {
                  await upsertOpenIssue(supabaseAdmin, {
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'unallocated_receipt',
                    entity_type: 'payment',
                    internal_record_id: payMap.internal_record_id,
                    external_id: externalId,
                    external_reference: voucherNumber,
                    description:
                      plan.resolved.length === 0
                        ? `Updated receipt ${voucherNumber} (${rec.amount}) has no matching bill-wise invoice references and remains unallocated.`
                        : `Updated receipt ${voucherNumber} was partially allocated with ${plan.remainingToAllocate} remaining unallocated.`,
                    expected_value: rec.amount,
                    actual_value: plan.remainingToAllocate,
                    details: buildSafeAllocationDetails(plan),
                  });
                  await resolveOpenIssue(supabaseAdmin, businessId, 'missing_bill_details', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'balance_mismatch', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'duplicate_voucher', 'payment', externalId);
                } else {
                  await resolveOpenIssue(supabaseAdmin, businessId, 'unallocated_receipt', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'missing_bill_details', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'balance_mismatch', 'payment', externalId);
                  await resolveOpenIssue(supabaseAdmin, businessId, 'duplicate_voucher', 'payment', externalId);
                }
              } else {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'balance_mismatch',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt ${voucherNumber} update returned unexpected synchronization status.`,
                  expected_value: rec.amount,
                  details: { rpc_status: typeof statusOut === 'string' ? statusOut.slice(0, 64) : 'unknown' },
                });
                failed++;
                errors.push({
                  external_id: externalId,
                  message: 'Unexpected receipt update status',
                });
                continue;
              }

              const hasRetryableMissingInvoice = Boolean(
                diag?.unmatchedDetails.some((d) => d.reason === 'invoice_not_found')
              );
              const mappedSourceHash = !isCancelled && hasRetryableMissingInvoice ? null : sourceHash;

              const { data: updatedPayMap, error: payMapUpdErr } = await supabaseAdmin
                .from('source_mappings')
                .update({ source_hash: mappedSourceHash, last_synced_at: new Date().toISOString() })
                .eq('id', payMap.id)
                .eq('business_id', businessId)
                .eq('connection_id', connectionId)
                .select('id')
                .maybeSingle();
              if (payMapUpdErr) throw payMapUpdErr;
              if (!updatedPayMap) throw new Error('Source mapping record not found');

              updated++;
            } else {
              // New receipt voucher
              const plan = await resolveAllocs();
              const diag = classifyAllocationDiagnostics(plan);

              if (diag.hasSevereErrors) {
                const safeDetails = buildSafeAllocationDetails(plan);
                const firstErr = sanitizeErrorMessage(
                  { message: plan.validationErrors[0] || '' },
                  'Receipt allocation validation failed'
                );
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: diag.recommendedIssueType || 'balance_mismatch',
                  entity_type: 'payment',
                  internal_record_id: null,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: `Receipt ${voucherNumber} allocation validation failed: ${firstErr}`,
                  expected_value: rec.amount,
                  actual_value: plan.remainingToAllocate,
                  details: safeDetails,
                });
                failed++;
                errors.push({
                  external_id: externalId,
                  message: firstErr,
                });
                continue;
              }

              const { data: paymentId, error: payErr } = await supabaseAdmin.rpc(
                'record_payment_with_allocations',
                {
                  p_business_id: businessId,
                  p_customer_id: customerId,
                  p_amount: rec.amount,
                  p_payment_date: rec.payment_date,
                  p_payment_method: rec.payment_method || 'Bank Transfer',
                  p_transaction_reference: rec.transaction_reference || voucherNumber,
                  p_notes: rec.notes || `Tally Receipt ${voucherNumber}`,
                  p_source: 'tally',
                  p_external_id: externalId,
                  p_import_batch_id: null,
                  p_source_hash: sourceHash,
                  p_allocations: plan.resolved,
                  p_connection_id: connectionId,
                  p_external_company_id: companyId,
                }
              );

              if (payErr || !paymentId) throw payErr || new Error('Payment RPC failed');

              const hasRetryableMissingInvoice = diag.unmatchedDetails.some(
                (d) => d.reason === 'invoice_not_found'
              );
              const mappedSourceHash = hasRetryableMissingInvoice ? null : sourceHash;

              const { error: payMapUpsertErr } = await supabaseAdmin.from('source_mappings').upsert(
                {
                  business_id: businessId,
                  connection_id: connectionId,
                  entity_type: 'payment',
                  external_company_id: companyId,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  internal_record_id: paymentId,
                  source_hash: mappedSourceHash,
                  last_synced_at: new Date().toISOString(),
                },
                {
                  onConflict: 'business_id,connection_id,external_company_id,entity_type,external_id',
                }
              );
              if (payMapUpsertErr) throw payMapUpsertErr;

              if (diag.hasUnmatchedBillRefs) {
                hasUnresolvedAllocations = true;
                const warnMsg = `Tally receipt ${voucherNumber} has ${plan.remainingToAllocate} unallocated and ${diag.unmatchedDetails.length} unmatched bill reference(s).`;
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'missing_bill_details',
                  entity_type: 'payment',
                  internal_record_id: paymentId,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description: warnMsg,
                  expected_value: rec.amount,
                  actual_value: plan.remainingToAllocate,
                  details: buildSafeAllocationDetails(plan),
                });
                warnings.push({ external_id: externalId, message: warnMsg });
              } else if (plan.resolved.length === 0 || plan.remainingToAllocate > 0) {
                await upsertOpenIssue(supabaseAdmin, {
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'unallocated_receipt',
                  entity_type: 'payment',
                  internal_record_id: paymentId,
                  external_id: externalId,
                  external_reference: voucherNumber,
                  description:
                    plan.resolved.length === 0
                      ? `Tally receipt ${voucherNumber} (${rec.amount}) had no matching bill-wise invoice reference and was recorded as unallocated.`
                      : `Tally receipt ${voucherNumber} was partially allocated with ${plan.remainingToAllocate} remaining unallocated.`,
                  expected_value: rec.amount,
                  actual_value: plan.remainingToAllocate,
                  details: buildSafeAllocationDetails(plan),
                });
              }

              created++;
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec?.external_id ? String(rec.external_id) : '',
              message: sanitizeErrorMessage(e, 'Receipt voucher sync failed'),
            });
          }
        }
      }

      if (syncLogId) {
        const { data: existingLog, error: logReadErr } = await supabaseAdmin
          .from('sync_logs')
          .select('records_processed, records_created, records_updated, records_failed, error_details')
          .eq('id', syncLogId)
          .eq('business_id', businessId)
          .eq('connection_id', connectionId)
          .maybeSingle();

        if (logReadErr) {
          return jsonResponse({ error: 'Failed to read sync run log' }, 500);
        }
        if (!existingLog) {
          return jsonResponse({ error: 'Sync run log not found' }, 404);
        }

        const prevErrs = Array.isArray(existingLog.error_details) ? existingLog.error_details : [];
        const { data: updatedLogRow, error: logUpdErr } = await supabaseAdmin
          .from('sync_logs')
          .update({
            records_processed: Number(existingLog.records_processed || 0) + processed,
            records_created: Number(existingLog.records_created || 0) + created,
            records_updated: Number(existingLog.records_updated || 0) + updated,
            records_failed: Number(existingLog.records_failed || 0) + failed,
            error_details: [...prevErrs, ...errors].slice(0, 200),
          })
          .eq('id', syncLogId)
          .eq('business_id', businessId)
          .eq('connection_id', connectionId)
          .select('id')
          .maybeSingle();

        if (logUpdErr) {
          return jsonResponse({ error: 'Failed to update sync run log' }, 500);
        }
        if (!updatedLogRow) {
          return jsonResponse({ error: 'Sync run log not found' }, 404);
        }
      }

      const syncTypeForRun = String(syncLogCheck.syncLog?.sync_type || 'incremental');
      const isFullReconciledVoucherBatch =
        (syncTypeForRun === 'initial' || syncTypeForRun === 'reconciliation') &&
        (entityType === 'sales_vouchers' || entityType === 'receipt_vouchers');

      if (
        body?.checkpoint &&
        failed === 0 &&
        deferred === 0 &&
        errors.length === 0 &&
        !hasUnresolvedAllocations &&
        !isFullReconciledVoucherBatch
      ) {
        const { error: ckptUpdErr } = await supabaseAdmin.from('sync_checkpoints').upsert(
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
        if (ckptUpdErr) {
          return jsonResponse({ error: 'Failed to save sync checkpoint' }, 500);
        }
      }

      return jsonResponse({
        ok: true,
        processed,
        created,
        updated,
        failed,
        deferred,
        errors,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    if (action === 'reconcile_missing') {
      const companyBinding = resolveBoundCompany(connection.external_company_id, body?.external_company_id);
      if ('errorResponse' in companyBinding) return companyBinding.errorResponse;
      const companyId = companyBinding.companyId;

      const syncLogCheck = await verifySyncLogOwnership(
        supabaseAdmin,
        body?.sync_log_id,
        businessId,
        connectionId
      );
      if (syncLogCheck.errorResponse) return syncLogCheck.errorResponse;
      const syncLogId = syncLogCheck.syncLogId;
      if (!syncLogId || !syncLogCheck.syncLog) {
        return jsonResponse({ error: 'sync_log_id is required for reconciliation' }, 400);
      }

      if (
        syncLogCheck.syncLog.sync_type !== 'initial' &&
        syncLogCheck.syncLog.sync_type !== 'reconciliation'
      ) {
        return jsonResponse(
          { error: 'Full-scan reconciliation is only permitted for initial or reconciliation runs' },
          409
        );
      }

      if (syncLogCheck.syncLog.status !== 'running') {
        return jsonResponse(
          { error: 'Sync run is not active for reconciliation' },
          409
        );
      }

      if (Number(syncLogCheck.syncLog.records_failed ?? 0) > 0) {
        return jsonResponse(
          { error: 'Reconciliation aborted because batches failed during this sync run' },
          409
        );
      }

      // Reject legacy single-entity calls so checkpoints can never be advanced for only one entity type.
      if (body?.entity_type !== undefined || body?.seen_external_ids !== undefined) {
        return jsonResponse(
          {
            error:
              'Single-entity reconciliation is unsupported; supply both seen_invoice_external_ids and seen_payment_external_ids',
          },
          400
        );
      }

      // Note: scan_complete and the seen_*_external_ids arrays originate from the trusted authenticated
      // Tally sync agent; this stateless Edge Function validates payload structure/bounds and processes
      // both entities server-side, but cannot independently prove full Tally ledger completeness.
      if (body?.scan_complete !== true) {
        return jsonResponse(
          { error: 'scan_complete must be true to execute missing-record reconciliation' },
          400
        );
      }

      if (
        !Array.isArray(body?.seen_invoice_external_ids) ||
        !Array.isArray(body?.seen_payment_external_ids)
      ) {
        return jsonResponse(
          { error: 'Both seen_invoice_external_ids and seen_payment_external_ids must be arrays' },
          400
        );
      }

      const combinedSeenCount =
        body.seen_invoice_external_ids.length + body.seen_payment_external_ids.length;
      if (combinedSeenCount > MAX_RECONCILE_SEEN_IDS) {
        return jsonResponse(
          { error: 'Combined seen external IDs exceed maximum allowed scan size' },
          413
        );
      }

      const parseSeenExternalIdSet = (rawList: unknown[], label: string): Set<string> | Response => {
        const result = new Set<string>();
        for (const rawId of rawList) {
          if (typeof rawId !== 'string') {
            return jsonResponse({ error: `${label} must contain only non-empty strings` }, 400);
          }
          const trimmed = rawId.trim();
          if (!trimmed || trimmed.length > MAX_EXTERNAL_ID_LENGTH) {
            return jsonResponse({ error: `${label} contains an empty or oversized id` }, 400);
          }
          result.add(trimmed);
        }
        return result;
      };

      const seenInvoiceOrErr = parseSeenExternalIdSet(
        body.seen_invoice_external_ids,
        'seen_invoice_external_ids'
      );
      if (seenInvoiceOrErr instanceof Response) return seenInvoiceOrErr;
      const seenInvoiceIds = seenInvoiceOrErr;

      const seenPaymentOrErr = parseSeenExternalIdSet(
        body.seen_payment_external_ids,
        'seen_payment_external_ids'
      );
      if (seenPaymentOrErr instanceof Response) return seenPaymentOrErr;
      const seenPaymentIds = seenPaymentOrErr;

      if (
        typeof body?.checkpoint !== 'string' ||
        !body.checkpoint.trim() ||
        body.checkpoint.trim().length > 64
      ) {
        return jsonResponse(
          { error: 'Valid checkpoint is required for combined reconciliation' },
          400
        );
      }
      const checkpointVal = body.checkpoint.trim();

      // Phase 1: Fetch ALL required pages for BOTH entities AND existing open issues BEFORE any mutations.
      // Any page-fetch failure aborts immediately with zero issue writes and zero checkpoint updates.
      const fetchEntityMappings = (targetEntityType: 'invoice' | 'payment') =>
        fetchAllByKeyset<{
          id: string;
          external_id: string;
          external_reference: string | null;
          internal_record_id: string | null;
        }>(async (lastId, pageSize) => {
          let query = supabaseAdmin
            .from('source_mappings')
            .select('id, external_id, external_reference, internal_record_id')
            .eq('business_id', businessId)
            .eq('connection_id', connectionId)
            .eq('external_company_id', companyId)
            .eq('entity_type', targetEntityType)
            .order('id', { ascending: true })
            .limit(pageSize);
          if (lastId !== null) {
            query = query.gt('id', lastId);
          }
          return await query;
        });

      const [invMappedRes, payMappedRes, openIssuesRes] = await Promise.all([
        fetchEntityMappings('invoice'),
        fetchEntityMappings('payment'),
        fetchAllByKeyset<{
          id: string;
          issue_type: string;
          entity_type: string;
          external_id: string;
        }>(async (lastId, pageSize) => {
          let query = supabaseAdmin
            .from('reconciliation_issues')
            .select('id, issue_type, entity_type, external_id')
            .eq('business_id', businessId)
            .eq('status', 'open')
            .in('issue_type', ['missing_invoice', 'missing_receipt'])
            .in('entity_type', ['invoice', 'payment'])
            .order('id', { ascending: true })
            .limit(pageSize);
          if (lastId !== null) {
            query = query.gt('id', lastId);
          }
          return await query;
        }),
      ]);

      if (invMappedRes.error || payMappedRes.error || openIssuesRes.error) {
        return jsonResponse({ error: 'Failed to load mapped records for reconciliation' }, 500);
      }

      const existingOpenByKey = new Map<string, string>();
      for (const issue of openIssuesRes.rows) {
        const extKey = String(issue.external_id || '').trim();
        if (!extKey) continue;
        const mapKey = `${issue.issue_type}::${issue.entity_type}::${extKey}`;
        if (!existingOpenByKey.has(mapKey)) {
          existingOpenByKey.set(mapKey, issue.id);
        }
      }

      interface PlannedIssueWrite {
        existingIssueId?: string;
        payload: {
          business_id: string;
          connection_id: string;
          sync_log_id: string;
          issue_type: 'missing_invoice' | 'missing_receipt';
          entity_type: 'invoice' | 'payment';
          internal_record_id: string | null;
          external_id: string;
          external_reference: string | null;
          description: string;
          details: Record<string, unknown>;
          status?: 'open';
        };
      }

      const planEntityReconciliation = (
        entityType: 'invoice' | 'payment',
        mappedRows: typeof invMappedRes.rows,
        seenIds: Set<string>
      ) => {
        const issueType: 'missing_invoice' | 'missing_receipt' =
          entityType === 'payment' ? 'missing_receipt' : 'missing_invoice';
        const seenKeysInScan = new Set<string>();
        const openWrites: PlannedIssueWrite[] = [];
        const resolveIds: string[] = [];

        for (const row of mappedRows) {
          const normalizedExternalId = String(row.external_id || '').trim();
          if (!normalizedExternalId) continue;

          const dedupKey = `${issueType}::${entityType}::${normalizedExternalId}`;
          if (seenKeysInScan.has(dedupKey)) continue;
          seenKeysInScan.add(dedupKey);

          const existingIssueId = existingOpenByKey.get(dedupKey);
          if (!seenIds.has(normalizedExternalId)) {
            openWrites.push({
              existingIssueId,
              payload: {
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: issueType,
                entity_type: entityType,
                internal_record_id: row.internal_record_id ?? null,
                external_id: row.external_id,
                external_reference: row.external_reference ?? null,
                description: `Previously synced Tally ${entityType} "${row.external_reference || row.external_id}" was not present in the latest full Tally scan. Record preserved for review.`,
                details: {},
                ...(existingIssueId ? {} : { status: 'open' as const }),
              },
            });
          } else if (existingIssueId) {
            resolveIds.push(existingIssueId);
          }
        }

        return { openWrites, resolveIds };
      };

      const invoicePlan = planEntityReconciliation('invoice', invMappedRes.rows, seenInvoiceIds);
      const paymentPlan = planEntityReconciliation('payment', payMappedRes.rows, seenPaymentIds);

      // Phase 2: Apply missing-issue upserts and resolutions across BOTH entities before advancing checkpoints.
      // Without a DB RPC transaction, a write failure mid-loop may leave earlier issue writes persisted,
      // but sync_checkpoints is never touched and retrying remains idempotent via existingOpenByKey.
      const applyEntityPlan = async (plan: {
        openWrites: PlannedIssueWrite[];
        resolveIds: string[];
      }) => {
        for (const writeOp of plan.openWrites) {
          if (writeOp.existingIssueId) {
            const { error: updErr } = await supabaseAdmin
              .from('reconciliation_issues')
              .update({
                sync_log_id: writeOp.payload.sync_log_id,
                internal_record_id: writeOp.payload.internal_record_id,
                external_reference: writeOp.payload.external_reference,
                description: writeOp.payload.description,
                details: writeOp.payload.details,
              })
              .eq('id', writeOp.existingIssueId)
              .eq('business_id', businessId);
            if (updErr) throw updErr;
          } else {
            const { error: insErr } = await supabaseAdmin
              .from('reconciliation_issues')
              .insert(writeOp.payload);
            if (insErr) throw insErr;
          }
        }

        if (plan.resolveIds.length > 0) {
          const resolvedAt = new Date().toISOString();
          const RESOLVE_CHUNK_SIZE = 200;
          for (let i = 0; i < plan.resolveIds.length; i += RESOLVE_CHUNK_SIZE) {
            const chunk = plan.resolveIds.slice(i, i + RESOLVE_CHUNK_SIZE);
            const { error: resErr } = await supabaseAdmin
              .from('reconciliation_issues')
              .update({ status: 'resolved', resolved_at: resolvedAt })
              .in('id', chunk)
              .eq('business_id', businessId)
              .eq('status', 'open');
            if (resErr) throw resErr;
          }
        }
      };

      try {
        await applyEntityPlan(invoicePlan);
        await applyEntityPlan(paymentPlan);
      } catch (e) {
        return jsonResponse(
          { error: sanitizeErrorMessage(e, 'Failed to update reconciliation issues') },
          500
        );
      }

      // Phase 3: Atomically upsert BOTH voucher checkpoints in one PostgreSQL statement only after
      // both invoice and payment reconciliation passes completed cleanly.
      const nowIso = new Date().toISOString();
      const { error: ckptBatchErr } = await supabaseAdmin.from('sync_checkpoints').upsert(
        [
          {
            business_id: businessId,
            connection_id: connectionId,
            entity_type: 'sales_vouchers',
            last_successful_checkpoint: checkpointVal,
            last_successful_run_id: syncLogId,
            updated_at: nowIso,
          },
          {
            business_id: businessId,
            connection_id: connectionId,
            entity_type: 'receipt_vouchers',
            last_successful_checkpoint: checkpointVal,
            last_successful_run_id: syncLogId,
            updated_at: nowIso,
          },
        ],
        { onConflict: 'business_id,connection_id,entity_type' }
      );
      if (ckptBatchErr) {
        return jsonResponse({ error: 'Failed to save sync checkpoints' }, 500);
      }

      return jsonResponse({
        ok: true,
        invoice_mapped_checked: invMappedRes.rows.length,
        invoice_missing_flagged: invoicePlan.openWrites.length,
        invoice_resolved_count: invoicePlan.resolveIds.length,
        payment_mapped_checked: payMappedRes.rows.length,
        payment_missing_flagged: paymentPlan.openWrites.length,
        payment_resolved_count: paymentPlan.resolveIds.length,
        missing_flagged: invoicePlan.openWrites.length + paymentPlan.openWrites.length,
        checkpoint: checkpointVal,
      });
    }

    if (action === 'reconcile_customer_balances') {
      const companyBinding = resolveBoundCompany(connection.external_company_id, body?.external_company_id);
      if ('errorResponse' in companyBinding) return companyBinding.errorResponse;
      const companyId = companyBinding.companyId;
      const records = Array.isArray(body?.records) ? body.records : null;
      if (!records || records.length > 500 || typeof body?.final_batch !== 'boolean' || (records.length === 0 && !body.final_batch)) {
        return jsonResponse({
          code: 'INVALID_REQUEST',
          error: 'records must contain at most 500 balances and final_batch must be boolean',
        }, 400);
      }

      const syncLogCheck = await verifySyncLogOwnership(
        supabaseAdmin,
        body?.sync_log_id,
        businessId,
        connectionId
      );
      if (syncLogCheck.errorResponse) return syncLogCheck.errorResponse;
      if (!syncLogCheck.syncLog || syncLogCheck.syncLog.status !== 'running') {
        return jsonResponse({
          code: 'SYNC_RUN_NOT_ACTIVE',
          error: 'Customer balances can only be reconciled during a running sync',
        }, 409);
      }
      if (Number(syncLogCheck.syncLog.records_failed || 0) > 0) {
        return jsonResponse({
          code: 'ENTITY_BATCH_FAILED',
          error: 'Customer balances cannot be reconciled after a failed entity batch',
        }, 409);
      }

      let processed = 0;
      let matched = 0;
      let mismatched = 0;
      let resolved = 0;
      let failed = 0;
      const errors: Array<{
        external_id: string;
        code: CustomerBalanceReconciliationErrorCode;
        message: string;
      }> = [];

      for (const rawRecord of records) {
        const externalId = typeof rawRecord?.external_id === 'string' ? rawRecord.external_id.trim() : '';
        const name = typeof rawRecord?.name === 'string' ? rawRecord.name.trim() : externalId;
        const closingBalance = rawRecord?.closing_balance;
        const closingDirection = rawRecord?.closing_direction;
        if (!externalId || typeof closingBalance !== 'number' || !Number.isFinite(closingBalance) || closingBalance < 0 || !['debit', 'credit'].includes(closingDirection)) {
          failed++;
          errors.push({
            external_id: externalId || '(missing)',
            code: 'INVALID_RECORD',
            message: 'Invalid customer closing-balance record',
          });
          continue;
        }

        processed++;
        try {
          const { data: expectedBalance, error: expectedErr } = await supabaseAdmin
            .from('sync_customer_balance_reconciliation_items')
            .select('internal_record_id, closing_balance, closing_direction')
            .eq('sync_log_id', syncLogCheck.syncLogId)
            .eq('business_id', businessId)
            .eq('connection_id', connectionId)
            .eq('external_company_id', companyId)
            .eq('external_id', externalId)
            .maybeSingle();
          if (expectedErr) throw expectedErr;
          if (!expectedBalance) {
            throw new CustomerBalanceReconciliationError(
              'BALANCE_NOT_REGISTERED',
              'Customer balance was not registered by the ledger batch'
            );
          }
          if (
            typeof expectedBalance.internal_record_id !== 'string' ||
            roundCurrency(Number(expectedBalance.closing_balance)) !== roundCurrency(closingBalance) ||
            expectedBalance.closing_direction !== closingDirection
          ) {
            throw new CustomerBalanceReconciliationError(
              'BALANCE_RECORD_MISMATCH',
              'Customer balance does not match the successful ledger batch'
            );
          }

          const { data: mapping, error: mappingErr } = await supabaseAdmin
            .from('source_mappings')
            .select('internal_record_id')
            .eq('business_id', businessId)
            .eq('connection_id', connectionId)
            .eq('external_company_id', companyId)
            .eq('entity_type', 'customer')
            .eq('external_id', externalId)
            .maybeSingle();
          if (mappingErr) throw mappingErr;
          if (!mapping?.internal_record_id) {
            throw new CustomerBalanceReconciliationError(
              'CUSTOMER_MAPPING_MISSING',
              'Customer source mapping is missing for this Tally company'
            );
          }

          const customerId = String(mapping.internal_record_id);
          if (customerId !== expectedBalance.internal_record_id) {
            throw new CustomerBalanceReconciliationError(
              'CUSTOMER_MAPPING_CHANGED',
              'Customer source mapping changed after the ledger batch'
            );
          }
          const { data: customer, error: customerErr } = await supabaseAdmin
            .from('customers')
            .select('id, name')
            .eq('id', customerId)
            .eq('business_id', businessId)
            .maybeSingle();
          if (customerErr) throw customerErr;
          if (!customer) {
            throw new CustomerBalanceReconciliationError(
              'CUSTOMER_NOT_FOUND',
              'Mapped customer record not found'
            );
          }

          const [custInvsRes, unallocPaysRes, opRowsRes] = await Promise.all([
            supabaseAdmin
              .from('invoices')
              .select('total_amount, paid_amount')
              .eq('business_id', businessId)
              .eq('customer_id', customerId)
              .neq('status', 'cancelled'),
            supabaseAdmin
              .from('payments')
              .select('unallocated_amount')
              .eq('business_id', businessId)
              .eq('customer_id', customerId)
              .eq('is_cancelled', false)
              .gt('unallocated_amount', 0),
            supabaseAdmin
              .from('customer_opening_balances')
              .select('amount, direction')
              .eq('business_id', businessId)
              .eq('customer_id', customerId),
          ]);
          if (custInvsRes.error) throw custInvsRes.error;
          if (unallocPaysRes.error) throw unallocPaysRes.error;
          if (opRowsRes.error) throw opRowsRes.error;

          const opNet = (opRowsRes.data || []).reduce(
            (sum, row) => sum + (row.direction === 'debit' ? Number(row.amount) : -Number(row.amount)),
            0
          );
          const invoiceNet = (custInvsRes.data || []).reduce(
            (sum, invoice) => sum + Math.max(0, Number(invoice.total_amount) - Number(invoice.paid_amount)),
            0
          );
          const unallocatedNet = (unallocPaysRes.data || []).reduce(
            (sum, payment) => sum + Number(payment.unallocated_amount || 0),
            0
          );
          const recoverFlowSigned = roundCurrency(opNet + invoiceNet - unallocatedNet);
          const tallySigned = closingDirection === 'credit' ? -closingBalance : closingBalance;

          if (Math.abs(recoverFlowSigned - tallySigned) > 1) {
            mismatched++;
            await upsertOpenIssue(supabaseAdmin, {
              business_id: businessId,
              connection_id: connectionId,
              sync_log_id: syncLogCheck.syncLogId,
              issue_type: 'balance_mismatch',
              entity_type: 'customer',
              internal_record_id: customerId,
              external_id: externalId,
              external_reference: name || customer.name,
              description: `Customer "${name || customer.name}" balance differs between TallyPrime (${tallySigned}) and RecoverFlow (${recoverFlowSigned}).`,
              expected_value: tallySigned,
              actual_value: recoverFlowSigned,
              details: { external_company_id: companyId, reconciliation_phase: 'post_voucher_batches' },
            });
          } else {
            await resolveOpenIssue(
              supabaseAdmin,
              businessId,
              'balance_mismatch',
              'customer',
              externalId,
              connectionId,
              { internalRecordId: customerId, externalCompanyId: companyId }
            );
            resolved++;
            matched++;
          }

          const { error: itemUpdateErr } = await supabaseAdmin
            .from('sync_customer_balance_reconciliation_items')
            .update({ reconciled_at: new Date().toISOString() })
            .eq('sync_log_id', syncLogCheck.syncLogId)
            .eq('business_id', businessId)
            .eq('connection_id', connectionId)
            .eq('external_company_id', companyId)
            .eq('external_id', externalId)
            .eq('internal_record_id', customerId);
          if (itemUpdateErr) throw itemUpdateErr;
        } catch (error) {
          failed++;
          errors.push({
            external_id: externalId,
            code: error instanceof CustomerBalanceReconciliationError
              ? error.code
              : 'TRANSIENT_PROCESSING_ERROR',
            message: sanitizeErrorMessage(error, 'Customer balance reconciliation failed'),
          });
        }
      }

      let reconciliationCompleted = false;
      if (body.final_batch === true && failed === 0) {
        const { data: pendingItems, error: pendingItemsErr } = await supabaseAdmin
          .from('sync_customer_balance_reconciliation_items')
          .select('external_id')
          .eq('sync_log_id', syncLogCheck.syncLogId)
          .eq('business_id', businessId)
          .eq('connection_id', connectionId)
          .eq('external_company_id', companyId)
          .is('reconciled_at', null)
          .limit(1);
        if (pendingItemsErr) {
          failed++;
          errors.push({
            external_id: '(finalize)',
            code: 'TRANSIENT_FINALIZATION_ERROR',
            message: sanitizeErrorMessage(pendingItemsErr, 'Unable to verify reconciliation completeness'),
          });
        } else if (pendingItems?.length) {
          failed++;
          errors.push({
            external_id: '(finalize)',
            code: 'RECONCILIATION_INCOMPLETE',
            message: 'Customer balance reconciliation is incomplete',
          });
        } else {
          const { data: completedLog, error: completeLogErr } = await supabaseAdmin
            .from('sync_logs')
            .update({ customer_balance_reconciliation_status: 'completed' })
            .eq('id', syncLogCheck.syncLogId)
            .eq('business_id', businessId)
            .eq('connection_id', connectionId)
            .eq('status', 'running')
            .eq('records_failed', 0)
            .select('id')
            .maybeSingle();
          if (completeLogErr || !completedLog) {
            failed++;
            errors.push({
              external_id: '(finalize)',
              code: completeLogErr ? 'TRANSIENT_FINALIZATION_ERROR' : 'SYNC_RUN_NOT_ACTIVE',
              message: completeLogErr
                ? sanitizeErrorMessage(completeLogErr, 'Unable to finalize customer balance reconciliation')
                : 'Sync run is no longer active',
            });
          } else {
            reconciliationCompleted = true;
          }
        }
      }

      return jsonResponse({
        ok: failed === 0 && (body.final_batch !== true || reconciliationCompleted),
        processed,
        matched,
        mismatched,
        resolved,
        failed,
        errors,
        reconciliation_completed: body.final_batch === true && reconciliationCompleted,
      });
    }

    if (action === 'complete_run') {
      const ALLOWED_COMPLETE_STATUSES = new Set(['completed', 'partial', 'failed']);

      const syncLogId = typeof body?.sync_log_id === 'string' ? body.sync_log_id.trim() : '';
      if (!syncLogId) {
        return jsonResponse({ error: 'sync_log_id is required' }, 400);
      }

      const rawStatus = body?.status === undefined ? 'completed' : body.status;
      const status = typeof rawStatus === 'string' ? rawStatus.trim() : '';

      if (!ALLOWED_COMPLETE_STATUSES.has(status)) {
        return jsonResponse({ error: 'Unsupported sync run status' }, 400);
      }

      const { data: completeData, error: completeErr } = await supabaseAdmin.rpc('sync_complete_run', {
        p_business_id: businessId,
        p_connection_id: connectionId,
        p_sync_log_id: syncLogId,
        p_status: status,
      });

      if (completeErr) {
        return jsonResponse({ error: sanitizeErrorMessage(completeErr, 'Failed to complete sync run') }, 500);
      }

      const completeRes = (completeData || {}) as Record<string, unknown>;
      if (completeRes.status === 'not_found') {
        return jsonResponse({ error: 'Sync run log not found' }, 404);
      }
      if (completeRes.status === 'conflict') {
        return jsonResponse(
          {
            error: 'Sync run is already in a conflicting terminal state',
            existing_status: completeRes.existing_status,
          },
          409
        );
      }
      if (completeRes.status === 'reconciliation_incomplete') {
        return jsonResponse(
          { error: 'Sync run cannot complete because entity batches or customer balance reconciliation are incomplete' },
          409
        );
      }
      if (completeRes.status !== 'ok' || typeof completeRes.connection_status !== 'string') {
        return jsonResponse({ error: 'Unexpected sync completion response' }, 500);
      }

      return jsonResponse({ ok: true, connection_status: completeRes.connection_status });
    }

    return jsonResponse({ error: `Unsupported action: ${action}` }, 400);
  } catch (err) {
    console.error('tally-sync unexpected error:', err instanceof Error ? err.name : 'UnknownError');
    return jsonResponse({ error: 'Unexpected sync error' }, 500);
  }
});
