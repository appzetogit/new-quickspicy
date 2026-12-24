import { prisma } from '../../../../config/prisma.js';
import { dayRange } from '../../../../utils/timezone.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { approvedChangeByRider } from '../../orders/services/changeCredit.service.js';

/**
 * What the platform owes each restaurant and rider, and paying it.
 *
 * The ledger already carries the split -- restaurantShare, riderShare -- and a
 * pair of settled flags per side that nothing ever wrote. So every transaction
 * has been unsettled since the system was built, and "what do we still owe
 * this restaurant" had no answer. A balance is the sum of the unsettled
 * shares; a payout writes those flags and records a Settlement against them.
 *
 * Settling is not the same as the existing withdrawals. Those are pull: a
 * restaurant or rider asks for money. This is push: an admin runs a period and
 * pays out what is owed, whether or not anyone asked.
 */

const num = (value) => Number(value ?? 0) || 0;
const money = (value) => Math.round(num(value) * 100) / 100;

/**
 * Only captured payments count toward a balance.
 *
 * A pending transaction is an order whose money has not arrived, and paying a
 * restaurant for it would be paying out of the platform's own pocket. Refunded
 * and failed ones are self-explanatory. COD is captured on delivery, so it is
 * included -- the cash is real, the rider is simply holding it, which the rider
 * side accounts for separately.
 */
const SETTLEABLE_STATUS = 'captured';

/** A period always has both ends; an open-ended payout run is a mistake. */
const parsePeriod = ({ from, to } = {}) => {
    const start = from ? new Date(from) : null;
    const end = to ? new Date(to) : null;

    if (!start || Number.isNaN(start.getTime())) throw new ValidationError('A valid "from" date is required');
    if (!end || Number.isNaN(end.getTime())) throw new ValidationError('A valid "to" date is required');
    if (end <= start) throw new ValidationError('"to" must be after "from"');

    return { start, end };
};

const periodWhere = (start, end) => ({
    status: SETTLEABLE_STATUS,
    createdAt: { gte: start, lte: end },
});

// ─── Money already taken as withdrawals ──────────────────────────────────────

/**
 * How much of what a period shows as unsettled has already left (or been asked
 * for) as a withdrawal. Approving a withdrawal settles no orders, so the weekly
 * statement still showed that money as payable and it was paid a second time.
 *
 * Not yet accounted for = withdrawals (pending ones are spoken for) less what
 * earlier payouts already took into account: shares marked settled without a
 * payment for them. It covers the oldest unsettled orders first; the part that
 * falls in this period is returned. Never negative, and zero for anyone who has
 * never withdrawn.
 *
 * @param {'restaurant'|'rider'} entityType
 * @param {string[]} entityIds
 * @param {{start: Date, end: Date, owed: Map<string, number>}} period owed: what the period shows as payable
 * @returns {Promise<Map<string, number>>}
 */
