# Welcome to your Dyad app
# RecoverFlow — Accounts Receivable & Payment Recovery SaaS

RecoverFlow is a modern, multi-tenant SaaS application built for Indian small and medium-sized businesses (wholesalers, B2B distributors, traders, and manufacturers) selling on credit.

It provides real-time tracking of who owes money, overdue aging distribution, partial payment recording, automated WhatsApp payment reminders with 1-click messaging, and customer debit/credit running ledgers.

---

## 1. Project Folder Structure

```
recoverflow/
├── .env.example                       # Environment variables template
├── index.html                         # Entry HTML with branding & metadata
├── package.json                       # Dependencies & build scripts
├── tailwind.config.ts                 # Tailwind configuration
├── tsconfig.json                      # TypeScript configuration
├── src/
│   ├── App.tsx                        # Main Router, Auth wrapper, routes
│   ├── globals.css                    # Fintech theme styling (Stripe & Linear palette)
│   ├── main.tsx                       # React DOM entry
│   ├── contexts/
│   │   └── AuthContext.tsx            # Multi-tenant auth, workspace switcher, settings
│   ├── types/
│   │   └── database.ts                # TypeScript models (Business, Customer, Invoice, Payment, FollowUp)
│   ├── lib/
│   │   ├── formatters.ts              # Indian currency (₹), DD/MM/YYYY dates, aging buckets, WhatsApp URLs
│   │   └── utils.ts                   # Tailwind cn helper
│   ├── integrations/
│   │   └── supabase/
│   │       └── client.ts              # Supabase client singleton
│   ├── components/
│   │   ├── brand/
│   │   │   └── Logo.tsx               # Brand logo with dynamic rupee contour
│   │   ├── layout/
│   │   │   └── AppLayout.tsx          # Responsive layout: sidebar, top navbar, workspace switcher
│   │   ├── modals/
│   │   │   ├── WhatsAppReminderModal.tsx # 1-click WhatsApp message generator & activity logger
│   │   │   └── CsvImportModal.tsx     # CSV import with column mapper & row error detector
│   │   └── ui/                        # Customized shadcn/ui components
│   └── pages/
│       ├── Auth.tsx                   # Sign in, Sign up, and Password Reset screens
│       ├── Onboarding.tsx             # 60-second Business setup wizard & demo data seeder
│       ├── Dashboard.tsx              # Analytics dashboard, overdue aging, trend charts, quick actions
│       ├── Customers.tsx              # Customer directory & chronological debit/credit running ledger
│       ├── Invoices.tsx               # Invoice management, line items, partial payments, PDF bills
│       ├── Payments.tsx               # Payment settlement, atomic updates, reversals, receipts PDF
│       ├── FollowUps.tsx              # Overdue recovery queue categorized by aging buckets
│       ├── Reports.tsx                # Aging reports, customer risk breakdown, monthly cash inflow
│       ├── Settings.tsx               # Business profile, GST, invoice prefix, WhatsApp template, SaaS tier
│       └── Index.tsx                  # Root index pointing to Dashboard
```

---

## 2. Multi-Tenant Database Architecture & Schemas

PostgreSQL tables implemented in Supabase with strict Row-Level Security (RLS) policies:

1. **`businesses`**: Isolated business workspaces (name, GSTIN, currency, financial year).
2. **`business_members`**: Workspace membership with role-based access (`owner`, `admin`, `member`, `viewer`).
3. **`business_settings`**: Auto-incrementing invoice numbering, prefix, credit term days, WhatsApp template.
4. **`customers`**: Customer ledger accounts with GSTIN, billing address, phone, credit limit.
5. **`invoices`**: Sales invoices with subtotal, discounts, GST tax, paid amount, and calculated statuses (`draft`, `unpaid`, `partially_paid`, `paid`, `overdue`, `cancelled`).
6. **`invoice_items`**: Line items per invoice (description, quantity, unit rate, tax %).
7. **`payments`**: Settlements linked to invoices (amount, payment method: UPI/Bank Transfer/Cash/Cheque, UTR/ref).
8. **`follow_ups`**: History of debtor communications, channel (WhatsApp/Call/Email), customer promises, next follow-up date.

### Atomic Database Functions

