import { useEffect, useMemo, useState } from "react";
import { BellRing, Loader2, Search, Send, Trash2 } from "lucide-react";
import { adminAPI, uploadAPI } from "@food/api";
import { toast } from "sonner";
import { getAdminZone } from "@food/components/admin/AdminZonePicker";

const TARGET_OPTIONS = [
  { value: "ALL", label: "All" },
  { value: "USER", label: "Users" },
  { value: "RESTAURANT", label: "Restaurants" },
  { value: "DELIVERY", label: "Delivery Partners" },
  { value: "CUSTOM", label: "Particular Persons" },
  { value: "LAPSED", label: "Win back lapsed customers" },
];

const getRows = (response) => {
  const payload = response?.data?.data;
  return (
    payload?.items ||
    payload?.restaurants ||
    payload?.partners ||
    payload?.customers ||
    payload?.users ||
    payload?.data ||
    payload?.rows ||
    response?.data?.items ||
    []
  );
};

const normalizeRecipients = (response, ownerType, mapper) =>
  getRows(response)
    .map((item) => mapper(item, ownerType))
    .filter((item) => item.ownerId);

const toDateLabel = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "N/A";
  return date.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

export default function NotificationBroadcast() {
  const [form, setForm] = useState({
    title: "",
    message: "",
    targetType: "ALL",
    // Only read for the LAPSED audience.
    lapsedDays: 30,
    lapsedIncludeNeverOrdered: false,
    // Optional coupon sent with the campaign.
    couponId: "",
    // Optional picture, shown big in the phone tray and in the app's list.
    imageUrl: "",
    // What tapping it opens in the customer app: "" (home), "offers", or
    // "restaurant" with openRestaurantId.
    openTarget: "",
    openRestaurantId: "",
  });
  const [imageUploading, setImageUploading] = useState(false);
  const [imageError, setImageError] = useState("");

  const handleImageChange = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setImageError("Choose an image file");
      return;
    }
    setImageError("");
    setImageUploading(true);
    try {
      const response = await uploadAPI.uploadMedia(file, { folder: "food/notifications" });
      const url = response?.data?.data?.url;
      if (!url) throw new Error("Upload returned no link");
      setForm((prev) => ({ ...prev, imageUrl: url }));
    } catch (error) {
      setImageError(error?.response?.data?.message || error?.message || "Could not upload the image");
    } finally {
      setImageUploading(false);
    }
  };
  // The branch or city picked at the top; the page reloads when it changes.
  const [branch] = useState(getAdminZone);
  const [branchName, setBranchName] = useState("");
  const [audience, setAudience] = useState(null);
  useEffect(() => {
    let current = true;
    adminAPI
      .getBroadcastAudience()
      .then((res) => current && setAudience(res?.data?.data ?? null))
      .catch(() => {});
    if (branch) {
      adminAPI
        .getZones({ isActive: true, limit: 500 })
        .then((res) => {
          const zones = res?.data?.data?.zones || [];
          const inCity = zones.find((z) => `city:${z.cityRef?.id || z.cityId}` === branch);
          const zone = zones.find((z) => String(z._id || z.id) === branch);
          if (current) setBranchName(zone?.name || zone?.zoneName || (inCity ? `All of ${inCity.cityRef?.name || inCity.city}` : ""));
        })
        .catch(() => {});
    }
    return () => {
      current = false;
    };
  }, [branch]);
  const [lapsedPreview, setLapsedPreview] = useState(null);
  const [coupons, setCoupons] = useState([]);
  const [lapsedLoading, setLapsedLoading] = useState(false);
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [recipientLoading, setRecipientLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [allRecipients, setAllRecipients] = useState([]);
  const [selectedRecipients, setSelectedRecipients] = useState([]);

  const loadHistory = async () => {
    try {
      setHistoryLoading(true);
      const response = await adminAPI.getBroadcastNotifications({ page: 1, limit: 50 });
      setHistory(response?.data?.data?.items || []);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const loadRecipients = async () => {
    try {
      setRecipientLoading(true);
      const [customersRes, restaurantsRes, deliveryRes] = await Promise.all([
        adminAPI.getCustomers({
          page: 1,
          limit: 500,
          ...(branch.startsWith("city:") ? { cityId: branch.slice(5) } : branch ? { zoneId: branch } : {}),
        }),
        adminAPI.getRestaurants({ page: 1, limit: 500 }),
        adminAPI.getDeliveryPartners({ page: 1, limit: 500 }),
      ]);

      const customers = normalizeRecipients(customersRes, "USER", (item, ownerType) => ({
        ownerType,
        ownerId: String(item?._id || item?.id || ""),
        label: String(item?.name || item?.phone || "User").trim(),
        subLabel: [item?.phone, item?.email].filter(Boolean).join(" • "),
      }));

      const restaurants = normalizeRecipients(restaurantsRes, "RESTAURANT", (item, ownerType) => ({
        ownerType,
        ownerId: String(item?._id || item?.id || ""),
        label: String(item?.restaurantName || item?.ownerName || "Restaurant").trim(),
        subLabel: [item?.ownerPhone, item?.ownerEmail].filter(Boolean).join(" • "),
      }));

      const deliveryPartners = normalizeRecipients(deliveryRes, "DELIVERY_PARTNER", (item, ownerType) => ({
        ownerType,
        ownerId: String(item?._id || item?.id || ""),
        label: String(item?.name || item?.phone || "Delivery Partner").trim(),
        subLabel: [item?.phone, item?.email].filter(Boolean).join(" • "),
      }));

      setAllRecipients([...customers, ...restaurants, ...deliveryPartners]);
    } catch {
      setAllRecipients([]);
    } finally {
      setRecipientLoading(false);
    }
  };

  useEffect(() => {
    loadHistory();
  }, []);

  // Also loaded for the "opens a restaurant" picker, which lists restaurants.
  useEffect(() => {
    if (form.targetType !== "CUSTOM" && form.openTarget !== "restaurant") return;
    if (allRecipients.length > 0) return;
    loadRecipients();
  }, [allRecipients.length, form.targetType, form.openTarget]);

  useEffect(() => {
    if (form.targetType !== "CUSTOM") {
      setSelectedRecipients([]);
      setSearch("");
    }
  }, [form.targetType]);

  const filteredRecipients = useMemo(() => {
    const keyword = String(search || "").trim().toLowerCase();
    if (!keyword) return allRecipients;
    return allRecipients.filter((item) =>
      [item.label, item.subLabel, item.ownerType]
        .join(" ")
        .toLowerCase()
        .includes(keyword)
    );
  }, [allRecipients, search]);

  const selectedKeys = useMemo(
    () => new Set(selectedRecipients.map((item) => `${item.ownerType}:${item.ownerId}`)),
    [selectedRecipients]
  );

  const toggleRecipient = (recipient) => {
    const key = `${recipient.ownerType}:${recipient.ownerId}`;
    setSelectedRecipients((prev) =>
      prev.some((item) => `${item.ownerType}:${item.ownerId}` === key)
        ? prev.filter((item) => `${item.ownerType}:${item.ownerId}` !== key)
        : [...prev, recipient]
    );
  };

  // Coupons that can travel with a campaign. Inactive ones are dropped
  // rather than shown and refused on send -- a code that is switched off
  // makes a message customers act on and cannot use.
  useEffect(() => {
    const run = async () => {
      try {
        const response = await adminAPI.getAllOffers();
        const rows = response?.data?.data?.offers ?? [];
        setCoupons(rows.filter((o) => o.status === "active"));
      } catch (error) {
        setCoupons([]);
      }
    };
    run();
  }, []);

  // Who this would reach, refreshed as the threshold moves.
  //
  // Sending is the only other way to find out, and the audience is real
  // customers -- an admin should see the size and how much of it can take a
  // push before pressing send, not after.
  useEffect(() => {
    if (form.targetType !== "LAPSED") {
      setLapsedPreview(null);
      return;
    }
    let cancelled = false;
    const run = async () => {
      setLapsedLoading(true);
      try {
        const response = await adminAPI.getLapsedCustomers({
          days: form.lapsedDays,
          includeNeverOrdered: form.lapsedIncludeNeverOrdered,
          limit: 25,
        });
        if (!cancelled) setLapsedPreview(response?.data?.data ?? null);
      } catch (error) {
        if (!cancelled) setLapsedPreview(null);
      } finally {
        if (!cancelled) setLapsedLoading(false);
      }
    };
    // Debounced: the day count is a number input and every keystroke
    // would otherwise re-run a scan over every customer.
    const timer = setTimeout(run, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [form.targetType, form.lapsedDays, form.lapsedIncludeNeverOrdered]);

  const openLink =
    form.openTarget === "offers"
      ? "/all-offers"
      : form.openTarget === "restaurant" && form.openRestaurantId
        ? `/restaurant-detail/${form.openRestaurantId}`
        : "";

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!form.title.trim() || !form.message.trim()) return;
    if (form.openTarget === "restaurant" && !form.openRestaurantId) {
      toast.error("Choose the restaurant this notification opens");
      return;
    }
    if (form.targetType === "CUSTOM" && selectedRecipients.length === 0) return;
    // The API rejects an empty audience anyway; catching it here means the
    // admin is told before the request rather than by a 400.
    if (form.targetType === "LAPSED" && !(lapsedPreview?.total > 0)) return;

    try {
      setSubmitting(true);
      await adminAPI.createBroadcastNotification({
        title: form.title.trim(),
        message: form.message.trim(),
        targetType: form.targetType,
        branch,
        ...(form.couponId ? { couponId: form.couponId } : {}),
        ...(form.imageUrl ? { imageUrl: form.imageUrl } : {}),
        // In-app route the customer app opens on tap; empty opens the app.
        ...(openLink ? { link: openLink } : {}),
        ...(form.targetType === "LAPSED"
          ? {
              lapsedDays: Number(form.lapsedDays) || 30,
              lapsedIncludeNeverOrdered: Boolean(form.lapsedIncludeNeverOrdered),
            }
          : {}),
        targetIds:
          form.targetType === "CUSTOM"
            ? selectedRecipients.map((item) => item.ownerId)
            : [],
        targets:
          form.targetType === "CUSTOM"
            ? selectedRecipients.map((item) => ({
                ownerType: item.ownerType,
                ownerId: item.ownerId,
                label: item.label,
                subLabel: item.subLabel,
              }))
            : [],
      });
      setForm({ title: "", message: "", targetType: "ALL", imageUrl: "", openTarget: "", openRestaurantId: "" });
      setSelectedRecipients([]);
      setSearch("");
      window.dispatchEvent(new Event("adminBroadcastUpdated"));
      await loadHistory();
    } catch (error) {
      toast.error(error?.response?.data?.message || "Could not send the notification");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (!id) return;
    try {
      await adminAPI.deleteBroadcastNotification(id);
      window.dispatchEvent(new Event("adminBroadcastUpdated"));
      await loadHistory();
    } catch {}
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6">
        <div className="flex items-start gap-4 mb-6">
          <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center">
            <BellRing className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Broadcast Notification</h1>
            <p className="text-sm text-slate-500 mt-1">
              Send one notification to all, role-based, or selected recipients without touching other admin flows.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <label className="block">
              <span className="text-sm font-semibold text-slate-700">Title</span>
              <input
                value={form.title}
                onChange={(event) => setForm((prev) => ({ ...prev, title: event.target.value }))}
                placeholder="Enter notification title"
                className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              />
            </label>

            <label className="block">
              <span className="text-sm font-semibold text-slate-700">Target Type</span>
              <select
                value={form.targetType}
                onChange={(event) => setForm((prev) => ({ ...prev, targetType: event.target.value }))}
                className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              >
                {TARGET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {form.targetType !== "CUSTOM" && (
            <div
              className={`rounded-2xl border px-4 py-3 text-sm ${
                branch ? "border-blue-200 bg-blue-50 text-blue-900" : "border-amber-200 bg-amber-50 text-amber-900"
              }`}
            >
              Goes to <strong>{branch ? `${branchName || "the selected branch"} only` : "every branch"}</strong>
              {audience && form.targetType !== "LAPSED"
                ? `: ${[
                    ["ALL", "USER"].includes(form.targetType) &&
                      `${audience.customers} customers (${audience.customersWithPush} can get a phone push)`,
                    ["ALL", "RESTAURANT"].includes(form.targetType) && `${audience.restaurants} restaurants`,
                    ["ALL", "DELIVERY"].includes(form.targetType) && `${audience.riders} delivery partners`,
                  ]
                    .filter(Boolean)
                    .join(", ")}`
                : ""}
              .{" "}
              {branch
                ? "Customers of a branch have a saved address in it or have ordered there."
                : "Pick a branch at the top of the page to send to that branch only."}
            </div>
          )}

          {form.targetType === "LAPSED" && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="flex flex-wrap items-end gap-4">
                <label className="block">
                  <span className="text-sm font-semibold text-slate-700">
                    Has not ordered in
                  </span>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      min="1"
                      max="3650"
                      value={form.lapsedDays}
                      onChange={(event) =>
                        setForm((prev) => ({ ...prev, lapsedDays: event.target.value }))
                      }
                      className="w-24 rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-amber-500"
                    />
                    <span className="text-sm text-slate-600">days</span>
                  </div>
                </label>

                <label className="flex items-center gap-2 pb-2">
                  <input
                    type="checkbox"
                    checked={form.lapsedIncludeNeverOrdered}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        lapsedIncludeNeverOrdered: event.target.checked,
                      }))
                    }
                    className="h-4 w-4"
                  />
                  <span className="text-sm text-slate-700">
                    Also include customers who have never ordered
                  </span>
                </label>
              </div>

              <div className="mt-3 border-t border-amber-200 pt-3">
                {lapsedLoading ? (
                  <p className="text-sm text-slate-600">Checking who this reaches…</p>
                ) : !lapsedPreview ? (
                  <p className="text-sm text-slate-600">Set a threshold to preview the audience.</p>
                ) : lapsedPreview.total === 0 ? (
                  <p className="text-sm font-medium text-slate-700">
                    No customers have been quiet that long. Nothing would be sent.
                  </p>
                ) : (
                  <>
                    <p className="text-sm text-slate-800">
                      <strong>{lapsedPreview.total}</strong> customer
                      {lapsedPreview.total === 1 ? "" : "s"} match.{" "}
                      <strong>{lapsedPreview.reachableByPush}</strong> can receive a push;
                      the rest get it in their in-app inbox only.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {lapsedPreview.customers.slice(0, 8).map((customer) => (
                        <span
                          key={customer.id}
                          className="rounded-full border border-amber-300 bg-white px-2.5 py-1 text-xs text-slate-700"
                          title={
                            customer.lastOrderAt
                              ? `Last ordered ${new Date(customer.lastOrderAt).toLocaleDateString()}`
                              : "Has never ordered"
                          }
                        >
                          {customer.name || customer.phone} · {customer.daysSince}d
                        </span>
                      ))}
                      {lapsedPreview.total > 8 && (
                        <span className="px-2 py-1 text-xs text-slate-500">
                          +{lapsedPreview.total - 8} more
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          <div>
            <span className="text-sm font-semibold text-slate-700">Attach a coupon</span>
            <select
              value={form.couponId}
              onChange={(event) => setForm((prev) => ({ ...prev, couponId: event.target.value }))}
              className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            >
              <option value="">No coupon</option>
              {coupons.map((coupon) => (
                <option key={coupon.offerId} value={coupon.offerId}>
                  {coupon.couponCode}
                  {coupon.customerGroup === "specific" ? " (customer-specific)" : ""}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-slate-500">
              {form.couponId
                ? "Recipients are given access to this code as the campaign sends, so it works the moment they read the message. The code is added to the end of your message unless you have already written it in."
                : "Optional. A customer-specific coupon is granted to everyone this campaign reaches."}
            </p>
          </div>

          <div>
            <span className="text-sm font-semibold text-slate-700">Opens on tap (customer app)</span>
            <select
              value={form.openTarget}
              onChange={(event) => setForm((prev) => ({ ...prev, openTarget: event.target.value }))}
              className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            >
              <option value="">Home</option>
              <option value="offers">Offers page</option>
              <option value="restaurant">A restaurant</option>
            </select>
            {form.openTarget === "restaurant" ? (
              <select
                value={form.openRestaurantId}
                onChange={(event) => setForm((prev) => ({ ...prev, openRestaurantId: event.target.value }))}
                className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
              >
                <option value="">Choose a restaurant</option>
                {allRecipients
                  .filter((r) => r.ownerType === "RESTAURANT" && r.ownerId)
                  .map((r) => (
                    <option key={r.ownerId} value={r.ownerId}>
                      {r.label}
                    </option>
                  ))}
              </select>
            ) : null}
            <p className="mt-1 text-xs text-slate-500">
              A restaurant or offer campaign should open that restaurant or the offers page, not just the app.
            </p>
          </div>

          <label className="block">
            <span className="text-sm font-semibold text-slate-700">Message</span>
            <textarea
              value={form.message}
              onChange={(event) => setForm((prev) => ({ ...prev, message: event.target.value }))}
              placeholder="Enter notification message"
              rows={5}
              className="mt-2 w-full rounded-2xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 resize-y"
            />
          </label>

          <div className="block">
            <span className="text-sm font-semibold text-slate-700">Image (optional)</span>
            {form.imageUrl ? (
              <div className="mt-2 flex items-start gap-3">
                <img
                  src={form.imageUrl}
                  alt="Notification"
                  className="h-28 w-48 rounded-2xl border border-slate-200 object-cover"
                />
                <button
                  type="button"
                  onClick={() => setForm((prev) => ({ ...prev, imageUrl: "" }))}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Remove
                </button>
              </div>
            ) : (
              <label className="mt-2 flex cursor-pointer items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-slate-200 px-4 py-6 text-sm text-slate-500 hover:border-blue-400">
                {imageUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                {imageUploading ? "Uploading..." : "Choose an image"}
                <input type="file" accept="image/*" onChange={handleImageChange} disabled={imageUploading} className="hidden" />
              </label>
            )}
            <p className="mt-1 text-xs text-slate-500">
              Shown as the big picture in the phone's notification tray and in the app's Notifications list.
            </p>
            {imageError ? <p className="mt-1 text-xs font-medium text-red-600">{imageError}</p> : null}
          </div>

          {form.targetType === "CUSTOM" && (
            <div className="rounded-3xl border border-slate-200 bg-slate-50/80 p-4 space-y-4">
              <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3">
                <Search className="w-4 h-4 text-slate-400" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search users, restaurants, or delivery partners"
                  className="w-full text-sm bg-transparent outline-none"
                />
              </div>

              <div className="text-xs font-medium text-slate-500">
                Selected recipients: {selectedRecipients.length}
              </div>

              <div className="max-h-72 overflow-y-auto rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
                {recipientLoading ? (
                  <div className="p-6 text-sm text-slate-500 flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Loading recipients...
                  </div>
                ) : filteredRecipients.length === 0 ? (
                  <div className="p-6 text-sm text-slate-500">No recipients found.</div>
                ) : (
                  filteredRecipients.map((recipient) => {
                    const key = `${recipient.ownerType}:${recipient.ownerId}`;
                    const checked = selectedKeys.has(key);
                    return (
                      <label
                        key={key}
                        className="flex items-start gap-3 px-4 py-3 cursor-pointer hover:bg-slate-50"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleRecipient(recipient)}
                          className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-slate-900">
                            {recipient.label}
                          </div>
                          <div className="text-xs text-slate-500">
                            {recipient.ownerType.replaceAll("_", " ")}
                            {recipient.subLabel ? ` • ${recipient.subLabel}` : ""}
                          </div>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-2 rounded-2xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              Send Broadcast
            </button>
          </div>
        </form>
      </div>

      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6">
        <div className="flex items-center justify-between gap-4 mb-4">
          <div>
            <h2 className="text-xl font-bold text-slate-900">History</h2>
            <p className="text-sm text-slate-500">Latest sent broadcasts and their targets.</p>
          </div>
        </div>

        {historyLoading ? (
          <div className="py-10 text-sm text-slate-500 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading history...
          </div>
        ) : history.length === 0 ? (
          <div className="py-10 text-sm text-slate-500">No broadcast notifications found.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-200">
                  <th className="py-3 pr-4 font-semibold">Title</th>
                  <th className="py-3 pr-4 font-semibold">Message</th>
                  <th className="py-3 pr-4 font-semibold">Target</th>
                  <th className="py-3 pr-4 font-semibold">Recipients</th>
                  <th className="py-3 pr-4 font-semibold">Date</th>
                  <th className="py-3 text-right font-semibold">Action</th>
                </tr>
              </thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item?._id} className="border-b border-slate-100 align-top">
                    <td className="py-4 pr-4 font-semibold text-slate-900">{item?.title || "Notification"}</td>
                    <td className="py-4 pr-4 text-slate-600 max-w-sm">{item?.message || "-"}</td>
                    <td className="py-4 pr-4 text-slate-700">{item?.targetLabel || item?.targetType}</td>
                    <td className="py-4 pr-4 text-slate-700">{item?.targetCount || item?.targets?.length || 0}</td>
                    <td className="py-4 pr-4 text-slate-500 whitespace-nowrap">{toDateLabel(item?.createdAt)}</td>
                    <td className="py-4 text-right">
                      <button
                        type="button"
                        data-admin-delete onClick={() => handleDelete(item?._id)}
                        className="inline-flex items-center gap-2 rounded-xl border border-red-200 px-3 py-2 text-xs font-semibold text-red-600 hover:bg-red-50"
                      >
                        <Trash2 className="w-4 h-4" />
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
