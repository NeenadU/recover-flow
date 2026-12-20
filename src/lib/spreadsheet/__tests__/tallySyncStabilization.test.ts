import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveInvoiceStatusFromDueDate,
  getBusinessLocalDateStr,
  mergeProtectedFields,
  normalizeValidYmdDate,
  planReceiptAllocationResolution,
  reconcileInvoiceDueDate,
  reconcileOpeningBalanceDecision,
  shouldSuppressResolvedConflict,
} from '../../../../supabase/functions/tally-sync/syncLogic.ts';
import { getInvoiceOverdueDays, hasReliableDueDate } from '../../formatters.ts';
import { buildExportSheets } from '../exporter.ts';

test('1. Customer manual edit survives a later Tally sync and records field conflict', () => {
  const existingCustomer = {
    id: 'cust-1',
    name: 'Aditya',
    company_name: 'Uttarwar',
    phone: '9820999999', // manually updated in RecoverFlow
    email: 'aditya.manual@uttarwar.in',
    billing_address: 'Pune',
    gstin: '27AABCA1111B1Z2',
    source: 'tally',
    field_sources: {
      name: 'tally',
      phone: 'manual',
      email: 'manual',
      billing_address: 'tally',
    },
    manually_edited_fields: ['phone', 'email'],
  };

  const incomingFromTally = {
    name: 'Aditya',
    company_name: 'Uttarwar Traders',
    phone: '9820111111', // stale/different in Tally
    email: 'old@tally.in',
    billing_address: 'New Market Yard, Pune', // not manually edited -> allowed to update
    gstin: '27AABCA1111B1Z2',
  };

  const result = mergeProtectedFields(
    existingCustomer,
    incomingFromTally,
    ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin'],
    'tally'
  );

  // Protected manual fields must NOT be in updates
  assert.equal('phone' in result.updates, false);
  assert.equal('email' in result.updates, false);
  // Non-protected Tally fields update cleanly
  assert.equal(result.updates.billing_address, 'New Market Yard, Pune');
  assert.equal(result.updates.company_name, 'Uttarwar Traders');
  // Conflicts preserved with previous and incoming values
  assert.equal(result.conflicts.length, 2);
  assert.deepEqual(
    result.conflicts.map((c) => c.field_name),
    ['phone', 'email']
  );
  assert.equal(result.conflicts[0].previous_value, '9820999999');
  assert.equal(result.conflicts[0].incoming_value, '9820111111');
  assert.equal(result.nextFieldSources.phone, 'manual');
  assert.equal(result.nextFieldSources.billing_address, 'tally');
});

test('2. Manual invoice edit is detected and protected against silent Tally overwrite', () => {
  const existingInvoice = {
    id: 'inv-1',
    invoice_number: 'INV-1006',
    customer_id: 'cust-1',
    invoice_date: '2026-12-14',
    due_date: '2027-01-20', // manually adjusted due date
    total_amount: 30680,
    description: 'Custom note',
    source: 'tally',
    manually_edited_after_sync: true,
    manually_edited_fields: ['due_date', 'description'],
    field_sources: {
      invoice_number: 'tally',
      due_date: 'manual',
      description: 'manual',
      total_amount: 'tally',
    },
  };

  const incoming = {
    invoice_number: 'INV-1006',
    customer_id: 'cust-1',
    invoice_date: '2026-12-14',
    due_date: '2027-01-13',
    total_amount: 32000, // unedited in RF -> allowed to sync
    description: 'TallyPrime Sales Voucher',
  };

  const merged = mergeProtectedFields(
    existingInvoice,
    incoming,
    ['invoice_number', 'customer_id', 'invoice_date', 'due_date', 'total_amount', 'description'],
    'tally'
  );

  assert.equal('due_date' in merged.updates, false);
  assert.equal('description' in merged.updates, false);
  assert.equal(merged.updates.total_amount, 32000);
  assert.equal(merged.conflicts.length, 2);
  assert.equal(merged.conflicts[0].field_name, 'due_date');
  assert.equal(merged.conflicts[0].previous_value, '2027-01-20');
  assert.equal(merged.conflicts[0].incoming_value, '2027-01-13');
});

