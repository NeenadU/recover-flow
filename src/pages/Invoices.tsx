import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { Invoice, Customer, InvoiceItem } from '@/types/database';
import { formatCurrency, formatDate, getOverdueDays } from '@/lib/formatters';
import { generateInvoicePDF } from '@/lib/pdfGenerator';
import { 
  Receipt, 
  Search, 
  Plus, 
  Download, 
  Printer, 
  CreditCard, 
  MessageSquare, 
  Trash2, 
  AlertCircle,
  FileCheck2,
  Calendar,
  XCircle,
  ArrowRight,
  PlusCircle,
  Clock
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
import { WhatsAppReminderModal, ReminderCustomerInfo } from '@/components/followups/WhatsAppReminderModal';
import { addDays, format, parseISO } from 'date-fns';

export const Invoices: React.FC = () => {
  const { currentBusiness, settings, updateSettings } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [invoices, setInvoices] = useState<any[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  // Create Invoice Modal
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [dueDate, setDueDate] = useState(format(addDays(new Date(), 30), 'yyyy-MM-dd'));
  const [discountAmount, setDiscountAmount] = useState('0');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<InvoiceItem[]>([
    { description: '', quantity: 1, unit_price: 0, tax_rate: 18, amount: 0 }
  ]);
  const [savingInvoice, setSavingInvoice] = useState(false);

  // Quick Record Payment Modal
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [paymentInvoice, setPaymentInvoice] = useState<any | null>(null);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentDate, setPaymentDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [paymentMethod, setPaymentMethod] = useState<'UPI' | 'Bank Transfer' | 'Cash' | 'Cheque'>('UPI');
  const [paymentRef, setPaymentRef] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');
  const [recordingPayment, setRecordingPayment] = useState(false);

  // WhatsApp Follow-up state
  const [reminderData, setReminderData] = useState<ReminderCustomerInfo | null>(null);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);

  const fetchInvoicesAndCustomers = async () => {
    if (!currentBusiness) return;
    setLoading(true);
    try {
      const [invRes, custRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('*, customer:customers(*), items:invoice_items(*)')
          .eq('business_id', currentBusiness.id)
          .order('invoice_date', { ascending: false }),
        supabase
          .from('customers')
          .select('*')
          .eq('business_id', currentBusiness.id)
          .order('name', { ascending: true })
      ]);

      if (invRes.error) throw invRes.error;
      if (custRes.error) throw custRes.error;

      setInvoices(invRes.data || []);
      setCustomers((custRes.data || []) as Customer[]);
    } catch (err) {
      console.error('Error fetching invoices:', err);
      toast.error('Failed to load invoices');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchInvoicesAndCustomers();
  }, [currentBusiness]);

  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleOpenCreate();
      setSearchParams({});
    }
  }, [searchParams]);

  // Handle open create modal
  const handleOpenCreate = () => {
    const prefix = settings?.invoice_prefix || 'INV-';
    const nextNum = settings?.next_invoice_number || (invoices.length + 1001);
    setInvoiceNumber(`${prefix}${nextNum}`);
    setSelectedCustomerId(customers[0]?.id || '');
    setInvoiceDate(format(new Date(), 'yyyy-MM-dd'));
    setDueDate(format(addDays(new Date(), settings?.default_payment_terms_days || 30), 'yyyy-MM-dd'));
    setDiscountAmount('0');
    setNotes('');
    setItems([
      { description: 'Standard Supply / Goods', quantity: 1, unit_price: 10000, tax_rate: settings?.default_tax_rate || 18, amount: 11800 }
    ]);
    setCreateModalOpen(true);
  };

  // When customer changes, update due date based on payment terms
  const handleCustomerChange = (custId: string) => {
    setSelectedCustomerId(custId);
    const cust = customers.find(c => c.id === custId);
    const terms = cust?.payment_terms_days || settings?.default_payment_terms_days || 30;
    try {
      setDueDate(format(addDays(parseISO(invoiceDate), terms), 'yyyy-MM-dd'));
    } catch {
      // fallback
    }
  };

  // Line item manipulation
  const handleItemChange = (index: number, field: keyof InvoiceItem, value: any) => {
    const updated = [...items];
    const current = { ...updated[index], [field]: value };

    // Calculate row amount: (qty * price) + ((qty * price * tax) / 100)
    const base = Number(current.quantity || 0) * Number(current.unit_price || 0);
    const tax = (base * Number(current.tax_rate || 0)) / 100;
    current.amount = Math.round((base + tax) * 100) / 100;

    updated[index] = current;
    setItems(updated);
  };

  const handleAddItem = () => {
    setItems([
      ...items,
      { description: '', quantity: 1, unit_price: 0, tax_rate: settings?.default_tax_rate || 18, amount: 0 }
    ]);
  };

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) return;
    setItems(items.filter((_, i) => i !== index));
  };

  // Calculations for invoice total
  const invoiceCalculations = useMemo(() => {
    let subtotal = 0;
    let taxAmount = 0;

    items.forEach(item => {
      const base = Number(item.quantity || 0) * Number(item.unit_price || 0);
      const tax = (base * Number(item.tax_rate || 0)) / 100;
      subtotal += base;
      taxAmount += tax;
    });

    const discount = Math.max(0, parseFloat(discountAmount) || 0);
    const total = Math.max(0, subtotal - discount + taxAmount);

    return {
      subtotal: Math.round(subtotal * 100) / 100,
      taxAmount: Math.round(taxAmount * 100) / 100,
      discount,
      total: Math.round(total * 100) / 100,
    };
  }, [items, discountAmount]);

  const handleSaveInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness) return;
    if (!selectedCustomerId) {
      toast.error('Please select a customer');
      return;
    }
    if (items.some(i => !i.description.trim() || i.unit_price <= 0)) {
      toast.error('Please provide item description and unit price for all lines');
      return;
    }

    setSavingInvoice(true);
    try {
      // 1. Determine initial status based on due date
      const today = new Date().toISOString().split('T')[0];
      const initialStatus = dueDate < today ? 'overdue' : 'unpaid';

      // 2. Insert Invoice
      const { data: createdInvoice, error: invErr } = await supabase
        .from('invoices')
        .insert({
          business_id: currentBusiness.id,
          customer_id: selectedCustomerId,
          invoice_number: invoiceNumber.trim(),
          invoice_date: invoiceDate,
          due_date: dueDate,
          description: items[0]?.description || 'Invoice supply',
          subtotal: invoiceCalculations.subtotal,
          discount: invoiceCalculations.discount,
          tax_amount: invoiceCalculations.taxAmount,
          total_amount: invoiceCalculations.total,
          paid_amount: 0,
          status: initialStatus,
          notes: notes.trim() || null,
        })
        .select()
        .single();

      if (invErr) throw invErr;

      // 3. Insert Invoice Items
      const itemsToInsert = items.map(item => ({
        invoice_id: createdInvoice.id,
        description: item.description.trim(),
        quantity: item.quantity,
        unit_price: item.unit_price,
        tax_rate: item.tax_rate,
        amount: item.amount,
      }));

      const { error: itemsErr } = await supabase
        .from('invoice_items')
        .insert(itemsToInsert);

      if (itemsErr) console.warn('Items insertion note:', itemsErr);

      // 4. Increment next invoice number in settings
      const nextNum = (settings?.next_invoice_number || 1001) + 1;
      await updateSettings({ next_invoice_number: nextNum });

      toast.success(`Invoice ${invoiceNumber} created successfully!`);
      setCreateModalOpen(false);
      fetchInvoicesAndCustomers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create invoice';
      toast.error(msg);
    } finally {
      setSavingInvoice(false);
    }
  };

  // Open Payment modal
  const handleOpenPayment = (inv: any) => {
    const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
    setPaymentInvoice(inv);
    setPaymentAmount(remaining.toString());
    setPaymentDate(format(new Date(), 'yyyy-MM-dd'));
    setPaymentMethod('UPI');
    setPaymentRef('');
    setPaymentNotes('');
    setPaymentModalOpen(true);
  };

  const handleRecordPaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentInvoice) return;

    const amountNum = parseFloat(paymentAmount);
    const remaining = Number(paymentInvoice.total_amount) - Number(paymentInvoice.paid_amount);

    if (isNaN(amountNum) || amountNum <= 0) {
      toast.error('Please enter a valid payment amount');
      return;
    }

    if (amountNum > remaining + 0.01) {
      toast.error(`Payment amount cannot exceed remaining balance of ${formatCurrency(remaining)}`);
      return;
    }

    setRecordingPayment(true);
    try {
      // Call atomic RPC function
      const { data, error } = await supabase.rpc('record_invoice_payment', {
        p_invoice_id: paymentInvoice.id,
        p_amount: amountNum,
        p_payment_date: paymentDate,
        p_payment_method: paymentMethod,
        p_transaction_reference: paymentRef.trim() || null,
        p_notes: paymentNotes.trim() || null,
      });

      if (error) throw error;

      toast.success(`Payment of ${formatCurrency(amountNum)} recorded atomically!`);
      setPaymentModalOpen(false);
      fetchInvoicesAndCustomers();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record payment';
      toast.error(msg);
    } finally {
      setRecordingPayment(false);
    }
  };

  // Trigger WhatsApp follow-up
  const handleWhatsAppInvoice = (inv: any) => {
    const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
    setReminderData({
      customerId: inv.customer?.id,
      customerName: inv.customer?.name || 'Customer',
      phone: inv.customer?.phone || '',
      invoiceId: inv.id,
      invoiceNumber: inv.invoice_number,
      invoiceDate: inv.invoice_date,
      dueDate: inv.due_date,
      amount: remaining,
    });
    setReminderModalOpen(true);
  };

  // Filtered invoices
  const filteredInvoices = useMemo(() => {
    return invoices.filter(inv => {
      const matchesSearch =
        inv.invoice_number.toLowerCase().includes(searchQuery.toLowerCase()) ||
        inv.customer?.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        inv.customer?.company_name?.toLowerCase().includes(searchQuery.toLowerCase());

      if (!matchesSearch) return false;

      if (statusFilter !== 'all') {
        return inv.status === statusFilter;
      }
      return true;
    });
  }, [invoices, searchQuery, statusFilter]);

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Invoices & Receivables</h2>
          <p className="text-sm text-slate-500 mt-1">
            Generate GST-compliant invoices, track overdue aging, and record payments.
          </p>
        </div>

        <Button
          onClick={handleOpenCreate}
          className="rounded-lg h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-500/20 gap-1.5 self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Create Invoice</span>
        </Button>
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-white p-3.5 rounded-xl border border-slate-200/80 shadow-sm">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <Input
            placeholder="Search invoice number, customer name..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-9 text-xs rounded-lg"
          />
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          {[
            { id: 'all', label: 'All Invoices' },
            { id: 'overdue', label: 'Overdue' },
            { id: 'unpaid', label: 'Unpaid' },
            { id: 'partially_paid', label: 'Partially Paid' },
            { id: 'paid', label: 'Paid' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                statusFilter === tab.id
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Invoices Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider">
              <tr>
                <th className="py-3.5 px-4">Invoice #</th>
                <th className="py-3.5 px-4">Customer</th>
                <th className="py-3.5 px-4">Date / Due</th>
                <th className="py-3.5 px-4 text-right">Total Amount</th>
                <th className="py-3.5 px-4 text-right">Paid</th>
                <th className="py-3.5 px-4 text-right">Balance Due</th>
                <th className="py-3.5 px-4 text-center">Status</th>
                <th className="py-3.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredInvoices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-500">
                    <Receipt className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="font-semibold text-slate-700">No invoices found</p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {searchQuery ? 'Try clearing search filters' : 'Create an invoice to get started'}
                    </p>
                  </td>
                </tr>
              ) : (
                filteredInvoices.map((inv) => {
                  const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
                  const overdueDays = getOverdueDays(inv.due_date);
                  const isOverdue = inv.status === 'overdue' || (remaining > 0 && overdueDays > 0);

                  return (
                    <tr key={inv.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                        {inv.invoice_number}
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-slate-900">{inv.customer?.name}</div>
                        {inv.customer?.company_name && (
                          <div className="text-[11px] text-slate-400 truncate">
                            {inv.customer.company_name}
                          </div>
                        )}
                      </td>

                      <td className="py-3.5 px-4">
                        <div className="text-slate-800">{formatDate(inv.invoice_date)}</div>
                        <div className="text-[11px] flex items-center gap-1 mt-0.5">
                          <span className="text-slate-400">Due:</span>
                          <span className={isOverdue ? 'text-rose-600 font-semibold' : 'text-slate-600'}>
                            {formatDate(inv.due_date)}
                          </span>
                        </div>
                      </td>

                      <td className="py-3.5 px-4 text-right font-medium text-slate-900">
                        {formatCurrency(inv.total_amount)}
                      </td>

                      <td className="py-3.5 px-4 text-right font-medium text-emerald-600">
                        {formatCurrency(inv.paid_amount)}
                      </td>

                      <td className="py-3.5 px-4 text-right font-bold text-slate-900">
                        {remaining > 0 ? (
                          <span className={isOverdue ? 'text-rose-600' : 'text-slate-900'}>
                            {formatCurrency(remaining)}
                          </span>
                        ) : (
                          <span className="text-slate-400">₹0</span>
                        )}
                      </td>

                      <td className="py-3.5 px-4 text-center">
                        <Badge
                          variant="outline"
                          className={`text-[10px] font-semibold uppercase px-2 py-0.5 ${
                            inv.status === 'paid'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : inv.status === 'overdue'
                              ? 'bg-rose-50 text-rose-700 border-rose-200'
                              : inv.status === 'partially_paid'
                              ? 'bg-amber-50 text-amber-700 border-amber-200'
                              : 'bg-slate-50 text-slate-700 border-slate-200'
                          }`}
                        >
                          {inv.status.replace('_', ' ')}
                        </Badge>
                      </td>

                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {remaining > 0 && (
                            <>
                              <Button
                                size="sm"
                                onClick={() => handleOpenPayment(inv)}
                                className="bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 h-8 px-2 rounded-lg text-[11px] gap-1"
                                title="Record Payment"
                              >
                                <CreditCard className="w-3.5 h-3.5" />
                                <span>Pay</span>
                              </Button>

                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => handleWhatsAppInvoice(inv)}
                                className="text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 h-8 w-8 p-0"
                                title="Send WhatsApp Reminder"
                              >
                                <MessageSquare className="w-4 h-4" />
                              </Button>
                            </>
                          )}

                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => generateInvoicePDF(inv, currentBusiness)}
                            className="text-slate-600 hover:text-slate-900 hover:bg-slate-100 h-8 w-8 p-0"
                            title="Download PDF"
                          >
                            <Download className="w-3.5 h-3.5" />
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

      {/* Create Invoice Modal */}
      <Dialog open={createModalOpen} onOpenChange={setCreateModalOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold text-slate-900">
              Create New Sales Invoice
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Generate a GST-ready receivables invoice and assign payment credit terms.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveInvoice} className="space-y-4 py-2">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-1">
                <Label className="text-xs font-semibold text-slate-800">
                  Customer <span className="text-rose-500">*</span>
                </Label>
                <Select value={selectedCustomerId} onValueChange={handleCustomerChange}>
                  <SelectTrigger className="mt-1 h-9 text-xs">
                    <SelectValue placeholder="Select customer" />
                  </SelectTrigger>
                  <SelectContent>
                    {customers.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name} {c.company_name ? `(${c.company_name})` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Invoice Number</Label>
                <Input
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  required
                  className="mt-1 h-9 text-xs font-mono"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Invoice Date</Label>
                <Input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  required
                  className="mt-1 h-9 text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <Label className="text-xs font-semibold text-slate-800">Due Date</Label>
                <Input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  required
                  className="mt-1 h-9 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Discount Amount (₹)</Label>
                <Input
                  type="number"
                  value={discountAmount}
                  onChange={(e) => setDiscountAmount(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Notes / PO Ref</Label>
                <Input
                  placeholder="PO ref, dispatch terms..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>
            </div>

            {/* Line Items Table */}
            <div className="pt-2 border-t border-slate-100">
              <div className="flex items-center justify-between mb-2">
                <Label className="text-xs font-bold text-slate-900">Line Items</Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleAddItem}
                  className="text-xs text-blue-600 hover:text-blue-700 h-7 px-2 gap-1"
                >
                  <PlusCircle className="w-3.5 h-3.5" />
                  Add Item
                </Button>
              </div>

              <div className="space-y-2">
                {items.map((item, index) => (
                  <div key={index} className="grid grid-cols-12 gap-2 items-center bg-slate-50 p-2 rounded-lg border border-slate-200">
                    <div className="col-span-5">
                      <Input
                        placeholder="Item or service description"
                        value={item.description}
                        onChange={(e) => handleItemChange(index, 'description', e.target.value)}
                        required
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div className="col-span-2">
                      <Input
                        type="number"
                        placeholder="Qty"
                        value={item.quantity}
                        onChange={(e) => handleItemChange(index, 'quantity', parseFloat(e.target.value) || 0)}
                        required
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div className="col-span-2">
                      <Input
                        type="number"
                        placeholder="Unit Price"
                        value={item.unit_price}
                        onChange={(e) => handleItemChange(index, 'unit_price', parseFloat(e.target.value) || 0)}
                        required
                        className="h-8 text-xs bg-white"
                      />
                    </div>

                    <div className="col-span-2">
                      <Select
                        value={item.tax_rate.toString()}
                        onValueChange={(val) => handleItemChange(index, 'tax_rate', parseFloat(val))}
                      >
                        <SelectTrigger className="h-8 text-xs bg-white">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="0">0%</SelectItem>
                          <SelectItem value="5">5%</SelectItem>
                          <SelectItem value="12">12%</SelectItem>
                          <SelectItem value="18">18%</SelectItem>
                          <SelectItem value="28">28%</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="col-span-1 text-right">
                      {items.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveItem(index)}
                          className="text-slate-400 hover:text-rose-500 p-1"
                        >
                          <XCircle className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Calculations Summary */}
            <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs flex justify-end">
              <div className="w-64 space-y-1.5">
                <div className="flex justify-between text-slate-600">
                  <span>Subtotal:</span>
                  <span className="font-semibold text-slate-900">{formatCurrency(invoiceCalculations.subtotal)}</span>
                </div>
                {invoiceCalculations.discount > 0 && (
                  <div className="flex justify-between text-rose-600">
                    <span>Discount:</span>
                    <span className="font-semibold">-{formatCurrency(invoiceCalculations.discount)}</span>
                  </div>
                )}
                <div className="flex justify-between text-slate-600">
                  <span>Tax (GST):</span>
                  <span className="font-semibold text-slate-900">{formatCurrency(invoiceCalculations.taxAmount)}</span>
                </div>
                <div className="flex justify-between text-sm font-bold text-slate-900 pt-1.5 border-t border-slate-200">
                  <span>Invoice Total:</span>
                  <span className="text-blue-600">{formatCurrency(invoiceCalculations.total)}</span>
                </div>
              </div>
            </div>

            <DialogFooter className="pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setCreateModalOpen(false)}
                className="text-xs"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={savingInvoice}
                className="bg-blue-600 hover:bg-blue-700 text-white text-xs gap-1.5"
              >
                {savingInvoice ? 'Creating...' : 'Save & Issue Invoice'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Record Payment Dialog */}
      <Dialog open={paymentModalOpen} onOpenChange={setPaymentModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-lg font-bold text-slate-900">
              Record Payment Receipt
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Atomic financial update for invoice {paymentInvoice?.invoice_number}
            </DialogDescription>
          </DialogHeader>

          {paymentInvoice && (
            <form onSubmit={handleRecordPaymentSubmit} className="space-y-4 py-2">
              <div className="bg-blue-50 p-3 rounded-lg border border-blue-100 flex items-center justify-between text-xs">
                <div>
                  <span className="text-slate-500">Customer: </span>
                  <span className="font-bold text-slate-900">{paymentInvoice.customer?.name}</span>
                </div>
                <div>
                  <span className="text-slate-500">Remaining: </span>
                  <span className="font-bold text-rose-600">
                    {formatCurrency(Number(paymentInvoice.total_amount) - Number(paymentInvoice.paid_amount))}
                  </span>
                </div>
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Payment Amount (₹)</Label>
                <Input
                  type="number"
                  step="0.01"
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
                  <Label className="text-xs font-semibold text-slate-800">Method</Label>
                  <Select value={paymentMethod} onValueChange={(v) => setPaymentMethod(v as any)}>
                    <SelectTrigger className="mt-1 h-9 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="UPI">UPI (GPay/PhonePe)</SelectItem>
                      <SelectItem value="Bank Transfer">Bank Transfer (NEFT/RTGS)</SelectItem>
                      <SelectItem value="Cash">Cash</SelectItem>
                      <SelectItem value="Cheque">Cheque</SelectItem>
                      <SelectItem value="Other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Transaction Reference / UTR</Label>
                <Input
                  placeholder="e.g. UPI/492049102 or Cheque #8812"
                  value={paymentRef}
                  onChange={(e) => setPaymentRef(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>

              <div>
                <Label className="text-xs font-semibold text-slate-800">Notes</Label>
                <Input
                  placeholder="Additional note..."
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </div>

              <DialogFooter className="pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setPaymentModalOpen(false)}
                  className="text-xs"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={recordingPayment}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs gap-1.5"
                >
                  {recordingPayment ? 'Processing...' : 'Confirm Payment Receipt'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* WhatsApp Modal */}
      <WhatsAppReminderModal
        open={reminderModalOpen}
        onOpenChange={setReminderModalOpen}
        data={reminderData}
        onSuccess={() => fetchInvoicesAndCustomers()}
      />
    </div>
  );
};
