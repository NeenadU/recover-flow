import { BusinessSettings } from '@/types/database';

export interface InvoiceFormDefaults {
  suggestedInvoiceNumber: string;
  defaultTaxRate: number;
  defaultPaymentTermsDays: number;
}

/**
 * Derives invoice creation defaults directly from database `business_settings`,
 * falling back cleanly to platform defaults when settings are loading.
 */
export function buildInvoiceFormDefaults(settings: BusinessSettings | null): InvoiceFormDefaults {
  const prefix = settings?.invoice_prefix?.trim() || 'INV-';
  const nextNumber =
    typeof settings?.next_invoice_number === 'number' && settings.next_invoice_number >= 1
      ? settings.next_invoice_number
      : 1001;
  const defaultTerms =
    typeof settings?.default_payment_terms_days === 'number' && settings.default_payment_terms_days >= 0
      ? settings.default_payment_terms_days
      : 30;
  const defaultTaxRate =
    settings && settings.default_tax_rate !== null && settings.default_tax_rate !== undefined
      ? Number(settings.default_tax_rate)
      : 18;

  return {
    suggestedInvoiceNumber: `${prefix}${nextNumber}`,
    defaultPaymentTermsDays: defaultTerms,
    defaultTaxRate: Number.isFinite(defaultTaxRate) && defaultTaxRate >= 0 ? defaultTaxRate : 18,
  };
}

export interface InvoiceLineItemInput {
  quantity: number;
  unit_price: number;
  tax_rate: number;
}

export interface InvoiceTotalsCalculation {
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  error: string | null;
}

const MAX_INVOICE_QTY = 99999999.99;
const MAX_INVOICE_AMOUNT = 999999999999.99;

function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

/**
 * RecoverFlow invoice financial calculation rule:
 *   - line_amount = ROUND(quantity * unit_price, 2)
 *   - line_tax    = ROUND((line_amount * tax_rate) / 100, 2)  (pre-discount per-line GST)
 *   - subtotal    = SUM(line_amount)
 *   - tax_amount  = SUM(line_tax)
 *   - discount    = post-tax cash discount in [0, subtotal]
 *   - total       = ROUND(subtotal - discount + tax_amount, 2)
 */
export function calculateInvoiceTotals(
  items: InvoiceLineItemInput[],
  discountInput: number
): InvoiceTotalsCalculation {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      subtotal: 0,
      discount: 0,
      tax_amount: 0,
      total_amount: 0,
      error: 'At least one invoice line item is required',
    };
  }

  let subtotal = 0;
  let taxAmount = 0;
  let firstError: string | null = null;

  for (const item of items) {
    const rawQty = Number(item.quantity);
    const rawPrice = Number(item.unit_price);
    const rawTaxRate = Number(item.tax_rate);

    if (!Number.isFinite(rawQty) || rawQty <= 0 || rawQty > MAX_INVOICE_QTY) {
      firstError ??= 'Each line item quantity must be between 0.01 and 99,999,999.99';
      continue;
    }
    if (!Number.isFinite(rawPrice) || rawPrice < 0 || rawPrice > MAX_INVOICE_AMOUNT) {
      firstError ??= 'Each line item unit price must be a non-negative finite amount';
      continue;
    }
    if (!Number.isFinite(rawTaxRate) || rawTaxRate < 0 || rawTaxRate > 100) {
      firstError ??= 'Each line item tax rate must be between 0% and 100%';
      continue;
    }

    const qty = round2(rawQty);
    const price = round2(rawPrice);
    const taxRate = round2(rawTaxRate);
    if (qty <= 0) {
      firstError ??= 'Line item quantity must be greater than zero';
      continue;
    }

    const lineAmount = round2(qty * price);
    const lineTax = round2((lineAmount * taxRate) / 100);
    if (
      !Number.isFinite(lineAmount) ||
      lineAmount > MAX_INVOICE_AMOUNT ||
      subtotal + lineAmount > MAX_INVOICE_AMOUNT ||
      taxAmount + lineTax > MAX_INVOICE_AMOUNT
    ) {
      firstError ??= 'Invoice subtotal or tax amount exceeds maximum allowed value';
      continue;
    }

    subtotal = round2(subtotal + lineAmount);
    taxAmount = round2(taxAmount + lineTax);
  }

  const rawDiscount = discountInput === undefined || discountInput === null ? 0 : Number(discountInput);
  let discount = 0;
  if (!Number.isFinite(rawDiscount) || rawDiscount < 0) {
    firstError ??= 'Discount cannot be negative or invalid';
  } else {
    discount = round2(rawDiscount);
    if (discount > subtotal) {
      firstError ??= `Cash discount (₹${discount.toFixed(2)}) cannot exceed invoice subtotal (₹${subtotal.toFixed(2)})`;
    }
  }

  const totalAmount = firstError
    ? round2(Math.max(0, subtotal - discount + taxAmount))
    : round2(subtotal - discount + taxAmount);

  if (!firstError && (!Number.isFinite(totalAmount) || totalAmount > MAX_INVOICE_AMOUNT)) {
    firstError = 'Invoice total exceeds maximum allowed numeric value';
  }

  return {
    subtotal,
    discount,
    tax_amount: taxAmount,
    total_amount: totalAmount,
    error: firstError,
  };
}