test('6. Missing due dates never create false overdue classifications or overdue ageing buckets', () => {
  // Status derivation when invoice_date is in the past but due_date is missing
  const status = deriveInvoiceStatusFromDueDate({
    totalAmount: 30680,
    paidAmount: 0,
    dueDate: null,
    dueDateStatus: 'missing',
    todayStr: '2026-12-15',
  });
  assert.equal(status, 'unpaid');

  // Partial payment with missing due date stays partially_paid, never overdue
  const partialStatus = deriveInvoiceStatusFromDueDate({
    totalAmount: 30680,
    paidAmount: 10000,
    dueDate: null,
    dueDateStatus: 'missing',
    todayStr: '2026-12-15',
  });
  assert.equal(partialStatus, 'partially_paid');

  // Reliable past due date DOES classify as overdue
  const realOverdueStatus = deriveInvoiceStatusFromDueDate({
    totalAmount: 30680,
    paidAmount: 0,
    dueDate: '2026-12-01',
    dueDateStatus: 'actual',
    todayStr: '2026-12-15',
  });
  assert.equal(realOverdueStatus, 'overdue');

  // Formatter & exporter checks
  const invMissing = {
    id: 'inv-missing',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-NO-DUE',
    invoice_date: '2026-01-01',
    due_date: null,
    due_date_status: 'missing' as const,
    description: 'No due date in Tally',
    subtotal: 10000,
    discount: 0,
    tax_amount: 0,
    total_amount: 10000,
    paid_amount: 0,
    status: 'unpaid' as const,
    notes: null,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };

  assert.equal(hasReliableDueDate(invMissing), false);
  assert.equal(getInvoiceOverdueDays(invMissing), 0);

  const overdueExport = buildExportSheets('overdue_invoices', {
    businessName: 'Test Biz',
    customers: [],
    invoices: [invMissing],
    payments: [],
  });
  assert.equal(overdueExport[0].rows.length, 0);

  const agingExport = buildExportSheets('receivables_aging', {
    businessName: 'Test Biz',
    customers: [],
    invoices: [invMissing],
    payments: [],
  });
  assert.equal(agingExport[0].rows[0]['Missing Due Date'], 10000);
  assert.equal(agingExport[0].rows[0]['1-30 Days'], 0);
  assert.equal(agingExport[0].rows[0]['90+ Days'], 0);
});

test('8. Repeated manual/Tally merge is idempotent with zero spurious conflicts when values match', () => {
  const cust = {
    id: 'cust-1',
    name: 'Aditya',
    phone: '9820123456',
    source: 'tally',
    field_sources: { name: 'tally', phone: 'manual' },
    manually_edited_fields: ['phone'],
  };

  const incomingSamePhone = {
    name: 'Aditya',
    phone: '9820123456',
  };

  const merged = mergeProtectedFields(cust, incomingSamePhone, ['name', 'phone'], 'tally');
  assert.deepEqual(merged.updates, {});
  assert.equal(merged.conflicts.length, 0);
});

test('3 & 4. Receipt update allocation planner reconciles multi-invoice and over-limit allocations safely', () => {
  const invoiceMap = new Map([
    [
      'inv-1006',
      { id: 'i6', invoice_number: 'INV-1006', total_amount: 30680, paid_amount: 10000, prior_payment_credit: 10000 },
    ],
    [
      'inv-1007',
      { id: 'i7', invoice_number: 'INV-1007', total_amount: 29500, paid_amount: 0, prior_payment_credit: 0 },
    ],
  ]);

  // Updated receipt from 10,000 -> 40,000 allocating 20,000 to INV-1006 and 15,000 to INV-1007 (leaving 5,000 unallocated)
  const plan = planReceiptAllocationResolution(
    40000,
    [
      { invoice_number: 'INV-1006', amount: 20000, external_allocation_id: 'r1:INV-1006' },
      { invoice_number: 'INV-1007', amount: 15000, external_allocation_id: 'r1:INV-1007' },
    ],
    invoiceMap
  );
  assert.equal(plan.resolved.length, 2);
  assert.equal(plan.remainingToAllocate, 5000);
  assert.equal(plan.skippedCount, 0);

  // Over-allocation exceeding remaining balance is rejected cleanly
  const overPlan = planReceiptAllocationResolution(
    50000,
    [
      { invoice_number: 'INV-1006', amount: 45000 },
      { invoice_number: 'INV-9999', amount: 5000 },
    ],
    invoiceMap
  );
  assert.equal(overPlan.resolved.length, 0);
  assert.equal(overPlan.skippedCount, 2);
  assert.equal(overPlan.remainingToAllocate, 50000);
});

test('5. Opening balance reconciliation protects manual entries and handles zero/debit/credit Tally updates', () => {
  // New customer with zero opening balance -> noop
  assert.equal(reconcileOpeningBalanceDecision(null, 0, 'debit'), 'noop');
  // New customer with positive debit opening balance -> insert
  assert.equal(reconcileOpeningBalanceDecision(null, 15000, 'debit'), 'insert');

  // Existing Tally opening balance changed to 0 or credit -> update
  assert.equal(
    reconcileOpeningBalanceDecision(
      { amount: 15000, direction: 'debit', source: 'tally', manually_edited_after_sync: false },
      0,
      'debit'
    ),
    'update'
  );
  assert.equal(
    reconcileOpeningBalanceDecision(
      { amount: 15000, direction: 'debit', source: 'tally', manually_edited_after_sync: false },
      5000,
      'credit'
    ),
    'update'
  );

  // Manually edited or manually created opening balance -> conflict (never overwritten)
  assert.equal(
    reconcileOpeningBalanceDecision(
      { amount: 12000, direction: 'debit', source: 'manual', manually_edited_after_sync: false },
      15000,
      'debit'
    ),
    'conflict'
  );
  assert.equal(
    reconcileOpeningBalanceDecision(
      { amount: 12000, direction: 'debit', source: 'tally', manually_edited_after_sync: true },
      15000,
      'debit'
    ),
    'conflict'
  );
});

