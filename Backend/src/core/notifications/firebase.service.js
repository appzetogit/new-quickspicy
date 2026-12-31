import crypto from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { prisma } from '../../config/prisma.js';
import { config } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { isMobilePlatform, normalizePlatform } from '../../utils/platform.js';

const FIREBASE_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SEND_URL = (projectId) =>
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
/**
 * Owner type -> the table holding its token lists.
 *
 * Table names, not Prisma delegates, because the token updates are raw: array
 * append/remove has no Prisma Client equivalent that is atomic. Every name here
 * is a literal from this map and never from a caller, so interpolating it into
 * SQL is safe.
 */
const OWNER_TABLES = {
    USER: 'food_users',
    RESTAURANT: 'food_restaurants',
    DELIVERY_PARTNER: 'food_delivery_partners',
    ADMIN: 'food_admins'
};
const OWNER_TOKEN_FIELDS = {
    web: 'fcmTokens',
    mobile: 'fcmTokenMobile'
};
/** Keep a few recent devices, not long stale histories that cause duplicate pushes. */
const MAX_TOKENS_PER_PLATFORM = 3;
/**
 * A restaurant is signed in on several phones at once (the counter, the
 * kitchen, the owner), and every one of them must ring for a new order. Matches
 * MAX_RESTAURANT_DEVICES in auth.service.js.
 */
const MAX_RESTAURANT_TOKENS = 5;

/** How many device tokens an owner keeps per platform. */
const tokenCapFor = (ownerType) =>
    String(ownerType || '').toUpperCase() === 'RESTAURANT' ? MAX_RESTAURANT_TOKENS : MAX_TOKENS_PER_PLATFORM;

/**
 * Android notification channels. These MUST match channels the receiving app
 * actually creates: Android silently ignores an unknown channel_id and falls back
 * to FCM's auto-created "Miscellaneous" channel at IMPORTANCE_DEFAULT — no heads-up,
 * no sound, no full-screen intent. That failure is indistinguishable from the push
 * never arriving, which is why these defaults are taken from the apps' own source
 * rather than from what anyone assumed the ids were.
 *
 * Delivery app (Flutter_delivery, lib/core/services/fcm_service.dart):
 *   'incoming_orders_channel' — Importance.max, full-screen incoming order alerts
 *   'orders_channel'          — Importance.max, order status updates
 *   It does NOT define 'high_importance_channel' anywhere, and has no
 *   default_notification_channel_id in its manifest.
 *
 * User app (flutter-food-user-application, lib/src/platform/notifications/push_service.dart):
 *   'high_importance_channel' — Importance.max, and the manifest's
 *   com.google.firebase.messaging.default_notification_channel_id.
 *
 * Both overridable, so a client-side rename is an env change rather than a deploy.
 */
/**
 * How long an undelivered new-order push stays valid.
 *
 * Slightly above the 45s driver acceptance window so an offer in flight is not
 * dropped a moment early, but far short of FCM's four-week default.
 */
const NEW_ORDER_TTL_SECONDS = Number(process.env.FCM_NEW_ORDER_TTL_SECONDS) || 60;

const NEW_ORDER_CHANNEL_ID = process.env.FCM_NEW_ORDER_CHANNEL_ID || 'incoming_orders_channel';
const DEFAULT_CHANNEL_ID = process.env.FCM_DEFAULT_CHANNEL_ID || 'high_importance_channel';

let cachedAccessToken = null;
let cachedAccessTokenExpiryMs = 0;
let cachedServiceAccount = null;

/**
 * The service account pasted on the admin Firebase page (platform setting
 * "firebase", field serviceAccountCredential), used when the server has none
 * in its environment. Reloaded at most once a minute, and straight away after
 * the page is saved (resetFirebaseCredentialCache).
 */
const adminAccount = { value: null, loadedAt: 0 };

export const loadAdminServiceAccount = async ({ force = false } = {}) => {
    if (!force && Date.now() - adminAccount.loadedAt < 60_000) return adminAccount.value;
    adminAccount.loadedAt = Date.now();
    try {
        const row = await prisma.foodPlatformSetting.findUnique({ where: { key: 'firebase' } });
        const raw = row?.value?.serviceAccountCredential;
        const parsed = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw && typeof raw === 'object' ? raw : null;
        adminAccount.value = parsed?.client_email && parsed?.private_key ? parsed : null;
    } catch (error) {
        logger.warn(`Firebase credential on the admin page could not be read: ${error?.message || error}`);
        adminAccount.value = null;
    }
    return adminAccount.value;
};

/** Forget every cached credential, so the next send uses what was just saved. */
export const resetFirebaseCredentialCache = () => {
    cachedServiceAccount = null;
    cachedAccessToken = null;
    cachedAccessTokenExpiryMs = 0;
    adminAccount.loadedAt = 0;
};

const sanitizeString = (value) => String(value ?? '').trim();
export const normalizeNotificationText = (value) => {
    const raw = sanitizeString(value);
    if (!raw) return '';

    const repaired = (() => {
        // Typical mojibake markers when UTF-8 is decoded as latin1/cp1252.
        if (!/[ðÃÂâ]/.test(raw)) return raw;
        // Real Unicode (an emoji, Telugu) next to such a letter is not damage.
        if (/[^\u0000-\u00FF]/.test(raw)) return raw;
        try {
            const decoded = Buffer.from(raw, 'latin1').toString('utf8');
            return decoded && !decoded.includes('�') ? decoded : raw;
        } catch {
            return raw;
        }
    })();

    return repaired
        // Remove leading module prefix if any sender still adds it.
        .replace(/^\s*(?:\p{Extended_Pictographic}\s*)?\[(user|shop|restaurant|delivery|admin|rider)\]\s*/iu, '')
        // Remove replacement-char mojibake tails like "�x}0".
        .replace(/�[A-Za-z0-9{}[\]\\/_.:-]*/g, ' ')
        // Remove remaining control chars and collapse spaces.
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        // Half of a split emoji cannot be sent as UTF-8. Whole emojis, Telugu
        // and ₹ stay: phones show them.
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
};

