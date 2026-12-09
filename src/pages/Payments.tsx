import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { Payment, Customer, Invoice } from '@/types/database';
import { formatCurrency, formatDate } from '@/lib/formatters';
import { 
  CreditCard, 
  Search, 
  Plus, 
  Download, 
  Trash2, 
  RotateCcw, 
  CheckCircle2, 
  FileSpreadsheet, 
  Receipt,
  Calendar,
  Building
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { format } from 'date-fns';

export const Payments: React.FC = () => {
  const { currentBusiness } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [payments, setPayments] = useState<any[]>([]);
  const [invoices, setInvoices] = useState<any[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [methodFilter, setMethodFilter] = useState<string>('all');

  // Record Payment Dialog
  const [recordModalOpen, setRecordModalOpen] = useState(false);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState('');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'Bank Transfer' | 'Cash' | 'Cheque'>('UPI');
  const [transactionRef, setTransactionRef] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Reversal Confirmation Dialog
  const [reversalPayment, setReversalPayment] = useState<any | null>(null);
  const [reversing, setReversing] = useState(false);

  const fetchPaymentData = async () => {
    if (!currentBusiness) return;
    setLoading(true);
    try {
      const [payRes, invRes, custRes] = await Promise.all([
        supabase
          .from('payments')
          .select('*, customer:customers(*), invoice:invoices(*)')
          .eq('business_id', currentBusiness.id)
          .order('payment_date', { ascending: false }),
        supabase
          .from('invoices')
          .select('*, customer:customers(*)')
          .eq('business_id', currentBusiness.id)
          .neq('status', 'paid')
          .neq('status', 'cancelled'),
        supabase
          .from('customers')
          .select('*')
          .eq('business_id', currentBusiness.id),
      ]);

      if (payRes.error) throw payRes.error;
      if (invRes.error) throw invRes.error;
      if (custRes.error) throw custRes.error;

      setPayments(payRes.data || []);
      setInvoices(invRes.data || []);
      setCustomers((custRes.data || []) as Customer[]);
    } catch (err) {
      console.error('Error fetching payments:', err);
      toast.error('Failed to load payments');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPaymentData();
  }, [currentBusiness]);

  useEffect(() => {
    if (searchParams.get('action') === 'record') {
      handleOpenRecord();
      setSearchParams({});
    }
  }, [searchParams]);

  const handleOpenRecord = () => {
    if (invoices.length > 0) {
      const first = invoices[0];
      setSelectedInvoiceId(first.id);
      const remaining = Number(first.total_amount) - Number(first.paid_amount);
      setPaymentAmount(remaining.toString());
    } else {
      setSelectedInvoiceId('');
      setPaymentAmount('');
    }
    setPaymentDate(format(new Date(), 'yyyy-MM-dd'));
    setPaymentMethod('UPI');
    setTransactionRef('');
    setNotes('');
    setRecordModalOpen(true);
  };

  const handleInvoiceSelectChange = (invId: string) => {
    setSelectedInvoiceId(invId);
    const inv = invoices.find((i) => i.id === invId);
    if (inv) {
      const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
      setPaymentAmount(remaining.toString());
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedInvoiceId) {
      toast.error('Please select an invoice with an outstanding balance');
      return;
    }

    const amt = parseFloat(paymentAmount);
    if (isNaN(amt) || amt <= 0) {
      toast.error('Please enter a valid amount');
      return;
    }

    setSubmitting(true);
    try {
      const { data, error } = await supabase.rpc('record_invoice_payment', {
        p_invoice_id: selectedInvoiceId,
        p_amount: amt,
        p_payment_date: paymentDate,
        p_payment_method: paymentMethod,
        p_transaction_reference: transactionRef.trim() || null,
        p_notes: notes.trim() || null,
      });

      if (error) throw error;

      toast.success(`Payment of ${formatCurrency(amt)} recorded successfully!`);
      setRecordModalOpen(false);
      fetchPaymentData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error recording payment';
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleReversePayment = async () => {
    if (!reversalPayment) return;
    setReversing(true);
    try {
      const { data, error } = await supabase.rpc('reverse_invoice_payment', {
        p_payment_id: reversalPayment.id,
      });

      if (error) throw error;

      toast.success('Payment successfully reversed and invoice balance recalculated.');
      setReversalPayment(null);
      fetchPaymentData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to reverse payment';
      toast.error(msg);
    } finally {
      setReversing(false);
    }
  };

  // CSV Export
  const handleExportCSV = () => {
    if (payments.length === 0) {
      toast.info('No payment records to export');
      return;
    }

    const headers = ['Payment Date', 'Customer', 'Invoice Number', 'Amount', 'Payment Method', 'UTR / Reference', 'Notes'];
    const rows = filteredPayments.map((p) => [
      p.payment_date,
      `"${p.customer?.name || ''}"`,
      `"${p.invoice?.invoice_number || ''}"`,
      p.amount,
      p.payment_method,
      `"${p.transaction_reference || ''}"`,
      `"${p.notes || ''}"`,
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((e) => e.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `recoverflow_payments_${format(new Date(), 'yyyyMMdd')}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('Payment ledger exported to CSV!');
  };

  const filteredPayments = useMemo(() => {
    return payments.filter((p) => {
      const matchesSearch =
        p.customer?.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        p.invoice?.invoice_number?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (p.transaction_reference && p.transaction_reference.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;
      if (methodFilter !== 'all') {
        return p.payment_method === methodFilter;
      }
      return true;
    });
  }, [payments, searchQuery, methodFilter]);

  const totalCollectedInView = useMemo(() => {
    return filteredPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
  }, [filteredPayments]);

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Payment Collections</h2>
          <p className="text-sm text-slate-500 mt-1">
            Audit history of cleared funds, atomic reversals, and settlement receipts.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCSV}
            className="rounded-lg h-9 text-xs border-slate-200 gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </Button>

          <Button
            onClick={handleOpenRecord}
            className="rounded-lg h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-500/20 gap-1.5"
          >
            <Plus className="w-4 h-4" />
            <span>Record Payment</span>
          </Button>
        </div>
      </div>

      {/* Filter and Metrics Summary Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-white p-3.5 rounded-xl border border-slate-200/80 shadow-sm">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input
            placeholder="Search by customer, invoice #, UTR..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-9 text-xs rounded-lg"
          />
        </div>

        <div className="flex items-center gap-3">
          <Select value={methodFilter} onValueChange={setMethodFilter}>
            <SelectTrigger className="h-9 text-xs w-36">
              <SelectValue placeholder="All Methods" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Methods</SelectItem>
              <SelectItem value="UPI">UPI</SelectItem>
              <SelectItem value="Bank Transfer">Bank Transfer</SelectItem>
              <SelectItem value="Cash">Cash</SelectItem>
              <SelectItem value="Cheque">Cheque</SelectItem>
            </SelectContent>
          </Select>

          <div className="bg-emerald-50 text-emerald-800 border border-emerald-200 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap">
            Total: {formatCurrency(totalCollectedInView)}
          </div>
        </div>
      </div>

      {/* Payments Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider">
              <tr>
                <th className="py-3.5 px-4">Date</th>
                <th className="py-3.5 px-4">Customer</th>
                <th className="py-3.5 px-4">Invoice #</th>
                <th className="py-3.5 px-4">Method & Ref</th>
                <th className="py-3.5 px-4 text-right">Amount Cleared</th>
                <th className="py-3.5 px-4">Notes</th>
                <th className="py-3.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredPayments.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-500">
                    <CreditCard className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="font-semibold text-slate-700">No payment receipts recorded</p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {searchQuery ? 'Adjust your search terms' : 'Log a payment against any open invoice'}
                    </p>
                  </td>
                </tr>
              ) : (
                filteredPayments.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-3.5 px-4 font-medium text-slate-700">
                      {formatDate(p.payment_date)}
                    </td>

                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-slate-900">{p.customer?.name}</div>
                      {p.customer?.company_name && (
                        <div className="text-[11px] text-slate-400">{p.customer.company_name}</div>
                      )}
                    </td>

                    <td className="py-3.5 px-4 font-mono font-semibold text-slate-800">
                      {p.invoice?.invoice_number || 'Direct Credit'}
                    </td>

                    <td className="py-3.5 px-4">
                      <div className="flex items-center gap-1.5">
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-slate-100 text-slate-700 border-slate-200 uppercase font-semibold"
                        >
                          {p.payment_method}
                        </Badge>
                      </div>
                      {p.transaction_reference && (
                        <div className="text-[11px] font-mono text-slate-500 mt-0.5 truncate max-w-xs">
                          UTR: {p.transaction_reference}
                        </div>
                      )}
                    </td>

                    <td className="py-3.5 px-4 text-right font-bold text-emerald-600 text-sm">
                      {formatCurrency(p.amount)}
                    </td>

                    <td className="py-3.5 px-4 text-slate-500 max-w-xs truncate">
                      {p.notes || '-'}
                    </td>

                    <td className="py-3.5 px-4 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setReversalPayment(p)}
                        className="text-slate-400 hover:text-rose-600 hover:bg-rose-50 h-8 text-[11px] gap-1"
                        title="Reverse Payment"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Reverse</span>
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Record Payment Dialog */}
      <Dialog open={recordModalOpen} onOpenChange={setRecordModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold text-slate-900">
              Record Inward Payment
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Link payment to an open invoice with atomic database balance calculation.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleRecordPayment} className="space-y-4 py-2">
            <div>
              <Label className="text-xs font-semibold text-slate-800">
                Select Pending Invoice <span className="text-rose-500">*</span>
              </Label>
              {invoices.length === 0 ? (
                <div className="mt-1 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
                  No invoices currently have outstanding balances.
                </div>
              ) : (
                <Select value={selectedInvoiceId} onValueChange={handleInvoiceSelectChange}>
                  <SelectTrigger className="mt-1 h-9 text-xs">
                    <SelectValue placeholder="Choose invoice..." />
                  </SelectTrigger>
                  <SelectContent>
                    {invoices.map((inv) => {
                      const rem = Number(inv.total_amount) - Number(inv.paid_amount);
                      return (
                        <SelectItem key={inv.id} value={inv.id}>
                          {inv.invoice_number} — {inv.customer?.name} (Bal: {formatCurrency(rem)})
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              )}
            </div>

            <div>
              <Label className="text-xs font-semibold text-slate-800">
                Amount Received (₹) <span className="text-rose-500">*</span>
              </Label>
              <Input
                type="number"
                step="0.01"
                placeholder="10000"
                value={paymentAmount}
                onChange={(e) => setPaymentAmount(e.target.value)}
                required
                className="mt-1 h-10 text-xs font-bold"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs font-semibold text-slate-800">Payment Date</Label>
                <Input
                  type="date"
                  value={paymentDate}
                  onChange={(e) => setPaymentDate(e.target.value)}
                  required
                  className="mt-1 h-9 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Payment Method</Label>
                <Select value={paymentMethod} onValueChange={(v) => setPaymentMethod(v as any)}>
                  <SelectTrigger className="mt-1 h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="UPI">UPI (GPay, PhonePe, Paytm)</SelectItem>
                    <SelectItem value="Bank Transfer">Bank Transfer (NEFT, IMPS)</SelectItem>
                    <SelectItem value="Cash">Cash</SelectItem>
                    <SelectItem value="Cheque">Cheque</SelectItem>
                    <SelectItem value="Other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div>
              <Label className="text-xs font-semibold text-slate-800">
                Transaction Ref / UTR / Cheque #
              </Label>
              <Input
                placeholder="e.g. UPI/492810398 or Cheque #00129"
                value={transactionRef}
                onChange={(e) => setTransactionRef(e.target.value)}
                className="mt-1 h-9 text-xs"
              />
            </div>

            <div>
              <Label className="text-xs font-semibold text-slate-800">Notes</Label>
              <Input
                placeholder="Deposited to Current A/c..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="mt-1 h-9 text-xs"
              />
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRecordModalOpen(false)}
                className="text-xs"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={submitting || invoices.length === 0}
                className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs gap-1.5"
              >
                {submitting ? 'Recording...' : 'Record Payment'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Payment Reversal Confirmation Dialog */}
      <Dialog open={Boolean(reversalPayment)} onOpenChange={(open) => !open && setReversalPayment(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold text-slate-900">
              Confirm Payment Reversal
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              This action safely reverses the payment and restores the outstanding balance on invoice{' '}
              {reversalPayment?.invoice?.invoice_number}.
            </DialogDescription>
          </DialogHeader>

          {reversalPayment && (
            <div className="space-y-3 py-2 text-xs">
              <div className="bg-rose-50 p-3 rounded-lg border border-rose-200 text-rose-900 space-y-1">
                <p className="font-semibold">Reversal Details:</p>
                <p>Customer: {reversalPayment.customer?.name}</p>
                <p>Amount: {formatCurrency(reversalPayment.amount)}</p>
                <p>Date: {formatDate(reversalPayment.payment_date)}</p>
              </div>
              <p className="text-slate-600">
                Are you sure you want to reverse this entry? The invoice status will automatically update to reflect the newly restored unpaid amount.
              </p>
            </div>
          )}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReversalPayment(null)}
              className="text-xs"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={handleReversePayment}
              disabled={reversing}
              className="bg-rose-600 hover:bg-rose-700 text-white text-xs gap-1.5"
            >
              {reversing ? 'Reversing...' : 'Confirm Reversal'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
