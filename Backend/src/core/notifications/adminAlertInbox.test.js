import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../config/prisma.js';
import { notifyAdminsSafely } from './firebase.service.js';
import { getInboxNotifications, dismissNotification, dismissAllNotifications } from './notification.service.js';

/**
 * QA #12: an admin alert popped up but never appeared in the panel's
 * notification list, which only rebuilt pending queues. Every alert is now kept
 * per admin (ownerType ADMIN) when it is sent.
 */
let adminId;
const tag = `AlertInbox ${Date.now()}`;

test.before(async () => {
    const admin = await prisma.foodAdmin.create({ data: { email: `alert-inbox-${Date.now()}@test.local`, password: 'x' } });
    adminId = admin.id;
});

test.after(async () => {
    await prisma.foodNotification.deleteMany({ where: { ownerType: 'ADMIN', title: { startsWith: tag } } });
    await prisma.foodAdmin.deleteMany({ where: { id: adminId } });
    await prisma.$disconnect();
});

test('every admin alert is kept in each admin inbox, with its link', async () => {
    await notifyAdminsSafely({
        title: `${tag} Bank change`,
        body: 'Test Kitchen asked to change its bank account.',
        data: { type: 'approval_request', subType: 'bank_change', id: 'abc123' },
    });
    const { items } = await getInboxNotifications({ ownerType: 'ADMIN', ownerId: adminId, limit: 100 });
    const row = items.find((n) => n.title === `${tag} Bank change`);
    assert.ok(row, 'alert is in the admin inbox');
    assert.equal(row.source, 'ADMIN_ALERT');
    assert.equal(row.message, 'Test Kitchen asked to change its bank account.');
    assert.equal(row.link, '/admin/food/bank-change-requests');
    assert.equal(row.category, 'approval_request');
    assert.equal(row.metadata.id, 'abc123');
});

test('an admin dismisses one alert or all of them, own rows only', async () => {
    await notifyAdminsSafely({ title: `${tag} One`, body: 'first' });
    await notifyAdminsSafely({ title: `${tag} Two`, body: 'second' });
    const mine = async () => (await getInboxNotifications({ ownerType: 'ADMIN', ownerId: adminId, limit: 100 }))
        .items.filter((n) => n.title.startsWith(`${tag} `));
    const one = (await mine()).find((n) => n.title === `${tag} One`);
    await dismissNotification({ ownerType: 'ADMIN', ownerId: adminId, notificationId: one.id });
    assert.ok(!(await mine()).some((n) => n.id === one.id));

    const other = await prisma.foodAdmin.create({ data: { email: `alert-inbox-o-${Date.now()}@test.local`, password: 'x' } });
    try {
        const [left] = await mine();
        await assert.rejects(() => dismissNotification({ ownerType: 'ADMIN', ownerId: other.id, notificationId: left.id }));
    } finally {
        await prisma.foodNotification.deleteMany({ where: { ownerId: other.id } });
        await prisma.foodAdmin.delete({ where: { id: other.id } });
    }
    await dismissAllNotifications({ ownerType: 'ADMIN', ownerId: adminId });
    assert.equal((await mine()).length, 0);
});
