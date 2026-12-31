import { validateConfig } from '../src/config/validateEnv.js';
import { connectDB, disconnectDB } from '../src/config/prisma.js';
import { connectRedis, closeRedis } from '../src/config/redis.js';
import { config } from '../src/config/env.js';
import { expireExpiredOffers } from '../src/modules/food/admin/services/admin.service.js';
import { syncExpiredFssaiNotifications, syncExpiringFssaiWarnings } from '../src/modules/food/restaurant/services/fssaiExpiry.service.js';
import { runBillingCatchUp } from '../src/modules/food/restaurant/services/subscriptionBilling.service.js';
import { expireStalledOrders } from '../src/modules/food/orders/services/order-expiry.service.js';
import { logger } from '../src/utils/logger.js';

let expireOffersInterval = null;
let fssaiExpiryInterval = null;
let subscriptionBillingInterval = null;
let orderWatchdogInterval = null;
let incentiveSweepInterval = null;
let payoutStatementInterval = null;
let funnelCleanupInterval = null;
let autoOfflineInterval = null;

const shutdown = async (signal) => {
    logger.info(`${signal} received, stopping scheduled jobs`);
    if (expireOffersInterval) clearInterval(expireOffersInterval);
    if (fssaiExpiryInterval) clearInterval(fssaiExpiryInterval);
    if (subscriptionBillingInterval) clearInterval(subscriptionBillingInterval);
    if (orderWatchdogInterval) clearInterval(orderWatchdogInterval);
    if (incentiveSweepInterval) clearInterval(incentiveSweepInterval);
    if (payoutStatementInterval) clearInterval(payoutStatementInterval);
    if (funnelCleanupInterval) clearInterval(funnelCleanupInterval);
    if (autoOfflineInterval) clearInterval(autoOfflineInterval);

    try {
        await disconnectDB();
        await closeRedis();
        logger.info('Scheduled jobs stopped cleanly');
        process.exit(0);
    } catch (err) {
        logger.error(`Scheduled jobs shutdown error: ${err.message}`);
        process.exit(1);
    }
};

