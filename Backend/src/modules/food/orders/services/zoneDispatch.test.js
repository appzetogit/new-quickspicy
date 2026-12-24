import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { createOrder, updateOrderStatusAdmin } from './order.service.js';
import { tryAutoAssign } from './order-dispatch.service.js';
import { ridersOutsideZone } from '../../shared/riderServiceArea.js';
import { acceptOrderDelivery, rejectOrderDelivery } from './order-delivery.service.js';

/**
 * Two zones side by side in one city, one rider each, as the client tested in
 * Cumbum: an order from the Central restaurant must go to the Central rider
 * even when the East rider is nearer. The same with each zone in its own
 * cohort.
 */
const CENTRAL = testPatch(24);
const EAST = testPatch(25);
const created = { zones: [], cities: [], cohorts: [], restaurants: [], users: [], foods: [], partners: [] };
let tag;
let central;
let east;
let userId;
let kitchen;

const rider = async (name, km, data) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: {
            name: `${tag} ${name}`, phone: uniquePhone('8'), status: 'approved', availabilityStatus: 'online',
            lastLat: CENTRAL.lat + km / 111, lastLng: CENTRAL.lng, lastLocationAt: new Date(), ...data,
        },
    });
    created.partners.push(r.id);
    return r;
};
const online = (r, on) =>
    prisma.foodDeliveryPartner.update({ where: { id: r.id }, data: { availabilityStatus: on ? 'online' : 'offline', lastLocationAt: new Date() } });

/** Placed by the customer, then accepted from the admin panel. */
const acceptedOrder = async () => {
    const { order } = await createOrder(userId, {
        restaurantId: kitchen.restaurantId,
        items: [{ itemId: kitchen.foodId, quantity: 1 }],
        address: { label: 'Home', fullName: 'C', street: '1 St', city: 'Cumbum', state: 'AP', zipCode: '523333', phone: uniquePhone('5'), latitude: CENTRAL.lat + 0.004, longitude: CENTRAL.lng },
        paymentMethod: 'cash',
    });
    const id = order._id || order.id;
    await updateOrderStatusAdmin(id, 'confirmed', 'Order accepted by admin', null);
    await tryAutoAssign(id);
    return id;
};
const offersOf = async (id) =>
    (await prisma.orderDispatchOffer.findMany({ where: { orderId: id }, orderBy: { at: 'asc' } })).map((o) => o.partnerId);
const until = async (check, ms = 5000) => {
    const end = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value || Date.now() > end) return value;
        await new Promise((r) => setTimeout(r, 100));
    }
};
const asked = (id) => until(async () => { const o = await offersOf(id); return o.length ? o : null; });

test.before(async () => {
    tag = uniqueTag('ZDis');
    const city = await prisma.foodCity.create({ data: { name: `${tag} City`, nameKey: `${tag} city`.toLowerCase() } });
    created.cities.push(city.id);
    const zone = async (name, patch) => {
        const z = await prisma.foodZone.create({ data: { name: `${tag} ${name}`, zoneName: `${tag} ${name}`, coordinates: patch.ring, isActive: true, cityId: city.id } });
        created.zones.push(z.id);
        return z.id;
    };
    central = await zone('Central', CENTRAL);
    east = await zone('East', EAST);
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: central, latitude: CENTRAL.lat, longitude: CENTRAL.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    created.restaurants.push(r.id);
    const f = await prisma.foodItem.create({ data: { restaurantId: r.id, name: `${tag} Dal`, price: 120, approvalStatus: 'approved', isAvailable: true } });
    created.foods.push(f.id);
    kitchen = { restaurantId: r.id, foodId: f.id };
    const u = await prisma.foodUser.create({ data: { name: `${tag} U`, phone: uniquePhone('5') } });
    created.users.push(u.id);
    userId = u.id;
});

