import { prisma } from '../../../config/prisma.js';
import { checkDeliveryRadius, serviceableRadiusKm } from '../orders/services/order-pricing.service.js';
import { calculateDistanceKm } from './geo.utils.js';
import { restaurantsNearPoint } from './restaurantQuery.util.js';
import { findZoneForPoint, pointIsInZone } from './zone.service.js';
import { mainZoneIdOf, zoneFamilyIds } from './zoneHierarchy.js';

/**
 * Who may see a restaurant, for every list a customer browses.
 *
 * The client's rule (30 Dec 2026), the same here and at checkout
 * (order-pricing.service.js):
 *  - a restaurant with its own delivery radius: that radius alone decides,
 *    whatever zone the customer is in;
 *  - one without: only customers inside its zone, and within the fee bands and
 *    the platform radius.
 * What lives here is applying it to lists. The feed used to apply it only when the app asked for
 * "nearest" or sent a radius, and search and the dishes list never did, so a
 * customer browsing normally saw every restaurant in the zone and only met the
 * radius at checkout, on a restaurant they had already chosen.
 */

const positiveKm = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};

/** The platform radius, and the widest radius any restaurant has of its own. */
export async function loadRadiusSettings() {
    const [settings, widest] = await Promise.all([
        prisma.foodBusinessSettings.findFirst({ select: { discoveryRadiusKm: true } }),
        prisma.foodRestaurant.aggregate({
            where: { status: 'approved', deliveryRadiusKm: { not: null } },
            _max: { deliveryRadiusKm: true },
        }),
    ]);
    const platformRadiusKm = positiveKm(settings?.discoveryRadiusKm);
    const widestOverrideKm = positiveKm(widest?._max?.deliveryRadiusKm);
    return {
        platformRadiusKm,
        widestOverrideKm,
    };
}

/**
 * How far each zone's delivery fee bands reach, in km.
 *
 * A zone with bands of its own uses them; one without falls back to the global
 * fee settings, as pricing does. Null means no bands anywhere: no limit.
 */
async function loadServiceableRadii() {
    const rows = await prisma.foodFeeSettings.findMany({
        where: { isActive: true },
        orderBy: { createdAt: 'desc' },
        select: {
            zoneId: true,
            deliveryFeeBands: { select: { minDistanceKm: true, maxDistanceKm: true, fee: true } },
        },
    });
    const kmOf = (row) => serviceableRadiusKm({
        deliveryFeeRanges: (row?.deliveryFeeBands || []).map((b) => ({
            min: Number(b.minDistanceKm), max: Number(b.maxDistanceKm), fee: Number(b.fee),
        })),
    });
    // Newest active row wins, the same row loadActiveFeeSettings would use.
    const globalRow = rows.find((r) => r.zoneId === null) || null;
    const globalKm = kmOf(globalRow);
    const byZone = new Map();
    for (const row of rows) {
        if (row.zoneId === null || byZone.has(row.zoneId)) continue;
        byZone.set(row.zoneId, kmOf(row) ?? globalKm);
    }
    const all = [globalKm, ...byZone.values()];
    return {
        forZone: (zoneId) => (zoneId && byZone.has(zoneId) ? byZone.get(zoneId) : globalKm),
        widestKm: all.includes(null) || !all.length ? null : Math.max(...all),
    };
}

/** Bound for the spatial pre-filter when nothing configures one. */
const UNCONFIGURED_REACH_KM = 100;

/**
 * The restaurants a customer at lat/lng is shown: those with their own
 * delivery radius that reaches them, and those of the zone they stand in.
 *
 * Neighbouring branches can be 3 km apart (Cumbum and B.Peta), and one kitchen
 * is often registered once per branch, so going by distance alone showed one
 * branch's restaurants, and the same kitchen twice, in the other. The branch a
 * restaurant is assigned to decides, not where its pin is.
 *
 * A customer in no zone sees only restaurants whose own radius reaches them. A
 * restaurant in no zone has no boundary to check and goes by distance.
 *
 * `radiusKm`, when the app passes one, narrows either kind and never widens it.
 * A restaurant without its own radius must also be within:
 *  - the widest delivery fee band of its zone's fee settings;
 *  - the platform's delivery radius, when one is set.
 *
 * Returns { requiresLocation: true } without a usable point, else
 * { distanceById: Map(id -> km) }.
 */
