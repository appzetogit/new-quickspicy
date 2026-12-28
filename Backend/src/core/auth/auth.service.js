import crypto from "crypto";
import ms from "ms";
import { createOrUpdateOtp, verifyOtp, markPhoneVerifiedForSignup, isReviewPhone } from "../otp/otp.service.js";
import { customerOtpIsOff, limitedProfile, OTP_BACK_ON_MESSAGE } from "./limitedSession.js";
import { signAccessToken, signRefreshToken } from "./token.util.js";
import { ValidationError, AuthError, NotFoundError } from "./errors.js";
import {
  assertRestaurantLoginAllowed,
  assertDeliveryLoginAllowed,
  isRestaurantSelfOnboardingOpen,
  isDeliverySelfOnboardingOpen,
  RESTAURANT_NOT_FOUND,
  findRestaurantByPhone,
  DELIVERY_NOT_FOUND,
} from "./onboardingGate.js";
import { config } from "../../config/env.js";
import { logger } from "../../utils/logger.js";
import { sendAdminResetOtpEmail } from "../../utils/email.js";
import { prisma } from "../../config/prisma.js";
import { isId, riderDisplayId } from "../../utils/helpers.js";
import { hashAdminPassword, compareAdminPassword } from "./adminPassword.util.js";
import { creditReferralReward } from "../../modules/food/user/services/userWallet.service.js";
import { loadReferralSettingsForZone, zoneIdForUserReferral } from "../../modules/food/shared/referralZone.js";
import { ADMIN_FULL_PERMISSIONS, sanitizeAdminPermissions } from '../../constants/permissions.js';
import { isMobilePlatform } from "../../utils/platform.js";
import { loadAdminScope, describeScope } from "../roles/adminScope.service.js";
import {
  detachFirebaseDeviceTokenEverywhere,
  replaceFirebaseDeviceToken,
  upsertFirebaseDeviceToken,
} from "../notifications/firebase.service.js";

// What a blocked customer or rider is told: the admin's reason and the
// support number. Shared with auth.middleware.js.
import { blockedAccountMessage, blockedAccountError } from "./blockedAccount.js";
import { RESTAURANT_REJECTED_MESSAGE } from "./auth.middleware.js";

const ROLES = {
  USER: "USER",
  RESTAURANT: "RESTAURANT",
  DELIVERY_PARTNER: "DELIVERY_PARTNER",
  ADMIN: "ADMIN",
};

/**
 * Roles whose sessions are single-device, and whose push tokens must therefore be
 * single-device too: a new login signs the other phone out.
 *
 * Restaurants are not on it. A restaurant runs on several phones at once -- the
 * counter, the kitchen, the owner -- and every one must stay signed in and ring
 * for a new order. Admins are not either: the panel is used across tabs and
 * machines.
 */
const SINGLE_DEVICE_ROLES = new Set([
  ROLES.USER,
  ROLES.DELIVERY_PARTNER,
]);

/** How many phones a restaurant may be signed in on; the oldest drops off. */
export const MAX_RESTAURANT_DEVICES = 5;

export const saveLoginFcmToken = async ({ ownerType, ownerId, fcmToken, platform, ownerDoc }) => {
  if (!fcmToken || !ownerId) return;
  try {
    // Logging in already invalidated every earlier session for this account. Its
    // push tokens have to go with it, or the signed-out device keeps receiving
    // pushes it can no longer act on.
    const save = SINGLE_DEVICE_ROLES.has(ownerType)
      ? replaceFirebaseDeviceToken
      : upsertFirebaseDeviceToken;

    await save({
      ownerType,
      ownerId: String(ownerId),
      token: fcmToken,
      platform,
    });
    // The Mongoose version re-read the token arrays here and un-marked them as
    // modified, so a later ownerDoc.save() could not clobber what
    // upsertFirebaseDeviceToken had just written. Prisma has no in-memory
    // document to save, so there is nothing left to protect against.
  } catch (err) {
    logger.warn({ err, ownerType, ownerId: String(ownerId) }, "Failed to save FCM token during login");
  }
};

/**
 * Invalidates every existing session for an account and returns the new version.
 *
 * Called on each successful login. The value goes into the JWT, and authMiddleware
 * rejects any token carrying an older one — so signing in on a new phone logs the
 * old one out on its very next request, instead of leaving one account live on two
 * devices.
 *
 * $inc is atomic, so two simultaneous logins get distinct versions and the later
 * one wins rather than both sharing a value.
 *
 * Deliberately NOT applied to admins: the panel is routinely used across several
 * browser tabs and machines, and evicting those would be a regression, not a
 * safeguard.
 */
const bumpTokenVersion = async (delegate, id) => {
  const updated = await delegate.update({
    where: { id: String(id) },
    data: { tokenVersion: { increment: 1 } },
    select: { tokenVersion: true },
  });
  return Number(updated?.tokenVersion) || 0;
};

export const requestUserOtp = async (phone) => {
  if (!phone) {
    throw new ValidationError("Phone is required");
  }

  // No SMS while the admin has customer OTPs off. otpRequired tells the website
  // to skip its OTP screen; an app without that sends any 4 digits.
  if (!isReviewPhone(phone) && (await customerOtpIsOff())) return { otpRequired: false };

  const otp = await createOrUpdateOtp(phone);
  // TODO: integrate SMS provider here
  // Only with the fixed test OTP switched on (USE_DEFAULT_OTP), where the code
  // is no secret anyway. It used to be returned whenever NODE_ENV was not
  // "production": on staging, or a mistyped NODE_ENV, anyone could read any
  // account's login code from the response.
  const shouldExposeOtp = config.useDefaultOtp;
  return shouldExposeOtp ? { otp } : {};
};

/**
 * Credits the referrer of `userDoc` once. Returns `{ applied, reason }`;
 * `reason` is set when nothing was paid. The FoodReferralLog row is written
 * first because (refereeId, role) is unique: it is the lock, so a second
 * concurrent attempt fails there and never pays a duplicate reward.
 */
