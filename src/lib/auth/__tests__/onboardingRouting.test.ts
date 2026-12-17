import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyAuthError,
  classifySignUpOutcome,
  extractErrorMessage,
  formatCooldownDuration,
  getCurrentIndianFinancialYearStart,
  getRemainingCooldownSeconds,
  HOURLY_LIMIT_UI_COOLDOWN_SECONDS,
  parseAuthCallbackParams,
  resolveMembershipsAndPendingWorkspace,
  resolveWorkspaceRoutingState,
  setAuthCooldown,
} from '../onboardingRouting';
import {
  buildInvoiceFormDefaults,
  calculateEditedInvoiceTotals,
  calculateInvoiceTotals,
  resolveCreateInvoiceNumberPayload,
} from '../../invoiceNumbering';
import { Business, BusinessMember, BusinessSettings } from '../../../types/database';

function makeBusiness(id: string, ownerId: string, name: string): Business {
  return {
    id,
    name,
    owner_id: ownerId,
    business_type: 'Wholesale Distributor',
    phone: '9876543210',
    email: 'accounts@example.in',
    address: 'Mumbai, MH',
    gstin: null,
    currency: 'INR',
    financial_year_start: '2026-04-01',
    created_at: '2026-12-16T00:00:00Z',
    updated_at: '2026-12-16T00:00:00Z',
  };
}

function makeMember(id: string, businessId: string, userId: string, role: BusinessMember['role']): BusinessMember {
  return {
    id,
    business_id: businessId,
    user_id: userId,
    role,
    created_at: '2026-12-16T00:00:00Z',
  };
}

test('1 & 6. Sign-up classification handles new unconfirmed email and duplicate email identically without enumeration', () => {
  const freshUnconfirmed = classifySignUpOutcome({
    email: 'NewUser@Company.in',
    user: { id: 'u1', identities: [{ id: 'ident-1' }] },
    session: null,
    error: null,
  });

  const duplicateEmail = classifySignUpOutcome({
    email: 'NewUser@Company.in',
    user: { id: 'u-obfuscated', identities: [] },
    session: null,
    error: null,
  });

  assert.equal(freshUnconfirmed.status, 'verification_required');
  assert.equal(freshUnconfirmed.isObfuscatedDuplicate, false);
  assert.equal(duplicateEmail.status, 'verification_required');
  assert.equal(duplicateEmail.isObfuscatedDuplicate, true);
  // Anti-enumeration: identical user-facing text so unauthenticated callers cannot tell whether email exists
  assert.equal(freshUnconfirmed.message, duplicateEmail.message);
  assert.doesNotMatch(freshUnconfirmed.message, /Redirecting to setup/i);

  const autoConfirmed = classifySignUpOutcome({
    email: 'auto@company.in',
    user: { id: 'u2', identities: [{ id: 'ident-2' }] },
    session: { access_token: 'tok' },
    error: null,
  });
  assert.equal(autoConfirmed.status, 'authenticated');
});

test('2 & 3. New authenticated user with zero memberships redirects to /onboarding, then redirects to /dashboard after workspace creation', () => {
  const emptyResolution = resolveMembershipsAndPendingWorkspace({
    userId: 'user-new',
    memberships: [],
    businesses: [],
    savedBusinessId: null,
  });

  assert.equal(emptyResolution.needsOnboarding, true);
  assert.equal(emptyResolution.selectedBusiness, null);
  assert.equal(emptyResolution.incompleteBusiness, null);

  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: true,
      currentPath: '/dashboard',
    }),
    { action: 'redirect', to: '/onboarding' }
  );

  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: true,
      currentPath: '/onboarding',
    }),
    { action: 'render_onboarding' }
  );

  // After creating business + business_members row
  const biz = makeBusiness('biz-1', 'user-new', 'Apex Traders');
  const completedResolution = resolveMembershipsAndPendingWorkspace({
    userId: 'user-new',
    memberships: [makeMember('mem-1', 'biz-1', 'user-new', 'owner')],
    businesses: [biz],
    savedBusinessId: 'biz-1',
  });

  assert.equal(completedResolution.needsOnboarding, false);
  assert.equal(completedResolution.selectedBusiness?.id, 'biz-1');
  assert.equal(completedResolution.selectedRole, 'owner');

  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/onboarding',
    }),
    { action: 'redirect', to: '/dashboard' }
  );
});

