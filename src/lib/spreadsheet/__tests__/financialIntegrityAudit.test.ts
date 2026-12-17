import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = path.resolve(process.cwd());
const MIGRATIONS_DIR = path.join(ROOT_DIR, 'supabase', 'migrations');

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function readMigrationCodeOnly(filename: string): string {
  return fs
    .readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
}

// ============================================================================
// 1. Static Verification of Migration 006 & Caller Hardening
// ============================================================================

test('Static SQL: migration 006 enforces source trust, batch FKs, external idempotency, invoice uniqueness, and Tally ownership', () => {
  const m6 = readFile('supabase/migrations/20261216000006_financial_integrity_audit_fixes.sql');
  const m6Code = readMigrationCodeOnly('20261216000006_financial_integrity_audit_fixes.sql');

  // 1a. Import batch FKs + orphan/cross-business pre-checks
  assert.match(m6, /ADD CONSTRAINT payments_import_batch_id_fkey/);
  assert.match(m6, /REFERENCES public\.import_batches\(id\)\s+ON DELETE SET NULL/);
  assert.match(m6, /payment row\(s\) reference missing import_batch_id/);
  assert.match(m6, /payment row\(s\) reference an import_batch_id from a different business/);

  // 1b. Scoped payment external identity columns, normalized duplicate pre-checks & partial unique indexes
  assert.match(m6, /ADD COLUMN IF NOT EXISTS connection_id UUID/);
  assert.match(m6, /ADD COLUMN IF NOT EXISTS external_company_id TEXT/);
  assert.match(m6, /duplicate Tally normalized external_id payment group\(s\) found/);
  assert.match(m6, /duplicate file-import normalized external_id payment group\(s\) found/);
  assert.match(m6, /have ambiguous\/conflicting source_mappings/);
  assert.match(
    m6,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tally_external_identity[\s\S]*NULLIF\(TRIM\(external_id\), ''\)/
  );
  assert.match(
    m6,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_import_external_identity[\s\S]*NULLIF\(TRIM\(external_id\), ''\)/
  );
  assert.match(m6, /CREATE UNIQUE INDEX IF NOT EXISTS idx_source_mappings_payment_internal_unique/);

  // 1c. Invoice number uniqueness conflict resolved cleanly
  assert.match(m6, /DROP CONSTRAINT IF EXISTS invoices_business_id_invoice_number_key/);
  assert.match(m6, /CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_business_number_unique/);
  assert.match(m6, /WHERE status <> 'cancelled'/);

  // 1d. Source trust checks across RPC + entity triggers
  assert.match(m6Code, /Tally payment source requires server-side integration context/);
  assert.match(m6Code, /Tally source requires server-side integration context/);

  // 1e. Overload cleanup & exact REVOKE/GRANT signatures
  assert.match(
    m6,
    /DROP FUNCTION IF EXISTS public\.record_payment_with_allocations\(\s*uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb\s*\)/
  );
  assert.match(
    m6,
    /DROP FUNCTION IF EXISTS public\.sync_update_tally_receipt\(\s*uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb\s*\)/
  );

  assert.match(
    m6,
    /REVOKE ALL ON FUNCTION public\.record_payment_with_allocations\(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text\) FROM PUBLIC, anon;/
  );
  assert.match(
    m6,
    /GRANT EXECUTE ON FUNCTION public\.record_payment_with_allocations\(uuid, uuid, numeric, date, text, text, text, text, text, uuid, text, jsonb, uuid, text\) TO authenticated, service_role;/
  );
  assert.match(
    m6,
    /REVOKE ALL ON FUNCTION public\.sync_update_tally_receipt\(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text\) FROM PUBLIC, anon, authenticated;/
  );
  assert.match(
    m6,
    /GRANT EXECUTE ON FUNCTION public\.sync_update_tally_receipt\(uuid, uuid, uuid, numeric, date, text, text, text, boolean, text, jsonb, uuid, text\) TO service_role;/
  );

  // 1f. Tally sync safety: source = 'tally', strict connection/company/mapping ownership, ambiguity check & legacy floor check
  assert.match(m6Code, /Tally payment creation requires a valid connection_id/);
  assert.match(m6Code, /Tally receipt sync requires a valid connection_id/);
  assert.match(m6Code, /Ambiguous source_mappings conflict/);
  assert.match(m6Code, /missing source_mappings record/);
  assert.match(m6Code, /REVOKE ALL ON FUNCTION public\.validate_source_mapping_ownership\(\) FROM PUBLIC, anon, authenticated;/);
  assert.match(m6Code, /IF v_pay\.source <> 'tally' THEN/);
  assert.match(m6Code, /Cross-connection payment update rejected/);
  assert.match(m6Code, /Cross-company payment update rejected/);
  assert.match(
    m6Code,
    /v_legacy_allocated[\s\S]*SELECT COALESCE\(SUM\(pa\.allocated_amount\), 0\.00\) INTO v_remaining_active_allocs/
  );
});

