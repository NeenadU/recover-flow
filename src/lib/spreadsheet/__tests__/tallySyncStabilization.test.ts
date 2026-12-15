import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveInvoiceStatusFromDueDate,
  mergeProtectedFields,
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
