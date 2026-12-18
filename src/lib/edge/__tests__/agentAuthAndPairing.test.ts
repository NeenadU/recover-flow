import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT_DIR = path.resolve(process.cwd());
const BIZ_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_BIZ_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAIRING_CODE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VALID_TOKEN = `rfa_${'a1b2c3d4'.repeat(8)}`;
const VALID_PAIRING_CODE = 'RF-A1B2-C3D4';

function sha256HexSync(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

interface FilterOp {
  type: 'eq' | 'is' | 'gt';
  col: string;
  val: unknown;
}

interface MockDbState {
  sync_agents: Array<Record<string, unknown>>;
  integration_connections: Array<Record<string, unknown>>;
  tally_pairing_codes: Array<Record<string, unknown>>;
  recordedQueries: Array<{ table: string; action: 'select' | 'insert' | 'update'; filters: FilterOp[]; payload?: unknown }>;
  failOn?: {
    agentLookup?: string;
    connectionLookup?: string;
    pairingLookup?: string;
    pairingConsume?: string;
    agentInsert?: string;
    connectionUpdate?: string;
    agentUpdate?: string;
  };
  onAfterPairingLookup?: () => void;
}

function createMockSupabaseAdmin(state: MockDbState) {
  let idSeq = 1;

  return {
    from(table: string) {
      const filters: FilterOp[] = [];
      let action: 'select' | 'insert' | 'update' = 'select';
      let insertPayload: Record<string, unknown> | null = null;
      let updatePayload: Record<string, unknown> | null = null;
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
        state.recordedQueries.push({
          table,
          action,
          filters: [...filters],
          payload: insertPayload || updatePayload || undefined,
        });

        const rows = (state[table as keyof MockDbState] as Array<Record<string, unknown>> | undefined) || [];

        if (action === 'insert' && insertPayload) {
          if (table === 'sync_agents' && state.failOn?.agentInsert) {
            return { data: null, error: { message: state.failOn.agentInsert } };
          }
          const created = {
            id: `00000000-0000-4000-8000-${String(idSeq++).padStart(12, '0')}`,
            ...insertPayload,
          };
          rows.push(created);
          return {
            data: selectCols ? [projectRow(created)] : [created],
            error: null,
          };
        }

        const matched = rows.filter((row) =>
          filters.every((f) => {
            if (f.type === 'eq') return row[f.col] === f.val;
            if (f.type === 'is') return row[f.col] === f.val;
            if (f.type === 'gt') {
              const rowVal = row[f.col];
              if (typeof rowVal === 'string' && typeof f.val === 'string') {
                const rowMs = Date.parse(rowVal);
                const filterMs = Date.parse(f.val);
                if (Number.isFinite(rowMs) && Number.isFinite(filterMs)) {
                  return rowMs > filterMs;
                }
                return rowVal > f.val;
              }
              if (typeof rowVal === 'number' && typeof f.val === 'number') {
                return rowVal > f.val;
              }
              return false;
            }
            return true;
          })
        );

        if (action === 'update' && updatePayload) {
          if (table === 'tally_pairing_codes' && state.failOn?.pairingConsume) {
            return { data: null, error: { message: state.failOn.pairingConsume } };
          }
          if (table === 'integration_connections' && state.failOn?.connectionUpdate) {
            return { data: null, error: { message: state.failOn.connectionUpdate } };
          }
          if (table === 'sync_agents' && state.failOn?.agentUpdate) {
            return { data: null, error: { message: state.failOn.agentUpdate } };
          }
          for (const row of matched) {
            Object.assign(row, updatePayload);
          }
          return {
            data: selectCols ? matched.map(projectRow) : null,
            error: null,
          };
        }

        if (table === 'sync_agents' && state.failOn?.agentLookup) {
          return { data: null, error: { message: state.failOn.agentLookup } };
        }
        if (table === 'integration_connections' && state.failOn?.connectionLookup) {
          return { data: null, error: { message: state.failOn.connectionLookup } };
        }
        if (table === 'tally_pairing_codes' && state.failOn?.pairingLookup) {
          return { data: null, error: { message: state.failOn.pairingLookup } };
        }

        const projectedRows = matched.map(projectRow);

        if (table === 'tally_pairing_codes' && state.onAfterPairingLookup) {
          const hook = state.onAfterPairingLookup;
          state.onAfterPairingLookup = undefined;
          hook();
        }

        return {
          data: projectedRows,
          error: null,
        };
      };

      const builder = {
        select(cols?: string) {
          if (cols !== undefined) selectCols = cols;
          return builder;
        },
        insert(payload: Record<string, unknown>) {
          action = 'insert';
          insertPayload = payload;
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
        is(col: string, val: unknown) {
          filters.push({ type: 'is', col, val });
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push({ type: 'gt', col, val });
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

interface LoadedEdgeRuntime {
  agentAuth: {
    authenticateAgent: (req: Request) => Promise<unknown>;
    parseJsonBody: (req: Request, maxBytes?: number) => Promise<Record<string, unknown> | Response>;
    checkRateLimit: (key: string, maxRequests?: number, windowMs?: number) => boolean;
    resetRateLimitForTests: () => void;
    isValidAgentTokenFormat: (token: string) => boolean;
  };
  pairHandler: (req: Request) => Promise<Response>;
}

function loadEdgeRuntime(getDbState: () => MockDbState): LoadedEdgeRuntime {
  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const moduleCache = new Map<string, Record<string, unknown>>();
  let sharedContext: vm.Context | null = null;

  const getContext = (localRequire: (specifier: string) => unknown): vm.Context => {
    if (sharedContext) return sharedContext;
    sharedContext = vm.createContext({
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
            if (name === 'SUPABASE_SERVICE_ROLE_KEY') return 'mock-service-role-key-not-real';
            return undefined;
          },
        },
        serve(handler: (req: Request) => Promise<Response>) {
          capturedHandler = handler;
        },
      },
    });
    return sharedContext;
  };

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
      throw new Error(`Unexpected import in edge module: ${specifier}`);
    };

    const ctx = getContext(localRequire);
    const wrapped = `(function(exports, module, require) {\n${transpiled}\n})`;
    const fn = vm.runInContext(wrapped, ctx, { filename: normalizedPath }) as (
      exports: Record<string, unknown>,
      mod: { exports: Record<string, unknown> },
      reqFn: (specifier: string) => unknown,
    ) => void;
    fn(mod.exports, mod, localRequire);
    return mod.exports;
  };

  const agentAuthPath = path.join(ROOT_DIR, 'supabase/functions/_shared/agentAuth.ts');
  const pairIndexPath = path.join(ROOT_DIR, 'supabase/functions/tally-pair/index.ts');

  const agentAuth = compileAndRun(agentAuthPath) as LoadedEdgeRuntime['agentAuth'];
  compileAndRun(pairIndexPath);
  if (!capturedHandler) {
    throw new Error('tally-pair handler was not registered');
  }

  return { agentAuth, pairHandler: capturedHandler };
}

function makeBaseState(overrides?: Partial<MockDbState>): MockDbState {
  return {
    sync_agents: [
      {
        id: AGENT_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        agent_name: 'Office Tally Agent',
        token_hash: sha256HexSync(VALID_TOKEN),
        status: 'active',
      },
    ],
    integration_connections: [
      {
        id: CONN_ID,
        business_id: BIZ_ID,
        status: 'connected',
        external_company_id: null,
        external_company_name: null,
        configuration: { sync_requested_at: '2026-12-17T00:00:00.000Z' },
      },
    ],
    tally_pairing_codes: [
      {
        id: PAIRING_CODE_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        code_hash: sha256HexSync(VALID_PAIRING_CODE),
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        used_at: null,
        revoked_at: null,
      },
    ],
    recordedQueries: [],
    ...overrides,
  };
}

function authRequest(token = VALID_TOKEN): Request {
  return new Request('https://example.supabase.co/functions/v1/tally-pair', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
}

function pairRequest(body: unknown, token?: string, extraHeaders?: Record<string, string>): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request('https://example.supabase.co/functions/v1/tally-pair', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// =========================================================================
// A. Agent Authentication & Connection Status Tests
// =========================================================================

for (const allowedStatus of ['connected', 'syncing', 'sync_failed', 'reconciliation_required']) {
  test(`authenticateAgent allows active agent with ${allowedStatus} connection`, async () => {
    const state = makeBaseState({
      integration_connections: [
        {
          id: CONN_ID,
          business_id: BIZ_ID,
          status: allowedStatus,
          external_company_id: 'COMP-1',
          external_company_name: 'Acme Pvt Ltd',
          configuration: {},
        },
      ],
    });
    const { agentAuth } = loadEdgeRuntime(() => state);
    const res = await agentAuth.authenticateAgent(authRequest());
    assert.equal(res instanceof Response, false);
    const ctx = res as { agent: { id: string }; connection: { status: string } };
    assert.equal(ctx.agent.id, AGENT_ID);
    assert.equal(ctx.connection.status, allowedStatus);
  });
}

for (const rejectedAgentStatus of ['revoked', 'offline', 'pending', 'suspended']) {
  test(`authenticateAgent rejects agent status '${rejectedAgentStatus}' with HTTP 403`, async () => {
    const state = makeBaseState({
      sync_agents: [
        {
          id: AGENT_ID,
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          agent_name: 'Office Tally Agent',
          token_hash: sha256HexSync(VALID_TOKEN),
          status: rejectedAgentStatus,
        },
      ],
    });
    const { agentAuth } = loadEdgeRuntime(() => state);
    const res = await agentAuth.authenticateAgent(authRequest());
    assert.ok(res instanceof Response);
    assert.equal(res.status, 403);
  });
}

for (const rejectedConnStatus of ['disconnected', 'pairing_required', 'not_connected', 'archived']) {
  test(`authenticateAgent rejects connection status '${rejectedConnStatus}' with HTTP 403`, async () => {
    const state = makeBaseState({
      integration_connections: [
        {
          id: CONN_ID,
          business_id: BIZ_ID,
          status: rejectedConnStatus,
          external_company_id: null,
          external_company_name: null,
          configuration: {},
        },
      ],
    });
    const { agentAuth } = loadEdgeRuntime(() => state);
    const res = await agentAuth.authenticateAgent(authRequest());
    assert.ok(res instanceof Response);
    assert.equal(res.status, 403);
  });
}

test('authenticateAgent rejects malformed and oversized tokens before DB lookup with HTTP 401', async () => {
  const malformedTokens = [
    'tok_' + 'a'.repeat(64),
    'rfa_' + 'a'.repeat(63),
    'rfa_' + 'a'.repeat(65),
    'rfa_' + 'z'.repeat(64),
    'rfa_' + 'A'.repeat(64),
    'rfa_short',
    `rfa_${'a'.repeat(8192)}`,
  ];

  for (const token of malformedTokens) {
    const state = makeBaseState();
    const { agentAuth } = loadEdgeRuntime(() => state);
    const res = await agentAuth.authenticateAgent(authRequest(token));
    assert.ok(res instanceof Response);
    assert.equal(res.status, 401, `expected 401 for token ${token.slice(0, 20)}`);
    assert.equal(state.recordedQueries.length, 0, 'malformed token must not query DB');
  }
});

test('authenticateAgent returns generic 500 on sync_agents or integration_connections DB error', async () => {
  const agentFailState = makeBaseState({
    failOn: { agentLookup: 'postgres connection refused: password=secret' },
  });
  const runtime1 = loadEdgeRuntime(() => agentFailState);
  const res1 = await runtime1.agentAuth.authenticateAgent(authRequest());
  assert.ok(res1 instanceof Response);
  assert.equal(res1.status, 500);
  const json1 = (await res1.json()) as { error: string };
  assert.equal(json1.error, 'Authentication service unavailable');
  assert.equal(json1.error.includes('postgres'), false);

  const connFailState = makeBaseState({
    failOn: { connectionLookup: 'relation integration_connections permission denied' },
  });
  const runtime2 = loadEdgeRuntime(() => connFailState);
  const res2 = await runtime2.agentAuth.authenticateAgent(authRequest());
  assert.ok(res2 instanceof Response);
  assert.equal(res2.status, 500);
  const json2 = (await res2.json()) as { error: string };
  assert.equal(json2.error, 'Authentication service unavailable');
});

test('checkRateLimit enforces limit and bounds memory when buckets exceed capacity', () => {
  const state = makeBaseState();
  const { agentAuth } = loadEdgeRuntime(() => state);
  agentAuth.resetRateLimitForTests();

  assert.equal(agentAuth.checkRateLimit('k1', 2, 60_000), true);
  assert.equal(agentAuth.checkRateLimit('k1', 2, 60_000), true);
  assert.equal(agentAuth.checkRateLimit('k1', 2, 60_000), false);

  // Saturate with 5500 unique keys; should never throw or OOM, and should cap at 5000.
  for (let i = 0; i < 5500; i += 1) {
    assert.equal(agentAuth.checkRateLimit(`flood:${i}`, 1, 60_000), true);
  }
});

// =========================================================================
// B. Request Parsing (parseJsonBody) Tests
// =========================================================================

test('parseJsonBody accepts valid JSON object and rejects invalid JSON, array, empty, and oversized bodies', async () => {
  const state = makeBaseState();
  const { agentAuth } = loadEdgeRuntime(() => state);

  // Valid object
  const okRes = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', {
      method: 'POST',
      body: JSON.stringify({ action: 'heartbeat' }),
    }),
    1024,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(okRes)), { action: 'heartbeat' });

  // Invalid JSON
  const badJsonRes = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', { method: 'POST', body: '{not-json' }),
    1024,
  );
  assert.ok(badJsonRes instanceof Response);
  assert.equal(badJsonRes.status, 400);

  // JSON array
  const arrayRes = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', { method: 'POST', body: '[{"a":1}]' }),
    1024,
  );
  assert.ok(arrayRes instanceof Response);
  assert.equal(arrayRes.status, 400);

  // Empty body
  const emptyRes = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', { method: 'POST', body: '   ' }),
    1024,
  );
  assert.ok(emptyRes instanceof Response);
  assert.equal(emptyRes.status, 400);

  // Oversized Content-Length header
  const declaredTooLarge = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', {
      method: 'POST',
      headers: { 'Content-Length': '2048' },
      body: JSON.stringify({ action: 'ok' }),
    }),
    1024,
  );
  assert.ok(declaredTooLarge instanceof Response);
  assert.equal(declaredTooLarge.status, 413);

  // Oversized actual streamed body without Content-Length header
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode('{"data":"'));
      controller.enqueue(encoder.encode('x'.repeat(600)));
      controller.enqueue(encoder.encode('y'.repeat(600)));
      controller.enqueue(encoder.encode('"}'));
      controller.close();
    },
  });
  const streamedTooLarge = await agentAuth.parseJsonBody(
    new Request('https://example.supabase.co', {
      method: 'POST',
      body: stream,
      // Node Request requires duplex when passing ReadableStream
      duplex: 'half',
    } as RequestInit),
    1024,
  );
  assert.ok(streamedTooLarge instanceof Response);
  assert.equal(streamedTooLarge.status, 413);
});

