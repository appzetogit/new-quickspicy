import express from 'express';
import { listLiveOfferBannersController } from '../modules/food/admin/controllers/offerBanner.controller.js';
import { getPublicTipConfigController } from '../modules/food/admin/controllers/tipSurge.controller.js';
import authRoutes from '../core/auth/auth.routes.js';
import deliveryRoutes from '../modules/food/delivery/routes/delivery.routes.js';
import restaurantRoutes from '../modules/food/restaurant/routes/restaurant.routes.js';
import landingRoutes from '../modules/food/landing/routes/landing.routes.js';
import { getPublicDiningCategories, getPublicDiningRestaurants } from '../modules/food/dining/controllers/diningPublic.controller.js';
import uploadRoutes from '../modules/uploads/routes/upload.routes.js';
import restaurantAdminRoutes from '../modules/food/admin/routes/admin.routes.js';
import userRoutes from '../modules/food/user/routes/user.routes.js';
import orderUserRoutes from '../modules/food/orders/routes/order.routes.user.js';
import paymentRoutes from '../core/payments/payment.routes.js';
import fcmRoutes from '../core/notifications/fcm.routes.js';
import notificationRoutes from '../core/notifications/notification.routes.js';
import { authMiddleware } from '../core/auth/auth.middleware.js';
import * as businessSettingsController from '../modules/food/admin/controllers/businessSettings.controller.js';
import * as adminController from '../modules/food/admin/controllers/admin.controller.js';
import { requireRoles } from '../core/roles/role.middleware.js';
import { getQueuesController } from '../controllers/queue.controller.js';
import webhookRoutes from '../core/payments/routes/webhook.routes.js'; // ✅ NEW
import searchRoutes from '../modules/food/search/routes/search.routes.js';
import chatRoutes from '../modules/food/chat/routes/chat.routes.js';
import { requireAdminPermission } from '../core/roles/adminPermission.middleware.js';
import { getCashbackSettingsPublicController } from '../modules/food/user/controllers/cashback.controller.js';
import { config } from '../config/env.js';
import { getRateLimitSummary, funnelEventsRateLimiter } from '../middleware/rateLimit.js';
import { optionalAuth } from '../core/auth/auth.middleware.js';
import { ingestFunnelEventsController } from '../modules/food/funnel/funnel.controller.js';
import { getPublicPlatformSettings } from '../modules/food/admin/controllers/adminFoundations.controller.js';
import { googleMapsKeys } from '../core/config/adminCredentials.js';

const router = express.Router();

router.get('/v1/health', (req, res) => {
    res.status(200).json({ status: 'UP', message: 'Server is healthy' });
});

if (config.nodeEnv !== 'production') {
    router.get('/v1/health/rate-limit', (_req, res) => {
        res.status(200).json({ success: true, data: getRateLimitSummary() });
    });
}

// Food-prefixed auth routes (preferred)
router.use('/v1/food/auth', authRoutes);

// Backward-compatible auth routes (legacy)
router.use('/v1/auth', authRoutes);
router.use('/v1/food/delivery', deliveryRoutes);
router.use('/v1/food/restaurant', restaurantRoutes);
// Landing & hero-banners for Food user app (paths start with /food/hero-banners/...)
router.use('/v1/food', landingRoutes);
router.use('/v1/food/search', searchRoutes);
router.get('/v1/food/dining/categories/public', getPublicDiningCategories);
router.get('/v1/food/dining/restaurants/public', getPublicDiningRestaurants);
// Signed in only. This was open to anyone, so the internet could fill the
// bucket; every caller is a signed-in admin, restaurant or rider screen.
router.use('/v1/uploads', authMiddleware, uploadRoutes);

// Mark business-settings/public as truly public (must be before protected admin block)
// Offer banner artwork for the user, delivery and restaurant apps. Public on
// purpose: it is shown before anyone signs in.
router.get('/v1/food/offer-banners/public', listLiveOfferBannersController);
// The tip amounts the apps may offer. Public: shown at checkout.
router.get('/v1/food/tips/config', getPublicTipConfigController);
router.get('/v1/food/admin/business-settings/public', businessSettingsController.getBusinessSettings);
router.get('/v1/food/admin/power-scanning/public', businessSettingsController.getPowerScanningSettings);
router.get('/v1/food/admin/restaurant-subscription-settings/public', adminController.getRestaurantSubscriptionSettings);
router.get('/v1/food/admin/feature-settings/public', adminController.getFeatureSettings);
// The zone's fees plus the order limits in force (COD limit, max per dish).
router.get('/v1/food/admin/fee-settings/public', adminController.getPublicFeeSettings);
router.get('/v1/food/admin/cashback-settings/public', getCashbackSettingsPublicController);
// Admin settings pages marked public (app & web, login setup, theme, withdraw
// methods, wallet bonus ...), secrets removed. For the apps and the website.
router.get('/v1/food/platform-settings/public', getPublicPlatformSettings);
// The Google Maps key the website and apps load maps with, from admin → 3rd
// Party → Google Maps. Public on purpose: a browser key is in every page that
// shows a map. Empty when not set there (the website then uses its build key).
router.get('/v1/food/maps/config', async (_req, res, next) => {
    try {
        const { browser } = await googleMapsKeys();
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ success: true, data: { googleMapsApiKey: browser } });
    } catch (err) {
        next(err);
    }
});
// Customer funnel events from the apps and the website. Public (works signed
// out with a session id); a customer token, when sent, attaches the user.
router.post('/v1/food/events', funnelEventsRateLimiter, optionalAuth, ingestFunnelEventsController);

router.use('/v1/food/admin', authMiddleware, requireRoles('ADMIN'), restaurantAdminRoutes);
router.use('/v1/food/user', authMiddleware, requireRoles('USER'), userRoutes);
router.use('/v1/food/notifications', authMiddleware, requireRoles('USER', 'RESTAURANT', 'DELIVERY_PARTNER'), notificationRoutes);
/**
 * Support chat is shared by all four parties, so it cannot simply be gated on a
 * permission -- requireAdminPermission answers 401 to anyone who is not an
 * admin, which is most of the people using it.
 *
 * The gate only applies to the desk side. Without it a sub-admin with no
 * customer permissions at all could still open every support conversation on
 * the platform, because being signed in as an admin was the whole check.
 */
const chatAdminGate = (req, res, next) =>
    req.user?.role === 'ADMIN'
        ? requireAdminPermission('customer_management', 'view')(req, res, next)
        : next();

router.use('/v1/food/chat', authMiddleware, requireRoles('USER', 'RESTAURANT', 'DELIVERY_PARTNER', 'ADMIN'), chatAdminGate, chatRoutes);
router.use('/v1/food/orders', authMiddleware, requireRoles('USER'), orderUserRoutes);
router.use('/v1/food/payments', authMiddleware, paymentRoutes);
router.use('/v1/payments/webhook', webhookRoutes); // ✅ NEW: Public Webhook
router.use('/v1/fcm-tokens', fcmRoutes);
router.use('/fcm-tokens', fcmRoutes);

router.get('/v1/admin/queues', authMiddleware, requireRoles('ADMIN'), getQueuesController);

export default router;
