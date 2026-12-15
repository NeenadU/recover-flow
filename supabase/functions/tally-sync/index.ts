import { authenticateAgent, corsHeaders, jsonResponse } from '../_shared/agentAuth.ts';

interface LedgerPayload {
  external_id: string;
  name: string;
  company_name?: string | null;
  phone?: string | null;
  email?: string | null;
  billing_address?: string | null;
  gstin?: string | null;
  opening_balance?: number;
  opening_direction?: 'debit' | 'credit';
  opening_date?: string | null;
  closing_balance?: number;
  closing_direction?: 'debit' | 'credit';
  source_hash: string;
}

interface SalesVoucherPayload {
  external_id: string;
  invoice_number: string;
  customer_external_id?: string | null;
  customer_name: string;
  invoice_date: string;
  due_date?: string | null;
  subtotal?: number;
  discount?: number;
  tax_amount?: number;
  total_amount: number;
  description?: string | null;
  is_cancelled?: boolean;
  source_hash: string;
}

interface ReceiptAllocationPayload {
  invoice_number?: string | null;
  invoice_external_id?: string | null;
  amount: number;
  external_allocation_id?: string | null;
}

interface ReceiptVoucherPayload {
  external_id: string;
  voucher_number: string;
  customer_external_id?: string | null;
  customer_name: string;
  payment_date: string;
  amount: number;
  payment_method?: string;
  transaction_reference?: string | null;
  notes?: string | null;
  is_cancelled?: boolean;
  allocations?: ReceiptAllocationPayload[];
  source_hash: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const authCtx = await authenticateAgent(req);
  if (authCtx instanceof Response) return authCtx;

  const { supabaseAdmin, agent, connection } = authCtx;
  const businessId = agent.business_id;
  const connectionId = connection.id;

