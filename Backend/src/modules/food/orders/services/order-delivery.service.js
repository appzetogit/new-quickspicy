import { notifyCustomer } from './customerNotify.service.js';
import { isManualForOrder } from './manualDispatch.service.js';
import { unlockOrderStageOffers } from '../../user/services/orderStageOffers.service.js';
import { prisma } from '../../../../config/prisma.js';
import { toOrder, toOrders, orderInclude } from '../order.mapper.js';
import {
  ValidationError,
  ForbiddenError,
  NotFoundError,
} from '../../../../core/auth/errors.js';
import { buildPaginatedResult, buildPaginationOptions } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { getFirebaseDB } from '../../../../config/firebase.js';
import { fetchDrivingRoute } from '../utils/googleMaps.js';

import * as foodTransactionService from './foodTransaction.service.js';
import * as dispatchService from './order-dispatch.service.js';
import * as paymentService from './order-payment.service.js';

import {
  buildOrderIdentityFilter,
  emitDeliveryDropOtpToUser,
  enqueueOrderEvent,
  generateFourDigitDeliveryOtp,
  haversineKm,
  notifyOwnerSafely,
  notifyOwnersSafely,
  pushStatusHistory,
  sanitizeOrderForDeliveryPartner,
  riderContact,
  TERMINAL_ORDER_STATUSES,
  isStatusAdvance,
} from './order.helpers.js';
import { refreshOrderEta, estimateDriveMinutes } from './eta.service.js';
import { toFix } from '../../delivery/services/riderFix.js';
import { applySalariedPayRuleSafely } from '../../delivery/services/salariedIncentive.service.js';
import { riderZoneVerdicts, riderBlockText } from '../../shared/riderServiceArea.js';

/**
 * The restaurant fields the rider app needs.
 *
 * All four image fields are included because the model carries two separate pairs
 * and onboarding does not consistently fill the same one: coverImage is the single
 * hero (falling back to coverImages[0]), and galleryImages/menuImages are distinct
 * arrays. Selecting one pair returns empty for restaurants that filled the other.
 * ownerPhone backs the tap-to-call button; lat/lng give the exact pin.
 */
const DELIVERY_RESTAURANT_SELECT = {
  id: true, restaurantName: true, ownerPhone: true, primaryContactNumber: true,
  latitude: true, longitude: true, addressLine1: true, area: true, city: true,
  state: true, pincode: true, landmark: true, profileImage: true,
  coverImage: true, coverImages: true, galleryImages: true, menuImages: true,
};

const deliveryInclude = {
  ...orderInclude,
  restaurant: { select: DELIVERY_RESTAURANT_SELECT },
  // No email: the rider calls or meets the customer, nothing more.
  user: { select: { id: true, name: true, phone: true } },
};

/** The cash part of an order: its total less what was paid up front (wallet, online). */
function cashCollectedOnDelivery(order) {
  const toPaise = (v) => Math.round((Number(v) || 0) * 100);
  const total = toPaise(order?.pricing?.total ?? order?.total ?? order?.amounts?.totalCustomerPaid);
  const prepaid = toPaise(order?.walletAmount ?? order?.payment?.walletAmount)
    + toPaise(order?.onlineAmount ?? order?.payment?.onlineAmount);
  return Math.max(0, total - prepaid) / 100;
}

function mergeTransactionIntoOrder(order, tx) {
  if (!tx) return order;
  return {
    ...order,
    paymentMethod: tx.payment?.method || tx.paymentMethod || order.paymentMethod,
    payment: tx.payment || order.payment,
    pricing: tx.pricing || order.pricing,
    amounts: tx.amounts || order.amounts,
    transactionStatus: tx.status || order.transactionStatus,
  };
}

/** Load the per-order splits for a batch of orders, keyed by order id. */
async function loadTransactionsByOrder(orderIds) {
  if (!orderIds.length) return new Map();
  const rows = await prisma.foodTransaction.findMany({ where: { orderId: { in: orderIds } } });
  const { toFoodTransaction } = await import('../order.mapper.js');
  return new Map(rows.map((tx) => [tx.orderId, toFoodTransaction(tx)]));
}

/**
 * Live update to rider, restaurant and customer screens, plus the pushes for
 * this step. `customerEvent` is the customer's notification for the step (see
 * customerNotify.service.js); the customer gets nothing else from here.
 */
function emitOrderUpdate(order, deliveryPartnerId, customerEvent = null) {
  if (customerEvent) void notifyCustomer(order.id, customerEvent);
  try {
    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: order.id,
        orderId: order.id,
        orderStatus: order.orderStatus,
        deliveryState: order.deliveryState,
        deliveryVerification: order.deliveryVerification,
      };
      // The rider's copy names who they meet at the door: the receiver on an
      // order for someone else, before and after pickup alike.
      const contact = riderContact(order);
      io.to(rooms.delivery(deliveryPartnerId)).emit('order_status_update', {
        ...payload,
        customerName: contact.name,
        customerPhone: contact.phone,
      });
      io.to(rooms.restaurant(order.restaurantId?.id ?? order.restaurantId)).emit('order_status_update', payload);
      io.to(rooms.user(order.userId?.id ?? order.userId)).emit('order_status_update', payload);
    }

    // Push only for the key delivery milestones.
    const status = order.orderStatus;
    // Only the step that moved the order into this status pushes: reaching the
    // drop or verifying the OTP leaves the status at picked_up and must not
    // repeat "Order picked up!".
    const MILESTONE_EVENT = { picked_up: 'picked_up', reached_drop: 'rider_at_location', delivered: 'delivered' };
    if (!MILESTONE_EVENT[status] || MILESTONE_EVENT[status] !== customerEvent) return;

    const orderId = order.id;
    // The rider reads the order number (QS...), not the database id the app
    // uses to open the order -- that one stays in `data` below.
    const orderNumber = order.order_id || order.orderId || orderId;
    let riderTitle = '';
    let riderBody = '';

    if (status === 'picked_up') {
      riderTitle = 'Order picked up!';
      riderBody = `You have picked up order #${orderNumber}. Proceed to the customer location.`;
    } else if (status === 'reached_drop') {
      riderTitle = 'Arrived at drop!';
      riderBody = `You have reached the customer location for order #${orderNumber}.`;
    } else if (status === 'delivered') {
      riderTitle = 'Delivery successful!';
      riderBody = `Order #${orderNumber} has been successfully delivered.`;

      if (order.payment?.method === 'cash' || order.paymentMethod === 'cash') {
        riderTitle = 'Payment collected!';
        // The cash part only: a wallet part was paid when the order was placed.
        const amt = cashCollectedOnDelivery(order);
        riderBody = `You have collected Rs ${Number.isInteger(Number(amt)) ? amt : Number(amt).toFixed(2)} cash for Order #${orderNumber}.`;
      }
    }

    // The restaurant's second (and last) order push.
    if (status === 'delivered' && order.restaurantId) {
      void notifyOwnerSafely(
        { ownerType: 'RESTAURANT', ownerId: order.restaurantId?.id ?? order.restaurantId },
        {
          title: 'Order delivered',
          body: `Order #${orderNumber} has been delivered to the customer.`,
          data: { type: 'order_status_update', orderId, orderMongoId: orderId, orderStatus: 'delivered' },
        },
      );
    }

    if (riderTitle) {
      void notifyOwnerSafely(
        { ownerType: 'DELIVERY_PARTNER', ownerId: deliveryPartnerId },
        {
          title: riderTitle,
          body: riderBody,
          data: {
            type: status === 'delivered' ? 'order_completed' : 'order_status_update',
            orderId,
            orderMongoId: orderId,
            paymentMethod: order.payment?.method || order.paymentMethod,
            customerName: riderContact(order).name,
            customerPhone: riderContact(order).phone,
            amountCollected: String(
              (order.payment?.method || order.paymentMethod) === 'cash'
                ? cashCollectedOnDelivery(order)
                : order.pricing?.total || order.amounts?.totalCustomerPaid || 0,
            ),
          },
        },
      );
    }
  } catch (error) {
    logger.error(`Error emitting delivery order update: ${error?.message || error}`);
  }
}

