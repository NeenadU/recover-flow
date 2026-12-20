import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT_DIR = path.resolve(process.cwd());

interface FilterOp {
  type: 'eq' | 'neq' | 'gt' | 'in' | 'is';
  col: string;
  val: unknown;
}

interface MockDbState {
  sync_agents: Array<Record<string, unknown>>;
  integration_connections: Array<Record<string, unknown>>;
  sync_logs: Array<Record<string, unknown>>;
  reconciliation_issues: Array<Record<string, unknown>>;
  sync_field_conflicts: Array<Record<string, unknown>>;
  recordedUpdates: Array<{ table: string; payload: Record<string, unknown>; filters: FilterOp[] }>;
  recordedRpcs?: Array<{ fn: string; args: Record<string, unknown> }>;
  failOn?: {
    syncLogsUpdate?: string;
    reconciliationCount?: string;
    connectionsUpdate?: string;
  };
}

function createMockSupabaseAdmin(state: MockDbState) {
  return {
    rpc(fn: string, args: Record<string, unknown>) {
      if (!state.recordedRpcs) state.recordedRpcs = [];
      state.recordedRpcs.push({ fn, args });
      if (fn === 'sync_complete_run') {
        if (state.failOn?.syncLogsUpdate) {
          return Promise.resolve({ data: null, error: { message: state.failOn.syncLogsUpdate } });
        }
        if (state.failOn?.reconciliationCount) {
          return Promise.resolve({ data: null, error: { message: state.failOn.reconciliationCount } });
        }
        if (state.failOn?.connectionsUpdate) {
          return Promise.resolve({ data: null, error: { message: state.failOn.connectionsUpdate } });
        }
        const log = state.sync_logs.find(
          (l) =>
            l.id === args.p_sync_log_id &&
            l.business_id === args.p_business_id &&
            l.connection_id === args.p_connection_id
        );
        const conn = state.integration_connections.find(
          (c) => c.id === args.p_connection_id && c.business_id === args.p_business_id
        );
        if (!log || !conn) {
          return Promise.resolve({ data: { status: 'not_found' }, error: null });
        }
        const runStatus = String(args.p_status || '');
        if (log.status !== 'running') {
          if (log.status === runStatus) {
            const openIssues = state.reconciliation_issues.filter(
              (r) => r.business_id === args.p_business_id && r.status === 'open'
            ).length;
            const pendingConflicts = state.sync_field_conflicts.filter(
              (r) => r.business_id === args.p_business_id && r.status === 'pending'
            ).length;
            const nextConnStatus =
              runStatus === 'failed'
                ? 'sync_failed'
                : openIssues + pendingConflicts > 0
                  ? 'reconciliation_required'
                  : 'connected';
            return Promise.resolve({
              data: { status: 'ok', idempotent: true, connection_status: nextConnStatus },
              error: null,
            });
          }
          return Promise.resolve({
            data: {
              status: 'conflict',
              existing_status: log.status,
              requested_status: runStatus,
            },
            error: null,
          });
        }
        log.status = runStatus;
        log.completed_at = new Date().toISOString();
        const openIssues = state.reconciliation_issues.filter(
          (r) => r.business_id === args.p_business_id && r.status === 'open'
        ).length;
        const pendingConflicts = state.sync_field_conflicts.filter(
          (r) => r.business_id === args.p_business_id && r.status === 'pending'
        ).length;
        const nextConnStatus =
          runStatus === 'failed'
            ? 'sync_failed'
            : openIssues + pendingConflicts > 0
              ? 'reconciliation_required'
              : 'connected';
        conn.status = nextConnStatus;
        conn.last_error =
          runStatus === 'failed' ? 'Tally sync failed. Check the local agent logs for details.' : null;
        if (runStatus !== 'failed') conn.last_sync_at = new Date().toISOString();
        conn.updated_at = new Date().toISOString();
        return Promise.resolve({
          data: { status: 'ok', connection_status: nextConnStatus },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: { message: `Unexpected RPC: ${fn}` } });
    },
    from(table: string) {
      const filters: FilterOp[] = [];
      let action: 'select' | 'update' = 'select';
      let updatePayload: Record<string, unknown> | null = null;
      let wantCount = false;
      let selectCols: string | null = null;

      const projectRow = (row: Record<string, unknown>): Record<string, unknown> => {
        if (!selectCols || selectCols.trim() === '*') return { ...row };
        const cols = selectCols
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const projected: Record<string, unknown> = {};
        for (const col of cols) {
          projected[col] = row[col];
        }
        return projected;
      };

      const execute = () => {
        const rows = (state[table as keyof MockDbState] as Array<Record<string, unknown>> | undefined) || [];
        const matched = rows.filter((row) =>
          filters.every((f) => {
            if (f.type === 'eq') return row[f.col] === f.val;
            if (f.type === 'neq') return row[f.col] !== f.val;
            if (f.type === 'is') return row[f.col] === f.val;
            return true;
          })
        );

        if (action === 'update' && updatePayload) {
          if (table === 'sync_logs' && state.failOn?.syncLogsUpdate) {
            return { data: null, error: { message: state.failOn.syncLogsUpdate } };
          }
          if (table === 'integration_connections' && state.failOn?.connectionsUpdate) {
            return { data: null, error: { message: state.failOn.connectionsUpdate } };
          }
          state.recordedUpdates.push({
            table,
            payload: { ...updatePayload },
            filters: [...filters],
          });
          for (const row of matched) {
            Object.assign(row, updatePayload);
          }
          return {
            data: selectCols ? matched.map(projectRow) : null,
            error: null,
          };
        }

        if (
          (table === 'reconciliation_issues' || table === 'sync_field_conflicts') &&
          state.failOn?.reconciliationCount
        ) {
          return { count: null, data: null, error: { message: state.failOn.reconciliationCount } };
        }

        return {
          data: matched.map(projectRow),
          count: wantCount ? matched.length : matched.length,
          error: null,
        };
      };

      const builder = {
        select(cols?: string, opts?: { count?: string; head?: boolean }) {
          if (cols !== undefined) selectCols = cols;
          if (opts?.count === 'exact') wantCount = true;
          return builder;
        },
        update(payload: Record<string, unknown>) {
          action = 'update';
          updatePayload = payload;
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push({ type: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: unknown) {
          filters.push({ type: 'neq', col, val });
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push({ type: 'gt', col, val });
          return builder;
        },
        in(col: string, val: unknown) {
          filters.push({ type: 'in', col, val });
          return builder;
        },
        is(col: string, val: unknown) {
          filters.push({ type: 'is', col, val });
          return builder;
        },
        single() {
          const res = execute();
          if (res.error) return Promise.resolve({ data: null, error: res.error });
          const rows = Array.isArray(res.data) ? res.data : [];
          if (rows.length !== 1) {
            return Promise.resolve({ data: null, error: { message: 'Expected single row' } });
          }
          return Promise.resolve({ data: rows[0], error: null });
        },
        maybeSingle() {
          const res = execute();
          if (res.error) return Promise.resolve({ data: null, error: res.error });
          if (!Array.isArray(res.data)) {
            return Promise.resolve({ data: null, error: { message: 'select() required before maybeSingle()' } });
          }
          if (res.data.length > 1) {
            return Promise.resolve({ data: null, error: { message: 'Multiple rows returned' } });
          }
          return Promise.resolve({ data: res.data[0] ?? null, error: null });
        },
        then(onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
          return Promise.resolve(execute()).then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
  };
}

function loadTallySyncHandler(getDbState: () => MockDbState) {
  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const moduleCache = new Map<string, Record<string, unknown>>();

  const compileAndRun = (absPath: string): Record<string, unknown> => {
    const normalizedPath = path.resolve(absPath);
    if (moduleCache.has(normalizedPath)) {
      return moduleCache.get(normalizedPath)!;
    }

    const source = fs.readFileSync(normalizedPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: normalizedPath,
    }).outputText;

    const mod: { exports: Record<string, unknown> } = { exports: {} };
    moduleCache.set(normalizedPath, mod.exports);

    const localRequire = (specifier: string) => {
      if (specifier.startsWith('https://esm.sh/@supabase/supabase-js')) {
        return {
          createClient: () => createMockSupabaseAdmin(getDbState()),
        };
      }
      if (specifier.startsWith('.')) {
        const resolved = path.resolve(path.dirname(normalizedPath), specifier);
        return compileAndRun(resolved);
      }
      throw new Error(`Unexpected import in edge handler: ${specifier}`);
    };

    const sandbox = {
      exports: mod.exports,
      module: mod,
      require: localRequire,
      Request,
      Response,
      Headers,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      crypto: globalThis.crypto,
      console: {
        log: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      Deno: {
        env: {
          get(name: string) {
            if (name === 'SUPABASE_URL') return 'https://example.supabase.co';
            if (name === 'SUPABASE_SERVICE_ROLE_KEY') return 'sb_test_mock_service_key_only';
            return undefined;
          },
        },
        serve(fn: (req: Request) => Promise<Response>) {
          capturedHandler = fn;
        },
      },
    };

    vm.runInNewContext(transpiled, sandbox, { filename: normalizedPath });
    return mod.exports;
  };

  compileAndRun(path.join(ROOT_DIR, 'supabase', 'functions', 'tally-sync', 'index.ts'));
  assert.ok(capturedHandler, 'Expected Deno.serve handler to be registered');
  return capturedHandler!;
}

const VALID_AGENT_TOKEN = 'rfa_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const VALID_TOKEN_HASH = crypto.createHash('sha256').update(VALID_AGENT_TOKEN).digest('hex');

function createFixtureState(overrides?: Partial<MockDbState>): MockDbState {
  return {
    sync_agents: [
      {
        id: 'agent-1',
        business_id: 'biz-1',
        connection_id: 'conn-1',
        agent_name: 'Desktop-1',
        status: 'active',
        token_hash: VALID_TOKEN_HASH,
      },
    ],
    integration_connections: [
      {
        id: 'conn-1',
        business_id: 'biz-1',
        status: 'syncing',
        external_company_id: 'comp-1',
        external_company_name: 'Test Corp',
        configuration: {},
        last_error: 'Stale previous error',
        last_sync_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'conn-other-biz',
        business_id: 'biz-2',
        status: 'connected',
        external_company_id: 'comp-2',
        external_company_name: 'Other Corp',
        configuration: {},
        last_error: 'Untouched other biz error',
      },
    ],
    sync_logs: [
      {
        id: 'log-1',
        business_id: 'biz-1',
        connection_id: 'conn-1',
        status: 'running',
        completed_at: null,
      },
      {
        id: 'log-other-conn',
        business_id: 'biz-1',
        connection_id: 'conn-2',
        status: 'running',
        completed_at: null,
      },
      {
        id: 'log-other-biz',
        business_id: 'biz-2',
        connection_id: 'conn-other-biz',
        status: 'running',
        completed_at: null,
      },
    ],
    reconciliation_issues: [],
    sync_field_conflicts: [],
    recordedUpdates: [],
    ...overrides,
  };
}

async function invokeCompleteRun(
  handler: (req: Request) => Promise<Response>,
  body: Record<string, unknown>
) {
  const req = new Request('https://example.supabase.co/functions/v1/tally-sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_AGENT_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'complete_run', ...body }),
  });
  const res = await handler(req);
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('complete_run never stores malicious Bearer token or DB connection string and stores fixed message on failed', async () => {
  let state = createFixtureState();
  const handler = loadTallySyncHandler(() => state);

  // 1. Malicious Bearer token error_message
  const bearerResp = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'failed',
    error_message: 'Upstream failed with Authorization: Bearer tok_secret_live_123456',
  });
  assert.equal(bearerResp.status, 200);
  assert.equal(bearerResp.json.connection_status, 'sync_failed');
  assert.equal(
    state.integration_connections[0].last_error,
    'Tally sync failed. Check the local agent logs for details.'
  );
  assert.equal(JSON.stringify(bearerResp.json).includes('tok_secret_live_123456'), false);

  // 2. Malicious PostgreSQL connection string error_message
  state = createFixtureState();
  const dbConnResp = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'failed',
    error_message: 'postgresql://postgres:VerySecretPw99@internal.db:5432/postgres crashed',
  });
  assert.equal(dbConnResp.status, 200);
  assert.equal(
    state.integration_connections[0].last_error,
    'Tally sync failed. Check the local agent logs for details.'
  );
  assert.equal(JSON.stringify(state.integration_connections[0]).includes('VerySecretPw99'), false);
  assert.equal(state.sync_logs[0].status, 'failed');
});

test('complete_run clears last_error on completed and partial statuses and sets correct connection status', async () => {
  let state = createFixtureState();
  const handler = loadTallySyncHandler(() => state);

  const completedResp = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'completed',
    error_message: 'Untrusted injected text should be ignored',
  });
  assert.equal(completedResp.status, 200);
  assert.equal(completedResp.json.connection_status, 'connected');
  assert.equal(state.integration_connections[0].last_error, null);
  assert.equal(state.sync_logs[0].status, 'completed');

  state = createFixtureState({
    reconciliation_issues: [{ id: 'iss-1', business_id: 'biz-1', status: 'open' }],
  });
  const partialResp = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'partial',
    error_message: 'Bearer leaked_token_xyz',
  });
  assert.equal(partialResp.status, 200);
  assert.equal(partialResp.json.connection_status, 'reconciliation_required');
  assert.equal(state.integration_connections[0].last_error, null);
  assert.equal(state.sync_logs[0].status, 'partial');
});

