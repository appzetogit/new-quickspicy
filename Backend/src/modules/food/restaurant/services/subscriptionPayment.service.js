import { prisma } from '../../../../config/prisma.js';
import { logger } from '../../../../utils/logger.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import {
    confirmCashfreePayment,
    createCashfreeOrder,
    createCashfreeRefund,
    isCashfreeConfigured,
} from '../../../../core/payments/cashfree.service.js';
import { AlreadySettledError, applyOnlinePayment, billingMonthLabel, OPEN_INVOICE_STATUSES } from './subscriptionBilling.service.js';

/**
 * A restaurant pays its subscription invoice online, through Cashfree.
 *
 * One payment is for one invoice's outstanding amount. The Cashfree order is
 * tagged with the restaurant and the invoice, so it can only ever count for
 * that invoice; the amount settled is what Cashfree says was paid, capped at
 * what is still owed. Anything paid beyond that (an admin settled the invoice
 * while the restaurant was paying) goes straight back through Cashfree.
 *
 * The restaurant's screen (verify), the webhook and a retry may all arrive:
 * the Cashfree order id is recorded on the ledger row and checked under a
 * lock, so a payment settles once.
 */

const PURPOSE = 'restaurant_subscription';
const round2 = (n) => Math.round(Number(n) * 100) / 100;

export async function createSubscriptionPaymentOrder(restaurantId, invoiceId) {
    if (!isId(restaurantId)) throw new ValidationError('Restaurant authentication required');
    if (!isCashfreeConfigured()) {
        throw new ValidationError('Online payment is not available right now. Please contact support to pay your due.');
    }
    const invoice = await prisma.foodSubscriptionInvoice.findFirst({
        where: { id: String(invoiceId || ''), restaurantId: String(restaurantId) },
    });
    if (!invoice) throw new NotFoundError('Subscription invoice not found');
    const due = round2(invoice.outstandingAmount);
    if (!OPEN_INVOICE_STATUSES.includes(invoice.status) || !(due > 0)) {
        throw new ValidationError('This invoice has nothing left to pay');
    }
    if (due < 1) throw new ValidationError('Amount too low for online payment');

    const restaurant = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: { restaurantName: true, ownerName: true, ownerPhone: true, ownerEmail: true },
    });
    let cashfree;
    try {
        cashfree = await createCashfreeOrder({
            orderId: `SUB_${invoice.id}_${Date.now().toString(36)}`,
            amountPaise: Math.round(due * 100),
            purpose: PURPOSE,
            ownerId: String(restaurantId),
            tags: { invoiceId: invoice.id },
            customer: {
                id: `rest_${restaurantId}`,
                name: restaurant?.ownerName || restaurant?.restaurantName,
                phone: restaurant?.ownerPhone,
                email: restaurant?.ownerEmail,
            },
            note: `Subscription ${billingMonthLabel(invoice.billingMonth)}`,
        });
    } catch (err) {
        logger.error(`Cashfree subscription order failed for invoice ${invoice.id}: ${err?.message || err}`);
        throw new ValidationError('Could not start the payment right now. Please try again in a moment.');
    }
    return {
        paymentGateway: 'cashfree',
        cashfree,
        invoiceId: invoice.id,
        billingMonth: invoice.billingMonth,
        billingMonthLabel: billingMonthLabel(invoice.billingMonth),
        amount: due,
    };
}

/**
 * Settles a Cashfree subscription payment. `restaurantId` is the caller's
 * own id (from their login), or the tag's when the webhook calls.
 */
export async function verifySubscriptionPayment(restaurantId, cfOrderId) {
    if (!isId(restaurantId)) throw new ValidationError('Restaurant authentication required');
    if (!cfOrderId) throw new ValidationError('cashfreeOrderId is required');
    if (!isCashfreeConfigured()) throw new ValidationError('Online payment is not available right now.');

    const already = await findSettlement(cfOrderId);
    if (already) return { alreadyApplied: true, invoiceId: already.invoiceId };

    let state;
    try {
        state = await confirmCashfreePayment(cfOrderId, { purpose: PURPOSE, ownerId: String(restaurantId) });
    } catch (err) {
        logger.warn(`Subscription payment ${cfOrderId} not settled for ${restaurantId}: ${err?.message || err}`);
        throw new ValidationError(/not paid/.test(String(err?.message))
            ? 'Your payment is not complete yet. Please check again in a minute.'
            : 'Payment verification failed');
    }
    const invoiceId = String(state.tags?.invoiceId || '');
    const paid = round2(state.paidPaise / 100);

    const invoice = await prisma.foodSubscriptionInvoice.findFirst({ where: { id: invoiceId, restaurantId: String(restaurantId) } });
    const apply = invoice ? Math.min(paid, round2(invoice.outstandingAmount)) : 0;

    let result = null;
    let applied = 0;
    if (apply > 0) {
        try {
            // Once per Cashfree order, checked under a lock inside the settlement.
            result = await applyOnlinePayment(invoiceId, apply, {
                cashfreeOrderId: cfOrderId,
                cashfreePaymentId: state.paymentId,
                paidAmount: paid,
            });
            applied = apply;
        } catch (err) {
            if (err instanceof AlreadySettledError) return { alreadyApplied: true, invoiceId };
            throw err;
        }
    } else if (await findSettlement(cfOrderId)) {
        return { alreadyApplied: true, invoiceId };
    }

    const excess = round2(paid - applied);
    if (excess > 0) {
        // Nothing (or less) was owed by the time the money arrived: it goes back.
        try {
            await createCashfreeRefund({ orderId: cfOrderId, refundId: `sx_${cfOrderId}`, amountPaise: Math.round(excess * 100), note: 'Subscription already settled' });
            logger.warn(`Subscription payment ${cfOrderId}: refunded ₹${excess} paid beyond the due`);
        } catch (err) {
            if (Number(err?.statusCode) !== 409) logger.error(`Subscription payment ${cfOrderId}: refund of ₹${excess} FAILED: ${err?.message || err}`);
        }
    }
    return { invoice: result?.invoice || null, applied, refunded: excess > 0 ? excess : 0 };
}

const findSettlement = (cfOrderId) => prisma.foodSubscriptionTransaction.findFirst({
    where: { type: 'online_payment', metadata: { path: ['cashfreeOrderId'], equals: String(cfOrderId) } },
    select: { id: true, invoiceId: true },
});