test('4 & 5. Existing user membership lookup preserves multi-business selection and detects incomplete workspaces', () => {
  const biz1 = makeBusiness('biz-1', 'user-1', 'Primary Co');
  const biz2 = makeBusiness('biz-2', 'other-owner', 'Partner Co');
  const multi = resolveMembershipsAndPendingWorkspace({
    userId: 'user-1',
    memberships: [
      makeMember('m-1', 'biz-1', 'user-1', 'owner'),
      makeMember('m-2', 'biz-2', 'user-1', 'admin'),
    ],
    businesses: [biz1, biz2],
    savedBusinessId: 'biz-2',
  });

  assert.equal(multi.needsOnboarding, false);
  assert.equal(multi.activeBusinesses.length, 2);
  assert.equal(multi.selectedBusiness?.id, 'biz-2');
  assert.equal(multi.selectedRole, 'admin');

  // Existing user with an orphaned businesses row (missing business_members row) resumes onboarding without duplication
  const orphanBiz = makeBusiness('biz-orphan', 'user-incomplete', 'Half Created Co');
  const incomplete = resolveMembershipsAndPendingWorkspace({
    userId: 'user-incomplete',
    memberships: [],
    businesses: [orphanBiz],
    savedBusinessId: null,
  });

  assert.equal(incomplete.needsOnboarding, true);
  assert.equal(incomplete.incompleteBusiness?.id, 'biz-orphan');
});

test('7. Invalid credentials and unconfirmed email errors produce actionable messages', () => {
  const badPass = classifyAuthError({ code: 'invalid_credentials', message: 'Invalid login credentials' });
  assert.equal(badPass.isInvalidCredentials, true);
  assert.equal(badPass.isUnconfirmedEmail, false);
  assert.match(badPass.message, /Invalid email or password/i);

  const unconfirmed = classifyAuthError({ code: 'email_not_confirmed', message: 'Email not confirmed' });
  assert.equal(unconfirmed.isUnconfirmedEmail, true);
  assert.match(unconfirmed.message, /not verified/i);
});

test('8 & 10. Password recovery and callback error parsing + routing isolate /auth/reset-password cleanly', () => {
  const recoveryCallback = parseAuthCallbackParams('?code=pkce-code&type=recovery', '');
  assert.equal(recoveryCallback.hasAuthParams, true);
  assert.equal(recoveryCallback.isRecovery, true);
  assert.equal(recoveryCallback.authError, null);

  const hashRecovery = parseAuthCallbackParams('', '#access_token=abc&type=recovery');
  assert.equal(hashRecovery.hasAuthParams, true);
  assert.equal(hashRecovery.isRecovery, true);

  const expiredError = parseAuthCallbackParams('', '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  assert.equal(expiredError.hasAuthParams, true);
  assert.match(expiredError.authError || '', /expired or was already used/i);

  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: true,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/dashboard',
    }),
    { action: 'redirect', to: '/auth/reset-password' }
  );

  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: true,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/auth/reset-password',
    }),
    { action: 'render_reset_password' }
  );
});

test('9. Authenticated page refresh & workspace error states never cause false redirects or loops', () => {
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: true,
      hasUser: false,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/invoices',
    }),
    { action: 'loading' }
  );

  // Unauthenticated access redirects to /auth; /auth itself renders AuthPage without looping
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: false,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/customers',
    }),
    { action: 'redirect', to: '/auth' }
  );
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: false,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/auth',
    }),
    { action: 'render_auth' }
  );

  // Authenticated user with business stays on /invoices after page refresh
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/invoices',
    }),
    { action: 'render_app' }
  );

  // Root / or /auth redirects authenticated onboarded user to /dashboard; /dashboard renders directly
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/',
    }),
    { action: 'redirect', to: '/dashboard' }
  );
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      currentPath: '/dashboard',
    }),
    { action: 'render_app' }
  );

  // Database membership error does NOT dump user into Dashboard or Onboarding
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: 'network error',
      needsOnboarding: false,
      currentPath: '/dashboard',
    }),
    { action: 'render_workspace_error' }
  );
});

