import { prisma } from '../../../../config/prisma.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import { notifyOwnersSafely, TERMINAL_ORDER_STATUSES } from '../../orders/services/order.helpers.js';
import { findZoneForPoint } from '../../shared/zone.service.js';
import { effectiveZoneSettings } from '../../shared/zoneHierarchy.js';
import { closeOpenSessions } from './riderSession.js';
import { startOfIstDay } from './riderDutyPhoto.service.js';

/**
 * Riders go offline by themselves at a set time each night (client DA-02),
 * 11:30 pm unless Dispatch Settings says otherwise, per zone if wanted.
 *
 * Only a shift that began before that time is ended: a rider who goes online
 * again afterwards stays online until the next night. A rider with an order in
 * hand finishes it first; the check runs again as the order is delivered.
 */
export const DEFAULT_AUTO_OFFLINE = '23:30';
/** How long after the set time a shift is still ended (a late trip, a restart). */
const WINDOW_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86400000;

/** 'HH:MM' (24 hour, India), or 'off'. */
export function parseAutoOfflineTime(value) {
    const v = String(value ?? '').trim();
    if (v === 'off' || /^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return v;
    throw new ValidationError('Choose a time such as 23:30, or off');
}

/** The last time the clock in India showed `time`, at or before now. */
export function lastCutoff(time, now = new Date()) {
    const [h, m] = time.split(':').map(Number);
    const today = startOfIstDay(now).getTime() + (h * 60 + m) * 60000;
    return new Date(today <= now.getTime() ? today : today - DAY_MS);
}

const clock = (time) => {
    const [h, m] = time.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};

/** Ends the shifts that are due. One rider when given, else everyone online. */
export async function autoOfflineRiders({ riderId = null, now = new Date() } = {}) {
    const riders = await prisma.foodDeliveryPartner.findMany({
        where: { availabilityStatus: 'online', ...(riderId ? { id: String(riderId) } : {}) },
        select: {
            id: true, zoneId: true, lastLat: true, lastLng: true,
            sessions: { where: { wentOfflineAt: null }, orderBy: { wentOnlineAt: 'desc' }, take: 1, select: { wentOnlineAt: true } },
        },
    });
    if (!riders.length) return 0;

    const platform = (await prisma.foodSettings.findUnique({
        where: { key: 'dispatch' }, select: { riderAutoOfflineTime: true },
    }))?.riderAutoOfflineTime || DEFAULT_AUTO_OFFLINE;
    const byZone = new Map();
    const timeOfZone = async (zoneId) => {
        if (!zoneId) return platform;
        if (!byZone.has(zoneId)) {
            byZone.set(zoneId, (await effectiveZoneSettings(zoneId, ['riderAutoOfflineTime']))?.riderAutoOfflineTime || platform);
        }
        return byZone.get(zoneId);
    };

    let ended = 0;
    for (const rider of riders) {
        try {
            // Most riders have no home zone: the zone they are standing in.
            const zoneId = rider.zoneId
                || (rider.lastLat != null ? (await findZoneForPoint(rider.lastLat, rider.lastLng))?.id : null);
            const time = await timeOfZone(zoneId);
            if (time === 'off') continue;
            const cutoff = lastCutoff(time, now);
            if (now - cutoff > WINDOW_MS) continue;
            const since = rider.sessions[0]?.wentOnlineAt;
            if (since && since >= cutoff) continue;

            const done = await prisma.$transaction(async (tx) => {
                // The order check is part of the write, so an order accepted
                // this second keeps the rider online.
                const { count } = await tx.foodDeliveryPartner.updateMany({
                    where: {
                        id: rider.id,
                        availabilityStatus: 'online',
                        dispatchedOrders: {
                            none: { dispatchStatus: { in: ['assigned', 'accepted'] }, orderStatus: { notIn: TERMINAL_ORDER_STATUSES } },
                        },
                    },
                    data: { availabilityStatus: 'offline', autoOfflineAt: now },
                });
                if (count) await closeOpenSessions(tx, rider.id, { bySystem: true, at: now });
                return count;
            });
            if (!done) continue;
            ended += 1;
            void notifyOwnersSafely([{ ownerType: 'DELIVERY_PARTNER', ownerId: rider.id }], {
                title: 'You are offline now',
                body: `Riders go offline at ${clock(time)}. To take more orders, go online again in the app.`,
                data: { type: 'rider_auto_offline' },
            });
        } catch (err) {
            logger.error(`Auto offline failed for rider ${rider.id}: ${err?.message || err}`);
        }
    }
    if (ended) logger.info(`Auto offline: ${ended} rider(s) taken offline`);
    return ended;
}

/**
 * After an automatic offline the app may not know yet, and every location it
 * sends says "online", which would open the next shift by itself. Only the
 * rider tapping Go online does that.
 *
 * New apps say which it is (`ping`). The apps already installed do not, but
 * they ask for the photo status before going online (see clearAutoOffline),
 * and stop on RIDER_PHOTO_REQUIRED, so that code tells them they are offline.
 */
export function assertNotAutoOffline(partner, ping) {
    if (!partner.autoOfflineAt || ping === false) return;
    const error = new ValidationError('You were taken offline for the night. Tap Go online to start again.');
    error.code = ping === true ? 'RIDER_AUTO_OFFLINE' : 'RIDER_PHOTO_REQUIRED';
    throw error;
}

/** The rider is at the Go online button: the next "online" is meant. */
export const clearAutoOffline = (riderId) => prisma.foodDeliveryPartner.updateMany({
    where: { id: String(riderId), autoOfflineAt: { not: null } },
    data: { autoOfflineAt: null },
});
