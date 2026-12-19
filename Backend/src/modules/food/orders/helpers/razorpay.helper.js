import crypto from 'crypto';

let Razorpay;
try {
    const mod = await import('razorpay');
    Razorpay = mod.default;
} catch {
    Razorpay = null;
}

import { config } from '../../../../config/env.js';
import { logger } from '../../../../utils/logger.js';

import { loadThirdPartyCredentials, thirdPartyService, startThirdPartyRefresh } from '../../../../core/config/adminCredentials.js';

const ENV_KEY_ID = config.razorpayKeyId || process.env.RAZORPAY_KEY_ID || '';
const ENV_KEY_SECRET = config.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET || '';

// The panel's keys are loaded before anything can ask whether Razorpay is set up.
if (process.env.NODE_ENV !== 'test') {
    await loadThirdPartyCredentials().catch(() => {});
    startThirdPartyRefresh();
}

/**
 * The keys in use: the server's environment if it has both, otherwise the
 * ones saved (and switched on) under admin → 3rd Party → Razorpay. Never a mix
 * of the two, since an id and a secret from different accounts never work.
 */
function keys() {
    if (ENV_KEY_ID && ENV_KEY_SECRET) return { id: ENV_KEY_ID, secret: ENV_KEY_SECRET, source: 'env' };
    const saved = thirdPartyService('razorpay');
    if (saved?.keyId && saved?.keySecret) {
        return { id: String(saved.keyId).trim(), secret: String(saved.keySecret).trim(), webhookSecret: String(saved.webhookSecret || '').trim(), source: 'admin' };
    }
    return { id: '', secret: '', source: 'none' };
}

/** Where the Razorpay keys come from: 'env', 'admin' or 'none'. */
export const getRazorpayKeySource = () => keys().source;

/** The webhook secret saved with the panel's keys (the env one is read by the webhook itself). */
export const getAdminRazorpayWebhookSecret = () => keys().webhookSecret || '';

/**
 * Keys copied from a template ("PLACEHOLDER", "your_key_secret") are not keys.
 * Counting them as configured sent every online order to Razorpay, which
 * refused it -- online payment failed on every attempt while the server
 * believed it was set up.
 */
const looksLikePlaceholder = (v) => /placeholder|your[_-]|changeme|xxxx|dummy/i.test(String(v || ''));

/**
 * Tests only: stand a fake in for the Razorpay client, so the payment and
 * refund paths can be exercised without live keys. Refuses outside tests.
 */
let testDouble = null;
export function __setRazorpayForTests(instance, { keySecret = 'test_secret' } = {}) {
    if (process.env.NODE_ENV !== 'test') throw new Error('Razorpay test double is for tests only');
    testDouble = instance ? { instance, keySecret } : null;
}

export function isRazorpayConfigured() {
    if (testDouble) return true;
    const { id, secret } = keys();
    return Boolean(
        id && secret && Razorpay
        && !looksLikePlaceholder(id) && !looksLikePlaceholder(secret),
    );
}

export function getRazorpayKeyId() {
    return keys().id;
}

export function getRazorpayInstance() {
    if (testDouble) return testDouble.instance;
    if (!isRazorpayConfigured()) return null;
    const { id, secret } = keys();
    return new Razorpay({ key_id: id, key_secret: secret });
}

export function createRazorpayOrder(amountPaise, currency = 'INR', receipt = '', notes = undefined) {
    const instance = getRazorpayInstance();
    if (!instance) return Promise.reject(new Error('Razorpay not configured'));
    return instance.orders.create({
        amount: Math.round(amountPaise),
        currency,
        receipt: receipt || undefined,
        ...(notes ? { notes } : {})
    });
}

export function createPaymentLink({ amountPaise, currency = 'INR', description, orderId, customerName, customerEmail, customerPhone }) {
    const instance = getRazorpayInstance();
    if (!instance) return Promise.reject(new Error('Razorpay not configured'));
    return instance.paymentLink.create({
        amount: Math.round(amountPaise),
        currency,
        description: description || `Order ${orderId}`,
        customer: {
            name: customerName || 'Customer',
            email: customerEmail || 'customer@example.com',
            contact: customerPhone ? String(customerPhone).replace(/\D/g, '').slice(-10) : '9999999999'
        }
    });
}

export function verifyPaymentSignature(orderId, paymentId, signature) {
    const secret = testDouble ? testDouble.keySecret : keys().secret;
    if (!secret) return false;
    const body = `${orderId}|${paymentId}`;
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(body).digest('hex'), 'utf8');
    const given = Buffer.from(String(signature || ''), 'utf8');
    // Constant time, like the webhook check: === returns at the first wrong
    // character and so leaks how much of a forged signature was right.
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/**
 * Fetch Razorpay payment (server-side) for additional validation (amount/status/order match).
 * @param {string} paymentId
 */
export async function fetchRazorpayPayment(paymentId) {
    const instance = getRazorpayInstance();
    if (!instance) throw new Error('Razorpay not configured');
    if (!paymentId) throw new Error('paymentId is required');
    return instance.payments.fetch(String(paymentId));
}

