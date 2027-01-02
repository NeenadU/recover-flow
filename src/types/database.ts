export type BusinessType = 
  | 'Wholesale Distributor' 
  | 'B2B Supplier' 
  | 'Trader' 
  | 'Manufacturer' 
  | 'Retail on Credit' 
  | 'Services' 
  | 'Other';

export type DataSource = 'manual' | 'excel' | 'csv' | 'tally' | 'tally_file' | 'tally_agent';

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

export type BusinessRole = 'owner' | 'admin' | 'member' | 'viewer';

export interface Profile {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  avatar_url: string | null;
  updated_at: string;
}

export interface BusinessMember {
  id: string;
  business_id: string;
  user_id: string;
  role: BusinessRole;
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
  timezone?: string;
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
  source?: string;
  external_id?: string | null;
  import_batch_id?: string | null;
  unreconciled_outstanding?: number;
  unreconciled_as_of?: string | null;
  is_unreconciled?: boolean;
  field_sources?: Record<string, string>;
  manually_edited_fields?: string[];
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
  due_date: string | null;
  due_date_status?: 'actual' | 'estimated' | 'missing' | 'unknown';
  due_date_source?: string;
  description: string | null;
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  status: InvoiceStatus;
  notes: string | null;
  source?: string;
  external_id?: string | null;
  import_batch_id?: string | null;
  source_hash?: string | null;
  tally_cancelled?: boolean;
  manually_edited_after_sync?: boolean;
  manually_edited_fields?: string[];
  field_sources?: Record<string, string>;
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
  invoice_id: string | null;
  amount: number;
  unallocated_amount?: number;
  payment_date: string;
  payment_method: PaymentMethod;
  transaction_reference: string | null;
  notes: string | null;
  source?: string;
  external_id?: string | null;
  import_batch_id?: string | null;
  source_hash?: string | null;
  connection_id?: string | null;
  external_company_id?: string | null;
  is_cancelled?: boolean;
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  manually_edited_after_sync?: boolean;
  created_at: string;
  // Join properties
  customer?: Customer;
  invoice?: Invoice;
  allocations?: PaymentAllocation[];
}

export interface PaymentAllocation {
  id: string;
  business_id: string;
  payment_id: string;
  invoice_id: string;
  allocated_amount: number;
  source: string;
  external_allocation_id: string | null;
  created_at: string;
  invoice?: Invoice;
}

export interface CustomerOpeningBalance {
  id: string;
  business_id: string;
  customer_id: string;
  effective_date: string;
  direction: 'debit' | 'credit';
  amount: number;
  description: string | null;
  source: string;
  external_id: string | null;
  import_batch_id: string | null;
  source_hash?: string | null;
  manually_edited_after_sync?: boolean;
  previous_amount?: number | null;
  previous_direction?: string | null;
  created_at: string;
  updated_at: string;
  customer?: Customer;
}

export type ImportSource = 'excel' | 'csv' | 'tally_file' | 'tally_agent';
export type ImportFileType = 'xlsx' | 'xls' | 'csv' | 'xml' | 'json';
export type ImportType =
  | 'customers'
  | 'invoices'
  | 'payments'
  | 'opening_balances'
  | 'outstanding_balances'
  | 'tally_sync';
export type DuplicateStrategy = 'skip' | 'update' | 'create_new';

export interface ImportBatch {
  id: string;
  business_id: string;
  user_id: string | null;
  file_name: string;
  worksheet_name: string | null;
  source: ImportSource;
  file_type: ImportFileType;
  import_type: ImportType;
  duplicate_strategy: DuplicateStrategy;
  total_records: number;
  successful_records: number;
  failed_records: number;
  skipped_records: number;
  duplicate_records: number;
  status: 'pending' | 'processing' | 'completed' | 'partial' | 'failed';
  error_report: Array<{ rowNumber: number; message: string; reference?: string }>;
  metadata: Record<string, unknown>;
  created_at: string;
  completed_at: string | null;
}

export type TallyConnectionStatus =
  | 'not_connected'
  | 'pairing_required'
  | 'connected'
  | 'syncing'
  | 'sync_failed'
  | 'reconciliation_required'
  | 'disconnected';

