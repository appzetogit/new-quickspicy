import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { getOutletScheduleStatus } from '../../restaurant/helpers/restaurantAvailability.helper.js';
import { attachOutletTimingsToRestaurants } from '../../restaurant/services/outletTimings.service.js';
import { createRestaurantByAdmin, updateRestaurantById } from './adminRestaurantWrite.service.js';

/**
 * Creating and editing a restaurant from the admin panel.
 *
 * The two things worth pinning are the duplicate-phone guard — a restaurant's
 * phone is how its owner signs in — and the outlet timings, because a
 * restaurant with no timings row reads as closed every day.
 */
const HERE = testPatch(3);

const created = { restaurants: [], zones: [], users: [] };

const baseBody = (over = {}) => ({
    restaurantName: `Written ${uniqueTag('R')}`,
    ownerName: 'Owner Name',
    ownerPhone: uniquePhone('9'),
    ...over,
});

const track = async (body) => {
    const r = await createRestaurantByAdmin(body);
    created.restaurants.push(r.id);
    return r;
};

test.after(async () => {
    await prisma.foodRestaurantOutletTimings.deleteMany({
        where: { restaurantId: { in: created.restaurants } },
    });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.$disconnect();
});

test('an admin-created restaurant is approved and open', async () => {
    const r = await track(baseBody({ openingTime: '10:00', closingTime: '23:00' }));

    // An admin creating it is the approval.
    assert.equal(r.status, 'approved');
    assert.ok(r.approvedAt);
    assert.equal(r.openingTime, '10:00');

    // Seeded in the same transaction: with no timings row the restaurant reads
    // as closed every day and could never take an order.
    const timings = await prisma.foodRestaurantOutletTimings.findUnique({
        where: { restaurantId: r.id },
    });
    assert.ok(timings, 'timings exist from the start');
    assert.equal(timings.timings.length, 7);
    assert.ok(timings.timings.every((t) => t.openingTime === '10:00' || !t.isOpen));
});

test('a restaurant can be created with lunch and dinner hours', async () => {
    const r = await track(baseBody({
        openDays: ['Mon', 'Tue'],
        // Out of order, and dinner runs past midnight.
        timeSlots: [{ open: '19:00', close: '01:00' }, { open: '11:00', close: '15:00' }],
    }));
    const both = [{ open: '11:00', close: '15:00' }, { open: '19:00', close: '01:00' }];
    assert.deepEqual([r.openingTime, r.closingTime], ['11:00', '15:00']);

    const read = async () => (await prisma.foodRestaurantOutletTimings.findUnique({ where: { restaurantId: r.id } })).timings;
    const monday = (await read()).find((t) => t.day === 'Monday');
    assert.deepEqual(monday.slots, both);
    assert.equal(monday.openingTime, '11:00');
    const sunday = (await read()).find((t) => t.day === 'Sunday');
    assert.deepEqual([sunday.isOpen, sunday.slots], [false, []]);

    // What ordering reads: shut in the afternoon, open for dinner and after midnight.
    const [withHours] = await attachOutletTimingsToRestaurants([{ ...r, isAcceptingOrders: true }]);
    const openAt = (ist) => getOutletScheduleStatus(withHours, new Date(`${ist}:00+05:30`)).isOpen;
    assert.deepEqual(
        ['2026-12-14T12:00', '2026-12-14T17:00', '2026-12-14T20:00', '2026-12-15T00:30', '2026-12-16T12:00'].map(openAt),
        [true, false, true, true, false],
    );

    // Saving something else on the edit page leaves the slots alone.
    await updateRestaurantById(r.id, { ownerName: 'New Name', openingTime: '11:00', closingTime: '15:00' });
    assert.deepEqual((await read()).find((t) => t.day === 'Monday').slots, both);
});

test('time slots that make no sense are refused', async () => {
    const tryWith = (...pairs) => () =>
        createRestaurantByAdmin(baseBody({ timeSlots: pairs.map(([open, close]) => ({ open, close })) }));
    await assert.rejects(tryWith(['11:00', '15:00'], ['14:00', '22:00']), /overlap/);
    await assert.rejects(tryWith(['01:00', '10:00'], ['19:00', '02:00']), /overlap/);
    await assert.rejects(tryWith(['11:00', '15:00'], ['19:00', '']), /needs an opening and a closing/);
    await assert.rejects(tryWith(['11:00', '15:00'], ['19:00', '19:00']), /cannot be same/);
    await assert.rejects(tryWith(['06:00', '07:00'], ['08:00', '09:00'], ['10:00', '11:00'], ['12:00', '13:00']), /up to 3/);
    // Back to back is allowed.
    const r = await track(baseBody({ timeSlots: [{ open: '11:00', close: '15:00' }, { open: '15:00', close: '22:00' }] }));
    assert.equal(r.openingTime, '11:00');
});

test('opening hours default when not supplied', async () => {
    const r = await track(baseBody());
    assert.equal(r.openingTime, '09:00');
    assert.equal(r.closingTime, '22:00');
});

