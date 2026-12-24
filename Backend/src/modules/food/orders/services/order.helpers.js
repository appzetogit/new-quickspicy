import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { haversineKm as geoHaversineKm, parseGeoPoint } from '../../shared/geo.utils.js';
import {
  notifyOwnersActionableAlert,
  notifyOwnerSafely as notifyOwnerWithInbox,
  notifyOwnersSafely as notifyOwnersWithInbox,
} from "../../../../core/notifications/firebase.service.js";
import { getIO, rooms } from '../../../../config/socket.js';
import { addOrderJob } from '../../../../queues/producers/order.producer.js';

export function enqueueOrderEvent(action, payload = {}) {
  try {
    void addOrderJob({ action, ...payload }).catch((err) => {
      logger.warn(`BullMQ enqueue order event failed: ${action} - ${err?.message || err}`);
    });
  } catch (err) {
    logger.warn(`BullMQ enqueue order event failed (sync): ${action} - ${err?.message || err}`);
  }
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  return geoHaversineKm(lat1, lon1, lat2, lon2);
}

/**
 * Build a dialer URI the client can hand straight to url_launcher / Linking.
 * Strips spaces, dashes and brackets — a raw number with formatting won't dial.
 * Returns '' when there is no usable number, so the app can hide the call button.
 */
export function buildTelUri(phone) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 6) return '';
  return `tel:${digits}`;
}

export function generateFourDigitDeliveryOtp() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

/**
 * The order without the customer's handover code. The code exists from the
 * moment the order is placed, so anything sent to a customer, restaurant or
 * rider must drop it: the customer gets it as handoverOtp once the rider has
 * the food, and only the admin screens put deliveryOtp back.
 */
export function withoutHandoverCode(order) {
  if (!order) return order;
  const { deliveryOtp: _code, ...rest } = order;
  return rest;
}

export function sanitizeOrderForExternal(orderDoc) {
  const o = { ...(orderDoc || {}) };
  delete o.deliveryOtp;
  const dv = o.deliveryVerification;
  if (dv && dv.dropOtp != null) {
    const d = dv.dropOtp;
    o.deliveryVerification = {
      ...dv,
      dropOtp: {
        required: Boolean(d.required),
        verified: Boolean(d.verified),
      },
    };
  }
  o.orderMongoId = (o._id || orderDoc?._id || "").toString();
  // Ensure orderId field for UI always contains the pretty ID
  o.orderId = o.order_id || o.orderMongoId; 
  return o;
}

/**
 * The order as a restaurant sees it: at the restaurant's own prices.
 *
 * Admin price rules can make the customer pay more (or less) than the
 * restaurant charges. The restaurant never sees that: each line shows its own
 * price, and the subtotal and total come down by the markup. Lines from before
 * price rules have no base price and are left as they are.
 */
export function toRestaurantPrices(order) {
  if (!order) return order;
  const markup = Number(order.priceMarkupAmount) || 0;
  const out = { ...order };
  delete out.priceMarkupAmount;
  delete out.platformProfit;
  if (Array.isArray(order.items)) {
    out.items = order.items.map((item) => {
      const line = { ...item };
      if (item?.basePrice != null) {
        line.price = Number(item.basePrice) || 0;
        line.variantPrice = Number(item.baseVariantPrice ?? item.basePrice) || 0;
        line.otherPrice = 0;
        if (Array.isArray(item.addons)) {
          line.addons = item.addons.map((a) =>
            a?.basePrice != null ? { ...a, price: a.basePrice } : a,
          );
        }
      }
      delete line.basePrice;
      delete line.baseVariantPrice;
      delete line.markupPercent;
      delete line.priceRuleId;
      return line;
    });
  }
  if (markup && order.pricing) {
    const round2 = (n) => Math.round(n * 100) / 100;
    out.pricing = {
      ...order.pricing,
      subtotal: round2((Number(order.pricing.subtotal) || 0) - markup),
      total: round2((Number(order.pricing.total) || 0) - markup),
    };
  }
  return out;
}

/**
 * An order as the restaurant sees it: the customer's name and never a phone
 * number. The restaurant has no reason to call the customer -- the rider
 * does that -- so no restaurant payload carries the account's phone, the
 * address phone or a receiver's phone. For an order for someone else the
 * ticket shows the receiver's name, with the isForSomeoneElse tag.
 */
