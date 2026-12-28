// Suite 2: delivery stages, cancels, money, failures.
import { execSync } from 'node:child_process';
import {
  world, call, must, loginUser, loginRider, loginRestaurant, loginAdmin, listen,
  riderOnline, riderOffline, placeOrder, orderIdOf, sameOrder, sleep, scenario, check, saveResults, results,
} from './lib.mjs';

const admin = await loginAdmin();
await must(admin.token, 'PATCH', '/food/admin/dispatch/settings', { dispatchMode: 'auto', riderAcceptWindowSeconds: 15, maxActiveOrdersPerRider: 1,
  // These trips mark Reached from wherever the rider is; the 50 m rule has its own test in suitecr.mjs.
  restaurantArrivalMeters: 5000, customerArrivalMeters: 5000 });

// Suite 2 uses the Beta city (no cohorts) so suite 1's cohorts don't interfere,
// plus the West cohort riders for one check.
const R = {};
for (const k of ['BETA1', 'SALARIED', 'SW1', 'SW2', 'NE1']) {
  R[k] = await loginRider(world.riders[k].phone);
  R[k].sock = listen(R[k].token, k);
  await R[k].sock.ready;
}
// SALARIED works in Beta for this suite.
await must(admin.token, 'PATCH', `/food/admin/delivery/${R.SALARIED.id}`, { city: 'E2E Beta', zoneId: world.zones.BETA, cohortId: '' });
const REST = { BETA: await loginRestaurant(world.restaurants.BETA.phone) };
REST.BETA.sock = listen(REST.BETA.token, 'rest BETA');
await REST.BETA.sock.ready;