test('11. Rate-limit error classification distinguishes per-email cooldowns from hourly email quota & persists cooldowns', () => {
  const secCooldown = classifyAuthError({
    code: 'over_email_send_rate_limit',
    status: 429,
    message: 'For security purposes, you can only request this after 47 seconds.',
  });
  assert.equal(secCooldown.isRateLimited, true);
  assert.equal(secCooldown.isHourlyEmailLimit, false);
  assert.equal(secCooldown.retryAfterSeconds, 47);
  assert.match(secCooldown.message, /47 seconds/);

  const hourlyLimit = classifyAuthError({
    code: 'over_email_send_rate_limit',
    status: 429,
    message: 'email rate limit exceeded',
  });
  assert.equal(hourlyLimit.isRateLimited, true);
  assert.equal(hourlyLimit.isHourlyEmailLimit, true);
  assert.equal(hourlyLimit.retryAfterSeconds, HOURLY_LIMIT_UI_COOLDOWN_SECONDS);
  assert.match(hourlyLimit.message, /hourly email limit/i);
  assert.doesNotMatch(hourlyLimit.message, /Please wait a minute/i);

  // Cooldown helper isolates per action + email and clears upon expiry
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  setAuthCooldown('signup', 'Test@Company.in', 60, 1_000_000, mockStorage);
  assert.equal(getRemainingCooldownSeconds('signup', 'test@company.in', 1_015_000, mockStorage), 45);
  assert.equal(getRemainingCooldownSeconds('resend', 'test@company.in', 1_015_000, mockStorage), 0);
  assert.equal(getRemainingCooldownSeconds('signup', 'test@company.in', 1_061_000, mockStorage), 0);
  assert.equal(formatCooldownDuration(45), '45s');
  assert.equal(formatCooldownDuration(185), '3m 5s');

  // Guard prevents rendering dashboard if active business has not yet finished resolving
  assert.deepEqual(
    resolveWorkspaceRoutingState({
      loading: false,
      hasUser: true,
      isPasswordRecovery: false,
      workspaceError: null,
      needsOnboarding: false,
      hasActiveBusiness: false,
      currentPath: '/dashboard',
    }),
    { action: 'loading' }
  );
});

test('12. PostgrestError plain-object diagnostics are extracted instead of masked', () => {
  const pgErr = {
    code: '42501',
    details: null,
    hint: 'Grant SELECT on public.business_members',
    message: 'permission denied for table business_members',
  };
  assert.equal(
    extractErrorMessage(pgErr, 'fallback'),
    '[42501] permission denied for table business_members'
  );
  assert.equal(extractErrorMessage(new Error('network timeout'), 'fallback'), 'network timeout');
  assert.equal(extractErrorMessage(null, 'Unable to load'), 'Unable to load');
});

test('13. Invoice form reads database business_settings and delegates auto-numbering cleanly', () => {
  const customSettings: BusinessSettings = {
    id: 'set-1',
    business_id: 'biz-1',
    invoice_prefix: 'RF-',
    next_invoice_number: 1011,
    default_payment_terms_days: 45,
    default_tax_rate: 12,
    whatsapp_template: 'Hello',
    signature_text: 'Thanks',
    updated_at: '2026-12-16T00:00:00Z',
  };

  const defaults = buildInvoiceFormDefaults(customSettings);
  assert.equal(defaults.suggestedInvoiceNumber, 'RF-1011');
  assert.equal(defaults.defaultPaymentTermsDays, 45);
  assert.equal(defaults.defaultTaxRate, 12);

  // Keeping the suggested number sends NULL so DB allocates atomically under FOR UPDATE
  assert.equal(resolveCreateInvoiceNumberPayload('RF-1011', 'RF-1011'), null);
  assert.equal(resolveCreateInvoiceNumberPayload('  ', 'RF-1011'), null);
  // Explicit custom number is preserved
  assert.equal(resolveCreateInvoiceNumberPayload('CUSTOM-99', 'RF-1011'), 'CUSTOM-99');

  // Fallback when settings are momentarily null
  const fallbackDefaults = buildInvoiceFormDefaults(null);
  assert.equal(fallbackDefaults.suggestedInvoiceNumber, 'INV-1001');
  assert.equal(fallbackDefaults.defaultPaymentTermsDays, 30);
  assert.equal(fallbackDefaults.defaultTaxRate, 18);
});