export interface IntegrationConnection {
  id: string;
  business_id: string;
  provider: string;
  connection_name: string;
  status: TallyConnectionStatus;
  external_company_id: string | null;
  external_company_name: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  configuration: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export type TallyPaymentMethod = 'Cash' | 'UPI' | 'Bank Transfer' | 'Cheque' | 'Other';

export interface TallyLedgerMapping {
  id: string;
  business_id: string;
  connection_id: string;
  external_company_id: string;
  payment_method: TallyPaymentMethod;
  tally_ledger_name: string;
  tally_ledger_guid: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export type TallyOutboundOperationStatus =
  | 'pending'
  | 'claimed'
  | 'verifying'
  | 'succeeded'
  | 'retryable_failed'
  | 'dead_letter'
  | 'cancelled';

export interface TallyOutboundOperationSummary {
  id: string;
  payment_id: string | null;
  customer_id?: string | null;
  invoice_id?: string | null;
  operation_type?: 'create_receipt_voucher' | 'create_customer_ledger' | 'create_sales_voucher' | 'cancel_sales_voucher';
  connection_id: string;
  external_company_id: string;
  status: TallyOutboundOperationStatus;
  tally_voucher_number: string | null;
  tally_ledger_guid?: string | null;
  tally_ledger_name?: string | null;
  completed_at: string | null;
  verified_at: string | null;
  updated_at: string;
  created_at: string;
}

export interface TallyCustomerSourceMappingSummary {
  id: string;
  internal_record_id: string;
  connection_id: string;
  external_company_id: string;
  external_id: string;
  external_reference: string | null;
}

export interface TallyInvoiceSourceMappingSummary {
  id: string;
  internal_record_id: string;
  connection_id: string;
  external_company_id: string;
  external_id: string;
  external_reference: string | null;
}

export interface TallySalesLedgerMapping {
  id: string;
  business_id: string;
  connection_id: string;
  external_company_id: string;
  tally_ledger_name: string;
  tally_ledger_guid: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface TallyOutboundEntitlementStatus {
  enabled: boolean;
  reason?: string;
  sales_voucher_export_enabled?: boolean;
  has_compatible_sales_agent?: boolean;
  sales_voucher_cancel_enabled?: boolean;
  has_compatible_sales_cancel_agent?: boolean;
}

export interface SyncAgent {
  id: string;
  business_id: string;
  connection_id: string;
  agent_name: string;
  agent_version: string;
  token_prefix: string;
  status: 'active' | 'revoked' | 'offline';
  last_heartbeat_at: string | null;
  machine_info: Record<string, unknown>;
  created_at: string;
  revoked_at: string | null;
}

export interface SyncLog {
  id: string;
  business_id: string;
  connection_id: string;
  agent_id: string | null;
  sync_type: 'initial' | 'incremental' | 'reconciliation' | 'manual';
  status: 'running' | 'completed' | 'partial' | 'failed';
  records_processed: number;
  records_created: number;
  records_updated: number;
  records_failed: number;
  error_details: unknown;
  started_at: string;
  completed_at: string | null;
}

export type ReconciliationIssueType =
  | 'missing_invoice'
  | 'missing_receipt'
  | 'duplicate_voucher'
  | 'changed_amount'
  | 'cancelled_voucher'
  | 'balance_mismatch'
  | 'unallocated_receipt'
  | 'missing_bill_details'
  | 'unmatched_ledger'
  | 'edited_conflict';

export interface ReconciliationIssue {
  id: string;
  business_id: string;
  connection_id: string | null;
  sync_log_id: string | null;
  issue_type: ReconciliationIssueType;
  entity_type: string | null;
  internal_record_id: string | null;
  external_id: string | null;
  external_reference: string | null;
  description: string;
  expected_value: number | null;
  actual_value: number | null;
  details: Record<string, unknown>;
  status: 'open' | 'acknowledged' | 'resolved' | 'ignored';
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
}

export interface SyncFieldConflict {
  id: string;
  business_id: string;
  connection_id: string;
  sync_log_id: string | null;
  entity_type: 'customer' | 'invoice' | 'opening_balance';
  internal_record_id: string;
  external_id: string;
  external_reference: string | null;
  field_name: string;
  previous_value: string | null;
  incoming_value: string | null;
  source: string;
  status: 'pending' | 'accepted_tally' | 'kept_manual' | 'dismissed';
  detected_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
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

export interface RefreshTallyConnectionStatusResult {
  changed: boolean;
  previous_status: IntegrationConnectionStatus;
  status: IntegrationConnectionStatus;
  reason: string;
  open_issues?: number;
  pending_conflicts?: number;
}

export interface RecoverStaleSyncRunResult {
  recovered_sync_log_id: string;
  status: 'failed';
}
