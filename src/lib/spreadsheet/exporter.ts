import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { format } from 'date-fns';
import { Customer, CustomerOpeningBalance, Invoice, Payment } from '../../types/database';
import { formatDate, getAgingBucket, getBusinessLocalDateStr, getInvoiceOverdueDays, getOverdueDays, hasReliableDueDate, isInvoiceOverdue } from '../formatters';

export type ExportFormat = 'xlsx' | 'csv';
export type ExportCategory =
  | 'customers'
  | 'invoices'
  | 'payments'
  | 'customer_ledgers'
  | 'outstanding_balances'
  | 'overdue_invoices'
  | 'receivables_aging'
  | 'collection_reports';

export interface ExportDataInput {
  businessName: string;
  customers: Customer[];
  invoices: Invoice[];
  payments: Payment[];
  openingBalances?: CustomerOpeningBalance[];
  businessTimeZone?: string;
}

export interface SheetSpec {
  name: string;
  rows: Record<string, unknown>[];
  currencyColumns?: string[];
}

function triggerFileDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function autoFitColumns(rows: Record<string, unknown>[]): XLSX.ColInfo[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]);
  return headers.map((h) => {
    let maxLen = h.length;
    for (const r of rows.slice(0, 200)) {
      const val = r[h];
      const str = val === null || val === undefined ? '' : String(val);
      if (str.length > maxLen) maxLen = str.length;
    }
    return { wch: Math.min(Math.max(maxLen + 3, 12), 42) };
  });
}

function applyCurrencyNumberFormat(ws: XLSX.WorkSheet, rows: Record<string, unknown>[], currencyCols: string[]) {
  if (rows.length === 0 || currencyCols.length === 0) return;
  const headers = Object.keys(rows[0]);
  const colIndices = currencyCols
    .map((c) => headers.indexOf(c))
    .filter((i) => i >= 0);

  for (let r = 1; r <= rows.length; r++) {
    for (const c of colIndices) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr] as XLSX.CellObject | undefined;
      if (cell && cell.t === 'n') {
        cell.z = '₹#,##0.00';
      }
    }
  }
}

export function buildWorkbookFromSheets(sheets: SheetSpec[]): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  sheets.forEach((spec) => {
    const safeRows = spec.rows.length > 0 ? spec.rows : [{ Info: 'No records available' }];
    const ws = XLSX.utils.json_to_sheet(safeRows);
    ws['!cols'] = autoFitColumns(safeRows);
    if (spec.currencyColumns && spec.rows.length > 0) {
      applyCurrencyNumberFormat(ws, safeRows, spec.currencyColumns);
    }
    const cleanSheetName = spec.name.replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Sheet1';
    XLSX.utils.book_append_sheet(wb, ws, cleanSheetName);
  });
  return wb;
}

