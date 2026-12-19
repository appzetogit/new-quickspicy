import { prisma } from '../../../../config/prisma.js';
import { ValidationError, ConflictError, NotFoundError } from '../../../../core/auth/errors.js';
import { isId } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { getIO, rooms } from '../../../../config/socket.js';
import { logZoneAudit } from '../../shared/zoneAudit.js';
import { cohortOfZone, zoneIdsOfCohort } from '../../shared/riderServiceArea.js';
import { ONGOING_ORDER_STATUSES, activeOrderOfRider } from '../../shared/riderActiveOrder.js';
import { notifyOwnersSafely } from '../../orders/services/order.helpers.js';

/**
 * Cohorts: two or more zones of one city run together for delivery.
 *
 * - A cohort belongs to one city; its name is unique in that city, its code
 *   (CHT001 ...) is given by the database and never changes.
 * - Any active zones of that city can be added: zones drawn on their own and
 *   small zones drawn inside another. A zone is in at most one cohort
 *   (FoodRiderCohortZone has one row per zone); a zone's small zones come with
 *   it, and a zone and the zones inside it are never split across cohorts.
 * - A rider is in at most one cohort (FoodDeliveryPartner.cohortId). Dispatch
 *   then only offers them orders of zones in their cohort. Riders given one
 *   of its zones instead serve all of them too; see shared/riderServiceArea.js.
 * - Switching a cohort off stops new orders being offered automatically in its
 *   zones; orders already given out carry on. Deleting archives it (deletedAt),
 *   frees its zones and is refused while riders are in it or orders it was
 *   given are still under way.
 * - Every change is in the zone audit log (cohortId set), with the admin.
 */

const MIN_ZONES = 2;
const MAX_ZONES = 100;
const ZONE_SELECT = { id: true, name: true, isActive: true, color: true };

const cleanName = (value) => {
    const name = String(value ?? '').trim().replace(/\s+/g, ' ');
    if (!name) throw new ValidationError('Cohort name is required.');
    if (name.length > 80) throw new ValidationError('Cohort name is too long (max 80 characters).');
    return name;
};

const cleanDescription = (value) => String(value ?? '').trim().slice(0, 300);

/** `expectedUpdatedAt` from a form: the cohort's updatedAt when it was opened. */
function parseExpectedVersion(value) {
    if (value === undefined || value === null || value === '') return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new ValidationError("expectedUpdatedAt must be the cohort's updatedAt");
    return at;
}

const istTime = (d) => d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });

const cohortConflict = (savedAt) => new ConflictError(
    `Someone else saved this cohort at ${istTime(savedAt)}, after you opened it. Reload the page to see their changes, then make yours again.`,
);

