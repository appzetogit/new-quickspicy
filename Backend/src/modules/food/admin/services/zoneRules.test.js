import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import {
    createZone, createZonesBulk, deleteZone, getZoneById, getZoneDependencies, getZones, updateZone,
} from './adminZone.service.js';
import { resolveRiderZones, setRiderServiceArea } from './adminRiderCohort.service.js';
import { ZONE_PALETTE } from '../../shared/zoneColors.js';

/**
 * The Geo Zones rules: unique names per city, boundaries that do not cross
 * themselves or overlap another zone of the city, delete only once nothing
 * depends on the zone (and then archive, not erase), and riders only given
 * active zones of their own city. Every change lands in the zone audit log.
 */

const tag = uniqueTag('Rules');
const patch = testPatch(52);
const lat0 = patch.lat - 0.5;
const lng0 = patch.lng - 0.5;
// Zones can't overlap even across cities, so each test city gets its own
// 1° strip east of the first (`east`); nothing else uses that row.
const rect = (a, b, c, d, east = 0) => [
    { latitude: lat0 + a, longitude: lng0 + east + b },
    { latitude: lat0 + a, longitude: lng0 + east + d },
    { latitude: lat0 + c, longitude: lng0 + east + d },
    { latitude: lat0 + c, longitude: lng0 + east + b },
];
const cityA = `${tag} CityA`;
const cityB = `${tag} CityB`;

const zones = [];
const riders = [];
const restaurants = [];
let north;
let south;

const addZone = async (body) => {
    const result = await createZone({ createCity: true, ...body });
    if (result.zone) zones.unshift(result.zone.id);
    return result;
};
const addRider = async (data = {}) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: { name: `${tag} Rider`, phone: uniquePhone('6'), status: 'approved', city: cityA, ...data },
    });
    riders.push(r.id);
    return r;
};
const auditOf = (where) => prisma.foodZoneAuditLog.findMany({ where, orderBy: { createdAt: 'asc' } });

test.before(async () => {
    ({ zone: north } = await addZone({ name: `${tag} North`, city: cityA, coordinates: rect(0.5, 0.0, 1.0, 0.5) }));
    ({ zone: south } = await addZone({ name: `${tag} South`, city: cityA, coordinates: rect(0.0, 0.0, 0.45, 0.5) }));
});

test.after(async () => {
    await prisma.foodZoneAuditLog.deleteMany({ where: { OR: [{ zoneId: { in: zones } }, { riderId: { in: riders } }] } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: restaurants } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: riders } } });
    const cityIds = (await prisma.foodZone.findMany({ where: { id: { in: zones } }, select: { cityId: true } }))
        .map((z) => z.cityId).filter(Boolean);
    await prisma.foodZone.deleteMany({ where: { id: { in: zones } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: cityIds } } });
});

test('a zone name is unique within its city, ignoring case', async () => {
    await assert.rejects(
        () => addZone({ name: `${tag} north`.toUpperCase(), city: cityA, coordinates: rect(0.0, 0.6, 0.3, 0.9) }),
        /already has a zone called/,
    );
    await assert.rejects(() => updateZone(south.id, { name: north.name }), /already has a zone called/);

    // Another city may use the same name.
    const { zone } = await addZone({ name: north.name, city: cityB, coordinates: rect(0.0, 0.6, 0.3, 0.9, 1) });
    assert.equal(zone.name, north.name);
});

test('a boundary that crosses itself is refused', async () => {
    const bowtie = [
        { latitude: lat0 + 0.6, longitude: lng0 + 0.6 },
        { latitude: lat0 + 0.9, longitude: lng0 + 0.9 },
        { latitude: lat0 + 0.6, longitude: lng0 + 0.9 },
        { latitude: lat0 + 0.9, longitude: lng0 + 0.6 },
    ];
    await assert.rejects(() => addZone({ name: `${tag} Bowtie`, city: cityA, coordinates: bowtie }), /crosses itself/);
    await assert.rejects(() => updateZone(south.id, { coordinates: bowtie }), /crosses itself/);
});

