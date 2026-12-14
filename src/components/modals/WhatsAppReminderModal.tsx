import React, { useState, useEffect, useMemo, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, ReminderType, FollowUpStatus } from '@/types/database';
import { formatCurrency, formatDate, generateWhatsAppLink, getOverdueDays } from '@/lib/formatters';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { toast } from 'sonner';
import {
  MessageSquare,
  ExternalLink,
  Phone,
  Calendar,
  Layers,
  FileText,
  RotateCcw,
} from 'lucide-react';

interface WhatsAppReminderModalProps {
  isOpen: boolean;
  onClose: () => void;
  customer: Customer | null;
  invoice?: Invoice | null;
  customerInvoices?: Invoice[];
  initialSelectedInvoiceIds?: string[];
  onSuccess?: () => void;
}

type ReminderMode = 'single' | 'combined';

export const WhatsAppReminderModal: React.FC<WhatsAppReminderModalProps> = ({
  isOpen,
  onClose,
  customer,
  invoice,
  customerInvoices,
  initialSelectedInvoiceIds,
  onSuccess,
}) => {
  const { currentBusiness, settings } = useAuth();
  const [message, setMessage] = useState('');
  const [responseNotes, setResponseNotes] = useState('');
  const [status, setStatus] = useState<FollowUpStatus>('sent');
  const [nextFollowUpDate, setNextFollowUpDate] = useState('');
  const [reminderType, setReminderType] = useState<ReminderType>('whatsapp');
  const [hasOpenedWhatsApp, setHasOpenedWhatsApp] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Multi-invoice support state
  const [fetchedInvoices, setFetchedInvoices] = useState<Invoice[]>([]);
  const [loadingInvoices, setLoadingInvoices] = useState(false);
  const [mode, setMode] = useState<ReminderMode>('single');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const initializedOpenRef = useRef(false);

  // Fetch customer's pending invoices if parent did not supply customerInvoices
  useEffect(() => {
    if (!isOpen || !customer || !currentBusiness) {
      setFetchedInvoices([]);
      return;
    }

    if (customerInvoices !== undefined) {
      setLoadingInvoices(false);
      return;
    }

    let cancelled = false;
    const loadOpenInvoices = async () => {
      setLoadingInvoices(true);
      try {
        const { data, error } = await supabase
          .from('invoices')
          .select('*')
          .eq('business_id', currentBusiness.id)
          .eq('customer_id', customer.id)
          .neq('status', 'paid')
          .neq('status', 'cancelled')
          .order('due_date', { ascending: true });

        if (!error && !cancelled) {
          setFetchedInvoices((data || []) as Invoice[]);
        }
      } catch (err) {
        console.error('Failed to load customer open invoices:', err);
      } finally {
        if (!cancelled) setLoadingInvoices(false);
      }
    };

    loadOpenInvoices();
    return () => {
      cancelled = true;
    };
  }, [isOpen, customer, currentBusiness, customerInvoices]);

  // All unpaid/pending invoices for this customer, sorted by due_date then invoice_number
  const pendingInvoices = useMemo(() => {
    if (!customer) return [];
    const source = customerInvoices !== undefined ? customerInvoices : fetchedInvoices;
    const map = new Map<string, Invoice>();

    source.forEach((inv) => {
      if (inv.customer_id !== customer.id) return;
      if (inv.status === 'paid' || inv.status === 'cancelled') return;
      const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
      if (remaining > 0) {
        map.set(inv.id, inv);
      }
    });

    if (invoice && invoice.customer_id === customer.id && invoice.status !== 'cancelled') {
      const remaining = Number(invoice.total_amount) - Number(invoice.paid_amount);
      if (remaining > 0 && !map.has(invoice.id)) {
        map.set(invoice.id, invoice);
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      const dateCmp = (a.due_date || '').localeCompare(b.due_date || '');
      if (dateCmp !== 0) return dateCmp;
      return (a.invoice_number || '').localeCompare(b.invoice_number || '', undefined, { numeric: true });
    });
  }, [customer, customerInvoices, fetchedInvoices, invoice]);

  // Invoices sharing the same due date as the clicked invoice
  const sameDueDateInvoices = useMemo(() => {
    if (!invoice?.due_date) return [];
    return pendingInvoices.filter((inv) => inv.due_date === invoice.due_date);
  }, [pendingInvoices, invoice]);

  // Reset modal initialization flag on close
  useEffect(() => {
    if (!isOpen) {
      initializedOpenRef.current = false;
    }
  }, [isOpen]);

  // Initialize mode, selection, and follow-up defaults once when modal opens
  useEffect(() => {
    if (!isOpen || !customer || loadingInvoices) return;
    if (initializedOpenRef.current) return;

    initializedOpenRef.current = true;
    setHasOpenedWhatsApp(false);
    setResponseNotes('');
    setStatus('sent');
    setReminderType('whatsapp');

    const d = new Date();
    d.setDate(d.getDate() + 3);
    setNextFollowUpDate(d.toISOString().split('T')[0]);

    const validInitialIds = (initialSelectedInvoiceIds || []).filter((id) =>
      pendingInvoices.some((inv) => inv.id === id)
    );

    if (validInitialIds.length > 1) {
      setMode('combined');
      setSelectedIds(validInitialIds);
    } else if (validInitialIds.length === 1) {
      setMode('single');
      setSelectedIds(validInitialIds);
    } else if (invoice && sameDueDateInvoices.length > 1) {
      // Automatically default to combining invoices that share the same due date
      setMode('combined');
      setSelectedIds(sameDueDateInvoices.map((inv) => inv.id));
    } else if (!invoice && pendingInvoices.length > 1) {
      setMode('combined');
      setSelectedIds(pendingInvoices.map((inv) => inv.id));
    } else if (invoice) {
      setMode('single');
      setSelectedIds([invoice.id]);
    } else if (pendingInvoices.length === 1) {
      setMode('single');
      setSelectedIds([pendingInvoices[0].id]);
    } else {
      setMode('single');
      setSelectedIds([]);
    }
  }, [isOpen, customer, loadingInvoices, invoice, pendingInvoices, sameDueDateInvoices, initialSelectedInvoiceIds]);

  const selectedInvoices = useMemo(() => {
    if (mode === 'single') {
      const targetId = invoice?.id || selectedIds[0];
      const found = pendingInvoices.find((inv) => inv.id === targetId) || invoice;
      return found ? [found] : [];
    }
    return pendingInvoices.filter((inv) => selectedIds.includes(inv.id));
  }, [mode, invoice, selectedIds, pendingInvoices]);

  const buildTemplateMessage = (targets: Invoice[]): string => {
    if (!customer) return '';
    const bizName = currentBusiness?.name || 'Our Company';

    if (targets.length <= 1) {
      const target = targets[0] || invoice || null;
      const remainingAmount = target
        ? Math.max(0, Number(target.total_amount) - Number(target.paid_amount))
        : (customer.outstanding_balance || 0);

      const template =
        settings?.whatsapp_template ||
        `Hello {customer_name},

This is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.

The outstanding amount is {amount}, and the due date was {due_date}.

Kindly let us know when we can expect the payment.

Thank you,
{business_name}`;

      return template
        .replace(/{customer_name}/g, customer.name)
        .replace(/{company_name}/g, customer.company_name || customer.name)
        .replace(/{invoice_number}/g, target?.invoice_number || 'Outstanding Invoices')
        .replace(/{invoice_date}/g, formatDate(target?.invoice_date || new Date().toISOString()))
        .replace(/{due_date}/g, formatDate(target?.due_date || new Date().toISOString()))
        .replace(/{amount}/g, formatCurrency(remainingAmount))
        .replace(/{business_name}/g, bizName);
    }

    const allSameDueDate = targets.every((inv) => inv.due_date === targets[0].due_date);
    const totalCombined = targets.reduce(
      (sum, inv) => sum + Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount)),
      0
    );

    const lines = targets.map((inv, idx) => {
      const bal = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
      if (allSameDueDate) {
        return `${idx + 1}. Invoice ${inv.invoice_number} (Dated: ${formatDate(inv.invoice_date)}) — Outstanding: ${formatCurrency(bal)}`;
      }
      return `${idx + 1}. Invoice ${inv.invoice_number} (Dated: ${formatDate(inv.invoice_date)} | Due: ${formatDate(inv.due_date)}) — Outstanding: ${formatCurrency(bal)}`;
    });

    const breakdown =
      targets.length <= 4
        ? ` (${targets
            .map((inv) => formatCurrency(Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount))))
            .join(' + ')})`
        : '';

    const introLine = allSameDueDate
      ? `This is a friendly reminder regarding your ${targets.length} pending invoices due on ${formatDate(targets[0].due_date)}:`
      : `This is a friendly reminder regarding your ${targets.length} pending invoices:`;

    return `Hello ${customer.name},

${introLine}

${lines.join('\n')}

Total Combined Outstanding Amount: ${formatCurrency(totalCombined)}${breakdown}

Kindly let us know when we can expect the payment.

Thank you,
${bizName}`;
  };

  // Regenerate message whenever selection, mode, customer, or settings update
  useEffect(() => {
    if (!isOpen || !customer || loadingInvoices) return;
    setMessage(buildTemplateMessage(selectedInvoices));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, customer, loadingInvoices, mode, selectedIds, settings, currentBusiness]);

  const handleModeChange = (nextMode: ReminderMode) => {
    setMode(nextMode);
    if (nextMode === 'single') {
      const singleId = invoice?.id || selectedIds[0] || pendingInvoices[0]?.id;
      setSelectedIds(singleId ? [singleId] : []);
    } else {
      if (selectedIds.length <= 1) {
        if (sameDueDateInvoices.length > 1) {
          setSelectedIds(sameDueDateInvoices.map((i) => i.id));
        } else {
          setSelectedIds(pendingInvoices.map((i) => i.id));
        }
      }
    }
  };

  const handleToggleInvoice = (invoiceId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(invoiceId)) {
        return prev.filter((id) => id !== invoiceId);
      }
      return [...prev, invoiceId];
    });
  };

  const handleOpenWhatsApp = () => {
    if (!customer?.phone) {
      toast.error('Customer has no phone number on record');
      return;
    }
    if (pendingInvoices.length > 0 && selectedInvoices.length === 0) {
      toast.error('Please select at least one invoice to include in the reminder');
      return;
    }
    const link = generateWhatsAppLink(customer.phone, message);
    window.open(link, '_blank');
    setHasOpenedWhatsApp(true);
    toast.info('Opened WhatsApp chat in a new tab. You can now log the follow-up attempt.');
  };

  const handleSaveFollowUp = async () => {
    if (!currentBusiness || !customer) return;
    if (pendingInvoices.length > 0 && selectedInvoices.length === 0) {
      toast.error('Please select at least one invoice to log the follow-up');
      return;
    }

    setIsSaving(true);
    try {
      const isMulti = selectedInvoices.length > 1;
      const autoCombinedNote = isMulti
        ? `Combined reminder for ${selectedInvoices.map((i) => i.invoice_number).join(', ')}`
        : null;
      const finalNotes = responseNotes.trim() || autoCombinedNote;

      const { error } = await supabase.from('follow_ups').insert({
        business_id: currentBusiness.id,
        customer_id: customer.id,
        invoice_id: selectedInvoices.length === 1 ? selectedInvoices[0].id : null,
        reminder_type: reminderType,
        message_content: message,
        response_notes: finalNotes,
        status: status,
        next_follow_up_date: nextFollowUpDate || null,
      });

      if (error) throw error;

      toast.success('Follow-up activity recorded successfully!');
      onSuccess?.();
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record follow-up';
      toast.error(msg);
    } finally {
      setIsSaving(false);
    }
  };

  if (!customer) return null;

  const remainingTotal =
    selectedInvoices.length > 0
      ? selectedInvoices.reduce(
          (sum, inv) => sum + Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount)),
          0
        )
      : invoice
        ? Math.max(0, Number(invoice.total_amount) - Number(invoice.paid_amount))
        : (customer.outstanding_balance || 0);

  const hasMultiplePending = pendingInvoices.length > 1;
  const activeSingleInvoice = selectedInvoices.length === 1 ? selectedInvoices[0] : invoice;

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-xl bg-white rounded-2xl p-6 border-slate-200 max-h-[90vh] overflow-y-auto">
        <DialogHeader className="border-b border-slate-100 pb-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
              <MessageSquare className="w-5 h-5" />
            </div>
            <div>
              <DialogTitle className="text-base font-bold text-slate-900">
                Payment Follow-up & Reminder
              </DialogTitle>
              <DialogDescription className="text-xs text-slate-500">
                Send personalized WhatsApp message & log debtor communications
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Target Debtor Card */}
        <div className="p-3 bg-slate-50 border border-slate-200/80 rounded-xl text-xs space-y-2">
          <div className="flex items-center justify-between">
            <div>
              <span className="font-semibold text-slate-900 text-sm">{customer.name}</span>
              {customer.company_name && (
                <span className="text-slate-500 ml-1">({customer.company_name})</span>
              )}
            </div>
            <div className="text-right">
              <span className="text-slate-500 block text-[10px] uppercase tracking-wider">
                {selectedInvoices.length > 1
                  ? `Combined (${selectedInvoices.length} Invoices)`
                  : 'Outstanding'}
              </span>
              <span className="font-bold text-rose-600 text-sm">{formatCurrency(remainingTotal)}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-slate-600 pt-1 border-t border-slate-200/60">
            <span className="flex items-center gap-1 font-mono">
              <Phone className="w-3.5 h-3.5 text-slate-400" />
              {customer.phone || 'No phone'}
            </span>
            {selectedInvoices.length <= 1 && activeSingleInvoice && (
              <span className="flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                Inv #{activeSingleInvoice.invoice_number} (Due: {formatDate(activeSingleInvoice.due_date)})
              </span>
            )}
            {selectedInvoices.length > 1 && (
              <span className="flex items-center gap-1 text-emerald-700 font-medium">
                <Layers className="w-3.5 h-3.5 text-emerald-600" />
                {selectedInvoices.map((i) => i.invoice_number).join(', ')}
              </span>
            )}
          </div>
        </div>

        {/* Multi-Invoice Choice & Selector */}
        {hasMultiplePending && (
          <div className="p-3 bg-blue-50/60 border border-blue-200/80 rounded-xl space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-slate-900">
                  {sameDueDateInvoices.length > 1 && invoice
                    ? `${sameDueDateInvoices.length} invoices share due date ${formatDate(invoice.due_date)}`
                    : `${pendingInvoices.length} pending invoices found for ${customer.name}`}
                </p>
                <p className="text-[11px] text-slate-600">
                  Send combined in 1 message or switch to separate single-invoice mode.
                </p>
              </div>

              <div className="inline-flex rounded-lg bg-white p-0.5 border border-slate-200 shrink-0 self-start">
                <button
                  type="button"
                  onClick={() => handleModeChange('combined')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors flex items-center gap-1 ${
                    mode === 'combined'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <Layers className="w-3 h-3" />
                  Combined
                </button>
                <button
                  type="button"
                  onClick={() => handleModeChange('single')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors flex items-center gap-1 ${
                    mode === 'single'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <FileText className="w-3 h-3" />
                  {invoice ? 'Single Only' : 'One Invoice'}
                </button>
              </div>
            </div>

            {mode === 'combined' && (
              <div className="space-y-2 pt-1 border-t border-blue-200/60">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {sameDueDateInvoices.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setSelectedIds(sameDueDateInvoices.map((i) => i.id))}
                        className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-white border border-blue-200 text-blue-700 hover:bg-blue-100 transition-colors"
                      >
                        Same Due Date ({sameDueDateInvoices.length})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedIds(pendingInvoices.map((i) => i.id))}
                      className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 transition-colors"
                    >
                      Select All ({pendingInvoices.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedIds([])}
                      className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-500 hover:bg-slate-100 transition-colors"
                    >
                      Clear
                    </button>
                  </div>

                  <span className="text-[11px] font-semibold text-blue-800">
                    {selectedInvoices.length} selected • {formatCurrency(remainingTotal)}
                  </span>
                </div>

                <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                  {pendingInvoices.map((inv) => {
                    const invRemaining = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
                    const isChecked = selectedIds.includes(inv.id);
                    const isSameDue = invoice?.due_date && inv.due_date === invoice.due_date;
                    const overdueDays = getOverdueDays(inv.due_date);

                    return (
                      <label
                        key={inv.id}
                        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                          isChecked
                            ? 'bg-white border-blue-300 shadow-2xs'
                            : 'bg-white/60 border-slate-200/70 hover:bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Checkbox
                            checked={isChecked}
                            onCheckedChange={() => handleToggleInvoice(inv.id)}
                          />
                          <div className="truncate">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono font-bold text-slate-900">
                                {inv.invoice_number}
                              </span>
                              {invoice?.id === inv.id && (
                                <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-blue-100 text-blue-700 font-semibold">
                                  Selected
                                </span>
                              )}
                              {isSameDue && invoice?.id !== inv.id && (
                                <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-emerald-100 text-emerald-700 font-semibold">
                                  Same Due
                                </span>
                              )}
                              {overdueDays > 0 && (
                                <span className="text-[9px] px-1.5 py-0.2 rounded-full bg-rose-100 text-rose-700 font-semibold">
                                  {overdueDays}d overdue
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-500">
                              Dated {formatDate(inv.invoice_date)} • Due {formatDate(inv.due_date)}
                            </span>
                          </div>
                        </div>

                        <span className="font-mono font-bold text-rose-600 shrink-0">
                          {formatCurrency(invRemaining)}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Message Editor */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="reminderMsg" className="text-xs font-semibold text-slate-700">
              Personalized Message Text
            </Label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setMessage(buildTemplateMessage(selectedInvoices))}
                className="text-[10px] text-blue-600 hover:text-blue-700 flex items-center gap-1 font-medium"
                title="Reset message to generated template"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
              <span className="text-[10px] text-slate-400">Review before launching WhatsApp</span>
            </div>
          </div>
          <Textarea
            id="reminderMsg"
            rows={selectedInvoices.length > 1 ? 8 : 5}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            className="text-xs font-sans leading-relaxed rounded-xl border-slate-200 resize-y focus-visible:ring-emerald-500"
          />
        </div>

        {/* Launch WhatsApp Button */}
        <div className="pt-1">
          <Button
            type="button"
            onClick={handleOpenWhatsApp}
            disabled={pendingInvoices.length > 0 && selectedInvoices.length === 0}
            className="w-full bg-[#25D366] hover:bg-[#20bd5a] text-white font-medium py-2 rounded-xl text-xs flex items-center justify-center gap-2 shadow-sm disabled:opacity-50"
          >
            <MessageSquare className="w-4 h-4 fill-white" />
            <span>
              {selectedInvoices.length > 1
                ? `Launch WhatsApp for ${selectedInvoices.length} Invoices (${formatCurrency(remainingTotal)})`
                : 'Launch WhatsApp with Prefilled Message'}
            </span>
            <ExternalLink className="w-3.5 h-3.5" />
          </Button>
          <p className="text-[10px] text-slate-400 text-center mt-1">
            *Opens official WhatsApp Web / Mobile app with the pre-formatted text.
          </p>
        </div>

        {/* Activity Logger Fields */}
        <div className="pt-2 border-t border-slate-100 space-y-3">
          <div className="text-xs font-semibold text-slate-800">
            Log Follow-up Outcome & Notes
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label className="text-[11px] text-slate-600 font-medium">Channel / Mode</Label>
              <Select value={reminderType} onValueChange={(val) => setReminderType(val as ReminderType)}>
                <SelectTrigger className="text-xs h-8 rounded-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="whatsapp">WhatsApp</SelectItem>
                  <SelectItem value="call">Phone Call</SelectItem>
                  <SelectItem value="email">Email</SelectItem>
                  <SelectItem value="sms">SMS</SelectItem>
                  <SelectItem value="in_person">In Person</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-[11px] text-slate-600 font-medium">Current Status</Label>
              <Select value={status} onValueChange={(val) => setStatus(val as FollowUpStatus)}>
                <SelectTrigger className="text-xs h-8 rounded-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sent">Message Sent</SelectItem>
                  <SelectItem value="promised_payment">Promised Payment</SelectItem>
                  <SelectItem value="disputed">Amount Disputed</SelectItem>
                  <SelectItem value="no_answer">No Answer / Busy</SelectItem>
                  <SelectItem value="completed">Resolved / Paid</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="nextDate" className="text-[11px] text-slate-600 font-medium">
                Next Follow-up Date
              </Label>
              <Input
                id="nextDate"
                type="date"
                value={nextFollowUpDate}
                onChange={(e) => setNextFollowUpDate(e.target.value)}
                className="text-xs h-8 rounded-lg"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="responseNote" className="text-[11px] text-slate-600 font-medium">
                Customer Response Notes
              </Label>
              <Input
                id="responseNote"
                placeholder="e.g. Promised to transfer ₹50k by Friday"
                value={responseNotes}
                onChange={(e) => setResponseNotes(e.target.value)}
                className="text-xs h-8 rounded-lg"
              />
            </div>
          </div>
        </div>

        <DialogFooter className="border-t border-slate-100 pt-3 gap-2">
          <Button variant="outline" size="sm" onClick={onClose} className="text-xs rounded-lg">
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSaveFollowUp}
            disabled={isSaving || (pendingInvoices.length > 0 && selectedInvoices.length === 0)}
            className="bg-blue-600 hover:bg-blue-700 text-white text-xs rounded-lg"
          >
            {isSaving ? 'Saving Record...' : 'Save Follow-Up to Ledger'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
