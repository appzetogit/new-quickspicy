import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { ValidationError, NotFoundError } from '../../../../core/auth/errors.js';
import { logger } from '../../../../utils/logger.js';
import { istDateKey } from '../../../../utils/timezone.js';
import { notifyOwnerSafely } from '../../../../core/notifications/firebase.service.js';
import {
    EARNED_ORDER,
    RESTAURANT_SHARE,
    ORDERS_JOINED,
    shareOverCountByRestaurant,
} from '../../shared/restaurantPayout.sql.js';
import { getRestaurantSubscriptionSettings } from '../../admin/services/adminSettings.service.js';
import { FEATURE_KEYS, isFeatureEnabled } from '../../admin/services/featureSettings.service.js';
import { buildPlanCatalog, resolveEligiblePlanByGmv, GST_RATE } from './subscriptionPlan.service.js';

/**
 * Postpaid subscription billing.
 *
 * A restaurant is billed in arrears: once a calendar month closes, its GMV for
 * that month decides which plan it lands on, and the plan price becomes an
 * invoice. The outstanding total on its open invoices is the amount locked
 * against its wallet, so a restaurant cannot withdraw money it owes.
 *
 * Every amount here is a Decimal column, which reaches JavaScript as a string,
 * so it is converted at the point of reading rather than trusted in arithmetic.
 */

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

const MONTH_LABELS = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

// ---------- Billing month helpers ----------

/** The India calendar month a moment falls in, whatever the server's timezone. */
export function formatBillingMonth(date) {
    return istDateKey(date instanceof Date ? date : new Date(date)).slice(0, 7);
}

