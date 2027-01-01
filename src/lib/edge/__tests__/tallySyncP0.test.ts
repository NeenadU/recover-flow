import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { planReceiptAllocationResolution } from '../../../../supabase/functions/tally-sync/syncLogic.ts';

const ROOT_DIR = path.resolve(process.cwd());
const BIZ_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_BIZ_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CONN_ID = 'abababab-abab-4bab-8bab-abababababab';
const AGENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SYNC_LOG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_BIZ_SYNC_LOG_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OTHER_CONN_SYNC_LOG_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VALID_TOKEN = `rfa_${'0123456789abcdef'.repeat(4)}`;
const COMPANY_ID = 'TALLY-COMP-001';

function sha256HexSync(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function matchIlike(value: unknown, pattern: string): boolean {
  if (typeof value !== 'string') return false;
  // Model PostgREST behavior: unescaped/raw '*' in ?col=ilike.<pattern> is converted to '%'
  // before PostgreSQL evaluates ILIKE with default '\\' escape character.
  const pgPattern = pattern.replace(/\*/g, '%');
  let regexStr = '^';
  for (let i = 0; i < pgPattern.length; i += 1) {
    const ch = pgPattern[i];
    if (ch === '\\' && i + 1 < pgPattern.length) {
      regexStr += pgPattern[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    } else if (ch === '%') {
      regexStr += '.*';
    } else if (ch === '_') {
      regexStr += '.';
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i').test(value);
}

interface FilterOp {
  type: 'eq' | 'neq' | 'gt' | 'in' | 'is' | 'ilike' | 'contains' | 'or';
  col: string;
  val: unknown;
}

interface MockDbState {
  businesses: Array<Record<string, unknown>>;
  sync_agents: Array<Record<string, unknown>>;
  integration_connections: Array<Record<string, unknown>>;
  sync_logs: Array<Record<string, unknown>>;
  sync_checkpoints: Array<Record<string, unknown>>;
  customers: Array<Record<string, unknown>>;
  customer_opening_balances: Array<Record<string, unknown>>;
  invoices: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  payment_allocations: Array<Record<string, unknown>>;
  source_mappings: Array<Record<string, unknown>>;
  reconciliation_issues: Array<Record<string, unknown>>;
  sync_customer_balance_reconciliation_items: Array<Record<string, unknown>>;
  sync_field_conflicts: Array<Record<string, unknown>>;
  tally_reprocessing_grants?: Array<Record<string, unknown>>;
  editedConflictResponse?: Record<string, unknown>;
  recordedQueries: Array<{ table: string; action: string; filters: FilterOp[]; payload?: unknown }>;
  recordedRpcs: Array<{ fn: string; args: Record<string, unknown> }>;
  failOn?: {
    invoicesSelect?: string;
    invoicesInsert?: string;
    invoicesUpdate?: string;
    customersUpdate?: string;
    openingBalancesInsert?: string;
    openingBalancesUpdate?: string;
    openingBalancesSelect?: string;
    paymentAllocationsSelect?: string;
    sourceMappingsSelect?: string;
    sourceMappingsSelectOnCall?: number;
    sourceMappingsSelectFailForEntity?: 'invoice' | 'payment';
    sourceMappingsInsert?: string;
    sourceMappingsUpdate?: string;
    syncCheckpointsUpsert?: string;
    syncLogsUpdate?: string;
    reconciliationIssuesSelect?: string;
    reconciliationIssuesInsert?: string;
    reconciliationIssuesInsertFailOnCall?: number;
    reconciliationIssuesUpdate?: string;
    recordPaymentRpc?: string;
    syncUpdateReceiptRpc?: string;
  };
  maxPostgrestRows?: number;
  syncUpdateReceiptStatusOverride?: { status: string; reason?: string };
  onAfterSelect?: (table: string, rows: Array<Record<string, unknown>>) => void;
}

function createMockSupabaseAdmin(state: MockDbState, nextSeq = () => Math.floor(Math.random() * 1e9)) {
  const selectCallCounts: Record<string, number> = {};
  let reconciliationIssueInsertCalls = 0;

  return {
    rpc(fn: string, args: Record<string, unknown>) {
      state.recordedRpcs.push({ fn, args });
      if (fn === 'record_payment_with_allocations') {
        if (state.failOn?.recordPaymentRpc) {
          return Promise.resolve({ data: null, error: { message: state.failOn.recordPaymentRpc } });
        }
        const payId = `99999999-0000-4000-8000-${String(nextSeq()).padStart(12, '0')}`;
        const allocs = Array.isArray(args.p_allocations)
          ? (args.p_allocations as Array<{ invoice_id: string; amount: number }>)
          : [];
        const totalAllocated = allocs.reduce((s, a) => s + Number(a.amount || 0), 0);
        state.payments.push({
          id: payId,
          business_id: args.p_business_id,
          customer_id: args.p_customer_id,
          amount: args.p_amount,
          unallocated_amount: Math.round((Number(args.p_amount) - totalAllocated) * 100) / 100,
          source: args.p_source,
          external_id: args.p_external_id,
          source_hash: args.p_source_hash,
        });
        for (const alloc of allocs) {
          state.payment_allocations.push({
            id: `88888888-0000-4000-8000-${String(nextSeq()).padStart(12, '0')}`,
            business_id: args.p_business_id,
            payment_id: payId,
            invoice_id: alloc.invoice_id,
            allocated_amount: alloc.amount,
          });
          const inv = state.invoices.find((i) => i.id === alloc.invoice_id);
          if (inv) {
            inv.paid_amount = Number(inv.paid_amount || 0) + Number(alloc.amount);
            inv.status = Number(inv.paid_amount) >= Number(inv.total_amount) ? 'paid' : 'partially_paid';
          }
        }
        return Promise.resolve({ data: payId, error: null });
      }
      if (fn === 'sync_update_tally_receipt') {
        if (state.failOn?.syncUpdateReceiptRpc) {
          return Promise.resolve({ data: null, error: { message: state.failOn.syncUpdateReceiptRpc } });
        }
        if (state.syncUpdateReceiptStatusOverride) {
          return Promise.resolve({ data: state.syncUpdateReceiptStatusOverride, error: null });
        }
        const priorAllocs = state.payment_allocations.filter((a) => a.payment_id === args.p_payment_id);
        for (const prev of priorAllocs) {
          const prevInv = state.invoices.find((i) => i.id === prev.invoice_id);
          if (prevInv) {
            prevInv.paid_amount = Math.max(
              0,
              Math.round((Number(prevInv.paid_amount || 0) - Number(prev.allocated_amount || 0)) * 100) / 100
            );
            prevInv.status =
              Number(prevInv.paid_amount) >= Number(prevInv.total_amount)
                ? 'paid'
                : Number(prevInv.paid_amount) > 0
                  ? 'partially_paid'
                  : 'unpaid';
          }
        }
        state.payment_allocations = state.payment_allocations.filter((a) => a.payment_id !== args.p_payment_id);

        const allocs = Array.isArray(args.p_allocations)
          ? (args.p_allocations as Array<{ invoice_id: string; amount: number; external_allocation_id?: string | null }>)
          : [];
        let totalAllocated = 0;
        for (const alloc of allocs) {
          totalAllocated += Number(alloc.amount || 0);
          state.payment_allocations.push({
            id: `88888888-0000-4000-8000-${String(nextSeq()).padStart(12, '0')}`,
            business_id: args.p_business_id,
            payment_id: args.p_payment_id,
            invoice_id: alloc.invoice_id,
            allocated_amount: alloc.amount,
            external_allocation_id: alloc.external_allocation_id ?? null,
          });
          const inv = state.invoices.find((i) => i.id === alloc.invoice_id);
          if (inv) {
            inv.paid_amount = Math.round((Number(inv.paid_amount || 0) + Number(alloc.amount)) * 100) / 100;
            inv.status = Number(inv.paid_amount) >= Number(inv.total_amount) ? 'paid' : 'partially_paid';
          }
        }
        const pay = state.payments.find((p) => p.id === args.p_payment_id);
        if (pay && !args.p_is_cancelled) {
          pay.amount = args.p_amount;
          pay.unallocated_amount = Math.round((Number(args.p_amount) - totalAllocated) * 100) / 100;
          pay.source_hash = args.p_source_hash;
        }
        return Promise.resolve({
          data: {
            status: args.p_is_cancelled ? 'cancelled' : 'updated',
            payment_id: args.p_payment_id,
            unallocated_amount: Math.round((Number(args.p_amount || 0) - totalAllocated) * 100) / 100,
          },
          error: null,
        });
      }
      if (fn === 'sync_start_run') {
        const conn = state.integration_connections.find(
          (c) => c.id === args.p_connection_id && c.business_id === args.p_business_id
        );
        if (!conn) return Promise.resolve({ data: null, error: { message: 'Connection not found' } });
        const extCoId = typeof args.p_external_company_id === 'string' ? args.p_external_company_id.trim() : '';
        if (conn.external_company_id && extCoId && conn.external_company_id !== extCoId) {
          return Promise.resolve({ data: { status: 'company_mismatch' }, error: null });
        }
        const newLogId = `log-start-${nextSeq()}`;
        const syncType = String(args.p_sync_type || 'incremental');
        state.sync_logs.push({
          id: newLogId,
          business_id: args.p_business_id,
          connection_id: args.p_connection_id,
          agent_id: args.p_agent_id,
          sync_type: syncType,
          status: 'running',
          records_processed: 0,
          records_created: 0,
          records_updated: 0,
          records_failed: 0,
          customer_balance_reconciliation_status: 'pending',
        });
        let claimedGrantId: string | null = null;
        if (syncType === 'reconciliation' || syncType === 'manual') {
          const grant = (state.tally_reprocessing_grants || []).find(
            (g) =>
              g.business_id === args.p_business_id &&
              g.connection_id === args.p_connection_id &&
              g.status === 'pending' &&
              g.allowed_sync_type === syncType
          );
          if (grant) {
            grant.status = 'active';
            grant.sync_log_id = newLogId;
            claimedGrantId = String(grant.id);
          }
        }
        conn.status = 'syncing';
        conn.last_error = null;
        const checkpoints = state.sync_checkpoints.filter(
          (c) => c.business_id === args.p_business_id && c.connection_id === args.p_connection_id
        );
        return Promise.resolve({
          data: { status: 'ok', sync_log_id: newLogId, reprocessing_grant_id: claimedGrantId, checkpoints },
          error: null,
        });
      }
      if (fn === 'sync_complete_run') {
        if (state.failOn?.syncLogsUpdate) {
          return Promise.resolve({ data: null, error: { message: state.failOn.syncLogsUpdate } });
        }
        const log = state.sync_logs.find(
          (l) =>
            l.id === args.p_sync_log_id &&
            l.business_id === args.p_business_id &&
            l.connection_id === args.p_connection_id
        );
        if (!log) return Promise.resolve({ data: { status: 'not_found' }, error: null });
        if (
          args.p_status === 'completed' &&
          (
            Number(log.records_failed || 0) > 0 ||
            log.customer_balance_reconciliation_status !== 'completed' ||
            state.sync_customer_balance_reconciliation_items.some(
              (item) => item.sync_log_id === args.p_sync_log_id && item.reconciled_at == null
            )
          )
        ) {
          return Promise.resolve({ data: { status: 'reconciliation_incomplete' }, error: null });
        }
        log.status = args.p_status;
        return Promise.resolve({ data: { status: 'ok', connection_status: 'connected' }, error: null });
      }
      if (fn === 'sync_upsert_tally_invoice') {
        const extId = String(args.p_external_id || '').trim();
        const extCo = String(args.p_external_company_id || '').trim();
        const invNum = String(args.p_invoice_number || '').trim();
        const incomingVer = args.p_external_version === null || args.p_external_version === undefined
          ? null
          : Number(args.p_external_version);
        const existingMap = state.source_mappings.find(
          (m) =>
            m.business_id === args.p_business_id &&
            m.connection_id === args.p_connection_id &&
            String(m.external_company_id || '').trim() === extCo &&
            m.entity_type === 'invoice' &&
            String(m.external_id || '').trim() === extId
        );

        if (existingMap) {
          const existingInv = state.invoices.find(
            (i) => i.id === existingMap.internal_record_id && i.business_id === args.p_business_id
          );
          if (state.onAfterSelect) {
            state.onAfterSelect('invoices', existingInv ? [existingInv] : []);
          }
          const refreshedMap = state.source_mappings.find((m) => m.id === existingMap.id);
          const refreshedInv = state.invoices.find(
            (i) => i.id === existingMap.internal_record_id && i.business_id === args.p_business_id
          );
          if (!refreshedMap || !refreshedInv) {
            return Promise.resolve({ data: null, error: { message: 'Target invoice or mapping record not found' } });
          }

          if (state.failOn?.invoicesUpdate) {
            return Promise.resolve({ data: null, error: { message: state.failOn.invoicesUpdate } });
          }
          if (state.failOn?.sourceMappingsUpdate) {
            return Promise.resolve({ data: null, error: { message: state.failOn.sourceMappingsUpdate } });
          }

          const storedVer =
            refreshedMap.external_version === null || refreshedMap.external_version === undefined
              ? null
              : Number(refreshedMap.external_version);
          let reprocessOk = false;

          if (storedVer !== null) {
            if (incomingVer === null) {
              return Promise.resolve({
                data: { status: 'unversioned_rejected', internal_record_id: refreshedInv.id, stored_version: storedVer },
                error: null,
              });
            }
            if (incomingVer < storedVer) {
              return Promise.resolve({
                data: {
                  status: 'stale_ignored',
                  internal_record_id: refreshedInv.id,
                  stored_version: storedVer,
                  incoming_version: incomingVer,
                },
                error: null,
              });
            }
            if (incomingVer === storedVer) {
              if (refreshedMap.source_hash === args.p_source_hash) {
                return Promise.resolve({ data: { status: 'noop', internal_record_id: refreshedInv.id }, error: null });
              }
              const log = state.sync_logs.find((l) => l.id === args.p_sync_log_id && l.status === 'running');
              const activeGrant = log
                ? (state.tally_reprocessing_grants || []).find(
                    (g) =>
                      g.business_id === args.p_business_id &&
                      g.connection_id === args.p_connection_id &&
                      g.sync_log_id === args.p_sync_log_id &&
                      g.status === 'active' &&
                      g.allowed_sync_type === log.sync_type
                  )
                : null;
              if (!activeGrant) {
                return Promise.resolve({
                  data: {
                    status: 'version_hash_conflict',
                    internal_record_id: refreshedInv.id,
                    external_version: storedVer,
                  },
                  error: null,
                });
              }
              reprocessOk = true;
            }
          } else if (incomingVer === null && refreshedMap.source_hash === args.p_source_hash) {
            return Promise.resolve({ data: { status: 'noop', internal_record_id: refreshedInv.id }, error: null });
          }

          if (refreshedInv.status === 'cancelled') {
            return Promise.resolve({
              data: {
                status: 'cancelled_immutable',
                internal_record_id: refreshedInv.id,
                existing_invoice_number: refreshedInv.invoice_number,
                has_active_manual_conflict: Boolean(refreshedInv.manually_edited_after_sync),
              },
              error: null,
            });
          }

          if (args.p_is_cancelled) {
            if (refreshedInv.manually_edited_after_sync) {
              if (state.editedConflictResponse) {
                return Promise.resolve({
                  data: {
                    status: 'edited_conflict',
                    internal_record_id: refreshedInv.id,
                    existing_total: Number(refreshedInv.total_amount),
                    ...state.editedConflictResponse,
                  },
                  error: null,
                });
              }
              return Promise.resolve({
                data: {
                  status: 'edited_conflict',
                  internal_record_id: refreshedInv.id,
                  existing_total: Number(refreshedInv.total_amount),
                  reason: 'manual_edit_vs_cancel',
                },
                error: null,
              });
            }
            if (Number(refreshedInv.paid_amount || 0) > 0) {
              return Promise.resolve({
                data: {
                  status: 'has_payments',
                  internal_record_id: refreshedInv.id,
                  paid_amount: Number(refreshedInv.paid_amount),
                },
                error: null,
              });
            }
            refreshedInv.tally_cancelled = true;
            refreshedInv.status = 'cancelled';
            refreshedInv.source_hash = args.p_source_hash;
            refreshedMap.source_hash = args.p_source_hash;
            if (incomingVer !== null) refreshedMap.external_version = incomingVer;
            if (reprocessOk) refreshedMap.last_reprocessed_at = new Date().toISOString();
            return Promise.resolve({ data: { status: 'cancelled', internal_record_id: refreshedInv.id }, error: null });
          }

          const paid = Math.round(Number(refreshedInv.paid_amount || 0) * 100) / 100;
          const prevTot = Math.round(Number(refreshedInv.total_amount) * 100) / 100;
          const nextTot = Math.round(Number(args.p_total_amount) * 100) / 100;
          if (nextTot < paid) {
            return Promise.resolve({
              data: {
                status: 'balance_conflict',
                internal_record_id: refreshedInv.id,
                expected_total: nextTot,
                paid_amount: paid,
              },
              error: null,
            });
          }

          const dueStatus = args.p_due_date_status === 'missing' || !args.p_due_date ? 'missing' : String(args.p_due_date_status);
          const dueReliable = dueStatus === 'actual' || dueStatus === 'estimated';
          const nextStatus = paid >= nextTot ? 'paid' : paid > 0 ? 'partially_paid' : 'unpaid';

          refreshedInv.invoice_number = invNum;
          refreshedInv.customer_id = args.p_customer_id;
          refreshedInv.invoice_date = args.p_invoice_date;
          refreshedInv.due_date = dueReliable ? args.p_due_date : null;
          refreshedInv.due_date_status = dueStatus;
          refreshedInv.due_date_source = dueReliable ? args.p_due_date_source : 'missing';
          refreshedInv.subtotal = args.p_subtotal;
          refreshedInv.discount = args.p_discount;
          refreshedInv.tax_amount = args.p_tax_amount;
          refreshedInv.total_amount = nextTot;
          refreshedInv.description = args.p_description;
          refreshedInv.status = nextStatus;
          refreshedInv.source_hash = args.p_source_hash;
          refreshedMap.source_hash = args.p_source_hash;
          if (incomingVer !== null) refreshedMap.external_version = incomingVer;
          if (reprocessOk) refreshedMap.last_reprocessed_at = new Date().toISOString();

          return Promise.resolve({
            data: {
              status: 'updated',
              internal_record_id: refreshedInv.id,
              conflicts: [],
              total_changed: nextTot !== prevTot,
              previous_total: prevTot,
              new_total: nextTot,
              due_date_reliable: dueReliable,
              reconcile_note: dueReliable ? null : 'No reliable bill due date available from Tally; excluded from overdue aging.',
            },
            error: null,
          });
        }

        // New invoice path
        if (state.failOn?.invoicesInsert) {
          return Promise.resolve({ data: null, error: { message: state.failOn.invoicesInsert } });
        }
        if (state.failOn?.sourceMappingsInsert) {
          return Promise.resolve({ data: null, error: { message: state.failOn.sourceMappingsInsert } });
        }
        if (args.p_is_cancelled) {
          return Promise.resolve({ data: { status: 'skipped_new_cancelled' }, error: null });
        }
        if (args.p_outbound_correlation_key === 'rf-inv-key-1') {
          return Promise.resolve({
            data: { status: 'deferred_outbound_pending', outbound_operation_id: 'op-pending-1' },
            error: null,
          });
        }
        const dupInv = state.invoices.find(
          (i) =>
            i.business_id === args.p_business_id &&
            String(i.invoice_number || '').toLowerCase() === invNum.toLowerCase() &&
            i.status !== 'cancelled'
        );
        if (dupInv) {
          return Promise.resolve({
            data: { status: 'duplicate_invoice_number', conflicting_invoice_id: dupInv.id },
            error: null,
          });
        }
        const newInvId = `inv-rpc-${nextSeq()}`;
        const dueStatus = args.p_due_date_status === 'missing' || !args.p_due_date ? 'missing' : String(args.p_due_date_status);
        const dueReliable = dueStatus === 'actual' || dueStatus === 'estimated';
        const nextTot = Math.round(Number(args.p_total_amount) * 100) / 100;
        const initStatus = nextTot <= 0 ? 'paid' : 'unpaid';
        state.invoices.push({
          id: newInvId,
          business_id: args.p_business_id,
          customer_id: args.p_customer_id,
          invoice_number: invNum,
          invoice_date: args.p_invoice_date,
          due_date: dueReliable ? args.p_due_date : null,
          due_date_status: dueStatus,
          due_date_source: dueReliable ? args.p_due_date_source : 'missing',
          subtotal: args.p_subtotal,
          discount: args.p_discount,
          tax_amount: args.p_tax_amount,
          total_amount: nextTot,
          paid_amount: 0,
          status: initStatus,
          source: 'tally',
          external_id: extId,
          source_hash: args.p_source_hash,
          tally_cancelled: false,
          manually_edited_fields: [],
        });
        state.source_mappings.push({
          id: `map-inv-${nextSeq()}`,
          business_id: args.p_business_id,
          connection_id: args.p_connection_id,
          entity_type: 'invoice',
          external_company_id: extCo,
          external_id: extId,
          external_reference: invNum,
          internal_record_id: newInvId,
          source_hash: args.p_source_hash,
          external_version: incomingVer,
        });
        return Promise.resolve({
          data: { status: 'created', internal_record_id: newInvId, due_date_reliable: dueReliable },
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: { message: `Unexpected RPC ${fn}` } });
    },
    from(table: string) {
      const filters: FilterOp[] = [];
      let action: 'select' | 'insert' | 'update' | 'upsert' = 'select';
      let mutationPayload: Record<string, unknown> | Array<Record<string, unknown>> | null = null;
      let selectCols: string | null = null;
      let upsertConflictCols: string[] = [];
      let orderByCol: string | null = null;
      let orderAscending = true;
      let limitCount: number | null = null;

      const projectRow = (row: Record<string, unknown>): Record<string, unknown> => {
        if (!selectCols || selectCols.trim() === '*') return { ...row };
        const cols = selectCols.split(',').map((c) => c.trim()).filter(Boolean);
        const projected: Record<string, unknown> = {};
        for (const col of cols) projected[col] = row[col];
        return projected;
      };

      const execute = () => {
        state.recordedQueries.push({
          table,
          action,
          filters: [...filters],
          payload: mutationPayload || undefined,
        });

        const rows = (state[table as keyof MockDbState] as Array<Record<string, unknown>> | undefined) || [];

        if (action === 'insert' && mutationPayload && !Array.isArray(mutationPayload)) {
          if (table === 'customer_opening_balances' && state.failOn?.openingBalancesInsert) {
            return { data: null, error: { message: state.failOn.openingBalancesInsert } };
          }
          if (table === 'source_mappings' && state.failOn?.sourceMappingsInsert) {
            return { data: null, error: { message: state.failOn.sourceMappingsInsert } };
          }
          if (table === 'reconciliation_issues') {
            reconciliationIssueInsertCalls += 1;
            if (
              state.failOn?.reconciliationIssuesInsert &&
              (state.failOn.reconciliationIssuesInsertFailOnCall === undefined ||
                state.failOn.reconciliationIssuesInsertFailOnCall === reconciliationIssueInsertCalls)
            ) {
              return { data: null, error: { message: state.failOn.reconciliationIssuesInsert } };
            }
          }
          const created = {
            id: `77777777-0000-4000-8000-${String(nextSeq()).padStart(12, '0')}`,
            ...mutationPayload,
          };
          rows.push(created);
          return { data: selectCols ? [projectRow(created)] : [created], error: null };
        }

        if (action === 'upsert' && mutationPayload) {
          if (table === 'source_mappings' && state.failOn?.sourceMappingsInsert) {
            return { data: null, error: { message: state.failOn.sourceMappingsInsert } };
          }
          if (table === 'sync_checkpoints' && state.failOn?.syncCheckpointsUpsert) {
            return { data: null, error: { message: state.failOn.syncCheckpointsUpsert } };
          }
          const items = Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload];
          const results: Array<Record<string, unknown>> = [];
          for (const item of items) {
            const existing = rows.find((r) => upsertConflictCols.every((c) => r[c] === item[c]));
            if (existing) {
              Object.assign(existing, item);
              results.push(selectCols ? projectRow(existing) : existing);
            } else {
              const created = {
                id: `77777777-0000-4000-8000-${String(nextSeq()).padStart(12, '0')}`,
                ...item,
              };
              rows.push(created);
              results.push(selectCols ? projectRow(created) : created);
            }
          }
          return { data: results, error: null };
        }

        const matched = rows.filter((row) =>
          filters.every((f) => {
            if (f.type === 'eq') return row[f.col] === f.val;
            if (f.type === 'neq') return row[f.col] !== f.val;
            if (f.type === 'is') return row[f.col] === f.val;
            if (f.type === 'gt') {
              const rowVal = row[f.col];
              if (typeof rowVal === 'string' && typeof f.val === 'string') {
                return rowVal > f.val;
              }
              return Number(rowVal) > Number(f.val);
            }
            if (f.type === 'in') return Array.isArray(f.val) && f.val.includes(row[f.col]);
            if (f.type === 'ilike') return matchIlike(row[f.col], String(f.val));
            if (f.type === 'contains') {
              const value = row[f.col];
              return typeof value === 'object' && value !== null &&
                Object.entries(f.val as Record<string, unknown>).every(([key, expected]) =>
                  (value as Record<string, unknown>)[key] === expected
                );
            }
            return true;
          })
        );

        if (action === 'update' && mutationPayload) {
          if (table === 'invoices' && state.failOn?.invoicesUpdate) {
            return { data: null, error: { message: state.failOn.invoicesUpdate } };
          }
          if (table === 'customers' && state.failOn?.customersUpdate) {
            return { data: null, error: { message: state.failOn.customersUpdate } };
          }
          if (table === 'customer_opening_balances' && state.failOn?.openingBalancesUpdate) {
            return { data: null, error: { message: state.failOn.openingBalancesUpdate } };
          }
          if (table === 'sync_logs' && state.failOn?.syncLogsUpdate) {
            return { data: null, error: { message: state.failOn.syncLogsUpdate } };
          }
          if (table === 'reconciliation_issues' && state.failOn?.reconciliationIssuesUpdate) {
            return { data: null, error: { message: state.failOn.reconciliationIssuesUpdate } };
          }
          for (const row of matched) Object.assign(row, mutationPayload);
          return { data: selectCols ? matched.map(projectRow) : null, error: null };
        }

        selectCallCounts[table] = (selectCallCounts[table] || 0) + 1;
        const tableSelectCall = selectCallCounts[table];

        if (table === 'invoices' && state.failOn?.invoicesSelect) {
          return { data: null, error: { message: state.failOn.invoicesSelect } };
        }
        if (table === 'customer_opening_balances' && state.failOn?.openingBalancesSelect) {
          return { data: null, error: { message: state.failOn.openingBalancesSelect } };
        }
        if (table === 'payment_allocations' && state.failOn?.paymentAllocationsSelect) {
          return { data: null, error: { message: state.failOn.paymentAllocationsSelect } };
        }
        if (table === 'reconciliation_issues' && state.failOn?.reconciliationIssuesSelect) {
          return { data: null, error: { message: state.failOn.reconciliationIssuesSelect } };
        }
        if (table === 'source_mappings') {
          if (state.failOn?.sourceMappingsSelectFailForEntity) {
            const entFilter = filters.find((f) => f.type === 'eq' && f.col === 'entity_type')?.val;
            if (entFilter === state.failOn.sourceMappingsSelectFailForEntity) {
              return { data: null, error: { message: `Simulated ${entFilter} read error` } };
            }
          }
          if (
            state.failOn?.sourceMappingsSelect &&
            (state.failOn.sourceMappingsSelectOnCall === undefined ||
              state.failOn.sourceMappingsSelectOnCall === tableSelectCall)
          ) {
            return { data: null, error: { message: state.failOn.sourceMappingsSelect } };
          }
        }

        let orderedRows = [...matched];
        if (orderByCol) {
          orderedRows.sort((a, b) => {
            const av = a[orderByCol!];
            const bv = b[orderByCol!];
            let cmp = 0;
            if (typeof av === 'number' && typeof bv === 'number') {
              cmp = av - bv;
            } else {
              const as = String(av ?? '');
              const bs = String(bv ?? '');
              cmp = as < bs ? -1 : as > bs ? 1 : 0;
            }
            return orderAscending ? cmp : -cmp;
          });
        }

        const effectiveLimit =
          limitCount !== null && state.maxPostgrestRows !== undefined
            ? Math.min(limitCount, state.maxPostgrestRows)
            : (limitCount ?? state.maxPostgrestRows ?? null);
        if (effectiveLimit !== null) {
          orderedRows = orderedRows.slice(0, effectiveLimit);
        }

        const projectedRows = orderedRows.map(projectRow);
        if (state.onAfterSelect) {
          state.onAfterSelect(table, projectedRows);
        }

        return { data: projectedRows, count: projectedRows.length, error: null };
      };

      const builder = {
        select(cols?: string) {
          if (cols !== undefined) selectCols = cols;
          return builder;
        },
        insert(payload: Record<string, unknown>) {
          action = 'insert';
          mutationPayload = payload;
          return builder;
        },
        update(payload: Record<string, unknown>) {
          action = 'update';
          mutationPayload = payload;
          return builder;
        },
        upsert(
          payload: Record<string, unknown> | Array<Record<string, unknown>>,
          opts?: { onConflict?: string }
        ) {
          action = 'upsert';
          mutationPayload = payload;
          upsertConflictCols = opts?.onConflict ? opts.onConflict.split(',').map((c) => c.trim()) : [];
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push({ type: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: unknown) {
          filters.push({ type: 'neq', col, val });
          return builder;
        },
        gt(col: string, val: unknown) {
          filters.push({ type: 'gt', col, val });
          return builder;
        },
        in(col: string, val: unknown) {
          filters.push({ type: 'in', col, val });
          return builder;
        },
        is(col: string, val: unknown) {
          filters.push({ type: 'is', col, val });
          return builder;
        },
        ilike(col: string, val: string) {
          filters.push({ type: 'ilike', col, val });
          return builder;
        },
        contains(col: string, val: unknown) {
          filters.push({ type: 'contains', col, val });
          return builder;
        },
        or(expr: string) {
          filters.push({ type: 'or', col: '_or', val: expr });
          throw new Error(`Unsafe .or() filter invoked: ${expr}`);
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderByCol = col;
          orderAscending = opts?.ascending !== false;
          return builder;
        },
        limit(count: number) {
          limitCount = count;
          return builder;
        },
        single() {
          const res = execute();
          if (res.error) return Promise.resolve({ data: null, error: res.error });
          const rows = Array.isArray(res.data) ? res.data : [];
          if (rows.length !== 1) return Promise.resolve({ data: null, error: { message: 'Expected single row' } });
          return Promise.resolve({ data: rows[0], error: null });
        },
        maybeSingle() {
          const res = execute();
          if (res.error) return Promise.resolve({ data: null, error: res.error });
          const rows = Array.isArray(res.data) ? res.data : [];
          if (rows.length > 1) return Promise.resolve({ data: null, error: { message: 'Multiple rows' } });
          return Promise.resolve({ data: rows[0] ?? null, error: null });
        },
        then(onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
          return Promise.resolve(execute()).then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
  };
}

function loadTallySyncHandler(getDbState: () => MockDbState) {
  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const moduleCache = new Map<string, Record<string, unknown>>();
  let sharedCtx: vm.Context | null = null;
  let globalIdSeq = 1;
  const nextSeq = () => globalIdSeq++;

  const getContext = (localRequire: (s: string) => unknown): vm.Context => {
    if (sharedCtx) return sharedCtx;
    sharedCtx = vm.createContext({
      require: localRequire,
      Request,
      Response,
      Headers,
      ReadableStream,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      crypto: globalThis.crypto,
      console: { log: () => undefined, warn: () => undefined, error: () => undefined },
      Deno: {
        env: {
          get(name: string) {
            if (name === 'SUPABASE_URL') return 'https://example.supabase.co';
            if (name === 'SUPABASE_SERVICE_ROLE_KEY') return 'mock-service-role-key-not-real';
            return undefined;
          },
        },
        serve(handler: (req: Request) => Promise<Response>) {
          capturedHandler = handler;
        },
      },
    });
    return sharedCtx;
  };

  const compileAndRun = (absPath: string): Record<string, unknown> => {
    const normalizedPath = path.resolve(absPath);
    if (moduleCache.has(normalizedPath)) return moduleCache.get(normalizedPath)!;

    const source = fs.readFileSync(normalizedPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: normalizedPath,
    }).outputText;

    const mod: { exports: Record<string, unknown> } = { exports: {} };
    moduleCache.set(normalizedPath, mod.exports);

    const localRequire = (specifier: string) => {
      if (specifier.startsWith('https://esm.sh/@supabase/supabase-js')) {
        return { createClient: () => createMockSupabaseAdmin(getDbState(), nextSeq) };
      }
      if (specifier.startsWith('.')) {
        return compileAndRun(path.resolve(path.dirname(normalizedPath), specifier));
      }
      throw new Error(`Unexpected import: ${specifier}`);
    };

    const fn = vm.runInContext(
      `(function(exports, module, require) {\n${transpiled}\n})`,
      getContext(localRequire),
      { filename: normalizedPath }
    ) as (e: Record<string, unknown>, m: { exports: Record<string, unknown> }, r: (s: string) => unknown) => void;
    fn(mod.exports, mod, localRequire);
    return mod.exports;
  };

  compileAndRun(path.join(ROOT_DIR, 'supabase/functions/tally-sync/index.ts'));
  assert.ok(capturedHandler);
  return capturedHandler!;
}

function makeBaseState(overrides?: Partial<MockDbState>): MockDbState {
  return {
    businesses: [{ id: BIZ_ID, financial_year_start: '2026-04-01' }],
    sync_agents: [
      {
        id: AGENT_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        agent_name: 'Office Tally Agent',
        token_hash: sha256HexSync(VALID_TOKEN),
        status: 'active',
      },
    ],
    integration_connections: [
      {
        id: CONN_ID,
        business_id: BIZ_ID,
        status: 'connected',
        external_company_id: COMPANY_ID,
        external_company_name: 'Acme Traders',
        configuration: {},
      },
    ],
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        status: 'running',
        records_processed: 0,
        records_created: 0,
        records_updated: 0,
        records_failed: 0,
        customer_balance_reconciliation_status: 'pending',
        error_details: [],
      },
      {
        id: OTHER_BIZ_SYNC_LOG_ID,
        business_id: OTHER_BIZ_ID,
        connection_id: OTHER_CONN_ID,
        records_processed: 5,
        records_created: 5,
        records_updated: 0,
        records_failed: 0,
        error_details: [],
      },
      {
        id: OTHER_CONN_SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: OTHER_CONN_ID,
        records_processed: 3,
        records_created: 3,
        records_updated: 0,
        records_failed: 0,
        error_details: [],
      },
    ],
    sync_checkpoints: [],
    customers: [
      {
        id: 'cust-1',
        business_id: BIZ_ID,
        name: 'Acme Buyer',
        phone: '9876543210',
        gstin: '27ABCDE1234F1Z5',
        source: 'tally',
        field_sources: { name: 'tally' },
        manually_edited_fields: [],
      },
    ],
    customer_opening_balances: [],
    invoices: [
      {
        id: 'inv-1',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        invoice_number: 'INV-001',
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
        due_date_status: 'actual',
        due_date_source: 'tally_bill',
        subtotal: 1000,
        discount: 0,
        tax_amount: 0,
        total_amount: 1000,
        paid_amount: 400,
        status: 'partially_paid',
        source: 'tally',
        field_sources: { total_amount: 'tally', due_date: 'tally' },
        manually_edited_fields: [],
      },
    ],
    payments: [
      {
        id: 'pay-1',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        amount: 400,
        source: 'tally',
        external_id: 'rcpt-ext-1',
        source_hash: 'old-pay-hash',
      },
    ],
    payment_allocations: [
      {
        id: 'alloc-1',
        business_id: BIZ_ID,
        payment_id: 'pay-1',
        invoice_id: 'inv-1',
        allocated_amount: 400,
      },
    ],
    source_mappings: [
      {
        id: 'map-cust-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'customer',
        external_id: 'cust-ext-1',
        internal_record_id: 'cust-1',
        source_hash: 'cust-hash-1',
      },
      {
        id: 'map-inv-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'inv-ext-1',
        internal_record_id: 'inv-1',
        source_hash: 'old-inv-hash',
      },
      {
        id: 'map-pay-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'payment',
        external_id: 'rcpt-ext-1',
        internal_record_id: 'pay-1',
        source_hash: 'old-pay-hash',
      },
    ],
    reconciliation_issues: [],
    sync_customer_balance_reconciliation_items: [],
    sync_field_conflicts: [],
    recordedQueries: [],
    recordedRpcs: [],
    ...overrides,
  };
}

function syncReq(body: Record<string, unknown>): Request {
  return new Request('https://example.supabase.co/functions/v1/tally-sync', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${VALID_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
}

function addExpectedCustomerBalance(
  state: MockDbState,
  options: {
    externalId?: string;
    companyId?: string;
    customerId?: string;
    closingBalance?: number;
    closingDirection?: 'debit' | 'credit';
  } = {}
) {
  state.sync_customer_balance_reconciliation_items.push({
    sync_log_id: SYNC_LOG_ID,
    business_id: BIZ_ID,
    connection_id: CONN_ID,
    external_company_id: options.companyId || COMPANY_ID,
    external_id: options.externalId || 'cust-ext-1',
    internal_record_id: options.customerId || 'cust-1',
    closing_balance: options.closingBalance ?? 600,
    closing_direction: options.closingDirection || 'debit',
    reconciled_at: null,
  });
}

test('Tally sync actions reject unbound connections and agent-supplied company mismatches', async () => {
  const actions: Array<{ action: string; extra: Record<string, unknown> }> = [
    { action: 'start_run', extra: {} },
    { action: 'push_batch', extra: { sync_log_id: SYNC_LOG_ID, entity_type: 'sales_vouchers', records: [] } },
    { action: 'reconcile_missing', extra: { sync_log_id: SYNC_LOG_ID } },
  ];

  for (const { action, extra } of actions) {
    const unboundState = makeBaseState();
    unboundState.integration_connections[0].external_company_id = null;
    unboundState.integration_connections[0].external_company_name = null;
    const unboundRes = await loadTallySyncHandler(() => unboundState)(
      syncReq({ action, ...extra })
    );
    assert.equal(unboundRes.status, 409, `${action} must reject an unbound connection`);
    const unboundBody = await unboundRes.json() as { code: string; error: string };
    assert.equal(unboundBody.code, 'TALLY_COMPANY_UNBOUND');
    assert.match(unboundBody.error, /company selection required/i);
    assert.equal(unboundState.recordedRpcs.length, 0, `${action} must not reach a database RPC`);
    assert.equal(
      unboundState.recordedQueries.some((query) => query.action === 'insert' || query.action === 'update'),
      false,
      `${action} must not mutate database rows`
    );

    const mismatchState = makeBaseState();
    const mismatchRes = await loadTallySyncHandler(() => mismatchState)(
      syncReq({ action, external_company_id: 'AGENT-ONLY-COMPANY', ...extra })
    );
    assert.equal(mismatchRes.status, 409, `${action} must reject a mismatched company`);
    const mismatchBody = await mismatchRes.json() as { code: string; error: string };
    assert.equal(mismatchBody.code, 'TALLY_COMPANY_MISMATCH');
    assert.match(mismatchBody.error, /company mismatch/i);
    assert.equal(mismatchState.recordedRpcs.length, 0, `${action} must not reach a database RPC`);
    assert.equal(
      mismatchState.recordedQueries.some((query) => query.action === 'insert' || query.action === 'update'),
      false,
      `${action} must not mutate database rows`
    );
  }
});

test('resolveAllocs aborts receipt update without clearing allocations or advancing source_hash on invoices lookup error', async () => {
  const state = makeBaseState({ failOn: { invoicesSelect: 'temporary DB timeout' } });
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-15',
          amount: 400,
          source_hash: 'new-pay-hash',
          allocations: [{ invoice_number: 'INV-001', amount: 400 }],
        },
      ],
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { failed: number; updated: number };
  assert.equal(body.failed, 1);
  assert.equal(body.updated, 0);
  assert.equal(state.recordedRpcs.length, 0, 'sync_update_tally_receipt must NOT be called');
  assert.equal(state.payment_allocations.length, 1);
  assert.equal(state.payment_allocations[0].allocated_amount, 400);
  assert.equal(state.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash');
  assert.equal(state.sync_checkpoints.length, 0);
});

test('resolveAllocs scopes payment_allocations by business_id and aborts cleanly on allocation lookup failure', async () => {
  const state = makeBaseState({ failOn: { paymentAllocationsSelect: 'connection reset' } });
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-15',
          amount: 400,
          source_hash: 'new-pay-hash',
          allocations: [{ invoice_number: 'INV-001', amount: 400 }],
        },
      ],
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { failed: number; updated: number };
  assert.equal(body.failed, 1);
  assert.equal(body.updated, 0);
  assert.equal(state.recordedRpcs.length, 0);
  assert.equal(state.payment_allocations.length, 1);
  assert.equal(state.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash');
  assert.equal(state.sync_checkpoints.length, 0);

  const paQuery = state.recordedQueries.find((q) => q.table === 'payment_allocations' && q.action === 'select');
  assert.ok(paQuery);
  assert.ok(paQuery.filters.some((f) => f.type === 'eq' && f.col === 'business_id' && f.val === BIZ_ID));
  assert.ok(paQuery.filters.some((f) => f.type === 'eq' && f.col === 'payment_id' && f.val === 'pay-1'));
});

test('push_batch and reconcile_missing reject cross-business, cross-connection, and invalid sync_log_id', async () => {
  const state = makeBaseState();
  const handler = loadTallySyncHandler(() => state);

  // Cross-business sync_log_id on push_batch
  const rCrossBiz = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: OTHER_BIZ_SYNC_LOG_ID,
      entity_type: 'ledgers',
      records: [],
    })
  );
  assert.equal(rCrossBiz.status, 404);

  // Cross-connection sync_log_id (same business) on push_batch
  const rCrossConn = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: OTHER_CONN_SYNC_LOG_ID,
      entity_type: 'ledgers',
      records: [],
    })
  );
  assert.equal(rCrossConn.status, 404);

  // Invalid empty sync_log_id
  const rEmpty = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: '   ',
      entity_type: 'ledgers',
      records: [],
    })
  );
  assert.equal(rEmpty.status, 400);

  // Cross-business and cross-connection on reconcile_missing
  const rRecBiz = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: OTHER_BIZ_SYNC_LOG_ID,
      seen_invoice_external_ids: ['inv-ext-1'],
      seen_payment_external_ids: ['rcpt-ext-1'],
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );
  assert.equal(rRecBiz.status, 404);

  const rRecConn = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: OTHER_CONN_SYNC_LOG_ID,
      seen_invoice_external_ids: ['inv-ext-1'],
      seen_payment_external_ids: ['rcpt-ext-1'],
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );
  assert.equal(rRecConn.status, 404);

  // Target other-business and other-connection sync logs untouched, zero DB mutations recorded
  assert.equal(state.sync_logs.find((l) => l.id === OTHER_BIZ_SYNC_LOG_ID)?.records_processed, 5);
  assert.equal(state.sync_logs.find((l) => l.id === OTHER_CONN_SYNC_LOG_ID)?.records_processed, 3);
  assert.equal(state.reconciliation_issues.length, 0);
  assert.equal(state.sync_field_conflicts.length, 0);
  assert.equal(state.sync_checkpoints.length, 0);
  assert.equal(
    state.recordedQueries.some((q) => q.action === 'insert' || q.action === 'update' || q.action === 'upsert'),
    false
  );
});

