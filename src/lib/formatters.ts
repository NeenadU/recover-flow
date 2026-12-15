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

export function getOverdueDays(dueDateString: string | null | undefined): number {
  if (!dueDateString) return 0;
  try {
    const dueDate = parseISO(dueDateString);
    if (!isValid(dueDate)) return 0;
    const today = new Date();
    // differenceInCalendarDays(today, dueDate): if today is 20th and due is 15th, returns 5 (5 days overdue)
    return differenceInCalendarDays(today, dueDate);
  } catch {
    return 0;
  }
}

export function getInvoiceOverdueDays(inv: {
  due_date?: string | null;
  due_date_status?: string | null;
}): number {
  if (!hasReliableDueDate(inv)) return 0;
  return getOverdueDays(inv.due_date);
}

/**
 * Aging bucket for accounts receivable analysis
 */
export type AgingBucket = 'current' | '1-30' | '31-60' | '61-90' | '90+';

export function getAgingBucket(dueDateString: string | null | undefined): AgingBucket {
  if (!dueDateString) return 'current';
  const days = getOverdueDays(dueDateString);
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
