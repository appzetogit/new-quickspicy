import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { restaurantGstRate } from '../../restaurant/restaurantGst.js';
import { getApprovedRestaurantByIdOrSlug, updateRestaurantProfile } from '../../restaurant/services/restaurant.service.js';
import { getMenuFooter } from '../../restaurant/services/menuFooter.service.js';
import { updateRestaurantById } from '../../admin/services/adminRestaurantWrite.service.js';
import { getRestaurantById } from '../../admin/services/adminRestaurantDirectory.service.js';
import { calculateOrder, createOrder } from './order.service.js';
import { getOrderInvoice } from './invoice.service.js';
import { resolvePlatformCodEnabled, setPlatformCodEnabled } from './codAvailability.service.js';

/**
 * GST per restaurant (client's rule, 31 Dec 2026): only a GST registered
 * restaurant charges it, at its own percentage; the zone's rate does nothing.
 */

test('the rate: registered and above 0, else none', () => {
    assert.equal(restaurantGstRate({ gstRegistered: true, gstRate: '5.00' }), 5);
    assert.equal(restaurantGstRate({ gstRegistered: true, gstRate: 2.5 }), 2.5);
    for (const none of [null, undefined, {}, { gstRegistered: false, gstRate: 5 }, { gstRate: 5 },
        { gstRegistered: true }, { gstRegistered: true, gstRate: null }, { gstRegistered: true, gstRate: 0 },
        { gstRegistered: true, gstRate: -5 }, { gstRegistered: true, gstRate: 'x' }, { gstRegistered: true, gstRate: 500 }]) {
        assert.equal(restaurantGstRate(none), 0, JSON.stringify(none));
    }
});

const patch = testPatch(45);
const made = { restaurants: [], users: [], foods: [], categories: [] };
let tag; let zoneId; let userId; let registered; let plain; let codBefore;

