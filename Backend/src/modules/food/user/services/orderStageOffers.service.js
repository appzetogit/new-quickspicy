import { prisma } from '../../../../config/prisma.js';
import { BRAND_IMAGE_URL } from '../../../../config/brand.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { buildPublicUrl } from '../../../../services/storage.service.js';
import { isId } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { describeConditions, describeDiscount, offerCoversZone } from '../../shared/offerRules.js';
import { mainZoneIdOf } from '../../shared/zoneHierarchy.js';

/**
 * Offers for a customer's first, second and third order (client CR-2).
 *
 * An ordinary coupon with `orderStage` set, so zones, restaurants, dishes,
 * minimum order, caps and combining all work as for any coupon. Stage 1 is open
 * until the customer has an order. Stages 2 and 3 need a FoodOfferUnlock, made
 * when the order before is DELIVERED -- so a cancelled one never counts.
 *
 * Switching the coupon off stops new unlocks; one already unlocked keeps
 * working until it expires, because the customer was promised it.
 */

const CANCELLED = ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'];
const DAY_MS = 86400000;

/** Orders that count as having ordered: not cancelled, and not left unpaid. */
export const realOrdersOf = (userId) => ({ userId: String(userId), orderStatus: { notIn: [...CANCELLED, 'pending_payment'] } });

export const DEFAULT_UNLOCK_TEXT = {
    2: {
        title: 'Your Next Order Reward!',
        message: (deal, code) => `Thank you for ordering with Quick Spicy! Enjoy ${deal} on your next order. Use code ${code}.`,
    },
    3: {
        title: 'Your Third Order Reward!',
        message: (deal, code) => `You're back for more! Enjoy your exclusive third-order reward with Quick Spicy: ${deal}. Use code ${code}.`,
    },
};

/** The admin's own words, always carrying the code, or the standard ones. */
export const unlockText = (offer) => {
    const standard = DEFAULT_UNLOCK_TEXT[offer.orderStage] || DEFAULT_UNLOCK_TEXT[2];
    const own = String(offer.unlockMessage || '').trim();
    const message = own || standard.message(describeDiscount(offer), offer.couponCode);
    return {
        title: String(offer.unlockTitle || '').trim() || standard.title,
        message: message.toUpperCase().includes(offer.couponCode) ? message : `${message} Use code ${offer.couponCode}.`,
    };
};

const imageUrl = (url) => (String(url || '').startsWith('/uploads/') ? buildPublicUrl(url.slice('/uploads/'.length)) : url || '');

const fullyRefunded = (order) =>
    order?.refundStatus === 'processed' && Number(order.refundAmount) >= Number(order.total);

const refuse = (code, message) => ({ ok: false, code, message });

/** Whether an unlocked reward can still be used, and if not why. */
const unlockVerdict = (offer, unlock, now = new Date()) => {
    if (!unlock) {
        return refuse('stage-locked', offer.orderStage === 3
            ? 'This offer unlocks after your second order is delivered'
            : 'This offer unlocks after your first order is delivered');
    }
    if (unlock.expiresAt && now > unlock.expiresAt) return refuse('expired', 'This offer has expired');
    if (!offer.countRefundedOrders && fullyRefunded(unlock.order)) {
        return refuse('order-refunded', 'This offer is not available because the order that unlocked it was refunded');
    }
    return { ok: true };
};

const UNLOCK_ORDER = { order: { select: { refundStatus: true, refundAmount: true, total: true } } };

/** Checkout's check for a coupon with an order stage. */
export async function checkOrderStage(offer, userId, now = new Date(), db = prisma) {
    if (!offer?.orderStage) return { ok: true };
    // An anonymous cart preview: only the first-order offer can be judged.
    if (!isId(userId)) return offer.orderStage === 1 ? { ok: true } : refuse('stage-locked', 'Sign in to use this offer');
    if (offer.orderStage === 1) {
        return (await db.foodOrder.count({ where: realOrdersOf(userId) })) > 0
            ? refuse('first-order', 'This coupon is valid on your first order only')
            : { ok: true };
    }
    const unlock = await db.foodOfferUnlock.findUnique({
        where: { offerId_userId: { offerId: offer.id, userId: String(userId) } },
        include: UNLOCK_ORDER,
    });
    return unlockVerdict(offer, unlock, now);
}

