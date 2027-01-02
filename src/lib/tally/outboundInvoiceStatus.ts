import type {
  Invoice,
  TallyCustomerSourceMappingSummary,
  TallyInvoiceSourceMappingSummary,
  TallyOutboundEntitlementStatus,
  TallyOutboundOperationStatus,
  TallyOutboundOperationSummary,
  TallySalesLedgerMapping,
} from '../../types/database';
import {
  type ActiveTallyConnectionRef,
  isTallyConnectionOutboundReady,
} from './outboundPaymentStatus.ts';

export interface OutboundInvoiceStatusPresentation {
  status: TallyOutboundOperationStatus | 'mapped' | 'not_synced';
  label: string;
  detail: string | null;
  tone: 'success' | 'info' | 'warning' | 'error' | 'neutral';
  tooltip: string;
}

const WRITE_ELIGIBLE_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'admin',
  'member',
]);

function getTimestampMs(row: TallyOutboundOperationSummary): number {
  const raw = row.updated_at || row.created_at;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNewerOperation(
  candidate: TallyOutboundOperationSummary,
  current: TallyOutboundOperationSummary,
): boolean {
  const candidateMs = getTimestampMs(candidate);
  const currentMs = getTimestampMs(current);
  if (candidateMs !== currentMs) return candidateMs > currentMs;
  return candidate.id.localeCompare(current.id) > 0;
}

/**
 * Evaluates server-returned Sales Voucher export availability.
 * Never infers Sales readiness from receipt/customer `enabled` alone.
 */
export function isSalesVoucherOutboundAvailable(
  entitlement: TallyOutboundEntitlementStatus | null | undefined,
): boolean {
  if (!entitlement) return false;
  if (entitlement.enabled !== true) return false;
  if (entitlement.sales_voucher_export_enabled !== true) return false;
  if (entitlement.has_compatible_sales_agent !== true) return false;
  return true;
}

/**
 * Evaluates server-returned Sales Voucher cancellation availability.
 * Never infers cancellation readiness from sales_voucher_export_enabled or receipt/customer enabled.
 */
export function isSalesVoucherCancelAvailable(
  entitlement: TallyOutboundEntitlementStatus | null | undefined,
): boolean {
  if (!entitlement) return false;
  if (entitlement.enabled !== true) return false;
  if (entitlement.sales_voucher_cancel_enabled !== true) return false;
  if (entitlement.has_compatible_sales_cancel_agent !== true) return false;
  return true;
}

export function isOutboundInvoiceOperationUnresolved(
  operation: TallyOutboundOperationSummary | undefined,
): boolean {
  if (!operation) return false;
  return (
    operation.status === 'pending' ||
    operation.status === 'claimed' ||
    operation.status === 'verifying' ||
    operation.status === 'retryable_failed' ||
    operation.status === 'dead_letter'
  );
}

/**
 * Selects one authoritative outbound Sales Voucher operation per invoice_id,
 * scoped to activeConnection.id and matching external_company_id when bound.
 */
export function selectAuthoritativeOutboundInvoiceOperations(
  rows: TallyOutboundOperationSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyOutboundOperationSummary> {
  return selectAuthoritativeOperationsByType(rows, 'create_sales_voucher', activeConnection);
}

export function selectAuthoritativeOutboundSalesCancelOperations(
  rows: TallyOutboundOperationSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyOutboundOperationSummary> {
  return selectAuthoritativeOperationsByType(rows, 'cancel_sales_voucher', activeConnection);
}

function selectAuthoritativeOperationsByType(
  rows: TallyOutboundOperationSummary[],
  operationType: 'create_sales_voucher' | 'cancel_sales_voucher',
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyOutboundOperationSummary> {
  const selected: Record<string, TallyOutboundOperationSummary> = {};
  if (!activeConnection) return selected;
  const boundCompany = activeConnection.external_company_id?.trim() || null;

  for (const row of rows) {
    if (!row || !row.invoice_id) continue;
    if (row.operation_type !== operationType) continue;
    if (row.connection_id !== activeConnection.id) continue;
    if (boundCompany && row.external_company_id.trim() !== boundCompany) continue;

    const existing = selected[row.invoice_id];
    if (!existing || isNewerOperation(row, existing)) {
      selected[row.invoice_id] = row;
    }
  }

  return selected;
}

/**
 * Indexes invoice source_mappings for the selected Tally connection and bound company.
 */
export function selectInvoiceSourceMappings(
  rows: TallyInvoiceSourceMappingSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyInvoiceSourceMappingSummary> {
  const selected: Record<string, TallyInvoiceSourceMappingSummary> = {};
  if (!activeConnection) return selected;
  const boundCompany = activeConnection.external_company_id?.trim() || null;
  if (!boundCompany) return selected;

  for (const row of rows) {
    if (!row || !row.internal_record_id) continue;
    if (row.connection_id !== activeConnection.id) continue;
    if (row.external_company_id.trim() !== boundCompany) continue;
    selected[row.internal_record_id] = row;
  }

  return selected;
}

/**
 * Selects the default Sales ledger mapping scoped to the active connection and bound company.
 */
export function selectSalesLedgerMapping(
  rows: TallySalesLedgerMapping[],
  activeConnection?: ActiveTallyConnectionRef | null,
): TallySalesLedgerMapping | null {
  if (!activeConnection) return null;
  const boundCompany = activeConnection.external_company_id?.trim() || null;
  if (!boundCompany) return null;

  for (const row of rows) {
    if (!row) continue;
    if (row.connection_id !== activeConnection.id) continue;
    if (row.external_company_id.trim() !== boundCompany) continue;
    if (!row.tally_ledger_name || !row.tally_ledger_name.trim()) continue;
    return row;
  }

  return null;
}

export function getOutboundInvoiceStatusPresentation(
  operation: TallyOutboundOperationSummary | undefined,
  mapping: TallyInvoiceSourceMappingSummary | undefined,
  showNotSynced = false,
  cancelOperation?: TallyOutboundOperationSummary | undefined,
): OutboundInvoiceStatusPresentation | null {
  if (cancelOperation && cancelOperation.status !== 'cancelled') {
    const voucherNumber =
      cancelOperation.tally_voucher_number?.trim() ||
      operation?.tally_voucher_number?.trim() ||
      mapping?.external_reference?.trim() ||
      null;

    switch (cancelOperation.status) {
      case 'pending':
        return {
          status: 'pending',
          label: 'Cancellation queued',
          detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
          tone: 'warning',
          tooltip: 'Queued to cancel Sales Voucher in TallyPrime',
        };
      case 'claimed':
      case 'verifying':
        return {
          status: cancelOperation.status,
          label: 'Cancelling in Tally',
          detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
          tone: 'info',
          tooltip: 'Tally agent is cancelling and verifying this Sales Voucher',
        };
      case 'retryable_failed':
        return {
          status: 'retryable_failed',
          label: 'Cancel retry required',
          detail: null,
          tone: 'warning',
          tooltip: 'Temporary Tally cancellation issue; agent will verify and retry safely',
        };
      case 'dead_letter':
        return {
          status: 'dead_letter',
          label: 'Cancel needs review',
          detail: null,
          tone: 'error',
          tooltip: 'Tally Sales Voucher cancellation failed and requires review',
        };
      case 'succeeded':
        return {
          status: 'succeeded',
          label: voucherNumber ? `Cancelled in Tally — #${voucherNumber}` : 'Cancelled in Tally',
          detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
          tone: 'neutral',
          tooltip: voucherNumber
            ? `Sales Voucher #${voucherNumber} cancelled and verified in TallyPrime`
            : 'Sales Voucher cancelled and verified in TallyPrime',
        };
      default:
        break;
    }
  }

  if (!operation) {
    if (mapping) {
      const voucherNumber = mapping.external_reference?.trim() || null;
      return {
        status: 'mapped',
        label: voucherNumber ? `Synced to Tally — #${voucherNumber}` : 'Linked in Tally',
        detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
        tone: 'success',
        tooltip: voucherNumber
          ? `Linked to TallyPrime Sales Voucher #${voucherNumber}`
          : 'Linked to a TallyPrime Sales Voucher',
      };
    }
    if (!showNotSynced) return null;
    return {
      status: 'not_synced',
      label: 'Not synced',
      detail: null,
      tone: 'neutral',
      tooltip: 'Invoice has not been exported to TallyPrime',
    };
  }

  const voucherNumber =
    operation.tally_voucher_number?.trim() ||
    mapping?.external_reference?.trim() ||
    null;

  switch (operation.status) {
    case 'pending':
      return {
        status: 'pending',
        label: 'Queued',
        detail: null,
        tone: 'neutral',
        tooltip: 'Queued to create Sales Voucher in TallyPrime',
      };
    case 'claimed':
      return {
        status: 'claimed',
        label: 'Syncing',
        detail: null,
        tone: 'info',
        tooltip: 'Tally agent is creating this Sales Voucher',
      };
    case 'verifying':
      return {
        status: 'verifying',
        label: 'Verifying',
        detail: null,
        tone: 'info',
        tooltip: 'Verifying Sales Voucher in TallyPrime',
      };
    case 'succeeded':
      return {
        status: 'succeeded',
        label: voucherNumber ? `Synced to Tally — #${voucherNumber}` : 'Synced to Tally',
        detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
        tone: 'success',
        tooltip: voucherNumber
          ? `Synced and verified in TallyPrime (Sales Voucher #${voucherNumber})`
          : 'Synced and verified in TallyPrime',
      };
    case 'retryable_failed':
      return {
        status: 'retryable_failed',
        label: 'Retry required',
        detail: null,
        tone: 'warning',
        tooltip: 'Temporary Tally sync issue; agent will retry automatically',
      };
    case 'dead_letter':
      return {
        status: 'dead_letter',
        label: 'Needs review',
        detail: null,
        tone: 'error',
        tooltip: 'Tally Sales Voucher sync failed and requires review',
      };
    case 'cancelled':
      return {
        status: 'cancelled',
        label: 'Sync cancelled',
        detail: null,
        tone: 'neutral',
        tooltip: 'Outbound Tally Sales Voucher sync was cancelled',
      };
    default:
      return {
        status: operation.status,
        label: 'Status unknown',
        detail: null,
        tone: 'neutral',
        tooltip: 'Unrecognized outbound sync status',
      };
  }
}

export interface PushInvoiceToTallyEligibilityParams {
  invoice: Pick<
    Invoice,
    | 'id'
    | 'business_id'
    | 'customer_id'
    | 'invoice_number'
    | 'source'
    | 'status'
    | 'tally_cancelled'
    | 'subtotal'
    | 'discount'
    | 'tax_amount'
    | 'total_amount'
    | 'paid_amount'
    | 'items'
  >;
  currentBusinessId: string | undefined;
  currentRole: string | null | undefined;
  salesExportEnabled: boolean;
  outboundStatusLoading: boolean;
  outboundStatusError: string | null;
  activeConnection: ActiveTallyConnectionRef | null | undefined;
  salesLedgerMapping: TallySalesLedgerMapping | null | undefined;
  customerMapping: TallyCustomerSourceMappingSummary | undefined;
  operation: TallyOutboundOperationSummary | undefined;
  mapping: TallyInvoiceSourceMappingSummary | undefined;
}

/**
 * Mirrors Migration 020 build_tally_outbound_invoice_snapshot & enqueue_tally_outbound_invoice
 * eligibility rules. Fails closed whenever Sales availability is disabled/unknown, loading,
 * errored, unmapped, unauthorized, or any operation/source mapping already exists.
 */
export function canShowPushInvoiceToTally({
  invoice,
  currentBusinessId,
  currentRole,
  salesExportEnabled,
  outboundStatusLoading,
  outboundStatusError,
  activeConnection,
  salesLedgerMapping,
  customerMapping,
  operation,
  mapping,
}: PushInvoiceToTallyEligibilityParams): boolean {
  if (!salesExportEnabled || !currentBusinessId) return false;
  if (!currentRole || !WRITE_ELIGIBLE_ROLES.has(currentRole)) return false;
  if (outboundStatusLoading || outboundStatusError !== null) return false;
  if (!isTallyConnectionOutboundReady(activeConnection)) return false;
  if (!salesLedgerMapping || !salesLedgerMapping.tally_ledger_name?.trim()) return false;
  if (!customerMapping || !customerMapping.external_id?.trim()) return false;
  if (operation || mapping) return false;
  if (invoice.business_id !== currentBusinessId) return false;
  if ((invoice.source || '').toLowerCase() !== 'manual') return false;
  if (invoice.status !== 'unpaid' && invoice.status !== 'overdue') return false;
  if (invoice.tally_cancelled) return false;
  if (!invoice.invoice_number || !invoice.invoice_number.trim()) return false;
  if (Number(invoice.paid_amount || 0) !== 0) return false;
  if (Number(invoice.total_amount || 0) <= 0) return false;
  if (Number(invoice.tax_amount || 0) !== 0) return false;
  if (Number(invoice.discount || 0) !== 0) return false;

  if (Array.isArray(invoice.items)) {
    if (invoice.items.length > 1) return false;
    if (invoice.items.length === 1 && Number(invoice.items[0]?.tax_rate || 0) !== 0) {
      return false;
    }
  }

  return true;
}

export interface CancelInvoiceInTallyEligibilityParams {
  invoice: Pick<
    Invoice,
    | 'id'
    | 'business_id'
    | 'source'
    | 'status'
    | 'tally_cancelled'
    | 'paid_amount'
  >;
  currentBusinessId: string | undefined;
  currentRole: string | null | undefined;
  salesCancelEnabled: boolean;
  outboundStatusLoading: boolean;
  outboundStatusError: string | null;
  activeConnection: ActiveTallyConnectionRef | null | undefined;
  exportOperation: TallyOutboundOperationSummary | undefined;
  cancelOperation: TallyOutboundOperationSummary | undefined;
  mapping: TallyInvoiceSourceMappingSummary | undefined;
}

/**
 * Mirrors Migration 022 enqueue_tally_outbound_sales_cancellation eligibility rules.
 * Requires verified exported manual unpaid invoice with zero paid_amount, active connection,
 * and no unresolved export/cancellation operation.
 */
export function canShowCancelInvoiceInTally({
  invoice,
  currentBusinessId,
  currentRole,
  salesCancelEnabled,
  outboundStatusLoading,
  outboundStatusError,
  activeConnection,
  exportOperation,
  cancelOperation,
  mapping,
}: CancelInvoiceInTallyEligibilityParams): boolean {
  if (!salesCancelEnabled || !currentBusinessId) return false;
  if (!currentRole || !WRITE_ELIGIBLE_ROLES.has(currentRole)) return false;
  if (outboundStatusLoading || outboundStatusError !== null) return false;
  if (!isTallyConnectionOutboundReady(activeConnection)) return false;
  if (invoice.business_id !== currentBusinessId) return false;
  if ((invoice.source || '').toLowerCase() !== 'manual') return false;
  if (invoice.status !== 'unpaid' && invoice.status !== 'overdue') return false;
  if (invoice.tally_cancelled) return false;
  if (Number(invoice.paid_amount || 0) !== 0) return false;
  if (!exportOperation || exportOperation.status !== 'succeeded') return false;
  if (!mapping || !mapping.external_id?.trim()) return false;
  if (isOutboundInvoiceOperationUnresolved(exportOperation)) return false;
  if (cancelOperation && (isOutboundInvoiceOperationUnresolved(cancelOperation) || cancelOperation.status === 'succeeded')) {
    return false;
  }

  return true;
}
