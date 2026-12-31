import type {
  Customer,
  TallyCustomerSourceMappingSummary,
  TallyOutboundOperationStatus,
  TallyOutboundOperationSummary,
} from '../../types/database';
import {
  type ActiveTallyConnectionRef,
  isTallyConnectionOutboundReady,
} from './outboundPaymentStatus.ts';

export interface OutboundCustomerStatusPresentation {
  status: TallyOutboundOperationStatus | 'mapped';
  label: string;
  detail: string | null;
  tone: 'success' | 'info' | 'warning' | 'error' | 'neutral';
  tooltip: string;
}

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
 * Selects one authoritative outbound customer operation per customer_id,
 * scoped to activeConnection.id and preferring matching external_company_id.
 */
export function selectAuthoritativeOutboundCustomerOperations(
  rows: TallyOutboundOperationSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyOutboundOperationSummary> {
  const selected: Record<string, TallyOutboundOperationSummary> = {};
  const boundCompany = activeConnection?.external_company_id?.trim() || null;

  for (const row of rows) {
    if (!row || !row.customer_id) continue;
    if (row.operation_type !== 'create_customer_ledger') continue;
    if (activeConnection && row.connection_id !== activeConnection.id) continue;

    const existing = selected[row.customer_id];
    if (!existing) {
      selected[row.customer_id] = row;
      continue;
    }

    if (boundCompany) {
      const rowMatchesCompany = row.external_company_id.trim() === boundCompany;
      const existingMatchesCompany = existing.external_company_id.trim() === boundCompany;
      if (rowMatchesCompany && !existingMatchesCompany) {
        selected[row.customer_id] = row;
        continue;
      }
      if (!rowMatchesCompany && existingMatchesCompany) {
        continue;
      }
    }

    if (isNewerOperation(row, existing)) {
      selected[row.customer_id] = row;
    }
  }

  return selected;
}

/**
 * Indexes customer source_mappings for the selected Tally connection and bound company.
 */
export function selectCustomerSourceMappings(
  rows: TallyCustomerSourceMappingSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyCustomerSourceMappingSummary> {
  const selected: Record<string, TallyCustomerSourceMappingSummary> = {};
  if (!activeConnection) return selected;
  const boundCompany = activeConnection.external_company_id?.trim() || null;

  for (const row of rows) {
    if (!row || !row.internal_record_id) continue;
    if (row.connection_id !== activeConnection.id) continue;
    if (boundCompany && row.external_company_id.trim() !== boundCompany) continue;
    selected[row.internal_record_id] = row;
  }

  return selected;
}

export function getOutboundCustomerStatusPresentation(
  operation: TallyOutboundOperationSummary | undefined,
  mapping: TallyCustomerSourceMappingSummary | undefined,
): OutboundCustomerStatusPresentation | null {
  if (!operation) {
    if (!mapping) return null;
    const ledgerName = mapping.external_reference?.trim() || null;
    return {
      status: 'mapped',
      label: 'Linked in Tally',
      detail: ledgerName,
      tone: 'success',
      tooltip: ledgerName
        ? `Linked to TallyPrime ledger "${ledgerName}"`
        : 'Linked to a TallyPrime customer ledger',
    };
  }

  const ledgerName =
    operation.tally_ledger_name?.trim() ||
    mapping?.external_reference?.trim() ||
    null;

  switch (operation.status) {
    case 'pending':
      return {
        status: 'pending',
        label: 'Queued',
        detail: null,
        tone: 'neutral',
        tooltip: 'Queued to create ledger in TallyPrime',
      };
    case 'claimed':
      return {
        status: 'claimed',
        label: 'Syncing',
        detail: null,
        tone: 'info',
        tooltip: 'Tally agent is creating this customer ledger',
      };
    case 'verifying':
      return {
        status: 'verifying',
        label: 'Verifying in Tally',
        detail: null,
        tone: 'info',
        tooltip: 'Verifying customer ledger in TallyPrime',
      };
    case 'succeeded':
      return {
        status: 'succeeded',
        label: 'Synced to Tally',
        detail: ledgerName,
        tone: 'success',
        tooltip: ledgerName
          ? `Synced and verified in TallyPrime (Ledger "${ledgerName}")`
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
        tooltip: 'Tally customer sync failed and requires review',
      };
    case 'cancelled':
      return {
        status: 'cancelled',
        label: 'Sync cancelled',
        detail: null,
        tone: 'neutral',
        tooltip: 'Outbound Tally customer sync was cancelled',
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

export interface PushCustomerToTallyEligibilityParams {
  customer: Pick<Customer, 'id' | 'business_id' | 'name' | 'phone' | 'is_active'>;
  currentBusinessId: string | undefined;
  outboundEntitled: boolean;
  outboundStatusLoading: boolean;
  outboundStatusError: string | null;
  activeConnection: ActiveTallyConnectionRef | null | undefined;
  operation: TallyOutboundOperationSummary | undefined;
  mapping: TallyCustomerSourceMappingSummary | undefined;
}

export function canShowPushCustomerToTally({
  customer,
  currentBusinessId,
  outboundEntitled,
  outboundStatusLoading,
  outboundStatusError,
  activeConnection,
  operation,
  mapping,
}: PushCustomerToTallyEligibilityParams): boolean {
  if (!outboundEntitled || !currentBusinessId) return false;
  if (outboundStatusLoading || outboundStatusError !== null) return false;
  if (!isTallyConnectionOutboundReady(activeConnection)) return false;
  if (operation || mapping) return false;
  if (customer.business_id !== currentBusinessId) return false;
  if (customer.is_active === false) return false;
  if (!customer.name || !customer.name.trim()) return false;
  if (!customer.phone || !customer.phone.trim()) return false;
  return true;
}
