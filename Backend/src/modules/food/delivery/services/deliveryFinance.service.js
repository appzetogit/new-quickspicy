import { prisma } from '../../../../config/prisma.js';
import { isId, riderDisplayId } from '../../../../utils/helpers.js';
import { getDeliveryCashLimitSettings } from '../../admin/services/admin.service.js';
import { ValidationError } from '../../../../core/auth/errors.js';
import {
    assertRazorpayOrderFor,
    createRazorpayOrder,
    getRazorpayKeyId,
    isRazorpayConfigured,
    verifyPaymentSignature,
    fetchRazorpayPayment,
} from '../../orders/helpers/razorpay.helper.js';
import { logger } from '../../../../utils/logger.js';
import { activeOnlineGateway } from '../../../../core/payments/gateway.js';
import { confirmCashfreePayment, createCashfreeOrder, isCashfreeConfigured } from '../../../../core/payments/cashfree.service.js';
import { recordTransaction } from '../../../../core/payments/transaction.service.js';
import { approvedChangeByRider } from '../../orders/services/changeCredit.service.js';
import { alertAdmins } from '../../admin/services/decisionNotify.js';

const num = (v) => Number(v) || 0;

/** The rider's wallet row in the unified wallets table. */
const walletKey = (deliveryPartnerId) => ({
    entityType_entityId: { entityType: 'deliveryBoy', entityId: String(deliveryPartnerId) },
});

/**
 * Cash the rider holds for the company: cash collected on delivered COD
 * orders (less any wallet / online part of a split order), plus change kept
 * for customers on approved change-to-wallet requests, less completed cash
 * deposits. Floored at 0 and at the ledger's own cashInHand so a manual
 * wallet adjustment is not lost. The one source for the wallet and the
 * pocket screens.
 *
 * Pass `wallet` (the rider's wallet row, or null) when it is already loaded.
 */
export const getRiderCashInHand = async (deliveryPartnerId, { wallet } = {}) => {
    const partnerId = String(deliveryPartnerId);
    const byRider = await getRidersCashInHand([partnerId], {
        wallets: wallet !== undefined ? [wallet].filter(Boolean) : undefined,
    });
    return byRider.get(partnerId);
};

/**
 * getRiderCashInHand for many riders in four queries, keyed by rider id.
 * The cash-limit checks (accepting, dispatch, manual assign) read this: they
 * used to read only the wallet row's cashInHand, which nothing but a manual
 * admin adjustment ever wrote, so COD cash never counted and the limit never
 * stopped anyone. Delivered COD orders are the record of cash collected and
 * deposits the record of cash handed in, so nothing is added to the wallet
 * row on delivery -- that would count the same cash twice.
 *
 * Pass `wallets` (rows already loaded) to skip that query.
 */
