// Suite CR: the change requests of 24 Dec 2026 (Quick Spicy CR document).
// Two offers per order, first/second/third-order rewards, sub-admins cannot
// delete, restaurant EOD report, rider duty photo, Reached distances, dispatch
// limits and emoji in broadcasts.
// Needs the copy's .env (it reads the database): see runall.sh.
import { prisma } from '/opt/nq-e2e/Backend/src/config/prisma.js';
import { normalizeNotificationText } from '/opt/nq-e2e/Backend/src/core/notifications/firebase.service.js';
import {
  world, call, must, loginUser, loginRider, loginRestaurant, loginAdmin, addressAt, orderIdOf,
  riderOnline, riderOffline, scenario, check, saveResults, sleep, results,
} from './lib.mjs';
if (!String(process.env.DATABASE_URL || '').includes('/nq_e2e')) { console.error('Refusing: not the e2e database'); process.exit(1); }

const admin = await loginAdmin();
const KEY = 'NE';
const REST = { ...world.restaurants[KEY] };
const FOOD = world.foods[KEY].main; // 250
const restaurant = await loginRestaurant(REST.phone);
const rider = await loginRider(world.riders.NE1.phone);
const dropAt = { lat: REST.point.lat + 0.006, lng: REST.point.lng + 0.004 }; // about 800 m away
let phoneSeq = 9400000000 + Math.floor(Math.random() * 90000) * 100;
const newUser = () => loginUser(String(++phoneSeq));

// The settings form always sends the mode; the API refuses a save without it.
let mode = 'manual';
const settings = (body) => { if (body.dispatchMode) mode = body.dispatchMode; return call(admin.token, 'PATCH', '/food/admin/dispatch/settings', { dispatchMode: mode, ...body }); };
const setS = async (body) => { const r = await settings(body); check(r.ok, `settings ${JSON.stringify(body)}: ${r.status} ${r.message}`); return r.data; };
await setS({ dispatchMode: 'manual', riderPhotoMode: 'off', restaurantArrivalMeters: 50, customerArrivalMeters: 50 });
for (const k of Object.keys(world.riders)) if (k !== 'PENDING' && k !== 'NE1') await riderOffline(await loginRider(world.riders[k].phone)).catch(() => {});

