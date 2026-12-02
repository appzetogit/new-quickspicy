import { useCallback, useEffect, useMemo, useState } from "react";
import io from "socket.io-client";
import { adminAPI } from "@food/api";
import { API_BASE_URL } from "@food/api/config";
import { keepSocketAuthorised, socketAuthFor, socketOrigin } from "@/services/api/axios";
import { registerWebPushForCurrentModule, showAdminAlert } from "@food/utils/firebaseMessaging";

const STORAGE_KEY = "admin_notifications_dismissed_v1";
const UPDATE_EVENT = "adminNotificationsUpdated";

const safeParse = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const getDismissedIds = () => {
  if (typeof localStorage === "undefined") return [];
  const parsed = safeParse(localStorage.getItem(STORAGE_KEY) || "[]", []);
  return Array.isArray(parsed) ? parsed : [];
};

const saveDismissedIds = (ids) => {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.isArray(ids) ? ids : []));
};

export const dispatchAdminNotificationsUpdated = () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(UPDATE_EVENT));
};

const toDateValue = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.getTime() : 0;
};

const toDateLabel = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "N/A";
  return date.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

const uniqueById = (items = []) => {
  const map = new Map();
  for (const item of items) {
    if (!item?.id) continue;
    map.set(item.id, item);
  }
  return [...map.values()];
};

const joinMeta = (...parts) => parts.filter(Boolean).join(" • ");

const mapPendingRestaurants = (rows = []) =>
  (Array.isArray(rows) ? rows : []).map((item) => ({
    id: `approval-restaurant-${String(item?._id || item?.id || "")}`,
    title: "Restaurant Approval Pending",
    message: `${item?.restaurantName || "Restaurant"} submitted a restaurant approval request. Owner: ${item?.ownerName || "N/A"}. Contact: ${item?.ownerPhone || "N/A"}.`,
    type: "approval",
    category: "restaurant_approval",
    path: "/admin/food/restaurants/joining-request",
    createdAt: item?.createdAt || item?.updatedAt,
    timeLabel: toDateLabel(item?.createdAt || item?.updatedAt),
    metaLabel: joinMeta(item?.restaurantName, item?.ownerName, item?.ownerPhone),
  }));

const mapDeliveryJoinRequests = (response) => {
  const payload = response?.data?.data;
  const rows =
    payload?.partners ||
    payload?.data ||
    payload?.items ||
    response?.data?.partners ||
    [];

  return (Array.isArray(rows) ? rows : []).map((item) => ({
    id: `approval-delivery-${String(item?._id || item?.id || "")}`,
    title: "Delivery Partner Approval Pending",
    message: `${item?.name || "Delivery partner"} submitted a joining request. Phone: ${item?.phone || "N/A"}. Email: ${item?.email || "N/A"}.`,
    type: "approval",
    category: "delivery_approval",
    path: "/admin/food/delivery-partners/join-request",
    createdAt: item?.createdAt || item?.updatedAt,
    timeLabel: toDateLabel(item?.createdAt || item?.updatedAt),
    metaLabel: joinMeta(item?.name, item?.phone, item?.email),
  }));
};

const mapFoodApprovals = (response) => {
  const payload = response?.data?.data;
  const rows =
    payload?.requests ||
    payload?.items ||
    payload?.data ||
    response?.data?.requests ||
    [];

  return (Array.isArray(rows) ? rows : []).map((item) => ({
    id: `approval-food-${String(item?._id || item?.id || "")}`,
    title: "Food Approval Pending",
    message: `${item?.itemName || "Food item"} from ${item?.restaurantName || "Restaurant"} is waiting for review. Category: ${item?.category || item?.type || "N/A"}.`,
    type: "approval",
    category: "food_approval",
    path: "/admin/food/food-approval",
    createdAt: item?.requestedAt || item?.createdAt || item?.updatedAt,
    timeLabel: toDateLabel(item?.requestedAt || item?.createdAt || item?.updatedAt),
    metaLabel: joinMeta(item?.restaurantName, item?.itemName, item?.category || item?.type),
  }));
};

const mapPendingAddons = (response) => {
  const rows = response?.data?.data?.addons || [];

  return (Array.isArray(rows) ? rows : []).map((item) => ({
    id: `approval-addon-${String(item?._id || item?.id || "")}`,
    title: "Add-on Approval Pending",
    message: `${item?.draft?.name || "Add-on"} from ${item?.restaurant?.name || "Restaurant"} is waiting for review.`,
    type: "approval",
    category: "addon_approval",
    path: "/admin/food/addons",
    createdAt: item?.requestedAt || item?.createdAt,
    timeLabel: toDateLabel(item?.requestedAt || item?.createdAt),
    metaLabel: joinMeta(item?.restaurant?.name, item?.draft?.name),
  }));
};

