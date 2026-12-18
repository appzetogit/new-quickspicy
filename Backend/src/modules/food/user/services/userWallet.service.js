import { ValidationError } from '../../../../core/auth/errors.js';
import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { recordTransaction, ensureWallet } from '../../../../core/payments/transaction.service.js';
import { getUserWalletForFrontend } from '../../../../core/payments/wallet.service.js';
import { activeOnlineGateway } from '../../../../core/payments/gateway.js';
import { confirmCashfreePayment, createCashfreeOrder, isCashfreeConfigured } from '../../../../core/payments/cashfree.service.js';
import {
    assertRazorpayOrderFor,
    confirmRazorpayPayment,
    createRazorpayOrder,
    getRazorpayKeyId,
    isRazorpayConfigured
} from '../../orders/helpers/razorpay.helper.js';

/**
 * User wallet operations.
 *
 * Every balance change here used to be a read-modify-write against an embedded
 * `transactions` array on FoodUserWallet — outside any transaction, and bypassing
 * the Transaction ledger that the rest of the money code treats as authoritative.
 * The user wallet therefore had two writers with different guarantees, and
 * concurrent writes could lose an update or leave the balance disagreeing with the
 * ledger. Everything now goes through recordTransaction().
 */

const requireUserId = (userId) => {
    const id = String(userId || '');
    if (!isId(id)) throw new ValidationError('User not found');
    return id;
};

export const getUserWallet = async (userId) => getUserWalletForFrontend(requireUserId(userId));

export const creditReferralReward = async (userId, amountInr, metadata = {}) => {
    const id = requireUserId(userId);
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) return { wallet: await getUserWallet(id) };

    await recordTransaction({
        entityType: 'user',
        entityId: id,
        type: 'credit',
        amount,
        description: 'Referral reward',
        category: 'referral_reward',
        metadata: { source: 'referral_reward', ...(metadata || {}) }
    });

    // referralEarnings is a lifetime counter, not part of the ledger.
    await prisma.wallet.update({
        where: { entityType_entityId: { entityType: 'user', entityId: id } },
        data: { referralEarnings: { increment: amount } }
    });

    return { wallet: await getUserWallet(id) };
};

// Said plainly, so support knows it is the payment setup and not the customer.
export const TOPUP_UNAVAILABLE_MESSAGE = 'Adding money to the wallet is not available right now: online payments are not set up. Please try again later or contact support.';

export const createWalletTopupOrder = async (userId, amountInr) => {
    const amount = Number(amountInr);
    // ₹1 floor: ₹0.001 used to round to a 0-paise gateway order.
    if (!Number.isFinite(amount) || amount < 1) {
        throw new ValidationError('Minimum top-up amount is ₹1');
    }
    if (amount > 50000) {
        throw new ValidationError('Maximum amount is 50,000');
    }

    const amountPaise = Math.round(amount * 100);

    // No dev fallback: without Razorpay there is no payment to verify, so a
    // top-up could only ever be credited on the caller's word.
    const gateway = activeOnlineGateway();
    if (!gateway) {
        throw new ValidationError(TOPUP_UNAVAILABLE_MESSAGE);
    }
    if (gateway === 'cashfree') {
        try {
            const user = await prisma.foodUser.findUnique({ where: { id: String(userId) }, select: { name: true, phone: true, email: true } });
            const cashfree = await createCashfreeOrder({
                orderId: `WT_${String(userId).slice(-8)}_${Date.now().toString(36)}`,
                amountPaise,
                purpose: 'wallet_topup',
                ownerId: String(userId),
                customer: { id: userId, name: user?.name, phone: user?.phone, email: user?.email },
                note: 'Wallet top-up',
            });
            return { paymentGateway: 'cashfree', cashfree };
        } catch (err) {
            logger.error(`Cashfree wallet top-up order failed for user ${userId}: ${err?.message || err}`);
            throw new ValidationError('Could not start the payment right now. Please try again in a moment.');
        }
    }

    const receipt = `wallet_topup_${String(userId).slice(-8)}_${Date.now()}`;
    let order;
    try {
        // Tagged, so verify can refuse a payment made for anything else (a food order).
        order = await createRazorpayOrder(amountPaise, 'INR', receipt, { purpose: 'wallet_topup', ownerId: String(userId) });
    } catch (err) {
        // Razorpay's own error carries its HTTP status: a key problem came back
        // as a 401/500 from us, and a 401 reads to the app as "signed out".
        logger.error(`Wallet top-up order failed for user ${userId}: ${err?.error?.description || err?.message || err}`);
        throw new ValidationError('Could not start the payment right now. Please try again in a moment.');
    }

    return {
        paymentGateway: 'razorpay',
        razorpay: {
            key: getRazorpayKeyId(),
            orderId: String(order.id),
            amount: Number(order.amount) || amountPaise,
            currency: order.currency || 'INR'
        }
    };
};