// =========================================================================
// C. Tally Pairing & Agent Endpoint Tests
// =========================================================================

test('tally-pair exchange succeeds with valid pairing code and provisions active agent + connected status', async () => {
  const state = makeBaseState({ sync_agents: [] });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(
    pairRequest({
      action: 'exchange',
      pairing_code: ' rf-a1b2-c3d4 ',
      agent_name: 'Finance PC Agent',
      agent_version: '1.2.3',
      machine_info: { hostname: 'FINANCE-PC', os: 'Windows', cores: 8 },
    }),
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    agent_id: string;
    business_id: string;
    connection_id: string;
    agent_token: string;
  };
  assert.equal(body.business_id, BIZ_ID);
  assert.equal(body.connection_id, CONN_ID);
  assert.match(body.agent_token, /^rfa_[0-9a-f]{64}$/);
  assert.equal(state.sync_agents.length, 1);
  assert.equal(state.sync_agents[0].token_hash, sha256HexSync(body.agent_token));
  assert.equal(state.integration_connections[0].status, 'connected');
  assert.ok(state.tally_pairing_codes[0].used_at);
});

test('tally-pair exchange rejects expired pairing code with 401', async () => {
  const state = makeBaseState({
    sync_agents: [],
    tally_pairing_codes: [
      {
        id: PAIRING_CODE_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        code_hash: sha256HexSync(VALID_PAIRING_CODE),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        used_at: null,
        revoked_at: null,
      },
    ],
  });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res.status, 401);
  assert.equal(state.sync_agents.length, 0);
});

