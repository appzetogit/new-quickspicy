import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { __setRazorpayForTests } from '../../orders/helpers/razorpay.helper.js';
import {
    getUserWallet,
    creditReferralReward,
    createWalletTopupOrder,
    verifyWalletTopupPayment,
    deductWalletBalance,
    refundWalletBalance,
} from './userWallet.service.js';

/**
 * The user wallet's branches: referral credit, order debit and refund credit,
 * and the top-up limits and verification failures. Razorpay is always the test
 * double here (__setRazorpayForTests), never the network.
 *
 * Each test gets its own user, so balances never depend on test order; every
 * wallet, ledger row and user is removed in test.after.
 */
const users = [];

test.after(async () => {
    __setRazorpayForTests(null);
    await prisma.transaction.deleteMany({ where: { entityType: 'user', entityId: { in: users } } }).catch(() => {});
    await prisma.wallet.deleteMany({ where: { entityType: 'user', entityId: { in: users } } }).catch(() => {});
    await prisma.foodUser.deleteMany({ where: { id: { in: users } } }).catch(() => {});
    await prisma.$disconnect();
});

// The user the fake Razorpay's top-up orders belong to (the latest made).
let lastUserId = null;
const newUser = async () => {
    const user = await prisma.foodUser.create({ data: { phone: uniquePhone('8') } });
    users.push(user.id);
    lastUserId = user.id;
    return user.id;
};

const balanceOf = async (userId) => Number((await getUserWallet(userId)).balance);

const SECRET = 'wallet_branches_secret';
const sign = (orderId, paymentId) =>
    crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

/** A Razorpay double whose payments.fetch answers with `payment` (or throws it). */
const useFakeRazorpay = (payment) => {
    const fake = {
        orders: {
            create: async ({ amount, currency }) => ({ id: `order_${uniqueTag('wb')}`, amount, currency }),
            // Made for a top-up by the test's user.
            fetch: async (id) => ({ id, notes: { purpose: 'wallet_topup', ownerId: lastUserId } }),
        },
        payments: {
            fetch: async (id) => {
                if (payment instanceof Error) throw payment;
                return { id, ...payment };
            },
        },
    };
    __setRazorpayForTests(fake, { keySecret: SECRET });
    return fake;
};

test('every entry point refuses an id that is not a user id', async () => {
    for (const bad of [null, '', 'abc', '123']) {
        await assert.rejects(() => getUserWallet(bad), /User not found/);
        await assert.rejects(() => creditReferralReward(bad, 10), /User not found/);
        await assert.rejects(() => deductWalletBalance(bad, 10), /User not found/);
        await assert.rejects(() => refundWalletBalance(bad, 10), /User not found/);
        await assert.rejects(
            () => verifyWalletTopupPayment(bad, { razorpayOrderId: 'o', razorpayPaymentId: 'p', razorpaySignature: 's', amount: 1 }),
            /User not found/,
        );
    }
});

test('a new user has an empty wallet', async () => {
    const userId = await newUser();
    const wallet = await getUserWallet(userId);
    assert.equal(wallet.balance, 0);
    assert.equal(wallet.referralEarnings, 0);
    assert.deepEqual(wallet.transactions, []);
});

test('a referral reward credits the wallet and the lifetime counter', async () => {
    const userId = await newUser();

    // Nothing to credit: no ledger row, no wallet change.
    for (const amount of [0, -5, 'abc', NaN]) {
        const { wallet } = await creditReferralReward(userId, amount);
        assert.equal(wallet.balance, 0);
    }
    assert.equal(await prisma.transaction.count({ where: { entityType: 'user', entityId: userId } }), 0);

    const { wallet } = await creditReferralReward(userId, 75, { referredUserId: 'u1' });
    assert.equal(wallet.balance, 75);
    assert.equal(wallet.referralEarnings, 75);
    assert.equal(wallet.transactions.length, 1);
    const [row] = wallet.transactions;
    assert.equal(row.category, 'referral_reward');
    assert.equal(row.kind, 'referral');
    assert.equal(row.type, 'addition');
    assert.equal(row.metadata.source, 'referral_reward');
    assert.equal(row.metadata.referredUserId, 'u1');

    await creditReferralReward(userId, 25);
    const after = await getUserWallet(userId);
    assert.equal(after.balance, 100);
    assert.equal(after.referralEarnings, 100);
});

