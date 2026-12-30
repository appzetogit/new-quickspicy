import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { getCategories } from './adminCategory.service.js';
import { validateCategoryListQuery } from '../validators/category.validator.js';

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
        await prisma.foodRestaurant.deleteMany({ where: { id: { in: [mine.id, other.id] } } });
        await prisma.$disconnect();
    });

    const names = async (query) => (await getCategories(validateCategoryListQuery({ limit: '1000', search: tag, ...query })))
        .categories.map((c) => c.name.slice(tag.length + 1)).sort();
    assert.deepEqual(await names({ usableByRestaurantId: mine.id }), ['global', 'own']);
    assert.deepEqual(await names({}), ['global', 'other', 'own'], 'the Categories page still lists all');
});