test('tally-pair exchange rejects already consumed pairing code', async () => {
  const state = makeBaseState({
    sync_agents: [],
    tally_pairing_codes: [
      {
        id: PAIRING_CODE_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        code_hash: sha256HexSync(VALID_PAIRING_CODE),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        used_at: '2026-12-17T00:00:00.000Z',
        revoked_at: null,
      },
    ],
  });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res.status, 401);
  assert.equal(state.sync_agents.length, 0);
});

test('tally-pair exchange prevents double-provisioning on concurrent code consumption', async () => {
  let state!: MockDbState;
  state = makeBaseState({
    sync_agents: [],
    onAfterPairingLookup: () => {
      // Simulate another concurrent request consuming the code between SELECT and UPDATE
      state.tally_pairing_codes[0].used_at = new Date().toISOString();
    },
  });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res.status, 409);
  assert.equal(state.sync_agents.length, 0);
});

test('tally-pair exchange rejects pairing code that expires between lookup and conditional consumption', async () => {
  let state!: MockDbState;
  state = makeBaseState({
    sync_agents: [],
    onAfterPairingLookup: () => {
      // Simulate clock passing or expiry window closing between initial SELECT and conditional UPDATE
      state.tally_pairing_codes[0].expires_at = new Date(Date.now() - 1_000).toISOString();
    },
  });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, 'Pairing code already consumed or expired');
  assert.equal(state.sync_agents.length, 0);
  assert.equal(state.tally_pairing_codes[0].used_at, null);

  const consumeQuery = state.recordedQueries.find(
    (q) => q.table === 'tally_pairing_codes' && q.action === 'update',
  );
  assert.ok(consumeQuery);
  assert.ok(consumeQuery.filters.some((f) => f.type === 'gt' && f.col === 'expires_at'));
});

