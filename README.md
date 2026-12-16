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

## 3. Environment Variables Documentation

Copy `.env.example` to `.env`:

```env
VITE_SUPABASE_URL=https://xboxpmihpscndexsxytq.supabase.co
VITE_SUPABASE_ANON_KEY=sb_publishable_aEyQz9ffzPXkyvHnJeg5TA_dHwQofuO
```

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
