import { loadAdminScope, applyZoneView, viewedZoneIds, zoneViewHeader } from '../../../../core/roles/adminScope.service.js';
import { listOrderRefunds } from '../services/adminRefunds.service.js';
import { runWithAdminScope } from '../../../../core/roles/adminScope.context.js';
import express from 'express';
import { AuthError } from '../../../../core/auth/errors.js';
import * as adminController from '../controllers/admin.controller.js';
import * as orderEditController from '../../orders/controllers/orderEdit.controller.js';
import * as manualDispatchController from '../../orders/controllers/manualDispatch.controller.js';
import { createDeliveryPartnerByAdmin } from '../controllers/adminDeliveryPartnerCreate.controller.js';
import { getSalariedIncentiveController, saveSalariedIncentiveController } from '../controllers/adminSalariedIncentive.controller.js';
import * as priceRulesController from '../../pricing/priceRules.controller.js';
import * as foodApprovalController from '../controllers/foodApproval.controller.js';
import * as foodAddonMappingController from '../controllers/foodAddonMapping.controller.js';
import * as addonsApprovalController from '../controllers/addonsApproval.controller.js';
import * as businessSettingsController from '../controllers/businessSettings.controller.js';
import * as businessSettingsService from '../services/businessSettings.service.js';
import * as feedbackExperienceController from '../controllers/feedbackExperience.controller.js';
import * as notificationBroadcastController from '../controllers/notificationBroadcast.controller.js';
import * as diningAdminController from '../../dining/controllers/diningAdmin.controller.js';
import * as subscriptionBillingController from '../controllers/subscriptionBilling.controller.js';
import * as orderController from '../../orders/controllers/order.controller.js';
import { listUserCartsAdminController, getUserCartPricingAdminController } from '../controllers/userCartAdmin.controller.js';
import { getAdminPageController, upsertAdminPageController } from '../controllers/pageContent.controller.js';
import { upload } from '../../../../middleware/upload.js';
import { invalidateCache } from '../../../../middleware/cache.js';
import {
    downloadBulkMenuTemplateController,
    uploadAdminBulkMenuController,
} from '../../restaurant/controllers/bulkUpload.controller.js';
import {
    scanAdminMenuPhotosController,
    saveAdminMenuPhotosController,
    findAdminDishPhotosController,
    scanAdminMenuSheetController,
} from '../../restaurant/controllers/menuPhotoImport.controller.js';
import { dishPhotoRateLimiter, menuScanRateLimiter } from '../../../../middleware/rateLimit.js';
import * as adminCityController from '../controllers/adminCity.controller.js';
import * as bankChangeController from '../controllers/bankChange.controller.js';
import * as profileChangeController from '../controllers/profileChange.controller.js';
import { sendError } from '../../../../utils/response.js';
import { prisma } from '../../../../config/prisma.js';
import { isId } from '../../../../utils/helpers.js';
import { requireAdminPermission, requireAnyAdminPermission, requireAdminSubmenuAccess, requireAnyAdminSubmenu } from '../../../../core/roles/adminPermission.middleware.js';
import { resolveAdminAction, resolveSharedWriteSubmenus, resolveSubmenuFromRequest } from '../../../../constants/adminPermissionCatalog.js';
import { ADMIN_PERMISSION_SECTIONS } from '../../../../constants/permissions.js';
import * as driverRegField from '../../delivery/controllers/driverRegistrationField.controller.js';
import * as cashbackSettings from '../controllers/cashbackSettings.controller.js';
import * as restaurantAppBanner from '../controllers/restaurantAppBanner.controller.js';
import * as offerBanner from '../controllers/offerBanner.controller.js';
import * as tipSurge from '../controllers/tipSurge.controller.js';
import * as highlightBadges from '../controllers/highlightBadge.controller.js';
import * as foundations from '../controllers/adminFoundations.controller.js';
import * as moneyReports from '../controllers/adminMoneyReports.controller.js';
import * as reportPerformance from '../controllers/reportPerformance.controller.js';
import * as reportInsights from '../controllers/reportInsights.controller.js';
import { funnelReportController } from '../../funnel/funnel.controller.js';
import * as adminReferrals from '../controllers/adminReferrals.controller.js';
import * as adminCompliance from '../controllers/adminCompliance.controller.js';
import opsMoneyRoutes from './opsMoney.routes.js';

const router = express.Router();

// ----- Public Business Settings (No Admin Required) -----
router.get('/business-settings/public', businessSettingsController.getBusinessSettings);
router.get('/power-scanning/public', businessSettingsController.getPowerScanningSettings);
router.get('/fee-settings/public', adminController.getPublicFeeSettings);
router.get('/restaurant-subscription-settings/public', adminController.getRestaurantSubscriptionSettings);
router.get('/feature-settings/public', adminController.getFeatureSettings);
router.get('/highlight-badges/public', highlightBadges.listPublicBadges);


const requireAdmin = (req, _res, next) => {
    const user = req.user;
    if (!user || user.role !== 'ADMIN') {
        return next(new AuthError('Admin access required'));
    }
    return next();
};

router.use(requireAdmin);
router.use(async (req, _res, next) => {
    try {
        const admin = isId(req.user?.userId)
            ? await prisma.foodAdmin.findUnique({
                where: { id: String(req.user.userId) },
                select: { id: true, adminType: true, permissions: true, isActive: true, isDeleted: true },
            })
            : null;
        req.adminAccess = admin;
        // A deleted or switched-off admin is out at once, not when their token
        // runs out: the paths no permission covers (orders, restaurants, zones,
        // search) used to stay readable to a removed sub-admin.
        if (!admin || admin.isDeleted || admin.isActive === false) {
            return next(new AuthError('Your admin account is no longer active'));
        }
        // A sub-admin's whole request runs inside their city scope, which the
        // Prisma extension applies to every query on a city-bound model.
        // The zone picked in the admin header narrows what screens show, never
        // what a save can see (see zoneViewHeader).
        const zoneHeader = zoneViewHeader(req.method, req.path, req.headers['x-admin-zone']);
        const scope = await applyZoneView(await loadAdminScope(admin), admin, zoneHeader);
        req.adminScope = scope?.viewOnly ? null : scope;
        if (!scope) return next();
        return runWithAdminScope(scope, () => next());
    } catch (error) {
        return next(error);
    }
});

// A sub-admin deletes only where a Delete box covers it: a delete on a path no
// permission section covers stays with the super admin, unless the route has a
// check of its own. Clearing one's own alerts is not deleting a record.
const DELETES_CHECKED_ON_ROUTE = /^\/(alerts\/inbox|cuisines|verticals|cohorts)(\/|$)/;
router.use((req, res, next) => {
    const type = req.adminAccess?.adminType;
    if (!type || type === 'super_admin' || resolveAdminAction(req.method, req.path) !== 'delete') return next();
    if (DELETES_CHECKED_ON_ROUTE.test(req.path) || resolveSectionFromRequest(req.path, req.method)) return next();
    return sendError(res, 403, 'Only the super admin can delete this');
});

const clearPublicMenus = () => Promise.all([
    invalidateCache('restaurant_menu:*'),
    invalidateCache('restaurant_addons:*'),
    invalidateCache('public_foods:*'),
    invalidateCache('restaurants:*'),
    invalidateCache('restaurant_detail:*'),
    // The home category row and search kept serving the old data for 10 and
    // 2 minutes after an admin change.
    invalidateCache('categories:*'),
    invalidateCache('search_unified:*'),
    invalidateCache('restaurant_timings:*'),
]).catch(() => {
    // A cache that will not clear must not fail the write itself; the entry
    // expires on its own within the TTL.
});

