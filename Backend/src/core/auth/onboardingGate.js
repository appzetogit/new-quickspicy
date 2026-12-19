import { prisma } from '../../config/prisma.js';
import { ForbiddenError, NotFoundError } from './errors.js';
import { FEATURE_KEYS, isFeatureEnabled } from '../../modules/food/admin/services/featureSettings.service.js';

/**
 * Whether restaurants and riders may sign themselves up.
 *
 * Two admin switches (Feature Settings). When one is off, a phone number with
 * no account is told "Account not found" -- at the OTP request, so no SMS is
 * spent on it, and again at verify for an OTP sent before the switch went off
 * -- and the register endpoints refuse. Existing accounts are never affected:
 * every check here only fires when there is no account for the number.
 *
 * The messages are shown as-is by the shipped restaurant and rider apps.
 */

export const RESTAURANT_NOT_FOUND = 'Account not found. Please contact Quick Spicy to register your restaurant.';
export const DELIVERY_NOT_FOUND = 'Account not found. Please contact Quick Spicy to join as a delivery partner.';

export const isRestaurantSelfOnboardingOpen = () =>
    isFeatureEnabled(FEATURE_KEYS.RESTAURANT_SELF_ONBOARDING, true);

export const isDeliverySelfOnboardingOpen = () =>
    isFeatureEnabled(FEATURE_KEYS.DELIVERY_SELF_ONBOARDING, true);

const digitsOf = (phone) => String(phone || '').replace(/\D/g, '');

/**
 * The restaurant a phone number logs in as. Owner phone or primary contact,
 * matched exactly, as digits, or by the last 10 digits -- onboarding and OTP
 * login store country codes differently.
 *
 * One number can match several restaurants (an outlet's owner is another's
 * contact, or an old outlet was switched off): a live one wins over a pending,
 * rejected or deleted one, then the one it is the owner phone of, then the
 * oldest. It used to be whichever row came first, which could be a rejected
 * one, locking the owner out of their live restaurant.
 */
export async function findRestaurantByPhone(phone) {
    const digits = digitsOf(phone);
    const last10 = digits.slice(-10);
    const candidates = [phone, digits, last10].filter(Boolean);
    const on = (field) => [
        { [field]: { in: candidates } },
        ...(last10 ? [{ [field]: { endsWith: last10 } }] : []),
    ];
    if (!candidates.length) return null;
    const rows = await prisma.foodRestaurant.findMany({
        where: { OR: [...on('ownerPhone'), ...on('primaryContactNumber')] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const rank = (r) => {
        const state = r.deletedAt ? 3 : { approved: 0, pending: 1 }[r.status] ?? 2;
        return state * 2 + (digitsOf(r.ownerPhone).slice(-10) === last10 ? 0 : 1);
    };
    return rows.sort((a, b) => rank(a) - rank(b))[0] || null;
}

/** The rider a phone number logs in as (last 10 digits). */
export function findDeliveryPartnerByPhone(phone) {
    const normalized = digitsOf(phone).slice(-10);
    if (!normalized) return null;
    return prisma.foodDeliveryPartner.findFirst({
        where: { OR: [{ phone: normalized }, { phone: { endsWith: normalized } }] },
    });
}

/** Before an OTP is sent: an unknown number is refused while sign-up is off. */
export async function assertRestaurantLoginAllowed(phone) {
    if (await isRestaurantSelfOnboardingOpen()) return;
    if (await findRestaurantByPhone(phone)) return;
    throw new NotFoundError(RESTAURANT_NOT_FOUND);
}

export async function assertDeliveryLoginAllowed(phone) {
    if (await isDeliverySelfOnboardingOpen()) return;
    if (await findDeliveryPartnerByPhone(phone)) return;
    throw new NotFoundError(DELIVERY_NOT_FOUND);
}

/** The register endpoints themselves, so the login screen can't be skipped. */
export async function assertRestaurantSignupOpen() {
    if (!(await isRestaurantSelfOnboardingOpen())) throw new ForbiddenError(RESTAURANT_NOT_FOUND);
}

export async function assertDeliverySignupOpen() {
    if (!(await isDeliverySelfOnboardingOpen())) throw new ForbiddenError(DELIVERY_NOT_FOUND);
}
