import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { calculateOrderPricing } from './order-pricing.service.js';
import { createAdminOffer, updateAdminOffer } from '../../admin/services/adminOffer.service.js';
import { validateCreateOfferDto } from '../../admin/validators/offer.validator.js';

/** Coupon limits end to end: saved from the admin form, applied to a real cart. */
const HERE = testPatch(57);
const tag = uniqueTag('CDL');
let zone; let restaurant; let user; let biryani; let soup;
const offers = [];

test.before(async () => {
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    user = await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('7') } });
    restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    const dish = (name, price, categoryName) => prisma.foodItem.create({
        data: { restaurantId: restaurant.id, name, price, categoryName, approvalStatus: 'approved', isAvailable: true },
    });
    biryani = await dish('Biryani', 200, 'Biryanis');
    soup = await dish('Soup', 100, 'Soups');
});

test.after(async () => {
    await prisma.foodOffer.deleteMany({ where: { id: { in: offers } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: user.id } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await prisma.$disconnect();
});

let n = 0;
const form = (extra) => ({
    couponCode: `${tag}${n += 1}`.replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
    discountType: 'percentage', discountValue: 50, maxDiscount: 1000, customerScope: 'all',
    restaurantScope: 'selected', restaurantIds: [restaurant.id],
    adminBearPercentage: 100, restaurantBearPercentage: 0, ...extra,
});
const save = async (extra) => {
    const body = form(extra);
    const row = await createAdminOffer(validateCreateOfferDto(body));
    const saved = await prisma.foodOffer.findUnique({ where: { couponCode: body.couponCode } });
    offers.push(saved.id);
    return { saved, body, row };
};
const quote = async (code, cart) => {
    const { pricing } = await calculateOrderPricing(user.id, {
        restaurantId: restaurant.id,
        items: cart.map(([food, quantity]) => ({ itemId: food.id, name: food.name, price: Number(food.price), quantity })),
        couponCode: code,
        deliveryAddress: {
            label: 'Home', name: 'A', phone: '9811122233', street: '1 Road', city: 'Indore', state: 'MP', zipCode: '452001',
            location: { type: 'Point', coordinates: [HERE.lng + 0.005, HERE.lat] },
        },
    });
    return pricing;
};

test('a category coupon discounts only that category', async () => {
    const { body } = await save({ categoryNames: ['biryanis'] });
    const p = await quote(body.couponCode, [[biryani, 1], [soup, 2]]);
    assert.equal(p.subtotal, 400);
    assert.equal(p.discount, 100, '50% of the 200 biryani, not of 400');
});

test('left empty there is no limit', async () => {
    const { body, saved } = await save({ maxDiscountedQuantity: '', maxQuantityPerDish: null });
    assert.equal(saved.maxDiscountedQuantity, null);
    assert.equal(saved.maxQuantityPerDish, null);
    assert.equal((await quote(body.couponCode, [[biryani, 5]])).discount, 500);
});

test('over a limit the coupon is refused with the reason', async () => {
    const { body } = await save({ maxQuantityPerDish: 2 });
    const p = await quote(body.couponCode, [[biryani, 3]]);
    assert.equal(p.discount, 0);
    assert.match(p.couponError?.message ?? "", /at most 2 of the same dish/);
    const ok = await quote(body.couponCode, [[biryani, 2]]);
    assert.equal(ok.discount, 200);
});

test('a dish coupon needs its restaurant, and an edit without the fields keeps them', async () => {
    await assert.rejects(
        createAdminOffer(validateCreateOfferDto(form({ restaurantScope: 'all', restaurantIds: undefined, itemIds: [soup.id] }))),
        /Choose the restaurants first/,
    );
    const { saved, body } = await save({ itemIds: [soup.id], maxDiscountedQuantity: 5, maxQuantityPerDish: 4 });
    await updateAdminOffer(saved.id, validateCreateOfferDto({ ...body, itemIds: undefined, maxDiscountedQuantity: undefined, maxQuantityPerDish: undefined }));
    const row = await prisma.foodOffer.findUnique({ where: { id: saved.id } });
    assert.deepEqual(row.itemIds, [soup.id]);
    assert.equal(row.maxDiscountedQuantity, 5);
    const p = await quote(body.couponCode, [[soup, 4], [biryani, 1]]);
    assert.equal(p.discount, 200);
});