/** Which delivered order of the customer's this is: 1, 2, 3 ... */
async function deliveredPosition(order, countRefunded) {
    const at = order.deliveredAt || order.createdAt;
    const before = await prisma.foodOrder.findMany({
        where: {
            userId: order.userId,
            orderStatus: 'delivered',
            id: { not: order.id },
            // Older imported orders have no delivery time; they came first.
            OR: [{ deliveredAt: null }, { deliveredAt: { lt: at } }, { deliveredAt: at, id: { lt: order.id } }],
        },
        select: { refundStatus: true, refundAmount: true, total: true },
        // Past three the journey is over, so more need not be read. Refunded
        // ones may be left out, hence the margin.
        take: 50,
    });
    return 1 + (countRefunded ? before.length : before.filter((o) => !fullyRefunded(o)).length);
}

/**
 * Called wherever an order becomes delivered. Unlocks the next order's offers
 * and tells the customer once. Safe to call again, and never throws: a failed
 * push leaves the offer unlocked.
 */
export async function unlockOrderStageOffers(orderId) {
    try {
        if (!isId(orderId)) return [];
        const now = new Date();
        const offers = await prisma.foodOffer.findMany({
            where: {
                orderStage: { in: [2, 3] },
                status: 'active',
                AND: [
                    { OR: [{ startDate: null }, { startDate: { lte: now } }] },
                    { OR: [{ endDate: null }, { endDate: { gt: now } }] },
                ],
            },
            orderBy: { createdAt: 'desc' },
        });
        if (!offers.length) return [];
        const order = await prisma.foodOrder.findUnique({
            where: { id: String(orderId) },
            select: {
                id: true, userId: true, orderStatus: true, deliveredAt: true, createdAt: true, zoneId: true,
                refundStatus: true, refundAmount: true, total: true, restaurant: { select: { zoneId: true } },
            },
        });
        if (order?.orderStatus !== 'delivered' || !order.userId) return [];

        const zoneId = order.restaurant?.zoneId || order.zoneId || null;
        const zone = zoneId ? await prisma.foodZone.findUnique({ where: { id: zoneId }, select: { cityId: true } }) : null;
        const mainZoneId = zoneId ? await mainZoneIdOf(zoneId) : null;

        const unlocked = [];
        for (const offer of offers) {
            // Not offered where it could not be used; checkout checks again.
            if (!offerCoversZone(offer, zoneId, zone?.cityId || null, mainZoneId)) continue;
            if (Number(offer.usageLimit) > 0 && offer.usedCount >= offer.usageLimit) continue;
            if (!offer.countRefundedOrders && fullyRefunded(order)) continue;
            if ((await deliveredPosition(order, offer.countRefundedOrders)) + 1 !== offer.orderStage) continue;

            const until = offer.unlockValidDays ? new Date(now.getTime() + offer.unlockValidDays * DAY_MS) : null;
            const expiresAt = until && offer.endDate ? new Date(Math.min(until, offer.endDate)) : until || offer.endDate;
            // The unique (offer, customer) row makes a second call a no-op.
            const { count } = await prisma.foodOfferUnlock.createMany({
                data: [{ offerId: offer.id, userId: order.userId, stage: offer.orderStage, orderId: order.id, unlockedAt: now, expiresAt }],
                skipDuplicates: true,
            });
            if (count) unlocked.push(offer);
        }
        // One message per order, about the newest campaign, however many matched.
        if (unlocked.length) await tellCustomer(unlocked[0], order.userId);
        return unlocked.map((o) => o.id);
    } catch (e) {
        logger.warn(`Order-stage offers for order ${orderId} failed: ${e?.message || e}`);
        return [];
    }
}

