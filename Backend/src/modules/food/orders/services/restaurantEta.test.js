import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiveEta } from './order.helpers.js';

// The restaurant list passes the restaurant's own lat/lng as the pickup point;
// with only an id the rider's leg could not be measured and the trip estimate
// was shown as "Rider arriving in ~1 mins".
test('rider 1.5 km away: live ETA to the restaurant, not the trip estimate', () => {
    const order = { orderStatus: 'confirmed', lastRiderLocation: { coordinates: [75.8843889, 22.7282498] }, tripDurationMins: 1 };
    assert.equal(buildLiveEta({ ...order, restaurantId: 'abc' }).source, 'estimate');
    const eta = buildLiveEta({ ...order, restaurantId: { latitude: 22.7206293, longitude: 75.8728467 } });
    assert.equal(eta.source, 'live');
    assert.equal(eta.target, 'restaurant');
    assert.ok(eta.minutes >= 5 && eta.distanceKm > 1.5);
});
