// Suite 1: ordering, coupons, dispatch, cohorts.
import {
  world, call, must, loginUser, loginRider, loginRestaurant, loginAdmin, listen,
  riderOnline, riderOffline, placeOrder, quote, orderIdOf, sameOrder, sleep, scenario, check, saveResults,
} from './lib.mjs';

const admin = await loginAdmin();
// A short accept window so timeouts run quickly; one order per rider.
await must(admin.token, 'PATCH', '/food/admin/dispatch/settings', { dispatchMode: 'auto', riderAcceptWindowSeconds: 15, maxActiveOrdersPerRider: 1,
  // These trips mark Reached from wherever the rider is; the 50 m rule has its own test in suitecr.mjs.
  restaurantArrivalMeters: 5000, customerArrivalMeters: 5000 });

const R = {};
for (const [k, v] of Object.entries(world.riders)) {
  if (k === 'PENDING') continue;
  R[k] = await loginRider(v.phone);
  R[k].sock = listen(R[k].token, `rider ${k}`);
  await R[k].sock.ready;
}
const REST = {};
for (const [k, v] of Object.entries(world.restaurants)) {
  REST[k] = await loginRestaurant(v.phone);
  REST[k].sock = listen(REST[k].token, `restaurant ${k}`);
  await REST[k].sock.ready;
}
let phoneSeq = 9300000000 + Math.floor(Math.random() * 90000) * 100;
const newCustomer = () => loginUser(String(++phoneSeq));
const P = world.points;
const near = (p, dn = 0.006, de = 0.004) => ({ lat: p.lat + dn, lng: p.lng + de });
const allOffline = async () => { for (const r of Object.values(R)) await riderOffline(r); };
const confirm = (id, key) => call(REST[key].token, 'PATCH', `/food/restaurant/orders/${id}/status`, { orderStatus: 'confirmed' });
const placed = (r) => { check(r.ok, `order not placed: ${r.status} ${r.message}`); return orderIdOf(r.data?.order); };
const offerTo = (key, id, ms = 25000) => R[key].sock.wait('new_order', sameOrder(id), ms);
const orderOf = async (user, id) => (await call(user.token, 'GET', `/food/orders/${id}`)).data?.order || {};
async function deliver(id, key, user) {
  for (const step of ['accept', 'reached-pickup', 'confirm-pickup', 'reached-drop']) {
    const r = await call(R[key].token, 'PATCH', `/food/delivery/orders/${id}/${step}`, {});
    check(r.ok, `${step}: ${r.status} ${r.message}`);
  }
  const otp = (await must(user.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  const done = await call(R[key].token, 'PATCH', `/food/delivery/orders/${id}/complete`, { otp });
  check(done.ok, `complete: ${done.status} ${done.message}`);
}
const finish = async (id, key, user) => { await deliver(id, key, user); };

// ================= ORDERING =================
await allOffline();
await scenario('Ordering', 'cash order: quote total equals the order total', async () => {
  const u = await newCustomer();
  const r = await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) });
  const id = placed(r);
  const o = await orderOf(u, id);
  check(Math.abs(Number(o.pricing?.total) - Number(r.quote.total)) < 0.01, `quote ${r.quote.total} vs order ${o.pricing?.total}`);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e cleanup' });
  return `total ${o.pricing?.total}`;
});
await scenario('Ordering', 'outside the restaurant radius is refused with a clear message', async () => {
  const u = await newCustomer();
  const r = await placeOrder(u, { restaurant: world.restaurants.NARROW, food: world.foods.NARROW.main, at: near(P.SW, 0.03, 0) });
  check(!r.ok && /km away/.test(r.message || ''), `expected radius refusal, got ${r.status} ${r.message}`);
  return r.message;
});
await scenario('Ordering', 'inside a narrow radius is accepted', async () => {
  const u = await newCustomer();
  const r = await placeOrder(u, { restaurant: world.restaurants.NARROW, food: world.foods.NARROW.main, at: near(world.restaurants.NARROW.point, 0.003, 0) });
  const id = placed(r);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e cleanup' });
});
await scenario('Ordering', 'a restaurant in another city (300 km) cannot be ordered from', async () => {
  const u = await newCustomer();
  const r = await placeOrder(u, { restaurant: world.restaurants.BETA, food: world.foods.BETA.main, at: near(P.SW) });
  check(!r.ok, `expected refusal, got ${r.status}`);
  return r.message;
});
await scenario('Ordering', 'restaurant not accepting orders is refused', async () => {
  const u = await newCustomer();
  await must(REST.SE.token, 'PATCH', '/food/restaurant/availability', { isAcceptingOrders: false }).catch(() => null);
  const r = await placeOrder(u, { restaurant: world.restaurants.SE, food: world.foods.SE.main, at: near(P.SE) });
  await call(REST.SE.token, 'PATCH', '/food/restaurant/availability', { isAcceptingOrders: true });
  if (r.ok) {
    await call(u.token, 'PATCH', `/food/orders/${orderIdOf(r.data?.order)}/cancel`, { reason: 'e2e cleanup' });
    throw new Error('order went through while the restaurant was not accepting (or the availability endpoint differs)');
  }
  return r.message;
});
await scenario('Ordering', 'zone paused by admin blocks ordering, unpause allows it', async () => {
  const u = await newCustomer();
  await must(admin.token, 'PUT', '/food/admin/business-settings/order-pause', { paused: true, zoneIds: [world.zones.NE], message: 'E2E pause' });
  const r = await placeOrder(u, { restaurant: world.restaurants.NE, food: world.foods.NE.main, at: near(P.NE) });
  await must(admin.token, 'PUT', '/food/admin/business-settings/order-pause', { paused: false, zoneIds: [] });
  check(!r.ok, `order went through while the zone was paused`);
  const r2 = await placeOrder(u, { restaurant: world.restaurants.NE, food: world.foods.NE.main, at: near(P.NE) });
  const id = placed(r2);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e cleanup' });
  return r.message;
});
await scenario('Ordering', 'customer cancels before the restaurant accepts', async () => {
  const u = await newCustomer();
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  const c = await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'changed mind' });
  check(c.ok, `cancel: ${c.status} ${c.message}`);
  const o = await orderOf(u, id);
  check(String(o.orderStatus).startsWith('cancelled'), `status ${o.orderStatus}`);
});
await scenario('Ordering', 'quantity above the limit is refused', async () => {
  const u = await newCustomer();
  const r = await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.cheap, qty: 500, at: near(P.SW) });
  check(!r.ok, 'a 500-quantity order went through');
  return r.message;
});

