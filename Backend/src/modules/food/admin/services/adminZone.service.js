import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ConflictError, ValidationError } from '../../../../core/auth/errors.js';
import { resolveZoneCity } from './adminCity.service.js';
import { invalidateActiveZonesCache } from '../../landing/controllers/zonePublic.controller.js';
import { invalidateZoneTree } from '../../shared/zoneHierarchy.js';
import { changedFields, logZoneAudit } from '../../shared/zoneAudit.js';
import { normalizeZoneColor, paletteColor } from '../../shared/zoneColors.js';
import { ONGOING_ORDER_STATUSES } from '../../shared/riderActiveOrder.js';

/** The fields a zone audit entry records. */
const AUDITED_ZONE_FIELDS = ['name', 'color', 'cityId', 'city', 'parentZoneId', 'isActive', 'coordinates', 'codEnabled',
    'codMinDeliveredOrders', 'serviceLocation', 'zoneName', 'country', 'unit'];
const pick = (row, keys) => Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));

/**
 * Refuses a ring whose edges cross each other (a bow tie), checked before the
 * write. The zone_boundary_sync trigger would otherwise repair it with
 * ST_MakeValid into a shape the admin never drew, or fail outright when the
 * repair comes out as several pieces.
 */
async function assertRingIsSimple(coordinates) {
    const json = JSON.stringify(coordinates);
    let valid = false;
    let area = NaN;
    try {
        const [row] = await prisma.$queryRaw`
            WITH line AS (
                SELECT ST_MakeLine(
                         ST_SetSRID(ST_MakePoint((p->>'longitude')::float8, (p->>'latitude')::float8), 4326)
                         ORDER BY ord) AS l
                FROM jsonb_array_elements(${json}::jsonb) WITH ORDINALITY AS t(p, ord)
            )
            , poly AS (
                SELECT ST_MakePolygon(CASE WHEN ST_Equals(ST_StartPoint(l), ST_EndPoint(l)) THEN l
                                           ELSE ST_AddPoint(l, ST_StartPoint(l)) END) AS g
                FROM line
            )
            -- Area of the repaired shape: a crossed outline (bowtie) keeps its real
            -- area, while points in a line come to nothing.
            SELECT ST_IsValid(g) AS "valid",
                   ST_Area(ST_CollectionExtract(ST_MakeValid(g), 3)::geography) AS "area" FROM poly`;
        valid = row?.valid === true;
        area = Number(row?.area);
    } catch {
        valid = false;
    }
    // Points in a line, or a speck: say so, rather than "crosses itself".
    if (Number.isFinite(area) && area < MIN_ZONE_AREA_M2) {
        throw new ValidationError(
            'This zone is too small (under 0.01 km², about 100 m × 100 m). Spread the points out to cover the area you deliver to.',
        );
    }
    if (!valid) {
        throw new ValidationError(
            'The zone boundary crosses itself. Redraw it so the edges only meet at the corners.',
        );
    }
}

/**
 * Zone names are unique within a city, ignoring case and deleted zones (a
 * deleted zone's name is free to reuse).
 */
async function assertUniqueZoneName(name, cityId, selfId = null, db = prisma) {
    if (!name || !cityId) return;
    const clash = await db.foodZone.findFirst({
        where: {
            cityId: String(cityId),
            deletedAt: null,
            name: { equals: name, mode: 'insensitive' },
            ...(selfId ? { id: { not: String(selfId) } } : {}),
        },
        select: { name: true },
    });
    if (clash) throw new ValidationError(`This city already has a zone called ${clash.name}. Choose another name.`);
}

/** Smallest zone that can be saved, in m² (0.01 km², about 100 m × 100 m). */
const MIN_ZONE_AREA_M2 = 10000;
const MAX_ZONE_NAME = 80;

/**
 * A zone name as it is saved: trimmed, runs of spaces made one (so "Indore
 * Branch" and "Indore  Branch" are the same name), at most 80 characters.
 */
function cleanZoneName(value) {
    const name = String(value ?? '').trim().replace(/\s+/g, ' ');
    if (name.length > MAX_ZONE_NAME) {
        throw new ValidationError(`Zone name is too long (at most ${MAX_ZONE_NAME} characters).`);
    }
    return name;
}

/**
 * Holds a city's zones still for the rest of the transaction, so two admins
 * saving at the same moment cannot both pass the name and overlap checks and
 * end up with duplicate names or overlapping zones.
 */