const serialize = (row, { riderCount = 0, ongoingOrders } = {}) => {
    const zones = (row.zones || [])
        .map((link) => link.zone)
        .filter(Boolean)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return {
        id: row.id,
        _id: row.id,
        code: row.code,
        name: row.name,
        description: row.description || '',
        cityId: row.cityId,
        cityName: row.city?.name || '',
        isActive: row.isActive,
        status: row.isActive ? 'active' : 'inactive',
        zones,
        zoneIds: zones.map((z) => z.id),
        zoneCount: zones.length,
        riderCount,
        ...(ongoingOrders !== undefined ? { ongoingOrders } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
};

const cohortInclude = {
    city: { select: { id: true, name: true } },
    zones: { select: { zone: { select: ZONE_SELECT } } },
};

const riderCounts = async (cohortIds) => {
    if (!cohortIds.length) return new Map();
    const rows = await prisma.foodDeliveryPartner.groupBy({
        by: ['cohortId'],
        where: { cohortId: { in: cohortIds }, deletedAt: null },
        _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.cohortId, r._count._all]));
};

const ongoingOrderCount = (cohortId) => prisma.foodOrder.count({
    where: { cohortId, orderStatus: { in: ONGOING_ORDER_STATUSES } },
});

async function loadCity(cityId, { mustBeActive = false } = {}) {
    if (!cityId) throw new ValidationError('Please select a city.');
    if (!isId(cityId)) throw new ValidationError('Choose a valid city.');
    const city = await prisma.foodCity.findUnique({ where: { id: String(cityId) }, select: { id: true, name: true, isActive: true } });
    if (!city) throw new ValidationError('Choose a valid city.');
    if (mustBeActive && !city.isActive) throw new ValidationError(`${city.name} is switched off. Switch it on before adding cohorts.`);
    return city;
}

async function loadLiveCohort(id, db = prisma) {
    if (!isId(id)) throw new NotFoundError('Cohort not found');
    const row = await db.foodRiderCohort.findUnique({ where: { id: String(id) }, include: cohortInclude });
    if (!row) throw new NotFoundError('Cohort not found');
    if (row.deletedAt) throw new ValidationError('Cohort is no longer available.');
    return row;
}

async function assertNameFree(db, cityId, name, exceptId = null) {
    const clash = await db.foodRiderCohort.findFirst({
        where: {
            cityId,
            deletedAt: null,
            name: { equals: name, mode: 'insensitive' },
            ...(exceptId ? { id: { not: exceptId } } : {}),
        },
        select: { name: true, code: true },
    });
    if (clash) throw new ValidationError(`A cohort named "${clash.name}" (${clash.code}) already exists in this city.`);
}

/** Holds the city's cohorts still while one is created or changed. */
const lockCity = (tx, cityId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`food_rider_cohort:${cityId}`}))`;

/**
 * Holds zones for the rest of the transaction, so none can be deleted until it
 * is saved. Returns them as they are once held: [{ id, deletedAt }].
 */
const holdZones = (tx, ids) => tx.$queryRaw`
    SELECT "id", "deletedAt" FROM "food_zones" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR SHARE`;

/**
 * Checks the zones picked for a cohort of `city` and returns their ids.
 * `keep` are zones the cohort already has: a zone switched off later stays.
 */
async function checkCohortZones(db, city, value, { cohortId = null, keep = new Set() } = {}) {
    if (value !== undefined && value !== null && !Array.isArray(value)) throw new ValidationError('zoneIds must be a list');
    const ids = [...new Set((value || []).map((v) => String(v ?? '').trim()).filter(Boolean))];
    if (ids.length < MIN_ZONES) throw new ValidationError('A cohort must contain a minimum of two zones.');
    if (ids.length > MAX_ZONES) throw new ValidationError(`A cohort can have at most ${MAX_ZONES} zones.`);
    if (ids.some((id) => !isId(id))) throw new ValidationError('Choose a valid zone.');
    await holdZones(db, ids);

    const zones = await db.foodZone.findMany({
        where: { id: { in: ids } },
        select: {
            id: true, name: true, city: true, cityId: true, isActive: true, deletedAt: true, parentZoneId: true,
            cohortMembership: { select: { cohort: { select: { id: true, name: true, code: true, deletedAt: true } } } },
        },
    });
    if (zones.length !== ids.length) throw new ValidationError('Choose a valid zone.');
    const picked = new Set(ids);
    const nameOf = new Map(zones.map((z) => [z.id, z.name]));
    for (const z of zones) {
        if (z.deletedAt) throw new ValidationError(`${z.name} no longer exists. Choose another zone.`);
        if (z.cityId !== city.id) {
            throw new ValidationError(`${z.name} is in ${z.city || 'another city'}, not ${city.name}. A cohort's zones must all be in its city.`);
        }
        if (!z.isActive && !keep.has(z.id)) throw new ValidationError(`${z.name} is switched off. Only active zones can be added.`);
        const owner = z.cohortMembership?.cohort;
        if (owner && !owner.deletedAt && owner.id !== cohortId) {
            throw new ValidationError(`${z.name} Zone is already assigned to ${owner.name}.`);
        }
        // A small zone and the zone it is drawn inside: one of them is enough.
        if (z.parentZoneId && picked.has(z.parentZoneId)) {
            throw new ValidationError(`${z.name} is inside ${nameOf.get(z.parentZoneId)}, which is already picked. Pick one of them.`);
        }
    }

    // A zone and the zones drawn inside it are never split across two cohorts:
    // an order there would not know whose riders it belongs to.
    const parentIds = [...new Set(zones.map((z) => z.parentZoneId).filter(Boolean))];
    const related = await db.foodZone.findMany({
        where: { deletedAt: null, OR: [{ id: { in: parentIds } }, { parentZoneId: { in: ids } }] },
        select: {
            id: true, name: true, parentZoneId: true,
            cohortMembership: { select: { cohort: { select: { id: true, name: true, code: true, deletedAt: true } } } },
        },
    });
    for (const r of related) {
        const owner = r.cohortMembership?.cohort;
        if (!owner || owner.deletedAt || owner.id === cohortId) continue;
        if (r.parentZoneId && picked.has(r.parentZoneId)) {
            throw new ValidationError(
                `${nameOf.get(r.parentZoneId)} has ${r.name} inside it, which is in cohort ${owner.name} (${owner.code}). A zone and the zones inside it must be in the same cohort.`,
            );
        }
        const child = zones.find((z) => z.parentZoneId === r.id);
        throw new ValidationError(
            `${child?.name || 'This zone'} is inside ${r.name}, which is in cohort ${owner.name} (${owner.code}). A zone and the zones inside it must be in the same cohort.`,
        );
    }
    return ids;
}

/** The unique index on a zone said no: another cohort took it a moment ago. */
const isZoneTaken = (error) => error?.code === 'P2002';
const zoneTakenError = () => new ValidationError('Zone is already mapped to another cohort. Reload the page and choose again.');

/** Riders in no cohort who were given one of these zones. */
const givenAnyZone = (zoneIds) => ({
    cohortId: null,
    deletedAt: null,
    OR: [{ zoneId: { in: zoneIds } }, { serviceZoneIds: { hasSome: zoneIds } }],
});