export function toRestaurantContact(order) {
  if (!order || typeof order !== "object") return order;
  const name = order.isForSomeoneElse
    ? order.recipientName || order.recipient?.name || ""
    : order.customerName || order.deliveryAddress?.fullName || order.userId?.name || order.user?.name || "";
  const out = { ...order, customerName: name, customerPhone: "" };
  if (order.recipient && typeof order.recipient === "object") {
    out.recipient = { name: order.isForSomeoneElse ? name : order.recipient.name || "", phone: "" };
  }
  // The mapped order also carries the raw columns; none of the numbers stay.
  delete out.recipientPhone;
  delete out.addrPhone;
  delete out.customerCallUri;
  delete out.userPhone;
  // The account's email is no more the restaurant's business than its phone.
  const person = (p) => ({ ...p, ...(order.isForSomeoneElse ? { name } : {}), phone: "", email: "" });
  if (out.user && typeof out.user === "object") out.user = person(out.user);
  if (out.deliveryAddress && typeof out.deliveryAddress === "object") out.deliveryAddress = { ...out.deliveryAddress, phone: "" };
  if (out.userId && typeof out.userId === "object") out.userId = person(out.userId);

  // The rider is the restaurant's to see -- name, phone, Call button -- only
  // once they have accepted. A rider the order is merely offered to (or was
  // offered and let it lapse) showed up as "the rider" on the ticket, so a
  // name like that of any online rider in the zone appeared before anyone
  // had taken the order. Until acceptance there is no rider at all.
  const dispatchStatus = order.dispatchStatus ?? order.dispatch?.status;
  const riderAccepted = dispatchStatus
    ? dispatchStatus === "accepted"
    : Boolean(order.dispatchAcceptedAt || order.dispatch?.acceptedAt);
  if (!riderAccepted) {
    if (out.dispatch && typeof out.dispatch === "object") {
      out.dispatch = { ...out.dispatch, deliveryPartnerId: null, externalRider: null };
    }
    out.deliveryPartner = null;
    out.dispatchDeliveryPartnerId = null;
    delete out.deliveryPartnerName;
    delete out.deliveryPartnerPhone;
  }
  return out;
}

/** Everything a restaurant is shown: its own prices, and gift orders tidied. */
export function toRestaurantView(order) {
  return withoutHandoverCode(toRestaurantContact(toRestaurantPrices(order)));
}

export function sanitizeOrderForRestaurant(orderDoc) {
  return toRestaurantView(sanitizeOrderForExternal(orderDoc));
}

/**
 * Who the rider meets at the door, and who placed the order.
 *
 * For an order for someone else the rider deals only with the receiver:
 * customerName/customerPhone become the receiver's, so the shipped rider app
 * shows and calls the right person with no update. The account holder is
 * given separately as orderedBy (name only).
 */
export function riderContact(order) {
  const o = order || {};
  if (o.isForSomeoneElse) {
    return {
      name: o.recipientName || o.recipient?.name || o.deliveryAddress?.fullName || o.deliveryAddress?.name || "",
      phone: o.recipientPhone || o.recipient?.phone || o.deliveryAddress?.phone || "",
      orderedBy: { name: o.customerName || o.userId?.name || "" },
    };
  }
  return {
    name: o.customerName || o.deliveryAddress?.fullName || o.deliveryAddress?.name || o.userId?.name || "",
    phone: o.customerPhone || o.deliveryAddress?.phone || o.userId?.phone || "",
    orderedBy: { name: o.customerName || o.userId?.name || "" },
  };
}

/**
 * The cash a rider collects at the door: the total less whatever was paid up
 * front (wallet, online). 0 for prepaid orders and once it has been collected.
 */
export function cashToCollect(order) {
  const method = String(order?.payment?.method || order?.paymentMethod || "").toLowerCase();
  if (!["cash", "cod", "razorpay_qr"].includes(method)) return 0;
  const status = String(order?.payment?.status || order?.paymentStatus || "").toLowerCase();
  if (status === "paid" || status === "refunded") return 0;
  const toPaise = (v) => Math.round((Number(v) || 0) * 100);
  const total = toPaise(order?.pricing?.total ?? order?.total);
  const prepaid = toPaise(order?.walletAmount ?? order?.payment?.walletAmount)
    + toPaise(order?.onlineAmount ?? order?.payment?.onlineAmount);
  return Math.max(0, total - prepaid) / 100;
}

export function sanitizeOrderForDeliveryPartner(orderDoc) {
  const o = sanitizeOrderForExternal(orderDoc);
  const cookingNote = String(o.note || "").trim();
  const deliveryInstructions = String(o.deliveryInstructions || "").trim();
  const out = {
    ...o,
    cookingNote,
    deliveryInstructions,
    note: deliveryInstructions,
    // What to collect at the door. Read this, not the total: part of a cash
    // order may already be paid from the customer's wallet.
    cashToCollect: cashToCollect(o),
    paidFromWallet: Number(o.walletAmount ?? o.payment?.walletAmount) || 0,
  };
  const contact = riderContact(o);
  out.orderedBy = contact.orderedBy;
  if (o.isForSomeoneElse) {
    out.customerName = contact.name;
    out.customerPhone = contact.phone;
    out.customerCallUri = buildTelUri(contact.phone);
    // The account holder's own number is not the rider's business. Every
    // place a rider screen might read a name from says the receiver's: the
    // pickup screens read user.name, which still said the account holder
    // ("Raziya" before pickup, "Arman" after).
    if (out.userId && typeof out.userId === "object") {
      out.userId = { ...out.userId, name: contact.name, phone: contact.phone };
    }
    if (out.user && typeof out.user === "object") {
      out.user = { ...out.user, name: contact.name, phone: contact.phone };
    }
    if (out.deliveryAddress && typeof out.deliveryAddress === "object") {
      out.deliveryAddress = {
        ...out.deliveryAddress,
        name: contact.name,
        fullName: contact.name,
        recipientName: contact.name,
        phone: contact.phone,
      };
    }
  }
  // Not the rider's business: the customer's email and the platform's margins.
  delete out.platformProfit;
  delete out.priceMarkupAmount;
  if (out.amounts && typeof out.amounts === "object") {
    const { platformNetProfit, priceMarkupAmount, ...amounts } = out.amounts;
    out.amounts = amounts;
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map(({ markupPercent, basePrice, baseVariantPrice, ...item }) => item);
  }
  for (const key of ["userId", "user"]) {
    if (out[key] && typeof out[key] === "object" && "email" in out[key]) {
      const { email, ...person } = out[key];
      out[key] = person;
    }
  }
  return out;
}