export const applyUserReferral = async (userDoc, rawCode) => {
  const code = String(rawCode || "").trim().toLowerCase();
  if (!isId(code)) return { applied: false, reason: "invalid_code" };
  if (code === userDoc.id) return { applied: false, reason: "own_code" };
  if (userDoc.referredById) return { applied: false, reason: "already_referred" };

  const referrer = await prisma.foodUser.findFirst({
    where: { OR: [{ id: code }, { referralCode: code }] },
    select: { id: true, referralCount: true },
  });
  if (!referrer || referrer.id === userDoc.id) {
    return { applied: false, reason: "invalid_code" };
  }
  // Zone overrides: the referred customer's address zone, else the
  // referrer's, else the global settings (see shared/referralZone.js).
  const referralZoneId = await zoneIdForUserReferral(userDoc.id, referrer.id).catch(() => null);
  const settingsDoc = await loadReferralSettingsForZone(referralZoneId);
  if (!settingsDoc) return { applied: false, reason: "referral_disabled" };

  const referrerId = referrer.id;
  const reward = Math.max(0, Number(settingsDoc.referralRewardUser) || 0);
  // QA #122: the new customer used to get nothing. Their own reward, if set.
  const refereeReward = Math.max(0, Number(settingsDoc.referralRewardReferee) || 0);
  const limit = Math.max(0, Number(settingsDoc.referralLimitUser) || 0);

  if ((reward <= 0 && refereeReward <= 0) || limit <= 0 || Number(referrer.referralCount || 0) >= limit) {
    const reason =
      reward <= 0 && refereeReward <= 0 ? "reward_disabled" : limit <= 0 ? "limit_disabled" : "limit_reached";
    await prisma.foodReferralLog.create({
      data: {
        referrerId,
        refereeId: userDoc.id,
        role: "USER",
        rewardAmount: reward,
        status: "rejected",
        reason,
      },
    });
    return { applied: false, reason };
  }

  const log = await prisma.foodReferralLog.create({
    data: {
      referrerId,
      refereeId: userDoc.id,
      role: "USER",
      rewardAmount: reward,
      status: "credited",
    },
  });
  const [updated] = await Promise.all([
    prisma.foodUser.update({
      where: { id: userDoc.id },
      data: { referredById: referrerId },
    }),
    prisma.foodUser.update({
      where: { id: referrerId },
      data: { referralCount: { increment: 1 } },
    }),
    creditReferralReward(referrerId, reward, {
      role: "USER",
      refereeId: userDoc.id,
      referralLogId: log.id,
    }),
    creditReferralReward(userDoc.id, refereeReward, {
      role: "USER",
      as: "referee",
      referrerId,
      referralLogId: log.id,
    }),
  ]);
  return { applied: true, reward, refereeReward, userDoc: updated };
};

/**
 * Login with no OTP check (see limitedSession.js). Unlike a real login it does
 * not sign the owner's phone out, take over its pushes, mark the number as
 * verified or pay a referral: none of that may follow from typing a number.
 */
const loginWithoutOtp = async (phone, name) => {
  const trimmedName = typeof name === "string" ? name.trim() : "";
  const user = await prisma.foodUser.upsert({
    where: { phone },
    create: { phone, ...(trimmedName ? { name: trimmedName } : {}) },
    update: {},
  });
  if (user.isActive === false) {
    throw blockedAccountError(AuthError, await blockedAccountMessage(user.banReason), user.banReason);
  }

  const payload = {
    userId: user.id,
    role: ROLES.USER,
    tokenVersion: Number(user.tokenVersion) || 0,
    limited: true,
    sid: crypto.randomUUID(),
  };
  const refreshToken = signRefreshToken(payload);
  await prisma.foodRefreshToken.create({
    data: { userId: user.id, token: refreshToken, expiresAt: new Date(Date.now() + ms(config.jwtRefreshExpiresIn || "7d")) },
  });
  const profile = limitedProfile(user);
  return { accessToken: signAccessToken(payload), refreshToken, user: profile, isNewUser: !profile.name, limited: true };
};

export const verifyUserOtpAndLogin = async (
  phone,
  otp,
  ref,
  fcmToken,
  platform,
  name,
) => {
  if (!isReviewPhone(phone) && (await customerOtpIsOff())) return loginWithoutOtp(phone, name);

  const result = await verifyOtp(phone, otp);

  if (!result.valid) {
    throw new AuthError(result.reason || "OTP verification failed");
  }

  let userDoc = await prisma.foodUser.findUnique({ where: { phone } });

  // Ensure user exists and mark as verified on successful OTP.
  // Check if user is new or hasn't provided a name yet
  const needsNamePrompt = !userDoc || !userDoc.name || String(userDoc.name).trim() === "" || String(userDoc.name).toLowerCase() === "null";
  const isNewUser = needsNamePrompt;
  const trimmedName = typeof name === "string" ? name.trim() : "";

  if (!userDoc) {
    // An upsert, not a create: two OTP verifications for the same phone landing
    // together would both see "no user" and both insert, and one would fail on
    // the unique phone rather than logging in.
    userDoc = await prisma.foodUser.upsert({
      where: { phone },
      create: { phone, isVerified: true, ...(trimmedName ? { name: trimmedName } : {}) },
      update: { isVerified: true },
    });
  } else {
    const patch = {};
    if (!userDoc.isVerified) patch.isVerified = true;
    // Only fills a blank name; it never overwrites one the customer already set.
    if (trimmedName && !userDoc.name) patch.name = trimmedName;
    if (Object.keys(patch).length) {
      userDoc = await prisma.foodUser.update({ where: { id: userDoc.id }, data: patch });
    }
  }

  // Block login for deactivated users
  if (userDoc.isActive === false) {
    throw blockedAccountError(AuthError, await blockedAccountMessage(userDoc.banReason), userDoc.banReason);
  }

  // Update FCM token if provided
  if (fcmToken) {
    await saveLoginFcmToken({
      ownerType: ROLES.USER,
      ownerId: userDoc.id,
      fcmToken,
      platform,
      ownerDoc: userDoc,
    });
  }

  // Ensure referralCode exists (used for share links on older accounts).
  if (!userDoc.referralCode) {
    userDoc = await prisma.foodUser.update({
      where: { id: userDoc.id },
      data: { referralCode: userDoc.id },
    });
  }

  // Referral crediting: only for brand new accounts.
  if (isNewUser && typeof ref === "string" && ref.trim()) {
    try {
      const result = await applyUserReferral(userDoc, ref);
      if (result.userDoc) userDoc = result.userDoc;
    } catch (e) {
      // Never fail login due to referral errors.
      logger?.warn?.({ err: e }, "Referral crediting failed (user)");
    }
  }

  const user = userDoc;
  const payload = {
    userId: user.id,
    role: user.role || "USER",
    tokenVersion: await bumpTokenVersion(prisma.foodUser, user.id),
  };

  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  const ttlMs = ms(config.jwtRefreshExpiresIn || "7d");
  const expiresAt = new Date(Date.now() + ttlMs);

  await prisma.foodRefreshToken.create({
    data: { userId: user.id, token: refreshToken, expiresAt },
  });

  return { accessToken, refreshToken, user, isNewUser };
};

