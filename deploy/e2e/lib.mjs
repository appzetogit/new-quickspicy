// E2E harness: drives the private backend copy (127.0.0.1:5200 / socket 5201)
// the way the apps do -- HTTP for actions, Socket.IO for live events.
import fs from 'node:fs';
import { io } from 'socket.io-client';

export const API = 'http://127.0.0.1:5200/api/v1';
export const SOCKET = 'http://127.0.0.1:5201';
export const world = JSON.parse(fs.readFileSync('/opt/nq-e2e-harness/world.json', 'utf8'));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function call(token, method, path, body) {
  // A refused connection (the API restarting) is an answer too, not a crash.
  let res;
  try {
    res = await fetch(API + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    return { status: 0, ok: false, data: null, message: `network: ${err?.cause?.code || err.message}`, raw: null };
  }
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, ok: res.ok && json?.success !== false, data: json?.data, message: json?.message, raw: json };
}

/** Like call, but throws with the server's message unless it succeeds. */
export async function must(token, method, path, body) {
  const r = await call(token, method, path, body);
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${r.message || ''}`);
  return r.data;
}

// ---- logins (fixed OTP on this private copy) ----
const tokenOf = (d) => d?.accessToken || d?.tokens?.accessToken || d?.token;
export async function loginUser(phone, name = 'E2E Customer') {
  await must(null, 'POST', '/food/auth/user/request-otp', { phone });
  const d = await must(null, 'POST', '/food/auth/user/verify-otp', { phone, otp: '1234', name });
  return { token: tokenOf(d), id: d?.user?.id || d?.user?._id, phone };
}
export async function loginRider(phone) {
  await must(null, 'POST', '/food/auth/delivery/request-otp', { phone });
  const d = await must(null, 'POST', '/food/auth/delivery/verify-otp', { phone, otp: '1234' });
  return { token: tokenOf(d), id: d?.user?.id || d?.user?._id || d?.deliveryPartner?.id, phone };
}
export async function loginRestaurant(phone) {
  await must(null, 'POST', '/food/auth/restaurant/request-otp', { phone });
  const d = await must(null, 'POST', '/food/auth/restaurant/verify-otp', { phone, otp: '1234' });
  return { token: tokenOf(d), id: d?.user?.id || d?.restaurant?.id || d?.user?._id, phone };
}
export async function loginAdmin() {
  const d = await must(null, 'POST', '/food/auth/admin/login', { email: world.admin.email, password: world.admin.password });
  return { token: tokenOf(d), id: d?.user?.id || d?.admin?.id };
}

// ---- live events ----
/** A socket that records every event it gets: events.of('new_order'). */
export function listen(token, label) {
  const socket = io(SOCKET, { auth: { token }, transports: ['websocket'], reconnection: false });
  const events = [];
  socket.onAny((name, payload) => events.push({ name, payload, at: Date.now() }));
  const ready = new Promise((resolve, reject) => {
    socket.on('connect', resolve);
    socket.on('connect_error', (e) => reject(new Error(`${label} socket: ${e.message}`)));
  });
  return {
    socket, events, ready, label,
    of: (name) => events.filter((e) => e.name === name),
    /** Waits for an event matching `test`, up to ms. */
    async wait(name, test = () => true, ms = 30000) {
      const end = Date.now() + ms;
      for (;;) {
        const hit = events.find((e) => e.name === name && test(e.payload || {}));
        if (hit) return hit;
        if (Date.now() > end) return null;
        await sleep(200);
      }
    },
    close: () => socket.close(),
  };
}

// ---- actors ----
export const orderIdOf = (o) => String(o?._id || o?.id || o?.orderId || '');
export const sameOrder = (id) => (p) => [p.orderId, p.orderMongoId, p._id, p.id, p.order?._id, p.order?.id].map(String).includes(String(id));

export async function riderOnline(rider, point) {
  return must(rider.token, 'PATCH', '/food/delivery/availability', { status: 'online', latitude: point.lat, longitude: point.lng });
}
export async function riderOffline(rider) {
  return call(rider.token, 'PATCH', '/food/delivery/availability', { status: 'offline' });
}

/** A delivery address the order API accepts, at a point. */
export const addressAt = (p, extra = {}) => ({
  label: 'Home', fullName: 'E2E Customer', street: '1 Test Street', city: 'E2E Alpha', state: 'Test', zipCode: '500001',
  phone: '9876500000', location: { type: 'Point', coordinates: [p.lng, p.lat] }, ...extra,
});

/** Quote, then place with the quoted bill -- the app's checkout. */
export async function placeOrder(user, { restaurant, food, qty = 1, at, paymentMethod = 'cash', coupon, tip, useWallet } = {}) {
  const q = await quote(user, { restaurant, food, qty, at, coupon });
  if (!q.ok) return { ...q, stage: 'quote' };
  const p = q.data?.pricing || {};
  // The cart lines as the quote priced them (name and price are required).
  const quoted = (q.data?.items || []).map((i) => ({
    itemId: String(i.itemId || i.foodId || i.id || food),
    name: String(i.name || 'Item'),
    price: Number(i.price) || 0,
    quantity: Number(i.quantity) || qty,
  }));
  const body = {
    restaurantId: restaurant.id,
    items: quoted.length ? quoted : [{ itemId: food, name: 'Item', price: 0, quantity: qty }],
    address: addressAt(at),
    paymentMethod,
    pricing: {
      subtotal: Number(p.subtotal) || 0, total: Number(p.total) || 0,
      ...(coupon ? { couponCode: coupon } : {}),
    },
    ...(tip ? { tipAmount: tip } : {}),
    ...(useWallet ? { useWallet: true } : {}),
  };
  const r = await call(user.token, 'POST', '/food/orders', body);
  return { ...r, quote: p };
}

export async function quote(user, { restaurant, food, qty = 1, at, coupon }) {
  return call(user.token, 'POST', '/food/orders/calculate', {
    // name and price are required by the schema; the server reprices every line.
    restaurantId: restaurant.id, items: [{ itemId: food, name: 'Item', price: 0, quantity: qty }],
    deliveryAddress: addressAt(at), ...(coupon ? { couponCode: coupon } : {}),
  });
}

// ---- results ----
export const results = [];
export async function scenario(group, name, fn) {
  const started = Date.now();
  try {
    const note = await fn();
    results.push({ group, name, ok: true, ms: Date.now() - started, note: note || '' });
    console.log(`PASS  [${group}] ${name}${note ? ` -- ${note}` : ''}`);
  } catch (err) {
    results.push({ group, name, ok: false, ms: Date.now() - started, note: String(err?.message || err) });
    console.log(`FAIL  [${group}] ${name} -- ${err?.message || err}`);
  }
}
export function check(cond, msg) {
  if (!cond) throw new Error(msg);
}
export function saveResults(file) {
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  fs.writeFileSync(file, JSON.stringify([...prev, ...results], null, 2));
}
