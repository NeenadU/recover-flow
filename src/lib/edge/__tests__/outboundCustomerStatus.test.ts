import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  TallyCustomerSourceMappingSummary,
  TallyOutboundOperationSummary,
} from '../../../types/database.ts';
import type { ActiveTallyConnectionRef } from '../../tally/outboundPaymentStatus.ts';
import {
  canShowPushCustomerToTally,
  getOutboundCustomerStatusPresentation,
  selectAuthoritativeOutboundCustomerOperations,
  selectCustomerSourceMappings,
} from '../../tally/outboundCustomerStatus.ts';

const readyConnection: ActiveTallyConnectionRef = {
  id: '11a2a77d-34ec-4594-8a85-a92360ad533a',
  provider: 'tallyprime',
  status: 'connected',
  external_company_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe',
};

const eligibleCustomer = {
  id: 'cust-1',
  business_id: 'biz-1',
  name: 'Acme Traders',
  phone: '9876543210',
  is_active: true,
};

function makeCustomerOp(
  overrides: Partial<TallyOutboundOperationSummary> = {},
): TallyOutboundOperationSummary {
  return {
    id: 'op-cust-1',
    payment_id: null,
    customer_id: 'cust-1',
    operation_type: 'create_customer_ledger',
    connection_id: readyConnection.id,
    external_company_id: readyConnection.external_company_id!,
    status: 'succeeded',
    tally_voucher_number: null,
    tally_ledger_guid: '35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1',
    tally_ledger_name: 'Acme Traders',
    completed_at: '2026-12-31T10:00:00Z',
    verified_at: '2026-12-31T10:00:00Z',
    updated_at: '2026-12-31T10:00:00Z',
    created_at: '2026-12-31T09:59:00Z',
    ...overrides,
  };
}

function makeCustomerMapping(
  overrides: Partial<TallyCustomerSourceMappingSummary> = {},
): TallyCustomerSourceMappingSummary {
  return {
    id: 'sm-1',
    internal_record_id: 'cust-1',
    connection_id: readyConnection.id,
    external_company_id: readyConnection.external_company_id!,
    external_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe-000000d1',
    external_reference: 'Acme Traders',
    ...overrides,
  };
}

test('getOutboundCustomerStatusPresentation renders mapped and outbound states cleanly', () => {
  assert.equal(getOutboundCustomerStatusPresentation(undefined, undefined), null);

  const mappedOnly = getOutboundCustomerStatusPresentation(undefined, makeCustomerMapping());
  assert.equal(mappedOnly?.label, 'Linked in Tally');
  assert.equal(mappedOnly?.detail, 'Acme Traders');

  const succeeded = getOutboundCustomerStatusPresentation(makeCustomerOp({ status: 'succeeded' }), undefined);
  assert.equal(succeeded?.label, 'Synced to Tally');
  assert.equal(succeeded?.detail, 'Acme Traders');

  assert.equal(getOutboundCustomerStatusPresentation(makeCustomerOp({ status: 'pending' }), undefined)?.label, 'Queued');
  assert.equal(getOutboundCustomerStatusPresentation(makeCustomerOp({ status: 'dead_letter' }), undefined)?.label, 'Needs review');
});

test('selectAuthoritativeOutboundCustomerOperations scopes to active connection and newest timestamp', () => {
  const selected = selectAuthoritativeOutboundCustomerOperations(
    [
      makeCustomerOp({ id: 'op-old-conn', connection_id: 'conn-old', status: 'succeeded', updated_at: '2026-12-31T08:00:00Z' }),
      makeCustomerOp({ id: 'op-active-pending', connection_id: readyConnection.id, status: 'pending', updated_at: '2026-12-31T12:00:00Z' }),
    ],
    readyConnection,
  );
  assert.equal(selected['cust-1']?.id, 'op-active-pending');
});

test('selectCustomerSourceMappings scopes to active connection and bound company', () => {
  const mappings = selectCustomerSourceMappings(
    [
      makeCustomerMapping({ id: 'sm-other', connection_id: 'conn-other' }),
      makeCustomerMapping({ id: 'sm-match', connection_id: readyConnection.id }),
    ],
    readyConnection,
  );
  assert.equal(mappings['cust-1']?.id, 'sm-match');
});

test('canShowPushCustomerToTally enforces connection readiness, mapping/operation absence, and customer fields', () => {
  const base = {
    customer: eligibleCustomer,
    currentBusinessId: 'biz-1',
    outboundEntitled: true,
    outboundStatusLoading: false,
    outboundStatusError: null,
    activeConnection: readyConnection,
    operation: undefined,
    mapping: undefined,
  };

  assert.equal(canShowPushCustomerToTally(base), true);
  assert.equal(canShowPushCustomerToTally({ ...base, activeConnection: null }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, outboundStatusLoading: true }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, outboundStatusError: 'unavailable' }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, operation: makeCustomerOp({ status: 'pending' }) }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, mapping: makeCustomerMapping() }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, customer: { ...eligibleCustomer, is_active: false } }), false);
  assert.equal(canShowPushCustomerToTally({ ...base, customer: { ...eligibleCustomer, phone: '' } }), false);
});

test('Customers.tsx invalidates stale requests before early return and queries connection-scoped customer outbound state', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/pages/Customers.tsx'), 'utf8');
  const incIdx = source.indexOf('const requestId = ++fetchRequestIdRef.current;');
  const retIdx = source.indexOf('if (!currentBusiness) {');
  assert.ok(incIdx !== -1 && retIdx !== -1 && incIdx < retIdx);
  assert.match(source, /enqueue_tally_outbound_customer/);
  assert.match(source, /\.eq\(['"]operation_type['"],\s*['"]create_customer_ledger['"]\)/);
  assert.match(source, /\.eq\(['"]entity_type['"],\s*['"]customer['"]\)/);
});