const start = async () => {
    try {
        await validateConfig();
        await connectDB();
        if (config.redisEnabled) {
            await connectRedis();
        }
        // The watchdog and expiry change orders; without this nobody was told live.
        const { initSocketEmitter } = await import('../src/config/socket.js');
        await initSocketEmitter();

        // Both halves of the order watchdog. This used to be a single call here
        // and nowhere else, so it ran once when the scheduler booted and never
        // again -- an order that stalled an hour later stayed stalled.
        const runOrderWatchdog = async () => {
            try {
                const { recoverStuckOrders } = await import('../src/modules/food/orders/services/order.service.js');
                await recoverStuckOrders();
            } catch (err) {
                logger.error(`Scheduled jobs watchdog error: ${err.message}`);
            }
            try {
                // Online orders nobody finished paying for: each is checked with
                // Razorpay first, and only removed if it was never paid. This
                // used to run only when someone opened their order list.
                const { expireStalePendingPaymentOrders } = await import('../src/modules/food/orders/services/order.service.js');
                await expireStalePendingPaymentOrders({ force: true });
            } catch (err) {
                logger.error(`Pending payment cleanup error: ${err.message}`);
            }
            try {
                // Orders the restaurant never accepted, in case the per-order job was lost.
                const { expireUnacceptedOrdersSweep } = await import('../src/modules/food/orders/services/order.service.js');
                await expireUnacceptedOrdersSweep();
            } catch (err) {
                logger.error(`Unaccepted order sweep error: ${err.message}`);
            }
            try {
                // Anything the hunt above could not rescue is eventually closed
                // out rather than left open for days.
                const { expired, failed } = await expireStalledOrders();
                if (expired || failed) {
                    logger.warn(`Order expiry: ${expired} cancelled, ${failed} failed`);
                }
            } catch (err) {
                logger.error(`Order expiry error: ${err.message}`);
            }
            // These three ran only inside the API server, whose background jobs
            // are off on this deployment, so they never ran at all.
            try {
                // Refunds left pending: a webhook that never came, a gateway call that timed out.
                const { reconcilePendingRefunds } = await import('../src/modules/food/orders/services/order-refund.service.js');
                await reconcilePendingRefunds();
            } catch (err) {
                logger.error(`Refund sweep error: ${err.message}`);
            }
            try {
                // Manual dispatch: remind admins of orders still waiting for a rider.
                const { remindStaleManualQueue } = await import('../src/modules/food/orders/services/manualDispatch.service.js');
                await remindStaleManualQueue();
            } catch (err) {
                logger.error(`Manual dispatch reminder error: ${err.message}`);
            }
            try {
                // Trips picked up hours ago that nobody marked delivered.
                const { autoDeliverStaleOrders } = await import('../src/modules/food/orders/services/order.service.js');
                await autoDeliverStaleOrders();
            } catch (err) {
                logger.error(`Auto-deliver sweep error: ${err.message}`);
            }
            try {
                // One-time "sorry, your order is delayed" for orders more than
                // 10 minutes past the time they were promised.
                const { flagDelayedOrders } = await import('../src/modules/food/orders/services/orderDelay.service.js');
                await flagDelayedOrders();
            } catch (err) {
                logger.error(`Delay watchdog error: ${err.message}`);
            }
        };

        const runExpire = async () => {
            try {
                await expireExpiredOffers();
            } catch (err) {
                logger.error(`Expire offers error: ${err.message}`);
            }
        };

        const runFssaiExpirySync = async () => {
            try {
                await syncExpiredFssaiNotifications();
                // 30 days ahead: warn the owner and admins once per licence.
                await syncExpiringFssaiWarnings();
            } catch (err) {
                logger.error(`FSSAI expiry sync error: ${err.message}`);
            }
        };

        const runSubscriptionBilling = async () => {
            try {
                // Idempotent: bills only closed, not-yet-invoiced calendar months.
                await runBillingCatchUp();
            } catch (err) {
                logger.error(`Monthly subscription billing error: ${err.message}`);
            }
        };

        // Incentives reached without a delivery to trigger the check (online-hours
        // targets), and auto-credit for those that pay themselves. Rejected
        // targets stay rejected, as after a delivery.
        const runIncentiveSweep = async () => {
            try {
                const { checkEarningAddonCompletions } = await import('../src/modules/food/admin/services/adminEarningAddon.service.js');
                const { completionsFound, autoCredited } = await checkEarningAddonCompletions('all', false, { afterDelivery: true });
                if (completionsFound) logger.info(`Incentive sweep: ${completionsFound} granted, ${autoCredited} auto-credited`);
            } catch (err) {
                logger.error(`Incentive sweep error: ${err.message}`);
            }
        };

        // Drafts of last week's payout statements, kept current until approved.
        const runPayoutStatements = async () => {
            try {
                const { generateWeeklyStatements } = await import('../src/modules/food/admin/services/payoutStatement.service.js');
                await generateWeeklyStatements({ entityType: 'all' });
            } catch (err) {
                logger.error(`Payout statement generation error: ${err.message}`);
            }
        };

        // Funnel events are kept 180 days (Customer Funnel report).
        const runFunnelCleanup = async () => {
            try {
                const { cleanupOldFunnelEvents } = await import('../src/modules/food/funnel/funnelEvents.service.js');
                const removed = await cleanupOldFunnelEvents();
                if (removed) logger.info(`Funnel cleanup: ${removed} events older than 180 days removed`);
            } catch (err) {
                logger.error(`Funnel cleanup error: ${err.message}`);
            }
            try {
                const { cleanupOldDutyPhotos } = await import('../src/modules/food/delivery/services/riderDutyPhoto.service.js');
                const removed = await cleanupOldDutyPhotos();
                if (removed) logger.info(`Rider photo cleanup: ${removed} removed`);
            } catch (err) {
                logger.error(`Rider photo cleanup error: ${err.message}`);
            }
            try {
                const { cleanupOldRoutes } = await import('../src/modules/food/delivery/services/riderRoute.service.js');
                const removed = await cleanupOldRoutes();
                if (removed) logger.info(`Rider route cleanup: ${removed} points removed`);
            } catch (err) {
                logger.error(`Rider route cleanup error: ${err.message}`);
            }
        };

        // The night's automatic offline, to the minute.
        const runAutoOffline = async () => {
            try {
                const { autoOfflineRiders } = await import('../src/modules/food/delivery/services/riderAutoOffline.service.js');
                await autoOfflineRiders();
            } catch (err) {
                logger.error(`Auto offline error: ${err.message}`);
            }
        };

        await runExpire();
        await runFssaiExpirySync();
        await runSubscriptionBilling();
        await runOrderWatchdog();

        expireOffersInterval = setInterval(runExpire, 5 * 60 * 1000);
        fssaiExpiryInterval = setInterval(runFssaiExpirySync, 60 * 60 * 1000);
        subscriptionBillingInterval = setInterval(runSubscriptionBilling, 6 * 60 * 60 * 1000);
        orderWatchdogInterval = setInterval(runOrderWatchdog, 5 * 60 * 1000);
        incentiveSweepInterval = setInterval(runIncentiveSweep, 60 * 60 * 1000);
        payoutStatementInterval = setInterval(runPayoutStatements, 6 * 60 * 60 * 1000);
        void runPayoutStatements();
        autoOfflineInterval = setInterval(runAutoOffline, 60 * 1000);
        funnelCleanupInterval = setInterval(runFunnelCleanup, 24 * 60 * 60 * 1000);
        void runFunnelCleanup();

        logger.info('Scheduled jobs runner started');
    } catch (err) {
        logger.error(`Failed to start scheduled jobs runner: ${err.message}`);
        process.exit(1);
    }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

await start();
