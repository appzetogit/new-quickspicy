/**
 * API layer - auth connected to new backend; rest stubbed for UI compatibility.
 */

import apiClient from "./axios.js";
import { API_BASE_URL, API_ENDPOINTS } from "./config.js";
import * as authService from "./auth.js";
import { resolveMediaUrl } from "../../shared/utils/mediaUrl.js";

const stub = () =>
  Promise.resolve({
    data: { success: false, message: "Backend not connected", data: null },
    status: 200,
    statusText: "OK",
    headers: {},
    config: {},
  });

/** Search API - unified search for user app */
export const searchAPI = {
  unifiedSearch: (params = {}) =>
    apiClient.get("/food/search/unified", { params }),
  getAdminCategories: (params = {}) =>
    apiClient.get("/food/search/categories/admin", { params }),
  /** Type-ahead: { query, seeAll, varieties, restaurants, categories, noResults }. params: q, lat, lng, ... */
  suggest: (params = {}, config = {}) =>
    apiClient.get("/food/search/suggest", { params, ...config }),
  /** Restaurants serving an available dish matching q. params: q, lat, lng, exact, openOnly, sortBy, page, limit, ... */
  dishRestaurants: (params = {}, config = {}) =>
    apiClient.get("/food/search/restaurants", { params, ...config }),
};

const createStubAPI = () =>
  new Proxy(
    {},
    {
      get(_, prop) {
        return () => stub();
      },
    },
  );

export default apiClient;
export { API_ENDPOINTS };

/** Resolve FCM token for logout without importing firebaseMessaging at top-level (avoids circular deps). */
async function resolveLogoutFcmToken(moduleName) {
  // Prefer full resolver (Flutter + cache + live web getToken) when available.
  try {
    const { resolveDeviceFcmToken } = await import(
      "../../modules/Food/utils/firebaseMessaging.js"
    );
    if (typeof resolveDeviceFcmToken === "function") {
      return await resolveDeviceFcmToken(moduleName);
    }
  } catch {
    // Fall through to cache/Flutter-only path.
  }

  const cacheKey = `fcm_web_registered_token_${moduleName}`;
  if (typeof window === "undefined") {
    return { token: null, platform: "web" };
  }

  if (window.flutter_inappwebview) {
    const handlerNames = ["getFcmToken", "getFCMToken", "getPushToken", "getFirebaseToken"];
    for (const handlerName of handlerNames) {
      try {
        const t = await window.flutter_inappwebview.callHandler(handlerName, {
          module: moduleName,
        });
        if (t && typeof t === "string" && t.trim().length > 20) {
          return { token: t.trim(), platform: "mobile" };
        }
      } catch {
        // Try next handler.
      }
    }
  }

  const cached =
    typeof localStorage !== "undefined" ? localStorage.getItem(cacheKey) : null;
  return {
    token: cached && cached.length > 20 ? cached : null,
    platform: "web",
  };
}

// Stub for non-auth endpoints so we don't hit backend for unimplemented routes (avoids 404s and extra calls).
// Auth is done via authAPI/authService which use apiClient directly.
const emptyDataStub = () =>
  Promise.resolve({
    data: { success: false, data: null },
    status: 200,
    statusText: "OK",
    headers: {},
    config: {},
  });

/** Single in-flight + short cache for user /auth/me to collapse duplicate page-load calls. */
let userMeInFlight = null;
let userMeCached = null;
let userMeCacheTime = 0;
const USER_ME_CACHE_MS = 3000;

const clearUserMeCache = () => {
  userMeInFlight = null;
  userMeCached = null;
  userMeCacheTime = 0;
};

const getUserMeOnce = (force = false) => {
  const now = Date.now();
  if (!force && userMeCached && now - userMeCacheTime < USER_ME_CACHE_MS) {
    return Promise.resolve(userMeCached);
  }
  if (!userMeInFlight) {
    userMeInFlight = authService
      .getMe("user")
      .then((res) => {
        userMeCached = res;
        userMeCacheTime = Date.now();
        return res;
      })
      .finally(() => {
        userMeInFlight = null;
      });
  }
  return userMeInFlight;
};

export const api = {
  get: (_url, _config) => emptyDataStub(),
  post: (_url, _data, _config) => emptyDataStub(),
  put: (_url, _data, _config) => emptyDataStub(),
  patch: (_url, _data, _config) => emptyDataStub(),
  delete: (_url, _config) => emptyDataStub(),
};

/** Auth API - user OTP + admin login via new backend */
export const authAPI = {
  sendOTP: (phone, _purpose = "login", _email = null) => {
    if (!phone) return Promise.reject(new Error("Phone is required"));
    return authService.requestUserOtp(phone);
  },
  verifyOTP: (
    phone,
    otp,
    _purpose,
    _name,
    _email,
    _role,
    _password,
    _referralCode,
    fcmToken = null,
    platform = "web",
  ) => {
    if (!phone || !otp)
      return Promise.reject(new Error("Phone and OTP are required"));
    return authService.verifyUserOtp(
      phone,
      otp,
      _referralCode,
      _name,
      fcmToken,
      platform,
    );
  },
  getCurrentUser: () => getUserMeOnce(),
  refreshToken: (token) => authService.refreshToken(token),
  logout: (refreshToken, fcmToken = null, platform = "web") => {
    clearUserMeCache();
    const token =
      refreshToken ||
      (typeof localStorage !== "undefined"
        ? localStorage.getItem("user_refreshToken")
        : null);
    return authService.logout(token, fcmToken, platform);
  },
};

export const supportAPI = {
  createTicket: (body) =>
    apiClient.post("/food/user/support/ticket", body ?? {}, {
      contextModule: "user",
    }),
  getMyTickets: (params = {}) =>
    apiClient.get("/food/user/support/my-tickets", {
      params,
      contextModule: "user",
    }),
  getSupportTicketsAdmin: (params = {}) =>
    apiClient.get("/food/admin/support-tickets", {
      params,
      contextModule: "admin",
    }),
  getFoodSupportTicketStats: (params = {}) =>
    apiClient.get("/food/admin/support-tickets/stats", {
      params,
      contextModule: "admin",
    }),
  updateSupportTicketAdmin: (id, body = {}) =>
    apiClient.patch(`/food/admin/support-tickets/${String(id)}`, body ?? {}, {
      contextModule: "admin",
    }),
  /** One ticket with its status history. source: 'user' | 'restaurant'. */
  getSupportTicketAdmin: (id, source = "user") =>
    apiClient.get(`/food/admin/support-tickets/${String(id)}`, {
      params: { source },
      contextModule: "admin",
    }),
};

/**
 * Support chat. The same endpoints serve every role -- the server decides who
 * you are from the token and will not hand back a thread you are not in -- so
 * there is one group rather than one per app.
 */
export const chatAPI = {
  listConversations: (params = {}, config = {}) =>
    apiClient.get("/food/chat/conversations", { params, ...config }),
  getHistory: (params = {}, config = {}) =>
    apiClient.get("/food/chat/messages", { params, ...config }),
  // Uploaded before the message exists, so a slow upload does not hold the
  // composer and a failed one loses nothing but itself.
  uploadAttachment: (file, config = {}) => {
    const form = new FormData()
    form.append("file", file)
    return apiClient.post("/food/chat/attachments", form, config)
  },
  sendMessage: (body = {}, config = {}) =>
    apiClient.post("/food/chat/messages", body ?? {}, config),
  createConversation: (body = {}, config = {}) =>
    apiClient.post("/food/chat/conversations", body ?? {}, config),
  setStatus: (conversationId, status, config = {}) =>
    apiClient.patch(
      `/food/chat/conversations/${String(conversationId)}/status`,
      { status },
      config,
    ),
  // Support only: every Open / In progress / Resolved / Flag change, oldest first.
  statusHistory: (conversationId, config = {}) =>
    apiClient.get(`/food/chat/conversations/${String(conversationId)}/status-history`, config),
  // Only ever to the caller or to nobody -- the server refuses anything else.
  assign: (conversationId, assign = true, config = {}) =>
    apiClient.patch(
      `/food/chat/conversations/${String(conversationId)}/assign`,
      { assign },
      config,
    ),
  unreadCount: (config = {}) => apiClient.get("/food/chat/unread-count", config),
  markRead: (conversationId, config = {}) =>
    apiClient.patch(
      `/food/chat/conversations/${String(conversationId)}/read`,
      {},
      config,
    ),
};

export const notificationAPI = {
  getInbox: (params = {}, config = {}) =>
    apiClient.get("/food/notifications/inbox", {
      params,
      ...config,
    }),
  markAsRead: (id, config = {}) =>
    apiClient.patch(`/food/notifications/${String(id)}/read`, {}, config),
  dismiss: (id, config = {}) =>
    apiClient.delete(`/food/notifications/${String(id)}`, config),
  dismissAll: (config = {}) =>
    apiClient.delete("/food/notifications/inbox/all", config),
};

/**
 * Offer banner create/update share a body shape, and both have to go as
 * multipart because of the image. Blank dates are sent as empty strings rather
 * than skipped: on an edit, omitting the field would leave the old date in
 * place, and "no end date" has to be expressible.
 */
const buildOfferBannerFormData = ({ file, title, ctaLink, startDate, endDate, zoneId } = {}) => {
  const formData = new FormData();
  if (file) formData.append("file", file);
  formData.append("title", String(title ?? ""));
  formData.append("ctaLink", String(ctaLink ?? ""));
  formData.append("startDate", String(startDate ?? ""));
  formData.append("endDate", String(endDate ?? ""));
  // Empty means every zone. Sent rather than skipped so an edit can clear it.
  formData.append("zoneId", String(zoneId ?? ""));
  return formData;
};

