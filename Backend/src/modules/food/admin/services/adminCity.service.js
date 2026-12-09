import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import { currentAdminScope } from '../../../../core/roles/adminScope.context.js';

/**
 * Cities, which zones are grouped under and sub-admins are assigned to.
 *
 * A city has many zones (Zone Setup groups them under it). Cities are made in
 * the Cities screen; the zone form only picks an existing one. Counts leave
 * out deleted zones. A switched-off city takes no new zones or cohorts; the
 * zones it already has keep working until each is switched off.
 *
 * FoodCity is not scoped by the Prisma extension (it has no zone), so the
 * sub-admin limit is applied here by hand: they see only their own cities.
 */

/** "  indore " and "Indore" are one city. */
export const cityKey = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
const cleanName = (name) => String(name || '').trim().replace(/\s+/g, ' ');

const scopedWhere = () => {
    const scope = currentAdminScope();
    return scope ? { id: { in: scope.cityIds } } : {};
};

/** Zones not deleted. */
const LIVE = { deletedAt: null };
const COUNTS = {
    _count: {
        select: {
            zones: { where: LIVE },
            riderCohorts: { where: { deletedAt: null } },
        },
    },
};

const present = (city, activeZones = undefined) => ({
    id: city.id,
    _id: city.id,
    name: city.name,
    state: city.state,
    isActive: city.isActive,
    zoneCount: city._count?.zones ?? 0,
    ...(activeZones !== undefined ? { activeZoneCount: activeZones } : {}),
    cohortCount: city._count?.riderCohorts ?? 0,
    createdAt: city.createdAt,
    updatedAt: city.updatedAt,
});

/** city id -> zones switched on (not deleted). */
async function activeZoneCounts(cityIds) {
    if (!cityIds.length) return new Map();
    const rows = await prisma.foodZone.groupBy({
        by: ['cityId'],
        where: { cityId: { in: cityIds }, deletedAt: null, isActive: true },
        _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.cityId, r._count._all]));
}

/** The city list, and the suggestions the zone form shows as you type (`q`). */
export async function listCities(query = {}) {
    const q = cleanName(query.q ?? query.search);
    const where = { ...scopedWhere() };
    if (q) where.name = { contains: q, mode: 'insensitive' };
    if (query.isActive === 'true') where.isActive = true;

    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 200, 1), 500);
    const cities = await prisma.foodCity.findMany({
        where,
        orderBy: { name: 'asc' },
        take: limit,
        include: COUNTS,
    });
    const active = await activeZoneCounts(cities.map((c) => c.id));
    return { cities: cities.map((c) => present(c, active.get(c.id) || 0)) };
}

export async function getCity(id) {
    if (!isId(id)) throw new NotFoundError('City not found');
    const city = await prisma.foodCity.findFirst({
        where: { id: String(id), ...scopedWhere() },
        include: {
            ...COUNTS,
            zones: {
                where: LIVE,
                select: {
                    id: true, name: true, isActive: true, color: true, coordinates: true, createdAt: true,
                    _count: { select: { restaurants: { where: { deletedAt: null } }, deliveryPartners: { where: { deletedAt: null } } } },
                    cohortMembership: { select: { cohort: { select: { id: true, code: true, name: true, deletedAt: true } } } },
                },
                orderBy: { name: 'asc' },
            },
        },
    });
    if (!city) throw new NotFoundError('City not found');
    const zones = city.zones.map(({ _count, cohortMembership, ...z }) => {
        const cohort = cohortMembership?.cohort && !cohortMembership.cohort.deletedAt ? cohortMembership.cohort : null;
        return {
            ...z,
            _id: z.id,
            restaurantCount: _count.restaurants,
            riderCount: _count.deliveryPartners,
            cohort: cohort ? { id: cohort.id, code: cohort.code, name: cohort.name } : null,
        };
    });
    return { city: { ...present(city, zones.filter((z) => z.isActive).length), zones } };
}

export async function createCity(body = {}) {
    const name = cleanName(body.name);
    if (!name) throw new ValidationError('City name is required');
    if (name.length > 80) throw new ValidationError('City name is too long');

    const existing = await prisma.foodCity.findUnique({ where: { nameKey: cityKey(name) } });
    if (existing) throw new ValidationError(`${existing.name} already exists`);

    const city = await prisma.foodCity.create({
        data: { name, nameKey: cityKey(name), state: cleanName(body.state) || null },
        include: COUNTS,
    });
    return { city: present(city, 0) };
}

