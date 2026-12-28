import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../config/prisma.js';
import { startTestServer } from '../../utils/testHttp.js';
import { uniquePhone, uniqueTag } from '../../utils/testIds.js';
import { testPatch } from '../../utils/testGeo.js';
import { savePlatformSetting } from '../../modules/food/admin/services/platformSettings.service.js';
import { limitedPath } from './limitedSession.js';

/**
 * Customer login with OTPs switched off. The number is unproven, so the login
 * may order, and must learn and change nothing about the account it names.
 */
const HERE = testPatch(31);
const tag = uniqueTag('NoOtp');
const A = '/api/v1/food';
const SECRET = `${tag}SecretStreet`;
const phones = [];
let http; let before; let zone; let restaurant; let dish; let owner; let oldOrder; let ownerSession;

const ADDRESS = {
    label: 'Home', name: 'A', phone: '9811122233', street: `${tag} New Road`, city: 'Indore', state: 'MP', zipCode: '452001',
    latitude: HERE.lat, longitude: HERE.lng + 0.005,
    location: { type: 'Point', coordinates: [HERE.lng + 0.005, HERE.lat] },
};
const otp = (required) => savePlatformSetting('login_setup', { ...(before?.value || {}), customerOtpRequired: required });
const newPhone = () => { const p = uniquePhone('7'); phones.push(p); return p; };
const login = async (phone, extra = {}) => {
    const { status, body } = await http.post(`${A}/auth/user/verify-otp`, { body: { phone, otp: '0000', ...extra } });
    assert.equal(status, 200, JSON.stringify(body));
    return body.data;
};
const realLogin = async (phone) => {
    await http.post(`${A}/auth/user/request-otp`, { body: { phone } });
    const code = (await prisma.foodOtp.findUnique({ where: { phone } })).otp;
    return (await http.post(`${A}/auth/user/verify-otp`, { body: { phone, otp: code } })).body.data;
};
const orderBody = (extra = {}) => ({
    restaurantId: restaurant.id, items: [{ itemId: dish.id, name: 'Biryani', price: 200, quantity: 1 }],
    address: ADDRESS, paymentMethod: 'cash', customerName: 'Someone', customerPhone: '9000000001',
    pricing: { subtotal: 200, total: 200 }, ...extra,
});

