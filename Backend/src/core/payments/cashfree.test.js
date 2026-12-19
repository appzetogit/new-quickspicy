import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

import { prisma } from '../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../utils/testIds.js';
import { testPatch } from '../../utils/testGeo.js';
import { recordTransaction, getBalance } from './transaction.service.js';
import { __setThirdPartyForTests } from '../config/adminCredentials.js';
import { __setCashfreeForTests, createCashfreeOrder, verifyCashfreeWebhook } from './cashfree.service.js';
import { activeOnlineGateway } from './gateway.js';
import { handleCashfreeWebhook } from './controllers/cashfreeWebhook.controller.js';
import { createOrder, verifyPayment, cancelOrder } from '../../modules/food/orders/services/order.service.js';
import { reconcileOrderPayment } from '../../modules/food/orders/services/payment-reconcile.service.js';
import { reconcilePendingRefunds } from '../../modules/food/orders/services/order-refund.service.js';
import { createWalletTopupOrder, verifyWalletTopupPayment } from '../../modules/food/user/services/userWallet.service.js';
import { createCollectQr, getPaymentStatus, switchToCash } from '../../modules/food/orders/services/order-payment.service.js';

/**
 * Cashfree next to Razorpay, chosen in admin → 3rd Party. Cashfree is a fake
 * fetch that answers the PG API calls the code makes; everything else (orders,
 * wallet, refunds) is the real code against real Postgres.
 */
const HERE = testPatch(9);
const SECRET = 'cf_test_secret';
const created = { zones: [], restaurants: [], users: [], foods: [], categories: [] };
let restaurantId = null;
let foodId = null;
let tag = null;
const realFetch = globalThis.fetch;

// ----- Fake Cashfree -----
const cf = { orders: new Map(), payments: new Map(), refunds: new Map(), links: new Map(), seq: 0, refundStatus: 'SUCCESS', calls: [] };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function fakeFetch(url, init = {}) {
    const u = String(url);
    if (!u.includes('cashfree.com/pg')) return realFetch(url, init);
    const path = u.split('/pg')[1];
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    cf.calls.push(`${method} ${path}`);
    assert.equal(init.headers['x-api-version'], '2025-01-01');
    let m;
    if (method === 'POST' && path === '/orders') {
        assert.ok(!String(body.order_meta?.payment_methods).split(',').includes('wallet'), 'never "wallet"');
        if (cf.orders.has(body.order_id)) return reply(409, { message: 'order_id already exists' });
        const order = { ...body, order_status: 'ACTIVE', payment_session_id: `session_${body.order_id}` };
        cf.orders.set(body.order_id, order);
        return reply(200, order);
    }
    if (method === 'POST' && (m = path.match(/^\/links\/([^/]+)\/cancel$/))) {
        const l = cf.links.get(decodeURIComponent(m[1]));
        if (l.link_status === 'PAID') return reply(400, { message: 'link is already paid' });
        l.link_status = 'CANCELLED';
        return reply(200, l);
    }
    if (method === 'GET' && (m = path.match(/^\/orders\/([^/]+)$/))) {
        const o = cf.orders.get(decodeURIComponent(m[1]));
        return o ? reply(200, o) : reply(404, { message: 'order not found' });
    }
    if (method === 'GET' && (m = path.match(/^\/orders\/([^/]+)\/payments$/))) {
        return reply(200, cf.payments.get(decodeURIComponent(m[1])) || []);
    }
    if (method === 'POST' && (m = path.match(/^\/orders\/([^/]+)\/refunds$/))) {
        const orderId = decodeURIComponent(m[1]);
        if (cf.refunds.has(body.refund_id)) return reply(409, { message: 'refund_id already exists' });
        const refunded = [...cf.refunds.values()].filter((r) => r.order_id === orderId).reduce((s, r) => s + r.refund_amount, 0);
        assert.ok(refunded + body.refund_amount <= cf.orders.get(orderId).order_amount + 1e-9, 'Cashfree refuses an over-refund');
        const refund = { ...body, order_id: orderId, cf_refund_id: `cfr_${++cf.seq}`, refund_status: cf.refundStatus };
        cf.refunds.set(body.refund_id, refund);
        return reply(200, refund);
    }
    if (method === 'GET' && (m = path.match(/^\/orders\/([^/]+)\/refunds\/([^/]+)$/))) {
        const r = cf.refunds.get(decodeURIComponent(m[2]));
        return r ? reply(200, r) : reply(404, { message: 'refund not found' });
    }
    if (method === 'POST' && path === '/links') {
        if (cf.links.has(body.link_id)) return reply(409, { message: 'link_id already exists' });
        const link = { ...body, link_status: 'ACTIVE', link_amount_paid: 0, link_url: `https://payments-test.cashfree.com/links/${body.link_id}` };
        cf.links.set(body.link_id, link);
        return reply(200, link);
    }
    if (method === 'GET' && (m = path.match(/^\/links\/([^/]+)$/))) {
        const l = cf.links.get(decodeURIComponent(m[1]));
        return l ? reply(200, l) : reply(404, { message: 'link not found' });
    }
    return reply(404, { message: `no fake for ${method} ${path}` });
}