export const getRidersCashInHand = async (deliveryPartnerIds, { wallets } = {}) => {
    const ids = [...new Set((deliveryPartnerIds || []).filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const [collectedRows, depositRows, walletRows, changeByRider] = await Promise.all([
        // Gross cash collected (COD orders). The wallet part of a wallet + cash
        // order was never in the rider's hand, so it is taken off.
        prisma.foodOrder.groupBy({
            by: ['dispatchDeliveryPartnerId'],
            where: {
                dispatchDeliveryPartnerId: { in: ids },
                orderStatus: 'delivered',
                paymentMethod: 'cash',
            },
            _sum: { total: true, walletAmount: true, onlineAmount: true },
        }),
        // Cash deposits (deduct from cash-in-hand)
        prisma.foodDeliveryCashDeposit.groupBy({
            by: ['deliveryPartnerId'],
            where: { deliveryPartnerId: { in: ids }, status: 'Completed' },
            _sum: { amount: true },
        }),
        wallets !== undefined
            ? wallets
            : prisma.wallet.findMany({ where: { entityType: 'deliveryBoy', entityId: { in: ids } } }),
        approvedChangeByRider(ids),
    ]);
    const collectedBy = new Map(collectedRows.map((r) => [String(r.dispatchDeliveryPartnerId), r._sum]));
    const depositedBy = new Map(depositRows.map((r) => [String(r.deliveryPartnerId), num(r._sum?.amount)]));
    const walletBy = new Map((walletRows || []).map((w) => [String(w.entityId), w]));

    return new Map(ids.map((partnerId) => {
        const sums = collectedBy.get(partnerId);
        // Change the rider kept for a customer (credited to the customer's wallet
        // once approved) is cash they hold for the company too.
        const changeKeptForCustomers = num(changeByRider?.get?.(partnerId));
        const collected = Math.max(0,
            num(sums?.total) - num(sums?.walletAmount) - num(sums?.onlineAmount)) + changeKeptForCustomers;
        const deposited = depositedBy.get(partnerId) || 0;
        const computed = Math.max(0, collected - deposited);
        return [partnerId, {
            cashInHand: Math.max(computed, num(walletBy.get(partnerId)?.cashInHand)),
            collected,
            deposited,
            changeKeptForCustomers,
        }];
    }));
};

/**
 * What a rider can still withdraw. The one formula behind the rider's wallet
 * (pocketBalance) and the admin's Delivery Boy Wallet list, which used to
 * compute it two different ways and disagree.
 *
 * Paid out = approved withdrawals plus balance-sheet / weekly-statement payouts
 * (Settlement rows): a rider paid through a statement kept seeing that money
 * as still available. Floored at the ledger's available balance, so a manual
 * admin credit is honoured.
 */
export const computeRiderPocket = ({
    earned = 0, bonus = 0, approvedWithdrawals = 0, settledPayouts = 0, pending = 0,
    walletBalance = 0, walletLocked = 0, walletTotalSettled = 0,
} = {}) => {
    const totalWithdrawn = Math.max(num(approvedWithdrawals) + num(settledPayouts), num(walletTotalSettled));
    const computed = Math.max(0, num(earned) + num(bonus) - (totalWithdrawn + num(pending)));
    const lockedAmount = Math.max(num(walletLocked), num(pending));
    const ledgerAvailable = Math.max(0, num(walletBalance) - lockedAmount);
    return { pocketBalance: Math.max(computed, ledgerAvailable), totalWithdrawn, lockedAmount };
};

/** Balance-sheet / weekly-statement payouts made to these riders, by rider id. */
export const getRiderSettledPayouts = async (deliveryPartnerIds) => {
    const ids = [...new Set((deliveryPartnerIds || []).filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const rows = await prisma.settlement.groupBy({
        by: ['entityId'],
        where: { entityType: 'deliveryBoy', entityId: { in: ids }, status: 'processed' },
        _sum: { amount: true },
    });
    return new Map(rows.map((r) => [String(r.entityId), num(r._sum?.amount)]));
};

/**
 * Enhanced wallet fetch for delivery partners. Integrates:
 * 1. Historical orders (earnings)
 * 2. Admin bonuses
 * 3. Withdrawals (pending/payout)
 * 4. Cash collected vs limit
 */
export const getDeliveryPartnerWalletEnhanced = async (deliveryPartnerId) => {
    if (!isId(deliveryPartnerId)) throw new ValidationError('Invalid delivery partner ID');
    const partnerId = String(deliveryPartnerId);

    const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id: partnerId } });
    if (!partner) throw new ValidationError('Delivery partner not found');

    const [
        cashLimitSettings,
        earningsAgg,
        bonusAgg,
        withdrawalsByStatus,
        withdrawalsList,
        depositList,
        walletDoc,
        ordersTx,
        settledByRider,
    ] = await Promise.all([
        getDeliveryCashLimitSettings(),
        // 1. Total earnings from delivered orders
        prisma.foodOrder.aggregate({
            where: { dispatchDeliveryPartnerId: partnerId, orderStatus: 'delivered' },
            _sum: { riderEarning: true },
        }),
        // 2-3. Cash collected and deposited: getRiderCashInHand below.
        // 4. Admin bonuses
        prisma.deliveryBonusTransaction.aggregate({
            where: { deliveryPartnerId: partnerId },
            _sum: { amount: true },
        }),
        // 5. Withdrawal totals. groupBy replaces the $cond sums — one pass, one row per status.
        prisma.foodDeliveryWithdrawal.groupBy({
            by: ['status'],
            where: { deliveryPartnerId: partnerId },
            _sum: { amount: true },
        }),
        // 6. Recent history
        prisma.foodDeliveryWithdrawal.findMany({
            where: { deliveryPartnerId: partnerId },
            orderBy: { createdAt: 'desc' },
            take: 50,
        }),
        prisma.foodDeliveryCashDeposit.findMany({
            where: { deliveryPartnerId: partnerId },
            orderBy: { createdAt: 'desc' },
            take: 50,
        }),
        prisma.wallet.findUnique({ where: walletKey(partnerId) }),
        prisma.foodOrder.findMany({
            where: { dispatchDeliveryPartnerId: partnerId, orderStatus: 'delivered' },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true, orderId: true, riderEarning: true, paymentMethod: true,
                orderStatus: true, createdAt: true, riderPayBasis: true, riderDaySeq: true,
            },
            take: 20,
        }),
        getRiderSettledPayouts([partnerId]),
    ]);

    const byStatus = (status) =>
        num(withdrawalsByStatus.find((r) => r.status === status)?._sum?.amount);

    const aggTotalEarned = num(earningsAgg?._sum?.riderEarning);
    const cash = await getRiderCashInHand(partnerId, { wallet: walletDoc ?? null });
    const changeKept = cash.changeKeptForCustomers;
    const aggTotalBonus = num(bonusAgg?._sum?.amount);
    const aggTotalWithdrawn = byStatus('approved');
    const pendingWithdrawals = byStatus('pending');

    // Merge computed metrics with wallet ledger values, so admin bonuses and manual
    // wallet adjustments are not lost behind stale pocket totals.
    const walletBalance = num(walletDoc?.balance);
    const walletLockedAmount = num(walletDoc?.lockedAmount);
    const walletTotalEarnings = num(walletDoc?.totalEarnings);
    const walletTotalBonus = num(walletDoc?.totalBonus);
    const walletTotalSettled = num(walletDoc?.totalSettled);

    const totalEarned = Math.max(aggTotalEarned, walletTotalEarnings);
    const totalBonus = Math.max(aggTotalBonus, walletTotalBonus);
    const cashInHand = cash.cashInHand;

    const totalCashLimit = num(cashLimitSettings.deliveryCashLimit);
    const deliveryWithdrawalLimit = num(cashLimitSettings.deliveryWithdrawalLimit) || 100;

    const { pocketBalance, totalWithdrawn, lockedAmount: effectiveLockedAmount } = computeRiderPocket({
        earned: totalEarned,
        bonus: totalBonus,
        approvedWithdrawals: aggTotalWithdrawn,
        settledPayouts: settledByRider.get(partnerId) || 0,
        pending: pendingWithdrawals,
        walletBalance,
        walletLocked: walletLockedAmount,
        walletTotalSettled,
    });

    const transactions = [
        ...(ordersTx || []).map((o) => ({
            id: o.id,
            type: 'payment',
            amount: num(o.riderEarning),
            status: 'Completed',
            date: o.createdAt,
            category: o.riderPayBasis || 'delivery_earning',
            description: o.riderPayBasis === 'salaried_covered'
                ? `Covered by salary${o.riderDaySeq ? ` (delivery ${o.riderDaySeq} of the day)` : ''}`
                : o.riderPayBasis === 'salaried_incentive'
                    ? `Salaried incentive${o.riderDaySeq ? ` (delivery ${o.riderDaySeq} of the day)` : ''}`
                    : (o.paymentMethod === 'cash' ? 'COD delivery earning' : 'Online delivery earning'),
            orderId: o.orderId,
        })),
        ...(withdrawalsList || []).map((w) => ({
            id: w.id,
            type: 'withdrawal',
            amount: num(w.amount),
            status: w.status === 'pending' ? 'Pending' : w.status === 'approved' ? 'Completed' : 'Rejected',
            date: w.createdAt,
            description: `Withdrawal Request - ${w.paymentMethod}`,
            payoutMethod: w.paymentMethod,
        })),
        ...(depositList || []).map((d) => ({
            id: d.id,
            type: 'deposit',
            amount: num(d.amount),
            status: d.status || 'Pending',
            date: d.createdAt,
            description: 'Cash limit settlement',
            paymentMethod: d.paymentMethod || 'cash',
            razorpayPaymentId: d.razorpayPaymentId || '',
            razorpayOrderId: d.razorpayOrderId || '',
        })),
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    return {
        deliveryId: riderDisplayId(partnerId),  // the rider's display code, as on the profile
        totalBalance: totalEarned + totalBonus, // gross lifetime earnings
        pocketBalance,                          // available to withdraw
        cashInHand,                             // COD still to be deposited
        changeKeptForCustomers: changeKept,     // part of cashInHand: approved change-to-wallet
        totalWithdrawn,                         // actually paid out
        pendingWithdrawals,                     // in process
        lockedAmount: effectiveLockedAmount,
        totalEarned,
        totalBonus,
        totalCashLimit,
        availableCashLimit: Math.max(0, totalCashLimit - cashInHand),
        deliveryWithdrawalLimit,
        // What the app checks before offering Withdraw (184).
        hasBankDetails: hasRiderPayoutDetails({ accountNumber: partner.bankAccountNumber, ifscCode: partner.bankIfscCode }),
        hasUpiId: Boolean(String(partner.upiId || '').trim()),
        transactions: transactions.slice(0, 50),
    };
};

/**
 * Somewhere to send a payout: a bank account (number AND IFSC) or a UPI ID.
 * A request that names UPI needs the UPI ID.
 */
export const hasRiderPayoutDetails = ({ paymentMethod = 'bank_transfer', upiId, accountNumber, ifscCode } = {}) => {
    const upi = Boolean(String(upiId || '').trim());
    if (String(paymentMethod).toLowerCase() === 'upi') return upi;
    return upi || Boolean(String(accountNumber || '').trim() && String(ifscCode || '').trim());
};

/**
 * Submit a new withdrawal request for a delivery partner.
 */
export const requestDeliveryWithdrawal = async (deliveryPartnerId, payload) => {
    // One at a time per rider: two taps at once both read the same balance and
    // made two payable requests for the same money. The lock is held until the
    // first request is saved, so the second one sees it.
    const { withdrawal, alert } = await prisma.$transaction(async (lock) => {
        await lock.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rider_withdrawal:${deliveryPartnerId}`}))`;
        return createDeliveryWithdrawal(deliveryPartnerId, payload);
    }, { timeout: 20_000, maxWait: 10_000 });
    alertAdmins(alert);
    return withdrawal;
};

const createDeliveryWithdrawal = async (deliveryPartnerId, payload) => {
    const amount = Number(payload?.amount);
    const { bankDetails, paymentMethod = 'bank_transfer' } = payload;

    if (!Number.isFinite(amount) || amount < 1) throw new ValidationError('Invalid amount');

    const wallet = await getDeliveryPartnerWalletEnhanced(deliveryPartnerId);
    if (amount < wallet.deliveryWithdrawalLimit) {
        throw new ValidationError(`Minimum withdrawal amount is ₹${wallet.deliveryWithdrawalLimit}`);
    }
    if (amount > wallet.pocketBalance) {
        throw new ValidationError('Insufficient balance for this withdrawal');
    }

    const partnerId = String(deliveryPartnerId);
    const [partner, walletDoc, pendingAgg] = await Promise.all([
        prisma.foodDeliveryPartner.findUnique({ where: { id: partnerId } }),
        prisma.wallet.findUnique({ where: walletKey(partnerId) }),
        prisma.foodDeliveryWithdrawal.aggregate({
            where: { deliveryPartnerId: partnerId, status: 'pending' },
            _sum: { amount: true },
        }),
    ]);

    if (!partner) throw new ValidationError('Delivery partner not found');

    // 184: no payout without somewhere to pay it. Admin used to receive
    // requests with an empty account and had to chase the rider for it.
    const bank = bankDetails && typeof bankDetails === 'object' ? bankDetails : {};
    const upiId = String(payload?.upiId || partner.upiId || '').trim();
    const accountNumber = String(bank.accountNumber || partner.bankAccountNumber || '').trim();
    const ifscCode = String(bank.ifscCode || partner.bankIfscCode || '').trim();
    if (!hasRiderPayoutDetails({ paymentMethod, upiId, accountNumber, ifscCode })) {
        throw new ValidationError(
            String(paymentMethod).toLowerCase() === 'upi'
                ? 'Add your UPI ID in Profile → Bank details before withdrawing.'
                : 'Add your bank account number and IFSC (or a UPI ID) in Profile → Bank details before withdrawing.',
        );
    }

    const pendingBefore = num(pendingAgg?._sum?.amount);
    const currentBalance = num(walletDoc?.balance);
    const currentLocked = num(walletDoc?.lockedAmount);
    const effectiveLockedBefore = Math.max(currentLocked, pendingBefore);
    const computedAvailableBalance = num(wallet.pocketBalance);
    const targetLedgerBalance = Math.max(currentBalance, effectiveLockedBefore + computedAvailableBalance);
    const availableBalance = Math.max(0, targetLedgerBalance - effectiveLockedBefore);

    if (amount > availableBalance) {
        throw new ValidationError('Insufficient balance for this withdrawal');
    }

    // The rider's money still has two sources of truth here — the wallet ledger,
    // and aggregates over orders/bonuses/deposits — because organic delivery
    // earnings are never posted to the ledger as they happen. Reconciling that
    // properly means crediting every delivered order to the ledger at
    // completion time, which is a bigger change than this withdrawal path
    // should carry.
    //
    // What this path controls is narrower: it must never move the stored
    // balance without a transaction row explaining why. So instead of writing
    // targetLedgerBalance directly, the gap between it and the ledger's current
    // balance is posted as a real credit through recordTransaction — same
    // number, but now with a description, a category, and an idempotency key
    // tied to this withdrawal request, so a retry can't post it twice.
    const withdrawal = await prisma.$transaction(async (tx) => {
        const created = await tx.foodDeliveryWithdrawal.create({
            data: {
                deliveryPartnerId: partnerId,
                amount,
                paymentMethod,
                bankDetails: bankDetails || {
                    accountNumber: partner.bankAccountNumber,
                    ifscCode: partner.bankIfscCode,
                    bankName: partner.bankName,
                    accountHolderName: partner.bankAccountHolderName,
                },
                upiId: partner.upiId,
                upiQrCode: partner.upiQrCode,
                status: 'pending',
            },
        });

        const syncDelta = targetLedgerBalance - currentBalance;
        if (syncDelta > 0) {
            await recordTransaction(
                {
                    entityType: 'deliveryBoy',
                    entityId: partnerId,
                    type: 'credit',
                    amount: syncDelta,
                    description: 'Delivery earnings synced to wallet ledger',
                    category: 'adjustment',
                    idempotencyKey: `earnings_sync:${created.id}`,
                    metadata: { withdrawalId: created.id },
                },
                { client: tx },
            );
        }

        await tx.wallet.upsert({
            where: walletKey(partnerId),
            create: {
                entityType: 'deliveryBoy',
                entityId: partnerId,
                balance: targetLedgerBalance,
                lockedAmount: effectiveLockedBefore + amount,
            },
            update: {
                lockedAmount: effectiveLockedBefore + amount,
            },
        });

        return created;
    });

    const alert = {
        title: 'New delivery partner withdrawal request',
        body: `${partner.name || 'A delivery partner'} (${riderDisplayId(partnerId)}) requested \u20b9${amount.toLocaleString('en-IN')}.`,
        data: {
            type: 'withdrawal_request', subType: 'delivery', withdrawalId: withdrawal.id,
            partnerId, amount: String(amount), link: '/admin/food/delivery-withdrawal',
        },
    };

    return { withdrawal, alert };
};

export const createDeliveryCashDepositOrder = async (deliveryPartnerId, amountInr) => {
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount < 1) {
        throw new ValidationError('Amount must be at least ₹1');
    }
    if (amount > 500000) {
        throw new ValidationError('Maximum deposit is ₹5,00,000');
    }

    const wallet = await getDeliveryPartnerWalletEnhanced(deliveryPartnerId);
    if (amount > wallet.cashInHand) {
        throw new ValidationError('Deposit amount cannot exceed cash in hand');
    }

    const amountPaise = Math.round(amount * 100);
    const receipt = `cash_deposit_${String(deliveryPartnerId).slice(-8)}_${Date.now()}`;

    // No gateway, no online deposit. This used to hand back a made-up order,
    // which the verify step below then accepted without any payment.
    const gateway = activeOnlineGateway();
    if (!gateway) {
        throw new ValidationError('Online cash deposit is not available right now. Please deposit at the office.');
    }
    if (gateway === 'cashfree') {
        const partner = await prisma.foodDeliveryPartner.findUnique({ where: { id: String(deliveryPartnerId) }, select: { name: true, phone: true, email: true } }).catch(() => null);
        const cashfree = await createCashfreeOrder({
            orderId: `CD_${String(deliveryPartnerId).slice(-8)}_${Date.now().toString(36)}`,
            amountPaise,
            purpose: 'rider_cash_deposit',
            ownerId: String(deliveryPartnerId),
            customer: { id: deliveryPartnerId, name: partner?.name, phone: partner?.phone, email: partner?.email },
            note: 'Cash in hand deposit',
        }).catch((err) => {
            logger.error(`Cashfree cash deposit order failed for partner ${deliveryPartnerId}: ${err?.message || err}`);
            throw new ValidationError('Could not start the payment right now. Please try again in a moment.');
        });
        return { paymentGateway: 'cashfree', cashfree };
    }

    // Tagged, so verify can refuse a payment made for anything else.
    const order = await createRazorpayOrder(amountPaise, 'INR', receipt, {
        purpose: 'rider_cash_deposit', ownerId: String(deliveryPartnerId),
    });
    return {
        paymentGateway: 'razorpay',
        razorpay: {
            key: getRazorpayKeyId(),
            orderId: String(order.id),
            amount: Number(order.amount) || amountPaise,
            currency: order.currency || 'INR',
        },
    };
};

