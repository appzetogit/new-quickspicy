import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { notifyAdminsSafely } from '../../../../core/notifications/firebase.service.js';
import { logger } from '../../../../utils/logger.js';
import {
    APPROVED_CATEGORY_FILTER,
    assertCategoryNameFree,
    GLOBAL_CATEGORY_FILTER,
    getCategoryStats,
    normalizeCategoryFoodTypeScope,
    serializeCategoryForResponse,
    zoneVisibilityFilter,
    foodTypeScopeColumn,
} from '../../shared/categoryWorkflow.js';
import { restaurantsInReach } from '../../shared/deliveryRadius.js';
import { findZoneForPoint } from '../../shared/zone.service.js';
import { verticalFilterFromQuery, categoryVerticalWhere } from '../../shared/verticals.js';
import { languageFromQuery, pickText } from '../../shared/language.js';
import { withMainZones } from '../../shared/zoneHierarchy.js';

/** Columns the category screens read. */
const CATEGORY_SELECT = {
    id: true, name: true, image: true, type: true, foodTypeScope: true,
    approvalStatus: true, isApproved: true, rejectionReason: true,
    zoneId: true, restaurantId: true, createdByRestaurantId: true,
    isActive: true, sortOrder: true,
    requestedAt: true, approvedAt: true, rejectedAt: true, globalizedAt: true,
    createdAt: true, updatedAt: true,
};

const RESTAURANT_PARTY = { id: true, restaurantName: true, ownerName: true, ownerPhone: true };

const getRestaurantContext = async (restaurantId) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');

    const restaurant = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { id: true, zoneId: true, pureVegRestaurant: true, latitude: true, longitude: true },
    });
    if (!restaurant) throw new ValidationError('Restaurant not found');

    // A restaurant saved without a zone still sits inside one: without this it
    // only ever saw zone-less categories, never the ones made for its area.
    let zoneId = restaurant.zoneId ? String(restaurant.zoneId) : '';
    if (!zoneId && restaurant.latitude != null && restaurant.longitude != null) {
        const zone = await findZoneForPoint(restaurant.latitude, restaurant.longitude).catch(() => null);
        if (zone?.id) zoneId = String(zone.id);
    }

    // Every active zone the restaurant's location lies in. Zones can overlap
    // (a "Palasia" zone inside "Indore"): a restaurant assigned to the wider one
    // must still see categories made for the area it is actually in.
    let locationZoneIds = [];
    if (restaurant.latitude != null && restaurant.longitude != null) {
        const rows = await prisma.$queryRaw`
            SELECT "id" FROM "food_zones"
            WHERE "isActive" = true AND "boundary" IS NOT NULL
              AND ST_Contains("boundary"::geometry, ST_SetSRID(ST_MakePoint(${Number(restaurant.longitude)}, ${Number(restaurant.latitude)}), 4326))
        `.catch(() => []);
        locationZoneIds = rows.map((r) => String(r.id));
    }

    return {
        restaurantId: restaurant.id,
        zoneId,
        locationZoneIds,
        pureVegRestaurant: restaurant.pureVegRestaurant === true,
    };
};

