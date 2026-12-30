import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../config/prisma.js';
import { testPatch } from '../../../utils/testGeo.js';
import { uniquePhone } from '../../../utils/testIds.js';
import { deliverabilityOfRestaurant, outOfRangeMessage, zoneForCustomer } from './deliveryRadius.js';
import { detectZonePublicController, serviceStatusPublicController } from '../landing/controllers/zonePublic.controller.js';
import { resolveBannerZoneId } from '../landing/services/bannerRestaurant.service.js';
import { listApprovedRestaurants } from '../restaurant/services/restaurant.service.js';
import { searchUnified } from '../search/services/search.service.js';
import { searchDishRestaurants } from '../search/services/dishSearch.service.js';
import { addUserCartItem } from '../user/services/userCart.service.js';

/**
 * ?includeOutOfRange=true: the customer's zone's restaurants that cannot
 * deliver to them are listed greyed out, after the ones that can.
 *
 * One zone ~44 km across, fee bands to 10 km. The customer is 2 km north of
 * the centre. 0.009 degrees of latitude is about 1 km.
 *  - near: at the centre, 2 km away: delivers.
 *  - ownRadius: 6 km away, its own radius 5 km: does not.
 *  - pastBands: 17 km away, past the zone's 10 km bands: does not.
 */
const AREA = testPatch(27);
const customer = { lat: AREA.lat + 0.018, lng: AREA.lng };
const stamp = `${Date.now()}`;
const DISH = `Oorpaneer${stamp}`;
const made = { restaurants: [], zone: null, fees: null };
let near; let ownRadius; let pastBands;

