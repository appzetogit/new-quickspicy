import { applyAppPricing } from '../../pricing/priceRules.service.js';
import { logger } from '../../../../utils/logger.js';
import { realOrdersOf, usableStageOffers } from '../../user/services/orderStageOffers.service.js';
import { offerValue, offersOnOrder, usedAnyCode } from '../../shared/orderOffers.js';
import { prisma } from '../../../../config/prisma.js';
import { isId, restaurantDisplayId } from '../../../../utils/helpers.js';
import { uploadImageBuffer } from '../../../../services/cloudinary.service.js';
import { normalizeMediaUrlForStorage } from '../../../../services/storage.service.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import { hasSignupVerification, consumeSignupVerification } from '../../../../core/otp/otp.service.js';
import { PAN_REGEX, GSTIN_REGEX, toFssaiExpiry, assertValidTimeOrBlank } from '../validators/restaurant.validator.js';
import { findZoneForPoint } from '../../shared/zone.service.js';
import { mainZoneIdOf } from '../../shared/zoneHierarchy.js';
import { fssaiListingFilter } from './fssaiExpiry.service.js';
import { extractBankChange, requestBankChange, getPendingBankChange } from './bankChange.service.js';
import { splitHeld, requestProfileChange, getOpenProfileChange, pendingChangesOf } from './profileChange.service.js';
import { restaurantIdsMatchingCuisine } from '../../shared/restaurantQuery.util.js';
import { fromRestaurantLocation, toRestaurant } from '../restaurant.mapper.js';
import { attachOutletTimingsToRestaurants } from './outletTimings.service.js';
import { getRestaurantOperationalStatus, withOpenStatus } from '../helpers/restaurantAvailability.helper.js';
import { slugifyRestaurantName } from '../../shared/restaurantSlug.js';
import { restaurantIdForFormerSlug } from './restaurantLookup.helper.js';
import { openFirst } from '../../shared/openFirst.js';
import { verticalFilterFromQuery } from '../../shared/verticals.js';
import { otherOutletCounts } from './outlets.service.js';
import {
    calculateDistanceKm,
    normalizeRestaurantLocation,
} from '../../shared/geo.utils.js';
import { getRestaurantSubscriptionSettings } from '../../admin/services/admin.service.js';
import { GST_RATE } from './subscriptionPlan.service.js';
import { activeOnlineGateway } from '../../../../core/payments/gateway.js';
import { confirmCashfreePayment, createCashfreeOrder } from '../../../../core/payments/cashfree.service.js';
import { badgeFields, loadHighlightBadges } from '../../admin/services/highlightBadge.service.js';
import { toPackagingCharge } from '../../admin/services/adminRestaurantWrite.helpers.js';
import {
    createRazorpayOrder,
    getRazorpayKeyId,
    isRazorpayConfigured,
    confirmRazorpayPayment,
} from '../../orders/helpers/razorpay.helper.js';
// One rule decides who a restaurant is visible to and who it will accept an
// order from, so the feed reads it from the same place order pricing does.
import { restaurantsInReach, outOfRangeMessage, zoneForCustomer } from '../../shared/deliveryRadius.js';
import {
    checkSchedule,
    normalizeDiscountType,
    describeConditions,
    describeDiscount,
    offerLifecycle,
    offerCoversZone,
    isZoneRestricted,
} from '../../shared/offerRules.js';

/** zoneId -> cityId for the given zones, one query. */
const cityIdsOfZones = async (zoneIds = []) => {
    const ids = [...new Set(zoneIds.map((id) => String(id || '')).filter(isId))];
    if (!ids.length) return new Map();
    const rows = await prisma.foodZone.findMany({ where: { id: { in: ids } }, select: { id: true, cityId: true } });
    return new Map(rows.map((z) => [z.id, z.cityId || null]));
};

const normalizeName = (value) =>
    String(value || '')
        .trim()
        .toLowerCase()
        .replace(/-/g, ' ')
        .replace(/\s+/g, ' ');

const normalizePhone = (value) => {
    const digits = String(value || '').replace(/\D/g, '').slice(-15);
    return {
        digits: digits || '',
        last10: digits ? digits.slice(-10) : ''
    };
};

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const normalizeDayName = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const exact = DAY_NAMES.find((d) => d.toLowerCase() === raw.toLowerCase());
    if (exact) return exact;
    const abbr = raw.slice(0, 3).toLowerCase();
    return DAY_NAMES.find((d) => d.toLowerCase().startsWith(abbr)) || null;
};


const normalizeRatingValue = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(5, Number(numeric.toFixed(1))));
};

const normalizeTotalRatingsValue = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.floor(numeric));
};

const toUrl = (v) => {
    const raw = (v && (typeof v === 'string' ? v : v.url)) ? (typeof v === 'string' ? v : v.url) : '';
    return normalizeMediaUrlForStorage(raw);
};

const normalizeRestaurantTime = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';

    const toHHMM = (hour, minute) => {
        const h = Number(hour);
        const m = Number(minute);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
        if (h < 0 || h > 23 || m < 0 || m > 59) return '';
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    };

    // HH:mm / H:mm
    const hhmm = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) return toHHMM(hhmm[1], hhmm[2]);

    // hh:mm AM/PM
    const ampm = raw.match(/^(\d{1,2}):(\d{2})\s*([AaPp][Mm])$/);
    if (ampm) {
        let hour = Number(ampm[1]);
        const minute = Number(ampm[2]);
        const period = ampm[3].toUpperCase();
        if (!Number.isFinite(hour) || !Number.isFinite(minute)) return '';
        if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return '';
        if (period === 'AM') hour = hour === 12 ? 0 : hour;
        if (period === 'PM') hour = hour === 12 ? 12 : hour + 12;
        return toHHMM(hour, minute);
    }

    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
        return toHHMM(parsed.getHours(), parsed.getMinutes());
    }

    return '';
};

const extractRecommendedItems = (sections) => {
    const recommended = [];
    if (!Array.isArray(sections)) return recommended;

    for (const section of sections) {
        if (!section) continue;

        // Items in main section
        if (Array.isArray(section.items)) {
            for (const item of section.items) {
                if (item && (item.isRecommended === true || item.isRecommended === 'true')) {
                    recommended.push({
                        id: item.id || item._id,
                        name: item.name || 'Unnamed Item',
                        price: item.price || item.featuredPrice || 0,
                        image: item.image || item.profileImage || ''
                    });
                }
                if (recommended.length >= 10) return recommended;
            }
        }

        // Items in subsections
        if (Array.isArray(section.subsections)) {
            for (const sub of section.subsections) {
                if (!sub || !Array.isArray(sub.items)) continue;
                for (const item of sub.items) {
                    if (item && (item.isRecommended === true || item.isRecommended === 'true')) {
                        recommended.push({
                            id: item.id || item._id,
                            name: item.name || 'Unnamed Item',
                            price: item.price || item.featuredPrice || 0,
                            image: item.image || item.profileImage || ''
                        });
                    }
                    if (recommended.length >= 10) return recommended;
                }
            }
        }
    }
    return recommended;
};

const timeToMinutes = (value) => {
    const normalized = normalizeRestaurantTime(value);
    if (!normalized) return null;
    const [h, m] = normalized.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return h * 60 + m;
};

const parseEstimatedDeliveryMinutes = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const matches = raw.match(/\d+/g);
    if (!matches || !matches.length) return null;
    const numbers = matches.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
    if (!numbers.length) return null;
    return Math.round(numbers[numbers.length - 1]);
};

const buildActivePublicOfferFilter = (now = new Date()) => {
    // An offer ending "today" stays claimable all day, so the end bound is
    // compared against midnight rather than the current time.
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    return {
        status: 'active',
        showInCart: true,
        AND: [
            { OR: [{ startDate: null }, { startDate: { lte: now } }] },
            { OR: [{ endDate: null }, { endDate: { gte: startOfToday } }] },
            {
                OR: [
                    { usageLimit: null },
                    // 0 means unlimited, not "exhausted".
                    { usageLimit: 0 },
                    // Was a Mongo $expr comparing two fields. Prisma expresses
                    // it as a field reference, so it still resolves in the
                    // database rather than by fetching every offer.
                    { usedCount: { lt: prisma.foodOffer.fields.usageLimit } },
                ],
            },
        ],
    };
};

const formatRestaurantOfferSummary = (offer) => {
    if (!offer) return '';

    const discountType = offer.discountType;
    const discountValue = Number(offer.discountValue) || 0;
    const minOrderValue = Number(offer.minOrderValue) || 0;

    let summary = '';
    // Prisma's spelling is flat_price: compared with 'flat-price', a ₹75 coupon
    // was advertised on the card as "75% OFF".
    if (normalizeDiscountType(discountType) === 'free_delivery') {
        summary = 'Free delivery';
    } else if (normalizeDiscountType(discountType) === 'flat_price') {
        summary = `Flat ₹${discountValue} OFF`;
    } else {
        summary = `${discountValue}% OFF`;
        const maxDiscount = Number(offer.maxDiscount);
        if (Number.isFinite(maxDiscount) && maxDiscount > 0) {
            summary += ` up to ₹${maxDiscount}`;
        }
    }

    if (minOrderValue > 0) {
        summary += ` above ₹${minOrderValue}`;
    }

    return summary.trim();
};

const attachPublicOffersToRestaurants = async (restaurants = []) => {
    if (!Array.isArray(restaurants) || restaurants.length === 0) return restaurants;

    const idOf = (restaurant) =>
        String(restaurant?.id || restaurant?._id || restaurant?.restaurantId || '');

    const restaurantIds = restaurants.map(idOf).filter(isId);

    if (!restaurantIds.length) {
        return restaurants.map((restaurant) => ({
            ...restaurant,
            activeOffers: [],
            offerCount: 0,
        }));
    }

    const activeOfferFilter = buildActivePublicOfferFilter();
    const offers = await prisma.foodOffer.findMany({
        where: {
            ...activeOfferFilter,
            // Cards are the same for everyone: a coupon issued to named
            // customers is not advertised on them.
            customerScope: { not: 'specific' },
            AND: [
                ...activeOfferFilter.AND,
                // Second- and third-order offers are only for who unlocked them.
                { OR: [{ orderStage: null }, { orderStage: 1 }] },
                {
                    OR: [
                        { restaurantScope: 'all' },
                        { restaurantId: { in: restaurantIds } },
                        // hasSome, not `in`: restaurantIds is an array column,
                        // and the question is whether it overlaps this page.
                        { restaurantIds: { hasSome: restaurantIds } },
                    ],
                },
            ],
        },
        select: {
            id: true, couponCode: true, discountType: true, discountValue: true,
            minOrderValue: true, maxDiscount: true,
            restaurantScope: true, restaurantId: true, restaurantIds: true,
            zoneIds: true, cityIds: true,
            activeDays: true, activeFromTime: true, activeToTime: true,
        },
        orderBy: { createdAt: 'desc' },
    }).then((rows) => rows.filter((o) => checkSchedule(o).ok)); // as the offers list: not outside its days and hours

    // Zone/city-limited offers only show on cards of restaurants in that area.
    const zoneOfRestaurant = new Map();
    const cityOfZone = new Map();
    const mainOfZone = new Map();
    if (offers.some(isZoneRestricted)) {
        const rows = await prisma.foodRestaurant.findMany({
            where: { id: { in: restaurantIds } },
            select: { id: true, zoneId: true },
        });
        for (const r of rows) zoneOfRestaurant.set(r.id, r.zoneId || null);
        for (const [z, c] of await cityIdsOfZones(rows.map((r) => r.zoneId))) cityOfZone.set(z, c);
        for (const r of rows) if (r.zoneId) mainOfZone.set(r.zoneId, await mainZoneIdOf(r.zoneId));
    }
    const offerFitsRestaurant = (offer, restaurantId) => {
        if (!isZoneRestricted(offer)) return true;
        const zoneId = zoneOfRestaurant.get(restaurantId) || null;
        return offerCoversZone(offer, zoneId, zoneId ? cityOfZone.get(zoneId) : null, zoneId ? mainOfZone.get(zoneId) : null);
    };

    const globalOfferSummaries = [];
    const selectedOfferMap = new Map();

    for (const offer of offers) {
        const summary = formatRestaurantOfferSummary(offer);
        if (!summary) continue;

        const payload = {
            id: offer.id,
            couponCode: offer.couponCode || '',
            summary,
            discountType: offer.discountType,
            // Decimal columns, so each is converted rather than handed to the
            // client as a string.
            discountValue: Number(offer.discountValue) || 0,
            minOrderValue: Number(offer.minOrderValue) || 0,
            maxDiscount: Number.isFinite(Number(offer.maxDiscount)) ? Number(offer.maxDiscount) : null,
            restaurantScope: offer.restaurantScope,
        };

        // Kept off the response; used to drop zone-limited offers per card.
        Object.defineProperty(payload, '__offer', { value: offer, enumerable: false });

        if (offer.restaurantScope === 'all') {
            globalOfferSummaries.push(payload);
            continue;
        }

        const eligibleIds = new Set(
            [...(offer.restaurantIds || []), offer.restaurantId]
                .map((id) => String(id || ''))
                .filter(Boolean)
        );

        for (const restaurantId of eligibleIds) {
            if (!selectedOfferMap.has(restaurantId)) selectedOfferMap.set(restaurantId, []);
            selectedOfferMap.get(restaurantId).push(payload);
        }
    }

    return restaurants.map((restaurant) => {
        const restaurantId = idOf(restaurant);
        const combinedOffers = [
            ...globalOfferSummaries,
            ...(selectedOfferMap.get(restaurantId) || []),
        ].filter((o) => offerFitsRestaurant(o.__offer, restaurantId));
        // A restaurant can be named both directly and by an all-restaurants
        // offer; the card must not show the same coupon twice.
        const dedupedOffers = [...new Map(combinedOffers.map((o) => [o.id, o])).values()];

        return { ...restaurant, activeOffers: dedupedOffers, offerCount: dedupedOffers.length };
    });
};

/**
 * Aadhaar, shown as the last four digits only.
 *
 * It is the most sensitive identifier the platform stores, and a profile
 * response is fetched on nearly every restaurant screen -- an unmasked number
 * would sit in browser caches, proxy logs and error reports for no benefit,
 * since the owner already knows their own. The admin verification view reads
 * the column directly when someone actually needs to check it.
 */