/** Admin API - new backend only (GET /auth/me, PATCH /auth/admin/profile, POST /auth/admin/change-password) */
export const adminAPI = {
  /** Web push for this admin's browser: approval / withdrawal alerts. */
  saveFcmToken: (token) =>
    apiClient.post(
      "/fcm-tokens/save",
      { token: String(token), platform: "web" },
      { contextModule: "admin" },
    ),
  getSidebarBadges: () =>
    apiClient.get("/food/admin/sidebar-badges", { contextModule: "admin" }),
  login: (email, password) => authService.adminLogin(email, password),
  /** POST /auth/admin/forgot-password/request-otp – only accepts registered admin email */
  requestForgotPasswordOtp: (email) =>
    apiClient.post("/auth/admin/forgot-password/request-otp", {
      email: String(email || "")
        .trim()
        .toLowerCase(),
    }),
  /** POST /auth/admin/forgot-password/reset – verify OTP and set new password in one call */
  resetPasswordWithOtp: (email, otp, newPassword) =>
    apiClient.post("/auth/admin/forgot-password/reset", {
      email: String(email || "")
        .trim()
        .toLowerCase(),
      otp: String(otp || "").replace(/\D/g, ""),
      newPassword: String(newPassword || ""),
    }),
  /** Raw /auth/me for admin (e.g. navbar). For Profile & Settings use getAdminProfile. */
  getCurrentAdmin: () => authService.getMe("admin"),
  /** Single API for admin profile: GET /auth/me, returns { data: { admin } }. Use on Profile & Settings only. */
  getAdminProfile: () =>
    authService.getMe("admin").then((res) => {
      const user =
        res?.data?.data?.user ??
        res?.data?.user ??
        res?.data?.data ??
        res?.data;
      return { data: { data: { admin: user }, admin: user } };
    }),
  /** PATCH /auth/admin/profile. Body: name?, phone?, profileImage? */
  updateAdminProfile: (body) =>
    apiClient.patch("/auth/admin/profile", body ?? {}, {
      contextModule: "admin",
    }),
  /** POST /auth/admin/change-password */
  changePassword: (currentPassword, newPassword) =>
    apiClient.post(
      "/auth/admin/change-password",
      { currentPassword, newPassword },
      { contextModule: "admin" },
    ),
  logout: async (refreshToken) => {
    const token =
      refreshToken ||
      (typeof localStorage !== "undefined"
        ? localStorage.getItem("admin_refreshToken")
        : null);
    const { token: fcmToken, platform } = await resolveLogoutFcmToken("admin");
    return authService.logout(token, fcmToken, platform);
  },
  // Restaurant approvals and join requests
  getPendingRestaurants: () =>
    apiClient.get("/food/admin/restaurants/pending", {
      contextModule: "admin",
    }),
  getUnregisteredRestaurants: () =>
    apiClient.get("/food/admin/restaurants/unregistered", {
      contextModule: "admin",
    }),
  deleteUnregisteredRestaurant: (id) =>
    apiClient.delete(`/food/admin/restaurants/unregistered/${id}`, {
      contextModule: "admin",
    }),
  /** List restaurant complaints (admin). */
  getRestaurantComplaints: (params = {}) =>
    apiClient.get("/food/admin/restaurants/complaints", {
      params,
      contextModule: "admin",
    }),
  getRestaurantComplaintStats: (params = {}) =>
    apiClient.get("/food/admin/restaurants/complaints/stats", {
      params,
      contextModule: "admin",
    }),
  updateRestaurantComplaint: (id, body) =>
    apiClient.patch(`/food/admin/restaurants/complaints/${id}`, body, {
      contextModule: "admin",
    }),
  /** Global universal search (admin). */
  globalSearch: (query) =>
    apiClient.get("/food/admin/global-search", {
      params: { query },
      contextModule: "admin",
    }),
  approveRestaurant: (id) =>
    apiClient.patch(
      `/food/admin/restaurants/${id}/approve`,
      {},
      {
        contextModule: "admin",
      },
    ),
  rejectRestaurant: (id, reason) =>
    apiClient.patch(
      `/food/admin/restaurants/${id}/reject`,
      { reason },
      { contextModule: "admin" },
    ),
  /** Delivery partner join requests - uses /food/admin/delivery/* (new backend API) */
  getDeliveryPartnerJoinRequests: (params) =>
    apiClient.get("/food/admin/delivery/join-requests", {
      params,
      contextModule: "admin",
    }),
  getRestaurantSubscriptionSettings: () =>
    apiClient.get("/food/admin/restaurant-subscription-settings", {
      contextModule: "admin",
    }),
  getRestaurantOrderAcceptanceSettings: () =>
    apiClient.get("/food/admin/restaurant-settings/order-acceptance", {
      contextModule: "admin",
    }),
  updateRestaurantOrderAcceptanceSettings: (body = {}) =>
    apiClient.patch("/food/admin/restaurant-settings/order-acceptance", body ?? {}, {
      contextModule: "admin",
    }),
  getRestaurantSubscriptionHistory: (params = {}) =>
    apiClient.get("/food/admin/restaurant-subscriptions/history", {
      params,
      contextModule: "admin",
    }),
  updateRestaurantSubscriptionSettings: (body) =>
    apiClient.patch("/food/admin/restaurant-subscription-settings", body, {
      contextModule: "admin",
    }),
  /** Calendar-month postpaid subscription billing */
  getSubscriptionInvoicesAdmin: (params = {}) =>
    apiClient.get("/food/admin/restaurant-subscriptions/invoices", {
      params,
      contextModule: "admin",
    }),
  getSubscriptionInvoiceAdmin: (invoiceId) =>
    apiClient.get(`/food/admin/restaurant-subscriptions/invoices/${String(invoiceId)}`, {
      contextModule: "admin",
    }),
  getSubscriptionBillingSummary: (params = {}) =>
    apiClient.get("/food/admin/restaurant-subscriptions/summary", {
      params,
      contextModule: "admin",
    }),
  getRestaurantSubscriptionOverviewAdmin: (restaurantId) =>
    apiClient.get(`/food/admin/restaurant-subscriptions/restaurants/${String(restaurantId)}/overview`, {
      contextModule: "admin",
    }),
  deductInvoiceFromWallet: (invoiceId, body = {}) =>
    apiClient.post(`/food/admin/restaurant-subscriptions/invoices/${String(invoiceId)}/deduct-wallet`, body, {
      contextModule: "admin",
    }),
  markInvoicePaid: (invoiceId, body = {}) =>
    apiClient.post(`/food/admin/restaurant-subscriptions/invoices/${String(invoiceId)}/mark-paid`, body, {
      contextModule: "admin",
    }),
  waiveInvoice: (invoiceId, body = {}) =>
    apiClient.post(`/food/admin/restaurant-subscriptions/invoices/${String(invoiceId)}/waive`, body, {
      contextModule: "admin",
    }),
  adjustInvoice: (invoiceId, body = {}) =>
    apiClient.post(`/food/admin/restaurant-subscriptions/invoices/${String(invoiceId)}/adjust`, body, {
      contextModule: "admin",
    }),
  runSubscriptionBilling: (billingMonth) =>
    apiClient.post("/food/admin/restaurant-subscriptions/run-billing", { billingMonth }, {
      contextModule: "admin",
    }),
  exportSubscriptionInvoices: (params = {}) =>
    apiClient.get("/food/admin/restaurant-subscriptions/invoices/export", {
      params,
      responseType: "blob",
      contextModule: "admin",
    }),
  getFeatureSettings: () =>
    apiClient.get("/food/admin/feature-settings", {
      contextModule: "admin",
    }),
  getPublicFeatureSettings: (config = {}) =>
    publicConfigGetOnce("/food/admin/feature-settings/public", {
      contextModule: "user",
      ...config,
    }),
  updateFeatureSetting: (key, body) =>
    apiClient.patch(`/food/admin/feature-settings/${String(key)}`, body ?? {}, {
      contextModule: "admin",
    }),
  getSubAdmins: (params = {}) =>
    apiClient.get("/food/admin/sub-admins", { params, contextModule: "admin" }),
  createSubAdmin: (body = {}) =>
    apiClient.post("/food/admin/sub-admins", body ?? {}, { contextModule: "admin" }),
  getSubAdminById: (id) =>
    apiClient.get(`/food/admin/sub-admins/${String(id)}`, { contextModule: "admin" }),
  updateSubAdmin: (id, body = {}) =>
    apiClient.patch(`/food/admin/sub-admins/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  updateSubAdminPermissions: (id, permissions = {}) =>
    apiClient.patch(
      `/food/admin/sub-admins/${String(id)}/permissions`,
      { permissions },
      { contextModule: "admin" },
    ),
  updateSubAdminStatus: (id, isActive) =>
    apiClient.patch(
      `/food/admin/sub-admins/${String(id)}/status`,
      { isActive: Boolean(isActive) },
      { contextModule: "admin" },
    ),
  deleteSubAdmin: (id) =>
    apiClient.delete(`/food/admin/sub-admins/${String(id)}`, { contextModule: "admin" }),
  getSubAdminPermissionCatalog: () =>
    apiClient.get("/food/admin/sub-admins/permission-catalog", { contextModule: "admin" }),
  /** Each busy rider's current order and where they are heading (live tracking map) */
  getRiderActiveOrders: () =>
    apiClient.get("/food/admin/delivery/active-orders", { contextModule: "admin" }),
  /** List approved delivery partners (Deliveryman List page) */
  getDeliveryPartners: (params) =>
    apiClient.get("/food/admin/delivery/partners", {
      params,
      contextModule: "admin",
    }),
  getDeliverymanReviews: (params = {}) =>
    apiClient.get("/food/admin/delivery/reviews", {
      params,
      contextModule: "admin",
    }),
  getContactMessages: (params = {}) =>
    apiClient.get("/food/admin/contact-messages", {
      params,
      contextModule: "admin",
    }),
  /** Dashboard summary stats (admin home) */
  getDashboardStats: (params = {}) =>
    apiClient.get("/food/admin/dashboard-stats", {
      params,
      contextModule: "admin",
    }),
  /** List restaurant withdrawal requests (admin). */
  getWithdrawals: (params = {}) =>
    apiClient.get("/food/admin/withdrawals", {
      params,
      contextModule: "admin",
    }),
  /** Update status of a withdrawal request. */
  updateWithdrawalStatus: (id, body) =>
    apiClient.patch(`/food/admin/withdrawals/${id}`, body, {
      contextModule: "admin",
    }),
  /** List delivery withdrawal requests (admin). */
  getDeliveryWithdrawals: (params = {}) =>
    apiClient.get("/food/admin/delivery/withdrawals", {
      params,
      contextModule: "admin",
    }),
  /** Update status of a delivery withdrawal request. */
  updateDeliveryWithdrawalStatus: (id, body) =>
    apiClient.patch(`/food/admin/delivery/withdrawals/${id}`, body, {
      contextModule: "admin",
    }),
  /** Delivery withdrawal aliases */
  getDeliveryWithdrawalRequests: (params) => adminAPI.getDeliveryWithdrawals(params),
  approveDeliveryWithdrawal: (id) => adminAPI.updateDeliveryWithdrawalStatus(id, { status: "approved" }),
  rejectDeliveryWithdrawal: (id, reason) => adminAPI.updateDeliveryWithdrawalStatus(id, { status: "rejected", rejectionReason: reason }),
  // Aliases for RestaurantWithdraws page
  getWithdrawalRequests: (params) => adminAPI.getWithdrawals(params),
  approveWithdrawalRequest: (id) => adminAPI.updateWithdrawalStatus(id, { status: "approved" }),
  rejectWithdrawalRequest: (id, reason) => adminAPI.updateWithdrawalStatus(id, { status: "rejected", rejectionReason: reason }),
  /** Delivery boy wallets (stub until backend implements - returns empty so list still loads) */
  getDeliveryBoyWallets: (params) =>
    apiClient.get("/food/admin/delivery/wallets", {
      params,
      contextModule: "admin",
    }),
  updateDeliveryBoyWallet: (body) =>
    apiClient.patch("/food/admin/delivery/wallets", body ?? {}, {
      contextModule: "admin",
    }),
  getDeliveryPartnerById: (id) =>
    apiClient.get(`/food/admin/delivery/${id}`, { contextModule: "admin" }),
  approveDeliveryPartner: (id) =>
    apiClient.patch(
      `/food/admin/delivery/${String(id)}/approve`,
      {},
      {
        contextModule: "admin",
      },
    ),
  rejectDeliveryPartner: (id, reason) =>
    apiClient.patch(
      `/food/admin/delivery/${String(id)}/reject`,
      { reason: String(reason || "").trim() },
      {
        contextModule: "admin",
      },
    ),
  updateDeliveryPartnerProfile: (id, body) =>
    apiClient.patch(`/food/admin/delivery/${String(id)}`, body ?? {}, {
      contextModule: "admin",
    }),
  deleteDeliveryPartner: (id) =>
    apiClient.delete(`/food/admin/delivery/${String(id)}`, {
      contextModule: "admin",
    }),
  /** Block (signs out, no offers) or unblock a rider. reason is required to block; the rider sees it at login. */
  setDeliveryPartnerBlocked: (id, blocked, reason) =>
    apiClient.patch(`/food/admin/delivery/${String(id)}/block`, { blocked: Boolean(blocked), ...(reason ? { reason } : {}) }, {
      contextModule: "admin",
    }),
  /** Delete a rider for good -- refused for one with orders on record. */
  deleteDeliveryPartnerPermanently: (id) =>
    apiClient.delete(`/food/admin/delivery/${String(id)}/permanent`, {
      contextModule: "admin",
    }),
  /** GET /food/admin/delivery/support-tickets - list all delivery support tickets (query: status, priority, search, page, limit). */
  getDeliverySupportTickets: (params) =>
    apiClient.get("/food/admin/delivery/support-tickets", {
      params,
      contextModule: "admin",
    }),
  // Promotional/offer banners and admin coupons ending within the alert window.
  getEndingSoonAlerts: () =>
    apiClient.get("/food/admin/alerts/ending-soon", { contextModule: "admin" }),
  // Every alert sent to this admin (kept by the server when it is sent).
  getAdminAlertInbox: (params = {}) =>
    apiClient.get("/food/admin/alerts/inbox", { params, contextModule: "admin" }),
  dismissAdminAlert: (id) =>
    apiClient.delete(`/food/admin/alerts/inbox/${encodeURIComponent(id)}`, { contextModule: "admin" }),
  dismissAllAdminAlerts: () =>
    apiClient.delete("/food/admin/alerts/inbox", { contextModule: "admin" }),
  getExpiredFssaiNotifications: (params = {}) =>
    apiClient.get("/food/admin/notifications/fssai-expired", {
      params,
      contextModule: "admin",
    }),
  /** GET /food/admin/delivery/support-tickets/stats - counts by status. */
  getDeliverySupportTicketStats: () =>
    apiClient.get("/food/admin/delivery/support-tickets/stats", {
      contextModule: "admin",
    }),
  /** PATCH /food/admin/delivery/support-tickets/:id - update adminResponse, status. */
  updateDeliverySupportTicket: (id, body) =>
    apiClient.patch(`/food/admin/delivery/support-tickets/${id}`, body ?? {}, {
      contextModule: "admin",
    }),
  getOrderEmergencyRequests: (params = {}) =>
    apiClient.get("/food/admin/delivery/order-emergency-requests", {
      params,
      contextModule: "admin",
    }),
  getOrderEmergencyRequestById: (id) =>
    apiClient.get(
      `/food/admin/delivery/order-emergency-requests/${String(id)}`,
      { contextModule: "admin" },
    ),
  updateOrderEmergencyRequest: (id, body = {}) =>
    apiClient.patch(
      `/food/admin/delivery/order-emergency-requests/${String(id)}`,
      body,
      { contextModule: "admin" },
    ),
  deassignAndResendEmergencyOrder: (id) =>
    apiClient.patch(
      `/food/admin/delivery/order-emergency-requests/${String(id)}/deassign-resend`,
      {},
      { contextModule: "admin" },
    ),
  createBroadcastNotification: (body = {}) =>
    apiClient.post("/food/admin/notifications/broadcast", body ?? {}, {
      contextModule: "admin",
    }),
  getBroadcastNotifications: (params = {}) =>
    apiClient.get("/food/admin/notifications/broadcast", {
      params,
      contextModule: "admin",
    }),
  getBroadcastAudience: () =>
    apiClient.get("/food/admin/notifications/broadcast/audience", { contextModule: "admin" }),
  deleteBroadcastNotification: (id) =>
    apiClient.delete(`/food/admin/notifications/broadcast/${String(id)}`, {
      contextModule: "admin",
    }),
  /** List restaurants for admin. Requires admin auth. */
  getRestaurants: (params = {}, config = {}) =>
    apiClient.get("/food/admin/restaurants", {
      params: { limit: 1000, ...params },
      contextModule: "admin",
      ...config,
    }),
  getRestaurantReviews: (params = {}) =>
    apiClient.get("/food/admin/restaurants/reviews", {
      params: { page: 1, limit: 1000, ...params },
      contextModule: "admin",
    }),
  /** Categories (admin) */
  getCategories: (params = {}) =>
    apiClient.get("/food/admin/categories", { params, contextModule: "admin" }),
  /** Dining categories (admin) */
  getDiningCategories: (params = {}) =>
    apiClient.get("/food/admin/dining/categories", {
      params,
      contextModule: "admin",
    }),
  createDiningCategory: (body) =>
    apiClient.post("/food/admin/dining/categories", body ?? {}, {
      contextModule: "admin",
    }),
  updateDiningCategory: (id, body) =>
    apiClient.patch(`/food/admin/dining/categories/${String(id)}`, body ?? {}, {
      contextModule: "admin",
    }),
  deleteDiningCategory: (id) =>
    apiClient.delete(`/food/admin/dining/categories/${String(id)}`, {
      contextModule: "admin",
    }),
  getDiningRestaurants: (params = {}) =>
    apiClient.get("/food/admin/dining/restaurants", {
      params,
      contextModule: "admin",
    }),
  updateRestaurantDiningSettings: (restaurantId, body) =>
    apiClient.patch(
      `/food/admin/dining/restaurants/${String(restaurantId)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  createCategory: (body) =>
    apiClient.post("/food/admin/categories", body ?? {}, {
      contextModule: "admin",
    }),
  updateCategory: (id, body) =>
    apiClient.patch(`/food/admin/categories/${id}`, body ?? {}, {
      contextModule: "admin",
    }),
  deleteCategory: (id) =>
    apiClient.delete(`/food/admin/categories/${id}`, {
      contextModule: "admin",
    }),
  approveCategory: (id) =>
    apiClient.patch(
      `/food/admin/categories/${String(id)}/approve`,
      {},
      { contextModule: "admin" },
    ),
  rejectCategory: (id, reason) =>
    apiClient.patch(
      `/food/admin/categories/${String(id)}/reject`,
      { reason: String(reason || "").trim() },
      { contextModule: "admin" },
    ),
  makeCategoryGlobal: (id) =>
    apiClient.patch(
      `/food/admin/categories/${String(id)}/make-global`,
      {},
      { contextModule: "admin" },
    ),
  toggleCategoryStatus: (id) =>
    apiClient.patch(
      `/food/admin/categories/${id}/toggle`,
      {},
      { contextModule: "admin" },
    ),
  /** Get single restaurant by id (full details for View Details modal). */
  getRestaurantById: (id) =>
    apiClient.get(`/food/admin/restaurants/${id}`, { contextModule: "admin" }),
  /** Get restaurant analytics for POS. */
  getRestaurantAnalytics: (id) =>
    apiClient.get(`/food/admin/restaurants/${id}/analytics`, {
      contextModule: "admin",
    }),
  /** Update restaurant basic details (admin). */
  updateRestaurant: (id, body) =>
    apiClient.patch(`/food/admin/restaurants/${String(id)}`, body ?? {}, {
      contextModule: "admin",
    }),
  /** Update restaurant status (admin). Body: { status: boolean } */
  // Restaurant card tags (Bestseller, Popular, ...)
  getHighlightBadges: () =>
    apiClient.get("/food/admin/highlight-badges", { contextModule: "admin" }),
  createHighlightBadge: (body) =>
    apiClient.post("/food/admin/highlight-badges", body ?? {}, { contextModule: "admin" }),
  updateHighlightBadge: (id, body) =>
    apiClient.patch(`/food/admin/highlight-badges/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  deleteHighlightBadge: (id) =>
    apiClient.delete(`/food/admin/highlight-badges/${String(id)}`, { contextModule: "admin" }),

  updateRestaurantStatus: (id, status) =>
    apiClient.patch(
      `/food/admin/restaurants/${String(id)}/status`,
      { status: status !== false },
      { contextModule: "admin" },
    ),
  /** Update restaurant location (admin). Body includes lat/lng + address fields. */
  /** Signs the restaurant out on every phone (a lost or shared device). */
  logoutRestaurantAllDevices: (id) =>
    apiClient.post(`/food/admin/restaurants/${String(id)}/logout-all-devices`, {}, { contextModule: "admin" }),
  updateRestaurantLocation: (id, body) =>
    apiClient.patch(
      `/food/admin/restaurants/${String(id)}/location`,
      body ?? {},
      { contextModule: "admin" },
    ),
  /** Restaurant menu (admin) */
  getRestaurantMenuById: (id, config = {}) =>
    apiClient.get(`/food/admin/restaurants/${id}/menu`, {
      contextModule: "admin",
      ...config,
    }),
  updateRestaurantMenuById: (id, body) =>
    apiClient.patch(`/food/admin/restaurants/${id}/menu`, body ?? {}, {
      contextModule: "admin",
    }),
  /** Foods (admin) - separate collection */
  getFoods: (params = {}) =>
    apiClient.get("/food/admin/foods", { params, contextModule: "admin" }),
  /** Category names dishes are filed under, with counts ({ restaurantId } or comma separated { restaurantIds }, optional). */
  getFoodCategoryNames: (params = {}) =>
    apiClient.get("/food/admin/foods/category-names", { params, contextModule: "admin" }),
  createFood: (body) =>
    apiClient.post("/food/admin/foods", body ?? {}, { contextModule: "admin" }),
  updateFood: (id, body) =>
    apiClient.patch(`/food/admin/foods/${id}`, body ?? {}, {
      contextModule: "admin",
    }),
  deleteFood: (id) =>
    apiClient.delete(`/food/admin/foods/${id}`, { contextModule: "admin" }),
  /** Add-ons on a dish (dish side): GET options with `selected`, PUT { addonIds }. */
  getFoodAddons: (id) =>
    apiClient.get(`/food/admin/foods/${String(id)}/addons`, { contextModule: "admin" }),
  setFoodAddons: (id, addonIds) =>
    apiClient.put(`/food/admin/foods/${String(id)}/addons`, { addonIds: addonIds || [] }, { contextModule: "admin" }),
  /** Food approvals (admin) - pending items created by restaurants */
  getPendingFoodApprovals: (params = {}) =>
    apiClient.get("/food/admin/foods/pending-approvals", {
      params,
      contextModule: "admin",
    }),
  approveFoodItem: (id) =>
    apiClient.patch(
      `/food/admin/foods/${String(id)}/approve`,
      {},
      { contextModule: "admin" },
    ),
  rejectFoodItem: (id, reason) =>
    apiClient.patch(
      `/food/admin/foods/${String(id)}/reject`,
      { reason: String(reason || "").trim() },
      { contextModule: "admin" },
    ),
  bulkApproveFoodItems: (restaurantId) =>
    apiClient.post(
      "/food/admin/foods/bulk-approve",
      { restaurantId },
      { contextModule: "admin" },
    ),
  bulkUploadTemplate: () =>
    apiClient.get("/food/admin/foods/bulk-upload/template", {
      responseType: "blob",
      contextModule: "admin",
    }),
  bulkDeleteFoods: (body) =>
    apiClient.post("/food/admin/foods/bulk-delete", body ?? {}, {
      contextModule: "admin",
    }),
  /**
   * Bulk menu upload: read photos, or pages of one PDF, into a draft (Gemini
   * can take a minute). options: fromPage, toPage, previousSection.
   */
  scanMenuPhotos: (restaurantId, photos = [], options = {}) => {
    const formData = new FormData();
    formData.append("restaurantId", String(restaurantId));
    photos.forEach((file) => formData.append("photos", file));
    Object.entries(options).forEach(([key, value]) => {
      if (value) formData.append(key, String(value));
    });
    return apiClient.post("/food/admin/foods/menu-import/scan", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "admin",
      timeout: 180000,
    });
  },
  /** The Excel template, into the same draft. Nothing is saved. */
  scanMenuSheet: (restaurantId, file) => {
    const formData = new FormData();
    formData.append("restaurantId", String(restaurantId));
    formData.append("file", file);
    return apiClient.post("/food/admin/foods/menu-import/sheet", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "admin",
      timeout: 60000,
    });
  },
  /** Real photos for up to 4 dishes of the draft; exclude = source pages already seen. */
  findDishPhotos: (restaurantId, dishes = [], exclude = []) =>
    apiClient.post(
      "/food/admin/foods/menu-import/photos",
      { restaurantId: String(restaurantId), dishes, exclude },
      { contextModule: "admin", timeout: 180000 },
    ),
  /** Save the reviewed draft; an admin's dishes and add-ons go live. */
  saveMenuPhotos: (restaurantId, items = [], addons = []) =>
    apiClient.post(
      "/food/admin/foods/menu-import/save",
      { restaurantId: String(restaurantId), items, addons },
      { contextModule: "admin", timeout: 120000 },
    ),
  /** Customers (admin) */
  getCustomers: (params = {}) =>
    apiClient.get("/food/admin/customers", { params, contextModule: "admin" }),
  getCustomerById: (id) =>
    apiClient.get(`/food/admin/customers/${String(id)}`, {
      contextModule: "admin",
    }),
  /** reason is required when deactivating; the customer sees it at login. */
  updateCustomerStatus: (id, isActive, reason) =>
    apiClient.patch(
      `/food/admin/customers/${String(id)}/status`,
      { isActive: isActive !== false, ...(reason ? { reason } : {}) },
      { contextModule: "admin" },
    ),
  /** Orders (admin) – list, get by id, assign delivery partner */
  getOrders: (() => {
    const inFlight = new Map();
    const cache = new Map();
    const CACHE_MS = 2000;

    const stableKey = (params = {}) => {
      const normalized = { limit: 50, page: 1, ...params };
      delete normalized._ts;
      return JSON.stringify(
        Object.keys(normalized)
          .sort()
          .reduce((acc, key) => {
            acc[key] = normalized[key];
            return acc;
          }, {}),
      );
    };

    const fetchOrders = (params = {}, options = {}) =>
      apiClient.get("/food/admin/orders", {
        params: { limit: 50, page: 1, ...params },
        contextModule: "admin",
        signal: options.signal,
      });

    return (params = {}, options = {}) => {
      if (options.force || options.signal) {
        return fetchOrders(params, options);
      }

      const key = stableKey(params);
      const now = Date.now();
      const cached = cache.get(key);
      if (cached && now - cached.at < CACHE_MS) {
        return Promise.resolve(cached.res);
      }

      const pending = inFlight.get(key);
      if (pending) return pending;

      const request = fetchOrders(params, options)
        .then((res) => {
          cache.set(key, { at: Date.now(), res });
          return res;
        })
        .finally(() => {
          inFlight.delete(key);
        });

      inFlight.set(key, request);
      return request;
    };
  })(),
  getOrderById: (orderId) =>
    apiClient.get(`/food/admin/orders/${String(orderId)}`, {
      contextModule: "admin",
    }),
  acceptOrder: (orderId) =>
    apiClient.patch(`/food/admin/orders/${String(orderId)}/accept`, {}, {
      contextModule: "admin",
    }),
  rejectOrder: (orderId, reason) =>
    apiClient.patch(`/food/admin/orders/${String(orderId)}/reject`, { reason }, {
      contextModule: "admin",
    }),
  markOrderDelivered: (orderId, note) =>
    apiClient.patch(
      `/food/admin/orders/${String(orderId)}/mark-delivered`,
      note ? { note } : {},
      { contextModule: "admin" },
    ),
  deassignAndResendOrder: (orderId) =>
    apiClient.patch(
      `/food/admin/orders/${String(orderId)}/deassign-resend`,
      {},
      { contextModule: "admin" },
    ),
  resendDeliveryNotification: (orderId) =>
    apiClient.post(
      `/food/admin/orders/${String(orderId)}/resend-notification`,
      {},
      { contextModule: "admin" },
    ),
  // Refund tracking: every refund movement with totals (status, chargedTo, from, to, search, page).
  getOrderRefunds: (params = {}) =>
    apiClient.get("/food/admin/order-refunds", { params, contextModule: "admin" }),
  processRefund: (orderId, data) =>
    apiClient.post(`/food/admin/orders/${String(orderId)}/refund`, data ?? {}, {
      contextModule: "admin",
    }),
  deleteOrder: (orderId) =>
    apiClient.delete(`/food/admin/orders/${String(orderId)}`, {
      contextModule: "admin",
    }),
  getUserCarts: (params = {}) =>
    apiClient.get("/food/admin/orders/user-carts", {
      params: { limit: 20, page: 1, ...params },
      contextModule: "admin",
    }),
  getUserCartPricing: (cartId) =>
    apiClient.get(`/food/admin/orders/user-carts/${String(cartId)}/pricing`, {
      contextModule: "admin",
    }),
  /** Dispatch settings – auto vs manual assign (global) */
  /** Create restaurant (admin). Single API: POST /food/admin/restaurants. Body: JSON with image URLs. */
  createRestaurant: (body) =>
    apiClient.post("/food/admin/restaurants", body ?? {}, {
      contextModule: "admin",
    }),
  /** Delete restaurant (admin). DELETE /food/admin/restaurants/:id */
  deleteRestaurant: (id) =>
    apiClient.delete(`/food/admin/restaurants/${String(id)}`, {
      contextModule: "admin",
    }),

  /** Pause all ordering (or chosen zones): { paused, zoneIds, message, until }. */
  getOrderPause: () =>
    apiClient.get("/food/admin/business-settings/order-pause", { contextModule: "admin" }),
  updateOrderPause: (body) =>
    apiClient.put("/food/admin/business-settings/order-pause", body ?? {}, { contextModule: "admin" }),
  /** Zone maintenance: counts for one zone, and all its restaurants offline / back online. */
  getZoneMaintenance: (zoneId) =>
    apiClient.get("/food/admin/restaurants/zone-maintenance", { params: { zoneId }, contextModule: "admin" }),
  takeZoneOffline: (zoneId) =>
    apiClient.post("/food/admin/restaurants/zone-maintenance/offline", { zoneId }, { contextModule: "admin" }),
  bringZoneOnline: (zoneId) =>
    apiClient.post("/food/admin/restaurants/zone-maintenance/online", { zoneId }, { contextModule: "admin" }),
  /** FSSAI compliance: { expired, expiring, settings: { blockExpired } }. */
  getFssaiCompliance: (params = {}) =>
    apiClient.get("/food/admin/restaurants/fssai-compliance", { params, contextModule: "admin" }),
  updateFssaiCompliance: (body) =>
    apiClient.put("/food/admin/restaurants/fssai-compliance/settings", body ?? {}, { contextModule: "admin" }),

  /** List delivery zones. Query: limit, page, isActive, search */
  getZones: (params = {}) =>
    apiClient.get("/food/admin/zones", {
      params: { limit: 1000, ...params },
      contextModule: "admin",
    }),
  /**
   * Cohorts: groups of two or more main zones of a city. Query: cityId,
   * search (name or code), status ('active' | 'inactive').
   * -> { city, totals: { total, active, inactive }, cohorts: [{ id, code, name, zones, riderCount, isActive, updatedAt }] }
   */
  getCohorts: (params = {}) => apiClient.get("/food/admin/cohorts", { params, contextModule: "admin" }),
  /** One cohort with its riders and change history. */
  getCohort: (id) => apiClient.get(`/food/admin/cohorts/${String(id)}`, { contextModule: "admin" }),
  /** A city's main zones for the cohort form: boundary, cohort it is in, selectable. Query: cityId, cohortId */
  getCohortZoneOptions: (params = {}) => apiClient.get("/food/admin/cohorts/zones", { params, contextModule: "admin" }),
  /** Body: { cityId, name, description, zoneIds, isActive } */
  createCohort: (body) => apiClient.post("/food/admin/cohorts", body ?? {}, { contextModule: "admin" }),
  /** Body: any of { name, description, zoneIds, isActive }, plus expectedUpdatedAt. */
  updateCohort: (id, body) => apiClient.patch(`/food/admin/cohorts/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  deleteCohort: (id) => apiClient.delete(`/food/admin/cohorts/${String(id)}`, { contextModule: "admin" }),
  /** Archived cohort back: { zoneIds (2+, picked again), name?, description?, isActive? }. */
  restoreCohort: (id, body) => apiClient.post(`/food/admin/cohorts/${String(id)}/restore`, body ?? {}, { contextModule: "admin" }),
  /** Restaurant report (admin). */
  getRestaurantReport: (params = {}) =>
    apiClient.get("/food/admin/reports/restaurants", {
      params: { page: 1, limit: 1000, ...params },
      contextModule: "admin",
    }),
  getTransactionReport: (params = {}) =>
    apiClient.get("/food/admin/reports/transactions", {
      params: { page: 1, limit: 1000, ...params },
      contextModule: "admin",
    }),
  getTaxReport: (params = {}) =>
    apiClient.get("/food/admin/reports/tax", {
      params: { page: 1, limit: 1000, ...params },
      contextModule: "admin",
    }),
  // Order-wise GST rows: restaurant, GSTIN, order id, taxable value, tax.
  getTaxReportOrders: (params = {}) =>
    apiClient.get("/food/admin/reports/tax/orders", {
      params: { page: 1, limit: 100, ...params },
      contextModule: "admin",
    }),
  getTaxReportDetail: (id, params = {}) =>
    apiClient.get(`/food/admin/reports/tax/${id}`, {
      params,
      contextModule: "admin",
    }),
  // Popular items, peak hours and busiest zones (delivered orders).
  getPopularItemsReport: (params = {}) =>
    apiClient.get("/food/admin/reports/popular-items", { params, contextModule: "admin" }),
  // Cancellations by who cancelled, value lost, refunds and reasons.
  getCancellationReport: (params = {}) =>
    apiClient.get("/food/admin/reports/cancellations", { params, contextModule: "admin" }),
  // Dishes in and out of stock per restaurant.
  getInventoryReport: (params = {}) =>
    apiClient.get("/food/admin/reports/inventory", { params, contextModule: "admin" }),
  // Customer funnel: app open -> restaurant -> cart -> checkout -> paid.
  getCustomerFunnelReport: (params = {}) =>
    apiClient.get("/food/admin/reports/funnel", { params, contextModule: "admin" }),
  /** Get single zone by id */
  getZoneById: (id) =>
    apiClient.get(`/food/admin/zones/${id}`, { contextModule: "admin" }),
  /** Create zone. Body: name, zoneName?, country?, unit?, coordinates, isActive? */
  createZone: (body) =>
    apiClient.post("/food/admin/zones", body ?? {}, { contextModule: "admin" }),
  /** Several zones at once. 400 carries data.errors: [{ index, name, message }] and saves none. */
  createZonesBulk: (body) =>
    apiClient.post("/food/admin/zones/bulk", body ?? {}, { contextModule: "admin" }),
  /** Update zone. Body: name?, zoneName?, country?, unit?, coordinates?, isActive? */
  updateZone: (id, body) =>
    apiClient.patch(`/food/admin/zones/${id}`, body ?? {}, {
      contextModule: "admin",
    }),
  /** Riders, ongoing orders, small zones and restaurants that block deleting a zone */
  getZoneDependencies: (id) =>
    apiClient.get(`/food/admin/zones/${id}/dependencies`, { contextModule: "admin" }),
  /** Delete zone */
  deleteZone: (id) =>
    apiClient.delete(`/food/admin/zones/${id}`, { contextModule: "admin" }),

  /** Feedback Experience (admin) */
  getFeedbackExperiences: (params = {}) =>
    apiClient.get(API_ENDPOINTS.ADMIN.FEEDBACK_EXPERIENCE, {
      params,
      contextModule: "admin",
    }),
  deleteFeedbackExperience: (id) =>
    apiClient.delete(`${API_ENDPOINTS.ADMIN.FEEDBACK_EXPERIENCE}/${id}`, {
      contextModule: "admin",
    }),

  /** Public env variables (safe subset). Used for runtime keys like Google Maps. */
  // getPublicEnvVariables removed: rely on import.meta.env instead.

  /** Public categories (user app) - zone-aware */
  getPublicCategories: (params = {}, config = {}) =>
    publicGetOnce("/food/restaurant/categories/public", {
      params: params ?? {},
      ...config,
    }),

  /** Offers & Coupons (admin) */
  getAllOffers: (params = {}) =>
    apiClient.get("/food/admin/offers", { params, contextModule: "admin" }),
  createAdminOffer: (body) =>
    apiClient.post("/food/admin/offers", body ?? {}, {
      contextModule: "admin",
    }),
  /** bank | free_delivery | new_user | top_brands | combo, or "" to clear. */
  updateAdminOfferCategory: (offerId, category) =>
    apiClient.patch(
      `/food/admin/offers/${String(offerId)}/category`,
      { category: category || null },
      { contextModule: "admin" },
    ),
  updateAdminOfferCartVisibility: (offerId, itemId, showInCart) =>
    apiClient.patch(
      `/food/admin/offers/${String(offerId)}/cart-visibility`,
      { itemId: String(itemId), showInCart: Boolean(showInCart) },
      { contextModule: "admin" },
    ),
  deleteAdminOffer: (offerId) =>
    apiClient.delete(`/food/admin/offers/${String(offerId)}`, {
      contextModule: "admin",
    }),
  /** Same body as create; replaces the coupon's editable fields. */
  updateAdminOffer: (offerId, data) =>
    apiClient.patch(`/food/admin/offers/${String(offerId)}`, data, {
      contextModule: "admin",
    }),
  /** "active" | "inactive" */
  setAdminOfferStatus: (offerId, status) =>
    apiClient.patch(`/food/admin/offers/${String(offerId)}/status`, { status }, {
      contextModule: "admin",
    }),

  /** Delivery Partner Bonus (admin) */
  getDeliveryPartnerBonusTransactions: (params = {}) =>
    apiClient.get("/food/admin/delivery/bonus-transactions", {
      params,
      contextModule: "admin",
    }),
  /** Delivery Earnings (admin) */
  getDeliveryEarnings: (params = {}) =>
    apiClient.get("/food/admin/delivery/earnings", {
      params,
      contextModule: "admin",
    }),
  addDeliveryPartnerBonus: (deliveryPartnerId, amount, reference = "") =>
    apiClient.post(
      "/food/admin/delivery/bonus",
      {
        deliveryPartnerId: String(deliveryPartnerId),
        amount: Number(amount),
        reference: String(reference || ""),
      },
      { contextModule: "admin" },
    ),

  /** Earning Addon Offers (admin) */
  getEarningAddons: (params = {}) =>
    apiClient.get("/food/admin/delivery/earning-addons", {
      params,
      contextModule: "admin",
    }),
  createEarningAddon: (body) =>
    apiClient.post("/food/admin/delivery/earning-addons", body ?? {}, {
      contextModule: "admin",
    }),
  updateEarningAddon: (id, body) =>
    apiClient.patch(
      `/food/admin/delivery/earning-addons/${String(id)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  deleteEarningAddon: (id) =>
    apiClient.delete(`/food/admin/delivery/earning-addons/${String(id)}`, {
      contextModule: "admin",
    }),
  toggleEarningAddonStatus: (id, status) =>
    apiClient.patch(
      `/food/admin/delivery/earning-addons/${String(id)}/status`,
      { status: String(status) },
      { contextModule: "admin" },
    ),

  /** Earning Addon History (admin) */
  getEarningAddonHistory: (params = {}) =>
    apiClient.get("/food/admin/delivery/earning-addon-history", {
      params,
      contextModule: "admin",
    }),
  creditEarningToWallet: (historyId, notes = "") =>
    apiClient.post(
      `/food/admin/delivery/earning-addon-history/${String(historyId)}/credit`,
      { notes: String(notes || "") },
      { contextModule: "admin" },
    ),
  cancelEarningAddonHistory: (historyId, reason = "") =>
    apiClient.post(
      `/food/admin/delivery/earning-addon-history/${String(historyId)}/cancel`,
      { reason: String(reason || "") },
      { contextModule: "admin" },
    ),
  checkEarningAddonCompletions: (deliveryPartnerId, force = false) =>
    apiClient.post(
      "/food/admin/delivery/earning-addon-completions/check",
      { deliveryPartnerId: String(deliveryPartnerId), force: Boolean(force) },
      { contextModule: "admin" },
    ),
  getDeliveryWallets: (params = {}) =>
    apiClient.get("/food/admin/delivery/wallets", {
      params,
      contextModule: "admin",
    }),
  getDeliveryWithdrawals: (params = {}) =>
    apiClient.get("/food/admin/delivery/withdrawals", {
      params,
      contextModule: "admin",
    }),
  updateDeliveryWithdrawalStatus: (id, body) =>
    apiClient.patch(`/food/admin/delivery/withdrawals/${String(id)}`, body, {
      contextModule: "admin",
    }),
  getCashLimitSettlements: (params = {}) =>
    apiClient.get("/food/admin/delivery/cash-limit-settlements", {
      params,
      contextModule: "admin",
    }),

  /** Restaurant Commission (admin) */
  getRestaurantCommissionBootstrap: () =>
    apiClient.get("/food/admin/restaurant-commissions/bootstrap", {
      contextModule: "admin",
    }),
  getRestaurantCommissions: (params = {}) =>
    apiClient.get("/food/admin/restaurant-commissions", {
      params,
      contextModule: "admin",
    }),
  getRestaurantCommissionById: (id) =>
    apiClient.get(`/food/admin/restaurant-commissions/${String(id)}`, {
      contextModule: "admin",
    }),
  createRestaurantCommission: (body) =>
    apiClient.post("/food/admin/restaurant-commissions", body ?? {}, {
      contextModule: "admin",
    }),
  updateRestaurantCommission: (id, body) =>
    apiClient.patch(
      `/food/admin/restaurant-commissions/${String(id)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  deleteRestaurantCommission: (id) =>
    apiClient.delete(`/food/admin/restaurant-commissions/${String(id)}`, {
      contextModule: "admin",
    }),
  /** How a restaurant is billed: commission_overall | commission_dish | subscription. */
  /** What is still owed to restaurants for a period. */
  /** Preview a win-back audience: customers who stopped ordering. */
  getLapsedCustomers: (params = {}) =>
    apiClient.get("/food/admin/notifications/lapsed-customers", {
      params,
      contextModule: "admin",
    }),
  getBalanceSheetRestaurants: (params = {}) =>
    apiClient.get("/food/admin/withdrawals/balance-sheet/restaurants", {
      params,
      contextModule: "admin",
    }),
  /** Same for delivery partners; their balance nets off cash they still hold. */
  getBalanceSheetRiders: (params = {}) =>
    apiClient.get("/food/admin/withdrawals/balance-sheet/riders", {
      params,
      contextModule: "admin",
    }),
  /** Past payout runs. */
  getBalanceSheetHistory: (params = {}) =>
    apiClient.get("/food/admin/withdrawals/balance-sheet/history", {
      params,
      contextModule: "admin",
    }),
  /** Settle one entity for a period. Closes those orders against re-payment. */
  payoutBalance: (entityType, entityId, body) =>
    apiClient.post(
      `/food/admin/withdrawals/balance-sheet/payout/${String(entityType)}/${String(entityId)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  /** Income and expenses recorded by hand, shown beside the derived figures. */
  getLedgerEntries: (params = {}) =>
    apiClient.get("/food/admin/withdrawals/balance-sheet/entries", {
      params,
      contextModule: "admin",
    }),
  createLedgerEntry: (body) =>
    apiClient.post("/food/admin/withdrawals/balance-sheet/entries", body ?? {}, {
      contextModule: "admin",
    }),
  updateLedgerEntry: (id, body) =>
    apiClient.patch(`/food/admin/withdrawals/balance-sheet/entries/${String(id)}`, body ?? {}, {
      contextModule: "admin",
    }),
  deleteLedgerEntry: (id) =>
    apiClient.delete(`/food/admin/withdrawals/balance-sheet/entries/${String(id)}`, {
      contextModule: "admin",
    }),

  /** Settings pages stored as one JSON per page (app_web, theme, login_setup ...). */
  getPlatformSetting: (key) =>
    apiClient.get(`/food/admin/platform-settings/${String(key)}`, { contextModule: "admin" }),
  savePlatformSetting: (key, value) =>
    apiClient.put(`/food/admin/platform-settings/${String(key)}`, { value }, { contextModule: "admin" }),
  /** Cashback on delivered orders (one global setting). */
  getCashbackSettings: () =>
    apiClient.get("/food/admin/cashback-settings", { contextModule: "admin" }),
  saveCashbackSettings: (body) =>
    apiClient.put("/food/admin/cashback-settings", body ?? {}, { contextModule: "admin" }),
  /** Add money to a customer's wallet; requestId makes a retry credit once. */
  creditCustomerWallet: (customerId, body) =>
    apiClient.post(`/food/admin/customers/${String(customerId)}/wallet/credit`, body ?? {}, { contextModule: "admin" }),
  getCustomerWalletCredits: (params = {}) =>
    apiClient.get("/food/admin/customers/wallet-credits", { params, contextModule: "admin" }),
  getCouponOrderReport: (params = {}) =>
    apiClient.get("/food/admin/reports/coupon-orders", { params, contextModule: "admin" }),
  getCustomerRewardsReport: (params = {}) =>
    apiClient.get("/food/admin/reports/customer-rewards", { params, contextModule: "admin" }),
  /** One row per IST day: { range, rows, totals }. params: fromDate, toDate (YYYY-MM-DD), zoneId */
  getEodReport: (params = {}) =>
    apiClient.get("/food/admin/reports/eod", { params, contextModule: "admin" }),
  /** Every delivered and cancelled order of the days, with who gets what. */
  getRestaurantEodReport: (params = {}) =>
    apiClient.get("/food/admin/reports/restaurant-eod", { params, contextModule: "admin" }),
  /** { summary, creditsBySource, customers, pagination }. params: fromDate, toDate, search, sort */
  getCustomerWalletReport: (params = {}) =>
    apiClient.get("/food/admin/reports/customer-wallet", { params, contextModule: "admin" }),
  /** { summary, payments, pagination }. params: fromDate, toDate, zoneId, kind (all|orders|topups) */
  getOnlinePaymentsReport: (params = {}) =>
    apiClient.get("/food/admin/reports/online-payments", { params, contextModule: "admin" }),
  /** The order's bill as the customer sees it (JSON / printable HTML). */
  getOrderInvoice: (orderId) =>
    apiClient.get(`/food/admin/orders/${String(orderId)}/invoice`, { contextModule: "admin" }),
  getOrderInvoiceHtml: (orderId) =>
    apiClient.get(`/food/admin/orders/${String(orderId)}/invoice.html`, { contextModule: "admin", responseType: "text" }),
  /** body: { reason: traffic|rain|restaurant_delay|other, extraMinutes, note? } */
  reportOrderRunningLate: (orderId, body = {}) =>
    apiClient.post(`/food/admin/orders/${String(orderId)}/running-late`, body ?? {}, { contextModule: "admin" }),
  /** Change to wallet. params: status (pending|approved|rejected), fromDate, toDate, page, limit */
  getChangeCredits: (params = {}) =>
    apiClient.get("/food/admin/change-credits", { params, contextModule: "admin" }),
  getChangeCreditSummary: (params = {}) =>
    apiClient.get("/food/admin/change-credits/summary", { params, contextModule: "admin" }),
  approveChangeCredit: (id) =>
    apiClient.post(`/food/admin/change-credits/${String(id)}/approve`, {}, { contextModule: "admin" }),
  rejectChangeCredit: (id, reason) =>
    apiClient.post(`/food/admin/change-credits/${String(id)}/reject`, { reason }, { contextModule: "admin" }),
  /** Company UPI ID / bank details for COD collection, and the "use company UPI QR" switch. */
  getCompanyCollectionSettings: () =>
    apiClient.get("/food/admin/company-collection-settings", { contextModule: "admin" }),
  saveCompanyCollectionSettings: (body = {}) =>
    apiClient.put("/food/admin/company-collection-settings", body ?? {}, { contextModule: "admin" }),
  getUpiCollections: (params = {}) =>
    apiClient.get("/food/admin/upi-collections", { params, contextModule: "admin" }),
  reconcileUpiCollection: (orderId, body = {}) =>
    apiClient.post(`/food/admin/upi-collections/${String(orderId)}/reconcile`, body ?? {}, { contextModule: "admin" }),
  /** Per rider and overall: pickup/transit/total times, late deliveries, utilisation. */
  getDeliveryPerformanceReport: (params = {}) =>
    apiClient.get("/food/admin/reports/delivery-performance", { params, contextModule: "admin" }),
  /** Per coupon usage, funding split and ROI, plus referral and cashback payouts. */
  getPromoUsageReport: (params = {}) =>
    apiClient.get("/food/admin/reports/promo-usage", { params, contextModule: "admin" }),
  /** rows: [{ restaurantName, ownerName, ownerPhone, zone, ... }] */
  bulkImportRestaurants: (rows) =>
    apiClient.post("/food/admin/restaurants/bulk-import", { rows }, { contextModule: "admin" }),
  /** One folder of the upload store: { folders, files: [{ path, name, size, url, modifiedAt }] } */
  listFiles: (folder = "") =>
    apiClient.get("/food/admin/files", { params: { folder }, contextModule: "admin" }),

  /** The cuisine vocabulary restaurants are filed under. */
  getCuisines: (params = {}) =>
    apiClient.get("/food/admin/cuisines", { params, contextModule: "admin" }),
  createCuisine: (body) =>
    apiClient.post("/food/admin/cuisines", body ?? {}, { contextModule: "admin" }),
  updateCuisine: (id, body) =>
    apiClient.patch(`/food/admin/cuisines/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  deleteCuisine: (id) =>
    apiClient.delete(`/food/admin/cuisines/${String(id)}`, { contextModule: "admin" }),

  /** Opening hours, admin side. A day may hold more than one slot. */
  getRestaurantOutletTimings: (id) =>
    apiClient.get(`/food/admin/restaurants/${String(id)}/outlet-timings`, { contextModule: "admin" }),
  updateRestaurantOutletTimings: (id, outletTimings) =>
    apiClient.put(
      `/food/admin/restaurants/${String(id)}/outlet-timings`,
      { outletTimings },
      { contextModule: "admin" },
    ),

  /** Storefront videos, admin side. The server keeps paths; urls expire. */
  getRestaurantVideos: (id) =>
    apiClient.get(`/food/admin/restaurants/${String(id)}/videos`, { contextModule: "admin" }),
  uploadRestaurantVideos: (id, files = []) => {
    const form = new FormData()
    for (const file of files) form.append("files", file)
    return apiClient.post(`/food/admin/restaurants/${String(id)}/videos`, form, {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "admin",
    })
  },
  deleteRestaurantVideo: (id, path) =>
    apiClient.delete(`/food/admin/restaurants/${String(id)}/videos`, {
      data: { path },
      contextModule: "admin",
    }),

  /** Tips: the amounts customers may choose, and what riders were given. */
  getTipSettings: () =>
    apiClient.get("/food/admin/tip-settings", { contextModule: "admin" }),
  updateTipSettings: (body) =>
    apiClient.patch("/food/admin/tip-settings", body ?? {}, { contextModule: "admin" }),
  getTipReport: (days = 30) =>
    apiClient.get("/food/admin/tips/report", { params: { days }, contextModule: "admin" }),

  /** Surge: a flat amount added to the delivery fee while a rule runs. */
  /** Global price management: customer price = restaurant price ± a percentage. */
  getPriceRules: (params = {}) =>
    apiClient.get("/food/admin/price-rules", { params, contextModule: "admin" }),
  getPriceRule: (id) =>
    apiClient.get(`/food/admin/price-rules/${String(id)}`, { contextModule: "admin" }),
  createPriceRule: (body) =>
    apiClient.post("/food/admin/price-rules", body ?? {}, { contextModule: "admin" }),
  updatePriceRule: (id, body) =>
    apiClient.patch(`/food/admin/price-rules/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  togglePriceRule: (id, isActive) =>
    apiClient.patch(`/food/admin/price-rules/${String(id)}/toggle`, { isActive }, { contextModule: "admin" }),
  deletePriceRule: (id) =>
    apiClient.delete(`/food/admin/price-rules/${String(id)}`, { contextModule: "admin" }),
  previewPriceRule: (body, params = {}) =>
    apiClient.post("/food/admin/price-rules/preview", body ?? {}, { params, contextModule: "admin" }),
  getEffectivePrices: (restaurantId) =>
    apiClient.get("/food/admin/price-rules/effective", { params: { restaurantId }, contextModule: "admin" }),
  getSurgeRules: () =>
    apiClient.get("/food/admin/surge-rules", { contextModule: "admin" }),
  createSurgeRule: (body) =>
    apiClient.post("/food/admin/surge-rules", body ?? {}, { contextModule: "admin" }),
  updateSurgeRule: (id, body) =>
    apiClient.patch(`/food/admin/surge-rules/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  deleteSurgeRule: (id) =>
    apiClient.delete(`/food/admin/surge-rules/${String(id)}`, { contextModule: "admin" }),

  /** Cash on delivery: the platform switch and every zone's own setting. */
  getCodSettings: () =>
    apiClient.get("/food/admin/cod-settings", { contextModule: "admin" }),
  updateCodSettings: (body) =>
    apiClient.patch("/food/admin/cod-settings", body ?? {}, { contextModule: "admin" }),
  updateZoneCod: (id, body) =>
    apiClient.patch(`/food/admin/zones/${String(id)}/cod`, body ?? {}, { contextModule: "admin" }),

  /** Cities that have zones, for the zone filter. */
  getZoneCities: () =>
    apiClient.get("/food/admin/zones/cities", { contextModule: "admin" }),

  /** Cities that zones belong to and sub-admins are assigned. `q` filters by name. */
  /** Rider assignment: automatic / manual, platform-wide and per zone. */
  getDispatchSettings: () =>
    apiClient.get("/food/admin/dispatch/settings", { contextModule: "admin" }),
  updateDispatchSettings: (body) =>
    apiClient.patch("/food/admin/dispatch/settings", body ?? {}, { contextModule: "admin" }),
  updateZoneDispatchMode: (zoneId, dispatchMode) =>
    apiClient.patch(`/food/admin/dispatch/zones/${String(zoneId)}`, { dispatchMode }, { contextModule: "admin" }),
  getDispatchQueue: () =>
    apiClient.get("/food/admin/dispatch/queue", { contextModule: "admin" }),
  getEligibleRiders: (orderId, includeOffline = false, { search = "", offlinePage = 1 } = {}) =>
    apiClient.get(`/food/admin/orders/${String(orderId)}/eligible-riders`, {
      params: {
        ...(includeOffline ? { includeOffline: 1 } : {}),
        ...(search ? { search } : {}),
        ...(offlinePage > 1 ? { offlinePage } : {}),
      },
      contextModule: "admin",
    }),
  assignRider: (orderId, body) =>
    apiClient.post(`/food/admin/orders/${String(orderId)}/assign-rider`, body ?? {}, { contextModule: "admin" }),
  /** Give the order to an outside rider (Rapido, Shadowfax...): { provider, name, phone }. */
  assignExternalRider: (orderId, body) =>
    apiClient.post(`/food/admin/orders/${String(orderId)}/assign-external-rider`, body ?? {}, { contextModule: "admin" }),
  unassignRider: (orderId) =>
    apiClient.post(`/food/admin/orders/${String(orderId)}/unassign-rider`, {}, { contextModule: "admin" }),
  /** Add Deliveryman: creates an approved rider (multipart: fields + document photos). */
  createDeliveryPartner: (formData) =>
    apiClient.post("/food/admin/delivery-partners", formData, { contextModule: "admin" }),
  getOnboardingStatus: () =>
    apiClient.get("/food/restaurant/onboarding-status"),
  getCities: (params = {}) =>
    apiClient.get("/food/admin/cities", { params, contextModule: "admin" }),
  /** One city with its zones (shape, colour, counts, cohort). */
  getCity: (id) =>
    apiClient.get(`/food/admin/cities/${String(id)}`, { contextModule: "admin" }),
  createCity: (body = {}) =>
    apiClient.post("/food/admin/cities", body ?? {}, { contextModule: "admin" }),
  updateCity: (id, body = {}) =>
    apiClient.patch(`/food/admin/cities/${String(id)}`, body ?? {}, { contextModule: "admin" }),
  deleteCity: (id) =>
    apiClient.delete(`/food/admin/cities/${String(id)}`, { contextModule: "admin" }),

  setRestaurantBillingMode: (id, billingMode) =>
    apiClient.patch(
      `/food/admin/restaurants/${String(id)}/billing-mode`,
      { billingMode },
      { contextModule: "admin" },
    ),
  /** Every dish for a restaurant, each with its own commission rate or none. */
  getItemCommissions: (id) =>
    apiClient.get(`/food/admin/restaurants/${String(id)}/item-commissions`, {
      contextModule: "admin",
    }),
  /** Give every dish without a rate this one. */
  fillItemCommissions: (id, body) =>
    apiClient.post(`/food/admin/restaurants/${String(id)}/item-commissions/fill`, body, { contextModule: "admin" }),
  /** Set one dish rate. Pass { clear: true } to remove it. */
  upsertItemCommission: (id, itemId, body) =>
    apiClient.patch(
      `/food/admin/restaurants/${String(id)}/item-commissions/${String(itemId)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  /** A rider's shift history: when they went online and offline. */
  getDeliveryPartnerSessions: (id, params = {}) =>
    apiClient.get(`/food/admin/delivery/${String(id)}/sessions`, {
      params: { limit: 50, ...params },
      contextModule: "admin",
    }),
  /** Move a top banner between zones. null puts it back in every zone. */
  updateTopBannerZone: (id, zoneId) =>
    apiClient.patch(
      `/food/top-banners/${String(id)}/zone`,
      { zoneId: zoneId || null },
      { contextModule: "admin" },
    ),
  toggleRestaurantCommissionStatus: (id) =>
    apiClient.patch(
      `/food/admin/restaurant-commissions/${String(id)}/toggle`,
      {},
      { contextModule: "admin" },
    ),
  /** Backward-compatible alias used in UI */
  getApprovedRestaurants: (params = {}) =>
    apiClient.get("/food/admin/restaurants", {
      params: { status: "approved", ...params },
      contextModule: "admin",
    }),

  /** Delivery Boy Commission Rules (admin) */
  getCommissionRules: () =>
    apiClient.get("/food/admin/delivery/commission-rules", {
      contextModule: "admin",
    }),
  createCommissionRule: (body) =>
    apiClient.post("/food/admin/delivery/commission-rules", body ?? {}, {
      contextModule: "admin",
    }),
  updateCommissionRule: (id, body) =>
    apiClient.patch(
      `/food/admin/delivery/commission-rules/${String(id)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  deleteCommissionRule: (id) =>
    apiClient.delete(`/food/admin/delivery/commission-rules/${String(id)}`, {
      contextModule: "admin",
    }),
  toggleCommissionRuleStatus: (id, status) =>
    apiClient.patch(
      `/food/admin/delivery/commission-rules/${String(id)}/status`,
      { status: Boolean(status) },
      { contextModule: "admin" },
    ),

  /** Fee Settings (admin) */
  /** Fee settings for one zone, or the global default when zoneId is omitted. */
  getFeeSettings: (params = {}) =>
    apiClient.get("/food/admin/fee-settings", { params, contextModule: "admin" }),
  getPublicFeeSettings: (config = {}) =>
    publicConfigGetOnce("/food/admin/fee-settings/public", config),
  createOrUpdateFeeSettings: (body) =>
    apiClient.put("/food/admin/fee-settings", body ?? {}, {
      contextModule: "admin",
    }),
  /** Salaried rider incentive: { enabled, dailyThreshold, zones } */
  getSalariedIncentive: () =>
    apiClient.get("/food/admin/fee-settings/salaried-incentive", { contextModule: "admin" }),
  saveSalariedIncentive: (body) =>
    apiClient.put("/food/admin/fee-settings/salaried-incentive", body ?? {}, {
      contextModule: "admin",
    }),

  /** Referral Settings (admin) */
  getReferralSettings: () =>
    apiClient.get("/food/admin/referral-settings", { contextModule: "admin" }),
  createOrUpdateReferralSettings: (body) =>
    apiClient.put("/food/admin/referral-settings", body ?? {}, {
      contextModule: "admin",
    }),
  /** Per-zone referral overrides (null field = use global). */
  getReferralZoneSettings: () =>
    apiClient.get("/food/admin/referral-settings/zones", { contextModule: "admin" }),
  upsertReferralZoneSetting: (zoneId, body) =>
    apiClient.put(`/food/admin/referral-settings/zones/${zoneId}`, body ?? {}, { contextModule: "admin" }),
  deleteReferralZoneSetting: (zoneId) =>
    apiClient.delete(`/food/admin/referral-settings/zones/${zoneId}`, { contextModule: "admin" }),
  /** Referrals report: params { type: user|delivery, from, to, search, zoneId, cityId, page, limit } */
  getReferrers: (params = {}) =>
    apiClient.get("/food/admin/referrals", { params, contextModule: "admin" }),
  exportReferrersCsv: (params = {}) =>
    apiClient.get("/food/admin/referrals", {
      params: { ...params, format: "csv" },
      responseType: "blob",
      contextModule: "admin",
    }),
  getReferrerReferees: (referrerId, params = {}) =>
    apiClient.get(`/food/admin/referrals/${referrerId}`, { params, contextModule: "admin" }),

  /** Safety / Emergency Reports (admin) */
  getSafetyEmergencyReports: (params) =>
    apiClient.get("/food/admin/safety-emergency-reports", {
      params: params ?? {},
      contextModule: "admin",
    }),
  updateSafetyEmergencyStatus: (id, status) =>
    apiClient.put(
      `/food/admin/safety-emergency-reports/${String(id)}/status`,
      { status: String(status) },
      { contextModule: "admin" },
    ),
  updateSafetyEmergencyPriority: (id, priority) =>
    apiClient.put(
      `/food/admin/safety-emergency-reports/${String(id)}/priority`,
      { priority: String(priority) },
      { contextModule: "admin" },
    ),
  deleteSafetyEmergencyReport: (id) =>
    apiClient.delete(`/food/admin/safety-emergency-reports/${String(id)}`, {
      contextModule: "admin",
    }),

  /** Delivery Cash Limit (admin) */
  getDeliveryCashLimit: () =>
    apiClient.get("/food/admin/delivery-cash-limit", {
      contextModule: "admin",
    }),
  updateDeliveryCashLimit: (body) =>
    apiClient.patch("/food/admin/delivery-cash-limit", body ?? {}, {
      contextModule: "admin",
    }),

  /** Delivery Emergency Help (admin) */
  getEmergencyHelp: () =>
    apiClient.get("/food/admin/delivery-emergency-help", {
      contextModule: "admin",
    }),
  createOrUpdateEmergencyHelp: (body) =>
    apiClient.put("/food/admin/delivery-emergency-help", body ?? {}, {
      contextModule: "admin",
    }),

  /** Offer Banners (admin) */
  getOfferBanners: () =>
    apiClient.get("/food/admin/offer-banners", { contextModule: "admin" }),
  createOfferBanner: (body = {}) =>
    apiClient.post("/food/admin/offer-banners", buildOfferBannerFormData(body), {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "admin",
    }),
  updateOfferBanner: (id, body = {}) =>
    apiClient.patch(
      `/food/admin/offer-banners/${String(id)}`,
      buildOfferBannerFormData(body),
      {
        headers: { "Content-Type": "multipart/form-data" },
        contextModule: "admin",
      },
    ),
  deleteOfferBanner: (id) =>
    apiClient.delete(`/food/admin/offer-banners/${String(id)}`, {
      contextModule: "admin",
    }),
  updateOfferBannerStatus: (id, isActive) =>
    apiClient.patch(
      `/food/admin/offer-banners/${String(id)}/status`,
      { isActive: isActive !== false },
      { contextModule: "admin" },
    ),
  /** Ids in their new order; position in the array becomes sortOrder. */
  reorderOfferBanners: (bannerIds) =>
    apiClient.patch(
      "/food/admin/offer-banners/order",
      { banners: Array.isArray(bannerIds) ? bannerIds.map(String) : [] },
      { contextModule: "admin" },
    ),

  /** Restaurant add-ons approval (admin) */
  getRestaurantAddons: (params = {}) =>
    apiClient.get("/food/admin/addons", {
      params: params ?? {},
      contextModule: "admin",
    }),
  /** Restaurant name, contact, document and photo changes waiting for review. */
  getProfileChanges: (params = {}) =>
    apiClient.get("/food/admin/profile-changes", { params, contextModule: "admin" }),
  approveProfileChange: (id) =>
    apiClient.patch(`/food/admin/profile-changes/${String(id)}/approve`, {}, { contextModule: "admin" }),
  rejectProfileChange: (id, reason) =>
    apiClient.patch(`/food/admin/profile-changes/${String(id)}/reject`, { reason }, { contextModule: "admin" }),
  /** Restaurant payout account changes waiting for review. */
  getBankChanges: (params = {}) =>
    apiClient.get("/food/admin/bank-changes", { params, contextModule: "admin" }),
  approveBankChange: (id) =>
    apiClient.patch(`/food/admin/bank-changes/${String(id)}/approve`, {}, { contextModule: "admin" }),
  rejectBankChange: (id, reason) =>
    apiClient.patch(`/food/admin/bank-changes/${String(id)}/reject`, { reason }, { contextModule: "admin" }),
  /** Admin creates an add-on for a restaurant; it is approved on creation. */
  createRestaurantAddon: (body) =>
    apiClient.post("/food/admin/addons", body ?? {}, { contextModule: "admin" }),
  updateRestaurantAddon: (id, body) =>
    apiClient.patch(
      `/food/admin/addons/${String(id)}`,
      body ?? {},
      { contextModule: "admin" },
    ),
  approveRestaurantAddon: (id) =>
    apiClient.patch(
      `/food/admin/addons/${String(id)}/approve`,
      {},
      { contextModule: "admin" },
    ),
  rejectRestaurantAddon: (id, reason) =>
    apiClient.patch(
      `/food/admin/addons/${String(id)}/reject`,
      { reason: String(reason || "").trim() },
      { contextModule: "admin" },
    ),
  deleteRestaurantAddon: (id) =>
    apiClient.delete(`/food/admin/addons/${String(id)}`, { contextModule: "admin" }),
  /** Business Settings (admin) */
  getBusinessSettings: () =>
    apiClient.get(API_ENDPOINTS.ADMIN.BUSINESS_SETTINGS, {
      contextModule: "admin",
    }),
  getPowerScanningSettings: () =>
    apiClient.get("/food/admin/power-scanning", {
      contextModule: "admin",
    }),
  getPublicPowerScanningSettings: (config = {}) =>
    publicConfigGetOnce("/food/admin/power-scanning/public", config),
  updatePowerScanningSettings: (body = {}) =>
    apiClient.patch("/food/admin/power-scanning", body ?? {}, {
      contextModule: "admin",
    }),
  updateBusinessSettings: (data, files = {}) => {
    const formData = new FormData();
    // Add JSON data
    formData.append("data", JSON.stringify(data));
    // Add files
    if (files.logo) formData.append("logo", files.logo);
    if (files.favicon) formData.append("favicon", files.favicon);
    if (files.restaurantLogo) formData.append("restaurantLogo", files.restaurantLogo);
    if (files.restaurantFavicon) formData.append("restaurantFavicon", files.restaurantFavicon);
    if (files.deliveryLogo) formData.append("deliveryLogo", files.deliveryLogo);
    if (files.deliveryFavicon) formData.append("deliveryFavicon", files.deliveryFavicon);

    return apiClient.patch(API_ENDPOINTS.ADMIN.BUSINESS_SETTINGS, formData, {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "admin",
    });
  },
};

/** Restaurant API - OTP login via new backend; no email/password. */
export const restaurantAPI = {
  /** Public: can restaurants / riders sign themselves up right now? */
  getOnboardingStatus: () =>
    apiClient.get("/food/restaurant/onboarding-status"),
  createUnregisteredRestaurant: (data) =>
    apiClient.post("/food/restaurant/unregistered", data),
  deleteAccount: () => apiClient.delete('/food/restaurant/account', { contextModule: 'restaurant' }),
  getWallet: () => apiClient.get('/food/restaurant/finance', { contextModule: 'restaurant' }),
  sendOTP: (phone, _purpose = "login") => {
    if (!phone) return Promise.reject(new Error("Phone is required"));
    return authService.requestRestaurantOtp(phone);
  },
  verifyOTP: (phone, otp, _purpose, _name, _email, fcmToken = null, platform = "web") => {
    if (!phone || !otp)
      return Promise.reject(new Error("Phone and OTP are required"));
    return authService.verifyRestaurantOtp(phone, otp, fcmToken, platform);
  },
  getMe: () => authService.getMe("restaurant"),
  /** Restaurant dashboard: always fetch fresh profile data. */
  getCurrentRestaurant: () =>
    apiClient.get("/food/restaurant/current", { contextModule: "restaurant" }),
  /** Finance dashboard for `hub-finance`. */
  getFinance: (params = {}) =>
    apiClient.get("/food/restaurant/finance", {
      contextModule: "restaurant",
      params: params || {},
    }),
  /** Fetch restaurant by owner (stub for missing backend endpoint). */
  getRestaurantByOwner: () =>
    Promise.resolve({
      data: {
        success: true,
        data: {
          restaurant: {
            name: "Your Restaurant",
            restaurantId: "REST000001",
            address: "Your address",
          },
        },
      },
    }),
  /** Submit a real withdrawal request to the backend. */
  createWithdrawalRequest: (amount) =>
    apiClient.post("/food/restaurant/withdraw", { amount: Number(amount) }, {
      contextModule: "restaurant"
    }),
  getWithdrawalHistory: () =>
    apiClient.get("/food/restaurant/withdrawals", {
      contextModule: "restaurant"
    }),
  /** Calendar-month postpaid subscription billing */
  getSubscriptionOverview: () =>
    apiClient.get("/food/restaurant/subscription/overview", {
      contextModule: "restaurant"
    }),
  getSubscriptionInvoices: (params = {}) =>
    apiClient.get("/food/restaurant/subscription/invoices", {
      params,
      contextModule: "restaurant"
    }),
  getSubscriptionInvoice: (invoiceId) =>
    apiClient.get(`/food/restaurant/subscription/invoices/${String(invoiceId)}`, {
      contextModule: "restaurant"
    }),
  getSubscriptionTransactions: (params = {}) =>
    apiClient.get("/food/restaurant/subscription/transactions", {
      params,
      contextModule: "restaurant"
    }),
  /** Starts an online (Cashfree) payment for one invoice's outstanding due. */
  paySubscriptionInvoice: (invoiceId) =>
    apiClient.post(`/food/restaurant/subscription/invoices/${String(invoiceId)}/pay`, {}, {
      contextModule: "restaurant"
    }),
  verifySubscriptionPayment: (cashfreeOrderId) =>
    apiClient.post("/food/restaurant/subscription/payments/verify", { cashfreeOrderId }, {
      contextModule: "restaurant"
    }),
  /** Update restaurant profile fields (name/cuisines/location/menuImages). */
  updateProfile: (body) =>
    apiClient
      .patch("/food/restaurant/profile", body ?? {}, {
        contextModule: "restaurant",
      })
      .then((res) => res),
  updateDiningSettings: (body) =>
    apiClient
      .patch("/food/restaurant/dining-settings", body ?? {}, {
        contextModule: "restaurant",
      })
      .then((res) => res),
  /** PATCH /food/restaurant/availability. Body: { isAcceptingOrders: boolean } */
  updateAcceptingOrders: (isAcceptingOrders) =>
    apiClient
      .patch(
        "/food/restaurant/availability",
        { isAcceptingOrders: Boolean(isAcceptingOrders) },
        { contextModule: "restaurant" },
      )
      .then((res) => res),
  /** Upload and set restaurant profile image (multipart). Field name: file */
  uploadProfileImage: async (file) => {
    if (!file) return Promise.reject(new Error("File is required"));
    const uploadFile = await toUploadReadyImage(file);
    const formData = new FormData();
    formData.append("file", uploadFile);
    const response = await apiClient.post("/food/restaurant/profile/profile-image", formData, {
      contextModule: "restaurant",
    });
    const profileImage = response?.data?.data?.profileImage;
    if (profileImage?.url) {
      profileImage.url = resolveMediaUrl(profileImage.url);
    }
    return response;
  },
  /** Upload a menu/cover image (multipart). Does not auto-attach; use updateProfile(menuImages) after. */
  uploadMenuImage: async (file) => {
    if (!file) return Promise.reject(new Error("File is required"));
    const uploadFile = await toUploadReadyImage(file);
    const formData = new FormData();
    formData.append("file", uploadFile);
    const response = await apiClient.post("/food/restaurant/profile/menu-image", formData, {
      contextModule: "restaurant",
    });
    const menuImage = response?.data?.data?.menuImage;
    if (menuImage?.url) {
      menuImage.url = resolveMediaUrl(menuImage.url);
    }
    return response;
  },
  uploadCoverImages: async (files = []) => {
    const normalizedFiles = Array.from(files || []).filter(Boolean);
    if (normalizedFiles.length === 0) {
      return Promise.reject(new Error("At least one file is required"));
    }
    const convertedFiles = await toUploadReadyImages(normalizedFiles);
    const formData = new FormData();
    convertedFiles.forEach((file) => formData.append("files", file));
    return apiClient.post("/food/restaurant/profile/cover-images", formData, {
      contextModule: "restaurant",
    });
  },
  uploadMenuImages: async (files = []) => {
    const normalizedFiles = Array.from(files || []).filter(Boolean);
    if (normalizedFiles.length === 0) {
      return Promise.reject(new Error("At least one file is required"));
    }
    const convertedFiles = await toUploadReadyImages(normalizedFiles);
    const formData = new FormData();
    convertedFiles.forEach((file) => formData.append("files", file));
    return apiClient.post("/food/restaurant/profile/menu-images", formData, {
      contextModule: "restaurant",
    });
  },
  /** My Offers (Coupons) */
  listMyOffers: () => apiClient.get("/food/restaurant/my-offers", { contextModule: "restaurant" }),
  createMyOffer: (body) => apiClient.post("/food/restaurant/my-offers", body, { contextModule: "restaurant" }),
  deleteMyOffer: (id) => apiClient.delete(`/food/restaurant/my-offers/${id}`, { contextModule: "restaurant" }),
  updateMyOfferStatus: (id, status) => apiClient.patch(`/food/restaurant/my-offers/${id}/status`, { status }, { contextModule: "restaurant" }),
  getMyOffer: (id) => apiClient.get(`/food/restaurant/my-offers/${id}`, { contextModule: "restaurant" }),
  updateMyOffer: (id, body) => apiClient.put(`/food/restaurant/my-offers/${id}`, body, { contextModule: "restaurant" }),
  /** Public Offers for users (global/selected restaurant) */
  getPublicOffers: (params = {}) => apiClient.get("/food/restaurant/offers", { params }),
  /** Second- and third-order offers this customer unlocked, and the popup to show. */
  getOrderRewards: () => apiClient.get("/food/user/order-rewards", { contextModule: "user" }),
  markOrderRewardSeen: (id) => apiClient.post(`/food/user/order-rewards/${String(id)}/seen`, {}, { contextModule: "user" }),
  /** Backward-compat helper used by Cart: returns coupons array for an item by adapting public offers */
  getCouponsByItemIdPublic: (restaurantId, _itemId, subtotal) =>
    apiClient.get("/food/restaurant/offers", { params: { restaurantId, subtotal } }).then((res) => {
      const list = res?.data?.data?.allOffers || res?.data?.allOffers || [];
      const now = Date.now();
      const coupons = list
        .filter((o) => {
          // Guard: respect selected restaurant scope
          if (String(o?.restaurantScope) === "selected") {
            if (!restaurantId) return false;
            const restaurantIds = Array.isArray(o.restaurantIds) && o.restaurantIds.length > 0
              ? o.restaurantIds
              : [o.restaurantId].filter(Boolean);
            return restaurantIds.some((id) => String(id) === String(restaurantId || ""));
          }
          return true;
        })
        .map((o) => {
          const isPct = o.discountType === "percentage";
          const discountVal = Number(o.discountValue || 0);
          return {
            couponCode: o.couponCode,
            discountType: o.discountType,
            discountPercentage: isPct ? discountVal : 0,
            discountValue: discountVal,
            // For backward compat with Cart.jsx mapping (original - discounted = savings)
            originalPrice: isPct ? 0 : discountVal,
            discountedPrice: 0,
            minOrderValue: Number(o.minOrderValue || 0),
            minOrder: Number(o.minOrderValue || 0),
            maxDiscount: o.maxDiscount != null ? Number(o.maxDiscount) : null,
            customerGroup: o.customerScope || "all",
            isGlobalCoupon: o.restaurantScope === "all",
            endDate: o.endDate || null,
            showInCart: o.showInCart !== false,
            _ts: now,
          };
        });
      return { data: { success: true, data: { coupons } } };
    }),
  /** Categories (restaurant dashboard) */
  getCategories: (params = {}) =>
    // Compact payload for item creation forms (id + name only).
    apiClient.get("/food/restaurant/categories", {
      params: { compact: true, limit: 1000, ...params },
      contextModule: "restaurant",
    }),
  // For MenuCategoriesPage compatibility
  getAllCategories: (params = {}) =>
    apiClient.get("/food/restaurant/categories", {
      params: {
        includeInactive: true,
        withCounts: true,
        limit: 1000,
        ...params,
      },
      contextModule: "restaurant",
    }),
  createCategory: (body) =>
    apiClient.post("/food/restaurant/categories", body ?? {}, {
      contextModule: "restaurant",
    }),
  updateCategory: (id, body) =>
    apiClient.patch(`/food/restaurant/categories/${String(id)}`, body ?? {}, {
      contextModule: "restaurant",
    }),
  deleteCategory: (id) =>
    apiClient.delete(`/food/restaurant/categories/${String(id)}`, {
      contextModule: "restaurant",
    }),
  /** Menu (restaurant dashboard) */
  getMenu: (params = {}) =>
    apiClient.get("/food/restaurant/menu", {
      params,
      contextModule: "restaurant",
    }),
  /** Orders (restaurant dashboard) */
  getOrders: (params = {}) =>
    apiClient.get("/food/restaurant/orders", {
      params: { limit: 50, page: 1, ...params },
      contextModule: "restaurant",
    }),
  getPendingPhone: (phone) =>
    apiClient.get(`/food/restaurant/auth/pending-phone?phone=${phone}`),
  getSubscriptionSettings: () =>
    apiClient.get("/food/admin/restaurant-subscription-settings/public", {
      contextModule: "restaurant",
    }),
  getFeatureSettingsPublic: (config = {}) =>
    publicConfigGetOnce("/food/admin/feature-settings/public", {
      contextModule: "restaurant",
      ...config,
    }),
  getOrderById: (orderId) =>
    apiClient.get(`/food/restaurant/orders/${String(orderId)}`, {
      contextModule: "restaurant",
    }),
  updateMenu: (body) =>
    apiClient.patch("/food/restaurant/menu", body ?? {}, {
      contextModule: "restaurant",
    }),
  saveFcmToken: (token, platform = "web") => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    const path =
      platform === "mobile" ? "/fcm-tokens/mobile/save" : "/fcm-tokens/save";
    return apiClient.post(
      path,
      { token: String(token), platform },
      { contextModule: "restaurant" },
    );
  },
  removeFcmToken: (token, platform = "web") => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    return apiClient.delete(
      `/fcm-tokens/remove/${encodeURIComponent(String(token))}`,
      {
        data: { token: String(token), platform },
        contextModule: "restaurant",
      },
    );
  },
  /** Outlet timings (restaurant dashboard) */
  getOutletTimings: () =>
    apiClient.get("/food/restaurant/outlet-timings", {
      contextModule: "restaurant",
    }),
  saveOutletTimings: (outletTimings) =>
    apiClient.put(
      "/food/restaurant/outlet-timings",
      { outletTimings: outletTimings || {} },
      { contextModule: "restaurant" },
    ),
  /** Foods (restaurant) - stored in food_items collection */
  createFood: (body) =>
    apiClient.post("/food/restaurant/foods", body ?? {}, {
      contextModule: "restaurant",
    }),
  updateFood: (id, body) =>
    apiClient.patch(`/food/restaurant/foods/${String(id)}`, body ?? {}, {
      contextModule: "restaurant",
    }),
  /** Add-ons on one of the restaurant's own dishes: GET options, PUT { addonIds }. */
  getFoodAddons: (id) =>
    apiClient.get(`/food/restaurant/foods/${String(id)}/addons`, { contextModule: "restaurant" }),
  setFoodAddons: (id, addonIds) =>
    apiClient.put(`/food/restaurant/foods/${String(id)}/addons`, { addonIds: addonIds || [] }, { contextModule: "restaurant" }),
  bulkUploadTemplate: () =>
    apiClient.get("/food/restaurant/bulk-upload/template", {
      responseType: 'blob',
      contextModule: "restaurant"
    }),
  bulkUpload: (file) => {
    const formData = new FormData();
    formData.append("file", file);
    return apiClient.post("/food/restaurant/bulk-upload", formData, {
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: "restaurant",
    });
  },
  /** Orders (restaurant dashboard) */
  getOrders: (() => {
    // Single-flight de-dupe to avoid duplicate GETs in React StrictMode / double-mount.
    let inFlight = null;
    let inFlightKey = "";
    let cache = null;
    let cacheKey = "";
    let cacheAt = 0;
    const CACHE_MS = 800;

    const buildKey = (p = {}) => JSON.stringify({ limit: 50, page: 1, ...p });

    return (params = {}) => {
      const key = buildKey(params);
      const now = Date.now();

      if (cache && cacheKey === key && now - cacheAt < CACHE_MS) {
        return Promise.resolve(cache);
      }

      if (inFlight && inFlightKey === key) return inFlight;

      inFlightKey = key;
      inFlight = apiClient
        .get("/food/restaurant/orders", {
          params: { limit: 50, page: 1, ...params },
          contextModule: "restaurant",
        })
        .then((res) => {
          // Backend paginated shape: { data: { data: [...], meta: {...} } }
          // Normalize to { data: { data: { orders: [...], meta } } } for restaurant UI pages.
          const payload = res?.data?.data || {};
          const rowsRaw = Array.isArray(payload.data) ? payload.data : [];

          // Normalize backend order fields to match existing restaurant UI expectations.
          // UI historically uses: order.status, order.address, order.total, order.paymentMethod
          const normalizeStatus = (s) => {
            const v = String(s || "").toLowerCase();
            // Backend: created -> treat as confirmed/new in UI
            if (v === "created") return "confirmed";
            // Backend: ready_for_pickup -> ready
            if (v === "ready_for_pickup") return "ready";
            // Backend: picked_up -> out_for_delivery (restaurant handed over)
            if (v === "picked_up") return "out_for_delivery";
            if (v.includes("cancel")) return "cancelled";
            return v || "confirmed";
          };

          const rows = rowsRaw.map((o) => {
            const status = normalizeStatus(o.orderStatus || o.status);
            const address = o.deliveryAddress || o.address;
            const total = o.pricing?.total ?? o.total ?? 0;
            const paymentMethod = o.payment?.method || o.paymentMethod || null;
            return { ...o, status, address, total, paymentMethod };
          });
          const meta = payload.meta || {};
          const normalized = {
            ...res,
            data: {
              ...res.data,
              data: { orders: rows, meta },
            },
          };

          cache = normalized;
          cacheKey = key;
          cacheAt = Date.now();
          return normalized;
        })
        .finally(() => {
          inFlight = null;
          inFlightKey = "";
        });

      return inFlight;
    };
  })(),
  updateOrderStatus: (orderId, body) => {
    const raw = body ?? {};
    const outgoing = { ...raw };

    // Translate UI-friendly statuses to backend enum values.
    const normalizeOutgoingStatus = (s) => {
      const v = String(s || "")
        .toLowerCase()
        .trim();
      if (!v) return v;
      if (v === "ready") return "ready_for_pickup";
      if (v === "out_for_delivery") return "picked_up";
      if (v === "cancelled") return "cancelled_by_restaurant";
      return v;
    };

    if (outgoing.orderStatus) {
      outgoing.orderStatus = normalizeOutgoingStatus(outgoing.orderStatus);
    }

    return apiClient.patch(
      `/food/restaurant/orders/${String(orderId)}/status`,
      outgoing,
      { contextModule: "restaurant" },
    );
  },
  /**
   * Accept an incoming order (restaurant).
   * UI expects this to move order into "preparing" bucket.
   * Backend supports PATCH /food/restaurant/orders/:orderId/status with { orderStatus }.
   */
  acceptOrder: (orderId, _prepTimeMins = null) =>
    restaurantAPI.updateOrderStatus(orderId, { orderStatus: "preparing" }),
  /**
   * Reject/cancel order by restaurant.
   * Backend orderStatus enum: cancelled_by_restaurant.
   */
  rejectOrder: (orderId, reason = "") =>
    restaurantAPI.updateOrderStatus(orderId, {
      orderStatus: "cancelled_by_restaurant",
      note: reason,
    }),
  /** Mark order ready (restaurant handoff). */
  markOrderReady: (orderId) =>
    restaurantAPI.updateOrderStatus(orderId, {
      orderStatus: "ready_for_pickup",
    }),
  /**
   * Get a single order by id for restaurant screens.
   * Prefer direct endpoint; fallback to list+filter for backward compatibility.
   */
  getOrderById: async (orderId) => {
    return await apiClient.get(`/food/restaurant/orders/${String(orderId)}`, {
      contextModule: "restaurant",
    });
  },
  /** Add-ons (restaurant) - approval handled by admin */
  getAddons: (params = {}) =>
    apiClient.get("/food/restaurant/addons", {
      // Backend validator enforces limit <= 100
      params: { limit: 100, page: 1, ...params },
      contextModule: "restaurant",
    }),
  addAddon: (body) =>
    apiClient.post("/food/restaurant/addons", body ?? {}, {
      contextModule: "restaurant",
    }),
  updateAddon: (id, body) =>
    apiClient.patch(`/food/restaurant/addons/${String(id)}`, body ?? {}, {
      contextModule: "restaurant",
    }),
  deleteAddon: (id) =>
    apiClient.delete(`/food/restaurant/addons/${String(id)}`, {
      contextModule: "restaurant",
    }),
  logout: async (refreshToken, fcmTokenOverride = null, platformOverride = null) => {
    const token =
      refreshToken ||
      (typeof localStorage !== "undefined"
        ? localStorage.getItem("restaurant_refreshToken")
        : null);
    let fcmToken = fcmTokenOverride;
    let platform = platformOverride || "web";
    if (!fcmToken) {
      const resolved = await resolveLogoutFcmToken("restaurant");
      fcmToken = resolved.token;
      platform = resolved.platform;
    }
    return authService.logout(token, fcmToken, platform);
  },
  /** Backend has no email/password login; use phone OTP only. */
  login: (_email, _password) =>
    Promise.reject(new Error("Please use phone number and OTP to sign in.")),
  /**
   * Register a restaurant (multipart FormData).
   * Backend: POST /v1/food/restaurant/register (path relative to baseURL /api/v1)
   */
  register: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(new Error("FormData is required"));
    }
    return apiClient.post("/food/restaurant/register", formData);
  },
  createOnboardingFeeOrder: (ownerPhone) =>
    apiClient.post("/food/restaurant/onboarding-fee/order", { ownerPhone }),
  /** Upload a single attachment for background onboarding uploads */
  uploadAttachment: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(new Error("FormData is required"));
    }
    return apiClient.post("/food/restaurant/upload-attachment", formData);
  },
  /** Public: list approved restaurants for user app */
  getRestaurants: (params = {}, config = {}) =>
    getPublicRestaurantsOnce(params, config),
  /** Public: get single approved restaurant by id or slug */
  getRestaurantById: (id, config = {}) =>
    apiClient.get(`/food/restaurant/restaurants/${String(id)}`, { ...config }),
  /** Public: get approved menu by restaurant id or slug */
  getMenuByRestaurantId: (id, config = {}) =>
    getPublicRestaurantMenuOnce(id, config),
  /** Public: get outlet timings by restaurant id */
  getOutletTimingsByRestaurantId: (id, config = {}) =>
    getPublicRestaurantOutletTimingsOnce(id, config),
  /** Public: approved foods for user category/search pages (zone + optional category slug) */
  getPublicFoods: (params = {}, config = {}) =>
    getPublicFoodsOnce(params, config),
  /** Public (user app): approved add-ons by restaurant id/slug */
  getAddonsByRestaurantId: (id, config = {}) =>
    apiClient.get(`/food/restaurant/restaurants/${String(id)}/addons`, {
      ...config,
    }),
  getPublicOffers: (params = {}, config = {}) =>
    apiClient.get("/food/restaurant/offers", { params, ...config }),
  /** Resend delivery notification (restaurant dashboard) */
  resendDeliveryNotification: (orderId) =>
    apiClient.post(`/food/restaurant/orders/${String(orderId)}/resend-notification`, {}, {
      contextModule: "restaurant",
    }),
  /** List restaurant complaints (for current restaurant dashboard) */
  getComplaints: (params = {}) =>
    apiClient.get("/food/restaurant/complaints", {
      params,
      contextModule: "restaurant",
    }),
  /** Restaurant support tickets */
  createSupportTicket: (body = {}) =>
    apiClient.post("/food/restaurant/support/tickets", body ?? {}, {
      contextModule: "restaurant",
    }),
  getSupportTickets: (params = {}) =>
    apiClient.get("/food/restaurant/support/tickets", {
      params,
      contextModule: "restaurant",
    }),
};

function stableStringify(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function createInFlightCache({ ttlMs }) {
  const inFlight = new Map();
  const cached = new Map(); // key -> { t, v }

  const getCached = (key) => {
    const hit = cached.get(key);
    if (!hit) return null;
    if (Date.now() - hit.t > ttlMs) {
      cached.delete(key);
      return null;
    }
    return hit.v;
  };

  const getOrCreate = (key, factory) => {
    const cachedValue = getCached(key);
    if (cachedValue) return Promise.resolve(cachedValue);
    if (inFlight.has(key)) return inFlight.get(key);
    const p = Promise.resolve()
      .then(factory)
      .then((res) => {
        cached.set(key, { t: Date.now(), v: res });
        return res;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, p);
    return p;
  };

  const invalidate = () => {
    inFlight.clear();
    cached.clear();
  };

  return { getOrCreate, invalidate };
}

// Long-lived cache for public app config (banners, settings, fees) — shared across routes.
const PUBLIC_CONFIG_CACHE_TTL_MS = 15 * 60 * 1000;
const publicConfigCache = createInFlightCache({ ttlMs: PUBLIC_CONFIG_CACHE_TTL_MS });

export const invalidatePublicConfigCache = () => {
  publicConfigCache.invalidate();
};

export const publicConfigGetOnce = (url, config = {}) => {
  const safeUrl = typeof url === "string" ? url.trim() : "";
  const { noCache, params, ...axiosConfig } = config || {};
  if (!safeUrl) return Promise.reject(new Error("url is required"));

  if (noCache) {
    return apiClient.get(safeUrl, { params, ...axiosConfig });
  }

  const keyParams =
    params && typeof params === "object" ? { ...params } : params;
  if (keyParams && typeof keyParams === "object") {
    delete keyParams._ts;
  }

  const key = `CONFIG:${safeUrl}:${stableStringify(keyParams)}`;
  return publicConfigCache.getOrCreate(key, () =>
    apiClient.get(safeUrl, { params, ...axiosConfig }),
  );
};

// Public user-app endpoints can be called by multiple components/effects on refresh (and React StrictMode in dev).
// A small in-flight + short TTL cache collapses duplicate requests without changing functionality.
const publicRestaurantsCache = createInFlightCache({ ttlMs: 3000 });
const publicRestaurantMenuCache = createInFlightCache({ ttlMs: 5 * 60 * 1000 });
const publicRestaurantOutletTimingsCache = createInFlightCache({ ttlMs: 5 * 60 * 1000 });
const publicFoodsCache = createInFlightCache({ ttlMs: 3 * 60 * 1000 });
const publicGenericGetCache = createInFlightCache({ ttlMs: 3000 });

export const publicGetOnce = (url, config = {}) => {
  const safeUrl = typeof url === "string" ? url.trim() : "";
  const { noCache, params, ...axiosConfig } = config || {};
  if (!safeUrl) return Promise.reject(new Error("url is required"));

  if (noCache) {
    return apiClient.get(safeUrl, { params, ...axiosConfig });
  }

  const keyParams =
    params && typeof params === "object" ? { ...params } : params;
  if (keyParams && typeof keyParams === "object") {
    // `_ts` is used as a cache-buster in some call sites; ignore it for dedupe purposes.
    delete keyParams._ts;
  }

  const key = `GET:${safeUrl}:${stableStringify(keyParams)}`;
  return publicGenericGetCache.getOrCreate(key, () =>
    apiClient.get(safeUrl, { params, ...axiosConfig }),
  );
};

const getPublicRestaurantsOnce = (params = {}, config = {}) => {
  const { noCache, ...axiosConfig } = config || {};
  if (noCache) {
    return apiClient.get("/food/restaurant/restaurants", {
      params: { limit: 1000, ...params },
      ...axiosConfig,
    });
  }
  const keyParams = { limit: 1000, ...params };
  // `_ts` is an explicit cache-buster in many call sites; ignore it for dedupe purposes.
  if (keyParams && typeof keyParams === "object") {
    delete keyParams._ts;
  }
  const key = `restaurants:${stableStringify(keyParams)}`;
  return publicRestaurantsCache.getOrCreate(key, () =>
    apiClient.get("/food/restaurant/restaurants", {
      params: { limit: 1000, ...params },
      ...axiosConfig,
    }),
  );
};

const getPublicRestaurantMenuOnce = (id, config = {}) => {
  const safeId = String(id || "").trim();
  const { noCache, ...axiosConfig } = config || {};
  if (!safeId) {
    return Promise.resolve({
      data: { success: false, data: null },
      status: 200,
      statusText: "OK",
      headers: {},
      config: {},
    });
  }
  if (noCache) {
    return apiClient.get(`/food/restaurant/restaurants/${safeId}/menu`, {
      ...axiosConfig,
    });
  }
  const key = `menu:${safeId}`;
  return publicRestaurantMenuCache.getOrCreate(key, () =>
    apiClient.get(`/food/restaurant/restaurants/${safeId}/menu`, {
      ...axiosConfig,
    }),
  );
};

const getPublicRestaurantOutletTimingsOnce = (id, config = {}) => {
  const safeId = String(id || "").trim();
  const { noCache, ...axiosConfig } = config || {};
  if (!safeId) {
    return Promise.resolve({
      data: { success: false, data: null },
      status: 200,
      statusText: "OK",
      headers: {},
      config: {},
    });
  }
  if (noCache) {
    return apiClient.get(
      `/food/restaurant/restaurants/${safeId}/outlet-timings`,
      { ...axiosConfig },
    );
  }
  const key = `outletTimings:${safeId}`;
  return publicRestaurantOutletTimingsCache.getOrCreate(key, () =>
    apiClient.get(`/food/restaurant/restaurants/${safeId}/outlet-timings`, {
      ...axiosConfig,
    }),
  );
};

const getPublicFoodsOnce = (params = {}, config = {}) => {
  const { noCache, ...axiosConfig } = config || {};
  const keyParams = { ...(params || {}) };
  if (keyParams && typeof keyParams === "object") {
    delete keyParams._ts;
  }
  if (noCache) {
    return apiClient.get("/food/restaurant/public/foods", {
      params: keyParams,
      ...axiosConfig,
    });
  }
  const key = `publicFoods:${stableStringify(keyParams)}`;
  return publicFoodsCache.getOrCreate(key, () =>
    apiClient.get("/food/restaurant/public/foods", {
      params: keyParams,
      ...axiosConfig,
    }),
  );
};

const toUploadReadyImage = async (file) => file;
const toUploadReadyImages = async (files = []) => Array.from(files || []).filter(Boolean);

/** Single in-flight + short cache for delivery /auth/me - one call per page load / refresh. */
let deliveryMeInFlight = null;
let deliveryMeCached = null;
let deliveryMeCacheTime = 0;
const DELIVERY_ME_CACHE_MS = 3000;

const getDeliveryMeOnce = () => {
  const now = Date.now();
  if (deliveryMeCached && now - deliveryMeCacheTime < DELIVERY_ME_CACHE_MS) {
    return Promise.resolve(deliveryMeCached);
  }
  if (!deliveryMeInFlight) {
    deliveryMeInFlight = authService
      .getMe("delivery")
      .then((res) => {
        deliveryMeCached = res;
        deliveryMeCacheTime = Date.now();
        return res;
      })
      .finally(() => {
        deliveryMeInFlight = null;
      });
  }
  return deliveryMeInFlight;
};

/** Delivery API - OTP login + registration via new backend. */
export const deliveryAPI = {
  deleteAccount: () => apiClient.delete('/food/delivery/account', { contextModule: 'delivery' }),
  getWallet: () => apiClient.get('/food/delivery/wallet', { contextModule: 'delivery' }),
  sendOTP: (phone, _purpose = "login") => {
    if (!phone) return Promise.reject(new Error("Phone is required"));
    return authService.requestDeliveryOtp(phone);
  },
  verifyOTP: (phone, otp, _purpose, _name, fcmToken = null, platform = "web") => {
    if (!phone || !otp)
      return Promise.reject(new Error("Phone and OTP are required"));
    return authService.verifyDeliveryOtp(phone, otp, fcmToken, platform);
  },
  getMe: () => getDeliveryMeOnce(),
  /** Get delivery profile (same as getMe under the hood; maps response to profile shape). */
  getProfile: () =>
    getDeliveryMeOnce().then((res) => ({
      ...res,
      data: {
        ...res.data,
        data: { profile: res.data?.data?.user ?? res.data?.data },
      },
    })),
  getReferralStats: () =>
    apiClient.get("/food/delivery/referrals/stats", {
      contextModule: "delivery",
    }),
  logout: async (refreshToken, fcmTokenOverride = null, platformOverride = null) => {
    deliveryMeCached = null;
    deliveryMeCacheTime = 0;
    try {
      localStorage.removeItem("app:isOnline");
    } catch (_) { }
    const token =
      refreshToken ||
      (typeof localStorage !== "undefined"
        ? localStorage.getItem("delivery_refreshToken")
        : null);
    let fcmToken = fcmTokenOverride;
    let platform = platformOverride || "web";
    if (!fcmToken) {
      const resolved = await resolveLogoutFcmToken("delivery");
      fcmToken = resolved.token;
      platform = resolved.platform;
    }
    return authService.logout(token, fcmToken, platform);
  },
  /** POST /food/delivery/register - multipart FormData (new partner, no token). */
  register: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(
        new Error("FormData with details and document files is required"),
      );
    }
    return apiClient.post("/food/delivery/register", formData);
  },
  /** GET /food/delivery/check-vehicle/:number - check if vehicle number is unique. */
  checkVehicleAvailability: (number) => apiClient.get(`/food/delivery/check-vehicle/${number}`),
  /** PATCH /food/delivery/profile - complete profile after OTP (Bearer token required). */
  completeProfile: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(
        new Error("FormData with details and document files is required"),
      );
    }
    return apiClient.patch("/food/delivery/profile", formData, {
      contextModule: "delivery",
    });
  },
  /** PATCH /food/delivery/profile/details - JSON updates (vehicle number, etc). */
  updateProfileDetails: (payload) =>
    apiClient.patch("/food/delivery/profile/details", payload ?? {}, {
      contextModule: "delivery",
    }),
  /** PATCH /food/delivery/profile - multipart updates for photos/documents (uses same endpoint). */
  updateProfileMultipart: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(new Error("FormData is required"));
    }
    return apiClient.patch("/food/delivery/profile", formData, {
      contextModule: "delivery",
    });
  },
  /** POST /food/delivery/profile/photo-base64 - Flutter in-app camera base64 upload. */
  updateProfilePhotoBase64: (payload) =>
    apiClient.post("/food/delivery/profile/photo-base64", payload ?? {}, {
      contextModule: "delivery",
    }),
  /** PATCH /food/delivery/profile/bank-details - update bank details + PAN (JSON, Bearer required). */
  updateProfile: (payload) =>
    apiClient.patch("/food/delivery/profile/bank-details", payload ?? {}, {
      contextModule: "delivery",
    }),
  /** PATCH /food/delivery/profile/bank-details - multipart updates for bank details + UPI QR (FormData required). */
  updateBankDetailsMultipart: (formData) => {
    if (!formData || !(formData instanceof FormData)) {
      return Promise.reject(new Error("FormData is required"));
    }
    return apiClient.patch("/food/delivery/profile/bank-details", formData, {
      contextModule: "delivery",
    });
  },
  saveFcmToken: (token, platform = "web") => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    const path =
      platform === "mobile" ? "/fcm-tokens/mobile/save" : "/fcm-tokens/save";
    return apiClient.post(
      path,
      { token: String(token), platform },
      { contextModule: "delivery" },
    );
  },
  removeFcmToken: (token, platform = "web") => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    return apiClient.delete(
      `/fcm-tokens/remove/${encodeURIComponent(String(token))}`,
      {
        data: { token: String(token), platform },
        contextModule: "delivery",
      },
    );
  },
  /** GET /food/delivery/support-tickets - list tickets for logged-in delivery partner. */
  getSupportTickets: () =>
    apiClient.get("/food/delivery/support-tickets", {
      contextModule: "delivery",
    }),
  /** POST /food/delivery/support-tickets - create ticket (body: subject, description, category?, priority?). */
  createSupportTicket: (body) =>
    apiClient.post("/food/delivery/support-tickets", body ?? {}, {
      contextModule: "delivery",
    }),
  /** GET /food/delivery/support-tickets/:id - get one ticket (own only). */
  getSupportTicketById: (id) =>
    apiClient.get(`/food/delivery/support-tickets/${id}`, {
      contextModule: "delivery",
    }),
  getOrderEmergencyRequests: () =>
    apiClient.get("/food/delivery/order-emergency-requests", {
      contextModule: "delivery",
    }),
  createOrderEmergencyRequest: (body = {}) =>
    apiClient.post("/food/delivery/order-emergency-requests", body, {
      contextModule: "delivery",
    }),
  getOrderEmergencyRequestById: (id) =>
    apiClient.get(`/food/delivery/order-emergency-requests/${String(id)}`, {
      contextModule: "delivery",
    }),
  /** PATCH /food/delivery/availability - set online/offline (and optional lat/lng). */
  updateOnlineStatus: (isOnline) =>
    apiClient.patch(
      "/food/delivery/availability",
      { status: isOnline ? "online" : "offline" },
      { contextModule: "delivery" },
    ),
  updateLocation: (latitude, longitude, isOnline, extras = {}) =>
    apiClient.patch(
      "/food/delivery/availability",
      { status: isOnline ? "online" : "offline", latitude, longitude, ...extras },
      { contextModule: "delivery" },
    ),
  /** Orders */
  getOrders: (() => {
    // Collapse duplicate list fetches triggered by multiple effects + StrictMode.
    let inFlight = new Map(); // key -> Promise
    let cache = new Map(); // key -> { at, res }
    const CACHE_MS = 2500;

    const stableKey = (p = {}) => {
      const safe = p && typeof p === "object" ? { ...p } : {};
      // Ensure stable ordering + defaults.
      const normalized = { limit: 50, page: 1, ...safe };
      // Remove cache-busters if any.
      delete normalized._ts;
      return JSON.stringify(
        Object.keys(normalized)
          .sort()
          .reduce((acc, k) => {
            acc[k] = normalized[k];
            return acc;
          }, {}),
      );
    };

    return (params = {}) => {
      const key = stableKey(params);
      const now = Date.now();
      const cached = cache.get(key);
      if (cached && now - cached.at < CACHE_MS)
        return Promise.resolve(cached.res);

      const existing = inFlight.get(key);
      if (existing) return existing;

      const p = apiClient
        .get("/food/delivery/orders/available", {
          params: { limit: 50, page: 1, ...params },
          contextModule: "delivery",
        })
        .then((res) => {
          cache.set(key, { at: Date.now(), res });
          return res;
        })
        .finally(() => {
          inFlight.delete(key);
        });

      inFlight.set(key, p);
      return p;
    };
  })(),
  getOrderDetails: (() => {
    // Collapse duplicate calls coming from multiple effects (and React StrictMode in dev).
    let inFlight = new Map(); // key -> Promise
    let cache = new Map(); // key -> { at, res }
    const CACHE_MS = 1200;

    const isProbablyOrderIdentity = (value) => {
      const raw = String(value || "").trim();
      if (!raw) return false;
      // Mongo ObjectId
      return /^[a-f0-9]{24}$/i.test(raw);
    };

    return (orderId) => {
      const key = String(orderId || "").trim();
      if (!isProbablyOrderIdentity(key)) {
        return Promise.resolve({
          data: { success: false, message: "Invalid order id", data: null },
          status: 200,
          statusText: "OK",
          headers: {},
          config: {},
        });
      }

      const now = Date.now();
      const cached = cache.get(key);
      if (cached && now - cached.at < CACHE_MS)
        return Promise.resolve(cached.res);

      const existing = inFlight.get(key);
      if (existing) return existing;

      const p = apiClient
        .get(`/food/delivery/orders/${key}`, { contextModule: "delivery" })
        .then((res) => {
          cache.set(key, { at: Date.now(), res });
          return res;
        })
        .finally(() => {
          inFlight.delete(key);
        });

      inFlight.set(key, p);
      return p;
    };
  })(),
  /** GET /food/delivery/current - fallback for some UI hooks */
  getCurrentDelivery: () => apiClient.get("/food/delivery/orders/current", { contextModule: "delivery" }),
  acceptOrder: (orderId, body = {}) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/accept`,
      body ?? {},
      {
        contextModule: "delivery",
      },
    ),
  rejectOrder: (orderId, body = {}) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/reject`,
      body ?? {},
      {
        contextModule: "delivery",
      },
    ),
  /**
   * PATCH /food/delivery/orders/:orderId/reached-pickup
   * Marks "reached pickup" (arrival at restaurant) in backend order deliveryState.
   */
  confirmReachedPickup: (orderId) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/reached-pickup`,
      {},
      { contextModule: "delivery" },
    ),
  /**
   * Confirm order ID and upload bill image (Picked Up slide).
   * Backend endpoint: PATCH /food/delivery/orders/:id/confirm-pickup
   */
  confirmOrderId: (orderId, confirmedOrderId, location = {}, data = {}) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/confirm-pickup`,
      {
        confirmedOrderId,
        latitude: location.lat,
        longitude: location.lng,
        billImageUrl: data.billImageUrl,
      },
      {
        contextModule: "delivery",
      },
    ),
  confirmReachedDrop: (orderId) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/reached-drop`,
      {},
      {
        contextModule: "delivery",
      },
    ),
  verifyDropOtp: (orderId, otp) =>
    apiClient.post(
      `/food/delivery/orders/${String(orderId)}/verify-drop-otp`,
      { otp: String(otp) },
      {
        contextModule: "delivery",
      },
    ),
  /** POST /food/delivery/orders/:orderId/collect/qr - create Razorpay payment link (COD collection) */
  createCollectQr: (orderId, body = {}) =>
    apiClient.post(
      `/food/delivery/orders/${String(orderId)}/collect/qr`,
      body ?? {},
      {
        contextModule: "delivery",
      },
    ),
  /** GET /food/delivery/orders/:orderId/payment-status - check COD/QR payment status */
  getPaymentStatus: (orderId) =>
    apiClient.get(`/food/delivery/orders/${String(orderId)}/payment-status`, {
      contextModule: "delivery",
    }),

  switchToCash: (orderId) =>
    apiClient.post(`/food/delivery/orders/${String(orderId)}/collect/cash`, {}, {
      contextModule: "delivery",
    }),
  /** Company UPI QR: "Customer paid by UPI". body: { utr? } */
  confirmUpiPayment: (orderId, body = {}) =>
    apiClient.post(`/food/delivery/orders/${String(orderId)}/collect/upi-confirm`, body ?? {}, {
      contextModule: "delivery",
    }),
  /** Running late. body: { reason: traffic|rain|restaurant_delay|other, extraMinutes, note? } */
  reportRunningLate: (orderId, body = {}) =>
    apiClient.post(`/food/delivery/orders/${String(orderId)}/running-late`, body ?? {}, {
      contextModule: "delivery",
    }),
  /** Change the rider could not give back. body: { amount, cashCollected, note? } */
  recordChangeOwed: (orderId, body = {}) =>
    apiClient.post(`/food/delivery/orders/${String(orderId)}/change-owed`, body ?? {}, {
      contextModule: "delivery",
    }),
  getChangeOwed: (orderId) =>
    apiClient.get(`/food/delivery/orders/${String(orderId)}/change-owed`, {
      contextModule: "delivery",
    }),
  completeDelivery: (orderId, body = {}) => {

    // Backward-compatible: older UI calls completeDelivery(orderId, rating, review)
    // where rating is a number (sent as raw JSON like "3"). Normalize to an object.
    let payload = body ?? {};
    if (
      typeof payload === "number" ||
      typeof payload === "string" ||
      payload == null
    ) {
      payload = { rating: payload == null ? null : Number(payload) };
    }
    return apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/complete`,
      payload,
      {
        contextModule: "delivery",
      },
    );
  },
  updateOrderStatus: (orderId, body = {}) =>
    apiClient.patch(
      `/food/delivery/orders/${String(orderId)}/status`,
      body ?? {},
      {
        contextModule: "delivery",
      },
    ),
  /** Registration Re-verification */
  reverify: () =>
    apiClient.post(
      "/food/delivery/reverify",
      {},
      { contextModule: "delivery" },
    ),
  /** GET /food/delivery/wallet - wallet for Pocket/requests page (backend) */
  getWallet: () =>
    apiClient.get("/food/delivery/wallet", { contextModule: "delivery" }),
  /** GET /food/delivery/earnings - earnings summary for Pocket/requests page */
  getEarnings: (params) =>
    apiClient.get("/food/delivery/earnings", {
      params: params ?? {},
      contextModule: "delivery",
    }),
  /** Earning Addons (Hotspots/Bonus) */
  getActiveEarningAddons: () =>
    apiClient.get("/food/delivery/earning-addons/active", {
      contextModule: "delivery",
    }),
  /** GET /food/delivery/trip-history - completed/cancelled/pending trips for delivery partner */
  getTripHistory: (params) =>
    apiClient.get("/food/delivery/trip-history", {
      params: params ?? {},
      contextModule: "delivery",
    }),
  /** GET /food/delivery/pocket-details - single-call week details (trips + transactions) */
  getPocketDetails: (params) =>
    apiClient.get("/food/delivery/pocket-details", {
      params: params ?? {},
      contextModule: "delivery",
    }),
  /** GET /food/delivery/emergency-help - admin-set emergency numbers for delivery partner */
  getEmergencyHelp: () =>
    apiClient.get("/food/delivery/emergency-help", {
      contextModule: "delivery",
    }),
  /** GET /food/delivery/cash-limit - admin-set cash limit for delivery partner */
  getCashLimit: () =>
    apiClient.get("/food/delivery/cash-limit", {
      contextModule: "delivery",
    }),
  createWithdrawalRequest: (body) =>
    apiClient.post("/food/delivery/wallet/withdraw", body ?? {}, {
      contextModule: "delivery"
    }),
  createDepositOrder: (amount) =>
    apiClient.post("/food/delivery/wallet/deposit/order", { amount }, {
      contextModule: "delivery"
    }),
  verifyDepositPayment: (body) =>
    apiClient.post("/food/delivery/wallet/deposit/verify", body ?? {}, {
      contextModule: "delivery"
    }),
  /** Wallet transactions - from wallet response (no separate backend endpoint) */
  getWalletTransactions: (params) =>
    apiClient
      .get("/food/delivery/wallet", {
        params: params ?? {},
        contextModule: "delivery",
      })
      .then((res) => ({
        ...res,
        data: {
          ...res.data,
          data: {
            transactions: res?.data?.data?.wallet?.transactions ?? [],
          },
        },
      })),
  /** Zone discovery */
  getZonesInRadius: (lat, lng, radiusKm = 10) =>
    apiClient.get("/food/zones/nearby", {
      params: { lat, lng, radius: radiusKm },
      contextModule: "delivery",
    }),
};

