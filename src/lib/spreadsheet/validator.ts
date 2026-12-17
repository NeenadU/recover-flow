import { Customer, CustomerOpeningBalance, Invoice, Payment, PaymentMethod } from '../../types/database';
import {
  cleanPhoneDisplay,
  isValidGSTIN,
  isValidPhone,
  normalizePhoneForMatch,
  parseIndianCurrency,
  parseIndianDate,
  stringifyCell,
} from './parsers';
import { SupportedImportType } from './mappers';

export interface ValidationContext {
  existingCustomers: Customer[];
  existingInvoices: Invoice[];
  existingPayments: Payment[];
  existingOpeningBalances: CustomerOpeningBalance[];
  deriveDueDateFromTerms?: boolean;
}

export interface ValidatedRow<T = Record<string, unknown>> {
  rowNumber: number; // 1-based spreadsheet row (2+ when header is row 1)
  rawRow: Record<string, unknown>;
  status: 'valid' | 'invalid' | 'duplicate';
  errors: string[];
  warnings: string[];
  duplicateOfId?: string;
  duplicateReason?: string;
  normalized?: T;
}

export interface ValidationSummary<T = Record<string, unknown>> {
  rows: ValidatedRow<T>[];
  validCount: number;
  invalidCount: number;
  duplicateCount: number;
  totalCount: number;
}

function normalizePaymentMethod(raw: string): PaymentMethod {
  const lower = raw.toLowerCase().trim();
  if (!lower) return 'Bank Transfer';
  if (lower.includes('upi') || lower.includes('gpay') || lower.includes('phonepe') || lower.includes('paytm')) {
    return 'UPI';
  }
  if (lower.includes('cash')) return 'Cash';
  if (lower.includes('cheq') || lower.includes('chq')) return 'Cheque';
  if (
    lower.includes('bank') ||
    lower.includes('neft') ||
    lower.includes('rtgs') ||
    lower.includes('imps') ||
    lower.includes('transfer')
  ) {
    return 'Bank Transfer';
  }
  return 'Other';
}

function addDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().split('T')[0];
}

export function matchCustomerFromRow(
  customers: Customer[],
  nameRaw: string,
  phoneRaw: string,
  gstinRaw: string
): { customer?: Customer; error?: string } {
  const gstin = gstinRaw.trim().toUpperCase();
  if (gstin) {
    const byGstin = customers.filter((c) => (c.gstin || '').trim().toUpperCase() === gstin);
    if (byGstin.length === 1) return { customer: byGstin[0] };
    if (byGstin.length > 1) return { error: `Multiple customers share GSTIN ${gstin}` };
  }

  const phoneNorm = normalizePhoneForMatch(phoneRaw);
  if (phoneNorm) {
    const byPhone = customers.filter((c) => normalizePhoneForMatch(c.phone) === phoneNorm);
    if (byPhone.length === 1) return { customer: byPhone[0] };
    if (byPhone.length > 1) return { error: `Multiple customers share phone ${phoneRaw}` };
  }

  const nameNorm = nameRaw.trim().toLowerCase();
  if (nameNorm) {
    const byName = customers.filter(
      (c) =>
        c.name.trim().toLowerCase() === nameNorm ||
        (c.company_name && c.company_name.trim().toLowerCase() === nameNorm)
    );
    if (byName.length === 1) return { customer: byName[0] };
    if (byName.length > 1) {
      return {
        error: `Multiple customers match "${nameRaw}". Provide Phone or GSTIN to disambiguate.`,
      };
    }
  }

  const identifier = [nameRaw, phoneRaw, gstinRaw].filter(Boolean).join(' / ') || 'blank';
  return { error: `Matching customer not found for (${identifier}). Import customers first.` };
}