const lockZonesOfCity = (tx, cityId) => (cityId
    ? tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`food_zone:${cityId}`}))`
    : Promise.resolve());

/**
 * Service-zone CRUD, extracted from the 6,258-line admin.service.js.
 *
 * `coordinates` stays the editable record — it is the ring the admin map draws
 * and sends back — and the GIST-indexed `boundary` polygon beside it is derived
 * by the zone_boundary_sync trigger. So there is still one thing to write, and
 * zone matching is an indexed ST_Contains rather than a ray-casting scan.
 */

const normalizeRing = (coordinates) =>
    (Array.isArray(coordinates) ? coordinates : []).map((c, i) => ({
        latitude: pointValue(c?.latitude, 90, 'latitude', i),
        longitude: pointValue(c?.longitude, 180, 'longitude', i),
    }));

/** One half of a boundary point. Refused when missing, not a number or off the map. */
function pointValue(value, max, label, index) {
    const n = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
    if (!Number.isFinite(n)) {
        throw new ValidationError(`Point ${index + 1} of the boundary has no valid ${label}. Draw the zone again.`);
    }
    if (Math.abs(n) > max) {
        throw new ValidationError(`Point ${index + 1} of the boundary is off the map: ${label} must be between -${max} and ${max}.`);
    }
    return n;
}

/**
 * Zones are flat: each city has its own zones and cohorts group them. Zones
 * inside zones (small zones) are no longer made; the ones that existed were
 * turned into zones of their own (migration 20261202100000_flat_zones). The
 * hierarchy code in shared/zoneHierarchy.js stays for any old row, but nothing
 * new goes inside another zone.
 *
 * `undefined` = not sent, null = "a zone of its own". Naming a zone to go
 * inside is refused.
 */
async function resolveParentZone(body, selfId = null, db = prisma) {
    if (!Object.prototype.hasOwnProperty.call(body, 'parentZoneId')) return undefined;
    const raw = body.parentZoneId;
    if (raw === null || raw === '' || raw === undefined) return null;
    throw new ValidationError("Zones can't be drawn inside other zones. Draw it as a zone of its own and group zones with a cohort.");
}

/**
 * How far a small zone may poke out of its main zone and still count as
 * inside, in degrees (about 5 m). Two shapes drawn by hand along the same road
 * never share an edge exactly.
 */
const EDGE_TOLERANCE_DEG = 0.00005;
/** Overlap smaller than this (square degrees, roughly 100 m²) is a drawing slip, not an overlap. */
const OVERLAP_TOLERANCE = 1e-8;

/**
 * After a write, inside the same transaction: a small zone must lie inside its
 * main zone and not overlap the other small zones of that main zone; a main
 * zone that was redrawn must still contain all its small zones. Throws, which
 * rolls the write back.
 *
 * When the shape or place of the zone changed (`moved`), also: a main zone
 * must not overlap another main zone of the same city. That is not re-checked
 * on, say, a rename, so a zone saved before the check existed can still be
 * renamed. (A ring that crosses itself is refused before the write, by
 * assertRingIsSimple: the boundary trigger would quietly repair it.)
 */
async function assertZoneShapes(tx, zoneId, { moved = true } = {}) {
    const [zone] = await tx.$queryRaw`
        SELECT "id", "name", "parentZoneId", "boundary" IS NOT NULL AS "hasShape"
        FROM "food_zones" WHERE "id" = ${zoneId}`;
    if (!zone || !zone.hasShape) return;

    if (moved && !zone.parentZoneId) {
        // Any other zone, in any city: zones of neighbouring cities can't
        // overlap either, or a place would belong to both.
        const overlaps = await tx.$queryRaw`
            SELECT o."name", o."city", o."cityId" = z."cityId" AS "sameCity"
            FROM "food_zones" z
            JOIN "food_zones" o
              ON o."id" <> z."id" AND o."parentZoneId" IS NULL
             AND o."deletedAt" IS NULL AND o."boundary" IS NOT NULL
            WHERE z."id" = ${zoneId}
              AND ST_IsValid(o."boundary"::geometry)
              AND ST_Area(ST_Intersection(o."boundary"::geometry, z."boundary"::geometry)) > ${OVERLAP_TOLERANCE}`;
        if (overlaps.length) {
            throw new ValidationError(
                `Zones can't overlap. This one overlaps ${overlaps.map((o) => (o.sameCity ? o.name : `${o.name} (${o.city || 'another city'})`)).join(', ')}. Move the boundary off it and save again.`,
            );
        }
    }

    if (zone.parentZoneId) {
        const [inside] = await tx.$queryRaw`
            SELECT p."name",
                   ST_Covers(ST_Buffer(p."boundary"::geometry, ${EDGE_TOLERANCE_DEG}), z."boundary"::geometry) AS "covered"
            FROM "food_zones" z JOIN "food_zones" p ON p."id" = z."parentZoneId"
            WHERE z."id" = ${zoneId}`;
        if (inside && inside.covered === false) {
            throw new ValidationError(`The small zone must be drawn inside its main zone (${inside.name}).`);
        }
        const overlaps = await tx.$queryRaw`
            SELECT s."name"
            FROM "food_zones" z
            JOIN "food_zones" s
              ON s."parentZoneId" = z."parentZoneId" AND s."id" <> z."id" AND s."boundary" IS NOT NULL
             AND s."deletedAt" IS NULL
            WHERE z."id" = ${zoneId} AND ST_IsValid(s."boundary"::geometry) AND ST_IsValid(z."boundary"::geometry)
              AND ST_Area(ST_Intersection(s."boundary"::geometry, z."boundary"::geometry)) > ${OVERLAP_TOLERANCE}`;
        if (overlaps.length) {
            throw new ValidationError(
                `Small zones of the same main zone cannot overlap. This one overlaps ${overlaps.map((o) => o.name).join(', ')}.`,
            );
        }
        return;
    }

    const outside = await tx.$queryRaw`
        SELECT s."name"
        FROM "food_zones" s JOIN "food_zones" z ON z."id" = s."parentZoneId"
        WHERE z."id" = ${zoneId} AND s."boundary" IS NOT NULL AND s."deletedAt" IS NULL
          AND NOT ST_Covers(ST_Buffer(z."boundary"::geometry, ${EDGE_TOLERANCE_DEG}), s."boundary"::geometry)`;
    if (outside.length) {
        throw new ValidationError(
            `The main zone must still contain its small zones. Outside it now: ${outside.map((o) => o.name).join(', ')}.`,
        );
    }
}