export const adminLogin = async (email, password) => {
  if (!email || !password) {
    throw new ValidationError("Email and password are required");
  }

  const admin = await prisma.foodAdmin.findUnique({ where: { email } });
  if (!admin) {
    throw new AuthError("Invalid credentials");
  }

  if (admin.isDeleted || admin.isActive === false) {
    throw new AuthError("Admin account is inactive");
  }

  const isMatch = await compareAdminPassword(password, admin.password);
  if (!isMatch) {
    throw new AuthError("Invalid credentials");
  }

  const effectivePermissions = admin.adminType === "super_admin"
    ? ADMIN_FULL_PERMISSIONS
    : sanitizeAdminPermissions(admin.permissions || {});

  const payload = {
    userId: admin.id,
    role: admin.role,
    adminType: admin.adminType || "super_admin",
  };

  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  const ttlMs = ms(config.jwtRefreshExpiresIn || "7d");
  const expiresAt = new Date(Date.now() + ttlMs);

  await prisma.foodRefreshToken.create({
    data: {
    userId: admin.id,
    token: refreshToken,
    expiresAt,
    },
  });

  // Prisma returns a plain object, not a Mongoose document -- toObject() was a
  // leftover from the Mongo schema and threw on every admin login. Destructuring
  // drops the hash rather than deleting it afterwards, so there is no window in
  // which the response object holds it.
  const { password: _passwordHash, ...userObj } = admin;
  userObj.effectivePermissions = effectivePermissions;
  // Which cities the panel should limit itself to. The API enforces it anyway.
  userObj.scope = describeScope(await loadAdminScope(admin));
  return { accessToken, refreshToken, user: userObj };
};

export const requestRestaurantOtp = async (phone) => {
  if (!phone) {
    throw new ValidationError("Phone is required");
  }
  // Sign-up switched off: an unknown number gets "Account not found" and no SMS.
  await assertRestaurantLoginAllowed(phone);
  const otp = await createOrUpdateOtp(phone);
  // Only expose OTP in response when in default/dev mode — never in production with real SMS
  // Only with the fixed test OTP switched on (USE_DEFAULT_OTP), where the code
  // is no secret anyway. It used to be returned whenever NODE_ENV was not
  // "production": on staging, or a mistyped NODE_ENV, anyone could read any
  // account's login code from the response.
  const shouldExposeOtp = config.useDefaultOtp;
  return shouldExposeOtp ? { otp } : {};
};

export const verifyRestaurantOtpAndLogin = async (phone, otp, fcmToken, platform) => {
  const result = await verifyOtp(phone, otp);
  if (!result.valid) {
    throw new AuthError(result.reason || "OTP verification failed");
  }

  // Owner phone or contact number, in any format; a live restaurant first.
  const restaurant = await findRestaurantByPhone(phone);

  if (!restaurant) {
    // An OTP sent before sign-up was switched off still can't open the form.
    if (!(await isRestaurantSelfOnboardingOpen())) throw new NotFoundError(RESTAURANT_NOT_FOUND);
    // Phone has been successfully verified, but no restaurant exists yet.
    // Frontend will use this to redirect into registration/onboarding, and
    // /restaurant/register accepts this number only because of this mark.
    await markPhoneVerifiedForSignup(phone);
    return {
      needsRegistration: true,
      phone,
    };
  }

  // Update FCM token if provided
  if (fcmToken) {
    await saveLoginFcmToken({
      ownerType: ROLES.RESTAURANT,
      ownerId: restaurant.id,
      fcmToken,
      platform,
      ownerDoc: restaurant,
    });
  }

  // Allow login for previously-operational restaurants even if they are temporarily
  // moved to "pending" due to profile-change review requests.
  if (restaurant.status && restaurant.status !== "approved") {
    if (restaurant.status === "pending") {
      const hasHistoricalApproval = Boolean(restaurant.approvedAt);
      // exists() has no Prisma equivalent; findFirst selecting only the id is
      // the same single indexed lookup.
      const hasOperationalHistory = await prisma.foodOrder.findFirst({
        where: { restaurantId: restaurant.id },
        select: { id: true },
      });

      // New onboarding requests (no approval + no orders) must stay blocked.
      if (!hasHistoricalApproval && !hasOperationalHistory) {
        throw new AuthError("Your restaurant registration is pending approval.");
      }
    } else {
      throw new AuthError(
        "Your restaurant registration has been rejected. Please contact support.",
      );
    }
  }

  // Postpaid subscription model: no onboarding payment or subscription purchase
  // is required to use the platform — dues are billed at each month end.

  // No bump: signing in on another phone must not sign this restaurant out
  // of the ones it is already using. The version only moves on "Log out all
  // devices".
  const payload = {
    userId: restaurant.id,
    role: ROLES.RESTAURANT,
    tokenVersion: Number(restaurant.tokenVersion) || 0,
  };
  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);
  const ttlMs = ms(config.jwtRefreshExpiresIn || "7d");
  const expiresAt = new Date(Date.now() + ttlMs);

  await prisma.foodRefreshToken.create({
    data: {
    userId: restaurant.id,
    token: refreshToken,
    expiresAt,
    },
  });
  await keepNewestRestaurantSessions(restaurant.id);

  return {
    accessToken,
    refreshToken,
    user: toRestaurantLoginUser(restaurant),
    needsRegistration: false,
  };
};