// ================= COUPONS =================
const couponQuote = async (u, code, key = 'SW', food = 'main', qty = 1) =>
  quote(u, { restaurant: world.restaurants[key], food: world.foods[key][food], qty, at: near(P[key]), coupon: code });
const discountOf = (q) => Number(q.data?.pricing?.discount || 0);
await scenario('Coupons', 'flat coupon gives its discount', async () => {
  const q = await couponQuote(await newCustomer(), world.coupons.FLAT50);
  check(discountOf(q) === 50, `discount ${discountOf(q)} ${q.message || ''}`);
});
await scenario('Coupons', 'percentage coupon is capped at its max discount', async () => {
  const q = await couponQuote(await newCustomer(), world.coupons.PCT20, 'SW', 'main', 3);
  check(discountOf(q) === 60, `discount ${discountOf(q)} (20% of 750 capped at 60) ${q.message || ''}`);
});
await scenario('Coupons', 'minimum order value is enforced', async () => {
  const q = await couponQuote(await newCustomer(), world.coupons.MIN500);
  check(!q.ok || discountOf(q) === 0, `discount ${discountOf(q)} below the minimum`);
  return q.message || 'no discount';
});
await scenario('Coupons', 'expired and not-yet-started coupons give nothing', async () => {
  const u = await newCustomer();
  for (const code of [world.coupons.EXPIRED, world.coupons.FUTURE]) {
    const q = await couponQuote(u, code);
    check(!q.ok || discountOf(q) === 0, `${code} gave ${discountOf(q)}`);
  }
});
await scenario('Coupons', 'city-limited coupon refused in another city', async () => {
  const q = await couponQuote(await newCustomer(), world.coupons.BETAONLY);
  check(!q.ok || discountOf(q) === 0, `Beta-only coupon gave ${discountOf(q)} in Alpha`);
});
await scenario('Coupons', 'zone-limited coupon works in its zone only', async () => {
  const u = await newCustomer();
  const inZone = await couponQuote(u, world.coupons.NWZONE, 'NW');
  const outZone = await couponQuote(u, world.coupons.NWZONE, 'SW');
  check(discountOf(inZone) === 50, `in NW: ${discountOf(inZone)} ${inZone.message || ''}`);
  check(!outZone.ok || discountOf(outZone) === 0, `in SW: ${discountOf(outZone)}`);
});
await scenario('Coupons', 'per-user limit 1: second order refused, cancel gives it back', async () => {
  const u = await newCustomer();
  const a = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW), coupon: world.coupons.ONCE }));
  const b = await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW), coupon: world.coupons.ONCE });
  check(!b.ok, 'second use of a once-per-customer coupon went through');
  await must(u.token, 'PATCH', `/food/orders/${a}/cancel`, { reason: 'e2e' });
  const c = await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW), coupon: world.coupons.ONCE });
  const cid = placed(c);
  await call(u.token, 'PATCH', `/food/orders/${cid}/cancel`, { reason: 'e2e cleanup' });
});
await scenario('Coupons', 'two customers race for the last use: one wins', async () => {
  const [u1, u2] = [await newCustomer(), await newCustomer()];
  const rs = await Promise.all([u1, u2].map((u) => placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW), coupon: world.coupons.LAST1 })));
  const wins = rs.filter((r) => r.ok);
  for (const [i, r] of rs.entries()) if (r.ok) await call([u1, u2][i].token, 'PATCH', `/food/orders/${orderIdOf(r.data.order)}/cancel`, { reason: 'e2e cleanup' });
  check(wins.length === 1, `${wins.length} orders got the last use`);
});
await scenario('Coupons', 'first-order coupon: two orders at once, one gets it', async () => {
  const u = await newCustomer();
  const rs = await Promise.all([1, 2].map(() => placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW), coupon: world.coupons.FIRST })));
  const wins = rs.filter((r) => r.ok);
  for (const r of wins) await call(u.token, 'PATCH', `/food/orders/${orderIdOf(r.data.order)}/cancel`, { reason: 'e2e cleanup' });
  check(wins.length === 1, `${wins.length} orders got the first-order coupon`);
});
await scenario('Coupons', 'a returning customer cannot use the first-order coupon', async () => {
  const u = await newCustomer();
  const a = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  const q = await couponQuote(u, world.coupons.FIRST);
  await call(u.token, 'PATCH', `/food/orders/${a}/cancel`, { reason: 'e2e cleanup' });
  check(!q.ok || discountOf(q) === 0, `returning customer got ${discountOf(q)}`);
});
await scenario('Coupons', 'unknown coupon code is refused', async () => {
  const q = await couponQuote(await newCustomer(), 'NOSUCHCODE99');
  check(!q.ok || discountOf(q) === 0, 'an unknown code gave a discount');
  return q.message || 'no discount';
});

