import rateLimit from 'express-rate-limit';
import { config } from '../config/env.js';
import { RedisRateLimitStore } from './rateLimitStore.js';

const isDev = config.nodeEnv === 'development';

const resolveMax = (productionMax, devFloor) => {
    if (!config.rateLimitEnabled) return Number.MAX_SAFE_INTEGER;
    if (isDev) return Math.max(Number(productionMax) || 0, Number(devFloor) || 0);
    return Number(productionMax) || 0;
};

const normalizeIp = (ip) => String(ip || '').trim().replace(/^::ffff:/i, '');

const clientIp = (req) => {
    // Behind nginx: X-Forwarded-For (chain) then X-Real-IP; without these every
    // proxied request looks like 127.0.0.1 and shares one global bucket.
    const forwarded = normalizeIp(
        String(req.headers['x-forwarded-for'] || '').split(',')[0],
    );
    const realIp = normalizeIp(req.headers['x-real-ip']);
    const direct = normalizeIp(req.ip || req.socket?.remoteAddress);
    return forwarded || realIp || direct || 'unknown';
};

const requestPath = (req) => String(req.originalUrl || req.url || '').split('?')[0];

/**
 * SPA-friendly skips for the global limiter only.
 * Auth/upload routes keep their own stricter limiters.
 */
export const shouldSkipGlobalRateLimit = (req) => {
    if (req.method === 'OPTIONS') return true;

    const path = requestPath(req);

    // Session maintenance — must stay reachable (documented as exempt)
    if (/^\/api\/v1\/food\/auth\/(me|refresh-token|logout)(\/|$)/.test(path)) {
        return true;
    }
    if (/^\/api\/v1\/health/.test(path)) {
        return true;
    }

    // Cached public config/banners — high volume on every route, not abuse-prone
    if (req.method === 'GET' && /\/public(\/|$)/.test(path)) {
        return true;
    }

    // Zone detection — called on every GPS/location update
    if (req.method === 'GET' && /\/zones\/detect/.test(path)) {
        return true;
    }

    // Cached restaurant catalog reads (high volume on home/browse, server-side cache)
    if (req.method === 'GET' && /\/food\/restaurant\/restaurants/.test(path)) {
        return true;
    }

    // Dining browse listings
    if (req.method === 'GET' && /\/food\/dining\/(categories|restaurants)\/public/.test(path)) {
        return true;
    }

    // Search reads (unified search on every keystroke / page load)
    if (req.method === 'GET' && /\/food\/search\//.test(path)) {
        return true;
    }

    return false;
};

/** HTTP rate limits are keyed by IP (industry default for public/auth endpoints). */
export const ipRateLimitKey = (req) => `ip:${clientIp(req)}`;

/**
 * Optional per-user key for authenticated expensive routes (uploads, orders).
 * Falls back to IP when no user id is present.
 */
export const userOrIpRateLimitKey = (req) => {
    const userId =
        req.user?.userId ||
        req.user?.id ||
        req.user?._id ||
        null;
    if (userId) return `user:${String(userId)}`;
    return ipRateLimitKey(req);
};

const buildHandler = (defaultMessage, limiterId) => (req, res, _next, options) => {
    const resetTime = req.rateLimit?.resetTime;
    const retryAfterSeconds = Math.max(
        1,
        resetTime
            ? Math.ceil((resetTime.getTime() - Date.now()) / 1000)
            : Math.ceil((options.windowMs || 60000) / 1000),
    );

    res.setHeader('Retry-After', String(retryAfterSeconds));
    res.status(429).json({
        success: false,
        message: defaultMessage,
        retryAfterSeconds,
        limiter: limiterId,
    });
};

/** Create limiter at module load — express-rate-limit v7 forbids lazy init per request. */
const createLimiter = ({
    name,
    windowMs,
    max,
    message,
    keyGenerator,
    prefix,
    skip,
    skipSuccessfulRequests = false,
}) => {
    if (!config.rateLimitEnabled) {
        const passthrough = (_req, _res, next) => next();
        passthrough.resetKey = async () => {};
        return passthrough;
    }

    const limiter = rateLimit({
        windowMs,
        max,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator,
        handler: buildHandler(message, name),
        store: new RedisRateLimitStore({ prefix }),
        skipSuccessfulRequests,
        skip: skip || ((request) => request.method === 'OPTIONS'),
        validate: {
            creationStack: false,
            ip: false,
            trustProxy: false,
            xForwardedForHeader: false,
        },
    });

    const middleware = (req, res, next) => limiter(req, res, next);
    middleware.resetKey = async (key) => {
        if (limiter.store?.resetKey) {
            await limiter.store.resetKey(key);
        }
    };

    return middleware;
};