const maskAadhaar = (value) => {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length <= 4) return digits;
    return `XXXX XXXX ${digits.slice(-4)}`;
};
const toRestaurantProfile = (doc) => {
    if (!doc) return null;
    const loc = doc.location && typeof doc.location === 'object' ? doc.location : null;
    const location =
        (loc?.formattedAddress ||
            loc?.address ||
            loc?.addressLine1 ||
            loc?.addressLine2 ||
            loc?.area ||
            loc?.city ||
            loc?.state ||
            loc?.pincode ||
            loc?.landmark ||
            doc.addressLine1 ||
            doc.addressLine2 ||
            doc.area ||
            doc.city ||
            doc.state ||
            doc.pincode ||
            doc.landmark)
            ? normalizeRestaurantLocation({
                type: loc?.type || 'Point',
                coordinates: Array.isArray(loc?.coordinates) ? loc.coordinates : undefined,
                latitude: loc?.latitude ?? loc?.lat,
                longitude: loc?.longitude ?? loc?.lng,
                formattedAddress: loc?.formattedAddress || loc?.address || '',
                address: loc?.address || loc?.formattedAddress || '',
                addressLine1: loc?.addressLine1 || doc.addressLine1 || '',
                addressLine2: loc?.addressLine2 || doc.addressLine2 || '',
                area: loc?.area || doc.area || '',
                city: loc?.city || doc.city || '',
                state: loc?.state || doc.state || '',
                pincode: loc?.pincode || doc.pincode || '',
                landmark: loc?.landmark || doc.landmark || ''
            })
            : null;

    const menuImages = Array.isArray(doc.menuImages)
        ? doc.menuImages.map((m) => toUrl(m)).filter(Boolean).map((url) => ({ url, publicId: null }))
        : [];
    const coverImages = Array.isArray(doc.coverImages)
        ? doc.coverImages.map((m) => toUrl(m)).filter(Boolean).map((url) => ({ url, publicId: null }))
        : [];

    return {
        id: doc._id,
        _id: doc._id,
        restaurantId: doc.restaurantId || undefined,
        // The code admin and payouts show (REST + last 6), one everywhere.
        restaurantCode: restaurantDisplayId(doc._id || doc.id),
        name: doc.restaurantName || '',
        restaurantName: doc.restaurantName || '',
        zoneId: doc.zoneId ? String(doc.zoneId) : '',
        cuisines: Array.isArray(doc.cuisines) ? doc.cuisines : [],
        location,
        ownerName: doc.ownerName || '',
        ownerEmail: doc.ownerEmail || '',
        ownerPhone: doc.ownerPhone || '',
        primaryContactNumber: doc.primaryContactNumber || '',
        panNumber: doc.panNumber || '',
        // Masked. The partner already knows their own number, and an
        // unmasked one on every profile response ends up in logs and caches.
        aadhaarNumber: maskAadhaar(doc.aadhaarNumber),
        aadhaarImage: doc.aadhaarImage ? { url: doc.aadhaarImage } : null,
        nameOnPan: doc.nameOnPan || '',
        panImage: doc.panImage ? { url: doc.panImage } : null,
        gstRegistered: Boolean(doc.gstRegistered),
        gstNumber: doc.gstNumber || '',
        gstLegalName: doc.gstLegalName || '',
        gstAddress: doc.gstAddress || '',
        gstImage: doc.gstImage ? { url: doc.gstImage } : null,
        fssaiNumber: doc.fssaiNumber || '',
        fssaiExpiry: doc.fssaiExpiry || null,
        fssaiImage: doc.fssaiImage ? { url: doc.fssaiImage } : null,
        accountNumber: doc.accountNumber || '',
        ifscCode: doc.ifscCode || '',
        accountHolderName: doc.accountHolderName || '',
        accountType: doc.accountType || '',
        upiId: doc.upiId || '',
        upiQrImage: doc.upiQrImage ? { url: doc.upiQrImage } : null,
        pureVegRestaurant: Boolean(doc.pureVegRestaurant),
        packagingCharge: Number(doc.packagingCharge) || 0,
        profileImage: doc.profileImage ? { url: doc.profileImage } : null,
        menuImages,
        coverImages,
        // Paths turned into urls at read time; the column stores paths because
        // signed urls expire.
        videos: Array.isArray(doc.videos)
            ? doc.videos
                  .filter((v) => v && String(v.path || '').trim())
                  .map((v) => ({
                      path: String(v.path),
                      url: toUrl(String(v.path)),
                      mimeType: String(v.mimeType || ''),
                      size: Number(v.size) || 0,
                  }))
            : [],
        openingTime: normalizeRestaurantTime(doc.openingTime) || null,
        closingTime: normalizeRestaurantTime(doc.closingTime) || null,
        openDays: Array.isArray(doc.openDays) ? doc.openDays : [],
        estimatedDeliveryTime: doc.estimatedDeliveryTime || '',
        estimatedDeliveryTimeMinutes:
            Number.isFinite(Number(doc.estimatedDeliveryTimeMinutes))
                ? Number(doc.estimatedDeliveryTimeMinutes)
                : null,
        diningSettings: {
            isEnabled: doc.diningSettings?.isEnabled !== false,
            maxGuests: Math.max(1, parseInt(doc.diningSettings?.maxGuests, 10) || 6),
            diningType: String(doc.diningSettings?.diningType || 'family-dining').trim() || 'family-dining'
        },
        isAcceptingOrders: doc.isAcceptingOrders !== false,
        outsideHoursOverride: doc.outsideHoursOverride === true,
        subscriptionPlan: doc.subscriptionPlan || '',
        subscriptionAmount: Number.isFinite(Number(doc.subscriptionAmount)) ? Number(doc.subscriptionAmount) : 0,
        subscriptionPaidAmount: Number.isFinite(Number(doc.subscriptionPaidAmount)) ? Number(doc.subscriptionPaidAmount) : 0,
        subscriptionDueAmount: Number.isFinite(Number(doc.subscriptionDueAmount)) ? Number(doc.subscriptionDueAmount) : 0,
        subscriptionStatus: doc.subscriptionStatus || 'due',
        subscriptionValidTill: doc.subscriptionValidTill || null,
        onboardingFeePaid: Boolean(doc.onboardingFeePaid),
        onboardingFeePaidAt: doc.onboardingFeePaidAt || null,
        onboardingFeePaymentMethod: doc.onboardingFeePaymentMethod || '',
        onboardingFeePaymentOrderId: doc.onboardingFeePaymentOrderId || '',
        onboardingFeePaymentId: doc.onboardingFeePaymentId || '',
        onboardingFeePaymentSignature: doc.onboardingFeePaymentSignature || '',
        status: doc.status || null,
        locationUpdateStatus: doc.locationUpdateStatus || 'none',
        locationUpdateRequestedAt: doc.locationUpdateRequestedAt || null,
        locationUpdateReviewedAt: doc.locationUpdateReviewedAt || null,
        locationRejectionReason: doc.locationRejectionReason || '',
        pendingLocation: normalizeProfileLocation(doc.pendingLocation),
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        rating: normalizeRatingValue(doc.rating),
        totalRatings: normalizeTotalRatingsValue(doc.totalRatings)
    };
};