/** How many riders serve each cohort because they were given one of its zones. */
const zoneRiderCounts = async (cohortIds) => {
    const zonesOf = await Promise.all(cohortIds.map((id) => zoneIdsOfCohort(id)));
    const counts = await Promise.all(zonesOf.map((ids) => prisma.foodDeliveryPartner.count({ where: givenAnyZone(ids) })));
    return new Map(cohortIds.map((id, i) => [id, counts[i]]));
};

/**
 * Tells a cohort's riders (mapped to it, or given one of its zones) their
 * delivery area changed: a socket event the app can refresh its map on, and a
 * notification. `zoneIds` instead tells only riders given one of those zones.
 */
async function tellCohortRiders(cohortId, { title, body, zoneIds = null }) {
    try {
        const riders = await prisma.foodDeliveryPartner.findMany({
            where: zoneIds
                ? { ...givenAnyZone(zoneIds), status: 'approved' }
                : { OR: [{ cohortId, deletedAt: null }, { ...givenAnyZone(await zoneIdsOfCohort(cohortId)), status: 'approved' }] },
            select: { id: true },
        });
        if (!riders.length) return 0;
        const io = getIO();
        for (const r of riders) io?.to(rooms.delivery(r.id)).emit('service_area_updated', { cohortId, title, message: body });
        await notifyOwnersSafely(
            riders.map((r) => ({ ownerType: 'DELIVERY_PARTNER', ownerId: r.id })),
            { title, body, data: { type: 'service_area_updated', cohortId } },
        );
        return riders.length;
    } catch (err) {
        logger.warn(`[Cohorts] could not tell riders of ${cohortId}: ${err?.message || err}`);
        return 0;
    }
}

/** id -> { name, zones: [names] } of the given cohorts, for showing riders. */
export async function cohortLabels(cohortIds = []) {
    const ids = [...new Set(cohortIds.filter(isId).map(String))];
    if (!ids.length) return new Map();
    const rows = await prisma.foodRiderCohort.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, zones: { select: { zone: { select: { name: true } } } } },
    });
    return new Map(rows.map((r) => [r.id, { name: r.name, zones: zoneNames(r) }]));
}

/**
 * Tells one approved rider that an admin moved them to other zones or another
 * cohort: the app reloads its map on this event. Nothing when neither changed.
 */
export async function tellRiderAreaChanged(before, after) {
    const key = (r) => [r.cohortId || '', r.zoneId || '', ...[...(r.serviceZoneIds || [])].sort()].join(',');
    if (after.status !== 'approved' || key(before) === key(after)) return false;
    try {
        const zoneIds = [after.zoneId, ...(after.serviceZoneIds || [])].filter(isId);
        // A zone in a cohort brings the cohort's other zones with it.
        const cohortIds = after.cohortId ? [after.cohortId] : (await Promise.all(zoneIds.map(cohortOfZone))).map((c) => c?.id);
        const own = after.cohortId ? [] : await prisma.foodZone.findMany({ where: { id: { in: zoneIds } }, select: { name: true } });
        const names = [...new Set([
            ...own.map((z) => z.name),
            ...[...(await cohortLabels(cohortIds.filter(Boolean))).values()].flatMap((c) => c.zones),
        ])].sort();
        const title = 'Your delivery area changed';
        const body = names.length
            ? `You now get orders from ${names.join(', ')}.`
            : 'No zone is assigned to you right now. Please contact support.';
        getIO()?.to(rooms.delivery(after.id)).emit('service_area_updated', { cohortId: after.cohortId || null, title, message: body });
        await notifyOwnersSafely([{ ownerType: 'DELIVERY_PARTNER', ownerId: after.id }], { title, body, data: { type: 'service_area_updated' } });
        return true;
    } catch (err) {
        logger.warn(`[Cohorts] could not tell rider ${after.id} their area changed: ${err?.message || err}`);
        return false;
    }
}

const zoneNames = (row) => (row.zones || []).map((l) => l.zone?.name).filter(Boolean).sort();

// ----- reading -----------------------------------------------------------------

/**
 * Cohorts of a city (or every city the admin can see), with totals.
 * Query: cityId, search (name or code), status ('active' | 'inactive').
 */
export async function listCohorts(query = {}) {
    const city = query.cityId ? await loadCity(query.cityId) : null;
    const inCity = city ? { cityId: city.id } : { cityId: { not: null } };
    const base = { deletedAt: null, ...inCity };
    const search = String(query.search ?? '').trim();
    const status = String(query.status ?? '').trim();
    // 'archived': deleted cohorts, which can be restored.
    const archived = status === 'archived';
    const where = {
        ...(archived ? { ...inCity, deletedAt: { not: null } } : base),
        ...(status === 'active' ? { isActive: true } : status === 'inactive' ? { isActive: false } : {}),
        ...(search ? {
            OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { code: { contains: search, mode: 'insensitive' } },
            ],
        } : {}),
    };
    const [rows, total, active, archivedCount] = await Promise.all([
        prisma.foodRiderCohort.findMany({ where, include: cohortInclude, orderBy: [{ code: 'asc' }] }),
        prisma.foodRiderCohort.count({ where: base }),
        prisma.foodRiderCohort.count({ where: { ...base, isActive: true } }),
        prisma.foodRiderCohort.count({ where: { ...inCity, deletedAt: { not: null } } }),
    ]);
    const [counts, viaZone] = await Promise.all([riderCounts(rows.map((r) => r.id)), zoneRiderCounts(rows.map((r) => r.id))]);
    const former = archived ? await formerZonesOf(rows.map((r) => r.id)) : new Map();
    return {
        city: city ? { id: city.id, name: city.name, isActive: city.isActive } : null,
        totals: { total, active, inactive: total - active, archived: archivedCount },
        cohorts: rows.map((row) => ({
            ...serialize(row, { riderCount: counts.get(row.id) || 0 }),
            zoneRiderCount: viaZone.get(row.id) || 0,
            ...(archived ? { status: 'archived', archivedAt: row.deletedAt, formerZoneNames: former.get(row.id) || [] } : {}),
        })),
    };
}

