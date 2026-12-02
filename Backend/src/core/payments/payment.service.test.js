import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../utils/testIds.js';
import { recordTransaction, getBalance } from './transaction.service.js';
import {
    createPayment,
    markPaymentSuccess,
    markPaymentFailed,
    getPaymentsByOrder,
    getPaymentByGatewayId,
    findOrCreatePayment,
} from './payment.service.js';

/**
 * The Payment record: created when an order is placed, settled by the gateway
 * (or at once, for wallet payments). Needs a real Postgres -- the wallet debit
 * relies on the conditional UPDATE in recordTransaction.
 *
 * Every row is owned by this file: its own restaurant, users and orders, all
 * removed in test.after.
 */
const created = { orders: [], users: [], restaurants: [] };
let restaurantId = null;
let tag = null;

test.before(async () => {
    tag = uniqueTag('PSvc');
    const restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
        },
    });
    created.restaurants.push(restaurant.id);
    restaurantId = restaurant.id;
});

test.after(async () => {
    const users = created.users;
    await prisma.transaction.deleteMany({
        where: { OR: [{ orderId: { in: created.orders } }, { entityType: 'user', entityId: { in: users } }] },
    }).catch(() => {});
    await prisma.payment.deleteMany({ where: { orderId: { in: created.orders } } }).catch(() => {});
    await prisma.foodOrder.deleteMany({ where: { id: { in: created.orders } } }).catch(() => {});
    await prisma.wallet.deleteMany({ where: { entityType: 'user', entityId: { in: users } } }).catch(() => {});
    await prisma.foodUser.deleteMany({ where: { id: { in: users } } }).catch(() => {});
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } }).catch(() => {});
    await prisma.$disconnect();
});

const newUser = async () => {
    const user = await prisma.foodUser.create({ data: { phone: uniquePhone('5') } });
    created.users.push(user.id);
    return user.id;
};

const newOrder = async (userId, { paymentMethod = 'razorpay', total = 300 } = {}) => {
    const value = `${tag}-${uniqueTag('O')}`;
    const order = await prisma.foodOrder.create({
        data: {
            userId,
            restaurantId,
            order_id: value,
            orderId: value,
            orderStatus: 'created',
            paymentMethod,
            paymentStatus: 'created',
            addrStreet: '1 Test Street', addrCity: 'Indore', addrState: 'MP',
            subtotal: total,
            total,
        },
    });
    created.orders.push(order.id);
    return order.id;
};

test('a cash payment starts pending and moves no money', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId, { paymentMethod: 'cash' });

    const payment = await createPayment({ orderId, userId, amount: 300, method: 'cash' });
    assert.equal(payment.status, 'pending');
    assert.equal(payment.gateway, 'none');
    assert.equal(payment.currency, 'INR');
    assert.equal(Number(payment.amount), 300);

    const txns = await prisma.transaction.count({ where: { paymentId: payment.id } });
    assert.equal(txns, 0);
});

test('an online payment starts created with the gateway order recorded', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);
    const gatewayOrderId = `order_${uniqueTag('rz')}`;

    const payment = await createPayment({
        orderId, userId, amount: 300, method: 'razorpay', gateway: 'razorpay', gatewayOrderId,
        metadata: { note: 'x' },
    });
    assert.equal(payment.status, 'created');
    assert.equal(payment.gateway, 'razorpay');
    assert.equal(payment.gatewayOrderId, gatewayOrderId);
    assert.deepEqual(payment.metadata, { note: 'x' });
    assert.equal(await prisma.transaction.count({ where: { paymentId: payment.id } }), 0);
});

test('a wallet payment settles at once and debits the wallet exactly once', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId, { paymentMethod: 'wallet', total: 120.5 });
    await recordTransaction({ entityType: 'user', entityId: userId, type: 'credit', amount: 200 });

    const payment = await createPayment({ orderId, userId, amount: 120.5, method: 'wallet' });
    assert.equal(payment.status, 'success');

    const debits = await prisma.transaction.findMany({ where: { paymentId: payment.id } });
    assert.equal(debits.length, 1);
    assert.equal(debits[0].type, 'debit');
    assert.equal(debits[0].category, 'order_payment');
    assert.equal(debits[0].orderId, orderId);
    assert.equal(debits[0].idempotencyKey, `order_payment:${payment.id}`);
    assert.equal(Number(debits[0].amount), 120.5);

    assert.equal((await getBalance('user', userId)).balance, 79.5);
});

test('a wallet payment past the balance fails, records why, and moves nothing', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId, { paymentMethod: 'wallet', total: 500 });
    await recordTransaction({ entityType: 'user', entityId: userId, type: 'credit', amount: 100 });

    await assert.rejects(
        () => createPayment({ orderId, userId, amount: 500, method: 'wallet' }),
        /Insufficient balance/,
    );

    const [payment] = await getPaymentsByOrder(orderId);
    assert.equal(payment.status, 'failed');
    assert.match(String(payment.rawResponse?.error), /Insufficient balance/);
    assert.equal(await prisma.transaction.count({ where: { paymentId: payment.id } }), 0);
    assert.equal((await getBalance('user', userId)).balance, 100);
});

