import { prisma } from '../../../../config/prisma.js';
import {
    addDays, createdAtIn, fromPaise, istDayOf, num, resolveDayWindow, resolveZoneFilter, toPaise,
} from './reportDays.js';
import { ONLINE_METHODS, onlinePartOf } from './reportOnlinePayments.service.js';
import { loadZoneTree, zoneMatch } from '../../shared/zoneHierarchy.js';

/**
 * End-of-day cumulative report: one row per India day, and the totals for the
 * range.
 *
 * Built on the same per-order money record (FoodTransaction) and the same
 * columns as the Transaction report (adminFinanceReport.service.js), so the
 * restaurant, admin and rider amounts here add up to what that report shows
 * for the same days and zone:
 *   restaurant amount  = restaurantShare
 *   paid to restaurant = restaurantShare of orders marked settled with the
 *                        restaurant (Balance Sheet / Payout Statements);
 *                        balance to pay = the rest of the restaurant amount.
 *                        A withdrawal is not tied to orders, so it is not in here
 *   platform commission = commissionAmount
 *   admin earning      = platformNetProfit
 *   rider earning      = riderShare
 *   order value        = totalCustomerPaid, or total when that is 0
 *   how it was paid    = online (gateway or payment QR) + wallet + COD, which
 *                        always add up to the order value
 *   GST                = taxAmount, or tax when that is 0
 *   platform fee       = platformFee, or the gap in the pricing equation
 *
 * A day is the IST day the order's money record was created (when the order
 * was placed) -- the date the Transaction report filters on. Money columns
 * count delivered orders only; cancelled orders are counted separately.
 */

export const EOD_MAX_DAYS = 92;
export const EOD_DEFAULT_DAYS = 7;

export const CANCELLED_STATUSES = ['cancelled_by_user', 'cancelled_by_restaurant', 'cancelled_by_admin'];

/** The money fields of a day, in paise while summing. */
const MONEY_FIELDS = [
    'itemTotal', 'grossOrderValue', 'onlinePayments', 'codPayments', 'walletPayments', 'restaurantAmount', 'restaurantPaid', 'restaurantBalance',
    'platformCommission', 'adminEarning',
    'riderEarning', 'deliveryCharges', 'platformFee', 'gst', 'discounts', 'refunds', 'cancelledValue',
];

const emptyDay = (day) => ({
    date: day,
    deliveredOrders: 0,
    cancelledOrders: 0,
    ...Object.fromEntries(MONEY_FIELDS.map((f) => [f, 0])),
});

/** Same fallback as the Transaction report's platformFee column. */
export const platformFeeOf = (tx) => {
    const recorded = num(tx.platformFee);
    if (recorded) return recorded;
    return Math.max(0, num(tx.total) - num(tx.subtotal) - num(tx.packagingFee)
        - num(tx.deliveryFee) - num(tx.tax) + num(tx.discount));
};

/**
 * How a delivered order was paid, in paise. Wallet money is kept apart: it was
 * collected (or given) earlier, so it is neither that day's online payments nor
 * its cash. What is not online or wallet was paid in cash.
 */
export function paymentSplit(tx) {
    const total = toPaise(num(tx.totalCustomerPaid) || num(tx.total));
    const order = tx.order || {};
    if (order.paymentMethod === 'wallet') return { online: 0, wallet: total, cod: 0 };
    const wallet = Math.min(total, toPaise(order.walletAmount));
    const online = ONLINE_METHODS.includes(order.paymentMethod)
        ? Math.min(total - wallet, toPaise(onlinePartOf({ ...order, total: total / 100 })))
        : 0;
    return { online, wallet, cod: total - wallet - online };
}

/** One money record's contribution to its day (paise). Exported for tests. */
export function addToDay(day, tx) {
    const status = tx.order?.orderStatus;
    const orderAmount = toPaise(num(tx.totalCustomerPaid) || num(tx.total));
    if (CANCELLED_STATUSES.includes(status)) {
        day.cancelledOrders += 1;
        day.cancelledValue += orderAmount;
        return day;
    }
    if (status !== 'delivered') return day;
    day.deliveredOrders += 1;
    day.itemTotal += toPaise(tx.subtotal);
    day.grossOrderValue += orderAmount;
    const paid = paymentSplit(tx);
    day.onlinePayments += paid.online;
    day.codPayments += paid.cod;
    day.walletPayments += paid.wallet;
    day.restaurantAmount += toPaise(tx.restaurantShare);
    day[tx.isRestaurantSettled ? 'restaurantPaid' : 'restaurantBalance'] += toPaise(tx.restaurantShare);
    day.platformCommission += toPaise(tx.commissionAmount);
    day.adminEarning += toPaise(tx.platformNetProfit);
    day.riderEarning += toPaise(tx.riderShare);
    day.deliveryCharges += toPaise(tx.deliveryFee);
    day.platformFee += toPaise(platformFeeOf(tx));
    day.gst += toPaise(num(tx.taxAmount) || num(tx.tax));
    day.discounts += toPaise(tx.discount);
    day.refunds += toPaise(tx.order?.refundAmount);
    return day;
}

const toRupees = (row) => ({
    ...row,
    ...Object.fromEntries(MONEY_FIELDS.map((f) => [f, fromPaise(row[f])])),
});

/**
 * Build the day rows (every day of the window, oldest first, empty days
 * included), running totals and the range totals from money records.
 * Pure, so it is tested without a database.
 */