/** Lazy wrapper to avoid a circular ESM init race. */
async function syncRazorpayQrPayment(orderDoc) {
  return paymentService.syncRazorpayQrPayment(orderDoc);
}

/** Fetch one order by identity, mapped, or throw. */
async function loadOrder(orderId, include = orderInclude) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');
  const row = await prisma.foodOrder.findFirst({ where: identity, include });
  if (!row) throw new NotFoundError('Order not found');
  return { row, order: toOrder(row) };
}

function assertOwnedBy(row, deliveryPartnerId) {
  if (String(row.dispatchDeliveryPartnerId || '') !== String(deliveryPartnerId)) {
    throw new ForbiddenError('Not your order');
  }
}

/**
 * Every step of a trip (reached pickup, pickup, reached drop, OTP, complete,
 * collect, running late...) is for the rider who ACCEPTED the order, while it
 * is still live. An offer is not a trip: a rider only offered an order could
 * confirm pickup and run it, and a cancelled order still took "reached
 * pickup" (the restaurant was told the rider had arrived) and the drop OTP.
 */
function assertActiveTrip(row, deliveryPartnerId) {
  assertOwnedBy(row, deliveryPartnerId);
  if (row.dispatchStatus !== 'accepted') {
    throw new ForbiddenError('Accept this order before starting the trip');
  }
  if (String(row.orderStatus || '').startsWith('cancelled')) {
    throw new ValidationError('This order was cancelled');
  }
  if (row.orderStatus === 'delivered') throw new ValidationError('Order already delivered');
}

/** A position from the rider's location stream counts for this long. */
const FRESH_POSITION_MS = 2 * 60 * 1000;

const asPoint = (lat, lng) => {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') return null;
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180 || (a === 0 && b === 0)) return null;
  return { lat: a, lng: b };
};

/**
 * "Reached restaurant" and "Reached customer" only within the distance set in
 * admin → Dispatch Settings (50 m unless changed), by the rider's live GPS: the position the
 * app sends with the tap, else the last one from its location stream if it is
 * under two minutes old. A place with no pin on file is not checked.
 */
async function assertRiderWithinReach(deliveryPartnerId, at, place, label, limitKey) {
  const target = asPoint(place?.lat, place?.lng);
  if (!target) return;
  let from = asPoint(at?.lat, at?.lng);
  if (!from) {
    const partner = await prisma.foodDeliveryPartner.findUnique({
      where: { id: String(deliveryPartnerId) },
      select: { lastLat: true, lastLng: true, lastLocationAt: true },
    });
    const fresh = partner?.lastLocationAt && Date.now() - new Date(partner.lastLocationAt).getTime() <= FRESH_POSITION_MS;
    if (fresh) from = asPoint(partner.lastLat, partner.lastLng);
  }
  if (!from) throw new ValidationError(`Turn on location so we can check you are at the ${label}.`);
  const meters = haversineKm(from.lat, from.lng, target.lat, target.lng) * 1000;
  const limit = (await dispatchService.getDispatchSettings())[limitKey];
  if (meters > limit) {
    throw new ValidationError(
      `You are ${Math.round(meters)} m from the ${label}. Mark reached when you are within ${limit} m.`,
    );
  }
}

/** The same check by order id, for trip routes whose services live elsewhere. */
export async function assertActiveTripFor(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');
  const row = await prisma.foodOrder.findFirst({
    where: identity,
    select: { id: true, orderStatus: true, dispatchStatus: true, dispatchDeliveryPartnerId: true },
  });
  if (!row) throw new NotFoundError('Order not found');
  assertActiveTrip(row, deliveryPartnerId);
  return row;
}

