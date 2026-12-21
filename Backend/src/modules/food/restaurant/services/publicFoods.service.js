import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import {
    getFoodDisplayOtherPrice,
    getFoodDisplayPrice,
    serializeFoodVariants,
} from '../../admin/services/foodVariant.service.js';
import { restoreExpiredFoodAvailability } from './foodAvailability.service.js';
import { restaurantsInReach } from '../../shared/deliveryRadius.js';
import { applyAppPricing } from '../../pricing/priceRules.service.js';
import { attachOutletTimingsToRestaurants } from './outletTimings.service.js';
import { withOpenStatus } from '../helpers/restaurantAvailability.helper.js';
import { openFirst } from '../../shared/openFirst.js';
import { foodTypeWhereFromQuery } from '../../shared/foodType.util.js';

const buildCategoryKeywords = (categorySlug) => {
    const raw = String(categorySlug || '').trim().toLowerCase();
    if (!raw || raw === 'all') return [];

    const normalized = raw.replace(/&/g, ' and ').replace(/-/g, ' ').trim();
    const words = normalized.split(/\s+/).filter(Boolean);
    return [...new Set([raw, normalized, ...words])];
};

const isSwitch99Price = (price) => String(price ?? '').includes('99');

export async function listPublicFoods(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 500, 1), 1000);
    const categorySlug = String(query.categorySlug || query.category || '').trim().toLowerCase();
    const promo = String(query.promo || query.promoSlug || '').trim().toLowerCase();
    const isSwitch99Promo = promo === 'switch99' || promo === 'under-250' || promo === 'under250';

    // Dishes from the restaurants the customer can order from, by distance --
    // not one zone, which hid kitchens a few km away across a zone line.
    const reach = await restaurantsInReach({ lat: query.lat, lng: query.lng, radiusKm: query.radiusKm });
    if (reach.requiresLocation) {
        return { foods: [], total: 0, outOfService: false, requiresLocation: true };
    }
    if (!reach.distanceById.size) return { foods: [], total: 0 };

    const restaurants = await prisma.foodRestaurant.findMany({
        where: {
            status: 'approved',
            id: { in: [...reach.distanceById.keys()] },
            // Switched off (by the restaurant or an admin): checkout refuses the
            // order, so its dishes are not offered. One merely outside its hours
            // still shows, after the open ones.
            isAcceptingOrders: true,
        },
        select: {
            id: true, restaurantName: true, zoneId: true, profileImage: true,
            rating: true, totalRatings: true,
            estimatedDeliveryTime: true, estimatedDeliveryTimeMinutes: true,
            latitude: true, longitude: true,
            coverImages: true, menuImages: true,
            isAcceptingOrders: true, openDays: true, openingTime: true, closingTime: true,
        },
    });

    if (!restaurants.length) return { foods: [], total: 0 };

    // Open restaurants' dishes first, then the nearest kitchen's.
    const withStatus = (await attachOutletTimingsToRestaurants(restaurants)).map((r) => withOpenStatus(r));
    const restaurantMap = new Map(withStatus.map((r) => [r.id, r]));
    const rank = (restaurantId) => {
        const r = restaurantMap.get(restaurantId);
        return { isOpenNow: Boolean(r?.isOpenNow), km: reach.distanceById.get(restaurantId) ?? Infinity };
    };
    const restaurantIds = restaurants.map((r) => r.id);

    await restoreExpiredFoodAvailability({ restaurantId: { in: restaurantIds } });

    const where = {
        restaurantId: { in: restaurantIds },
        approvalStatus: 'approved',
        isAvailable: true,
        // ?isVeg=true (Veg only, Egg excluded) / ?foodType=Veg|Egg|Non-Veg.
        ...(foodTypeWhereFromQuery(query) || {}),
    };

    const keywords = buildCategoryKeywords(categorySlug);
    if (keywords.length > 0) {
        // Substring match on either the dish name or its category label. The Mongo
        // version escaped these into regexes; `contains` needs no escaping.
        where.OR = keywords.flatMap((keyword) => [
            { name: { contains: keyword, mode: 'insensitive' } },
            { categoryName: { contains: keyword, mode: 'insensitive' } },
        ]);
    }

    const list = await prisma.foodItem.findMany({
        where,
        // variants is a relation now, so it has to be asked for — an omitted
        // include silently returns dishes that look like they have no sizes.
        include: { variants: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] } },
        orderBy: { createdAt: 'desc' },
        take: isSwitch99Promo ? Math.max(limit, 2000) : limit,
    });

    // App prices (admin price rules), before the ₹99 filter so it tests the
    // price customers actually see.
    const priced = await applyAppPricing(list);

    const foods = priced
        .map((food) => {
            const restaurant = restaurantMap.get(food.restaurantId);
            const price = getFoodDisplayPrice(food);
            return {
                id: food.id,
                _id: food.id,
                restaurantId: food.restaurantId,
                restaurantName: restaurant?.restaurantName || 'Unknown Restaurant',
                restaurantIsOpen: Boolean(restaurant?.isOpenNow),
                distanceKm: reach.distanceById.get(food.restaurantId) ?? null,
                categoryId: food.categoryId || null,
                categoryName: food.categoryName || '',
                category: food.categoryName || '',
                name: food.name,
                description: food.description || '',
                price,
                otherPrice: getFoodDisplayOtherPrice(food),
                // Both keys, exactly as the restaurant-menu payload sends them.
                //
                // These were missing entirely, so a dish with sizes arrived looking
                // like a plain one: the app added it to the cart with no variant and
                // had nothing to render a size picker from, while checkout — which
                // reads the dish from the database — refused with "please select a
                // size". The customer was left with an error and no control that
                // could clear it.
                variants: serializeFoodVariants(food.variants),
                variations: serializeFoodVariants(food.variants),
                // The dish's own rating, as on the restaurant menu.
                rating: Number(food.rating) || 0,
                totalRatings: Number(food.totalRatings) || 0,
                image: food.image || '',
                // Falls back to the single image so a dish saved before galleries
                // existed still returns a one-entry list.
                images: Array.isArray(food.images) && food.images.length
                    ? food.images
                    : food.image ? [food.image] : [],
                videoUrl: food.videoUrl || '',
                foodType: food.foodType || 'Non-Veg',
                isAvailable: food.isAvailable !== false,
                preparationTime: food.preparationTime || '',
                approvalStatus: food.approvalStatus || 'approved',
            };
        })
        .filter((food) => {
            if (food.isAvailable === false) return false;
            if (isSwitch99Promo) return isSwitch99Price(food.price);
            return true;
        })
        .sort((a, b) => {
            const x = rank(a.restaurantId);
            const y = rank(b.restaurantId);
            return openFirst(x, y) || x.km - y.km;
        })
        .slice(0, limit);

    return { foods, total: foods.length };
}