/** The customer completes Cashfree's checkout, paying `rupees`. */
function customerPays(cfOrderId, rupees = cf.orders.get(cfOrderId).order_amount) {
    const order = cf.orders.get(cfOrderId);
    order.order_status = 'PAID';
    const payment = { cf_payment_id: `cfp_${++cf.seq}`, payment_status: 'SUCCESS', payment_amount: rupees, payment_group: 'upi', payment_completion_time: new Date().toISOString() };
    cf.payments.set(cfOrderId, [payment]);
    return payment;
}

function signedWebhook(body) {
    const raw = Buffer.from(JSON.stringify(body));
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.createHmac('sha256', SECRET).update(ts + raw.toString('utf8')).digest('base64');
    return { raw, ts, sig };
}

async function sendWebhook(body, { badSignature = false } = {}) {
    const { raw, ts, sig } = signedWebhook(body);
    const res = { statusCode: 0, status(c) { this.statusCode = c; return this; }, json() { return this; }, send() { return this; } };
    await handleCashfreeWebhook({ rawBody: raw, body, headers: { 'x-webhook-timestamp': ts, 'x-webhook-signature': badSignature ? 'x' + sig.slice(1) : sig } }, res);
    return res;
}

// ----- Fixtures -----
const address = () => ({
    label: 'Home', fullName: 'Test Customer', street: '1 Test Street', city: 'Indore',
    state: 'MP', zipCode: '452001', phone: uniquePhone('5'), latitude: HERE.lat, longitude: HERE.lng,
});
const cart = (extra = {}) => ({ restaurantId, items: [{ itemId: foodId, quantity: 2 }], address: address(), paymentMethod: 'razorpay', ...extra });
const paise = (n) => Math.round(Number(n) * 100);
const orderRow = (id) => prisma.foodOrder.findUnique({ where: { id }, include: { refundLegs: true } });

async function customer(walletRupees = 0) {
    const user = await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('5') } });
    created.users.push(user.id);
    if (walletRupees > 0) {
        await recordTransaction({ entityType: 'user', entityId: user.id, type: 'credit', amount: walletRupees, description: 'Test top-up', category: 'wallet_topup' });
    }
    return user.id;
}

