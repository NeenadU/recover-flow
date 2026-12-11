import React, { useState } from 'react';
import Papa from 'papaparse';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import { UploadCloud, FileSpreadsheet, CheckCircle2, AlertCircle, ArrowRight } from 'lucide-react';

interface CsvImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  type: 'customers' | 'invoices';
  onSuccess: () => void;
}

export const CsvImportModal: React.FC<CsvImportModalProps> = ({
  isOpen,
  onClose,
  type,
  onSuccess,
}) => {
  const { currentBusiness } = useAuth();
  const [file, setFile] = useState<File | null>(null);
  const [parsedData, setParsedData] = useState<any[]>([]);
  const [headers, setHeaders] = useState<string[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [step, setStep] = useState<'upload' | 'map' | 'preview'>('upload');
  const [importing, setImporting] = useState(false);
  const [results, setResults] = useState<{ success: number; failed: number; errors: string[] } | null>(null);

  const resetState = () => {
    setFile(null);
    setParsedData([]);
    setHeaders([]);
    setMapping({});
    setStep('upload');
    setResults(null);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const uploadedFile = e.target.files?.[0];
    if (!uploadedFile) return;

    setFile(uploadedFile);

    Papa.parse(uploadedFile, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        if (results.data && results.data.length > 0) {
          const fields = results.meta.fields || [];
          setHeaders(fields);
          setParsedData(results.data);

          // Auto-guess column mappings
          const autoMap: Record<string, string> = {};
          if (type === 'customers') {
            fields.forEach((h) => {
              const lower = h.toLowerCase();
              if (lower.includes('name') && !lower.includes('company')) autoMap.name = h;
              else if (lower.includes('company') || lower.includes('firm')) autoMap.company_name = h;
              else if (lower.includes('phone') || lower.includes('mobile')) autoMap.phone = h;
              else if (lower.includes('email')) autoMap.email = h;
              else if (lower.includes('gst')) autoMap.gstin = h;
              else if (lower.includes('address')) autoMap.billing_address = h;
              else if (lower.includes('credit')) autoMap.credit_limit = h;
            });
          } else {
            fields.forEach((h) => {
              const lower = h.toLowerCase();
              if (lower.includes('invoice') || lower.includes('bill') || lower.includes('number')) autoMap.invoice_number = h;
              else if (lower.includes('customer') || lower.includes('client')) autoMap.customer_name = h;
              else if (lower.includes('date') && !lower.includes('due')) autoMap.invoice_date = h;
              else if (lower.includes('due')) autoMap.due_date = h;
              else if (lower.includes('amount') || lower.includes('total')) autoMap.total_amount = h;
            });
          }

          setMapping(autoMap);
          setStep('map');
        } else {
          toast.error('The selected CSV file appears to be empty');
        }
      },
      error: (err) => {
        toast.error(`CSV Parsing error: ${err.message}`);
      },
    });
  };

  const handleExecuteImport = async () => {
    if (!currentBusiness) return;
    setImporting(true);

    let successCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    try {
      if (type === 'customers') {
        const payload: any[] = [];

        parsedData.forEach((row, idx) => {
          const name = mapping.name ? row[mapping.name]?.trim() : '';
          const phone = mapping.phone ? row[mapping.phone]?.trim() : '';

          if (!name || !phone) {
            failedCount++;
            errors.push(`Row ${idx + 1}: Name or Phone is missing`);
            return;
          }

          payload.push({
            business_id: currentBusiness.id,
            name: name,
            company_name: mapping.company_name ? row[mapping.company_name]?.trim() || null : null,
            phone: phone,
            email: mapping.email ? row[mapping.email]?.trim() || null : null,
            gstin: mapping.gstin ? row[mapping.gstin]?.trim().toUpperCase() || null : null,
            billing_address: mapping.billing_address ? row[mapping.billing_address]?.trim() || null : null,
            credit_limit: mapping.credit_limit ? Number(row[mapping.credit_limit]) || 0 : 0,
            payment_terms_days: 30,
          });
        });

        if (payload.length > 0) {
          const { error } = await supabase.from('customers').insert(payload);
          if (error) throw error;
          successCount = payload.length;
        }
      }

      setResults({ success: successCount, failed: failedCount, errors });
      toast.success(`Import complete! ${successCount} records added.`);
      onSuccess();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Import failed';
      toast.error(msg);
      setResults({ success: successCount, failed: parsedData.length - successCount, errors: [msg] });
    } finally {
      setImporting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-xl bg-white rounded-2xl p-6 border-slate-200">
        <DialogHeader className="border-b border-slate-100 pb-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <DialogTitle className="text-base font-bold text-slate-900">
                Bulk Import {type === 'customers' ? 'Customers' : 'Invoices'} via CSV / Excel
              </DialogTitle>
              <DialogDescription className="text-xs text-slate-500">
                Upload your existing Excel sheet exported to CSV format
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Step 1: File Upload */}
        {step === 'upload' && (
          <div className="py-6 flex flex-col items-center justify-center border-2 border-dashed border-slate-200 rounded-2xl p-8 hover:bg-slate-50/60 transition-colors cursor-pointer text-center relative">
            <input
              type="file"
              accept=".csv"
              onChange={handleFileUpload}
              className="absolute inset-0 opacity-0 cursor-pointer"
            />
            <div className="w-12 h-12 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center mb-3">
              <UploadCloud className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-slate-800">
              Drop your CSV file here, or browse
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Supports standard UTF-8 CSV exports from Excel, Tally, or Vyapar
            </p>
          </div>
        )}

        {/* Step 2: Column Mapping */}
        {step === 'map' && (
          <div className="space-y-4 pt-2">
            <div className="text-xs text-slate-600 bg-slate-50 p-2.5 rounded-xl border border-slate-200">
              Found <strong>{parsedData.length}</strong> rows in &quot;{file?.name}&quot;. Match the columns below:
            </div>

            {type === 'customers' && (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <Label className="text-[11px] font-semibold text-slate-700">Customer Name *</Label>
                  <Select
                    value={mapping.name || ''}
                    onValueChange={(val) => setMapping({ ...mapping, name: val })}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select column" />
                    </SelectTrigger>
                    <SelectContent>
                      {headers.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[11px] font-semibold text-slate-700">Phone Number *</Label>
                  <Select
                    value={mapping.phone || ''}
                    onValueChange={(val) => setMapping({ ...mapping, phone: val })}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select column" />
                    </SelectTrigger>
                    <SelectContent>
                      {headers.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[11px] font-semibold text-slate-700">Company / Firm Name</Label>
                  <Select
                    value={mapping.company_name || ''}
                    onValueChange={(val) => setMapping({ ...mapping, company_name: val })}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Optional" />
                    </SelectTrigger>
                    <SelectContent>
                      {headers.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[11px] font-semibold text-slate-700">GSTIN</Label>
                  <Select
                    value={mapping.gstin || ''}
                    onValueChange={(val) => setMapping({ ...mapping, gstin: val })}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Optional" />
                    </SelectTrigger>
                    <SelectContent>
                      {headers.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            {/* Results Preview Box if run */}
            {results && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-1">
                <div className="font-semibold text-emerald-700 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  Successfully imported {results.success} records!
                </div>
                {results.failed > 0 && (
                  <div className="text-rose-600">
                    Failed {results.failed} rows (Missing mandatory name/phone)
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="pt-3 border-t border-slate-100 flex items-center justify-between">
          <Button variant="outline" size="sm" onClick={() => { resetState(); onClose(); }} className="text-xs">
            {results ? 'Close' : 'Cancel'}
          </Button>

          {step === 'map' && !results && (
            <Button
              size="sm"
              onClick={handleExecuteImport}
              disabled={importing || !mapping.name || !mapping.phone}
              className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1.5"
            >
              {importing ? 'Importing Ledger...' : `Import ${parsedData.length} Records`}
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
