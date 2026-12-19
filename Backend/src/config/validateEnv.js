import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { config } from './env.js';
import { logger } from '../utils/logger.js';

/**
 * What the server needs before it will agree to serve traffic.
 *
 * Of roughly a hundred environment variables, most carry a sensible default —
 * pool sizes, rate limits, timeouts — and are left alone. Checked here are the
 * ones with no safe default, where the absence surfaces as a failed payment or
 * an OTP that never arrives rather than as a failed boot.
 *
 * Most are demanded only in production. A developer running the API against a
 * local database should not need a payment gateway to see a menu.
 */

/**
 * Credentials with no default. Each note says what stops working without it.
 * The last field names what can stand in for it from the admin panel
 * (see panelCoverage): a key saved and switched on there is used at runtime
 * when the environment has none, so production may start on it.
 */
const PRODUCTION_SECRETS = [
    ['RAZORPAY_KEY_ID', (c) => c.razorpayKeyId, 'online payments cannot be created', 'razorpayKeyId'],
    ['RAZORPAY_KEY_SECRET', (c) => c.razorpayKeySecret, 'online payments cannot be created', 'razorpayKeySecret'],
    ['RAZORPAY_WEBHOOK_SECRET', (c) => c.razorpayWebhookSecret,
        'every payment webhook is refused, so paid orders are never confirmed', 'razorpayWebhookSecret'],
    ['SMS_INDIA_HUB_API_KEY', (c) => c.smsApiKey, 'no OTP is delivered, so nobody can log in', 'sms'],
    ['SMS_INDIA_HUB_SENDER_ID', (c) => c.smsSenderId, 'no OTP is delivered, so nobody can log in', 'sms'],
    ['SMS_INDIA_HUB_DLT_TEMPLATE_ID', (c) => c.smsDltTemplateId,
        'the operator rejects the message, so no OTP is delivered', 'sms'],
    ['FIREBASE_SERVICE_ACCOUNT or FIREBASE_SERVICE_ACCOUNT_PATH',
        (c) => c.firebaseServiceAccount || c.firebaseServiceAccountPath,
        'no push notification is sent — restaurants are not told about new orders', 'firebase'],
];

const PANEL_PLACE = {
    razorpayKeyId: 'admin → 3rd Party → Razorpay',
    razorpayKeySecret: 'admin → 3rd Party → Razorpay',
    razorpayWebhookSecret: 'admin → 3rd Party → Razorpay',
    sms: 'admin → 3rd Party (SMS India Hub or Twilio)',
    firebase: 'admin → Firebase',
};

const parseServiceAccount = (raw) => {
    try {
        const parsed = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw;
        return parsed && typeof parsed === 'object' && parsed.client_email && parsed.private_key ? parsed : null;
    } catch {
        return null;
    }
};

/**
 * Which production credentials the admin panel supplies, from the saved
 * "third_party" and "firebase" platform settings. Mirrors what the runtime
 * reads: a 3rd Party service counts only when switched on, SMS India Hub needs
 * an API key and sender id, Twilio an account SID, auth token and number.
 */
export const panelCoverage = ({ thirdParty = {}, firebase = {} } = {}) => {
    const on = (name) => (thirdParty?.[name]?.enabled ? thirdParty[name] : null);
    const razorpay = on('razorpay');
    const hub = on('sms_india_hub');
    const twilio = on('twilio');
    return {
        cashfree: Boolean(on('cashfree')?.appId && on('cashfree')?.secretKey),
        razorpayKeyId: Boolean(razorpay?.keyId),
        razorpayKeySecret: Boolean(razorpay?.keySecret),
        razorpayWebhookSecret: Boolean(razorpay?.webhookSecret),
        sms: Boolean((hub?.apiKey && hub?.senderId) || (twilio?.accountSid && twilio?.authToken && twilio?.phoneNumber)),
        firebase: Boolean(parseServiceAccount(firebase?.serviceAccountCredential)),
    };
};

/** Reads the panel's saved credentials. Null when the database cannot be read. */
const readPanelCoverage = async () => {
    try {
        const { prisma } = await import('./prisma.js');
        const rows = await prisma.foodPlatformSetting.findMany({ where: { key: { in: ['third_party', 'firebase'] } } });
        const value = (key) => rows.find((row) => row.key === key)?.value || {};
        return panelCoverage({ thirdParty: value('third_party'), firebase: value('firebase') });
    } catch (error) {
        logger.warn(`Could not read the credentials saved in the admin panel: ${error?.message || error}`);
        return null;
    }
};

/**
 * The project a configured service account belongs to, or '' if it cannot be
 * read. Unreadable is not a problem to report here -- the missing-credential
 * check above already covers absence, and a malformed key fails loudly on
 * first use with a better message than this function could give.
 */
const readServiceAccountProjectId = (cfg) => {
    try {
        const inline = String(cfg.firebaseServiceAccount || '').trim();
        if (inline) return String(JSON.parse(inline).project_id || '').trim();
        const file = String(cfg.firebaseServiceAccountPath || '').trim();
        if (!file) return '';
        return String(JSON.parse(readFileSync(resolve(process.cwd(), file), 'utf8')).project_id || '').trim();
    } catch {
        return '';
    }
};