test('Static SQL structure: zero duplicate clauses/triggers/SET assignments, balanced $$ blocks & bypass cleanup in Migration 006', () => {
  const m6Code = readMigrationCodeOnly('20261216000006_financial_integrity_audit_fixes.sql');

  // Balanced dollar-quoted delimiters (even number of top-level $$ markers)
  const dollarMarkers = m6Code.match(/\$\$/g) || [];
  assert.equal(dollarMarkers.length % 2, 0, 'Unbalanced $$ dollar-quote delimiters');
  assert.ok(dollarMarkers.length >= 22, 'Expected DO and CREATE FUNCTION $$ blocks');

  // Every trigger exists once and trg_validate_payment_cross_business includes all 8 audited columns
  const createTriggerMatches = [...m6Code.matchAll(/CREATE\s+TRIGGER\s+([a-z0-9_]+)/gi)].map((m) => m[1]);
  assert.equal(createTriggerMatches.length, 6);
  assert.equal(new Set(createTriggerMatches).size, 6, 'Duplicate CREATE TRIGGER declarations found');
  assert.match(
    m6Code,
    /CREATE\s+TRIGGER\s+trg_validate_payment_cross_business\s+BEFORE\s+INSERT\s+OR\s+UPDATE\s+OF\s+business_id,\s*customer_id,\s*invoice_id,\s*import_batch_id,\s*connection_id,\s*external_company_id,\s*external_id,\s*source\s+ON\s+public\.payments/i
  );

  // Every CREATE UNIQUE INDEX exists once with no duplicate index name
  const uniqueIdxMatches = [
    ...m6Code.matchAll(/CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi),
  ].map((m) => m[1]);
  assert.equal(uniqueIdxMatches.length, 4);
  assert.equal(new Set(uniqueIdxMatches).size, 4, 'Duplicate CREATE UNIQUE INDEX declarations found');

  // Verify pre-check 1d & 1e each contain exact count of SELECT format(...) and GROUP BY clauses
  assert.equal((m6Code.match(/SELECT\s+format\(/g) || []).length, 3); // 1d, 1e, 1f
  assert.equal((m6Code.match(/duplicate Tally normalized external_id/g) || []).length, 1);
  assert.equal((m6Code.match(/duplicate file-import normalized external_id/g) || []).length, 1);
  assert.equal((m6Code.match(/GROUP\s+BY\s+1,\s*2,\s*3,\s*4/g) || []).length, 1); // 1d only
  assert.equal((m6Code.match(/GROUP\s+BY\s+1,\s*2,\s*3\b(?!,\s*4)/g) || []).length, 1); // 1e only

  // Balanced enter/exit manual_edit_bypass (each enter has 1 exit in EXCEPTION + 1 after END)
  const enters = (m6Code.match(/PERFORM\s+private\.enter_manual_edit_bypass\(/g) || []).length;
  const exits = (m6Code.match(/PERFORM\s+private\.exit_manual_edit_bypass\(/g) || []).length;
  assert.ok(enters >= 9);
  assert.equal(exits, enters * 2);

  // Inside sync_update_tally_receipt: v_mapping is populated strictly before any v_mapping.* usage,
  // and no UPDATE public.payments has duplicate column assignments in its SET clause.
  const syncBodyStart = m6Code.indexOf('CREATE OR REPLACE FUNCTION public.sync_update_tally_receipt');
  const syncBodyEnd = m6Code.indexOf('-- 5. Complete GRANT / REVOKE Matrix');
  const syncBody = m6Code.slice(syncBodyStart, syncBodyEnd > syncBodyStart ? syncBodyEnd : undefined);

  const vMapAssignIdx = syncBody.indexOf('SELECT * INTO v_mapping');
  const firstVMapFieldIdx = syncBody.indexOf('v_mapping.');
  assert.ok(vMapAssignIdx > 0, 'v_mapping must be populated in sync_update_tally_receipt');
  assert.ok(firstVMapFieldIdx > vMapAssignIdx, 'v_mapping.* must not be referenced before SELECT * INTO v_mapping');

  const updateStmts = [...syncBody.matchAll(/UPDATE\s+public\.payments\s+SET([\s\S]*?)WHERE\s+id\s*=/gi)];
  assert.equal(updateStmts.length, 4, 'Expected 4 distinct single UPDATE public.payments statements in sync_update_tally_receipt');
  for (const [, setClause] of updateStmts) {
    // Extract top-level "col =" identifiers by scanning comma-separated lines
    const assignedCols = setClause
      .split('\n')
      .map((line) => line.match(/^\s*([a-z_]+)\s*=/i)?.[1])
      .filter((col): col is string => Boolean(col));
    assert.equal(
      assignedCols.length,
      new Set(assignedCols).size,
      `Duplicate SET column assignment detected in UPDATE public.payments: ${assignedCols.join(', ')}`
    );
  }
});

test('Static code: importer.ts never emits tally source and preserves batch & external_id; tally-sync passes connection context', () => {
  const importer = readFile('src/lib/spreadsheet/importer.ts');
  const tallySync = readFile('supabase/functions/tally-sync/index.ts');

  assert.equal(/if\s*\(source === 'tally_file'\)\s*return 'tally'/.test(importer), false);
  assert.equal(/supabase\.rpc\('record_invoice_payment'/.test(importer), false);
  assert.match(importer, /supabase\.rpc\('record_payment_with_allocations'/);
  assert.match(importer, /p_import_batch_id: batchId/);

  assert.match(tallySync, /p_connection_id: connectionId/);
  assert.match(tallySync, /p_external_company_id: companyId/);
  assert.match(tallySync, /from\('source_mappings'\)\.upsert\(/);
});

// ============================================================================
// 2. Comprehensive Financial Integrity Simulation (Section 11 Coverage)
//    NOTE: Simulates PostgreSQL + PL/pgSQL logic of Migration 006 in-memory
//    because live PostgreSQL / Supabase CLI is unavailable locally.
// ============================================================================

type CallerContext =
  | { role: 'anon' }
  | { role: 'authenticated'; userId: string }
  | { role: 'service_role' };

const ALLOWED_METHODS = new Set(['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Other']);

interface SimCustomer {
  id: string;
  business_id: string;
  name: string;
}

interface SimInvoice {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_number: string;
  total_amount: number;
  paid_amount: number;
  due_date: string | null;
  status: 'draft' | 'unpaid' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled';
}

interface SimImportBatch {
  id: string;
  business_id: string;
  user_id: string | null;
  source: 'excel' | 'csv' | 'tally_file' | 'tally_agent';
}

interface SimConnection {
  id: string;
  business_id: string;
}

interface SimPayment {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_id: string | null;
  amount: number;
  unallocated_amount: number;
  payment_date: string;
  payment_method: string;
  transaction_reference: string | null;
  notes: string | null;
  source: string;
  external_id: string | null;
  import_batch_id: string | null;
  source_hash: string | null;
  connection_id: string | null;
  external_company_id: string | null;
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
  external_allocation_id: string | null;
}

class FinancialAuditSimulator {
  businesses = new Map<string, { id: string; owner_id: string }>();
  members = new Map<string, 'owner' | 'admin' | 'member' | 'viewer'>();
  customers = new Map<string, SimCustomer>();
  invoices = new Map<string, SimInvoice>();
  importBatches = new Map<string, SimImportBatch>();
  connections = new Map<string, SimConnection>();
  payments = new Map<string, SimPayment>();
  allocations: SimAllocation[] = [];
  sourceMappings: Array<{
    business_id: string;
    connection_id: string;
    external_company_id: string;
    entity_type: string;
    external_id: string;
    internal_record_id: string;
  }> = [];
  private idSeq = 1;
  private locks = new Set<string>();

  private nextId(prefix: string): string {
    return `${prefix}-${this.idSeq++}`;
  }

  private round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private assertWriteAuth(ctx: CallerContext, businessId: string) {
    if (ctx.role === 'service_role') return;
    if (ctx.role !== 'authenticated') throw new Error('Permission denied or record not found');
    const role = this.members.get(`${businessId}:${ctx.userId}`);
    if (!role || !['owner', 'admin', 'member'].includes(role)) {
      throw new Error('Permission denied or record not found');
    }
  }

  private deriveStatus(inv: SimInvoice, paid: number): SimInvoice['status'] {
    if (inv.status === 'cancelled') return 'cancelled';
    if (paid >= inv.total_amount) return 'paid';
    if (inv.due_date && inv.due_date < '2026-12-16') return 'overdue';
    if (paid > 0) return 'partially_paid';
    return 'unpaid';
  }

  insertInvoice(inv: SimInvoice): SimInvoice {
    // Active-only case-insensitive uniqueness (WHERE status <> 'cancelled')
    if (inv.status !== 'cancelled') {
      const conflict = [...this.invoices.values()].find(
        (existing) =>
          existing.business_id === inv.business_id &&
          existing.status !== 'cancelled' &&
          existing.invoice_number.toLowerCase() === inv.invoice_number.toLowerCase()
      );
      if (conflict) {
        throw new Error(`duplicate key value violates unique constraint "idx_invoices_business_number_unique"`);
      }
    }
    this.invoices.set(inv.id, { ...inv });
    return inv;
  }

  recordPaymentWithAllocations(
    ctx: CallerContext,
    args: {
      business_id: string;
      customer_id: string;
      amount: number | null;
      payment_date: string | null;
      payment_method?: string;
      transaction_reference?: string | null;
      notes?: string | null;
      source?: string;
      external_id?: string | null;
      import_batch_id?: string | null;
      source_hash?: string | null;
      allocations?: Array<{ invoice_id: string; amount: number; external_allocation_id?: string | null }>;
      connection_id?: string | null;
      external_company_id?: string | null;
    }
  ): string {
    this.assertWriteAuth(ctx, args.business_id);

    let source = (args.source || 'manual').trim().toLowerCase() || 'manual';
    if (ctx.role !== 'service_role') {
      if (source === 'tally' || source === 'tally_agent') {
        throw new Error('Permission denied: Tally payment source requires server-side integration context');
      }
      if (!['manual', 'excel', 'csv', 'tally_file'].includes(source)) {
        throw new Error(`Invalid payment source: ${source}`);
      }
    } else {
      if (source === 'tally_agent') source = 'tally';
      if (!['manual', 'excel', 'csv', 'tally_file', 'tally'].includes(source)) {
        throw new Error(`Invalid payment source: ${source}`);
      }
    }

    if (!args.payment_date) throw new Error('Payment date is required');
    if (args.amount === null || !Number.isFinite(args.amount)) {
      throw new Error('Payment amount must be greater than zero');
    }
    const payAmount = this.round2(args.amount);
    if (payAmount <= 0) throw new Error('Payment amount must be greater than zero');

    const method = (args.payment_method || 'Bank Transfer').trim() || 'Other';
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`new row violates check constraint "payments_payment_method_check" (${method})`);
    }

    const cust = this.customers.get(args.customer_id);
    if (!cust || cust.business_id !== args.business_id) {
      throw new Error('Customer does not belong to this business');
    }

    if (args.import_batch_id) {
      const batch = this.importBatches.get(args.import_batch_id);
      if (!batch || batch.business_id !== args.business_id) {
        throw new Error(`Cross-business or nonexistent import_batch_id ${args.import_batch_id} rejected`);
      }
    }

    if (args.connection_id) {
      const conn = this.connections.get(args.connection_id);
      if (!conn || conn.business_id !== args.business_id) {
        throw new Error(`Cross-business or nonexistent connection_id ${args.connection_id} rejected`);
      }
    }

    const extId = args.external_id?.trim() || null;
    const extComp = args.external_company_id?.trim() || null;
    const txRef = args.transaction_reference?.trim() || null;
    const notes = args.notes?.trim() || null;

    if (source === 'tally') {
      if (!args.connection_id) {
        throw new Error('Tally payment creation requires a valid connection_id');
      }
      if (!extComp) {
        throw new Error('Tally payment creation requires a non-empty external_company_id');
      }
    }

    if (extId) {
      const existing = [...this.payments.values()].find((p) => {
        const pExt = p.external_id?.trim() || null;
        if (p.business_id !== args.business_id || pExt !== extId) return false;
        if (source === 'tally') {
          return (
            p.source === 'tally' &&
            p.connection_id === args.connection_id &&
            (p.external_company_id?.trim() || '') === (extComp || '')
          );
        }
        return p.source === source;
      });

      if (existing) {
        const allocSig = (list: Array<{ invoice_id: string; amount: number }>) =>
          [...list]
            .sort((a, b) => a.invoice_id.localeCompare(b.invoice_id) || a.amount - b.amount)
            .map((a) => `${a.invoice_id}:${this.round2(a.amount)}`)
            .join(',');
        const existingAllocSig = allocSig(
          this.allocations
            .filter((a) => a.payment_id === existing.id)
            .map((a) => ({ invoice_id: a.invoice_id, amount: a.allocated_amount }))
        );
        const incomingAllocSig = allocSig(args.allocations || []);

        const samePayload =
          !existing.is_cancelled &&
          existing.customer_id === args.customer_id &&
          this.round2(existing.amount) === payAmount &&
          existing.payment_date === args.payment_date &&
          (existing.external_id?.trim() || null) === extId &&
          existing.connection_id === (args.connection_id || null) &&
          (existing.external_company_id?.trim() || null) === extComp &&
          (args.source_hash
            ? existing.source_hash === args.source_hash
            : existing.payment_method === method &&
              (existing.transaction_reference?.trim() || '') === (txRef || '') &&
              (existing.notes?.trim() || '') === (notes || '') &&
              existingAllocSig === incomingAllocSig);
        if (samePayload) {
          return existing.id;
        }
        throw new Error(`Duplicate external payment identity ${extId} for business ${args.business_id} and source ${source}`);
      }
    }

    const allocs = [...(args.allocations || [])].sort((a, b) => a.invoice_id.localeCompare(b.invoice_id));
    let totalAllocated = 0;

    // Validate all allocations before committing state (mirrors PostgreSQL transaction atomicity)
    const stagedInvUpdates = new Map<string, number>();
    for (const a of allocs) {
      const allocAmt = this.round2(a.amount);
      if (allocAmt <= 0) throw new Error('Allocation amount must be greater than zero');
      const inv = this.invoices.get(a.invoice_id);
      if (!inv) throw new Error(`Invoice ${a.invoice_id} not found`);
      if (inv.business_id !== args.business_id || inv.customer_id !== args.customer_id) {
        throw new Error('Cross-business or cross-customer allocation is not allowed');
      }
      if (inv.status === 'cancelled') {
        throw new Error(`Cannot allocate payment to cancelled invoice ${inv.invoice_number}`);
      }
      const currentPaid = stagedInvUpdates.get(inv.id) ?? inv.paid_amount;
      const remaining = this.round2(inv.total_amount - currentPaid);
      if (allocAmt > remaining) {
        throw new Error(`Allocation ${allocAmt} exceeds remaining invoice balance ${remaining} for ${inv.invoice_number}`);
      }
      totalAllocated = this.round2(totalAllocated + allocAmt);
      if (totalAllocated > payAmount) {
        throw new Error(`Total allocations (${totalAllocated}) exceed payment amount (${payAmount})`);
      }
      stagedInvUpdates.set(inv.id, this.round2(currentPaid + allocAmt));
    }

    const payId = this.nextId('pay');
    const singleInvoiceId = allocs.length === 1 ? allocs[0].invoice_id : null;
    this.payments.set(payId, {
      id: payId,
      business_id: args.business_id,
      customer_id: args.customer_id,
      invoice_id: singleInvoiceId,
      amount: payAmount,
      unallocated_amount: this.round2(payAmount - totalAllocated),
      payment_date: args.payment_date,
      payment_method: method,
      transaction_reference: txRef,
      notes,
      source,
      external_id: extId,
      import_batch_id: args.import_batch_id || null,
      source_hash: args.source_hash || null,
      connection_id: args.connection_id || null,
      external_company_id: extComp,
      is_cancelled: false,
      cancelled_at: null,
      cancel_reason: null,
      manually_edited_after_sync: false,
    });

    for (const a of allocs) {
      this.allocations.push({
        id: this.nextId('alloc'),
        business_id: args.business_id,
        payment_id: payId,
        invoice_id: a.invoice_id,
        allocated_amount: this.round2(a.amount),
        source,
        external_allocation_id: a.external_allocation_id || null,
      });
    }
    for (const [invId, newPaid] of stagedInvUpdates.entries()) {
      const inv = this.invoices.get(invId)!;
      inv.paid_amount = newPaid;
      inv.status = this.deriveStatus(inv, newPaid);
    }

    return payId;
  }

  allocateExistingPayment(ctx: CallerContext, paymentId: string, invoiceId: string, amount: number) {
    const pay = this.payments.get(paymentId);
    if (!pay) throw new Error('Permission denied or record not found');
    this.assertWriteAuth(ctx, pay.business_id);

    const allocAmt = this.round2(amount);
    if (allocAmt <= 0) throw new Error('Allocation amount must be greater than zero');
    if (pay.is_cancelled) throw new Error('Cannot allocate a cancelled payment');

    const inv = this.invoices.get(invoiceId);
    if (!inv) throw new Error('Invoice not found');
    if (inv.business_id !== pay.business_id || inv.customer_id !== pay.customer_id) {
      throw new Error('Cross-business or cross-customer allocation is not allowed');
    }
    if (inv.status === 'cancelled') throw new Error('Cannot allocate to cancelled invoice');
    if (allocAmt > pay.unallocated_amount) {
      throw new Error(`Allocation (${allocAmt}) exceeds unallocated balance (${pay.unallocated_amount})`);
    }
    const invRemaining = this.round2(inv.total_amount - inv.paid_amount);
    if (allocAmt > invRemaining) {
      throw new Error(`Allocation (${allocAmt}) exceeds invoice balance (${invRemaining})`);
    }

    this.allocations.push({
      id: this.nextId('alloc'),
      business_id: pay.business_id,
      payment_id: pay.id,
      invoice_id: inv.id,
      allocated_amount: allocAmt,
      source: 'manual',
      external_allocation_id: null,
    });

    inv.paid_amount = this.round2(inv.paid_amount + allocAmt);
    inv.status = this.deriveStatus(inv, inv.paid_amount);

    pay.unallocated_amount = this.round2(pay.unallocated_amount - allocAmt);
    const distinctInvoices = new Set(this.allocations.filter((a) => a.payment_id === pay.id).map((a) => a.invoice_id)).size;
    if (distinctInvoices === 1 && pay.unallocated_amount === 0) {
      pay.invoice_id = inv.id;
    } else if (distinctInvoices > 1) {
      pay.invoice_id = null;
    }
    if (pay.source === 'tally' && ctx.role !== 'service_role') {
      pay.manually_edited_after_sync = true;
    }
  }

  async concurrentRun<T>(key: string, fn: () => T): Promise<T> {
    while (this.locks.has(key)) {
      await Promise.resolve();
    }
    this.locks.add(key);
    try {
      await Promise.resolve();
      return fn();
    } finally {
      this.locks.delete(key);
    }
  }

  reversePaymentWithAllocations(ctx: CallerContext, paymentId: string) {
    const pay = this.payments.get(paymentId);
    if (!pay) throw new Error('Permission denied or record not found');
    this.assertWriteAuth(ctx, pay.business_id);
    if (pay.is_cancelled) return;

    const myAllocs = this.allocations.filter((a) => a.payment_id === paymentId);
    const invUpdates = new Map<string, number>();

    if (myAllocs.length > 0) {
      const allocSum = this.round2(myAllocs.reduce((s, a) => s + a.allocated_amount, 0));
      if (this.round2(allocSum + pay.unallocated_amount) !== this.round2(pay.amount)) {
        throw new Error('Accounting integrity error');
      }
      for (const a of myAllocs) {
        const inv = this.invoices.get(a.invoice_id);
        if (!inv) throw new Error('Accounting integrity error: missing invoice');
        if (inv.status === 'cancelled') throw new Error(`Accounting integrity error: cancelled invoice ${inv.invoice_number}`);
        const curPaid = invUpdates.get(inv.id) ?? inv.paid_amount;
        if (curPaid < a.allocated_amount) throw new Error('Accounting integrity error: paid_amount below allocation');
        const newPaid = this.round2(curPaid - a.allocated_amount);
        const otherActive = this.allocations
          .filter((o) => o.invoice_id === inv.id && o.payment_id !== paymentId && !this.payments.get(o.payment_id)?.is_cancelled)
          .reduce((s, o) => s + o.allocated_amount, 0);
        if (newPaid < otherActive) throw new Error('Accounting integrity error: would fall below active allocations');
        invUpdates.set(inv.id, newPaid);
      }
    } else if (pay.invoice_id) {
      if (pay.unallocated_amount !== 0) throw new Error('Accounting integrity error: non-zero unallocated');
      const inv = this.invoices.get(pay.invoice_id);
      if (!inv || inv.status === 'cancelled' || inv.paid_amount < pay.amount) {
        throw new Error('Accounting integrity error: legacy invoice reversal invalid');
      }
      const newPaid = this.round2(inv.paid_amount - pay.amount);
      const otherActive = this.allocations
        .filter((o) => o.invoice_id === inv.id && !this.payments.get(o.payment_id)?.is_cancelled)
        .reduce((s, o) => s + o.allocated_amount, 0);
      if (newPaid < otherActive) throw new Error('Accounting integrity error: would fall below active allocations');
      invUpdates.set(inv.id, newPaid);
    } else {
      if (this.round2(pay.unallocated_amount) !== this.round2(pay.amount)) {
        throw new Error('Accounting integrity error');
      }
    }

    for (const [invId, newPaid] of invUpdates.entries()) {
      const inv = this.invoices.get(invId)!;
      inv.paid_amount = newPaid;
      inv.status = this.deriveStatus(inv, newPaid);
    }
    this.allocations = this.allocations.filter((a) => a.payment_id !== paymentId);
    pay.is_cancelled = true;
    pay.cancelled_at = pay.cancelled_at || '2026-12-16T00:00:00Z';
    pay.cancel_reason = pay.cancel_reason || 'Reversed';
    pay.unallocated_amount = 0;
    pay.invoice_id = null;
  }

  syncUpdateTallyReceipt(
    ctx: CallerContext,
    args: {
      payment_id: string;
      business_id: string;
      customer_id: string;
      amount: number;
      payment_date: string;
      payment_method: string;
      transaction_reference?: string | null;
      notes?: string | null;
      is_cancelled: boolean;
      source_hash: string;
      allocations?: Array<{ invoice_id: string; amount: number }>;
      connection_id?: string | null;
      external_company_id?: string | null;
    }
  ): { status: string; reason?: string; unallocated_amount?: number } {
    if (ctx.role !== 'service_role') throw new Error('Permission denied');
    const extComp = args.external_company_id?.trim() || null;
    if (!args.connection_id) throw new Error('Tally receipt sync requires a valid connection_id');
    if (!extComp) throw new Error('Tally receipt sync requires a non-empty external_company_id');

    const conn = this.connections.get(args.connection_id);
    if (!conn || conn.business_id !== args.business_id) {
      throw new Error('Cross-business or nonexistent connection_id rejected');
    }

    const pay = this.payments.get(args.payment_id);
    if (!pay) return { status: 'not_found' };
    if (pay.business_id !== args.business_id) throw new Error('Cross-business payment update rejected');
    if (pay.source !== 'tally') {
      throw new Error(`Cannot update non-Tally payment ${args.payment_id} (source=${pay.source}) via Tally receipt sync`);
    }

    const mappings = this.sourceMappings.filter(
      (m) => m.entity_type === 'payment' && m.internal_record_id === args.payment_id
    );
    if (mappings.some((m) => m.business_id !== args.business_id)) {
      throw new Error('Cross-business source_mappings conflict');
    }
    const distinctTargets = new Set(
      mappings.map((m) => `${m.business_id}|${m.connection_id}|${m.external_company_id.trim()}`)
    );
    if (mappings.length > 1 || distinctTargets.size > 1) {
      throw new Error(`Ambiguous source_mappings conflict: payment ${args.payment_id} maps to multiple Tally connections or companies`);
    }
    if (mappings.length === 0) {
      throw new Error(`Cannot verify Tally ownership for payment ${args.payment_id}: missing source_mappings record`);
    }

    const mapping = mappings[0];
    if (mapping.connection_id !== args.connection_id) {
      throw new Error('Cross-connection payment update rejected in source_mappings');
    }
    if (mapping.external_company_id.trim() !== extComp) {
      throw new Error('Cross-company payment update rejected in source_mappings');
    }
    const payExtId = pay.external_id?.trim() || null;
    if (payExtId && mapping.external_id.trim() !== payExtId) {
      throw new Error('Conflicting external_id between payment and source_mappings');
    }

    const payExtComp = pay.external_company_id?.trim() || null;
    if (pay.connection_id !== null || payExtComp !== null) {
      if (!pay.connection_id || pay.connection_id !== args.connection_id) {
        throw new Error('Cross-connection payment update rejected');
      }
      if (!payExtComp || payExtComp !== extComp) {
        throw new Error('Cross-company payment update rejected');
      }
    }
    if (pay.is_cancelled && args.is_cancelled) {
      pay.source_hash = args.source_hash;
      return { status: 'cancelled' };
    }
    if (pay.manually_edited_after_sync) {
      return { status: 'edited_conflict', reason: 'Payment was manually modified in RecoverFlow' };
    }
    if (this.allocations.some((a) => a.payment_id === args.payment_id && a.source === 'manual')) {
      return { status: 'edited_conflict', reason: 'Payment has manual invoice allocations in RecoverFlow' };
    }

    // Reverse prior effect (including legacy 1-to-1 remaining_active_allocs check)
    const stagedInvPaid = new Map<string, number>();
    if (!pay.is_cancelled) {
      const oldAllocs = this.allocations.filter((a) => a.payment_id === args.payment_id);
      if (oldAllocs.length > 0) {
        for (const a of oldAllocs) {
          const inv = this.invoices.get(a.invoice_id);
          if (!inv || inv.status === 'cancelled') return { status: 'allocation_conflict', reason: 'cancelled invoice' };
          const cur = stagedInvPaid.get(inv.id) ?? inv.paid_amount;
          const next = this.round2(cur - a.allocated_amount);
          const otherActive = this.allocations
            .filter((o) => o.invoice_id === inv.id && o.payment_id !== args.payment_id && !this.payments.get(o.payment_id)?.is_cancelled)
            .reduce((s, o) => s + o.allocated_amount, 0);
          if (next < 0 || next < otherActive) {
            return { status: 'allocation_conflict', reason: 'invoice paid_amount would fall below active allocations' };
          }
          stagedInvPaid.set(inv.id, next);
        }
      } else if (pay.invoice_id) {
        const inv = this.invoices.get(pay.invoice_id);
        if (!inv || inv.status === 'cancelled' || inv.paid_amount < pay.amount) {
          return { status: 'allocation_conflict', reason: 'legacy reversal invalid' };
        }
        const next = this.round2(inv.paid_amount - pay.amount);
        const otherActive = this.allocations
          .filter((o) => o.invoice_id === inv.id && o.payment_id !== args.payment_id && !this.payments.get(o.payment_id)?.is_cancelled)
          .reduce((s, o) => s + o.allocated_amount, 0);
        if (next < otherActive) {
          return {
            status: 'allocation_conflict',
            reason: `Accounting integrity error: invoice ${inv.invoice_number} paid_amount (${next}) would fall below active allocations (${otherActive})`,
          };
        }
        stagedInvPaid.set(inv.id, next);
      }
    }

    if (args.is_cancelled) {
      for (const [id, paid] of stagedInvPaid.entries()) {
        const inv = this.invoices.get(id)!;
        inv.paid_amount = paid;
        inv.status = this.deriveStatus(inv, paid);
      }
      this.allocations = this.allocations.filter((a) => a.payment_id !== args.payment_id);
      pay.is_cancelled = true;
      pay.unallocated_amount = 0;
      pay.invoice_id = null;
      pay.source_hash = args.source_hash;
      return { status: 'cancelled' };
    }

    const newAllocs = args.allocations || [];
    const newAmt = this.round2(args.amount);
    let totalAlloc = 0;
    for (const a of newAllocs) {
      const inv = this.invoices.get(a.invoice_id);
      if (!inv || inv.business_id !== args.business_id || inv.customer_id !== args.customer_id || inv.status === 'cancelled') {
        return { status: 'allocation_conflict', reason: 'invalid allocation target' };
      }
      const basePaid = stagedInvPaid.get(inv.id) ?? inv.paid_amount;
      if (a.amount <= 0 || basePaid + a.amount > inv.total_amount) {
        return { status: 'allocation_conflict', reason: 'exceeds invoice balance' };
      }
      totalAlloc = this.round2(totalAlloc + a.amount);
      if (totalAlloc > newAmt) return { status: 'allocation_conflict', reason: 'exceeds receipt amount' };
      stagedInvPaid.set(inv.id, this.round2(basePaid + a.amount));
    }

    for (const [id, paid] of stagedInvPaid.entries()) {
      const inv = this.invoices.get(id)!;
      inv.paid_amount = paid;
      inv.status = this.deriveStatus(inv, paid);
    }
    this.allocations = this.allocations.filter((a) => a.payment_id !== args.payment_id);
    for (const a of newAllocs) {
      this.allocations.push({
        id: this.nextId('alloc'),
        business_id: args.business_id,
        payment_id: args.payment_id,
        invoice_id: a.invoice_id,
        allocated_amount: this.round2(a.amount),
        source: 'tally',
        external_allocation_id: null,
      });
    }
    pay.customer_id = args.customer_id;
    pay.invoice_id = newAllocs.length === 1 ? newAllocs[0].invoice_id : null;
    pay.amount = newAmt;
    pay.unallocated_amount = this.round2(newAmt - totalAlloc);
    pay.payment_date = args.payment_date;
    pay.payment_method = args.payment_method;
    pay.is_cancelled = false;
    pay.source_hash = args.source_hash;
    pay.connection_id = pay.connection_id || mapping.connection_id;
    pay.external_company_id = pay.external_company_id || mapping.external_company_id.trim();
    pay.external_id = pay.external_id || mapping.external_id.trim();
    return { status: 'updated', unallocated_amount: pay.unallocated_amount };
  }
}

function makeFixture(): FinancialAuditSimulator {
  const sim = new FinancialAuditSimulator();
  sim.businesses.set('biz-1', { id: 'biz-1', owner_id: 'user-owner' });
  sim.businesses.set('biz-2', { id: 'biz-2', owner_id: 'user-other' });
  sim.members.set('biz-1:user-owner', 'owner');
  sim.members.set('biz-1:user-member', 'member');
  sim.members.set('biz-1:user-viewer', 'viewer');
  sim.members.set('biz-2:user-other', 'owner');

  sim.customers.set('cust-1', { id: 'cust-1', business_id: 'biz-1', name: 'Bharat Steel' });
  sim.customers.set('cust-1b', { id: 'cust-1b', business_id: 'biz-1', name: 'Shree Traders' });
  sim.customers.set('cust-2', { id: 'cust-2', business_id: 'biz-2', name: 'Other Biz Buyer' });

  sim.insertInvoice({
    id: 'inv-1',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-101',
    total_amount: 1000,
    paid_amount: 0,
    due_date: '2027-01-15',
    status: 'unpaid',
  });
  sim.insertInvoice({
    id: 'inv-2',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-102',
    total_amount: 2000,
    paid_amount: 0,
    due_date: '2027-01-20',
    status: 'unpaid',
  });
  sim.insertInvoice({
    id: 'inv-cancelled',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'INV-CANC',
    total_amount: 500,
    paid_amount: 0,
    due_date: '2027-01-20',
    status: 'cancelled',
  });
  sim.insertInvoice({
    id: 'inv-cust1b',
    business_id: 'biz-1',
    customer_id: 'cust-1b',
    invoice_number: 'INV-103',
    total_amount: 1500,
    paid_amount: 0,
    due_date: '2027-01-20',
    status: 'unpaid',
  });
  sim.insertInvoice({
    id: 'inv-biz2',
    business_id: 'biz-2',
    customer_id: 'cust-2',
    invoice_number: 'INV-201',
    total_amount: 3000,
    paid_amount: 0,
    due_date: '2027-01-20',
    status: 'unpaid',
  });

  sim.importBatches.set('batch-b1', { id: 'batch-b1', business_id: 'biz-1', user_id: 'user-owner', source: 'excel' });
  sim.importBatches.set('batch-b2', { id: 'batch-b2', business_id: 'biz-2', user_id: 'user-other', source: 'csv' });
  sim.connections.set('conn-b1-a', { id: 'conn-b1-a', business_id: 'biz-1' });
  sim.connections.set('conn-b1-b', { id: 'conn-b1-b', business_id: 'biz-1' });
  sim.connections.set('conn-b2', { id: 'conn-b2', business_id: 'biz-2' });

  return sim;
}

test('Section 11.1 Payment creation & Source trust (simulated)', () => {
  const sim = makeFixture();
  const user: CallerContext = { role: 'authenticated', userId: 'user-owner' };

  // Valid fully allocated payment
  const pFull = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1000,
    payment_date: '2026-12-10',
    payment_method: 'UPI',
    allocations: [{ invoice_id: 'inv-1', amount: 1000 }],
  });
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 1000);
  assert.equal(sim.invoices.get('inv-1')!.status, 'paid');
  assert.equal(sim.payments.get(pFull)!.unallocated_amount, 0);

  // Valid partially allocated payment (amount 1200 -> 500 to inv-2, 700 unallocated)
  const pPart = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1200,
    payment_date: '2026-12-11',
    payment_method: 'Bank Transfer',
    allocations: [{ invoice_id: 'inv-2', amount: 500 }],
  });
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 500);
  assert.equal(sim.invoices.get('inv-2')!.status, 'partially_paid');
  assert.equal(sim.payments.get(pPart)!.unallocated_amount, 700);

  // Valid unallocated receipt
  const pUnalloc = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 300,
    payment_date: '2026-12-12',
    payment_method: 'Cash',
    allocations: [],
  });
  assert.equal(sim.payments.get(pUnalloc)!.unallocated_amount, 300);

  // Invalid zero/negative amount
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 0,
        payment_date: '2026-12-12',
      }),
    /greater than zero/
  );
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: -50,
        payment_date: '2026-12-12',
      }),
    /greater than zero/
  );

  // Invalid payment method
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        payment_method: 'CryptoToken',
      }),
    /payments_payment_method_check/
  );

  // Invalid null date
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: null,
      }),
    /Payment date is required/
  );

  // Payment against cancelled invoice
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        allocations: [{ invoice_id: 'inv-cancelled', amount: 100 }],
      }),
    /cancelled invoice/
  );

  // Payment against another business's invoice
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        allocations: [{ invoice_id: 'inv-biz2', amount: 100 }],
      }),
    /Cross-business or cross-customer/
  );

  // Payment against another customer's invoice
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        allocations: [{ invoice_id: 'inv-cust1b', amount: 100 }],
      }),
    /Cross-business or cross-customer/
  );

  // Authenticated user spoofing Tally source -> MUST reject; tally_file -> allowed
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        source: 'tally',
      }),
    /Tally payment source requires server-side integration context/
  );
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        source: 'tally_agent',
      }),
    /Tally payment source requires server-side integration context/
  );
  const pTallyFile = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 100,
    payment_date: '2026-12-12',
    source: 'tally_file',
  });
  assert.equal(sim.payments.get(pTallyFile)!.source, 'tally_file');
});