test('complete_run allows identical duplicate completion and rejects conflicting terminal status', async () => {
  const state = createFixtureState();
  state.sync_logs[0].status = 'completed';
  const handler = loadTallySyncHandler(() => state);

  const duplicate = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'completed',
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.connection_status, 'connected');
  assert.equal(state.sync_logs[0].status, 'completed');

  const conflict = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'partial',
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.existing_status, 'completed');
  assert.equal(state.sync_logs[0].status, 'completed');
});

test('complete_run rejects unsupported statuses with HTTP 400 and preserves existing DB state', async () => {
  const state = createFixtureState();
  const handler = loadTallySyncHandler(() => state);

  for (const badStatus of ['hacked', '', null, 123, 'running']) {
    const resp = await invokeCompleteRun(handler, {
      sync_log_id: 'log-1',
      status: badStatus,
      error_message: 'Bearer should_never_save',
    });
    assert.equal(resp.status, 400);
    assert.equal(resp.json.error, 'Unsupported sync run status');
  }
  assert.equal(state.recordedUpdates.length, 0);
  assert.equal(state.integration_connections[0].last_error, 'Stale previous error');
});

test('complete_run requires non-empty sync_log_id (HTTP 400) and rejects nonexistent or cross-tenant/connection logs (HTTP 404)', async () => {
  // 1. Missing, empty, whitespace-only, or non-string sync_log_id -> HTTP 400 without touching DB
  for (const badBody of [
    { status: 'completed' },
    { sync_log_id: '', status: 'completed' },
    { sync_log_id: '   ', status: 'failed' },
    { sync_log_id: null, status: 'completed' },
    { sync_log_id: 12345, status: 'completed' },
  ]) {
    const state = createFixtureState();
    const handler = loadTallySyncHandler(() => state);
    const resp = await invokeCompleteRun(handler, badBody);
    assert.equal(resp.status, 400);
    assert.equal(resp.json.error, 'sync_log_id is required');
    assert.equal(state.recordedUpdates.length, 0);
    assert.equal(state.integration_connections[0].status, 'syncing');
    assert.equal(state.integration_connections[0].last_error, 'Stale previous error');
  }

  // 2. Nonexistent, other-business, and same-business/other-connection sync_log_id -> HTTP 404 without updating integration_connections
  for (const badLogId of ['log-does-not-exist', 'log-other-biz', 'log-other-conn']) {
    const state = createFixtureState();
    const handler = loadTallySyncHandler(() => state);
    const resp = await invokeCompleteRun(handler, {
      sync_log_id: badLogId,
      status: 'completed',
    });
    assert.equal(resp.status, 404, `Expected 404 for ${badLogId}`);
    assert.equal(resp.json.error, 'Sync run log not found');
    assert.equal(
      state.recordedUpdates.some((u) => u.table === 'integration_connections'),
      false,
      `integration_connections must NOT be updated for ${badLogId}`
    );
    assert.equal(state.integration_connections[0].status, 'syncing');
    assert.equal(state.integration_connections[0].last_error, 'Stale previous error');
    assert.equal(state.sync_logs.find((l) => l.id === 'log-other-biz')?.status, 'running');
    assert.equal(state.sync_logs.find((l) => l.id === 'log-other-conn')?.status, 'running');
    assert.equal(state.integration_connections[1].last_error, 'Untouched other biz error');
  }
});

