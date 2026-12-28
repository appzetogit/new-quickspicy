import { verifyAccessToken } from './token.util.js';
import { sendError } from '../../utils/response.js';
import { prisma } from '../../config/prisma.js';
import { isId } from '../../utils/helpers.js';
import { blockedAccountMessage } from './blockedAccount.js';
import { limitedCustomerGate } from './limitedSession.js';

/** The login screen's words, so the app shows its rejected state. */
export const RESTAURANT_REJECTED_MESSAGE =
    'Your restaurant registration has been rejected. Please contact support.';

/**
 * A rider who is not approved yet (or was rejected / switched off) holds a
 * session only so the app can show and refresh their status. That session
 * reaches these routes and nothing else: no going online, no orders, no wallet.
 */
export const RIDER_NOT_APPROVED_MESSAGE = 'Your account is pending approval';
const NOT_APPROVED_RIDER_ROUTES = [/\/food\/auth\/me$/, /\/fcm-tokens\//];
export const notApprovedRiderMayUse = (url) => {
    const path = String(url || '').split('?')[0];
    return NOT_APPROVED_RIDER_ROUTES.some((re) => re.test(path));
};

export const requireAdmin = (req, res, next) => {
    if (req.user?.role !== 'ADMIN') {
        return sendError(res, 403, 'Admin access required');
    }
    next();
};

/**
 * Accounts whose session version (and deletion) is checked on every request.
 *
 * Customers and riders are single-device: each login bumps the version, so the
 * previous phone is signed out. Restaurants stay here although they are
 * multi-device -- their login does not bump the version -- because this is
 * what makes "Log out all devices" and a deleted restaurant take effect.
 * Admins are absent: the panel is used across several tabs and machines.
 */
const SESSION_SCOPED_MODELS = {
    USER: () => prisma.foodUser,
    RESTAURANT: () => prisma.foodRestaurant,
    DELIVERY_PARTNER: () => prisma.foodDeliveryPartner
};

export const authMiddleware = (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;

    if (!token) {
        return sendError(res, 401, 'Authentication token missing');
    }

    let decoded;
    try {
        decoded = verifyAccessToken(token);
    } catch (error) {
        return sendError(res, 401, 'Invalid or expired token');
    }

    req.user = {
        userId: decoded.userId,
        role: decoded.role,
        adminType: decoded.adminType,
        // Signed in without an OTP: limitedSession.js decides what it reaches.
        ...(decoded.limited ? { limited: true, loginSession: decoded.sid } : {})
    };

    const delegate = SESSION_SCOPED_MODELS[decoded.role];
    if (!delegate) return next();

    // A malformed id would otherwise reach the database as a query that cannot
    // match; reject it here as the bad token it is.
    if (!isId(decoded.userId)) return sendError(res, 401, 'Invalid or expired token');

    // One indexed lookup of two small fields. USER already paid for this to check
    // isActive; the version travels in the same query rather than a second round
    // trip, and the other two roles now share the same path.
    //
    // isActive is selected for every role even though only USER has the column
    // read below — restaurants and partners use `status`, which this check has
    // never consulted.
    delegate()
        .findUnique({
            where: { id: decoded.userId },
            select: {
                tokenVersion: true,
                deletedAt: true,
                ...(decoded.role === 'USER' ? { isActive: true, banReason: true } : {}),
                ...(decoded.role === 'RESTAURANT' || decoded.role === 'DELIVERY_PARTNER' ? { status: true } : {}),
            },
        })
        .then(async (doc) => {
            if (!doc) return sendError(res, 401, 'Account not found');
            // Checked before the version: a token issued before the delete may carry
            // no version at all, and must still stop working.
            if (doc.deletedAt) return sendError(res, 401, 'This account has been deleted');
            if (decoded.role === 'USER' && doc.isActive === false) {
                // The same message as the login screen, with the admin's reason,
                // so the app can show it rather than a bare "deactivated".
                const message = await blockedAccountMessage(doc.banReason);
                return res.status(401).json({
                    success: false,
                    message,
                    isBlocked: true,
                    banReason: doc.banReason || null,
                });
            }

            // A rejected (or switched-off) restaurant cannot sign in, so a session
            // it already had must stop working too. A restaurant back in
            // `pending` for a profile review keeps working, as at login.
            if (decoded.role === 'RESTAURANT' && doc.status === 'rejected') {
                return sendError(res, 401, RESTAURANT_REJECTED_MESSAGE);
            }

            if (
                decoded.role === 'DELIVERY_PARTNER' &&
                doc.status !== 'approved' &&
                !notApprovedRiderMayUse(req.originalUrl)
            ) {
                return sendError(res, 403, RIDER_NOT_APPROVED_MESSAGE);
            }

            // A token minted before the latest login belongs to a device that has
            // since been replaced.
            //
            // Tokens issued BEFORE this feature shipped carry no version at all.
            // Treating those as 0 would sign every existing user out the moment a
            // single new login bumped anyone; instead they are accepted until the
            // account next logs in, which is when the eviction genuinely applies.
            const stored = Number(doc.tokenVersion) || 0;
            const presented = decoded.tokenVersion;
            if (presented !== undefined && Number(presented) !== stored) {
                return sendError(
                    res,
                    401,
                    'You have been signed out because this account was used on another device'
                );
            }

            if (decoded.limited) return await limitedCustomerGate(req, res, next);
            return next();
        })
        .catch(() => sendError(res, 401, 'Authentication failed'));
};
export const optionalAuth = (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;

    if (!token) {
        return next();
    }

    try {
        const decoded = verifyAccessToken(token);
        // A login without an OTP gets what a visitor gets here.
        if (decoded.limited) return next();
        req.user = {
            userId: decoded.userId,
            role: decoded.role,
            adminType: decoded.adminType
        };
        next();
    } catch (error) {
        // Silently ignore invalid tokens in optional auth
        next();
    }
};
