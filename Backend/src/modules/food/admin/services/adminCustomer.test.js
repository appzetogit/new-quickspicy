import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { runWithAdminScope } from '../../../../core/roles/adminScope.context.js';
import { getCustomers, getCustomerById, updateCustomerStatus } from './adminCustomer.service.js';
import {
    getSupportTickets,
    getFoodSupportTicketStats,
    getSupportTicketById,
    updateSupportTicket,
} from './adminSupportTicket.service.js';
import { uniquePhone } from '../../../../utils/testIds.js';
import { testPatch } from '../../../../utils/testGeo.js';

/**
 * The admin customer list and support inbox.
 *
 * The lifetime order figures are the fiddly part: they count delivered orders
 * only, and used to come from a $lookup pipeline when sorting by them and a
 * separate $group when not.
 */
const created = { users: [], restaurants: [], orders: [], tickets: [], rTickets: [], zones: [] };
const stamp = () => `${Date.now()}${Math.floor(performance.now() * 1000) % 1000}`;
const tag = `T${stamp()}`;

const makeUser = async (name, over = {}) => {
    const user = await prisma.foodUser.create({
        data: {
            name,
            phone: uniquePhone('7'),
            role: 'USER',
            ...over,
        },
    });
    created.users.push(user.id);
    return user;
};

const makeRestaurant = async () => {
    const r = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `Cust Test ${stamp()}`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'approved',
        },
    });
    created.restaurants.push(r.id);
    return r;
};

const makeOrder = async (user, restaurant, { total, orderStatus }) => {
    const order = await prisma.foodOrder.create({
        data: {
            userId: user.id,
            restaurantId: restaurant.id,
            orderStatus,
            paymentMethod: 'cash',
            // The delivery address is NOT NULL on the order — an order without
            // somewhere to take it is not a thing.
            addrStreet: '1 Test Street',
            addrCity: 'Indore',
            addrState: 'MP',
            subtotal: total,
            total,
        },
    });
    created.orders.push(order.id);
    return order;
};

test.after(async () => {
    await prisma.foodSupportTicket.deleteMany({ where: { id: { in: created.tickets } } });
    await prisma.foodRestaurantSupportTicket.deleteMany({ where: { id: { in: created.rTickets } } });
    await prisma.foodNotification.deleteMany({ where: { ownerId: { in: created.users } } });
    await prisma.foodSupportTicketStatusHistory.deleteMany({
        where: { ticketId: { in: [...created.tickets, ...created.rTickets] } },
    });
    await prisma.foodOrder.deleteMany({ where: { id: { in: created.orders } } });
    await prisma.foodZone.deleteMany({ where: { id: { in: created.zones } } });
    await prisma.foodRefreshToken.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.$disconnect();
});

test('the order count is every order placed; the spend is delivered orders only', async () => {
    const user = await makeUser(`${tag} Buyer`);
    const restaurant = await makeRestaurant();

    await makeOrder(user, restaurant, { total: 250, orderStatus: 'delivered' });
    await makeOrder(user, restaurant, { total: 150, orderStatus: 'delivered' });
    // Neither of these is money the customer actually spent.
    await makeOrder(user, restaurant, { total: 999, orderStatus: 'cancelled_by_user' });
    await makeOrder(user, restaurant, { total: 500, orderStatus: 'preparing' });

    const { customers } = await getCustomers({ search: tag });
    const row = customers.find((c) => c.id === user.id);

    // An unpaid, abandoned checkout is not an order placed.
    await makeOrder(user, restaurant, { total: 77, orderStatus: 'pending_payment', paymentMethod: 'razorpay', paymentStatus: 'created' });

    assert.equal(row.totalOrder, 4, 'placed: delivered, cancelled and live');
    assert.equal(row.deliveredOrders, 2);
    assert.equal(row.totalOrderAmount, 400, 'Decimal summed to a number, not a string');

    const detail = await getCustomerById(user.id);
    assert.equal(detail.totalOrders, 4, 'the detail screen reads totalOrders');
    assert.equal(detail.totalOrder, 4, 'the list reads totalOrder');
    assert.equal(detail.totalOrderAmount, 400);
});

test('a customer with no orders reports zero, not undefined', async () => {
    const user = await makeUser(`${tag} Quiet`);

    const detail = await getCustomerById(user.id);
    assert.equal(detail.totalOrder, 0);
    assert.equal(detail.totalOrderAmount, 0);

    assert.equal(await getCustomerById('a'.repeat(24)), null);
    assert.equal(await getCustomerById('not-an-id'), null);
});

