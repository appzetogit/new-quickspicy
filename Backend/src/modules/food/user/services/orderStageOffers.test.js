import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { calculateOrderPricing } from '../../orders/services/order-pricing.service.js';
import { createOrder } from '../../orders/services/order.service.js';
import { listPublicOffers } from '../../restaurant/services/restaurant.service.js';
import { createAdminOffer, getAllOffers, updateAdminOffer } from '../../admin/services/adminOffer.service.js';
import { validateCreateOfferDto } from '../../admin/validators/offer.validator.js';
import { listOrderRewards, markOrderRewardSeen, unlockOrderStageOffers, unlockText } from './orderStageOffers.service.js';

/** First, second and third order offers (client CR-2), from delivery to checkout. */
const HERE = testPatch(59);
const tag = uniqueTag('STG').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const DAY = 86400000;
let zone; let otherZone; let restaurant; let dish; let first; let second; let third;
const users = [];
const offerIds = [];
const ADDRESS = {
    label: 'Home', name: 'A', phone: '9811122233', street: '1 Road', city: 'Indore', state: 'MP', zipCode: '452001',
    location: { type: 'Point', coordinates: [HERE.lng + 0.005, HERE.lat] },
};
let n = 0;
const form = (extra) => ({
    couponCode: `${tag}${n += 1}`.slice(-20), discountType: 'percentage', discountValue: 30, customerScope: 'all',
    restaurantScope: 'all', zoneIds: [zone.id], ...extra,
});
const coupon = async (extra) => {
    const body = form(extra);
    await createAdminOffer(validateCreateOfferDto(body));
    const row = await prisma.foodOffer.findUnique({ where: { couponCode: body.couponCode } });
    offerIds.push(row.id);
    return { ...row, body };
};
const customer = async () => {
    const u = await prisma.foodUser.create({ data: { name: `${tag} C`, phone: uniquePhone('7') } });
    users.push(u.id);
    return u;
};
let seq = 0;
const order = (userId, orderStatus = 'delivered', extra = {}) => prisma.foodOrder.create({
    data: {
        userId, restaurantId: restaurant.id, zoneId: zone.id, orderStatus, paymentMethod: 'cash', paymentStatus: 'paid',
        addrStreet: '1 Road', addrCity: 'Indore', addrState: 'MP',
        subtotal: 200, total: 200, deliveredAt: orderStatus === 'delivered' ? new Date(Date.now() - 1000000 + (seq += 1000)) : null, ...extra,
    },
});
const quote = async (userId, code) => (await calculateOrderPricing(userId, {
    restaurantId: restaurant.id, items: [{ itemId: dish.id, name: dish.name, price: 200, quantity: 1 }], couponCodes: [code], deliveryAddress: ADDRESS,
})).pricing;
const stagesOf = async (userId) => (await prisma.foodOfferUnlock.findMany({ where: { userId, offerId: { in: offerIds } }, orderBy: { stage: 'asc' } })).map((u) => u.stage);

test.before(async () => {
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    otherZone = await prisma.foodZone.create({ data: { name: `${tag} Far`, coordinates: testPatch(60).ring, isActive: true } });
    restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    dish = await prisma.foodItem.create({ data: { restaurantId: restaurant.id, name: 'Biryani', price: 200, approvalStatus: 'approved', isAvailable: true } });
    first = await coupon({ orderStage: 1 });
    second = await coupon({ orderStage: 2, unlockValidDays: 10 });
    third = await coupon({ orderStage: 3 });
});

test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: restaurant.id }, select: { id: true } })).map((o) => o.id);
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [...users, restaurant.id] } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodOffer.deleteMany({ where: { id: { in: offerIds } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: { in: users } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: [zone.id, otherZone.id] } } });
    await prisma.$disconnect();
});

test('the journey: first order, then second, then third, then it ends', async () => {
    const u = await customer();
    assert.equal((await quote(u.id, first.couponCode)).discount, 60);
    assert.match((await quote(u.id, second.couponCode)).couponErrors[0].message, /after your first order is delivered/);

    const one = await order(u.id);
    assert.equal((await quote(u.id, first.couponCode)).discount, 0, 'first order is over');
    assert.deepEqual(await unlockOrderStageOffers(one.id), [second.id]);
    assert.deepEqual(await unlockOrderStageOffers(one.id), [], 'the same delivery twice gives one offer');
    assert.equal(await prisma.foodNotification.count({ where: { ownerId: u.id } }), 1, 'and one message');
    assert.equal((await quote(u.id, second.couponCode)).discount, 60);
    assert.match((await quote(u.id, third.couponCode)).couponErrors[0].message, /after your second order is delivered/);

    await unlockOrderStageOffers((await order(u.id)).id);
    assert.deepEqual(await stagesOf(u.id), [2, 3]);
    await unlockOrderStageOffers((await order(u.id)).id);
    await unlockOrderStageOffers((await order(u.id)).id);
    assert.deepEqual(await stagesOf(u.id), [2, 3], 'nothing after the third');
});

test('cancelled and unfinished orders do not unlock, and do not use up the first-order offer', async () => {
    const u = await customer();
    const cancelled = await order(u.id, 'cancelled_by_user');
    const going = await order(u.id, 'picked_up');
    for (const o of [cancelled, going]) assert.deepEqual(await unlockOrderStageOffers(o.id), []);
    await prisma.foodOrder.delete({ where: { id: going.id } });
    assert.equal((await quote(u.id, first.couponCode)).discount, 60);
    assert.deepEqual(await unlockOrderStageOffers((await order(u.id)).id), [second.id], 'the first DELIVERED one counts');
});