export async function updateCity(id, body = {}) {
    if (!isId(id)) throw new NotFoundError('City not found');
    const city = await prisma.foodCity.findUnique({ where: { id: String(id) } });
    if (!city) throw new NotFoundError('City not found');

    const data = {};
    if (body.name !== undefined) {
        const name = cleanName(body.name);
        if (!name) throw new ValidationError('City name is required');
        if (name.length > 80) throw new ValidationError('City name is too long');
        const clash = await prisma.foodCity.findUnique({ where: { nameKey: cityKey(name) } });
        if (clash && clash.id !== city.id) throw new ValidationError(`${clash.name} already exists`);
        data.name = name;
        data.nameKey = cityKey(name);
    }
    if (body.state !== undefined) data.state = cleanName(body.state) || null;
    if (body.isActive !== undefined) data.isActive = body.isActive !== false;

    const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.foodCity.update({
            where: { id: city.id },
            data,
            include: COUNTS,
        });
        // Zones still carry the city's name as text for older screens and apps.
        if (data.name) await tx.foodZone.updateMany({ where: { cityId: city.id }, data: { city: data.name } });
        return row;
    });
    const active = await activeZoneCounts([updated.id]);
    return { city: present(updated, active.get(updated.id) || 0) };
}

export async function deleteCity(id) {
    if (!isId(id)) throw new NotFoundError('City not found');
    const city = await prisma.foodCity.findUnique({
        where: { id: String(id) },
        include: { _count: { select: { zones: true, riderCohorts: true } } },
    });
    if (!city) throw new NotFoundError('City not found');
    const live = await prisma.foodZone.count({ where: { cityId: city.id, deletedAt: null } });
    if (live > 0) {
        throw new ValidationError(`${city.name} still has ${live} zone${live === 1 ? '' : 's'}. Move or delete ${live === 1 ? 'it' : 'them'} first.`);
    }
    // Deleted zones and cohorts stay for past orders and reports, and they
    // point at the city: it can only be switched off.
    if (city._count.zones > 0 || city._count.riderCohorts > 0) {
        throw new ValidationError(`${city.name} has past zones or cohorts that orders and reports still refer to. Switch the city off instead of deleting it.`);
    }
    await prisma.foodCity.delete({ where: { id: city.id } });
    return { id: city.id };
}

/**
 * The city an admin gives a rider: one of the cities in Cities, by name
 * (case and spaces ignored), returned as the city's own spelling. A new city
 * must be switched on; keeping the rider's current city is always fine, even
 * one typed before cities existed. Throws a clear message otherwise.
 *
 * @param {string} value the city sent by the form
 * @param {string|null} [current] the rider's city now
 */
export async function resolveRiderCity(value, current = null) {
    const name = cleanName(value);
    if (!name) throw new ValidationError('City is required');
    if (current && cityKey(current) === cityKey(name)) return cleanName(current);
    const city = await prisma.foodCity.findUnique({ where: { nameKey: cityKey(name) } });
    if (!city) throw new ValidationError(`${name} is not one of the cities. Choose a city from the list (add new ones in Cities).`);
    if (!city.isActive) throw new ValidationError(`${city.name} is switched off. Choose another city or switch it on in Cities.`);
    return city.name;
}

/** A city-limited admin can only put zones in their own cities. */
const assertCityInScope = (city) => {
    const scope = currentAdminScope();
    if (scope && !scope.cityIds.includes(city.id)) {
        throw new ValidationError(`${city.name} is not one of your cities`);
    }
};

/**
 * The city a zone should belong to, from what the zone form sent.
 *
 * `cityId` picks an existing city. A typed `city` name matches an existing
 * city however it is capitalised; a new city is only made when the form says
 * so with `createCity`, so a typo cannot quietly start a new city.
 * Returns undefined when the request says nothing about the city.
 */
export async function resolveZoneCity(body = {}, db = prisma) {
    if (isId(body.cityId)) {
        const city = await db.foodCity.findUnique({ where: { id: String(body.cityId) } });
        if (!city) throw new ValidationError('That city does not exist');
        assertCityInScope(city);
        return city;
    }
    if (body.city === undefined && body.cityName === undefined) return undefined;

    const name = cleanName(body.cityName ?? body.city);
    if (!name) return null;
    const existing = await db.foodCity.findUnique({ where: { nameKey: cityKey(name) } });
    if (existing) { assertCityInScope(existing); return existing; }
    if (currentAdminScope()) {
        throw new ValidationError(`No city called "${name}". Only the super admin can add cities.`);
    }
    if (!(body.createCity === true || body.createCity === 'true')) {
        throw new ValidationError(`No city called "${name}". Pick one from the list or add it as a new city.`);
    }
    return db.foodCity.create({ data: { name, nameKey: cityKey(name) } });
}