test('an order debit takes the amount, and an overdraw is a validation error that moves nothing', async () => {
    const userId = await newUser();
    await refundWalletBalance(userId, 100, 'Seed', {}, { category: 'adjustment' });

    for (const amount of [0, -1, 'abc', Infinity]) {
        await assert.rejects(() => deductWalletBalance(userId, amount), /Invalid deduction amount/);
    }

    const err = await deductWalletBalance(userId, 150).catch((e) => e);
    assert.equal(err.name, 'ValidationError');
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /Insufficient wallet balance/);
    assert.equal(await balanceOf(userId), 100);

    const { wallet } = await deductWalletBalance(userId, 60.25, 'Order payment', { note: 'n1' });
    assert.equal(wallet.balance, 39.75);
    const debit = wallet.transactions.find((t) => t.type === 'deduction');
    assert.equal(debit.category, 'order_payment');
    assert.equal(debit.kind, 'order_payment');
    assert.equal(debit.amount, 60.25);
    assert.equal(debit.metadata.source, 'order_payment');
    assert.equal(debit.metadata.note, 'n1');
    assert.equal(debit.balanceAfter, 39.75);

    // Exactly the rest of the balance is allowed; one paisa more is not.
    await assert.rejects(() => deductWalletBalance(userId, 39.76), /Insufficient wallet balance/);
    assert.equal((await deductWalletBalance(userId, 39.75)).wallet.balance, 0);
});

test('a refund credits the wallet and is shown as a refund', async () => {
    const userId = await newUser();

    for (const amount of [0, -10, 'x']) {
        const { wallet } = await refundWalletBalance(userId, amount);
        assert.equal(wallet.balance, 0);
    }
    assert.equal(await prisma.transaction.count({ where: { entityType: 'user', entityId: userId } }), 0);

    const { wallet } = await refundWalletBalance(userId, 40, 'Order refund', { reason: 'cancelled' });
    assert.equal(wallet.balance, 40);
    const [row] = wallet.transactions;
    assert.equal(row.category, 'order_refund');
    assert.equal(row.type, 'refund');
    assert.equal(row.kind, 'refund');
    assert.equal(row.metadata.source, 'order_refund');
    assert.equal(row.metadata.reason, 'cancelled');
});

test('a split-payment return is a refund labelled as money returned', async () => {
    const userId = await newUser();
    const { wallet } = await refundWalletBalance(userId, 12.5, 'Wallet part returned', { source: 'split_payment_return' });
    const [row] = wallet.transactions;
    assert.equal(row.category, 'order_refund');
    assert.equal(row.kind, 'payment_returned');
    assert.equal(wallet.balance, 12.5);
});

test('a credit under another category is an addition, not a refund', async () => {
    const userId = await newUser();
    const { wallet } = await refundWalletBalance(userId, 20, 'Goodwill', {}, { category: 'adjustment' });
    const [row] = wallet.transactions;
    assert.equal(row.category, 'adjustment');
    assert.equal(row.type, 'addition');
    assert.equal(row.metadata.source, 'adjustment');
});

test('top-up order limits: above ₹50,000 is refused, ₹50,000 and fractions are fine', async () => {
    const userId = await newUser();
    for (const amount of [50000.01, 100000]) {
        await assert.rejects(() => createWalletTopupOrder(userId, amount), /Maximum amount is 50,000/);
    }

    const fake = useFakeRazorpay({});
    try {
        const max = await createWalletTopupOrder(userId, 50000);
        assert.equal(max.razorpay.amount, 5000000);
        assert.equal(max.razorpay.currency, 'INR');
        assert.match(max.razorpay.orderId, /^order_/);

        // ₹99.999 becomes 10000 paise, not 9999.9.
        const odd = await createWalletTopupOrder(userId, 99.999);
        assert.equal(odd.razorpay.amount, 10000);

        // A gateway reply without amount/currency falls back to what was asked.
        fake.orders.create = async () => ({ id: 'order_bare' });
        const bare = await createWalletTopupOrder(userId, 10);
        assert.deepEqual(
            { orderId: bare.razorpay.orderId, amount: bare.razorpay.amount, currency: bare.razorpay.currency },
            { orderId: 'order_bare', amount: 1000, currency: 'INR' },
        );
    } finally {
        __setRazorpayForTests(null);
    }
});

