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

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

const NON_CLEARABLE_REQUIRED_FIELDS = new Set<string>([
  'id',
  'business_id',
  'name',
  'phone',
  'customer_id',
  'invoice_number',
  'invoice_date',
  'subtotal',
  'discount',
  'tax_amount',
  'total_amount',
  'paid_amount',
  'status',
  'amount',
  'effective_date',
  'direction',
  'source',
]);

export function normalizeValidYmdDate(value: unknown, fieldName = 'date'): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid calendar date for ${fieldName}: "${raw}" (expected YYYY-MM-DD)`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date for ${fieldName}: "${raw}"`);
  }

  return raw;
}

export function getBusinessLocalDateStr(
  businessTimeZone?: string,
  referenceNow: Date = new Date()
): string {
  const tz = (businessTimeZone ?? 'Asia/Kolkata').trim();
  if (!tz) {
    throw new Error('Invalid business timezone: empty string');
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    throw new Error(`Invalid business timezone: "${tz}"`);
  }

  const parts = formatter.formatToParts(referenceNow);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) {
    throw new Error(`Unable to format date for business timezone: "${tz}"`);
  }
  return `${year}-${month}-${day}`;
}

export interface MergeProtectedFieldsOptions {
  explicitClearFields?: string[];
}

/**
 * Computes field-level updates while protecting manually edited or RecoverFlow-owned fields.
 * Never overwrites protected fields; emits pending conflict candidates instead.
 * Never allows empty/null incoming values to erase reliable existing fields unless explicitly requested via validated clearing options.
 */