const mapUserRestaurantSupport = (response) => {
  const payload = response?.data?.data;
  const rows =
    payload?.tickets ||
    payload?.items ||
    payload?.data ||
    response?.data?.tickets ||
    [];

  return (Array.isArray(rows) ? rows : [])
    .filter((item) => !["resolved", "closed"].includes(String(item?.status || "").toLowerCase()))
    .map((item) => {
      const isRestaurantTicket = item?.source === "restaurant";
      const title = isRestaurantTicket ? "Restaurant Support Ticket" : "User Support Ticket";
      const message = isRestaurantTicket
        ? `${item?.restaurantName || "Restaurant"} raised a support ticket. Subject: ${item?.subject || item?.issueType || "N/A"}. Status: ${item?.status || "open"}.`
        : `${item?.user?.name || "User"} raised a support ticket${item?.restaurantName ? ` for ${item.restaurantName}` : ""}. Issue: ${item?.issueType || item?.type || "N/A"}. Status: ${item?.status || "open"}.`;

      const metaLabel = isRestaurantTicket
        ? joinMeta(item?.restaurantName, item?.subject || item?.issueType, item?.status)
        : joinMeta(item?.user?.name, item?.user?.phone, item?.issueType || item?.type, item?.status);

      return {
        id: `support-main-${String(item?._id || item?.id || "")}`,
        title,
        message,
        type: "support",
        category: "support",
        path: "/admin/food/support-tickets",
        createdAt: item?.createdAt || item?.updatedAt,
        timeLabel: toDateLabel(item?.createdAt || item?.updatedAt),
        metaLabel,
      };
    });
};

const mapDeliverySupport = (response) => {
  const payload = response?.data?.data;
  const rows =
    payload?.tickets ||
    payload?.items ||
    payload?.data ||
    response?.data?.tickets ||
    [];

  return (Array.isArray(rows) ? rows : [])
    .filter((item) => !["resolved", "closed"].includes(String(item?.status || "").toLowerCase()))
    .map((item) => ({
      id: `support-delivery-${String(item?._id || item?.id || "")}`,
      title: "Delivery Support Ticket",
      message: `${item?.deliveryPartner?.name || "Delivery partner"} raised a support ticket. Subject: ${item?.subject || "N/A"}. Priority: ${item?.priority || "medium"}. Status: ${item?.status || "open"}.`,
      type: "support",
      category: "delivery_support",
      path: "/admin/food/delivery-support-tickets",
      createdAt: item?.createdAt || item?.updatedAt,
      timeLabel: toDateLabel(item?.createdAt || item?.updatedAt),
      metaLabel: joinMeta(item?.deliveryPartner?.name, item?.deliveryPartner?.phone, item?.priority, item?.status),
    }));
};

const pendingWithdrawalRows = (response) => {
  const rows = response?.data?.data?.requests || [];
  return (Array.isArray(rows) ? rows : []).filter(
    (item) => String(item?.status || "").toLowerCase() === "pending"
  );
};

const money = (value) => `₹${Number(value || 0).toLocaleString("en-IN")}`;

const mapRestaurantWithdrawals = (response) =>
  pendingWithdrawalRows(response).map((item) => ({
    id: `withdraw-restaurant-${String(item?._id || item?.id || "")}`,
    title: "Restaurant Withdrawal Request",
    message: `${item?.restaurantName || "Restaurant"} (${item?.restaurantIdString || "N/A"}) requested a withdrawal of ${money(item?.amount)}.`,
    type: "withdrawal",
    category: "restaurant_withdrawal",
    path: "/admin/food/restaurant-withdraws",
    createdAt: item?.createdAt,
    timeLabel: toDateLabel(item?.createdAt),
    metaLabel: joinMeta(item?.restaurantName, item?.restaurantIdString, money(item?.amount)),
  }));

const mapDeliveryWithdrawals = (response) =>
  pendingWithdrawalRows(response).map((item) => ({
    id: `withdraw-delivery-${String(item?._id || item?.id || "")}`,
    title: "Delivery Partner Withdrawal Request",
    message: `${item?.deliveryName || "Delivery partner"} (${item?.deliveryIdString || "N/A"}) requested a withdrawal of ${money(item?.amount)}.`,
    type: "withdrawal",
    category: "delivery_withdrawal",
    path: "/admin/food/delivery-withdrawal",
    createdAt: item?.createdAt,
    timeLabel: toDateLabel(item?.createdAt),
    metaLabel: joinMeta(item?.deliveryName, item?.deliveryIdString, money(item?.amount)),
  }));

