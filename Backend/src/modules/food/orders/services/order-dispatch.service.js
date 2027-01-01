import { DEFAULT_AUTO_OFFLINE, parseAutoOfflineTime } from '../../delivery/services/riderAutoOffline.service.js';
import { RIDER_PHOTO_MODES } from '../../delivery/services/riderDutyPhoto.service.js';
import { prisma } from '../../../../config/prisma.js';
import { toOrder, orderInclude } from '../order.mapper.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { addOrderJob } from '../../../../queues/producers/order.producer.js';
import {
  buildDeliverySocketPayload,
  riderContact,
  buildOrderIdentityFilter,
  getRiderLoads,
  notifyOwnersActionableAlert,
  notifyOwnersSafely,
  TERMINAL_ORDER_STATUSES,
} from './order.helpers.js';
import { fetchDrivingRoute } from '../utils/googleMaps.js';
import { parseGeoPoint } from '../../shared/geo.utils.js';
import { riderZoneVerdicts, snapshotOrderCohort, riderGpsFreshSince } from '../../shared/riderServiceArea.js';
import { loadZoneTree } from '../../shared/zoneHierarchy.js';

/**
 * Orders already alerted for "no rider in the small zone / cohort", so a run of
 * dispatch attempts on one order does not repeat it. Per process, pruned after
 * an hour.
 */
const noRiderAlerted = new Map();
const NO_RIDER_ALERT_TTL_MS = 60 * 60 * 1000;

/**
 * Tells admins at once when an order can only go to some riders (a small zone's
 * or a cohort's) and none of them can take it, instead of only after the
 * 5-minute unassigned alert: these orders are never widened to other riders.
 * A switched-off cohort blocks automatic assignment outright.
 */
async function alertNoServingRider(orderId, order, zoneId, cohort, zoneInactive = false) {
  if (!zoneId) return;
  const zone = (await loadZoneTree(zoneId)).get(String(zoneId));
  if (!zoneInactive && !cohort && !zone) return;
  const now = Date.now();
  for (const [key, at] of noRiderAlerted) if (now - at > NO_RIDER_ALERT_TTL_MS) noRiderAlerted.delete(key);
  if (noRiderAlerted.has(String(orderId))) return;
  noRiderAlerted.set(String(orderId), now);

  const ref = `Order #${order.order_id || orderId}`;
  let title;
  let body;
  let type;
  if (zoneInactive) {
    const zoneName = zone?.zoneName || zone?.name || 'its zone';
    title = `${zoneName} is switched off`;
    body = `${ref} is waiting: ${zoneName} is switched off, so no rider is offered it automatically. Assign one by hand or switch the zone back on.`;
    type = 'admin_alert_zone_inactive';
  } else if (cohort && !cohort.isActive) {
    title = `Cohort ${cohort.name} is switched off`;
    body = `${ref} is waiting: its zone is in cohort ${cohort.name} (${cohort.code}), which is switched off, so no rider is offered it automatically. Assign one by hand or switch the cohort back on.`;
    type = 'admin_alert_cohort_inactive';
  } else if (cohort) {
    title = `No rider available in cohort ${cohort.name}`;
    body = `${ref} is waiting: no rider of cohort ${cohort.name} (${cohort.code}) who can take it is online nearby. Orders are not sent to other cohorts' riders, so assign one by hand if needed.`;
    type = 'admin_alert_no_cohort_rider';
  } else {
    const zoneName = zone.zoneName || zone.name || 'its zone';
    title = `No rider online in ${zoneName}`;
    body = `${ref} is waiting: no rider who serves ${zoneName} is online nearby. Orders are not sent to other zones' riders, so assign one by hand if needed.`;
    type = 'admin_alert_no_zone_rider';
  }
  logger.warn(`[Dispatch] ${title} (order ${orderId}).`);
  try {
    await notifyOwnersSafely([{ ownerType: 'ADMIN', ownerId: 'GLOBAL' }], {
      title,
      body,
      data: { type, orderId: String(orderId), zoneId: String(zoneId), ...(cohort ? { cohortId: cohort.id } : {}) },
    });
  } catch (err) {
    logger.warn(`Admin notification failed: ${err.message}`);
  }
}

/** Everything a dispatch broadcast needs about the order. */
const dispatchInclude = { ...orderInclude, restaurant: true, user: true };

/**
 * Resolve restaurant → customer road distance once per dispatch broadcast.
 * Falls back to pricing Haversine when Directions is unavailable.
 */
export async function enrichPayloadWithTripRoadDistance(order, payload) {
  const existingRoadKm = order?.tripDistanceKm ?? order?.pricing?.roadDistanceKm;
  if (Number.isFinite(Number(existingRoadKm))) {
    const km = Number(Number(existingRoadKm).toFixed(2));
    const minsRaw = order?.tripDurationMins ?? order?.pricing?.roadDurationMins;
    const tripDurationMins = Number.isFinite(Number(minsRaw))
      ? Math.ceil(Number(minsRaw))
      : payload.tripDurationMins;
    return { ...payload, tripDistanceKm: km, tripDurationMins: tripDurationMins ?? null, distanceKm: km };
  }

  const restaurantPoint = parseGeoPoint(order?.restaurantId);
  const customerPoint = parseGeoPoint(order?.deliveryAddress);
  if (!restaurantPoint || !customerPoint) return payload;

  try {
    const route = await fetchDrivingRoute(restaurantPoint, customerPoint);
    if (route.distanceKm != null) {
      const tripDurationMins =
        route.durationSeconds != null ? Math.ceil(route.durationSeconds / 60) : null;

      // Persist so subsequent offers / reconnects reuse the road distance.
      if (order?.id) {
        prisma.foodOrder
          .update({
            where: { id: order.id },
            data: {
              tripDistanceKm: route.distanceKm,
              tripDurationMins,
              roadDistanceKm: route.distanceKm,
              roadDurationMins: tripDurationMins,
            },
          })
          .catch(() => {});
      }

      return { ...payload, tripDistanceKm: route.distanceKm, tripDurationMins, distanceKm: route.distanceKm };
    }
  } catch (err) {
    logger.warn(`Trip road distance enrichment failed: ${err?.message || err}`);
  }

  return payload;
}