- **`record_invoice_payment`**: Atomic function executing inside a transaction lock (`FOR UPDATE`), verifying that the payment amount does not exceed the remaining balance, updating `paid_amount`, and switching the invoice status to `partially_paid` or `paid`.
- **`reverse_invoice_payment`**: Atomic reversal function that safely recalculates the invoice balance and restores `overdue` or `unpaid` status based on the due date.
- **`seed_demo_business_data`**: 1-click demo data seeding function populating realistic Indian SMB invoices across different aging brackets.

---

## 3. Environment Variables & Multi-Environment Setup

Copy `.env.example` to `.env.local` (or `.env.staging` / `.env.production`). All `.env*` files except `.env.example` are gitignored.

```env
VITE_SUPABASE_URL=https://your-project-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your-supabase-anon-key
```

### Required Tools
- **Node.js 20+** and `npm` / `pnpm` (frontend build & TypeScript tests)
- **Python 3.10+** (local Windows TallyPrime sync agent)
- **Supabase CLI** (`npx supabase ...`) or `psql` / `pg_dump` (migrations & Edge Function deployment)
- **Deno** (optional local Edge Function linting/typechecking)

### Local Development Setup
1. Copy `.env.example` → `.env.local` and set your **development/staging** Supabase project URL and anon key.
2. Install dependencies and start the Vite dev server:
   ```powershell
   npm install
   npm run dev
   ```

### Staging & Production Environment Setup
- **Staging:** Provision a dedicated staging Supabase project (never reuse production credentials or data). Configure `.env.staging` (gitignored) or CI/CD staging secrets (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) and add the staging URL + callback URLs in **Supabase Auth → URL Configuration** (`Site URL` and `Redirect URLs`). Build with `npx vite build --mode staging`.
- **Production:** Configure production `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` strictly via hosting/CI environment variables or `.env.production` (gitignored) — never commit project URLs or keys into source files.