const mapExpiredFssai = (response) => {
  const payload = response?.data?.data;
  const rows = payload?.items || payload?.data || response?.data?.items || [];

  return (Array.isArray(rows) ? rows : []).map((item) => ({
    id: String(item?.id || `fssai-expired-${item?.restaurantId || ""}`),
    title: item?.title || "FSSAI License Expired",
    message:
      item?.message ||
      `${item?.restaurantName || "Restaurant"} FSSAI license has expired.`,
    type: "compliance",
    category: "fssai_expired",
    path: "/admin/food/restaurants",
    createdAt: item?.createdAt || item?.fssaiExpiry,
    timeLabel: toDateLabel(item?.createdAt || item?.fssaiExpiry),
    metaLabel: joinMeta(item?.restaurantName, item?.ownerName, item?.ownerPhone, item?.fssaiNumber),
  }));
};

/**
 * Banners and coupons about to end. The id carries the end date, so dismissing
 * the alert hides it for that end date only: extend the banner and it is
 * announced again as the new date approaches.
 */
const mapEndingSoon = (response) => {
  const payload = response?.data?.data;
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const now = new Date().toISOString();

  return rows.map((item) => ({
    id: `ending-${item.kind}-${item.id}-${String(item.endDate || "").slice(0, 10)}`,
    title: `${item.typeLabel || "Banner"} ${item.endingLabel || "ending soon"}`,
    message: `"${item.title || "Untitled"}" (${item.zoneName || "All zones"}) ends on ${item.endDateLabel || toDateLabel(item.endDate)}. Extend the end date or plan what replaces it.`,
    type: "reminder",
    category: "ending_soon",
    path: item.path || "/admin/food/promotional-banner",
    // Shown as current for as long as it is in the window, so it stays near the top.
    createdAt: now,
    timeLabel: item.endingLabel || "",
    metaLabel: joinMeta(item.typeLabel, item.zoneName, item.endDateLabel),
  }));
};

const ALERT_PREFIX = "alert-";

/**
 * Every alert the server sent this admin (kept when it was sent), so whatever
 * popped up as a toast or push is in the list too -- not only what can be
 * rebuilt from a pending queue (profile and bank changes, chats, rider
 * documents, a restaurant sending its request again after a rejection ...).
 */
const mapAdminAlerts = (response) => {
  const rows = response?.data?.data?.items || [];
  return (Array.isArray(rows) ? rows : []).map((item) => ({
    id: `${ALERT_PREFIX}${item.id}`,
    title: item.title || "Admin alert",
    message: item.message || "",
    type: "alert",
    category: item.category || "admin_alert",
    path: String(item.link || "").startsWith("/admin") ? item.link : "",
    createdAt: item.createdAt,
    timeLabel: toDateLabel(item.createdAt),
    metaLabel: "",
    // What the alert is about, to skip it while the same request is listed already.
    refs: [item?.metadata?.id, item?.metadata?.withdrawalId, item?.metadata?.partnerId]
      .filter(Boolean)
      .map(String),
  }));
};

/** The record id at the end of a pending-queue item id ("approval-food-<id>"). */
const refOf = (id = "") => String(id).split("-").pop();

/**
 * One socket for the whole panel, however many components use this hook (the
 * navbar bell and the notifications page are often mounted together). The
 * server puts admin sockets in the `admin:all` room on connect, where every
 * notifyAdminsSafely call emits `admin_notification`.
 */
let liveSocket = null;
let liveUsers = 0;

const connectLive = () => {
  liveUsers += 1;
  if (liveSocket) return;
  // Browser push for when the panel is closed or in another tab. Throttled inside.
  registerWebPushForCurrentModule("/admin").catch(() => {});
  const origin = socketOrigin();
  if (!API_BASE_URL || !origin.startsWith("http")) return;
  liveSocket = io(origin, {
    transports: ["websocket", "polling"],
    auth: socketAuthFor("admin"),
    reconnection: true,
    reconnectionDelayMax: 10000,
  });
  keepSocketAuthorised(liveSocket, "admin");
  liveSocket.on("admin_notification", (payload) => showAdminAlert(payload || {}));
};

const disconnectLive = () => {
  liveUsers = Math.max(0, liveUsers - 1);
  if (liveUsers || !liveSocket) return;
  liveSocket.disconnect();
  liveSocket = null;
};