/** Last four characters only; the owner already knows the rest. */
const maskTail = (value) => {
  const raw = String(value || "").replace(/\s/g, "");
  if (!raw) return "";
  return raw.length <= 4 ? raw : `${"X".repeat(raw.length - 4)}${raw.slice(-4)}`;
};

/**
 * The restaurant row as the login response shows it. The apps read the tokens
 * and then /restaurant/current; the web keeps this object for its header. It
 * used to be the raw row: Aadhaar, PAN and bank account in full, and every
 * device's push token, sitting in logs and browser storage.
 */
export const toRestaurantLoginUser = (restaurant) => {
  const {
    fcmTokens, fcmTokenMobile, tokenVersion, deletedPhone,
    onboardingFeePaymentSignature, onboardingFeePaymentId,
    aadhaarNumber, panNumber, accountNumber,
    ...rest
  } = restaurant;
  return {
    ...rest,
    aadhaarNumber: maskTail(aadhaarNumber),
    panNumber: maskTail(panNumber),
    accountNumber: maskTail(accountNumber),
  };
};

export const requestDeliveryOtp = async (phone) => {
  if (!phone) {
    throw new ValidationError("Phone is required");
  }
  // Sign-up switched off: an unknown number gets "Account not found" and no SMS.
  await assertDeliveryLoginAllowed(phone);
  const otp = await createOrUpdateOtp(phone);
  // Only expose OTP in response when in default/dev mode — never in production with real SMS
  // Only with the fixed test OTP switched on (USE_DEFAULT_OTP), where the code
  // is no secret anyway. It used to be returned whenever NODE_ENV was not
  // "production": on staging, or a mistyped NODE_ENV, anyone could read any
  // account's login code from the response.
  const shouldExposeOtp = config.useDefaultOtp;
  return shouldExposeOtp ? { otp } : {};
};

const normalizePhoneForDelivery = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.slice(-10) || null;
};

// The register form sends registrationToken back as proof this phone passed OTP.
// Dynamic import: delivery.service sits above core/auth in the import graph.
const riderNeedsRegistration = async (phone) => {
  const { signRiderRegistrationToken } = await import("../../modules/food/delivery/services/delivery.service.js");
  return { needsRegistration: true, phone, registrationToken: signRiderRegistrationToken(phone) };
};

export const verifyDeliveryOtpAndLogin = async (phone, otp, fcmToken, platform) => {
  const result = await verifyOtp(phone, otp);
  if (!result.valid) {
    throw new AuthError(result.reason || "OTP verification failed");
  }

  const normalized = normalizePhoneForDelivery(phone);
  const deliverySignupOpen = await isDeliverySelfOnboardingOpen();
  if (!normalized) {
    if (!deliverySignupOpen) throw new NotFoundError(DELIVERY_NOT_FOUND);
    return riderNeedsRegistration(phone);
  }

  const deliveryPartner = await prisma.foodDeliveryPartner.findFirst({
    where: {
      OR: [{ phone: normalized }, { phone: { endsWith: normalized } }],
    },
  });

  if (!deliveryPartner) {
    // An OTP sent before sign-up was switched off still can't open the form.
    if (!deliverySignupOpen) throw new NotFoundError(DELIVERY_NOT_FOUND);
    return riderNeedsRegistration(phone);
  }

  // Update FCM token if provided - CRITICAL: do this BEFORE returning pendingApproval
  // so we can notify them when approved.
  if (fcmToken) {
    await saveLoginFcmToken({
      ownerType: ROLES.DELIVERY_PARTNER,
      ownerId: deliveryPartner.id,
      fcmToken,
      platform,
      ownerDoc: deliveryPartner,
    });
  }

  if (deliveryPartner.status === "deactivated") {
    // A blocked rider must be told so, not that they are awaiting approval.
    return {
      pendingApproval: true,
      isRejected: false,
      isBlocked: true,
      rejectionReason: null,
      banReason: deliveryPartner.banReason || null,
      message: await blockedAccountMessage(deliveryPartner.banReason),
    };
  }

  if (deliveryPartner.status && deliveryPartner.status !== "approved") {
    const isRejected = deliveryPartner.status === "rejected";
    return {
      // A session limited to their own status (auth.middleware), so the app
      // can stay on the status screen and refresh it instead of signing out.
      ...(await issueDeliverySession(deliveryPartner.id)),
      user: deliveryPartner,
      pendingApproval: true,
      isRejected,
      isBlocked: false,
      rejectionReason: isRejected ? deliveryPartner.rejectionReason : null,
      message:
        isRejected
          ? (deliveryPartner.rejectionReason 
              ? `Your account was rejected: ${deliveryPartner.rejectionReason}`
              : "Your delivery account was not approved. Please contact support.")
          : "Your account is pending admin verification. You will be notified once approved.",
    };
  }

  return {
    ...(await issueDeliverySession(deliveryPartner.id)),
    user: deliveryPartner,
    needsRegistration: false,
  };
};

/**
 * Signs a rider in on this device (single-device: bumps the version, so the
 * previous phone is signed out). Also used for riders who are not approved yet:
 * auth.middleware limits their session to their own status.
 */
