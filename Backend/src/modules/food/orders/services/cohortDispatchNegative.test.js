import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { createOrder, updateOrderStatusAdmin } from './order.service.js';
import { tryAutoAssign } from './order-dispatch.service.js';
import { acceptOrderDelivery, rejectOrderDelivery } from './order-delivery.service.js';
import { assignRiderManually } from './manualDispatch.service.js';
import * as cohorts from '../../admin/services/cohort.service.js';
import { updateZone } from '../../admin/services/adminZone.service.js';

/**
 * Orders in a cohort when something is wrong: nobody online, the cohort or
 * zone switched off, riders of another cohort, changes while the popup is open.
 * Joined = One + Two, Other = Three + Four.
 */
const P = [34, 35, 36, 38].map(testPatch);
const made = { zones: [], cohorts: [], riders: [] };
const tag = uniqueTag('CNeg');
let city;
let joined;
let other;
let kitchen;
let user;
let food;

const rider = async (name, km, data) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: {
            name: `${tag} ${name}`, phone: uniquePhone('8'), status: 'approved', availabilityStatus: 'online', city: city.name,
            lastLat: P[0].lat + km / 111, lastLng: P[0].lng, lastLocationAt: new Date(), ...data,
        },
    });
    made.riders.push(r.id);
    return r;
};
const place = () => createOrder(user.id, {
    restaurantId: kitchen.id, items: [{ itemId: food.id, quantity: 1 }], paymentMethod: 'cash',
    address: { label: 'Home', fullName: 'C', street: '1 St', city: 'C', state: 'AP', zipCode: '523333', phone: uniquePhone('5'), latitude: P[0].lat + 0.004, longitude: P[0].lng },
});
const order = async () => {
    const { order: o } = await place();
    const id = o._id || o.id;
    await updateOrderStatusAdmin(id, 'confirmed', 'ok', null);
    await tryAutoAssign(id);
    return id;
};
const offers = async (id) => (await prisma.orderDispatchOffer.findMany({ where: { orderId: id }, orderBy: { at: 'asc' } })).map((o) => o.partnerId);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const asked = async (id) => {
    for (let i = 0; i < 50; i += 1) { const o = await offers(id); if (o.length) return o; await wait(100); }
    return [];
};
const row = (id) => prisma.foodOrder.findUnique({ where: { id } });

