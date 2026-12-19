import { prisma } from '../../../../config/prisma.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { isId } from '../../../../utils/helpers.js';
import { changedFields, logZoneAudit } from '../../shared/zoneAudit.js';
import { assertNoActiveOrderForZoneChange } from '../../shared/riderActiveOrder.js';
import { cohortOfZone } from '../../shared/riderServiceArea.js';
import { assertRiderZonesInCohort, tellRiderAreaChanged } from './cohort.service.js';

/**
 * Where a rider works: their home zone and the small zones they serve, and
 * what the rider app shows of it. Cohorts themselves (groups of main zones)
 * are in cohort.service.js; dispatch rules are in shared/riderServiceArea.js.
 */

/**
 * The zones a rider serves, from what a form sent.
 *
 * `zoneId` is the home zone and `serviceZoneIds` the other zones they serve:
 * the small zones of their main zone. All of them must be in one main zone (a
 * rider works in one main zone). Fields not sent keep their current value.
 * Returns {} when neither was sent, else { zoneId, serviceZoneIds }.
 *
 * Checked here, not only on the form:
 *  - a deleted zone is never accepted;
 *  - a zone the rider did not already have must be switched on (a zone that is
 *    switched off later is kept, so turning a zone off does not strip riders);
 *  - with `city` given, a newly given zone must be in that city, and when the
 *    rider's city changes (`cityChanged`) every zone they keep must be in the
 *    new one. Zones with no city recorded are not checked.
 *
 * @param {object} body
 * @param {{zoneId?: string|null, serviceZoneIds?: string[]}} current
 * @param {{city?: string|null, cityChanged?: boolean}} [opts]
 */
export async function resolveRiderZones(body = {}, current = {}, { city = null, cityChanged = false } = {}) {
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    if (!has('zoneId') && !has('serviceZoneIds')) {
        // Only the city changed: the zones they keep must be in the new city.
        if (cityChanged) {
            const kept = [current.zoneId, ...(current.serviceZoneIds || [])].filter(isId);
            await assertRiderZonesUsable(kept, new Set(kept), city, true);
        }
        return {};
    }

    let zoneId = has('zoneId') ? String(body.zoneId ?? '').trim() || null : current.zoneId || null;
    let list = current.serviceZoneIds || [];
    if (has('serviceZoneIds')) {
        const raw = body.serviceZoneIds;
        // Multipart forms send a list as a JSON string or a comma-separated one.
        let parsed = raw;
        if (typeof raw === 'string') {
            try { parsed = JSON.parse(raw); } catch { parsed = raw.split(','); }
        }
        if (parsed !== null && parsed !== undefined && !Array.isArray(parsed)) {
            throw new ValidationError('serviceZoneIds must be a list');
        }
        list = (parsed || []).map((v) => String(v ?? '').trim()).filter(Boolean);
    }

    const all = [...new Set([zoneId, ...list].filter(Boolean))];
    if (all.length > 50) throw new ValidationError('Too many zones for one rider');
    if (all.some((id) => !isId(id))) throw new ValidationError('Choose a valid zone');
    const had = new Set([current.zoneId, ...(current.serviceZoneIds || [])].filter(Boolean).map(String));
    const zones = await assertRiderZonesUsable(all, had, city, cityChanged);

    const mains = new Map();
    for (const z of zones) mains.set(z.parentZoneId || z.id, z.name);
    if (mains.size > 1) {
        throw new ValidationError(
            `A rider works in one main zone. These zones are in different main zones: ${zones.map((z) => z.name).join(', ')}.`,
        );
    }

    if (!zoneId && list.length) [zoneId] = list;
    const serviceZoneIds = [...new Set(list)].filter((id) => id !== zoneId);
    return { zoneId: zoneId || null, serviceZoneIds };
}

/**
 * Logs a rider's move between zones (previous zones, new zones, admin, time)
 * when their zones actually changed.
 */
export async function logRiderZoneChange(before = {}, after = {}, adminId = null) {
    const prev = { zoneId: before.zoneId || null, serviceZoneIds: before.serviceZoneIds || [] };
    const next = { zoneId: after.zoneId || null, serviceZoneIds: after.serviceZoneIds || [] };
    const diff = changedFields(prev, next);
    if (!diff) return;
    await logZoneAudit({
        action: 'rider_zones_changed', riderId: after.id || before.id, zoneId: next.zoneId, adminId, before: prev, after: next,
    });
}

export const sameCity = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * Loads the given zones and refuses any that are deleted, newly given while
 * switched off, or in another city (see resolveRiderZones). Returns the zones.
 *
 * @param {string[]} ids
 * @param {Set<string>} had zones the rider already serves
 * @param {string|null} city the rider's city, if known
 * @param {boolean} cityChanged check kept zones against the city as well
 */
async function assertRiderZonesUsable(ids, had, city, cityChanged) {
    if (!ids.length) return [];
    const zones = await prisma.foodZone.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, parentZoneId: true, isActive: true, deletedAt: true, city: true },
    });
    if (zones.length !== ids.length) throw new ValidationError('Choose a valid zone');
    if (zones.some((z) => z.deletedAt)) {
        throw new ValidationError('That zone no longer exists. Choose another zone.');
    }
    for (const z of zones) {
        const isNew = !had.has(z.id);
        if (isNew && !z.isActive) {
            throw new ValidationError(`${z.name} is switched off. Choose an active zone.`);
        }
        if (city && z.city && (isNew || cityChanged) && !sameCity(z.city, city)) {
            throw new ValidationError(
                cityChanged && !isNew
                    ? `The rider now works in ${city}, but ${z.name} is in ${z.city}. Choose their zones in ${city}.`
                    : `${z.name} is in ${z.city}, not ${city}. Choose a zone in the rider's city.`,
            );
        }
    }
    return zones;
}

