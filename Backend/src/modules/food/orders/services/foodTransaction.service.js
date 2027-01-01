import { Prisma } from '@prisma/client';
import { prisma } from '../../../../config/prisma.js';
import { toFoodTransaction } from '../order.mapper.js';
import { resolveDiscountSplitByCoupon } from '../../shared/discountSplit.util.js';
import { offersOnOrder } from '../../shared/orderOffers.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const rawLines = (orderDoc) =>
  Array.isArray(orderDoc?.items)
    ? orderDoc.items
    : Array.isArray(orderDoc?.pricing?.items)
      ? orderDoc.pricing.items
      : [];

/**
 * How much of the subtotal is Quick Spicy's: customer price minus the
 * restaurant's price, over every line. Admin price rules and the commission
 * added to the menu price. Negative when prices were lowered.
 * Lines from before price rules have no `basePrice` and count as no markup.
 */
export function priceMarkupOf(orderDoc) {
  let total = 0;
  for (const line of rawLines(orderDoc)) {
    if (line?.basePrice === undefined || line?.basePrice === null) continue;
    const qty = Number(line?.quantity ?? 1) || 1;
    total += ((Number(line.price) || 0) - (Number(line.basePrice) || 0)) * qty;
  }
  return Math.round(total * 100) / 100;
}

/** The commission in the customer's prices, over every freshly priced line. */
export function commissionOnTopOf(lines) {
  return round2((lines || []).reduce(
    (sum, line) => sum + (Number(line?.commissionOnTop) || 0) * (Number(line?.quantity ?? 1) || 1),
    0,
  ));
}

/**
 * Who gets what of an order, from its charges and lines: the money columns of
 * its transaction. Used when the order is placed and again when it is edited.
 */
async function splitOf(order) {
  const totalCustomerPaid = Number(order.total) || 0;
  const riderShare = Number(order.riderEarning) || 0;
  // Part of riderShare, and paid by the customer on top of the fees.
  const tipAmount = Number(order.tipAmount) || 0;

  // Taken from the restaurant: only on orders from before commission was added
  // to the menu price. `commissionOnTop` is inside the price markup below.
  const restaurantCommission = Number(order.restaurantCommission) || 0;
  const commissionOnTop = Number(order.commissionOnTop) || 0;

  const discount = Number(order.discount) || 0;
  const subtotal = Number(order.subtotal) || 0;
  const packagingFee = Number(order.packagingFee) || 0;
  const platformFee = Number(order.platformFee) || 0;
  const deliveryFee = Number(order.deliveryFee) || 0;
  const deliveryFeeGst = Number(order.deliveryFeeGst) || 0;
  const tax = Number(order.tax) || 0;

  // The markup is Quick Spicy's: the restaurant is paid its own prices, whole.
  const priceMarkupAmount = priceMarkupOf(order);
  let restaurantNet = subtotal - priceMarkupAmount + packagingFee - restaurantCommission;
  let platformNetProfit =
    platformFee + deliveryFee + deliveryFeeGst + restaurantCommission + priceMarkupAmount
    // Net of the tip: it goes from the customer to the rider, so it is neither
    // our income nor our cost.
    - (riderShare - tipAmount)
    // The paise left off the bill (orders/roundOff.js) come out of our share.
    - (Number(order.roundOff) || 0);
  let adminDiscountShare = 0;
  let restaurantDiscountShare = 0;
  let discountAdminBearPercentage = 0;
  let discountRestaurantBearPercentage = 0;

  // Discount attribution goes through the shared split util (single source of truth).
  const couponCode = order.couponCode;
  // Each offer has its own split. A waived delivery fee is not in it: that fee
  // was never charged, so it is already missing from the platform's income.
  const appliedOffers = [];
  for (const offer of offersOnOrder(order)) {
    const split = await resolveDiscountSplitByCoupon({ couponCode: offer.code, discount: offer.discount });
    appliedOffers.push({ ...offer, adminShare: split.adminDiscountShare, restaurantShare: split.restaurantDiscountShare });
    adminDiscountShare = round2(adminDiscountShare + split.adminDiscountShare);
    restaurantDiscountShare = round2(restaurantDiscountShare + split.restaurantDiscountShare);
  }
  if (discount > 0 && appliedOffers.length) {
    discountAdminBearPercentage = round2((adminDiscountShare / discount) * 100);
    discountRestaurantBearPercentage = round2(100 - discountAdminBearPercentage);
  }
  restaurantNet -= restaurantDiscountShare;
  platformNetProfit -= adminDiscountShare;

  restaurantNet = Math.round((Number(restaurantNet) || 0) * 100) / 100;
  platformNetProfit = Math.round((Number(platformNetProfit) || 0) * 100) / 100;

  return {
    paymentMethod: order.paymentMethod || 'cash',
    status: order.paymentStatus === 'paid' ? 'captured' : 'pending',
    paymentStatusLabel: String(order.paymentStatus || 'cod_pending'),
    amountDue: Number(order.paymentAmountDue ?? totalCustomerPaid) || 0,

    subtotal,
    tax,
    packagingFee,
    deliveryFee,
    deliveryFeeGst,
    platformFee,
    restaurantCommission,
    discount,
    couponCode: couponCode ? String(couponCode).toUpperCase() : null,
    appliedOffers: appliedOffers.length ? appliedOffers : undefined,
    total: totalCustomerPaid,

    totalCustomerPaid,
    restaurantShare: Math.max(0, restaurantNet),
    commissionAmount: round2(restaurantCommission + commissionOnTop),
    commissionOnTop,
    riderShare,
    platformNetProfit,
    priceMarkupAmount,
    taxAmount: tax,
    adminDiscountShare,
    restaurantDiscountShare,
    discountAdminBearPercentage,
    discountRestaurantBearPercentage,
  };
}

