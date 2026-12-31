import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TallyOutboundOperationSummary } from '../../../types/database.ts';
import {
  type ActiveTallyConnectionRef,
  canShowPushToTally,
  getOutboundStatusPresentation,
  isTallyConnectionOutboundReady,
  selectAuthoritativeOutboundOperations,
  selectRelevantTallyConnection,
} from '../../tally/outboundPaymentStatus.ts';

function makeOp(
  overrides: Partial<TallyOutboundOperationSummary> = {},
): TallyOutboundOperationSummary {
  return {
    id: '6336aa7a-5687-42be-a4ec-88e3fcba03c8',
    payment_id: '2083f59e-874e-486f-aea5-6f82a80ebb7a',
    connection_id: '11a2a77d-34ec-4594-8a85-a92360ad533a',
    external_company_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe',
    status: 'succeeded',
    tally_voucher_number: '3',
    completed_at: '2026-12-30T18:59:01.645876+00:00',
    verified_at: '2026-12-30T18:59:01.645876+00:00',
    updated_at: '2026-12-30T18:59:01.645876+00:00',
    created_at: '2026-12-30T18:57:14.421768+00:00',
    ...overrides,
  };
}

const readyConnection: ActiveTallyConnectionRef = {
  id: '11a2a77d-34ec-4594-8a85-a92360ad533a',
  provider: 'tallyprime',
  status: 'reconciliation_required',
  external_company_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe',
};

const eligiblePayment = {
  id: '2083f59e-874e-486f-aea5-6f82a80ebb7a',
  business_id: 'a6d62442-0abc-4581-b34d-ceea943690eb',
  source: 'manual',
  is_cancelled: false,
  amount: 2000,
  unallocated_amount: 0,
  allocations: [
    {
      id: 'alloc-1',
      business_id: 'a6d62442-0abc-4581-b34d-ceea943690eb',
      payment_id: '2083f59e-874e-486f-aea5-6f82a80ebb7a',
      invoice_id: 'inv-3',
      allocated_amount: 2000,
      source: 'manual',
      external_allocation_id: null,
      created_at: '2026-12-30T18:55:57Z',
    },
  ],
};

test('getOutboundStatusPresentation maps every backend status cleanly without exposing internal IDs', () => {
  assert.deepEqual(
    getOutboundStatusPresentation(makeOp({ status: 'pending', tally_voucher_number: null })),
    {
      status: 'pending',
      label: 'Queued',
      detail: null,
      tone: 'neutral',
      tooltip: 'Queued to sync with TallyPrime',
    },
  );
  assert.equal(
    getOutboundStatusPresentation(makeOp({ status: 'claimed', tally_voucher_number: null })).label,
    'Syncing',
  );
  assert.equal(
    getOutboundStatusPresentation(makeOp({ status: 'verifying', tally_voucher_number: null })).label,
    'Verifying in Tally',
  );

  const succeeded = getOutboundStatusPresentation(makeOp({ status: 'succeeded', tally_voucher_number: '3' }));
  assert.equal(succeeded.label, 'Synced to Tally');
  assert.equal(succeeded.detail, 'Voucher #3');
  assert.equal(succeeded.tone, 'success');

  assert.equal(
    getOutboundStatusPresentation(makeOp({ status: 'retryable_failed', tally_voucher_number: null })).label,
    'Retry required',
  );
  assert.equal(
    getOutboundStatusPresentation(makeOp({ status: 'dead_letter', tally_voucher_number: null })).label,
    'Needs review',
  );
  assert.equal(
    getOutboundStatusPresentation(makeOp({ status: 'cancelled', tally_voucher_number: null })).label,
    'Sync cancelled',
  );
});

test('selectAuthoritativeOutboundOperations does not let older succeeded override newer pending on another connection', () => {
  const activeConn: ActiveTallyConnectionRef = {
    id: 'conn-new',
    provider: 'tallyprime',
    status: 'connected',
    external_company_id: 'comp-new',
  };

  const selected = selectAuthoritativeOutboundOperations(
    [
      makeOp({
        id: 'op-old-succeeded',
        connection_id: 'conn-old',
        external_company_id: 'comp-old',
        status: 'succeeded',
        updated_at: '2026-12-30T10:00:00Z',
      }),
      makeOp({
        id: 'op-new-pending',
        connection_id: 'conn-new',
        external_company_id: 'comp-new',
        status: 'pending',
        tally_voucher_number: null,
        updated_at: '2026-12-30T12:00:00Z',
      }),
    ],
    activeConn,
  );

  assert.equal(selected[eligiblePayment.id]?.id, 'op-new-pending');
  assert.equal(selected[eligiblePayment.id]?.status, 'pending');
});

test('selectAuthoritativeOutboundOperations handles multiple operations for the same payment and same connection', () => {
  const activeConn: ActiveTallyConnectionRef = {
    id: 'conn-1',
    provider: 'tallyprime',
    status: 'connected',
    external_company_id: 'comp-current',
  };

  const selected = selectAuthoritativeOutboundOperations(
    [
      makeOp({
        id: 'op-prev-company-succeeded',
        connection_id: 'conn-1',
        external_company_id: 'comp-old',
        status: 'succeeded',
        updated_at: '2026-12-30T15:00:00Z',
      }),
      makeOp({
        id: 'op-curr-company-older-succeeded',
        connection_id: 'conn-1',
        external_company_id: 'comp-current',
        status: 'succeeded',
        updated_at: '2026-12-30T11:00:00Z',
      }),
      makeOp({
        id: 'op-curr-company-newer-failed',
        connection_id: 'conn-1',
        external_company_id: 'comp-current',
        status: 'dead_letter',
        tally_voucher_number: null,
        updated_at: '2026-12-30T14:00:00Z',
      }),
    ],
    activeConn,
  );

  assert.equal(selected[eligiblePayment.id]?.id, 'op-curr-company-newer-failed');
  assert.equal(selected[eligiblePayment.id]?.status, 'dead_letter');
});