/**
 * Default rider accept window. The admin sets the real one
 * (FoodSettings.riderAcceptWindowSeconds); the client countdown, the offer
 * expiry and the timeout job all come from that one value.
 */
const DRIVER_ACCEPT_WINDOW_MS = 45000;

/**
 * How often one rider is asked about the same order. Once every rider who could
 * take it has been asked this often, the automatic requests stop and the order
 * waits for an admin to Resend (which starts over) or Assign.
 */
export const MAX_REQUESTS_PER_RIDER = 3;

/** Whole-number dispatch settings: column, default, limits, message. */
const LIMITS = {
  maxRequestsPerRider: [MAX_REQUESTS_PER_RIDER, 1, 10, 'Requests per rider must be 1 to 10'],
  // Below the watchdog's 3 minutes, or it would restart the search early.
  retryIntervalSeconds: [null, 5, 150, 'Retry interval must be 5 to 150 seconds'],
  restaurantArrivalMeters: [50, 10, 5000, 'Restaurant arrival distance must be 10 to 5000 metres'],
  customerArrivalMeters: [50, 10, 5000, 'Customer arrival distance must be 10 to 5000 metres'],
  riderPhotoKeepDays: [90, 7, 365, 'Rider photos can be kept 7 to 365 days'],
};

/**
 * Flat, string-only data map for the incoming-order push.
 *
 * FCM data values must be strings. Everything the full-screen alert needs is
 * included so the app can render it with no follow-up API call — important when
 * the device is locked or the app was killed.
 */
export function buildIncomingOrderPushData(order, payload, acceptanceDeadlineAt, windowMs = DRIVER_ACCEPT_WINDOW_MS) {
  const s = (v) => (v === undefined || v === null ? '' : String(v));
  const etaRaw = payload?.estimatedDeliveryAt ?? order?.estimatedDeliveryAt;
  const eta = etaRaw ? new Date(etaRaw) : null;

  const earning = s(payload?.riderEarning ?? 0);
  // Before pickup the rider is told only how far the restaurant is. The whole
  // trip stays in the data fields below, which the app uses for its ETA.
  const toRestaurantKm = Number(payload?.pickupDistanceKm);
  const bodyLines = [
    payload?.restaurantName ? `Pickup: ${s(payload.restaurantName)}` : '',
    payload?.customerAddress ? `Drop: ${s(payload.customerAddress)}` : '',
    toRestaurantKm > 0 ? `${toRestaurantKm.toFixed(1)} km to the restaurant` : '',
    `Earning: Rs.${earning}`,
  ].filter(Boolean);

  return {
    type: 'new_order',
    // Carried INSIDE data on purpose: this push is data-only, so FCM omits the
    // notification block and an app reading message.notification.title renders a
    // blank notification. These give the rider app ready-made strings.
    title: 'New order available!',
    body: bodyLines.join('\n'),
    orderId: s(order?.id),
    orderMongoId: s(order?.id),
    orderDisplayId: s(order?.order_id || order?.id),
    restaurantName: s(payload?.restaurantName),
    restaurantAddress: s(payload?.restaurantAddress),
    customerAddress: s(payload?.customerAddress),
    tripDistanceKm: s(payload?.tripDistanceKm ?? ''),
    tripDurationMins: s(payload?.tripDurationMins ?? ''),
    riderEarning: s(payload?.riderEarning ?? 0),
    earnings: s(payload?.earnings ?? payload?.riderEarning ?? 0),
    paymentMethod: s(payload?.paymentMethod || order?.payment?.method),
    total: s(payload?.total ?? order?.pricing?.total ?? 0),
    cashToCollect: s(payload?.cashToCollect ?? ''),
    acceptanceDeadlineAt: s(acceptanceDeadlineAt?.toISOString?.() || acceptanceDeadlineAt),
    // The offer window, so the client countdown is driven by the server rather
    // than a constant compiled into the app. The absolute deadline above is more
    // accurate, but a message delayed in Doze arrives already expired — sending
    // both lets the app prefer the deadline and fall back to this.
    acceptTimeoutSeconds: s(Math.round(windowMs / 1000)),
    pickupAddress: s(payload?.restaurantAddress),
    dropAddress: s(payload?.customerAddress),
    price: s(payload?.earnings ?? payload?.riderEarning ?? 0),
    distance: s(payload?.tripDistanceKm ?? ''),

    // Everything below exists so the alert can be drawn with ZERO network calls.
    // The background isolate rendering it often runs in Doze, where an HTTP
    // request is deferred or refused — and the rider has 45 seconds to decide.
    orderNumber: s(order?.order_id || ''),
    restaurantImage: s(payload?.restaurantCoverImage || ''),
    pickupLat: s(payload?.restaurantLocation?.latitude ?? ''),
    pickupLng: s(payload?.restaurantLocation?.longitude ?? ''),
    dropLat: s(payload?.customerLocation?.latitude ?? ''),
    dropLng: s(payload?.customerLocation?.longitude ?? ''),
    // The receiver on an order for someone else, never the account holder.
    customerName: s(payload?.customerName || riderContact(order).name || ''),
    customerPhone: s(payload?.customerPhone || riderContact(order).phone || ''),
    itemsCount: s(Array.isArray(order?.items) ? order.items.length : ''),
    // Up to three lines with their photos, for the thumbnails on the popup.
    // Kept small: an FCM data message is capped at 4KB.
    items: JSON.stringify(
      (Array.isArray(order?.items) ? order.items : [])
        .slice(0, 3)
        .map((i) => ({ name: s(i?.name).slice(0, 40), quantity: Number(i?.quantity) || 1, image: s(i?.image) })),
    ),
    // The customer's note for the rider. The popup is built from this push
    // alone, so without it the note never showed on the offer.
    deliveryInstructions: s(order?.deliveryInstructions || ''),
    etaMinutes: s(payload?.etaMinutes ?? order?.etaMinutes ?? ''),
    estimatedDeliveryAt: eta && !Number.isNaN(eta.getTime()) ? eta.toISOString() : '',
  };
}