export const issueDeliverySession = async (partnerId) => {
  const payload = {
    userId: partnerId,
    role: ROLES.DELIVERY_PARTNER,
    tokenVersion: await bumpTokenVersion(prisma.foodDeliveryPartner, partnerId),
  };
  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);
  const ttlMs = ms(config.jwtRefreshExpiresIn || "7d");
  const expiresAt = new Date(Date.now() + ttlMs);

  await prisma.foodRefreshToken.create({
    data: {
    userId: partnerId,
    token: refreshToken,
    expiresAt,
    },
  });

  return { accessToken, refreshToken };
};

/**
 * A restaurant keeps at most MAX_RESTAURANT_DEVICES sessions (one per
 * signed-in phone). The oldest beyond that is dropped: that phone
 * can no longer refresh and signs out when its short-lived access token ends.
 */
const keepNewestRestaurantSessions = async (restaurantId) => {
  const sessions = await prisma.foodRefreshToken.findMany({
    where: { userId: String(restaurantId) },
    orderBy: { createdAt: "desc" },
    select: { id: true, token: true },
  });
  // One phone has many rows: every refresh adds one under the same session id.
  // Counting rows signed out other phones because one had been busy.
  const jwt = (await import("jsonwebtoken")).default;
  const kept = new Set();
  const extra = sessions.filter((s) => {
    const key = jwt.decode(s.token)?.sid || s.id;
    if (kept.size < MAX_RESTAURANT_DEVICES) kept.add(key);
    return !kept.has(key);
  }).map((s) => s.id);
  if (extra.length) await prisma.foodRefreshToken.deleteMany({ where: { id: { in: extra } } });
};

/**
 * "Log out all devices" for a restaurant: every phone's session and push token
 * goes, and the version moves so no access token already out there still works.
 */
export const logoutAllRestaurantDevices = async (restaurantId) => {
  const id = String(restaurantId || "");
  if (!id) throw new ValidationError("Restaurant id is required");
  const restaurant = await prisma.foodRestaurant.findUnique({ where: { id }, select: { id: true } });
  if (!restaurant) throw new NotFoundError("Restaurant not found");

  await bumpTokenVersion(prisma.foodRestaurant, id);
  const { count } = await prisma.foodRefreshToken.deleteMany({ where: { userId: id } });
  await prisma.$executeRawUnsafe(
    `UPDATE "food_restaurants" SET "fcmTokens" = '{}', "fcmTokenMobile" = '{}', "updatedAt" = now() WHERE "id" = $1`,
    id,
  );
  return { loggedOutSessions: count };
};

/**
 * A rider who signs out must not stay "online" (and keep getting offers) nor
 * keep this phone's pushes. The shift is closed the way going offline closes
 * it (updateDeliveryAvailability / closeOpenSessions in delivery.service).
 * The sent fcmToken was already detached everywhere; without one, the mobile
 * token goes (a rider is single-device).
 */
const signOutRider = async (riderId, fcmToken) => {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.foodDeliveryPartner.update({
        where: { id: riderId },
        data: { availabilityStatus: "offline", ...(fcmToken ? {} : { fcmTokenMobile: [] }) },
      });
      const open = await tx.foodDeliveryPartnerSession.findMany({
        where: { deliveryPartnerId: riderId, wentOfflineAt: null },
        select: { id: true, wentOnlineAt: true },
      });
      for (const session of open) {
        await tx.foodDeliveryPartnerSession.update({
          where: { id: session.id },
          data: {
            wentOfflineAt: now,
            durationMinutes: Math.max(0, Math.round((now - new Date(session.wentOnlineAt)) / 60000)),
            closedBySystem: false,
          },
        });
      }
    });
  } catch (err) {
    logger.warn(`Could not sign rider ${riderId} out cleanly: ${err?.message || err}`);
  }
};

export const logout = async (refreshToken, fcmToken, platform) => {
  // 1. Remove specific FCM token from ALL collections if provided
  if (fcmToken) {
    try {
      await detachFirebaseDeviceTokenEverywhere(fcmToken);
    } catch (err) {
      logger.warn({ err }, "Failed to remove FCM token from all collections during logout");
    }
  }

  if (!refreshToken) return { invalidated: false };

  // 2. End the session. Every refresh mints a new token and leaves the old one
  // valid, so deleting only the presented token left its siblings working.
  // Tokens carry the login's session id (sid): all of that session's go.
  const stored = await prisma.foodRefreshToken.findUnique({ where: { token: refreshToken } });
  if (!stored) return { invalidated: false };
  const jwt = (await import("jsonwebtoken")).default;
  const claims = jwt.decode(refreshToken) || {};
  if (claims.role === ROLES.DELIVERY_PARTNER) await signOutRider(stored.userId, fcmToken);
  let ids = [stored.id];
  if (claims.sid) {
    const siblings = await prisma.foodRefreshToken.findMany({
      where: { userId: stored.userId },
      select: { id: true, token: true },
    });
    ids = siblings.filter((t) => jwt.decode(t.token)?.sid === claims.sid).map((t) => t.id);
  } else if (SINGLE_DEVICE_ROLES.has(claims.role)) {
    // Issued before sessions had an id; a single-device account has one session.
    ids = (await prisma.foodRefreshToken.findMany({ where: { userId: stored.userId }, select: { id: true } }))
      .map((t) => t.id);
  }
  const deleted = await prisma.foodRefreshToken.deleteMany({ where: { id: { in: ids } } });
  return { invalidated: deleted.count > 0 };
};

