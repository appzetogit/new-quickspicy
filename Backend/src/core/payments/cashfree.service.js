import crypto from 'node:crypto';
import { logger } from '../../utils/logger.js';
import { thirdPartyService } from '../config/adminCredentials.js';

/**
 * Cashfree Payment Gateway (PG API, version 2025-01-01), the second online
 * gateway next to Razorpay. Which one new payments use is chosen in admin →
 * 3rd Party (see gateway.js); a payment is always verified and refunded by
 * the gateway that took it.
 *
 * Keys: the server's environment if it has both (CASHFREE_APP_ID,
 * CASHFREE_SECRET_KEY, CASHFREE_ENVIRONMENT), otherwise admin → 3rd Party →
 * Cashfree when switched on. Never a mix of the two.
 *
 * Every payment is tagged with order_tags { purpose, ownerId }, so a payment
 * made for one thing (a wallet top-up) can never be claimed for another (a
 * food order, a rider's cash deposit). Amounts are always read back from
 * Cashfree, never taken from the app.
 */

export const CASHFREE_API_VERSION = '2025-01-01';
/** Cards, UPI, net banking and wallets. Cashfree's code for wallets is "app": "wallet" made it refuse every order. */
export const CASHFREE_PAYMENT_METHODS = 'upi,cc,dc,nb,app';
const TIMEOUT_MS = 15_000;