const toFiniteNumber = (value) => {
    const n = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(n) ? n : null;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeCuisine = (value) => String(value || '').trim().slice(0, 80);

const parseSortBy = (value) => {
    const v = String(value || '').trim();
    const allowed = new Set(['nearest', 'rating', 'newest', 'deliveryTime', 'price-low', 'price-high', 'rating-high', 'rating-low']);
    return allowed.has(v) ? v : null;
};

/**
 * The restaurant's own profile.
 *
 * Spelled out rather than left to Prisma's default of every column: the table
 * also holds fcmTokens and the auth token version, which have no business in a
 * profile response.
 */
const PROFILE_SELECT = {
    accountHolderName: true, accountNumber: true, accountType: true,
    addressLine1: true, addressLine2: true, area: true, city: true,
    closingTime: true, coverImages: true, createdAt: true, cuisines: true,
    videos: true,
    diningEnabled: true, diningMaxGuests: true, diningType: true,
    estimatedDeliveryTime: true, estimatedDeliveryTimeMinutes: true,
    formattedAddress: true, fssaiExpiry: true, fssaiImage: true, fssaiNumber: true,
    gstAddress: true, gstImage: true, gstLegalName: true, gstNumber: true,
    gstRegistered: true, id: true, ifscCode: true, isAcceptingOrders: true,
    landmark: true, latitude: true, longitude: true, menuImages: true,
    nameOnPan: true, onboardingFeePaid: true, onboardingFeePaidAt: true,
    onboardingFeePaymentId: true, onboardingFeePaymentMethod: true,
    onboardingFeePaymentOrderId: true, onboardingFeePaymentSignature: true,
    openDays: true, openingTime: true, outsideHoursOverride: true,
    ownerEmail: true, ownerName: true, ownerPhone: true, panImage: true,
    aadhaarNumber: true, aadhaarImage: true,
    panNumber: true, pincode: true, primaryContactNumber: true,
    profileImage: true, pureVegRestaurant: true, restaurantName: true,
    state: true, status: true, subscriptionAmount: true, subscriptionDueAmount: true,
    subscriptionPaidAmount: true, subscriptionPlan: true, subscriptionStatus: true,
    subscriptionValidTill: true, updatedAt: true, upiId: true, upiQrImage: true,
    zoneId: true,
    packagingCharge: true,
    // Outlet info shows the rating; without these it read 0 for everyone.
    rating: true, totalRatings: true,
    // The location-change approval flow reads these.
    pendingLatitude: true, pendingLongitude: true, pendingZoneId: true, pendingAddress: true,
    locationUpdateStatus: true, locationUpdateRequestedAt: true,
    locationUpdateReviewedAt: true, locationRejectionReason: true,
};

const findMatchedZoneForCoordinates = async (lat, lng) => {
    if (lat === null || lng === null) return null;
    const zone = await findZoneForPoint(lat, lng);
    // Callers read `_id`; the raw query returns `id`.
    return zone ? { ...zone, _id: zone.id } : null;
};

const hasPublishedRestaurantLocation = (restaurant = {}) => {
    // Reads the flat columns, falling back to a nested `location` for callers
    // that hand over an already-mapped restaurant.
    const loc = restaurant?.location && typeof restaurant.location === 'object' ? restaurant.location : {};
    const lat = toFiniteNumber(restaurant?.latitude ?? loc.latitude ?? loc?.coordinates?.[1]);
    const lng = toFiniteNumber(restaurant?.longitude ?? loc.longitude ?? loc?.coordinates?.[0]);
    return lat !== null && lng !== null;
};

const buildLocationObjectFromInput = (loc = {}) => {
    const toStr = (v) => (v != null ? String(v).trim() : '');
    const formattedAddress = toStr(loc.formattedAddress || loc.address);
    const lat = toFiniteNumber(loc.latitude);
    const lng = toFiniteNumber(loc.longitude);
    return {
        type: 'Point',
        coordinates: lat !== null && lng !== null ? [lng, lat] : undefined,
        latitude: lat ?? undefined,
        longitude: lng ?? undefined,
        formattedAddress,
        address: formattedAddress,
        addressLine1: toStr(loc.addressLine1),
        addressLine2: toStr(loc.addressLine2),
        area: toStr(loc.area),
        city: toStr(loc.city),
        state: toStr(loc.state),
        pincode: toStr(loc.pincode),
        landmark: toStr(loc.landmark)
    };
};

const normalizeProfileLocation = (loc) => {
    if (!loc || typeof loc !== 'object') return null;
    return normalizeRestaurantLocation({
        type: loc?.type || 'Point',
        coordinates: Array.isArray(loc?.coordinates) ? loc.coordinates : undefined,
        latitude: loc?.latitude ?? loc?.lat,
        longitude: loc?.longitude ?? loc?.lng,
        formattedAddress: loc?.formattedAddress || loc?.address || '',
        address: loc?.address || loc?.formattedAddress || '',
        addressLine1: loc?.addressLine1 || '',
        addressLine2: loc?.addressLine2 || '',
        area: loc?.area || '',
        city: loc?.city || '',
        state: loc?.state || '',
        pincode: loc?.pincode || '',
        landmark: loc?.landmark || ''
    });
};

const stripPendingLocationFromPublicRestaurant = (doc) => {
    if (!doc || typeof doc !== 'object') return doc;
    const {
        pendingLocation,
        pendingZoneId,
        locationUpdateStatus,
        locationUpdateRequestedAt,
        locationUpdateReviewedAt,
        locationRejectionReason,
        ...publicDoc
    } = doc;
    return publicDoc;
};

/**
 * Keep public restaurant.location.latitude/longitude in sync with GeoJSON coordinates
 * so user-home Haversine matches delivery (which already parses coordinates-first).
 * Optionally attach distanceInKm when the client sent lat/lng.
 */
const normalizePublicRestaurantGeo = (doc, userLat = null, userLng = null) => {
    if (!doc || typeof doc !== 'object') return doc;

    const location = doc.location
        ? normalizeRestaurantLocation(doc.location)
        : doc.location;

    const next = location ? { ...doc, location } : { ...doc };

    if (
        Number.isFinite(userLat) &&
        Number.isFinite(userLng) &&
        location
    ) {
        const km = calculateDistanceKm(
            { latitude: userLat, longitude: userLng },
            location,
        );
        if (Number.isFinite(km)) {
            next.distanceInKm = Number(km.toFixed(2));
        }
    }

    return next;
};

const notifyAdminsAboutRestaurantLocationUpdate = async (restaurantId, restaurantName) => {
    try {
        const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
        void notifyAdminsSafely({
            title: 'Restaurant Location Update',
            body: `Restaurant "${restaurantName || 'Unknown Restaurant'}" requested a location change and is pending approval.`,
            data: {
                type: 'restaurant_location_updated',
                subType: 'restaurant',
                id: String(restaurantId)
            }
        });
    } catch (e) {
        logger.error('Failed to notify admins of restaurant location update:', e);
    }
};

const notifyAdminsAboutRestaurantProfileReview = async (restaurantId, restaurantName) => {
    try {
        const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
        void notifyAdminsSafely({
            title: 'Restaurant Profile Updated',
            body: `Restaurant "${restaurantName || 'Unknown Restaurant'}" updated its profile and is pending approval again.`,
            data: {
                type: 'restaurant_profile_updated',
                subType: 'restaurant',
                id: String(restaurantId)
            }
        });
    } catch (e) {
        logger.error('Failed to notify admins of restaurant profile resubmission:', e);
    }
};

export const uploadRestaurantAttachment = async (file, folderType = 'profile') => {
    if (!file || !file.buffer) {
        throw new Error('File is required for upload');
    }

    let folder = 'food/restaurants';
    if (folderType === 'profile') folder += '/profile';
    else if (folderType === 'pan') folder += '/pan';
    else if (folderType === 'gst') folder += '/gst';
    else if (folderType === 'fssai') folder += '/fssai';
    else if (folderType === 'menu') folder += '/menu';
    else folder += '/others';

    const url = await uploadImageBuffer(file.buffer, folder);
    return { url };
};

const computeOnboardingFeeWithGst = (baseFee) => {
    const fee = Math.max(0, Number(baseFee) || 0);
    const gstAmount = Math.round(fee * GST_RATE * 100) / 100;
    const total = Math.round((fee + gstAmount) * 100) / 100;
    return { baseFee: fee, gstAmount, total };
};

export const createRestaurantOnboardingFeeOrder = async ({ ownerPhone }) => {
    const settings = await getRestaurantSubscriptionSettings();
    const fee = Math.max(0, Number(settings?.onboardingFee) || 0);
    if (fee <= 0) {
        throw new ValidationError('Onboarding fee is not required');
    }

    const { baseFee, gstAmount, total } = computeOnboardingFeeWithGst(fee);

    const { last10 } = normalizePhone(ownerPhone);
    if (!last10) {
        throw new ValidationError('Owner phone is required to create onboarding fee payment');
    }

    const amountPaise = Math.round(total * 100);

    // Cashfree when it is the gateway in use: tagged with the owner's phone,
    // so the payment can only count for this sign-up, at this fee.
    if (activeOnlineGateway() === 'cashfree') {
        const cashfree = await createCashfreeOrder({
            orderId: `ONB_${last10}_${Date.now().toString(36)}`,
            amountPaise,
            purpose: 'restaurant_onboarding',
            ownerId: last10,
            customer: { id: `rest_${last10}`, phone: last10 },
            note: 'Restaurant onboarding fee',
        }).catch((err) => {
            logger.error(`Cashfree onboarding fee order failed for ${last10}: ${err?.message || err}`);
            throw new ValidationError('Could not start the payment right now. Please try again in a moment.');
        });
        return {
            onboardingFeeAmount: baseFee,
            onboardingFeeGst: gstAmount,
            onboardingFeeTotal: total,
            paymentGateway: 'cashfree',
            cashfree,
        };
    }

    if (!isRazorpayConfigured()) {
        return {
            onboardingFeeAmount: baseFee,
            onboardingFeeGst: gstAmount,
            onboardingFeeTotal: total,
            razorpay: {
                key: getRazorpayKeyId() || 'rzp_test_dummy',
                orderId: `order_dev_onboarding_${last10}_${Date.now()}`,
                amount: amountPaise,
                currency: 'INR',
            },
        };
    }

    const receipt = `onboarding_${last10}_${Date.now()}`;
    const order = await createRazorpayOrder(amountPaise, 'INR', receipt);
    return {
        onboardingFeeAmount: baseFee,
        onboardingFeeGst: gstAmount,
        onboardingFeeTotal: total,
        razorpay: {
            key: getRazorpayKeyId(),
            orderId: String(order.id),
            amount: Number(order.amount) || amountPaise,
            currency: order.currency || 'INR',
        },
    };
};

export const registerRestaurant = async (payload, files) => {
    const {
        restaurantName,
        ownerName,
        ownerEmail,
        ownerPhone,
        primaryContactNumber,
        pureVegRestaurant,
        addressLine1,
        addressLine2,
        area,
        city,
        state,
        pincode,
        landmark,
        formattedAddress,
        latitude,
        longitude,
        zoneId,
        cuisines,
        openingTime,
        closingTime,
        openDays,
        estimatedDeliveryTime,
        deliveryRadiusKm,
        panNumber,
        nameOnPan,
        gstRegistered,
        gstNumber,
        gstLegalName,
        gstAddress,
        fssaiNumber,
        fssaiExpiry,
        accountNumber,
        ifscCode,
        accountHolderName,
        accountType,
        subscriptionPlan,
        subscriptionAmount,
        subscriptionPaidAmount,
        subscriptionDueAmount,
        onboardingFeeAmount,
        onboardingFeePaid,
        paymentType,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        cashfreeOrderId,
        // Pre-uploaded image URLs from background uploads
        profileImage: preUploadedProfileImage,
        panImage: preUploadedPanImage,
        gstImage: preUploadedGstImage,
        fssaiImage: preUploadedFssaiImage,
        menuImages: preUploadedMenuImages
    } = payload;

    if (!ownerPhone) {
        throw new ValidationError('Owner phone is required to register a restaurant');
    }

    const { digits: ownerPhoneDigits, last10: ownerPhoneLast10 } = normalizePhone(ownerPhone);
    if (!ownerPhoneLast10) {
        throw new ValidationError('Owner phone is invalid');
    }
    // Only a number that just passed OTP (verify-otp answered needsRegistration)
    // can be signed up; otherwise anyone could register any phone.
    if (!(await hasSignupVerification(ownerPhone))) {
        throw new ValidationError('Please verify your phone number with OTP before registering');
    }

    const restaurantNameNormalized = normalizeName(restaurantName);
    if (!restaurantNameNormalized) {
        throw new ValidationError('Restaurant name is required to register a restaurant');
    }

    const images = {
        profileImage: preUploadedProfileImage || '',
        panImage: preUploadedPanImage || '',
        gstImage: preUploadedGstImage || '',
        fssaiImage: preUploadedFssaiImage || ''
    };

    const uploadTasks = [];
    const imageMap = {};

    if (files?.profileImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.profileImage[0].buffer, 'food/restaurants/profile')
            .then(url => { imageMap.profileImage = url; }));
    }
    if (files?.panImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.panImage[0].buffer, 'food/restaurants/pan')
            .then(url => { imageMap.panImage = url; }));
    }
    if (files?.gstImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.gstImage[0].buffer, 'food/restaurants/gst')
            .then(url => { imageMap.gstImage = url; }));
    }
    if (files?.fssaiImage?.[0]) {
        uploadTasks.push(uploadImageBuffer(files.fssaiImage[0].buffer, 'food/restaurants/fssai')
            .then(url => { imageMap.fssaiImage = url; }));
    }

    let menuImages = [];
    // If we have pre-uploaded menu images, use them
    if (preUploadedMenuImages) {
        try {
            menuImages = Array.isArray(preUploadedMenuImages)
                ? preUploadedMenuImages
                : (typeof preUploadedMenuImages === 'string' ? JSON.parse(preUploadedMenuImages) : []);
        } catch (e) {
            logger.error('Error parsing preUploadedMenuImages:', e);
        }
    }

    if (files?.menuImages?.length) {
        uploadTasks.push(Promise.all(
            files.menuImages.map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/menu'))
        ).then(urls => { menuImages = [...menuImages, ...urls]; }));
    }

    // Main cover image (single hero shot of the restaurant).
    let coverImage = String(payload.coverImage || '').trim();
    if (files?.coverImage?.[0]) {
        uploadTasks.push(
            uploadImageBuffer(files.coverImage[0].buffer, 'food/restaurants/cover')
                .then((url) => { if (url) coverImage = url; })
        );
    }

    // Premises gallery — the rider uses these to identify the shop at pickup.
    let galleryImages = [];
    if (payload.galleryImages) {
        try {
            const pre = typeof payload.galleryImages === 'string'
                ? JSON.parse(payload.galleryImages)
                : payload.galleryImages;
            if (Array.isArray(pre)) galleryImages = pre.map((u) => String(u || '').trim()).filter(Boolean);
        } catch {
            // A single pre-uploaded URL rather than a JSON array is fine too.
            const single = String(payload.galleryImages).trim();
            if (single.startsWith('http') || single.startsWith('/')) galleryImages = [single];
        }
    }
    if (files?.galleryImages?.length) {
        uploadTasks.push(Promise.all(
            files.galleryImages.map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/gallery'))
        ).then((urls) => { galleryImages = [...galleryImages, ...urls.filter(Boolean)]; }));
    }

    // Wait for all uploads to complete in parallel
    if (uploadTasks.length > 0) {
        await Promise.all(uploadTasks);
    }

    Object.assign(images, imageMap);

    const normalizedOpeningTime = normalizeRestaurantTime(openingTime);
    const normalizedClosingTime = normalizeRestaurantTime(closingTime);
    const openingMinutes = timeToMinutes(normalizedOpeningTime);
    const closingMinutes = timeToMinutes(normalizedClosingTime);
    if (openingMinutes !== null && closingMinutes !== null) {
        if (openingMinutes === closingMinutes) {
            throw new ValidationError('Opening time and closing time cannot be same');
        }
        // A closing time earlier than the opening time is the next day: 4 PM to
        // 2 AM is a late-night restaurant, not a mistake. The open-now check in
        // restaurantAvailability.helper.js already handles windows past midnight.
    }
    const estimatedDeliveryTimeText = String(estimatedDeliveryTime || '').trim();
    const estimatedDeliveryTimeMinutes = parseEstimatedDeliveryMinutes(estimatedDeliveryTimeText);

    // The zone the form picked, else the one the map pin falls in, so a pinned
    // restaurant is never left without a zone for the admin to find it under.
    let resolvedZoneId = isId(String(zoneId || '').trim()) ? String(zoneId).trim() : null;
    if (!resolvedZoneId) {
        const pinZone = await findMatchedZoneForCoordinates(toFiniteNumber(latitude), toFiniteNumber(longitude))
            .catch(() => null);
        resolvedZoneId = pinZone?.id ? String(pinZone.id) : null;
    }

    const subscriptionSettings = await getRestaurantSubscriptionSettings();
    const requiredOnboardingFee = Math.max(0, Number(subscriptionSettings?.onboardingFee) || 0);
    const { total: requiredOnboardingFeeTotal } = computeOnboardingFeeWithGst(requiredOnboardingFee);
    let onboardingFeeFields = {};

    if (requiredOnboardingFee > 0) {
        if (!onboardingFeePaid) {
            throw new ValidationError('Onboarding fee payment is required before completing registration');
        }
        const paidAmount = Math.max(0, Number(onboardingFeeAmount) || 0);
        if (Math.abs(paidAmount - requiredOnboardingFeeTotal) > 0.01) {
            throw new ValidationError('Onboarding fee amount does not match the configured fee');
        }
        let orderId = String(razorpayOrderId || '').trim();
        let paymentId = String(razorpayPaymentId || '').trim();
        let signature = String(razorpaySignature || '').trim();
        const cfOrderId = String(cashfreeOrderId || '').trim();
        if (cfOrderId) {
            // Cashfree: paid for a restaurant sign-up by this phone, exactly the fee.
            const { last10: ownerLast10 } = normalizePhone(ownerPhone);
            try {
                const state = await confirmCashfreePayment(cfOrderId, {
                    purpose: 'restaurant_onboarding',
                    ownerId: ownerLast10,
                    expectedPaise: Math.round(requiredOnboardingFeeTotal * 100),
                });
                orderId = cfOrderId;
                paymentId = state.paymentId;
                signature = 'cashfree';
            } catch (err) {
                logger.warn(`Onboarding fee (Cashfree) rejected for ${cfOrderId}: ${err?.message || err}`);
                throw new ValidationError('Onboarding fee payment verification failed');
            }
            const used = await prisma.foodRestaurant.findFirst({ where: { onboardingFeePaymentOrderId: cfOrderId }, select: { id: true } });
            if (used) throw new ValidationError('This payment was already used for another sign-up');
        } else if (!orderId || !paymentId || !signature) {
            throw new ValidationError('Complete onboarding fee payment details are required');
        }
        // Confirmed with Razorpay, not just signature-checked. The signature
        // covers `orderId|paymentId` and not the amount, so a genuine triple
        // from any payment on this account — a ₹1 one — used to satisfy this
        // as long as the caller also claimed the right figure in the body.
        // Development skips it; production refuses to start without keys.
        if (!cfOrderId && isRazorpayConfigured()) {
            try {
                await confirmRazorpayPayment({
                    orderId,
                    paymentId,
                    signature,
                    expectedPaise: Math.round(requiredOnboardingFeeTotal * 100),
                });
            } catch (err) {
                logger.warn(`Onboarding fee rejected for order ${orderId}: ${err?.message || err}`);
                throw new ValidationError('Onboarding fee payment verification failed');
            }
        }
        onboardingFeeFields = {
            onboardingFeePaid: true,
            onboardingFeeAmount: requiredOnboardingFeeTotal,
            onboardingFeePaidAt: new Date(),
            onboardingFeePaymentMethod: cfOrderId ? 'cashfree' : (paymentType || 'razorpay'),
            onboardingFeePaymentOrderId: orderId,
            onboardingFeePaymentId: paymentId,
            onboardingFeePaymentSignature: signature,
        };
    }

    try {
        const restaurant = await prisma.$transaction(async (tx) => {
            const created = await tx.foodRestaurant.create({
                data: {
                    restaurantName,
                    restaurantNameNormalized,
                    ownerName,
                    ownerEmail,
                    // Digits-only, to match the format the OTP login flow stores.
                    ownerPhone: ownerPhoneDigits,
                    ownerPhoneDigits,
                    ownerPhoneLast10,
                    primaryContactNumber,
                    pureVegRestaurant: pureVegRestaurant === true,
                    zoneId: resolvedZoneId,
                    // The nested location subdocument is flat columns now, and
                    // the PostGIS point beside them is derived by a trigger, so
                    // the mapper is the one place that knows the translation.
                    ...fromRestaurantLocation({
                        latitude,
                        longitude,
                        formattedAddress:
                            typeof formattedAddress === 'string' ? formattedAddress.trim() : '',
                        addressLine1: addressLine1 || '',
                        addressLine2: addressLine2 || '',
                        area: area || '',
                        city: city || '',
                        state: state || '',
                        pincode: pincode || '',
                        landmark: landmark || '',
                    }),
                    cuisines: cuisines || [],
                    openingTime: normalizedOpeningTime || undefined,
                    closingTime: normalizedClosingTime || undefined,
                    openDays: openDays || [],
                    estimatedDeliveryTime: estimatedDeliveryTimeText || undefined,
                    estimatedDeliveryTimeMinutes: estimatedDeliveryTimeMinutes ?? undefined,
                    // Validated by validateRestaurantRegisterDto; null = platform default.
                    deliveryRadiusKm: deliveryRadiusKm ?? null,
                    panNumber,
                    nameOnPan,
                    gstRegistered,
                    gstNumber,
                    gstLegalName,
                    gstAddress,
                    fssaiNumber,
                    // The form sends a bare day ("2027-10-31"); Prisma needs a Date and threw,
                    // so every sign-up that filled in the FSSAI expiry failed with a 500.
                    fssaiExpiry: toFssaiExpiry(fssaiExpiry),
                    accountNumber,
                    ifscCode,
                    accountHolderName,
                    accountType,
                    menuImages,
                    coverImage,
                    galleryImages,
                    // coverImages (the public banner strip) is seeded from
                    // onboarding so the restaurant page is not blank before they
                    // manage banners themselves.
                    coverImages: coverImage ? [coverImage, ...galleryImages] : galleryImages,
                    // Postpaid subscription: monthly invoices from GMV at month end.
                    ...onboardingFeeFields,
                    ...images,
                },
            });

            // Seed day-wise outlet timings from the onboarding opening/closing
            // fields. In the same transaction as the restaurant: a restaurant
            // with no timings row reads as closed every day, so a failure here
            // used to leave an approved outlet that could never take an order.
            const normalizedOpenDays = Array.isArray(openDays)
                ? [...new Set(openDays.map(normalizeDayName).filter(Boolean))]
                : [];
            const openDaysSet = new Set(normalizedOpenDays.length ? normalizedOpenDays : DAY_NAMES);
            const seedOpeningTime = normalizedOpeningTime || '09:00';
            const seedClosingTime = normalizedClosingTime || '22:00';

            await tx.foodRestaurantOutletTimings.create({
                data: {
                    restaurantId: created.id,
                    timings: DAY_NAMES.map((day) => {
                        const isOpen = openDaysSet.has(day);
                        return {
                            day,
                            isOpen,
                            openingTime: isOpen ? seedOpeningTime : '',
                            closingTime: isOpen ? seedClosingTime : '',
                        };
                    }),
                },
            });

            return created;
        });
        await consumeSignupVerification(ownerPhone).catch(() => {});

        try {
            const { notifyAdminsSafely } = await import('../../../../core/notifications/firebase.service.js');
            void notifyAdminsSafely({
                title: 'New Restaurant Registration',
                body: `A new restaurant "${restaurant.restaurantName}" has registered and is pending approval.`,
                data: {
                    type: 'new_registration',
                    subType: 'restaurant',
                    id: restaurant.id,
                },
            });
        } catch (e) {
            logger.error('Failed to notify admins of new restaurant registration:', e);
        }

        return toRestaurant(restaurant);
    } catch (err) {
        // A unique index decides the race rather than a prior lookup.
        if (err?.code === 'P2002') {
            throw new ValidationError('Restaurant with this name and owner phone already exists');
        }
        throw err;
    }
};