test('zones cannot overlap, in the same city or another', async () => {
    await assert.rejects(
        () => addZone({ name: `${tag} Overlap`, city: cityA, coordinates: rect(0.3, 0.0, 0.7, 0.5) }),
        /can't overlap.*North/,
    );
    await assert.rejects(() => updateZone(south.id, { coordinates: rect(0.0, 0.0, 0.6, 0.5) }), /can't overlap/);

    // A neighbouring city's zone may not cover the same ground either.
    await assert.rejects(
        () => addZone({ name: `${tag} Border`, city: cityB, coordinates: rect(0.3, 0.0, 0.7, 0.5) }),
        (err) => err.message.includes(`North (${cityA})`),
    );
    const { zone } = await addZone({ name: `${tag} Elsewhere`, city: cityB, coordinates: rect(0.3, 0.0, 0.7, 0.5, 1) });
    assert.ok(zone.id);
});

test('saving a zone unchanged writes nothing; a rename keeps id and shape and is audited', async () => {
    const before = await prisma.foodZone.findUnique({ where: { id: south.id } });
    const same = await updateZone(south.id, { name: south.name, coordinates: south.coordinates });
    assert.equal(same.unchanged, true);
    const after = await prisma.foodZone.findUnique({ where: { id: south.id } });
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());

    const renamed = await updateZone(south.id, { name: `${tag} South Central` });
    assert.equal(renamed.zone.id, south.id);
    assert.deepEqual(renamed.zone.coordinates, south.coordinates);

    const log = await auditOf({ zoneId: south.id, action: 'zone_updated' });
    assert.equal(log.length, 1);
    assert.deepEqual(log[0].before, { name: south.name });
    assert.deepEqual(log[0].after, { name: `${tag} South Central` });
    assert.equal((await auditOf({ zoneId: south.id, action: 'zone_created' })).length, 1);
});

test('riders get only active zones of their own city', async () => {
    const { zone: off } = await addZone({ name: `${tag} Off`, city: cityA, isActive: false, coordinates: rect(0.6, 0.6, 0.9, 0.9) });
    const { zone: otherCity } = await addZone({ name: `${tag} Faraway`, city: cityB, coordinates: rect(0.6, 0.6, 0.9, 0.9, 1) });

    await assert.rejects(() => resolveRiderZones({ zoneId: off.id }, {}, { city: cityA }), /switched off/);
    await assert.rejects(() => resolveRiderZones({ zoneId: otherCity.id }, {}, { city: cityA }), /is in .*CityB/);
    assert.deepEqual(
        await resolveRiderZones({ zoneId: north.id }, {}, { city: cityA.toLowerCase() }),
        { zoneId: north.id, serviceZoneIds: [] },
    );
    // A zone the rider already has stays even if it was switched off since.
    assert.deepEqual(
        await resolveRiderZones({ zoneId: off.id }, { zoneId: off.id }, { city: cityA }),
        { zoneId: off.id, serviceZoneIds: [] },
    );
    // A new city needs zones in that city.
    await assert.rejects(
        () => resolveRiderZones({}, { zoneId: north.id }, { city: cityB, cityChanged: true }),
        /now works in/,
    );

    const rider = await addRider({ zoneId: north.id });
    await setRiderServiceArea(rider.id, { zoneId: south.id }, { adminId: 'a'.repeat(24) });
    const [move] = await auditOf({ riderId: rider.id, action: 'rider_zones_changed' });
    assert.equal(move.before.zoneId, north.id);
    assert.equal(move.after.zoneId, south.id);
    assert.equal(move.adminId, 'a'.repeat(24));
});