/**
 * Returns the reasons this configuration should not serve traffic, as
 * sentences. Empty means it is fit to run. `panel` is panelCoverage() of the
 * admin panel's saved keys; a production secret it covers is not required in
 * the environment.
 *
 * Separate from validateConfig so a test can check a configuration without the
 * process exiting underneath it.
 */
export const findConfigProblems = (cfg = config, panel = null) => {
    const problems = [];
    const isProduction = cfg.nodeEnv === 'production';

    if (!cfg.databaseUrl) problems.push('DATABASE_URL is not set.');
    if (!cfg.jwtAccessSecret) problems.push('JWT_ACCESS_SECRET (or JWT_SECRET) is not set.');
    if (!cfg.jwtRefreshSecret) problems.push('JWT_REFRESH_SECRET is not set.');

    // A push goes to a token minted by the project in the apps'
    // google-services.json, and FCM rejects it for every device if the server
    // sends from a different one. The service account decides which project
    // that is, so FIREBASE_PROJECT_ID disagreeing with it is a misconfiguration
    // that would otherwise only show up as pushes nobody receives.
    const declaredProject = String(cfg.firebaseProjectId || '').trim();
    const accountProject = readServiceAccountProjectId(cfg);
    if (declaredProject && accountProject && declaredProject !== accountProject) {
        problems.push(
            `FIREBASE_PROJECT_ID is "${declaredProject}" but the service account belongs to `
            + `"${accountProject}". Every push would be rejected.`,
        );
    }

    if (cfg.redisEnabled && !cfg.redisUrl) {
        problems.push('REDIS_ENABLED is true but REDIS_URL is not set.');
    }
    if (cfg.bullmqEnabled && !cfg.redisEnabled) {
        problems.push('BULLMQ_ENABLED is true but REDIS_ENABLED is not.');
    }

    // USE_DEFAULT_OTP fixes every OTP at 1234 and returns it in the login
    // response, which hands any phone number to anyone who asks for it. It is a
    // convenience for local development and a full authentication bypass in
    // production.
    //
    // It stays a hard failure unless ALLOW_DEFAULT_OTP_IN_PRODUCTION is also
    // set. One variable is too easy to carry over from a dev .env by accident;
    // two, where the second says nothing except "yes, in production, on
    // purpose", is not. With the acknowledgement present it drops to a warning
    // on every boot -- see findConfigWarnings.
    if (isProduction && cfg.useDefaultOtp && process.env.ALLOW_DEFAULT_OTP_IN_PRODUCTION !== 'true') {
        problems.push(
            'USE_DEFAULT_OTP is true in production. Every OTP would be 1234 and returned'
            + ' in the login response, letting anyone sign in as any phone number.'
            + ' Set ALLOW_DEFAULT_OTP_IN_PRODUCTION=true to accept that deliberately.',
        );
    }

    if (isProduction) {
        // One online gateway is enough: with Cashfree set up (its webhooks are
        // signed with the same secret key) the Razorpay keys are not needed.
        const cashfree = panel?.cashfree
            || Boolean(process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY);
        for (const [name, read, consequence, panelKey] of PRODUCTION_SECRETS) {
            if (cashfree && String(panelKey).startsWith('razorpay')) continue;
            if (read(cfg) || panel?.[panelKey]) continue;
            problems.push(`${name} is not set, nor saved in ${PANEL_PLACE[panelKey]} — ${consequence}.`);
        }
    }

    return problems;
};

/**
 * Things worth saying at boot that should not stop it.
 *
 * Open CORS in production is the one so far. It is a warning rather than a
 * refusal because it does not affect the mobile apps at all — they send no
 * Origin — and an operator who has not set it should still be able to bring
 * the API up. It should still not be silent.
 */
export const findConfigWarnings = (cfg = config) => {
    const warnings = [];

    // Deliberately enabled, and deliberately noisy: this is an authentication
    // bypass, and the only thing standing between it and a forgotten .env line
    // is somebody noticing it in the logs.
    if (cfg.useDefaultOtp && process.env.NODE_ENV === 'production') {
        warnings.push(
            'USE_DEFAULT_OTP is ON in production. Every OTP is 1234 and is returned in the'
            + ' login response: anyone can sign in as any phone number, including restaurant'
            + ' owners and delivery riders. Testing only -- remove before real customers.',
        );
    }
    if (cfg.nodeEnv === 'production' && !(cfg.corsOrigins || []).length) {
        warnings.push(
            'CORS_ORIGINS is not set: any website can call the API and open a socket from a'
            + ' browser. Set it to the admin panel origin.',
        );
    }
    return warnings;
};

/**
 * Validates configuration at startup, and refuses to serve traffic without it.
 *
 * Exiting is the point. A server that boots missing a payment secret looks
 * healthy to a load balancer and fails one customer at a time.
 */
export const validateConfig = async () => {
    for (const warning of findConfigWarnings()) logger.warn(warning);

    let problems = findConfigProblems();
    // Only production demands the service keys, and only then is it worth a
    // query to see whether the admin panel supplies the ones the env lacks.
    if (problems.length && config.nodeEnv === 'production') {
        const panel = await readPanelCoverage();
        if (panel) problems = findConfigProblems(config, panel);
    }
    if (problems.length === 0) return;

    logger.error(`Refusing to start — ${problems.length} configuration problem(s):`);
    for (const problem of problems) logger.error(`  - ${problem}`);
    process.exit(1);
};