export const verifyDeliveryCashDepositPayment = async (deliveryPartnerId, payload = {}) => {
    if (payload?.cashfreeOrderId) return verifyCashfreeCashDeposit(String(deliveryPartnerId), String(payload.cashfreeOrderId).trim());
    const partnerId = String(deliveryPartnerId);
    const orderId = String(payload?.razorpayOrderId || '').trim();
    const paymentId = String(payload?.razorpayPaymentId || '').trim();
    const signature = String(payload?.razorpaySignature || '').trim();
    const amount = Number(payload?.amount);

    if (!orderId) throw new ValidationError('razorpayOrderId is required');
    if (!paymentId) throw new ValidationError('razorpayPaymentId is required');
    if (!signature) throw new ValidationError('razorpaySignature is required');
    if (!Number.isFinite(amount) || amount < 1) throw new ValidationError('amount is required');

    // Any rider's deposit with this payment: one payment clears cash once.
    const findExisting = (db = prisma) => db.foodDeliveryCashDeposit.findFirst({
        where: { OR: [{ razorpayPaymentId: paymentId }, { razorpayOrderId: orderId }] },
    });
    const existing = await findExisting();
    if (existing && existing.deliveryPartnerId !== partnerId) {
        throw new ValidationError('This payment was already used for another deposit');
    }

    if (existing?.status === 'Completed') {
        return { deposit: existing, wallet: await getDeliveryPartnerWalletEnhanced(partnerId) };
    }

    // Without a gateway there is nothing to verify against, so nothing is
    // accepted. This used to treat "not configured" as valid: a rider could
    // post any ids and clear their cash in hand without paying a rupee.
    if (!isRazorpayConfigured()) {
        throw new ValidationError('Online cash deposit is not available right now. Please deposit at the office.');
    }
    if (!verifyPaymentSignature(orderId, paymentId, signature)) {
        throw new ValidationError('Payment verification failed');
    }

    // The signature proves the payment belongs to this order — it says NOTHING about
    // how much was paid. Trusting the client's `amount` let a rider pay Rs 1 and post
    // amount: 5000, clearing Rs 5000 of cash-in-hand while pocketing the difference.
    // Always settle on the amount Razorpay actually captured.
    let settledAmount = amount;
    if (isRazorpayConfigured()) {
        const payment = await fetchRazorpayPayment(paymentId);

        const capturedPaise = Number(payment?.amount);
        if (!Number.isFinite(capturedPaise) || capturedPaise <= 0) {
            throw new ValidationError('Could not confirm the paid amount with Razorpay');
        }
        if (!['captured', 'authorized'].includes(String(payment?.status || ''))) {
            throw new ValidationError(`Payment is not captured (status: ${payment?.status || 'unknown'})`);
        }
        // Reject a payment belonging to a different Razorpay order.
        if (payment?.order_id && String(payment.order_id) !== orderId) {
            throw new ValidationError('Payment does not belong to this order');
        }

        // Only a payment this rider made for a cash deposit (not, say, their
        // own wallet top-up posted again as a deposit).
        try {
            await assertRazorpayOrderFor(orderId, {
                purpose: 'rider_cash_deposit', ownerId: partnerId, receiptPrefix: `cash_deposit_${partnerId.slice(-8)}_`,
            });
        } catch (err) {
            logger.warn(`Cash deposit refused for partner ${partnerId}: ${err?.message || err}`);
            throw new ValidationError('Payment verification failed');
        }

        settledAmount = Math.round((capturedPaise / 100) * 100) / 100;
        if (Math.abs(settledAmount - amount) > 0.01) {
            logger.warn(
                `Cash deposit amount mismatch for partner ${partnerId}: client claimed ${amount}, Razorpay captured ${settledAmount}. Using the captured amount.`,
            );
        }
    }

    return saveCompletedDeposit(partnerId, {
        orderId, paymentId, settledAmount, gateway: 'razorpay',
        paymentMethod: isRazorpayConfigured() ? 'razorpay' : 'cash',
    });
};