export function emitDeliveryDropOtpToUser(order, plainOtp) {
  try {
    const io = getIO();
    if (!io || !plainOtp || !order?.userId) return;
    io.to(rooms.user(order.userId)).emit("delivery_drop_otp", {
      orderMongoId: order._id?.toString?.(),
      orderId: order.order_id || order._id?.toString?.(),
      otp: plainOtp,
      message:
        "Share this OTP with your delivery partner to hand over the order.",
    });
  } catch (e) {
    logger.warn(`emitDeliveryDropOtpToUser failed: ${e?.message || e}`);
  }
}

/**
 * Through firebase.service's own safe senders, which also keep a customer's
 * visible order pushes in their inbox. Calling sendNotificationToOwners here
 * skipped that, so a restaurant rejection or auto-cancel reached the phone but
 * never the Notifications screen.
 */
export async function notifyOwnersSafely(targets, payload) {
  try {
    await notifyOwnersWithInbox(targets, payload);
  } catch (error) {
    logger.warn(`FCM notification failed: ${error?.message || error}`);
  }
}

/** Re-exported so dispatch and the order helpers share one definition. */
export { notifyOwnersActionableAlert };

export async function notifyOwnerSafely(target, payload) {
  try {
    await notifyOwnerWithInbox(target, payload);
  } catch (error) {
    logger.warn(`FCM notification failed: ${error?.message || error}`);
  }
}

export const TERMINAL_ORDER_STATUSES = [
  'delivered',
  'cancelled_by_user',
  'cancelled_by_restaurant',
  'cancelled_by_admin',
];

