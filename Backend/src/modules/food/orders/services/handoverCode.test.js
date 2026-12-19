import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { toOrder } from '../order.mapper.js';
import { buildDeliverySocketPayload, sanitizeOrderForDeliveryPartner, toRestaurantView } from './order.helpers.js';
import { buildIncomingOrderPushData } from './order-dispatch.service.js';
import {
    completeDelivery, confirmPickupDelivery, confirmReachedPickupDelivery, createOrder, getDropOtpUser, getOrderById, listOrdersAdmin,
    listOrdersRestaurant, listOrdersUser, rejectOrderDelivery, resyncState, updateOrderInstructions, verifyDropOtpDelivery,
} from './order.service.js';

/** The handover code: made with the order, seen by admin at once and by nobody else until pickup. */
const HERE = testPatch(53);
let tag; let zone; let kitchen; let food; let user; let rider; let orderId;

test.before(async () => {
    tag = uniqueTag('Code');
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    user = await prisma.foodUser.create({ data: { name: `${tag} U`, phone: uniquePhone('5') } });
    kitchen = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} K`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId: zone.id,
            latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    food = await prisma.foodItem.create({ data: { restaurantId: kitchen.id, name: `${tag} Dal`, price: 120, approvalStatus: 'approved', isAvailable: true } });
    rider = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} R`, phone: uniquePhone('8'), status: 'approved' } });
});

test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: kitchen.id }, select: { id: true } })).map((o) => o.id);
    await prisma.orderDispatchOffer.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [kitchen.id, rider.id, user.id] } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: rider.id } });
    await prisma.foodItem.deleteMany({ where: { id: food.id } });
    await prisma.userAddress.deleteMany({ where: { userId: user.id } });
    await prisma.foodUser.deleteMany({ where: { id: user.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: kitchen.id } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await prisma.$disconnect();
});

const rowOf = () => prisma.foodOrder.findUnique({ where: { id: orderId } });
const hides = (value, code, who) => {
    const text = JSON.stringify(value);
    assert.ok(!/"(deliveryOtp|handoverOtp)"/.test(text), `${who} must not get the code field`);
    assert.ok(!text.includes(`"${code}"`), `${who} must not get the code`);
};

test('a new order has its code: admin sees it, customer, restaurant and rider do not', async () => {
    const placed = await createOrder(user.id, {
        restaurantId: kitchen.id,
        items: [{ itemId: food.id, quantity: 1 }],
        address: { label: 'Home', fullName: 'C', street: '1 St', city: 'X', state: 'AP', zipCode: '523333', phone: uniquePhone('5'), latitude: HERE.lat + 0.004, longitude: HERE.lng },
        paymentMethod: 'cash',
    });
    orderId = String(placed.order._id || placed.order.id);
    const row = await rowOf();
    const code = row.deliveryOtp;
    assert.match(code, /^\d{4}$/);
    assert.equal(row.dropOtpRequired, false);

    assert.equal((await getOrderById(orderId, { admin: true })).deliveryOtp, code);
    const listed = (await listOrdersAdmin({ search: row.order_id, limit: 5 })).orders.find((o) => o.orderId === row.order_id);
    assert.equal(listed?.deliveryOtp, code);

    hides(placed, code, 'the place-order reply');
    hides(await getOrderById(orderId, { userId: user.id }), code, 'the customer order');
    hides(await listOrdersUser(user.id, {}), code, 'the customer order list');
    hides(await resyncState(user.id, 'USER'), code, 'the customer live state');
    hides(await updateOrderInstructions(orderId, user.id, 'Ring once'), code, 'the instructions reply');
    hides(await getOrderById(orderId, { restaurantId: kitchen.id }), code, 'the restaurant order');
    hides(await listOrdersRestaurant(kitchen.id, {}), code, 'the restaurant order list');
    const full = toOrder(await prisma.foodOrder.findUnique({ where: { id: orderId }, include: { items: true, restaurant: true, user: true } }));
    hides(toRestaurantView(full), code, 'the restaurant new-order alert');
    hides(sanitizeOrderForDeliveryPartner(full), code, 'the rider');
    await assert.rejects(getDropOtpUser(orderId, user.id), /still at the restaurant/);
});