/**
 * A rider's Cashfree deposit: settled on what Cashfree says this rider paid
 * for a cash deposit, never on the app's figure. Exported for the webhook.
 */
export const verifyCashfreeCashDeposit = async (partnerId, cfOrderId) => {
    if (!cfOrderId) throw new ValidationError('cashfreeOrderId is required');
    const existing = await prisma.foodDeliveryCashDeposit.findFirst({ where: { razorpayOrderId: cfOrderId } });
    if (existing && existing.deliveryPartnerId !== partnerId) {
        throw new ValidationError('This payment was already used for another deposit');
    }
    if (existing?.status === 'Completed') {
        return { deposit: existing, wallet: await getDeliveryPartnerWalletEnhanced(partnerId) };
    }
    if (!isCashfreeConfigured()) {
        throw new ValidationError('Online cash deposit is not available right now. Please deposit at the office.');
    }
    let state;
    try {
        state = await confirmCashfreePayment(cfOrderId, { purpose: 'rider_cash_deposit', ownerId: partnerId });
    } catch (err) {
        logger.warn(`Cashfree cash deposit refused for partner ${partnerId}: ${err?.message || err}`);
        throw new ValidationError(/not paid/.test(String(err?.message)) ? 'Your payment is not complete yet. Please check again in a minute.' : 'Payment verification failed');
    }
    return saveCompletedDeposit(partnerId, {
        orderId: cfOrderId, paymentId: state.paymentId, settledAmount: state.paidPaise / 100,
        gateway: 'cashfree', paymentMethod: 'razorpay',
    });
};