export const getCurrentRestaurantProfile = async (restaurantId) => {
    if (!isId(restaurantId)) return null;

    const doc = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: PROFILE_SELECT,
    });
    if (!doc) return null;

    const profile = toRestaurantProfile(toRestaurant(doc));
    if (!profile) return null;
    const enriched = await enrichRestaurantProfileWithAvailability(profile, doc);
    const [pendingBankChange, pendingProfileChange] = await Promise.all([
        getPendingBankChange(restaurantId),
        getOpenProfileChange(restaurantId),
    ]);
    return { ...enriched, pendingBankChange, pendingProfileChange };
};

const enrichRestaurantProfileWithAvailability = async (profile, doc) => {
    if (!profile || !doc) return profile;
    const [withTimings] = await attachOutletTimingsToRestaurants([doc]);
    const outletTimings = withTimings?.outletTimings || null;
    const operationalStatus = getRestaurantOperationalStatus({
        ...doc,
        isAcceptingOrders: profile.isAcceptingOrders,
        outsideHoursOverride: false,
        outletTimings,
    });
    return {
        ...profile,
        outsideHoursOverride: false,
        outletTimings,
        operationalStatus,
    };
};

export const updateRestaurantAcceptingOrders = async (restaurantId, rawIsAcceptingOrders) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    // Required: an empty body used to read as false and take the restaurant offline.
    const isAcceptingOrders = { true: true, false: false }[String(rawIsAcceptingOrders).trim().toLowerCase()];
    if (isAcceptingOrders === undefined) throw new ValidationError('isAcceptingOrders must be true or false');

    // An admin took it offline (say its app was not working): only an admin
    // puts it back.
    if (isAcceptingOrders) {
        const row = await prisma.foodRestaurant.findUnique({
            where: { id: String(restaurantId) },
            select: { offlineByAdmin: true },
        });
        if (row?.offlineByAdmin) {
            throw new ValidationError('Quick Spicy has taken your restaurant offline. Please contact Quick Spicy support to go back online.');
        }
    }

    // Offline = a manual force-offline. Online = clear the override and go back
    // to following the outlet timings.
    const { count } = await prisma.foodRestaurant.updateMany({
        where: { id: String(restaurantId) },
        data: { isAcceptingOrders: Boolean(isAcceptingOrders), outsideHoursOverride: false },
    });
    if (!count) return null;
    // After the write: a list read in between would be cached with the old switch.
    const { invalidateCache } = await import('../../../../middleware/cache.js');
    for (const prefix of ['public_foods', 'restaurants', 'restaurant_detail']) void invalidateCache(`${prefix}:*`);

    const doc = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: PROFILE_SELECT,
    });
    const profile = toRestaurantProfile(toRestaurant(doc));
    if (!profile) return null;
    return enrichRestaurantProfileWithAvailability(profile, doc);
};

export const updateCurrentRestaurantDiningSettings = async (restaurantId, body = {}) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    const id = String(restaurantId);

    const current = await prisma.foodRestaurant.findUnique({
        where: { id },
        select: { diningEnabled: true, diningMaxGuests: true, diningType: true },
    });
    if (!current) throw new ValidationError('Restaurant not found');

    /** Accepts a real boolean or the strings a multipart form sends. */
    const parseBoolean = (value, fallback = false) => {
        if (value === undefined || value === null) return Boolean(fallback);
        if (typeof value === 'boolean') return value;
        const normalized = String(value).trim().toLowerCase();
        if (['true', '1', 'yes'].includes(normalized)) return true;
        if (['false', '0', 'no'].includes(normalized)) return false;
        return Boolean(fallback);
    };

    // The nested diningSettings subdocument is three columns now, so a partial
    // edit no longer has to rebuild the whole object — which is what made the
    // Mongo version read the current values first just to avoid erasing them.
    await prisma.foodRestaurant.update({
        where: { id },
        data: {
            diningEnabled: parseBoolean(body.isEnabled, current.diningEnabled),
            diningMaxGuests: Math.max(
                1,
                parseInt(body.maxGuests ?? current.diningMaxGuests ?? 6, 10) || 6
            ),
            diningType:
                String(body.diningType ?? current.diningType ?? 'family-dining').trim() ||
                'family-dining',
        },
    });

    const doc = await prisma.foodRestaurant.findUnique({ where: { id }, select: PROFILE_SELECT });
    const profile = toRestaurantProfile(toRestaurant(doc));
    if (!profile) return null;
    return enrichRestaurantProfileWithAvailability(profile, doc);
};