test.before(async () => {
    tag = uniqueTag('Cashfree');
    globalThis.fetch = fakeFetch;
    __setCashfreeForTests(true, { secretKey: SECRET });
    __setThirdPartyForTests({ activePaymentGateway: 'cashfree' });

    const zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    created.zones.push(zone.id);
    const restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'),
            status: 'approved', zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng,
            isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    created.restaurants.push(restaurant.id);
    restaurantId = restaurant.id;
    const category = await prisma.foodCategory.create({ data: { name: `${tag} Mains`, restaurantId, approvalStatus: 'approved' } });
    created.categories.push(category.id);
    const food = await prisma.foodItem.create({
        data: { restaurantId, categoryId: category.id, categoryName: category.name, name: `${tag} Biryani`, price: 250, approvalStatus: 'approved', isAvailable: true },
    });
    created.foods.push(food.id);
    foodId = food.id;
});

test.after(async () => {
    globalThis.fetch = realFetch;
    __setCashfreeForTests(false);
    __setThirdPartyForTests({});
    const orders = await prisma.foodOrder.findMany({ where: { restaurantId: { in: created.restaurants } }, select: { id: true } });
    const ids = orders.map((o) => o.id);
    await prisma.foodOrderRefund.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.transaction.deleteMany({ where: { entityId: { in: created.users } } });
    await prisma.transaction.updateMany({ where: { orderId: { in: ids } }, data: { orderId: null } });
    await prisma.wallet.deleteMany({ where: { entityId: { in: created.users } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodItem.deleteMany({ where: { id: { in: created.foods } } });
    await prisma.foodCategory.deleteMany({ where: { id: { in: created.categories } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.$disconnect();
});

test.beforeEach(() => { cf.refundStatus = 'SUCCESS'; });

test('the gateway picked in admin takes new payments', () => {
    assert.equal(activeOnlineGateway(), 'cashfree');
});

test('an online order opens Cashfree checkout for exactly the amount due', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    const row = await orderRow(placed.order.id);

    assert.equal(placed.paymentGateway, 'cashfree');
    assert.equal(placed.razorpay, null);
    assert.ok(placed.cashfree.paymentSessionId);
    assert.equal(row.paymentGateway, 'cashfree');
    assert.equal(row.razorpayOrderId, placed.cashfree.orderId);
    assert.equal(row.orderStatus, 'pending_payment');
    const cfOrder = cf.orders.get(placed.cashfree.orderId);
    assert.equal(paise(cfOrder.order_amount), paise(row.total));
    assert.deepEqual(cfOrder.order_tags, { purpose: 'food_order', ownerId: row.id });
});

test('verify asks Cashfree, then confirms the order once', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    await assert.rejects(() => verifyPayment(userId, { orderId: placed.order.id }), /not complete yet/);
    assert.equal((await orderRow(placed.order.id)).paymentStatus, 'created', 'nothing changes before the money arrives');

    const payment = customerPays(placed.cashfree.orderId);
    await verifyPayment(userId, { orderId: placed.order.id, cashfreeOrderId: placed.cashfree.orderId });
    const row = await orderRow(placed.order.id);
    assert.equal(row.paymentStatus, 'paid');
    assert.equal(row.orderStatus, 'created');
    assert.equal(row.razorpayPaymentId, payment.cf_payment_id);

    // The webhook for the same payment changes nothing more.
    const res = await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: placed.cashfree.orderId } } });
    assert.equal(res.statusCode, 200);
    assert.equal((await orderRow(placed.order.id)).orderStatus, 'created');
});

test('a payment of the wrong amount does not confirm the order', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    customerPays(placed.cashfree.orderId, 1);
    await assert.rejects(() => verifyPayment(userId, { orderId: placed.order.id }), /verification failed/);
    assert.equal((await orderRow(placed.order.id)).paymentStatus, 'failed');
});

test('a split order sends only the online part to Cashfree', async () => {
    const userId = await customer(100);
    const placed = await createOrder(userId, cart({ useWallet: true }));
    const row = await orderRow(placed.order.id);
    assert.equal(Number(row.walletAmount), 100);
    assert.equal(paise(cf.orders.get(placed.cashfree.orderId).order_amount), paise(row.onlineAmount));
    assert.equal((await getBalance('user', userId)).balance, 0);
});