const invalidatePublicMenus = async (_req, res, next) => {
    await clearPublicMenus();
    // And again once the write has finished: a customer request arriving while
    // the save was still running would otherwise re-cache the old menu.
    res.on('finish', () => { if (res.statusCode < 400) void clearPublicMenus(); });
    next();
};

// Every admin write that changes what the user app shows or charges: menus,
// dishes, categories, add-ons, price rules and fees -- and every restaurant
// write (status, location, approval, details), which the feed caches too.
router.use(
    ['/restaurants', '/foods', '/categories', '/addons', '/price-rules', '/fee-settings', '/highlight-badges'],
    (req, res, next) => (req.method === 'GET' || req.path.endsWith('/preview') ? next() : invalidatePublicMenus(req, res, next)),
);

const resolveSectionFromRequest = (path = '', method = '') => {
    // Settings that change what customers pay, what riders and restaurants
    // earn, and what the apps show. These had no section at all, so a
    // sub-admin granted nothing could still change commission rates, delivery
    // fees and rider pay.
    if (path.startsWith('/restaurant-commissions')) return 'restaurant_management';
    if (path.startsWith('/commission-overview')) return 'restaurant_management';
    if (path.startsWith('/fee-settings') && path !== '/fee-settings/public') return 'system_settings';
    if (path.startsWith('/cashback-settings')) return 'system_settings';
    if (path.startsWith('/driver-registration-fields')) return 'delivery_management';
    if (path.startsWith('/restaurant-app-banners')) return 'banner_management';
    if (path.startsWith('/dining')) return 'restaurant_management';
    if (path.startsWith('/sub-admins')) return 'sub_admin_management';
    if (path === '/customers' && String(method).toUpperCase() === 'GET') return null;
    if (path.startsWith('/customers') || path.startsWith('/support-tickets')) return 'customer_management';
    if (path === '/zones' && String(method).toUpperCase() === 'GET') return null;
    if (/^\/zones\/[^/]+$/.test(path) && String(method).toUpperCase() === 'GET') return null;
    // Zones and price rules decide where the platform delivers and what every
    // customer pays: system settings, not everyday restaurant or food work.
    if (path.startsWith('/zones') || path.startsWith('/price-rules')) return 'system_settings';
    // Cohorts are read by the rider form too (guarded on the routes); changing
    // them is a system setting, like zones.
    if (path.startsWith('/cohorts')) return String(method).toUpperCase() === 'GET' ? null : 'system_settings';
    if (path === '/restaurants' && String(method).toUpperCase() === 'GET') return null;
    if (/^\/restaurants\/[^/]+$/.test(path) && String(method).toUpperCase() === 'GET') return null;
    if (/^\/restaurants\/[^/]+\/analytics$/.test(path) && String(method).toUpperCase() === 'GET') return null;
    if (path === '/orders' && String(method).toUpperCase() === 'GET') return null;
    if (path === '/orders/user-carts' && String(method).toUpperCase() === 'GET') return null;
    if (
        path.startsWith('/restaurants') ||
        path.startsWith('/highlight-badges') ||
        path.startsWith('/restaurant-settings') ||
        path.startsWith('/restaurant-subscription-settings') ||
        path.startsWith('/restaurant-subscriptions')
    ) return 'restaurant_management';
    if (path.startsWith('/categories') || path.startsWith('/addons') || path.startsWith('/foods')) return 'food_management';
    if (path.startsWith('/offers')) return 'promotions_management';
    if (path.startsWith('/orders') || path.startsWith('/order-refunds') || path.startsWith('/order-detect-delivery') || path.startsWith('/dispatch')) return 'order_management';
    if (path.startsWith('/delivery')) return 'delivery_management';
    if (path.startsWith('/withdrawals')) return 'transaction_management';
    // Where a restaurant's payouts go: the same people who handle withdrawals.
    if (path.startsWith('/bank-changes')) return 'transaction_management';
    if (path.startsWith('/profile-changes')) return 'restaurant_management';
    if (path.startsWith('/feedback-experiences')) return 'report_management';
    if (path.startsWith('/reports')) return 'report_management';
    // COD & User Payments sits with the other platform-wide switches: the
    // platform row it writes is the same business-settings row.
    if (path.startsWith('/tip-settings') || path.startsWith('/tips')) return 'delivery_management';
    if (path.startsWith('/surge-rules')) return 'delivery_management';
    if (path.startsWith('/feature-settings') || path.startsWith('/business-settings') || path.startsWith('/power-scanning') || path.startsWith('/notifications') || path.startsWith('/cod-settings')) return 'system_settings';
    if (path.startsWith('/pages-social-media')) return 'pages_social_media';
    // These four sections were grantable in the role editor but appeared in no
    // guard, so ticking their boxes did nothing at all. The sidebar hid the menu
    // entry, which made them look enforced -- the API was open to any sub-admin
    // who called it directly.
    if (path.startsWith('/referral-settings')) return 'referral_rewards';
    if (path.startsWith('/referrals')) return 'referral_rewards';
    if (path.startsWith('/contact-messages') || path.startsWith('/safety-emergency-reports')) return 'support_management';
    if (path.startsWith('/hero-banners') || path.startsWith('/top-banners') || path.startsWith('/promotion-banners') || path.startsWith('/offer-banners')) return 'banner_management';
    if (path.startsWith('/point-of-sale') || path.startsWith('/pos')) return 'point_of_sale';
    if (path.startsWith('/sidebar-badges') || path.startsWith('/dashboard-stats')) return 'dashboard';
    return null;
};

router.use((req, res, next) => {
    const section = resolveSectionFromRequest(req.path, req.method);
    if (!section) return next();
    const action = resolveAdminAction(req.method, req.path);
    return requireAdminPermission(section, action)(req, res, next);
});

// Submenu-level restriction, on top of the section check above (never instead
// of it): an API that belongs to exactly one sidebar submenu is refused when
// the role narrows that submenu below its section. Shared APIs resolve to no
// submenu and keep the section check only -- see ADMIN_SUBMENU_API_RULES.
router.use((req, res, next) => {
    const submenu = resolveSubmenuFromRequest(req.path, req.method, req.query);
    const action = resolveAdminAction(req.method, req.path);
    if (submenu) return requireAdminSubmenuAccess(submenu.section, submenu.key, action)(req, res, next);
    // A change several screens can make: one of them has to allow it.
    const shared = action === 'view' ? null : resolveSharedWriteSubmenus(req.path, resolveSectionFromRequest(req.path, req.method));
    if (!shared) return next();
    return requireAnyAdminSubmenu(shared.section, shared.keys, action)(req, res, next);
});

