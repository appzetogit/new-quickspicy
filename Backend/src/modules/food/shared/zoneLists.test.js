import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../utils/testIds.js';
import { deliverabilityOfRestaurant, restaurantsInReach, zoneForCustomer } from './deliveryRadius.js';
import { listApprovedRestaurants } from '../restaurant/services/restaurant.service.js';

/**
 * Two branches 3 km apart, like Cumbum and B.Peta, with one kitchen registered
 * once in each. Without a radius of its own a restaurant is seen only inside its
 * zone; with one, the radius alone decides (client's rule, 30 Dec 2026).
 */
const KM = 1 / 111.2;
const LNG = 73.1;
const at = (km) => ({ lat: 11.4 + km * KM, lng: LNG });
const box = (fromKm, toKm) => [[fromKm, -2], [fromKm, 2], [toKm, 2], [toKm, -2]]
    .map(([n, e]) => ({ latitude: at(n).lat, longitude: LNG + e * KM }));

const tag = uniqueTag('ZL');
const zones = [];
const ids = {};
let north;
let south;

const restaurant = async (key, zoneId, km, deliveryRadiusKm = null) => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} ${key}`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId,
            latitude: at(km).lat, longitude: LNG, isAcceptingOrders: true, outsideHoursOverride: true, deliveryRadiusKm,
        },
    });
    ids[key] = r.id;
    await prisma.foodItem.create({ data: { restaurantId: r.id, name: 'Rice', price: 100, approvalStatus: 'approved', isAvailable: true } });
};

test.before(async () => {
    south = await prisma.foodZone.create({ data: { name: `${tag} South`, coordinates: box(-1.5, 1.5), isActive: true } });
    north = await prisma.foodZone.create({ data: { name: `${tag} North`, coordinates: box(1.5, 4.5), isActive: true } });
    zones.push(south.id, north.id);
    await restaurant('south', south.id, 0);
    await restaurant('north', north.id, 3);
    // The north kitchen, registered again for the south branch: same pin.
    await restaurant('north copy', south.id, 3);
    await restaurant('no zone', null, 1);
});

test.after(async () => {
    const all = Object.values(ids);
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: all } } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: { in: all } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: all } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: zones } } });
    await prisma.$disconnect();
});

const seen = async (km, extra = {}) => {
    const { distanceById } = await restaurantsInReach({ ...at(km), ...extra });
    return Object.keys(ids).filter((k) => distanceById.has(ids[k])).sort();
};

test('each side sees its own branch, and a kitchen in both only once', async () => {
    assert.deepEqual(await seen(0), ['no zone', 'north copy', 'south']);
    assert.deepEqual(await seen(3), ['no zone', 'north']);
});

test('just across the line the other branch is not shown, however near', async () => {
    assert.deepEqual(await seen(1.4), ['no zone', 'north copy', 'south']);
    assert.deepEqual(await seen(1.6), ['no zone', 'north']);
});

test('past the edge of every zone, no zone restaurant is shown', async () => {
    assert.deepEqual(await seen(-1.6), ['no zone']);
    assert.equal(await zoneForCustomer(at(-1.6).lat, LNG), null, 'the app is told: out of service');
    assert.equal((await deliverabilityOfRestaurant(ids.south, at(-1.6).lat, LNG)).isDeliverable, false);
    assert.match((await deliverabilityOfRestaurant(ids.south, at(-1.6).lat, LNG)).notDeliverableReason, /only inside its own area/);
    assert.equal((await deliverabilityOfRestaurant(ids.south, at(1.4).lat, LNG)).isDeliverable, true);
});

test('a radius of its own decides alone: over the line, past every zone, and past the fee bands', async () => {
    await prisma.foodRestaurant.update({ where: { id: ids.south }, data: { deliveryRadiusKm: 12 } });
    try {
        assert.deepEqual(await seen(3), ['no zone', 'north', 'south'], 'seen from the other zone');
        assert.ok((await seen(-11)).includes('south'), 'seen 11 km out, in no zone');
        assert.equal((await zoneForCustomer(at(-11).lat, LNG))?.id, south.id);
        assert.equal((await deliverabilityOfRestaurant(ids.south, at(-11).lat, LNG)).isDeliverable, true);
        assert.ok(!(await seen(-13)).includes('south'));

        await prisma.foodRestaurant.update({ where: { id: ids.south }, data: { deliveryRadiusKm: 1 } });
        assert.ok(!(await seen(1.4)).includes('south'), 'a small radius narrows inside the zone too');
    } finally {
        await prisma.foodRestaurant.update({ where: { id: ids.south }, data: { deliveryRadiusKm: null } });
    }
});

test('the restaurant list, out-of-range ones included, stays in the zone', async () => {
    const { restaurants } = await listApprovedRestaurants({ ...at(3), limit: 1000, includeOutOfRange: 'true' });
    const mine = restaurants.filter((r) => r.name.startsWith(tag)).map((r) => r.name.slice(tag.length + 1)).sort();
    assert.deepEqual(mine, ['no zone', 'north']);
});
