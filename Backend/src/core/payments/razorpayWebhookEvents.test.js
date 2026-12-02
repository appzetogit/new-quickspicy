import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

import { prisma } from '../../config/prisma.js';
import { config } from '../../config/env.js';
import { uniquePhone, uniqueTag } from '../../utils/testIds.js';
import {
    __setRazorpayForTests,
    isRazorpayConfigured,
    getAdminRazorpayWebhookSecret,
} from '../../modules/food/orders/helpers/razorpay.helper.js';
import { handleRazorpayWebhook } from './controllers/razorpayWebhook.controller.js';

/**
 * Every event the Razorpay webhook handles, against real order rows.
 *
 * Orders here are created with orderStatus 'created' (already past
 * pending_payment), so finalizeOrderPayment is a no-op and the tests see only
 * what the webhook itself writes. Razorpay is either absent or the test double
 * -- never the network: the "not configured" cases are skipped if real keys
 * are present.
 */
const WEBHOOK_SECRET = 'whsec_events_test';
const created = { orders: [], users: [], restaurants: [] };
let restaurantId = null;
let userId = null;
let tag = null;
let savedSecret;

test.before(async () => {
    savedSecret = config.razorpayWebhookSecret;
    config.razorpayWebhookSecret = WEBHOOK_SECRET;
    tag = uniqueTag('RzWh');

    const restaurant = await prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved' },
    });
    created.restaurants.push(restaurant.id);
    restaurantId = restaurant.id;

    const user = await prisma.foodUser.create({ data: { phone: uniquePhone('7') } });
    created.users.push(user.id);
    userId = user.id;
});

test.after(async () => {
    config.razorpayWebhookSecret = savedSecret;
    __setRazorpayForTests(null);
    const ids = created.orders;
    await prisma.foodOrderRefund.deleteMany({ where: { orderId: { in: ids } } }).catch(() => {});
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } }).catch(() => {});
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } }).catch(() => {});
    await prisma.transaction.deleteMany({ where: { orderId: { in: ids } } }).catch(() => {});
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } }).catch(() => {});
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } }).catch(() => {});
    await prisma.$disconnect();
});

const rzId = (prefix) => `${prefix}_${uniqueTag('w')}`;

/** An online order waiting on Razorpay order `razorpayOrderId`. */
const onlineOrder = async ({
    total = 300, walletAmount = 0, onlineAmount = 0, paymentStatus = 'created', razorpayPaymentId = null,
} = {}) => {
    const value = `${tag}-${uniqueTag('O')}`;
    const razorpayOrderId = rzId('order');
    const order = await prisma.foodOrder.create({
        data: {
            userId,
            restaurantId,
            order_id: value,
            orderId: value,
            orderStatus: 'created',
            paymentMethod: 'razorpay',
            paymentStatus,
            razorpayOrderId,
            razorpayPaymentId,
            addrStreet: '1 Test Street', addrCity: 'Indore', addrState: 'MP',
            subtotal: total,
            total,
            walletAmount,
            onlineAmount,
        },
    });
    created.orders.push(order.id);
    return order;
};

const orderRow = (id) => prisma.foodOrder.findUnique({
    where: { id },
    select: { paymentStatus: true, razorpayPaymentId: true, refundStatus: true, refundAmount: true },
});

const fakeRes = () => ({
    code: 200,
    body: undefined,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
});

/** Deliver `body` signed with `secret` (or a given signature / raw body). */
const deliver = async (body, { secret = WEBHOOK_SECRET, signature, rawBody } = {}) => {
    const raw = rawBody === undefined ? Buffer.from(JSON.stringify(body)) : rawBody;
    const sig = signature !== undefined
        ? signature
        : crypto.createHmac('sha256', secret).update(raw || '').digest('hex');
    const res = fakeRes();
    const headers = sig === null ? {} : { 'x-razorpay-signature': sig };
    await handleRazorpayWebhook({ headers, body, rawBody: raw }, res);
    return res;
};

const captured = (order, { amount, id = rzId('pay') } = {}) => ({
    event: 'payment.captured',
    payload: { payment: { entity: { id, order_id: order.razorpayOrderId, amount, amount_refunded: 0, currency: 'INR' } } },
});

// ----- signature -----

test('no signature, no raw body, or a wrong-length signature is a 400', async () => {
    const body = { event: 'payment.failed', payload: {} };
    assert.equal((await deliver(body, { signature: null })).code, 400);
    assert.equal((await deliver(body, { rawBody: null })).code, 400);
    assert.equal((await deliver(body, { signature: 'abc' })).code, 400);
    const res = await deliver(body, { secret: 'not_the_secret' });
    assert.equal(res.code, 400);
    assert.equal(res.body, 'Invalid signature');
});