test('complete_run preserves strict business_id and connection_id scoping and sanitizes DB mutation failures', async () => {
  // 1. Valid matching sync_log_id completes and enforces business_id + connection_id filters on both tables
  let state = createFixtureState();
  const handler = loadTallySyncHandler(() => state);

  const validResp = await invokeCompleteRun(handler, {
    sync_log_id: 'log-1',
    status: 'completed',
  });
  assert.equal(validResp.status, 200);
  assert.equal(validResp.json.connection_status, 'connected');
  assert.equal(state.sync_logs[0].status, 'completed');
  assert.equal(state.integration_connections[0].status, 'connected');
  assert.equal(state.integration_connections[0].last_error, null);

  const rpcCall = state.recordedRpcs?.find((r) => r.fn === 'sync_complete_run');
  assert.ok(rpcCall);
  assert.equal(rpcCall.args.p_sync_log_id, 'log-1');
  assert.equal(rpcCall.args.p_business_id, 'biz-1');
  assert.equal(rpcCall.args.p_connection_id, 'conn-1');

  // 2. DB errors return HTTP 500 without leaking raw Postgres details
  state = createFixtureState({
    failOn: { syncLogsUpdate: 'postgres relation "public.sync_logs" permission denied for service_role' },
  });
  const syncErrResp = await invokeCompleteRun(handler, { sync_log_id: 'log-1', status: 'completed' });
  assert.equal(syncErrResp.status, 500);
  assert.equal(String(syncErrResp.json.error).includes('permission denied'), false);
  assert.equal(String(syncErrResp.json.error).includes('sync_logs'), false);

  state = createFixtureState({
    failOn: { connectionsUpdate: 'violates constraint "integration_connections_pkey" on postgres' },
  });
  const connErrResp = await invokeCompleteRun(handler, { sync_log_id: 'log-1', status: 'failed' });
  assert.equal(connErrResp.status, 500);
  assert.equal(String(connErrResp.json.error).includes('integration_connections_pkey'), false);
});
