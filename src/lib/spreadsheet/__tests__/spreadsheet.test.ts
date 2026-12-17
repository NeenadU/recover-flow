import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  parseCsvText,
  parseExcelBuffer,
  parseIndianCurrency,
  parseIndianDate,
  normalizePhoneForMatch,
} from '../parsers.ts';
import { autoMapColumns } from '../mappers.ts';
import { validateImportRows } from '../validator.ts';
import { buildExportSheets, buildWorkbookFromSheets } from '../exporter.ts';

test('parseIndianDate handles DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY, ISO, and Excel serials', () => {
  assert.equal(parseIndianDate('14/12/2026'), '2026-12-14');
  assert.equal(parseIndianDate('14-12-2026'), '2026-12-14');
  assert.equal(parseIndianDate('2026-12-14'), '2026-12-14');
  assert.equal(parseIndianDate('14-Dec-2026'), '2026-12-14');
  // Excel serial 46370 => 2026-12-14
  const serial = Math.round(
    (Date.UTC(2026, 11, 14) - Date.UTC(1899, 11, 30)) / (24 * 60 * 60 * 1000)
  );
  assert.equal(parseIndianDate(serial), '2026-12-14');
  assert.equal(parseIndianDate('31/02/2026'), null);
  assert.equal(parseIndianDate('not-a-date'), null);
});

test('parseIndianCurrency parses INR formatting, negatives, and Dr/Cr', () => {
  assert.deepEqual(parseIndianCurrency('₹1,25,000.50'), {
    amount: 125000.5,
    direction: undefined,
    isNegative: false,
  });
  assert.deepEqual(parseIndianCurrency('35,000 Dr'), {
    amount: 35000,
    direction: 'debit',
    isNegative: false,
  });
  assert.deepEqual(parseIndianCurrency('5,000 Cr'), {
    amount: 5000,
    direction: 'credit',
    isNegative: false,
  });
  assert.deepEqual(parseIndianCurrency('(1,200)'), {
    amount: 1200,
    direction: 'credit',
    isNegative: true,
  });
});

test('parseExcelBuffer handles multi-worksheet workbooks, Tally title rows, and leading zeros', () => {
  const wb = XLSX.utils.book_new();
  const sheet1 = XLSX.utils.aoa_to_sheet([
    ['UttarwarTraders - Sundry Debtors'],
    [''],
    ['Party Name', 'Mobile', 'GSTIN', 'Opening Balance'],
    ['Aditya', '09820123456', '27AABCA1111B1Z2', '₹30,680'],
    ['', '', '', ''],
    ['Grand Total', '', '', '₹30,680'],
  ]);
  const sheet2 = XLSX.utils.json_to_sheet([
    { 'Voucher No': 'INV-1006', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Amount: 30680 },
  ]);
  XLSX.utils.book_append_sheet(wb, sheet1, 'Customers');
  XLSX.utils.book_append_sheet(wb, sheet2, 'Sales');

  const ab = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const parsed = parseExcelBuffer(ab, 'tally_export.xlsx', 'xlsx');

  assert.deepEqual(parsed.sheetNames, ['Customers', 'Sales']);
  assert.equal(parsed.sheets.Customers.detectedTallyHeader, true);
  assert.equal(parsed.sheets.Customers.rows.length, 1);
  assert.equal(parsed.sheets.Customers.rows[0].Mobile, '09820123456');
  assert.equal(normalizePhoneForMatch('09820123456'), '9820123456');
  assert.equal(parsed.sheets.Sales.rows.length, 1);
});

test('parseCsvText handles quoted commas and newlines cleanly', () => {
  const csv = 'Name,Phone,Address\n"Sharma, Rajesh",9820123456,"Shop 4, APMC\nNavi Mumbai"\n';
  const parsed = parseCsvText(csv, 'customers.csv');
  assert.equal(parsed.sheets['CSV Data'].rows.length, 1);
  assert.equal(parsed.sheets['CSV Data'].rows[0].Name, 'Sharma, Rajesh');
});