const looksLikePlaceholder = (v) => /placeholder|your[_-]|changeme|xxxx|dummy/i.test(String(v || ''));
const clean = (v) => String(v ?? '').trim().replace(/^['"]|['"]$/g, '');

function keys() {
    const envId = clean(process.env.CASHFREE_APP_ID);
    const envSecret = clean(process.env.CASHFREE_SECRET_KEY);
    if (envId && envSecret) {
        return { appId: envId, secretKey: envSecret, environment: clean(process.env.CASHFREE_ENVIRONMENT) || 'production', source: 'env' };
    }
    const saved = thirdPartyService('cashfree');
    if (saved?.appId && saved?.secretKey) {
        return { appId: clean(saved.appId), secretKey: clean(saved.secretKey), environment: clean(saved.environment) || 'sandbox', source: 'admin' };
    }
    return { appId: '', secretKey: '', environment: 'sandbox', source: 'none' };
}

/** 'production' or 'sandbox': the app loads Cashfree's checkout in the same mode. */
export const cashfreeEnvironment = () => (String(keys().environment).toLowerCase() === 'production' ? 'production' : 'sandbox');
const baseUrl = () => (cashfreeEnvironment() === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg');

let testDouble = false;
/** Tests only: count Cashfree as set up; the test answers its calls through a fake fetch. */
export function __setCashfreeForTests(on, { secretKey = 'cf_test_secret' } = {}) {
    if (process.env.NODE_ENV !== 'test') throw new Error('for tests only');
    testDouble = on ? { secretKey } : false;
}

export function isCashfreeConfigured() {
    if (testDouble) return true;
    const { appId, secretKey } = keys();
    return Boolean(appId && secretKey && !looksLikePlaceholder(appId) && !looksLikePlaceholder(secretKey));
}

const secret = () => (testDouble ? testDouble.secretKey : keys().secretKey);

/** An error carrying Cashfree's HTTP status, so callers can tell a refusal (4xx) from not knowing. */
class CashfreeError extends Error {
    constructor(message, statusCode, body) {
        super(message);
        this.name = 'CashfreeError';
        this.statusCode = statusCode;
        this.body = body;
    }
}

async function call(method, path, body) {
    if (!isCashfreeConfigured()) throw new CashfreeError('Cashfree is not configured', 0);
    const { appId } = keys();
    let res;
    try {
        res = await fetch(`${baseUrl()}${path}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'x-api-version': CASHFREE_API_VERSION,
                'x-client-id': testDouble ? 'cf_test_app' : appId,
                'x-client-secret': secret(),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        throw new CashfreeError(`Cashfree could not be reached: ${err?.message || err}`, 0);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
        throw new CashfreeError(json?.message || `Cashfree answered ${res.status}`, res.status, json);
    }
    return json;
}

const enc = encodeURIComponent;
const phoneOf = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    return digits.length === 10 ? digits : '9999999999';
};
/**
 * Where Cashfree reports each payment: our webhook on PUBLIC_API_URL, sent with
 * every order, so it does not depend on the webhook saved in Cashfree's
 * dashboard. Empty (left out) unless that is an https address.
 */
export const cashfreeNotifyUrl = () => {
    const base = clean(process.env.PUBLIC_API_URL).replace(/\/+$/, '');
    return /^https:\/\/[^/\s]+/i.test(base) ? `${base}/api/v1/payments/webhook/cashfree` : '';
};
/** Cashfree ids: letters, digits, _ and -, at most 45 (customer id 50). */
const idOf = (v, max = 45) => String(v || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, max);

/**
 * A new Cashfree order. orderId must be new each time (a retry needs a new
 * one). Returns { orderId, paymentSessionId, amount, environment } for the app.
 */
export async function createCashfreeOrder({ orderId, amountPaise, purpose, ownerId, customer = {}, note = '', tags = {} }) {
    const amount = Math.round(Number(amountPaise)) / 100;
    if (!(amount >= 1)) throw new CashfreeError('Amount too low for online payment', 400);
    const notifyUrl = cashfreeNotifyUrl();
    const order = await call('POST', '/orders', {
        order_id: idOf(orderId),
        order_amount: amount,
        order_currency: 'INR',
        customer_details: {
            customer_id: idOf(customer.id || ownerId, 50) || 'customer',
            customer_phone: phoneOf(customer.phone),
            ...(customer.name ? { customer_name: String(customer.name).slice(0, 100) } : {}),
            ...(customer.email && /@/.test(customer.email) ? { customer_email: String(customer.email).slice(0, 100) } : {}),
        },
        order_meta: { payment_methods: CASHFREE_PAYMENT_METHODS, ...(notifyUrl ? { notify_url: notifyUrl } : {}) },
        order_tags: {
            ...Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, String(v ?? '')])),
            purpose: String(purpose),
            ownerId: String(ownerId || ''),
        },
        ...(note ? { order_note: String(note).slice(0, 200) } : {}),
    });
    if (!order?.payment_session_id) throw new CashfreeError('Cashfree did not return a payment session', 502, order);
    return {
        orderId: String(order.order_id),
        paymentSessionId: String(order.payment_session_id),
        amount: Number(order.order_amount),
        currency: order.order_currency || 'INR',
        environment: cashfreeEnvironment(),
    };
}

export const fetchCashfreeOrder = (orderId) => call('GET', `/orders/${enc(orderId)}`);
export const fetchCashfreePayments = async (orderId) => {
    const list = await call('GET', `/orders/${enc(orderId)}/payments`);
    return Array.isArray(list) ? list : [];
};

const toPaise = (rupees) => Math.round(Number(rupees) * 100);
const paidAt = (p) => new Date(p?.payment_completion_time || p?.payment_time || 0).getTime();

/**
 * What Cashfree says about an order's payment:
 *   status 'paid' (order PAID with a successful payment), 'pending' (still
 *   being paid), 'unpaid' (every attempt failed, or none), never a guess.
 * paidPaise is Cashfree's figure for the successful payment.
 */
export async function getCashfreePaymentState(orderId) {
    const [order, payments] = await Promise.all([fetchCashfreeOrder(orderId), fetchCashfreePayments(orderId)]);
    const success = payments
        .filter((p) => String(p?.payment_status || '').toUpperCase() === 'SUCCESS')
        .sort((a, b) => paidAt(b) - paidAt(a))[0] || null;
    const orderStatus = String(order?.order_status || '').toUpperCase();
    let status = 'unpaid';
    if (orderStatus === 'PAID' && success) status = 'paid';
    else if (payments.some((p) => ['PENDING', 'NOT_ATTEMPTED'].includes(String(p?.payment_status || '').toUpperCase()))) status = 'pending';
    return {
        status,
        order,
        payment: success,
        paymentId: success ? String(success.cf_payment_id) : '',
        paidPaise: success ? toPaise(success.payment_amount ?? order?.order_amount) : 0,
        tags: order?.order_tags || {},
        method: String(success?.payment_group || '').toLowerCase(),
    };
}

/**
 * A payment the app reports as made: Cashfree must say it is paid, for this
 * purpose and owner (and, when given, exactly this amount). Throws otherwise.
 * Returns the payment state, paidPaise included.
 */
export async function confirmCashfreePayment(orderId, { purpose, ownerId, expectedPaise = null }) {
    if (!orderId) throw new Error('Cashfree order id is required');
    const state = await getCashfreePaymentState(orderId);
    if (String(state.tags?.purpose || '') !== String(purpose) || String(state.tags?.ownerId || '') !== String(ownerId)) {
        throw new Error(`Payment was not made for this ${purpose}`);
    }
    if (state.status !== 'paid') throw new Error(`Payment is ${state.status}, not paid`);
    if (!(state.paidPaise > 0)) throw new Error('Payment amount could not be read');
    if (expectedPaise != null && state.paidPaise !== Math.round(Number(expectedPaise))) {
        throw new Error(`Payment of ${state.paidPaise} paise does not match the expected ${Math.round(Number(expectedPaise))}`);
    }
    return state;
}

/**
 * Refund part of a Cashfree order. refundId is ours (the refund leg id), so
 * asking twice never refunds twice: Cashfree refuses a repeated refund_id.
 */
export function createCashfreeRefund({ orderId, refundId, amountPaise, note = '' }) {
    return call('POST', `/orders/${enc(orderId)}/refunds`, {
        refund_amount: Math.round(Number(amountPaise)) / 100,
        refund_id: idOf(refundId, 40),
        refund_note: String(note || 'Refund').slice(0, 100),
        refund_speed: 'STANDARD',
    });
}

export const fetchCashfreeRefund = (orderId, refundId) => call('GET', `/orders/${enc(orderId)}/refunds/${enc(idOf(refundId, 40))}`);

/** SUCCESS → processed, CANCELLED → failed, the rest (PENDING, ONHOLD) still pending. */
export const cashfreeRefundOutcome = (refund) => {
    const s = String(refund?.refund_status || '').toUpperCase();
    if (s === 'SUCCESS') return 'processed';
    if (s === 'CANCELLED' || s === 'FAILED') return 'failed';
    return 'pending';
};

/**
 * A webhook really from Cashfree: base64 HMAC-SHA256 of timestamp + raw body
 * with the secret key. Old timestamps are refused, so a captured call cannot
 * be replayed days later.
 */
export function verifyCashfreeWebhook(rawBody, timestamp, signature, { now = Date.now() } = {}) {
    const key = secret();
    if (!rawBody || !timestamp || !signature || !key) return false;
    const ts = Number(timestamp);
    if (Number.isFinite(ts) && Math.abs(now - (ts < 1e12 ? ts * 1000 : ts)) > 24 * 60 * 60 * 1000) {
        logger.warn('Cashfree webhook: timestamp too old');
        return false;
    }
    const expected = crypto.createHmac('sha256', key).update(String(timestamp) + rawBody.toString('utf8')).digest('base64');
    const a = Buffer.from(String(signature), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * A payment link for the rider's doorstep QR (cash orders paid by UPI at the
 * door). linkId is ours, so a retry never makes a second link for the same
 * attempt. Cashfree returns link_url (what the QR opens) and link_qrcode.
 */
export async function createCashfreeLink({ linkId, amountPaise, purpose, customer = {}, notes = {}, expiresInMinutes = 60 }) {
    const link = await call('POST', '/links', {
        link_id: idOf(linkId, 50),
        link_amount: Math.round(Number(amountPaise)) / 100,
        link_currency: 'INR',
        link_purpose: String(purpose || 'Payment').slice(0, 500),
        customer_details: {
            customer_phone: phoneOf(customer.phone),
            ...(customer.name ? { customer_name: String(customer.name).slice(0, 100) } : {}),
            ...(customer.email && /@/.test(customer.email) ? { customer_email: String(customer.email).slice(0, 100) } : {}),
        },
        link_partial_payments: false,
        link_notify: { send_sms: false, send_email: false },
        link_expiry_time: new Date(Date.now() + expiresInMinutes * 60 * 1000).toISOString(),
        link_notes: Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, String(v ?? '')])),
    });
    return link;
}

export const fetchCashfreeLink = (linkId) => call('GET', `/links/${enc(linkId)}`);

/** Stops a link taking money. Cashfree refuses it once the link is paid or over. */
export const cancelCashfreeLink = (linkId) => call('POST', `/links/${enc(linkId)}/cancel`);

/**
 * A link's state as our QR flow reads it: 'paid' only when the whole amount
 * arrived (partial payments are off, and checked anyway), 'failed' once it
 * expired or was cancelled, otherwise 'pending'.
 */
export function cashfreeLinkOutcome(link) {
    const status = String(link?.link_status || '').toUpperCase();
    const paid = toPaise(link?.link_amount_paid || 0);
    if (status === 'PAID' && paid >= toPaise(link?.link_amount)) return 'paid';
    if (['EXPIRED', 'CANCELLED', 'TERMINATED'].includes(status)) return 'failed';
    return 'pending';
}