export async function getCurrentTripDelivery(deliveryPartnerId) {
  if (!deliveryPartnerId) throw new ValidationError('Delivery partner ID required');

  const row = await prisma.foodOrder.findFirst({
    where: {
      dispatchDeliveryPartnerId: String(deliveryPartnerId),
      dispatchStatus: 'accepted',
      // Every open status: a list of the "active" ones missed reached_pickup and
      // reached_drop, and the trip vanished from the rider's screen mid-delivery.
      // Online or offline does not matter -- an accepted trip stays theirs.
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    include: deliveryInclude,
    orderBy: { updatedAt: 'desc' },
  });

  if (!row) return null;

  const txByOrder = await loadTransactionsByOrder([row.id]);
  return sanitizeOrderForDeliveryPartner(
    mergeTransactionIntoOrder(toOrder(row), txByOrder.get(row.id) || null),
  );
}

/**
 * Every trip the rider is carrying, oldest accepted first. With peak-time
 * batching a rider can hold several; /orders/current still answers with one
 * for app builds that only know about one.
 */
export async function getActiveTripsDelivery(deliveryPartnerId) {
  if (!deliveryPartnerId) throw new ValidationError('Delivery partner ID required');

  const rows = await prisma.foodOrder.findMany({
    where: {
      dispatchDeliveryPartnerId: String(deliveryPartnerId),
      dispatchStatus: 'accepted',
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    include: deliveryInclude,
    orderBy: [{ dispatchAcceptedAt: 'asc' }, { createdAt: 'asc' }],
    take: 10,
  });

  const txByOrder = await loadTransactionsByOrder(rows.map((r) => r.id));
  return rows.map((row) =>
    sanitizeOrderForDeliveryPartner(mergeTransactionIntoOrder(toOrder(row), txByOrder.get(row.id) || null)),
  );
}

/**
 * What the rider's "available orders" screen shows: only orders offered to
 * this rider right now (dispatch asks one rider at a time), plus the trip
 * they already accepted. Unassigned orders nearby are no longer listed --
 * every rider used to see them, and tapping one raced the rider it was
 * actually offered to.
 */
export async function listOrdersAvailableDelivery(deliveryPartnerId, query) {
  const { page, limit, skip } = buildPaginationOptions(query);
  const partnerId = String(deliveryPartnerId);
  const [activeCount, { maxActiveOrdersPerRider }] = await Promise.all([
    prisma.foodOrder.count({
      where: {
        dispatchDeliveryPartnerId: partnerId,
        dispatchStatus: 'accepted',
        orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
      },
    }),
    dispatchService.getDispatchSettings(),
  ]);
  // Offers are listed while the rider can still take one (peak-time batching).
  const hasActiveDelivery = activeCount >= maxActiveOrdersPerRider;

  const rows = await prisma.foodOrder.findMany({
    where: {
      dispatchDeliveryPartnerId: partnerId,
      dispatchStatus: hasActiveDelivery ? 'accepted' : { in: ['assigned', 'accepted'] },
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    include: deliveryInclude,
    orderBy: { createdAt: 'desc' },
    take: Math.max(limit, 20),
  });

  const txByOrder = await loadTransactionsByOrder(rows.map((r) => r.id));
  const partner = hasActiveDelivery
    ? null
    : await prisma.foodDeliveryPartner.findUnique({
        where: { id: partnerId },
        select: { lastLat: true, lastLng: true },
      });

  const enriched = rows.map((row) => {
    const order = sanitizeOrderForDeliveryPartner(
      mergeTransactionIntoOrder(toOrder(row), txByOrder.get(row.id) || null),
    );
    // The live offer's id and expiry, so the popup counts down from the server.
    const offer = row.dispatchStatus === 'assigned'
      ? [...(row.dispatchOffers || [])]
          .reverse()
          .find((o) => String(o.partnerId) === partnerId && o.action === 'offered')
      : null;

    // The socket offer carries pickupDistanceKm, so REST must too -- otherwise
    // a rider polling sees the earning without the travel distance.
    let pickupDistanceKm = null;
    const restaurant = order?.restaurantId;
    if (partner?.lastLat != null && partner?.lastLng != null && restaurant?.latitude != null && restaurant?.longitude != null) {
      const d = haversineKm(Number(partner.lastLat), Number(partner.lastLng), Number(restaurant.latitude), Number(restaurant.longitude));
      if (Number.isFinite(d)) pickupDistanceKm = Number(d.toFixed(2));
    }

    return {
      ...order,
      pickupDistanceKm,
      ...(offer
        ? {
            offerId: offer.id,
            offerExpiresAt: offer.expiresAt,
            acceptanceDeadlineAt: offer.expiresAt,
            acceptTimeoutSeconds: offer.expiresAt
              ? Math.round((new Date(offer.expiresAt) - new Date(offer.at)) / 1000)
              : null,
          }
        : {}),
    };
  });

  const total = enriched.length;
  return buildPaginatedResult({ docs: enriched.slice(skip, skip + limit), total, page, limit });
}

/**
 * Rejects an accept when the rider is already at their cash ceiling.
 *
 * Dispatch skips over-limit riders, but an offer sent a moment BEFORE they crossed
 * the line is still sitting on their phone — and a client-side block would be
 * trivially bypassed anyway. This is the authoritative check.
 *
 * Prepaid orders are unaffected. A limit of 0 means no limit, matching the default.
 */
async function assertCashLimitAllows(deliveryPartnerId, order) {
  const method = String(order?.payment?.method || order?.paymentMethod || '').toLowerCase();
  if (method !== 'cash' && method !== 'razorpay_qr') return;

  const settings = await prisma.foodDeliveryCashLimit.findFirst({
    where: { isActive: true },
    select: { deliveryCashLimit: true },
  });

  const limit = Number(settings?.deliveryCashLimit) || 0;
  if (limit <= 0) return;

  // COD collected less deposits -- the wallet row alone never moved on delivery.
  const { getRiderCashInHand } = await import('../../delivery/services/deliveryFinance.service.js');
  const inHand = (await getRiderCashInHand(deliveryPartnerId)).cashInHand;
  if (inHand >= limit) {
    throw new ValidationError(
      `You are holding Rs.${inHand} in cash, which is at your Rs.${limit} limit. ` +
        'Deposit your cash to keep accepting cash orders.',
    );
  }
}

/**
 * Checked again when a rider accepts: their zone or cohort may have changed, or
 * been switched off, since the order was offered. A rider an admin
 * assigned by hand (awaitingManualAt set; possibly an override with a reason)
 * is not re-checked.
 */
async function assertRiderStillServesZone(orderId, partnerId) {
  const row = await prisma.foodOrder.findUnique({
    where: { id: orderId },
    select: { zoneId: true, awaitingManualAt: true, restaurant: { select: { zoneId: true } } },
  });
  if (!row || row.awaitingManualAt) return;
  const { blocked, cohort } = await riderZoneVerdicts(row.zoneId || row.restaurant?.zoneId, [partnerId]);
  const reason = blocked.get(partnerId);
  if (reason) {
    logger.info(`Accept refused for order ${orderId} by rider ${partnerId}: ${riderBlockText(reason, cohort)}.`);
    throw new ValidationError('This order is no longer in your delivery area. It will go to a rider of its own area.');
  }
}

export async function acceptOrderDelivery(orderId, deliveryPartnerId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const partnerId = String(deliveryPartnerId);
  const now = new Date();
  const acceptedStatuses = ['created', 'confirmed', 'preparing', 'ready_for_pickup', 'picked_up'];
  const cancellableStatuses = [
    'cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin',
  ];

  const requested = await prisma.foodOrder.findFirst({
    where: identity,
    select: { id: true, paymentMethod: true, paymentStatus: true },
  });
  if (!requested) throw new NotFoundError('Order not found');
  const id = requested.id;

  const activeTrips = await prisma.foodOrder.findMany({
    where: {
      dispatchDeliveryPartnerId: partnerId,
      dispatchStatus: 'accepted',
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    select: { id: true },
  });
  // Accepting the same order twice (a retried tap) returns it, not an error.
  if (activeTrips.some((trip) => trip.id === id)) {
    const { order } = await loadOrder(id, deliveryInclude);
    return sanitizeOrderForDeliveryPartner(order);
  }
  // At peak time an admin may let a rider carry several orders at once.
  const { maxActiveOrdersPerRider } = await dispatchService.getDispatchSettings();
  if (activeTrips.length >= maxActiveOrdersPerRider) {
    throw new ValidationError(
      activeTrips.length > 1
        ? `You already have ${activeTrips.length} active deliveries. Complete one before accepting another order.`
        : 'You already have an active delivery. Complete it before accepting another order.',
    );
  }

  // Refuse before claiming the order, not after: a rider already at their cash
  // ceiling must not end up holding a cash trip they cannot be given.
  await assertCashLimitAllows(partnerId, { paymentMethod: requested.paymentMethod });
  await assertRiderStillServesZone(id, partnerId);

  // Manual dispatch: an order in a manual zone can only be accepted by the rider
  // an admin assigned it to -- never picked up while unassigned.
  const manualOnly = await isManualForOrder(id);

  // Atomic claim. The guard replaces findOneAndUpdate's filter — only one rider
  // can flip the order to accepted.
  const { count } = await prisma.foodOrder.updateMany({
    where: {
      id,
      orderStatus: { in: acceptedStatuses },
      OR: [
        ...(manualOnly
          ? []
          : [{
              // Between offers (the last one ran out, nobody else free yet) a
              // rider who was offered it may still take it -- including one
              // who declined earlier. Never one an admin took it off.
              dispatchStatus: 'unassigned',
              dispatchOffers: { some: { partnerId }, none: { partnerId, action: 'deassigned' } },
            }]),
        { dispatchStatus: 'assigned', dispatchDeliveryPartnerId: partnerId },
      ],
    },
    data: {
      dispatchDeliveryPartnerId: partnerId,
      dispatchStatus: 'accepted',
      dispatchAssignedAt: now,
      dispatchAcceptedAt: now,
      awaitingManualAt: null,
    },
  });
  if (count === 0 && manualOnly) {
    const cur = await prisma.foodOrder.findUnique({ where: { id }, select: { dispatchStatus: true, dispatchDeliveryPartnerId: true } });
    if (cur && cur.dispatchStatus !== 'accepted' && cur.dispatchDeliveryPartnerId !== partnerId) {
      throw new ValidationError('This order is assigned by the dispatcher and is not assigned to you.');
    }
  }

  if (count === 0) {
    const existing = await prisma.foodOrder.findUnique({
      where: { id },
      select: { orderStatus: true, dispatchStatus: true, dispatchDeliveryPartnerId: true },
    });

    if (!existing) throw new NotFoundError('Order not found');
    if (cancellableStatuses.includes(existing.orderStatus)) {
      throw new ValidationError('Order was cancelled');
    }
    if (existing.orderStatus === 'delivered') throw new ValidationError('Order already delivered');
    if (!acceptedStatuses.includes(existing.orderStatus)) {
      throw new ValidationError('Order not ready for delivery assignment');
    }
    if (existing.dispatchStatus === 'accepted') {
      if (String(existing.dispatchDeliveryPartnerId || '') === partnerId) {
        const { order } = await loadOrder(id, deliveryInclude);
        return sanitizeOrderForDeliveryPartner(order);
      }
      throw new ForbiddenError('Order already accepted by another partner');
    }

    throw new ValidationError('Order is no longer available to accept');
  }

  await pushStatusHistory(id, {
    byRole: 'DELIVERY_PARTNER',
    byId: partnerId,
    from: 'dispatchable',
    to: 'accepted',
    note: 'Delivery partner accepted order',
  });

  const { row, order } = await loadOrder(id, deliveryInclude);
  const responseOrder = sanitizeOrderForDeliveryPartner(order);

  // Awaited here rather than in the background block below.
  //
  // It used to sit inside that block, after an awaited Firebase Realtime
  // Database write. When the RTDB url is misconfigured that write never
  // settles -- the SDK retries the connection instead of rejecting -- so
  // execution never reached this line and the rider was never recorded on
  // the transaction. Every ledger row ever written has a null
  // deliveryPartnerId because of it, which is why rider settlement had
  // nothing to settle.
  //
  // It is one indexed update and it is financial data: it belongs in the
  // request, not behind best-effort tracking that is allowed to fail.
  try {
    await foodTransactionService.updateTransactionRider(id, partnerId);
  } catch (error) {
    logger.error(
      `Error updating delivery rider transaction for ${id}: ${error?.message || error}`,
    );
  }

  // Who to tell first, tracking second: the tracking block awaits Google and
  // Firebase, and a Firebase write that never settles (misconfigured RTDB url)
  // used to hold back every notification queued behind it.
  void notifyDeliveryAccepted(row, partnerId);
  void initAcceptedOrderTracking(row);

  enqueueOrderEvent('delivery_accepted', {
    orderMongoId: id,
    orderId: id,
    deliveryPartnerId: partnerId,
    dispatchStatus: 'accepted',
    orderStatus: row.orderStatus,
  });

  return responseOrder;
}

/**
 * The restaurant is told which rider is coming (push + socket); the customer
 * gets "Rider {name} is assigned" through notifyCustomer; riders who were
 * offered the order and lost it get it withdrawn.
 *
 * The push used to go to the restaurant AND the accepting rider with the
 * customer's wording ("A delivery partner has accepted your order", linking
 * to /food/user/orders) and the order's database id as its title.
 */
async function notifyDeliveryAccepted(row, partnerId) {
  const id = row.id;
  // Everyone offered this order who did not win it. Deduped: a partner can
  // appear once per re-offer round, and pushing the same withdrawal three times
  // is just noise.
  const losingPartnerIds = [
    ...new Set(
      (row.dispatchOffers || [])
        .map((offer) => String(offer.partnerId))
        .filter((pid) => pid && pid !== partnerId),
    ),
  ];

  try {
    const rider = await prisma.foodDeliveryPartner.findUnique({
      where: { id: partnerId },
      select: { name: true, phone: true },
    });
    const riderName = rider?.name || 'A delivery partner';
    const orderNumber = row.order_id || id;

    const io = getIO();
    if (io) {
      const payload = {
        orderMongoId: id,
        orderId: id,
        orderStatus: row.orderStatus,
        dispatchStatus: 'accepted',
      };
      io.to(rooms.delivery(partnerId)).emit('order_status_update', payload);
      io.to(rooms.restaurant(row.restaurantId)).emit('order_status_update', {
        ...payload,
        deliveryPartnerId: partnerId,
        deliveryPartnerName: rider?.name || '',
        deliveryPartnerPhone: rider?.phone || '',
      });
      io.to(rooms.user(row.userId)).emit('order_status_update', payload);

      const claimedPayload = { orderId: id, orderMongoId: id, claimedBy: partnerId };
      // The winner too: their other phone, the overlay bubble and the ongoing
      // tray copy still held the offer and kept ringing after the accept.
      for (const pid of [...losingPartnerIds, partnerId]) {
        io.to(rooms.delivery(pid)).emit('order_claimed', claimedPayload);
      }
      logger.info(
        `[DeliveryDispatch] Broadcast order_claimed to ${losingPartnerIds.length} other partners for order ${id}`,
      );
    }

    // The socket emit only reaches riders whose app is open. The offer itself is
    // delivered by a data-only push the app raises from its background isolate,
    // so the rider most likely still staring at a dead offer is exactly the one
    // the socket cannot reach. Withdraw over the same transport it arrived on.
    // The accepting rider gets it as well (claimedBy = them): it only closes
    // the alert on every device and marks the offer answered in the app, so
    // a late copy of the offer push can no longer raise it again.
    {
      void notifyOwnersSafely(
        [...losingPartnerIds, partnerId].map((pid) => ({ ownerType: 'DELIVERY_PARTNER', ownerId: pid })),
        {
          title: 'Order taken',
          body: 'Another partner accepted this order.',
          // Data-only, like the offer: this must dismiss a UI, never add one.
          dataOnly: true,
          data: { type: 'order_taken', orderId: id, orderMongoId: id, claimedBy: partnerId },
        },
      ).catch((err) => logger.warn(`order_taken push failed for order ${id}: ${err.message}`));
    }

    // The customer gets "Rider {name} is assigned" from notifyCustomer.
    void notifyCustomer(id, 'rider_assigned', { riderId: partnerId });
    // The rider's ride to the restaurant now counts in the ETA.
    void refreshOrderEta(id, { force: true });

    // Silent: the restaurant's only order pushes it sees are "New order" and
    // "Order delivered". The data still lets its app refresh the order.
    await notifyOwnersSafely([{ ownerType: 'RESTAURANT', ownerId: row.restaurantId }], {
      title: 'Rider assigned',
      body: `${riderName} accepted order #${orderNumber} and is on the way to pick it up.`,
      dataOnly: true,
      data: {
        type: 'delivery_accepted',
        orderId: id,
        orderMongoId: id,
        orderNumber: String(orderNumber),
        dispatchStatus: 'accepted',
        deliveryPartnerId: partnerId,
        deliveryPartnerName: rider?.name || '',
      },
    });
  } catch (error) {
    logger.error(`Error notifying delivery acceptance for ${id}: ${error?.message || error}`);
  }
}

/** Road distance for the trip and the Firebase tracking node. Best effort. */
async function initAcceptedOrderTracking(row) {
  const id = row.id;
  try {
    const rest = row.restaurant;
    const restaurant = toFix(rest?.latitude, rest?.longitude);
    const customer = toFix(row.addrLat, row.addrLng);
    if (!restaurant || !customer) return;

    const route = await fetchDrivingRoute(restaurant, customer);
    const polyline = route.polyline || '';

    if (route.distanceKm != null) {
      const tripDurationMins =
        route.durationSeconds != null ? Math.ceil(route.durationSeconds / 60) : null;
      prisma.foodOrder
        .update({
          where: { id },
          data: {
            tripDistanceKm: route.distanceKm,
            tripDurationMins,
            roadDistanceKm: route.distanceKm,
            roadDurationMins: tripDurationMins,
          },
        })
        .catch(() => {});
    }

    const db = getFirebaseDB();
    if (db) {
      // Not awaited: it may never settle (see above).
      db.ref(`active_orders/${id}`)
        .set({
          polyline,
          lat: restaurant.lat,
          lng: restaurant.lng,
          boy_lat: restaurant.lat,
          boy_lng: restaurant.lng,
          restaurant_lat: restaurant.lat,
          restaurant_lng: restaurant.lng,
          customer_lat: customer.lat,
          customer_lng: customer.lng,
          status: 'accepted',
          last_updated: Date.now(),
        })
        .catch((error) => logger.error(`Firebase orderRef set error: ${error.message}`));
    }
  } catch (error) {
    logger.error(`Error initializing Firebase order tracking: ${error?.message || error}`);
  }
}

export async function rejectOrderDelivery(orderId, deliveryPartnerId) {
  const { row, order } = await loadOrder(orderId);

  // A broadcast offer (automatic dispatch) belongs to nobody yet: the order is
  // in front of several riders at once. Declining it used to fail with "Not
  // your order" and nothing was recorded, so a later re-offer round could send
  // the same order straight back to the rider who said no. Record the decline
  // against their offer and leave the order with the other riders.
  if (String(row.dispatchDeliveryPartnerId || '') !== String(deliveryPartnerId)) {
    const pending = (row.dispatchOffers || []).find(
      (item) => String(item.partnerId) === String(deliveryPartnerId) && item.action === 'offered',
    );
    if (pending && row.dispatchStatus !== 'accepted') {
      await prisma.orderDispatchOffer.update({ where: { id: pending.id }, data: { action: 'rejected' } });
      enqueueOrderEvent('delivery_offer_declined', {
        orderMongoId: row.id,
        orderId: row.id,
        deliveryPartnerId,
      });
      return sanitizeOrderForDeliveryPartner(order);
    }
    // Their offer already ran out and went to the next rider: nothing to undo.
    if ((row.dispatchOffers || []).some((item) => String(item.partnerId) === String(deliveryPartnerId))) {
      return sanitizeOrderForDeliveryPartner(order);
    }
  }
  assertOwnedBy(row, deliveryPartnerId);

  // Only an order that hasn't been collected may be rejected. Without this a rider
  // could pick the food up and then reject: the order was re-dispatched while rider
  // #1 still held it, and every earnings/cash aggregation keyed on the partner id
  // lost the order — including the COD cash they were carrying.
  if (
    Boolean(row.pickedUpAt) ||
    ['picked_up', 'reached_drop', 'delivered'].includes(String(row.orderStatus || ''))
  ) {
    throw new ValidationError(
      'This order has already been picked up and cannot be rejected. Use emergency reassignment instead.',
    );
  }
  if (TERMINAL_ORDER_STATUSES.includes(String(row.orderStatus || ''))) {
    throw new ValidationError('This order is already closed');
  }

  const offer = (row.dispatchOffers || []).find(
    (item) => String(item.partnerId) === String(deliveryPartnerId) && item.action === 'offered',
  );

  // Conditional: the offer may have run out and gone to the next rider since
  // the read above. A blind write took the order off that rider.
  const released = await prisma.$transaction(async (tx) => {
    if (offer) await tx.orderDispatchOffer.update({ where: { id: offer.id }, data: { action: 'rejected' } });
    const { count } = await tx.foodOrder.updateMany({
      where: {
        id: row.id,
        dispatchDeliveryPartnerId: String(deliveryPartnerId),
        pickedUpAt: null,
        orderStatus: { notIn: ['picked_up', 'reached_drop', ...TERMINAL_ORDER_STATUSES] },
      },
      data: {
        dispatchStatus: 'unassigned',
        dispatchDeliveryPartnerId: null,
        dispatchAssignedAt: null,
        dispatchAcceptedAt: null,
      },
    });
    return count > 0;
  });
  if (!released) return sanitizeOrderForDeliveryPartner(order);

  await pushStatusHistory(row.id, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from: 'assigned',
    to: 'unassigned',
    note: 'Rejected',
  });

  enqueueOrderEvent('delivery_rejected', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
  });

  // In a manual zone this puts the order back in the admin queue and says who declined.
  void dispatchService
    .tryAutoAssign(row.id, { reason: 'declined', partnerId: String(deliveryPartnerId) })
    .catch((error) => logger.error(`SmartDispatch: Auto-assign after reject failed: ${error.message}`));

  return sanitizeOrderForDeliveryPartner(order);
}

export async function confirmReachedPickupDelivery(orderId, deliveryPartnerId, at = {}) {
  const { row, order } = await loadOrder(orderId);
  assertActiveTrip(row, deliveryPartnerId);

  const currentPhase = row.deliveryPhase || '';
  const currentStatus = row.deliveryStatus || '';
  if (currentPhase === 'at_pickup' || currentStatus === 'reached_pickup') return sanitizeOrderForDeliveryPartner(order);

  const restaurantPin = await prisma.foodRestaurant.findUnique({
    where: { id: row.restaurantId },
    select: { latitude: true, longitude: true },
  });
  await assertRiderWithinReach(deliveryPartnerId, at, { lat: restaurantPin?.latitude, lng: restaurantPin?.longitude }, 'restaurant', 'restaurantArrivalMeters');

  const from = currentStatus || currentPhase || row.orderStatus;

  const updated = toOrder(await prisma.foodOrder.update({
    where: { id: row.id },
    data: {
      deliveryPhase: 'at_pickup',
      deliveryStatus: 'reached_pickup',
      reachedPickupAt: row.reachedPickupAt || new Date(),
    },
    include: orderInclude,
  }));

  await pushStatusHistory(row.id, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'reached_pickup',
    note: 'Reached pickup location',
  });

  // The restaurant sees the rider arrive on its order screen (socket); its
  // only order pushes are "New order" and "Order delivered".
  emitOrderUpdate(updated, deliveryPartnerId, 'rider_at_restaurant');

  enqueueOrderEvent('reached_pickup', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
    orderStatus: updated.orderStatus,
    deliveryPhase: updated.deliveryState?.currentPhase,
    deliveryStatus: updated.deliveryState?.status,
  });

  // What the rider app shows next: the recipient, not the account holder.
  return sanitizeOrderForDeliveryPartner(updated);
}

