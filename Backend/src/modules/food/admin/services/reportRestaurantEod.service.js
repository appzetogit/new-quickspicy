import { offersOnOrder } from '../../shared/orderOffers.js';
import { prisma } from '../../../../config/prisma.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { isId } from '../../../../utils/helpers.js';
import { loadZoneTree, zoneMatch } from '../../shared/zoneHierarchy.js';
import { createdAtIn, fromPaise, istDayOf, num, pageOf, resolveDayWindow, resolveZoneFilter, toPaise } from './reportDays.js';
import { CANCELLED_STATUSES, EOD_MAX_DAYS, branchOf, paymentSplit, platformFeeOf } from './reportEod.service.js';
import { RECEIVED_STATUSES } from './reportOnlinePayments.service.js';

/**
 * Restaurant end-of-day report (client's CR-6): every delivered and cancelled
 * order of the chosen day(s), with who gets what.
 *
 * Same money record and same rules as the EOD Cumulative report, so its totals
 * match that report for the same days and zone. A cancelled order is listed
 * with its value but earns nobody anything, and is in no money total.
 * "Paid" is the restaurant's amount of orders marked settled with it (Balance
 * Sheet / Payout Statements) -- what was recorded, never assumed.
 */

const EMPTY = { deliveredOrders: 0, cancelledOrders: 0, totalAmount: 0, cancelledAmount: 0, restaurantAmount: 0, restaurantPaid: 0, riderAmount: 0, commission: 0, platformFee: 0, gst: 0, onlineAmount: 0, offlineAmount: 0, walletAmount: 0 };
const MONEY = ['totalAmount', 'cancelledAmount', 'restaurantAmount', 'restaurantPaid', 'riderAmount', 'commission', 'platformFee', 'gst', 'onlineAmount', 'offlineAmount', 'walletAmount'];

/** As the EOD Cumulative report's GST, in paise. */
const gstOf = (tx) => toPaise(num(tx.taxAmount) || num(tx.tax));

/**
 * How the customer paid: Online (gateway or the rider's QR), Offline (cash),
 * Wallet, or a mix. Empty for a cancelled order nobody had paid for.
 */
const paidByOf = (tx) => {
    if (tx.order.orderStatus !== 'delivered' && !RECEIVED_STATUSES.includes(tx.order.paymentStatus)) return '';
    const { online, wallet, cod } = paymentSplit(tx);
    return [online && 'Online', wallet && 'Wallet', cod && 'Offline'].filter(Boolean).join(' + ');
};

/** One order's amounts, in paise. */
const moneyOf = (tx) => {
    const amount = toPaise(num(tx.totalCustomerPaid) || num(tx.total));
    if (tx.order.orderStatus !== 'delivered') return { ...EMPTY, cancelledOrders: 1, cancelledAmount: amount };
    const share = toPaise(tx.restaurantShare);
    const paid = paymentSplit(tx);
    return {
        ...EMPTY,
        deliveredOrders: 1,
        totalAmount: amount,
        restaurantAmount: share,
        restaurantPaid: tx.isRestaurantSettled ? share : 0,
        riderAmount: toPaise(tx.riderShare),
        commission: toPaise(tx.commissionAmount),
        platformFee: toPaise(platformFeeOf(tx)),
        gst: gstOf(tx),
        onlineAmount: paid.online,
        offlineAmount: paid.cod,
        walletAmount: paid.wallet,
    };
};

const addTo = (sum, m) => {
    for (const key of Object.keys(EMPTY)) sum[key] += m[key];
    return sum;
};
const inRupees = (sum) => ({ ...sum, ...Object.fromEntries(MONEY.map((k) => [k, fromPaise(sum[k])])) });

const CANCELLED_BY = { cancelled_by_user: 'customer', cancelled_by_restaurant: 'restaurant', cancelled_by_admin: 'admin' };

/** The status filter: what each choice lists. */
const STATUS_FILTERS = { delivered: ['delivered'], cancelled: CANCELLED_STATUSES };