const apiWindowMs = config.rateLimitWindowMinutes * 60 * 1000;
const authWindowMs = config.authRateLimitWindowMinutes * 60 * 1000;
const uploadWindowMs = config.uploadRateLimitWindowMinutes * 60 * 1000;

/** Layer 1 — Global API protection (all /api routes). Key: IP */
export const apiRateLimiter = createLimiter({
    name: 'global-api',
    prefix: 'rl:api',
    windowMs: apiWindowMs,
    max: resolveMax(config.rateLimitMaxRequests, config.rateLimitDevMaxRequests),
    message: 'Too many requests, please try again later.',
    keyGenerator: ipRateLimitKey,
    skip: shouldSkipGlobalRateLimit,
});

/**
 * Layer 2 — Auth / OTP / login brute-force protection.
 *
 * Key: IP + phone (falls back to IP alone when no phone is in the body).
 *
 * Keying on IP alone put every user behind one NAT — an office, a college, or a
 * mobile carrier's CGNAT — into a single 30-request bucket shared across the
 * user, restaurant, delivery AND admin auth routes. One person testing logins
 * locked out everyone else on that IP, which is what produced
 * "Too many authentication attempts" for legitimate first-time callers.
 * Adding the phone keeps genuine brute-force protection (an attacker grinding
 * one account still hits the limit) while isolating unrelated users from each
 * other. The IP component is retained so an attacker cannot get a fresh bucket
 * per made-up phone number without also rotating IPs — and the coarser
 * per-IP-only ceiling below still backstops exactly that.
 */
const authPhone = (req) => {
    const raw = req.body?.phone ?? req.body?.mobile ?? req.body?.email ?? '';
    const normalized = String(raw).replace(/\D/g, '').slice(-10);
    return normalized || String(raw).trim().toLowerCase() || null;
};

export const authRateLimitKey = (req) => {
    const phone = authPhone(req);
    const base = ipRateLimitKey(req);
    return phone ? `${base}|id:${phone}` : base;
};

/**
 * For request-otp: every request costs a billable SMS, so successes must count
 * too — this path needs a spend ceiling, not just a failure ceiling.
 */
export const authRateLimiter = createLimiter({
    name: 'auth',
    prefix: 'rl:auth',
    windowMs: authWindowMs,
    max: resolveMax(config.authRateLimitMax, config.authRateLimitDevMax),
    message: 'Too many authentication attempts. Please try again later.',
    keyGenerator: authRateLimitKey,
});

/**
 * For verify-otp / password login: a SUCCESSFUL authentication is evidence the
 * caller is legitimate and should not consume brute-force budget. Only failed
 * attempts count, which is the only thing brute-force protection needs to
 * measure. Without this, a user who logs in and out normally was spending the
 * same quota as an attacker guessing codes.
 */
export const authVerifyRateLimiter = createLimiter({
    name: 'auth-verify',
    prefix: 'rl:authverify',
    windowMs: authWindowMs,
    max: resolveMax(config.authRateLimitMax, config.authRateLimitDevMax),
    message: 'Too many authentication attempts. Please try again later.',
    keyGenerator: authRateLimitKey,
    skipSuccessfulRequests: true,
});

/**
 * Layer 2b — coarse per-IP ceiling across ALL auth routes.
 *
 * Backstops the phone-scoped limiter above: without it, an attacker could cycle
 * phone numbers to get a fresh bucket each time. Set deliberately high so it
 * never fires for normal use — it only catches bulk enumeration from one host.
 */
export const authIpCeilingRateLimiter = createLimiter({
    name: 'auth-ip-ceiling',
    prefix: 'rl:authip',
    windowMs: authWindowMs,
    max: resolveMax(config.authIpCeilingMax, config.authIpCeilingDevMax),
    message: 'Too many authentication attempts from this network. Please try again later.',
    keyGenerator: ipRateLimitKey,
});

/** Layer 3 — Upload abuse protection. Key: user id when logged in, else IP */
export const uploadRateLimiter = createLimiter({
    name: 'upload',
    prefix: 'rl:upload',
    windowMs: uploadWindowMs,
    max: resolveMax(config.uploadRateLimitMax, config.uploadRateLimitDevMax),
    message: 'Too many upload requests, please try again later.',
    keyGenerator: userOrIpRateLimitKey,
});

/**
 * Funnel events (POST /food/events). Public, so keyed by IP. The apps send a
 * batch every few seconds at most; 120 batches a minute leaves room for a
 * shared NAT while stopping anyone flooding the table.
 */