  try {
    const body = await req.json();
    const action = String(body?.action || '');

    if (action === 'start_run') {
      const companyId = String(body?.external_company_id || '');
      const companyName = String(body?.external_company_name || '');
      const syncType = String(body?.sync_type || 'incremental');

      // Guard against silent Tally company switching
      if (connection.external_company_id && companyId && connection.external_company_id !== companyId) {
        await supabaseAdmin.from('reconciliation_issues').insert({
          business_id: businessId,
          connection_id: connectionId,
          issue_type: 'unmatched_ledger',
          entity_type: 'company',
          external_id: companyId,
          external_reference: companyName,
          description: `Active Tally company changed from "${connection.external_company_name}" to "${companyName}". Sync paused until company binding is verified.`,
          status: 'open',
        });

        await supabaseAdmin
          .from('integration_connections')
          .update({
            status: 'reconciliation_required',
            last_error: `Tally company mismatch: expected ${connection.external_company_name}`,
            updated_at: new Date().toISOString(),
          })
          .eq('id', connectionId);

        return jsonResponse({ error: 'Active Tally company mismatch. Sync paused for verification.' }, 409);
      }

      const { data: logRow, error: logErr } = await supabaseAdmin
        .from('sync_logs')
        .insert({
          business_id: businessId,
          connection_id: connectionId,
          agent_id: agent.id,
          sync_type: syncType,
          status: 'running',
        })
        .select('id')
        .single();

      if (logErr || !logRow) {
        return jsonResponse({ error: 'Failed to create sync log' }, 500);
      }

      await supabaseAdmin
        .from('integration_connections')
        .update({
          status: 'syncing',
          external_company_id: connection.external_company_id || companyId || null,
          external_company_name: connection.external_company_name || companyName || null,
          last_error: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connectionId);

      const { data: checkpoints } = await supabaseAdmin
        .from('sync_checkpoints')
        .select('entity_type, last_successful_checkpoint')
        .eq('business_id', businessId)
        .eq('connection_id', connectionId);

      return jsonResponse({
        sync_log_id: logRow.id,
        checkpoints: checkpoints || [],
      });
    }

    if (action === 'push_batch') {
      const entityType = String(body?.entity_type || '');
      const companyId = String(body?.external_company_id || connection.external_company_id || '');
      const syncLogId = body?.sync_log_id ? String(body.sync_log_id) : null;
      const records = Array.isArray(body?.records) ? body.records : [];

      if (!companyId) {
        return jsonResponse({ error: 'external_company_id is required' }, 400);
      }

      let processed = 0;
      let created = 0;
      let updated = 0;
      let failed = 0;
      const errors: Array<{ external_id: string; message: string }> = [];

      if (entityType === 'ledgers') {
        for (const rec of records as LedgerPayload[]) {
          processed++;
          try {
            const { data: mapping } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'customer')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            if (mapping) {
              if (mapping.source_hash !== rec.source_hash) {
                await supabaseAdmin
                  .from('customers')
                  .update({
                    name: rec.name,
                    company_name: rec.company_name || null,
                    phone: rec.phone || '',
                    email: rec.email || null,
                    billing_address: rec.billing_address || null,
                    gstin: rec.gstin ? rec.gstin.toUpperCase() : null,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', mapping.internal_record_id)
                  .eq('business_id', businessId);

                await supabaseAdmin
                  .from('source_mappings')
                  .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                  .eq('id', mapping.id);
                updated++;
              }
            } else {
              const { data: newCust, error: custErr } = await supabaseAdmin
                .from('customers')
                .insert({
                  business_id: businessId,
                  name: rec.name,
                  company_name: rec.company_name || null,
                  phone: rec.phone || '',
                  email: rec.email || null,
                  billing_address: rec.billing_address || null,
                  gstin: rec.gstin ? rec.gstin.toUpperCase() : null,
                  source: 'tally',
                  external_id: rec.external_id,
                })
                .select('id')
                .single();

              if (custErr || !newCust) throw custErr || new Error('Insert customer failed');

              await supabaseAdmin.from('source_mappings').insert({
                business_id: businessId,
                connection_id: connectionId,
                entity_type: 'customer',
                external_company_id: companyId,
                external_id: rec.external_id,
                external_reference: rec.name,
                internal_record_id: newCust.id,
                source_hash: rec.source_hash,
              });

              if (rec.opening_balance && rec.opening_balance > 0 && rec.opening_date) {
                await supabaseAdmin.from('customer_opening_balances').upsert(
                  {
                    business_id: businessId,
                    customer_id: newCust.id,
                    effective_date: rec.opening_date,
                    direction: rec.opening_direction || 'debit',
                    amount: rec.opening_balance,
                    description: 'TallyPrime Opening Balance',
                    source: 'tally',
                    external_id: rec.external_id,
                  },
                  { onConflict: 'business_id,customer_id,effective_date' }
                );
              }

              if (!rec.phone) {
                await supabaseAdmin.from('reconciliation_issues').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'unmatched_ledger',
                  entity_type: 'customer',
                  internal_record_id: newCust.id,
                  external_id: rec.external_id,
                  external_reference: rec.name,
                  description: `Tally ledger "${rec.name}" has no phone/mobile number. Add phone in RecoverFlow or Tally for WhatsApp reminders.`,
                  status: 'open',
                });
              }

              created++;
            }

            // Reconcile customer closing balance against RecoverFlow ledger balance
            if (typeof rec.closing_balance === 'number') {
              const targetCustomerId = mapping?.internal_record_id;
              if (targetCustomerId) {
                const { data: custInvs } = await supabaseAdmin
                  .from('invoices')
                  .select('total_amount, paid_amount')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .neq('status', 'cancelled');
                const { data: unallocPays } = await supabaseAdmin
                  .from('payments')
                  .select('unallocated_amount')
                  .eq('business_id', businessId)
                  .eq('customer_id', targetCustomerId)
                  .gt('unallocated_amount', 0);

                const rfOutstanding =
                  (custInvs || []).reduce(
                    (s, i) => s + Math.max(0, Number(i.total_amount) - Number(i.paid_amount)),
                    0
                  ) -
                  (unallocPays || []).reduce((s, p) => s + Number(p.unallocated_amount || 0), 0);

                const tallySigned =
                  rec.closing_direction === 'credit' ? -rec.closing_balance : rec.closing_balance;

                if (Math.abs(rfOutstanding - tallySigned) > 1) {
                  await supabaseAdmin.from('reconciliation_issues').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'balance_mismatch',
                    entity_type: 'customer',
                    internal_record_id: targetCustomerId,
                    external_id: rec.external_id,
                    external_reference: rec.name,
                    description: `Customer "${rec.name}" balance differs between TallyPrime (${tallySigned}) and RecoverFlow (${Math.round(rfOutstanding * 100) / 100}).`,
                    expected_value: tallySigned,
                    actual_value: Math.round(rfOutstanding * 100) / 100,
                    status: 'open',
                  });
                }
              }
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: e instanceof Error ? e.message : 'Ledger sync failed',
            });
          }
        }
      } else if (entityType === 'sales_vouchers') {
        for (const rec of records as SalesVoucherPayload[]) {
          processed++;
          try {
            // Resolve customer
            let customerId: string | null = null;
            if (rec.customer_external_id) {
              const { data: custMap } = await supabaseAdmin
                .from('source_mappings')
                .select('internal_record_id')
                .eq('business_id', businessId)
                .eq('connection_id', connectionId)
                .eq('external_company_id', companyId)
                .eq('entity_type', 'customer')
                .eq('external_id', rec.customer_external_id)
                .maybeSingle();
              customerId = custMap?.internal_record_id || null;
            }
            if (!customerId) {
              const { data: custByName } = await supabaseAdmin
                .from('customers')
                .select('id')
                .eq('business_id', businessId)
                .ilike('name', rec.customer_name)
                .limit(1)
                .maybeSingle();
              customerId = custByName?.id || null;
            }

            if (!customerId) {
              await supabaseAdmin.from('reconciliation_issues').insert({
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'invoice',
                external_id: rec.external_id,
                external_reference: rec.invoice_number,
                description: `Sales voucher ${rec.invoice_number} references unknown Tally ledger "${rec.customer_name}".`,
                expected_value: rec.total_amount,
                status: 'open',
              });
              failed++;
              continue;
            }

            const { data: invMap } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'invoice')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            if (invMap) {
              if (invMap.source_hash === rec.source_hash) {
                continue; // Idempotent no-op
              }

              const { data: existingInv } = await supabaseAdmin
                .from('invoices')
                .select('id, total_amount, paid_amount, manually_edited_after_sync')
                .eq('id', invMap.internal_record_id)
                .maybeSingle();

              if (existingInv?.manually_edited_after_sync) {
                await supabaseAdmin.from('reconciliation_issues').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'edited_conflict',
                  entity_type: 'invoice',
                  internal_record_id: existingInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Invoice ${rec.invoice_number} was manually edited in RecoverFlow and also changed in TallyPrime.`,
                  expected_value: rec.total_amount,
                  actual_value: Number(existingInv.total_amount),
                  status: 'open',
                });
                continue;
              }

              if (rec.is_cancelled) {
                if (existingInv && Number(existingInv.paid_amount) > 0) {
                  await supabaseAdmin.from('reconciliation_issues').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'cancelled_voucher',
                    entity_type: 'invoice',
                    internal_record_id: invMap.internal_record_id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Sales voucher ${rec.invoice_number} was cancelled in TallyPrime, but already has payments (${existingInv.paid_amount}) in RecoverFlow. Review required.`,
                    expected_value: 0,
                    actual_value: Number(existingInv.paid_amount),
                    status: 'open',
                  });
                } else {
                  await supabaseAdmin
                    .from('invoices')
                    .update({ tally_cancelled: true, status: 'cancelled', updated_at: new Date().toISOString() })
                    .eq('id', invMap.internal_record_id);

                  await supabaseAdmin.from('reconciliation_issues').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'cancelled_voucher',
                    entity_type: 'invoice',
                    internal_record_id: invMap.internal_record_id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Sales voucher ${rec.invoice_number} was cancelled in TallyPrime.`,
                    status: 'open',
                  });
                }
              } else {
                const effectiveDue = rec.due_date || rec.invoice_date;
                await supabaseAdmin
                  .from('invoices')
                  .update({
                    invoice_date: rec.invoice_date,
                    due_date: effectiveDue,
                    subtotal: rec.subtotal ?? rec.total_amount,
                    discount: rec.discount ?? 0,
                    tax_amount: rec.tax_amount ?? 0,
                    total_amount: rec.total_amount,
                    description: rec.description || 'TallyPrime Sales Voucher',
                    source_hash: rec.source_hash,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', invMap.internal_record_id);

                if (existingInv && Number(existingInv.total_amount) !== rec.total_amount) {
                  await supabaseAdmin.from('reconciliation_issues').insert({
                    business_id: businessId,
                    connection_id: connectionId,
                    sync_log_id: syncLogId,
                    issue_type: 'changed_amount',
                    entity_type: 'invoice',
                    internal_record_id: invMap.internal_record_id,
                    external_id: rec.external_id,
                    external_reference: rec.invoice_number,
                    description: `Invoice ${rec.invoice_number} amount changed in TallyPrime from ${existingInv.total_amount} to ${rec.total_amount}.`,
                    expected_value: rec.total_amount,
                    actual_value: Number(existingInv.total_amount),
                    status: 'open',
                  });
                }
              }

              await supabaseAdmin
                .from('source_mappings')
                .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                .eq('id', invMap.id);

              updated++;
            } else {
              const effectiveDue = rec.due_date || rec.invoice_date;
              const todayStr = new Date().toISOString().split('T')[0];

              const { data: newInv, error: invErr } = await supabaseAdmin
                .from('invoices')
                .insert({
                  business_id: businessId,
                  customer_id: customerId,
                  invoice_number: rec.invoice_number,
                  invoice_date: rec.invoice_date,
                  due_date: effectiveDue,
                  description: rec.description || 'TallyPrime Sales Voucher',
                  subtotal: rec.subtotal ?? rec.total_amount,
                  discount: rec.discount ?? 0,
                  tax_amount: rec.tax_amount ?? 0,
                  total_amount: rec.total_amount,
                  paid_amount: 0,
                  status: rec.is_cancelled ? 'cancelled' : effectiveDue < todayStr ? 'overdue' : 'unpaid',
                  source: 'tally',
                  external_id: rec.external_id,
                  source_hash: rec.source_hash,
                  tally_cancelled: !!rec.is_cancelled,
                })
                .select('id')
                .single();

              if (invErr || !newInv) throw invErr || new Error('Insert invoice failed');

              await supabaseAdmin.from('source_mappings').insert({
                business_id: businessId,
                connection_id: connectionId,
                entity_type: 'invoice',
                external_company_id: companyId,
                external_id: rec.external_id,
                external_reference: rec.invoice_number,
                internal_record_id: newInv.id,
                source_hash: rec.source_hash,
              });

              if (!rec.due_date) {
                await supabaseAdmin.from('reconciliation_issues').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'missing_bill_details',
                  entity_type: 'invoice',
                  internal_record_id: newInv.id,
                  external_id: rec.external_id,
                  external_reference: rec.invoice_number,
                  description: `Voucher ${rec.invoice_number} did not specify a bill due date in Tally; defaulted to voucher date for review.`,
                  status: 'open',
                });
              }

              created++;
            }
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: e instanceof Error ? e.message : 'Sales voucher sync failed',
            });
          }
        }
      } else if (entityType === 'receipt_vouchers') {
        for (const rec of records as ReceiptVoucherPayload[]) {
          processed++;
          try {
            const { data: payMap } = await supabaseAdmin
              .from('source_mappings')
              .select('id, internal_record_id, source_hash')
              .eq('business_id', businessId)
              .eq('connection_id', connectionId)
              .eq('external_company_id', companyId)
              .eq('entity_type', 'payment')
              .eq('external_id', rec.external_id)
              .maybeSingle();

            if (payMap) {
              if (rec.is_cancelled && payMap.source_hash !== rec.source_hash) {
                await supabaseAdmin.from('reconciliation_issues').insert({
                  business_id: businessId,
                  connection_id: connectionId,
                  sync_log_id: syncLogId,
                  issue_type: 'cancelled_voucher',
                  entity_type: 'payment',
                  internal_record_id: payMap.internal_record_id,
                  external_id: rec.external_id,
                  external_reference: rec.voucher_number,
                  description: `Receipt voucher ${rec.voucher_number} was cancelled in TallyPrime. Review and reverse payment in RecoverFlow if needed.`,
                  expected_value: 0,
                  actual_value: rec.amount,
                  status: 'open',
                });
                await supabaseAdmin
                  .from('source_mappings')
                  .update({ source_hash: rec.source_hash, last_synced_at: new Date().toISOString() })
                  .eq('id', payMap.id);
                updated++;
              }
              continue; // Already synced idempotently
            }

            if (rec.is_cancelled) {
              continue; // Never import a new cancelled receipt as a live payment
            }

            const { data: custByName } = await supabaseAdmin
              .from('customers')
              .select('id')
              .eq('business_id', businessId)
              .ilike('name', rec.customer_name)
              .limit(1)
              .maybeSingle();

            if (!custByName) {
              await supabaseAdmin.from('reconciliation_issues').insert({
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: 'unmatched_ledger',
                entity_type: 'payment',
                external_id: rec.external_id,
                external_reference: rec.voucher_number,
                description: `Receipt ${rec.voucher_number} references unknown Tally ledger "${rec.customer_name}".`,
                expected_value: rec.amount,
                status: 'open',
              });
              failed++;
              continue;
            }

            const resolvedAllocations: Array<{ invoice_id: string; amount: number; external_allocation_id?: string | null }> = [];
            let remainingToAllocate = rec.amount;
            let skippedAllocationsCount = 0;

            for (const alloc of rec.allocations || []) {
              if (!alloc.invoice_number) continue;
              const { data: invRow } = await supabaseAdmin
                .from('invoices')
                .select('id, total_amount, paid_amount')
                .eq('business_id', businessId)
                .eq('customer_id', custByName.id)
                .ilike('invoice_number', alloc.invoice_number)
                .neq('status', 'cancelled')
                .maybeSingle();

              if (invRow) {
                const rem = Math.round((Number(invRow.total_amount) - Number(invRow.paid_amount)) * 100) / 100;
                if (alloc.amount > 0 && alloc.amount <= rem && alloc.amount <= remainingToAllocate) {
                  resolvedAllocations.push({
                    invoice_id: invRow.id,
                    amount: alloc.amount,
                    external_allocation_id: alloc.external_allocation_id || null,
                  });
                  remainingToAllocate = Math.round((remainingToAllocate - alloc.amount) * 100) / 100;
                } else {
                  skippedAllocationsCount++;
                }
              } else {
                skippedAllocationsCount++;
              }
            }

            const { data: paymentId, error: payErr } = await supabaseAdmin.rpc(
              'record_payment_with_allocations',
              {
                p_business_id: businessId,
                p_customer_id: custByName.id,
                p_amount: rec.amount,
                p_payment_date: rec.payment_date,
                p_payment_method: rec.payment_method || 'Bank Transfer',
                p_transaction_reference: rec.transaction_reference || rec.voucher_number,
                p_notes: rec.notes || `Tally Receipt ${rec.voucher_number}`,
                p_source: 'tally',
                p_external_id: rec.external_id,
                p_import_batch_id: null,
                p_source_hash: rec.source_hash,
                p_allocations: resolvedAllocations,
              }
            );

            if (payErr || !paymentId) throw payErr || new Error('Payment RPC failed');

            await supabaseAdmin.from('source_mappings').insert({
              business_id: businessId,
              connection_id: connectionId,
              entity_type: 'payment',
              external_company_id: companyId,
              external_id: rec.external_id,
              external_reference: rec.voucher_number,
              internal_record_id: paymentId,
              source_hash: rec.source_hash,
            });

            if (resolvedAllocations.length === 0 || remainingToAllocate > 0 || skippedAllocationsCount > 0) {
              await supabaseAdmin.from('reconciliation_issues').insert({
                business_id: businessId,
                connection_id: connectionId,
                sync_log_id: syncLogId,
                issue_type: resolvedAllocations.length === 0 ? 'unallocated_receipt' : 'missing_bill_details',
                entity_type: 'payment',
                internal_record_id: paymentId,
                external_id: rec.external_id,
                external_reference: rec.voucher_number,
                description:
                  resolvedAllocations.length === 0
                    ? `Tally receipt ${rec.voucher_number} (${rec.amount}) had no matching bill-wise invoice reference and was recorded as unallocated.`
                    : `Tally receipt ${rec.voucher_number} has ${remainingToAllocate} unallocated or ${skippedAllocationsCount} unmatched bill reference(s).`,
                expected_value: rec.amount,
                actual_value: remainingToAllocate,
                status: 'open',
              });
            }

            created++;
          } catch (e) {
            failed++;
            errors.push({
              external_id: rec.external_id,
              message: e instanceof Error ? e.message : 'Receipt voucher sync failed',
            });
          }
        }
      }

      if (syncLogId) {
        const { data: existingLog } = await supabaseAdmin
          .from('sync_logs')
          .select('records_processed, records_created, records_updated, records_failed, error_details')
          .eq('id', syncLogId)
          .single();

        if (existingLog) {
          const prevErrs = Array.isArray(existingLog.error_details) ? existingLog.error_details : [];
          await supabaseAdmin
            .from('sync_logs')
            .update({
              records_processed: Number(existingLog.records_processed || 0) + processed,
              records_created: Number(existingLog.records_created || 0) + created,
              records_updated: Number(existingLog.records_updated || 0) + updated,
              records_failed: Number(existingLog.records_failed || 0) + failed,
              error_details: [...prevErrs, ...errors].slice(0, 200),
            })
            .eq('id', syncLogId);
        }
      }

      if (body?.checkpoint && failed === 0) {
        await supabaseAdmin.from('sync_checkpoints').upsert(
          {
            business_id: businessId,
            connection_id: connectionId,
            entity_type: entityType,
            last_successful_checkpoint: String(body.checkpoint),
            last_successful_run_id: syncLogId,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'business_id,connection_id,entity_type' }
        );
      }

      return jsonResponse({ ok: true, processed, created, updated, failed, errors });
    }

    if (action === 'complete_run') {
      const syncLogId = String(body?.sync_log_id || '');
      const status = String(body?.status || 'completed');
      const errorMessage = body?.error_message ? String(body.error_message) : null;

      if (syncLogId) {
        await supabaseAdmin
          .from('sync_logs')
          .update({
            status,
            completed_at: new Date().toISOString(),
          })
          .eq('id', syncLogId)
          .eq('business_id', businessId);
      }

      const { count: openIssuesCount } = await supabaseAdmin
        .from('reconciliation_issues')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', businessId)
        .eq('status', 'open');

      const nextConnStatus =
        status === 'failed'
          ? 'sync_failed'
          : (openIssuesCount || 0) > 0
            ? 'reconciliation_required'
            : 'connected';

      const connUpdate: Record<string, unknown> = {
        status: nextConnStatus,
        last_error: errorMessage,
        updated_at: new Date().toISOString(),
      };
      if (status !== 'failed') {
        connUpdate.last_sync_at = new Date().toISOString();
      }

      await supabaseAdmin
        .from('integration_connections')
        .update(connUpdate)
        .eq('id', connectionId);

      return jsonResponse({ ok: true, connection_status: nextConnStatus });
    }

    return jsonResponse({ error: `Unsupported action: ${action}` }, 400);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected sync error';
    return jsonResponse({ error: msg }, 500);
  }
});
