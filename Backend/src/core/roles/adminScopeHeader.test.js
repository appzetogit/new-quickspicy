import test from 'node:test';
import assert from 'node:assert/strict';

import { zoneViewHeader } from './adminScope.service.js';

test('the header zone narrows page reads only, never saves', () => {
    const zone = 'a'.repeat(24);
    assert.equal(zoneViewHeader('GET', '/delivery-partners', zone), zone);
    assert.equal(zoneViewHeader('get', '/orders', `city:${zone}`), `city:${zone}`);
    // Add Deliveryman in another city than the one picked: its zone lookup must see every zone.
    assert.equal(zoneViewHeader('POST', '/delivery-partners', zone), null);
    assert.equal(zoneViewHeader('PATCH', '/delivery/abc/profile', zone), null);
    assert.equal(zoneViewHeader('DELETE', '/restaurants/abc', zone), null);
    // The pickers' own lists are never narrowed.
    assert.equal(zoneViewHeader('GET', '/zones', zone), null);
    assert.equal(zoneViewHeader('GET', '/cities', zone), null);
    assert.equal(zoneViewHeader('GET', '/cohorts/zones', zone), null);
    assert.equal(zoneViewHeader('GET', '/zonesx', zone), zone, 'whole path segments only');
    assert.equal(zoneViewHeader('GET', '/orders', undefined), null);
});