const monthKey = (year, month) => {
    // `month` may run past 12 or below 1; normalise it into the year.
    const d = new Date(Date.UTC(year, month - 1, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

export function parseBillingMonth(billingMonth) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(billingMonth || '').trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) return null;
    return { year, month };
}

export function billingMonthLabel(billingMonth) {
    if (billingMonth === 'legacy') return 'Pre-migration balance';
    const parsed = parseBillingMonth(billingMonth);
    if (!parsed) return String(billingMonth || '');
    return `${MONTH_LABELS[parsed.month - 1]} ${parsed.year}`;
}

/** Calendar-month window in India time: 1st 00:00:00.000 IST → last day 23:59:59.999 IST. */
export function getMonthWindow(billingMonth) {
    const parsed = parseBillingMonth(billingMonth);
    if (!parsed) throw new ValidationError(`Invalid billing month: ${billingMonth}`);
    const start = new Date(`${monthKey(parsed.year, parsed.month)}-01T00:00:00.000+05:30`);
    const end = new Date(new Date(`${monthKey(parsed.year, parsed.month + 1)}-01T00:00:00.000+05:30`).getTime() - 1);
    return { start, end };
}

export function previousBillingMonth(now = new Date()) {
    const { year, month } = parseBillingMonth(formatBillingMonth(now));
    return monthKey(year, month - 1);
}

function nextBillingMonth(billingMonth) {
    const parsed = parseBillingMonth(billingMonth);
    return monthKey(parsed.year, parsed.month + 1);
}

/** billingMonth string comparison works lexicographically for 'YYYY-MM'. */
function isMonthBeforeOrEqual(a, b) {
    return String(a) <= String(b);
}

// ---------- GMV ----------

/**
 * Monthly GMV = sum of restaurant net share (payout) for earned orders in the window.
 * Uses the same per-order formula as Hub Finance / wallet balance.
 */
export async function computeMonthlyGmv(restaurantId, start, end) {
    if (!isId(restaurantId)) return { gmv: 0, orderCount: 0 };
    const rid = String(restaurantId);

    // Summed by the database. This used to read the month's orders and their
    // transactions into Node, so a busy restaurant's invoice run — and every
    // admin analytics page, which calls this — grew with its order volume.
    const [rows, overCount] = await Promise.all([
        prisma.$queryRaw`
            SELECT COUNT(*)::int                         AS "orderCount",
                   COALESCE(SUM(${RESTAURANT_SHARE}), 0) AS "gmv"
            ${ORDERS_JOINED}
            WHERE o."restaurantId" = ${rid}
              AND o."orderStatus" <> 'pending_payment'
              AND o."createdAt" >= ${start}
              AND o."createdAt" <= ${end}
              AND ${EARNED_ORDER}
        `,
        shareOverCountByRestaurant(
            {
                restaurantId: rid,
                orderStatus: { not: 'pending_payment' },
                createdAt: { gte: start, lte: end },
            },
            new Map(),
        ),
    ]);

    const row = rows[0] || {};
    const gmv = Number(row.gmv || 0) - Number(overCount.get(rid) || 0);

    return {
        gmv: round2(Math.max(0, gmv)),
        orderCount: row.orderCount || 0,
    };
}

// ---------- Notifications ----------

async function notifyRestaurantBilling(restaurantId, title, message, data = {}) {
    try {
        await prisma.foodNotification.create({
            data: {
                ownerType: 'RESTAURANT',
                ownerId: restaurantId,
                title,
                message,
                category: 'billing',
                source: 'SUBSCRIPTION_BILLING',
            },
        });
        await notifyOwnerSafely(
            { ownerType: 'RESTAURANT', ownerId: restaurantId },
            { title, body: message, data: { type: 'subscription_billing', restaurantId, ...data } },
        );
    } catch (err) {
        logger.warn(`Subscription billing notification failed for ${restaurantId}: ${err?.message || err}`);
    }
}

// ---------- Invoice generation ----------

/**
 * Generates the postpaid invoice for one restaurant for a closed billing month.
 * Skips zero-GMV months and months already invoiced.
 */
export async function generateInvoiceForRestaurant(restaurant, billingMonth, settings, generatedBy = 'system') {
    const restaurantId = restaurant?.id;
    if (!restaurantId) return { status: 'skipped', reason: 'missing_restaurant' };

    const existing = await prisma.foodSubscriptionInvoice.findUnique({
        where: { restaurantId_billingMonth: { restaurantId, billingMonth } },
        select: { id: true },
    });
    if (existing) return { status: 'skipped', reason: 'already_invoiced' };

    const { start, end } = getMonthWindow(billingMonth);
    const { gmv, orderCount } = await computeMonthlyGmv(restaurantId, start, end);
    if (gmv <= 0) return { status: 'skipped', reason: 'zero_gmv' };

    const catalog = buildPlanCatalog(settings);
    const planName = resolveEligiblePlanByGmv(gmv, catalog);
    const planEntry = catalog.plans.find((plan) => plan.id === planName) || catalog.plans[0];
    const planAmount = Math.max(0, Number(planEntry?.basePrice) || 0);
    const gstAmount = Math.round(planAmount * GST_RATE);
    const totalAmount = planAmount + gstAmount;

    let invoice;
    try {
        // The invoice and its opening ledger row land together: an invoice with
        // no audit trail would be unexplainable to the restaurant it bills.
        invoice = await prisma.$transaction(async (tx) => {
            const created = await tx.foodSubscriptionInvoice.create({
                data: {
                    restaurantId,
                    billingMonth,
                    periodStart: start,
                    periodEnd: end,
                    gmv,
                    orderCount,
                    planName,
                    planAmount,
                    gstAmount,
                    totalAmount,
                    outstandingAmount: totalAmount,
                    status: 'pending',
                    settingsSnapshot: {
                        starterMinGmv: catalog.starterMinGmv,
                        starterMaxGmv: catalog.starterMaxGmv,
                        growthMinGmv: catalog.growthMinGmv,
                        growthMaxGmv: catalog.growthMaxGmv,
                        premiumMinGmv: catalog.premiumMinGmv,
                        plans: catalog.plans,
                        gstRate: GST_RATE,
                    },
                    generatedBy,
                },
            });

            await tx.foodSubscriptionTransaction.create({
                data: {
                    restaurantId,
                    invoiceId: created.id,
                    billingMonth,
                    type: 'invoice_generated',
                    amount: totalAmount,
                    outstandingAfter: totalAmount,
                    invoiceStatusAfter: 'pending',
                    processedByRole: 'SYSTEM',
                    remarks: `Monthly invoice for ${billingMonthLabel(billingMonth)} — GMV ₹${gmv}, ${planEntry?.label || planName} plan`,
                    metadata: { gmv, orderCount, planAmount, gstAmount },
                },
            });

            return created;
        });
    } catch (err) {
        // Two runs racing for the same month: the unique index is the backstop.
        if (err?.code === 'P2002') return { status: 'skipped', reason: 'already_invoiced' };
        throw err;
    }

    await notifyRestaurantBilling(
        restaurantId,
        'Subscription Invoice Generated 💳',
        `Your ${billingMonthLabel(billingMonth)} subscription invoice is ready: ${planEntry?.label || planName} plan ₹${totalAmount} (incl. GST) based on monthly GMV of ₹${gmv}. The amount is due and locked against your wallet balance.`,
        { billingMonth, invoiceId: invoice.id, amount: String(totalAmount) },
    );

    return { status: 'invoiced', invoice };
}

/**
 * Runs (or re-runs) billing for one closed calendar month across all approved restaurants.
 * Idempotent: already-invoiced restaurants are skipped.
 */
export async function runMonthlyBilling(billingMonth, { generatedBy = 'system' } = {}) {
    if (!parseBillingMonth(billingMonth)) {
        throw new ValidationError(`Invalid billing month: ${billingMonth}`);
    }
    if (!isMonthBeforeOrEqual(billingMonth, previousBillingMonth())) {
        throw new ValidationError('Cannot bill the current or a future month — the month must be closed first');
    }

    const run = await prisma.foodSubscriptionBillingRun.upsert({
        where: { billingMonth },
        create: { billingMonth, status: 'pending', startedAt: new Date() },
        update: { status: 'pending', startedAt: new Date() },
    });

    const settings = (await getRestaurantSubscriptionSettings()) || {};
    // Only restaurants actually on the monthly plan. A restaurant on either
    // commission mode already pays per order; invoicing it as well charged it
    // twice for the same month.
    const restaurants = await prisma.foodRestaurant.findMany({
        where: { status: 'approved', billingMode: 'subscription' },
        select: { id: true, restaurantName: true },
    });

    let invoicedCount = 0;
    let skippedZeroGmvCount = 0;
    let errorCount = 0;
    const errors = [];

    for (const restaurant of restaurants) {
        try {
            const result = await generateInvoiceForRestaurant(restaurant, billingMonth, settings, generatedBy);
            if (result.status === 'invoiced') invoicedCount += 1;
            else if (result.reason === 'zero_gmv') skippedZeroGmvCount += 1;
        } catch (err) {
            // One restaurant's bad data must not stop the other thousand.
            errorCount += 1;
            errors.push(`${restaurant.id}: ${err?.message || err}`);
            logger.error(`Monthly billing failed for restaurant ${restaurant.id} (${billingMonth}): ${err?.message || err}`);
        }
    }

    await prisma.foodSubscriptionBillingRun.update({
        where: { id: run.id },
        data: {
            status: errorCount > 0 ? 'failed' : 'completed',
            invoicedCount,
            skippedZeroGmvCount,
            errorCount,
            errors: errors.slice(0, 50),
            finishedAt: new Date(),
        },
    });

    logger.info(
        `[SUBSCRIPTION BILLING] ${billingMonth}: invoiced=${invoicedCount}, zeroGmvSkipped=${skippedZeroGmvCount}, errors=${errorCount}`,
    );
    return { billingMonth, invoicedCount, skippedZeroGmvCount, errorCount };
}

/**
 * Job entry point. Bills every unbilled month up to and including the previous
 * calendar month — BullMQ repeatable jobs do not backfill runs missed while
 * the worker was down, so this catches up on restart.
 */
export async function runBillingCatchUp() {
    const enabled = await isFeatureEnabled(FEATURE_KEYS.RESTAURANT_SUBSCRIPTION, true);
    if (!enabled) {
        logger.info('[SUBSCRIPTION BILLING] Feature disabled — skipping billing run');
        return { skipped: true, reason: 'feature_disabled' };
    }

    const targetMonth = previousBillingMonth();
    const lastCompleted = await prisma.foodSubscriptionBillingRun.findFirst({
        where: { status: 'completed' },
        orderBy: { billingMonth: 'desc' },
    });

    // Start from the month after the last completed run; first-ever run bills only the previous month.
    let month = lastCompleted ? nextBillingMonth(lastCompleted.billingMonth) : targetMonth;
    if (!isMonthBeforeOrEqual(month, targetMonth)) month = targetMonth;

    const results = [];
    while (isMonthBeforeOrEqual(month, targetMonth)) {
        results.push(await runMonthlyBilling(month));
        month = nextBillingMonth(month);
    }
    return { skipped: false, results };
}

// ---------- Outstanding / locking ----------

/** Invoices that still owe something — what locks a restaurant's wallet. */
export const OPEN_INVOICE_STATUSES = ['pending', 'partially_settled'];

/**
 * Total outstanding subscription due = wallet locked amount, plus per-invoice breakdown.
 */
export async function getOutstandingSummary(restaurantId) {
    if (!isId(restaurantId)) return { lockedAmount: 0, openInvoices: [], monthsLabel: '' };

    const rows = await prisma.foodSubscriptionInvoice.findMany({
        where: {
            restaurantId: String(restaurantId),
            status: { in: OPEN_INVOICE_STATUSES },
            outstandingAmount: { gt: 0 },
        },
        orderBy: { billingMonth: 'asc' },
        select: {
            id: true, billingMonth: true, planName: true, totalAmount: true,
            outstandingAmount: true, status: true, isLegacyCarryForward: true,
        },
    });

    const openInvoices = rows.map((inv) => ({
        ...inv,
        _id: inv.id,
        totalAmount: Number(inv.totalAmount),
        outstandingAmount: Number(inv.outstandingAmount),
    }));

    return {
        lockedAmount: round2(openInvoices.reduce((sum, inv) => sum + inv.outstandingAmount, 0)),
        openInvoices,
        monthsLabel: openInvoices.map((inv) => billingMonthLabel(inv.billingMonth)).join(', '),
    };
}

// ---------- Settlement primitives ----------

function resolveInvoiceStatus(invoice) {
    if (Number(invoice.outstandingAmount) <= 0) {
        return Number(invoice.waivedAmount) > 0 && Number(invoice.paidAmount) <= 0 ? 'waived' : 'settled';
    }
    return Number(invoice.paidAmount) > 0 || Number(invoice.waivedAmount) > 0 ? 'partially_settled' : 'pending';
}

/** Numbers, not Decimal strings, for everything that leaves this module. */
const serializeInvoice = (inv) => ({
    ...inv,
    _id: inv.id,
    gmv: Number(inv.gmv),
    planAmount: Number(inv.planAmount),
    gstAmount: Number(inv.gstAmount),
    totalAmount: Number(inv.totalAmount),
    paidAmount: Number(inv.paidAmount),
    waivedAmount: Number(inv.waivedAmount),
    adjustmentAmount: Number(inv.adjustmentAmount),
    outstandingAmount: Number(inv.outstandingAmount),
});

/**
 * Move money against an invoice and record why.
 *
 * The outstanding check lives in the `where`, not in a prior read, so two
 * admins settling the same invoice at once cannot both succeed — the loser
 * matches no rows. Everything happens in one transaction: an invoice whose
 * balance moved without a matching ledger row would be unauditable.
 */
async function settleInvoice(invoiceId, {
    type,
    /** Column that records what kind of money this was, and by how much. */
    amountField,
    amountDelta,
    /** Signed change to what is still owed. */
    outstandingDelta,
    /** The invoice must still owe at least this much for the move to apply. */
    minOutstanding,
    /** What the ledger row records — signed, so a reduction reads as negative. */
    ledgerAmount,
    admin,
    remarks,
    metadata = {},
    /** Online payments: the gateway order id, settled at most once (checked under a lock). */
    onceForGatewayOrder = null,
}) {
    if (!isId(invoiceId)) throw new NotFoundError('Subscription invoice not found');

    return prisma.$transaction(async (tx) => {
        if (onceForGatewayOrder) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sub_pay:${onceForGatewayOrder}`}))`;
            const done = await tx.foodSubscriptionTransaction.findFirst({
                where: { type, metadata: { path: ['cashfreeOrderId'], equals: String(onceForGatewayOrder) } },
                select: { id: true },
            });
            if (done) throw new AlreadySettledError();
        }
        const { count } = await tx.foodSubscriptionInvoice.updateMany({
            where: { id: String(invoiceId), outstandingAmount: { gte: minOutstanding } },
            data: {
                [amountField]: { increment: amountDelta },
                outstandingAmount: { increment: outstandingDelta },
            },
        });
        if (!count) throw new ValidationError('Invoice was settled concurrently — refresh and retry');

        const moved = await tx.foodSubscriptionInvoice.findUnique({ where: { id: String(invoiceId) } });
        const status = resolveInvoiceStatus(moved);
        const invoice = await tx.foodSubscriptionInvoice.update({
            where: { id: moved.id },
            data: { status },
        });

        const transaction = await tx.foodSubscriptionTransaction.create({
            data: {
                restaurantId: invoice.restaurantId,
                invoiceId: invoice.id,
                billingMonth: invoice.billingMonth,
                type,
                amount: ledgerAmount,
                outstandingAfter: invoice.outstandingAmount,
                invoiceStatusAfter: status,
                ...(admin
                    ? {
                        processedByRole: 'ADMIN',
                        processedById: isId(admin.id ?? admin._id) ? String(admin.id ?? admin._id) : null,
                        processedByName: admin.name || '',
                    }
                    : { processedByRole: 'SYSTEM' }),
                remarks: remarks || '',
                metadata,
            },
        });

        return { invoice: serializeInvoice(invoice), transaction };
    });
}

