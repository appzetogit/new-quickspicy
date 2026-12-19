import { prisma } from '../../../../config/prisma.js';
import { isId, restaurantDisplayId, riderDisplayId } from '../../../../utils/helpers.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import { recordTransaction } from '../../../../core/payments/transaction.service.js';
import { parseDayBound } from '../../../../utils/timezone.js';
import { notifyWithdrawalDecision } from './decisionNotify.js';

/**
 * Withdrawal approvals, extracted from admin.service.js.
 *
 * This is a payout path, and the Mongo version was a read-check-write: it
 * loaded the request, confirmed it was still pending, loaded the wallet,
 * compared the balance, and only then wrote — with the wallet debit and the
 * status change as separate statements. Two admins clicking approve at the same
 * moment both saw `pending` and both debited, so the rider was paid twice.
 *
 * The transition is claimed with a conditional update instead, and the debit
 * shares its transaction. Whoever loses the race gets "already processed".
 */

const WITHDRAWAL_STATUSES = ['pending', 'approved', 'rejected'];

/** The admin table renders the status capitalised. */
const titleCase = (value) => {
    const s = String(value || '');
    return s.charAt(0).toUpperCase() + s.slice(1);
};

const RESTAURANT_PAYEE = {
    select: {
        id: true, restaurantName: true, profileImage: true, ownerName: true,
        ownerPhone: true, accountHolderName: true, accountNumber: true,
        ifscCode: true, accountType: true, upiId: true, upiQrImage: true,
    },
};

const PARTNER_PAYEE = {
    select: { id: true, name: true, phone: true, upiId: true, upiQrCode: true },
};

const serializeRestaurantWithdrawal = (w) => ({
    ...w,
    id: w.id,
    amount: Number(w.amount),
    restaurantName: w.restaurant?.restaurantName || 'N/A',
    restaurantIdString: restaurantDisplayId(w.restaurant?.id || w.restaurantId) || 'N/A',
    restaurantBankDetails: {
        accountHolderName: w.restaurant?.accountHolderName || '',
        accountNumber: w.restaurant?.accountNumber || '',
        ifscCode: w.restaurant?.ifscCode || '',
        accountType: w.restaurant?.accountType || '',
        upiId: w.restaurant?.upiId || '',
        upiQrImage: w.restaurant?.upiQrImage || '',
    },
    status: titleCase(w.status),
});

const serializeDeliveryWithdrawal = (w) => ({
    ...w,
    id: w.id,
    amount: Number(w.amount),
    deliveryName: w.deliveryPartner?.name || 'N/A',
    deliveryPhone: w.deliveryPartner?.phone || 'N/A',
    // Mongo carried a stored `profilePartnerId` code; the schema has no such
    // column, so it is derived from the id exactly as the restaurant one is.
    deliveryIdString: riderDisplayId(w.deliveryPartner?.id || w.deliveryPartnerId) || 'N/A',
    deliveryId: riderDisplayId(w.deliveryPartner?.id || w.deliveryPartnerId),
    status: titleCase(w.status),
});

/**
 * From/to on a withdrawal list, as whole India days. The lists had no date
 * filter, so "what was paid out last month" meant scrolling.
 */
const requestedBetween = (query = {}) => {
    const from = parseDayBound(query.from ?? query.startDate, 'start');
    const to = parseDayBound(query.to ?? query.endDate, 'end');
    if (!from && !to) return {};
    return { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } };
};

