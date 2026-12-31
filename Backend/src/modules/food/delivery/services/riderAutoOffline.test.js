import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { getDispatchSettings, updateDispatchSettings } from '../../orders/services/order-dispatch.service.js';
import { listZoneDispatchModes, setZoneAutoOffline } from '../../orders/services/manualDispatch.service.js';
import { updateZoneDispatch } from '../../orders/controllers/manualDispatch.controller.js';
import { dutyPhotoStatusController } from '../controllers/riderOps.controller.js';
import { updateDeliveryAvailability } from './delivery.service.js';
import { autoOfflineRiders, lastCutoff, parseAutoOfflineTime } from './riderAutoOffline.service.js';

/** Riders go offline by themselves at night (client DA-02). */
const ist = (s) => new Date(`${s}+05:30`);
const NIGHT = ist('2026-12-30T23:31:00');
const made = { riders: [], zones: [], orders: [] };
let tag, restaurantId, userId;

const rider = async (since, data = {}) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: {
            name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved', availabilityStatus: 'online', ...data,
            sessions: { create: { wentOnlineAt: ist(since) } },
        },
    });
    made.riders.push(r.id);
    return r.id;
};
const zone = async (index, data = {}) => {
    const patch = testPatch(index);
    const z = await prisma.foodZone.create({ data: { name: `${tag} ${index}`, coordinates: patch.ring, isActive: true, ...data } });
    made.zones.push(z.id);
    return { id: z.id, patch };
};
const order = async (riderId, data = {}) => {
    const o = await prisma.foodOrder.create({
        data: {
            order_id: uniqueTag('O').slice(0, 30), restaurantId, userId, addrStreet: '1', addrCity: 'C', addrState: 'S',
            subtotal: 100, total: 100, paymentMethod: 'cash', orderStatus: 'picked_up',
            dispatchDeliveryPartnerId: riderId, dispatchStatus: 'accepted', dispatchAcceptedAt: new Date(), ...data,
        },
    });
    made.orders.push(o.id);
    return o.id;
};
const load = (id) => prisma.foodDeliveryPartner.findUnique({ where: { id }, include: { sessions: { orderBy: { wentOnlineAt: 'desc' } } } });
const status = async (id) => (await load(id)).availabilityStatus;
const run = (riderId, now = NIGHT) => autoOfflineRiders({ riderId, now });
const call = (handler, req) => new Promise((resolve, reject) => {
    const res = { status() { return this; }, json: resolve };
    Promise.resolve(handler({ params: {}, query: {}, body: {}, ...req }, res, reject)).catch(reject);
});

test.before(async () => {
    tag = uniqueTag('Night');
    restaurantId = (await prisma.foodRestaurant.create({
        data: { restaurantName: tag, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved' },
    })).id;
    userId = (await prisma.foodUser.create({ data: { name: tag, phone: uniquePhone('5') } })).id;
});
test.after(async () => {
    const settings = await getDispatchSettings();
    if (settings.riderAutoOfflineTime !== '23:30') await updateDispatchSettings(settings.dispatchMode, null, { riderAutoOfflineTime: '23:30' });
    await prisma.foodOrder.deleteMany({ where: { id: { in: made.orders } } });
    await prisma.foodDeliveryPartnerSession.deleteMany({ where: { deliveryPartnerId: { in: made.riders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: made.riders } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: made.zones.reverse() } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurantId } });
    await prisma.foodUser.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
});

test('the clock is India\'s, and after midnight it is still last night\'s time', () => {
    assert.deepEqual(lastCutoff('23:30', NIGHT), ist('2026-12-30T23:30:00'));
    assert.deepEqual(lastCutoff('23:30', ist('2026-12-31T00:40:00')), ist('2026-12-30T23:30:00'));
    assert.deepEqual(lastCutoff('23:30', ist('2026-12-30T23:29:00')), ist('2026-12-29T23:30:00'));
    for (const ok of ['off', '00:00', '23:59']) assert.equal(parseAutoOfflineTime(ok), ok);
    for (const bad of ['24:00', '9:30', '11:30 pm', '', null]) assert.throws(() => parseAutoOfflineTime(bad), /Choose a time/);
});

test('at 11:30 pm the shift ends; not a minute before, not the next afternoon', async () => {
    const id = await rider('2026-12-30T10:00:00');
    assert.equal(await run(id, ist('2026-12-30T23:29:00')), 0);
    assert.equal(await run(id, ist('2026-12-31T14:00:00')), 0, 'a day later is not the moment to end it');
    assert.equal(await run(id), 1);
    const after = await load(id);
    assert.equal(after.availabilityStatus, 'offline');
    assert.equal(after.sessions[0].closedBySystem, true);
    assert.equal(after.sessions[0].durationMinutes, 13 * 60 + 31);
    assert.equal(await run(id), 0, 'once');
});

