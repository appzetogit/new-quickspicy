import { prisma } from '../../../../config/prisma.js';
import { BRAND_IMAGE_URL } from '../../../../config/brand.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';

/**
 * Admin-created coupons, extracted from admin.service.js.
 *
 * A coupon names its restaurants either singly (restaurantId) or as a list
 * (restaurantIds). Both are still supported because both exist in the data and
 * the admin UI writes either; the list is the newer form.
 *
 * `restaurantIds` is a plain String[] column, so the two .populate() calls the
 * Mongo version used become one lookup of every named restaurant across the
 * page.
 */

const num = (value) => Number(value || 0);

/** The order-stage columns; undefined ones are left as they are. */
const stageData = ({ orderStage, unlockValidDays, countRefundedOrders, unlockTitle, unlockMessage, unlockImage }) => ({
    orderStage, unlockValidDays, countRefundedOrders, unlockTitle, unlockMessage, unlockImage,
});

/** Hydrate every restaurant any of these offers names, in one query. */
const restaurantsNamedBy = async (offers) => {
    const ids = [
        ...new Set(
            offers
                .flatMap((offer) => [...(offer.restaurantIds || []), offer.restaurantId])
                .map((id) => String(id || ''))
                .filter(isId)
        ),
    ];
    if (!ids.length) return new Map();

    const rows = await prisma.foodRestaurant.findMany({
        where: { id: { in: ids } },
        select: { id: true, restaurantName: true },
    });
    return new Map(rows.map((r) => [r.id, r]));
};

/** Chosen dishes must be on the menu of a restaurant the coupon is for. */
const checkDishes = async (itemIds, restaurantIds) => {
    if (!itemIds?.length) return;
    if (!restaurantIds.length) throw new ValidationError('Choose the restaurants first, then their dishes');
    const found = await prisma.foodItem.count({
        where: { id: { in: itemIds }, restaurantId: { in: restaurantIds } },
    });
    if (found !== itemIds.length) throw new ValidationError('Some chosen dishes are not on the menu of the chosen restaurants');
};

export async function getAllOffers(_query = {}) {
    const list = await prisma.foodOffer.findMany({ orderBy: { createdAt: 'desc' } });
    const byId = await restaurantsNamedBy(list);
    const now = Date.now();
    const itemIds = [...new Set(list.flatMap((o) => o.itemIds || []))];
    const dishes = itemIds.length
        ? await prisma.foodItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, name: true } })
        : [];
    const unlockCounts = new Map((await prisma.foodOfferUnlock.groupBy({ by: ['offerId'], _count: { _all: true } }))
        .map((r) => [r.offerId, r._count._all]));
    const dishName = new Map(dishes.map((d) => [d.id, d.name]));

    const offers = list.map((o, index) => {
        const endTs = o.endDate ? new Date(o.endDate).getTime() : null;
        const isExpired = Boolean(endTs && now >= endTs);

        const selectedIds = (o.restaurantIds || []).length
            ? o.restaurantIds
            : o.restaurantId ? [o.restaurantId] : [];

        const restaurantName =
            o.restaurantScope === 'selected'
                ? selectedIds
                    .map((id) => byId.get(String(id))?.restaurantName)
                    .filter(Boolean)
                    .join(', ') || 'Selected Restaurants'
                : 'All Restaurants';

        return {
            sl: index + 1,
            offerId: o.id,
            dishId: 'all',
            restaurantName,
            dishName: [...(o.itemIds || []).map((id) => dishName.get(id) || 'Deleted dish'), ...(o.categoryNames || [])].join(', ') || 'All Items',
            couponCode: o.couponCode,
            // The enum's Prisma name is first_time; the UI says 'new'.
            // A three-way scope cannot collapse to two: a specific coupon
            // labelled 'all' would read as usable by everyone, which is the
            // opposite of what it is.
            customerGroup:
                o.customerScope === 'first_time'
                    ? 'new'
                    : o.customerScope === 'specific'
                      ? 'specific'
                      : 'all',
            customerIds: Array.isArray(o.customerIds) ? o.customerIds : [],
            customerCount: Array.isArray(o.customerIds) ? o.customerIds.length : 0,
            // Prisma gives the enum's name (flat_price); the admin page and the
            // create form use the stored spelling (flat-price). Sent raw, every
            // flat coupon was listed as "0% OFF".
            discountType: o.discountType === 'flat_price' ? 'flat-price' : o.discountType,
            discountPercentage: o.discountType === 'percentage' ? num(o.discountValue) : 0,
            originalPrice: o.discountType === 'flat_price' ? num(o.discountValue) : 0,
            discountedPrice: 0,
            // Expiry is derived from the date, not stored — a coupon whose end
            // date has passed reads inactive even before the sweep runs.
            status: isExpired ? 'inactive' : o.status || 'active',
            showInCart: o.showInCart !== false,
            category: o.category || null,
            endDate: o.endDate || null,
            minOrderValue: num(o.minOrderValue),
            maxDiscount: o.maxDiscount === null ? null : num(o.maxDiscount),
            usageLimit: o.usageLimit ?? null,
            maxDiscountedQuantity: o.maxDiscountedQuantity ?? null,
            maxQuantityPerDish: o.maxQuantityPerDish ?? null,
            itemIds: o.itemIds || [],
            categoryNames: o.categoryNames || [],
            usedCount: o.usedCount ?? 0,
            restaurantScope: o.restaurantScope,
            createdByRole: o.createdByRole || 'ADMIN',
            // Who funds the discount. The column has a default, so the old
            // "derive it from createdByRole" fallback is only reached for a row
            // written before the columns existed.
            adminBearPercentage: num(o.adminBearPercentage),
            restaurantBearPercentage: num(o.restaurantBearPercentage),
            // What the edit form needs to show the coupon as it was saved.
            discountValue: num(o.discountValue),
            perUserLimit: o.perUserLimit ?? null,
            startDate: o.startDate || null,
            activeDays: Array.isArray(o.activeDays) ? o.activeDays : [],
            activeFromTime: o.activeFromTime || null,
            activeToTime: o.activeToTime || null,
            restaurantIds: selectedIds,
            zoneIds: Array.isArray(o.zoneIds) ? o.zoneIds : [],
            cityIds: Array.isArray(o.cityIds) ? o.cityIds : [],
            isFirstOrderOnly: Boolean(o.isFirstOrderOnly),
            isExclusive: Boolean(o.isExclusive),
            ...stageData(o),
            unlockedCount: unlockCounts.get(o.id) || 0,
            storedStatus: o.status || 'active',
            customerScope: o.customerScope === 'first_time' ? 'first-time' : o.customerScope,
        };
    });

    return { offers };
}

