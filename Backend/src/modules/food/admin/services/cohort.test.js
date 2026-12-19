import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone } from '../../../../utils/testIds.js';
import * as cohorts from './cohort.service.js';
import { getZoneDependencies } from './adminZone.service.js';
import { getRiderServiceArea, setRiderServiceArea } from './adminRiderCohort.service.js';
import { getDeliveryPartners, updateDeliveryPartnerProfile } from './adminDeliveryPartner.service.js';
import { riderZoneVerdicts, ridersOutsideZone, RIDER_BLOCK } from '../../shared/riderServiceArea.js';
import { invalidateZoneTree } from '../../shared/zoneHierarchy.js';

/**
 * Cohorts (Cohort user stories, Dec 2026): two or more zones of a city (small
 * zones included), each zone in one cohort at most, riders mapped to one cohort, and dispatch
 * offering a cohort zone's orders to that cohort's riders only.
 */
const tag = `QA TEST Cohort ${Date.now()}`;
const created = { cities: [], zones: [], riders: [], cohorts: [] };

const square = (lat, lng, d = 0.01) => [
    { latitude: lat, longitude: lng },
    { latitude: lat + d, longitude: lng },
    { latitude: lat + d, longitude: lng + d },
    { latitude: lat, longitude: lng + d },
];

let cityA;
let cityB;
let lat = 16.1;

const makeCity = async (name) => {
    const city = await prisma.foodCity.create({ data: { name: `${tag} ${name}`, nameKey: `${tag} ${name}`.toLowerCase() } });
    created.cities.push(city.id);
    return city;
};

const makeZone = async (name, city, extra = {}) => {
    lat += 0.05;
    const zone = await prisma.foodZone.create({
        data: { name: `${tag} ${name}`, cityId: city.id, city: city.name, coordinates: square(lat, 80.1), ...extra },
    });
    if (extra.parentZoneId) created.zones.unshift(zone.id);
    else created.zones.push(zone.id);
    invalidateZoneTree();
    return zone;
};

const makeRider = async (data = {}) => {
    const rider = await prisma.foodDeliveryPartner.create({
        data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved', city: cityA.name, ...data },
    });
    created.riders.push(rider.id);
    return rider;
};

const create = async (body) => {
    const { cohort } = await cohorts.createCohort({ cityId: cityA.id, ...body });
    created.cohorts.push(cohort.id);
    return cohort;
};

test.before(async () => {
    cityA = await makeCity('Markapuram');
    cityB = await makeCity('Cumbum');
});

test.after(async () => {
    await prisma.foodZoneAuditLog.deleteMany({ where: { cohortId: { in: created.cohorts } } });
    await prisma.foodZoneAuditLog.deleteMany({ where: { riderId: { in: created.riders } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: created.riders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.riders } } });
    await prisma.foodRiderCohort.deleteMany({ where: { id: { in: created.cohorts } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: created.cities } } });
});

