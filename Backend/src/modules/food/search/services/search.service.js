import { prisma } from '../../../../config/prisma.js';
import { restaurantsInReach, outOfRangeMessage } from '../../shared/deliveryRadius.js';
import { isId } from '../../../../utils/helpers.js';
import { toRestaurant } from '../../restaurant/restaurant.mapper.js';
import { restaurantIdsMatchingCuisine } from '../../shared/restaurantQuery.util.js';
import { attachOutletTimingsToRestaurants } from '../../restaurant/services/outletTimings.service.js';
import { withOpenStatus } from '../../restaurant/helpers/restaurantAvailability.helper.js';
import { openFirst } from '../../shared/openFirst.js';
import { verticalFilterFromQuery } from '../../shared/verticals.js';
import { restoreExpiredFoodAvailability } from '../../restaurant/services/foodAvailability.service.js';
import { foodTypeWhereFromQuery } from '../../shared/foodType.util.js';
import { sameNameCategoryIds } from '../../shared/categoryWorkflow.js';

/** Columns the search cards need, plus the address columns toRestaurant() rebuilds `location` from. */
const RESTAURANT_SEARCH_SELECT = {
    id: true, restaurantName: true, restaurantNameNormalized: true,
    cuisines: true, profileImage: true, coverImages: true,
    estimatedDeliveryTime: true, estimatedDeliveryTimeMinutes: true,
    offer: true, featuredDish: true, featuredPrice: true,
    rating: true, totalRatings: true, isAcceptingOrders: true,
    status: true, pureVegRestaurant: true, createdAt: true,
    zoneId: true, area: true, city: true,
    latitude: true, longitude: true, formattedAddress: true,
    addressLine1: true, addressLine2: true, state: true, pincode: true, landmark: true,
    // The open-now fields, worked out the same way as the restaurant list.
    openingTime: true, closingTime: true, openDays: true, nameSlug: true,
};

const FOOD_MATCH_SELECT = { id: true, restaurantId: true, name: true, image: true };

const toFiniteNumber = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
};

/**
 * Unified search: matches restaurants by name or cuisine, and also matches
 * dishes, surfacing the restaurant that serves them.
 */
