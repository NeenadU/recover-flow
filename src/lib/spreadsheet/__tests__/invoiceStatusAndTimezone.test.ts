import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveCanonicalInvoiceStatus,
  getBusinessLocalDateStr,
  getInvoiceOverdueDays,
  isInvoiceOverdue,
} from '../../formatters';

test('getBusinessLocalDateStr respects IST vs UTC day rollover boundary', () => {
  // 2026-12-18 19:00:00 UTC is already 2026-12-19 00:30:00 in Asia/Kolkata (+05:30)
  const utcEvening = new Date('2026-12-18T19:00:00.000Z');
  assert.equal(getBusinessLocalDateStr('UTC', utcEvening), '2026-12-18');
  assert.equal(getBusinessLocalDateStr('Asia/Kolkata', utcEvening), '2026-12-19');
  assert.equal(getBusinessLocalDateStr('America/New_York', utcEvening), '2026-12-18');
});

test('deriveCanonicalInvoiceStatus enforces S1 precedence and 0/0 paid rule', () => {
  const todayStr = '2026-12-18';

  // Cancelled always stays cancelled even with overdue dates/balances
  assert.equal(
    deriveCanonicalInvoiceStatus(
      { status: 'cancelled', total_amount: 1000, paid_amount: 0, due_date: '2026-12-01', due_date_status: 'actual' },
      'Asia/Kolkata',
      todayStr
    ),
    'cancelled'
  );

  // 0/0 zero-value invoice is always paid
  assert.equal(
    deriveCanonicalInvoiceStatus(
      { status: 'unpaid', total_amount: 0, paid_amount: 0, due_date: '2026-12-01', due_date_status: 'actual' },
      'Asia/Kolkata',
      todayStr
    ),
    'paid'
  );

  // Partially paid past due date -> canonical status is partially_paid, AND isInvoiceOverdue() stays true
  const partialPastDue = {
    status: 'overdue',
    total_amount: 82600,
    paid_amount: 35260,
    due_date: '2026-12-10',
    due_date_status: 'actual',
  };
  assert.equal(deriveCanonicalInvoiceStatus(partialPastDue, 'Asia/Kolkata', todayStr), 'partially_paid');
  assert.equal(isInvoiceOverdue(partialPastDue, 'Asia/Kolkata', todayStr), true);
  assert.equal(getInvoiceOverdueDays(partialPastDue, 'Asia/Kolkata', todayStr), 8);

  // Unpaid due today is not overdue yet
  assert.equal(
    deriveCanonicalInvoiceStatus(
      { status: 'unpaid', total_amount: 1000, paid_amount: 0, due_date: '2026-12-18', due_date_status: 'actual' },
      'Asia/Kolkata',
      todayStr
    ),
    'unpaid'
  );

  // Unpaid with missing due date is not overdue even if due_date is old
  const missingDue = {
    status: 'unpaid',
    total_amount: 1000,
    paid_amount: 0,
    due_date: '2026-12-01',
    due_date_status: 'missing',
  };
  assert.equal(deriveCanonicalInvoiceStatus(missingDue, 'Asia/Kolkata', todayStr), 'unpaid');
  assert.equal(isInvoiceOverdue(missingDue, 'Asia/Kolkata', todayStr), false);
});

test('invoice status changes from unpaid to overdue only when the reference date advances', () => {
  const invoice = {
    status: 'unpaid',
    total_amount: 1000,
    paid_amount: 0,
    due_date: '2026-12-17',
    due_date_status: 'actual',
  };

  assert.equal(deriveCanonicalInvoiceStatus(invoice, 'UTC', '2026-12-17'), 'unpaid');
  assert.equal(deriveCanonicalInvoiceStatus(invoice, 'UTC', '2026-12-18'), 'overdue');
  assert.equal(getInvoiceOverdueDays(invoice, 'UTC', '2026-12-18'), 1);
});