test('top-up verification needs every field before anything else happens', async () => {
    const userId = await newUser();
    const full = { razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', razorpaySignature: 'sig', amount: 10 };
    const cases = [
        [{ ...full, razorpayOrderId: '  ' }, /razorpayOrderId is required/],
        [{ ...full, razorpayPaymentId: undefined }, /razorpayPaymentId is required/],
        [{ ...full, razorpaySignature: '' }, /razorpaySignature is required/],
        [{ ...full, amount: 0 }, /amount is required/],
        [{ ...full, amount: 'ten' }, /amount is required/],
        [null, /razorpayOrderId is required/],
    ];
    for (const [payload, message] of cases) {
        await assert.rejects(() => verifyWalletTopupPayment(userId, payload), message);
    }
    assert.equal(await balanceOf(userId), 0);
});

test('a top-up credits what Razorpay captured, never the amount the app claims', async () => {
    const userId = await newUser();
    const orderId = `order_${uniqueTag('wb')}`;
    const paymentId = `pay_${uniqueTag('wb')}`;
    useFakeRazorpay({ order_id: orderId, status: 'captured', amount: 10000 });
    try {
        const payload = { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sign(orderId, paymentId), amount: 50000 };
        const result = await verifyWalletTopupPayment(userId, payload);
        const bonus = Number(result.bonus || 0);
        assert.equal(Number(result.wallet.balance), 100 + bonus);

        const topup = await prisma.transaction.findUnique({ where: { idempotencyKey: `wallet_topup:${orderId}` } });
        assert.equal(Number(topup.amount), 100);
        assert.equal(topup.category, 'wallet_topup');
        assert.equal(topup.metadata.claimedAmount, 50000);
        assert.equal(topup.metadata.razorpayPaymentId, paymentId);

        // The same callback again credits nothing more.
        await verifyWalletTopupPayment(userId, payload);
        assert.equal(await balanceOf(userId), 100 + bonus);
    } finally {
        __setRazorpayForTests(null);
    }
});

test('an authorised (not yet captured) top-up is credited', async () => {
    const userId = await newUser();
    const orderId = `order_${uniqueTag('wb')}`;
    useFakeRazorpay({ order_id: orderId, status: 'authorized', amount: 2550 });
    try {
        const result = await verifyWalletTopupPayment(userId, {
            razorpayOrderId: orderId, razorpayPaymentId: 'pay_auth', razorpaySignature: sign(orderId, 'pay_auth'), amount: 25.5,
        });
        assert.equal(Number(result.wallet.balance), 25.5 + Number(result.bonus || 0));
    } finally {
        __setRazorpayForTests(null);
    }
});

test('a top-up Razorpay does not vouch for is refused and credits nothing', async () => {
    const userId = await newUser();
    const orderId = `order_${uniqueTag('wb')}`;
    const paymentId = 'pay_reject';
    const payload = { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sign(orderId, paymentId), amount: 100 };

    const refusals = [
        // Signed for a different order.
        [{ order_id: orderId, status: 'captured', amount: 10000 }, { razorpaySignature: sign('order_other', paymentId) }],
        // A genuine payment, but for some other order.
        [{ order_id: 'order_someone_else', status: 'captured', amount: 10000 }, {}],
        // Not paid.
        [{ order_id: orderId, status: 'failed', amount: 10000 }, {}],
        [{ order_id: orderId, status: 'created', amount: 10000 }, {}],
        // No readable amount.
        [{ order_id: orderId, status: 'captured', amount: 0 }, {}],
        // More than any top-up order this server creates (₹50,000.01).
        [{ order_id: orderId, status: 'captured', amount: 5000001 }, {}],
        // Razorpay could not be asked.
        [new Error('network down'), {}],
    ];
    try {
        for (const [payment, override] of refusals) {
            useFakeRazorpay(payment);
            const err = await verifyWalletTopupPayment(userId, { ...payload, ...override }).catch((e) => e);
            assert.ok(err instanceof Error, `expected a refusal for ${JSON.stringify(payment)}`);
            assert.equal(err.statusCode, 400);
            assert.match(err.message, /Payment verification failed/);
        }
    } finally {
        __setRazorpayForTests(null);
    }
    assert.equal(await balanceOf(userId), 0);
    assert.equal(await prisma.transaction.count({ where: { entityType: 'user', entityId: userId } }), 0);
});

test('exactly ₹50,000 captured is within the cap and credited', async () => {
    const userId = await newUser();
    const orderId = `order_${uniqueTag('wb')}`;
    useFakeRazorpay({ order_id: orderId, status: 'captured', amount: 5000000 });
    try {
        const result = await verifyWalletTopupPayment(userId, {
            razorpayOrderId: orderId, razorpayPaymentId: 'pay_max', razorpaySignature: sign(orderId, 'pay_max'), amount: 50000,
        });
        assert.equal(Number(result.wallet.balance), 50000 + Number(result.bonus || 0));
    } finally {
        __setRazorpayForTests(null);
    }
});

test("a food order's payment (or another user's top-up) is never credited as a top-up", async () => {
    const userId = await newUser();
    const orderId = `order_${uniqueTag('wb')}`;
    const paymentId = `pay_${uniqueTag('wb')}`;
    const fake = useFakeRazorpay({ order_id: orderId, status: 'captured', amount: 50000 });
    const payload = { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: sign(orderId, paymentId), amount: 500 };
    try {
        fake.orders.fetch = async (id) => ({ id, receipt: 'someFoodOrderId', notes: { purpose: 'food_order', orderId: 'x' } });
        await assert.rejects(() => verifyWalletTopupPayment(userId, payload), /verification failed/);
        fake.orders.fetch = async (id) => ({ id, notes: { purpose: 'wallet_topup', ownerId: 'f'.repeat(24) } });
        await assert.rejects(() => verifyWalletTopupPayment(userId, payload), /verification failed/);
        // Made before the notes existed: known by its receipt.
        fake.orders.fetch = async (id) => ({ id, receipt: `wallet_topup_${userId.slice(-8)}_123` });
        await verifyWalletTopupPayment(userId, payload);
        assert.equal(await balanceOf(userId) >= 500, true);
    } finally {
        __setRazorpayForTests(null);
    }
    assert.equal(await prisma.transaction.count({ where: { idempotencyKey: `wallet_topup:${orderId}` } }), 1);
});