export const userAPI = {
  deleteCurrentUserAccount: () =>
    apiClient
      .delete('/food/user/account', { contextModule: 'user' })
      .finally(() => {
        clearUserMeCache();
      }),
  /** Get current user profile (Bearer USER). */
  getProfile: () =>
    getUserMeOnce().then((res) => {
      const user =
        res?.data?.data?.user ??
        res?.data?.user ??
        res?.data?.data ??
        res?.data;
      return { ...res, data: { ...res.data, data: { user } } };
    }),
  /** PATCH /food/user/profile (Bearer USER) */
  updateProfile: (body) =>
    apiClient.patch("/food/user/profile", body ?? {}, {
      contextModule: "user",
    }),
  /** Upload and set user profile image (multipart). Field name: file */
  uploadProfileImage: async (file) => {
    if (!file) return Promise.reject(new Error("File is required"));
    const uploadFile = await toUploadReadyImage(file);
    const formData = new FormData();
    formData.append("file", uploadFile);
    return apiClient.post("/food/user/profile/profile-image", formData, {
      contextModule: "user",
    });
  },
  /** GET /food/user/wallet (Bearer USER). Deduped + short-cached. */
  getWallet: (() => {
    let inFlight = null;
    let cached = null;
    let cacheTime = 0;
    const CACHE_MS = 3000;
    return () => {
      const now = Date.now();
      if (cached && now - cacheTime < CACHE_MS) return Promise.resolve(cached);
      if (!inFlight) {
        inFlight = apiClient
          .get("/food/user/wallet", { contextModule: "user" })
          .then((res) => {
            cached = res;
            cacheTime = Date.now();
            return res;
          })
          .finally(() => {
            inFlight = null;
          });
      }
      return inFlight;
    };
  })(),
  /** GET /food/user/referrals/stats (Bearer USER) */
  getReferralStats: () =>
    apiClient.get("/food/user/referrals/stats", { contextModule: "user" }),
  /** GET /food/user/referrals/details (Bearer USER) */
  getReferralDetails: () =>
    apiClient.get("/food/user/referrals/details", { contextModule: "user" }),
  /** POST /food/user/wallet/topup/order (Bearer USER). Body: { amount } */
  createWalletTopupOrder: (amount) =>
    apiClient.post(
      "/food/user/wallet/topup/order",
      { amount: Number(amount) },
      { contextModule: "user" },
    ),
  /** POST /food/user/wallet/topup/verify (Bearer USER) */
  verifyWalletTopupPayment: (body) =>
    apiClient.post("/food/user/wallet/topup/verify", body ?? {}, {
      contextModule: "user",
    }),
  /** GET /food/user/addresses (Bearer USER). Deduped + short-cached. */
  getAddresses: (() => {
    let inFlight = null;
    let cached = null;
    let cacheTime = 0;
    const CACHE_MS = 3000;
    return () => {
      const now = Date.now();
      if (cached && now - cacheTime < CACHE_MS) return Promise.resolve(cached);
      if (!inFlight) {
        inFlight = apiClient
          .get("/food/user/addresses", { contextModule: "user" })
          .then((res) => {
            cached = res;
            cacheTime = Date.now();
            return res;
          })
          .finally(() => {
            inFlight = null;
          });
      }
      return inFlight;
    };
  })(),
  /** POST /food/user/addresses (Bearer USER) */
  addAddress: (body) =>
    apiClient.post("/food/user/addresses", body ?? {}, {
      contextModule: "user",
    }),
  /** PATCH /food/user/addresses/:id (Bearer USER) */
  updateAddress: (id, body) =>
    apiClient.patch(`/food/user/addresses/${String(id)}`, body ?? {}, {
      contextModule: "user",
    }),
  /** DELETE /food/user/addresses/:id (Bearer USER) */
  deleteAddress: (id) =>
    apiClient.delete(`/food/user/addresses/${String(id)}`, {
      contextModule: "user",
    }),
  /** PATCH /food/user/addresses/:id/default (Bearer USER) */
  setDefaultAddress: (id) =>
    apiClient.patch(
      `/food/user/addresses/${String(id)}/default`,
      {},
      { contextModule: "user" },
    ),
  /** POST /food/user/safety-emergency-reports (Bearer USER) */
  createSafetyEmergencyReport: (message) =>
    apiClient.post(
      "/food/user/safety-emergency-reports",
      { message: String(message || "") },
      { contextModule: "user" },
    ),
  /** GET /food/user/safety-emergency-reports (Bearer USER) */
  getMySafetyEmergencyReports: (params) =>
    apiClient.get("/food/user/safety-emergency-reports", {
      params: params ?? {},
      contextModule: "user",
    }),
  /** PUT /food/user/cart (Bearer USER) */
  syncCart: (body) =>
    apiClient.put("/food/user/cart", body ?? {}, { contextModule: "user" }),
  /** Multiple carts, one per restaurant (Bearer USER). */
  /** GET /food/user/carts -> { carts, count, totalItems, latestRestaurantId } */
  listCarts: () => apiClient.get("/food/user/carts", { contextModule: "user" }),
  /** GET /food/user/carts/:restaurantId -> { cart | null } */
  getRestaurantCart: (restaurantId) =>
    apiClient.get(`/food/user/carts/${encodeURIComponent(restaurantId)}`, { contextModule: "user" }),
  /** PUT /food/user/carts/:restaurantId { items, pricing } -> { cart | null }; empty items deletes it */
  saveRestaurantCart: (restaurantId, body) =>
    apiClient.put(`/food/user/carts/${encodeURIComponent(restaurantId)}`, body ?? {}, { contextModule: "user" }),
  /** DELETE /food/user/carts/:restaurantId */
  deleteRestaurantCart: (restaurantId) =>
    apiClient.delete(`/food/user/carts/${encodeURIComponent(restaurantId)}`, { contextModule: "user" }),
  /** DELETE /food/user/carts (every cart) */
  clearAllCarts: () => apiClient.delete("/food/user/carts", { contextModule: "user" }),
  /** GET /food/user/reorder: past delivered orders grouped by store, today's prices. Params: lat, lng, restaurantId, lang, limit. */
  getReorder: (params = {}) =>
    apiClient.get("/food/user/reorder", { params, contextModule: "user" }),
  /**
   * Legacy UI compatibility: update "current user location".
   * We already persist the user's selected location in localStorage in the UI.
   * Keep this as a no-op success so existing flows don't break.
   */
  updateLocation: (_payload) =>
    Promise.resolve({
      data: { success: true, message: "Location saved (client)", data: null },
    }),
  saveFcmToken: (token, options = {}) => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    const platform = options?.platform === "mobile" ? "mobile" : "web";
    const path =
      platform === "mobile" ? "/fcm-tokens/mobile/save" : "/fcm-tokens/save";
    return apiClient.post(
      path,
      { token: String(token), platform },
      { contextModule: "user" },
    );
  },
  removeFcmToken: (token, options = {}) => {
    if (!token) return Promise.reject(new Error("FCM token is required"));
    const platform = options?.platform === "mobile" ? "mobile" : "web";
    return apiClient.delete(
      `/fcm-tokens/remove/${encodeURIComponent(String(token))}`,
      {
        data: { token: String(token), platform },
        contextModule: "user",
      },
    );
  },
  testFcmNotification: (options = {}) => {
    const platform = options?.platform === "mobile" ? "mobile" : "web";
    return apiClient.post("/fcm-tokens/test", { platform }, { contextModule: "user" });
  },
};
export const locationAPI = createStubAPI();
export const zoneAPI = {
  /** Public: the customer's service zone at a point. { exact: true }: only if the point is inside a zone (placing a restaurant). */
  detectZone: (lat, lng, { exact = false } = {}) =>
    apiClient.get("/food/zones/detect", {
      params: { lat, lng, ...(exact ? { exact: true } : {}) },
    }),
  /** Public: list active zones (for onboarding dropdowns). */
  getPublicZones: (params = {}, config = {}) =>
    apiClient.get("/food/zones/public", { params: params ?? {}, ...config }),
  /** Public: is ordering paused here by the admin? { paused, message, resumeAt, zoneId }. Pass { zoneId } or { lat, lng }. */
  getServiceStatus: (params = {}) =>
    apiClient.get("/food/public/service-status", { params: params ?? {} }),
};
export const uploadAPI = {
  /**
   * Upload a single image file to the backend (VPS storage, nginx-served).
   * @param {File|Blob} file
   * @param {{ folder: string }} options - folder is required
   */
  uploadMedia: async (file, options = {}) => {
    if (!file) {
      return Promise.reject(new Error("File is required for upload"));
    }
    if (!options.folder || !String(options.folder).trim()) {
      return Promise.reject(new Error("Folder is required for upload"));
    }

    const uploadFile = await toUploadReadyImage(file);
    const folder = String(options.folder).trim();

    const formData = new FormData();
    formData.append("folder", folder);
    formData.append("file", uploadFile);

    const response = await apiClient.post("/uploads/image", formData, {
      params: { folder },
      headers: { "Content-Type": "multipart/form-data" },
      // Uploads need a signed-in user, and the URL alone says nothing about
      // which panel is asking -- so send the token of the panel we are in.
      contextModule: uploadContextModule(),
    });

    const payload = response?.data?.data;
    if (payload?.url) {
      payload.url = resolveMediaUrl(payload.url);
    }

    return response;
  },

  /**
   * Upload one dish video (MP4 or WebM, up to 12 MB). Restaurant and admin
   * panels only. Resolves to the stored video's absolute url.
   * @param {File} file
   * @param {{ folder?: string, onProgress?: (percent: number) => void }} options
   */
  uploadVideo: async (file, options = {}) => {
    if (!file) throw new Error("File is required for upload")
    const folder = String(options.folder || "food/items/videos").trim()
    const formData = new FormData()
    formData.append("folder", folder)
    formData.append("file", file)

    const response = await apiClient.post("/uploads/video", formData, {
      params: { folder },
      headers: { "Content-Type": "multipart/form-data" },
      contextModule: uploadContextModule(),
      // A video takes longer than the default request timeout.
      timeout: 180000,
      onUploadProgress: (event) => {
        if (options.onProgress && event.total) {
          options.onProgress(Math.round((event.loaded / event.total) * 100))
        }
      },
    })
    const url = response?.data?.data?.url
    return url ? resolveMediaUrl(url) : ""
  },
};