test('Opening balance identity: effective_date, amount, direction changes, noop, and multi-company isolation', () => {
  // Identical repeated sync including same effective_date -> noop
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-1',
        amount: 15000,
        direction: 'debit',
        effective_date: '2026-04-01',
        source: 'tally',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      '2026-04-01'
    ),
    'noop'
  );

  // Effective date changed -> update existing mapped opening balance (never duplicate row)
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-1',
        amount: 15000,
        direction: 'debit',
        effective_date: '2026-04-01',
        source: 'tally',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      '2026-05-01'
    ),
    'update'
  );

  // Manually edited opening balance with incoming effective_date change -> conflict
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-1',
        amount: 15000,
        direction: 'debit',
        effective_date: '2026-04-01',
        source: 'tally',
        manually_edited_after_sync: true,
      },
      15000,
      'debit',
      '2026-05-01'
    ),
    'conflict'
  );

  // Multiple Tally companies map independently via composite key
  const sourceMappings = new Map<string, string>();
  const keyCoA = ['biz-1', 'conn-1', 'comp-A', 'opening_balance', 'ledger-guid-1'].join('::');
  const keyCoB = ['biz-1', 'conn-1', 'comp-B', 'opening_balance', 'ledger-guid-1'].join('::');
  sourceMappings.set(keyCoA, 'op-row-comp-a');
  sourceMappings.set(keyCoB, 'op-row-comp-b');
  assert.notEqual(sourceMappings.get(keyCoA), sourceMappings.get(keyCoB));
});

test('Due-date preservation: incomplete extraction and estimated dates never erase actual due dates', () => {
  // Incomplete extraction ('missing') preserves existing 'actual' due date
  const preservedActual = reconcileInvoiceDueDate({
    existingDueDate: '2026-06-30',
    existingStatus: 'actual',
    existingSource: 'tally_bill',
    isManuallyProtected: false,
    incomingDueDate: null,
    incomingStatus: 'missing',
    incomingSource: 'missing',
  });
  assert.equal(preservedActual.dueDate, '2026-06-30');
  assert.equal(preservedActual.dueDateStatus, 'actual');
  assert.equal(preservedActual.changed, false);
  assert.equal(preservedActual.preservedReliableDate, true);
  assert.ok(preservedActual.reconciliationNote);

  // Estimated extraction must NOT downgrade an existing 'actual' due date
  const preservedOverEst = reconcileInvoiceDueDate({
    existingDueDate: '2026-06-30',
    existingStatus: 'actual',
    existingSource: 'tally_bill',
    isManuallyProtected: false,
    incomingDueDate: '2026-07-05',
    incomingStatus: 'estimated',
    incomingSource: 'tally_credit_period',
  });
  assert.equal(preservedOverEst.dueDate, '2026-06-30');
  assert.equal(preservedOverEst.dueDateStatus, 'actual');
  assert.equal(preservedOverEst.changed, false);
  assert.ok(preservedOverEst.reconciliationNote);

  // Explicit source removal updates to missing with reconciliation review note
  const explicitClear = reconcileInvoiceDueDate({
    existingDueDate: '2026-06-30',
    existingStatus: 'actual',
    existingSource: 'tally_bill',
    isManuallyProtected: false,
    incomingDueDate: null,
    incomingStatus: 'missing',
    incomingSource: 'missing',
    explicitRemoval: true,
  });
  assert.equal(explicitClear.dueDate, null);
  assert.equal(explicitClear.dueDateStatus, 'missing');
  assert.equal(explicitClear.changed, true);
  assert.ok(explicitClear.reconciliationNote);

  // Incoming 'actual' bill date upgrades legacy 'unknown' due date
  const upgradedUnknown = reconcileInvoiceDueDate({
    existingDueDate: '2026-05-01',
    existingStatus: 'unknown',
    existingSource: 'unknown',
    isManuallyProtected: false,
    incomingDueDate: '2026-06-15',
    incomingStatus: 'actual',
    incomingSource: 'tally_bill',
  });
  assert.equal(upgradedUnknown.dueDate, '2026-06-15');
  assert.equal(upgradedUnknown.dueDateStatus, 'actual');
  assert.equal(upgradedUnknown.changed, true);

  // Manual due_date cannot be overwritten; emits conflict candidate
  const manualConflict = reconcileInvoiceDueDate({
    existingDueDate: '2026-07-01',
    existingStatus: 'actual',
    existingSource: 'manual',
    isManuallyProtected: true,
    incomingDueDate: '2026-06-15',
    incomingStatus: 'actual',
    incomingSource: 'tally_bill',
  });
  assert.equal(manualConflict.dueDate, '2026-07-01');
  assert.equal(manualConflict.changed, false);
  assert.equal(manualConflict.conflict?.field_name, 'due_date');
  assert.equal(manualConflict.conflict?.previous_value, '2026-07-01');
  assert.equal(manualConflict.conflict?.incoming_value, '2026-06-15');

  // mergeProtectedFields itself refuses to wipe due_date with null/empty value
  const merged = mergeProtectedFields(
    { due_date: '2026-06-30', source: 'tally', field_sources: { due_date: 'tally' } },
    { due_date: null },
    ['due_date'],
    'tally'
  );
  assert.deepEqual(merged.updates, {});
});