test('turning an offer down, or saying "at the restaurant" twice, does not give the rider the code', async () => {
    const code = (await rowOf()).deliveryOtp;
    const atShop = { lat: HERE.lat, lng: HERE.lng };
    const trip = { orderStatus: 'confirmed', dispatchStatus: 'accepted', dispatchAcceptedAt: new Date(), dispatchDeliveryPartnerId: rider.id };
    await prisma.foodOrder.update({ where: { id: orderId }, data: trip });
    hides(await confirmReachedPickupDelivery(orderId, rider.id, atShop), code, 'the rider at the restaurant');
    hides(await confirmReachedPickupDelivery(orderId, rider.id, atShop), code, 'the rider saying it twice');
    await prisma.foodOrder.update({ where: { id: orderId }, data: { deliveryStatus: '', deliveryPhase: 'en_route_to_pickup' } });
    hides(await rejectOrderDelivery(orderId, rider.id), code, 'the rider giving the order back');
    await prisma.foodOrder.update({ where: { id: orderId }, data: { dispatchStatus: 'unassigned', dispatchDeliveryPartnerId: null } });
    await prisma.orderDispatchOffer.create({ data: { orderId, partnerId: rider.id, action: 'offered' } });
    hides(await rejectOrderDelivery(orderId, rider.id), code, 'the rider declining an offer');
    hides(await rejectOrderDelivery(orderId, rider.id), code, 'the rider declining again');
});

test('the offer says what cash is left to collect after the wallet part', () => {
    const order = { pricing: { total: 500 }, payment: { method: 'cash', status: 'pending' }, walletAmount: 200 };
    const payload = buildDeliverySocketPayload(order, null);
    assert.equal(payload.total, 500);
    assert.equal(payload.cashToCollect, 300);
    assert.equal(buildIncomingOrderPushData(order, payload, new Date()).cashToCollect, '300');
    assert.equal(buildDeliverySocketPayload({ ...order, payment: { method: 'razorpay', status: 'paid' } }, null).cashToCollect, 0);
});

test('pickup shows the customer the same code, and the rider cannot finish without it', async () => {
    const code = (await rowOf()).deliveryOtp;
    await prisma.foodOrder.update({
        where: { id: orderId },
        data: { orderStatus: 'confirmed', dispatchStatus: 'accepted', dispatchAcceptedAt: new Date(), dispatchDeliveryPartnerId: rider.id },
    });
    hides(await confirmPickupDelivery(orderId, rider.id), code, 'the rider at pickup');
    const row = await rowOf();
    assert.equal(row.deliveryOtp, code, 'the code does not change');
    assert.equal(row.dropOtpRequired, true);
    assert.equal((await getOrderById(orderId, { userId: user.id })).handoverOtp, code);
    assert.equal((await getDropOtpUser(orderId, user.id)).otp, code);
    assert.equal((await resyncState(user.id, 'USER')).activeOrder.handoverOtp, code);
    await assert.rejects(completeDelivery(orderId, rider.id, {}), /OTP is required/);
    await assert.rejects(verifyDropOtpDelivery(orderId, rider.id, code === '1111' ? '2222' : '1111'), /Invalid OTP/);
    await verifyDropOtpDelivery(orderId, rider.id, code);
    assert.equal((await rowOf()).dropOtpVerified, true);
});

test('an order from before this change still gets its code at pickup', async () => {
    await prisma.foodOrder.update({
        where: { id: orderId },
        data: { orderStatus: 'confirmed', deliveryStatus: '', pickedUpAt: null, deliveryOtp: '', dropOtpRequired: false, dropOtpVerified: false },
    });
    await confirmPickupDelivery(orderId, rider.id);
    const row = await rowOf();
    assert.match(row.deliveryOtp, /^\d{4}$/);
    assert.equal(row.dropOtpRequired, true);
});