/** Which panel's sign-in an upload travels with, from the page it is made on. */
function uploadContextModule() {
  const path = typeof window !== "undefined" ? window.location.pathname : ""
  if (path.startsWith("/admin")) return "admin"
  if (path.startsWith("/food/restaurant") || path.startsWith("/restaurant")) return "restaurant"
  if (path.startsWith("/food/delivery") || path.startsWith("/delivery")) return "delivery"
  return "user"
}
/** Order API (user app – Bearer USER token). Minimal calls: single create/verify, list/details cached by caller. */
export const orderAPI = {
  calculateOrder: (payload) =>
    apiClient.post("/food/orders/calculate", payload ?? {}, {
      contextModule: "user",
    }),
  createOrder: (payload) =>
    apiClient.post("/food/orders", payload ?? {}, { contextModule: "user" }),
  verifyPayment: (body) =>
    apiClient.post("/food/orders/verify-payment", body ?? {}, {
      contextModule: "user",
    }),
  abandonOnlinePayment: (orderId) =>
    apiClient.delete(`/food/orders/${String(orderId)}/pending-payment`, {
      contextModule: "user",
    }),
  getOrders: (() => {
    const inFlight = new Map();
    const cache = new Map();
    const CACHE_MS = 2000;

    const stableOrdersKey = (params = {}) => {
      const safe = params && typeof params === "object" ? { ...params } : {};
      const normalized = { limit: 20, page: 1, ...safe };
      delete normalized._ts;
      return JSON.stringify(
        Object.keys(normalized)
          .sort()
          .reduce((acc, key) => {
            acc[key] = normalized[key];
            return acc;
          }, {}),
      );
    };

    return (params = {}) => {
      const key = stableOrdersKey(params);
      const now = Date.now();
      const cachedHit = cache.get(key);
      if (cachedHit && now - cachedHit.at < CACHE_MS) {
        return Promise.resolve(cachedHit.res);
      }

      const existing = inFlight.get(key);
      if (existing) return existing;

      const request = apiClient
        .get("/food/orders", {
          params: { limit: 20, page: 1, ...params },
          contextModule: "user",
        })
        .then((res) => {
          const payload = res?.data?.data;

          // Normalize backend paginated shape:
          // { data: { data: [...], meta: { total, page, limit, totalPages } } }
          // into UI-friendly:
          // { data: { orders: [...], pagination: { total, page, limit, pages } } }
          if (
            payload &&
            typeof payload === "object" &&
            Array.isArray(payload.data) &&
            payload.meta &&
            typeof payload.meta === "object"
          ) {
            const meta = payload.meta;
            const normalizedRes = {
              ...res,
              data: {
                ...res.data,
                data: {
                  ...payload,
                  orders: payload.data,
                  pagination: {
                    total: Number(meta.total || 0),
                    page: Number(meta.page || 1),
                    limit: Number(meta.limit || params.limit || 20),
                    pages: Number(meta.totalPages || 1),
                  },
                },
              },
            };
            cache.set(key, { at: Date.now(), res: normalizedRes });
            return normalizedRes;
          }

          cache.set(key, { at: Date.now(), res });
          return res;
        })
        .finally(() => {
          inFlight.delete(key);
        });

      inFlight.set(key, request);
      return request;
    };
  })(),
  getOrderDetails: (() => {
    const inFlight = new Map();
    const cache = new Map();
    /** Dedupes overlapping calls (StrictMode, poll + socket) without hiding fresh data for long. */
    const CACHE_MS = 800;

    return (orderId, options = {}) => {
      const key = String(orderId ?? "").trim();
      if (!key) {
        return Promise.reject(new Error("orderId required"));
      }

      const force = options.force === true;
      const now = Date.now();
      if (!force) {
        const hit = cache.get(key);
        if (hit && now - hit.at < CACHE_MS) {
          return Promise.resolve(hit.res);
        }
      }

      const pending = inFlight.get(key);
      if (pending) return pending;

      const p = apiClient
        .get(`/food/orders/${key}`, { contextModule: "user" })
        .then((res) => {
          cache.set(key, { at: Date.now(), res });
          return res;
        })
        .finally(() => {
          inFlight.delete(key);
        });

      inFlight.set(key, p);
      return p;
    };
  })(),
  cancelOrder: (orderId, body = {}) =>
    apiClient.patch(`/food/orders/${String(orderId)}/cancel`, body ?? {}, {
      contextModule: "user",
    }),
  updateOrderInstructions: (orderId, instructions) =>
    apiClient.patch(`/food/orders/${String(orderId)}/instructions`, { instructions }, {
      contextModule: "user",
    }),
  submitOrderRatings: (orderId, body = {}) =>
    apiClient.patch(`/food/orders/${String(orderId)}/ratings`, body ?? {}, { contextModule: "user" }),
  /** The bill (JSON), the same one the app shows. */
  getOrderInvoice: (orderId) =>
    apiClient.get(`/food/orders/${String(orderId)}/invoice`, { contextModule: "user" }),
  /** The printable bill page (HTML string). */
  getOrderInvoiceHtml: (orderId) =>
    apiClient.get(`/food/orders/${String(orderId)}/invoice.html`, { contextModule: "user", responseType: "text" }),
  /** Submit a complaint for an order (user). */
  submitComplaint: (payload) =>
    apiClient.post(
      "/food/user/support/ticket",
      {
        type: "order",
        orderId: payload.orderId,
        issueType: payload.complaintType,
        description: `${payload.subject}: ${payload.description}`,
      },
      { contextModule: "user" }
    ),
};

