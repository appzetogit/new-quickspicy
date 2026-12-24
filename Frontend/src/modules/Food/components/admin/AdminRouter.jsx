import { Suspense, lazy, useEffect, useState } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import { useFreshAdminBuild } from "@food/hooks/useFreshAdminBuild";
import ProtectedRoute from "./ProtectedRoute";
import AuthRedirect from "@food/components/AuthRedirect";
import AdminLayout from "./AdminLayout";
import AdminPageLoader from "./AdminPageLoader";
import { getCurrentUser } from "@food/utils/auth";
import { canAccessFeatureSettings, canAccessSuperPowers } from "@food/utils/adminPermissions";
import { adminAPI } from "@/services/api";

const AdminHome = lazy(() => import("@food/pages/admin/AdminHome"));
const PointOfSale = lazy(() => import("@food/pages/admin/PointOfSale"));
const AdminProfile = lazy(() => import("@food/pages/admin/AdminProfile"));
const AdminSettings = lazy(() => import("@food/pages/admin/AdminSettings"));
const RefundTracking = lazy(() => import("@food/pages/admin/refunds/RefundTracking"));
const FoodApproval = lazy(() => import("@food/pages/admin/restaurant/FoodApproval"));
const OrdersPage = lazy(() => import("@food/pages/admin/orders/OrdersPage"));
const UserCarts = lazy(() => import("@food/pages/admin/orders/UserCarts"));
const OrderDetectDelivery = lazy(() => import("@food/pages/admin/OrderDetectDelivery"));
const Category = lazy(() => import("@food/pages/admin/categories/Category"));
const FeeSettings = lazy(() => import("@food/pages/admin/fee-settings/FeeSettings"));
const ReferralSettings = lazy(() => import("@food/pages/admin/referral-settings/ReferralSettings"));
const Referrals = lazy(() => import("@food/pages/admin/referral-settings/Referrals"));
// Restaurant Management
const ZoneSetup = lazy(() => import("@food/pages/admin/restaurant/ZoneSetup"));
const Cohorts = lazy(() => import("@food/pages/admin/restaurant/Cohorts"));
const Cities = lazy(() => import("@food/pages/admin/restaurant/Cities"));
const CityDetail = lazy(() => import("@food/pages/admin/restaurant/CityDetail"));
const AddZone = lazy(() => import("@food/pages/admin/restaurant/AddZone"));
const ViewZone = lazy(() => import("@food/pages/admin/restaurant/ViewZone"));
const AllZonesMap = lazy(() => import("@food/pages/admin/restaurant/AllZonesMap"));
const DeliveryBoyViewMap = lazy(() => import("@food/pages/admin/restaurant/DeliveryBoyViewMap"));
const RestaurantsList = lazy(() => import("@food/pages/admin/restaurant/RestaurantsList"));
const ProfileChangeRequests = lazy(() => import("@food/pages/admin/restaurant/ProfileChangeRequests"));
const AddRestaurant = lazy(() => import("@food/pages/admin/restaurant/AddRestaurant"));
const JoiningRequest = lazy(() => import("@food/pages/admin/restaurant/JoiningRequest"));
const UnregisteredRestaurants = lazy(() => import("@food/pages/admin/restaurant/UnregisteredRestaurants"));
const RestaurantCommission = lazy(() => import("@food/pages/admin/restaurant/RestaurantCommission"));
const RestaurantBilling = lazy(() => import("@food/pages/admin/restaurant/RestaurantBilling"));
const BalanceSheet = lazy(() => import("@food/pages/admin/finance/BalanceSheet"));
const RestaurantComplaints = lazy(() => import("@food/pages/admin/restaurant/RestaurantComplaints"));
const RestaurantReviews = lazy(() => import("@food/pages/admin/restaurant/RestaurantReviews"));
const RestaurantsBulkImport = lazy(() => import("@food/pages/admin/restaurant/RestaurantsBulkImport"));
const RestaurantsBulkExport = lazy(() => import("@food/pages/admin/restaurant/RestaurantsBulkExport"));
const SubscriptionSettings = lazy(() => import("@food/pages/admin/restaurant/SubscriptionSettings"));
const SubscriptionHistory = lazy(() => import("@food/pages/admin/restaurant/SubscriptionHistory"));
const RestaurantSettings = lazy(() => import("@food/pages/admin/restaurant/RestaurantSettings"));
// Food Management
const FoodsList = lazy(() => import("@food/pages/admin/foods/FoodsList"));
const MenuPhotoImport = lazy(() => import("@food/pages/admin/foods/MenuPhotoImport"));
const AddonsList = lazy(() => import("@food/pages/admin/addons/AddonsList"));
// Promotions Management
const Coupons = lazy(() => import("@food/pages/admin/Coupons"));
const Cuisines = lazy(() => import("@food/pages/admin/Cuisines"));
const Cashback = lazy(() => import("@food/pages/admin/Cashback"));
const Banners = lazy(() => import("@food/pages/admin/Banners"));
const PromotionalBanner = lazy(() => import("@food/pages/admin/PromotionalBanner"));
const OfferBanners = lazy(() => import("@food/pages/admin/OfferBanners"));
const TipManagement = lazy(() => import("@food/pages/admin/TipManagement"));
const SurgePricing = lazy(() => import("@food/pages/admin/SurgePricing"));
const PriceManagement = lazy(() => import("@food/pages/admin/PriceManagement"));
const AssignRider = lazy(() => import("@food/pages/admin/dispatch/AssignRider"));
const DispatchSettings = lazy(() => import("@food/pages/admin/dispatch/DispatchSettings"));

