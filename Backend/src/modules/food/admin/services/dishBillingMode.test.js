import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { setRestaurantBillingMode, fillItemCommissions, upsertItemCommission, getCommissionOverview } from './adminCommission.service.js';
import { createFood, updateFood } from './adminFood.service.js';
import { getRestaurantCommissionSnapshot } from '../../orders/services/foodTransaction.service.js';

/** A restaurant pays by its own rate or by dish rates, never a mix. */
const restaurants = [];

const setup = async () => {
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: uniqueTag('Bill'), ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved' },
    });
    restaurants.push(r.id);
    await prisma.foodRestaurantCommission.create({ data: { restaurantId: r.id, commissionType: 'percentage', commissionValue: 10, status: true } });
    const dish = (name) => prisma.foodItem.create({ data: { restaurantId: r.id, name, price: 100, approvalStatus: 'approved' } });
    return { r, a: await dish('A'), b: await dish('B'), dish };
};
const charge = async (r, ...dishes) => (await getRestaurantCommissionSnapshot({
    restaurantId: r.id, subtotal: 100 * dishes.length, items: dishes.map((d) => ({ itemId: d.id, price: 100, quantity: 1 })),
})).commissionAmount;

test.after(async () => {
    const where = { restaurantId: { in: restaurants } };
    await prisma.foodItemCommission.deleteMany({ where });
    await prisma.foodItem.deleteMany({ where });
    await prisma.foodRestaurantCommission.deleteMany({ where });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: restaurants } } });
    await prisma.$disconnect();
});

test('on the restaurant rate, dish rates are ignored', async () => {
    const { r, a, b } = await setup();
    await upsertItemCommission(r.id, a.id, { commissionValue: 50 });
    assert.equal(await charge(r, a, b), 20);
});

test('per dish needs a rate on every dish, then ignores the restaurant rate', async () => {
    const { r, a, b, dish } = await setup();
    await upsertItemCommission(r.id, a.id, { commissionValue: 20 });
    await assert.rejects(setRestaurantBillingMode(r.id, 'commission_dish'), /1 dish has no commission rate/);

    assert.deepEqual(await fillItemCommissions(r.id, { commissionType: 'percentage', commissionValue: 5 }), { updated: 1 });
    await setRestaurantBillingMode(r.id, 'commission_dish');
    const late = await dish('Late');
    assert.equal(await charge(r, a, b), 25, '20% of A, 5% of B; the 20 was not overwritten');
    assert.equal(await charge(r, late), 0, 'never the restaurant rate');
    const { overview } = await getCommissionOverview();
    assert.equal(overview[r.id].totalDishes - overview[r.id].dishRates, 1, 'the screen shows the one without a rate');
});

test('a rate switched off counts as none, and filling turns it on', async () => {
    const { r, a, b } = await setup();
    await upsertItemCommission(r.id, a.id, { commissionValue: 20, status: false });
    await upsertItemCommission(r.id, b.id, { commissionValue: 20 });
    await assert.rejects(setRestaurantBillingMode(r.id, 'commission_dish'), /no commission rate/);
    await fillItemCommissions(r.id, { commissionValue: 7 });
    await setRestaurantBillingMode(r.id, 'commission_dish');
    assert.equal(await charge(r, a, b), 27);
});

test('per dish, a dish cannot be added without a rate or lose its rate', async () => {
    const { r, a, dish } = await setup();
    await fillItemCommissions(r.id, { commissionValue: 5 });
    await setRestaurantBillingMode(r.id, 'commission_dish');
    await assert.rejects(upsertItemCommission(r.id, a.id, { clear: true }), /needs its own commission rate/);
    await assert.rejects(updateFood(a.id, { name: 'Renamed', commission: null }), /needs its own commission rate/);
    assert.equal((await prisma.foodItem.findUnique({ where: { id: a.id } })).name, 'A', 'nothing half saved');

    const before = await prisma.foodItem.count({ where: { restaurantId: r.id } });
    await assert.rejects(createFood({ restaurantId: r.id, name: 'New', price: 100, categoryName: 'X', commission: null }));
    assert.equal(await prisma.foodItem.count({ where: { restaurantId: r.id } }), before);

    // One the restaurant added itself has none yet; other edits still work.
    const own = await dish('Own');
    await updateFood(own.id, { name: 'Own 2', commission: null });
    assert.equal((await prisma.foodItem.findUnique({ where: { id: own.id } })).name, 'Own 2');
});

test('a blank or impossible rate is refused', async () => {
    const { r } = await setup();
    await assert.rejects(fillItemCommissions(r.id, { commissionValue: '' }), /zero or more/);
    await assert.rejects(fillItemCommissions(r.id, { commissionValue: 120 }), /cannot exceed 100/);
});