test('14. Invoice financial calculations handle zero, partial, full, excessive discount, and numeric bounds', () => {
  const sampleItems = [
    { quantity: 10, unit_price: 2500, tax_rate: 18 },
    { quantity: 2, unit_price: 1000, tax_rate: 12 },
  ];
  // Subtotal = 25000 + 2000 = 27000; Tax = 4500 + 240 = 4740 (pre-discount per-line GST)

  // Zero discount
  const zeroDisc = calculateInvoiceTotals(sampleItems, 0);
  assert.equal(zeroDisc.error, null);
  assert.equal(zeroDisc.subtotal, 27000);
  assert.equal(zeroDisc.discount, 0);
  assert.equal(zeroDisc.tax_amount, 4740);
  assert.equal(zeroDisc.total_amount, 31740);

  // Partial discount
  const partialDisc = calculateInvoiceTotals(sampleItems, 5000);
  assert.equal(partialDisc.error, null);
  assert.equal(partialDisc.subtotal, 27000);
  assert.equal(partialDisc.discount, 5000);
  assert.equal(partialDisc.tax_amount, 4740);
  assert.equal(partialDisc.total_amount, 26740);

  // Full discount (discount == subtotal) -> total equals pre-discount GST
  const fullDisc = calculateInvoiceTotals(sampleItems, 27000);
  assert.equal(fullDisc.error, null);
  assert.equal(fullDisc.subtotal, 27000);
  assert.equal(fullDisc.discount, 27000);
  assert.equal(fullDisc.tax_amount, 4740);
  assert.equal(fullDisc.total_amount, 4740);

  // Full discount with 0% GST -> total equals 0
  const zeroTaxFullDisc = calculateInvoiceTotals([{ quantity: 5, unit_price: 100, tax_rate: 0 }], 500);
  assert.equal(zeroTaxFullDisc.error, null);
  assert.equal(zeroTaxFullDisc.total_amount, 0);

  // Excessive discount (discount > subtotal) must fail explicitly
  const excessiveDisc = calculateInvoiceTotals(sampleItems, 27000.01);
  assert.match(excessiveDisc.error || '', /cannot exceed invoice subtotal/i);

  // Negative & non-finite discount / numeric overflow must fail explicitly
  const negativeDisc = calculateInvoiceTotals(sampleItems, -10);
  assert.match(negativeDisc.error || '', /negative/i);

  const nanDisc = calculateInvoiceTotals(sampleItems, Number.NaN);
  assert.match(nanDisc.error || '', /negative or invalid/i);

  const qtyOverflow = calculateInvoiceTotals([{ quantity: 100_000_000, unit_price: 1, tax_rate: 18 }], 0);
  assert.match(qtyOverflow.error || '', /99,999,999\.99/);

  const amountOverflow = calculateInvoiceTotals([{ quantity: 1_000_000, unit_price: 2_000_000, tax_rate: 18 }], 0);
  assert.match(amountOverflow.error || '', /exceeds maximum/i);

  // Edit invoice header calculations
  const validEdit = calculateEditedInvoiceTotals({ subtotal: 75000, discount: 5000, tax_amount: 13500, paid_amount: 30000 });
  assert.equal(validEdit.error, null);
  assert.equal(validEdit.total_amount, 83500);

  const excessEditDisc = calculateEditedInvoiceTotals({ subtotal: 10000, discount: 10500, tax_amount: 1800, paid_amount: 0 });
  assert.match(excessEditDisc.error || '', /cannot exceed invoice subtotal/i);

  const belowPaidEdit = calculateEditedInvoiceTotals({ subtotal: 25000, discount: 0, tax_amount: 4500, paid_amount: 30000 });
  assert.match(belowPaidEdit.error || '', /cannot be less than already paid amount/i);
});