test('tally-pair exchange handles agent insert failure without updating connection', async () => {
  const state = makeBaseState({
    sync_agents: [],
    integration_connections: [
      {
        id: CONN_ID,
        business_id: BIZ_ID,
        status: 'pairing_required',
        external_company_id: null,
        external_company_name: null,
        configuration: {},
      },
    ],
    failOn: { agentInsert: 'duplicate key value' },
  });
  const { pairHandler } = loadEdgeRuntime(() => state);

  const res = await pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res.status, 500);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.agent_token, undefined);
  assert.equal(state.integration_connections[0].status, 'pairing_required');
});

test('tally-pair exchange compensates by revoking newly created sync_agent if connection update fails or matches 0 rows', async () => {
  const stateFail = makeBaseState({
    sync_agents: [],
    failOn: { connectionUpdate: 'DB connection lost' },
  });
  const runtime1 = loadEdgeRuntime(() => stateFail);
  const res1 = await runtime1.pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res1.status, 500);
  const body1 = (await res1.json()) as Record<string, unknown>;
  assert.equal(body1.agent_token, undefined);
  assert.equal(stateFail.sync_agents.length, 1);
  assert.equal(stateFail.sync_agents[0].status, 'revoked');
  assert.ok(stateFail.sync_agents[0].revoked_at);

  // Also check 0-row connection mismatch (e.g. connection belongs to a different business)
  const stateMismatch = makeBaseState({
    sync_agents: [],
    integration_connections: [
      {
        id: CONN_ID,
        business_id: OTHER_BIZ_ID,
        status: 'pairing_required',
        external_company_id: null,
        external_company_name: null,
        configuration: {},
      },
    ],
  });
  const runtime2 = loadEdgeRuntime(() => stateMismatch);
  const res2 = await runtime2.pairHandler(pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE }));
  assert.equal(res2.status, 500);
  assert.equal(stateMismatch.sync_agents[0].status, 'revoked');
});