async function tellCustomer(offer, userId) {
    const { title, message } = unlockText(offer);
    const image = imageUrl(offer.unlockImage);
    await prisma.foodNotification.create({
        data: {
            ownerType: 'USER', ownerId: userId, title, message, link: '', category: 'offer', source: 'ORDER_EVENT',
            metadata: { type: 'order_offer_unlocked', offerId: offer.id, couponCode: offer.couponCode, image },
        },
    }).catch((e) => logger.warn(`Offer inbox row failed: ${e?.message || e}`));

    const { notifyOwnerSafely } = await import('../../../../core/notifications/firebase.service.js');
    const sent = await notifyOwnerSafely({ ownerType: 'USER', ownerId: userId }, {
        title,
        body: message,
        image: image || BRAND_IMAGE_URL,
        data: { type: 'order_offer_unlocked', offerId: offer.id, couponCode: offer.couponCode, stage: String(offer.orderStage) },
    });
    if (sent?.successCount > 0) {
        await prisma.foodOfferUnlock.update({
            where: { offerId_userId: { offerId: offer.id, userId } },
            data: { notifiedAt: new Date() },
        });
    }
}

/**
 * GET /food/user/order-rewards: every reward this customer has unlocked, with
 * its state, and the one to show as a popup (usable and not seen yet).
 */
export async function listOrderRewards(userId) {
    if (!isId(userId)) throw new ValidationError('Please sign in');
    const now = new Date();
    const [unlocks, usages] = await Promise.all([
        prisma.foodOfferUnlock.findMany({
            where: { userId: String(userId) },
            include: { offer: true, ...UNLOCK_ORDER },
            orderBy: { unlockedAt: 'desc' },
        }),
        prisma.foodOfferUsage.findMany({ where: { userId: String(userId), count: { gt: 0 } }, select: { offerId: true } }),
    ]);
    const used = new Set(usages.map((u) => u.offerId));
    const rewards = unlocks.map((unlock) => {
        const { offer } = unlock;
        const verdict = unlockVerdict(offer, unlock, now);
        const soldOut = Number(offer.usageLimit) > 0 && offer.usedCount >= offer.usageLimit;
        const state = used.has(offer.id) ? 'redeemed'
            : verdict.code === 'expired' ? 'expired'
                : !verdict.ok || soldOut ? 'unavailable' : 'available';
        return {
            id: unlock.id,
            offerId: offer.id,
            stage: unlock.stage,
            state,
            reason: state === 'unavailable' ? verdict.message || 'This offer has been fully used' : '',
            ...unlockText(offer),
            couponCode: offer.couponCode,
            headline: describeDiscount(offer),
            conditions: describeConditions(offer),
            image: imageUrl(offer.unlockImage),
            unlockedAt: unlock.unlockedAt,
            expiresAt: unlock.expiresAt,
            seen: Boolean(unlock.seenAt),
        };
    });
    return { rewards, popup: rewards.find((r) => r.state === 'available' && !r.seen) || null };
}

/** The popup was shown; it does not come back, on any of the customer's phones. */
export async function markOrderRewardSeen(userId, id) {
    if (!isId(userId) || !isId(id)) throw new ValidationError('Invalid reward');
    const { count } = await prisma.foodOfferUnlock.updateMany({
        where: { id: String(id), userId: String(userId), seenAt: null },
        data: { seenAt: new Date() },
    });
    return { seen: true, changed: count > 0 };
}

/** For the offers list: the unlocked, usable ones, as offer id -> expiry. */
export async function usableStageOffers(userId) {
    if (!isId(userId)) return new Map();
    const { rewards } = await listOrderRewards(userId);
    return new Map(rewards.filter((r) => r.state === 'available').map((r) => [r.offerId, r.expiresAt]));
}