test('failed entity write or source_mapping insert does not advance source_hash, counters, or checkpoints', async () => {
  // 1. Invoice update fails -> invoice untouched, source_hash stays old-inv-hash, updated = 0, checkpoint NOT saved
  const invFailState = makeBaseState({ failOn: { invoicesUpdate: 'constraint failure' } });
  const h1 = loadTallySyncHandler(() => invFailState);

  const r1 = await h1(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          total_amount: 1200,
          source_hash: 'new-inv-hash',
        },
      ],
    })
  );

  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { created: number; updated: number; failed: number };
  assert.equal(b1.created, 0);
  assert.equal(b1.updated, 0);
  assert.equal(b1.failed, 1);
  assert.equal(invFailState.invoices[0].total_amount, 1000);
  assert.equal(invFailState.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');
  assert.equal(invFailState.sync_checkpoints.length, 0);
  assert.equal(invFailState.sync_logs[0].records_updated, 0);
  assert.equal(invFailState.sync_logs[0].records_failed, 1);

  // 2. source_mappings insert fails atomically inside Migration 008 sync_upsert_tally_invoice RPC ->
  // zero orphan invoice row created, created = 0, failed = 1, checkpoint NOT saved.
  const mapFailState = makeBaseState({ failOn: { sourceMappingsInsert: 'unique violation' } });
  const h2 = loadTallySyncHandler(() => mapFailState);

  const r2 = await h2(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-2',
          invoice_number: 'INV-002',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-10',
          due_date: '2026-12-31',
          total_amount: 500,
          source_hash: 'inv-hash-2',
        },
      ],
    })
  );

  assert.equal(r2.status, 200);
  const b2 = (await r2.json()) as { created: number; updated: number; failed: number };
  assert.equal(b2.created, 0);
  assert.equal(b2.failed, 1);
  assert.equal(mapFailState.invoices.length, 1, 'Atomic Migration 008 RPC leaves zero orphan invoice rows');
  assert.equal(mapFailState.source_mappings.some((m) => m.external_id === 'inv-ext-2'), false);
  assert.equal(mapFailState.sync_checkpoints.length, 0);
  assert.equal(mapFailState.sync_logs[0].records_created, 0);
  assert.equal(mapFailState.sync_logs[0].records_failed, 1);
});

