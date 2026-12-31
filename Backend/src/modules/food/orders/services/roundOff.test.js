import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { roundDownTotal } from '../roundOff.js';
import { calculateOrder, createOrder } from './order.service.js';
import { getOrderInvoice } from './invoice.service.js';
import { resolvePlatformCodEnabled, setPlatformCodEnabled } from './codAvailability.service.js';

/** Client's rule, 31 Dec 2026: the total is whole rupees, always rounded down. */

test('always down, never up, and never to nothing', () => {
    assert.deepEqual(roundDownTotal(105.99), { total: 105, roundOff: 0.99 });
    assert.deepEqual(roundDownTotal(105.32), { total: 105, roundOff: 0.32 });
    assert.deepEqual(roundDownTotal(105), { total: 105, roundOff: 0 });
    // 1.1 * 3 and the like must not lose a rupee to adding-up noise.
    assert.deepEqual(roundDownTotal(104.99999999999), { total: 105, roundOff: 0 });
    assert.deepEqual(roundDownTotal(0.6), { total: 0.6, roundOff: 0 });
    assert.deepEqual(roundDownTotal(0), { total: 0, roundOff: 0 });
    assert.deepEqual(roundDownTotal(undefined), { total: 0, roundOff: 0 });
});

const patch = testPatch(43);
const made = { restaurants: [], users: [], foods: [], categories: [] };
let tag; let zoneId; let userId; let paise; let whole; let codBefore;

async function kitchen(name, price, data = {}) {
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
            price, approvalStatus: 'approved', isAvailable: true,
        },
    });
    made.foods.push(f.id);
    return { id: r.id, foodId: f.id };
}

const cart = (r, extra = {}) => ({
    restaurantId: r.id,
    items: [{ itemId: r.foodId, quantity: 2 }],
    address: {
        label: 'Home', fullName: 'Test Customer', street: '1 Test Street', city: 'Indore',
        state: 'MP', zipCode: '452001', phone: uniquePhone('5'),
        location: { type: 'Point', coordinates: [patch.lng, patch.lat] },
    },
    paymentMethod: 'cash',
    ...extra,
});
const quote = async (r, extra) => (await calculateOrder(userId, cart(r, extra))).pricing;
const place = async (r, extra) => {
    await createOrder(userId, cart(r, extra));
    return prisma.foodOrder.findFirst({ where: { userId, restaurantId: r.id }, orderBy: { createdAt: 'desc' } });
};
test.before(async () => {
    tag = uniqueTag('Rnd');
    codBefore = await resolvePlatformCodEnabled();
    await setPlatformCodEnabled(true);
    zoneId = (await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: patch.ring, isActive: true } })).id;
    await prisma.foodFeeSettings.create({ data: { zoneId, isActive: true, deliveryFee: 20, platformFee: 5.5, quickDeliveryFee: 10.25 } });
    userId = (await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('5') } })).id;
    made.users.push(userId);
    paise = await kitchen('Paise', 153.33, { gstRegistered: true, gstNumber: '37ABCDE1234F1Z5', gstRate: 5 });
    whole = await kitchen('Whole', 100.25);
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

const paiseOf = (v) => Math.round(Number(v) * 100);
/** Every charge of a bill less what was left off, in paise. */
const addsUp = (p, tip = 0) => ['subtotal', 'packagingFee', 'deliveryFee', 'deliveryFeeGst', 'platformFee', 'tax']
    .reduce((sum, k) => sum + paiseOf(p[k] || 0), 0) - paiseOf(p.discount || 0) + paiseOf(tip) - paiseOf(p.roundOff);

test('the quote is whole rupees and still adds up, GST on the exact food amount', async () => {
    for (const extra of [{}, { deliveryMode: 'quick' }, { tipAmount: 10.4 }]) {
        const p = await quote(paise, extra);
        assert.equal(p.subtotal, 306.66);
        assert.equal(p.tax, 15.33);
        assert.ok(Number.isInteger(p.total), `${p.total}`);
        assert.ok(p.roundOff >= 0 && p.roundOff < 1, `${p.roundOff}`);
        assert.equal(addsUp(p, extra.tipAmount), paiseOf(p.total), JSON.stringify(extra));
    }
    const plain = await quote(paise);
    assert.ok(plain.roundOff > 0, 'this basket has paise to leave off');
});

test('the order, its money record and its bill all say the rounded total', async () => {
    const order = await place(paise, { tipAmount: 10.4 });
    const total = Number(order.total);
    assert.ok(Number.isInteger(total));
    assert.ok(Number(order.roundOff) > 0);
    assert.equal(Number(order.paymentAmountDue), total, 'the rider collects whole rupees');
    assert.equal(Number(order.tipAmount), 10.4, 'the tip is not touched');

    const tx = await prisma.foodTransaction.findFirst({ where: { orderId: order.id } });
    assert.equal(Number(tx.totalCustomerPaid), total);
    assert.equal(Number(tx.restaurantShare), 306.66, 'the restaurant is paid in full');
    assert.equal(Number(tx.riderShare), Number(order.riderEarning));
    // What came in = restaurant + rider + GST + us: the paise came off ours.
    assert.equal(
        paiseOf(tx.restaurantShare) + paiseOf(tx.riderShare) + paiseOf(tx.taxAmount) + paiseOf(tx.platformNetProfit),
        paiseOf(total),
    );

    const bill = await getOrderInvoice({ orderId: order.id, userId });
    const line = bill.charges.find((c) => c.label === 'Round off');
    assert.equal(paiseOf(line.amount), -paiseOf(order.roundOff));
    assert.equal(bill.charges.reduce((sum, c) => sum + paiseOf(c.amount), 0), paiseOf(bill.total));
    assert.equal(bill.charges.find((c) => c.label.startsWith('Tip')).amount, 10.4);
});

test('a total with no paise is left alone and shows no line', async () => {
    const p = await quote(whole);
    const order = await place(whole);
    assert.equal(paiseOf(order.total) % 100, 0);
    assert.equal(paiseOf(order.roundOff), paiseOf(p.roundOff));
    if (p.roundOff === 0) {
        const bill = await getOrderInvoice({ orderId: order.id, userId });
        assert.equal(bill.charges.some((c) => c.label === 'Round off'), false);
    }
});