test('with no webhook secret configured every delivery is refused', { skip: Boolean(getAdminRazorpayWebhookSecret()) }, async () => {
    config.razorpayWebhookSecret = '';
    try {
        const res = await deliver({ event: 'payment.failed', payload: {} }, { secret: '' });
        assert.equal(res.code, 400);
    } finally {
        config.razorpayWebhookSecret = WEBHOOK_SECRET;
    }
});

test('a body changed after signing is refused and touches nothing', async () => {
    const order = await onlineOrder({ total: 300 });
    const genuine = captured(order, { amount: 30000 });
    const signature = crypto.createHmac('sha256', WEBHOOK_SECRET).update(JSON.stringify(genuine)).digest('hex');
    const tampered = captured(order, { amount: 30000, id: 'pay_attacker' });
    const res = await deliver(tampered, { signature, rawBody: Buffer.from(JSON.stringify(tampered)) });
    assert.equal(res.code, 400);
    assert.equal((await orderRow(order.id)).paymentStatus, 'created');
});

test('an event the handler does not know is acknowledged and ignored', async () => {
    const res = await deliver({ event: 'subscription.charged', payload: {} });
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, { status: 'ok' });
});

test('a malformed payload is a 500 so Razorpay retries it', async () => {
    const res = await deliver({ event: 'payment.failed', payload: {} });
    assert.equal(res.code, 500);
});

// ----- payment.captured -----

test('payment.captured for the right amount marks the order paid, once', async () => {
    const order = await onlineOrder({ total: 349.5 });
    const first = await deliver(captured(order, { amount: 34950, id: 'pay_first_' + order.id }));
    assert.equal(first.code, 200);
    let row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'paid');
    assert.equal(row.razorpayPaymentId, 'pay_first_' + order.id);

    // Redelivered (or a second capture event): acknowledged, nothing rewritten.
    const again = await deliver(captured(order, { amount: 34950, id: 'pay_second_' + order.id }));
    assert.equal(again.code, 200);
    row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'paid');
    assert.equal(row.razorpayPaymentId, 'pay_first_' + order.id);
});

test('payment.captured recovers an order an earlier failure event marked failed', async () => {
    const order = await onlineOrder({ total: 200, paymentStatus: 'failed' });
    await deliver(captured(order, { amount: 20000 }));
    assert.equal((await orderRow(order.id)).paymentStatus, 'paid');
});

test('on a split order only the online part is expected from Razorpay', async () => {
    const order = await onlineOrder({ total: 500, walletAmount: 300, onlineAmount: 200 });
    // The full total is the wrong amount for a split order.
    await deliver(captured(order, { amount: 50000 }));
    assert.equal((await orderRow(order.id)).paymentStatus, 'failed');

    const ok = await onlineOrder({ total: 500, walletAmount: 300, onlineAmount: 200 });
    await deliver(captured(ok, { amount: 20000 }));
    assert.equal((await orderRow(ok.id)).paymentStatus, 'paid');
});

test('a captured amount that does not match is never marked paid', async () => {
    const order = await onlineOrder({ total: 300 });
    const res = await deliver(captured(order, { amount: 100, id: 'pay_short_' + order.id }));
    assert.equal(res.code, 200, 'acknowledged: a retry would not change the amount');
    const row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'failed');
    assert.equal(row.razorpayPaymentId, 'pay_short_' + order.id, 'kept for the person who reviews it');

    const garbled = await onlineOrder({ total: 300 });
    await deliver(captured(garbled, { amount: 'lots' }));
    assert.equal((await orderRow(garbled.id)).paymentStatus, 'failed');
});

test('a mismatched capture does not undo an order that is already paid', async () => {
    const order = await onlineOrder({ total: 300, paymentStatus: 'paid', razorpayPaymentId: 'pay_original' });
    await deliver(captured(order, { amount: 1, id: 'pay_stray' }));
    const row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'paid');
    assert.equal(row.razorpayPaymentId, 'pay_original');
});

test('a late capture event does not turn a refunded order back into a paid one', async () => {
    const order = await onlineOrder({ total: 300, paymentStatus: 'refunded', razorpayPaymentId: 'pay_refunded' });
    assert.equal((await deliver(captured(order, { amount: 30000, id: 'pay_refunded' }))).code, 200);
    assert.equal((await orderRow(order.id)).paymentStatus, 'refunded');

    // Nor does a mismatched one mark it failed or overwrite the payment id the
    // refund webhooks match on.
    await deliver(captured(order, { amount: 5, id: 'pay_other' }));
    const row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'refunded');
    assert.equal(row.razorpayPaymentId, 'pay_refunded');
});