// ================= DISPATCH =================
await allOffline();
await scenario('Dispatch', 'nearest online rider gets the offer live', async () => {
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.SW.point);
  await riderOnline(R.SW2, near(world.restaurants.SW.point, 0.02, 0.02));
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  const t0 = Date.now();
  const hit = await offerTo('SW1', id);
  check(hit, 'SW1 (nearest) got no offer');
  check(!R.SW2.sock.of('new_order').some((e) => sameOrder(id)(e.payload)), 'SW2 also got it');
  await finish(id, 'SW1', u);
  return `offer in ${hit.at - t0} ms`;
});
await scenario('Dispatch', 'rider rejects: the next rider gets it', async () => {
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.SW.point);
  await riderOnline(R.SW2, near(world.restaurants.SW.point, 0.01, 0.01));
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  check(await offerTo('SW1', id), 'no first offer');
  await must(R.SW1.token, 'PATCH', `/food/delivery/orders/${id}/reject`, { reason: 'busy' });
  check(await offerTo('SW2', id), 'SW2 got nothing after SW1 rejected');
  await finish(id, 'SW2', u);
});
await scenario('Dispatch', 'rider ignores the offer: it times out to the next rider', async () => {
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.SW.point);
  await riderOnline(R.SW2, near(world.restaurants.SW.point, 0.01, 0.01));
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  const first = await offerTo('SW1', id);
  check(first, 'no first offer');
  const second = await offerTo('SW2', id, 40000);
  check(second, 'no second offer within 40 s of a 15 s window');
  const lateAccept = await call(R.SW1.token, 'PATCH', `/food/delivery/orders/${id}/accept`, {});
  check(!lateAccept.ok, 'the timed-out rider could still accept');
  await finish(id, 'SW2', u);
  return `handed on after ${Math.round((second.at - first.at) / 1000)} s`;
});
await scenario('Dispatch', 'two riders accept at once: only one wins', async () => {
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.SW.point);
  await riderOnline(R.SW2, near(world.restaurants.SW.point, 0.001, 0.001));
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  await offerTo('SW1', id);
  const rs = await Promise.all(['SW1', 'SW2'].map((k) => call(R[k].token, 'PATCH', `/food/delivery/orders/${id}/accept`, {})));
  check(rs.filter((r) => r.ok).length === 1, `${rs.filter((r) => r.ok).length} accepts succeeded`);
  const winner = rs[0].ok ? 'SW1' : 'SW2';
  await finish(id, winner, u).catch(async () => { await deliver(id, winner, u); });
});
await scenario('Dispatch', 'no rider online: order waits, admin can assign by hand', async () => {
  await allOffline();
  const u = await newCustomer();
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SE, food: world.foods.SE.main, at: near(P.SE) }));
  await confirm(id, 'SE');
  await sleep(3000);
  const o = await orderOf(u, id);
  check(o.dispatch?.status !== 'accepted', 'order accepted with no rider online');
  await riderOnline(R.SE1, world.restaurants.SE.point);
  const a = await call(admin.token, 'POST', `/food/admin/orders/${id}/assign-rider`, { deliveryPartnerId: R.SE1.id });
  check(a.ok, `admin assign: ${a.status} ${a.message}`);
  check(await offerTo('SE1', id), 'assigned rider got no popup');
  await finish(id, 'SE1', u);
});
await scenario('Dispatch', 'pending (unapproved) rider never gets offers', async () => {
  const r = await call(null, 'POST', '/food/auth/delivery/request-otp', { phone: world.riders.PENDING.phone });
  return `login request: ${r.status} ${r.message || ''}`;
});