const DINING_BOOKINGS_STORAGE_KEY = "food_dining_bookings_v1";

const safeJsonParse = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const getStoredBookings = () => {
  if (typeof localStorage === "undefined") return [];
  const parsed = safeJsonParse(
    localStorage.getItem(DINING_BOOKINGS_STORAGE_KEY) || "[]",
    [],
  );
  return Array.isArray(parsed) ? parsed : [];
};

const saveStoredBookings = (bookings) => {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(
    DINING_BOOKINGS_STORAGE_KEY,
    JSON.stringify(Array.isArray(bookings) ? bookings : []),
  );
};

const getStoredModuleUser = (module) => {
  if (typeof localStorage === "undefined") return null;
  const parsed = safeJsonParse(
    localStorage.getItem(`${module}_user`) || "null",
    null,
  );
  return parsed && typeof parsed === "object" ? parsed : null;
};

const normalizeName = (restaurant) =>
  restaurant?.name || restaurant?.restaurantName || "Restaurant";

const normalizeRestaurantShape = (restaurant) => {
  if (!restaurant || typeof restaurant !== "object") return null;
  return {
    _id: restaurant?._id || restaurant?.id || null,
    id: restaurant?.id || restaurant?._id || null,
    restaurantId: restaurant?.restaurantId || restaurant?._id || restaurant?.id || null,
    restaurantNameNormalized:
      restaurant?.restaurantNameNormalized || restaurant?.slug || "",
    slug: restaurant?.slug || "",
    name: normalizeName(restaurant),
    restaurantName: restaurant?.restaurantName || normalizeName(restaurant),
    profileImage: restaurant?.profileImage || null,
    coverImages: Array.isArray(restaurant?.coverImages)
      ? restaurant.coverImages
      : [],
    menuImages: Array.isArray(restaurant?.menuImages) ? restaurant.menuImages : [],
    image:
      restaurant?.coverImages?.[0]?.url ||
      restaurant?.coverImages?.[0] ||
      restaurant?.menuImages?.[0]?.url ||
      restaurant?.menuImages?.[0] ||
      restaurant?.image ||
      restaurant?.profileImage?.url ||
      (typeof restaurant?.profileImage === "string"
        ? restaurant.profileImage
        : ""),
    location: restaurant?.location || null,
  };
};

