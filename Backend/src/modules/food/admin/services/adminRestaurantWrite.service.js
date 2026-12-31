import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { normalizeMediaUrlForStorage } from '../../../../services/storage.service.js';
import { fromRestaurantLocation, toRestaurant } from '../../restaurant/restaurant.mapper.js';
import {
    DAY_NAMES,
    normalizeDayName,
    normalizeRestaurantTime,
    parseBooleanLike,
    toFiniteNumber,
    toDeliveryRadiusKm,
    toFreeDeliveryAbove,
    toGstRate,
    toPackagingCharge,
    readTimeSlots,
    validateOpeningClosingTimes,
} from './adminRestaurantWrite.helpers.js';
import { resolveBadgeWrite } from './highlightBadge.service.js';

/**
 * Creating and editing a restaurant from the admin panel, extracted from
 * admin.service.js.
 *
 * These are the two long field-mapping functions. What changed with Postgres is
 * mostly shape: the nested `location` subdocument is flat columns (the mapper
 * owns that translation), `diningSettings` is three columns, and a phone
 * collision is decided by the database rather than by a lookup first.
 */

const toStr = (v) => (v != null ? String(v).trim() : '');

/**
 * An Indian mobile number, or a clear error. The add form already limits the
 * box to ten digits, but the API took anything, so a value like
 * "79728344422222222222sfsadasdads" could still be saved through it or through
 * the edit form. A +91 / 0 prefix and spaces or dashes are allowed; what is
 * stored is unchanged, only checked.
 */
const assertIndianMobile = (value, label) => {
    const raw = toStr(value);
    if (!raw) return raw;
    if (!/^[+\d\s()-]+$/.test(raw)) throw new ValidationError(`${label} can contain digits only`);
    const digits = raw.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(digits)) {
        throw new ValidationError(`${label} must be a valid 10-digit mobile number`);
    }
    return raw;
};

/**
 * Format checks for the owner's email and the tax, licence and bank numbers
 * (admin issue #29). Like the phone check, an empty value is allowed (these
 * are optional) and anything else must look like the real thing. Codes are
 * stored trimmed and upper-cased, since "abcde1234f" is the same PAN.
 */
const IDENTITY_FORMATS = {
    ownerEmail: {
        label: 'Owner email',
        normalize: (v) => v.toLowerCase(),
        pattern: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/,
        hint: 'a valid email address',
    },
    panNumber: {
        label: 'PAN',
        normalize: (v) => v.toUpperCase(),
        pattern: /^[A-Z]{5}\d{4}[A-Z]$/,
        hint: '10 characters like ABCDE1234F',
    },
    gstNumber: {
        label: 'GSTIN',
        normalize: (v) => v.toUpperCase(),
        pattern: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
        hint: '15 characters like 27ABCDE1234F1Z5',
    },
    fssaiNumber: {
        label: 'FSSAI number',
        normalize: (v) => v,
        pattern: /^\d{14}$/,
        hint: 'exactly 14 digits',
    },
    ifscCode: {
        label: 'IFSC code',
        normalize: (v) => v.toUpperCase(),
        pattern: /^[A-Z]{4}0[A-Z0-9]{6}$/,
        hint: '11 characters like SBIN0001234',
    },
    accountNumber: {
        label: 'Bank account number',
        normalize: (v) => v,
        pattern: /^\d{9,18}$/,
        hint: '9 to 18 digits',
    },
};

export const checkIdentityField = (key, value) => {
    const format = IDENTITY_FORMATS[key];
    const raw = toStr(value);
    if (!raw) return raw;
    const normalized = format.normalize(raw);
    if (!format.pattern.test(normalized)) {
        throw new ValidationError(`${format.label} must be ${format.hint}`);
    }
    return normalized;
};

const getUrl = (v) => (v && typeof v === 'object' ? v.url : v);

// Through the normalizer, not raw. An admin edit posts back the urls the GET
// handed it, and those are signed and expiring -- see
// normalizeMediaUrlForStorage.
const toUrl = (v) => normalizeMediaUrlForStorage(toStr(getUrl(v))) || undefined;
const toUrlList = (value, max) => {
    const list = Array.isArray(value) ? value : [value];
    return list
        .map((v) => normalizeMediaUrlForStorage(toStr(getUrl(v))))
        .filter(Boolean)
        .slice(0, max);
};

const ZONE_DETAIL = {
    select: { id: true, name: true, zoneName: true, serviceLocation: true, isActive: true },
};