export async function getWithdrawals(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 500);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const where = {};
    if (query.status && query.status !== 'all') {
        where.status = String(query.status).toLowerCase();
    }
    if (isId(query.restaurantId)) where.restaurantId = String(query.restaurantId);
    Object.assign(where, requestedBetween(query));
    const search = String(query.search || '').trim();
    if (search) {
        const contains = { contains: search, mode: 'insensitive' };
        where.restaurant = { OR: [{ restaurantName: contains }, { ownerName: contains }, { ownerPhone: { contains: search } }] };
    }

    const [withdrawals, total] = await Promise.all([
        prisma.foodRestaurantWithdrawal.findMany({
            where,
            include: { restaurant: RESTAURANT_PAYEE },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.foodRestaurantWithdrawal.count({ where }),
    ]);

    return { requests: withdrawals.map(serializeRestaurantWithdrawal), total, page, limit };
}

export async function updateWithdrawalStatus(id, { status, adminNote, rejectionReason, transactionId }) {
    if (!isId(id)) throw new ValidationError('Invalid withdrawal ID');

    const next = String(status || '').toLowerCase();
    if (!WITHDRAWAL_STATUSES.includes(next)) throw new ValidationError('Invalid withdrawal status');

    // Only a pending request can be decided, and the guard is inside the write:
    // two admins deciding at once means one of them loses and is told so,
    // rather than both writing and the last one silently winning.
    const { count } = await prisma.foodRestaurantWithdrawal.updateMany({
        where: { id: String(id), status: 'pending' },
        data: {
            status: next,
            adminNote,
            rejectionReason,
            transactionId,
            processedAt: next === 'pending' ? null : new Date(),
        },
    });

    if (!count) {
        const existing = await prisma.foodRestaurantWithdrawal.findUnique({
            where: { id: String(id) },
            select: { status: true },
        });
        if (!existing) throw new ValidationError('Withdrawal request not found');
        throw new ValidationError(`Cannot change a ${existing.status} withdrawal request`);
    }

    const updated = await prisma.foodRestaurantWithdrawal.findUnique({
        where: { id: String(id) },
        include: { restaurant: { select: { id: true, restaurantName: true } } },
    });
    await notifyWithdrawalDecision(
        { ownerType: 'RESTAURANT', ownerId: updated.restaurantId }, updated, next, rejectionReason || adminNote || '',
    );
    return { ...updated, amount: Number(updated.amount) };
}

export async function getDeliveryWithdrawals(query = {}) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const where = {};
    if (query.status && query.status !== 'All') {
        where.status = String(query.status).toLowerCase();
    }
    // The search box accepts an amount; a name needs the partner table, which
    // the original did not reach either.
    Object.assign(where, requestedBetween(query));
    // Search by rider name or phone; a plain number still also matches the amount.
    const search = String(query.search || '').trim();
    if (search) {
        const contains = { contains: search, mode: 'insensitive' };
        where.OR = [
            { deliveryPartner: { name: contains } },
            { deliveryPartner: { phone: { contains: search } } },
            ...(Number.isFinite(Number(search)) ? [{ amount: Number(search) }] : []),
        ];
    }

    const [withdrawals, total] = await Promise.all([
        prisma.foodDeliveryWithdrawal.findMany({
            where,
            include: { deliveryPartner: PARTNER_PAYEE },
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.foodDeliveryWithdrawal.count({ where }),
    ]);

    return { requests: withdrawals.map(serializeDeliveryWithdrawal), total, page, limit };
}

export async function updateDeliveryWithdrawalStatus(
    id,
    { status, adminNote, rejectionReason, transactionId },
) {
    if (!isId(id)) throw new ValidationError('Invalid withdrawal ID');

    // 'processed' is what the admin UI sends for an approval.
    const raw = String(status || '').toLowerCase();
    const next = raw === 'processed' ? 'approved' : raw;
    if (!WITHDRAWAL_STATUSES.includes(next)) throw new ValidationError('Invalid withdrawal status');

    // Set only when this call moved the request out of pending, so a repeat
    // click does not notify the rider twice.
    let decided = false;
    await prisma.$transaction(async (tx) => {
        // Claim the request first. Everything below only runs for the caller
        // that actually moved it out of pending.
        const { count } = await tx.foodDeliveryWithdrawal.updateMany({
            where: { id: String(id), status: 'pending' },
            data: {
                status: next,
                adminNote,
                rejectionReason,
                transactionId,
                processedAt: next === 'pending' ? null : new Date(),
            },
        });

        if (!count) {
            const existing = await tx.foodDeliveryWithdrawal.findUnique({
                where: { id: String(id) },
                select: { status: true },
            });
            if (!existing) throw new ValidationError('Withdrawal request not found');
            if (existing.status === next) return; // Already in the requested state.
            throw new ValidationError(`Cannot change a ${existing.status} withdrawal request`);
        }

        if (next === 'pending') return;
        decided = true;

        const claimed = await tx.foodDeliveryWithdrawal.findUnique({
            where: { id: String(id) },
            select: { deliveryPartnerId: true, amount: true },
        });
        const amount = Number(claimed.amount) || 0;
        if (amount <= 0) return;

        const walletKey = {
            entityType_entityId: {
                entityType: 'deliveryBoy',
                entityId: claimed.deliveryPartnerId,
            },
        };
        const wallet = await tx.wallet.findUnique({ where: walletKey });
        const locked = Number(wallet?.lockedAmount) || 0;

        if (next === 'approved') {
            // Release the reservation before the debit. The database refuses a
            // locked amount above the balance, so debiting first failed every
            // payout of a rider's whole balance (locked 500, balance 500 -> 0)
            // with a 500. Same transaction, so a refused debit undoes this too.
            if (locked > 0) {
                await tx.wallet.update({
                    where: walletKey,
                    data: { lockedAmount: { decrement: Math.min(locked, amount) } },
                });
            }

            // The debit and its ledger entry share this transaction, so an
            // approved withdrawal always leaves a matching row in the rider's
            // transaction history. recordTransaction's own WHERE-clause guard
            // (balance >= amount, checked inside the same statement as the
            // decrement) is what rejects an overdraw — not a preceding read.
            try {
                await recordTransaction(
                    {
                        entityType: 'deliveryBoy',
                        entityId: claimed.deliveryPartnerId,
                        type: 'debit',
                        amount,
                        description: `Withdrawal payout #${String(id).slice(-6)}`,
                        category: 'settlement_payout',
                        idempotencyKey: `delivery_withdrawal:${id}`,
                        metadata: { withdrawalId: String(id) },
                    },
                    { client: tx },
                );
            } catch (err) {
                if (/Insufficient balance/i.test(err.message)) {
                    throw new ValidationError('Delivery wallet balance is lower than the requested amount');
                }
                throw err;
            }

            await tx.wallet.updateMany({
                where: { entityType: 'deliveryBoy', entityId: claimed.deliveryPartnerId },
                data: { totalSettled: { increment: amount } },
            });
        }

        // Rejecting releases whatever the request had reserved.
        if (next === 'rejected' && locked > 0) {
            await tx.wallet.update({
                where: walletKey,
                data: { lockedAmount: { decrement: Math.min(locked, amount) } },
            });
        }

        // The request had posted the rider's earnings to the ledger so it could
        // be debited. Left there after a rejection, that credit kept the money
        // withdrawable even once a weekly statement had paid it.
        if (next === 'rejected') {
            const sync = await tx.transaction.findUnique({ where: { idempotencyKey: `earnings_sync:${id}` } });
            const after = sync ? await tx.wallet.findUnique({ where: walletKey }) : null;
            const free = Number(after?.balance || 0) - Number(after?.lockedAmount || 0);
            const back = Math.min(Number(sync?.amount) || 0, free);
            if (back > 0) {
                await recordTransaction(
                    {
                        entityType: 'deliveryBoy', entityId: claimed.deliveryPartnerId, type: 'debit', amount: back,
                        description: 'Earnings sync reversed: withdrawal rejected', category: 'adjustment',
                        idempotencyKey: `earnings_sync_reversed:${id}`, metadata: { withdrawalId: String(id) },
                    },
                    { client: tx },
                );
            }
        }
    });

    const updated = await prisma.foodDeliveryWithdrawal.findUnique({
        where: { id: String(id) },
        include: {
            deliveryPartner: { select: { id: true, name: true, phone: true } },
        },
    });
    if (decided) {
        await notifyWithdrawalDecision(
            { ownerType: 'DELIVERY_PARTNER', ownerId: updated.deliveryPartnerId }, updated, next, rejectionReason || adminNote || '',
        );
    }
    return { ...updated, amount: Number(updated.amount) };
}