test('online again after the time: left alone until the next night', async () => {
    const id = await rider('2026-12-30T23:45:00');
    assert.equal(await run(id, ist('2026-12-31T01:00:00')), 0);
    assert.equal(await run(id, ist('2026-12-31T23:30:00')), 1);
});

test('an order in hand, or just offered, is finished first', async () => {
    const id = await rider('2026-12-30T10:00:00');
    const o = await order(id);
    assert.equal(await run(id), 0);
    await prisma.foodOrder.update({ where: { id: o }, data: { dispatchStatus: 'assigned', orderStatus: 'preparing' } });
    assert.equal(await run(id), 0);
    await prisma.foodOrder.update({ where: { id: o }, data: { orderStatus: 'delivered' } });
    assert.equal(await run(id, ist('2026-12-31T00:20:00')), 1);
});

test('a zone can have its own time, or none; a small zone follows its main zone', async () => {
    const main = await zone(36, { riderAutoOfflineTime: '22:00' });
    const small = await zone(38, { parentZoneId: main.id });
    const off = await zone(40, { riderAutoOfflineTime: 'off' });
    const TEN = ist('2026-12-30T22:05:00');
    const since = '2026-12-30T10:00:00';
    assert.equal(await run(await rider(since, { zoneId: main.id }), TEN), 1);
    assert.equal(await run(await rider(since, { zoneId: small.id }), TEN), 1);
    assert.equal(await run(await rider(since), TEN), 0, 'no zone: the platform\'s 11:30 pm');
    assert.equal(await run(await rider(since, { zoneId: off.id })), 0);
    // No home zone, standing in the zone that is off at 10 pm.
    const here = await rider(since, { lastLat: main.patch.lat, lastLng: main.patch.lng });
    assert.equal(await run(here, TEN), 1);
});

test('the phone still sending "online" does not bring the rider back; the button does', async () => {
    const ping = { status: 'online', latitude: 15.5, longitude: 79.1 };
    const since = '2026-12-30T10:00:00';

    // The apps installed today: no `ping`, and they stop on the photo code.
    const old = await rider(since);
    await run(old);
    await assert.rejects(updateDeliveryAvailability(old, ping), (e) => e.code === 'RIDER_PHOTO_REQUIRED');
    assert.equal(await status(old), 'offline');
    await call(dutyPhotoStatusController, { user: { userId: old } });
    await updateDeliveryAvailability(old, ping);
    assert.equal(await status(old), 'online');
    assert.equal((await load(old)).sessions.length, 2);

    // An older one still: off, then on.
    const older = await rider(since);
    await run(older);
    await updateDeliveryAvailability(older, { status: 'offline' });
    await updateDeliveryAvailability(older, ping);
    assert.equal(await status(older), 'online');

    // The new app says which it is.
    const now = await rider(since);
    await run(now);
    await assert.rejects(updateDeliveryAvailability(now, { ...ping, ping: true }), (e) => e.code === 'RIDER_AUTO_OFFLINE');
    await updateDeliveryAvailability(now, { ...ping, ping: false });
    await updateDeliveryAvailability(now, { ...ping, ping: true });
    assert.equal((await load(now)).autoOfflineAt, null);
});

test('the settings screen: 11:30 pm from the start, saved per platform and per zone', async () => {
    const before = await getDispatchSettings();
    assert.equal(before.riderAutoOfflineTime, '23:30');
    const z = await zone(42);
    const mine = async () => (await listZoneDispatchModes()).zones.find((x) => x.id === z.id);
    assert.equal((await mine()).effectiveAutoOfflineTime, '23:30');
    await updateDispatchSettings(before.dispatchMode, null, { riderAutoOfflineTime: 'off' });
    assert.equal((await mine()).effectiveAutoOfflineTime, 'off');
    await assert.rejects(updateDispatchSettings(before.dispatchMode, null, { riderAutoOfflineTime: 'late' }), /Choose a time/);

    // Only the time is sent: the zone's dispatch mode stays.
    await prisma.foodZone.update({ where: { id: z.id }, data: { dispatchMode: 'manual' } });
    await call(updateZoneDispatch, { params: { zoneId: z.id }, body: { riderAutoOfflineTime: '21:15' } });
    const saved = await mine();
    assert.deepEqual([saved.riderAutoOfflineTime, saved.effectiveAutoOfflineTime, saved.dispatchMode], ['21:15', '21:15', 'manual']);
    assert.equal((await setZoneAutoOffline(z.id, null)).riderAutoOfflineTime, null);
});