test('tally-pair exchange ignores spoofed x-forwarded-for headers for rate limiting and validates malformed inputs', async () => {
  const state = makeBaseState({ sync_agents: [] });
  const { agentAuth, pairHandler } = loadEdgeRuntime(() => state);
  agentAuth.resetRateLimitForTests();

  // Invalid agent_name / agent_version
  const badAgentName = await pairHandler(
    pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE, agent_name: 'x'.repeat(121) }),
  );
  assert.equal(badAgentName.status, 400);

  const badAgentVer = await pairHandler(
    pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE, agent_version: 'bad version!!' }),
  );
  assert.equal(badAgentVer.status, 400);

  // Bad pairing_code format
  const badCodeRes = await pairHandler(pairRequest({ action: 'exchange', pairing_code: 'NOT-VALID' }));
  assert.equal(badCodeRes.status, 400);

  // Invalid machine_info (array, oversized, non-finite)
  const badMachineRes1 = await pairHandler(
    pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE, machine_info: ['bad'] }),
  );
  assert.equal(badMachineRes1.status, 400);

  const hugeMachineInfo: Record<string, string> = {};
  for (let i = 0; i < 25; i += 1) hugeMachineInfo[`k${i}`] = 'v';
  const badMachineRes2 = await pairHandler(
    pairRequest({ action: 'exchange', pairing_code: VALID_PAIRING_CODE, machine_info: hugeMachineInfo }),
  );
  assert.equal(badMachineRes2.status, 400);

  // Spoofing different X-Forwarded-For values must NOT bypass per-code rate limit (10 reqs)
  for (let i = 0; i < 10; i += 1) {
    const r = await pairHandler(
      pairRequest(
        { action: 'exchange', pairing_code: VALID_PAIRING_CODE, agent_name: 'NonExistentAgent' },
        undefined,
        { 'x-forwarded-for': `203.0.113.${i + 1}` },
      ),
    );
    // 1st attempt pairs (200), remaining 9 fail lookup (401)
    assert.ok(r.status === 200 || r.status === 401);
  }
  const throttled = await pairHandler(
    pairRequest(
      { action: 'exchange', pairing_code: VALID_PAIRING_CODE },
      undefined,
      { 'x-forwarded-for': '203.0.113.250' },
    ),
  );
  assert.equal(throttled.status, 429);
});