test('Section 11.2 Allocation & concurrency invariants (simulated)', async () => {
  const sim = makeFixture();
  const user: CallerContext = { role: 'authenticated', userId: 'user-owner' };

  // Multiple allocations from one payment (1500 -> 600 to inv-1, 400 to inv-2, 500 left unallocated)
  const pId = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1500,
    payment_date: '2026-12-10',
    allocations: [
      { invoice_id: 'inv-1', amount: 600 },
      { invoice_id: 'inv-2', amount: 400 },
    ],
  });
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 600);
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 400);
  assert.equal(sim.payments.get(pId)!.unallocated_amount, 500);

  // Staged partial allocation to same invoice (valid multiple allocation rows within remaining 400)
  sim.allocateExistingPayment(user, pId, 'inv-1', 250);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 850);
  assert.equal(sim.payments.get(pId)!.unallocated_amount, 250);

  // Allocation exceeding remaining payment unallocated balance (250 left, ask 300)
  assert.throws(() => sim.allocateExistingPayment(user, pId, 'inv-2', 300), /exceeds unallocated balance/);

  // Allocation exceeding invoice balance (inv-1 has 150 remaining; payment has 250 unallocated)
  assert.throws(() => sim.allocateExistingPayment(user, pId, 'inv-1', 200), /exceeds invoice balance/);

  // Cancelled invoice / cross-business invoice rejected
  assert.throws(() => sim.allocateExistingPayment(user, pId, 'inv-cancelled', 100), /cancelled invoice/);
  assert.throws(() => sim.allocateExistingPayment(user, pId, 'inv-biz2', 100), /Cross-business/);

  // Simulated concurrent allocation race against remaining balance (inv-1 has 150 remaining)
  const pExtra = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 500,
    payment_date: '2026-12-10',
    allocations: [],
  });
  const results = await Promise.allSettled([
    sim.concurrentRun('inv:inv-1', () => sim.allocateExistingPayment(user, pId, 'inv-1', 150)),
    sim.concurrentRun('inv:inv-1', () => sim.allocateExistingPayment(user, pExtra, 'inv-1', 150)),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 1000);
  assert.equal(sim.invoices.get('inv-1')!.status, 'paid');
});