router.use('/sub-admins', requireAdminPermission('sub_admin_management', 'view'));
// A city-limited sub-admin with the Customers box ticked sees the customers of
// their cities (customerScopeIds). Changing a customer and wallet credits stay
// with the super admin: a customer may belong to other cities too.
router.use('/customers', (req, res, next) => {
    if (!req.adminScope) return next();
    if (req.method === 'GET' && /^\/([0-9a-f]{24})?$/i.test(req.path)) {
        return requireAdminSubmenuAccess('customer_management', 'customers', 'view')(req, res, next);
    }
    return sendError(res, 403, 'Only the super admin can do this');
});
router.use(
    '/customers',
    requireAnyAdminPermission([
        { section: 'customer_management', action: 'view' },
        { section: 'report_management', action: 'view' },
    ])
);
router.use('/support-tickets', requireAdminPermission('customer_management', 'view'));
router.use('/restaurant-settings', requireAdminPermission('restaurant_management', 'view'));
router.use('/restaurant-subscription-settings', requireAdminPermission('restaurant_management', 'view'));
router.use('/restaurant-subscriptions', requireAdminPermission('restaurant_management', 'view'));
router.use('/categories', requireAdminPermission('food_management', 'view'));
router.use('/addons', requireAdminPermission('food_management', 'view'));
router.use('/foods', requireAdminPermission('food_management', 'view'));
router.use('/offers', requireAdminPermission('promotions_management', 'view'));
router.use('/delivery', requireAdminPermission('delivery_management', 'view'));
router.use('/withdrawals', requireAdminPermission('transaction_management', 'view'));
router.use('/reports', requireAdminPermission('report_management', 'view'));
router.use('/feature-settings', requireAdminPermission('system_settings', 'view'));
router.use('/business-settings', requireAdminPermission('system_settings', 'view'));
router.use('/power-scanning', requireAdminPermission('system_settings', 'view'));
router.use('/notifications', requireAdminPermission('system_settings', 'view'));
router.use('/pages-social-media', requireAdminPermission('pages_social_media', 'view'));
router.use('/sidebar-badges', requireAdminPermission('dashboard', 'view'));

router.post('/sub-admins', requireAdminPermission('sub_admin_management', 'create'), adminController.createSubAdmin);
router.get('/sub-admins', adminController.listSubAdmins);
router.get('/sub-admins/permission-catalog', adminController.getAdminPermissionCatalog);
router.get('/sub-admins/:id', adminController.getSubAdminDetails);
router.patch('/sub-admins/:id', requireAdminPermission('sub_admin_management', 'edit'), adminController.updateSubAdminProfile);
router.patch('/sub-admins/:id/permissions', requireAdminPermission('sub_admin_management', 'edit'), adminController.updateSubAdminPermissions);
router.patch('/sub-admins/:id/status', requireAdminPermission('sub_admin_management', 'edit'), adminController.updateSubAdminStatus);
router.delete('/sub-admins/:id', requireAdminPermission('sub_admin_management', 'delete'), adminController.deleteSubAdmin);

// ----- Broadcast Notifications -----
router.post('/notifications/broadcast', notificationBroadcastController.createBroadcastNotificationController);
router.get('/notifications/broadcast', notificationBroadcastController.getBroadcastNotificationsController);
router.get('/notifications/broadcast/audience', notificationBroadcastController.getBroadcastAudienceController);
// Preview a win-back audience. Under /notifications so it inherits the
// system_settings guard the broadcast routes already carry.
router.get('/notifications/lapsed-customers', notificationBroadcastController.getLapsedCustomersController);
router.delete('/notifications/broadcast/:id', notificationBroadcastController.deleteBroadcastNotificationController);

// ----- Customers -----
router.get(
    '/customers',
    requireAnyAdminPermission([
        { section: 'customer_management', action: 'view' },
        { section: 'report_management', action: 'view' },
    ]),
    adminController.getCustomers
);
// Before /customers/:id, which would take "wallet-credits" for an id.
router.get('/customers/wallet-credits', foundations.listCustomerWalletCredits);
router.post('/customers/:id/wallet/credit', requireAdminPermission('customer_management', 'edit'), foundations.creditCustomerWallet);
router.get('/customers/:id', adminController.getCustomerById);
router.patch('/customers/:id/status', adminController.updateCustomerStatus);

// ----- Safety / Emergency Reports -----
router.get('/safety-emergency-reports', adminController.getSafetyEmergencyReports);
router.put('/safety-emergency-reports/:id/status', adminController.updateSafetyEmergencyStatus);
router.put('/safety-emergency-reports/:id/priority', adminController.updateSafetyEmergencyPriority);
router.delete('/safety-emergency-reports/:id', adminController.deleteSafetyEmergencyReport);

// ----- Support Tickets (users) -----
router.get('/support-tickets/stats', adminController.getFoodSupportTicketStatsController);
router.get('/support-tickets', adminController.getSupportTicketsController);
router.patch('/support-tickets/:id', adminController.updateSupportTicketController);
router.get('/support-tickets/:id', adminController.getSupportTicketByIdController);
router.get('/global-search', adminController.globalSearch);
router.get('/restaurants/complaints/stats', adminController.getRestaurantComplaintStatsController);
router.get('/restaurants/complaints', adminController.getRestaurantComplaints);
router.patch('/restaurants/complaints/:id', adminController.updateRestaurantComplaint);