// Help & Support
const Chattings = lazy(() => import("@food/pages/admin/Chattings"));
const ContactMessages = lazy(() => import("@food/pages/admin/ContactMessages"));
const SafetyEmergencyReports = lazy(() => import("@food/pages/admin/SafetyEmergencyReports"));
// Customer Management
const Customers = lazy(() => import("@food/pages/admin/Customers"));
const SupportTickets = lazy(() => import("@food/pages/admin/SupportTickets"));
const AddFund = lazy(() => import("@food/pages/admin/wallet/AddFund"));
const Bonus = lazy(() => import("@food/pages/admin/wallet/Bonus"));
const LoyaltyPointReport = lazy(() => import("@food/pages/admin/loyalty-point/Report"));
const SubscribedMailList = lazy(() => import("@food/pages/admin/SubscribedMailList"));
const CodPayments = lazy(() => import("@food/pages/admin/settings/CodPayments"));
// Deliveryman Management
const DeliveryBoyCommission = lazy(() => import("@food/pages/admin/DeliveryBoyCommission"));
const DeliveryCashLimit = lazy(() => import("@food/pages/admin/DeliveryCashLimit"));
const CashLimitSettlement = lazy(() => import("@food/pages/admin/CashLimitSettlement"));
const DeliveryWithdrawal = lazy(() => import("@food/pages/admin/DeliveryWithdrawal"));
const DeliveryBoyWallet = lazy(() => import("@food/pages/admin/DeliveryBoyWallet"));
const DeliveryEmergencyHelp = lazy(() => import("@food/pages/admin/DeliveryEmergencyHelp"));
const DeliverySupportTickets = lazy(() => import("@food/pages/admin/DeliverySupportTickets"));
const OrderReassignmentRequests = lazy(() => import("@food/pages/admin/OrderReassignmentRequests"));
const JoinRequest = lazy(() => import("@food/pages/admin/delivery-partners/JoinRequest"));
const AddDeliveryman = lazy(() => import("@food/pages/admin/delivery-partners/AddDeliveryman"));
const DeliverymanList = lazy(() => import("@food/pages/admin/delivery-partners/DeliverymanList"));
const DeliveryLiveTracking = lazy(() => import("@food/pages/admin/delivery-partners/DeliveryLiveTracking"));
const DeliverymanReviews = lazy(() => import("@food/pages/admin/delivery-partners/DeliverymanReviews"));
const DeliverymanBonus = lazy(() => import("@food/pages/admin/delivery-partners/DeliverymanBonus"));
const EarningAddon = lazy(() => import("@food/pages/admin/delivery-partners/EarningAddon"));
const EarningAddonHistory = lazy(() => import("@food/pages/admin/delivery-partners/EarningAddonHistory"));
const DeliveryEarnings = lazy(() => import("@food/pages/admin/delivery-partners/DeliveryEarnings"));
const DutyLog = lazy(() => import("@food/pages/admin/delivery-partners/DutyLog"));
// Disbursement Management
// Report Management
const TransactionReport = lazy(() => import("@food/pages/admin/reports/TransactionReport"));
const EodReport = lazy(() => import("@food/pages/admin/reports/EodReport"));
const RestaurantEodReport = lazy(() => import("@food/pages/admin/reports/RestaurantEodReport"));
const CustomerWalletReport = lazy(() => import("@food/pages/admin/reports/CustomerWalletReport"));
const OnlinePaymentsReport = lazy(() => import("@food/pages/admin/reports/OnlinePaymentsReport"));
const ExpenseReport = lazy(() => import("@food/pages/admin/reports/ExpenseReport"));
const DisbursementReportRestaurants = lazy(() => import("@food/pages/admin/reports/DisbursementReportRestaurants"));
const DisbursementReportDeliverymen = lazy(() => import("@food/pages/admin/reports/DisbursementReportDeliverymen"));
const RegularOrderReport = lazy(() => import("@food/pages/admin/reports/RegularOrderReport"));
const CampaignOrderReport = lazy(() => import("@food/pages/admin/reports/CampaignOrderReport"));
const DeliveryPerformanceReport = lazy(() => import("@food/pages/admin/reports/DeliveryPerformanceReport"));
const PromoUsageReport = lazy(() => import("@food/pages/admin/reports/PromoUsageReport"));
const RestaurantReport = lazy(() => import("@food/pages/admin/reports/RestaurantReport"));
const FeedbackExperienceReport = lazy(() => import("@food/pages/admin/reports/FeedbackExperienceReport"));
const TaxReport = lazy(() => import("@food/pages/admin/reports/TaxReport"));
const PopularItemsReport = lazy(() => import("@food/pages/admin/reports/FoodReport"));
const CancellationReport = lazy(() => import("@food/pages/admin/reports/CancellationReport"));
const CustomerFunnelReport = lazy(() => import("@food/pages/admin/reports/CustomerFunnelReport"));
const InventoryReport = lazy(() => import("@food/pages/admin/reports/InventoryReport"));
// Transaction Management
const RestaurantWithdraws = lazy(() => import("@food/pages/admin/transactions/RestaurantWithdraws"));
const BankChangeRequests = lazy(() => import("@food/pages/admin/transactions/BankChangeRequests"));
const ChangeToWallet = lazy(() => import("@food/pages/admin/transactions/ChangeToWallet"));
const WithdrawMethod = lazy(() => import("@food/pages/admin/transactions/WithdrawMethod"));
// Employee Management
const EmployeeRole = lazy(() => import("@food/pages/admin/employees/EmployeeRole"));
const EmployeeList = lazy(() => import("@food/pages/admin/employees/EmployeeList"));
// Business Settings
const BusinessSetup = lazy(() => import("@food/pages/admin/settings/BusinessSetup"));
const FeatureSettings = lazy(() => import("@food/pages/admin/settings/FeatureSettings"));
const OrderPause = lazy(() => import("@food/pages/admin/settings/OrderPause"));
const FssaiCompliance = lazy(() => import("@food/pages/admin/restaurant/FssaiCompliance"));
const PowerScanning = lazy(() => import("@food/pages/admin/settings/PowerScanning"));
const EmailTemplate = lazy(() => import("@food/pages/admin/settings/EmailTemplate"));
const ThemeSettings = lazy(() => import("@food/pages/admin/settings/ThemeSettings"));
const Gallery = lazy(() => import("@food/pages/admin/settings/Gallery"));
const LoginSetup = lazy(() => import("@food/pages/admin/settings/LoginSetup"));
const TermsAndCondition = lazy(() => import("@food/pages/admin/settings/TermsAndCondition"));
const PrivacyPolicy = lazy(() => import("@food/pages/admin/settings/PrivacyPolicy"));
const AboutUs = lazy(() => import("@food/pages/admin/settings/AboutUs"));
const RefundPolicy = lazy(() => import("@food/pages/admin/settings/RefundPolicy"));
const ShippingPolicy = lazy(() => import("@food/pages/admin/settings/ShippingPolicy"));
const CancellationPolicy = lazy(() => import("@food/pages/admin/settings/CancellationPolicy"));
const ReactRegistration = lazy(() => import("@food/pages/admin/settings/ReactRegistration"));
const SupportCMS = lazy(() => import("@food/pages/admin/settings/SupportCMS"));