/**
 * Puts each restaurant of a main zone's family (the main zone and its small
 * zones) in the tightest active zone of that family containing its location.
 *
 * A restaurant's zone is set once, at signup. Without this, drawing a small
 * zone around existing restaurants would leave them in the main zone, so their
 * orders would still go to every rider. Restaurants with no location, or whose
 * location is in none of the family's zones, keep the zone they have.
 *
 * @returns {Promise<number>} restaurants moved
 */
export async function resortRestaurantsInFamily(zoneId) {
    if (!isId(zoneId)) return 0;
    const zone = await prisma.foodZone.findUnique({ where: { id: String(zoneId) }, select: { id: true, parentZoneId: true } });
    if (!zone) return 0;
    const mainId = zone.parentZoneId || zone.id;
    const small = await prisma.foodZone.findMany({ where: { parentZoneId: mainId }, select: { id: true } });
    const family = [mainId, ...small.map((z) => z.id)];

    return prisma.$executeRaw`
        UPDATE "food_restaurants" r
        SET "zoneId" = pick."zid", "updatedAt" = now()
        FROM (
            SELECT r2."id" AS "rid",
                   (SELECT z."id" FROM "food_zones" z
                    WHERE z."id" = ANY(${family}) AND z."isActive" = true AND z."boundary" IS NOT NULL
                      AND ST_Contains(z."boundary"::geometry, ST_SetSRID(ST_MakePoint(r2."longitude", r2."latitude"), 4326))
                    ORDER BY ST_Area(z."boundary"::geometry) ASC
                    LIMIT 1) AS "zid"
            FROM "food_restaurants" r2
            -- Restaurants with no zone yet are picked up by a zone drawn around them.
            WHERE (r2."zoneId" = ANY(${family}) OR (r2."zoneId" IS NULL AND r2."deletedAt" IS NULL))
              AND r2."latitude" IS NOT NULL AND r2."longitude" IS NOT NULL
        ) pick
        WHERE r."id" = pick."rid" AND pick."zid" IS NOT NULL AND pick."zid" IS DISTINCT FROM r."zoneId"`;
}

const zoneWritten = () => {
    invalidateZoneTree();
    void invalidateActiveZonesCache();
};

export async function getZones(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const search = typeof query.search === 'string' ? query.search.trim() : '';
    const city = typeof query.city === 'string' ? query.city.trim() : '';
    const { isActive } = query;

    const where = { deletedAt: null };
    if (isActive !== undefined && isActive !== '') {
        where.isActive = isActive === 'true' || isActive === '1';
    }
    if (isId(query.cityId)) where.cityId = String(query.cityId);
    // ?kind=main -> main zones only, ?kind=small -> small zones only;
    // ?parentZoneId= -> the small zones of one main zone.
    if (query.kind === 'main') where.parentZoneId = null;
    else if (query.kind === 'small') where.parentZoneId = { not: null };
    if (isId(query.parentZoneId)) where.parentZoneId = String(query.parentZoneId);
    if (city) {
        // Exact, not contains: the filter is fed from the city list below, so a
        // loose match would make "Indore" also select "Indore Rural".
        where.city = city;
    }
    if (search) {
        const contains = { contains: search, mode: 'insensitive' };
        where.OR = [
            { name: contains },
            { zoneName: contains },
            { serviceLocation: contains },
            { city: contains },
            { country: contains },
        ];
    }

    const [zones, total] = await Promise.all([
        prisma.foodZone.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
            include: {
                cityRef: { select: { id: true, name: true } },
                parentZone: { select: { id: true, name: true } },
                _count: { select: { smallZones: { where: { deletedAt: null } } } },
            },
        }),
        prisma.foodZone.count({ where }),
    ]);

    // Active / inactive across the same filters (whatever isActive asked for).
    const { isActive: _ignored, ...summaryWhere } = where;
    const [byStatus, counts] = await Promise.all([
        prisma.foodZone.groupBy({ by: ['isActive'], where: summaryWhere, _count: { _all: true } }),
        zoneUsageCounts(zones.map((z) => z.id)),
    ]);
    const active = byStatus.find((r) => r.isActive)?._count._all ?? 0;
    const inactive = byStatus.find((r) => !r.isActive)?._count._all ?? 0;

    return {
        zones: zones.map((z) => ({ ...withKind(z), ...(counts.get(z.id) || EMPTY_USAGE) })),
        total,
        page,
        limit,
        summary: { total: active + inactive, active, inactive },
    };
}

const EMPTY_USAGE = { riderCount: 0, activeRiderCount: 0, restaurantCount: 0 };

/**
 * Per zone: riders assigned to it (home zone or a zone they serve; not
 * deleted), of those the approved ones, and restaurants in it (not deleted).
 * riderCount is the same number that blocks deleting the zone.
 *
 * @param {string[]} ids
 * @returns {Promise<Map<string, {riderCount: number, activeRiderCount: number, restaurantCount: number}>>}
 */
