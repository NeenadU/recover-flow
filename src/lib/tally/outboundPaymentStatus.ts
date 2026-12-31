import type {
  IntegrationConnection,
  Payment,
  TallyConnectionStatus,
  TallyOutboundOperationStatus,
  TallyOutboundOperationSummary,
} from '../../types/database';

export interface ActiveTallyConnectionRef {
  id: string;
  provider: string;
  status: TallyConnectionStatus;
  external_company_id: string | null;
}

const OUTBOUND_READY_CONNECTION_STATUSES: ReadonlySet<TallyConnectionStatus> = new Set([
  'connected',
  'syncing',
  'sync_failed',
  'reconciliation_required',
]);

export interface OutboundStatusPresentation {
  status: TallyOutboundOperationStatus;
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

/**
 * Mirrors Migration 013 enqueue_tally_outbound_payment connection selection:
 * prefers provider = 'tallyprime' over 'tally', then lowest id.
 * Does NOT skip an unusable first-selected connection to pick a different one.
 */
export function selectRelevantTallyConnection(
  connections: Array<Pick<IntegrationConnection, 'id' | 'provider' | 'status' | 'external_company_id'>>,
): ActiveTallyConnectionRef | null {
  const tallyConns = connections.filter((c) => c.provider === 'tally' || c.provider === 'tallyprime');
  if (tallyConns.length === 0) return null;

  const sorted = [...tallyConns].sort((a, b) => {
    const aRank = a.provider === 'tallyprime' ? 0 : 1;
    const bRank = b.provider === 'tallyprime' ? 0 : 1;
    if (aRank !== bRank) return aRank - bRank;
    return a.id.localeCompare(b.id);
  });

  return sorted[0];
}

/**
 * Mirrors Migration 013 enqueue_tally_outbound_payment readiness checks on the
 * selected connection: status must be active and external_company_id non-empty.
 */
export function isTallyConnectionOutboundReady(
  connection: ActiveTallyConnectionRef | null | undefined,
): boolean {
  if (!connection) return false;
  if (!OUTBOUND_READY_CONNECTION_STATUSES.has(connection.status)) return false;
  return Boolean(connection.external_company_id && connection.external_company_id.trim().length > 0);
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
 * Selects one authoritative outbound operation per payment_id.
 *
 * When activeConnection is provided:
 * - Only considers operations belonging to activeConnection.id.
 * - If activeConnection.external_company_id is bound, prefers operations matching that exact
 *   external_company_id over older operations for other companies on the same connection.
 * - Within the same scope, selects the most recent operation by updated_at/created_at
 *   (never letting an older succeeded operation override a newer pending/failed one).
 *
 * When activeConnection is null/undefined, selects the most recent operation per payment_id.
 */
export function selectAuthoritativeOutboundOperations(
  rows: TallyOutboundOperationSummary[],
  activeConnection?: ActiveTallyConnectionRef | null,
): Record<string, TallyOutboundOperationSummary> {
  const selected: Record<string, TallyOutboundOperationSummary> = {};
  const boundCompany = activeConnection?.external_company_id?.trim() || null;

  for (const row of rows) {
    if (!row || !row.payment_id) continue;

    if (activeConnection && row.connection_id !== activeConnection.id) {
      continue;
    }

    const existing = selected[row.payment_id];
    if (!existing) {
      selected[row.payment_id] = row;
      continue;
    }

    if (boundCompany) {
      const rowMatchesCompany = row.external_company_id.trim() === boundCompany;
      const existingMatchesCompany = existing.external_company_id.trim() === boundCompany;
      if (rowMatchesCompany && !existingMatchesCompany) {
        selected[row.payment_id] = row;
        continue;
      }
      if (!rowMatchesCompany && existingMatchesCompany) {
        continue;
      }
    }

    if (isNewerOperation(row, existing)) {
      selected[row.payment_id] = row;
    }
  }

  return selected;
}

/**
 * Maps a persisted backend outbound operation to a non-technical UI label and tone.
 * Never claims success unless persisted backend status === 'succeeded'.
 */
export function getOutboundStatusPresentation(
  operation: TallyOutboundOperationSummary,
): OutboundStatusPresentation {
  const voucherNumber = operation.tally_voucher_number?.trim() || null;

  switch (operation.status) {
    case 'pending':
      return {
        status: 'pending',
        label: 'Queued',
        detail: null,
        tone: 'neutral',
        tooltip: 'Queued to sync with TallyPrime',
      };
    case 'claimed':
      return {
        status: 'claimed',
        label: 'Syncing',
        detail: null,
        tone: 'info',
        tooltip: 'Tally agent is processing this receipt',
      };
    case 'verifying':
      return {
        status: 'verifying',
        label: 'Verifying in Tally',
        detail: null,
        tone: 'info',
        tooltip: 'Verifying receipt voucher in TallyPrime',
      };
    case 'succeeded':
      return {
        status: 'succeeded',
        label: 'Synced to Tally',
        detail: voucherNumber ? `Voucher #${voucherNumber}` : null,
        tone: 'success',
        tooltip: voucherNumber
          ? `Synced and verified in TallyPrime (Receipt Voucher #${voucherNumber})`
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
        tooltip: 'Tally sync failed and requires review',
      };
    case 'cancelled':
      return {
        status: 'cancelled',
        label: 'Sync cancelled',
        detail: null,
        tone: 'neutral',
        tooltip: 'Outbound Tally sync was cancelled before export',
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

export interface PushToTallyEligibilityParams {
  payment: Pick<Payment, 'id' | 'business_id' | 'source' | 'is_cancelled' | 'amount' | 'unallocated_amount' | 'allocations'>;
  currentBusinessId: string | undefined;
  outboundEntitled: boolean;
  outboundStatusLoading: boolean;
  outboundStatusError: string | null;
  activeConnection: ActiveTallyConnectionRef | null | undefined;
  operation: TallyOutboundOperationSummary | undefined;
}

/**
 * Determines whether the "Push to Tally" action can be shown safely.
 * Fails closed while outbound statuses are loading, when the status query failed,
 * when no ready Tally connection/company exists, or when any persisted outbound
 * operation already exists for the payment.
 */
export function canShowPushToTally({
  payment,
  currentBusinessId,
  outboundEntitled,
  outboundStatusLoading,
  outboundStatusError,
  activeConnection,
  operation,
}: PushToTallyEligibilityParams): boolean {
  if (!outboundEntitled || !currentBusinessId) return false;
  if (outboundStatusLoading || outboundStatusError !== null) return false;
  if (!isTallyConnectionOutboundReady(activeConnection)) return false;
  if (operation) return false;
  if (payment.business_id !== currentBusinessId) return false;
  const source = (payment.source || '').toLowerCase();
  if (!['manual', 'excel', 'csv'].includes(source)) return false;
  if (payment.is_cancelled) return false;
  if (Number(payment.amount) <= 0) return false;
  if (Number(payment.unallocated_amount ?? 0) !== 0) return false;
  if (!payment.allocations || payment.allocations.length === 0) return false;
  return true;
}