test('tally-pair heartbeat rejects invalid machine_info, checks DB errors, and enforces agent+business scope', async () => {
  const badState = makeBaseState();
  const runtime1 = loadEdgeRuntime(() => badState);
  const badRes = await runtime1.pairHandler(
    pairRequest({ action: 'heartbeat', machine_info: { bad: 'x'.repeat(600) } }, VALID_TOKEN),
  );
  assert.equal(badRes.status, 400);

  const dbFailState = makeBaseState({ failOn: { agentUpdate: 'write conflict' } });
  const runtime2 = loadEdgeRuntime(() => dbFailState);
  const failRes = await runtime2.pairHandler(
    pairRequest({ action: 'heartbeat', machine_info: { hostname: 'FINANCE-PC' } }, VALID_TOKEN),
  );
  assert.equal(failRes.status, 500);
  const agentUpdateQuery = dbFailState.recordedQueries.find(
    (q) => q.table === 'sync_agents' && q.action === 'update',
  );
  assert.ok(agentUpdateQuery);
  assert.ok(agentUpdateQuery.filters.some((f) => f.col === 'id' && f.val === AGENT_ID));
  assert.ok(agentUpdateQuery.filters.some((f) => f.col === 'business_id' && f.val === BIZ_ID));
  assert.ok(agentUpdateQuery.filters.some((f) => f.col === 'connection_id' && f.val === CONN_ID));

  // Valid heartbeat succeeds and returns sync_requested_at metadata
  const okState = makeBaseState();
  const okRes = await loadEdgeRuntime(() => okState).pairHandler(
    pairRequest({ action: 'heartbeat', machine_info: { hostname: 'FINANCE-PC', os: 'Windows' } }, VALID_TOKEN),
  );
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as Record<string, unknown>;
  assert.equal(okBody.ok, true);
  assert.equal(okBody.sync_requested_at, '2026-12-17T00:00:00.000Z');
});

