import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const ROOT_DIR = path.resolve(process.cwd());

interface MockState {
  authCalls: number;
  rpcCalls: Array<{ fn: string; args: Record<string, unknown> }>;
  dbQueries: number;
  adminClientKeys: string[];
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.fake-signature`;
}

const VALID_STAGING_SERVICE_JWT = makeFakeJwt({
  iss: 'supabase',
  ref: 'oxmxzisoysquoabnvlwu',
  role: 'service_role',
  exp: Math.floor(Date.now() / 1000) + 3600,
});

function loadTallyOutboundHandler(
  envMap: Record<string, string | undefined>,
  getState: () => MockState,
) {
  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const absPath = path.resolve(ROOT_DIR, 'supabase/functions/tally-outbound/index.ts');
  const source = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const mockSupabaseAdmin = {
    from() {
      getState().dbQueries += 1;
      throw new Error('Unexpected direct DB query');
    },
    rpc(fn: string, args: Record<string, unknown>) {
      getState().rpcCalls.push({ fn, args });
      return Promise.resolve({ data: { operations: [], claimed_count: 0 }, error: null });
    },
  };

  const mockAgentAuth = {
    corsHeaders: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    },
    jsonResponse(body: unknown, status = 200) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    createAdminClientWithKey(serviceKey: string) {
      getState().adminClientKeys.push(serviceKey);
      return mockSupabaseAdmin;
    },
    async authenticateAgent(_req: Request, options?: { supabaseAdmin?: unknown }) {
      getState().authCalls += 1;
      assert.equal(options?.supabaseAdmin, mockSupabaseAdmin);
      return {
        supabaseAdmin: mockSupabaseAdmin,
        agent: { id: 'agent-1', business_id: 'biz-1' },
        connection: { id: 'conn-1', external_company_id: 'TALLY-CO-1' },
      };
    },
    async parseJsonBody(req: Request) {
      return await req.json();
    },
    sanitizeErrorMessage(err: unknown, fallback: string) {
      return err instanceof Error ? err.message : fallback;
    },
  };

  const localRequire = (specifier: string) => {
    if (specifier === '../_shared/agentAuth.ts') {
      return mockAgentAuth;
    }
    throw new Error(`Unexpected import in test: ${specifier}`);
  };

  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const fn = new vm.Script(
    `(function(exports, require, module, __filename, __dirname, Deno) { ${transpiled}\n })`,
    { filename: absPath },
  ).runInThisContext();

  const mockDeno = {
    env: {
      get(key: string) {
        return envMap[key];
      },
    },
    serve(handler: (req: Request) => Promise<Response>) {
      capturedHandler = handler;
    },
  };

  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath), mockDeno);
  assert.ok(capturedHandler, 'Deno.serve handler was not registered');
  return capturedHandler;
}

function makeRequest(action = 'claim_operations', extraHeaders: Record<string, string> = {}) {
  return new Request('https://example.invalid/functions/v1/tally-outbound', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({
      action,
      external_company_id: 'TALLY-CO-1',
    }),
  });
}

test('accepts exact Staging SUPABASE_URL and valid Staging service_role JWT and invokes RPC', async () => {
  const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handler = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_should_not_be_used',
    },
    () => state,
  );
  const res = await handler(makeRequest());
  assert.equal(res.status, 200);
  assert.equal(state.adminClientKeys.length, 1);
  assert.equal(state.adminClientKeys[0], VALID_STAGING_SERVICE_JWT);
  assert.equal(state.authCalls, 1);
  assert.equal(state.rpcCalls.length, 1);
  assert.equal(state.rpcCalls[0].fn, 'claim_tally_outbound_operations');
});

for (const [label, jwtValue] of [
  ['missing TALLY_OUTBOUND_SERVICE_ROLE_JWT', undefined],
  ['empty TALLY_OUTBOUND_SERVICE_ROLE_JWT', '   '],
  ['claim-less sb_secret_ credential', 'sb_secret_not_a_jwt'],
  ['malformed JWT', 'not.a.valid.jwt.value'],
  ['non-service_role JWT', makeFakeJwt({ iss: 'supabase', ref: 'oxmxzisoysquoabnvlwu', role: 'authenticated' })],
  ['Production ref JWT', makeFakeJwt({ iss: 'supabase', ref: 'xboxpmihpscndexsxytq', role: 'service_role' })],
  ['missing ref claim JWT', makeFakeJwt({ iss: 'supabase', role: 'service_role' })],
  ['expired Staging service_role JWT', makeFakeJwt({ iss: 'supabase', ref: 'oxmxzisoysquoabnvlwu', role: 'service_role', exp: 1000 })],
] as Array<[string, string | undefined]>) {
  test(`fails closed without fallback when credential is ${label}`, async () => {
    const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
    const handler = loadTallyOutboundHandler(
      {
        SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
        TALLY_OUTBOUND_SERVICE_ROLE_JWT: jwtValue,
        SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fallback_must_not_run',
      },
      () => state,
    );
    const res = await handler(makeRequest());
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, 'Outbound Tally service credential is not configured or invalid.');
    assert.equal(state.adminClientKeys.length, 0);
    assert.equal(state.authCalls, 0);
    assert.equal(state.rpcCalls.length, 0);
  });
}

for (const [label, urlValue] of [
  ['Production URL', 'https://xboxpmihpscndexsxytq.supabase.co'],
  ['Missing URL', undefined],
  ['Empty URL', '   '],
  ['Malformed URL', 'not-a-valid-url'],
  ['Non-HTTPS Staging URL', 'http://oxmxzisoysquoabnvlwu.supabase.co'],
  ['Unexpected Supabase project URL', 'https://otherprojectref12345.supabase.co'],
  ['Lookalike subdomain URL', 'https://oxmxzisoysquoabnvlwu.supabase.co.attacker.test'],
] as Array<[string, string | undefined]>) {
  test(`rejects ${label} with HTTP 403 before auth, DB, or RPC execution`, async () => {
    const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
    const handler = loadTallyOutboundHandler(
      {
        SUPABASE_URL: urlValue,
        TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      },
      () => state,
    );
    const res = await handler(
      makeRequest('claim_operations', {
        'x-forwarded-host': 'oxmxzisoysquoabnvlwu.supabase.co',
      }),
    );
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'Outbound Tally synchronization is restricted to Staging.');
    assert.equal(state.authCalls, 0);
    assert.equal(state.dbQueries, 0);
    assert.equal(state.rpcCalls.length, 0);
  });
}

test('reconcile_dead_letter validates inputs and routes to reconcile_tally_outbound_dead_letter', async () => {
  const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handler = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
    },
    () => state,
  );

  // Missing verification_evidence -> 400
  const badRes = await handler(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reconcile_dead_letter',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'op-1',
        payment_id: 'pay-1',
        tally_voucher_guid: 'guid-1',
        tally_voucher_master_id: '6',
        tally_voucher_number: '3',
      }),
    }),
  );
  assert.equal(badRes.status, 400);
  assert.equal(state.rpcCalls.length, 0);

  // Valid reconcile_dead_letter -> 200 and RPC invoked
  const okRes = await handler(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reconcile_dead_letter',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'op-1',
        payment_id: 'pay-1',
        tally_voucher_guid: 'guid-1',
        tally_voucher_master_id: '6',
        tally_voucher_number: '3',
        verification_evidence: { verified: true, match_count: 1 },
      }),
    }),
  );
  assert.equal(okRes.status, 200);
  assert.equal(state.rpcCalls.length, 1);
  assert.equal(state.rpcCalls[0].fn, 'reconcile_tally_outbound_dead_letter');
});

test('claim_operations gates create_sales_voucher via TALLY_OUTBOUND_SALES_ENABLED and ack_operation validates verification_evidence', async () => {
  // 1. Default (unset TALLY_OUTBOUND_SALES_ENABLED) omits create_sales_voucher
  const stateDefault: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handlerDefault = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
    },
    () => stateDefault,
  );
  const claimOffRes = await handlerDefault(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'claim_operations',
        external_company_id: 'TALLY-CO-1',
      }),
    }),
  );
  assert.equal(claimOffRes.status, 200);
  assert.deepEqual(stateDefault.rpcCalls[0].args.p_allowed_operation_types, [
    'create_receipt_voucher',
    'create_customer_ledger',
  ]);

  // 2. Enabled (TALLY_OUTBOUND_SALES_ENABLED=true) includes create_sales_voucher
  const stateOn: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handlerOn = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      TALLY_OUTBOUND_SALES_ENABLED: 'true',
    },
    () => stateOn,
  );
  const claimOnRes = await handlerOn(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'claim_operations',
        external_company_id: 'TALLY-CO-1',
      }),
    }),
  );
  assert.equal(claimOnRes.status, 200);
  assert.deepEqual(stateOn.rpcCalls[0].args.p_allowed_operation_types, [
    'create_receipt_voucher',
    'create_customer_ledger',
    'create_sales_voucher',
  ]);

  // 3. ack_operation rejects non-object verification_evidence with 400 and forwards valid object
  const badAckRes = await handlerOn(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'ack_operation',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'op-1',
        claim_token: 'tok-1',
        tally_voucher_guid: 'guid-1',
        verified_in_tally: true,
        verification_evidence: ['invalid-array'],
      }),
    }),
  );
  assert.equal(badAckRes.status, 400);
  assert.equal(stateOn.rpcCalls.length, 1);

  const evidence = {
    voucher_type: 'Sales',
    date: '20270101',
    party_ledger_name: 'Acme',
    sales_ledger_name: 'Sales',
    amount: '500.00',
    matched_by_correlation_marker: true,
    bill_allocations: [{ tally_bill_ref: 'RF-INV-1', bill_type: 'New Ref', amount: '500.00' }],
  };
  const okAckRes = await handlerOn(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'ack_operation',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'op-1',
        claim_token: 'tok-1',
        tally_voucher_guid: 'guid-1',
        tally_voucher_number: '42',
        verified_in_tally: true,
        verification_evidence: evidence,
      }),
    }),
  );
  assert.equal(okAckRes.status, 200);
  assert.equal(stateOn.rpcCalls.length, 2);
  assert.equal(stateOn.rpcCalls[1].fn, 'ack_tally_outbound_operation');
  assert.deepEqual(stateOn.rpcCalls[1].args.p_verification_evidence, evidence);
});

test('claim_operations gates cancel_sales_voucher independently via TALLY_OUTBOUND_SALES_CANCEL_ENABLED', async () => {
  const stateExportOnly: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handlerExportOnly = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      TALLY_OUTBOUND_SALES_ENABLED: 'true',
      TALLY_OUTBOUND_SALES_CANCEL_ENABLED: 'false',
    },
    () => stateExportOnly,
  );
  const res1 = await handlerExportOnly(makeRequest('claim_operations'));
  assert.equal(res1.status, 200);
  assert.deepEqual(stateExportOnly.rpcCalls[0].args.p_allowed_operation_types, [
    'create_receipt_voucher',
    'create_customer_ledger',
    'create_sales_voucher',
  ]);

  const stateCancelOnly: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handlerCancelOnly = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      TALLY_OUTBOUND_SALES_ENABLED: 'false',
      TALLY_OUTBOUND_SALES_CANCEL_ENABLED: 'true',
    },
    () => stateCancelOnly,
  );
  const res2 = await handlerCancelOnly(makeRequest('claim_operations'));
  assert.equal(res2.status, 200);
  assert.deepEqual(stateCancelOnly.rpcCalls[0].args.p_allowed_operation_types, [
    'create_receipt_voucher',
    'create_customer_ledger',
    'cancel_sales_voucher',
  ]);
});

test('begin_export blocks fresh cancel_sales_voucher when TALLY_OUTBOUND_SALES_CANCEL_ENABLED is disabled, but preserves previously attempted recovery', async () => {
  const runBeginExport = async (opRow: {
    operation_type: string;
    requires_tally_lookup: boolean;
    export_started_at: string | null;
  }) => {
    const absPath = path.resolve(ROOT_DIR, 'supabase/functions/tally-outbound/index.ts');
    const source = fs.readFileSync(absPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: absPath,
    }).outputText;

    const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
    const mockAdmin = {
      from(table: string) {
        assert.equal(table, 'tally_outbound_operations');
        return {
          select() { return this; },
          eq() { return this; },
          maybeSingle() {
            return Promise.resolve({ data: opRow, error: null });
          },
        };
      },
      rpc(fn: string, args: Record<string, unknown>) {
        rpcCalls.push({ fn, args });
        return Promise.resolve({
          data: { allowed: true, status: 'verifying', operation_type: opRow.operation_type },
          error: null,
        });
      },
    };
    const mockAuth = {
      corsHeaders: {},
      jsonResponse(body: unknown, status = 200) {
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      },
      createAdminClientWithKey() { return mockAdmin; },
      async authenticateAgent() {
        return {
          supabaseAdmin: mockAdmin,
          agent: { id: 'agent-1', business_id: 'biz-1' },
          connection: { id: 'conn-1', external_company_id: 'TALLY-CO-1' },
        };
      },
      async parseJsonBody(req: Request) { return await req.json(); },
      sanitizeErrorMessage(err: unknown, fallback: string) { return err instanceof Error ? err.message : fallback; },
    };
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    new vm.Script(
      `(function(exports, require, module, __filename, __dirname, Deno) { ${transpiled}\n })`,
      { filename: absPath },
    ).runInThisContext()(
      mod.exports,
      (s: string) => {
        if (s === '../_shared/agentAuth.ts') return mockAuth;
        throw new Error(`Unexpected import: ${s}`);
      },
      mod,
      absPath,
      path.dirname(absPath),
      {
        env: {
          get(k: string) {
            return {
              SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
              TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
              TALLY_OUTBOUND_SALES_CANCEL_ENABLED: 'false',
            }[k];
          },
        },
        serve(h: (req: Request) => Promise<Response>) { capturedHandler = h; },
      },
    );
    assert.ok(capturedHandler);
    const res = await capturedHandler(
      new Request('https://example.invalid/functions/v1/tally-outbound', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'begin_export',
          external_company_id: 'TALLY-CO-1',
          operation_id: 'op-cancel-1',
          claim_token: 'tok-1',
        }),
      }),
    );
    return { status: res.status, body: await res.json(), rpcCalls };
  };

  const freshRes = await runBeginExport({
    operation_type: 'cancel_sales_voucher',
    requires_tally_lookup: false,
    export_started_at: null,
  });
  assert.equal(freshRes.status, 403);
  assert.equal(freshRes.rpcCalls.length, 0);

  const retryRes = await runBeginExport({
    operation_type: 'cancel_sales_voucher',
    requires_tally_lookup: true,
    export_started_at: '2027-01-02T10:00:00Z',
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.rpcCalls.length, 1);
  assert.equal(retryRes.rpcCalls[0].fn, 'begin_tally_outbound_export');
  assert.equal((retryRes.body as Record<string, unknown>).verify_only, true);
});

test('reconcile_sales_cancel_dead_letter validates inputs and routes to reconcile_tally_outbound_sales_cancel_dead_letter', async () => {
  const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0, adminClientKeys: [] };
  const handler = loadTallyOutboundHandler(
    {
      SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co',
      TALLY_OUTBOUND_SERVICE_ROLE_JWT: VALID_STAGING_SERVICE_JWT,
      TALLY_OUTBOUND_SALES_CANCEL_ENABLED: 'false',
    },
    () => state,
  );

  const badRes = await handler(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reconcile_sales_cancel_dead_letter',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'op-cancel-dl',
      }),
    }),
  );
  assert.equal(badRes.status, 400);
  assert.equal(state.rpcCalls.length, 0);

  const evidence = {
    voucher_type: 'Sales',
    is_cancelled: true,
    bill_outstanding_verified_cleared: true,
    date: '20270102',
    party_ledger_name: '',
    tally_voucher_guid: 'guid-6',
    tally_voucher_master_id: '11',
    tally_voucher_number: '6',
    alter_id: '12',
  };
  const okRes = await handler(
    new Request('https://example.invalid/functions/v1/tally-outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'reconcile_sales_cancel_dead_letter',
        external_company_id: 'TALLY-CO-1',
        operation_id: 'c4bcb711-4e0c-4891-9460-c300514eb477',
        invoice_id: '2d9dd4b1-d80b-4f3c-aa26-9d33101af91b',
        tally_voucher_guid: 'guid-6',
        tally_voucher_master_id: '11',
        tally_voucher_number: '6',
        verification_evidence: evidence,
      }),
    }),
  );
  assert.equal(okRes.status, 200);
  assert.equal(state.rpcCalls.length, 1);
  assert.equal(state.rpcCalls[0].fn, 'reconcile_tally_outbound_sales_cancel_dead_letter');
  assert.deepEqual(state.rpcCalls[0].args.p_verification_evidence, evidence);
});
