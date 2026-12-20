import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import {
  Customer,
  CustomerOpeningBalance,
  ImportBatch,
  Invoice,
  Payment,
} from '@/types/database';
import { formatDateTime } from '@/lib/formatters';
import { GuidedImportWizard } from '@/components/import/GuidedImportWizard';
import {
  buildExportSheets,
  ExportCategory,
  ExportFormat,
  exportSheetsToFile,
} from '@/lib/spreadsheet/exporter';
import { downloadImportTemplate } from '@/lib/spreadsheet/templates';
import { SupportedImportType } from '@/lib/spreadsheet/mappers';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import {
  FileSpreadsheet,
  Upload,
  Download,
  History,
  FileDown,
  Users,
  Receipt,
  CreditCard,
  BookOpen,
  AlertTriangle,
  Clock,
  TrendingUp,
  Scale,
  RefreshCw,
  Eye,
} from 'lucide-react';

const EXPORT_CARDS: Array<{
  category: ExportCategory;
  title: string;
  description: string;
  icon: React.FC<{ className?: string }>;
  accentClass: string;
}> = [
  {
    category: 'customers',
    title: 'Customers Directory',
    description: 'Customer master profiles, GSTINs, phones, credit limits, and live outstanding balances.',
    icon: Users,
    accentClass: 'bg-blue-50 text-blue-600',
  },
  {
    category: 'invoices',
    title: 'Sales Invoices Register',
    description: 'All invoices with dates, due dates, subtotal, GST, paid amount, and balance due.',
    icon: Receipt,
    accentClass: 'bg-emerald-50 text-emerald-600',
  },
  {
    category: 'payments',
    title: 'Payments & Receipts Ledger',
    description: 'Cashbook of settlements, UPI/NEFT UTR references, unallocated balances, and modes.',
    icon: CreditCard,
    accentClass: 'bg-purple-50 text-purple-600',
  },
  {
    category: 'customer_ledgers',
    title: 'Customer Running Ledgers',
    description: 'Multi-sheet Excel workbook with Ledger Summary and chronological Debit/Credit entries.',
    icon: BookOpen,
    accentClass: 'bg-indigo-50 text-indigo-600',
  },
  {
    category: 'outstanding_balances',
    title: 'Outstanding Balances',
    description: 'Customer-wise pending invoice balances plus any unreconciled closing balances.',
    icon: Scale,
    accentClass: 'bg-amber-50 text-amber-600',
  },
  {
    category: 'overdue_invoices',
    title: 'Overdue Invoices Report',
    description: 'Past-due bills with exact overdue days and aging bucket classifications.',
    icon: AlertTriangle,
    accentClass: 'bg-rose-50 text-rose-600',
  },
  {
    category: 'receivables_aging',
    title: 'Receivables Aging Matrix',
    description: 'Bucketized Current, 1-30, 31-60, 61-90, and 90+ days overdue breakdown.',
    icon: Clock,
    accentClass: 'bg-orange-50 text-orange-600',
  },
  {
    category: 'collection_reports',
    title: 'Monthly Collection Report',
    description: 'Month-by-month collections split across UPI, Bank Transfer, Cash, and Cheque.',
    icon: TrendingUp,
    accentClass: 'bg-teal-50 text-teal-600',
  },
];

const TEMPLATE_CARDS: Array<{
  type: SupportedImportType;
  title: string;
  description: string;
}> = [
  {
    type: 'customers',
    title: 'Customers Master Template',
    description: 'Columns for Name, Company, Phone, Email, Address, GSTIN, Credit Limit, and Payment Terms.',
  },
  {
    type: 'invoices',
    title: 'Sales Invoices Template',
    description: 'Columns for Invoice #, Customer Match (Phone/GSTIN/Name), Dates, Subtotal, Tax, and Total.',
  },
  {
    type: 'payments',
    title: 'Payments / Receipts Template',
    description: 'Supports bill-allocated payments (with Invoice #) and unallocated on-account receipts.',
  },
  {
    type: 'opening_balances',
    title: 'Opening Balances Template',
    description: 'Import brought-forward Debit or Credit customer balances with effective FY date.',
  },
  {
    type: 'outstanding_balances',
    title: 'Customer Outstanding Template',
    description: 'Import customer-level closing balances marked clearly as unreconciled.',
  },
];

