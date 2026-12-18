import { prisma } from '../../../config/prisma.js';
import { logger } from '../../../utils/logger.js';
import {
    createCashfreeRefund,
    getCashfreePaymentState,
    isCashfreeConfigured,
    verifyCashfreeWebhook,
} from '../cashfree.service.js';
import { reconcileOrderPayment } from '../../../modules/food/orders/services/payment-reconcile.service.js';
import { applyCashfreeRefund } from '../../../modules/food/orders/services/order-refund.service.js';

/**
 * Cashfree webhook: POST /api/v1/payments/webhook/cashfree
 * (Cashfree dashboard → Developers → Webhooks, API version 2025-01-01).
 *
 * The signature only proves the call came from Cashfree; what to do is always
 * decided on Cashfree's own answer for the order, read back here, and by the
 * same code the app's verify uses. Cashfree retries until it gets a 2xx, and
 * everything below is safe to run twice. A 500 asks for a retry.
 */
export const handleCashfreeWebhook = async (req, res) => {
    if (!isCashfreeConfigured()) return res.status(400).send('Cashfree not configured');
    const ok = verifyCashfreeWebhook(
        req.rawBody,
        req.headers['x-webhook-timestamp'],
        req.headers['x-webhook-signature'],
    );
    if (!ok) {
        logger.warn('Cashfree webhook: signature check failed');
        return res.status(400).send('Invalid signature');
    }

    const type = String(req.body?.type || '');
    const data = req.body?.data || {};
    logger.info(`Cashfree webhook: ${type}`);

    try {
        if (type === 'REFUND_STATUS_WEBHOOK') {
            await onRefund(data.refund || {});
        } else if (type.startsWith('PAYMENT_')) {
            const cfOrderId = String(data.order?.order_id || '');
            if (cfOrderId) await onPayment(cfOrderId);
        }
        return res.status(200).json({ status: 'ok' });
    } catch (err) {
        // A refusal (not for this owner, over a limit) will not change on a retry.
        if (err?.name === 'ValidationError') {
            logger.error(`Cashfree webhook ${type} not applied: ${err.message}`);
            return res.status(200).json({ status: 'ok' });
        }
        logger.error(`Cashfree webhook ${type} failed: ${err?.message || err}`);
        return res.status(500).json({ message: 'Retry' });
    }
};

async function onPayment(cfOrderId) {
    const state = await getCashfreePaymentState(cfOrderId);
    const purpose = String(state.tags?.purpose || '');
    const ownerId = String(state.tags?.ownerId || '');

    if (purpose === 'food_order') {
        const order = await prisma.foodOrder.findFirst({
            where: { razorpayOrderId: cfOrderId, paymentGateway: 'cashfree' },
            select: { id: true, orderId: true, total: true, onlineAmount: true, paymentStatus: true, razorpayOrderId: true, paymentGateway: true },
        });
        if (order) {
            if (!['paid', 'refunded'].includes(order.paymentStatus)) await reconcileOrderPayment(order);
            return;
        }
        // Paid for an order we no longer have (given up before the money
        // arrived): nobody will deliver it, so the money goes back. The refund
        // id is fixed, so a retried webhook cannot refund twice.
        if (state.status === 'paid') {
            await createCashfreeRefund({ orderId: cfOrderId, refundId: `orphan_${cfOrderId}`, amountPaise: state.paidPaise, note: 'Order no longer exists' })
                .catch((err) => { if (Number(err?.statusCode) !== 409 && !/already/i.test(err?.message || '')) throw err; });
            logger.warn(`Cashfree webhook: no order for ${cfOrderId}; refunded ${state.paidPaise} paise`);
        }
        return;
    }

    if (state.status !== 'paid' || !ownerId) return;

    if (purpose === 'wallet_topup') {
        const { creditCashfreeTopup } = await import('../../../modules/food/user/services/userWallet.service.js');
        await creditCashfreeTopup(ownerId, cfOrderId);
        return;
    }
    if (purpose === 'restaurant_subscription') {
        const { verifySubscriptionPayment } = await import('../../../modules/food/restaurant/services/subscriptionPayment.service.js');
        await verifySubscriptionPayment(ownerId, cfOrderId);
        return;
    }
    if (purpose === 'rider_cash_deposit') {
        const { verifyCashfreeCashDeposit } = await import('../../../modules/food/delivery/services/deliveryFinance.service.js');
        await verifyCashfreeCashDeposit(ownerId, cfOrderId);
    }
}

async function onRefund(refund) {
    const legId = String(refund.refund_id || '');
    if (!legId || legId.startsWith('orphan_')) return;
    const leg = await prisma.foodOrderRefund.findUnique({ where: { id: legId } });
    if (!leg) {
        logger.warn(`Cashfree webhook: refund ${legId} is not one of ours (made from the Cashfree dashboard?)`);
        return;
    }
    await applyCashfreeRefund(leg, refund);
}
