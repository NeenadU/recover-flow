import { format, parseISO, differenceInCalendarDays, isValid } from 'date-fns';

/**
 * Format currency into Indian Rupee format, e.g. ₹1,25,000 or ₹1,25,000.50
 */
export function formatCurrency(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || isNaN(amount)) {
    return '₹0';
  }

  // Format using Indian locale
  const formatted = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);

  return formatted;
}

/**
 * Format date string (YYYY-MM-DD or ISO) into Indian display standard DD/MM/YYYY
 */
export function formatDate(dateString: string | null | undefined): string {
  if (!dateString) return '-';
  try {
    const d = typeof dateString === 'string' ? parseISO(dateString) : new Date(dateString);
    if (!isValid(d)) return '-';
    return format(d, 'dd/MM/yyyy');
  } catch {
    return '-';
  }
}

/**
 * Format date & time into DD/MM/yyyy, hh:mm a
 */
export function formatDateTime(dateString: string | null | undefined): string {
  if (!dateString) return '-';
  try {
    const d = typeof dateString === 'string' ? parseISO(dateString) : new Date(dateString);
    if (!isValid(d)) return '-';
    return format(d, 'dd/MM/yyyy, hh:mm a');
  } catch {
    return '-';
  }
}

/**
 * Calculate overdue days relative to today
 * Positive number = days overdue
 * 0 = due today
 * Negative number = days remaining until due
 */
export function hasReliableDueDate(inv: {
  due_date?: string | null;
  due_date_status?: string | null;
}): boolean {
  return Boolean(inv?.due_date) && inv?.due_date_status !== 'missing' && inv?.due_date_status !== 'unknown';
}

export function getBusinessLocalDateStr(
  businessTimeZone: string = 'Asia/Kolkata',
  referenceNow: Date = new Date()
): string {
  const tz = (businessTimeZone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(referenceNow);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback to IST (+05:30) if an unsupported IANA string is encountered
  }
  const istMs = referenceNow.getTime() + (5 * 60 + 30) * 60 * 1000;
  return new Date(istMs).toISOString().split('T')[0];
}

export function isInvoiceOverdue(
  inv: {
    status?: string | null;
    total_amount?: number | string | null;
    paid_amount?: number | string | null;
    due_date?: string | null;
    due_date_status?: string | null;
  },
  businessTimeZone: string = 'Asia/Kolkata',
  todayStrOverride?: string
): boolean {
  if (!inv || inv.status === 'cancelled' || inv.status === 'draft') return false;
  const total = Math.round(Number(inv.total_amount || 0) * 100) / 100;
  const paid = Math.round(Number(inv.paid_amount || 0) * 100) / 100;
  if (!(total - paid > 0)) return false;
  if (!hasReliableDueDate(inv) || !inv.due_date) return false;
  const todayStr = todayStrOverride || getBusinessLocalDateStr(businessTimeZone);
  return inv.due_date < todayStr;
}

export function deriveCanonicalInvoiceStatus(
  inv: {
    status?: string | null;
    total_amount?: number | string | null;
    paid_amount?: number | string | null;
    due_date?: string | null;
    due_date_status?: string | null;
  },
  businessTimeZone: string = 'Asia/Kolkata',
  todayStrOverride?: string
): 'cancelled' | 'draft' | 'paid' | 'partially_paid' | 'overdue' | 'unpaid' {
  if (inv?.status === 'cancelled') return 'cancelled';
  if (inv?.status === 'draft') return 'draft';
  const total = Math.round(Number(inv?.total_amount || 0) * 100) / 100;
  const paid = Math.round(Number(inv?.paid_amount || 0) * 100) / 100;
  if (paid >= total) return 'paid';
  if (paid > 0) return 'partially_paid';
  if (hasReliableDueDate(inv) && inv.due_date) {
    const todayStr = todayStrOverride || getBusinessLocalDateStr(businessTimeZone);
    if (inv.due_date < todayStr) return 'overdue';
  }
  return 'unpaid';
}

export function getOverdueDays(
  dueDateString: string | null | undefined,
  businessTimeZone: string = 'Asia/Kolkata',
  todayStrOverride?: string
): number {
  if (!dueDateString) return 0;
  try {
    const dueDate = parseISO(dueDateString);
    const todayDate = parseISO(todayStrOverride || getBusinessLocalDateStr(businessTimeZone));
    if (!isValid(dueDate) || !isValid(todayDate)) return 0;
    // differenceInCalendarDays(today, dueDate): if today is 20th and due is 15th, returns 5 (5 days overdue)
    return differenceInCalendarDays(todayDate, dueDate);
  } catch {
    return 0;
  }
}

export function getInvoiceOverdueDays(
  inv: {
    due_date?: string | null;
    due_date_status?: string | null;
  },
  businessTimeZone: string = 'Asia/Kolkata',
  todayStrOverride?: string
): number {
  if (!hasReliableDueDate(inv)) return 0;
  return getOverdueDays(inv.due_date, businessTimeZone, todayStrOverride);
}

/**
 * Aging bucket for accounts receivable analysis
 */
export type AgingBucket = 'current' | '1-30' | '31-60' | '61-90' | '90+';

export function getAgingBucket(
  dueDateString: string | null | undefined,
  businessTimeZone: string = 'Asia/Kolkata',
  todayStrOverride?: string
): AgingBucket {
  if (!dueDateString) return 'current';
  const days = getOverdueDays(dueDateString, businessTimeZone, todayStrOverride);
  if (days <= 0) return 'current';
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

/**
 * Clean and format Indian phone number for WhatsApp URL
 * Expects 10 digits or with +91
 */
export function cleanPhoneNumber(phone: string): string {
  const digitsOnly = phone.replace(/\D/g, '');
  if (digitsOnly.length === 10) {
    return `91${digitsOnly}`;
  }
  if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
    return digitsOnly;
  }
  return digitsOnly;
}

/**
 * Generate a WhatsApp Click-to-Chat URL
 */
export function generateWhatsAppLink(phone: string, message: string): string {
  const cleaned = cleanPhoneNumber(phone);
  const encodedMsg = encodeURIComponent(message);
  return `https://wa.me/${cleaned}?text=${encodedMsg}`;
}
