import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { testPatch } from '../../../../utils/testGeo.js';
import {
    listApprovedRestaurants,
    getApprovedRestaurantByIdOrSlug,
    listPublicOffers,
    createRestaurantOffer,
    listRestaurantOffers,
    deleteRestaurantOffer,
    updateRestaurantOfferStatus,
    updateRestaurantProfile,
    updateRestaurantAcceptingOrders,
    getCurrentRestaurantProfile,
    deleteCurrentRestaurantAccount,
} from './restaurant.service.js';
import { uniquePhone } from '../../../../utils/testIds.js';

/**
 * The public restaurant feed and the offer/profile writes.
 *
 * The parts worth pinning are the ones whose Mongo originals had no direct
 * Prisma equivalent: $geoNear became an indexed ST_DWithin, and the "not yet
 * used up" offer clause was a $expr comparing two fields.
 */
// This file's own patch of the map, and a point far outside it. Zone lookup
// searches every zone in the database, so overlapping another test file's zone
// makes both of them flaky.
const HERE = testPatch(4);
const FAR = { lat: HERE.lat - 20, lng: HERE.lng - 20 };

const created = { restaurants: [], offers: [], zones: [], invoices: [] };
const stamp = () => `${Date.now()}${Math.floor(performance.now() * 1000) % 1000}`;

