import { Business, BusinessMember, BusinessRole } from '@/types/database';

export type CooldownAction = 'signup' | 'resend' | 'forgot_password';

export interface AuthCallbackInfo {
  hasAuthParams: boolean;
  isRecovery: boolean;
  authError: string | null;
}

export interface SignUpClassification {
  status: 'authenticated' | 'verification_required' | 'error';
  message: string;
  /** True only internally for telemetry/tests; UI displays the same neutral message to prevent email enumeration. */
  isObfuscatedDuplicate: boolean;
  retryAfterSeconds?: number;
  isHourlyEmailLimit?: boolean;
}

export interface AuthErrorClassification {
  message: string;
  isUnconfirmedEmail: boolean;
  isInvalidCredentials: boolean;
  isRateLimited: boolean;
  isHourlyEmailLimit: boolean;
  retryAfterSeconds: number | null;
}

export interface WorkspaceResolution {
  activeBusinesses: Business[];
  rolesByBusinessId: Record<string, BusinessRole>;
  selectedBusiness: Business | null;
  selectedRole: BusinessRole | null;
  needsOnboarding: boolean;
  incompleteBusiness: Business | null;
}

export interface WorkspaceRoutingInput {
  loading: boolean;
  hasUser: boolean;
  isPasswordRecovery: boolean;
  workspaceError: string | null;
  needsOnboarding: boolean;
  hasActiveBusiness?: boolean;
  currentPath: string;
}

export type WorkspaceRoutingDecision =
  | { action: 'loading' }
  | { action: 'render_auth' }
  | { action: 'redirect'; to: '/auth' | '/auth/reset-password' | '/onboarding' | '/dashboard' }
  | { action: 'render_reset_password' }
  | { action: 'render_workspace_error' }
  | { action: 'render_onboarding' }
  | { action: 'render_app' };

const COOLDOWN_STORAGE_PREFIX = 'recoverflow_auth_cooldown:';

export const DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS = 60;
export const HOURLY_LIMIT_UI_COOLDOWN_SECONDS = 300;

/**
 * Safely extracts human-readable diagnostics from Error instances as well as
 * Supabase PostgREST / Auth error objects (`{ code, message, details }`),
 * which do not extend `Error`.
 */
export function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    const rawMessage = typeof record.message === 'string' ? record.message.trim() : '';
    const rawCode = typeof record.code === 'string' ? record.code.trim() : '';
    const rawDetails = typeof record.details === 'string' ? record.details.trim() : '';
    if (rawMessage) {
      if (rawCode && rawDetails) return `[${rawCode}] ${rawMessage} (${rawDetails})`;
      if (rawCode) return `[${rawCode}] ${rawMessage}`;
      return rawMessage;
    }
  }
  if (typeof err === 'string' && err.trim()) {
    return err.trim();
  }
  return fallback;
}

/**
 * Inspects URL query/hash auth callback parameters returned by Supabase email
 * confirmation, magic-link, or password-recovery redirects.
 */
export function parseAuthCallbackParams(search: string, hash: string): AuthCallbackInfo {
  const searchParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const hashClean = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(hashClean);

  const errorCode = searchParams.get('error_code') || hashParams.get('error_code');
  const rawError =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error');
  const typeParam = searchParams.get('type') || hashParams.get('type');
  const hasCode = searchParams.has('code');
  const hasTokenHash = searchParams.has('token_hash');
  const hasAccessToken = hashParams.has('access_token') || hashParams.has('refresh_token');

  let authError: string | null = null;
  if (rawError) {
    const decoded = decodeURIComponent(rawError.replace(/\+/g, ' '));
    if (errorCode === 'otp_expired' || decoded.toLowerCase().includes('expired')) {
      authError =
        'This verification or password reset link has expired or was already used. Please request a new one below.';
    } else {
      authError = decoded;
    }
  }

  return {
    hasAuthParams: Boolean(hasCode || hasTokenHash || hasAccessToken || typeParam || rawError),
    isRecovery: typeParam === 'recovery',
    authError,
  };
}

/**
 * Classifies `supabase.auth.signUp()` responses without leaking whether an email
 * is already registered when email confirmations / anti-enumeration are enabled.
 */