test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: { in: created.restaurants } }, select: { id: true } })).map((o) => o.id);
    await prisma.orderDispatchOffer.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [...created.partners, ...created.users, ...created.restaurants] } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.partners } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodRiderCohortZone.deleteMany({ where: { cohortId: { in: created.cohorts } } });
    await prisma.foodRiderCohort.deleteMany({ where: { id: { in: created.cohorts } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: created.cities } } });
    await prisma.$disconnect();
});

test('two zones, a rider each: the Central order goes to the Central rider though East is nearer', async () => {
    const eastRider = await rider('East rider', 0.2, { zoneId: east });
    const centralRider = await rider('Central rider', 0.9, { zoneId: central });

    const id = await acceptedOrder();
    assert.deepEqual(await asked(id), [centralRider.id]);

    // Declined: it stays in Central instead of crossing over.
    await rejectOrderDelivery(id, centralRider.id);
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!(await offersOf(id)).includes(eastRider.id), 'never offered to the East rider');

    // The Central rider offline: it waits, it does not go to East.
    await online(centralRider, false);
    const waiting = await acceptedOrder();
    await tryAutoAssign(waiting, { attempt: 4 });
    assert.deepEqual(await offersOf(waiting), []);
    await online(eastRider, false);
});

test('a rider with no zone set gets orders only of the zone they are in', async () => {
    // 111 km up the map, in East. Straight from the rule: dispatch would not reach that far.
    const away = await rider('Away', 0, { lastLat: EAST.lat, lastLng: EAST.lng });
    const near = await rider('Near', 0.4, {});
    assert.deepEqual([...(await ridersOutsideZone(central, [away.id, near.id]))], [away.id]);
    assert.deepEqual([...(await ridersOutsideZone(east, [away.id, near.id]))], [near.id]);
    // Just past Central's western edge, in no zone: Central is the nearest.
    await prisma.foodDeliveryPartner.update({ where: { id: near.id }, data: { lastLng: CENTRAL.ring[0].longitude - 0.05 } });
    assert.deepEqual([...(await ridersOutsideZone(central, [near.id]))], []);
    assert.deepEqual([...(await ridersOutsideZone(east, [near.id]))], [near.id]);
    // Given a zone, that decides, wherever they are.
    await prisma.foodDeliveryPartner.update({ where: { id: away.id }, data: { zoneId: central } });
    assert.deepEqual([...(await ridersOutsideZone(central, [away.id]))], []);
    await online(away, false);
    await online(near, false);
});

test('a rider with no zone set can still take it; one who also serves Central can too', async () => {
    const eastRider = await rider('East 2', 0.2, { zoneId: east });
    const anywhere = await rider('No zone', 0.5, {});
    assert.deepEqual(await asked(await acceptedOrder()), [anywhere.id]);
    await online(anywhere, false);

    const both = await rider('East and Central', 0.6, { zoneId: east, serviceZoneIds: [central] });
    assert.deepEqual(await asked(await acceptedOrder()), [both.id]);
    await online(both, false);
    await online(eastRider, false);
});

test('moved to another zone while the popup is open: the accept is refused', async () => {
    const mover = await rider('Mover', 0.3, { zoneId: central });
    const id = await acceptedOrder();
    assert.deepEqual(await asked(id), [mover.id]);
    await prisma.foodDeliveryPartner.update({ where: { id: mover.id }, data: { zoneId: east } });
    await assert.rejects(() => acceptOrderDelivery(id, mover.id), /no longer in your delivery area/);
    await online(mover, false);
});

test('a rider who is not approved is never offered an order', async () => {
    const pending = await rider('Pending', 0.1, { zoneId: central, status: 'pending' });
    const id = await acceptedOrder();
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(await offersOf(id), []);
    await online(pending, false);
});