const collectRestaurantBookingKeys = (restaurantCandidate) => {
  if (!restaurantCandidate) return [];

  const raw =
    typeof restaurantCandidate === "object"
      ? restaurantCandidate
      : { _id: restaurantCandidate, id: restaurantCandidate, restaurantId: restaurantCandidate };

  const values = [
    raw?._id,
    raw?.id,
    raw?.restaurantId,
    raw?.slug,
    raw?.restaurantNameNormalized,
    raw?.restaurant?._id,
    raw?.restaurant?.id,
    raw?.restaurant?.restaurantId,
    raw?.restaurant?.slug,
    raw?.restaurant?.restaurantNameNormalized,
  ];

  return Array.from(
    new Set(
      values
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  );
};

const buildLocalBookingId = () =>
  `dbook_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const buildDisplayBookingId = () => `TB${Date.now().toString().slice(-8)}`;

const getCurrentUserForBookings = async () => {
  const storedUser = getStoredModuleUser("user");
  if (storedUser) return storedUser;

  try {
    const me = await authService.getMe("user");
    return me?.data?.data?.user || me?.data?.user || me?.data?.data || null;
  } catch {
    return null;
  }
};

const normalizeBookingUser = (candidate) => {
  if (!candidate || typeof candidate !== "object") return null;
  const name = String(candidate?.name || candidate?.fullName || "").trim();
  const phone = String(
    candidate?.phone || candidate?.mobile || candidate?.phoneNumber || "",
  ).trim();
  const email = String(candidate?.email || "").trim();

  return {
    _id: candidate?._id || candidate?.id || null,
    id: candidate?.id || candidate?._id || null,
    name,
    phone,
    email,
  };
};

const byLatest = (a, b) =>
  new Date(b?.createdAt || b?.date || 0).getTime() -
  new Date(a?.createdAt || a?.date || 0).getTime();

export const diningAPI = {
  getCategories: (params = {}) =>
    apiClient.get("/food/dining/categories/public", { params }),
  getRestaurants: (params = {}) =>
    apiClient.get("/food/dining/restaurants/public", { params }),
  getHeroBanners: () => apiClient.get("/food/hero-banners/dining/public"),
  getRestaurantBySlug: (slug) =>
    apiClient.get(`/food/restaurant/restaurants/${String(slug)}`),
  getOfferBanners: () => Promise.resolve({ data: { success: true, data: [] } }),
  getStories: () => Promise.resolve({ data: { success: true, data: [] } }),
  getBankOffers: () => Promise.resolve({ data: { success: true, data: [] } }),
  getBookings: async () => {
    const bookings = getStoredBookings();
    const user = await getCurrentUserForBookings();

    const userId = user?._id || user?.id || null;
    const userPhone = String(user?.phone || "").trim();
    const userEmail = String(user?.email || "")
      .trim()
      .toLowerCase();

    const filtered = bookings
      .filter((booking) => {
        if (userId) {
          return (
            String(booking?.userId || "") === String(userId) ||
            String(booking?.user?._id || booking?.user?.id || "") ===
            String(userId)
          );
        }

        if (userPhone) {
          return String(booking?.user?.phone || "").trim() === userPhone;
        }

        if (userEmail) {
          return (
            String(booking?.user?.email || "")
              .trim()
              .toLowerCase() === userEmail
          );
        }

        return false;
      })
      .sort(byLatest);

    return Promise.resolve({ data: { success: true, data: filtered } });
  },
  getRestaurantBookings: (restaurantRef) => {
    const keys = collectRestaurantBookingKeys(restaurantRef);
    const bookings = getStoredBookings();

    const filtered = bookings
      .filter((booking) => {
        if (keys.length === 0) return false;
        const bookingKeys = collectRestaurantBookingKeys({
          restaurantId: booking?.restaurantId,
          ...(booking?.restaurant && typeof booking.restaurant === "object"
            ? booking.restaurant
            : {}),
        });
        return bookingKeys.some((value) => keys.includes(value));
      })
      .sort(byLatest);

    return Promise.resolve({ data: { success: true, data: filtered } });
  },
  updateBookingStatusRestaurant: (bookingId, status) => {
    const id = String(bookingId || "").trim();
    const nextStatus = String(status || "")
      .trim()
      .toLowerCase();
    const bookings = getStoredBookings();

    const next = bookings.map((booking) => {
      const bookingKey = String(booking?._id || booking?.id || "");
      if (bookingKey !== id) return booking;
      return {
        ...booking,
        status: nextStatus || booking?.status || "confirmed",
        updatedAt: new Date().toISOString(),
      };
    });

    saveStoredBookings(next);
    const updated =
      next.find(
        (booking) => String(booking?._id || booking?.id || "") === id,
      ) || null;

    return Promise.resolve({
      data: { success: Boolean(updated), data: updated },
    });
  },
  createReview: (payload = {}) => {
    const bookingId = String(payload?.bookingId || "").trim();
    if (!bookingId) {
      return Promise.resolve({
        data: { success: false, message: "bookingId is required", data: null },
      });
    }

    const bookings = getStoredBookings();
    const next = bookings.map((booking) => {
      const bookingKey = String(booking?._id || booking?.id || "");
      if (bookingKey !== bookingId) return booking;
      return {
        ...booking,
        review: {
          rating: Number(payload?.rating || 0),
          comment: String(payload?.comment || "").trim(),
          createdAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      };
    });

    saveStoredBookings(next);
    const updated =
      next.find(
        (booking) => String(booking?._id || booking?.id || "") === bookingId,
      ) || null;

    return Promise.resolve({
      data: { success: Boolean(updated), data: updated },
    });
  },
  createBooking: async (payload = {}) => {
    const restaurantId = String(
      payload?.restaurant ||
      payload?.restaurantId ||
      payload?.restaurantRef?._id ||
      payload?.restaurantRef?.id ||
      payload?.restaurantRef?.restaurant?._id ||
      payload?.restaurantRef?.restaurant?.id ||
      payload?.restaurant?._id ||
      payload?.restaurant?.id ||
      "",
    ).trim();

    if (!restaurantId) {
      return Promise.resolve({
        data: {
          success: false,
          message: "Restaurant is required",
          data: null,
        },
      });
    }

    let restaurantData =
      normalizeRestaurantShape(payload?.restaurantRef) ||
      normalizeRestaurantShape(payload?.restaurant?.restaurant) ||
      normalizeRestaurantShape(payload?.restaurant);
    if (!restaurantData) {
      try {
        const restaurantRes = await apiClient.get(
          `/food/restaurant/restaurants/${String(restaurantId)}`,
        );
        const rawRestaurant =
          restaurantRes?.data?.data?.restaurant ||
          restaurantRes?.data?.data ||
          null;
        restaurantData = normalizeRestaurantShape(rawRestaurant);
      } catch {
        restaurantData = {
          _id: restaurantId,
          id: restaurantId,
          name: "Restaurant",
          restaurantName: "Restaurant",
          profileImage: null,
          image: "",
          location: null,
          slug: "",
        };
      }
    }

    const payloadUser = normalizeBookingUser(payload?.userRef || payload?.user);
    const resolvedUser =
      payloadUser ||
      normalizeBookingUser(await getCurrentUserForBookings()) ||
      null;
    const nowIso = new Date().toISOString();
    const localBookingId = buildLocalBookingId();

    const booking = {
      _id: localBookingId,
      id: localBookingId,
      bookingId: buildDisplayBookingId(),
      restaurantId,
      restaurant: restaurantData,
      userId: resolvedUser?._id || resolvedUser?.id || null,
      user: {
        _id: resolvedUser?._id || resolvedUser?.id || null,
        id: resolvedUser?.id || resolvedUser?._id || null,
        name: resolvedUser?.name || "Guest",
        phone: resolvedUser?.phone || "",
        email: resolvedUser?.email || "",
      },
      guests: Math.max(1, Number(payload?.guests) || 1),
      date: new Date(payload?.date || nowIso).toISOString(),
      timeSlot: String(payload?.timeSlot || "").trim(),
      specialRequest: String(payload?.specialRequest || "").trim(),
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const bookings = getStoredBookings();
    const next = [booking, ...bookings].sort(byLatest);
    saveStoredBookings(next);

    return Promise.resolve({
      data: {
        success: true,
        message: "Booking created successfully",
        data: booking,
      },
    });
  },
};
export const heroBannerAPI = createStubAPI();
export const publicAPI = createStubAPI();
