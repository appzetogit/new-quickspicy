import test from 'node:test';
import assert from 'node:assert/strict';

import { requireAdminPermission, requireAdminSubmenuAccess } from './adminPermission.middleware.js';
import { sanitizeAdminPermissions } from '../../constants/permissions.js';

/**
 * The guards read req.adminAccess when it is already set (the admin router
 * sets it once per request), so these run without a database row.
 */
const run = async (guard, admin) => {
    const req = { user: { userId: 'x', role: 'ADMIN' }, adminAccess: { isActive: true, isDeleted: false, ...admin } };
    let status = null;
    let passed = false;
    const res = {
        status(code) { status = code; return this; },
        json() { return this; },
        send() { return this; },
    };
    await guard(req, res, () => { passed = true; });
    return passed ? 'next' : status;
};

const subAdmin = (permissions) => ({ adminType: 'sub_admin', permissions: sanitizeAdminPermissions(permissions) });

test('a legacy section-only role keeps exactly its access', async () => {
    const admin = subAdmin({ report_management: ['view'] });
    assert.equal(await run(requireAdminPermission('report_management', 'view'), admin), 'next');
    assert.equal(await run(requireAdminSubmenuAccess('report_management', 'order-report.eod', 'view'), admin), 'next');
    assert.equal(await run(requireAdminPermission('report_management', 'export'), admin), 403);
    assert.equal(await run(requireAdminPermission('order_management', 'view'), admin), 403);
});

test('an explicitly restricted submenu is refused; siblings are not', async () => {
    const admin = subAdmin({ report_management: ['view'], submenus: { report_management: { 'order-report.eod': [] } } });
    assert.equal(await run(requireAdminSubmenuAccess('report_management', 'order-report.eod', 'view'), admin), 403);
    assert.equal(await run(requireAdminSubmenuAccess('report_management', 'tax-report', 'view'), admin), 'next');
    assert.equal(await run(requireAdminPermission('report_management', 'view', 'order-report.eod'), admin), 403);
    assert.equal(await run(requireAdminPermission('report_management', 'view'), admin), 'next', 'shared APIs stay section-level');
});

test('the submenu guard never grants what the section guard refuses', async () => {
    const admin = subAdmin({});
    assert.equal(await run(requireAdminSubmenuAccess('report_management', 'tax-report', 'view'), admin), 'next', 'defers to the section guard');
    assert.equal(await run(requireAdminPermission('report_management', 'view', 'tax-report'), admin), 403);
});

test('super admin is unaffected by submenu entries', async () => {
    const admin = { adminType: 'super_admin', permissions: { submenus: { report_management: { 'order-report.eod': [] } } } };
    assert.equal(await run(requireAdminSubmenuAccess('report_management', 'order-report.eod', 'view'), admin), 'next');
});

test('a sub-admin never deletes, whatever the stored role says; the super admin does', async () => {
    const all = ['view', 'create', 'edit', 'delete'];
    // As stored before the rule: straight from the database, not sanitised.
    const stored = { adminType: 'sub_admin', permissions: { restaurant_management: all, banner_management: all } };
    assert.equal(await run(requireAdminPermission('restaurant_management', 'delete'), stored), 403);
    assert.equal(await run(requireAdminPermission('banner_management', 'delete'), stored), 403);
    assert.equal(await run(requireAdminPermission('restaurant_management', 'edit'), stored), 'next');
    assert.deepEqual(sanitizeAdminPermissions(stored.permissions).restaurant_management, ['view', 'create', 'edit']);
    assert.equal(await run(requireAdminPermission('restaurant_management', 'delete'), { adminType: 'super_admin' }), 'next');
});

test('the admin router refuses every delete by a sub-admin, sections or not', async () => {
    const { default: router } = await import('../../modules/food/admin/routes/admin.routes.js');
    const guard = router.stack.map((l) => l.handle).find((h) => /Only the super admin can delete/.test(String(h)));
    assert.ok(guard, 'the guard is mounted');
    const call = (method, path, adminType) => {
        let status = 'next';
        const res = { status(code) { status = code; return this; }, json() { return this; }, send() { return this; } };
        guard({ method, path, adminAccess: { adminType } }, res, () => {});
        return status;
    };
    assert.equal(call('DELETE', '/restaurants/abc', 'sub_admin'), 403);
    assert.equal(call('DELETE', '/highlight-badges/abc', 'sub_admin'), 403);
    assert.equal(call('POST', '/foods/bulk-delete', 'sub_admin'), 403);
    assert.equal(call('DELETE', '/alerts/inbox/abc', 'sub_admin'), 'next', 'their own alerts');
    assert.equal(call('PATCH', '/restaurants/abc', 'sub_admin'), 'next');
    assert.equal(call('DELETE', '/restaurants/abc', 'super_admin'), 'next');
});
