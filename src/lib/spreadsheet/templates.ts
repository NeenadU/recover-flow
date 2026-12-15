import { IMPORT_FIELD_DEFINITIONS, SupportedImportType } from './mappers';
import { exportSheetsToFile, ExportFormat } from './exporter';

interface TemplateConfig {
  title: string;
  sampleRows: Record<string, unknown>[];
  currencyColumns?: string[];
}

const TEMPLATE_CONFIGS: Record<SupportedImportType, TemplateConfig> = {
  customers: {
    title: 'Customers Import Template',
    sampleRows: [
      {
        'Customer Name': 'Rajesh Sharma',
        'Company Name': 'Sharma Electricals',
        Phone: '9820123456',
        Email: 'rajesh@sharma.in',
        'Billing Address': 'APMC Market, Navi Mumbai',
        GSTIN: '27AABCS1429B1Z8',
        'Credit Limit': 200000,
        'Payment Terms': 30,
        Notes: 'Wholesale buyer',
      },
      {
        'Customer Name': 'Anita Patel',
        'Company Name': 'Patel Polymers',
        Phone: '9879123456',
        Email: 'anita@patelpoly.in',
        'Billing Address': 'GIDC Vatva, Ahmedabad',
        GSTIN: '24AAACP4920E1ZP',
        'Credit Limit': 150000,
        'Payment Terms': 45,
        Notes: 'Sundry Debtors',
      },
    ],
    currencyColumns: ['Credit Limit'],
  },

  invoices: {
    title: 'Invoices Import Template',
    sampleRows: [
      {
        'Invoice Number': 'INV-2001',
        'Customer Name': 'Rajesh Sharma',
        'Customer Phone': '9820123456',
        'Customer GSTIN': '27AABCS1429B1Z8',
        'Invoice Date': '14/12/2026',
        'Due Date': '13/01/2027',
        Subtotal: 38135.59,
        Discount: 0,
        'Tax Amount': 6864.41,
        'Total Amount': 45000,
        Description: 'Copper wire rolls shipment',
        Notes: 'Against PO #442',
      },
      {
        'Invoice Number': 'INV-2002',
        'Customer Name': 'Anita Patel',
        'Customer Phone': '9879123456',
        'Customer GSTIN': '24AAACP4920E1ZP',
        'Invoice Date': '15/12/2026',
        'Due Date': '29/01/2027',
        Subtotal: 69491.53,
        Discount: 0,
        'Tax Amount': 12508.47,
        'Total Amount': 82000,
        Description: 'HDPE packaging granules',
        Notes: '',
      },
    ],
    currencyColumns: ['Subtotal', 'Discount', 'Tax Amount', 'Total Amount'],
  },

  payments: {
    title: 'Payments / Receipts Import Template',
    sampleRows: [
      {
        'Customer Name': 'Rajesh Sharma',
        'Customer Phone': '9820123456',
        'Customer GSTIN': '27AABCS1429B1Z8',
        'Invoice Number': 'INV-2001',
        'Payment Date': '20/12/2026',
        'Payment Amount': 25000,
        'Payment Method': 'UPI',
        'Transaction Reference': 'UPI/635412980123',
        Notes: 'Partial payment received',
      },
      {
        'Customer Name': 'Anita Patel',
        'Customer Phone': '9879123456',
        'Customer GSTIN': '24AAACP4920E1ZP',
        'Invoice Number': '',
        'Payment Date': '22/12/2026',
        'Payment Amount': 10000,
        'Payment Method': 'Bank Transfer',
        'Transaction Reference': 'NEFT/HDFC9912301',
        Notes: 'On-account advance (unallocated)',
      },
    ],
    currencyColumns: ['Payment Amount'],
  },

  opening_balances: {
    title: 'Opening Balances Import Template',
    sampleRows: [
      {
        'Customer Name': 'Rajesh Sharma',
        'Customer Phone': '9820123456',
        'Customer GSTIN': '27AABCS1429B1Z8',
        'Opening Balance': 35000,
        'Dr/Cr': 'debit',
        'Effective Date': '01/04/2026',
        Description: 'FY 2026-27 Opening Receivable',
      },
      {
        'Customer Name': 'Anita Patel',
        'Customer Phone': '9879123456',
        'Customer GSTIN': '24AAACP4920E1ZP',
        'Opening Balance': 5000,
        'Dr/Cr': 'credit',
        'Effective Date': '01/04/2026',
        Description: 'Advance balance brought forward',
      },
    ],
    currencyColumns: ['Opening Balance'],
  },

  outstanding_balances: {
    title: 'Customer Outstanding Balances Template',
    sampleRows: [
      {
        'Customer Name': 'Rajesh Sharma',
        'Customer Phone': '9820123456',
        'Customer GSTIN': '27AABCS1429B1Z8',
        'Outstanding Balance': 75500,
        'As-Of Date': '14/12/2026',
      },
    ],
    currencyColumns: ['Outstanding Balance'],
  },
};

export function downloadImportTemplate(type: SupportedImportType, fmt: ExportFormat): void {
  const cfg = TEMPLATE_CONFIGS[type];
  const fields = IMPORT_FIELD_DEFINITIONS[type];

  const instructionRows = [
    {
      Field: cfg.title,
      Required: 'INFO',
      'Accepted Format / Notes':
        'Dates accept DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, DD-MMM-YYYY, or Excel date cells. Amounts accept INR numbers or ₹1,25,000.50.',
      'Common Aliases': '',
    },
    ...fields.map((f) => ({
      Field: f.label,
      Required: f.required ? 'Required' : 'Optional',
      'Accepted Format / Notes': f.description,
      'Common Aliases': f.aliases.slice(0, 5).join(', '),
    })),
  ];

  const sheets = [
    {
      name: 'Data',
      rows: cfg.sampleRows,
      currencyColumns: cfg.currencyColumns,
    },
    ...(fmt === 'xlsx'
      ? [
          {
            name: 'Instructions',
            rows: instructionRows,
          },
        ]
      : []),
  ];

  exportSheetsToFile(sheets, `recoverflow_template_${type}`, fmt);
}