export function exportSheetsToFile(
  sheets: SheetSpec[],
  baseFileName: string,
  fmt: ExportFormat
): void {
  const dateStamp = format(new Date(), 'yyyyMMdd');
  if (fmt === 'xlsx') {
    const wb = buildWorkbookFromSheets(sheets);
    const wbArray = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([wbArray], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    triggerFileDownload(blob, `${baseFileName}_${dateStamp}.xlsx`);
    return;
  }

  // CSV exports the primary sheet with RFC-4180 escaping via PapaParse
  const primary = sheets[0];
  const csv = Papa.unparse(primary?.rows || [], {
    quotes: true,
    newline: '\r\n',
  });
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  triggerFileDownload(blob, `${baseFileName}_${dateStamp}.csv`);
}

export function buildExportSheets(
  category: ExportCategory,
  data: ExportDataInput
): SheetSpec[] {
  const { customers, invoices, payments, openingBalances = [], businessTimeZone = 'Asia/Kolkata' } = data;
  const todayStr = getBusinessLocalDateStr(businessTimeZone);

  const customerMap = new Map<string, Customer>();
  customers.forEach((c) => customerMap.set(c.id, c));

  if (category === 'customers') {
    const rows = customers.map((c) => {
      const custInvs = invoices.filter((i) => i.customer_id === c.id && i.status !== 'cancelled');
      const totalInvoiced = custInvs.reduce((s, i) => s + Number(i.total_amount), 0);
      const totalPaid = custInvs.reduce((s, i) => s + Number(i.paid_amount), 0);
      const outstanding = Math.max(0, totalInvoiced - totalPaid);
      const overdue = custInvs
        .filter((i) => isInvoiceOverdue(i, businessTimeZone, todayStr))
        .reduce((s, i) => s + (Number(i.total_amount) - Number(i.paid_amount)), 0);

      return {
        'Customer Name': c.name,
        'Company / Firm': c.company_name || '',
        Phone: c.phone,
        Email: c.email || '',
        GSTIN: c.gstin || '',
        'Billing Address': c.billing_address || '',
        'Credit Limit': Number(c.credit_limit || 0),
        'Payment Terms (Days)': Number(c.payment_terms_days || 30),
        'Total Invoiced': totalInvoiced,
        'Total Paid': totalPaid,
        'Outstanding Balance': outstanding,
        'Overdue Amount': overdue,
        'Unreconciled Balance': Number(c.unreconciled_outstanding || 0),
        Source: c.source || 'manual',
      };
    });

    return [
      {
        name: 'Customers',
        rows,
        currencyColumns: ['Credit Limit', 'Total Invoiced', 'Total Paid', 'Outstanding Balance', 'Overdue Amount', 'Unreconciled Balance'],
      },
    ];
  }

  if (category === 'invoices') {
    const rows = invoices.map((i) => {
      const cust = i.customer || customerMap.get(i.customer_id);
      const remaining = Math.max(0, Number(i.total_amount) - Number(i.paid_amount));
      return {
        'Invoice Number': i.invoice_number,
        'Customer Name': cust?.name || '',
        'Customer Phone': cust?.phone || '',
        'Customer GSTIN': cust?.gstin || '',
        'Invoice Date': formatDate(i.invoice_date),
        'Due Date': i.due_date ? formatDate(i.due_date) : 'Missing',
        'Due Date Status': i.due_date_status || (i.due_date ? 'actual' : 'missing'),
        Subtotal: Number(i.subtotal || 0),
        Discount: Number(i.discount || 0),
        'Tax Amount': Number(i.tax_amount || 0),
        'Total Amount': Number(i.total_amount || 0),
        'Paid Amount': Number(i.paid_amount || 0),
        'Outstanding Balance': remaining,
        Status: i.status,
        Description: i.description || '',
        Source: i.source || 'manual',
      };
    });

    return [
      {
        name: 'Invoices',
        rows,
        currencyColumns: ['Subtotal', 'Discount', 'Tax Amount', 'Total Amount', 'Paid Amount', 'Outstanding Balance'],
      },
    ];
  }

  if (category === 'payments') {
    const rows = payments.map((p) => {
      const cust = p.customer || customerMap.get(p.customer_id);
      return {
        'Payment Date': formatDate(p.payment_date),
        'Customer Name': cust?.name || '',
        'Customer Phone': cust?.phone || '',
        'Invoice Number': p.invoice?.invoice_number || (Number(p.unallocated_amount || 0) > 0 ? 'Unallocated' : ''),
        'Amount Received': Number(p.amount || 0),
        'Unallocated Amount': Number(p.unallocated_amount || 0),
        'Payment Method': p.payment_method,
        'UTR / Reference': p.transaction_reference || '',
        Notes: p.notes || '',
        Source: p.source || 'manual',
      };
    });

    return [
      {
        name: 'Payments',
        rows,
        currencyColumns: ['Amount Received', 'Unallocated Amount'],
      },
    ];
  }

  if (category === 'customer_ledgers') {
    const summaryRows = customers.map((c) => {
      const op = openingBalances
        .filter((o) => o.customer_id === c.id)
        .reduce((s, o) => s + (o.direction === 'debit' ? Number(o.amount) : -Number(o.amount)), 0);
      const debits = invoices
        .filter((i) => i.customer_id === c.id && i.status !== 'cancelled')
        .reduce((s, i) => s + Number(i.total_amount), 0);
      const credits = payments
        .filter((p) => p.customer_id === c.id && !p.is_cancelled)
        .reduce((s, p) => s + Number(p.amount), 0);

      return {
        'Customer Name': c.name,
        Phone: c.phone,
        GSTIN: c.gstin || '',
        'Opening Balance': op,
        'Total Debits (Invoices)': debits,
        'Total Credits (Payments)': credits,
        'Closing Balance': op + debits - credits,
      };
    });

    const ledgerEntries: Record<string, unknown>[] = [];
    customers.forEach((c) => {
      const entries: Array<{ date: string; type: string; ref: string; desc: string; debit: number; credit: number }> = [];
      openingBalances
        .filter((o) => o.customer_id === c.id)
        .forEach((o) => {
          entries.push({
            date: o.effective_date,
            type: 'OPENING',
            ref: 'Opening Balance',
            desc: o.description || 'Brought forward',
            debit: o.direction === 'debit' ? Number(o.amount) : 0,
            credit: o.direction === 'credit' ? Number(o.amount) : 0,
          });
        });
      invoices
        .filter((i) => i.customer_id === c.id && i.status !== 'cancelled')
        .forEach((i) => {
          entries.push({
            date: i.invoice_date,
            type: 'INVOICE',
            ref: i.invoice_number,
            desc: i.description || 'Sales Invoice',
            debit: Number(i.total_amount),
            credit: 0,
          });
        });
      payments
        .filter((p) => p.customer_id === c.id && !p.is_cancelled)
        .forEach((p) => {
          entries.push({
            date: p.payment_date,
            type: 'RECEIPT',
            ref: p.transaction_reference || 'Payment',
            desc: `Via ${p.payment_method}`,
            debit: 0,
            credit: Number(p.amount),
          });
        });

      entries.sort((a, b) => a.date.localeCompare(b.date));
      let running = 0;
      entries.forEach((e) => {
        running += e.debit - e.credit;
        ledgerEntries.push({
          'Customer Name': c.name,
          Date: formatDate(e.date),
          Type: e.type,
          Reference: e.ref,
          Description: e.desc,
          Debit: e.debit,
          Credit: e.credit,
          'Running Balance': running,
        });
      });
    });

    return [
      {
        name: 'Ledger Summary',
        rows: summaryRows,
        currencyColumns: ['Opening Balance', 'Total Debits (Invoices)', 'Total Credits (Payments)', 'Closing Balance'],
      },
      {
        name: 'Ledger Transactions',
        rows: ledgerEntries,
        currencyColumns: ['Debit', 'Credit', 'Running Balance'],
      },
    ];
  }

  if (category === 'outstanding_balances') {
    const rows = customers
      .map((c) => {
        const custInvs = invoices.filter((i) => i.customer_id === c.id && i.status !== 'cancelled');
        const invoiceOutstanding = custInvs.reduce(
          (s, i) => s + Math.max(0, Number(i.total_amount) - Number(i.paid_amount)),
          0
        );
        const unreconciled = Number(c.unreconciled_outstanding || 0);
        return {
          'Customer Name': c.name,
          Phone: c.phone,
          GSTIN: c.gstin || '',
          'Open Invoices Count': custInvs.filter((i) => Number(i.total_amount) - Number(i.paid_amount) > 0).length,
          'Invoice-wise Outstanding': invoiceOutstanding,
          'Unreconciled Outstanding': unreconciled,
          'Total Outstanding': invoiceOutstanding + unreconciled,
        };
      })
      .filter((r) => r['Total Outstanding'] > 0);

    return [
      {
        name: 'Outstanding Balances',
        rows,
        currencyColumns: ['Invoice-wise Outstanding', 'Unreconciled Outstanding', 'Total Outstanding'],
      },
    ];
  }

  if (category === 'overdue_invoices') {
    const rows = invoices
      .filter((i) => isInvoiceOverdue(i, businessTimeZone, todayStr))
      .map((i) => {
        const cust = i.customer || customerMap.get(i.customer_id);
        const rem = Number(i.total_amount) - Number(i.paid_amount);
        return {
          'Invoice Number': i.invoice_number,
          'Customer Name': cust?.name || '',
          'Customer Phone': cust?.phone || '',
          'Invoice Date': formatDate(i.invoice_date),
          'Due Date': formatDate(i.due_date),
          'Days Overdue': getOverdueDays(i.due_date, businessTimeZone, todayStr),
          'Aging Bucket': getAgingBucket(i.due_date, businessTimeZone, todayStr),
          'Total Amount': Number(i.total_amount),
          'Paid Amount': Number(i.paid_amount),
          'Overdue Balance': rem,
        };
      });

    return [
      {
        name: 'Overdue Invoices',
        rows,
        currencyColumns: ['Total Amount', 'Paid Amount', 'Overdue Balance'],
      },
    ];
  }

  if (category === 'receivables_aging') {
    const rows = invoices
      .filter((i) => i.status !== 'cancelled' && Number(i.total_amount) - Number(i.paid_amount) > 0)
      .map((i) => {
        const cust = i.customer || customerMap.get(i.customer_id);
        const rem = Number(i.total_amount) - Number(i.paid_amount);
        const reliable = hasReliableDueDate(i);
        const bucket = reliable ? getAgingBucket(i.due_date, businessTimeZone, todayStr) : null;
        return {
          'Customer Name': cust?.name || '',
          Phone: cust?.phone || '',
          'Invoice Number': i.invoice_number,
          'Due Date': reliable ? formatDate(i.due_date) : i.due_date_status === 'unknown' ? 'Unverified' : 'Missing',
          'Days Past Due': reliable ? Math.max(0, getOverdueDays(i.due_date, businessTimeZone, todayStr)) : 0,
          Current: bucket === 'current' ? rem : 0,
          '1-30 Days': bucket === '1-30' ? rem : 0,
          '31-60 Days': bucket === '31-60' ? rem : 0,
          '61-90 Days': bucket === '61-90' ? rem : 0,
          '90+ Days': bucket === '90+' ? rem : 0,
          'Missing Due Date': !reliable ? rem : 0,
          'Total Pending': rem,
        };
      });

    return [
      {
        name: 'Receivables Aging',
        rows,
        currencyColumns: ['Current', '1-30 Days', '31-60 Days', '61-90 Days', '90+ Days', 'Missing Due Date', 'Total Pending'],
      },
    ];
  }

  // collection_reports
  const monthlyMap = new Map<string, { total: number; count: number; upi: number; bank: number; cash: number; cheque: number }>();
  payments
    .filter((p) => !p.is_cancelled)
    .forEach((p) => {
    const monthKey = (p.payment_date || '').slice(0, 7) || 'Unknown';
    const curr = monthlyMap.get(monthKey) || { total: 0, count: 0, upi: 0, bank: 0, cash: 0, cheque: 0 };
    const amt = Number(p.amount || 0);
    curr.total += amt;
    curr.count += 1;
    if (p.payment_method === 'UPI') curr.upi += amt;
    else if (p.payment_method === 'Bank Transfer') curr.bank += amt;
    else if (p.payment_method === 'Cash') curr.cash += amt;
    else if (p.payment_method === 'Cheque') curr.cheque += amt;
    monthlyMap.set(monthKey, curr);
  });

  const rows = Array.from(monthlyMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, stats]) => ({
      Month: month,
      'Receipts Count': stats.count,
      'Total Collected': stats.total,
      UPI: stats.upi,
      'Bank Transfer': stats.bank,
      Cash: stats.cash,
      Cheque: stats.cheque,
    }));

  return [
    {
      name: 'Monthly Collections',
      rows,
      currencyColumns: ['Total Collected', 'UPI', 'Bank Transfer', 'Cash', 'Cheque'],
    },
  ];
}
