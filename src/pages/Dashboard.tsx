import React, { useEffect, useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { formatCurrency, formatDate, getOverdueDays } from '@/lib/formatters';
import { 
  DollarSign, 
  AlertTriangle, 
  CheckCircle2, 
  Clock, 
  Users, 
  ArrowUpRight, 
  Plus, 
  CreditCard, 
  MessageSquare, 
  FileSpreadsheet, 
  Calendar,
  Sparkles,
  TrendingUp,
  Receipt
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  BarChart,
  Bar,
  Cell,
} from 'recharts';
import { WhatsAppReminderModal, ReminderCustomerInfo } from '@/components/followups/WhatsAppReminderModal';
import { format, subDays, startOfMonth, parseISO, isAfter } from 'date-fns';

export const Dashboard: React.FC = () => {
  const { currentBusiness, loadDemoData } = useAuth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [invoices, setInvoices] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [analyticsTimeframe, setAnalyticsTimeframe] = useState<'30d' | '7d' | '90d'>('30d');

  // WhatsApp modal state
  const [reminderData, setReminderData] = useState<ReminderCustomerInfo | null>(null);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);

  const fetchDashboardData = async () => {
    if (!currentBusiness) return;
    setLoading(true);
    try {
      // 1. Fetch Invoices
      const { data: invData, error: invErr } = await supabase
        .from('invoices')
        .select('*, customer:customers(*)')
        .eq('business_id', currentBusiness.id)
        .order('invoice_date', { ascending: false });

      if (invErr) throw invErr;

      // 2. Fetch Payments
      const { data: payData, error: payErr } = await supabase
        .from('payments')
        .select('*, customer:customers(*), invoice:invoices(*)')
        .eq('business_id', currentBusiness.id)
        .order('payment_date', { ascending: false });

      if (payErr) throw payErr;

      // 3. Fetch Customers
      const { data: custData, error: custErr } = await supabase
        .from('customers')
        .select('*')
        .eq('business_id', currentBusiness.id);

      if (custErr) throw custErr;

      setInvoices(invData || []);
      setPayments(payData || []);
      setCustomers(custData || []);
    } catch (err) {
      console.error('Error fetching dashboard data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDashboardData();
  }, [currentBusiness]);

  // Financial Calculations
  const metrics = useMemo(() => {
    const today = new Date().toISOString().split('T')[0];
    const monthStart = format(startOfMonth(new Date()), 'yyyy-MM-dd');

    let totalOutstanding = 0;
    let overdueAmount = 0;
    let pendingInvoicesCount = 0;

    invoices.forEach((inv) => {
      if (inv.status !== 'cancelled' && inv.status !== 'paid') {
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
        if (remaining > 0) {
          totalOutstanding += remaining;
          pendingInvoicesCount += 1;
          if (inv.due_date < today) {
            overdueAmount += remaining;
          }
        }
      }
    });

    // Collected this month
    let collectedThisMonth = 0;
    payments.forEach((pay) => {
      if (pay.payment_date >= monthStart) {
        collectedThisMonth += Number(pay.amount);
      }
    });

    return {
      totalOutstanding,
      overdueAmount,
      collectedThisMonth,
      pendingInvoicesCount,
      activeCustomersCount: customers.length,
    };
  }, [invoices, payments, customers]);

  // Aging breakdown for 0-30, 31-60, 61-90, 90+ days
  const agingData = useMemo(() => {
    let b0_30 = 0;
    let b31_60 = 0;
    let b61_90 = 0;
    let b90_plus = 0;

    invoices.forEach((inv) => {
      if (inv.status !== 'cancelled' && inv.status !== 'paid') {
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
        if (remaining > 0) {
          const daysOverdue = getOverdueDays(inv.due_date);
          if (daysOverdue <= 30) {
            b0_30 += remaining;
          } else if (daysOverdue <= 60) {
            b31_60 += remaining;
          } else if (daysOverdue <= 90) {
            b61_90 += remaining;
          } else {
            b90_plus += remaining;
          }
        }
      }
    });

    return [
      { name: '0–30 Days', amount: b0_30, color: '#3B82F6' },
      { name: '31–60 Days', amount: b31_60, color: '#F59E0B' },
      { name: '61–90 Days', amount: b61_90, color: '#F97316' },
      { name: '90+ Days', amount: b90_plus, color: '#EF4444' },
    ];
  }, [invoices]);

  // Collections over time for chart
  const collectionTrendData = useMemo(() => {
    const daysCount = analyticsTimeframe === '7d' ? 7 : analyticsTimeframe === '30d' ? 30 : 90;
    const dateMap = new Map<string, number>();

    // Initialise all dates in window with 0
    for (let i = daysCount - 1; i >= 0; i--) {
      const d = format(subDays(new Date(), i), 'yyyy-MM-dd');
      dateMap.set(d, 0);
    }

    payments.forEach((pay) => {
      if (dateMap.has(pay.payment_date)) {
        dateMap.set(pay.payment_date, (dateMap.get(pay.payment_date) || 0) + Number(pay.amount));
      }
    });

    return Array.from(dateMap.entries()).map(([dateStr, amount]) => ({
      date: format(parseISO(dateStr), daysCount <= 14 ? 'dd MMM' : 'dd/MM'),
      fullDate: dateStr,
      collected: amount,
    }));
  }, [payments, analyticsTimeframe]);

  // Today's Follow-up list: Invoices due today or overdue with remaining balance > 0
  const todaysFollowups = useMemo(() => {
    const today = new Date().toISOString().split('T')[0];
    return invoices
      .filter((inv) => {
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
        return remaining > 0 && inv.status !== 'cancelled' && inv.due_date <= today;
      })
      .sort((a, b) => (a.due_date > b.due_date ? 1 : -1))
      .slice(0, 5);
  }, [invoices]);

  const handleOpenReminder = (inv: any) => {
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

  const hasData = invoices.length > 0 || payments.length > 0 || customers.length > 0;

  return (
    <div className="space-y-8">
      {/* Page Header & Quick Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">
            Receivables Overview
          </h2>
          <p className="text-sm text-slate-500 mt-1">
            Real-time accounts receivable, aging breakdown & cash collection status.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            size="sm"
            variant="outline"
            onClick={() => navigate('/customers?action=new')}
            className="rounded-lg h-9 text-xs border-slate-200"
          >
            <Plus className="w-3.5 h-3.5 mr-1.5" />
            Add Customer
          </Button>

          <Button
            size="sm"
            variant="outline"
            onClick={() => navigate('/invoices?action=new')}
            className="rounded-lg h-9 text-xs border-slate-200"
          >
            <Receipt className="w-3.5 h-3.5 mr-1.5" />
            Create Invoice
          </Button>

          <Button
            size="sm"
            onClick={() => navigate('/payments?action=record')}
            className="rounded-lg h-9 text-xs bg-blue-600 hover:bg-blue-700 text-white shadow-sm shadow-blue-500/20"
          >
            <CreditCard className="w-3.5 h-3.5 mr-1.5" />
            Record Payment
          </Button>
        </div>
      </div>

      {/* Empty State Banner if no records exist */}
      {!loading && !hasData && (
        <div className="bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-200 rounded-2xl p-6 sm:p-8 flex flex-col md:flex-row items-center justify-between gap-6">
          <div className="max-w-xl">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-blue-100 text-blue-800 mb-3">
              <Sparkles className="w-3.5 h-3.5" />
              Welcome to your new workspace
            </span>
            <h3 className="text-lg font-bold text-slate-900">
              Ready to recover overdue payments faster?
            </h3>
            <p className="text-sm text-slate-600 mt-1">
              You can start fresh by adding your first customer and invoice, or click below to load realistic sample Indian business records to explore all features right away.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 shrink-0">
            <Button
              onClick={() => loadDemoData().then(() => fetchDashboardData())}
              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold shadow-md gap-2"
            >
              <Sparkles className="w-4 h-4" />
              Load Sample Indian Data
            </Button>
            <Button
              variant="outline"
              onClick={() => navigate('/customers?action=new')}
              className="rounded-xl text-xs font-semibold border-slate-300"
            >
              Add First Customer
            </Button>
          </div>
        </div>
      )}

      {/* A. Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        {/* Total Outstanding */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm hover:shadow transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Total Outstanding</span>
            <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
              <DollarSign className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-slate-900 mt-3 tracking-tight">
            {formatCurrency(metrics.totalOutstanding)}
          </p>
          <div className="flex items-center gap-1.5 text-[11px] text-slate-500 mt-1">
            <span>Across all pending accounts</span>
          </div>
        </div>

        {/* Overdue Amount */}
        <div className="bg-white p-5 rounded-2xl border border-rose-200/80 shadow-sm hover:shadow transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-rose-600 font-semibold">Overdue Dues</span>
            <div className="w-8 h-8 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-rose-600 mt-3 tracking-tight">
            {formatCurrency(metrics.overdueAmount)}
          </p>
          <div className="flex items-center gap-1 text-[11px] text-rose-500 mt-1">
            <span>Needs immediate follow-up</span>
          </div>
        </div>

        {/* Collected This Month */}
        <div className="bg-white p-5 rounded-2xl border border-emerald-200/80 shadow-sm hover:shadow transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-emerald-700 font-semibold">Collected (Month)</span>
            <div className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-emerald-600 mt-3 tracking-tight">
            {formatCurrency(metrics.collectedThisMonth)}
          </p>
          <div className="flex items-center gap-1 text-[11px] text-emerald-600 mt-1">
            <TrendingUp className="w-3 h-3" />
            <span>Cleared into bank</span>
          </div>
        </div>

        {/* Total Pending Invoices */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm hover:shadow transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Unsettled Bills</span>
            <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-slate-900 mt-3 tracking-tight">
            {metrics.pendingInvoicesCount}
          </p>
          <div className="text-[11px] text-slate-500 mt-1">
            <span>Invoices unpaid or partial</span>
          </div>
        </div>

        {/* Active Customers */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm hover:shadow transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Active Customers</span>
            <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center">
              <Users className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-extrabold text-slate-900 mt-3 tracking-tight">
            {metrics.activeCustomersCount}
          </p>
          <div className="text-[11px] text-slate-500 mt-1">
            <span>In your customer directory</span>
          </div>
        </div>
      </div>

      {/* B & C. Analytics Section: Collection Chart & Aging Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Collection Analytics (8 Cols) */}
        <div className="lg:col-span-8 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
            <div>
              <h3 className="text-base font-bold text-slate-900">Collection Velocity Over Time</h3>
              <p className="text-xs text-slate-500">Payment receipts logged into RecoverFlow</p>
            </div>

            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
              <button
                onClick={() => setAnalyticsTimeframe('7d')}
                className={`px-2.5 py-1 text-xs rounded-md font-medium transition-colors ${
                  analyticsTimeframe === '7d' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                7 Days
              </button>
              <button
                onClick={() => setAnalyticsTimeframe('30d')}
                className={`px-2.5 py-1 text-xs rounded-md font-medium transition-colors ${
                  analyticsTimeframe === '30d' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                30 Days
              </button>
              <button
                onClick={() => setAnalyticsTimeframe('90d')}
                className={`px-2.5 py-1 text-xs rounded-md font-medium transition-colors ${
                  analyticsTimeframe === '90d' ? 'bg-white shadow text-slate-900' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                3 Months
              </button>
            </div>
          </div>

          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={collectionTrendData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="colorCollected" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10B981" stopOpacity={0.25} />
                    <stop offset="95%" stopColor="#10B981" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis dataKey="date" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} tickFormatter={(val) => `₹${val / 1000}k`} />
                <Tooltip
                  formatter={(value: any) => [formatCurrency(Number(value)), 'Collected']}
                  labelFormatter={(label, payload) => payload?.[0]?.payload?.fullDate ? formatDate(payload[0].payload.fullDate) : label}
                  contentStyle={{ backgroundColor: '#0F172A', color: '#FFF', borderRadius: '8px', border: 'none', fontSize: '12px' }}
                />
                <Area type="monotone" dataKey="collected" stroke="#10B981" strokeWidth={2.5} fillOpacity={1} fill="url(#colorCollected)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Outstanding Payment Aging Breakdown (4 Cols) */}
        <div className="lg:col-span-4 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">Aging Breakdown</h3>
                <p className="text-xs text-slate-500">Overdue days calculated from invoice due date</p>
              </div>
            </div>

            <div className="h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={agingData} margin={{ top: 10, right: 0, left: -25, bottom: 0 }}>
                  <XAxis dataKey="name" stroke="#94A3B8" fontSize={10} tickLine={false} />
                  <YAxis stroke="#94A3B8" fontSize={10} tickLine={false} tickFormatter={(v) => `₹${v / 1000}k`} />
                  <Tooltip
                    formatter={(val: any) => [formatCurrency(Number(val)), 'Receivable']}
                    contentStyle={{ backgroundColor: '#0F172A', color: '#FFF', borderRadius: '8px', border: 'none', fontSize: '11px' }}
                  />
                  <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                    {agingData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 mt-4 pt-4 border-t border-slate-100">
            {agingData.map((item) => (
              <div key={item.name} className="p-2 rounded-lg bg-slate-50 border border-slate-100">
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: item.color }} />
                  <span className="text-[11px] font-medium text-slate-600">{item.name}</span>
                </div>
                <p className="text-xs font-bold text-slate-900 mt-1">{formatCurrency(item.amount)}</p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* E & D. Today's Follow-ups & Recent Invoices / Transactions */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Today's Follow-ups (6 Cols) */}
        <div className="lg:col-span-6 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <span>Follow-ups Needing Attention</span>
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
              </h3>
              <p className="text-xs text-slate-500">Invoices due or overdue requiring polite reminder</p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/follow-ups')}
              className="text-xs text-blue-600 hover:text-blue-700 font-semibold gap-1"
            >
              View All
              <ArrowUpRight className="w-3.5 h-3.5" />
            </Button>
          </div>

          {todaysFollowups.length === 0 ? (
            <div className="text-center py-10 bg-slate-50/80 rounded-xl border border-dashed border-slate-200">
              <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2" />
              <p className="text-sm font-semibold text-slate-800">All caught up!</p>
              <p className="text-xs text-slate-500 mt-0.5">No invoices currently overdue for follow-up today.</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {todaysFollowups.map((inv) => {
                const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
                const overdueDays = getOverdueDays(inv.due_date);
                return (
                  <div key={inv.id} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-xs font-bold text-slate-900 truncate">
                          {inv.customer?.name}
                        </p>
                        {inv.customer?.company_name && (
                          <span className="text-[10px] text-slate-400 truncate">
                            • {inv.customer.company_name}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-slate-500 mt-0.5">
                        <span className="font-mono text-slate-700">{inv.invoice_number}</span>
                        <span>•</span>
                        <span className="text-rose-600 font-semibold">
                          {overdueDays === 0 ? 'Due Today' : `${overdueDays}d overdue`}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <div className="text-right">
                        <p className="text-xs font-bold text-slate-900">{formatCurrency(remaining)}</p>
                        <p className="text-[10px] text-slate-400">Due: {formatDate(inv.due_date)}</p>
                      </div>

                      <Button
                        size="sm"
                        onClick={() => handleOpenReminder(inv)}
                        className="bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/70 h-8 px-2.5 rounded-lg text-xs gap-1.5 shadow-none"
                      >
                        <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="hidden sm:inline">WhatsApp</span>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Recent Invoices & Status (6 Cols) */}
        <div className="lg:col-span-6 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="text-base font-bold text-slate-900">Recent Invoices</h3>
              <p className="text-xs text-slate-500">Latest accounts receivable issued</p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/invoices')}
              className="text-xs text-blue-600 hover:text-blue-700 font-semibold gap-1"
            >
              All Invoices
              <ArrowUpRight className="w-3.5 h-3.5" />
            </Button>
          </div>

          {invoices.length === 0 ? (
            <div className="text-center py-10 bg-slate-50/80 rounded-xl border border-dashed border-slate-200">
              <Receipt className="w-8 h-8 text-slate-400 mx-auto mb-2" />
              <p className="text-sm font-semibold text-slate-800">No invoices generated yet</p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate('/invoices?action=new')}
                className="mt-2 text-xs"
              >
                Create your first invoice
              </Button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {invoices.slice(0, 5).map((inv) => {
                const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
                return (
                  <div key={inv.id} className="py-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-semibold text-slate-900">
                          {inv.invoice_number}
                        </span>
                        <Badge
                          variant="outline"
                          className={`text-[10px] uppercase font-semibold px-1.5 py-0 ${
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
                      </div>
                      <p className="text-xs text-slate-600 truncate mt-0.5">{inv.customer?.name}</p>
                    </div>

                    <div className="text-right shrink-0">
                      <p className="text-xs font-bold text-slate-900">{formatCurrency(inv.total_amount)}</p>
                      <p className="text-[10px] text-slate-400">
                        {inv.status === 'paid' ? 'Settled in full' : `Balance: ${formatCurrency(remaining)}`}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Reusable WhatsApp Reminder Modal */}
      <WhatsAppReminderModal
        open={reminderModalOpen}
        onOpenChange={setReminderModalOpen}
        data={reminderData}
        onSuccess={() => fetchDashboardData()}
      />
    </div>
  );
};
