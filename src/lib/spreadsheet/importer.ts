import { supabase } from '@/integrations/supabase/client';
import { DuplicateStrategy, ImportFileType, ImportSource } from '@/types/database';
import { SupportedImportType } from './mappers';
import { ValidatedRow } from './validator';
import { exportSheetsToFile, ExportFormat } from './exporter';

export interface ImportExecutionParams {
  businessId: string;
  userId?: string | null;
  fileName: string;
  worksheetName?: string;
  source: ImportSource;
  fileType: ImportFileType;
  importType: SupportedImportType;
  duplicateStrategy: DuplicateStrategy;
  validatedRows: ValidatedRow[];
}

export interface ImportErrorDetail {
  rowNumber: number;
  reference?: string;
  message: string;
}

export interface ImportExecutionResult {
  batchId: string | null;
  totalRecords: number;
  successfulCount: number;
  failedCount: number;
  skippedCount: number;
  duplicateCount: number;
  errors: ImportErrorDetail[];
  failedRawRows: Record<string, unknown>[];
  migrationWarning?: string;
}

function getSourceTag(source: ImportSource): string {
  if (source === 'tally_file') return 'tally';
  return source;
}

function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === 'PGRST204' ||
    e.code === '42P01' ||
    e.code === '42703' ||
    e.code === 'PGRST202' ||
    (typeof e.message === 'string' &&
      (e.message.includes('Could not find') || e.message.includes('does not exist')))
  );
}

