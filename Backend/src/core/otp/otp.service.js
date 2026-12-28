import crypto from 'crypto';
import ms from 'ms';
import { prisma } from '../../config/prisma.js';
import { config } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { RateLimitError } from '../auth/errors.js';
import { evaluateOtpRateWindow } from './otp.rateWindow.js';
import { loadThirdPartyCredentials, thirdPartyService } from '../config/adminCredentials.js';

/**
 * The text that carries the OTP. SMS India Hub only delivers text matching a
 * DLT template registered for the sender, word for word, so it is a setting:
 * SMS_OTP_TEMPLATE in the env, or the template saved with the panel's keys.
 * {otp} is replaced with the code. The default is the template registered for
 * the original sender.
 */
const DEFAULT_INDIA_HUB_TEMPLATE = 'Welcome to the Minto Foods powered by Appzeto.Your OTP for registration is {otp}.BGADEC.';
const DEFAULT_PLAIN_TEMPLATE = 'Your Quick Spicy OTP is {otp}. Do not share it with anyone.';
const fillTemplate = (template, otp) => String(template).split('{otp}').join(otp);

/**
 * Which SMS service sends OTPs, and with what: the shared SMS service when the
 * env names it; else SMS India Hub from the env;
 * else SMS India Hub saved (and switched on) in admin → 3rd Party; else Twilio
 * from there. null when none is set up.
 */
export const resolveSmsProvider = () => {
    if (smsGatewayOn()) return { name: 'gateway', source: 'env' };
    if (config.smsApiKey && config.smsSenderId) {
        return {
            name: 'sms_india_hub', source: 'env',
            apiKey: config.smsApiKey, senderId: config.smsSenderId,
            username: config.smsIndiaHubUsername, dltTemplateId: config.smsDltTemplateId, dltEntityId: config.smsDltEntityId,
            template: process.env.SMS_OTP_TEMPLATE || DEFAULT_INDIA_HUB_TEMPLATE,
        };
    }
    const hub = thirdPartyService('sms_india_hub');
    if (hub?.apiKey && hub?.senderId) {
        return {
            name: 'sms_india_hub', source: 'admin',
            apiKey: hub.apiKey, senderId: hub.senderId, username: hub.username, dltTemplateId: hub.dltTemplateId,
            template: String(hub.messageTemplate || '').includes('{otp}') ? hub.messageTemplate : DEFAULT_INDIA_HUB_TEMPLATE,
        };
    }
    const twilio = thirdPartyService('twilio');
    if (twilio?.accountSid && twilio?.authToken && twilio?.phoneNumber) {
        return {
            name: 'twilio', source: 'admin',
            accountSid: twilio.accountSid, authToken: twilio.authToken, from: twilio.phoneNumber,
            template: String(twilio.messageTemplate || '').includes('{otp}') ? twilio.messageTemplate : DEFAULT_PLAIN_TEMPLATE,
        };
    }
    return null;
};

/**
 * The shared OTP SMS service, used when SMS_GATEWAY_URL and SMS_GATEWAY_KEY are
 * set. It holds this project's sender and DLT template, so only the number and
 * the code are sent. Throws with the service's reason when the SMS did not go.
 */
