import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import {
    fillItemCommissions, setRestaurantBillingMode, setRestaurantCommissionForRestaurant, upsertItemCommission,
} from '../../admin/services/adminCommission.service.js';
import { calculateOrderPricing } from './order-pricing.service.js';
import { getTransactionByOrder } from './foodTransaction.service.js';
import { resolveOrderCartItems } from '../helpers/order-cart-items.helper.js';
import { applyAppPricing } from '../../pricing/priceRules.service.js';
import { getPublicApprovedRestaurantAddons } from '../../restaurant/services/publicAddons.service.js';
import { getRestaurantFinance } from '../../restaurant/services/restaurantFinance.service.js';
import { getRestaurantBalances } from '../../admin/services/adminBalanceSheet.service.js';
import { toOrder } from '../order.mapper.js';
import { sanitizeOrderForRestaurant } from './order.helpers.js';
import { buildRestaurantFinanceViewSync, createOrder } from './order.service.js';

/**
 * Commission on placed orders, set the way the admin sets it, for both types
 * in both modes. It goes on top of the menu price: the customer pays it, and the
 * restaurant is paid its own price whole. Every rate is changed between orders
 * with no wait: a saved rate must be the next order's rate.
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
    await prisma.foodAddon.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurantOutletTimings.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: user.id } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await prisma.$disconnect();
});

/** 3 biryani + 2 naan = 660 at the restaurant's prices. Returns the commission the customer paid on top. */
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
    const commission = Number(order.commissionOnTop);
    assert.equal(Number(order.subtotal), Math.round((660 + commission) * 100) / 100, 'the customer pays the menu price plus the commission');
    assert.equal(Number(order.restaurantCommission), 0, 'nothing is taken from the restaurant');
    assert.equal(Number(money.commissionAmount), commission, 'the reports see the commission');
    assert.equal(Number(money.commissionOnTop), commission);
    assert.equal(Number(money.restaurantShare), 660 + Number(order.packagingFee), 'and the restaurant gets its own price whole');
    return commission;
};
const overall = (type, value) => setRestaurantCommissionForRestaurant(restaurant.id, { type, value });
const dishRate = (item, commissionType, commissionValue) => upsertItemCommission(restaurant.id, item.id, { commissionType, commissionValue });

test('overall: a percentage of every dish, or a flat amount on each one sold', async () => {
    await overall('percentage', 18);
    assert.equal(await commissionOfNewOrder(), 118.8);
    await overall('amount', 15);
    assert.equal(await commissionOfNewOrder(), 75, '5 dishes x 15');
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
    assert.equal(await commissionOfNewOrder(), 1030, '3 x 10 + 2 x 500');
    await dishRate(biryani, 'percentage', 0);
    await dishRate(naan, 'percentage', 20);
    assert.equal(await commissionOfNewOrder(), 12);

    await setRestaurantBillingMode(restaurant.id, 'subscription');
    assert.equal(await commissionOfNewOrder(), 0);
});

test('the menu shows what the order charges: sizes, add-ons and strikethrough prices', async () => {
    const thali = await prisma.foodItem.create({
        data: {
            restaurantId: restaurant.id, name: 'Thali', price: 250, approvalStatus: 'approved', isAvailable: true,
            variants: { create: [{ name: 'Full', price: 250, otherPrice: 300 }] },
        },
        include: { variants: true },
    });
    const addon = await prisma.foodAddon.create({
        data: { restaurantId: restaurant.id, approvalStatus: 'approved', isAvailable: true, draft: {}, published: { name: 'Curd', price: 50 } },
    });
    const look = async () => {
        const [menu] = await applyAppPricing([thali]);
        const { addons } = await getPublicApprovedRestaurantAddons(restaurant.id);
        const [line, own] = await resolveOrderCartItems(restaurant.id, [
            { itemId: thali.id, variantId: thali.variants[0].id, quantity: 1, addons: [{ addonId: addon.id }] },
            { itemId: addon.id, quantity: 1 },
        ]);
        assert.equal(line.price, Number(menu.variants[0].price) + addons[0].price, 'charged exactly what is shown');
        assert.equal(own.price, addons[0].price);
        assert.equal(line.basePrice, 300);
        return { size: Number(menu.variants[0].price), was: Number(menu.variants[0].otherPrice), addon: addons[0].price, commission: line.commissionOnTop };
    };
    await setRestaurantBillingMode(restaurant.id, 'commission_overall');
    await overall('percentage', 10);
    assert.deepEqual(await look(), { size: 275, was: 330, addon: 55, commission: 30 });
    await overall('amount', 15);
    assert.deepEqual(await look(), { size: 265, was: 315, addon: 50, commission: 15 }, 'a flat amount is once per dish, not again on its add-ons');
    await dishRate(thali, 'percentage', 20);
    await dishRate(biryani, 'percentage', 10);
    await dishRate(naan, 'percentage', 10);
    await setRestaurantBillingMode(restaurant.id, 'commission_dish');
    assert.deepEqual(await look(), { size: 300, was: 360, addon: 50, commission: 50 });
    await setRestaurantBillingMode(restaurant.id, 'subscription');
    assert.deepEqual(await look(), { size: 250, was: 300, addon: 50, commission: 0 });
    const kept = await prisma.foodItem.findUnique({ where: { id: thali.id }, include: { variants: true } });
    assert.equal(Number(kept.price), 250, 'the restaurant price itself never changes');
    assert.equal(Number(kept.variants[0].price), 250);
});

test('the restaurant sees its own prices with nothing deducted; the admin sees the commission', async () => {
    await setRestaurantBillingMode(restaurant.id, 'commission_overall');
    await overall('percentage', 10);
    assert.equal(await commissionOfNewOrder(), 66);
    const row = await prisma.foodOrder.findFirst({
        where: { restaurantId: restaurant.id }, orderBy: { createdAt: 'desc' }, include: { items: true },
    });
    const pack = Number(row.packagingFee);
    const view = sanitizeOrderForRestaurant(toOrder(row));
    assert.equal(view.pricing.subtotal, 660);
    assert.deepEqual(view.items.map((i) => i.price).sort((a, b) => a - b), [30, 200]);
    assert.ok(!('commissionOnTop' in view) && !('priceMarkupAmount' in view));

    const tx = await getTransactionByOrder(row.id);
    const finance = buildRestaurantFinanceViewSync(toOrder(row), tx);
    assert.deepEqual([finance.itemTotal, finance.commission, finance.netPayout], [660, 0, 660 + pack]);
    assert.equal(tx.amounts.restaurantCommission, 66, 'the admin order screen');

    // Only this order counts as delivered, and is still to be paid out.
    await prisma.foodOrder.update({ where: { id: row.id }, data: { orderStatus: 'delivered' } });
    await prisma.foodTransaction.update({ where: { orderId: row.id }, data: { status: 'captured' } });
    const wallet = await getRestaurantFinance(restaurant.id);
    assert.ok(JSON.stringify(wallet).includes('"commission":0') && !JSON.stringify(wallet).includes('"commission":66'));

    const today = new Date();
    const { rows } = await getRestaurantBalances({
        from: new Date(today - 864e5).toISOString(), to: new Date(+today + 864e5).toISOString(),
    });
    const mine = rows.find((r) => r.entityId === restaurant.id);
    assert.equal(mine.commission, 66);
    assert.equal(mine.payable, 660 + pack);
    assert.deepEqual([mine.restaurantSales, mine.commissionDeducted], [660, 0]);
});
