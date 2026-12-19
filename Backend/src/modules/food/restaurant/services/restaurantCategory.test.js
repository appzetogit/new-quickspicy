import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import {
    listRestaurantCategories,
    listPublicCategories,
    createRestaurantCategory,
    updateRestaurantCategory,
    deleteRestaurantCategory,
} from './restaurantCategory.service.js';
import { createRestaurantFood, updateRestaurantFood } from './restaurantFood.service.js';
import { getCategoryStats, sameNameCategoryIds } from '../../shared/categoryWorkflow.js';
import { uniquePhone } from '../../../../utils/testIds.js';

/**
 * The category/dish cluster.
 *
 * The visibility rules are the fiddly part: a restaurant sees approved global
 * categories plus its own at any approval state, and the menu-builder picker
 * (compact) additionally hides its own unapproved ones. Getting that wrong
 * leaks one restaurant's private categories into another's menu builder.
 */
const created = { restaurants: [], categories: [], foods: [] };

const makeRestaurant = async (overrides = {}) => {
    const restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `Cat Test ${Date.now()}${created.restaurants.length}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
            ...overrides,
        },
    });
    created.restaurants.push(restaurant.id);
    return restaurant;
};

const makeCategory = async (data) => {
    const category = await prisma.foodCategory.create({ data });
    created.categories.push(category.id);
    return category;
};

test.after(async () => {
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: created.restaurants } } });
    await prisma.foodCategory.deleteMany({ where: { id: { in: created.categories } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.$disconnect();
});

test('a restaurant sees approved global categories and its own', async () => {
    const mine = await makeRestaurant();
    const other = await makeRestaurant();

    const global = await makeCategory({
        name: `Global ${Date.now()}`, approvalStatus: 'approved', isApproved: true,
    });
    const pendingGlobal = await makeCategory({
        name: `Pending Global ${Date.now()}`, approvalStatus: 'pending', isApproved: false,
    });
    const ownPending = await makeCategory({
        name: `Mine ${Date.now()}`, restaurantId: mine.id, createdByRestaurantId: mine.id,
        approvalStatus: 'pending', isApproved: false,
    });
    const theirs = await makeCategory({
        name: `Theirs ${Date.now()}`, restaurantId: other.id, createdByRestaurantId: other.id,
        approvalStatus: 'approved', isApproved: true,
    });

    const { categories } = await listRestaurantCategories(mine.id, { limit: 1000 });
    const ids = new Set(categories.map((c) => c._id));

    assert.ok(ids.has(global.id), 'approved global categories are shared');
    assert.ok(ids.has(ownPending.id), 'its own pending category is visible in the manage list');
    assert.ok(!ids.has(pendingGlobal.id), 'an unapproved global category is not shared yet');
    assert.ok(!ids.has(theirs.id), "another restaurant's private category must never appear");

    // 178: ownOnly lists just its own, each editable and deletable.
    const own = await listRestaurantCategories(mine.id, { mine: 'true', includeInactive: 'true' });
    assert.deepEqual(own.categories.map((c) => c._id), [ownPending.id]);
    assert.equal(own.categories[0].canEdit, true);
    assert.equal(own.categories[0].canDelete, true);
});

test('the compact picker hides the restaurant\'s own unapproved categories', async () => {
    const mine = await makeRestaurant();
    const approved = await makeCategory({
        name: `Ready ${Date.now()}`, restaurantId: mine.id, createdByRestaurantId: mine.id,
        approvalStatus: 'approved', isApproved: true,
    });
    const pending = await makeCategory({
        name: `Waiting ${Date.now()}`, restaurantId: mine.id, createdByRestaurantId: mine.id,
        approvalStatus: 'pending', isApproved: false,
    });

    const { categories } = await listRestaurantCategories(mine.id, { compact: 'true' });
    const ids = new Set(categories.map((c) => c._id));

    assert.ok(ids.has(approved.id));
    // Offering it would let a dish be filed under a category customers cannot see.
    assert.ok(!ids.has(pending.id), 'an unapproved category is not selectable');
});

test('a pure veg restaurant cannot create a non-veg category', async () => {
    const veg = await makeRestaurant({ pureVegRestaurant: true });

    await assert.rejects(
        () => createRestaurantCategory(veg.id, { name: 'Chicken', foodTypeScope: 'Non-Veg' }),
        /only create veg categories/,
    );

    const ok = await createRestaurantCategory(veg.id, { name: 'Paneer', foodTypeScope: 'Veg' });
    created.categories.push(ok.id);
    assert.equal(ok.approvalStatus, 'pending', 'a new category starts unapproved');
});

test('editing a visible field sends the category back for approval', async () => {
    const mine = await makeRestaurant();
    const category = await createRestaurantCategory(mine.id, {
        name: 'Starters', foodTypeScope: 'Both',
    });
    created.categories.push(category.id);

    await prisma.foodCategory.update({
        where: { id: category.id },
        data: { approvalStatus: 'approved', isApproved: true, approvedAt: new Date() },
    });

    const updated = await updateRestaurantCategory(mine.id, category.id, { name: 'Appetisers' });
    assert.equal(updated.approvalStatus, 'pending');
    // undefined would mean "leave alone" to Prisma, so the stale approval
    // timestamp had to be written as null explicitly.
    assert.equal(updated.approvedAt, null, 'the old approval timestamp is cleared');
});

test('a category in use cannot be deleted', async () => {
    const mine = await makeRestaurant();
    const category = await makeCategory({
        name: `Used ${Date.now()}`, restaurantId: mine.id, createdByRestaurantId: mine.id,
        approvalStatus: 'approved', isApproved: true,
    });

    const food = await createRestaurantFood(mine.id, {
        name: 'Fries', price: 99, categoryId: category.id, foodType: 'Veg',
    });
    created.foods.push(food.id);

    await assert.rejects(
        () => deleteRestaurantCategory(mine.id, category.id),
        /has items/,
    );

    await prisma.foodItem.delete({ where: { id: food.id } });
    assert.deepEqual(await deleteRestaurantCategory(mine.id, category.id), { id: category.id });
});

test('a dish cannot be filed under a category that rejects its diet', async () => {
    const mine = await makeRestaurant();
    const vegOnly = await makeCategory({
        name: `Veg Only ${Date.now()}`, restaurantId: mine.id, createdByRestaurantId: mine.id,
        approvalStatus: 'approved', isApproved: true, foodTypeScope: 'Veg',
    });

    await assert.rejects(
        () => createRestaurantFood(mine.id, {
            name: 'Chicken Roll', price: 150, categoryId: vegOnly.id, foodType: 'Non-Veg',
        }),
        /cannot accept Non-Veg food/,
    );
});

test('editing variants keeps the ids of the ones that stayed', async () => {
    const mine = await makeRestaurant();
    const food = await createRestaurantFood(mine.id, {
        name: 'Pizza',
        foodType: 'Veg',
        variants: [
            { name: 'Small', price: 199 },
            { name: 'Large', price: 349 },
        ],
    });
    created.foods.push(food.id);

    assert.equal(food.variants.length, 2);
    assert.equal(Number(food.price), 199, 'the dish is priced from its cheapest variant');

    const small = food.variants.find((v) => v.name === 'Small');

    const updated = await updateRestaurantFood(mine.id, food.id, {
        variants: [
            { id: small.id, name: 'Small', price: 219 },
            { name: 'Family', price: 499 },
        ],
    });

    const names = updated.variants.map((v) => v.name).sort();
    assert.deepEqual(names, ['Family', 'Small'], 'Large was dropped, Family added');

    const keptSmall = updated.variants.find((v) => v.name === 'Small');
    // Replacing the set wholesale would reissue every id, and a cart already
    // holding one would fail checkout with "that size no longer exists".
    assert.equal(keptSmall.id, small.id, 'an edited variant keeps its id');
    assert.equal(Number(keptSmall.price), 219);
    assert.equal(Number(updated.price), 219, 'the dish reprices to the new cheapest');
});

test('changing a dish sends it back for approval', async () => {
    const mine = await makeRestaurant();
    const food = await createRestaurantFood(mine.id, { name: 'Momos', price: 120 });
    created.foods.push(food.id);

    await prisma.foodItem.update({
        where: { id: food.id },
        data: { approvalStatus: 'approved', approvedAt: new Date(), rejectionReason: 'stale' },
    });

    const updated = await updateRestaurantFood(mine.id, food.id, { price: 140 });
    assert.equal(updated.approvalStatus, 'pending');
    assert.equal(updated.approvedAt, null);
    assert.equal(updated.rejectionReason, '');
});

test('a dish in a switched-off category can still be edited, moved and cleared', async () => {
    const mine = await makeRestaurant();
    const old = await makeCategory({ name: `Old ${Date.now()}`, approvalStatus: 'approved', isApproved: true, restaurantId: mine.id });
    const next = await makeCategory({ name: `Next ${Date.now()}`, approvalStatus: 'approved', isApproved: true, restaurantId: mine.id });
    const food = await createRestaurantFood(mine.id, { name: 'Roll', price: 80, categoryId: old.id, foodType: 'Veg' });
    created.foods.push(food.id);
    await prisma.foodCategory.update({ where: { id: old.id }, data: { isActive: false } });

    const priced = await updateRestaurantFood(mine.id, food.id, { price: 90, categoryId: old.id, categoryName: old.name, foodType: 'Veg' });
    assert.equal(Number(priced.price), 90);
    assert.equal((await prisma.foodItem.findUnique({ where: { id: food.id } })).categoryId, old.id);

    await updateRestaurantFood(mine.id, food.id, { categoryId: next.id });
    assert.equal((await prisma.foodItem.findUnique({ where: { id: food.id } })).categoryId, next.id);
    await assert.rejects(updateRestaurantFood(mine.id, food.id, { categoryId: old.id }), /Category not found/);

    await updateRestaurantFood(mine.id, food.id, { categoryId: '' });
    const cleared = await prisma.foodItem.findUnique({ where: { id: food.id } });
    assert.deepEqual([cleared.categoryId, cleared.categoryName], [null, '']);
});

test('toggling availability back on clears the scheduled restock', async () => {
    const mine = await makeRestaurant();
    const food = await createRestaurantFood(mine.id, { name: 'Soup', price: 80 });
    created.foods.push(food.id);

    const off = await updateRestaurantFood(mine.id, food.id, {
        isAvailable: false,
        stockOffMode: 'next-business-day',
        stockResumeAt: new Date(Date.now() + 86400000).toISOString(),
    });
    assert.equal(off.isAvailable, false);
    assert.equal(off.stockOffMode, 'next_business_day', 'the hyphenated input maps to the enum');
    assert.ok(off.stockResumeAt);

    const on = await updateRestaurantFood(mine.id, food.id, { isAvailable: true });
    assert.equal(on.isAvailable, true);
    // Left set, a maintenance job would switch the dish off again later.
    assert.equal(on.stockResumeAt, null);
    assert.equal(on.stockOffMode, null);
});

test('public categories only list ones with an approved dish', async () => {
    const mine = await makeRestaurant();
    const empty = await makeCategory({
        name: `Empty ${Date.now()}`, approvalStatus: 'approved', isApproved: true,
    });
    const stocked = await makeCategory({
        name: `Stocked ${Date.now()}`, approvalStatus: 'approved', isApproved: true,
    });

    const food = await createRestaurantFood(mine.id, {
        name: 'Biryani', price: 250, categoryId: stocked.id,
    });
    created.foods.push(food.id);
    await prisma.foodItem.update({
        where: { id: food.id },
        data: { approvalStatus: 'approved' },
    });

    const { categories } = await listPublicCategories({ limit: 1000 });
    const ids = new Set(categories.map((c) => c._id));

    assert.ok(ids.has(stocked.id));
    // An empty category is a tab that opens onto nothing.
    assert.ok(!ids.has(empty.id), 'a category with no approved dish is not public');
});

test("near a customer, restaurants' own categories are listed once per name, with a dish photo", async () => {
    const spot = { latitude: 8.0881, longitude: 77.5385 };
    const a = await makeRestaurant(spot);
    const b = await makeRestaurant(spot);
    const word = `Zzcurry${Date.now()}`;
    const own = async (restaurant, name, extra = {}) => {
        const category = await makeCategory({
            name, restaurantId: restaurant.id, createdByRestaurantId: restaurant.id,
            approvalStatus: 'approved', isApproved: true, ...extra,
        });
        const food = await prisma.foodItem.create({
            data: {
                name: 'Dish', price: 100, restaurantId: restaurant.id, categoryId: category.id, categoryName: name,
                approvalStatus: 'approved', image: `https://x.test/${restaurant.id}.webp`,
            },
        });
        created.foods.push(food.id);
        return category;
    };
    const first = await own(a, `Non-Veg ${word}`);
    const second = await own(b, `non veg ${word}`);
    await own(a, `Hidden ${word}`, { approvalStatus: 'pending', isApproved: false });

    const here = { lat: spot.latitude, lng: spot.longitude };
    const { categories, total } = await listPublicCategories({ ...here, search: word });
    assert.equal(categories.length, 1, JSON.stringify(categories.map((c) => c.name)));
    assert.equal(total, 1);
    assert.match(categories[0].image, /^https:\/\/x\.test\//);
    // Tapping it finds both kitchens, whichever one's category stands for the name.
    assert.deepEqual((await sameNameCategoryIds(categories[0].id)).sort(), [first.id, second.id].sort());
    // Nothing from these kitchens for a customer far away.
    assert.equal((await listPublicCategories({ lat: 28.6, lng: 77.2, search: word })).total, 0);
});

