import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, InvoiceItem, InvoiceStatus } from '@/types/database';
import { formatCurrency, formatDate, getInvoiceOverdueDays, getOverdueDays, hasReliableDueDate } from '@/lib/formatters';
import { WhatsAppReminderModal } from '@/components/modals/WhatsAppReminderModal';
import { CsvImportModal } from '@/components/modals/CsvImportModal';
import { buildExportSheets, exportSheetsToFile } from '@/lib/spreadsheet/exporter';
import { Checkbox } from '@/components/ui/checkbox';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from 'sonner';
import { jsPDF } from 'jspdf';
import {
  Plus,
  Search,
  MoreVertical,
  Download,
  Printer,
  Trash2,
  CreditCard,
  MessageSquare,
  FileText,
  AlertCircle,
  Eye,
  CheckCircle2,
  Calendar,
  Layers,
  Upload,
  Edit,
} from 'lucide-react';

export const InvoicesPage: React.FC = () => {
  const { currentBusiness, settings } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  // Invoice Create/Edit Dialog state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState(new Date().toISOString().split('T')[0]);
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [discount, setDiscount] = useState<number>(0);

  // Line items state
  const [items, setItems] = useState<
    Array<{ description: string; quantity: number; unit_price: number; tax_rate: number }>
  >([
    { description: 'Goods / Product Items', quantity: 1, unit_price: 10000, tax_rate: 18 },
  ]);

  // Invoice Detail / PDF Modal
  const [viewInvoice, setViewInvoice] = useState<Invoice | null>(null);

  // Quick Payment Modal from Invoice
  const [payInvoice, setPayInvoice] = useState<Invoice | null>(null);
  const [payAmount, setPayAmount] = useState<number>(0);
  const [payMethod, setPayMethod] = useState<'Cash' | 'UPI' | 'Bank Transfer' | 'Cheque' | 'Other'>('UPI');
  const [payRef, setPayRef] = useState('');
  const [isPaying, setIsPaying] = useState(false);

  // WhatsApp reminder modal
  const [reminderTarget, setReminderTarget] = useState<Invoice | null>(null);
  const [reminderInitialIds, setReminderInitialIds] = useState<string[] | undefined>(undefined);
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<string[]>([]);
  const [isImportOpen, setIsImportOpen] = useState(false);

  // Edit Invoice Modal (with manual-edit tracking for Tally-imported invoices)
  const [editInvoice, setEditInvoice] = useState<Invoice | null>(null);
  const [editDueDate, setEditDueDate] = useState('');
  const [editTotalAmount, setEditTotalAmount] = useState<number>(0);
  const [editDescription, setEditDescription] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [isUpdatingInv, setIsUpdatingInv] = useState(false);

  const fetchInvoices = useCallback(async () => {
    if (!currentBusiness) return;
    setLoading(true);

    try {
      const { data: invData, error: invErr } = await supabase
        .from('invoices')
        .select('*, customer:customers(*), items:invoice_items(*)')
        .eq('business_id', currentBusiness.id)
        .order('invoice_date', { ascending: false });

      if (invErr) throw invErr;

      const { data: custData, error: custErr } = await supabase
        .from('customers')
        .select('*')
        .eq('business_id', currentBusiness.id)
        .order('name');

      if (custErr) throw custErr;

      // Update overdue status dynamically
      const todayStr = new Date().toISOString().split('T')[0];
      const updatedInvoices = ((invData || []) as Invoice[]).map((inv) => {
        let derivedStatus = inv.status;
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);

        if (inv.status !== 'cancelled') {
          if (remaining <= 0) {
            derivedStatus = 'paid';
          } else if (hasReliableDueDate(inv) && inv.due_date! < todayStr) {
            derivedStatus = 'overdue';
          } else if (Number(inv.paid_amount) > 0) {
            derivedStatus = 'partially_paid';
          } else {
            derivedStatus = 'unpaid';
          }
        }
        return { ...inv, status: derivedStatus };
      });

      setInvoices(updatedInvoices);
      setCustomers((custData || []) as Customer[]);
    } catch (err) {
      console.error('Error fetching invoices:', err);
      toast.error('Failed to load invoices');
    } finally {
      setLoading(false);
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchInvoices();
  }, [fetchInvoices]);

  // Open modal if URL query param ?action=new exists
  useEffect(() => {
    if (searchParams.get('action') === 'new') {
      handleOpenCreate();
      setSearchParams({});
    }
  }, [searchParams, setSearchParams]);

  const handleOpenCreate = () => {
    const nextNum = settings?.next_invoice_number || 1001;
    const prefix = settings?.invoice_prefix || 'INV-';
    setInvoiceNumber(`${prefix}${nextNum}`);

    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    setInvoiceDate(todayStr);

    const due = new Date();
    due.setDate(today.getDate() + (settings?.default_payment_terms_days || 30));
    setDueDate(due.toISOString().split('T')[0]);

    setCustomerId(customers[0]?.id || '');
    setDiscount(0);
    setNotes('Payment is requested within the due date via UPI / NEFT.');
    setItems([
      { description: 'Industrial Products / Goods', quantity: 10, unit_price: 2500, tax_rate: 18 },
    ]);
    setIsFormOpen(true);
  };

  // Line items math
  const calculatedTotals = useMemo(() => {
    let subtotal = 0;
    let totalTax = 0;

    items.forEach((item) => {
      const lineSub = Number(item.quantity) * Number(item.unit_price);
      const lineTax = (lineSub * Number(item.tax_rate)) / 100;
      subtotal += lineSub;
      totalTax += lineTax;
    });

    const disc = Number(discount) || 0;
    const grandTotal = Math.max(0, subtotal - disc + totalTax);

    return {
      subtotal,
      tax_amount: totalTax,
      total_amount: grandTotal,
    };
  }, [items, discount]);

  const handleAddItem = () => {
    setItems([...items, { description: '', quantity: 1, unit_price: 0, tax_rate: 18 }]);
  };

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) return;
    setItems(items.filter((_, i) => i !== index));
  };

  const handleItemChange = (index: number, field: string, val: any) => {
    const updated = [...items];
    updated[index] = { ...updated[index], [field]: val };
    setItems(updated);
  };

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBusiness) return;

    if (!customerId) {
      toast.error('Please select a customer');
      return;
    }

    if (!invoiceNumber.trim()) {
      toast.error('Invoice number is required');
      return;
    }

    setIsSaving(true);
    try {
      // 1. Insert Invoice
      const { data: invData, error: invError } = await supabase
        .from('invoices')
        .insert({
          business_id: currentBusiness.id,
          customer_id: customerId,
          invoice_number: invoiceNumber.trim(),
          invoice_date: invoiceDate,
          due_date: dueDate,
          description: items[0]?.description || 'Invoice',
          subtotal: calculatedTotals.subtotal,
          discount: Number(discount) || 0,
          tax_amount: calculatedTotals.tax_amount,
          total_amount: calculatedTotals.total_amount,
          paid_amount: 0,
          status: 'unpaid',
          notes: notes.trim() || null,
        })
        .select()
        .single();

      if (invError) throw invError;

      // 2. Insert line items
      const lineItemsPayload = items.map((it) => ({
        invoice_id: invData.id,
        description: it.description || 'Item',
        quantity: Number(it.quantity) || 1,
        unit_price: Number(it.unit_price) || 0,
        tax_rate: Number(it.tax_rate) || 0,
        amount: Number(it.quantity) * Number(it.unit_price),
      }));

      const { error: itemsError } = await supabase.from('invoice_items').insert(lineItemsPayload);
      if (itemsError) throw itemsError;

      // 3. Increment next invoice number in settings (never decrease existing serial)
      const numericPart = parseInt(invoiceNumber.replace(/\D/g, ''), 10);
      const currentNext = Number(settings?.next_invoice_number ?? 0);
      if (!isNaN(numericPart) && numericPart + 1 > currentNext) {
        await supabase
          .from('business_settings')
          .update({ next_invoice_number: numericPart + 1 })
          .eq('business_id', currentBusiness.id);
      }

      toast.success(`Invoice ${invoiceNumber} generated successfully!`);
      setIsFormOpen(false);
      fetchInvoices();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to create invoice';
      toast.error(msg);
    } finally {
      setIsSaving(false);
    }
  };

  // Quick Payment Recording
  const handleOpenPay = (inv: Invoice) => {
    setPayInvoice(inv);
    const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
    setPayAmount(remaining);
    setPayRef(`UPI/${Math.floor(100000000000 + Math.random() * 900000000000)}`);
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payInvoice) return;

    if (payAmount <= 0) {
      toast.error('Payment amount must be greater than zero');
      return;
    }

    const remaining = Number(payInvoice.total_amount) - Number(payInvoice.paid_amount);
    if (payAmount > remaining) {
      toast.error(`Payment cannot exceed outstanding balance of ${formatCurrency(remaining)}`);
      return;
    }

    setIsPaying(true);
    try {
      const { error } = await supabase.rpc('record_invoice_payment', {
        p_invoice_id: payInvoice.id,
        p_amount: payAmount,
        p_payment_date: new Date().toISOString().split('T')[0],
        p_payment_method: payMethod,
        p_transaction_reference: payRef.trim() || null,
        p_notes: `Settlement against invoice ${payInvoice.invoice_number}`,
      });

      if (error) throw error;

      toast.success(`Recorded payment of ${formatCurrency(payAmount)} for ${payInvoice.invoice_number}`);
      setPayInvoice(null);
      fetchInvoices();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record payment';
      toast.error(msg);
    } finally {
      setIsPaying(false);
    }
  };

  // Cancel / Delete Invoice
  const handleCancelInvoice = async (inv: Invoice) => {
    if (Number(inv.paid_amount) > 0) {
      toast.error('Cannot cancel an invoice with existing recorded payments. Reverse payments first.');
      return;
    }

    if (!window.confirm(`Are you sure you want to cancel Invoice ${inv.invoice_number}?`)) {
      return;
    }

    try {
      const nextEdited = Array.from(new Set([...(inv.manually_edited_fields || []), 'status']));
      const nextSources = { ...(inv.field_sources || {}), status: 'manual' };
      const { error } = await supabase
        .from('invoices')
        .update({
          status: 'cancelled',
          manually_edited_after_sync: inv.source === 'tally' ? true : inv.manually_edited_after_sync,
          manually_edited_fields: nextEdited,
          field_sources: nextSources,
          updated_at: new Date().toISOString(),
        })
        .eq('id', inv.id);

      if (error) {
        if (error.code === 'PGRST204' || error.message?.includes('Could not find')) {
          const { error: fallbackErr } = await supabase
            .from('invoices')
            .update({ status: 'cancelled', updated_at: new Date().toISOString() })
            .eq('id', inv.id);
          if (fallbackErr) throw fallbackErr;
        } else {
          throw error;
        }
      }
      toast.success(`Invoice ${inv.invoice_number} cancelled.`);
      fetchInvoices();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to cancel invoice';
      toast.error(msg);
    }
  };

  const handleOpenEditInvoice = (inv: Invoice) => {
    setEditInvoice(inv);
    setEditDueDate(inv.due_date || '');
    setEditTotalAmount(Number(inv.total_amount));
    setEditDescription(inv.description || '');
    setEditNotes(inv.notes || '');
  };

  const handleSaveEditedInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editInvoice || !currentBusiness) return;

    const paid = Number(editInvoice.paid_amount || 0);
    if (editTotalAmount <= 0 || editTotalAmount < paid) {
      toast.error(`Invoice total must be at least ${formatCurrency(paid)} (already paid).`);
      return;
    }

    setIsUpdatingInv(true);
    try {
      const nextDueDate = editDueDate.trim() || null;
      const nextDesc = editDescription.trim() || null;
      const nextNotes = editNotes.trim() || null;

      const nextSources = { ...(editInvoice.field_sources || {}) };
      const nextEdited = new Set<string>(editInvoice.manually_edited_fields || []);
      let changedProtected = false;

      if ((editInvoice.due_date || null) !== nextDueDate) {
        nextSources.due_date = 'manual';
        nextEdited.add('due_date');
        changedProtected = true;
      }
      if (Number(editInvoice.total_amount) !== Number(editTotalAmount)) {
        nextSources.total_amount = 'manual';
        nextEdited.add('total_amount');
        changedProtected = true;
      }
      if ((editInvoice.description || null) !== nextDesc) {
        nextSources.description = 'manual';
        nextEdited.add('description');
        changedProtected = true;
      }
      if ((editInvoice.notes || null) !== nextNotes) {
        nextSources.notes = 'manual';
        nextEdited.add('notes');
        changedProtected = true;
      }

      const todayStr = new Date().toISOString().split('T')[0];
      const nextDueStatus = nextDueDate ? 'actual' : 'missing';
      const nextStatus: InvoiceStatus =
        editInvoice.status === 'cancelled'
          ? 'cancelled'
          : paid >= editTotalAmount
            ? 'paid'
            : nextDueDate && nextDueDate < todayStr
              ? 'overdue'
              : paid > 0
                ? 'partially_paid'
                : 'unpaid';

      const baseUpdate: Record<string, unknown> = {
        due_date: nextDueDate,
        total_amount: editTotalAmount,
        description: nextDesc,
        notes: nextNotes,
        status: nextStatus,
        updated_at: new Date().toISOString(),
      };

      const extendedUpdate: Record<string, unknown> = {
        ...baseUpdate,
        due_date_status: nextDueStatus,
        due_date_source: nextDueDate ? 'manual' : 'missing',
        manually_edited_after_sync:
          editInvoice.source === 'tally' && changedProtected
            ? true
            : editInvoice.manually_edited_after_sync,
        manually_edited_fields: Array.from(nextEdited),
        field_sources: nextSources,
      };

      const { error } = await supabase
        .from('invoices')
        .update(extendedUpdate)
        .eq('id', editInvoice.id)
        .eq('business_id', currentBusiness.id);

      if (error) {
        if (error.code === 'PGRST204' || error.message?.includes('Could not find')) {
          const { error: fbErr } = await supabase
            .from('invoices')
            .update(baseUpdate)
            .eq('id', editInvoice.id)
            .eq('business_id', currentBusiness.id);
          if (fbErr) throw fbErr;
        } else {
          throw error;
        }
      }

      toast.success(`Invoice ${editInvoice.invoice_number} updated.`);
      setEditInvoice(null);
      fetchInvoices();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update invoice';
      toast.error(msg);
    } finally {
      setIsUpdatingInv(false);
    }
  };

  // Generate Professional PDF using jsPDF
  const generateInvoicePDF = (inv: Invoice) => {
    try {
      const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const primaryColor = [37, 99, 235]; // Royal Blue
      const slateDark = [15, 23, 42]; // Slate 900
      const slateMuted = [100, 116, 139]; // Slate 500

      // Header Bar
      doc.setFillColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      doc.rect(0, 0, 210, 8, 'F');

      // Business Info (Left)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(18);
      doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
      doc.text(currentBusiness?.name || 'RecoverFlow Merchant', 14, 24);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(slateMuted[0], slateMuted[1], slateMuted[2]);
      if (currentBusiness?.address) {
        doc.text(currentBusiness.address, 14, 29);
      }
      doc.text(`Phone: ${currentBusiness?.phone || '-'}  |  Email: ${currentBusiness?.email || '-'}`, 14, 34);
      if (currentBusiness?.gstin) {
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
        doc.text(`GSTIN: ${currentBusiness.gstin}`, 14, 39);
      }

      // TAX INVOICE Title (Right)
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(22);
      doc.setTextColor(primaryColor[0], primaryColor[1], primaryColor[2]);
      doc.text('TAX INVOICE', 196, 24, { align: 'right' });

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
      doc.text(`Invoice No: ${inv.invoice_number}`, 196, 30, { align: 'right' });
      doc.text(`Date: ${formatDate(inv.invoice_date)}`, 196, 35, { align: 'right' });
      doc.text(`Due Date: ${formatDate(inv.due_date)}`, 196, 40, { align: 'right' });

      // Horizontal Divider
      doc.setDrawColor(226, 232, 240);
      doc.line(14, 46, 196, 46);

      // Bill To Box
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(14, 50, 182, 28, 2, 2, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(slateMuted[0], slateMuted[1], slateMuted[2]);
      doc.text('BILL TO / RECIPIENT:', 18, 56);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
      doc.text(inv.customer?.name || 'Customer Name', 18, 62);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(slateMuted[0], slateMuted[1], slateMuted[2]);
      if (inv.customer?.company_name) {
        doc.text(inv.customer.company_name, 18, 67);
      }
      doc.text(`Phone: ${inv.customer?.phone || '-'}  |  GSTIN: ${inv.customer?.gstin || 'Unregistered'}`, 18, 72);

      // Items Table Header
      let y = 86;
      doc.setFillColor(37, 99, 235);
      doc.rect(14, y, 182, 8, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9);
      doc.setTextColor(255, 255, 255);
      doc.text('#', 18, y + 5.5);
      doc.text('Item Description', 28, y + 5.5);
      doc.text('Qty', 115, y + 5.5, { align: 'right' });
      doc.text('Rate', 140, y + 5.5, { align: 'right' });
      doc.text('GST %', 162, y + 5.5, { align: 'right' });
      doc.text('Amount (INR)', 192, y + 5.5, { align: 'right' });

      y += 8;
      doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
      doc.setFont('helvetica', 'normal');

      const lineItems = inv.items && inv.items.length > 0 ? inv.items : [
        { description: inv.description || 'Supply of Goods / Services', quantity: 1, unit_price: Number(inv.subtotal), tax_rate: 18, amount: Number(inv.subtotal) }
      ];

      lineItems.forEach((it, idx) => {
        y += 7;
        doc.setFontSize(9);
        doc.text(String(idx + 1), 18, y);
        doc.text(it.description, 28, y);
        doc.text(String(it.quantity), 115, y, { align: 'right' });
        doc.text(String(it.unit_price.toFixed(2)), 140, y, { align: 'right' });
        doc.text(`${it.tax_rate}%`, 162, y, { align: 'right' });
        doc.text(String(it.amount.toFixed(2)), 192, y, { align: 'right' });

        doc.setDrawColor(241, 245, 249);
        doc.line(14, y + 2, 196, y + 2);
      });

      // Totals Box
      y += 12;
      doc.setDrawColor(226, 232, 240);
      doc.line(120, y, 196, y);

      const addSummaryLine = (label: string, val: string, isBold: boolean = false, isAccent: boolean = false) => {
        y += 6;
        doc.setFont('helvetica', isBold ? 'bold' : 'normal');
        doc.setFontSize(isBold ? 10 : 9);
        doc.setTextColor(isAccent ? primaryColor[0] : slateDark[0], isAccent ? primaryColor[1] : slateDark[1], isAccent ? primaryColor[2] : slateDark[2]);
        doc.text(label, 122, y);
        doc.text(val, 192, y, { align: 'right' });
      };

      addSummaryLine('Subtotal:', `Rs. ${Number(inv.subtotal).toFixed(2)}`);
      if (Number(inv.discount) > 0) {
        addSummaryLine('Discount:', `-Rs. ${Number(inv.discount).toFixed(2)}`);
      }
      addSummaryLine('Tax (GST):', `+Rs. ${Number(inv.tax_amount).toFixed(2)}`);
      addSummaryLine('Total Amount:', `Rs. ${Number(inv.total_amount).toFixed(2)}`, true, true);
      addSummaryLine('Paid Amount:', `Rs. ${Number(inv.paid_amount).toFixed(2)}`);
      
      const remainingBalance = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
      addSummaryLine('Remaining Balance:', `Rs. ${remainingBalance.toFixed(2)}`, true);

      // Notes & Bank Payment Terms
      y += 16;
      doc.setFillColor(248, 250, 252);
      doc.roundedRect(14, y, 182, 26, 2, 2, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(slateMuted[0], slateMuted[1], slateMuted[2]);
      doc.text('TERMS & CONDITIONS:', 18, y + 6);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(slateDark[0], slateDark[1], slateDark[2]);
      doc.text(inv.notes || 'Please clear outstanding balance within credit terms.', 18, y + 12);
      doc.text('Subject to local jurisdiction. Goods once sold will not be taken back.', 18, y + 17);
      doc.text(settings?.signature_text || 'Thank you for your business!', 18, y + 22);

      // Save PDF
      doc.save(`${inv.invoice_number}_${inv.customer?.name || 'Invoice'}.pdf`);
      toast.success(`Downloaded ${inv.invoice_number} PDF`);
    } catch (err) {
      console.error('Error generating PDF:', err);
      toast.error('Failed to generate PDF invoice');
    }
  };

  // Filtered invoice list
  const filteredInvoices = useMemo(() => {
    return invoices.filter((inv) => {
      const matchesSearch =
        inv.invoice_number.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (inv.customer?.name && inv.customer.name.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (inv.customer?.company_name && inv.customer.company_name.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;

      if (statusFilter === 'all') return true;
      return inv.status === statusFilter;
    });
  }, [invoices, searchQuery, statusFilter]);

  // Multi-select helpers for combined WhatsApp reminders
  const openFilteredInvoices = useMemo(
    () =>
      filteredInvoices.filter(
        (inv) =>
          inv.status !== 'cancelled' &&
          Number(inv.total_amount) - Number(inv.paid_amount) > 0
      ),
    [filteredInvoices]
  );

  const selectedOpenInvoices = useMemo(
    () =>
      invoices.filter(
        (inv) =>
          selectedInvoiceIds.includes(inv.id) &&
          inv.status !== 'cancelled' &&
          Number(inv.total_amount) - Number(inv.paid_amount) > 0
      ),
    [invoices, selectedInvoiceIds]
  );

  const selectedUniqueCustomerIds = useMemo(
    () => Array.from(new Set(selectedOpenInvoices.map((inv) => inv.customer_id))),
    [selectedOpenInvoices]
  );

  const selectedCombinedTotal = useMemo(
    () =>
      selectedOpenInvoices.reduce(
        (sum, inv) => sum + Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount)),
        0
      ),
    [selectedOpenInvoices]
  );

  const toggleInvoiceSelection = (invoiceId: string) => {
    setSelectedInvoiceIds((prev) =>
      prev.includes(invoiceId) ? prev.filter((id) => id !== invoiceId) : [...prev, invoiceId]
    );
  };

  const handleOpenCombinedSelected = () => {
    if (selectedOpenInvoices.length === 0) return;
    if (selectedUniqueCustomerIds.length > 1) {
      toast.error('Please select invoices belonging to the same customer for a combined reminder.');
      return;
    }
    setReminderInitialIds(selectedOpenInvoices.map((i) => i.id));
    setReminderTarget(selectedOpenInvoices[0]);
  };

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Invoice Management
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Create credit invoices, calculate GST/discounts, track settlement states, and generate PDF bills
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (invoices.length === 0) {
                toast.info('No invoices to export');
                return;
              }
              const sheets = buildExportSheets('invoices', {
                businessName: currentBusiness?.name || 'RecoverFlow',
                customers,
                invoices,
                payments: [],
              });
              exportSheetsToFile(sheets, 'RecoverFlow_Invoices', 'xlsx');
              toast.success('Invoices exported to Excel (.xlsx)');
            }}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Download className="w-3.5 h-3.5 mr-1.5" />
            Export Excel
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (invoices.length === 0) {
                toast.info('No invoices to export');
                return;
              }
              const headers = ['Invoice #', 'Customer Name', 'Invoice Date', 'Due Date', 'Total Amount', 'Paid Amount', 'Outstanding', 'Status'];
              const rows = invoices.map((i) => [
                i.invoice_number,
                `"${i.customer?.name || ''}"`,
                i.invoice_date,
                i.due_date,
                i.total_amount,
                i.paid_amount,
                Math.max(0, Number(i.total_amount) - Number(i.paid_amount)),
                i.status,
              ]);
              const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
              const encodedUri = encodeURI(csvContent);
              const link = document.createElement('a');
              link.setAttribute('href', encodedUri);
              link.setAttribute('download', `RecoverFlow_Invoices_${new Date().toISOString().split('T')[0]}.csv`);
              document.body.appendChild(link);
              link.click();
              document.body.removeChild(link);
              toast.success('Invoices exported to CSV');
            }}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Download className="w-3.5 h-3.5 mr-1.5" />
            Export CSV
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
            Create New Invoice
          </Button>
        </div>
      </div>

      {/* Search and Filters Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white p-3 rounded-2xl border border-slate-200/80 shadow-xs">
        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
          <Input
            placeholder="Search by invoice # or customer..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 text-xs h-9 rounded-xl border-slate-200"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
          {['all', 'overdue', 'unpaid', 'partially_paid', 'paid'].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
              className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all capitalize ${
                statusFilter === st
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {st.replace('_', ' ')}
            </button>
          ))}
        </div>
      </div>

      {/* Selection Action Bar for Combined Reminders */}
      {selectedOpenInvoices.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-emerald-50/90 border border-emerald-200 px-4 py-2.5 rounded-2xl text-xs">
          <div className="flex flex-wrap items-center gap-2 text-slate-800">
            <Layers className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-semibold">
              {selectedOpenInvoices.length} invoice{selectedOpenInvoices.length > 1 ? 's' : ''} selected
            </span>
            {selectedUniqueCustomerIds.length === 1 ? (
              <>
                <span className="text-slate-600">
                  for <strong>{selectedOpenInvoices[0].customer?.name}</strong>
                </span>
                <span className="font-mono font-bold text-rose-600">
                  ({formatCurrency(selectedCombinedTotal)})
                </span>
              </>
            ) : (
              <span className="text-amber-700 font-medium">
                across {selectedUniqueCustomerIds.length} customers — select invoices of one customer to combine
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelectedInvoiceIds([])}
              className="h-8 px-2.5 text-xs text-slate-600 hover:bg-emerald-100/60"
            >
              Clear
            </Button>
            <Button
              size="sm"
              disabled={selectedUniqueCustomerIds.length !== 1}
              onClick={handleOpenCombinedSelected}
              className="h-8 px-3 text-xs bg-[#25D366] hover:bg-[#20bd5a] text-white rounded-lg gap-1.5 shadow-xs disabled:opacity-50"
            >
              <MessageSquare className="w-3.5 h-3.5 fill-white" />
              Send Combined Reminder
            </Button>
          </div>
        </div>
      )}

      {/* Invoices Table */}
      <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200/80 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <tr>
                  <th className="py-3 pl-4 pr-2 w-8">
                    <Checkbox
                      aria-label="Select all open invoices"
                      checked={
                        openFilteredInvoices.length > 0 &&
                        openFilteredInvoices.every((inv) => selectedInvoiceIds.includes(inv.id))
                      }
                      onCheckedChange={(checked) => {
                        if (checked) {
                          setSelectedInvoiceIds(openFilteredInvoices.map((inv) => inv.id));
                        } else {
                          setSelectedInvoiceIds([]);
                        }
                      }}
                    />
                  </th>
                  <th className="py-3 px-4">Invoice #</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Due Date</th>
                  <th className="py-3 px-4 text-right">Total Amount</th>
                  <th className="py-3 px-4 text-right">Paid</th>
                  <th className="py-3 px-4 text-right">Outstanding</th>
                  <th className="py-3 px-4 text-center">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="text-center py-12 text-slate-400">
                      No invoices found matching your filters.
                    </td>
                  </tr>
                ) : (
                  filteredInvoices.map((inv) => {
                    const remaining = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
                    const days = getInvoiceOverdueDays(inv);
                    const reliableDue = hasReliableDueDate(inv);
                    const isSelectable = remaining > 0 && inv.status !== 'cancelled';
                    const isSelected = selectedInvoiceIds.includes(inv.id);

                    return (
                      <tr
                        key={inv.id}
                        className={`hover:bg-slate-50/80 transition-colors ${isSelected ? 'bg-emerald-50/40' : ''}`}
                      >
                        <td className="py-3 pl-4 pr-2">
                          {isSelectable ? (
                            <Checkbox
                              aria-label={`Select ${inv.invoice_number}`}
                              checked={isSelected}
                              onCheckedChange={() => toggleInvoiceSelection(inv.id)}
                            />
                          ) : null}
                        </td>
                        <td className="py-3 px-4">
                          <span className="font-bold text-blue-600 font-mono">
                            {inv.invoice_number}
                          </span>
                        </td>

                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900">{inv.customer?.name}</div>
                          {inv.customer?.company_name && (
                            <div className="text-[11px] text-slate-500 truncate max-w-xs">
                              {inv.customer.company_name}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4 text-slate-600">{formatDate(inv.invoice_date)}</td>

                        <td className="py-3 px-4">
                          {reliableDue ? (
                            <div className="flex items-center gap-1 text-slate-800">
                              <span>{formatDate(inv.due_date)}</span>
                              {inv.due_date_status === 'estimated' && (
                                <span
                                  title="Estimated from Tally credit period"
                                  className="px-1.5 py-0.2 rounded text-[9px] font-semibold bg-blue-50 text-blue-700 border border-blue-200"
                                >
                                  Est.
                                </span>
                              )}
                            </div>
                          ) : (
                            <span
                              title={
                                inv.due_date_status === 'unknown'
                                  ? 'Historical Tally due date provenance could not be verified'
                                  : 'No bill due date available from Tally'
                              }
                              className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800"
                            >
                              {inv.due_date_status === 'unknown'
                                ? inv.due_date
                                  ? `Unverified (${formatDate(inv.due_date)})`
                                  : 'Unverified Date'
                                : 'Missing Due Date'}
                            </span>
                          )}
                          {remaining > 0 && reliableDue && days > 0 && (
                            <span className="text-[10px] text-rose-600 font-semibold block">
                              {days}d overdue
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right font-medium text-slate-900">
                          {formatCurrency(inv.total_amount)}
                        </td>

                        <td className="py-3 px-4 text-right font-medium text-emerald-600">
                          {formatCurrency(inv.paid_amount)}
                        </td>

                        <td className="py-3 px-4 text-right font-bold text-rose-600">
                          {formatCurrency(remaining)}
                        </td>

                        <td className="py-3 px-4 text-center">
                          {inv.status === 'paid' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                              Paid
                            </span>
                          )}
                          {inv.status === 'partially_paid' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                              Partial
                            </span>
                          )}
                          {inv.status === 'overdue' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700">
                              Overdue
                            </span>
                          )}
                          {inv.status === 'unpaid' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                              Unpaid
                            </span>
                          )}
                          {inv.status === 'cancelled' && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-500 line-through">
                              Cancelled
                            </span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right">
                          <div className="flex items-center justify-end gap-1">
                            {remaining > 0 && inv.status !== 'cancelled' && (
                              <>
                                <Button
                                  size="sm"
                                  onClick={() => handleOpenPay(inv)}
                                  className="h-7 px-2 text-[11px] bg-emerald-600 hover:bg-emerald-700 text-white rounded-md"
                                  title="Record Payment"
                                >
                                  <CreditCard className="w-3 h-3 mr-1" />
                                  Pay
                                </Button>

                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => {
                                    setReminderInitialIds(undefined);
                                    setReminderTarget(inv);
                                  }}
                                  className="h-7 w-7 p-0 text-[#25D366] hover:bg-emerald-50 rounded-lg"
                                  title="WhatsApp Reminder"
                                >
                                  <MessageSquare className="w-3.5 h-3.5 fill-current" />
                                </Button>
                              </>
                            )}

                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => generateInvoicePDF(inv)}
                              className="h-7 w-7 p-0 text-slate-600 hover:bg-slate-100 rounded-lg"
                              title="Download PDF"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </Button>

                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" className="h-7 w-7 p-0 rounded-lg">
                                  <MoreVertical className="w-3.5 h-3.5 text-slate-500" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="text-xs">
                                <DropdownMenuItem onClick={() => setViewInvoice(inv)}>
                                  <Eye className="w-3.5 h-3.5 mr-2" />
                                  Preview Invoice Details
                                </DropdownMenuItem>
                                {inv.status !== 'cancelled' && (
                                  <DropdownMenuItem onClick={() => handleOpenEditInvoice(inv)}>
                                    <Edit className="w-3.5 h-3.5 mr-2" />
                                    Edit Invoice Details
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem onClick={() => generateInvoicePDF(inv)}>
                                  <Download className="w-3.5 h-3.5 mr-2" />
                                  Download PDF File
                                </DropdownMenuItem>
                                {Number(inv.paid_amount) === 0 && inv.status !== 'cancelled' && (
                                  <DropdownMenuItem
                                    onClick={() => handleCancelInvoice(inv)}
                                    className="text-rose-600"
                                  >
                                    <Trash2 className="w-3.5 h-3.5 mr-2" />
                                    Cancel Invoice
                                  </DropdownMenuItem>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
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

      {/* Invoice Creation Dialog with dynamic line items */}
      <Dialog open={isFormOpen} onOpenChange={setIsFormOpen}>
        <DialogContent className="max-w-3xl bg-white rounded-2xl p-6 border-slate-200 max-h-[90vh] overflow-y-auto">
          <DialogHeader className="border-b border-slate-100 pb-3">
            <DialogTitle className="text-base font-bold text-slate-900">
              Create New Sales Invoice
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Issue an accounts receivable invoice for credit supplies to your buyer
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateInvoice} className="space-y-4 pt-2">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div className="space-y-1 md:col-span-2">
                <Label className="text-xs font-semibold text-slate-700">Select Customer / Debtor *</Label>
                <Select value={customerId} onValueChange={setCustomerId}>
                  <SelectTrigger className="text-xs h-9 rounded-lg">
                    <SelectValue placeholder="Choose customer" />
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

              <div className="space-y-1">
                <Label htmlFor="invNum" className="text-xs font-semibold text-slate-700">
                  Invoice Number *
                </Label>
                <Input
                  id="invNum"
                  required
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  className="text-xs h-9 rounded-lg font-mono font-bold text-blue-600"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="invDate" className="text-xs font-semibold text-slate-700">
                  Invoice Date *
                </Label>
                <Input
                  id="invDate"
                  type="date"
                  required
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  className="text-xs h-9 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor="dueDate" className="text-xs font-semibold text-slate-700">
                  Payment Due Date *
                </Label>
                <Input
                  id="dueDate"
                  type="date"
                  required
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="text-xs h-9 rounded-lg"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="discount" className="text-xs font-semibold text-slate-700">
                  Cash Discount (₹)
                </Label>
                <Input
                  id="discount"
                  type="number"
                  min="0"
                  value={discount}
                  onChange={(e) => setDiscount(Number(e.target.value))}
                  className="text-xs h-9 rounded-lg font-mono"
                />
              </div>
            </div>

            {/* Line Items Builder */}
            <div className="pt-2 border-t border-slate-100">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-bold text-slate-800">
                  Invoice Line Items (Products / Services)
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleAddItem}
                  className="text-xs h-7 rounded-lg text-blue-600 border-blue-200"
                >
                  <Plus className="w-3 h-3 mr-1" /> Add Row
                </Button>
              </div>

              <div className="space-y-2">
                {items.map((item, idx) => {
                  const lineTotal = Number(item.quantity) * Number(item.unit_price);
                  return (
                    <div
                      key={idx}
                      className="grid grid-cols-12 gap-2 items-center bg-slate-50 p-2.5 rounded-xl border border-slate-200/80"
                    >
                      <div className="col-span-5">
                        <Input
                          placeholder="Item description or SKU"
                          value={item.description}
                          onChange={(e) => handleItemChange(idx, 'description', e.target.value)}
                          className="text-xs h-8 rounded-lg bg-white"
                        />
                      </div>
                      <div className="col-span-2">
                        <Input
                          type="number"
                          placeholder="Qty"
                          min="1"
                          value={item.quantity}
                          onChange={(e) => handleItemChange(idx, 'quantity', Number(e.target.value))}
                          className="text-xs h-8 rounded-lg bg-white font-mono text-center"
                        />
                      </div>
                      <div className="col-span-2">
                        <Input
                          type="number"
                          placeholder="Price"
                          min="0"
                          value={item.unit_price}
                          onChange={(e) => handleItemChange(idx, 'unit_price', Number(e.target.value))}
                          className="text-xs h-8 rounded-lg bg-white font-mono text-right"
                        />
                      </div>
                      <div className="col-span-2 text-right font-mono font-semibold text-slate-800 text-xs">
                        {formatCurrency(lineTotal)}
                      </div>
                      <div className="col-span-1 text-center">
                        <button
                          type="button"
                          onClick={() => handleRemoveItem(idx)}
                          disabled={items.length <= 1}
                          className="text-slate-400 hover:text-rose-600 disabled:opacity-30 p-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Calculations Summary Box */}
            <div className="bg-slate-50 p-3 rounded-xl border border-slate-200/80 flex flex-col items-end gap-1 text-xs">
              <div className="flex justify-between w-64 text-slate-600">
                <span>Subtotal:</span>
                <span className="font-mono">{formatCurrency(calculatedTotals.subtotal)}</span>
              </div>
              {discount > 0 && (
                <div className="flex justify-between w-64 text-slate-600">
                  <span>Discount:</span>
                  <span className="font-mono text-emerald-600">-{formatCurrency(discount)}</span>
                </div>
              )}
              <div className="flex justify-between w-64 text-slate-600">
                <span>GST Tax (18%):</span>
                <span className="font-mono">+{formatCurrency(calculatedTotals.tax_amount)}</span>
              </div>
              <div className="flex justify-between w-64 font-bold text-slate-900 pt-1 border-t border-slate-200 text-sm">
                <span>Total Payable:</span>
                <span className="font-mono text-blue-600">
                  {formatCurrency(calculatedTotals.total_amount)}
                </span>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="notes" className="text-xs font-semibold text-slate-700">
                Payment Terms & Notes
              </Label>
              <Input
                id="notes"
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
                className="bg-blue-600 hover:bg-blue-700 text-white text-xs"
              >
                {isSaving ? 'Creating Invoice...' : 'Generate & Issue Invoice'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Record Payment Dialog */}
      <Dialog open={!!payInvoice} onOpenChange={() => setPayInvoice(null)}>
        <DialogContent className="max-w-md bg-white rounded-2xl p-6 border-slate-200">
          <DialogHeader className="border-b border-slate-100 pb-3">
            <DialogTitle className="text-base font-bold text-slate-900 flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-emerald-600" />
              <span>Record Settlement Payment</span>
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-500">
              Apply funds received against Invoice #{payInvoice?.invoice_number}
            </DialogDescription>
          </DialogHeader>

          {payInvoice && (
            <form onSubmit={handleRecordPayment} className="space-y-4 pt-2">
              <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-xl space-y-1 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>Customer:</span>
                  <span className="font-semibold text-slate-900">{payInvoice.customer?.name}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Invoice Total:</span>
                  <span className="font-mono">{formatCurrency(payInvoice.total_amount)}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Already Settled:</span>
                  <span className="font-mono text-emerald-600">{formatCurrency(payInvoice.paid_amount)}</span>
                </div>
                <div className="flex justify-between font-bold text-slate-900 pt-1 border-t border-slate-200">
                  <span>Remaining Due:</span>
                  <span className="font-mono text-rose-600">
                    {formatCurrency(Number(payInvoice.total_amount) - Number(payInvoice.paid_amount))}
                  </span>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="payAmt" className="text-xs font-semibold text-slate-700">
                  Amount Received (₹) *
                </Label>
                <Input
                  id="payAmt"
                  type="number"
                  step="0.01"
                  required
                  value={payAmount}
                  onChange={(e) => setPayAmount(Number(e.target.value))}
                  className="text-sm h-9 rounded-lg font-mono font-bold text-emerald-600"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Payment Mode</Label>
                  <Select value={payMethod} onValueChange={(val: any) => setPayMethod(val)}>
                    <SelectTrigger className="text-xs h-9 rounded-lg">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="UPI">UPI (GPay / PhonePe)</SelectItem>
                      <SelectItem value="Bank Transfer">NEFT / RTGS</SelectItem>
                      <SelectItem value="Cash">Cash Receipt</SelectItem>
                      <SelectItem value="Cheque">Bank Cheque</SelectItem>
                      <SelectItem value="Other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="txRef" className="text-xs font-semibold text-slate-700">
                    UTR / Reference #
                  </Label>
                  <Input
                    id="txRef"
                    placeholder="e.g. UPI/1234..."
                    value={payRef}
                    onChange={(e) => setPayRef(e.target.value)}
                    className="text-xs h-9 rounded-lg font-mono"
                  />
                </div>
              </div>

              <DialogFooter className="pt-3 border-t border-slate-100">
                <Button type="button" variant="outline" size="sm" onClick={() => setPayInvoice(null)} className="text-xs">
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={isPaying}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs"
                >
                  {isPaying ? 'Recording...' : 'Confirm Receipt'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* WhatsApp Modal */}
      <WhatsAppReminderModal
        isOpen={!!reminderTarget}
        onClose={() => {
          setReminderTarget(null);
          setReminderInitialIds(undefined);
        }}
        customer={reminderTarget?.customer || null}
        invoice={reminderTarget}
        customerInvoices={invoices}
        initialSelectedInvoiceIds={reminderInitialIds}
        onSuccess={() => {
          setSelectedInvoiceIds([]);
          fetchInvoices();
        }}
      />

      {/* Guided Excel / CSV Import Modal */}
      <CsvImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        type="invoices"
        onSuccess={fetchInvoices}
      />

      {/* Edit Invoice Dialog */}
      <Dialog open={!!editInvoice} onOpenChange={() => setEditInvoice(null)}>
        <DialogContent className="max-w-md bg-white rounded-2xl p-6 border-slate-200">
          {editInvoice && (
            <>
              <DialogHeader className="border-b border-slate-100 pb-3">
                <DialogTitle className="text-base font-bold text-slate-900">
                  Edit Invoice {editInvoice.invoice_number}
                </DialogTitle>
                <DialogDescription className="text-xs text-slate-500">
                  {editInvoice.source === 'tally'
                    ? 'Manual changes on Tally-synced invoices are protected from silent overwrites.'
                    : 'Update due date, amount, or notes.'}
                </DialogDescription>
              </DialogHeader>

              <form onSubmit={handleSaveEditedInvoice} className="space-y-3 pt-2 text-xs">
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Due Date</Label>
                  <Input
                    type="date"
                    value={editDueDate}
                    onChange={(e) => setEditDueDate(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Total Amount (INR)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    value={editTotalAmount}
                    onChange={(e) => setEditTotalAmount(Number(e.target.value))}
                    className="text-xs h-9 rounded-lg font-mono"
                    required
                  />
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Description</Label>
                  <Input
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-slate-700">Notes</Label>
                  <Input
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    className="text-xs h-9 rounded-lg"
                  />
                </div>

                <DialogFooter className="pt-3 border-t border-slate-100">
                  <Button type="button" variant="outline" size="sm" onClick={() => setEditInvoice(null)} className="text-xs">
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={isUpdatingInv}
                    className="bg-blue-600 hover:bg-blue-700 text-white text-xs"
                  >
                    {isUpdatingInv ? 'Saving...' : 'Save Changes'}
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