export interface EditedInvoiceTotalsInput {
  subtotal: number;
  discount: number;
  tax_amount: number;
  paid_amount?: number;
}

export interface EditedInvoiceTotalsResult {
  subtotal: number;
  discount: number;
  tax_amount: number;
  total_amount: number;
  error: string | null;
}

/**
 * Validates and computes consistent financial totals when editing an invoice header,
 * matching `update_invoice_details` and `enforce_invoice_financial_integrity`.
 */
export function calculateEditedInvoiceTotals(
  input: EditedInvoiceTotalsInput
): EditedInvoiceTotalsResult {
  const rawSub = Number(input.subtotal);
  const rawDisc = Number(input.discount ?? 0);
  const rawTax = Number(input.tax_amount ?? 0);
  const paid = round2(Math.max(0, Number(input.paid_amount ?? 0)));

  if (!Number.isFinite(rawSub) || rawSub < 0 || rawSub > MAX_INVOICE_AMOUNT) {
    return {
      subtotal: 0,
      discount: 0,
      tax_amount: 0,
      total_amount: 0,
      error: 'Subtotal must be a non-negative finite amount within numeric bounds',
    };
  }
  if (!Number.isFinite(rawDisc) || rawDisc < 0 || rawDisc > MAX_INVOICE_AMOUNT) {
    return {
      subtotal: round2(rawSub),
      discount: 0,
      tax_amount: round2(Math.max(0, rawTax || 0)),
      total_amount: 0,
      error: 'Discount cannot be negative or invalid',
    };
  }
  if (!Number.isFinite(rawTax) || rawTax < 0 || rawTax > MAX_INVOICE_AMOUNT) {
    return {
      subtotal: round2(rawSub),
      discount: round2(rawDisc),
      tax_amount: 0,
      total_amount: 0,
      error: 'Tax amount cannot be negative or invalid',
    };
  }

  const subtotal = round2(rawSub);
  const discount = round2(rawDisc);
  const tax_amount = round2(rawTax);

  if (discount > subtotal) {
    return {
      subtotal,
      discount,
      tax_amount,
      total_amount: round2(Math.max(0, subtotal - discount + tax_amount)),
      error: `Cash discount (₹${discount.toFixed(2)}) cannot exceed invoice subtotal (₹${subtotal.toFixed(2)})`,
    };
  }

  const total_amount = round2(subtotal - discount + tax_amount);
  if (!Number.isFinite(total_amount) || total_amount > MAX_INVOICE_AMOUNT) {
    return {
      subtotal,
      discount,
      tax_amount,
      total_amount: 0,
      error: 'Invoice total exceeds maximum allowed numeric value',
    };
  }

  if (total_amount < paid) {
    return {
      subtotal,
      discount,
      tax_amount,
      total_amount,
      error: `Invoice total (₹${total_amount.toFixed(2)}) cannot be less than already paid amount (₹${paid.toFixed(2)})`,
    };
  }

  return {
    subtotal,
    discount,
    tax_amount,
    total_amount,
    error: null,
  };
}

/**
 * When the user leaves the auto-suggested invoice number unchanged (or empty),
 * returns `null` so `create_invoice_with_items` atomically allocates the next
 * available serial number under row lock (preventing concurrent duplicate collisions).
 * When the user explicitly overrides it, returns the trimmed custom invoice number.
 */
export function resolveCreateInvoiceNumberPayload(
  typedInvoiceNumber: string,
  suggestedInvoiceNumber: string
): string | null {
  const trimmedTyped = typedInvoiceNumber.trim();
  const trimmedSuggested = suggestedInvoiceNumber.trim();
  if (!trimmedTyped || trimmedTyped === trimmedSuggested) {
    return null;
  }
  return trimmedTyped;
}