test('a cohort needs a city, a name and two active zones of that city', async () => {
    const north = await makeZone('North', cityA);
    const east = await makeZone('East', cityA);
    const off = await makeZone('Off', cityA, { isActive: false });
    const small = await makeZone('North Small', cityA, { parentZoneId: north.id });
    const elsewhere = await makeZone('Cumbum Main', cityB);

    await assert.rejects(() => cohorts.createCohort({ name: 'X', zoneIds: [north.id, east.id] }), /Please select a city/);
    await assert.rejects(() => cohorts.createCohort({ cityId: cityA.id, name: ' ', zoneIds: [north.id, east.id] }), /Cohort name is required/);
    await assert.rejects(() => create({ name: `${tag} One`, zoneIds: [north.id] }), /minimum of two zones/);
    await assert.rejects(() => create({ name: `${tag} None`, zoneIds: [] }), /minimum of two zones/);
    await assert.rejects(() => create({ name: `${tag} Dup`, zoneIds: [north.id, north.id] }), /minimum of two zones/, 'duplicates fold');
    await assert.rejects(() => create({ name: `${tag} City`, zoneIds: [north.id, elsewhere.id] }), /not .*Markapuram/);
    await assert.rejects(() => create({ name: `${tag} Off`, zoneIds: [north.id, off.id] }), /switched off/);
    await assert.rejects(() => create({ name: `${tag} Small`, zoneIds: [north.id, small.id] }), /inside .*already picked/, 'a zone and one inside it');

    const c = await create({ name: `${tag} North-East`, zoneIds: [north.id, east.id] });
    assert.match(c.code, /^CHT\d{3,}$/);
    assert.equal(c.cityId, cityA.id);
    assert.equal(c.zoneCount, 2);
    assert.equal(c.isActive, true);

    await assert.rejects(() => create({ name: `${tag} north-east`, zoneIds: [off.id, small.id] }), /already exists/);
    // The same name is fine in another city.
    const west = await makeZone('B West', cityB);
    const { cohort: other } = await cohorts.createCohort({ cityId: cityB.id, name: `${tag} North-East`, zoneIds: [elsewhere.id, west.id] });
    created.cohorts.push(other.id);

    // A zone is in one cohort only.
    const south = await makeZone('South', cityA);
    await assert.rejects(() => create({ name: `${tag} East-South`, zoneIds: [east.id, south.id] }), /East Zone is already assigned to .*North-East/);

    const options = await cohorts.listCohortZoneOptions({ cityId: cityA.id });
    const eastOpt = options.zones.find((z) => z.id === east.id);
    assert.equal(eastOpt.selectable, false);
    assert.equal(eastOpt.cohort.id, c.id);
    const smallOpt = options.zones.find((z) => z.id === small.id);
    assert.equal(smallOpt.parentZoneId, north.id, 'small zones are offered too');
    assert.equal(smallOpt.selectable, false, 'its zone is in a cohort already');
    assert.ok(!options.zones.some((z) => z.id === elsewhere.id), "that city's zones only");

    const list = await cohorts.listCohorts({ cityId: cityA.id });
    assert.deepEqual(list.totals, { total: 1, active: 1, inactive: 0, archived: 0 });
    assert.equal((await cohorts.listCohorts({ cityId: cityA.id, search: c.code })).cohorts.length, 1);
});

test('editing: rename keeps the code, at least two zones stay, an old copy is refused', async () => {
    const a = await makeZone('Central', cityA);
    const b = await makeZone('Main', cityA);
    const extra = await makeZone('Extra', cityA);
    const c = await create({ name: `${tag} Central`, zoneIds: [a.id, b.id] });

    const renamed = await cohorts.updateCohort(c.id, { name: `${tag} Central-Main`, expectedUpdatedAt: c.updatedAt });
    assert.equal(renamed.cohort.code, c.code);
    assert.deepEqual(renamed.cohort.zoneIds.sort(), [a.id, b.id].sort());
    assert.equal(renamed.changes.renamed, true);

    await assert.rejects(
        () => cohorts.updateCohort(c.id, { name: `${tag} Stale`, expectedUpdatedAt: c.updatedAt }),
        /Someone else saved this cohort/,
    );
    await assert.rejects(() => cohorts.updateCohort(c.id, { zoneIds: [a.id] }), /minimum of two zones/);
    await assert.rejects(() => cohorts.updateCohort(c.id, { zoneIds: [] }), /minimum of two zones/);

    const added = await cohorts.updateCohort(c.id, { zoneIds: [a.id, b.id, extra.id] });
    assert.equal(added.cohort.zoneCount, 3);
    assert.equal(added.changes.zonesAdded, 1);
    const removed = await cohorts.updateCohort(c.id, { zoneIds: [a.id, extra.id] });
    assert.equal(removed.changes.zonesRemoved, 1);
    // The removed zone is free again.
    const freed = (await cohorts.listCohortZoneOptions({ cityId: cityA.id })).zones.find((z) => z.id === b.id);
    assert.equal(freed.selectable, true);

    const off = await cohorts.updateCohort(c.id, { isActive: false });
    assert.equal(off.cohort.isActive, false);
    assert.equal(off.changes.deactivated, true);

    const { history } = await cohorts.getCohort(c.id);
    const actions = history.map((h) => h.action);
    for (const a2 of ['cohort_created', 'cohort_renamed', 'cohort_zones_changed', 'cohort_deactivated']) {
        assert.ok(actions.includes(a2), `${a2} logged`);
    }
});