/**
 * The money record of an order an admin edited, in line with the order again.
 * `order` is the order row as saved, with its items. Runs in the caller's
 * transaction, and returns the record's new platform profit.
 */
export async function recomputeTransaction(order, { note, adminId }, tx) {
  const split = await splitOf(order);
  if (!(await tx.foodTransaction.findUnique({ where: { orderId: String(order.id) }, select: { id: true } }))) return split.platformNetProfit;
  await tx.foodTransaction.update({
    where: { orderId: String(order.id) },
    data: {
      ...split,
      appliedOffers: split.appliedOffers ?? Prisma.DbNull,
      history: {
        create: [{
          kind: 'order_edited', amount: split.total, at: new Date(), note,
          recordedByRole: 'ADMIN', recordedById: adminId ? String(adminId) : null,
        }],
      },
    },
  });
  return split.platformNetProfit;
}

/**
 * Creates the initial 'pending' transaction when an order is created.
 */
export async function createInitialTransaction(order) {
  if (!order) return null;

  const split = await splitOf(order);
  const orderId = String(order.id);

  const transaction = await prisma.foodTransaction.create({
    data: {
      ...split,
      orderId,
      userId: String(order.userId),
      restaurantId: String(order.restaurantId),
      deliveryPartnerId: order.dispatchDeliveryPartnerId || null,
      gatewayProvider: 'razorpay',
      razorpayOrderId: order.razorpayOrderId || null,
      razorpayPaymentId: order.razorpayPaymentId || null,
      razorpaySignature: order.razorpaySignature || null,
      qr: order.qr || undefined,
      currency: String(order.currency || 'INR'),

      history: {
        create: [
          { kind: 'created', amount: split.total, note: 'Initial transaction created with order' },
        ],
      },
    },
    include: { history: true },
  });

  // Link back to the order. Failure here must not fail the transaction.
  await prisma.foodOrder
    .update({ where: { id: orderId }, data: { transactionId: transaction.id } })
    .catch(() => {});

  return toFoodTransaction(transaction);
}

/**
 * Update transaction status (captured, settled, …) and append to history.
 */
export async function updateTransactionStatus(orderId, kind, details = {}) {
  const transaction = await prisma.foodTransaction.findUnique({
    where: { orderId: String(orderId) },
  });
  if (!transaction) return null;

  const updated = await prisma.foodTransaction.update({
    where: { id: transaction.id },
    data: {
      ...(details.status ? { status: details.status } : {}),
      ...(details.razorpayPaymentId ? { razorpayPaymentId: details.razorpayPaymentId } : {}),
      ...(details.razorpaySignature ? { razorpaySignature: details.razorpaySignature } : {}),
      history: {
        create: [
          {
            kind,
            amount: transaction.totalCustomerPaid,
            at: new Date(),
            note: details.note || `Transaction updated: ${kind}`,
            recordedByRole: details.recordedByRole || 'SYSTEM',
            recordedById: details.recordedById ? String(details.recordedById) : null,
          },
        ],
      },
    },
    include: { history: true },
  });

  return toFoodTransaction(updated);
}

/**
 * Set the rider on the transaction when an order is accepted.
 */
export async function updateTransactionRider(orderId, riderId) {
  const { count } = await prisma.foodTransaction.updateMany({
    where: { orderId: String(orderId) },
    data: { deliveryPartnerId: String(riderId) },
  });
  if (count === 0) return null;

  return getTransactionByOrder(orderId);
}

/** Fetch the split for one order, in the nested shape callers read. */
export async function getTransactionByOrder(orderId) {
  const row = await prisma.foodTransaction.findUnique({
    where: { orderId: String(orderId) },
    include: { history: { orderBy: { at: 'desc' } } },
  });
  return row ? toFoodTransaction(row) : null;
}

/**
 * Mark the restaurant settled in the finance record.
 */
export async function settleRestaurant(orderId, adminId) {
  return updateTransactionStatus(orderId, 'settled', {
    status: 'captured', // Ensure it is captured even if it was pending cash
    note: 'Restaurant payout settled by admin',
    recordedByRole: 'ADMIN',
    recordedById: adminId,
  });
}
