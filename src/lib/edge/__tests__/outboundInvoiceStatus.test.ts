import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  TallyCustomerSourceMappingSummary,
  TallyInvoiceSourceMappingSummary,
  TallyOutboundOperationSummary,
  TallySalesLedgerMapping,
} from '../../../types/database.ts';
import type { ActiveTallyConnectionRef } from '../../tally/outboundPaymentStatus.ts';
import {
  canShowCancelInvoiceInTally,
  canShowPushInvoiceToTally,
  getOutboundInvoiceStatusPresentation,
  isOutboundInvoiceOperationUnresolved,
  isSalesVoucherCancelAvailable,
  isSalesVoucherOutboundAvailable,
  selectAuthoritativeOutboundInvoiceOperations,
  selectAuthoritativeOutboundSalesCancelOperations,
  selectInvoiceSourceMappings,
  selectSalesLedgerMapping,
} from '../../tally/outboundInvoiceStatus.ts';

const readyConnection: ActiveTallyConnectionRef = {
  id: '11a2a77d-34ec-4594-8a85-a92360ad533a',
  provider: 'tallyprime',
  status: 'connected',
  external_company_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe',
};

const salesLedgerMapping: TallySalesLedgerMapping = {
  id: 'sales-map-1',
  business_id: 'biz-1',
  connection_id: readyConnection.id,
  external_company_id: readyConnection.external_company_id!,
  tally_ledger_name: 'RF Test Sales',
  tally_ledger_guid: null,
  updated_by: null,
  created_at: '2027-01-01T00:00:00Z',
  updated_at: '2027-01-01T00:00:00Z',
};

const customerMapping: TallyCustomerSourceMappingSummary = {
  id: 'cust-map-1',
  internal_record_id: 'cust-1',
  connection_id: readyConnection.id,
  external_company_id: readyConnection.external_company_id!,
  external_id: 'cust-guid-1',
  external_reference: 'Acme Traders',
};

const eligibleInvoice = {
  id: 'inv-1',
  business_id: 'biz-1',
  customer_id: 'cust-1',
  invoice_number: 'INV-001',
  source: 'manual' as const,
  status: 'unpaid' as const,
  tally_cancelled: false,
  subtotal: 500,
  discount: 0,
  tax_amount: 0,
  total_amount: 500,
  paid_amount: 0,
  items: [{ description: 'Consulting', quantity: 1, unit_price: 500, tax_rate: 0, amount: 500 }],
};

function makeInvoiceOp(
  overrides: Partial<TallyOutboundOperationSummary> = {},
): TallyOutboundOperationSummary {
  return {
    id: 'op-inv-1',
    payment_id: null,
    customer_id: null,
    invoice_id: 'inv-1',
    operation_type: 'create_sales_voucher',
    connection_id: readyConnection.id,
    external_company_id: readyConnection.external_company_id!,
    status: 'succeeded',
    tally_voucher_number: '42',
    completed_at: '2027-01-01T00:05:00Z',
    verified_at: '2027-01-01T00:05:00Z',
    updated_at: '2027-01-01T00:05:00Z',
    created_at: '2027-01-01T00:00:00Z',
    ...overrides,
  };
}

test('isSalesVoucherOutboundAvailable fails closed unless all server flags are explicitly true', () => {
  assert.equal(isSalesVoucherOutboundAvailable(null), false);
  assert.equal(isSalesVoucherOutboundAvailable(undefined), false);
  assert.equal(isSalesVoucherOutboundAvailable({ enabled: true }), false);
  assert.equal(
    isSalesVoucherOutboundAvailable({
      enabled: true,
      sales_voucher_export_enabled: true,
      has_compatible_sales_agent: false,
    }),
    false,
  );
  assert.equal(
    isSalesVoucherOutboundAvailable({
      enabled: true,
      sales_voucher_export_enabled: false,
      has_compatible_sales_agent: true,
    }),
    false,
  );
  assert.equal(
    isSalesVoucherOutboundAvailable({
      enabled: true,
      sales_voucher_export_enabled: true,
      has_compatible_sales_agent: true,
    }),
    true,
  );
});