test('Section 11.3 Reversal scenarios preserve balances & audit trail (simulated)', () => {
  const sim = makeFixture();
  const user: CallerContext = { role: 'authenticated', userId: 'user-owner' };

  const pFull = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1000,
    payment_date: '2026-12-10',
    allocations: [{ invoice_id: 'inv-1', amount: 1000 }],
  });
  const pPart = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1200,
    payment_date: '2026-12-10',
    allocations: [{ invoice_id: 'inv-2', amount: 700 }],
  });
  const pUnalloc = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 300,
    payment_date: '2026-12-10',
    allocations: [],
  });

  // Reverse full
  sim.reversePaymentWithAllocations(user, pFull);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 0);
  assert.equal(sim.invoices.get('inv-1')!.status, 'unpaid');
  assert.equal(sim.payments.get(pFull)!.is_cancelled, true);

  // Repeated reversal is idempotent & preserves audit history
  sim.reversePaymentWithAllocations(user, pFull);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 0);
  assert.ok(sim.payments.get(pFull)!.cancelled_at);
  assert.equal(sim.payments.get(pFull)!.cancel_reason, 'Reversed');

  // Reverse partial & multi-allocation
  sim.reversePaymentWithAllocations(user, pPart);
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 0);
  assert.equal(sim.payments.get(pPart)!.unallocated_amount, 0);

  // Reverse unallocated
  sim.reversePaymentWithAllocations(user, pUnalloc);
  assert.equal(sim.payments.get(pUnalloc)!.unallocated_amount, 0);
  assert.equal(sim.payments.get(pUnalloc)!.is_cancelled, true);
});