export async function executeValidatedImport(
  params: ImportExecutionParams
): Promise<ImportExecutionResult> {
  const {
    businessId,
    userId,
    fileName,
    worksheetName,
    source,
    fileType,
    importType,
    duplicateStrategy,
    validatedRows,
  } = params;

  const todayStr = new Date().toISOString().split('T')[0];
  const sourceTag = getSourceTag(source);

  let batchId: string | null = null;
  let migrationWarning: string | undefined;

  // 1. Create import_batches audit record (if migration applied)
  try {
    const { data: batchData, error: batchErr } = await supabase
      .from('import_batches')
      .insert({
        business_id: businessId,
        user_id: userId || null,
        file_name: fileName,
        worksheet_name: worksheetName || null,
        source,
        file_type: fileType,
        import_type: importType,
        duplicate_strategy: duplicateStrategy,
        total_records: validatedRows.length,
        status: 'processing',
      })
      .select('id')
      .single();

    if (!batchErr && batchData) {
      batchId = batchData.id;
    } else if (batchErr && isMissingSchemaError(batchErr)) {
      migrationWarning =
        'Import history / extended tables are not yet applied in Supabase. Run the migration in supabase/migrations/20261215000001_data_portability_and_tally.sql for full batch logging and opening/unallocated balance support.';
    }
  } catch {
    // Non-blocking for core customer/invoice imports
  }

  let successfulCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let duplicateCount = 0;
  const errors: ImportErrorDetail[] = [];
  const failedRawRows: Record<string, unknown>[] = [];

  type PendingInsertItem = {
    row: ValidatedRow;
    extended: Record<string, unknown>;
    core: Record<string, unknown>;
    reference: string;
  };
  const pendingBulkInserts: PendingInsertItem[] = [];

  const flushBulkInserts = async (tableName: 'customers' | 'invoices') => {
    const CHUNK_SIZE = 100;
    for (let i = 0; i < pendingBulkInserts.length; i += CHUNK_SIZE) {
      const chunk = pendingBulkInserts.slice(i, i + CHUNK_SIZE);
      const { error } = await supabase.from(tableName).insert(chunk.map((c) => c.extended));
      if (!error) {
        successfulCount += chunk.length;
        continue;
      }

      if (isMissingSchemaError(error)) {
        const { error: coreChunkErr } = await supabase.from(tableName).insert(chunk.map((c) => c.core));
        if (!coreChunkErr) {
          successfulCount += chunk.length;
          continue;
        }
      }

      // Chunk failed (e.g. single bad row constraint): fall back row-by-row so good rows still succeed
      for (const item of chunk) {
        try {
          const { error: rowErr } = await supabase.from(tableName).insert(item.extended);
          if (rowErr) {
            if (isMissingSchemaError(rowErr)) {
              const { error: fallbackErr } = await supabase.from(tableName).insert(item.core);
              if (fallbackErr) throw fallbackErr;
            } else {
              throw rowErr;
            }
          }
          successfulCount++;
        } catch (rowEx: unknown) {
          failedCount++;
          errors.push({
            rowNumber: item.row.rowNumber,
            reference: item.reference,
            message: rowEx instanceof Error ? rowEx.message : 'Database write error',
          });
          failedRawRows.push(item.row.rawRow);
        }
      }
    }
  };

  for (const row of validatedRows) {
    if (row.status === 'invalid' || !row.normalized) {
      failedCount++;
      errors.push({
        rowNumber: row.rowNumber,
        message: row.errors.join('; ') || 'Validation failed',
      });
      failedRawRows.push(row.rawRow);
      continue;
    }

    if (row.status === 'duplicate') {
      duplicateCount++;
      if (duplicateStrategy === 'skip') {
        skippedCount++;
        continue;
      }
      if (duplicateStrategy === 'create_new' && importType === 'invoices') {
        // Never violate unique invoice numbers in the same business
        failedCount++;
        errors.push({
          rowNumber: row.rowNumber,
          reference: String(row.normalized.invoice_number || ''),
          message: 'Duplicate invoice numbers cannot be created twice in the same business',
        });
        failedRawRows.push(row.rawRow);
        continue;
      }
    }

    const norm = row.normalized;

    try {
      if (importType === 'customers') {
        const corePayload = {
          business_id: businessId,
          name: norm.name as string,
          company_name: (norm.company_name as string | null) ?? null,
          phone: norm.phone as string,
          email: (norm.email as string | null) ?? null,
          billing_address: (norm.billing_address as string | null) ?? null,
          gstin: (norm.gstin as string | null) ?? null,
          credit_limit: Number(norm.credit_limit || 0),
          payment_terms_days: Number(norm.payment_terms_days || 30),
          notes: (norm.notes as string | null) ?? null,
        };

        if (row.status === 'duplicate' && duplicateStrategy === 'update' && row.duplicateOfId) {
          const { error } = await supabase
            .from('customers')
            .update({
              ...corePayload,
              updated_at: new Date().toISOString(),
            })
            .eq('id', row.duplicateOfId)
            .eq('business_id', businessId);
          if (error) throw error;
          successfulCount++;
        } else {
          const extendedPayload = {
            ...corePayload,
            source: sourceTag,
            external_id: (norm.external_id as string | null) ?? null,
            import_batch_id: batchId,
          };
          pendingBulkInserts.push({
            row,
            extended: extendedPayload,
            core: corePayload,
            reference: String(norm.name || ''),
          });
        }
      } else if (importType === 'invoices') {
        const invDate = norm.invoice_date as string;
        const dueDate = norm.due_date as string;
        const invCore = {
          business_id: businessId,
          customer_id: norm.customer_id as string,
          invoice_number: norm.invoice_number as string,
          invoice_date: invDate,
          due_date: dueDate,
          description: (norm.description as string | null) ?? 'Imported invoice',
          subtotal: Number(norm.subtotal || 0),
          discount: Number(norm.discount || 0),
          tax_amount: Number(norm.tax_amount || 0),
          total_amount: Number(norm.total_amount || 0),
          notes: (norm.notes as string | null) ?? null,
        };

        if (row.status === 'duplicate' && duplicateStrategy === 'update' && row.duplicateOfId) {
          const { data: existingInv, error: fetchInvErr } = await supabase
            .from('invoices')
            .select('paid_amount')
            .eq('id', row.duplicateOfId)
            .eq('business_id', businessId)
            .single();
          if (fetchInvErr) throw fetchInvErr;

          const existingPaid = Number(existingInv?.paid_amount || 0);
          if (invCore.total_amount < existingPaid) {
            throw new Error(
              `Cannot update ${invCore.invoice_number} total (${invCore.total_amount}) below already paid amount (${existingPaid})`
            );
          }

          const nextStatus =
            existingPaid >= invCore.total_amount
              ? 'paid'
              : dueDate < todayStr
                ? 'overdue'
                : existingPaid > 0
                  ? 'partially_paid'
                  : 'unpaid';

          const { error } = await supabase
            .from('invoices')
            .update({
              ...invCore,
              status: nextStatus,
              updated_at: new Date().toISOString(),
            })
            .eq('id', row.duplicateOfId)
            .eq('business_id', businessId);
          if (error) throw error;
          successfulCount++;
        } else {
          const coreInsert = {
            ...invCore,
            paid_amount: 0,
            status: dueDate < todayStr ? 'overdue' : 'unpaid',
          };
          const extendedInsert = {
            ...coreInsert,
            source: sourceTag,
            external_id: (norm.external_id as string | null) ?? null,
            import_batch_id: batchId,
          };
          pendingBulkInserts.push({
            row,
            extended: extendedInsert,
            core: coreInsert,
            reference: String(norm.invoice_number || ''),
          });
        }
      } else if (importType === 'payments') {
        if (norm.invoice_id) {
          // Reuse existing atomic payment recording RPC
          const { error } = await supabase.rpc('record_invoice_payment', {
            p_invoice_id: norm.invoice_id as string,
            p_amount: Number(norm.amount),
            p_payment_date: norm.payment_date as string,
            p_payment_method: norm.payment_method as string,
            p_transaction_reference: (norm.transaction_reference as string | null) ?? null,
            p_notes: (norm.notes as string | null) ?? null,
          });
          if (error) throw error;
        } else {
          // Unallocated receipt via transactional RPC (never invents an invoice)
          const { error } = await supabase.rpc('record_payment_with_allocations', {
            p_business_id: businessId,
            p_customer_id: norm.customer_id as string,
            p_amount: Number(norm.amount),
            p_payment_date: norm.payment_date as string,
            p_payment_method: norm.payment_method as string,
            p_transaction_reference: (norm.transaction_reference as string | null) ?? null,
            p_notes: (norm.notes as string | null) ?? 'Unallocated receipt',
            p_source: sourceTag,
            p_external_id: (norm.external_id as string | null) ?? null,
            p_import_batch_id: batchId,
            p_source_hash: null,
            p_allocations: [],
          });
          if (error) {
            if (isMissingSchemaError(error)) {
              throw new Error(
                'Unallocated receipts require applying migration 20261215000001_data_portability_and_tally.sql to Supabase.'
              );
            }
            throw error;
          }
        }
        successfulCount++;
      } else if (importType === 'opening_balances') {
        const payload = {
          business_id: businessId,
          customer_id: norm.customer_id as string,
          effective_date: norm.effective_date as string,
          direction: norm.direction as 'debit' | 'credit',
          amount: Number(norm.amount),
          description: (norm.description as string | null) ?? 'Imported opening balance',
          source: sourceTag,
          import_batch_id: batchId,
        };

        if (row.status === 'duplicate' && duplicateStrategy === 'update' && row.duplicateOfId) {
          const { error } = await supabase
            .from('customer_opening_balances')
            .update({
              direction: payload.direction,
              amount: payload.amount,
              description: payload.description,
              updated_at: new Date().toISOString(),
            })
            .eq('id', row.duplicateOfId)
            .eq('business_id', businessId);
          if (error) throw error;
        } else {
          const { error } = await supabase.from('customer_opening_balances').insert(payload);
          if (error) {
            if (isMissingSchemaError(error)) {
              throw new Error(
                'Opening balances require applying migration 20261215000001_data_portability_and_tally.sql to Supabase.'
              );
            }
            throw error;
          }
        }
        successfulCount++;
      } else if (importType === 'outstanding_balances') {
        const { error } = await supabase
          .from('customers')
          .update({
            unreconciled_outstanding: Number(norm.unreconciled_outstanding),
            unreconciled_as_of: norm.unreconciled_as_of as string,
            is_unreconciled: true,
            updated_at: new Date().toISOString(),
          })
          .eq('id', norm.customer_id as string)
          .eq('business_id', businessId);

        if (error) {
          if (isMissingSchemaError(error)) {
            throw new Error(
              'Unreconciled outstanding balance tracking requires applying migration 20261215000001_data_portability_and_tally.sql to Supabase.'
            );
          }
          throw error;
        }
        successfulCount++;
      }
    } catch (err: unknown) {
      failedCount++;
      const msg = err instanceof Error ? err.message : 'Database write error';
      errors.push({
        rowNumber: row.rowNumber,
        reference: String(norm.invoice_number || norm.name || norm.customer_name || ''),
        message: msg,
      });
      failedRawRows.push(row.rawRow);
    }
  }

  if (pendingBulkInserts.length > 0 && (importType === 'customers' || importType === 'invoices')) {
    await flushBulkInserts(importType);
  }

  // Finalize import batch log
  if (batchId) {
    const finalStatus =
      failedCount === 0 ? 'completed' : successfulCount > 0 ? 'partial' : 'failed';

    await supabase
      .from('import_batches')
      .update({
        successful_records: successfulCount,
        failed_records: failedCount,
        skipped_records: skippedCount,
        duplicate_records: duplicateCount,
        status: finalStatus,
        error_report: errors.slice(0, 200),
        completed_at: new Date().toISOString(),
      })
      .eq('id', batchId);
  }

  return {
    batchId,
    totalRecords: validatedRows.length,
    successfulCount,
    failedCount,
    skippedCount,
    duplicateCount,
    errors,
    failedRawRows,
    migrationWarning,
  };
}

export function downloadErrorReport(errors: ImportErrorDetail[], fmt: ExportFormat = 'xlsx') {
  const rows = errors.map((e) => ({
    'Row Number': e.rowNumber,
    Reference: e.reference || '-',
    'Error Details': e.message,
  }));

  exportSheetsToFile(
    [{ name: 'Import Errors', rows }],
    'recoverflow_import_errors',
    fmt
  );
}