export const CsvImportExport: React.FC = () => {
  const { currentBusiness, settings } = useAuth();
  const businessTimeZone = settings?.timezone || 'Asia/Kolkata';
  const [searchParams, setSearchParams] = useSearchParams();

  const initialTab = searchParams.get('tab') || 'import';
  const initialSource = (searchParams.get('source') === 'tally_file' ? 'tally_file' : 'excel') as
    | 'excel'
    | 'tally_file';
  const initialType = (searchParams.get('type') as SupportedImportType) || 'customers';

  const [activeTab, setActiveTab] = useState<string>(initialTab);
  const [exportingCategory, setExportingCategory] = useState<string | null>(null);
  const [batches, setBatches] = useState<ImportBatch[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(false);
  const [selectedBatch, setSelectedBatch] = useState<ImportBatch | null>(null);

  useEffect(() => {
    const tabParam = searchParams.get('tab');
    if (tabParam && ['import', 'export', 'templates', 'history'].includes(tabParam)) {
      setActiveTab(tabParam);
    }
  }, [searchParams]);

  const fetchImportHistory = useCallback(async () => {
    if (!currentBusiness) return;
    setLoadingBatches(true);
    try {
      const { data, error } = await supabase
        .from('import_batches')
        .select('*')
        .eq('business_id', currentBusiness.id)
        .order('created_at', { ascending: false })
        .limit(50);

      if (!error && data) {
        setBatches(data as ImportBatch[]);
      }
    } catch (err) {
      console.error('Failed to load import history:', err);
    } finally {
      setLoadingBatches(false);
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchImportHistory();
  }, [fetchImportHistory]);

  const handleExport = async (category: ExportCategory, fmt: ExportFormat) => {
    if (!currentBusiness) return;
    setExportingCategory(`${category}-${fmt}`);
    try {
      const [custRes, invRes, payRes, opRes] = await Promise.all([
        supabase.from('customers').select('*').eq('business_id', currentBusiness.id).order('name'),
        supabase
          .from('invoices')
          .select('*, customer:customers(*)')
          .eq('business_id', currentBusiness.id)
          .order('invoice_date', { ascending: false }),
        supabase
          .from('payments')
          .select('*, customer:customers(*), invoice:invoices(*)')
          .eq('business_id', currentBusiness.id)
          .order('payment_date', { ascending: false }),
        supabase.from('customer_opening_balances').select('*').eq('business_id', currentBusiness.id),
      ]);

      const sheets = buildExportSheets(category, {
        businessName: currentBusiness.name,
        customers: (custRes.data || []) as Customer[],
        invoices: (invRes.data || []) as Invoice[],
        payments: (payRes.data || []) as Payment[],
        openingBalances: (opRes.error ? [] : opRes.data || []) as CustomerOpeningBalance[],
        businessTimeZone,
      });

      exportSheetsToFile(sheets, `recoverflow_${category}`, fmt);
      toast.success(`Exported ${category.replace('_', ' ')} as .${fmt.toUpperCase()}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Export failed';
      toast.error(msg);
    } finally {
      setExportingCategory(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Excel &amp; CSV Import / Export Hub
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Import multi-sheet Excel workbooks, CSVs, and TallyPrime exports with guided validation, templates, and audit history
          </p>
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(v) => {
          setActiveTab(v);
          setSearchParams({ tab: v });
        }}
        className="w-full"
      >
        <TabsList className="bg-slate-100 p-1 rounded-2xl flex flex-wrap h-auto gap-1">
          <TabsTrigger value="import" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <Upload className="w-3.5 h-3.5" />
            Import Excel / CSV
          </TabsTrigger>
          <TabsTrigger value="export" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <Download className="w-3.5 h-3.5" />
            Export Excel / CSV
          </TabsTrigger>
          <TabsTrigger value="templates" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <FileDown className="w-3.5 h-3.5" />
            Download Templates
          </TabsTrigger>
          <TabsTrigger value="history" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <History className="w-3.5 h-3.5" />
            Import History ({batches.length})
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Guided Import Wizard */}
        <TabsContent value="import" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl">
            <CardHeader className="border-b border-slate-100 pb-3">
              <CardTitle className="text-base font-bold text-slate-900 flex items-center gap-2">
                <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                Guided Spreadsheet &amp; Tally File Importer
              </CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Upload .xlsx, .xls, or .csv files — supports Indian dates (DD/MM/YYYY), Excel serial dates, and INR amounts
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-5">
              <GuidedImportWizard
                defaultImportType={initialType}
                defaultSource={initialSource}
                onComplete={fetchImportHistory}
              />
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: Export Excel & CSV */}
        <TabsContent value="export" className="pt-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {EXPORT_CARDS.map((card) => {
              const Icon = card.icon;
              return (
                <Card
                  key={card.category}
                  className="bg-white border-slate-200/80 shadow-sm rounded-2xl flex flex-col justify-between"
                >
                  <CardContent className="p-5 flex flex-col justify-between h-full">
                    <div>
                      <div className={`w-10 h-10 rounded-xl flex items-center justify-center mb-3 ${card.accentClass}`}>
                        <Icon className="w-5 h-5" />
                      </div>
                      <h3 className="text-sm font-bold text-slate-900">{card.title}</h3>
                      <p className="text-xs text-slate-500 mt-1">{card.description}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 mt-5 pt-3 border-t border-slate-100">
                      <Button
                        size="sm"
                        disabled={!!exportingCategory}
                        onClick={() => handleExport(card.category, 'xlsx')}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-8 gap-1.5"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        {exportingCategory === `${card.category}-xlsx` ? 'Exporting...' : 'Export Excel (.xlsx)'}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!!exportingCategory}
                        onClick={() => handleExport(card.category, 'csv')}
                        className="text-xs h-8 gap-1.5 border-slate-200"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {exportingCategory === `${card.category}-csv` ? 'Exporting...' : 'Export CSV'}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </TabsContent>

        {/* Tab 3: Downloadable Templates */}
        <TabsContent value="templates" className="pt-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {TEMPLATE_CARDS.map((tpl) => (
              <Card key={tpl.type} className="bg-white border-slate-200/80 shadow-sm rounded-2xl">
                <CardContent className="p-5 space-y-4">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">{tpl.title}</h3>
                    <p className="text-xs text-slate-500 mt-1">{tpl.description}</p>
                    <p className="text-[11px] text-emerald-700 mt-2 font-medium">
                      Excel templates include a Data worksheet (with samples) and an Instructions worksheet.
                    </p>
                  </div>
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-100">
                    <Button
                      size="sm"
                      onClick={() => downloadImportTemplate(tpl.type, 'xlsx')}
                      className="bg-blue-600 hover:bg-blue-700 text-white text-xs h-8 gap-1.5"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      Download .xlsx
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => downloadImportTemplate(tpl.type, 'csv')}
                      className="text-xs h-8 gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download .csv
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </TabsContent>

        {/* Tab 4: Import History */}
        <TabsContent value="history" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="border-b border-slate-100 pb-3 flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-base font-bold text-slate-900">Import Audit History</CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Track Excel, CSV, and Tally import batches for {currentBusiness?.name}
                </CardDescription>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={fetchImportHistory}
                disabled={loadingBatches}
                className="text-xs h-8 gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingBatches ? 'animate-spin' : ''}`} />
                Refresh
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">
                    <tr>
                      <th className="py-3 px-4">Timestamp</th>
                      <th className="py-3 px-4">File / Worksheet</th>
                      <th className="py-3 px-4">Source</th>
                      <th className="py-3 px-4">Type</th>
                      <th className="py-3 px-4 text-right">Total</th>
                      <th className="py-3 px-4 text-right">Imported</th>
                      <th className="py-3 px-4 text-right">Failed</th>
                      <th className="py-3 px-4 text-center">Status</th>
                      <th className="py-3 px-4 text-right">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {batches.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="text-center py-12 text-slate-400">
                          No import batches recorded yet.
                        </td>
                      </tr>
                    ) : (
                      batches.map((b) => (
                        <tr key={b.id} className="hover:bg-slate-50/80">
                          <td className="py-3 px-4 text-slate-600 whitespace-nowrap">
                            {formatDateTime(b.created_at)}
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900">{b.file_name}</div>
                            {b.worksheet_name && (
                              <div className="text-[10px] text-slate-400">Sheet: {b.worksheet_name}</div>
                            )}
                          </td>
                          <td className="py-3 px-4 uppercase text-[10px] font-semibold text-slate-700">
                            {b.source.replace('_', ' ')} ({b.file_type})
                          </td>
                          <td className="py-3 px-4 capitalize text-slate-700">
                            {b.import_type.replace('_', ' ')}
                          </td>
                          <td className="py-3 px-4 text-right font-mono">{b.total_records}</td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-emerald-600">
                            {b.successful_records}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-rose-600">
                            {b.failed_records}
                          </td>
                          <td className="py-3 px-4 text-center">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                b.status === 'completed'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : b.status === 'partial'
                                    ? 'bg-amber-100 text-amber-800'
                                    : b.status === 'failed'
                                      ? 'bg-rose-100 text-rose-800'
                                      : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {b.status}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setSelectedBatch(b)}
                              className="h-7 px-2 text-xs text-blue-600 hover:bg-blue-50 gap-1"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              Inspect
                            </Button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Batch Detail Modal */}
      <Dialog open={!!selectedBatch} onOpenChange={() => setSelectedBatch(null)}>
        <DialogContent className="max-w-lg bg-white rounded-2xl p-6 border-slate-200">
          {selectedBatch && (
            <>
              <DialogHeader className="border-b border-slate-100 pb-3">
                <DialogTitle className="text-base font-bold text-slate-900">
                  Import Batch Details
                </DialogTitle>
                <DialogDescription className="text-xs text-slate-500">
                  {selectedBatch.file_name} • {formatDateTime(selectedBatch.created_at)}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3 text-xs pt-2">
                <div className="grid grid-cols-3 gap-2 p-3 bg-slate-50 rounded-xl border border-slate-200">
                  <div>
                    <span className="text-slate-500 block">Total</span>
                    <span className="font-bold text-slate-900">{selectedBatch.total_records}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Succeeded</span>
                    <span className="font-bold text-emerald-700">{selectedBatch.successful_records}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Failed / Skipped</span>
                    <span className="font-bold text-rose-700">
                      {selectedBatch.failed_records} / {selectedBatch.skipped_records}
                    </span>
                  </div>
                </div>

                {Array.isArray(selectedBatch.error_report) && selectedBatch.error_report.length > 0 ? (
                  <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl max-h-56 overflow-y-auto space-y-1 font-mono text-[11px] text-rose-800">
                    {selectedBatch.error_report.map((err, i) => (
                      <div key={i}>
                        Row {err.rowNumber}
                        {err.reference ? ` (${err.reference})` : ''}: {err.message}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800">
                    All processed rows completed without errors.
                  </div>
                )}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};