test('Section 11.4 Imports, batch ownership, external-id idempotency, concurrency & invoice uniqueness (simulated)', async () => {
  const sim = makeFixture();
  const user1: CallerContext = { role: 'authenticated', userId: 'user-owner' };
  const user2: CallerContext = { role: 'authenticated', userId: 'user-other' };
  const svc: CallerContext = { role: 'service_role' };

  // Re-import identical payment (idempotent retry returns same payment id without double-crediting inv-1)
  const firstId = sim.recordPaymentWithAllocations(user1, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 400,
    payment_date: '2026-12-10',
    payment_method: 'UPI',
    source: 'csv',
    external_id: 'CSV-RCPT-1',
    import_batch_id: 'batch-b1',
    allocations: [{ invoice_id: 'inv-1', amount: 400 }],
  });
  const retryId = sim.recordPaymentWithAllocations(user1, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 400,
    payment_date: '2026-12-10',
    payment_method: 'UPI',
    source: 'csv',
    external_id: 'CSV-RCPT-1',
    import_batch_id: 'batch-b1',
    allocations: [{ invoice_id: 'inv-1', amount: 400 }],
  });
  assert.equal(retryId, firstId);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 400);

  // Re-import same external_id with changed metadata/amount -> conflict, no silent overwrite
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user1, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 450,
        payment_date: '2026-12-10',
        payment_method: 'UPI',
        source: 'csv',
        external_id: 'CSV-RCPT-1',
        import_batch_id: 'batch-b1',
      }),
    /Duplicate external payment identity/
  );
  assert.equal(sim.payments.get(firstId)!.amount, 400);

  // Same external_id in different business -> allowed
  const b2Id = sim.recordPaymentWithAllocations(user2, {
    business_id: 'biz-2',
    customer_id: 'cust-2',
    amount: 500,
    payment_date: '2026-12-10',
    source: 'csv',
    external_id: 'CSV-RCPT-1',
    import_batch_id: 'batch-b2',
  });
  assert.notEqual(b2Id, firstId);

  // Same external_id in two different Tally companies -> allowed
  const compA = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 200,
    payment_date: '2026-12-10',
    source: 'tally',
    external_id: 'VCH-GUID-9',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    source_hash: 'h1',
  });
  const compB = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 200,
    payment_date: '2026-12-10',
    source: 'tally',
    external_id: 'VCH-GUID-9',
    connection_id: 'conn-b1-b',
    external_company_id: 'comp-B',
    source_hash: 'h1',
  });
  assert.notEqual(compA, compB);

  // Missing external_id -> multiple manual payments allowed cleanly
  const m1 = sim.recordPaymentWithAllocations(user1, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 50,
    payment_date: '2026-12-10',
  });
  const m2 = sim.recordPaymentWithAllocations(user1, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 50,
    payment_date: '2026-12-10',
  });
  assert.notEqual(m1, m2);

  // Concurrent duplicate Tally submission (retry after simulated timeout / double-send)
  const concurrentIds = await Promise.all([
    sim.concurrentRun('ext:VCH-CONC-1', () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 300,
        payment_date: '2026-12-11',
        source: 'tally',
        external_id: 'VCH-CONC-1',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
        source_hash: 'h-conc',
        allocations: [{ invoice_id: 'inv-1', amount: 300 }],
      })
    ),
    sim.concurrentRun('ext:VCH-CONC-1', () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 300,
        payment_date: '2026-12-11',
        source: 'tally',
        external_id: 'VCH-CONC-1',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
        source_hash: 'h-conc',
        allocations: [{ invoice_id: 'inv-1', amount: 300 }],
      })
    ),
  ]);
  assert.equal(concurrentIds[0], concurrentIds[1]);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 700); // 400 + 300, never 1000!

  // Invalid / nonexistent & cross-business import_batch_id rejected
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user1, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        source: 'csv',
        import_batch_id: 'batch-missing',
      }),
    /nonexistent import_batch_id/
  );
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user1, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-12',
        source: 'csv',
        import_batch_id: 'batch-b2',
      }),
    /Cross-business/
  );

  // Active invoice number case-insensitive uniqueness + cancelled invoice reuse
  assert.throws(
    () =>
      sim.insertInvoice({
        id: 'inv-dup',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        invoice_number: 'inv-101',
        total_amount: 100,
        paid_amount: 0,
        due_date: '2027-01-25',
        status: 'draft',
      }),
    /idx_invoices_business_number_unique/
  );
  sim.insertInvoice({
    id: 'inv-reuse',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_number: 'inv-canc',
    total_amount: 500,
    paid_amount: 0,
    due_date: '2027-01-25',
    status: 'unpaid',
  });
});