/** The zone names each archived cohort had when it was archived (its zones were freed then). */
async function formerZonesOf(cohortIds) {
    if (!cohortIds.length) return new Map();
    const logs = await prisma.foodZoneAuditLog.findMany({
        where: { cohortId: { in: cohortIds }, action: 'cohort_deleted' },
        orderBy: { createdAt: 'desc' },
        select: { cohortId: true, before: true },
    });
    const out = new Map();
    for (const l of logs) {
        if (!out.has(l.cohortId)) out.set(l.cohortId, Array.isArray(l.before?.zones) ? l.before.zones : []);
    }
    return out;
}

/**
 * Brings an archived cohort back. Its zones were freed when it was archived,
 * so the admin picks them again (two or more, free, in its city); the name must
 * not be taken by a live cohort of the city meanwhile.
 * Body: { zoneIds, name?, description?, isActive? (default true) }.
 */
export async function restoreCohort(id, body = {}, { adminId = null } = {}) {
    if (!isId(id)) throw new NotFoundError('Cohort not found');
    const existing = await prisma.foodRiderCohort.findUnique({ where: { id: String(id) }, include: cohortInclude });
    if (!existing) throw new NotFoundError('Cohort not found');
    if (!existing.deletedAt) throw new ValidationError('This cohort is not archived.');
    const city = await loadCity(existing.cityId, { mustBeActive: true });
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const name = has('name') ? cleanName(body.name) : existing.name;
    const description = has('description') ? cleanDescription(body.description) : existing.description;
    const isActive = body.isActive !== false && body.isActive !== 'false';

    let restored;
    try {
        restored = await prisma.$transaction(async (tx) => {
            await lockCity(tx, city.id);
            const [locked] = await tx.$queryRaw`
                SELECT "deletedAt" FROM "food_rider_cohorts" WHERE "id" = ${existing.id} FOR UPDATE`;
            if (!locked?.deletedAt) throw new ValidationError('This cohort is not archived.');
            await assertNameFree(tx, city.id, name, existing.id);
            const zoneIds = await checkCohortZones(tx, city, body.zoneIds, { cohortId: existing.id });
            await tx.foodRiderCohortZone.createMany({ data: zoneIds.map((zoneId) => ({ zoneId, cohortId: existing.id })) });
            await tx.foodRiderCohort.update({
                where: { id: existing.id },
                data: { deletedAt: null, isActive, name, description, updatedAt: new Date() },
            });
            return tx.foodRiderCohort.findUnique({ where: { id: existing.id }, include: cohortInclude });
        });
    } catch (error) {
        if (isZoneTaken(error)) throw zoneTakenError();
        throw error;
    }
    await logZoneAudit({
        action: 'cohort_restored', cohortId: restored.id, adminId,
        before: null,
        after: { code: restored.code, name: restored.name, cityId: city.id, zones: zoneNames(restored), isActive },
    });
    if (isActive) await tellJoined(restored);
    return { cohort: serialize(restored) };
}

/** One cohort with its riders and its change history. */
export async function getCohort(id) {
    const row = await loadLiveCohort(id);
    const [riders, ongoingOrders, logs] = await Promise.all([
        prisma.foodDeliveryPartner.findMany({
            where: { OR: [{ cohortId: row.id, deletedAt: null }, givenAnyZone(await zoneIdsOfCohort(row.id))] },
            select: { id: true, name: true, phone: true, availabilityStatus: true, status: true, zoneId: true, cohortId: true, zone: { select: { name: true } } },
            orderBy: { name: 'asc' },
            take: 500,
        }),
        ongoingOrderCount(row.id),
        prisma.foodZoneAuditLog.findMany({ where: { cohortId: row.id }, orderBy: { createdAt: 'desc' }, take: 50 }),
    ]);
    const adminIds = [...new Set(logs.map((l) => l.adminId).filter(Boolean))];
    const admins = adminIds.length
        ? await prisma.foodAdmin.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true, email: true } })
        : [];
    const adminName = new Map(admins.map((a) => [a.id, a.name || a.email]));
    return {
        cohort: {
            ...serialize(row, { riderCount: riders.filter((r) => r.cohortId).length, ongoingOrders }),
            zoneRiderCount: riders.filter((r) => !r.cohortId).length,
            // viaZone: not mapped to the cohort, but given this zone of it.
            riders: riders.map(({ zone, cohortId, ...r }) => ({ ...r, viaZone: cohortId ? null : zone?.name || 'One of its zones' })),
        },
        history: logs.map((l) => ({
            id: l.id,
            action: l.action,
            before: l.before,
            after: l.after,
            riderId: l.riderId,
            zoneId: l.zoneId,
            adminId: l.adminId,
            adminName: l.adminId ? adminName.get(l.adminId) || null : null,
            createdAt: l.createdAt,
        })),
    };
}

