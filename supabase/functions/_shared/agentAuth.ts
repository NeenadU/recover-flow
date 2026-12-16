import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

import { sanitizeErrorMessage } from './errors.ts';

export { sanitizeErrorMessage };

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export async function parseJsonBody(req: Request): Promise<Record<string, unknown> | Response> {
  try {
    const parsed = await req.json();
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

export function getAdminClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables');
  }
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Simple per-instance sliding window rate limiter
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(key: string, maxRequests = 60, windowMs = 60_000): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= maxRequests) {
    return false;
  }
  bucket.count += 1;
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

export async function authenticateAgent(req: Request): Promise<AuthenticatedAgentContext | Response> {
  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Missing Bearer device credential' }, 401);
  }
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) {
    return jsonResponse({ error: 'Empty device credential' }, 401);
  }

  const tokenHash = await sha256Hex(rawToken);
  if (!checkRateLimit(`token:${tokenHash}`, 120, 60_000)) {
    return jsonResponse({ error: 'Rate limit exceeded' }, 429);
  }

  const supabaseAdmin = getAdminClient();

  const { data: agent, error: agentErr } = await supabaseAdmin
    .from('sync_agents')
    .select('id, business_id, connection_id, agent_name, status')
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (agentErr || !agent) {
    return jsonResponse({ error: 'Invalid device credential' }, 401);
  }

  if (agent.status === 'revoked') {
    return jsonResponse({ error: 'Device credential has been revoked' }, 403);
  }

  const { data: connection, error: connErr } = await supabaseAdmin
    .from('integration_connections')
    .select('id, business_id, status, external_company_id, external_company_name, configuration')
    .eq('id', agent.connection_id)
    .eq('business_id', agent.business_id)
    .single();

  if (connErr || !connection || connection.status === 'disconnected') {
    return jsonResponse({ error: 'Integration connection is disconnected' }, 403);
  }

  return {
    supabaseAdmin,
    agent,
    connection,
  };
}
