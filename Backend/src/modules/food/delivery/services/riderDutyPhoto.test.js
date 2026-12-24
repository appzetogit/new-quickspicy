import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { getDispatchSettings, updateDispatchSettings } from '../../orders/services/order-dispatch.service.js';
import { getDeliveryPartnerSessions } from '../../admin/services/adminDeliveryPartner.service.js';
import { resolveSubmenuFromRequest } from '../../../../constants/adminPermissionCatalog.js';
import { updateDeliveryAvailability } from './delivery.service.js';
import {
    cleanupOldDutyPhotos, getDutyPhotoStatus, readRiderDutyPhoto, removeRiderDutyPhotos, saveDutyPhoto, startOfIstDay,
} from './riderDutyPhoto.service.js';

/** The rider's daily photo (client CR-7), from the switch to the Duty Log. */
let before;
let picture;
const riders = [];
const newRider = async () => {
    const r = await prisma.foodDeliveryPartner.create({ data: { name: uniqueTag('Photo'), phone: uniquePhone('8'), status: 'approved' } });
    riders.push(r.id);
    return r;
};
const setMode = (riderPhotoMode, extra = {}) => updateDispatchSettings(before.dispatchMode, null, { riderPhotoMode, ...extra });
const online = (id, status = 'online') => updateDeliveryAvailability(id, { status });
const photoOf = async (id) => (await getDeliveryPartnerSessions(id)).sessions.map((s) => s.photo);

test.before(async () => {
    before = await getDispatchSettings();
    picture = { mimetype: 'image/jpeg', buffer: await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } }).jpeg().toBuffer() };
});
test.after(async () => {
    await setMode(before.riderPhotoMode, { riderPhotoKeepDays: before.riderPhotoKeepDays });
    for (const id of riders) await removeRiderDutyPhotos(id);
    await prisma.foodDeliveryPartnerSession.deleteMany({ where: { deliveryPartnerId: { in: riders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: riders } } });
    await prisma.$disconnect();
});

test('off by default: riders go online as before', async () => {
    assert.equal(before.riderPhotoMode, 'off');
    const r = await newRider();
    assert.equal((await online(r.id)).availabilityStatus, 'online');
    await assert.rejects(saveDutyPhoto(r.id, picture), /not needed/);
});

test('mandatory: no photo, no going online; then linked to that shift, once a day', async () => {
    await setMode('mandatory');
    const r = await newRider();
    await assert.rejects(online(r.id), (e) => e.code === 'RIDER_PHOTO_REQUIRED' && e.statusCode === 400);
    assert.equal((await prisma.foodDeliveryPartner.findUnique({ where: { id: r.id } })).availabilityStatus, 'offline');
    assert.equal((await getDutyPhotoStatus(r.id)).required, true);

    const saved = await saveDutyPhoto(r.id, picture, { lat: 15.7, lng: 79.2 });
    await online(r.id);
    assert.equal((await photoOf(r.id))[0].id, saved.id);
    await online(r.id, 'offline');
    await online(r.id);
    const again = await photoOf(r.id);
    assert.deepEqual([again.length, again[0], again[1].id], [2, null, saved.id], 'the second shift of the day needs no photo');

    const { buffer, type } = await readRiderDutyPhoto(saved.id);
    assert.ok(buffer.length > 0);
    assert.match(type, /^image\//);
});

test("yesterday's photo does not count today", async () => {
    await setMode('mandatory');
    const r = await newRider();
    const { id } = await saveDutyPhoto(r.id, picture);
    await prisma.foodRiderDutyPhoto.update({ where: { id }, data: { takenAt: new Date(startOfIstDay().getTime() - 1000) } });
    await assert.rejects(online(r.id), /Take your photo/);
});

test('a rider already online is not thrown off when it is switched on', async () => {
    await setMode('off');
    const r = await newRider();
    await online(r.id);
    await setMode('mandatory');
    assert.equal((await online(r.id)).availabilityStatus, 'online');
    const { id } = await saveDutyPhoto(r.id, picture);
    assert.equal((await photoOf(r.id))[0].id, id);
});

test('optional never blocks; a broken upload leaves no record', async () => {
    await setMode('optional');
    const r = await newRider();
    assert.deepEqual(await getDutyPhotoStatus(r.id), { mode: 'optional', askNow: true, required: false, takenAt: null });
    for (const bad of [null, { mimetype: 'image/jpeg', buffer: Buffer.from('not a picture') }, { mimetype: 'application/pdf', buffer: Buffer.from('x') }]) {
        await assert.rejects(saveDutyPhoto(r.id, bad), { name: 'ValidationError' });
    }
    assert.equal(await prisma.foodRiderDutyPhoto.count({ where: { deliveryPartnerId: r.id } }), 0);
    assert.equal((await online(r.id)).availabilityStatus, 'online');
});

test('kept only for the set days, and only for Duty Log admins', async () => {
    await setMode('optional', { riderPhotoKeepDays: 30 });
    const r = await newRider();
    const [old, recent] = [await saveDutyPhoto(r.id, picture), await saveDutyPhoto(r.id, picture)];
    await prisma.foodRiderDutyPhoto.update({ where: { id: old.id }, data: { takenAt: new Date(Date.now() - 31 * 86400000) } });
    assert.ok((await cleanupOldDutyPhotos()) >= 1);
    await assert.rejects(readRiderDutyPhoto(old.id), /not found/);
    assert.ok((await readRiderDutyPhoto(recent.id)).buffer.length);

    assert.deepEqual(resolveSubmenuFromRequest(`/delivery/duty-photos/${recent.id}`), { section: 'delivery_management', key: 'delivery-partners.duty-log' });
    await assert.rejects(setMode('always'), /photo/i);
    await assert.rejects(setMode('off', { riderPhotoKeepDays: 0 }), /7 to 365/);
});
