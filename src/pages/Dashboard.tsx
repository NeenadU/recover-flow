import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, Payment } from '@/types/database';
import { formatCurrency, formatDate, getBusinessLocalDateStr, getInvoiceOverdueDays, getOverdueDays, hasReliableDueDate, isInvoiceOverdue } from '@/lib/formatters';
import { WhatsAppReminderModal } from '@/components/modals/WhatsAppReminderModal';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  TrendingUp,
  AlertTriangle,
  Clock,
  Users,
  FileText,
  PlusCircle,
  CreditCard,
  MessageSquare,
  Sparkles,
  ArrowUpRight,
  ChevronRight,
  ShieldAlert,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
  AreaChart,
  Area,
} from 'recharts';

export const DashboardPage: React.FC = () => {
  const { currentBusiness, settings, loadDemoData } = useAuth();
  const businessTimeZone = settings?.timezone || 'Asia/Kolkata';
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [timeframe, setTimeframe] = useState<'30days' | '3months' | 'all'>('30days');

  // WhatsApp Follow-up modal state
  const [activeReminderCustomer, setActiveReminderCustomer] = useState<Customer | null>(null);
  const [activeReminderInvoice, setActiveReminderInvoice] = useState<Invoice | null>(null);
  const [isReminderOpen, setIsReminderOpen] = useState(false);

  const fetchData = useCallback(async () => {
    if (!currentBusiness) return;
    setLoading(true);

    try {
      // 1. Fetch Invoices
      const { data: invData } = await supabase
        .from('invoices')
        .select('*, customer:customers(*)')
        .eq('business_id', currentBusiness.id)
        .order('created_at', { ascending: false });

      // 2. Fetch Payments
      const { data: payData } = await supabase
        .from('payments')
        .select('*, customer:customers(*), invoice:invoices(*)')
        .eq('business_id', currentBusiness.id)
        .order('payment_date', { ascending: false });

      // 3. Fetch Customers
      const { data: custData } = await supabase
        .from('customers')
        .select('*')
        .eq('business_id', currentBusiness.id)
        .order('name');

      setInvoices((invData || []) as Invoice[]);
      setPayments((payData || []) as Payment[]);
      setCustomers((custData || []) as Customer[]);
    } catch (err) {
      console.error('Failed to load dashboard data:', err);
    } finally {
      setLoading(false);
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Aggregate Key Metrics
  const metrics = useMemo(() => {
    let totalOutstanding = 0;
    let totalOverdue = 0;
    let pendingInvoiceCount = 0;

    const todayStr = getBusinessLocalDateStr(businessTimeZone);
    const currentMonthPrefix = todayStr.substring(0, 7); // YYYY-MM

    // Invoices calculation
    invoices.forEach((inv) => {
      if (inv.status === 'cancelled' || inv.status === 'draft') return;
      const unpaid = Number(inv.total_amount) - Number(inv.paid_amount);
      if (unpaid > 0) {
        totalOutstanding += unpaid;
        pendingInvoiceCount++;
        // Only classify as overdue when due date is reliably known
        if (isInvoiceOverdue(inv, businessTimeZone, todayStr)) {
          totalOverdue += unpaid;
        }
      }
    });

    // Payments collected this month (exclude cancelled Tally receipts)
    let collectedThisMonth = 0;
    payments.forEach((pay) => {
      if (!pay.is_cancelled && pay.payment_date && pay.payment_date.startsWith(currentMonthPrefix)) {
        collectedThisMonth += Number(pay.amount);
      }
    });

    return {
      totalOutstanding,
      totalOverdue,
      collectedThisMonth,
      pendingInvoiceCount,
      activeCustomerCount: customers.length,
    };
  }, [invoices, payments, customers, businessTimeZone]);

  // Aging Breakdown calculation
  const agingData = useMemo(() => {
    let b0to30 = 0;
    let b31to60 = 0;
    let b61to90 = 0;
    let b90plus = 0;

    invoices.forEach((inv) => {
      if (inv.status === 'cancelled' || inv.status === 'draft') return;
      if (!hasReliableDueDate(inv)) return;
      const unpaid = Number(inv.total_amount) - Number(inv.paid_amount);
      if (unpaid <= 0) return;

      const days = getInvoiceOverdueDays(inv, businessTimeZone);
      if (days <= 30) {
        b0to30 += unpaid;
      } else if (days <= 60) {
        b31to60 += unpaid;
      } else if (days <= 90) {
        b61to90 += unpaid;
      } else {
        b90plus += unpaid;
      }
    });

    return [
      { name: '0-30 Days', amount: b0to30, color: '#3B82F6' },
      { name: '31-60 Days', amount: b31to60, color: '#F59E0B' },
      { name: '61-90 Days', amount: b61to90, color: '#F97316' },
      { name: '90+ Days', amount: b90plus, color: '#EF4444' },
    ];
  }, [invoices, businessTimeZone]);

  // Collection History Chart (group payments by date)
  const collectionTrendData = useMemo(() => {
    const map = new Map<string, number>();

    // Generate recent dates
    const daysToShow = timeframe === '30days' ? 30 : timeframe === '3months' ? 90 : 180;
    const now = new Date();
    for (let i = daysToShow - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(now.getDate() - i);
      const key = d.toISOString().split('T')[0];
      map.set(key, 0);
    }

    payments.forEach((p) => {
      if (!p.is_cancelled && p.payment_date && map.has(p.payment_date)) {
        map.set(p.payment_date, (map.get(p.payment_date) || 0) + Number(p.amount));
      }
    });

    return Array.from(map.entries()).map(([dateStr, amount]) => ({
      date: formatDate(dateStr),
      amount,
    }));
  }, [payments, timeframe]);

  // Follow-up Queue: Overdue or due today invoices (only reliable due dates)
  const followUpQueue = useMemo(() => {
    return invoices
      .filter((inv) => {
        if (inv.status === 'cancelled' || inv.status === 'draft' || inv.status === 'paid') return false;
        if (!hasReliableDueDate(inv)) return false;
        const unpaid = Number(inv.total_amount) - Number(inv.paid_amount);
        return unpaid > 0;
      })
      .map((inv) => ({
        ...inv,
        overdueDays: getInvoiceOverdueDays(inv, businessTimeZone),
        unpaid: Number(inv.total_amount) - Number(inv.paid_amount),
      }))
      .sort((a, b) => b.overdueDays - a.overdueDays)
      .slice(0, 5);
  }, [invoices, businessTimeZone]);

  const handleOpenReminder = (inv: Invoice) => {
    if (inv.customer) {
      setActiveReminderCustomer(inv.customer);
      setActiveReminderInvoice(inv);
      setIsReminderOpen(true);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner & Quick Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Receivables Dashboard
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Real-time cashflow status, overdue aging distribution, and debtor recovery actions
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => navigate('/customers?action=new')}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <Users className="w-3.5 h-3.5 mr-1.5 text-slate-500" />
            + Customer
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => navigate('/payments?action=new')}
            className="text-xs h-9 rounded-lg border-slate-200"
          >
            <CreditCard className="w-3.5 h-3.5 mr-1.5 text-emerald-600" />
            Record Payment
          </Button>
          <Button
            size="sm"
            onClick={() => navigate('/invoices?action=new')}
            className="bg-blue-600 hover:bg-blue-700 text-white text-xs h-9 rounded-lg shadow-sm"
          >
            <PlusCircle className="w-3.5 h-3.5 mr-1.5" />
            Create Invoice
          </Button>
        </div>
      </div>

      {/* Empty State Prompt if zero records */}
      {!loading && invoices.length === 0 && (
        <Card className="border-blue-200 bg-gradient-to-r from-blue-50/60 to-indigo-50/40 border">
          <CardContent className="p-6 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 rounded-2xl bg-blue-600 text-white flex items-center justify-center shrink-0 shadow-md">
                <Sparkles className="w-6 h-6" />
              </div>
              <div>
                <h3 className="font-semibold text-slate-900 text-sm">
                  Welcome to {currentBusiness?.name || 'your workspace'}!
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Your receivables ledger is currently empty. You can create your first customer or load Indian SMB sample data in 1 click to test features.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                size="sm"
                onClick={loadDemoData}
                className="bg-blue-600 hover:bg-blue-700 text-white text-xs rounded-lg"
              >
                <Sparkles className="w-3.5 h-3.5 mr-1.5" />
                Load Sample Demo Data
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate('/customers?action=new')}
                className="text-xs rounded-lg bg-white"
              >
                Create Customer
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* A. 5 Key Financial Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        {/* Total Outstanding */}
        <Card className="bg-white border-slate-200 shadow-sm rounded-2xl hover:shadow-md transition-shadow">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Total Outstanding</span>
            <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <div className="text-2xl font-bold tracking-tight text-slate-900">
              {formatCurrency(metrics.totalOutstanding)}
            </div>
            <p className="text-[11px] text-slate-500 mt-1 flex items-center gap-1">
              <span>{metrics.pendingInvoiceCount} invoices pending</span>
            </p>
          </CardContent>
        </Card>

        {/* Overdue Amount */}
        <Card className="bg-white border-rose-100 shadow-sm rounded-2xl hover:shadow-md transition-shadow">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <span className="text-xs font-semibold text-rose-600 uppercase tracking-wider">Overdue Amount</span>
            <div className="w-8 h-8 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <div className="text-2xl font-bold tracking-tight text-rose-600">
              {formatCurrency(metrics.totalOverdue)}
            </div>
            <p className="text-[11px] text-slate-500 mt-1 flex items-center gap-1 font-medium">
              <ShieldAlert className="w-3.5 h-3.5 text-rose-500" />
              <span>Needs follow-up action</span>
            </p>
          </CardContent>
        </Card>

        {/* Collected This Month */}
        <Card className="bg-white border-slate-200 shadow-sm rounded-2xl hover:shadow-md transition-shadow">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Collected This Month</span>
            <div className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <TrendingUp className="w-4 h-4" />
            </div>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <div className="text-2xl font-bold tracking-tight text-emerald-600">
              {formatCurrency(metrics.collectedThisMonth)}
            </div>
            <p className="text-[11px] text-emerald-700 mt-1 flex items-center gap-1 font-medium">
              <ArrowUpRight className="w-3.5 h-3.5" />
              <span>Cash inflow this calendar month</span>
            </p>
          </CardContent>
        </Card>

        {/* Pending Invoices */}
        <Card className="bg-white border-slate-200 shadow-sm rounded-2xl hover:shadow-md transition-shadow">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Unsettled Bills</span>
            <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
              <FileText className="w-4 h-4" />
            </div>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <div className="text-2xl font-bold tracking-tight text-slate-900">
              {metrics.pendingInvoiceCount}
            </div>
            <p className="text-[11px] text-slate-500 mt-1">
              Partially paid & unpaid
            </p>
          </CardContent>
        </Card>

        {/* Active Customers */}
        <Card className="bg-white border-slate-200 shadow-sm rounded-2xl hover:shadow-md transition-shadow">
          <CardHeader className="p-4 pb-2 flex flex-row items-center justify-between space-y-0">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Credit Customers</span>
            <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <Users className="w-4 h-4" />
            </div>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <div className="text-2xl font-bold tracking-tight text-slate-900">
              {metrics.activeCustomerCount}
            </div>
            <p className="text-[11px] text-slate-500 mt-1">
              Active ledger accounts
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Analytics Charts Grid: Ageing Breakdown & Collection Trends */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Outstanding Ageing Breakdown (5 cols) */}
        <Card className="lg:col-span-5 bg-white border-slate-200 shadow-sm rounded-2xl">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-sm font-bold text-slate-900">
                  Aging Receivables Breakdown
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Outstanding balances categorized by days past due
                </CardDescription>
              </div>
              <Badge variant="outline" className="text-[10px] border-slate-200 font-mono">
                Real-time
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="pt-2">
            <div className="h-56 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={agingData} margin={{ top: 15, right: 10, left: -20, bottom: 0 }}>
                  <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#64748B' }} />
                  <YAxis
                    tick={{ fontSize: 10, fill: '#64748B' }}
                    tickFormatter={(val) => `₹${(val / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    formatter={(val: number) => [formatCurrency(val), 'Outstanding']}
                    contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', fontSize: 12 }}
                  />
                  <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                    {agingData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-3 border-t border-slate-100 text-center">
              {agingData.map((item) => (
                <div key={item.name} className="p-2 rounded-xl bg-slate-50">
                  <span className="text-[10px] text-slate-500 block">{item.name}</span>
                  <span className="text-xs font-bold text-slate-900 mt-0.5 block truncate">
                    {formatCurrency(item.amount)}
                  </span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Collection Trend Line Chart (7 cols) */}
        <Card className="lg:col-span-7 bg-white border-slate-200 shadow-sm rounded-2xl">
          <CardHeader className="pb-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <CardTitle className="text-sm font-bold text-slate-900">
                  Payment Collections Trend
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Actual funds received into your accounts
                </CardDescription>
              </div>
              <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg self-start">
                <button
                  onClick={() => setTimeframe('30days')}
                  className={`text-[11px] px-2.5 py-1 rounded-md font-medium transition-all ${
                    timeframe === '30days' ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  30 Days
                </button>
                <button
                  onClick={() => setTimeframe('3months')}
                  className={`text-[11px] px-2.5 py-1 rounded-md font-medium transition-all ${
                    timeframe === '3months' ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  3 Months
                </button>
                <button
                  onClick={() => setTimeframe('all')}
                  className={`text-[11px] px-2.5 py-1 rounded-md font-medium transition-all ${
                    timeframe === 'all' ? 'bg-white text-blue-700 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  6 Months
                </button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="pt-2">
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={collectionTrendData} margin={{ top: 10, right: 10, left: -15, bottom: 0 }}>
                  <defs>
                    <linearGradient id="colorAmount" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#10B981" stopOpacity={0.25} />
                      <stop offset="95%" stopColor="#10B981" stopOpacity={0.0} />
                    </linearGradient>
                  </defs>
                  <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} minTickGap={20} />
                  <YAxis
                    tick={{ fontSize: 10, fill: '#64748B' }}
                    tickFormatter={(val) => `₹${(val / 1000).toFixed(0)}k`}
                  />
                  <Tooltip
                    formatter={(val: number) => [formatCurrency(val), 'Collected']}
                    contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', fontSize: 12 }}
                  />
                  <Area
                    type="monotone"
                    dataKey="amount"
                    stroke="#10B981"
                    strokeWidth={2.5}
                    fillOpacity={1}
                    fill="url(#colorAmount)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Two Column Grid: Today's Follow-up Queue & Recent Transactions */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Urgent Follow-ups Table (7 cols) */}
        <Card className="lg:col-span-7 bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="p-4 border-b border-slate-100 flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <span>Priority Follow-ups Today</span>
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
              </CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Customers with overdue receivables requiring reminder action
              </CardDescription>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/follow-ups')}
              className="text-xs text-blue-600 hover:text-blue-700 hover:bg-blue-50 font-medium"
            >
              View All ({invoices.filter((i) => isInvoiceOverdue(i, businessTimeZone)).length})
              <ChevronRight className="w-3.5 h-3.5 ml-1" />
            </Button>
          </CardHeader>

          <CardContent className="p-0">
            {followUpQueue.length === 0 ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                No overdue follow-ups! All active customer accounts are up to date.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {followUpQueue.map((inv) => (
                  <div
                    key={inv.id}
                    className="p-3.5 sm:px-4 flex items-center justify-between hover:bg-slate-50/80 transition-colors"
                  >
                    <div className="space-y-0.5 max-w-[55%]">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-slate-900 truncate">
                          {inv.customer?.name}
                        </span>
                        {inv.overdueDays > 0 ? (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-700">
                            {inv.overdueDays}d overdue
                          </span>
                        ) : (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800">
                            Due today
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 truncate">
                        Inv #{inv.invoice_number} • {inv.customer?.phone || 'No phone'}
                      </p>
                    </div>

                    <div className="flex items-center gap-3">
                      <div className="text-right">
                        <span className="text-xs font-bold text-rose-600 block">
                          {formatCurrency(inv.unpaid)}
                        </span>
                        <span className="text-[10px] text-slate-400">Balance</span>
                      </div>

                      <Button
                        size="sm"
                        onClick={() => handleOpenReminder(inv)}
                        className="bg-[#25D366] hover:bg-[#20bd5a] text-white text-xs h-8 px-2.5 rounded-lg flex items-center gap-1 shadow-xs"
                      >
                        <MessageSquare className="w-3.5 h-3.5 fill-white" />
                        <span className="hidden sm:inline">WhatsApp</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Recent Payment Transactions (5 cols) */}
        <Card className="lg:col-span-5 bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="p-4 border-b border-slate-100 flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-sm font-bold text-slate-900">
                Recent Collections
              </CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Latest settlements received
              </CardDescription>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate('/payments')}
              className="text-xs text-blue-600 hover:text-blue-700 hover:bg-blue-50 font-medium"
            >
              All Payments
              <ChevronRight className="w-3.5 h-3.5 ml-1" />
            </Button>
          </CardHeader>

          <CardContent className="p-0">
            {payments.length === 0 ? (
              <div className="p-8 text-center text-slate-500 text-xs">
                No payments recorded yet. Use &ldquo;Record Payment&rdquo; to log cash receipts.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {payments.slice(0, 5).map((pay) => (
                  <div
                    key={pay.id}
                    className="p-3.5 flex items-center justify-between hover:bg-slate-50/80 transition-colors"
                  >
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold text-slate-900">
                        {pay.customer?.name}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {formatDate(pay.payment_date)} • via {pay.payment_method}
                      </p>
                    </div>

                    <div className="text-right">
                      <span className="text-xs font-bold text-emerald-600 block">
                        +{formatCurrency(pay.amount)}
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono">
                        {pay.transaction_reference || 'Settled'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Reusable WhatsApp Reminder Modal */}
      <WhatsAppReminderModal
        isOpen={isReminderOpen}
        onClose={() => setIsReminderOpen(false)}
        customer={activeReminderCustomer}
        invoice={activeReminderInvoice}
        customerInvoices={invoices}
        onSuccess={fetchData}
      />
    </div>
  );
};