test('opening-balance failure fails the ledger batch and closing-balance failure blocks completion', async () => {
  // 1. Opening-balance insert fails on new ledger
  const opFailState = makeBaseState({
    failOn: { openingBalancesInsert: 'opening balance write failed' },
  });
  const rOp = await loadTallySyncHandler(() => opFailState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'ledgers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'cust-ext-new',
          name: 'New Op Fail Buyer',
          phone: '9888877777',
          opening_balance: 500,
          opening_direction: 'debit',
          closing_balance: 500,
          closing_direction: 'debit',
          source_hash: 'hash-op-fail',
        },
      ],
    })
  );
  assert.equal(rOp.status, 200);
  const bOp = (await rOp.json()) as { created: number; updated: number; failed: number };
  assert.equal(bOp.created, 0);
  assert.equal(bOp.updated, 0);
  assert.equal(bOp.failed, 1);
  assert.equal(opFailState.sync_logs[0].records_created, 0);
  assert.equal(opFailState.sync_logs[0].records_failed, 1);
  assert.equal(opFailState.sync_checkpoints.length, 0);
  const opFailHandler = loadTallySyncHandler(() => opFailState);
  const rReconcileAfterBatchFailure = await opFailHandler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [],
      final_batch: true,
    })
  );
  assert.equal(rReconcileAfterBatchFailure.status, 409);
  const rCompleteAfterBatchFailure = await opFailHandler(
    syncReq({ action: 'complete_run', sync_log_id: SYNC_LOG_ID, status: 'completed' })
  );
  assert.equal(rCompleteAfterBatchFailure.status, 409);

  // Closing balances are registered by the ledger batch and reconciled later.
  const closeFailState = makeBaseState({
    failOn: { invoicesSelect: 'closing balance query failed' },
  });
  const handler = loadTallySyncHandler(() => closeFailState);
  const rLedger = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'ledgers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'cust-ext-1',
          name: 'Acme Buyer Updated',
          phone: '9876543210',
          closing_balance: 600,
          closing_direction: 'debit',
          source_hash: 'cust-hash-1',
        },
      ],
    })
  );
  assert.equal(rLedger.status, 200);
  assert.equal((await rLedger.json() as { failed: number }).failed, 0);
  assert.equal(closeFailState.sync_customer_balance_reconciliation_items.length, 1);

  const rClose = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 600,
        closing_direction: 'debit',
      }],
      final_batch: true,
    })
  );
  assert.equal(rClose.status, 200);
  const closeBody = await rClose.json() as {
    ok: boolean;
    errors: Array<{ code: string; message: string }>;
  };
  assert.equal(closeBody.ok, false);
  assert.equal(closeBody.errors[0].code, 'TRANSIENT_PROCESSING_ERROR');
  assert.match(closeBody.errors[0].message, /closing balance query failed/i);
  assert.equal(closeFailState.sync_logs[0].customer_balance_reconciliation_status, 'pending');

  const rComplete = await handler(
    syncReq({ action: 'complete_run', sync_log_id: SYNC_LOG_ID, status: 'completed' })
  );
  assert.equal(rComplete.status, 409);
  assert.equal(closeFailState.sync_logs[0].status, 'running');
});

test('missing customer mappings leave reconciliation incomplete and block completed status', async () => {
  const state = makeBaseState();
  addExpectedCustomerBalance(state);
  state.source_mappings = state.source_mappings.filter((mapping) => mapping.entity_type !== 'customer');
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 600,
        closing_direction: 'debit',
      }],
      final_batch: true,
    })
  );
  const body = await res.json() as {
    ok: boolean;
    failed: number;
    errors: Array<{ code: string; message: string }>;
    reconciliation_completed: boolean;
  };
  assert.equal(res.status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.failed, 1);
  assert.equal(body.errors[0].code, 'CUSTOMER_MAPPING_MISSING');
  assert.match(body.errors[0].message, /source mapping is missing/i);
  assert.equal(body.reconciliation_completed, false);
  assert.equal(state.sync_logs[0].customer_balance_reconciliation_status, 'pending');

  const complete = await handler(
    syncReq({ action: 'complete_run', sync_log_id: SYNC_LOG_ID, status: 'completed' })
  );
  assert.equal(complete.status, 409);
  assert.equal(state.sync_logs[0].status, 'running');
});

test('customer balance reconciliation returns stable structured error codes', async () => {
  const validRecord = {
    external_id: 'cust-ext-1',
    name: 'Acme Buyer',
    closing_balance: 600,
    closing_direction: 'debit',
  };
  const cases: Array<{
    code: string;
    state: MockDbState;
    records?: Array<Record<string, unknown>>;
  }> = [];

  cases.push({
    code: 'INVALID_RECORD',
    state: makeBaseState(),
    records: [{ ...validRecord, closing_balance: -1 }],
  });
  cases.push({
    code: 'BALANCE_NOT_REGISTERED',
    state: makeBaseState(),
    records: [validRecord],
  });

  const mismatchState = makeBaseState();
  addExpectedCustomerBalance(mismatchState);
  cases.push({
    code: 'BALANCE_RECORD_MISMATCH',
    state: mismatchState,
    records: [{ ...validRecord, closing_balance: 700 }],
  });

  const missingMappingState = makeBaseState();
  addExpectedCustomerBalance(missingMappingState);
  missingMappingState.source_mappings = missingMappingState.source_mappings.filter(
    (mapping) => mapping.entity_type !== 'customer'
  );
  cases.push({
    code: 'CUSTOMER_MAPPING_MISSING',
    state: missingMappingState,
    records: [validRecord],
  });

  const changedMappingState = makeBaseState();
  addExpectedCustomerBalance(changedMappingState);
  changedMappingState.source_mappings.find((mapping) => mapping.entity_type === 'customer')!
    .internal_record_id = 'cust-changed';
  cases.push({
    code: 'CUSTOMER_MAPPING_CHANGED',
    state: changedMappingState,
    records: [validRecord],
  });

  const missingCustomerState = makeBaseState();
  addExpectedCustomerBalance(missingCustomerState, { customerId: 'cust-missing' });
  missingCustomerState.source_mappings.find((mapping) => mapping.entity_type === 'customer')!
    .internal_record_id = 'cust-missing';
  cases.push({
    code: 'CUSTOMER_NOT_FOUND',
    state: missingCustomerState,
    records: [validRecord],
  });

  const incompleteState = makeBaseState();
  addExpectedCustomerBalance(incompleteState);
  addExpectedCustomerBalance(incompleteState, { externalId: 'cust-ext-2' });
  cases.push({
    code: 'RECONCILIATION_INCOMPLETE',
    state: incompleteState,
    records: [validRecord],
  });

  const inactiveRunState = makeBaseState();
  inactiveRunState.sync_logs[0].status = 'completed';
  cases.push({ code: 'SYNC_RUN_NOT_ACTIVE', state: inactiveRunState, records: [validRecord] });

  const failedBatchState = makeBaseState();
  failedBatchState.sync_logs[0].records_failed = 1;
  cases.push({ code: 'ENTITY_BATCH_FAILED', state: failedBatchState, records: [validRecord] });

  const processingFailureState = makeBaseState({
    failOn: { invoicesSelect: 'temporary database timeout' },
  });
  addExpectedCustomerBalance(processingFailureState);
  cases.push({
    code: 'TRANSIENT_PROCESSING_ERROR',
    state: processingFailureState,
    records: [validRecord],
  });

  const finalizationFailureState = makeBaseState({
    failOn: { syncLogsUpdate: 'temporary sync log timeout' },
  });
  addExpectedCustomerBalance(finalizationFailureState);
  cases.push({
    code: 'TRANSIENT_FINALIZATION_ERROR',
    state: finalizationFailureState,
    records: [validRecord],
  });

  for (const testCase of cases) {
    const response = await loadTallySyncHandler(() => testCase.state)(
      syncReq({
        action: 'reconcile_customer_balances',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        records: testCase.records,
        final_batch: true,
      })
    );
    const body = await response.json() as {
      code?: string;
      errors?: Array<{ code: string; message: string }>;
    };
    const code = body.errors?.[0]?.code || body.code;

    assert.equal(code, testCase.code, testCase.code);
  }
});

