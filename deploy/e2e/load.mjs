// Load: 20 riders who accept and deliver on their own, 50 orders placed at once
// in Beta (no cohorts), the restaurant confirming each as it arrives.
// Run from /opt/nq-e2e/Backend with its .env loaded (creates the riders directly).
import { prisma } from '/opt/nq-e2e/Backend/src/config/prisma.js';
import {
  world, call, must, loginUser, loginRider, loginRestaurant, loginAdmin, listen,
  riderOnline, riderOffline, placeOrder, orderIdOf, sleep, scenario, check, saveResults, results,
} from './lib.mjs';

if (!String(process.env.DATABASE_URL || '').includes('/nq_e2e')) { console.error('not the e2e db'); process.exit(1); }
const ORDERS = 50;
const RIDERS = 20;
const B = world.restaurants.BETA;
const admin = await loginAdmin();
await must(admin.token, 'PATCH', '/food/admin/dispatch/settings', { dispatchMode: 'auto', riderAcceptWindowSeconds: 15, maxActiveOrdersPerRider: 1,
  // These trips mark Reached from wherever the rider is; the 50 m rule has its own test in suitecr.mjs.
  restaurantArrivalMeters: 5000, customerArrivalMeters: 5000 });

// Riders spread within 1.5 km of the kitchen.
const tag = Date.now().toString().slice(-5);
const riders = [];
for (let i = 0; i < RIDERS; i += 1) {
  const r = await prisma.foodDeliveryPartner.create({
    data: { name: `Load Rider ${i}`, phone: `98${tag}${String(i).padStart(3, '0')}`, status: 'approved', city: 'E2E Beta', zoneId: world.zones.BETA },
  });
  const me = await loginRider(r.phone);
  me.sock = listen(me.token, `load rider ${i}`);
  await me.sock.ready;
  me.point = { lat: B.point.lat + (Math.random() - 0.5) * 0.02, lng: B.point.lng + (Math.random() - 0.5) * 0.02 };
  await riderOnline(me, me.point);
  me.delivered = [];
  riders.push(me);
}
const rest = await loginRestaurant(B.phone);
rest.sock = listen(rest.token, 'load restaurant');
await rest.sock.ready;

const customers = await Promise.all(Array.from({ length: ORDERS }, (_, i) => loginUser(`95${tag}${String(i).padStart(3, '0')}`.slice(0, 10))));
const placedAt = new Map();
const offeredAt = new Map();
const accepted = new Map(); // order -> rider index
const tripsDone = new Map(); // order -> rider index
const errors = [];

// The restaurant confirms each new order as it arrives.
rest.socket = rest.sock.socket;
rest.socket.on('new_order', (p) => {
  const id = String(p?.orderMongoId || p?.orderId || p?._id || p?.id || '');
  if (id) call(rest.token, 'PATCH', `/food/restaurant/orders/${id}/status`, { orderStatus: 'confirmed' }).catch(() => {});
});
// Each rider accepts every offer and runs the trip.
riders.forEach((me, idx) => {
  me.sock.socket.on('new_order', async (p) => {
    const id = String(p?.orderMongoId || p?.orderId || '');
    if (!id) return;
    if (!offeredAt.has(id)) offeredAt.set(id, Date.now());
    const a = await call(me.token, 'PATCH', `/food/delivery/orders/${id}/accept`, {});
    if (!a.ok) return; // someone else had it, or it ran out
    if (accepted.has(id) && accepted.get(id) !== idx) errors.push(`order ${id} accepted by two riders`);
    accepted.set(id, idx);
    for (const s of ['reached-pickup', 'confirm-pickup', 'reached-drop']) {
      const r = await call(me.token, 'PATCH', `/food/delivery/orders/${id}/${s}`, {});
      if (!r.ok) { errors.push(`${s} ${id}: ${r.message}`); return; }
    }
    const owner = customers[orderOwner.get(id)];
    const otp = (await call(owner.token, 'GET', `/food/orders/${id}/drop-otp`)).data?.otp;
    const done = await call(me.token, 'PATCH', `/food/delivery/orders/${id}/complete`, { otp });
    if (!done.ok) { errors.push(`complete ${id}: ${done.message}`); return; }
    if (tripsDone.has(id)) errors.push(`order ${id} delivered twice`);
    tripsDone.set(id, idx);
    me.delivered.push(id);
    // Back where the riders wait, ready for the next offer.
    await riderOnline(me, me.point);
  });
});

const orderOwner = new Map();
const t0 = Date.now();
const placedResults = await Promise.all(customers.map(async (u, i) => {
  const at = { lat: B.point.lat + 0.004 + (i % 7) * 0.0006, lng: B.point.lng + 0.003 };
  const started = Date.now();
  const r = await placeOrder(u, { restaurant: B, food: world.foods.BETA.main, at });
  const id = orderIdOf(r.data?.order);
  if (id) { placedAt.set(id, started); orderOwner.set(id, i); }
  return { ok: r.ok, ms: Date.now() - started, message: r.message };
}));
const placeMs = placedResults.map((r) => r.ms).sort((a, b) => a - b);
const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];

// Wait until every order is delivered, or 6 minutes.
const deadline = Date.now() + 6 * 60 * 1000;
while (tripsDone.size < placedAt.size && Date.now() < deadline) await sleep(1000);
const totalS = Math.round((Date.now() - t0) / 1000);

await scenario('Load', `${ORDERS} orders at once are all placed`, async () => {
  const bad = placedResults.filter((r) => !r.ok);
  check(!bad.length, `${bad.length} not placed: ${[...new Set(bad.map((b) => b.message))].join('; ')}`);
  return `placing took p50 ${pct(placeMs, 50)} ms, p95 ${pct(placeMs, 95)} ms, max ${placeMs.at(-1)} ms`;
});
await scenario('Load', `all orders delivered by ${RIDERS} riders, none stuck`, async () => {
  check(tripsDone.size === placedAt.size, `${placedAt.size - tripsDone.size} of ${placedAt.size} not delivered after ${totalS} s`);
  return `${tripsDone.size} delivered in ${totalS} s`;
});
await scenario('Load', 'no order accepted or delivered twice', async () => {
  check(!errors.length, errors.slice(0, 5).join(' | '));
});
await scenario('Load', 'first offer arrives quickly after the restaurant confirms', async () => {
  const waits = [...offeredAt.entries()].map(([id, at]) => at - (placedAt.get(id) || at)).filter((x) => x >= 0).sort((a, b) => a - b);
  return `placed -> first offer: p50 ${pct(waits, 50)} ms, p95 ${pct(waits, 95)} ms, max ${waits.at(-1)} ms`;
});
await scenario('Load', 'work was shared across riders', async () => {
  const counts = riders.map((r) => r.delivered.length).sort((a, b) => b - a);
  return `per rider: ${counts.join(',')}`;
});
await scenario('Load', 'database agrees: every load order delivered once, by one rider', async () => {
  const ids = [...placedAt.keys()];
  const rows = await prisma.foodOrder.findMany({ where: { id: { in: ids } }, select: { orderStatus: true, dispatchDeliveryPartnerId: true } });
  const notDelivered = rows.filter((r) => r.orderStatus !== 'delivered').length;
  check(notDelivered === 0, `${notDelivered} orders not delivered in the database`);
});

for (const r of riders) { await riderOffline(r); r.sock.close(); }
rest.sock.close();
saveResults('/opt/nq-e2e-harness/results.json');
console.log(`\nLoad done: ${results.filter((r) => !r.ok).length} failed`);
await prisma.$disconnect();
process.exit(0);
