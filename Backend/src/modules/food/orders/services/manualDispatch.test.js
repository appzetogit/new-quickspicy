import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { createOrder } from './order.service.js';
import { tryAutoAssign, processDispatchTimeout, getDispatchSettings, updateDispatchSettings } from './order-dispatch.service.js';
import {
    assignRiderManually,
    assignRiderToOrders,
    assignExternalRider,
    clearDispatchModeCache,
    listEligibleRiders,
    listManualQueue,
    setZoneDispatchMode,
    withdrawManualAssignment,
} from './manualDispatch.service.js';
import { acceptOrderDelivery, listOrdersAvailableDelivery, rejectOrderDelivery } from './order-delivery.service.js';

/**
 * Manual rider assignment: in a manual zone nothing is offered to riders, an
 * admin assigns a rider from the zone, and a decline or no answer sends the
 * order back to the admin's queue.
 */
const HERE = testPatch(14);
const ELSEWHERE = testPatch(15);
const created = { zones: [], restaurants: [], users: [], foods: [], partners: [], cohorts: [], cities: [] };
let tag;
let zoneId;
let restaurantId;
let foodId;
let userId;
const riders = {};

const address = () => ({
    label: 'Home', fullName: 'Test Customer', street: '1 Test Street', city: 'Indore', state: 'MP',
    zipCode: '452001', phone: uniquePhone('5'), latitude: HERE.lat + 0.005, longitude: HERE.lng,
});

const makeRider = async (key, { at = HERE, online = true } = {}) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: {
            name: `${tag} ${key}`,
            phone: uniquePhone('8'),
            status: 'approved',
            availabilityStatus: online ? 'online' : 'offline',
            lastLat: at.lat + 0.002,
            lastLng: at.lng,
            lastLocationAt: new Date(),
        },
    });
    created.partners.push(r.id);
    riders[key] = r;
    return r;
};

/** A cash order the restaurant has confirmed, then handed to dispatch. */
const confirmedOrder = async () => {
    const { order } = await createOrder(userId, {
        restaurantId,
        items: [{ itemId: foodId, quantity: 1 }],
        address: address(),
        paymentMethod: 'cash',
    });
    const id = order._id || order.id;
    await prisma.foodOrder.update({ where: { id }, data: { orderStatus: 'confirmed' } });
    await tryAutoAssign(id);
    return id;
};

const orderRow = (id) => prisma.foodOrder.findUnique({ where: { id }, include: { dispatchOffers: true } });

test.before(async () => {
    tag = uniqueTag('Dsp');
    const zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    created.zones.push(zone.id);
    zoneId = zone.id;
    const restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    created.restaurants.push(restaurant.id);
    restaurantId = restaurant.id;
    const food = await prisma.foodItem.create({
        data: { restaurantId, name: `${tag} Rice`, price: 150, approvalStatus: 'approved', isAvailable: true },
    });
    created.foods.push(food.id);
    foodId = food.id;
    const user = await prisma.foodUser.create({ data: { name: `${tag} User`, phone: uniquePhone('5') } });
    created.users.push(user.id);
    userId = user.id;

    await makeRider('amit');
    await makeRider('bala');
    await makeRider('chetan', { at: ELSEWHERE });
    await makeRider('dev', { online: false });

    await setZoneDispatchMode(zoneId, 'manual');
});

test.after(async () => {
    await updateDispatchSettings('auto', null);
    const orders = await prisma.foodOrder.findMany({ where: { restaurantId: { in: created.restaurants } }, select: { id: true } });
    const ids = orders.map((o) => o.id);
    await prisma.orderDispatchOffer.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.deliveryOrderEmergencyRequest.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.partners } } });
    await prisma.foodRiderCohort.deleteMany({ where: { id: { in: created.cohorts } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: created.cities } } });
    await prisma.$disconnect();
});

let orderA;

