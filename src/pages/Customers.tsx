import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { Customer } from '@/types/database';
import { formatCurrency, formatDate, getOverdueDays } from '@/lib/formatters';
import { 
  Users, 
  Search, 
  Plus, 
  Phone, 
  Mail, 
  MapPin, 
  FileText, 
  CreditCard, 
  MessageSquare, 
  Edit, 
  Trash2, 
  ArrowUpDown,
  Building,
  CheckCircle,
  Clock,
  ChevronRight,
  ShieldAlert,
  ArrowDownLeft,
  ArrowUpRight
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { toast } from 'sonner';
import { WhatsAppReminderModal, ReminderCustomerInfo } from '@/components/followups/WhatsAppReminderModal';

export const Customers: React.FC = () => {
  const { currentBusiness } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [invoices, setInvoices] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'outstanding' | 'settled'>('all');

  // Add / Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [formName, setFormName] = useState('');
  const [formCompany, setFormCompany] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formGstin, setFormGstin] = useState('');
  const [formCreditLimit, setFormCreditLimit] = useState('100000');
  const [formPaymentTerms, setFormPaymentTerms] = useState('30');
  const [formNotes, setFormNotes] = useState('');
  const [saving, setSaving] = useState(false);

  // Customer Detail Drawer state
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);

  // WhatsApp Follow-up state
  const [reminderData, setReminderData] = useState<ReminderCustomerInfo | null>(null);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);

  // Check URL query param for ?action=new
  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleOpenCreate();
      setSearchParams({});
    }
  }, [searchParams]);

  const fetchData = async () => {
    if (!currentBusiness) return;
    setLoading(true);
    try {
      const [custRes, invRes, payRes] = await Promise.all([
        supabase
          .from('customers')
          .select('*')
          .eq('business_id', currentBusiness.id)
          .order('name', { ascending: true }),
        supabase
          .from('invoices')
          .select('*')
          .eq('business_id', currentBusiness.id),
        supabase
          .from('payments')
          .select('*')
          .eq('business_id', currentBusiness.id),
      ]);

      if (custRes.error) throw custRes.error;
      if (invRes.error) throw invRes.error;
      if (payRes.error) throw payRes.error;

      setCustomers((custRes.data || []) as Customer[]);
      setInvoices(invRes.data || []);
      setPayments(payRes.data || []);
    } catch (err) {
      console.error('Error fetching customers:', err);
      toast.error('Failed to load customers');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [currentBusiness]);

  // Aggregate financial metrics per customer dynamically from real records
  const customersWithMetrics = useMemo(() => {
    const today = new Date().toISOString().split('T')[0];

    return customers.map((c) => {
      const customerInvoices = invoices.filter((i) => i.customer_id === c.id && i.status !== 'cancelled');
      const customerPayments = payments.filter((p) => p.customer_id === c.id);

      const totalInvoiced = customerInvoices.reduce((sum, i) => sum + Number(i.total_amount || 0), 0);
      const totalPaid = customerPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const outstandingBalance = Math.max(0, totalInvoiced - totalPaid);

      let overdueAmount = 0;
      customerInvoices.forEach((inv) => {
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
        if (remaining > 0 && inv.due_date < today) {
          overdueAmount += remaining;
        }
      });

      return {
        ...c,
        total_invoiced: totalInvoiced,
        total_paid: totalPaid,
        outstanding_balance: outstandingBalance,
        overdue_amount: overdueAmount,
      };
    });
  }, [customers, invoices, payments]);

  // Filter & Search
  const filteredCustomers = useMemo(() => {
    return customersWithMetrics.filter((c) => {
      const matchesSearch =
        c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (c.company_name && c.company_name.toLowerCase().includes(searchQuery.toLowerCase())) ||
        c.phone.includes(searchQuery) ||
        (c.gstin && c.gstin.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;

      if (statusFilter === 'outstanding') {
        return (c.outstanding_balance || 0) > 0;
      }
      if (statusFilter === 'settled') {
        return (c.outstanding_balance || 0) === 0;
      }
      return true;
    });
  }, [customersWithMetrics, searchQuery, statusFilter]);

  const handleOpenCreate = () => {
    setEditingCustomer(null);
    setFormName('');
    setFormCompany('');
    setFormPhone('');
    setFormEmail('');
    setFormAddress('');
    setFormGstin('');
    setFormCreditLimit('100000');
    setFormPaymentTerms('30');
    setFormNotes('');
    setModalOpen(true);
  };

  const handleOpenEdit = (c: Customer, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setEditingCustomer(c);
    setFormName(c.name);
    setFormCompany(c.company_name || '');
    setFormPhone(c.phone);
    setFormEmail(c.email || '');
    setFormAddress(c.billing_address || '');
    setFormGstin(c.gstin || '');
    setFormCreditLimit(c.credit_limit?.toString() || '0');
    setFormPaymentTerms(c.payment_terms_days?.toString() || '30');
    setFormNotes(c.notes || '');
    setModalOpen(true);
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness) return;
    if (!formName.trim() || !formPhone.trim()) {
      toast.error('Customer name and phone number are required');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        business_id: currentBusiness.id,
        name: formName.trim(),
        company_name: formCompany.trim() || null,
        phone: formPhone.trim(),
        email: formEmail.trim() || null,
        billing_address: formAddress.trim() || null,
        gstin: formGstin.trim().toUpperCase() || null,
        credit_limit: parseFloat(formCreditLimit) || 0,
        payment_terms_days: parseInt(formPaymentTerms, 10) || 30,
        notes: formNotes.trim() || null,
      };

      if (editingCustomer) {
        const { error } = await supabase
          .from('customers')
          .update(payload)
          .eq('id', editingCustomer.id);
        if (error) throw error;
        toast.success('Customer updated successfully');
      } else {
        const { error } = await supabase.from('customers').insert(payload);
        if (error) throw error;
        toast.success('Customer added to directory');
      }

      setModalOpen(false);
      fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save customer';
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteCustomer = async (c: Customer, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const hasInvoices = invoices.some((i) => i.customer_id === c.id);
    if (hasInvoices) {
      toast.error('Cannot delete customer with recorded invoices. Archive or cancel invoices first.');
      return;
    }

    if (!confirm(`Are you sure you want to delete ${c.name}?`)) return;

    try {
      const { error } = await supabase.from('customers').delete().eq('id', c.id);
      if (error) throw error;
      toast.success('Customer deleted');
      if (selectedCustomerId === c.id) setSelectedCustomerId(null);
      fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete customer';
      toast.error(msg);
    }
  };

  const handleWhatsAppCustomer = (c: Customer, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setReminderData({
      customerId: c.id,
      customerName: c.name,
      phone: c.phone,
      amount: c.outstanding_balance || 0,
    });
    setReminderModalOpen(true);
  };

  // Selected customer for Ledger drawer
  const activeDetailCustomer = useMemo(() => {
    if (!selectedCustomerId) return null;
    return customersWithMetrics.find((c) => c.id === selectedCustomerId) || null;
  }, [selectedCustomerId, customersWithMetrics]);

  // Combined chronological ledger (debits for invoices, credits for payments)
  const customerLedgerEntries = useMemo(() => {
    if (!selectedCustomerId) return [];

    const custInvoices = invoices.filter((i) => i.customer_id === selectedCustomerId && i.status !== 'cancelled');
    const custPayments = payments.filter((p) => p.customer_id === selectedCustomerId);

    const entries: any[] = [];

    custInvoices.forEach((inv) => {
      entries.push({
        id: inv.id,
        date: inv.invoice_date,
        type: 'INVOICE',
        reference: inv.invoice_number,
        description: inv.description || 'Sales invoice debit',
        debit: Number(inv.total_amount),
        credit: 0,
        status: inv.status,
      });
    });

    custPayments.forEach((pay) => {
      entries.push({
        id: pay.id,
        date: pay.payment_date,
        type: 'PAYMENT',
        reference: pay.transaction_reference || pay.payment_method,
        description: `Payment received (${pay.payment_method})`,
        debit: 0,
        credit: Number(pay.amount),
        status: 'cleared',
      });
    });

    // Sort chronologically ascending
    entries.sort((a, b) => (a.date > b.date ? 1 : -1));

    // Calculate running balance
    let running = 0;
    return entries.map((e) => {
      running += e.debit - e.credit;
      return {
        ...e,
        balance: running,
      };
    });
  }, [selectedCustomerId, invoices, payments]);

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Customers Directory</h2>
          <p className="text-sm text-slate-500 mt-1">
            Track customer balances, payment terms, and direct WhatsApp reminders.
          </p>
        </div>

        <Button
          onClick={handleOpenCreate}
          className="rounded-lg h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-500/20 gap-1.5 self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Add Customer</span>
        </Button>
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-white p-3.5 rounded-xl border border-slate-200/80 shadow-sm">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input
            placeholder="Search by name, company, phone, GSTIN..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-9 text-xs rounded-lg"
          />
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center bg-slate-100 p-0.5 rounded-lg text-xs">
            <button
              onClick={() => setStatusFilter('all')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                statusFilter === 'all' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              All ({customersWithMetrics.length})
            </button>
            <button
              onClick={() => setStatusFilter('outstanding')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                statusFilter === 'outstanding' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Outstanding Dues
            </button>
            <button
              onClick={() => setStatusFilter('settled')}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                statusFilter === 'settled' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Zero Balance
            </button>
          </div>
        </div>
      </div>

      {/* Customers Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider">
              <tr>
                <th className="py-3.5 px-4">Customer / Firm</th>
                <th className="py-3.5 px-4">Contact</th>
                <th className="py-3.5 px-4 text-right">Total Invoiced</th>
                <th className="py-3.5 px-4 text-right">Total Paid</th>
                <th className="py-3.5 px-4 text-right">Outstanding</th>
                <th className="py-3.5 px-4 text-right">Overdue</th>
                <th className="py-3.5 px-4 text-center">Status</th>
                <th className="py-3.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredCustomers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-500">
                    <Users className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="font-semibold text-slate-700">No customers found</p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {searchQuery ? 'Try adjusting your search criteria' : 'Click Add Customer to begin'}
                    </p>
                  </td>
                </tr>
              ) : (
                filteredCustomers.map((c) => {
                  const hasOverdue = (c.overdue_amount || 0) > 0;
                  const hasOutstanding = (c.outstanding_balance || 0) > 0;

                  return (
                    <tr
                      key={c.id}
                      onClick={() => setSelectedCustomerId(c.id)}
                      className="hover:bg-slate-50/80 cursor-pointer transition-colors"
                    >
                      <td className="py-3.5 px-4">
                        <div className="font-bold text-slate-900">{c.name}</div>
                        {c.company_name && (
                          <div className="text-[11px] text-slate-500 flex items-center gap-1 mt-0.5">
                            <Building className="w-3 h-3 text-slate-400" />
                            <span>{c.company_name}</span>
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="text-slate-800 font-medium">{c.phone}</div>
                        {c.email && <div className="text-[11px] text-slate-400">{c.email}</div>}
                      </td>

                      <td className="py-3.5 px-4 text-right font-medium text-slate-700">
                        {formatCurrency(c.total_invoiced)}
                      </td>

                      <td className="py-3.5 px-4 text-right font-medium text-emerald-600">
                        {formatCurrency(c.total_paid)}
                      </td>

                      <td className="py-3.5 px-4 text-right font-bold text-slate-900">
                        {formatCurrency(c.outstanding_balance)}
                      </td>

                      <td className="py-3.5 px-4 text-right font-bold text-rose-600">
                        {hasOverdue ? formatCurrency(c.overdue_amount) : '-'}
                      </td>

                      <td className="py-3.5 px-4 text-center">
                        <Badge
                          variant="outline"
                          className={`text-[10px] font-semibold uppercase px-2 py-0.5 ${
                            hasOverdue
                              ? 'bg-rose-50 text-rose-700 border-rose-200'
                              : hasOutstanding
                              ? 'bg-amber-50 text-amber-700 border-amber-200'
                              : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          }`}
                        >
                          {hasOverdue ? 'Overdue' : hasOutstanding ? 'Pending' : 'Settled'}
                        </Badge>
                      </td>

                      <td className="py-3.5 px-4 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1.5">
                          {hasOutstanding && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={(e) => handleWhatsAppCustomer(c, e)}
                              className="text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 h-8 w-8 p-0"
                              title="Send WhatsApp Reminder"
                            >
                              <MessageSquare className="w-4 h-4" />
                            </Button>
                          )}

                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={(e) => handleOpenEdit(c, e)}
                            className="text-slate-500 hover:text-slate-900 hover:bg-slate-100 h-8 w-8 p-0"
                            title="Edit"
                          >
                            <Edit className="w-3.5 h-3.5" />
                          </Button>

                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={(e) => handleDeleteCustomer(c, e)}
                            className="text-slate-400 hover:text-rose-600 hover:bg-rose-50 h-8 w-8 p-0"
                            title="Delete"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Customer Detail & Chronological Ledger Drawer */}
      <Sheet open={Boolean(selectedCustomerId)} onOpenChange={(open) => !open && setSelectedCustomerId(null)}>
        <SheetContent className="sm:max-w-2xl w-full overflow-y-auto">
          {activeDetailCustomer && (
            <div className="space-y-6">
              <SheetHeader>
                <div className="flex items-start justify-between">
                  <div>
                    <SheetTitle className="text-xl font-bold text-slate-900">
                      {activeDetailCustomer.name}
                    </SheetTitle>
                    <SheetDescription className="text-xs text-slate-500">
                      {activeDetailCustomer.company_name || 'Individual Customer'}
                    </SheetDescription>
                  </div>
                  <Button
                    size="sm"
                    onClick={(e) => handleWhatsAppCustomer(activeDetailCustomer, e)}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs gap-1.5 h-8 rounded-lg"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>WhatsApp</span>
                  </Button>
                </div>
              </SheetHeader>

              {/* Contact & Business Info */}
              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-4 rounded-xl text-xs border border-slate-200">
                <div>
                  <span className="text-slate-500">Phone:</span>
                  <p className="font-semibold text-slate-900">{activeDetailCustomer.phone}</p>
                </div>
                <div>
                  <span className="text-slate-500">Email:</span>
                  <p className="font-semibold text-slate-900">{activeDetailCustomer.email || '-'}</p>
                </div>
                <div>
                  <span className="text-slate-500">GSTIN:</span>
                  <p className="font-mono font-semibold text-slate-900">
                    {activeDetailCustomer.gstin || 'Unregistered'}
                  </p>
                </div>
                <div>
                  <span className="text-slate-500">Credit Limit:</span>
                  <p className="font-semibold text-slate-900">
                    {formatCurrency(activeDetailCustomer.credit_limit)}
                  </p>
                </div>
                {activeDetailCustomer.billing_address && (
                  <div className="col-span-2 pt-1 border-t border-slate-200/60">
                    <span className="text-slate-500">Billing Address:</span>
                    <p className="font-medium text-slate-800">{activeDetailCustomer.billing_address}</p>
                  </div>
                )}
              </div>

              {/* Financial Snapshot */}
              <div className="grid grid-cols-3 gap-3">
                <div className="p-3 bg-blue-50 rounded-xl border border-blue-100">
                  <span className="text-[11px] text-blue-700 font-medium">Total Invoiced</span>
                  <p className="text-base font-bold text-blue-900 mt-1">
                    {formatCurrency(activeDetailCustomer.total_invoiced)}
                  </p>
                </div>
                <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-100">
                  <span className="text-[11px] text-emerald-700 font-medium">Total Paid</span>
                  <p className="text-base font-bold text-emerald-900 mt-1">
                    {formatCurrency(activeDetailCustomer.total_paid)}
                  </p>
                </div>
                <div className="p-3 bg-rose-50 rounded-xl border border-rose-100">
                  <span className="text-[11px] text-rose-700 font-medium">Outstanding</span>
                  <p className="text-base font-bold text-rose-900 mt-1">
                    {formatCurrency(activeDetailCustomer.outstanding_balance)}
                  </p>
                </div>
              </div>

              {/* Chronological Customer Ledger View */}
              <div>
                <div className="flex items-center justify-between mb-3">
                  <h4 className="text-sm font-bold text-slate-900">Customer Statement / Ledger</h4>
                  <span className="text-xs text-slate-500">All Debits & Credits</span>
                </div>

                {customerLedgerEntries.length === 0 ? (
                  <div className="text-center py-8 bg-slate-50 rounded-xl border border-dashed border-slate-200 text-xs text-slate-500">
                    No transactions recorded for this customer yet.
                  </div>
                ) : (
                  <div className="border border-slate-200 rounded-xl overflow-hidden text-xs">
                    <table className="w-full text-left">
                      <thead className="bg-slate-50 border-b border-slate-200 font-semibold text-slate-600">
                        <tr>
                          <th className="py-2.5 px-3">Date</th>
                          <th className="py-2.5 px-3">Type</th>
                          <th className="py-2.5 px-3">Ref</th>
                          <th className="py-2.5 px-3 text-right">Debit (+)</th>
                          <th className="py-2.5 px-3 text-right">Credit (-)</th>
                          <th className="py-2.5 px-3 text-right">Balance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {customerLedgerEntries.map((entry, idx) => (
                          <tr key={`${entry.id}-${idx}`} className="hover:bg-slate-50/50">
                            <td className="py-2.5 px-3 font-medium text-slate-600">{formatDate(entry.date)}</td>
                            <td className="py-2.5 px-3">
                              <Badge
                                variant="outline"
                                className={`text-[9px] px-1.5 py-0 ${
                                  entry.type === 'INVOICE'
                                    ? 'bg-blue-50 text-blue-700 border-blue-200'
                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                }`}
                              >
                                {entry.type}
                              </Badge>
                            </td>
                            <td className="py-2.5 px-3 font-mono font-medium text-slate-800">
                              {entry.reference}
                            </td>
                            <td className="py-2.5 px-3 text-right text-slate-900">
                              {entry.debit > 0 ? formatCurrency(entry.debit) : '-'}
                            </td>
                            <td className="py-2.5 px-3 text-right text-emerald-600 font-medium">
                              {entry.credit > 0 ? formatCurrency(entry.credit) : '-'}
                            </td>
                            <td className="py-2.5 px-3 text-right font-bold text-slate-900">
                              {formatCurrency(entry.balance)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Add / Edit Customer Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold text-slate-900">
              {editingCustomer ? 'Edit Customer' : 'Add New Customer'}
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Enter customer contact information and credit terms.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveCustomer} className="space-y-4 py-2">
            <div>
              <Label className="text-xs font-semibold text-slate-800">
                Customer / Proprietor Name <span className="text-rose-500">*</span>
              </Label>
              <Input
                placeholder="e.g. Rajesh Sharma"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                required
                className="mt-1 h-10 text-xs"
              />
            </div>

            <div>
              <Label className="text-xs font-semibold text-slate-800">Company / Shop Name</Label>
              <Input
                placeholder="e.g. Sharma Electricals & Hardware"
                value={formCompany}
                onChange={(e) => setFormCompany(e.target.value)}
                className="mt-1 h-10 text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label className="text-xs font-semibold text-slate-800">
                  Phone (WhatsApp) <span className="text-rose-500">*</span>
                </Label>
                <Input
                  placeholder="9820123456"
                  value={formPhone}
                  onChange={(e) => setFormPhone(e.target.value)}
                  required
                  className="mt-1 h-10 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Email Address</Label>
                <Input
                  type="email"
                  placeholder="rajesh@company.in"
                  value={formEmail}
                  onChange={(e) => setFormEmail(e.target.value)}
                  className="mt-1 h-10 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label className="text-xs font-semibold text-slate-800">GSTIN</Label>
                <Input
                  placeholder="27AABCS1429B1Z8"
                  value={formGstin}
                  onChange={(e) => setFormGstin(e.target.value)}
                  maxLength={15}
                  className="mt-1 h-10 text-xs font-mono uppercase"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Credit Limit (₹)</Label>
                <Input
                  type="number"
                  placeholder="100000"
                  value={formCreditLimit}
                  onChange={(e) => setFormCreditLimit(e.target.value)}
                  className="mt-1 h-10 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label className="text-xs font-semibold text-slate-800">Payment Terms (Days)</Label>
                <Input
                  type="number"
                  placeholder="30"
                  value={formPaymentTerms}
                  onChange={(e) => setFormPaymentTerms(e.target.value)}
                  className="mt-1 h-10 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Billing Address</Label>
                <Input
                  placeholder="City, State"
                  value={formAddress}
                  onChange={(e) => setFormAddress(e.target.value)}
                  className="mt-1 h-10 text-xs"
                />
              </div>
            </div>

            <div>
              <Label className="text-xs font-semibold text-slate-800">Notes</Label>
              <Input
                placeholder="Credit rating, special notes..."
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className="mt-1 h-10 text-xs"
              />
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setModalOpen(false)}
                className="text-xs"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={saving}
                className="bg-blue-600 hover:bg-blue-700 text-white text-xs"
              >
                {saving ? 'Saving...' : editingCustomer ? 'Update Customer' : 'Create Customer'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* WhatsApp Follow-up Modal */}
      <WhatsAppReminderModal
        open={reminderModalOpen}
        onOpenChange={setReminderModalOpen}
        data={reminderData}
        onSuccess={() => fetchData()}
      />
    </div>
  );
};