const smsGatewayOn = () => Boolean(process.env.SMS_GATEWAY_URL && process.env.SMS_GATEWAY_KEY);
const sendViaSmsGateway = async (phone, otp) => {
    const response = await fetch(`${process.env.SMS_GATEWAY_URL}/v1/send-otp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.SMS_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: String(phone), otp: String(otp), type: 'login' }),
        signal: AbortSignal.timeout(25000),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || !answer.success) throw new Error(answer.message || `HTTP ${response.status}`);
    return answer;
};

/** Twilio's Messages API. Indian numbers get +91. Never throws. */
const sendSmsViaTwilio = async (provider, phone, otp) => {
    try {
        const digits = String(phone || '').replace(/\D/g, '');
        const to = digits.length === 10 ? `+91${digits}` : `+${digits}`;
        const body = new URLSearchParams({ To: to, From: provider.from, Body: fillTemplate(provider.template, otp) });
        const auth = Buffer.from(`${provider.accountSid}:${provider.authToken}`).toString('base64');
        const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(provider.accountSid)}/Messages.json`, {
            method: 'POST',
            headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        if (!response.ok) {
            const text = await response.text();
            logger.error(`Twilio refused the OTP SMS for ${phone}: ${response.status} ${text.slice(0, 300)}`);
        } else {
            logger.info(`✅ OTP SMS sent to ${to} via Twilio`);
        }
    } catch (error) {
        logger.error(`Error sending OTP SMS via Twilio to ${phone}: ${error.message}`);
    }
};

const generateOtpCode = () => {
    const code = crypto.randomInt(1000, 9999);
    return String(code);
};

/**
 * Sends SMS via SMS India Hub API
 * @param {string} phone - 10-digit mobile number (will be prefixed with 91)
 * @param {string} otp
 */
const sendSmsViaIndiaHub = async (provider, phone, otp) => {
    try {
        // Normalize phone: strip non-digits, ensure 91 country code prefix
        const digits = String(phone || '').replace(/\D/g, '');
        // By length, not by prefix: a 10-digit number can itself start with 91.
        const msisdn = digits.length === 10 ? `91${digits}` : digits;

        // EXACT DLT TEMPLATE provided by user:
        // "Welcome to the ##var## powered by SMSINDIAHUB. Your OTP for registration is ##var##"
        const message = fillTemplate(provider.template, otp);

        // SMS India Hub HTTP GET API — query param names are case-sensitive per SOP
        const url = new URL('https://cloud.smsindiahub.in/vendorsms/pushsms.aspx');
        url.searchParams.append('APIKey', provider.apiKey);
        url.searchParams.append('sid', provider.senderId);
        url.searchParams.append('msisdn', msisdn);
        url.searchParams.append('msg', message);
        url.searchParams.append('gwid', '2');
        url.searchParams.append('fl', '0');
        if (provider.username) {
            url.searchParams.append('uname', provider.username);
        }
        if (provider.dltTemplateId) {
            url.searchParams.append('DLT_TE_ID', provider.dltTemplateId);
            // The old Quick Spicy app sends it under this name.
            url.searchParams.append('templateid', provider.dltTemplateId);
        }
        if (provider.dltEntityId) {
            url.searchParams.append('entityid', provider.dltEntityId);
        }

        logger.info(`[SMS] Sending OTP to ${msisdn} via SMS India Hub...`);
        const response = await fetch(url.toString());
        const resultText = await response.text();
        logger.info(`[SMS] Raw response for ${msisdn}: ${resultText}`);

        // SMS India Hub often returns HTTP 200 OK even for errors — check response body
        let parsed = null;
        try { parsed = JSON.parse(resultText); } catch (_) { /* plain text response is OK */ }

        if (parsed && parsed.ErrorCode && parsed.ErrorCode !== '000') {
            const errMsg = `SMS India Hub ERROR for ${phone}: [${parsed.ErrorCode}] ${parsed.ErrorMessage || resultText}`;
            logger.error(errMsg);
            // eslint-disable-next-line no-console
            logger.error(`❌ [SMS ERROR] ${errMsg}`);
            if (parsed.ErrorCode === '006') {
                // eslint-disable-next-line no-console
                logger.error('❌ [SMS ERROR] ErrorCode 006 = DLT Template mismatch. The message text must EXACTLY match your registered TRAI DLT template. Login to https://cloud.smsindiahub.in and verify the approved template text.');
            }
        } else if (!response.ok) {
            logger.error(`SMS API HTTP error for ${phone}: ${response.status} – ${resultText}`);
        } else if (/^\s*(failed|error)|^\s*failed#/i.test(resultText)) {
            // The JSON branch above only catches failures the provider chose to
            // format as JSON. It also returns plain text like
            // "Failed#Invalid Login" with HTTP 200, which fell through to the
            // success branch below -- so an expired account or an exhausted
            // balance logged "SMS sent successfully" while nobody could log in.
            // A silent authentication outage is the worst way to learn this.
            logger.error(`SMS India Hub rejected the message for ${phone}: ${resultText}`);
        } else {
            logger.info(`✅ SMS sent successfully to ${msisdn}`);
        }
    } catch (error) {
        logger.error(`Error sending SMS to ${phone}: ${error.message}`);
        // Do NOT throw — OTP is already stored in DB; SMS failure should not block the flow
    }
};

/** A store reviewer's number (REVIEW_LOGIN_PHONES), however it was typed. */
export const isReviewPhone = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
    return config.reviewLoginPhones.includes(ten);
};