const loadInvoice = async (invoiceId) => {
    if (!isId(invoiceId)) throw new NotFoundError('Subscription invoice not found');
    const invoice = await prisma.foodSubscriptionInvoice.findUnique({ where: { id: String(invoiceId) } });
    if (!invoice) throw new NotFoundError('Subscription invoice not found');
    return serializeInvoice(invoice);
};

/**
 * Admin deducts (part of) the due directly from the restaurant wallet.
 * `maxDeductible` — the restaurant's current available wallet balance, computed
 * by the caller from the finance service so the number matches what the
 * restaurant sees. The deduction itself is recorded as a wallet_deduction
 * transaction, which the finance service subtracts from the balance.
 */
export async function applyWalletDeduction(invoiceId, amount, admin, remarks, { maxDeductible = null } = {}) {
    const invoice = await loadInvoice(invoiceId);
    const deductAmount = round2(Number(amount));

    if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
        throw new ValidationError('Deduction amount must be greater than zero');
    }
    if (deductAmount > invoice.outstandingAmount) {
        throw new ValidationError(
            `Deduction ₹${deductAmount} exceeds outstanding due of ₹${invoice.outstandingAmount}`,
        );
    }
    if (maxDeductible != null && deductAmount > round2(maxDeductible)) {
        throw new ValidationError(
            `Deduction ₹${deductAmount} exceeds the restaurant's wallet balance of ₹${round2(maxDeductible)}`,
        );
    }

    const result = await settleInvoice(invoiceId, {
        type: 'wallet_deduction',
        amountField: 'paidAmount',
        amountDelta: deductAmount,
        outstandingDelta: -deductAmount,
        minOutstanding: deductAmount,
        ledgerAmount: deductAmount,
        admin,
        remarks,
        metadata: { method: 'wallet' },
    });

    await notifyRestaurantBilling(
        result.invoice.restaurantId,
        'Subscription Due Deducted',
        `₹${deductAmount} was deducted from your wallet towards the ${billingMonthLabel(result.invoice.billingMonth)} subscription due. Remaining due: ₹${result.invoice.outstandingAmount}.${remarks ? ` Note: ${remarks}` : ''}`,
        { billingMonth: result.invoice.billingMonth, amount: String(deductAmount) },
    );

    return result;
}