/**
 * Riders already holding as much cash as they are allowed to.
 *
 * The limit existed as an admin setting and was shown to riders, but nothing
 * enforced it. Only applied to orders the rider physically collects money for —
 * a prepaid order adds nothing to their float. A limit of 0 means "no limit",
 * which is the default, so an unconfigured install excludes nobody.
 *
 * @returns {Promise<Set<string>>} partner ids to skip
 */
export async function getCashBlockedPartnerIds(partnerIds) {
  if (!partnerIds.length) return new Set();

  const settings = await prisma.foodDeliveryCashLimit.findFirst({
    where: { isActive: true },
    select: { deliveryCashLimit: true },
  });
  const limit = Number(settings?.deliveryCashLimit) || 0;
  if (limit <= 0) return new Set();

  // Cash collected on delivered COD orders less deposits (the same figure
  // the rider's wallet shows). The wallet row alone was never updated on
  // delivery, so nobody ever reached the limit.
  const { getRidersCashInHand } = await import('../../delivery/services/deliveryFinance.service.js');
  const cash = await getRidersCashInHand(partnerIds);
  return new Set([...cash].filter(([, c]) => c.cashInHand >= limit).map(([id]) => id));
}

/** Cash the rider has to physically collect, so it counts against their float. */
export function orderCollectsCash(order) {
  const method = String(order?.payment?.method || order?.paymentMethod || '').toLowerCase();
  return method === 'cash' || method === 'razorpay_qr';
}

/**
 * The nearest online riders who can be offered an order from `restaurant`,
 * closest first, at most `limit` of them.
 *
 * Found in PostgreSQL with the GiST index on lastLocation: ST_DWithin bounds
 * the search and `<->` orders it, so only `limit` rows reach Node.js. This
 * used to load every online rider in the country and measure each one here on
 * every dispatch round.
 *
 * Approved riders only, in every environment, with a GPS fix no older than DISPATCH_STALE_GPS_MS, within maxKm. No coordinates
 * means no fallback to riders elsewhere (the cross-zone bug).
 */
async function listNearbyOnlineDeliveryPartners(restaurant, { maxKm = 15, limit = 25 } = {}) {
  const rLat = Number(restaurant?.latitude);
  const rLng = Number(restaurant?.longitude);
  if (!Number.isFinite(rLat) || !Number.isFinite(rLng)) {
    // Without restaurant coords we cannot safely match riders by zone/proximity.
    return { partners: [] };
  }

  // A rider is only dropped for staleness after this long WITHOUT any GPS ping.
  //
  // This was 10 minutes, which silently starved the offer path: Doze suppresses
  // the background location upload, the GPS goes stale, the rider is excluded, so
  // no push is sent to wake the app, so the GPS stays stale. Coordinates half an
  // hour old and 3 km away still beat offering the order to nobody.
  const freshSince = riderGpsFreshSince();
  const radiusMeters = Math.max(0.1, Number(maxKm) || 15) * 1000;
  const take = Math.max(1, Math.trunc(Number(limit) || 25));

  const rows = await prisma.$queryRaw`
      SELECT "id", "status"::text AS "status",
             ST_Distance("lastLocation", ST_MakePoint(${rLng}, ${rLat})::geography) / 1000 AS "distanceKm"
      FROM "food_delivery_partners"
      WHERE "availabilityStatus"::text = 'online'
        AND "status"::text = 'approved'
        AND "lastLocation" IS NOT NULL
        AND "lastLocationAt" > ${freshSince}
        AND ST_DWithin("lastLocation", ST_MakePoint(${rLng}, ${rLat})::geography, ${radiusMeters})
      ORDER BY "lastLocation" <-> ST_MakePoint(${rLng}, ${rLat})::geography
      LIMIT ${take}
  `;

  if (!rows.length) {
    // Without this, a starved dispatch is indistinguishable from "no riders
    // online". Only counted when nobody was found, so the normal path stays one
    // bounded query.
    const [{ online, stale }] = await prisma.$queryRaw`
        SELECT COUNT(*)::int AS "online",
               COUNT(*) FILTER (WHERE "lastLocation" IS NULL OR "lastLocationAt" IS NULL OR "lastLocationAt" <= ${freshSince})::int AS "stale"
        FROM "food_delivery_partners"
        WHERE "availabilityStatus"::text = 'online' AND "status"::text = 'approved'
    `;
    if (stale > 0) {
      logger.warn(
        `[Dispatch] ${stale}/${online} online riders skipped for missing/stale GPS ` +
          `(restaurant ${restaurant.id}, maxKm ${maxKm}). 0 eligible.`,
      );
    }
    return { partners: [] };
  }

  return {
    partners: rows.map((r) => ({ partnerId: r.id, distanceKm: Number(r.distanceKm), status: r.status })),
  };
}