export async function restaurantsInReach({ lat, lng, radiusKm, includeOutOfRange = false } = {}) {
    const latitude = lat === undefined || lat === null || lat === '' ? NaN : Number(lat);
    const longitude = lng === undefined || lng === null || lng === '' ? NaN : Number(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return { requiresLocation: true, distanceById: new Map() };
    }

    const [serviceable, radius, zone] = await Promise.all([
        loadServiceableRadii(), loadRadiusSettings(), findZoneForPoint(latitude, longitude),
    ]);
    const zoneIds = zone ? await zoneFamilyIds(await mainZoneIdOf(zone.id)) : [];
    const asked = positiveKm(radiusKm);
    const boundKm = Math.min(asked ?? Infinity, farthestReachKm(serviceable, radius));
    const near = await restaurantsNearPoint(
        latitude, longitude, boundKm,
    );
    const distanceById = new Map();
    const outOfRangeById = new Map();
    if (!near.length && !includeOutOfRange) return { requiresLocation: false, distanceById, outOfRangeById };

    for (const row of near) {
        const { id, distanceInKm } = row;
        if (zoneBound(row) && !zoneIds.includes(row.zoneId)) continue;
        if (asked !== null && distanceInKm > asked) continue;
        const limitKm = deliveryLimitKm(row, serviceable, radius);
        if (limitKm === null || distanceInKm <= limitKm) distanceById.set(id, distanceInKm);
    }
    if (includeOutOfRange && zoneIds.length) {
        await addZoneOutOfRange({ zoneIds, latitude, longitude, distanceById, outOfRangeById, serviceable, radius });
    }
    return { requiresLocation: false, distanceById, outOfRangeById };
}

/** Without a radius of its own, a restaurant serves only its zone. */
const zoneBound = (restaurant) =>
    Boolean(restaurant?.zoneId) && positiveKm(restaurant?.deliveryRadiusKm) === null;

/**
 * The farthest this restaurant delivers: its own radius, else the tighter of
 * its zone's fee bands and the platform's radius. Null means no limit.
 */
function deliveryLimitKm(restaurant, serviceable, radius) {
    const own = positiveKm(restaurant?.deliveryRadiusKm);
    if (own !== null) return own;
    const limits = [serviceable.forZone(restaurant?.zoneId || null), radius.platformRadiusKm]
        .filter((v) => v !== null);
    return limits.length ? Math.min(...limits) : null;
}

/** The farthest any restaurant can reach, for the spatial pre-filter. */
function farthestReachKm(serviceable, radius) {
    const shared = Math.min(serviceable.widestKm ?? Infinity, radius.platformRadiusKm ?? Infinity);
    const farthest = Math.max(shared, radius.widestOverrideKm ?? 0);
    return Number.isFinite(farthest) ? farthest : UNCONFIGURED_REACH_KM;
}

/**
 * The zone a customer at this point belongs to: the zone they stand in, else
 * the zone of the nearest restaurant whose own delivery radius reaches them.
 *
 * The apps show no restaurants at all to a customer in no zone, so a radius
 * that reaches past the zone's edge has to put that customer in the zone.
 * Restaurants without a radius of their own never do: they serve their zone only.
 *
 * For customers only. Where a restaurant or a rider belongs is still
 * findZoneForPoint: inside the boundary or not.
 *
 * @returns {Promise<{ id: string, name: string, zoneName: string|null, byRadius: boolean } | null>}
 */
export async function zoneForCustomer(lat, lng) {
    const inside = await findZoneForPoint(lat, lng);
    if (inside) return { ...inside, byRadius: false };

    const { widestOverrideKm } = await loadRadiusSettings();
    if (widestOverrideKm === null) return null;
    // Nearest first.
    const near = await restaurantsNearPoint(lat, lng, widestOverrideKm);
    const zoneIds = [...new Set(near
        .filter((row) => row.zoneId && row.distanceInKm <= (positiveKm(row.deliveryRadiusKm) ?? -1))
        .map((row) => row.zoneId))];
    if (!zoneIds.length) return null;

    const zones = await prisma.foodZone.findMany({
        where: { id: { in: zoneIds }, isActive: true },
        select: { id: true, name: true, zoneName: true },
    });
    const byId = new Map(zones.map((z) => [z.id, z]));
    const zone = zoneIds.map((id) => byId.get(id)).find(Boolean);
    return zone ? { ...zone, byRadius: true } : null;
}

/** For a restaurant that serves only its zone, to a customer outside it. */
export function outsideZoneMessage(restaurantName) {
    return `${restaurantName || 'This restaurant'} delivers only inside its own area, and this address is outside it. Please choose another restaurant or address.`;
}

