import test from 'node:test';
import assert from 'node:assert/strict';

import app from '../../../../app.js';
import { prisma } from '../../../../config/prisma.js';
import { signAccessToken } from '../../../../core/auth/token.util.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { invalidateZoneTree } from '../../shared/zoneHierarchy.js';
import { riderZoneVerdicts } from '../../shared/riderServiceArea.js';
import * as cohorts from './cohort.service.js';
import { createZone, createZonesBulk, deleteZone, updateZone } from './adminZone.service.js';
import { createCity, deleteCity, updateCity } from './adminCity.service.js';
import { setRiderServiceArea } from './adminRiderCohort.service.js';
import { updateDeliveryPartnerProfile } from './adminDeliveryPartner.service.js';

/**
 * What must be refused for zones and cohorts: bad input, things that are gone
 * or switched off, other cities, missing permission and two admins at once.
 */
const tag = uniqueTag('ZNeg');
const NOBODY = 'f'.repeat(24);
const made = { cities: [], riders: [], admins: [], restaurants: [], orders: [], users: [] };
let seq = 0;
let cityA;
let cityB;
let server;
let base;

// Own strip of sea, far from testPatch(); each square is clear of the others.
const ring = (d = 0.01) => {
    seq += 1;
    const lat = -60 + seq * 0.05;
    return [[lat, -150], [lat + d, -150], [lat + d, -150 + d], [lat, -150 + d]]
        .map(([latitude, longitude]) => ({ latitude, longitude }));
};
const makeCity = async (name) => {
    const c = await prisma.foodCity.create({ data: { name: `${tag} ${name}`, nameKey: `${tag} ${name}`.toLowerCase() } });
    made.cities.push(c.id);
    return c;
};
const makeZone = async (name, city = cityA, extra = {}) => {
    const z = await prisma.foodZone.create({
        data: { name: `${tag} ${name}`, zoneName: `${tag} ${name}`, cityId: city.id, city: city.name, coordinates: ring(), ...extra },
    });
    invalidateZoneTree();
    return z;
};
const pair = async (name, city = cityA) => [await makeZone(`${name} 1`, city), await makeZone(`${name} 2`, city)];
const ids = (zones) => zones.map((z) => z.id);
const makeCohort = async (name, zones, city = cityA) =>
    (await cohorts.createCohort({ cityId: city.id, name: `${tag} ${name}`, zoneIds: ids(zones) })).cohort;