export const createOrUpdateOtp = async (phone) => {
    const review = isReviewPhone(phone);
    const existing = await prisma.foodOtp.findUnique({ where: { phone } });
    const now = new Date();

    const windowMs = (config.otpRateWindow || 600) * 1000;
    const decision = evaluateOtpRateWindow(existing, now, {
        windowMs,
        limit: config.otpRateLimit || 3,
    });
    const windowStartedAt = decision.windowStartedAt;

    // A reviewer trying again and again costs no SMS and must not be locked out.
    if (!decision.allowed && !review) {
        logger.warn(
            `OTP rate limit exceeded for phone ${phone} — retry in ${decision.retryAfterSeconds}s`,
        );
        throw new RateLimitError(
            `Too many OTP requests. Please try again in ${Math.ceil(decision.retryAfterSeconds / 60)} minute(s).`,
            decision.retryAfterSeconds,
        );
    }

    let otp;
    if (review) {
        otp = config.reviewLoginOtp;
    } else if (config.useDefaultOtp) {
        otp = '1234';
        logger.info(`Default OTP mode enabled – OTP is ${otp} for phone ${phone}`);
    } else {
        otp = generateOtpCode();
    }

    // Expiry calculation: prioritize seconds, then minutes, then fallback to MS string
    let ttlMs;
    if (config.otpExpirySeconds) {
        ttlMs = config.otpExpirySeconds * 1000;
    } else if (config.otpExpiryMinutes) {
        ttlMs = config.otpExpiryMinutes * 60 * 1000;
    } else {
        ttlMs = ms(config.otpExpiry || '5m');
    }
    const expiresAt = new Date(now.getTime() + ttlMs);
    // The document must outlive the OTP itself so requestCount survives the whole
    // quota window — otherwise the TTL reaper resets the per-phone limit early.
    const purgeAt = new Date(now.getTime() + Math.max(ttlMs, windowMs));

    // One row per phone (unique), so this is a single upsert rather than a
    // read-then-branch. requestCount comes from the rate-window decision, which
    // already accounts for whether the window rolled over.
    await prisma.foodOtp.upsert({
        where: { phone },
        create: {
            phone,
            otp,
            expiresAt,
            purgeAt,
            requestCount: 1,
            lastRequestAt: now,
            windowStartedAt: now,
        },
        update: {
            otp,
            expiresAt,
            purgeAt,
            attempts: 0,
            requestCount: decision.requestCount,
            lastRequestAt: now,
            windowStartedAt,
        },
    });

    // Only send SMS if not in default OTP mode, and never to a review number
    if (!config.useDefaultOtp && !review) {
        await loadThirdPartyCredentials();
        const provider = resolveSmsProvider();
        if (!provider) logger.error(`No SMS service is set up (env or admin → 3rd Party), so the OTP for ${phone} was not sent`);
        else if (provider.name === 'gateway') {
            await sendViaSmsGateway(phone, otp)
                .then(() => logger.info(`OTP SMS for ${phone} handed to the SMS service`))
                .catch((error) => logger.error(`SMS service did not send the OTP for ${phone}: ${error.message}`));
        } else if (provider.name === 'twilio') await sendSmsViaTwilio(provider, phone, otp);
        else await sendSmsViaIndiaHub(provider, phone, otp);
    }

    return otp;
};

export const verifyOtp = async (phone, otp) => {
    const record = await prisma.foodOtp.findUnique({ where: { phone } });
    if (!record) {
        return { valid: false, reason: 'OTP not found' };
    }

    if (record.expiresAt < new Date()) {
        return { valid: false, reason: 'OTP expired' };
    }

    if (record.attempts >= config.otpMaxAttempts) {
        return { valid: false, reason: 'Max attempts exceeded' };
    }

    if (record.otp !== otp) {
        // The attempt counter is incremented by the database, not by writing back
        // a value read a moment ago: parallel guesses against the same phone would
        // otherwise each save "attempts + 1" from the same starting point and burn
        // a single attempt between them.
        await prisma.foodOtp.update({
            where: { phone },
            data: { attempts: { increment: 1 } },
        });
        return { valid: false, reason: 'Invalid OTP' };
    }

    // A correct code is consumed, so it cannot be replayed.
    await prisma.foodOtp.deleteMany({ where: { phone } });
    return { valid: true };
};


/**
 * Proof that a phone passed OTP and may now sign up. The OTP row is kept,
 * its code replaced by a marker no one can type (codes are digits), valid for
 * SIGNUP_PROOF_TTL_MS. Server-side, so the registration form needs no new field.
 */
export const SIGNUP_VERIFIED_MARKER = 'VERIFIED';
// Long enough to fill the onboarding form (documents, photos, fee payment).
const SIGNUP_PROOF_TTL_MS = 6 * 60 * 60 * 1000;

export const markPhoneVerifiedForSignup = async (phone) => {
    const expiresAt = new Date(Date.now() + SIGNUP_PROOF_TTL_MS);
    const data = { otp: SIGNUP_VERIFIED_MARKER, expiresAt, purgeAt: expiresAt, attempts: 0 };
    await prisma.foodOtp.upsert({ where: { phone }, create: { phone, ...data }, update: data });
};

/** The phone variants a proof may have been stored under ("98..", "+91 98.."). */
const signupPhoneCandidates = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    return [...new Set([String(phone || '').trim(), digits, digits.slice(-10)].filter(Boolean))];
};

export const hasSignupVerification = async (phone) => Boolean(await prisma.foodOtp.findFirst({
    where: { phone: { in: signupPhoneCandidates(phone) }, otp: SIGNUP_VERIFIED_MARKER, expiresAt: { gt: new Date() } },
    select: { id: true },
}));

export const consumeSignupVerification = async (phone) => {
    await prisma.foodOtp.deleteMany({
        where: { phone: { in: signupPhoneCandidates(phone) }, otp: SIGNUP_VERIFIED_MARKER },
    });
};