test('same external ID in another company cannot have its issue overwritten', async () => {
  const state = makeBaseState({
    reconciliation_issues: [
      {
        id: 'issue-company-b',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        issue_type: 'balance_mismatch',
        entity_type: 'customer',
        internal_record_id: 'cust-1',
        external_id: 'cust-ext-1',
        status: 'open',
        details: { external_company_id: 'COMPANY-B' },
        description: 'Company B issue',
      },
    ],
  });
  addExpectedCustomerBalance(state, { closingBalance: 900 });
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 900,
        closing_direction: 'debit',
      }],
      final_batch: true,
    })
  );

  assert.equal(res.status, 200);
  assert.equal((await res.json() as { ok: boolean }).ok, true);
  assert.equal(state.reconciliation_issues.length, 2);
  assert.equal(state.reconciliation_issues[0].description, 'Company B issue');
  assert.equal(state.reconciliation_issues[0].status, 'open');
  const newIssueDetails = state.reconciliation_issues[1].details as Record<string, unknown>;
  assert.equal(newIssueDetails.external_company_id, COMPANY_ID);
  assert.equal(newIssueDetails.reconciliation_phase, 'post_voucher_batches');
});

test('final customer balance is checked after voucher imports', async () => {
  const state = makeBaseState();
  addExpectedCustomerBalance(state, { closingBalance: 600 });
  const handler = loadTallySyncHandler(() => state);

  const beforeVoucher = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 600,
        closing_direction: 'debit',
      }],
      final_batch: false,
    })
  );
  const beforeVoucherBody = await beforeVoucher.json() as {
    ok: boolean;
    processed: number;
    matched: number;
    mismatched: number;
    resolved: number;
    failed: number;
    errors: unknown[];
    reconciliation_completed: boolean;
  };
  assert.deepEqual(Object.keys(beforeVoucherBody).sort(), [
    'errors',
    'failed',
    'matched',
    'mismatched',
    'ok',
    'processed',
    'reconciliation_completed',
    'resolved',
  ]);
  assert.equal(beforeVoucherBody.ok, true);
  assert.equal(beforeVoucherBody.processed, 1);
  assert.equal(beforeVoucherBody.matched, 1);
  assert.equal(beforeVoucherBody.mismatched, 0);
  assert.equal(beforeVoucherBody.resolved, 1);
  assert.equal(beforeVoucherBody.failed, 0);
  assert.deepEqual(beforeVoucherBody.errors, []);
  assert.equal(beforeVoucherBody.reconciliation_completed, false);
  assert.equal(state.reconciliation_issues.length, 0);

  const voucher = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [{
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
        total_amount: 1200,
        source_hash: 'inv-hash-v2',
      }],
    })
  );
  assert.equal((await voucher.json() as { failed: number }).failed, 0);
  assert.equal(state.invoices[0].total_amount, 1200);

  const afterVoucher = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 600,
        closing_direction: 'debit',
      }],
      final_batch: true,
    })
  );
  assert.equal((await afterVoucher.json() as { mismatched: number }).mismatched, 1);
  const balanceMismatchIssues = state.reconciliation_issues.filter(
    (issue) => issue.issue_type === 'balance_mismatch'
  );
  assert.equal(balanceMismatchIssues.length, 1);
  assert.equal(balanceMismatchIssues[0].expected_value, 600);
  assert.equal(balanceMismatchIssues[0].actual_value, 800);
});

test('matching final balance resolves only the exact open company/customer issue', async () => {
  const state = makeBaseState({
    reconciliation_issues: [
      {
        id: 'issue-current-open',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        issue_type: 'balance_mismatch',
        entity_type: 'customer',
        internal_record_id: 'cust-1',
        external_id: 'cust-ext-1',
        status: 'open',
        details: { external_company_id: COMPANY_ID },
      },
      {
        id: 'issue-other-company',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        issue_type: 'balance_mismatch',
        entity_type: 'customer',
        internal_record_id: 'cust-1',
        external_id: 'cust-ext-1',
        status: 'open',
        details: { external_company_id: 'COMPANY-B' },
      },
      {
        id: 'issue-acknowledged',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        issue_type: 'balance_mismatch',
        entity_type: 'customer',
        internal_record_id: 'cust-1',
        external_id: 'cust-ext-1',
        status: 'acknowledged',
        details: { external_company_id: COMPANY_ID },
      },
      {
        id: 'issue-ignored',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        issue_type: 'balance_mismatch',
        entity_type: 'customer',
        internal_record_id: 'cust-1',
        external_id: 'cust-ext-1',
        status: 'ignored',
        details: { external_company_id: COMPANY_ID },
      },
    ],
  });
  addExpectedCustomerBalance(state);
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'reconcile_customer_balances',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      records: [{
        external_id: 'cust-ext-1',
        name: 'Acme Buyer',
        closing_balance: 600,
        closing_direction: 'debit',
      }],
      final_batch: true,
    })
  );

  const responseBody = await res.json() as {
    ok: boolean;
    processed: number;
    matched: number;
    mismatched: number;
    resolved: number;
    failed: number;
    errors: unknown[];
    reconciliation_completed: boolean;
  };
  assert.equal(responseBody.ok, true);
  assert.equal(responseBody.processed, 1);
  assert.equal(responseBody.matched, 1);
  assert.equal(responseBody.mismatched, 0);
  assert.equal(responseBody.resolved, 1);
  assert.equal(responseBody.failed, 0);
  assert.deepEqual(responseBody.errors, []);
  assert.equal(responseBody.reconciliation_completed, true);
  assert.equal(state.reconciliation_issues.find((issue) => issue.id === 'issue-current-open')?.status, 'resolved');
  assert.equal(state.reconciliation_issues.find((issue) => issue.id === 'issue-other-company')?.status, 'open');
  assert.equal(state.reconciliation_issues.find((issue) => issue.id === 'issue-acknowledged')?.status, 'acknowledged');
  assert.equal(state.reconciliation_issues.find((issue) => issue.id === 'issue-ignored')?.status, 'ignored');
  assert.equal(state.sync_logs[0].customer_balance_reconciliation_status, 'completed');
});

test('customer update failure and sync_logs update failure are handled safely', async () => {
  // 1. Customer update fails -> source_hash stays cust-hash-1, customer name unchanged, updated = 0
  const custFailState = makeBaseState({ failOn: { customersUpdate: 'customer write timeout' } });
  const rCust = await loadTallySyncHandler(() => custFailState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'ledgers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'cust-ext-1',
          name: 'Should Not Persist',
          phone: '9876543210',
          closing_balance: 600,
          closing_direction: 'debit',
          source_hash: 'cust-hash-2',
        },
      ],
    })
  );
  assert.equal(rCust.status, 200);
  const bCust = (await rCust.json()) as { updated: number; failed: number };
  assert.equal(bCust.updated, 0);
  assert.equal(bCust.failed, 1);
  assert.equal(custFailState.customers[0].name, 'Acme Buyer');
  assert.equal(custFailState.source_mappings.find((m) => m.id === 'map-cust-1')?.source_hash, 'cust-hash-1');
  assert.equal(custFailState.sync_checkpoints.length, 0);

  // 2. sync_logs update fails -> HTTP 500, checkpoint is NOT saved
  const logFailState = makeBaseState({ failOn: { syncLogsUpdate: 'sync_logs write error' } });
  const rLog = await loadTallySyncHandler(() => logFailState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'ledgers',
      checkpoint: '2026-12-17',
      records: [],
    })
  );
  assert.equal(rLog.status, 500);
  assert.equal(logFailState.sync_checkpoints.length, 0);
});

test('zero-row entity and source_mappings updates fail cleanly without advancing source_hash or counters', async () => {
  // 1. Zero-row entity update: mapped invoice is deleted concurrently after SELECT
  let invState!: MockDbState;
  invState = makeBaseState({
    onAfterSelect: (table) => {
      if (table === 'invoices') {
        invState.invoices = [];
      }
    },
  });
  const rInv = await loadTallySyncHandler(() => invState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          total_amount: 1200,
          source_hash: 'inv-hash-zero-row',
        },
      ],
    })
  );
  assert.equal(rInv.status, 200);
  const bInv = (await rInv.json()) as { updated: number; failed: number };
  assert.equal(bInv.updated, 0);
  assert.equal(bInv.failed, 1);
  assert.equal(invState.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');
  assert.equal(invState.sync_checkpoints.length, 0);

  // 2. Zero-row source_mappings update: mapping is deleted concurrently before UPDATE
  let mapState!: MockDbState;
  mapState = makeBaseState({
    onAfterSelect: (table) => {
      if (table === 'invoices') {
        mapState.source_mappings = mapState.source_mappings.filter((m) => m.id !== 'map-inv-1');
      }
    },
  });
  const rMap = await loadTallySyncHandler(() => mapState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          total_amount: 1200,
          source_hash: 'inv-hash-map-zero-row',
        },
      ],
    })
  );
  assert.equal(rMap.status, 200);
  const bMap = (await rMap.json()) as { updated: number; failed: number };
  assert.equal(bMap.updated, 0);
  assert.equal(bMap.failed, 1);
  assert.equal(mapState.sync_logs[0].records_updated, 0);
  assert.equal(mapState.sync_logs[0].records_failed, 1);
  assert.equal(mapState.sync_checkpoints.length, 0);
});

test('opening balance lookup uses safe equality queries (no .or()) and prevents *, %, _, \\ wildcard mismatches', async () => {
  const state = makeBaseState({
    customers: [
      {
        id: 'cust-1',
        business_id: BIZ_ID,
        name: 'Acme Buyer',
        phone: '9876543210',
        gstin: '27ABCDE1234F1Z5',
        source: 'manual',
        field_sources: {},
        manually_edited_fields: [],
      },
      {
        id: 'cust-special',
        business_id: BIZ_ID,
        name: 'Star* 100%_\\Buyer',
        phone: '9111122222',
        gstin: null,
        source: 'manual',
        field_sources: {},
        manually_edited_fields: [],
      },
    ],
    source_mappings: [],
    customer_opening_balances: [
      {
        id: 'op-legacy-1',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        connection_id: null,
        effective_date: '2026-04-01',
        direction: 'debit',
        amount: 250,
        source: 'manual',
        external_id: null,
      },
    ],
  });
  const handler = loadTallySyncHandler(() => state);

  // Wildcard-only '*' or 'Acme*Buyer' must NOT match 'Acme Buyer' or 'Star* 100%_\Buyer',
  // while exact case-insensitive 'star* 100%_\buyer' DOES match 'cust-special', and
  // special characters in external_id must stay inside typed .eq() (no .or()).
  const hostileExtId = 'guid-1,id.not.is.null,(evil)';
  const res = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'ledgers',
      records: [
        {
          external_id: hostileExtId,
          name: '100%* Real_Name\\Ltd',
          gstin: '27%*_\\1234',
          phone: '9999999999',
          closing_balance: 0,
          closing_direction: 'debit',
          opening_balance: 500,
          opening_direction: 'debit',
          opening_date: '2026-04-01',
          source_hash: 'hash-special-1',
        },
        {
          external_id: 'cust-ext-wildcard-star',
          name: '*',
          phone: '9000000001',
          closing_balance: 0,
          closing_direction: 'debit',
          source_hash: 'hash-star',
        },
        {
          external_id: 'cust-ext-exact-special',
          name: 'star* 100%_\\buyer',
          phone: '9111122222',
          closing_balance: 0,
          closing_direction: 'debit',
          source_hash: 'hash-exact-special',
        },
      ],
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { created: number; updated: number; failed: number };
  assert.equal(body.failed, 0);
  assert.equal(body.created, 2, 'Two new customers created because wildcards never matched Acme Buyer');
  assert.equal(body.updated, 1, 'Exact case-insensitive special-char name matched cust-special');
  assert.equal(state.customers.length, 4);

  // Verify 'cust-1' stayed completely untouched & unmapped
  assert.equal(state.source_mappings.some((m) => m.internal_record_id === 'cust-1'), false);
  assert.equal(state.source_mappings.some((m) => m.internal_record_id === 'op-legacy-1'), false);
  assert.equal(
    state.source_mappings.find((m) => m.external_id === 'cust-ext-exact-special')?.internal_record_id,
    'cust-special'
  );

  // Verify no .or() filter was used anywhere
  assert.equal(
    state.recordedQueries.some((q) => q.filters.some((f) => f.type === 'or')),
    false
  );
  // Verify opening-balance lookup kept hostile external_id inside typed .eq()
  const obLookup = state.recordedQueries.find(
    (q) =>
      q.table === 'customer_opening_balances' &&
      q.action === 'select' &&
      q.filters.some((f) => f.type === 'eq' && f.col === 'external_id' && f.val === hostileExtId)
  );
  assert.ok(obLookup);
  // Verify ilike escaped %, _, \ and mapped * -> _
  const ilikeQueries = state.recordedQueries.filter((q) =>
    q.filters.some((f) => f.type === 'ilike')
  );
  assert.ok(ilikeQueries.length >= 2);
  const firstIlikeVal = String(ilikeQueries[0].filters.find((f) => f.type === 'ilike')!.val);
  assert.ok(firstIlikeVal.includes('\\%'));
  assert.ok(firstIlikeVal.includes('\\_'));
  assert.ok(firstIlikeVal.includes('\\\\'));
  assert.equal(firstIlikeVal.includes('*'), false);
});

test('normal invoice and receipt sync update records, source_hash, sync_logs, and sync_checkpoints', async () => {
  const state = makeBaseState();
  const handler = loadTallySyncHandler(() => state);

  // Update invoice and create new receipt
  const invRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          total_amount: 1200,
          source_hash: 'inv-hash-v2',
        },
      ],
    })
  );
  assert.equal(invRes.status, 200);
  const invBody = (await invRes.json()) as { updated: number; failed: number };
  assert.equal(invBody.updated, 1);
  assert.equal(invBody.failed, 0);
  assert.equal(state.invoices[0].total_amount, 1200);
  assert.equal(state.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'inv-hash-v2');

  const rcptRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-new',
          voucher_number: 'RCPT-002',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 800,
          source_hash: 'pay-hash-new',
          allocations: [{ invoice_number: 'INV-001', amount: 800 }],
        },
      ],
    })
  );
  assert.equal(rcptRes.status, 200);
  const rcptBody = (await rcptRes.json()) as { created: number; failed: number };
  assert.equal(rcptBody.created, 1);
  assert.equal(rcptBody.failed, 0);
  assert.equal(state.invoices[0].paid_amount, 1200);
  assert.equal(state.invoices[0].status, 'paid');
  assert.equal(state.sync_logs[0].records_updated, 1);
  assert.equal(state.sync_logs[0].records_created, 1);
  assert.equal(state.sync_checkpoints.length, 2);
});

// =========================================================================
// Phase 2A: Invoice Validation & Cancelled-Invoice Protection Tests
// =========================================================================

test('Phase 2A: rejects invalid financial, date, provenance, and status sales voucher payloads before any DB mutation', async () => {
  const invalidPayloads: Array<{ label: string; record: Record<string, unknown> }> = [
    {
      label: 'negative subtotal',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: -10,
        discount: 0,
        tax_amount: 0,
        total_amount: 100,
        source_hash: 'bad-sub',
      },
    },
    {
      label: 'negative discount',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: 100,
        discount: -5,
        tax_amount: 0,
        total_amount: 105,
        source_hash: 'bad-disc-neg',
      },
    },
    {
      label: 'discount greater than subtotal',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: 100,
        discount: 120,
        tax_amount: 0,
        total_amount: 0,
        source_hash: 'bad-disc-gt',
      },
    },
    {
      label: 'negative tax',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: 100,
        discount: 0,
        tax_amount: -5,
        total_amount: 95,
        source_hash: 'bad-tax-neg',
      },
    },
    {
      label: 'non-finite subtotal serialized as null',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: null,
        total_amount: 100,
        source_hash: 'bad-nan-null',
      },
    },
    {
      label: 'non-finite total_amount string Infinity',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        total_amount: 'Infinity',
        source_hash: 'bad-inf',
      },
    },
    {
      label: 'incorrect total arithmetic',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        subtotal: 1000,
        discount: 100,
        tax_amount: 180,
        total_amount: 999,
        source_hash: 'bad-arith',
      },
    },
    {
      label: 'invalid invoice_date',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-02-30',
        total_amount: 1000,
        source_hash: 'bad-inv-date',
      },
    },
    {
      label: 'impossible due_date',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        due_date: '2026-02-29',
        total_amount: 1000,
        source_hash: 'bad-due-date',
      },
    },
    {
      label: 'invalid due_date_status',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
        due_date_status: 'unknown',
        total_amount: 1000,
        source_hash: 'bad-due-status',
      },
    },
    {
      label: 'invalid due_date_source',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        due_date: '2026-12-31',
        due_date_status: 'actual',
        due_date_source: 'manual',
        total_amount: 1000,
        source_hash: 'bad-due-source',
      },
    },
    {
      label: 'invalid invoice status value',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        total_amount: 1000,
        status: 'open_invalid',
        source_hash: 'bad-status',
      },
    },
    {
      label: 'untrusted negative paid_amount in payload',
      record: {
        external_id: 'inv-ext-1',
        invoice_number: 'INV-001',
        customer_external_id: 'cust-ext-1',
        customer_name: 'Acme Buyer',
        invoice_date: '2026-12-01',
        total_amount: 1000,
        paid_amount: -50,
        source_hash: 'bad-paid',
      },
    },
  ];

  for (const tc of invalidPayloads) {
    const state = makeBaseState();
    const handler = loadTallySyncHandler(() => state);

    const res = await handler(
      syncReq({
        action: 'push_batch',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        entity_type: 'sales_vouchers',
        checkpoint: '2026-12-17',
        records: [tc.record],
      })
    );

    assert.equal(res.status, 200, tc.label);
    const body = (await res.json()) as { created: number; updated: number; failed: number };
    assert.equal(body.created, 0, tc.label);
    assert.equal(body.updated, 0, tc.label);
    assert.equal(body.failed, 1, tc.label);
    assert.equal(state.invoices[0].total_amount, 1000, tc.label);
    assert.equal(state.invoices[0].paid_amount, 400, tc.label);
    assert.equal(state.payment_allocations.length, 1, tc.label);
    assert.equal(state.payment_allocations[0].allocated_amount, 400, tc.label);
    assert.equal(state.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash', tc.label);
    assert.equal(state.reconciliation_issues.length, 0, `no partial issues written for ${tc.label}`);
    assert.equal(state.sync_field_conflicts.length, 0, `no partial conflicts written for ${tc.label}`);
    assert.equal(state.sync_checkpoints.length, 0, tc.label);
  }
});

