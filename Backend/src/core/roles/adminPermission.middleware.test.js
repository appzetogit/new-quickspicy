import test from 'node:test';
import assert from 'node:assert/strict';

import { requireAdminPermission, requireAdminSubmenuAccess, requireAnyAdminSubmenu } from './adminPermission.middleware.js';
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

test('delete follows its tick box, per section and per submenu', async () => {
    const admin = subAdmin({
        restaurant_management: ['view', 'edit', 'delete'],
        banner_management: ['view', 'edit'],
        submenus: { restaurant_management: { cuisines: ['view', 'edit'] } },
    });
    assert.deepEqual(admin.permissions.restaurant_management, ['view', 'edit', 'delete'], 'saving keeps the Delete tick');
    assert.equal(await run(requireAdminPermission('restaurant_management', 'delete'), admin), 'next');
    assert.equal(await run(requireAdminPermission('banner_management', 'delete'), admin), 403);
    assert.equal(await run(requireAdminSubmenuAccess('restaurant_management', 'cuisines', 'delete'), admin), 403);
    assert.equal(await run(requireAdminPermission('restaurant_management', 'delete'), { adminType: 'super_admin' }), 'next');
});

test('a change shared by several screens needs one of them to allow it', async () => {
    const off = subAdmin({ customer_management: ['view', 'edit'], submenus: { customer_management: { customers: [] } } });
    assert.equal(await run(requireAnyAdminSubmenu('customer_management', ['customers'], 'edit'), off), 403);
    assert.equal(await run(requireAnyAdminSubmenu('customer_management', ['customers', 'chattings'], 'edit'), off), 'next');
    assert.equal(await run(requireAnyAdminSubmenu('customer_management', ['customers'], 'edit'), { adminType: 'super_admin' }), 'next');
});

/** A request through every guard of the admin router, stopping at the first route. */
const throughRouter = async (method, path, permissions, adminType = 'sub_admin') => {
    const { default: router } = await import('../../modules/food/admin/routes/admin.routes.js');
    const guards = router.stack.filter((l) => !l.route && /Only the super admin can delete this|resolveSectionFromRequest|resolveSubmenuFromRequest/.test(String(l.handle)));
    assert.equal(guards.length, 3, 'delete, section and submenu guards are mounted');
    const admin = { isActive: true, isDeleted: false, adminType, permissions: sanitizeAdminPermissions(permissions || {}) };
    const req = { method, path, query: {}, user: { userId: 'x', role: 'ADMIN' }, adminAccess: admin };
    for (const { handle } of guards) {
        let status = null;
        let passed = false;
        const res = { status(code) { status = code; return this; }, json() { return this; }, send() { return this; } };
        await handle(req, res, () => { passed = true; });
        if (!passed) return status;
    }
    return 'next';
};
const ID = 'a'.repeat(24);

test('the admin API does exactly what is ticked', async () => {
    const create = { food_management: ['view', 'create'], order_management: ['view', 'create'] };
    const edit = { food_management: ['view', 'edit'], order_management: ['view', 'edit'] };
    const del = { food_management: ['view', 'delete'], order_management: ['view', 'delete'] };
    const expectOnly = async (method, path, allowed) => {
        for (const [name, role] of Object.entries({ create, edit, del })) {
            assert.equal(await throughRouter(method, path, role), name === allowed ? 'next' : 403, `${name}: ${method} ${path}`);
        }
        assert.equal(await throughRouter(method, path, {}, 'super_admin'), 'next');
    };
    await expectOnly('POST', '/foods', 'create');
    await expectOnly('POST', '/categories', 'create');
    await expectOnly('POST', '/foods/bulk-upload', 'create');
    await expectOnly('PATCH', `/foods/${ID}`, 'edit');
    await expectOnly('POST', '/foods/bulk-approve', 'edit');
    await expectOnly('POST', `/orders/${ID}/assign-rider`, 'edit');
    await expectOnly('POST', `/orders/${ID}/refund`, 'edit');
    await expectOnly('PATCH', `/orders/${ID}/items`, 'edit');
    await expectOnly('DELETE', `/foods/${ID}`, 'del');
    await expectOnly('POST', '/foods/bulk-delete', 'del');
    await expectOnly('DELETE', `/orders/${ID}`, 'del');
});

test('a submenu switched off cannot be changed through the API either', async () => {
    const all = ['view', 'create', 'edit', 'delete'];
    const role = { customer_management: all, food_management: all, submenus: { customer_management: { customers: [] }, food_management: { categories: ['view'] } } };
    assert.equal(await throughRouter('PATCH', `/customers/${ID}/status`, role), 403);
    assert.equal(await throughRouter('PATCH', `/categories/${ID}`, role), 403);
    assert.equal(await throughRouter('DELETE', `/categories/${ID}`, role), 403);
    assert.equal(await throughRouter('PATCH', `/foods/${ID}`, role), 'next');
});

test('a city-limited sub-admin reads customers only with the Customers box, and changes none', async () => {
    const { default: router } = await import('../../modules/food/admin/routes/admin.routes.js');
    const guard = router.stack.map((l) => l.handle).find((h) => /Only the super admin can do this/.test(String(h)));
    assert.ok(guard, 'the guard is mounted');
    const call = async (method, path, customers, adminScope = { cityIds: [], zoneIds: [] }) => {
        const admin = { id: ID, adminType: 'sub_admin', isActive: true, permissions: { customer_management: ['view', 'edit'], submenus: { customer_management: { customers } } } };
        let status = null;
        const res = { status(code) { status = code; return this; }, json() { return this; }, send() { return this; } };
        await guard({ method, path, adminScope, adminAccess: admin, user: { userId: ID, role: 'ADMIN' } }, res, () => { status = 'next'; });
        return status;
    };
    assert.equal(await call('GET', '/', ['view']), 'next');
    assert.equal(await call('GET', `/${ID}`, ['view']), 'next');
    assert.equal(await call('GET', '/', []), 403);
    assert.equal(await call('GET', '/wallet-credits', ['view']), 403);
    assert.equal(await call('PATCH', `/${ID}/status`, ['view', 'edit']), 403);
    assert.equal(await call('POST', `/${ID}/wallet/credit`, ['view', 'edit']), 403);
    assert.equal(await call('PATCH', `/${ID}/status`, ['view', 'edit'], null), 'next', 'not city-limited');
});

test('a delete no tick box covers stays with the super admin', async () => {
    const { default: router } = await import('../../modules/food/admin/routes/admin.routes.js');
    const guard = router.stack.map((l) => l.handle).find((h) => /Only the super admin can delete this/.test(String(h)));
    assert.ok(guard, 'the guard is mounted');
    const call = (method, path, adminType) => {
        let status = 'next';
        const res = { status(code) { status = code; return this; }, json() { return this; }, send() { return this; } };
        guard({ method, path, adminAccess: { adminType } }, res, () => {});
        return status;
    };
    assert.equal(call('DELETE', '/cities/abc', 'sub_admin'), 403);
    assert.equal(call('DELETE', '/something-new/abc', 'sub_admin'), 403);
    assert.equal(call('DELETE', '/restaurants/abc', 'sub_admin'), 'next', 'left to the section guard');
    assert.equal(call('DELETE', '/alerts/inbox/abc', 'sub_admin'), 'next', 'their own alerts');
    assert.equal(call('PATCH', '/restaurants/abc', 'sub_admin'), 'next');
    assert.equal(call('DELETE', '/restaurants/abc', 'super_admin'), 'next');
});
