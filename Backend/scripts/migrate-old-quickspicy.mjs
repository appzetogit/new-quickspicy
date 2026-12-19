/**
 * Moves the old Quick Spicy app (MongoDB, api.quickspicy.in) into this one.
 *
 *   node scripts/migrate-old-quickspicy.mjs <json-dir> --target-db=<name> [options]
 *
 * <json-dir> holds one <collection>.jsonl per collection, as mongoexport writes.
 * DATABASE_URL says where to write; --target-db must name that same database.
 *
 *   --apply                  commit. Without it everything runs, then rolls back.
 *   --live --backup=<file>   both needed to write to the live database "newquick";
 *                            the backup must be under 2 hours old.
 *   --restaurants=settled    (default) old orders are already paid out: balances start at 0.
 *   --restaurants=carry      each restaurant keeps its old wallet balance as money owed.
 *   --owed=<csv>             restaurantId,amount: what is still owed (others 0).
 *   --rider-cash=carry|zero  keep (default) or clear the riders' cash in hand.
 *   --media-base=<url>       rewrite old photo links to <url>/images/... and <url>/uploads/...
 *   --report=<dir>           where to write the summary and the CSVs for the client.
 *
 * Everything happens in one database transaction: all of it lands, or none.
 * Operational rows already in the target (test customers, orders, ...) are
 * removed first; admins, settings, fees, pages and banners are kept.
 *
 * Old ids are 24-hex, like ours, so they are kept. Dishes had made-up ids in the
 * old app; theirs are derived from restaurant + old id, so a rerun gives the same.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const [dir, ...argv] = process.argv.slice(2);
const opt = (name, fallback = null) => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return fallback;
    return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : true;
};
const fail = (message) => { console.error(`STOP: ${message}`); process.exit(1); };

const LIVE_DB = 'newquick';
const APPLY = Boolean(opt('apply'));
const REST_MODE = opt('restaurants', 'settled');
const RIDER_CASH = opt('rider-cash', 'carry');
const MEDIA_BASE = String(opt('media-base', '') || '').replace(/\/+$/, '');
const REPORT_DIR = opt('report');
if (!dir || !existsSync(dir)) fail('give the folder with the exported .jsonl files');
if (!process.env.DATABASE_URL) fail('DATABASE_URL is not set');
if (!['settled', 'carry'].includes(REST_MODE)) fail('--restaurants must be settled or carry');
if (!['carry', 'zero'].includes(RIDER_CASH)) fail('--rider-cash must be carry or zero');

// ---------------------------------------------------------------- reading

/** Mongo Extended JSON to plain values. Dates stay ISO strings (UTC). */
const plain = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(plain);
    if ('$oid' in v) return v.$oid;
    if ('$date' in v) {
        const d = v.$date;
        return new Date(typeof d === 'object' ? Number(d.$numberLong) : d).toISOString();
    }
    for (const k of ['$numberDecimal', '$numberDouble', '$numberInt', '$numberLong']) if (k in v) return Number(v[k]);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
};
const load = (name, required = true) => {
    const file = path.join(dir, `${name}.jsonl`);
    if (!existsSync(file)) { if (required) fail(`missing ${name}.jsonl`); return []; }
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => plain(JSON.parse(l)));
};

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const str = (v) => String(v ?? '').replace(/\u0000/g, '').trim();
const cut = (v, n) => str(v).slice(0, n);
const orNull = (v) => str(v) || null;
const isId = (v) => /^[0-9a-f]{24}$/.test(String(v || ''));
const hashId = (...parts) => createHash('sha256').update(parts.join('\u0001')).digest('hex').slice(0, 24);
const byId = (rows) => new Map(rows.map((r) => [r._id, r]));
const last10 = (v) => str(v).replace(/\D/g, '').slice(-10);
const indianMobile = (v) => {
    const digits = str(v).replace(/\D/g, '');
    const ten = digits.length === 10 ? digits : digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : '';
    return /^[6-9]\d{9}$/.test(ten) ? ten : '';
};
const coord = (lat, lng) => {
    const a = num(lat), b = num(lng);
    return a && b && Math.abs(a) <= 90 && Math.abs(b) <= 180 ? [a, b] : [null, null];
};
const sum = (rows, f) => r2(rows.reduce((t, x) => t + num(f(x)), 0));

let mediaRewritten = 0;
const mediaPaths = new Set();
const media = (u) => {
    const url = str(u?.url ?? u);
    if (!url || /placehold\.co/.test(url)) return '';
    const m = url.match(/^(?:https?:\/\/(?:api\.quickspicy\.in|localhost:\d+))?\/(images|uploads)\/(.+)$/);
    if (!m) return /^https?:\/\//.test(url) ? url : '';
    mediaPaths.add(`${m[1]}/${decodeURI(m[2].split('?')[0])}`);
    mediaRewritten += 1;
    return `${MEDIA_BASE || 'https://api.quickspicy.in'}/${m[1]}/${m[2]}`;
};

