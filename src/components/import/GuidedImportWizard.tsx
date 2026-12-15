import React, { useState, useMemo, useEffect } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import {
  Customer,
  CustomerOpeningBalance,
  DuplicateStrategy,
  ImportSource,
  Invoice,
  Payment,
} from '@/types/database';
import {
  ParsedSpreadsheet,
  parseSpreadsheetFile,
  stringifyCell,
} from '@/lib/spreadsheet/parsers';
import {
  autoMapColumns,
  IMPORT_FIELD_DEFINITIONS,
  SupportedImportType,
} from '@/lib/spreadsheet/mappers';
import {
  validateImportRows,
  ValidationSummary,
} from '@/lib/spreadsheet/validator';
import {
  downloadErrorReport,
  executeValidatedImport,
  ImportExecutionResult,
} from '@/lib/spreadsheet/importer';
import { downloadImportTemplate } from '@/lib/spreadsheet/templates';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { toast } from 'sonner';
import {
  UploadCloud,
  FileSpreadsheet,
  ArrowRight,
  ArrowLeft,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Download,
  RefreshCw,
  Table2,
  Sparkles,
  CopyCheck,
  ShieldCheck,
} from 'lucide-react';

export interface GuidedImportWizardProps {
  defaultImportType?: SupportedImportType;
  defaultSource?: 'excel' | 'tally_file';
  compact?: boolean;
  onComplete?: () => void;
}

type WizardStep = 1 | 2 | 3 | 4 | 5 | 6 | 7;

const STEP_LABELS: Array<{ step: WizardStep; title: string }> = [
  { step: 1, title: 'Upload' },
  { step: 2, title: 'Preview' },
  { step: 3, title: 'Map Columns' },
  { step: 4, title: 'Validate' },
  { step: 5, title: 'Duplicates' },
  { step: 6, title: 'Confirm' },
  { step: 7, title: 'Results' },
];

const IMPORT_TYPE_META: Record<SupportedImportType, { label: string; hint: string }> = {
  customers: {
    label: 'Customers',
    hint: 'Party master, phone, GSTIN, credit limits & payment terms',
  },
  invoices: {
    label: 'Invoices',
    hint: 'Sales bills linked to existing customers with GST & due dates',
  },
  payments: {
    label: 'Payments / Receipts',
    hint: 'Invoice settlements, partial payments & unallocated receipts',
  },
  opening_balances: {
    label: 'Opening Balances',
    hint: 'Customer brought-forward debit/credit balances (distinct from invoices)',
  },
  outstanding_balances: {
    label: 'Customer Outstanding',
    hint: 'Customer-level closing balances marked as unreconciled',
  },
};

const NONE_VALUE = '__none__';

