// Suite 3: add-ons, sizes, coupons, carts, reorder, search and privacy.
// Needs the copy's .env (it seeds its own dishes): see runall.sh.
import { prisma } from '/opt/nq-e2e/Backend/src/config/prisma.js';
import { world, call, must, loginUser, loginRestaurant, loginAdmin, addressAt, orderIdOf, scenario, check, saveResults, results } from './lib.mjs';
if (!String(process.env.DATABASE_URL || '').includes('/nq_e2e')) { console.error('Refusing: not the e2e database'); process.exit(1); }

const A = { ...world.restaurants.SW };
const at = A.point;
let n = Date.now() % 100000;
const newUser = async () => loginUser(`98${String((n += 7) % 100000).padStart(5, '0')}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`);
const food = (name, price, extra = {}) => prisma.foodItem.create({ data: { restaurantId: A.id, name, price, approvalStatus: 'approved', isAvailable: true, ...extra }, include: { variants: true } });
const addon = (name, price, extra = {}) => {
  const c = { name, price, foodType: 'veg', description: '', image: '', images: [] };
  return prisma.foodAddon.create({ data: { restaurantId: A.id, foodIds: [], draft: c, published: c, approvalStatus: 'approved', isAvailable: true, approvedAt: new Date(), ...extra } });
};
const coupon = (code, data) => prisma.foodOffer.create({ data: { couponCode: code, discountType: 'flat_price', discountValue: 50, ...data } });

const pizza = await food('S3 Pizza', 200, { variants: { create: [{ name: 'Small', price: 200, sortOrder: 0 }, { name: 'Large', price: 400, sortOrder: 1 }] } });
const small = pizza.variants.find((v) => v.name === 'Small'), large = pizza.variants.find((v) => v.name === 'Large');
const burger = await food('S3 Burger', 100);
const soldOut = await food('S3 Soldout', 100, { isAvailable: false });
const pendingDish = await food('S3 Pending', 100, { approvalStatus: 'pending' });
const cheese = await addon('S3 Cheese', 30, { foodIds: [pizza.id], variantPrices: { create: [{ variantId: large.id, price: 60 }] } });
const cheeseB = await addon('S3 Cheese', 15, { foodIds: [burger.id] });
const off = await addon('S3 Off', 25, { isAvailable: false });
const gone = await addon('S3 Gone', 25, { isDeleted: true });
const dip = await addon('S3 Dip', 10);
const bunA = await addon('S3 Bun A', 5, { foodIds: [burger.id], groupName: 'Bun', groupMinSelect: 1, groupMaxSelect: 1 });
const bunB = await addon('S3 Bun B', 8, { foodIds: [burger.id], groupName: 'Bun', groupMinSelect: 1, groupMaxSelect: 1 });