export async function createAdminOffer(body = {}) {
    const selected = body.restaurantScope === 'selected';
    const restaurantIds = selected
        ? (body.restaurantIds || []).map(String).filter(isId)
        : [];
    await checkDishes(body.itemIds, restaurantIds);

    let offer;
    try {
        offer = await prisma.foodOffer.create({
            data: {
                couponCode: body.couponCode,
                discountType: body.discountType,
                discountValue: body.discountValue,
                customerScope: body.customerScope,
                restaurantScope: body.restaurantScope,
                restaurantId: selected && isId(body.restaurantId) ? String(body.restaurantId) : null,
                restaurantIds,
                customerIds: body.customerIds ?? [],
                // Empty = everywhere (see offerRules.offerCoversZone).
                zoneIds: body.zoneIds ?? [],
                cityIds: body.cityIds ?? [],
                minOrderValue: body.minOrderValue ?? 0,
                maxDiscount: body.maxDiscount ?? null,
                usageLimit: body.usageLimit ?? null,
                perUserLimit: body.perUserLimit ?? null,
                maxDiscountedQuantity: body.maxDiscountedQuantity,
                maxQuantityPerDish: body.maxQuantityPerDish,
                itemIds: body.itemIds,
                categoryNames: body.categoryNames,
                isExclusive: body.isExclusive,
                ...stageData(body),
                startDate: body.startDate ? new Date(body.startDate) : null,
                endDate: body.endDate ? new Date(body.endDate) : null,
                isFirstOrderOnly: body.isFirstOrderOnly ?? false,
                category: body.category ?? null,
                // The validator settles these; they used to be dropped here,
                // so an admin coupon's days and hours were never enforced.
                activeDays: body.activeDays ?? [],
                activeFromTime: body.activeFromTime ?? null,
                activeToTime: body.activeToTime ?? null,
                // Created already expired: start inactive rather than appearing
                // live until a sweep notices.
                status:
                    body.endDate && new Date(body.endDate).getTime() <= Date.now()
                        ? 'inactive'
                        : 'active',
                showInCart: true,
                createdByRole: 'ADMIN',
                // An admin campaign is platform-funded by default.
                adminBearPercentage: body.adminBearPercentage ?? 100,
                restaurantBearPercentage: body.restaurantBearPercentage ?? 0,
            },
        });
    } catch (error) {
        // couponCode is unique; the insert settles it rather than a prior lookup.
        if (error?.code === 'P2002') throw new ValidationError('Coupon code already exists');
        throw error;
    }

    const invited = offer.restaurantScope === 'selected'
        ? [...(offer.restaurantIds || []), offer.restaurantId].filter(Boolean)
        : [];

    if (invited.length) {
        try {
            const { notifyOwnersSafely } = await import('../../../../core/notifications/firebase.service.js');
            await notifyOwnersSafely(
                invited.map((ownerId) => ({ ownerType: 'RESTAURANT', ownerId })),
                {
                    title: 'New Campaign Invitation!',
                    body: `You have been invited to join a new campaign: "${offer.couponCode}". Check it out now!`,
                    image: BRAND_IMAGE_URL,
                    data: {
                        type: 'campaign_invitation',
                        offerId: offer.id,
                        couponCode: offer.couponCode,
                    },
                },
            );
        } catch (e) {
            logger.error('Failed to send campaign invitation notification:', e);
        }
    }

    return offer;
}

