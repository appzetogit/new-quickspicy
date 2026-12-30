import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { config } from '../../../../config/env.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { calculateOrder } from './order.service.js';
import { restaurantsInReach } from '../../shared/deliveryRadius.js';

/**
 * The restaurant lists and checkout must agree: a restaurant a customer sees
 * can be ordered from, and one they cannot order from is not shown.
 *
 * Both decide on the straight-line distance against the restaurant's own
 * radius (else the platform's). The fee still follows the charged (road)
 * distance. A road route longer than the radius used to refuse at checkout a
 * restaurant the list had shown.
 */
const KM_PER_DEG_LAT = 111.2;
// Far from every other test's map patch.
const BASE = { lat: 12.5, lng: 74.2 };
const at = (kmNorth) => ({ lat: BASE.lat + kmNorth / KM_PER_DEG_LAT, lng: BASE.lng });

let tag;
let userId;
const created = { restaurants: [], foods: [], users: [] };
let roadKm = null; // what the fake Routes API answers; null = no route
const realFetch = globalThis.fetch;
const realKey = config.googleMapsApiKey;

const makeRestaurant = async (name, point, radiusKm) => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} ${name}`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            latitude: point.lat, longitude: point.lng, isAcceptingOrders: true, outsideHoursOverride: true,
            deliveryRadiusKm: radiusKm,
        },
    });
    created.restaurants.push(r.id);
    const food = await prisma.foodItem.create({
        data: { restaurantId: r.id, name: `${tag} Rice`, price: 200, approvalStatus: 'approved', isAvailable: true },
    });
    created.foods.push(food.id);
    return { restaurant: r, foodId: food.id };
};

const quote = (restaurantId, foodId) => calculateOrder(userId, {
    restaurantId,
    items: [{ itemId: foodId, quantity: 1 }],
    deliveryAddress: {
        label: 'Home', fullName: 'Test Customer', street: '1 Test Street', city: 'Test', state: 'KA',
        zipCode: '560001', phone: uniquePhone('5'), latitude: BASE.lat, longitude: BASE.lng,
    },
    paymentMethod: 'cash',
});

test.before(async () => {
    tag = uniqueTag('Rad');
    const user = await prisma.foodUser.create({ data: { name: `${tag} User`, phone: uniquePhone('5') } });
    created.users.push(user.id);
    userId = user.id;
    // A fake Google Routes API, so the road distance can differ from the straight line.
    config.googleMapsApiKey = 'test-key';
    globalThis.fetch = async (url, opts) => {
        if (String(url).includes('routes.googleapis.com')) {
            const body = roadKm == null ? { routes: [] } : { routes: [{ distanceMeters: Math.round(roadKm * 1000), duration: '900s' }] };
            return { ok: roadKm != null, status: roadKm == null ? 404 : 200, json: async () => body };
        }
        return realFetch(url, opts);
    };
});

test.after(async () => {
    globalThis.fetch = realFetch;
    config.googleMapsApiKey = realKey;
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
});

test('inside the radius: listed and orderable, even when the road route is longer than the radius', async () => {
    const { restaurant, foodId } = await makeRestaurant('Near', at(4), 5);
    roadKm = 5.8; // longer than the 5 km radius, under 1.5x the straight line

    const { distanceById } = await restaurantsInReach({ lat: BASE.lat, lng: BASE.lng });
    assert.ok(distanceById.has(restaurant.id), 'listed for the customer');

    const result = await quote(restaurant.id, foodId);
    assert.ok(result?.pricing, 'priced, not refused');
    // The fee follows the charged distance (road, capped at 1.5x straight).
    assert.equal(result.pricing.deliveryFeeBreakdown.distanceKm, 5.8, 'charged on the road distance');
});

test('beyond the radius: neither listed nor orderable, with a clear message', async () => {
    const { restaurant, foodId } = await makeRestaurant('Far', at(6.5), 5);
    roadKm = 7.5;
    const { distanceById } = await restaurantsInReach({ lat: BASE.lat, lng: BASE.lng });
    assert.equal(distanceById.has(restaurant.id), false, 'not listed');
    await assert.rejects(() => quote(restaurant.id, foodId), /6\.5 km away and delivers within 5 km/);
});

test("a restaurant's own wider radius reaches further than a narrow one", async () => {
    const { restaurant, foodId } = await makeRestaurant('Wide', at(8), 10);
    roadKm = 9.5;
    const { distanceById } = await restaurantsInReach({ lat: BASE.lat, lng: BASE.lng });
    assert.ok(distanceById.has(restaurant.id));
    assert.ok((await quote(restaurant.id, foodId))?.pricing);
});

test('no road route (Maps down): decided on the straight line, as the list does', async () => {
    const { restaurant, foodId } = await makeRestaurant('NoRoute', at(4.5), 5);
    roadKm = null;
    const { distanceById } = await restaurantsInReach({ lat: BASE.lat, lng: BASE.lng });
    assert.ok(distanceById.has(restaurant.id));
    assert.ok((await quote(restaurant.id, foodId))?.pricing);
});

test('exactly on the radius is inside', async () => {
    const { restaurant, foodId } = await makeRestaurant('Edge', at(4.99), 5);
    roadKm = 6;
    const { distanceById } = await restaurantsInReach({ lat: BASE.lat, lng: BASE.lng });
    assert.ok(distanceById.has(restaurant.id));
    assert.ok((await quote(restaurant.id, foodId))?.pricing);
});

test('no radius of its own: checkout takes only customers inside the zone', async (t) => {
    const { restaurant, foodId } = await makeRestaurant('Zoned', at(1), null);
    const box = (south, north) => [[south, -0.02], [south, 0.02], [north, 0.02], [north, -0.02]]
        .map(([km, e]) => ({ latitude: at(km).lat, longitude: BASE.lng + e }));
    const zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: box(0.5, 2), isActive: true } });
    t.after(async () => {
        await prisma.foodRestaurant.update({ where: { id: restaurant.id }, data: { zoneId: null } });
        await prisma.foodZone.delete({ where: { id: zone.id } });
    });
    await prisma.foodRestaurant.update({ where: { id: restaurant.id }, data: { zoneId: zone.id } });
    roadKm = 1.2;

    // The customer is 1 km from the restaurant but outside its zone.
    await assert.rejects(() => quote(restaurant.id, foodId), /delivers only inside its own area/);

    // The restaurant's own radius overrides the zone line.
    await prisma.foodRestaurant.update({ where: { id: restaurant.id }, data: { deliveryRadiusKm: 3 } });
    assert.ok((await quote(restaurant.id, foodId))?.pricing);

    // Zone redrawn to take the customer in, no radius: allowed.
    await prisma.foodRestaurant.update({ where: { id: restaurant.id }, data: { deliveryRadiusKm: null } });
    await prisma.foodZone.update({ where: { id: zone.id }, data: { coordinates: box(-1, 2) } });
    assert.ok((await quote(restaurant.id, foodId))?.pricing);
});
