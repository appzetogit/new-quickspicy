import { prisma } from '../../../config/prisma.js';
import { checkDeliveryRadius, serviceableRadiusKm } from '../orders/services/order-pricing.service.js';
import { calculateDistanceKm } from './geo.utils.js';
import { restaurantsNearPoint } from './restaurantQuery.util.js';
import { findZoneForPoint } from './zone.service.js';
import { mainZoneIdOf, zoneFamilyIds } from './zoneHierarchy.js';

/**
 * Who may see a restaurant, for every list a customer browses.
 *
 * The rule itself is checkDeliveryRadius -- a restaurant's own radius replaces
 * the platform's, and no radius anywhere means no limit. What lives here is
 * applying it to lists. The feed used to apply it only when the app asked for
 * "nearest" or sent a radius, and search and the dishes list never did, so a
 * customer browsing normally saw every restaurant in the zone and only met the
 * radius at checkout, on a restaurant they had already chosen.
 */

const positiveKm = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * The platform radius, and whether any radius is in force at all.
 *
 * `inForce` is true when the platform has a radius or any restaurant has its
 * own. When it is false nothing is filtered, so a platform that has not set one
 * behaves exactly as it did before this existed.
 *
 * `outerBoundKm` is a safe spatial pre-filter: the farthest any restaurant can
 * reach. It only exists when the platform has a radius, because without one a
 * restaurant with no override has no limit to bound by.
 */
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
        inForce: platformRadiusKm !== null || widestOverrideKm !== null,
        outerBoundKm: platformRadiusKm === null ? null : Math.max(platformRadiusKm, widestOverrideKm ?? 0),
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
 * The restaurants a customer at lat/lng is shown: those of the customer's own
 * zone that deliver to them.
 *
 * Neighbouring branches can be 3 km apart (Cumbum and B.Peta), and one kitchen
 * is often registered once per branch, so going by distance alone showed one
 * branch's restaurants, and the same kitchen twice, in the other. The branch a
 * restaurant is assigned to decides, not where its pin is.
 *
 * The customer's zone is zoneForCustomer's, so someone just past a zone's edge
 * still sees the branch that delivers to them. A restaurant in no zone, or a
 * customer in none, goes by distance only.
 *
 * Within the zone a restaurant is in reach when it is approved, on the map, and within:
 *  - `radiusKm`, when the app passes one -- a customer may narrow the search,
 *    never widen it past what is configured;
 *  - the widest delivery fee band of its zone's fee settings, so everything
 *    listed can actually be priced at checkout;
 *  - its own delivery radius, else the platform's (checkDeliveryRadius).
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
        loadServiceableRadii(), loadRadiusSettings(), zoneForCustomer(latitude, longitude),
    ]);
    const zoneIds = zone ? await zoneFamilyIds(await mainZoneIdOf(zone.id)) : null;
    const asked = positiveKm(radiusKm);
    const boundKm = Math.min(
        asked ?? Infinity,
        serviceable.widestKm ?? Infinity,
        radius.outerBoundKm ?? Infinity,
    );
    const near = await restaurantsNearPoint(
        latitude, longitude, Number.isFinite(boundKm) ? boundKm : UNCONFIGURED_REACH_KM,
    );
    const distanceById = new Map();
    const outOfRangeById = new Map();
    if (!near.length && !includeOutOfRange) return { requiresLocation: false, distanceById, outOfRangeById };

    for (const row of near) {
        const { id, distanceInKm } = row;
        if (zoneIds && row.zoneId && !zoneIds.includes(row.zoneId)) continue;
        if (asked !== null && distanceInKm > asked) continue;
        const bandKm = serviceable.forZone(row.zoneId);
        if (bandKm !== null && distanceInKm > bandKm) continue;
        const { withinRadius } = checkDeliveryRadius({
            distanceKm: distanceInKm,
            restaurantRadiusKm: row.deliveryRadiusKm,
            platformRadiusKm: radius.platformRadiusKm,
        });
        if (withinRadius) distanceById.set(id, distanceInKm);
    }
    if (includeOutOfRange && zoneIds) {
        await addZoneOutOfRange({ zoneIds, latitude, longitude, distanceById, outOfRangeById, serviceable, radius });
    }
    return { requiresLocation: false, distanceById, outOfRangeById };
}

/**
 * The farthest this restaurant delivers: the tighter of its zone's fee bands
 * and its own radius (else the platform's). Null means no limit.
 */
function deliveryLimitKm(restaurant, serviceable, radius) {
    const bandKm = serviceable.forZone(restaurant?.zoneId || null);
    const { limitKm } = checkDeliveryRadius({
        distanceKm: null,
        restaurantRadiusKm: restaurant?.deliveryRadiusKm,
        platformRadiusKm: radius.platformRadiusKm,
    });
    const limits = [bandKm, limitKm].filter((v) => v !== null && Number.isFinite(Number(v))).map(Number);
    return limits.length ? Math.min(...limits) : null;
}

/**
 * The zone a customer at this point belongs to: the zone they stand in, else
 * the zone of the nearest restaurant whose delivery radius reaches them.
 *
 * The apps show no restaurants at all to a customer in no zone, so someone just
 * past a zone's edge saw nothing while restaurants round the corner delivered
 * to them. The delivery radius decides now, however small the zone is drawn.
 *
 * Only a restaurant with a real limit (its own radius, the platform's or the
 * fee bands) counts: with none set, "reaches" would be true a city away.
 *
 * For customers only. Where a restaurant or a rider belongs is still
 * findZoneForPoint: inside the boundary or not.
 *
 * @returns {Promise<{ id: string, name: string, zoneName: string|null, byRadius: boolean } | null>}
 */
export async function zoneForCustomer(lat, lng) {
    const inside = await findZoneForPoint(lat, lng);
    if (inside) return { ...inside, byRadius: false };

    const [serviceable, radius] = await Promise.all([loadServiceableRadii(), loadRadiusSettings()]);
    const boundKm = Math.min(serviceable.widestKm ?? Infinity, radius.outerBoundKm ?? Infinity);
    // Nearest first.
    const near = await restaurantsNearPoint(lat, lng, Number.isFinite(boundKm) ? boundKm : UNCONFIGURED_REACH_KM);
    const zoneIds = [...new Set(near
        .filter((row) => {
            const limitKm = deliveryLimitKm(row, serviceable, radius);
            return row.zoneId && limitKm !== null && row.distanceInKm <= limitKm;
        })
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
