import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { getDeliveryEarnings } from '../../admin/services/adminDeliveryEarnings.service.js';
import { resolveSubmenuFromRequest } from '../../../../constants/adminPermissionCatalog.js';
import { updateDeliveryAvailability } from './delivery.service.js';
import { cleanupOldRoutes, getOrderRoute, recordRoutePoint, routeDistances } from './riderRoute.service.js';

/** The road a rider really took with an order (client ADM-09). */
const M = 1 / 111195; // one metre of latitude
const LAT = 15.5, LNG = 79.1;
const T0 = new Date('2026-12-30T12:00:00Z');
const made = { orders: [], riders: [] };
let tag, restaurantId, userId;

const rider = async () => {
    const r = await prisma.foodDeliveryPartner.create({
        data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved', availabilityStatus: 'online' },
    });
    made.riders.push(r.id);
    return r.id;
};
const order = async (riderId, data = {}) => {
    const o = await prisma.foodOrder.create({
        data: {
            order_id: uniqueTag('O').slice(0, 30), restaurantId, userId, addrStreet: '1', addrCity: 'C', addrState: 'S',
            addrLat: LAT, addrLng: LNG, subtotal: 100, total: 100, paymentMethod: 'cash', orderStatus: 'picked_up', distanceKm: 3.4,
            dispatchDeliveryPartnerId: riderId, dispatchStatus: 'accepted', dispatchAcceptedAt: T0, ...data,
        },
    });
    made.orders.push(o.id);
    return o.id;
};
/** The rider `metres` up the road, `s` seconds in. */
const at = (orderIds, riderId, metres, s, accuracy = 10) =>
    recordRoutePoint({ orderIds, riderId, lat: LAT + metres * M, lng: LNG, accuracy, at: new Date(T0.getTime() + s * 1000) });

test.before(async () => {
    tag = uniqueTag('Route');
    restaurantId = (await prisma.foodRestaurant.create({
        data: { restaurantName: tag, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', latitude: LAT, longitude: LNG },
    })).id;
    userId = (await prisma.foodUser.create({ data: { name: tag, phone: uniquePhone('5') } })).id;
});
test.after(async () => {
    await prisma.foodOrder.deleteMany({ where: { id: { in: made.orders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: made.riders } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurantId } });
    await prisma.foodUser.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
});

test('there and back counts both ways, split at the pickup', async () => {
    const r = await rider();
    const o = await order(r, { pickedUpAt: new Date(T0.getTime() + 150_000) });
    for (const [metres, s] of [[0, 0], [400, 60], [800, 120], [400, 180], [0, 240]]) await at([o], r, metres, s);
    const d = (await routeDistances([o])).get(o);
    assert.deepEqual(d, { points: 5, km: 1.6, toRestaurantKm: 0.8, toCustomerKm: 0.8, gapKm: 0 });
});

test('a phone lying still adds nothing, and an impossible jump is dropped', async () => {
    const r = await rider();
    const o = await order(r);
    await at([o], r, 0, 0);
    for (let i = 1; i <= 20; i += 1) await at([o], r, i % 2 ? 20 : -5, i * 10);
    await at([o], r, 45, 205, 50); // moved less than the phone's own error
    await at([o], r, 9000, 210);
    assert.equal(await prisma.foodOrderRoutePoint.count({ where: { orderId: o } }), 1);
});

test('two orders on one bike get the same road; another rider\'s points do not count', async () => {
    const [r, other] = [await rider(), await rider()];
    const [a, b] = [await order(r), await order(r)];
    await at([a], other, 5000, 0);
    await at([a], other, 5300, 30);
    await at([a, b], r, 0, 60);
    await at([a, b], r, 300, 100);
    const d = await routeDistances([a, b]);
    assert.deepEqual([d.get(a).km, d.get(b).km], [0.3, 0.3]);
});

test('the heartbeat only fills in where live tracking has gone quiet', async () => {
    const r = await rider();
    const o = await order(r);
    const beat = (metres, s) => at([o], r, metres, s, null);
    await at([o], r, 0, 0);
    assert.equal(await beat(150, 10), 0, 'live tracking was heard 10 s ago');
    assert.equal(await beat(60, 60), 0, 'too small a move to trust');
    assert.equal(await beat(700, 60), 1);
    assert.deepEqual((await routeDistances([o])).get(o).gapKm, 0.7);
});

test('the rider app\'s own heartbeat records it, and nothing after handover', async () => {
    const r = await rider();
    const o = await order(r);
    await updateDeliveryAvailability(r, { status: 'online', latitude: LAT, longitude: LNG });
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(await prisma.foodOrderRoutePoint.count({ where: { orderId: o } }), 1);
    await prisma.foodOrder.update({ where: { id: o }, data: { orderStatus: 'delivered' } });
    await prisma.foodOrderRoutePoint.deleteMany({ where: { orderId: o } });
    await updateDeliveryAvailability(r, { status: 'online', latitude: LAT + 0.05, longitude: LNG });
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(await prisma.foodOrderRoutePoint.count({ where: { orderId: o } }), 0);
});

test('the earnings page: the distance, or null for an order from before', async () => {
    const r = await rider();
    const [o, old] = [await order(r), await order(r)];
    await at([o], r, 0, 0);
    await at([o], r, 1000, 120);
    const { earnings } = await getDeliveryEarnings({ deliveryPartnerId: r });
    const row = (id) => { const e = earnings.find((x) => x.transactionId === id); return [e.travelledKm, e.hasRoute, e.deliveryKm]; };
    assert.deepEqual(row(o), [1, true, 3.4]);
    assert.deepEqual(row(old), [null, false, 3.4]);

    const route = await getOrderRoute(o);
    assert.equal(route.points.length, 2);
    assert.equal(route.travelledKm, 1);
    assert.deepEqual(route.customer, { lat: LAT, lng: LNG });
    await assert.rejects(getOrderRoute('nope'), /not found/i);
    assert.equal(
        resolveSubmenuFromRequest('GET', `/delivery/earnings/${o}/route`)?.key,
        resolveSubmenuFromRequest('GET', '/delivery/earnings')?.key,
        'the same tick box as the page',
    );
});

test('old points go, their distance stays', async () => {
    const r = await rider();
    const o = await order(r);
    await at([o], r, 0, 0);
    await at([o], r, 2000, 200);
    const later = new Date(T0.getTime() + 181 * 86400000);
    assert.ok((await cleanupOldRoutes({ now: later })) >= 2);
    const [row] = (await getDeliveryEarnings({ deliveryPartnerId: r })).earnings;
    assert.deepEqual([row.travelledKm, row.hasRoute], [2, false]);
});