test('two orders delivered together, handled in the wrong order, give both offers', async () => {
    const u = await customer();
    const [a, b] = [await order(u.id), await order(u.id)];
    await Promise.all([unlockOrderStageOffers(b.id), unlockOrderStageOffers(a.id)]);
    assert.deepEqual(await stagesOf(u.id), [2, 3]);
});

test('refunds follow the coupon setting', async () => {
    const u = await customer();
    const one = await order(u.id);
    await unlockOrderStageOffers(one.id);
    await prisma.foodOrder.update({ where: { id: one.id }, data: { refundStatus: 'processed', refundAmount: 200 } });
    assert.match((await quote(u.id, second.couponCode)).couponErrors[0].message, /refunded/);
    assert.equal((await listOrderRewards(u.id)).rewards[0].state, 'unavailable');
    await prisma.foodOffer.update({ where: { id: second.id }, data: { countRefundedOrders: true } });
    try {
        assert.equal((await quote(u.id, second.couponCode)).discount, 60);
    } finally {
        await prisma.foodOffer.update({ where: { id: second.id }, data: { countRefundedOrders: false } });
    }
});

test('what the app shows: popup once, expiry, used, and only to whoever unlocked it', async () => {
    const [u, stranger] = [await customer(), await customer()];
    await unlockOrderStageOffers((await order(u.id)).id);
    const { popup, rewards } = await listOrderRewards(u.id);
    assert.equal(popup.couponCode, second.couponCode);
    assert.equal(Math.round((popup.expiresAt - popup.unlockedAt) / DAY), 10);
    assert.match(popup.message, new RegExp(`Thank you for ordering with Quick Spicy! Enjoy 30% OFF .* ${second.couponCode}`));
    await assert.doesNotReject(markOrderRewardSeen(stranger.id, popup.id));
    assert.ok((await listOrderRewards(u.id)).popup, 'someone else cannot dismiss it');
    await markOrderRewardSeen(u.id, popup.id);
    assert.equal((await listOrderRewards(u.id)).popup, null);

    const codes = async (userId) => (await listPublicOffers({ restaurantId: restaurant.id, userId })).allOffers.map((o) => o.couponCode).filter((c) => c.startsWith(tag.slice(0, 6)));
    assert.deepEqual(await codes(u.id), [second.couponCode]);
    assert.deepEqual(await codes(stranger.id), [first.couponCode]);
    assert.deepEqual(await codes(undefined), [first.couponCode]);

    await prisma.foodOfferUnlock.update({ where: { id: rewards[0].id }, data: { expiresAt: new Date(Date.now() - DAY) } });
    assert.equal((await listOrderRewards(u.id)).rewards[0].state, 'expired');
    assert.equal((await quote(u.id, second.couponCode)).couponErrors[0].code, 'expired');
});

test('used once, on an order, and then shown as used', async () => {
    const u = await customer();
    await unlockOrderStageOffers((await order(u.id)).id);
    const p = await quote(u.id, second.couponCode);
    const place = () => createOrder(u.id, {
        restaurantId: restaurant.id, items: [{ itemId: dish.id, name: dish.name, price: 200, quantity: 1 }],
        address: ADDRESS, deliveryAddress: ADDRESS, paymentMethod: 'cash', customerName: 'A', customerPhone: '9811122233',
        pricing: { subtotal: 200, total: p.total, couponCodes: [second.couponCode] },
    });
    await place();
    assert.equal((await listOrderRewards(u.id)).rewards[0].state, 'redeemed');
    assert.equal((await quote(u.id, second.couponCode)).couponErrors[0].code, 'used-up');
});

test('switching it off stops new unlocks but keeps earned ones; another zone gets none', async () => {
    const [u, late] = [await customer(), await customer()];
    await unlockOrderStageOffers((await order(u.id)).id);
    await prisma.foodOffer.update({ where: { id: second.id }, data: { status: 'inactive' } });
    try {
        assert.deepEqual(await unlockOrderStageOffers((await order(late.id)).id), []);
        assert.equal((await quote(u.id, second.couponCode)).discount, 60);
        assert.equal((await quote(late.id, second.couponCode)).discount, 0);
    } finally {
        await prisma.foodOffer.update({ where: { id: second.id }, data: { status: 'active' } });
    }
    const far = await coupon({ orderStage: 2, zoneIds: [otherZone.id] });
    const v = await customer();
    assert.deepEqual(await unlockOrderStageOffers((await order(v.id)).id), [second.id]);
    assert.ok(!(await stagesOf(v.id)).includes(far.id));
});

test('the form: one use each, the message always names the code, an older page keeps the stage', async () => {
    const saved = await prisma.foodOffer.findUnique({ where: { id: second.id } });
    assert.deepEqual([saved.perUserLimit, saved.customerScope, saved.orderStage], [1, 'all', 2]);
    assert.throws(() => validateCreateOfferDto(form({ orderStage: 4 })), /first, second or third/);
    assert.throws(() => validateCreateOfferDto(form({ orderStage: 2, unlockImage: 'javascript:1' })), /uploaded picture/);
    assert.equal(unlockText({ ...saved, unlockMessage: 'See you soon' }).message, `See you soon Use code ${saved.couponCode}.`);
    await updateAdminOffer(second.id, validateCreateOfferDto({ ...second.body, orderStage: undefined }));
    assert.equal((await prisma.foodOffer.findUnique({ where: { id: second.id } })).orderStage, 2);
    const listed = (await getAllOffers()).offers.find((o) => o.offerId === second.id);
    assert.equal(listed.orderStage, 2);
    assert.ok(listed.unlockedCount > 0);
});
