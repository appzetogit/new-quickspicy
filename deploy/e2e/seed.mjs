// Seeds the private e2e database (nq_e2e). Run from /opt/nq-e2e/Backend:
//   node /opt/nq-e2e-harness/seed.mjs
// Writes /opt/nq-e2e-harness/world.json: ids, phones and points the scenarios use.
import fs from 'node:fs';
import { prisma } from '/opt/nq-e2e/Backend/src/config/prisma.js';
import { hashAdminPassword } from '/opt/nq-e2e/Backend/src/core/auth/adminPassword.util.js';

if (!String(process.env.DATABASE_URL || '').includes('/nq_e2e')) {
  console.error('Refusing to seed: DATABASE_URL is not the e2e database');
  process.exit(1);
}

const KM_LAT = 111.2;
const km = (lat, lng, north, east) => ({
  lat: lat + north / KM_LAT,
  lng: lng + east / (KM_LAT * Math.cos((lat * Math.PI) / 180)),
});
// A square zone, `size` km a side, south-west corner at (lat,lng).
const square = (sw, size) => {
  const ne = km(sw.lat, sw.lng, size, size);
  return [
    { latitude: sw.lat, longitude: sw.lng },
    { latitude: ne.lat, longitude: sw.lng },
    { latitude: ne.lat, longitude: ne.lng },
    { latitude: sw.lat, longitude: ne.lng },
  ];
};
const centre = (sw, size) => km(sw.lat, sw.lng, size / 2, size / 2);

const world = { cities: {}, zones: {}, restaurants: {}, foods: {}, riders: {}, coupons: {}, points: {} };
const pass = `E2e-${Math.random().toString(36).slice(2, 10)}`;

// ---- admin ----
const admin = await prisma.foodAdmin.create({
  data: { email: 'e2e-admin@test.local', password: await hashAdminPassword(pass), name: 'E2E Admin', adminType: 'super_admin' },
});
world.admin = { id: admin.id, email: admin.email, password: pass };

// ---- fees: bands to 12 km, rider pay per band ----
await prisma.foodFeeSettings.create({
  data: {
    isActive: true, deliveryFee: 30, platformFee: 5, gstRate: 5, riderMinPayPerTrip: 25,
    deliveryFeeBands: {
      create: [
        { minDistanceKm: 0, maxDistanceKm: 3, fee: 20, deliveryBoyBasePay: 25, deliveryBoyPerKm: 0 },
        { minDistanceKm: 3, maxDistanceKm: 6, fee: 35, deliveryBoyBasePay: 35, deliveryBoyPerKm: 0 },
        { minDistanceKm: 6, maxDistanceKm: 12, fee: 50, deliveryBoyBasePay: 50, deliveryBoyPerKm: 0 },
      ],
    },
  },
});

// ---- cities and zones ----
// Alpha: a 2x2 grid of 4 km zones (North-West, North-East, South-West, South-East).
// Beta: one zone, 300 km away.
const alpha = await prisma.foodCity.create({ data: { name: 'E2E Alpha', nameKey: 'e2e alpha', state: 'Test' } });
const beta = await prisma.foodCity.create({ data: { name: 'E2E Beta', nameKey: 'e2e beta', state: 'Test' } });
world.cities = { alpha: alpha.id, beta: beta.id };
const A0 = { lat: 15.0, lng: 79.0 };
const grid = {
  SW: A0,
  SE: km(A0.lat, A0.lng, 0, 4),
  NW: km(A0.lat, A0.lng, 4, 0),
  NE: km(A0.lat, A0.lng, 4, 4),
};
for (const [key, sw] of Object.entries(grid)) {
  const z = await prisma.foodZone.create({
    data: { name: `E2E ${key}`, cityId: alpha.id, city: alpha.name, coordinates: square(sw, 4), isActive: true },
  });
  world.zones[key] = z.id;
  world.points[key] = centre(sw, 4);
}
const B0 = { lat: 17.7, lng: 79.0 };
const zb = await prisma.foodZone.create({
  data: { name: 'E2E Beta Main', cityId: beta.id, city: beta.name, coordinates: square(B0, 4), isActive: true },
});
world.zones.BETA = zb.id;
world.points.BETA = centre(B0, 4);
// A point in no zone at all (between the cities).
world.points.NOWHERE = { lat: 16.3, lng: 79.0 };