test('Historical unknown due-date provenance never produces false overdue status or aging bucket', () => {
  const legacyInv = {
    id: 'inv-legacy',
    business_id: 'biz-1',
    customer_id: 'c1',
    invoice_number: 'TLY-001',
    invoice_date: '2024-01-01',
    due_date: '2024-01-01',
    due_date_status: 'unknown' as const,
    subtotal: 5000,
    discount: 0,
    tax_amount: 0,
    total_amount: 5000,
    paid_amount: 0,
    status: 'unpaid' as const,
    description: null,
    notes: null,
    created_at: '2024-01-01',
    updated_at: '2024-01-01',
  };

  assert.equal(hasReliableDueDate(legacyInv), false);
  assert.equal(getInvoiceOverdueDays(legacyInv), 0);
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 5000,
      paidAmount: 0,
      dueDate: '2024-01-01',
      dueDateStatus: 'unknown',
      todayStr: '2026-12-15',
    }),
    'unpaid'
  );

  const agingExport = buildExportSheets('receivables_aging', {
    businessName: 'UttarwarTraders',
    customers: [{ id: 'c1', name: 'Aditya', phone: '9820123456' } as never],
    invoices: [legacyInv as never],
    payments: [],
  });
  assert.equal(agingExport[0].rows[0]['Due Date'], 'Unverified');
  assert.equal(agingExport[0].rows[0]['Missing Due Date'], 5000);
  assert.equal(agingExport[0].rows[0]['90+ Days'], 0);
});

test('Resolved conflict suppression prevents recreating kept_manual conflicts for unchanged values', () => {
  const keptDecision = {
    status: 'kept_manual',
    previous_value: '9820999999',
    incoming_value: '9820111111',
  };

  // Same RecoverFlow value and same Tally value -> suppressed
  assert.equal(shouldSuppressResolvedConflict(keptDecision, '9820999999', '9820111111'), true);

  // Tally changes to a different incoming value -> new pending conflict must be raised
  assert.equal(shouldSuppressResolvedConflict(keptDecision, '9820999999', '9820222222'), false);

  // User edits manual value again -> new conflict raised
  assert.equal(shouldSuppressResolvedConflict(keptDecision, '9820888888', '9820111111'), false);

  // Prior decision was accepted_tally -> not suppressed
  assert.equal(
    shouldSuppressResolvedConflict(
      { status: 'accepted_tally', previous_value: '9820999999', incoming_value: '9820111111' },
      '9820999999',
      '9820111111'
    ),
    false
  );
});

// ============================================================================
// Security & Edge-Case Hardening Regression Tests (Groups A - E)
// ============================================================================

test('Group A. Due-date reconciliation handles contradictory missing/removal flags, manual protection & calendar validation', () => {
  // 1. Incoming date is non-null while incomingStatus is 'missing' + manual protection -> must NOT raise conflict
  const manualWithMissingStatus = reconcileInvoiceDueDate({
    existingDueDate: '2026-07-01',
    existingStatus: 'actual',
    existingSource: 'manual',
    isManuallyProtected: true,
    incomingDueDate: '2026-06-15',
    incomingStatus: 'missing',
    incomingSource: 'missing',
  });
  assert.equal(manualWithMissingStatus.dueDate, '2026-07-01');
  assert.equal(manualWithMissingStatus.dueDateStatus, 'actual');
  assert.equal(manualWithMissingStatus.changed, false);
  assert.equal(manualWithMissingStatus.conflict, null);

  // 2. Incoming date is non-null while incomingStatus is 'missing' (no reliable existing date) -> ignore contradictory date, note contradiction
  const nonNullWithMissingStatus = reconcileInvoiceDueDate({
    existingDueDate: null,
    existingStatus: 'missing',
    existingSource: 'missing',
    isManuallyProtected: false,
    incomingDueDate: '2026-07-01',
    incomingStatus: 'missing',
    incomingSource: 'missing',
  });
  assert.equal(nonNullWithMissingStatus.dueDate, null);
  assert.equal(nonNullWithMissingStatus.dueDateStatus, 'missing');
  assert.equal(nonNullWithMissingStatus.changed, false);
  assert.match(nonNullWithMissingStatus.reconciliationNote || '', /contradictory|ignored|missing/i);

  // 3. explicitRemoval is true while incomingDueDate is non-null (both missing & actual status) -> contradictory; must NOT wipe or overwrite reliable date
  const explicitRemovalWithMissingAndDate = reconcileInvoiceDueDate({
    existingDueDate: '2026-06-30',
    existingStatus: 'actual',
    existingSource: 'tally_bill',
    isManuallyProtected: false,
    incomingDueDate: '2026-07-15',
    incomingStatus: 'missing',
    incomingSource: 'missing',
    explicitRemoval: true,
  });
  assert.equal(explicitRemovalWithMissingAndDate.dueDate, '2026-06-30');
  assert.equal(explicitRemovalWithMissingAndDate.dueDateStatus, 'actual');
  assert.equal(explicitRemovalWithMissingAndDate.changed, false);
  assert.equal(explicitRemovalWithMissingAndDate.preservedReliableDate, true);
  assert.match(explicitRemovalWithMissingAndDate.reconciliationNote || '', /contradict/i);

  const explicitRemovalWithActualAndDate = reconcileInvoiceDueDate({
    existingDueDate: '2026-06-30',
    existingStatus: 'actual',
    existingSource: 'tally_bill',
    isManuallyProtected: false,
    incomingDueDate: '2026-07-15',
    incomingStatus: 'actual',
    incomingSource: 'tally_bill',
    explicitRemoval: true,
  });
  assert.equal(explicitRemovalWithActualAndDate.dueDate, '2026-06-30');
  assert.equal(explicitRemovalWithActualAndDate.dueDateStatus, 'actual');
  assert.equal(explicitRemovalWithActualAndDate.changed, false);
  assert.match(explicitRemovalWithActualAndDate.reconciliationNote || '', /contradict/i);

  // 4. Incomplete extraction preserves reliable estimated date too
  const preserveEstOnMissing = reconcileInvoiceDueDate({
    existingDueDate: '2026-07-10',
    existingStatus: 'estimated',
    existingSource: 'tally_credit_period',
    isManuallyProtected: false,
    incomingDueDate: null,
    incomingStatus: 'missing',
    incomingSource: 'missing',
  });
  assert.equal(preserveEstOnMissing.dueDate, '2026-07-10');
  assert.equal(preserveEstOnMissing.dueDateStatus, 'estimated');
  assert.equal(preserveEstOnMissing.changed, false);
  assert.equal(preserveEstOnMissing.preservedReliableDate, true);

  // 5. Invalid calendar date (e.g. 2026-02-29) is rejected explicitly
  assert.throws(
    () =>
      reconcileInvoiceDueDate({
        existingDueDate: '2026-06-30',
        existingStatus: 'actual',
        existingSource: 'tally_bill',
        isManuallyProtected: false,
        incomingDueDate: '2026-02-29',
        incomingStatus: 'actual',
        incomingSource: 'tally_bill',
      }),
    /Invalid calendar date/i
  );
});

