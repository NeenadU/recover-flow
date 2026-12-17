import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAFE_DEFAULT_ERROR_MESSAGE,
  sanitizeErrorMessage,
} from '../../../../supabase/functions/_shared/errors.ts';

test('1. Native Error and plain message objects are extracted cleanly', () => {
  assert.equal(
    sanitizeErrorMessage(new Error('Customer not found'), 'Fallback error'),
    'Customer not found'
  );
  assert.equal(
    sanitizeErrorMessage({ message: 'Invoice INV-1001 is already cancelled' }, 'Fallback error'),
    'Invoice INV-1001 is already cancelled'
  );
});

test('2. Empty, whitespace-only, and excessively long messages fall back safely', () => {
  assert.equal(sanitizeErrorMessage(new Error(''), 'Safe fallback'), 'Safe fallback');
  assert.equal(sanitizeErrorMessage(new Error('   \t\n  '), 'Safe fallback'), 'Safe fallback');
  assert.equal(
    sanitizeErrorMessage(new Error('a'.repeat(241)), 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('a'.repeat(240)), 'Safe fallback'),
    'a'.repeat(240)
  );
  assert.equal(
    sanitizeErrorMessage(new Error('x'.repeat(10000)), 'Safe fallback'),
    'Safe fallback'
  );
});

test('3. Supabase and Postgres internals, SQL errors, schema details, and stack traces are filtered', () => {
  const internals = [
    'duplicate key value violates unique constraint "payments_pkey"',
    'permission denied for table payments',
    'relation "public.invoices" does not exist',
    'null value in column "business_id" violates not-null constraint',
    'new row violates row-level security policy for table "customers"',
    'syntax error at or near "SELECT"',
    'PGRST204: Could not find the column of schema cache',
    'PostgreSQL connection failed: postgresql://postgres:supersecret@db.host:5432/postgres',
    'Error at processTicks (file:///var/task/supabase/functions/tally-sync/index.ts:120:15)',
    'pg_catalog lookup failed with SQLSTATE 42P01',
  ];

  for (const msg of internals) {
    assert.equal(sanitizeErrorMessage(new Error(msg), 'Safe fallback'), 'Safe fallback', msg);
  }
});

test('4. JWTs, Bearer tokens, API keys, authorization headers, and password/secret assignments are filtered', () => {
  const secrets = [
    'Auth failed with Bearer tok_9f8a7b6c5d4e',
    'Authorization: Bearer abcdef123456',
    'Header x-api-key: secret-key-value-99',
    'Invalid token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.signaturepart123',
    'Missing SUPABASE_SERVICE_ROLE_KEY',
    'Bad key sb_secret_abc123def456',
    'Bad stripe key sk_live_51AbCdEfGhIjKlMnOp',
    'Failed with api_key=my_secret_value_123',
    'Connection failed password=MySecretPassword123',
    'Webhook verification failed client_secret: topsecret99',
  ];

  for (const msg of secrets) {
    assert.equal(sanitizeErrorMessage(new Error(msg), 'Safe fallback'), 'Safe fallback', msg);
  }
});

test('5. Tally agent tokens and pairing codes are filtered', () => {
  assert.equal(
    sanitizeErrorMessage(new Error('Invalid token rfa_0123456789abcdef'), 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('Pairing code RF-9A2B-7C4D has expired'), 'Safe fallback'),
    'Safe fallback'
  );
});

test('6. Control characters and multi-whitespace sequences are sanitized safely', () => {
  assert.equal(
    sanitizeErrorMessage(new Error('  Invalid\r\n\t invoice \x1b[31mnumber\x1b[0m  '), 'Safe fallback'),
    'Invalid invoice number'
  );
  // Null-byte obfuscation inside sensitive text must still be caught after control-char stripping
  assert.equal(
    sanitizeErrorMessage(new Error('Missing\u0000 SUPABASE_SERVICE_ROLE_KEY'), 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('dupli\u0000cate key violation'), 'Safe fallback'),
    'Safe fallback'
  );
});

test('7. Malformed values, throwing getters, and hostile Proxies fall back safely without crashing', () => {
  assert.equal(sanitizeErrorMessage(null, 'Safe fallback'), 'Safe fallback');
  assert.equal(sanitizeErrorMessage(undefined, 'Safe fallback'), 'Safe fallback');
  assert.equal(sanitizeErrorMessage('plain string', 'Safe fallback'), 'Safe fallback');
  assert.equal(sanitizeErrorMessage(42, 'Safe fallback'), 'Safe fallback');
  assert.equal(sanitizeErrorMessage({ message: 12345 }, 'Safe fallback'), 'Safe fallback');

  const throwingGetter = {
    get message() {
      throw new Error('getter crashed');
    },
  };
  assert.equal(sanitizeErrorMessage(throwingGetter, 'Safe fallback'), 'Safe fallback');

  const hostileProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('proxy get trap');
      },
      has() {
        throw new Error('proxy has trap');
      },
      getPrototypeOf() {
        throw new Error('proxy proto trap');
      },
    }
  );
  assert.equal(sanitizeErrorMessage(hostileProxy, 'Safe fallback'), 'Safe fallback');
});

test('8. Unsafe or invalid fallbacks themselves fall back to constant SAFE_DEFAULT_ERROR_MESSAGE', () => {
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), 'Leaked service_role fallback'),
    SAFE_DEFAULT_ERROR_MESSAGE
  );
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), 'Bearer tok_123456789'),
    SAFE_DEFAULT_ERROR_MESSAGE
  );
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), ''),
    SAFE_DEFAULT_ERROR_MESSAGE
  );
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), 'x'.repeat(241)),
    SAFE_DEFAULT_ERROR_MESSAGE
  );
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), null as unknown as string),
    SAFE_DEFAULT_ERROR_MESSAGE
  );
  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key'), '  Sync \n\t failed  '),
    'Sync failed'
  );
});

test('9. Ordinary user-facing validation messages remain readable without over-filtering', () => {
  const safeMessages = [
    'Customer does not belong to this business',
    'Payment amount must be greater than zero',
    'Permission denied',
    'Missing Bearer device credential',
    'Customer password reset unavailable; contact business admin',
    'Invoice INV-1001 total (1000) cannot be less than paid amount (1200)',
  ];

  for (const msg of safeMessages) {
    assert.equal(sanitizeErrorMessage(new Error(msg), 'Safe fallback'), msg, msg);
  }
});