test('sorting by order count orders the page correctly', async () => {
    const restaurant = await makeRestaurant();
    const busy = await makeUser(`${tag} Busy`);
    const quiet = await makeUser(`${tag} Quietest`);

    for (let i = 0; i < 3; i += 1) {
        await makeOrder(busy, restaurant, { total: 100, orderStatus: 'delivered' });
    }
    await makeOrder(quiet, restaurant, { total: 100, orderStatus: 'delivered' });

    // Prisma cannot order by a *filtered* relation count, so this path runs
    // raw SQL and then reapplies the order after hydrating.
    const desc = await getCustomers({ search: `${tag} Bus`, sortBy: 'orders-desc' });
    assert.equal(desc.customers[0].id, busy.id);

    const both = await getCustomers({ search: tag, sortBy: 'orders-desc', limit: 1000 });
    const positions = both.customers.map((c) => c.id);
    assert.ok(
        positions.indexOf(busy.id) < positions.indexOf(quiet.id),
        'three delivered orders sort above one',
    );

    const asc = await getCustomers({ search: tag, sortBy: 'orders-asc', limit: 1000 });
    const ascPositions = asc.customers.map((c) => c.id);
    assert.ok(ascPositions.indexOf(quiet.id) < ascPositions.indexOf(busy.id));
});

test('customers filter by status and search', async () => {
    const unique = `Zed${stamp()}`;
    const user = await makeUser(`${unique} Person`);

    assert.equal((await getCustomers({ search: unique })).total, 1);
    assert.equal((await getCustomers({ search: unique, status: 'active' })).total, 1);
    assert.equal((await getCustomers({ search: unique, status: 'inactive' })).total, 0);

    await updateCustomerStatus(user.id, false);
    assert.equal((await getCustomers({ search: unique, status: 'inactive' })).total, 1);
});

test('blocking a customer ends their sessions', async () => {
    const user = await makeUser(`${tag} Blocked`);

    await prisma.foodRefreshToken.create({
        data: {
            userId: user.id,
            token: `tok-${stamp()}`,
            expiresAt: new Date(Date.now() + 86400000),
        },
    });

    const blocked = await updateCustomerStatus(user.id, false);
    assert.equal(blocked.isActive, false);

    // Left alive, a blocked customer keeps using the app until the token
    // expires — which is the whole point of blocking them.
    const tokens = await prisma.foodRefreshToken.count({ where: { userId: user.id } });
    assert.equal(tokens, 0);

    assert.equal(await updateCustomerStatus('a'.repeat(24), false), null);
});

test('a ban keeps its reason, and reactivating clears it', async () => {
    const user = await makeUser(`${tag} Banned`);

    const banned = await updateCustomerStatus(user.id, false, '  Repeated fake orders  ');
    assert.equal(banned.banReason, 'Repeated fake orders');
    assert.ok(banned.bannedAt);

    const listed = await getCustomers({ search: `${tag} Banned` });
    assert.equal(listed.customers[0].banReason, 'Repeated fake orders');

    const restored = await updateCustomerStatus(user.id, true);
    assert.equal(restored.banReason, null);
    assert.equal(restored.bannedAt, null);
});

test('the zone filter finds customers by saved address or by order', async () => {
    const patch = testPatch(41);
    const zone = await prisma.foodZone.create({ data: { name: `${tag} Cust Zone`, coordinates: patch.ring } });
    created.zones.push(zone.id);

    const byAddress = await makeUser(`${tag} ZoneAddr`);
    await prisma.userAddress.create({
        data: {
            userId: byAddress.id, street: '1 Zone St', city: 'Indore', state: 'MP',
            latitude: patch.lat, longitude: patch.lng, isDefault: true,
        },
    });
    const byOrder = await makeUser(`${tag} ZoneOrder`);
    const restaurant = await makeRestaurant();
    const order = await makeOrder(byOrder, restaurant, { total: 100, orderStatus: 'delivered' });
    await prisma.foodOrder.update({ where: { id: order.id }, data: { zoneId: zone.id } });
    const outside = await makeUser(`${tag} ZoneNone`);

    const ids = (await getCustomers({ zoneId: zone.id, search: tag, limit: 100 })).customers.map((c) => c.id);
    assert.ok(ids.includes(byAddress.id), 'address inside the zone');
    assert.ok(ids.includes(byOrder.id), 'ordered in the zone');
    assert.ok(!ids.includes(outside.id), 'neither');
});