// ---- restaurants: one per zone, plus a narrow-radius one ----
const restaurantIn = async (key, zoneKey, extra = {}) => {
  const p = world.points[zoneKey];
  const r = await prisma.foodRestaurant.create({
    data: {
      restaurantName: `E2E Kitchen ${key}`, ownerName: `Owner ${key}`, ownerPhone: `90000${String(70 + Object.keys(world.restaurants).length).padStart(2, '0')}001`,
      status: 'approved', zoneId: world.zones[zoneKey], latitude: p.lat, longitude: p.lng,
      isAcceptingOrders: true, outsideHoursOverride: true, city: zoneKey === 'BETA' ? 'E2E Beta' : 'E2E Alpha',
      deliveryRadiusKm: 8, ...extra,
    },
  });
  const food = await prisma.foodItem.create({
    data: { restaurantId: r.id, name: `${key} Biryani`, price: 250, approvalStatus: 'approved', isAvailable: true },
  });
  const cheap = await prisma.foodItem.create({
    data: { restaurantId: r.id, name: `${key} Tea`, price: 20, approvalStatus: 'approved', isAvailable: true },
  });
  world.restaurants[key] = { id: r.id, phone: r.ownerPhone, zone: zoneKey, point: p };
  world.foods[key] = { main: food.id, cheap: cheap.id };
};
await restaurantIn('NW', 'NW');
await restaurantIn('NE', 'NE');
await restaurantIn('SW', 'SW');
await restaurantIn('SE', 'SE');
await restaurantIn('BETA', 'BETA');
await restaurantIn('NARROW', 'SW', { deliveryRadiusKm: 1 });

// ---- riders (cohorts are made later through the admin API) ----
let n = 0;
const rider = async (key, zoneKey, extra = {}) => {
  n += 1;
  const r = await prisma.foodDeliveryPartner.create({
    data: {
      name: `E2E Rider ${key}`, phone: `90001${String(n).padStart(5, '0')}`, status: 'approved',
      availabilityStatus: 'offline', city: zoneKey === 'BETA' ? 'E2E Beta' : 'E2E Alpha', zoneId: world.zones[zoneKey], ...extra,
    },
  });
  world.riders[key] = { id: r.id, phone: r.phone, zone: zoneKey };
};
for (const k of ['NW1', 'NW2', 'NE1', 'SW1', 'SW2', 'SE1', 'LOOSE1']) await rider(k, k.replace(/\d$/, '').replace('LOOSE', 'SE'));
await rider('BETA1', 'BETA');
await rider('SALARIED', 'SW', { payType: 'salaried' });
await rider('PENDING', 'SW', { status: 'pending' });

// ---- coupons ----
const coupon = async (key, data) => {
  const c = await prisma.foodOffer.create({ data: { couponCode: `E2E${key}`, discountType: 'flat_price', discountValue: 50, ...data } });
  world.coupons[key] = c.couponCode;
};
await coupon('FLAT50', { minOrderValue: 100 });
await coupon('PCT20', { discountType: 'percentage', discountValue: 20, maxDiscount: 60 });
await coupon('ONCE', { perUserLimit: 1 });
await coupon('LAST1', { usageLimit: 1 });
await coupon('FIRST', { customerScope: 'first_time' });
await coupon('NEWHERE', { newToRestaurantOnly: true });
await coupon('EXPIRED', { endDate: new Date(Date.now() - 864e5) });
await coupon('FUTURE', { startDate: new Date(Date.now() + 864e5) });
await coupon('MIN500', { minOrderValue: 500 });
await coupon('BETAONLY', { cityIds: [beta.id] });
await coupon('NWZONE', { zoneIds: [world.zones.NW] });

fs.writeFileSync('/opt/nq-e2e-harness/world.json', JSON.stringify(world, null, 2));
console.log(`seeded: ${Object.keys(world.zones).length} zones, ${Object.keys(world.restaurants).length} restaurants, ${Object.keys(world.riders).length} riders, ${Object.keys(world.coupons).length} coupons`);
await prisma.$disconnect();