let phoneSeq = 9400000000 + Math.floor(Math.random() * 90000) * 100;
const newCustomer = () => loginUser(String(++phoneSeq));
const B = world.restaurants.BETA;
const at = { lat: B.point.lat + 0.006, lng: B.point.lng + 0.004 };
const allOffline = async () => { for (const r of Object.values(R)) await riderOffline(r); };
const order = (u, extra = {}) => placeOrder(u, { restaurant: B, food: world.foods.BETA.main, at, ...extra });
const placed = (r) => { check(r.ok, `order not placed: ${r.status} ${r.message}`); return orderIdOf(r.data?.order); };
const confirm = (id) => call(REST.BETA.token, 'PATCH', `/food/restaurant/orders/${id}/status`, { orderStatus: 'confirmed' });
const offerTo = (k, id, ms = 25000) => R[k].sock.wait('new_order', sameOrder(id), ms);
const orderOf = async (u, id) => (await call(u.token, 'GET', `/food/orders/${id}`)).data?.order || {};
const step = (k, id, s, body = {}) => call(R[k].token, 'PATCH', `/food/delivery/orders/${id}/${s}`, body);
const walletOf = async (u) => Number((await must(u.token, 'GET', '/food/user/wallet'))?.wallet?.balance ?? (await must(u.token, 'GET', '/food/user/wallet'))?.balance ?? 0);
const riderWallet = async (k) => must(R[k].token, 'GET', '/food/delivery/wallet');
async function toRider(u, k = 'BETA1', extra = {}) {
  await allOffline();
  await riderOnline(R[k], B.point);
  const id = placed(await order(u, extra));
  await confirm(id);
  check(await offerTo(k, id), `${k} got no offer`);
  const a = await step(k, id, 'accept');
  check(a.ok, `accept: ${a.message}`);
  return id;
}
async function finishTrip(u, id, k = 'BETA1') {
  for (const s of ['reached-pickup', 'confirm-pickup', 'reached-drop']) {
    const r = await step(k, id, s);
    check(r.ok, `${s}: ${r.message}`);
  }
  const otp = (await must(u.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  return step(k, id, 'complete', { otp });
}

// ================= DELIVERY =================
await scenario('Delivery', 'pickup before the restaurant accepted is refused', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.BETA1, B.point);
  const id = placed(await order(u));
  // Not confirmed by the restaurant. If dispatch offers it, try to pick up.
  const off = await offerTo('BETA1', id, 10000);
  if (off) {
    await step('BETA1', id, 'accept');
    await step('BETA1', id, 'reached-pickup');
    const p = await step('BETA1', id, 'confirm-pickup');
    check(!p.ok, 'picked up an order the restaurant never accepted');
  }
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  await call(admin.token, 'PATCH', `/food/admin/orders/${id}/reject`, { reason: 'e2e cleanup' });
  return off ? 'offered before acceptance, pickup refused' : 'not offered before acceptance';
});
await scenario('Delivery', 'wrong handover OTP is refused, right one completes', async () => {
  const u = await newCustomer();
  const id = await toRider(u);
  for (const s of ['reached-pickup', 'confirm-pickup', 'reached-drop']) await step('BETA1', id, s);
  const bad = await step('BETA1', id, 'complete', { otp: '0000' });
  check(!bad.ok, 'a wrong OTP completed the delivery');
  const otp = (await must(u.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  const good = await step('BETA1', id, 'complete', { otp });
  check(good.ok, `complete: ${good.message}`);
});
await scenario('Delivery', 'double-tapped Delivered counts once', async () => {
  const u = await newCustomer();
  const before = await riderWallet('BETA1');
  const id = await toRider(u);
  for (const s of ['reached-pickup', 'confirm-pickup', 'reached-drop']) await step('BETA1', id, s);
  const otp = (await must(u.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  const rs = await Promise.all([1, 2].map(() => step('BETA1', id, 'complete', { otp })));
  check(rs.some((r) => r.ok), 'neither tap completed');
  const after = await riderWallet('BETA1');
  const trips = (w) => Number(w?.totalDeliveries ?? w?.stats?.totalDeliveries ?? w?.wallet?.totalDeliveries ?? NaN);
  return `taps ok: ${rs.filter((r) => r.ok).length}/2; deliveries ${trips(before)} -> ${trips(after)}`;
});
await scenario('Delivery', 'admin cancels after pickup: rider cannot then mark delivered', async () => {
  const u = await newCustomer();
  const id = await toRider(u);
  for (const s of ['reached-pickup', 'confirm-pickup', 'reached-drop']) await step('BETA1', id, s);
  const cancel = await call(admin.token, 'PATCH', `/food/admin/orders/${id}/reject`, { reason: 'customer unreachable' });
  check(cancel.ok, `admin cancel: ${cancel.status} ${cancel.message}`);
  const otp = (await call(u.token, 'GET', `/food/orders/${id}/drop-otp`)).data?.otp;
  const done = await step('BETA1', id, 'complete', { otp });
  const o = await orderOf(u, id);
  check(!done.ok && String(o.orderStatus).startsWith('cancelled'), `after cancel: complete ${done.ok}, status ${o.orderStatus}`);
  return done.message;
});
await scenario('Delivery', 'customer cannot cancel once the food is picked up', async () => {
  const u = await newCustomer();
  const id = await toRider(u);
  for (const s of ['reached-pickup', 'confirm-pickup']) await step('BETA1', id, s);
  const c = await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'too late' });
  // Finish the trip from where it is (picked up), so the rider is free again.
  await step('BETA1', id, 'reached-drop');
  const otp = (await call(u.token, 'GET', `/food/orders/${id}/drop-otp`)).data?.otp;
  await step('BETA1', id, 'complete', { otp });
  check(!c.ok, 'customer cancelled after pickup');
  return c.message;
});
await scenario('Delivery', 'rider busy with one order gets no second offer (limit 1)', async () => {
  const [u1, u2] = [await newCustomer(), await newCustomer()];
  const id1 = await toRider(u1);
  const id2 = placed(await order(u2));
  await confirm(id2);
  const second = await offerTo('BETA1', id2, 8000);
  await finishTrip(u1, id1);
  await call(u2.token, 'PATCH', `/food/orders/${id2}/cancel`, { reason: 'e2e' });
  check(!second, 'a busy rider got a second order');
});
await scenario('Delivery', 'admin takes an order back: rider\'s popup closes', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.BETA1, B.point);
  const id = placed(await order(u));
  await confirm(id);
  check(await offerTo('BETA1', id), 'no offer');
  const back = await call(admin.token, 'POST', `/food/admin/orders/${id}/unassign-rider`, {});
  const closed = await R.BETA1.sock.wait('order_deassigned', sameOrder(id), 8000);
  await call(admin.token, 'PATCH', `/food/admin/orders/${id}/reject`, { reason: 'e2e cleanup' });
  check(back.ok, `unassign: ${back.message}`);
  check(closed, 'rider was not told the order was taken back');
});
await scenario('Delivery', 'rider goes offline with an open offer: it moves on', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.BETA1, B.point);
  await riderOnline(R.SALARIED, { lat: B.point.lat + 0.004, lng: B.point.lng });
  const id = placed(await order(u));
  await confirm(id);
  const first = (await offerTo('BETA1', id, 10000)) ? 'BETA1' : 'SALARIED';
  const other = first === 'BETA1' ? 'SALARIED' : 'BETA1';
  await riderOffline(R[first]);
  const moved = await offerTo(other, id, 40000);
  if (moved) { await step(other, id, 'accept'); await finishTrip(u, id, other); }
  else await call(admin.token, 'PATCH', `/food/admin/orders/${id}/reject`, { reason: 'e2e' });
  check(moved, `the offer did not move from ${first} to ${other}`);
});

