import { world, call, must, loginUser, loginRider, loginRestaurant, loginAdmin, listen, riderOnline, placeOrder, orderIdOf, sameOrder, sleep } from './lib.mjs';

const show = (label, v) => console.log(label, JSON.stringify(v)?.slice(0, 600));

const admin = await loginAdmin();
show('admin token?', Boolean(admin.token));
show('dispatch settings', await call(admin.token, 'GET', '/food/admin/dispatch/settings'));

const user = await loginUser('9123400004');
show('user', { id: user.id, token: Boolean(user.token) });
const rest = await loginRestaurant(world.restaurants.SW.phone);
show('restaurant', { id: rest.id, token: Boolean(rest.token) });
const rider = await loginRider(world.riders.SW1.phone);
show('rider', { id: rider.id, token: Boolean(rider.token) });

const rs = listen(rest.token, 'restaurant');
const ds = listen(rider.token, 'rider');
const us = listen(user.token, 'user');
await Promise.all([rs.ready, ds.ready, us.ready]);
console.log('sockets connected');

show('online', await riderOnline(rider, world.restaurants.SW.point));
const drop = { lat: world.points.SW.lat + 0.01, lng: world.points.SW.lng + 0.005 };
const placed = await placeOrder(user, { restaurant: world.restaurants.SW, food: world.foods.SW.main, at: drop });
show('place', { status: placed.status, message: placed.message, keys: Object.keys(placed.data || {}) });
const order = placed.data?.order;
const id = orderIdOf(order);
show('order', { id, status: order?.orderStatus || order?.status, total: order?.pricing?.total });

await sleep(1500);
show('restaurant events', rs.events.map((e) => e.name));
for (const st of ['confirmed', 'preparing', 'ready_for_pickup']) {
  const r = await call(rest.token, 'PATCH', `/food/restaurant/orders/${id}/status`, { orderStatus: st });
  show(`restaurant -> ${st}`, { status: r.status, message: r.message });
}

const offer = await ds.wait('new_order', sameOrder(id), 90000);
show('rider offer', offer ? { after_ms: offer.at - Date.now(), keys: Object.keys(offer.payload || {}) } : 'NONE');
show('rider events', ds.events.map((e) => e.name));
show('available', await call(rider.token, 'GET', '/food/delivery/orders/available'));

for (const [m, p, b] of [
  ['PATCH', 'accept'], ['PATCH', 'reached-pickup'], ['PATCH', 'confirm-pickup'], ['PATCH', 'reached-drop'],
]) {
  const r = await call(rider.token, m, `/food/delivery/orders/${id}/${p}`, b || {});
  show(`rider ${p}`, { status: r.status, message: r.message });
}
const otp = await call(user.token, 'GET', `/food/orders/${id}/drop-otp`);
show('drop otp', otp);
const code = otp.data?.otp || otp.data?.dropOtp || otp.data?.deliveryOtp;
show('verify otp', await call(rider.token, 'POST', `/food/delivery/orders/${id}/verify-drop-otp`, { otp: code }));
show('complete', await call(rider.token, 'PATCH', `/food/delivery/orders/${id}/complete`, { otp: code }));
const final = await call(user.token, 'GET', `/food/orders/${id}`);
show('final', { status: final.data?.order?.orderStatus || final.data?.orderStatus, payment: final.data?.order?.paymentStatus });
show('user events', us.events.map((e) => e.name));
for (const s of [rs, ds, us]) s.close();
process.exit(0);