test('Phase 2A: protects existing cancelled invoice against financial, customer, invoice-number updates and reopening', async () => {
  const cancelledBase = () =>
    makeBaseState({
      customers: [
        {
          id: 'cust-1',
          business_id: BIZ_ID,
          name: 'Acme Buyer',
          phone: '9876543210',
          source: 'tally',
          field_sources: { name: 'tally' },
          manually_edited_fields: [],
        },
        {
          id: 'cust-2',
          business_id: BIZ_ID,
          name: 'Beta Buyer',
          phone: '9999999999',
          source: 'tally',
          field_sources: { name: 'tally' },
          manually_edited_fields: [],
        },
      ],
      invoices: [
        {
          id: 'inv-1',
          business_id: BIZ_ID,
          customer_id: 'cust-1',
          invoice_number: 'INV-001',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          due_date_status: 'actual',
          due_date_source: 'tally_bill',
          subtotal: 1000,
          discount: 0,
          tax_amount: 0,
          total_amount: 1000,
          paid_amount: 0,
          status: 'cancelled',
          tally_cancelled: true,
          source: 'tally',
          source_hash: 'old-inv-hash',
          field_sources: { total_amount: 'tally', due_date: 'tally' },
          manually_edited_fields: [],
        },
      ],
      payment_allocations: [],
      source_mappings: [
        {
          id: 'map-cust-1',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          external_company_id: COMPANY_ID,
          entity_type: 'customer',
          external_id: 'cust-ext-1',
          internal_record_id: 'cust-1',
          source_hash: 'cust-hash-1',
        },
        {
          id: 'map-cust-2',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          external_company_id: COMPANY_ID,
          entity_type: 'customer',
          external_id: 'cust-ext-2',
          internal_record_id: 'cust-2',
          source_hash: 'cust-hash-2',
        },
        {
          id: 'map-inv-1',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          external_company_id: COMPANY_ID,
          entity_type: 'invoice',
          external_id: 'inv-ext-1',
          internal_record_id: 'inv-1',
          source_hash: 'old-inv-hash',
        },
      ],
    });

  // 1. Cancelled invoice receives financial update
  const s1 = cancelledBase();
  const r1 = await loadTallySyncHandler(() => s1)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          subtotal: 2000,
          discount: 0,
          tax_amount: 0,
          total_amount: 2000,
          is_cancelled: true,
          source_hash: 'cancelled-fin-edit',
        },
      ],
    })
  );
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { updated: number; failed: number };
  assert.equal(b1.updated, 0);
  assert.equal(b1.failed, 1);
  assert.equal(s1.invoices[0].total_amount, 1000);
  assert.equal(s1.invoices[0].status, 'cancelled');
  assert.equal(s1.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');
  assert.equal(s1.reconciliation_issues.length, 1);
  assert.equal(s1.reconciliation_issues[0].issue_type, 'cancelled_voucher');
  assert.equal(s1.sync_checkpoints.length, 0);

  // 2. Cancelled invoice receives customer and invoice_number change
  const s2 = cancelledBase();
  const r2 = await loadTallySyncHandler(() => s2)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-999-RENAMED',
          customer_external_id: 'cust-ext-2',
          customer_name: 'Beta Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1000,
          is_cancelled: true,
          source_hash: 'cancelled-cust-edit',
        },
      ],
    })
  );
  assert.equal(r2.status, 200);
  const b2 = (await r2.json()) as { updated: number; failed: number };
  assert.equal(b2.updated, 0);
  assert.equal(b2.failed, 1);
  assert.equal(s2.invoices[0].customer_id, 'cust-1');
  assert.equal(s2.invoices[0].invoice_number, 'INV-001');
  assert.equal(s2.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');

  // 3. Incoming active Tally status attempts to reopen cancelled invoice
  const s3 = cancelledBase();
  const r3 = await loadTallySyncHandler(() => s3)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1000,
          status: 'unpaid',
          is_cancelled: false,
          source_hash: 'reopen-attempt',
        },
      ],
    })
  );
  assert.equal(r3.status, 200);
  const b3 = (await r3.json()) as { updated: number; failed: number };
  assert.equal(b3.updated, 0);
  assert.equal(b3.failed, 1);
  assert.equal(s3.invoices[0].status, 'cancelled');
  assert.equal(s3.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');
  assert.equal(s3.reconciliation_issues.length, 1);
  assert.equal(s3.recordedQueries.some((q) => q.table === 'invoices' && q.action === 'update'), false);
});

test('Phase 2A: preserves paid_amount and allocations across updates, rejects below-paid totals, skips new cancelled vouchers, and succeeds on valid invoices', async () => {
  const state = makeBaseState();
  const handler = loadTallySyncHandler(() => state);

  // 1. Incoming total below existing paid_amount (400) -> rejected, source_hash unchanged, paid_amount & allocations preserved
  const rUnder = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          subtotal: 300,
          discount: 0,
          tax_amount: 0,
          total_amount: 300,
          source_hash: 'under-paid-hash',
        },
      ],
    })
  );
  assert.equal(rUnder.status, 200);
  const bUnder = (await rUnder.json()) as { updated: number; failed: number };
  assert.equal(bUnder.updated, 0);
  assert.equal(bUnder.failed, 1);
  assert.equal(state.invoices[0].total_amount, 1000);
  assert.equal(state.invoices[0].paid_amount, 400);
  assert.equal(state.payment_allocations[0].allocated_amount, 400);
  assert.equal(state.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'old-inv-hash');
  assert.equal(state.reconciliation_issues[0].issue_type, 'balance_mismatch');
  assert.equal(state.sync_checkpoints.length, 0);

  // 2. Valid update with untrusted paid_amount field in payload + full arithmetic breakdown ->
  // updates invoice arithmetic cleanly, ignores untrusted paid_amount (keeps 400), preserves allocations
  const rUpd = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          due_date_status: 'actual',
          due_date_source: 'tally_bill',
          subtotal: 1500,
          discount: 100,
          tax_amount: 252,
          total_amount: 1652,
          paid_amount: 0,
          source_hash: 'valid-inv-upd-hash',
        },
      ],
    })
  );
  assert.equal(rUpd.status, 200);
  const bUpd = (await rUpd.json()) as { updated: number; failed: number };
  assert.equal(bUpd.updated, 1);
  assert.equal(bUpd.failed, 0);
  assert.equal(state.invoices[0].subtotal, 1500);
  assert.equal(state.invoices[0].discount, 100);
  assert.equal(state.invoices[0].tax_amount, 252);
  assert.equal(state.invoices[0].total_amount, 1652);
  assert.equal(state.invoices[0].paid_amount, 400);
  assert.equal(state.payment_allocations[0].allocated_amount, 400);
  assert.equal(state.source_mappings.find((m) => m.id === 'map-inv-1')?.source_hash, 'valid-inv-upd-hash');

  // 3. Valid new invoice + brand-new cancelled voucher (cancelled skipped cleanly without insert)
  const rNew = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'inv-ext-cancelled-new',
          invoice_number: 'INV-CANCEL-NEW',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-15',
          total_amount: 500,
          is_cancelled: true,
          source_hash: 'cancel-new-hash',
        },
        {
          external_id: 'inv-ext-new-valid',
          invoice_number: 'INV-003',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-15',
          due_date: '2027-01-14',
          due_date_status: 'estimated',
          due_date_source: 'tally_credit_period',
          subtotal: 1000,
          discount: 50,
          tax_amount: 171,
          total_amount: 1121,
          source_hash: 'valid-inv-new-hash',
        },
      ],
    })
  );
  assert.equal(rNew.status, 200);
  const bNew = (await rNew.json()) as { created: number; failed: number };
  assert.equal(bNew.created, 1);
  assert.equal(bNew.failed, 0);
  assert.equal(state.invoices.length, 2, 'Brand-new cancelled invoice was skipped, not inserted');
  assert.equal(state.invoices[1].invoice_number, 'INV-003');
  assert.equal(state.invoices[1].paid_amount, 0);
  assert.equal(state.invoices[1].due_date_status, 'estimated');
  assert.equal(state.invoices[1].due_date_source, 'tally_credit_period');
  assert.equal(state.sync_checkpoints.length, 1);
});

// =========================================================================
// Phase 2B.1: Receipt Allocation Correctness & RPC Handling Regression Tests
// =========================================================================

test('Phase 2B.1: severe allocation errors (duplicate ID, invalid amount, invoice overflow, receipt overflow) reject receipt, preserve DB state, emit accurate diagnostics, and block checkpoints', async () => {
  const cases: Array<{
    label: string;
    expectedIssueType: string;
    expectedReason: string;
    allocations: Array<Record<string, unknown>>;
    amount: number;
  }> = [
    {
      label: 'duplicate external allocation ID',
      expectedIssueType: 'duplicate_voucher',
      expectedReason: 'duplicate_external_allocation_id',
      amount: 400,
      allocations: [
        { invoice_number: 'INV-001', amount: 200, external_allocation_id: 'alloc-dup-1' },
        { invoice_number: 'INV-001', amount: 200, external_allocation_id: 'alloc-dup-1' },
      ],
    },
    {
      label: 'invalid negative allocation amount',
      expectedIssueType: 'balance_mismatch',
      expectedReason: 'invalid_allocation_amount',
      amount: 400,
      allocations: [{ invoice_number: 'INV-001', amount: -50, external_allocation_id: 'alloc-neg' }],
    },
    {
      label: 'allocation exceeding invoice remaining balance',
      expectedIssueType: 'balance_mismatch',
      expectedReason: 'exceeds_invoice_remaining_balance',
      amount: 1200,
      allocations: [{ invoice_number: 'INV-001', amount: 1100, external_allocation_id: 'alloc-inv-over' }],
    },
    {
      label: 'allocation exceeding receipt remaining amount',
      expectedIssueType: 'balance_mismatch',
      expectedReason: 'exceeds_receipt_remaining_amount',
      amount: 300,
      allocations: [
        { invoice_number: 'INV-001', amount: 200, external_allocation_id: 'alloc-a' },
        { invoice_number: 'INV-001', amount: 200, external_allocation_id: 'alloc-b' },
      ],
    },
  ];

  for (const tc of cases) {
    // Verify BOTH new receipt path and existing receipt update path
    for (const mode of ['new', 'update'] as const) {
      const state = makeBaseState();
      const handler = loadTallySyncHandler(() => state);

      const res = await handler(
        syncReq({
          action: 'push_batch',
          external_company_id: COMPANY_ID,
          sync_log_id: SYNC_LOG_ID,
          entity_type: 'receipt_vouchers',
          checkpoint: '2026-12-17',
          records: [
            {
              external_id: mode === 'new' ? 'rcpt-ext-severe-new' : 'rcpt-ext-1',
              voucher_number: 'RCPT-SEVERE',
              customer_external_id: 'cust-ext-1',
              customer_name: 'Acme Buyer',
              payment_date: '2026-12-16',
              amount: tc.amount,
              allocations: tc.allocations,
              source_hash: `severe-hash-${mode}`,
            },
          ],
        })
      );

      assert.equal(res.status, 200, `${tc.label} (${mode})`);
      const body = (await res.json()) as { created: number; updated: number; failed: number };
      assert.equal(body.created, 0, `${tc.label} (${mode})`);
      assert.equal(body.updated, 0, `${tc.label} (${mode})`);
      assert.equal(body.failed, 1, `${tc.label} (${mode})`);

      // DB state assertions: no RPC called, no payments/allocations/invoices changed, source_hash unchanged, checkpoint blocked
      assert.equal(state.recordedRpcs.length, 0, `${tc.label} (${mode}) must not invoke payment RPC`);
      assert.equal(state.payments.length, 1, `${tc.label} (${mode})`);
      assert.equal(state.payment_allocations.length, 1, `${tc.label} (${mode})`);
      assert.equal(state.payment_allocations[0].allocated_amount, 400, `${tc.label} (${mode})`);
      assert.equal(state.invoices[0].paid_amount, 400, `${tc.label} (${mode})`);
      assert.equal(state.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash', `${tc.label} (${mode})`);
      assert.equal(state.sync_checkpoints.length, 0, `${tc.label} (${mode})`);
      assert.equal(state.sync_logs[0].records_created, 0, `${tc.label} (${mode})`);
      assert.equal(state.sync_logs[0].records_updated, 0, `${tc.label} (${mode})`);
      assert.equal(state.sync_logs[0].records_failed, 1, `${tc.label} (${mode})`);

      assert.equal(state.reconciliation_issues.length, 1, `${tc.label} (${mode})`);
      assert.equal(state.reconciliation_issues[0].issue_type, tc.expectedIssueType, `${tc.label} (${mode})`);
      const details = state.reconciliation_issues[0].details as {
        skipped_allocations: Array<{ reason: string }>;
        validation_errors: string[];
      };
      assert.ok(details.skipped_allocations.some((d) => d.reason === tc.expectedReason), `${tc.label} (${mode})`);
      assert.ok(details.validation_errors.length >= 1, `${tc.label} (${mode})`);
    }
  }
});

test('Phase 2B.1: unmatched bill references (missing invoice_number or unknown invoice_number) emit missing_bill_details with diagnostics and prevent checkpoint advancement', async () => {
  for (const tc of [
    {
      label: 'missing invoice reference',
      reason: 'missing_invoice_number',
      allocations: [{ amount: 250, external_allocation_id: 'alloc-no-num' }],
    },
    {
      label: 'unknown invoice number',
      reason: 'invoice_not_found',
      allocations: [{ invoice_number: 'INV-UNKNOWN-999', amount: 250 }],
    },
  ]) {
    const state = makeBaseState();
    const handler = loadTallySyncHandler(() => state);

    const res = await handler(
      syncReq({
        action: 'push_batch',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        entity_type: 'receipt_vouchers',
        checkpoint: '2026-12-17',
        records: [
          {
            external_id: 'rcpt-ext-unmatched',
            voucher_number: 'RCPT-UNMATCH',
            customer_external_id: 'cust-ext-1',
            customer_name: 'Acme Buyer',
            payment_date: '2026-12-16',
            amount: 250,
            allocations: tc.allocations,
            source_hash: 'unmatched-hash',
          },
        ],
      })
    );

    assert.equal(res.status, 200, tc.label);
    const body = (await res.json()) as {
      created: number;
      failed: number;
      warnings?: Array<{ external_id: string; message: string }>;
    };
    assert.equal(body.created, 1, tc.label);
    assert.equal(body.failed, 0, tc.label);
    assert.ok(Array.isArray(body.warnings) && body.warnings.length === 1, tc.label);

    assert.equal(state.payments.length, 2, tc.label);
    assert.equal(state.payments[1].unallocated_amount, 250, tc.label);
    assert.equal(state.invoices[0].paid_amount, 400, tc.label);
    assert.equal(state.reconciliation_issues.length, 1, tc.label);
    assert.equal(state.reconciliation_issues[0].issue_type, 'missing_bill_details', tc.label);
    const details = state.reconciliation_issues[0].details as {
      skipped_allocations: Array<{ reason: string }>;
    };
    assert.equal(details.skipped_allocations[0].reason, tc.reason, tc.label);
    assert.equal(state.sync_checkpoints.length, 0, `checkpoint blocked on unresolved bill ref (${tc.label})`);
    assert.equal(state.sync_logs[0].records_created, 1, tc.label);
  }
});

test('Phase 2B.1: handles sync_update_tally_receipt not_found, unexpected status, and RPC errors without mutating source_hash or counters', async () => {
  // 1. Existing receipt RPC returns 'not_found'
  const notFoundState = makeBaseState({ syncUpdateReceiptStatusOverride: { status: 'not_found' } });
  const r1 = await loadTallySyncHandler(() => notFoundState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 400,
          allocations: [{ invoice_number: 'INV-001', amount: 400 }],
          source_hash: 'new-hash-nf',
        },
      ],
    })
  );
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { updated: number; failed: number };
  assert.equal(b1.updated, 0);
  assert.equal(b1.failed, 1);
  assert.equal(notFoundState.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash');
  assert.equal(notFoundState.reconciliation_issues[0].issue_type, 'missing_receipt');
  assert.equal(notFoundState.payment_allocations[0].allocated_amount, 400);
  assert.equal(notFoundState.sync_checkpoints.length, 0);
  assert.equal(notFoundState.sync_logs[0].records_updated, 0);
  assert.equal(notFoundState.sync_logs[0].records_failed, 1);

  // 2. Existing receipt RPC returns unexpected status
  const weirdState = makeBaseState({ syncUpdateReceiptStatusOverride: { status: 'weird_unknown_state' } });
  const r2 = await loadTallySyncHandler(() => weirdState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 400,
          allocations: [{ invoice_number: 'INV-001', amount: 400 }],
          source_hash: 'new-hash-weird',
        },
      ],
    })
  );
  assert.equal(r2.status, 200);
  const b2 = (await r2.json()) as { updated: number; failed: number };
  assert.equal(b2.updated, 0);
  assert.equal(b2.failed, 1);
  assert.equal(weirdState.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash');
  assert.equal(weirdState.reconciliation_issues[0].issue_type, 'balance_mismatch');
  assert.equal(weirdState.sync_checkpoints.length, 0);

  // 3. New receipt RPC failure
  const newRpcFailState = makeBaseState({ failOn: { recordPaymentRpc: 'serialization failure' } });
  const r3 = await loadTallySyncHandler(() => newRpcFailState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-new-err',
          voucher_number: 'RCPT-ERR',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 200,
          allocations: [{ invoice_number: 'INV-001', amount: 200 }],
          source_hash: 'new-err-hash',
        },
      ],
    })
  );
  assert.equal(r3.status, 200);
  const b3 = (await r3.json()) as { created: number; failed: number };
  assert.equal(b3.created, 0);
  assert.equal(b3.failed, 1);
  assert.equal(newRpcFailState.payments.length, 1);
  assert.equal(newRpcFailState.payment_allocations.length, 1);
  assert.equal(newRpcFailState.source_mappings.some((m) => m.external_id === 'rcpt-ext-new-err'), false);
  assert.equal(newRpcFailState.sync_checkpoints.length, 0);

  // 4. Existing receipt RPC database error
  const updRpcFailState = makeBaseState({ failOn: { syncUpdateReceiptRpc: 'postgres lock timeout' } });
  const r4 = await loadTallySyncHandler(() => updRpcFailState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 400,
          allocations: [{ invoice_number: 'INV-001', amount: 400 }],
          source_hash: 'new-hash-rpc-err',
        },
      ],
    })
  );
  assert.equal(r4.status, 200);
  const b4 = (await r4.json()) as { updated: number; failed: number };
  assert.equal(b4.updated, 0);
  assert.equal(b4.failed, 1);
  assert.equal(updRpcFailState.source_mappings.find((m) => m.id === 'map-pay-1')?.source_hash, 'old-pay-hash');
  assert.equal(updRpcFailState.payment_allocations[0].allocated_amount, 400);
  assert.equal(updRpcFailState.sync_checkpoints.length, 0);
});

