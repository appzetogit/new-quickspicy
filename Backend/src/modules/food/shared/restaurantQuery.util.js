import { prisma } from '../../../config/prisma.js';
import { escapeLike } from '../../../utils/helpers.js';

/**
 * Restaurant ids whose cuisine list contains the term, case-insensitively.
 *
 * Prisma can only ask exact questions of a String[] (has / hasSome), and both
 * the search service and the public feed matched a substring, so this stays
 * raw. Shared because two callers needed the identical query.
 *
 * ponytail: ILIKE over unnest cannot use the GIN index on cuisines, so it is a
 * scan. Fine at this catalogue size; a pg_trgm index on
 * array_to_string(cuisines,' ') is the fix if it ever shows up in a slow log.
 */
export const restaurantIdsMatchingCuisine = async (term, limit = 500) => {
    const needle = String(term || '').trim();
    if (!needle) return [];

    const rows = await prisma.$queryRaw`
        SELECT "id" FROM "food_restaurants"
        WHERE EXISTS (
            SELECT 1 FROM unnest("cuisines") AS c WHERE c ILIKE ${`%${escapeLike(needle)}%`}
        )
        LIMIT ${limit}
    `;
    return rows.map((row) => row.id);
};

/**
 * Restaurants within `radiusKm` of a point, nearest first, with their distance.
 *
 * Replaces Mongo's $geoNear. `location` is a GIST-indexed geography column kept
 * in step with latitude/longitude by the sync_geography trigger, and is
 * invisible to Prisma Client (Unsupported), so it has to be queried raw.
 *
 * ST_DWithin rather than a computed distance in the WHERE clause: only the
 * former can use the index.
 *
 * zoneId and deliveryRadiusKm come back too, so callers that apply the
 * delivery radius need no second lookup.
 *
 * Every customer list, search and category goes through here, so what must not
 * be shown anywhere is left out here: restaurants in a zone that is switched
 * off (no rider is ever sent there) and, while the admin's block is on, those
 * with an expired FSSAI licence (search still listed them).
 *
 * @returns {Promise<Array<{id: string, distanceInKm: number, zoneId: string|null, deliveryRadiusKm: number|null}>>}
 */
export const restaurantsNearPoint = async (lat, lng, radiusKm = null, cap = 2000) => {
    const latitude = Number(lat);
    const longitude = Number(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];

    // No radius means "rank everything by distance", so the bound is generous
    // rather than absent — an unbounded sort over the whole table is not
    // something a public endpoint should be able to ask for.
    const radiusMeters = radiusKm === null ? 100_000 : Math.max(0.1, Number(radiusKm)) * 1000;

    // Imported here: fssaiExpiry pulls in the notification code.
    const { fssaiListingFilter } = await import('../restaurant/services/fssaiExpiry.service.js');
    const filter = await fssaiListingFilter();
    const licensedSince = filter ? filter.OR[1].fssaiExpiry.gte : null;

    const rows = await prisma.$queryRaw`
        SELECT "id", "zoneId", "deliveryRadiusKm"::float8 AS "deliveryRadiusKm",
               ROUND((ST_Distance("location", ST_MakePoint(${longitude}, ${latitude})::geography) / 1000)::numeric, 2) AS "distanceInKm"
        FROM "food_restaurants"
        WHERE "status" = 'approved'
          AND "location" IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM "food_zones" z WHERE z."id" = "food_restaurants"."zoneId" AND NOT z."isActive"
          )
          AND (${licensedSince}::timestamptz IS NULL OR "fssaiExpiry" IS NULL OR "fssaiExpiry" >= ${licensedSince}::timestamptz)
          AND ST_DWithin("location", ST_MakePoint(${longitude}, ${latitude})::geography, ${radiusMeters})
        ORDER BY "location" <-> ST_MakePoint(${longitude}, ${latitude})::geography
        LIMIT ${cap}
    `;

    return rows.map((row) => ({
        id: row.id,
        distanceInKm: Number(row.distanceInKm),
        zoneId: row.zoneId ?? null,
        deliveryRadiusKm: row.deliveryRadiusKm ?? null,
    }));
};