// ----- Restaurants -----
router.get(
    '/restaurants',
    requireAnyAdminPermission([
        { section: 'restaurant_management', action: 'view' },
        { section: 'point_of_sale', action: 'view' },
        { section: 'report_management', action: 'view' },
        { section: 'banner_management', action: 'view' },
    ]),
    adminController.getRestaurants
);
router.get('/dashboard-stats', adminController.getDashboardStats);
router.get('/reports/coupon-orders', foundations.couponOrderReport);
router.get('/reports/customer-rewards', foundations.customerRewardsReport);
router.get('/reports/delivery-performance', reportPerformance.getDeliveryPerformanceReport);
router.get('/reports/promo-usage', reportPerformance.getPromoUsageReport);
router.get('/reports/restaurants', adminController.getRestaurantReport);
router.get('/reports/transactions', adminController.getTransactionReport);
router.get('/reports/eod', moneyReports.eodReport);
router.get('/reports/restaurant-eod', moneyReports.restaurantEodReport);
router.get('/reports/customer-wallet', moneyReports.customerWalletReport);
router.get('/reports/online-payments', moneyReports.onlinePaymentsReport);
router.get('/reports/tax', adminController.getTaxReport);
router.get('/reports/tax/orders', adminController.getTaxReportOrders);
router.get('/reports/tax/:id', adminController.getTaxReportDetail);
// report_management via the /reports prefix (resolveSectionFromRequest).
router.get('/reports/popular-items', reportInsights.popularItemsReport);
router.get('/reports/cancellations', reportInsights.cancellationReport);
router.get('/reports/inventory', reportInsights.inventoryReport);
// Customer funnel: app open -> restaurant -> cart -> checkout -> paid.
router.get('/reports/funnel', funnelReportController);
router.get('/restaurants/pending', adminController.getPendingRestaurants);
router.get('/restaurants/unregistered', adminController.getUnregisteredRestaurants);
router.delete('/restaurants/unregistered/:id', adminController.deleteUnregisteredRestaurant);
// Zone maintenance: every restaurant in a zone offline, and back (only those it switched off).
// Before /restaurants/:id. GET is open to restaurant viewers; the POSTs need restaurant_management create.
router.get('/restaurants/zone-maintenance', requireAdminPermission('restaurant_management', 'view'), adminCompliance.getZoneMaintenance);
router.post('/restaurants/zone-maintenance/offline', adminCompliance.takeZoneOffline);
router.post('/restaurants/zone-maintenance/online', adminCompliance.bringZoneOnline);
// FSSAI compliance: expired / expiring licences and the expired-licence ordering block.
router.get('/restaurants/fssai-compliance', requireAdminPermission('restaurant_management', 'view'), adminCompliance.getFssaiCompliance);
router.put('/restaurants/fssai-compliance/settings', adminCompliance.updateFssaiCompliance);
router.get('/restaurant-subscription-settings', adminController.getRestaurantSubscriptionSettings);
router.patch('/restaurant-subscription-settings', adminController.updateRestaurantSubscriptionSettings);
router.get('/restaurant-subscriptions/history', adminController.getRestaurantSubscriptionHistory);
// Calendar-month postpaid billing (invoices, settlement actions, analytics)
router.get('/restaurant-subscriptions/invoices', subscriptionBillingController.listSubscriptionInvoices);
router.get('/restaurant-subscriptions/invoices/export', subscriptionBillingController.exportSubscriptionInvoices);
router.get('/restaurant-subscriptions/invoices/:invoiceId', subscriptionBillingController.getSubscriptionInvoice);
router.get('/restaurant-subscriptions/summary', subscriptionBillingController.getSubscriptionBillingSummary);
router.get('/restaurant-subscriptions/restaurants/:restaurantId/overview', subscriptionBillingController.getRestaurantSubscriptionOverview);
router.post('/restaurant-subscriptions/invoices/:invoiceId/deduct-wallet', subscriptionBillingController.deductInvoiceFromWallet);
router.post('/restaurant-subscriptions/invoices/:invoiceId/mark-paid', subscriptionBillingController.markInvoicePaid);
router.post('/restaurant-subscriptions/invoices/:invoiceId/waive', subscriptionBillingController.waiveInvoice);
router.post('/restaurant-subscriptions/invoices/:invoiceId/adjust', subscriptionBillingController.adjustInvoice);
router.post('/restaurant-subscriptions/run-billing', subscriptionBillingController.runSubscriptionBilling);
router.get('/feature-settings', adminController.getFeatureSettings);
router.patch('/feature-settings/:key', adminController.updateFeatureSetting);
router.get('/restaurants/reviews', adminController.getRestaurantReviews);
router.get(
    '/restaurants/:id',
    requireAnyAdminPermission([
        { section: 'restaurant_management', action: 'view' },
        { section: 'point_of_sale', action: 'view' },
        { section: 'report_management', action: 'view' },
        { section: 'banner_management', action: 'view' },
    ]),
    adminController.getRestaurantById
);
router.get(
    '/restaurants/:id/analytics',
    requireAnyAdminPermission([
        { section: 'restaurant_management', action: 'view' },
        { section: 'point_of_sale', action: 'view' },
        { section: 'report_management', action: 'view' },
        { section: 'banner_management', action: 'view' },
    ]),
    adminController.getRestaurantAnalytics
);
router.get('/restaurants/:id/menu', adminController.getRestaurantMenuById);
router.post('/restaurants', adminController.createRestaurant);
router.post('/restaurants/bulk-import', requireAdminPermission('restaurant_management', 'create'), foundations.bulkImportRestaurants);
router.patch('/restaurants/:id', adminController.updateRestaurantById);
// Signs the restaurant out on every phone (a lost or shared device).
router.post('/restaurants/:id/logout-all-devices', async (req, res, next) => {
    try {
        const { logoutAllRestaurantDevices } = await import('../../../../core/auth/auth.service.js');
        const data = await logoutAllRestaurantDevices(req.params.id);
        return res.status(200).json({ success: true, message: 'Restaurant logged out on all devices', data });
    } catch (error) {
        next(error);
    }
});
// Restaurant card tags (Bestseller, Popular, ...).
router.get('/highlight-badges', highlightBadges.listBadges);
router.post('/highlight-badges', highlightBadges.createBadge);
router.patch('/highlight-badges/:id', highlightBadges.updateBadge);
router.delete('/highlight-badges/:id', highlightBadges.deleteBadge);
router.patch('/restaurants/:id/status', adminController.updateRestaurantStatus);
router.patch('/restaurants/:id/location', adminController.updateRestaurantLocation);
router.patch('/restaurants/:id/menu', adminController.updateRestaurantMenuById);

// Opening hours and storefront videos. Both reuse the restaurant-side services;
// only the way in is new, since those routes require a restaurant login.
router.get('/restaurants/:id/outlet-timings', adminController.getRestaurantOutletTimings);
router.put('/restaurants/:id/outlet-timings', adminController.updateRestaurantOutletTimings);
router.get('/restaurants/:id/videos', adminController.listRestaurantVideosAdmin);
router.post('/restaurants/:id/videos', upload.array('files', 3), adminController.uploadRestaurantVideosAdmin);
router.delete('/restaurants/:id/videos', adminController.deleteRestaurantVideoAdmin);
router.patch('/restaurants/:id/approve', adminController.approveRestaurant);
router.patch('/restaurants/:id/reject', adminController.rejectRestaurant);
router.delete('/restaurants/:id', adminController.deleteRestaurant);


// ----- Restaurant Commission -----
// Billing mode and per-dish rates. Under /restaurants so they inherit the
// restaurant_management guard that resolveSectionFromRequest already applies.
// Balance sheet and weekly payouts. Under /withdrawals so they inherit the
// transaction_management guard resolveSectionFromRequest already applies --
// paying people out is the same authority as approving a withdrawal.
router.get('/withdrawals/balance-sheet/restaurants', adminController.getBalanceSheetRestaurants);
router.get('/withdrawals/balance-sheet/riders', adminController.getBalanceSheetRiders);
router.get('/withdrawals/balance-sheet/history', adminController.getBalanceSheetHistory);
router.post('/withdrawals/balance-sheet/payout/:entityType/:entityId', adminController.payoutBalance);

// Income and expenses recorded by hand, alongside the derived sheet. Same
// mount, so they inherit the same transaction_management guard: writing a
// figure onto the books is the same authority as paying one out.
router.get('/withdrawals/balance-sheet/entries', adminController.listLedgerEntries);
router.post('/withdrawals/balance-sheet/entries', adminController.createLedgerEntry);
router.patch('/withdrawals/balance-sheet/entries/:id', adminController.updateLedgerEntry);
router.delete('/withdrawals/balance-sheet/entries/:id', adminController.deleteLedgerEntry);

// Weekly payout statements (riders and restaurants). Same mount and guard as
// the balance sheet they are built from; mark-paid settles through it.
router.get('/withdrawals/payout-statements', foundations.listPayoutStatements);
router.post('/withdrawals/payout-statements/generate', foundations.generatePayoutStatements);
router.get('/withdrawals/payout-statements/:id', foundations.getPayoutStatement);
router.get('/withdrawals/payout-statements/:id/pdf', foundations.payoutStatementPdf);
router.patch('/withdrawals/payout-statements/:id/adjustment', foundations.adjustPayoutStatement);
router.post('/withdrawals/payout-statements/:id/approve', foundations.approvePayoutStatement);
router.post('/withdrawals/payout-statements/:id/mark-paid', foundations.markPayoutStatementPaid);
router.post('/withdrawals/payout-statements/:id/void', foundations.voidPayoutStatement);

