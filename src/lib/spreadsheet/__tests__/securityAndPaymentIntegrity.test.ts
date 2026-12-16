import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeErrorMessage } from '../../../../supabase/functions/_shared/errors.ts';

const ROOT_DIR = path.resolve(process.cwd());
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'supabase', 'migrations');

function readMigration(filename: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
}

function readMigrationCodeOnly(filename: string): string {
  return readMigration(filename)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
}

function readEdgeFunction(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, 'supabase', 'functions', relPath), 'utf8');
}

// ============================================================================
// 1. Static SQL Security, Authorization, Bypass, Ownership & Policy Checks
// ============================================================================

test('1. Trigger bypass cannot persist or be spoofed by an authenticated caller (static SQL check)', () => {
  const m5 = readMigration('20261215000005_security_and_integrity_fixes.sql');
  const m5Code = readMigrationCodeOnly('20261215000005_security_and_integrity_fixes.sql');

  // Legacy spoofable GUC must be completely absent from Migration 005 SQL code
  assert.equal(/bypass_manual_edit_trigger/i.test(m5Code), false);

  // Private schema & bypass table/functions must revoke all access from PUBLIC, anon, authenticated
  assert.match(m5, /CREATE SCHEMA IF NOT EXISTS private;/);
  assert.match(m5, /REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /REVOKE ALL ON TABLE private\.internal_trigger_bypass FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /REVOKE ALL ON FUNCTION private\.enter_manual_edit_bypass\(text, uuid\) FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /REVOKE ALL ON FUNCTION private\.exit_manual_edit_bypass\(text, uuid\) FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /REVOKE ALL ON FUNCTION private\.is_manual_edit_bypass_active\(text, uuid\) FROM PUBLIC, anon, authenticated;/);

  // Every PERFORM enter_manual_edit_bypass must have matching PERFORM exit_manual_edit_bypass on both success & EXCEPTION
  const enters = (m5Code.match(/PERFORM\s+private\.enter_manual_edit_bypass\(/g) || []).length;
  const exits = (m5Code.match(/PERFORM\s+private\.exit_manual_edit_bypass\(/g) || []).length;
  assert.ok(enters >= 25);
  // Each enter has 1 exit in EXCEPTION block + 1 exit after END;
  assert.equal(exits, enters * 2);
});

test('2 & 11. Legacy permissive payment policies are removed and direct mutations blocked (static SQL check)', () => {
  const m5 = readMigration('20261215000005_security_and_integrity_fixes.sql');

  assert.match(m5, /DROP POLICY IF EXISTS "payments_all" ON public\.payments;/);
  assert.match(m5, /DROP POLICY IF EXISTS "payments_write" ON public\.payments;/);
  assert.match(m5, /DROP POLICY IF EXISTS "payment_allocations_all" ON public\.payment_allocations;/);
  assert.match(m5, /DROP POLICY IF EXISTS "payment_allocations_write" ON public\.payment_allocations;/);
  assert.match(m5, /REVOKE ALL ON TABLE public\.payments FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /GRANT SELECT ON TABLE public\.payments TO authenticated;/);
  assert.match(m5, /GRANT ALL ON TABLE public\.payments TO service_role;/);
  assert.match(m5, /REVOKE ALL ON TABLE public\.payment_allocations FROM PUBLIC, anon, authenticated;/);
  assert.match(m5, /GRANT SELECT ON TABLE public\.payment_allocations TO authenticated;/);
  assert.match(m5, /GRANT ALL ON TABLE public\.payment_allocations TO service_role;/);
});

test('SQL static check: corrective migration 005 revokes anon/PUBLIC and enforces explicit JWT auth & non-oracle errors on RPCs', () => {
  const m5 = readMigration('20261215000005_security_and_integrity_fixes.sql');

  assert.equal(/auth\.uid\(\)\s+IS\s+NOT\s+NULL\s+AND\s+NOT/i.test(m5), false);
  assert.match(m5, /CREATE OR REPLACE FUNCTION public\.is_service_role_request\(\)/);
  assert.match(m5, /RAISE EXCEPTION 'Permission denied or record not found';/);

  const expectedGrants: Array<{ sig: string; revokeFrom: string; grantTo: string }> = [
    {
      sig: 'public.record_invoice_payment(uuid, numeric, date, text, text, text)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.reverse_invoice_payment(uuid)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.record_payment_with_allocations(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.allocate_existing_payment(uuid, uuid, numeric)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.reverse_payment_with_allocations(uuid)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.sync_update_tally_receipt(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb)',
      revokeFrom: 'PUBLIC, anon, authenticated',
      grantTo: 'service_role',
    },
    {
      sig: 'public.seed_demo_business_data(uuid)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated, service_role',
    },
    {
      sig: 'public.create_tally_pairing_code(uuid, text)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated',
    },
    {
      sig: 'public.disconnect_tally_integration(uuid)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated',
    },
    {
      sig: 'public.resolve_sync_field_conflict(uuid, text)',
      revokeFrom: 'PUBLIC, anon',
      grantTo: 'authenticated',
    },
  ];

  for (const item of expectedGrants) {
    assert.ok(m5.includes(`REVOKE ALL ON FUNCTION ${item.sig} FROM ${item.revokeFrom};`), `Missing REVOKE for ${item.sig}`);
    assert.ok(m5.includes(`GRANT EXECUTE ON FUNCTION ${item.sig} TO ${item.grantTo};`), `Missing GRANT for ${item.sig}`);
  }
});

test('6 & 7. Payment reversal removes silent GREATEST clamping and validates accounting invariants (static SQL check)', () => {
  const m5 = readMigration('20261215000005_security_and_integrity_fixes.sql');
  const m5Code = readMigrationCodeOnly('20261215000005_security_and_integrity_fixes.sql');

  // Must NOT clamp negative invoice paid_amount silently via GREATEST(0, ...)
  assert.equal(/GREATEST\s*\(\s*0(\.00)?\s*,/i.test(m5Code), false);

  // Must validate allocation sum, cancelled invoices, and remaining active allocations
  assert.match(m5, /Accounting integrity error: payment % allocations \(%\) \+ unallocated \(%\) do not match amount \(%\)/);
  assert.match(m5, /Accounting integrity error: cannot reverse active allocation on cancelled invoice %/);
  assert.match(m5, /Accounting integrity error: invoice % paid_amount \(%\) is below allocation \(%\)/);
  assert.match(m5, /Accounting integrity error: invoice % paid_amount \(%\) would fall below active allocations \(%\)/);
  assert.match(m5, /PERFORM public\.reverse_payment_with_allocations\(p_payment_id\);/);

  // Soft cancellation preserves payment audit row
  const revStart = m5.indexOf('CREATE OR REPLACE FUNCTION public.reverse_payment_with_allocations');
  const revEnd = m5.indexOf('CREATE OR REPLACE FUNCTION public.reverse_invoice_payment');
  const revBody = m5.slice(revStart, revEnd);
  assert.equal(/DELETE FROM public\.payments/i.test(revBody), false);
  assert.match(revBody, /SET is_cancelled = true/);
});

test('8, 9, 10, 12. Business ownership, invoice customer lock, invoice serial monotonicity, and opening balance isolation (static SQL check)', () => {
  const m5 = readMigration('20261215000005_security_and_integrity_fixes.sql');

  // 8. Business owner protection
  assert.match(m5, /CREATE POLICY "businesses_update" ON public\.businesses[\s\S]*WITH CHECK/);
  assert.match(m5, /CREATE TRIGGER trg_protect_business_owner_id\s+BEFORE UPDATE OF owner_id ON public\.businesses/);
  assert.match(m5, /Only the current business owner may transfer business ownership/);

  // 9. Invoice customer reassignment blocked when financial/follow-up dependencies exist
  assert.match(m5, /IF TG_OP = 'UPDATE' AND NEW\.customer_id IS DISTINCT FROM OLD\.customer_id THEN/);
  assert.match(m5, /FROM public\.payments p WHERE p\.invoice_id = OLD\.id/);
  assert.match(m5, /FROM public\.payment_allocations pa WHERE pa\.invoice_id = OLD\.id/);
  assert.match(m5, /FROM public\.follow_ups f WHERE f\.invoice_id = OLD\.id/);

  // 10. Invoice number never decreases (trigger + seed_demo_business_data)
  assert.match(m5, /IF NEW\.next_invoice_number IS NULL OR NEW\.next_invoice_number < 1 THEN/);
  assert.match(m5, /IF OLD\.next_invoice_number IS NOT NULL AND NEW\.next_invoice_number < OLD\.next_invoice_number THEN/);
  assert.match(m5, /SET next_invoice_number = GREATEST\(COALESCE\(next_invoice_number, 1001\), 1006\)/);
  assert.match(m5, /user_is_business_admin\(p_business_id\)/);

  // 12. Opening balance business reassignment rejected
  assert.match(m5, /Cross-business reassignment of opening balance % is not allowed/);
});

test('SQL static check: Migration 003 avoids double-hashing SHA-256 tokens, preserves NULL/revoked/inactive states, and raises diagnostics', () => {
  const m3 = readMigration('20261215000003_reconcile_production_snapshot.sql');

  assert.match(m3, /\^\[0-9a-fA-F\]\{64\}\$/);
  assert.match(m3, /WHEN trim\(agent_token\) ~ '\^\[0-9a-fA-F\]\{64\}\$'\s+THEN lower\(trim\(agent_token\)\)/);
  assert.match(m3, /WHERE token_hash IS NULL\s+AND NULLIF\(trim\(agent_token\), ''\) IS NOT NULL/);
  assert.match(m3, /WHEN status = 'inactive' THEN 'offline'/);
  assert.match(m3, /RAISE EXCEPTION 'Migration 003 aborted: % sync_agents row\(s\) have unexpected legacy status/);
  assert.match(m3, /RAISE EXCEPTION 'Migration 003 aborted: % duplicate sync_agents\.token_hash/);
});

test('Edge Function security check: 500 errors are sanitized and secrets/tokens are never logged or leaked', () => {
  const pairSrc = readEdgeFunction('tally-pair/index.ts');
  const syncSrc = readEdgeFunction('tally-sync/index.ts');

  assert.equal(/return jsonResponse\(\{ error: msg \}, 500\)/.test(pairSrc), false);
  assert.equal(/return jsonResponse\(\{ error: msg \}, 500\)/.test(syncSrc), false);
  assert.match(pairSrc, /return jsonResponse\(\{ error: 'Unexpected server error' \}, 500\)/);
  assert.match(syncSrc, /return jsonResponse\(\{ error: 'Unexpected sync error' \}, 500\)/);

  assert.equal(
    sanitizeErrorMessage(new Error('duplicate key value violates unique constraint "payments_pkey"'), 'Fallback'),
    'Fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('Missing SUPABASE_SERVICE_ROLE_KEY'), 'Fallback'),
    'Fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('Invalid token rfa_0123456789abcdef'), 'Fallback'),
    'Fallback'
  );
  assert.equal(
    sanitizeErrorMessage(new Error('Customer does not belong to this business'), 'Fallback'),
    'Customer does not belong to this business'
  );
});

// ============================================================================
// 2. In-Memory PostgreSQL Behavioral Simulation (Not Live DB Execution)
// ============================================================================

type InvStatus = 'unpaid' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled';

interface SimBusiness {
  id: string;
  name: string;
  owner_id: string;
}

interface SimMember {
  business_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
}

interface SimSettings {
  business_id: string;
  next_invoice_number: number | null;
}

interface SimCustomer {
  id: string;
  business_id: string;
}

interface SimInvoice {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_number: string;
  due_date: string | null;
  due_date_status: 'actual' | 'estimated' | 'missing' | 'unknown';
  total_amount: number;
  paid_amount: number;
  status: InvStatus;
  source: string;
  manually_edited_after_sync: boolean;
  manually_edited_fields: string[];
}

interface SimPayment {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_id: string | null;
  amount: number;
  unallocated_amount: number;
  source: string;
  is_cancelled: boolean;
  cancelled_at: string | null;
  cancel_reason: string | null;
  manually_edited_after_sync: boolean;
}

interface SimAllocation {
  id: string;
  business_id: string;
  payment_id: string;
  invoice_id: string;
  allocated_amount: number;
  source: string;
}

interface SimFollowUp {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_id: string | null;
}

interface SimOpeningBalance {
  id: string;
  business_id: string;
  customer_id: string;
  amount: number;
}

class SecurityAndIntegritySimulator {
  businesses = new Map<string, SimBusiness>();
  members: SimMember[] = [];
  settings = new Map<string, SimSettings>();
  customers = new Map<string, SimCustomer>();
  invoices = new Map<string, SimInvoice>();
  payments = new Map<string, SimPayment>();
  allocations: SimAllocation[] = [];
  followUps: SimFollowUp[] = [];
  openingBalances = new Map<string, SimOpeningBalance>();
  privateBypass = new Map<string, number>(); // key: `${table}:${id}` -> depth
  spoofedClientGuc = false;
  private seq = 1;
  private today = '2026-12-16';

  private isBypassActive(table: string, id: string): boolean {
    // Notice spoofedClientGuc is intentionally IGNORED; only private schema state counts
    return (this.privateBypass.get(`${table}:${id}`) || 0) > 0;
  }

  private enterBypass(table: string, id: string): void {
    const key = `${table}:${id}`;
    this.privateBypass.set(key, (this.privateBypass.get(key) || 0) + 1);
  }

  private exitBypass(table: string, id: string): void {
    const key = `${table}:${id}`;
    const next = (this.privateBypass.get(key) || 0) - 1;
    if (next <= 0) this.privateBypass.delete(key);
    else this.privateBypass.set(key, next);
  }

  private isAdmin(userId: string, businessId: string): boolean {
    const biz = this.businesses.get(businessId);
    if (biz?.owner_id === userId) return true;
    return this.members.some(
      (m) => m.business_id === businessId && m.user_id === userId && (m.role === 'owner' || m.role === 'admin')
    );
  }

  private recomputeInvoiceStatus(inv: SimInvoice, newPaid: number): InvStatus {
    if (inv.status === 'cancelled') return 'cancelled';
    if (newPaid >= inv.total_amount) return 'paid';
    if (
      inv.due_date &&
      inv.due_date_status !== 'missing' &&
      inv.due_date_status !== 'unknown' &&
      inv.due_date < this.today
    ) {
      return 'overdue';
    }
    if (newPaid > 0) return 'partially_paid';
    return 'unpaid';
  }

  updateBusinessAsUser(userId: string, businessId: string, patch: Partial<SimBusiness>): void {
    const biz = this.businesses.get(businessId);
    if (!biz || !this.isAdmin(userId, businessId)) {
      throw new Error('Permission denied');
    }
    if (patch.owner_id !== undefined && patch.owner_id !== biz.owner_id && userId !== biz.owner_id) {
      throw new Error('Only the current business owner may transfer business ownership');
    }
    Object.assign(biz, patch);
  }

  updateSettingsAsUser(userId: string, businessId: string, nextInvoiceNumber: number | null): void {
    const cur = this.settings.get(businessId);
    if (!cur) throw new Error('Settings not found');
    if (!this.isAdmin(userId, businessId)) {
      if (nextInvoiceNumber === null || nextInvoiceNumber < 1) {
        throw new Error('Only business owners or admins may clear or invalidate next_invoice_number');
      }
      if (cur.next_invoice_number !== null && nextInvoiceNumber < cur.next_invoice_number) {
        throw new Error('Only business owners or admins may decrease next_invoice_number');
      }
    }
    cur.next_invoice_number = nextInvoiceNumber;
  }

  updateInvoiceAsUser(invoiceId: string, patch: { customer_id?: string; business_id?: string; total_amount?: number; description?: string }): void {
    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new Error('Invoice not found');

    if (patch.business_id !== undefined && patch.business_id !== inv.business_id) {
      throw new Error('Cross-business reassignment of invoice is not allowed');
    }
    if (patch.customer_id !== undefined && patch.customer_id !== inv.customer_id) {
      const hasPay = Array.from(this.payments.values()).some((p) => p.invoice_id === inv.id);
      const hasAlloc = this.allocations.some((a) => a.invoice_id === inv.id);
      const hasFu = this.followUps.some((f) => f.invoice_id === inv.id && f.customer_id !== patch.customer_id);
      if (hasPay || hasAlloc || hasFu) {
        throw new Error('Cannot reassign customer on invoice while payments, allocations, or follow-ups depend on it');
      }
      const newCust = this.customers.get(patch.customer_id);
      if (!newCust || newCust.business_id !== inv.business_id) {
        throw new Error('Cross-business reference rejected');
      }
      inv.customer_id = patch.customer_id;
    }

    if (!this.isBypassActive('invoices', inv.id)) {
      if (patch.total_amount !== undefined && patch.total_amount !== inv.total_amount) {
        if (!inv.manually_edited_fields.includes('total_amount')) {
          inv.manually_edited_fields.push('total_amount');
        }
        if (inv.source === 'tally') inv.manually_edited_after_sync = true;
      }
      if (patch.description !== undefined && inv.source === 'tally') {
        inv.manually_edited_after_sync = true;
      }
    }

    if (patch.total_amount !== undefined) inv.total_amount = patch.total_amount;
  }

  updateOpeningBalance(id: string, patch: { business_id?: string; customer_id?: string; amount?: number }): void {
    const op = this.openingBalances.get(id);
    if (!op) throw new Error('Opening balance not found');
    if (patch.business_id !== undefined && patch.business_id !== op.business_id) {
      throw new Error(`Cross-business reassignment of opening balance ${id} is not allowed`);
    }
    const targetCustId = patch.customer_id ?? op.customer_id;
    const cust = this.customers.get(targetCustId);
    if (!cust || cust.business_id !== op.business_id) {
      throw new Error('Cross-business reference rejected for customer_opening_balances');
    }
    if (patch.customer_id !== undefined) op.customer_id = patch.customer_id;
    if (patch.amount !== undefined) op.amount = patch.amount;
  }

  recordPaymentWithAllocations(params: {
    business_id: string;
    customer_id: string;
    amount: number;
    source?: string;
    allocations?: Array<{ invoice_id: string; amount: number }>;
  }): string {
    const payAmount = Number(params.amount.toFixed(2));
    if (payAmount <= 0) throw new Error('Payment amount must be greater than zero');
    const payId = `pay-${this.seq++}`;
    const allocs = params.allocations || [];
    const pay: SimPayment = {
      id: payId,
      business_id: params.business_id,
      customer_id: params.customer_id,
      invoice_id: allocs.length === 1 ? allocs[0].invoice_id : null,
      amount: payAmount,
      unallocated_amount: payAmount,
      source: params.source || 'manual',
      is_cancelled: false,
      cancelled_at: null,
      cancel_reason: null,
      manually_edited_after_sync: false,
    };

    let totalAllocated = 0;
    for (const alloc of allocs) {
      const inv = this.invoices.get(alloc.invoice_id);
      if (!inv) throw new Error('Invoice not found');
      if (inv.business_id !== params.business_id || inv.customer_id !== params.customer_id) {
        throw new Error('Cross-business or cross-customer allocation is not allowed');
      }
      if (inv.status === 'cancelled') throw new Error('Cannot allocate payment to cancelled invoice');
      const rem = Number((inv.total_amount - inv.paid_amount).toFixed(2));
      if (alloc.amount > rem) throw new Error('Allocation exceeds remaining invoice balance');
      totalAllocated = Number((totalAllocated + alloc.amount).toFixed(2));
      if (totalAllocated > payAmount) throw new Error('Total allocations exceed payment amount');

      this.enterBypass('payment_allocations', payId);
      try {
        this.allocations.push({
          id: `alloc-${this.seq++}`,
          business_id: params.business_id,
          payment_id: payId,
          invoice_id: inv.id,
          allocated_amount: Number(alloc.amount.toFixed(2)),
          source: params.source || 'manual',
        });
      } finally {
        this.exitBypass('payment_allocations', payId);
      }

      this.enterBypass('invoices', inv.id);
      try {
        inv.paid_amount = Number((inv.paid_amount + alloc.amount).toFixed(2));
        inv.status = this.recomputeInvoiceStatus(inv, inv.paid_amount);
      } finally {
        this.exitBypass('invoices', inv.id);
      }
    }

    this.enterBypass('payments', payId);
    try {
      pay.unallocated_amount = Number((payAmount - totalAllocated).toFixed(2));
    } finally {
      this.exitBypass('payments', payId);
    }

    this.payments.set(payId, pay);
    return payId;
  }

  reversePaymentWithAllocations(paymentId: string): void {
    const pay = this.payments.get(paymentId);
    if (!pay) throw new Error('Payment not found');
    if (pay.is_cancelled) return;

    const payAllocs = this.allocations.filter((a) => a.payment_id === paymentId);
    if (payAllocs.length > 0) {
      const allocSum = Number(payAllocs.reduce((s, a) => s + a.allocated_amount, 0).toFixed(2));
      if (Number((allocSum + pay.unallocated_amount).toFixed(2)) !== Number(pay.amount.toFixed(2))) {
        throw new Error('Accounting integrity error: payment allocations + unallocated do not match amount');
      }

      for (const alloc of payAllocs) {
        const inv = this.invoices.get(alloc.invoice_id);
        if (!inv) throw new Error('Accounting integrity error: allocation references missing invoice');
        if (inv.status === 'cancelled') {
          throw new Error('Accounting integrity error: cannot reverse active allocation on cancelled invoice');
        }
        if (inv.paid_amount < alloc.allocated_amount) {
          throw new Error('Accounting integrity error: invoice paid_amount is below allocation');
        }
        const newPaid = Number((inv.paid_amount - alloc.allocated_amount).toFixed(2));
        const otherActiveAllocs = Number(
          this.allocations
            .filter((a) => a.invoice_id === inv.id && a.payment_id !== paymentId && !this.payments.get(a.payment_id)?.is_cancelled)
            .reduce((s, a) => s + a.allocated_amount, 0)
            .toFixed(2)
        );
        if (newPaid < otherActiveAllocs) {
          throw new Error('Accounting integrity error: invoice paid_amount would fall below active allocations');
        }

        this.enterBypass('invoices', inv.id);
        try {
          inv.paid_amount = newPaid;
          inv.status = this.recomputeInvoiceStatus(inv, newPaid);
        } finally {
          this.exitBypass('invoices', inv.id);
        }
      }
    } else if (pay.invoice_id) {
      if (pay.unallocated_amount !== 0) {
        throw new Error('Accounting integrity error: legacy 1-to-1 payment has non-zero unallocated_amount');
      }
      const inv = this.invoices.get(pay.invoice_id);
      if (!inv) throw new Error('Accounting integrity error: payment references missing invoice');
      if (inv.status === 'cancelled') {
        throw new Error('Accounting integrity error: cannot reverse payment against cancelled invoice');
      }
      if (inv.paid_amount < pay.amount) {
        throw new Error('Accounting integrity error: invoice paid_amount is below legacy payment amount');
      }
      const newPaid = Number((inv.paid_amount - pay.amount).toFixed(2));
      this.enterBypass('invoices', inv.id);
      try {
        inv.paid_amount = newPaid;
        inv.status = this.recomputeInvoiceStatus(inv, newPaid);
      } finally {
        this.exitBypass('invoices', inv.id);
      }
    } else if (pay.unallocated_amount !== pay.amount) {
      throw new Error('Accounting integrity error: unallocated payment unallocated_amount does not match amount');
    }

    this.allocations = this.allocations.filter((a) => a.payment_id !== paymentId);
    this.enterBypass('payments', paymentId);
    try {
      pay.is_cancelled = true;
      pay.cancelled_at = pay.cancelled_at || '2026-12-16T12:00:00Z';
      pay.cancel_reason = pay.cancel_reason || 'Reversed in RecoverFlow';
      pay.unallocated_amount = 0;
      pay.invoice_id = null;
      if (pay.source === 'tally') pay.manually_edited_after_sync = true;
    } finally {
      this.exitBypass('payments', paymentId);
    }
  }
}

function makeFixture(): SecurityAndIntegritySimulator {
  const sim = new SecurityAndIntegritySimulator();
  sim.businesses.set('biz-1', { id: 'biz-1', name: 'Acme', owner_id: 'user-owner' });
  sim.businesses.set('biz-2', { id: 'biz-2', name: 'Other', owner_id: 'user-other' });
  sim.members.push(
    { business_id: 'biz-1', user_id: 'user-owner', role: 'owner' },
    { business_id: 'biz-1', user_id: 'user-admin', role: 'admin' },
    { business_id: 'biz-1', user_id: 'user-member', role: 'member' }
  );
  sim.settings.set('biz-1', { business_id: 'biz-1', next_invoice_number: 1005 });
  sim.customers.set('cust-1', { id: 'cust-1', business_id: 'biz-1' });
  sim.customers.set('cust-2', { id: 'cust-2', business_id: 'biz-1' });
  sim.customers.set('cust-b2', { id: 'cust-b2', business_id: 'biz-2' });
  sim.invoices.set('inv-1', {
    id: 'inv-1',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-1001',
    due_date: '2026-12-01',
    due_date_status: 'actual',
    total_amount: 10000,
    paid_amount: 0,
    status: 'overdue',
    source: 'tally',
    manually_edited_after_sync: false,
    manually_edited_fields: [],
  });
  sim.invoices.set('inv-2', {
    id: 'inv-2',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-1002',
    due_date: '2026-12-30',
    due_date_status: 'actual',
    total_amount: 8000,
    paid_amount: 0,
    status: 'unpaid',
    source: 'tally',
    manually_edited_after_sync: false,
    manually_edited_fields: [],
  });
  sim.openingBalances.set('op-1', {
    id: 'op-1',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 5000,
  });
  return sim;
}

test('1 & 2 (simulated): spoofed client GUC does not bypass, and manual-edit protection remains active after trusted payment RPC', () => {
  const sim = makeFixture();
  // Even if an authenticated SQL session sets a custom GUC, trigger ignores it
  sim.spoofedClientGuc = true;
  sim.updateInvoiceAsUser('inv-1', { description: 'Spoof attempt' });
  assert.equal(sim.invoices.get('inv-1')!.manually_edited_after_sync, true);

  // Reset flag, run trusted payment RPC, then verify private bypass table is empty and next statement still triggers protection
  sim.invoices.get('inv-2')!.manually_edited_after_sync = false;
  const payId = sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 4000,
    allocations: [{ invoice_id: 'inv-2', amount: 4000 }],
  });
  assert.equal(sim.privateBypass.size, 0);
  assert.equal(sim.invoices.get('inv-2')!.manually_edited_after_sync, false);

  // Subsequent statement in the same transaction on the same invoice MUST mark manual edit
  sim.updateInvoiceAsUser('inv-2', { total_amount: 9000 });
  assert.equal(sim.invoices.get('inv-2')!.manually_edited_after_sync, true);

  // Reversal leaves private bypass empty as well
  sim.reversePaymentWithAllocations(payId);
  assert.equal(sim.privateBypass.size, 0);
});

test('3, 4, 5 (simulated): single-invoice, multi-invoice, partial, and unallocated payment reversals', () => {
  const sim = makeFixture();

  // Single invoice
  const pSingle = sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 10000,
    allocations: [{ invoice_id: 'inv-1', amount: 10000 }],
  });
  sim.reversePaymentWithAllocations(pSingle);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 0);
  assert.equal(sim.invoices.get('inv-1')!.status, 'overdue');

  // Multiple invoices + unallocated remainder
  const pMulti = sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 15000,
    allocations: [
      { invoice_id: 'inv-1', amount: 4000 },
      { invoice_id: 'inv-2', amount: 6000 },
    ],
  });
  assert.equal(sim.payments.get(pMulti)!.unallocated_amount, 5000);
  sim.reversePaymentWithAllocations(pMulti);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 0);
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 0);
  assert.equal(sim.payments.get(pMulti)!.unallocated_amount, 0);
  assert.equal(sim.payments.get(pMulti)!.is_cancelled, true);

  // Purely unallocated receipt
  const pUnalloc = sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 2500,
    allocations: [],
  });
  sim.reversePaymentWithAllocations(pUnalloc);
  assert.equal(sim.payments.get(pUnalloc)!.unallocated_amount, 0);
  assert.equal(sim.payments.get(pUnalloc)!.is_cancelled, true);
  // Repeated reversal is idempotent
  sim.reversePaymentWithAllocations(pUnalloc);
});