export const funnelEventsRateLimiter = createLimiter({
    name: 'funnel-events',
    prefix: 'rl:events',
    windowMs: 60 * 1000,
    max: resolveMax(120, 600),
    message: 'Too many events, please slow down.',
    keyGenerator: ipRateLimitKey,
});

export const getRateLimitSummary = () => ({
    enabled: config.rateLimitEnabled,
    environment: config.nodeEnv,
    storage: config.redisEnabled ? 'redis-with-memory-fallback' : 'memory-per-process',
    keyStrategy: {
        globalApi: 'per IP',
        auth: 'per IP + phone (failed attempts only; successes are not counted)',
        authIpCeiling: 'per IP across all auth routes (enumeration backstop)',
        upload: 'per user id (if authenticated) else per IP',
        otpRequest: 'per phone in MongoDB (business layer)',
        otpVerify: 'per phone attempts in MongoDB',
    },
    limits: {
        globalApi: {
            windowMinutes: config.rateLimitWindowMinutes,
            maxProduction: config.rateLimitMaxRequests,
            maxDevelopment: resolveMax(config.rateLimitMaxRequests, config.rateLimitDevMaxRequests),
        },
        auth: {
            windowMinutes: config.authRateLimitWindowMinutes,
            maxProduction: config.authRateLimitMax,
            maxDevelopment: resolveMax(config.authRateLimitMax, config.authRateLimitDevMax),
        },
        authIpCeiling: {
            windowMinutes: config.authRateLimitWindowMinutes,
            maxProduction: config.authIpCeilingMax,
            maxDevelopment: resolveMax(config.authIpCeilingMax, config.authIpCeilingDevMax),
        },
        upload: {
            windowMinutes: config.uploadRateLimitWindowMinutes,
            maxProduction: config.uploadRateLimitMax,
            maxDevelopment: resolveMax(config.uploadRateLimitMax, config.uploadRateLimitDevMax),
        },
        otp: {
            maxRequestsPerPhone: config.otpRateLimit,
            windowSeconds: config.otpRateWindow,
            windowType: 'fixed, anchored on windowStartedAt',
            maxVerifyAttempts: config.otpMaxAttempts,
        },
    },
    protectedRoutes: {
        global: 'ALL /api/* (except skipped public GETs and auth session routes)',
        globalSkipped: [
            'GET */public/*',
            'GET */zones/detect',
            'GET /api/v1/food/restaurant/restaurants/*',
            'GET /api/v1/food/dining/*/public',
            'GET /api/v1/food/search/*',
            'GET /api/v1/food/auth/me',
            'POST /api/v1/food/auth/refresh-token',
            'POST /api/v1/food/auth/logout',
            'GET /api/v1/health/*',
        ],
        auth: [
            'POST /api/v1/food/auth/user/request-otp',
            'POST /api/v1/food/auth/user/verify-otp',
            'POST /api/v1/food/auth/restaurant/request-otp',
            'POST /api/v1/food/auth/restaurant/verify-otp',
            'POST /api/v1/food/auth/delivery/request-otp',
            'POST /api/v1/food/auth/delivery/verify-otp',
            'POST /api/v1/food/auth/admin/login',
            'POST /api/v1/food/auth/admin/forgot-password/request-otp',
            'POST /api/v1/food/auth/admin/forgot-password/reset',
        ],
        upload: ['POST /api/v1/uploads/image'],
        notRateLimited: [
            'GET /health',
            'GET /ready',
            'POST /api/v1/food/auth/refresh-token',
            'POST /api/v1/food/auth/logout',
            'GET /api/v1/food/auth/me',
        ],
    },
});

/**
 * Menu photo scans (admin and restaurant). Each one is a paid Google Gemini
 * call, so a stuck button or a script cannot run up the bill. A menu is read a page
 * or two per call (a 40-page PDF is 20), so 120 an hour per signed-in user.
 */
export const menuScanRateLimiter = createLimiter({
    name: 'menu-scan',
    prefix: 'rl:menu-scan',
    windowMs: 60 * 60 * 1000,
    max: 120,
    message: 'Too many menu scans in the last hour. Please try again later.',
    keyGenerator: userOrIpRateLimitKey,
});

/**
 * Dish photo searches: paid too (Serper and Gemini). Each call is up to four
 * dishes, so this is about 800 dishes an hour per admin.
 */
export const dishPhotoRateLimiter = createLimiter({
    name: 'dish-photos',
    prefix: 'rl:dish-photos',
    windowMs: 60 * 60 * 1000,
    max: 200,
    message: 'Too many photo searches in the last hour. Please try again later.',
    keyGenerator: userOrIpRateLimitKey,
});
