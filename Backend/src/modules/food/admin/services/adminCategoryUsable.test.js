import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { createCategory, getCategories } from './adminCategory.service.js';
import { validateCategoryListQuery, validateCategoryUpsertDto } from '../validators/category.validator.js';

/** The dish form offers the global categories and the restaurant's own, never another's. */
test('categories a restaurant can use', async (t) => {
    const tag = uniqueTag('Cat');
    const restaurant = (n) => prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} ${n}`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved' },
    });
    const [mine, other] = [await restaurant('A'), await restaurant('B')];
    const category = (name, restaurantId) => prisma.foodCategory.create({
        data: { name: `${tag} ${name}`, restaurantId, approvalStatus: 'approved', isApproved: true },
    });
    const rows = [await category('global', null), await category('own', mine.id), await category('other', other.id)];
    t.after(async () => {
        await prisma.foodCategory.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
        await prisma.foodCategory.deleteMany({ where: { name: { startsWith: tag } } });
        await prisma.foodRestaurant.deleteMany({ where: { id: { in: [mine.id, other.id] } } });
        await prisma.$disconnect();
    });

    const names = async (query) => (await getCategories(validateCategoryListQuery({ limit: '1000', search: tag, ...query })))
        .categories.map((c) => c.name.slice(tag.length + 1)).sort();
    assert.deepEqual(await names({ usableByRestaurantId: mine.id }), ['global', 'own']);
    assert.deepEqual(await names({}), ['global', 'other', 'own'], 'the Categories page still lists all');

    // "Add category" in the dish form: ready at once, for that restaurant only.
    const add = (body) => createCategory(validateCategoryUpsertDto(body));
    const added = await add({ name: `${tag} new`, restaurantId: mine.id });
    assert.equal(added.restaurantId, mine.id);
    assert.equal(added.approvalStatus, 'approved');
    assert.equal(added.foodTypeScope, 'Both');
    assert.deepEqual(await names({ usableByRestaurantId: mine.id }), ['global', 'new', 'own']);
    assert.deepEqual(await names({ usableByRestaurantId: other.id }), ['global', 'other']);

    await assert.rejects(() => add({ name: `${tag} NEW`, restaurantId: mine.id }), /already/, 'same name twice');
    await assert.rejects(() => add({ name: `${tag} global`, restaurantId: mine.id }), /every restaurant can use/);
    assert.equal((await add({ name: `${tag} new`, restaurantId: other.id })).restaurantId, other.id, 'another restaurant may use the name');
    await assert.rejects(() => add({ name: `${tag} x`, restaurantId: 'f'.repeat(24) }), /Restaurant not found/);

    await prisma.foodRestaurant.update({ where: { id: other.id }, data: { pureVegRestaurant: true } });
    assert.equal((await add({ name: `${tag} veg`, restaurantId: other.id })).foodTypeScope, 'Veg');
    assert.equal((await add({ name: `${tag} everyone` })).restaurantId, null, 'the Categories page still makes shared ones');
});
