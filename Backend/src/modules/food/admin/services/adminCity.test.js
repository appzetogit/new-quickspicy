import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniqueTag } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';
import { createCity, deleteCity, getCity, listCities, updateCity } from './adminCity.service.js';
import { createZone } from './adminZone.service.js';

/**
 * City Master: a city has many zones. Counts leave out deleted zones, a
 * switched-off city takes no new zones, and a city is only deleted when
 * nothing refers to it.
 */
let tag;
const created = { cities: [], zones: [] };

test.before(() => {
    tag = uniqueTag('City');
});

test.after(async () => {
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.foodCity.deleteMany({ where: { id: { in: created.cities } } });
});

const zoneIn = async (city, n, extra = {}) => {
    const result = await createZone({ name: `${tag} Zone ${n}`, cityId: city.id, coordinates: testPatch(-10 - n).ring, ...extra });
    assert.ok(result.zone, result.error);
    created.zones.push(result.zone.id);
    return result.zone;
};

test('a city holds many zones; counts skip deleted ones', async () => {
    const { city } = await createCity({ name: `${tag} Markapuram`, state: 'Andhra Pradesh' });
    created.cities.push(city.id);
    await assert.rejects(() => createCity({ name: ` ${tag.toLowerCase()}  markapuram ` }), /already exists/);

    const a = await zoneIn(city, 1);
    const b = await zoneIn(city, 2);
    await zoneIn(city, 3);
    await prisma.foodZone.update({ where: { id: b.id }, data: { isActive: false } });
    await prisma.foodZone.update({ where: { id: a.id }, data: { deletedAt: new Date(), isActive: false } });

    const { cities } = await listCities({ q: `${tag} Markapuram` });
    const row = cities.find((c) => c.id === city.id);
    assert.equal(row.zoneCount, 2, 'the deleted zone is not counted');
    assert.equal(row.activeZoneCount, 1);

    const { city: detail } = await getCity(city.id);
    assert.deepEqual(detail.zones.map((z) => z.id).sort(), created.zones.slice(1).sort());
    assert.ok(Array.isArray(detail.zones[0].coordinates), 'shapes for the city map');

    // Renaming the city moves its zones' city name too.
    await updateCity(city.id, { name: `${tag} Markapur` });
    const zone = await prisma.foodZone.findUnique({ where: { id: b.id } });
    assert.equal(zone.city, `${tag} Markapur`);
});

test('a switched-off city takes no new zones', async () => {
    const { city } = await createCity({ name: `${tag} Off City` });
    created.cities.push(city.id);
    await updateCity(city.id, { isActive: false });
    await assert.rejects(() => zoneIn(city, 9), /switched off/);
});

test('a city is deleted only when nothing refers to it', async () => {
    const { city } = await createCity({ name: `${tag} Gone` });
    created.cities.push(city.id);
    const z = await zoneIn(city, 5);
    await assert.rejects(() => deleteCity(city.id), /still has 1 zone/);
    // Only a deleted zone left: past orders may point at it, so switch off instead.
    await prisma.foodZone.update({ where: { id: z.id }, data: { deletedAt: new Date(), isActive: false } });
    await assert.rejects(() => deleteCity(city.id), /Switch the city off/);

    const { city: empty } = await createCity({ name: `${tag} Empty` });
    await deleteCity(empty.id);
    assert.equal(await prisma.foodCity.findUnique({ where: { id: empty.id } }), null);
});
