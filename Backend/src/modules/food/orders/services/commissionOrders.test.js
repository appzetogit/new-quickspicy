import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import {
    fillItemCommissions, setRestaurantBillingMode, setRestaurantCommissionForRestaurant, upsertItemCommission,
} from '../../admin/services/adminCommission.service.js';
import { calculateOrderPricing } from './order-pricing.service.js';
import { getRestaurantCommissionSnapshot } from './foodTransaction.service.js';
import { createOrder } from './order.service.js';

/**
 * Commission on placed orders, set the way the admin sets it, for both types
 * in both modes. Every rate is changed between orders with no wait: a saved
 * rate must be the next order's rate.
 */
const HERE = testPatch(29);
const tag = uniqueTag('Comm');
let zone; let restaurant; let user; let biryani; let naan;
const ADDRESS = {
    label: 'Home', name: 'A', phone: '9811122233', street: '1 Road', city: 'Indore', state: 'MP', zipCode: '452001',
    location: { type: 'Point', coordinates: [HERE.lng + 0.005, HERE.lat] },
};

test.before(async () => {
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    const dish = (name, price) => prisma.foodItem.create({ data: { restaurantId: restaurant.id, name, price, approvalStatus: 'approved', isAvailable: true } });
    [biryani, naan] = [await dish('Biryani', 200), await dish('Naan', 30)];
    user = await prisma.foodUser.create({ data: { name: `${tag} C`, phone: uniquePhone('7') } });
});
test.after(async () => {
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: restaurant.id }, select: { id: true } })).map((o) => o.id);
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [user.id, restaurant.id] } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: user.id } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await prisma.$disconnect();
});

/** 3 biryani + 2 naan = 660. Returns the commission saved on the order. */
const commissionOfNewOrder = async () => {
    const items = [
        { itemId: biryani.id, name: 'Biryani', price: 200, quantity: 3 },
        { itemId: naan.id, name: 'Naan', price: 30, quantity: 2 },
    ];
    const { pricing } = await calculateOrderPricing(user.id, { restaurantId: restaurant.id, items, deliveryAddress: ADDRESS });
    await createOrder(user.id, {
        restaurantId: restaurant.id, items, address: ADDRESS, deliveryAddress: ADDRESS, paymentMethod: 'cash',
        customerName: 'A', customerPhone: '9811122233', pricing: { subtotal: 660, total: pricing.total },
    });
    const order = await prisma.foodOrder.findFirst({ where: { restaurantId: restaurant.id }, orderBy: { createdAt: 'desc' } });
    const money = await prisma.foodTransaction.findFirst({ where: { orderId: order.id } });
    const commission = Number(order.restaurantCommission);
    assert.equal(Number(order.subtotal), 660);
    assert.equal(Number(money.commissionAmount), commission, 'the transaction has the same commission');
    assert.equal(Number(money.restaurantShare), 660 + Number(order.packagingFee) - commission, 'and the restaurant gets the rest');
    return commission;
};
const overall = (type, value) => setRestaurantCommissionForRestaurant(restaurant.id, { type, value });
const dishRate = (item, commissionType, commissionValue) => upsertItemCommission(restaurant.id, item.id, { commissionType, commissionValue });

test('overall: percentage of the order, or a flat amount per order', async () => {
    await overall('percentage', 18);
    assert.equal(await commissionOfNewOrder(), 118.8);
    await overall('amount', 15);
    assert.equal(await commissionOfNewOrder(), 15);
    await overall('percentage', 12.5);
    assert.equal(await commissionOfNewOrder(), 82.5);
});

test('dish-based: percentage of each line, flat amount for each one sold, or both kinds together', async () => {
    await overall('percentage', 50);
    await fillItemCommissions(restaurant.id, { commissionType: 'percentage', commissionValue: 10 });
    assert.equal(await commissionOfNewOrder(), 330, 'dish rates alone change nothing until the mode is switched');

    await setRestaurantBillingMode(restaurant.id, 'commission_dish');
    assert.equal(await commissionOfNewOrder(), 66);
    await dishRate(biryani, 'amount', 10);
    assert.equal(await commissionOfNewOrder(), 36, '3 x 10 + 10% of 60');
    await dishRate(naan, 'amount', 5);
    assert.equal(await commissionOfNewOrder(), 40, '3 x 10 + 2 x 5');
    await dishRate(naan, 'amount', 500);
    assert.equal(await commissionOfNewOrder(), 90, 'never more than the dish costs');
    await dishRate(biryani, 'percentage', 0);
    await dishRate(naan, 'percentage', 20);
    assert.equal(await commissionOfNewOrder(), 12);

    await setRestaurantBillingMode(restaurant.id, 'subscription');
    assert.equal(await commissionOfNewOrder(), 0);
});

test('dish-based counts add-ons and variants, and not the price-rule markup', async () => {
    await setRestaurantBillingMode(restaurant.id, 'commission_dish');
    // Variant 250 + add-on 50 at the restaurant's prices, sold at 330.
    const items = [{ itemId: biryani.id, price: 330, basePrice: 300, variantPrice: 275, baseVariantPrice: 250, quantity: 2 }];
    const charge = async () => (await getRestaurantCommissionSnapshot({ restaurantId: restaurant.id, items, pricing: { subtotal: 660 } })).commissionAmount;
    await dishRate(biryani, 'percentage', 10);
    assert.equal(await charge(), 60);
    await dishRate(biryani, 'amount', 7);
    assert.equal(await charge(), 14);
    await overall('percentage', 10);
    await setRestaurantBillingMode(restaurant.id, 'commission_overall');
    assert.equal(await charge(), 60, 'the same money as the overall rate');
});