export async function listRestaurantCategories(restaurantId, query = {}) {
    const context = await getRestaurantContext(restaurantId);
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 1000, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const search = typeof query.search === 'string' ? query.search.trim() : '';
    const includeInactive = query.includeInactive === 'true' || query.includeInactive === '1';
    const withCounts = query.withCounts === 'true' || query.withCounts === '1';
    const compact = query.compact === 'true' || query.compact === '1';
    const zoneIdRaw = typeof query.zoneId === 'string' ? query.zoneId.trim() : context.zoneId;

    // What this restaurant may see: approved global categories, plus its own.
    // In compact mode (the menu-builder picker) its own must be approved too;
    // in the management list it sees its pending and rejected ones as well.
    const visibility = {
        OR: compact
            ? [
                { ...GLOBAL_CATEGORY_FILTER, ...APPROVED_CATEGORY_FILTER },
                { restaurantId: context.restaurantId, ...APPROVED_CATEGORY_FILTER },
            ]
            : [
                { ...GLOBAL_CATEGORY_FILTER, ...APPROVED_CATEGORY_FILTER },
                { restaurantId: context.restaurantId },
                { createdByRestaurantId: context.restaurantId },
            ],
    };

    // A restaurant sees the categories of its zone, of every zone its location
    // lies in, and of their main zones (a small zone's parent).
    const zoneIds = isId(zoneIdRaw)
        ? [zoneIdRaw, ...(zoneIdRaw === context.zoneId ? context.locationZoneIds : [])]
        : context.locationZoneIds;
    // ?mine=true / ?ownOnly=true (178): just the categories this restaurant made, which are
    // the ones it can edit and delete -- whatever zone they were filed under.
    const ownOnly = ['ownOnly', 'mine'].some((k) => query[k] === 'true' || query[k] === '1') || query.scope === 'own';
    const AND = ownOnly
        ? [{ OR: [{ restaurantId: context.restaurantId }, { createdByRestaurantId: context.restaurantId }] }]
        : [visibility, zoneVisibilityFilter(zoneIds.length ? await withMainZones(zoneIds) : zoneIdRaw)];
    if (search) {
        AND.push({ name: { contains: search.slice(0, 80), mode: 'insensitive' } });
    }
    if (compact && context.pureVegRestaurant) {
        // Veg and Both: the shared categories are Both, and a veg dish fits them.
        AND.push({ foodTypeScope: { in: ['Veg', 'Both'] } });
    }

    const where = { AND, ...(includeInactive ? {} : { isActive: true }) };

    const [list, total] = await Promise.all([
        prisma.foodCategory.findMany({
            where,
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
            skip,
            take: limit,
            select: compact
                ? CATEGORY_SELECT
                : {
                    ...CATEGORY_SELECT,
                    // The management list shows who owns each category. This was
                    // a second query and a Map; both are foreign keys now.
                    restaurant: { select: RESTAURANT_PARTY },
                    createdByRestaurant: { select: RESTAURANT_PARTY },
                },
        }),
        prisma.foodCategory.count({ where }),
    ]);

    const statsById = await getCategoryStats(list.map((category) => category.id));

    const categories = list.map((category) =>
        serializeCategoryForResponse(category, {
            currentRestaurantId: restaurantId,
            includeCounts: withCounts || !compact,
            statsById,
        })
    );

    return { categories, total, page, limit };
}

/**
 * Restaurants' own categories around the customer, one per name, with a dish
 * photo: most kitchens file their dishes under their own categories, so the
 * shared ones alone left the home row empty. The most common names first.
 */
async function nearbyRestaurantCategories(restaurantIds, { search, verticalId, takenNames }) {
    const rows = await prisma.$queryRaw`
        SELECT (array_agg(c."id" ORDER BY c."id"))[1] AS "id",
               (array_agg(c."name" ORDER BY c."id"))[1] AS "name",
               (array_agg(c."nameTe" ORDER BY c."id") FILTER (WHERE c."nameTe" <> ''))[1] AS "nameTe",
               COALESCE(
                   (array_agg(c."image" ORDER BY c."id") FILTER (WHERE c."image" <> ''))[1],
                   (array_agg(i."image" ORDER BY i."isRecommended" DESC, i."createdAt" DESC) FILTER (WHERE i."image" <> ''))[1],
                   ''
               ) AS "image",
               regexp_replace(lower(c."name"), '[[:punct:][:space:]]+', '', 'g') AS "key"
        FROM "food_items" i
        JOIN "food_categories" c ON c."id" = i."categoryId"
        WHERE i."restaurantId" = ANY(${restaurantIds})
          AND i."approvalStatus"::text = 'approved' AND i."isAvailable"
          AND c."restaurantId" IS NOT NULL AND c."approvalStatus"::text = 'approved' AND c."isActive"
          AND (${verticalId}::text IS NULL OR c."verticalId" IS NULL OR c."verticalId" = ${verticalId})
        GROUP BY "key"
        ORDER BY count(DISTINCT i."restaurantId") DESC, count(*) DESC, "key"`;
    const term = search.toLowerCase();
    const shown = rows.filter((r) => r.key && !takenNames.has(r.key) && r.name.toLowerCase().includes(term));
    // A round picture row: the ones with a photo first.
    return [...shown.filter((r) => r.image), ...shown.filter((r) => !r.image)];
}

const categoryKey = (name) => String(name || '').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');

