import React, { useState, useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, ReminderType, FollowUpStatus } from '@/types/database';
import { formatCurrency, formatDate, generateWhatsAppLink } from '@/lib/formatters';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { toast } from 'sonner';
import { MessageSquare, ExternalLink, CheckCircle2, Phone, Calendar, ArrowRight } from 'lucide-react';

interface WhatsAppReminderModalProps {
  isOpen: boolean;
  onClose: () => void;
  customer: Customer | null;
  invoice?: Invoice | null;
  onSuccess?: () => void;
}

export const WhatsAppReminderModal: React.FC<WhatsAppReminderModalProps> = ({
  isOpen,
  onClose,
  customer,
  invoice,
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

  // Generate initial personalized template
  useEffect(() => {
    if (!isOpen || !customer) return;

    const remainingAmount = invoice 
      ? (invoice.total_amount - invoice.paid_amount)
      : (customer.outstanding_balance || 0);

    const template = settings?.whatsapp_template || 
`Hello {customer_name},

This is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.

The outstanding amount is {amount}, and the due date was {due_date}.

Kindly let us know when we can expect the payment.

Thank you,
{business_name}`;

    const formattedMsg = template
      .replace(/{customer_name}/g, customer.name)
      .replace(/{company_name}/g, customer.company_name || customer.name)
      .replace(/{invoice_number}/g, invoice?.invoice_number || 'Outstanding Invoices')
      .replace(/{invoice_date}/g, formatDate(invoice?.invoice_date || new Date().toISOString()))
      .replace(/{due_date}/g, formatDate(invoice?.due_date || new Date().toISOString()))
      .replace(/{amount}/g, formatCurrency(remainingAmount))
      .replace(/{business_name}/g, currentBusiness?.name || 'Our Company');

    setMessage(formattedMsg);
    setHasOpenedWhatsApp(false);
    setResponseNotes('');
    setStatus('sent');

    // Default next follow-up: 3 days later
    const d = new Date();
    d.setDate(d.getDate() + 3);
    setNextFollowUpDate(d.toISOString().split('T')[0]);
  }, [isOpen, customer, invoice, settings, currentBusiness]);

  const handleOpenWhatsApp = () => {
    if (!customer?.phone) {
      toast.error('Customer has no phone number on record');
      return;
    }
    const link = generateWhatsAppLink(customer.phone, message);
    window.open(link, '_blank');
    setHasOpenedWhatsApp(true);
    toast.info('Opened WhatsApp chat in a new tab. You can now log the follow-up attempt.');
  };

  const handleSaveFollowUp = async () => {
    if (!currentBusiness || !customer) return;

    setIsSaving(true);
    try {
      const { error } = await supabase.from('follow_ups').insert({
        business_id: currentBusiness.id,
        customer_id: customer.id,
        invoice_id: invoice?.id || null,
        reminder_type: reminderType,
        message_content: message,
        response_notes: responseNotes.trim() || null,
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

  const remaining = invoice ? (invoice.total_amount - invoice.paid_amount) : (customer.outstanding_balance || 0);

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-lg bg-white rounded-2xl p-6 border-slate-200">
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
              <span className="text-slate-500 block text-[10px] uppercase tracking-wider">Outstanding</span>
              <span className="font-bold text-rose-600 text-sm">{formatCurrency(remaining)}</span>
            </div>
          </div>

          <div className="flex items-center gap-4 text-slate-600 pt-1 border-t border-slate-200/60">
            <span className="flex items-center gap-1 font-mono">
              <Phone className="w-3.5 h-3.5 text-slate-400" />
              {customer.phone || 'No phone'}
            </span>
            {invoice && (
              <span className="flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                Inv #{invoice.invoice_number} (Due: {formatDate(invoice.due_date)})
              </span>
            )}
          </div>
        </div>

        {/* Message Editor */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="reminderMsg" className="text-xs font-semibold text-slate-700">
              Personalized Message Text
            </Label>
            <span className="text-[10px] text-slate-400">Review before launching WhatsApp</span>
          </div>
          <Textarea
            id="reminderMsg"
            rows={5}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            className="text-xs font-sans leading-relaxed rounded-xl border-slate-200 resize-none focus-visible:ring-emerald-500"
          />
        </div>

        {/* Launch WhatsApp Button */}
        <div className="pt-1">
          <Button
            type="button"
            onClick={handleOpenWhatsApp}
            className="w-full bg-[#25D366] hover:bg-[#20bd5a] text-white font-medium py-2 rounded-xl text-xs flex items-center justify-center gap-2 shadow-sm"
          >
            <MessageSquare className="w-4 h-4 fill-white" />
            <span>Launch WhatsApp with Prefilled Message</span>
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
            disabled={isSaving}
            className="bg-blue-600 hover:bg-blue-700 text-white text-xs rounded-lg"
          >
            {isSaving ? 'Saving Record...' : 'Save Follow-Up to Ledger'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
