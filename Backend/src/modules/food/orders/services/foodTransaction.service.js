import { prisma } from '../../../../config/prisma.js';
import { toFoodTransaction } from '../order.mapper.js';
import { resolveDiscountSplitByCoupon } from '../../shared/discountSplit.util.js';
import { offersOnOrder } from '../../shared/orderOffers.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const RESTAURANT_COMMISSION_CACHE_MS = 60 * 1000;
let restaurantCommissionRulesCache = null;
let restaurantCommissionRulesLoadedAt = 0;

async function getActiveRestaurantCommissionRules() {
  const now = Date.now();
  if (
    restaurantCommissionRulesCache &&
    now - restaurantCommissionRulesLoadedAt < RESTAURANT_COMMISSION_CACHE_MS
  ) {
    return restaurantCommissionRulesCache;
  }

  const list = await prisma.foodRestaurantCommission.findMany({ where: { status: true } });
  restaurantCommissionRulesCache = list || [];
  restaurantCommissionRulesLoadedAt = now;
  return restaurantCommissionRulesCache;
}

/**
 * How a restaurant is billed, cached briefly.
 *
 * Read on every order, changed rarely, and a stale value for up to a minute
 * only means one order bills the way it did a moment ago -- the same trade the
 * commission rule cache already makes.
 */
const billingModeCache = new Map(); // restaurantId -> { mode, at }

async function getRestaurantBillingMode(restaurantId) {
  const hit = billingModeCache.get(restaurantId);
  if (hit && Date.now() - hit.at < RESTAURANT_COMMISSION_CACHE_MS) return hit.mode;

  const row = await prisma.foodRestaurant.findUnique({
    where: { id: restaurantId },
    select: { billingMode: true },
  });
  const mode = row?.billingMode || 'commission_overall';
  // Bounded: a deployment has tens of restaurants, not tens of thousands, but
  // this never grows past the cache window either way.
  if (billingModeCache.size > 2000) billingModeCache.clear();
  billingModeCache.set(restaurantId, { mode, at: Date.now() });
  return mode;
}

/** Per-dish rates for one restaurant, keyed by item id. */
const itemRulesCache = new Map(); // restaurantId -> { map, at }

async function getItemCommissionRules(restaurantId) {
  const hit = itemRulesCache.get(restaurantId);
  if (hit && Date.now() - hit.at < RESTAURANT_COMMISSION_CACHE_MS) return hit.map;

  const rows = await prisma.foodItemCommission.findMany({
    where: { restaurantId, status: true },
    select: { itemId: true, commissionType: true, commissionValue: true },
  });
  const map = new Map(rows.map((r) => [String(r.itemId), r]));
  if (itemRulesCache.size > 2000) itemRulesCache.clear();
  itemRulesCache.set(restaurantId, { map, at: Date.now() });
  return map;
}

export function computeRestaurantCommissionAmount(baseAmount, rule) {
  const safeBase = Math.max(0, Number(baseAmount) || 0);
  if (!Number.isFinite(safeBase) || safeBase < 0) return 0;

  // The nested defaultCommission subdoc is two columns now; the legacy shape is
  // still accepted so a caller passing an old object keeps working.
  const commissionType = rule?.commissionType || rule?.defaultCommission?.type || 'percentage';
  const commissionValue = Math.max(
    0,
    Number(rule?.commissionValue ?? rule?.defaultCommission?.value ?? 0) || 0
  );

  let commissionAmount = 0;
  if (commissionType === 'percentage') {
    commissionAmount = safeBase * (commissionValue / 100);
  } else if (commissionType === 'amount') {
    commissionAmount = commissionValue;
  }

  // Round to 2 decimals and clamp to [0, base]
  commissionAmount = Math.round((commissionAmount || 0) * 100) / 100;
  commissionAmount = Math.max(0, Math.min(commissionAmount, safeBase));

  return { commissionAmount, commissionType, commissionValue, baseAmount: safeBase };
}

/**
 * Dish-mode commission: every line at its own rate. A restaurant pays by its
 * own rate or by dish rates, never both, so a dish without a rate earns nothing
 * here; the Billing screen will not turn this mode on while one is missing.
 *
 * Pure and exported so the arithmetic can be tested without a database --
 * getting this wrong bills a restaurant the wrong amount on every order, and
 * the rest of the function is lookups.
 */
export function sumItemCommissions(lines, itemRules, cap = Infinity) {
  let total = 0;
  for (const line of lines) {
    const lineBase = (Number(line?.price) || 0) * (Number(line?.quantity) || 0);
    const rule = itemRules?.get(String(line?.itemId));
    if (!rule) continue;
    total += computeRestaurantCommissionAmount(lineBase, rule).commissionAmount;
  }
  total = Math.round(total * 100) / 100;
  // Never bill more commission than the order was worth.
  return Math.max(0, Math.min(total, Number.isFinite(cap) ? cap : total));
}

const rawLines = (orderDoc) =>
  Array.isArray(orderDoc?.items)
    ? orderDoc.items
    : Array.isArray(orderDoc?.pricing?.items)
      ? orderDoc.pricing.items
      : [];

/** Order lines, from whichever shape the caller has, at the restaurant's prices. */
function orderLines(orderDoc) {
  return rawLines(orderDoc)
    .map((line) => ({
      itemId: String(line?.itemId ?? line?.id ?? ''),
      // The restaurant's own price for the line: commission is charged on
      // what the restaurant charged, not on an admin price-rule markup.
      // variantPrice wins where a variant was chosen, matching the line.
      price: Number(line?.baseVariantPrice ?? line?.variantPrice ?? line?.price ?? 0) || 0,
      quantity: Number(line?.quantity ?? 1) || 1,
    }))
    .filter((line) => line.itemId);
}