test('6 & 7 (simulated): inconsistent allocation totals, paid_amount underflow, and cancelled invoice reversal throw explicit exceptions', () => {
  const sim = makeFixture();
  const payId = sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 5000,
    allocations: [{ invoice_id: 'inv-1', amount: 5000 }],
  });

  // 6a: Inconsistent allocations + unallocated vs payment.amount
  sim.payments.get(payId)!.unallocated_amount = 1000;
  assert.throws(() => sim.reversePaymentWithAllocations(payId), /Accounting integrity error/);
  sim.payments.get(payId)!.unallocated_amount = 0;

  // 6b: Invoice paid_amount below allocation (no silent GREATEST clamping)
  sim.invoices.get('inv-1')!.paid_amount = 2000;
  assert.throws(() => sim.reversePaymentWithAllocations(payId), /Accounting integrity error/);
  sim.invoices.get('inv-1')!.paid_amount = 5000;

  // 7: Reversal against cancelled invoice must fail explicitly without deleting allocations
  sim.invoices.get('inv-1')!.status = 'cancelled';
  assert.throws(() => sim.reversePaymentWithAllocations(payId), /cancelled invoice/);
  assert.equal(sim.allocations.filter((a) => a.payment_id === payId).length, 1);
});

test('8, 9, 10, 12 (simulated): business ownership, invoice customer lock, invoice serial monotonicity, and opening balance isolation', () => {
  const sim = makeFixture();

  // 8. Admin cannot take ownership, owner can transfer or admin can update name
  assert.throws(
    () => sim.updateBusinessAsUser('user-admin', 'biz-1', { owner_id: 'user-admin' }),
    /Only the current business owner/
  );
  sim.updateBusinessAsUser('user-admin', 'biz-1', { name: 'Acme Updated' });
  assert.equal(sim.businesses.get('biz-1')!.name, 'Acme Updated');
  sim.updateBusinessAsUser('user-owner', 'biz-1', { owner_id: 'user-admin' });
  assert.equal(sim.businesses.get('biz-1')!.owner_id, 'user-admin');

  // 9. Invoice customer reassignment blocked when allocations/payments/follow-ups depend on it
  sim.recordPaymentWithAllocations({
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1000,
    allocations: [{ invoice_id: 'inv-1', amount: 1000 }],
  });
  assert.throws(
    () => sim.updateInvoiceAsUser('inv-1', { customer_id: 'cust-2' }),
    /payments, allocations, or follow-ups depend on it/
  );
  // Normal invoice updates unrelated to customer reassignment continue working
  sim.updateInvoiceAsUser('inv-1', { total_amount: 11000 });
  assert.equal(sim.invoices.get('inv-1')!.total_amount, 11000);
  // Invoice with no dependencies can be reassigned within same business
  sim.updateInvoiceAsUser('inv-2', { customer_id: 'cust-2' });
  assert.equal(sim.invoices.get('inv-2')!.customer_id, 'cust-2');

  // 10. Ordinary member cannot decrease or nullify next_invoice_number
  assert.throws(
    () => sim.updateSettingsAsUser('user-member', 'biz-1', 1004),
    /decrease next_invoice_number/
  );
  assert.throws(
    () => sim.updateSettingsAsUser('user-member', 'biz-1', null),
    /clear or invalidate next_invoice_number/
  );
  sim.updateSettingsAsUser('user-member', 'biz-1', 1006);
  assert.equal(sim.settings.get('biz-1')!.next_invoice_number, 1006);

  // 12. Opening balance business reassignment and cross-business customer rejected
  assert.throws(
    () => sim.updateOpeningBalance('op-1', { business_id: 'biz-2' }),
    /Cross-business reassignment/
  );
  assert.throws(
    () => sim.updateOpeningBalance('op-1', { customer_id: 'cust-b2' }),
    /Cross-business reference rejected/
  );
});