/**
 * Confirm a client-reported payment with Razorpay itself, and report what was
 * actually captured, in paise.
 *
 * The signature covers `orderId|paymentId` and nothing else — in particular not
 * the amount. So a caller that verifies the signature and then trusts the
 * amount sent alongside it will credit whatever the client says: pay ₹1, claim
 * ₹50,000, and the signature is genuine either way. The amount has to come from
 * Razorpay, which is what this is for.
 *
 * Throws on any mismatch rather than returning a flag, because every caller
 * treats failure the same way and a returned false is easy to forget to check.
 *
 * @param {object}  args
 * @param {number} [args.expectedPaise] when the caller knows what it charged,
 *   the payment must match it exactly. Omit to accept whatever was captured and
 *   use the return value.
 * @returns {Promise<number>} amount captured, in paise
 */
export async function confirmRazorpayPayment({ orderId, paymentId, signature, expectedPaise = null }) {
    if (!verifyPaymentSignature(orderId, paymentId, signature)) {
        throw new Error('Payment signature verification failed');
    }

    const payment = await fetchRazorpayPayment(paymentId);

    if (String(payment?.order_id || '') !== String(orderId)) {
        throw new Error('Payment does not belong to this order');
    }

    // 'authorized' means the funds are held but not captured. Accepted here for
    // the same reason order verification accepts it: capture follows, and
    // rejecting it strands a customer who has genuinely paid.
    const status = String(payment?.status || '').toLowerCase();
    if (!['captured', 'authorized'].includes(status)) {
        throw new Error(`Payment is ${status || 'in an unknown state'}, not captured`);
    }

    const paidPaise = Number(payment?.amount);
    if (!Number.isFinite(paidPaise) || paidPaise <= 0) {
        throw new Error('Payment amount could not be read');
    }
    if (expectedPaise != null && paidPaise !== Math.round(Number(expectedPaise))) {
        throw new Error(
            `Payment of ${paidPaise} paise does not match the expected ${Math.round(Number(expectedPaise))}`,
        );
    }

    return paidPaise;
}

/**
 * Refuses a Razorpay order that was not made for this purpose and owner.
 *
 * The payment signature only proves a payment belongs to a Razorpay order, not
 * what that order was for. A customer could take the ids of a food order they
 * paid online and post them to wallet top-up, and be credited the same money
 * again; a rider could post their own wallet top-up as a cash deposit. Each
 * Razorpay order is now made with notes { purpose, ownerId } and checked here.
 * Orders made before the notes existed are recognised by their receipt prefix.
 *
 * @param {string} orderId Razorpay order id
 * @param {{purpose: string, ownerId: string, receiptPrefix?: string}} expected
 */
export async function assertRazorpayOrderFor(orderId, { purpose, ownerId, receiptPrefix = '' }) {
    const instance = getRazorpayInstance();
    if (!instance) throw new Error('Razorpay not configured');
    const order = await instance.orders.fetch(String(orderId));
    const notes = order?.notes || {};
    if (notes.purpose) {
        if (notes.purpose !== purpose || String(notes.ownerId || '') !== String(ownerId)) {
            throw new Error(`Payment was made for ${notes.purpose}, not this ${purpose}`);
        }
        return order;
    }
    if (receiptPrefix && String(order?.receipt || '').startsWith(receiptPrefix)) return order;
    throw new Error(`Payment was not made for this ${purpose}`);
}

/**
 * Fetch Razorpay payment-link to check status (used for Razorpay QR auto verification).
 * @param {string} paymentLinkId
 */
export async function fetchRazorpayPaymentLink(paymentLinkId) {
    const instance = getRazorpayInstance();
    if (!instance) throw new Error('Razorpay not configured');
    if (!paymentLinkId) throw new Error('paymentLinkId is required');
    return instance.paymentLink.fetch(String(paymentLinkId));
}

/** Stops a link taking money. Razorpay refuses it once the link is paid or over. */
export async function cancelRazorpayPaymentLink(paymentLinkId) {
    const instance = getRazorpayInstance();
    if (!instance) throw new Error('Razorpay not configured');
    return instance.paymentLink.cancel(String(paymentLinkId));
}

/**
 * ✅ NEW: Initiate a refund for a successful payment.
 * NON-BREAKING Extension for automated cancellation refunds.
 * @param {string} paymentId - Original Razorpay payment_id (captured)
 * @param {number} amount - Amount to refund (in major unit, e.g., INR 123.45)
 */
export async function initiateRazorpayRefund(paymentId, amount) {
    if (!isRazorpayConfigured()) {
        throw new Error('Razorpay is not configured on this server');
    }
    const instance = getRazorpayInstance();
    try {
        const refund = await instance.payments.refund(paymentId, {
            amount: Math.round(Number(amount) * 100), // convert to paise
            notes: {
                reason: 'Order cancelled by system flow',
                at: new Date().toISOString()
            }
        });
        return {
            success: true,
            refundId: refund.id,
            status: refund.status || 'processed',
            raw: refund
        };
    } catch (err) {
        // Log locally but pass the error to the service to handle status update
        logger.error(`Razorpay Refund API Failure [PaymentId: ${paymentId}]:`, err?.message || err);
        return {
            success: false,
            error: err?.message || 'Razorpay refund API error',
            status: 'failed'
        };
    }
}