export async function alreadyWithdrawn(entityType, entityIds, { start, owed }, db = prisma) {
    const ids = [...new Set(entityIds.filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const isRestaurant = entityType === 'restaurant';
    const key = isRestaurant ? 'restaurantId' : 'deliveryPartnerId';
    const share = isRestaurant ? 'restaurantShare' : 'riderShare';
    const settled = isRestaurant ? 'isRestaurantSettled' : 'isRiderSettled';

    const withdrawals = await (isRestaurant ? db.foodRestaurantWithdrawal : db.foodDeliveryWithdrawal).groupBy({
        by: [key],
        where: { [key]: { in: ids }, status: { in: ['pending', 'approved'] } },
        _sum: { amount: true },
    });
    const taken = new Map(withdrawals.map((w) => [w[key], num(w._sum.amount)]));
    const withAny = ids.filter((id) => taken.get(id) > 0);
    if (!withAny.length) return new Map();

    const [closed, paid, earlier] = await Promise.all([
        db.foodTransaction.groupBy({
            by: [key],
            where: { [key]: { in: withAny }, status: SETTLEABLE_STATUS, [settled]: true },
            _sum: { [share]: true },
        }),
        db.settlement.groupBy({
            by: ['entityId'],
            where: { entityType: isRestaurant ? 'restaurant' : 'deliveryBoy', entityId: { in: withAny }, status: 'processed' },
            _sum: { amount: true },
        }),
        db.foodTransaction.groupBy({
            by: [key],
            where: { [key]: { in: withAny }, status: SETTLEABLE_STATUS, [settled]: false, createdAt: { lt: start } },
            _sum: { [share]: true },
        }),
    ]);
    const closedBy = new Map(closed.map((c) => [c[key], num(c._sum[share])]));
    const paidBy = new Map(paid.map((s) => [s.entityId, num(s._sum.amount)]));
    const earlierBy = new Map(earlier.map((e) => [e[key], num(e._sum[share])]));

    const out = new Map();
    for (const id of withAny) {
        const counted = Math.max(0, num(closedBy.get(id)) - num(paidBy.get(id)));
        const open = Math.max(0, taken.get(id) - counted - Math.max(0, num(earlierBy.get(id))));
        const here = money(Math.min(open, Math.max(0, num(owed.get(id)))));
        if (here > 0) out.set(id, here);
    }
    return out;
}

// ─── Restaurants ─────────────────────────────────────────────────────────────

/**
 * Every restaurant with money owed in the period.
 *
 * Restaurants with nothing outstanding are dropped rather than listed at zero:
 * a payout run is a list of people to pay, and thirty zero rows between the
 * ones that matter is how a real balance gets missed.
 */
export async function getRestaurantBalances(query = {}) {
    const { start, end } = parsePeriod(query);

    const grouped = await prisma.foodTransaction.groupBy({
        by: ['restaurantId'],
        where: { ...periodWhere(start, end), isRestaurantSettled: false },
        _sum: { restaurantShare: true, commissionAmount: true, subtotal: true },
        _count: { _all: true },
    });

    if (!grouped.length) {
        return { period: { from: start, to: end }, rows: [], totals: emptyTotals() };
    }

    const restaurants = await prisma.foodRestaurant.findMany({
        where: { id: { in: grouped.map((g) => g.restaurantId) } },
        select: {
            id: true, restaurantName: true, ownerName: true, ownerPhone: true,
            accountNumber: true, ifscCode: true, accountHolderName: true, upiId: true,
        },
    });
    const byId = new Map(restaurants.map((r) => [r.id, r]));
    const withdrawnBy = await alreadyWithdrawn('restaurant', grouped.map((g) => g.restaurantId), {
        start, owed: new Map(grouped.map((g) => [g.restaurantId, num(g._sum.restaurantShare)])),
    });

    const rows = grouped
        .map((g) => {
            const restaurant = byId.get(g.restaurantId);
            return {
                entityType: 'restaurant',
                entityId: g.restaurantId,
                name: restaurant?.restaurantName || 'Unknown restaurant',
                contact: restaurant?.ownerPhone || '',
                orders: g._count._all,
                grossSales: money(g._sum.subtotal),
                commission: money(g._sum.commissionAmount),
                earnings: money(g._sum.restaurantShare),
                // Already taken by withdrawal: not paid a second time.
                alreadyWithdrawn: withdrawnBy.get(g.restaurantId) || 0,
                payable: money(num(g._sum.restaurantShare) - (withdrawnBy.get(g.restaurantId) || 0)),
                // Surfaced so an admin can see, before running a payout, which
                // rows they will not actually be able to pay.
                hasBankDetails: Boolean(
                    (restaurant?.accountNumber && restaurant?.ifscCode) || restaurant?.upiId,
                ),
                bank: restaurant
                    ? {
                          accountHolderName: restaurant.accountHolderName || '',
                          accountNumber: restaurant.accountNumber || '',
                          ifscCode: restaurant.ifscCode || '',
                          upiId: restaurant.upiId || '',
                      }
                    : null,
            };
        })
        .filter((row) => row.payable !== 0)
        .sort((a, b) => b.payable - a.payable);

    return {
        period: { from: start, to: end },
        rows,
        totals: {
            entities: rows.length,
            orders: rows.reduce((sum, r) => sum + r.orders, 0),
            grossSales: money(rows.reduce((sum, r) => sum + r.grossSales, 0)),
            commission: money(rows.reduce((sum, r) => sum + r.commission, 0)),
            payable: money(rows.reduce((sum, r) => sum + r.payable, 0)),
        },
    };
}

const emptyTotals = () => ({ entities: 0, orders: 0, grossSales: 0, commission: 0, payable: 0 });

// ─── Riders ──────────────────────────────────────────────────────────────────

/**
 * Every rider with a non-zero balance in the period.
 *
 * A rider's balance can be negative, and that is the point of showing it. On a
 * cash order the rider physically holds the customer's money, so the platform
 * is owed it back; net it against what they earned and a rider who did mostly
 * COD work may owe more than they are due. Paying out the earnings alone and
 * chasing the cash separately is how float goes missing.
 */
export async function getRiderBalances(query = {}) {
    const { start, end } = parsePeriod(query);

    const grouped = await prisma.foodTransaction.groupBy({
        by: ['deliveryPartnerId'],
        where: {
            ...periodWhere(start, end),
            isRiderSettled: false,
            deliveryPartnerId: { not: null },
        },
        _sum: { riderShare: true },
        _count: { _all: true },
    });

    if (!grouped.length) {
        return { period: { from: start, to: end }, rows: [], totals: emptyRiderTotals() };
    }

    const partnerIds = grouped.map((g) => g.deliveryPartnerId).filter(Boolean);

    const [partners, cashCollected, cashDeposited, bonuses] = await Promise.all([
        prisma.foodDeliveryPartner.findMany({
            where: { id: { in: partnerIds } },
            select: {
                id: true, name: true, phone: true,
                bankAccountNumber: true, bankIfscCode: true, bankName: true,
                bankAccountHolderName: true, upiId: true,
            },
        }),
        // Cash the rider took at the door, in this period. amountDue, not the
        // order total: on a wallet + cash order the wallet part was paid when it
        // was placed and never reached the rider. Cash only: a COD order paid by
        // QR at the door (gateway or company UPI) never put cash in their hand.
        prisma.foodTransaction.groupBy({
            by: ['deliveryPartnerId'],
            where: {
                ...periodWhere(start, end),
                isRiderSettled: false,
                deliveryPartnerId: { in: partnerIds },
                paymentMethod: 'cash',
            },
            _sum: { amountDue: true },
        }),
        // Cash they have already handed back.
        prisma.foodDeliveryCashDeposit.groupBy({
            by: ['deliveryPartnerId'],
            where: {
                deliveryPartnerId: { in: partnerIds },
                status: 'Completed',
                createdAt: { gte: start, lte: end },
            },
            _sum: { amount: true },
        }),
        prisma.deliveryBonusTransaction.groupBy({
            by: ['deliveryPartnerId'],
            where: { deliveryPartnerId: { in: partnerIds }, createdAt: { gte: start, lte: end } },
            _sum: { amount: true },
        }),
    ]);

    const byId = new Map(partners.map((p) => [p.id, p]));
    const cashById = new Map(cashCollected.map((c) => [c.deliveryPartnerId, num(c._sum.amountDue)]));
    // Change the rider kept for a customer (approved change-to-wallet) is cash
    // they hold as well; counted on the same unsettled cash orders.
    const unsettledCash = await prisma.foodTransaction.findMany({
        where: {
            ...periodWhere(start, end),
            isRiderSettled: false,
            deliveryPartnerId: { in: partnerIds },
            paymentMethod: 'cash',
        },
        select: { orderId: true },
    });
    const changeById = await approvedChangeByRider(partnerIds, { orderIds: unsettledCash.map((t) => t.orderId) });
    for (const [id, amount] of changeById) cashById.set(id, num(cashById.get(id)) + amount);
    const depositById = new Map((cashDeposited || []).map((d) => [d.deliveryPartnerId, num(d._sum.amount)]));
    const bonusById = new Map(bonuses.map((b) => [b.deliveryPartnerId, num(b._sum.amount)]));
    const withdrawnBy = await alreadyWithdrawn('rider', partnerIds, {
        start,
        owed: new Map(grouped.map((g) => [g.deliveryPartnerId, num(g._sum.riderShare) + num(bonusById.get(g.deliveryPartnerId))])),
    });

    const rows = grouped
        .map((g) => {
            const id = g.deliveryPartnerId;
            const partner = byId.get(id);
            const earnings = money(g._sum.riderShare);
            const bonus = money(bonusById.get(id) || 0);
            const collected = money(cashById.get(id) || 0);
            const deposited = money(depositById.get(id) || 0);
            const cashInHand = money(Math.max(0, collected - deposited));

            return {
                entityType: 'rider',
                entityId: id,
                name: partner?.name || 'Unknown rider',
                contact: partner?.phone || '',
                deliveries: g._count._all,
                earnings,
                bonus,
                cashCollected: collected,
                cashDeposited: deposited,
                cashInHand,
                // Negative means the rider owes the platform, which happens
                // whenever the cash they are holding exceeds what they earned.
                alreadyWithdrawn: withdrawnBy.get(id) || 0,
                payable: money(earnings + bonus - cashInHand - (withdrawnBy.get(id) || 0)),
                hasBankDetails: Boolean(
                    (partner?.bankAccountNumber && partner?.bankIfscCode) || partner?.upiId,
                ),
                bank: partner
                    ? {
                          accountHolderName: partner.bankAccountHolderName || '',
                          accountNumber: partner.bankAccountNumber || '',
                          ifscCode: partner.bankIfscCode || '',
                          bankName: partner.bankName || '',
                          upiId: partner.upiId || '',
                      }
                    : null,
            };
        })
        .filter((row) => row.payable !== 0 || row.cashInHand !== 0)
        .sort((a, b) => b.payable - a.payable);

    return {
        period: { from: start, to: end },
        rows,
        totals: {
            entities: rows.length,
            deliveries: rows.reduce((sum, r) => sum + r.deliveries, 0),
            earnings: money(rows.reduce((sum, r) => sum + r.earnings, 0)),
            bonus: money(rows.reduce((sum, r) => sum + r.bonus, 0)),
            cashInHand: money(rows.reduce((sum, r) => sum + r.cashInHand, 0)),
            payable: money(rows.reduce((sum, r) => sum + r.payable, 0)),
        },
    };
}

const emptyRiderTotals = () => ({
    entities: 0, deliveries: 0, earnings: 0, bonus: 0, cashInHand: 0, payable: 0,
});

// ─── Paying out ──────────────────────────────────────────────────────────────

/**
 * Settle one entity for one period.
 *
 * The flag update and the Settlement row go in one transaction, and the update
 * is scoped to `isSettled: false` rather than to a list of ids read earlier --
 * so if two admins run the same period at once, the second settles nothing
 * instead of paying twice. `count` is what actually moved, and a zero means
 * somebody got there first.
 */
/**
 * Settle one entity for one period, in full or in part.
 *
 * Without `amount` this closes everything outstanding in the period. With
 * one, it closes whole transactions oldest-first until the next would take
 * the total past what was paid, and reports what actually moved.
 *
 * Transactions are closed rather than a running paid-total kept against the
 * entity, so "unsettled" keeps meaning "still owed" -- the balance query, the
 * double-pay guard and this all read the same flag. The cost is that a
 * payment cannot land mid-transaction: paying 250 against orders of 200 and
 * 100 settles the 200 and leaves the 100 open, and the response says so
 * rather than quietly banking the difference.
 *
 * The flag update is scoped to `isSettled: false` rather than to ids read a
 * moment earlier, so two admins running the same period cannot both pay it.
 */
export async function payoutEntity(entityType, entityId, body = {}) {
    if (!isId(entityId)) throw new ValidationError('Invalid entity id');
    if (!['restaurant', 'rider'].includes(entityType)) {
        throw new ValidationError('entityType must be "restaurant" or "rider"');
    }

    const { start, end } = parsePeriod(body);
    const isRestaurant = entityType === 'restaurant';
    const shareField = isRestaurant ? 'restaurantShare' : 'riderShare';

    const requested =
        body.amount === undefined || body.amount === null || body.amount === ''
            ? null
            : money(body.amount);
    if (requested !== null && !(requested > 0)) {
        throw new ValidationError('Amount must be greater than zero');
    }

    const scope = isRestaurant
        ? { restaurantId: String(entityId), isRestaurantSettled: false }
        : { deliveryPartnerId: String(entityId), isRiderSettled: false };

    return prisma.$transaction(async (tx) => {
        const outstanding = await tx.foodTransaction.findMany({
            where: { ...periodWhere(start, end), ...scope },
            orderBy: { createdAt: 'asc' },
            select: { id: true, [shareField]: true },
        });

        if (!outstanding.length) {
            throw new ValidationError('Nothing outstanding for this period');
        }

        const totalOutstanding = money(
            outstanding.reduce((sum, row) => sum + num(row[shareField]), 0),
        );

        // Orders the entity already took the money for, by withdrawal: closed
        // along with the rest, but not paid again.
        const withdrawn = num((await alreadyWithdrawn(
            entityType, [entityId], { start, owed: new Map([[String(entityId), totalOutstanding]]) }, tx,
        )).get(String(entityId)));
        const stillOwed = money(totalOutstanding - withdrawn);

        // Full settlement: everything in the period, which is also what a
        // request for at least the whole balance means.
        const payingInFull = requested === null || requested >= stillOwed;

        let ids = outstanding.map((row) => row.id);
        let amount = totalOutstanding;

        if (!payingInFull) {
            ids = [];
            amount = 0;
            for (const row of outstanding) {
                const share = num(row[shareField]);
                if (money(amount + share) > money(requested + withdrawn)) break;
                ids.push(row.id);
                amount = money(amount + share);
            }

            if (!ids.length) {
                // Every remaining order is larger than the payment, so
                // nothing can be closed. Saying so beats recording a
                // settlement that changes no balance.
                throw new ValidationError(
                    `The smallest outstanding order is ${money(num(outstanding[0][shareField]))}, ` +
                        `which is more than ${requested}. Nothing was settled.`,
                );
            }
        }

        const closedShare = amount;
        amount = money(Math.max(0, closedShare - withdrawn));

        const { count } = await tx.foodTransaction.updateMany({
            where: { id: { in: ids }, ...scope },
            data: isRestaurant
                ? { isRestaurantSettled: true, restaurantSettledAt: new Date() }
                : { isRiderSettled: true, riderSettledAt: new Date() },
        });

        if (!count) throw new ValidationError('Nothing outstanding for this period');
        // Fewer settled than were totted up means another payout took some of
        // these orders a moment ago; the amount above would then overpay.
        // The whole payout rolls back rather than recording the wrong figure.
        if (count !== ids.length) {
            throw new ValidationError('Some of these orders were just paid out by someone else. Reload and try again.');
        }

        const settlement = await tx.settlement.create({
            data: {
                entityType: isRestaurant ? 'restaurant' : 'deliveryBoy',
                entityId: String(entityId),
                amount,
                status: 'processed',
                payoutRef: String(body.reference || ''),
                periodStart: start,
                periodEnd: end,
                processedAt: new Date(),
                processedBy: body.adminId ? String(body.adminId) : null,
                notes: String(body.notes || ''),
                metadata: {
                    transactionsSettled: count,
                    // Kept so a later reconciliation can see this was a part
                    // payment and what was left behind, without recomputing
                    // a balance that has since moved on.
                    requestedAmount: requested,
                    remainingAfter: money(totalOutstanding - closedShare),
                    ...(withdrawn > 0 ? { coveredByWithdrawals: money(closedShare - amount) } : {}),
                    partial: !payingInFull,
                },
            },
        });

        return {
            settlementId: settlement.id,
            entityType,
            entityId: String(entityId),
            amount,
            requestedAmount: requested,
            // What the admin still owes after this, so the caller does not
            // have to refetch to know whether the row should disappear.
            remaining: money(totalOutstanding - closedShare),
            coveredByWithdrawals: money(closedShare - amount),
            partial: !payingInFull,
            transactionsSettled: count,
            period: { from: start, to: end },
        };
    });
}

/** Past payout runs, newest first. */
export async function getSettlementHistory(query = {}) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));

    const range = dayRange(query);
    const where = {
        ...(range ? { createdAt: range } : {}),
        ...(query.entityType === 'restaurant' ? { entityType: 'restaurant' } : {}),
        ...(query.entityType === 'rider' ? { entityType: 'deliveryBoy' } : {}),
        ...(isId(query.entityId) ? { entityId: String(query.entityId) } : {}),
    };

    const [rows, total] = await Promise.all([
        prisma.settlement.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip: (page - 1) * limit,
            take: limit,
        }),
        prisma.settlement.count({ where }),
    ]);

    // Names, so a disbursement report can say who was paid.
    const restaurantIds = rows.filter((r) => r.entityType === 'restaurant').map((r) => r.entityId);
    const riderIds = rows.filter((r) => r.entityType === 'deliveryBoy').map((r) => r.entityId);
    const [restaurants, riders] = await Promise.all([
        restaurantIds.length ? prisma.foodRestaurant.findMany({ where: { id: { in: restaurantIds } }, select: { id: true, restaurantName: true, ownerPhone: true } }) : [],
        riderIds.length ? prisma.foodDeliveryPartner.findMany({ where: { id: { in: riderIds } }, select: { id: true, name: true, phone: true } }) : [],
    ]);
    const names = new Map([
        ...restaurants.map((r) => [r.id, { name: r.restaurantName, phone: r.ownerPhone }]),
        ...riders.map((r) => [r.id, { name: r.name, phone: r.phone }]),
    ]);

    return {
        settlements: rows.map((row) => ({
            id: row.id,
            entityType: row.entityType === 'deliveryBoy' ? 'rider' : row.entityType,
            entityId: row.entityId,
            name: names.get(row.entityId)?.name || '',
            phone: names.get(row.entityId)?.phone || '',
            amount: money(row.amount),
            status: row.status,
            payoutRef: row.payoutRef,
            periodStart: row.periodStart,
            periodEnd: row.periodEnd,
            processedAt: row.processedAt,
            notes: row.notes,
            transactionsSettled: row.metadata?.transactionsSettled ?? null,
            createdAt: row.createdAt,
        })),
        pagination: { page, limit, total },
    };
}