test('autoMapColumns and validateImportRows validate customers, invoices, payments, opening & outstanding balances', () => {
  const existingCustomers = [
    {
      id: 'cust-1',
      business_id: 'biz-1',
      name: 'Aditya',
      company_name: 'Uttarwar',
      phone: '9820123456',
      email: null,
      billing_address: null,
      gstin: '27AABCA1111B1Z2',
      credit_limit: 100000,
      payment_terms_days: 30,
      notes: null,
      is_active: true,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ];
  const existingInvoices = [
    {
      id: 'inv-1',
      business_id: 'biz-1',
      customer_id: 'cust-1',
      invoice_number: 'INV-1006',
      invoice_date: '2026-12-14',
      due_date: '2027-01-13',
      description: 'Goods',
      subtotal: 30680,
      discount: 0,
      tax_amount: 0,
      total_amount: 30680,
      paid_amount: 0,
      status: 'unpaid' as const,
      notes: null,
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
    },
  ];

  // Customers validation
  const custMap = autoMapColumns(['Party Name', 'Mobile', 'GSTIN'], 'customers');
  const custRes = validateImportRows(
    [
      { 'Party Name': 'Aditya', Mobile: '9820123456', GSTIN: '27AABCA1111B1Z2' }, // duplicate
      { 'Party Name': 'New Buyer', Mobile: '9811122233', GSTIN: 'BADGSTIN' }, // invalid GSTIN
      { 'Party Name': 'Valid Buyer', Mobile: '9811122244', GSTIN: '' }, // valid
    ],
    'customers',
    custMap,
    { existingCustomers, existingInvoices, existingPayments: [], existingOpeningBalances: [] }
  );
  assert.equal(custRes.duplicateCount, 1);
  assert.equal(custRes.invalidCount, 1);
  assert.equal(custRes.validCount, 1);

  // Invoices validation (duplicate + valid + missing customer)
  const invMap = autoMapColumns(['Voucher No', 'Party Name', 'Date', 'Due Date', 'Amount'], 'invoices');
  const invRes = validateImportRows(
    [
      { 'Voucher No': 'INV-1006', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Amount: '30,680' },
      { 'Voucher No': 'INV-1007', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Amount: '29,500' },
      { 'Voucher No': 'INV-9999', 'Party Name': 'Unknown Co', Date: '14/12/2026', 'Due Date': '13/01/2027', Amount: '5,000' },
    ],
    'invoices',
    invMap,
    { existingCustomers, existingInvoices, existingPayments: [], existingOpeningBalances: [] }
  );
  assert.equal(invRes.duplicateCount, 1);
  assert.equal(invRes.validCount, 1);
  assert.equal(invRes.invalidCount, 1);

  // Payments validation (partial payment + unallocated receipt + overpayment rejected)
  const payMap = autoMapColumns(['Party Name', 'Invoice No', 'Receipt Date', 'Amount Received', 'Mode'], 'payments');
  const payRes = validateImportRows(
    [
      { 'Party Name': 'Aditya', 'Invoice No': 'INV-1006', 'Receipt Date': '20/12/2026', 'Amount Received': '10,000', Mode: 'UPI' },
      { 'Party Name': 'Aditya', 'Invoice No': '', 'Receipt Date': '21/12/2026', 'Amount Received': '5,000', Mode: 'NEFT' },
      { 'Party Name': 'Aditya', 'Invoice No': 'INV-1006', 'Receipt Date': '22/12/2026', 'Amount Received': '99,000', Mode: 'Cash' },
    ],
    'payments',
    payMap,
    { existingCustomers, existingInvoices, existingPayments: [], existingOpeningBalances: [] }
  );
  assert.equal(payRes.validCount, 2);
  assert.equal(payRes.invalidCount, 1);
  assert.equal((payRes.rows[1].normalized as Record<string, unknown>).is_unallocated, true);

  // Opening balance validation
  const opMap = autoMapColumns(['Party Name', 'Opening Balance', 'Effective Date'], 'opening_balances');
  const opRes = validateImportRows(
    [{ 'Party Name': 'Aditya', 'Opening Balance': '15,000 Cr', 'Effective Date': '01/04/2026' }],
    'opening_balances',
    opMap,
    { existingCustomers, existingInvoices, existingPayments: [], existingOpeningBalances: [] }
  );
  assert.equal(opRes.validCount, 1);
  assert.equal((opRes.rows[0].normalized as Record<string, unknown>).direction, 'credit');
});

test('buildExportSheets and buildWorkbookFromSheets generate valid Excel workbooks', () => {
  const sheets = buildExportSheets('customer_ledgers', {
    businessName: 'UttarwarTraders',
    customers: [
      {
        id: 'cust-1',
        business_id: 'biz-1',
        name: 'Aditya',
        company_name: 'Uttarwar',
        phone: '9820123456',
        email: null,
        billing_address: null,
        gstin: null,
        credit_limit: 100000,
        payment_terms_days: 30,
        notes: null,
        is_active: true,
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      },
    ],
    invoices: [
      {
        id: 'inv-1',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        invoice_number: 'INV-1006',
        invoice_date: '2026-12-14',
        due_date: '2027-01-13',
        description: 'Goods',
        subtotal: 30680,
        discount: 0,
        tax_amount: 0,
        total_amount: 30680,
        paid_amount: 10000,
        status: 'partially_paid',
        notes: null,
        created_at: '2026-12-14',
        updated_at: '2026-12-14',
      },
    ],
    payments: [
      {
        id: 'pay-1',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        invoice_id: 'inv-1',
        amount: 10000,
        payment_date: '2026-12-20',
        payment_method: 'UPI',
        transaction_reference: 'UPI/123456',
        notes: null,
        created_at: '2026-12-20',
      },
    ],
    openingBalances: [],
  });

  assert.equal(sheets.length, 2);
  const wb = buildWorkbookFromSheets(sheets);
  assert.deepEqual(wb.SheetNames, ['Ledger Summary', 'Ledger Transactions']);

  // Round-trip write & re-parse check for Excel compatibility
  const outBuf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  const reparsed = parseExcelBuffer(outBuf, 'roundtrip.xlsx', 'xlsx');
  assert.deepEqual(reparsed.sheetNames, ['Ledger Summary', 'Ledger Transactions']);
  assert.equal(reparsed.sheets['Ledger Summary'].rows[0]['Closing Balance'], 20680);
});

test('regression: cumulative partial payments against same invoice within one file catch overpayment', () => {
  const existingCustomers = [
    {
      id: 'cust-1',
      business_id: 'biz-1',
      name: 'Aditya',
      company_name: 'Uttarwar',
      phone: '9820123456',
      email: null,
      billing_address: null,
      gstin: null,
      credit_limit: 0,
      payment_terms_days: 30,
      notes: null,
      is_active: true,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ];
  const existingInvoices = [
    {
      id: 'inv-1',
      business_id: 'biz-1',
      customer_id: 'cust-1',
      invoice_number: 'INV-1006',
      invoice_date: '2026-12-14',
      due_date: '2027-01-13',
      description: 'Goods',
      subtotal: 30680,
      discount: 0,
      tax_amount: 0,
      total_amount: 30680,
      paid_amount: 0,
      status: 'unpaid' as const,
      notes: null,
      created_at: '2026-12-14',
      updated_at: '2026-12-14',
    },
  ];

  const payMap = autoMapColumns(['Party Name', 'Invoice No', 'Receipt Date', 'Amount Received'], 'payments');
  const res = validateImportRows(
    [
      { 'Party Name': 'Aditya', 'Invoice No': 'INV-1006', 'Receipt Date': '20/12/2026', 'Amount Received': '15000' },
      { 'Party Name': 'Aditya', 'Invoice No': 'INV-1006', 'Receipt Date': '21/12/2026', 'Amount Received': '15680' },
      { 'Party Name': 'Aditya', 'Invoice No': 'INV-1006', 'Receipt Date': '22/12/2026', 'Amount Received': '500' },
    ],
    'payments',
    payMap,
    { existingCustomers, existingInvoices, existingPayments: [], existingOpeningBalances: [] }
  );

  assert.equal(res.validCount, 2);
  assert.equal(res.invalidCount, 1);
  assert.match(res.rows[2].errors[0], /exceeds remaining balance \(0\)/);
});

test('regression: large 2000-row customer spreadsheet parses and validates cleanly', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    'Customer Name': `Buyer ${i + 1}`,
    Phone: `98${String(10000000 + i).padStart(8, '0')}`,
    'Credit Limit': 50000,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Buyers');
  const ab = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

  const parsed = parseExcelBuffer(ab, 'large.xlsx', 'xlsx');
  assert.equal(parsed.sheets.Buyers.rows.length, 2000);
  const map = autoMapColumns(parsed.sheets.Buyers.headers, 'customers');
  const summary = validateImportRows(parsed.sheets.Buyers.rows, 'customers', map, {
    existingCustomers: [],
    existingInvoices: [],
    existingPayments: [],
    existingOpeningBalances: [],
  });
  assert.equal(summary.validCount, 2000);
  assert.equal(summary.invalidCount, 0);
});

test('regression: invoice import validation rejects financial mismatches, discount > subtotal, and tax > total + discount', () => {
  const existingCustomers = [
    {
      id: 'cust-1',
      business_id: 'biz-1',
      name: 'Aditya',
      company_name: 'Uttarwar',
      phone: '9820123456',
      email: null,
      billing_address: null,
      gstin: '27AABCA1111B1Z2',
      credit_limit: 0,
      payment_terms_days: 30,
      notes: null,
      is_active: true,
      created_at: '2026-01-01',
      updated_at: '2026-01-01',
    },
  ];

  const invMap = autoMapColumns(
    ['Voucher No', 'Party Name', 'Date', 'Due Date', 'Subtotal', 'Discount', 'Tax Amount', 'Amount'],
    'invoices'
  );
  const res = validateImportRows(
    [
      // Valid: 10000 - 1000 + 1800 = 10800
      { 'Voucher No': 'INV-2001', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Subtotal: 10000, Discount: 1000, 'Tax Amount': 1800, Amount: 10800 },
      // Mismatch: 10000 - 1000 + 1800 = 10800 != 12000
      { 'Voucher No': 'INV-2002', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Subtotal: 10000, Discount: 1000, 'Tax Amount': 1800, Amount: 12000 },
      // Discount > Subtotal: 12000 > 10000
      { 'Voucher No': 'INV-2003', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Subtotal: 10000, Discount: 12000, 'Tax Amount': 1800, Amount: 1800 },
      // Implicit subtotal negative: tax (5000) > total (2000) + discount (0)
      { 'Voucher No': 'INV-2004', 'Party Name': 'Aditya', Date: '14/12/2026', 'Due Date': '13/01/2027', Subtotal: '', Discount: 0, 'Tax Amount': 5000, Amount: 2000 },
    ],
    'invoices',
    invMap,
    { existingCustomers, existingInvoices: [], existingPayments: [], existingOpeningBalances: [] }
  );

  assert.equal(res.validCount, 1);
  assert.equal(res.invalidCount, 3);
  assert.match(res.rows[1].errors[0], /financial mismatch/i);
  assert.match(res.rows[2].errors.join(' '), /cannot exceed Subtotal/i);
  assert.match(res.rows[3].errors[0], /Tax Amount cannot exceed Total Amount plus Discount/i);
});