/**
 * Every zone of a city for the cohort form and its map -- zones drawn on their
 * own and small zones drawn inside another -- each with its boundary, the
 * zone it is inside (if any), the cohort it is in (if any) and whether it can
 * be picked for `cohortId` (or for a new cohort when that is empty).
 */
export async function listCohortZoneOptions(query = {}) {
    const city = await loadCity(query.cityId);
    const cohortId = isId(query.cohortId) ? String(query.cohortId) : null;
    const zones = await prisma.foodZone.findMany({
        where: { cityId: city.id, deletedAt: null },
        select: {
            ...ZONE_SELECT,
            coordinates: true,
            parentZoneId: true,
            _count: { select: { smallZones: { where: { deletedAt: null } } } },
            cohortMembership: { select: { cohort: { select: { id: true, code: true, name: true, isActive: true, deletedAt: true } } } },
        },
        orderBy: { name: 'asc' },
    });
    const ownerOf = (z) => (z?.cohortMembership?.cohort && !z.cohortMembership.cohort.deletedAt ? z.cohortMembership.cohort : null);
    const byId = new Map(zones.map((z) => [z.id, z]));
    return {
        city: { id: city.id, name: city.name, isActive: city.isActive },
        // Zones drawn on their own first, each followed by the ones inside it.
        zones: [...zones].sort((a, b) => {
            const ka = `${byId.get(a.parentZoneId)?.name || a.name}\u0000${a.parentZoneId ? a.name : ''}`;
            const kb = `${byId.get(b.parentZoneId)?.name || b.name}\u0000${b.parentZoneId ? b.name : ''}`;
            return ka.localeCompare(kb);
        }).map((z) => {
            const owner = ownerOf(z);
            const mine = Boolean(owner && owner.id === cohortId);
            const parent = z.parentZoneId ? byId.get(z.parentZoneId) : null;
            const parentOwner = ownerOf(parent);
            const childOwner = zones
                .filter((c) => c.parentZoneId === z.id)
                .map(ownerOf)
                .find((o) => o && o.id !== cohortId);
            let reason = null;
            if (owner && !mine) reason = `In ${owner.name} (${owner.code})`;
            else if (parentOwner && parentOwner.id !== cohortId) reason = `Inside ${parent.name}, which is in ${parentOwner.name} (${parentOwner.code})`;
            else if (childOwner) reason = `A zone inside it is in ${childOwner.name} (${childOwner.code})`;
            else if (!z.isActive && !mine) reason = 'Switched off';
            return {
                id: z.id,
                name: z.name,
                color: z.color,
                isActive: z.isActive,
                coordinates: z.coordinates,
                parentZoneId: z.parentZoneId || null,
                parentZoneName: parent?.name || null,
                smallZoneCount: z._count.smallZones,
                cohort: owner ? { id: owner.id, code: owner.code, name: owner.name, isActive: owner.isActive } : null,
                selectable: !reason,
                reason,
            };
        }),
    };
}

// ----- changing ----------------------------------------------------------------

export async function createCohort(body = {}, { adminId = null } = {}) {
    const city = await loadCity(body.cityId, { mustBeActive: true });
    const name = cleanName(body.name);
    const description = cleanDescription(body.description);
    const isActive = body.isActive !== false && body.isActive !== 'false';

    let created;
    try {
        created = await prisma.$transaction(async (tx) => {
            await lockCity(tx, city.id);
            await assertNameFree(tx, city.id, name);
            const zoneIds = await checkCohortZones(tx, city, body.zoneIds);
            const row = await tx.foodRiderCohort.create({ data: { cityId: city.id, name, description, isActive } });
            await tx.foodRiderCohortZone.createMany({ data: zoneIds.map((zoneId) => ({ zoneId, cohortId: row.id })) });
            return tx.foodRiderCohort.findUnique({ where: { id: row.id }, include: cohortInclude });
        });
    } catch (error) {
        if (isZoneTaken(error)) throw zoneTakenError();
        throw error;
    }
    await logZoneAudit({
        action: 'cohort_created',
        cohortId: created.id,
        adminId,
        before: null,
        after: { code: created.code, name: created.name, cityId: city.id, zones: zoneNames(created), isActive },
    });
    if (isActive) await tellJoined(created);
    return { cohort: serialize(created) };
}

/** Riders given one of these zones now serve the whole cohort. */
const tellJoined = (cohort) => tellCohortRiders(cohort.id, {
    title: 'Your delivery area changed',
    body: `You now get orders from ${zoneNames(cohort).join(', ')}.`,
});

