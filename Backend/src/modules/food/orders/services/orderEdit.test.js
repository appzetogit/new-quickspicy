import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { getBalance, recordTransaction } from '../../../../core/payments/transaction.service.js';
import { createOrder, updateOrderStatusAdmin } from './order.service.js';
import { editOrderItems, getOrderEditOptions, previewOrderEdit } from './orderEdit.service.js';
import { resolvePlatformCodEnabled, setPlatformCodEnabled } from './codAvailability.service.js';

/** An admin changing what is in an order, before pickup (client's request, 1 Jan 2027). */
const HERE = testPatch(51);
const made = { zones: [], restaurants: [], users: [], foods: [], offers: [] };
let tag; let plain; let gst; let codBefore;

async function kitchen(name, data = {}) {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} ${name}`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId: made.zones[0],
            latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true, ...data,
        },
    });
    made.restaurants.push(r.id);
    const dish = async (dishName, price, variants) => {
        const f = await prisma.foodItem.create({
            data: {
                restaurantId: r.id, name: `${tag} ${dishName}`, price, approvalStatus: 'approved', isAvailable: true,
                ...(variants ? { variants: { create: variants } } : {}),
            },
            include: { variants: true },
        });
        made.foods.push(f.id);
        return f;
    };
    return { id: r.id, rice: await dish('Rice', 100), dal: await dish('Dal', 60.5), pizza: await dish('Pizza', 0, [{ name: 'Small', price: 150 }, { name: 'Large', price: 250 }]) };
}

async function customer(wallet = 0) {
    const u = await prisma.foodUser.create({ data: { name: `${tag} C`, phone: uniquePhone('5') } });
    made.users.push(u.id);
    if (wallet) await recordTransaction({ entityType: 'user', entityId: u.id, type: 'credit', amount: wallet, description: 'Top-up', category: 'wallet_topup' });
    return u.id;
}
const walletOf = async (id) => Number((await getBalance('user', id)).balance);

const place = async (k, userId, extra = {}) => {
    const { order } = await createOrder(userId, {
        restaurantId: k.id,
        items: [{ itemId: k.rice.id, quantity: 2 }, { itemId: k.dal.id, quantity: 1 }],
        address: { label: 'Home', fullName: 'C', street: '1 St', city: 'Indore', state: 'MP', zipCode: '452001', phone: uniquePhone('5'), latitude: HERE.lat, longitude: HERE.lng },
        paymentMethod: 'cash',
        ...extra,
    });
    return row(order._id || order.id);
};
const row = (id) => prisma.foodOrder.findUnique({ where: { id }, include: { items: true, foodTransaction: { include: { history: true } }, statusHistory: true } });
const lineOf = (order, food) => order.items.find((i) => i.itemId === food.id);
const keep = (order, food, quantity) => ({ lineId: lineOf(order, food).id, quantity: quantity ?? lineOf(order, food).quantity });

/** Previews, then saves with the total that was shown. */
const edit = async (order, items) => {
    const seen = await previewOrderEdit(order.id, { items });
    const saved = await editOrderItems(order.id, { items, expectedTotal: seen.after.total, reason: 'Customer called' }, null);
    assert.deepEqual(saved, seen, 'saved exactly what was shown');
    return row(order.id);
};
const p = (n) => Math.round(Number(n) * 100);
/** The order adds up, and its money record says the same and splits it fully. */
const consistent = (o) => {
    assert.equal(p(o.subtotal), o.items.reduce((s, i) => s + p(i.price) * i.quantity, 0), 'items add up');
    assert.equal(
        p(o.subtotal) + p(o.packagingFee) + p(o.deliveryFee) + p(o.platformFee) + p(o.tax) + p(o.tipAmount) - p(o.discount) - p(o.roundOff),
        p(o.total), 'charges add up',
    );
    assert.equal(p(o.total) % 100, 0, 'whole rupees');
    const t = o.foodTransaction;
    for (const k of ['subtotal', 'tax', 'discount', 'deliveryFee', 'total']) assert.equal(p(t[k]), p(o[k]), k);
    assert.equal(p(t.totalCustomerPaid), p(o.total));
    assert.equal(p(t.amountDue), p(o.paymentAmountDue));
    assert.equal(t.paymentMethod, o.paymentMethod);
    assert.equal(p(t.restaurantShare) + p(t.riderShare) + p(t.taxAmount) + p(t.platformNetProfit), p(o.total), 'every rupee has an owner');
    assert.equal(p(o.platformProfit), p(t.platformNetProfit));
};

test.before(async () => {
    tag = uniqueTag('Edt');
    codBefore = await resolvePlatformCodEnabled();
    await setPlatformCodEnabled(true);
    const zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    made.zones.push(zone.id);
    await prisma.foodFeeSettings.create({ data: { zoneId: zone.id, isActive: true, deliveryFee: 30, platformFee: 5 } });
    plain = await kitchen('Plain', { freeDeliveryAbove: 400 });
    gst = await kitchen('Gst', { gstRegistered: true, gstNumber: '37ABCDE1234F1Z5', gstRate: 5, packagingCharge: 10 });
});

test.after(async () => {
    await setPlatformCodEnabled(codBefore);
    const ids = (await prisma.foodOrder.findMany({ where: { restaurantId: { in: made.restaurants } }, select: { id: true } })).map((o) => o.id);
    await prisma.foodOrderRefund.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.transaction.deleteMany({ where: { entityId: { in: made.users } } });
    await prisma.wallet.deleteMany({ where: { entityId: { in: made.users } } });
    await prisma.orderDispatchOffer.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodOfferUsage.deleteMany({ where: { offerId: { in: made.offers } } });
    await prisma.foodOffer.deleteMany({ where: { id: { in: made.offers } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: made.foods } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [...made.users, ...made.restaurants] } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: made.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: made.restaurants } } });
    await prisma.foodFeeSettings.deleteMany({ where: { zoneId: { in: made.zones } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: made.zones } } });
    await prisma.$disconnect();
});

test('cash order: remove, change quantity and add; GST, total and the cash due follow', async () => {
    const order = await place(gst, await customer());
    consistent(order);
    const large = gst.pizza.variants.find((v) => v.name === 'Large');
    const after = await edit(order, [keep(order, gst.rice, 1), { itemId: gst.pizza.id, variantId: large.id, quantity: 1 }]);
    consistent(after);
    assert.deepEqual(after.items.map((i) => [i.itemId, i.variantName, i.quantity]).sort(), [[gst.rice.id, '', 1], [gst.pizza.id, 'Large', 1]].sort());
    assert.equal(Number(after.subtotal), 350);
    assert.equal(Number(after.tax), 17.5);
    assert.equal(Number(after.packagingFee), 10);
    assert.equal(Number(after.paymentAmountDue), Number(after.total));
    assert.equal(after.paymentStatus, 'cod_pending');
    const note = after.statusHistory.find((h) => /edited by admin/.test(h.note))?.note || '';
    assert.match(note, /Rice 2 → 1/);
    assert.match(note, /removed 1 x .*Dal/i);
    assert.match(note, /added 1 x .*Pizza \(Large\)/);
    assert.match(note, /Customer called/);
    assert.ok(after.foodTransaction.history.some((h) => h.kind === 'order_edited'));
});

test('a dish already on the order keeps the price the customer agreed to', async () => {
    const order = await place(plain, await customer());
    await prisma.foodItem.update({ where: { id: plain.rice.id }, data: { price: 180 } });
    try {
        const after = await edit(order, [keep(order, plain.rice, 1), { itemId: plain.rice.id, quantity: 1 }]);
        assert.deepEqual(after.items.map((i) => Number(i.price)).sort((a, b) => a - b), [100, 180]);
        consistent(after);
    } finally {
        await prisma.foodItem.update({ where: { id: plain.rice.id }, data: { price: 100 } });
    }
});

test('the delivery fee stays, and follows "free delivery above" both ways', async () => {
    const order = await place(plain, await customer());
    assert.equal(Number(order.deliveryFee), 30);
    const big = await edit(order, [keep(order, plain.rice, 4), keep(order, plain.dal)]);
    assert.equal(Number(big.deliveryFee), 0);
    consistent(big);
    const small = await edit(big, [keep(big, plain.rice, 1)]);
    assert.equal(Number(small.deliveryFee), 30);
    consistent(small);
});

test('an offer is worked out again, and comes off below its minimum', async () => {
    const code = `${tag}TEN`.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const offer = await prisma.foodOffer.create({
        data: { couponCode: code, discountType: 'percentage', discountValue: 10, minOrderValue: 200, status: 'active', restaurantScope: 'all', customerScope: 'all', perUserLimit: 1 },
    });
    made.offers.push(offer.id);
    const userId = await customer();
    const order = await place(plain, userId, { pricing: { couponCode: code } });
    assert.equal(Number(order.discount), 26);
    const uses = async () => (await prisma.foodOfferUsage.findUnique({ where: { offerId_userId: { offerId: offer.id, userId } } }))?.count || 0;
    assert.equal(await uses(), 1);

    const more = await edit(order, [keep(order, plain.rice, 3), keep(order, plain.dal)]);
    assert.equal(Number(more.discount), 36, '10% of 360.50; used once already, and still theirs');
    consistent(more);
    assert.equal(await uses(), 1);

    const less = await edit(more, [keep(more, plain.rice, 1)]);
    assert.deepEqual([Number(less.discount), less.couponCode, less.foodTransaction.couponCode], [0, null, null]);
    consistent(less);
    assert.equal(await uses(), 0, 'the customer can use it again');
});

test('wallet order: the difference goes back, or is left for the rider to collect', async () => {
    const userId = await customer(1000);
    const order = await place(plain, userId, { paymentMethod: 'wallet' });
    const start = await walletOf(userId);
    const less = await edit(order, [keep(order, plain.rice, 1)]);
    consistent(less);
    assert.equal(p(await walletOf(userId)) - p(start), p(order.total) - p(less.total));
    assert.deepEqual([less.paymentMethod, less.paymentStatus, p(less.walletAmount)], ['wallet', 'paid', p(less.total)]);

    const more = await edit(less, [keep(less, plain.rice, 3)]);
    consistent(more);
    assert.deepEqual([more.paymentMethod, more.paymentStatus, p(more.walletAmount)], ['cash', 'cod_pending', p(less.total)]);
    assert.equal(p(more.paymentAmountDue), p(more.total) - p(less.total));

    // Below the wallet part again: nothing to collect, and the rest goes back.
    const back = await edit(more, [keep(more, plain.rice, 1)]);
    consistent(back);
    assert.deepEqual([back.paymentMethod, back.paymentStatus], ['wallet', 'paid']);

    // Cancelled afterwards: they have exactly what they started with.
    await updateOrderStatusAdmin(order.id, 'cancelled_by_admin', 'test', null);
    assert.equal(await walletOf(userId), 1000);
});

test('paid online: less goes to the wallet, more is refused', async () => {
    const userId = await customer();
    const order = await place(plain, userId);
    await prisma.foodOrder.update({ where: { id: order.id }, data: { paymentMethod: 'razorpay', paymentStatus: 'paid', onlineAmount: order.total, razorpayPaymentId: `pay_${tag}` } });
    const paid = await row(order.id);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [keep(paid, plain.rice, 3), keep(paid, plain.dal)] }), /paid online/);
    const less = await edit(paid, [keep(paid, plain.rice, 1)]);
    consistent(less);
    assert.deepEqual([less.paymentMethod, less.paymentStatus, p(less.onlineAmount)], ['razorpay', 'paid', p(less.total)]);
    assert.equal(p(await walletOf(userId)), p(order.total) - p(less.total));
});

test('refused: after pickup, cancelled, empty, unchanged, stale total, a line that is gone', async () => {
    const order = await place(plain, await customer());
    const items = [keep(order, plain.rice, 1)];
    await assert.rejects(() => previewOrderEdit(order.id, { items: [] }), /at least one dish/);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [keep(order, plain.rice), keep(order, plain.dal)] }), /Nothing has been changed/);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [{ ...items[0], quantity: 0 }] }), /Quantity/);
    await assert.rejects(() => editOrderItems(order.id, { items, expectedTotal: 1 }, null), /new total is now/);
    await assert.rejects(() => editOrderItems(order.id, { items }, null), /new total is now/);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [{ lineId: 'a'.repeat(24), quantity: 1 }] }), /just changed/);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [...items, { itemId: gst.rice.id, quantity: 1 }] }), /no longer available/, 'another restaurant\'s dish');

    // Two admins saving at once: one wins.
    const { after } = await previewOrderEdit(order.id, { items });
    const both = await Promise.allSettled([1, 2].map(() => editOrderItems(order.id, { items, expectedTotal: after.total }, null)));
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    consistent(await row(order.id));

    await prisma.foodOrder.update({ where: { id: order.id }, data: { orderStatus: 'picked_up', pickedUpAt: new Date() } });
    const now = await row(order.id);
    await assert.rejects(() => previewOrderEdit(order.id, { items: [keep(now, plain.rice, 2)] }), /before the rider picks it up/);
    assert.match((await getOrderEditOptions(order.id)).refusal, /before the rider/);
});

test('the menu to add from: available dishes only, at the customer\'s price, with sizes', async () => {
    const order = await place(plain, await customer());
    await prisma.foodItem.update({ where: { id: plain.dal.id }, data: { isAvailable: false } });
    try {
        const o = await getOrderEditOptions(order.id);
        assert.equal(o.refusal, null);
        assert.equal(o.lines.length, 2);
        assert.deepEqual(o.dishes.map((d) => d.itemId).sort(), [plain.rice.id, plain.pizza.id].sort());
        assert.deepEqual(o.dishes.find((d) => d.itemId === plain.pizza.id).options.map((x) => x.price).sort(), [150, 250]);
        // A dish switched off since stays on the order it is already in.
        consistent(await edit(order, [keep(order, plain.rice, 1), keep(order, plain.dal)]));
    } finally {
        await prisma.foodItem.update({ where: { id: plain.dal.id }, data: { isAvailable: true } });
    }
});