const makeRider = async (data = {}) => {
    const r = await prisma.foodDeliveryPartner.create({
        data: { name: `${tag} Rider`, phone: uniquePhone('8'), status: 'approved', city: cityA.name, ...data },
    });
    made.riders.push(r.id);
    return r;
};
const makeOrder = async (zoneId, data = {}) => {
    if (!made.users.length) made.users.push((await prisma.foodUser.create({ data: { name: tag, phone: uniquePhone('5') } })).id);
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} K${made.orders.length}`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId },
    });
    made.restaurants.push(r.id);
    const o = await prisma.foodOrder.create({
        data: {
            userId: made.users[0], restaurantId: r.id, zoneId, orderStatus: 'preparing', paymentMethod: 'cash',
            addrStreet: '1 St', addrCity: 'C', addrState: 'AP', subtotal: 100, total: 100, ...data,
        },
    });
    made.orders.push(o.id);
    return o;
};
/** Refused with a message an admin can read, not a crash or a database error. */
const refused = (fn, message) => assert.rejects(fn, (err) => {
    const status = err.statusCode || err.status;
    assert.ok(status >= 400 && status < 500, `a clean refusal, not: ${err.name} ${String(err.message).slice(-300)}`);
    if (message) assert.match(err.message, message);
    return true;
});
const makeAdmin = async (data = {}) => {
    const a = await prisma.foodAdmin.create({ data: { email: `${uniqueTag('zneg')}@example.test`.toLowerCase().replace(/\s/g, ''), password: 'x', name: tag, ...data } });
    made.admins.push(a.id);
    return signAccessToken({ userId: a.id, role: 'ADMIN', adminType: a.adminType });
};
const call = async (token, method, path, body) => {
    const res = await fetch(`${base}/api/v1/food/admin${path}`, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, message: json?.message || '', data: json?.data };
};

test.before(async () => {
    cityA = await makeCity('A');
    cityB = await makeCity('B');
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    server?.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await prisma.foodOrder.deleteMany({ where: { id: { in: made.orders } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: made.restaurants } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: made.users } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: made.riders } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: made.riders } } });
    const inCities = { where: { cityId: { in: made.cities } }, select: { id: true } };
    const cohortIds = (await prisma.foodRiderCohort.findMany(inCities)).map((c) => c.id);
    const zoneIds = (await prisma.foodZone.findMany(inCities)).map((z) => z.id);
    await prisma.foodZoneAuditLog.deleteMany({
        where: { OR: [{ cohortId: { in: cohortIds } }, { zoneId: { in: zoneIds } }, { riderId: { in: made.riders } }] },
    });
    await prisma.foodRiderCohort.deleteMany({ where: { id: { in: cohortIds } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: zoneIds } } });
    await prisma.foodAdminCity.deleteMany({ where: { adminId: { in: made.admins } } });
    await prisma.foodAdmin.deleteMany({ where: { id: { in: made.admins } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: made.cities } } });
    await prisma.$disconnect();
});

// ----- cohort: input -------------------------------------------------------------

test('cohort 01: bad, unknown or switched-off city', async () => {
    const z = ids(await pair('c01'));
    const body = { name: `${tag} c01`, zoneIds: z };
    await refused(() => cohorts.createCohort({ ...body, cityId: 'abc' }), /valid city/);
    await refused(() => cohorts.createCohort({ ...body, cityId: NOBODY }), /valid city/);
    const off = await makeCity('Off city');
    const offZones = await pair('c01 off', off);
    await updateCity(off.id, { isActive: false });
    await refused(() => cohorts.createCohort({ ...body, cityId: off.id, zoneIds: ids(offZones) }), /switched off/);
});

test('cohort 02: name blank, missing, too long, or same with other case and spaces', async () => {
    const z = ids(await pair('c02'));
    for (const name of [undefined, null, '', '   ']) await refused(() => cohorts.createCohort({ cityId: cityA.id, zoneIds: z, name }), /name is required/);
    await refused(() => cohorts.createCohort({ cityId: cityA.id, zoneIds: z, name: 'x'.repeat(81) }), /too long/);
    await makeCohort('c02 Same', await pair('c02b'));
    await refused(() => cohorts.createCohort({ cityId: cityA.id, zoneIds: z, name: `  ${tag}   C02   sAME ` }), /already exists/);
});

test('cohort 03: zone list that is not a list, has bad, unknown or repeated ids, or too many', async () => {
    const [a] = await pair('c03');
    const make = (zoneIds) => () => cohorts.createCohort({ cityId: cityA.id, name: `${tag} c03`, zoneIds });
    for (const bad of ['a,b', 5, { a: 1 }]) await refused(make(bad), /must be a list/);
    for (const none of [undefined, null, [], [null, ''], [a.id, a.id, ` ${a.id} `]]) await refused(make(none), /minimum of two/);
    await refused(make([a.id, 'not-an-id']), /valid zone/);
    await refused(make([a.id, NOBODY]), /valid zone/);
    await refused(make([a.id, { id: 1 }]), /valid zone/);
    await refused(make(Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(24, '0'))), /at most 100/);
    assert.equal(await prisma.foodRiderCohort.count({ where: { name: `${tag} c03` } }), 0, 'nothing half saved');
});

test('cohort 04: a deleted zone cannot be added, on create or edit', async () => {
    const [a, b] = await pair('c04');
    const gone = await makeZone('c04 gone', cityA, { deletedAt: new Date(), isActive: false });
    await refused(() => makeCohort('c04', [a, gone]), /no longer exists/);
    const c = await makeCohort('c04 ok', [a, b]);
    await refused(() => cohorts.updateCohort(c.id, { zoneIds: [a.id, b.id, gone.id] }), /no longer exists/);
});

test("cohort 05: edit cannot add another city's, a switched-off or another cohort's zone, and changes nothing", async () => {
    const own = await pair('c05');
    const taken = await pair('c05 taken');
    const off = await makeZone('c05 off', cityA, { isActive: false });
    const far = await makeZone('c05 far', cityB);
    const c = await makeCohort('c05', own);
    await makeCohort('c05 other', taken);
    for (const [z, why] of [[off, /switched off/], [far, /must all be in its city/], [taken[0], /already assigned/]]) {
        await refused(() => cohorts.updateCohort(c.id, { name: `${tag} c05 new`, zoneIds: [...ids(own), z.id] }), why);
    }
    const { cohort } = await cohorts.getCohort(c.id);
    assert.equal(cohort.name, c.name);
    assert.deepEqual([...cohort.zoneIds].sort(), ids(own).sort());
});

test('cohort 06: rename to a taken or blank name, and a bad version date', async () => {
    const c = await makeCohort('c06', await pair('c06'));
    const d = await makeCohort('c06 d', await pair('c06 d'));
    await refused(() => cohorts.updateCohort(c.id, { name: d.name.toUpperCase() }), /already exists/);
    await refused(() => cohorts.updateCohort(c.id, { name: '  ' }), /required/);
    await refused(() => cohorts.updateCohort(c.id, { name: 'x', expectedUpdatedAt: 'yesterday' }), /expectedUpdatedAt/);
});

test('cohort 07: bad or unknown cohort id on every action', async () => {
    for (const id of ['abc', NOBODY, undefined]) {
        await refused(() => cohorts.getCohort(id), /not found/i);
        await refused(() => cohorts.updateCohort(id, { name: 'x' }), /not found/i);
        await refused(() => cohorts.deleteCohort(id), /not found/i);
        await refused(() => cohorts.restoreCohort(id, {}), /not found/i);
    }
});

test('cohort 08: restore with too few, other-city, deleted or switched-off zones, or into a switched-off city', async () => {
    const city = await makeCity('c08');
    const [a, b] = await pair('c08', city);
    const c = await makeCohort('c08', [a, b], city);
    await cohorts.deleteCohort(c.id);
    const far = await makeZone('c08 far', cityB);
    const off = await makeZone('c08 off', city, { isActive: false });
    const gone = await makeZone('c08 gone', city, { deletedAt: new Date(), isActive: false });
    await refused(() => cohorts.restoreCohort(c.id, {}), /minimum of two/);
    for (const [z, why] of [[far, /must all be in its city/], [off, /switched off/], [gone, /no longer exists/]]) {
        await refused(() => cohorts.restoreCohort(c.id, { zoneIds: [a.id, z.id] }), why);
    }
    await updateCity(city.id, { isActive: false });
    await refused(() => cohorts.restoreCohort(c.id, { zoneIds: [a.id, b.id] }), /switched off/);
});

test('cohort 09: not deleted while an order given out under it is under way; allowed once delivered', async () => {
    const [a, b] = await pair('c09');
    const c = await makeCohort('c09', [a, b]);
    const order = await makeOrder(a.id, { cohortId: c.id });
    await refused(() => cohorts.deleteCohort(c.id), /still under way/);
    await prisma.foodOrder.update({ where: { id: order.id }, data: { orderStatus: 'delivered' } });
    assert.equal((await cohorts.deleteCohort(c.id)).deleted, true);
});

// ----- two admins at once -----------------------------------------------------------

test('race 10: two cohorts asking for the same zone at once: one wins', async () => {
    const [a, b] = await pair('r10');
    const c = await makeZone('r10 3');
    const out = await Promise.allSettled([makeCohort('r10 x', [a, b]), makeCohort('r10 y', [b, c])]);
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
    await refused(() => Promise.reject(out.find((o) => o.status === 'rejected').reason));
});

test('race 11: two edits of one version, two same names, two deletes: one wins each', async () => {
    const c = await makeCohort('r11', await pair('r11'));
    const wins = (out) => out.filter((o) => o.status === 'fulfilled').length;
    const edit = (n) => cohorts.updateCohort(c.id, { name: `${tag} r11 ${n}`, expectedUpdatedAt: c.updatedAt });
    assert.equal(wins(await Promise.allSettled([edit('a'), edit('b')])), 1, 'edits');
    const p = await pair('r11 p');
    const q = await pair('r11 q');
    assert.equal(wins(await Promise.allSettled([makeCohort('r11 same', p), makeCohort('r11 SAME', q)])), 1, 'names');
    assert.equal(wins(await Promise.allSettled([cohorts.deleteCohort(c.id), cohorts.deleteCohort(c.id)])), 1, 'deletes');
});

test('race 12: a zone is never both deleted and in a cohort', async () => {
    let bad = 0;
    for (let i = 0; i < 12; i += 1) {
        const [a, b] = await pair(`r12 ${i}`);
        await Promise.allSettled([makeCohort(`r12 ${i}`, [a, b]), deleteZone(a.id)]);
        const z = await prisma.foodZone.findUnique({ where: { id: a.id }, include: { cohortMembership: true } });
        if (z.deletedAt && z.cohortMembership) bad += 1;
    }
    assert.equal(bad, 0, `${bad} of 12 tries left a deleted zone inside a cohort`);
});

test('race 13: a rider never ends up in a cohort being deleted', async () => {
    let bad = 0;
    for (let i = 0; i < 12; i += 1) {
        const c = await makeCohort(`r13 ${i}`, await pair(`r13 ${i}`));
        const r = await makeRider();
        await Promise.allSettled([updateDeliveryPartnerProfile(r.id, { cohortId: c.id }), cohorts.deleteCohort(c.id)]);
        const [rider, row] = await Promise.all([
            prisma.foodDeliveryPartner.findUnique({ where: { id: r.id } }),
            prisma.foodRiderCohort.findUnique({ where: { id: c.id } }),
        ]);
        if (rider.cohortId && row.deletedAt) bad += 1;
    }
    assert.equal(bad, 0, `${bad} of 12 tries left a rider in a deleted cohort`);
});

test('race 13b: a rider never ends up in a zone being deleted', async () => {
    let bad = 0;
    for (let i = 0; i < 12; i += 1) {
        const z = await makeZone(`r13b ${i}`);
        const r = await makeRider();
        const save = i % 2 ? setRiderServiceArea : updateDeliveryPartnerProfile;
        await Promise.allSettled([save(r.id, { zoneId: z.id }), deleteZone(z.id)]);
        const [rider, row] = await Promise.all([
            prisma.foodDeliveryPartner.findUnique({ where: { id: r.id } }),
            prisma.foodZone.findUnique({ where: { id: z.id } }),
        ]);
        if (rider.zoneId && row.deletedAt) bad += 1;
    }
    assert.equal(bad, 0, `${bad} of 12 tries left a rider in a deleted zone`);
});

// ----- zones ------------------------------------------------------------------------

test('zone 14: no name, too long, no city, unknown or switched-off city', async () => {
    const coordinates = ring();
    assert.match((await createZone({ cityId: cityA.id, coordinates })).error, /name is required/);
    await refused(() => createZone({ name: 'x'.repeat(81), cityId: cityA.id, coordinates }), /too long/);
    assert.match((await createZone({ name: `${tag} z14`, coordinates })).error, /Choose the city/);
    await refused(() => createZone({ name: `${tag} z14`, cityId: NOBODY, coordinates }), /does not exist/);
    await refused(() => createZone({ name: `${tag} z14`, city: `${tag} nowhere`, coordinates }), /No city called/);
    const off = await makeCity('z14 off');
    await updateCity(off.id, { isActive: false });
    await refused(() => createZone({ name: `${tag} z14`, cityId: off.id, coordinates }), /switched off/);
});

test('zone 15: fewer than three points, or every point the same', async () => {
    const r = ring();
    for (const coordinates of [undefined, null, 'x', [], r.slice(0, 2)]) {
        assert.match((await createZone({ name: `${tag} z15`, cityId: cityA.id, coordinates })).error, /At least 3/);
    }
    await refused(() => createZone({ name: `${tag} z15`, cityId: cityA.id, coordinates: [r[0], r[0], r[0]] }), /too small|crosses/);
});

test('zone 16: a point with no number is refused, not saved as 0,0', async () => {
    const r = ring();
    const bad = [r[0], r[1], { latitude: 'abc', longitude: undefined }, r[3]];
    const out = await createZone({ name: `${tag} z16`, cityId: cityA.id, coordinates: bad }).catch((e) => ({ error: e.message }));
    if (out.zone) await prisma.foodZone.delete({ where: { id: out.zone.id } });
    assert.ok(out.error, `saved with ${JSON.stringify(out.zone?.coordinates?.[2])}`);
});

test('zone 17: a latitude or longitude off the map is refused', async () => {
    const square = (lat, lng) => [[lat, lng], [lat + 1, lng], [lat + 1, lng + 1], [lat, lng + 1]].map(([latitude, longitude]) => ({ latitude, longitude }));
    const saved = [];
    for (const [lat, lng] of [[120, 10], [10, 250]]) {
        const out = await createZone({ name: `${tag} z17 ${lat}`, cityId: cityA.id, coordinates: square(lat, lng) }).catch((e) => ({ error: e.message }));
        if (out.zone) {
            await prisma.foodZone.delete({ where: { id: out.zone.id } });
            saved.push([lat, lng]);
        }
    }
    assert.deepEqual(saved, [], 'saved');
});

test('zone 18: editing with fewer than three points says so', async () => {
    const z = await makeZone('z18');
    const out = await updateZone(z.id, { coordinates: ring().slice(0, 2) }).catch((e) => ({ error: e.message }));
    assert.deepEqual((await prisma.foodZone.findUnique({ where: { id: z.id } })).coordinates, z.coordinates, 'old boundary kept');
    assert.ok(out?.error, 'the admin is told, not shown "saved"');
});

test('zone 19: a deleted, unknown or bad zone id', async () => {
    const z = await makeZone('z19');
    await deleteZone(z.id);
    await refused(() => updateZone(z.id, { isActive: true }), /no longer available/);
    assert.equal(await deleteZone(z.id), null, 'second delete: not found');
    for (const id of [NOBODY, 'abc']) {
        assert.equal(await updateZone(id, { name: 'x' }), null);
        assert.equal(await deleteZone(id), null);
    }
});

test('zone 20: a zone in a cohort cannot be deleted or change city', async () => {
    const [a, b] = await pair('z20');
    await makeCohort('z20', [a, b]);
    await refused(() => deleteZone(a.id), /is in cohort/);
    await refused(() => updateZone(a.id, { cityId: cityB.id }), /in cohort.*another city/);
});

test('zone 21: not deleted with an order under way or a rider serving it', async () => {
    const [a, b] = await pair('z21');
    await makeOrder(a.id);
    await refused(() => deleteZone(a.id), /still in progress/);
    await makeRider({ zoneId: b.id });
    await refused(() => deleteZone(b.id), /1 rider is assigned/);
});

test('zone 22: never drawn inside another; bulk add refuses none, too many and overlapping drafts', async () => {
    const z = await makeZone('z22');
    await refused(() => createZone({ name: `${tag} z22 in`, cityId: cityA.id, coordinates: ring(), parentZoneId: z.id }), /can't be drawn inside/);
    await refused(() => createZonesBulk({ cityId: cityA.id, zones: [] }), /at least one/);
    const same = ring();
    const draft = (n) => ({ name: `${tag} z22 ${n}`, coordinates: same });
    await refused(() => createZonesBulk({ cityId: cityA.id, zones: Array.from({ length: 51 }, (_, i) => draft(i)) }), /At most 50/);
    await createZonesBulk({ cityId: cityA.id, zones: [draft('a'), draft('b')] }).catch(() => null);
    assert.ok(await prisma.foodZone.count({ where: { name: { in: [`${tag} z22 a`, `${tag} z22 b`] } } }) < 2, 'never both');
});

test('city 23: duplicate or blank name, delete with zones, bad id', async () => {
    await refused(() => createCity({ name: '  ' }), /required/);
    await refused(() => createCity({ name: ` ${cityA.name.toUpperCase()} ` }), /already exists/);
    await refused(() => deleteCity(cityA.id), /still has/);
    await refused(() => updateCity('abc', { name: 'x' }), /not found/i);
    await refused(() => deleteCity(NOBODY), /not found/i);
});

// ----- riders ------------------------------------------------------------------------

test('rider 24: bad, unknown, deleted, switched-off or other-city cohort', async () => {
    const r = await makeRider();
    const del = await makeCohort('r24 del', await pair('r24 del'));
    await cohorts.deleteCohort(del.id);
    const off = await makeCohort('r24 off', await pair('r24 off'));
    await cohorts.updateCohort(off.id, { isActive: false });
    const far = await makeCohort('r24 far', await pair('r24 far', cityB), cityB);
    for (const [cohortId, why] of [['abc', /valid cohort/], [NOBODY, /no longer available/], [del.id, /no longer available/], [off.id, /switched off/], [far.id, /rider's city/]]) {
        await refused(() => updateDeliveryPartnerProfile(r.id, { cohortId }), why);
    }
    assert.equal((await prisma.foodDeliveryPartner.findUnique({ where: { id: r.id } })).cohortId, null);
});

test('rider 25: bad, unknown, deleted, switched-off, other-city zone, or two main zones', async () => {
    const r = await makeRider();
    const [a, b] = await pair('r25');
    const off = await makeZone('r25 off', cityA, { isActive: false });
    const gone = await makeZone('r25 gone', cityA, { isActive: false, deletedAt: new Date() });
    const far = await makeZone('r25 far', cityB);
    for (const [zoneId, why] of [['abc', /valid zone/], [NOBODY, /valid zone/], [off.id, /switched off/], [gone.id, /no longer exists/], [far.id, /rider's city/]]) {
        await refused(() => updateDeliveryPartnerProfile(r.id, { zoneId }), why);
        await refused(() => setRiderServiceArea(r.id, { zoneId }), why);
    }
    await refused(() => setRiderServiceArea(r.id, { zoneId: a.id, serviceZoneIds: [b.id] }), /one main zone/);
    await refused(() => setRiderServiceArea(r.id, { serviceZoneIds: 7 }), /must be a list/);
    await refused(() => setRiderServiceArea(r.id, {}), /Nothing to change/);
});

test('rider 26: no zone or cohort change while carrying an order', async () => {
    const [a, b] = await pair('r26');
    const c = await makeCohort('r26', await pair('r26 c'));
    const r = await makeRider({ zoneId: a.id });
    const o = await makeOrder(a.id, { dispatchStatus: 'accepted', dispatchDeliveryPartnerId: r.id });
    await refused(() => updateDeliveryPartnerProfile(r.id, { zoneId: b.id }), /order in progress/);
    await refused(() => updateDeliveryPartnerProfile(r.id, { zoneId: '' }), /order in progress/);
    await refused(() => updateDeliveryPartnerProfile(r.id, { cohortId: c.id }), /order in progress/);
    await prisma.foodOrder.update({ where: { id: o.id }, data: { orderStatus: 'delivered' } });
    assert.equal((await updateDeliveryPartnerProfile(r.id, { cohortId: c.id })).cohortId, c.id);
});

test('rider 27: a deleted rider cannot be given a zone or cohort', async () => {
    const [a, b] = await pair('r27');
    const c = await makeCohort('r27', [a, b]);
    const r = await makeRider({ deletedAt: new Date() });
    await refused(() => setRiderServiceArea(r.id, { zoneId: a.id }), /not found/i);
    await refused(() => updateDeliveryPartnerProfile(r.id, { cohortId: c.id }), /account is deleted/);
    await refused(() => updateDeliveryPartnerProfile(r.id, { zoneId: a.id }), /account is deleted/);
});

test('rider 28: no orders from a switched-off zone, nor from the rest of a deleted cohort', async () => {
    const [a, b] = await pair('r28');
    const c = await makeCohort('r28', [a, b]);
    const r = await makeRider({ zoneId: a.id });
    await updateZone(b.id, { isActive: false });
    assert.equal((await riderZoneVerdicts(b.id, [r.id])).blocked.size, 1, 'zone off inside an active cohort');
    await updateZone(b.id, { isActive: true });
    assert.equal((await riderZoneVerdicts(b.id, [r.id])).blocked.size, 0);
    await cohorts.deleteCohort(c.id);
    assert.equal((await riderZoneVerdicts(b.id, [r.id])).blocked.size, 1, 'cohort gone: own zone only');
    assert.equal((await riderZoneVerdicts(a.id, [r.id])).blocked.size, 0);
});

// ----- through the API -------------------------------------------------------------------

test('api 29: no login, a customer login, and admins without the permission', async () => {
    const c = await makeCohort('a29', await pair('a29'));
    const cities = { create: { cityId: cityA.id } };
    const none = await makeAdmin({ adminType: 'sub_admin', permissions: {}, cities });
    const reader = await makeAdmin({ adminType: 'sub_admin', permissions: { system_settings: ['view'] }, cities });
    const customer = signAccessToken({ userId: NOBODY, role: 'USER' });
    const writes = [['POST', '/cohorts', {}], ['PATCH', `/cohorts/${c.id}`, { name: 'x' }], ['DELETE', `/cohorts/${c.id}`], ['POST', '/zones', {}], ['DELETE', `/zones/${c.zoneIds[0]}`]];
    for (const [m, p, b] of writes) {
        assert.equal((await call(null, m, p, b)).status, 401, `${m} ${p} no login`);
        assert.ok([401, 403].includes((await call(customer, m, p, b)).status), `${m} ${p} customer`);
        assert.equal((await call(none, m, p, b)).status, 403, `${m} ${p} no permission`);
        assert.equal((await call(reader, m, p, b)).status, 403, `${m} ${p} view only`);
    }
    assert.equal((await call(none, 'GET', '/cohorts')).status, 403);
    assert.equal((await call(reader, 'GET', `/cohorts/${c.id}`)).status, 200);
});

test("api 30: a sub-admin of city B cannot see or change city A's cohorts and zones", async () => {
    const zones = await pair('a30');
    const c = await makeCohort('a30', zones);
    const free = await pair('a30 free');
    const all = ['view', 'create', 'edit', 'delete'];
    const token = await makeAdmin({ adminType: 'sub_admin', permissions: { system_settings: all, delivery_management: all }, cities: { create: { cityId: cityB.id } } });
    const own = await call(token, 'GET', '/cohorts');
    assert.equal(own.status, 200);
    assert.ok(!own.data.cohorts.some((x) => x.id === c.id), 'not listed');
    const tries = [
        ['GET', `/cohorts/${c.id}`], ['PATCH', `/cohorts/${c.id}`, { name: `${tag} hacked` }], ['DELETE', `/cohorts/${c.id}`],
        ['POST', '/cohorts', { cityId: cityA.id, name: `${tag} a30 x`, zoneIds: ids(free) }],
        ['PATCH', `/zones/${free[0].id}`, { name: `${tag} hacked` }], ['DELETE', `/zones/${free[0].id}`],
        ['POST', '/zones', { cityId: cityA.id, name: `${tag} a30 z`, coordinates: ring() }],
    ];
    const wrong = [];
    for (const [m, p, b] of tries) {
        const r = await call(token, m, p, b);
        if (!(r.status >= 400 && r.status < 500)) wrong.push(`${m} ${p} gave ${r.status} ${r.message}`);
    }
    const now = await prisma.foodRiderCohort.findUnique({ where: { id: c.id } });
    assert.deepEqual([now.name, now.deletedAt], [c.name, null]);
    assert.equal((await prisma.foodZone.findUnique({ where: { id: free[0].id } })).name, free[0].name);
    assert.deepEqual(wrong, []);
});

test('api 31: refusals come back as 4xx with a readable message, never a 500', async () => {
    const token = await makeAdmin();
    const [a, b] = await pair('a31');
    const c = await makeCohort('a31', [a, b]);
    const tries = [
        ['GET', '/cohorts/abc'], ['GET', `/cohorts/${NOBODY}`], ['GET', '/cohorts?cityId=abc'], ['GET', '/cohorts/zones'],
        ['POST', '/cohorts', {}], ['POST', '/cohorts', []], ['POST', '/cohorts', { cityId: { $ne: 1 }, name: { a: 1 }, zoneIds: [[a.id], [b.id]] }],
        ['PATCH', `/cohorts/${c.id}`, { zoneIds: [a.id] }], ['PATCH', `/cohorts/${c.id}`, { zoneIds: null }],
        ['PATCH', `/cohorts/${c.id}`, { name: 'x', expectedUpdatedAt: '2020-01-01T00:00:00Z' }],
        ['POST', `/cohorts/${c.id}/restore`, { zoneIds: [a.id, b.id] }],
        ['POST', '/zones', {}], ['POST', '/zones', { name: 'x', cityId: 'abc', coordinates: ring() }],
        ['PATCH', '/zones/abc', { name: 'x' }], ['DELETE', `/zones/${a.id}`], ['DELETE', `/zones/${NOBODY}`],
        ['PATCH', `/delivery/${NOBODY}/service-area`, { zoneId: a.id }],
        ['POST', '/cohorts', '{bad json'],
    ];
    const wrong = [];
    for (const [m, p, body] of tries) {
        const r = await call(token, m, p, body);
        if (!(r.status >= 400 && r.status < 500) || !r.message) wrong.push(`${m} ${p} ${JSON.stringify(body)?.slice(0, 80)} -> ${r.status} ${r.message.slice(0, 120)}`);
    }
    assert.deepEqual(wrong, []);
});

test('api 32: script and database text in a name or search never breaks anything', async () => {
    const token = await makeAdmin();
    const zones = await pair('a32');
    const r = await call(token, 'POST', '/cohorts', { cityId: cityA.id, name: "<script>alert(1)</script>'; DROP TABLE x;--", zoneIds: ids(zones) });
    assert.ok(r.status < 500, r.message);
    assert.equal((await call(token, 'GET', `/cohorts?cityId=${cityA.id}&search=${encodeURIComponent("%' OR 1=1 --")}`)).status, 200);
});