export const getProfile = async (userId, role) => {
  if (!userId || !role) {
    throw new AuthError("Invalid token payload");
  }
  let profile = null;
  const id = userId;

  switch (role) {
    case ROLES.USER:
      profile = await prisma.foodUser.findUnique({ where: { id } });
      break;
    case ROLES.ADMIN:
      profile = await prisma.foodAdmin.findUnique({
        where: { id },
        // Never hand the password hash back to a caller.
        omit: { password: true },
      });
      if (profile) {
        profile.effectivePermissions = profile.adminType === "super_admin"
          ? ADMIN_FULL_PERMISSIONS
          : sanitizeAdminPermissions(profile.permissions || {});
        profile.scope = describeScope(await loadAdminScope(profile));
      }
      break;
    case ROLES.RESTAURANT:
      {
        const doc = await prisma.foodRestaurant.findUnique({ where: { id } });
        if (!doc) break;

        const location =
          doc.addressLine1 ||
          doc.addressLine2 ||
          doc.area ||
          doc.city ||
          doc.state ||
          doc.pincode ||
          doc.landmark
            ? {
                addressLine1: doc.addressLine1 || "",
                addressLine2: doc.addressLine2 || "",
                area: doc.area || "",
                city: doc.city || "",
                state: doc.state || "",
                pincode: doc.pincode || "",
                landmark: doc.landmark || "",
              }
            : null;

        const menuImages = Array.isArray(doc.menuImages)
          ? doc.menuImages
              .map((m) => (m && (typeof m === "string" ? m : m.url)) || null)
              .filter(Boolean)
              .map((url) => ({ url, publicId: null }))
          : [];

        profile = {
          id: doc._id,
          _id: doc._id,
          // Frontend expects "name" and "location" for restaurant screens.
          name: doc.restaurantName || "",
          restaurantName: doc.restaurantName || "",
          cuisines: Array.isArray(doc.cuisines) ? doc.cuisines : [],
          location,
          ownerName: doc.ownerName || "",
          ownerEmail: doc.ownerEmail || "",
          ownerPhone: doc.ownerPhone || "",
          primaryContactNumber: doc.primaryContactNumber || "",
          profileImage: doc.profileImage ? { url: doc.profileImage } : null,
          menuImages,
          coverImages: [],
          openingTime: doc.openingTime || null,
          closingTime: doc.closingTime || null,
          openDays: Array.isArray(doc.openDays) ? doc.openDays : [],
          status: doc.status || null,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          // These fields may not exist yet in DB, keep stable defaults for UI.
          rating: typeof doc.rating === "number" ? doc.rating : 0,
          totalRatings:
            typeof doc.totalRatings === "number" ? doc.totalRatings : 0,
        };
      }
      break;
    case ROLES.DELIVERY_PARTNER: {
      const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id } });
      if (!partner) break;
      const deliveryId = riderDisplayId(partner.id);
      profile = {
        ...partner,
        email: partner.email || null,
        deliveryId,
        // Decimal column: a string in JSON otherwise.
        rating: Number(partner.rating) || 0,
        status: partner.status === "rejected" ? "blocked" : partner.status,
        profileImage: partner.profilePhoto
          ? { url: partner.profilePhoto }
          : null,
        documents: {
          aadhar:
            partner.aadharPhoto || partner.aadharNumber
              ? {
                  number: partner.aadharNumber || null,
                  document: partner.aadharPhoto || null,
                }
              : null,
          pan:
            partner.panPhoto || partner.panNumber
              ? {
                  number: partner.panNumber || null,
                  document: partner.panPhoto || null,
                }
              : null,
          drivingLicense: partner.drivingLicensePhoto || partner.drivingLicenseNumber
            ? {
                number: partner.drivingLicenseNumber || null,
                document: partner.drivingLicensePhoto || null,
              }
            : null,
          bankDetails:
            partner.bankAccountHolderName ||
            partner.bankAccountNumber ||
            partner.bankIfscCode ||
            partner.bankName ||
            partner.upiId ||
            partner.upiQrCode
              ? {
                  accountHolderName: partner.bankAccountHolderName || null,
                  accountNumber: partner.bankAccountNumber || null,
                  ifscCode: partner.bankIfscCode || null,
                  bankName: partner.bankName || null,
                  upiId: partner.upiId || null,
                  upiQrCode: partner.upiQrCode || null,
                }
              : null,
        },
        location:
          partner.address || partner.city || partner.state
            ? {
                addressLine1: partner.address,
                city: partner.city,
                state: partner.state,
              }
            : null,
        vehicle:
          partner.vehicleType || partner.vehicleName || partner.vehicleNumber
            ? {
                type: partner.vehicleType,
                brand: partner.vehicleName,
                model: partner.vehicleName,
                number: partner.vehicleNumber,
              }
            : null,
      };
      break;
    }
    default:
      throw new AuthError("Unknown role");
  }

  if (!profile) {
    throw new AuthError("Profile not found");
  }
  return { user: profile };
};

const ADMIN_SERVICES_ALLOWED = ["food", "quickCommerce", "taxi"];

/** Update admin profile (name, email, phone, profileImage). Only for ADMIN role. */
export const updateAdminProfile = async (userId, body) => {
  if (!userId) {
    throw new AuthError("Invalid token payload");
  }
  const admin = await prisma.foodAdmin.findUnique({ where: { id: String(userId) } });
  if (!admin) {
    throw new AuthError("Profile not found");
  }

  const patch = {};
  if (body.name !== undefined) patch.name = String(body.name || "").trim();
  if (body.email !== undefined) {
    const normalizedEmail = String(body.email || "")
      .trim()
      .toLowerCase();
    if (!normalizedEmail) {
      throw new ValidationError("Email is required");
    }

    const emailRegex = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9\-]+(?:\.[a-zA-Z0-9\-]+)*\.[a-zA-Z]{2,10}$/;
    if (!emailRegex.test(normalizedEmail) || normalizedEmail.includes("..")) {
      throw new ValidationError("Invalid email format");
    }

    const domain = normalizedEmail.split("@")[1];
    const segments = domain ? domain.split(".") : [];
    if (segments.length >= 2 && segments[segments.length - 1] === segments[segments.length - 2]) {
      throw new ValidationError("Invalid email domain (repeated segments)");
    }

    if (normalizedEmail !== admin.email) {
      const duplicateAdmin = await prisma.foodAdmin.findFirst({
        where: { id: { not: admin.id }, email: normalizedEmail },
        select: { id: true },
      });
      if (duplicateAdmin) {
        throw new ValidationError("Email is already in use");
      }
    }
    patch.email = normalizedEmail;
  }
  if (body.phone !== undefined) patch.phone = String(body.phone || "").trim();
  if (body.profileImage !== undefined)
    patch.profileImage = String(body.profileImage || "").trim();

  // Normalise servicesAccess so legacy values (e.g. 'zomato') cannot fail the
  // enum on write.
  const services = Array.isArray(admin.servicesAccess)
    ? admin.servicesAccess.filter((v) => ADMIN_SERVICES_ALLOWED.includes(v))
    : [];
  patch.servicesAccess = services.length ? services : ["food"];

  const profile = await prisma.foodAdmin.update({
    where: { id: admin.id },
    data: patch,
    omit: { password: true },
  });
  return { user: profile };
};

