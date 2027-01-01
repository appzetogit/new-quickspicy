import { Prisma } from '@prisma/client';
import { prisma } from '../../../../config/prisma.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../../core/auth/errors.js';
import { recordTransaction } from '../../../../core/payments/transaction.service.js';
import { logger } from '../../../../utils/logger.js';
import { isId } from '../../../../utils/helpers.js';
import { checkOfferEligibility, computeDeliveryDiscount, computeOfferDiscount, coveredLines, isDishRestricted, isFreeDelivery } from '../../shared/offerRules.js';
import { assertCodAllowedForTotal, assertItemQuantities, loadOrderLimits } from '../../shared/orderLimits.js';
import { offersOnOrder } from '../../shared/orderOffers.js';
import { fromFoodTypeColumn } from '../../shared/foodType.util.js';
import { restaurantGstRate } from '../../restaurant/restaurantGst.js';
import { orderItemRow, resolveOrderCartItems } from '../helpers/order-cart-items.helper.js';
import { roundDownTotal } from '../roundOff.js';
import { commissionOnTopOf, priceMarkupOf, recomputeTransaction } from './foodTransaction.service.js';
import { loadActiveFeeSettings, resolveUserDeliveryFee } from './order-pricing.service.js';
import { releaseCouponUsageWith } from './order.service.js';
import {
  BEFORE_PICKUP_STATUSES, buildOrderIdentityFilter, notifyOwnersActionableAlert, notifyOwnersSafely, pushStatusHistory,
} from './order.helpers.js';

/**
 * An admin changing what is in a customer's order (client's request, 1 Jan 2027).
 *
 * Until a rider has picked it up, dishes can be removed, added and their
 * quantity changed. A dish already on the order keeps the price the customer
 * agreed to; an added one is charged today's menu price. Everything else on the
 * bill follows: GST, offers, free delivery, the whole-rupee total, and who gets
 * what.
 *
 * Money already paid:
 *  - cash on delivery: the rider simply collects the new amount;
 *  - paid from the wallet: a lower total goes back to the wallet, a higher one
 *    leaves the difference for the rider to collect in cash;
 *  - paid online: a lower total goes to the customer's wallet; a higher one is
 *    refused, as the customer cannot be charged again.
 */

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const paise = (n) => Math.round((Number(n) || 0) * 100);
const rupees = (n) => `₹${Number.isInteger(Number(n)) ? Number(n) : Number(n).toFixed(2)}`;
const nameOf = (line) => `${line.name}${line.variantName ? ` (${line.variantName})` : ''}`;
const isCash = (method) => method === 'cash';

const CHANGED_MESSAGE = 'This order just changed. Open it again and redo the edit.';

const editInclude = {
  items: true,
  restaurant: { select: { id: true, restaurantName: true, zoneId: true, freeDeliveryAbove: true, gstRegistered: true, gstRate: true } },
  refundLegs: { select: { id: true } },
};

/** Why this order cannot be edited, or null. */
export function editRefusal(order) {
  if (order.orderStatus === 'pending_payment') return 'This order is still waiting for its online payment';
  if (!BEFORE_PICKUP_STATUSES.includes(order.orderStatus) || order.pickedUpAt) {
    return 'An order can only be edited before the rider picks it up';
  }
  if (order.refundLegs?.length) return 'This order already has a refund, so it can no longer be edited';
  const settled = isCash(order.paymentMethod)
    ? order.paymentStatus === 'cod_pending'
    : ['wallet', 'razorpay'].includes(order.paymentMethod) && order.paymentStatus === 'paid';
  return settled ? null : 'The payment of this order is not in a state that can be edited';
}

async function loadOrder(orderId) {
  const order = await prisma.foodOrder.findFirst({ where: buildOrderIdentityFilter(orderId), include: editInclude });
  if (!order) throw new NotFoundError('Order not found');
  return order;
}

