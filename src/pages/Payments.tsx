import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import {
  Customer,
  Invoice,
  Payment,
  PaymentMethod,
  TallyConnectionStatus,
  TallyOutboundOperationSummary,
} from '@/types/database';
import {
  ActiveTallyConnectionRef,
  canShowPushToTally,
  getOutboundStatusPresentation,
  selectAuthoritativeOutboundOperations,
  selectRelevantTallyConnection,
} from '@/lib/tally/outboundPaymentStatus';
import { formatCurrency, formatDate } from '@/lib/formatters';
import { buildExportSheets, exportSheetsToFile } from '@/lib/spreadsheet/exporter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import {
  Plus,
  Search,
  CreditCard,
  Download,
  Trash2,
  Receipt,
  FileCheck2,
  Calendar,
  Building,
  Send,
  Loader2,
  CheckCircle2,
  Clock,
  AlertTriangle,
  XCircle,
} from 'lucide-react';
import { jsPDF } from 'jspdf';

export const PaymentsPage: React.FC = () => {
  const { currentBusiness } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [payments, setPayments] = useState<Payment[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [methodFilter, setMethodFilter] = useState<string>('all');

  // Record Payment Modal
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState('');
  const [amount, setAmount] = useState<number>(0);
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().split('T')[0]);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('UPI');
  const [txRef, setTxRef] = useState('');
  const [notes, setNotes] = useState('');

  // Payment Receipt Modal
  const [viewReceipt, setViewReceipt] = useState<Payment | null>(null);

  // Allocate Unallocated Payment Modal
  const [allocPayment, setAllocPayment] = useState<Payment | null>(null);
  const [allocInvoiceId, setAllocInvoiceId] = useState('');
  const [allocAmount, setAllocAmount] = useState<number>(0);
  const [isAllocating, setIsAllocating] = useState(false);

  // Tally Outbound Entitlement & Persisted Operation State
  const [outboundEntitled, setOutboundEntitled] = useState(false);
  const [enqueuingPaymentId, setEnqueuingPaymentId] = useState<string | null>(null);
  const [activeTallyConnection, setActiveTallyConnection] = useState<ActiveTallyConnectionRef | null>(null);
  const [outboundOperations, setOutboundOperations] = useState<
    Record<string, TallyOutboundOperationSummary>
  >({});
  const [outboundStatusLoading, setOutboundStatusLoading] = useState(true);
  const [outboundStatusError, setOutboundStatusError] = useState<string | null>(null);
  const [outboundActionErrors, setOutboundActionErrors] = useState<Record<string, string>>({});
  const fetchRequestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setOutboundEntitled(false);
    setActiveTallyConnection(null);
    setOutboundOperations({});
    setOutboundStatusLoading(Boolean(currentBusiness?.id));
    setOutboundStatusError(null);
    setOutboundActionErrors({});

    if (!currentBusiness?.id) return;

    const checkOutboundEntitlement = async () => {
      try {
        const { data, error } = await supabase.rpc('get_tally_outbound_entitlement_status', {
          p_business_id: currentBusiness.id,
        });
        if (cancelled) return;
        if (error) {
          console.error('Error checking Tally outbound entitlement:', error);
          setOutboundEntitled(false);
          return;
        }
        const result = data as { enabled?: boolean } | null;
        setOutboundEntitled(result?.enabled === true);
      } catch (err) {
        if (!cancelled) {
          console.error('Unexpected error checking Tally outbound entitlement:', err);
          setOutboundEntitled(false);
        }
      }
    };

    void checkOutboundEntitlement();
    return () => {
      cancelled = true;
    };
  }, [currentBusiness?.id]);

  const fetchData = useCallback(async () => {
    const requestId = ++fetchRequestIdRef.current;

    if (!currentBusiness) {
      setPayments([]);
      setInvoices([]);
      setCustomers([]);
      setActiveTallyConnection(null);
      setOutboundOperations({});
      setOutboundStatusLoading(false);
      setOutboundStatusError(null);
      setLoading(false);
      return;
    }

    const targetBusinessId = currentBusiness.id;
    setLoading(true);
    setOutboundStatusLoading(true);
    setOutboundStatusError(null);

    try {
      let payRows: Payment[] = [];
      const { data: payData, error: payErr } = await supabase
        .from('payments')
        .select('*, customer:customers(*), invoice:invoices(*), allocations:payment_allocations(*, invoice:invoices(invoice_number))')
        .eq('business_id', targetBusinessId)
        .order('payment_date', { ascending: false });

      if (requestId !== fetchRequestIdRef.current) return;

      if (payErr) {
        // Fallback when payment_allocations migration has not been applied yet
        const { data: legacyPayData, error: legacyPayErr } = await supabase
          .from('payments')
          .select('*, customer:customers(*), invoice:invoices(*)')
          .eq('business_id', targetBusinessId)
          .order('payment_date', { ascending: false });
        if (requestId !== fetchRequestIdRef.current) return;
        if (legacyPayErr) throw legacyPayErr;
        payRows = (legacyPayData || []) as Payment[];
      } else {
        payRows = (payData || []) as Payment[];
      }

      const [invRes, custRes, connRes, opRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('*, customer:customers(*)')
          .eq('business_id', targetBusinessId)
          .neq('status', 'cancelled'),
        supabase
          .from('customers')
          .select('*')
          .eq('business_id', targetBusinessId),
        supabase
          .from('integration_connections')
          .select('id, provider, status, external_company_id')
          .eq('business_id', targetBusinessId)
          .in('provider', ['tally', 'tallyprime']),
        supabase
          .from('tally_outbound_operations')
          .select('id, payment_id, connection_id, external_company_id, status, tally_voucher_number, completed_at, verified_at, updated_at, created_at')
          .eq('business_id', targetBusinessId),
      ]);

      if (requestId !== fetchRequestIdRef.current) return;

      if (invRes.error) throw invRes.error;
      if (custRes.error) throw custRes.error;

      setPayments(payRows);
      setInvoices((invRes.data || []) as Invoice[]);
      setCustomers((custRes.data || []) as Customer[]);

      if (connRes.error || opRes.error) {
        console.error('Error fetching Tally outbound operations:', connRes.error || opRes.error);
        setActiveTallyConnection(null);
        setOutboundOperations({});
        setOutboundStatusError('Tally sync status unavailable');
      } else {
        const relevantConnection = selectRelevantTallyConnection(
          (connRes.data || []) as Array<{
            id: string;
            provider: string;
            status: TallyConnectionStatus;
            external_company_id: string | null;
          }>
        );
        setActiveTallyConnection(relevantConnection);
        setOutboundOperations(
          selectAuthoritativeOutboundOperations(
            (opRes.data || []) as TallyOutboundOperationSummary[],
            relevantConnection
          )
        );
        setOutboundStatusError(null);
      }
    } catch (err) {
      if (requestId !== fetchRequestIdRef.current) return;
      console.error('Error fetching payments:', err);
      toast.error('Failed to load payment transactions');
      setActiveTallyConnection(null);
      setOutboundOperations({});
      setOutboundStatusError('Tally sync status unavailable');
    } finally {
      if (requestId === fetchRequestIdRef.current) {
        setOutboundStatusLoading(false);
        setLoading(false);
      }
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Open modal if URL query param ?action=new exists
  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleOpenCreate();
      setSearchParams({});
    }
  }, [searchParams, setSearchParams]);

  const handleOpenCreate = () => {
    // Find first invoice with remaining balance
    const pendingInv = invoices.find((i) => Number(i.total_amount) - Number(i.paid_amount) > 0);
    if (pendingInv) {
      setSelectedInvoiceId(pendingInv.id);
      setAmount(Number(pendingInv.total_amount) - Number(pendingInv.paid_amount));
    } else {
      setSelectedInvoiceId('');
      setAmount(0);
    }

    setPaymentDate(new Date().toISOString().split('T')[0]);
    setPaymentMethod('UPI');
    setTxRef(`UPI/${Math.floor(100000000000 + Math.random() * 900000000000)}`);
    setNotes('');
    setIsFormOpen(true);
  };

  const handleInvoiceChange = (invId: string) => {
    setSelectedInvoiceId(invId);
    const target = invoices.find((i) => i.id === invId);
    if (target) {
      const remaining = Number(target.total_amount) - Number(target.paid_amount);
      setAmount(remaining);
    }
  };

  const handleSavePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedInvoiceId) {
      toast.error('Please select an invoice to settle');
      return;
    }

    if (amount <= 0) {
      toast.error('Payment amount must be greater than zero');
      return;
    }

    const selectedInv = invoices.find((i) => i.id === selectedInvoiceId);
    if (selectedInv) {
      const remaining = Number(selectedInv.total_amount) - Number(selectedInv.paid_amount);
      if (amount > remaining) {
        toast.error(`Amount exceeds invoice balance of ${formatCurrency(remaining)}`);
        return;
      }
    }

    setIsSaving(true);
    try {
      const { error } = await supabase.rpc('record_invoice_payment', {
        p_invoice_id: selectedInvoiceId,
        p_amount: amount,
        p_payment_date: paymentDate,
        p_payment_method: paymentMethod,
        p_transaction_reference: txRef.trim() || null,
        p_notes: notes.trim() || null,
      });

      if (error) throw error;

      toast.success(`Payment of ${formatCurrency(amount)} recorded successfully!`);
      setIsFormOpen(false);
      fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record payment';
      toast.error(msg);
    } finally {
      setIsSaving(false);
    }
  };

  const isOutboundEligible = useCallback(
    (pay: Payment): boolean =>
      canShowPushToTally({
        payment: pay,
        currentBusinessId: currentBusiness?.id,
        outboundEntitled,
        outboundStatusLoading,
        outboundStatusError,
        activeConnection: activeTallyConnection,
        operation: outboundOperations[pay.id],
      }),
    [
      outboundEntitled,
      currentBusiness?.id,
      outboundStatusLoading,
      outboundStatusError,
      activeTallyConnection,
      outboundOperations,
    ]
  );

  const handlePushToTally = async (pay: Payment) => {
    if (!isOutboundEligible(pay) || enqueuingPaymentId) return;
    setEnqueuingPaymentId(pay.id);
    setOutboundActionErrors((prev) => {
      if (!(pay.id in prev)) return prev;
      const next = { ...prev };
      delete next[pay.id];
      return next;
    });

    try {
      const { data, error } = await supabase.rpc('enqueue_tally_outbound_payment', {
        p_payment_id: pay.id,
      });
      if (error) throw error;

      const result = data as {
        operation_id?: string;
        status?: string;
        idempotency_key?: string;
        already_enqueued?: boolean;
      } | null;

      if (result?.already_enqueued) {
        toast.info(`Payment is already queued for Tally (${result.status || 'pending'}).`);
      } else {
        toast.success(`Payment queued for Tally (${result?.status || 'pending'}).`);
      }

      await fetchData();
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null && 'message' in err
            ? String((err as { message: unknown }).message)
            : 'Failed to enqueue payment for Tally';
      setOutboundActionErrors((prev) => ({
        ...prev,
        [pay.id]: message,
      }));
      toast.error(message);
    } finally {
      setEnqueuingPaymentId(null);
    }
  };

  // Reverse payment using atomic database function
  const handleReversePayment = async (pay: Payment) => {
    if (!window.confirm(`Are you sure you want to reverse this payment of ${formatCurrency(pay.amount)}? The corresponding invoice balance will be reinstated.`)) {
      return;
    }

    try {
      const { error } = await supabase.rpc('reverse_payment_with_allocations', {
        p_payment_id: pay.id,
      });

      if (error) {
        if (error.message?.includes('Could not find') || error.code === 'PGRST202') {
          const { error: legacyErr } = await supabase.rpc('reverse_invoice_payment', {
            p_payment_id: pay.id,
          });
          if (legacyErr) throw legacyErr;
        } else {
          throw error;
        }
      }

      toast.success('Payment reversed and invoice balance recalculated.');
      fetchData();
      if (viewReceipt?.id === pay.id) setViewReceipt(null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to reverse payment';
      toast.error(msg);
    }
  };

  const handleOpenAllocate = (pay: Payment) => {
    const unalloc = Number(pay.unallocated_amount ?? (pay.invoice_id ? 0 : pay.amount));
    const customerOpenInvoices = invoices.filter(
      (i) =>
        i.customer_id === pay.customer_id &&
        i.status !== 'cancelled' &&
        Number(i.total_amount) - Number(i.paid_amount) > 0
    );
    setAllocPayment(pay);
    if (customerOpenInvoices.length > 0) {
      const first = customerOpenInvoices[0];
      const rem = Number(first.total_amount) - Number(first.paid_amount);
      setAllocInvoiceId(first.id);
      setAllocAmount(Math.min(unalloc, rem));
    } else {
      setAllocInvoiceId('');
      setAllocAmount(0);
    }
  };

  const handleConfirmAllocation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocPayment || !allocInvoiceId || allocAmount <= 0) return;

    setIsAllocating(true);
    try {
      const { error } = await supabase.rpc('allocate_existing_payment', {
        p_payment_id: allocPayment.id,
        p_invoice_id: allocInvoiceId,
        p_amount: allocAmount,
      });
      if (error) throw error;

      toast.success(`Allocated ${formatCurrency(allocAmount)} to invoice.`);
      setAllocPayment(null);
      fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to allocate payment';
      toast.error(msg);
    } finally {
      setIsAllocating(false);
    }
  };

  const handleExportExcel = () => {
    if (payments.length === 0) {
      toast.info('No payments to export');
      return;
    }
    const sheets = buildExportSheets('payments', {
      businessName: currentBusiness?.name || 'RecoverFlow',
      customers,
      invoices,
      payments,
    });
    exportSheetsToFile(sheets, 'RecoverFlow_Payments', 'xlsx');
    toast.success('Payments exported to Excel (.xlsx)');
  };

  // Export to CSV
  const handleExportCSV = () => {
    if (payments.length === 0) {
      toast.info('No payments to export');
      return;
    }

    const headers = ['Receipt ID', 'Date', 'Customer Name', 'Invoice #', 'Amount (INR)', 'Payment Method', 'UTR / Ref', 'Notes'];
    const rows = payments.map((p) => [
      p.id,
      p.payment_date,
      `"${p.customer?.name || ''}"`,
      p.invoice?.invoice_number || '',
      p.amount,
      p.payment_method,
      `"${p.transaction_reference || ''}"`,
      `"${p.notes || ''}"`,
    ]);

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `RecoverFlow_Payments_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('Payments CSV downloaded');
  };

  // Download PDF Receipt
  const generateReceiptPDF = (pay: Payment) => {
    try {
      const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: [148, 210], // A5 format for payment receipt
      });

      // Header
      doc.setFillColor(16, 185, 129); // Emerald
      doc.rect(0, 0, 148, 6, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(14);
      doc.setTextColor(15, 23, 42);
      doc.text(currentBusiness?.name || 'RecoverFlow Business', 12, 18);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.text(`GSTIN: ${currentBusiness?.gstin || 'Unregistered'} | Phone: ${currentBusiness?.phone || '-'}`, 12, 23);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.setTextColor(16, 185, 129);
      doc.text('PAYMENT RECEIPT', 136, 18, { align: 'right' });

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(15, 23, 42);
      doc.text(`Receipt Date: ${formatDate(pay.payment_date)}`, 136, 24, { align: 'right' });

      doc.setDrawColor(226, 232, 240);
      doc.line(12, 28, 136, 28);

      // Amount box
      doc.setFillColor(240, 253, 244);
      doc.roundedRect(12, 32, 124, 22, 2, 2, 'F');

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(21, 128, 61);
      doc.text('AMOUNT RECEIVED IN FULL SETTLEMENT:', 16, 38);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.setTextColor(21, 128, 61);
      doc.text(`Rs. ${Number(pay.amount).toFixed(2)}`, 16, 48);

      // Details Table
      let y = 62;
      const addRow = (label: string, val: string) => {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(100, 116, 139);
        doc.text(label, 14, y);

        doc.setFont('helvetica', 'bold');
        doc.setTextColor(15, 23, 42);
        doc.text(val, 134, y, { align: 'right' });

        doc.setDrawColor(241, 245, 249);
        doc.line(12, y + 2, 136, y + 2);
        y += 8;
      };

      addRow('Customer Name:', pay.customer?.name || 'Customer');
      if (pay.customer?.company_name) {
        addRow('Company / Firm:', pay.customer.company_name);
      }
      addRow('Invoice Adjusted:', pay.invoice?.invoice_number || 'General Settlement');
      addRow('Payment Mode:', pay.payment_method);
      addRow('Transaction / UTR:', pay.transaction_reference || 'N/A');
      if (pay.notes) {
        addRow('Remarks:', pay.notes);
      }

      // Footer
      y += 12;
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(8);
      doc.setTextColor(100, 116, 139);
      doc.text('This is a computer generated receipt. Thank you for prompt payment.', 74, y, { align: 'center' });

      doc.save(`Receipt_${pay.invoice?.invoice_number || 'Payment'}.pdf`);
      toast.success('Downloaded payment receipt PDF');
    } catch (err) {
      console.error('Error creating PDF:', err);
      toast.error('Failed to generate receipt');
    }
  };

  // Filtered payments
  const filteredPayments = useMemo(() => {
    return payments.filter((p) => {
      const matchesSearch =
        (p.customer?.name && p.customer.name.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (p.invoice?.invoice_number && p.invoice.invoice_number.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (p.transaction_reference && p.transaction_reference.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;
      if (methodFilter === 'all') return true;
      return p.payment_method === methodFilter;
    });
  }, [payments, searchQuery, methodFilter]);

  const totalCollected = useMemo(() => {
    return payments
      .filter((p) => !p.is_cancelled)
      .reduce((acc, p) => acc + Number(p.amount), 0);
  }, [payments]);

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Payment Settlements
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Log collections, issue payment receipts, and audit cash/UPI settlements against invoices
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportExcel}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Download className="w-3.5 h-3.5 mr-1.5" />
            Export Excel
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCSV}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Download className="w-3.5 h-3.5 mr-1.5" />
            Export CSV
          </Button>

          <Button
            onClick={handleOpenCreate}
            className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-9 rounded-lg shadow-sm gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            Record Payment
          </Button>
        </div>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="bg-white border-slate-200 rounded-2xl shadow-sm p-4">
          <span className="text-[10px] text-slate-500 uppercase tracking-wider font-semibold block">Total Collections Logged</span>
          <span className="text-2xl font-bold text-emerald-600 block mt-1">
            {formatCurrency(totalCollected)}
          </span>
          <span className="text-[11px] text-slate-500 mt-0.5 block">{payments.length} transactions total</span>
        </Card>

        <Card className="bg-white border-slate-200 rounded-2xl shadow-sm p-4">
          <span className="text-[10px] text-slate-500 uppercase tracking-wider font-semibold block">Latest Payment Date</span>
          <span className="text-lg font-bold text-slate-900 block mt-1">
            {payments[0] ? formatDate(payments[0].payment_date) : '-'}
          </span>
          <span className="text-[11px] text-slate-500 mt-0.5 block font-mono">
            {payments[0]?.transaction_reference || 'Up to date'}
          </span>
        </Card>

        <Card className="bg-white border-slate-200 rounded-2xl shadow-sm p-4">
          <span className="text-[10px] text-slate-500 uppercase tracking-wider font-semibold block">Primary Mode</span>
          <span className="text-lg font-bold text-blue-600 block mt-1">
            UPI & Direct Bank Transfer
          </span>
          <span className="text-[11px] text-slate-500 mt-0.5 block">Standard Indian SMB settlement</span>
        </Card>
      </div>

      {/* Search and Filters Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white p-3 rounded-2xl border border-slate-200/80 shadow-xs">
        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
          <Input
            placeholder="Search by customer, invoice #, or UTR..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 text-xs h-9 rounded-xl border-slate-200"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
          {['all', 'UPI', 'Bank Transfer', 'Cash', 'Cheque'].map((mode) => (
            <button
              key={mode}
              onClick={() => setMethodFilter(mode)}
              className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all ${
                methodFilter === mode
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      {/* Payment Records Table */}
      <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200/80 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <tr>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Invoice #</th>
                  <th className="py-3 px-4">Payment Mode</th>
                  <th className="py-3 px-4">UTR / Transaction Ref</th>
                  <th className="py-3 px-4 text-right">Amount Received</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-sans">
                {filteredPayments.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="text-center py-12 text-slate-400">
                      No payment settlements found.
                    </td>
                  </tr>
                ) : (
                  filteredPayments.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4 text-slate-600 font-sans">
                        {formatDate(p.payment_date)}
                      </td>

                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">{p.customer?.name}</div>
                        {p.customer?.company_name && (
                          <div className="text-[11px] text-slate-500 truncate max-w-xs">
                            {p.customer.company_name}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-4 font-mono font-medium text-blue-600">
                        {(() => {
                          if (p.is_cancelled) {
                            return (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-600 line-through font-sans">
                                Cancelled ({p.cancel_reason || 'Tally'})
                              </span>
                            );
                          }
                          const allocs = p.allocations || [];
                          const allocLabels =
                            allocs.length > 0
                              ? allocs
                                  .map((a) => a.invoice?.invoice_number || 'Invoice')
                                  .join(', ')
                              : p.invoice?.invoice_number || '';
                          const unallocAmt = Number(
                            p.unallocated_amount !== undefined
                              ? p.unallocated_amount
                              : p.invoice_id || allocs.length > 0
                                ? 0
                                : p.amount
                          );

                          return (
                            <div className="space-y-1">
                              {allocLabels && <div>{allocLabels}</div>}
                              {p.source === 'tally' && p.manually_edited_after_sync && (
                                <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 font-sans">
                                  Protected Manual Edit
                                </span>
                              )}
                              {(unallocAmt > 0 || !allocLabels) && (
                                <div className="flex items-center gap-1.5 font-sans">
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                                    Unallocated ({formatCurrency(unallocAmt)})
                                  </span>
                                  {unallocAmt > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenAllocate(p)}
                                      className="text-[11px] font-semibold text-blue-600 hover:underline"
                                    >
                                      Allocate
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      <td className="py-3 px-4">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700">
                          {p.payment_method}
                        </span>
                      </td>

                      <td className="py-3 px-4 font-mono text-slate-600 text-[11px]">
                        {p.transaction_reference || '-'}
                      </td>

                      <td className={`py-3 px-4 text-right font-bold font-sans ${p.is_cancelled ? 'text-slate-400 line-through' : 'text-emerald-600'}`}>
                        +{formatCurrency(p.amount)}
                      </td>

                      <td className="py-3 px-4 text-right">
                        <div className="flex flex-col items-end gap-1">
                          <div className="flex items-center justify-end gap-1">
                            {isOutboundEligible(p) && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => handlePushToTally(p)}
                                disabled={enqueuingPaymentId === p.id}
                                className="h-7 px-2 text-[11px] font-medium text-indigo-700 border-indigo-200 hover:bg-indigo-50 rounded-lg disabled:opacity-50"
                                title="Push to Tally"
                              >
                                {enqueuingPaymentId === p.id ? (
                                  <>
                                    <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                                    Pushing...
                                  </>
                                ) : (
                                  <>
                                    <Send className="w-3 h-3 mr-1" />
                                    Push to Tally
                                  </>
                                )}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => generateReceiptPDF(p)}
                              disabled={!!p.is_cancelled}
                              className="h-7 w-7 p-0 text-slate-600 hover:bg-slate-100 rounded-lg disabled:opacity-40"
                              title="Download Receipt"
                            >
                              <Receipt className="w-3.5 h-3.5" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleReversePayment(p)}
                              disabled={!!p.is_cancelled}
                              className="h-7 w-7 p-0 text-rose-500 hover:bg-rose-50 rounded-lg disabled:opacity-40"
                              title="Reverse Payment"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </div>
                          {(() => {
                            const persistedOp = outboundOperations[p.id];
                            if (persistedOp) {
                              const pres = getOutboundStatusPresentation(persistedOp);
                              const toneClass =
                                pres.tone === 'success'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : pres.tone === 'info'
                                    ? 'bg-sky-50 text-sky-700 border-sky-200'
                                    : pres.tone === 'warning'
                                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                                      : pres.tone === 'error'
                                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                                        : 'bg-slate-100 text-slate-700 border-slate-200';
                              return (
                                <span
                                  title={pres.tooltip}
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium ${toneClass}`}
                                >
                                  {pres.tone === 'success' && <CheckCircle2 className="w-3 h-3 shrink-0" />}
                                  {pres.tone === 'info' && <Loader2 className="w-3 h-3 shrink-0 animate-spin" />}
                                  {pres.tone === 'warning' && <AlertTriangle className="w-3 h-3 shrink-0" />}
                                  {pres.tone === 'error' && <XCircle className="w-3 h-3 shrink-0" />}
                                  {pres.tone === 'neutral' && <Clock className="w-3 h-3 shrink-0" />}
                                  <span>
                                    {pres.label}
                                    {pres.detail ? ` · ${pres.detail}` : ''}
                                  </span>
                                </span>
                              );
                            }
                            if (outboundEntitled && outboundStatusLoading) {
                              return (
                                <span className="text-[10px] font-medium text-slate-400">
                                  Checking Tally status...
                                </span>
                              );
                            }
                            if (outboundEntitled && outboundStatusError) {
                              return (
                                <span className="text-[10px] font-medium text-amber-700">
                                  {outboundStatusError}
                                </span>
                              );
                            }
                            return null;
                          })()}
                          {outboundActionErrors[p.id] && (
                            <span className="text-[10px] font-medium text-rose-600">
                              {outboundActionErrors[p.id]}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* Record Payment Dialog */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="max-w-md bg-white rounded-2xl p-6 border-slate-200">
          <DialogHeader className="border-b border-slate-100 pb-3">
            <DialogTitle className="text-base font-bold text-slate-900 flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-emerald-600" />
              <span>Record Customer Payment</span>
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Select the invoice to settle and enter transaction details
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSavePayment} className="space-y-4 pt-2">
            <div className="space-y-1">
              <Label className="text-xs font-semibold text-slate-700">Select Invoice to Settle *</Label>
              <Select value={selectedInvoiceId} onValueChange={handleInvoiceChange}>
                <SelectTrigger className="text-xs h-9 rounded-lg">
                  <SelectValue placeholder="Select invoice" />
                </SelectTrigger>
                <SelectContent className="max-h-56">
                  {invoices
                    .filter((i) => Number(i.total_amount) - Number(i.paid_amount) > 0)
                    .map((inv) => {
                      const bal = Number(inv.total_amount) - Number(inv.paid_amount);
                      return (
                        <SelectItem key={inv.id} value={inv.id}>
                          {inv.invoice_number} • {inv.customer?.name} (Due: {formatCurrency(bal)})
                        </SelectItem>
                      );
                    })}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="payAmt" className="text-xs font-semibold text-slate-700">
                  Amount Received (₹) *
                </Label>
                <Input
                  id="payAmt"
                  type="number"
                  step="0.01"
                  required
                  value={amount}
                  onChange={(e) => setAmount(Number(e.target.value))}
                  className="text-xs h-9 rounded-lg font-mono font-bold text-emerald-600"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="payDate" className="text-xs font-semibold text-slate-700">
                  Payment Date *
                </Label>
                <Input
                  id="payDate"
                  type="date"
                  required
                  value={paymentDate}
                  onChange={(e) => setPaymentDate(e.target.value)}
                  className="text-xs h-9 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-slate-700">Payment Channel</Label>
                <Select value={paymentMethod} onValueChange={(val: any) => setPaymentMethod(val)}>
                  <SelectTrigger className="text-xs h-9 rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="UPI">UPI (GooglePay / PhonePe)</SelectItem>
                    <SelectItem value="Bank Transfer">NEFT / RTGS Transfer</SelectItem>
                    <SelectItem value="Cash">Cash Handover</SelectItem>
                    <SelectItem value="Cheque">Bank Cheque</SelectItem>
                    <SelectItem value="Other">Other Mode</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <Label htmlFor="txRef" className="text-xs font-semibold text-slate-700">
                  UTR / Reference #
                </Label>
                <Input
                  id="txRef"
                  placeholder="e.g. UTR / Cheque No."
                  value={txRef}
                  onChange={(e) => setTxRef(e.target.value)}
                  className="text-xs h-9 rounded-lg font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="notes" className="text-xs font-semibold text-slate-700">
                Payment Notes
              </Label>
              <Input
                id="notes"
                placeholder="Optional notes or remarks"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="text-xs h-9 rounded-lg"
              />
            </div>

            <DialogFooter className="pt-3 border-t border-slate-100">
              <Button type="button" variant="outline" size="sm" onClick={() => setIsFormOpen(false)} className="text-xs">
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isSaving}
                className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs"
              >
                {isSaving ? 'Processing...' : 'Confirm Payment'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Allocate Unallocated Receipt Dialog */}
      <Dialog open={!!allocPayment} onOpenChange={() => setAllocPayment(null)}>
        <DialogContent className="max-w-md bg-white rounded-2xl p-6 border-slate-200">
          {allocPayment && (
            <>
              <DialogHeader className="border-b border-slate-100 pb-3">
                <DialogTitle className="text-base font-bold text-slate-900">
                  Allocate Unallocated Receipt
                </DialogTitle>
                <DialogDescription className="text-xs text-slate-500">
                  Assign funds from {allocPayment.customer?.name} ({formatCurrency(Number(allocPayment.unallocated_amount ?? allocPayment.amount))} unallocated) to an open invoice
                </DialogDescription>
              </DialogHeader>

              <form onSubmit={handleConfirmAllocation} className="space-y-4 pt-2">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Target Invoice *</Label>
                  <Select
                    value={allocInvoiceId}
                    onValueChange={(val) => {
                      setAllocInvoiceId(val);
                      const inv = invoices.find((i) => i.id === val);
                      if (inv) {
                        const rem = Number(inv.total_amount) - Number(inv.paid_amount);
                        const unalloc = Number(allocPayment.unallocated_amount ?? allocPayment.amount);
                        setAllocAmount(Math.min(unalloc, rem));
                      }
                    }}
                  >
                    <SelectTrigger className="text-xs h-9 rounded-lg">
                      <SelectValue placeholder="Select customer invoice" />
                    </SelectTrigger>
                    <SelectContent>
                      {invoices
                        .filter(
                          (i) =>
                            i.customer_id === allocPayment.customer_id &&
                            i.status !== 'cancelled' &&
                            Number(i.total_amount) - Number(i.paid_amount) > 0
                        )
                        .map((i) => {
                          const rem = Number(i.total_amount) - Number(i.paid_amount);
                          return (
                            <SelectItem key={i.id} value={i.id} className="text-xs">
                              {i.invoice_number} (Due {formatDate(i.due_date)}) — Bal: {formatCurrency(rem)}
                            </SelectItem>
                          );
                        })}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Allocation Amount (INR) *</Label>
                  <Input
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={allocAmount}
                    onChange={(e) => setAllocAmount(Number(e.target.value))}
                    className="text-xs h-9 rounded-lg font-mono font-bold text-emerald-700"
                    required
                  />
                </div>

                <DialogFooter className="pt-3 border-t border-slate-100">
                  <Button type="button" variant="outline" size="sm" onClick={() => setAllocPayment(null)} className="text-xs">
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={isAllocating || !allocInvoiceId || allocAmount <= 0}
                    className="bg-blue-600 hover:bg-blue-700 text-white text-xs"
                  >
                    {isAllocating ? 'Allocating...' : 'Confirm Allocation'}
                  </Button>
                </DialogFooter>
              </form>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};