test.before(async () => {
    city = await prisma.foodCity.create({ data: { name: `${tag} City`, nameKey: `${tag} city`.toLowerCase() } });
    for (const [i, p] of P.entries()) {
        const z = await prisma.foodZone.create({ data: { name: `${tag} Z${i}`, zoneName: `${tag} Z${i}`, coordinates: p.ring, isActive: true, cityId: city.id, city: city.name } });
        made.zones.push(z.id);
    }
    ({ cohort: joined } = await cohorts.createCohort({ cityId: city.id, name: `${tag} Joined`, zoneIds: made.zones.slice(0, 2) }));
    ({ cohort: other } = await cohorts.createCohort({ cityId: city.id, name: `${tag} Other`, zoneIds: made.zones.slice(2) }));
    kitchen = await prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} Kitchen`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId: made.zones[0], latitude: P[0].lat, longitude: P[0].lng, isAcceptingOrders: true, outsideHoursOverride: true },
    });
    food = await prisma.foodItem.create({ data: { restaurantId: kitchen.id, name: `${tag} Dal`, price: 120, approvalStatus: 'approved', isAvailable: true } });
    user = await prisma.foodUser.create({ data: { name: `${tag} U`, phone: uniquePhone('5') } });
});
// Each scenario starts with nobody online and everything switched on.
test.beforeEach(async () => {
    await prisma.foodDeliveryPartner.updateMany({ where: { id: { in: made.riders } }, data: { availabilityStatus: 'offline' } });
});
test.after(() => prisma.$disconnect());

test('d1: nobody of the cohort online: waits, and another cohort\'s nearer rider is never asked', async () => {
    const o = await rider('Other', 0.1, { cohortId: other.id });
    const oz = await rider('Other by zone', 0.1, { zoneId: made.zones[2] });
    const id = await order();
    await tryAutoAssign(id, { attempt: 4 });
    await wait(500);
    assert.deepEqual(await offers(id), []);
    assert.equal((await row(id)).dispatchStatus, 'unassigned');
    await assert.rejects(() => acceptOrderDelivery(id, o.id));
    await assert.rejects(() => acceptOrderDelivery(id, oz.id));
    assert.notEqual((await row(id)).dispatchStatus, 'accepted');
});

test('d2: an admin cannot hand it to another cohort\'s rider either, even with a reason', async () => {
    const o = await rider('Other', 0.1, { cohortId: other.id });
    const id = await order();
    await assert.rejects(() => assignRiderManually(id, o.id, null, { force: true, reason: 'busy' }), /only take orders from its zones|another cohort/i);
    await assert.rejects(() => assignRiderManually(id, 'f'.repeat(24), null, { force: true, reason: 'x' }), /not available/);
});

test('d3: a rider given the other cohort\'s zone needs a reason to be lent by hand', async () => {
    const oz = await rider('Other by zone', 0.1, { zoneId: made.zones[2] });
    const id = await order();
    await assert.rejects(() => assignRiderManually(id, oz.id, null), /reason|isn't in/);
    await assert.rejects(() => assignRiderManually(id, oz.id, null, { force: true, reason: '  ' }), /reason/i);
});

test('d4: offline, stale-GPS, blocked and pending cohort riders are never asked', async () => {
    await rider('Offline', 0.1, { cohortId: joined.id, availabilityStatus: 'offline' });
    await rider('Stale', 0.1, { cohortId: joined.id, lastLocationAt: new Date(Date.now() - 3 * 3600e3) });
    await rider('Pending', 0.1, { cohortId: joined.id, status: 'pending' });
    await rider('Blocked', 0.1, { cohortId: joined.id, status: 'deactivated' });
    const id = await order();
    await tryAutoAssign(id, { attempt: 4 });
    await wait(500);
    assert.deepEqual(await offers(id), []);
});

test('d5: the cohort switched off: nobody is asked, and an open popup cannot be accepted', async () => {
    const r = await rider('In', 0.2, { cohortId: joined.id });
    const open = await order();
    assert.deepEqual(await asked(open), [r.id]);
    await cohorts.updateCohort(joined.id, { isActive: false });
    try {
        await assert.rejects(() => acceptOrderDelivery(open, r.id), /no longer in your delivery area|switched off/);
        const r2 = await rider('In 2', 0.3, { cohortId: joined.id });
        const id = await order();
        await wait(500);
        assert.deepEqual(await offers(id), []);
        await assert.rejects(() => assignRiderManually(id, 'abc', null, { force: true, reason: 'x' }));
        assert.ok(r2);
    } finally { await cohorts.updateCohort(joined.id, { isActive: true }); }
});

test('d6: moved to the other cohort while the popup is open: the accept is refused', async () => {
    const r = await rider('Mover', 0.2, { cohortId: joined.id });
    const id = await order();
    assert.deepEqual(await asked(id), [r.id]);
    await prisma.foodDeliveryPartner.update({ where: { id: r.id }, data: { cohortId: other.id } });
    await assert.rejects(() => acceptOrderDelivery(id, r.id), /no longer in your delivery area/);
});

test('d7: two cohort riders accept at once: exactly one gets it', async () => {
    const a = await rider('A', 0.2, { cohortId: joined.id });
    const b = await rider('B', 0.4, { zoneId: made.zones[1] });
    const id = await order();
    assert.equal((await asked(id))[0], a.id);
    const out = await Promise.allSettled([acceptOrderDelivery(id, a.id), acceptOrderDelivery(id, b.id)]);
    assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal((await row(id)).dispatchStatus, 'accepted');
});

test('d8: every rider declines: the order is kept waiting, not lost or sent to the other cohort', async () => {
    const a = await rider('A', 0.2, { cohortId: joined.id });
    const x = await rider('X', 0.1, { cohortId: other.id });
    const id = await order();
    assert.deepEqual(await asked(id), [a.id]);
    await rejectOrderDelivery(id, a.id);
    await wait(700);
    assert.ok(!(await offers(id)).includes(x.id));
    const o = await row(id);
    assert.equal(o.orderStatus, 'confirmed');
    assert.notEqual(o.dispatchStatus, 'accepted');
});

test('d9: the zone switched off: a customer cannot order, even while its cohort is on', async () => {
    await updateZone(made.zones[0], { isActive: false });
    try { await assert.rejects(place, (e) => (e.statusCode || e.status) < 500); } finally { await updateZone(made.zones[0], { isActive: true }); }
    assert.ok((await place()).order, 'and can again once it is on');
});

test('d10: a zone taken out of the cohort while an order is carried: that order carries on', async () => {
    const r = await rider('Carrier', 0.2, { cohortId: joined.id });
    const id = await order();
    await asked(id);
    await acceptOrderDelivery(id, r.id);
    const spare = await prisma.foodZone.create({ data: { name: `${tag} Spare`, coordinates: testPatch(39).ring, isActive: true, cityId: city.id, city: city.name } });
    await cohorts.updateCohort(joined.id, { zoneIds: [made.zones[1], spare.id] });
    const o = await row(id);
    assert.deepEqual([o.dispatchStatus, o.dispatchDeliveryPartnerId, o.cohortId], ['accepted', r.id, joined.id]);
    await assert.rejects(() => cohorts.deleteCohort(joined.id), /still under way|rider/);
    await cohorts.updateCohort(joined.id, { zoneIds: made.zones.slice(0, 2) });
});