test('the webhook alone confirms an order whose app never came back', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    customerPays(placed.cashfree.orderId);
    assert.equal((await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: placed.cashfree.orderId } } }, { badSignature: true })).statusCode, 400);
    assert.equal((await orderRow(placed.order.id)).paymentStatus, 'created', 'a forged call does nothing');

    assert.equal((await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: placed.cashfree.orderId } } })).statusCode, 200);
    const row = await orderRow(placed.order.id);
    assert.equal(row.paymentStatus, 'paid');
    assert.equal(row.orderStatus, 'created');
});

test('the recovery job finds a paid Cashfree order', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    const row = await orderRow(placed.order.id);
    assert.equal(await reconcileOrderPayment(row), 'unpaid');
    customerPays(placed.cashfree.orderId);
    assert.equal(await reconcileOrderPayment({ id: row.id, razorpayOrderId: row.razorpayOrderId, total: row.total, onlineAmount: row.onlineAmount }), 'paid');
    assert.equal((await orderRow(row.id)).paymentStatus, 'paid');
});

test('cancelling refunds through Cashfree, once, keyed by our refund id', async () => {
    const userId = await customer(100);
    const placed = await createOrder(userId, cart({ useWallet: true }));
    customerPays(placed.cashfree.orderId);
    await verifyPayment(userId, { orderId: placed.order.id });
    const before = await orderRow(placed.order.id);

    await cancelOrder(placed.order.id, userId, 'changed my mind');
    const row = await orderRow(placed.order.id);
    assert.equal(row.paymentStatus, 'refunded');
    assert.equal(row.refundStatus, 'processed');
    assert.equal((await getBalance('user', userId)).balance, 100, 'the wallet part is back');
    const refunds = [...cf.refunds.values()].filter((r) => r.order_id === placed.cashfree.orderId);
    assert.equal(refunds.length, 1);
    assert.equal(paise(refunds[0].refund_amount), paise(before.onlineAmount));
    const gatewayLeg = row.refundLegs.find((l) => l.refundTo === 'gateway');
    assert.equal(refunds[0].refund_id, gatewayLeg.id);
});

test('a pending Cashfree refund is settled by the webhook', async () => {
    const userId = await customer();
    const placed = await createOrder(userId, cart());
    customerPays(placed.cashfree.orderId);
    await verifyPayment(userId, { orderId: placed.order.id });

    cf.refundStatus = 'PENDING';
    await cancelOrder(placed.order.id, userId, 'webhook');
    assert.equal((await orderRow(placed.order.id)).refundStatus, 'pending');

    const leg = (await orderRow(placed.order.id)).refundLegs.find((l) => l.refundTo === 'gateway');
    const refund = { ...cf.refunds.get(leg.id), refund_status: 'SUCCESS' };
    cf.refunds.set(leg.id, refund);
    assert.equal((await sendWebhook({ type: 'REFUND_STATUS_WEBHOOK', data: { refund } })).statusCode, 200);
    const row = await orderRow(placed.order.id);
    assert.equal(row.refundStatus, 'processed');
    assert.equal(row.paymentStatus, 'refunded');

    // The sweep later finds nothing left to do.
    await reconcilePendingRefunds();
    assert.equal([...cf.refunds.values()].filter((r) => r.order_id === placed.cashfree.orderId).length, 1);
});

test('a wallet top-up is credited what Cashfree took, once, and only to its owner', async () => {
    const userId = await customer();
    const other = await customer();
    const { paymentGateway, cashfree } = await createWalletTopupOrder(userId, 250);
    assert.equal(paymentGateway, 'cashfree');
    assert.deepEqual(cf.orders.get(cashfree.orderId).order_tags, { purpose: 'wallet_topup', ownerId: userId });

    await assert.rejects(() => verifyWalletTopupPayment(userId, { cashfreeOrderId: cashfree.orderId }), /not complete yet/);
    customerPays(cashfree.orderId);
    await assert.rejects(() => verifyWalletTopupPayment(other, { cashfreeOrderId: cashfree.orderId }), /verification failed/);

    await verifyWalletTopupPayment(userId, { cashfreeOrderId: cashfree.orderId });
    await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: cashfree.orderId } } });
    await verifyWalletTopupPayment(userId, { cashfreeOrderId: cashfree.orderId });
    assert.equal((await getBalance('user', userId)).balance, 250);
    assert.equal((await getBalance('user', other)).balance, 0);
});