test('a manual zone offers nothing to riders; the order waits for an admin', async () => {
    orderA = await confirmedOrder();
    const row = await orderRow(orderA);
    assert.equal(row.dispatchStatus, 'unassigned');
    assert.equal(row.dispatchOffers.length, 0, 'no rider was offered it');
    assert.ok(row.awaitingManualAt, 'it is in the admin queue');

    const queue = await listManualQueue();
    assert.ok(queue.orders.some((o) => o.id === orderA));
    // Both ends of the trip, so the admin can judge which rider is near.
    const queued = queue.orders.find((o) => o.id === orderA);
    assert.deepEqual(queued.restaurantLocation, { lat: HERE.lat, lng: HERE.lng });
    assert.ok('dropLocation' in queued && 'dropAddress' in queued && 'restaurantAddress' in queued);
});

test('riders can neither see nor grab an unassigned manual order', async () => {
    const list = await listOrdersAvailableDelivery(riders.amit.id, {});
    const ids = (list.docs || list.orders || list.items || list.data || list).map?.((o) => o._id || o.id) || [];
    assert.ok(!ids.includes(orderA), 'not in the available list');
    await assert.rejects(() => acceptOrderDelivery(orderA, riders.amit.id), /assigned by the dispatcher/);
});

test('the picker lists online riders in the zone first and flags the rest', async () => {
    const { riders: list } = await listEligibleRiders(orderA);
    const names = list.map((r) => r.name);
    assert.ok(names.includes(riders.amit.name) && names.includes(riders.bala.name));
    assert.ok(!names.includes(riders.dev.name), 'offline hidden by default');
    const amit = list.find((r) => r.id === riders.amit.id);
    assert.equal(amit.insideZone, true);
    assert.equal(amit.assignable, true);

    const all = await listEligibleRiders(orderA, { includeOffline: true });
    const dev = all.riders.find((r) => r.id === riders.dev.id);
    assert.equal(dev.assignable, false);
    assert.match(dev.notAssignableReason, /Offline/);
});

test('the picker searches by name or phone on the server and pages offline riders', async () => {
    const byName = await listEligibleRiders(orderA, { includeOffline: true, search: riders.dev.name.toUpperCase() });
    assert.deepEqual(byName.riders.map((r) => r.id), [riders.dev.id]);
    const byPhone = await listEligibleRiders(orderA, { search: riders.amit.phone.slice(-6) });
    assert.deepEqual(byPhone.riders.map((r) => r.id), [riders.amit.id]);
    // LIKE wildcards in the search are taken literally.
    assert.equal((await listEligibleRiders(orderA, { includeOffline: true, search: '%' })).riders.length, 0);

    const first = await listEligibleRiders(orderA, { includeOffline: true });
    assert.equal(first.onlineCapped, false);
    assert.deepEqual(first.offline, { page: 1, pageSize: 20, hasMore: false });
    const second = await listEligibleRiders(orderA, { includeOffline: true, offlinePage: 2 });
    assert.ok(!second.riders.some((r) => !r.online), 'nothing past the last page');
    assert.equal((await listEligibleRiders(orderA)).offline, null);
});

test('an offline or out-of-zone rider is refused without an override', async () => {
    await assert.rejects(() => assignRiderManually(orderA, riders.dev.id, null), /Offline/);
    await assert.rejects(() => assignRiderManually(orderA, riders.chetan.id, null), /zone/);
});

test('assign -> rider declines -> back in the queue, marked as declined by them', async () => {
    const res = await assignRiderManually(orderA, riders.amit.id, null);
    assert.equal(res.assignedTo.id, riders.amit.id);
    let row = await orderRow(orderA);
    assert.equal(row.dispatchStatus, 'assigned');
    assert.equal(row.dispatchDeliveryPartnerId, riders.amit.id);

    // Only the assigned rider can take it.
    await assert.rejects(() => acceptOrderDelivery(orderA, riders.bala.id), /not assigned to you/);

    await rejectOrderDelivery(orderA, riders.amit.id);
    await new Promise((r) => setTimeout(r, 300));
    row = await orderRow(orderA);
    assert.equal(row.dispatchStatus, 'unassigned');
    assert.equal(row.dispatchOffers.length, 1, 'still no automatic offers');
    assert.equal(row.dispatchOffers[0].action, 'rejected');

    const queued = (await listManualQueue()).orders.find((o) => o.id === orderA);
    assert.deepEqual(queued.declinedBy.map((d) => d.id), [riders.amit.id]);
});