export const updateRestaurantProfile = async (restaurantId, body = {}) => {
    if (!isId(restaurantId)) {
        throw new ValidationError('Invalid restaurant id');
    }

    const currentRestaurant = await prisma.foodRestaurant.findUnique({
        where: { id: String(restaurantId) },
        select: {
            id: true, restaurantName: true, restaurantNameNormalized: true,
            ownerPhone: true, ownerPhoneDigits: true, ownerPhoneLast10: true,
            primaryContactNumber: true, status: true,
            latitude: true, longitude: true, pureVegRestaurant: true,
            // Compared below, so a field sent back unchanged is not an edit.
            ownerName: true, ownerEmail: true, panNumber: true, nameOnPan: true, panImage: true,
            aadhaarNumber: true, aadhaarImage: true, gstRegistered: true, gstNumber: true,
            gstLegalName: true, gstAddress: true, gstImage: true,
            fssaiNumber: true, fssaiExpiry: true, fssaiImage: true,
            profileImage: true, coverImages: true, menuImages: true,
        },
    });

    if (!currentRestaurant) {
        throw new ValidationError('Restaurant not found');
    }

    const update = {};

    // Owner/contact fields (used by restaurant Contact Details screens)
    if (body.ownerName !== undefined) {
        const ownerName = String(body.ownerName || '').trim();
        if (!ownerName) {
            throw new ValidationError('Owner name cannot be empty');
        }
        if (ownerName.length > 120) {
            throw new ValidationError('Owner name is too long');
        }
        update.ownerName = ownerName;
    }

    if (body.ownerEmail !== undefined) {
        const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();
        if (ownerEmail) {
            const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
            if (!EMAIL_REGEX.test(ownerEmail)) {
                throw new ValidationError('Owner email is invalid');
            }
            const domainParts = ownerEmail.split('@')[1].split('.');
            for (let i = 0; i < domainParts.length - 1; i++) {
                if (domainParts[i] === domainParts[i + 1] && domainParts[i].length > 0) {
                    throw new ValidationError('Owner email has repeated domain parts (like .com.com)');
                }
            }
            if (ownerEmail.includes('..')) {
                throw new ValidationError('Owner email cannot contain consecutive dots');
            }
            if (ownerEmail.length > 254) {
                throw new ValidationError('Owner email is too long');
            }
            update.ownerEmail = ownerEmail;
        } else {
            update.ownerEmail = '';
        }
    }

    // Note: UI keeps phone read-only, but we accept it safely and normalize if sent.
    if (body.ownerPhone !== undefined) {
        const { digits, last10 } = normalizePhone(body.ownerPhone);
        if (!digits || digits.length < 8) {
            throw new ValidationError('Owner phone is invalid');
        }

        const currentOwnerPhoneDigits =
            currentRestaurant.ownerPhoneDigits ||
            normalizePhone(currentRestaurant.ownerPhone).digits ||
            '';

        if (digits !== currentOwnerPhoneDigits) {
            update.ownerPhone = digits;
            update.ownerPhoneDigits = digits;
            update.ownerPhoneLast10 = last10 || undefined;
        }
    }

    if (body.primaryContactNumber !== undefined) {
        const { digits } = normalizePhone(body.primaryContactNumber);
        const normalizedPrimaryContact =
            digits || String(body.primaryContactNumber || '').trim();
        const currentPrimaryContact =
            currentRestaurant.primaryContactNumber != null
                ? String(currentRestaurant.primaryContactNumber).trim()
                : '';

        if (normalizedPrimaryContact !== currentPrimaryContact) {
            update.primaryContactNumber = normalizedPrimaryContact;
        }
    }

    if (body.pureVegRestaurant !== undefined) {
        if (typeof body.pureVegRestaurant === 'boolean') {
            update.pureVegRestaurant = body.pureVegRestaurant;
        } else if (typeof body.pureVegRestaurant === 'string') {
            const normalized = body.pureVegRestaurant.trim().toLowerCase();
            if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
                update.pureVegRestaurant = true;
            } else if (normalized === 'false' || normalized === '0' || normalized === 'no') {
                update.pureVegRestaurant = false;
            } else {
                throw new ValidationError('pureVegRestaurant must be a boolean');
            }
        } else {
            throw new ValidationError('pureVegRestaurant must be a boolean');
        }
        // Pure veg means Veg dishes only: Egg and Non-Veg ones must go first.
        if (update.pureVegRestaurant === true && currentRestaurant?.pureVegRestaurant !== true) {
            const notVeg = await prisma.foodItem.count({
                where: { restaurantId: String(restaurantId), foodType: { not: 'Veg' } },
            });
            if (notVeg > 0) {
                throw new ValidationError(
                    `${notVeg} item${notVeg === 1 ? ' is' : 's are'} marked Non-veg or Egg. Change or remove ${notVeg === 1 ? 'it' : 'them'} before switching to pure veg.`,
                );
            }
        }
    }

    if (body.zoneId !== undefined && body.location === undefined) {
        const zoneId = String(body.zoneId || '').trim();
        update.zoneId = isId(zoneId) ? zoneId : null;
    }

    // Bank + UPI fields are not written here. They become a change request an
    // admin approves (bankChange.service.js), so payouts keep going to the
    // current account and a hijacked login cannot redirect them.
    const bankChange = extractBankChange(body);

    if (body.name !== undefined || body.restaurantName !== undefined) {
        const raw = body.name !== undefined ? body.name : body.restaurantName;
        const name = String(raw || '').trim();
        if (!name) {
            throw new ValidationError('Restaurant name cannot be empty');
        }
        const normalizedName = normalizeName(name) || undefined;
        const currentName = String(currentRestaurant.restaurantName || '').trim();
        const currentNormalizedName =
            currentRestaurant.restaurantNameNormalized || normalizeName(currentName) || undefined;

        if (name !== currentName || normalizedName !== currentNormalizedName) {
            update.restaurantName = name;
            update.restaurantNameNormalized = normalizedName;
        }
    }

    if (body.cuisines !== undefined) {
        if (!Array.isArray(body.cuisines)) {
            throw new ValidationError('Cuisines must be an array of strings');
        }
        const cuisines = body.cuisines
            .map((c) => String(c || '').trim())
            .filter(Boolean)
            .slice(0, 50);
        update.cuisines = cuisines;
    }

    if (body.location !== undefined) {
        const loc = body.location && typeof body.location === 'object' ? body.location : null;
        if (!loc) {
            throw new ValidationError('Location must be an object');
        }

        const nextLocation = buildLocationObjectFromInput(loc);
        const lat = toFiniteNumber(nextLocation.latitude);
        const lng = toFiniteNumber(nextLocation.longitude);
        if (lat === null || lng === null) {
            throw new ValidationError('Location latitude and longitude are required');
        }

        const matchedZone = await findMatchedZoneForCoordinates(lat, lng);
        if (!matchedZone?._id) {
            throw new ValidationError('Selected location is outside the service zone. Please pin inside an active zone.');
        }

        const pendingZoneId = String(matchedZone.id);

        // Moving an already-published restaurant is a request, not an edit: the
        // live location keeps serving orders until an admin approves the new one.
        if (hasPublishedRestaurantLocation(currentRestaurant)) {
            Object.assign(update, fromRestaurantLocation(nextLocation, { pending: true }));
            update.pendingZoneId = pendingZoneId;
            update.locationUpdateStatus = 'pending';
            update.locationUpdateRequestedAt = new Date();
            update.locationRejectionReason = '';
            update.locationUpdateReviewedAt = null;
        } else {
            // First time setting a location — nothing to protect, so it goes live.
            // fromRestaurantLocation writes the address columns too, which the
            // Mongo version had to copy across one field at a time.
            Object.assign(update, fromRestaurantLocation(nextLocation));
            update.zoneId = pendingZoneId;
            update.locationUpdateStatus = 'none';
        }
    }

    if (body.openingTime !== undefined) {
        assertValidTimeOrBlank(body.openingTime, 'Opening time');
        update.openingTime = normalizeRestaurantTime(body.openingTime) || '';
    }
    if (body.closingTime !== undefined) {
        assertValidTimeOrBlank(body.closingTime, 'Closing time');
        update.closingTime = normalizeRestaurantTime(body.closingTime) || '';
    }
    if (body.openDays !== undefined) {
        if (!Array.isArray(body.openDays)) {
            throw new ValidationError('openDays must be an array');
        }
        update.openDays = body.openDays
            .map((day) => String(day || '').trim())
            .filter(Boolean)
            .slice(0, 7);
    }
    if (body.estimatedDeliveryTime !== undefined) {
        const estimatedDeliveryTimeText = String(body.estimatedDeliveryTime || '').trim();
        update.estimatedDeliveryTime = estimatedDeliveryTimeText;
        update.estimatedDeliveryTimeMinutes = parseEstimatedDeliveryMinutes(estimatedDeliveryTimeText) ?? undefined;
    }
    // The restaurant's own packing charge per order; the menu footer and the
    // bill show it, so it applies straight away. Blank clears it.
    if (body.packagingCharge !== undefined) {
        update.packagingCharge = toPackagingCharge(body.packagingCharge);
    }

    const openingMinutes = body.openingTime !== undefined ? timeToMinutes(update.openingTime) : null;
    const closingMinutes = body.closingTime !== undefined ? timeToMinutes(update.closingTime) : null;
    if (openingMinutes !== null && closingMinutes !== null) {
        if (openingMinutes === closingMinutes) {
            throw new ValidationError('Opening time and closing time cannot be same');
        }
        // A closing time earlier than the opening time is the next day: 4 PM to
        // 2 AM is a late-night restaurant, not a mistake. The open-now check in
        // restaurantAvailability.helper.js already handles windows past midnight.
    }

    if (body.menuImages !== undefined) {
        if (!Array.isArray(body.menuImages)) {
            throw new ValidationError('menuImages must be an array');
        }
        const urls = body.menuImages
            .map((m) => toUrl(m))
            .filter(Boolean)
            .slice(0, 20);
        update.menuImages = urls;
    }

    if (body.coverImages !== undefined) {
        if (!Array.isArray(body.coverImages)) {
            throw new ValidationError('coverImages must be an array');
        }
        const urls = body.coverImages
            .map((m) => toUrl(m))
            .filter(Boolean)
            .slice(0, 20);
        update.coverImages = urls;
    }

    if (body.profileImage !== undefined) {
        update.profileImage = toUrl(body.profileImage) || '';
    }

    if (body.panNumber !== undefined) {
        update.panNumber = String(body.panNumber || '').trim().toUpperCase();
        // Only a changed PAN is checked: the edit sheet sends every field back,
        // and an older saved value must not block saving something else.
        if (update.panNumber && update.panNumber !== currentRestaurant.panNumber && !PAN_REGEX.test(update.panNumber)) {
            throw new ValidationError('Invalid PAN format. It looks like ABCDE1234F');
        }
    }
    if (body.nameOnPan !== undefined) {
        update.nameOnPan = String(body.nameOnPan || '').trim();
    }
    if (body.panImage !== undefined) {
        update.panImage = toUrl(body.panImage) || '';
    }
    if (body.aadhaarNumber !== undefined) {
        // Digits only. Partners type it spaced or hyphenated, and a stored
        // number that varies by punctuation cannot be matched or compared.
        update.aadhaarNumber = String(body.aadhaarNumber || '').replace(/\D/g, '');
    }
    if (body.aadhaarImage !== undefined) {
        update.aadhaarImage = toUrl(body.aadhaarImage) || '';
    }
    if (body.gstRegistered !== undefined) {
        if (typeof body.gstRegistered === 'boolean') {
            update.gstRegistered = body.gstRegistered;
        } else if (typeof body.gstRegistered === 'string') {
            const normalized = body.gstRegistered.trim().toLowerCase();
            if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
                update.gstRegistered = true;
            } else if (normalized === 'false' || normalized === '0' || normalized === 'no') {
                update.gstRegistered = false;
            } else {
                throw new ValidationError('gstRegistered must be a boolean');
            }
        } else {
            throw new ValidationError('gstRegistered must be a boolean');
        }
    }
    if (body.gstNumber !== undefined) {
        update.gstNumber = String(body.gstNumber || '').trim().toUpperCase();
        if (update.gstNumber && update.gstNumber !== currentRestaurant.gstNumber && !GSTIN_REGEX.test(update.gstNumber)) {
            throw new ValidationError('GSTIN must be 15 characters, e.g. 22ABCDE1234F1Z5');
        }
    }
    if (body.gstLegalName !== undefined) {
        update.gstLegalName = String(body.gstLegalName || '').trim();
    }
    if (body.gstAddress !== undefined) {
        update.gstAddress = String(body.gstAddress || '').trim();
    }
    if (body.gstImage !== undefined) {
        update.gstImage = toUrl(body.gstImage) || '';
    }
    // The FSSAI certificate was the one document missing here, so the panel's
    // "replace certificate" upload reported success and changed nothing.
    if (body.fssaiImage !== undefined) {
        update.fssaiImage = toUrl(body.fssaiImage) || '';
    }
    if (body.fssaiNumber !== undefined) {
        update.fssaiNumber = String(body.fssaiNumber || '').trim();
    }
    if (body.fssaiExpiry !== undefined) {
        update.fssaiExpiry = toFssaiExpiry(body.fssaiExpiry);
    }
    if (body.fssaiImage !== undefined) {
        update.fssaiImage = toUrl(body.fssaiImage) || '';
    }

    const bankRequest = bankChange ? await requestBankChange(restaurantId, bankChange) : null;

    // A live restaurant keeps trading while sensitive edits wait for review:
    // they are held as a change request instead of being written and sending
    // the whole restaurant back to `pending`, which hid it from customers.
    // One still being onboarded is not visible yet, so it is left as it was.
    // A field sent back as it already is is not a change: left in, it filed a
    // review request for every untouched field on the sheet (177).
    const same = (a, b) => (a instanceof Date || b instanceof Date
        ? new Date(a || 0).getTime() === new Date(b || 0).getTime()
        : JSON.stringify(a ?? '') === JSON.stringify(b ?? ''));
    for (const key of Object.keys(update)) {
        if (key in currentRestaurant && same(update[key], currentRestaurant[key])) delete update[key];
    }

    let profileRequest = null;
    if (currentRestaurant.status === 'approved') {
        const { now, held } = splitHeld(update);
        if (Object.keys(held).length) {
            profileRequest = await requestProfileChange(restaurantId, held, currentRestaurant.restaurantName);
            for (const key of Object.keys(update)) delete update[key];
            Object.assign(update, now);
        }
    }
    const withRequests = (profile) => ({
        ...profile,
        ...(bankRequest ? { bankChangeRequest: bankRequest } : {}),
        ...(profileRequest ? { profileChangeRequest: profileRequest } : {}),
    });

    if (!Object.keys(update).length) {
        return withRequests(await getCurrentRestaurantProfile(restaurantId));
    }

    // Only move profile to pending review when sensitive business/KYC fields are changed.
    // Operational updates like location/zone/timings should stay visible to users immediately.
    const reviewRequiredFields = new Set([
        'restaurantName',
        'restaurantNameNormalized',
        'ownerName',
        'ownerEmail',
        'ownerPhone',
        'ownerPhoneDigits',
        'ownerPhoneLast10',
        'primaryContactNumber',
        'panNumber',
        'nameOnPan',
        'panImage',
        'aadhaarNumber',
        'aadhaarImage',
        'gstRegistered',
        'gstNumber',
        'gstLegalName',
        'gstAddress',
        'gstImage',
        'fssaiNumber',
        'fssaiExpiry',
        'fssaiImage',
        'profileImage',
        'coverImages',
        'menuImages'
    ]);

    const requiresReview = Object.keys(update).some((field) => reviewRequiredFields.has(field));
    const isLocationChangeRequest =
        update.locationUpdateStatus === 'pending' && update.pendingLatitude !== undefined;

    try {
        const doc = await prisma.foodRestaurant.update({
            where: { id: String(restaurantId) },
            // A review-triggering edit clears the previous decision in the same
            // statement, so the restaurant can never sit in `pending` still
            // carrying the approvedAt from its last approval.
            data: requiresReview ? { ...update, ...BACK_TO_REVIEW } : update,
            select: PROFILE_SELECT,
        });

        if (requiresReview && currentRestaurant.status !== 'pending') {
            void notifyAdminsAboutRestaurantProfileReview(
                restaurantId,
                update.restaurantName || currentRestaurant.restaurantName || doc?.restaurantName,
            );
        }

        if (isLocationChangeRequest) {
            void notifyAdminsAboutRestaurantLocationUpdate(
                restaurantId,
                currentRestaurant.restaurantName || doc?.restaurantName,
            );
        }

        // The same shape as GET /current, pendingProfileChange and
        // pendingBankChange included, so the app can show what awaits approval.
        return withRequests(await getCurrentRestaurantProfile(restaurantId));
    } catch (err) {
        if (err?.code === 'P2002') {
            throw new ValidationError('A restaurant with this name and phone already exists');
        }
        throw err;
    }
};

/**
 * Editing a photo puts the restaurant back in the admin review queue, and the
 * previous decision has to go with it — otherwise it sits in `pending` still
 * carrying an approvedAt, and the admin screen shows it as both.
 */
const BACK_TO_REVIEW = {
    status: 'pending',
    approvedAt: null,
    rejectedAt: null,
    rejectionReason: '',
};

/** Merge new urls into an existing list, keeping order and dropping repeats. */
const mergeImageUrls = (existing = [], added = [], cap = 20) => {
    const urls = (existing || []).map((image) => toUrl(image)).filter(Boolean);
    for (const url of added) {
        if (!urls.includes(url)) urls.push(url);
    }
    return urls.slice(0, cap);
};

export const uploadRestaurantProfileImage = async (restaurantId, file) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    if (!file?.buffer) throw new ValidationError('Image file is required');
    const id = String(restaurantId);

    const current = await prisma.foodRestaurant.findUnique({
        where: { id },
        select: { restaurantName: true, status: true },
    });
    if (!current) throw new ValidationError('Restaurant not found');

    const url = await uploadImageBuffer(file.buffer, 'food/restaurants/profile');

    // A live restaurant keeps its current logo until the new one is approved.
    if (current.status === 'approved') {
        const request = await requestProfileChange(id, { profileImage: url }, current.restaurantName);
        return { profileImage: { url }, profileChangeRequest: request };
    }

    await prisma.foodRestaurant.update({
        where: { id },
        data: { profileImage: url, ...BACK_TO_REVIEW },
    });
    if (current.status !== 'pending') {
        void notifyAdminsAboutRestaurantProfileReview(id, current.restaurantName || '');
    }
    return { profileImage: { url } };
};

export const uploadRestaurantMenuImage = async (file) => {
    if (!file?.buffer) throw new ValidationError('Image file is required');
    const url = await uploadImageBuffer(file.buffer, 'food/restaurants/menu');
    return { menuImage: { url, publicId: null } };
};

export const uploadRestaurantCoverImages = async (restaurantId, files = []) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    const id = String(restaurantId);

    const validFiles = (Array.isArray(files) ? files : []).filter((file) => file?.buffer);
    if (validFiles.length === 0) {
        throw new ValidationError('At least one valid image file is required');
    }

    const current = await prisma.foodRestaurant.findUnique({
        where: { id },
        select: { restaurantName: true, status: true, profileImage: true, coverImages: true },
    });
    if (!current) throw new ValidationError('Restaurant not found');

    const uploadedUrls = await Promise.all(
        validFiles.slice(0, 20).map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/cover'))
    );

    const isLive = current.status === 'approved';
    // Added to what is already waiting, when something is.
    const waiting = isLive ? await pendingChangesOf(id) : {};
    const data = {
        coverImages: mergeImageUrls(waiting.coverImages ?? current.coverImages, uploadedUrls),
    };
    // A restaurant with no profile picture gets its first cover as one, so the
    // listing card is never blank.
    if (!toUrl(waiting.profileImage ?? current.profileImage) && uploadedUrls[0]) {
        data.profileImage = uploadedUrls[0];
    }

    let profileChangeRequest = null;
    if (isLive) {
        // Held for review; the restaurant stays on the app with its current photos.
        profileChangeRequest = await requestProfileChange(id, data, current.restaurantName);
    } else {
        await prisma.foodRestaurant.update({ where: { id }, data: { ...data, ...BACK_TO_REVIEW } });
        if (current.status !== 'pending') {
            void notifyAdminsAboutRestaurantProfileReview(id, current.restaurantName || '');
        }
    }

    return {
        coverImages: uploadedUrls.map((url) => ({ url, publicId: null })),
        profileImage: data.profileImage ? { url: data.profileImage } : undefined,
        ...(profileChangeRequest ? { profileChangeRequest } : {}),
    };
};