export async function confirmPickupDelivery(orderId, deliveryPartnerId, billImageUrl) {
  const { row } = await loadOrder(orderId);
  assertActiveTrip(row, deliveryPartnerId);

  const from = row.orderStatus;
  const nextStatus = 'picked_up';
  // The restaurant's "Preparing" and "Ready" taps are optional -- kitchens
  // forget them and the pickup is the real handover. Accepting the order is
  // not: 'created' counted as an earlier step, so a rider could pick up an
  // order the restaurant never took.
  if (from === 'created' || from === 'pending_payment') {
    throw new ValidationError('The restaurant has not accepted this order yet. Wait for it to accept before picking up.');
  }
  if (!isStatusAdvance(from, nextStatus)) {
    throw new ValidationError(`Order is already at status '${from}'. Cannot re-mark as '${nextStatus}'.`);
  }

  // The code is made when the order is placed (older orders get one here). From
  // now on the customer sees it and the rider needs it: always arm the check,
  // or an order that already has its code could be completed without it.
  const existingOtp = String(row.deliveryOtp || '').trim();
  const otpPatch = {
    ...(existingOtp ? {} : { deliveryOtp: generateFourDigitDeliveryOtp() }),
    dropOtpRequired: true,
    dropOtpVerified: false,
  };

  // Only from the state read above, for this rider: a cancel in between is
  // not overwritten, and a second tap does not re-run the pickup.
  const { count } = await prisma.foodOrder.updateMany({
    where: { id: row.id, orderStatus: from, dispatchDeliveryPartnerId: String(deliveryPartnerId) },
    data: {
      orderStatus: nextStatus,
      deliveryPhase: 'en_route_to_delivery',
      deliveryStatus: 'picked_up',
      pickedUpAt: new Date(),
      billImageUrl: billImageUrl || null,
      ...otpPatch,
    },
  });
  if (!count) {
    const now = await prisma.foodOrder.findUnique({
      where: { id: row.id },
      select: { orderStatus: true, dispatchDeliveryPartnerId: true },
    });
    if (now?.orderStatus === 'picked_up' && String(now.dispatchDeliveryPartnerId || '') === String(deliveryPartnerId)) {
      const { order: done } = await loadOrder(row.id, deliveryInclude);
      return sanitizeOrderForDeliveryPartner(done);
    }
    throw new ValidationError(
      String(now?.orderStatus || '').startsWith('cancelled')
        ? 'This order was cancelled, so it cannot be picked up.'
        : 'This order changed while you were picking it up. Refresh and try again.',
    );
  }
  const updated = toOrder(await prisma.foodOrder.findUnique({ where: { id: row.id }, include: orderInclude }));

  emitDeliveryDropOtpToUser(updated, String(updated.deliveryOtp || '').trim());

  await pushStatusHistory(row.id, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'picked_up',
    note: 'Order picked up',
  });

  emitOrderUpdate(updated, deliveryPartnerId, 'picked_up');
  enqueueOrderEvent('picked_up', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
    billImageUrl: billImageUrl || null,
  });

  return sanitizeOrderForDeliveryPartner(updated);
}