/**
 * Admin marks (part of) the due as paid outside the platform (cash/bank transfer).
 */
export async function applyManualPayment(invoiceId, amount, admin, remarks) {
    const invoice = await loadInvoice(invoiceId);
    const payAmount = round2(amount != null ? Number(amount) : invoice.outstandingAmount);

    if (!Number.isFinite(payAmount) || payAmount <= 0) {
        throw new ValidationError('Payment amount must be greater than zero');
    }
    if (payAmount > invoice.outstandingAmount) {
        throw new ValidationError(`Payment ₹${payAmount} exceeds outstanding due of ₹${invoice.outstandingAmount}`);
    }
    if (!String(remarks || '').trim()) {
        throw new ValidationError('Remarks are required when marking a due as paid manually');
    }

    const result = await settleInvoice(invoiceId, {
        type: 'manual_payment',
        amountField: 'paidAmount',
        amountDelta: payAmount,
        outstandingDelta: -payAmount,
        minOutstanding: payAmount,
        ledgerAmount: payAmount,
        admin,
        remarks,
        metadata: { method: 'manual' },
    });

    await notifyRestaurantBilling(
        result.invoice.restaurantId,
        'Subscription Payment Recorded',
        `₹${payAmount} was recorded against your ${billingMonthLabel(result.invoice.billingMonth)} subscription due. Remaining due: ₹${result.invoice.outstandingAmount}.`,
        { billingMonth: result.invoice.billingMonth, amount: String(payAmount) },
    );

    return result;
}