test('Section 11.5 Tally synchronization invariants (simulated)', () => {
  const sim = makeFixture();
  const user: CallerContext = { role: 'authenticated', userId: 'user-owner' };
  const svc: CallerContext = { role: 'service_role' };

  const manualPayId = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 200,
    payment_date: '2026-12-10',
    source: 'manual',
  });

  // Manual payment supplied to sync_update_tally_receipt -> MUST throw
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: manualPayId,
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 999,
        payment_date: '2026-12-10',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-bad',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
      }),
    /Cannot update non-Tally payment/
  );

  // First receipt sync
  const tallyPayId = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 800,
    payment_date: '2026-12-10',
    payment_method: 'Bank Transfer',
    source: 'tally',
    external_id: 'TALLY-RCPT-1',
    source_hash: 'h1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    allocations: [{ invoice_id: 'inv-1', amount: 800 }],
  });
  sim.sourceMappings.push({
    business_id: 'biz-1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    entity_type: 'payment',
    external_id: 'TALLY-RCPT-1',
    internal_record_id: tallyPayId,
  });
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 800);

  // Wrong connection_id or different business rejected
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: tallyPayId,
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 800,
        payment_date: '2026-12-10',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h2',
        connection_id: 'conn-b1-b',
        external_company_id: 'comp-A',
      }),
    /Cross-connection payment update rejected/
  );

  // Changed receipt amount & changed allocation -> shifts from inv-1 (800) to inv-2 (1100)
  const updRes = sim.syncUpdateTallyReceipt(svc, {
    payment_id: tallyPayId,
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1200,
    payment_date: '2026-12-10',
    payment_method: 'Bank Transfer',
    is_cancelled: false,
    source_hash: 'h2',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    allocations: [{ invoice_id: 'inv-2', amount: 1100 }],
  });
  assert.equal(updRes.status, 'updated');
  assert.equal(updRes.unallocated_amount, 100);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 0);
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 1100);

  // Manually edited payment -> returns edited_conflict without modifying balances
  sim.payments.get(tallyPayId)!.manually_edited_after_sync = true;
  const confRes = sim.syncUpdateTallyReceipt(svc, {
    payment_id: tallyPayId,
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 500,
    payment_date: '2026-12-10',
    payment_method: 'Bank Transfer',
    is_cancelled: false,
    source_hash: 'h3',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    allocations: [],
  });
  assert.equal(confRes.status, 'edited_conflict');
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 1100);

  // Reset manual flag -> Cancelled Tally receipt reverses inv-2 cleanly
  sim.payments.get(tallyPayId)!.manually_edited_after_sync = false;
  const cancRes = sim.syncUpdateTallyReceipt(svc, {
    payment_id: tallyPayId,
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 1200,
    payment_date: '2026-12-10',
    payment_method: 'Bank Transfer',
    is_cancelled: true,
    source_hash: 'h4',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
  });
  assert.equal(cancRes.status, 'cancelled');
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 0);

  // Legacy 1-to-1 Tally payment (no allocation rows, invoice_id set): blocks corruption below other active allocations
  sim.payments.set('pay-legacy-tally', {
    id: 'pay-legacy-tally',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_id: 'inv-1',
    amount: 500,
    unallocated_amount: 0,
    payment_date: '2026-12-01',
    payment_method: 'Bank Transfer',
    transaction_reference: null,
    notes: null,
    source: 'tally',
    external_id: 'LEGACY-1',
    import_batch_id: null,
    source_hash: 'hl',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    is_cancelled: false,
    cancelled_at: null,
    cancel_reason: null,
    manually_edited_after_sync: false,
  });
  sim.sourceMappings.push({
    business_id: 'biz-1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    entity_type: 'payment',
    external_id: 'LEGACY-1',
    internal_record_id: 'pay-legacy-tally',
  });
  sim.invoices.get('inv-1')!.paid_amount = 500;
  // Simulate another active allocation occupying 300 of inv-1 (paid_amount inconsistently still 500)
  sim.allocations.push({
    id: 'alloc-other',
    business_id: 'biz-1',
    payment_id: 'pay-other-active',
    invoice_id: 'inv-1',
    allocated_amount: 300,
    source: 'manual',
    external_allocation_id: null,
  });
  sim.payments.set('pay-other-active', {
    id: 'pay-other-active',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_id: 'inv-1',
    amount: 300,
    unallocated_amount: 0,
    payment_date: '2026-12-02',
    payment_method: 'UPI',
    transaction_reference: null,
    notes: null,
    source: 'manual',
    external_id: null,
    import_batch_id: null,
    source_hash: null,
    connection_id: null,
    external_company_id: null,
    is_cancelled: false,
    cancelled_at: null,
    cancel_reason: null,
    manually_edited_after_sync: false,
  });
  const legRes = sim.syncUpdateTallyReceipt(svc, {
    payment_id: 'pay-legacy-tally',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 500,
    payment_date: '2026-12-01',
    payment_method: 'Bank Transfer',
    is_cancelled: true,
    source_hash: 'hl-2',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
  });
  assert.equal(legRes.status, 'allocation_conflict');
  assert.match(legRes.reason || '', /would fall below active allocations/);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 500);
});