export async function listPublicCategories(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 1000, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const search = typeof query.search === 'string' ? query.search.trim() : '';

    // Not by zone: with a location, the categories that have a dish from a
    // restaurant the customer can order from (by distance); without one, every
    // category with a dish anywhere.
    const reach = await restaurantsInReach({ lat: query.lat, lng: query.lng, radiusKm: query.radiusKm });
    const nearby = reach.requiresLocation ? null : [...reach.distanceById.keys()];

    const AND = [
        GLOBAL_CATEGORY_FILTER,
        APPROVED_CATEGORY_FILTER,
        // Only categories that actually have an approved dish — an empty
        // category is a dead tab in the app. This was a distinct() over
        // food_items followed by an $in; a relation filter does it in one query
        // instead of shipping every category id back to Node first.
        {
            foodItems: {
                some: {
                    approvalStatus: 'approved',
                    ...(nearby ? { isAvailable: true, restaurantId: { in: nearby } } : {}),
                },
            },
        },
    ];
    if (search) {
        AND.push({ name: { contains: search.slice(0, 80), mode: 'insensitive' } });
    }

    // ?verticalId= / ?vertical=: categories of one business vertical (plus the
    // ones with no vertical, which belong everywhere).
    const verticalPick = await verticalFilterFromQuery(query);
    if (verticalPick.none) return { categories: [], total: 0, page, limit };
    if (verticalPick.vertical) AND.push(categoryVerticalWhere(verticalPick.vertical));

    const where = { AND, isActive: true };
    const lang = languageFromQuery(query);

    const [shared, sharedTotal] = await Promise.all([
        prisma.foodCategory.findMany({
            where,
            orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
            // With a location the restaurants' own names follow, so the page is cut below.
            ...(nearby ? {} : { skip, take: limit }),
            select: {
                id: true, name: true, nameTe: true, verticalId: true, image: true, type: true, foodTypeScope: true,
                zoneId: true, sortOrder: true, createdAt: true, updatedAt: true,
            },
        }),
        prisma.foodCategory.count({ where }),
    ]);
    const all = nearby?.length
        ? [...shared, ...await nearbyRestaurantCategories(nearby, {
            search: search.slice(0, 80),
            verticalId: verticalPick.vertical?.id ?? null,
            takenNames: new Set(shared.map((c) => categoryKey(c.name))),
        })]
        : shared;
    const list = nearby ? all.slice(skip, skip + limit) : all;
    const total = nearby ? all.length : sharedTotal;

    return {
        categories: list.map((category) => ({
            ...serializeCategoryForResponse(category),
            // ?lang=te: Telugu name where one exists; English kept as nameEn.
            name: pickText(category.name, category.nameTe, lang),
            nameEn: category.name,
            nameTe: category.nameTe || '',
            verticalId: category.verticalId || null,
        })),
        total,
        page,
        limit,
    };
}

export async function createRestaurantCategory(restaurantId, body = {}) {
    const context = await getRestaurantContext(restaurantId);

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new ValidationError('Category name is required');
    if (name.length > 200) throw new ValidationError('Category name is too long');
    await assertCategoryNameFree(name, { restaurantId: context.restaurantId });

    const foodTypeScopeRaw = typeof body.foodTypeScope === 'string' ? body.foodTypeScope.trim() : '';
    if (!foodTypeScopeRaw) throw new ValidationError('Category diet type is required');

    const foodTypeScope = normalizeCategoryFoodTypeScope(foodTypeScopeRaw, '');
    if (!foodTypeScope) throw new ValidationError('Invalid category diet type');
    if (context.pureVegRestaurant && foodTypeScope !== 'Veg') {
        throw new ValidationError('Pure veg restaurants can only create veg categories');
    }

    const created = await prisma.foodCategory.create({
        data: {
            name,
            image: typeof body.image === 'string' ? body.image.trim() : '',
            type: typeof body.type === 'string' ? body.type.trim() : '',
            foodTypeScope: foodTypeScopeColumn(foodTypeScope),
            isActive: body.isActive !== false,
            sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
            restaurantId: context.restaurantId,
            createdByRestaurantId: context.restaurantId,
            // A restaurant's own category is moderated before it appears.
            approvalStatus: 'pending',
            isApproved: false,
            rejectionReason: '',
            requestedAt: new Date(),
            zoneId: isId(context.zoneId) ? context.zoneId : null,
        },
    });
    notifyAdminsOfCategoryReview(created.id, name, false);
    return created;
}

