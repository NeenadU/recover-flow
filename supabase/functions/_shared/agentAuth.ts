import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

import { sanitizeErrorMessage } from './errors.ts';

export { sanitizeErrorMessage };

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export const DEFAULT_MAX_JSON_BODY_BYTES = 1_048_576; // 1 MiB
export const AGENT_TOKEN_REGEX = /^rfa_[0-9a-f]{64}$/;
export const AGENT_TOKEN_LENGTH = 68;

export const ALLOWED_AGENT_STATUSES = new Set<string>(['active']);
export const ALLOWED_CONNECTION_STATUSES = new Set<string>([
  'connected',
  'syncing',
  'sync_failed',
  'reconciliation_required',
]);

const MAX_RATE_BUCKETS = 5_000;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function isValidAgentTokenFormat(token: string): boolean {
  return typeof token === 'string' && token.length === AGENT_TOKEN_LENGTH && AGENT_TOKEN_REGEX.test(token);
}

async function readRequestBytesBounded(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!req.body) {
    const text = await req.text();
    const encoded = new TextEncoder().encode(text);
    return encoded.byteLength > maxBytes ? null : encoded;
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if stream already closed/cancelled
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function parseJsonBody(
  req: Request,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown> | Response> {
  const effectiveMaxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_JSON_BODY_BYTES;

  const rawContentLength = req.headers.get('content-length');
  if (rawContentLength !== null) {
    const trimmedLength = rawContentLength.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const declaredBytes = Number(trimmedLength);
      if (Number.isFinite(declaredBytes) && declaredBytes > effectiveMaxBytes) {
        return jsonResponse({ error: 'Request body too large' }, 413);
      }
    }
  }

  try {
    const bytes = await readRequestBytesBounded(req, effectiveMaxBytes);
    if (bytes === null) {
      return jsonResponse({ error: 'Request body too large' }, 413);
    }

    const rawText = new TextDecoder().decode(bytes);
    if (!rawText.trim()) {
      return jsonResponse({ error: 'Invalid JSON request body' }, 400);
    }

    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ error: 'Request body must be a JSON object' }, 400);
    }
    return parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body' }, 400);
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function createAdminClientWithKey(serviceKey: string): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const trimmedKey = serviceKey.trim();
  if (!url || !trimmedKey) {
    throw new Error('Missing SUPABASE_URL or service credential');
  }
  return createClient(url, trimmedKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function getAdminClient(): SupabaseClient {
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables');
  }
  return createAdminClientWithKey(serviceKey);
}

// Best-effort per-Edge-Function-isolate in-memory rate limiter.
// This bounds single-isolate memory usage, but is NOT distributed protection
// across concurrent or cold-started isolates.
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function pruneRateBuckets(now: number): void {
  for (const [bucketKey, bucket] of rateBuckets.entries()) {
    if (now > bucket.resetAt) {
      rateBuckets.delete(bucketKey);
    }
  }
}

export function resetRateLimitForTests(): void {
  rateBuckets.clear();
}

export function checkRateLimit(key: string, maxRequests = 60, windowMs = 60_000): boolean {
  const safeMaxRequests = Number.isFinite(maxRequests) && maxRequests >= 1 ? Math.floor(maxRequests) : 60;
  const safeWindowMs = Number.isFinite(windowMs) && windowMs >= 1 ? Math.floor(windowMs) : 60_000;
  const safeKey = typeof key === 'string' && key.length > 0 ? key.slice(0, 256) : 'anonymous';
  const now = Date.now();

  const existing = rateBuckets.get(safeKey);
  if (existing && now <= existing.resetAt) {
    if (existing.count >= safeMaxRequests) {
      return false;
    }
    existing.count += 1;
    return true;
  }

  if (existing) {
    rateBuckets.delete(safeKey);
  }

  if (rateBuckets.size >= MAX_RATE_BUCKETS) {
    pruneRateBuckets(now);
    while (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldestKey = rateBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      rateBuckets.delete(oldestKey);
    }
  }

  rateBuckets.set(safeKey, { count: 1, resetAt: now + safeWindowMs });
  return true;
}

export interface AuthenticatedAgentContext {
  supabaseAdmin: SupabaseClient;
  agent: {
    id: string;
    business_id: string;
    connection_id: string;
    agent_name: string;
    status: string;
  };
  connection: {
    id: string;
    business_id: string;
    status: string;
    external_company_id: string | null;
    external_company_name: string | null;
    configuration: Record<string, unknown>;
  };
}

export async function authenticateAgent(
  req: Request,
  options?: { supabaseAdmin?: SupabaseClient },
): Promise<AuthenticatedAgentContext | Response> {
  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Missing Bearer device credential' }, 401);
  }
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) {
    return jsonResponse({ error: 'Empty device credential' }, 401);
  }
  if (!isValidAgentTokenFormat(rawToken)) {
    return jsonResponse({ error: 'Invalid device credential' }, 401);
  }

  const tokenHash = await sha256Hex(rawToken);
  if (!checkRateLimit(`token:${tokenHash}`, 120, 60_000)) {
    return jsonResponse({ error: 'Rate limit exceeded' }, 429);
  }

  const supabaseAdmin = options?.supabaseAdmin ?? getAdminClient();

  const { data: agent, error: agentErr } = await supabaseAdmin
    .from('sync_agents')
    .select('id, business_id, connection_id, agent_name, status')
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (agentErr) {
    return jsonResponse({ error: 'Authentication service unavailable' }, 500);
  }

  if (!agent) {
    return jsonResponse({ error: 'Invalid device credential' }, 401);
  }

  if (!ALLOWED_AGENT_STATUSES.has(agent.status)) {
    const message =
      agent.status === 'revoked'
        ? 'Device credential has been revoked'
        : 'Device agent is not active';
    return jsonResponse({ error: message }, 403);
  }

  const { data: connection, error: connErr } = await supabaseAdmin
    .from('integration_connections')
    .select('id, business_id, status, external_company_id, external_company_name, configuration')
    .eq('id', agent.connection_id)
    .eq('business_id', agent.business_id)
    .maybeSingle();

  if (connErr) {
    return jsonResponse({ error: 'Authentication service unavailable' }, 500);
  }

  if (!connection || !ALLOWED_CONNECTION_STATUSES.has(connection.status)) {
    return jsonResponse({ error: 'Integration connection is not active' }, 403);
  }

  return {
    supabaseAdmin,
    agent,
    connection,
  };
}