test('two admins assigning at once: only one wins', async () => {
    const results = await Promise.allSettled([
        assignRiderManually(orderA, riders.bala.id, null),
        assignRiderManually(orderA, riders.amit.id, null),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('the assigned rider accepts; the order leaves the queue', async () => {
    const row = await orderRow(orderA);
    const assignee = row.dispatchDeliveryPartnerId;
    await acceptOrderDelivery(orderA, assignee);
    const after = await orderRow(orderA);
    assert.equal(after.dispatchStatus, 'accepted');
    assert.equal(after.awaitingManualAt, null);
    assert.ok(!(await listManualQueue()).orders.some((o) => o.id === orderA));

    // That rider is now busy and can't be given another order.
    const another = await confirmedOrder();
    await assert.rejects(() => assignRiderManually(another, assignee, null), /another delivery/);

    // At peak time an admin lets riders carry two: the same rider can now be
    // given the second order, accept it, and then has both on their list.
    const before = await getDispatchSettings();
    await updateDispatchSettings(before.dispatchMode, null, { maxActiveOrdersPerRider: 2 });
    try {
        const { riders } = await listEligibleRiders(another);
        const sameRider = riders.find((r) => r.id === assignee);
        assert.equal(sameRider?.activeOrders, 1);
        await assignRiderManually(another, assignee, null);
        await acceptOrderDelivery(another, assignee);
        const { getActiveTripsDelivery } = await import('./order-delivery.service.js');
        const trips = await getActiveTripsDelivery(assignee);
        assert.deepEqual(trips.map((t) => String(t._id || t.id)).sort(), [orderA, another].map(String).sort());

        // A third is refused: two is the limit.
        const third = await confirmedOrder();
        await assert.rejects(() => assignRiderManually(third, assignee, null), /Already carrying 2 orders/);
    } finally {
        await updateDispatchSettings(before.dispatchMode, null, { maxActiveOrdersPerRider: before.maxActiveOrdersPerRider });
    }
});

test('a second order only from the same restaurant and before pickup; several can be given together', async () => {
    const before = await getDispatchSettings();
    const rider = await makeRider('batch');
    const other = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Other`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    created.restaurants.push(other.id);
    const [a, b, elsewhere, c] = [await confirmedOrder(), await confirmedOrder(), await confirmedOrder(), await confirmedOrder()];
    await prisma.foodOrder.update({ where: { id: elsewhere }, data: { restaurantId: other.id } });
    try {
        await updateDispatchSettings(before.dispatchMode, null, { maxActiveOrdersPerRider: 1 });
        await assert.rejects(() => assignRiderToOrders([a, b], rider.id, null), /can carry 1 order at a time/);
        await updateDispatchSettings(before.dispatchMode, null, { maxActiveOrdersPerRider: 2 });
        await assert.rejects(() => assignRiderToOrders([a, elsewhere], rider.id, null), /same restaurant/);
        await assert.rejects(() => assignRiderToOrders([a, b, c], rider.id, null), /can carry 2 orders/);

        const result = await assignRiderToOrders([a, b], rider.id, null);
        assert.deepEqual([result.assigned, result.failed], [[a, b], []]);
        await acceptOrderDelivery(a, rider.id);

        // Another restaurant's order: not in the picker, not by hand, not by accepting.
        const reason = async (orderId) => (await listEligibleRiders(orderId)).riders.find((r) => r.id === rider.id)?.notAssignableReason;
        assert.match(await reason(elsewhere), /another restaurant/);
        await assert.rejects(() => assignRiderManually(elsewhere, rider.id, null), /another restaurant/);
        await prisma.foodOrder.update({ where: { id: elsewhere }, data: { dispatchStatus: 'assigned', dispatchDeliveryPartnerId: rider.id } });
        await assert.rejects(() => acceptOrderDelivery(elsewhere, rider.id), /already collecting from/);

        // Gone from the restaurant with the first: no second.
        await prisma.foodOrder.update({ where: { id: a }, data: { orderStatus: 'picked_up', pickedUpAt: new Date() } });
        assert.match(await reason(c), /on the way to a customer/);
        await assert.rejects(() => acceptOrderDelivery(b, rider.id), /already left the restaurant/);
        await prisma.foodOrder.update({ where: { id: a }, data: { orderStatus: 'reached_pickup', pickedUpAt: null } });
        await acceptOrderDelivery(b, rider.id);
        assert.match(await reason(c), /Already carrying 2 orders/);
    } finally {
        await updateDispatchSettings(before.dispatchMode, null, { maxActiveOrdersPerRider: before.maxActiveOrdersPerRider });
        await prisma.foodOrder.updateMany({ where: { id: { in: [a, b, c, elsewhere] } }, data: { orderStatus: 'cancelled_by_admin' } });
        await prisma.foodDeliveryPartner.update({ where: { id: rider.id }, data: { availabilityStatus: 'offline' } });
    }
});

test('request count, retry interval and arrival distances: saved, checked, and left alone when not sent', async () => {
    const before = await getDispatchSettings();
    try {
        const saved = await updateDispatchSettings(before.dispatchMode, null, {
            maxRequestsPerRider: 2, retryIntervalSeconds: 20, restaurantArrivalMeters: 120, customerArrivalMeters: 80,
        });
        assert.deepEqual(
            [saved.maxRequestsPerRider, saved.retryIntervalSeconds, saved.restaurantArrivalMeters, saved.customerArrivalMeters],
            [2, 20, 120, 80],
        );
        const later = await updateDispatchSettings(before.dispatchMode, null, { retryIntervalSeconds: null });
        assert.deepEqual([later.maxRequestsPerRider, later.retryIntervalSeconds, later.restaurantArrivalMeters], [2, null, 120]);
        for (const bad of [{ maxRequestsPerRider: 0 }, { maxRequestsPerRider: null }, { retryIntervalSeconds: 151 }, { restaurantArrivalMeters: 5 }, { customerArrivalMeters: 5001 }]) {
            await assert.rejects(() => updateDispatchSettings(before.dispatchMode, null, bad), /must be/);
        }
    } finally {
        const { maxRequestsPerRider, retryIntervalSeconds, restaurantArrivalMeters, customerArrivalMeters } = before;
        await updateDispatchSettings(before.dispatchMode, null, { maxRequestsPerRider, retryIntervalSeconds, restaurantArrivalMeters, customerArrivalMeters });
    }
});

test('no answer in time sends the order back to the queue', async () => {
    const id = await confirmedOrder();
    const { riders: list } = await listEligibleRiders(id);
    const pick = list.find((r) => r.assignable);
    await assignRiderManually(id, pick.id, null);
    await processDispatchTimeout(id, pick.id);
    const row = await orderRow(id);
    assert.equal(row.dispatchStatus, 'unassigned');
    assert.ok(row.dispatchOffers.some((o) => o.partnerId === pick.id && o.action === 'timeout'));
});

test('an admin can take an assignment back', async () => {
    const id = await confirmedOrder();
    const { riders: list } = await listEligibleRiders(id);
    const pick = list.find((r) => r.assignable);
    await assignRiderManually(id, pick.id, null);
    await withdrawManualAssignment(id, null);
    const row = await orderRow(id);
    assert.equal(row.dispatchStatus, 'unassigned');
    assert.ok(row.dispatchOffers.some((o) => o.partnerId === pick.id && o.action === 'withdrawn'));
});

test('switching the zone back to automatic offers the waiting orders to riders', async () => {
    const id = await confirmedOrder();
    // A rider is offered one order at a time, so earlier waiting orders would
    // take the riders first. Close them; this one is the order under test.
    await prisma.foodOrder.updateMany({
        where: { restaurantId, id: { not: id }, orderStatus: { notIn: ['delivered', 'cancelled_by_admin'] } },
        data: { orderStatus: 'cancelled_by_admin', awaitingManualAt: null },
    });
    await setZoneDispatchMode(zoneId, 'auto');
    await new Promise((r) => setTimeout(r, 1500));
    const row = await orderRow(id);
    assert.equal(row.awaitingManualAt, null);
    assert.ok(row.dispatchOffers.some((o) => o.action === 'offered'), 'offered to nearby riders');
    await setZoneDispatchMode(zoneId, 'manual');
});

test('an outside rider (Rapido) can take an order; customers see them as the rider', async () => {
    const id = await confirmedOrder();
    await assert.rejects(() => assignExternalRider(id, 'admin-test', { name: 'Ravi', phone: '12345' }), /10-digit/);
    const res = await assignExternalRider(id, 'admin-test', { provider: 'Rapido', name: 'Ravi Kumar', phone: '+91 98765 43210' });
    assert.equal(res.assignedTo.phone, '9876543210');

    const row = await orderRow(id);
    assert.equal(row.dispatchStatus, 'accepted');
    assert.equal(row.dispatchDeliveryPartnerId, null);
    assert.equal(row.externalRiderName, 'Ravi Kumar');
    assert.ok(row.dispatchOffers.every((o) => o.action !== 'offered'), 'nobody else is still asked');

    const { toOrder, orderInclude } = await import('../order.mapper.js');
    const shaped = toOrder(await prisma.foodOrder.findUnique({ where: { id }, include: orderInclude }));
    assert.equal(shaped.dispatch.deliveryPartnerId.name, 'Ravi Kumar');
    assert.equal(shaped.dispatch.deliveryPartnerId.provider, 'Rapido');

    await assert.rejects(() => assignExternalRider(id, 'admin-test', { name: 'X Y', phone: '9876543211' }), /already accepted/);
});

test('a rider asks to give up an order; the admin approves and it goes back out', async () => {
    const {
        createOrderEmergencyRequest,
        listOrderEmergencyRequestsAdmin,
        deassignAndResendEmergencyOrder,
    } = await import('../../delivery/services/orderEmergencyRequest.service.js');
    const id = await confirmedOrder();
    const rider = await makeRider(`Reassign${Date.now()}`);
    await assignRiderManually(id, rider.id, null);
    await acceptOrderDelivery(id, rider.id);

    await assert.rejects(() => createOrderEmergencyRequest(rider.id, { orderId: id, reason: 'flat' }), /at least 10/);
    const request = await createOrderEmergencyRequest(rider.id, { orderId: id, reason: 'Vehicle breakdown: tyre burst' });
    assert.equal(String(request.orderId?._id || request.orderId?.id || request.orderId), id);
    await assert.rejects(
        () => createOrderEmergencyRequest(rider.id, { orderId: id, reason: 'Vehicle breakdown again' }),
        /already exists/,
    );

    const { requests } = await listOrderEmergencyRequestsAdmin({ status: 'open' });
    const listed = requests.find((r) => String(r._id || r.id) === String(request._id || request.id));
    assert.ok(listed, 'the admin sees the open request');

    await deassignAndResendEmergencyOrder(request._id || request.id, null);
    const row = await orderRow(id);
    assert.notEqual(row.dispatchDeliveryPartnerId === rider.id && row.dispatchStatus === 'accepted', true,
        'the rider no longer holds the order');
    assert.ok(row.dispatchOffers.some((o) => o.partnerId === rider.id && o.action === 'deassigned') || row.dispatchDeliveryPartnerId !== rider.id);
});

test('the global setting is saved (it used to always save auto)', async () => {
    await updateDispatchSettings('manual', null, { manualAcceptWindowSeconds: 90 });
    clearDispatchModeCache();
    const s = await getDispatchSettings();
    assert.equal(s.dispatchMode, 'manual');
    assert.equal(s.manualAcceptWindowSeconds, 90);
    await updateDispatchSettings('auto', null, { manualAcceptWindowSeconds: 120 });
    assert.equal((await getDispatchSettings()).dispatchMode, 'auto');
});

test("a rider in another city's cohort is never assignable here, not even with a reason", async () => {
    // Bhopal cohort rider, online in this (Indore) zone, which is in no cohort.
    const city = await prisma.foodCity.create({ data: { name: `${tag} Bhopal`, nameKey: `${tag} bhopal`.toLowerCase() } });
    created.cities.push(city.id);
    const z1 = await prisma.foodZone.create({ data: { name: `${tag} B1`, cityId: city.id, coordinates: testPatch(16).ring } });
    const z2 = await prisma.foodZone.create({ data: { name: `${tag} B2`, cityId: city.id, coordinates: testPatch(17).ring } });
    created.zones.push(z1.id, z2.id);
    const cohort = await prisma.foodRiderCohort.create({ data: { name: `${tag} Bhopal Cohort`, cityId: city.id } });
    created.cohorts.push(cohort.id);
    await prisma.foodRiderCohortZone.createMany({ data: [{ zoneId: z1.id, cohortId: cohort.id }, { zoneId: z2.id, cohortId: cohort.id }] });
    const shiva = await makeRider('shiva');
    await prisma.foodDeliveryPartner.update({ where: { id: shiva.id }, data: { cohortId: cohort.id, zoneId: z1.id } });

    const id = await confirmedOrder();
    const { riders: list } = await listEligibleRiders(id);
    // The picker lists only the zone's and its cohort's riders (195).
    assert.ok(!list.some((r) => r.id === shiva.id), "another cohort's rider is not listed");
    await assert.rejects(() => assignRiderManually(id, shiva.id, null), /cohort/);
    await assert.rejects(() => assignRiderManually(id, shiva.id, null, { force: true, reason: 'short staffed' }), /cohort/);
    // A rider with no cohort in the same spot can still be given it.
    assert.doesNotMatch(list.find((r) => r.id === riders.amit.id)?.notAssignableReason || "", /cohort/);
});

test("the picker lists the zone's own riders, not other zones' riders of the city (195)", async () => {
    const other = await prisma.foodZone.create({ data: { name: `${tag} Other`, coordinates: ELSEWHERE.ring, isActive: true } });
    created.zones.push(other.id);
    // A zone with no city record: the picker used to match riders by its name as the city.
    const city = `${tag} Zone`;
    const away = await makeRider(`Away${Date.now()}`, { at: ELSEWHERE });
    await prisma.foodDeliveryPartner.update({ where: { id: away.id }, data: { city, zoneId: other.id } });
    const home = await makeRider(`Home${Date.now()}`, { at: ELSEWHERE });
    await prisma.foodDeliveryPartner.update({ where: { id: home.id }, data: { city, zoneId } });

    const id = await confirmedOrder();
    const ids = (await listEligibleRiders(id)).riders.map((r) => r.id);
    assert.ok(ids.includes(home.id), "a rider of the order's zone is listed wherever they are");
    assert.ok(!ids.includes(away.id), "another zone's rider is not");
});

test('a manual assignment is a real offer: the rider lists it with its id and expiry (200)', async () => {
    const id = await confirmedOrder();
    const rider = await makeRider(`Offer${Date.now()}`);
    const res = await assignRiderManually(id, rider.id, null);
    assert.ok(res.offerId);
    const offer = (await orderRow(id)).dispatchOffers.find((o) => o.id === res.offerId);
    assert.equal(offer?.action, 'offered');
    assert.ok(offer.expiresAt && offer.expiresAt > offer.at, 'the offer runs out like an automatic one');

    const list = await listOrdersAvailableDelivery(rider.id, {});
    const mine = (list.data || []).find((o) => String(o._id || o.id) === id);
    assert.ok(mine, 'the rider sees the request');
    assert.equal(mine.offerId, res.offerId);
    assert.ok(mine.offerExpiresAt, 'with the time left to accept');
    await withdrawManualAssignment(id, null);
});

test("a Quick Spicy rider's number is refused as an outside rider (200)", async () => {
    const id = await confirmedOrder();
    const rider = await makeRider(`Own${Date.now()}`);
    await assert.rejects(
        () => assignExternalRider(id, 'admin-test', { name: 'Someone', phone: rider.phone }),
        /Quick Spicy rider/,
    );
    assert.equal((await orderRow(id)).externalRiderName, null);
});

test('De-assign & Resend works before the rider has answered, and on an outside rider (202)', async () => {
    const { deassignAndResendOrderAdmin } = await import('../../delivery/services/orderEmergencyRequest.service.js');

    const pending = await confirmedOrder();
    const rider = await makeRider(`Pending${Date.now()}`);
    await assignRiderManually(pending, rider.id, null);
    const res = await deassignAndResendOrderAdmin(pending, null);
    assert.equal(res.deliveryPartnerId, rider.id);
    const row = await orderRow(pending);
    assert.notEqual(row.dispatchDeliveryPartnerId, rider.id);
    assert.ok(row.dispatchOffers.some((o) => o.partnerId === rider.id && o.action === 'deassigned'), 'not asked again');
    await assert.rejects(() => acceptOrderDelivery(pending, rider.id));

    const outside = await confirmedOrder();
    await assignExternalRider(outside, 'admin-test', { provider: 'Rapido', name: 'Ravi Kumar', phone: uniquePhone('7') });
    await deassignAndResendOrderAdmin(outside, null);
    const after = await orderRow(outside);
    assert.equal(after.externalRiderName, null);
    assert.notEqual(after.dispatchStatus, 'accepted');
});

test('an accepted order is in the Processing tab, not Pending', async () => {
    const { listOrdersAdmin } = await import('./order.service.js');
    const id = await confirmedOrder();
    const { orderId } = await orderRow(id);
    const inTab = async (status) =>
        (await listOrdersAdmin({ status, search: orderId, limit: 5 })).orders.some((o) => o.orderId === orderId);

    await prisma.foodOrder.update({ where: { id }, data: { orderStatus: 'created' } });
    assert.equal(await inTab('pending'), true);
    assert.equal(await inTab('processing'), false);

    await prisma.foodOrder.update({ where: { id }, data: { orderStatus: 'confirmed' } });
    assert.equal(await inTab('pending'), false);
    assert.equal(await inTab('processing'), true);
});

test('admin order screens show the order cohort as "Name (CHT...)" (207)', async () => {
    const { listOrdersAdmin, getOrderById } = await import('./order.service.js');
    const id = await confirmedOrder();
    const row = await orderRow(id);

    // The zone is in no cohort: none.
    assert.equal((await getOrderById(id, { admin: true })).orderCohort, null);

    const city = await prisma.foodCity.create({ data: { name: `${tag} Ref City`, nameKey: `${tag} ref city`.toLowerCase() } });
    created.cities.push(city.id);
    const cohort = await prisma.foodRiderCohort.create({ data: { name: `${tag} Ref Cohort`, cityId: city.id } });
    created.cohorts.push(cohort.id);
    await prisma.foodRiderCohortZone.create({ data: { zoneId, cohortId: cohort.id } });
    try {
        // Not snapshotted yet: the cohort the zone is in now.
        const live = (await getOrderById(id, { admin: true })).orderCohort;
        assert.equal(live.label, `${cohort.name} (${cohort.code})`);
        assert.match(live.code, /^CHT[0-9]{3,}$/);
        assert.equal(live.current, true);
        const listed = (await listOrdersAdmin({ search: row.orderId, limit: 5 })).orders.find((o) => o.orderId === row.orderId);
        assert.equal(listed?.orderCohort?.code, cohort.code);
        // And the zone the order is in, by name, on the list and the order itself.
        const zone = await prisma.foodZone.findUnique({ where: { id: zoneId }, select: { name: true } });
        assert.equal(listed?.zoneName, zone.name);
        assert.equal((await getOrderById(id, { admin: true })).zoneName, zone.name);

        // The snapshot taken at dispatch wins over the zone's cohort now.
        const other = await prisma.foodRiderCohort.create({ data: { name: `${tag} Old Cohort`, cityId: city.id } });
        created.cohorts.push(other.id);
        await prisma.foodOrder.update({ where: { id }, data: { cohortId: other.id } });
        const snap = (await getOrderById(id, { admin: true })).orderCohort;
        assert.equal(snap.code, other.code);
        assert.equal(snap.current, false);
    } finally {
        await prisma.foodRiderCohortZone.deleteMany({ where: { zoneId } });
        await prisma.foodOrder.update({ where: { id }, data: { cohortId: null } });
    }
});