const makeRestaurant = async (name, data) => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `OOR ${name} ${stamp}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
            zoneId: made.zone.id,
            ...data,
        },
    });
    made.restaurants.push(r.id);
    await prisma.foodItem.create({
        data: { restaurantId: r.id, name: DISH, price: 100, approvalStatus: 'approved', isAvailable: true },
    });
    return r;
};

test.before(async () => {
    made.zone = await prisma.foodZone.create({
        data: {
            name: `OOR Zone ${stamp}`,
            isActive: true,
            coordinates: [
                { latitude: AREA.lat - 0.2, longitude: AREA.lng - 0.2 },
                { latitude: AREA.lat - 0.2, longitude: AREA.lng + 0.2 },
                { latitude: AREA.lat + 0.2, longitude: AREA.lng + 0.2 },
                { latitude: AREA.lat + 0.2, longitude: AREA.lng - 0.2 },
            ],
        },
    });
    made.fees = await prisma.foodFeeSettings.create({ data: { zoneId: made.zone.id, isActive: true } });
    await prisma.deliveryFeeBand.create({
        data: { feeSettingsId: made.fees.id, minDistanceKm: 0, maxDistanceKm: 10, fee: 10, feePerKm: 7 },
    });
    near = await makeRestaurant('Near', { latitude: AREA.lat, longitude: AREA.lng });
    ownRadius = await makeRestaurant('Own', { latitude: AREA.lat + 0.072, longitude: AREA.lng, deliveryRadiusKm: 5 });
    pastBands = await makeRestaurant('Far', { latitude: AREA.lat - 0.135, longitude: AREA.lng });
});

test.after(async () => {
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: made.restaurants } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: made.restaurants } } });
    if (made.fees) await prisma.foodFeeSettings.delete({ where: { id: made.fees.id } });
    if (made.zone) await prisma.foodZone.delete({ where: { id: made.zone.id } });
    await prisma.$disconnect();
});

const mine = (rows) => rows.filter((r) => made.restaurants.includes(r.id));

test('without the flag, only restaurants that deliver are listed, as before', async () => {
    const { restaurants } = await listApprovedRestaurants({ ...customer, limit: 1000 });
    const ids = mine(restaurants).map((r) => r.id);
    assert.deepEqual(ids, [near.id]);
    assert.equal('isDeliverable' in mine(restaurants)[0], false, 'older apps get the same fields as before');
});

test('with the flag, the zone\'s out-of-range restaurants come after, flagged with the reason', async () => {
    const { restaurants } = await listApprovedRestaurants({ ...customer, includeOutOfRange: 'true', limit: 1000 });
    const rows = mine(restaurants);
    assert.deepEqual(rows.map((r) => r.id).sort(), [near.id, ownRadius.id, pastBands.id].sort());

    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get(near.id).isDeliverable, true);
    assert.equal(byId.get(near.id).notDeliverableReason, null);

    const own = byId.get(ownRadius.id);
    assert.equal(own.isDeliverable, false);
    assert.equal(own.deliveryLimitKm, 5);
    assert.ok(own.distanceKm > 5.5 && own.distanceKm < 6.5, `distance ${own.distanceKm}`);
    assert.match(own.notDeliverableReason, /^You're 6\.\d km away; OOR Own .* delivers within 5 km\.$/);

    const far = byId.get(pastBands.id);
    assert.equal(far.isDeliverable, false);
    assert.ok(far.deliveryLimitKm <= 10, 'never more than the zone\'s widest band');

    // Every restaurant that delivers comes before every one that does not.
    const firstOut = restaurants.findIndex((r) => r.isDeliverable === false);
    const lastIn = restaurants.map((r) => r.isDeliverable).lastIndexOf(true);
    assert.ok(lastIn < firstOut, 'deliverable first');
});

const ask = async (controller, query) => {
    let body;
    const res = { status: () => res, json: (b) => { body = b; return res; } };
    await controller({ query }, res, (err) => { throw err; });
    return body.data;
};

test('a customer no restaurant reaches is out of service and sees nothing', async () => {
    const outside = { lat: AREA.lat + 0.25, lng: AREA.lng };
    assert.equal(await zoneForCustomer(outside.lat, outside.lng), null);
    assert.equal((await ask(detectZonePublicController, outside)).status, 'OUT_OF_SERVICE');
    const { restaurants } = await listApprovedRestaurants({ ...outside, includeOutOfRange: 'true', limit: 1000 });
    assert.deepEqual(mine(restaurants), []);
});

test('a customer outside the zone is served only by a restaurant whose own radius reaches them', async () => {
    const full = made.zone.coordinates;
    // Shrink the zone to a few streets around the near restaurant.
    const d = 0.002;
    await prisma.foodZone.update({
        where: { id: made.zone.id },
        data: {
            coordinates: [[-d, -d], [-d, d], [d, d], [d, -d]].map(([a, b]) => ({ latitude: AREA.lat + a, longitude: AREA.lng + b })),
        },
    });
    try {
        // 2 km away, within the fee bands, but no radius of its own: zone only.
        assert.equal((await ask(detectZonePublicController, customer)).status, 'OUT_OF_SERVICE');
        assert.deepEqual(mine((await listApprovedRestaurants({ ...customer, limit: 1000 })).restaurants), []);

        await prisma.foodRestaurant.update({ where: { id: near.id }, data: { deliveryRadiusKm: 3 } });
        const inService = await ask(detectZonePublicController, customer);
        assert.deepEqual(
            [inService.status, inService.zoneId, inService.matchedBy],
            ['IN_SERVICE', made.zone.id, 'delivery_radius'],
        );
        assert.equal((await ask(serviceStatusPublicController, customer)).zoneId, made.zone.id);
        assert.ok((await resolveBannerZoneId(customer)).includes(made.zone.id));

        // Only the restaurant that reaches them, even with out-of-range ones asked for.
        const { restaurants } = await listApprovedRestaurants({ ...customer, includeOutOfRange: 'true', limit: 1000 });
        const flags = new Map(mine(restaurants).map((r) => [r.id, r.isDeliverable]));
        assert.deepEqual([flags.get(near.id), flags.get(ownRadius.id), flags.get(pastBands.id)], [true, undefined, undefined]);

        // Placing a restaurant still needs a point inside the boundary.
        assert.equal((await ask(detectZonePublicController, { ...customer, exact: 'true' })).status, 'OUT_OF_SERVICE');

        // A switched-off zone serves nobody.
        await prisma.foodZone.update({ where: { id: made.zone.id }, data: { isActive: false } });
        assert.equal(await zoneForCustomer(customer.lat, customer.lng), null);
    } finally {
        await prisma.foodRestaurant.update({ where: { id: near.id }, data: { deliveryRadiusKm: null } });
        await prisma.foodZone.update({ where: { id: made.zone.id }, data: { coordinates: full, isActive: true } });
    }
    assert.equal((await ask(detectZonePublicController, customer)).matchedBy, 'zone');
});

test('the restaurant page answers for one restaurant', async () => {
    const own = await deliverabilityOfRestaurant(ownRadius.id, customer.lat, customer.lng);
    assert.equal(own.isDeliverable, false);
    assert.equal(own.deliveryLimitKm, 5);
    const ok = await deliverabilityOfRestaurant(near.id, customer.lat, customer.lng);
    assert.equal(ok.isDeliverable, true);
    assert.equal(await deliverabilityOfRestaurant(near.id, '', ''), null, 'no point: unknown, not no');
});

test('adding to the cart from a restaurant that cannot deliver is refused when the point is sent', async () => {
    const food = await prisma.foodItem.findFirst({ where: { restaurantId: ownRadius.id } });
    const userId = 'a'.repeat(24);
    await assert.rejects(
        addUserCartItem(userId, ownRadius.id, { itemId: food.id, quantity: 1, ...customer }),
        /delivers within 5 km/,
    );
});

test('search and dish search flag them the same way', async () => {
    const unified = await searchUnified({ q: `OOR`, ...customer, includeOutOfRange: 'true', limit: 50 });
    const rows = mine(unified.data.restaurants);
    assert.ok(rows.some((r) => r.id === ownRadius.id && r.isDeliverable === false));
    assert.ok(rows.some((r) => r.id === near.id && r.isDeliverable === true));
    const plain = await searchUnified({ q: `OOR`, ...customer, limit: 50 });
    assert.ok(!mine(plain.data.restaurants).some((r) => r.id === ownRadius.id));

    const dish = await searchDishRestaurants({ q: DISH, ...customer, includeOutOfRange: 'true', openOnly: 'false' });
    const cards = dish.restaurants.map((r) => r.restaurant || r);
    const ids = new Map(cards.map((c) => [c.id, c]));
    assert.equal(ids.get(ownRadius.id)?.isDeliverable, false);
    assert.equal(ids.get(near.id)?.isDeliverable, true);
});

test('the message reads naturally', () => {
    assert.equal(
        outOfRangeMessage({ restaurantName: 'Biryani House', distanceKm: 7.24, limitKm: 5 }),
        "You're 7.2 km away; Biryani House delivers within 5 km.",
    );
    assert.equal(
        outOfRangeMessage({ restaurantName: '', distanceKm: 3, limitKm: 2.5 }),
        "You're 3.0 km away; This restaurant delivers within 2.5 km.",
    );
});
