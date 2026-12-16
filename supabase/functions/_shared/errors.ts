const INTERNAL_ERROR_PATTERNS = [
  /supabase/i,
  /service_role/i,
  /\bjwt\b/i,
  /\bpg_/i,
  /postgres/i,
  /relation\s+"[^"]+"/i,
  /constraint\s+"[^"]+"/i,
  /column\s+"[^"]+"/i,
  /violates\s+/i,
  /duplicate\s+key/i,
  /syntax\s+error/i,
  /permission\s+denied\s+for\s+/i,
  /\brfa_[0-9a-f]{8,}/i,
  /\bRF-[0-9A-Z]{4}-[0-9A-Z]{4}\b/i,
];

export function sanitizeErrorMessage(err: unknown, fallback: string): string {
  let raw = '';
  if (err instanceof Error) {
    raw = err.message || '';
  } else if (
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    raw = (err as { message: string }).message;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) {
    return fallback;
  }
  if (INTERNAL_ERROR_PATTERNS.some((re) => re.test(trimmed))) {
    return fallback;
  }
  return trimmed;
}