test('Phase 2B.1: valid fully allocated and valid partially allocated receipts follow explicit reconciliation policy', async () => {
  // 1. Valid partially allocated receipt (400 allocated to INV-001 out of 600 remaining, 200 unallocated advance, zero skipped entries)
  const partialState = makeBaseState();
  const rPartial = await loadTallySyncHandler(() => partialState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-partial-valid',
          voucher_number: 'RCPT-PARTIAL',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 600,
          allocations: [{ invoice_number: 'INV-001', amount: 400, external_allocation_id: 'alloc-p1' }],
          source_hash: 'partial-valid-hash',
        },
      ],
    })
  );
  assert.equal(rPartial.status, 200);
  const bPartial = (await rPartial.json()) as { created: number; failed: number };
  assert.equal(bPartial.created, 1);
  assert.equal(bPartial.failed, 0);
  assert.equal(partialState.payments.length, 2);
  assert.equal(partialState.payments[1].unallocated_amount, 200);
  assert.equal(partialState.invoices[0].paid_amount, 800);
  assert.equal(partialState.invoices[0].status, 'partially_paid');
  assert.equal(partialState.reconciliation_issues.length, 1);
  assert.equal(partialState.reconciliation_issues[0].issue_type, 'unallocated_receipt');
  assert.equal(partialState.sync_checkpoints.length, 1);

  // 2. Valid fully allocated receipt settles invoice completely and resolves prior open issues
  const fullState = makeBaseState({
    reconciliation_issues: [
      {
        id: 'issue-old-1',
        business_id: BIZ_ID,
        issue_type: 'missing_bill_details',
        entity_type: 'payment',
        external_id: 'rcpt-ext-full',
        status: 'open',
      },
    ],
  });
  const rFull = await loadTallySyncHandler(() => fullState)(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [
        {
          external_id: 'rcpt-ext-full',
          voucher_number: 'RCPT-FULL',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-16',
          amount: 600,
          allocations: [{ invoice_number: 'INV-001', amount: 600, external_allocation_id: 'alloc-f1' }],
          source_hash: 'full-valid-hash',
        },
      ],
    })
  );
  assert.equal(rFull.status, 200);
  const bFull = (await rFull.json()) as { created: number; failed: number };
  assert.equal(bFull.created, 1);
  assert.equal(bFull.failed, 0);
  assert.equal(fullState.invoices[0].paid_amount, 1000);
  assert.equal(fullState.invoices[0].status, 'paid');
  assert.equal(fullState.payments[1].unallocated_amount, 0);
  assert.equal(fullState.reconciliation_issues.filter((i) => i.status === 'open').length, 1); // no new issue created; untouched old one for new external_id
  assert.equal(fullState.sync_checkpoints.length, 1);
  assert.equal(fullState.sync_logs[0].records_created, 1);
});

test('Phase 2B.1 retry fix: out-of-order receipt with invoice_not_found stays retryable (source_hash=null), survives failed retry, and reconciles cleanly after late invoice import', async () => {
  const state = makeBaseState();
  const handler = loadTallySyncHandler(() => state);

  const lateReceiptPayload = {
    external_id: 'rcpt-ext-late',
    voucher_number: 'RCPT-LATE',
    customer_external_id: 'cust-ext-1',
    customer_name: 'Acme Buyer',
    payment_date: '2026-12-16',
    amount: 750,
    allocations: [
      { invoice_number: 'INV-LATE', amount: 750, external_allocation_id: 'alloc-late-1' },
    ],
    source_hash: 'late-hash-v1',
  };

  // Stage 1: Receipt arrives before INV-LATE exists
  const rStage1 = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [lateReceiptPayload],
    })
  );
  assert.equal(rStage1.status, 200);
  const b1 = (await rStage1.json()) as { created: number; updated: number; failed: number };
  assert.equal(b1.created, 1);
  assert.equal(b1.updated, 0);
  assert.equal(b1.failed, 0);
  assert.equal(state.payments.length, 2, 'Exactly one new payment created');
  const latePaymentId = String(state.payments[1].id);
  assert.equal(state.payments[1].unallocated_amount, 750);
  const payMapStage1 = state.source_mappings.find(
    (m) => m.entity_type === 'payment' && m.external_id === 'rcpt-ext-late'
  );
  assert.ok(payMapStage1);
  assert.equal(payMapStage1.internal_record_id, latePaymentId);
  assert.equal(payMapStage1.source_hash, null, 'source_hash stays null so unchanged receipt remains retryable');
  assert.equal(state.reconciliation_issues.length, 1);
  assert.equal(state.reconciliation_issues[0].issue_type, 'missing_bill_details');
  assert.equal(state.reconciliation_issues[0].status, 'open');
  assert.equal(state.sync_checkpoints.length, 0, 'Checkpoint must not advance');

  // Stage 2: Late invoice INV-LATE arrives in a subsequent sales_vouchers sync
  const rStage2 = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-late',
          invoice_number: 'INV-LATE',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-16',
          due_date: '2026-12-31',
          subtotal: 750,
          discount: 0,
          tax_amount: 0,
          total_amount: 750,
          source_hash: 'inv-late-hash-1',
        },
      ],
    })
  );
  assert.equal(rStage2.status, 200);
  const lateInv = state.invoices.find((i) => i.invoice_number === 'INV-LATE')!;
  assert.ok(lateInv);
  assert.equal(lateInv.paid_amount, 0);
  assert.equal(lateInv.status, 'unpaid');

  // Failed retry attempt before Stage 3 succeeds (transient RPC error)
  state.failOn = { syncUpdateReceiptRpc: 'transient retry DB error' };
  const rFailedRetry = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [lateReceiptPayload],
    })
  );
  assert.equal(rFailedRetry.status, 200);
  const bFail = (await rFailedRetry.json()) as { created: number; updated: number; failed: number };
  assert.equal(bFail.created, 0);
  assert.equal(bFail.updated, 0);
  assert.equal(bFail.failed, 1);
  assert.equal(state.payments.length, 2, 'Payment must remain unique after failed retry');
  assert.equal(
    state.recordedRpcs.filter((r) => r.fn === 'record_payment_with_allocations').length,
    1,
    'record_payment_with_allocations must NOT be called again'
  );
  assert.equal(state.payment_allocations.length, 1, 'Existing allocations remain intact');
  assert.equal(lateInv.paid_amount, 0);
  assert.equal(
    state.source_mappings.find((m) => m.external_id === 'rcpt-ext-late')?.source_hash,
    null,
    'source_hash remains null after failed retry'
  );
  assert.equal(state.sync_checkpoints.length, 0);

  // Stage 3: Retry succeeds with the EXACT same source_hash
  state.failOn = undefined;
  const rStage3 = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      checkpoint: '2026-12-17',
      records: [lateReceiptPayload],
    })
  );
  assert.equal(rStage3.status, 200);
  const b3 = (await rStage3.json()) as { created: number; updated: number; failed: number; errors: Array<{ message: string }> };
  assert.equal(b3.failed, 0, `Unexpected Stage 3 errors: ${JSON.stringify(b3)}`);
  assert.equal(b3.created, 0);
  assert.equal(b3.updated, 1);
  assert.equal(b3.failed, 0);
  assert.equal(state.payments.length, 2, 'Existing payment reused');
  assert.equal(
    state.recordedRpcs.filter((r) => r.fn === 'record_payment_with_allocations').length,
    1,
    'record_payment_with_allocations must not be called again'
  );
  assert.equal(
    state.recordedRpcs.filter((r) => r.fn === 'sync_update_tally_receipt').length,
    2,
    'sync_update_tally_receipt called on retry'
  );
  const lateAllocs = state.payment_allocations.filter((a) => a.invoice_id === lateInv.id);
  assert.equal(lateAllocs.length, 1, 'Exactly one allocation created for INV-LATE');
  assert.equal(lateAllocs[0].payment_id, latePaymentId);
  assert.equal(lateAllocs[0].allocated_amount, 750);
  assert.equal(state.payments[1].unallocated_amount, 0);
  assert.equal(lateInv.paid_amount, 750);
  assert.equal(lateInv.status, 'paid');
  assert.equal(state.reconciliation_issues[0].status, 'resolved');
  assert.equal(
    state.source_mappings.find((m) => m.external_id === 'rcpt-ext-late')?.source_hash,
    'late-hash-v1',
    'source_hash updated once all allocations resolve'
  );
  assert.equal(state.sync_checkpoints.length, 1);
  assert.equal(state.sync_checkpoints[0].last_successful_checkpoint, '2026-12-17');

  // Stage 4: Subsequent unchanged push is now a clean idempotent no-op
  const rIdempotent = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      records: [lateReceiptPayload],
    })
  );
  assert.equal(rIdempotent.status, 200);
  const bIdem = (await rIdempotent.json()) as { created: number; updated: number; failed: number };
  assert.equal(bIdem.created, 0);
  assert.equal(bIdem.updated, 0);
  assert.equal(bIdem.failed, 0);
  assert.equal(state.recordedRpcs.filter((r) => r.fn === 'sync_update_tally_receipt').length, 2);
});

test('Phase 2B.2: reconcile_missing paginates >1000 source_mappings without omissions or duplicates across shuffled pages', async () => {
  const totalMapped = 1205; // Spans 3 keyset pages (500 + 500 + 205)
  const mappings: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= totalMapped; i++) {
    const padded = String(i).padStart(4, '0');
    mappings.push({
      id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
      business_id: BIZ_ID,
      connection_id: CONN_ID,
      external_company_id: COMPANY_ID,
      entity_type: 'invoice',
      external_id: `inv-ext-${padded}`,
      external_reference: `INV-${padded}`,
      internal_record_id: `inv-id-${padded}`,
      source_hash: `hash-${padded}`,
    });
  }
  // Reverse order proves .order('id', { ascending: true }) drives keyset pagination deterministically
  mappings.reverse();

  const missingIds = new Set(['inv-ext-0010', 'inv-ext-0650', 'inv-ext-1205']);
  const seenExternalIds: string[] = [];
  for (let i = 1; i <= totalMapped; i++) {
    const extId = `inv-ext-${String(i).padStart(4, '0')}`;
    if (!missingIds.has(extId)) {
      seenExternalIds.push(extId);
    }
  }

  const payTotal = 505; // Spans 2 keyset pages for payments
  for (let i = 1; i <= payTotal; i++) {
    const padded = String(i).padStart(4, '0');
    mappings.push({
      id: `eeeeeeee-0000-4000-8000-${String(i).padStart(12, '0')}`,
      business_id: BIZ_ID,
      connection_id: CONN_ID,
      external_company_id: COMPANY_ID,
      entity_type: 'payment',
      external_id: `pay-ext-${padded}`,
      external_reference: `RCPT-${padded}`,
      internal_record_id: `pay-id-${padded}`,
      source_hash: `phash-${padded}`,
    });
  }
  const missingPayIds = new Set(['pay-ext-0505']);
  const seenPaymentExternalIds: string[] = [];
  for (let i = 1; i <= payTotal; i++) {
    const extId = `pay-ext-${String(i).padStart(4, '0')}`;
    if (!missingPayIds.has(extId)) {
      seenPaymentExternalIds.push(extId);
    }
  }

  const state = makeBaseState({
    maxPostgrestRows: 500,
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'reconciliation',
        status: 'running',
        records_processed: 1202,
        records_created: 0,
        records_updated: 1202,
        records_failed: 0,
        error_details: [],
      },
    ],
    source_mappings: mappings,
    reconciliation_issues: [
      {
        id: 'issue-stale-page3',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_log_id: SYNC_LOG_ID,
        issue_type: 'missing_invoice',
        entity_type: 'invoice',
        external_id: 'inv-ext-1200',
        status: 'open',
      },
    ],
  });

  const handler = loadTallySyncHandler(() => state);
  const res = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      seen_invoice_external_ids: seenExternalIds,
      seen_payment_external_ids: seenPaymentExternalIds,
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    invoice_mapped_checked: number;
    invoice_missing_flagged: number;
    invoice_resolved_count: number;
    payment_mapped_checked: number;
    payment_missing_flagged: number;
    missing_flagged: number;
    checkpoint: string;
  };
  assert.equal(body.ok, true);
  assert.equal(body.invoice_mapped_checked, 1205);
  assert.equal(body.invoice_missing_flagged, 3);
  assert.equal(body.invoice_resolved_count, 1);
  assert.equal(body.payment_mapped_checked, 505);
  assert.equal(body.payment_missing_flagged, 1);
  assert.equal(body.missing_flagged, 4);
  assert.equal(body.checkpoint, '2026-12-18');

  // Keyset pagination must run 3 invoice source_mappings queries + 2 payment source_mappings queries
  const smInvSelects = state.recordedQueries.filter(
    (q) => q.table === 'source_mappings' && q.action === 'select' && q.filters.some((f) => f.val === 'invoice')
  );
  const smPaySelects = state.recordedQueries.filter(
    (q) => q.table === 'source_mappings' && q.action === 'select' && q.filters.some((f) => f.val === 'payment')
  );
  assert.equal(smInvSelects.length, 3);
  assert.equal(smPaySelects.length, 2);
  assert.ok(
    smInvSelects[1].filters.some(
      (f) => f.type === 'gt' && f.col === 'id' && f.val === 'aaaaaaaa-0000-4000-8000-000000000500'
    )
  );
  assert.ok(
    smInvSelects[2].filters.some(
      (f) => f.type === 'gt' && f.col === 'id' && f.val === 'aaaaaaaa-0000-4000-8000-000000001000'
    )
  );

  // Exact missing issues across page 1, 2, 3 opened + payment page 2 opened + page 3 stale issue resolved
  const openInvMissing = state.reconciliation_issues.filter(
    (i) => i.issue_type === 'missing_invoice' && i.status === 'open'
  );
  assert.deepEqual(
    openInvMissing.map((i) => i.external_id).sort(),
    ['inv-ext-0010', 'inv-ext-0650', 'inv-ext-1205']
  );
  const openPayMissing = state.reconciliation_issues.filter(
    (i) => i.issue_type === 'missing_receipt' && i.status === 'open'
  );
  assert.deepEqual(openPayMissing.map((i) => i.external_id), ['pay-ext-0505']);
  assert.equal(state.reconciliation_issues.find((i) => i.id === 'issue-stale-page3')?.status, 'resolved');

  // Both checkpoints saved in ONE multi-row upsert call
  const ckptUpserts = state.recordedQueries.filter(
    (q) => q.table === 'sync_checkpoints' && q.action === 'upsert'
  );
  assert.equal(ckptUpserts.length, 1);
  assert.equal(state.sync_checkpoints.length, 2);
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
    '2026-12-18'
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
    '2026-12-18'
  );
});

test('Phase 2B.2: resolveAllocs paginates >500 invoices and >500 payment_allocations without missing tail records', async () => {
  const invoices: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 550; i++) {
    invoices.push({
      id: `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`,
      business_id: BIZ_ID,
      customer_id: 'cust-1',
      invoice_number: `INV-${String(i).padStart(4, '0')}`,
      total_amount: 1000,
      paid_amount: 0,
      status: 'pending',
    });
  }
  const tailInvoice = invoices[549];

  const oldAllocs: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 505; i++) {
    oldAllocs.push({
      id: `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`,
      business_id: BIZ_ID,
      payment_id: 'pay-1',
      invoice_id: tailInvoice.id,
      allocated_amount: i === 505 ? 500 : 0,
    });
  }
  tailInvoice.paid_amount = 500;
  tailInvoice.status = 'partially_paid';

  const state = makeBaseState({
    maxPostgrestRows: 500,
    invoices,
    payment_allocations: oldAllocs,
  });

  const handler = loadTallySyncHandler(() => state);
  const res = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      records: [
        {
          external_id: 'rcpt-ext-1',
          voucher_number: 'RCPT-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          payment_date: '2026-12-17',
          amount: 900,
          source_hash: 'pay-paginated-hash',
          allocations: [{ invoice_number: 'INV-0550', amount: 900 }],
        },
      ],
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { updated: number; failed: number };
  assert.equal(body.updated, 1);
  assert.equal(body.failed, 0);

  // Tail invoice fetched across 2 pages and tail old allocation released properly
  const invSelects = state.recordedQueries.filter((q) => q.table === 'invoices' && q.action === 'select');
  const paSelects = state.recordedQueries.filter((q) => q.table === 'payment_allocations' && q.action === 'select');
  assert.equal(invSelects.length, 2);
  assert.equal(paSelects.length, 2);
  assert.equal(tailInvoice.paid_amount, 900);
});

