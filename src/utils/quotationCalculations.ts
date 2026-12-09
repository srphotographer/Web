import type { BookingStatus, PaymentStatus, QuotationFinancials } from '../types.ts';

export const VALID_BOOKING_STATUSES: readonly BookingStatus[] = [
  'Quotation',
  'Confirmed Booking',
  'Completed',
  'Cancelled'
];

export const VALID_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'Advance Pending',
  'Partially Paid',
  'Fully Paid'
];

export const VALID_DISCOUNT_TYPES: readonly ('rupees' | 'percentage')[] = [
  'rupees',
  'percentage'
];

export interface ServicePriceItem {
  price: number;
}

/**
 * Computes canonical quotation financials deterministically.
 * Used identically on client preview and server persistence.
 */
export function calculateQuotationFinancials(
  services: readonly ServicePriceItem[],
  discountType: 'rupees' | 'percentage',
  discountValue: number,
  advancePaid: number
): QuotationFinancials {
  const safeSubtotal = services.reduce((sum, item) => {
    const price = Number(item.price);
    return sum + (Number.isFinite(price) && price > 0 ? price : 0);
  }, 0);

  const rawDiscount = Number(discountValue);
  const safeDiscountValue = Number.isFinite(rawDiscount) && rawDiscount > 0 ? rawDiscount : 0;

  let discountAmount = 0;
  if (safeDiscountValue > 0) {
    if (discountType === 'percentage') {
      const clampedPercent = Math.min(100, Math.max(0, safeDiscountValue));
      discountAmount = Math.round((safeSubtotal * clampedPercent) / 100);
    } else {
      discountAmount = Math.min(safeSubtotal, Math.max(0, safeDiscountValue));
    }
  }

  const finalTotal = Math.max(0, safeSubtotal - discountAmount);
  const rawAdvance = Number(advancePaid);
  const safeAdvancePaid = Number.isFinite(rawAdvance) && rawAdvance > 0 ? rawAdvance : 0;
  const remainingBalance = Math.max(0, finalTotal - safeAdvancePaid);

  return {
    subtotal: safeSubtotal,
    discountType,
    discountValue: discountType === 'percentage' ? Math.min(100, safeDiscountValue) : safeDiscountValue,
    discountAmount,
    finalTotal,
    advancePaid: safeAdvancePaid,
    remainingBalance
  };
}

/**
 * Derives payment status consistently from final total and advance paid.
 */
export function derivePaymentStatus(finalTotal: number, advancePaid: number): PaymentStatus {
  const safeTotal = Number.isFinite(finalTotal) ? finalTotal : 0;
  const safeAdvance = Number.isFinite(advancePaid) ? advancePaid : 0;
  if (safeTotal > 0 && safeAdvance >= safeTotal) {
    return 'Fully Paid';
  }
  if (safeAdvance > 0) {
    return 'Partially Paid';
  }
  return 'Advance Pending';
}

/**
 * Formats a safe export filename prefix from the configured studio name.
 */
export function buildStudioExportPrefix(studioName?: string): string {
  const cleaned = String(studioName || '')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'Studio';
}