export async function confirmReachedDropDelivery(orderId, deliveryPartnerId, at = {}) {
  const { row, order } = await loadOrder(orderId);
  assertActiveTrip(row, deliveryPartnerId);
  // Pickup first: reaching the drop before it showed the customer the
  // handover OTP while the food was still at the restaurant.
  const hasPickedUp =
    Boolean(row.pickedUpAt) || ['picked_up', 'reached_drop'].includes(String(row.orderStatus || ''));
  if (!hasPickedUp) throw new ValidationError('Confirm pickup before marking reached drop.');

  if (row.dropOtpVerified) {
    emitOrderUpdate(order, deliveryPartnerId);
    return sanitizeOrderForDeliveryPartner(order);
  }

  const alreadyAtDrop = row.deliveryPhase === 'at_drop' || row.deliveryStatus === 'reached_drop';
  if (!alreadyAtDrop) await assertRiderWithinReach(deliveryPartnerId, at, { lat: row.addrLat, lng: row.addrLng }, "customer's location", 'customerArrivalMeters');
  const fromPhase = row.deliveryStatus || row.deliveryPhase || row.orderStatus || '';

  // Never regenerate an OTP the customer may already be displaying. It is shown from
  // pickup (getDropOtpUser exposes it from 'picked_up' onwards), so re-rolling it
  // here invalidated the code the customer reads out — the rider then got "Invalid OTP".
  const existingOtp = String(row.deliveryOtp || '').trim();

  const updated = toOrder(await prisma.foodOrder.update({
    where: { id: row.id },
    data: {
      ...(existingOtp ? {} : { deliveryOtp: generateFourDigitDeliveryOtp() }),
      // Arm the OTP gate at drop regardless (the early return above covers verified).
      dropOtpRequired: true,
      dropOtpVerified: false,
      deliveryPhase: 'at_drop',
      deliveryStatus: 'reached_drop',
      reachedDropAt: row.reachedDropAt || new Date(),
    },
    include: orderInclude,
  }));

  if (!alreadyAtDrop) {
    await pushStatusHistory(row.id, {
      byRole: 'DELIVERY_PARTNER',
      byId: deliveryPartnerId,
      from: fromPhase,
      to: 'reached_drop',
      note: 'Reached drop location',
    });
  }

  emitDeliveryDropOtpToUser(updated, String(updated.deliveryOtp || '').trim());
  emitOrderUpdate(updated, deliveryPartnerId, 'rider_at_location');
  enqueueOrderEvent('reached_drop', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
    dropOtpRequired: true,
    dropOtpVerified: false,
  });

  return sanitizeOrderForDeliveryPartner(updated);
}

