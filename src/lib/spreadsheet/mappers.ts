import { ImportType } from '../../types/database';

export type SupportedImportType = Exclude<ImportType, 'tally_sync'>;

export interface FieldDefinition {
  key: string;
  label: string;
  required: boolean;
  dataType: 'string' | 'phone' | 'email' | 'gstin' | 'date' | 'currency' | 'integer' | 'direction' | 'method';
  description: string;
  aliases: string[];
}

export const IMPORT_FIELD_DEFINITIONS: Record<SupportedImportType, FieldDefinition[]> = {
  customers: [
    {
      key: 'name',
      label: 'Customer / Party Name',
      required: true,
      dataType: 'string',
      description: 'Primary contact or party ledger name',
      aliases: ['customer name', 'party name', 'ledger name', 'name', 'buyer', 'client', 'account name', 'sundry debtor'],
    },
    {
      key: 'company_name',
      label: 'Company / Firm Name',
      required: false,
      dataType: 'string',
      description: 'Business or firm trade name',
      aliases: ['company name', 'firm name', 'company', 'firm', 'trade name', 'business name', 'organization'],
    },
    {
      key: 'phone',
      label: 'Phone / Mobile',
      required: true,
      dataType: 'phone',
      description: '10-digit mobile or contact number',
      aliases: ['phone', 'mobile', 'mobile no', 'phone number', 'contact', 'contact no', 'whatsapp', 'telephone', 'tel'],
    },
    {
      key: 'email',
      label: 'Email',
      required: false,
      dataType: 'email',
      description: 'Customer email address',
      aliases: ['email', 'email id', 'e-mail', 'mail'],
    },
    {
      key: 'billing_address',
      label: 'Billing Address',
      required: false,
      dataType: 'string',
      description: 'Full billing address',
      aliases: ['billing address', 'address', 'city', 'state', 'location'],
    },
    {
      key: 'gstin',
      label: 'GSTIN',
      required: false,
      dataType: 'gstin',
      description: '15-character GSTIN/UIN',
      aliases: ['gstin', 'gst no', 'gst number', 'gstin/uin', 'gst'],
    },
    {
      key: 'credit_limit',
      label: 'Credit Limit (INR)',
      required: false,
      dataType: 'currency',
      description: 'Maximum allowed credit amount',
      aliases: ['credit limit', 'limit', 'credit cap'],
    },
    {
      key: 'payment_terms_days',
      label: 'Payment Terms (Days)',
      required: false,
      dataType: 'integer',
      description: 'Credit period in days (default 30)',
      aliases: ['payment terms', 'credit days', 'credit period', 'terms', 'due days'],
    },
    {
      key: 'notes',
      label: 'Notes',
      required: false,
      dataType: 'string',
      description: 'Additional remarks or Tally ledger group',
      aliases: ['notes', 'remarks', 'group', 'parent group', 'ledger group'],
    },
    {
      key: 'external_id',
      label: 'External / Tally ID',
      required: false,
      dataType: 'string',
      description: 'Optional external GUID or ledger code',
      aliases: ['external id', 'tally id', 'guid', 'ledger id', 'code'],
    },
  ],

  invoices: [
    {
      key: 'invoice_number',
      label: 'Invoice / Voucher Number',
      required: true,
      dataType: 'string',
      description: 'Unique bill or Tally voucher number',
      aliases: ['invoice number', 'invoice no', 'inv no', 'bill no', 'voucher no', 'vch no', 'vch no.', 'ref no', 'bill number'],
    },
    {
      key: 'customer_name',
      label: 'Customer / Party Name',
      required: false,
      dataType: 'string',
      description: 'Matched against existing customer name/company',
      aliases: ['customer name', 'party name', 'particulars', 'ledger name', 'customer', 'buyer', 'client'],
    },
    {
      key: 'customer_phone',
      label: 'Customer Phone',
      required: false,
      dataType: 'phone',
      description: 'Matched against normalized customer phone',
      aliases: ['customer phone', 'phone', 'mobile', 'contact', 'party phone', 'mobile no'],
    },
    {
      key: 'customer_gstin',
      label: 'Customer GSTIN',
      required: false,
      dataType: 'gstin',
      description: 'Matched against existing customer GSTIN',
      aliases: ['customer gstin', 'gstin', 'gst no', 'gstin/uin', 'party gstin'],
    },
    {
      key: 'invoice_date',
      label: 'Invoice Date',
      required: true,
      dataType: 'date',
      description: 'Bill / Voucher date (DD/MM/YYYY or YYYY-MM-DD)',
      aliases: ['invoice date', 'bill date', 'date', 'vch date', 'voucher date'],
    },
    {
      key: 'due_date',
      label: 'Due Date',
      required: false,
      dataType: 'date',
      description: 'Payment due date (falls back to customer terms if blank)',
      aliases: ['due date', 'payment due date', 'due on', 'maturity date'],
    },
    {
      key: 'total_amount',
      label: 'Total Amount (INR)',
      required: true,
      dataType: 'currency',
      description: 'Grand invoice total including GST',
      aliases: ['total amount', 'invoice amount', 'bill amount', 'grand total', 'amount', 'total', 'gross total', 'debit'],
    },
    {
      key: 'subtotal',
      label: 'Subtotal (Excl. Tax)',
      required: false,
      dataType: 'currency',
      description: 'Taxable value before GST/discount',
      aliases: ['subtotal', 'taxable value', 'taxable amount', 'net amount', 'basic amount'],
    },
    {
      key: 'discount',
      label: 'Discount',
      required: false,
      dataType: 'currency',
      description: 'Invoice discount amount',
      aliases: ['discount', 'disc'],
    },
    {
      key: 'tax_amount',
      label: 'GST / Tax Amount',
      required: false,
      dataType: 'currency',
      description: 'Total GST / Tax amount',
      aliases: ['tax amount', 'gst amount', 'gst', 'tax', 'cgst+sgst', 'igst'],
    },
    {
      key: 'description',
      label: 'Description / Narration',
      required: false,
      dataType: 'string',
      description: 'Item description or Tally narration',
      aliases: ['description', 'narration', 'particular', 'item', 'goods', 'summary'],
    },
    {
      key: 'notes',
      label: 'Notes',
      required: false,
      dataType: 'string',
      description: 'Internal invoice notes',
      aliases: ['notes', 'remarks', 'reference'],
    },
    {
      key: 'external_id',
      label: 'External / Voucher ID',
      required: false,
      dataType: 'string',
      description: 'Optional Tally GUID or Master ID',
      aliases: ['external id', 'voucher id', 'guid', 'master id'],
    },
  ],

  payments: [
    {
      key: 'customer_name',
      label: 'Customer / Party Name',
      required: false,
      dataType: 'string',
      description: 'Matched against existing customer name',
      aliases: ['customer name', 'party name', 'particulars', 'ledger name', 'customer', 'received from'],
    },
    {
      key: 'customer_phone',
      label: 'Customer Phone',
      required: false,
      dataType: 'phone',
      description: 'Matched against normalized customer phone',
      aliases: ['customer phone', 'phone', 'mobile', 'contact'],
    },
    {
      key: 'customer_gstin',
      label: 'Customer GSTIN',
      required: false,
      dataType: 'gstin',
      description: 'Matched against customer GSTIN',
      aliases: ['customer gstin', 'gstin', 'gst no'],
    },
    {
      key: 'invoice_number',
      label: 'Invoice / Bill Reference',
      required: false,
      dataType: 'string',
      description: 'Optional bill reference; blank creates an unallocated receipt',
      aliases: ['invoice number', 'invoice no', 'invoice #', 'bill ref', 'bill reference', 'against ref', 'ref no', 'invoice'],
    },
    {
      key: 'payment_date',
      label: 'Payment / Receipt Date',
      required: true,
      dataType: 'date',
      description: 'Date payment was received',
      aliases: ['payment date', 'receipt date', 'date', 'vch date', 'received date'],
    },
    {
      key: 'amount',
      label: 'Payment Amount (INR)',
      required: true,
      dataType: 'currency',
      description: 'Amount received',
      aliases: ['payment amount', 'amount received', 'receipt', 'paid amount', 'received', 'credit', 'amount'],
    },
    {
      key: 'payment_method',
      label: 'Payment Method',
      required: false,
      dataType: 'method',
      description: 'UPI, Bank Transfer, Cash, Cheque, or Other',
      aliases: ['payment method', 'method', 'mode', 'payment mode', 'instrument'],
    },
    {
      key: 'transaction_reference',
      label: 'UTR / Voucher / Reference',
      required: false,
      dataType: 'string',
      description: 'UTR, Cheque No, or Tally Receipt Voucher No',
      aliases: ['transaction reference', 'utr', 'utr / ref', 'reference', 'cheque no', 'voucher no', 'vch no', 'receipt no'],
    },
    {
      key: 'notes',
      label: 'Notes / Narration',
      required: false,
      dataType: 'string',
      description: 'Payment remarks',
      aliases: ['notes', 'narration', 'remarks'],
    },
    {
      key: 'external_id',
      label: 'External / Voucher ID',
      required: false,
      dataType: 'string',
      description: 'Optional Tally Receipt GUID',
      aliases: ['external id', 'voucher id', 'guid'],
    },
  ],

  opening_balances: [
    {
      key: 'customer_name',
      label: 'Customer / Party Name',
      required: false,
      dataType: 'string',
      description: 'Customer or Tally Ledger name',
      aliases: ['customer name', 'party name', 'ledger name', 'name', 'customer', 'particulars'],
    },
    {
      key: 'customer_phone',
      label: 'Customer Phone',
      required: false,
      dataType: 'phone',
      description: 'Customer mobile for matching',
      aliases: ['customer phone', 'phone', 'mobile'],
    },
    {
      key: 'customer_gstin',
      label: 'Customer GSTIN',
      required: false,
      dataType: 'gstin',
      description: 'Customer GSTIN for matching',
      aliases: ['customer gstin', 'gstin', 'gst no'],
    },
    {
      key: 'amount',
      label: 'Opening Balance Amount',
      required: true,
      dataType: 'currency',
      description: 'Opening balance amount (handles Dr/Cr suffix)',
      aliases: ['opening balance', 'opening', 'op balance', 'amount', 'balance'],
    },
    {
      key: 'direction',
      label: 'Debit / Credit (Dr / Cr)',
      required: false,
      dataType: 'direction',
      description: 'debit (receivable) or credit (advance); auto-detected from Dr/Cr if omitted',
      aliases: ['direction', 'dr/cr', 'type', 'balance type', 'dc'],
    },
    {
      key: 'effective_date',
      label: 'Effective Date (FY Start)',
      required: true,
      dataType: 'date',
      description: 'Date the opening balance takes effect',
      aliases: ['effective date', 'as of date', 'date', 'fy start', 'opening date'],
    },
    {
      key: 'description',
      label: 'Description',
      required: false,
      dataType: 'string',
      description: 'Opening balance remarks',
      aliases: ['description', 'notes', 'remarks', 'narration'],
    },
  ],

  outstanding_balances: [
    {
      key: 'customer_name',
      label: 'Customer / Party Name',
      required: false,
      dataType: 'string',
      description: 'Customer or Tally Ledger name',
      aliases: ['customer name', 'party name', 'ledger name', 'name', 'customer', 'particulars'],
    },
    {
      key: 'customer_phone',
      label: 'Customer Phone',
      required: false,
      dataType: 'phone',
      description: 'Customer mobile for matching',
      aliases: ['customer phone', 'phone', 'mobile'],
    },
    {
      key: 'customer_gstin',
      label: 'Customer GSTIN',
      required: false,
      dataType: 'gstin',
      description: 'Customer GSTIN for matching',
      aliases: ['customer gstin', 'gstin', 'gst no'],
    },
    {
      key: 'outstanding_amount',
      label: 'Closing / Outstanding Balance',
      required: true,
      dataType: 'currency',
      description: 'Unreconciled customer-level closing balance',
      aliases: ['outstanding balance', 'closing balance', 'pending amount', 'balance', 'outstanding', 'net balance', 'amount'],
    },
    {
      key: 'as_of_date',
      label: 'As-Of Date',
      required: false,
      dataType: 'date',
      description: 'Statement cut-off date',
      aliases: ['as of date', 'date', 'statement date', 'as on'],
    },
  ],
};