router.patch('/restaurants/:id/billing-mode', adminController.setRestaurantBillingMode);
router.get('/commission-overview', async (req, res, next) => {
    try {
        const { getCommissionOverview } = await import('../services/adminCommission.service.js');
        return res.status(200).json({ success: true, message: 'Commission overview', data: await getCommissionOverview() });
    } catch (error) { return next(error); }
});
// One restaurant's overall commission, created or updated in one call.
router.put('/restaurants/:id/commission', async (req, res, next) => {
    try {
        const { setRestaurantCommissionForRestaurant } = await import('../services/adminCommission.service.js');
        const commission = await setRestaurantCommissionForRestaurant(req.params.id, req.body || {});
        return res.status(200).json({ success: true, message: 'Commission saved', data: { commission } });
    } catch (error) {
        return next(error);
    }
});
router.get('/restaurants/:id/item-commissions', adminController.getItemCommissions);
router.post('/restaurants/:id/item-commissions/fill', adminController.fillItemCommissions);
router.patch('/restaurants/:id/item-commissions/:itemId', adminController.upsertItemCommission);

router.get('/restaurant-commissions/bootstrap', adminController.getRestaurantCommissionBootstrap);
router.get('/restaurant-commissions', adminController.getRestaurantCommissions);
router.post('/restaurant-commissions', adminController.createRestaurantCommission);
router.get('/restaurant-commissions/:id', adminController.getRestaurantCommissionById);
router.patch('/restaurant-commissions/:id', adminController.updateRestaurantCommission);
router.delete('/restaurant-commissions/:id', adminController.deleteRestaurantCommission);
router.patch('/restaurant-commissions/:id/toggle', adminController.toggleRestaurantCommissionStatus);

// ----- Categories -----
router.get('/categories', adminController.getCategories);
router.post('/categories', adminController.createCategory);
router.patch('/categories/:id', adminController.updateCategory);
router.delete('/categories/:id', adminController.deleteCategory);
router.patch('/categories/:id/toggle', adminController.toggleCategoryStatus);
router.patch('/categories/:id/approve', adminController.approveCategory);
router.patch('/categories/:id/reject', adminController.rejectCategory);
router.patch('/categories/:id/make-global', adminController.makeCategoryGlobal);

// ----- Restaurant Add-ons Approval -----
router.get('/addons', addonsApprovalController.getRestaurantAddons);
// Admin-created add-ons are approved on creation: there is nobody else to approve them.
router.post('/addons', addonsApprovalController.createRestaurantAddon);

// ----- Restaurant bank change requests -----
router.get('/bank-changes', bankChangeController.listBankChangesController);
router.patch('/bank-changes/:id/approve', bankChangeController.approveBankChangeController);
router.patch('/bank-changes/:id/reject', bankChangeController.rejectBankChangeController);

// ----- Restaurant profile change requests (held while the restaurant stays live) -----
router.get('/profile-changes', profileChangeController.listProfileChangesController);
router.patch('/profile-changes/:id/approve', profileChangeController.approveProfileChangeController);
router.patch('/profile-changes/:id/reject', profileChangeController.rejectProfileChangeController);
router.patch('/addons/:id', addonsApprovalController.updateRestaurantAddon);
router.patch('/addons/:id/approve', addonsApprovalController.approveRestaurantAddon);
router.patch('/addons/:id/reject', addonsApprovalController.rejectRestaurantAddon);
router.delete('/addons/:id', addonsApprovalController.deleteRestaurantAddon);

// ----- Foods -----
router.get('/foods', adminController.getFoods);
router.get('/foods/category-names', adminController.getFoodCategoryNames);
router.get('/foods/bulk-upload/template', downloadBulkMenuTemplateController);
router.post('/foods/bulk-upload', upload.single('file'), uploadAdminBulkMenuController);
// Bulk menu upload: { restaurantId, photos[] } (photos, or one PDF with fromPage / toPage)
// or an Excel sheet -> draft; { restaurantId, items } -> saved, live.
router.post('/foods/menu-import/scan', menuScanRateLimiter, upload.array('photos', 10), scanAdminMenuPhotosController);
router.post('/foods/menu-import/sheet', upload.single('file'), scanAdminMenuSheetController);
router.post('/foods/menu-import/photos', dishPhotoRateLimiter, findAdminDishPhotosController);
router.post('/foods/menu-import/save', saveAdminMenuPhotosController);
router.post('/foods/bulk-delete', adminController.bulkDeleteFoodItems);
/**
 * Drops the cached customer-facing menus after any admin change to a dish.
 *
 * The public feed is cached for 5 minutes and each restaurant menu for 10, and
 * nothing on the admin side was clearing them. An admin edited a dish, refreshed
 * the app, saw no change, and edited it again — the write had always worked, the
 * customer was simply being served a stale copy. The restaurant-side menu routes
 * already do this; the admin ones were missed.
 */


router.post('/foods', adminController.createFood);
router.patch('/foods/:id', adminController.updateFood);
// Add-ons on a dish, from the dish's side (FoodAddon.foodIds stays the truth).
router.get('/foods/:id/addons', foodAddonMappingController.getAdminFoodAddonsController);
router.put('/foods/:id/addons', foodAddonMappingController.setAdminFoodAddonsController);
router.delete('/foods/:id', adminController.deleteFood);
// Food approval queue (pending items created by restaurants)
router.get('/foods/pending-approvals', foodApprovalController.getPendingFoodApprovals);
router.patch('/foods/:id/approve', foodApprovalController.approveFoodItemController);
router.patch('/foods/:id/reject', foodApprovalController.rejectFoodItemController);
router.post('/foods/bulk-approve', adminController.bulkApproveFoodItems);


// ----- Offers & Coupons -----
router.get('/offers', adminController.getAllOffers);
router.post('/offers', adminController.createAdminOffer);
router.patch('/offers/:id/cart-visibility', adminController.updateAdminOfferCartVisibility);
router.patch('/offers/:id/category', adminController.updateAdminOfferCategory);
router.patch('/offers/:id/status', adminController.setAdminOfferStatus);
router.patch('/offers/:id', adminController.updateAdminOffer);
router.delete('/offers/:id', adminController.deleteAdminOffer);

// ----- Feedback Experience (Admin) -----
router.get('/feedback-experiences', feedbackExperienceController.getFeedbackExperiences);
router.delete('/feedback-experiences/:id', feedbackExperienceController.deleteFeedbackExperience);

// ----- Fee Settings -----
router.get('/fee-settings', adminController.getFeeSettings);
router.put('/fee-settings', adminController.createOrUpdateFeeSettings);
// Salaried rider incentive (daily order threshold); system_settings like the fees.
router.get('/fee-settings/salaried-incentive', getSalariedIncentiveController);
router.put('/fee-settings/salaried-incentive', saveSalariedIncentiveController);

// ----- Driver Registration Fields (dynamic form builder) -----
router.get('/driver-registration-fields', driverRegField.listFieldsController);
router.post('/driver-registration-fields', driverRegField.createFieldController);
router.patch('/driver-registration-fields/:id', driverRegField.updateFieldController);
router.delete('/driver-registration-fields/:id', driverRegField.deleteFieldController);