/** The platform-wide dispatch settings row, with defaults. */
export async function getDispatchSettings() {
  const row = await prisma.foodSettings.findUnique({ where: { key: 'dispatch' } });
  return {
    dispatchMode: row?.dispatchMode === 'manual' ? 'manual' : 'auto',
    manualAcceptWindowSeconds: Number(row?.manualAcceptWindowSeconds) || 120,
    manualQueueAlertMinutes: Number(row?.manualQueueAlertMinutes) || 5,
    riderAcceptWindowSeconds: Math.min(300, Math.max(15,
      Number(row?.riderAcceptWindowSeconds) || DRIVER_ACCEPT_WINDOW_MS / 1000)),
    maxActiveOrdersPerRider: Math.min(MAX_ORDERS_PER_RIDER_CAP, Math.max(1,
      Math.trunc(Number(row?.maxActiveOrdersPerRider)) || 1)),
    ...Object.fromEntries(Object.entries(LIMITS).map(([key, [fallback]]) => [key, row?.[key] ?? fallback])),
    riderPhotoMode: row?.riderPhotoMode || 'off',
    riderAutoOfflineTime: row?.riderAutoOfflineTime || DEFAULT_AUTO_OFFLINE,
  };
}

/** The most an admin can let one rider carry; past this a bike runs out of bag. */
const MAX_ORDERS_PER_RIDER_CAP = 5;

/**
 * Saves the global dispatch mode. This used to write 'auto' whatever was sent,
 * so the admin's choice never took effect.
 */
export async function updateDispatchSettings(dispatchMode, adminId, extra = {}) {
  const mode = dispatchMode === 'manual' ? 'manual' : 'auto';
  const data = {
    dispatchMode: mode,
    updatedByRole: 'ADMIN',
    updatedByAdminId: adminId ? String(adminId) : null,
    updatedAtBy: new Date(),
  };
  const window = Number(extra.manualAcceptWindowSeconds);
  if (Number.isFinite(window)) {
    if (window < 30 || window > 900) throw new ValidationError('Accept window must be 30 to 900 seconds');
    data.manualAcceptWindowSeconds = Math.round(window);
  }
  const alertMin = Number(extra.manualQueueAlertMinutes);
  if (Number.isFinite(alertMin)) {
    if (alertMin < 1 || alertMin > 120) throw new ValidationError('Alert time must be 1 to 120 minutes');
    data.manualQueueAlertMinutes = Math.round(alertMin);
  }
  const riderWindow = Number(extra.riderAcceptWindowSeconds);
  if (Number.isFinite(riderWindow)) {
    if (riderWindow < 15 || riderWindow > 300) throw new ValidationError('Rider accept time must be 15 to 300 seconds');
    data.riderAcceptWindowSeconds = Math.round(riderWindow);
  }
  const maxOrders = Number(extra.maxActiveOrdersPerRider);
  if (Number.isFinite(maxOrders)) {
    if (maxOrders < 1 || maxOrders > MAX_ORDERS_PER_RIDER_CAP) {
      throw new ValidationError(`Orders per rider must be 1 to ${MAX_ORDERS_PER_RIDER_CAP}`);
    }
    data.maxActiveOrdersPerRider = Math.round(maxOrders);
  }
  for (const [key, [fallback, min, max, message]] of Object.entries(LIMITS)) {
    if (extra[key] === undefined) continue;
    if (extra[key] === null && fallback === null) {
      data[key] = null;
      continue;
    }
    const value = extra[key] === null ? NaN : Number(extra[key]);
    if (!Number.isFinite(value) || value < min || value > max) throw new ValidationError(message);
    data[key] = Math.round(value);
  }
  if (extra.riderPhotoMode !== undefined) {
    if (!RIDER_PHOTO_MODES.includes(extra.riderPhotoMode)) throw new ValidationError('Rider photo must be off, optional or mandatory');
    data.riderPhotoMode = extra.riderPhotoMode;
  }
  if (extra.riderAutoOfflineTime !== undefined) data.riderAutoOfflineTime = parseAutoOfflineTime(extra.riderAutoOfflineTime);
  const before = await getDispatchSettings();
  await prisma.foodSettings.upsert({
    where: { key: 'dispatch' },
    create: { key: 'dispatch', ...data },
    update: data,
  });
  const { clearDispatchModeCache, sweepWaitingOrdersToAuto } = await import('./manualDispatch.service.js');
  clearDispatchModeCache();
  // Manual -> auto: whatever was waiting for an admin goes out to riders now.
  if (before.dispatchMode === 'manual' && mode === 'auto') {
    void sweepWaitingOrdersToAuto().catch((err) => logger.warn(`Dispatch sweep failed: ${err?.message || err}`));
  }
  return getDispatchSettings();
}