/** What the order's lines are for its offers: their category, or that they are an add-on. */
async function offerLines(lines) {
  const ids = [...new Set(lines.map((l) => String(l.itemId)))];
  const [foods, addons] = await Promise.all([
    prisma.foodItem.findMany({ where: { id: { in: ids } }, select: { id: true, categoryName: true } }),
    prisma.foodAddon.findMany({ where: { id: { in: ids } }, select: { id: true } }),
  ]);
  const categories = new Map(foods.map((f) => [f.id, f.categoryName || '']));
  const addonIds = new Set(addons.map((a) => a.id));
  return lines.map((l) => ({
    itemId: l.itemId, name: l.name, price: Number(l.price), quantity: l.quantity,
    categoryName: categories.get(String(l.itemId)) || '', isAddon: addonIds.has(String(l.itemId)),
  }));
}

/**
 * The delivery fee before any free-delivery offer. The fee charged stays (the
 * trip is the same), unless the edit takes the order across the restaurant's
 * "free delivery above".
 */
async function deliveryFeeFor(order, subtotal) {
  const charged = round2(Number(order.deliveryFee) + offersOnOrder(order).reduce((sum, o) => sum + (Number(o.deliveryDiscount) || 0), 0));
  const freeAbove = order.restaurant?.freeDeliveryAbove == null ? Infinity : Number(order.restaurant.freeDeliveryAbove);
  if (subtotal >= freeAbove) return 0;
  if (Number(order.subtotal) < freeAbove || charged > 0) return charged;
  const fees = await loadActiveFeeSettings(order.zoneId || order.restaurant?.zoneId || null);
  return round2(resolveUserDeliveryFee(fees, { subtotal, distanceKm: order.distanceKm == null ? null : Number(order.distanceKm) }).deliveryFee);
}

/**
 * The order's own offers on the new lines. Only what the edit can change is
 * judged again (the dishes, their number, the minimum order): the customer
 * earned the rest when they ordered, even if the offer has ended since.
 */
async function offersFor(order, lines, subtotal, fullDeliveryFee) {
  const kept = [];
  const dropped = [];
  let discount = 0;
  let deliveryFee = fullDeliveryFee;
  const current = offersOnOrder(order);
  const rows = current.length
    ? await prisma.foodOffer.findMany({ where: { couponCode: { in: current.map((o) => o.code) } } })
    : [];
  const described = rows.length ? await offerLines(lines) : [];
  for (const was of current) {
    const offer = rows.find((o) => o.couponCode === was.code);
    const left = round2(subtotal - discount);
    let off; let deliveryOff;
    if (offer) {
      const { itemIds, categoryNames, maxDiscountedQuantity, maxQuantityPerDish, minOrderValue } = offer;
      const verdict = checkOfferEligibility({
        offer: { status: 'active', itemIds, categoryNames, maxDiscountedQuantity, maxQuantityPerDish, minOrderValue },
        subtotal, lines: described,
      });
      if (!verdict.ok) {
        dropped.push({ code: was.code, message: verdict.message });
        continue;
      }
      if (isFreeDelivery(offer) && deliveryFee <= 0) {
        dropped.push({ code: was.code, message: 'Delivery is already free' });
        continue;
      }
      const covered = isDishRestricted(offer)
        ? round2(coveredLines(offer, described).reduce((sum, l) => sum + l.price * l.quantity, 0))
        : subtotal;
      off = Math.min(computeOfferDiscount(offer, covered), left);
      deliveryOff = round2(computeDeliveryDiscount(offer, deliveryFee));
    } else {
      // The offer was deleted since: what it gave stays, up to the food's price.
      off = Math.min(Number(was.discount) || 0, left);
      deliveryOff = Math.min(Number(was.deliveryDiscount) || 0, deliveryFee);
    }
    discount = round2(discount + off);
    deliveryFee = round2(deliveryFee - deliveryOff);
    kept.push({ code: was.code, type: was.type, discount: off, deliveryDiscount: deliveryOff });
  }
  return { kept, dropped, discount, deliveryFee };
}

