import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { runWithAdminScope } from '../../../../core/roles/adminScope.context.js';
import { resolveSubmenuFromRequest } from '../../../../constants/adminPermissionCatalog.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { createRestaurantByAdmin } from './adminRestaurantWrite.service.js';
import { getRiderActiveOrders, listDutySessions } from './adminDeliveryPartner.service.js';

/** Rafi's 30 Dec list: duty log of every rider, live tracking names, optional documents. */
const tag = uniqueTag('Duty');
const DAY = '2025-04-10';
const made = { riders: [], restaurants: [], orders: [], users: [] };
let city;
let zone;
let small;
let inZone;
let byCity;
let elsewhere;

const rider = async (name, extra = {}) => {
    const r = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} ${name}`, phone: uniquePhone('8'), status: 'approved', ...extra } });
    made.riders.push(r.id);
    return r;
};
const shift = (deliveryPartnerId, wentOnlineAt, wentOfflineAt, durationMinutes = 60) => prisma.foodDeliveryPartnerSession.create({
    data: { deliveryPartnerId, wentOnlineAt: new Date(wentOnlineAt), wentOfflineAt: wentOfflineAt && new Date(wentOfflineAt), durationMinutes: wentOfflineAt ? durationMinutes : null },
});
const log = (extra = {}) => listDutySessions({ from: DAY, to: DAY, search: tag, ...extra });
const names = (r) => r.sessions.map((s) => s.rider.name.replace(`${tag} `, '')).sort();

test.before(async () => {
    city = await prisma.foodCity.create({ data: { name: `${tag}pur`, nameKey: `${tag}pur`.toLowerCase(), state: 'AP' } });
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, zoneName: `${tag} Zone`, coordinates: testPatch(34).ring, cityId: city.id, city: city.name } });
    small = await prisma.foodZone.create({ data: { name: `${tag} Small`, coordinates: testPatch(35).ring, cityId: city.id, city: city.name, parentZoneId: zone.id } });
    inZone = await rider('Zoned', { zoneId: small.id });
    byCity = await rider('Typed', { city: city.name });
    elsewhere = await rider('Far', { city: 'Nowhere' });
    // 00:30 in India on DAY is still the 9th in UTC.
    await shift(inZone.id, '2025-04-09T19:00:00Z', '2025-04-09T20:00:00Z');
    await shift(byCity.id, `${DAY}T06:00:00Z`, `${DAY}T07:00:00Z`);
    await shift(elsewhere.id, `${DAY}T08:00:00Z`, `${DAY}T09:30:00Z`, 90);
    // 01:00 in India on the next day: not DAY.
    await shift(elsewhere.id, `${DAY}T19:30:00Z`, `${DAY}T20:30:00Z`);
});
test.after(async () => {
    await prisma.foodOrder.deleteMany({ where: { id: { in: made.orders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: made.riders } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: made.restaurants } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: made.users } } });
    await prisma.foodZone.delete({ where: { id: small.id } });
    await prisma.foodZone.delete({ where: { id: zone.id } });
    await prisma.foodCity.delete({ where: { id: city.id } });
    await prisma.$disconnect();
});

test('every rider by default, by India day, with totals over the whole filter', async () => {
    const all = await log();
    assert.deepEqual(names(all), ['Far', 'Typed', 'Zoned']);
    assert.deepEqual([all.summary.totalSessions, all.summary.riders, all.summary.totalMinutes, all.summary.onlineNow], [3, 3, 210, 0]);
    assert.equal(all.sessions.find((s) => s.rider.id === inZone.id).rider.zone, `${tag} Small`);
    const second = await log({ limit: 2, page: 2 });
    assert.deepEqual([second.sessions.length, second.summary.totalSessions, second.pagination.totalPages], [1, 3, 2]);
});

test('a rider still online counts in the range and up to now', async () => {
    const r = await rider('Open', { zoneId: zone.id });
    await shift(r.id, new Date(Date.now() - 30 * 60000));
    const now = await listDutySessions({ search: `${tag} Open` });
    assert.deepEqual([now.range.days, now.summary.onlineNow, now.sessions[0].isOpen], [7, 1, true]);
    assert.ok(now.sessions[0].durationMinutes >= 29 && now.summary.totalMinutes >= 29);
});

test('filters: name, phone, zone with its small zones, city', async () => {
    assert.deepEqual(names(await log({ search: `${tag} far` })), ['Far']);
    assert.deepEqual(names(await log({ search: byCity.phone })), ['Typed']);
    assert.deepEqual(names(await log({ zoneId: zone.id })), ['Typed', 'Zoned']);
    assert.deepEqual(names(await log({ cityId: city.id })), ['Typed', 'Zoned']);
    assert.deepEqual(names(await log({ zoneId: 'f'.repeat(24) })), [], 'a zone that does not exist matches nobody');
    await assert.rejects(() => log({ zoneId: 'x' }), /Invalid zoneId/);
    await assert.rejects(() => log({ from: '2025-04-11' }), /on or before/);
});

test('a sub-admin only sees the riders of their own cities', async () => {
    const scope = { adminId: 'a', cityIds: [city.id], cityNames: [city.name], zoneIds: [zone.id, small.id] };
    const mine = await runWithAdminScope(scope, () => log());
    assert.deepEqual(names(mine), ['Typed', 'Zoned']);
    assert.equal(mine.summary.totalSessions, 2);
    assert.deepEqual(resolveSubmenuFromRequest('/delivery/sessions'), { section: 'delivery_management', key: 'delivery-partners.duty-log' });
});

test('a restaurant can be added with no documents; a wrong PAN is still refused', async () => {
    const body = {
        restaurantName: `${tag} Rest`, ownerName: 'Asha', ownerPhone: uniquePhone('9'), zoneId: zone.id,
        openingTime: '09:00', closingTime: '22:00', gstRegistered: true,
        panNumber: '', nameOnPan: '', panImage: null, fssaiNumber: '', fssaiExpiry: '', fssaiImage: null,
        gstNumber: '', gstImage: null, accountNumber: '', ifscCode: '', accountHolderName: '', accountType: '',
    };
    const saved = await createRestaurantByAdmin(body);
    made.restaurants.push(String(saved.id || saved._id));
    assert.equal(saved.status, 'approved');
    await assert.rejects(() => createRestaurantByAdmin({ ...body, ownerPhone: uniquePhone('9'), panNumber: 'ABC' }), /PAN must be/);
});

test('live tracking gives the customer name before and after pickup', async () => {
    const user = await prisma.foodUser.create({ data: { name: `${tag} Meena`, phone: uniquePhone('7') } });
    made.users.push(user.id);
    const make = async (orderStatus, customerName) => {
        const o = await prisma.foodOrder.create({
            data: {
                userId: user.id, restaurantId: made.restaurants[0], order_id: `${tag}${orderStatus}`, orderStatus, customerName,
                dispatchDeliveryPartnerId: inZone.id, dispatchStatus: 'accepted', paymentMethod: 'cash',
                addrStreet: '1 St', addrCity: 'X', addrState: 'AP', subtotal: 100, total: 100,
            },
        });
        made.orders.push(o.id);
        return o.id;
    };
    const going = await make('preparing', 'Ravi');
    const dropping = await make('picked_up', '');
    const orders = await getRiderActiveOrders();
    const of = (id) => orders.find((o) => o.orderId === id);
    assert.deepEqual([of(going).customerName, of(going).stage, of(going).destination.name], ['Ravi', 'to_pickup', `${tag} Rest`]);
    assert.deepEqual([of(dropping).customerName, of(dropping).destination.name], [user.name, user.name], 'the account name when the order has none');
});