/**
 * Riders holding a live offer on some other order. A rider gets one offer at
 * a time; an offer stuck past its window (a lost timeout job) stops counting.
 */
async function getRidersHoldingAnOffer(exceptOrderId, windowMs, partnerIds = null) {
  if (Array.isArray(partnerIds) && !partnerIds.length) return new Set();
  const rows = await prisma.foodOrder.findMany({
    where: {
      id: { not: exceptOrderId },
      // Only the candidates being considered, not every open offer.
      ...(Array.isArray(partnerIds) ? { dispatchDeliveryPartnerId: { in: partnerIds.map(String) } } : {}),
      dispatchStatus: 'assigned',
      dispatchAcceptedAt: null,
      dispatchDeliveryPartnerId: { not: null },
      dispatchAssignedAt: { gt: new Date(Date.now() - windowMs - 5000) },
      orderStatus: { notIn: TERMINAL_ORDER_STATUSES },
    },
    select: { dispatchDeliveryPartnerId: true },
    distinct: ['dispatchDeliveryPartnerId'],
  });
  return new Set(rows.map((r) => r.dispatchDeliveryPartnerId));
}

/**
 * Closes the popup on a rider's phone: their offer ran out or went elsewhere.
 * Socket for an open app, data-only push for one in the background -- the
 * offer arrived the same two ways. The worker has no socket, so from a
 * timeout job only the push goes.
 */
/**
 * An order that ended (delivered or cancelled by admin, expired) while a rider
 * still had its offer open: close that popup now instead of leaving it up
 * until the offer window runs out. A rider who accepted is told by the status
 * update instead.
 */
export async function withdrawOpenOffer(row) {
  const pid = row?.dispatchDeliveryPartnerId;
  if (!pid || row.dispatchStatus !== 'assigned' || row.dispatchAcceptedAt) return false;
  await withdrawOfferFromRider(String(row.id), String(pid));
  return true;
}

async function withdrawOfferFromRider(orderId, partnerId) {
  const io = getIO();
  if (io) {
    io.to(rooms.delivery(partnerId)).emit('order_claimed', { orderId, orderMongoId: orderId });
  }
  await notifyOwnersSafely([{ ownerType: 'DELIVERY_PARTNER', ownerId: partnerId }], {
    title: 'Order taken',
    body: 'This order was offered to another partner.',
    dataOnly: true,
    data: { type: 'order_taken', orderId, orderMongoId: orderId },
  });
}

/**
 * Ends a rider's offer that was not answered in time: the offer row becomes
 * 'timeout', the order is free again and the rider's popup is closed.
 * @returns {Promise<boolean>} false when the rider accepted in the meantime
 */
export async function expireRiderOffer(row, partnerId, offerId = null) {
  const pid = String(partnerId);
  const { count } = await prisma.foodOrder.updateMany({
    where: { id: row.id, dispatchStatus: 'assigned', dispatchDeliveryPartnerId: pid, dispatchAcceptedAt: null },
    data: { dispatchStatus: 'unassigned', dispatchDeliveryPartnerId: null, dispatchAssignedAt: null },
  });
  if (count === 0) return false;

  await prisma.orderDispatchOffer.updateMany({
    where: { orderId: row.id, partnerId: pid, action: 'offered', ...(offerId ? { id: offerId } : {}) },
    data: { action: 'timeout' },
  });
  await withdrawOfferFromRider(row.id, pid).catch((err) =>
    logger.warn(`order_taken push after timeout failed for order ${row.id}: ${err?.message || err}`),
  );
  return true;
}

/**
 * Offers the order to ONE rider -- the nearest free one not yet asked in this
 * round -- and waits for their answer. Accept ends dispatch; reject or the
 * window running out (processDispatchTimeout) brings the next rider.
 *
 * A round ends when every free rider in range has been asked. After a pause
 * of one window the next round starts, and riders who said no may be asked
 * again (with a fresh offer), maxRequestsPerRider times at most; after that
 * the order goes to the admin queue. Riders an admin took the order off
 * ('deassigned') are never asked again.
 *
 * Options: attempt (the job counter; the radius widens with time),
 * newRound (start the next round), fromJob (called by the timeout job),
 * reason / partnerId (for the manual-dispatch queue).
 */
