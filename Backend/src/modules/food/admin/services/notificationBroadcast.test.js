import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import {
    createBroadcastNotification,
    getBroadcastNotifications,
    deleteBroadcastNotification,
    getBroadcastAudience,
    getLapsedCustomers,
} from './notificationBroadcast.service.js';
import { createBroadcastNotificationController } from '../controllers/notificationBroadcast.controller.js';
import { broadcastBranch } from '../../../../core/roles/adminScope.service.js';
import { runWithAdminScope } from '../../../../core/roles/adminScope.context.js';
import { testPatch } from '../../../../utils/testGeo.js';

/**
 * Admin broadcasts.
 *
 * The audience is the part with teeth: a broadcast must not reach a suspended
 * restaurant or a rider who was never approved, and deleting one has to take
 * its inbox rows with it.
 */
const created = { admins: [], users: [], restaurants: [], partners: [], broadcasts: [] };
let adminId = null;

test.before(async () => {
    const admin = await prisma.foodAdmin.create({
        data: {
            name: `Broadcaster ${uniqueTag('A')}`,
            email: `${uniqueTag('a')}@admin.test`,
            password: 'x',
        },
    });
    created.admins.push(admin.id);
    adminId = admin.id;
});

test.after(async () => {
    await prisma.foodNotification.deleteMany({ where: { broadcastId: { in: created.broadcasts } } });
    await prisma.notificationBroadcast.deleteMany({ where: { id: { in: created.broadcasts } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.partners } } });
    await prisma.foodAdmin.deleteMany({ where: { id: { in: created.admins } } });
    await prisma.$disconnect();
});

const send = async (body) => {
    const { broadcast, targetPreview, delivery } = await createBroadcastNotification({ body, adminId });
    created.broadcasts.push(broadcast.id);
    // The pushes run after the answer; wait so none outlives its test.
    return { broadcast, targetPreview, push: await delivery };
};

test('a broadcast to thousands is saved quickly, once each, and pushed only to people with a phone', async () => {
    const tag = uniqueTag('L');
    const startId = Date.now();
    const ids = Array.from({ length: 3000 }, (_, i) => `bb${(i + 1).toString(16).padStart(22, '0')}`);
    await prisma.foodUser.createMany({
        data: ids.map((id, i) => ({
            id, name: `${tag} ${i}`, phone: `6${String(startId).slice(-9)}${i}`,
            fcmTokenMobile: i < 2 ? [`${tag}-token-${i}`] : [],
        })),
    });
    created.users.push(...ids);

    const startedAt = Date.now();
    const { broadcast, push } = await send({
        title: 'Big', message: 'To many', targetType: 'CUSTOM', targetIds: ids,
    });
    assert.ok(Date.now() - startedAt < 10000, 'well inside the 30 s the admin page waits');

    assert.equal(await prisma.foodNotification.count({ where: { broadcastId: broadcast.id } }), 3000);
    assert.equal(push.reachable, 2, 'only the two with a registered phone');
    const { items } = await getBroadcastNotifications({ page: 1, limit: 100 });
    const row = items.find((i) => i.id === broadcast.id);
    assert.equal(row.targetCount, 3000);
    assert.equal(row.targets, undefined, 'the history does not carry the whole audience');
});