// ----- payment.captured with no order (orphan payment) -----

const orphan = (amount, amountRefunded = 0) => ({
    event: 'payment.captured',
    payload: { payment: { entity: { id: rzId('pay'), order_id: rzId('order'), amount, amount_refunded: amountRefunded } } },
});

test('an orphan payment without Razorpay configured is acknowledged', { skip: isRazorpayConfigured() }, async () => {
    const res = await deliver(orphan(10000));
    assert.equal(res.code, 200);
});

test('an orphan payment is refunded only if it was for a food order, and only what is left', async () => {
    const refunds = [];
    let purpose = 'food_order';
    const fake = {
        orders: { fetch: async (id) => ({ id, notes: { purpose, orderId: 'FOD-gone' } }) },
        payments: { refund: async (id, opts) => { refunds.push({ id, ...opts }); return { id: rzId('rfnd') }; } },
    };
    __setRazorpayForTests(fake);
    try {
        const partly = orphan(30000, 10000);
        assert.equal((await deliver(partly)).code, 200);
        assert.equal(refunds.length, 1);
        assert.equal(refunds[0].id, partly.payload.payment.entity.id);
        assert.equal(refunds[0].amount, 20000, 'only the part not yet refunded');
        assert.equal(refunds[0].notes.reason, 'order_no_longer_exists');

        // Already fully refunded: nothing more.
        assert.equal((await deliver(orphan(30000, 30000))).code, 200);
        assert.equal(refunds.length, 1);

        // A wallet top-up or subscription payment is never touched.
        purpose = 'wallet_topup';
        assert.equal((await deliver(orphan(30000))).code, 200);
        assert.equal(refunds.length, 1);

        // The refund call failing asks Razorpay to retry.
        purpose = 'food_order';
        fake.payments.refund = async () => { throw { error: { description: 'gateway down' } }; };
        assert.equal((await deliver(orphan(30000))).code, 500);
    } finally {
        __setRazorpayForTests(null);
    }
});

// ----- payment.failed -----

const failed = (order) => ({
    event: 'payment.failed',
    payload: { payment: { entity: { id: rzId('pay'), order_id: order.razorpayOrderId, error_description: 'declined' } } },
});

test('payment.failed records the failure but never on a paid or refunded order', async () => {
    const open = await onlineOrder({ total: 300 });
    assert.equal((await deliver(failed(open))).code, 200);
    assert.equal((await orderRow(open.id)).paymentStatus, 'failed');

    // Redelivered: still failed, still 200.
    assert.equal((await deliver(failed(open))).code, 200);
    assert.equal((await orderRow(open.id)).paymentStatus, 'failed');

    for (const status of ['paid', 'refunded']) {
        const settled = await onlineOrder({ total: 300, paymentStatus: status });
        assert.equal((await deliver(failed(settled))).code, 200);
        assert.equal((await orderRow(settled.id)).paymentStatus, status);
    }

    // No order at all: acknowledged.
    assert.equal((await deliver(failed({ razorpayOrderId: rzId('order') }))).code, 200);
});

// ----- payment.authorized / order.paid -----

test('payment.authorized with no matching order or no ids is acknowledged', async () => {
    assert.equal((await deliver({ event: 'payment.authorized', payload: { payment: { entity: { order_id: rzId('order') } } } })).code, 200);
    assert.equal((await deliver({ event: 'order.paid', payload: {} })).code, 200);
});

test('without Razorpay configured, an authorised payment leaves the order as it is', { skip: isRazorpayConfigured() }, async () => {
    const order = await onlineOrder({ total: 300 });
    const res = await deliver({ event: 'payment.authorized', payload: { payment: { entity: { order_id: order.razorpayOrderId } } } });
    assert.equal(res.code, 200);
    assert.equal((await orderRow(order.id)).paymentStatus, 'created');
});

test('payment.authorized captures the held payment and marks the order paid', async () => {
    const order = await onlineOrder({ total: 300 });
    const captures = [];
    const payments = [{ id: rzId('pay'), status: 'authorized', amount: 30000, currency: 'INR' }];
    __setRazorpayForTests({
        orders: { fetchPayments: async () => ({ items: payments }) },
        payments: { capture: async (id, amount, currency) => { captures.push({ id, amount, currency }); return { id, status: 'captured' }; } },
    });
    try {
        const res = await deliver({ event: 'payment.authorized', payload: { payment: { entity: { order_id: order.razorpayOrderId } } } });
        assert.equal(res.code, 200);
        assert.deepEqual(captures, [{ id: payments[0].id, amount: 30000, currency: 'INR' }]);
        const row = await orderRow(order.id);
        assert.equal(row.paymentStatus, 'paid');
        assert.equal(row.razorpayPaymentId, payments[0].id);
    } finally {
        __setRazorpayForTests(null);
    }
});