export async function tryAutoAssign(orderId, options = {}) {
  const id = String(orderId);

  // Manual dispatch: in a zone set to manual nothing is offered to riders; the
  // order waits for an admin to assign it. Every caller (restaurant confirm,
  // rider reject, timeouts, resend, emergency) comes through here.
  const { isManualForOrder, enterManualQueue } = await import('./manualDispatch.service.js');
  if (await isManualForOrder(id)) {
    return enterManualQueue(id, options);
  }

  const { riderAcceptWindowSeconds, maxRequestsPerRider, retryIntervalSeconds } = await getDispatchSettings();
  const windowMs = riderAcceptWindowSeconds * 1000;
  // Small buffer above the accept window so an in-flight offer isn't reclaimed early.
  const lockTimeout = windowMs + 5000;

  // Claim the dispatch lock atomically; only the winner proceeds. An order
  // still 'assigned' past its window is a lost timeout and may be taken over.
  const { count: claimed } = await prisma.foodOrder.updateMany({
    where: {
      id,
      dispatchingAt: null,
      OR: [
        { dispatchStatus: 'unassigned' },
        {
          dispatchStatus: 'assigned',
          dispatchAcceptedAt: null,
          dispatchAssignedAt: { lt: new Date(Date.now() - lockTimeout) },
        },
      ],
    },
    data: { dispatchingAt: new Date() },
  });

  if (claimed === 0) {
    logger.info(`tryAutoAssign: Skip for ${id} (already dispatching, offered, or accepted).`);
    return null;
  }

  let row = await prisma.foodOrder.findUnique({ where: { id }, include: dispatchInclude });
  const order = toOrder(row);

  try {
    // Ensure the restaurant accepted before dispatching to delivery partners.
    const DISPATCHABLE_STATUSES = [
      'confirmed', 'preparing', 'ready_for_pickup', 'ready', 'reached_pickup', 'picked_up', 'reached_drop',
    ];
    if (!DISPATCHABLE_STATUSES.includes(order.orderStatus)) {
      logger.info(`tryAutoAssign: Skip for ${id} (status ${order.orderStatus} not dispatchable yet).`);
      return order;
    }

    // A stale offer (its timeout job was lost): close it like a timeout first.
    if (row.dispatchStatus === 'assigned' && row.dispatchDeliveryPartnerId) {
      await expireRiderOffer(row, row.dispatchDeliveryPartnerId);
      row = await prisma.foodOrder.findUnique({ where: { id }, include: dispatchInclude });
    }

    const offers = row.dispatchOffers || [];
    const neverAgain = new Set(
      offers.filter((o) => o.action === 'deassigned').map((o) => String(o.partnerId)),
    );
    // Requests each rider has had, from the last time the order was taken off a
    // rider: that starts a new hunt.
    const huntStart = Math.max(0, ...offers.filter((o) => o.action === 'deassigned').map((o) => new Date(o.at).getTime()));
    const asks = new Map();
    for (const o of offers) {
      if (!['offered', 'rejected', 'timeout'].includes(o.action) || new Date(o.at).getTime() < huntStart) continue;
      asks.set(String(o.partnerId), (asks.get(String(o.partnerId)) || 0) + 1);
    }
    const askedOut = [...asks.values()].some((n) => n >= maxRequestsPerRider);
    // Already handed to the admins: a late timer, the watchdog or a decline of
    // the admin's own pick does not start the requests again.
    if (row.awaitingManualAt && askedOut) {
      await enterManualQueue(id, options);
      return order;
    }
    const lastRound = offers.reduce((max, o) => Math.max(max, Number(o.round) || 1), 0);
    const round = options.newRound && lastRound > 0 ? lastRound + 1 : Math.max(lastRound, 1);
    const askedThisRound = new Set(
      offers.filter((o) => (Number(o.round) || 1) === round).map((o) => String(o.partnerId)),
    );

    // The radius widens with the time spent looking, whoever calls: 15 km for
    // the first window, then 25, 40 and 60 km.
    const firstOfferAt = offers.length ? Math.min(...offers.map((o) => new Date(o.at).getTime())) : Date.now();
    const attempt = Math.max(
      Number(options.attempt) || 1,
      Math.floor((Date.now() - firstOfferAt) / windowMs) + 1,
    );
    let maxKm = 15;
    if (attempt === 2) maxKm = 25;
    if (attempt === 3) maxKm = 40;
    if (attempt >= 4) maxKm = 60;

    // Admin alert after ~6 windows with nobody on it. Only from the timeout
    // job, so a run of quick rejects does not repeat it.
    if (attempt >= 6 && options.fromJob) {
      logger.error(`[CRITICAL] Order ${id} unassigned after ${attempt} offer windows. Alerting admin.`);
      try {
        await notifyOwnersSafely([{ ownerType: 'ADMIN', ownerId: 'GLOBAL' }], {
          title: 'Unassigned Order Crisis!',
          body: `Order #${order.order_id || id} has not been picked up for 5+ minutes. Manual intervention required!`,
          data: { type: 'admin_alert_unassigned', orderId: id },
        });
      } catch (err) {
        logger.warn(`Admin notification failed: ${err.message}`);
      }
    }

    const { partners } = await listNearbyOnlineDeliveryPartners(row.restaurant, { maxKm, limit: 100 });
    const candidateIds = partners.map((p) => String(p.partnerId));
    // A rider waiting at (or heading to) this restaurant can take another of its
    // orders while under the admin's per-rider limit.
    const { maxActiveOrdersPerRider } = await getDispatchSettings();
    const [loads, holdingOffer] = await Promise.all([
      getRiderLoads(candidateIds, { maxActive: maxActiveOrdersPerRider, restaurantId: row.restaurantId }),
      getRidersHoldingAnOffer(id, windowMs, candidateIds),
    ]);
    // Riders at their cash ceiling are skipped for cash-collect orders only.
    const cashBlocked = orderCollectsCash(order)
      ? await getCashBlockedPartnerIds(partners.map((p) => p.partnerId))
      : new Set();
    if (cashBlocked.size > 0) {
      logger.warn(
        `[Dispatch] ${cashBlocked.size} rider(s) skipped for order ${id}: cash-in-hand at or above the configured limit.`,
      );
    }

    // A zone in a cohort takes that cohort's riders and riders given any of its zones
    // (none at all while the cohort is switched off); any other zone skips riders who were given
    // other zones. See shared/riderServiceArea.js.
    const orderZoneId = row.zoneId || row.restaurant?.zoneId;
    const { blocked: outsideZone, cohort, zoneInactive } = await riderZoneVerdicts(orderZoneId, candidateIds);
    // These orders never widen to other riders, so say so straight away when
    // none of the riders who may take it is near the restaurant.
    if (partners.length === 0 || partners.every((p) => outsideZone.has(String(p.partnerId)))) {
      await alertNoServingRider(id, order, orderZoneId, cohort, zoneInactive);
    }

    // A rider already collecting from this restaurant first, then the nearest
    // (listNearbyOnlineDeliveryPartners sorts by distance; the sort is stable).
    const collectingHere = (p) => (loads.has(String(p.partnerId)) ? 0 : 1);
    const left = [...partners].sort((a, b) => collectingHere(a) - collectingHere(b)).filter((p) => {
      const key = String(p.partnerId);
      return !neverAgain.has(key) && !loads.get(key)?.block && !cashBlocked.has(key) && !outsideZone.has(key)
        && (asks.get(key) || 0) < maxRequestsPerRider;
    });
    const free = left.filter((p) => !holdingOffer.has(String(p.partnerId)));
    const next = free.find((p) => !askedThisRound.has(String(p.partnerId)));

    // Everyone who could take it has had all their requests.
    if (askedOut && !left.length) {
      logger.warn(`tryAutoAssign: nobody accepted ${id} after ${maxRequestsPerRider} requests each; waiting for an admin.`);
      await enterManualQueue(id, { reason: 'no_accept' });
      return order;
    }

    if (!next) {
      // Nobody left to ask this round. Look again in one window; if free riders
      // are around and all said no, that look starts the next round.
      const roundOver = free.length > 0;
      logger.info(
        `tryAutoAssign: no rider to ask for ${id} in ${maxKm}km (round ${round}${roundOver ? ', everyone asked' : ''}).`,
      );
      await addOrderJob(
        { action: 'DISPATCH_TIMEOUT_CHECK', orderMongoId: id, orderId: id, attempt: attempt + 1, newRound: roundOver },
        { delay: roundOver && retryIntervalSeconds ? retryIntervalSeconds * 1000 : windowMs },
      );
      return order;
    }

    const basePayload = buildDeliverySocketPayload(order, row.restaurant);
    const payload = await enrichPayloadWithTripRoadDistance(order, basePayload);

    // The order becomes this rider's offer, and only theirs: acceptOrderDelivery
    // lets the assigned rider claim it. Conditional, NOT a blind write -- a
    // rider may have accepted during the awaits above.
    const now = new Date();
    const expiresAt = new Date(now.getTime() + windowMs);
    const offer = await prisma.$transaction(async (tx) => {
      const { count } = await tx.foodOrder.updateMany({
        where: { id, dispatchStatus: 'unassigned', dispatchAcceptedAt: null },
        data: {
          dispatchStatus: 'assigned',
          dispatchDeliveryPartnerId: String(next.partnerId),
          dispatchAssignedAt: now,
          awaitingManualAt: null,
        },
      });
      if (count === 0) return null;
      return tx.orderDispatchOffer.create({
        data: { orderId: id, partnerId: String(next.partnerId), at: now, action: 'offered', expiresAt, round },
      });
    });
    if (!offer) {
      logger.info(`tryAutoAssign: order ${id} was taken during dispatch -- leaving it.`);
      return order;
    }
    // The cohort its zone is in now, kept on the order for reports.
    if (cohort) await snapshotOrderCohort(id, orderZoneId);

    logger.info(
      `Offering order ${id} to rider ${next.partnerId} (${next.distanceKm.toFixed(2)} km, round ${round}) for ${riderAcceptWindowSeconds}s.`,
    );

    const offerFields = {
      offerId: offer.id,
      offerExpiresAt: expiresAt,
      acceptanceDeadlineAt: expiresAt,
      acceptTimeoutSeconds: riderAcceptWindowSeconds,
    };
    const io = getIO();
    if (io) {
      io.to(rooms.delivery(next.partnerId)).emit('new_order', {
        ...payload,
        ...offerFields,
        pickupDistanceKm: next.distanceKm,
      });
    }

    try {
      await notifyOwnersActionableAlert([{ ownerType: 'DELIVERY_PARTNER', ownerId: next.partnerId }], {
        title: 'New order available!',
        body: `Order #${order.order_id || id} is available. You have ${riderAcceptWindowSeconds} seconds to accept!`,
        // Two messages — see notifyOwnersActionableAlert. This alert needs the
        // app's own full-screen UI (only a data-only message triggers it) AND
        // delivery on ROMs that refuse to start the app (only a notification
        // block achieves that). Blending them loses the first.
        //
        // The tag is the contract with the app (cancel(0, tag:) in
        // fcm_service.dart) — change one and you must change the other.
        androidTag: `order_${id}`,
        // The app's incoming channel is the _v3 id; the service default is the
        // stale v1 name, and Android silently downgrades an unknown channel to
        // low importance — no sound, no heads-up.
        androidChannelId: 'incoming_orders_channel_v4',
        data: {
          ...buildIncomingOrderPushData(order, { ...payload, pickupDistanceKm: next.distanceKm }, expiresAt, windowMs),
          offerId: offer.id,
          offerExpiresAt: expiresAt.toISOString(),
          pickupDistanceKm: String(Number(next.distanceKm.toFixed(2))),
        },
      });
    } catch (err) {
      logger.warn(`Offer push failed for order ${id}: ${err.message}`);
    }

    // When the window closes with no answer, the next rider is asked.
    await addOrderJob(
      {
        action: 'DISPATCH_TIMEOUT_CHECK',
        orderMongoId: id,
        orderId: id,
        partnerId: String(next.partnerId),
        offerId: offer.id,
        attempt: attempt + 1,
      },
      { delay: windowMs },
    );

    return order;
  } finally {
    await prisma.foodOrder.update({ where: { id }, data: { dispatchingAt: null } }).catch(() => {});
  }
}