/** Change admin password. Only for ADMIN role. */
export const changeAdminPassword = async (
  userId,
  currentPassword,
  newPassword,
) => {
  if (!userId) {
    throw new AuthError("Invalid token payload");
  }
  const admin = await prisma.foodAdmin.findUnique({ where: { id: String(userId) } });
  if (!admin) {
    throw new AuthError("Profile not found");
  }
  const isMatch = await compareAdminPassword(currentPassword, admin.password);
  if (!isMatch) {
    throw new AuthError("Current password is incorrect");
  }
  if (!newPassword || String(newPassword).length < 6) {
    throw new ValidationError("New password must be at least 6 characters");
  }
  // Hashed explicitly: the pre('save') hook that used to do this does not exist
  // in Prisma, and a missed call here stores the password in plaintext.
  await prisma.foodAdmin.update({
    where: { id: admin.id },
    data: { password: await hashAdminPassword(newPassword) },
  });

  try {
    const { notifyAdminsSafely } = await import("../../core/notifications/firebase.service.js");
    void notifyAdminsSafely({
      title: "Security Alert: Password Changed 🔐",
      body: `The password for admin account ${admin.email} has been changed. If this was not you, please contact support immediately.`,
      data: {
        type: "security_alert",
        subType: "password_change",
        email: admin.email
      }
    });
  } catch (e) {
    logger.error("Failed to notify admins of password change:", e);
  }

  return { success: true };
};

/** Admin forgot password: request OTP. Only accepts email that is registered as admin. */
export const requestAdminForgotPasswordOtp = async (email) => {
  const normalizedEmail = String(email || "")
    .trim()
    .toLowerCase();
  if (!normalizedEmail) {
    throw new ValidationError("Email is required");
  }

  const generic = {
    success: true,
    message: "If this email is registered, you will receive an OTP shortly.",
  };

  // Same answer whether or not the email is an admin's: saying "not
  // registered" told anyone which addresses to attack.
  const admin = await prisma.foodAdmin.findUnique({ where: { email: normalizedEmail } });
  if (!admin || admin.isDeleted || admin.isActive === false) {
    return generic;
  }

  // Always random. This used to be a fixed 123456 whenever USE_DEFAULT_OTP was
  // on -- which it is in production for the customer/restaurant/rider apps --
  // so anyone who knew an admin's email could reset the password and take
  // over the admin panel. The admin code goes by email, so it never needs the
  // SMS stand-in.
  const otp = String(crypto.randomInt(100000, 1000000));
  const ttlMs = (config.otpExpiryMinutes || 10) * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs);

  // One live reset code per admin email, so requesting a new one replaces the
  // old rather than leaving two valid codes in play.
  await prisma.adminResetOtp.upsert({
    where: { email: normalizedEmail },
    create: { email: normalizedEmail, otp, expiresAt, attempts: 0 },
    update: { otp, expiresAt, attempts: 0 },
  });

  const sent = await sendAdminResetOtpEmail(normalizedEmail, otp);
  if (!sent) {
    logger.warn(`Admin reset OTP could not be emailed to ${normalizedEmail}; check SMTP config.`);
  }

  return generic;
};

/** Admin forgot password: verify OTP and set new password in one call. */
export const resetAdminPasswordWithOtp = async (email, otp, newPassword) => {
  const normalizedEmail = String(email || "")
    .trim()
    .toLowerCase();
  const otpStr = String(otp || "").replace(/\D/g, "");
  if (!normalizedEmail || !otpStr) {
    throw new ValidationError("Email and OTP are required");
  }
  if (!newPassword || String(newPassword).length < 6) {
    throw new ValidationError("New password must be at least 6 characters");
  }

  const record = await prisma.adminResetOtp.findUnique({ where: { email: normalizedEmail } });
  if (!record) {
    throw new AuthError("OTP not found or expired. Please request a new code.");
  }
  if (record.expiresAt < new Date()) {
    await prisma.adminResetOtp.deleteMany({ where: { email: normalizedEmail } });
    throw new AuthError("OTP has expired. Please request a new code.");
  }
  if (record.attempts >= (config.otpMaxAttempts || 5)) {
    throw new AuthError("Too many attempts. Please request a new code.");
  }
  if (record.otp !== otpStr) {
    // Incremented by the database so parallel guesses cannot share one attempt.
    await prisma.adminResetOtp.update({
      where: { id: record.id },
      data: { attempts: { increment: 1 } },
    });
    throw new AuthError("Invalid OTP.");
  }

  const admin = await prisma.foodAdmin.findUnique({ where: { email: normalizedEmail } });
  if (!admin) {
    await prisma.adminResetOtp.deleteMany({ where: { email: normalizedEmail } });
    throw new AuthError("Account not found.");
  }

  await prisma.foodAdmin.update({
    where: { id: admin.id },
    data: { password: await hashAdminPassword(newPassword) },
  });
  // The code is consumed, so it cannot be replayed.
  await prisma.adminResetOtp.deleteMany({ where: { email: normalizedEmail } });

  try {
    const { notifyAdminsSafely } = await import("../../core/notifications/firebase.service.js");
    void notifyAdminsSafely({
      title: "Security Alert: Password Reset Successful 🔐",
      body: `The password for admin account ${admin.email} has been reset via OTP.`,
      data: {
        type: "security_alert",
        subType: "password_reset",
        email: admin.email
      }
    });
  } catch (e) {
    logger.error("Failed to notify admins of password reset:", e);
  }

  return { success: true, message: "Password reset successfully." };
};