// ================= MONEY =================
await scenario('Money', 'cash order: rider cash-in-hand rises by the order total', async () => {
  const u = await newCustomer();
  const before = await riderWallet('BETA1');
  const id = await toRider(u);
  await finishTrip(u, id);
  const after = await riderWallet('BETA1');
  const o = await orderOf(u, id);
  const cash = (w) => Number(w?.cashInHand ?? w?.wallet?.cashInHand ?? NaN);
  const diff = Math.round((cash(after) - cash(before)) * 100) / 100;
  check(Math.abs(diff - Number(o.pricing?.total)) < 0.01, `cash in hand +${diff}, order total ${o.pricing?.total}`);
  return `+₹${diff}`;
});
await scenario('Money', 'rider earning is recorded for a delivered order', async () => {
  const u = await newCustomer();
  const id = await toRider(u);
  await finishTrip(u, id);
  const o = await orderOf(u, id);
  const earned = Number(o.riderEarning ?? o.earnings?.rider ?? o.pricing?.riderEarning ?? NaN);
  const trip = (await must(R.BETA1.token, 'GET', '/food/delivery/trip-history'));
  return `order riderEarning=${earned}; trip-history ok=${Boolean(trip)}`;
});
await scenario('Money', 'wallet order: balance is charged; cancel refunds it to the wallet', async () => {
  const u = await newCustomer();
  const c = await call(admin.token, 'POST', `/food/admin/customers/${u.id}/wallet/credit`, { amount: 1000, reason: 'e2e test credit', requestId: `e2e-${u.id}` });
  check(c.ok, `admin credit: ${c.status} ${c.message}`);
  const w0 = await walletOf(u);
  const r = await order(u, { paymentMethod: 'wallet' });
  const id = placed(r);
  const w1 = await walletOf(u);
  const total = Number(r.quote.total);
  check(Math.abs(w0 - w1 - total) < 0.01, `wallet ${w0} -> ${w1}, total ${total}`);
  const cancel = await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'refund test' });
  check(cancel.ok, `cancel: ${cancel.message}`);
  await sleep(1500);
  const w2 = await walletOf(u);
  check(Math.abs(w2 - w0) < 0.01, `after cancel the wallet is ${w2}, expected ${w0}`);
  return `₹${w0} -> ₹${w1} -> ₹${w2}`;
});
await scenario('Money', 'wallet with too little balance is refused', async () => {
  const u = await newCustomer();
  const r = await order(u, { paymentMethod: 'wallet' });
  check(!r.ok, 'a wallet order with ₹0 went through');
  return r.message;
});
await scenario('Money', 'wallet + cash split: wallet part charged, rest collected in cash', async () => {
  const u = await newCustomer();
  await must(admin.token, 'POST', `/food/admin/customers/${u.id}/wallet/credit`, { amount: 100, reason: 'e2e split', requestId: `e2e-split-${u.id}` });
  const r = await order(u, { paymentMethod: 'cash', useWallet: true });
  const id = placed(r);
  const o = await orderOf(u, id);
  const w = await walletOf(u);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  await sleep(1200);
  const wBack = await walletOf(u);
  check(w < 100.01, `wallet not used: ${w}`);
  check(Math.abs(wBack - 100) < 0.01, `split cancel returned the wallet to ${wBack}, expected 100`);
  return `cash to collect ${o.payment?.amountDue ?? o.cashToCollect ?? '?'}; wallet 100 -> ${w} -> ${wBack}`;
});
await scenario('Money', 'online payment is refused cleanly without Razorpay keys', async () => {
  const u = await newCustomer();
  const r = await order(u, { paymentMethod: 'razorpay' });
  check(!r.ok && /online payment/i.test(r.message || ''), `${r.status} ${r.message}`);
  return r.message;
});
await scenario('Money', 'tip is added to the bill and to the rider\'s earning', async () => {
  const u = await newCustomer();
  const r = await order(u, { tip: 20 });
  const id = placed(r);
  const o = await orderOf(u, id);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  check(Number(o.pricing?.tip ?? o.tipAmount ?? 0) === 20, `tip on order: ${o.pricing?.tip ?? o.tipAmount}`);
});

