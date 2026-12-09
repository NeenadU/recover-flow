export type BusinessType = 
  | 'Wholesale Distributor' 
  | 'B2B Supplier' 
  | 'Trader' 
  | 'Manufacturer' 
  | 'Retail on Credit' 
  | 'Services' 
  | 'Other';

export interface Business {
  id: string;
  name: string;
  owner_id: string;
  business_type: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  gstin: string | null;
  currency: string;
  financial_year_start: string;
  created_at: string;
  updated_at: string;
}

export interface BusinessMember {
  id: string;
  business_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  created_at: string;
}

export interface BusinessSettings {
  id: string;
  business_id: string;
  invoice_prefix: string;
  next_invoice_number: number;
  default_payment_terms_days: number;
  default_tax_rate: number;
  whatsapp_template: string;
  signature_text: string;
  updated_at: string;
}

export interface Customer {
  id: string;
  business_id: string;
  name: string;
  company_name: string | null;
  phone: string;
  email: string | null;
  billing_address: string | null;
  gstin: string | null;
  credit_limit: number;
  payment_terms_days: number;
  notes: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  // Calculated in queries
  total_invoiced?: number;
  total_paid?: number;
  outstanding_balance?: number;
  overdue_amount?: number;
}

export type InvoiceStatus = 'draft' | 'unpaid' | 'partially_paid' | 'paid' | 'overdue' | 'cancelled';

export interface InvoiceItem {
  id?: string;
  invoice_id?: string;
  description: string;
  quantity: number;
  unit_price: number;
  tax_rate: number;
  amount: number;
}

export interface Invoice {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  description: string | null;
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  status: InvoiceStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
  // Join properties
  customer?: Customer;
  items?: InvoiceItem[];
}

export type PaymentMethod = 'Cash' | 'UPI' | 'Bank Transfer' | 'Cheque' | 'Other';

export interface Payment {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_id: string;
  amount: number;
  payment_date: string;
  payment_method: PaymentMethod;
  transaction_reference: string | null;
  notes: string | null;
  created_at: string;
  // Join properties
  customer?: Customer;
  invoice?: Invoice;
}

export type FollowUpStatus = 'sent' | 'promised_payment' | 'disputed' | 'no_answer' | 'completed';
export type ReminderType = 'whatsapp' | 'call' | 'email' | 'sms' | 'in_person';

export interface FollowUp {
  id: string;
  business_id: string;
  customer_id: string;
  invoice_id: string | null;
  reminder_date: string;
  reminder_type: ReminderType;
  message_content: string | null;
  response_notes: string | null;
  status: FollowUpStatus;
  next_follow_up_date: string | null;
  created_at: string;
  // Join properties
  customer?: Customer;
  invoice?: Invoice;
}