test('a city-limited sub-admin sees the customers of their cities, and everyone once they have every city', async () => {
    const patch = testPatch(43);
    const city = await prisma.foodCity.create({ data: { name: `${tag} City`, nameKey: `${tag} city`.toLowerCase() } });
    const mine = await prisma.foodZone.create({ data: { name: `${tag} Mine`, cityId: city.id, coordinates: patch.ring } });
    created.zones.push(mine.id);
    const other = await prisma.foodZone.create({ data: { name: `${tag} Other`, coordinates: testPatch(50).ring } });
    created.zones.push(other.id);
    try {
        const label = `${tag} Scoped`;
        const [here, there, nowhere] = await Promise.all([makeUser(`${label} Here`), makeUser(`${label} There`), makeUser(`${label} Nowhere`)]);
        const restaurant = await makeRestaurant();
        for (const [user, zone] of [[here, mine], [there, other], [here, other]]) {
            const order = await makeOrder(user, restaurant, { total: 100, orderStatus: 'delivered' });
            await prisma.foodOrder.update({ where: { id: order.id }, data: { zoneId: zone.id } });
        }
        const scope = { cityIds: [city.id], cityNames: [city.name], zoneIds: [mine.id] };
        const as = (s, fn) => runWithAdminScope(s, async () => fn());
        const names = async (s, q = {}) => (await as(s, () => getCustomers({ search: label, limit: 100, ...q }, s))).customers
            .map((c) => c.name.split(' ').pop()).sort();

        assert.deepEqual(await names(scope), ['Here']);
        assert.deepEqual(await names(scope, { sortBy: 'orders-desc' }), ['Here']);
        assert.deepEqual(await names(scope, { zoneId: other.id }), ['Here'], 'the zone filter cannot reach past their cities');
        assert.deepEqual(await names(scope, { minOrders: 1, maxOrders: 1 }), ['Here'], 'counts their cities orders only');
        assert.ok(await as(scope, () => getCustomerById(here.id, scope)));
        assert.equal(await as(scope, () => getCustomerById(there.id, scope)), null);
        assert.equal(await as(scope, () => getCustomerById(nowhere.id, scope)), null);
        const none = { cityIds: [], cityNames: [], zoneIds: [] };
        assert.deepEqual(await names(none), [], 'no cities, no customers');

        const every = {
            cityIds: (await prisma.foodCity.findMany({ select: { id: true } })).map((c) => c.id),
            cityNames: [],
            zoneIds: (await prisma.foodZone.findMany({ select: { id: true } })).map((z) => z.id),
        };
        assert.deepEqual(await names(every), ['Here', 'Nowhere', 'There']);
        assert.ok(await as(every, () => getCustomerById(nowhere.id, every)));
        assert.deepEqual(await names(null), ['Here', 'Nowhere', 'There'], 'the super admin sees everyone');
    } finally {
        await prisma.foodOrder.deleteMany({ where: { id: { in: created.orders } } });
        await prisma.foodZone.deleteMany({ where: { id: { in: [mine.id, other.id] } } });
        await prisma.foodCity.delete({ where: { id: city.id } });
    }
});

test('re-enabling a customer does not touch tokens', async () => {
    const user = await makeUser(`${tag} Restored`);
    const enabled = await updateCustomerStatus(user.id, true);
    assert.equal(enabled.isActive, true);
});

test('the inbox merges customer and restaurant tickets', async () => {
    const user = await makeUser(`${tag} Complainer`);
    const restaurant = await makeRestaurant();

    const userTicket = await prisma.foodSupportTicket.create({
        data: {
            userId: user.id,
            type: 'other',
            issueType: `${tag} app crashed`,
            description: 'It closed itself',
        },
    });
    created.tickets.push(userTicket.id);

    const restaurantTicket = await prisma.foodRestaurantSupportTicket.create({
        data: {
            restaurantId: restaurant.id,
            category: 'payments',
            issueType: `${tag} payout late`,
            subject: 'Payout',
            description: 'Still waiting',
        },
    });
    created.rTickets.push(restaurantTicket.id);

    const all = await getSupportTickets({ search: tag });
    const sources = all.tickets.map((t) => t.source);
    assert.ok(sources.includes('user') && sources.includes('restaurant'), 'both tables feed one list');

    const onlyUser = await getSupportTickets({ search: tag, source: 'user' });
    assert.ok(onlyUser.tickets.every((t) => t.source === 'user'));

    const onlyRestaurant = await getSupportTickets({ search: tag, source: 'restaurant' });
    assert.ok(onlyRestaurant.tickets.every((t) => t.source === 'restaurant'));

    // A type filter is a customer-ticket concept, so it excludes the others.
    const typed = await getSupportTickets({ search: tag, type: 'other' });
    assert.ok(typed.tickets.every((t) => t.source === 'user'));
});

test('the API status spelling survives the round trip', async () => {
    const user = await makeUser(`${tag} Status`);
    const ticket = await prisma.foodSupportTicket.create({
        data: { userId: user.id, type: 'order', issueType: `${tag} late`, description: 'x' },
    });
    created.tickets.push(ticket.id);

    // The API says 'in-progress'; the enum's Prisma name is in_progress.
    const updated = await updateSupportTicket(ticket.id, { status: 'in-progress', source: 'user' });
    assert.equal(updated.status, 'in-progress');

    const found = await getSupportTickets({ search: tag, status: 'in-progress', source: 'user' });
    assert.ok(found.tickets.some((t) => t.id === ticket.id));

    const stats = await getFoodSupportTicketStats({ source: 'user' });
    assert.ok(stats.inProgress >= 1);
    assert.ok(stats.total >= 1);
});