/**
 * Keep the day-wise outlet timings in step with the simple opening/closing
 * fields an admin edits.
 *
 * A day the restaurant has already closed stays closed — only the hours move.
 */
const syncOutletTimings = async (tx, restaurant, slots) => {
    const openingTime = normalizeRestaurantTime(restaurant?.openingTime) || '09:00';
    const closingTime = normalizeRestaurantTime(restaurant?.closingTime) || '22:00';

    const openDays = Array.isArray(restaurant?.openDays)
        ? [...new Set(restaurant.openDays.map(normalizeDayName).filter(Boolean))]
        : [];
    const fallbackOpenDays = new Set(openDays.length ? openDays : DAY_NAMES);

    const existing = await tx.foodRestaurantOutletTimings.findUnique({
        where: { restaurantId: restaurant.id },
        select: { timings: true },
    });
    const existingTimings = Array.isArray(existing?.timings) ? existing.timings : [];

    const timings = DAY_NAMES.map((day) => {
        const current = existingTimings.find((slot) => normalizeDayName(slot?.day) === day);
        const isOpen = current ? current.isOpen !== false : fallbackOpenDays.has(day);
        return {
            day,
            isOpen,
            openingTime: isOpen ? openingTime : '',
            closingTime: isOpen ? closingTime : '',
            ...(slots ? { slots: isOpen ? slots : [] } : {}),
        };
    });

    await tx.foodRestaurantOutletTimings.upsert({
        where: { restaurantId: restaurant.id },
        create: { restaurantId: restaurant.id, timings },
        update: { timings },
    });
};

/**
 * Editing a restaurant changes the cached public payload.
 *
 * Invalidated on every edit, not only a timings change: the name, cuisines and
 * every image field are part of that payload, so editing an image and seeing
 * the old one for the rest of the TTL was indistinguishable from the upload
 * having failed.
 */
const dropPublicCaches = async () => {
    const { invalidateCache } = await import('../../../../middleware/cache.js');
    void invalidateCache('restaurants:*');
    void invalidateCache('restaurant_detail:*');
    void invalidateCache('restaurant_timings:*');
};