test('a zone with riders or restaurants cannot be deleted; then it is archived, not erased', async () => {
    const { zone } = await addZone({ name: `${tag} Doomed`, city: cityA, coordinates: rect(0.0, 0.6, 0.5, 0.95) });

    const rider = await addRider({ serviceZoneIds: [zone.id] });
    const deps = await getZoneDependencies(zone.id);
    assert.equal(deps.riders, 1);
    await assert.rejects(() => deleteZone(zone.id), /1 rider is assigned/);
    await prisma.foodDeliveryPartner.update({ where: { id: rider.id }, data: { serviceZoneIds: [] } });

    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Restaurant`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: lat0 + 0.25, longitude: lng0 + 0.75,
        },
    });
    restaurants.push(r.id);
    await assert.rejects(() => deleteZone(zone.id), /1 restaurant is in it/);
    await prisma.foodRestaurant.update({ where: { id: r.id }, data: { zoneId: north.id } });

    assert.deepEqual(await deleteZone(zone.id), { id: zone.id });
    const row = await prisma.foodZone.findUnique({ where: { id: zone.id } });
    assert.ok(row.deletedAt, 'the row is kept, marked deleted');
    assert.equal(row.isActive, false);
    assert.equal(await getZoneById(zone.id), null);
    assert.equal((await getZones({ search: zone.name })).total, 0);
    await assert.rejects(() => updateZone(zone.id, { name: 'Back again' }), /no longer available/);
    assert.equal(await deleteZone(zone.id), null, 'deleting it twice is "not found"');
    await assert.rejects(() => resolveRiderZones({ zoneId: zone.id }, {}, {}), /no longer exists/);
    assert.equal((await auditOf({ zoneId: zone.id, action: 'zone_deleted' })).length, 1);

    // Its name is free again.
    const { zone: reborn } = await addZone({ name: zone.name, city: cityA, coordinates: rect(0.0, 0.6, 0.5, 0.95) });
    assert.notEqual(reborn.id, zone.id);
});

test('a zone has a colour: the one picked, else the next of the palette; changing it changes nothing else', async () => {
    const { zone: picked } = await addZone({ name: `${tag} Picked`, city: `${tag} CityC`, color: '#abc', coordinates: rect(0.0, 0.0, 0.2, 0.2, 2) });
    assert.equal(picked.color, '#AABBCC');
    const { zone: second } = await addZone({ name: `${tag} Second`, city: `${tag} CityC`, coordinates: rect(0.3, 0.0, 0.5, 0.2, 2) });
    assert.equal(second.color, ZONE_PALETTE[1], 'the second zone of the city gets the second palette colour');

    await assert.rejects(() => addZone({ name: `${tag} Bad`, city: `${tag} CityC`, color: 'orange', coordinates: rect(0.6, 0.0, 0.8, 0.2, 2) }), /HEX code/);
    await assert.rejects(() => updateZone(second.id, { color: '#12345' }), /HEX code/);

    const recoloured = await updateZone(second.id, { color: '#2e9d58' });
    assert.equal(recoloured.zone.color, '#2E9D58');
    assert.deepEqual(recoloured.zone.coordinates, second.coordinates);
    assert.equal(recoloured.zone.name, second.name);
    const [log] = await auditOf({ zoneId: second.id, action: 'zone_updated' });
    assert.deepEqual(log.after, { color: '#2E9D58' });
});

test('the zone list counts riders, approved riders and restaurants per zone, and active / inactive zones', async () => {
    const city = `${tag} CityD`;
    const { zone: counted } = await addZone({ name: `${tag} Counted`, city, coordinates: rect(0.0, 0.0, 0.2, 0.2, 3) });
    await addZone({ name: `${tag} Paused`, city, isActive: false, coordinates: rect(0.3, 0.0, 0.5, 0.2, 3) });

    await addRider({ zoneId: counted.id });
    await addRider({ serviceZoneIds: [counted.id], status: 'pending' });
    const gone = await addRider({ zoneId: counted.id });
    await prisma.foodDeliveryPartner.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Counted Restaurant`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: counted.id, latitude: lat0 + 0.1, longitude: lng0 + 3.1,
        },
    });
    restaurants.push(r.id);

    const list = await getZones({ cityId: counted.cityId });
    const row = list.zones.find((z) => z.id === counted.id);
    assert.equal(row.riderCount, 2, 'home and service-zone riders, not the deleted one');
    assert.equal(row.activeRiderCount, 1, 'only the approved one');
    assert.equal(row.restaurantCount, 1);
    assert.deepEqual(list.summary, { total: 2, active: 1, inactive: 1 });
    assert.deepEqual((await getZones({ cityId: counted.cityId, isActive: 'true' })).summary, { total: 2, active: 1, inactive: 1 });

    const one = await getZoneById(counted.id);
    assert.equal(one.riderCount, 2);
    assert.equal(one.restaurantCount, 1);
});