export default function useAdminNotifications(options = {}) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(Boolean(options?.autoload !== false));

  const loadNotifications = useCallback(async () => {
    try {
      setLoading(true);
      const dismissed = new Set(getDismissedIds());

      // Settled, not all: a sub-admin without access to one source (a 403)
      // used to empty the whole bell. Each source now fails on its own.
      const settled = await Promise.allSettled([
        adminAPI.getPendingRestaurants(),
        adminAPI.getDeliveryPartnerJoinRequests({ page: 1, limit: 50 }),
        adminAPI.getPendingFoodApprovals({ page: 1, limit: 50 }),
        adminAPI.getSupportTicketsAdmin({ page: 1, limit: 50, source: "all" }),
        adminAPI.getDeliverySupportTickets({ page: 1, limit: 50 }),
        adminAPI.getExpiredFssaiNotifications(),
        adminAPI.getEndingSoonAlerts(),
        adminAPI.getRestaurantAddons({ approvalStatus: "pending", page: 1, limit: 50 }),
        adminAPI.getWithdrawals({ status: "pending", page: 1, limit: 50 }),
        adminAPI.getDeliveryWithdrawals({ status: "pending", page: 1, limit: 50 }),
        adminAPI.getAdminAlertInbox({ page: 1, limit: 50 }),
      ]);
      const [
        restaurantsRes,
        deliveryJoinRes,
        foodApprovalRes,
        supportRes,
        deliverySupportRes,
        fssaiExpiredRes,
        endingSoonRes,
        addonApprovalRes,
        restaurantWithdrawRes,
        deliveryWithdrawRes,
        alertInboxRes,
      ] = settled.map((r) => (r.status === "fulfilled" ? r.value : null));

      const restaurantRows =
        restaurantsRes?.data?.data ||
        restaurantsRes?.data?.restaurants ||
        [];

      const queued = uniqueById([
        ...mapPendingRestaurants(restaurantRows),
        ...mapDeliveryJoinRequests(deliveryJoinRes),
        ...mapFoodApprovals(foodApprovalRes),
        ...mapPendingAddons(addonApprovalRes),
        ...mapRestaurantWithdrawals(restaurantWithdrawRes),
        ...mapDeliveryWithdrawals(deliveryWithdrawRes),
        ...mapUserRestaurantSupport(supportRes),
        ...mapDeliverySupport(deliverySupportRes),
        ...mapExpiredFssai(fssaiExpiredRes),
        ...mapEndingSoon(endingSoonRes),
      ]).filter((item) => !dismissed.has(item.id));
      const queuedRefs = new Set(queued.map((item) => refOf(item.id)));
      const alerts = mapAdminAlerts(alertInboxRes).filter(
        (item) => !item.refs.some((ref) => queuedRefs.has(ref))
      );

      const aggregated = [...queued, ...alerts]
        .sort((a, b) => toDateValue(b.createdAt) - toDateValue(a.createdAt));

      setItems(aggregated);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (options?.autoload === false) return;
    loadNotifications();
  }, [loadNotifications, options?.autoload]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handler = () => {
      loadNotifications();
    };
    window.addEventListener(UPDATE_EVENT, handler);
    return () => window.removeEventListener(UPDATE_EVENT, handler);
  }, [loadNotifications]);

  useEffect(() => {
    connectLive();
    return disconnectLive;
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      loadNotifications();
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [loadNotifications]);

  const dismissOne = useCallback((id) => {
    if (!id) return;
    if (String(id).startsWith(ALERT_PREFIX)) {
      setItems((prev) => prev.filter((item) => item.id !== id));
      adminAPI
        .dismissAdminAlert(String(id).slice(ALERT_PREFIX.length))
        .catch(() => {})
        .finally(dispatchAdminNotificationsUpdated);
      return;
    }
    const dismissed = [...new Set([...getDismissedIds(), id])];
    saveDismissedIds(dismissed);
    setItems((prev) => prev.filter((item) => item.id !== id));
    dispatchAdminNotificationsUpdated();
  }, []);

  const clearAll = useCallback(() => {
    const ids = items.map((item) => item.id).filter(Boolean);
    if (ids.some((id) => id.startsWith(ALERT_PREFIX))) {
      adminAPI.dismissAllAdminAlerts().catch(() => {}).finally(dispatchAdminNotificationsUpdated);
    }
    saveDismissedIds([...new Set([...getDismissedIds(), ...ids])]);
    setItems([]);
    dispatchAdminNotificationsUpdated();
  }, [items]);

  return useMemo(
    () => ({
      items,
      loading,
      unreadCount: items.length,
      refresh: loadNotifications,
      dismissOne,
      clearAll,
    }),
    [clearAll, dismissOne, items, loadNotifications, loading]
  );
}