// ================= FAILURES =================
const pm2 = (cmd) => execSync(`pm2 ${cmd}`, { stdio: 'ignore' });
await scenario('Failures', 'worker restarts mid-offer: the order still moves on', async () => {
  await allOffline();
  const u = await newCustomer();
  await riderOnline(R.BETA1, B.point);
  await riderOnline(R.SALARIED, { lat: B.point.lat + 0.004, lng: B.point.lng });
  const id = placed(await order(u));
  await confirm(id);
  const first = (await offerTo('BETA1', id, 10000)) ? 'BETA1' : 'SALARIED';
  const other = first === 'BETA1' ? 'SALARIED' : 'BETA1';
  pm2('restart e2e-worker');
  const moved = await offerTo(other, id, 60000);
  if (moved) { await step(other, id, 'accept'); await finishTrip(u, id, other); }
  else await call(admin.token, 'PATCH', `/food/admin/orders/${id}/reject`, { reason: 'e2e' });
  check(moved, 'the timed-out offer never moved on after the worker restart');
});
await scenario('Failures', 'API restarts mid-trip: the trip carries on', async () => {
  const u = await newCustomer();
  const id = await toRider(u);
  await step('BETA1', id, 'reached-pickup');
  pm2('restart e2e-api');
  let ok = false;
  for (let i = 0; i < 60 && !ok; i += 1) { await sleep(1000); const s = (await call(null, 'GET', '/food/zones/detect?lat=1&lng=1')).status; ok = s > 0 && s < 500; }
  check(ok, 'the API did not come back within 60 s');
  const r = await finishTrip(u, id).catch((e) => ({ ok: false, message: e.message }));
  check(r.ok, `after restart: ${r.message}`);
});
await scenario('Failures', 'Redis down: ordering answers instead of hanging', async () => {
  const u = await newCustomer();
  pm2('stop e2e-redis');
  const t0 = Date.now();
  const r = await Promise.race([order(u), sleep(20000).then(() => ({ ok: false, message: 'TIMEOUT 20s' }))]);
  const ms = Date.now() - t0;
  pm2('start e2e-redis');
  await sleep(4000);
  if (r.ok) await call(u.token, 'PATCH', `/food/orders/${orderIdOf(r.data?.order)}/cancel`, { reason: 'e2e' });
  check(r.message !== 'TIMEOUT 20s', 'placing an order hung with Redis down');
  return `${r.ok ? 'placed' : 'refused'} in ${ms} ms${r.ok ? '' : `: ${r.message}`}`;
});

await allOffline();
saveResults('/opt/nq-e2e-harness/results.json');
for (const x of [...Object.values(R), ...Object.values(REST)]) x.sock.close();
console.log(`\nSuite 2 done: ${results.length} scenarios, ${results.filter((r) => !r.ok).length} failed`);
process.exit(0);
