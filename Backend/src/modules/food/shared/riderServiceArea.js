import { prisma } from '../../../config/prisma.js';
import { isId } from '../../../utils/helpers.js';
import { loadZoneTree } from './zoneHierarchy.js';

/**
 * Which riders may serve a zone.
 *
 * Two rules, both checked on every automatic offer, in the manual picker and
 * again when a rider accepts:
 *
 * 1. Cohorts. A cohort is two or more zones of one city, small zones included
 *    (FoodRiderCohort). An order whose zone (or the zone it is drawn inside)
 *    is in a cohort only goes to riders mapped to that cohort -- who serve
 *    every zone of it -- never to another cohort's
 *    riders however close, and never to riders with no cohort. A cohort that
 *    is switched off takes nobody: its orders wait for an admin. An order
 *    from a zone in no cohort is not limited by this rule.
 *
 * 2. Zones. A rider serves their home zone (FoodDeliveryPartner.zoneId) plus
 *    their serviceZoneIds (small zones of their main zone they were given).
 *    Restricted zones only offer orders to riders who serve them:
 *     - every small zone (a zone with a main zone), always -- and orders are
 *       never widened to other small zones;
 *     - any other zone an admin switched to "riders from this zone only"
 *       (FoodZone.ridersFromZoneOnly). Neither applies inside a cohort: its
 *       riders serve all of its zones.
 *    A main zone that is restricted takes riders serving it or any of its
 *    small zones: a restaurant inside the main zone but outside every small
 *    zone is nobody's small zone, so everyone in that main zone may take it.
 *
 * Everything else goes purely by distance, as before.
 */

/** Why a rider may not take an order from a zone. */
export const RIDER_BLOCK = Object.freeze({
    ZONE_INACTIVE: 'zone_inactive',
    COHORT_INACTIVE: 'cohort_inactive',
    OTHER_COHORT: 'other_cohort',
    NO_COHORT: 'no_cohort',
    NOT_IN_ZONE: 'not_in_zone',
});

/** Cohort reasons: the ones a rider accepting an offer is re-checked for. */
export const COHORT_BLOCKS = new Set([RIDER_BLOCK.ZONE_INACTIVE, RIDER_BLOCK.COHORT_INACTIVE, RIDER_BLOCK.OTHER_COHORT, RIDER_BLOCK.NO_COHORT]);

/**
 * True when the zone exists and is switched off. A switched-off zone takes no
 * new automatic offers (BR-10): its orders wait for an admin, and orders
 * already given out carry on.
 */
export async function zoneIsSwitchedOff(zoneId) {
    if (!isId(zoneId)) return false;
    const zone = await prisma.foodZone.findUnique({ where: { id: String(zoneId) }, select: { isActive: true } });
    return Boolean(zone && !zone.isActive);
}

/**
 * Oldest GPS fix that still counts a rider as reachable: dispatch skips online
 * riders whose last ping is older (DISPATCH_STALE_GPS_MS, default 45 min), and
 * the admin maps show the same set.
 */
export const riderGpsFreshSince = () =>
    new Date(Date.now() - (Number(process.env.DISPATCH_STALE_GPS_MS) || 45 * 60 * 1000));

/** True when the zone only takes riders who serve it. */
export async function zoneRestrictsRiders(zoneId) {
    if (!isId(zoneId)) return false;
    const zone = await prisma.foodZone.findUnique({
        where: { id: String(zoneId) },
        select: { ridersFromZoneOnly: true, parentZoneId: true },
    });
    return Boolean(zone?.parentZoneId || zone?.ridersFromZoneOnly);
}

/**
 * The cohort a zone is in: the zone's own, else the one the zone it is drawn
 * inside is in. { id, code, name, isActive, cohortZoneId }, or null when
 * neither is in a cohort (or the cohort is deleted). Read fresh: an admin
 * switching a cohort off must stop offers at once.
 */
export async function cohortOfZone(zoneId) {
    if (!isId(zoneId)) return null;
    const id = String(zoneId);
    const zone = (await loadZoneTree(id)).get(id);
    const candidates = [id, zone?.parentZoneId].filter(Boolean);
    const links = await prisma.foodRiderCohortZone.findMany({
        where: { zoneId: { in: candidates } },
        select: { zoneId: true, cohort: { select: { id: true, code: true, name: true, isActive: true, deletedAt: true } } },
    });
    // The zone's own cohort wins over its parent's.
    for (const cid of candidates) {
        const cohort = links.find((l) => l.zoneId === cid)?.cohort;
        if (cohort && !cohort.deletedAt) {
            return { id: cohort.id, code: cohort.code, name: cohort.name, isActive: cohort.isActive, cohortZoneId: cid };
        }
    }
    return null;
}