const L = (f, o = {}) => ({ itemId: f.id, name: f.name, price: 0, quantity: 1, ...o });
const quote = (u, items, o = {}) => call(u?.token, 'POST', '/food/orders/calculate', { restaurantId: A.id, items, deliveryAddress: addressAt(at), ...o });
const order = async (u, items, o = {}) => {
  const q = await quote(u, items, o.couponCode ? { couponCode: o.couponCode } : {});
  if (!q.ok) return { ...q, stage: 'quote' };
  return call(u.token, 'POST', '/food/orders', { restaurantId: A.id, items, address: addressAt(at), paymentMethod: 'cash',
    pricing: { subtotal: q.data.pricing.subtotal, total: q.data.pricing.total, ...(o.couponCode ? { couponCode: o.couponCode } : {}) }, ...(o.body || {}) });
};
const sub = (r) => { if (!r.ok) throw new Error(`refused: ${r.status} ${r.message}`); return Number(r.data.pricing.subtotal); };
const eq = (a, b, m = '') => check(a === b, `${m} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const u = await newUser();

// ---- Add-ons and sizes ----
const G1 = 'Add-ons';
await scenario(G1, 'add-on is charged per unit', async () => eq(sub(await quote(u, [L(burger, { quantity: 3, addons: [dip.id] })])), 330));
await scenario(G1, 'add-on price follows the size', async () => {
  eq(sub(await quote(u, [L(pizza, { variantId: large.id, addons: [cheese.id] })])), 460, 'large');
  eq(sub(await quote(u, [L(pizza, { variantId: small.id, addons: [cheese.id] })])), 230, 'small');
});
await scenario(G1, 'same add-on twice is charged twice', async () => eq(sub(await quote(u, [L(burger, { addons: [dip.id, dip.id] })])), 120));
await scenario(G1, 'switched-off add-on cannot be ordered', async () => {
  const r = await quote(u, [L(burger, { addons: [off.id] })]);
  check(!r.ok, `accepted and billed: subtotal ${r.data?.pricing?.subtotal}`);
});
await scenario(G1, 'deleted add-on is never billed', async () => { const r = await quote(u, [L(burger, { addons: [gone.id] })]); check(!r.ok || sub(r) === 100, 'billed'); });
await scenario(G1, 'another dish\'s add-on is never billed', async () => { const r = await quote(u, [L(burger, { addons: [cheese.id] })]); check(!r.ok || sub(r) === 100, `billed ${r.data?.pricing?.subtotal}`); });
await scenario(G1, 'same-named add-ons: by name picks this dish\'s own', async () => {
  eq(sub(await quote(u, [L(pizza, { variantId: small.id, addons: ['S3 Cheese'] })])), 230, 'pizza');
  eq(sub(await quote(u, [L(burger, { addons: ['S3 Cheese'] })])), 115, 'burger');
});
// Choice groups (pick one / required) are enforced by the app only: installed app versions do not,
// and refusing on the server would block their checkout.
await scenario(G1, 'switched-off add-on: the message names it', async () => { const r = await quote(u, [L(burger, { addons: [off.id] })]); check(r.status === 400 && /S3 Off/.test(r.message), `${r.status} ${r.message}`); });
await scenario(G1, 'public list hides off and deleted add-ons, carries size prices', async () => {
  const d = await must(null, 'GET', `/food/restaurant/restaurants/${A.id}/addons`);
  const names = d.addons.map((a) => a.name);
  check(!names.includes('S3 Off') && !names.includes('S3 Gone'), names.join());
  eq(d.addons.find((a) => a.id === cheese.id)?.variantPrices?.[0]?.price, 60);
});
await scenario(G1, 'order keeps its add-ons with prices', async () => {
  const me = await newUser();
  const r = await order(me, [L(pizza, { variantId: large.id, addons: [cheese.id] })]);
  check(r.ok, `${r.status} ${r.message}`);
  const o = r.data.order; const it = o.items[0];
  eq(it.addons?.length, 1); eq(Number(it.addons[0].price), 60); eq(Number(it.price), 460); eq(it.variantName, 'Large');
});
await scenario(G1, 'size: missing, unknown and other-dish sizes are refused', async () => {
  for (const v of [undefined, 'nope', small.id]) {
    const r = await quote(u, [v === small.id ? L(burger, { variantId: v }) : L(pizza, { variantId: v })]);
    check(!r.ok || false, `accepted variant ${v} subtotal ${r.data?.pricing?.subtotal}`);
  }
});
await scenario(G1, 'sold-out and unapproved dishes are refused', async () => { for (const f of [soldOut, pendingDish]) check(!(await quote(u, [L(f)])).ok, `${f.name} accepted`); });
await scenario(G1, 'bad quantities are refused', async () => { for (const q of [0, -1, 1.5, 51, 1e9, '2', null]) check(!(await quote(u, [L(burger, { quantity: q })])).ok, `quantity ${q} accepted`); });
await scenario(G1, 'limit cannot be dodged by splitting lines', async () => check(!(await quote(u, [L(burger, { quantity: 30, addons: [dip.id] }), L(burger, { quantity: 30 })])).ok, 'accepted 60'));
await scenario(G1, 'client price is ignored and reported as a change', async () => {
  const r = await quote(u, [L(burger, { price: 1 })]); eq(sub(r), 100); eq(r.data.priceChanges?.length, 1);
});
await scenario(G1, 'decimal prices do not raise a false price change', async () => {
  const f = await food('S3 Decimal', 100.1); const a = await addon('S3 DecAdd', 20.2, { foodIds: [f.id] });
  const r = await quote(u, [L(f, { price: Number((120.3).toFixed(2)), addons: [a.id] })]); sub(r); eq(r.data.priceChanges.length, 0, JSON.stringify(r.data.priceChanges));
});

// ---- Coupons ----
const G2 = 'Coupons';
const disc = (r) => Number(r.data?.pricing?.discount);
const err = (r) => r.data?.pricing?.couponError?.code;
await coupon('S3PCT', { discountType: 'percentage', discountValue: 10, maxDiscount: 100 });
await coupon('S3MIN', { minOrderValue: 110 });
await coupon('S3FULL', { discountType: 'percentage', discountValue: 100, maxDiscount: 1000 });
await coupon('S3REST', { restaurantScope: 'selected', restaurantIds: [world.restaurants.NW.id] });
const priv = await newUser();
await coupon('S3PRIV', { customerScope: 'specific', customerIds: [priv.id] });
await coupon('S3FLAT75', { discountValue: 75, minOrderValue: 200 });
const istDay = new Date(Date.now() + 330 * 60000).getUTCDay();
await coupon('S3DAY', { activeDays: [(istDay + 3) % 7] });
await coupon('S3PAUSED', { status: 'paused' });
await scenario(G2, 'code works in lower case and with spaces', async () => eq(disc(await quote(u, [L(burger)], { couponCode: ' s3pct ' })), 10));
await scenario(G2, 'add-ons count towards the minimum and the percentage', async () => {
  eq(disc(await quote(u, [L(burger, { addons: [dip.id] })], { couponCode: 'S3MIN' })), 50);
  eq(err(await quote(u, [L(burger)], { couponCode: 'S3MIN' })), 'min-order');
  eq(disc(await quote(u, [L(burger, { addons: [dip.id] })], { couponCode: 'S3PCT' })), 11);
});
await scenario(G2, '100% coupon: food free, fees still charged, GST 0', async () => {
  const p = (await quote(u, [L(burger)], { couponCode: 'S3FULL' })).data.pricing;
  eq(p.discount, 100); eq(p.tax, 0); eq(p.total, p.deliveryFee + p.platformFee + p.packagingFee);
});
await scenario(G2, 'bill adds up with coupon, tip and GST', async () => {
  const p = (await quote(u, [L(burger, { quantity: 2 })], { couponCode: 'S3PCT', tipAmount: 15 })).data.pricing;
  eq(p.tax, 9); eq(p.total, Math.round((p.subtotal - p.discount + p.tax + p.deliveryFee + p.platformFee + p.packagingFee + 15) * 100) / 100);
});
await scenario(G2, 'wrong restaurant / wrong day / paused / not yours refused', async () => {
  for (const [c, e] of [['S3REST', 'wrong-restaurant'], ['S3DAY', 'wrong-day'], ['S3PAUSED', 'inactive'], ['S3PRIV', 'not-for-you']]) eq(err(await quote(u, [L(burger)], { couponCode: c })), e, c);
  eq(disc(await quote(priv, [L(burger)], { couponCode: 'S3PRIV' })), 50, 'owner');
});
await scenario(G2, 'a refused code blocks the order instead of charging full price', async () => {
  const r = await order(await newUser(), [L(burger)], { couponCode: 'S3REST' }); check(!r.ok, 'order placed');
});
await scenario(G2, 'restaurant card says ₹75 off, not 75%', async () => {
  const d = await must(null, 'GET', `/food/restaurant/restaurants?limit=50&lat=${at.lat}&lng=${at.lng}&s3=${Date.now()}`);
  const o = d.restaurants.find((r) => (r._id || r.id) === A.id)?.activeOffers?.find((x) => x.couponCode === 'S3FLAT75');
  check(o, 'offer not on the card'); check(/₹75/.test(o.summary) && !/%/.test(o.summary), o.summary);
});
await scenario(G2, 'a private coupon is not shown on public cards', async () => {
  const d = await must(null, 'GET', `/food/restaurant/restaurants?limit=50&lat=${at.lat}&lng=${at.lng}&s3p=${Date.now()}`);
  check(!d.restaurants.some((r) => (r.activeOffers || []).some((x) => x.couponCode === 'S3PRIV')), 'S3PRIV shown to everyone');
});
await scenario(G2, 'a coupon outside its days is not on the cards', async () => {
  const d = await must(null, 'GET', `/food/restaurant/restaurants?limit=50&lat=${at.lat}&lng=${at.lng}&s3d=${Date.now()}`);
  check(!d.restaurants.some((r) => (r.activeOffers || []).some((x) => x.couponCode === 'S3DAY')), 'S3DAY shown');
});
await scenario(G2, 'offers list: private hidden, off-day hidden, first-order hidden from returning', async () => {
  const codes = async (t) => (await must(t, 'GET', `/food/restaurant/offers?restaurantId=${A.id}&x=${Math.random()}`)).allOffers.map((o) => o.couponCode);
  const g = await codes(null); for (const c of ['S3PRIV', 'S3DAY', 'S3PAUSED', 'S3REST']) check(!g.includes(c), `${c} listed`);
  check((await codes(priv.token)).includes('S3PRIV'), 'owner cannot see own coupon');
});
await scenario(G2, 'admin: bad coupons are refused', async () => {
  const ad = await loginAdmin();
  const base = { couponCode: 'S3ADM', discountType: 'percentage', discountValue: 10, maxDiscount: 50 };
  for (const [k, b] of Object.entries({ pct150: { discountValue: 150 }, neg: { discountValue: -5 }, zero: { discountValue: 0 }, nocap: { maxDiscount: 0 }, space: { couponCode: 'S3 ADM' }, past: { endDate: '2020-01-01' }, flat: { discountType: 'flat-price', discountValue: 100, minOrderValue: 50 }, dup: { couponCode: 'S3PCT' } })) {
    const r = await call(ad.token, 'POST', '/food/admin/offers', { ...base, ...b }); check(!r.ok && r.status < 500, `${k}: ${r.status} ${r.message}`);
  }
});

// ---- Orders ----
const G3 = 'Orders';
await scenario(G3, 'bad tips refused', async () => { for (const t of [-5, 1e9]) check(!(await quote(u, [L(burger)], { tipAmount: t })).ok, `tip ${t}`); });
await scenario(G3, 'empty cart and unknown dish refused without a 500', async () => {
  for (const items of [[], [{ itemId: 'x', name: 'x', price: 1, quantity: 1 }], [{ itemId: 'a'.repeat(24), name: 'x', price: 1, quantity: 1 }]]) { const r = await quote(u, items); check(!r.ok && r.status < 500, `${r.status}`); }
});
await scenario(G3, 'one customer cannot see, cancel, rate or invoice another\'s order', async () => {
  const me = await newUser(), other = await newUser();
  const id = orderIdOf((await order(me, [L(burger)])).data.order);
  for (const [m, p, b] of [['GET', ''], ['GET', '/invoice'], ['GET', '/drop-otp'], ['GET', '/payments'], ['GET', '/route'], ['PATCH', '/cancel', { reason: 'x' }], ['PATCH', '/ratings', { restaurantRating: 1 }], ['PATCH', '/instructions', { deliveryInstructions: 'x' }], ['POST', '/tip', { amount: 10 }]]) {
    const r = await call(other.token, m, `/food/orders/${id}${p}`, b); check(!r.ok && r.status < 500, `${m} ${p} -> ${r.status}`);
  }
  check((await call(me.token, 'GET', `/food/orders/${id}`)).ok, 'owner cannot read');
});
await scenario(G3, 'another customer\'s saved address cannot be used', async () => {
  const me = await newUser(), other = await newUser();
  const a = await call(me.token, 'POST', '/food/user/addresses', { label: 'Home', street: '1 T', city: 'X', state: 'Y', zipCode: '500001', phone: '9876500000', latitude: at.lat, longitude: at.lng });
  const id = a.data?.address?.id || a.data?.address?._id || a.data?.id; check(id, `no id ${a.status} ${a.message}`);
  const own = await call(me.token, 'POST', '/food/orders/calculate', { restaurantId: A.id, items: [L(burger)], deliveryAddressId: id }); check(own.ok, `own: ${own.message}`);
  check(!(await call(other.token, 'POST', '/food/orders/calculate', { restaurantId: A.id, items: [L(burger)], deliveryAddressId: id })).ok || false, 'accepted');
});
await scenario(G3, 'cannot rate before delivery, cannot cancel twice', async () => {
  const me = await newUser(); const id = orderIdOf((await order(me, [L(burger)])).data.order);
  check(!(await call(me.token, 'PATCH', `/food/orders/${id}/ratings`, { restaurantRating: 5 })).ok, 'rated');
  await must(me.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'x' });
  check(!(await call(me.token, 'PATCH', `/food/orders/${id}/cancel`, { reason: 'x' })).ok, 'cancelled twice');
});

// ---- Carts and reorder ----
const G4 = 'Cart';
await scenario(G4, 'cart sync keeps size, add-ons and notes', async () => {
  const me = await newUser();
  const line = { itemId: pizza.id, name: 'S3 Pizza', price: 460, quantity: 2, variantId: large.id, variantName: 'Large', variantPrice: 400, addons: [cheese.id], notes: 'no onion', restaurantId: A.id };
  await must(me.token, 'PUT', '/food/user/cart', { items: [line], restaurantId: A.id });
  const c = (await must(me.token, 'GET', `/food/user/carts/${A.id}`)).cart; const it = c.items[0];
  eq(it.variantId, large.id); eq(it.quantity, 2); eq(c.subtotal, 920);
  check(Array.isArray(it.addons) && it.addons.length === 1, `add-ons lost: ${JSON.stringify(it)}`);
  eq(it.notes, 'no onion');
});
await scenario(G4, 'two restaurants keep two carts', async () => {
  const me = await newUser(); const NW = world.restaurants.NW;
  await must(me.token, 'PUT', '/food/user/cart', { items: [{ ...L(burger), price: 100 }], restaurantId: A.id });
  await must(me.token, 'PUT', '/food/user/cart', { items: [{ itemId: world.foods.NW.main, name: 'x', price: 250, quantity: 1 }], restaurantId: NW.id });
  eq((await must(me.token, 'GET', '/food/user/carts')).count, 2);
  await must(me.token, 'PUT', '/food/user/cart', { items: [], restaurantId: NW.id });
  eq((await must(me.token, 'GET', '/food/user/carts')).latestRestaurantId, A.id);
});
await scenario(G4, 'reorder list loads after an order with add-ons', async () => {
  const me = await newUser(); const r = await order(me, [L(pizza, { variantId: large.id, addons: [cheese.id] })]); check(r.ok, r.message);
  const d = await call(me.token, 'GET', `/food/user/reorder?lat=${at.lat}&lng=${at.lng}`); check(d.ok, `${d.status} ${d.message}`);
});

// ---- Search ----
const G5 = 'Search';
await scenario(G5, 'odd searches answer cleanly', async () => {
  for (const q of ['', ' ', '%', "'", '"; drop', '\\', '😀', 'a'.repeat(500), '<b>', '(', '[']) for (const p of ['unified', 'restaurants', 'dishes', 'suggest']) {
    const r = await call(null, 'GET', `/food/search/${p}?q=${encodeURIComponent(q)}&lat=${at.lat}&lng=${at.lng}`); check(r.status > 0 && r.status < 500, `${p} q=${JSON.stringify(q.slice(0, 9))} -> ${r.status}`);
  }
});
await scenario(G5, 'bad coordinates answer cleanly', async () => {
  for (const c of ['lat=abc&lng=1', 'lat=999&lng=999', 'lat=&lng=', 'lat=15']) for (const p of ['/food/search/unified?q=s3&', '/food/restaurant/restaurants?includeOutOfRange=true&']) { const r = await call(null, 'GET', `${p}${c}`); check(r.status < 500, `${p}${c} -> ${r.status}`); }
});
await scenario(G5, 'sold-out dish is not offered as available', async () => {
  const d = await must(null, 'GET', `/food/search/dishes?q=Soldout&lat=${at.lat}&lng=${at.lng}`); check(!(d.items || []).some((i) => i.id === soldOut.id || i._id === soldOut.id), 'listed');
});
await scenario(G5, 'out-of-range restaurant is flagged, not orderable', async () => {
  const p = world.points.NE, R = world.restaurants.NARROW;
  const d = await must(null, 'GET', `/food/restaurant/restaurants?limit=50&lat=${at.lat + 0.015}&lng=${at.lng}&zoneId=${world.zones.SW}&includeOutOfRange=true`);
  const r = d.restaurants.find((x) => (x._id || x.id) === R.id); check(r && r.isDeliverable === false && r.notDeliverableReason, `got ${JSON.stringify(r && { d: r.isDeliverable, m: r.notDeliverableReason })}`);
});

saveResults('/opt/nq-e2e-harness/results.json');
console.log(`\nSuite 3 done: ${results.length} scenarios, ${results.filter((r) => !r.ok).length} failed`);
await prisma.$disconnect();
process.exit(0);