export const GuidedImportWizard: React.FC<GuidedImportWizardProps> = ({
  defaultImportType = 'customers',
  defaultSource = 'excel',
  compact = false,
  onComplete,
}) => {
  const { currentBusiness, user } = useAuth();

  const [step, setStep] = useState<WizardStep>(1);
  const [sourceMode, setSourceMode] = useState<'excel' | 'tally_file'>(defaultSource);
  const [importType, setImportType] = useState<SupportedImportType>(defaultImportType);
  const [isDragging, setIsDragging] = useState(false);

  const [spreadsheet, setSpreadsheet] = useState<ParsedSpreadsheet | null>(null);
  const [activeSheetName, setActiveSheetName] = useState<string>('');
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [deriveDueDateFromTerms, setDeriveDueDateFromTerms] = useState<boolean>(false);

  // Override rows for "Retry failed rows" without re-importing succeeded ones
  const [retryRowsOverride, setRetryRowsOverride] = useState<Record<string, unknown>[] | null>(null);

  const [loadingContext, setLoadingContext] = useState(false);
  const [validationSummary, setValidationSummary] = useState<ValidationSummary | null>(null);
  const [duplicateStrategy, setDuplicateStrategy] = useState<DuplicateStrategy>('skip');
  const [executing, setExecuting] = useState(false);
  const [importResult, setImportResult] = useState<ImportExecutionResult | null>(null);

  useEffect(() => {
    setImportType(defaultImportType);
  }, [defaultImportType]);

  useEffect(() => {
    setSourceMode(defaultSource);
  }, [defaultSource]);

  const activeWorksheet = useMemo(() => {
    if (!spreadsheet || !activeSheetName) return null;
    return spreadsheet.sheets[activeSheetName] || null;
  }, [spreadsheet, activeSheetName]);

  const effectiveRows = useMemo(() => {
    if (retryRowsOverride) return retryRowsOverride;
    return activeWorksheet?.rows || [];
  }, [retryRowsOverride, activeWorksheet]);

  const effectiveSource: ImportSource = useMemo(() => {
    if (sourceMode === 'tally_file') return 'tally_file';
    return spreadsheet?.fileType === 'csv' ? 'csv' : 'excel';
  }, [sourceMode, spreadsheet]);

  const resetWizard = () => {
    setStep(1);
    setSpreadsheet(null);
    setActiveSheetName('');
    setMapping({});
    setValidationSummary(null);
    setImportResult(null);
    setRetryRowsOverride(null);
    setDuplicateStrategy('skip');
  };

  const processFile = async (file: File) => {
    try {
      const parsed = await parseSpreadsheetFile(file);
      const sheet = parsed.sheets[parsed.activeSheet];
      if (!sheet || sheet.rows.length === 0) {
        toast.error('The uploaded file has no data rows.');
        return;
      }

      setSpreadsheet(parsed);
      setActiveSheetName(parsed.activeSheet);
      setRetryRowsOverride(null);
      setImportResult(null);
      setValidationSummary(null);

      if (sheet.detectedTallyHeader && sourceMode !== 'tally_file') {
        setSourceMode('tally_file');
      }

      setMapping(autoMapColumns(sheet.headers, importType));
      setStep(2);
      toast.success(`Loaded ${sheet.rows.length} rows from "${file.name}"`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to read file';
      toast.error(msg);
    }
  };

  const handleSheetChange = (sheetName: string) => {
    if (!spreadsheet) return;
    setActiveSheetName(sheetName);
    const ws = spreadsheet.sheets[sheetName];
    if (ws) {
      setMapping(autoMapColumns(ws.headers, importType));
      setValidationSummary(null);
      setRetryRowsOverride(null);
    }
  };

  const handleImportTypeChange = (nextType: SupportedImportType) => {
    setImportType(nextType);
    if (activeWorksheet) {
      setMapping(autoMapColumns(activeWorksheet.headers, nextType));
    }
    setValidationSummary(null);
  };

  const runValidation = async () => {
    if (!currentBusiness || !activeWorksheet) return;

    // Check required column mappings before proceeding
    const fields = IMPORT_FIELD_DEFINITIONS[importType];
    const missingRequired = fields.filter((f) => f.required && !mapping[f.key]);
    if (missingRequired.length > 0) {
      toast.error(`Please map required column(s): ${missingRequired.map((f) => f.label).join(', ')}`);
      return;
    }

    if (
      importType !== 'customers' &&
      !mapping.customer_name &&
      !mapping.customer_phone &&
      !mapping.customer_gstin
    ) {
      toast.error('Map at least one customer identifier (Customer Name, Phone, or GSTIN).');
      return;
    }

    setLoadingContext(true);
    try {
      const [custRes, invRes, payRes, opRes] = await Promise.all([
        supabase.from('customers').select('*').eq('business_id', currentBusiness.id),
        supabase.from('invoices').select('*').eq('business_id', currentBusiness.id),
        supabase.from('payments').select('*').eq('business_id', currentBusiness.id),
        supabase.from('customer_opening_balances').select('*').eq('business_id', currentBusiness.id),
      ]);

      const summary = validateImportRows(
        effectiveRows,
        importType,
        mapping,
        {
          existingCustomers: (custRes.data || []) as Customer[],
          existingInvoices: (invRes.data || []) as Invoice[],
          existingPayments: (payRes.data || []) as Payment[],
          existingOpeningBalances: (opRes.error ? [] : opRes.data || []) as CustomerOpeningBalance[],
          deriveDueDateFromTerms,
        },
        activeWorksheet.headerRowIndex
      );

      setValidationSummary(summary);
      setStep(4);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Validation failed';
      toast.error(msg);
    } finally {
      setLoadingContext(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!currentBusiness || !validationSummary || !spreadsheet || !activeWorksheet) return;
    setExecuting(true);
    try {
      const result = await executeValidatedImport({
        businessId: currentBusiness.id,
        userId: user?.id,
        fileName: spreadsheet.fileName,
        worksheetName: activeWorksheet.name,
        source: effectiveSource,
        fileType: spreadsheet.fileType,
        importType,
        duplicateStrategy,
        validatedRows: validationSummary.rows,
      });

      setImportResult(result);
      setStep(7);

      if (result.migrationWarning) {
        toast.warning(result.migrationWarning);
      }

      if (result.successfulCount > 0) {
        toast.success(`Imported ${result.successfulCount} record(s) successfully!`);
        onComplete?.();
      } else if (result.failedCount > 0) {
        toast.error(`Import completed with ${result.failedCount} failed record(s).`);
      } else {
        toast.info('No new records were imported.');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Import execution failed';
      toast.error(msg);
    } finally {
      setExecuting(false);
    }
  };

  const handleRetryFailed = () => {
    if (!importResult || importResult.failedRawRows.length === 0) return;
    setRetryRowsOverride(importResult.failedRawRows);
    setImportResult(null);
    setValidationSummary(null);
    setStep(3);
    toast.info(`Loaded ${importResult.failedRawRows.length} failed row(s) for correction and retry.`);
  };

  const commitStats = useMemo(() => {
    if (!validationSummary) return { toImport: 0, toSkip: 0 };
    const { validCount, duplicateCount, invalidCount } = validationSummary;
    let toImport = validCount;
    let toSkip = invalidCount;

    if (duplicateStrategy === 'skip') {
      toSkip += duplicateCount;
    } else if (duplicateStrategy === 'update') {
      toImport += duplicateCount;
    } else if (duplicateStrategy === 'create_new') {
      if (importType === 'invoices') {
        toSkip += duplicateCount;
      } else {
        toImport += duplicateCount;
      }
    }
    return { toImport, toSkip };
  }, [validationSummary, duplicateStrategy, importType]);

  return (
    <div className="space-y-5">
      {/* Step Progress Indicator */}
      <div className="flex flex-wrap items-center gap-1.5 bg-slate-50 p-2 rounded-xl border border-slate-200/80">
        {STEP_LABELS.map((item) => {
          const isCurrent = step === item.step;
          const isDone = step > item.step;
          return (
            <div
              key={item.step}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors ${
                isCurrent
                  ? 'bg-blue-600 text-white font-semibold shadow-xs'
                  : isDone
                    ? 'bg-emerald-50 text-emerald-700'
                    : 'text-slate-400'
              }`}
            >
              <span className="font-mono">{item.step}.</span>
              <span>{item.title}</span>
            </div>
          );
        })}
      </div>

      {/* STEP 1: Upload & Configuration */}
      {step === 1 && (
        <div className="space-y-4">
          {/* Source & Record Type Selection */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-slate-700">Data Source</Label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSourceMode('excel')}
                  className={`p-2.5 rounded-xl border text-left text-xs transition-all ${
                    sourceMode === 'excel'
                      ? 'border-blue-600 bg-blue-50/70 text-blue-900 font-semibold'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <div className="font-semibold">Excel / CSV</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">.xlsx, .xls, or .csv</div>
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode('tally_file')}
                  className={`p-2.5 rounded-xl border text-left text-xs transition-all ${
                    sourceMode === 'tally_file'
                      ? 'border-blue-600 bg-blue-50/70 text-blue-900 font-semibold'
                      : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <div className="font-semibold">TallyPrime Export</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Ledgers, Vouchers, Bills</div>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-semibold text-slate-700">Record Type to Import</Label>
              <Select
                value={importType}
                onValueChange={(val) => handleImportTypeChange(val as SupportedImportType)}
              >
                <SelectTrigger className="h-10 text-xs rounded-xl bg-white">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(IMPORT_TYPE_META) as SupportedImportType[]).map((key) => (
                    <SelectItem key={key} value={key} className="text-xs">
                      <span className="font-semibold">{IMPORT_TYPE_META[key].label}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-slate-500">{IMPORT_TYPE_META[importType].hint}</p>
            </div>
          </div>

          {/* Template Downloads */}
          <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-slate-50 rounded-xl border border-slate-200/80 text-xs">
            <span className="text-slate-600 font-medium">
              Need a ready-to-fill template for <strong>{IMPORT_TYPE_META[importType].label}</strong>?
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => downloadImportTemplate(importType, 'xlsx')}
                className="h-7 px-2.5 text-[11px] bg-white border-emerald-200 text-emerald-700 hover:bg-emerald-50 gap-1"
              >
                <Download className="w-3 h-3" />
                Excel Template (.xlsx)
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => downloadImportTemplate(importType, 'csv')}
                className="h-7 px-2.5 text-[11px] bg-white border-slate-200 text-slate-700 hover:bg-slate-100 gap-1"
              >
                <Download className="w-3 h-3" />
                CSV Template
              </Button>
            </div>
          </div>

          {/* Drag & Drop Zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const dropped = e.dataTransfer.files?.[0];
              if (dropped) processFile(dropped);
            }}
            className={`relative border-2 border-dashed rounded-2xl ${
              compact ? 'p-6' : 'p-10'
            } text-center transition-all cursor-pointer ${
              isDragging
                ? 'border-blue-500 bg-blue-50/70'
                : 'border-slate-200 hover:border-blue-400 hover:bg-slate-50/60'
            }`}
          >
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(e) => {
                const selected = e.target.files?.[0];
                if (selected) processFile(selected);
              }}
              className="absolute inset-0 opacity-0 cursor-pointer"
            />
            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mx-auto mb-3">
              <UploadCloud className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-slate-800">
              Drop your Excel (.xlsx / .xls) or CSV file here, or click to browse
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {sourceMode === 'tally_file'
                ? 'Supports TallyPrime Excel/CSV exports (Sundry Debtors, Sales Register, Receipt Register, Bills Receivable)'
                : 'Supports multi-worksheet Excel workbooks, Indian dates (DD/MM/YYYY), and INR currency formatting'}
            </p>
          </div>
        </div>
      )}

      {/* STEP 2: Preview & Worksheet Selection */}
      {step === 2 && spreadsheet && activeWorksheet && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs">
            <div className="flex items-center gap-2.5">
              <FileSpreadsheet className="w-5 h-5 text-emerald-600 shrink-0" />
              <div>
                <div className="font-semibold text-slate-900">{spreadsheet.fileName}</div>
                <div className="text-[11px] text-slate-500">
                  Worksheet: <strong>{activeWorksheet.name}</strong> • {activeWorksheet.headers.length} columns •{' '}
                  {activeWorksheet.rows.length} rows
                </div>
              </div>
            </div>

            {spreadsheet.sheetNames.length > 1 && (
              <div className="flex items-center gap-2">
                <Label className="text-[11px] text-slate-600 whitespace-nowrap">Worksheet:</Label>
                <Select value={activeSheetName} onValueChange={handleSheetChange}>
                  <SelectTrigger className="h-8 text-xs w-48 bg-white">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {spreadsheet.sheetNames.map((name) => (
                      <SelectItem key={name} value={name} className="text-xs">
                        {name} ({spreadsheet.sheets[name]?.rows.length || 0})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-72 text-xs">
            <table className="w-full text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                <tr>
                  <th className="py-2 px-3 w-10 text-slate-400">#</th>
                  {activeWorksheet.headers.map((col) => (
                    <th key={col} className="py-2 px-3 whitespace-nowrap">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {activeWorksheet.rows.slice(0, 15).map((row, idx) => (
                  <tr key={idx} className="hover:bg-slate-50">
                    <td className="py-2 px-3 text-slate-400 font-mono">{idx + 1}</td>
                    {activeWorksheet.headers.map((col) => (
                      <td key={col} className="py-2 px-3 whitespace-nowrap text-slate-700 max-w-xs truncate">
                        {stringifyCell(row[col]) || '-'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button variant="outline" size="sm" onClick={resetWizard} className="text-xs gap-1">
              <ArrowLeft className="w-3.5 h-3.5" />
              Choose Another File
            </Button>
            <Button
              size="sm"
              onClick={() => setStep(3)}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1"
            >
              Continue to Column Mapping
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* STEP 3: Column Mapping */}
      {step === 3 && activeWorksheet && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 bg-blue-50/60 border border-blue-200/80 rounded-xl text-xs">
            <div className="flex items-center gap-2 text-blue-900">
              <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
              <span>
                Auto-mapped columns for <strong>{IMPORT_TYPE_META[importType].label}</strong> (
                {effectiveRows.length} rows). Review and adjust any field below.
              </span>
            </div>
            <Select
              value={importType}
              onValueChange={(v) => handleImportTypeChange(v as SupportedImportType)}
            >
              <SelectTrigger className="h-7 text-xs w-44 bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(IMPORT_TYPE_META) as SupportedImportType[]).map((key) => (
                  <SelectItem key={key} value={key} className="text-xs">
                    {IMPORT_TYPE_META[key].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-h-80 overflow-y-auto pr-1">
            {IMPORT_FIELD_DEFINITIONS[importType].map((field) => (
              <div key={field.key} className="p-2.5 rounded-xl border border-slate-200 bg-white space-y-1">
                <div className="flex items-center justify-between">
                  <Label className="text-[11px] font-semibold text-slate-800">
                    {field.label}
                    {field.required && <span className="text-rose-500 ml-1">*</span>}
                  </Label>
                  <span className="text-[10px] uppercase font-mono text-slate-400">
                    {field.dataType}
                  </span>
                </div>
                <Select
                  value={mapping[field.key] || NONE_VALUE}
                  onValueChange={(val) =>
                    setMapping((prev) => {
                      const next = { ...prev };
                      if (val === NONE_VALUE) delete next[field.key];
                      else next[field.key] = val;
                      return next;
                    })
                  }
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="-- Not Mapped --" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE_VALUE} className="text-xs text-slate-400">
                      -- Not Mapped --
                    </SelectItem>
                    {activeWorksheet.headers.map((h) => (
                      <SelectItem key={h} value={h} className="text-xs">
                        {h}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[10px] text-slate-400 truncate">{field.description}</p>
              </div>
            ))}
          </div>

          {importType === 'invoices' && (
            <label className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs cursor-pointer">
              <Checkbox
                checked={deriveDueDateFromTerms}
                onCheckedChange={(c) => setDeriveDueDateFromTerms(!!c)}
              />
              <span className="text-slate-700">
                If Due Date is blank, calculate it from Invoice Date + matched customer&apos;s payment terms
              </span>
            </label>
          )}

          <div className="flex items-center justify-between pt-2">
            <Button variant="outline" size="sm" onClick={() => setStep(2)} className="text-xs gap-1">
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Preview
            </Button>
            <Button
              size="sm"
              onClick={runValidation}
              disabled={loadingContext}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1"
            >
              {loadingContext ? 'Validating against ledger...' : 'Validate Rows'}
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* STEP 4: Validation Results */}
      {step === 4 && validationSummary && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Total Rows</span>
              <span className="text-lg font-bold text-slate-900 block">{validationSummary.totalCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <span className="text-[10px] text-emerald-700 uppercase font-semibold">Valid</span>
              <span className="text-lg font-bold text-emerald-700 block">{validationSummary.validCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
              <span className="text-[10px] text-amber-700 uppercase font-semibold">Duplicates</span>
              <span className="text-lg font-bold text-amber-800 block">{validationSummary.duplicateCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200">
              <span className="text-[10px] text-rose-700 uppercase font-semibold">Invalid</span>
              <span className="text-lg font-bold text-rose-700 block">{validationSummary.invalidCount}</span>
            </div>
          </div>

          <div className="border border-slate-200 rounded-xl overflow-x-auto max-h-64 text-xs">
            <table className="w-full text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500 sticky top-0">
                <tr>
                  <th className="py-2 px-3">Row</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3">Summary / Issues</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {validationSummary.rows.slice(0, 100).map((r) => (
                  <tr key={r.rowNumber} className="hover:bg-slate-50">
                    <td className="py-2 px-3 font-mono text-slate-500">{r.rowNumber}</td>
                    <td className="py-2 px-3">
                      {r.status === 'valid' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                          <CheckCircle2 className="w-3 h-3" /> Valid
                        </span>
                      )}
                      {r.status === 'duplicate' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                          <AlertTriangle className="w-3 h-3" /> Duplicate
                        </span>
                      )}
                      {r.status === 'invalid' && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                          <XCircle className="w-3 h-3" /> Invalid
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-slate-700">
                      {r.errors.length > 0 && (
                        <span className="text-rose-700 font-medium">{r.errors.join(' • ')}</span>
                      )}
                      {r.duplicateReason && (
                        <span className="text-amber-800">{r.duplicateReason}</span>
                      )}
                      {r.errors.length === 0 && !r.duplicateReason && (
                        <span className="text-slate-600">
                          Ready
                          {r.warnings.length > 0 ? ` (${r.warnings.join('; ')})` : ''}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button variant="outline" size="sm" onClick={() => setStep(3)} className="text-xs gap-1">
              <ArrowLeft className="w-3.5 h-3.5" />
              Adjust Mapping
            </Button>
            <Button
              size="sm"
              onClick={() => setStep(validationSummary.duplicateCount > 0 ? 5 : 6)}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1"
            >
              {validationSummary.duplicateCount > 0 ? 'Resolve Duplicates' : 'Review & Confirm'}
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* STEP 5: Duplicate Detection Strategy */}
      {step === 5 && validationSummary && (
        <div className="space-y-4">
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-start gap-2.5">
            <CopyCheck className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <strong>{validationSummary.duplicateCount} duplicate record(s)</strong> were detected against existing records or within this file. Choose how RecoverFlow should handle them:
            </div>
          </div>

          <div className="space-y-2">
            {[
              {
                id: 'skip' as DuplicateStrategy,
                title: 'Skip duplicate records (Recommended)',
                desc: 'Preserves existing RecoverFlow financial records untouched and imports only new valid rows.',
              },
              {
                id: 'update' as DuplicateStrategy,
                title: 'Update existing matched records',
                desc: 'Updates matched customer/invoice/opening balance details with imported values.',
              },
              {
                id: 'create_new' as DuplicateStrategy,
                title: 'Import as new records',
                desc:
                  importType === 'invoices'
                    ? 'Blocked for duplicate invoice numbers to prevent duplicate bill numbers in your workspace.'
                    : 'Creates separate new entries even if phone/reference matches.',
              },
            ].map((opt) => (
              <label
                key={opt.id}
                className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${
                  duplicateStrategy === opt.id
                    ? 'border-blue-600 bg-blue-50/50'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <input
                  type="radio"
                  name="dupStrategy"
                  checked={duplicateStrategy === opt.id}
                  onChange={() => setDuplicateStrategy(opt.id)}
                  className="mt-1"
                />
                <div className="text-xs">
                  <div className="font-semibold text-slate-900">{opt.title}</div>
                  <div className="text-slate-500 mt-0.5">{opt.desc}</div>
                </div>
              </label>
            ))}
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button variant="outline" size="sm" onClick={() => setStep(4)} className="text-xs gap-1">
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Validation
            </Button>
            <Button
              size="sm"
              onClick={() => setStep(6)}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1"
            >
              Continue to Confirmation
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* STEP 6: Explicit Confirmation */}
      {step === 6 && validationSummary && spreadsheet && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3 text-xs">
            <div className="flex items-center gap-2 font-bold text-slate-900 text-sm">
              <ShieldCheck className="w-4 h-4 text-blue-600" />
              Confirm Financial Import Summary
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <span className="text-slate-500 block">File / Source</span>
                <span className="font-semibold text-slate-900 truncate block">{spreadsheet.fileName}</span>
              </div>
              <div>
                <span className="text-slate-500 block">Import Type</span>
                <span className="font-semibold text-slate-900">{IMPORT_TYPE_META[importType].label}</span>
              </div>
              <div>
                <span className="text-slate-500 block">Duplicate Action</span>
                <span className="font-semibold text-slate-900 capitalize">{duplicateStrategy.replace('_', ' ')}</span>
              </div>
              <div>
                <span className="text-slate-500 block">Total Rows</span>
                <span className="font-bold text-slate-900">{validationSummary.totalCount}</span>
              </div>
              <div>
                <span className="text-slate-500 block">Records to Import</span>
                <span className="font-bold text-emerald-700">{commitStats.toImport}</span>
              </div>
              <div>
                <span className="text-slate-500 block">Invalid / Skipped</span>
                <span className="font-bold text-amber-700">{commitStats.toSkip}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setStep(validationSummary.duplicateCount > 0 ? 5 : 4)}
              className="text-xs gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back
            </Button>
            <Button
              size="sm"
              onClick={handleConfirmImport}
              disabled={executing || commitStats.toImport === 0}
              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs gap-1.5"
            >
              <CheckCircle2 className="w-4 h-4" />
              {executing ? 'Committing Records...' : `Confirm & Import ${commitStats.toImport} Records`}
            </Button>
          </div>
        </div>
      )}

      {/* STEP 7: Results & Retry Failed */}
      {step === 7 && importResult && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <span className="text-[10px] text-emerald-700 uppercase font-semibold">Imported</span>
              <span className="text-lg font-bold text-emerald-700 block">{importResult.successfulCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200">
              <span className="text-[10px] text-rose-700 uppercase font-semibold">Failed</span>
              <span className="text-lg font-bold text-rose-700 block">{importResult.failedCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">Skipped</span>
              <span className="text-lg font-bold text-slate-800 block">{importResult.skippedCount}</span>
            </div>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
              <span className="text-[10px] text-amber-700 uppercase font-semibold">Duplicates</span>
              <span className="text-lg font-bold text-amber-800 block">{importResult.duplicateCount}</span>
            </div>
          </div>

          {importResult.migrationWarning && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
              {importResult.migrationWarning}
            </div>
          )}

          {importResult.errors.length > 0 && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-rose-900">
                  Row Error Details ({importResult.errors.length})
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => downloadErrorReport(importResult.errors, 'xlsx')}
                    className="h-7 px-2.5 text-[11px] bg-white border-rose-200 text-rose-700 hover:bg-rose-100 gap-1"
                  >
                    <Download className="w-3 h-3" />
                    Error Report (.xlsx)
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => downloadErrorReport(importResult.errors, 'csv')}
                    className="h-7 px-2.5 text-[11px] bg-white border-rose-200 text-rose-700 hover:bg-rose-100 gap-1"
                  >
                    <Download className="w-3 h-3" />
                    Error CSV
                  </Button>
                </div>
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1 font-mono text-[11px] text-rose-800">
                {importResult.errors.slice(0, 25).map((err, i) => (
                  <div key={i}>
                    Row {err.rowNumber}
                    {err.reference ? ` (${err.reference})` : ''}: {err.message}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={resetWizard} className="text-xs gap-1.5">
              <Table2 className="w-3.5 h-3.5" />
              Import Another File
            </Button>

            {importResult.failedRawRows.length > 0 && (
              <Button
                size="sm"
                onClick={handleRetryFailed}
                className="bg-amber-600 hover:bg-amber-700 text-white text-xs gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Retry {importResult.failedRawRows.length} Failed Row(s)
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