const AREA_SPLIT = { title: 'Your delivery area changed', body: 'You now get orders from your own zone only.' };

/**
 * Renames, changes the zones, switches on/off. Fields not sent stay. Sending
 * `expectedUpdatedAt` (the version the form was opened on) refuses the save if
 * someone else saved in between. Orders already given to riders carry on;
 * the new zones apply to the next offers.
 */
export async function updateCohort(id, body = {}, { adminId = null } = {}) {
    const existing = await loadLiveCohort(id);
    const expected = parseExpectedVersion(body.expectedUpdatedAt);
    const city = await loadCity(existing.cityId);

    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const data = {};
    if (has('name')) data.name = cleanName(body.name);
    if (has('description')) data.description = cleanDescription(body.description);
    if (has('isActive')) data.isActive = body.isActive !== false && body.isActive !== 'false';
    const zonesSent = has('zoneIds');

    let result;
    try {
        result = await prisma.$transaction(async (tx) => {
            await lockCity(tx, city.id);
            const [locked] = await tx.$queryRaw`
                SELECT "updatedAt", "deletedAt" FROM "food_rider_cohorts" WHERE "id" = ${existing.id} FOR UPDATE`;
            if (!locked || locked.deletedAt) throw new ValidationError('Cohort is no longer available.');
            if (expected && new Date(locked.updatedAt).getTime() !== expected.getTime()) {
                throw cohortConflict(new Date(locked.updatedAt));
            }
            const before = await tx.foodRiderCohort.findUnique({ where: { id: existing.id }, include: cohortInclude });
            if (data.name !== undefined && data.name !== before.name) await assertNameFree(tx, city.id, data.name, before.id);

            let added = [];
            let removed = [];
            if (zonesSent) {
                const current = new Set(before.zones.map((l) => l.zone.id));
                const next = await checkCohortZones(tx, city, body.zoneIds, { cohortId: before.id, keep: current });
                const nextSet = new Set(next);
                added = next.filter((z) => !current.has(z));
                removed = [...current].filter((z) => !nextSet.has(z));
                if (removed.length) await tx.foodRiderCohortZone.deleteMany({ where: { cohortId: before.id, zoneId: { in: removed } } });
                if (added.length) await tx.foodRiderCohortZone.createMany({ data: added.map((zoneId) => ({ zoneId, cohortId: before.id })) });
            }
            // Always bumps updatedAt, so a zones-only save is a new version too.
            await tx.foodRiderCohort.update({ where: { id: before.id }, data: { ...data, updatedAt: new Date() } });
            const after = await tx.foodRiderCohort.findUnique({ where: { id: before.id }, include: cohortInclude });
            return { before, after, added, removed };
        });
    } catch (error) {
        if (isZoneTaken(error)) throw zoneTakenError();
        throw error;
    }

    const { before, after, added, removed } = result;
    if (before.name !== after.name) {
        await logZoneAudit({ action: 'cohort_renamed', cohortId: after.id, adminId, before: { name: before.name }, after: { name: after.name } });
    }
    if (added.length || removed.length) {
        await logZoneAudit({
            action: 'cohort_zones_changed', cohortId: after.id, adminId,
            before: { zones: zoneNames(before) }, after: { zones: zoneNames(after), addedZoneIds: added, removedZoneIds: removed },
        });
    }
    if (before.description !== after.description) {
        await logZoneAudit({
            action: 'cohort_updated', cohortId: after.id, adminId,
            before: { description: before.description }, after: { description: after.description },
        });
    }
    if (before.isActive !== after.isActive) {
        await logZoneAudit({
            action: after.isActive ? 'cohort_activated' : 'cohort_deactivated', cohortId: after.id, adminId,
            before: { isActive: before.isActive }, after: { isActive: after.isActive },
        });
    }

    let ridersTold = 0;
    if (added.length || removed.length) {
        ridersTold = await tellCohortRiders(after.id, {
            title: 'Your delivery area changed',
            body: `${after.name} now covers ${zoneNames(after).join(', ')}. New orders follow these zones; orders you already have are not affected.`,
        });
        if (removed.length) await tellCohortRiders(after.id, { ...AREA_SPLIT, zoneIds: removed });
    } else if (before.isActive && !after.isActive) {
        ridersTold = await tellCohortRiders(after.id, {
            title: 'Your cohort is paused',
            body: `${after.name} is switched off, so you won't get new orders from its zones for now. Orders you already have are not affected.`,
        });
    } else if (!before.isActive && after.isActive) {
        ridersTold = await tellCohortRiders(after.id, {
            title: 'Your cohort is back on',
            body: `${after.name} is switched on again. You'll get new orders from ${zoneNames(after).join(', ')}.`,
        });
    }

    const [counts, ongoingOrders] = await Promise.all([riderCounts([after.id]), ongoingOrderCount(after.id)]);
    const riderCount = counts.get(after.id) || 0;
    return {
        cohort: serialize(after, { riderCount, ongoingOrders }),
        changes: {
            renamed: before.name !== after.name,
            zonesAdded: added.length,
            zonesRemoved: removed.length,
            deactivated: before.isActive && !after.isActive,
            activated: !before.isActive && after.isActive,
        },
        // Switched off with riders still in it: they get no new orders until
        // moved to another cohort or the cohort is switched back on.
        ridersToReassign: !after.isActive ? riderCount : 0,
        ridersTold,
    };
}