export async function zoneUsageCounts(ids) {
    const out = new Map();
    const zoneIds = ids.filter(isId).map(String);
    if (!zoneIds.length) return out;
    const [riders, restaurants] = await Promise.all([
        prisma.$queryRaw`
            SELECT t."zid",
                   count(DISTINCT t."id")::int AS "riders",
                   count(DISTINCT t."id") FILTER (WHERE t."status" = 'approved')::int AS "active"
            FROM (
                SELECT p."id", p."status", unnest(array_append(p."serviceZoneIds", p."zoneId")) AS "zid"
                FROM "food_delivery_partners" p
                WHERE p."deletedAt" IS NULL
            ) t
            WHERE t."zid" = ANY(${zoneIds})
            GROUP BY t."zid"`,
        prisma.foodRestaurant.groupBy({
            by: ['zoneId'],
            where: { zoneId: { in: zoneIds }, deletedAt: null },
            _count: { _all: true },
        }),
    ]);
    const at = (id) => {
        if (!out.has(id)) out.set(id, { ...EMPTY_USAGE });
        return out.get(id);
    };
    for (const r of riders) Object.assign(at(r.zid), { riderCount: r.riders, activeRiderCount: r.active });
    for (const r of restaurants) at(r.zoneId).restaurantCount = r._count._all;
    return out;
}

/**
 * kind: 'main' (has small zones), 'small' (inside a main zone) or 'zone' (a
 * plain zone with neither, which is also a main zone to everything else).
 */
function withKind(zone) {
    const { _count, ...rest } = zone;
    const smallZoneCount = _count?.smallZones ?? 0;
    return {
        ...rest,
        smallZoneCount,
        kind: rest.parentZoneId ? 'small' : smallZoneCount > 0 ? 'main' : 'zone',
    };
}

/**
 * The cities that actually have zones, for the filter dropdown.
 *
 * Derived rather than kept as its own list: a city with no zones is nothing a
 * zone filter can usefully offer, and a stored list would drift the moment a
 * zone moved or was deleted.
 */
export async function getZoneCities() {
    const rows = await prisma.foodZone.groupBy({
        by: ['city'],
        where: { city: { not: null }, deletedAt: null },
        _count: { _all: true },
    });

    const cities = rows
        .filter((r) => String(r.city || '').trim())
        .map((r) => ({ city: r.city, zones: r._count._all }))
        .sort((a, b) => a.city.localeCompare(b.city));

    return { cities };
}

export async function getZoneById(id) {
    if (!isId(id)) return null;
    const zone = await prisma.foodZone.findUnique({
        where: { id: String(id) },
        include: {
            parentZone: { select: { id: true, name: true, coordinates: true, color: true } },
            smallZones: {
                where: { deletedAt: null },
                select: { id: true, name: true, coordinates: true, isActive: true, color: true },
                orderBy: { name: 'asc' },
            },
            _count: { select: { smallZones: { where: { deletedAt: null } } } },
        },
    });
    if (!zone || zone.deletedAt) return null;
    const counts = await zoneUsageCounts([zone.id]);
    return { ...withKind(zone), ...(counts.get(zone.id) || EMPTY_USAGE) };
}

export async function createZone(body = {}, { adminId = null } = {}) {
    const name = cleanZoneName(
        typeof body.name === 'string' && body.name.trim() ? body.name : body.zoneName || '',
    );
    if (!name) return { error: 'Zone name is required' };

    const coordinates = normalizeRing(body.coordinates);
    // Checked here as well as by the database CHECK, so the admin gets a plain
    // message rather than a constraint violation.
    if (coordinates.length < 3) {
        return { error: 'At least 3 coordinates (polygon points) are required' };
    }

    // A small zone is in its main zone's city; anything else names its own.
    const parent = await resolveParentZone(body);
    const cityRow = parent?.cityId
        ? { id: parent.cityId, name: parent.city }
        : await resolveZoneCity(body);
    if (!cityRow) return { error: 'Choose the city this zone is in' };
    if (cityRow.isActive === false) {
        throw new ValidationError(`${cityRow.name} is switched off. Switch it on in Cities before adding zones to it.`);
    }
    await assertUniqueZoneName(name, cityRow.id);
    await assertRingIsSimple(coordinates);
    // The colour the admin picked, else the next palette colour of the city.
    const color = body.color !== undefined && body.color !== null && String(body.color).trim() !== ''
        ? normalizeZoneColor(body.color)
        : paletteColor(await prisma.foodZone.count({ where: { cityId: cityRow.id, deletedAt: null } }));

    const zone = await prisma.$transaction(async (tx) => {
        await lockZonesOfCity(tx, cityRow.id);
        // Again under the lock: another admin may have saved a zone just now.
        await assertUniqueZoneName(name, cityRow.id, null, tx);
        const row = await tx.foodZone.create({
            data: {
                cityId: cityRow.id,
                name,
                zoneName: body.zoneName ? cleanZoneName(body.zoneName) || name : name,
                country: body.country?.trim() || 'India',
                serviceLocation: body.serviceLocation?.trim() || name,
                city: cityRow.name,
                unit: body.unit === 'miles' ? 'miles' : 'kilometer',
                coordinates,
                isActive: body.isActive !== false,
                color,
                // The form's COD choice. It used to be dropped on create, so a zone
                // added with COD off still followed the platform.
                ...codFieldsForCreate(body),
                parentZoneId: parent ? parent.id : null,
            },
        });
        await assertZoneShapes(tx, row.id);
        await logZoneAudit({ action: 'zone_created', zoneId: row.id, adminId, after: pick(row, AUDITED_ZONE_FIELDS) }, tx);
        return row;
    });

    zoneWritten();
    // A new small zone takes in the restaurants already inside it.
    const restaurantsMoved = await resortRestaurantsInFamily(zone.id);
    return { zone, restaurantsMoved };
}