### Security Precautions
- **Never** set a Supabase `service_role` / `sb_secret_` key in frontend `VITE_*` variables or `tally-sync-agent/config*.json`; `src/integrations/supabase/client.ts` and `AgentConfig.validate()` reject `sb_secret_` and `service_role` tokens at startup.
- Keep `SUPABASE_SERVICE_ROLE_KEY` exclusively in **Supabase Edge Function Secrets** (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`).
- Never expose TallyPrime's local XML/HTTP port (`9000`) to the public internet.

---

## 4. Features Implemented

1. **Authentication & Multi-Tenant Isolation**:
   - Supabase Auth (Sign Up, Sign In, Password Recovery).
   - Session persistence and auto-redirects.
   - Automatic business workspace creation with PostgreSQL RLS policies.
   - Workspace switcher supporting multiple companies under one owner.

2. **Dashboard Overview**:
   - Total Outstanding, Overdue Amount, Collected this Month, Pending Invoices, Active Customers.
   - Bar chart of Accounts Receivable Aging breakdown (0–30, 31–60, 61–90, 90+ days).
   - Area chart of Cashflow collections over 30 days, 3 months, 6 months.
   - Urgent Follow-up queue with 1-click WhatsApp buttons.
   - 1-click sample demo data loader.

3. **Customer Directory & Running Ledgers**:
   - Customer search, filtering by outstanding and overdue balance.
   - Add/edit customer with GSTIN, credit limit, and payment terms.
   - Chronological running ledger displaying debits (invoices), credits (payments), and running balance.
   - Full history of follow-up interactions.

4. **Invoices & Billing**:
   - Create invoice with dynamic line items, auto-calculated subtotal, discount, GST tax (18%), and grand total.
   - Auto-incrementing invoice serials (e.g., `INV-1001`, `INV-1002`).
   - Indian Rupee formatting (`₹1,25,000`).
   - Instant Partial Payment recording.
   - Professional PDF invoice generation via `jsPDF`.

5. **Payments & Collections**:
   - Settle invoices via UPI, Bank Transfer (NEFT/RTGS), Cash, or Cheque.
   - Payment reversal with automatic invoice balance recalculation.
   - Printable / downloadable Payment Receipt PDF.
   - CSV export of payment transactions.

6. **Follow-up & WhatsApp Recovery Engine**:
   - Categorized buckets: Due Today, 1–7 Days Overdue, 8–30 Days Overdue, >30 Days Overdue, Due Soon.
   - Pre-filled WhatsApp Click-to-Chat URL generator with personalized messages and amounts.
   - Communication logger capturing debtor payment promises and scheduling next follow-ups.

7. **Reports & Data Portability**:
   - Receivables Aging breakdown with CSV export.
   - Customer credit risk ranking and collection ratio analysis.
   - Monthly cash inflow summary.
   - Bulk CSV Import with automatic column mapping for customers and Excel spreadsheets.

8. **Settings**:
   - Business trade profile and address management.
   - Custom invoice prefixes and credit periods.
   - Custom WhatsApp reminder templates with variable tags (`{customer_name}`, `{invoice_number}`, `{amount}`, `{due_date}`).
   - Password reset and SaaS subscription status.

---

## 5. Verification & Acceptance Criteria Workflows

- **Workflow 1 (Registration & Onboarding)**: Register a new account, enter business name and industry, and enter the dashboard.
- **Workflow 2 (Customer & Invoice Creation)**: Add a customer, create an invoice, and view it in the listing.
- **Workflow 3 (Partial Payment)**: Click "Pay" on an invoice, record a partial payment, and verify that the remaining balance and "Partial" badge update immediately.
- **Workflow 4 (Full Settlement)**: Pay the remaining balance and verify the invoice automatically changes status to "Paid".
- **Workflow 5 (Past Due / Overdue Detection)**: Invoices with past due dates automatically display in the "Overdue" filter with the exact number of overdue days.
- **Workflow 6 (WhatsApp Reminder)**: Click "WhatsApp" on any overdue invoice to open the personalized reminder modal with pre-filled customer details and balance.
- **Workflow 7 (CSV Import)**: Use "Import CSV" under Customers to upload contacts exported from Excel.
- **Workflow 8 (Reports)**: Open Reports to view the aging breakdown and download CSV files.
- **Workflow 9 (Tenant Isolation)**: RLS policies prevent access to other business workspaces.
- **Workflow 10 (Persistence)**: Refreshing the browser preserves the active session and financial ledgers.

---

## 6. Features Requiring External Configuration (Future Expansion)

- **WhatsApp Business Cloud API**: The MVP uses direct WhatsApp Click-to-Chat (`wa.me`), requiring zero paid API costs. Direct automated delivery without browser interaction can be connected to the Meta WhatsApp Cloud API via Supabase Edge Functions.
- **Payment Gateway (Razorpay / Cashfree)**: For automated online payment links on invoices.

---

## 7. Excel & CSV Data Portability

Navigate to **Import / Export** (`/import-export`) or **Settings → Integrations** to access the unified Excel & CSV hub.

### Supported Import Types & Formats
- **Formats**: `.xlsx`, `.xls`, and `.csv` (powered by SheetJS `xlsx` and `PapaParse`). Macros and embedded scripts are never executed.
- **Record Types**:
  1. **Customers**: Name, Company, Phone (leading zeros preserved), Email, Address, GSTIN, Credit Limit, Payment Terms, Notes.
  2. **Invoices**: Invoice #, Customer match (GSTIN, normalized Phone, or Name), Dates, Subtotal, Discount, Tax, Total, Description. Prevents duplicate invoice numbers per business.
  3. **Payments / Receipts**: Allocates against matched invoices via atomic `record_invoice_payment`, or records unallocated receipts via `record_payment_with_allocations` when no invoice reference is supplied.
  4. **Opening Balances**: Stored distinctly in `customer_opening_balances` (`debit` / `credit`, effective date) without fabricating invoices.
  5. **Customer Outstanding Balances**: Preserved at the customer level (`unreconciled_outstanding`, `is_unreconciled = true`) without inventing due dates.

### 7-Step Guided Import Workflow
1. **Upload**: Drag-and-drop or browse, choose source (`Excel / CSV` or `TallyPrime Export`), and pick worksheet for multi-sheet workbooks.
2. **Preview**: Inspect filename, sheet name, detected headers, and sample rows.
3. **Column Mapping**: Automatic fuzzy header matching with manual overrides.
4. **Validation**: Row-level checks for required fields, Indian dates (`DD/MM/YYYY`, `DD-MM-YYYY`, `DD-MMM-YYYY`, `YYYY-MM-DD`, Excel date serials), INR currency amounts, GSTIN regex, phone numbers, and customer matching.
5. **Duplicate Detection**: Choose `Skip duplicates`, `Update existing`, or `Import as new` (duplicate invoice numbers remain blocked).
6. **Confirmation**: Explicit summary before committing records.
7. **Results & Retry**: Batch logged in `import_batches`, downloadable `.xlsx` / `.csv` error report, and 1-click **Retry Failed Rows**.

### Templates & Exports
- **Downloadable Templates**: `.xlsx` (with `Data` + `Instructions` worksheets) and `.csv` templates for Customers, Invoices, Payments, Opening Balances, and Customer Outstanding.
- **Exports (`.xlsx` & `.csv`)**: Customers, Invoices, Payments, Customer Running Ledgers (multi-sheet workbook), Outstanding Balances, Overdue Invoices, Receivables Aging, and Monthly Collections.

---

## 8. Optional TallyPrime Integration (`TallyPrime → RecoverFlow`)

RecoverFlow works completely independently without Tally. When TallyPrime is used, two integration paths are available:

### Phase A — Tally File-Based Import
Export Sundry Debtors, Sales Register, Receipt Register, or Bills Receivable from TallyPrime to `.xlsx` or `.csv`, then upload in **Import / Export** with Data Source set to **TallyPrime Export**. The importer detects Tally title banners, `Dr`/`Cr` suffixes, and `DD-MMM-YYYY` dates automatically.

### Phase B — Local Python Sync Agent (`tally-sync-agent/`)
1. **Database Migration Order (Fresh Staging vs Existing DB)**:
   - *Important:* `supabase/migrations/` contains only the two incremental portability/Tally migrations (`20261215000001_data_portability_and_tally.sql` and `20261215000002_tally_inbound_sync_stabilization.sql`). A **fresh** staging project requires applying a `schema-only` baseline dump of the original RecoverFlow schema (`businesses`, `business_members`, `business_settings`, `customers`, `invoices`, `invoice_items`, `payments`, `follow_ups`, `profiles`, `record_invoice_payment`, `reverse_invoice_payment`, `seed_demo_business_data`) first:
     1. Original baseline schema (schema-only dump from primary DB, no production data)
     2. `supabase/migrations/20261215000001_data_portability_and_tally.sql`
     3. `supabase/migrations/20261215000002_tally_inbound_sync_stabilization.sql`
2. **Deploy Edge Functions (`--no-verify-jwt`)**:
   - Verify `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in Edge Function Secrets.
   - Deploy both functions with `--no-verify-jwt` because the local agent authenticates with single-use pairing codes and custom SHA-256-hashed device tokens (`rfa_...`) rather than user Supabase JWTs:
     ```powershell
     npx supabase functions deploy tally-pair --no-verify-jwt --project-ref <PROJECT_REF>
     npx supabase functions deploy tally-sync --no-verify-jwt --project-ref <PROJECT_REF>
     ```
3. **TallyPrime Configuration**:
   - Open TallyPrime → **F1: Help → Settings → Connectivity → Client/Server configuration**.
   - Enable TallyPrime as **Server / Both** on HTTP port `9000` (local loopback only — never expose port `9000` to the public internet).
4. **Agent Environment Configuration & Pairing**:
   - Open RecoverFlow **Settings → Integrations → Connect TallyPrime** to generate a single-use, 15-minute pairing code (`RF-XXXX-XXXX`).
   - Create an environment-specific config (`config.staging.json` or `config.production.json`, both gitignored) from `tally-sync-agent/config.example.json` and pass `--config` (or `RECOVERFLOW_AGENT_CONFIG`):
     ```powershell
     cd tally-sync-agent
     pip install -r requirements.txt
     copy config.example.json config.staging.json
     # Edit config.staging.json with staging api_base_url and supabase_anon_key
     python -m app.main --config config.staging.json test-tally
     python -m app.main --config config.staging.json pair --code RF-XXXX-XXXX
     python -m app.main --config config.staging.json sync-once --type initial
     ```
   - `AgentConfig.validate()` checks `api_base_url` and `supabase_anon_key` before running backend commands and rejects placeholders or `service_role` keys. The pairing code is hashed (`SHA-256`) server-side, consumed once, and exchanged for a scoped device token (`rfa_...`) encrypted locally via Windows DPAPI (`CryptProtectData`).
4. **Synchronization & Troubleshooting**:
   - **Tally unreachable**: Verify TallyPrime is open and listening on `tally_host:tally_port` (`localhost:9000`).
   - **Company mismatch**: If the active Tally company changes, sync pauses and logs a reconciliation issue until verified in **Settings → Integrations**.
   - **Revoked / 401**: Disconnect and generate a new pairing code in **Settings → Integrations**.
   - **Reconciliation**: Review `reconciliation_issues` in **Settings → Integrations** for changed amounts, cancelled vouchers, edited conflicts, unallocated receipts, or missing phone numbers.