test('canShowPushInvoiceToTally enforces invoice, mapping, role, gating, loading, error, and duplicate guards', () => {
  const base = {
    invoice: eligibleInvoice,
    currentBusinessId: 'biz-1',
    currentRole: 'owner',
    salesExportEnabled: true,
    outboundStatusLoading: false,
    outboundStatusError: null,
    activeConnection: readyConnection,
    salesLedgerMapping,
    customerMapping,
    operation: undefined,
    mapping: undefined,
  };

  assert.equal(canShowPushInvoiceToTally(base), true);
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, status: 'overdue' } }),
    true,
  );
  assert.equal(canShowPushInvoiceToTally({ ...base, salesExportEnabled: false }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, currentRole: 'viewer' }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, outboundStatusLoading: true }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, outboundStatusError: 'err' }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, activeConnection: null }), false);
  assert.equal(
    canShowPushInvoiceToTally({
      ...base,
      activeConnection: { ...readyConnection, external_company_id: null },
    }),
    false,
  );
  assert.equal(canShowPushInvoiceToTally({ ...base, salesLedgerMapping: null }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, customerMapping: undefined }), false);
  assert.equal(canShowPushInvoiceToTally({ ...base, currentBusinessId: 'other-biz' }), false);
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, source: 'tally' } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, source: 'csv' } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, status: 'draft' } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, status: 'paid', paid_amount: 500 } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, tax_amount: 18, total_amount: 518 } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, invoice: { ...eligibleInvoice, discount: 10, total_amount: 490 } }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({
      ...base,
      invoice: {
        ...eligibleInvoice,
        items: [
          { description: 'A', quantity: 1, unit_price: 250, tax_rate: 0, amount: 250 },
          { description: 'B', quantity: 1, unit_price: 250, tax_rate: 0, amount: 250 },
        ],
      },
    }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({
      ...base,
      invoice: {
        ...eligibleInvoice,
        items: [{ description: 'A', quantity: 1, unit_price: 500, tax_rate: 18, amount: 500 }],
      },
    }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, operation: makeInvoiceOp({ status: 'pending', tally_voucher_number: null }) }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({ ...base, operation: makeInvoiceOp({ status: 'dead_letter', tally_voucher_number: null }) }),
    false,
  );
  assert.equal(
    canShowPushInvoiceToTally({
      ...base,
      mapping: {
        id: 'inv-map-1',
        internal_record_id: 'inv-1',
        connection_id: readyConnection.id,
        external_company_id: readyConnection.external_company_id!,
        external_id: 'vch-guid-1',
        external_reference: '42',
      },
    }),
    false,
  );
});

test('cross-company isolation for invoice operations, invoice mappings, and sales ledger mappings', () => {
  const ops = selectAuthoritativeOutboundInvoiceOperations(
    [
      makeInvoiceOp({
        id: 'op-other-company',
        external_company_id: 'other-company-guid',
        status: 'dead_letter',
      }),
      makeInvoiceOp({
        id: 'op-other-conn',
        connection_id: 'other-conn',
        status: 'succeeded',
      }),
      makeInvoiceOp({
        id: 'op-wrong-type',
        operation_type: 'create_receipt_voucher',
        status: 'succeeded',
      }),
      makeInvoiceOp({
        id: 'op-bound',
        status: 'pending',
        tally_voucher_number: null,
      }),
    ],
    readyConnection,
  );
  assert.equal(ops['inv-1']?.id, 'op-bound');

  const invMaps = selectInvoiceSourceMappings(
    [
      {
        id: 'm-other-co',
        internal_record_id: 'inv-1',
        connection_id: readyConnection.id,
        external_company_id: 'other-co',
        external_id: 'g1',
        external_reference: '10',
      },
      {
        id: 'm-bound',
        internal_record_id: 'inv-1',
        connection_id: readyConnection.id,
        external_company_id: readyConnection.external_company_id!,
        external_id: 'g2',
        external_reference: '42',
      },
    ] as TallyInvoiceSourceMappingSummary[],
    readyConnection,
  );
  assert.equal(invMaps['inv-1']?.id, 'm-bound');

  const selectedSales = selectSalesLedgerMapping(
    [
      { ...salesLedgerMapping, id: 's-other-co', external_company_id: 'other-co' },
      salesLedgerMapping,
    ],
    readyConnection,
  );
  assert.equal(selectedSales?.id, 'sales-map-1');
});