export const searchUnified = async (query = {}, options = {}) => {
    const {
        q, lat, lng, radiusKm, categoryId, minRating, maxDeliveryTime,
        isVeg, page = 1, limit = 20,
    } = query;

    const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
    const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
    const skip = (pageNumber - 1) * limitNumber;
    const term = String(q || '').trim();
    const userLat = toFiniteNumber(lat);
    const userLng = toFiniteNumber(lng);
    const fetchLimit = Math.min(limitNumber * 3, 120);

    // Search covers what the customer can order from, by distance -- never one
    // zone, which hid restaurants a few km away across a zone line. With no
    // location there is nothing to measure from.
    // ?includeOutOfRange=true: the customer's zone's restaurants that cannot
    // deliver to them are found too, after the rest, flagged isDeliverable: false.
    const includeOutOfRange = String(query.includeOutOfRange || '') === 'true';
    const reach = await restaurantsInReach({ lat: userLat, lng: userLng, radiusKm, includeOutOfRange });
    const outOfRangeById = reach.outOfRangeById || new Map();
    const empty = (extra = {}) => ({
        success: true,
        data: { restaurants: [], total: 0, page: pageNumber, limit: limitNumber, ...extra },
    });
    if (reach.requiresLocation) return empty({ outOfService: false, requiresLocation: true });
    const reachIds = [...reach.distanceById.keys(), ...outOfRangeById.keys()];
    if (!reachIds.length) return empty();
    const categoryFiltered = isId(categoryId);
    const categoryIds = categoryFiltered ? await sameNameCategoryIds(categoryId) : [];
    // isVeg=true: Veg dishes only (Egg excluded). foodType=Veg|Egg|Non-Veg
    // (comma list): those diets only.
    const dishTypeWhere = foodTypeWhereFromQuery(query);

    // 1. Base filter
    // QA #212: restaurants with no dish on the menu yet are not shown.
    const where = { status: 'approved', id: { in: reachIds }, foodItems: { some: { approvalStatus: 'approved' } } };
    if (isVeg === 'true') where.pureVegRestaurant = true;
    // Filters from the URL are only applied when they are real numbers. A value
    // like `minRating=abc` used to reach the query as NaN, which the database
    // rejects, so the whole search failed instead of ignoring one bad filter.
    const rating = Number.parseFloat(minRating);
    if (Number.isFinite(rating) && rating > 0) where.rating = { gte: Math.min(rating, 5) };
    const minutes = Number.parseInt(maxDeliveryTime, 10);
    if (Number.isFinite(minutes) && minutes > 0) {
        where.estimatedDeliveryTimeMinutes = { lte: Math.min(minutes, 1440) };
    }
    // ?verticalId= / ?vertical=: search inside one business vertical. Kept in
    // AND because `where.id` is narrowed further down and must not replace it.
    const verticalPick = await verticalFilterFromQuery(query);
    if (verticalPick.none) return empty();
    if (verticalPick.filter) where.AND = [verticalPick.filter];

    // Dishes whose timed out-of-stock has run out come back before matching,
    // and anything still out of stock never matches: a customer must not be
    // sent to a restaurant for a dish they cannot order.
    // Only the restaurants in reach: this was a platform-wide write on every
    // search keystroke.
    if (term || categoryFiltered) await restoreExpiredFoodAvailability({ restaurantId: { in: reachIds } });

    // 2. Category filter — restaurants have no category, their dishes do.
    if (categoryFiltered) {
        // GROUP BY in the database; Prisma's distinct fetches every dish and
        // dedupes them in Node.
        const catFoodItems = await prisma.foodItem.groupBy({
            by: ['restaurantId'],
            where: {
                categoryId: { in: categoryIds },
                approvalStatus: 'approved',
                isAvailable: true,
                restaurantId: { in: reachIds },
            },
        });

        if (!catFoodItems.length) return empty();
        where.id = { in: catFoodItems.map((food) => food.restaurantId) };
    }

    // ?foodType=: only restaurants serving at least one such dish.
    if (query.foodType && dishTypeWhere) {
        const typed = await prisma.foodItem.groupBy({
            by: ['restaurantId'],
            where: {
                approvalStatus: 'approved',
                isAvailable: true,
                restaurantId: { in: where.id.in },
                ...(categoryFiltered ? { categoryId: { in: categoryIds } } : {}),
                ...dishTypeWhere,
            },
        });
        if (!typed.length) return empty();
        where.id = { in: typed.map((food) => food.restaurantId) };
    }

    // Kept separately: the dish-match branch below needs to intersect with it
    // rather than replace it.
    const categoryRestaurantIds = categoryFiltered || query.foodType ? new Set(where.id.in) : null;

    const found = new Map();

    // 3. Matching
    if (term) {
        const cuisineIds = await restaurantIdsMatchingCuisine(term, fetchLimit);

        const matchedRestaurants = await prisma.foodRestaurant.findMany({
            where: {
                ...where,
                OR: [
                    { restaurantName: { contains: term, mode: 'insensitive' } },
                    ...(cuisineIds.length ? [{ id: { in: cuisineIds } }] : []),
                ],
            },
            select: RESTAURANT_SEARCH_SELECT,
            orderBy: [{ rating: 'desc' }, { createdAt: 'desc' }],
            take: fetchLimit,
        });

        for (const restaurant of matchedRestaurants) {
            found.set(restaurant.id, { ...restaurant, matchType: 'restaurant' });
        }

        const matchedFoods = await prisma.foodItem.findMany({
            where: {
                approvalStatus: 'approved',
                isAvailable: true,
                restaurantId: { in: reachIds },
                // The app's category chips search by the category's name, so a
                // dish in "fresh category" must match on its category too.
                OR: [
                    { name: { contains: term, mode: 'insensitive' } },
                    { categoryName: { contains: term, mode: 'insensitive' } },
                ],
                ...(dishTypeWhere || {}),
            },
            select: FOOD_MATCH_SELECT,
            orderBy: { createdAt: 'desc' },
            take: fetchLimit,
        });

        // One dish per restaurant — the first (newest) is the one shown.
        const foodByRestaurant = new Map();
        for (const food of matchedFoods) {
            const restaurantId = String(food.restaurantId || '');
            if (restaurantId && !foodByRestaurant.has(restaurantId)) {
                foodByRestaurant.set(restaurantId, food);
            }
        }

        const remainingIds = [...foodByRestaurant.keys()].filter(
            (id) =>
                !found.has(id) &&
                // Overwriting where.id here would have let a dish match pull in a
                // restaurant the category filter had already excluded, which is
                // what the Mongo version did.
                (!categoryRestaurantIds || categoryRestaurantIds.has(id)),
        );
        if (remainingIds.length) {
            const rsForFoods = await prisma.foodRestaurant.findMany({
                where: { ...where, id: { in: remainingIds } },
                select: RESTAURANT_SEARCH_SELECT,
                take: fetchLimit,
            });

            for (const restaurant of rsForFoods) {
                const matchedFood = foodByRestaurant.get(restaurant.id);
                found.set(restaurant.id, {
                    ...restaurant,
                    matchType: 'food',
                    matchedDish: matchedFood?.name,
                    matchedDishImage: matchedFood?.image,
                    matchedDishId: matchedFood?.id,
                });
            }
        }
    } else {
        const allMatching = await prisma.foodRestaurant.findMany({
            where,
            select: RESTAURANT_SEARCH_SELECT,
            orderBy: [{ rating: 'desc' }, { createdAt: 'desc' }],
            take: fetchLimit,
        });
        for (const restaurant of allMatching) found.set(restaurant.id, restaurant);
    }

    // Open restaurants first, then nearest -- never mixed. toRestaurant
    // rebuilds the nested `location` the cards read; withOpenStatus adds
    // isOpenNow, openStatusReason and nextOpeningAt, as the list has them.
    const ranked = (await attachOutletTimingsToRestaurants(
        [...found.values()].map(({ nameSlug, ...restaurant }) => {
            const out = outOfRangeById.get(restaurant.id);
            const km = reach.distanceById.get(restaurant.id) ?? out?.distanceKm ?? null;
            return {
                ...toRestaurant(restaurant),
                slug: nameSlug || null,
                distanceScore: km ?? 999,
                distanceInKm: km,
                distanceKm: km,
                ...(includeOutOfRange ? {
                    isDeliverable: !out,
                    deliveryLimitKm: out?.limitKm ?? null,
                    notDeliverableReason: out ? outOfRangeMessage({
                        restaurantName: restaurant.restaurantName, distanceKm: out.distanceKm, limitKm: out.limitKm,
                    }) : null,
                } : {}),
            };
        }),
    ))
        .map((restaurant) => withOpenStatus(restaurant))
        // ?openOnly=true: only restaurants that can take an order right now.
        .filter((restaurant) => query.openOnly !== 'true' || restaurant.isOpenNow)
        .sort((x, y) => Number(outOfRangeById.has(x.id)) - Number(outOfRangeById.has(y.id))
            || openFirst(x, y) || x.distanceScore - y.distanceScore);

    const finalResult = {
        success: true,
        data: {
            restaurants: ranked.slice(skip, skip + limitNumber),
            total: ranked.length,
            page: pageNumber,
            limit: limitNumber,
        },
    };

    return finalResult;
};

/**
 * Admin-owned (global) categories — those with no restaurant attached.
 */
export const getAdminCategories = async (query = {}) => {
    const where = {
        isActive: true,
        isApproved: true,
        restaurantId: null,
    };

    // Not by zone. With a location: only categories a restaurant the customer
    // can order from (by distance) has a dish in. Every-zone categories used to
    // be listed regardless, and tapping one with no dishes nearby showed an
    // empty page (QA #112). The zone the app sends is ignored.
    const reach = await restaurantsInReach({ lat: query.lat, lng: query.lng, radiusKm: query.radiusKm });
    if (!reach.requiresLocation) {
        where.foodItems = {
            some: {
                approvalStatus: 'approved',
                isAvailable: true,
                restaurantId: { in: [...reach.distanceById.keys()] },
            },
        };
    }

    return prisma.foodCategory.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
};
