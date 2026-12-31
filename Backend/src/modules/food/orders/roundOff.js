/**
 * A bill's total is whole rupees, always rounded down: 105.99 is 105 (client's
 * rule, 31 Dec 2026). `roundOff` is what was left off, as a positive amount, so
 * charges - roundOff = total. Quick Spicy bears it; restaurant, rider and GST
 * are worked out on the exact amounts.
 *
 * A total under one rupee is left alone: rounding it would make it free, which
 * placing an order refuses.
 */
export function roundDownTotal(value) {
    const paise = Math.max(0, Math.round((Number(value) || 0) * 100));
    const off = paise >= 100 ? paise % 100 : 0;
    return { total: (paise - off) / 100, roundOff: off / 100 };
}