/** How the new total is paid, and what goes back to the customer's wallet. */
function paymentFor(order, total, limits) {
  const before = Number(order.total);
  let wallet = paise(order.walletAmount);
  let online = paise(order.onlineAmount);
  // Orders from before split payments hold no parts.
  if (!wallet && !online && order.paymentMethod === 'wallet') wallet = paise(before);
  if (!wallet && !online && order.paymentMethod === 'razorpay') online = paise(before);

  const prepaid = wallet + online;
  const due = paise(total);
  if (due > prepaid && online > 0) {
    throw new ValidationError(
      `This order was paid online (${rupees(before)}), so its total cannot go up to ${rupees(total)}. Swap for something of the same price or less, or ask the customer to place a second order.`,
    );
  }
  const backPaise = Math.max(0, prepaid - due);
  // From the wallet part first: it only ever came from the wallet.
  const fromWallet = Math.min(backPaise, wallet);
  wallet -= fromWallet;
  online -= backPaise - fromWallet;
  const collect = due - wallet - online;
  if (collect > 0 && total > before) assertCodAllowedForTotal(collect / 100, limits);

  let method = order.paymentMethod;
  if (collect > 0) method = 'cash';
  else if (isCash(method)) method = 'wallet';
  return {
    method,
    status: collect > 0 ? 'cod_pending' : 'paid',
    amountDue: collect > 0 ? collect / 100 : total,
    walletAmount: wallet / 100,
    onlineAmount: online / 100,
    toWallet: backPaise / 100,
    collect: collect / 100,
    collectBefore: isCash(order.paymentMethod) ? Math.max(0, paise(before) - prepaid) / 100 : 0,
  };
}

/** What changed, in words: "Removed 1 x Dal; Naan 2 → 3; added 1 x Lassi". */
function describeChanges(order, lines) {
  const parts = [];
  for (const was of order.items) {
    const now = lines.find((l) => l.id === was.id);
    if (!now) parts.push(`removed ${was.quantity} x ${nameOf(was)}`);
    else if (now.quantity !== was.quantity) parts.push(`${nameOf(was)} ${was.quantity} → ${now.quantity}`);
  }
  for (const line of lines) if (!line.id) parts.push(`added ${line.quantity} x ${nameOf(line)}`);
  const text = parts.join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const quantityOf = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new ValidationError('Quantity must be 1 or more');
  return n;
};

/**
 * The order as it would be with these lines. `items` is the whole new order:
 * `{ lineId, quantity }` keeps a line, `{ itemId, variantId, addons, quantity,
 * notes }` adds a dish; a line left out is removed.
 */