test('a rider carrying an order cannot change zones until it is delivered', async () => {
    const user = await prisma.foodUser.create({ data: { name: `${tag} Customer`, phone: uniquePhone('5') } });
    const rest = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Busy Restaurant`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: north.id, latitude: lat0 + 0.7, longitude: lng0 + 0.2,
        },
    });
    restaurants.push(rest.id);
    const rider = await addRider({ zoneId: north.id });
    const order = await prisma.foodOrder.create({
        data: {
            userId: user.id, restaurantId: rest.id, zoneId: north.id, orderId: uniqueTag('ORD'), order_id: uniqueTag('FOD'),
            orderStatus: 'picked_up', dispatchStatus: 'accepted', dispatchDeliveryPartnerId: rider.id,
            paymentMethod: 'cash', addrStreet: '1 Test Street', addrCity: 'Test', addrState: 'TS',
            subtotal: 100, total: 100, tax: 0, restaurantCommission: 0, platformFee: 0, deliveryFee: 0, platformProfit: 0,
        },
    });
    try {
        await assert.rejects(
            () => setRiderServiceArea(rider.id, { zoneId: south.id }),
            (err) => err.message.includes(`order in progress (${order.order_id})`),
        );
        // Sending the zones they already have is not a change.
        assert.equal((await setRiderServiceArea(rider.id, { zoneId: north.id })).rider.zoneId, north.id);

        await prisma.foodOrder.update({ where: { id: order.id }, data: { orderStatus: 'delivered' } });
        assert.equal((await setRiderServiceArea(rider.id, { zoneId: south.id })).rider.zoneId, south.id);
    } finally {
        await prisma.foodOrder.deleteMany({ where: { id: order.id } });
        await prisma.foodUser.deleteMany({ where: { id: user.id } });
    }
});

test('a save based on an old copy of the zone is refused, not silently applied', async () => {
    const { zone } = await addZone({ name: `${tag} Shared`, city: `${tag} CityE`, coordinates: rect(0.0, 0.0, 0.2, 0.2, 4) });
    const opened = zone.updatedAt.toISOString();

    // Admin 1 saves first, from the copy both opened.
    const first = await updateZone(zone.id, { name: `${tag} Shared One`, expectedUpdatedAt: opened });
    assert.equal(first.zone.name, `${tag} Shared One`);

    // Admin 2 saves from the same, now old, copy.
    await assert.rejects(
        () => updateZone(zone.id, { color: '#2E9D58', expectedUpdatedAt: opened }),
        (err) => err.statusCode === 409 && /Someone else saved this zone/.test(err.message),
    );
    const after = await prisma.foodZone.findUnique({ where: { id: zone.id } });
    assert.equal(after.name, `${tag} Shared One`, 'admin 1\'s change stands');
    assert.notEqual(after.color, '#2E9D58', 'admin 2\'s change was not applied');

    // Reloaded, admin 2 saves fine.
    const second = await updateZone(zone.id, { color: '#2E9D58', expectedUpdatedAt: after.updatedAt.toISOString() });
    assert.equal(second.zone.color, '#2E9D58');

    await assert.rejects(() => updateZone(zone.id, { name: 'x', expectedUpdatedAt: 'yesterday' }), /expectedUpdatedAt/);
});

test('Save All Zones: every bad draft is named and nothing is saved; a clean list saves together', async () => {
    const city = `${tag} CityF`;
    const { zone: anchor } = await addZone({ name: `${tag} F Anchor`, city, coordinates: rect(0.0, 0.0, 0.2, 0.2, 5) });
    const before = await prisma.foodZone.count({ where: { cityId: anchor.cityId, deletedAt: null } });
    const bowtie = [
        { latitude: lat0 + 0.6, longitude: lng0 + 0.6 }, { latitude: lat0 + 0.9, longitude: lng0 + 0.9 },
        { latitude: lat0 + 0.6, longitude: lng0 + 0.9 }, { latitude: lat0 + 0.9, longitude: lng0 + 0.6 },
    ];

    const bad = await createZonesBulk({
        cityId: anchor.cityId,
        zones: [
            { name: `${tag} F One`, coordinates: rect(0.3, 0.0, 0.5, 0.2, 5) },          // 0 fine on its own...
            { name: `${tag} F Two`, coordinates: rect(0.4, 0.1, 0.55, 0.3, 5) },         // 1 ...but overlaps 0
            { name: `${tag} f anchor`, coordinates: rect(0.0, 0.6, 0.2, 0.8, 5) },       // 2 name taken in the city
            { name: `${tag} F Bow`, coordinates: bowtie },                            // 3 crosses itself
            { name: '', coordinates: rect(0.7, 0.0, 0.8, 0.1, 5) },                      // 4 no name
            { name: `${tag} F Hits`, coordinates: rect(0.1, 0.1, 0.3, 0.3, 5) },         // 5 overlaps the saved zone
            { name: `${tag} F Good`, color: '#abc', coordinates: rect(0.6, 0.3, 0.7, 0.4, 5) }, // 6 fine
        ],
    });
    const byIndex = Object.fromEntries(bad.errors.map((e) => [e.index, e.message]));
    assert.deepEqual(Object.keys(byIndex).map(Number), [0, 1, 2, 3, 4, 5]);
    assert.match(byIndex[0], /Overlaps .*F Two in this list/);
    assert.match(byIndex[1], /Overlaps .*F One in this list/);
    assert.match(byIndex[2], /already has a zone called/);
    assert.match(byIndex[3], /crosses itself/);
    assert.match(byIndex[4], /name is required/);
    assert.match(byIndex[5], /can't overlap.*F Anchor/);
    assert.equal(await prisma.foodZone.count({ where: { cityId: anchor.cityId, deletedAt: null } }), before, 'nothing saved');

    const good = await createZonesBulk({
        cityId: anchor.cityId,
        zones: [
            { name: `${tag} F One`, coordinates: rect(0.3, 0.0, 0.5, 0.2, 5) },
            { name: `${tag} F Good`, color: '#abc', coordinates: rect(0.6, 0.3, 0.7, 0.4, 5) },
        ],
    });
    zones.unshift(...good.zones.map((z) => z.id));
    assert.equal(good.zones.length, 2);
    assert.equal(good.zones[0].color, ZONE_PALETTE[before % ZONE_PALETTE.length], 'no colour picked: next of the palette');
    assert.equal(good.zones[1].color, '#AABBCC');
    assert.equal(await prisma.foodZone.count({ where: { cityId: anchor.cityId, deletedAt: null } }), before + 2);
    assert.equal((await auditOf({ zoneId: good.zones[0].id, action: 'zone_created' })).length, 1);
});

test('a zone too small to deliver in is refused, with a clear reason', async () => {
    const city = `${tag} CityG`;
    // About 30 m across: a speck, not an area.
    await assert.rejects(
        () => addZone({ name: `${tag} Speck`, city, coordinates: rect(0.0, 0.0, 0.0003, 0.0003, 6) }),
        /too small/,
    );
    // Three points in a line.
    await assert.rejects(
        () => addZone({
            name: `${tag} Line`, city,
            coordinates: [
                { latitude: lat0, longitude: lng0 + 6 },
                { latitude: lat0 + 0.1, longitude: lng0 + 6.1 },
                { latitude: lat0 + 0.2, longitude: lng0 + 6.2 },
            ],
        }),
        /too small/,
    );
});

test('zone names: spaces tidied, at most 80 characters, "A  B" is the same name as "A B"', async () => {
    const city = `${tag} CityG`;
    const { zone } = await addZone({ name: `  ${tag}   Spaced   Out `, city, coordinates: rect(0.0, 0.0, 0.1, 0.1, 6) });
    assert.equal(zone.name, `${tag} Spaced Out`);
    await assert.rejects(
        () => addZone({ name: `${tag} spaced  out`, city, coordinates: rect(0.2, 0.0, 0.3, 0.1, 6) }),
        /already has a zone called/,
    );
    await assert.rejects(
        () => addZone({ name: 'x'.repeat(81), city, coordinates: rect(0.2, 0.0, 0.3, 0.1, 6) }),
        /too long/,
    );
    await assert.rejects(() => updateZone(zone.id, { name: 'y'.repeat(81) }), /too long/);
});

test('two admins saving overlapping zones at the same moment: only one is saved', async () => {
    const city = `${tag} CityG`;
    const results = await Promise.allSettled([
        addZone({ name: `${tag} Race One`, city, coordinates: rect(0.4, 0.0, 0.6, 0.2, 6) }),
        addZone({ name: `${tag} Race Two`, city, coordinates: rect(0.5, 0.1, 0.7, 0.3, 6) }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(results.find((r) => r.status === 'rejected').reason.message, /can't overlap/);

    const named = await Promise.allSettled([
        addZone({ name: `${tag} Same Time`, city, coordinates: rect(0.8, 0.0, 0.85, 0.05, 6) }),
        addZone({ name: `${tag} same time`, city, coordinates: rect(0.8, 0.5, 0.85, 0.55, 6) }),
    ]);
    assert.equal(named.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(named.find((r) => r.status === 'rejected').reason.message, /already has a zone called/);
});

test('a restaurant with no zone joins the zone drawn around it; a redraw names restaurants left outside', async () => {
    const city = `${tag} CityH`;
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Zoneless`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            latitude: lat0 + 0.1, longitude: lng0 + 7.1,
        },
    });
    restaurants.push(r.id);
    const { zone } = await addZone({ name: `${tag} Around`, city, coordinates: rect(0.0, 0.0, 0.2, 0.2, 7) });
    assert.equal((await prisma.foodRestaurant.findUnique({ where: { id: r.id } })).zoneId, zone.id);

    // Same shape, other changes: nothing reported.
    const recoloured = await updateZone(zone.id, { color: '#2E9D58' });
    assert.deepEqual(recoloured.restaurantsOutside, []);

    // Drawn smaller, away from the restaurant: it stays in the zone, and is named.
    const shrunk = await updateZone(zone.id, { coordinates: rect(0.15, 0.15, 0.2, 0.2, 7) });
    assert.deepEqual(shrunk.restaurantsOutside.map((x) => x.id), [r.id]);
    assert.equal((await prisma.foodRestaurant.findUnique({ where: { id: r.id } })).zoneId, zone.id);
});
