import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { supabase } from '@/integrations/supabase/client';
import { formatCurrency, formatDate, generateWhatsAppLink } from '@/lib/formatters';
import { toast } from 'sonner';
import { MessageSquare, ExternalLink, CheckCircle, Smartphone } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';

export interface ReminderCustomerInfo {
  customerId: string;
  customerName: string;
  phone: string;
  invoiceId?: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  dueDate?: string;
  amount: number;
}

interface WhatsAppReminderModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: ReminderCustomerInfo | null;
  onSuccess?: () => void;
}

export const WhatsAppReminderModal: React.FC<WhatsAppReminderModalProps> = ({
  open,
  onOpenChange,
  data,
  onSuccess,
}) => {
  const { currentBusiness, settings } = useAuth();
  const [message, setMessage] = useState('');
  const [outcomeStatus, setOutcomeStatus] = useState<string>('sent');
  const [responseNotes, setResponseNotes] = useState('');
  const [openedWhatsApp, setOpenedWhatsApp] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (data && open) {
      setOpenedWhatsApp(false);
      setResponseNotes('');
      setOutcomeStatus('sent');

      const template = settings?.whatsapp_template || 
        'Hello {customer_name},\n\nThis is a friendly reminder regarding invoice {invoice_number} dated {invoice_date}.\n\nThe outstanding amount is {amount}, and the due date was {due_date}.\n\nKindly let us know when we can expect the payment.\n\nThank you,\n{business_name}';

      const generated = template
        .replace(/\{customer_name\}/g, data.customerName)
        .replace(/\{invoice_number\}/g, data.invoiceNumber || 'due balance')
        .replace(/\{invoice_date\}/g, formatDate(data.invoiceDate))
        .replace(/\{due_date\}/g, formatDate(data.dueDate))
        .replace(/\{amount\}/g, formatCurrency(data.amount))
        .replace(/\{business_name\}/g, currentBusiness?.name || 'RecoverFlow');

      setMessage(generated);
    }
  }, [data, open, settings, currentBusiness]);

  if (!data) return null;

  const handleOpenWhatsApp = () => {
    const waUrl = generateWhatsAppLink(data.phone, message);
    window.open(waUrl, '_blank', 'noopener,noreferrer');
    setOpenedWhatsApp(true);
    toast.info('Opened WhatsApp chat. After chatting, log the customer outcome below.');
  };

  const handleRecordFollowUp = async () => {
    if (!currentBusiness) return;
    setSaving(true);
    try {
      const { error } = await supabase.from('follow_ups').insert({
        business_id: currentBusiness.id,
        customer_id: data.customerId,
        invoice_id: data.invoiceId || null,
        reminder_type: 'whatsapp',
        message_content: message,
        response_notes: responseNotes.trim() || (openedWhatsApp ? 'WhatsApp reminder sent' : 'Reminder initiated'),
        status: outcomeStatus as any,
        next_follow_up_date: outcomeStatus === 'promised_payment' ? new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0] : null,
      });

      if (error) throw error;

      toast.success('Follow-up activity recorded to ledger!');
      onOpenChange(false);
      onSuccess?.();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to record follow-up';
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <div className="flex items-center gap-2 text-emerald-600">
            <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center">
              <MessageSquare className="w-4 h-4 text-emerald-600" />
            </div>
            <div>
              <DialogTitle className="text-lg font-bold text-slate-900">
                WhatsApp Payment Reminder
              </DialogTitle>
              <DialogDescription className="text-xs text-slate-500">
                Send prefilled WhatsApp message to {data.customerName} ({data.phone})
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Summary Banner */}
          <div className="bg-slate-50 p-3 rounded-lg border border-slate-200 flex items-center justify-between text-xs">
            <div>
              <span className="text-slate-500">Outstanding: </span>
              <span className="font-bold text-slate-900">{formatCurrency(data.amount)}</span>
            </div>
            {data.invoiceNumber && (
              <div>
                <span className="text-slate-500">Invoice: </span>
                <span className="font-mono font-medium text-slate-800">{data.invoiceNumber}</span>
              </div>
            )}
            {data.dueDate && (
              <div>
                <span className="text-slate-500">Due: </span>
                <span className="font-medium text-slate-800">{formatDate(data.dueDate)}</span>
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <Label className="text-xs font-semibold text-slate-700">Message Preview (Editable)</Label>
              <span className="text-[11px] text-slate-400">Click to customize text before sending</span>
            </div>
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={6}
              className="font-sans text-xs sm:text-sm bg-emerald-50/20 border-emerald-200 focus:border-emerald-500 rounded-lg resize-none"
            />
          </div>

          {/* Action to launch WhatsApp */}
          <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-200 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-emerald-900 text-xs">
              <Smartphone className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>
                {openedWhatsApp
                  ? 'WhatsApp chat initiated. Now update customer response below.'
                  : 'Opens official WhatsApp Web / App with message pre-filled.'}
              </span>
            </div>
            <Button
              type="button"
              onClick={handleOpenWhatsApp}
              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-9 px-4 rounded-lg shrink-0 gap-1.5 shadow-sm"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Launch WhatsApp</span>
            </Button>
          </div>

          {/* Record Follow-up Outcome */}
          <div className="pt-2 border-t border-slate-100 space-y-3">
            <p className="text-xs font-semibold text-slate-800">Log Follow-Up Attempt & Response</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label className="text-[11px] text-slate-600">Customer Response Status</Label>
                <Select value={outcomeStatus} onValueChange={setOutcomeStatus}>
                  <SelectTrigger className="mt-1 h-9 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sent">Sent / Waiting Response</SelectItem>
                    <SelectItem value="promised_payment">Promised to Pay (Schedule Reminder)</SelectItem>
                    <SelectItem value="disputed">Amount / Invoice Disputed</SelectItem>
                    <SelectItem value="no_answer">No Answer / Left Message</SelectItem>
                    <SelectItem value="completed">Payment Settled</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label className="text-[11px] text-slate-600">Notes (Optional)</Label>
                <input
                  type="text"
                  placeholder="e.g. Promised payment on Friday"
                  value={responseNotes}
                  onChange={(e) => setResponseNotes(e.target.value)}
                  className="mt-1 flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>
            </div>
          </div>
        </div>

        <DialogFooter className="flex sm:justify-between items-center pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="text-xs text-slate-500"
          >
            Cancel
          </Button>

          <Button
            type="button"
            size="sm"
            onClick={handleRecordFollowUp}
            disabled={saving}
            className="bg-slate-900 hover:bg-slate-800 text-white text-xs gap-1.5 h-9"
          >
            <CheckCircle className="w-3.5 h-3.5" />
            <span>{saving ? 'Saving...' : 'Save Follow-Up to Record'}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