test('Migration 006 Review: whitespace normalization, empty external IDs, connection ownership, ambiguous mappings & legacy compatibility (simulated)', async () => {
  const sim = makeFixture();
  const user: CallerContext = { role: 'authenticated', userId: 'user-owner' };
  const svc: CallerContext = { role: 'service_role' };

  // 1. Whitespace-padded external_id normalizes consistently (identical retry returns same ID; altered payload throws conflict)
  const wsCsvId = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 250,
    payment_date: '2026-12-10',
    payment_method: 'UPI',
    source: 'csv',
    external_id: '  CSV-WS-1  ',
    import_batch_id: 'batch-b1',
    allocations: [{ invoice_id: 'inv-1', amount: 250 }],
  });
  assert.equal(sim.payments.get(wsCsvId)!.external_id, 'CSV-WS-1');

  const wsCsvRetry = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 250,
    payment_date: '2026-12-10',
    payment_method: 'UPI',
    source: 'csv',
    external_id: 'CSV-WS-1',
    import_batch_id: 'batch-b1',
    allocations: [{ invoice_id: 'inv-1', amount: 250 }],
  });
  assert.equal(wsCsvRetry, wsCsvId);
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 250);

  // Altered invoice allocation with same trimmed external_id must reject instead of idempotently skipping
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(user, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 250,
        payment_date: '2026-12-10',
        payment_method: 'UPI',
        source: 'csv',
        external_id: ' CSV-WS-1',
        import_batch_id: 'batch-b1',
        allocations: [{ invoice_id: 'inv-2', amount: 250 }],
      }),
    /Duplicate external payment identity/
  );

  // Simulate historical un-trimmed DB row in payments still colliding via normalized lookup
  sim.payments.set('pay-hist-raw', {
    id: 'pay-hist-raw',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_id: null,
    amount: 100,
    unallocated_amount: 100,
    payment_date: '2026-12-05',
    payment_method: 'Bank Transfer',
    transaction_reference: null,
    notes: null,
    source: 'tally',
    external_id: '  HIST-RAW-1 ',
    import_batch_id: null,
    source_hash: 'h-raw',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    is_cancelled: false,
    cancelled_at: null,
    cancel_reason: null,
    manually_edited_after_sync: false,
  });
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 120,
        payment_date: '2026-12-05',
        source: 'tally',
        external_id: 'HIST-RAW-1',
        source_hash: 'h-raw-2',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
      }),
    /Duplicate external payment identity/
  );

  // 2. Empty and whitespace-only external_ids are stored as NULL and never collide
  const empty1 = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 75,
    payment_date: '2026-12-12',
    source: 'excel',
    external_id: '',
  });
  const empty2 = sim.recordPaymentWithAllocations(user, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 75,
    payment_date: '2026-12-12',
    source: 'excel',
    external_id: '   ',
  });
  assert.notEqual(empty1, empty2);
  assert.equal(sim.payments.get(empty1)!.external_id, null);
  assert.equal(sim.payments.get(empty2)!.external_id, null);

  // 3. Concurrent duplicate submissions with whitespace normalization collapse to 1 row
  const concResults = await Promise.all([
    sim.concurrentRun('ext:VCH-WS-CONC', () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 300,
        payment_date: '2026-12-13',
        source: 'tally',
        external_id: '  VCH-WS-CONC  ',
        source_hash: 'hc1',
        connection_id: 'conn-b1-a',
        external_company_id: ' comp-A ',
        allocations: [{ invoice_id: 'inv-2', amount: 300 }],
      })
    ),
    sim.concurrentRun('ext:VCH-WS-CONC', () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 300,
        payment_date: '2026-12-13',
        source: 'tally',
        external_id: 'VCH-WS-CONC',
        source_hash: 'hc1',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
        allocations: [{ invoice_id: 'inv-2', amount: 300 }],
      })
    ),
  ]);
  assert.equal(concResults[0], concResults[1]);
  assert.equal(sim.invoices.get('inv-2')!.paid_amount, 300);

  // 4 & 5. Same voucher ID across different companies & across different connections in same business
  const sameConnDiffComp = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 150,
    payment_date: '2026-12-13',
    source: 'tally',
    external_id: 'SHARED-VCH-77',
    source_hash: 'h-c1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
  });
  const sameConnCompB = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 150,
    payment_date: '2026-12-13',
    source: 'tally',
    external_id: 'SHARED-VCH-77',
    source_hash: 'h-c1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-B',
  });
  const diffConnSameComp = sim.recordPaymentWithAllocations(svc, {
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 150,
    payment_date: '2026-12-13',
    source: 'tally',
    external_id: 'SHARED-VCH-77',
    source_hash: 'h-c1',
    connection_id: 'conn-b1-b',
    external_company_id: 'comp-A',
  });
  assert.equal(new Set([sameConnDiffComp, sameConnCompB, diffConnSameComp]).size, 3);

  // 6 & 7. Missing connection_id / external_company_id and wrong-business connection_id rejected in both RPCs
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-13',
        source: 'tally',
        external_id: 'NO-CONN-1',
        connection_id: null,
        external_company_id: 'comp-A',
      }),
    /requires a valid connection_id/
  );
  assert.throws(
    () =>
      sim.recordPaymentWithAllocations(svc, {
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 100,
        payment_date: '2026-12-13',
        source: 'tally',
        external_id: 'WRONG-BIZ-CONN',
        connection_id: 'conn-b2',
        external_company_id: 'comp-A',
      }),
    /Cross-business or nonexistent connection_id/
  );
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: sameConnDiffComp,
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 150,
        payment_date: '2026-12-13',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-null',
        connection_id: null,
        external_company_id: 'comp-A',
      }),
    /requires a valid connection_id/
  );
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: sameConnDiffComp,
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 150,
        payment_date: '2026-12-13',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-wrong-biz',
        connection_id: 'conn-b2',
        external_company_id: 'comp-A',
      }),
    /Cross-business or nonexistent connection_id/
  );

  // 8. Conflicting / ambiguous source_mappings rejected explicitly (never silently picking one)
  sim.sourceMappings.push(
    {
      business_id: 'biz-1',
      connection_id: 'conn-b1-a',
      external_company_id: 'comp-A',
      entity_type: 'payment',
      external_id: 'SHARED-VCH-77',
      internal_record_id: sameConnDiffComp,
    },
    {
      business_id: 'biz-1',
      connection_id: 'conn-b1-b',
      external_company_id: 'comp-B',
      entity_type: 'payment',
      external_id: 'SHARED-VCH-77',
      internal_record_id: sameConnDiffComp,
    }
  );
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: sameConnDiffComp,
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 200,
        payment_date: '2026-12-13',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-ambig',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
      }),
    /Ambiguous source_mappings conflict/
  );

  // 9. Legacy Tally payments without connection metadata:
  //    (a) Unmapped legacy Tally payment (no source_mappings row) MUST be rejected, never guessed
  sim.payments.set('pay-legacy-unmapped', {
    id: 'pay-legacy-unmapped',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_id: null,
    amount: 400,
    unallocated_amount: 400,
    payment_date: '2026-11-20',
    payment_method: 'Bank Transfer',
    transaction_reference: null,
    notes: null,
    source: 'tally',
    external_id: 'OLD-UNMAPPED',
    import_batch_id: null,
    source_hash: 'h-old-1',
    connection_id: null,
    external_company_id: null,
    is_cancelled: false,
    cancelled_at: null,
    cancel_reason: null,
    manually_edited_after_sync: false,
  });
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: 'pay-legacy-unmapped',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 400,
        payment_date: '2026-11-20',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-old-2',
        connection_id: 'conn-b1-a',
        external_company_id: 'comp-A',
      }),
    /missing source_mappings record/
  );

  //    (b) Legacy Tally payment WITH single unambiguous source_mappings row -> wrong connection rejected; matching connection allowed & safely backfilled
  sim.payments.set('pay-legacy-mapped', {
    id: 'pay-legacy-mapped',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    invoice_id: null,
    amount: 400,
    unallocated_amount: 400,
    payment_date: '2026-11-21',
    payment_method: 'Bank Transfer',
    transaction_reference: null,
    notes: null,
    source: 'tally',
    external_id: 'OLD-MAPPED',
    import_batch_id: null,
    source_hash: 'h-lm-1',
    connection_id: null,
    external_company_id: null,
    is_cancelled: false,
    cancelled_at: null,
    cancel_reason: null,
    manually_edited_after_sync: false,
  });
  sim.sourceMappings.push({
    business_id: 'biz-1',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    entity_type: 'payment',
    external_id: 'OLD-MAPPED',
    internal_record_id: 'pay-legacy-mapped',
  });
  assert.throws(
    () =>
      sim.syncUpdateTallyReceipt(svc, {
        payment_id: 'pay-legacy-mapped',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        amount: 450,
        payment_date: '2026-11-21',
        payment_method: 'Bank Transfer',
        is_cancelled: false,
        source_hash: 'h-lm-bad',
        connection_id: 'conn-b1-b',
        external_company_id: 'comp-A',
      }),
    /Cross-connection payment update rejected in source_mappings/
  );
  const legOk = sim.syncUpdateTallyReceipt(svc, {
    payment_id: 'pay-legacy-mapped',
    business_id: 'biz-1',
    customer_id: 'cust-1',
    amount: 450,
    payment_date: '2026-11-21',
    payment_method: 'Bank Transfer',
    is_cancelled: false,
    source_hash: 'h-lm-2',
    connection_id: 'conn-b1-a',
    external_company_id: 'comp-A',
    allocations: [{ invoice_id: 'inv-1', amount: 450 }],
  });
  assert.equal(legOk.status, 'updated');
  assert.equal(sim.payments.get('pay-legacy-mapped')!.connection_id, 'conn-b1-a');
  assert.equal(sim.payments.get('pay-legacy-mapped')!.external_company_id, 'comp-A');
  assert.equal(sim.invoices.get('inv-1')!.paid_amount, 700); // 250 + 450
});

// ============================================================================
// 5. Migration 007 Security & Provenance Regression Tests (Static + Simulated)
// ============================================================================

