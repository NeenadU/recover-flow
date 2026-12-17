export const SAFE_DEFAULT_ERROR_MESSAGE = 'An unexpected error occurred.';

const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_RAW_INSPECT_LENGTH = 4096;

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const NON_SPACE_CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

const INTERNAL_ERROR_PATTERNS: RegExp[] = [
  // Supabase / Postgres / SQL internals
  /supabase/i,
  /postgrest/i,
  /\bpgrst\d{3,}\b/i,
  /service_role/i,
  /\bjwt\b/i,
  /\bpg_/i,
  /postgres(?:ql)?/i,
  /\bsqlstate\b/i,
  /relation\s+"[^"]+"/i,
  /constraint\s+"[^"]+"/i,
  /column\s+"[^"]+"/i,
  /table\s+"[^"]+"/i,
  /schema\s+"[^"]+"/i,
  /function\s+[^\s(]+\([^)]*\)\s+does\s+not\s+exist/i,
  /violates\s+/i,
  /duplicate\s+key/i,
  /syntax\s+error/i,
  /permission\s+denied\s+for\s+/i,
  /row-level\s+security\s+policy/i,
  /null\s+value\s+in\s+column/i,
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/i,

  // Stack trace indicators
  /\bat\s+(?:async\s+)?[^\s()]+\s*\([^)]*:\d+:\d+\)/,
  /\b(?:file|https?):\/\/[^\s]+:\d+:\d+/i,

  // Credentials, tokens, API keys, auth headers & password/secret assignments
  /\bbearer\s+(?=[a-z0-9._~+/=-]*[0-9._~+/=-])[a-z0-9._~+/=-]{8,}/i,
  /\bbearer\s+[a-z0-9._~+/=-]{16,}/i,
  /\bauthorization\s*:\s*\S+/i,
  /\bx-api-key\s*:\s*\S+/i,
  /\beyJ[a-zA-Z0-9_-]{4,}\.[a-zA-Z0-9_-]{4,}\.[a-zA-Z0-9_-]{4,}\b/,
  /\bsb_(?:secret|publishable)_[a-zA-Z0-9_-]{6,}/i,
  /\bsk_(?:live|test|proj)_[a-zA-Z0-9_-]{6,}/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /SUPABASE_(?:SERVICE_ROLE_KEY|ANON_KEY|DB_URL|JWT_SECRET)/i,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|pwd|secret|apikey|token)\s*[:=]\s*['"]?[^\s'"]{3,}/i,

  // RecoverFlow Tally agent credentials & pairing codes
  /\brfa_[a-z0-9_-]{6,}/i,
  /\bRF-[0-9A-Z]{4}-[0-9A-Z]{4}\b/i,
];

function sanitizeText(raw: string): string | null {
  if (raw.length > MAX_RAW_INSPECT_LENGTH) {
    return null;
  }

  const normalized = raw
    .replace(ANSI_ESCAPE_RE, ' ')
    .replace(NON_SPACE_CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized || normalized.length > MAX_ERROR_MESSAGE_LENGTH) {
    return null;
  }

  if (INTERNAL_ERROR_PATTERNS.some((re) => re.test(normalized))) {
    return null;
  }

  return normalized;
}

function resolveSafeFallback(fallback: unknown): string {
  try {
    if (typeof fallback !== 'string') {
      return SAFE_DEFAULT_ERROR_MESSAGE;
    }
    return sanitizeText(fallback) ?? SAFE_DEFAULT_ERROR_MESSAGE;
  } catch {
    return SAFE_DEFAULT_ERROR_MESSAGE;
  }
}

function extractRawMessage(err: unknown): string | null {
  try {
    if (err === null || err === undefined || typeof err !== 'object') {
      return null;
    }
    const msg = (err as { message?: unknown }).message;
    return typeof msg === 'string' ? msg : null;
  } catch {
    return null;
  }
}

export function sanitizeErrorMessage(err: unknown, fallback: string): string {
  const safeFallback = resolveSafeFallback(fallback);
  const raw = extractRawMessage(err);
  if (raw === null) {
    return safeFallback;
  }
  return sanitizeText(raw) ?? safeFallback;
}