test('a payment for an order we no longer have is refunded in full, once', async () => {
    const orderId = `FO_gone_${tag}`;
    cf.orders.set(orderId, { order_id: orderId, order_amount: 300, order_status: 'ACTIVE', order_tags: { purpose: 'food_order', ownerId: 'gone' } });
    customerPays(orderId);
    await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: orderId } } });
    await sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: orderId } } });
    const refunds = [...cf.refunds.values()].filter((r) => r.order_id === orderId);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].refund_amount, 300);
});

test('every payment tells Cashfree where to report it, on an https address only', async () => {
    const before = process.env.PUBLIC_API_URL;
    const urlSent = async (value) => {
        if (value === undefined) delete process.env.PUBLIC_API_URL;
        else process.env.PUBLIC_API_URL = value;
        const { orderId } = await createCashfreeOrder({ orderId: `NU_${crypto.randomUUID()}`, amountPaise: 100, purpose: 'wallet_topup', ownerId: 'x' });
        return cf.orders.get(orderId).order_meta.notify_url;
    };
    try {
        assert.equal(await urlSent('https://api.example.com/'), 'https://api.example.com/api/v1/payments/webhook/cashfree');
        for (const none of [undefined, '', 'http://localhost:5100', 'api.example.com']) assert.equal(await urlSent(none), undefined, String(none));
    } finally {
        if (before === undefined) delete process.env.PUBLIC_API_URL;
        else process.env.PUBLIC_API_URL = before;
    }
});

test('webhook signatures: a stale or altered call is refused', () => {
    const { raw, ts, sig } = signedWebhook({ type: 'X' });
    assert.equal(verifyCashfreeWebhook(raw, ts, sig), true);
    assert.equal(verifyCashfreeWebhook(Buffer.from(raw.toString() + ' '), ts, sig), false);
    assert.equal(verifyCashfreeWebhook(raw, ts, sig, { now: Date.now() + 3 * 24 * 3600 * 1000 }), false);
});

test('with no choice saved, Cashfree is the gateway', () => {
    __setThirdPartyForTests({});
    try {
        assert.equal(activeOnlineGateway(), 'cashfree');
    } finally {
        __setThirdPartyForTests({ activePaymentGateway: 'cashfree' });
    }
});

test('the doorstep QR is a Cashfree link, settled only when fully paid', async () => {
    const userId = await customer();
    const rider = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved' } });
    const order = await prisma.foodOrder.create({
        data: {
            order_id: `T-${uniqueTag('Q')}`.slice(0, 30), restaurantId, userId,
            addrStreet: '1 Test Street', addrCity: 'Indore', addrState: 'MP', addrZipCode: '452001',
            subtotal: 546, total: 546, paymentMethod: 'cash', paymentStatus: 'cod_pending',
            orderStatus: 'reached_drop', dispatchDeliveryPartnerId: rider.id,
        },
    });
    try {
        const qr = await createCollectQr(order.id, rider.id, {});
        assert.equal(qr.provider, 'cashfree');
        const row = await prisma.foodOrder.findUnique({ where: { id: order.id } });
        assert.equal(row.paymentStatus, 'pending_qr');
        const link = cf.links.get(row.qr.paymentLinkId);
        assert.equal(link.link_amount, 546);
        assert.equal(link.link_notes.orderId, order.id);
        assert.equal(qr.shortUrl, link.link_url);

        assert.notEqual((await getPaymentStatus(order.id, rider.id)).payment.status, 'paid');
        link.link_status = 'PAID';
        link.link_amount_paid = 500;
        assert.notEqual((await getPaymentStatus(order.id, rider.id)).payment.status, 'paid', 'short is not paid');
        link.link_amount_paid = 546;
        assert.equal((await getPaymentStatus(order.id, rider.id)).payment.status, 'paid');
        assert.equal((await prisma.foodOrder.findUnique({ where: { id: order.id } })).paymentStatus, 'paid');
    } finally {
        await prisma.orderStatusHistory.deleteMany({ where: { orderId: order.id } });
        await prisma.foodTransaction.deleteMany({ where: { orderId: order.id } });
        await prisma.foodOrder.delete({ where: { id: order.id } });
        await prisma.foodDeliveryPartner.delete({ where: { id: rider.id } });
    }
});