// System Settings
const ThirdParty = lazy(() => import("@food/pages/admin/system/ThirdParty"));
const FirebaseNotification = lazy(() => import("@food/pages/admin/system/FirebaseNotification"));
const OfflinePaymentSetup = lazy(() => import("@food/pages/admin/system/OfflinePaymentSetup"));
const JoinUsPageSetup = lazy(() => import("@food/pages/admin/system/JoinUsPageSetup"));
const AnalyticsScript = lazy(() => import("@food/pages/admin/system/AnalyticsScript"));
const AISetup = lazy(() => import("@food/pages/admin/system/AISetup"));
const AppWebSettings = lazy(() => import("@food/pages/admin/system/AppWebSettings"));
const NotificationChannels = lazy(() => import("@food/pages/admin/system/NotificationChannels"));
const NotificationBroadcast = lazy(() => import("@food/pages/admin/system/NotificationBroadcast"));
const AdminNotifications = lazy(() => import("@food/pages/admin/system/AdminNotifications"));
const LandingPageSettings = lazy(() => import("@food/pages/admin/system/LandingPageSettings"));
const PageMetaData = lazy(() => import("@food/pages/admin/system/PageMetaData"));
const ReactSite = lazy(() => import("@food/pages/admin/system/ReactSite"));
const CleanDatabase = lazy(() => import("@food/pages/admin/system/CleanDatabase"));
const AddonActivation = lazy(() => import("@food/pages/admin/system/AddonActivation"));
const LandingPageManagement = lazy(() => import("@food/pages/admin/system/LandingPageManagement"));
// import DiningManagement from "@food/pages/admin/system/DiningManagement");
// import DiningList from "@food/pages/admin/system/DiningList");
const EditRestaurant = lazy(() => import("@food/pages/admin/restaurant/EditRestaurant"));
const AdminLogin = lazy(() => import("@food/pages/admin/auth/AdminLogin"));
// AdminSignup is not routed: admin accounts are created by a super admin.
const AdminForgotPassword = lazy(() => import("@food/pages/admin/auth/AdminForgotPassword"));