/**
 * Edit a coupon. Takes the same body as create (the admin form sends the whole
 * thing back) and replaces the editable fields. Usage counts are kept.
 */
export async function updateAdminOffer(id, body = {}) {
    if (!isId(id)) throw new ValidationError('Invalid offer id');
    const selected = body.restaurantScope === 'selected';
    const endDate = body.endDate ? new Date(body.endDate) : null;
    const itemIds = body.itemIds
        ?? (await prisma.foodOffer.findUnique({ where: { id: String(id) }, select: { itemIds: true } }))?.itemIds;
    await checkDishes(itemIds, selected ? (body.restaurantIds || []).map(String).filter(isId) : []);
    try {
        return await prisma.foodOffer.update({
            where: { id: String(id) },
            data: {
                couponCode: body.couponCode,
                discountType: body.discountType,
                discountValue: body.discountValue,
                customerScope: body.customerScope,
                restaurantScope: body.restaurantScope,
                restaurantId: selected && isId(body.restaurantId) ? String(body.restaurantId) : null,
                restaurantIds: selected ? (body.restaurantIds || []).map(String).filter(isId) : [],
                customerIds: body.customerIds ?? [],
                // Empty = everywhere (see offerRules.offerCoversZone).
                zoneIds: body.zoneIds ?? [],
                cityIds: body.cityIds ?? [],
                minOrderValue: body.minOrderValue ?? 0,
                maxDiscount: body.maxDiscount ?? null,
                usageLimit: body.usageLimit ?? null,
                perUserLimit: body.perUserLimit ?? null,
                maxDiscountedQuantity: body.maxDiscountedQuantity,
                maxQuantityPerDish: body.maxQuantityPerDish,
                itemIds: body.itemIds,
                categoryNames: body.categoryNames,
                isExclusive: body.isExclusive,
                ...stageData(body),
                startDate: body.startDate ? new Date(body.startDate) : null,
                endDate,
                isFirstOrderOnly: body.isFirstOrderOnly ?? false,
                ...(body.category !== undefined ? { category: body.category ?? null } : {}),
                activeDays: body.activeDays ?? [],
                activeFromTime: body.activeFromTime ?? null,
                activeToTime: body.activeToTime ?? null,
                adminBearPercentage: body.adminBearPercentage ?? 100,
                restaurantBearPercentage: body.restaurantBearPercentage ?? 0,
                // Moving the end date into the past ends it now.
                ...(endDate && endDate.getTime() <= Date.now() ? { status: 'inactive' } : {}),
            },
        });
    } catch (error) {
        if (error?.code === 'P2002') throw new ValidationError('Coupon code already exists');
        if (error?.code === 'P2025') throw new ValidationError('Offer not found');
        throw error;
    }
}

/** Pause or resume a coupon. An expired one cannot be resumed without a new end date. */
export async function setAdminOfferStatus(id, status) {
    if (!isId(id)) throw new ValidationError('Invalid offer id');
    if (!['active', 'inactive'].includes(status)) throw new ValidationError('status must be active or inactive');
    const offer = await prisma.foodOffer.findUnique({ where: { id: String(id) }, select: { endDate: true } });
    if (!offer) throw new ValidationError('Offer not found');
    if (status === 'active' && offer.endDate && offer.endDate.getTime() <= Date.now()) {
        throw new ValidationError('This coupon has expired. Edit it and set a later end date first.');
    }
    return prisma.foodOffer.update({ where: { id: String(id) }, data: { status } });
}

/** Sets or clears a coupon's category (bank, free_delivery, ...). */
export async function updateAdminOfferCategory(offerId, category) {
    if (!isId(offerId)) throw new ValidationError('Invalid offer id');
    const updated = await prisma.foodOffer
        .update({ where: { id: String(offerId) }, data: { category }, select: { id: true, category: true } })
        .catch((error) => {
            if (error?.code === 'P2025') return null;
            throw error;
        });
    if (!updated) throw new ValidationError('Offer not found');
    return updated;
}

export async function updateAdminOfferCartVisibility(offerId, itemId, showInCart) {
    if (!isId(offerId) || !itemId) return null;

    const { count } = await prisma.foodOffer.updateMany({
        where: { id: String(offerId) },
        data: { showInCart: Boolean(showInCart) },
    });
    if (!count) return null;

    return prisma.foodOffer.findUnique({ where: { id: String(offerId) } });
}

export async function deleteAdminOffer(id) {
    if (!isId(id)) return null;

    // Usage rows cascade from the offer (onDelete: Cascade), so deleting the
    // offer takes them with it — the explicit second delete Mongo needed is
    // gone, and there is no window where usages outlive their offer.
    const { count } = await prisma.foodOffer.deleteMany({ where: { id: String(id) } });
    return count ? { id: String(id) } : null;
}

/** Sweep coupons whose end date has passed. Run by scripts/run-scheduled-jobs.js. */
export async function expireExpiredOffers() {
    const { count } = await prisma.foodOffer.updateMany({
        where: { status: 'active', endDate: { lte: new Date() } },
        data: { status: 'inactive' },
    });
    return { expired: count };
}