const toBase64Url = (input) =>
    Buffer.from(JSON.stringify(input))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

const normalizePrivateKey = (key) => String(key || '').replace(/\\n/g, '\n').trim();

const getServiceAccountFromEnv = () => {
    if (cachedServiceAccount) return cachedServiceAccount;

    const rawJson = sanitizeString(config.firebaseServiceAccount || process.env.FIREBASE_SERVICE_ACCOUNT);
    if (rawJson) {
        cachedServiceAccount = JSON.parse(rawJson);
        return cachedServiceAccount;
    }

    const pathValue = sanitizeString(config.firebaseServiceAccountPath || process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    if (pathValue) {
        const filePath = resolve(process.cwd(), pathValue);
        if (existsSync(filePath)) {
            cachedServiceAccount = JSON.parse(readFileSync(filePath, 'utf8'));
            return cachedServiceAccount;
        }
    }

    // Not cached with the env one: an admin can replace it from the panel.
    if (adminAccount.value) return adminAccount.value;

    throw new Error('Firebase service account is not configured. Paste it on the admin Firebase page, or set FIREBASE_SERVICE_ACCOUNT / FIREBASE_SERVICE_ACCOUNT_PATH.');
};

/**
 * The project to send from.
 *
 * The service account is authoritative, because it is what mints the access
 * token: the send url names a project and the bearer token proves membership
 * of one, and if those disagree every send 403s. FIREBASE_PROJECT_ID used to
 * win here, which made a half-finished project swap -- new key, stale env var,
 * or the reverse -- look like configured-and-healthy while nothing could be
 * delivered. It is now only a cross-check, and disagreeing with the key is a
 * configuration error rather than something to paper over.
 *
 * Note config.firebaseProjectId falls back to VITE_FIREBASE_PROJECT_ID, which
 * is the web frontend's project and has no business steering server sends.
 * That is another reason not to let it decide.
 */
export const getFirebaseProjectId = () => {
    const account = getServiceAccountFromEnv();
    const fromAccount = sanitizeString(account.project_id);
    const declared = sanitizeString(config.firebaseProjectId) || sanitizeString(process.env.FIREBASE_PROJECT_ID);

    if (!fromAccount) {
        if (!declared) throw new Error('Firebase project ID is not configured.');
        return declared;
    }
    if (declared && declared !== fromAccount) {
        throw new Error(
            `Firebase config mismatch: FIREBASE_PROJECT_ID is "${declared}" but the service account belongs to `
            + `"${fromAccount}". Point both at the same project -- the apps register against the project in `
            + `google-services.json, and a send from any other project is rejected for every device.`,
        );
    }
    return fromAccount;
};

const getFirebaseAccessToken = async () => {
    const now = Date.now();
    if (cachedAccessToken && cachedAccessTokenExpiryMs - now > 60_000) {
        return cachedAccessToken;
    }

    const account = getServiceAccountFromEnv();
    const privateKey = normalizePrivateKey(account.private_key);
    if (!account.client_email || !privateKey) {
        throw new Error('Firebase service account is missing client_email or private_key.');
    }

    const iat = Math.floor(now / 1000);
    const exp = iat + 3600;
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
        iss: account.client_email,
        scope: FIREBASE_MESSAGING_SCOPE,
        aud: OAUTH_TOKEN_URL,
        iat,
        exp
    };

    const jwtUnsigned = `${toBase64Url(header)}.${toBase64Url(payload)}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(jwtUnsigned);
    signer.end();
    const signature = signer.sign(privateKey, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const assertion = `${jwtUnsigned}.${signature}`;

    const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion
    });

    const response = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
    });

    if (!response.ok) {
        const text = await response.text();
        throw new Error(`Firebase OAuth token exchange failed (${response.status}): ${text}`);
    }

    const json = await response.json();
    cachedAccessToken = json.access_token;
    cachedAccessTokenExpiryMs = now + ((Number(json.expires_in) || 3600) * 1000);
    return cachedAccessToken;
};

const normalizeDataMap = (data = {}) => {
    const result = {};
    for (const [key, value] of Object.entries(data || {})) {
        if (value === undefined || value === null) continue;
        result[String(key)] = String(value);
    }
    return result;
};

const buildMessagePayload = (payload = {}, token) => {
    const notification = {
        title: normalizeNotificationText(payload.title || payload.notification?.title || 'New notification'),
        body: normalizeNotificationText(payload.body || payload.notification?.body || '')
    };
    const data = normalizeDataMap(payload.data || {});
    if (data.title) data.title = normalizeNotificationText(data.title);
    if (data.body) data.body = normalizeNotificationText(data.body);
    const image =
        sanitizeString(payload.icon || payload.notification?.image || payload.notification?.icon || data.image || data.imageUrl);

    // If payload.dataOnly is true, we omit the 'notification' block.
    // This prevents FCM from auto-displaying while allowing app code to show a 'Local Notification'.
    const message = { token };

    if (!payload.dataOnly) {
        message.notification = notification;
        if (image) {
            message.notification.image = image;
        }
    }

    if (Object.keys(data).length > 0) {
        message.data = data;
    }

    // See NEW_ORDER_CHANNEL_ID / DEFAULT_CHANNEL_ID above for why these ids matter.
    const isNewOrderAlert = data.type === 'new_order';
    const isDataOnlyPush = Boolean(payload.dataOnly);

    message.android = {
        priority: 'high'
    };

    // A new-order offer is only valid for the acceptance window. Without a TTL, FCM
    // stores an undelivered message for up to four weeks and hands it over whenever
    // the device next comes online — so a rider could be woken by a full-screen alert
    // for an order that expired, or was taken by someone else, long ago. Expire the
    // message instead of relying on the app to notice the deadline has passed.
    if (isNewOrderAlert) {
        message.android.ttl = NEW_ORDER_TTL_SECONDS + 's';
    }
    if (!isDataOnlyPush) {
        message.android.notification = {
            channel_id: sanitizeString(payload.androidChannelId) ||
                (isNewOrderAlert ? NEW_ORDER_CHANNEL_ID : DEFAULT_CHANNEL_ID),
            default_vibrate_timings: true,
            default_light_settings: true,
            // No click_action: a tap then opens the app's launch screen. The old
            // Flutter value (FLUTTER_NOTIFICATION_CLICK) matched nothing in the
            // customer app, so tapping a notification did nothing there.
            // A tag makes the OS-rendered copy addressable: the app can cancel
            // exactly this notification (cancel(0, tag)) once its own richer
            // alert is on screen, so hybrid pushes don't double-notify on
            // devices where the app's background handler actually runs.
            ...(sanitizeString(payload.androidTag)
                ? { tag: sanitizeString(payload.androidTag) }
                : {}),
            ...(isNewOrderAlert ? { sound: 'tujh_bin' } : {})
        };
    }

    // Background/terminated delivery on iOS: silent (content-available) pushes must use
    // priority 5 + push-type background or Apple throttles/drops them. Alert pushes get
    // priority 10, and new-order alerts add a custom sound plus time-sensitive so they
    // cut through Focus and the lock screen the way Android does.
    message.apns = {
        headers: {
            'apns-priority': isDataOnlyPush ? '5' : '10',
            'apns-push-type': isDataOnlyPush ? 'background' : 'alert',
            // Same reasoning as android.ttl above; APNs takes an absolute epoch.
            ...(isNewOrderAlert
                ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + NEW_ORDER_TTL_SECONDS) }
                : {})
        },
        payload: {
            aps: isDataOnlyPush
                ? { 'content-available': 1 }
                : {
                      sound: isNewOrderAlert ? 'tujh_bin.caf' : 'default',
                      'content-available': 1,
                      ...(isNewOrderAlert ? { 'interruption-level': 'time-sensitive' } : {})
                  }
        }
    };

    // The picture in the tray on iOS: FCM attaches it through the app's
    // notification service extension, which only runs for mutable content.
    if (image && !isDataOnlyPush) {
        message.apns.payload.aps['mutable-content'] = 1;
        message.apns.fcm_options = { image };
    }

    message.webpush = {
        headers: {
            Urgency: 'high'
        },
        notification: {
            title: notification.title,
            body: notification.body,
            icon: image || payload.icon || '/favicon.ico'
        }
    };

    return message;
};

const parseFirebaseError = async (response) => {
    try {
        return await response.json();
    } catch {
        try {
            const text = await response.text();
            return { error: { message: text } };
        } catch {
            return { error: { message: 'Unknown Firebase error' } };
        }
    }
};

/**
 * Is this token genuinely dead, or is the server misconfigured?
 *
 * Only UNREGISTERED and 404 NOT_FOUND mean the device is gone. A token minted
 * by a different project comes back as SENDER_ID_MISMATCH ("SenderId
 * mismatch", messaging/mismatched-credential) and is never pruned: it is not
 * dead, it is either on an app build pointed at another project or the server
 * key is wrong, and deleting it cannot be undone from here -- only the device
 * can mint another. INVALID_ARGUMENT is left alone for the same reason; it also
 * covers malformed payloads, which say nothing about the token.
 */
const isSenderMismatch = (message) =>
    message.includes('SENDERID MISMATCH')
    || message.includes('MISMATCHED-CREDENTIAL')
    || message.includes('MISMATCHED CREDENTIAL')
    || (message.includes('INVALID_ARGUMENT') && message.includes('SENDER'));

export const shouldRemoveTokenFromError = (errorJson, response) => {
    const status = response?.status;
    const message = String(errorJson?.error?.message || '').toUpperCase();
    if (isSenderMismatch(message)) return false;
    return status === 404 || message.includes('UNREGISTERED');
};

/** Transient FCM failures worth a retry. Anything else is permanent. */
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_SEND_ATTEMPTS = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getOwnerTable = (ownerType) => OWNER_TABLES[String(ownerType || '').toUpperCase()] || null;

const getTokenFieldForPlatform = (platform) => OWNER_TOKEN_FIELDS[isMobilePlatform(platform) ? 'mobile' : 'web'];

const normalizeTokenList = (tokens = [], cap = MAX_TOKENS_PER_PLATFORM) => {
    const normalized = [...new Set((Array.isArray(tokens) ? tokens : [tokens]).map(sanitizeString).filter(Boolean))];
    return normalized.slice(-cap);
};

const readTokensFromDoc = (doc, platform, cap = MAX_TOKENS_PER_PLATFORM) => {
    if (!doc) return [];
    if (platform) {
        return normalizeTokenList(doc[getTokenFieldForPlatform(platform)] || [], cap);
    }
    // Keep per-platform caps, then unique across both buckets.
    return [
        ...new Set([
            ...normalizeTokenList(doc.fcmTokens || [], cap),
            ...normalizeTokenList(doc.fcmTokenMobile || [], cap)
        ])
    ];
};

/**
 * One FCM token must belong to at most one owner / platform bucket.
 * Prevents duplicate pushes when the same install was saved under multiple accounts or both web+mobile.
 */
export const detachFirebaseDeviceTokenEverywhere = async (token) => {
    const normalizedToken = sanitizeString(token);
    if (!normalizedToken) return { success: false };

    // One statement per table rather than per table-and-column: array_remove on a
    // list that does not contain the token is a no-op, so there is nothing to
    // pre-filter on.
    //
    // `@>` rather than `= ANY(...)`: the two ask the same question, but only
    // containment can use a GIN index. This runs on every app launch, so as
    // `= ANY` it was a sequential scan of all four owner tables each time.
    // The indexes are in prisma/constraints.sql.
    await Promise.all(
        Object.values(OWNER_TABLES).map((table) =>
            prisma.$executeRawUnsafe(
                `UPDATE "${table}"
                    SET "fcmTokens"      = array_remove(COALESCE("fcmTokens", '{}'), $1),
                        "fcmTokenMobile" = array_remove(COALESCE("fcmTokenMobile", '{}'), $1)
                  WHERE "fcmTokens" @> ARRAY[$1] OR "fcmTokenMobile" @> ARRAY[$1]`,
                normalizedToken,
            ),
        ),
    );
    return { success: true };
};

export const listOwnerTokens = async ({ ownerType, ownerId, platform }) => {
    if (!ownerType || !ownerId) return [];
    const table = getOwnerTable(ownerType);
    if (!table) return [];
    const [doc] = await prisma.$queryRawUnsafe(
        `SELECT "fcmTokens", "fcmTokenMobile" FROM "${table}" WHERE "id" = $1`,
        String(ownerId),
    );
    return readTokensFromDoc(doc, platform, tokenCapFor(ownerType));
};

export const upsertFirebaseDeviceToken = async ({ ownerType, ownerId, token, platform = 'web' }) => {
    const normalizedToken = sanitizeString(token);
    const normalizedPlatform = normalizePlatform(platform);

    if (!ownerType || !ownerId || !normalizedToken) {
        logger.error('FCM upsert - Missing required fields');
        throw new Error('ownerType, ownerId, and token are required.');
    }

    const table = getOwnerTable(ownerType);
    if (!table) {
        logger.error(`FCM upsert - Unsupported owner type: ${ownerType}`);
        throw new Error(`Unsupported owner type: ${ownerType}`);
    }

    // Detach first so this token cannot live on another user or the wrong platform list.
    await detachFirebaseDeviceTokenEverywhere(normalizedToken);

    const field = getTokenFieldForPlatform(normalizedPlatform);
    const otherField = field === OWNER_TOKEN_FIELDS.web ? OWNER_TOKEN_FIELDS.mobile : OWNER_TOKEN_FIELDS.web;

    // Atomic, NOT load-modify-save.
    //
    // This used to findById, mutate the arrays, and save(). Mongoose stamps a
    // version on documents with arrays, and save() fails with a VersionError
    // when anything else touched them in between — which happens constantly
    // here: detachFirebaseDeviceTokenEverywhere above rewrites those very
    // arrays, and a client retrying its registration fires several saves within
    // a second. The endpoint then returned 500 and the device never registered,
    // so pushes stopped for that account entirely.
    //
    // array_append_capped / array_remove are evaluated by the database against
    // whatever the row currently holds, so concurrent writers cannot invalidate
    // each other. The cap is applied in the same expression, so the oldest device
    // is evicted rather than the list growing without bound.
    const result = await prisma.$executeRawUnsafe(
        `UPDATE "${table}"
            SET "${field}"      = array_append_capped("${field}", $1, ${tokenCapFor(ownerType)}),
                -- Never keep the same token in both buckets on this row.
                "${otherField}" = array_remove(COALESCE("${otherField}", '{}'), $1),
                "updatedAt"     = now()
          WHERE "id" = $2`,
        normalizedToken,
        String(ownerId),
    );

    if (!result) {
        logger.error(`FCM upsert - Owner profile not found for id ${ownerId}`);
        throw new Error('Owner profile not found.');
    }

    return { success: true };
};

/**
 * Makes [token] the owner's ONLY device token, dropping every token it had before.
 *
 * For roles whose sessions are single-device (see SESSION_SCOPED_MODELS in
 * auth.middleware), logging in elsewhere already evicts the previous session's JWT.
 * Its push token used to survive that, so the signed-out phone kept receiving
 * pushes for the account: a rider's old handset went on raising full-screen order
 * alerts it could no longer accept, and a restaurant's old device kept getting new
 * order notifications. Killing the session and leaving its notifications alive is
 * half a logout.
 *
 * upsertFirebaseDeviceToken alone does not cover this. It detaches the token from
 * OTHER owners — which is the same-device-new-account case — but appends to the
 * current owner's list, which is exactly the list that needs emptying here.
 *
 * Only ever called with a real replacement token in hand. Clearing the list when
 * login could not supply one would leave the device that just signed in unable to
 * receive anything at all.
 */
export const replaceFirebaseDeviceToken = async ({ ownerType, ownerId, token, platform = 'mobile' }) => {
    const normalizedToken = sanitizeString(token);
    if (!ownerType || !ownerId || !normalizedToken) {
        throw new Error('ownerType, ownerId, and token are required.');
    }

    const table = getOwnerTable(ownerType);
    if (!table) throw new Error(`Unsupported owner type: ${ownerType}`);

    await prisma.$executeRawUnsafe(
        `UPDATE "${table}" SET "fcmTokens" = '{}', "fcmTokenMobile" = '{}', "updatedAt" = now() WHERE "id" = $1`,
        String(ownerId),
    );

    return upsertFirebaseDeviceToken({ ownerType, ownerId, token: normalizedToken, platform });
};

export const removeFirebaseDeviceToken = async ({ ownerType, ownerId, token }) => {
    const normalizedToken = sanitizeString(token);
    if (!ownerType || !ownerId) {
        throw new Error('ownerType and ownerId are required.');
    }

    // Logout without a token used to throw here. The delivery and restaurant apps
    // call this on logout with no body, so every logout raised a 500 that the app
    // swallowed ("logging out locally regardless") and the token stayed attached --
    // the rider signed out and kept getting new-order alerts.
    //
    // No token means "this authenticated owner is signing out": clear the whole
    // list. Scoped by ownerId, so it can only ever affect the caller's own account.
    if (!normalizedToken) {
        const table = getOwnerTable(ownerType);
        if (!table) throw new Error(`Unsupported owner type: ${ownerType}`);
        await prisma.$executeRawUnsafe(
            `UPDATE "${table}" SET "fcmTokens" = '{}', "fcmTokenMobile" = '{}', "updatedAt" = now() WHERE "id" = $1`,
            String(ownerId),
        );
        return { success: true, cleared: 'all' };
    }

    // Token identity is global: scrub every owner/platform so leftovers cannot cause duplicate pushes.
    await detachFirebaseDeviceTokenEverywhere(normalizedToken);
    return { success: true };
};

/**
 * Send one FCM message, retrying transient failures (network throw, 429/5xx) with
 * exponential backoff: immediate, +300ms, +600ms. Permanent failures (unregistered token,
 * invalid argument) return straight away with remove:true so the caller prunes the token —
 * retrying those only delays cleanup.
 */
const sendMessageWithRetry = async (message, { projectId, accessToken }) => {
    let lastError;
    for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
        try {
            const response = await fetch(FCM_SEND_URL(projectId), {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ message })
            });

            if (response.ok) {
                return { ok: true, response: await response.json() };
            }

            const errorJson = await parseFirebaseError(response);

            // A mismatch is not a per-device problem: it fails identically for
            // every token and no retry or reinstall changes it. Say so once,
            // loudly, because the callers below deliberately swallow failures
            // and this is the one that means the server is misconfigured.
            if (isSenderMismatch(String(errorJson?.error?.message || '').toUpperCase())) {
                logger.error(
                    `FCM rejected a token minted by another Firebase project while sending from "${projectId}". `
                    + 'Either this device runs an app build configured for a different project, or the server key '
                    + 'is for the wrong one -- if every token fails this way, it is the key. The apps and the '
                    + 'service account must share a project (see google-services.json / GoogleService-Info.plist).',
                );
            }

            const remove = shouldRemoveTokenFromError(errorJson, response);
            const retryable = !remove && RETRYABLE_HTTP_STATUSES.has(response.status);
            if (retryable && attempt < MAX_SEND_ATTEMPTS) {
                await sleep(300 * 2 ** (attempt - 1));
                continue;
            }
            return {
                ok: false,
                remove,
                error: errorJson?.error?.message || `FCM send failed (${response.status})`
            };
        } catch (error) {
            lastError = error;
            if (attempt < MAX_SEND_ATTEMPTS) {
                await sleep(300 * 2 ** (attempt - 1));
                continue;
            }
        }
    }
    return { ok: false, remove: false, error: lastError?.message || String(lastError) };
};

export const sendPushNotification = async (tokens, payload = {}) => {
    await loadAdminServiceAccount();
    const projectId = getFirebaseProjectId();
    const accessToken = await getFirebaseAccessToken();
    // De-duplicated only: the owner's own cap was applied when its tokens were
    // read, and capping again here would silence a restaurant's 4th and 5th phone.
    const uniqueTokens = normalizeTokenList(tokens, Number.MAX_SAFE_INTEGER);

    if (uniqueTokens.length === 0) {
        return { successCount: 0, failureCount: 0, results: [] };
    }

    const results = await Promise.all(
        uniqueTokens.map(async (token) => {
            const message = buildMessagePayload(payload, token);
            const result = await sendMessageWithRetry(message, { projectId, accessToken });
            return { token, ...result };
        })
    );

    const successCount = results.filter((result) => result.ok).length;
    const failureCount = results.length - successCount;
    return { successCount, failureCount, results };
};

export const sendNotificationToOwner = async ({ ownerType, ownerId, payload, platform } = {}) => {
    // Clone payload to avoid side-effects across batched sends.
    const enrichedPayload = { ...payload };

    const tokens = await listOwnerTokens({ ownerType, ownerId, platform });
    if (!tokens.length) {
        return { successCount: 0, failureCount: 0, results: [] };
    }
    try {
        const response = await sendPushNotification(tokens, enrichedPayload);
        const invalidTokens = (response.results || [])

            .filter((item) => !item.ok && item.remove)
            .map((item) => item.token)
            .filter(Boolean);
        if (invalidTokens.length > 0) {
            const table = getOwnerTable(ownerType);
            if (table) {
                const fieldNames = platform
                    ? [getTokenFieldForPlatform(platform)]
                    : [OWNER_TOKEN_FIELDS.web, OWNER_TOKEN_FIELDS.mobile];
                // Set difference in the database rather than load-mutate-save:
                // FCM rejects tokens on a live send, so a concurrent registration
                // for the same owner is entirely likely and must not be clobbered.
                const sets = fieldNames
                    .map((field, i) => `"${field}" = array(SELECT unnest(COALESCE("${field}", '{}')) EXCEPT SELECT unnest($${i + 2}::text[]))`)
                    .join(', ');
                await prisma.$executeRawUnsafe(
                    `UPDATE "${table}" SET ${sets}, "updatedAt" = now() WHERE "id" = $1`,
                    String(ownerId),
                    ...fieldNames.map(() => invalidTokens),
                );
            }
        }
        // Name the failures. Without this the line read "Success=0, Failure=3"
        // for weeks and looked like a delivery problem, when FCM had been
        // answering "SenderId mismatch" on every single token all along.
        const reasons = [...new Set((response.results || []).filter((r) => !r.ok).map((r) => r.error).filter(Boolean))];
        logger.info(
            `FCM push sent to ${ownerType}:${ownerId} (${platform || 'all'}). Success=${response.successCount}, Failure=${response.failureCount}`
            + (reasons.length ? ` [${reasons.join('; ')}]` : '')
        );
        return response;
    } catch (error) {
        logger.warn(`FCM push failed for ${ownerType}:${ownerId}: ${error.message}`);
        return { successCount: 0, failureCount: tokens.length, error: error.message };
    }
};

export const sendNotificationToOwners = async (targets = [], payload = {}) => {
    // 🔍 Tip #6: Deduplicate targets by ownerType:ownerId before sending
    // This prevents duplicate notifications if the same person is listed twice (e.g. as USER and partner)
    const uniqueTargets = Array.isArray(targets) 
        ? [...new Map(targets.filter(t => t?.ownerType && t?.ownerId).map(t => [`${t.ownerType}:${t.ownerId}`, t])).values()]
        : [];

    const results = [];
    for (const target of uniqueTargets) {
        results.push(
            await sendNotificationToOwner({
                ownerType: target.ownerType,
                ownerId: target.ownerId,
                platform: target.platform,
                payload
            })
        );
    }
    return results;
};

/**
 * The targets that have at least one device to push to. Most customers have
 * none, and asking the database about each of them separately is what made a
 * broadcast to everyone take minutes.
 */
export const filterOwnersWithDevices = async (targets = []) => {
    const idsByType = new Map();
    for (const { ownerType, ownerId } of targets) {
        if (!getOwnerTable(ownerType) || !ownerId) continue;
        if (!idsByType.has(ownerType)) idsByType.set(ownerType, []);
        idsByType.get(ownerType).push(String(ownerId));
    }
    const reachable = new Set();
    for (const [ownerType, ids] of idsByType) {
        const rows = await prisma.$queryRawUnsafe(
            `SELECT "id" FROM "${getOwnerTable(ownerType)}" WHERE "id" = ANY($1::text[])
             AND (cardinality("fcmTokens") > 0 OR cardinality("fcmTokenMobile") > 0)`,
            ids,
        );
        for (const row of rows) reachable.add(`${ownerType}:${row.id}`);
    }
    return targets.filter((t) => reachable.has(`${t.ownerType}:${t.ownerId}`));
};

/** How many people a broadcast is pushed to at the same time. */
const BROADCAST_PUSH_CONCURRENCY = 10;

/** Push one broadcast to a large audience. Never throws: it runs after the admin has had the answer. */
export const pushBroadcastSafely = async (targets = [], payload = {}) => {
    const summary = { reachable: 0, sent: 0, failed: 0 };
    try {
        const queue = await filterOwnersWithDevices(targets);
        summary.reachable = queue.length;
        let next = 0;
        const worker = async () => {
            while (next < queue.length) {
                const { ownerType, ownerId } = queue[next];
                next += 1;
                try {
                    const result = await sendNotificationToOwner({ ownerType, ownerId, payload });
                    summary.sent += result.successCount;
                    summary.failed += result.failureCount;
                } catch (error) {
                    summary.failed += 1;
                    logger.warn(`Broadcast push failed for ${ownerType}:${ownerId}: ${error.message}`);
                }
            }
        };
        await Promise.all(Array.from({ length: BROADCAST_PUSH_CONCURRENCY }, worker));
        logger.info(
            `Broadcast push finished. Audience=${targets.length}, with a device=${summary.reachable}, `
            + `Success=${summary.sent}, Failure=${summary.failed}`,
        );
    } catch (error) {
        logger.warn(`Broadcast push failed: ${error.message}`);
    }
    return summary;
};

/**
 * The admin page an alert opens, by data.type / data.subType, for callers that
 * did not set data.link themselves. The tray tap and the panel toast use it.
 */
const ADMIN_LINKS = {
    'new_registration:restaurant': '/admin/food/restaurants/joining-request',
    'approval_request:addon': '/admin/food/addons',
    'approval_request:category': '/admin/food/categories',
    'approval_request:food': '/admin/food/food-approval',
    'approval_request:bank_change': '/admin/food/bank-change-requests',
    'withdrawal_request:restaurant': '/admin/food/restaurant-withdraws',
    'withdrawal_request:delivery': '/admin/food/delivery-withdrawal',
    chat: '/admin/food/chattings',
};
export const adminLinkFor = (data = {}) => {
    if (data.link) return String(data.link);
    const type = String(data.type || '');
    const subType = String(data.subType || '');
    if (type === 'new_registration' && subType && subType !== 'restaurant') {
        return '/admin/food/delivery-partners/join-request';
    }
    return ADMIN_LINKS[`${type}:${subType}`] || ADMIN_LINKS[type]
        || (type.startsWith('restaurant_') ? '/admin/food/restaurants' : '/admin/food');
};

/**
 * Keeps an admin alert in each active admin's inbox (food_notifications,
 * ownerType ADMIN), so the panel's notification list shows every alert that
 * popped up, not only those it can rebuild from a pending queue. Never throws.
 */
const saveAdminAlerts = async (payload = {}) => {
    const title = String(payload.title || '').trim();
    const message = String(payload.body || payload.message || '').trim();
    if (!title && !message) return;
    try {
        const admins = await prisma.foodAdmin.findMany({
            where: { isActive: true, isDeleted: false },
            select: { id: true },
        });
        if (!admins.length) return;
        const data = payload.data || {};
        await prisma.foodNotification.createMany({
            data: admins.map((a) => ({
                ownerType: 'ADMIN',
                ownerId: a.id,
                title: title || 'Admin alert',
                message: message || title,
                link: String(data.link || ''),
                category: String(data.type || 'admin_alert').slice(0, 64),
                source: 'ADMIN_ALERT',
                metadata: Object.fromEntries(
                    Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)]),
                ),
            })),
        });
    } catch (e) {
        logger.warn(`Admin alert inbox write failed: ${e?.message || e}`);
    }
};

/**
 * Tells every admin: the FCM push to each admin's devices, plus
 * `admin_notification` on the admin socket room so an open panel refreshes its
 * bell and shows a toast straight away. Never throws.
 */
export const notifyAdminsSafely = async (payload = {}) => {
    const data = { ...(payload.data || {}) };
    data.link = adminLinkFor(data);
    payload = { ...payload, data };
    // Kept first, so the panel's refresh on the socket event below finds it.
    await saveAdminAlerts(payload);
    try {
        const { getIO, rooms } = await import('../../config/socket.js');
        getIO()?.to(rooms.admin()).emit('admin_notification', {
            title: payload.title, body: payload.body, message: payload.body, ...data, createdAt: new Date().toISOString(),
        });
    } catch (e) {
        logger.warn(`Admin socket emit failed: ${e?.message || e}`);
    }
    try {
        const admins = await prisma.foodAdmin.findMany({
            where: { isActive: true, isDeleted: false },
            select: { id: true },
        });
        if (!admins.length) return [];
        
        const targets = admins.map(a => ({
            ownerType: 'ADMIN',
            ownerId: a.id
        }));
        
        return await sendNotificationToOwners(targets, payload);
    } catch (e) {
        logger.error(`Error notifying admins: ${e.message}`);
        return [];
    }
};

export const sendTestNotification = async ({ ownerType, ownerId, platform }) => {
    return sendNotificationToOwner({
        ownerType,
        ownerId,
        platform,
        payload: {
            title: 'Test Notification',
            body: 'This is a test notification from Firebase push',
            data: {
                type: 'test',
                link: '/'
            }
        }
    });
};
/** The order pushes a customer sees, by data.type, that are kept in their inbox. */
const ORDER_INBOX_TYPES = new Set(['order_update', 'order_status_update', 'order_cancelled']);

/**
 * The rider pushes kept in the rider's inbox, by data.type, with the inbox
 * category. Only these ever reached the rider's Notifications screen through
 * the push path before: everything a rider is told about money, documents or
 * an order taken off them was push-only, so the screen showed broadcasts and
 * little else. New-order offers are deliberately absent -- they expire in a
 * minute and would bury everything else.
 */
const RIDER_INBOX_TYPES = {
    order_status_update: 'order',
    order_completed: 'order',
    order_cancelled: 'order',
    order_deassigned: 'order',
    incentive_credited: 'wallet',
    incentive_rejected: 'wallet',
    bonus_credited: 'wallet',
    referral_bonus: 'wallet',
    payout_statement_paid: 'wallet',
    document_rejected: 'account',
    // An admin changed the rider's cohort or its zones (QA #138).
    service_area_updated: 'account',
};

/**
 * The restaurant pushes kept in the restaurant's inbox, by data.type, with the
 * inbox category. Approvals and support replies write their own rows
 * (decisionNotify.js, adminSupportTicket.service.js) and are not listed.
 */
const RESTAURANT_INBOX_TYPES = {
    new_order: 'order',
    order_status_update: 'order',
    order_cancelled: 'order',
    order_deassigned: 'order',
    delivery_accepted: 'order',
    rider_arrived: 'order',
    review_received: 'order',
    food_approved: 'menu',
    food_rejected: 'menu',
    addon_approved: 'menu',
    addon_rejected: 'menu',
    campaign_invitation: 'offer',
    payout_statement_paid: 'wallet',
    bank_change_requested: 'account',
    bank_change_approved: 'account',
    bank_change_rejected: 'account',
    profile_change_approved: 'account',
    profile_change_rejected: 'account',
};

/** Where a restaurant's inbox row opens: the order, when there is one. */
const restaurantLink = (data, orderId) => {
    const link = String(data.link || '');
    if (link.startsWith('/restaurant')) return link;
    return orderId ? `/restaurant/orders/${orderId}` : '';
};

/**
 * Inbox rows for a visible push: one per USER target of an order push, and
 * one per DELIVERY_PARTNER / RESTAURANT target of a push type listed above.
 * The push data is the row's metadata, so a tap routes the same way.
 *
 * Order pushes were push-only, so the app's Notifications screen -- which reads
 * the inbox -- stayed empty however many orders a customer placed. Silent
 * data-only pushes are skipped (the visible copy is the one kept), as is
 * anything else: admin broadcasts and admin decisions write their own rows.
 * Exported for the tests.
 */
export const orderInboxRows = (targets = [], payload = {}) => {
    if (payload?.dataOnly || payload?.saveToInbox === false) return [];
    const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
    const type = String(data.type || '');
    const orderId = String(data.orderMongoId || data.orderId || '').trim();
    const title = String(payload?.title || '').trim();
    const message = String(payload?.body || '').trim();
    if (!title || !message) return [];

    const list = Array.isArray(targets) ? targets : [targets];
    const ownersOf = (ownerType) => [...new Set(
        list
            .filter((t) => String(t?.ownerType || '').toUpperCase() === ownerType && t?.ownerId)
            .map((t) => String(t.ownerId)),
    )];

    const rows = [];
    if (ORDER_INBOX_TYPES.has(type) && orderId) {
        for (const ownerId of ownersOf('USER')) {
            rows.push({
                ownerType: 'USER',
                ownerId,
                title,
                message,
                link: `/food/user/orders/${orderId}`,
                category: 'order',
                source: 'ORDER_EVENT',
                metadata: data,
            });
        }
    }
    if (RESTAURANT_INBOX_TYPES[type]) {
        for (const ownerId of ownersOf('RESTAURANT')) {
            rows.push({
                ownerType: 'RESTAURANT',
                ownerId,
                title,
                message,
                link: restaurantLink(data, orderId),
                category: RESTAURANT_INBOX_TYPES[type],
                source: 'ORDER_EVENT',
                metadata: data,
            });
        }
    }
    if (RIDER_INBOX_TYPES[type]) {
        for (const ownerId of ownersOf('DELIVERY_PARTNER')) {
            rows.push({
                ownerType: 'DELIVERY_PARTNER',
                ownerId,
                title,
                message,
                link: '',
                category: RIDER_INBOX_TYPES[type],
                source: 'ORDER_EVENT',
                metadata: data,
            });
        }
    }
    return rows;
};

/** Saves the inbox copy in the background: it never delays or fails the push. */
const saveOrderPushToInbox = (targets, payload) => {
    let rows;
    try {
        rows = orderInboxRows(targets, payload);
    } catch (error) {
        logger.warn(`Order inbox rows failed: ${error.message}`);
        return;
    }
    if (!rows.length) return;
    void prisma.foodNotification.createMany({ data: rows }).catch((error) => {
        logger.warn(`Order inbox save failed: ${error.message}`);
    });
};

export const notifyOwnerSafely = async (target = {}, payload = {}) => {
    saveOrderPushToInbox([target], payload);
    try {
        return await sendNotificationToOwner({ ...target, payload });
    } catch (error) {
        logger.warn(`FCM individual push failed: ${error.message}`);
        return null;
    }
};

export const notifyOwnersSafely = async (targets = [], payload = {}) => {
    saveOrderPushToInbox(targets, payload);
    try {
        return await sendNotificationToOwners(targets, payload);
    } catch (error) {
        logger.warn(`FCM broadcast push failed: ${error.message}`);
        return [];
    }
};

/**
 * An alert that needs BOTH action buttons and delivery on locked-down ROMs.
 *
 * These two requirements cannot be met by one FCM message, which is the trap a
 * single "hybrid" message fell into:
 *
 *  - A message carrying a notification block is rendered by Android itself, and
 *    the app's background handler is never called. FCM's notification block has
 *    no concept of action buttons, so Accept/Reject cannot exist on it.
 *  - A data-only message DOES reach the handler, which can build a rich
 *    notification with Accept/Reject — but delivering it requires Android to
 *    start the app process, which Vivo, Oppo and Xiaomi refuse without
 *    Autostart. There the message is accepted and silently dropped.
 *
 * So both are sent. On a healthy device the data-only message arrives, the
 * handler posts the rich notification and cancels the plain one by its tag, and
 * the user sees exactly one alert with buttons. On a restricted ROM the
 * data-only message goes nowhere and the plain one is all that renders — no
 * buttons, but the order is not missed, which is the outcome that matters.
 *
 * The tag is the contract that keeps a healthy device from showing two: the app
 * cancels id 0 with this tag. Change it here and the app must change with it.
 */
export const notifyOwnersActionableAlert = async (targets = [], payload = {}) => {
    const { androidTag, androidChannelId, ...rest } = payload;

    // Notification leg FIRST, data-only second — the order matters.
    //
    // The app cancels the plain copy by tag when its handler runs. Sending
    // data-only first meant the handler cancelled a notification that had not
    // arrived yet, and the plain copy then appeared afterwards and stayed —
    // leaving two alerts on screen instead of one, on exactly the devices that
    // were working correctly.
    //
    // This way the plain copy is posted first, and the handler cancels
    // something that actually exists.
    await notifyOwnersSafely(targets, { ...rest, androidTag, androidChannelId });

    return notifyOwnersSafely(targets, { ...rest, dataOnly: true });
};