function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Automatically map spreadsheet column headers to RecoverFlow fields.
 * Uses exact alias match first, then substring/fuzzy match without double-assigning columns.
 */
export function autoMapColumns(
  headers: string[],
  importType: SupportedImportType
): Record<string, string> {
  const fields = IMPORT_FIELD_DEFINITIONS[importType];
  const mapping: Record<string, string> = {};
  const usedHeaders = new Set<string>();

  const normalizedHeaders = headers.map((h) => ({
    raw: h,
    norm: normalizeHeader(h),
  }));

  // Pass 1: exact alias matches (or normalized field key match)
  for (const field of fields) {
    const keyNorm = normalizeHeader(field.key);
    for (const alias of [keyNorm, ...field.aliases]) {
      const match = normalizedHeaders.find(
        (h) => !usedHeaders.has(h.raw) && h.norm === alias
      );
      if (match) {
        mapping[field.key] = match.raw;
        usedHeaders.add(match.raw);
        break;
      }
    }
  }

  // Pass 2: partial/contains alias match for any unmapped fields
  for (const field of fields) {
    if (mapping[field.key]) continue;
    for (const alias of field.aliases) {
      if (alias.length < 3) continue;
      const match = normalizedHeaders.find(
        (h) => !usedHeaders.has(h.raw) && (h.norm.includes(alias) || alias.includes(h.norm))
      );
      if (match) {
        mapping[field.key] = match.raw;
        usedHeaders.add(match.raw);
        break;
      }
    }
  }

  return mapping;
}
