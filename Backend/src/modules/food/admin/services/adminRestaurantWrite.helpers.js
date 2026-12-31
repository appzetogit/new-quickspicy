import { ValidationError } from '../../../../core/auth/errors.js';
import { MAX_SLOTS_PER_DAY, slotsOverlap } from '../../restaurant/helpers/daySlots.helper.js';

/**
 * Shared parsing for the admin restaurant write paths.
 *
 * These are pure, and both the create and the edit path need them, so they sit
 * beside the service that uses them rather than inside it.
 */

export const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export const parseBooleanLike = (value, fieldName) => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'y', 'on', 'active'].includes(normalized)) return true;
        if (['false', '0', 'no', 'n', 'off', 'inactive'].includes(normalized)) return false;
    }
    throw new ValidationError(`${fieldName} must be a boolean`);
};

export const toFiniteNumber = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const num = typeof value === 'number' ? value : Number(String(value).trim());
    return Number.isFinite(num) ? num : null;
};

export const normalizeRestaurantTime = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';

    const toHHMM = (hour, minute) => {
        const h = Number(hour);
        const m = Number(minute);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return '';
        if (h < 0 || h > 23 || m < 0 || m > 59) return '';
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    };

    const hhmm = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) return toHHMM(hhmm[1], hhmm[2]);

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

export const timeToMinutes = (value) => {
    const normalized = normalizeRestaurantTime(value);
    if (!normalized) return null;
    const [h, m] = normalized.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return h * 60 + m;
};

export const validateOpeningClosingTimes = (openingTime, closingTime) => {
    const open = timeToMinutes(openingTime);
    const close = timeToMinutes(closingTime);
    if (open === null || close === null) return;
    if (open === close) {
        throw new ValidationError('Opening time and closing time cannot be same');
    }
    // A closing time earlier than the opening time is the next day: 4 PM to
    // 2 AM is a late-night restaurant, not a mistake. The open-now check in
    // restaurantAvailability.helper.js already handles windows past midnight.
};

/**
 * The opening hours given for a new restaurant, as windows in opening order:
 * `timeSlots` ([{ open, close }], e.g. lunch and dinner) or the single pair.
 */
export const readTimeSlots = (body = {}) => {
    if (!Array.isArray(body.timeSlots) || !body.timeSlots.length) {
        const open = normalizeRestaurantTime(body.openingTime) || '09:00';
        const close = normalizeRestaurantTime(body.closingTime) || '22:00';
        validateOpeningClosingTimes(open, close);
        return [{ open, close }];
    }
    if (body.timeSlots.length > MAX_SLOTS_PER_DAY) {
        throw new ValidationError(`A day can have up to ${MAX_SLOTS_PER_DAY} time slots`);
    }
    const slots = body.timeSlots.map((slot) => {
        const open = normalizeRestaurantTime(slot?.open);
        const close = normalizeRestaurantTime(slot?.close);
        if (!open || !close) throw new ValidationError('Every time slot needs an opening and a closing time');
        validateOpeningClosingTimes(open, close);
        return { open, close };
    });
    if (slotsOverlap(slots)) throw new ValidationError('Time slots cannot overlap');
    return slots.sort((a, b) => timeToMinutes(a.open) - timeToMinutes(b.open));
};

export const normalizeDayName = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const exact = DAY_NAMES.find((d) => d.toLowerCase() === raw.toLowerCase());
    if (exact) return exact;
    const abbr = raw.slice(0, 3).toLowerCase();
    return DAY_NAMES.find((d) => d.toLowerCase().startsWith(abbr)) || null;
};

/**
 * The merchandising pill shown on the discovery card. Anything outside the
 * whitelist clears it rather than reaching the app as unrenderable copy.
 */
export const HIGHLIGHT_BADGES = ['bestseller', 'popular'];

export const toHighlightBadge = (value) => {
    const badge = String(value ?? '').trim().toLowerCase();
    if (!badge) return null;
    if (!HIGHLIGHT_BADGES.includes(badge)) {
        throw new ValidationError(`highlightBadge must be one of: ${HIGHLIGHT_BADGES.join(', ')}`);
    }
    return badge;
};

/**
 * Free-delivery threshold in rupees. Blank clears it; zero would mean "free for
 * every order", which is a real setting an admin might want, so it is kept.
 */
export const toFreeDeliveryAbove = (value) => {
    if (value === '' || value === null || value === undefined) return null;
    const amount = toFiniteNumber(value);
    if (amount === null) throw new ValidationError('freeDeliveryAbove must be a number');
    if (amount < 0) throw new ValidationError('freeDeliveryAbove must be >= 0');
    return amount;
};

/**
 * How far this restaurant delivers, in km.
 *
 * Blank means "follow the platform default", which is not the same as zero:
 * zero is a radius nobody is inside, so it would hide the restaurant from every
 * customer while looking like a configured value.
 *
 * The cap catches a typo (500 for 5.00) that would put one restaurant in every
 * customer's list; no kitchen delivers food hot further than this.
 */
export const MAX_DELIVERY_RADIUS_KM = 50;

export const toDeliveryRadiusKm = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const km = toFiniteNumber(value);
    if (km === null || km <= 0) {
        throw new ValidationError('Delivery radius must be a number above 0, or blank to follow the platform default');
    }
    if (km > MAX_DELIVERY_RADIUS_KM) {
        throw new ValidationError(`Delivery radius cannot be more than ${MAX_DELIVERY_RADIUS_KM} km`);
    }
    return km;
};

/** GST % on the restaurant's food. Blank or zero = none (null). */
export const toGstRate = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const rate = toFiniteNumber(value);
    if (rate === null) throw new ValidationError('GST percentage must be a number');
    if (rate < 0) throw new ValidationError('GST percentage cannot be negative');
    if (rate > 100) throw new ValidationError('GST percentage cannot be more than 100');
    return Math.round(rate * 100) / 100 || null;
};

/**
 * Packing charge per order, in rupees. Blank or zero means none. The cap
 * catches a typo (2000 for 20.00) that would put a silent ₹2,000 on every bill.
 */
export const MAX_PACKAGING_CHARGE = 500;

export const toPackagingCharge = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return 0;
    const amount = toFiniteNumber(value);
    if (amount === null) throw new ValidationError('Packing charge must be a number');
    if (amount < 0) throw new ValidationError('Packing charge cannot be negative');
    if (amount > MAX_PACKAGING_CHARGE) {
        throw new ValidationError(`Packing charge cannot be more than ₹${MAX_PACKAGING_CHARGE} per order`);
    }
    return Math.round(amount * 100) / 100;
};