/** The zones whose riders count as serving `zoneId`. */
async function zonesThatServe(zoneId) {
    const id = String(zoneId);
    const byId = await loadZoneTree(id);
    const zone = byId.get(id);
    if (zone?.parentZoneId) return new Set([id]);
    const small = [...byId.values()].filter((z) => z.parentZoneId === id).map((z) => z.id);
    return new Set([id, ...small]);
}

/**
 * Of the given riders, those who may not take an order from `zoneId`, each
 * with the reason (RIDER_BLOCK). Riders not in the map may take it. Empty when
 * the zone is in no cohort and not restricted.
 *
 * @param {string|null} zoneId the order's zone (the restaurant's)
 * @param {string[]} partnerIds
 * @returns {Promise<{blocked: Map<string, string>, cohort: object|null}>}
 */
export async function riderZoneVerdicts(zoneId, partnerIds = []) {
    const ids = [...new Set(partnerIds.map(String).filter(isId))];
    const blocked = new Map();
    if (!isId(zoneId)) return { blocked, cohort: null };

    const [cohort, restricts, switchedOff] = await Promise.all([
        cohortOfZone(zoneId), zoneRestrictsRiders(zoneId), zoneIsSwitchedOff(zoneId),
    ]);
    if (switchedOff) {
        for (const id of ids) blocked.set(id, RIDER_BLOCK.ZONE_INACTIVE);
        return { blocked, cohort, zoneInactive: true };
    }
    if (!ids.length || (!cohort && !restricts)) return { blocked, cohort };

    const riders = await prisma.foodDeliveryPartner.findMany({
        where: { id: { in: ids } },
        select: { id: true, zoneId: true, serviceZoneIds: true, cohortId: true },
    });
    const byId = new Map(riders.map((r) => [r.id, r]));
    const accepted = restricts ? await zonesThatServe(zoneId) : null;

    for (const id of ids) {
        const rider = byId.get(id);
        if (cohort) {
            if (!cohort.isActive) { blocked.set(id, RIDER_BLOCK.COHORT_INACTIVE); continue; }
            if (!rider?.cohortId) { blocked.set(id, RIDER_BLOCK.NO_COHORT); continue; }
            if (rider.cohortId !== cohort.id) { blocked.set(id, RIDER_BLOCK.OTHER_COHORT); continue; }
            // In the cohort: every zone of it, and every zone inside one, is theirs.
            continue;
        }
        if (accepted) {
            const serves = rider ? zonesOfRider(rider) : [];
            if (!serves.some((z) => accepted.has(z))) blocked.set(id, RIDER_BLOCK.NOT_IN_ZONE);
        }
    }
    return { blocked, cohort };
}

/**
 * The ids, of those given, of riders who may not serve the zone. Empty when
 * the zone is in no cohort and not restricted, so callers can filter with it
 * unconditionally.
 *
 * @param {string|null} zoneId
 * @param {string[]} partnerIds
 * @returns {Promise<Set<string>>}
 */
export async function ridersOutsideZone(zoneId, partnerIds = []) {
    const { blocked } = await riderZoneVerdicts(zoneId, partnerIds);
    return new Set(blocked.keys());
}

/**
 * Records on an order the cohort its zone is in, the first time a rider is
 * given it. Never overwritten: later cohort changes do not rewrite history.
 */
export async function snapshotOrderCohort(orderId, zoneId) {
    if (!isId(orderId)) return;
    const cohort = await cohortOfZone(zoneId);
    if (!cohort) return;
    await prisma.foodOrder.updateMany({ where: { id: String(orderId), cohortId: null }, data: { cohortId: cohort.id } });
}

/** Every zone a rider serves, home zone first. */
export function zonesOfRider(rider) {
    return [...new Set([rider?.zoneId, ...(rider?.serviceZoneIds || [])].filter(Boolean).map(String))];
}

/** What a reason means, for admins (manual picker) and riders. */
export function riderBlockText(reason, cohort) {
    const name = cohort?.name ? `${cohort.name} (${cohort.code})` : 'its cohort';
    switch (reason) {
        case RIDER_BLOCK.ZONE_INACTIVE: return 'The zone is switched off';
        case RIDER_BLOCK.COHORT_INACTIVE: return `Cohort ${name} is switched off`;
        case RIDER_BLOCK.OTHER_COHORT: return `In another cohort, not ${name}`;
        case RIDER_BLOCK.NO_COHORT: return `Not in cohort ${name}`;
        case RIDER_BLOCK.NOT_IN_ZONE: return "Doesn't serve this zone";
        default: return '';
    }
}
