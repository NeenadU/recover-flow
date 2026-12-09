import React, { useState } from 'react';
import Papa from 'papaparse';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { formatCurrency, formatDate } from '@/lib/formatters';
import { 
  FileSpreadsheet, 
  Upload, 
  Download, 
  CheckCircle, 
  AlertTriangle, 
  FileDown, 
  RefreshCw, 
  Users, 
  Receipt,
  FileText
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { format } from 'date-fns';

export const CsvImportExport: React.FC = () => {
  const { currentBusiness } = useAuth();

  // Import State
  const [importType, setImportType] = useState<'customers' | 'invoices'>('customers');
  const [csvData, setCsvData] = useState<any[]>([]);
  const [csvColumns, setCsvColumns] = useState<string[]>([]);
  const [parsedRows, setParsedRows] = useState<any[]>([]);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [fileName, setFileName] = useState('');

  // Handle CSV file select
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);

    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        if (results.errors.length > 0) {
          toast.error(`CSV parsing error: ${results.errors[0].message}`);
          return;
        }

        const data = results.data as any[];
        setCsvData(data);
        setCsvColumns(results.meta.fields || []);
        validateRows(data, importType);
      },
    });
  };

  const validateRows = (rows: any[], type: 'customers' | 'invoices') => {
    const errors: string[] = [];
    const valid: any[] = [];

    rows.forEach((row, index) => {
      const rowNum = index + 2; // header is row 1
      if (type === 'customers') {
        const name = row['Name'] || row['Customer Name'] || row['customer_name'] || row['name'];
        const phone = row['Phone'] || row['Mobile'] || row['phone'];

        if (!name) {
          errors.push(`Row ${rowNum}: Customer Name is missing.`);
        }
        if (!phone) {
          errors.push(`Row ${rowNum}: Phone number is missing.`);
        }

        if (name && phone) {
          valid.push({
            name: String(name).trim(),
            company_name: row['Company'] || row['Company Name'] || null,
            phone: String(phone).replace(/\D/g, '').trim(),
            email: row['Email'] || null,
            billing_address: row['Address'] || row['Billing Address'] || null,
            gstin: row['GSTIN'] ? String(row['GSTIN']).trim().toUpperCase() : null,
            credit_limit: parseFloat(row['Credit Limit'] || '0') || 0,
            payment_terms_days: parseInt(row['Payment Terms'] || '30', 10) || 30,
          });
        }
      } else {
        // Invoices
        const invNum = row['Invoice Number'] || row['Invoice No'] || row['invoice_number'];
        const custPhone = row['Customer Phone'] || row['Phone'] || row['phone'];
        const amount = parseFloat(row['Total Amount'] || row['Amount'] || '0');
        const dueDate = row['Due Date'] || row['due_date'];

        if (!invNum) errors.push(`Row ${rowNum}: Invoice Number missing.`);
        if (!custPhone) errors.push(`Row ${rowNum}: Customer Phone missing for invoice match.`);
        if (!amount || amount <= 0) errors.push(`Row ${rowNum}: Valid invoice amount missing.`);
        if (!dueDate) errors.push(`Row ${rowNum}: Due date missing (format YYYY-MM-DD).`);

        if (invNum && custPhone && amount > 0 && dueDate) {
          valid.push({
            invoice_number: String(invNum).trim(),
            customer_phone: String(custPhone).replace(/\D/g, '').trim(),
            amount,
            due_date: String(dueDate).trim(),
            invoice_date: row['Invoice Date'] || format(new Date(), 'yyyy-MM-dd'),
            description: row['Description'] || 'Imported invoice balance',
          });
        }
      }
    });

    setParsedRows(valid);
    setValidationErrors(errors);
  };

  const handleExecuteImport = async () => {
    if (!currentBusiness) return;
    if (parsedRows.length === 0) {
      toast.error('No valid records to import');
      return;
    }

    setImporting(true);
    try {
      if (importType === 'customers') {
        const payload = parsedRows.map((r) => ({
          business_id: currentBusiness.id,
          name: r.name,
          company_name: r.company_name,
          phone: r.phone,
          email: r.email,
          billing_address: r.billing_address,
          gstin: r.gstin,
          credit_limit: r.credit_limit,
          payment_terms_days: r.payment_terms_days,
        }));

        const { error } = await supabase.from('customers').insert(payload);
        if (error) throw error;

        toast.success(`Successfully imported ${parsedRows.length} customers!`);
      } else {
        // First fetch existing customers for phone matching
        const { data: existingCusts } = await supabase
          .from('customers')
          .select('id, phone')
          .eq('business_id', currentBusiness.id);

        const phoneMap = new Map<string, string>();
        existingCusts?.forEach((c) => phoneMap.set(c.phone, c.id));

        const invoicesToInsert: any[] = [];
        let skippedCount = 0;

        for (const row of parsedRows) {
          const customerId = phoneMap.get(row.customer_phone);
          if (!customerId) {
            skippedCount++;
            continue;
          }

          invoicesToInsert.push({
            business_id: currentBusiness.id,
            customer_id: customerId,
            invoice_number: row.invoice_number,
            invoice_date: row.invoice_date,
            due_date: row.due_date,
            description: row.description,
            subtotal: row.amount,
            total_amount: row.amount,
            paid_amount: 0,
            status: row.due_date < format(new Date(), 'yyyy-MM-dd') ? 'overdue' : 'unpaid',
          });
        }

        if (invoicesToInsert.length > 0) {
          const { error } = await supabase.from('invoices').insert(invoicesToInsert);
          if (error) throw error;
        }

        toast.success(
          `Imported ${invoicesToInsert.length} invoices! ${
            skippedCount > 0 ? `(${skippedCount} skipped: matching customer phone not found)` : ''
          }`
        );
      }

      // Reset
      setCsvData([]);
      setParsedRows([]);
      setValidationErrors([]);
      setFileName('');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Import failed';
      toast.error(msg);
    } finally {
      setImporting(false);
    }
  };

  // Download Sample CSV Templates
  const handleDownloadSample = (type: 'customers' | 'invoices') => {
    let headers: string[] = [];
    let rows: string[][] = [];

    if (type === 'customers') {
      headers = ['Name', 'Company', 'Phone', 'Email', 'Address', 'GSTIN', 'Credit Limit', 'Payment Terms'];
      rows = [
        ['Rajesh Sharma', 'Sharma Electricals', '9820123456', 'rajesh@sharma.in', 'APMC Market, Mumbai', '27AABCS1429B1Z8', '200000', '30'],
        ['Anita Patel', 'Patel Polymers', '9879123456', 'anita@patelpoly.in', 'GIDC Vatva, Ahmedabad', '24AAACP4920E1ZP', '150000', '45'],
      ];
    } else {
      headers = ['Invoice Number', 'Customer Phone', 'Invoice Date', 'Due Date', 'Total Amount', 'Description'];
      rows = [
        ['INV-1008', '9820123456', '2025-01-15', '2025-02-15', '45000', 'Batch supply of copper wire rolls'],
        ['INV-1009', '9879123456', '2025-02-01', '2025-02-28', '82000', 'Packaging materials shipment'],
      ];
    }

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `recoverflow_sample_${type}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Exports
  const handleExportData = async (exportCategory: 'customers' | 'invoices' | 'payments' | 'receivables') => {
    if (!currentBusiness) return;
    toast.info(`Preparing ${exportCategory} export...`);

    try {
      if (exportCategory === 'customers') {
        const { data } = await supabase.from('customers').select('*').eq('business_id', currentBusiness.id);
        const headers = ['Name', 'Company', 'Phone', 'Email', 'Address', 'GSTIN', 'Credit Limit', 'Payment Terms'];
        const rows = (data || []).map((c) => [
          `"${c.name}"`,
          `"${c.company_name || ''}"`,
          `"${c.phone}"`,
          `"${c.email || ''}"`,
          `"${c.billing_address || ''}"`,
          `"${c.gstin || ''}"`,
          c.credit_limit,
          c.payment_terms_days,
        ]);
        triggerDownload(headers, rows, 'customers');
      } else if (exportCategory === 'invoices') {
        const { data } = await supabase.from('invoices').select('*, customer:customers(*)').eq('business_id', currentBusiness.id);
        const headers = ['Invoice Number', 'Customer', 'Phone', 'Date', 'Due Date', 'Total', 'Paid', 'Status'];
        const rows = (data || []).map((i) => [
          `"${i.invoice_number}"`,
          `"${i.customer?.name || ''}"`,
          `"${i.customer?.phone || ''}"`,
          i.invoice_date,
          i.due_date,
          i.total_amount,
          i.paid_amount,
          i.status,
        ]);
        triggerDownload(headers, rows, 'invoices');
      } else if (exportCategory === 'payments') {
        const { data } = await supabase.from('payments').select('*, customer:customers(*), invoice:invoices(*)').eq('business_id', currentBusiness.id);
        const headers = ['Date', 'Customer', 'Invoice #', 'Amount', 'Method', 'UTR / Ref', 'Notes'];
        const rows = (data || []).map((p) => [
          p.payment_date,
          `"${p.customer?.name || ''}"`,
          `"${p.invoice?.invoice_number || ''}"`,
          p.amount,
          p.payment_method,
          `"${p.transaction_reference || ''}"`,
          `"${p.notes || ''}"`,
        ]);
        triggerDownload(headers, rows, 'payments');
      } else {
        // Receivables Aging
        const { data } = await supabase.from('invoices').select('*, customer:customers(*)').eq('business_id', currentBusiness.id).neq('status', 'paid');
        const headers = ['Invoice #', 'Customer', 'Phone', 'Due Date', 'Outstanding Balance', 'Status'];
        const rows = (data || []).map((i) => [
          `"${i.invoice_number}"`,
          `"${i.customer?.name || ''}"`,
          `"${i.customer?.phone || ''}"`,
          i.due_date,
          Number(i.total_amount) - Number(i.paid_amount),
          i.status,
        ]);
        triggerDownload(headers, rows, 'outstanding_receivables');
      }
    } catch (err: unknown) {
      toast.error('Export error');
    }
  };

  const triggerDownload = (headers: string[], rows: any[][], name: string) => {
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `recoverflow_${name}_${format(new Date(), 'yyyyMMdd')}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success(`${name} exported to CSV!`);
  };

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-slate-900">
          Excel / CSV Import & Export
        </h2>
        <p className="text-sm text-slate-500 mt-1">
          Seamlessly migrate your existing spreadsheet ledgers into RecoverFlow.
        </p>
      </div>

      <Tabs defaultValue="import" className="w-full">
        <TabsList className="bg-slate-100 p-1 rounded-xl mb-4">
          <TabsTrigger value="import" className="text-xs sm:text-sm font-medium rounded-lg gap-2">
            <Upload className="w-4 h-4" />
            Import from CSV
          </TabsTrigger>
          <TabsTrigger value="export" className="text-xs sm:text-sm font-medium rounded-lg gap-2">
            <Download className="w-4 h-4" />
            Export Data Ledgers
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Import */}
        <TabsContent value="import" className="space-y-6">
          <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm space-y-6">
            {/* Step 1: Select Type & Download Template */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-900">1. Select Record Type to Import</h3>
                <p className="text-xs text-slate-500 mt-0.5">Choose whether to import Customer accounts or Invoices</p>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center bg-slate-100 p-1 rounded-lg text-xs">
                  <button
                    onClick={() => {
                      setImportType('customers');
                      setCsvData([]);
                      setParsedRows([]);
                    }}
                    className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                      importType === 'customers' ? 'bg-white shadow text-slate-900' : 'text-slate-600'
                    }`}
                  >
                    Customers
                  </button>
                  <button
                    onClick={() => {
                      setImportType('invoices');
                      setCsvData([]);
                      setParsedRows([]);
                    }}
                    className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                      importType === 'invoices' ? 'bg-white shadow text-slate-900' : 'text-slate-600'
                    }`}
                  >
                    Invoices
                  </button>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleDownloadSample(importType)}
                  className="text-xs h-8 gap-1.5 border-slate-200"
                >
                  <FileDown className="w-3.5 h-3.5 text-blue-600" />
                  <span>Download Sample CSV</span>
                </Button>
              </div>
            </div>

            {/* Step 2: Upload CSV */}
            <div>
              <h3 className="text-base font-bold text-slate-900 mb-1">2. Upload your CSV Spreadsheet</h3>
              <p className="text-xs text-slate-500 mb-3">Ensure column headers match our template or standard naming</p>

              <div className="border-2 border-dashed border-slate-200 rounded-xl p-8 text-center hover:bg-slate-50/50 transition-colors">
                <Upload className="w-8 h-8 text-slate-400 mx-auto mb-3" />
                <p className="text-sm font-semibold text-slate-800">
                  {fileName ? fileName : 'Click to select CSV file from your computer'}
                </p>
                <p className="text-xs text-slate-400 mt-1">Accepts standard .csv format (max 5,000 rows)</p>
                <input
                  type="file"
                  accept=".csv"
                  onChange={handleFileChange}
                  className="mt-4 text-xs mx-auto block file:mr-4 file:py-2 file:px-4 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100 cursor-pointer"
                />
              </div>
            </div>

            {/* Step 3: Validation & Preview */}
            {csvData.length > 0 && (
              <div className="space-y-4 pt-4 border-t border-slate-100">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">3. Verification & Live Preview</h3>
                    <p className="text-xs text-slate-500">
                      Found {csvData.length} total rows: {parsedRows.length} valid ready to import,{' '}
                      {validationErrors.length} errors
                    </p>
                  </div>

                  <Button
                    onClick={handleExecuteImport}
                    disabled={importing || parsedRows.length === 0}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-9 gap-1.5 shadow-sm"
                  >
                    <CheckCircle className="w-4 h-4" />
                    <span>{importing ? 'Importing...' : `Import ${parsedRows.length} Valid Records`}</span>
                  </Button>
                </div>

                {validationErrors.length > 0 && (
                  <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 text-xs text-rose-800 space-y-1 max-h-36 overflow-y-auto">
                    <p className="font-bold flex items-center gap-1.5 text-rose-900">
                      <AlertTriangle className="w-4 h-4 text-rose-600" />
                      Row Validation Warnings ({validationErrors.length})
                    </p>
                    {validationErrors.slice(0, 10).map((err, idx) => (
                      <p key={idx} className="font-mono text-[11px]">{err}</p>
                    ))}
                    {validationErrors.length > 10 && (
                      <p className="italic text-[11px]">...and {validationErrors.length - 10} more errors.</p>
                    )}
                  </div>
                )}

                {/* Preview Table */}
                <div className="border border-slate-200 rounded-xl overflow-x-auto text-xs max-h-64">
                  <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                      <tr>
                        {csvColumns.map((col) => (
                          <th key={col} className="py-2.5 px-3 whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {csvData.slice(0, 10).map((row, i) => (
                        <tr key={i} className="hover:bg-slate-50">
                          {csvColumns.map((col) => (
                            <td key={col} className="py-2 px-3 whitespace-nowrap text-slate-700">
                              {row[col] || '-'}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        {/* Tab 2: Export Data */}
        <TabsContent value="export">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between">
              <div>
                <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center mb-3">
                  <Users className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-slate-900">Customer Directory CSV</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Export all customer master profiles, GSTINs, contact numbers, addresses, and credit limits.
                </p>
              </div>
              <Button
                onClick={() => handleExportData('customers')}
                className="mt-6 bg-slate-900 hover:bg-slate-800 text-white text-xs h-9 gap-1.5 self-start"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Customers</span>
              </Button>
            </div>

            <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between">
              <div>
                <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center mb-3">
                  <Receipt className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-slate-900">Invoices & Receivables CSV</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Export full invoice register including issue date, due date, amounts, paid status, and buyer information.
                </p>
              </div>
              <Button
                onClick={() => handleExportData('invoices')}
                className="mt-6 bg-slate-900 hover:bg-slate-800 text-white text-xs h-9 gap-1.5 self-start"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Invoices</span>
              </Button>
            </div>

            <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between">
              <div>
                <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center mb-3">
                  <FileSpreadsheet className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-slate-900">Payment Collections Ledger</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Export complete cashbook of all receipts, bank transfer UTRs, UPI transactions, and dates.
                </p>
              </div>
              <Button
                onClick={() => handleExportData('payments')}
                className="mt-6 bg-slate-900 hover:bg-slate-800 text-white text-xs h-9 gap-1.5 self-start"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Payments</span>
              </Button>
            </div>

            <div className="bg-white p-6 rounded-2xl border border-rose-100 shadow-sm flex flex-col justify-between">
              <div>
                <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center mb-3">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-slate-900">Overdue & Aging Receivables</h4>
                <p className="text-xs text-slate-500 mt-1">
                  Export dedicated report of unsettled balances and days overdue for follow-up and audit.
                </p>
              </div>
              <Button
                onClick={() => handleExportData('receivables')}
                className="mt-6 bg-rose-600 hover:bg-rose-700 text-white text-xs h-9 gap-1.5 self-start"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Overdue Report</span>
              </Button>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
};
