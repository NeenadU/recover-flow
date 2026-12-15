export type DueDateStatus = 'actual' | 'estimated' | 'missing' | 'unknown';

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

    // Never erase an existing Tally value with an empty incoming value unless explicitly cleared
    // (applies to phone and due_date so incomplete extractions do not wipe reliable data)
    if (incomingNorm === '' && currentNorm !== '' && (field === 'phone' || field === 'due_date')) {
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

export interface DueDateReconcileInput {
  existingDueDate: string | null;
  existingStatus: DueDateStatus;
  existingSource: string;
  isManuallyProtected: boolean;
  incomingDueDate: string | null;
  incomingStatus: 'actual' | 'estimated' | 'missing';
  incomingSource: string;
  explicitRemoval?: boolean;
}

export interface DueDateReconcileResult {
  dueDate: string | null;
  dueDateStatus: DueDateStatus;
  dueDateSource: string;
  changed: boolean;
  conflict: FieldConflictCandidate | null;
  reconciliationNote: string | null;
  preservedReliableDate: boolean;
}

/**
 * Reconciles invoice due dates with provenance preservation:
 * - Never lets an incomplete extraction ('missing') erase an existing reliable ('actual'/'estimated') due date.
 * - Never lets an 'estimated' credit-period date downgrade an 'actual' bill-wise due date.
 * - Flags explicit source removals vs incomplete extractions via reconciliationNote.
 */
export function reconcileInvoiceDueDate(input: DueDateReconcileInput): DueDateReconcileResult {
  const existingDate = normalizeCompare(input.existingDueDate) || null;
  const incomingDate = normalizeCompare(input.incomingDueDate) || null;

  if (input.isManuallyProtected) {
    const conflict =
      incomingDate && incomingDate !== existingDate
        ? {
            field_name: 'due_date',
            previous_value: existingDate,
            incoming_value: incomingDate,
          }
        : null;
    const note =
      !incomingDate && input.explicitRemoval && existingDate
        ? 'Tally removed bill-wise due date while manual due date exists in RecoverFlow; manual date preserved.'
        : null;
    return {
      dueDate: existingDate,
      dueDateStatus: input.existingStatus,
      dueDateSource: input.existingSource,
      changed: false,
      conflict,
      reconciliationNote: note,
      preservedReliableDate: false,
    };
  }

  const hasReliableExisting =
    Boolean(existingDate) && (input.existingStatus === 'actual' || input.existingStatus === 'estimated');

  // Case 1: Incoming missing/empty due date
  if (!incomingDate || input.incomingStatus === 'missing') {
    if (input.explicitRemoval && hasReliableExisting) {
      return {
        dueDate: null,
        dueDateStatus: 'missing',
        dueDateSource: 'missing',
        changed: true,
        conflict: null,
        reconciliationNote: `Tally explicitly cleared the prior due date (${existingDate}). Marked missing for review and excluded from overdue ageing.`,
        preservedReliableDate: false,
      };
    }

    if (hasReliableExisting) {
      return {
        dueDate: existingDate,
        dueDateStatus: input.existingStatus,
        dueDateSource: input.existingSource,
        changed: false,
        conflict: null,
        reconciliationNote: `Incoming Tally extraction had no due date; preserved existing ${input.existingStatus} due date (${existingDate}). Review if bill terms were removed in Tally.`,
        preservedReliableDate: true,
      };
    }

    const nextStatus: DueDateStatus = existingDate ? 'unknown' : 'missing';
    const nextSource = existingDate ? input.existingSource || 'unknown' : 'missing';
    return {
      dueDate: existingDate,
      dueDateStatus: nextStatus,
      dueDateSource: nextSource,
      changed: input.existingStatus !== nextStatus,
      conflict: null,
      reconciliationNote: 'Voucher has no verified bill due date in Tally; excluded from overdue ageing.',
      preservedReliableDate: false,
    };
  }

  // Case 2: Incoming estimated credit-period due date
  if (input.incomingStatus === 'estimated') {
    if (existingDate && input.existingStatus === 'actual') {
      const note =
        incomingDate !== existingDate
          ? `Tally extraction provided only estimated due date (${incomingDate}); preserved existing actual bill-wise due date (${existingDate}).`
          : null;
      return {
        dueDate: existingDate,
        dueDateStatus: 'actual',
        dueDateSource: input.existingSource,
        changed: false,
        conflict: null,
        reconciliationNote: note,
        preservedReliableDate: true,
      };
    }

    const changed =
      incomingDate !== existingDate ||
      input.existingStatus !== 'estimated' ||
      input.existingSource !== input.incomingSource;
    return {
      dueDate: incomingDate,
      dueDateStatus: 'estimated',
      dueDateSource: input.incomingSource || 'tally_credit_period',
      changed,
      conflict: null,
      reconciliationNote: null,
      preservedReliableDate: false,
    };
  }

  // Case 3: Incoming actual bill-wise due date (upgrades unknown/missing/estimated)
  const changed =
    incomingDate !== existingDate ||
    input.existingStatus !== 'actual' ||
    input.existingSource !== input.incomingSource;
  return {
    dueDate: incomingDate,
    dueDateStatus: 'actual',
    dueDateSource: input.incomingSource || 'tally_bill',
    changed,
    conflict: null,
    reconciliationNote: null,
    preservedReliableDate: false,
  };
}

export function shouldSuppressResolvedConflict(
  latestResolved: {
    status?: string | null;
    previous_value?: string | null;
    incoming_value?: string | null;
  } | null,
  previousValue: string | null,
  incomingValue: string | null
): boolean {
  if (!latestResolved) return false;
  if (latestResolved.status !== 'kept_manual' && latestResolved.status !== 'dismissed') {
    return false;
  }
  return (
    normalizeCompare(latestResolved.previous_value) === normalizeCompare(previousValue) &&
    normalizeCompare(latestResolved.incoming_value) === normalizeCompare(incomingValue)
  );
}

export interface OpeningBalanceRecord {
  id?: string;
  amount: number;
  direction: 'debit' | 'credit';
  effective_date?: string | null;
  source: string;
  manually_edited_after_sync?: boolean;
}

export function reconcileOpeningBalanceDecision(
  existingOp: OpeningBalanceRecord | null,
  incomingAmount: number,
  incomingDirection: 'debit' | 'credit',
  incomingDate?: string | null
): 'insert' | 'update' | 'conflict' | 'noop' {
  const amt = Math.round(Math.abs(incomingAmount) * 100) / 100;
  if (!existingOp) {
    return amt > 0 ? 'insert' : 'noop';
  }

  const dateChanged =
    Boolean(incomingDate) &&
    Boolean(existingOp.effective_date) &&
    normalizeCompare(existingOp.effective_date) !== normalizeCompare(incomingDate);

  const changed =
    Number(existingOp.amount) !== amt ||
    existingOp.direction !== incomingDirection ||
    dateChanged;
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
  dueDateStatus: DueDateStatus;
  isCancelled?: boolean;
  todayStr?: string;
}): string {
  if (params.isCancelled) return 'cancelled';
  if (params.paidAmount >= params.totalAmount && params.totalAmount > 0) return 'paid';

  const today = params.todayStr || new Date().toISOString().split('T')[0];
  if (
    params.dueDate &&
    params.dueDateStatus !== 'missing' &&
    params.dueDateStatus !== 'unknown' &&
    params.dueDate < today
  ) {
    return 'overdue';
  }
  if (params.paidAmount > 0) return 'partially_paid';
  return 'unpaid';
}
