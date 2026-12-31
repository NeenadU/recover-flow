import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { refreshConnectionStatusAfterResolution } from '../../tally/reconciliationRefresh.ts';

test('refreshConnectionStatusAfterResolution skips RPC when business or connection ID is missing', async () => {
  let called = false;
  const client = {
    async rpc() {
      called = true;
      return { data: null, error: null };
    },
  };

  const r1 = await refreshConnectionStatusAfterResolution(client, '', 'conn-1');
  const r2 = await refreshConnectionStatusAfterResolution(client, 'biz-1', null);
  assert.equal(called, false);
  assert.equal(r1.attempted, false);
  assert.equal(r2.attempted, false);
});

test('refreshConnectionStatusAfterResolution reports changed=false when blockers remain', async () => {
  const calls: Array<{ fn: string; params: { p_business_id: string; p_connection_id: string } }> = [];
  const client = {
    async rpc(fn: string, params: { p_business_id: string; p_connection_id: string }) {
      calls.push({ fn, params });
      return {
        data: {
          changed: false,
          previous_status: 'reconciliation_required',
          status: 'reconciliation_required',
          reason: 'blockers_remaining',
          open_issues: 1,
          pending_conflicts: 0,
        },
        error: null,
      };
    },
  };

  const res = await refreshConnectionStatusAfterResolution(client, 'biz-1', 'conn-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, 'refresh_tally_connection_reconciliation_status');
  assert.deepEqual(calls[0].params, { p_business_id: 'biz-1', p_connection_id: 'conn-1' });
  assert.equal(res.attempted, true);
  assert.equal(res.changed, false);
  assert.equal(res.status, 'reconciliation_required');
  assert.equal(res.errorMessage, null);
});

test('refreshConnectionStatusAfterResolution reports changed=true when last blocker clears', async () => {
  const client = {
    async rpc() {
      return {
        data: {
          changed: true,
          previous_status: 'reconciliation_required',
          status: 'connected',
          reason: 'all_blockers_cleared',
          open_issues: 0,
          pending_conflicts: 0,
        },
        error: null,
      };
    },
  };

  const res = await refreshConnectionStatusAfterResolution(client, 'biz-1', 'conn-1');
  assert.equal(res.attempted, true);
  assert.equal(res.changed, true);
  assert.equal(res.status, 'connected');
  assert.equal(res.errorMessage, null);
});

test('refreshConnectionStatusAfterResolution surfaces RPC errors without falsely claiming success', async () => {
  const client = {
    async rpc() {
      return { data: null, error: { message: 'Permission denied' } };
    },
  };

  const res = await refreshConnectionStatusAfterResolution(client, 'biz-1', 'conn-1');
  assert.equal(res.attempted, true);
  assert.equal(res.changed, false);
  assert.equal(res.status, null);
  assert.equal(res.errorMessage, 'Permission denied');
});

test('IntegrationsTab wires refreshConnectionStatusAfterResolution into issue, conflict, stale sync recovery, and manual refresh handlers', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/components/settings/IntegrationsTab.tsx'), 'utf8');
  assert.match(src, /handleUpdateIssueStatus[\s\S]*?refreshConnectionStatusAfterResolution/);
  assert.match(src, /handleResolveConflict[\s\S]*?refreshConnectionStatusAfterResolution/);
  assert.match(src, /handleConfirmRecoverStaleSync[\s\S]*?recover_stale_sync_run[\s\S]*?refreshConnectionStatusAfterResolution/);
  assert.match(src, /handleManualRefreshConnectionStatus[\s\S]*?refreshConnectionStatusAfterResolution/);
  assert.match(src, /isBusinessAdmin && connection\?\.id && connection\.status === 'reconciliation_required'[\s\S]*?Refresh Connection Status/);
});