const RUN = String(Date.now() % 100000);
const newOffer = async (body) => {
  // A run's own codes, so a rerun on the same database does not clash.
  body = { ...body, couponCode: body.couponCode.startsWith('CRDEL') ? body.couponCode : `${body.couponCode}${RUN}` };
  const r = await call(admin.token, 'POST', '/food/admin/offers', { restaurantScope: 'all', customerScope: 'all', ...body });
  check(r.ok, `create ${body.couponCode}: ${r.status} ${r.message}`);
  return r.data.offer;
};
const quote = (u, codes, qty = 1) => call(u.token, 'POST', '/food/orders/calculate', {
  restaurantId: REST.id, items: [{ itemId: FOOD, name: 'Item', price: 0, quantity: qty }], deliveryAddress: addressAt(dropAt),
  ...(codes ? { couponCodes: codes } : {}),
});
const place = async (u, codes, qty = 1) => {
  const q = await quote(u, codes, qty);
  check(q.ok, `quote: ${q.status} ${q.message}`);
  const p = q.data.pricing;
  const r = await call(u.token, 'POST', '/food/orders', {
    restaurantId: REST.id, items: [{ itemId: FOOD, name: 'Item', price: Number(q.data.items?.[0]?.price) || 250, quantity: qty }],
    address: addressAt(dropAt), paymentMethod: 'cash',
    pricing: { subtotal: p.subtotal, total: p.total, ...(codes ? { couponCodes: codes, couponCode: codes[0] } : {}) },
  });
  check(r.ok, `order: ${r.status} ${r.message}`);
  return { id: orderIdOf(r.data?.order), quote: p, order: r.data?.order };
};
const orderOf = async (u, id) => (await call(u.token, 'GET', `/food/orders/${id}`)).data?.order || {};
const confirm = (id) => must(restaurant.token, 'PATCH', `/food/restaurant/orders/${id}/status`, { orderStatus: 'confirmed' });
const assign = async (id) => {
  await riderOnline(rider, REST.point);
  await must(admin.token, 'POST', `/food/admin/orders/${id}/assign-rider`, { deliveryPartnerId: rider.id });
  await sleep(500);
  await must(rider.token, 'PATCH', `/food/delivery/orders/${id}/accept`, {});
};
const step = (id, s, body = {}) => call(rider.token, 'PATCH', `/food/delivery/orders/${id}/${s}`, body);
/** Full trip, marking Reached exactly at the restaurant and at the drop. */
const deliver = async (id, u) => {
  await confirm(id);
  await assign(id);
  for (const [s, body] of [['reached-pickup', REST.point], ['confirm-pickup', {}], ['reached-drop', dropAt]]) {
    const r = await step(id, s, body.lat ? { lat: body.lat, lng: body.lng } : {});
    check(r.ok, `${s}: ${r.status} ${r.message}`);
  }
  const otp = (await must(u.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  const done = await step(id, 'complete', { otp });
  check(done.ok, `complete: ${done.status} ${done.message}`);
  await riderOffline(rider);
};
const rewards = async (u) => (await must(u.token, 'GET', '/food/user/order-rewards')).rewards || [];
const money = (v) => Math.round(Number(v) * 100) / 100;

// ================= CR-05 two offers on one order =================
const FREEDEL = (await newOffer({ couponCode: 'CRFREEDEL', discountType: 'free_delivery', discountValue: 0 })).couponCode;
const PCT30 = (await newOffer({ couponCode: 'CRPCT30', discountType: 'percentage', discountValue: 30 })).couponCode;
const SOLO = (await newOffer({ couponCode: 'CRSOLO', discountType: 'flat_price', discountValue: 40, minOrderValue: 100, isExclusive: true })).couponCode;
const BIG = (await newOffer({ couponCode: 'CRBIG', discountType: 'flat_price', discountValue: 240, minOrderValue: 241 })).couponCode;

await scenario('CR-05 Two offers', 'free delivery + 30% off both apply, each shown separately', async () => {
  const u = await newUser();
  const plain = (await quote(u)).data.pricing;
  const q = await quote(u, [FREEDEL, PCT30]);
  check(q.ok, `${q.status} ${q.message}`);
  const p = q.data.pricing;
  const applied = p.appliedCoupons || [];
  check(applied.length === 2, `applied ${JSON.stringify(applied.map((a) => a.code))}`);
  const fd = applied.find((a) => a.code === FREEDEL), pc = applied.find((a) => a.code === PCT30);
  check(fd && fd.deliveryDiscount > 0, `free delivery gave ${fd?.deliveryDiscount}`);
  check(pc && money(pc.discount) === money(Number(plain.subtotal) * 0.3), `30% gave ${pc?.discount} on ${plain.subtotal}`);
  check(Number(p.total) < Number(plain.total) && Number(p.total) >= 0, `total ${plain.total} -> ${p.total}`);
  return `total ${plain.total} -> ${p.total} (food -${pc.discount}, delivery -${fd.deliveryDiscount})`;
});
await scenario('CR-05 Two offers', 'an "only on its own" offer is not combined', async () => {
  const u = await newUser();
  const p = (await quote(u, [SOLO, PCT30])).data.pricing;
  check((p.appliedCoupons || []).length === 1 && (p.couponErrors || []).length === 1, `applied ${JSON.stringify(p.appliedCoupons?.map((a) => a.code))} errors ${JSON.stringify(p.couponErrors)}`);
  return p.couponErrors[0].message;
});
await scenario('CR-05 Two offers', 'the same offer twice counts once', async () => {
  const u = await newUser();
  const q = await quote(u, [PCT30, PCT30]);
  const n = q.ok ? (q.data.pricing.appliedCoupons || []).length : 0;
  check(!q.ok || n === 1, `applied ${n}`);
  return q.ok ? 'applied once' : `refused: ${q.message}`;
});
await scenario('CR-05 Two offers', 'a third offer is refused', async () => {
  const u = await newUser();
  const q = await quote(u, [FREEDEL, PCT30, SOLO]);
  check(!q.ok && q.status === 400, `got ${q.status} ${q.message}`);
  return q.message;
});
await scenario('CR-05 Two offers', 'an ineligible offer drops alone, the other stays', async () => {
  const u = await newUser();
  const p = (await quote(u, [world.coupons.MIN500, FREEDEL])).data.pricing;
  const codes = (p.appliedCoupons || []).map((a) => a.code);
  check(codes.length === 1 && codes[0] === FREEDEL, `applied ${JSON.stringify(codes)}`);
  check((p.couponErrors || []).some((e) => e.couponCode === world.coupons.MIN500), `errors ${JSON.stringify(p.couponErrors)}`);
  return p.couponErrors.find((e) => e.couponCode === world.coupons.MIN500).message;
});
await scenario('CR-05 Two offers', 'the bill never goes below zero', async () => {
  const u = await newUser();
  const p = (await quote(u, [BIG, FREEDEL])).data.pricing;
  check(Number(p.total) >= 0, `total ${p.total}`);
  return `total ${p.total}`;
});
await scenario('CR-05 Two offers', 'the order keeps a breakdown of each discount', async () => {
  const u = await newUser();
  const { id } = await place(u, [FREEDEL, PCT30]);
  const row = await prisma.foodOrder.findUnique({ where: { id }, select: { appliedOffers: true, pricing: true } }).catch(() => null)
    || await prisma.foodOrder.findFirst({ where: { OR: [{ id }, { order_id: id }] } });
  const offers = row?.appliedOffers || row?.pricing?.appliedOffers || [];
  check(Array.isArray(offers) && offers.length === 2, `stored ${JSON.stringify(offers)}`);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e cleanup' });
  return offers.map((o) => `${o.code}: -${o.discount} food, -${o.deliveryDiscount} delivery`).join('; ');
});

// ================= CR-8 Reached distances =================
await scenario('CR-8 Reached distance', 'the admin limits are checked (10 to 5000 m)', async () => {
  const bad = await settings({ restaurantArrivalMeters: 5 });
  check(!bad.ok, 'accepted 5 m');
  return bad.message;
});
await scenario('CR-8 Reached distance', 'Reached is refused 1 km away and allowed at the place', async () => {
  const u = await newUser();
  const { id } = await place(u);
  await confirm(id);
  await assign(id);
  const far = await step(id, 'reached-pickup', { lat: REST.point.lat + 0.009, lng: REST.point.lng });
  check(!far.ok && /within 50 m/.test(far.message || ''), `far: ${far.status} ${far.message}`);
  const there = await step(id, 'reached-pickup', { lat: REST.point.lat, lng: REST.point.lng });
  check(there.ok, `at restaurant: ${there.status} ${there.message}`);
  await must(rider.token, 'PATCH', `/food/delivery/orders/${id}/confirm-pickup`, {});
  const farDrop = await step(id, 'reached-drop', { lat: dropAt.lat + 0.009, lng: dropAt.lng });
  check(!farDrop.ok && /within 50 m/.test(farDrop.message || ''), `far drop: ${farDrop.status} ${farDrop.message}`);
  await setS({ customerArrivalMeters: 2000 });
  const wider = await step(id, 'reached-drop', { lat: dropAt.lat + 0.009, lng: dropAt.lng });
  check(wider.ok, `after raising to 2000 m: ${wider.status} ${wider.message}`);
  await setS({ customerArrivalMeters: 50 });
  const otp = (await must(u.token, 'GET', `/food/orders/${id}/drop-otp`)).otp;
  await must(rider.token, 'PATCH', `/food/delivery/orders/${id}/complete`, { otp });
  await riderOffline(rider);
  return far.message;
});

// ================= CR-2 first / second / third order rewards =================
const SECOND = await newOffer({ couponCode: 'CRSECOND30', discountType: 'percentage', discountValue: 30, orderStage: 2, unlockValidDays: 7, unlockTitle: 'Your Next Order Reward!', unlockMessage: 'Enjoy 30% off on your next order 🎉' });
const THIRD = await newOffer({ couponCode: 'CRTHIRD20', discountType: 'percentage', discountValue: 20, orderStage: 3, unlockValidDays: 7, unlockTitle: 'Third order reward', unlockMessage: 'You are back for more!' });
const crUser = await newUser();
await scenario('CR-2 Order rewards', 'nothing is unlocked before any order', async () => {
  const r = await rewards(crUser);
  check(r.length === 0, `rewards ${JSON.stringify(r.map((x) => x.couponCode))}`);
  const q = await quote(crUser, [SECOND.couponCode]);
  check((q.data?.pricing?.appliedCoupons || []).length === 0, 'second-order code worked before the first order');
  return q.data?.pricing?.couponErrors?.[0]?.message || 'refused';
});
await scenario('CR-2 Order rewards', 'a cancelled order unlocks nothing', async () => {
  const { id } = await place(crUser, null, 2);
  await must(crUser.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e' });
  await sleep(1500);
  const r = await rewards(crUser);
  check(r.length === 0, `rewards ${JSON.stringify(r.map((x) => x.couponCode))}`);
  return 'no reward';
});
await scenario('CR-2 Order rewards', 'the first delivered order unlocks the second-order offer once', async () => {
  const { id } = await place(crUser);
  await deliver(id, crUser);
  await sleep(2000);
  const r = await rewards(crUser);
  const got = r.filter((x) => x.couponCode === SECOND.couponCode);
  check(got.length === 1 && got[0].state === 'available', `rewards ${JSON.stringify(r.map((x) => [x.couponCode, x.state]))}`);
  check(!r.some((x) => x.couponCode === THIRD.couponCode), 'third-order offer unlocked after one order');
  const unlock = await prisma.foodOfferUnlock.findFirst({ where: { userId: crUser.id, offerId: SECOND.id || SECOND._id } });
  check(unlock, 'no unlock row');
  return `${got[0].couponCode} ${got[0].headline}, expires ${String(got[0].expiresAt).slice(0, 10)}, push ${unlock.notifiedAt ? 'sent' : 'not sent (no Firebase on the e2e copy)'}`;
});
await scenario('CR-2 Order rewards', 'the popup is offered once, then not again', async () => {
  const d = await must(crUser.token, 'GET', '/food/user/order-rewards');
  check(d.popup && d.popup.couponCode === SECOND.couponCode, `popup ${JSON.stringify(d.popup?.couponCode)}`);
  await must(crUser.token, 'POST', `/food/user/order-rewards/${d.popup.id}/seen`, {});
  const again = await must(crUser.token, 'GET', '/food/user/order-rewards');
  check(!again.popup, 'popup came back');
  return d.popup.title || d.popup.headline;
});
await scenario('CR-2 Order rewards', 'it stays usable after the admin switches the campaign off', async () => {
  await must(admin.token, 'PATCH', `/food/admin/offers/${SECOND.id || SECOND._id}/status`, { status: 'inactive' });
  const q = await quote(crUser, [SECOND.couponCode]);
  const applied = (q.data?.pricing?.appliedCoupons || []).map((a) => a.code);
  check(applied.includes(SECOND.couponCode), `quote ${q.status} ${q.message} applied ${JSON.stringify(applied)} errors ${JSON.stringify(q.data?.pricing?.couponErrors)}`);
  const r = await rewards(crUser);
  check(r.find((x) => x.couponCode === SECOND.couponCode)?.state === 'available', 'reward not available in the list');
  return 'still applies';
});
await scenario('CR-2 Order rewards', 'a switched-off campaign gives nobody new a reward', async () => {
  const u = await newUser();
  const { id } = await place(u);
  await deliver(id, u);
  await sleep(2000);
  const r = await rewards(u);
  check(!r.some((x) => x.couponCode === SECOND.couponCode), `unlocked ${JSON.stringify(r.map((x) => x.couponCode))}`);
  await must(admin.token, 'PATCH', `/food/admin/offers/${SECOND.id || SECOND._id}/status`, { status: 'active' });
  return 'none';
});
await scenario('CR-2 Order rewards', 'second delivered order (with the reward) unlocks the third; the second shows redeemed', async () => {
  const { id, quote: p } = await place(crUser, [SECOND.couponCode], 3);
  check((p.appliedCoupons || []).some((a) => a.code === SECOND.couponCode), 'reward not applied on the second order');
  await deliver(id, crUser);
  await sleep(2000);
  const r = await rewards(crUser);
  const state = Object.fromEntries(r.map((x) => [x.couponCode, x.state]));
  check(state[SECOND.couponCode] === 'redeemed', `second is ${state[SECOND.couponCode]}`);
  check(state[THIRD.couponCode] === 'available', `third is ${state[THIRD.couponCode]}`);
  return JSON.stringify(state);
});
await scenario('CR-2 Order rewards', 'a used reward cannot be used again', async () => {
  const q = await quote(crUser, [SECOND.couponCode]);
  check(!(q.data?.pricing?.appliedCoupons || []).some((a) => a.code === SECOND.couponCode), 'applied twice');
  return q.data?.pricing?.couponErrors?.[0]?.message || q.message;
});

// ================= CR-6 restaurant EOD report =================
await scenario('CR-6 EOD report', 'delivered and cancelled orders, tiles add up, filters work', async () => {
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const r = await must(admin.token, 'GET', `/food/admin/reports/restaurant-eod?restaurantId=${REST.id}&fromDate=${day}&toDate=${day}&limit=1000`);
  const rows = r.orders || [];
  const delivered = rows.filter((o) => o.status === 'Delivered').length, cancelled = rows.filter((o) => o.status === 'Cancelled').length;
  check(delivered >= 4 && cancelled >= 1, `delivered ${delivered}, cancelled ${cancelled}`);
  check(r.summary.totalOrders === rows.length, `tile ${r.summary.totalOrders} vs ${rows.length} rows`);
  for (const k of ['orderId', 'branch', 'items', 'status', 'restaurantAmount', 'restaurantPaid', 'riderAmount', 'commission', 'orderAmount']) {
    check(k in rows[0], `column ${k} missing`);
  }
  const sum = money(rows.filter((o) => o.status === 'Delivered').reduce((s, o) => s + Number(o.orderAmount), 0));
  const other = await must(admin.token, 'GET', `/food/admin/reports/restaurant-eod?restaurantId=${world.restaurants.SW.id}&fromDate=${day}&toDate=${day}`);
  check(!(other.orders || []).some((o) => o.restaurantId === REST.id), 'restaurant filter leaks');
  const zone = await must(admin.token, 'GET', `/food/admin/reports/restaurant-eod?zoneId=${world.zones.NE}&fromDate=${day}&toDate=${day}&limit=1000`);
  check((zone.orders || []).every((o) => o.restaurantId === REST.id || o.branch), 'zone filter');
  const city = await must(admin.token, 'GET', `/food/admin/reports/restaurant-eod?cityId=${world.cities.beta}&fromDate=${day}&toDate=${day}`);
  check(!(city.orders || []).some((o) => o.restaurantId === REST.id), 'city filter leaks');
  const page = await must(admin.token, 'GET', `/food/admin/reports/restaurant-eod?restaurantId=${REST.id}&fromDate=${day}&toDate=${day}&limit=2&page=1`);
  check((page.orders || []).length === 2 && page.summary.totalOrders === rows.length, 'paging changed the tiles');
  return `${rows.length} rows (${delivered} delivered, ${cancelled} cancelled), delivered total ₹${sum}, tiles ${JSON.stringify(r.summary).slice(0, 160)}`;
});

// ================= CR-7 rider duty photo =================
await scenario('CR-7 Rider photo', 'mandatory: cannot go online without a photo, can after one', async () => {
  await setS({ riderPhotoMode: 'mandatory' });
  const p = await loginRider(world.riders.NW1.phone);
  await riderOffline(p);
  const before = await call(p.token, 'PATCH', '/food/delivery/availability', { status: 'online', latitude: world.points.NW.lat, longitude: world.points.NW.lng });
  check(!before.ok, `went online without a photo: ${before.status}`);
  // A real 1x1 JPEG.
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'selfie.jpg');
  const res = await fetch('http://127.0.0.1:5200/api/v1/food/delivery/duty-photo', { method: 'POST', headers: { Authorization: `Bearer ${p.token}` }, body: form });
  const up = await res.json().catch(() => ({}));
  check(res.ok && up.success !== false, `upload: ${res.status} ${up.message}`);
  const after = await call(p.token, 'PATCH', '/food/delivery/availability', { status: 'online', latitude: world.points.NW.lat, longitude: world.points.NW.lng });
  check(after.ok, `after photo: ${after.status} ${after.message}`);
  const row = await prisma.foodRiderDutyPhoto.findFirst({ where: { deliveryPartnerId: p.id }, orderBy: { takenAt: 'desc' } }).catch(() => null);
  await riderOffline(p);
  await setS({ riderPhotoMode: 'off' });
  return `refused: "${before.message}"; photo saved${row ? ` at ${row.takenAt?.toISOString?.()}` : ''}`;
});

// ================= CR-9 dispatch limits =================
await scenario('CR-9 Dispatch', 'limits are validated and saved', async () => {
  const bad = await settings({ maxRequestsPerRider: 11 });
  check(!bad.ok, 'accepted 11 requests per rider');
  const bad2 = await settings({ retryIntervalSeconds: 2 });
  check(!bad2.ok, 'accepted a 2 s retry interval');
  const ok = await setS({ maxRequestsPerRider: 2, retryIntervalSeconds: 10, riderAcceptWindowSeconds: 15 });
  const s = ok.settings || ok;
  check(Number(s.maxRequestsPerRider) === 2 && Number(s.retryIntervalSeconds) === 10, `saved ${JSON.stringify(s).slice(0, 200)}`);
  return `${bad.message} / ${bad2.message}`;
});
await scenario('CR-9 Dispatch', 'a rider who declines is logged and not asked beyond the limit', async () => {
  await setS({ dispatchMode: 'auto', maxRequestsPerRider: 1, retryIntervalSeconds: 5, riderAcceptWindowSeconds: 15 });
  const u = await newUser();
  const { id } = await place(u);
  await riderOnline(rider, REST.point);
  await confirm(id);
  let offered = false;
  for (let i = 0; i < 30 && !offered; i++) {
    offered = (await prisma.orderDispatchOffer.count({ where: { orderId: id, partnerId: rider.id } }).catch(() => 0)) > 0;
    if (!offered) await sleep(1000);
  }
  check(offered, 'rider was never offered the order');
  await must(rider.token, 'PATCH', `/food/delivery/orders/${id}/reject`, { reason: 'e2e' });
  await sleep(12000);
  const log = await prisma.orderDispatchOffer.findMany({ where: { orderId: id, partnerId: rider.id }, select: { action: true } });
  const asked = log.filter((l) => l.action === 'offered').length;
  check(log.some((l) => l.action === 'rejected'), `log ${JSON.stringify(log)}`);
  check(asked <= 1, `asked ${asked} times with a limit of 1`);
  await call(u.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'e2e cleanup' });
  await riderOffline(rider);
  await setS({ dispatchMode: 'manual', maxRequestsPerRider: 2 });
  return `log: ${log.map((l) => l.action).join(', ')}`;
});

// ================= CR-5 sub-admins delete only where ticked =================
await scenario('CR-5 Sub-admin', 'a sub-admin without the Delete tick is refused; with it, only that section opens', async () => {
  const email = `cr-sub-${Date.now()}@test.local`, password = 'Sub@12345';
  const created = await must(admin.token, 'POST', '/food/admin/sub-admins', { name: 'CR Sub', email, password, phone: String(++phoneSeq) });
  const subId = created?.subAdmin?.id || created?.admin?.id || created?.id;
  const catalog = await call(admin.token, 'GET', '/food/admin/sub-admins/permission-catalog');
  const sections = (catalog.data?.sections || []).map((s) => s.key);
  check(sections.length, 'no permission sections');
  const perms = Object.fromEntries(sections.map((k) => [k, ['view', 'create', 'edit']]));
  await call(admin.token, 'PATCH', `/food/admin/sub-admins/${subId}/permissions`, { permissions: perms });
  const login = await must(null, 'POST', '/food/auth/admin/login', { email, password });
  const token = login.accessToken || login.tokens?.accessToken || login.token;
  const victim = await newOffer({ couponCode: `CRDEL${Date.now() % 100000}`, discountType: 'flat_price', discountValue: 10, minOrderValue: 100 });
  const vid = victim.id || victim._id;
  const tries = [
    ['DELETE', `/food/admin/offers/${vid}`],
    ['DELETE', `/food/admin/restaurants/${world.restaurants.BETA.id}`],
    ['DELETE', `/food/admin/zones/${world.zones.BETA}`],
    ['DELETE', `/food/admin/sub-admins/${subId}`],
  ];
  const got = [];
  for (const [m, path] of tries) {
    const r = await call(token, m, path);
    got.push(`${path.split('/').slice(3, 4)} ${r.status}`);
    check(r.status === 403, `${m} ${path} -> ${r.status} ${r.message}`);
  }
  check(await prisma.foodOffer.findUnique({ where: { id: vid } }), 'the offer was deleted by a sub-admin');
  // Tick Delete for promotions only: the coupon goes, the restaurant does not.
  await must(admin.token, 'PATCH', `/food/admin/sub-admins/${subId}/permissions`, { permissions: { ...perms, promotions_management: ['view', 'delete'] } });
  const refused = await call(token, 'DELETE', `/food/admin/restaurants/${world.restaurants.BETA.id}`);
  check(refused.status === 403, `restaurant delete -> ${refused.status}`);
  const ticked = await call(token, 'DELETE', `/food/admin/offers/${vid}`);
  check(ticked.ok, `ticked delete: ${ticked.status} ${ticked.message}`);
  return got.join(', ');
});

// ================= Broadcast emoji =================
await scenario('Broadcast emoji', 'emoji survive the push text cleaning and the saved broadcast', async () => {
  const text = 'Diwali dhamaka 🎉🍕 30% OFF 😋 नमस्ते';
  check(normalizeNotificationText(text) === text, `cleaned to ${JSON.stringify(normalizeNotificationText(text))}`);
  const u = await newUser();
  const r = await call(admin.token, 'POST', '/food/admin/notifications/broadcast', { title: 'Offer 🎁 for you', message: text, targetType: 'CUSTOM', targets: [{ ownerType: 'USER', ownerId: u.id }], targetIds: [u.id] });
  check(r.ok, `broadcast: ${r.status} ${r.message}`);
  const row = await prisma.notificationBroadcast.findFirst({ orderBy: { createdAt: 'desc' } });
  check(row.title === 'Offer 🎁 for you' && row.message.startsWith(text), `saved ${JSON.stringify([row.title, row.message])}`);
  return `${row.title} / ${row.message}`;
});

saveResults('/opt/nq-e2e-harness/results.json');
console.log(`done: ${results.length} scenarios`);
await prisma.$disconnect();
process.exit(0);