export async function updateRestaurantById(id, body = {}) {
    if (!isId(id)) return null;

    const existing = await prisma.foodRestaurant.findUnique({ where: { id: String(id) } });
    if (!existing) return null;

    const data = {};

    if (body.name !== undefined || body.restaurantName !== undefined) {
        const name = toStr(body.name !== undefined ? body.name : body.restaurantName);
        if (!name) throw new ValidationError('Restaurant name cannot be empty');
        data.restaurantName = name;
    }

    if (body.ownerName !== undefined) data.ownerName = toStr(body.ownerName);
    // Checked only when changed: an edit form posts every field back, and an
    // old record saved before this check must still be editable.
    for (const key of Object.keys(IDENTITY_FORMATS)) {
        if (body[key] === undefined) continue;
        const unchanged = toStr(body[key]).toLowerCase() === toStr(existing[key]).toLowerCase();
        data[key] = unchanged ? toStr(body[key]) : checkIdentityField(key, body[key]);
        if (key === 'ownerEmail') data[key] = data[key].toLowerCase();
    }
    if (body.ownerPhone !== undefined && toStr(body.ownerPhone) !== toStr(existing.ownerPhone)) {
        data.ownerPhone = assertIndianMobile(body.ownerPhone, 'Owner phone');
        if (!data.ownerPhone) throw new ValidationError('Owner phone cannot be empty');
    }
    if (
        body.primaryContactNumber !== undefined &&
        toStr(body.primaryContactNumber) !== toStr(existing.primaryContactNumber)
    ) {
        data.primaryContactNumber = assertIndianMobile(body.primaryContactNumber, 'Primary contact number');
    }

    if (body.pureVegRestaurant !== undefined) {
        data.pureVegRestaurant = parseBooleanLike(body.pureVegRestaurant, 'pureVegRestaurant');
        // A pure veg restaurant cannot keep non-veg dishes: switching it while
        // they exist left them on its menu with a non-veg mark.
        if (data.pureVegRestaurant === true && existing.pureVegRestaurant !== true) {
            // Egg dishes count too: pure veg means no egg.
            const nonVeg = await prisma.foodItem.count({ where: { restaurantId: existing.id, foodType: { not: 'Veg' } } });
            if (nonVeg > 0) {
                throw new ValidationError(
                    `${nonVeg} dish${nonVeg === 1 ? ' is' : 'es are'} marked Non-veg or Egg. Mark ${nonVeg === 1 ? 'it' : 'them'} Veg or remove ${nonVeg === 1 ? 'it' : 'them'} before making this a pure veg restaurant.`,
                );
            }
        }
    }

    if (body.isAcceptingOrders !== undefined) {
        data.isAcceptingOrders = parseBooleanLike(body.isAcceptingOrders, 'isAcceptingOrders');
        // Going back online clears a manual force-offline.
        data.outsideHoursOverride = false;
        // Offline from here holds until an admin puts it back online.
        data.offlineByAdmin = !data.isAcceptingOrders;
    }

    if (body.cuisines !== undefined) {
        if (Array.isArray(body.cuisines)) {
            data.cuisines = body.cuisines.map(toStr).filter(Boolean).slice(0, 50);
        } else if (typeof body.cuisines === 'string') {
            data.cuisines = body.cuisines.split(',').map(toStr).filter(Boolean).slice(0, 50);
        } else {
            throw new ValidationError('cuisines must be an array or comma-separated string');
        }
    }

    if (body.openingTime !== undefined) {
        data.openingTime = normalizeRestaurantTime(body.openingTime) || '';
    }
    if (body.closingTime !== undefined) {
        data.closingTime = normalizeRestaurantTime(body.closingTime) || '';
    }
    validateOpeningClosingTimes(
        data.openingTime ?? existing.openingTime,
        data.closingTime ?? existing.closingTime,
    );

    if (Array.isArray(body.openDays)) data.openDays = body.openDays.map(toStr).filter(Boolean);
    if (body.offer !== undefined) data.offer = toStr(body.offer);

    if (body.estimatedDeliveryTime !== undefined) {
        data.estimatedDeliveryTime = toStr(body.estimatedDeliveryTime);
    }
    if (body.estimatedDeliveryTimeMinutes !== undefined) {
        const minutes = toFiniteNumber(body.estimatedDeliveryTimeMinutes);
        if (minutes === null) data.estimatedDeliveryTimeMinutes = null;
        else if (minutes < 0) throw new ValidationError('estimatedDeliveryTimeMinutes must be >= 0');
        else data.estimatedDeliveryTimeMinutes = Math.round(minutes);
    }

    // Business and documents
    if (body.aadhaarNumber !== undefined) data.aadhaarNumber = toStr(body.aadhaarNumber);
    if (body.nameOnPan !== undefined) data.nameOnPan = toStr(body.nameOnPan);
    if (body.gstRegistered !== undefined) {
        data.gstRegistered = parseBooleanLike(body.gstRegistered, 'gstRegistered');
    }
    if (body.gstRate !== undefined) data.gstRate = toGstRate(body.gstRate);
    if (body.gstLegalName !== undefined) data.gstLegalName = toStr(body.gstLegalName);
    if (body.gstAddress !== undefined) data.gstAddress = toStr(body.gstAddress);
    if (body.fssaiExpiry !== undefined) {
        data.fssaiExpiry = body.fssaiExpiry ? new Date(body.fssaiExpiry) : null;
    }

    // Bank details
    if (body.accountHolderName !== undefined) data.accountHolderName = toStr(body.accountHolderName);
    if (body.accountType !== undefined) data.accountType = toStr(body.accountType);
    // UPI was stored by onboarding but could not be corrected by an admin.
    if (body.upiId !== undefined) data.upiId = toStr(body.upiId);
    if (body.upiQrImage !== undefined) data.upiQrImage = toUrl(body.upiQrImage) ?? '';

    if (body.featuredDish !== undefined) data.featuredDish = toStr(body.featuredDish);
    if (body.featuredPrice !== undefined) data.featuredPrice = toFiniteNumber(body.featuredPrice);

    // Blank follows the platform default; zero would hide the restaurant from
    // everyone, so it is refused the same way the platform setting is.
    if (body.deliveryRadiusKm !== undefined) {
        data.deliveryRadiusKm = toDeliveryRadiusKm(body.deliveryRadiusKm);
    }

    // Discovery-card merchandising.
    // highlightBadges (the list) wins; an old client sending one highlightBadge
    // still works. Both columns are written so they never disagree.
    const badgeWrite = await resolveBadgeWrite(body);
    if (badgeWrite) Object.assign(data, badgeWrite);
    if (body.packagingCharge !== undefined) data.packagingCharge = toPackagingCharge(body.packagingCharge);
    if (body.freeDeliveryAbove !== undefined) {
        data.freeDeliveryAbove = toFreeDeliveryAbove(body.freeDeliveryAbove);
    }

    // Images
    if (body.profileImage !== undefined) data.profileImage = toUrl(body.profileImage) ?? '';
    if (body.panImage !== undefined) data.panImage = toUrl(body.panImage) ?? '';
    if (body.aadhaarImage !== undefined) data.aadhaarImage = toUrl(body.aadhaarImage) ?? '';
    if (body.gstImage !== undefined) data.gstImage = toUrl(body.gstImage) ?? '';
    if (body.fssaiImage !== undefined) data.fssaiImage = toUrl(body.fssaiImage) ?? '';
    if (body.menuImages !== undefined) data.menuImages = toUrlList(body.menuImages, 10);

    // The cover and premises gallery were missing here, so an admin could edit
    // a restaurant's documents but not the two images the customer app and the
    // rider's pickup screen actually show.
    if (body.coverImage !== undefined) data.coverImage = toUrl(body.coverImage) ?? '';
    if (body.coverImages !== undefined) data.coverImages = toUrlList(body.coverImages, 10);
    if (body.galleryImages !== undefined) data.galleryImages = toUrlList(body.galleryImages, 10);

    const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.foodRestaurant.update({ where: { id: existing.id }, data });
        // Only when the simple pair actually changed. The admin form sent it on
        // every save, so saving a phone number reset every day to that one
        // pair -- wiping per-day hours, split lunch/dinner slots and late
        // Friday closes set in the day-by-day editor.
        const pairChanged =
            (body.openingTime !== undefined &&
                normalizeRestaurantTime(body.openingTime) !== normalizeRestaurantTime(existing.openingTime)) ||
            (body.closingTime !== undefined &&
                normalizeRestaurantTime(body.closingTime) !== normalizeRestaurantTime(existing.closingTime));
        if (pairChanged) {
            await syncOutletTimings(tx, row);
        }
        return row;
    });

    await dropPublicCaches();

    const doc = await prisma.foodRestaurant.findUnique({
        where: { id: updated.id },
        include: { zone: ZONE_DETAIL },
    });
    return toRestaurant(doc);
}