/** "You're 7.2 km away; Biryani House delivers within 5 km." */
export function outOfRangeMessage({ restaurantName, distanceKm, limitKm }) {
    const name = restaurantName || 'This restaurant';
    const limit = Number.isInteger(Number(limitKm)) ? Number(limitKm) : Number(limitKm).toFixed(1);
    return `You're ${Number(distanceKm).toFixed(1)} km away; ${name} delivers within ${limit} km.`;
}

/**
 * Restaurants of the customer's zone that cannot deliver to them, for apps
 * that list them greyed out (?includeOutOfRange=true).
 *
 * Only the customer's own zone, like the rest of the list. Restaurants with no coordinates are skipped (no distance to show),
 * and so is one that is in range but was left out by the app's own radiusKm.
 */
async function addZoneOutOfRange({ zoneIds, latitude, longitude, distanceById, outOfRangeById, serviceable, radius }) {
    const rows = await prisma.foodRestaurant.findMany({
        where: { zoneId: { in: zoneIds }, status: 'approved', latitude: { not: null }, longitude: { not: null } },
        select: { id: true, zoneId: true, latitude: true, longitude: true, deliveryRadiusKm: true },
    });
    for (const row of rows) {
        if (distanceById.has(row.id)) continue;
        const distanceKm = calculateDistanceKm(
            { latitude: Number(row.latitude), longitude: Number(row.longitude) },
            { latitude, longitude },
        );
        const limitKm = deliveryLimitKm(row, serviceable, radius);
        if (distanceKm === null || limitKm === null || distanceKm <= limitKm) continue;
        outOfRangeById.set(row.id, { distanceKm, limitKm });
    }
}

/**
 * Whether one restaurant delivers to lat/lng, for its page and the cart.
 *
 * Same limits as the lists and checkout. Without a usable point, or for a
 * restaurant with no coordinates, the answer is null: unknown, not "no".
 *
 * @returns {Promise<null | { isDeliverable: boolean, distanceKm: number, deliveryLimitKm: number|null, notDeliverableReason: string|null }>}
 */
export async function deliverabilityAt(restaurant, lat, lng) {
    const latitude = lat === undefined || lat === null || lat === '' ? NaN : Number(lat);
    const longitude = lng === undefined || lng === null || lng === '' ? NaN : Number(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    if (restaurant?.latitude == null || restaurant?.longitude == null) return null;
    const distanceKm = calculateDistanceKm(
        { latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) },
        { latitude, longitude },
    );
    if (distanceKm === null) return null;
    const [serviceable, radius] = await Promise.all([loadServiceableRadii(), loadRadiusSettings()]);
    const limitKm = deliveryLimitKm(restaurant, serviceable, radius);
    if (zoneBound(restaurant) && !(await pointIsInZone(restaurant.zoneId, latitude, longitude))) {
        return {
            isDeliverable: false,
            distanceKm,
            deliveryLimitKm: limitKm,
            notDeliverableReason: outsideZoneMessage(restaurant.restaurantName),
        };
    }
    const isDeliverable = limitKm === null || distanceKm <= limitKm;
    return {
        isDeliverable,
        distanceKm,
        deliveryLimitKm: limitKm,
        notDeliverableReason: isDeliverable ? null : outOfRangeMessage({
            restaurantName: restaurant.restaurantName, distanceKm, limitKm,
        }),
    };
}

/**
 * Whether a customer at lat/lng is inside this restaurant's delivery radius.
 *
 * Straight-line distance, as the feed has always measured it. A restaurant with
 * no coordinates passes: an unknown distance is not evidence of a long trip.
 */
export function withinDeliveryRadius(restaurant, lat, lng, platformRadiusKm) {
    const hasPoint = restaurant?.latitude != null && restaurant?.longitude != null;
    const distanceKm = hasPoint
        ? calculateDistanceKm(
            { latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) },
            { latitude: Number(lat), longitude: Number(lng) },
        )
        : null;
    return checkDeliveryRadius({
        distanceKm,
        restaurantRadiusKm: restaurant?.deliveryRadiusKm,
        platformRadiusKm,
    }).withinRadius;
}

/** deliverabilityAt for a restaurant id: null when unknown or not found. */
export async function deliverabilityOfRestaurant(restaurantId, lat, lng) {
    if (!restaurantId) return null;
    const row = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { restaurantName: true, latitude: true, longitude: true, zoneId: true, deliveryRadiusKm: true },
    }).catch(() => null);
    return row ? deliverabilityAt(row, lat, lng) : null;
}