/**
 * The DISPATCH_TIMEOUT_CHECK job. With a partnerId: that rider's offer window
 * closed -- if they still have not answered, the offer times out, their popup
 * is closed and the next rider is asked. Without one: a scheduled look for a
 * rider while nobody was available.
 */
export async function processDispatchTimeout(orderId, partnerId, options = {}) {
  const id = String(orderId);
  const row = await prisma.foodOrder.findUnique({ where: { id }, include: orderInclude });
  if (!row) return;
  if (row.dispatchStatus === 'accepted' || TERMINAL_ORDER_STATUSES.includes(row.orderStatus)) return;

  const attempt = Number(options.attempt) || (row.dispatchOffers?.length || 0) + 1;

  if (partnerId) {
    const stillTheirs =
      row.dispatchStatus === 'assigned' &&
      String(row.dispatchDeliveryPartnerId) === String(partnerId) &&
      !row.dispatchAcceptedAt;
    if (!stillTheirs) return; // answered already, or the order moved on

    // A job from an older offer to the same rider (asked again in a later round).
    if (options.offerId) {
      const offer = (row.dispatchOffers || []).find((o) => o.id === options.offerId);
      if (!offer || offer.action !== 'offered') return;
    }

    logger.info(`Offer to rider ${partnerId} on order ${id} timed out. Asking the next rider.`);
    const expired = await expireRiderOffer(row, partnerId, options.offerId || null);
    if (!expired) return; // accepted at the last moment

    // reason/partnerId only matter in a manual zone: they tell the admins who
    // let the order time out.
    await tryAutoAssign(id, { attempt, reason: 'timeout', partnerId, fromJob: true });
  } else if (row.dispatchStatus === 'unassigned') {
    await tryAutoAssign(id, { attempt, newRound: Boolean(options.newRound), fromJob: true });
  }
}