test('getOutboundInvoiceStatusPresentation maps all lifecycle states and displays Tally voucher number separately', () => {
  assert.equal(getOutboundInvoiceStatusPresentation(undefined, undefined, false), null);
  assert.equal(getOutboundInvoiceStatusPresentation(undefined, undefined, true)?.label, 'Not synced');
  assert.equal(getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'pending', tally_voucher_number: null }), undefined)?.label, 'Queued');
  assert.equal(getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'claimed', tally_voucher_number: null }), undefined)?.label, 'Syncing');
  assert.equal(getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'verifying', tally_voucher_number: null }), undefined)?.label, 'Verifying');
  assert.equal(getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'retryable_failed', tally_voucher_number: null }), undefined)?.label, 'Retry required');
  assert.equal(getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'dead_letter', tally_voucher_number: null }), undefined)?.label, 'Needs review');

  const synced = getOutboundInvoiceStatusPresentation(makeInvoiceOp({ status: 'succeeded', tally_voucher_number: '42' }), undefined);
  assert.equal(synced?.label, 'Synced to Tally — #42');
  assert.equal(synced?.detail, 'Voucher #42');
});

test('Invoices.tsx and IntegrationsTab.tsx guard against stale requests and never expose private allowlists', () => {
  const invoicesSrc = readFileSync(resolve('src/pages/Invoices.tsx'), 'utf8');
  const integrationsSrc = readFileSync(resolve('src/components/settings/IntegrationsTab.tsx'), 'utf8');
  assert.ok(invoicesSrc.includes('enqueue_tally_outbound_sales_cancellation'));
  assert.ok(invoicesSrc.includes('Cancel in Tally'));
  assert.match(invoicesSrc, /fetchRequestIdRef\.current/);
  assert.match(invoicesSrc, /enqueue_tally_outbound_invoice/);
  assert.match(invoicesSrc, /isSalesVoucherOutboundAvailable/);
  assert.doesNotMatch(invoicesSrc, /tally_outbound_staging_allowlist/);

  assert.match(integrationsSrc, /fetchRequestIdRef\.current/);
  assert.match(integrationsSrc, /upsert_tally_sales_ledger_mapping/);
  assert.match(integrationsSrc, /delete_tally_sales_ledger_mapping/);
  assert.doesNotMatch(integrationsSrc, /tally_outbound_staging_allowlist/);
});

test('isSalesVoucherCancelAvailable requires independent cancellation entitlement and compatible agent', () => {
  assert.equal(isSalesVoucherCancelAvailable(null), false);
  assert.equal(
    isSalesVoucherCancelAvailable({
      enabled: true,
      sales_voucher_export_enabled: true,
      has_compatible_sales_agent: true,
      sales_voucher_cancel_enabled: false,
      has_compatible_sales_cancel_agent: true,
    }),
    false,
  );
  assert.equal(
    isSalesVoucherCancelAvailable({
      enabled: true,
      sales_voucher_export_enabled: false,
      has_compatible_sales_agent: false,
      sales_voucher_cancel_enabled: true,
      has_compatible_sales_cancel_agent: false,
    }),
    false,
  );
  assert.equal(
    isSalesVoucherCancelAvailable({
      enabled: true,
      sales_voucher_export_enabled: false,
      has_compatible_sales_agent: false,
      sales_voucher_cancel_enabled: true,
      has_compatible_sales_cancel_agent: true,
    }),
    true,
  );
});

