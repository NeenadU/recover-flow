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
}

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
    async authenticateAgent() {
      getState().authCalls += 1;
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

test('accepts exact Staging SUPABASE_URL and proceeds to authenticate and invoke RPC', async () => {
  const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0 };
  const handler = loadTallyOutboundHandler(
    { SUPABASE_URL: 'https://oxmxzisoysquoabnvlwu.supabase.co' },
    () => state,
  );
  const res = await handler(makeRequest());
  assert.equal(res.status, 200);
  assert.equal(state.authCalls, 1);
  assert.equal(state.rpcCalls.length, 1);
  assert.equal(state.rpcCalls[0].fn, 'claim_tally_outbound_operations');
});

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
    const state: MockState = { authCalls: 0, rpcCalls: [], dbQueries: 0 };
    const handler = loadTallyOutboundHandler({ SUPABASE_URL: urlValue }, () => state);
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