test('a wallet payment of zero is refused by the ledger and left failed', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId, { paymentMethod: 'wallet' });

    await assert.rejects(
        () => createPayment({ orderId, userId, amount: 0, method: 'wallet' }),
        /amount must be positive/,
    );
    const [payment] = await getPaymentsByOrder(orderId);
    assert.equal(payment.status, 'failed');
});

test('markPaymentSuccess records the gateway payment, and a repeat changes nothing', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);
    const payment = await createPayment({ orderId, userId, amount: 300, method: 'razorpay', gateway: 'razorpay' });
    const gatewayPaymentId = `pay_${uniqueTag('rz')}`;

    const ok = await markPaymentSuccess(payment.id, { gatewayPaymentId, rawResponse: { captured: true } });
    assert.equal(ok.status, 'success');
    assert.equal(ok.gatewayPaymentId, gatewayPaymentId);
    assert.deepEqual(ok.rawResponse, { captured: true });

    // A second callback (or the webhook after verify) must not overwrite it.
    const again = await markPaymentSuccess(payment.id, { gatewayPaymentId: 'pay_other', rawResponse: { second: true } });
    assert.equal(again.gatewayPaymentId, gatewayPaymentId);
    assert.deepEqual(again.rawResponse, { captured: true });

    const found = await getPaymentByGatewayId(gatewayPaymentId);
    assert.equal(found?.id, payment.id);
    assert.equal(await getPaymentByGatewayId('pay_other'), null);
});

test('markPaymentSuccess without details keeps the existing fields', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);
    const payment = await createPayment({ orderId, userId, amount: 300, method: 'razorpay' });

    const ok = await markPaymentSuccess(payment.id);
    assert.equal(ok.status, 'success');
    assert.equal(ok.gatewayPaymentId, null);
    assert.equal(ok.rawResponse, null);
});

test('marking an unknown payment is an error', async () => {
    const missing = '0'.repeat(24);
    await assert.rejects(() => markPaymentSuccess(missing), /Payment not found/);
    await assert.rejects(() => markPaymentFailed(missing, { x: 1 }), /Payment not found/);
});

test('markPaymentFailed records the reason when given, and keeps the old one when not', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);
    const payment = await createPayment({ orderId, userId, amount: 300, method: 'razorpay' });

    const failed = await markPaymentFailed(payment.id, { error: 'card declined' });
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.rawResponse, { error: 'card declined' });

    const again = await markPaymentFailed(payment.id);
    assert.equal(again.status, 'failed');
    assert.deepEqual(again.rawResponse, { error: 'card declined' });
});

test('getPaymentsByOrder lists only that order, newest first', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);
    const otherOrderId = await newOrder(userId);

    const first = await createPayment({ orderId, userId, amount: 300, method: 'razorpay' });
    await markPaymentFailed(first.id);
    const second = await createPayment({ orderId, userId, amount: 300, method: 'razorpay' });
    await createPayment({ orderId: otherOrderId, userId, amount: 300, method: 'cash' });

    const rows = await getPaymentsByOrder(orderId);
    assert.deepEqual(rows.map((r) => r.id).sort(), [first.id, second.id].sort());
    assert.ok(rows[0].createdAt >= rows[1].createdAt);
    assert.deepEqual(await getPaymentsByOrder('f'.repeat(24)), []);
});

test('findOrCreatePayment reuses a live payment and only replaces a failed one', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId);

    const first = await findOrCreatePayment({ orderId, userId, amount: 300, method: 'razorpay', gateway: 'razorpay' });
    assert.equal(first.status, 'created');

    const same = await findOrCreatePayment({ orderId, userId, amount: 300, method: 'razorpay', gateway: 'razorpay' });
    assert.equal(same.id, first.id);
    assert.equal((await getPaymentsByOrder(orderId)).length, 1);

    await markPaymentFailed(first.id, { error: 'timeout' });
    const retry = await findOrCreatePayment({ orderId, userId, amount: 300, method: 'razorpay', gateway: 'razorpay' });
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.status, 'created');
    assert.equal((await getPaymentsByOrder(orderId)).length, 2);
});

test('findOrCreatePayment on a wallet order debits once however often it is called', async () => {
    const userId = await newUser();
    const orderId = await newOrder(userId, { paymentMethod: 'wallet', total: 50 });
    await recordTransaction({ entityType: 'user', entityId: userId, type: 'credit', amount: 80 });

    const a = await findOrCreatePayment({ orderId, userId, amount: 50, method: 'wallet' });
    const b = await findOrCreatePayment({ orderId, userId, amount: 50, method: 'wallet' });
    assert.equal(a.id, b.id);
    assert.equal(a.status, 'success');
    assert.equal((await getBalance('user', userId)).balance, 30);
});
