import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, FollowUp } from '@/types/database';
import { formatCurrency, formatDate, getOverdueDays, hasReliableDueDate } from '@/lib/formatters';
import { WhatsAppReminderModal } from '@/components/modals/WhatsAppReminderModal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import {
  MessageSquare,
  Search,
  Phone,
  AlertTriangle,
  Clock,
  CheckCircle2,
  Calendar,
  Sparkles,
  PhoneCall,
  History,
} from 'lucide-react';

export const FollowUpsPage: React.FC = () => {
  const { currentBusiness, settings } = useAuth();
  const businessTimeZone = settings?.timezone || 'Asia/Kolkata';
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'overdue30' | 'overdue8to30' | 'overdue1to7' | 'dueToday' | 'dueSoon' | 'missingDueDate' | 'history'>('overdue1to7');

  // WhatsApp modal state
  const [reminderCustomer, setReminderCustomer] = useState<Customer | null>(null);
  const [reminderInvoice, setReminderInvoice] = useState<Invoice | null>(null);
  const [isReminderOpen, setIsReminderOpen] = useState(false);

  const fetchData = useCallback(async () => {
    if (!currentBusiness) return;
    setLoading(true);

    try {
      // Fetch open invoices
      const { data: invData, error: invErr } = await supabase
        .from('invoices')
        .select('*, customer:customers(*)')
        .eq('business_id', currentBusiness.id)
        .neq('status', 'paid')
        .neq('status', 'cancelled')
        .neq('status', 'draft')
        .order('due_date', { ascending: true });

      if (invErr) throw invErr;

      // Fetch follow-up history
      const { data: followData, error: followErr } = await supabase
        .from('follow_ups')
        .select('*, customer:customers(*), invoice:invoices(*)')
        .eq('business_id', currentBusiness.id)
        .order('reminder_date', { ascending: false });

      if (followErr) throw followErr;

      setInvoices((invData || []) as Invoice[]);
      setFollowUps((followData || []) as FollowUp[]);
    } catch (err) {
      console.error('Error fetching follow-ups:', err);
      toast.error('Failed to load follow-up queue');
    } finally {
      setLoading(false);
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Compute categories (never classify missing due date as overdue)
  const categorized = useMemo(() => {
    const dueToday: Invoice[] = [];
    const dueSoon: Invoice[] = []; // Due in next 1-7 days
    const overdue1to7: Invoice[] = [];
    const overdue8to30: Invoice[] = [];
    const overdue30plus: Invoice[] = [];
    const missingDueDate: Invoice[] = [];

    invoices.forEach((inv) => {
      const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
      if (remaining <= 0) return;

      if (!hasReliableDueDate(inv)) {
        missingDueDate.push(inv);
        return;
      }

      const days = getOverdueDays(inv.due_date, businessTimeZone);

      if (days === 0) {
        dueToday.push(inv);
      } else if (days < 0 && days >= -7) {
        dueSoon.push(inv);
      } else if (days >= 1 && days <= 7) {
        overdue1to7.push(inv);
      } else if (days >= 8 && days <= 30) {
        overdue8to30.push(inv);
      } else if (days > 30) {
        overdue30plus.push(inv);
      }
    });

    return {
      dueToday,
      dueSoon,
      overdue1to7,
      overdue8to30,
      overdue30plus,
      missingDueDate,
    };
  }, [invoices, businessTimeZone]);

  const handleLaunchReminder = (inv: Invoice) => {
    if (!inv.customer) {
      toast.error('Customer data not found');
      return;
    }
    setReminderCustomer(inv.customer);
    setReminderInvoice(inv);
    setIsReminderOpen(true);
  };

  const renderInvoiceList = (list: Invoice[], badgeColor: string) => {
    const filtered = list.filter((inv) => {
      if (!searchQuery) return true;
      return (
        inv.customer?.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        inv.invoice_number.toLowerCase().includes(searchQuery.toLowerCase()) ||
        inv.customer?.phone.includes(searchQuery)
      );
    });

    if (filtered.length === 0) {
      return (
        <div className="p-12 text-center text-slate-400 text-xs">
          No invoices in this follow-up category.
        </div>
      );
    }

    return (
      <div className="divide-y divide-slate-100">
        {filtered.map((inv) => {
          const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
          const days = getOverdueDays(inv.due_date, businessTimeZone);

          // Count other pending invoices for this customer
          const customerPending = invoices.filter(
            (other) =>
              other.customer_id === inv.customer_id &&
              Number(other.total_amount) - Number(other.paid_amount) > 0
          );
          const sameDueCount = customerPending.filter((other) => other.due_date === inv.due_date).length;

          // Find latest follow up for this invoice
          const lastFollowUp = followUps.find((f) => f.invoice_id === inv.id || f.customer_id === inv.customer_id);

          return (
            <div
              key={inv.id}
              className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-slate-50/80 transition-colors"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-slate-900 text-sm">{inv.customer?.name}</span>
                  {inv.customer?.company_name && (
                    <span className="text-xs text-slate-500">({inv.customer.company_name})</span>
                  )}
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeColor}`}>
                    {!hasReliableDueDate(inv)
                      ? inv.due_date_status === 'unknown'
                        ? 'Unverified Due Date'
                        : 'Missing Due Date'
                      : days > 0
                        ? `${days} Days Overdue`
                        : days === 0
                          ? 'Due Today'
                          : `Due in ${Math.abs(days)} days`}
                  </span>
                  {sameDueCount > 1 ? (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                      {sameDueCount} invoices share due date
                    </span>
                  ) : customerPending.length > 1 ? (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
                      +{customerPending.length - 1} more pending
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
                  <span className="font-mono font-medium text-blue-600">Inv #{inv.invoice_number}</span>
                  <span>•</span>
                  <span className="flex items-center gap-1 font-mono text-slate-700">
                    <Phone className="w-3.5 h-3.5 text-slate-400" />
                    {inv.customer?.phone || 'No phone'}
                  </span>
                  <span>•</span>
                  <span>
                    Due Date:{' '}
                    {hasReliableDueDate(inv)
                      ? formatDate(inv.due_date)
                      : inv.due_date_status === 'unknown' && inv.due_date
                        ? `Unverified (${formatDate(inv.due_date)})`
                        : 'Missing (Needs Review)'}
                  </span>
                </div>

                {lastFollowUp && (
                  <div className="text-[11px] text-slate-600 pt-0.5 flex items-center gap-1.5">
                    <History className="w-3 h-3 text-slate-400" />
                    <span>Last contacted on {formatDate(lastFollowUp.reminder_date)}</span>
                    {lastFollowUp.response_notes && (
                      <span className="italic text-slate-500 truncate max-w-sm">
                        &quot;{lastFollowUp.response_notes}&quot;
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between sm:justify-end gap-4 shrink-0">
                <div className="text-left sm:text-right">
                  <span className="text-xs text-slate-500 block">Pending Balance</span>
                  <span className="text-base font-bold text-rose-600 font-mono">
                    {formatCurrency(remaining)}
                  </span>
                  <span className="text-[10px] text-slate-400 block">
                    of {formatCurrency(inv.total_amount)}
                  </span>
                </div>

                <Button
                  onClick={() => handleLaunchReminder(inv)}
                  className="bg-[#25D366] hover:bg-[#20bd5a] text-white text-xs h-9 px-3 rounded-xl flex items-center gap-1.5 shadow-sm"
                >
                  <MessageSquare className="w-3.5 h-3.5 fill-white" />
                  <span>Send Reminder</span>
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Payment Follow-up & Recovery Engine
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Identify debtors needing follow-up today, send personalized 1-click WhatsApp payment links, and log response commitments
          </p>
        </div>
      </div>

      {/* Search Input */}
      <div className="relative w-full max-w-md">
        <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
        <Input
          placeholder="Filter by customer name, phone, or invoice..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-9 text-xs h-9 rounded-xl border-slate-200 bg-white"
        />
      </div>

      {/* Tabs by Overdue Age */}
      <Tabs value={activeTab} onValueChange={(val: any) => setActiveTab(val)} className="w-full">
        <TabsList className="bg-slate-100 p-1 rounded-2xl flex flex-wrap h-auto gap-1">
          <TabsTrigger value="dueToday" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <span>Due Today</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-amber-200 text-amber-900">
              {categorized.dueToday.length}
            </span>
          </TabsTrigger>

          <TabsTrigger value="overdue1to7" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <span>1–7 Days Overdue</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-rose-200 text-rose-900">
              {categorized.overdue1to7.length}
            </span>
          </TabsTrigger>

          <TabsTrigger value="overdue8to30" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <span>8–30 Days Overdue</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-rose-300 text-rose-950">
              {categorized.overdue8to30.length}
            </span>
          </TabsTrigger>

          <TabsTrigger value="overdue30" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <span>&gt; 30 Days Overdue</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-rose-600 text-white">
              {categorized.overdue30plus.length}
            </span>
          </TabsTrigger>

          <TabsTrigger value="dueSoon" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
            <span>Due Soon (1-7 Days)</span>
            <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-blue-100 text-blue-900">
              {categorized.dueSoon.length}
            </span>
          </TabsTrigger>

          {categorized.missingDueDate.length > 0 && (
            <TabsTrigger value="missingDueDate" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5">
              <span>Missing Due Date</span>
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900">
                {categorized.missingDueDate.length}
              </span>
            </TabsTrigger>
          )}

          <TabsTrigger value="history" className="text-xs rounded-xl py-1.5 flex items-center gap-1.5 ml-auto">
            <History className="w-3.5 h-3.5 mr-1" />
            <span>Activity Log ({followUps.length})</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Due Today */}
        <TabsContent value="dueToday" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.dueToday, 'bg-amber-100 text-amber-900')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: 1-7 Days Overdue */}
        <TabsContent value="overdue1to7" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.overdue1to7, 'bg-rose-100 text-rose-800')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: 8-30 Days Overdue */}
        <TabsContent value="overdue8to30" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.overdue8to30, 'bg-rose-200 text-rose-900')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 4: > 30 Days Overdue */}
        <TabsContent value="overdue30" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.overdue30plus, 'bg-rose-600 text-white')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 5: Due Soon */}
        <TabsContent value="dueSoon" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.dueSoon, 'bg-blue-100 text-blue-800')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 5b: Missing Due Date */}
        <TabsContent value="missingDueDate" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              {renderInvoiceList(categorized.missingDueDate, 'bg-amber-100 text-amber-900')}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 6: Follow-up Activity History */}
        <TabsContent value="history" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">
                    <tr>
                      <th className="py-3 px-4">Contact Date</th>
                      <th className="py-3 px-4">Customer</th>
                      <th className="py-3 px-4">Channel</th>
                      <th className="py-3 px-4">Outcome Status</th>
                      <th className="py-3 px-4">Promised Notes</th>
                      <th className="py-3 px-4">Next Follow-up</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-sans">
                    {followUps.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="text-center py-12 text-slate-400">
                          No follow-up interactions logged yet.
                        </td>
                      </tr>
                    ) : (
                      followUps.map((f) => (
                        <tr key={f.id} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-3 px-4 text-slate-600">
                            {formatDate(f.reminder_date)}
                          </td>
                          <td className="py-3 px-4 font-semibold text-slate-900">
                            {f.customer?.name}
                          </td>
                          <td className="py-3 px-4 capitalize">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-100">
                              {f.reminder_type}
                            </span>
                          </td>
                          <td className="py-3 px-4 capitalize">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700">
                              {f.status.replace('_', ' ')}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-slate-700 max-w-xs truncate">
                            {f.response_notes || '-'}
                          </td>
                          <td className="py-3 px-4 text-slate-600">
                            {formatDate(f.next_follow_up_date)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* WhatsApp Modal */}
      <WhatsAppReminderModal
        isOpen={isReminderOpen}
        onClose={() => setIsReminderOpen(false)}
        customer={reminderCustomer}
        invoice={reminderInvoice}
        customerInvoices={invoices}
        onSuccess={fetchData}
      />
    </div>
  );
};