/**
 * How much of the subtotal is admin price-rule markup: customer price minus
 * the restaurant's price, over every line. Negative when prices were lowered.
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

/**
 * Commission for one order, according to how the restaurant is billed.
 *
 * commission_overall  one rate against the subtotal
 * commission_dish     each line at its own rate, never the restaurant's
 * subscription        nothing per order; the restaurant pays a monthly plan
 *
 * Everything downstream -- the order column, the transaction, the payout and
 * the dashboards -- reads this one function, so the mode only has to be
 * honoured here.
 */
export async function getRestaurantCommissionSnapshot(orderDoc) {
  // Two shapes reach this: a saved order row, which has `subtotal` as a
  // column, and the in-flight draft from createOrder, which carries it under
  // `pricing`. Only the first was read, so every order priced its commission
  // off a base of 0 and stored 0 in food_orders.restaurantCommission -- and
  // platformProfit, computed from it at creation, was understated by the same
  // amount.
  // Commission is on the restaurant's own prices, so admin price-rule markup
  // comes off the subtotal first.
  const baseAmount = Math.max(
    0,
    (Number(orderDoc?.subtotal ?? orderDoc?.pricing?.subtotal ?? 0) || 0) - priceMarkupOf(orderDoc),
  );
  const restaurantIdRaw = orderDoc?.restaurantId ?? null;

  const empty = {
    commissionAmount: 0,
    commissionType: 'percentage',
    commissionValue: 0,
    baseAmount,
    billingMode: 'commission_overall',
  };

  if (!restaurantIdRaw) return empty;
  const restaurantId = String(restaurantIdRaw);

  const billingMode = await getRestaurantBillingMode(restaurantId);

  // The restaurant pays a monthly plan instead. Charging commission as well
  // would bill them twice for the same order.
  if (billingMode === 'subscription') {
    return { ...empty, billingMode };
  }

  if (billingMode === 'commission_dish') {
    const perItem = await getItemCommissionRules(restaurantId);
    return {
      commissionAmount: sumItemCommissions(orderLines(orderDoc), perItem, baseAmount),
      commissionType: 'per_item',
      commissionValue: 0,
      baseAmount,
      billingMode,
    };
  }

  const rules = await getActiveRestaurantCommissionRules();
  const rule = rules.find((r) => String(r.restaurantId) === restaurantId) || null;

  if (!rule) return { ...empty, billingMode };

  return { ...computeRestaurantCommissionAmount(baseAmount, rule), billingMode };
}

/**
 * Creates the initial 'pending' transaction when an order is created.
 */
export async function createInitialTransaction(order) {
  if (!order) return null;

  const { commissionAmount = 0 } = await getRestaurantCommissionSnapshot(order).catch(() => ({
    commissionAmount: 0,
  }));

  const totalCustomerPaid = Number(order.total) || 0;
  const riderShare = Number(order.riderEarning) || 0;
  // Part of riderShare, and paid by the customer on top of the fees.
  const tipAmount = Number(order.tipAmount) || 0;

  // Prefer the commission already computed and stored on the order (source of truth
  // for this order); fall back to the rule snapshot for older orders.
  const restaurantCommissionFromOrder = Number(order.restaurantCommission);
  const restaurantCommission =
    Number.isFinite(restaurantCommissionFromOrder) && restaurantCommissionFromOrder > 0
      ? restaurantCommissionFromOrder
      : Number(commissionAmount) || 0;

  const discount = Number(order.discount) || 0;
  const subtotal = Number(order.subtotal) || 0;
  const packagingFee = Number(order.packagingFee) || 0;
  const platformFee = Number(order.platformFee) || 0;
  const deliveryFee = Number(order.deliveryFee) || 0;
  const deliveryFeeGst = Number(order.deliveryFeeGst) || 0;
  const tax = Number(order.tax) || 0;

  // Price-rule markup is Quick Spicy's: the restaurant is paid on its own prices.
  const priceMarkupAmount = priceMarkupOf(order);
  let restaurantNet = subtotal - priceMarkupAmount + packagingFee - restaurantCommission;
  let platformNetProfit =
    platformFee + deliveryFee + deliveryFeeGst + restaurantCommission + priceMarkupAmount
    // Net of the tip: it goes from the customer to the rider, so it is neither
    // our income nor our cost.
    - (riderShare - tipAmount);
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

  const orderId = String(order.id);

  const transaction = await prisma.foodTransaction.create({
    data: {
      orderId,
      userId: String(order.userId),
      restaurantId: String(order.restaurantId),
      deliveryPartnerId: order.dispatchDeliveryPartnerId || null,
      paymentMethod: order.paymentMethod || 'cash',
      status: order.paymentStatus === 'paid' ? 'captured' : 'pending',

      paymentStatusLabel: String(order.paymentStatus || 'cod_pending'),
      amountDue: Number(order.paymentAmountDue ?? totalCustomerPaid) || 0,
      gatewayProvider: 'razorpay',
      razorpayOrderId: order.razorpayOrderId || null,
      razorpayPaymentId: order.razorpayPaymentId || null,
      razorpaySignature: order.razorpaySignature || null,
      qr: order.qr || undefined,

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
      currency: String(order.currency || 'INR'),

      totalCustomerPaid,
      restaurantShare: Math.max(0, restaurantNet),
      commissionAmount: restaurantCommission,
      riderShare,
      platformNetProfit,
      priceMarkupAmount,
      taxAmount: tax,
      adminDiscountShare,
      restaurantDiscountShare,
      discountAdminBearPercentage,
      discountRestaurantBearPercentage,

      history: {
        create: [
          { kind: 'created', amount: totalCustomerPaid, note: 'Initial transaction created with order' },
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