async function planEdit(order, items) {
  const refusal = editRefusal(order);
  if (refusal) throw new ValidationError(refusal);
  const asked = Array.isArray(items) ? items : [];
  if (!asked.length) throw new ValidationError('Keep at least one dish. To remove everything, cancel the order.');
  if (asked.length > 100) throw new ValidationError('Too many lines');

  const seen = new Set();
  const kept = [];
  const wanted = [];
  for (const entry of asked) {
    const quantity = quantityOf(entry?.quantity);
    if (entry.lineId) {
      const line = order.items.find((i) => i.id === String(entry.lineId));
      if (!line || seen.has(line.id)) throw new ConflictError(CHANGED_MESSAGE);
      seen.add(line.id);
      kept.push({ ...line, quantity });
    } else {
      wanted.push({
        itemId: entry?.itemId, variantId: entry?.variantId || '', quantity,
        addons: Array.isArray(entry?.addons) ? entry.addons : [],
        notes: String(entry?.notes || '').trim().slice(0, 300),
      });
    }
  }
  const added = wanted.length ? await resolveOrderCartItems(order.restaurantId, wanted) : [];
  const lines = [...kept, ...added];
  const changes = describeChanges(order, lines);
  if (!changes) throw new ValidationError('Nothing has been changed');
  const limits = await loadOrderLimits();
  assertItemQuantities(lines, limits);

  const subtotal = round2(lines.reduce((sum, l) => sum + Number(l.price) * l.quantity, 0));
  const offers = await offersFor(order, lines, subtotal, await deliveryFeeFor(order, subtotal));
  const gstRate = order.gstRate == null ? restaurantGstRate(order.restaurant) : Number(order.gstRate);
  const tax = round2(Math.max(0, subtotal - offers.discount) * (gstRate / 100));
  const exact = round2(
    Math.max(0, subtotal + Number(order.packagingFee) + offers.deliveryFee + Number(order.deliveryFeeGst) + Number(order.platformFee) + tax - offers.discount)
    + Number(order.tipAmount),
  );
  const { total, roundOff } = roundDownTotal(exact);
  if (!(total > 0)) throw new ValidationError('Order total must be greater than zero');

  // Lines do not store their commission, so the kept share of the order's
  // commission goes by their share of the markup it is part of.
  const oldMarkup = priceMarkupOf(order);
  const keptMarkup = priceMarkupOf({ items: kept });
  const commissionOnTop = round2(
    (oldMarkup ? (Number(order.commissionOnTop) * keptMarkup) / oldMarkup : 0) + commissionOnTopOf(added),
  );

  const codes = offers.kept.map((o) => o.code);
  return {
    kept,
    added,
    removedIds: order.items.filter((i) => !seen.has(i.id)).map((i) => i.id),
    changes,
    dropped: offers.dropped,
    payment: paymentFor(order, total, limits),
    data: {
      subtotal,
      discount: offers.discount,
      couponCode: (offers.kept.find((o) => o.discount > 0)?.code || codes[0]) ?? null,
      appliedOffers: offers.kept,
      deliveryFee: offers.deliveryFee,
      gstRate,
      tax,
      total,
      roundOff,
      priceMarkupAmount: priceMarkupOf({ items: lines }),
      commissionOnTop,
    },
  };
}

const billOf = (o) => Object.fromEntries(
  ['subtotal', 'discount', 'tax', 'packagingFee', 'deliveryFee', 'platformFee', 'tipAmount', 'roundOff', 'total'].map((k) => [k, Number(o[k]) || 0]),
);

const previewOf = (order, plan) => ({
  before: billOf(order),
  after: billOf({ ...order, ...plan.data }),
  changes: plan.changes,
  offersRemoved: plan.dropped,
  payment: {
    method: plan.payment.method,
    toWallet: plan.payment.toWallet,
    collect: plan.payment.collect,
    collectBefore: plan.payment.collectBefore,
  },
});

/** The bill these lines would make, without saving anything. */
export async function previewOrderEdit(orderId, { items } = {}) {
  const order = await loadOrder(orderId);
  return previewOf(order, await planEdit(order, items));
}

