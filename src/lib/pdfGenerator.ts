import { jsPDF } from 'jspdf';
import { Invoice, Business } from '@/types/database';
import { formatCurrency, formatDate } from './formatters';

export function generateInvoicePDF(invoice: any, business: Business | null) {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  let currentY = 20;

  // Header Bar
  doc.setFillColor(37, 99, 235); // Blue #2563EB
  doc.rect(0, 0, pageWidth, 8, 'F');

  // Business Info (Left Header)
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(15, 23, 42); // Slate-900
  doc.text(business?.name || 'RecoverFlow Merchant', 14, currentY);

  currentY += 6;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139); // Slate-500

  if (business?.business_type) {
    doc.text(business.business_type, 14, currentY);
    currentY += 4.5;
  }
  if (business?.address) {
    doc.text(business.address, 14, currentY);
    currentY += 4.5;
  }
  if (business?.phone || business?.email) {
    doc.text(`Phone: ${business?.phone || '-'} | Email: ${business?.email || '-'}`, 14, currentY);
    currentY += 4.5;
  }
  if (business?.gstin) {
    doc.setFont('helvetica', 'bold');
    doc.text(`GSTIN: ${business.gstin}`, 14, currentY);
    doc.setFont('helvetica', 'normal');
    currentY += 6;
  }

  // Right Header: TAX INVOICE Title and Details
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.setTextColor(37, 99, 235);
  doc.text('TAX INVOICE', pageWidth - 14, 20, { align: 'right' });

  doc.setFontSize(10);
  doc.setTextColor(15, 23, 42);
  doc.text(`Invoice No: ${invoice.invoice_number}`, pageWidth - 14, 28, { align: 'right' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  doc.text(`Date: ${formatDate(invoice.invoice_date)}`, pageWidth - 14, 34, { align: 'right' });
  doc.text(`Due Date: ${formatDate(invoice.due_date)}`, pageWidth - 14, 39, { align: 'right' });
  doc.text(`Status: ${invoice.status.toUpperCase()}`, pageWidth - 14, 44, { align: 'right' });

  currentY = Math.max(currentY + 4, 52);

  // Divider
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.5);
  doc.line(14, currentY, pageWidth - 14, currentY);
  currentY += 7;

  // Billed To Box
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(14, currentY, pageWidth - 28, 24, 2, 2, 'F');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(37, 99, 235);
  doc.text('BILLED TO (BUYER):', 18, currentY + 6);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(invoice.customer?.name || 'Customer', 18, currentY + 12);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  const companyAndGstin = [
    invoice.customer?.company_name,
    invoice.customer?.gstin ? `GSTIN: ${invoice.customer.gstin}` : null,
    invoice.customer?.phone ? `Phone: ${invoice.customer.phone}` : null,
  ].filter(Boolean).join(' | ');

  doc.text(companyAndGstin || 'Standard Customer', 18, currentY + 17);
  if (invoice.customer?.billing_address) {
    doc.text(invoice.customer.billing_address, 18, currentY + 21);
  }

  currentY += 32;

  // Items Table Header
  doc.setFillColor(15, 23, 42);
  doc.rect(14, currentY, pageWidth - 28, 8, 'F');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(255, 255, 255);
  doc.text('DESCRIPTION', 18, currentY + 5.5);
  doc.text('QTY', 115, currentY + 5.5, { align: 'center' });
  doc.text('UNIT PRICE', 145, currentY + 5.5, { align: 'right' });
  doc.text('TAX', 165, currentY + 5.5, { align: 'right' });
  doc.text('TOTAL', pageWidth - 18, currentY + 5.5, { align: 'right' });

  currentY += 8;

  // Items Rows
  const items = invoice.items && invoice.items.length > 0
    ? invoice.items
    : [{ description: invoice.description || 'Goods / Services rendered', quantity: 1, unit_price: invoice.subtotal || invoice.total_amount, tax_rate: 18, amount: invoice.total_amount }];

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);

  items.forEach((item: any) => {
    doc.text(item.description || 'Item', 18, currentY + 5.5);
    doc.text(String(item.quantity || 1), 115, currentY + 5.5, { align: 'center' });
    doc.text(formatCurrency(item.unit_price), 145, currentY + 5.5, { align: 'right' });
    doc.text(`${item.tax_rate || 0}%`, 165, currentY + 5.5, { align: 'right' });
    doc.text(formatCurrency(item.amount), pageWidth - 18, currentY + 5.5, { align: 'right' });

    currentY += 7.5;
    doc.setDrawColor(241, 245, 249);
    doc.line(14, currentY, pageWidth - 14, currentY);
  });

  currentY += 6;

  // Summary Totals on the Right
  const totalsX = pageWidth - 80;
  const valuesX = pageWidth - 18;

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(100, 116, 139);
  doc.text('Subtotal:', totalsX, currentY);
  doc.setTextColor(15, 23, 42);
  doc.text(formatCurrency(invoice.subtotal), valuesX, currentY, { align: 'right' });
  currentY += 5.5;

  if (Number(invoice.discount) > 0) {
    doc.setTextColor(100, 116, 139);
    doc.text('Discount:', totalsX, currentY);
    doc.setTextColor(220, 38, 38);
    doc.text(`-${formatCurrency(invoice.discount)}`, valuesX, currentY, { align: 'right' });
    currentY += 5.5;
  }

  doc.setTextColor(100, 116, 139);
  doc.text('GST / Tax:', totalsX, currentY);
  doc.setTextColor(15, 23, 42);
  doc.text(formatCurrency(invoice.tax_amount), valuesX, currentY, { align: 'right' });
  currentY += 6.5;

  // Total Row
  doc.setFillColor(241, 245, 249);
  doc.rect(totalsX - 4, currentY - 4.5, 70, 8, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(15, 23, 42);
  doc.text('Invoice Total:', totalsX, currentY + 1);
  doc.text(formatCurrency(invoice.total_amount), valuesX, currentY + 1, { align: 'right' });
  currentY += 9;

  // Paid & Remaining Balance
  const remaining = Number(invoice.total_amount) - Number(invoice.paid_amount);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(16, 185, 129); // Emerald
  doc.text('Amount Received:', totalsX, currentY);
  doc.text(formatCurrency(invoice.paid_amount), valuesX, currentY, { align: 'right' });
  currentY += 5.5;

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(remaining > 0 ? 220 : 16, remaining > 0 ? 38 : 185, remaining > 0 ? 38 : 129);
  doc.text('Balance Due:', totalsX, currentY);
  doc.text(formatCurrency(remaining), valuesX, currentY, { align: 'right' });

  // Footer notes & terms
  currentY = Math.max(currentY + 15, 240);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(148, 163, 184);
  doc.text('Terms & Conditions:', 14, currentY);
  doc.text('1. Payment is strictly due by the specified due date.', 14, currentY + 4);
  doc.text('2. Please reference the invoice number when making Bank or UPI payments.', 14, currentY + 8);
  doc.text('Generated via RecoverFlow Accounts Receivable Platform.', 14, currentY + 14);

  // Save PDF
  doc.save(`${invoice.invoice_number}_${invoice.customer?.name || 'Invoice'}.pdf`);
}
