import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { findRestaurantByPhone } from '../../../../core/auth/onboardingGate.js';
import { validateCreateOrderDto } from '../validators/order.validator.js';
import { createOrder, expireStalePendingPaymentOrders, markOrderDeliveredAdmin } from './order.service.js';
import { paidParts } from './order-refund.service.js';
import { requestDeliveryWithdrawal, getDeliveryPartnerWalletEnhanced } from '../../delivery/services/deliveryFinance.service.js';
import { updateDeliveryWithdrawalStatus } from '../../admin/services/adminWithdrawal.service.js';
import { getRestaurantBalances, getRiderBalances, payoutEntity } from '../../admin/services/adminBalanceSheet.service.js';
import { generateWeeklyStatements, approveStatement, markStatementPaid } from '../../admin/services/payoutStatement.service.js';
import { istWeekStart } from '../../shared/incentiveRules.js';
import { restaurantsNearPoint } from '../../shared/restaurantQuery.util.js';
import { attachOutletTimingsToRestaurants } from '../../restaurant/services/outletTimings.service.js';

/** What went wrong, or could have, around go-live: each as it would really happen. */
const HERE = testPatch(28);
const created = { zones: [], restaurants: [], users: [], foods: [], partners: [] };
let tag;
let zoneId;
let kitchen;
let userId;

const restaurant = async (data = {}) => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: uniqueTag('LaunchK'), ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId,
            latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true, ...data,
        },
    });
    created.restaurants.push(r.id);
    const f = await prisma.foodItem.create({ data: { restaurantId: r.id, name: `${tag} Dal`, price: 120, approvalStatus: 'approved', isAvailable: true } });
    created.foods.push(f.id);
    return { ...r, foodId: f.id };
};
const rider = async (data = {}) => {
    const r = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved', upiId: 'r@upi', ...data } });
    created.partners.push(r.id);
    return r;
};
const place = (k, over = {}) => createOrder(userId, {
    restaurantId: k.id,
    items: [{ itemId: k.foodId, quantity: over.quantity || 1 }],
    address: { label: 'Home', fullName: 'C', street: '1 St', city: 'X', state: 'AP', zipCode: '523333', phone: uniquePhone('5'), latitude: HERE.lat + 0.004, longitude: HERE.lng, ...over.address },
    paymentMethod: 'cash',
});
/** A delivered order with its ledger row, as the payout screens read them. */
const delivered = async ({ restaurantId = kitchen.id, riderId = null, share = 0, riderShare = 0, at, method = 'razorpay', amountDue = 0 }) => {
    const o = await prisma.foodOrder.create({
        data: {
            userId, restaurantId, order_id: uniqueTag('LE'), addrStreet: '1 St', addrCity: 'X', addrState: 'AP', subtotal: 100, total: 100, orderStatus: 'delivered', paymentMethod: method,
            paymentStatus: 'paid', dispatchDeliveryPartnerId: riderId, riderEarning: riderShare, createdAt: at, deliveredAt: at,
        },
    });
    await prisma.foodTransaction.create({
        data: { orderId: o.id, userId, restaurantId, deliveryPartnerId: riderId, paymentMethod: method, amountDue, status: 'captured', subtotal: 100, total: 100, totalCustomerPaid: 100, platformNetProfit: 0, commissionAmount: 0, restaurantShare: share, riderShare, createdAt: at },
    });
    return o;
};
const WEEK = istWeekStart(new Date(Date.now() - 21 * 86400000));
const inWeek = (h) => new Date(WEEK.getTime() + h * 3600000);
const period = { from: WEEK, to: new Date(WEEK.getTime() + 7 * 86400000 - 1) };

test.before(async () => {
    tag = uniqueTag('Launch');
    const z = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    created.zones.push(z.id);
    zoneId = z.id;
    const u = await prisma.foodUser.create({ data: { name: `${tag} U`, phone: uniquePhone('5') } });
    created.users.push(u.id);
    userId = u.id;
    kitchen = await restaurant();
});

test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: { in: created.restaurants } }, select: { id: true } })).map((o) => o.id);
    const payees = [...created.restaurants, ...created.partners];
    await prisma.foodPayoutStatement.deleteMany({ where: { entityId: { in: payees } } });
    await prisma.settlement.deleteMany({ where: { entityId: { in: payees } } });
    await prisma.foodRestaurantWithdrawal.deleteMany({ where: { restaurantId: { in: created.restaurants } } });
    await prisma.foodDeliveryWithdrawal.deleteMany({ where: { deliveryPartnerId: { in: created.partners } } });
    await prisma.transaction.deleteMany({ where: { entityId: { in: payees } } });
    await prisma.wallet.deleteMany({ where: { entityId: { in: [...payees, ...created.users] } } });
    await prisma.orderDispatchOffer.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [...payees, ...created.users] } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.partners } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.userAddress.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.$disconnect();
});