export class AlreadySettledError extends Error {
    constructor() {
        super('This payment was already applied');
        this.name = 'AlreadySettledError';
    }
}

/**
 * The restaurant paid (part of) the due online. `amount` is what the gateway
 * says was paid, already capped at the outstanding due by the caller; the
 * gateway order id makes a repeat (webhook and app together) a no-op.
 */
export async function applyOnlinePayment(invoiceId, amount, { cashfreeOrderId, cashfreePaymentId = '', paidAmount = null }) {
    const payAmount = round2(amount);
    if (!(payAmount > 0)) throw new ValidationError('Payment amount must be greater than zero');
    const result = await settleInvoice(invoiceId, {
        type: 'online_payment',
        amountField: 'paidAmount',
        amountDelta: payAmount,
        outstandingDelta: -payAmount,
        minOutstanding: payAmount,
        ledgerAmount: payAmount,
        admin: null,
        remarks: 'Paid online by the restaurant (Cashfree)',
        metadata: { method: 'cashfree', cashfreeOrderId: String(cashfreeOrderId), cashfreePaymentId: String(cashfreePaymentId || ''), paidAmount },
        onceForGatewayOrder: String(cashfreeOrderId),
    });

    await notifyRestaurantBilling(
        result.invoice.restaurantId,
        'Subscription Payment Received',
        `₹${payAmount} received for your ${billingMonthLabel(result.invoice.billingMonth)} subscription. Remaining due: ₹${result.invoice.outstandingAmount}.`,
        { billingMonth: result.invoice.billingMonth, amount: String(payAmount) },
    );
    return result;
}