test('Group B. Opening balance reconciliation validates amounts, null/valid effective dates, and manual protection', () => {
  // 1. Existing effective_date is null/empty and incoming date is valid -> must detect change and update (not noop!)
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-null-date',
        amount: 15000,
        direction: 'debit',
        effective_date: null,
        source: 'tally',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      '2026-04-01'
    ),
    'update'
  );
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-empty-date',
        amount: 15000,
        direction: 'debit',
        effective_date: '',
        source: 'tally',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      '2026-04-01'
    ),
    'update'
  );

  // 2. Existing effective_date is valid and incoming date is null -> preserves valid date (noop when amount/dir match)
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-valid-date',
        amount: 15000,
        direction: 'debit',
        effective_date: '2026-04-01',
        source: 'tally',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      null
    ),
    'noop'
  );

  // 3. Invalid, negative, NaN, Infinity incoming amounts throw explicit validation error (never Math.abs or noop/update)
  for (const badAmt of [-500, NaN, Infinity, -Infinity]) {
    assert.throws(
      () => reconcileOpeningBalanceDecision(null, badAmt, 'debit', '2026-04-01'),
      /Invalid opening balance amount/i
    );
    assert.throws(
      () =>
        reconcileOpeningBalanceDecision(
          {
            id: 'op-1',
            amount: 15000,
            direction: 'debit',
            effective_date: '2026-04-01',
            source: 'tally',
            manually_edited_after_sync: false,
          },
          badAmt,
          'debit',
          '2026-04-01'
        ),
      /Invalid opening balance amount/i
    );
  }

  // Invalid incoming calendar date throws explicitly
  assert.throws(
    () => reconcileOpeningBalanceDecision(null, 1000, 'debit', '2026-04-31'),
    /Invalid calendar date/i
  );

  // 4. Corrupt existing record amount (negative / NaN) rejected explicitly
  assert.throws(
    () =>
      reconcileOpeningBalanceDecision(
        {
          id: 'op-bad-existing',
          amount: -100,
          direction: 'debit',
          effective_date: '2026-04-01',
          source: 'tally',
          manually_edited_after_sync: false,
        },
        100,
        'debit',
        '2026-04-01'
      ),
    /Invalid existing opening balance amount/i
  );

  // 5. Manual opening balance (including null existing effective_date) stays protected as conflict
  assert.equal(
    reconcileOpeningBalanceDecision(
      {
        id: 'op-manual',
        amount: 15000,
        direction: 'debit',
        effective_date: null,
        source: 'manual',
        manually_edited_after_sync: false,
      },
      15000,
      'debit',
      '2026-04-01'
    ),
    'conflict'
  );
});