test('Phase 2B.2: page-fetch failure on invoice, payment, page 2, or open-issues causes zero mutations and preserves checkpoints', async () => {
  const makePagedState = (failOn: MockDbState['failOn']) => {
    const mappings: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 750; i++) {
      mappings.push({
        id: `dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}`,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: `inv-ext-${i}`,
        external_reference: `INV-${i}`,
        internal_record_id: `inv-id-${i}`,
        source_hash: `h-${i}`,
      });
    }
    mappings.push({
      id: 'eeeeeeee-0000-4000-8000-000000000001',
      business_id: BIZ_ID,
      connection_id: CONN_ID,
      external_company_id: COMPANY_ID,
      entity_type: 'payment',
      external_id: 'rcpt-ext-1',
      external_reference: 'RCPT-001',
      internal_record_id: 'pay-1',
      source_hash: 'h-pay',
    });

    return makeBaseState({
      maxPostgrestRows: 500,
      failOn,
      sync_logs: [
        {
          id: SYNC_LOG_ID,
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          sync_type: 'initial',
          status: 'running',
          records_processed: 0,
          records_created: 0,
          records_updated: 0,
          records_failed: 0,
          error_details: [],
        },
      ],
      source_mappings: mappings,
      sync_checkpoints: [
        {
          id: 'ckpt-sales',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          entity_type: 'sales_vouchers',
          last_successful_checkpoint: '2026-12-01',
        },
        {
          id: 'ckpt-rcpt',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          entity_type: 'receipt_vouchers',
          last_successful_checkpoint: '2026-12-01',
        },
      ],
    });
  };

  const failureModes: Array<{ label: string; failOn: MockDbState['failOn'] }> = [
    { label: 'invoice read failure', failOn: { sourceMappingsSelectFailForEntity: 'invoice' } },
    { label: 'payment read failure after invoice read', failOn: { sourceMappingsSelectFailForEntity: 'payment' } },
    {
      label: 'page 2 read failure',
      failOn: { sourceMappingsSelect: 'database timeout on page 2', sourceMappingsSelectOnCall: 2 },
    },
    { label: 'open reconciliation_issues read failure', failOn: { reconciliationIssuesSelect: 'issues read error' } },
  ];

  for (const mode of failureModes) {
    const state = makePagedState(mode.failOn);
    const res = await loadTallySyncHandler(() => state)(
      syncReq({
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: [],
        seen_payment_external_ids: [],
        checkpoint: '2026-12-18',
        scan_complete: true,
      })
    );
    assert.equal(res.status, 500, mode.label);
    assert.equal(state.reconciliation_issues.length, 0, `${mode.label}: zero issues inserted`);
    assert.equal(
      state.recordedQueries.some(
        (q) =>
          (q.table === 'reconciliation_issues' || q.table === 'sync_checkpoints') &&
          (q.action === 'insert' || q.action === 'update' || q.action === 'upsert')
      ),
      false,
      `${mode.label}: zero issue or checkpoint writes`
    );
    assert.equal(
      state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
      '2026-12-01'
    );
    assert.equal(
      state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
      '2026-12-01'
    );
  }
});

test('Phase 2B.2: enforces full-scan sync_log type/status/failures and defers initial/reconciliation checkpoints until combined reconcile_missing', async () => {
  // 1. In an initial or reconciliation run, push_batch must NOT advance sales_vouchers/receipt_vouchers checkpoints
  const state = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'initial',
        status: 'running',
        records_processed: 0,
        records_created: 0,
        records_updated: 0,
        records_failed: 0,
        error_details: [],
      },
    ],
  });

  const handler = loadTallySyncHandler(() => state);
  const pushSalesRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2026-12-18',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          due_date: '2026-12-31',
          total_amount: 1000,
          source_hash: 'inv-full-hash',
        },
      ],
    })
  );
  assert.equal(pushSalesRes.status, 200);
  assert.equal(state.sync_checkpoints.length, 0, 'push_batch must not advance sales_vouchers checkpoint on initial scan');

  const validRecBody = {
    action: 'reconcile_missing',
    external_company_id: COMPANY_ID,
    sync_log_id: SYNC_LOG_ID,
    seen_invoice_external_ids: ['inv-ext-1'],
    seen_payment_external_ids: ['rcpt-ext-1'],
    checkpoint: '2026-12-18',
    scan_complete: true,
  };

  // 2. Reject incremental sync_type from calling reconcile_missing
  const incState = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'incremental',
        status: 'running',
        records_failed: 0,
      },
    ],
  });
  const incRes = await loadTallySyncHandler(() => incState)(syncReq(validRecBody));
  assert.equal(incRes.status, 409);

  // 3. Reject non-running sync_log status
  const completedState = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'reconciliation',
        status: 'completed',
        records_failed: 0,
      },
    ],
  });
  const compRes = await loadTallySyncHandler(() => completedState)(syncReq(validRecBody));
  assert.equal(compRes.status, 409);

  // 4. Reject sync_log with prior failed batches (records_failed > 0)
  const failedBatchState = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'initial',
        status: 'running',
        records_failed: 2,
      },
    ],
  });
  const failedBatchRes = await loadTallySyncHandler(() => failedBatchState)(syncReq(validRecBody));
  assert.equal(failedBatchRes.status, 409);
  assert.equal(failedBatchState.reconciliation_issues.length, 0);
});

test('Phase 2B.2: rejects incomplete, legacy single-entity, finalize_reconciliation, invalid, and oversized (>1 MiB & >50k IDs) payloads before DB mutations', async () => {
  const baseState = () =>
    makeBaseState({
      sync_logs: [
        {
          id: SYNC_LOG_ID,
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          sync_type: 'reconciliation',
          status: 'running',
          records_failed: 0,
        },
      ],
    });

  const invalidCases: Array<{ label: string; body: Record<string, unknown>; expectedStatus: number }> = [
    {
      label: 'legacy removed finalize_reconciliation action',
      body: {
        action: 'finalize_reconciliation',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        checkpoint: '2026-12-18',
        reconciled_entities: ['invoice', 'payment'],
      },
      expectedStatus: 400,
    },
    {
      label: 'legacy single-entity reconcile_missing payload',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        entity_type: 'invoice',
        seen_external_ids: ['inv-ext-1'],
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 400,
    },
    {
      label: 'missing scan_complete flag',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: [],
        seen_payment_external_ids: [],
        checkpoint: '2026-12-18',
      },
      expectedStatus: 400,
    },
    {
      label: 'scan_complete: false',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: [],
        seen_payment_external_ids: [],
        checkpoint: '2026-12-18',
        scan_complete: false,
      },
      expectedStatus: 400,
    },
    {
      label: 'missing sync_log_id',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        seen_invoice_external_ids: ['inv-ext-1'],
        seen_payment_external_ids: ['rcpt-ext-1'],
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 400,
    },
    {
      label: 'missing seen_payment_external_ids',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: ['inv-ext-1'],
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 400,
    },
    {
      label: 'whitespace-only element in seen_payment_external_ids',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: ['inv-ext-1'],
        seen_payment_external_ids: ['   '],
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 400,
    },
    {
      label: 'missing checkpoint',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: ['inv-ext-1'],
        seen_payment_external_ids: ['rcpt-ext-1'],
        scan_complete: true,
      },
      expectedStatus: 400,
    },
    {
      label: 'oversized combined seen ID count (>50,000)',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: Array.from({ length: 30_000 }, (_, i) => `i${i}`),
        seen_payment_external_ids: Array.from({ length: 20_001 }, (_, i) => `p${i}`),
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 413,
    },
    {
      label: 'oversized >1 MiB raw JSON body',
      body: {
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: Array.from({ length: 22_000 }, (_, i) => `${'a'.repeat(45)}-${i}`),
        seen_payment_external_ids: ['rcpt-ext-1'],
        checkpoint: '2026-12-18',
        scan_complete: true,
      },
      expectedStatus: 413,
    },
  ];

  for (const tc of invalidCases) {
    const state = baseState();
    const res = await loadTallySyncHandler(() => state)(syncReq(tc.body));
    assert.equal(res.status, tc.expectedStatus, tc.label);
    assert.equal(state.reconciliation_issues.length, 0, `${tc.label} must not create issues`);
    assert.equal(state.sync_checkpoints.length, 0, `${tc.label} must not advance checkpoints`);
    assert.equal(
      state.recordedQueries.some((q) => q.action === 'insert' || q.action === 'update' || q.action === 'upsert'),
      false,
      `${tc.label} must perform zero mutations`
    );
  }
});

test('Phase 2B.2: enforces strict business, connection, and external_company_id isolation across both entity types', async () => {
  const state = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'reconciliation',
        status: 'running',
        records_failed: 0,
      },
    ],
    source_mappings: [
      {
        id: 'map-own-inv',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'inv-ext-1',
        external_reference: 'INV-001',
        internal_record_id: 'inv-1',
        source_hash: 'h1',
      },
      {
        id: 'map-own-pay',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'payment',
        external_id: 'rcpt-ext-1',
        external_reference: 'RCPT-001',
        internal_record_id: 'pay-1',
        source_hash: 'hp1',
      },
      {
        id: 'map-other-biz-pay',
        business_id: OTHER_BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'payment',
        external_id: 'other-biz-pay',
        external_reference: 'RCPT-BIZ2',
        internal_record_id: 'pay-other-biz',
        source_hash: 'h2',
      },
      {
        id: 'map-other-conn-inv',
        business_id: BIZ_ID,
        connection_id: OTHER_CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'other-conn-inv',
        external_reference: 'INV-CONN2',
        internal_record_id: 'inv-other-conn',
        source_hash: 'h3',
      },
      {
        id: 'map-other-comp-pay',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: 'comp-guid-other',
        entity_type: 'payment',
        external_id: 'other-comp-pay',
        external_reference: 'RCPT-COMP2',
        internal_record_id: 'pay-other-comp',
        source_hash: 'h4',
      },
    ],
  });

  const handler = loadTallySyncHandler(() => state);
  const res = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      seen_invoice_external_ids: ['inv-ext-1'],
      seen_payment_external_ids: ['rcpt-ext-1'],
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    invoice_mapped_checked: number;
    payment_mapped_checked: number;
    missing_flagged: number;
  };
  assert.equal(body.invoice_mapped_checked, 1);
  assert.equal(body.payment_mapped_checked, 1);
  assert.equal(body.missing_flagged, 0);
  assert.equal(state.reconciliation_issues.length, 0);
});

test('Phase 2B.2: issue write failure and checkpoint upsert failure preserve existing checkpoints without advancing', async () => {
  for (const tc of [
    { label: 'issue insert error', failOn: { reconciliationIssuesInsert: 'simulated insert failure' } },
    { label: 'issue update error', failOn: { reconciliationIssuesUpdate: 'simulated resolve failure' } },
    { label: 'checkpoint upsert error', failOn: { syncCheckpointsUpsert: 'db checkpoint write error' } },
  ]) {
    const state = makeBaseState({
      failOn: tc.failOn,
      sync_logs: [
        {
          id: SYNC_LOG_ID,
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          sync_type: 'reconciliation',
          status: 'running',
          records_failed: 0,
        },
      ],
      reconciliation_issues: [
        {
          id: 'open-inv-1',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          sync_log_id: SYNC_LOG_ID,
          issue_type: 'missing_invoice',
          entity_type: 'invoice',
          external_id: 'inv-ext-1',
          status: 'open',
        },
      ],
      sync_checkpoints: [
        {
          id: 'ckpt-prev-sales',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          entity_type: 'sales_vouchers',
          last_successful_checkpoint: '2026-11-30',
        },
        {
          id: 'ckpt-prev-rcpt',
          business_id: BIZ_ID,
          connection_id: CONN_ID,
          entity_type: 'receipt_vouchers',
          last_successful_checkpoint: '2026-11-30',
        },
      ],
    });

    const res = await loadTallySyncHandler(() => state)(
      syncReq({
        action: 'reconcile_missing',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        seen_invoice_external_ids: tc.label === 'issue update error' ? ['inv-ext-1'] : [],
        seen_payment_external_ids: tc.label === 'issue update error' ? ['rcpt-ext-1'] : [],
        checkpoint: '2026-12-18',
        scan_complete: true,
      })
    );

    assert.equal(res.status, 500, tc.label);
    assert.equal(
      state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
      '2026-11-30',
      tc.label
    );
    assert.equal(
      state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
      '2026-11-30',
      tc.label
    );
  }
});

test('Phase 2B.2: retry after partial issue writes is idempotent without duplicate open issues and repeated reconciliation stays clean', async () => {
  const state = makeBaseState({
    failOn: {
      reconciliationIssuesInsert: 'simulated transient write failure on 2nd issue',
      reconciliationIssuesInsertFailOnCall: 2,
    },
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'reconciliation',
        status: 'running',
        records_failed: 0,
      },
    ],
    sync_checkpoints: [
      {
        id: 'ckpt-sales',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        entity_type: 'sales_vouchers',
        last_successful_checkpoint: '2026-12-01',
      },
      {
        id: 'ckpt-rcpt',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        entity_type: 'receipt_vouchers',
        last_successful_checkpoint: '2026-12-01',
      },
    ],
  });
  state.source_mappings.push({
    id: 'map-inv-2',
    business_id: BIZ_ID,
    connection_id: CONN_ID,
    external_company_id: COMPANY_ID,
    entity_type: 'invoice',
    external_id: 'inv-ext-2',
    external_reference: 'INV-002',
    internal_record_id: 'inv-2',
    source_hash: 'inv-2-hash',
  });

  const handler = loadTallySyncHandler(() => state);

  // Run 1: 1st missing issue (inv-ext-1) persists, 2nd (inv-ext-2) fails -> 500, NO checkpoint advance
  const run1Res = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      seen_invoice_external_ids: [],
      seen_payment_external_ids: [],
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );
  assert.equal(run1Res.status, 500);
  assert.equal(state.reconciliation_issues.length, 1, 'Partial write persisted 1st missing issue');
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
    '2026-12-01'
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
    '2026-12-01'
  );

  // Retry (Run 2): transient write failure clears -> updates inv-ext-1 in place, inserts inv-ext-2 & rcpt-ext-1
  state.failOn = undefined;
  const run2Res = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      seen_invoice_external_ids: [],
      seen_payment_external_ids: [],
      checkpoint: '2026-12-18',
      scan_complete: true,
    })
  );
  assert.equal(run2Res.status, 200);
  assert.equal(state.reconciliation_issues.length, 3, 'Zero duplicate open issues across retry');
  assert.equal(
    state.reconciliation_issues.filter((i) => i.external_id === 'inv-ext-1' && i.status === 'open').length,
    1
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
    '2026-12-18'
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
    '2026-12-18'
  );

  // Repeated reconciliation (Run 3) with inv-ext-2 now seen -> idempotent update + resolution, zero duplicates
  const run3Id = 'cccccccc-3333-4000-8000-000000000333';
  state.sync_logs.push({
    id: run3Id,
    business_id: BIZ_ID,
    connection_id: CONN_ID,
    sync_type: 'reconciliation',
    status: 'running',
    records_failed: 0,
  });
  const run3Res = await handler(
    syncReq({
      action: 'reconcile_missing',
      external_company_id: COMPANY_ID,
      sync_log_id: run3Id,
      seen_invoice_external_ids: ['inv-ext-2'],
      seen_payment_external_ids: [],
      checkpoint: '2026-12-19',
      scan_complete: true,
    })
  );
  assert.equal(run3Res.status, 200);
  assert.equal(state.reconciliation_issues.length, 3, 'Repeated run must not create duplicate issues');
  assert.equal(
    state.reconciliation_issues.find((i) => i.external_id === 'inv-ext-2')?.status,
    'resolved'
  );
  assert.equal(
    state.reconciliation_issues.find((i) => i.external_id === 'inv-ext-1')?.status,
    'open'
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'sales_vouchers')?.last_successful_checkpoint,
    '2026-12-19'
  );
  assert.equal(
    state.sync_checkpoints.find((c) => c.entity_type === 'receipt_vouchers')?.last_successful_checkpoint,
    '2026-12-19'
  );
});

test('edited_conflict preserves reason semantics and financial context', async () => {
  const cases = [
    {
      label: 'known cancellation conflict',
      rpcOverride: { reason: 'manual_edit_vs_cancel' },
      expectedDescription: /cancelled in TallyPrime/,
      expectedReason: 'manual_edit_vs_cancel',
      expectedConflictType: 'manual_edit_vs_cancel',
      expectedValue: 0,
      expectedActual: 1000,
      expectedError: /Cancelled voucher .* conflicts with manual edits/,
    },
    {
      label: 'unknown conflict reason',
      rpcOverride: { reason: 'future_conflict_type' },
      expectedDescription: /unsupported edited-conflict reason/,
      expectedReason: 'future_conflict_type',
      expectedConflictType: 'unsupported',
      expectedValue: null,
      expectedActual: null,
      expectedError: /edited-conflict response that requires review/,
    },
    {
      label: 'missing conflict reason',
      rpcOverride: {},
      expectedDescription: /without a reason/,
      expectedReason: 'missing',
      expectedConflictType: 'unsupported',
      expectedValue: null,
      expectedActual: null,
      expectedError: /edited-conflict response that requires review/,
    },
  ] as const;

  for (const tc of cases) {
    const state = makeBaseState({ editedConflictResponse: { ...tc.rpcOverride } });
    state.invoices[0].manually_edited_after_sync = true;
    state.invoices[0].total_amount = 1000;
    const handler = loadTallySyncHandler(() => state);

    const res = await handler(
      syncReq({
        action: 'push_batch',
        external_company_id: COMPANY_ID,
        sync_log_id: SYNC_LOG_ID,
        entity_type: 'sales_vouchers',
        records: [
          {
            external_id: 'inv-ext-1',
            invoice_number: 'INV-001',
            customer_external_id: 'cust-ext-1',
            customer_name: 'Acme Buyer',
            invoice_date: '2026-12-01',
            is_cancelled: true,
            total_amount: 1000,
            source_hash: 'cancelled-hash',
          },
        ],
      })
    );

    assert.equal(res.status, 200, tc.label);
    const body = (await res.clone().json()) as {
      errors: Array<{ message: string }>;
    };
    assert.match(body.errors[0].message, tc.expectedError, tc.label);
    const issue = state.reconciliation_issues.find((i) => i.issue_type === 'edited_conflict');
    assert.ok(issue, tc.label);
    assert.equal(issue.internal_record_id, 'inv-1', tc.label);
    assert.match(String(issue.description), tc.expectedDescription, tc.label);
    assert.equal(issue.expected_value ?? null, tc.expectedValue, tc.label);
    assert.equal(issue.actual_value ?? null, tc.expectedActual, tc.label);
    assert.equal((issue.details as Record<string, unknown>).reason, tc.expectedReason, tc.label);
    assert.equal(
      (issue.details as Record<string, unknown>).conflict_type,
      tc.expectedConflictType,
      tc.label
    );
  }
});