/** Shared by the restaurant and admin resend endpoints. */
async function resetDispatchAndRehunt(row, activeStatuses) {
  if (!activeStatuses.includes(row.orderStatus)) {
    throw new ValidationError(`Cannot resend notification for order in status: ${row.orderStatus}`);
  }
  if (row.dispatchStatus === 'accepted') {
    throw new ValidationError('A delivery partner has already accepted this order.');
  }

  // Conditional: a rider accepting between the read above and this write used
  // to be overwritten back to 'unassigned', and the order was offered again.
  const reset = await prisma.$transaction(async (tx) => {
    const { count } = await tx.foodOrder.updateMany({
      where: { id: row.id, dispatchStatus: { not: 'accepted' }, dispatchAcceptedAt: null },
      data: { dispatchStatus: 'unassigned', dispatchDeliveryPartnerId: null, awaitingManualAt: null },
    });
    if (!count) return false;
    // A fresh round for everyone, except riders an admin took the order away
    // from: those stay excluded, as they are without a resend.
    await tx.orderDispatchOffer.deleteMany({ where: { orderId: row.id, action: { not: 'deassigned' } } });
    return true;
  });
  if (!reset) throw new ValidationError('A delivery partner has already accepted this order.');
  // Whoever had the popup open loses it now; they may be asked again.
  await withdrawOpenOffer(row).catch((err) => logger.warn(`Closing the offer on ${row.id} failed: ${err?.message || err}`));

  await tryAutoAssign(row.id);
  return { success: true };
}

export async function resendDeliveryNotificationRestaurant(orderId, restaurantId) {
  const identity = buildOrderIdentityFilter(orderId);
  const row = await prisma.foodOrder.findFirst({
    where: { ...identity, restaurantId: String(restaurantId) },
    select: { id: true, orderStatus: true, dispatchStatus: true, dispatchDeliveryPartnerId: true, dispatchAcceptedAt: true },
  });
  if (!row) throw new NotFoundError('Order not found');

  return resetDispatchAndRehunt(row, ['confirmed', 'preparing', 'ready_for_pickup', 'ready']);
}

export async function resendDeliveryNotificationAdmin(orderId) {
  const identity = buildOrderIdentityFilter(orderId);
  const row = await prisma.foodOrder.findFirst({
    where: identity,
    select: { id: true, orderStatus: true, dispatchStatus: true, dispatchDeliveryPartnerId: true, dispatchAcceptedAt: true },
  });
  if (!row) throw new NotFoundError('Order not found');

  if (row.dispatchStatus === 'accepted') {
    throw new ValidationError(
      'A delivery partner has already accepted this order. Please use Deassign & Resend instead.',
    );
  }

  return resetDispatchAndRehunt(row, [
    'confirmed', 'preparing', 'ready_for_pickup', 'ready', 'reached_pickup',
  ]);
}