/** The order's lines and every dish that can be added, at the customer's price. */
export async function getOrderEditOptions(orderId) {
  const order = await loadOrder(orderId);
  const refusal = editRefusal(order);
  const lines = order.items.map((i) => ({
    lineId: i.id,
    name: i.name,
    variantName: i.variantName,
    price: Number(i.price),
    quantity: i.quantity,
    addons: (Array.isArray(i.addons) ? i.addons : []).map((a) => a?.name || a).filter(Boolean),
    notes: i.notes,
  }));
  const base = { orderId: order.id, displayId: order.order_id || order.id, restaurantName: order.restaurant?.restaurantName || '', refusal, lines, bill: billOf(order) };
  if (refusal) return { ...base, dishes: [] };

  const [foods, addons] = await Promise.all([
    prisma.foodItem.findMany({
      where: { restaurantId: order.restaurantId, approvalStatus: 'approved', isAvailable: true },
      select: {
        id: true, name: true, categoryName: true, foodType: true,
        variants: { select: { id: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
      },
      orderBy: { name: 'asc' },
    }),
    prisma.foodAddon.findMany({
      where: { restaurantId: order.restaurantId, isDeleted: false, approvalStatus: 'approved', isAvailable: true },
      select: { id: true, foodIds: true, published: true },
    }),
  ]);
  const asked = foods.flatMap((f) => {
    const fitting = addons
      .filter((a) => a.published?.name && (!a.foodIds?.length || a.foodIds.map(String).includes(f.id)))
      .map((a) => ({ addonId: a.id }));
    return (f.variants.length ? f.variants.map((v) => v.id) : ['']).map((variantId) => ({ itemId: f.id, variantId, quantity: 1, addons: fitting }));
  });
  // Priced by the same code that prices a cart.
  const priced = asked.length ? await resolveOrderCartItems(order.restaurantId, asked) : [];
  const dishes = new Map(foods.map((f) => [f.id, {
    itemId: f.id, name: f.name, category: f.categoryName || '', foodType: fromFoodTypeColumn(f.foodType), options: [],
  }]));
  for (const line of priced) {
    dishes.get(line.itemId).options.push({
      variantId: line.variantId,
      variantName: line.variantName,
      price: line.variantPrice,
      addons: line.addons.map((a) => ({ addonId: a.addonId, name: a.name, price: a.price })),
    });
  }
  return { ...base, dishes: [...dishes.values()] };
}

/**
 * Save the edit. `expectedTotal` is the new total the admin was shown: if
 * prices moved since, nothing is saved.
 */
export async function editOrderItems(orderId, { items, reason = '', expectedTotal } = {}, adminId) {
  const order = await loadOrder(orderId);
  const plan = await planEdit(order, items);
  if (expectedTotal == null || paise(expectedTotal) !== paise(plan.data.total)) {
    throw new ConflictError(`The new total is now ${rupees(plan.data.total)}. Check the bill and save again.`);
  }
  const why = String(reason || '').trim().slice(0, 300);
  const { payment } = plan;
  const note = [
    `Order edited by admin: ${plan.changes}`,
    `total ${rupees(order.total)} → ${rupees(plan.data.total)}`,
    ...(payment.toWallet > 0 ? [`${rupees(payment.toWallet)} returned to the customer's wallet`] : []),
    ...(plan.dropped.length ? [`offer ${plan.dropped.map((d) => d.code).join(', ')} no longer applies`] : []),
    ...(why ? [`reason: ${why}`] : []),
  ].join('. ');

  await prisma.$transaction(async (tx) => {
    // One change at a time per order, and only to the order that was priced: a
    // pickup, a cancellation or another admin's edit in between stops it.
    await tx.$queryRaw`SELECT "id" FROM "food_orders" WHERE "id" = ${order.id} FOR UPDATE`;
    const now = await tx.foodOrder.findUnique({ where: { id: order.id }, include: editInclude });
    const shape = (o) => JSON.stringify([
      o.items.map((i) => `${i.id}:${i.quantity}`).sort(), paise(o.total), paise(o.tipAmount), paise(o.walletAmount), paise(o.onlineAmount), o.paymentMethod, o.paymentStatus,
    ]);
    if (!now || editRefusal(now) || shape(now) !== shape(order)) throw new ConflictError(CHANGED_MESSAGE);

    if (plan.removedIds.length) await tx.orderItem.deleteMany({ where: { id: { in: plan.removedIds } } });
    for (const line of plan.kept) {
      const was = order.items.find((i) => i.id === line.id);
      if (was.quantity !== line.quantity) await tx.orderItem.update({ where: { id: line.id }, data: { quantity: line.quantity } });
    }
    if (plan.added.length) await tx.orderItem.createMany({ data: plan.added.map((l) => ({ ...orderItemRow(l), orderId: order.id })) });

    const saved = await tx.foodOrder.update({
      where: { id: order.id },
      data: {
        ...plan.data,
        appliedOffers: plan.data.appliedOffers.length ? plan.data.appliedOffers : Prisma.DbNull,
        paymentMethod: payment.method,
        paymentStatus: payment.status,
        paymentAmountDue: payment.amountDue,
        walletAmount: payment.walletAmount,
        onlineAmount: payment.onlineAmount,
      },
      include: { items: true },
    });
    const platformProfit = await recomputeTransaction(saved, { note, adminId }, tx);
    if (platformProfit != null) await tx.foodOrder.update({ where: { id: order.id }, data: { platformProfit } });

    const history = await pushStatusHistory(order.id, { byRole: 'ADMIN', byId: adminId, from: order.orderStatus, to: order.orderStatus, note }, tx);
    if (payment.toWallet > 0) {
      await recordTransaction({
        entityType: 'user', entityId: String(order.userId), type: 'credit', amount: payment.toWallet,
        description: `Order #${order.order_id || order.id} changed: difference returned`,
        category: 'order_refund', orderId: order.id,
        idempotencyKey: `order_edit:${history?.id || `${order.id}:${Date.now()}`}`,
        metadata: { source: 'order_edit', totalBefore: Number(order.total), totalAfter: plan.data.total },
      }, { client: tx });
    }
  }, { timeout: 15000 });

  if (plan.dropped.length) {
    await releaseCouponUsageWith(prisma, {
      id: order.id, userId: order.userId,
      appliedOffers: offersOnOrder(order).filter((o) => plan.dropped.some((d) => d.code === o.code)),
    });
  }
  void tellEveryone(order, plan).catch((err) => logger.warn(`Order edit notices failed for ${order.id}: ${err?.message || err}`));
  return previewOf(order, plan);
}

/**
 * Every app already fetches the order again on order_status_update, so the edit
 * shows at once; the push says what changed.
 */
async function tellEveryone(order, plan) {
  const display = order.order_id || order.id;
  const title = 'Order changed';
  const { payment } = plan;
  const payload = { orderId: order.id, orderMongoId: order.id, orderStatus: order.orderStatus, title, edited: true };
  const rider = order.dispatchStatus === 'accepted' ? order.dispatchDeliveryPartnerId : null;
  const io = getIO();
  if (io) {
    io.to(rooms.user(order.userId)).emit('order_status_update', { ...payload, message: plan.changes });
    io.to(rooms.restaurant(order.restaurantId)).emit('order_status_update', { ...payload, message: plan.changes });
    if (rider) io.to(rooms.delivery(rider)).emit('order_status_update', { ...payload, message: plan.changes });
    let admins = io.to(rooms.adminOrdersAll());
    if (order.zoneId) admins = admins.to(rooms.adminOrdersZone(order.zoneId));
    admins.emit('order_status_update', { ...payload, zoneId: order.zoneId || null });
  }
  const data = { type: 'order_status_update', orderId: order.id, orderMongoId: order.id, orderStatus: order.orderStatus };
  const money = [
    `New total ${rupees(plan.data.total)}.`,
    ...(payment.toWallet > 0 ? [`${rupees(payment.toWallet)} is back in your wallet.`] : []),
    ...(payment.collect > 0 ? [`Pay ${rupees(payment.collect)} on delivery.`] : []),
  ].join(' ');
  await Promise.all([
    notifyOwnersSafely([{ ownerType: 'USER', ownerId: order.userId }], {
      title: 'Your order was changed', body: `#${display}: ${plan.changes}. ${money}`, data,
    }),
    // The kitchen may be cooking the old list: the loud channel.
    notifyOwnersActionableAlert([{ ownerType: 'RESTAURANT', ownerId: order.restaurantId }], {
      title, body: `#${display}: ${plan.changes}. Please check the order.`,
      androidTag: `order_edit_${order.id}`, androidChannelId: 'new_order_channel', data,
    }),
    ...(rider ? [notifyOwnersSafely([{ ownerType: 'DELIVERY_PARTNER', ownerId: rider }], {
      title, body: `#${display}: ${plan.changes}.${payment.collect > 0 ? ` Collect ${rupees(payment.collect)}.` : ' Nothing to collect.'}`, data,
    })] : []),
  ]);
}

/** Route parameter check, shared by the controllers. */
export const requireOrderRef = (value) => {
  const ref = String(value || '').trim();
  if (!isId(ref) && !/^[A-Za-z0-9-]{4,40}$/.test(ref)) throw new ValidationError('Invalid order');
  return ref;
};
