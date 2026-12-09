import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { formatCurrency, formatDate, getOverdueDays } from '@/lib/formatters';
import { WhatsAppReminderModal, ReminderCustomerInfo } from '@/components/followups/WhatsAppReminderModal';
import { 
  PhoneCall, 
  MessageSquare, 
  Calendar, 
  Clock, 
  AlertCircle, 
  CheckCircle2, 
  UserCheck, 
  Sparkles,
  Search,
  Filter,
  History,
  PhoneForwarded,
  ArrowRight
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';

export const FollowUps: React.FC = () => {
  const { currentBusiness } = useAuth();
  const [invoices, setInvoices] = useState<any[]>([]);
  const [followUpsHistory, setFollowUpsHistory] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeBucket, setActiveBucket] = useState<'all' | 'due_today' | 'due_soon' | '1-7' | '8-30' | '30+'>('all');

  // WhatsApp modal state
  const [reminderData, setReminderData] = useState<ReminderCustomerInfo | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const fetchFollowUpData = async () => {
    if (!currentBusiness) return;
    setLoading(true);
    try {
      const [invRes, histRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('*, customer:customers(*)')
          .eq('business_id', currentBusiness.id)
          .neq('status', 'paid')
          .neq('status', 'cancelled')
          .order('due_date', { ascending: true }),
        supabase
          .from('follow_ups')
          .select('*, customer:customers(*), invoice:invoices(*)')
          .eq('business_id', currentBusiness.id)
          .order('reminder_date', { ascending: false })
          .limit(50),
      ]);

      if (invRes.error) throw invRes.error;
      if (histRes.error) throw histRes.error;

      setInvoices(invRes.data || []);
      setFollowUpsHistory(histRes.data || []);
    } catch (err) {
      console.error('Error loading follow-ups:', err);
      toast.error('Failed to load follow-up records');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchFollowUpData();
  }, [currentBusiness]);

  // Map invoices with overdue metrics and latest follow-up date
  const processedItems = useMemo(() => {
    return invoices.map((inv) => {
      const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
      const overdueDays = getOverdueDays(inv.due_date);

      // Latest follow-up for this invoice
      const latestFollowUp = followUpsHistory.find(
        (f) => f.invoice_id === inv.id || f.customer_id === inv.customer_id
      );

      let category: 'due_today' | 'due_soon' | '1-7' | '8-30' | '30+' = 'due_soon';
      if (overdueDays === 0) category = 'due_today';
      else if (overdueDays < 0 && overdueDays >= -3) category = 'due_soon';
      else if (overdueDays >= 1 && overdueDays <= 7) category = '1-7';
      else if (overdueDays >= 8 && overdueDays <= 30) category = '8-30';
      else if (overdueDays > 30) category = '30+';

      return {
        ...inv,
        remaining,
        overdueDays,
        category,
        latestFollowUp,
      };
    });
  }, [invoices, followUpsHistory]);

  // Counts for each tab badge
  const counts = useMemo(() => {
    const res = {
      all: processedItems.length,
      due_today: 0,
      due_soon: 0,
      '1-7': 0,
      '8-30': 0,
      '30+': 0,
    };
    processedItems.forEach((item) => {
      if (res[item.category] !== undefined) {
        res[item.category]++;
      }
    });
    return res;
  }, [processedItems]);

  // Filtered items by tab & search
  const filteredItems = useMemo(() => {
    return processedItems.filter((item) => {
      const matchesSearch =
        item.customer?.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        item.customer?.phone?.includes(searchQuery) ||
        item.invoice_number?.toLowerCase().includes(searchQuery.toLowerCase());

      if (!matchesSearch) return false;

      if (activeBucket !== 'all' && item.category !== activeBucket) {
        return false;
      }

      return true;
    });
  }, [processedItems, searchQuery, activeBucket]);

  const handleOpenReminder = (item: any) => {
    setReminderData({
      customerId: item.customer?.id,
      customerName: item.customer?.name || 'Customer',
      phone: item.customer?.phone || '',
      invoiceId: item.id,
      invoiceNumber: item.invoice_number,
      invoiceDate: item.invoice_date,
      dueDate: item.due_date,
      amount: item.remaining,
    });
    setModalOpen(true);
  };

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-2xl font-bold tracking-tight text-slate-900">
              Payment Follow-ups & Reminders
            </h2>
            <Badge className="bg-emerald-100 text-emerald-800 border-emerald-200 text-xs font-semibold">
              WhatsApp Engine
            </Badge>
          </div>
          <p className="text-sm text-slate-500 mt-1">
            Prioritize who to follow up with today based on overdue aging and logged responses.
          </p>
        </div>
      </div>

      <Tabs defaultValue="reminders" className="w-full">
        <TabsList className="bg-slate-100 p-1 rounded-xl mb-4">
          <TabsTrigger value="reminders" className="text-xs sm:text-sm font-medium rounded-lg">
            Active Attention List ({processedItems.length})
          </TabsTrigger>
          <TabsTrigger value="history" className="text-xs sm:text-sm font-medium rounded-lg">
            Follow-Up History & Notes ({followUpsHistory.length})
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Active Reminders / Attention List */}
        <TabsContent value="reminders" className="space-y-4">
          {/* Categories Pill Selector */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            {[
              { id: 'all', label: 'All Due / Overdue', count: counts.all },
              { id: 'due_today', label: 'Due Today', count: counts.due_today, color: 'text-amber-700 bg-amber-50' },
              { id: 'due_soon', label: 'Due Soon (1–3d)', count: counts.due_soon, color: 'text-blue-700 bg-blue-50' },
              { id: '1-7', label: '1–7 Days Overdue', count: counts['1-7'], color: 'text-orange-700 bg-orange-50' },
              { id: '8-30', label: '8–30 Days Overdue', count: counts['8-30'], color: 'text-rose-700 bg-rose-50' },
              { id: '30+', label: '30+ Days Critical', count: counts['30+'], color: 'text-red-800 bg-red-100' },
            ].map((cat) => (
              <button
                key={cat.id}
                onClick={() => setActiveBucket(cat.id as any)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${
                  activeBucket === cat.id
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span>{cat.label}</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${activeBucket === cat.id ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600'}`}>
                  {cat.count}
                </span>
              </button>
            ))}
          </div>

          {/* Search Bar */}
          <div className="bg-white p-3 rounded-xl border border-slate-200/80 shadow-sm max-w-md">
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <Input
                placeholder="Search customer, phone, invoice..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 h-8 text-xs rounded-lg"
              />
            </div>
          </div>

          {/* Follow-up Cards / Table */}
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase tracking-wider">
                  <tr>
                    <th className="py-3.5 px-4">Customer & Contact</th>
                    <th className="py-3.5 px-4">Invoice #</th>
                    <th className="py-3.5 px-4">Due Date</th>
                    <th className="py-3.5 px-4">Overdue Status</th>
                    <th className="py-3.5 px-4 text-right">Outstanding Amount</th>
                    <th className="py-3.5 px-4">Last Follow-up</th>
                    <th className="py-3.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredItems.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-slate-500">
                        <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
                        <p className="font-semibold text-slate-700">No customers require attention in this category!</p>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Great job keeping receivables healthy.
                        </p>
                      </td>
                    </tr>
                  ) : (
                    filteredItems.map((item) => {
                      const isOverdue = item.overdueDays > 0;
                      return (
                        <tr key={item.id} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-3.5 px-4">
                            <div className="font-bold text-slate-900">{item.customer?.name}</div>
                            <div className="text-[11px] text-slate-500 font-medium">
                              {item.customer?.phone}
                            </div>
                            {item.customer?.company_name && (
                              <div className="text-[10px] text-slate-400 truncate max-w-xs">
                                {item.customer.company_name}
                              </div>
                            )}
                          </td>

                          <td className="py-3.5 px-4 font-mono font-semibold text-slate-800">
                            {item.invoice_number}
                          </td>

                          <td className="py-3.5 px-4 text-slate-700 font-medium">
                            {formatDate(item.due_date)}
                          </td>

                          <td className="py-3.5 px-4">
                            {item.overdueDays === 0 ? (
                              <Badge className="bg-amber-100 text-amber-800 border-amber-200 text-[10px] font-semibold">
                                Due Today
                              </Badge>
                            ) : item.overdueDays < 0 ? (
                              <Badge className="bg-blue-50 text-blue-700 border-blue-200 text-[10px] font-semibold">
                                In {Math.abs(item.overdueDays)} days
                              </Badge>
                            ) : (
                              <Badge className="bg-rose-100 text-rose-800 border-rose-200 text-[10px] font-semibold">
                                {item.overdueDays} days overdue
                              </Badge>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right font-bold text-slate-900 text-sm">
                            <span className={isOverdue ? 'text-rose-600' : 'text-slate-900'}>
                              {formatCurrency(item.remaining)}
                            </span>
                          </td>

                          <td className="py-3.5 px-4 text-slate-500">
                            {item.latestFollowUp ? (
                              <div>
                                <span className="font-medium text-slate-700">
                                  {formatDate(item.latestFollowUp.reminder_date)}
                                </span>
                                <div className="text-[10px] text-slate-400 capitalize">
                                  {item.latestFollowUp.status.replace('_', ' ')}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-400 text-[11px]">Not contacted yet</span>
                            )}
                          </td>

                          <td className="py-3.5 px-4 text-right">
                            <Button
                              size="sm"
                              onClick={() => handleOpenReminder(item)}
                              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-8 px-3 text-xs gap-1.5 shadow-sm"
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                              <span>Send WhatsApp</span>
                            </Button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </TabsContent>

        {/* Tab 2: Follow-up History & Response Log */}
        <TabsContent value="history">
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
            <div className="p-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Communication & Promise Log</h3>
                <p className="text-xs text-slate-500">Audit trail of WhatsApp reminders and promised payment dates</p>
              </div>
            </div>

            <div className="divide-y divide-slate-100">
              {followUpsHistory.length === 0 ? (
                <div className="py-12 text-center text-slate-500 text-xs">
                  <History className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  No follow-ups recorded yet. Click "Send WhatsApp" on any due customer to log your first contact.
                </div>
              ) : (
                followUpsHistory.map((h) => (
                  <div key={h.id} className="p-4 hover:bg-slate-50/60 transition-colors flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-900">{h.customer?.name}</span>
                        {h.invoice?.invoice_number && (
                          <span className="font-mono text-slate-500">
                            • {h.invoice.invoice_number}
                          </span>
                        )}
                        <Badge
                          variant="outline"
                          className={`text-[9px] uppercase font-semibold px-1.5 py-0 ${
                            h.status === 'promised_payment'
                              ? 'bg-blue-50 text-blue-700 border-blue-200'
                              : h.status === 'completed'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          {h.status.replace('_', ' ')}
                        </Badge>
                      </div>
                      <p className="text-slate-600 italic">"{h.response_notes || 'Reminder sent'}"</p>
                    </div>

                    <div className="text-right text-[11px] text-slate-400 shrink-0">
                      <div>Contacted: {formatDate(h.reminder_date)}</div>
                      {h.next_follow_up_date && (
                        <div className="text-blue-600 font-semibold mt-0.5">
                          Next follow-up: {formatDate(h.next_follow_up_date)}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* WhatsApp Modal */}
      <WhatsAppReminderModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        data={reminderData}
        onSuccess={() => fetchFollowUpData()}
      />
    </div>
  );
};