// ----- Restaurant App Promo Banners (shown inside the restaurant partner app) -----
router.get('/restaurant-app-banners', restaurantAppBanner.listBannersAdminController);
router.post('/restaurant-app-banners', upload.single('file'), restaurantAppBanner.createBannerController);
router.patch('/restaurant-app-banners/order', restaurantAppBanner.reorderBannersController);
router.patch('/restaurant-app-banners/:id/status', restaurantAppBanner.toggleBannerStatusController);
router.patch('/restaurant-app-banners/:id', upload.single('file'), restaurantAppBanner.updateBannerController);
router.delete('/restaurant-app-banners/:id', restaurantAppBanner.deleteBannerController);

// Offer banners. Ordering and status come before /:id so "order" is not read as
// a banner id.
router.get('/offer-banners', offerBanner.listOfferBannersController);
router.post('/offer-banners', upload.single('file'), offerBanner.createOfferBannerController);
router.patch('/offer-banners/order', offerBanner.reorderOfferBannersController);
router.patch('/offer-banners/:id/status', offerBanner.toggleOfferBannerStatusController);
router.patch('/offer-banners/:id', upload.single('file'), offerBanner.updateOfferBannerController);
router.delete('/offer-banners/:id', offerBanner.deleteOfferBannerController);

// Tips a customer leaves for a rider, and the amounts they may choose from.
router.get('/tip-settings', tipSurge.getTipSettingsController);
router.patch('/tip-settings', tipSurge.updateTipSettingsController);
router.get('/tips/report', tipSurge.getTipReportController);

// Surge: a flat amount on the delivery fee, now or on a schedule.
router.get('/surge-rules', tipSurge.listSurgeRulesController);
router.post('/surge-rules', tipSurge.createSurgeRuleController);
router.patch('/surge-rules/:id', tipSurge.updateSurgeRuleController);
router.delete('/surge-rules/:id', tipSurge.deleteSurgeRuleController);

// ----- Cashback Settings -----
router.get('/cashback-settings', cashbackSettings.getCashbackSettingsController);
router.put('/cashback-settings', cashbackSettings.upsertCashbackSettingsController);

// ----- Referral Settings -----
router.get('/referral-settings', adminController.getReferralSettings);
router.put('/referral-settings', adminController.createOrUpdateReferralSettings);
// Per-zone overrides of the global referral rewards/limits.
router.get('/referral-settings/zones', adminReferrals.listZoneSettings);
router.put('/referral-settings/zones/:zoneId', adminReferrals.upsertZoneSetting);
router.delete('/referral-settings/zones/:zoneId', adminReferrals.deleteZoneSetting);

// ----- Referrals report (?type=user|delivery, ?format=csv) -----
router.get('/referrals', adminReferrals.listReferrers);
router.get('/referrals/:referrerId', adminReferrals.listReferees);

// ----- Business Settings -----
router.get('/business-settings/public', businessSettingsController.getBusinessSettings); // Public endpoint
router.get('/business-settings', businessSettingsController.getBusinessSettings);
// Pause all ordering (or chosen zones) for a while, e.g. a city outage.
router.get('/business-settings/order-pause', async (_req, res, next) => {
    try {
        res.status(200).json({ success: true, message: 'Order pause', data: await businessSettingsService.getOrderPause() });
    } catch (error) {
        next(error);
    }
});
router.put('/business-settings/order-pause', async (req, res, next) => {
    try {
        const data = await businessSettingsService.updateOrderPause(req.body || {});
        res.status(200).json({ success: true, message: data.active ? 'Ordering paused' : 'Ordering resumed', data });
    } catch (error) {
        next(error);
    }
});
router.patch('/business-settings', upload.fields([
    { name: 'logo', maxCount: 1 },
    { name: 'favicon', maxCount: 1 },
    { name: 'restaurantLogo', maxCount: 1 },
    { name: 'restaurantFavicon', maxCount: 1 },
    { name: 'deliveryLogo', maxCount: 1 },
    { name: 'deliveryFavicon', maxCount: 1 }
]), businessSettingsController.updateBusinessSettings);
router.get('/power-scanning', businessSettingsController.getPowerScanningSettings);
router.patch('/power-scanning', businessSettingsController.updatePowerScanningSettings);

// ----- Restaurant Settings -----
router.get('/restaurant-settings/order-acceptance', businessSettingsController.getOrderAcceptanceSettings);
router.patch('/restaurant-settings/order-acceptance', businessSettingsController.updateOrderAcceptanceSettings);

// ----- Delivery Cash Limit -----
router.get('/delivery-cash-limit', adminController.getDeliveryCashLimit);
router.patch('/delivery-cash-limit', adminController.updateDeliveryCashLimit);

// ----- Delivery Emergency Help -----
router.get('/delivery-emergency-help', adminController.getEmergencyHelp);
router.put('/delivery-emergency-help', adminController.createOrUpdateEmergencyHelp);

// ----- Withdrawals (admin) -----
router.get('/withdrawals', adminController.getWithdrawals);
router.patch('/withdrawals/:id', adminController.updateWithdrawalStatus);
router.get('/delivery/withdrawals', adminController.getDeliveryWithdrawals);
router.patch('/delivery/withdrawals/:id', adminController.updateDeliveryWithdrawalStatus);
router.get('/delivery/cash-limit-settlements', adminController.getCashLimitSettlements);

