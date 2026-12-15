export interface FieldConflictCandidate {
  field_name: string;
  previous_value: string | null;
  incoming_value: string | null;
}

export interface MergeFieldsResult {
  updates: Record<string, unknown>;
  nextFieldSources: Record<string, string>;
  conflicts: FieldConflictCandidate[];
}

function normalizeCompare(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

/**
 * Computes field-level updates while protecting manually edited or RecoverFlow-owned fields.
 * Never overwrites protected fields; emits pending conflict candidates instead.
 */
export function mergeProtectedFields(
  existingRecord: Record<string, unknown>,
  incomingFields: Record<string, unknown>,
  fieldList: string[],
  recordSource: string
): MergeFieldsResult {
  const existingSources =
    existingRecord.field_sources && typeof existingRecord.field_sources === 'object'
      ? { ...(existingRecord.field_sources as Record<string, string>) }
      : {};
  const manualList = Array.isArray(existingRecord.manually_edited_fields)
    ? (existingRecord.manually_edited_fields as string[])
    : [];

  const updates: Record<string, unknown> = {};
  const conflicts: FieldConflictCandidate[] = [];

  for (const field of fieldList) {
    if (!(field in incomingFields)) continue;

    const currentRaw = existingRecord[field];
    const incomingRaw = incomingFields[field];
    const currentNorm = normalizeCompare(currentRaw);
    const incomingNorm = normalizeCompare(incomingRaw);

    const fieldSource = existingSources[field];
    const isProtected =
      manualList.includes(field) ||
      fieldSource === 'manual' ||
      (recordSource !== 'tally' && currentNorm !== '');

    if (isProtected) {
      if (incomingNorm !== '' && incomingNorm !== currentNorm) {
        conflicts.push({
          field_name: field,
          previous_value: currentNorm || null,
          incoming_value: incomingNorm || null,
        });
      }
      continue;
    }

    // Do not erase an existing Tally value with an empty incoming value unless explicitly cleared
    if (incomingNorm === '' && currentNorm !== '' && field === 'phone') {
      continue;
    }

    if (incomingNorm !== currentNorm) {
      updates[field] = incomingRaw ?? null;
    }
    existingSources[field] = 'tally';
  }

  return {
    updates,
    nextFieldSources: existingSources,
    conflicts,
  };
}

export interface OpeningBalanceRecord {
  id?: string;
  amount: number;
  direction: 'debit' | 'credit';
  source: string;
  manually_edited_after_sync?: boolean;
}

export function reconcileOpeningBalanceDecision(
  existingOp: OpeningBalanceRecord | null,
  incomingAmount: number,
  incomingDirection: 'debit' | 'credit'
): 'insert' | 'update' | 'conflict' | 'noop' {
  const amt = Math.round(Math.abs(incomingAmount) * 100) / 100;
  if (!existingOp) {
    return amt > 0 ? 'insert' : 'noop';
  }

  const changed = Number(existingOp.amount) !== amt || existingOp.direction !== incomingDirection;
  if (!changed) return 'noop';

  if (existingOp.source !== 'tally' || existingOp.manually_edited_after_sync) {
    return 'conflict';
  }
  return 'update';
}

export interface ReceiptAllocInput {
  invoice_number?: string | null;
  amount: number;
  external_allocation_id?: string | null;
}

export interface InvoiceBalanceSnapshot {
  id: string;
  invoice_number: string;
  total_amount: number;
  paid_amount: number;
  prior_payment_credit?: number;
}

export function planReceiptAllocationResolution(
  receiptAmount: number,
  allocations: ReceiptAllocInput[],
  invoicesByLowerNum: Map<string, InvoiceBalanceSnapshot>
): {
  resolved: Array<{ invoice_id: string; amount: number; external_allocation_id: string | null }>;
  remainingToAllocate: number;
  skippedCount: number;
} {
  const resolved: Array<{ invoice_id: string; amount: number; external_allocation_id: string | null }> = [];
  let remainingToAllocate = Math.round(receiptAmount * 100) / 100;
  let skippedCount = 0;

  // Track cumulative remaining per invoice within the same receipt's allocation list
  const invoiceRemaining = new Map<string, number>();
  invoicesByLowerNum.forEach((inv) => {
    const rem = Math.round(
      (Number(inv.total_amount) - Number(inv.paid_amount) + Number(inv.prior_payment_credit || 0)) * 100
    ) / 100;
    invoiceRemaining.set(inv.id, Math.max(0, rem));
  });

  for (const alloc of allocations) {
    if (!alloc.invoice_number) continue;
    const inv = invoicesByLowerNum.get(alloc.invoice_number.trim().toLowerCase());
    if (!inv) {
      skippedCount++;
      continue;
    }

    const rem = invoiceRemaining.get(inv.id) ?? 0;
    const allocAmt = Math.round(Number(alloc.amount) * 100) / 100;
    if (allocAmt > 0 && allocAmt <= rem && allocAmt <= remainingToAllocate) {
      resolved.push({
        invoice_id: inv.id,
        amount: allocAmt,
        external_allocation_id: alloc.external_allocation_id || null,
      });
      invoiceRemaining.set(inv.id, Math.round((rem - allocAmt) * 100) / 100);
      remainingToAllocate = Math.round((remainingToAllocate - allocAmt) * 100) / 100;
    } else {
      skippedCount++;
    }
  }

  return { resolved, remainingToAllocate, skippedCount };
}

export function deriveInvoiceStatusFromDueDate(params: {
  totalAmount: number;
  paidAmount: number;
  dueDate: string | null;
  dueDateStatus: 'actual' | 'estimated' | 'missing';
  isCancelled?: boolean;
  todayStr?: string;
}): string {
  if (params.isCancelled) return 'cancelled';
  if (params.paidAmount >= params.totalAmount && params.totalAmount > 0) return 'paid';

  const today = params.todayStr || new Date().toISOString().split('T')[0];
  if (params.dueDate && params.dueDateStatus !== 'missing' && params.dueDate < today) {
    return 'overdue';
  }
  if (params.paidAmount > 0) return 'partially_paid';
  return 'unpaid';
}