/**
 * Archives a cohort and frees its zones. Refused while riders are in it (they
 * must be moved first) or while orders it was given are still under way.
 */
export async function deleteCohort(id, { adminId = null } = {}) {
    if (!isId(id)) throw new NotFoundError('Cohort not found');
    const existing = await prisma.foodRiderCohort.findUnique({ where: { id: String(id) }, include: cohortInclude });
    if (!existing) throw new NotFoundError('Cohort not found');
    if (existing.deletedAt) throw new ValidationError('This cohort was already deleted.');

    const result = await prisma.$transaction(async (tx) => {
        if (existing.cityId) await lockCity(tx, existing.cityId);
        const [locked] = await tx.$queryRaw`
            SELECT "deletedAt" FROM "food_rider_cohorts" WHERE "id" = ${existing.id} FOR UPDATE`;
        if (!locked || locked.deletedAt) throw new ValidationError('This cohort was already deleted.');

        const riders = await tx.foodDeliveryPartner.count({ where: { cohortId: existing.id, deletedAt: null } });
        if (riders) {
            throw new ValidationError(
                `${riders} rider${riders === 1 ? ' is' : 's are'} in ${existing.name}. Move them to another cohort or remove their cohort first, then delete it.`,
            );
        }
        const ongoing = await tx.foodOrder.count({ where: { cohortId: existing.id, orderStatus: { in: ONGOING_ORDER_STATUSES } } });
        if (ongoing) {
            throw new ValidationError(
                `${ongoing} order${ongoing === 1 ? ' given out under' : 's given out under'} ${existing.name} ${ongoing === 1 ? 'is' : 'are'} still under way. Delete it after ${ongoing === 1 ? 'it is' : 'they are'} delivered or cancelled.`,
            );
        }
        const released = await tx.foodRiderCohortZone.deleteMany({ where: { cohortId: existing.id } });
        await tx.foodRiderCohort.update({ where: { id: existing.id }, data: { deletedAt: new Date(), isActive: false } });
        return { zonesReleased: released.count };
    });

    await logZoneAudit({
        action: 'cohort_deleted', cohortId: existing.id, adminId,
        before: { code: existing.code, name: existing.name, zones: zoneNames(existing), isActive: existing.isActive },
        after: null,
    });
    await tellCohortRiders(existing.id, { ...AREA_SPLIT, zoneIds: (existing.zones || []).map((l) => l.zone?.id).filter(Boolean) });
    return { deleted: true, id: existing.id, code: existing.code, ...result };
}

// ----- riders --------------------------------------------------------------------

const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * A rider's cohort from what an admin form sent.
 *
 * Returns {} when nothing changes, else { cohortId } (null clears it).
 *  - The cohort must exist and not be deleted, be switched on (unless it is the
 *    rider's cohort already) and be in the rider's city.
 *  - When the rider's city changes and no cohort is sent, their old cohort is
 *    cleared: a new city needs a new choice.
 *  - Not while they carry an order (like changing zones).
 *
 * @param {object} body
 * @param {{id?: string, cohortId?: string|null}} current
 * @param {{city?: string|null, cityChanged?: boolean}} opts
 */
export async function resolveRiderCohort(body = {}, current = {}, { city = null, cityChanged = false } = {}) {
    const has = Object.prototype.hasOwnProperty.call(body, 'cohortId');
    // The cohort the form was opened with: someone else changed it since, so
    // refuse rather than silently overwrite their choice.
    if (has && Object.prototype.hasOwnProperty.call(body, 'expectedCohortId') && current.id) {
        const expected = String(body.expectedCohortId ?? '').trim() || null;
        if (expected !== (current.cohortId || null)) {
            const now = current.cohortId
                ? await prisma.foodRiderCohort.findUnique({ where: { id: current.cohortId }, select: { name: true } })
                : null;
            throw new ConflictError(
                `Someone else changed this rider's cohort${now ? ` to ${now.name}` : ''} after you opened the form. Reload to see it, then make your change again.`,
            );
        }
    }
    let next;
    if (!has) {
        if (!(cityChanged && current.cohortId)) return {};
        next = null;
    } else {
        const raw = body.cohortId === null || body.cohortId === undefined ? '' : String(body.cohortId).trim();
        next = raw && raw !== 'null' ? raw : null;
    }

    if (next) {
        if (!isId(next)) throw new ValidationError('Choose a valid cohort.');
        const cohort = await prisma.foodRiderCohort.findUnique({
            where: { id: next },
            select: { id: true, name: true, code: true, isActive: true, deletedAt: true, city: { select: { name: true } } },
        });
        if (!cohort || cohort.deletedAt) throw new ValidationError('That cohort is no longer available. Choose another cohort.');
        if (!cohort.isActive && cohort.id !== current.cohortId) {
            throw new ValidationError(`${cohort.name} is switched off. Choose an active cohort.`);
        }
        if (city && cohort.city?.name && !sameText(cohort.city.name, city)) {
            throw new ValidationError(`${cohort.name} is in ${cohort.city.name}, not ${city}. Choose a cohort in the rider's city.`);
        }
    }

    if ((current.cohortId || null) === next) return {};
    if (current.id) {
        const order = await activeOrderOfRider(current.id);
        if (order) {
            throw new ValidationError(
                `This rider has an order in progress (${order.order_id || order.id}). Change their cohort after it is delivered or cancelled.`,
            );
        }
    }
    return { cohortId: next };
}

/**
 * A rider is assigned by cohort or by zone, never both (Cohort user stories:
 * a rider with no cohort gets orders from their mapped zone). Refuses a form
 * that sends a cohort and zones together. Returns which one it set.
 *
 * @param {object} body
 * @returns {{cohort: boolean, zone: boolean}} what the form sets (non-empty)
 */
export function riderAssignmentOf(body = {}) {
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const cohort = has('cohortId') && Boolean(String(body.cohortId ?? '').trim()) && String(body.cohortId).trim() !== 'null';
    let list = body.serviceZoneIds;
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = list.split(','); } }
    const zone = (has('zoneId') && Boolean(String(body.zoneId ?? '').trim()))
        || (Array.isArray(list) && list.some((v) => String(v ?? '').trim()));
    if (cohort && zone) {
        throw new ValidationError('A rider is assigned either a cohort or a zone, not both. Choose one.');
    }
    return { cohort, zone };
}

