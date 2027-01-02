import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { recordTransaction } from '../../../../core/payments/transaction.service.js';
import { buildEodRows, buildEodZoneRows, buildEodZoneTotals, getEodReport, paymentSplit } from './reportEod.service.js';
import { foldWalletGroups, getCustomerWalletReport } from './reportCustomerWallet.service.js';
import { getOnlinePaymentsReport, onlinePartOf } from './reportOnlinePayments.service.js';
import { resolveDayWindow } from './reportDays.js';
import { getRestaurantEodReport } from './reportRestaurantEod.service.js';
import { getTransactionReport } from './adminFinanceReport.service.js';
import { getDashboardStats } from './adminDashboard.service.js';

/**
 * EOD cumulative, customer wallet utilisation and online payments reports.
 * Everything is checked inside a zone (or a customer) this file creates, on a
 * day in the past, so other data in the database does not move the numbers.
 */
const tag = uniqueTag('MR');
const HERE = testPatch(11);
const DAY = '2025-03-10';
// 11:30 IST on DAY; and 00:30 IST on DAY, which is still the 9th in UTC.
const AT = new Date(`${DAY}T06:00:00Z`);
const EARLY = new Date('2025-03-09T19:00:00Z');
const created = { zones: [], restaurants: [], users: [], orders: [] };
let zoneId;
let restaurantId;
let user;
let seq = 0;

/** An order and its money record, both dated `at`. */
const makeOrder = async ({ at = AT, status = 'delivered', method = 'cash', paymentStatus = 'paid', wallet = 0, online = 0, total = 500, refund = 0 } = {}) => {
    const order = await prisma.foodOrder.create({
        data: {
            userId: user.id, restaurantId, zoneId,
            order_id: `${tag}${++seq}`,
            orderStatus: status, paymentMethod: method, paymentStatus,
            walletAmount: wallet, onlineAmount: online, refundAmount: refund,
            razorpayPaymentId: method === 'razorpay' ? `pay_${tag}${seq}` : null,
            addrStreet: '1 St', addrCity: 'Indore', addrState: 'MP',
            subtotal: 450, deliveryFee: 30, tax: 20, total, createdAt: at,
        },
    });
    created.orders.push(order.id);
    await prisma.foodTransaction.create({
        data: {
            orderId: order.id, userId: user.id, restaurantId, paymentMethod: method,
            status: status === 'delivered' ? 'captured' : 'pending',
            subtotal: 450, deliveryFee: 30, tax: 20, platformFee: 10, total, totalCustomerPaid: total,
            restaurantShare: 405, commissionAmount: 45, riderShare: 40, platformNetProfit: 15,
            createdAt: at,
        },
    });
    return order;
};