test('a rider given one zone of a cohort serves all of its zones', async () => {
    const one = await makeZone('L One', cityA);
    const two = await makeZone('L Two', cityA);
    const small = await makeZone('L Two Small', cityA, { parentZoneId: two.id });
    const c = await create({ name: `${tag} L Cohort`, zoneIds: [one.id, two.id] });
    const shared = await makeRider({ cohortId: c.id });
    const oneOnly = await makeRider({ zoneId: one.id });
    const both = await makeRider({ zoneId: one.id, serviceZoneIds: [two.id] });
    const noZone = await makeRider({});
    const ids = [shared.id, oneOnly.id, both.id, noZone.id];
    const allowed = async (zoneId) => {
        const out = await ridersOutsideZone(zoneId, ids);
        return ids.filter((id) => !out.has(id));
    };
    assert.deepEqual(await allowed(one.id), [shared.id, oneOnly.id, both.id]);
    assert.deepEqual(await allowed(two.id), [shared.id, oneOnly.id, both.id]);
    assert.deepEqual(await allowed(small.id), [shared.id, oneOnly.id, both.id], 'small zones inside too');
    const area = await getRiderServiceArea(oneOnly.id);
    assert.deepEqual([area.cohort.id, area.zones.map((z) => z.id).sort()], [c.id, [one.id, two.id].sort()], 'and their map shows them');
    const { cohort: seen } = await cohorts.getCohort(c.id);
    assert.deepEqual([seen.riderCount, seen.zoneRiderCount], [1, 2]);
    assert.equal(seen.riders.find((r) => r.id === oneOnly.id).viaZone, one.name);
    await cohorts.updateCohort(c.id, { isActive: false });
    assert.deepEqual(await allowed(one.id), [], 'a switched-off cohort takes nobody');
});

test('dispatch: a cohort zone goes to its cohort, not other riders; other zones by the usual rules', async () => {
    const north = await makeZone('D North', cityA);
    const east = await makeZone('D East', cityA);
    const south = await makeZone('D South', cityA);
    const west = await makeZone('D West', cityA);
    const loose = await makeZone('D Loose', cityA);
    const eastSmall = await makeZone('D East Small', cityA, { parentZoneId: east.id });
    const a = await create({ name: `${tag} D Cohort A`, zoneIds: [north.id, east.id] });
    const b = await create({ name: `${tag} D Cohort B`, zoneIds: [south.id, west.id] });

    const ravi = await makeRider({ cohortId: a.id, zoneId: north.id });
    const ramesh = await makeRider({ cohortId: b.id, zoneId: south.id });
    const none = await makeRider({ zoneId: loose.id });
    const ids = [ravi.id, ramesh.id, none.id];

    // Ravi (A) can take North and East, not South or West.
    const atNorth = await riderZoneVerdicts(north.id, ids);
    assert.equal(atNorth.cohort.id, a.id);
    assert.equal(atNorth.blocked.has(ravi.id), false);
    assert.equal(atNorth.blocked.get(ramesh.id), RIDER_BLOCK.OTHER_COHORT);
    assert.equal(atNorth.blocked.get(none.id), RIDER_BLOCK.NO_COHORT);
    assert.equal((await ridersOutsideZone(east.id, ids)).has(ravi.id), false, 'any zone of the cohort');
    assert.equal((await ridersOutsideZone(west.id, ids)).has(ravi.id), true);
    assert.equal((await ridersOutsideZone(south.id, ids)).has(ramesh.id), false);

    // A zone in no cohort: riders with no cohort only. A cohort rider never
    // gets an order outside their cohort, however close (Bhopal rider in Indore).
    const atLoose = await riderZoneVerdicts(loose.id, ids);
    assert.equal(atLoose.cohort, null);
    assert.equal(atLoose.blocked.has(none.id), false);
    assert.equal(atLoose.blocked.get(ravi.id), RIDER_BLOCK.OUTSIDE_COHORT);
    assert.equal(atLoose.blocked.get(ramesh.id), RIDER_BLOCK.OUTSIDE_COHORT);
    const otherCity = await makeZone('D Other City', cityB);
    assert.equal((await riderZoneVerdicts(otherCity.id, [ravi.id])).blocked.get(ravi.id), RIDER_BLOCK.OUTSIDE_COHORT);

    // A small zone inside a cohort's zone belongs to the cohort: all its riders.
    const small = await riderZoneVerdicts(eastSmall.id, ids);
    assert.equal(small.cohort.id, a.id, 'through the zone it is inside');
    assert.equal(small.blocked.has(ravi.id), false);
    assert.equal(small.blocked.get(none.id), RIDER_BLOCK.NO_COHORT);

    // A switched-off cohort takes nobody.
    await cohorts.updateCohort(a.id, { isActive: false });
    const offed = await riderZoneVerdicts(north.id, ids);
    assert.equal(offed.blocked.get(ravi.id), RIDER_BLOCK.COHORT_INACTIVE);
    await cohorts.updateCohort(a.id, { isActive: true });

    // Zone membership changes apply to the next check.
    await cohorts.updateCohort(b.id, { zoneIds: [south.id, west.id, loose.id] });
    assert.equal((await ridersOutsideZone(loose.id, [none.id])).size, 0, 'given that zone: still theirs');
    assert.equal((await ridersOutsideZone(west.id, [none.id])).size, 0, 'and the rest of the cohort with it');
    assert.equal((await ridersOutsideZone(north.id, [none.id])).has(none.id), true, 'but not another cohort');
    assert.equal((await ridersOutsideZone(loose.id, [ramesh.id])).size, 0);
    await cohorts.updateCohort(b.id, { zoneIds: [south.id, west.id] });

    // The rider app sees its cohort and the cohort's zones.
    await prisma.foodDeliveryPartner.update({ where: { id: ravi.id }, data: { zoneId: north.id } });
    const area = await getRiderServiceArea(ravi.id);
    assert.equal(area.cohort.id, a.id);
    assert.ok(area.zones.some((z) => z.id === east.id && z.fromCohort));
});