/**
 * Admin waives the full remaining due. Wallet lock releases immediately
 * (locking is computed from outstanding amounts).
 */
export async function applyWaiver(invoiceId, admin, remarks) {
    const invoice = await loadInvoice(invoiceId);

    if (!String(remarks || '').trim()) {
        throw new ValidationError('Remarks are required when waiving a subscription due');
    }
    const waiveAmount = round2(invoice.outstandingAmount);
    if (waiveAmount <= 0) throw new ValidationError('Invoice has no outstanding amount to waive');

    const result = await settleInvoice(invoiceId, {
        type: 'waiver',
        amountField: 'waivedAmount',
        amountDelta: waiveAmount,
        outstandingDelta: -waiveAmount,
        minOutstanding: waiveAmount,
        ledgerAmount: waiveAmount,
        admin,
        remarks,
    });

    await notifyRestaurantBilling(
        result.invoice.restaurantId,
        'Subscription Due Waived 🎉',
        `Your ${billingMonthLabel(result.invoice.billingMonth)} subscription due of ₹${waiveAmount} has been waived. The locked wallet amount has been released.${remarks ? ` Note: ${remarks}` : ''}`,
        { billingMonth: result.invoice.billingMonth, amount: String(waiveAmount) },
    );

    return result;
}

/**
 * Admin manual adjustment: positive increases the outstanding due,
 * negative reduces it (floored at zero).
 */
export async function applyAdjustment(invoiceId, signedAmount, admin, remarks) {
    const invoice = await loadInvoice(invoiceId);
    const adjustment = round2(Number(signedAmount));

    if (!Number.isFinite(adjustment) || adjustment === 0) {
        throw new ValidationError('Adjustment amount must be a non-zero number');
    }
    if (!String(remarks || '').trim()) {
        throw new ValidationError('Remarks are required for manual adjustments');
    }

    // A reduction can never take the due below zero.
    const effective = adjustment < 0 ? Math.max(adjustment, -invoice.outstandingAmount) : adjustment;

    const result = await settleInvoice(invoiceId, {
        type: 'adjustment',
        amountField: 'adjustmentAmount',
        // Signed throughout: a negative adjustment reduces the due, and the
        // ledger has to say so rather than record its magnitude.
        amountDelta: effective,
        outstandingDelta: effective,
        minOutstanding: effective < 0 ? -effective : 0,
        ledgerAmount: effective,
        admin,
        remarks,
        metadata: { requestedAmount: adjustment },
    });

    await notifyRestaurantBilling(
        result.invoice.restaurantId,
        'Subscription Due Adjusted',
        `Your ${billingMonthLabel(result.invoice.billingMonth)} subscription due was adjusted by ₹${effective}. Remaining due: ₹${result.invoice.outstandingAmount}.${remarks ? ` Note: ${remarks}` : ''}`,
        { billingMonth: result.invoice.billingMonth, amount: String(effective) },
    );

    return result;
}