test('Group C. Receipt allocation validation, duplicate external_allocation_id, corrupt snapshots & partial tolerance', () => {
  const validMap = new Map([
    ['inv-1', { id: 'i1', invoice_number: 'INV-1', total_amount: 10000, paid_amount: 2000, prior_payment_credit: 0 }],
    ['inv-2', { id: 'i2', invoice_number: 'INV-2', total_amount: 5000, paid_amount: 0, prior_payment_credit: 0 }],
  ]);

  // 1. Negative, zero, NaN, and Infinity receipt amounts fail validation explicitly
  for (const badReceipt of [-500, 0, NaN, Infinity, -Infinity]) {
    assert.throws(
      () => planReceiptAllocationResolution(badReceipt, [{ invoice_number: 'INV-1', amount: 100 }], validMap),
      /Invalid receipt amount/i
    );
  }

  // 2. Corrupt invoice snapshots (negative, NaN, Infinity, paid > total, credit > paid) fail validation explicitly
  const corruptPaidOverTotal = new Map([
    ['inv-bad', { id: 'ib', invoice_number: 'INV-BAD', total_amount: 1000, paid_amount: 1500, prior_payment_credit: 0 }],
  ]);
  assert.throws(
    () => planReceiptAllocationResolution(500, [{ invoice_number: 'INV-BAD', amount: 100 }], corruptPaidOverTotal),
    /exceeds total_amount|Invalid invoice balance/i
  );

  const corruptCreditOverPaid = new Map([
    ['inv-cred', { id: 'ic', invoice_number: 'INV-CRED', total_amount: 1000, paid_amount: 200, prior_payment_credit: 500 }],
  ]);
  assert.throws(
    () => planReceiptAllocationResolution(500, [{ invoice_number: 'INV-CRED', amount: 100 }], corruptCreditOverPaid),
    /exceeds paid_amount|Invalid invoice balance/i
  );

  const corruptNaNTotal = new Map([
    ['inv-nan', { id: 'in', invoice_number: 'INV-NAN', total_amount: NaN, paid_amount: 0 }],
  ]);
  assert.throws(
    () => planReceiptAllocationResolution(500, [{ invoice_number: 'INV-NAN', amount: 100 }], corruptNaNTotal),
    /Invalid invoice balance/i
  );

  const corruptInfTotal = new Map([
    ['inv-inf', { id: 'iinf', invoice_number: 'INV-INF', total_amount: Infinity, paid_amount: 0 }],
  ]);
  assert.throws(
    () => planReceiptAllocationResolution(500, [{ invoice_number: 'INV-INF', amount: 100 }], corruptInfTotal),
    /Invalid invoice balance/i
  );

  const corruptNegPaid = new Map([
    ['inv-neg', { id: 'ineg', invoice_number: 'INV-NEG', total_amount: 1000, paid_amount: -50 }],
  ]);
  assert.throws(
    () => planReceiptAllocationResolution(500, [{ invoice_number: 'INV-NEG', amount: 100 }], corruptNegPaid),
    /Invalid invoice balance/i
  );

  // 3. Invalid per-allocation rows (negative, NaN, Infinity, blank invoice_number, duplicate external_allocation_id)
  //    are skipped & diagnosed WITHOUT failing remaining valid allocations in the same receipt!
  const mixedPlan = planReceiptAllocationResolution(
    12000,
    [
      { invoice_number: 'INV-1', amount: -500, external_allocation_id: 'alloc-neg' },
      { invoice_number: 'INV-1', amount: NaN, external_allocation_id: 'alloc-nan' },
      { invoice_number: 'INV-1', amount: Infinity, external_allocation_id: 'alloc-inf' },
      { invoice_number: '   ', amount: 500, external_allocation_id: 'alloc-blank' },
      { invoice_number: 'INV-1', amount: 5000, external_allocation_id: ' alloc-dup-1 ' },
      { invoice_number: 'INV-1', amount: 2000, external_allocation_id: 'alloc-dup-1' }, // duplicate ID -> MUST skip!
      { invoice_number: 'INV-1', amount: 2500, external_allocation_id: 'alloc-multi-ok' }, // total INV-1: 5000+2500=7500 <= 8000 rem
      { invoice_number: 'INV-1', amount: 1000, external_allocation_id: 'alloc-multi-over' }, // 7500+1000=8500 > 8000 rem -> skip!
      { invoice_number: 'INV-2', amount: 4600, external_allocation_id: 'alloc-receipt-over' }, // remaining receipt 4500 < 4600 -> skip!
      { invoice_number: 'INV-2', amount: 4500, external_allocation_id: 'alloc-receipt-exact' }, // uses exact remaining 4500!
    ],
    validMap
  );

  assert.deepEqual(
    mixedPlan.resolved.map((r) => [r.invoice_id, r.amount, r.external_allocation_id]),
    [
      ['i1', 5000, 'alloc-dup-1'],
      ['i1', 2500, 'alloc-multi-ok'],
      ['i2', 4500, 'alloc-receipt-exact'],
    ]
  );
  assert.equal(mixedPlan.remainingToAllocate, 0);
  assert.equal(mixedPlan.skippedCount, 7);
  assert.ok(Array.isArray(mixedPlan.skippedDetails) && mixedPlan.skippedDetails.length === 7);
  assert.ok(mixedPlan.skippedDetails.some((d) => d.reason === 'duplicate_external_allocation_id'));
  assert.ok(mixedPlan.skippedDetails.some((d) => d.reason === 'missing_invoice_number'));
  assert.ok(mixedPlan.skippedDetails.some((d) => d.reason === 'invalid_allocation_amount'));
  assert.ok(Array.isArray(mixedPlan.validationErrors) && mixedPlan.validationErrors.length >= 4);

  // 4. Invalid first occurrence must NOT reserve external_allocation_id and block a later valid occurrence
  const retrySameIdPlan = planReceiptAllocationResolution(
    3000,
    [
      { invoice_number: '   ', amount: 1000, external_allocation_id: 'reuse-missing-inv' },
      { invoice_number: 'INV-1', amount: 1000, external_allocation_id: 'reuse-missing-inv' }, // succeeds
      { invoice_number: 'INV-UNKNOWN', amount: 500, external_allocation_id: 'reuse-unknown-inv' },
      { invoice_number: 'INV-2', amount: 500, external_allocation_id: 'reuse-unknown-inv' }, // succeeds
      { invoice_number: 'INV-2', amount: -200, external_allocation_id: 'reuse-neg-amt' },
      { invoice_number: 'INV-2', amount: 1500, external_allocation_id: 'reuse-neg-amt' }, // succeeds
      { invoice_number: 'INV-2', amount: 100, external_allocation_id: 'reuse-neg-amt' }, // valid-first -> duplicate skipped!
    ],
    validMap
  );
  assert.deepEqual(
    retrySameIdPlan.resolved.map((r) => [r.invoice_id, r.amount, r.external_allocation_id]),
    [
      ['i1', 1000, 'reuse-missing-inv'],
      ['i2', 500, 'reuse-unknown-inv'],
      ['i2', 1500, 'reuse-neg-amt'],
    ]
  );
  assert.equal(retrySameIdPlan.remainingToAllocate, 0);
  assert.equal(retrySameIdPlan.skippedCount, 4);
  assert.equal(
    retrySameIdPlan.skippedDetails.filter((d) => d.reason === 'duplicate_external_allocation_id').length,
    1
  );

  // 5. Structurally valid allocation that fails balance check MUST still reserve its external_allocation_id,
  //    so reusing that ID on a subsequent otherwise-valid allocation is rejected as duplicate_external_allocation_id
  const balanceReservedIdPlan = planReceiptAllocationResolution(
    10000,
    [
      { invoice_number: 'INV-1', amount: 9000, external_allocation_id: 'over-bal-id' }, // structurally valid, > 8000 rem -> skipped & ID reserved
      { invoice_number: 'INV-2', amount: 1000, external_allocation_id: 'over-bal-id' }, // within INV-2 balance, but reused ID -> duplicate!
      { invoice_number: 'INV-2', amount: 1000, external_allocation_id: 'distinct-valid-id' }, // distinct valid ID -> resolved
    ],
    validMap
  );
  assert.deepEqual(
    balanceReservedIdPlan.resolved.map((r) => [r.invoice_id, r.amount, r.external_allocation_id]),
    [['i2', 1000, 'distinct-valid-id']]
  );
  assert.equal(balanceReservedIdPlan.remainingToAllocate, 9000);
  assert.equal(balanceReservedIdPlan.skippedCount, 2);
  assert.deepEqual(
    balanceReservedIdPlan.skippedDetails.map((d) => d.reason),
    ['exceeds_invoice_remaining_balance', 'duplicate_external_allocation_id']
  );
});