test('selectRelevantTallyConnection mirrors Migration 013 provider priority and lowest id without skipping unusable first connection', () => {
  // tallyprime wins over tally even when tally has lower id
  const primeOverTally = selectRelevantTallyConnection([
    { id: '00000000-0000-0000-0000-000000000001', provider: 'tally', status: 'connected', external_company_id: 'comp-a' },
    { id: '00000000-0000-0000-0000-000000000002', provider: 'tallyprime', status: 'connected', external_company_id: 'comp-b' },
  ]);
  assert.equal(primeOverTally?.id, '00000000-0000-0000-0000-000000000002');

  // Within same provider, lowest id is selected even if unusable (never falls back to second connection)
  const unusableFirst = selectRelevantTallyConnection([
    { id: '00000000-0000-0000-0000-000000000001', provider: 'tallyprime', status: 'disconnected', external_company_id: null },
    { id: '00000000-0000-0000-0000-000000000002', provider: 'tallyprime', status: 'connected', external_company_id: 'comp-b' },
  ]);
  assert.equal(unusableFirst?.id, '00000000-0000-0000-0000-000000000001');
  assert.equal(isTallyConnectionOutboundReady(unusableFirst), false);
});

test('canShowPushToTally enforces connection readiness, fail-closed loading/error, and duplicate prevention', () => {
  const base = {
    payment: eligiblePayment,
    currentBusinessId: eligiblePayment.business_id,
    outboundEntitled: true,
    outboundStatusLoading: false,
    outboundStatusError: null,
    activeConnection: readyConnection,
    operation: undefined,
  };

  assert.equal(canShowPushToTally(base), true);

  // No Tally connection
  assert.equal(canShowPushToTally({ ...base, activeConnection: null }), false);

  // Unacceptable connection statuses
  for (const badStatus of ['not_connected', 'pairing_required', 'disconnected'] as const) {
    assert.equal(
      canShowPushToTally({
        ...base,
        activeConnection: { ...readyConnection, status: badStatus },
      }),
      false,
      `Push to Tally must be hidden for connection status ${badStatus}`,
    );
  }

  // Acceptable connection statuses
  for (const okStatus of ['connected', 'syncing', 'sync_failed', 'reconciliation_required'] as const) {
    assert.equal(
      canShowPushToTally({
        ...base,
        activeConnection: { ...readyConnection, status: okStatus },
      }),
      true,
      `Push to Tally should be allowed for connection status ${okStatus}`,
    );
  }

  // Missing or blank company binding
  for (const emptyCompany of [null, '', '   ']) {
    assert.equal(
      canShowPushToTally({
        ...base,
        activeConnection: { ...readyConnection, external_company_id: emptyCompany },
      }),
      false,
    );
  }

  // Fail-closed loading / error / mismatch
  assert.equal(canShowPushToTally({ ...base, outboundStatusLoading: true }), false);
  assert.equal(canShowPushToTally({ ...base, outboundStatusError: 'Tally sync status unavailable' }), false);
  assert.equal(canShowPushToTally({ ...base, currentBusinessId: 'other-biz' }), false);
  assert.equal(canShowPushToTally({ ...base, outboundEntitled: false }), false);

  // Duplicate prevention for every operation status
  for (const status of ['pending', 'claimed', 'verifying', 'succeeded', 'retryable_failed', 'dead_letter', 'cancelled'] as const) {
    assert.equal(
      canShowPushToTally({ ...base, operation: makeOp({ status }) }),
      false,
      `Push to Tally must stay hidden when persisted status is ${status}`,
    );
  }
});

test('Payments.tsx invalidates stale requests before early return on missing currentBusiness and fetches connection readiness', () => {
  const paymentsSource = readFileSync(
    resolve(process.cwd(), 'src/pages/Payments.tsx'),
    'utf8',
  );
  const incrementIdx = paymentsSource.indexOf('const requestId = ++fetchRequestIdRef.current;');
  const earlyReturnIdx = paymentsSource.indexOf('if (!currentBusiness) {');
  assert.ok(incrementIdx !== -1 && earlyReturnIdx !== -1, 'fetchRequestIdRef increment and early return must exist');
  assert.ok(
    incrementIdx < earlyReturnIdx,
    'fetchRequestIdRef.current must increment BEFORE the !currentBusiness early return',
  );
  assert.match(paymentsSource, /\.from\(['"]integration_connections['"]\)/);
  assert.match(paymentsSource, /\.select\(['"]id, provider, status, external_company_id['"]\)/);
  assert.match(paymentsSource, /\.from\(['"]tally_outbound_operations['"]\)/);
  assert.match(paymentsSource, /\.eq\(['"]business_id['"],\s*targetBusinessId\)/);
  assert.match(paymentsSource, /await fetchData\(\);/);
  assert.doesNotMatch(paymentsSource, /service_role/);
});