export function buildEodRows(window, transactions) {
    const byDay = new Map();
    for (let day = window.fromDay; day <= window.toDay; day = addDays(day, 1)) {
        byDay.set(day, emptyDay(day));
    }
    for (const tx of transactions) {
        const day = byDay.get(istDayOf(tx.createdAt));
        if (day) addToDay(day, tx);
    }

    const totals = emptyDay(null);
    const rows = [];
    for (const day of byDay.values()) {
        totals.deliveredOrders += day.deliveredOrders;
        totals.cancelledOrders += day.cancelledOrders;
        for (const f of MONEY_FIELDS) totals[f] += day[f];
        rows.push({
            ...toRupees(day),
            // Running totals since the first day of the range.
            cumulativeDeliveredOrders: totals.deliveredOrders,
            cumulativeGrossOrderValue: fromPaise(totals.grossOrderValue),
            cumulativeRestaurantAmount: fromPaise(totals.restaurantAmount),
            cumulativeAdminEarning: fromPaise(totals.adminEarning),
        });
    }
    const { date: _date, ...rest } = toRupees(totals);
    return { rows, totals: rest };
}

const NO_ZONE = 'No zone';

/**
 * The branch (main zone) a money record belongs to: the restaurant's zone, or
 * the order's own when the restaurant has none -- the same zone the zone
 * filter matches on. A small zone counts under its main zone.
 */
export function branchOf(tx, zonesById) {
    const zoneId = tx.restaurant?.zoneId || tx.order?.zoneId || null;
    const zone = zoneId ? zonesById.get(String(zoneId)) : null;
    const main = zone?.parentZoneId ? zonesById.get(String(zone.parentZoneId)) || zone : zone;
    if (!main) return { zoneId: null, zoneName: NO_ZONE };
    return { zoneId: main.id, zoneName: String(main.zoneName || main.name || '').trim() || NO_ZONE };
}

/**
 * All Zones: a row per day per branch that had orders that day, days oldest
 * first and branches by name within a day. Same columns as the day rows, so a
 * day's branch rows add up to its day row. Pure, so it is tested without a
 * database.
 */
export function buildEodZoneRows(window, transactions, zonesById) {
    const byKey = new Map();
    for (const tx of transactions) {
        const date = istDayOf(tx.createdAt);
        if (date < window.fromDay || date > window.toDay) continue;
        const branch = branchOf(tx, zonesById);
        const key = `${date}|${branch.zoneId}`;
        if (!byKey.has(key)) byKey.set(key, { ...emptyDay(date), ...branch });
        addToDay(byKey.get(key), tx);
    }
    return [...byKey.values()]
        .filter((r) => r.deliveredOrders > 0 || r.cancelledOrders > 0)
        .sort((a, b) => (a.date === b.date ? a.zoneName.localeCompare(b.zoneName) : a.date < b.date ? -1 : 1))
        .map(toRupees);
}

/**
 * All Zones: one row per branch for the whole range, by name. Same columns as
 * the totals, so the branches add up to them. Pure.
 */
export function buildEodZoneTotals(window, transactions, zonesById) {
    const byZone = new Map();
    for (const tx of transactions) {
        const date = istDayOf(tx.createdAt);
        if (date < window.fromDay || date > window.toDay) continue;
        const branch = branchOf(tx, zonesById);
        if (!byZone.has(branch.zoneId)) byZone.set(branch.zoneId, { ...emptyDay(null), ...branch });
        addToDay(byZone.get(branch.zoneId), tx);
    }
    return [...byZone.values()]
        .filter((r) => r.deliveredOrders > 0 || r.cancelledOrders > 0)
        .sort((a, b) => a.zoneName.localeCompare(b.zoneName))
        .map((r) => {
            const { date: _date, ...row } = toRupees(r);
            return row;
        });
}

export async function getEodReport(query = {}) {
    const window = resolveDayWindow(query, { defaultDays: EOD_DEFAULT_DAYS, maxDays: EOD_MAX_DAYS });
    const zoneId = await resolveZoneFilter(query);

    const range = { from: window.fromDay, to: window.toDay, days: window.days };
    if (zoneId === null) {
        const empty = buildEodRows(window, []);
        return { range, zoneId: null, ...empty, zoneRows: [], zoneTotals: [] };
    }

    const and = [
        createdAtIn(window),
        { order: { orderStatus: { in: ['delivered', ...CANCELLED_STATUSES] } } },
    ];
    // As the Transaction report: the restaurant's zone, or the order's own
    // (a restaurant with no zone set still has orders in one).
    const zoneFilter = await zoneMatch(zoneId);
    if (zoneId) and.push({ OR: [{ restaurant: { zoneId: zoneFilter } }, { order: { zoneId: zoneFilter } }] });

    // A row per order for at most EOD_MAX_DAYS days, numbers only. The admin
    // city scope applies through the Prisma extension (foodTransaction).
    const transactions = await prisma.foodTransaction.findMany({
        where: { AND: and },
        select: {
            createdAt: true,
            subtotal: true, packagingFee: true, deliveryFee: true, tax: true, taxAmount: true,
            platformFee: true, discount: true, total: true, totalCustomerPaid: true,
            restaurantShare: true, isRestaurantSettled: true, commissionAmount: true, riderShare: true, platformNetProfit: true,
            order: {
                select: {
                    orderStatus: true, refundAmount: true, zoneId: true,
                    paymentMethod: true, walletAmount: true, onlineAmount: true,
                },
            },
            restaurant: { select: { zoneId: true } },
        },
    });

    const report = { range, zoneId: zoneId || null, ...buildEodRows(window, transactions) };
    // All Zones: which branch each day's orders came from, and each branch's total.
    if (!zoneId) {
        const zonesById = await loadZoneTree();
        report.zoneRows = buildEodZoneRows(window, transactions, zonesById);
        report.zoneTotals = buildEodZoneTotals(window, transactions, zonesById);
    }
    return report;
}