function FeatureSettingsRouteGuard() {
  const adminUser = getCurrentUser("admin");
  if (!canAccessFeatureSettings(adminUser)) {
    return <Navigate to="/admin/food" replace />;
  }
  return <FeatureSettings />;
}

function SuperPowersRouteGuard({ children }) {
  const adminUser = getCurrentUser("admin");
  if (!canAccessSuperPowers(adminUser)) {
    return <Navigate to="/admin/food" replace />;
  }
  return children;
}

function UnregisteredRestaurantsRouteGuard() {
  const [loading, setLoading] = useState(true);
  const [isEnabled, setIsEnabled] = useState(true);

  useEffect(() => {
    const parseEnabled = (value, fallback = true) => {
      if (typeof value === "boolean") return value;
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true") return true;
        if (normalized === "false") return false;
      }
      if (typeof value === "number") {
        if (value === 1) return true;
        if (value === 0) return false;
      }
      return fallback;
    };

    const load = async () => {
      try {
        const res = await adminAPI.getPublicFeatureSettings();
        const rows = Array.isArray(res?.data?.data) ? res.data.data : [];
        const feature = rows.find((row) => row.key === "root_landing_and_unregistered_control");
        if (feature) {
          setIsEnabled(parseEnabled(feature.isEnabled, true));
        }
      } catch (_error) {
        // keep safe default (enabled) on API failure
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  if (loading) return <AdminPageLoader fullScreen />;
  if (!isEnabled) return <Navigate to="/admin/food/restaurants" replace />;
  return <UnregisteredRestaurants />;
}

export default function AdminRouter() {
  useFreshAdminBuild();
  // Safely enforce light mode for the Admin app to prevent User dark mode bleeding
  useEffect(() => {
    document.documentElement.classList.remove("dark");
    return () => {
      const savedTheme = localStorage.getItem("appTheme") || "light";
      if (savedTheme === "dark") {
        document.documentElement.classList.add("dark");
      }
    };
  }, []);

  return (
    <Suspense fallback={<AdminPageLoader fullScreen />}>
      <Routes>
        {/* Admin Auth Routes */}
        <Route path="login" element={<AuthRedirect module="admin"><AdminLogin /></AuthRedirect>} />
        <Route path="forgot-password" element={<AuthRedirect module="admin"><AdminForgotPassword /></AuthRedirect>} />
        {/* No self sign-up for admins (accounts come from Sub Admins); the old
            page called an API that does not exist. */}
        <Route path="signup" element={<Navigate to="/admin/login" replace />} />

        {/* Protected Routes - With Layout */}
        <Route
          element={
            <ProtectedRoute>
              <AdminLayout />
            </ProtectedRoute>
          }
        >
          {/* Default Admin Redirect */}
          <Route path="/" element={<Navigate to="food" replace />} />

          {/* FOOD ADMIN - All food related routes nested here */}
          <Route path="food/*">
            <Route index element={<AdminHome />} />
            <Route path="point-of-sale" element={<PointOfSale />} />
            <Route path="profile" element={<AdminProfile />} />
            <Route path="settings" element={<AdminSettings />} />
            
            {/* ORDER MANAGEMENT */}
            <Route path="orders/all" element={<OrdersPage statusKey="all" />} />
            <Route path="orders/scheduled" element={<Navigate to="/admin/food/orders/pending" replace />} />
            <Route path="orders/pending" element={<OrdersPage statusKey="pending" />} />
            <Route path="orders/accepted" element={<Navigate to="/admin/food/orders/processing" replace />} />
            <Route path="orders/processing" element={<OrdersPage statusKey="processing" />} />
            <Route path="orders/in-progress" element={<OrdersPage statusKey="in-progress" />} />
            <Route path="orders/food-on-the-way" element={<OrdersPage statusKey="food-on-the-way" />} />
            <Route path="orders/delivered" element={<OrdersPage statusKey="delivered" />} />
            <Route path="orders/canceled" element={<OrdersPage statusKey="canceled" />} />
            <Route path="orders/restaurant-cancelled" element={<OrdersPage statusKey="restaurant-cancelled" />} />
            <Route path="orders/payment-failed" element={<OrdersPage statusKey="payment-failed" />} />
            <Route path="orders/refunded" element={<OrdersPage statusKey="refunded" />} />
            <Route path="orders/offline-payments" element={<OrdersPage statusKey="offline-payments" />} />
            <Route path="orders/user-carts" element={<UserCarts />} />
            <Route path="order-detect-delivery" element={<OrderDetectDelivery />} />
            <Route path="order-refunds" element={<RefundTracking />} />
            <Route path="order-refunds/new" element={<RefundTracking />} />

            {/* RESTAURANT MANAGEMENT */}
            <Route path="zone-setup" element={<ZoneSetup />} />
            <Route path="cohorts" element={<Cohorts />} />
            <Route path="cities" element={<Cities />} />
            <Route path="cities/:id" element={<CityDetail />} />
            <Route path="zone-setup/map" element={<AllZonesMap />} />
            <Route path="zone-setup/delivery-boy-view" element={<DeliveryBoyViewMap />} />
            <Route path="zone-setup/add" element={<AddZone />} />
            <Route path="zone-setup/edit/:id" element={<AddZone />} />
            <Route path="zone-setup/view/:id" element={<ViewZone />} />
            <Route path="food-approval" element={<FoodApproval />} />
            <Route path="restaurants" element={<RestaurantsList />} />
            <Route path="restaurant-changes" element={<ProfileChangeRequests />} />
            <Route path="restaurants/add" element={<AddRestaurant />} />
            <Route path="restaurants/edit/:id" element={<EditRestaurant />} />
            <Route path="restaurants/joining-request" element={<JoiningRequest />} />
            <Route path="restaurants/unregistered" element={<UnregisteredRestaurantsRouteGuard />} />
            <Route path="restaurants/commission" element={<RestaurantCommission />} />
            <Route path="restaurants/billing" element={<RestaurantBilling />} />
            <Route path="restaurants/complaints" element={<RestaurantComplaints />} />
            <Route path="restaurants/fssai" element={<FssaiCompliance />} />
            <Route path="restaurants/reviews" element={<RestaurantReviews />} />
            <Route path="restaurants/bulk-import" element={<RestaurantsBulkImport />} />
            <Route path="restaurants/bulk-export" element={<RestaurantsBulkExport />} />
            <Route path="restaurants/settings" element={<RestaurantSettings />} />
            <Route path="restaurants/subscription-settings" element={<SubscriptionSettings />} />
            <Route path="restaurants/subscription-history" element={<SubscriptionHistory />} />

            {/* FOOD & CATEGORY MANAGEMENT */}
            <Route path="categories" element={<Category />} />
            <Route path="fee-settings" element={<FeeSettings />} />
            <Route path="referral-settings" element={<ReferralSettings />} />
            <Route path="referrals" element={<Referrals />} />
            <Route path="foods" element={<FoodsList />} />
            <Route path="foods/menu-photos" element={<MenuPhotoImport />} />
            <Route path="food/list" element={<FoodsList />} />
            <Route path="addons" element={<AddonsList />} />

            {/* PROMOTIONS, CUSTOMERS, DELIVERYMEN, etc. */}
            {/* Campaigns are coupons here: Coupons can invite chosen restaurants. */}
            <Route path="campaigns/basic" element={<Navigate to="/admin/food/coupons" replace />} />
            <Route path="campaigns/food" element={<Navigate to="/admin/food/coupons" replace />} />
            <Route path="coupons" element={<Coupons />} />
            <Route path="cuisines" element={<Cuisines />} />
            <Route path="cashback" element={<Cashback />} />
            <Route path="banners" element={<Banners />} />
            <Route path="promotional-banner" element={<PromotionalBanner />} />
            <Route path="offer-banners" element={<OfferBanners />} />
            <Route path="tip-management" element={<TipManagement />} />
            <Route path="surge-pricing" element={<SurgePricing />} />
            <Route path="price-management" element={<PriceManagement />} />
            <Route path="dispatch/assign" element={<AssignRider />} />
            <Route path="dispatch/settings" element={<DispatchSettings />} />
            {/* Ads are promotional banners (home, or paid slots on the order tracking page). */}
            <Route path="advertisement" element={<Navigate to="/admin/food/promotional-banner" replace />} />
            <Route path="advertisement/new" element={<Navigate to="/admin/food/promotional-banner" replace />} />
            <Route path="advertisement/requests" element={<Navigate to="/admin/food/promotional-banner" replace />} />
            
            <Route path="chattings" element={<Chattings />} />
            <Route path="contact-messages" element={<ContactMessages />} />
            <Route path="safety-emergency-reports" element={<SafetyEmergencyReports />} />
            
            <Route path="customers" element={<Customers />} />
            <Route path="cod-payments" element={<CodPayments />} />
            <Route path="support-tickets" element={<SupportTickets />} />
            <Route path="wallet/add-fund" element={<AddFund />} />
            <Route path="wallet/bonus" element={<Bonus />} />
            <Route path="loyalty-point/report" element={<LoyaltyPointReport />} />
            <Route path="subscribed-mail-list" element={<SubscribedMailList />} />

            <Route path="delivery-boy-commission" element={<DeliveryBoyCommission />} />
            <Route path="delivery-cash-limit" element={<DeliveryCashLimit />} />
            <Route path="cash-limit-settlement" element={<CashLimitSettlement />} />
            <Route path="delivery-withdrawal" element={<DeliveryWithdrawal />} />
            <Route path="delivery-boy-wallet" element={<DeliveryBoyWallet />} />
            <Route path="delivery-emergency-help" element={<DeliveryEmergencyHelp />} />
            <Route path="delivery-support-tickets" element={<DeliverySupportTickets />} />
            <Route path="delivery-order-reassignment-requests" element={<OrderReassignmentRequests />} />
            <Route path="delivery-partners" element={<DeliverymanList />} />
            <Route path="delivery-partners/add" element={<AddDeliveryman />} />
            <Route path="delivery-partners/live-tracking" element={<DeliveryLiveTracking />} />
            <Route path="delivery-partners/join-request" element={<JoinRequest />} />
            <Route path="delivery-partners/reviews" element={<DeliverymanReviews />} />
            <Route path="delivery-partners/bonus" element={<DeliverymanBonus />} />
            <Route path="delivery-partners/earning-addon" element={<EarningAddon />} />
            <Route path="delivery-partners/earning-addon-history" element={<EarningAddonHistory />} />
            <Route path="delivery-partners/earnings" element={<DeliveryEarnings />} />
            <Route path="delivery-partners/duty-log" element={<DutyLog />} />
            {/* The old Rider Cohorts page; cohorts now live under their own menu. */}
            <Route path="delivery-partners/cohorts" element={<Navigate to="/admin/food/cohorts" replace />} />

            {/* REPORTS & SETTINGS */}
            <Route path="transaction-report" element={<TransactionReport />} />
            <Route path="transaction-report/online-payments" element={<OnlinePaymentsReport />} />
            <Route path="order-report/eod" element={<EodReport />} />
            <Route path="order-report/restaurant-eod" element={<RestaurantEodReport />} />
            <Route path="customer-report/wallet" element={<CustomerWalletReport />} />
            <Route path="expense-report" element={<ExpenseReport />} />
            <Route path="disbursement-report/restaurants" element={<DisbursementReportRestaurants />} />
            <Route path="disbursement-report/deliverymen" element={<DisbursementReportDeliverymen />} />
            <Route path="order-report/regular" element={<RegularOrderReport />} />
            <Route path="order-report/campaign" element={<CampaignOrderReport />} />
            <Route path="order-report/delivery-performance" element={<DeliveryPerformanceReport />} />
            <Route path="order-report/promo-usage" element={<PromoUsageReport />} />
            <Route path="restaurant-report" element={<RestaurantReport />} />
            <Route path="customer-report/feedback-experience" element={<FeedbackExperienceReport />} />
            <Route path="customer-report/funnel" element={<CustomerFunnelReport />} />
            <Route path="tax-report" element={<TaxReport />} />
            <Route path="popular-items-report" element={<PopularItemsReport />} />
            <Route path="cancellation-report" element={<CancellationReport />} />
            <Route path="inventory-report" element={<InventoryReport />} />
            {/* The Tax Report already covers GST per restaurant. */}
            <Route path="restaurant-vat-report" element={<Navigate to="/admin/food/tax-report" replace />} />
            
            <Route path="restaurant-withdraws" element={<RestaurantWithdraws />} />
            <Route path="bank-change-requests" element={<BankChangeRequests />} />
            <Route path="change-to-wallet" element={<ChangeToWallet />} />
            <Route path="balance-sheet" element={<BalanceSheet />} />
            <Route path="withdraw-method" element={<WithdrawMethod />} />
            
            <Route path="employee-role" element={<EmployeeRole />} />
            <Route path="employees" element={<EmployeeList />} />
            {/* Admins are created as sub admins on the Employees page. */}
            <Route path="employees/add" element={<Navigate to="/admin/food/employees" replace />} />

            {/* SYSTEM & BUSINESS SETTINGS */}
            <Route path="business-setup" element={<BusinessSetup />} />
            <Route path="order-pause" element={<OrderPause />} />
            <Route path="feature-settings" element={<FeatureSettingsRouteGuard />} />
            <Route path="power-scanning" element={<SuperPowersRouteGuard><PowerScanning /></SuperPowersRouteGuard>} />
            <Route path="email-template" element={<EmailTemplate />} />
            <Route path="theme-settings" element={<ThemeSettings />} />
            <Route path="gallery" element={<Gallery />} />
            <Route path="login-setup" element={<LoginSetup />} />
            
            {/* PAGES & SOCIAL MEDIA */}
            <Route path="pages-social-media/terms" element={<TermsAndCondition />} />
            <Route path="pages-social-media/privacy" element={<PrivacyPolicy />} />
            <Route path="pages-social-media/support" element={<SupportCMS />} />
            <Route path="pages-social-media/about" element={<AboutUs />} />
            <Route path="pages-social-media/refund" element={<RefundPolicy />} />
            <Route path="pages-social-media/shipping" element={<ShippingPolicy />} />
            <Route path="pages-social-media/cancellation" element={<CancellationPolicy />} />
            <Route path="pages-social-media/react-registration" element={<ReactRegistration />} />

            <Route path="3rd-party-configurations" element={<ThirdParty />} />
            <Route path="3rd-party-configurations/firebase" element={<FirebaseNotification />} />
            <Route path="3rd-party-configurations/offline-payment" element={<OfflinePaymentSetup />} />
            <Route path="3rd-party-configurations/join-us" element={<JoinUsPageSetup />} />
            <Route path="3rd-party-configurations/analytics" element={<AnalyticsScript />} />
            <Route path="3rd-party-configurations/ai" element={<AISetup />} />
            <Route path="app-web-settings" element={<AppWebSettings />} />
            <Route path="notifications" element={<AdminNotifications />} />
            <Route path="broadcast-notification" element={<NotificationBroadcast />} />
            <Route path="notification-channels" element={<NotificationChannels />} />
            <Route path="landing-page-settings/admin" element={<LandingPageSettings type="admin" />} />
            <Route path="landing-page-settings/react" element={<LandingPageSettings type="react" />} />
            <Route path="page-meta-data" element={<PageMetaData />} />
            <Route path="react-site" element={<ReactSite />} />
            <Route path="clean-database" element={<CleanDatabase />} />
            <Route path="addon-activation" element={<AddonActivation />} />
            <Route path="hero-banner-management" element={<LandingPageManagement />} />
            {/* <Route path="dining-management" element={<DiningManagement />} /> */}
            {/* <Route path="dining-list" element={<DiningList />} /> */}
          </Route>

          {/* TAXI ADMIN - Placeholder for future implementation */}
          <Route path="taxi/*" element={<div className="p-8 text-center text-gray-500 bg-white min-h-[50vh] flex items-center justify-center border rounded-xl m-4">Taxi Administration - Coming Soon</div>} />

          {/* QUICK COMMERCE ADMIN - Placeholder for future implementation */}
          <Route path="quick-commerce/*" element={<div className="p-8 text-center text-gray-500 bg-white min-h-[50vh] flex items-center justify-center border rounded-xl m-4">Quick Commerce Administration - Coming Soon</div>} />
        </Route>

        {/* Redirect unknown admin routes to food admin */}
        <Route path="*" element={<Navigate to="/admin/food" replace />} />
      </Routes>
    </Suspense>
  );
}