export const uploadRestaurantMenuImages = async (restaurantId, files = []) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    const id = String(restaurantId);

    const validFiles = (Array.isArray(files) ? files : []).filter((file) => file?.buffer);
    if (validFiles.length === 0) {
        throw new ValidationError('At least one valid image file is required');
    }

    const current = await prisma.foodRestaurant.findUnique({
        where: { id },
        select: { restaurantName: true, status: true, menuImages: true },
    });
    if (!current) throw new ValidationError('Restaurant not found');

    const uploadedUrls = await Promise.all(
        validFiles.slice(0, 20).map((file) => uploadImageBuffer(file.buffer, 'food/restaurants/menu'))
    );

    if (current.status === 'approved') {
        const waiting = await pendingChangesOf(id);
        const menuImages = mergeImageUrls(waiting.menuImages ?? current.menuImages, uploadedUrls);
        const profileChangeRequest = await requestProfileChange(id, { menuImages }, current.restaurantName);
        return { menuImages: uploadedUrls.map((url) => ({ url, publicId: null })), profileChangeRequest };
    }

    await prisma.foodRestaurant.update({
        where: { id },
        data: { menuImages: mergeImageUrls(current.menuImages, uploadedUrls), ...BACK_TO_REVIEW },
    });
    if (current.status !== 'pending') {
        void notifyAdminsAboutRestaurantProfileReview(id, current.restaurantName || '');
    }
    return { menuImages: uploadedUrls.map((url) => ({ url, publicId: null })) };
};

/** Restaurant columns the public listing card renders. */
const PUBLIC_CARD_SELECT = {
    id: true, restaurantName: true, nameSlug: true, area: true, city: true, cuisines: true,
    profileImage: true, coverImages: true, menuImages: true,
    estimatedDeliveryTime: true, estimatedDeliveryTimeMinutes: true,
    offer: true, featuredDish: true, featuredPrice: true,
    highlightBadge: true, highlightBadges: true, freeDeliveryAbove: true,
    rating: true, totalRatings: true, isAcceptingOrders: true, status: true,
    pureVegRestaurant: true, createdAt: true,
    openingTime: true, closingTime: true, openDays: true,
    latitude: true, longitude: true, formattedAddress: true,
    addressLine1: true, addressLine2: true, state: true, pincode: true, landmark: true,
    verticalIds: true, outletGroupId: true,
};

/** Up to ten recommended dishes per restaurant, in one query for the whole page. */
const attachRecommendedItems = async (restaurants) => {
    const ids = restaurants.map((r) => r.id).filter(Boolean);
    if (!ids.length) return restaurants.map((r) => ({ ...r, recommendedItems: [] }));

    const items = await prisma.foodItem.findMany({
        where: { restaurantId: { in: ids }, isRecommended: true, approvalStatus: 'approved' },
        select: { id: true, restaurantId: true, categoryId: true, name: true, price: true, image: true },
        orderBy: { createdAt: 'desc' },
    });

    const byRestaurant = new Map();
    // Customer prices (admin price rules), same as the menu shows.
    for (const item of await applyAppPricing(items)) {
        const list = byRestaurant.get(item.restaurantId) || [];
        if (list.length < 10) {
            // price is Decimal, so it would otherwise reach the client as a string.
            list.push({ id: item.id, name: item.name, price: Number(item.price), image: item.image });
            byRestaurant.set(item.restaurantId, list);
        }
    }

    return restaurants.map((r) => ({ ...r, recommendedItems: byRestaurant.get(r.id) || [] }));
};

/**
 * A few dish photos per restaurant for the home card's slides — the app used
 * to download every listed restaurant's whole menu for these — and the names
 * of the dishes the restaurant chose as Must Try (empty when it chose none:
 * the app then falls back to the slides' dishes).
 */
const attachPreviewDishes = async (restaurants) => {
    const ids = restaurants.map((r) => r.id).filter(Boolean);
    const [rows, mustTry] = ids.length ? await Promise.all([
        prisma.$queryRaw`
        SELECT "restaurantId", "name", "image" FROM (
            SELECT "restaurantId", "name", "image",
                   row_number() OVER (PARTITION BY "restaurantId" ORDER BY "isMustTry" DESC, "isRecommended" DESC, "createdAt" DESC, "id") AS n
            FROM "food_items"
            WHERE "restaurantId" = ANY(${ids}) AND "approvalStatus"::text = 'approved' AND "isAvailable" AND "image" <> ''
        ) x WHERE n <= 6 ORDER BY "restaurantId", n`,
        prisma.foodItem.findMany({
            where: { restaurantId: { in: ids }, isMustTry: true, isAvailable: true, approvalStatus: 'approved' },
            select: { restaurantId: true, name: true },
            orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        }),
    ]) : [[], []];
    const byRestaurant = Map.groupBy(rows, (d) => d.restaurantId);
    const mustTryBy = Map.groupBy(mustTry, (d) => d.restaurantId);
    return restaurants.map((r) => ({
        ...r,
        previewDishes: (byRestaurant.get(r.id) || []).map(({ name, image }) => ({ name, image })),
        mustTryDishes: (mustTryBy.get(r.id) || []).map((d) => d.name),
    }));
};

/** The card shape the user app reads. */
const toPublicCard = (r) => ({
    ...toRestaurant(r),
    restaurantId: r.id,
    id: r.id,
    // The app reads `name`, and checks `profileImage.url`.
    name: r.restaurantName || '',
    rating: normalizeRatingValue(r.rating),
    totalRatings: normalizeTotalRatingsValue(r.totalRatings),
    profileImage: r.profileImage ? { url: r.profileImage } : null,
    coverImages: Array.isArray(r.coverImages) ? r.coverImages : [],
    menuImages: Array.isArray(r.menuImages) ? r.menuImages : [],
    openingTime: r.openingTime || null,
    closingTime: r.closingTime || null,
    openDays: Array.isArray(r.openDays) ? r.openDays : [],
    // Decimal, so it would otherwise reach the client as a string and the
    // card's `> 0` check would compare against "149".
    freeDeliveryAbove: r.freeDeliveryAbove == null ? null : Number(r.freeDeliveryAbove),
    // Label and colour travel with the key, so a tag added in the admin panel
    // shows in the app without an app update. highlightBadges/-Info carry
    // every tag; highlightBadge/-Info stay as the first one for older builds.
    ...badgeFields(r),
    // What /restaurants/:idOrSlug accepts besides the id.
    slug: r.nameSlug || slugifyRestaurantName(r.restaurantName),
    // Business verticals; empty means the default one (Food).
    verticalIds: Array.isArray(r.verticalIds) ? r.verticalIds : [],
    // Branches of the same brand share this; see /restaurants/:id/outlets.
    outletGroupId: r.outletGroupId || null,
});

const TOP_WINDOW_DAYS = 30;

/**
 * Score for "Top restaurants": rating x orders delivered in the last 30 days.
 * Exported for the tests.
 */