test('times are normalised and validated', async () => {
    // 12-hour input is accepted and stored as 24-hour.
    const r = await track(baseBody({ openingTime: '9:30 AM', closingTime: '11:00 PM' }));
    assert.equal(r.openingTime, '09:30');
    assert.equal(r.closingTime, '23:00');

    // Past midnight is a real schedule (a late-night kitchen), not an error:
    // it closes at 09:00 the next day.
    const late = await track(baseBody({ openingTime: '22:00', closingTime: '09:00' }));
    assert.equal(late.openingTime, '22:00');
    assert.equal(late.closingTime, '09:00');
    await assert.rejects(
        () => createRestaurantByAdmin(baseBody({ openingTime: '10:00', closingTime: '10:00' })),
        /cannot be same/,
    );
});

test('a restaurant needs a name, an owner and a number', async () => {
    await assert.rejects(
        () => createRestaurantByAdmin({ ownerName: 'X', ownerPhone: uniquePhone('9') }),
        /name and owner name are required/,
    );
    await assert.rejects(
        () => createRestaurantByAdmin({ restaurantName: 'X', ownerName: 'Y' }),
        /phone or primary contact number is required/,
    );
});

test('the same phone cannot reach two restaurants', async () => {
    const phone = uniquePhone('9');
    await track(baseBody({ ownerPhone: phone }));

    // The phone is the owner's login, so a second account on it would be a
    // second way into the first restaurant.
    await assert.rejects(
        () => createRestaurantByAdmin(baseBody({ ownerPhone: phone })),
        /phone number already exists/,
    );

    // Every spelling of it is checked, not just the exact string.
    await assert.rejects(
        () => createRestaurantByAdmin(baseBody({ ownerPhone: `+91 ${phone}` })),
        /phone number already exists/,
    );

    // And it collides with a restaurant login too, not only another restaurant.
    const otherPhone = uniquePhone('8');
    const user = await prisma.foodUser.create({ data: { phone: otherPhone, role: 'RESTAURANT' } });
    created.users.push(user.id);

    await assert.rejects(
        () => createRestaurantByAdmin(baseBody({ ownerPhone: otherPhone })),
        /account with this phone number already exists/,
    );
});

test('the nested location input becomes flat columns', async () => {
    const zone = await prisma.foodZone.create({
        data: {
            name: `Write Zone ${uniqueTag('Z')}`,
            coordinates: HERE.ring,
        },
    });
    created.zones.push(zone.id);

    const r = await track(baseBody({
        zoneId: zone.id,
        location: {
            // Coordinates win over latitude/longitude when both are given.
            coordinates: [75.86, 22.72],
            addressLine1: '4 Admin Street',
            area: 'Vijay Nagar',
            city: 'Indore',
            state: 'MP',
            pincode: '452010',
        },
    }));

    assert.equal(Number(r.latitude).toFixed(2), '22.72');
    assert.equal(Number(r.longitude).toFixed(2), '75.86');
    assert.equal(r.city, 'Indore');
    assert.equal(r.zoneId, zone.id);
    // And it reads back nested, which is what the panel expects.
    assert.equal(r.location.area, 'Vijay Nagar');

    await assert.rejects(
        () => createRestaurantByAdmin(baseBody({ zoneId: 'not-an-id' })),
        /Invalid zoneId/,
    );
});

test('dining settings become three columns', async () => {
    const r = await track(baseBody({
        diningSettings: { isEnabled: true, maxGuests: 8, diningType: 'fine-dining' },
    }));

    assert.equal(r.diningEnabled, true);
    assert.equal(r.diningMaxGuests, 8);
    assert.equal(r.diningType, 'fine-dining');

    // A guest count below 1 makes no sense and is clamped.
    const clamped = await track(baseBody({ diningSettings: { isEnabled: true, maxGuests: 0 } }));
    assert.equal(clamped.diningMaxGuests, 6);
});

test('editing applies only the fields that were sent', async () => {
    const r = await track(baseBody({ ownerEmail: 'owner@test.local', offer: '20% off' }));

    const updated = await updateRestaurantById(r.id, { restaurantName: 'Renamed Kitchen' });
    assert.equal(updated.restaurantName, 'Renamed Kitchen');
    assert.equal(updated.ownerEmail, 'owner@test.local', 'an unmentioned field is untouched');
    assert.equal(updated.offer, '20% off');

    await assert.rejects(
        () => updateRestaurantById(r.id, { restaurantName: '   ' }),
        /name cannot be empty/,
    );
    assert.equal(await updateRestaurantById('a'.repeat(24), { offer: 'x' }), null);
});

test('cuisines accept a list or a comma-separated string', async () => {
    const r = await track(baseBody());

    const asList = await updateRestaurantById(r.id, { cuisines: ['Indian', 'Chinese'] });
    assert.deepEqual(asList.cuisines, ['Indian', 'Chinese']);

    const asString = await updateRestaurantById(r.id, { cuisines: 'Thai, Italian' });
    assert.deepEqual(asString.cuisines, ['Thai', 'Italian']);

    await assert.rejects(
        () => updateRestaurantById(r.id, { cuisines: 42 }),
        /array or comma-separated string/,
    );
});