/**
 * A rider whose session is refused is about to be logged out by the app, which
 * does not tell the server. Left online, they kept getting order offers on a
 * phone showing the login screen: tap Accept, land on login. Only reached for a
 * token we issued (it was found in food_refresh_tokens), so a forged one cannot
 * take a rider offline.
 */
const takeRiderOfflineOnRefusedSession = async (jwtModule, token) => {
  try {
    const claims = jwtModule.decode(token);
    if (claims?.role !== "DELIVERY_PARTNER" || !isId(String(claims.userId || ""))) return;
    await prisma.foodDeliveryPartner.updateMany({
      where: { id: String(claims.userId), availabilityStatus: "online" },
      data: { availabilityStatus: "offline" },
    });
  } catch (err) {
    logger.warn(`Could not take rider offline on refused session: ${err?.message || err}`);
  }
};

export const refreshAccessToken = async (token) => {
  if (!token) {
    throw new ValidationError("Refresh token is required");
  }

  const stored = await prisma.foodRefreshToken.findUnique({ where: { token } });
  if (!stored) {
    throw new AuthError("Invalid refresh token");
  }

  const jwt = await import("jsonwebtoken");
  let payload;
  try {
    payload = jwt.default.verify(token, config.jwtRefreshSecret);
  } catch {
    await takeRiderOfflineOnRefusedSession(jwt.default, token);
    throw new AuthError("Invalid refresh token");
  }

  // A login without an OTP ends when the admin switches OTPs back on.
  if (payload?.limited && !(await customerOtpIsOff())) {
    await prisma.foodRefreshToken.deleteMany({ where: { token } }).catch(() => {});
    throw new AuthError(OTP_BACK_ON_MESSAGE);
  }

  // If deactivated user, do not issue fresh access tokens (forces logout on client)
  if (payload?.role === "USER") {
    const u = await prisma.foodUser.findUnique({
      where: { id: String(payload.userId) },
      select: { isActive: true, banReason: true },
    });
    if (!u) {
      throw new AuthError("User account is deactivated");
    }
    if (u.isActive === false) {
      // Same words as the login screen, so the app can show why.
      throw blockedAccountError(AuthError, await blockedAccountMessage(u.banReason), u.banReason);
    }
  }

  // A removed or switched-off admin gets no new access token (the refresh used
  // to slide forever, so a deleted sub-admin stayed signed in).
  if (payload?.role === "ADMIN") {
    const admin = await prisma.foodAdmin.findUnique({
      where: { id: String(payload.userId) },
      select: { isActive: true, isDeleted: true },
    });
    if (!admin || admin.isDeleted || admin.isActive === false) {
      await prisma.foodRefreshToken.deleteMany({ where: { token } }).catch(() => {});
      throw new AuthError("Your admin account is no longer active");
    }
  }

  // Carry the session version forward, and refuse a refresh from a device that has
  // already been replaced. Without this, an evicted device could mint itself a
  // brand-new access token from its still-valid refresh token and stay signed in.
  const sessionDelegate = {
    USER: () => prisma.foodUser,
    RESTAURANT: () => prisma.foodRestaurant,
    DELIVERY_PARTNER: () => prisma.foodDeliveryPartner,
  }[payload?.role];

  let tokenVersion = payload?.tokenVersion;
  if (sessionDelegate) {
    const owner = await sessionDelegate().findUnique({
      where: { id: String(payload.userId) },
      select: { tokenVersion: true, deletedAt: true, ...(payload.role === "RESTAURANT" ? { status: true } : {}) },
    });
    if (!owner || owner.deletedAt) throw new AuthError("This account has been deleted");
    if (payload.role === "RESTAURANT" && owner.status === "rejected") {
      throw new AuthError(RESTAURANT_REJECTED_MESSAGE);
    }
    const stored = Number(owner?.tokenVersion) || 0;
    if (tokenVersion !== undefined && Number(tokenVersion) !== stored) {
      await takeRiderOfflineOnRefusedSession(jwt.default, token);
      throw new AuthError(
        'You have been signed out because this account was used on another device',
      );
    }
    tokenVersion = stored;
  }

  const claims = {
    userId: payload.userId,
    role: payload.role,
    ...(tokenVersion !== undefined ? { tokenVersion } : {}),
    ...(payload.adminType ? { adminType: payload.adminType } : {}),
    // Must survive every refresh, or a limited login would turn into a full one.
    ...(payload.limited ? { limited: true, sid: payload.sid } : {}),
  };
  const newAccessToken = signAccessToken(claims);

  // A sliding session: every refresh hands out a fresh refresh token, so
  // someone who uses the app stays signed in. The same token used to come back,
  // and it hard-expired 7 days after the OTP login -- riders were logged out
  // mid-shift (often right as they tapped Accept). The old token is left valid
  // until its own expiry, so an app that does not store the new one, or two
  // requests refreshing at once, are not logged out by this.
  const refreshToken = signRefreshToken({ ...claims, ...(payload.sid ? { sid: payload.sid } : {}) });
  await prisma.foodRefreshToken.create({
    data: {
      userId: String(payload.userId),
      token: refreshToken,
      expiresAt: new Date(Date.now() + ms(config.jwtRefreshExpiresIn || "7d")),
      device: stored.device,
      ipAddress: stored.ipAddress,
    },
  });

  return { accessToken: newAccessToken, refreshToken };
};
