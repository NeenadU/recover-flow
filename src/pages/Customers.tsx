import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import {
  Customer,
  CustomerOpeningBalance,
  Invoice,
  Payment,
  FollowUp,
  TallyConnectionStatus,
  TallyCustomerSourceMappingSummary,
  TallyOutboundOperationSummary,
} from '@/types/database';
import {
  type ActiveTallyConnectionRef,
  selectRelevantTallyConnection,
} from '@/lib/tally/outboundPaymentStatus';
import {
  canShowPushCustomerToTally,
  getOutboundCustomerStatusPresentation,
  selectAuthoritativeOutboundCustomerOperations,
  selectCustomerSourceMappings,
} from '@/lib/tally/outboundCustomerStatus';
import { formatCurrency, formatDate, formatDateTime, getBusinessLocalDateStr, isInvoiceOverdue } from '@/lib/formatters';
import { buildExportSheets, exportSheetsToFile } from '@/lib/spreadsheet/exporter';
import { WhatsAppReminderModal } from '@/components/modals/WhatsAppReminderModal';
import { CsvImportModal } from '@/components/modals/CsvImportModal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import {
  Plus,
  Search,
  MoreVertical,
  Phone,
  Mail,
  Building,
  CreditCard,
  MessageSquare,
  FileText,
  Trash2,
  Edit,
  ArrowDownLeft,
  ArrowUpRight,
  UserCheck,
  Upload,
  Download,
  Send,
  Loader2,
  CheckCircle2,
  Clock,
  AlertTriangle,
  XCircle,
} from 'lucide-react';