/** Admin creates a restaurant. Image URLs are already uploaded by the caller. */
export async function createRestaurantByAdmin(body = {}) {
    const loc = body.location || {};

    const restaurantName = toStr(body.restaurantName) || toStr(body.name);
    const ownerName = toStr(body.ownerName);
    const ownerPhone = assertIndianMobile(body.ownerPhone, 'Owner phone');
    // Checked before anything is written, so a bad PAN cannot leave half a restaurant.
    const identity = Object.fromEntries(
        Object.keys(IDENTITY_FORMATS).map((key) => [key, checkIdentityField(key, body[key])]),
    );
    const primaryContactNumber =
        assertIndianMobile(body.primaryContactNumber, 'Primary contact number') || ownerPhone;

    if (!restaurantName || !ownerName) {
        throw new ValidationError('Restaurant name and owner name are required');
    }
    if (!ownerPhone && !primaryContactNumber) {
        throw new ValidationError('Owner phone or primary contact number is required');
    }

    // The restaurant row keeps the first window; the timings row has them all.
    const timeSlots = readTimeSlots(body);
    const { open: openingTime, close: closingTime } = timeSlots[0];

    let zoneId = null;
    if (body.zoneId !== undefined) {
        const raw = toStr(body.zoneId);
        if (raw && !isId(raw)) throw new ValidationError('Invalid zoneId');
        zoneId = raw || null;
    }

    // A restaurant's phone is how its owner logs in, so the same number must
    // not reach two accounts. Every spelling of it is checked: as given, digits
    // only, and the last ten.
    const phoneCandidates = [...new Set(
        [ownerPhone, primaryContactNumber]
            .filter(Boolean)
            .flatMap((phone) => {
                const digits = phone.replace(/\D/g, '');
                return [phone, digits, digits.slice(-10)].filter(Boolean);
            })
    )];

    if (phoneCandidates.length) {
        const [duplicateRestaurant, duplicateUser] = await Promise.all([
            prisma.foodRestaurant.findFirst({
                where: {
                    OR: [
                        { ownerPhone: { in: phoneCandidates } },
                        { primaryContactNumber: { in: phoneCandidates } },
                        { ownerPhoneDigits: { in: phoneCandidates } },
                        { ownerPhoneLast10: { in: phoneCandidates } },
                    ],
                },
                select: { id: true },
            }),
            prisma.foodUser.findFirst({
                where: { role: 'RESTAURANT', phone: { in: phoneCandidates } },
                select: { id: true },
            }),
        ]);

        if (duplicateRestaurant) {
            throw new ValidationError('A restaurant with this phone number already exists');
        }
        if (duplicateUser) {
            throw new ValidationError('A restaurant account with this phone number already exists');
        }
    }

    const dining = body.diningSettings && typeof body.diningSettings === 'object'
        ? {
            diningEnabled: Boolean(body.diningSettings.isEnabled),
            diningMaxGuests: Math.max(1, parseInt(body.diningSettings.maxGuests, 10) || 6),
            diningType: toStr(body.diningSettings.diningType) || 'family-dining',
        }
        : {};

    // Checked before the transaction: it reads the tag list.
    const badges = (await resolveBadgeWrite(body)) || { highlightBadges: [], highlightBadge: null };

    const created = await prisma.$transaction(async (tx) => {
        const row = await tx.foodRestaurant.create({
            data: {
                restaurantName,
                ownerName,
                ownerEmail: identity.ownerEmail,
                ownerPhone,
                primaryContactNumber,
                pureVegRestaurant: body.pureVegRestaurant !== undefined
                    ? parseBooleanLike(body.pureVegRestaurant, 'pureVegRestaurant')
                    : false,
                // The nested location subdocument is flat columns now, and the
                // PostGIS point beside them is derived by a trigger.
                ...fromRestaurantLocation({
                    latitude: loc.latitude,
                    longitude: loc.longitude,
                    coordinates: loc.coordinates,
                    formattedAddress: loc.formattedAddress || loc.address || loc.addressLine1,
                    addressLine1: loc.addressLine1 || loc.formattedAddress || loc.address,
                    addressLine2: loc.addressLine2,
                    area: loc.area,
                    city: loc.city,
                    state: loc.state,
                    pincode: loc.pincode || loc.zipCode || loc.postalCode,
                    landmark: loc.landmark,
                }),
                zoneId,
                cuisines: Array.isArray(body.cuisines) ? body.cuisines : [],
                openingTime,
                closingTime,
                openDays: Array.isArray(body.openDays) ? body.openDays : [],
                panNumber: identity.panNumber,
                aadhaarNumber: toStr(body.aadhaarNumber),
                nameOnPan: toStr(body.nameOnPan),
                gstRegistered: Boolean(body.gstRegistered),
                gstNumber: identity.gstNumber,
                gstRate: toGstRate(body.gstRate),
                gstLegalName: toStr(body.gstLegalName),
                gstAddress: toStr(body.gstAddress),
                fssaiNumber: identity.fssaiNumber,
                fssaiExpiry: body.fssaiExpiry ? new Date(body.fssaiExpiry) : null,
                accountNumber: identity.accountNumber,
                ifscCode: identity.ifscCode,
                accountHolderName: toStr(body.accountHolderName),
                accountType: toStr(body.accountType),
                menuImages: toUrlList(body.menuImages, 10),
                profileImage: toUrl(body.profileImage) ?? '',
                panImage: toUrl(body.panImage) ?? '',
                aadhaarImage: toUrl(body.aadhaarImage) ?? '',
                gstImage: toUrl(body.gstImage) ?? '',
                fssaiImage: toUrl(body.fssaiImage) ?? '',
                estimatedDeliveryTime: toStr(body.estimatedDeliveryTime),
                featuredDish: toStr(body.featuredDish),
                featuredPrice: toFiniteNumber(body.featuredPrice),
                offer: toStr(body.offer),
                deliveryRadiusKm: toDeliveryRadiusKm(body.deliveryRadiusKm),
                ...badges,
                packagingCharge: toPackagingCharge(body.packagingCharge),
                freeDeliveryAbove: toFreeDeliveryAbove(body.freeDeliveryAbove),
                ...dining,
                // An admin creating it is the approval.
                status: 'approved',
                approvedAt: new Date(),
            },
        });

        // Seeded in the same transaction: a restaurant with no timings row
        // reads as closed every day, so an approved outlet could never take an
        // order.
        await syncOutletTimings(tx, row, timeSlots);
        return row;
    });

    await dropPublicCaches();
    return toRestaurant(created);
}
