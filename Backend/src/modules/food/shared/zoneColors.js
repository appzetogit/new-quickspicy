import { ValidationError } from '../../../core/auth/errors.js';

/**
 * Zone colours: each zone is drawn in its own colour on every admin map and
 * shown as a swatch in the zone list and rider form.
 *
 * The first five are the ones the Geo Zones user stories list (orange, blue,
 * green, purple, red). A zone saved without a colour gets the next one of
 * these in its city, so neighbouring zones start out different.
 */
export const ZONE_PALETTE = [
    '#FF6B00', '#2878D0', '#2E9D58', '#8755B5', '#E74C3C',
    '#0E9F9A', '#D4A017', '#D63384', '#4F46E5', '#6B8E23',
];

/**
 * '#RRGGBB' in capitals from what a form sent ('#abc', 'ABCDEF', '#AbCdEf').
 * Throws a plain message for anything else.
 */
export function normalizeZoneColor(value) {
    const raw = String(value ?? '').trim().replace(/^#/, '');
    let hex = raw;
    if (/^[0-9a-fA-F]{3}$/.test(raw)) hex = raw.split('').map((c) => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
        throw new ValidationError('Zone colour must be a HEX code like #FF6B00');
    }
    return `#${hex.toUpperCase()}`;
}

/** The palette colour for the zone that would be number `n` (0-based) in its city. */
export const paletteColor = (n) => ZONE_PALETTE[((n % ZONE_PALETTE.length) + ZONE_PALETTE.length) % ZONE_PALETTE.length];