export const topRestaurantScores = async (ids, rows = []) => {
    if (!ids.length) return new Map();
    const since = new Date(Date.now() - TOP_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const delivered = await prisma.foodOrder.groupBy({
        by: ['restaurantId'],
        where: { restaurantId: { in: ids }, orderStatus: 'delivered', createdAt: { gte: since } },
        _count: { _all: true },
    });
    const count = new Map(delivered.map((d) => [d.restaurantId, d._count._all]));
    return new Map(rows.map((r) => [r.id, (Number(r.rating) || 0) * (count.get(r.id) || 0)]));
};

export const listApprovedRestaurants = async (query = {}) => {
    await loadHighlightBadges();
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const AND = [];
    const contains = (value) => ({
        contains: String(value).trim().slice(0, 80),
        mode: 'insensitive',
    });

    if (query.city && String(query.city).trim()) AND.push({ city: contains(query.city) });
    if (query.area && String(query.area).trim()) AND.push({ area: contains(query.area) });

    if (query.cuisine && String(query.cuisine).trim()) {
        const cuisineIds = await restaurantIdsMatchingCuisine(normalizeCuisine(query.cuisine));
        // No match means no results, not "ignore the filter".
        if (!cuisineIds.length) return { restaurants: [], total: 0, page, limit };
        AND.push({ id: { in: cuisineIds } });
    }

    if (query.hasOffers === 'true') {
        const activeOfferFilter = buildActivePublicOfferFilter();
        const [globalOffer, selectedOffers, zonedGlobalOffers] = await Promise.all([
            prisma.foodOffer.findFirst({
                where: { ...activeOfferFilter, restaurantScope: 'all', zoneIds: { isEmpty: true }, cityIds: { isEmpty: true } },
                select: { id: true },
            }),
            prisma.foodOffer.findMany({
                where: { ...activeOfferFilter, restaurantScope: 'selected' },
                select: { restaurantId: true, restaurantIds: true },
            }),
            // All-restaurant offers limited to zones/cities count for the
            // restaurants in those areas.
            prisma.foodOffer.findMany({
                where: {
                    ...activeOfferFilter,
                    restaurantScope: 'all',
                    OR: [{ zoneIds: { isEmpty: false } }, { cityIds: { isEmpty: false } }],
                },
                select: { zoneIds: true, cityIds: true },
            }),
        ]);
        const offerZoneIds = [...new Set(zonedGlobalOffers.flatMap((o) => o.zoneIds || []))].filter(isId);
        const offerCityIds = [...new Set(zonedGlobalOffers.flatMap((o) => o.cityIds || []))].filter(isId);

        // A live all-restaurants offer means everyone qualifies, so the filter
        // adds nothing and is skipped entirely.
        if (!globalOffer) {
            const eligibleIds = [
                ...new Set(
                    selectedOffers
                        .flatMap((offer) => [...(offer.restaurantIds || []), offer.restaurantId])
                        .map((id) => String(id || ''))
                        .filter(isId)
                ),
            ];

            AND.push({
                OR: [
                    // A restaurant's own banner text counts as an offer, as before.
                    { offer: { not: null, notIn: [''] } },
                    ...(eligibleIds.length ? [{ id: { in: eligibleIds } }] : []),
                    ...(offerZoneIds.length ? [{ zoneId: { in: offerZoneIds } }] : []),
                    ...(offerCityIds.length ? [{ zone: { cityId: { in: offerCityIds } } }] : []),
                ],
            });
        }
    }

    const minRating = toFiniteNumber(query.minRating);
    if (minRating !== null) AND.push({ rating: { gte: Math.max(0, Math.min(5, minRating)) } });

    const maxDeliveryTime = toFiniteNumber(query.maxDeliveryTime);
    if (maxDeliveryTime !== null) {
        AND.push({ estimatedDeliveryTimeMinutes: { lte: Math.max(0, Math.round(maxDeliveryTime)) } });
    }

    const maxPrice = toFiniteNumber(query.maxPrice);
    if (maxPrice !== null) AND.push({ featuredPrice: { lte: Math.max(0, maxPrice) } });

    if (query.topRated === 'true') AND.push({ rating: { gte: 4.5 } });
    if (query.trusted === 'true') AND.push({ totalRatings: { gte: 100 } });

    // ?verticalId= (or ?vertical=home food): one business vertical's section.
    const verticalPick = await verticalFilterFromQuery(query);
    if (verticalPick.none) return { restaurants: [], total: 0, page, limit };
    if (verticalPick.filter) AND.push(verticalPick.filter);

    if (query.search && String(query.search).trim()) {
        const raw = String(query.search).trim().slice(0, 80);
        if (raw.length >= 2) {
            const cuisineIds = await restaurantIdsMatchingCuisine(raw);
            AND.push({
                OR: [
                    { restaurantName: contains(raw) },
                    { area: contains(raw) },
                    { city: contains(raw) },
                    ...(cuisineIds.length ? [{ id: { in: cuisineIds } }] : []),
                ],
            });
        }
    }

    // Expired FSSAI licence: hidden while the admin's block is on.
    const fssaiFilter = await fssaiListingFilter();
    if (fssaiFilter) AND.push(fssaiFilter);

    // QA #212: a restaurant with nothing on its menu yet is not listed: the
    // customer could only open it to an empty page.
    AND.push({ foodItems: { some: { approvalStatus: 'approved' } } });

    const where = { status: 'approved', ...(AND.length ? { AND } : {}) };

    const lat = toFiniteNumber(query.lat);
    const lng = toFiniteNumber(query.lng);
    // radiusKm is preferred; maxDistance is the legacy frontend param.
    const radiusKm = toFiniteNumber(query.radiusKm) ?? toFiniteNumber(query.maxDistance);
    const sortBy = parseSortBy(query.sortBy);

    // The customer's own zone, found from the point, never from what the app
    // sends (see restaurantsInReach). Without a location there is no zone, and
    // listing every restaurant on the platform is not an answer.
    // ?includeOutOfRange=true (newer apps): restaurants of the customer's zone
    // that cannot deliver to them are listed too, after the ones that can, each
    // flagged isDeliverable: false with the reason, so the app can grey them out.
    // Older apps do not send it and get only what they can order from.
    const includeOutOfRange = String(query.includeOutOfRange || '') === 'true';
    const reach = await restaurantsInReach({ lat, lng, radiusKm, includeOutOfRange });
    if (reach.requiresLocation) {
        return { restaurants: [], total: 0, page, limit, outOfService: false, requiresLocation: true };
    }

    const { distanceById } = reach;
    const outOfRangeById = reach.outOfRangeById || new Map();
    if (!distanceById.size && !outOfRangeById.size) return { restaurants: [], total: 0, page, limit };
    const distanceOf = (id) => distanceById.get(id) ?? outOfRangeById.get(id)?.distanceKm ?? null;
    const deliverabilityOf = (r) => {
        if (!includeOutOfRange) return {};
        const out = outOfRangeById.get(r.id);
        if (!out) return { isDeliverable: true, deliveryLimitKm: null, notDeliverableReason: null };
        return {
            isDeliverable: false,
            deliveryLimitKm: out.limitKm,
            notDeliverableReason: outOfRangeMessage({
                restaurantName: r.restaurantName, distanceKm: out.distanceKm, limitKm: out.limitKm,
            }),
        };
    };

    // ponytail: the reachable set is fetched whole and paginated in memory,
    // because ordering by distance and by rating together cannot be pushed
    // down. Bounded by the delivery bands and a 2,000-row cap; if one area
    // ever holds more than that, this wants a materialised distance column.
    const inRange = await prisma.foodRestaurant.findMany({
        where: { ...where, id: { in: [...distanceById.keys(), ...outOfRangeById.keys()] } },
        select: PUBLIC_CARD_SELECT,
    });
    if (!inRange.length) return { restaurants: [], total: 0, page, limit };

    // Open status first: every list puts restaurants that can take an order now
    // ahead of the closed ones, never mixed.
    const withStatus = (await attachOutletTimingsToRestaurants(
        inRange.map((r) => ({ ...toPublicCard(r), distanceInKm: distanceOf(r.id) })),
    )).map((r) => withOpenStatus(r));
    // ?openOnly=true: leave out restaurants that cannot take an order right now
    // (closed by their hours or switched offline). By default they are listed
    // last, after the open ones.
    const cards = query.openOnly === 'true' ? withStatus.filter((r) => r.isOpenNow) : withStatus;

    const byDistance = (a, b) => (distanceOf(a.id) ?? Infinity) - (distanceOf(b.id) ?? Infinity);
    // Restaurants that deliver here always come before the ones that cannot.
    const deliverableFirst = (a, b) => Number(outOfRangeById.has(a.id)) - Number(outOfRangeById.has(b.id));

    // "Top restaurants" (sortBy=rating): rating x orders delivered in the last
    // 30 days, so a well-rated kitchen nobody orders from does not lead, and a
    // new one does not either. Never by date added.
    const topScore = sortBy === 'rating' ? await topRestaurantScores(cards.map((r) => r.id), cards) : null;

    const sorters = {
        rating: (a, b) => (topScore.get(b.id) ?? 0) - (topScore.get(a.id) ?? 0) || byDistance(a, b),
        'rating-high': (a, b) => b.rating - a.rating || byDistance(a, b),
        'rating-low': (a, b) => a.rating - b.rating || byDistance(a, b),
        'price-low': (a, b) =>
            Number(a.featuredPrice) - Number(b.featuredPrice) || byDistance(a, b),
        'price-high': (a, b) =>
            Number(b.featuredPrice) - Number(a.featuredPrice) || byDistance(a, b),
        newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
        deliveryTime: (a, b) =>
            (a.estimatedDeliveryTimeMinutes ?? Infinity) -
                (b.estimatedDeliveryTimeMinutes ?? Infinity) || byDistance(a, b),
    };
    // Nearest first unless another order was asked for.
    const within = sorters[sortBy] || byDistance;
    const sorted = cards.sort((a, b) => deliverableFirst(a, b) || openFirst(a, b) || within(a, b));

    const pageRows = sorted.slice(skip, skip + limit);
    const withRecommended = await attachPreviewDishes(await attachRecommendedItems(pageRows));
    const withOffers = await attachPublicOffersToRestaurants(withRecommended);
    // Other outlets of the same brand; 0 means hide the "other outlets" button.
    const outletCounts = await otherOutletCounts(pageRows);
    return {
        restaurants: withOffers.map((r) => {
            const card = normalizePublicRestaurantGeo(r, lat, lng);
            // distanceKm is the name the apps read; distanceInKm stays for older builds.
            return {
                ...card,
                distanceKm: card.distanceInKm ?? distanceOf(r.id),
                outletCount: outletCounts.get(r.id) || 0,
                ...deliverabilityOf(r),
            };
        }),
        total: sorted.length,
        page,
        limit,
    };
};

/**
 * What an anonymous caller may see of a restaurant.
 *
 * This endpoint has no auth: anyone with a restaurant id -- and the public list
 * hands those out -- gets whatever it returns. It used to select nothing at all,
 * so it returned the whole row: PAN and Aadhaar numbers and their document
 * scans, bank account and IFSC, the owner's personal email and phone, FCM push
 * tokens, and tokenVersion. Signing the media urls did not help, because the
 * response handed the caller a freshly signed one.
 *
 * So it is an allow-list, not a blocklist. A column added to the schema later is
 * private until someone deliberately names it here, which is the right default
 * for a table that holds identity documents.
 *
 * fssaiNumber stays: a food business licence number is meant to be displayed,
 * and the apps show it. The licence *scan* does not.
 */
const PUBLIC_RESTAURANT_SELECT = {
    id: true, restaurantName: true, restaurantNameNormalized: true,
    profileImage: true, coverImage: true, coverImages: true,
    galleryImages: true, menuImages: true, videos: true,
    cuisines: true, pureVegRestaurant: true, rating: true, totalRatings: true,
    featuredDish: true, featuredPrice: true, offer: true, highlightBadge: true,
    highlightBadges: true,
    menuSections: true,

    // Where it is, and when it is open.
    addressLine1: true, addressLine2: true, area: true, city: true, state: true,
    pincode: true, landmark: true, formattedAddress: true,
    latitude: true, longitude: true, zoneId: true,
    openingTime: true, closingTime: true, openDays: true,
    isAcceptingOrders: true, outsideHoursOverride: true,

    // What ordering from it costs and how long it takes.
    estimatedDeliveryTime: true, estimatedDeliveryTimeMinutes: true,
    deliveryRadiusKm: true, freeDeliveryAbove: true,
    // Per-order packing charge; the menu footer states it.
    packagingCharge: true,

    diningEnabled: true, diningMaxGuests: true, diningType: true,

    // Displayed on the listing, as the licence requires.
    fssaiNumber: true,
    // Read for the masked GST line below; never returned as stored.
    gstRegistered: true, gstNumber: true, gstLegalName: true,

    nameSlug: true,
    status: true, createdAt: true,
};

/**
 * A GSTIN as a bill may show it: the state code and the last three characters,
 * the rest hidden ("23ABCDE1234F1ZX" -> "23XXXXXXXXXX1ZX").
 */
export const maskGstNumber = (value) => {
    const gst = String(value || '').trim().toUpperCase();
    if (gst.length <= 5) return gst ? 'X'.repeat(gst.length) : null;
    return `${gst.slice(0, 2)}${'X'.repeat(gst.length - 5)}${gst.slice(-3)}`;
};

/** The public detail from a selected row: GST masked, and only when registered. */
export const toPublicRestaurantDetail = (doc) => {
    const { gstRegistered, gstNumber, gstLegalName, nameSlug, ...rest } = doc;
    return {
        ...toRestaurant(rest),
        rating: normalizeRatingValue(doc.rating),
        totalRatings: normalizeTotalRatingsValue(doc.totalRatings),
        slug: nameSlug || slugifyRestaurantName(doc.restaurantName),
        gstNumber: gstRegistered ? maskGstNumber(gstNumber) : null,
        gstLegalName: gstRegistered ? String(gstLegalName || '').trim() || null : null,
        ...badgeFields(doc),
        // Decimal; a number so the app can do sums with it.
        ...(doc.packagingCharge !== undefined ? { packagingCharge: Number(doc.packagingCharge) || 0 } : {}),
    };
};

export const getApprovedRestaurantByIdOrSlug = async (idOrSlug) => {
    const value = String(idOrSlug || '').trim();
    if (!value) return null;

    // Either an id or a slug. The slug matches nameSlug, which the database
    // derives from the name: restaurantNameNormalized kept punctuation and is
    // empty on restaurants an admin created, so slugs used to miss.
    const slug = isId(value) ? null : slugifyRestaurantName(value);
    if (!isId(value) && !slug) return null;
    const where = isId(value)
        ? { id: value, status: 'approved' }
        : { nameSlug: slug, status: 'approved' };

    let doc = await prisma.foodRestaurant.findFirst({
        where,
        select: PUBLIC_RESTAURANT_SELECT,
        orderBy: { createdAt: 'asc' },
    });
    // A slug the restaurant had before a rename still opens it.
    if (!doc && slug) {
        const formerId = await restaurantIdForFormerSlug(slug);
        if (formerId) {
            doc = await prisma.foodRestaurant.findFirst({
                where: { id: formerId, status: 'approved' },
                select: PUBLIC_RESTAURANT_SELECT,
            });
        }
    }
    if (!doc) return null;
    await loadHighlightBadges();

    const [withTimings] = await attachOutletTimingsToRestaurants([
        normalizePublicRestaurantGeo(stripPendingLocationFromPublicRestaurant(toPublicRestaurantDetail(doc))),
    ]);
    return withOpenStatus(withTimings);
};

export const listPublicOffers = async (query = {}) => {
    const { subtotal, restaurantId, userId } = query;
    const now = new Date();
    const filter = buildActivePublicOfferFilter(now);

    // Global coupons, or ones naming this restaurant.
    if (isId(restaurantId)) {
        filter.AND.push({
            OR: [
                { restaurantScope: 'all' },
                {
                    restaurantScope: 'selected',
                    OR: [
                        { restaurantIds: { has: String(restaurantId) } },
                        { restaurantId: String(restaurantId) },
                    ],
                },
            ],
        });
    }

    // A coupon issued to named customers is only listed for those customers.
    // Redemption is checked separately, so this is about not dangling a code
    // in front of someone who cannot use it.
    if (isId(userId)) {
        filter.AND.push({ OR: [{ customerScope: { not: 'specific' } }, { customerIds: { has: String(userId) } }] });
    } else {
        // No signed-in customer, so nobody matches an allow-list.
        filter.AND.push({ customerScope: { not: 'specific' } });
    }

    // Order-stage offers: the first-order one until there is an order, the
    // others once unlocked.
    const unlockedOffers = await usableStageOffers(userId);
    const hasOrdered = isId(userId) && (await prisma.foodOrder.count({ where: realOrdersOf(userId) })) > 0;
    filter.AND.push({
        OR: [{ orderStage: null }, ...(hasOrdered ? [] : [{ orderStage: 1 }]), { id: { in: [...unlockedOffers.keys()] } }],
    });

    // A returning customer does not see first-order-only coupons.
    if (isId(userId)) {
        const orderCount = await prisma.foodOrder.count({ where: { userId: String(userId) } });
        if (orderCount > 0) {
            // The enum's Prisma name is first_time; 'first-time' is its @map.
            filter.AND.push({ customerScope: { not: 'first_time' }, isFirstOrderOnly: false });
        }
    }

    // Infinity (`1e999`) and absurdly large values used to reach the query and
    // fail it. Any real cart is far below the ceiling, and a larger value means
    // the same thing for a minimum-order check: every offer qualifies.
    if (subtotal !== undefined && subtotal !== null && subtotal !== '' && Number.isFinite(Number(subtotal))) {
        const numericSubtotal = Math.min(Number(subtotal), 10_000_000);
        if (numericSubtotal > 0) {
            // minOrderValue is never null (it defaults to 0), and Prisma refuses a
            // null test on a required column -- which failed every request that
            // passed a subtotal. "No minimum" is simply 0, which lte already covers.
            filter.AND.push({ minOrderValue: { lte: numericSubtotal } });
        }
    }

    const listAll = await prisma.foodOffer.findMany({
        where: filter,
        orderBy: { createdAt: 'desc' },
    });
    // Zone/city-limited coupons: the zone is the restaurant's when one is
    // asked about (what checkout uses), else ?zoneId=, else ?lat=&lng=. With
    // no zone known, limited coupons are left out rather than risk listing
    // one checkout would refuse.
    let listZoneId = null;
    if (listAll.some(isZoneRestricted)) {
        if (isId(restaurantId)) {
            const r = await prisma.foodRestaurant.findUnique({
                where: { id: String(restaurantId) },
                select: { zoneId: true },
            });
            listZoneId = r?.zoneId || null;
        }
        if (!listZoneId && isId(query.zoneId)) listZoneId = String(query.zoneId);
        if (!listZoneId && query.lat != null && query.lng != null) {
            listZoneId = (await zoneForCustomer(query.lat, query.lng).catch(() => null))?.id || null;
        }
    }
    const listCityId = listZoneId ? (await cityIdsOfZones([listZoneId])).get(listZoneId) || null : null;

    // A lunch-only code is not shown at dinner: checkout would refuse it, and
    // advertising a coupon that fails at the till is worse than not showing it.
    const listMainZoneId = listZoneId ? await mainZoneIdOf(listZoneId) : null;
    const list = listAll.filter((o) => checkSchedule(o, now).ok && offerCoversZone(o, listZoneId, listCityId, listMainZoneId));

    // restaurantIds is a plain array column, so the second .populate() has no
    // relation to walk. Every named restaurant across every offer is fetched
    // once here instead.
    const namedIds = [
        ...new Set(
            list
                .flatMap((offer) => [...(offer.restaurantIds || []), offer.restaurantId])
                .map((id) => String(id || ''))
                .filter(isId)
        ),
    ];
    const namedRestaurants = namedIds.length
        ? await prisma.foodRestaurant.findMany({
            where: { id: { in: namedIds } },
            select: {
                id: true, restaurantName: true, restaurantNameNormalized: true,
                profileImage: true, estimatedDeliveryTime: true, rating: true,
            },
        })
        : [];
    const restaurantById = new Map(namedRestaurants.map((r) => [r.id, r]));

    let allOffers = list.map((o) => {
        const selectedIds = (o.restaurantIds || []).length
            ? o.restaurantIds.map(String)
            : o.restaurantId ? [String(o.restaurantId)] : [];
        const selectedRestaurants = selectedIds.map((id) => restaurantById.get(id)).filter(Boolean);

        // Prefer the restaurant the caller asked about, so its own name and
        // rating appear on the card rather than an arbitrary other outlet's.
        const restaurant =
            selectedRestaurants.find((item) => item.id === String(restaurantId || '')) ||
            selectedRestaurants[0] ||
            null;

        const restaurantName =
            o.restaurantScope === 'selected'
                ? restaurant?.restaurantName || 'Selected Restaurants'
                : 'All Restaurants';

        const discountValue = Number(o.discountValue) || 0;
        const title =
            o.discountType === 'percentage' ? `${discountValue}% OFF`
                : o.discountType === 'free_delivery' ? 'Free Delivery' : `Flat ₹${discountValue} OFF`;

        return {
            id: o.id,
            offerId: o.id,
            couponCode: o.couponCode,
            title,
            discountType: o.discountType,
            discountValue,
            maxDiscount: o.maxDiscount === null ? null : Number(o.maxDiscount),
            perUserLimit: o.perUserLimit ?? null,
            customerScope: o.customerScope,
            isFirstOrderOnly: !!o.isFirstOrderOnly,
            // True: cannot be used together with another offer.
            isExclusive: !!o.isExclusive,
            // bank | free_delivery | new_user | top_brands | combo, or null.
            category: o.category || null,
            restaurantScope: o.restaurantScope,
            restaurantId:
                restaurant?.id || (o.restaurantScope === 'selected' ? o.restaurantId : null),
            restaurantIds: selectedIds,
            restaurantName,
            restaurantSlug: restaurant?.restaurantNameNormalized || undefined,
            restaurantImage: restaurant?.profileImage || null,
            deliveryTime: restaurant?.estimatedDeliveryTime || null,
            restaurantRating: Number(restaurant?.rating) || 0,
            endDate: unlockedOffers.get(o.id) || o.endDate || null,
            // 1, 2 or 3 for a first, second or third order offer, else null.
            orderStage: o.orderStage ?? null,
            showInCart: o.showInCart !== false,
            minOrderValue: Number(o.minOrderValue) || 0,
            // "50% OFF up to ₹100" and ["on orders above ₹199", "Mon-Fri", ...],
            // worded once in offerRules so every screen says the same thing.
            headline: describeDiscount(o),
            conditions: describeConditions(o),
            activeDays: o.activeDays || [],
            activeFromTime: o.activeFromTime || null,
            activeToTime: o.activeToTime || null,
            newToRestaurantOnly: o.newToRestaurantOnly === true,
            // Empty = everywhere; otherwise the zones/cities it works in.
            zoneIds: o.zoneIds || [],
            cityIds: o.cityIds || [],
            // Both empty = every dish.
            itemIds: o.itemIds || [],
            categoryNames: o.categoryNames || [],
        };
    });

    // Drop coupons this user has already used up.
    if (isId(userId)) {
        const usages = await prisma.foodOfferUsage.findMany({
            where: { userId: String(userId) },
            select: { offerId: true, count: true },
        });
        const usageMap = new Map(usages.map((u) => [u.offerId, Number(u.count || 0)]));

        allOffers = allOffers.filter((o) => {
            const perUserLimit = Number(o.perUserLimit || 0);
            if (perUserLimit <= 0) return true;
            return (usageMap.get(o.id) || 0) < perUserLimit;
        });
    }

    return { allOffers, groupedByOffer: {} };
};

export const getRestaurantComplaints = async (restaurantId, query = {}) => {
    const { getRestaurantComplaints: getComplaintsInternal } = await import('../../admin/services/admin.service.js');
    return getComplaintsInternal({ ...query, restaurantId });
};


/**
 * The columns a restaurant-created offer is written with, from a validated
 * payload. Create and edit share it so an edit cannot quietly widen an offer
 * past what creating one allows.
 *
 * A restaurant always funds its own offer, only for itself, and cannot aim it at
 * named customers -- it has no way to know customer ids, and a platform-wide
 * allow-list is the admin's tool.
 */
const restaurantOfferData = (restaurantId, payload) => {
    if (payload.customerScope === 'specific') {
        throw new ValidationError('Restaurant coupons can be for everyone, first orders, or new customers');
    }
    return {
        couponCode: payload.couponCode,
        discountType: payload.discountType,
        discountValue: payload.discountValue,
        customerScope: payload.customerScope || 'all',
        customerIds: [],
        restaurantScope: 'selected',
        restaurantId: String(restaurantId),
        restaurantIds: [String(restaurantId)],
        minOrderValue: payload.minOrderValue ?? 0,
        maxDiscount: payload.maxDiscount ?? null,
        usageLimit: payload.usageLimit ?? null,
        perUserLimit: payload.perUserLimit ?? null,
        startDate: payload.startDate ?? null,
        endDate: payload.endDate ?? null,
        isFirstOrderOnly: payload.isFirstOrderOnly ?? false,
        activeDays: payload.activeDays ?? [],
        activeFromTime: payload.activeFromTime ?? null,
        activeToTime: payload.activeToTime ?? null,
        newToRestaurantOnly: payload.newToRestaurantOnly === true,
        createdByRole: 'RESTAURANT',
        // A restaurant-funded offer: the platform contributes nothing.
        adminBearPercentage: 0,
        restaurantBearPercentage: 100,
    };
};

const OWNED_BY = (restaurantId, offerId) => ({
    id: String(offerId),
    restaurantId: String(restaurantId),
    createdByRole: 'RESTAURANT',
});

/** Orders that count toward an offer's results: placed, paid for, not cancelled. */
const COUNTED_ORDER_STATUSES = {
    notIn: ['pending_payment', 'cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'],
};

/**
 * Create a new offer for a restaurant.
 */
export async function createRestaurantOffer(restaurantId, payload) {
    const data = restaurantOfferData(restaurantId, payload);
    try {
        return await prisma.foodOffer.create({
            data: {
                ...data,
                showInCart: true,
                // An offer created already expired starts inactive rather than
                // appearing live for the instant before a job catches it.
                status: data.endDate && new Date(data.endDate).getTime() <= Date.now() ? 'inactive' : 'active',
            },
        });
    } catch (error) {
        // couponCode is unique in the database. Checking first and then
        // inserting let two restaurants claim the same code concurrently.
        if (error?.code === 'P2002') throw new ValidationError('That coupon code is already taken. Try another.');
        throw error;
    }
}

/**
 * Edit an offer the restaurant owns.
 *
 * The code is fixed once anyone has redeemed it: customers were told that code,
 * and it is what past orders are recorded under, so renaming it would orphan
 * the offer's own history.
 */
export async function updateRestaurantOffer(restaurantId, offerId, payload) {
    if (!isId(offerId)) throw new NotFoundError('Offer not found or not owned by you');
    const existing = await prisma.foodOffer.findFirst({
        where: OWNED_BY(restaurantId, offerId),
        select: { id: true, couponCode: true, usedCount: true },
    });
    if (!existing) throw new NotFoundError('Offer not found or not owned by you');

    const data = restaurantOfferData(restaurantId, payload);
    if (Number(existing.usedCount) > 0 && data.couponCode !== existing.couponCode) {
        throw new ValidationError('The code cannot be changed after customers have used it');
    }
    if (Number(data.usageLimit) > 0 && Number(existing.usedCount) > Number(data.usageLimit)) {
        throw new ValidationError(`It has already been used ${existing.usedCount} times; set the total limit to at least that`);
    }

    try {
        const { count } = await prisma.foodOffer.updateMany({ where: OWNED_BY(restaurantId, offerId), data });
        if (count === 0) throw new NotFoundError('Offer not found or not owned by you');
    } catch (error) {
        if (error?.code === 'P2002') throw new ValidationError('That coupon code is already taken. Try another.');
        throw error;
    }
    return getRestaurantOffer(restaurantId, offerId);
}

/**
 * Results for a set of offers: how often each was redeemed, by how many
 * customers, what it cost the restaurant and what it sold.
 */
const offerResults = async (restaurantId, offers) => {
    if (!offers.length) return new Map();
    const codes = offers.map((o) => o.couponCode);
    const [orders, customers] = await Promise.all([
        prisma.foodOrder.findMany({
            where: {
                restaurantId: String(restaurantId),
                ...usedAnyCode(codes),
                orderStatus: COUNTED_ORDER_STATUSES,
            },
            select: { couponCode: true, discount: true, appliedOffers: true, subtotal: true },
        }),
        prisma.foodOfferUsage.groupBy({
            by: ['offerId'],
            where: { offerId: { in: offers.map((o) => o.id) } },
            _count: { _all: true },
        }),
    ]);
    const byCode = new Map();
    for (const order of orders) {
        for (const used of offersOnOrder(order)) {
            const row = byCode.get(used.code) || { orders: 0, discount: 0, sales: 0 };
            row.orders += 1;
            row.discount += offerValue(used);
            row.sales += Number(order.subtotal) || 0;
            byCode.set(used.code, row);
        }
    }
    const customersByOffer = new Map(customers.map((r) => [r.offerId, r._count._all]));
    return new Map(offers.map((o) => {
        const row = byCode.get(o.couponCode);
        return [o.id, {
            orders: row?.orders || 0,
            customers: customersByOffer.get(o.id) || 0,
            discountGiven: Math.round((row?.discount || 0) * 100) / 100,
            sales: Math.round((row?.sales || 0) * 100) / 100,
        }];
    }));
};

const presentOffer = (offer, results, now = new Date()) => ({
    ...offer,
    id: offer.id,
    offerId: offer.id,
    state: offerLifecycle(offer, now),
    headline: describeDiscount(offer),
    conditions: describeConditions(offer),
    results: results || { orders: 0, customers: 0, discountGiven: 0, sales: 0 },
    // Deleting is only for mistakes; a used offer is ended instead, so its
    // results stay on the books.
    canDelete: Number(offer.usedCount) === 0,
    canChangeCode: Number(offer.usedCount) === 0,
});

/**
 * List offers for a specific restaurant, with how each is doing.
 */
export async function listRestaurantOffers(restaurantId) {
    const list = await prisma.foodOffer.findMany({
        where: { restaurantId: String(restaurantId), restaurantScope: 'selected', createdByRole: 'RESTAURANT' },
        orderBy: { createdAt: 'desc' },
    });
    const results = await offerResults(restaurantId, list);
    const now = new Date();
    return list.map((offer) => presentOffer(offer, results.get(offer.id), now));
}

/**
 * One offer the restaurant owns, for the edit screen.
 */
export async function getRestaurantOffer(restaurantId, offerId) {
    if (!isId(offerId)) throw new NotFoundError('Offer not found or not owned by you');
    const offer = await prisma.foodOffer.findFirst({ where: OWNED_BY(restaurantId, offerId) });
    if (!offer) throw new NotFoundError('Offer not found or not owned by you');
    const results = await offerResults(restaurantId, [offer]);
    return presentOffer(offer, results.get(offer.id));
}

/**
 * Delete a restaurant offer that nobody has used.
 */
export async function deleteRestaurantOffer(restaurantId, offerId) {
    if (!isId(offerId)) throw new NotFoundError('Offer not found or not owned by you');

    // Ownership and never-used are part of the delete itself, so an order
    // redeeming the code between a check and the delete cannot leave orders
    // pointing at an offer that no longer exists.
    const { count } = await prisma.foodOffer.deleteMany({
        where: { ...OWNED_BY(restaurantId, offerId), usedCount: 0 },
    });
    if (count === 0) {
        const exists = await prisma.foodOffer.findFirst({
            where: OWNED_BY(restaurantId, offerId),
            select: { usedCount: true },
        });
        if (exists) {
            const n = Number(exists.usedCount);
            throw new ValidationError(`This offer has been used ${n} time${n === 1 ? '' : 's'}. End it instead, so its results are kept.`);
        }
        throw new NotFoundError('Offer not found or not owned by you');
    }
    return true;
}

/**
 * Pause, resume or end a restaurant offer.
 */
export async function updateRestaurantOfferStatus(restaurantId, offerId, status) {
    const allowedStatus = ['active', 'paused', 'inactive'];
    if (!allowedStatus.includes(status)) throw new ValidationError('Invalid status');
    if (!isId(offerId)) throw new NotFoundError('Offer not found or not owned by you');

    const where = OWNED_BY(restaurantId, offerId);
    if (status === 'active') {
        const offer = await prisma.foodOffer.findFirst({ where, select: { endDate: true, usageLimit: true, usedCount: true } });
        if (!offer) throw new NotFoundError('Offer not found or not owned by you');
        // Resuming these would show "live" on a code checkout refuses.
        if (offer.endDate && new Date(offer.endDate).getTime() <= Date.now()) {
            throw new ValidationError('This offer has ended. Edit it and set a later end date to run it again.');
        }
        if (Number(offer.usageLimit) > 0 && Number(offer.usedCount) >= Number(offer.usageLimit)) {
            throw new ValidationError('This offer has reached its redemption limit. Raise the limit to run it again.');
        }
    }

    const { count } = await prisma.foodOffer.updateMany({ where, data: { status } });
    if (count === 0) throw new NotFoundError('Offer not found or not owned by you');
    return getRestaurantOffer(restaurantId, offerId);
}

/**
 * Permanently delete a restaurant and everything it owns.
 *
 * Mongo deleted the restaurant and left its orders, transactions, invoices and
 * support tickets pointing at an id that no longer existed. Those are the
 * platform's books, not the restaurant's, so they are checked for rather than
 * destroyed: a restaurant that has ever traded cannot be erased.
 *
 * What the restaurant genuinely owns — its dishes, addons, timings, banners —
 * goes with it, most of it through ON DELETE CASCADE.
 */
export const deleteCurrentRestaurantAccount = async (restaurantId) => {
    if (!isId(restaurantId)) throw new ValidationError('Invalid restaurant id');
    const id = String(restaurantId);

    const restaurant = await prisma.foodRestaurant.findUnique({ where: { id } });
    if (!restaurant) throw new NotFoundError('Restaurant not found');

    const [orders, transactions, invoices] = await Promise.all([
        prisma.foodOrder.count({ where: { restaurantId: id } }),
        prisma.foodTransaction.count({ where: { restaurantId: id } }),
        prisma.foodSubscriptionInvoice.count({ where: { restaurantId: id } }),
    ]);

    if (orders || transactions || invoices) {
        throw new ValidationError(
            'This restaurant has order or billing history and cannot be deleted. Contact support to close the account instead.',
        );
    }

    await prisma.$transaction(async (tx) => {
        // Categories the restaurant created are its own; the FK is RESTRICT
        // because a global category must never vanish with one restaurant.
        await tx.foodCategory.deleteMany({ where: { restaurantId: id } });
        await tx.foodCategory.updateMany({
            where: { createdByRestaurantId: id },
            data: { createdByRestaurantId: null },
        });
        await tx.foodOffer.deleteMany({ where: { restaurantId: id } });
        await tx.foodSupportTicket.deleteMany({ where: { restaurantId: id } });
        await tx.foodRestaurantSupportTicket.deleteMany({ where: { restaurantId: id } });
        await tx.feedbackExperience.deleteMany({ where: { restaurantId: id } });
        await tx.foodRestaurantWithdrawal.deleteMany({ where: { restaurantId: id } });
        await tx.foodSubscriptionTransaction.deleteMany({ where: { restaurantId: id } });
        await tx.foodRestaurantSubscriptionHistory.deleteMany({ where: { restaurantId: id } });

        // Dishes, addons, outlet timings, banners, dining and gourmet entries
        // all cascade from this.
        await tx.foodRestaurant.delete({ where: { id } });
    });

    return { success: true };
};

/**
 * A lead: somebody who filled in the "list my restaurant" form without going
 * through registration. Admin works through these in
 * adminRestaurantLifecycle.service.js.
 */
export const submitUnregisteredRestaurant = async (body = {}) => {
    const fields = ['ownerName', 'restaurantName', 'mobileNumber', 'emailId', 'location'];
    const data = {};

    for (const field of fields) {
        const value = String(body[field] ?? '').trim();
        if (!value) throw new ValidationError('All fields are required');
        data[field] = value;
    }

    return prisma.foodUnregisteredRestaurant.create({ data });
};