test('category stats count total, veg and approved separately', async () => {
    const mine = await makeRestaurant();
    const category = await makeCategory({
        name: `Counted ${Date.now()}`, approvalStatus: 'approved', isApproved: true,
    });

    const veg = await createRestaurantFood(mine.id, {
        name: 'Dal', price: 100, categoryId: category.id, foodType: 'Veg',
    });
    const nonVeg = await createRestaurantFood(mine.id, {
        name: 'Kebab', price: 200, categoryId: category.id, foodType: 'Non-Veg',
    });
    created.foods.push(veg.id, nonVeg.id);
    await prisma.foodItem.update({ where: { id: veg.id }, data: { approvalStatus: 'approved' } });

    const stats = (await getCategoryStats([category.id])).get(category.id);
    assert.equal(stats.totalFoods, 2);
    assert.equal(stats.vegFoods, 1);
    assert.equal(stats.approvedFoods, 1);
});

test('an unknown category id is refused rather than silently dropped', async () => {
    const mine = await makeRestaurant();
    await assert.rejects(
        () => createRestaurantFood(mine.id, {
            name: 'Ghost', price: 100, categoryId: 'a'.repeat(24),
        }),
        /Category not found/,
    );
});

test('a new or edited restaurant category alerts the admins (QA #226)', async () => {
    const admin = await prisma.foodAdmin.create({ data: { email: `cat-alert-${Date.now()}@test.local`, password: 'x' } });
    const alertsFor = async (id) => {
        for (let i = 0; i < 40; i += 1) {
            const rows = await prisma.foodNotification.findMany({ where: { ownerType: 'ADMIN', ownerId: admin.id } });
            const mine = rows.filter((n) => n.metadata?.id === id);
            if (mine.length) return mine;
            await new Promise((r) => setTimeout(r, 50));
        }
        return [];
    };
    try {
        const restaurant = await makeRestaurant();
        const category = await createRestaurantCategory(restaurant.id, { name: `Alert Cat ${Date.now()}`, foodTypeScope: 'Both' });
        created.categories.push(category.id);

        const [first] = await alertsFor(category.id);
        assert.ok(first, 'the admin is told about the new category');
        assert.equal(first.title, 'New Category Approval Request');
        assert.equal(first.link, '/admin/food/categories');

        await updateRestaurantCategory(restaurant.id, category.id, { name: `${category.name} 2` });
        let edited = [];
        for (let i = 0; i < 40 && !edited.length; i += 1) {
            edited = (await alertsFor(category.id)).filter((n) => n.title === 'Category Changed: Approval Needed');
            if (!edited.length) await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(edited.length, 1, 'an edit that needs approval again alerts the admin too');
    } finally {
        await prisma.foodNotification.deleteMany({ where: { ownerId: admin.id } });
        await prisma.foodAdmin.delete({ where: { id: admin.id } });
    }
});