test.before(async () => {
    const zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring } });
    zoneId = zone.id;
    created.zones.push(zone.id);
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} Kitchen`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId },
    });
    restaurantId = r.id;
    created.restaurants.push(r.id);
    user = await prisma.foodUser.create({ data: { phone: uniquePhone('5'), name: `${tag} Customer` } });
    created.users.push(user.id);
});

test.after(async () => {
    const ids = created.orders;
    await prisma.foodTransactionHistory.deleteMany({ where: { transaction: { orderId: { in: ids } } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.transaction.deleteMany({ where: { entityType: 'user', entityId: { in: created.users } } });
    await prisma.wallet.deleteMany({ where: { entityType: 'user', entityId: { in: created.users } } }).catch(() => {});
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.$disconnect();
});

// ─── pure ────────────────────────────────────────────────────────────────────

test('day windows are India days, and a range is capped', () => {
    const w = resolveDayWindow({ fromDate: '2025-03-01', toDate: '2025-03-03' });
    assert.equal(w.days, 3);
    assert.equal(w.gte.toISOString(), '2025-02-28T18:30:00.000Z');
    assert.equal(resolveDayWindow({}), null);
    assert.equal(resolveDayWindow({}, { defaultDays: 7 }).days, 7);
    assert.throws(() => resolveDayWindow({ fromDate: '2025-01-01', toDate: '2025-12-01' }, { maxDays: 92 }));
    assert.throws(() => resolveDayWindow({ fromDate: '2025-03-05', toDate: '2025-03-01' }));
});

test('EOD rows bucket by IST day, include empty days and run cumulative totals', () => {
    const w = resolveDayWindow({ fromDate: '2025-03-09', toDate: '2025-03-11' });
    const tx = (at, orderStatus) => ({
        createdAt: new Date(at), subtotal: 450, total: 500, totalCustomerPaid: 500, restaurantShare: 405,
        commissionAmount: 45, riderShare: 40, platformNetProfit: 15, deliveryFee: 30, tax: 20, taxAmount: 0,
        platformFee: 0, packagingFee: 0, discount: 0, order: { orderStatus, refundAmount: 0 },
    });
    const { rows, totals } = buildEodRows(w, [
        tx('2025-03-09T19:00:00Z', 'delivered'), // 10th, 00:30 IST
        tx('2025-03-10T10:00:00Z', 'cancelled_by_user'),
        tx('2025-03-11T05:00:00Z', 'delivered'),
    ]);
    assert.deepEqual(rows.map((r) => r.date), ['2025-03-09', '2025-03-10', '2025-03-11']);
    assert.equal(rows[0].deliveredOrders, 0);
    assert.equal(rows[1].deliveredOrders, 1);
    assert.equal(rows[1].cancelledOrders, 1);
    // No fee recorded: the pricing equation gives 500 - 450 - 30 - 20 = 0.
    assert.equal(rows[1].platformFee, 0);
    assert.equal(rows[2].cumulativeGrossOrderValue, 1000);
    assert.equal(totals.deliveredOrders, 2);
    assert.equal(totals.restaurantAmount, 810);
    assert.equal(totals.cancelledValue, 500);
});

test('EOD zone rows: a row per day per branch, small zones under their main zone', () => {
    const w = resolveDayWindow({ fromDate: '2025-03-10', toDate: '2025-03-11' });
    const zones = new Map([
        ['a', { id: 'a', name: 'cumbum', zoneName: 'CUMBUM BRANCH', parentZoneId: null }],
        ['a1', { id: 'a1', name: 'cumbum east', parentZoneId: 'a' }],
        ['b', { id: 'b', name: 'MARKAPUR BRANCH', parentZoneId: null }],
    ]);
    const tx = (at, rz, oz, orderStatus = 'delivered') => ({
        createdAt: new Date(at), subtotal: 450, total: 500, totalCustomerPaid: 500, restaurantShare: 405,
        commissionAmount: 45, riderShare: 40, platformNetProfit: 15, deliveryFee: 30, tax: 20, taxAmount: 0,
        platformFee: 0, packagingFee: 0, discount: 0, restaurant: { zoneId: rz }, order: { orderStatus, refundAmount: 0, zoneId: oz },
    });
    const list = [
        tx('2025-03-10T05:00:00Z', 'b', 'b'),
        tx('2025-03-10T06:00:00Z', 'a1', 'a'), // small zone counts under CUMBUM
        tx('2025-03-10T07:00:00Z', null, 'a'), // restaurant with no zone: the order's
        tx('2025-03-11T05:00:00Z', null, null, 'cancelled_by_user'),
        tx('2025-03-12T05:00:00Z', 'a', 'a'), // outside the range
    ];
    list[0].isRestaurantSettled = true; // MARKAPUR's order is paid, CUMBUM's two are not
    const branches = buildEodZoneTotals(w, list, zones);
    assert.deepEqual(
        branches.map((b) => [b.zoneName, b.deliveredOrders, b.cancelledOrders, b.restaurantAmount, b.restaurantPaid, b.restaurantBalance]),
        [['CUMBUM BRANCH', 2, 0, 810, 0, 810], ['MARKAPUR BRANCH', 1, 0, 405, 405, 0], ['No zone', 0, 1, 0, 0, 0]],
    );
    const { totals } = buildEodRows(w, list);
    for (const f of ['grossOrderValue', 'restaurantAmount', 'restaurantPaid', 'restaurantBalance', 'platformCommission', 'gst']) {
        assert.equal(branches.reduce((sum, b) => sum + b[f], 0), totals[f], f);
    }
    const rows = buildEodZoneRows(w, list, zones);
    assert.deepEqual(rows.map((r) => [r.date, r.zoneName, r.deliveredOrders, r.cancelledOrders]), [
        ['2025-03-10', 'CUMBUM BRANCH', 2, 0],
        ['2025-03-10', 'MARKAPUR BRANCH', 1, 0],
        ['2025-03-11', 'No zone', 0, 1],
    ]);
    assert.equal(rows[0].grossOrderValue, 1000);
    // The branch rows of a day add up to its day row.
    const day = buildEodRows(w, list).rows[0];
    assert.equal(rows[0].grossOrderValue + rows[1].grossOrderValue, day.grossOrderValue);
});

test('EOD: how an order was paid always adds up to its value', () => {
    const split = (order, total = 500) => paymentSplit({ total, totalCustomerPaid: total, order });
    assert.deepEqual(split({ paymentMethod: 'cash' }), { online: 0, wallet: 0, cod: 50000 });
    assert.deepEqual(split({ paymentMethod: 'razorpay', onlineAmount: 500 }), { online: 50000, wallet: 0, cod: 0 });
    assert.deepEqual(split({ paymentMethod: 'razorpay', onlineAmount: 0 }), { online: 50000, wallet: 0, cod: 0 }, 'old orders kept no online amount');
    assert.deepEqual(split({ paymentMethod: 'razorpay_qr' }), { online: 50000, wallet: 0, cod: 0 }, 'QR at the door');
    assert.deepEqual(split({ paymentMethod: 'razorpay', walletAmount: 120, onlineAmount: 380 }), { online: 38000, wallet: 12000, cod: 0 });
    assert.deepEqual(split({ paymentMethod: 'wallet', walletAmount: 500 }), { online: 0, wallet: 50000, cod: 0 });
});

test('wallet groups split cashback and bonus out of top-ups', () => {
    const byUser = foldWalletGroups([
        { entityId: 'u1', type: 'credit', category: 'wallet_topup', _sum: { amount: '300' }, _count: { _all: 3 } },
        { entityId: 'u1', type: 'credit', category: 'order_refund', _sum: { amount: '40' }, _count: { _all: 1 } },
        { entityId: 'u1', type: 'debit', category: 'order_payment', _sum: { amount: '120.50' }, _count: { _all: 1 } },
    ], [{ entityId: 'u1', _sum: { amount: '50' } }], [{ entityId: 'u1', _sum: { amount: '25' } }]);
    const u = byUser.get('u1');
    assert.equal(u.credits.topup, 22500);
    assert.equal(u.credits.cashback, 5000);
    assert.equal(u.credits.topupBonus, 2500);
    assert.equal(u.credits.refund, 4000);
    assert.equal(u.credited, 34000);
    assert.equal(u.spentOnOrders, 12050);
});

test('the online part of an order', () => {
    assert.equal(onlinePartOf({ onlineAmount: 0, total: '500', walletAmount: '120' }), 380);
    assert.equal(onlinePartOf({ onlineAmount: '380', total: 500, walletAmount: 120 }), 380);
    assert.equal(onlinePartOf({ onlineAmount: 0, total: 500, walletAmount: 0 }), 500);
});

// ─── against the database ────────────────────────────────────────────────────

test('EOD report for a zone and day, agreeing with the Transaction report', async () => {
    await makeOrder();
    await makeOrder({ at: EARLY });
    await makeOrder({ status: 'cancelled_by_restaurant', paymentStatus: 'cod_pending' });

    const report = await getEodReport({ fromDate: DAY, toDate: DAY, zoneId });
    assert.equal(report.rows.length, 1);
    const day = report.rows[0];
    assert.equal(day.deliveredOrders, 2, 'both delivered orders fall on the IST day');
    assert.equal(day.cancelledOrders, 1);
    assert.equal(day.grossOrderValue, 1000);
    assert.equal(day.restaurantAmount, 810);
    assert.equal(day.platformCommission, 90);
    assert.equal(day.deliveryCharges, 60);
    assert.equal(day.platformFee, 20);
    assert.equal(day.gst, 40);
    assert.equal(report.totals.adminEarning, 30);

    const tr = await getTransactionReport({
        zone: zoneId,
        fromDate: new Date(`${DAY}T00:00:00+05:30`).toISOString(),
        toDate: new Date(`${DAY}T23:59:59.999+05:30`).toISOString(),
    });
    assert.equal(tr.summary.restaurantEarning, report.totals.restaurantAmount);
    assert.equal(tr.summary.adminEarning, report.totals.adminEarning);
    assert.equal(tr.summary.deliverymanEarning, report.totals.riderEarning);
});

test('restaurant EOD: one row per order, totals agree with the EOD report', async () => {
    const q = { fromDate: DAY, toDate: DAY };
    const mine = { ...q, zoneId, restaurantId };
    const report = await getRestaurantEodReport(mine);
    const { summary, orders, restaurants, pagination } = report;
    const eod = (await getEodReport({ ...q, zoneId })).totals;
    assert.deepEqual([summary.totalOrders, summary.deliveredOrders, summary.cancelledOrders], [3, 2, 1]);
    assert.deepEqual(
        [summary.totalAmount, summary.restaurantAmount, summary.commission, summary.riderAmount],
        [eod.grossOrderValue, eod.restaurantAmount, eod.platformCommission, eod.riderEarning],
    );
    assert.equal(orders.length, 3);
    const cancelled = orders.find((o) => o.status === 'Cancelled');
    assert.deepEqual([cancelled.cancelledBy, cancelled.orderAmount, cancelled.restaurantAmount, cancelled.commission], ['restaurant', 500, 0, 0]);
    const delivered = orders.filter((o) => o.status === 'Delivered');
    assert.equal(delivered.reduce((s, o) => s + o.restaurantAmount, 0), summary.restaurantAmount, 'rows add up to the tile');
    assert.equal(orders[0].branch, `${tag} Zone`);
    assert.deepEqual([delivered[0].detail.itemTotal, delivered[0].detail.deliveryFee, delivered[0].detail.settledAt], [450, 30, null]);
    assert.equal(restaurants.length, 1);
    assert.equal(restaurants[0].restaurantAmount, 810);
    assert.equal(pagination.total, 3);

    // Paid only once the order is marked settled.
    assert.equal(summary.restaurantPaid, 0);
    await prisma.foodTransaction.update({ where: { orderId: delivered[0].id }, data: { isRestaurantSettled: true } });
    try {
        assert.equal((await getRestaurantEodReport(mine)).summary.restaurantPaid, 405);
    } finally {
        await prisma.foodTransaction.update({ where: { orderId: delivered[0].id }, data: { isRestaurantSettled: false } });
    }

    // Platform fee: cancelled orders add none, and it agrees with the EOD report.
    assert.equal(summary.platformFee, eod.platformFee);
    assert.deepEqual([summary.platformFee, delivered[0].platformFee, cancelled.platformFee], [20, 10, 0]);

    // GST and how it was paid: as the EOD report; a cancelled order adds to neither.
    assert.deepEqual([summary.gst, summary.onlineAmount, summary.offlineAmount, summary.walletAmount], [eod.gst, eod.onlinePayments, eod.codPayments, eod.walletPayments]);
    assert.deepEqual([summary.gst, delivered[0].gst, cancelled.gst, restaurants[0].gst], [40, 20, 0, 40]);
    assert.equal(cancelled.paidBy, '', 'cancelled before anyone paid');
    const one = { id: delivered[0].id };
    const payment = { paymentMethod: true, paymentStatus: true, walletAmount: true, onlineAmount: true };
    const was = await prisma.foodOrder.findUnique({ where: one, select: payment });
    const wasCancelled = await prisma.foodOrder.findUnique({ where: { id: cancelled.id }, select: payment });
    try {
        for (const [data, label, parts] of [
            [{ paymentMethod: 'cash', walletAmount: 0, onlineAmount: 0 }, 'Offline', [0, 500, 0]],
            [{ paymentMethod: 'razorpay', walletAmount: 0, onlineAmount: 500 }, 'Online', [500, 0, 0]],
            [{ paymentMethod: 'razorpay_qr', walletAmount: 0, onlineAmount: 0 }, 'Online', [500, 0, 0]],
            [{ paymentMethod: 'wallet', walletAmount: 500, onlineAmount: 0 }, 'Wallet', [0, 0, 500]],
            [{ paymentMethod: 'razorpay', walletAmount: 120, onlineAmount: 380 }, 'Online + Wallet', [380, 0, 120]],
            [{ paymentMethod: 'cash', walletAmount: 200, onlineAmount: 0 }, 'Wallet + Offline', [0, 300, 200]],
        ]) {
            await prisma.foodOrder.update({ where: one, data });
            const r = await getRestaurantEodReport(mine);
            assert.equal(r.orders.find((o) => o.id === one.id).paidBy, label);
            const other = await prisma.foodTransaction.findUnique({ where: { orderId: delivered[1].id }, include: { order: true } });
            const rest = paymentSplit(other);
            assert.deepEqual(
                [r.summary.onlineAmount - rest.online / 100, r.summary.offlineAmount - rest.cod / 100, r.summary.walletAmount - rest.wallet / 100],
                parts, label,
            );
            assert.equal(r.summary.onlineAmount + r.summary.offlineAmount + r.summary.walletAmount, r.summary.totalAmount);
        }
        // Paid online, then cancelled and refunded: it was still paid online.
        await prisma.foodOrder.update({ where: { id: cancelled.id }, data: { paymentMethod: 'razorpay', paymentStatus: 'refunded', onlineAmount: 500 } });
        const r = await getRestaurantEodReport(mine);
        assert.equal(r.orders.find((o) => o.id === cancelled.id).paidBy, 'Online');
        assert.equal(r.summary.onlineAmount + r.summary.offlineAmount + r.summary.walletAmount, r.summary.totalAmount, 'in no total');
    } finally {
        await prisma.foodOrder.update({ where: one, data: was });
        await prisma.foodOrder.update({ where: { id: cancelled.id }, data: wasCancelled });
    }

    // Delivered By, and the delivery agent filter.
    assert.equal(report.riders.length, 0);
    assert.equal(delivered[0].deliveredBy, '');
    const rider = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved' } });
    try {
        await prisma.foodTransaction.update({ where: { orderId: delivered[0].id }, data: { deliveryPartnerId: rider.id } });
        const his = await getRestaurantEodReport({ ...mine, deliveryPartnerId: rider.id });
        assert.deepEqual([his.orders.length, his.orders[0].deliveredBy, his.summary.totalAmount, his.pagination.total], [1, rider.name, 500, 1]);
        assert.deepEqual(his.riders.map((r) => r.id), [rider.id]);
        assert.equal((await getRestaurantEodReport(mine)).summary.totalOrders, 3, 'no filter: every order');
        await assert.rejects(() => getRestaurantEodReport({ ...mine, deliveryPartnerId: 'x' }), /Invalid deliveryPartnerId/);
    } finally {
        await prisma.foodTransaction.update({ where: { orderId: delivered[0].id }, data: { deliveryPartnerId: null } });
        await prisma.foodDeliveryPartner.delete({ where: { id: rider.id } });
    }

    // One status only: its orders and pages, with both counts unchanged.
    for (const [status, label, count] of [['delivered', 'Delivered', 2], ['cancelled', 'Cancelled', 1]]) {
        const only = await getRestaurantEodReport({ ...mine, status });
        assert.deepEqual([only.orders.length, only.pagination.total], [count, count], status);
        assert.ok(only.orders.every((o) => o.status === label));
        assert.deepEqual([only.summary.deliveredOrders, only.summary.cancelledOrders], [2, 1]);
    }
    await assert.rejects(() => getRestaurantEodReport({ ...mine, status: 'pending' }), /Status must be/);

    // Pages: the tiles still cover every order.
    const second = await getRestaurantEodReport({ ...mine, limit: 2, page: 2 });
    assert.deepEqual([second.orders.length, second.orders[0].sl, second.summary.totalOrders, second.pagination.totalPages], [1, 3, 3, 2]);

    // City, and filters that match nothing.
    const city = await prisma.foodCity.create({ data: { name: `${tag} City`, nameKey: `${tag} city`.toLowerCase(), state: 'AP' } });
    try {
        assert.equal((await getRestaurantEodReport({ ...q, cityId: city.id })).summary.totalOrders, 0);
        await prisma.foodZone.update({ where: { id: zoneId }, data: { cityId: city.id } });
        assert.equal((await getRestaurantEodReport({ ...q, cityId: city.id })).summary.totalOrders, 3);
    } finally {
        await prisma.foodZone.update({ where: { id: zoneId }, data: { cityId: null } });
        await prisma.foodCity.delete({ where: { id: city.id } });
    }
    assert.equal((await getRestaurantEodReport({ ...q, zoneId: 'No such zone' })).summary.totalOrders, 0);
    await assert.rejects(() => getRestaurantEodReport({ ...q, restaurantId: 'x' }), /Invalid restaurantId/);
});

test("EOD report for All Zones names the branch of each day row", async () => {
    const all = await getEodReport({ fromDate: DAY, toDate: DAY });
    const mine = all.zoneRows.filter((r) => r.zoneId === zoneId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].zoneName, `${tag} Zone`);
    assert.equal(mine[0].deliveredOrders, 2);
    assert.equal(mine[0].cancelledOrders, 1);
    const branch = all.zoneTotals.find((r) => r.zoneId === zoneId);
    assert.equal(branch.restaurantAmount, 810);
    assert.equal(branch.restaurantPaid + branch.restaurantBalance, 810);
    // A zone picked: no branch rows.
    assert.equal((await getEodReport({ fromDate: DAY, toDate: DAY, zoneId })).zoneRows, undefined);
});

test('customer wallet report: credits by source, spend and balance per customer', async () => {
    const credit = (amount, category, description) => recordTransaction({
        entityType: 'user', entityId: user.id, type: 'credit', amount, category, description,
    });
    await credit(300, 'wallet_topup', 'Wallet top-up');
    await credit(50, 'wallet_topup', 'Cashback on order');
    await credit(20, 'referral_reward', 'Referral reward');
    await credit(15, 'adjustment', 'Added by admin: sorry');
    await recordTransaction({
        entityType: 'user', entityId: user.id, type: 'debit', amount: 100, category: 'order_payment', description: 'Order payment',
    });

    const report = await getCustomerWalletReport({ search: tag });
    assert.equal(report.customers.length, 1);
    const row = report.customers[0];
    assert.equal(row.credits.topup, 300);
    assert.equal(row.credits.cashback, 50);
    assert.equal(row.credits.referral, 20);
    assert.equal(row.credits.adminCredit, 15);
    assert.equal(row.credited, 385);
    assert.equal(row.spentOnOrders, 100);
    assert.equal(row.currentBalance, 285);
    assert.ok(report.summary.customersUsingWallet >= 1);
    assert.ok(report.creditsBySource.find((s) => s.key === 'topup').amount >= 300);
});

test('online payments: Razorpay and QR orders that were paid, at their online part', async () => {
    await makeOrder({ method: 'razorpay', total: 500 });
    await makeOrder({ method: 'razorpay', total: 500, wallet: 120, online: 380 });
    await makeOrder({ method: 'razorpay_qr', total: 200 });
    await makeOrder({ method: 'razorpay', paymentStatus: 'failed', status: 'cancelled_by_user' });

    const report = await getOnlinePaymentsReport({ fromDate: DAY, toDate: DAY, zoneId });
    assert.equal(report.summary.orders.count, 3);
    assert.equal(report.summary.orders.amount, 1080);
    assert.equal(report.summary.topups.included, false, 'top-ups have no zone');
    assert.equal(report.payments.length, 3);
    const split = report.payments.find((p) => p.method === 'Razorpay + Wallet');
    assert.equal(split.amount, 380);
    assert.ok(report.payments.every((p) => p.status === 'Paid'));

    const dash = await getDashboardStats({ from: DAY, to: DAY, zoneId });
    assert.equal(dash.onlinePayments.total, 1080, 'the dashboard tile agrees with the screen');
});

// Last: the tests above count the orders of this day.
test('EOD report: online and COD per branch and in total', async () => {
    const before = await getEodReport({ fromDate: DAY, toDate: DAY, zoneId });
    await makeOrder({ method: 'razorpay', total: 500, wallet: 120, online: 380 });
    await makeOrder({ total: 500 });
    const { totals, rows } = await getEodReport({ fromDate: DAY, toDate: DAY, zoneId });
    assert.equal(totals.onlinePayments - before.totals.onlinePayments, 380);
    assert.equal(totals.walletPayments - before.totals.walletPayments, 120);
    assert.equal(totals.codPayments - before.totals.codPayments, 500);
    assert.equal(totals.onlinePayments + totals.walletPayments + totals.codPayments, totals.grossOrderValue);
    assert.equal(rows[0].codPayments, totals.codPayments);
    const all = await getEodReport({ fromDate: DAY, toDate: DAY });
    const branch = all.zoneTotals.find((r) => r.zoneId === zoneId);
    assert.equal(branch.onlinePayments, totals.onlinePayments);
    assert.equal(branch.codPayments, totals.codPayments);
});