// ----- Delivery partners & general -----
router.get('/delivery/join-requests', adminController.getDeliveryJoinRequests);
router.get('/delivery/wallets', adminController.getDeliveryWallets);
router.patch('/delivery/wallets', adminController.updateDeliveryBoyWallet);
router.get('/delivery/bonus-transactions', adminController.getDeliveryPartnerBonusTransactions);
router.get('/delivery/earnings', adminController.getDeliveryEarnings);
router.get('/delivery/earnings/:orderId/route', adminController.getDeliveryOrderRoute);
router.post('/delivery/bonus', adminController.addDeliveryPartnerBonus);
router.get('/delivery/commission-rules', adminController.getDeliveryCommissionRules);
router.post('/delivery/commission-rules', adminController.createDeliveryCommissionRule);
router.patch('/delivery/commission-rules/:id', adminController.updateDeliveryCommissionRule);
router.delete('/delivery/commission-rules/:id', adminController.deleteDeliveryCommissionRule);
router.patch('/delivery/commission-rules/:id/status', adminController.toggleDeliveryCommissionRuleStatus);
router.get('/delivery/reviews', adminController.getDeliverymanReviews);
router.get('/contact-messages', adminController.getContactMessages);
// Global price management: customer prices as a % of the restaurant's own.
router.get('/price-rules', priceRulesController.listPriceRules);
router.get('/price-rules/effective', priceRulesController.effectivePrices);
router.post('/price-rules/preview', priceRulesController.previewPriceRule);
router.get('/price-rules/:id', priceRulesController.getPriceRule);
router.post('/price-rules', priceRulesController.createPriceRule);
router.patch('/price-rules/:id', priceRulesController.updatePriceRule);
router.patch('/price-rules/:id/toggle', priceRulesController.togglePriceRule);
router.delete('/price-rules/:id', priceRulesController.deletePriceRule);
router.get('/delivery/earning-addons', adminController.getEarningAddons);
router.post('/delivery/earning-addons', adminController.createEarningAddon);
router.patch('/delivery/earning-addons/:id', adminController.updateEarningAddon);
router.delete('/delivery/earning-addons/:id', adminController.deleteEarningAddon);
router.patch('/delivery/earning-addons/:id/status', adminController.toggleEarningAddonStatus);
router.get('/delivery/earning-addon-history', adminController.getEarningAddonHistory);
router.post('/delivery/earning-addon-history/:id/credit', adminController.creditEarningToWallet);
router.post('/delivery/earning-addon-history/:id/cancel', adminController.cancelEarningAddonHistory);
router.post('/delivery/earning-addon-completions/check', adminController.checkEarningAddonCompletions);
router.get('/delivery/support-tickets/stats', adminController.getSupportTicketStats);
router.get('/delivery/support-tickets', adminController.getSupportTickets);
router.patch('/delivery/support-tickets/:id', adminController.updateSupportTicket);
router.get('/delivery/order-emergency-requests', adminController.getOrderEmergencyRequests);
router.get('/delivery/order-emergency-requests/:id', adminController.getOrderEmergencyRequest);
router.patch('/delivery/order-emergency-requests/:id', adminController.updateOrderEmergencyRequest);
router.patch(
    '/delivery/order-emergency-requests/:id/deassign-resend',
    requireAdminPermission('delivery_management', 'edit'),
    adminController.deassignAndResendOrderEmergencyRequest
);
// Rider assignment: automatic or manual, platform-wide and per zone.
router.get('/dispatch/settings', manualDispatchController.getDispatchSettings);
router.patch('/dispatch/settings', manualDispatchController.updateGlobalDispatch);
router.patch('/dispatch/zones/:zoneId', manualDispatchController.updateZoneDispatch);
router.get('/dispatch/queue', manualDispatchController.getQueue);
router.get('/orders/:id/eligible-riders', manualDispatchController.getEligibleRiders);
router.post('/orders/:id/assign-rider', manualDispatchController.assignRider);
router.post('/orders/:id/unassign-rider', manualDispatchController.unassignRider);
router.post('/orders/:id/assign-external-rider', manualDispatchController.assignOutsideRider);
// ----- Cohorts (groups of main zones in a city) and rider service areas -----
const cohortReaders = requireAnyAdminPermission([
    { section: 'system_settings', action: 'view' },
    { section: 'delivery_management', action: 'view' },
]);
router.get('/cohorts', cohortReaders, foundations.listCohorts);
// Before /cohorts/:id, or "zones" is read as a cohort id.
router.get('/cohorts/zones', cohortReaders, foundations.listCohortZoneOptions);
router.get('/cohorts/:id', cohortReaders, foundations.getCohort);
router.post('/cohorts', requireAdminPermission('system_settings', 'create'), foundations.createCohort);
router.patch('/cohorts/:id', requireAdminPermission('system_settings', 'edit'), foundations.updateCohort);
router.delete('/cohorts/:id', requireAdminPermission('system_settings', 'delete'), foundations.deleteCohort);
router.post('/cohorts/:id/restore', requireAdminPermission('system_settings', 'edit'), foundations.restoreCohort);
router.patch('/delivery/:id/service-area', requireAdminPermission('delivery_management', 'edit'), foundations.setRiderServiceArea);
router.get('/delivery/:id/documents', requireAdminPermission('delivery_management', 'view'), foundations.getRiderDocuments);
router.patch('/delivery/:id/documents/:key', requireAdminPermission('delivery_management', 'edit'), foundations.reviewRiderDocument);
router.get('/delivery/partners', adminController.getDeliveryPartners);
// Live tracking map: each busy rider's order and where they are heading.
router.get('/delivery/active-orders', adminController.getRiderActiveOrders);
// Add Deliveryman: an admin-created rider, approved at once.
router.post('/delivery/partners', upload.any(), createDeliveryPartnerByAdmin);
router.post('/delivery-partners', upload.any(), createDeliveryPartnerByAdmin);
router.get('/delivery/duty-photos/:photoId', requireAdminPermission('delivery_management', 'view'), adminController.getRiderDutyPhoto);
// Duty Log, every rider. Before /delivery/:id, or "sessions" is read as a rider id.
router.get('/delivery/sessions', requireAdminPermission('delivery_management', 'view'), adminController.listDutySessions);
router.get('/delivery/:id/sessions', adminController.getDeliveryPartnerSessions);
router.get('/delivery/:id', adminController.getDeliveryPartnerById);
router.patch('/delivery/:id/approve', adminController.approveDeliveryPartner);
router.patch('/delivery/:id/reject', adminController.rejectDeliveryPartner);
router.patch(
    '/delivery/:id',
    requireAdminPermission('delivery_management', 'edit'),
    // Replacement document photos (profile, Aadhaar, PAN, licence) ride along.
    upload.any(),
    adminController.updateDeliveryPartnerProfile
);
router.patch(
    '/delivery/:id/block',
    requireAdminPermission('delivery_management', 'edit'),
    adminController.setDeliveryPartnerBlocked
);
router.delete(
    '/delivery/:id/permanent',
    requireAdminPermission('delivery_management', 'delete'),
    adminController.deleteDeliveryPartnerPermanently
);
router.delete('/delivery/:id', adminController.deleteDeliveryPartner);

// ----- Cuisines -----
// Filed under restaurant management: it is the vocabulary restaurants are
// classified by, and whoever manages restaurants decides it.
router.get('/cuisines', requireAdminPermission('restaurant_management', 'view'), adminController.listCuisines);
router.post('/cuisines', requireAdminPermission('restaurant_management', 'create'), adminController.createCuisine);
router.patch('/cuisines/:id', requireAdminPermission('restaurant_management', 'edit'), adminController.updateCuisine);
router.delete('/cuisines/:id', requireAdminPermission('restaurant_management', 'delete'), adminController.deleteCuisine);

// ----- Business verticals (Food, Home Food, ...) -----
router.get('/verticals', requireAdminPermission('restaurant_management', 'view'), foundations.listVerticals);
router.post('/verticals', requireAdminPermission('restaurant_management', 'create'), foundations.createVertical);
router.patch('/verticals/:id', requireAdminPermission('restaurant_management', 'edit'), foundations.updateVertical);
router.delete('/verticals/:id', requireAdminPermission('restaurant_management', 'delete'), foundations.deleteVertical);
router.put('/restaurants/:id/verticals', requireAdminPermission('restaurant_management', 'edit'), foundations.setRestaurantVerticals);
// Outlets: link restaurants as branches of one brand, or take one out.
router.put('/restaurants/:id/outlets', requireAdminPermission('restaurant_management', 'edit'), foundations.linkOutlets);
router.delete('/restaurants/:id/outlets', requireAdminPermission('restaurant_management', 'edit'), foundations.unlinkOutlet);

// ----- Telugu translations of dishes, categories and verticals -----
router.get('/translations', requireAdminPermission('food_management', 'view'), foundations.listTranslations);

// Settings pages stored as one JSON per page, and the file manager.
router.get('/platform-settings/:key', requireAdminPermission('system_settings', 'view'), foundations.getPlatformSetting);
router.put('/platform-settings/:key', requireAdminPermission('system_settings', 'edit'), foundations.savePlatformSetting);
router.get('/files', requireAdminPermission('system_settings', 'view'), foundations.listFiles);
router.put('/translations', requireAdminPermission('food_management', 'edit'), foundations.bulkUpdateTranslations);
router.patch('/translations/:entity/:id', requireAdminPermission('food_management', 'edit'), foundations.updateTranslation);

