import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/integrations/supabase/client';
import { formatCurrency, formatDate, getOverdueDays } from '@/lib/formatters';
import { 
  BarChart3, 
  Download, 
  TrendingUp, 
  Calendar, 
  Users, 
  Receipt, 
  AlertTriangle, 
  CheckCircle2,
  PieChart as PieIcon,
  Filter
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
  PieChart,
  Pie,
} from 'recharts';
import { format, subDays, startOfMonth, parseISO } from 'date-fns';
import { toast } from 'sonner';

export const Reports: React.FC = () => {
  const { currentBusiness } = useAuth();

  const [invoices, setInvoices] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [reportType, setReportType] = useState<
    'outstanding' | 'aging' | 'customers' | 'collections'
  >('outstanding');

  useEffect(() => {
    if (!currentBusiness) return;
    setLoading(true);
    Promise.all([
      supabase.from('invoices').select('*, customer:customers(*)').eq('business_id', currentBusiness.id),
      supabase.from('payments').select('*, customer:customers(*)').eq('business_id', currentBusiness.id),
      supabase.from('customers').select('*').eq('business_id', currentBusiness.id),
    ]).then(([invRes, payRes, custRes]) => {
      setInvoices(invRes.data || []);
      setPayments(payRes.data || []);
      setCustomers(custRes.data || []);
      setLoading(false);
    });
  }, [currentBusiness]);

  // Aging Summary Calculation
  const agingReport = useMemo(() => {
    const buckets = {
      'Current (Not Due)': { amount: 0, count: 0, color: '#10B981' },
      '1–30 Days Overdue': { amount: 0, count: 0, color: '#3B82F6' },
      '31–60 Days Overdue': { amount: 0, count: 0, color: '#F59E0B' },
      '61–90 Days Overdue': { amount: 0, count: 0, color: '#F97316' },
      '90+ Days Overdue': { amount: 0, count: 0, color: '#EF4444' },
    };

    invoices.forEach((inv) => {
      if (inv.status !== 'cancelled' && inv.status !== 'paid') {
        const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
        if (remaining > 0) {
          const days = getOverdueDays(inv.due_date);
          if (days <= 0) {
            buckets['Current (Not Due)'].amount += remaining;
            buckets['Current (Not Due)'].count++;
          } else if (days <= 30) {
            buckets['1–30 Days Overdue'].amount += remaining;
            buckets['1–30 Days Overdue'].count++;
          } else if (days <= 60) {
            buckets['31–60 Days Overdue'].amount += remaining;
            buckets['31–60 Days Overdue'].count++;
          } else if (days <= 90) {
            buckets['61–90 Days Overdue'].amount += remaining;
            buckets['61–90 Days Overdue'].count++;
          } else {
            buckets['90+ Days Overdue'].amount += remaining;
            buckets['90+ Days Overdue'].count++;
          }
        }
      }
    });

    return Object.entries(buckets).map(([name, val]) => ({
      name,
      amount: val.amount,
      count: val.count,
      color: val.color,
    }));
  }, [invoices]);

  // Customer-wise Outstanding
  const customerOutstandingReport = useMemo(() => {
    const map = new Map<string, { customer: any; invoiced: number; paid: number; outstanding: number; overdue: number }>();

    customers.forEach((c) => {
      map.set(c.id, { customer: c, invoiced: 0, paid: 0, outstanding: 0, overdue: 0 });
    });

    const today = new Date().toISOString().split('T')[0];

    invoices.forEach((inv) => {
      if (inv.status !== 'cancelled') {
        const item = map.get(inv.customer_id);
        if (item) {
          item.invoiced += Number(inv.total_amount);
          item.paid += Number(inv.paid_amount);
          const remaining = Number(inv.total_amount) - Number(inv.paid_amount);
          if (remaining > 0) {
            item.outstanding += remaining;
            if (inv.due_date < today) {
              item.overdue += remaining;
            }
          }
        }
      }
    });

    return Array.from(map.values())
      .filter((i) => i.outstanding > 0 || i.invoiced > 0)
      .sort((a, b) => b.outstanding - a.outstanding);
  }, [customers, invoices]);

  // Monthly Collections
  const monthlyCollections = useMemo(() => {
    const monthMap = new Map<string, number>();

    payments.forEach((p) => {
      const monthKey = p.payment_date.substring(0, 7); // YYYY-MM
      monthMap.set(monthKey, (monthMap.get(monthKey) || 0) + Number(p.amount));
    });

    return Array.from(monthMap.entries())
      .sort((a, b) => (a[0] > b[0] ? 1 : -1))
      .map(([month, amount]) => ({
        month: format(parseISO(`${month}-01`), 'MMM yyyy'),
        rawMonth: month,
        amount,
      }));
  }, [payments]);

  // Total Outstanding Invoices list
  const pendingInvoices = useMemo(() => {
    return invoices
      .filter((i) => i.status !== 'cancelled' && i.status !== 'paid')
      .map((i) => ({
        ...i,
        remaining: Number(i.total_amount) - Number(i.paid_amount),
        overdueDays: getOverdueDays(i.due_date),
      }))
      .sort((a, b) => b.remaining - a.remaining);
  }, [invoices]);

  const handleExportReportCSV = () => {
    let headers: string[] = [];
    let rows: any[][] = [];

    if (reportType === 'outstanding') {
      headers = ['Invoice Number', 'Customer', 'Phone', 'Invoice Date', 'Due Date', 'Total Amount', 'Paid Amount', 'Outstanding Balance', 'Status'];
      rows = pendingInvoices.map((inv) => [
        `"${inv.invoice_number}"`,
        `"${inv.customer?.name || ''}"`,
        `"${inv.customer?.phone || ''}"`,
        inv.invoice_date,
        inv.due_date,
        inv.total_amount,
        inv.paid_amount,
        inv.remaining,
        inv.status,
      ]);
    } else if (reportType === 'aging') {
      headers = ['Aging Bucket', 'Number of Invoices', 'Total Outstanding Amount'];
      rows = agingReport.map((b) => [`"${b.name}"`, b.count, b.amount]);
    } else if (reportType === 'customers') {
      headers = ['Customer Name', 'Company', 'Phone', 'Total Invoiced', 'Total Paid', 'Outstanding Balance', 'Overdue Amount'];
      rows = customerOutstandingReport.map((r) => [
        `"${r.customer.name}"`,
        `"${r.customer.company_name || ''}"`,
        `"${r.customer.phone}"`,
        r.invoiced,
        r.paid,
        r.outstanding,
        r.overdue,
      ]);
    } else {
      headers = ['Month', 'Total Amount Collected'];
      rows = monthlyCollections.map((m) => [`"${m.month}"`, m.amount]);
    }

    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `recoverflow_${reportType}_report_${format(new Date(), 'yyyyMMdd')}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('Report exported to CSV!');
  };

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">Financial Reports & Analytics</h2>
          <p className="text-sm text-slate-500 mt-1">
            Accounts receivable aging, debtor ledgers, and cash realization analytics.
          </p>
        </div>

        <Button
          onClick={handleExportReportCSV}
          variant="outline"
          size="sm"
          className="rounded-lg h-9 text-xs border-slate-200 gap-1.5 self-start sm:self-auto"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export Current Report</span>
        </Button>
      </div>

      {/* Report Selector Pills */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 bg-white p-2 rounded-xl border border-slate-200/80 shadow-sm">
        {[
          { id: 'outstanding', label: 'Outstanding Receivables' },
          { id: 'aging', label: 'Aging Breakdown (0-90+ Days)' },
          { id: 'customers', label: 'Customer-wise Balances' },
          { id: 'collections', label: 'Monthly Collections Trend' },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setReportType(tab.id as any)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors ${
              reportType === tab.id
                ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Report 1: Outstanding Invoices */}
      {reportType === 'outstanding' && (
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">
              All Unsettled Invoices ({pendingInvoices.length})
            </h3>
            <span className="text-xs font-bold text-rose-600">
              Total Outstanding: {formatCurrency(pendingInvoices.reduce((s, i) => s + i.remaining, 0))}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase">
                <tr>
                  <th className="py-3 px-4">Invoice #</th>
                  <th className="py-3 px-4">Customer</th>
                  <th className="py-3 px-4">Invoice Date</th>
                  <th className="py-3 px-4">Due Date</th>
                  <th className="py-3 px-4 text-right">Invoice Total</th>
                  <th className="py-3 px-4 text-right">Paid</th>
                  <th className="py-3 px-4 text-right">Remaining Balance</th>
                  <th className="py-3 px-4 text-center">Aging Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pendingInvoices.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-50/80">
                    <td className="py-3 px-4 font-mono font-bold text-slate-900">{inv.invoice_number}</td>
                    <td className="py-3 px-4 font-semibold text-slate-900">{inv.customer?.name}</td>
                    <td className="py-3 px-4 text-slate-600">{formatDate(inv.invoice_date)}</td>
                    <td className="py-3 px-4 text-slate-600">{formatDate(inv.due_date)}</td>
                    <td className="py-3 px-4 text-right text-slate-800">{formatCurrency(inv.total_amount)}</td>
                    <td className="py-3 px-4 text-right text-emerald-600">{formatCurrency(inv.paid_amount)}</td>
                    <td className="py-3 px-4 text-right font-bold text-rose-600">{formatCurrency(inv.remaining)}</td>
                    <td className="py-3 px-4 text-center">
                      <Badge
                        variant="outline"
                        className={`text-[10px] font-semibold uppercase ${
                          inv.overdueDays > 0 ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-slate-50 text-slate-700'
                        }`}
                      >
                        {inv.overdueDays > 0 ? `${inv.overdueDays}d overdue` : 'Current'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Report 2: Aging Breakdown */}
      {reportType === 'aging' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
            {agingReport.map((b) => (
              <div key={b.name} className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-sm">
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: b.color }} />
                  <span className="text-[11px] font-semibold text-slate-600">{b.name}</span>
                </div>
                <p className="text-xl font-extrabold text-slate-900 mt-2">{formatCurrency(b.amount)}</p>
                <p className="text-[11px] text-slate-400 mt-1">{b.count} invoices</p>
              </div>
            ))}
          </div>

          <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm">
            <h3 className="text-sm font-bold text-slate-900 mb-4">Aging Distribution Graph</h3>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={agingReport} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                  <XAxis dataKey="name" stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} tickFormatter={(v) => `₹${v / 1000}k`} />
                  <Tooltip
                    formatter={(val: any) => [formatCurrency(Number(val)), 'Outstanding']}
                    contentStyle={{ backgroundColor: '#0F172A', color: '#FFF', borderRadius: '8px', border: 'none', fontSize: '12px' }}
                  />
                  <Bar dataKey="amount" radius={[6, 6, 0, 0]}>
                    {agingReport.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      )}

      {/* Report 3: Customer-wise Balances */}
      {reportType === 'customers' && (
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">
              Customer Balances Ledger ({customerOutstandingReport.length})
            </h3>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold uppercase">
                <tr>
                  <th className="py-3 px-4">Customer Name</th>
                  <th className="py-3 px-4">Phone</th>
                  <th className="py-3 px-4 text-right">Total Invoiced</th>
                  <th className="py-3 px-4 text-right">Total Paid</th>
                  <th className="py-3 px-4 text-right">Outstanding Balance</th>
                  <th className="py-3 px-4 text-right">Overdue Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {customerOutstandingReport.map((r) => (
                  <tr key={r.customer.id} className="hover:bg-slate-50/80">
                    <td className="py-3 px-4 font-bold text-slate-900">
                      {r.customer.name}
                      {r.customer.company_name && (
                        <span className="text-[11px] text-slate-400 block font-normal">
                          {r.customer.company_name}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-700">{r.customer.phone}</td>
                    <td className="py-3 px-4 text-right text-slate-800">{formatCurrency(r.invoiced)}</td>
                    <td className="py-3 px-4 text-right text-emerald-600">{formatCurrency(r.paid)}</td>
                    <td className="py-3 px-4 text-right font-bold text-slate-900">{formatCurrency(r.outstanding)}</td>
                    <td className="py-3 px-4 text-right font-bold text-rose-600">
                      {r.overdue > 0 ? formatCurrency(r.overdue) : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Report 4: Monthly Collections */}
      {reportType === 'collections' && (
        <div className="space-y-6">
          <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-sm">
            <h3 className="text-sm font-bold text-slate-900 mb-4">Realized Cash Collections by Month</h3>
            {monthlyCollections.length === 0 ? (
              <div className="text-center py-10 text-xs text-slate-400">
                No collection records logged yet.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monthlyCollections} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <XAxis dataKey="month" stroke="#94A3B8" fontSize={11} tickLine={false} />
                    <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} tickFormatter={(v) => `₹${v / 1000}k`} />
                    <Tooltip
                      formatter={(val: any) => [formatCurrency(Number(val)), 'Cleared Payment']}
                      contentStyle={{ backgroundColor: '#0F172A', color: '#FFF', borderRadius: '8px', border: 'none', fontSize: '12px' }}
                    />
                    <Bar dataKey="amount" fill="#10B981" radius={[6, 6, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