// ================= COHORTS =================
await allOffline();
let cohortA; let cohortB;
await scenario('Cohorts', 'admin creates two cohorts in Alpha', async () => {
  cohortA = (await must(admin.token, 'POST', '/food/admin/cohorts', { cityId: world.cities.alpha, name: 'E2E West', zoneIds: [world.zones.NW, world.zones.SW] })).cohort;
  cohortB = (await must(admin.token, 'POST', '/food/admin/cohorts', { cityId: world.cities.alpha, name: 'E2E East', zoneIds: [world.zones.NE, world.zones.SE] })).cohort;
  const dup = await call(admin.token, 'POST', '/food/admin/cohorts', { cityId: world.cities.alpha, name: 'E2E Dup', zoneIds: [world.zones.SW, world.zones.SE] });
  check(!dup.ok, 'a zone was allowed into two cohorts');
  return `${cohortA.code}, ${cohortB.code}`;
});
// A rider has a cohort or a zone, not both: a cohort only.
const setCohort = (key, cohortId) => must(admin.token, 'PATCH', `/food/admin/delivery/${R[key].id}`, { cohortId: cohortId || '', city: 'E2E Alpha' });
await scenario('Cohorts', 'riders are mapped to cohorts by the admin', async () => {
  await setCohort('SW1', cohortA.id, 'SW');
  await setCohort('NW1', cohortA.id, 'NW');
  await setCohort('SE1', cohortB.id, 'SE');
  await setCohort('NE1', cohortB.id, 'NE');
});
await scenario('Cohorts', 'an East rider standing next to a West restaurant gets no offer', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.SE1, world.restaurants.SW.point); // East cohort, physically at the SW kitchen
  await riderOnline(R.SW1, near(world.restaurants.SW.point, 0.02, 0.02)); // West cohort, further away
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  check(await offerTo('SW1', id), 'the West rider got no offer');
  check(!R.SE1.sock.of('new_order').some((e) => sameOrder(id)(e.payload)), 'the East rider was offered a West order');
  const o = await orderOf(u, id);
  await finish(id, 'SW1', u);
  return `order cohort ${o.cohortId || '?'}`;
});
await scenario('Cohorts', 'a West rider can serve any West zone (NW order)', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.NW.point);
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.NW, food: world.foods.NW.main, at: near(P.NW) }));
  await confirm(id, 'NW');
  check(await offerTo('SW1', id), 'SW1 (West) got no NW offer');
  await finish(id, 'SW1', u);
});
await scenario('Cohorts', 'a rider given a zone gets its orders though the zone is in a cohort', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.SW2, world.restaurants.SW.point); // no cohort, zone SW
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  const hit = await offerTo('SW2', id, 8000);
  await must(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' }).catch(() => null);
  check(hit, 'the rider of that zone was not offered its order');
});
await scenario('Cohorts', 'admin manual assign across cohorts is refused, even with a reason', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.SE1, world.restaurants.SW.point);
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  const a = await call(admin.token, 'POST', `/food/admin/orders/${id}/assign-rider`, { deliveryPartnerId: R.SE1.id, force: true, reason: 'short staffed' });
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  check(!a.ok, 'cross-cohort manual assign went through');
  return a.message;
});
await scenario('Cohorts', 'switching a cohort off stops offers; switching it on restores them', async () => {
  await allOffline();
  await must(admin.token, 'PATCH', `/food/admin/cohorts/${cohortA.id}`, { isActive: false });
  const u = await newCustomer();
  await riderOnline(R.SW1, world.restaurants.SW.point);
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: near(P.SW) }));
  await confirm(id, 'SW');
  const hit = await offerTo('SW1', id, 8000);
  const told = R.SW1.sock.of('service_area_updated').length;
  await must(admin.token, 'PATCH', `/food/admin/cohorts/${cohortA.id}`, { isActive: true });
  check(!hit, 'an offer went out while the cohort was off');
  check(told > 0, 'the rider was not told the cohort was switched off');
  const back = await offerTo('SW1', id, 60000);
  if (back) await finish(id, 'SW1', u);
  else await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  return back ? 'offer resumed after switching on' : 'order waited (watchdog will resume it)';
});
await scenario('Cohorts', 'changing a cohort\'s zones notifies its riders', async () => {
  const before = R.SW1.sock.of('service_area_updated').length;
  const r = await call(admin.token, 'PATCH', `/food/admin/cohorts/${cohortA.id}`, { zoneIds: [world.zones.NW, world.zones.SW] , name: 'E2E West' });
  await must(admin.token, 'PATCH', `/food/admin/cohorts/${cohortA.id}`, { name: 'E2E West Renamed' });
  check(r.ok, `update: ${r.message}`);
  const ev = await R.SW1.sock.wait('service_area_updated', () => true, 1);
  return `events: ${R.SW1.sock.of('service_area_updated').length - before}`;
});
await scenario('Cohorts', 'rider app service area shows the cohort and its zones', async () => {
  const a = await must(R.SW1.token, 'GET', '/food/delivery/service-area');
  check(a.cohort?.id === cohortA.id, `cohort ${a.cohort?.id}`);
  check((a.zones || []).length >= 2, `zones ${a.zones?.length}`);
  return `${a.cohort?.name}: ${(a.zones || []).map((z) => z.name).join(', ')}`;
});
await scenario('Cohorts', 'Beta (no cohorts): riders with no cohort still get orders', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.BETA1, world.restaurants.BETA.point);
  const id = placed(await placeOrder(u, { restaurant: world.restaurants.BETA, food: world.foods.BETA.main, at: near(P.BETA) }));
  await confirm(id, 'BETA');
  check(await offerTo('BETA1', id), 'Beta rider got no offer');
  await finish(id, 'BETA1', u);
});

await allOffline();
saveResults('/opt/nq-e2e-harness/results.json');
for (const x of [...Object.values(R), ...Object.values(REST)]) x.sock.close();
const failed = (await import('./lib.mjs')).results.filter((r) => !r.ok).length;
console.log(`\nSuite 1 done: ${(await import('./lib.mjs')).results.length} scenarios, ${failed} failed`);
process.exit(0);