test('the doorstep QR: opened twice it is one QR, and it is dead once the rider takes cash', async () => {
    const rider = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} R2`, phone: uniquePhone('8'), status: 'approved' } });
    const user = await prisma.foodUser.create({ data: { name: `${tag} D2`, phone: uniquePhone('5') } });
    created.users.push(user.id);
    const make = () => prisma.foodOrder.create({
        data: {
            userId: user.id, restaurantId, order_id: uniqueTag('QR2'), addrStreet: '1 St', addrCity: 'X', addrState: 'AP', subtotal: 300, total: 300, paymentMethod: 'cash',
            paymentStatus: 'cod_pending', orderStatus: 'reached_drop', dispatchDeliveryPartnerId: rider.id,
        },
    });
    const linkOf = async (id) => (await prisma.foodOrder.findUnique({ where: { id } })).qr?.paymentLinkId;
    const orders = [await make(), await make(), await make()];
    try {
        const [a, b, c] = orders;
        const first = await createCollectQr(a.id, rider.id, {});
        const firstLink = await linkOf(a.id);
        const again = await createCollectQr(a.id, rider.id, {});
        assert.equal(again.shortUrl, first.shortUrl);
        assert.equal(again.provider, 'cashfree');
        assert.equal(await linkOf(a.id), firstLink, 'the same link, not a second payable one');
        // Paid while the rider went back and opened it again.
        Object.assign(cf.links.get(firstLink), { link_status: 'PAID', link_amount_paid: 300 });
        await assert.rejects(() => createCollectQr(a.id, rider.id, {}), /already paid/i);
        assert.equal((await prisma.foodOrder.findUnique({ where: { id: a.id } })).paymentStatus, 'paid');

        await createCollectQr(b.id, rider.id, {});
        const bLink = await linkOf(b.id);
        await switchToCash(b.id, rider.id);
        assert.equal(cf.links.get(bLink).link_status, 'CANCELLED', 'cannot be paid after the cash is taken');
        assert.equal((await prisma.foodOrder.findUnique({ where: { id: b.id } })).paymentMethod, 'cash');

        await createCollectQr(c.id, rider.id, {});
        Object.assign(cf.links.get(await linkOf(c.id)), { link_status: 'PAID', link_amount_paid: 300 });
        await assert.rejects(() => switchToCash(c.id, rider.id), /already paid/i);
    } finally {
        const ids = orders.map((o) => o.id);
        await prisma.orderStatusHistory.deleteMany({ where: { orderId: { in: ids } } });
        await prisma.foodTransaction.deleteMany({ where: { orderId: { in: ids } } });
        await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
        await prisma.foodDeliveryPartner.delete({ where: { id: rider.id } });
    }
});

test('a restaurant pays its subscription invoice through Cashfree, once, for that invoice only', async () => {
    const { createSubscriptionPaymentOrder, verifySubscriptionPayment } = await import('../../modules/food/restaurant/services/subscriptionPayment.service.js');
    const other = await prisma.foodRestaurant.create({ data: { restaurantName: `${tag} Other`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved' } });
    const invoice = await prisma.foodSubscriptionInvoice.create({
        data: { restaurantId, billingMonth: '2035-01', planName: 'starter', planAmount: 999, gstAmount: 180, totalAmount: 1179, outstandingAmount: 1179, status: 'pending' },
    });
    const invoice2 = await prisma.foodSubscriptionInvoice.create({
        data: { restaurantId, billingMonth: '2035-02', planName: 'starter', planAmount: 999, gstAmount: 180, totalAmount: 1179, outstandingAmount: 1179, status: 'pending' },
    });
    try {
        await assert.rejects(createSubscriptionPaymentOrder(other.id, invoice.id), /not found/, 'not another restaurant\'s invoice');

        const started = await createSubscriptionPaymentOrder(restaurantId, invoice.id);
        assert.equal(started.paymentGateway, 'cashfree');
        const cfOrder = cf.orders.get(started.cashfree.orderId);
        assert.equal(cfOrder.order_amount, 1179);
        assert.equal(cfOrder.order_tags.invoiceId, invoice.id);

        await assert.rejects(verifySubscriptionPayment(restaurantId, started.cashfree.orderId), /not complete yet/);
        customerPays(started.cashfree.orderId);
        await assert.rejects(verifySubscriptionPayment(other.id, started.cashfree.orderId), /verification failed/, 'another restaurant cannot claim it');

        // The app and the webhook arrive together: it settles once.
        const [a, b] = await Promise.all([
            verifySubscriptionPayment(restaurantId, started.cashfree.orderId),
            sendWebhook({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: started.cashfree.orderId } } }),
        ]);
        assert.equal(b.statusCode, 200);
        const row = await prisma.foodSubscriptionInvoice.findUnique({ where: { id: invoice.id } });
        assert.equal(Number(row.outstandingAmount), 0);
        assert.equal(Number(row.paidAmount), 1179);
        assert.equal(row.status, 'settled');
        const txns = await prisma.foodSubscriptionTransaction.findMany({ where: { invoiceId: invoice.id, type: 'online_payment' } });
        assert.equal(txns.length, 1);
        assert.ok(a.applied === 1179 || a.alreadyApplied);
        assert.equal((await verifySubscriptionPayment(restaurantId, started.cashfree.orderId)).alreadyApplied, true);
        assert.equal((await prisma.foodSubscriptionInvoice.findUnique({ where: { id: invoice2.id } })).status, 'pending', 'the other invoice is untouched');
        await assert.rejects(createSubscriptionPaymentOrder(restaurantId, invoice.id), /nothing left to pay/);

        // Paid while admin settled part of it: only the due counts, the rest goes back.
        const second = await createSubscriptionPaymentOrder(restaurantId, invoice2.id);
        await prisma.foodSubscriptionInvoice.update({ where: { id: invoice2.id }, data: { outstandingAmount: 179, paidAmount: 1000, status: 'partially_settled' } });
        customerPays(second.cashfree.orderId);
        const res = await verifySubscriptionPayment(restaurantId, second.cashfree.orderId);
        assert.equal(res.applied, 179);
        assert.equal(res.refunded, 1000);
        assert.equal(cf.refunds.get(`sx_${second.cashfree.orderId}`).refund_amount, 1000);
        assert.equal((await prisma.foodSubscriptionInvoice.findUnique({ where: { id: invoice2.id } })).status, 'settled');
    } finally {
        await prisma.foodSubscriptionTransaction.deleteMany({ where: { invoiceId: { in: [invoice.id, invoice2.id] } } });
        await prisma.foodSubscriptionInvoice.deleteMany({ where: { id: { in: [invoice.id, invoice2.id] } } });
        await prisma.foodNotification.deleteMany({ where: { ownerType: "RESTAURANT", ownerId: restaurantId } });
        await prisma.foodRestaurant.delete({ where: { id: other.id } });
    }
});