export function classifySignUpOutcome(params: {
  email: string;
  user: { id: string; identities?: unknown[] | null } | null | undefined;
  session: unknown | null | undefined;
  error: { message?: string; code?: string; status?: number } | null | undefined;
}): SignUpClassification {
  const { email, user, session, error } = params;

  if (error) {
    const classified = classifyAuthError(error);
    return {
      status: 'error',
      message: classified.message,
      isObfuscatedDuplicate: false,
      retryAfterSeconds: classified.retryAfterSeconds ?? undefined,
      isHourlyEmailLimit: classified.isHourlyEmailLimit,
    };
  }

  if (session && user) {
    return {
      status: 'authenticated',
      message: 'Account created successfully! Setting up your workspace...',
      isObfuscatedDuplicate: false,
    };
  }

  const isObfuscatedDuplicate = Boolean(
    user && Array.isArray(user.identities) && user.identities.length === 0
  );

  // Neutral message used for both unconfirmed new signups and obfuscated duplicate emails
  return {
    status: 'verification_required',
    message: `Verification required. If ${email.trim()} is eligible for a new account, a confirmation link has been sent to your inbox. Please verify your email before signing in, or use Sign In / Forgot password if you already have an account.`,
    isObfuscatedDuplicate,
  };
}

/**
 * Translates Supabase Auth errors (including HTTP 429 cooldown vs hourly email
 * quota errors) into accurate, user-safe messages and cooldown durations.
 */
export function classifyAuthError(error: unknown): AuthErrorClassification {
  const rawMessage =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message || '')
      : typeof error === 'string'
        ? error
        : 'An error occurred during authentication.';
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const status =
    error && typeof error === 'object' && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : undefined;
  const lower = rawMessage.toLowerCase();

  if (code === 'email_not_confirmed' || lower.includes('email not confirmed')) {
    return {
      message:
        'Your email address is not verified yet. Please click the confirmation link sent to your inbox, or resend the confirmation email below.',
      isUnconfirmedEmail: true,
      isInvalidCredentials: false,
      isRateLimited: false,
      isHourlyEmailLimit: false,
      retryAfterSeconds: null,
    };
  }

  if (code === 'invalid_credentials' || lower.includes('invalid login credentials')) {
    return {
      message:
        'Invalid email or password. Please verify your email and password, or use "Forgot password?" if you need to reset your password.',
      isUnconfirmedEmail: false,
      isInvalidCredentials: true,
      isRateLimited: false,
      isHourlyEmailLimit: false,
      retryAfterSeconds: null,
    };
  }

  // Per-email / security cooldown: e.g. "For security purposes, you can only request this after 54 seconds"
  const afterSecondsMatch = lower.match(/only request this after\s+(\d+)\s+second/);
  if (afterSecondsMatch) {
    const seconds = Math.max(1, Number.parseInt(afterSecondsMatch[1], 10) || DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS);
    return {
      message: `Please wait ${seconds} seconds before requesting another verification or reset email.`,
      isUnconfirmedEmail: false,
      isInvalidCredentials: false,
      isRateLimited: true,
      isHourlyEmailLimit: false,
      retryAfterSeconds: seconds,
    };
  }

  // Project/SMTP hourly email quota exhausted: "email rate limit exceeded" (code over_email_send_rate_limit)
  if (
    code === 'over_email_send_rate_limit' ||
    lower.includes('email rate limit exceeded')
  ) {
    return {
      message:
        'Supabase Auth temporarily blocked sending more verification emails because the project hourly email limit was reached. Waiting 1–3 minutes will not clear an hourly limit—if you already have an account, please Sign In or Reset Password later, or ask your workspace admin to review Auth SMTP / Rate Limits.',
      isUnconfirmedEmail: false,
      isInvalidCredentials: false,
      isRateLimited: true,
      isHourlyEmailLimit: true,
      retryAfterSeconds: HOURLY_LIMIT_UI_COOLDOWN_SECONDS,
    };
  }

  // Generic request rate limit (HTTP 429 or over_request_rate_limit)
  if (
    code === 'over_request_rate_limit' ||
    status === 429 ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return {
      message:
        'Too many authentication requests were sent from this browser. Please wait before trying again.',
      isUnconfirmedEmail: false,
      isInvalidCredentials: false,
      isRateLimited: true,
      isHourlyEmailLimit: false,
      retryAfterSeconds: DEFAULT_EMAIL_ACTION_COOLDOWN_SECONDS,
    };
  }

  if (code === 'weak_password' || lower.includes('password should be at least')) {
    return {
      message: 'Password is too weak. Please choose a password with at least 6 characters.',
      isUnconfirmedEmail: false,
      isInvalidCredentials: false,
      isRateLimited: false,
      isHourlyEmailLimit: false,
      retryAfterSeconds: null,
    };
  }

  return {
    message: rawMessage || 'Authentication failed. Please try again.',
    isUnconfirmedEmail: false,
    isInvalidCredentials: false,
    isRateLimited: false,
    isHourlyEmailLimit: false,
    retryAfterSeconds: null,
  };
}

function makeCooldownKey(action: CooldownAction, email?: string): string {
  const normalized = (email || '').trim().toLowerCase();
  return `${COOLDOWN_STORAGE_PREFIX}${action}:${normalized || '_default'}`;
}

