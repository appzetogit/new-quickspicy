import test from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../../../../config/prisma.js';
import { uniquePhone, uniqueTag } from '../../../../utils/testIds.js';
import { getBalance } from '../../../../core/payments/transaction.service.js';
import { updateOrderStatusAdmin, expireUnacceptedOrderById } from './order.service.js';
import { withdrawOpenOffer } from './order-dispatch.service.js';

/**
 * An admin cancelling an order: the status change is claimed before money
 * moves, and an order still waiting for payment cannot be cancelled into a
 * state that strands its wallet part.
 */
const created = { orders: [], users: [], restaurants: [], partners: [] };
const tag = uniqueTag('ACR');
let restaurantId;
let user;

test.before(async () => {
    const r = await prisma.foodRestaurant.create({
        data: { restaurantName: `${tag} Kitchen`, ownerName: 'O', ownerPhone: uniquePhone('9'), status: 'approved' },
    });
    restaurantId = r.id;
    created.restaurants.push(r.id);
    user = await prisma.foodUser.create({ data: { phone: uniquePhone('5') } });
    created.users.push(user.id);
});

test.after(async () => {
    const ids = created.orders;
    await prisma.foodOrderRefund.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.transaction.deleteMany({ where: { entityType: 'user', entityId: { in: created.users } } });
    await prisma.foodOrder.deleteMany({ where: { id: { in: ids } } });
    await prisma.foodDeliveryPartner.deleteMany({ where: { id: { in: created.partners } } });
    await prisma.foodUser.deleteMany({ where: { id: { in: created.users } } });
    await prisma.foodRestaurant.deleteMany({ where: { id: { in: created.restaurants } } });
    await prisma.$disconnect();
});

let seq = 0;
const makeOrder = async (over = {}) => {
    const order = await prisma.foodOrder.create({
        data: {
            userId: user.id,
            restaurantId,
            order_id: `${tag}${++seq}`,
            orderStatus: 'confirmed',
            paymentMethod: 'wallet',
            paymentStatus: 'paid',
            walletAmount: 300,
            addrStreet: '1 St', addrCity: 'Indore', addrState: 'MP',
            subtotal: 300, packagingFee: 0, restaurantCommission: 30, total: 300,
            ...over,
        },
    });
    created.orders.push(order.id);
    return order;
};

test('cancelling refunds a paid order once, after claiming the status', async () => {
    const order = await makeOrder();
    const before = (await getBalance('user', user.id)).balance;
    await updateOrderStatusAdmin(order.id, 'cancelled_by_admin', 'test', 'a'.repeat(24));
    const row = await prisma.foodOrder.findUnique({ where: { id: order.id } });
    assert.equal(row.orderStatus, 'cancelled_by_admin');
    assert.equal((await getBalance('user', user.id)).balance, before + 300);
});

test('an order still waiting for payment is refused, wallet part untouched', async () => {
    const order = await makeOrder({ orderStatus: 'pending_payment', paymentStatus: 'created', paymentMethod: 'razorpay', walletAmount: 100, onlineAmount: 200 });
    await assert.rejects(() => updateOrderStatusAdmin(order.id, 'cancelled_by_admin', 'test', 'a'.repeat(24)), /waiting for payment/);
    assert.equal((await prisma.foodOrder.findUnique({ where: { id: order.id } })).orderStatus, 'pending_payment');
});

test('an order the admin accepted is not cancelled later as not accepted by the restaurant', async () => {
    const past = new Date(Date.now() - 60_000);
    const order = await makeOrder({ orderStatus: 'created', paymentMethod: 'cash', paymentStatus: 'cod_pending', walletAmount: 0, acceptanceDeadlineAt: new Date(Date.now() + 240_000) });
    await updateOrderStatusAdmin(order.id, 'confirmed', 'Order accepted by admin', 'a'.repeat(24));
    let row = await prisma.foodOrder.findUnique({ where: { id: order.id } });
    assert.equal(row.acceptanceDeadlineAt, null, 'the acceptance window is closed');
    // The sweep leaves it alone.
    assert.equal(await expireUnacceptedOrderById(order.id), 0);
    row = await prisma.foodOrder.findUnique({ where: { id: order.id } });
    assert.equal(row.orderStatus, 'confirmed');

    // An order nobody accepted still expires.
    const ignored = await makeOrder({ orderStatus: 'created', paymentMethod: 'cash', paymentStatus: 'cod_pending', walletAmount: 0, acceptanceDeadlineAt: past });
    await expireUnacceptedOrderById(ignored.id);
    assert.equal((await prisma.foodOrder.findUnique({ where: { id: ignored.id } })).orderStatus, 'cancelled_by_restaurant');
});

test('an order the admin closes takes its open offer off the rider\'s screen', async () => {
    const rider = await prisma.foodDeliveryPartner.create({ data: { name: `${tag} Rider`, phone: uniquePhone('6'), status: 'approved' } });
    created.partners.push(rider.id);
    const offered = { dispatchStatus: 'assigned', dispatchDeliveryPartnerId: rider.id, dispatchAssignedAt: new Date() };

    // Only an open, unanswered offer is withdrawn.
    assert.equal(await withdrawOpenOffer({ id: 'x', ...offered }), true);
    assert.equal(await withdrawOpenOffer({ id: 'x', ...offered, dispatchStatus: 'accepted', dispatchAcceptedAt: new Date() }), false);
    assert.equal(await withdrawOpenOffer({ id: 'x', dispatchStatus: 'unassigned' }), false);

    const order = await makeOrder({ orderStatus: 'ready_for_pickup', paymentMethod: 'cash', paymentStatus: 'cod_pending', walletAmount: 0, ...offered });
    await updateOrderStatusAdmin(order.id, 'delivered', 'Delivered by admin', 'a'.repeat(24));
    const row = await prisma.foodOrder.findUnique({ where: { id: order.id } });
    assert.equal(row.orderStatus, 'delivered');
    // Only offered, never accepted: not their delivery (no count, earning or cash in hand).
    assert.equal(row.dispatchDeliveryPartnerId, null);
    assert.equal(row.dispatchStatus, 'unassigned');

    // A rider who accepted and carried it keeps it.
    const carried = await makeOrder({ orderStatus: 'picked_up', paymentMethod: 'cash', paymentStatus: 'cod_pending', walletAmount: 0, ...offered, dispatchStatus: 'accepted', dispatchAcceptedAt: new Date() });
    await updateOrderStatusAdmin(carried.id, 'delivered', 'Delivered by admin', 'a'.repeat(24));
    assert.equal((await prisma.foodOrder.findUnique({ where: { id: carried.id } })).dispatchDeliveryPartnerId, rider.id);
});
