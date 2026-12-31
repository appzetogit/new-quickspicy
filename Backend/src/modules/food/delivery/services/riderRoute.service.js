import { prisma } from '../../../../config/prisma.js';
import { NotFoundError } from '../../../../core/auth/errors.js';
import { isId } from '../../../../utils/helpers.js';
import { distanceMeters, MAX_ACCURACY_M, MAX_SPEED_KMH, toFix } from './riderFix.js';

/**
 * The road a rider really took with an order, from accepting it to handing it
 * over (client ADM-09).
 *
 * A point is kept only after a real move, so a phone lying still at the
 * restaurant, whose GPS wanders, adds no kilometres. Fixes that say how exact
 * they are (the live-tracking socket) are kept every 30 m. The availability
 * heartbeat does not say, so it only fills in where the socket has gone quiet.
 */
const MIN_MOVE_M = 30;
const FALLBACK_MOVE_M = 100;
const FALLBACK_QUIET_MS = 30_000;
/** A longer hop than this means no GPS in between: drawn as a straight line. */
const GAP_M = 500;
/** The points go after this long; the distance stays on the order. */
const KEEP_DAYS = 180;

const round2 = (n) => Math.round(n * 100) / 100;

/** orderId:riderId -> the last point this process saw kept. Only saves queries. */
const lastKept = new Map();

export async function recordRoutePoint({ orderIds, riderId, lat, lng, accuracy = null, at = new Date() }) {
    const fix = toFix(lat, lng);
    if (!fix || !riderId || !orderIds?.length) return 0;
    const claimed = Number(accuracy) || 0;
    const exact = claimed > 0 && claimed <= MAX_ACCURACY_M;
    const minMove = Math.max(exact ? MIN_MOVE_M : FALLBACK_MOVE_M, claimed);
    const rider = String(riderId);

    const rows = [];
    for (const orderId of new Set(orderIds.map(String))) {
        const key = `${orderId}:${rider}`;
        const known = lastKept.get(key);
        if (known && distanceMeters(known, fix) < minMove) continue;
        const last = await prisma.foodOrderRoutePoint.findFirst({
            where: { orderId, riderId: rider }, orderBy: [{ at: 'desc' }, { id: 'desc' }],
        });
        if (last) {
            lastKept.set(key, { lat: last.lat, lng: last.lng });
            const ms = at.getTime() - last.at.getTime();
            const metres = distanceMeters(last, fix);
            if (ms <= 0 || metres < minMove || (!exact && ms < FALLBACK_QUIET_MS)) continue;
            if ((metres / Math.max(ms / 1000, 1)) * 3.6 > MAX_SPEED_KMH) continue;
        }
        rows.push({ orderId, riderId: rider, ...fix, at });
    }
    if (!rows.length) return 0;
    await prisma.foodOrderRoutePoint.createMany({ data: rows });
    if (lastKept.size > 2000) lastKept.clear();
    for (const r of rows) lastKept.set(`${r.orderId}:${rider}`, fix);
    return rows.length;
}

/**
 * Kilometres travelled per order, by the rider who has it now.
 * @returns {Promise<Map<string, {points:number, km:number, toRestaurantKm:number, toCustomerKm:number, gapKm:number}>>}
 */
export async function routeDistances(orderIds = []) {
    const ids = orderIds.map(String);
    if (!ids.length) return new Map();
    const rows = await prisma.$queryRaw`
        SELECT "orderId",
               COUNT(*)::int AS points,
               COALESCE(SUM(m), 0)::float8 AS total,
               COALESCE(SUM(m) FILTER (WHERE at > "pickedUpAt"), 0)::float8 AS to_customer,
               COALESCE(SUM(m) FILTER (WHERE m > ${GAP_M}), 0)::float8 AS gap
        FROM (
            SELECT p."orderId", p.at, o."pickedUpAt",
                   ST_DistanceSphere(
                       ST_MakePoint(p.lng, p.lat),
                       LAG(ST_MakePoint(p.lng, p.lat)) OVER (PARTITION BY p."orderId" ORDER BY p.at, p.id)
                   ) AS m
            FROM food_order_route_points p
            JOIN food_orders o ON o.id = p."orderId" AND o."dispatchDeliveryPartnerId" = p."riderId"
            WHERE p."orderId" = ANY(${ids})
        ) hops
        GROUP BY "orderId"`;
    return new Map(rows.map((r) => [r.orderId, {
        points: r.points,
        km: round2(r.total / 1000),
        toRestaurantKm: round2((r.total - r.to_customer) / 1000),
        toCustomerKm: round2(r.to_customer / 1000),
        gapKm: round2(r.gap / 1000),
    }]));
}

/** GET /admin/delivery/earnings/:orderId/route: the line to draw, and its length. */
export async function getOrderRoute(orderId) {
    const order = isId(orderId) ? await prisma.foodOrder.findFirst({
        where: { id: String(orderId) },
        select: {
            id: true, orderId: true, dispatchDeliveryPartnerId: true, addrLat: true, addrLng: true,
            pickedUpAt: true, deliveredAt: true, travelledKm: true,
            restaurant: { select: { restaurantName: true, latitude: true, longitude: true } },
        },
    }) : null;
    if (!order) throw new NotFoundError('Order not found');
    const [points, distances] = await Promise.all([
        prisma.foodOrderRoutePoint.findMany({
            where: { orderId: order.id, riderId: order.dispatchDeliveryPartnerId || '' },
            orderBy: [{ at: 'asc' }, { id: 'asc' }],
            select: { lat: true, lng: true, at: true },
        }),
        routeDistances([order.id]),
    ]);
    return {
        orderId: order.orderId,
        restaurantName: order.restaurant?.restaurantName || '',
        restaurant: toFix(order.restaurant?.latitude, order.restaurant?.longitude),
        customer: toFix(order.addrLat, order.addrLng),
        pickedUpAt: order.pickedUpAt,
        points,
        distance: distances.get(order.id) || null,
        travelledKm: order.travelledKm == null ? distances.get(order.id)?.km ?? null : Number(order.travelledKm),
    };
}

/** Daily: old points are deleted once their distance is written on the order. */
export async function cleanupOldRoutes({ now = new Date(), keepDays = KEEP_DAYS } = {}) {
    const cutoff = new Date(now.getTime() - keepDays * 86400000);
    let removed = 0;
    for (;;) {
        const old = await prisma.foodOrderRoutePoint.findMany({
            where: { at: { lt: cutoff } }, distinct: ['orderId'], select: { orderId: true }, take: 200,
        });
        if (!old.length) return removed;
        const ids = old.map((r) => r.orderId);
        for (const [id, d] of await routeDistances(ids)) {
            await prisma.foodOrder.updateMany({ where: { id }, data: { travelledKm: d.km } });
        }
        removed += (await prisma.foodOrderRoutePoint.deleteMany({ where: { orderId: { in: ids } } })).count;
    }
}
