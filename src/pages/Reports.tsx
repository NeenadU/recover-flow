import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { Customer, Invoice, Payment } from '@/types/database';
import { formatCurrency, formatDate, getBusinessLocalDateStr, getInvoiceOverdueDays, getOverdueDays, hasReliableDueDate, isInvoiceOverdue } from '@/lib/formatters';
import { buildExportSheets, exportSheetsToFile } from '@/lib/spreadsheet/exporter';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import {
  Download,
  BarChart3,
  Calendar,
  Users,
  AlertTriangle,
  TrendingUp,
  FileSpreadsheet,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
} from 'recharts';

export const ReportsPage: React.FC = () => {
  const { currentBusiness, settings } = useAuth();
  const businessTimeZone = settings?.timezone || 'Asia/Kolkata';
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchData = useCallback(async () => {
    if (!currentBusiness) return;
    setLoading(true);

    try {
      const { data: invData } = await supabase
        .from('invoices')
        .select('*, customer:customers(*)')
        .eq('business_id', currentBusiness.id);

      const { data: payData } = await supabase
        .from('payments')
        .select('*, customer:customers(*), invoice:invoices(*)')
        .eq('business_id', currentBusiness.id);

      const { data: custData } = await supabase
        .from('customers')
        .select('*')
        .eq('business_id', currentBusiness.id);

      setInvoices((invData || []) as Invoice[]);
      setPayments((payData || []) as Payment[]);
      setCustomers((custData || []) as Customer[]);
    } catch (err) {
      console.error('Error loading reports data:', err);
    } finally {
      setLoading(false);
    }
  }, [currentBusiness]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Customer-wise receivables ranking
  const customerReceivables = useMemo(() => {
    const todayStr = getBusinessLocalDateStr(businessTimeZone);

    const map = new Map<string, { customer: Customer; totalInvoiced: number; totalPaid: number; outstanding: number; overdue: number }>();

    customers.forEach((c) => {
      map.set(c.id, {
        customer: c,
        totalInvoiced: 0,
        totalPaid: 0,
        outstanding: 0,
        overdue: 0,
      });
    });

    invoices.forEach((inv) => {
      if (inv.status === 'cancelled' || inv.status === 'draft') return;
      const entry = map.get(inv.customer_id);
      if (entry) {
        entry.totalInvoiced += Number(inv.total_amount);
        entry.totalPaid += Number(inv.paid_amount);
        const rem = Number(inv.total_amount) - Number(inv.paid_amount);
        if (rem > 0) {
          entry.outstanding += rem;
          if (isInvoiceOverdue(inv, businessTimeZone, todayStr)) {
            entry.overdue += rem;
          }
        }
      }
    });

    return Array.from(map.values())
      .filter((item) => item.totalInvoiced > 0)
      .sort((a, b) => b.outstanding - a.outstanding);
  }, [customers, invoices, businessTimeZone]);

  // Aging Summary calculation
  const agingSummary = useMemo(() => {
    let currentAmt = 0;
    let b1to30 = 0;
    let b31to60 = 0;
    let b61to90 = 0;
    let b90plus = 0;
    let missingDueDate = 0;

    invoices.forEach((inv) => {
      if (inv.status === 'cancelled' || inv.status === 'draft' || inv.status === 'paid') return;
      const unpaid = Number(inv.total_amount) - Number(inv.paid_amount);
      if (unpaid <= 0) return;

      if (!hasReliableDueDate(inv)) {
        missingDueDate += unpaid;
        return;
      }

      const days = getInvoiceOverdueDays(inv, businessTimeZone);
      if (days <= 0) {
        currentAmt += unpaid;
      } else if (days <= 30) {
        b1to30 += unpaid;
      } else if (days <= 60) {
        b31to60 += unpaid;
      } else if (days <= 90) {
        b61to90 += unpaid;
      } else {
        b90plus += unpaid;
      }
    });

    return {
      current: currentAmt,
      b1to30,
      b31to60,
      b61to90,
      b90plus,
      missingDueDate,
      totalOutstanding: currentAmt + b1to30 + b31to60 + b61to90 + b90plus + missingDueDate,
    };
  }, [invoices, businessTimeZone]);

  // Monthly collection summary
  const monthlyCollections = useMemo(() => {
    const map = new Map<string, number>();

    payments.forEach((p) => {
      if (!p.is_cancelled && p.payment_date) {
        const monthKey = p.payment_date.substring(0, 7); // YYYY-MM
        map.set(monthKey, (map.get(monthKey) || 0) + Number(p.amount));
      }
    });

    return Array.from(map.entries())
      .map(([month, total]) => ({ month, total }))
      .sort((a, b) => a.month.localeCompare(b.month));
  }, [payments]);

  // Generic CSV exporter helper
  const exportTableToCsv = (filename: string, headers: string[], rows: any[][]) => {
    const csvContent =
      'data:text/csv;charset=utf-8,' +
      [headers.join(','), ...rows.map((r) => r.map((cell) => `"${cell}"`).join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `${filename}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success(`Exported ${filename}.csv`);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Financial Audit & Receivables Reports
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Real-time aging distribution, customer credit risk rankings, and settlement audit logs
          </p>
        </div>
      </div>

      {/* Tabs */}
      <Tabs defaultValue="aging" className="w-full">
        <TabsList className="bg-slate-100 p-1 rounded-2xl flex flex-wrap h-auto gap-1">
          <TabsTrigger value="aging" className="text-xs rounded-xl py-1.5">
            Receivables Aging Report
          </TabsTrigger>
          <TabsTrigger value="customers" className="text-xs rounded-xl py-1.5">
            Customer-wise Risk & Balances
          </TabsTrigger>
          <TabsTrigger value="collections" className="text-xs rounded-xl py-1.5">
            Monthly Collection Summary
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Aging Report */}
        <TabsContent value="aging" className="pt-4 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block">Not Yet Due</span>
              <span className="text-base font-bold text-slate-900 block mt-1">
                {formatCurrency(agingSummary.current)}
              </span>
            </div>
            <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block">1–30 Days Overdue</span>
              <span className="text-base font-bold text-blue-600 block mt-1">
                {formatCurrency(agingSummary.b1to30)}
              </span>
            </div>
            <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block">31–60 Days Overdue</span>
              <span className="text-base font-bold text-amber-600 block mt-1">
                {formatCurrency(agingSummary.b31to60)}
              </span>
            </div>
            <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block">61–90 Days Overdue</span>
              <span className="text-base font-bold text-orange-600 block mt-1">
                {formatCurrency(agingSummary.b61to90)}
              </span>
            </div>
            <div className="p-3 bg-white border border-slate-200 rounded-xl shadow-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block">&gt; 90 Days (Critical)</span>
              <span className="text-base font-bold text-rose-600 block mt-1">
                {formatCurrency(agingSummary.b90plus)}
              </span>
            </div>
          </div>

          {agingSummary.missingDueDate > 0 && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-center justify-between">
              <span>
                <strong>Unscheduled / Missing Due Date:</strong> Invoices without a reliable due date are excluded from overdue buckets until reviewed.
              </span>
              <span className="font-bold font-mono">{formatCurrency(agingSummary.missingDueDate)}</span>
            </div>
          )}

          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="p-4 border-b border-slate-100 flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-sm font-bold text-slate-900">
                  Detailed Aging Receivables Ledger
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Active unsettled invoices mapped to aging brackets
                </CardDescription>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const sheets = buildExportSheets('receivables_aging', {
                      businessName: currentBusiness?.name || 'RecoverFlow',
                      customers,
                      invoices,
                      payments,
                      businessTimeZone,
                    });
                    exportSheetsToFile(sheets, 'Aging_Receivables_Report', 'xlsx');
                    toast.success('Aging report exported to Excel (.xlsx)');
                  }}
                  className="text-xs h-8"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 mr-1.5 text-emerald-600" /> Export Excel
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const headers = ['Invoice #', 'Customer', 'Invoice Date', 'Due Date', 'Total', 'Paid', 'Outstanding', 'Days Overdue', 'Aging Bracket'];
                    const rows = invoices
                      .filter((i) => i.status !== 'cancelled' && Number(i.total_amount) - Number(i.paid_amount) > 0)
                      .map((i) => {
                        const reliable = hasReliableDueDate(i);
                        const days = reliable ? getOverdueDays(i.due_date, businessTimeZone) : 0;
                        const bracket = !reliable ? (i.due_date_status === 'unknown' ? 'Unverified Due Date' : 'Missing Due Date') : days <= 0 ? 'Not Due' : days <= 30 ? '1-30 Days' : days <= 60 ? '31-60 Days' : days <= 90 ? '61-90 Days' : '90+ Days';
                        return [
                          i.invoice_number,
                          i.customer?.name || '',
                          i.invoice_date,
                          reliable ? i.due_date : i.due_date_status === 'unknown' ? 'Unverified' : 'Missing',
                          i.total_amount,
                          i.paid_amount,
                          Number(i.total_amount) - Number(i.paid_amount),
                          days,
                          bracket,
                        ];
                      });
                    exportTableToCsv('Aging_Receivables_Report', headers, rows);
                  }}
                  className="text-xs h-8"
                >
                  <Download className="w-3.5 h-3.5 mr-1.5" /> Export CSV
                </Button>
              </div>
            </CardHeader>

            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                    <tr>
                      <th className="py-2.5 px-4">Invoice #</th>
                      <th className="py-2.5 px-4">Customer</th>
                      <th className="py-2.5 px-4">Due Date</th>
                      <th className="py-2.5 px-4 text-right">Invoice Amount</th>
                      <th className="py-2.5 px-4 text-right">Outstanding</th>
                      <th className="py-2.5 px-4 text-right">Days Overdue</th>
                      <th className="py-2.5 px-4 text-center">Aging Bracket</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {invoices
                      .filter((i) => i.status !== 'cancelled' && Number(i.total_amount) - Number(i.paid_amount) > 0)
                      .map((inv) => {
                        const rem = Number(inv.total_amount) - Number(inv.paid_amount);
                        const reliable = hasReliableDueDate(inv);
                        const days = reliable ? getOverdueDays(inv.due_date, businessTimeZone) : 0;
                        return (
                          <tr key={inv.id} className="hover:bg-slate-50/70">
                            <td className="py-2.5 px-4 font-mono font-bold text-blue-600">
                              {inv.invoice_number}
                            </td>
                            <td className="py-2.5 px-4 font-medium text-slate-900">{inv.customer?.name}</td>
                            <td className="py-2.5 px-4 text-slate-600">
                              {reliable ? formatDate(inv.due_date) : (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800">
                                  {inv.due_date_status === 'unknown' ? 'Unverified' : 'Missing'}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-4 text-right">{formatCurrency(inv.total_amount)}</td>
                            <td className="py-2.5 px-4 text-right font-bold text-rose-600">
                              {formatCurrency(rem)}
                            </td>
                            <td className="py-2.5 px-4 text-right font-mono font-medium">
                              {!reliable ? '-' : days > 0 ? `${days}d` : '0d'}
                            </td>
                            <td className="py-2.5 px-4 text-center">
                              {!reliable ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-800">
                                  Missing Date
                                </span>
                              ) : days <= 0 ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] bg-slate-100 text-slate-700">
                                  Current
                                </span>
                              ) : days <= 30 ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-700">
                                  1–30d
                                </span>
                              ) : days <= 60 ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                                  31–60d
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                  {days > 90 ? '>90d Critical' : '61–90d'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: Customer-wise Risk */}
        <TabsContent value="customers" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="p-4 border-b border-slate-100 flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-sm font-bold text-slate-900">
                  Customer-wise Credit Balances & Exposure
                </CardTitle>
                <CardDescription className="text-xs text-slate-500">
                  Ledger audit of sales, payments received, and overdue concentrations
                </CardDescription>
              </div>

              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const headers = ['Customer Name', 'Company', 'Phone', 'Total Invoiced', 'Total Collected', 'Outstanding', 'Overdue'];
                  const rows = customerReceivables.map((r) => [
                    r.customer.name,
                    r.customer.company_name || '',
                    r.customer.phone,
                    r.totalInvoiced,
                    r.totalPaid,
                    r.outstanding,
                    r.overdue,
                  ]);
                  exportTableToCsv('Customer_Exposure_Report', headers, rows);
                }}
                className="text-xs h-8"
              >
                <Download className="w-3.5 h-3.5 mr-1.5" /> Export CSV
              </Button>
            </CardHeader>

            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-semibold text-slate-500">
                    <tr>
                      <th className="py-2.5 px-4">Customer</th>
                      <th className="py-2.5 px-4 text-right">Total Invoiced</th>
                      <th className="py-2.5 px-4 text-right">Collected (Credit)</th>
                      <th className="py-2.5 px-4 text-right">Outstanding</th>
                      <th className="py-2.5 px-4 text-right">Overdue</th>
                      <th className="py-2.5 px-4 text-center">Collection Ratio</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {customerReceivables.map((entry) => {
                      const ratio = entry.totalInvoiced > 0
                        ? Math.round((entry.totalPaid / entry.totalInvoiced) * 100)
                        : 0;

                      return (
                        <tr key={entry.customer.id} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-4">
                            <span className="font-semibold text-slate-900 block">{entry.customer.name}</span>
                            <span className="text-[10px] text-slate-400 block font-mono">{entry.customer.phone}</span>
                          </td>
                          <td className="py-2.5 px-4 text-right text-slate-700">{formatCurrency(entry.totalInvoiced)}</td>
                          <td className="py-2.5 px-4 text-right text-emerald-600 font-medium">{formatCurrency(entry.totalPaid)}</td>
                          <td className="py-2.5 px-4 text-right font-bold text-slate-900">{formatCurrency(entry.outstanding)}</td>
                          <td className="py-2.5 px-4 text-right font-bold text-rose-600">
                            {entry.overdue > 0 ? formatCurrency(entry.overdue) : '-'}
                          </td>
                          <td className="py-2.5 px-4 text-center">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              ratio >= 80 ? 'bg-emerald-100 text-emerald-800' : ratio >= 50 ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800'
                            }`}>
                              {ratio}%
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: Monthly Collections */}
        <TabsContent value="collections" className="pt-4">
          <Card className="bg-white border-slate-200 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="p-4 border-b border-slate-100">
              <CardTitle className="text-sm font-bold text-slate-900">
                Monthly Inflow Breakdown
              </CardTitle>
              <CardDescription className="text-xs text-slate-500">
                Total cash and bank collections received per calendar month
              </CardDescription>
            </CardHeader>
            <CardContent className="p-4">
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monthlyCollections} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
                    <XAxis dataKey="month" tick={{ fontSize: 11, fill: '#64748B' }} />
                    <YAxis
                      tick={{ fontSize: 10, fill: '#64748B' }}
                      tickFormatter={(val) => `₹${(val / 1000).toFixed(0)}k`}
                    />
                    <Tooltip
                      formatter={(val: number) => [formatCurrency(val), 'Collected']}
                      contentStyle={{ borderRadius: 10, border: '1px solid #E2E8F0', fontSize: 12 }}
                    />
                    <Bar dataKey="total" fill="#10B981" radius={[6, 6, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
};