async function saveCompletedDeposit(partnerId, { orderId, paymentId, settledAmount, gateway, paymentMethod }) {
    const findExisting = (db = prisma) => db.foodDeliveryCashDeposit.findFirst({
        where: { OR: [{ razorpayPaymentId: paymentId }, { razorpayOrderId: orderId }] },
    });
    const wallet = await getDeliveryPartnerWalletEnhanced(partnerId);
    if (settledAmount > wallet.cashInHand) {
        throw new ValidationError('Deposit amount cannot exceed cash in hand');
    }

    // settledAmount on BOTH paths. The update branch used to write the client-supplied
    // `amount`, which is exactly the value the check above exists to distrust — so a
    // deposit that reached this branch could still clear more cash than was paid.
    const depositData = {
        amount: settledAmount,
        paymentMethod,
        gateway,
        status: 'Completed',
        razorpayOrderId: orderId,
        razorpayPaymentId: paymentId,
    };

    // Under a lock on the payment, and checked again inside it: two verify
    // calls at once (a retry, a double tap) used to both create a Completed
    // deposit and clear the cash twice.
    const deposit = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cash_deposit:${paymentId}`}))`;
        const again = await findExisting(tx);
        if (again && again.deliveryPartnerId !== partnerId) {
            throw new ValidationError('This payment was already used for another deposit');
        }
        if (again?.status === 'Completed') return again;
        return again
            ? tx.foodDeliveryCashDeposit.update({ where: { id: again.id }, data: depositData })
            : tx.foodDeliveryCashDeposit.create({ data: { deliveryPartnerId: partnerId, ...depositData } });
    });

    return { deposit, wallet: await getDeliveryPartnerWalletEnhanced(partnerId) };
}