test('with a branch picked, only that branch gets it', async () => {
    const tag = uniqueTag('BR');
    const NORTH = testPatch(30);
    const SOUTH = testPatch(31);
    const city = await prisma.foodCity.create({ data: { name: `${tag} City`, nameKey: `${tag} city`.toLowerCase() } });
    const zones = [];
    const people = {};
    try {
        for (const [name, patch] of [['North', NORTH], ['South', SOUTH]]) {
            const z = await prisma.foodZone.create({ data: { name: `${tag} ${name}`, coordinates: patch.ring, isActive: true, cityId: city.id } });
            zones.push(z.id);
            const u = await prisma.foodUser.create({ data: { name: `${tag} ${name}`, phone: uniquePhone('6') } });
            created.users.push(u.id);
            await prisma.userAddress.create({
                data: { userId: u.id, label: 'Home', street: '1 St', city: 'T', state: 'AP', latitude: patch.lat, longitude: patch.lng },
            });
            const r = await prisma.foodRestaurant.create({
                data: { restaurantName: `${tag} ${name}`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved', zoneId: z.id },
            });
            created.restaurants.push(r.id);
            const p = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} ${name}`, phone: uniquePhone('8'), status: 'approved', zoneId: z.id } });
            created.partners.push(p.id);
            people[name] = [u.id, r.id, p.id].sort();
        }
        // Signed up, no address and no order: in no branch.
        const nobody = await prisma.foodUser.create({ data: { name: `${tag} None`, phone: uniquePhone('6') } });
        created.users.push(nobody.id);

        // Through the controller, as the page sends it.
        const post = async (body, headers = {}) => {
            const res = { status(code) { this.code = code; return this; }, json(b) { this.body = b; return this; } };
            await createBroadcastNotificationController({
                body: { title: tag, message: 'Hello', ...body }, headers,
                user: { userId: adminId }, adminAccess: { id: adminId, adminType: 'super_admin' },
            }, res);
            const id = res.body?.data?.broadcast?.id;
            if (id) created.broadcasts.push(id);
            return { code: res.code, body: res.body, id };
        };
        const sentTo = async (id) => (await prisma.foodNotification.findMany({ where: { broadcastId: id }, select: { ownerId: true } })).map((n) => n.ownerId).sort();

        const north = await post({ targetType: 'ALL', branch: zones[0] });
        assert.equal(north.code, 201, JSON.stringify(north.body));
        assert.deepEqual(await sentTo(north.id), people.North);
        // A page loaded before this change sends the pick only as a header.
        const viaHeader = await post({ targetType: 'USER' }, { 'x-admin-zone': zones[1] });
        assert.equal((await sentTo(viaHeader.id)).length, 1);
        assert.ok(people.South.includes((await sentTo(viaHeader.id))[0]));
        const wholeCity = await post({ targetType: 'ALL', branch: `city:${city.id}` });
        assert.deepEqual(await sentTo(wholeCity.id), [...people.North, ...people.South].sort());

        const { items } = await getBroadcastNotifications({ page: 1, limit: 100 });
        assert.equal(items.find((i) => i.id === north.id).targetLabel, `ALL • ${tag} North`);

        // A branch that is gone is refused, not sent to everyone.
        const gone = await post({ targetType: 'ALL', branch: 'f'.repeat(24) });
        assert.equal(gone.code, 400);
        assert.equal(gone.id, undefined);

        const { scope } = await broadcastBranch({ id: adminId, adminType: 'super_admin' }, zones[0]);
        assert.deepEqual(await runWithAdminScope(scope, () => getBroadcastAudience()), { customers: 1, customersWithPush: 0, restaurants: 1, riders: 1 });
        await prisma.foodUser.updateMany({ where: { id: { in: created.users } }, data: { createdAt: new Date('2020-01-01') } });
        const lapsed = await runWithAdminScope(scope, () => getLapsedCustomers({ days: 30, includeNeverOrdered: true }));
        assert.deepEqual(lapsed.customers.map((c) => c.name), [`${tag} North`]);
    } finally {
        await prisma.userAddress.deleteMany({ where: { userId: { in: created.users } } });
        await prisma.foodDeliveryPartner.updateMany({ where: { id: { in: created.partners } }, data: { zoneId: null } });
        await prisma.foodRestaurant.updateMany({ where: { id: { in: created.restaurants } }, data: { zoneId: null } });
        await prisma.foodZone.deleteMany({ where: { id: { in: zones } } });
        await prisma.foodCity.deleteMany({ where: { id: city.id } });
    }
});

test('a restaurant broadcast skips restaurants that are not approved', async () => {
    const tag = uniqueTag('B');
    const approved = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Open`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            ownerEmail: `${tag}@rest.test`,
            status: 'approved',
        },
    });
    const pending = await prisma.foodRestaurant.create({
        data: {
            restaurantName: `${tag} Waiting`,
            ownerName: 'Owner',
            ownerPhone: uniquePhone('9'),
            status: 'pending',
        },
    });
    created.restaurants.push(approved.id, pending.id);

    const { broadcast } = await send({
        title: 'Menu deadline',
        message: 'Please update your menu',
        targetType: 'RESTAURANT',
    });

    assert.equal(broadcast.targetType, 'RESTAURANT');
    assert.deepEqual(broadcast.targetIds, [], 'only a custom broadcast records ids');

    const reached = await prisma.foodNotification.findMany({
        where: { broadcastId: broadcast.id },
        select: { ownerId: true, ownerType: true, metadata: true },
    });
    const ids = reached.map((n) => n.ownerId);
    assert.ok(ids.includes(approved.id));
    assert.ok(!ids.includes(pending.id), 'an unapproved restaurant is not an audience');
    assert.ok(reached.every((n) => n.ownerType === 'RESTAURANT'));

    // The audience is snapshotted so the history survives the accounts changing.
    const snapshot = broadcast.targets.find((t) => t.ownerId === approved.id);
    assert.equal(snapshot.label, `${tag} Open`);
    assert.ok(snapshot.subLabel.includes(`${tag}@rest.test`));

    const inbox = reached.find((n) => n.ownerId === approved.id);
    assert.equal(inbox.metadata.ownerLabel, `${tag} Open`);
});