/** Wrong handover OTPs allowed per order before it locks. */
export const MAX_DROP_OTP_ATTEMPTS = 5;
/** History entry recording one wrong handover OTP (the attempt counter). */
const DROP_OTP_FAILED = 'drop_otp_failed';
const DROP_OTP_LOCKED_MESSAGE =
  'Too many wrong OTP attempts. This order is locked: contact support to complete the handover.';

/**
 * Checks a handover OTP against the order, counting wrong ones.
 *
 * A 4-digit code with unlimited tries can be guessed. Each wrong try is a
 * `drop_otp_failed` row in the order's status history (it also shows support
 * what happened); after MAX_DROP_OTP_ATTEMPTS the order refuses every code and
 * the rider has to call support, who can finish the order from the admin
 * panel or clear those rows. The order row is locked while checking, so a
 * burst of parallel guesses cannot all slip in under the limit.
 */
async function checkDropOtp(row, deliveryPartnerId, otp) {
  const given = String(otp ?? '').trim();
  // Returns rather than throws inside: a throw would roll back the failure row.
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "food_orders" WHERE "id" = ${row.id} FOR UPDATE`;
    const failed = await tx.orderStatusHistory.count({ where: { orderId: row.id, to: DROP_OTP_FAILED } });
    if (failed >= MAX_DROP_OTP_ATTEMPTS) return { left: 0 };
    const expected = String(row.deliveryOtp || '').trim();
    if (expected && /^\d{4}$/.test(given) && expected === given) return { ok: true };
    await tx.orderStatusHistory.create({
      data: {
        orderId: row.id,
        byRole: 'DELIVERY_PARTNER',
        byId: String(deliveryPartnerId),
        from: row.deliveryStatus || row.orderStatus,
        to: DROP_OTP_FAILED,
        note: `Wrong handover OTP (${failed + 1}/${MAX_DROP_OTP_ATTEMPTS})`,
      },
    });
    return { left: MAX_DROP_OTP_ATTEMPTS - failed - 1 };
  });
  if (result.ok) return;
  if (result.left <= 0) throw new ForbiddenError(DROP_OTP_LOCKED_MESSAGE);
  throw new ValidationError(
    `Invalid OTP. Ask the customer for the code shown in their app. ${result.left} attempt${result.left === 1 ? '' : 's'} left.`,
  );
}

export async function verifyDropOtpDelivery(orderId, deliveryPartnerId, otp) {
  const { row, order } = await loadOrder(orderId);
  assertActiveTrip(row, deliveryPartnerId);

  if (row.dropOtpVerified) return { order: sanitizeOrderForDeliveryPartner(order) };

  const otpStr = String(otp || '').trim();
  if (!otpStr) throw new ValidationError('OTP is required');

  if (!row.dropOtpRequired) {
    throw new ValidationError(
      'OTP verification is not active for this order. Confirm reached drop first.',
    );
  }

  await checkDropOtp(row, deliveryPartnerId, otpStr);

  const updated = toOrder(await prisma.foodOrder.update({
    where: { id: row.id },
    data: { dropOtpVerified: true },
    include: orderInclude,
  }));

  emitOrderUpdate(updated, deliveryPartnerId);
  enqueueOrderEvent('drop_otp_verified', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
  });

  return { order: sanitizeOrderForDeliveryPartner(updated) };
}

export async function completeDelivery(orderId, deliveryPartnerId, body = {}) {
  const { row, order } = await loadOrder(orderId);
  assertActiveTrip(row, deliveryPartnerId);

  const { otp, ratings } = body;
  logger.info(
    `[DeliveryComplete] Attempting to complete order ${row.id} for partner ${deliveryPartnerId}. Status: ${row.orderStatus}`,
  );

  // Pickup must have happened. dropOtpRequired is only set at pickup/reached-drop,
  // so completing straight after accept skipped BOTH OTP guards below and still
  // paid the rider, credited totalDeliveries and marked COD collected — for food
  // never collected.
  const hasPickedUp =
    Boolean(row.pickedUpAt) || ['picked_up', 'reached_drop'].includes(String(row.orderStatus || ''));
  if (!hasPickedUp) throw new ValidationError('Confirm pickup before completing this delivery.');

  let otpVerifiedNow = false;
  if (otp && row.dropOtpRequired && !row.dropOtpVerified) {
    await checkDropOtp(row, deliveryPartnerId, otp);
    otpVerifiedNow = true;
    logger.info(`[DeliveryComplete] OTP verified during completion call for ${row.id}`);
  }

  if (row.dropOtpRequired && !row.dropOtpVerified && !otp) {
    throw new ValidationError(
      'Customer handover OTP is required. Verify the OTP from the customer before completing delivery.',
    );
  }

  const from = row.orderStatus;
  const nextStatus = 'delivered';
  if (!isStatusAdvance(from, nextStatus)) {
    logger.warn(`[DeliveryComplete] Status advance check failed for ${row.id}. Current: ${from}`);
    throw new ValidationError(`Order is already at status '${from}'. Cannot re-mark as '${nextStatus}'.`);
  }

  const tx = await foodTransactionService.getTransactionByOrder(row.id);
  const prevPayStatus = String(
    tx?.payment?.status || order?.payment?.status || 'unpaid',
  ).toLowerCase();
  const payMethod = String(
    tx?.payment?.method || order?.payment?.method || 'cash',
  ).toLowerCase();

  logger.info(`[DeliveryComplete] Order ${row.id} payment: ${payMethod}, status: ${prevPayStatus}`);

  if (payMethod === 'razorpay_qr') {
    const syncedPayment = await syncRazorpayQrPayment(order);
    if (String(syncedPayment?.status || '').toLowerCase() !== 'paid') {
      throw new ValidationError('QR payment not verified yet');
    }
  }

  const codBecomesPaid = payMethod === 'cash' && row.paymentStatus === 'cod_pending';
  if (codBecomesPaid) {
    logger.info(`[DeliveryComplete] COD order ${row.id} marked as paid upon delivery.`);
  }

  // Only from the state read above, and only for this rider. An admin cancel
  // (already refunded) landing in between, or a second tap, used to be
  // overwritten: a refunded order became "delivered" and counted toward
  // payouts, or the delivery was counted twice.
  const { count } = await prisma.foodOrder.updateMany({
    where: { id: row.id, orderStatus: from, dispatchDeliveryPartnerId: String(deliveryPartnerId) },
    data: {
      orderStatus: 'delivered',
      deliveryPhase: 'delivered',
      deliveryStatus: 'delivered',
      deliveredAt: new Date(),
      ...(otpVerifiedNow ? { dropOtpVerified: true } : {}),
      ...(codBecomesPaid ? { paymentStatus: 'paid' } : {}),
      ...(ratings?.customer
        ? {
            customerRating: ratings.customer.rating,
            customerRatingComment: ratings.customer.comment || '',
            customerRatedAt: new Date(),
          }
        : {}),
    },
  });
  if (!count) {
    const now = await prisma.foodOrder.findUnique({
      where: { id: row.id },
      select: { orderStatus: true, dispatchDeliveryPartnerId: true },
    });
    // A repeated tap: it is delivered already, by this rider. Same answer, once.
    if (now?.orderStatus === 'delivered' && String(now.dispatchDeliveryPartnerId || '') === String(deliveryPartnerId)) {
      const { order: done } = await loadOrder(row.id, deliveryInclude);
      return sanitizeOrderForDeliveryPartner(done);
    }
    throw new ValidationError(
      String(now?.orderStatus || '').startsWith('cancelled')
        ? 'This order was cancelled, so it cannot be marked delivered.'
        : 'This order changed while you were completing it. Refresh and try again.',
    );
  }
  const updated = toOrder(await prisma.foodOrder.findUnique({ where: { id: row.id }, include: orderInclude }));

  await pushStatusHistory(row.id, {
    byRole: 'DELIVERY_PARTNER',
    byId: deliveryPartnerId,
    from,
    to: 'delivered',
    note: 'Delivery completed successfully',
  });

  // Salaried riders: the day's first N deliveries are covered by salary (pay
  // moved off the order and its ledger row), N+1 onward pay as an incentive.
  // Awaited so the response and the rider's balance agree. Never throws.
  const salaried = await applySalariedPayRuleSafely(row.id);
  if (salaried?.basis) {
    updated.riderPayBasis = salaried.basis;
    updated.riderDaySeq = salaried.seq;
    if (salaried.waived > 0) {
      updated.riderEarning = Math.round((Number(updated.riderEarning || 0) - salaried.waived) * 100) / 100;
    }
  }

  // Lifetime completed-delivery counter (best-effort).
  prisma.foodDeliveryPartner
    .update({
      where: { id: String(deliveryPartnerId) },
      data: { totalDeliveries: { increment: 1 } },
    })
    .catch((e) => logger.warn(`totalDeliveries increment failed: ${e?.message || e}`));

  // Referral reward: pays the rider who referred THIS rider, once they complete
  // their first delivery. Idempotent, never throws.
  import('../../delivery/services/deliveryReferral.service.js')
    .then(({ creditDeliveryReferralOnFirstDelivery }) =>
      creditDeliveryReferralOnFirstDelivery(String(deliveryPartnerId)),
    )
    .catch((e) => logger.warn(`referral credit hook failed: ${e?.message || e}`));

  // Customer cashback on the delivered order. Idempotent per order, never throws.
  import('../../user/services/cashback.service.js')
    .then(({ awardOrderCashback }) => awardOrderCashback(row.id))
    .catch((e) => logger.warn(`cashback award hook failed: ${e?.message || e}`));

  // The offer for the customer's next order, if there is one. Never throws.
  void unlockOrderStageOffers(row.id);

  const ledgerKind =
    payMethod === 'cash' && prevPayStatus === 'cod_pending'
      ? 'cod_marked_paid_on_delivery'
      : 'payment_snapshot_sync';

  await foodTransactionService.updateTransactionStatus(row.id, ledgerKind, {
    status: 'captured',
    recordedByRole: 'DELIVERY_PARTNER',
    recordedById: deliveryPartnerId,
    note: `Delivery completed. Prev status: ${prevPayStatus}`,
  });

  emitOrderUpdate(updated, deliveryPartnerId, 'delivered');
  enqueueOrderEvent('delivery_completed', {
    orderMongoId: row.id,
    orderId: row.id,
    deliveryPartnerId,
    payMethod,
    prevPayStatus,
    paymentStatus: updated.payment?.status,
  });

  // Did this delivery complete an incentive target? Checked here rather than
  // only when an admin ran the sweep by hand, so a rider who hits the target
  // shows as "completed, awaiting approval" straight away. It only records the
  // completion; paying it is still the admin's approval. Never blocks delivery.
  void import('../../admin/services/adminEarningAddon.service.js')
    .then((m) => m.checkEarningAddonCompletions(String(deliveryPartnerId), false, { afterDelivery: true }))
    .catch((err) => logger.warn(`Incentive check after delivery failed: ${err?.message || err}`));

  return sanitizeOrderForDeliveryPartner(updated);
}

export async function updateOrderStatusDelivery(orderId, deliveryPartnerId, orderStatus) {
  // A rider may only move an order through the steps built for it. This
  // endpoint accepted any status further along -- "delivered" skipped the
  // customer's OTP and the cash collection, and "cancelled_by_restaurant"
  // let a rider cancel for the restaurant. No app calls it; picked_up is kept,
  // through the same checks as the pickup button.
  if (orderStatus === 'picked_up') {
    return confirmPickupDelivery(orderId, deliveryPartnerId);
  }
  throw new ValidationError('Use the pickup and delivery steps in the app to update this order');
}

/**
 * Driving route from the rider's current position to the next stop, for the
 * active-trip map.
 *
 * `target` picks the destination; when omitted it is inferred from the trip phase —
 * the restaurant before pickup, the customer after. Returns empty-but-valid fields
 * rather than throwing when Directions has nothing to give, so the client can
 * degrade instead of erroring.
 */
async function loadOrderForRoute(orderId) {
  const identity = buildOrderIdentityFilter(orderId);
  if (!identity) throw new ValidationError('Order id required');

  const row = await prisma.foodOrder.findFirst({
    where: identity,
    include: {
      restaurant: {
        select: { id: true, latitude: true, longitude: true, addressLine1: true, restaurantName: true },
      },
    },
  });
  if (!row) throw new NotFoundError('Order not found');
  return row;
}

export async function getOrderRouteForDelivery(orderId, deliveryPartnerId, query = {}) {
  const row = await loadOrderForRoute(orderId);

  if (String(row.dispatchDeliveryPartnerId || '') !== String(deliveryPartnerId)) {
    throw new ForbiddenError('Not your order');
  }

  return computeOrderRoute(row, query);
}

/**
 * Customer-facing twin of the rider's route endpoint.
 *
 * The tracking map previously drew the RTDB polyline, computed ONCE at accept time
 * as restaurant→customer and never re-cut. Before pickup it drew a route the rider
 * isn't on, and after pickup it never followed them.
 *
 * Unlike the rider's version this ignores any client lat/lng and always uses the
 * rider's server-side last known position. Letting the customer pass arbitrary
 * coordinates would make this an open Directions proxy billed to us.
 */
export async function getOrderRouteForUser(orderId, userId, query = {}) {
  const row = await loadOrderForRoute(orderId);

  if (String(row.userId || '') !== String(userId)) throw new ForbiddenError('Not your order');

  // The rider's position is the customer's only while that rider is bringing
  // the order: not while it is merely offered, and not once it is delivered
  // or cancelled.
  if (!isRiderLocationVisibleToCustomer(row)) {
    const pickedUp = Boolean(row.pickedUpAt) || ['picked_up', 'reached_drop'].includes(String(row.orderStatus || ''));
    return {
      polyline: '', distanceMeters: null, distanceKm: null, durationSeconds: null, durationMins: null,
      target: pickedUp ? 'customer' : 'restaurant', origin: null, destination: null,
    };
  }

  return computeOrderRoute(row, { target: query?.target });
}

/**
 * Whether the customer may see where the rider is: an accepted order that is
 * not yet delivered or cancelled. Exported for every customer-facing view.
 */
export function isRiderLocationVisibleToCustomer(order) {
  const dispatchStatus = order?.dispatchStatus ?? order?.dispatch?.status;
  const status = String(order?.orderStatus || '');
  return dispatchStatus === 'accepted' && !TERMINAL_ORDER_STATUSES.includes(status);
}

async function computeOrderRoute(row, query = {}) {
  // Origin: the rider's live position from the query, else their last known ping.
  // 0,0 and out-of-range points are not positions (riderFix.toFix).
  let origin = toFix(query.lat, query.lng) || toFix(row.riderLat, row.riderLng);

  // Fall back to the partner's own last known position.
  //
  // The order's rider position is only written when the rider emits a location
  // update FOR THIS ORDER, which before pickup has usually not happened. The rider
  // app never noticed because it passes live coordinates in the query; the customer
  // app cannot, so every pre-pickup call returned an empty polyline without ever
  // reaching Directions. The partner's lastLat/lastLng is refreshed by the
  // availability ping regardless of any order, so it is the right fallback.
  if (!origin && row.dispatchDeliveryPartnerId) {
    const partner = await prisma.foodDeliveryPartner.findUnique({
      where: { id: row.dispatchDeliveryPartnerId },
      select: { lastLat: true, lastLng: true },
    });
    origin = toFix(partner?.lastLat, partner?.lastLng);
  }

  const pickedUp =
    Boolean(row.pickedUpAt) || ['picked_up', 'reached_drop'].includes(String(row.orderStatus || ''));
  const target = ['restaurant', 'customer'].includes(String(query.target || ''))
    ? String(query.target)
    : pickedUp
      ? 'customer'
      : 'restaurant';

  const destination =
    target === 'customer'
      ? toFix(row.addrLat, row.addrLng)
      : toFix(row.restaurant?.latitude, row.restaurant?.longitude);

  const empty = {
    polyline: '',
    distanceMeters: null,
    distanceKm: null,
    durationSeconds: null,
    durationMins: null,
    target,
    origin,
    destination,
  };
  if (!origin || !destination) return empty;

  const route = await fetchDrivingRoute(origin, destination);
  // No route is durationSeconds: null, and Number(null) is 0 -- every
  // un-routed trip read "1 min" and the rider looked late. Fall back to a
  // distance-based estimate (the same one the ETA uses).
  const routed = route?.durationSeconds != null && Number(route.durationSeconds) > 0;
  const durationSeconds = routed
    ? Number(route.durationSeconds)
    : (estimateDriveMinutes(origin, destination) ?? 0) * 60 || null;

  return {
    polyline: route?.polyline || '',
    distanceMeters: route?.distanceMeters ?? null,
    distanceKm: route?.distanceKm ?? null,
    durationSeconds,
    durationMins: durationSeconds != null ? Math.max(1, Math.ceil(durationSeconds / 60)) : null,
    estimated: !routed,
    target,
    origin,
    destination,
  };
}