export function validateImportRows(
  rawRows: Record<string, unknown>[],
  importType: SupportedImportType,
  mapping: Record<string, string>,
  context: ValidationContext,
  headerRowIndex = 0
): ValidationSummary {
  const getVal = (row: Record<string, unknown>, fieldKey: string): unknown => {
    const col = mapping[fieldKey];
    return col ? row[col] : undefined;
  };

  const results: ValidatedRow[] = [];

  // Track intra-file uniqueness
  const seenCustomerPhones = new Set<string>();
  const seenCustomerGstins = new Set<string>();
  const seenInvoiceNumbers = new Set<string>();
  const seenPaymentKeys = new Set<string>();
  const seenOpeningKeys = new Set<string>();
  const seenOutstandingCustomers = new Set<string>();

  // Track cumulative remaining invoice balance across multiple payment rows in the same file
  const invoiceRemainingMap = new Map<string, number>();
  context.existingInvoices.forEach((inv) => {
    if (inv.status !== 'cancelled') {
      const rem = Math.round((Number(inv.total_amount) - Number(inv.paid_amount)) * 100) / 100;
      invoiceRemainingMap.set(inv.id, Math.max(0, rem));
    }
  });

  rawRows.forEach((rawRow, idx) => {
    const rowNumber = headerRowIndex + idx + 2;
    const errors: string[] = [];
    const warnings: string[] = [];

    if (importType === 'customers') {
      const name = stringifyCell(getVal(rawRow, 'name'));
      const companyName = stringifyCell(getVal(rawRow, 'company_name'));
      const rawPhone = stringifyCell(getVal(rawRow, 'phone'));
      const phone = cleanPhoneDisplay(rawPhone);
      const phoneNorm = normalizePhoneForMatch(rawPhone);
      const email = stringifyCell(getVal(rawRow, 'email'));
      const address = stringifyCell(getVal(rawRow, 'billing_address'));
      const gstin = stringifyCell(getVal(rawRow, 'gstin')).toUpperCase();
      const notes = stringifyCell(getVal(rawRow, 'notes'));
      const externalId = stringifyCell(getVal(rawRow, 'external_id'));

      const creditParsed = parseIndianCurrency(getVal(rawRow, 'credit_limit'));
      const termsRaw = stringifyCell(getVal(rawRow, 'payment_terms_days'));
      const paymentTerms = termsRaw ? parseInt(termsRaw, 10) : 30;

      if (!name) errors.push('Customer Name is required');
      if (!rawPhone) {
        errors.push('Phone number is required');
      } else if (!isValidPhone(rawPhone)) {
        errors.push(`Invalid phone number "${rawPhone}" (expected 10-13 digits)`);
      }

      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push(`Invalid email "${email}"`);
      }

      if (gstin && !isValidGSTIN(gstin)) {
        errors.push(`Invalid GSTIN format "${gstin}"`);
      }

      if (creditParsed.isNegative) {
        errors.push('Credit limit cannot be negative');
      } else if (stringifyCell(getVal(rawRow, 'credit_limit')) !== '' && creditParsed.amount === null) {
        errors.push('Invalid credit limit number');
      }

      if (termsRaw && (isNaN(paymentTerms) || paymentTerms < 0 || paymentTerms > 365)) {
        errors.push('Payment terms must be between 0 and 365 days');
      }

      let duplicateOfId: string | undefined;
      let duplicateReason: string | undefined;

      if (errors.length === 0) {
        const existingMatch = context.existingCustomers.find(
          (c) =>
            (phoneNorm && normalizePhoneForMatch(c.phone) === phoneNorm) ||
            (gstin && (c.gstin || '').toUpperCase() === gstin)
        );
        if (existingMatch) {
          duplicateOfId = existingMatch.id;
          duplicateReason = `Matches existing customer "${existingMatch.name}" (${existingMatch.phone})`;
        } else if (
          (phoneNorm && seenCustomerPhones.has(phoneNorm)) ||
          (gstin && seenCustomerGstins.has(gstin))
        ) {
          duplicateReason = 'Duplicate customer row within this file';
        }

        if (phoneNorm) seenCustomerPhones.add(phoneNorm);
        if (gstin) seenCustomerGstins.add(gstin);
      }

      results.push({
        rowNumber,
        rawRow,
        status: errors.length > 0 ? 'invalid' : duplicateReason ? 'duplicate' : 'valid',
        errors,
        warnings,
        duplicateOfId,
        duplicateReason,
        normalized:
          errors.length === 0
            ? {
                name,
                company_name: companyName || null,
                phone,
                email: email || null,
                billing_address: address || null,
                gstin: gstin || null,
                credit_limit: creditParsed.amount ?? 0,
                payment_terms_days: isNaN(paymentTerms) ? 30 : paymentTerms,
                notes: notes || null,
                external_id: externalId || null,
              }
            : undefined,
      });
      return;
    }

    if (importType === 'invoices') {
      const invoiceNumber = stringifyCell(getVal(rawRow, 'invoice_number'));
      const custName = stringifyCell(getVal(rawRow, 'customer_name'));
      const custPhone = stringifyCell(getVal(rawRow, 'customer_phone'));
      const custGstin = stringifyCell(getVal(rawRow, 'customer_gstin'));
      const invoiceDateRaw = getVal(rawRow, 'invoice_date');
      const dueDateRaw = getVal(rawRow, 'due_date');
      const totalParsed = parseIndianCurrency(getVal(rawRow, 'total_amount'));
      const subtotalParsed = parseIndianCurrency(getVal(rawRow, 'subtotal'));
      const discountParsed = parseIndianCurrency(getVal(rawRow, 'discount'));
      const taxParsed = parseIndianCurrency(getVal(rawRow, 'tax_amount'));
      const description = stringifyCell(getVal(rawRow, 'description'));
      const notes = stringifyCell(getVal(rawRow, 'notes'));
      const externalId = stringifyCell(getVal(rawRow, 'external_id'));

      if (!invoiceNumber) errors.push('Invoice Number is required');

      const { customer, error: custError } = matchCustomerFromRow(
        context.existingCustomers,
        custName,
        custPhone,
        custGstin
      );
      if (custError) errors.push(custError);

      const invoiceDate = parseIndianDate(invoiceDateRaw);
      if (!invoiceDate) {
        errors.push(`Invalid or missing Invoice Date "${stringifyCell(invoiceDateRaw)}"`);
      }

      let dueDate = parseIndianDate(dueDateRaw);
      if (stringifyCell(dueDateRaw) !== '' && !dueDate) {
        errors.push(`Invalid Due Date "${stringifyCell(dueDateRaw)}"`);
      } else if (!dueDate) {
        if (context.deriveDueDateFromTerms && invoiceDate && customer) {
          dueDate = addDaysToYmd(invoiceDate, customer.payment_terms_days || 30);
          warnings.push(`Due date derived from customer credit terms (${customer.payment_terms_days || 30} days)`);
        } else {
          errors.push('Due Date is missing (enable "Derive due date from customer terms" or map Due Date)');
        }
      }

      if (invoiceDate && dueDate && dueDate < invoiceDate) {
        errors.push('Due Date cannot be earlier than Invoice Date');
      }

      const round2Val = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
      const MAX_FIN_AMOUNT = 999999999999.99;

      if (totalParsed.amount === null || totalParsed.amount <= 0) {
        errors.push('Total Amount must be greater than zero');
      } else if (totalParsed.isNegative) {
        errors.push('Total Amount cannot be negative');
      } else if (totalParsed.amount > MAX_FIN_AMOUNT) {
        errors.push('Total Amount exceeds maximum allowed numeric value');
      }

      if (subtotalParsed.isNegative || discountParsed.isNegative || taxParsed.isNegative) {
        errors.push('Subtotal, Discount, and Tax cannot be negative');
      }

      const totalAmount = round2Val(totalParsed.amount ?? 0);
      const discount = round2Val(discountParsed.amount ?? 0);
      const taxAmount = round2Val(taxParsed.amount ?? 0);

      if (discount > MAX_FIN_AMOUNT || taxAmount > MAX_FIN_AMOUNT || (subtotalParsed.amount ?? 0) > MAX_FIN_AMOUNT) {
        errors.push('Financial amounts exceed maximum allowed numeric precision');
      }

      let subtotal = 0;
      if (subtotalParsed.amount !== null) {
        subtotal = round2Val(subtotalParsed.amount);
        if (discount > subtotal) {
          errors.push(`Discount (${discount}) cannot exceed Subtotal (${subtotal})`);
        }
        const expectedTotal = round2Val(subtotal - discount + taxAmount);
        if (totalParsed.amount !== null && !totalParsed.isNegative && Math.abs(expectedTotal - totalAmount) > 0.01) {
          errors.push(
            `Invoice financial mismatch: Subtotal (${subtotal}) - Discount (${discount}) + Tax (${taxAmount}) = ${expectedTotal}, which does not match Total Amount (${totalAmount})`
          );
        }
      } else {
        const impliedSubtotal = round2Val(totalAmount - taxAmount + discount);
        if (impliedSubtotal < 0) {
          errors.push('Tax Amount cannot exceed Total Amount plus Discount without an explicit Subtotal');
        } else {
          subtotal = impliedSubtotal;
          if (discount > subtotal) {
            errors.push(`Discount (${discount}) cannot exceed implied Subtotal (${subtotal})`);
          }
        }
      }

      let duplicateOfId: string | undefined;
      let duplicateReason: string | undefined;

      if (errors.length === 0) {
        const invKey = invoiceNumber.toLowerCase();
        const existingInv = context.existingInvoices.find(
          (i) => i.status !== 'cancelled' && i.invoice_number.trim().toLowerCase() === invKey
        );
        if (existingInv) {
          duplicateOfId = existingInv.id;
          duplicateReason = `Invoice #${existingInv.invoice_number} already exists`;
        } else if (seenInvoiceNumbers.has(invKey)) {
          duplicateReason = `Duplicate invoice #${invoiceNumber} within this file`;
        }
        seenInvoiceNumbers.add(invKey);
      }

      results.push({
        rowNumber,
        rawRow,
        status: errors.length > 0 ? 'invalid' : duplicateReason ? 'duplicate' : 'valid',
        errors,
        warnings,
        duplicateOfId,
        duplicateReason,
        normalized:
          errors.length === 0 && customer && invoiceDate && dueDate
            ? {
                customer_id: customer.id,
                customer_name: customer.name,
                invoice_number: invoiceNumber,
                invoice_date: invoiceDate,
                due_date: dueDate,
                subtotal,
                discount,
                tax_amount: taxAmount,
                total_amount: totalAmount,
                description: description || 'Imported invoice',
                notes: notes || null,
                external_id: externalId || null,
              }
            : undefined,
      });
      return;
    }

    if (importType === 'payments') {
      const custName = stringifyCell(getVal(rawRow, 'customer_name'));
      const custPhone = stringifyCell(getVal(rawRow, 'customer_phone'));
      const custGstin = stringifyCell(getVal(rawRow, 'customer_gstin'));
      const invoiceNumber = stringifyCell(getVal(rawRow, 'invoice_number'));
      const paymentDateRaw = getVal(rawRow, 'payment_date');
      const amountParsed = parseIndianCurrency(getVal(rawRow, 'amount'));
      const methodRaw = stringifyCell(getVal(rawRow, 'payment_method'));
      const txRef = stringifyCell(getVal(rawRow, 'transaction_reference'));
      const notes = stringifyCell(getVal(rawRow, 'notes'));
      const externalId = stringifyCell(getVal(rawRow, 'external_id'));

      const { customer, error: custError } = matchCustomerFromRow(
        context.existingCustomers,
        custName,
        custPhone,
        custGstin
      );
      if (custError) errors.push(custError);

      const paymentDate = parseIndianDate(paymentDateRaw);
      if (!paymentDate) {
        errors.push(`Invalid or missing Payment Date "${stringifyCell(paymentDateRaw)}"`);
      }

      if (amountParsed.amount === null || amountParsed.amount <= 0) {
        errors.push('Payment Amount must be greater than zero');
      } else if (amountParsed.isNegative) {
        errors.push('Payment Amount cannot be negative');
      }

      let matchedInvoice: Invoice | undefined;
      if (invoiceNumber && customer) {
        matchedInvoice = context.existingInvoices.find(
          (i) =>
            i.customer_id === customer.id &&
            i.status !== 'cancelled' &&
            i.invoice_number.trim().toLowerCase() === invoiceNumber.toLowerCase()
        );
        if (!matchedInvoice) {
          errors.push(`Invoice "${invoiceNumber}" not found for customer ${customer.name}`);
        } else if (amountParsed.amount !== null) {
          const remaining =
            invoiceRemainingMap.get(matchedInvoice.id) ??
            Math.round((Number(matchedInvoice.total_amount) - Number(matchedInvoice.paid_amount)) * 100) / 100;
          if (amountParsed.amount > remaining) {
            errors.push(
              `Payment (${amountParsed.amount}) exceeds remaining balance (${remaining}) of ${matchedInvoice.invoice_number}`
            );
          } else {
            invoiceRemainingMap.set(
              matchedInvoice.id,
              Math.round((remaining - amountParsed.amount) * 100) / 100
            );
          }
        }
      } else if (!invoiceNumber && customer && amountParsed.amount) {
        warnings.push('No invoice reference provided; will be recorded as an unallocated receipt');
      }

      let duplicateOfId: string | undefined;
      let duplicateReason: string | undefined;

      if (errors.length === 0 && customer && paymentDate && amountParsed.amount !== null) {
        const refKey = txRef.toLowerCase();
        const existingPay = context.existingPayments.find((p) => {
          if (externalId && p.external_id && p.external_id === externalId) return true;
          if (
            refKey &&
            p.customer_id === customer.id &&
            p.payment_date === paymentDate &&
            Number(p.amount) === amountParsed.amount &&
            (p.transaction_reference || '').trim().toLowerCase() === refKey
          ) {
            return true;
          }
          return false;
        });

        const fileKey = `${customer.id}|${paymentDate}|${amountParsed.amount}|${refKey || externalId}`;
        if (existingPay) {
          duplicateOfId = existingPay.id;
          duplicateReason = `Matches existing receipt (${txRef || paymentDate})`;
        } else if ((refKey || externalId) && seenPaymentKeys.has(fileKey)) {
          duplicateReason = 'Duplicate receipt row within this file';
        }
        if (refKey || externalId) seenPaymentKeys.add(fileKey);
      }

      results.push({
        rowNumber,
        rawRow,
        status: errors.length > 0 ? 'invalid' : duplicateReason ? 'duplicate' : 'valid',
        errors,
        warnings,
        duplicateOfId,
        duplicateReason,
        normalized:
          errors.length === 0 && customer && paymentDate && amountParsed.amount !== null
            ? {
                customer_id: customer.id,
                customer_name: customer.name,
                invoice_id: matchedInvoice?.id || null,
                invoice_number: matchedInvoice?.invoice_number || null,
                payment_date: paymentDate,
                amount: amountParsed.amount,
                payment_method: normalizePaymentMethod(methodRaw),
                transaction_reference: txRef || null,
                notes: notes || null,
                external_id: externalId || null,
                is_unallocated: !matchedInvoice,
              }
            : undefined,
      });
      return;
    }

    if (importType === 'opening_balances') {
      const custName = stringifyCell(getVal(rawRow, 'customer_name'));
      const custPhone = stringifyCell(getVal(rawRow, 'customer_phone'));
      const custGstin = stringifyCell(getVal(rawRow, 'customer_gstin'));
      const amountParsed = parseIndianCurrency(getVal(rawRow, 'amount'));
      const dirRaw = stringifyCell(getVal(rawRow, 'direction')).toLowerCase();
      const dateRaw = getVal(rawRow, 'effective_date');
      const description = stringifyCell(getVal(rawRow, 'description'));

      const { customer, error: custError } = matchCustomerFromRow(
        context.existingCustomers,
        custName,
        custPhone,
        custGstin
      );
      if (custError) errors.push(custError);

      const effectiveDate = parseIndianDate(dateRaw);
      if (!effectiveDate) {
        errors.push(`Invalid or missing Effective Date "${stringifyCell(dateRaw)}"`);
      }

      if (amountParsed.amount === null) {
        errors.push('Opening Balance amount is required');
      }

      let direction: 'debit' | 'credit' = 'debit';
      if (dirRaw) {
        if (dirRaw.startsWith('cr') || dirRaw.includes('credit') || dirRaw.includes('advance')) {
          direction = 'credit';
        } else if (dirRaw.startsWith('dr') || dirRaw.includes('debit') || dirRaw.includes('receivable')) {
          direction = 'debit';
        } else {
          errors.push(`Invalid direction "${dirRaw}" (use debit/Dr or credit/Cr)`);
        }
      } else if (amountParsed.direction) {
        direction = amountParsed.direction;
      }

      let duplicateOfId: string | undefined;
      let duplicateReason: string | undefined;
      if (errors.length === 0 && customer && effectiveDate) {
        const existingOp = context.existingOpeningBalances.find(
          (o) => o.customer_id === customer.id && o.effective_date === effectiveDate
        );
        const key = `${customer.id}|${effectiveDate}`;
        if (existingOp) {
          duplicateOfId = existingOp.id;
          duplicateReason = `Opening balance already exists for ${customer.name} on ${effectiveDate}`;
        } else if (seenOpeningKeys.has(key)) {
          duplicateReason = 'Duplicate customer opening balance date within file';
        }
        seenOpeningKeys.add(key);
      }

      results.push({
        rowNumber,
        rawRow,
        status: errors.length > 0 ? 'invalid' : duplicateReason ? 'duplicate' : 'valid',
        errors,
        warnings,
        duplicateOfId,
        duplicateReason,
        normalized:
          errors.length === 0 && customer && effectiveDate && amountParsed.amount !== null
            ? {
                customer_id: customer.id,
                customer_name: customer.name,
                effective_date: effectiveDate,
                direction,
                amount: amountParsed.amount,
                description: description || 'Imported opening balance',
              }
            : undefined,
      });
      return;
    }

    // outstanding_balances
    const custName = stringifyCell(getVal(rawRow, 'customer_name'));
    const custPhone = stringifyCell(getVal(rawRow, 'customer_phone'));
    const custGstin = stringifyCell(getVal(rawRow, 'customer_gstin'));
    const amountParsed = parseIndianCurrency(getVal(rawRow, 'outstanding_amount'));
    const asOfRaw = getVal(rawRow, 'as_of_date');
    const asOfDate = stringifyCell(asOfRaw) ? parseIndianDate(asOfRaw) : new Date().toISOString().split('T')[0];

    const { customer, error: custError } = matchCustomerFromRow(
      context.existingCustomers,
      custName,
      custPhone,
      custGstin
    );
    if (custError) errors.push(custError);

    if (amountParsed.amount === null || amountParsed.isNegative) {
      errors.push('Outstanding balance must be a valid non-negative number');
    }
    if (stringifyCell(asOfRaw) && !asOfDate) {
      errors.push(`Invalid As-Of Date "${stringifyCell(asOfRaw)}"`);
    }

    let duplicateOfId: string | undefined;
    let duplicateReason: string | undefined;
    if (errors.length === 0 && customer) {
      if (customer.is_unreconciled && Number(customer.unreconciled_outstanding || 0) > 0) {
        duplicateOfId = customer.id;
        duplicateReason = `${customer.name} already has an unreconciled outstanding balance`;
      } else if (seenOutstandingCustomers.has(customer.id)) {
        duplicateReason = 'Duplicate customer row within this file';
      }
      seenOutstandingCustomers.add(customer.id);
    }

    results.push({
      rowNumber,
      rawRow,
      status: errors.length > 0 ? 'invalid' : duplicateReason ? 'duplicate' : 'valid',
      errors,
      warnings,
      duplicateOfId,
      duplicateReason,
      normalized:
        errors.length === 0 && customer && amountParsed.amount !== null
          ? {
              customer_id: customer.id,
              customer_name: customer.name,
              unreconciled_outstanding: amountParsed.amount,
              unreconciled_as_of: asOfDate,
            }
          : undefined,
    });
  });

  return {
    rows: results,
    validCount: results.filter((r) => r.status === 'valid').length,
    invalidCount: results.filter((r) => r.status === 'invalid').length,
    duplicateCount: results.filter((r) => r.status === 'duplicate').length,
    totalCount: results.length,
  };
}
