/**
 * The offers on one order (at most two).
 *
 * `appliedOffers` on the order and its transaction holds each offer's part:
 *   { code, type, discount, deliveryDiscount, adminShare?, restaurantShare? }
 * `discount` is off the food and adds up to the order's own `discount`.
 * `deliveryDiscount` is delivery fee that was waived: the order's deliveryFee is
 * already net of it, so it must never be taken off a total again.
 *
 * Orders from before this hold one couponCode and discount instead;
 * offersOnOrder reads both the same way.
 */

export const MAX_OFFERS_PER_ORDER = 2;

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
const codeOf = (v) => String(v ?? '').trim().toUpperCase();

/** The codes a cart asks for: upper case, each once. Old apps send one couponCode. */
export const requestedCodes = ({ couponCodes, couponCode } = {}) => {
    const list = Array.isArray(couponCodes) && couponCodes.length ? couponCodes : [couponCode];
    return [...new Set(list.map(codeOf).filter(Boolean))];
};

/** Accepts an order row, a transaction row, a mapped order or a pricing object. */
export const offersOnOrder = (order) => {
    const own = order?.appliedOffers ?? order?.pricing?.appliedOffers;
    if (Array.isArray(own) && own.length) return own;
    const code = codeOf(order?.couponCode ?? order?.pricing?.couponCode);
    const discount = money(order?.discount ?? order?.pricing?.discount);
    return code && discount > 0 ? [{ code, discount, deliveryDiscount: 0 }] : [];
};

/** All an offer gave the customer. */
export const offerValue = (offer) => money((Number(offer?.discount) || 0) + (Number(offer?.deliveryDiscount) || 0));

/** Prisma filter: orders (or transactions) that used any of these codes. */
export const usedAnyCode = (codes) => ({
    OR: codes.flatMap((code) => [
        { couponCode: { equals: codeOf(code), mode: 'insensitive' } },
        { appliedOffers: { array_contains: [{ code: codeOf(code) }] } },
    ]),
});

/**
 * One entry per offer used, for reports by coupon: the same order with this
 * offer's own code, value and split.
 */
export const perOffer = (orders) => orders.flatMap((o) => {
    const own = Array.isArray(o.appliedOffers) ? o.appliedOffers : [];
    if (!own.length) return [o];
    const shares = Array.isArray(o.foodTransaction?.appliedOffers) ? o.foodTransaction.appliedOffers : [];
    return own.map((offer) => {
        const split = shares.find((s) => s.code === offer.code) || offer;
        return {
            ...o,
            couponCode: offer.code,
            discount: offerValue(offer),
            foodTransaction: split.adminShare === undefined ? null : {
                // The waived delivery fee is Quick Spicy's cost.
                adminDiscountShare: money(split.adminShare + (Number(offer.deliveryDiscount) || 0)),
                restaurantDiscountShare: money(split.restaurantShare),
            },
        };
    });
});