test('riders: cohort in their city, switched on, not changed under another admin', async () => {
    const z1 = await makeZone('R One', cityA);
    const z2 = await makeZone('R Two', cityA);
    const z3 = await makeZone('R Three', cityA);
    const z4 = await makeZone('R Four', cityA);
    const b1 = await makeZone('R B One', cityB);
    const b2 = await makeZone('R B Two', cityB);
    const c1 = await create({ name: `${tag} R One`, zoneIds: [z1.id, z2.id] });
    const c2 = await create({ name: `${tag} R Two`, zoneIds: [z3.id, z4.id] });
    const { cohort: inB } = await cohorts.createCohort({ cityId: cityB.id, name: `${tag} R B`, zoneIds: [b1.id, b2.id] });
    created.cohorts.push(inB.id);
    const rider = await makeRider({ zoneId: z1.id });
    const current = { id: rider.id, cohortId: null };

    assert.deepEqual(await cohorts.resolveRiderCohort({ cohortId: c1.id }, current, { city: cityA.name }), { cohortId: c1.id });
    await assert.rejects(() => cohorts.resolveRiderCohort({ cohortId: inB.id }, current, { city: cityA.name }), /Choose a cohort in the rider's city/);
    await cohorts.updateCohort(c2.id, { isActive: false });
    await assert.rejects(() => cohorts.resolveRiderCohort({ cohortId: c2.id }, current, { city: cityA.name }), /switched off/);
    await assert.rejects(() => cohorts.resolveRiderCohort({ cohortId: 'f'.repeat(24) }, current, { city: cityA.name }), /no longer available/);
    assert.deepEqual(await cohorts.resolveRiderCohort({}, current, { city: cityA.name }), {}, 'not sent: unchanged');

    // Another admin moved them to c1 after this form opened with no cohort.
    await prisma.foodDeliveryPartner.update({ where: { id: rider.id }, data: { cohortId: c1.id } });
    await assert.rejects(
        () => cohorts.resolveRiderCohort({ cohortId: '', expectedCohortId: '' }, { id: rider.id, cohortId: c1.id }, { city: cityA.name }),
        /Someone else changed this rider's cohort/,
    );
    // A new city clears the old cohort.
    assert.deepEqual(
        await cohorts.resolveRiderCohort({}, { id: rider.id, cohortId: c1.id }, { city: cityB.name, cityChanged: true }),
        { cohortId: null },
    );
    // Their home zone must be in the cohort.
    await cohorts.assertRiderZonesInCohort(c1.id, z1.id);
    await assert.rejects(() => cohorts.assertRiderZonesInCohort(c1.id, z3.id), /not in/);
    await assert.rejects(() => setRiderServiceArea(rider.id, { zoneId: z3.id }), /not in/);
    const updated = await setRiderServiceArea(rider.id, { zoneId: z2.id });
    assert.equal(updated.rider.zoneId, z2.id);
});

test('deleting: refused with riders or orders under way, then archived and its zones freed', async () => {
    const z1 = await makeZone('X One', cityA);
    const z2 = await makeZone('X Two', cityA);
    const c = await create({ name: `${tag} To Delete`, zoneIds: [z1.id, z2.id] });
    const rider = await makeRider({ cohortId: c.id, zoneId: z1.id });

    const deps = await getZoneDependencies(z1.id);
    assert.equal(deps.cohort.id, c.id, 'a zone in a cohort cannot be deleted');

    await assert.rejects(() => cohorts.deleteCohort(c.id), /1 rider is in/);
    await prisma.foodDeliveryPartner.update({ where: { id: rider.id }, data: { cohortId: null } });

    const out = await cohorts.deleteCohort(c.id);
    assert.equal(out.zonesReleased, 2);
    const row = await prisma.foodRiderCohort.findUnique({ where: { id: c.id } });
    assert.ok(row.deletedAt, 'archived, not removed');
    await assert.rejects(() => cohorts.deleteCohort(c.id), /already deleted/);
    await assert.rejects(() => cohorts.updateCohort(c.id, { name: 'x' }), /no longer available/);

    // The zones can go into a new cohort, and the old name is free.
    await create({ name: `${tag} To Delete`, zoneIds: [z1.id, z2.id] });
    const ofZ1 = async (zoneId) => (await ridersOutsideZone(zoneId, [rider.id])).has(rider.id);
    assert.deepEqual([await ofZ1(z1.id), await ofZ1(z2.id)], [false, false], 'given one zone, serves the new cohort');
});

test('a cohort of small zones: their riders only, never split from the zone around them', async () => {
    const main = await makeZone('S Main', cityA);
    const s1 = await makeZone('S One', cityA, { parentZoneId: main.id });
    const s2 = await makeZone('S Two', cityA, { parentZoneId: main.id });
    const s3 = await makeZone('S Three', cityA, { parentZoneId: main.id });
    const other = await makeZone('S Other', cityA);
    const c = await create({ name: `${tag} S Cohort`, zoneIds: [s1.id, s2.id] });
    assert.equal(c.zoneCount, 2);

    const inC = await makeRider({ cohortId: c.id, zoneId: s1.id });
    const outside = await makeRider({ zoneId: s3.id });
    const ids = [inC.id, outside.id];

    // s2: the cohort's, though inC's own zone is s1.
    const atS2 = await riderZoneVerdicts(s2.id, ids);
    assert.equal(atS2.cohort.id, c.id);
    assert.equal(atS2.blocked.has(inC.id), false);
    assert.equal(atS2.blocked.get(outside.id), RIDER_BLOCK.NO_COHORT);
    // s3: a small zone in no cohort, its own riders as before.
    const atS3 = await riderZoneVerdicts(s3.id, ids);
    assert.equal(atS3.cohort, null);
    assert.equal(atS3.blocked.has(outside.id), false);
    assert.equal(atS3.blocked.get(inC.id), RIDER_BLOCK.OUTSIDE_COHORT);
    // The zone around them (a restaurant outside every small zone): no cohort,
    // so not for the cohort's riders either.
    const atMain = await riderZoneVerdicts(main.id, ids);
    assert.equal(atMain.cohort, null);
    assert.equal(atMain.blocked.get(inC.id), RIDER_BLOCK.OUTSIDE_COHORT);

    // The zone around s1/s2 can't go into another cohort, nor s3 with it.
    await assert.rejects(() => create({ name: `${tag} S Around`, zoneIds: [main.id, other.id] }), /inside it, which is in cohort/);
    const options = await cohorts.listCohortZoneOptions({ cityId: cityA.id });
    assert.match(options.zones.find((z) => z.id === main.id).reason, /inside it is in/);
    const d = await create({ name: `${tag} S Other`, zoneIds: [s3.id, other.id] });
    assert.equal(d.zoneCount, 2, 'another small zone of the same main zone can go elsewhere');

    // Riders of the cohort work in its zones, the zones inside them, or the zone around them.
    await cohorts.assertRiderZonesInCohort(c.id, s2.id);
    await cohorts.assertRiderZonesInCohort(c.id, main.id);
    await assert.rejects(() => cohorts.assertRiderZonesInCohort(c.id, other.id), /not in/);

    // The rider app shows the cohort's small zones as small zones.
    const area = await getRiderServiceArea(inC.id);
    const s2InArea = area.zones.find((z) => z.id === s2.id);
    assert.ok(s2InArea?.fromCohort && s2InArea.isSmallZone);
});

test('archived cohorts are listed and can be restored with zones picked again', async () => {
    const z1 = await makeZone('R One', cityA);
    const z2 = await makeZone('R Two', cityA);
    const z3 = await makeZone('R Three', cityA);
    const c = await create({ name: `${tag} Archived`, zoneIds: [z1.id, z2.id] });
    await cohorts.deleteCohort(c.id);

    // Listed only under "archived", with the zones it had.
    const live = await cohorts.listCohorts({ cityId: cityA.id });
    assert.ok(!live.cohorts.some((x) => x.id === c.id));
    assert.ok(live.totals.archived >= 1);
    const archived = await cohorts.listCohorts({ cityId: cityA.id, status: 'archived' });
    const row = archived.cohorts.find((x) => x.id === c.id);
    assert.equal(row.status, 'archived');
    assert.deepEqual([...row.formerZoneNames].sort(), [z1.name, z2.name].sort());
    // Every city at once.
    assert.ok((await cohorts.listCohorts({ status: 'archived' })).cohorts.some((x) => x.id === c.id));

    // Zones are needed again: two or more, free.
    await assert.rejects(() => cohorts.restoreCohort(c.id, { zoneIds: [z1.id] }), /minimum of two zones|two or more|at least two/i);
    const taker = await create({ name: `${tag} Taker`, zoneIds: [z1.id, z3.id] });
    await assert.rejects(() => cohorts.restoreCohort(c.id, { zoneIds: [z1.id, z2.id] }), new RegExp(taker.name));

    // Its name taken by a live cohort meanwhile: refused.
    await cohorts.updateCohort(taker.id, { name: `${tag} Archived` });
    await assert.rejects(() => cohorts.restoreCohort(c.id, { zoneIds: [z2.id, z3.id] }));
    await cohorts.deleteCohort(taker.id);

    const { cohort } = await cohorts.restoreCohort(c.id, { zoneIds: [z1.id, z2.id] });
    assert.equal(cohort.isActive, true);
    assert.equal(cohort.code, c.code, 'same cohort, same code');
    assert.deepEqual([...cohort.zoneIds].sort(), [z1.id, z2.id].sort());
    assert.ok((await cohorts.listCohorts({ cityId: cityA.id })).cohorts.some((x) => x.id === c.id));
    await assert.rejects(() => cohorts.restoreCohort(c.id, { zoneIds: [z1.id, z2.id] }), /not archived/);
    const log = await prisma.foodZoneAuditLog.findFirst({ where: { cohortId: c.id, action: 'cohort_restored' } });
    assert.ok(log);
});

test('a rider has a cohort or a zone, not both: setting one clears the other', async () => {
    const z1 = await makeZone('E One', cityA);
    const z2 = await makeZone('E Two', cityA);
    const z3 = await makeZone('E Three', cityA);
    const c = await create({ name: `${tag} Either`, zoneIds: [z1.id, z2.id] });
    const rider = await makeRider({ zoneId: z3.id });

    const inCohort = await updateDeliveryPartnerProfile(rider.id, { cohortId: c.id });
    assert.equal(inCohort.cohortId, c.id);
    assert.equal(inCohort.zoneId, null, 'the zone goes when a cohort is given');
    assert.deepEqual(inCohort.serviceZoneIds, []);

    const inZone = await updateDeliveryPartnerProfile(rider.id, { zoneId: z3.id, cohortId: '' });
    assert.equal(inZone.zoneId, z3.id);
    assert.equal(inZone.cohortId, null, 'the cohort goes when a zone is given');

    await assert.rejects(
        () => updateDeliveryPartnerProfile(rider.id, { zoneId: z3.id, cohortId: c.id }),
        /either a cohort or a zone/,
    );
    // Each move told the rider's app; the list names the cohort and its zones.
    const told = () => prisma.foodNotification.findMany({
        where: { ownerId: rider.id, title: 'Your delivery area changed' }, orderBy: { createdAt: 'asc' }, select: { message: true },
    });
    // Notifications are saved in the background.
    for (let i = 0; i < 50 && (await told()).length < 2; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual((await told()).map((n) => n.message).sort(), [
        `You now get orders from ${z1.name}, ${z2.name}.`, `You now get orders from ${z3.name}.`,
    ].sort());
    const mate = await makeRider({ cohortId: c.id });
    const row = (await getDeliveryPartners({ search: mate.phone })).deliveryPartners.find((r) => r.id === mate.id);
    assert.deepEqual([row.zone, row.cohortName, row.cohortZones], [c.name, c.name, [z1.name, z2.name]]);

    // An edit of something else leaves the assignment alone.
    const renamed = await updateDeliveryPartnerProfile(rider.id, { name: 'Still zoned' });
    assert.equal(renamed.zoneId, z3.id);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await told()).length, 2, 'and is not announced');
});