/** Tells the admins a restaurant category is waiting for approval. */
const notifyAdminsOfCategoryReview = (id, name, edited) =>
    void notifyAdminsSafely({
        title: edited ? 'Category Changed: Approval Needed' : 'New Category Approval Request',
        body: edited
            ? `Restaurant has edited the category "${name}" and it needs approval again.`
            : `Restaurant has submitted a new category "${name}" for approval.`,
        data: { type: 'approval_request', subType: 'category', id },
    }).catch((err) => logger.warn(`Category approval notification failed: ${err?.message || err}`));

export async function updateRestaurantCategory(restaurantId, id, body = {}) {
    const context = await getRestaurantContext(restaurantId);
    if (!isId(id)) throw new ValidationError('Invalid category id');

    const existing = await prisma.foodCategory.findFirst({
        where: { id: String(id), restaurantId: context.restaurantId },
    });
    if (!existing) return null;

    const nextFoodTypeScope =
        body.foodTypeScope !== undefined
            ? normalizeCategoryFoodTypeScope(body.foodTypeScope, '')
            : normalizeCategoryFoodTypeScope(existing.foodTypeScope, 'Both');

    if (body.foodTypeScope !== undefined && !nextFoodTypeScope) {
        throw new ValidationError('Invalid category diet type');
    }
    if (context.pureVegRestaurant && nextFoodTypeScope !== 'Veg') {
        throw new ValidationError('Pure veg restaurants can only keep veg categories');
    }

    const data = {};

    if (body.name !== undefined) {
        const name = String(body.name || '').trim();
        if (!name) throw new ValidationError('Category name is required');
        if (name.length > 200) throw new ValidationError('Category name is too long');
        await assertCategoryNameFree(name, { restaurantId: context.restaurantId, exceptId: existing.id });
        data.name = name;
    }
    if (body.image !== undefined) data.image = String(body.image || '').trim();
    if (body.type !== undefined) data.type = String(body.type || '').trim();
    if (body.isActive !== undefined) data.isActive = body.isActive !== false;
    if (body.sortOrder !== undefined) data.sortOrder = Number(body.sortOrder) || 0;

    if (body.foodTypeScope !== undefined) {
        // Narrowing the diet type must not orphan dishes already in it.
        const incompatibleFoods =
            nextFoodTypeScope === 'Both'
                ? 0
                : await prisma.foodItem.count({
                    where: {
                        categoryId: existing.id,
                        // Egg is not veg: a Veg category cannot keep Egg dishes.
                        foodType: nextFoodTypeScope === 'Veg' ? { not: 'Veg' } : 'Veg',
                    },
                });
        if (incompatibleFoods > 0) {
            throw new ValidationError(
                `This category already has ${incompatibleFoods} food item(s) outside the selected diet type`
            );
        }
        data.foodTypeScope = foodTypeScopeColumn(nextFoodTypeScope);
    }

    data.createdByRestaurantId = existing.createdByRestaurantId || context.restaurantId;

    // Anything customer-visible goes back through moderation.
    const APPROVAL_CRITICAL_FIELDS = ['name', 'image', 'type', 'foodTypeScope', 'sortOrder'];
    if (APPROVAL_CRITICAL_FIELDS.some((key) => body[key] !== undefined)) {
        data.approvalStatus = 'pending';
        data.isApproved = false;
        data.rejectionReason = '';
        data.requestedAt = new Date();
        // null, not undefined: undefined means "leave alone" to Prisma, so the
        // old approval timestamps would have survived the resubmission.
        data.approvedAt = null;
        data.rejectedAt = null;
    }

    const updated = await prisma.foodCategory.update({ where: { id: existing.id }, data });
    if (data.approvalStatus === 'pending') notifyAdminsOfCategoryReview(updated.id, updated.name, true);
    return updated;
}

export async function deleteRestaurantCategory(restaurantId, id) {
    const context = await getRestaurantContext(restaurantId);
    if (!isId(id)) throw new ValidationError('Invalid category id');

    const category = await prisma.foodCategory.findFirst({
        where: { id: String(id), restaurantId: context.restaurantId },
        select: { id: true },
    });
    if (!category) return null;

    // Counts dishes from any restaurant, not just this one: food_items.categoryId
    // is a foreign key, so a dish elsewhere would block the delete at the
    // database level anyway, and this reports it as a clear error instead.
    const inUse = await prisma.foodItem.count({ where: { categoryId: category.id } });
    if (inUse > 0) throw new ValidationError('Cannot delete category while it has items');

    await prisma.foodCategory.delete({ where: { id: category.id } });
    return { id: category.id };
}