test('a custom broadcast records exactly the ids it was given', async () => {
    const tag = uniqueTag('C');
    const one = await prisma.foodUser.create({ data: { name: `${tag} One`, phone: uniquePhone('5') } });
    const two = await prisma.foodUser.create({ data: { name: `${tag} Two`, phone: uniquePhone('5') } });
    const off = await prisma.foodUser.create({
        data: { name: `${tag} Gone`, phone: uniquePhone('5'), isActive: false },
    });
    created.users.push(one.id, two.id, off.id);

    const { broadcast } = await send({
        title: 'Coupon',
        message: 'Here is 10% off',
        targetType: 'CUSTOM',
        // The deactivated account and the junk id are both dropped.
        targetIds: [one.id, two.id, one.id, off.id, 'not-an-id'],
    });

    assert.equal(broadcast.targetCount, 2);
    assert.deepEqual([...broadcast.targetIds].sort(), [one.id, two.id].sort());

    await assert.rejects(
        () => createBroadcastNotification({
            body: { title: 't', message: 'm', targetType: 'CUSTOM', targetIds: [] },
            adminId,
        }),
        /select at least one recipient/,
    );
});

test('an explicit target list wins over ids, and duplicates collapse', async () => {
    const tag = uniqueTag('E');
    const user = await prisma.foodUser.create({ data: { name: `${tag} Pick`, phone: uniquePhone('5') } });
    created.users.push(user.id);

    const { broadcast, targetPreview } = await send({
        title: 'Hello',
        message: 'There',
        targetType: 'CUSTOM',
        targets: [
            { ownerType: 'USER', ownerId: user.id, label: 'First' },
            { ownerType: 'USER', ownerId: user.id, label: 'Second' },
            { ownerType: 'USER', ownerId: 'nope' },
        ],
    });

    assert.equal(broadcast.targetCount, 1);
    assert.equal(targetPreview[0].label, 'Second', 'the later entry wins');
});

test('the input is validated before anyone is contacted', async () => {
    const body = { title: 'T', message: 'M', targetType: 'USER' };

    await assert.rejects(
        () => createBroadcastNotification({ body: { ...body, title: ' ' }, adminId }),
        /title is required/,
    );
    await assert.rejects(
        () => createBroadcastNotification({ body: { ...body, message: '' }, adminId }),
        /message is required/,
    );
    await assert.rejects(
        () => createBroadcastNotification({ body: { ...body, targetType: 'EVERYONE' }, adminId }),
        /targetType is invalid/,
    );
    await assert.rejects(
        () => createBroadcastNotification({ body, adminId: 'not-an-id' }),
        /createdBy is invalid/,
    );
});

test('the history labels its audience and pages', async () => {
    const { items, pagination } = await getBroadcastNotifications({ page: 1, limit: 5 });

    assert.ok(items.length <= 5);
    assert.ok(pagination.total >= 3);
    assert.ok(items[0].createdBy.name, 'the sender is joined in');

    const custom = items.find((i) => i.targetType === 'CUSTOM');
    assert.match(custom.targetLabel, /selected recipients$/);

    const restaurants = items.find((i) => i.targetType === 'RESTAURANT');
    assert.equal(restaurants.targetLabel, 'Restaurants');
});

test('deleting a broadcast takes its inbox rows with it', async () => {
    const user = await prisma.foodUser.create({ data: { phone: uniquePhone('5') } });
    created.users.push(user.id);

    const { broadcast } = await send({
        title: 'Temporary',
        message: 'Will be removed',
        targetType: 'CUSTOM',
        targetIds: [user.id],
    });

    const result = await deleteBroadcastNotification(broadcast.id);
    assert.equal(result.deletedInboxCount, 1);
    // The FK cascades, so nothing is left pointing at a broadcast that is gone.
    assert.equal(await prisma.foodNotification.count({ where: { broadcastId: broadcast.id } }), 0);

    await assert.rejects(() => deleteBroadcastNotification(broadcast.id), /not found/);
    await assert.rejects(() => deleteBroadcastNotification('not-an-id'), /broadcastId is invalid/);
});