export async function partnerHasActiveDelivery(deliveryPartnerId) {
  if (!deliveryPartnerId) return false;

  const active = await prisma.foodOrder.findFirst({
    where: {
      dispatchDeliveryPartnerId: String(deliveryPartnerId),
      dispatchStatus: 'accepted',
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    select: { id: true },
  });

  return Boolean(active);
}

/**
 * How many accepted, unfinished orders each rider is carrying. Pass the
 * candidate ids to count only those, rather than every active order on the
 * platform.
 */
export async function getRiderActiveOrderCounts(partnerIds = null) {
  if (Array.isArray(partnerIds) && !partnerIds.length) return new Map();
  const rows = await prisma.foodOrder.groupBy({
    by: ['dispatchDeliveryPartnerId'],
    where: {
      dispatchStatus: 'accepted',
      dispatchDeliveryPartnerId: Array.isArray(partnerIds) ? { in: partnerIds.map(String) } : { not: null },
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.dispatchDeliveryPartnerId, row._count._all]));
}

/**
 * Riders who cannot take another order: they already carry `maxActive`
 * accepted, unfinished ones (1 unless an admin allows peak-time batching).
 */
export async function getBusyDeliveryPartnerIds(partnerIds = null, maxActive = 1) {
  const counts = await getRiderActiveOrderCounts(partnerIds);
  const cap = Math.max(1, Number(maxActive) || 1);
  return new Set([...counts].filter(([, count]) => count >= cap).map(([id]) => id));
}

/** Accepts either a raw order id or the display id ("FOD-…"). */
export function buildOrderIdentityFilter(orderIdOrDisplayId) {
  const raw = String(orderIdOrDisplayId || "").trim();
  if (!raw) return null;
  if (isId(raw)) return { id: raw };

  // Both variants are still searched — orderId is the legacy alias of order_id.
  return { OR: [{ order_id: raw }, { orderId: raw }] };
}

export function toGeoPoint(lat, lng) {
  if (lat == null || lng == null) return undefined;
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return { type: "Point", coordinates: [b, a] };
}

/**
 * Append a status-history entry.
 *
 * Was a push onto an embedded array that the caller then saved; history is its own
 * table now, so this writes immediately. Pass `tx` to enlist it in a surrounding
 * transaction alongside the status change itself.
 */
export async function pushStatusHistory(orderId, { byRole, byId, from, to, note = "" }, tx = prisma) {
  const row = await tx.orderStatusHistory.create({
    data: {
      orderId: String(orderId),
      at: new Date(),
      byRole,
      byId: byId ? String(byId) : null,
      from,
      to,
      note,
    },
  });
  notifyAdminsOfOrderChange(orderId, from, to);
  // Every status change moves the ETA (accepted, ready, picked up, ...). A
  // moment later, so a caller inside a transaction has committed first.
  setTimeout(() => {
    import('./eta.service.js')
      .then(({ refreshOrderEta }) => refreshOrderEta(orderId, { force: true }))
      .catch(() => {});
  }, 600);
  return row;
}

/**
 * Tell the admin panel an order moved, so its lists update without a manual
 * refresh. Every status change is recorded through pushStatusHistory, so this
 * is the one place that sees them all. Order events used to go to the
 * customer, restaurant and rider only -- the admin room never heard any.
 *
 * Sent a moment later so a caller still inside a transaction has committed by
 * the time the panel re-reads the order. Best effort: the panel also re-reads
 * on a timer.
 */
function notifyAdminsOfOrderChange(orderId, from, to) {
  if (!to || from === to) return;
  setTimeout(async () => {
    try {
      const io = getIO();
      if (!io) return;
      // Where the order is, so it reaches the admins of that city only, and
      // the alert can say "Bhiwandi · Md.ALi" rather than just an id.
      const order = await prisma.foodOrder.findUnique({
        where: { id: String(orderId) },
        select: {
          order_id: true,
          zoneId: true,
          restaurant: { select: { restaurantName: true } },
          zone: { select: { name: true, cityId: true, cityRef: { select: { name: true } } } },
        },
      });
      const payload = {
        orderId: String(orderId),
        orderMongoId: String(orderId),
        displayOrderId: order?.order_id || "",
        from,
        orderStatus: to,
        zoneId: order?.zoneId || null,
        zoneName: order?.zone?.name || "",
        cityId: order?.zone?.cityId || null,
        cityName: order?.zone?.cityRef?.name || "",
        restaurantName: order?.restaurant?.restaurantName || "",
      };
      // 'created' is an order the restaurant has not accepted yet: the one the
      // admin panel rings for.
      const event = to === "created" ? "admin_new_order" : "order_status_update";
      let target = io.to(rooms.adminOrdersAll());
      if (order?.zoneId) target = target.to(rooms.adminOrdersZone(order.zoneId));
      target.emit(event, payload);
    } catch (err) {
      logger.warn(`Admin order notify failed for ${orderId}: ${err?.message || err}`);
    }
  }, 500);
}

export function normalizeOrderForClient(orderDoc) {
  const order = orderDoc || {};
  const mongoId = (order._id || orderDoc?._id || "").toString();
  const displayId = order.order_id || mongoId;
  const statusHistory = Array.isArray(order?.statusHistory)
    ? order.statusHistory
    : [];
  const cancellationEntry = [...statusHistory]
    .reverse()
    .find((entry) => String(entry?.to || "").toLowerCase().includes("cancel"));
  const cancellationReason =
    String(order?.cancellationReason || "").trim() ||
    String(cancellationEntry?.note || "").trim();
  const cancellationStatus = String(cancellationEntry?.to || "").toLowerCase();
  let cancelledBy = "";
  if (cancellationStatus === "cancelled_by_user") cancelledBy = "customer";
  else if (cancellationStatus === "cancelled_by_restaurant")
    cancelledBy = "restaurant";
  else if (cancellationStatus === "cancelled_by_admin") cancelledBy = "admin";
  else if (String(cancellationEntry?.byRole || "").toUpperCase() === "USER")
    cancelledBy = "customer";
  else if (
    String(cancellationEntry?.byRole || "").toUpperCase() === "RESTAURANT"
  )
    cancelledBy = "restaurant";
  else if (String(cancellationEntry?.byRole || "").toUpperCase() === "ADMIN")
    cancelledBy = "admin";
  // Several restaurant reject buttons send no note, which left the customer's
  // cancelled order with a blank reason. Say at least who cancelled it.
  const fallbackReason = {
    customer: "Cancelled by you",
    restaurant: "Cancelled by the restaurant",
    admin: "Cancelled by Quick Spicy support",
  };

  return {
    ...withoutHandoverCode(order),
    orderMongoId: mongoId,
    orderId: displayId,
    status: order?.orderStatus || order?.status || "",
    cancellationReason:
      cancellationReason ||
      (String(order?.orderStatus || "").startsWith("cancel") ? fallbackReason[cancelledBy] || "" : ""),
    cancelledBy,
    cancelledAt: cancellationEntry?.at || null,
    deliveredAt:
      order?.deliveryState?.deliveredAt || order?.deliveredAt || null,
    deliveryPartnerId:
      order?.dispatch?.deliveryPartnerId || order?.deliveryPartnerId || null,
    rating: order?.ratings?.restaurant?.rating ?? order?.rating ?? null,
    deliveryState: {
      ...(order?.deliveryState || {}),
      currentLocation: order?.lastRiderLocation?.coordinates?.length >= 2 ? {
        lat: order.lastRiderLocation.coordinates[1],
        lng: order.lastRiderLocation.coordinates[0]
      } : (order?.deliveryState?.currentLocation || null)
    },
    eta: buildLiveEta(order)
  };
}

/** Straight-line km inflated to approximate road distance for city driving. */
const ROAD_FACTOR = 1.3;
/** Average city delivery speed (km/h) — bikes in traffic. */
const AVG_SPEED_KMPH = 22;

/**
 * Live ETA derived from the rider's last known position, recomputed on every read.
 *
 * Deliberately NOT a Directions API call: this is read on every order fetch and poll, so a
 * paid call here would be billed per refresh. Accuracy is "good enough for a countdown";
 * `source` tells the client what it is looking at.
 */
export function buildLiveEta(order) {
  const status = String(order?.orderStatus || '');
  if (['delivered', 'cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'].includes(status)) {
    return { minutes: null, distanceKm: null, source: 'completed', target: null };
  }

  const rider = order?.lastRiderLocation?.coordinates?.length >= 2
    ? { lat: order.lastRiderLocation.coordinates[1], lng: order.lastRiderLocation.coordinates[0] }
    : null;

  const pickedUp = Boolean(order?.deliveryState?.pickedUpAt) || ['picked_up', 'reached_drop'].includes(status);
  // Before pickup the rider is heading to the restaurant; after, to the customer.
  const dest = pickedUp ? parseGeoPoint(order?.deliveryAddress) : parseGeoPoint(order?.restaurantId);
  const target = pickedUp ? 'customer' : 'restaurant';

  if (rider && dest) {
    const straight = geoHaversineKm(rider.lat, rider.lng, dest.lat, dest.lng);
    if (Number.isFinite(straight)) {
      const km = Number((straight * ROAD_FACTOR).toFixed(2));
      const minutes = Math.max(1, Math.ceil((km / AVG_SPEED_KMPH) * 60));
      return { minutes, distanceKm: km, source: 'live', target };
    }
  }

  // No rider fix yet — fall back to the trip estimate captured at order time.
  const fallback = Number(order?.tripDurationMins ?? order?.pricing?.roadDurationMins);
  if (Number.isFinite(fallback) && fallback > 0) {
    return {
      minutes: Math.ceil(fallback),
      distanceKm: Number(order?.tripDistanceKm ?? order?.pricing?.roadDistanceKm) || null,
      source: 'estimate',
      target
    };
  }

  // No trip estimate either (none is stored until a rider is found): work one
  // out from the restaurant to the customer, plus time to cook if it is not
  // ready yet. The app showed 'Calculating...' until a rider turned up.
  const from = parseGeoPoint(order?.restaurantId);
  const to = parseGeoPoint(order?.deliveryAddress);
  if (from && to) {
    const straight = geoHaversineKm(from.lat, from.lng, to.lat, to.lng);
    if (Number.isFinite(straight)) {
      const km = Number((straight * ROAD_FACTOR).toFixed(2));
      const ride = Math.ceil((km / AVG_SPEED_KMPH) * 60);
      const cooking = ['created', 'confirmed', 'preparing'].includes(status) ? ESTIMATE_PREP_MINUTES : 0;
      return { minutes: Math.max(1, ride + cooking), distanceKm: km, source: 'estimate', target };
    }
  }

  return { minutes: null, distanceKm: null, source: 'unavailable', target };
}

/** Cooking time assumed for an estimate before the restaurant marks it ready. */
const ESTIMATE_PREP_MINUTES = 15;

/** Tables carrying a running (rating, totalRatings) pair. */
const RATEABLE = {
  restaurant: 'food_restaurants',
  deliveryPartner: 'food_delivery_partners',
  foodItem: 'food_items',
  user: 'food_users',
};

/**
 * Fold one new rating into an entity's running average.
 *
 * Recomputed inside a single UPDATE rather than read-compute-save: two customers
 * rating the same restaurant at once both read the same totalRatings under the old
 * version, and whichever saved last silently discarded the other's rating.
 *
 * @param {keyof RATEABLE} entity
 */
export async function applyAggregateRating(entity, entityId, newRating) {
  const table = RATEABLE[entity];
  if (!table || !entityId) return;

  const rating = Number(newRating);
  if (!Number.isFinite(rating)) return;

  // Table name comes from the whitelist above, never from a caller string.
  await prisma.$executeRawUnsafe(
    `UPDATE "${table}"
        SET "rating" = ROUND((("rating" * "totalRatings") + $1) / ("totalRatings" + 1), 1),
            "totalRatings" = "totalRatings" + 1,
            "updatedAt" = now()
      WHERE "id" = $2`,
    rating,
    String(entityId),
  );
}

export function buildDeliverySocketPayload(orderDoc, restaurantDoc = null) {
  const order = orderDoc || {};
  const restaurant = restaurantDoc || order?.restaurantId || null;
  const restaurantLocation = restaurant?.location || {};
  const deliveryAddress = order?.deliveryAddress || {};
  const customerAddressParts = [
    deliveryAddress.street,
    deliveryAddress.additionalDetails,
    deliveryAddress.city,
    deliveryAddress.state,
    deliveryAddress.zipCode,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  // Prefer robust geo parse (GeoJSON [lng,lat], lat/lng, nested location)
  const restaurantPoint =
    parseGeoPoint(restaurant) ||
    parseGeoPoint(restaurantLocation) ||
    parseGeoPoint({
      lat: restaurantLocation?.latitude ?? restaurantLocation?.lat,
      lng: restaurantLocation?.longitude ?? restaurantLocation?.lng,
    });
  const customerPoint =
    parseGeoPoint(deliveryAddress) ||
    parseGeoPoint(order?.customerLocation) ||
    parseGeoPoint({
      lat: deliveryAddress?.latitude ?? deliveryAddress?.lat,
      lng: deliveryAddress?.longitude ?? deliveryAddress?.lng,
    });

  const restaurantLat = restaurantPoint?.lat;
  const restaurantLng = restaurantPoint?.lng;
  const customerLat = customerPoint?.lat;
  const customerLng = customerPoint?.lng;

  // Prefer road distance when already computed; fall back to pricing Haversine.
  // Never use pickupDistanceKm (rider → restaurant) here — this is restaurant ↔ customer.
  const tripDistanceKmRaw =
    order?.tripDistanceKm ??
    order?.pricing?.roadDistanceKm ??
    order?.pricing?.distanceKm;
  let tripDistanceKm = Number.isFinite(Number(tripDistanceKmRaw))
    ? Number(Number(tripDistanceKmRaw).toFixed(2))
    : null;

  // If still missing, compute Haversine restaurant → customer so UI never shows blank/wrong.
  if (
    tripDistanceKm == null &&
    Number.isFinite(restaurantLat) &&
    Number.isFinite(restaurantLng) &&
    Number.isFinite(customerLat) &&
    Number.isFinite(customerLng)
  ) {
    const hv = haversineKm(restaurantLat, restaurantLng, customerLat, customerLng);
    if (Number.isFinite(hv)) {
      tripDistanceKm = Number(Number(hv).toFixed(2));
    }
  }

  const tripDurationMinsRaw =
    order?.tripDurationMins ?? order?.pricing?.roadDurationMins;
  let tripDurationMins = Number.isFinite(Number(tripDurationMinsRaw))
    ? Math.ceil(Number(tripDurationMinsRaw))
    : null;
  if (tripDurationMins == null && tripDistanceKm != null) {
    // ~25 km/h urban delivery average → minutes
    tripDurationMins = Math.max(1, Math.ceil((tripDistanceKm * 60) / 25));
  }


  return {
    orderMongoId:
      orderDoc?._id?.toString?.() || order?._id?.toString?.() || order?._id,
    orderId: order?.order_id || order?._id?.toString?.(),
    status: orderDoc?.orderStatus || order?.orderStatus,
    items: order?.items || [],
    pricing: order?.pricing,
    total: order?.pricing?.total,
    // Part may already be paid from the wallet; the offer card shows this.
    cashToCollect: cashToCollect(order),
    payment: order?.payment,
    paymentMethod: order?.payment?.method,
    restaurantId:
      order?.restaurantId?._id?.toString?.() ||
      order?.restaurantId?.toString?.() ||
      order?.restaurantId,
    restaurantName: restaurant?.restaurantName || order?.restaurantName,
    restaurantAddress:
      restaurantLocation?.address ||
      restaurantLocation?.formattedAddress ||
      restaurant?.addressLine1 ||
      "",
    restaurantPhone: restaurant?.phone || restaurant?.ownerPhone || "",
    // Ready-to-launch dialer URI — the app can pass this straight to url_launcher.
    restaurantCallUri: buildTelUri(restaurant?.phone || restaurant?.ownerPhone),
    // Photos of the premises so the rider can recognise the shop on arrival.
    // Falls back to the logo: many outlets have no cover photo, and the
    // rider's offer popup then showed no picture of the restaurant at all.
    restaurantCoverImage:
      restaurant?.coverImage ||
      (Array.isArray(restaurant?.coverImages) ? restaurant.coverImages[0] : '') ||
      restaurant?.profileImage ||
      '',
    restaurantGalleryImages: Array.isArray(restaurant?.galleryImages) ? restaurant.galleryImages : [],
    restaurantLandmark: restaurant?.landmark || "",
    restaurantLocation: {
      latitude: Number.isFinite(restaurantLat) ? restaurantLat : undefined,
      longitude: Number.isFinite(restaurantLng) ? restaurantLng : undefined,
      lat: Number.isFinite(restaurantLat) ? restaurantLat : undefined,
      lng: Number.isFinite(restaurantLng) ? restaurantLng : undefined,
      coordinates:
        Number.isFinite(restaurantLat) && Number.isFinite(restaurantLng)
          ? [restaurantLng, restaurantLat]
          : undefined,
      address:
        restaurantLocation?.address ||
        restaurantLocation?.formattedAddress ||
        restaurant?.addressLine1 ||
        "",
      area: restaurantLocation?.area || restaurant?.area || "",
      city: restaurantLocation?.city || restaurant?.city || "",
      state: restaurantLocation?.state || restaurant?.state || "",
    },
    deliveryAddress: order?.deliveryAddress,
    customerLocation: {
      latitude: Number.isFinite(customerLat) ? customerLat : undefined,
      longitude: Number.isFinite(customerLng) ? customerLng : undefined,
      lat: Number.isFinite(customerLat) ? customerLat : undefined,
      lng: Number.isFinite(customerLng) ? customerLng : undefined,
      coordinates:
        Number.isFinite(customerLat) && Number.isFinite(customerLng)
          ? [customerLng, customerLat]
          : undefined,
    },
    // Restaurant ↔ customer trip distance (NOT rider pickup distance)
    tripDistanceKm,
    tripDurationMins,
    distanceKm: tripDistanceKm,
    customerAddress: customerAddressParts.length ? customerAddressParts.join(', ') : "",
    // The receiver for an order for someone else (see riderContact).
    customerName: riderContact(order).name,
    customerPhone: riderContact(order).phone,
    customerCallUri: buildTelUri(riderContact(order).phone),
    userName: riderContact(order).name,
    userPhone: riderContact(order).phone,
    orderedBy: riderContact(order).orderedBy,
    isForSomeoneElse: Boolean(order?.isForSomeoneElse),
    note: order?.deliveryInstructions || "",
    cookingNote: order?.note || "",
    deliveryInstructions: order?.deliveryInstructions || "",
    riderEarning: order?.riderEarning || 0,
    // A salaried rider's covered order really earns 0 (or the tip); never fall back to the fee.
    earnings: order?.riderPayBasis === "salaried_covered"
      ? Number(order?.riderEarning || 0)
      : order?.riderEarning || order?.pricing?.deliveryFee || 0,
    riderPayBasis: order?.riderPayBasis ?? null,
    riderDaySeq: order?.riderDaySeq ?? null,
    deliveryFee: order?.pricing?.deliveryFee || 0,
    deliveryFleet: order?.deliveryFleet,
    dispatch: order?.dispatch,
    // The live ETA the customer is shown (eta.service.js), so the offer can show it too.
    etaMinutes: order?.etaMinutes ?? null,
    estimatedDeliveryAt: order?.estimatedDeliveryAt ?? null,
    createdAt: order?.createdAt,
    updatedAt: order?.updatedAt,
  };
}

export function canExposeOrderToRestaurant(orderLike) {
  if (String(orderLike?.orderStatus || "").toLowerCase() === "pending_payment") return false;
  const method = String(orderLike?.payment?.method || "").toLowerCase();
  const status = String(orderLike?.payment?.status || "").toLowerCase();
  // razorpay_qr is a pay-at-delivery flow like cash: the rider collects via QR at the
  // door, so the restaurant must see and prepare it even though nothing is captured yet.
  // Omitting it hid those orders from the restaurant list while still dispatching them,
  // so they silently auto-cancelled at the acceptance deadline.
  if (["cash", "wallet", "razorpay_qr"].includes(method)) return true;
  return ["paid", "authorized", "captured", "settled"].includes(status);
}

/**
 * "2x Paneer Tikka (Half) + Extra Cheese, 1x Naan": quantity, x, dish, the
 * size in brackets, then the add-ons -- the killed-app alert has only this
 * string, so add-ons missing here meant the kitchen never saw them.
 */
export function formatItemsList(items) {
  if (!Array.isArray(items)) return "";
  return items
    .map((it) => {
      const variant = String(it?.variantName || it?.variant || "").trim();
      const addons = (Array.isArray(it?.addons) ? it.addons : [])
        .map((a) => String(typeof a === "string" ? a : a?.name || "").trim())
        .filter(Boolean);
      return `${Number(it?.quantity) || 1}x ${it?.name || ""}${variant ? ` (${variant})` : ""}${addons.length ? ` + ${addons.join(", ")}` : ""}`;
    })
    // ", " before "<n>x" is where the app's overlay splits one item per line.
    .join(", ");
}

/**
 * Seconds the restaurant has left to accept, counted when the alert goes out
 * -- which is the moment the order reaches it, so it is the admin's accept
 * time. Counted from now rather than from createdAt because a prepaid order's
 * window starts at payment. Empty when the order carries no deadline.
 */
export function acceptTimeoutSeconds(order, now = Date.now()) {
  const deadline = order?.acceptanceDeadlineAt ? new Date(order.acceptanceDeadlineAt).getTime() : NaN;
  if (!Number.isFinite(deadline)) return "";
  return Math.max(0, Math.round((deadline - now) / 1000));
}

export async function notifyRestaurantNewOrder(orderDoc) {
  try {
    if (!orderDoc || !canExposeOrderToRestaurant(orderDoc)) return;

    const io = getIO();
    if (io) {
      const payload = {
        ...toRestaurantView(orderDoc),
        orderMongoId: orderDoc._id || undefined,
        orderId: orderDoc.order_id || orderDoc._id,
      };
      logger.info(
        `[RestaurantOrders] Emitting new_order to ${rooms.restaurant(orderDoc.restaurantId)} for order ${orderDoc._id?.toString?.() || ''}`,
      );
      io.to(rooms.restaurant(orderDoc.restaurantId)).emit("new_order", payload);
    }

    // Atomic claim: only the caller that flips restaurantNotifiedAt from null actually
    // sends the push, so a retried webhook or duplicate code path can never ring the
    // restaurant twice. updateMany carries the guard in its WHERE clause and reports
    // how many rows it won. The socket emit above stays unguarded — it is just a UI
    // refresh and is idempotent.
    const { count: claimed } = await prisma.foodOrder.updateMany({
      where: { id: String(orderDoc._id || orderDoc.id), restaurantNotifiedAt: null },
      data: { restaurantNotifiedAt: new Date() },
    });
    if (claimed === 0) return;

    const str = (v) => (v === undefined || v === null ? "" : String(v));
    const itemCount = Array.isArray(orderDoc.items)
      ? orderDoc.items.reduce((sum, it) => sum + (Number(it?.quantity) || 0), 0)
      : 0;
    // "2x Paneer Tikka (Half), 1x Naan": the popup shows one item per line.
    const itemsList = formatItemsList(orderDoc.items);
    // deliveryAddressSchema has street/additionalDetails/city — there is no `address`
    // or `area` field on it, so reading those yielded undefined and the restaurant
    // only ever saw the city.
    const addressStr = orderDoc.deliveryAddress
      ? [
          orderDoc.deliveryAddress.street,
          orderDoc.deliveryAddress.additionalDetails,
          orderDoc.deliveryAddress.city,
        ]
          .filter(Boolean)
          .join(", ")
      : "";
    // What the restaurant may see: its own prices, the receiver's name.
    const view = toRestaurantView(orderDoc);
    const total = view.pricing?.total ?? 0;
    const customerLabel = view.customerName
      ? `${view.customerName}${view.isForSomeoneElse ? " (order for someone else)" : ""}`
      : "";

    // Construct rich body for the custom notification layout in Flutter
    let bodyText = `Order #${orderDoc.order_id || orderDoc._id} is waiting for review.`;
    if (itemsList) bodyText += `\nItems: ${itemsList}`;
    const kitchenNote = str(orderDoc.note).trim().slice(0, 300);
    if (kitchenNote) bodyText += `\nNote: ${kitchenNote}`;
    if (total > 0) bodyText += `\nTotal: ₹${Number.isInteger(total) ? total : Number(total).toFixed(2)}`;
    if (customerLabel) bodyText += `\nCustomer: ${customerLabel}`;
    if (addressStr) bodyText += `\nAddress: ${addressStr}`;

    // Two messages, not one — see notifyOwnersActionableAlert.
    //
    // Accept/Reject can only be attached by the app itself, and the app is only
    // called for a data-only message. Blending both into a single message with a
    // notification block silently removed the buttons, because Android renders
    // such a message and never wakes the handler that would have added them.
    await notifyOwnersActionableAlert(
      [{ ownerType: "RESTAURANT", ownerId: orderDoc.restaurantId }],
      {
        title: "New order received",
        body: bodyText,
        androidTag: `order_${orderDoc._id?.toString?.() || ""}`,
        // The channel the restaurant app actually creates. The service default
        // is incoming_orders_channel, which exists only in the rider app —
        // Android silently demotes an unknown channel to low importance, so the
        // alert would arrive without sound or a heads-up even once it displayed.
        androidChannelId: "new_order_channel",
        data: {
          type: "new_order",
          title: "New order received",
          body: bodyText,
          orderId: orderDoc._id.toString(),
          orderMongoId: orderDoc._id?.toString?.() || "",
          orderDisplayId: str(orderDoc.order_id || orderDoc._id),
          link: `/restaurant/orders/${orderDoc._id?.toString?.() || ""}`,
          // Everything the notification needs to render without a follow-up API
          // call, which matters when the device is locked or the app was killed.
          customerName: str(view.customerName),
          isForSomeoneElse: str(Boolean(view.isForSomeoneElse)),
          itemCount: str(itemCount),
          itemsList: str(itemsList),
          address: str(addressStr),
          // The customer's note to the kitchen; the app's alert shows data.note.
          note: kitchenNote,
          total: str(total),
          paymentMethod: str(orderDoc.payment?.method),
          acceptanceDeadlineAt: str(orderDoc.acceptanceDeadlineAt?.toISOString?.() || ""),
          // The admin's accept time this order was given, for the countdown.
          acceptTimeoutSeconds: str(acceptTimeoutSeconds(orderDoc)),
        },
      },
    );
  } catch {
    // Do not block order/payment flow if notification fails.
  }
}

export const CANCELLED_ORDER_STATUSES = [
  "cancelled_by_user",
  "cancelled_by_restaurant",
  "cancelled_by_admin",
];

export const normalizeOrderStatusValue = (value) => {
  const status = String(value || "").trim().toLowerCase();
  if (!status) return "";
  return status.replace(/^canceled/, "cancelled");
};

export const isCancelledOrderStatus = (value) => {
  const status = normalizeOrderStatusValue(value);
  if (!status) return false;
  if (CANCELLED_ORDER_STATUSES.includes(status)) return true;
  if (status === "cancelled" || status === "canceled") return true;
  return status.startsWith("cancelled_by_") || status.startsWith("canceled_by_");
};

export const isCancelledOrder = (order) => {
  if (
    isCancelledOrderStatus(order?.orderStatus) ||
    isCancelledOrderStatus(order?.status)
  ) {
    return true;
  }

  const history = Array.isArray(order?.statusHistory) ? order.statusHistory : [];
  const cancellationEntry = [...history]
    .reverse()
    .find((entry) => String(entry?.to || "").toLowerCase().includes("cancel"));

  return Boolean(
    cancellationEntry && isCancelledOrderStatus(cancellationEntry.to),
  );
};

export const STATUS_PRIORITY = {
  created: 10,
  confirmed: 20,
  preparing: 30,
  ready_for_pickup: 40,
  reached_pickup: 50,
  picked_up: 60,
  reached_drop: 70,
  delivered: 80,
  cancelled_by_user: 100,
  cancelled_by_restaurant: 100,
  cancelled_by_admin: 100,
};

/**
 * Returns true if the next status is a valid forward progression from the current status.
 * Prevents "reversing" order status (e.g. from Preparing back to Created).
 */
export function isStatusAdvance(current, next) {
  // If current status is missing, it's effectively 'created' or start of flow
  if (!current) return true;
  
  const currentPrio = STATUS_PRIORITY[current] || 0;
  const nextPrio = STATUS_PRIORITY[next] || 0;

  // Terminal states (100) cannot transition to anything else
  if (currentPrio >= 100) return false;
  
  // Delivered (80) cannot transition to anything (except maybe cancellation if allowed, but here we say no)
  if (currentPrio === 80) return false;

  // Special case: Cancellation is almost always an advance unless already delivered
  if (nextPrio === 100 && currentPrio < 80) return true;

  return nextPrio > currentPrio;
}