test('Migration 008: external_version staleness, unversioned rejection, hash conflict, and authorized reprocessing grants', async () => {
  const recLogId = 'dddddddd-4444-4000-8000-000000000444';
  const state = makeBaseState({
    tally_reprocessing_grants: [
      {
        id: 'grant-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        allowed_sync_type: 'reconciliation',
        status: 'pending',
      },
    ],
    reconciliation_issues: [
      {
        id: 'open-stale-issue',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_log_id: SYNC_LOG_ID,
        issue_type: 'stale_version',
        entity_type: 'invoice',
        internal_record_id: 'inv-1',
        external_id: 'inv-ext-1',
        status: 'open',
        description: 'Earlier stale version diagnostic',
      },
      {
        id: 'other-connection-stale-issue',
        business_id: BIZ_ID,
        connection_id: OTHER_CONN_ID,
        sync_log_id: 'log-other-connection',
        issue_type: 'stale_version',
        entity_type: 'invoice',
        internal_record_id: 'inv-other-connection',
        external_id: 'inv-ext-1',
        status: 'open',
        description: 'Stale diagnostic for another Tally connection',
      },
    ],
  });
  (state.source_mappings.find((m) => m.id === 'map-inv-1') as Record<string, unknown>).external_version = 100;
  state.sync_logs.push({
    id: recLogId,
    business_id: BIZ_ID,
    connection_id: CONN_ID,
    sync_type: 'reconciliation',
    status: 'running',
    records_processed: 0,
    records_created: 0,
    records_updated: 0,
    records_failed: 0,
    error_details: [],
  });
  const handler = loadTallySyncHandler(() => state);

  // 1. Negative external_version rejected in payload validator before RPC
  const negRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1200,
          external_version: -5,
          source_hash: 'neg-ver-hash',
        },
      ],
    })
  );
  const negBody = (await negRes.json()) as { failed: number; errors: Array<{ message: string }> };
  assert.equal(negBody.failed, 1);
  assert.match(negBody.errors[0].message, /external_version/i);

  // 2. Stale version (90 < 100) records a resolved diagnostic without failing or updating invoice
  const staleRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1200,
          external_version: 90,
          source_hash: 'stale-hash',
        },
      ],
    })
  );
  const staleBody = (await staleRes.json()) as { failed: number; created: number; updated: number };
  assert.equal(staleBody.failed, 0);
  assert.equal(staleBody.created, 0);
  assert.equal(staleBody.updated, 0);
  const staleIssue = state.reconciliation_issues.find((i) => i.issue_type === 'stale_version');
  assert.equal(Boolean(staleIssue), true);
  assert.equal(staleIssue?.status, 'resolved');
  assert.equal(
    state.reconciliation_issues.filter(
      (i) => i.issue_type === 'stale_version' && i.status === 'open'
    ).length,
    1
  );
  assert.equal(
    state.reconciliation_issues.find((i) => i.id === 'open-stale-issue')?.status,
    'resolved'
  );
  assert.equal(
    state.reconciliation_issues.find((i) => i.id === 'other-connection-stale-issue')?.status,
    'open'
  );
  assert.equal(staleIssue?.details?.incoming_version, 90);
  assert.equal(staleIssue?.details?.stored_version, 100);

  // 3. Unversioned payload when stored version = 100 records unversioned_payload
  const unverRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1200,
          source_hash: 'unver-hash',
        },
      ],
    })
  );
  assert.equal(((await unverRes.json()) as { failed: number }).failed, 1);
  assert.equal(state.reconciliation_issues.some((i) => i.issue_type === 'unversioned_payload'), true);

  // 4. Equal version (100) + changed hash without grant records version_hash_conflict
  const vhcRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1200,
          external_version: 100,
          source_hash: 'changed-hash-same-ver',
        },
      ],
    })
  );
  assert.equal(((await vhcRes.json()) as { failed: number }).failed, 1);
  assert.equal(state.reconciliation_issues.some((i) => i.issue_type === 'version_hash_conflict'), true);

  // 5. Claim pending reprocessing grant via start_run('reconciliation') and reprocess equal version cleanly
  const startRes = await handler(
    syncReq({
      action: 'start_run',
      external_company_id: COMPANY_ID,
      external_company_name: 'Acme Tally',
      sync_type: 'reconciliation',
    })
  );
  const startBody = (await startRes.json()) as { sync_log_id: string; reprocessing_grant_id: string | null };
  assert.equal(startRes.status, 200);
  assert.equal(startBody.reprocessing_grant_id, 'grant-1');

  const reprocRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: startBody.sync_log_id,
      entity_type: 'sales_vouchers',
      records: [
        {
          external_id: 'inv-ext-1',
          invoice_number: 'INV-001',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2026-12-01',
          total_amount: 1200,
          external_version: 100,
          source_hash: 'changed-hash-same-ver',
        },
      ],
    })
  );
  const reprocBody = (await reprocRes.json()) as { updated: number; failed: number };
  assert.equal(reprocBody.updated, 1);
  assert.equal(reprocBody.failed, 0);
  assert.equal(state.invoices[0].total_amount, 1200);
});

test('Migration 008 and Edge hardening static invariants', () => {
  const migration = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/migrations/20261217000008_service_role_and_invoice_integrity.sql'),
    'utf8'
  );
  const edgeIndex = fs.readFileSync(
    path.join(ROOT_DIR, 'supabase/functions/tally-sync/index.ts'),
    'utf8'
  );

  assert.match(migration, /CREATE OR REPLACE FUNCTION private\.derive_invoice_status[\s\S]*?STABLE[\s\S]*?SECURITY DEFINER/);
  assert.doesNotMatch(migration, /CREATE OR REPLACE FUNCTION private\.derive_invoice_status[\s\S]*?IMMUTABLE/);
  assert.match(migration, /IF v_log\.status <> 'running'/);
  assert.match(migration, /IF v_log\.status = v_status/);
  assert.match(migration, /'status', 'conflict'/);
  assert.match(edgeIndex, /case 'stale_ignored'/);
  assert.match(edgeIndex, /status: 'resolved'/);
  assert.doesNotMatch(
    edgeIndex.slice(edgeIndex.indexOf("case 'stale_ignored'"), edgeIndex.indexOf("case 'unversioned_rejected'")),
    /failed\+\+|errors\.push/
  );
  assert.match(edgeIndex, /conflictReason === 'manual_edit_vs_cancel'/);
  assert.match(edgeIndex, /conflictReason \|\| 'missing'/);
  assert.match(edgeIndex, /completeRes\.status === 'conflict'/);
});

test('Migration 016+: receipt allocation resolves via source_mappings.tally_bill_ref without coincidental invoice_number fallback', async () => {
  // 1. Direct planReceiptAllocationResolution unit checks
  const inv1 = {
    id: 'inv-1',
    invoice_number: '1',
    total_amount: 1000,
    paid_amount: 0,
    prior_payment_credit: 0,
  };
  const byBillRef = new Map<string, typeof inv1 | null>([
    ['rf-inc-inv-001', inv1],
    ['dup-ref', null],
  ]);
  const byNum = new Map<string, typeof inv1>();

  const okPlan = planReceiptAllocationResolution(
    1000,
    [{ invoice_number: 'RF-INC-INV-001', amount: 1000, external_allocation_id: 'rcpt:RF-INC-INV-001' }],
    byNum,
    byBillRef
  );
  assert.equal(okPlan.resolved.length, 1);
  assert.equal(okPlan.resolved[0].invoice_id, 'inv-1');
  assert.equal(okPlan.remainingToAllocate, 0);
  assert.equal(okPlan.skippedCount, 0);

  const coincidentalPlan = planReceiptAllocationResolution(
    1000,
    [{ invoice_number: '1', amount: 1000, external_allocation_id: 'rcpt:1' }],
    byNum,
    byBillRef
  );
  assert.equal(coincidentalPlan.resolved.length, 0);
  assert.equal(coincidentalPlan.skippedCount, 1);
  assert.equal(coincidentalPlan.skippedDetails[0].reason, 'invoice_not_found');

  const ambiguousPlan = planReceiptAllocationResolution(
    1000,
    [{ invoice_number: 'DUP-REF', amount: 1000, external_allocation_id: 'rcpt:DUP-REF' }],
    byNum,
    byBillRef
  );
  assert.equal(ambiguousPlan.resolved.length, 0);
  assert.equal(ambiguousPlan.skippedCount, 1);
  assert.equal(ambiguousPlan.skippedDetails[0].reason, 'invoice_not_found');

  // 2. End-to-end tally-sync handler check with tenant/connection scoping
  const state = makeBaseState({
    customers: [{ id: 'cust-1', business_id: BIZ_ID, name: 'RF Incremental Test Customer 001' }],
    invoices: [
      {
        id: 'inv-1',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        invoice_number: '1',
        total_amount: 1000,
        paid_amount: 0,
        status: 'unpaid',
        source: 'tally',
      },
      {
        id: 'inv-dup-a',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        invoice_number: '2',
        total_amount: 500,
        paid_amount: 0,
        status: 'unpaid',
        source: 'tally',
      },
      {
        id: 'inv-dup-b',
        business_id: BIZ_ID,
        customer_id: 'cust-1',
        invoice_number: '3',
        total_amount: 500,
        paid_amount: 0,
        status: 'unpaid',
        source: 'tally',
      },
    ],
    source_mappings: [
      {
        id: 'sm-cust-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'customer',
        external_id: 'cust-ext-1',
        internal_record_id: 'cust-1',
        source_hash: 'h-cust',
      },
      {
        id: 'sm-inv-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000001',
        external_reference: '1',
        tally_bill_ref: 'RF-INC-INV-001',
        internal_record_id: 'inv-1',
        source_hash: 'h-inv-1',
      },
      // Cross-connection mapping with same tally_bill_ref must be ignored
      {
        id: 'sm-inv-other-conn',
        business_id: BIZ_ID,
        connection_id: 'other-conn',
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'other-ext-1',
        external_reference: '99',
        tally_bill_ref: 'RF-INC-INV-001',
        internal_record_id: 'inv-dup-a',
        source_hash: 'h-other',
      },
      // Ambiguous tally_bill_ref within the same connection
      {
        id: 'sm-inv-dup-a',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'dup-ext-a',
        external_reference: '2',
        tally_bill_ref: 'DUP-REF',
        internal_record_id: 'inv-dup-a',
        source_hash: 'h-dup-a',
      },
      {
        id: 'sm-inv-dup-b',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        external_company_id: COMPANY_ID,
        entity_type: 'invoice',
        external_id: 'dup-ext-b',
        external_reference: '3',
        tally_bill_ref: 'DUP-REF',
        internal_record_id: 'inv-dup-b',
        source_hash: 'h-dup-b',
      },
    ],
  });

  const beforePayments = state.payments.length;
  const beforeAllocs = state.payment_allocations.length;
  const handler = loadTallySyncHandler(() => state);

  const okRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      records: [
        {
          external_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000002',
          voucher_number: '1',
          customer_external_id: 'cust-ext-1',
          customer_name: 'RF Incremental Test Customer 001',
          payment_date: '2026-12-01',
          amount: 1000,
          payment_method: 'Cash',
          source_hash: 'rcpt-hash-1',
          allocations: [
            {
              invoice_number: 'RF-INC-INV-001',
              amount: 1000,
              external_allocation_id: '35ca8353-db28-48f6-9e3e-eba6315b5bfe-00000002:RF-INC-INV-001',
            },
          ],
        },
      ],
    })
  );
  const okBody = (await okRes.json()) as { created: number; failed: number };
  assert.equal(okRes.status, 200);
  assert.equal(okBody.created, 1);
  assert.equal(okBody.failed, 0);
  assert.equal(state.payments.length, beforePayments + 1);
  const createdPay = state.payments[state.payments.length - 1];
  assert.equal(createdPay.unallocated_amount, 0);
  assert.equal(state.payment_allocations.length, beforeAllocs + 1);
  const createdAlloc = state.payment_allocations[state.payment_allocations.length - 1];
  assert.equal(createdAlloc.invoice_id, 'inv-1');
  assert.equal(createdAlloc.allocated_amount, 1000);

  // Coincidental voucher number '1' must NOT match inv-1 because inv-1 has tally_bill_ref = 'RF-INC-INV-001'
  const badRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      records: [
        {
          external_id: 'rcpt-coincidental-1',
          voucher_number: '2',
          customer_external_id: 'cust-ext-1',
          customer_name: 'RF Incremental Test Customer 001',
          payment_date: '2026-12-01',
          amount: 1000,
          payment_method: 'Cash',
          source_hash: 'rcpt-hash-2',
          allocations: [
            {
              invoice_number: '1',
              amount: 1000,
              external_allocation_id: 'rcpt-coincidental-1:1',
            },
          ],
        },
      ],
    })
  );
  const badBody = (await badRes.json()) as { created: number; failed: number };
  assert.equal(badRes.status, 200);
  assert.equal(badBody.created, 1);
  assert.equal(badBody.failed, 0);
  assert.equal(state.payments.length, beforePayments + 2);
  assert.equal(state.payments[state.payments.length - 1].unallocated_amount, 1000);
  assert.equal(state.payment_allocations.length, beforeAllocs + 1);
  assert.equal(
    state.reconciliation_issues.some((i) => i.external_id === 'rcpt-coincidental-1' && i.issue_type === 'missing_bill_details'),
    true
  );

  // Ambiguous tally_bill_ref 'DUP-REF' must fail closed (unallocated, zero allocations, missing_bill_details)
  const dupRes = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'receipt_vouchers',
      records: [
        {
          external_id: 'rcpt-ambig-1',
          voucher_number: '3',
          customer_external_id: 'cust-ext-1',
          customer_name: 'RF Incremental Test Customer 001',
          payment_date: '2026-12-01',
          amount: 500,
          payment_method: 'Cash',
          source_hash: 'rcpt-hash-3',
          allocations: [
            {
              invoice_number: 'DUP-REF',
              amount: 500,
              external_allocation_id: 'rcpt-ambig-1:DUP-REF',
            },
          ],
        },
      ],
    })
  );
  const dupBody = (await dupRes.json()) as { created: number; failed: number };
  assert.equal(dupRes.status, 200);
  assert.equal(dupBody.created, 1);
  assert.equal(dupBody.failed, 0);
  assert.equal(state.payments.length, beforePayments + 3);
  assert.equal(state.payments[state.payments.length - 1].unallocated_amount, 500);
  assert.equal(state.payment_allocations.length, beforeAllocs + 1);
  assert.equal(
    state.reconciliation_issues.some((i) => i.external_id === 'rcpt-ambig-1' && i.issue_type === 'missing_bill_details'),
    true
  );
});

test('Phase 2D.1: deferred_outbound_pending forwards outbound correlation key and withholds checkpoint advancement', async () => {
  const state = makeBaseState({
    sync_logs: [
      {
        id: SYNC_LOG_ID,
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        sync_type: 'incremental',
        status: 'running',
        records_processed: 0,
        records_created: 0,
        records_updated: 0,
        records_failed: 0,
        error_details: [],
      },
    ],
    customers: [{ id: 'cust-1', business_id: BIZ_ID, name: 'Acme Buyer', is_active: true }],
    source_mappings: [
      {
        id: 'map-cust-1',
        business_id: BIZ_ID,
        connection_id: CONN_ID,
        entity_type: 'customer',
        external_company_id: COMPANY_ID,
        external_id: 'cust-ext-1',
        external_reference: 'Acme Buyer',
        internal_record_id: 'cust-1',
      },
    ],
  });

  const beforeInvoices = state.invoices.length;
  const handler = loadTallySyncHandler(() => state);

  const res = await handler(
    syncReq({
      action: 'push_batch',
      external_company_id: COMPANY_ID,
      sync_log_id: SYNC_LOG_ID,
      entity_type: 'sales_vouchers',
      checkpoint: '2027-01-02',
      records: [
        {
          external_id: 'vch-race-1',
          invoice_number: '42',
          customer_external_id: 'cust-ext-1',
          customer_name: 'Acme Buyer',
          invoice_date: '2027-01-01',
          subtotal: 500,
          discount: 0,
          tax_amount: 0,
          total_amount: 500,
          description: '[RF-INV-KEY:rf-inv-key-1] | RecoverFlow Invoice INV-1',
          tally_bill_ref: 'RF-INV-11111111-1111-4111-8111-111111111111',
          source_hash: 'hash-race-1',
          external_version: 1,
        },
      ],
    }),
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; deferred: number; failed: number; created: number };
  assert.equal(body.ok, true);
  assert.equal(body.deferred, 1);
  assert.equal(body.failed, 0);
  assert.equal(body.created, 0);
  assert.equal(state.invoices.length, beforeInvoices);
  assert.equal(state.sync_checkpoints.length, 0);
});
