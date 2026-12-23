import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../config/prisma.js';
import { testPatch } from '../../../utils/testGeo.js';
import { uniquePhone } from '../../../utils/testIds.js';
import { listApprovedRestaurants } from '../restaurant/services/restaurant.service.js';
import { createRestaurantFood, updateRestaurantFood } from '../restaurant/services/restaurantFood.service.js';
import { updateFood } from '../admin/services/adminFood.service.js';
import { MUST_TRY_LIMIT } from './mustTry.util.js';

/**
 * The restaurant's own "Must Try" pick: it and the admin set it per dish, at
 * most MUST_TRY_LIMIT, and the home feed sends exactly those names.
 */
const HERE = testPatch(54);
const created = [];

const makeRestaurant = async () => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `Must Try ${Date.now()}${created.length}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
            latitude: HERE.lat,
            longitude: HERE.lng,
        },
    });
    created.push(r.id);
    return r;
};
const dish = (restaurantId, name, extra = {}) =>
    prisma.foodItem.create({ data: { restaurantId, name, price: 100, approvalStatus: 'approved', ...extra } });

test.after(async () => {
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: created } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
});

test('the restaurant and the admin choose Must Try dishes, up to the limit', async () => {
    const r = await makeRestaurant();
    const dishes = [];
    for (let i = 0; i <= MUST_TRY_LIMIT; i++) dishes.push(await dish(r.id, `Dish ${i}`));

    const first = await updateRestaurantFood(r.id, dishes[0].id, { isMustTry: true });
    assert.equal(first.isMustTry, true);
    assert.equal(first.approvalStatus, 'approved', 'choosing Must Try does not send the dish back for approval');

    for (let i = 1; i < MUST_TRY_LIMIT; i++) await updateFood(dishes[i].id, { isMustTry: true });
    // Saving a chosen dish again is not a sixth one.
    await updateRestaurantFood(r.id, dishes[0].id, { isMustTry: true });

    await assert.rejects(
        () => updateRestaurantFood(r.id, dishes[MUST_TRY_LIMIT].id, { isMustTry: true }),
        /Up to 5 dishes/,
    );
    await assert.rejects(() => updateFood(dishes[MUST_TRY_LIMIT].id, { isMustTry: true }), /Up to 5 dishes/);
    await assert.rejects(
        () => createRestaurantFood(r.id, { name: 'New', price: 90, foodType: 'Veg', isMustTry: true }),
        /Up to 5 dishes/,
    );

    // Taking one off makes room.
    await updateFood(dishes[1].id, { isMustTry: false });
    const sixth = await updateRestaurantFood(r.id, dishes[MUST_TRY_LIMIT].id, { isMustTry: true });
    assert.equal(sixth.isMustTry, true);
});

test('the home feed sends the chosen dishes that customers can order', async () => {
    const r = await makeRestaurant();
    await dish(r.id, 'Plain Dal');
    await dish(r.id, 'Paneer Tikka', { isMustTry: true });
    await dish(r.id, 'Sold Out Biryani', { isMustTry: true, isAvailable: false });
    await dish(r.id, 'In Review Roll', { isMustTry: true, approvalStatus: 'pending' });
    const none = await makeRestaurant();
    await dish(none.id, 'Only Dish');

    const { restaurants } = await listApprovedRestaurants({ lat: HERE.lat, lng: HERE.lng, limit: 1000 });
    const byId = new Map(restaurants.map((x) => [x.id, x]));
    assert.deepEqual(byId.get(r.id).mustTryDishes, ['Paneer Tikka']);
    assert.deepEqual(byId.get(none.id).mustTryDishes, [], 'none chosen: the app falls back to its own pick');
});