test('a late decline does not take the order off the next rider', async () => {
    const first = await rider('First', 0.2, { zoneId: central });
    const second = await rider('Second', 0.5, { zoneId: central });
    const id = await acceptedOrder();
    assert.deepEqual(await asked(id), [first.id]);
    // Two declines at once (a double tap): the order ends up with the second rider.
    await Promise.allSettled([rejectOrderDelivery(id, first.id), rejectOrderDelivery(id, first.id)]);
    const now = await until(async () => {
        const o = await prisma.foodOrder.findUnique({ where: { id }, select: { dispatchDeliveryPartnerId: true } });
        return o.dispatchDeliveryPartnerId === second.id;
    });
    assert.ok(now);
    await rejectOrderDelivery(id, first.id);
    const after = await prisma.foodOrder.findUnique({ where: { id }, select: { dispatchStatus: true, dispatchDeliveryPartnerId: true } });
    assert.deepEqual(after, { dispatchStatus: 'assigned', dispatchDeliveryPartnerId: second.id });
    await online(first, false);
    await online(second, false);
});

test('each zone in its own cohort: the order stays with the Central cohort', async () => {
    const cohort = async (name, zoneId) => {
        const c = await prisma.foodRiderCohort.create({ data: { name: `${tag} ${name}`, cityId: created.cities[0] } });
        created.cohorts.push(c.id);
        await prisma.foodRiderCohortZone.create({ data: { zoneId, cohortId: c.id } });
        return c.id;
    };
    const a = await cohort('Cohort A', central);
    const b = await cohort('Cohort B', east);
    const inB = await rider('Cohort B rider', 0.1, { cohortId: b });
    const eastOnly = await rider('East, no cohort', 0.2, { zoneId: east });
    const inA = await rider('Cohort A rider', 0.9, { cohortId: a });

    const id = await acceptedOrder();
    assert.deepEqual(await asked(id), [inA.id]);

    await online(inA, false);
    // The cohort's rider is away: a rider given Central itself is asked.
    const centralOnly = await rider('Central, no cohort', 0.9, { zoneId: central });
    assert.deepEqual(await asked(await acceptedOrder()), [centralOnly.id]);
    await online(centralOnly, false);

    const waiting = await acceptedOrder();
    await tryAutoAssign(waiting, { attempt: 4 });
    assert.deepEqual(await offersOf(waiting), [], 'waits for an admin, never another cohort');
    await online(inB, false);
    await online(eastOnly, false);
});

test('two cohorts, three riders with a zone each: every rider of the cohort is asked, nobody of the other', async () => {
    await prisma.foodRiderCohortZone.deleteMany({ where: { cohortId: { in: created.cohorts } } });
    const spare = [];
    for (const name of ['West', 'South']) {
        const z = await prisma.foodZone.create({ data: { name: `${tag} ${name}`, zoneName: `${tag} ${name}`, coordinates: testPatch(name === 'West' ? 26 : 27).ring, isActive: true, cityId: created.cities[0] } });
        created.zones.push(z.id);
        spare.push(z.id);
    }
    for (const [name, zones] of [['Joined', [central, east]], ['Other', spare]]) {
        const c = await prisma.foodRiderCohort.create({ data: { name: `${tag} ${name}`, cityId: created.cities[0] } });
        created.cohorts.push(c.id);
        await prisma.foodRiderCohortZone.createMany({ data: zones.map((zoneId) => ({ zoneId, cohortId: c.id })) });
    }
    const other = await rider('Other cohort', 0.1, { zoneId: spare[0] });
    const eastRider = await rider('East given', 0.2, { zoneId: east });
    const mapped = await rider('Mapped', 0.4, { cohortId: created.cohorts.at(-2) });
    const centralRider = await rider('Central given', 0.6, { zoneId: central });

    // A Central order reaches all three, nearest first, as each declines.
    const id = await acceptedOrder();
    for (const [i, r] of [eastRider, mapped, centralRider].entries()) {
        await until(async () => (await offersOf(id)).length > i);
        assert.equal((await offersOf(id))[i], r.id);
        await rejectOrderDelivery(id, r.id);
    }
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!(await offersOf(id)).includes(other.id), 'never the other cohort');

    // The East rider can take it.
    const second = await acceptedOrder();
    assert.deepEqual(await asked(second), [eastRider.id]);
    await acceptOrderDelivery(second, eastRider.id);
    assert.equal((await prisma.foodOrder.findUnique({ where: { id: second } })).dispatchStatus, 'accepted');
});