test('Group D. Protected field merging preserves all reliable fields against empty overwrites and validates explicit clearing', () => {
  const existingCustomer = {
    id: 'cust-1',
    name: 'Aditya Traders',
    company_name: 'Aditya Enterprise',
    phone: '9820123456',
    email: 'aditya@example.in',
    billing_address: 'Pune',
    gstin: '27AABCA1111B1Z2',
    notes: 'Priority ledger',
    source: 'tally',
    field_sources: {
      name: 'tally',
      company_name: 'tally',
      phone: 'tally',
      email: 'tally',
      billing_address: 'manual',
      gstin: 'tally',
      notes: 'tally',
    },
    manually_edited_fields: ['billing_address'],
  };

  const incompleteIncoming = {
    name: '',
    company_name: '',
    phone: null,
    email: '   ',
    billing_address: '',
    gstin: '',
    notes: '',
  };

  // 1. Default 4-arg call must NOT erase any non-empty existing field (email, gstin, company_name, phone, notes, etc.)
  const defaultMerge = mergeProtectedFields(
    existingCustomer,
    incompleteIncoming,
    ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin', 'notes'],
    'tally'
  );
  assert.deepEqual(defaultMerge.updates, {});
  assert.equal(defaultMerge.conflicts.length, 0);

  // 2. Intentional explicit clearing clears ONLY validated non-required, non-manual fields
  const explicitClearMerge = mergeProtectedFields(
    existingCustomer,
    incompleteIncoming,
    ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin', 'notes'],
    'tally',
    { explicitClearFields: ['email', 'billing_address'] } // billing_address is manual -> stays protected!
  );
  assert.equal(explicitClearMerge.updates.email, null);
  assert.equal('billing_address' in explicitClearMerge.updates, false);
  assert.equal('company_name' in explicitClearMerge.updates, false);
  assert.equal('gstin' in explicitClearMerge.updates, false);

  // 3. Attempting to clear required identity/financial fields or malformed options throws explicit validation error
  assert.throws(
    () =>
      mergeProtectedFields(existingCustomer, incompleteIncoming, ['email'], 'tally', {
        explicitClearFields: ['   '],
      }),
    /cannot contain empty field names/i
  );
  for (const forbiddenClear of ['name', 'phone', 'total_amount', 'invoice_number']) {
    assert.throws(
      () =>
        mergeProtectedFields(existingCustomer, { [forbiddenClear]: '' }, [forbiddenClear], 'tally', {
          explicitClearFields: [forbiddenClear],
        }),
      /Cannot clear required/i
    );
  }
});