test('Place order tapped twice at once makes one order; a different cart is its own order', async () => {
    process.env.ORDER_DUPLICATE_WINDOW_SECONDS = '30';
    try {
        const [a, b] = await Promise.all([place(kitchen), place(kitchen)]);
        const idOf = (r) => String(r.order._id || r.order.id);
        assert.equal(idOf(a), idOf(b));
        assert.equal(idOf(await place(kitchen)), idOf(a), 'and a retry a moment later');
        assert.notEqual(idOf(await place(kitchen, { quantity: 2 })), idOf(a));

        await prisma.foodOrder.update({ where: { id: idOf(a) }, data: { orderStatus: 'cancelled_by_user' } });
        assert.notEqual(idOf(await place(kitchen)), idOf(a), 'ordering again after cancelling works');
    } finally {
        process.env.ORDER_DUPLICATE_WINDOW_SECONDS = '0';
    }
});

test('no order without a map pin, in a switched-off zone, or with an expired licence; nor are they listed', async () => {
    await assert.rejects(() => place(kitchen, { address: { latitude: undefined, longitude: undefined } }), /on the map/);
    // Its own saved pin is used when the app sends the address without one; a flat pin is kept.
    await prisma.userAddress.create({ data: { userId, label: 'Home', street: '9 Saved Rd', city: 'X', state: 'AP', latitude: HERE.lat + 0.01, longitude: HERE.lng } });
    const viaSaved = await place(kitchen, { address: { street: '9 saved rd', latitude: undefined, longitude: undefined } });
    const row = await prisma.foodOrder.findUnique({ where: { id: String(viaSaved.order._id || viaSaved.order.id) } });
    assert.ok(Math.abs(row.addrLat - (HERE.lat + 0.01)) < 1e-6);
    const dto = validateCreateOrderDto({
        items: [{ itemId: kitchen.foodId, name: 'Dal', price: 120, quantity: 1 }], restaurantId: kitchen.id, paymentMethod: 'cash',
        pricing: { subtotal: 120, total: 120 }, address: { street: '1', city: 'X', state: 'AP', latitude: 15.5, longitude: 79.1 },
    });
    assert.equal(dto.address.latitude, 15.5);

    const expired = await restaurant({ fssaiExpiry: new Date(Date.now() - 5 * 86400000) });
    await assert.rejects(() => place(expired), /licen|FSSAI|not taking orders|unavailable/i);

    const off = await prisma.foodZone.create({ data: { name: `${tag} Off`, coordinates: HERE.ring, isActive: false } });
    created.zones.push(off.id);
    const inOff = await restaurant({ zoneId: off.id });
    await assert.rejects(() => place(inOff), /not delivering from this area/);

    const near = new Set((await restaurantsNearPoint(HERE.lat, HERE.lng, 5)).map((r) => r.id));
    assert.ok(near.has(kitchen.id));
    assert.ok(!near.has(expired.id) && !near.has(inOff.id));
});

test('a restaurant with no saved timings shows its own hours, as checkout uses', async () => {
    const [own] = await attachOutletTimingsToRestaurants([{ id: kitchen.id, openingTime: '17:00', closingTime: '23:30', openDays: ['Monday'] }]);
    assert.equal(own.outletTimings.Monday.openingTime, '17:00');
    assert.equal(own.outletTimings.Tuesday.isOpen, false);
    const [none] = await attachOutletTimingsToRestaurants([{ id: kitchen.id }]);
    assert.equal(none.outletTimings.Monday.openingTime, '09:00');
});

test('one phone on several restaurants logs in to the live one it owns', async () => {
    const phone = uniquePhone('9');
    await restaurant({ ownerPhone: phone, status: 'rejected' });
    await restaurant({ primaryContactNumber: phone });
    const mine = await restaurant({ ownerPhone: `+91${phone}` });
    assert.equal((await findRestaurantByPhone(phone)).id, mine.id);
});

test('a paid order cut off before it was confirmed is finished by the sweep', async () => {
    const o = await prisma.foodOrder.create({
        data: { userId, restaurantId: kitchen.id, order_id: uniqueTag('LE'), addrStreet: '1 St', addrCity: 'X', addrState: 'AP', subtotal: 100, total: 100, paymentMethod: 'razorpay', paymentStatus: 'paid', orderStatus: 'pending_payment' },
    });
    await prisma.$executeRaw`UPDATE "food_orders" SET "updatedAt" = now() - interval '5 minutes' WHERE "id" = ${o.id}`;
    await expireStalePendingPaymentOrders({ force: true });
    assert.equal((await prisma.foodOrder.findUnique({ where: { id: o.id } })).orderStatus, 'created');
});

