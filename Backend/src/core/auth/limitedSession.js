import { prisma } from '../../config/prisma.js';
import { logger } from '../../utils/logger.js';
import { sendError, sendResponse } from '../../utils/response.js';

/**
 * Customer login without an OTP (admin, Login Setup, customerOtpRequired off).
 *
 * Nobody has proved the phone number is theirs, so such a login is "limited":
 * it can order, but it never sees what was in the account before -- wallet,
 * saved addresses, past orders, profile. Its tokens carry `limited` and a
 * session id (`sid`); orders and addresses it makes carry the same id in
 * loginSession, and it reads back only those.
 *
 * Closed by default: a route not listed here is refused, so a new one cannot
 * leak anything until someone decides that it may be used.
 */
export const OTP_NEEDED_MESSAGE = 'Please log in with an OTP to use this. It is not available while OTP login is off.';
export const OTP_BACK_ON_MESSAGE = 'Please log in again with the OTP sent to your phone.';
const SHOWN_NAME = 'Customer';

const CACHE_MS = 5000;
let cache = { at: 0, off: false };

/** Off only when the admin saved exactly that. Unset or unreadable means an OTP is asked for. */
export async function customerOtpIsOff() {
    if (cache.at && Date.now() - cache.at < CACHE_MS) return cache.off;
    try {
        const row = await prisma.foodPlatformSetting.findUnique({ where: { key: 'login_setup' } });
        cache = { at: Date.now(), off: row?.value?.customerOtpRequired === false };
        return cache.off;
    } catch (error) {
        logger.warn(`Login setup could not be read, asking for an OTP: ${error?.message || error}`);
        return false;
    }
}

/** After a save, so the switch works at once in this process. */
export const forgetCustomerOtpSetting = () => { cache = { at: 0, off: false }; };

/** What a limited login may know about the account: the number it typed. */
export const limitedProfile = (user) => ({
    id: user.id,
    _id: user.id,
    phone: user.phone,
    countryCode: user.countryCode,
    // A blank name makes the apps ask for one, which only a new account needs.
    name: String(user.name || '').trim() ? SHOWN_NAME : '',
    email: null,
    profileImage: '',
    role: 'USER',
    isActive: true,
    isVerified: false,
    preferredLanguage: 'en',
    limited: true,
});

// An id no account has: these lists come back empty instead of as errors.
const NOBODY = '000000000000000000000000';
const EMPTY_LISTS = [
    /^\/food\/user\/(wallet|cashback|order-rewards|refunds|favorites|safety-emergency-reports|support\/my-tickets|order-again|reorder)$/,
    /^\/food\/payments\/wallet\/(balance|transactions)$/,
    /^\/food\/notifications(\/.*)?$/,
];
const CARTS = /^\/food\/user\/carts?(\/.*)?$/;
const ADDRESSES = /^\/food\/user\/addresses(\/[^/]+)?$/;
const PROFILE = /^(\/food\/user\/profile|(\/food)?\/auth\/me)$/;
const PUSH_TOKENS = /^\/fcm-tokens\/(save|mobile\/save|remove(\/[^/]+)?)$/;
const ONE_ORDER = {
    GET: /^\/food\/(?:orders\/([^/]+)(?:\/(?:payments|drop-otp|invoice|invoice\.html|invoice\.pdf|route))?|payments\/orders\/([^/]+)\/(?:payments|transactions|refunds))$/,
    PATCH: /^\/food\/orders\/([^/]+)\/(?:cancel|ratings|instructions)$/,
    DELETE: /^\/food\/orders\/([^/]+)\/pending-payment$/,
};

export const limitedPath = (url) =>
    String(url || '').split('?')[0].replace(/^\/api(?=\/)/, '').replace(/^\/v1(?=\/)/, '').replace(/\/$/, '');

/** Whether this session placed that order. */
export async function isOwnSessionOrder(orderId, { userId, loginSession }) {
    if (!orderId || !loginSession) return false;
    const { buildOrderIdentityFilter } = await import('../../modules/food/orders/services/order.helpers.js');
    const identity = buildOrderIdentityFilter(orderId);
    if (!identity) return false;
    return Boolean(await prisma.foodOrder.findFirst({
        where: { AND: [identity, { userId: String(userId), loginSession }] },
        select: { id: true },
    }));
}

/** Runs after the usual session checks. Answers the request itself, or calls next(). */
export async function limitedCustomerGate(req, res, next) {
    if (!(await customerOtpIsOff())) return sendError(res, 401, OTP_BACK_ON_MESSAGE);

    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const path = limitedPath(req.originalUrl);
    const { userId, loginSession } = req.user;
    if (!loginSession) return sendError(res, 401, OTP_BACK_ON_MESSAGE);

    if (PROFILE.test(path) && (method === 'GET' || method === 'PATCH')) {
        const account = { id: String(userId) };
        // A new customer may give a name; a name already there is never changed.
        const name = method === 'PATCH' ? String(req.body?.name || '').trim().slice(0, 100) : '';
        if (name.length >= 2) {
            await prisma.foodUser.updateMany({ where: { ...account, OR: [{ name: null }, { name: '' }] }, data: { name } });
        }
        const user = await prisma.foodUser.findUnique({ where: account });
        return sendResponse(res, 200, 'Profile retrieved successfully', { user: limitedProfile(user) });
    }
    // The account's pushes (which can carry a handover code) stay on the owner's phone.
    if (PUSH_TOKENS.test(path)) return sendResponse(res, 200, 'OK', { saved: false });

    if (method === 'GET' && EMPTY_LISTS.some((re) => re.test(path))) {
        req.user.userId = NOBODY;
        return next();
    }
    if (CARTS.test(path) || ADDRESSES.test(path)) return next();
    if (path === '/food/orders' && (method === 'GET' || method === 'POST')) return next();
    if (path === '/food/orders/calculate' && method === 'POST') return next();

    let orderId = null;
    if (path === '/food/orders/verify-payment' && method === 'POST') orderId = req.body?.orderId;
    else {
        const match = ONE_ORDER[method]?.exec(path);
        if (match) {
            try { orderId = decodeURIComponent(match[1] || match[2]); } catch { orderId = null; }
        }
    }
    if (orderId) {
        if (await isOwnSessionOrder(String(orderId), req.user)) return next();
        return sendError(res, 404, 'Order not found');
    }
    return sendError(res, 403, OTP_NEEDED_MESSAGE);
}