export function mergeProtectedFields(
  existingRecord: Record<string, unknown>,
  incomingFields: Record<string, unknown>,
  fieldList: string[],
  recordSource: string,
  options?: MergeProtectedFieldsOptions
): MergeFieldsResult {
  const explicitClearSet = new Set<string>();
  if (options?.explicitClearFields !== undefined) {
    if (!Array.isArray(options.explicitClearFields)) {
      throw new Error('explicitClearFields must be an array of field names');
    }
    for (const rawField of options.explicitClearFields) {
      const cleaned = typeof rawField === 'string' ? rawField.trim() : '';
      if (!cleaned) {
        throw new Error('explicitClearFields cannot contain empty field names');
      }
      if (NON_CLEARABLE_REQUIRED_FIELDS.has(cleaned)) {
        throw new Error(`Cannot clear required identity or financial field "${cleaned}"`);
      }
      explicitClearSet.add(cleaned);
    }
  }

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

    // Never erase an existing reliable field with an empty incoming value unless explicitly cleared
    if (incomingNorm === '' && currentNorm !== '') {
      if (explicitClearSet.has(field)) {
        updates[field] = null;
        existingSources[field] = 'tally';
      }
      continue;
    }

    if (incomingNorm !== currentNorm) {
      updates[field] = incomingRaw ?? null;
    }
    if (incomingNorm !== '' || currentNorm !== '') {
      existingSources[field] = 'tally';
    }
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
  const existingDate = normalizeValidYmdDate(input.existingDueDate, 'existingDueDate');
  const incomingDate = normalizeValidYmdDate(input.incomingDueDate, 'incomingDueDate');

  if (input.isManuallyProtected) {
    const conflict =
      incomingDate && input.incomingStatus !== 'missing' && incomingDate !== existingDate
        ? {
            field_name: 'due_date',
            previous_value: existingDate,
            incoming_value: incomingDate,
          }
        : null;
    const note =
      input.explicitRemoval && incomingDate
        ? `Contradictory Tally due-date update ignored (explicitRemoval=true with incomingDueDate ${incomingDate}); manual due date preserved.`
        : !incomingDate && input.explicitRemoval && existingDate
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

  // Contradictory explicitRemoval combined with a non-null incoming date must never clear or overwrite
  if (input.explicitRemoval && incomingDate) {
    return {
      dueDate: existingDate,
      dueDateStatus: input.existingStatus,
      dueDateSource: input.existingSource,
      changed: false,
      conflict: null,
      reconciliationNote: `Contradictory Tally due-date update rejected: explicitRemoval was set while incomingDueDate (${incomingDate}) was also provided. Preserved existing state for review.`,
      preservedReliableDate: hasReliableExisting,
    };
  }

  // Case 1: Incoming missing/empty due date (or incoming status explicitly marked missing)
  if (!incomingDate || input.incomingStatus === 'missing') {
    const hasContradictoryDate = Boolean(incomingDate && input.incomingStatus === 'missing');

    if (input.explicitRemoval && !incomingDate && hasReliableExisting) {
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
        reconciliationNote: hasContradictoryDate
          ? `Contradictory Tally extraction supplied date (${incomingDate}) with missing status; ignored and preserved existing ${input.existingStatus} due date (${existingDate}).`
          : `Incoming Tally extraction had no due date; preserved existing ${input.existingStatus} due date (${existingDate}). Review if bill terms were removed in Tally.`,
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
      reconciliationNote: hasContradictoryDate
        ? `Contradictory Tally extraction supplied date (${incomingDate}) with missing status; ignored and excluded from overdue ageing.`
        : 'Voucher has no verified bill due date in Tally; excluded from overdue ageing.',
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
  if (typeof incomingAmount !== 'number' || !Number.isFinite(incomingAmount) || incomingAmount < 0) {
    throw new Error(`Invalid opening balance amount: ${incomingAmount}`);
  }
  if (incomingDirection !== 'debit' && incomingDirection !== 'credit') {
    throw new Error(`Invalid opening balance direction: ${String(incomingDirection)}`);
  }

  const amt = roundCurrency(incomingAmount);
  const normIncomingDate = normalizeValidYmdDate(incomingDate, 'incomingDate');

  if (!existingOp) {
    return amt > 0 ? 'insert' : 'noop';
  }

  const existingRawAmt = Number(existingOp.amount);
  if (!Number.isFinite(existingRawAmt) || existingRawAmt < 0) {
    throw new Error(`Invalid existing opening balance amount: ${existingOp.amount}`);
  }
  const existingAmt = roundCurrency(existingRawAmt);
  const normExistingDate = normalizeValidYmdDate(existingOp.effective_date, 'existingOp.effective_date');

  // Detect changes when an effective_date is newly supplied for a null/empty existing date
  // or differs from the existing date, while never erasing a valid existing date on null incomingDate.
  const dateChanged = Boolean(normIncomingDate) && normExistingDate !== normIncomingDate;

  const changed =
    existingAmt !== amt ||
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

export type SkippedAllocationReason =
  | 'duplicate_external_allocation_id'
  | 'missing_invoice_number'
  | 'invoice_not_found'
  | 'invalid_allocation_amount'
  | 'exceeds_invoice_remaining_balance'
  | 'exceeds_receipt_remaining_amount';

export interface SkippedAllocationDetail {
  invoice_number: string | null;
  amount: number;
  external_allocation_id: string | null;
  reason: SkippedAllocationReason;
  message: string;
}

export function planReceiptAllocationResolution(
  receiptAmount: number,
  allocations: ReceiptAllocInput[],
  invoicesByLowerNum: Map<string, InvoiceBalanceSnapshot>,
  invoicesByLowerBillRef?: Map<string, InvoiceBalanceSnapshot | null>
): {
  resolved: Array<{ invoice_id: string; amount: number; external_allocation_id: string | null }>;
  remainingToAllocate: number;
  skippedCount: number;
  skippedDetails: SkippedAllocationDetail[];
  validationErrors: string[];
} {
  if (typeof receiptAmount !== 'number' || !Number.isFinite(receiptAmount) || receiptAmount <= 0) {
    throw new Error(`Invalid receipt amount: ${receiptAmount}`);
  }
  if (!Array.isArray(allocations)) {
    throw new Error('Allocations must be an array');
  }

  const resolved: Array<{ invoice_id: string; amount: number; external_allocation_id: string | null }> = [];
  let remainingToAllocate = roundCurrency(receiptAmount);
  let skippedCount = 0;
  const skippedDetails: SkippedAllocationDetail[] = [];
  const validationErrors: string[] = [];
  const seenExternalAllocIds = new Set<string>();

  const recordSkip = (
    invoiceNum: string | null,
    amount: number,
    externalAllocId: string | null,
    reason: SkippedAllocationReason,
    message: string
  ) => {
    skippedCount++;
    skippedDetails.push({
      invoice_number: invoiceNum,
      amount,
      external_allocation_id: externalAllocId,
      reason,
      message,
    });
    validationErrors.push(message);
  };

  // Validate invoice snapshots strictly and track cumulative remaining per invoice
  const invoiceRemaining = new Map<string, number>();
  const registerInvoiceSnapshot = (inv: InvoiceBalanceSnapshot) => {
    if (invoiceRemaining.has(inv.id)) {
      return;
    }
    const totalAmt = Number(inv.total_amount);
    const paidAmt = Number(inv.paid_amount);
    const priorCredit = Number(inv.prior_payment_credit ?? 0);

    if (
      !Number.isFinite(totalAmt) ||
      !Number.isFinite(paidAmt) ||
      !Number.isFinite(priorCredit) ||
      totalAmt < 0 ||
      paidAmt < 0 ||
      priorCredit < 0
    ) {
      throw new Error(
        `Invalid invoice balance snapshot for ${inv.invoice_number}: total=${inv.total_amount}, paid=${inv.paid_amount}, priorCredit=${inv.prior_payment_credit ?? 0}`
      );
    }

    const totalRounded = roundCurrency(totalAmt);
    const paidRounded = roundCurrency(paidAmt);
    const creditRounded = roundCurrency(priorCredit);

    if (paidRounded > totalRounded) {
      throw new Error(
        `Invalid invoice balance snapshot for ${inv.invoice_number}: paid_amount (${paidRounded}) exceeds total_amount (${totalRounded})`
      );
    }
    if (creditRounded > paidRounded) {
      throw new Error(
        `Invalid invoice balance snapshot for ${inv.invoice_number}: prior_payment_credit (${creditRounded}) exceeds paid_amount (${paidRounded})`
      );
    }

    const rem = roundCurrency(totalRounded - paidRounded + creditRounded);
    invoiceRemaining.set(inv.id, rem);
  };

  invoicesByLowerNum.forEach((inv) => registerInvoiceSnapshot(inv));
  invoicesByLowerBillRef?.forEach((inv) => {
    if (inv) {
      registerInvoiceSnapshot(inv);
    }
  });

  for (const alloc of allocations) {
    const rawInvNum = alloc.invoice_number !== null && alloc.invoice_number !== undefined
      ? String(alloc.invoice_number).trim()
      : '';
    const extAllocId = alloc.external_allocation_id !== null && alloc.external_allocation_id !== undefined
      ? String(alloc.external_allocation_id).trim() || null
      : null;

    if (!rawInvNum) {
      recordSkip(
        null,
        alloc.amount,
        extAllocId,
        'missing_invoice_number',
        'Skipped allocation entry with missing invoice_number'
      );
      continue;
    }

    const lookupKey = rawInvNum.toLowerCase();
    let inv: InvoiceBalanceSnapshot | undefined;
    if (invoicesByLowerBillRef && invoicesByLowerBillRef.has(lookupKey)) {
      const matchedByBillRef = invoicesByLowerBillRef.get(lookupKey);
      if (!matchedByBillRef) {
        recordSkip(
          rawInvNum,
          alloc.amount,
          extAllocId,
          'invoice_not_found',
          `Skipped allocation for ambiguous Tally bill reference "${rawInvNum}"`
        );
        continue;
      }
      inv = matchedByBillRef;
    } else {
      inv = invoicesByLowerNum.get(lookupKey);
    }

    if (!inv) {
      recordSkip(
        rawInvNum,
        alloc.amount,
        extAllocId,
        'invoice_not_found',
        `Skipped allocation for unknown or cancelled invoice "${rawInvNum}"`
      );
      continue;
    }

    const rawAllocAmt = Number(alloc.amount);
    if (!Number.isFinite(rawAllocAmt) || roundCurrency(rawAllocAmt) <= 0) {
      recordSkip(
        rawInvNum,
        alloc.amount,
        extAllocId,
        'invalid_allocation_amount',
        `Skipped allocation for invoice "${rawInvNum}" with invalid amount: ${alloc.amount}`
      );
      continue;
    }

    const allocAmt = roundCurrency(rawAllocAmt);

    if (extAllocId) {
      if (seenExternalAllocIds.has(extAllocId)) {
        recordSkip(
          rawInvNum,
          allocAmt,
          extAllocId,
          'duplicate_external_allocation_id',
          `Skipped duplicate external_allocation_id "${extAllocId}"`
        );
        continue;
      }
      seenExternalAllocIds.add(extAllocId);
    }

    const rem = invoiceRemaining.get(inv.id) ?? 0;

    if (allocAmt > rem) {
      recordSkip(
        rawInvNum,
        allocAmt,
        extAllocId,
        'exceeds_invoice_remaining_balance',
        `Skipped allocation (${allocAmt}) exceeding remaining balance (${rem}) on invoice "${rawInvNum}"`
      );
      continue;
    }

    if (allocAmt > remainingToAllocate) {
      recordSkip(
        rawInvNum,
        allocAmt,
        extAllocId,
        'exceeds_receipt_remaining_amount',
        `Skipped allocation (${allocAmt}) exceeding remaining receipt amount (${remainingToAllocate}) for invoice "${rawInvNum}"`
      );
      continue;
    }

    resolved.push({
      invoice_id: inv.id,
      amount: allocAmt,
      external_allocation_id: extAllocId,
    });
    invoiceRemaining.set(inv.id, roundCurrency(rem - allocAmt));
    remainingToAllocate = roundCurrency(remainingToAllocate - allocAmt);
  }

  return { resolved, remainingToAllocate, skippedCount, skippedDetails, validationErrors };
}

export type AllocationReconciliationIssueType =
  | 'duplicate_voucher'
  | 'balance_mismatch'
  | 'missing_bill_details'
  | 'unallocated_receipt';

export interface AllocationDiagnosticSummary {
  hasSevereErrors: boolean;
  hasUnmatchedBillRefs: boolean;
  severeDetails: SkippedAllocationDetail[];
  unmatchedDetails: SkippedAllocationDetail[];
  recommendedIssueType: AllocationReconciliationIssueType | null;
}

const SEVERE_ALLOCATION_REASONS = new Set<SkippedAllocationReason>([
  'duplicate_external_allocation_id',
  'invalid_allocation_amount',
  'exceeds_invoice_remaining_balance',
  'exceeds_receipt_remaining_amount',
]);

const UNMATCHED_BILL_REASONS = new Set<SkippedAllocationReason>([
  'invoice_not_found',
  'missing_invoice_number',
]);

export function classifyAllocationDiagnostics(plan: {
  resolved: Array<{ invoice_id: string; amount: number; external_allocation_id: string | null }>;
  remainingToAllocate: number;
  skippedDetails: SkippedAllocationDetail[];
}): AllocationDiagnosticSummary {
  const severeDetails = plan.skippedDetails.filter((d) => SEVERE_ALLOCATION_REASONS.has(d.reason));
  const unmatchedDetails = plan.skippedDetails.filter((d) => UNMATCHED_BILL_REASONS.has(d.reason));

  const hasSevereErrors = severeDetails.length > 0;
  const hasUnmatchedBillRefs = unmatchedDetails.length > 0;

  let recommendedIssueType: AllocationReconciliationIssueType | null = null;
  if (hasSevereErrors) {
    const hasBalanceOrAmountViolation = severeDetails.some(
      (d) =>
        d.reason === 'invalid_allocation_amount' ||
        d.reason === 'exceeds_invoice_remaining_balance' ||
        d.reason === 'exceeds_receipt_remaining_amount'
    );
    recommendedIssueType = hasBalanceOrAmountViolation ? 'balance_mismatch' : 'duplicate_voucher';
  } else if (hasUnmatchedBillRefs) {
    recommendedIssueType = 'missing_bill_details';
  } else if (plan.resolved.length === 0 || plan.remainingToAllocate > 0) {
    recommendedIssueType = 'unallocated_receipt';
  }

  return {
    hasSevereErrors,
    hasUnmatchedBillRefs,
    severeDetails,
    unmatchedDetails,
    recommendedIssueType,
  };
}

export function deriveInvoiceStatusFromDueDate(params: {
  totalAmount: number;
  paidAmount: number;
  dueDate: string | null;
  dueDateStatus: DueDateStatus;
  isCancelled?: boolean;
  todayStr?: string;
  businessTimeZone?: string;
  referenceNow?: Date;
}): string {
  if (params.isCancelled) return 'cancelled';

  const totalAmt = Number(params.totalAmount);
  const paidAmt = Number(params.paidAmount);

  if (!Number.isFinite(totalAmt) || !Number.isFinite(paidAmt) || totalAmt < 0 || paidAmt < 0) {
    throw new Error(
      `Invalid invoice amounts: totalAmount=${params.totalAmount}, paidAmount=${params.paidAmount}`
    );
  }

  const totalRounded = roundCurrency(totalAmt);
  const paidRounded = roundCurrency(paidAmt);

  if (paidRounded > totalRounded) {
    throw new Error(
      `Invalid invoice state: paidAmount (${paidRounded}) exceeds total amount (${totalRounded})`
    );
  }

  const normalizedDueDate = normalizeValidYmdDate(params.dueDate, 'dueDate');
  const today =
    params.todayStr !== undefined
      ? normalizeValidYmdDate(params.todayStr, 'todayStr')
      : getBusinessLocalDateStr(params.businessTimeZone, params.referenceNow);

  if (!today) {
    throw new Error('todayStr cannot be empty when explicitly provided');
  }

  if (paidRounded >= totalRounded) return 'paid';
  if (paidRounded > 0) return 'partially_paid';

  if (
    normalizedDueDate &&
    params.dueDateStatus !== 'missing' &&
    params.dueDateStatus !== 'unknown' &&
    normalizedDueDate < today
  ) {
    return 'overdue';
  }
  return 'unpaid';
}