test('canShowCancelInvoiceInTally enforces exported unpaid manual invoice rules and protects paid/standalone invoices', () => {
  const exportedOp = makeInvoiceOp({ status: 'succeeded', tally_voucher_number: '42' });
  const invMapping: TallyInvoiceSourceMappingSummary = {
    id: 'inv-map-1',
    internal_record_id: 'inv-1',
    connection_id: readyConnection.id,
    external_company_id: readyConnection.external_company_id!,
    external_id: 'vch-guid-1',
    external_reference: '42',
  };
  const base = {
    invoice: eligibleInvoice,
    currentBusinessId: 'biz-1',
    currentRole: 'owner',
    salesCancelEnabled: true,
    outboundStatusLoading: false,
    outboundStatusError: null,
    activeConnection: readyConnection,
    exportOperation: exportedOp,
    cancelOperation: undefined,
    mapping: invMapping,
  };

  assert.equal(canShowCancelInvoiceInTally(base), true);
  assert.equal(canShowCancelInvoiceInTally({ ...base, salesCancelEnabled: false }), false);
  assert.equal(canShowCancelInvoiceInTally({ ...base, currentRole: 'viewer' }), false);
  assert.equal(
    canShowCancelInvoiceInTally({ ...base, invoice: { ...eligibleInvoice, paid_amount: 100, status: 'partially_paid' } }),
    false,
  );
  assert.equal(
    canShowCancelInvoiceInTally({ ...base, invoice: { ...eligibleInvoice, paid_amount: 500, status: 'paid' } }),
    false,
  );
  assert.equal(
    canShowCancelInvoiceInTally({ ...base, invoice: { ...eligibleInvoice, source: 'tally' } }),
    false,
  );
  assert.equal(
    canShowCancelInvoiceInTally({ ...base, invoice: { ...eligibleInvoice, status: 'cancelled' } }),
    false,
  );
  assert.equal(canShowCancelInvoiceInTally({ ...base, mapping: undefined }), false);
  assert.equal(
    canShowCancelInvoiceInTally({
      ...base,
      cancelOperation: makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'pending', tally_voucher_number: null }),
    }),
    false,
  );
  assert.equal(
    canShowCancelInvoiceInTally({
      ...base,
      cancelOperation: makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'succeeded', tally_voucher_number: '42' }),
    }),
    false,
  );
});

test('cancellation operation selection, unresolved blocking, and status presentation', () => {
  const cancelOps = selectAuthoritativeOutboundSalesCancelOperations(
    [
      makeInvoiceOp({ id: 'exp-1', operation_type: 'create_sales_voucher', status: 'succeeded' }),
      makeInvoiceOp({ id: 'can-1', operation_type: 'cancel_sales_voucher', status: 'verifying', tally_voucher_number: '42' }),
    ],
    readyConnection,
  );
  assert.equal(cancelOps['inv-1']?.id, 'can-1');
  assert.equal(isOutboundInvoiceOperationUnresolved(cancelOps['inv-1']), true);
  assert.equal(
    isOutboundInvoiceOperationUnresolved(makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'dead_letter' })),
    true,
  );
  assert.equal(
    isOutboundInvoiceOperationUnresolved(makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'succeeded' })),
    false,
  );

  const exportedOp = makeInvoiceOp({ status: 'succeeded', tally_voucher_number: '42' });
  assert.equal(
    getOutboundInvoiceStatusPresentation(
      exportedOp,
      undefined,
      false,
      makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'pending' }),
    )?.label,
    'Cancellation queued',
  );
  assert.equal(
    getOutboundInvoiceStatusPresentation(
      exportedOp,
      undefined,
      false,
      makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'verifying' }),
    )?.label,
    'Cancelling in Tally',
  );
  assert.equal(
    getOutboundInvoiceStatusPresentation(
      exportedOp,
      undefined,
      false,
      makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'dead_letter' }),
    )?.label,
    'Cancel needs review',
  );
  assert.equal(
    getOutboundInvoiceStatusPresentation(
      exportedOp,
      undefined,
      false,
      makeInvoiceOp({ operation_type: 'cancel_sales_voucher', status: 'succeeded', tally_voucher_number: '42' }),
    )?.label,
    'Cancelled in Tally — #42',
  );
});