test('Group E. Invoice status derivation handles boundaries, explicit business timezone, missing/unknown dates & precedence', () => {
  // 1. Exact due-date boundary conditions
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 0,
      dueDate: '2026-12-17',
      dueDateStatus: 'actual',
      todayStr: '2026-12-17', // due today -> NOT overdue
    }),
    'unpaid'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 200,
      dueDate: '2026-12-17',
      dueDateStatus: 'estimated',
      todayStr: '2026-12-17',
    }),
    'partially_paid'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 200,
      dueDate: '2026-12-16',
      dueDateStatus: 'estimated',
      todayStr: '2026-12-17', // past due date + partially paid -> partially_paid under S1 canonical precedence
    }),
    'partially_paid'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 0,
      paidAmount: 0,
      dueDate: '2026-12-16',
      dueDateStatus: 'actual',
      todayStr: '2026-12-17', // 0/0 zero-value invoice -> paid
    }),
    'paid'
  );

  // 2. Paid and cancelled precedence beat overdue
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 1000,
      dueDate: '2025-01-01',
      dueDateStatus: 'actual',
      todayStr: '2026-12-17',
    }),
    'paid'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 1000,
      dueDate: '2025-01-01',
      dueDateStatus: 'actual',
      isCancelled: true,
      todayStr: '2026-12-17',
    }),
    'cancelled'
  );

  // 3. Explicit businessTimeZone support without assuming Asia/Kolkata
  //    2026-12-17T23:30:00Z is still '2026-12-17' in America/Los_Angeles (UTC-8), '2026-12-18' in Pacific/Auckland (UTC+13)
  assert.equal(getBusinessLocalDateStr('America/Los_Angeles', new Date('2026-12-17T23:30:00Z')), '2026-12-17');
  assert.equal(getBusinessLocalDateStr('Pacific/Auckland', new Date('2026-12-17T23:30:00Z')), '2026-12-18');
  assert.equal(normalizeValidYmdDate('2024-02-29'), '2024-02-29');

  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 0,
      dueDate: '2026-12-17',
      dueDateStatus: 'actual',
      businessTimeZone: 'America/Los_Angeles',
      referenceNow: new Date('2026-12-17T23:30:00Z'),
    }),
    'unpaid'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 1000,
      paidAmount: 0,
      dueDate: '2026-12-17',
      dueDateStatus: 'actual',
      businessTimeZone: 'Pacific/Auckland',
      referenceNow: new Date('2026-12-17T23:30:00Z'),
    }),
    'overdue'
  );
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: 1000,
        paidAmount: 0,
        dueDate: '2026-12-17',
        dueDateStatus: 'actual',
        businessTimeZone: 'Invalid/Timezone',
      }),
    /Invalid business timezone/i
  );

  // 4. Rejects non-finite / negative / paid > total, timestamp strings & non-calendar due dates
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: -100,
        paidAmount: 0,
        dueDate: '2026-12-17',
        dueDateStatus: 'actual',
        todayStr: '2026-12-17',
      }),
    /Invalid invoice amounts/i
  );
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: 1000,
        paidAmount: 1200,
        dueDate: '2026-12-17',
        dueDateStatus: 'actual',
        todayStr: '2026-12-17',
      }),
    /exceeds total amount/i
  );
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: NaN,
        paidAmount: 0,
        dueDate: '2026-12-17',
        dueDateStatus: 'actual',
        todayStr: '2026-12-17',
      }),
    /Invalid invoice amounts/i
  );
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: 1000,
        paidAmount: 0,
        dueDate: '2026-02-30',
        dueDateStatus: 'actual',
        todayStr: '2026-12-17',
      }),
    /Invalid calendar date/i
  );
  assert.throws(
    () =>
      deriveInvoiceStatusFromDueDate({
        totalAmount: 1000,
        paidAmount: 0,
        dueDate: '2026-12-17T00:00:00Z',
        dueDateStatus: 'actual',
        todayStr: '2026-12-17',
      }),
    /Invalid calendar date/i
  );

  // 5. Cancelled invoice precedence returns 'cancelled' even if legacy amounts or due-date are malformed
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: NaN,
      paidAmount: -50,
      dueDate: '2026-02-30',
      dueDateStatus: 'actual',
      isCancelled: true,
      todayStr: 'invalid-date',
    }),
    'cancelled'
  );
  assert.equal(
    deriveInvoiceStatusFromDueDate({
      totalAmount: 500,
      paidAmount: 900,
      dueDate: null,
      dueDateStatus: 'missing',
      isCancelled: true,
    }),
    'cancelled'
  );
});