/**
 * `expectedUpdatedAt` from a form: the zone's updatedAt when it was opened.
 * Missing means "no check" (older screens and other callers); anything that is
 * not a date is refused rather than quietly skipping the check.
 */
function parseExpectedVersion(value) {
    if (value === undefined || value === null || value === '') return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new ValidationError('expectedUpdatedAt must be the zone\'s updatedAt');
    return at;
}

const zoneConflict = (savedAt) => {
    const when = savedAt.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
    return new ConflictError(
        `Someone else saved this zone at ${when}, after you opened it. Reload the page to see their changes, then make yours again.`,
    );
};

export async function updateZone(id, body = {}, { adminId = null } = {}) {
    if (!isId(id)) return null;

    const existing = await prisma.foodZone.findUnique({ where: { id: String(id) } });
    if (!existing) return null;
    if (existing.deletedAt) throw new ValidationError('This zone is no longer available.');

    // The version the admin's form was opened on. Someone else saved since:
    // refuse rather than silently overwrite their change.
    const expected = parseExpectedVersion(body.expectedUpdatedAt);
    if (expected && existing.updatedAt.getTime() !== expected.getTime()) {
        throw zoneConflict(existing.updatedAt);
    }

    const data = {};
    if (body.name !== undefined) {
        data.name = cleanZoneName(body.name);
        if (!data.name) throw new ValidationError('Zone name is required');
    }
    if (body.zoneName !== undefined) data.zoneName = cleanZoneName(body.zoneName);
    if (body.country !== undefined) data.country = String(body.country).trim();

    const parent = await resolveParentZone(body, existing.id);
    if (parent !== undefined) {
        if (parent) {
            const hasSmallZones = await prisma.foodZone.count({ where: { parentZoneId: existing.id, deletedAt: null } });
            if (hasSmallZones) {
                throw new ValidationError('This zone has small zones of its own, so it cannot go inside another zone.');
            }
        }
        data.parentZoneId = parent ? parent.id : null;
    }
    const effectiveParent = parent !== undefined ? parent : existing.parentZoneId
        ? await prisma.foodZone.findUnique({ where: { id: existing.parentZoneId }, select: { cityId: true, city: true } })
        : null;

    if (effectiveParent?.cityId) {
        // A small zone is always in its main zone's city.
        data.cityId = effectiveParent.cityId;
        data.city = effectiveParent.city;
    } else {
        const cityRow = await resolveZoneCity(body);
        if (cityRow) {
            data.cityId = cityRow.id;
            data.city = cityRow.name;
        } else if (cityRow === null) {
            throw new ValidationError('Choose the city this zone is in');
        }
    }
    if (body.codEnabled !== undefined) {
        // null is a real answer here -- "follow the platform" -- and is not the
        // same as false, which is "off in this zone whatever the platform says".
        data.codEnabled = body.codEnabled === null ? null : body.codEnabled !== false;
    }
    if (body.codMinDeliveredOrders !== undefined) {
        const n = Number(body.codMinDeliveredOrders);
        data.codMinDeliveredOrders = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
    if (body.serviceLocation !== undefined) {
        data.serviceLocation = String(body.serviceLocation).trim();
    }
    if (body.unit !== undefined) data.unit = body.unit === 'miles' ? 'miles' : 'kilometer';
    if (body.isActive !== undefined) data.isActive = body.isActive !== false;
    // Only the colour: never touches the shape, riders or dispatch.
    if (body.color !== undefined && body.color !== null && String(body.color).trim() !== '') {
        data.color = normalizeZoneColor(body.color);
    }

    // Not sent (or null) keeps the boundary; one that is not a shape is refused,
    // so the admin is never told it was saved.
    if (body.coordinates !== undefined && body.coordinates !== null) {
        if (!Array.isArray(body.coordinates) || body.coordinates.length < 3) {
            throw new ValidationError('Draw at least 3 points for this zone');
        }
        data.coordinates = normalizeRing(body.coordinates);
    }

    // serviceLocation is the label the app shows; never let it go blank.
    const nextName = data.name ?? existing.name;
    if (nextName && !(data.serviceLocation ?? existing.serviceLocation)) {
        data.serviceLocation = nextName;
    }

    // Saving the form unchanged writes nothing (and logs nothing).
    const diff = changedFields(existing, data);
    if (!diff) return { zone: existing, restaurantsMoved: 0, unchanged: true };
    const changed = (key) => Object.prototype.hasOwnProperty.call(diff.after, key);

    if (changed('name') || changed('cityId')) {
        await assertUniqueZoneName(nextName, data.cityId ?? existing.cityId, existing.id);
    }
    if (changed('coordinates')) await assertRingIsSimple(data.coordinates);
    if (changed('cityId') || changed('parentZoneId')) {
        // A cohort groups zones of one city, and a zone and the zones inside it
        // stay in the same cohort: a zone in one cannot move city, or in or out
        // of another zone, until it is taken out of the cohort.
        const cohort = await cohortHoldingZone(existing.id);
        if (cohort) {
            throw new ValidationError(
                `${existing.name} is in cohort ${cohort.name} (${cohort.code}). Remove it from the cohort before ${changed('cityId') ? 'moving it to another city' : 'moving it in or out of another zone'}.`,
            );
        }
    }
    const moved = changed('coordinates') || changed('cityId') || changed('parentZoneId');

    const zone = await prisma.$transaction(async (tx) => {
        // Locked and re-read, so a save that landed between the read above and
        // this write is caught too, not only one that landed before the form
        // was submitted.
        const cityIds = [...new Set([existing.cityId, data.cityId].filter(Boolean))].sort();
        for (const cid of cityIds) await lockZonesOfCity(tx, cid);
        const [locked] = await tx.$queryRaw`
            SELECT "updatedAt", "deletedAt" FROM "food_zones" WHERE "id" = ${existing.id} FOR UPDATE`;
        if (!locked || locked.deletedAt) throw new ValidationError('This zone is no longer available.');
        if (new Date(locked.updatedAt).getTime() !== existing.updatedAt.getTime()) {
            throw zoneConflict(new Date(locked.updatedAt));
        }
        if (changed('name') || changed('cityId')) {
            await assertUniqueZoneName(nextName, data.cityId ?? existing.cityId, existing.id, tx);
        }
        const row = await tx.foodZone.update({ where: { id: existing.id }, data });
        await assertZoneShapes(tx, row.id, { moved });
        await logZoneAudit({ action: 'zone_updated', zoneId: row.id, adminId, ...diff }, tx);
        return row;
    });

    // A main zone's city moves its small zones with it.
    if (!zone.parentZoneId && data.cityId) {
        await prisma.foodZone.updateMany({
            where: { parentZoneId: zone.id },
            data: { cityId: data.cityId, city: data.city },
        });
    }

    zoneWritten();
    // Restaurants follow a redrawn, moved or switched-off small zone. A zone
    // that changed main zone re-sorts its old family too.
    let restaurantsMoved = await resortRestaurantsInFamily(zone.id);
    if (existing.parentZoneId && existing.parentZoneId !== zone.parentZoneId) {
        restaurantsMoved += await resortRestaurantsInFamily(existing.parentZoneId);
    }
    // Redrawn smaller: restaurants of this zone now outside its boundary keep
    // the zone, but the admin should know (they may want to move them).
    const restaurantsOutside = changed('coordinates') ? await restaurantsOutsideZone(zone.id) : [];
    return { zone, restaurantsMoved, restaurantsOutside };
}

/** Restaurants of a zone whose location is outside its boundary: [{ id, name }]. */
async function restaurantsOutsideZone(zoneId) {
    const rows = await prisma.$queryRaw`
        SELECT r."id", r."restaurantName" AS "name"
        FROM "food_restaurants" r JOIN "food_zones" z ON z."id" = r."zoneId"
        WHERE r."zoneId" = ${zoneId} AND r."deletedAt" IS NULL
          AND r."latitude" IS NOT NULL AND r."longitude" IS NOT NULL AND z."boundary" IS NOT NULL
          AND NOT ST_Covers(ST_Buffer(z."boundary"::geometry, ${EDGE_TOLERANCE_DEG}),
                            ST_SetSRID(ST_MakePoint(r."longitude", r."latitude"), 4326))
        ORDER BY r."restaurantName"`;
    return rows.map((r) => ({ id: r.id, name: r.name }));
}

/**
 * What still depends on a zone, for the delete confirmation and the delete
 * itself: riders who serve it, orders still being worked on there, small zones
 * inside it, and (for a main zone) restaurants in it.
 */
export async function getZoneDependencies(id, db = prisma) {
    if (!isId(id)) return null;
    const zoneId = String(id);
    const zone = await db.foodZone.findUnique({
        where: { id: zoneId },
        select: { id: true, name: true, parentZoneId: true, deletedAt: true },
    });
    if (!zone || zone.deletedAt) return null;

    const [riders, ongoingOrders, smallZones, restaurants, cohort] = await Promise.all([
        db.foodDeliveryPartner.count({
            where: { deletedAt: null, OR: [{ zoneId }, { serviceZoneIds: { has: zoneId } }] },
        }),
        db.foodOrder.count({
            where: {
                orderStatus: { in: ONGOING_ORDER_STATUSES },
                OR: [{ zoneId }, { restaurant: { zoneId } }],
            },
        }),
        db.foodZone.count({ where: { parentZoneId: zoneId, deletedAt: null } }),
        // A small zone's restaurants go back to its main zone, so only a main
        // zone's restaurants stand in the way.
        zone.parentZoneId ? 0 : db.foodRestaurant.count({ where: { zoneId, deletedAt: null } }),
        cohortHoldingZone(zoneId, db),
    ]);
    return { zone, riders, ongoingOrders, smallZones, restaurants, cohort };
}

/** The (not deleted) cohort a zone is in: { id, code, name }, or null. */
async function cohortHoldingZone(zoneId, db = prisma) {
    const link = await db.foodRiderCohortZone.findUnique({
        where: { zoneId: String(zoneId) },
        select: { cohort: { select: { id: true, code: true, name: true, deletedAt: true } } },
    });
    const c = link?.cohort;
    return c && !c.deletedAt ? { id: c.id, code: c.code, name: c.name } : null;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isAre = (n) => (n === 1 ? 'is' : 'are');

/**
 * Deletes a zone by archiving it: switched off, hidden from admin lists and
 * pickers, its name free to reuse, but the row kept so past orders, reports
 * and payouts still point at it.
 *
 * Refused while riders serve it, orders there are still in progress, it has
 * small zones, or (a main zone) restaurants are in it. A small zone's
 * restaurants move back to its main zone.
 */
export async function deleteZone(id, { adminId = null } = {}) {
    if (!isId(id)) return null;
    const archived = await prisma.$transaction(async (tx) => {
        // Locked first, then checked: a cohort, rider or restaurant being given
        // this zone right now either lands before the check or is refused.
        await tx.$queryRaw`SELECT "id" FROM "food_zones" WHERE "id" = ${String(id)} FOR UPDATE`;
        const deps = await getZoneDependencies(id, tx);
        if (!deps) return null;
        const { zone } = deps;
        assertZoneDeletable(deps);

        // updateMany keeps a sub-admin to their own cities.
        const { count } = await tx.foodZone.updateMany({
            where: { id: zone.id, deletedAt: null },
            data: { deletedAt: new Date(), isActive: false },
        });
        if (!count) return null;
        if (zone.parentZoneId) {
            await tx.foodRestaurant.updateMany({ where: { zoneId: zone.id }, data: { zoneId: zone.parentZoneId } });
        }
        await logZoneAudit({
            action: 'zone_deleted', zoneId: zone.id, adminId,
            before: { name: zone.name, parentZoneId: zone.parentZoneId },
        }, tx);
        return { id: zone.id };
    });
    if (!archived) return null;

    zoneWritten();
    return archived;
}

/** Throws, naming everything that still depends on the zone. */
function assertZoneDeletable(deps) {
    const { zone } = deps;
    const blockers = [];
    if (deps.smallZones) {
        blockers.push(`it has ${plural(deps.smallZones, 'small zone')} (delete or move them first)`);
    }
    if (deps.riders) {
        blockers.push(`${plural(deps.riders, 'rider')} ${isAre(deps.riders)} assigned to it (move them to another zone first)`);
    }
    if (deps.ongoingOrders) {
        blockers.push(`${plural(deps.ongoingOrders, 'order')} there ${isAre(deps.ongoingOrders)} still in progress (wait until they are delivered or cancelled)`);
    }
    if (deps.restaurants) {
        blockers.push(`${plural(deps.restaurants, 'restaurant')} ${isAre(deps.restaurants)} in it (move them to another zone first)`);
    }
    if (deps.cohort) {
        blockers.push(`it is in cohort ${deps.cohort.name} (${deps.cohort.code}) (remove it from the cohort first)`);
    }
    if (blockers.length) {
        throw new ValidationError(`${zone.name} cannot be deleted yet: ${blockers.join('; ')}.`);
    }
}

/**
 * COD fields from a create form: null is "follow the platform" (or the main
 * zone), false is "off here". Left out when not sent.
 */
function codFieldsForCreate(body = {}) {
    const out = {};
    if (body.codEnabled !== undefined) {
        out.codEnabled = body.codEnabled === null ? null : body.codEnabled !== false;
    }
    if (body.codMinDeliveredOrders !== undefined) {
        const n = Number(body.codMinDeliveredOrders);
        out.codMinDeliveredOrders = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
    return out;
}

const ROLLBACK = Symbol('zone-dry-run');
const MAX_BULK_ZONES = 50;

/**
 * Pairs of drafts whose shapes overlap, as [i, j] index pairs (i < j).
 * @param {{i: number, ring: {latitude: number, longitude: number}[]}[]} rings
 */
async function overlappingDrafts(rings) {
    if (rings.length < 2) return [];
    const json = JSON.stringify(rings);
    const rows = await prisma.$queryRaw`
        WITH drafts AS (
            SELECT (d->>'i')::int AS "i",
                   (SELECT ST_MakeLine(
                               ST_SetSRID(ST_MakePoint((p->>'longitude')::float8, (p->>'latitude')::float8), 4326)
                               ORDER BY o)
                    FROM jsonb_array_elements(d->'ring') WITH ORDINALITY AS t(p, o)) AS "l"
            FROM jsonb_array_elements(${json}::jsonb) AS d
        ),
        shapes AS (
            SELECT "i", ST_MakePolygon(CASE WHEN ST_Equals(ST_StartPoint("l"), ST_EndPoint("l")) THEN "l"
                                            ELSE ST_AddPoint("l", ST_StartPoint("l")) END) AS "g"
            FROM drafts
        )
        SELECT a."i" AS "a", b."i" AS "b"
        FROM shapes a JOIN shapes b ON a."i" < b."i"
        WHERE ST_Area(ST_Intersection(a."g", b."g")) > ${OVERLAP_TOLERANCE}`;
    return rows.map((r) => [Number(r.a), Number(r.b)]);
}

/**
 * Several zones drawn in one session, saved together ("Save All Zones").
 *
 * body: the place they share -- { cityId } / { city, createCity } for main
 * zones, or { parentZoneId } for small zones of one main zone -- plus
 * { zones: [{ name, color?, coordinates }] } and the optional shared settings
 * (country, unit, codEnabled, codMinDeliveredOrders).
 *
 * Every draft is checked on its own (name, points, colour, crossed edges,
 * name already used in the city), against the other drafts (same name,
 * overlap) and against the saved zones (overlap, inside the main zone), each
 * in a transaction that is rolled back. Any problem: nothing is saved and
 * { errors: [{ index, name, message }] } names each draft to fix. Otherwise
 * all are saved in one transaction.
 *
 * @returns {Promise<{zones: object[]} | {errors: {index: number, name: string, message: string}[]}>}
 */
export async function createZonesBulk(body = {}, { adminId = null } = {}) {
    const drafts = Array.isArray(body.zones) ? body.zones : [];
    if (!drafts.length) throw new ValidationError('Draw at least one zone');
    if (drafts.length > MAX_BULK_ZONES) throw new ValidationError(`At most ${MAX_BULK_ZONES} zones at once`);

    const parent = await resolveParentZone(body);
    const cityRow = parent?.cityId ? { id: parent.cityId, name: parent.city } : await resolveZoneCity(body);
    if (!cityRow) throw new ValidationError('Choose the city these zones are in');

    const errors = new Map();
    const fail = (i, message) => { if (!errors.has(i)) errors.set(i, message); };
    const baseCount = await prisma.foodZone.count({ where: { cityId: cityRow.id, deletedAt: null } });
    const shared = {
        cityId: cityRow.id,
        city: cityRow.name,
        country: String(body.country || '').trim() || 'India',
        unit: body.unit === 'miles' ? 'miles' : 'kilometer',
        isActive: true,
        parentZoneId: parent ? parent.id : null,
        ...codFieldsForCreate(body),
    };

    // 1. Each draft on its own.
    const prepared = [];
    for (const [i, draft] of drafts.entries()) {
        try {
            const name = cleanZoneName(draft?.name);
            if (!name) throw new ValidationError('Zone name is required');
            const coordinates = normalizeRing(draft?.coordinates);
            if (coordinates.length < 3) throw new ValidationError('Draw at least 3 points for this zone');
            const color = draft?.color !== undefined && draft?.color !== null && String(draft.color).trim() !== ''
                ? normalizeZoneColor(draft.color)
                : paletteColor(baseCount + i);
            await assertUniqueZoneName(name, cityRow.id);
            await assertRingIsSimple(coordinates);
            prepared[i] = { ...shared, name, zoneName: name, serviceLocation: name, coordinates, color };
        } catch (err) {
            if (!(err instanceof ValidationError)) throw err;
            fail(i, err.message);
        }
    }
    const nameOf = (i) => prepared[i]?.name || String(drafts[i]?.name ?? '').trim() || `Zone ${i + 1}`;

    // 2. Against each other.
    const firstByName = new Map();
    prepared.forEach((z, i) => {
        if (!z) return;
        const key = z.name.toLowerCase();
        if (firstByName.has(key)) fail(i, `Another zone in this list is also called ${nameOf(firstByName.get(key))}`);
        else firstByName.set(key, i);
    });
    const valid = prepared.map((z, i) => (z && !errors.has(i) ? i : -1)).filter((i) => i >= 0);
    for (const [a, b] of await overlappingDrafts(valid.map((i) => ({ i, ring: prepared[i].coordinates })))) {
        fail(b, `Overlaps ${nameOf(a)} in this list`);
        fail(a, `Overlaps ${nameOf(b)} in this list`);
    }

    // 3. Against the saved zones, one draft at a time, rolled back.
    for (const i of valid) {
        if (errors.has(i)) continue;
        try {
            await prisma.$transaction(async (tx) => {
                const row = await tx.foodZone.create({ data: prepared[i] });
                await assertZoneShapes(tx, row.id);
                throw ROLLBACK;
            });
        } catch (err) {
            if (err === ROLLBACK) continue;
            if (!(err instanceof ValidationError)) throw err;
            fail(i, err.message);
        }
    }

    if (errors.size) {
        return {
            errors: [...errors.entries()]
                .sort(([a], [b]) => a - b)
                .map(([index, message]) => ({ index, name: nameOf(index), message })),
        };
    }

    // 4. All of them, together.
    let current = -1;
    let zones;
    try {
        zones = await prisma.$transaction(async (tx) => {
            await lockZonesOfCity(tx, cityRow.id);
            const rows = [];
            for (const [i, data] of prepared.entries()) {
                current = i;
                await assertUniqueZoneName(data.name, cityRow.id, null, tx);
                const row = await tx.foodZone.create({ data });
                await assertZoneShapes(tx, row.id);
                await logZoneAudit({ action: 'zone_created', zoneId: row.id, adminId, after: pick(row, AUDITED_ZONE_FIELDS) }, tx);
                rows.push(row);
            }
            return rows;
        });
    } catch (err) {
        // Something saved in the meantime clashes with this draft.
        if (!(err instanceof ValidationError)) throw err;
        return { errors: [{ index: current, name: nameOf(current), message: err.message }] };
    }

    zoneWritten();
    let restaurantsMoved = 0;
    for (const z of zones) restaurantsMoved += await resortRestaurantsInFamily(z.id);
    return { zones, restaurantsMoved };
}