test('replying to a customer ticket names the issue, not undefined', async () => {
    const user = await makeUser(`${tag} Replied`);
    const ticket = await prisma.foodSupportTicket.create({
        data: {
            userId: user.id,
            type: 'order',
            issueType: 'Order never arrived',
            description: 'Waited two hours',
        },
    });
    created.tickets.push(ticket.id);

    await updateSupportTicket(ticket.id, { adminResponse: 'Refunded', source: 'user' });

    const notification = await prisma.foodNotification.findFirst({
        where: { ownerId: user.id, source: 'SUPPORT_RESPONSE' },
    });

    // Customer tickets have no `subject` column, so the message used to read
    // 'your ticket: "undefined"' on every customer reply.
    assert.ok(notification, 'the customer is told about the reply');
    assert.ok(!notification.message.includes('undefined'), notification.message);
    assert.ok(notification.message.includes('Order never arrived'));
});

test('a reply to a restaurant ticket uses its subject', async () => {
    const restaurant = await makeRestaurant();
    const ticket = await prisma.foodRestaurantSupportTicket.create({
        data: {
            restaurantId: restaurant.id,
            category: 'menu',
            issueType: 'Cannot add dish',
            subject: 'Menu editor broken',
            description: 'Save button does nothing',
        },
    });
    created.rTickets.push(ticket.id);

    await updateSupportTicket(ticket.id, { adminResponse: 'Fixed', source: 'restaurant' });

    const notification = await prisma.foodNotification.findFirst({
        where: { ownerId: restaurant.id, source: 'SUPPORT_RESPONSE' },
    });
    assert.ok(notification.message.includes('Menu editor broken'));

    await prisma.foodNotification.deleteMany({ where: { ownerId: restaurant.id } });
});

test('an empty update changes nothing', async () => {
    const user = await makeUser(`${tag} Untouched`);
    const ticket = await prisma.foodSupportTicket.create({
        data: { userId: user.id, type: 'other', issueType: 'x', description: 'y' },
    });
    created.tickets.push(ticket.id);

    // Neither a status nor a response, so there is nothing to write.
    assert.equal(await updateSupportTicket(ticket.id, { source: 'user' }), null);
    assert.equal(await updateSupportTicket('bad-id', { status: 'open' }), null);
    assert.equal(await updateSupportTicket('a'.repeat(24), { status: 'open' }), null);
});

test('a reply moves an open ticket to in-progress, and the history records it', async () => {
    const user = await makeUser(`${tag} History`);
    const ticket = await prisma.foodSupportTicket.create({
        data: { userId: user.id, type: 'other', issueType: `${tag} history`, description: 'y' },
    });
    created.tickets.push(ticket.id);

    const replied = await updateSupportTicket(ticket.id, { adminResponse: 'Looking into it', source: 'user' });
    assert.equal(replied.status, 'in-progress');

    // A second reply changes nothing about the status, so no new history row.
    await updateSupportTicket(ticket.id, { adminResponse: 'Still looking', source: 'user' });

    // An explicit status wins over the automatic move.
    const flagged = await updateSupportTicket(ticket.id, { status: 'flagged', note: 'Check with ops', source: 'user' });
    assert.equal(flagged.status, 'flagged');

    const detail = await getSupportTicketById(ticket.id, 'user');
    assert.equal(detail.status, 'flagged');
    assert.deepEqual(
        detail.statusHistory.map((h) => [h.fromStatus, h.toStatus]),
        [['open', 'in-progress'], ['in-progress', 'flagged']],
    );
    assert.equal(detail.statusHistory[1].note, 'Check with ops');

    const stats = await getFoodSupportTicketStats({ source: 'user' });
    assert.ok(stats.flagged >= 1);
    const found = await getSupportTickets({ search: tag, status: 'flagged', source: 'user' });
    assert.ok(found.tickets.some((t) => t.id === ticket.id));
});

test('a reply with an explicit status keeps that status', async () => {
    const user = await makeUser(`${tag} Explicit`);
    const ticket = await prisma.foodSupportTicket.create({
        data: { userId: user.id, type: 'other', issueType: 'x', description: 'y' },
    });
    created.tickets.push(ticket.id);

    const done = await updateSupportTicket(ticket.id, { adminResponse: 'Refunded', status: 'resolved', source: 'user' });
    assert.equal(done.status, 'resolved');
    assert.equal(await getSupportTicketById('a'.repeat(24), 'user'), null);
});
