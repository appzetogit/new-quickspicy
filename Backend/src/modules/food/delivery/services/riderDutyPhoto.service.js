import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { config } from '../../../../config/env.js';
import { prisma } from '../../../../config/prisma.js';
import { NotFoundError, ValidationError } from '../../../../core/auth/errors.js';
import { optimizeImageForStorage } from '../../../../services/storage.service.js';
import { isId } from '../../../../utils/helpers.js';
import { logger } from '../../../../utils/logger.js';
import { toFix } from './riderFix.js';

/**
 * A rider's live photo when they go online, once a day (client CR-7).
 *
 * The files are kept beside the uploads folder, not in it: everything in
 * /uploads opens for anyone with the link. These leave only through
 * readRiderDutyPhoto, behind the Duty Log permission, and are deleted after
 * the number of days set in Dispatch Settings.
 */
const ROOT = path.resolve(`${config.uploadStorageRoot}-private`, 'rider-duty');
const TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const IST_MS = 330 * 60000;
const DAY_MS = 86400000;

export const RIDER_PHOTO_MODES = ['off', 'optional', 'mandatory'];

/** Midnight in India, where every rider works. */
export const startOfIstDay = (now = new Date()) =>
    new Date(Math.floor((now.getTime() + IST_MS) / DAY_MS) * DAY_MS - IST_MS);

const settings = async () => {
    const row = await prisma.foodSettings.findUnique({
        where: { key: 'dispatch' },
        select: { riderPhotoMode: true, riderPhotoKeepDays: true },
    });
    return {
        mode: RIDER_PHOTO_MODES.includes(row?.riderPhotoMode) ? row.riderPhotoMode : 'off',
        keepDays: Number(row?.riderPhotoKeepDays) || 90,
    };
};

const todaysPhoto = (riderId, db = prisma) => db.foodRiderDutyPhoto.findFirst({
    where: { deliveryPartnerId: String(riderId), takenAt: { gte: startOfIstDay() } },
    orderBy: { takenAt: 'desc' },
    select: { id: true, takenAt: true, sessionId: true },
});

/** GET /food/delivery/duty-photo: whether the app must open the camera now. */
export async function getDutyPhotoStatus(riderId) {
    const [{ mode }, photo] = await Promise.all([settings(), todaysPhoto(riderId)]);
    return {
        mode,
        askNow: mode !== 'off' && !photo,
        required: mode === 'mandatory' && !photo,
        takenAt: photo?.takenAt || null,
    };
}

/** Going online: refused while today's photo is mandatory and missing. */
export async function assertDutyPhotoTaken(riderId) {
    if (!(await getDutyPhotoStatus(riderId)).required) return;
    const error = new ValidationError('Take your photo to go online. If the camera does not open, please update the app.');
    error.code = 'RIDER_PHOTO_REQUIRED';
    throw error;
}

/** Ties today's photo to the shift it was taken for. */
export const linkDutyPhotoToSession = (tx, riderId, sessionId) => tx.foodRiderDutyPhoto.updateMany({
    where: { deliveryPartnerId: String(riderId), sessionId: null, takenAt: { gte: startOfIstDay() } },
    data: { sessionId },
});

/**
 * POST /food/delivery/duty-photo. The row is written only after the file is on
 * disk, and the file goes again if the row fails, so a failed upload leaves
 * nothing behind and the rider simply tries again.
 */
export async function saveDutyPhoto(riderId, file, body = {}) {
    if (!isId(riderId)) throw new ValidationError('Delivery partner not found');
    if (!file?.buffer?.length) throw new ValidationError('No photo was received. Please take it again.');
    const mime = String(file.mimetype || '').toLowerCase();
    if (!TYPES.has(mime)) throw new ValidationError('The photo must be a JPEG, PNG or WebP picture');
    if ((await settings()).mode === 'off') throw new ValidationError('The photo is not needed right now');

    let image;
    try {
        image = await optimizeImageForStorage(file.buffer, mime);
    } catch {
        throw new ValidationError('The photo could not be read. Please take it again.');
    }

    const name = `${riderId}/${Date.now()}-${crypto.randomBytes(8).toString('hex')}${image.extension}`;
    const full = path.join(ROOT, name);
    await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    await fs.writeFile(full, image.buffer, { mode: 0o600 });
    try {
        // Already online (switched on mid-shift): it belongs to that shift.
        const open = await prisma.foodDeliveryPartnerSession.findFirst({
            where: { deliveryPartnerId: String(riderId), wentOfflineAt: null },
            orderBy: { wentOnlineAt: 'desc' },
            select: { id: true },
        });
        const fix = toFix(body.latitude ?? body.lat, body.longitude ?? body.lng);
        const row = await prisma.foodRiderDutyPhoto.create({
            data: {
                deliveryPartnerId: String(riderId), sessionId: open?.id || null, file: name,
                lat: fix?.lat ?? null, lng: fix?.lng ?? null,
            },
        });
        return { id: row.id, takenAt: row.takenAt };
    } catch (error) {
        await fs.unlink(full).catch(() => {});
        throw error;
    }
}

/** For the admin's Duty Log: session id -> its photo. */
export async function dutyPhotosOfSessions(sessionIds) {
    const rows = await prisma.foodRiderDutyPhoto.findMany({
        where: { sessionId: { in: sessionIds } },
        orderBy: { takenAt: 'asc' },
        select: { id: true, takenAt: true, sessionId: true },
    });
    return new Map(rows.map((r) => [r.sessionId, { id: r.id, takenAt: r.takenAt }]));
}

/** The picture itself, for an admin allowed to see this rider. */
export async function readRiderDutyPhoto(id) {
    const row = isId(id) ? await prisma.foodRiderDutyPhoto.findUnique({ where: { id: String(id) } }) : null;
    // Read through the partner, so a sub-admin's branch limits apply here too.
    const rider = row && await prisma.foodDeliveryPartner.findFirst({ where: { id: row.deliveryPartnerId }, select: { id: true } });
    if (!rider) throw new NotFoundError('Photo not found');
    try {
        return { buffer: await fs.readFile(path.join(ROOT, row.file)), type: `image/${path.extname(row.file).slice(1).replace('jpg', 'jpeg')}` };
    } catch {
        throw new NotFoundError('Photo not found');
    }
}

/** All of one rider's photos, when the rider's account is deleted. */
export async function removeRiderDutyPhotos(riderId) {
    if (!isId(riderId)) return;
    await prisma.foodRiderDutyPhoto.deleteMany({ where: { deliveryPartnerId: String(riderId) } });
    await fs.rm(path.join(ROOT, String(riderId)), { recursive: true, force: true })
        .catch((e) => logger.warn(`Rider photos of ${riderId} not removed: ${e?.message || e}`));
}

/** Daily: photos older than the days the admin keeps them. */
export async function cleanupOldDutyPhotos(now = new Date()) {
    const { keepDays } = await settings();
    const rows = await prisma.foodRiderDutyPhoto.findMany({
        where: { takenAt: { lt: new Date(now.getTime() - keepDays * DAY_MS) } },
        select: { id: true, file: true },
    });
    let removed = 0;
    for (const row of rows) {
        try {
            // The file first: a row without a file can be retried, not the reverse.
            await fs.rm(path.join(ROOT, row.file), { force: true });
            await prisma.foodRiderDutyPhoto.delete({ where: { id: row.id } });
            removed += 1;
        } catch (e) {
            logger.warn(`Rider photo ${row.id} not removed: ${e?.message || e}`);
        }
    }
    return removed;
}