export function setAuthCooldown(
  action: CooldownAction,
  email: string,
  seconds: number,
  nowMs: number = Date.now(),
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
): number {
  const clamped = Math.max(0, Math.ceil(seconds));
  const targetStorage = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined);
  if (!targetStorage || clamped <= 0) return 0;

  const expiresAt = nowMs + clamped * 1000;
  try {
    targetStorage.setItem(makeCooldownKey(action, email), String(expiresAt));
  } catch {
    // Ignore storage quota / private mode failures
  }
  return clamped;
}

export function getRemainingCooldownSeconds(
  action: CooldownAction,
  email: string,
  nowMs: number = Date.now(),
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
): number {
  const targetStorage = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined);
  if (!targetStorage) return 0;

  try {
    const raw = targetStorage.getItem(makeCooldownKey(action, email));
    if (!raw) return 0;
    const expiresAt = Number(raw);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      targetStorage.removeItem(makeCooldownKey(action, email));
      return 0;
    }
    return Math.ceil((expiresAt - nowMs) / 1000);
  } catch {
    return 0;
  }
}

export function formatCooldownDuration(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

/**
 * Resolves a user's completed business memberships directly from `business_members`
 * joined with `businesses`. Detects incomplete owned workspaces lacking a completed
 * membership row so `/onboarding` can resume without creating duplicate businesses.
 */
export function resolveMembershipsAndPendingWorkspace(params: {
  userId: string;
  memberships: BusinessMember[];
  businesses: Business[];
  savedBusinessId: string | null;
}): WorkspaceResolution {
  const { userId, memberships, businesses, savedBusinessId } = params;

  const businessById = new Map<string, Business>();
  for (const biz of businesses) {
    businessById.set(biz.id, biz);
  }

  const activeBusinesses: Business[] = [];
  const rolesByBusinessId: Record<string, BusinessRole> = {};
  const memberBusinessIds = new Set<string>();

  for (const member of memberships) {
    if (member.user_id !== userId) continue;
    memberBusinessIds.add(member.business_id);
    const biz = businessById.get(member.business_id);
    if (biz && !rolesByBusinessId[biz.id]) {
      rolesByBusinessId[biz.id] = member.role;
      activeBusinesses.push(biz);
    }
  }

  if (activeBusinesses.length === 0) {
    const incompleteBusiness =
      businesses.find((b) => b.owner_id === userId && !memberBusinessIds.has(b.id)) || null;
    return {
      activeBusinesses: [],
      rolesByBusinessId: {},
      selectedBusiness: null,
      selectedRole: null,
      needsOnboarding: true,
      incompleteBusiness,
    };
  }

  const selectedBusiness =
    (savedBusinessId && activeBusinesses.find((b) => b.id === savedBusinessId)) ||
    activeBusinesses[0];

  return {
    activeBusinesses,
    rolesByBusinessId,
    selectedBusiness,
    selectedRole: rolesByBusinessId[selectedBusiness.id] || null,
    needsOnboarding: false,
    incompleteBusiness: null,
  };
}

/**
 * Pure route guard decision function preventing unnecessary redirects and redirect loops.
 */
export function resolveWorkspaceRoutingState(
  input: WorkspaceRoutingInput
): WorkspaceRoutingDecision {
  const {
    loading,
    hasUser,
    isPasswordRecovery,
    workspaceError,
    needsOnboarding,
    hasActiveBusiness = true,
    currentPath,
  } = input;
  const path = currentPath || '/';
  const isAuthPath = path === '/auth' || path.startsWith('/auth/');
  const isResetPath = path === '/auth/reset-password';
  const isOnboardingPath = path === '/onboarding';

  if (loading) {
    return { action: 'loading' };
  }

  if (!hasUser) {
    if (path === '/auth') {
      return { action: 'render_auth' };
    }
    return { action: 'redirect', to: '/auth' };
  }

  if (isPasswordRecovery) {
    if (isResetPath) {
      return { action: 'render_reset_password' };
    }
    return { action: 'redirect', to: '/auth/reset-password' };
  }

  if (workspaceError) {
    return { action: 'render_workspace_error' };
  }

  if (needsOnboarding) {
    if (isOnboardingPath) {
      return { action: 'render_onboarding' };
    }
    return { action: 'redirect', to: '/onboarding' };
  }

  // Safety invariant: never render the dashboard/app if active business has not been resolved yet
  if (!hasActiveBusiness) {
    return { action: 'loading' };
  }

  if (isAuthPath || isOnboardingPath || path === '/') {
    return { action: 'redirect', to: '/dashboard' };
  }

  return { action: 'render_app' };
}

/**
 * Computes the Indian financial year start date (YYYY-04-01) for new businesses.
 */
export function getCurrentIndianFinancialYearStart(referenceDate: Date = new Date()): string {
  const year = referenceDate.getMonth() >= 3 ? referenceDate.getFullYear() : referenceDate.getFullYear() - 1;
  return `${year}-04-01`;
}