/** "9:30 pm", "09:30", "1:00 pm am", "11:40am" -> "HH:mm", or null. */
export const clock = (value) => {
    const m = str(value).toLowerCase().match(/^(\d{1,2}):(\d{2})\s*(am|pm)?/);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (m[3] && h <= 12) h = (h % 12) + (m[3] === 'pm' ? 12 : 0);
    return h > 23 || min > 59 ? null : `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- the old data

const old = {
    users: load('users'), userWallets: load('userwallets'), restaurants: load('restaurants'), menus: load('menus'),
    orders: load('orders'), settlements: load('ordersettlements'), payments: load('payments'), riders: load('deliveries'),
    riderWallets: load('deliverywallets'), restWallets: load('restaurantwallets'), timings: load('outlettimings'),
    zones: load('zones'), commissions: load('restaurantcommissions'), restWithdrawals: load('withdrawalrequests'),
    riderWithdrawals: load('deliverywithdrawalrequests'), globalCategories: load('admincategorymanagements', false),
    safety: load('safetyemergencies', false),
};

const NOW = new Date().toISOString();
const notes = [];
const note = (text, n = null) => notes.push(n === null ? text : `${text}: ${n}`);
const out = {}; // table -> rows
const put = (table, row) => { (out[table] ||= []).push(row); };
const stamps = (d, fallback = NOW) => ({ createdAt: d.createdAt || fallback, updatedAt: d.updatedAt || d.createdAt || fallback });

// ----- cities and zones
const zoneIds = new Set();
const cityIds = new Map();
for (const z of old.zones) {
    const name = str(z.name || z.zoneName) || 'Zone';
    const cityName = name.replace(/\s*\[.*?\]\s*/g, ' ').replace(/\bbranch\b/i, '').trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) || name;
    const nameKey = cityName.toLowerCase();
    if (!cityIds.has(nameKey)) {
        cityIds.set(nameKey, hashId('city', nameKey));
        put('food_cities', { id: cityIds.get(nameKey), name: cityName, nameKey, isActive: true, ...stamps(z) });
    }
    const points = (z.coordinates || []).map((p) => ({ latitude: num(p.latitude), longitude: num(p.longitude) }));
    if (points.length < 3) { note(`Zone skipped, no shape: ${name}`); continue; }
    zoneIds.add(z._id);
    put('food_zones', {
        id: z._id, name, zoneName: str(z.zoneName) || name, country: str(z.country) || 'India',
        serviceLocation: orNull(z.serviceLocation), city: cityName, cityId: cityIds.get(nameKey),
        coordinates: points, isActive: z.isActive !== false,
        onlinePaymentEnabled: z.onlinePaymentDisabled ? false : null, ...stamps(z),
    });
}

// ----- customers. The same number was saved as "+91 98..." and "98...": one account.
const ordersByUser = new Map();
for (const o of old.orders) ordersByUser.set(o.userId, (ordersByUser.get(o.userId) || 0) + 1);
const customers = old.users.filter((u) => !u.role || u.role === 'user' || ordersByUser.has(u._id));
const userIdFor = new Map();
const groups = new Map();
for (const u of customers) {
    const key = indianMobile(u.phone) || `id:${u._id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(u);
}
let mergedAccounts = 0;
let noPhone = 0;
const keptUsers = new Map();
const addressesOf = new Map();
for (const [key, list] of groups) {
    list.sort((a, b) => (ordersByUser.get(b._id) || 0) - (ordersByUser.get(a._id) || 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const keep = list[0];
    mergedAccounts += list.length - 1;
    for (const u of list) userIdFor.set(u._id, keep._id);
    const phone = key.startsWith('id:') ? `old_${keep._id.slice(-15)}` : key;
    if (key.startsWith('id:')) noPhone += 1;
    const pick = (f) => list.map(f).find((v) => v) || null;
    keptUsers.set(keep._id, { phone, keep });
    const gender = ['male', 'female', 'other', 'prefer-not-to-say'].includes(keep.gender) ? keep.gender : '';
    put('food_users', {
        id: keep._id, phone, name: orNull(pick((u) => str(u.name))), email: orNull(pick((u) => str(u.email).toLowerCase())),
        profileImage: media(pick((u) => u.profileImage)), dateOfBirth: keep.dateOfBirth || null, anniversary: keep.anniversary || null,
        gender, referralCode: orNull(keep.referralCode), referredById: null, referralCount: 0,
        isVerified: Boolean(keep.phoneVerified), isActive: keep.isActive !== false,
        banReason: keep.isActive === false ? 'Blocked in the old app' : null, bannedAt: keep.isActive === false ? keep.updatedAt || NOW : null,
        preferredLanguage: ['en', 'te'].includes(keep.preferences?.language) ? keep.preferences.language : 'en', ...stamps(keep),
    });
    addressesOf.set(keep._id, list.flatMap((u) => (u.addresses || []).map((a) => ({ a, u }))));
}
note('Duplicate customer accounts merged', mergedAccounts);
note('Customers without a usable phone number (kept, cannot log in)', noPhone);
note('Admin/rider/restaurant logins stored as customers, left out', old.users.length - customers.length);

const LABELS = { home: 'Home', office: 'Office', work: 'Office', other: 'Other' };
const label = (v) => LABELS[str(v).toLowerCase()] || 'Other';
for (const [userId, list] of addressesOf) {
    let hasDefault = false;
    const seen = new Set();
    for (const { a, u } of list) {
        if (!isId(a._id) || seen.has(a._id)) continue;
        seen.add(a._id);
        const [lng, lat] = a.location?.coordinates || [];
        const [latitude, longitude] = coord(lat, lng);
        if (!str(a.street) && latitude === null) continue;
        const isDefault = Boolean(a.isDefault) && !hasDefault;
        hasDefault ||= isDefault;
        put('food_user_addresses', {
            id: a._id, userId, label: label(a.label), customLabel: LABELS[str(a.label).toLowerCase()] ? null : cut(a.label, 40) || null,
            street: str(a.street) || str(a.additionalDetails) || 'Pinned location', additionalDetails: str(a.additionalDetails),
            city: str(a.city), state: str(a.state), zipCode: str(a.zipCode), phone: str(a.phone), contactName: cut(a.recipientName, 60) || null,
            latitude, longitude, isDefault, ...stamps(a, u.updatedAt || NOW),
        });
    }
}

// Who referred whom.
const userRow = new Map(out.food_users.map((u) => [u.id, u]));
for (const { keep } of keptUsers.values()) {
    const referrer = userIdFor.get(keep.referredBy);
    if (!referrer || referrer === keep._id) continue;
    userRow.get(keep._id).referredById = referrer;
    userRow.get(referrer).referralCount += 1;
    put('food_referral_logs', {
        id: hashId('referral', keep._id), referrerId: referrer, refereeId: keep._id, role: 'USER',
        rewardAmount: keep.referralRewardGranted ? 50 : 0, status: keep.referralRewardGranted ? 'credited' : 'pending',
        reason: 'From the old app', ...stamps({ createdAt: keep.referredAt || keep.createdAt }),
    });
}

// ----- restaurants
const restaurantById = byId(old.restaurants);
const riderById = byId(old.riders);
const DAYS = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const timingOf = new Map(old.timings.map((t) => [t.restaurantId, t]));
const nameKeys = new Set();
let noHours = 0;
const DOC = (x) => media(x) || null;
for (const r of old.restaurants) {
    const s3 = r.onboarding?.step3 || {};
    const loc = { ...(r.onboarding?.step1?.location || {}), ...(r.location || {}) };
    const [latitude, longitude] = coord(loc.latitude ?? loc.coordinates?.[1], loc.longitude ?? loc.coordinates?.[0]);
    // The old app signed restaurants in with r.phone; here it is ownerPhone or primaryContactNumber.
    const loginPhone = last10(r.phone) || last10(r.ownerPhone);
    const otherPhone = [r.primaryContactNumber, r.ownerPhone].map(last10).find((p) => p.length === 10 && p !== loginPhone);
    const name = str(r.name || r.onboarding?.step1?.restaurantName) || 'Restaurant';
    let normalized = name.toLowerCase().replace(/\s+/g, ' ');
    if (loginPhone && nameKeys.has(`${normalized}|${loginPhone}`)) normalized = `${normalized} ${r._id.slice(-6)}`;
    nameKeys.add(`${normalized}|${loginPhone}`);
    // Switched off in the old app: hidden here too, not shown as "closed".
    const status = r.isActive ? 'approved' : r.approvedAt || r.deletedAt || r.rejectionReason ? 'rejected' : 'pending';
    const times = (timingOf.get(r._id)?.timings || []);
    const opening = clock(r.deliveryTimings?.openingTime) || clock(times[0]?.openingTime);
    const closing = clock(r.deliveryTimings?.closingTime) || clock(times[0]?.closingTime);
    const gst = s3.gst || {};
    const bank = s3.bank || {};
    const eta = str(r.estimatedDeliveryTime);
    put('food_restaurants', {
        id: r._id, restaurantName: name, restaurantNameNormalized: normalized,
        ownerName: str(r.ownerName) || 'Owner', ownerEmail: orNull(r.ownerEmail), ownerPhone: loginPhone || null,
        ownerPhoneDigits: loginPhone || null, ownerPhoneLast10: loginPhone || null, primaryContactNumber: otherPhone || loginPhone || null,
        pureVegRestaurant: ['veg', 'pure-veg', 'pure veg'].includes(str(r.foodPreference).toLowerCase()),
        addressLine1: orNull(loc.addressLine1 || loc.street || loc.formattedAddress), addressLine2: orNull(loc.addressLine2), area: orNull(loc.area),
        city: orNull(loc.city), state: orNull(loc.state), pincode: orNull(loc.pincode || loc.zipCode || loc.postalCode), landmark: orNull(loc.landmark),
        formattedAddress: orNull(loc.formattedAddress || loc.address), latitude, longitude,
        zoneId: zoneIds.has(r.zoneId) ? r.zoneId : null, cuisines: [...new Set((r.cuisines || []).map(str).filter(Boolean))],
        openingTime: opening, closingTime: closing, openDays: [...new Set((r.openDays || []).map((d) => DAYS[str(d).slice(0, 3).toLowerCase()]).filter(Boolean))],
        isAcceptingOrders: Boolean(r.isAcceptingOrders),
        panNumber: orNull(s3.pan?.panNumber), nameOnPan: orNull(s3.pan?.nameOnPan), panImage: DOC(s3.pan?.image),
        gstRegistered: Boolean(gst.isRegistered), gstNumber: orNull(gst.gstNumber || r.gstSettings?.gstin), gstLegalName: orNull(gst.legalName || r.gstSettings?.legalName),
        gstAddress: orNull(gst.address), gstImage: DOC(gst.image), fssaiNumber: orNull(s3.fssai?.registrationNumber), fssaiExpiry: s3.fssai?.expiryDate || null, fssaiImage: DOC(s3.fssai?.image),
        accountNumber: orNull(bank.accountNumber), ifscCode: orNull(bank.ifscCode), accountHolderName: orNull(bank.accountHolderName), accountType: orNull(bank.accountType),
        menuImages: (r.menuImages || []).map(media).filter(Boolean), profileImage: media(r.profileImage) || null,
        businessModel: orNull(r.businessModel), estimatedDeliveryTime: orNull(eta), estimatedDeliveryTimeMinutes: Number(eta.match(/\d{1,3}/)?.[0]) || null,
        featuredDish: orNull(r.featuredDish), featuredPrice: r2(r.featuredPrice) || null, offer: orNull(r.offer),
        rating: Math.min(5, Math.max(0, Math.round(num(r.rating) * 10) / 10)), totalRatings: Math.round(num(r.totalRatings)),
        status, approvedAt: r.approvedAt || (status === 'approved' ? r.createdAt : null), rejectedAt: status === 'rejected' ? r.rejectedAt || r.updatedAt : null,
        rejectionReason: status === 'rejected' ? str(r.rejectionReason) || 'Switched off in the old app' : null,
        deletedAt: r.deletedAt || null, onboardingFeePaid: true, ...stamps(r),
    });
    // Always a row: without one the lists and the checkout fall back differently.
    // A day the old timings do not mention follows the restaurant's open days.
    const openOn = new Set((r.openDays || []).map((d) => DAYS[str(d).slice(0, 3).toLowerCase()]).filter(Boolean));
    if (status === 'approved' && !times.length && !(opening && closing)) noHours += 1;
    {
        const saved = timingOf.get(r._id);
        put('food_restaurant_outlet_timings', {
            id: saved?._id || hashId('timings', r._id), restaurantId: r._id, ...stamps(saved || r),
            timings: Object.values(DAYS).map((day) => {
                const t = times.find((x) => x.day === day) || {};
                return { day, isOpen: t.isOpen === undefined ? !openOn.size || openOn.has(day) : t.isOpen !== false, openingTime: clock(t.openingTime) || opening || '09:00', closingTime: clock(t.closingTime) || closing || '22:00' };
            }),
        });
    }
}

note('Active restaurants with no hours in the old app, given 09:00-22:00', noHours);

// ----- commission. The old app charged 10% when a restaurant had no rule of its own.
const DEFAULT_COMMISSION = 10;
const ruleOf = new Map(old.commissions.filter((c) => restaurantById.has(c.restaurant)).map((c) => [c.restaurant, c]));
for (const r of old.restaurants) {
    const c = ruleOf.get(r._id);
    const own = c && c.status !== false;
    put('food_restaurant_commissions', {
        id: c?._id || hashId('commission', r._id), restaurantId: r._id, commissionType: own && c.defaultCommission?.type === 'amount' ? 'amount' : 'percentage',
        commissionValue: own ? r2(c.defaultCommission?.value) : DEFAULT_COMMISSION, notes: own ? 'From the old app' : 'Old app default', status: true, ...stamps(c || r),
    });
}
note('Restaurants given the old default commission of 10% (no rule of their own)', old.restaurants.length - [...ruleOf.values()].filter((c) => c.status !== false).length);

// ----- menus
const globalCategory = new Map();
for (const c of old.globalCategories) {
    const name = str(c.name);
    if (!name || globalCategory.has(name.toLowerCase())) continue;
    globalCategory.set(name.toLowerCase(), c._id);
    put('food_categories', { id: c._id, name, image: media(c.image), restaurantId: null, approvalStatus: 'approved', isApproved: true, isActive: c.status !== false && c.isActive !== false, sortOrder: 0, ...stamps(c) });
}
const FOOD_TYPE = { veg: 'Veg', 'non-veg': 'Non-Veg', nonveg: 'Non-Veg', egg: 'Egg' };
const foodId = (restaurantId, itemId) => hashId('food', restaurantId, str(itemId));
const dishes = new Map();
let orphanMenus = 0;
let oldDishes = 0;
const seenDish = new Set();
for (const m of old.menus) {
    if (!restaurantById.has(m.restaurant)) { orphanMenus += 1; continue; }
    const categories = new Map();
    (m.sections || []).forEach((s, si) => {
        const groupsHere = [[s, s.items || []], ...(s.subsections || []).map((x) => [x, x.items || []])];
        for (const [g, items] of groupsHere) {
            const name = str(g.name) || 'Menu';
            const key = name.toLowerCase();
            if (!items.length) continue;
            if (!categories.has(key)) {
                let id = globalCategory.get(key);
                if (!id) {
                    id = hashId('category', m.restaurant, key);
                    put('food_categories', { id, name, image: '', restaurantId: m.restaurant, createdByRestaurantId: m.restaurant, approvalStatus: 'approved', isApproved: true, isActive: true, sortOrder: Math.round(num(s.order)) || si, ...stamps(m) });
                }
                categories.set(key, id);
            }
            for (const it of items) {
                oldDishes += 1;
                const id = foodId(m.restaurant, it.id);
                if (seenDish.has(id) || !str(it.name)) continue;
                seenDish.add(id);
                const price = r2(it.price);
                const foodType = FOOD_TYPE[str(it.foodType).toLowerCase()] || 'Non-Veg';
                const image = media(it.image);
                const approval = ['approved', 'pending', 'rejected'].includes(it.approvalStatus) ? it.approvalStatus : 'approved';
                dishes.set(id, foodType);
                put('food_items', {
                    id, restaurantId: m.restaurant, categoryId: categories.get(key), categoryName: name, name: str(it.name), description: str(it.description), price,
                    otherPrice: num(it.originalPrice) > price ? r2(it.originalPrice) : 0, image, images: [...new Set([image, ...(it.images || []).map(media)].filter(Boolean))],
                    foodType, isAvailable: it.isAvailable !== false && s.isEnabled !== false, isRecommended: Boolean(it.isRecommended), rating: 0, totalRatings: 0,
                    preparationTime: str(it.preparationTime), approvalStatus: approval, rejectionReason: str(it.rejectionReason), requestedAt: it.requestedAt || null,
                    approvedAt: it.approvedAt || null, rejectedAt: it.rejectedAt || null, ...stamps({ createdAt: it.requestedAt || m.createdAt, updatedAt: m.updatedAt }),
                });
                const names = new Set();
                (it.variations || []).forEach((v, i) => {
                    const vName = str(v.name);
                    if (!vName || names.has(vName) || !(num(v.price) > 0)) return;
                    names.add(vName);
                    put('food_item_variants', { id: hashId('variant', id, vName), foodItemId: id, name: vName, price: r2(v.price), otherPrice: 0, sortOrder: i, ...stamps(m) });
                });
            }
        }
    });
    for (const a of m.addons || []) {
        if (!str(a.name)) continue;
        const approval = ['approved', 'pending', 'rejected'].includes(a.approvalStatus) ? a.approvalStatus : 'pending';
        const content = { name: str(a.name), description: str(a.description), price: r2(a.price), foodType: 'veg', image: media(a.image), images: (a.images || []).map(media).filter(Boolean) };
        put('food_addons', { id: hashId('addon', m.restaurant, str(a.id)), restaurantId: m.restaurant, foodIds: [], draft: content, published: approval === 'approved' ? content : null, approvalStatus: approval, rejectionReason: str(a.rejectionReason), requestedAt: a.requestedAt || null, approvedAt: a.approvedAt || null, isAvailable: a.isAvailable !== false, ...stamps(m) });
    }
}
note('Menus left out because their restaurant no longer exists', orphanMenus);

// ----- riders
const vehicleSeen = new Set();
const RIDER_STATUS = { approved: 'approved', blocked: 'deactivated', rejected: 'rejected', pending: 'pending' };
for (const d of old.riders) {
    const doc = d.documents || {};
    const vehicle = cut(d.vehicle?.number, 40).toUpperCase();
    const vehicleNumber = vehicle && !vehicleSeen.has(vehicle) ? vehicle : null;
    if (vehicleNumber) vehicleSeen.add(vehicle);
    const [lng, lat] = d.availability?.currentLocation?.coordinates || [];
    const [lastLat, lastLng] = coord(lat, lng);
    const status = RIDER_STATUS[d.status] || 'pending';
    put('food_delivery_partners', {
        id: d._id, name: str(d.name) || 'Delivery partner', phone: last10(d.phone), email: orNull(d.email), address: orNull(d.location?.addressLine1), city: orNull(d.location?.city), state: orNull(d.location?.state),
        zoneId: (d.availability?.zones || []).map((z) => z?._id || z).find((z) => zoneIds.has(z)) || null,
        vehicleType: orNull(d.vehicle?.type), vehicleName: orNull([d.vehicle?.brand, d.vehicle?.model].map(str).filter(Boolean).join(' ')), vehicleNumber,
        panNumber: orNull(doc.pan?.number), aadharNumber: orNull(doc.aadhar?.number), drivingLicenseNumber: orNull(doc.drivingLicense?.number),
        profilePhoto: DOC(d.profileImage) || DOC(doc.photo), aadharPhoto: DOC(doc.aadhar?.document), panPhoto: DOC(doc.pan?.document), drivingLicensePhoto: DOC(doc.drivingLicense?.document),
        status, rejectionReason: orNull(d.rejectionReason), banReason: status === 'deactivated' ? cut(d.rejectionReason, 300) || 'Blocked in the old app' : null, bannedAt: status === 'deactivated' ? d.rejectedAt || d.updatedAt : null,
        rejectedAt: d.rejectedAt || null, approvedAt: status === 'approved' ? d.verifiedAt || d.createdAt : null,
        bankAccountHolderName: orNull(doc.bankDetails?.accountHolderName), bankAccountNumber: orNull(doc.bankDetails?.accountNumber), bankIfscCode: orNull(doc.bankDetails?.ifscCode), bankName: orNull(doc.bankDetails?.bankName),
        availabilityStatus: 'offline', lastLat, lastLng, totalDeliveries: 0, ...stamps(d),
    });
}

// ----- orders
const settlementOf = new Map(old.settlements.map((s) => [s.orderId, s]));
const paymentOf = new Map();
for (const p of old.payments) if (!paymentOf.has(p.orderId) || p.status !== 'pending') paymentOf.set(p.orderId, p);
const creditedToRestaurant = new Map();
for (const w of old.restWallets) for (const t of w.transactions || []) if (t.type === 'payment' && t.status === 'Completed' && t.orderId) creditedToRestaurant.set(t.orderId, r2((creditedToRestaurant.get(t.orderId) || 0) + num(t.amount)));
const riderPay = new Map();
const riderTip = new Map();
for (const w of old.riderWallets) for (const t of w.transactions || []) {
    if (t.status !== 'Completed' || !t.orderId || !['payment', 'tip'].includes(t.type)) continue;
    const map = t.type === 'tip' ? riderTip : riderPay;
    map.set(`${w.deliveryId}|${t.orderId}`, r2((map.get(`${w.deliveryId}|${t.orderId}`) || 0) + num(t.amount)));
}
const walletRefund = new Map();
for (const w of old.userWallets) for (const t of w.transactions || []) if (t.type === 'refund' && t.status === 'Completed' && t.orderId) walletRefund.set(t.orderId, r2((walletRefund.get(t.orderId) || 0) + num(t.amount)));

const CANCELLED = { restaurant: 'cancelled_by_restaurant', user: 'cancelled_by_user', admin: 'cancelled_by_admin', system: 'cancelled_by_admin' };
const orderRow = new Map();
const missingUsers = new Map();
const stats = { estimatedShare: 0, closedOpen: 0, openPaid: [], riderGone: 0, paidCancelledNotRefunded: [] };
const riderDeliveries = new Map();
for (const o of old.orders) {
    const p = o.pricing || {};
    const total = r2(p.total);
    const subtotal = r2(p.subtotal);
    const discount = r2(p.discount);
    const restaurant = restaurantById.get(o.restaurantId);
    if (!restaurant) fail(`order ${o.orderId} has an unknown restaurant`);
    let userId = userIdFor.get(o.userId);
    if (!userId) {
        // The customer was deleted in the old app; the order still needs an owner.
        userId = o.userId;
        if (!missingUsers.has(userId)) {
            missingUsers.set(userId, true);
            put('food_users', { id: userId, phone: `old_${userId.slice(-15)}`, name: orNull(o.customerName) || 'Deleted customer', profileImage: '', gender: '', isVerified: false, isActive: false, deletedAt: o.createdAt, referralCount: 0, preferredLanguage: 'en', createdAt: o.createdAt, updatedAt: o.updatedAt });
        }
    }
    let status;
    let closedNote = '';
    if (o.status === 'delivered') status = 'delivered';
    else if (o.status === 'cancelled') status = CANCELLED[o.cancelledBy] || 'cancelled_by_admin';
    else {
        status = 'cancelled_by_admin';
        closedNote = 'Never completed in the old app';
        stats.closedOpen += 1;
        if (Date.now() - Date.parse(o.createdAt) < 24 * 3600e3) note(`Order ${o.orderId} was still open when the data was taken; finish it in the old app before the final move`);
        if (o.payment?.status === 'completed') stats.openPaid.push(`${o.orderId} (Rs ${total}, ${o.payment.method})`);
    }
    const delivered = status === 'delivered';
    const method = { cash: 'cash', wallet: 'wallet' }[o.payment?.method] || 'razorpay';
    const paid = o.payment?.status === 'completed';
    const pay = paymentOf.get(o._id);
    const refundOnline = method === 'razorpay' && pay?.status === 'refunded' ? Math.min(total, r2(pay.refund?.amount)) : 0;
    const refundWallet = Math.min(total, walletRefund.get(o._id) || 0);
    const refundAmount = r2(Math.min(total, refundOnline + refundWallet));
    let paymentStatus = method === 'cash' ? (delivered ? 'paid' : 'cod_pending') : paid ? 'paid' : 'failed';
    if (refundAmount > 0 && refundAmount >= total - 0.01) paymentStatus = 'refunded';
    if (!delivered && paid && method !== 'cash' && refundAmount < 0.01 && !closedNote) stats.paidCancelledNotRefunded.push(`${o.orderId} (Rs ${total}, ${method === 'wallet' ? 'wallet' : 'online'})`);

    const rider = riderById.has(o.deliveryPartnerId) ? o.deliveryPartnerId : null;
    if (o.deliveryPartnerId && !rider) stats.riderGone += 1;
    if (delivered && rider) riderDeliveries.set(rider, (riderDeliveries.get(rider) || 0) + 1);
    const riderEarning = delivered && rider ? r2((riderPay.get(`${rider}|${o._id}`) || 0) + (riderTip.get(`${rider}|${o._id}`) || 0)) : 0;

    // What the restaurant got: its wallet credit, else the settlement, else its rule.
    const st = settlementOf.get(o._id);
    let share = 0;
    let commission = 0;
    if (delivered) {
        const credited = creditedToRestaurant.get(o._id);
        if (credited !== undefined) share = credited;
        else if (st?.restaurantEarning?.status === 'credited') share = r2(st.restaurantEarning.netEarning);
        else {
            const rule = ruleOf.get(restaurant._id);
            const own = rule && rule.status !== false ? rule.defaultCommission : { type: 'percentage', value: DEFAULT_COMMISSION };
            commission = r2(own.type === 'amount' ? Math.min(subtotal, num(own.value)) : (subtotal * num(own.value)) / 100);
            share = r2(Math.max(0, subtotal - commission));
            stats.estimatedShare += 1;
        }
        if (st && !commission) commission = r2(st.restaurantEarning?.commission);
        if (!commission) commission = r2(Math.max(0, subtotal - share));
        share = Math.max(0, share);
    }
    const restaurantDiscount = delivered ? r2(Math.min(discount, Math.max(0, subtotal - commission - share))) : 0;
    const adminDiscount = delivered ? r2(discount - restaurantDiscount) : 0;

    const [lng, lat] = o.address?.location?.coordinates || [];
    const [addrLat, addrLng] = coord(lat, lng);
    const someoneElse = o.orderType === 'someone_else';
    const t = o.tracking || {};
    const at = (k) => (t[k]?.status ? t[k].timestamp || null : null);
    const deliveredAt = delivered ? o.deliveredAt || at('delivered') || o.updatedAt : null;
    const zoneId = [o.assignmentInfo?.zoneId, restaurant.zoneId].find((z) => zoneIds.has(z)) || null;
    const row = {
        id: o._id, order_id: cut(o.orderId, 32), orderId: cut(o.orderId, 32), userId, restaurantId: o.restaurantId, zoneId,
        customerName: str(o.customerName), customerPhone: str(o.customerPhone), isForSomeoneElse: someoneElse, recipientName: someoneElse ? str(o.recipient?.name) : '', recipientPhone: someoneElse ? str(o.recipient?.phone) : '',
        addrLabel: label(o.address?.label), addrFullName: str(o.recipient?.name || o.customerName), addrStreet: str(o.address?.street) || str(o.address?.additionalDetails) || 'Not recorded',
        addrAdditionalDetails: str(o.address?.additionalDetails), addrCity: str(o.address?.city), addrState: str(o.address?.state), addrZipCode: str(o.address?.zipCode), addrPhone: str(o.recipient?.phone || o.customerPhone), addrLat, addrLng,
        subtotal, tax: r2(p.tax), deliveryFee: r2(p.deliveryFee), tipAmount: r2(p.tip), platformFee: r2(p.platformFee), restaurantCommission: commission, discount, couponCode: cut(p.couponCode || p.appliedCoupon?.code, 64) || null, total,
        paymentMethod: method, paymentStatus, paymentAmountDue: method === 'cash' && !delivered ? total : 0, paymentGateway: method === 'razorpay' ? 'cashfree' : 'razorpay',
        razorpayOrderId: method === 'razorpay' ? orNull(o.payment?.cashfreeOrderId) : null, razorpayPaymentId: method === 'razorpay' ? orNull(o.payment?.cashfreePaymentId) : null,
        refundStatus: refundAmount > 0 ? 'processed' : 'none', refundAmount, refundId: str(pay?.refund?.refundId), refundProcessedAt: refundAmount > 0 ? pay?.refund?.refundedAt || o.cancelledAt || o.updatedAt : null,
        walletAmount: method === 'wallet' ? total : 0, orderStatus: status, dispatchStatus: delivered && rider ? 'accepted' : delivered ? 'unassigned' : 'cancelled', dispatchDeliveryPartnerId: rider,
        deliveryPhase: delivered ? 'completed' : 'en_route_to_pickup', deliveryStatus: delivered ? 'delivered' : '', pickedUpAt: at('outForDelivery'), deliveredAt,
        restaurantRating: rate(o.review?.restaurantRating ?? o.review?.rating), restaurantRatingComment: str(o.review?.comment), restaurantRatedAt: o.review?.submittedAt || null, partnerRating: rider ? rate(o.review?.deliveryRating) : null, partnerRatedAt: rider && rate(o.review?.deliveryRating) ? o.review.submittedAt : null,
        note: str(o.note), deliveryInstructions: str(o.recipient?.note), sendCutlery: o.sendCutlery !== false, riderEarning, dropOtpVerified: Boolean(o.deliveryVerification?.dropOtp?.verifiedAt),
        platformProfit: delivered ? r2(num(p.platformFee) + num(p.deliveryFee) + commission - riderEarning - adminDiscount) : 0, estimatedDeliveryAt: null, ...stamps(o),
    };
    row.transactionId = hashId('ftx', o._id);
    orderRow.set(o._id, row);
    put('food_orders', row);

    for (const [n, i] of (o.items || []).entries()) {
        const id = foodId(o.restaurantId, i.itemId);
        put('food_order_items', { id: i._id || hashId('line', o._id, n), orderId: o._id, itemId: id, name: str(i.name) || 'Item', price: r2(i.price), otherPrice: num(i.originalPrice) > num(i.price) ? r2(i.originalPrice) : 0, quantity: Math.max(1, Math.round(num(i.quantity))), isVeg: i.isVeg !== false, foodType: dishes.get(id) || (i.isVeg === false ? 'Non-Veg' : 'Veg'), image: media(i.image) });
    }

    const steps = [['created', o.createdAt, 'USER', ''], ['confirmed', at('confirmed'), 'RESTAURANT', ''], ['preparing', at('preparing'), 'RESTAURANT', ''], ['ready_for_pickup', at('ready'), 'RESTAURANT', ''], ['picked_up', at('outForDelivery'), 'DELIVERY_PARTNER', '']];
    if (delivered) steps.push(['delivered', deliveredAt, { admin: 'ADMIN', rider: 'DELIVERY_PARTNER' }[o.completedBy] || 'SYSTEM', '']);
    else steps.push([status, o.cancelledAt || o.updatedAt, { restaurant: 'RESTAURANT', user: 'USER', admin: 'ADMIN' }[o.cancelledBy] || 'SYSTEM', closedNote || str(o.cancellationReason)]);
    let from = null;
    for (const [to, when, byRole, text] of steps) {
        if (!when) continue;
        put('food_order_status_history', { id: hashId('history', o._id, to), orderId: o._id, at: when, byRole, from, to, note: text });
        from = to;
    }

    put('food_transactions', {
        id: row.transactionId, orderId: o._id, userId, restaurantId: o.restaurantId, deliveryPartnerId: rider, paymentMethod: method,
        status: paymentStatus === 'paid' ? 'captured' : paymentStatus === 'refunded' ? 'refunded' : 'failed', subtotal, tax: row.tax, deliveryFee: row.deliveryFee, platformFee: row.platformFee, restaurantCommission: commission, discount, couponCode: row.couponCode, total,
        paymentStatusLabel: paymentStatus, amountDue: row.paymentAmountDue, gatewayProvider: row.paymentGateway, razorpayOrderId: row.razorpayOrderId, razorpayPaymentId: row.razorpayPaymentId,
        totalCustomerPaid: paymentStatus === 'paid' || paymentStatus === 'refunded' ? total : 0, restaurantShare: share, commissionAmount: commission, riderShare: riderEarning, platformNetProfit: row.platformProfit, taxAmount: row.tax,
        adminDiscountShare: adminDiscount, restaurantDiscountShare: restaurantDiscount, isRestaurantSettled: true, restaurantSettledAt: NOW, isRiderSettled: true, riderSettledAt: NOW, ...stamps(o),
    });
    for (const [source, refundTo, amount] of [['online', 'gateway', refundOnline], ['wallet', 'wallet', refundWallet]]) {
        if (amount > 0) put('food_order_refunds', { id: hashId('refund', o._id, source), orderId: o._id, userId, source, refundTo, amount, status: 'processed', gatewayRefundId: source === 'online' ? cut(pay?.refund?.refundId, 64) || null : null, reason: str(pay?.refund?.reason) || 'Refunded in the old app', initiatedBy: 'system', processedAt: row.refundProcessedAt, createdAt: row.refundProcessedAt, updatedAt: row.refundProcessedAt });
    }
}
function rate(v) { const n = Math.round(num(v)); return n >= 1 && n <= 5 ? n : null; }
note('Customers deleted in the old app, kept only as the owner of their orders', missingUsers.size);
note('Open orders closed as cancelled', stats.closedOpen);
note('Open orders that were already paid, check for a refund', stats.openPaid.join(', ') || 'none');
note('Cancelled and paid, with no refund on record', stats.paidCancelledNotRefunded.join(', ') || 'none');
note('Orders whose rider no longer exists (rider left blank)', stats.riderGone);
note('Delivered orders with no payout record (restaurant share worked out from the commission)', stats.estimatedShare);

// ----- customer wallets
const CATEGORY = (t) => {
    const source = t.metadata?.source || '';
    if (t.type === 'refund') return 'order_refund';
    if (t.type === 'deduction') return source === 'admin_manual_adjustment' ? 'adjustment' : 'order_payment';
    if (source.startsWith('referral_')) return 'referral_reward';
    if (source === 'new_user_signup_bonus') return 'other';
    if (source === 'admin_manual_adjustment') return 'adjustment';
    return 'wallet_topup';
};
const walletGroups = new Map();
let walletsWithoutUser = 0;
for (const w of old.userWallets) {
    const userId = userIdFor.get(w.userId);
    if (!userId) { walletsWithoutUser += num(w.balance); continue; }
    if (!walletGroups.has(userId)) walletGroups.set(userId, []);
    walletGroups.get(userId).push(w);
}
for (const [userId, wallets] of walletGroups) {
    const balance = sum(wallets, (w) => w.balance);
    const txns = wallets.flatMap((w) => w.transactions || []).filter((t) => t.status === 'Completed' && num(t.amount) > 0).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    put('wallets', { entityType: 'user', entityId: userId, balance, referralEarnings: sum(txns.filter((t) => CATEGORY(t) === 'referral_reward'), (t) => t.amount), ...stamps(wallets[0]) });
    let running = 0;
    for (const t of txns) {
        const debit = t.type === 'deduction';
        running = r2(running + (debit ? -1 : 1) * num(t.amount));
        put('transactions', { id: t._id, orderId: orderRow.has(t.orderId) ? t.orderId : null, entityType: 'user', entityId: userId, type: debit ? 'debit' : 'credit', amount: r2(t.amount), balanceAfter: running, status: 'completed', description: str(t.description), category: CATEGORY(t), metadata: { from: 'old_app', source: t.metadata?.source || null }, ...stamps(t) });
    }
    if (Math.abs(running - balance) > 0.01) fail(`customer wallet ${userId}: history says ${running}, balance says ${balance}`);
}
note('Wallet money of customers who no longer exist, left out (Rs)', r2(walletsWithoutUser));

// ----- restaurant payouts. Balance here = delivered orders' share - withdrawals - settlements.
const shareOf = new Map();
for (const t of out.food_transactions) if (t.restaurantShare > 0) shareOf.set(t.restaurantId, r2((shareOf.get(t.restaurantId) || 0) + t.restaurantShare));
const oldBalance = new Map(old.restWallets.filter((w) => restaurantById.has(w.restaurantId)).map((w) => [w.restaurantId, r2(w.totalBalance)]));
const owedFile = opt('owed') ? new Map(readFileSync(opt('owed'), 'utf8').split(/\r?\n/).map((l) => l.split(',')).filter((c) => isId(str(c[0]))).map((c) => [str(c[0]), r2(c[1])])) : null;
const owedTo = (id) => (owedFile ? owedFile.get(id) || 0 : REST_MODE === 'carry' ? oldBalance.get(id) || 0 : 0);
const withdrawnBy = new Map();
for (const w of old.restWithdrawals) {
    const restaurantId = w.restaurantId?._id || w.restaurantId;
    if (!restaurantById.has(restaurantId) || num(w.amount) < 1) continue;
    const status = str(w.status).toLowerCase();
    if (!['pending', 'approved', 'rejected'].includes(status)) continue;
    if (status !== 'rejected') withdrawnBy.set(restaurantId, r2((withdrawnBy.get(restaurantId) || 0) + num(w.amount)));
    put('food_restaurant_withdrawals', { id: w._id, restaurantId, amount: r2(w.amount), status, rejectionReason: orNull(w.rejectionReason), processedAt: w.processedAt || null, ...stamps(w) });
}
const restaurantMoney = [];
const transactionsOf = new Map();
for (const t of out.food_transactions) if (t.restaurantShare > 0) { if (!transactionsOf.has(t.restaurantId)) transactionsOf.set(t.restaurantId, []); transactionsOf.get(t.restaurantId).push(t); }
for (const [restaurantId, earned] of shareOf) {
    const owed = Math.min(owedTo(restaurantId), r2(earned - (withdrawnBy.get(restaurantId) || 0)));
    const settled = r2(earned - (withdrawnBy.get(restaurantId) || 0) - owed);
    const list = transactionsOf.get(restaurantId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (settled > 0) put('settlements', { id: hashId('settlement', 'restaurant', restaurantId), entityType: 'restaurant', entityId: restaurantId, amount: settled, status: 'processed', payoutRef: 'OLD-APP', processedAt: NOW, periodStart: list.at(-1).createdAt, periodEnd: list[0].createdAt, notes: 'Paid before the move from the old app', createdAt: NOW, updatedAt: NOW });
    // Newest orders stay open up to what is owed, so the balance sheet lists them.
    let open = 0;
    for (const t of list) { if (r2(open + t.restaurantShare) > owed) break; open = r2(open + t.restaurantShare); t.isRestaurantSettled = false; t.restaurantSettledAt = null; }
    restaurantMoney.push({ id: restaurantId, name: str(restaurantById.get(restaurantId).name), deliveredOrders: list.length, earned, oldAppBalance: oldBalance.get(restaurantId) || 0, owedInNewApp: owed });
}
for (const [id, amount] of owedFile || []) if (amount > 0 && !shareOf.has(id)) fail(`--owed lists ${id}, which has no delivered orders`);

// ----- rider money
const RW_STATUS = { pending: 'pending', approved: 'approved', processed: 'approved', rejected: 'rejected' };
const riderOut = new Map();
for (const w of old.riderWithdrawals) {
    const id = w.deliveryId?._id || w.deliveryId || w.deliveryPartnerId;
    const status = RW_STATUS[str(w.status).toLowerCase()];
    if (!riderById.has(id) || !status || num(w.amount) < 1) continue;
    if (status !== 'rejected') riderOut.set(id, r2((riderOut.get(id) || 0) + num(w.amount)));
    put('food_delivery_withdrawals', { id: w._id, deliveryPartnerId: id, amount: r2(w.amount), status, processedAt: w.processedAt || null, bankDetails: w.bankDetails || null, upiId: orNull(w.upiId), ...stamps(w) });
}
const earnedBy = new Map();
const cashBy = new Map();
for (const o of out.food_orders) {
    if (o.orderStatus !== 'delivered' || !o.dispatchDeliveryPartnerId) continue;
    earnedBy.set(o.dispatchDeliveryPartnerId, r2((earnedBy.get(o.dispatchDeliveryPartnerId) || 0) + o.riderEarning));
    if (o.paymentMethod === 'cash') cashBy.set(o.dispatchDeliveryPartnerId, r2((cashBy.get(o.dispatchDeliveryPartnerId) || 0) + o.total));
}
const riderMoney = [];
const walletOfRider = new Map(old.riderWallets.map((w) => [w.deliveryId, w]));
for (const d of old.riders) {
    const w = walletOfRider.get(d._id);
    const pocket = r2(w?.totalBalance);
    const cash = RIDER_CASH === 'zero' ? 0 : r2(w?.cashInHand);
    const earned = earnedBy.get(d._id) || 0;
    const collected = cashBy.get(d._id) || 0;
    const gap = r2(pocket - (earned - (riderOut.get(d._id) || 0)));
    // The opening entries that make this app's own sums give the old balances.
    if (gap > 0) put('food_delivery_bonus_transactions', { id: hashId('bonus', d._id), deliveryPartnerId: d._id, transactionId: `OLDAPP-${d._id}`, amount: gap, reference: 'Opening balance from the old app', createdAt: NOW, updatedAt: NOW });
    if (gap < 0) put('settlements', { id: hashId('settlement', 'rider', d._id), entityType: 'deliveryBoy', entityId: d._id, amount: -gap, status: 'processed', payoutRef: 'OLD-APP', processedAt: NOW, notes: 'Paid before the move from the old app', createdAt: NOW, updatedAt: NOW });
    if (cash > collected + 0.01) fail(`rider ${d._id} holds ${cash} but delivered only ${collected} of cash orders`);
    if (r2(collected - cash) > 0) put('food_delivery_cash_deposits', { id: hashId('deposit', d._id), deliveryPartnerId: d._id, amount: r2(collected - cash), paymentMethod: 'cash', status: 'Completed', adminNote: 'Cash handed in before the move from the old app', createdAt: NOW, updatedAt: NOW });
    if (pocket || cash || collected) riderMoney.push({ id: d._id, name: str(d.name), status: d.status, deliveries: riderDeliveries.get(d._id) || 0, walletBalance: pocket, cashInHand: cash, cashCollectedInOldApp: collected });
}
for (const row of out.food_delivery_partners) row.totalDeliveries = riderDeliveries.get(row.id) || 0;

for (const s of old.safety) {
    const userId = userIdFor.get(s.userId);
    if (userId && str(s.message)) put('food_safety_emergency_reports', { id: s._id, userId, userName: str(s.userName), userEmail: str(s.userEmail), userPhone: str(s.userPhone), message: cut(s.message, 4000), status: ['unread', 'read', 'urgent', 'resolved'].includes(s.status) ? s.status : 'read', priority: ['low', 'medium', 'high', 'critical'].includes(s.priority) ? s.priority : 'medium', ...stamps(s) });
}

// ---------------------------------------------------------------- writing

/** Rows that belong to customers, restaurants, riders and orders. Anything not listed is kept. */
const REPLACED = `food_refresh_tokens food_otps transactions wallets refunds payments settlements food_order_refunds food_change_credits food_upi_collections
 food_transaction_history food_transactions food_order_items food_order_item_ratings food_order_status_history food_order_dispatch_offers food_order_notifications
 food_chat_messages food_chat_conversations food_support_ticket_status_history food_support_tickets food_restaurant_support_tickets food_delivery_support_tickets
 food_delivery_order_emergency_requests food_safety_emergency_reports food_feedback_experiences food_offer_usages food_offers food_orders food_user_carts food_shared_carts
 food_user_favorites food_user_addresses food_referral_logs food_addon_variant_prices food_addons food_item_commissions food_item_variants food_items food_categories
 food_restaurant_menus food_restaurant_outlet_timings food_restaurant_commissions food_restaurant_withdrawals food_restaurant_bank_changes food_restaurant_profile_changes
 food_restaurant_slug_history food_restaurant_subscription_history food_subscription_transactions food_subscription_invoices food_dining_restaurants food_gourmet_restaurants
 food_delivery_withdrawals food_delivery_cash_deposits food_delivery_bonus_transactions food_earning_addon_history food_delivery_partner_sessions food_payout_statements
 food_notifications food_funnel_events food_restaurants food_delivery_partners food_users food_rider_cohort_zones food_rider_cohorts
 food_landing_zone_settings food_referral_zone_settings food_surge_rules food_admin_cities food_zones food_cities`.split(/\s+/).filter(Boolean);
// Kept tables with a row per zone: the zones they point at are replaced, so only those rows go.
const PER_ZONE = ['food_fee_settings', 'food_home_promotion_banners', 'food_offer_banners', 'top_banners'];

const pool = new pg.Client({ connectionString: process.env.DATABASE_URL.replace(/\?schema=.*$/, '') });
await pool.connect();
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const [{ db }] = await q('select current_database() as db');
if (opt('target-db') !== db) fail(`--target-db says ${opt('target-db')}, DATABASE_URL points at ${db}`);
if (db === LIVE_DB) {
    const backup = opt('backup');
    if (!opt('live') || !backup || backup === true) fail('the live database needs --live and --backup=<file>');
    if (!existsSync(backup) || statSync(backup).size < 100000 || Date.now() - statSync(backup).mtimeMs > 2 * 3600e3) fail('the backup file is missing, too small, or over 2 hours old');
}

const columns = new Map();
for (const c of await q("select table_name t, column_name c, data_type d from information_schema.columns where table_schema='public'")) {
    if (!columns.has(c.t)) columns.set(c.t, new Map());
    columns.get(c.t).set(c.c, c.d);
}
const links = await q(`select conrelid::regclass::text child, confrelid::regclass::text parent from pg_constraint where contype='f' and connamespace='public'::regnamespace and conrelid<>confrelid`);
const strip = (t) => t.replace(/"/g, '');
/** Parents before children. */
const ordered = (tables) => {
    const done = new Set();
    const result = [];
    while (result.length < tables.length) {
        const ready = tables.filter((t) => !done.has(t) && links.every((l) => strip(l.child) !== t || !tables.includes(strip(l.parent)) || done.has(strip(l.parent))));
        if (!ready.length) fail(`circular links between: ${tables.filter((t) => !done.has(t)).join(', ')}`);
        for (const t of ready) { done.add(t); result.push(t); }
    }
    return result;
};

const started = Date.now();
await q('begin');
try {
    await q("set local timezone = 'UTC'");
    const removed = {};
    for (const t of PER_ZONE) removed[t] = (await pool.query(`delete from "${t}" where "zoneId" is not null`)).rowCount;
    for (const t of ordered(REPLACED.filter((x) => columns.has(x))).reverse()) removed[t] = (await pool.query(`delete from "${t}"`)).rowCount;
    console.log(`Removed from ${db} first: ${Object.entries(removed).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join(', ') || 'nothing'}`);

    for (const table of ordered(Object.keys(out))) {
        const rows = out[table];
        const cols = columns.get(table);
        if (!cols) fail(`no table ${table}`);
        const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        for (const n of names) if (!cols.has(n)) fail(`${table} has no column ${n}`);
        // Same columns on every row, so a missing one cannot turn into an accidental null.
        for (const r of rows) for (const n of names) if (!(n in r)) r[n] = null;
        const list = names.map((n) => `"${n}"`).join(', ');
        const self = table === 'food_users';
        for (let i = 0; i < rows.length; i += 1000) {
            const chunk = rows.slice(i, i + 1000).map((r) => (self ? { ...r, referredById: null } : r));
            await q(`insert into "${table}" (${list}) select ${list} from jsonb_populate_recordset(null::"${table}", $1::jsonb)`, [JSON.stringify(chunk)]);
        }
        if (self) {
            const refs = rows.filter((r) => r.referredById).map((r) => ({ id: r.id, ref: r.referredById }));
            await q('update food_users u set "referredById" = x.ref from jsonb_to_recordset($1::jsonb) as x(id text, ref text) where u.id = x.id', [JSON.stringify(refs)]);
        }
        console.log(`  ${String(rows.length).padStart(6)}  ${table}`);
    }

    // ------------------------------------------------------------ checking
    const checks = [];
    const check = (name, expected, got) => checks.push({ name, expected, got, ok: Math.abs(num(expected) - num(got)) < 0.01 });
    const one = async (sql) => Object.values((await q(sql))[0])[0];
    check('orders', old.orders.length, await one('select count(*) from food_orders'));
    check('delivered orders', old.orders.filter((o) => o.status === 'delivered').length, await one("select count(*) from food_orders where \"orderStatus\"='delivered'"));
    check('value of all orders (Rs)', sum(old.orders, (o) => o.pricing?.total), await one('select sum(total) from food_orders'));
    check('order items', old.orders.reduce((n, o) => n + (o.items || []).length, 0), await one('select count(*) from food_order_items'));
    check('restaurants', old.restaurants.length, await one('select count(*) from food_restaurants'));
    check('active restaurants', old.restaurants.filter((r) => r.isActive).length, await one("select count(*) from food_restaurants where status='approved'"));
    check('dishes', oldDishes, await one('select count(*) from food_items'));
    check('riders', old.riders.length, await one('select count(*) from food_delivery_partners'));
    check('customers with a login', customers.length - mergedAccounts, await one(`select count(*) from food_users where "deletedAt" is null`));
    check('customer wallet money (Rs)', r2(sum(old.userWallets, (w) => w.balance) - walletsWithoutUser), await one("select sum(balance) from wallets where \"entityType\"='user'"));
    check('wallets whose history does not add up', 0, await one(`select count(*) from wallets w where balance <> (select coalesce(sum(case when t.type='credit' then amount else -amount end),0) from transactions t where t."entityType"=w."entityType" and t."entityId"=w."entityId")`));
    check('zones without a shape', 0, await one('select count(*) from food_zones where boundary is null'));
    check('restaurants with a pin the map did not take', 0, await one('select count(*) from food_restaurants where latitude is not null and location is null'));
    check('dishes priced 0', 0, await one('select count(*) from food_items where price <= 0'));
    check('money owed to restaurants (Rs)', sum(restaurantMoney, (r) => r.owedInNewApp), await one(`select coalesce(sum(x.earned - coalesce(w.s,0) - coalesce(p.s,0)),0) from (select t."restaurantId" id, sum(t."restaurantShare") earned from food_transactions t join food_orders o on o.id=t."orderId" where o."orderStatus"='delivered' group by 1) x left join (select "restaurantId" id, sum(amount) s from food_restaurant_withdrawals where status<>'rejected' group by 1) w using(id) left join (select "entityId" id, sum(amount) s from settlements where "entityType"='restaurant' group by 1) p using(id)`));
    check('riders\' cash in hand (Rs)', RIDER_CASH === 'zero' ? 0 : sum(old.riderWallets.filter((w) => riderById.has(w.deliveryId)), (w) => w.cashInHand), await one(`select (select coalesce(sum(total - "walletAmount" - "onlineAmount"),0) from food_orders where "orderStatus"='delivered' and "paymentMethod"='cash' and "dispatchDeliveryPartnerId" is not null) - (select coalesce(sum(amount),0) from food_delivery_cash_deposits where status='Completed')`));
    console.log('\nChecks');
    for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'BAD '} ${c.name}: old ${c.expected}, new ${c.got}`);
    console.log('\nNotes');
    for (const n of notes) console.log(`  - ${n}`);
    console.log(`  - Photo links: ${mediaRewritten} (${mediaPaths.size} different files)${MEDIA_BASE ? ` now under ${MEDIA_BASE}` : ', still on api.quickspicy.in'}`);

    if (REPORT_DIR) {
        mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
        const csv = (rows) => [Object.keys(rows[0] || {}).join(','), ...rows.map((r) => Object.values(r).map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');
        const save = (name, text) => writeFileSync(path.join(REPORT_DIR, name), text, { mode: 0o600 });
        save('restaurant-balances.csv', csv(restaurantMoney.sort((a, b) => b.oldAppBalance - a.oldAppBalance)));
        save('rider-balances.csv', csv(riderMoney.sort((a, b) => b.cashInHand - a.cashInHand)));
        save('media-files.txt', [...mediaPaths].sort().join('\n'));
        save('summary.json', JSON.stringify({ db, applied: APPLY, at: NOW, options: { REST_MODE, RIDER_CASH, MEDIA_BASE }, checks, notes }, null, 2));
    }
    const bad = checks.filter((c) => !c.ok);
    if (bad.length) throw new Error(`${bad.length} check(s) failed, nothing was saved`);
    await q(APPLY ? 'commit' : 'rollback');
    console.log(`\n${APPLY ? 'SAVED' : 'DRY RUN, nothing saved'} in ${Math.round((Date.now() - started) / 1000)}s`);
} catch (error) {
    await pool.query('rollback').catch(() => {});
    console.error(`\nROLLED BACK: ${error.message}${error.detail ? ` | ${error.detail}` : ''}${error.table ? ` | table ${error.table}` : ''}`);
    process.exitCode = 1;
} finally {
    await pool.end();
}