test('admin marks delivered while a rider only had the offer: not that rider\'s delivery', async () => {
    const r = await rider();
    const o = await prisma.foodOrder.create({
        data: {
            userId, restaurantId: kitchen.id, order_id: uniqueTag('LE'), addrStreet: '1 St', addrCity: 'X', addrState: 'AP', subtotal: 100, total: 100, paymentMethod: 'cash', paymentStatus: 'cod_pending',
            orderStatus: 'preparing', dispatchStatus: 'assigned', dispatchDeliveryPartnerId: r.id, dispatchAssignedAt: new Date(),
        },
    });
    await markOrderDeliveredAdmin(o.id, null);
    const after = await prisma.foodOrder.findUnique({ where: { id: o.id } });
    assert.equal(after.orderStatus, 'delivered');
    assert.equal(after.dispatchDeliveryPartnerId, null);
});

test('a COD order paid by QR at the door can be refunded to the wallet', () => {
    assert.deepEqual(paidParts({ paymentMethod: 'razorpay_qr', paymentStatus: 'paid', total: 250 }), { wallet: 0, online: 0, cash: 25000 });
    assert.equal(paidParts({ paymentMethod: 'razorpay_qr', paymentStatus: 'pending_qr', total: 250 }).cash, 0);
});

test('a rider tapping Withdraw twice gets one request', async () => {
    const r = await rider();
    await delivered({ riderId: r.id, riderShare: 1000, at: inWeek(10) });
    const results = await Promise.allSettled([1, 2].map(() => requestDeliveryWithdrawal(r.id, { amount: 1000, paymentMethod: 'upi' })));
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(await prisma.foodDeliveryWithdrawal.count({ where: { deliveryPartnerId: r.id } }), 1);
});

test('a withdrawn rider earning is not paid again; a rejected request leaves nothing behind', async () => {
    const r = await rider();
    await delivered({ riderId: r.id, riderShare: 1000, at: inWeek(20) });
    // Paid at the door by QR: that money was never in the rider's hand.
    await delivered({ riderId: r.id, riderShare: 200, at: inWeek(21), method: 'razorpay_qr', amountDue: 500 });
    const row = async () => (await getRiderBalances(period)).rows.find((x) => x.entityId === r.id);
    assert.equal((await row()).payable, 1200);

    const w = await requestDeliveryWithdrawal(r.id, { amount: 1000, paymentMethod: 'upi' });
    assert.equal((await row()).payable, 200, 'asked for already');
    await updateDeliveryWithdrawalStatus(w.id, { status: 'rejected' });
    assert.equal((await row()).payable, 1200);

    await payoutEntity('rider', r.id, period);
    assert.equal((await getDeliveryPartnerWalletEnhanced(r.id)).pocketBalance, 0, 'nothing left to withdraw');
});

test('a restaurant that withdrew is paid only the rest by the weekly statement', async () => {
    const k = await restaurant();
    await delivered({ restaurantId: k.id, share: 600, at: inWeek(5) });
    await delivered({ restaurantId: k.id, share: 400, at: inWeek(30) });
    const withdraw = (amount) => prisma.foodRestaurantWithdrawal.create({ data: { restaurantId: k.id, amount, status: 'approved' } });
    await withdraw(700);
    const statement = async () => prisma.foodPayoutStatement.findFirst({ where: { entityId: k.id } });

    await generateWeeklyStatements({ entityType: 'restaurant', weekStart: WEEK });
    let st = await statement();
    assert.equal(Number(st.earnings), 1000);
    assert.equal(Number(st.net), 300);

    // Withdrawn after approval: the old figure can no longer be paid.
    await approveStatement(st.id, null);
    const late = await withdraw(100);
    await assert.rejects(() => markStatementPaid(st.id, {}), /withdrawal after the statement was approved/);
    await prisma.foodRestaurantWithdrawal.update({ where: { id: late.id }, data: { status: 'rejected' } });

    await markStatementPaid(st.id, { payoutRef: 'x' });
    const paid = await prisma.settlement.findMany({ where: { entityId: k.id } });
    assert.deepEqual(paid.map((s) => Number(s.amount)), [300]);
    assert.equal((await getRestaurantBalances(period)).rows.find((x) => x.entityId === k.id), undefined);

    // The withdrawal is used up: next week's earnings are owed in full.
    const next = { from: new Date(WEEK.getTime() + 7 * 86400000), to: new Date(WEEK.getTime() + 14 * 86400000 - 1) };
    await delivered({ restaurantId: k.id, share: 500, at: inWeek(7 * 24 + 5) });
    assert.equal((await getRestaurantBalances(next)).rows.find((x) => x.entityId === k.id).payable, 500);
});