export const CustomersPage: React.FC = () => {
  const { currentBusiness, settings } = useAuth();
  const businessTimeZone = settings?.timezone || 'Asia/Kolkata';
  const [searchParams, setSearchParams] = useSearchParams();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [openingBalances, setOpeningBalances] = useState<CustomerOpeningBalance[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'outstanding' | 'overdue'>('all');

  // Customer Add/Edit Dialog state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formData, setFormData] = useState({
    name: '',
    company_name: '',
    phone: '',
    email: '',
    billing_address: '',
    gstin: '',
    credit_limit: 100000,
    payment_terms_days: 30,
    notes: '',
  });

  // Customer Ledger Detail View Modal
  const [viewCustomer, setViewCustomer] = useState<Customer | null>(null);
  const [customerFollowUps, setCustomerFollowUps] = useState<FollowUp[]>([]);

  // CSV Import Modal state
  const [isImportOpen, setIsImportOpen] = useState(false);

  // WhatsApp reminder modal
  const [reminderTarget, setReminderTarget] = useState<Customer | null>(null);

  // Tally Outbound Entitlement & Persisted Customer Sync State
  const [outboundEntitled, setOutboundEntitled] = useState(false);
  const [enqueuingCustomerId, setEnqueuingCustomerId] = useState<string | null>(null);
  const [activeTallyConnection, setActiveTallyConnection] = useState<ActiveTallyConnectionRef | null>(null);
  const [outboundCustomerOps, setOutboundCustomerOps] = useState<
    Record<string, TallyOutboundOperationSummary>
  >({});
  const [customerSourceMappings, setCustomerSourceMappings] = useState<
    Record<string, TallyCustomerSourceMappingSummary>
  >({});
  const [outboundStatusLoading, setOutboundStatusLoading] = useState(true);
  const [outboundStatusError, setOutboundStatusError] = useState<string | null>(null);
  const [outboundActionErrors, setOutboundActionErrors] = useState<Record<string, string>>({});
  const fetchRequestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setOutboundEntitled(false);
    setActiveTallyConnection(null);
    setOutboundCustomerOps({});
    setCustomerSourceMappings({});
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

  const fetchCustomerData = useCallback(async () => {
    const requestId = ++fetchRequestIdRef.current;

    if (!currentBusiness) {
      setCustomers([]);
      setInvoices([]);
      setPayments([]);
      setOpeningBalances([]);
      setActiveTallyConnection(null);
      setOutboundCustomerOps({});
      setCustomerSourceMappings({});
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
      const [custRes, invRes, payRes, opRes, connRes, outOpRes, mapRes] = await Promise.all([
        supabase
          .from('customers')
          .select('*')
          .eq('business_id', targetBusinessId)
          .order('name'),
        supabase
          .from('invoices')
          .select('*')
          .eq('business_id', targetBusinessId),
        supabase
          .from('payments')
          .select('*')
          .eq('business_id', targetBusinessId),
        supabase
          .from('customer_opening_balances')
          .select('*')
          .eq('business_id', targetBusinessId),
        supabase
          .from('integration_connections')
          .select('id, provider, status, external_company_id')
          .eq('business_id', targetBusinessId)
          .in('provider', ['tally', 'tallyprime']),
        supabase
          .from('tally_outbound_operations')
          .select('id, payment_id, customer_id, operation_type, connection_id, external_company_id, status, tally_voucher_number, tally_ledger_guid, tally_ledger_name, completed_at, verified_at, updated_at, created_at')
          .eq('business_id', targetBusinessId)
          .eq('operation_type', 'create_customer_ledger'),
        supabase
          .from('source_mappings')
          .select('id, internal_record_id, connection_id, external_company_id, external_id, external_reference')
          .eq('business_id', targetBusinessId)
          .eq('entity_type', 'customer'),
      ]);

      if (requestId !== fetchRequestIdRef.current) return;

      if (custRes.error) throw custRes.error;
      if (invRes.error) throw invRes.error;
      if (payRes.error) throw payRes.error;

      const custData = custRes.data || [];
      const invData = invRes.data || [];
      const payData = payRes.data || [];

      setInvoices(invData as Invoice[]);
      setPayments(payData as Payment[]);

      if (!opRes.error && opRes.data) {
        setOpeningBalances(opRes.data as CustomerOpeningBalance[]);
      } else {
        setOpeningBalances([]);
      }

      if (connRes.error || outOpRes.error || mapRes.error) {
        console.error('Error fetching Tally customer outbound status:', connRes.error || outOpRes.error || mapRes.error);
        setActiveTallyConnection(null);
        setOutboundCustomerOps({});
        setCustomerSourceMappings({});
        setOutboundStatusError('Tally sync status unavailable');
      } else {
        const relevantConn = selectRelevantTallyConnection(
          (connRes.data || []) as Array<{
            id: string;
            provider: string;
            status: TallyConnectionStatus;
            external_company_id: string | null;
          }>
        );
        setActiveTallyConnection(relevantConn);
        setOutboundCustomerOps(
          selectAuthoritativeOutboundCustomerOperations(
            (outOpRes.data || []) as TallyOutboundOperationSummary[],
            relevantConn
          )
        );
        setCustomerSourceMappings(
          selectCustomerSourceMappings(
            (mapRes.data || []) as TallyCustomerSourceMappingSummary[],
            relevantConn
          )
        );
        setOutboundStatusError(null);
      }

      // Compute live balances per customer from ledger
      const todayStr = getBusinessLocalDateStr(businessTimeZone);
      const computedList = (custData as Customer[]).map((c) => {
        let totalInv = 0;
        let totalPaid = 0;
        let overdueAmt = 0;

        invData.forEach((inv) => {
          if (inv.customer_id === c.id && inv.status !== 'cancelled' && inv.status !== 'draft') {
            totalInv += Number(inv.total_amount);
            totalPaid += Number(inv.paid_amount);
            const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
            if (isInvoiceOverdue(inv, businessTimeZone, todayStr)) {
              overdueAmt += remaining;
            }
          }
        });

        return {
          ...c,
          total_invoiced: totalInv,
          total_paid: totalPaid,
          outstanding_balance: Math.max(0, totalInv - totalPaid),
          overdue_amount: overdueAmt,
        };
      });

      setCustomers(computedList);
    } catch (err) {
      if (requestId !== fetchRequestIdRef.current) return;
      console.error('Error fetching customers:', err);
      toast.error('Failed to load customer list');
      setActiveTallyConnection(null);
      setOutboundCustomerOps({});
      setCustomerSourceMappings({});
      setOutboundStatusError('Tally sync status unavailable');
    } finally {
      if (requestId === fetchRequestIdRef.current) {
        setOutboundStatusLoading(false);
        setLoading(false);
      }
    }
  }, [currentBusiness, businessTimeZone]);

  useEffect(() => {
    fetchCustomerData();
  }, [fetchCustomerData]);

  // Open modal if URL query param ?action=new exists
  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleOpenCreate();
      setSearchParams({});
    }
  }, [searchParams, setSearchParams]);

  const isCustomerOutboundEligible = useCallback(
    (cust: Customer): boolean =>
      canShowPushCustomerToTally({
        customer: cust,
        currentBusinessId: currentBusiness?.id,
        outboundEntitled,
        outboundStatusLoading,
        outboundStatusError,
        activeConnection: activeTallyConnection,
        operation: outboundCustomerOps[cust.id],
        mapping: customerSourceMappings[cust.id],
      }),
    [
      outboundEntitled,
      currentBusiness?.id,
      outboundStatusLoading,
      outboundStatusError,
      activeTallyConnection,
      outboundCustomerOps,
      customerSourceMappings,
    ]
  );

  const handlePushCustomerToTally = async (cust: Customer) => {
    if (!isCustomerOutboundEligible(cust) || enqueuingCustomerId) return;
    setEnqueuingCustomerId(cust.id);
    setOutboundActionErrors((prev) => {
      if (!(cust.id in prev)) return prev;
      const next = { ...prev };
      delete next[cust.id];
      return next;
    });

    try {
      const { data, error } = await supabase.rpc('enqueue_tally_outbound_customer', {
        p_customer_id: cust.id,
      });
      if (error) throw error;

      const result = data as {
        status?: string;
        already_enqueued?: boolean;
      } | null;

      if (result?.already_enqueued) {
        toast.info(`Customer is already queued for Tally (${result.status || 'pending'}).`);
      } else {
        toast.success(`Customer queued for Tally (${result?.status || 'pending'}).`);
      }

      await fetchCustomerData();
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null && 'message' in err
            ? String((err as { message: unknown }).message)
            : 'Failed to enqueue customer for Tally';
      setOutboundActionErrors((prev) => ({
        ...prev,
        [cust.id]: message,
      }));
      toast.error(message);
    } finally {
      setEnqueuingCustomerId(null);
    }
  };

  const handleOpenCreate = () => {
    setEditingCustomer(null);
    setFormData({
      name: '',
      company_name: '',
      phone: '',
      email: '',
      billing_address: '',
      gstin: '',
      credit_limit: 100000,
      payment_terms_days: 30,
      notes: '',
    });
    setIsFormOpen(true);
  };

  const handleOpenEdit = (customer: Customer) => {
    setEditingCustomer(customer);
    setFormData({
      name: customer.name,
      company_name: customer.company_name || '',
      phone: customer.phone,
      email: customer.email || '',
      billing_address: customer.billing_address || '',
      gstin: customer.gstin || '',
      credit_limit: customer.credit_limit || 0,
      payment_terms_days: customer.payment_terms_days || 30,
      notes: customer.notes || '',
    });
    setIsFormOpen(true);
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness) return;

    if (!formData.name.trim() || !formData.phone.trim()) {
      toast.error('Customer name and phone number are required');
      return;
    }

    try {
      if (editingCustomer) {
        const nextCore = {
          name: formData.name.trim(),
          company_name: formData.company_name.trim() || null,
          phone: formData.phone.trim(),
          email: formData.email.trim() || null,
          billing_address: formData.billing_address.trim() || null,
          gstin: formData.gstin.trim().toUpperCase() || null,
          credit_limit: Number(formData.credit_limit) || 0,
          payment_terms_days: Number(formData.payment_terms_days) || 30,
          notes: formData.notes.trim() || null,
          updated_at: new Date().toISOString(),
        };

        const trackedFields = ['name', 'company_name', 'phone', 'email', 'billing_address', 'gstin', 'notes'] as const;
        const nextSources = { ...(editingCustomer.field_sources || {}) };
        const nextEdited = new Set<string>(editingCustomer.manually_edited_fields || []);
        trackedFields.forEach((f) => {
          const prevVal = editingCustomer[f] ?? null;
          const nextVal = nextCore[f] ?? null;
          if (prevVal !== nextVal) {
            nextSources[f] = 'manual';
            nextEdited.add(f);
          }
        });

        const { error } = await supabase
          .from('customers')
          .update({
            ...nextCore,
            field_sources: nextSources,
            manually_edited_fields: Array.from(nextEdited),
          })
          .eq('id', editingCustomer.id);

        if (error) {
          if (error.code === 'PGRST204' || error.message?.includes('Could not find')) {
            const { error: fallbackErr } = await supabase
              .from('customers')
              .update(nextCore)
              .eq('id', editingCustomer.id);
            if (fallbackErr) throw fallbackErr;
          } else {
            throw error;
          }
        }
        toast.success('Customer details updated');
      } else {
        const { error } = await supabase.from('customers').insert({
          business_id: currentBusiness.id,
          name: formData.name.trim(),
          company_name: formData.company_name.trim() || null,
          phone: formData.phone.trim(),
          email: formData.email.trim() || null,
          billing_address: formData.billing_address.trim() || null,
          gstin: formData.gstin.trim().toUpperCase() || null,
          credit_limit: Number(formData.credit_limit) || 0,
          payment_terms_days: Number(formData.payment_terms_days) || 30,
          notes: formData.notes.trim() || null,
        });

        if (error) throw error;
        toast.success('New customer account created');
      }

      setIsFormOpen(false);
      fetchCustomerData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save customer';
      toast.error(msg);
    }
  };

  const handleDeleteCustomer = async (customer: Customer) => {
    if (customer.source === 'tally' || customer.source === 'tally_agent') {
      toast.error('Tally-synced customer accounts cannot be deleted manually.');
      return;
    }

    const hasInvoices = invoices.some((i) => i.customer_id === customer.id);
    if (hasInvoices) {
      toast.error('Cannot delete customer with existing invoices. Cancel or delete their invoices first to protect ledger integrity.');
      return;
    }

    if (!window.confirm(`Are you sure you want to remove ${customer.name}? This cannot be undone.`)) {
      return;
    }

    try {
      const { error } = await supabase.from('customers').delete().eq('id', customer.id);
      if (error) throw error;
      toast.success('Customer removed');
      fetchCustomerData();
      if (viewCustomer?.id === customer.id) {
        setViewCustomer(null);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete customer';
      toast.error(msg);
    }
  };

  const handleOpenLedger = async (customer: Customer) => {
    setViewCustomer(customer);
    // Fetch follow-up history
    const { data: followUps } = await supabase
      .from('follow_ups')
      .select('*')
      .eq('customer_id', customer.id)
      .order('reminder_date', { ascending: false });

    setCustomerFollowUps((followUps || []) as FollowUp[]);
  };

  // Filtered customer list
  const filteredCustomers = useMemo(() => {
    return customers.filter((c) => {
      const matchesSearch =
        c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (c.company_name && c.company_name.toLowerCase().includes(searchQuery.toLowerCase())) ||
        c.phone.includes(searchQuery) ||
        (c.gstin && c.gstin.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;

      if (filterType === 'outstanding') {
        return (c.outstanding_balance || 0) > 0;
      }
      if (filterType === 'overdue') {
        return (c.overdue_amount || 0) > 0;
      }

      return true;
    });
  }, [customers, searchQuery, filterType]);

  // Chronological Ledger calculation for viewCustomer
  const customerLedger = useMemo(() => {
    if (!viewCustomer) return [];

    type LedgerEntry = {
      id: string;
      date: string;
      type: 'OPENING' | 'INVOICE' | 'PAYMENT';
      reference: string;
      description: string;
      debit: number;
      credit: number;
      balance: number;
    };

    const entries: LedgerEntry[] = [];

    openingBalances
      .filter((o) => o.customer_id === viewCustomer.id)
      .forEach((op) => {
        entries.push({
          id: op.id,
          date: op.effective_date,
          type: 'OPENING',
          reference: 'Opening Balance',
          description: op.description || 'Brought forward opening balance',
          debit: op.direction === 'debit' ? Number(op.amount) : 0,
          credit: op.direction === 'credit' ? Number(op.amount) : 0,
          balance: 0,
        });
      });

    invoices
      .filter((i) => i.customer_id === viewCustomer.id && i.status !== 'cancelled')
      .forEach((inv) => {
        entries.push({
          id: inv.id,
          date: inv.invoice_date,
          type: 'INVOICE',
          reference: inv.invoice_number,
          description: inv.description || 'Sales Invoice',
          debit: Number(inv.total_amount),
          credit: 0,
          balance: 0,
        });
      });

    payments
      .filter((p) => p.customer_id === viewCustomer.id && !p.is_cancelled)
      .forEach((pay) => {
        entries.push({
          id: pay.id,
          date: pay.payment_date,
          type: 'PAYMENT',
          reference: pay.transaction_reference || 'Payment',
          description: `Settlement via ${pay.payment_method}`,
          debit: 0,
          credit: Number(pay.amount),
          balance: 0,
        });
      });

    // Sort chronologically
    entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    // Calculate running balance
    let running = 0;
    entries.forEach((item) => {
      running += item.debit - item.credit;
      item.balance = running;
    });

    return entries.reverse(); // Newest first for visual display
  }, [viewCustomer, invoices, payments, openingBalances]);

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Customer Directory & Ledgers
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Manage wholesale clients, monitor outstanding balances, and inspect debit/credit ledger accounts
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (customers.length === 0) {
                toast.info('No customers to export');
                return;
              }
              const sheets = buildExportSheets('customers', {
                businessName: currentBusiness?.name || 'RecoverFlow',
                customers,
                invoices,
                payments,
                openingBalances,
                businessTimeZone,
              });
              exportSheetsToFile(sheets, 'RecoverFlow_Customers', 'xlsx');
              toast.success('Customers exported to Excel (.xlsx)');
            }}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Download className="w-3.5 h-3.5 mr-1.5" />
            Export Excel
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setIsImportOpen(true)}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Upload className="w-3.5 h-3.5 mr-1.5 text-blue-600" />
            Import Excel / CSV
          </Button>

          <Button
            onClick={handleOpenCreate}
            className="bg-blue-600 hover:bg-blue-700 text-white text-xs h-9 rounded-lg shadow-sm gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Customer
          </Button>
        </div>
      </div>

      {/* Search and Filters Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white p-3 rounded-2xl border border-slate-200/80 shadow-xs">
        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
          <Input
            placeholder="Search by name, company, phone, GSTIN..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 text-xs h-9 rounded-xl border-slate-200"
          />
        </div>

        <div className="flex items-center gap-1.5 w-full sm:w-auto">
          <button
            onClick={() => setFilterType('all')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all ${
              filterType === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            All ({customers.length})
          </button>
          <button
            onClick={() => setFilterType('outstanding')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all ${
              filterType === 'outstanding' ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            With Balance ({customers.filter((c) => (c.outstanding_balance || 0) > 0).length})
          </button>
          <button
            onClick={() => setFilterType('overdue')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all ${
              filterType === 'overdue' ? 'bg-rose-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            Overdue ({customers.filter((c) => (c.overdue_amount || 0) > 0).length})
          </button>
        </div>
      </div>

      {/* Customer Table */}
      <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200/80 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <tr>
                  <th className="py-3 px-4">Customer / Firm</th>
                  <th className="py-3 px-4">Contact</th>
                  <th className="py-3 px-4 text-right">Total Invoiced</th>
                  <th className="py-3 px-4 text-right">Collected</th>
                  <th className="py-3 px-4 text-right">Outstanding</th>
                  <th className="py-3 px-4 text-right">Overdue</th>
                  <th className="py-3 px-4 text-center">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-sans">
                {filteredCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="text-center py-12 text-slate-400">
                      No customers found matching your criteria.
                    </td>
                  </tr>
                ) : (
                  filteredCustomers.map((cust) => {
                    const outstanding = cust.outstanding_balance || 0;
                    const overdue = cust.overdue_amount || 0;

                    return (
                      <tr
                        key={cust.id}
                        onClick={() => handleOpenLedger(cust)}
                        className="hover:bg-slate-50/80 transition-colors cursor-pointer group"
                      >
                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-1.5">
                            <span>{cust.name}</span>
                          </div>
                          {cust.company_name && (
                            <div className="text-[11px] text-slate-500 truncate max-w-xs">
                              {cust.company_name}
                            </div>
                          )}
                          {cust.gstin && (
                            <div className="text-[10px] text-slate-400 font-mono">
                              GST: {cust.gstin}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <div className="font-mono text-slate-800">{cust.phone}</div>
                          {cust.email && (
                            <div className="text-[10px] text-slate-400 truncate max-w-[140px]">
                              {cust.email}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right text-slate-700">
                          {formatCurrency(cust.total_invoiced)}
                        </td>

                        <td className="py-3 px-4 text-right font-medium text-emerald-600">
                          {formatCurrency(cust.total_paid)}
                        </td>

                        <td className="py-3 px-4 text-right font-bold text-slate-900">
                          <div>{formatCurrency(outstanding)}</div>
                          {cust.is_unreconciled && Number(cust.unreconciled_outstanding || 0) > 0 && (
                            <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[9px] font-semibold bg-amber-100 text-amber-800">
                              Unreconciled: {formatCurrency(Number(cust.unreconciled_outstanding))}
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right font-bold text-rose-600">
                          {overdue > 0 ? formatCurrency(overdue) : '-'}
                        </td>

                        <td className="py-3 px-4 text-center">
                          {overdue > 0 ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700">
                              Overdue
                            </span>
                          ) : outstanding > 0 ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                              Pending
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                              Cleared
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right" onClick={(e) => e.stopPropagation()}>
                          <div className="flex flex-col items-end gap-1">
                            <div className="flex items-center justify-end gap-1">
                              {isCustomerOutboundEligible(cust) && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handlePushCustomerToTally(cust)}
                                  disabled={enqueuingCustomerId === cust.id}
                                  className="h-7 px-2 text-[11px] font-medium text-indigo-700 border-indigo-200 hover:bg-indigo-50 rounded-lg disabled:opacity-50"
                                  title="Push Customer to Tally"
                                >
                                  {enqueuingCustomerId === cust.id ? (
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
                              {outstanding > 0 && (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setReminderTarget(cust)}
                                className="h-7 w-7 p-0 text-[#25D366] hover:bg-emerald-50 rounded-lg"
                                title="Send WhatsApp Reminder"
                              >
                                <MessageSquare className="w-3.5 h-3.5 fill-current" />
                              </Button>
                            )}

                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" className="h-7 w-7 p-0 rounded-lg">
                                  <MoreVertical className="w-3.5 h-3.5 text-slate-500" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="text-xs">
                                <DropdownMenuItem onClick={() => handleOpenLedger(cust)}>
                                  <FileText className="w-3.5 h-3.5 mr-2" />
                                  View Statement / Ledger
                                </DropdownMenuItem>
                                <DropdownMenuItem onClick={() => handleOpenEdit(cust)}>
                                  <Edit className="w-3.5 h-3.5 mr-2" />
                                  Edit Customer Details
                                </DropdownMenuItem>
                                {cust.source !== 'tally' && cust.source !== 'tally_agent' ? (
                                  <DropdownMenuItem
                                    onClick={() => handleDeleteCustomer(cust)}
                                    className="text-rose-600"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 mr-2" />
                                    Delete Account
                                  </DropdownMenuItem>
                                ) : (
                                  <DropdownMenuItem
                                    disabled
                                    className="text-slate-400"
                                    title="Managed by Tally sync"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 mr-2" />
                                    Delete Locked (Tally)
                                  </DropdownMenuItem>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                            </div>
                            {(() => {
                              const pres = getOutboundCustomerStatusPresentation(
                                outboundCustomerOps[cust.id],
                                customerSourceMappings[cust.id]
                              );
                              if (pres) {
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
                            {outboundActionErrors[cust.id] && (
                              <span className="text-[10px] font-medium text-rose-600">
                                {outboundActionErrors[cust.id]}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* Customer Add / Edit Modal */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="max-w-xl bg-white rounded-2xl p-6 border-slate-200">
          <DialogHeader className="border-b border-slate-100 pb-3">
            <DialogTitle className="text-base font-bold text-slate-900">
              {editingCustomer ? 'Edit Customer Information' : 'Add New Customer Account'}
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Enter customer trade details and credit limits for your receivables ledger
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveCustomer} className="space-y-4 pt-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="custName" className="text-xs font-semibold text-slate-700">
                  Contact / Person Name *
                </Label>
                <Input
                  id="custName"
                  required
                  placeholder="e.g. Rajesh Sharma"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  className="text-xs h-9 rounded-lg"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="companyName" className="text-xs font-semibold text-slate-700">
                  Firm / Company Name
                </Label>
                <Input
                  id="companyName"
                  placeholder="e.g. Sharma Electricals"
                  value={formData.company_name}
                  onChange={(e) => setFormData({ ...formData, company_name: e.target.value })}
                  className="text-xs h-9 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="custPhone" className="text-xs font-semibold text-slate-700">
                  Phone / WhatsApp Number *
                </Label>
                <Input
                  id="custPhone"
                  required
                  placeholder="9820XXXXXX"
                  value={formData.phone}
                  onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                  className="text-xs h-9 rounded-lg font-mono"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="custEmail" className="text-xs font-semibold text-slate-700">
                  Email Address
                </Label>
                <Input
                  id="custEmail"
                  type="email"
                  placeholder="client@domain.com"
                  value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  className="text-xs h-9 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label htmlFor="custGstin" className="text-xs font-semibold text-slate-700">
                  GSTIN
                </Label>
                <Input
                  id="custGstin"
                  placeholder="27AABC..."
                  value={formData.gstin}
                  onChange={(e) => setFormData({ ...formData, gstin: e.target.value })}
                  className="text-xs h-9 rounded-lg uppercase font-mono"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="creditLimit" className="text-xs font-semibold text-slate-700">
                  Credit Limit (₹)
                </Label>
                <Input
                  id="creditLimit"
                  type="number"
                  placeholder="200000"
                  value={formData.credit_limit}
                  onChange={(e) => setFormData({ ...formData, credit_limit: Number(e.target.value) })}
                  className="text-xs h-9 rounded-lg font-mono"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="paymentTerms" className="text-xs font-semibold text-slate-700">
                  Terms (Days)
                </Label>
                <Input
                  id="paymentTerms"
                  type="number"
                  placeholder="30"
                  value={formData.payment_terms_days}
                  onChange={(e) => setFormData({ ...formData, payment_terms_days: Number(e.target.value) })}
                  className="text-xs h-9 rounded-lg font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="billingAddress" className="text-xs font-semibold text-slate-700">
                Billing Address
              </Label>
              <Input
                id="billingAddress"
                placeholder="Shop No., Street, City, State, PIN"
                value={formData.billing_address}
                onChange={(e) => setFormData({ ...formData, billing_address: e.target.value })}
                className="text-xs h-9 rounded-lg"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="notes" className="text-xs font-semibold text-slate-700">
                Internal Trade Notes
              </Label>
              <Input
                id="notes"
                placeholder="e.g. Prefers RTGS settlement on Mondays"
                value={formData.notes}
                onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                className="text-xs h-9 rounded-lg"
              />
            </div>

            <DialogFooter className="pt-3 border-t border-slate-100">
              <Button type="button" variant="outline" size="sm" onClick={() => setIsFormOpen(false)} className="text-xs">
                Cancel
              </Button>
              <Button type="submit" size="sm" className="bg-blue-600 hover:bg-blue-700 text-white text-xs">
                {editingCustomer ? 'Update Customer' : 'Create Customer'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Customer Detail & Chronological Ledger Modal */}
      <Dialog open={!!viewCustomer} onOpenChange={() => setViewCustomer(null)}>
        <DialogContent className="max-w-3xl bg-white rounded-2xl p-6 border-slate-200 max-h-[90vh] overflow-y-auto">
          {viewCustomer && (
            <div className="space-y-5">
              <DialogHeader className="border-b border-slate-100 pb-3 flex flex-row items-center justify-between">
                <div>
                  <DialogTitle className="text-lg font-bold text-slate-900 flex items-center gap-2">
                    <span>{viewCustomer.name}</span>
                    {viewCustomer.company_name && (
                      <span className="text-xs font-normal text-slate-500">
                        • {viewCustomer.company_name}
                      </span>
                    )}
                  </DialogTitle>
                  <DialogDescription className="text-xs text-slate-500 flex items-center gap-3 mt-1">
                    <span className="flex items-center gap-1 font-mono">
                      <Phone className="w-3 h-3" /> {viewCustomer.phone}
                    </span>
                    {viewCustomer.email && (
                      <span className="flex items-center gap-1">
                        <Mail className="w-3 h-3" /> {viewCustomer.email}
                      </span>
                    )}
                    {viewCustomer.gstin && (
                      <span className="font-mono text-slate-600">
                        GST: {viewCustomer.gstin}
                      </span>
                    )}
                  </DialogDescription>
                </div>

                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    onClick={() => {
                      setReminderTarget(viewCustomer);
                    }}
                    className="bg-[#25D366] hover:bg-[#20bd5a] text-white text-xs h-8 rounded-lg flex items-center gap-1.5 shadow-xs"
                  >
                    <MessageSquare className="w-3.5 h-3.5 fill-white" />
                    Send Reminder
                  </Button>
                </div>
              </DialogHeader>

              {/* Financial Snapshot */}
              <div className="grid grid-cols-4 gap-3 text-center">
                <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-xl">
                  <span className="text-[10px] text-slate-500 uppercase tracking-wider block">Total Billed</span>
                  <span className="text-sm font-bold text-slate-900 block mt-0.5">
                    {formatCurrency(viewCustomer.total_invoiced)}
                  </span>
                </div>
                <div className="p-3 bg-emerald-50/60 border border-emerald-100 rounded-xl">
                  <span className="text-[10px] text-emerald-800 uppercase tracking-wider block">Total Received</span>
                  <span className="text-sm font-bold text-emerald-700 block mt-0.5">
                    {formatCurrency(viewCustomer.total_paid)}
                  </span>
                </div>
                <div className="p-3 bg-amber-50/60 border border-amber-100 rounded-xl">
                  <span className="text-[10px] text-amber-800 uppercase tracking-wider block">Outstanding Balance</span>
                  <span className="text-sm font-bold text-amber-900 block mt-0.5">
                    {formatCurrency(viewCustomer.outstanding_balance)}
                  </span>
                  {viewCustomer.is_unreconciled && Number(viewCustomer.unreconciled_outstanding || 0) > 0 && (
                    <span className="text-[10px] font-semibold text-amber-700 block mt-0.5">
                      + Unreconciled: {formatCurrency(Number(viewCustomer.unreconciled_outstanding))}
                    </span>
                  )}
                </div>
                <div className="p-3 bg-rose-50/60 border border-rose-100 rounded-xl">
                  <span className="text-[10px] text-rose-800 uppercase tracking-wider block">Overdue Amount</span>
                  <span className="text-sm font-bold text-rose-700 block mt-0.5">
                    {formatCurrency(viewCustomer.overdue_amount)}
                  </span>
                </div>
              </div>

              {/* Tabs for Ledger, Invoices, and Follow-up Log */}
              <Tabs defaultValue="ledger" className="w-full">
                <TabsList className="grid grid-cols-3 bg-slate-100 p-1 rounded-xl">
                  <TabsTrigger value="ledger" className="text-xs">
                    Running Ledger ({customerLedger.length})
                  </TabsTrigger>
                  <TabsTrigger value="invoices" className="text-xs">
                    Invoices ({invoices.filter((i) => i.customer_id === viewCustomer.id).length})
                  </TabsTrigger>
                  <TabsTrigger value="followups" className="text-xs">
                    Follow-up History ({customerFollowUps.length})
                  </TabsTrigger>
                </TabsList>

                {/* Tab 1: Running Account Ledger */}
                <TabsContent value="ledger" className="pt-3">
                  <div className="border border-slate-200 rounded-xl overflow-hidden text-xs">
                    <table className="w-full text-left">
                      <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                        <tr>
                          <th className="py-2.5 px-3">Date</th>
                          <th className="py-2.5 px-3">Type</th>
                          <th className="py-2.5 px-3">Reference / Description</th>
                          <th className="py-2.5 px-3 text-right">Debit (+)</th>
                          <th className="py-2.5 px-3 text-right">Credit (-)</th>
                          <th className="py-2.5 px-3 text-right">Balance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono">
                        {customerLedger.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="text-center py-8 text-slate-400 font-sans">
                              No debit/credit entries for this account yet.
                            </td>
                          </tr>
                        ) : (
                          customerLedger.map((row) => (
                            <tr key={`${row.type}-${row.id}`} className="hover:bg-slate-50/70">
                              <td className="py-2.5 px-3 text-slate-600 font-sans">
                                {formatDate(row.date)}
                              </td>
                              <td className="py-2.5 px-3">
                                {row.type === 'OPENING' ? (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">
                                    OPN
                                  </span>
                                ) : row.type === 'INVOICE' ? (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-700">
                                    INV
                                  </span>
                                ) : (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                    RCPT
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 font-sans">
                                <span className="font-medium text-slate-900">{row.reference}</span>
                                <span className="text-slate-400 block text-[11px] truncate">
                                  {row.description}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-right text-rose-600">
                                {row.debit > 0 ? formatCurrency(row.debit) : '-'}
                              </td>
                              <td className="py-2.5 px-3 text-right text-emerald-600">
                                {row.credit > 0 ? formatCurrency(row.credit) : '-'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-bold text-slate-900">
                                {formatCurrency(row.balance)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </TabsContent>

                {/* Tab 2: Invoices */}
                <TabsContent value="invoices" className="pt-3">
                  <div className="border border-slate-200 rounded-xl overflow-hidden text-xs">
                    <table className="w-full text-left">
                      <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                        <tr>
                          <th className="py-2.5 px-3">Invoice #</th>
                          <th className="py-2.5 px-3">Date</th>
                          <th className="py-2.5 px-3">Due Date</th>
                          <th className="py-2.5 px-3 text-right">Total</th>
                          <th className="py-2.5 px-3 text-right">Paid</th>
                          <th className="py-2.5 px-3 text-right">Remaining</th>
                          <th className="py-2.5 px-3 text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {invoices
                          .filter((i) => i.customer_id === viewCustomer.id)
                          .map((inv) => (
                            <tr key={inv.id}>
                              <td className="py-2.5 px-3 font-bold text-blue-600">
                                {inv.invoice_number}
                              </td>
                              <td className="py-2.5 px-3 text-slate-600">{formatDate(inv.invoice_date)}</td>
                              <td className="py-2.5 px-3 text-slate-600">{formatDate(inv.due_date)}</td>
                              <td className="py-2.5 px-3 text-right font-medium">
                                {formatCurrency(inv.total_amount)}
                              </td>
                              <td className="py-2.5 px-3 text-right text-emerald-600">
                                {formatCurrency(inv.paid_amount)}
                              </td>
                              <td className="py-2.5 px-3 text-right font-bold text-rose-600">
                                {formatCurrency(Number(inv.total_amount) - Number(inv.paid_amount))}
                              </td>
                              <td className="py-2.5 px-3 text-center">
                                <span className="px-2 py-0.5 rounded-full text-[10px] uppercase font-bold bg-slate-100 text-slate-700">
                                  {inv.status}
                                </span>
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                </TabsContent>

                {/* Tab 3: Follow-up Log */}
                <TabsContent value="followups" className="pt-3">
                  <div className="space-y-2">
                    {customerFollowUps.length === 0 ? (
                      <div className="p-8 text-center text-slate-400 text-xs">
                        No previous follow-up records logged for this customer.
                      </div>
                    ) : (
                      customerFollowUps.map((f) => (
                        <div
                          key={f.id}
                          className="p-3 bg-slate-50 border border-slate-200/80 rounded-xl text-xs space-y-1.5"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-800 flex items-center gap-1.5 capitalize">
                              <MessageSquare className="w-3.5 h-3.5 text-blue-600" />
                              {f.reminder_type} Reminder
                            </span>
                            <span className="text-[10px] text-slate-500">
                              {formatDateTime(f.reminder_date)}
                            </span>
                          </div>
                          {f.response_notes && (
                            <p className="text-slate-700 font-medium bg-white p-2 rounded-lg border border-slate-200/60">
                              Note: {f.response_notes}
                            </p>
                          )}
                          <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1">
                            <span className="capitalize">Status: <strong className="text-slate-800">{f.status.replace('_', ' ')}</strong></span>
                            {f.next_follow_up_date && (
                              <span>Next follow-up: {formatDate(f.next_follow_up_date)}</span>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </TabsContent>
              </Tabs>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* WhatsApp Modal */}
      <WhatsAppReminderModal
        isOpen={!!reminderTarget}
        onClose={() => setReminderTarget(null)}
        customer={reminderTarget}
        customerInvoices={invoices}
        onSuccess={fetchCustomerData}
      />

      {/* CSV Bulk Import Modal */}
      <CsvImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        type="customers"
        onSuccess={fetchCustomerData}
      />
    </div>
  );
};