test('Static SQL: Migration 007 enforces cancelled invoice immutability and preserves due_date provenance', () => {
  const m7Code = readMigrationCodeOnly('20261216000007_business_settings_and_atomic_invoicing.sql');

  // 1. Cancelled invoice immutability in enforce_invoice_financial_integrity()
  const trigStart = m7Code.indexOf('CREATE OR REPLACE FUNCTION public.enforce_invoice_financial_integrity()');
  const trigEnd = m7Code.indexOf('CREATE TRIGGER trg_enforce_invoice_financial_integrity');
  assert.ok(trigStart > 0 && trigEnd > trigStart);
  const trigBody = m7Code.slice(trigStart, trigEnd);

  assert.match(trigBody, /IF OLD\.status = 'cancelled' THEN/);
  assert.match(trigBody, /NEW\.status IS DISTINCT FROM OLD\.status/);
  assert.match(trigBody, /\(to_jsonb\(NEW\) - 'updated_at'\) IS DISTINCT FROM \(to_jsonb\(OLD\) - 'updated_at'\)/);
  assert.match(trigBody, /Cancelled invoice % cannot be reopened/);
  assert.match(trigBody, /Cancelled invoice % is immutable/);

  // 2. update_invoice_details() preserves due_date provenance unless due_date actually changes
  const updStart = m7Code.indexOf('CREATE OR REPLACE FUNCTION public.update_invoice_details(');
  const updEnd = m7Code.indexOf('CREATE OR REPLACE FUNCTION public.cancel_invoice(');
  assert.ok(updStart > 0 && updEnd > updStart);
  const updBody = m7Code.slice(updStart, updEnd);

  assert.match(updBody, /IF p_due_date IS DISTINCT FROM v_inv\.due_date THEN/);
  assert.match(updBody, /v_next_due_status := v_inv\.due_date_status;/);
  assert.match(updBody, /v_next_due_source := v_inv\.due_date_source;/);
  assert.match(updBody, /v_next_due_status NOT IN \('missing', 'unknown'\)/);
  assert.match(updBody, /due_date_status = v_next_due_status/);
  assert.match(updBody, /due_date_source = v_next_due_source/);

  // 3. import_invoices_batch() preserves due_date provenance on unchanged duplicate updates
  const impStart = m7Code.indexOf('CREATE OR REPLACE FUNCTION public.import_invoices_batch(');
  const impEnd = m7Code.indexOf('REVOKE ALL ON FUNCTION private.compute_next_invoice_number');
  assert.ok(impStart > 0 && impEnd > impStart);
  const impBody = m7Code.slice(impStart, impEnd);

  assert.match(impBody, /IF v_due_date IS DISTINCT FROM v_existing\.due_date THEN/);
  assert.match(impBody, /v_next_due_status := v_existing\.due_date_status;/);
  assert.match(impBody, /v_next_due_source := v_existing\.due_date_source;/);
  assert.match(impBody, /v_next_due_status NOT IN \('missing', 'unknown'\)/);
  assert.match(impBody, /due_date_status = v_next_due_status/);
  assert.match(impBody, /due_date_source = v_next_due_source/);
});

test('Migration 007 security regression (simulated): cancelled invoice immutability & due_date provenance', () => {
  interface SimInvoice {
    id: string;
    business_id: string;
    customer_id: string;
    invoice_number: string;
    due_date: string | null;
    due_date_status: 'actual' | 'estimated' | 'missing' | 'unknown';
    due_date_source: string;
    description: string | null;
    notes: string | null;
    subtotal: number;
    discount: number;
    tax_amount: number;
    total_amount: number;
    paid_amount: number;
    status: 'draft' | 'unpaid' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled';
    source: string;
    external_id: string | null;
    manually_edited_after_sync: boolean;
    manually_edited_fields: string[];
    updated_at: string;
  }

  const invStore = new Map<string, SimInvoice>([
    [
      'inv-cancelled',
      {
        id: 'inv-cancelled',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        invoice_number: 'INV-1001',
        due_date: '2026-12-10',
        due_date_status: 'actual',
        due_date_source: 'manual',
        description: 'Cancelled supply',
        notes: 'Voided',
        subtotal: 1000,
        discount: 0,
        tax_amount: 180,
        total_amount: 1180,
        paid_amount: 0,
        status: 'cancelled',
        source: 'manual',
        external_id: null,
        manually_edited_after_sync: false,
        manually_edited_fields: [],
        updated_at: '2026-12-01T00:00:00Z',
      },
    ],
    [
      'inv-tally-est',
      {
        id: 'inv-tally-est',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        invoice_number: 'TLY-200',
        due_date: '2026-12-01',
        due_date_status: 'estimated',
        due_date_source: 'tally_bill',
        description: 'Tally estimated due date invoice',
        notes: null,
        subtotal: 10000,
        discount: 0,
        tax_amount: 1800,
        total_amount: 11800,
        paid_amount: 0,
        status: 'overdue',
        source: 'tally',
        external_id: 'vch-200',
        manually_edited_after_sync: false,
        manually_edited_fields: [],
        updated_at: '2026-12-01T00:00:00Z',
      },
    ],
  ]);

  const directUpdateInvoice = (
    role: 'authenticated' | 'service_role',
    id: string,
    patch: Partial<SimInvoice>
  ) => {
    const oldRow = invStore.get(id)!;
    const newRow: SimInvoice = { ...oldRow, ...patch };
    if (role !== 'service_role') {
      if (newRow.paid_amount !== oldRow.paid_amount) {
        throw new Error('Direct updates to invoice paid_amount are prohibited; use payment RPCs');
      }
      if (oldRow.source === 'tally' && newRow.source !== oldRow.source) {
        throw new Error(`Cannot overwrite source of Tally-synced invoice ${oldRow.id}`);
      }
      if (oldRow.status === 'cancelled') {
        if (newRow.status !== oldRow.status) {
          throw new Error(`Cancelled invoice ${oldRow.id} cannot be reopened or have its status changed`);
        }
        const { updated_at: _oUpd, ...oldComparable } = oldRow;
        const { updated_at: _nUpd, ...newComparable } = newRow;
        if (JSON.stringify(newComparable) !== JSON.stringify(oldComparable)) {
          throw new Error(`Cancelled invoice ${oldRow.id} is immutable and cannot be modified`);
        }
      }
    }
    invStore.set(id, newRow);
    return newRow;
  };

  // 1-5: Cancelled invoice rejects reopen, description, due_date, customer_id, and amounts
  assert.throws(() => directUpdateInvoice('authenticated', 'inv-cancelled', { status: 'unpaid' }), /cannot be reopened/);
  assert.throws(() => directUpdateInvoice('authenticated', 'inv-cancelled', { description: 'Altered' }), /immutable/);
  assert.throws(() => directUpdateInvoice('authenticated', 'inv-cancelled', { due_date: '2027-01-15' }), /immutable/);
  assert.throws(() => directUpdateInvoice('authenticated', 'inv-cancelled', { customer_id: 'cust-2' }), /immutable/);
  assert.throws(() => directUpdateInvoice('authenticated', 'inv-cancelled', { subtotal: 2000, total_amount: 2180 }), /immutable/);

  // 6: Service role still allowed when authorized system sync updates/reopens cancelled Tally invoice
  const svcUpdated = directUpdateInvoice('service_role', 'inv-cancelled', { status: 'unpaid', description: 'Tally uncancelled' });
  assert.equal(svcUpdated.status, 'unpaid');

  // 10-12: Description-only & amount-only edits preserve estimated/tally_bill provenance; explicit due-date change marks actual/manual
  const updateDetails = (
    id: string,
    p_due_date: string | null,
    p_subtotal: number,
    p_discount: number,
    p_tax: number,
    p_desc: string | null
  ) => {
    const oldRow = invStore.get(id)!;
    const dueChanged = p_due_date !== oldRow.due_date;
    const nextDueStatus = dueChanged ? (p_due_date ? 'actual' : 'missing') : oldRow.due_date_status;
    const nextDueSource = dueChanged ? (p_due_date ? 'manual' : 'missing') : oldRow.due_date_source;
    const tot = Number((p_subtotal - p_discount + p_tax).toFixed(2));
    const edited = [...oldRow.manually_edited_fields];
    if (oldRow.source === 'tally') {
      if (p_desc !== oldRow.description && !edited.includes('description')) edited.push('description');
      if (dueChanged && !edited.includes('due_date')) edited.push('due_date');
    }
    const next: SimInvoice = {
      ...oldRow,
      due_date: p_due_date,
      due_date_status: nextDueStatus,
      due_date_source: nextDueSource,
      subtotal: p_subtotal,
      discount: p_discount,
      tax_amount: p_tax,
      total_amount: tot,
      description: p_desc,
      manually_edited_after_sync: oldRow.source === 'tally',
      manually_edited_fields: edited,
    };
    invStore.set(id, next);
    return next;
  };

  // Description-only edit
  const afterDesc = updateDetails('inv-tally-est', '2026-12-01', 10000, 0, 1800, 'Edited description only');
  assert.equal(afterDesc.due_date_status, 'estimated');
  assert.equal(afterDesc.due_date_source, 'tally_bill');
  assert.equal(afterDesc.source, 'tally');
  assert.equal(afterDesc.external_id, 'vch-200');
  assert.equal(afterDesc.manually_edited_after_sync, true);

  // Amount-only edit
  const afterAmt = updateDetails('inv-tally-est', '2026-12-01', 12000, 0, 2160, 'Edited description only');
  assert.equal(afterAmt.due_date_status, 'estimated');
  assert.equal(afterAmt.due_date_source, 'tally_bill');
  assert.equal(afterAmt.total_amount, 14160);

  // Explicit due_date edit
  const afterDue = updateDetails('inv-tally-est', '2026-12-25', 12000, 0, 2160, 'Edited description only');
  assert.equal(afterDue.due_date_status, 'actual');
  assert.equal(afterDue.due_date_source, 'manual');
});