export const verifyWalletTopupPayment = async (userId, payload) => {
    if (payload?.cashfreeOrderId) return creditCashfreeTopup(requireUserId(userId), String(payload.cashfreeOrderId).trim());
    const id = requireUserId(userId);
    const orderId = String(payload?.razorpayOrderId || '').trim();
    const paymentId = String(payload?.razorpayPaymentId || '').trim();
    const signature = String(payload?.razorpaySignature || '').trim();
    const amount = Number(payload?.amount);

    if (!orderId) throw new ValidationError('razorpayOrderId is required');
    if (!paymentId) throw new ValidationError('razorpayPaymentId is required');
    if (!signature) throw new ValidationError('razorpaySignature is required');
    if (!Number.isFinite(amount) || amount <= 0) throw new ValidationError('amount is required');

    await ensureWallet('user', id);

    /**
     * How much to credit — Razorpay's figure, never the caller's.
     *
     * The signature covers `orderId|paymentId` and not the amount, so it was
     * possible to top up ₹1, take the genuine signature that came back, and
     * re-send it with `amount: 50000`. Everything verified and the wallet was
     * credited fifty thousand rupees. The claimed amount is now only checked
     * for shape; what gets credited is what Razorpay says was captured.
     */
    // Never credit an unverified payment: without Razorpay keys there is no
    // signature to check, so refuse instead of trusting the claimed amount.
    if (!isRazorpayConfigured()) {
        throw new ValidationError(TOPUP_UNAVAILABLE_MESSAGE);
    }
    let creditedInr;
    try {
        creditedInr = (await confirmRazorpayPayment({ orderId, paymentId, signature })) / 100;
        // Only a payment this user made for a top-up: never a food order's payment.
        await assertRazorpayOrderFor(orderId, {
            purpose: 'wallet_topup', ownerId: id, receiptPrefix: `wallet_topup_${String(id).slice(-8)}_`,
        });
    } catch (err) {
        logger.warn(`Wallet top-up rejected for user ${id}: ${err?.message || err}`);
        throw new ValidationError('Payment verification failed');
    }
    // The same ceiling createWalletTopupOrder enforces. A top-up larger
    // than that did not come from an order this server created.
    if (creditedInr > 50000) {
        logger.error(`Wallet top-up of ${creditedInr} exceeds the cap; user ${id}, order ${orderId}`);
        throw new ValidationError('Payment verification failed');
    }

    // Credit ONLY after verification. The gateway order id is the idempotency key,
    // which replaces the previous scan of the embedded array for a matching
    // razorpayOrderId — that scan raced with itself, so a double-submitted
    // callback could credit the top-up twice.
    await recordTransaction({
        entityType: 'user',
        entityId: id,
        type: 'credit',
        amount: creditedInr,
        description: 'Wallet top-up',
        category: 'wallet_topup',
        idempotencyKey: `wallet_topup:${orderId}`,
        metadata: {
            source: 'wallet_topup',
            mode: 'razorpay',
            razorpayOrderId: orderId,
            razorpayPaymentId: paymentId,
            claimedAmount: amount
        }
    });

    // The admin's top-up bonus, if a rule matches. Keyed on the same gateway
    // order, so a replayed callback cannot pay it twice; never throws.
    const { applyTopupBonus } = await import('../../admin/services/adminTools.service.js');
    const bonus = await applyTopupBonus(id, creditedInr, orderId);

    return { wallet: await getUserWallet(id), ...(bonus > 0 ? { bonus } : {}) };
};

/**
 * A Cashfree top-up: credited with what Cashfree says was paid, only for a
 * payment this user made for a top-up. The Cashfree order id is the
 * idempotency key, so the app's verify and the webhook credit it once.
 * Exported for the webhook.
 */
export const creditCashfreeTopup = async (id, cfOrderId) => {
    if (!isCashfreeConfigured()) throw new ValidationError(TOPUP_UNAVAILABLE_MESSAGE);
    await ensureWallet('user', id);
    let state;
    try {
        state = await confirmCashfreePayment(cfOrderId, { purpose: 'wallet_topup', ownerId: id });
    } catch (err) {
        logger.warn(`Cashfree wallet top-up not credited for user ${id}: ${err?.message || err}`);
        throw new ValidationError(/not paid/.test(String(err?.message)) ? 'Your payment is not complete yet. Please check again in a minute.' : 'Payment verification failed');
    }
    const creditedInr = state.paidPaise / 100;
    if (creditedInr > 50000) {
        logger.error(`Wallet top-up of ${creditedInr} exceeds the cap; user ${id}, Cashfree order ${cfOrderId}`);
        throw new ValidationError('Payment verification failed');
    }
    await recordTransaction({
        entityType: 'user',
        entityId: id,
        type: 'credit',
        amount: creditedInr,
        description: 'Wallet top-up',
        category: 'wallet_topup',
        idempotencyKey: `wallet_topup:${cfOrderId}`,
        metadata: { source: 'wallet_topup', mode: 'cashfree', cashfreeOrderId: cfOrderId, cashfreePaymentId: state.paymentId },
    });
    const { applyTopupBonus } = await import('../../admin/services/adminTools.service.js');
    const bonus = await applyTopupBonus(id, creditedInr, cfOrderId);
    return { wallet: await getUserWallet(id), ...(bonus > 0 ? { bonus } : {}) };
};

export const deductWalletBalance = async (userId, amountInr, description = 'Order payment', metadata = {}) => {
    const id = requireUserId(userId);
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new ValidationError('Invalid deduction amount');
    }

    try {
        await recordTransaction({
            entityType: 'user',
            entityId: id,
            type: 'debit',
            amount,
            description,
            category: 'order_payment',
            orderId: metadata?.orderId ? String(metadata.orderId) : null,
            metadata: { source: 'order_payment', ...(metadata || {}) }
        });
    } catch (err) {
        // recordTransaction rejects an overdraw at the database; surface it as the
        // validation error callers already handle.
        if (/Insufficient balance/i.test(err.message)) {
            throw new ValidationError('Insufficient wallet balance');
        }
        throw err;
    }

    return { wallet: await getUserWallet(id) };
};

export const refundWalletBalance = async (userId, amountInr, description = 'Order refund', metadata = {}, { category = 'order_refund' } = {}) => {
    const id = requireUserId(userId);
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0) return { wallet: await getUserWallet(id) };

    await recordTransaction({
        entityType: 'user',
        entityId: id,
        type: 'credit',
        amount,
        description,
        category,
        orderId: metadata?.orderId ? String(metadata.orderId) : null,
        metadata: { source: category, ...(metadata || {}) }
    });

    return { wallet: await getUserWallet(id) };
};