test('editing the cover and gallery images works', async () => {
    const r = await track(baseBody());

    // These were missing from the admin edit path, so an admin could change a
    // restaurant's documents but not the images customers actually see.
    const updated = await updateRestaurantById(r.id, {
        coverImage: 'https://cdn/cover.png',
        coverImages: ['https://cdn/a.png', { url: 'https://cdn/b.png' }],
        galleryImages: ['https://cdn/g.png'],
    });

    assert.equal(updated.coverImage, 'https://cdn/cover.png');
    assert.deepEqual(updated.coverImages, ['https://cdn/a.png', 'https://cdn/b.png']);
    assert.deepEqual(updated.galleryImages, ['https://cdn/g.png']);
});

test('changing the hours rewrites the timings, keeping closed days closed', async () => {
    const r = await track(baseBody({ openingTime: '09:00', closingTime: '21:00' }));

    // Close Sunday by hand, as a restaurant would.
    const before = await prisma.foodRestaurantOutletTimings.findUnique({
        where: { restaurantId: r.id },
    });
    await prisma.foodRestaurantOutletTimings.update({
        where: { restaurantId: r.id },
        data: {
            timings: before.timings.map((t) =>
                t.day === 'Sunday' ? { ...t, isOpen: false, openingTime: '', closingTime: '' } : t),
        },
    });

    await updateRestaurantById(r.id, { openingTime: '11:00', closingTime: '23:30' });

    const after = await prisma.foodRestaurantOutletTimings.findUnique({
        where: { restaurantId: r.id },
    });
    const monday = after.timings.find((t) => t.day === 'Monday');
    const sunday = after.timings.find((t) => t.day === 'Sunday');

    assert.equal(monday.openingTime, '11:00');
    assert.equal(monday.closingTime, '23:30');
    // Only the hours move — a day the restaurant closed stays closed.
    assert.equal(sunday.isOpen, false);
    assert.equal(sunday.openingTime, '');
});

test('saving other details keeps the day-by-day hours', async () => {
    const r = await track(baseBody({ openingTime: '09:00', closingTime: '21:00' }));

    // Late Friday, set in the day-by-day editor.
    const before = await prisma.foodRestaurantOutletTimings.findUnique({ where: { restaurantId: r.id } });
    await prisma.foodRestaurantOutletTimings.update({
        where: { restaurantId: r.id },
        data: {
            timings: before.timings.map((t) =>
                t.day === 'Friday' ? { ...t, openingTime: '16:00', closingTime: '02:00' } : t),
        },
    });

    // The admin form re-sends the same simple pair with every save.
    await updateRestaurantById(r.id, { name: 'Renamed Kitchen', openingTime: '09:00', closingTime: '21:00' });

    const after = await prisma.foodRestaurantOutletTimings.findUnique({ where: { restaurantId: r.id } });
    const friday = after.timings.find((t) => t.day === 'Friday');
    assert.equal(friday.openingTime, '16:00', 'Friday was not reset to the simple pair');
    assert.equal(friday.closingTime, '02:00');
});

test('delivery radius: blank follows the platform, otherwise 0 < km <= 50 (admin and self-onboarding)', async () => {
    const { toDeliveryRadiusKm } = await import('./adminRestaurantWrite.helpers.js');
    const { validateRestaurantRegisterDto } = await import(
        '../../restaurant/validators/restaurant.validator.js'
    );

    assert.equal(toDeliveryRadiusKm(''), null);
    assert.equal(toDeliveryRadiusKm('  '), null);
    assert.equal(toDeliveryRadiusKm(undefined), null);
    assert.equal(toDeliveryRadiusKm('7.5'), 7.5);
    assert.equal(toDeliveryRadiusKm(50), 50);
    assert.throws(() => toDeliveryRadiusKm(0), /above 0/);
    assert.throws(() => toDeliveryRadiusKm('abc'), /above 0/);
    assert.throws(() => toDeliveryRadiusKm(50.1), /more than 50 km/);

    // Sign-up needs the map pin now (see restaurantTagsPacking.test.js).
    const signup = { restaurantName: 'R', ownerName: 'O', pureVegRestaurant: 'false', latitude: '22.7196', longitude: '75.8577' };
    assert.equal(validateRestaurantRegisterDto({ ...signup, deliveryRadiusKm: '' }).deliveryRadiusKm, null);
    assert.equal(validateRestaurantRegisterDto({ ...signup, deliveryRadiusKm: '6' }).deliveryRadiusKm, 6);
    assert.throws(() => validateRestaurantRegisterDto({ ...signup, deliveryRadiusKm: '500' }), /50 km/);

    const r = await track(baseBody({ deliveryRadiusKm: '4' }));
    const row = await prisma.foodRestaurant.findUnique({ where: { id: r.id }, select: { deliveryRadiusKm: true } });
    assert.equal(Number(row.deliveryRadiusKm), 4);
});