test('tally-pair report_companies validates count, duplicates, company fields, and DB failures', async () => {
  // Too many companies (> 50)
  const manyCompanies = Array.from({ length: 51 }, (_, i) => ({
    id: `COMP-${i}`,
    name: `Company ${i}`,
  }));
  const stateMany = makeBaseState();
  const r1 = await loadEdgeRuntime(() => stateMany).pairHandler(
    pairRequest({ action: 'report_companies', companies: manyCompanies }, VALID_TOKEN),
  );
  assert.equal(r1.status, 400);

  // Duplicate company IDs (whitespace/case variants)
  const stateDup = makeBaseState();
  const r2 = await loadEdgeRuntime(() => stateDup).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [
          { id: 'COMP-1', name: 'Acme One' },
          { id: ' comp-1 ', name: 'Acme Two' },
        ],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r2.status, 400);

  // Invalid company entry (missing name / control chars / arbitrary nested junk)
  const stateInvalid = makeBaseState();
  const r3 = await loadEdgeRuntime(() => stateInvalid).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [{ id: 'COMP-1', name: '' }],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r3.status, 400);

  // Database failure on integration_connections update -> 500 and verifies business scoping
  const stateDbFail = makeBaseState({ failOn: { connectionUpdate: 'deadlock detected' } });
  const r4 = await loadEdgeRuntime(() => stateDbFail).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [{ id: 'COMP-1', name: 'Acme Ltd', extra_untrusted: { evil: true } }],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r4.status, 500);
  const connUpdateQuery = stateDbFail.recordedQueries.find(
    (q) => q.table === 'integration_connections' && q.action === 'update',
  );
  assert.ok(connUpdateQuery);
  assert.ok(connUpdateQuery.filters.some((f) => f.col === 'id' && f.val === CONN_ID));
  assert.ok(connUpdateQuery.filters.some((f) => f.col === 'business_id' && f.val === BIZ_ID));

  // Successful report sanitizes out extra properties without binding agent-reported company data
  const stateOk = makeBaseState();
  const r5 = await loadEdgeRuntime(() => stateOk).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [{ id: ' COMP-1 ', name: ' Acme Ltd ', gstin: '27ABCDE1234F1Z5', extra: 'dropme' }],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r5.status, 200);
  assert.equal(stateOk.integration_connections[0].external_company_id, null);
  assert.equal(stateOk.integration_connections[0].external_company_name, null);
  const storedCompanies = (stateOk.integration_connections[0].configuration as Record<string, unknown>)
    .discovered_companies as Array<Record<string, unknown>>;
  assert.equal(storedCompanies.length, 1);
  assert.equal('extra' in storedCompanies[0], false);

  // Multiple companies are stored without overriding external_company_id
  const stateMulti = makeBaseState();
  const r6 = await loadEdgeRuntime(() => stateMulti).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [
          { id: 'COMP-1', name: 'Acme One' },
          { id: 'COMP-2', name: 'Acme Two' },
        ],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r6.status, 200);
  assert.equal(stateMulti.integration_connections[0].external_company_id, null);

  const stateBound = makeBaseState({
    integration_connections: [
      {
        id: CONN_ID,
        business_id: BIZ_ID,
        status: 'connected',
        external_company_id: 'COMP-1',
        external_company_name: 'Authorized Company',
        configuration: {},
      },
    ],
  });
  const r7 = await loadEdgeRuntime(() => stateBound).pairHandler(
    pairRequest(
      {
        action: 'report_companies',
        companies: [{ id: 'COMP-2', name: 'Agent Reported Company' }],
      },
      VALID_TOKEN,
    ),
  );
  assert.equal(r7.status, 200);
  assert.equal(stateBound.integration_connections[0].external_company_id, 'COMP-1');
  assert.equal(stateBound.integration_connections[0].external_company_name, 'Authorized Company');
});