/**
 * `status` (delivered | cancelled) picks which orders are listed. The summary
 * always counts both, for the same dates, restaurant and other filters.
 */
export async function getRestaurantEodReport(query = {}) {
    const window = resolveDayWindow(query, { defaultDays: 1, maxDays: EOD_MAX_DAYS });
    const { page, limit, skip } = pageOf(query, { defaultLimit: 50, maxLimit: 1000 });
    const zoneId = await resolveZoneFilter(query);
    for (const key of ['cityId', 'restaurantId', 'deliveryPartnerId']) {
        if (query[key] && !isId(query[key])) throw new ValidationError(`Invalid ${key}`);
    }
    const status = String(query.status || '');
    if (status && !STATUS_FILTERS[status]) throw new ValidationError('Status must be delivered or cancelled');

    const and = [
        createdAtIn(window),
        { order: { orderStatus: { in: ['delivered', ...CANCELLED_STATUSES] } } },
    ];
    if (query.restaurantId) and.push({ restaurantId: String(query.restaurantId) });
    // As the EOD Cumulative report: the restaurant's zone, or the order's own.
    const inZones = (match) => ({ OR: [{ restaurant: { zoneId: match } }, { order: { zoneId: match } }] });
    // A zone that does not exist matches nothing, rather than everything.
    if (zoneId === null) and.push({ id: { in: [] } });
    else if (zoneId) and.push(inZones(await zoneMatch(zoneId)));
    if (query.cityId) {
        const zones = await prisma.foodZone.findMany({
            where: { OR: [{ cityId: String(query.cityId) }, { parentZone: { cityId: String(query.cityId) } }] },
            select: { id: true },
        });
        and.push(inZones({ in: zones.map((z) => z.id) }));
    }
    // The riders to pick from: everyone on an order of the other filters.
    const anyRider = { AND: [...and] };
    if (query.deliveryPartnerId) and.push({ deliveryPartnerId: String(query.deliveryPartnerId) });
    const where = { AND: and };

    // Totals cover every matching order, whatever page is shown.
    const [all, rows, zonesById, riderRows] = await Promise.all([
        prisma.foodTransaction.findMany({
            where,
            select: {
                restaurantId: true, total: true, totalCustomerPaid: true, restaurantShare: true,
                isRestaurantSettled: true, riderShare: true, commissionAmount: true,
                // What platformFeeOf reads.
                platformFee: true, subtotal: true, packagingFee: true, deliveryFee: true, tax: true, discount: true, taxAmount: true,
                // What paymentSplit reads.
                order: { select: { orderStatus: true, paymentMethod: true, walletAmount: true, onlineAmount: true } },
            },
        }),
        prisma.foodTransaction.findMany({
            where: status ? { AND: [...and, { order: { orderStatus: { in: STATUS_FILTERS[status] } } }] } : where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip,
            take: limit,
            select: {
                createdAt: true, restaurantId: true, total: true, totalCustomerPaid: true, restaurantShare: true,
                isRestaurantSettled: true, riderShare: true, commissionAmount: true,
                subtotal: true, packagingFee: true, deliveryFee: true, platformFee: true, tax: true, taxAmount: true, discount: true, couponCode: true, appliedOffers: true,
                restaurantSettledAt: true,
                deliveryPartner: { select: { name: true } },
                restaurant: { select: { restaurantName: true, zoneId: true } },
                order: {
                    select: {
                        id: true, order_id: true, orderStatus: true, zoneId: true, customerName: true,
                        paymentMethod: true, paymentStatus: true, walletAmount: true, onlineAmount: true, refundAmount: true, roundOff: true, deliveredAt: true,
                        items: { select: { name: true, variantName: true, quantity: true, price: true } },
                    },
                },
            },
        }),
        loadZoneTree(),
        prisma.foodTransaction.findMany({
            where: { AND: [anyRider, { deliveryPartnerId: { not: null } }] },
            distinct: ['deliveryPartnerId'],
            select: { deliveryPartner: { select: { id: true, name: true, phone: true } } },
        }),
    ]);

    const totals = { ...EMPTY };
    const perRestaurant = new Map();
    for (const tx of all) {
        const m = moneyOf(tx);
        addTo(totals, m);
        if (!perRestaurant.has(tx.restaurantId)) perRestaurant.set(tx.restaurantId, { ...EMPTY });
        addTo(perRestaurant.get(tx.restaurantId), m);
    }
    const listed = { delivered: totals.deliveredOrders, cancelled: totals.cancelledOrders }[status] ?? all.length;
    const names = new Map((await prisma.foodRestaurant.findMany({
        where: { id: { in: [...perRestaurant.keys()] } },
        select: { id: true, restaurantName: true, zoneId: true },
    })).map((r) => [r.id, r]));

    return {
        range: { from: window.fromDay, to: window.toDay, days: window.days },
        summary: { totalOrders: totals.deliveredOrders + totals.cancelledOrders, ...inRupees(totals) },
        restaurants: [...perRestaurant].map(([id, sum]) => ({
            restaurantId: id,
            restaurantName: names.get(id)?.restaurantName || '',
            branch: branchOf({ restaurant: names.get(id) }, zonesById).zoneName,
            ...inRupees(sum),
        })).sort((a, b) => a.restaurantName.localeCompare(b.restaurantName)),
        riders: riderRows.map((r) => r.deliveryPartner).filter(Boolean)
            .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))),
        orders: rows.map((tx, i) => {
            const m = inRupees(moneyOf(tx));
            const delivered = tx.order.orderStatus === 'delivered';
            return {
                sl: skip + i + 1,
                id: tx.order.id,
                orderId: tx.order.order_id || tx.order.id,
                date: istDayOf(tx.createdAt),
                createdAt: tx.createdAt,
                restaurantId: tx.restaurantId,
                restaurantName: tx.restaurant?.restaurantName || '',
                branch: branchOf(tx, zonesById).zoneName,
                items: tx.order.items.map((it) => `${it.quantity} x ${it.name}${it.variantName ? ` (${it.variantName})` : ''}`).join(', '),
                status: delivered ? 'Delivered' : 'Cancelled',
                cancelledBy: delivered ? null : CANCELLED_BY[tx.order.orderStatus],
                restaurantAmount: m.restaurantAmount,
                restaurantPaid: m.restaurantPaid,
                riderAmount: m.riderAmount,
                commission: m.commission,
                platformFee: m.platformFee,
                gst: m.gst,
                paidBy: paidByOf(tx),
                // Blank when an admin closed the order with no rider on it.
                deliveredBy: delivered ? tx.deliveryPartner?.name || '' : '',
                orderAmount: delivered ? m.totalAmount : m.cancelledAmount,
                // What the row opens to.
                detail: {
                    customer: tx.order.customerName,
                    rider: tx.deliveryPartner?.name || '',
                    paymentMethod: tx.order.paymentMethod,
                    deliveredAt: tx.order.deliveredAt,
                    settledAt: tx.isRestaurantSettled ? tx.restaurantSettledAt : null,
                    lines: tx.order.items.map((it) => ({
                        name: `${it.name}${it.variantName ? ` (${it.variantName})` : ''}`,
                        quantity: it.quantity,
                        amount: fromPaise(toPaise(it.price) * it.quantity),
                    })),
                    itemTotal: num(tx.subtotal),
                    packagingFee: num(tx.packagingFee),
                    deliveryFee: num(tx.deliveryFee),
                    platformFee: platformFeeOf(tx),
                    gst: fromPaise(gstOf(tx)),
                    discount: num(tx.discount),
                    offers: offersOnOrder(tx),
                    roundOff: num(tx.order.roundOff),
                    refunded: num(tx.order.refundAmount),
                },
            };
        }),
        pagination: { page, limit, total: listed, totalPages: Math.max(1, Math.ceil(listed / limit)) },
    };
}