// ----- Zones -----
// The zone list is the filter and the header zone picker on nearly every page
// (orders, banners, coupons, ...), so any granted section may read it; the
// admin scope still limits a sub-admin to their own cities' zones.
const ANY_SECTION_VIEW = ADMIN_PERMISSION_SECTIONS.map((section) => ({ section, action: 'view' }));
router.get(
    '/zones',
    requireAnyAdminPermission(ANY_SECTION_VIEW),
    adminController.getZones
);
// Before /zones/:id, or "cities" is read as a zone id.
router.get(
    '/zones/cities',
    requireAnyAdminPermission(ANY_SECTION_VIEW),
    adminController.getZoneCities
);
router.get(
    '/zones/:id',
    requireAnyAdminPermission(ANY_SECTION_VIEW),
    adminController.getZoneById
);
router.post('/zones', adminController.createZone);
// Several zones at once ("Save All Zones"): all saved, or per-zone errors and none.
router.post('/zones/bulk', adminController.createZonesBulk);
router.patch('/zones/:id', adminController.updateZone);
// What still depends on a zone: shown in the delete confirmation.
router.get('/zones/:id/dependencies', adminController.getZoneDependencies);
router.delete('/zones/:id', adminController.deleteZone);

// ----- Cities -----
// Anyone who can see zones can see (and be suggested) cities; a sub-admin only
// sees their own. Adding, renaming and removing cities is the super admin's,
// since cities are what sub-admins are assigned to.
const ZONE_VIEWERS = [
    { section: 'dashboard', action: 'view' },
    { section: 'restaurant_management', action: 'view' },
    { section: 'point_of_sale', action: 'view' },
    { section: 'food_management', action: 'view' },
    { section: 'delivery_management', action: 'view' },
    { section: 'report_management', action: 'view' },
    { section: 'system_settings', action: 'view' },
];
const superAdminOnly = (req, res, next) =>
    req.adminAccess?.adminType === 'sub_admin'
        ? sendError(res, 403, 'Only the super admin can manage cities')
        : next();
router.get('/cities', requireAnyAdminPermission(ZONE_VIEWERS), adminCityController.listCities);
router.get('/cities/:id', requireAnyAdminPermission(ZONE_VIEWERS), adminCityController.getCity);
router.post('/cities', superAdminOnly, adminCityController.createCity);
router.patch('/cities/:id', superAdminOnly, adminCityController.updateCity);
router.delete('/cities/:id', superAdminOnly, adminCityController.deleteCity);

// ----- COD & User Payments -----
// The platform switch and the per-zone one are both filed under system_settings
// by resolveSectionFromRequest above: whoever edits a zone already decides what
// that zone does.
router.get('/cod-settings', adminController.getCodSettings);
router.patch('/cod-settings', adminController.updateCodSettings);
router.patch('/zones/:id/cod', adminController.updateZoneCodSettings);

// ----- Dining -----
router.get('/dining/categories', diningAdminController.getDiningCategories);
router.post('/dining/categories', diningAdminController.createDiningCategory);
router.patch('/dining/categories/:id', diningAdminController.updateDiningCategory);
router.delete('/dining/categories/:id', diningAdminController.deleteDiningCategory);
router.get('/dining/restaurants', diningAdminController.getDiningRestaurants);
router.patch('/dining/restaurants/:restaurantId', diningAdminController.updateDiningRestaurant);

// ----- Orders -----
router.get(
    '/orders',
    requireAnyAdminPermission([
        { section: 'order_management', action: 'view' },
        { section: 'report_management', action: 'view' },
    ]),
    orderController.listOrdersAdminController
);
router.get(
    '/orders/user-carts',
    requireAnyAdminPermission([
        { section: 'order_management', action: 'view' },
        { section: 'report_management', action: 'view' },
    ]),
    listUserCartsAdminController
);
router.get(
    '/orders/user-carts/:cartId/pricing',
    requireAnyAdminPermission([
        { section: 'order_management', action: 'view' },
        { section: 'report_management', action: 'view' },
    ]),
    getUserCartPricingAdminController
);
router.get('/orders/:orderId', orderController.getOrderByIdAdminController);
// Changing what is in a customer's order: needs the order Edit box.
const canEditOrders = requireAdminPermission('order_management', 'edit');
router.get('/orders/:orderId/edit-options', canEditOrders, orderEditController.options);
router.post('/orders/:orderId/items/preview', canEditOrders, orderEditController.preview);
router.patch('/orders/:orderId/items', canEditOrders, orderEditController.save);
router.patch('/orders/:orderId/accept', orderController.acceptOrderAdminController);
router.patch('/orders/:orderId/reject', orderController.rejectOrderAdminController);
router.patch(
    '/orders/:orderId/mark-delivered',
    requireAdminPermission('order_management', 'edit'),
    orderController.markOrderDeliveredAdminController
);
router.patch(
    '/orders/:orderId/deassign-resend',
    requireAdminPermission('order_management', 'edit'),
    adminController.deassignAndResendOrder
);
router.post(
    '/orders/:orderId/resend-notification',
    requireAdminPermission('order_management', 'edit'),
    orderController.resendDeliveryNotificationAdminController
);
router.post('/orders/:orderId/refund', orderController.processRefundAdminController);
// Refund tracking: every refund movement with totals, for the viewed cities.
router.get('/order-refunds', async (req, res, next) => {
    try {
        const data = await listOrderRefunds(req.query || {}, await viewedZoneIds(req));
        res.status(200).json({ success: true, message: 'Refunds fetched', data });
    } catch (error) {
        next(error);
    }
});
router.delete('/orders/:orderId', orderController.deleteOrderAdminController);

// ----- CMS Pages (About + legal) -----
router.get('/pages-social-media/:key', getAdminPageController);
router.put('/pages-social-media/:key', upsertAdminPageController);

router.get('/sidebar-badges', adminController.getSidebarBadges);
router.get('/notifications/fssai-expired', adminController.getExpiredFssaiNotifications);
// Banners and coupons about to end. Any admin may ask; the service only
// returns the kinds (banners, coupons) and zones this admin can see.
router.get('/alerts/ending-soon', async (req, res, next) => {
    try {
        const { getEndingSoon } = await import('../services/adminExpiryAlerts.service.js');
        return res.status(200).json({ success: true, message: 'Ending soon', data: await getEndingSoon(req.adminAccess) });
    } catch (error) {
        return next(error);
    }
});

// Every alert sent to admins (notifyAdminsSafely keeps one row per admin), for
// the bell and the Notifications page. Any admin, own rows only.
const adminInbox = (fn) => async (req, res, next) => {
    try {
        const svc = await import('../../../../core/notifications/notification.service.js');
        const owner = { ownerType: 'ADMIN', ownerId: String(req.user?.userId || '') };
        return res.status(200).json({ success: true, message: 'OK', data: await fn(svc, owner, req) });
    } catch (error) {
        return next(error);
    }
};
router.get('/alerts/inbox', adminInbox((svc, owner, req) =>
    svc.getInboxNotifications({ ...owner, page: req.query.page, limit: req.query.limit || 50 })));
router.delete('/alerts/inbox', adminInbox((svc, owner) => svc.dismissAllNotifications(owner)));
router.delete('/alerts/inbox/:id', adminInbox((svc, owner, req) =>
    svc.dismissNotification({ ...owner, notificationId: req.params.id })));

// Order bill, running late, change to wallet, company UPI collection (opsMoney.routes.js).
router.use(opsMoneyRoutes);

export default router;