test('order.paid with the wrong captured amount is left for review', async () => {
    const order = await onlineOrder({ total: 300 });
    __setRazorpayForTests({
        orders: { fetchPayments: async () => ({ items: [{ id: rzId('pay'), status: 'captured', amount: 100 }] }) },
        payments: { capture: async () => { throw new Error('should not capture'); } },
    });
    try {
        const res = await deliver({ event: 'order.paid', payload: { order: { entity: { id: order.razorpayOrderId } } } });
        assert.equal(res.code, 200);
        assert.equal((await orderRow(order.id)).paymentStatus, 'created');
    } finally {
        __setRazorpayForTests(null);
    }
});

test('a late order.paid does not turn a refunded order back into a paid one', async () => {
    const order = await onlineOrder({ total: 300, paymentStatus: 'refunded', razorpayPaymentId: 'pay_done' });
    __setRazorpayForTests({
        orders: { fetchPayments: async () => ({ items: [{ id: 'pay_done', status: 'captured', amount: 30000 }] }) },
        payments: { capture: async () => ({}) },
    });
    try {
        await deliver({ event: 'order.paid', payload: { order: { entity: { id: order.razorpayOrderId } } } });
        assert.equal((await orderRow(order.id)).paymentStatus, 'refunded');
    } finally {
        __setRazorpayForTests(null);
    }
});

// ----- refund.processed / refund.failed -----

const refundEvent = (event, { id = rzId('rfnd'), paymentId, amount, status }) => ({
    event,
    payload: { refund: { entity: { id, payment_id: paymentId, amount, status } } },
});

test('a refund event for a payment we do not know is acknowledged and records nothing', async () => {
    const res = await deliver(refundEvent('refund.processed', { paymentId: rzId('pay'), amount: 100, status: 'processed' }));
    assert.equal(res.code, 200);
});

test('a refund made from the Razorpay dashboard is recorded once, however often it is delivered', async () => {
    const paymentId = rzId('pay');
    const order = await onlineOrder({ total: 300, paymentStatus: 'paid', razorpayPaymentId: paymentId });
    const body = refundEvent('refund.processed', { paymentId, amount: 10000, status: 'processed' });

    assert.equal((await deliver(body)).code, 200);
    assert.equal((await deliver(body)).code, 200);

    const legs = await prisma.foodOrderRefund.findMany({ where: { orderId: order.id } });
    assert.equal(legs.length, 1);
    assert.equal(legs[0].status, 'processed');
    assert.equal(Number(legs[0].amount), 100);
    assert.equal(legs[0].refundTo, 'gateway');
    assert.equal(legs[0].gatewayRefundId, body.payload.refund.entity.id);

    const row = await orderRow(order.id);
    assert.equal(row.refundStatus, 'processed');
    assert.equal(Number(row.refundAmount), 100);
    assert.equal(row.paymentStatus, 'paid', 'a partial refund does not mark the order refunded');
});

test('a dashboard refund of the whole amount marks the order refunded; a failed unknown refund records nothing', async () => {
    const paymentId = rzId('pay');
    const order = await onlineOrder({ total: 300, paymentStatus: 'paid', razorpayPaymentId: paymentId });

    const res = await deliver(refundEvent('refund.failed', { paymentId, amount: 30000, status: 'failed' }));
    assert.equal(res.code, 200);
    assert.equal(await prisma.foodOrderRefund.count({ where: { orderId: order.id } }), 0);

    await deliver(refundEvent('refund.processed', { paymentId, amount: 30000, status: 'processed' }));
    const row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'refunded');
    assert.equal(row.refundStatus, 'processed');
});

test('refund.failed on a recorded refund marks it failed and frees the amount', async () => {
    const paymentId = rzId('pay');
    const refundId = rzId('rfnd');
    const order = await onlineOrder({ total: 300, paymentStatus: 'paid', razorpayPaymentId: paymentId });

    await deliver(refundEvent('refund.processed', { id: refundId, paymentId, amount: 30000, status: 'processed' }));
    assert.equal((await orderRow(order.id)).paymentStatus, 'refunded');

    assert.equal((await deliver(refundEvent('refund.failed', { id: refundId, paymentId, amount: 30000, status: 'failed' }))).code, 200);
    const [leg] = await prisma.foodOrderRefund.findMany({ where: { orderId: order.id } });
    assert.equal(leg.status, 'failed');
    const row = await orderRow(order.id);
    assert.equal(row.paymentStatus, 'paid', 'the failed refund hands the order back to paid');
    assert.equal(row.refundStatus, 'failed');
});