// One approved dish by default: a restaurant with an empty menu is not listed (QA #212).
const makeRestaurant = async ({ noItems = false, ...overrides } = {}) => {
    const restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `Feed Test ${stamp()}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
            ...overrides,
        },
    });
    created.restaurants.push(restaurant.id);
    if (!noItems) {
        await prisma.foodItem.create({
            data: { restaurantId: restaurant.id, name: 'Test Dish', price: 100, approvalStatus: 'approved' },
        });
    }
    return restaurant;
};

const makeOffer = async (data) => {
    const offer = await prisma.foodOffer.create({
        data: { couponCode: `T${stamp()}`, discountType: 'percentage', discountValue: 10, ...data },
    });
    created.offers.push(offer.id);
    return offer;
};

test.after(async () => {
    await prisma.foodSubscriptionInvoice.deleteMany({ where: { id: { in: created.invoices } } });
    await prisma.foodOffer.deleteMany({ where: { id: { in: created.offers } } });
    await prisma.foodRestaurantOutletTimings.deleteMany({
        where: { restaurantId: { in: created.restaurants } },
    });
    await prisma.foodItem.deleteMany({ where: { restaurantId: { in: created.restaurants } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.$disconnect();
});

test('the feed lists approved restaurants and hides the rest', async () => {
    const open = await makeRestaurant({ latitude: HERE.lat, longitude: HERE.lng });
    const pending = await makeRestaurant({ status: 'pending', latitude: HERE.lat, longitude: HERE.lng });

    const { restaurants } = await listApprovedRestaurants({ lat: HERE.lat, lng: HERE.lng, limit: 1000 });
    const ids = new Set(restaurants.map((r) => r.id));

    assert.ok(ids.has(open.id));
    assert.ok(!ids.has(pending.id), 'an unapproved restaurant is not public');
});

test('a restaurant with no approved dish is not listed (212)', async () => {
    const empty = await makeRestaurant({ noItems: true, latitude: HERE.lat, longitude: HERE.lng });
    const pendingOnly = await makeRestaurant({ noItems: true, latitude: HERE.lat, longitude: HERE.lng });
    await prisma.foodItem.create({
        data: { restaurantId: pendingOnly.id, name: 'Waiting Dish', price: 100, approvalStatus: 'pending' },
    });
    const withMenu = await makeRestaurant({ latitude: HERE.lat, longitude: HERE.lng });

    const { restaurants } = await listApprovedRestaurants({ lat: HERE.lat, lng: HERE.lng, limit: 1000 });
    const ids = new Set(restaurants.map((r) => r.id));
    assert.ok(ids.has(withMenu.id));
    assert.ok(!ids.has(empty.id), 'no dishes: not listed');
    assert.ok(!ids.has(pendingOnly.id), 'only a dish still in review: not listed');
});

test('a radius search returns only what is inside it, with a distance', async () => {
    const near = await makeRestaurant({ latitude: HERE.lat, longitude: HERE.lng });
    const far = await makeRestaurant({ latitude: FAR.lat, longitude: FAR.lng });

    const { restaurants } = await listApprovedRestaurants({
        lat: HERE.lat, lng: HERE.lng, radiusKm: 25, limit: 1000,
    });
    const ids = new Set(restaurants.map((r) => r.id));

    assert.ok(ids.has(near.id), 'a restaurant in the radius is returned');
    assert.ok(!ids.has(far.id), 'one 400km away is not');

    // $geoNear used to supply this; it is ST_Distance now.
    const row = restaurants.find((r) => r.id === near.id);
    assert.ok(Number.isFinite(row.distanceInKm), 'the distance comes back as a number');
    assert.ok(row.distanceInKm < 5, `expected a short distance, got ${row.distanceInKm}`);
});

test('the feed goes by distance: no location, no list; no pin, not listed', async () => {
    const noGeo = await makeRestaurant();

    // Discovery is by distance from the customer, so there is nothing to
    // measure from without a location -- and a restaurant that has not pinned
    // itself cannot be measured.
    const unlocated = await listApprovedRestaurants({ limit: 1000 });
    assert.equal(unlocated.requiresLocation, true);
    assert.equal(unlocated.restaurants.length, 0);

    const { restaurants } = await listApprovedRestaurants({ lat: HERE.lat, lng: HERE.lng, limit: 1000 });
    assert.ok(!new Set(restaurants.map((r) => r.id)).has(noGeo.id));
});

test('searching matches the name', async () => {
    const unique = `Zqx${stamp()}`;
    const match = await makeRestaurant({ restaurantName: `${unique} Kitchen`, latitude: HERE.lat, longitude: HERE.lng });
    await makeRestaurant({ latitude: HERE.lat, longitude: HERE.lng });

    const { restaurants, total } = await listApprovedRestaurants({ search: unique, lat: HERE.lat, lng: HERE.lng });
    assert.equal(total, 1);
    assert.equal(restaurants[0].id, match.id);
});

test('a restaurant resolves by id and by slug', async () => {
    const name = `Slugged ${stamp()}`;
    const r = await makeRestaurant({
        restaurantName: name,
        restaurantNameNormalized: name.toLowerCase().replace(/\s+/g, ' '),
    });

    const byId = await getApprovedRestaurantByIdOrSlug(r.id);
    assert.equal(byId.id, r.id);

    const bySlug = await getApprovedRestaurantByIdOrSlug(name);
    assert.equal(bySlug.id, r.id);

    assert.equal(await getApprovedRestaurantByIdOrSlug('no-such-restaurant'), null);
});

test('an offer that has been used up is not offered again', async () => {
    const live1 = await makeOffer({ usageLimit: 5, usedCount: 2 });
    const exhausted = await makeOffer({ usageLimit: 5, usedCount: 5 });
    const unlimited = await makeOffer({ usageLimit: null, usedCount: 999 });
    const zeroMeansUnlimited = await makeOffer({ usageLimit: 0, usedCount: 999 });

    const { allOffers } = await listPublicOffers({});
    const ids = new Set(allOffers.map((o) => o.id));

    // This clause was a Mongo $expr comparing usedCount against usageLimit; it
    // is a Prisma field reference, so it still resolves in the database.
    assert.ok(ids.has(live1.id), 'an offer with headroom is listed');
    assert.ok(!ids.has(exhausted.id), 'one at its limit is not');
    assert.ok(ids.has(unlimited.id), 'no limit means no limit');
    assert.ok(ids.has(zeroMeansUnlimited.id), '0 means unlimited, not exhausted');
});

test('an expired offer is not listed, one ending today still is', async () => {
    const expired = await makeOffer({ endDate: new Date(Date.now() - 86400000) });
    const endsToday = await makeOffer({ endDate: new Date() });
    const notStarted = await makeOffer({ startDate: new Date(Date.now() + 86400000) });

    const { allOffers } = await listPublicOffers({});
    const ids = new Set(allOffers.map((o) => o.id));

    assert.ok(!ids.has(expired.id));
    // The end bound is midnight, so a coupon ending today lasts all day.
    assert.ok(ids.has(endsToday.id));
    assert.ok(!ids.has(notStarted.id));
});

test('a restaurant-scoped offer only surfaces for that restaurant', async () => {
    const mine = await makeRestaurant();
    const other = await makeRestaurant();

    const scoped = await makeOffer({ restaurantScope: 'selected', restaurantId: mine.id });
    // The array form: an offer naming several restaurants.
    const listed = await makeOffer({ restaurantScope: 'selected', restaurantIds: [mine.id] });

    const forMine = new Set((await listPublicOffers({ restaurantId: mine.id })).allOffers.map((o) => o.id));
    assert.ok(forMine.has(scoped.id));
    assert.ok(forMine.has(listed.id), 'hasSome matches the array column');

    const forOther = new Set((await listPublicOffers({ restaurantId: other.id })).allOffers.map((o) => o.id));
    assert.ok(!forOther.has(scoped.id));
    assert.ok(!forOther.has(listed.id));
});

test('a duplicate coupon code is refused', async () => {
    const r = await makeRestaurant();
    const code = `DUP${stamp()}`;

    const first = await createRestaurantOffer(r.id, {
        couponCode: code, discountType: 'percentage', discountValue: 15,
    });
    created.offers.push(first.id);
    assert.equal(Number(first.restaurantBearPercentage), 100, 'a restaurant offer is restaurant-funded');

    await assert.rejects(
        () => createRestaurantOffer(r.id, {
            couponCode: code, discountType: 'percentage', discountValue: 20,
        }),
        /already (taken|exists)/,
    );
});

test('a restaurant cannot touch another restaurant\'s offer', async () => {
    const mine = await makeRestaurant();
    const other = await makeRestaurant();

    const offer = await createRestaurantOffer(mine.id, {
        couponCode: `OWN${stamp()}`, discountType: 'flat_price', discountValue: 50,
    });
    created.offers.push(offer.id);

    assert.equal((await listRestaurantOffers(mine.id)).length, 1);
    assert.equal((await listRestaurantOffers(other.id)).length, 0);

    // Ownership is part of the write, not a lookup before it.
    await assert.rejects(() => deleteRestaurantOffer(other.id, offer.id), /not owned by you/);
    await assert.rejects(
        () => updateRestaurantOfferStatus(other.id, offer.id, 'paused'),
        /not owned by you/,
    );

    const paused = await updateRestaurantOfferStatus(mine.id, offer.id, 'paused');
    assert.equal(paused.status, 'paused');
    assert.equal(await deleteRestaurantOffer(mine.id, offer.id), true);
});

test('the first location goes live, a later move needs approval', async () => {
    const zone = await prisma.foodZone.create({
        data: {
            name: `Test Zone ${stamp()}`,
            isActive: true,
            coordinates: HERE.ring,
        },
    });
    created.zones.push(zone.id);

    const r = await makeRestaurant();

    // Nothing published yet, so it is applied straight away.
    const first = await updateRestaurantProfile(r.id, {
        location: { latitude: HERE.lat, longitude: HERE.lng, city: 'Indore', area: 'Vijay Nagar' },
    });
    assert.equal(first.locationUpdateStatus, 'none');

    const afterFirst = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    assert.equal(Number(afterFirst.latitude).toFixed(3), HERE.lat.toFixed(3));
    assert.equal(afterFirst.zoneId, zone.id, 'the zone is resolved from the pin');
    assert.equal(afterFirst.city, 'Indore', 'the address columns are written too');

    // Moving an already-published restaurant is a request: the live location
    // keeps serving orders until an admin approves.
    const second = await updateRestaurantProfile(r.id, {
        location: { latitude: HERE.lat + 0.2, longitude: HERE.lng + 0.2, city: 'Indore' },
    });
    assert.equal(second.locationUpdateStatus, 'pending');

    const afterSecond = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    assert.equal(Number(afterSecond.latitude).toFixed(3), HERE.lat.toFixed(3), 'the live pin is untouched');
    assert.equal(Number(afterSecond.pendingLatitude).toFixed(2), (HERE.lat + 0.2).toFixed(2));
    assert.equal(afterSecond.pendingZoneId, zone.id);
});

test('a pin outside every zone is refused', async () => {
    const r = await makeRestaurant();
    await assert.rejects(
        () => updateRestaurantProfile(r.id, { location: { latitude: 1.5, longitude: 1.5 } }),
        /outside the service zone/,
    );
});

test('an approved restaurant keeps trading: a reviewable edit becomes a change request', async () => {
    const r = await makeRestaurant({ status: 'approved', approvedAt: new Date() });
    const newName = `Renamed ${stamp()}`;

    const updated = await updateRestaurantProfile(r.id, { restaurantName: newName });
    assert.equal(updated.status, 'approved', 'still visible to customers');
    assert.ok(updated.profileChangeRequest, 'the rename waits for an admin');

    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    assert.notEqual(row.restaurantName, newName, 'the live name is unchanged until approved');
    assert.ok(row.approvedAt, 'the approval stands');
});

// 177: the compliance sheet sends every field back; an older PAN/GSTIN on file
// must not block the save, and untouched fields are not filed for review.
test('re-sending unchanged (even legacy) PAN/GSTIN is not an edit; only the changed field is held', async () => {
    const r = await makeRestaurant({ status: 'approved', approvedAt: new Date(), panNumber: 'OLDPAN', gstNumber: 'LEGACYGST', fssaiNumber: '111' });

    const updated = await updateRestaurantProfile(r.id, {
        panNumber: 'oldpan', nameOnPan: '', gstRegistered: false, gstNumber: 'LEGACYGST', fssaiNumber: '22222222222222',
    });
    assert.deepEqual(updated.profileChangeRequest?.fields, ['FSSAI number']);
    assert.deepEqual(updated.pendingProfileChange?.fields, ['FSSAI number'], 'the response shows what awaits approval');

    const untouched = await updateRestaurantProfile(r.id, { panNumber: 'OLDPAN', gstNumber: 'LEGACYGST' });
    assert.equal(untouched.profileChangeRequest, undefined, 'nothing changed, nothing filed');
    await assert.rejects(() => updateRestaurantProfile(r.id, { panNumber: 'BAD' }), /Invalid PAN/);
    await prisma.foodRestaurantProfileChange.deleteMany({ where: { restaurantId: r.id } });
});

test('editing a reviewable field on a rejected restaurant clears the previous decision', async () => {
    const r = await makeRestaurant({ status: 'rejected', rejectionReason: 'old' });

    const updated = await updateRestaurantProfile(r.id, { restaurantName: `Renamed ${stamp()}` });
    assert.equal(updated.status, 'pending', 'back in the review queue');

    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    // Left set, the admin screen shows the restaurant as pending and rejected.
    assert.equal(row.approvedAt, null);
    assert.equal(row.rejectionReason, '');
});

test('going online clears the manual offline override', async () => {
    const r = await makeRestaurant({ isAcceptingOrders: false, outsideHoursOverride: true });

    const profile = await updateRestaurantAcceptingOrders(r.id, true);
    assert.equal(profile.isAcceptingOrders, true);

    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    assert.equal(row.outsideHoursOverride, false);
});

test('an empty online/offline request is refused, not read as offline', async () => {
    const r = await makeRestaurant({ isAcceptingOrders: true });
    await assert.rejects(() => updateRestaurantAcceptingOrders(r.id, undefined), /true or false/);
    await assert.rejects(() => updateRestaurantAcceptingOrders(r.id, 'maybe'), /true or false/);
    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id } });
    assert.equal(row.isAcceptingOrders, true);
    assert.equal((await updateRestaurantAcceptingOrders(r.id, 'false')).isAcceptingOrders, false);
});

test('the profile does not leak auth fields', async () => {
    const r = await makeRestaurant();
    const profile = await getCurrentRestaurantProfile(r.id);

    assert.ok(profile.restaurantName);
    assert.equal(profile.fcmTokens, undefined, 'device tokens are not part of a profile');
    assert.equal(profile.tokenVersion, undefined);
});

test('a restaurant that has billed cannot be deleted', async () => {
    const r = await makeRestaurant();

    const invoice = await prisma.foodSubscriptionInvoice.create({
        data: {
            restaurantId: r.id,
            billingMonth: '2026-08',
            planName: 'starter',
            planAmount: 1000,
            totalAmount: 1180,
            outstandingAmount: 1180,
        },
    });
    created.invoices.push(invoice.id);

    // Mongo deleted the restaurant and left the invoice pointing at nothing.
    await assert.rejects(() => deleteCurrentRestaurantAccount(r.id), /cannot be deleted/);
});

test('a restaurant that never traded deletes, taking its dishes with it', async () => {
    const r = await makeRestaurant();
    const food = await prisma.foodItem.create({
        data: { restaurantId: r.id, name: 'Doomed Dish', price: 100 },
    });

    assert.deepEqual(await deleteCurrentRestaurantAccount(r.id), { success: true });

    assert.equal(await prisma.foodRestaurant.findUnique({ where: { id: r.id } }), null);
    // ON DELETE CASCADE, rather than the orphan Mongo left behind.
    assert.equal(await prisma.foodItem.findUnique({ where: { id: food.id } }), null);

    created.restaurants = created.restaurants.filter((id) => id !== r.id);
});

// ---- slugs, the public detail, and discovery by distance ---------------------

test('a slug with punctuation resolves, even with no normalised name stored', async () => {
    // Admin-created restaurants have no restaurantNameNormalized, and the old
    // match kept the " - " -- this one opened "Restaurant not found".
    const r = await makeRestaurant({ restaurantName: `Zinger madness - CRUNCHY BURGERS AND MORE ${stamp()}` });
    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id }, select: { nameSlug: true } });
    assert.match(row.nameSlug, /^zinger-madness-crunchy-burgers-and-more-\d+$/);

    const found = await getApprovedRestaurantByIdOrSlug(row.nameSlug);
    assert.equal(found?.id, r.id);
    assert.equal(found.slug, row.nameSlug);
});

test('renaming a restaurant moves its slug with it', async () => {
    const r = await makeRestaurant({ restaurantName: `Sdad ${stamp()}` });
    const renamed = `Saad ${stamp()}`;
    await prisma.foodRestaurant.update({ where: { id: r.id }, data: { restaurantName: renamed } });

    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id }, select: { nameSlug: true } });
    assert.equal(row.nameSlug, renamed.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    assert.equal((await getApprovedRestaurantByIdOrSlug(row.nameSlug))?.id, r.id);
});

test('the public detail has no owner, bank, PAN or UPI fields, and GST is masked', async () => {
    const r = await makeRestaurant({
        ownerEmail: 'owner@example.com',
        panNumber: 'ABCDE1234F',
        fssaiNumber: '12345678901234',
        gstRegistered: true,
        gstNumber: '23ABCDE1234F1ZX',
        gstLegalName: 'Test Foods Pvt Ltd',
    });
    const detail = await getApprovedRestaurantByIdOrSlug(r.id);
    const body = JSON.stringify(detail);

    for (const key of ['ownerName', 'ownerEmail', 'ownerPhone', 'primaryContactNumber', 'panNumber',
        'accountNumber', 'ifscCode', 'accountHolderName', 'accountType', 'upiId', 'upiQrImage',
        'fcmTokens', 'fcmTokenMobile', 'panImage', 'gstImage', 'fssaiImage']) {
        assert.ok(!(key in detail), `${key} is not public`);
    }
    assert.ok(!body.includes('owner@example.com'));
    assert.ok(!body.includes('ABCDE1234F1'), 'the full GSTIN never leaves');
    assert.equal(detail.gstNumber, '23XXXXXXXXXX1ZX');
    assert.equal(detail.gstLegalName, 'Test Foods Pvt Ltd');
    assert.equal(detail.fssaiNumber, '12345678901234');

    const unregistered = await makeRestaurant({ gstRegistered: false, gstNumber: '23ABCDE1234F1ZX' });
    const plain = await getApprovedRestaurantByIdOrSlug(unregistered.id);
    assert.equal(plain.gstNumber, null);
    assert.equal(plain.gstLegalName, null);
});

test('across a zone line, a restaurant is listed only when its own radius reaches the customer', async () => {
    // The restaurant sits in a small zone; the customer is 5 km north, outside
    // every zone. Within the fee bands, but the zone line decides until the
    // restaurant has a radius of its own (client's rule, 30 Dec 2026).
    const AREA = testPatch(12);
    const zone = await prisma.foodZone.create({
        data: {
            name: `Distance Zone ${stamp()}`,
            isActive: true,
            coordinates: [
                { latitude: AREA.lat - 0.01, longitude: AREA.lng - 0.01 },
                { latitude: AREA.lat - 0.01, longitude: AREA.lng + 0.01 },
                { latitude: AREA.lat + 0.01, longitude: AREA.lng + 0.01 },
                { latitude: AREA.lat + 0.01, longitude: AREA.lng - 0.01 },
            ],
        },
    });
    created.zones.push(zone.id);
    const fees = await prisma.foodFeeSettings.create({ data: { zoneId: zone.id, isActive: true } });
    await prisma.deliveryFeeBand.create({
        data: { feeSettingsId: fees.id, minDistanceKm: 0, maxDistanceKm: 10, fee: 10, feePerKm: 7 },
    });

    try {
        const r = await makeRestaurant({ zoneId: zone.id, latitude: AREA.lat, longitude: AREA.lng });
        const customer = { lat: AREA.lat + 0.045, lng: AREA.lng };

        const zoneOnly = await listApprovedRestaurants({ ...customer, zoneId: zone.id, limit: 1000 });
        assert.ok(!zoneOnly.restaurants.some((x) => x.id === r.id), 'no radius: only inside the zone');

        await prisma.foodRestaurant.update({ where: { id: r.id }, data: { deliveryRadiusKm: 10 } });
        const { restaurants } = await listApprovedRestaurants({ ...customer, zoneId: zone.id, limit: 1000 });
        const row = restaurants.find((x) => x.id === r.id);
        assert.ok(row, 'listed although the customer is in no zone');
        assert.ok(row.distanceInKm > 4.5 && row.distanceInKm < 5.5, `distance ${row.distanceInKm}`);
        assert.ok('nextOpeningAt' in row, 'the open-status fields come with it');

        // Beyond its radius it is not offered.
        const far = await listApprovedRestaurants({ lat: AREA.lat + 0.12, lng: AREA.lng, limit: 1000 });
        assert.ok(!far.restaurants.some((x) => x.id === r.id), '13 km is past its radius');

        // A radius the app passes narrows it.
        const narrow = await listApprovedRestaurants({ ...customer, radiusKm: 3, limit: 1000 });
        assert.ok(!narrow.restaurants.some((x) => x.id === r.id));
    } finally {
        await prisma.foodFeeSettings.delete({ where: { id: fees.id } });
    }
});