async function kitchen(name, data) {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} ${name}`, ownerName: 'Owner', ownerPhone: uniquePhone('9'),
            status: 'approved', zoneId, latitude: patch.lat, longitude: patch.lng,
            isAcceptingOrders: true, outsideHoursOverride: true, ...data,
        },
    });
    made.restaurants.push(r.id);
    const c = await prisma.foodCategory.create({
        data: { name: `${tag} ${name} Mains`, restaurantId: r.id, approvalStatus: 'approved' },
    });
    made.categories.push(c.id);
    const f = await prisma.foodItem.create({
        data: {
            restaurantId: r.id, categoryId: c.id, categoryName: c.name, name: `${tag} Biryani`,
            price: 250, approvalStatus: 'approved', isAvailable: true,
        },
    });
    made.foods.push(f.id);
    return { id: r.id, foodId: f.id };
}

const cart = (r) => ({
    restaurantId: r.id,
    items: [{ itemId: r.foodId, quantity: 2 }],
    address: {
        label: 'Home', fullName: 'Test Customer', street: '1 Test Street', city: 'Indore',
        state: 'MP', zipCode: '452001', phone: uniquePhone('5'),
        location: { type: 'Point', coordinates: [patch.lng, patch.lat] },
    },
    paymentMethod: 'cash',
});
const quote = async (r) => (await calculateOrder(userId, cart(r))).pricing;
const place = async (r) => {
    await createOrder(userId, cart(r));
    return prisma.foodOrder.findFirst({ where: { userId, restaurantId: r.id }, orderBy: { createdAt: 'desc' } });
};
const gstLines = (invoice) => JSON.stringify(invoice).match(/"GST[^"]*"/g) || [];

test.before(async () => {
    tag = uniqueTag('Gst');
    codBefore = await resolvePlatformCodEnabled();
    await setPlatformCodEnabled(true);
    zoneId = (await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: patch.ring, isActive: true } })).id;
    // An old zone rate: it must not reach anyone's bill.
    await prisma.foodFeeSettings.create({ data: { zoneId, isActive: true, deliveryFee: 20, platformFee: 5, gstRate: 18 } });
    userId = (await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('5') } })).id;
    made.users.push(userId);
    registered = await kitchen('Registered', { gstRegistered: true, gstNumber: '37ABCDE1234F1Z5' });
    plain = await kitchen('Plain', { gstRegistered: false });
});

test.after(async () => {
    await setPlatformCodEnabled(codBefore);
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: { in: made.restaurants } }, select: { id: true } })).map((o) => o.id);
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: made.foods } } });
    await prisma.foodCategory.deleteMany({ where: { id: { in: made.categories } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: made.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: made.restaurants } } });
    await prisma.foodFeeSettings.deleteMany({ where: { zoneId } });
    await prisma.foodZone.deleteMany({ where: { id: zoneId } });
    await prisma.$disconnect();
});

test('nobody is charged until a percentage is set, whatever the zone says', async () => {
    for (const r of [registered, plain]) {
        const p = await quote(r);
        assert.equal(p.tax, 0);
        assert.equal(p.gstRate, 0);
    }
});

test('the admin sets it for one restaurant: only that one charges it', async () => {
    const saved = await updateRestaurantById(registered.id, { gstRate: '5' });
    assert.equal(Number(saved.gstRate), 5);
    assert.equal(Number((await getRestaurantById(registered.id)).gstRate), 5, 'the edit page reads it back');

    const p = await quote(registered);
    assert.equal(p.subtotal, 500);
    assert.equal(p.tax, 25);
    assert.equal(p.gstRate, 5);
    assert.equal(p.total, 500 + 25 + p.deliveryFee + p.platformFee);
    assert.equal((await quote(plain)).tax, 0);

    const detail = await getApprovedRestaurantByIdOrSlug(registered.id);
    assert.equal(detail.gstRate, 5);
    assert.match(getMenuFooter(detail).tax.note, /GST of 5% on food/);
    const other = await getApprovedRestaurantByIdOrSlug(plain.id);
    assert.equal(other.gstRate, 0);
    assert.match(getMenuFooter(other).tax.note, /No GST/);
});

test('an order keeps the percentage it was charged', async () => {
    await updateRestaurantById(registered.id, { gstRate: 5 });
    const order = await place(registered);
    assert.equal(Number(order.tax), 25);
    assert.equal(Number(order.gstRate), 5);
    const tx = await prisma.foodTransaction.findFirst({ where: { orderId: order.id } });
    assert.equal(Number(tx.tax), 25);
    assert.equal(Number(tx.restaurantShare), 500, 'the GST is not in the restaurant payout');

    await updateRestaurantById(registered.id, { gstRate: 12 });
    assert.deepEqual(gstLines(await getOrderInvoice({ orderId: order.id, userId })), ['"GST (5%)"']);
    assert.equal((await quote(registered)).tax, 60);

    const free = await place(plain);
    assert.equal(Number(free.tax), 0);
    assert.deepEqual(gstLines(await getOrderInvoice({ orderId: free.id, userId })), []);
});

test('a percentage on a restaurant that is not registered charges nothing', async () => {
    await updateRestaurantById(plain.id, { gstRate: 5 });
    assert.equal((await quote(plain)).tax, 0);
    assert.equal((await getApprovedRestaurantByIdOrSlug(plain.id)).gstRate, 0);

    await updateRestaurantById(registered.id, { gstRegistered: false });
    assert.equal((await quote(registered)).tax, 0);
    await updateRestaurantById(registered.id, { gstRegistered: true, gstRate: 5 });
    assert.equal((await quote(registered)).tax, 25);
});

test('blank or 0 clears it; a wrong percentage is refused', async () => {
    for (const blank of ['', null, 0, '0']) {
        assert.equal((await updateRestaurantById(registered.id, { gstRate: blank })).gstRate, null, String(blank));
    }
    assert.equal((await quote(registered)).tax, 0);
    for (const bad of ['abc', -1, 101, '1e9']) {
        await assert.rejects(() => updateRestaurantById(registered.id, { gstRate: bad }), /GST percentage/, String(bad));
    }
    assert.equal(Number((await updateRestaurantById(registered.id, { gstRate: '2.555' })).gstRate), 2.56);
});

test('a restaurant cannot set its own percentage', async () => {
    await updateRestaurantById(registered.id, { gstRate: 5 });
    await updateRestaurantProfile(registered.id, { gstRate: 0, estimatedDeliveryTime: '30 mins' }).catch(() => {});
    assert.equal(Number((await getRestaurantById(registered.id)).gstRate), 5);
});