/**
 * Saves a rider, holding the cohort and zones being given: one deleted since
 * they were checked is refused, and one being given cannot be deleted until
 * this is saved (the delete then sees the rider). Without it a rider could be
 * left in a deleted cohort, where no zone's orders reach them.
 *
 * @param {string} riderId
 * @param {object} data fields to save
 * @param {object} [select]
 */
export async function saveRider(riderId, data, select) {
    return prisma.$transaction(async (tx) => {
        if (data.cohortId) {
            const [cohort] = await tx.$queryRaw`
                SELECT "deletedAt" FROM "food_rider_cohorts" WHERE "id" = ${data.cohortId} FOR SHARE`;
            if (!cohort || cohort.deletedAt) throw new ValidationError('That cohort is no longer available. Choose another cohort.');
        }
        const zoneIds = [...new Set([data.zoneId, ...(data.serviceZoneIds || [])].filter(Boolean))];
        if (zoneIds.length) {
            const zones = await holdZones(tx, zoneIds);
            if (zones.length !== zoneIds.length || zones.some((z) => z.deletedAt)) {
                throw new ValidationError('That zone no longer exists. Choose another zone.');
            }
        }
        return tx.foodDeliveryPartner.update({ where: { id: String(riderId) }, data, ...(select ? { select } : {}) });
    });
}

/**
 * A rider in a cohort works in its zones: their home zone must be one of the
 * cohort's zones, a small zone inside one of them, or the zone one of them is
 * drawn inside. Only checked when the cohort or zones are being changed.
 */
export async function assertRiderZonesInCohort(cohortId, zoneId) {
    if (!cohortId || !zoneId) return;
    const zone = await prisma.foodZone.findUnique({ where: { id: String(zoneId) }, select: { name: true, parentZoneId: true, id: true } });
    if (!zone) return;
    const links = await prisma.foodRiderCohortZone.findMany({
        where: { cohortId },
        select: { zoneId: true, zone: { select: { parentZoneId: true } } },
    });
    const inCohort = new Set(links.map((l) => l.zoneId));
    const parentsOfCohortZones = new Set(links.map((l) => l.zone?.parentZoneId).filter(Boolean));
    if (inCohort.has(zone.id) || (zone.parentZoneId && inCohort.has(zone.parentZoneId)) || parentsOfCohortZones.has(zone.id)) return;
    const cohort = await prisma.foodRiderCohort.findUnique({ where: { id: cohortId }, select: { name: true } });
    throw new ValidationError(`${zone.name} is not in ${cohort?.name || 'the chosen cohort'}. Choose the rider's zone from the cohort's zones.`);
}

/** Logs a rider moving between cohorts. */
export async function logRiderCohortChange(riderId, before, after, adminId = null) {
    if ((before || null) === (after || null)) return;
    const ids = [before, after].filter(Boolean);
    const rows = ids.length
        ? await prisma.foodRiderCohort.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, code: true } })
        : [];
    const label = (id) => {
        const c = rows.find((r) => r.id === id);
        return c ? `${c.name} (${c.code})` : null;
    };
    const entry = { action: 'rider_cohort_changed', riderId, adminId };
    if (before) await logZoneAudit({ ...entry, cohortId: before, before: { cohort: label(before) }, after: { cohort: label(after) } });
    if (after) await logZoneAudit({ ...entry, cohortId: after, before: { cohort: label(before) }, after: { cohort: label(after) } });
}
