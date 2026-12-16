import { createClient } from '@supabase/supabase-js';

function validateFrontendSupabaseConfig(): { url: string; anonKey: string } {
  const url = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

  if (!url || !anonKey) {
    throw new Error(
      'RecoverFlow Supabase configuration is missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment file (see .env.example).'
    );
  }

  if (url.includes('your-project-ref') || anonKey.includes('your-supabase-anon-key')) {
    throw new Error(
      'RecoverFlow Supabase configuration still contains placeholder values. Replace VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY with your target environment values.'
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid VITE_SUPABASE_URL: "${url}". Expected a valid https:// Supabase project URL.`);
  }

  const isLocalhost = parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1';
  if (parsedUrl.protocol !== 'https:' && !(isLocalhost && parsedUrl.protocol === 'http:')) {
    throw new Error('VITE_SUPABASE_URL must use https:// (http:// is allowed only for localhost development).');
  }

  // Guard against accidentally placing a Supabase service-role secret in the frontend bundle
  if (anonKey.startsWith('sb_secret_')) {
    throw new Error('Security error: VITE_SUPABASE_ANON_KEY must NOT contain a Supabase secret/service_role key.');
  }
  if (anonKey.split('.').length === 3) {
    try {
      const payloadJson = atob(anonKey.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
      const payload = JSON.parse(payloadJson) as { role?: string };
      if (payload.role === 'service_role') {
        throw new Error('Security error: VITE_SUPABASE_ANON_KEY must NOT contain a Supabase service_role JWT.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Security error:')) {
        throw err;
      }
    }
  }

  return { url, anonKey };
}

const { url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY } = validateFrontendSupabaseConfig();

// Import the supabase client like this:
// import { supabase } from "@/integrations/supabase/client";

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