/**
 * Sets a rider's home zone and/or cohort. `null` clears either one; a field left
 * out is left as it is.
 */
export async function setRiderServiceArea(riderId, body = {}, { adminId = null } = {}) {
    if (!isId(riderId)) throw new ValidationError('Rider not found');
    const rider = await prisma.foodDeliveryPartner.findUnique({
        where: { id: String(riderId) },
        select: { id: true, deletedAt: true, zoneId: true, serviceZoneIds: true, city: true, cohortId: true },
    });
    if (!rider || rider.deletedAt) throw new ValidationError('Rider not found');

    const data = await resolveRiderZones(body, rider, { city: rider.city });
    await assertNoActiveOrderForZoneChange(rider, data);
    if (!Object.keys(data).length) throw new ValidationError('Nothing to change: send zoneId and/or serviceZoneIds');
    for (const zoneId of [data.zoneId, ...data.serviceZoneIds]) {
        await assertRiderZonesInCohort(rider.cohortId, zoneId);
    }

    const updated = await prisma.foodDeliveryPartner.update({
        where: { id: rider.id },
        data,
        select: { id: true, name: true, zoneId: true, serviceZoneIds: true, cohortId: true, status: true },
    });
    await logRiderZoneChange(rider, updated, adminId);
    await tellRiderAreaChanged(rider, updated);
    const { cohortId, status, ...shown } = updated;
    return { rider: shown };
}

/**
 * What the rider app shows on its map: the zones the rider serves (home zone
 * first), each with its boundary, plus the main zone they are in. Only orders
 * from restaurants in these zones are offered to them when the zone is a small
 * zone.
 *
 * `cohort` is the rider's cohort, or the one their zone is in ({ id, code,
 * name, isActive, zones }), or null. A rider given one zone of a cohort serves
 * all of them; its zones are
 * also in `zones` with fromCohort: true. While the cohort is switched off they
 * get no new orders from its zones.
 */
export async function getRiderServiceArea(riderId) {
    if (!isId(riderId)) throw new ValidationError('Rider not found');
    const rider = await prisma.foodDeliveryPartner.findUnique({
        where: { id: String(riderId) },
        select: { id: true, zoneId: true, serviceZoneIds: true, cohortId: true },
    });
    if (!rider) throw new ValidationError('Rider not found');

    let cohortId = rider.cohortId;
    for (const z of cohortId ? [] : [rider.zoneId, ...(rider.serviceZoneIds || [])]) {
        cohortId = cohortId || (await cohortOfZone(z))?.id || null;
    }
    const cohortRow = isId(cohortId)
        ? await prisma.foodRiderCohort.findUnique({
            where: { id: cohortId },
            select: {
                id: true, code: true, name: true, isActive: true, deletedAt: true,
                zones: {
                    select: { zone: { select: { id: true, name: true, serviceLocation: true, coordinates: true, color: true, isActive: true, deletedAt: true, parentZoneId: true } } },
                },
            },
        })
        : null;
    const cohortZones = cohortRow && !cohortRow.deletedAt
        ? cohortRow.zones.map((l) => l.zone).filter((z) => z && z.isActive && !z.deletedAt)
        : [];

    const ids = [...new Set([rider.zoneId, ...(rider.serviceZoneIds || [])].filter(isId))];
    const zones = ids.length
        ? await prisma.foodZone.findMany({
            where: { id: { in: ids }, isActive: true },
            select: {
                id: true, name: true, serviceLocation: true, coordinates: true, parentZoneId: true, color: true,
                parentZone: { select: { id: true, name: true, coordinates: true, color: true } },
            },
        })
        : [];
    const byId = new Map(zones.map((z) => [z.id, z]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean)
        .map(({ parentZone, ...z }) => ({ ...z, isHomeZone: z.id === rider.zoneId, isSmallZone: Boolean(z.parentZoneId) }));
    const main = zones.find((z) => z.parentZone)?.parentZone || null;
    const own = new Set(ordered.map((z) => z.id));
    const fromCohort = cohortZones
        .filter((z) => !own.has(z.id))
        .map(({ isActive, deletedAt, ...z }) => ({ ...z, parentZoneId: z.parentZoneId || null, isHomeZone: false, isSmallZone: Boolean(z.parentZoneId), fromCohort: true }));

    return {
        homeZone: ordered.find((z) => z.isHomeZone) || null,
        mainZone: main,
        cohort: cohortRow && !cohortRow.deletedAt
            ? {
                id: cohortRow.id,
                code: cohortRow.code,
                name: cohortRow.name,
                isActive: cohortRow.isActive,
                zones: cohortZones.map((z) => ({ id: z.id, name: z.name })),
            }
            : null,
        zones: [...ordered.map((z) => ({ ...z, fromCohort: false })), ...fromCohort],
    };
}