test('Financial year helper returns correct Apr-1 Indian FY start date and static code checks pass', () => {
  assert.equal(getCurrentIndianFinancialYearStart(new Date('2026-12-16T00:00:00Z')), '2026-04-01');
  assert.equal(getCurrentIndianFinancialYearStart(new Date('2026-02-10T00:00:00Z')), '2025-04-01');

  const root = process.cwd();
  const authContextSrc = fs.readFileSync(path.join(root, 'src', 'contexts', 'AuthContext.tsx'), 'utf8');
  const authSrc = fs.readFileSync(path.join(root, 'src', 'pages', 'Auth.tsx'), 'utf8');
  const onboardingSrc = fs.readFileSync(path.join(root, 'src', 'pages', 'Onboarding.tsx'), 'utf8');
  const invoicesSrc = fs.readFileSync(path.join(root, 'src', 'pages', 'Invoices.tsx'), 'utf8');
  const importerSrc = fs.readFileSync(path.join(root, 'src', 'lib', 'spreadsheet', 'importer.ts'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(root, 'src', 'pages', 'Settings.tsx'), 'utf8');
  const mig007 = fs.readFileSync(
    path.join(root, 'supabase', 'migrations', '20261216000007_business_settings_and_atomic_invoicing.sql'),
    'utf8'
  );

  assert.match(authContextSrc, /extractErrorMessage/);
  assert.match(authContextSrc, /ensure_business_settings/);
  assert.match(authContextSrc, /from\('business_members'\)/);
  assert.match(authContextSrc, /addEventListener\('storage'/);
  assert.match(authContextSrc, /PASSWORD_RECOVERY/);
  assert.match(authContextSrc, /workspaceResolvedUserIdRef/);
  assert.match(authSrc, /classifySignUpOutcome/);
  assert.match(authSrc, /supabase\.auth\.resend/);
  assert.match(authSrc, /submittingRef/);
  assert.match(authSrc, /setAuthCooldown/);
  assert.match(onboardingSrc, /submittingRef/);
  assert.match(onboardingSrc, /ensure_business_settings/);
  assert.match(onboardingSrc, /if \(memberError\) throw memberError/);
  assert.match(onboardingSrc, /if \(settingsError\) throw settingsError/);
  // Onboarding must NOT render Invoice & Credit Settings inputs
  assert.doesNotMatch(onboardingSrc, /invoicePrefix|nextInvoiceNumber|paymentTermsDays|defaultTaxRate|Invoice &amp; Credit Settings/i);
  // Invoices uses atomic RPCs for create, edit, and cancel; importer uses atomic import_invoices_batch
  assert.match(invoicesSrc, /create_invoice_with_items/);
  assert.match(invoicesSrc, /update_invoice_details/);
  assert.match(invoicesSrc, /cancel_invoice/);
  assert.match(importerSrc, /import_invoices_batch/);
  // Settings retains invoice configuration inputs
  assert.match(settingsSrc, /Invoice Prefix/);
  assert.match(settingsSrc, /Next Invoice Serial Number/);
  assert.match(settingsSrc, /Default Credit Terms/);
  assert.match(settingsSrc, /Standard GST Tax Rate/);
  assert.doesNotMatch(authSrc + authContextSrc + onboardingSrc, /service_role|sb_secret_/);

  // Migration 007 least-privilege grants, trigger, backfill, atomic invoice RPC, and idempotent demo seed
  assert.match(mig007, /FROM PUBLIC, anon, authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.profiles TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.businesses TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.business_members TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.business_settings TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.customers TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.invoices TO authenticated;/);
  assert.match(mig007, /GRANT SELECT ON TABLE public\.invoice_items TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT ON TABLE public\.follow_ups TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.customer_opening_balances TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.import_batches TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, UPDATE ON TABLE public\.integration_connections TO authenticated;/);
  assert.match(mig007, /GRANT SELECT, UPDATE ON TABLE public\.reconciliation_issues TO authenticated;/);
  assert.match(mig007, /GRANT SELECT ON TABLE public\.payments TO authenticated;/);
  assert.match(mig007, /GRANT SELECT ON TABLE public\.payment_allocations TO authenticated;/);
  // Ensure DELETE is never granted on non-customer tables
  assert.doesNotMatch(
    mig007,
    /GRANT[^\n;]*DELETE[^\n;]*ON TABLE public\.(profiles|businesses|business_members|business_settings|invoices|invoice_items|follow_ups|customer_opening_balances|import_batches|integration_connections|reconciliation_issues|payments|payment_allocations)\b/i
  );
  assert.match(mig007, /CREATE TRIGGER trg_initialize_business_settings/);
  assert.match(mig007, /CREATE TRIGGER trg_enforce_invoice_financial_integrity/);
  assert.match(mig007, /CREATE OR REPLACE FUNCTION public\.create_invoice_with_items/);
  assert.match(mig007, /CREATE OR REPLACE FUNCTION public\.update_invoice_details/);
  assert.match(mig007, /CREATE OR REPLACE FUNCTION public\.cancel_invoice/);
  assert.match(mig007, /CREATE OR REPLACE FUNCTION public\.import_invoices_batch/);
  assert.match(mig007, /IF v_discount > v_subtotal THEN/);
  assert.match(mig007, /v_item_qty NUMERIC\(10,2\)/);
  assert.match(mig007, /FOR UPDATE/);
  assert.match(mig007, /CREATE OR REPLACE FUNCTION public\.seed_demo_business_data/);
  assert.match(mig007, /13500\.00,\s*83500\.00,\s*30000\.00/);
  assert.match(mig007, /9000\.00,\s*57000\.00,\s*57000\.00/);
});