test.before(async () => {
    http = await startTestServer();
    before = await prisma.foodPlatformSetting.findUnique({ where: { key: 'login_setup' } });
    zone = await prisma.foodZone.create({ data: { name: `${tag} Zone`, coordinates: HERE.ring, isActive: true } });
    restaurant = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Kitchen`, ownerName: 'Owner', ownerPhone: uniquePhone('9'), status: 'approved',
            zoneId: zone.id, latitude: HERE.lat, longitude: HERE.lng, isAcceptingOrders: true, outsideHoursOverride: true,
        },
    });
    dish = await prisma.foodItem.create({ data: { restaurantId: restaurant.id, name: 'Biryani', price: 200, approvalStatus: 'approved', isAvailable: true } });

    await otp(true);
    owner = await prisma.foodUser.create({ data: { name: `${tag} Owner`, email: `${tag}@example.com`, phone: newPhone(), fcmTokens: [`${tag}-push`] } });
    ownerSession = await realLogin(owner.phone);
    await prisma.userAddress.create({ data: { userId: owner.id, street: SECRET, city: 'Indore', state: 'MP', isDefault: true, latitude: HERE.lat, longitude: HERE.lng } });
    await prisma.wallet.create({ data: { entityType: 'user', entityId: owner.id, balance: 5000 } });
    const placed = await http.post(`${A}/orders`, { token: ownerSession.accessToken, body: orderBody({ address: { ...ADDRESS, street: SECRET } }) });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    oldOrder = await prisma.foodOrder.findFirst({ where: { userId: owner.id } });
    assert.equal(oldOrder.loginSession, null);
});

test.after(async () => {
    if (before) await prisma.foodPlatformSetting.update({ where: { key: 'login_setup' }, data: { value: before.value } });
    else await prisma.foodPlatformSetting.deleteMany({ where: { key: 'login_setup' } });
    const users = (await prisma.foodUser.findMany({ where: { phone: { in: phones } }, select: { id: true } })).map((u) => u.id);
    const orders = (await prisma.foodOrder.findMany({ where: { restaurantId: restaurant.id }, select: { id: true } })).map((o) => o.id);
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: [...users, restaurant.id] } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: orders } } });
    await prisma.foodTransaction.deleteMany({ where: { orderId: { in: orders } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: orders } } });
    await prisma.wallet.deleteMany({ where: { entityId: { in: users } } });
    await prisma.foodRefreshToken.deleteMany({ where: { userId: { in: users } } });
    await prisma.foodOtp.deleteMany({ where: { phone: { in: phones } } });
    await prisma.foodItem.deleteMany({ where: { restaurantId: restaurant.id } });
    await prisma.foodRestaurant.deleteMany({ where: { id: restaurant.id } });
    await prisma.foodUser.deleteMany({ where: { id: { in: users } } });
    await prisma.foodZone.deleteMany({ where: { id: zone.id } });
    await http.close();
    await prisma.$disconnect();
});

test('an OTP is asked for unless the admin switched exactly that off', async () => {
    // What live has saved today: the old page's switches, all off.
    for (const value of [{ loginOptions: { otpLogin: false }, verification: { phoneVerification: false } }, { customerOtpRequired: 'false' }, { customerOtpRequired: true }]) {
        await savePlatformSetting('login_setup', value);
        const phone = newPhone();
        const { status } = await http.post(`${A}/auth/user/verify-otp`, { body: { phone, otp: '0000' } });
        assert.equal(status, 401, JSON.stringify(value));
        assert.equal(await prisma.foodUser.count({ where: { phone } }), 0);
    }
});

test('switched off: new and existing customers log in, no code is made, and the owner is not disturbed', async () => {
    await otp(false);
    const phone = newPhone();
    const asked = await http.post(`${A}/auth/user/request-otp`, { body: { phone } });
    assert.equal(asked.body.data.otpRequired, false);
    assert.equal(await prisma.foodOtp.count({ where: { phone } }), 0);
    const fresh = await login(phone);
    assert.equal(fresh.isNewUser, true, 'a new customer is asked for a name');

    const known = await login(owner.phone, { fcmToken: `${tag}-stranger`, platform: 'web', name: 'Stranger' });
    assert.equal(known.isNewUser, false);
    assert.ok(!JSON.stringify(known.user).includes(tag), 'neither name nor email is shown');
    const row = await prisma.foodUser.findUnique({ where: { id: owner.id } });
    assert.deepEqual(row.fcmTokens, [`${tag}-push`], 'pushes stay on the owner\'s phone');
    assert.equal(row.name, `${tag} Owner`);
    const still = await http.get(`${A}/user/wallet`, { token: ownerSession.accessToken });
    assert.equal(still.status, 200, 'the owner stays signed in');
    assert.ok(JSON.stringify(still.body).includes('5000'));
});

test('nothing private is readable or changeable', async () => {
    const { accessToken: token } = await login(owner.phone);
    const reads = ['/auth/me', '/user/profile', '/user/wallet', '/user/cashback', '/user/order-rewards', '/user/refunds', '/user/addresses',
        '/user/favorites', '/user/order-again', '/user/reorder', '/user/support/my-tickets', '/user/safety-emergency-reports',
        '/orders', '/payments/wallet/balance', '/payments/wallet/transactions', '/notifications/inbox'];
    for (const path of reads) {
        const { status, body } = await http.get(A + path, { token });
        const text = JSON.stringify(body);
        assert.ok(status < 500, `${path} ${status} ${text}`);
        for (const secret of [SECRET, `${tag} Owner`, `${tag}@example.com`, '5000', oldOrder.id, oldOrder.orderId]) {
            assert.ok(!text.includes(secret), `${path} shows ${secret}`);
        }
    }
    for (const id of [oldOrder.id, oldOrder.orderId, encodeURIComponent(oldOrder.orderId)]) {
        for (const path of ['', '/payments', '/drop-otp', '/invoice', '/invoice.html', '/invoice.pdf', '/route']) {
            assert.equal((await http.get(`${A}/orders/${id}${path}`, { token })).status, 404, `order${path}`);
        }
        for (const path of ['payments', 'transactions', 'refunds']) {
            assert.equal((await http.get(`${A}/payments/orders/${id}/${path}`, { token })).status, 404);
        }
        assert.equal((await http.request('PATCH', `${A}/orders/${id}/cancel`, { token, body: { reason: 'x' } })).status, 404);
        assert.equal((await http.post(`${A}/orders/verify-payment`, { token, body: { orderId: id } })).status, 404);
    }
    const address = await prisma.userAddress.findFirst({ where: { userId: owner.id, street: SECRET } });
    assert.equal((await http.request('PATCH', `${A}/user/addresses/${address.id}`, { token, body: { street: 'Mine now' } })).status, 400);
    assert.equal((await http.request('DELETE', `${A}/user/addresses/${address.id}`, { token })).status, 400);

    const refused = [['DELETE', '/user/account'], ['DELETE', '/user/profile'], ['DELETE', '/auth/account'], ['POST', '/user/wallet/topup/order'],
        ['POST', '/user/referrals/apply'], ['GET', '/user/referrals/details'], ['GET', '/chat/conversations'], ['POST', '/user/support/ticket'],
        ['POST', `/orders/${oldOrder.id}/tip`], ['GET', '/USER/wallet'], ['GET', '/user//wallet'], ['POST', '/uploads/image']];
    for (const [method, path] of refused) {
        const { status } = await http.request(method, A + path, { token, ...(method === 'GET' ? {} : { body: {} }) });
        assert.ok([403, 404].includes(status), `${method} ${path} ${status}`);
    }
    await http.request('PATCH', `${A}/user/profile`, { token, body: { name: 'Stolen', email: 'x@example.com' } });
    const push = await http.post('/api/v1/fcm-tokens/save', { token, body: { token: `${tag}-stranger`, platform: 'web' } });
    assert.equal(push.status, 200);
    const row = await prisma.foodUser.findUnique({ where: { id: owner.id } });
    assert.equal(row.name, `${tag} Owner`);
    assert.equal(row.email, `${tag}@example.com`);
    assert.ok(!row.fcmTokens.includes(`${tag}-stranger`) && !row.fcmTokenMobile.includes(`${tag}-stranger`));
    assert.equal(row.isActive, true);
});

test('it can order and follow that order; the wallet stays shut; another such login sees none of it', async () => {
    const { accessToken: token } = await login(owner.phone);
    const saved = await http.post(`${A}/user/addresses`, { token, body: { ...ADDRESS } });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await http.get(`${A}/user/addresses`, { token })).body.data.addresses.length, 1);
    assert.equal(await prisma.userAddress.count({ where: { userId: owner.id, isDefault: true, street: SECRET } }), 1, 'the owner\'s default stays');

    const quote = await http.post(`${A}/orders/calculate`, { token, body: { restaurantId: restaurant.id, items: orderBody().items } });
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.data.wallet, undefined);
    for (const extra of [{ paymentMethod: 'wallet' }, { useWallet: true }]) {
        assert.equal((await http.post(`${A}/orders`, { token, body: orderBody(extra) })).status, 400);
    }
    const placed = await http.post(`${A}/orders`, { token, body: orderBody() });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const mine = await prisma.foodOrder.findFirst({ where: { userId: owner.id, loginSession: { not: null } } });
    assert.equal(mine.customerPhone, owner.phone, 'the number logged in with, not the one sent');
    assert.equal((await http.get(`${A}/orders/${mine.id}`, { token })).status, 200);
    const list = JSON.stringify((await http.get(`${A}/orders`, { token })).body);
    assert.ok(list.includes(mine.id) && !list.includes(oldOrder.id));

    const other = (await login(owner.phone)).accessToken;
    assert.equal((await http.get(`${A}/orders/${mine.id}`, { token: other })).status, 404);
    assert.ok(!JSON.stringify((await http.get(`${A}/orders`, { token: other })).body).includes(mine.id));
    assert.equal((await http.get(`${A}/user/addresses`, { token: other })).body.data.addresses.length, 0);
    const full = JSON.stringify((await http.get(`${A}/orders`, { token: ownerSession.accessToken })).body);
    assert.ok(full.includes(mine.id) && full.includes(oldOrder.id), 'the owner sees every order');
    assert.equal(Number((await prisma.wallet.findFirst({ where: { entityId: owner.id } })).balance), 5000);
});

test('a refresh stays limited, and switching OTPs back on ends these logins', async () => {
    const session = await login(owner.phone);
    const fresh = await http.post(`${A}/auth/refresh-token`, { body: { refreshToken: session.refreshToken } });
    assert.equal(fresh.status, 200);
    const token = fresh.body.data.accessToken;
    assert.equal((await http.get(`${A}/user/addresses`, { token })).body.data.addresses.length, 0);
    assert.equal((await http.post(`${A}/user/wallet/topup/order`, { token, body: {} })).status, 403);

    await otp(true);
    assert.equal((await http.get(`${A}/orders`, { token })).status, 401);
    assert.equal((await http.post(`${A}/auth/refresh-token`, { body: { refreshToken: fresh.body.data.refreshToken } })).status, 401);
    assert.equal((await http.get(`${A}/user/wallet`, { token: ownerSession.accessToken })).status, 200);
    assert.equal((await http.post(`${A}/auth/user/verify-otp`, { body: { phone: owner.phone, otp: '0000' } })).status, 401);
});

test('restaurants and riders are asked for an OTP either way', async () => {
    await otp(false);
    for (const who of ['restaurant', 'delivery']) {
        const { status } = await http.post(`${A}/auth/${who}/verify-otp`, { body: { phone: restaurant.ownerPhone, otp: '0000' } });
        assert.equal(status, 401, who);
    }
});

test('paths are compared the way they are listed', () => {
    assert.equal(limitedPath('/api/v1/food/orders/?page=1'), '/food/orders');
    assert.equal(limitedPath('/v1/food/user/wallet'), '/food/user/wallet');
});
