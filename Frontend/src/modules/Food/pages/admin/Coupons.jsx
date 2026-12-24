import usePagedRows from "@food/components/admin/usePagedRows"
import { useState, useEffect, useMemo, useCallback, useRef } from "react"
import { Check, ChevronDown, Search, X } from "lucide-react"
import { adminAPI, uploadAPI } from "@food/api"
import { resolveMediaUrl } from "@/shared/utils/mediaUrl"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}

function StyledSelect({ value, options, onChange, ariaLabel, disabled = false }) {
  const [isOpen, setIsOpen] = useState(false)
  const rootRef = useRef(null)
  const selectedOption = options.find((option) => option.value === value) || options[0]

  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setIsOpen(false)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === "Escape") setIsOpen(false)
    }
    document.addEventListener("mousedown", handleOutsideClick)
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [])

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setIsOpen((open) => !open)}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        className={`flex min-h-11 w-full items-center justify-between rounded-xl border bg-white px-3.5 py-2.5 text-left text-sm font-medium text-slate-700 shadow-sm outline-none transition hover:border-slate-300 focus:border-blue-500 focus:ring-4 focus:ring-blue-100 ${
          isOpen ? "border-blue-500 ring-4 ring-blue-100" : "border-slate-200"
        }`}
      >
        <span>{selectedOption?.label}</span>
        <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div
          role="listbox"
          className="absolute z-40 mt-2 w-full overflow-hidden rounded-xl border border-slate-200 bg-white p-1.5 shadow-[0_16px_40px_rgba(15,23,42,0.16)]"
        >
          {options.map((option) => {
            const selected = option.value === value
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  onChange(option.value)
                  setIsOpen(false)
                }}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm font-medium transition ${
                  selected
                    ? "bg-blue-50 text-blue-700"
                    : "text-slate-700 hover:bg-slate-50 hover:text-slate-950"
                }`}
              >
                <span>{option.label}</span>
                {selected && <Check className="h-4 w-4 text-blue-600" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Multi-select over a list of { _id, name }.
 *
 * Was restaurant-only; customer-specific coupons need the same control
 * over customers, and two copies of a dropdown with click-outside
 * handling and a search box is two places for it to drift.
 */
function EntityMultiSelect({ options, value, onChange, error, noun = "restaurant", plural = `${noun}s`, emptyText }) {
  const [isOpen, setIsOpen] = useState(false)
  const [query, setQuery] = useState("")
  const rootRef = useRef(null)
  const selectedIds = Array.isArray(value) ? value : []
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectedOptions = useMemo(
    () => options.filter((option) => selectedSet.has(String(option._id))),
    [options, selectedSet],
  )
  const filteredOptions = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    if (!normalizedQuery) return options
    return options.filter((option) =>
      String(option.name || "").toLowerCase().includes(normalizedQuery),
    )
  }, [query, options])

  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setIsOpen(false)
      }
    }
    document.addEventListener("mousedown", handleOutsideClick)
    return () => document.removeEventListener("mousedown", handleOutsideClick)
  }, [])

  const toggleOption = (optionId) => {
    const id = String(optionId)
    onChange(selectedSet.has(id)
      ? selectedIds.filter((selectedId) => selectedId !== id)
      : [...selectedIds, id])
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        className={`flex min-h-11 w-full items-center justify-between rounded-xl border bg-white px-3.5 py-2.5 text-left text-sm shadow-sm outline-none transition ${
          error ? "border-red-500" : "border-slate-200 hover:border-slate-300 focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
        }`}
      >
        <span className={selectedIds.length ? "font-medium text-slate-700" : "text-slate-400"}>
          {selectedIds.length
            ? `${selectedIds.length} ${selectedIds.length === 1 ? noun : plural} selected`
            : `Choose ${plural}`}
        </span>
        <ChevronDown className={`h-4 w-4 text-slate-400 transition ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="absolute z-30 mt-2 w-full overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
          <div className="border-b border-slate-100 p-2.5">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={`Search ${plural}...`}
                className="w-full rounded-lg border border-slate-200 py-2 pl-9 pr-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                autoFocus
              />
            </div>
          </div>
          <div className="max-h-64 overflow-y-auto p-1.5">
            {filteredOptions.length > 0 ? filteredOptions.map((option) => {
              const id = String(option._id)
              const selected = selectedSet.has(id)
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => toggleOption(id)}
                  className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition ${
                    selected ? "bg-blue-50 text-blue-700" : "text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                    selected ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300 bg-white"
                  }`}>
                    {selected && <Check className="h-3.5 w-3.5" />}
                  </span>
                  <span className="truncate font-medium">{option.name || `Unnamed ${noun}`}</span>
                </button>
              )
            }) : (
              <p className="px-3 py-6 text-center text-sm text-slate-500">{(!options.length && emptyText) || `No ${plural} found`}</p>
            )}
          </div>
        </div>
      )}

      {selectedOptions.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {selectedOptions.map((restaurant) => {
            const id = String(restaurant._id)
            return (
              <span key={id} className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700">
                {restaurant.name}
                <button
                  type="button"
                  onClick={() => toggleOption(id)}
                  aria-label={`Remove ${restaurant.name}`}
                  className="rounded-full p-0.5 hover:bg-blue-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Coupon categories, matching OFFER_CATEGORIES on the server. */
const COUPON_CATEGORIES = [
  { value: "", label: "No category" },
  { value: "bank", label: "Bank offers" },
  { value: "free_delivery", label: "Free delivery" },
  { value: "new_user", label: "New users" },
  { value: "top_brands", label: "Top brands" },
  { value: "combo", label: "Combo deals" },
]

/** Blank quantities = no limit. */
// First / second / third order offers.
const NO_STAGE = { orderStage: "", unlockValidDays: "", countRefundedOrders: false, unlockTitle: "", unlockMessage: "", unlockImage: "" }
const STAGE_LABEL = { 1: "First", 2: "Second", 3: "Third" }
const STAGE_FIELD = "mt-1 w-full px-3 py-2.5 text-sm font-normal rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"

const NO_DISH_LIMITS = { dishScope: "all", itemIds: [], categoryNames: [], maxDiscountedQuantity: "", maxQuantityPerDish: "" }

export default function Coupons() {
  const [searchQuery, setSearchQuery] = useState("")
  const [offers, setOffers] = useState([])
  const [restaurants, setRestaurants] = useState([])
  const [customerOptions, setCustomerOptions] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [isAddOpen, setIsAddOpen] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState("")
  const [submitSuccess, setSubmitSuccess] = useState("")
  const [updatingCartVisibility, setUpdatingCartVisibility] = useState({})
  const [deletingOffer, setDeletingOffer] = useState({})
  // The coupon being edited, or null when the form creates a new one.
  const [editingOfferId, setEditingOfferId] = useState(null)
  const [togglingStatus, setTogglingStatus] = useState({})
  const [errors, setErrors] = useState({})
  const [formData, setFormData] = useState({
    couponCode: "",
    discountType: "percentage",
    discountValue: "",
    customerScope: "all",
    customerIds: [],
    restaurantScope: "all",
    restaurantIds: [],
    endDate: "",
    startDate: "",
    endTime: "",
    startTime: "",
    activeDays: [],
    activeFromTime: "",
    activeToTime: "",
    minOrderValue: "",
    maxDiscount: "",
    usageLimit: "",
    perUserLimit: "",
    isFirstOrderOnly: false,
    isExclusive: false,
    ...NO_STAGE,
    adminBearPercentage: "100",
    restaurantBearPercentage: "0",
    category: "",
    zoneIds: [],
    cityIds: [],
    ...NO_DISH_LIMITS,
  })
  const [categoryOptions, setCategoryOptions] = useState([])
  const [dishOptions, setDishOptions] = useState([])
  // Zones and cities for the "where it works" pickers. Empty = everywhere.
  const [zoneOptions, setZoneOptions] = useState([])
  const [cityOptions, setCityOptions] = useState([])

  const handleCategoryChange = async (offerId, category) => {
    try {
      await adminAPI.updateAdminOfferCategory(offerId, category)
      setOffers((prev) => prev.map((o) => (o.offerId === offerId ? { ...o, category: category || null } : o)))
    } catch (error) {
      alert(error?.response?.data?.message || "Could not save the category")
    }
  }

  const fetchOffers = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)
      const response = await adminAPI.getAllOffers({})

      if (response?.data?.success) {
        setOffers(response.data.data.offers || [])
      } else {
        setError("Failed to fetch offers")
      }
    } catch (err) {
      debugError("Error fetching offers:", err)
      setError(err?.response?.data?.message || "Failed to fetch offers")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchOffers()
  }, [fetchOffers])

  useEffect(() => {
    const fetchRestaurants = async () => {
      try {
        const response = await adminAPI.getRestaurants({ page: 1, limit: 1000 })
        if (response?.data?.success) {
          const list = response?.data?.data?.restaurants || []
          // Backend returns `restaurantName`; normalize to `name` for this dropdown without affecting other pages.
          const normalized = Array.isArray(list)
            ? list.map((r) => ({
              ...r,
              name: r?.name || r?.restaurantName || "",
            }))
            : []
          setRestaurants(normalized)
        }
      } catch (err) {
        debugError("Error fetching restaurants:", err)
      }
    }

    fetchRestaurants()
  }, [])

  // Customers for the specific-customer picker. Loaded once alongside the
  // restaurants rather than when the scope is chosen, so the list is ready the
  // moment it is needed.
  useEffect(() => {
    const fetchCustomers = async () => {
      try {
        const response = await adminAPI.getCustomers({ page: 1, limit: 500 })
        const payload = response?.data?.data ?? {}
        const list = payload.customers || payload.users || payload.items || payload.data || []
        setCustomerOptions(
          (Array.isArray(list) ? list : []).map((c) => ({
            ...c,
            _id: String(c?._id || c?.id || ""),
            // Phone is what makes two customers with the same name tellable
            // apart, and plenty have no name at all.
            name: [c?.name, c?.phone].filter(Boolean).join(" · ") || "Unnamed customer",
          })).filter((c) => c._id),
        )
      } catch (err) {
        debugError("Error fetching customers:", err)
      }
    }

    fetchCustomers()
  }, [])

  useEffect(() => {
    adminAPI.getZones({ page: 1, limit: 1000 })
      .then((res) => {
        const list = res?.data?.data?.zones || []
        setZoneOptions((Array.isArray(list) ? list : []).map((z) => ({
          _id: String(z?._id || z?.id || ""),
          name: [z?.zoneName || z?.name, z?.city].filter(Boolean).join(" · ") || "Zone",
        })).filter((z) => z._id))
      })
      .catch((err) => debugError("Error fetching zones:", err))
    adminAPI.getCities({ limit: 500 })
      .then((res) => {
        const list = res?.data?.data?.cities || []
        setCityOptions((Array.isArray(list) ? list : []).map((c) => ({
          _id: String(c?._id || c?.id || ""),
          name: [c?.name, c?.state].filter(Boolean).join(", ") || "City",
        })).filter((c) => c._id))
      })
      .catch((err) => debugError("Error fetching cities:", err))
  }, [])

  // Every category, or only those on the chosen restaurants' menus.
  const categoryRestaurantKey = formData.restaurantScope === "selected" ? formData.restaurantIds.join(",") : "all"
  useEffect(() => {
    if (!categoryRestaurantKey) {
      setCategoryOptions([])
      setFormData((prev) => (prev.categoryNames.length ? { ...prev, categoryNames: [] } : prev))
      return
    }
    let cancelled = false
    adminAPI.getFoodCategoryNames(categoryRestaurantKey === "all" ? {} : { restaurantIds: categoryRestaurantKey })
      .then((res) => {
        if (cancelled) return
        const names = (res?.data?.data?.categories || []).map((c) => c.name)
        setCategoryOptions(names.map((name) => ({ _id: name, name })))
        if (categoryRestaurantKey === "all") return
        // A category goes with its restaurants. Names match whatever the case, as on the server.
        const keyOf = (name) => String(name).trim().replace(/\s+/g, " ").toLowerCase()
        const byKey = new Map(names.map((name) => [keyOf(name), name]))
        setFormData((prev) => ({
          ...prev,
          categoryNames: [...new Set(prev.categoryNames.map((name) => byKey.get(keyOf(name))).filter(Boolean))],
        }))
      })
      .catch((err) => debugError("Error fetching categories:", err))
    return () => { cancelled = true }
  }, [categoryRestaurantKey])

  // The chosen restaurants' dishes, for "Chosen dishes".
  const dishRestaurantKey = formData.dishScope === "items" ? formData.restaurantIds.join(",") : ""
  useEffect(() => {
    let cancelled = false
    const ids = dishRestaurantKey ? dishRestaurantKey.split(",") : []
    Promise.all(ids.map((restaurantId) => adminAPI.getFoods({ restaurantId, limit: 1000 })))
      .then((all) => {
        if (cancelled) return
        setDishOptions(all.flatMap((res) => res?.data?.data?.foods || []).map((f) => ({
          _id: String(f.id || f._id),
          name: ids.length > 1 ? `${f.name} · ${f.restaurantName || ""}` : f.name,
          restaurantId: String(f.restaurantId || ""),
        })))
      })
      .catch((err) => debugError("Error fetching dishes:", err))
    return () => { cancelled = true }
  }, [dishRestaurantKey])

  const todayYMD = () => {
    const d = new Date()
    const m = String(d.getMonth() + 1).padStart(2, "0")
    const day = String(d.getDate()).padStart(2, "0")
    return `${d.getFullYear()}-${m}-${day}`
  }

  const validateForm = (draft) => {
    const e = {}
    const f = draft || formData
    const pct = f.discountType === "percentage"
    const freeDelivery = f.discountType === "free_delivery"
    const value = freeDelivery ? 0 : Number(f.discountValue)
    if (!String(f.couponCode || "").trim()) e.couponCode = "Coupon code is required"
    else if (!/^[A-Z0-9]{3,20}$/i.test(String(f.couponCode).trim())) e.couponCode = "Use 3-20 letters or numbers, no spaces or symbols like %"
    if (!freeDelivery && (!Number.isFinite(value) || value <= 0)) e.discountValue = "Discount must be greater than 0"
    if ((pct || freeDelivery) && f.maxDiscount !== "" && !(Number(f.maxDiscount) > 0)) {
      e.maxDiscount = "Enter more than 0, or leave empty for no limit"
    }
    if (f.minOrderValue !== "" && Number(f.minOrderValue) < 0) e.minOrderValue = "Min order cannot be negative"
    if (f.usageLimit !== "" && Number(f.usageLimit) < 1) e.usageLimit = "Usage limit must be at least 1"
    if (f.perUserLimit !== "" && Number(f.perUserLimit) < 1) e.perUserLimit = "Per user limit must be at least 1"
    const adminBear = Number(f.adminBearPercentage)
    const restaurantBear = Number(f.restaurantBearPercentage)
    if (!Number.isFinite(adminBear) || adminBear < 0 || adminBear > 100) e.adminBearPercentage = "Enter 0 to 100"
    if (!Number.isFinite(restaurantBear) || restaurantBear < 0 || restaurantBear > 100) e.restaurantBearPercentage = "Enter 0 to 100"
    if (Number.isFinite(adminBear) && Number.isFinite(restaurantBear) && Math.round((adminBear + restaurantBear) * 100) / 100 !== 100) {
      e.adminBearPercentage = "Both shares must total 100%"
      e.restaurantBearPercentage = "Both shares must total 100%"
    }
    if (f.restaurantScope === "selected" && (!Array.isArray(f.restaurantIds) || f.restaurantIds.length === 0)) {
      e.restaurantIds = "Select at least one restaurant"
    }
    if (f.dishScope === "items" && f.restaurantScope !== "selected") e.itemIds = "Set Restaurant Scope to Selected Restaurants first"
    else if (f.dishScope === "items" && !f.itemIds.length) e.itemIds = "Choose at least one dish"
    if (f.dishScope === "categories" && !f.categoryNames.length) e.categoryNames = "Choose at least one category"
    for (const key of ["maxDiscountedQuantity", "maxQuantityPerDish"]) {
      if (f[key] !== "" && !(Number.isInteger(Number(f[key])) && Number(f[key]) >= 1)) e[key] = "Enter a whole number of at least 1"
    }
    // A specific-customer coupon with nobody chosen is a code that can
    // never be redeemed and nothing on screen would explain why.
    if (f.customerScope === "specific" && (!Array.isArray(f.customerIds) || f.customerIds.length === 0)) {
      e.customerIds = "Choose at least one customer"
    }
    const start = f.startDate ? new Date(`${f.startDate}T${f.startTime || "00:00"}:00`) : null
    const end = f.endDate ? new Date(`${f.endDate}T${f.endTime || "23:59"}:59`) : null
    const now = new Date()
    if (end && end <= now) {
      e.endDate = "Expiry cannot be in the past"
    }
    if (start && end && start >= end) {
      e.startDate = "Start date must be before end date"
      e.endDate = "End date must be after start date"
    }
    setErrors(e)
    return { valid: Object.keys(e).length === 0, e }
  }

  const [uploadingImage, setUploadingImage] = useState(false)
  const uploadStageImage = async (file) => {
    if (!file) return
    setUploadingImage(true)
    try {
      const res = await uploadAPI.uploadMedia(file, { folder: "food/offers" })
      const url = res?.data?.data?.url || res?.data?.url
      if (!url) throw new Error("No picture link came back")
      setFormData((prev) => ({ ...prev, unlockImage: url }))
    } catch (err) {
      setSubmitError(err?.response?.data?.message || "The picture could not be uploaded")
    } finally {
      setUploadingImage(false)
    }
  }

  const handleFormChange = (field, rawValue) => {
    let value = rawValue
    if (field === "couponCode") {
      value = String(value || "").toUpperCase()
    }
    if (field === "orderStage" && value) {
      // The stage decides who may use it, once each.
      setFormData((prev) => ({ ...prev, orderStage: value, customerScope: "all", customerIds: [], perUserLimit: "1" }))
      return
    }
    if (field === "discountType") {
      // When switching to flat-price, clear and disable maxDiscount
      if (value !== "percentage") {
        setFormData((prev) => {
          const next = { ...prev, discountType: value, maxDiscount: "" }
          if (value === "free_delivery") {
            // The delivery fee is Quick Spicy's, so the admin bears all of it.
            Object.assign(next, { discountValue: "", adminBearPercentage: "100", restaurantBearPercentage: "0", category: prev.category || "free_delivery" })
          }
          validateForm(next)
          return next
        })
        if (submitError) setSubmitError("")
        if (submitSuccess) setSubmitSuccess("")
        return
      }
    }
    if (field === "restaurantScope" && value === "all") {
      setFormData((prev) => {
        const next = { ...prev, restaurantScope: value, restaurantIds: [], itemIds: [] }
        validateForm(next)
        return next
      })
      if (submitError) setSubmitError("")
      if (submitSuccess) setSubmitSuccess("")
      return
    }
    if (field === "adminBearPercentage" || field === "restaurantBearPercentage") {
      const numeric = Number(value)
      const next = { ...formData, [field]: value }
      if (Number.isFinite(numeric) && numeric >= 0 && numeric <= 100) {
        const counterpart = String(Math.round((100 - numeric) * 100) / 100)
        if (field === "adminBearPercentage") next.restaurantBearPercentage = counterpart
        if (field === "restaurantBearPercentage") next.adminBearPercentage = counterpart
      }
      setFormData(next)
      validateForm(next)
      if (submitError) setSubmitError("")
      if (submitSuccess) setSubmitSuccess("")
      return
    }
    const next = { ...formData, [field]: value }
    // A dish goes with its restaurant.
    if (field === "restaurantIds") {
      next.itemIds = next.itemIds.filter((id) => value.includes(dishOptions.find((d) => d._id === id)?.restaurantId))
    }
    // Date constraints
    if (field === "startDate" && next.endDate) {
      // Ensure startDate <= endDate
      const s = next.startDate ? new Date(`${next.startDate}T00:00:00`) : null
      const e = new Date(`${next.endDate}T00:00:00`)
      if (s && s > e) {
        // keep but will show error
      }
    }
    if (field === "endDate" && next.startDate) {
      const s = new Date(`${next.startDate}T00:00:00`)
      const e = next.endDate ? new Date(`${next.endDate}T00:00:00`) : null
      if (e && e < s) {
        // keep but will show error
      }
    }
    setFormData(next)
    validateForm(next)
    if (submitError) {
      setSubmitError("")
    }
    if (submitSuccess) {
      setSubmitSuccess("")
    }
  }

  const resetForm = () => {
    setFormData({
      couponCode: "",
      discountType: "percentage",
      discountValue: "",
      customerScope: "all",
      customerIds: [],
      restaurantScope: "all",
      restaurantIds: [],
      endDate: "",
      startDate: "",
      endTime: "",
      startTime: "",
      activeDays: [],
      activeFromTime: "",
      activeToTime: "",
      minOrderValue: "",
      maxDiscount: "",
      usageLimit: "",
      perUserLimit: "",
      isFirstOrderOnly: false,
      isExclusive: false,
      ...NO_STAGE,
      adminBearPercentage: "100",
      restaurantBearPercentage: "0",
      category: "",
      zoneIds: [],
      cityIds: [],
      ...NO_DISH_LIMITS,
    })
  }

  const handleCreateCoupon = async (e) => {
    e.preventDefault()
    setSubmitError("")
    setSubmitSuccess("")
    const { valid } = validateForm()
    if (!valid) {
      setSubmitError("Please fix the highlighted errors")
      return
    }

    if (!formData.couponCode.trim()) {
      setSubmitError("Coupon code is required")
      return
    }

    const freeDelivery = formData.discountType === "free_delivery"
    const parsedDiscountValue = freeDelivery ? 0 : Number(formData.discountValue)
    if (!freeDelivery && (!Number.isFinite(parsedDiscountValue) || parsedDiscountValue <= 0)) {
      setSubmitError("Discount value must be greater than 0")
      return
    }

    if (formData.customerScope === "specific" && formData.customerIds.length === 0) {
      setSubmitError("Please choose at least one customer")
      return
    }
    if (formData.restaurantScope === "selected" && formData.restaurantIds.length === 0) {
      setSubmitError("Please select at least one restaurant")
      return
    }

    try {
      setIsSubmitting(true)
      const payload = {
        couponCode: formData.couponCode.trim(),
        discountType: formData.discountType,
        discountValue: parsedDiscountValue,
        customerScope: formData.customerScope,
        restaurantScope: formData.restaurantScope,
        restaurantIds: formData.restaurantScope === "selected" ? formData.restaurantIds : undefined,
        customerIds: formData.customerScope === "specific" ? formData.customerIds : undefined,
        endDate: withTime(formData.endDate, formData.endTime),
        startDate: withTime(formData.startDate, formData.startTime),
        // Kept as saved, so editing a restaurant's coupon here does not wipe
        // the days and hours it runs on.
        activeDays: Array.isArray(formData.activeDays) ? formData.activeDays : [],
        activeFromTime: formData.activeFromTime || undefined,
        activeToTime: formData.activeToTime || undefined,
        minOrderValue: formData.minOrderValue !== "" ? Number(formData.minOrderValue) : undefined,
        maxDiscount: formData.discountType !== "flat-price" && formData.maxDiscount !== "" ? Number(formData.maxDiscount) : undefined,
        usageLimit: formData.usageLimit !== "" ? Number(formData.usageLimit) : undefined,
        perUserLimit: formData.perUserLimit !== "" ? Number(formData.perUserLimit) : undefined,
        // "First-time Users" scope is the single first-order switch; the flag mirrors it.
        isFirstOrderOnly: formData.customerScope === "first-time",
        isExclusive: formData.isExclusive,
        orderStage: formData.orderStage ? Number(formData.orderStage) : null,
        unlockValidDays: formData.unlockValidDays !== "" ? Number(formData.unlockValidDays) : null,
        countRefundedOrders: formData.countRefundedOrders,
        unlockTitle: formData.unlockTitle,
        unlockMessage: formData.unlockMessage,
        unlockImage: formData.unlockImage,
        adminBearPercentage: Number(formData.adminBearPercentage),
        restaurantBearPercentage: Number(formData.restaurantBearPercentage),
        category: formData.category || null,
        zoneIds: Array.isArray(formData.zoneIds) ? formData.zoneIds : [],
        cityIds: Array.isArray(formData.cityIds) ? formData.cityIds : [],
        maxDiscountedQuantity: formData.maxDiscountedQuantity !== "" ? Number(formData.maxDiscountedQuantity) : null,
        maxQuantityPerDish: formData.maxQuantityPerDish !== "" ? Number(formData.maxQuantityPerDish) : null,
        itemIds: formData.dishScope === "items" ? formData.itemIds : [],
        categoryNames: formData.dishScope === "categories" ? formData.categoryNames : [],
      }
      if (editingOfferId) {
        await adminAPI.updateAdminOffer(editingOfferId, payload)
        setSubmitSuccess("Coupon updated")
        setEditingOfferId(null)
      } else {
        await adminAPI.createAdminOffer(payload)
        setSubmitSuccess("Coupon created successfully")
      }
      resetForm()
      await fetchOffers()
    } catch (err) {
      debugError("Error saving coupon:", err)
      setSubmitError(err?.response?.data?.message || (editingOfferId ? "Failed to update coupon" : "Failed to create coupon"))
    } finally {
      setIsSubmitting(false)
    }
  }

  // yyyy-mm-dd for a date input, from an ISO timestamp.
  const toDateInput = (value) => {
    if (!value) return ""
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return ""
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }

  // HH:mm of a stored bound, or "" when it is the whole-day default (start of
  // day for a start date, end of day for an expiry) so the field reads blank.
  const toTimeInput = (value, wholeDay) => {
    if (!value) return ""
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return ""
    const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
    return t === wholeDay ? "" : t
  }

  // A date plus an optional time, as an IST instant the server reads exactly.
  // A bare date is sent as before: the server makes it start or end of day.
  const withTime = (date, time) => (date && time ? `${date}T${time}:00+05:30` : date || undefined)

  const startEditOffer = (offer) => {
    const flat = offer.discountType === "flat-price"
    setFormData({
      couponCode: offer.couponCode || "",
      discountType: flat || offer.discountType === "free_delivery" ? offer.discountType : "percentage",
      discountValue: offer.discountType === "free_delivery" ? "" : String(offer.discountValue ?? (flat ? offer.originalPrice : offer.discountPercentage) ?? ""),
      // Older coupons may carry only the isFirstOrderOnly tick; show them as first-time scope.
      customerScope: (offer.isFirstOrderOnly && (offer.customerScope || "all") === "all")
        ? "first-time"
        : offer.customerScope || (offer.customerGroup === "new" ? "first-time" : offer.customerGroup) || "all",
      customerIds: Array.isArray(offer.customerIds) ? offer.customerIds : [],
      restaurantScope: offer.restaurantScope === "selected" ? "selected" : "all",
      restaurantIds: Array.isArray(offer.restaurantIds) ? offer.restaurantIds : [],
      endDate: toDateInput(offer.endDate),
      startDate: toDateInput(offer.startDate),
      endTime: toTimeInput(offer.endDate, "23:59"),
      startTime: toTimeInput(offer.startDate, "00:00"),
      activeDays: Array.isArray(offer.activeDays) ? offer.activeDays : [],
      activeFromTime: offer.activeFromTime || "",
      activeToTime: offer.activeToTime || "",
      minOrderValue: offer.minOrderValue ? String(offer.minOrderValue) : "",
      maxDiscount: offer.maxDiscount != null ? String(offer.maxDiscount) : "",
      usageLimit: offer.usageLimit != null ? String(offer.usageLimit) : "",
      perUserLimit: offer.perUserLimit != null ? String(offer.perUserLimit) : "",
      isFirstOrderOnly: Boolean(offer.isFirstOrderOnly),
      isExclusive: Boolean(offer.isExclusive),
      orderStage: offer.orderStage ? String(offer.orderStage) : "",
      unlockValidDays: offer.unlockValidDays != null ? String(offer.unlockValidDays) : "",
      countRefundedOrders: Boolean(offer.countRefundedOrders),
      unlockTitle: offer.unlockTitle || "",
      unlockMessage: offer.unlockMessage || "",
      unlockImage: offer.unlockImage || "",
      adminBearPercentage: String(offer.adminBearPercentage ?? 100),
      restaurantBearPercentage: String(offer.restaurantBearPercentage ?? 0),
      category: offer.category || "",
      zoneIds: Array.isArray(offer.zoneIds) ? offer.zoneIds : [],
      cityIds: Array.isArray(offer.cityIds) ? offer.cityIds : [],
      dishScope: offer.itemIds?.length ? "items" : offer.categoryNames?.length ? "categories" : "all",
      itemIds: offer.itemIds || [],
      categoryNames: offer.categoryNames || [],
      maxDiscountedQuantity: offer.maxDiscountedQuantity != null ? String(offer.maxDiscountedQuantity) : "",
      maxQuantityPerDish: offer.maxQuantityPerDish != null ? String(offer.maxQuantityPerDish) : "",
    })
    setErrors({})
    setSubmitError("")
    setSubmitSuccess("")
    setEditingOfferId(offer.offerId)
    setIsAddOpen(true)
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const handleToggleStatus = async (offer) => {
    const next = offer.status === "active" ? "inactive" : "active"
    try {
      setTogglingStatus((prev) => ({ ...prev, [offer.offerId]: true }))
      await adminAPI.setAdminOfferStatus(offer.offerId, next)
      await fetchOffers()
    } catch (err) {
      alert(err?.response?.data?.message || "Could not change the coupon's status")
    } finally {
      setTogglingStatus((prev) => ({ ...prev, [offer.offerId]: false }))
    }
  }

  const handleToggleShowInCart = async (offerId, itemId, currentValue) => {
    const key = `${offerId}-${itemId}`
    try {
      setUpdatingCartVisibility((prev) => ({ ...prev, [key]: true }))
      const nextValue = !currentValue
      await adminAPI.updateAdminOfferCartVisibility(offerId, itemId, nextValue)
      setOffers((prev) =>
        prev.map((offer) =>
          offer.offerId === offerId && offer.dishId === itemId
            ? { ...offer, showInCart: nextValue }
            : offer,
        ),
      )
    } catch (err) {
      debugError("Error updating cart visibility:", err)
    } finally {
      setUpdatingCartVisibility((prev) => ({ ...prev, [key]: false }))
    }
  }

  const handleDeleteOffer = async (offerId) => {
    if (!offerId) return
    if (deletingOffer[offerId]) return
    try {
      setDeletingOffer((prev) => ({ ...prev, [offerId]: true }))
      await adminAPI.deleteAdminOffer(offerId)
      setOffers((prev) => prev.filter((o) => o.offerId !== offerId))
    } catch (err) {
      debugError("Error deleting offer:", err)
    } finally {
      setDeletingOffer((prev) => ({ ...prev, [offerId]: false }))
    }
  }

  // Filter offers based on search query
  const filteredOffers = useMemo(() => {
    if (!searchQuery.trim()) {
      return offers
    }
    
    const query = searchQuery.toLowerCase().trim()
    return offers.filter(offer =>
      offer.restaurantName?.toLowerCase().includes(query) ||
      offer.dishName?.toLowerCase().includes(query) ||
      offer.couponCode?.toLowerCase().includes(query)
    )
  }, [offers, searchQuery])
  // Long lists page instead of rendering every row at once.
  const { pageRows: pagedRows, offset: pageOffset, pager: listPager } = usePagedRows(filteredOffers)

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between mb-4">
            <h1 className="text-2xl font-bold text-slate-900">Restaurant Offers & Coupons</h1>
            <button
              type="button"
              onClick={() => {
                setIsAddOpen((prev) => !prev)
                if (editingOfferId) { setEditingOfferId(null); resetForm() }
                setSubmitError("")
                setSubmitSuccess("")
              }}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 transition-colors"
            >
              {isAddOpen ? "Close" : "Add Coupon"}
            </button>
          </div>

          {isAddOpen && (
            <form
              onSubmit={handleCreateCoupon}
              className="border border-slate-200 rounded-xl p-4 mb-5 bg-slate-50"
            >
              <h3 className="text-base font-semibold text-slate-900 mb-3">{editingOfferId ? "Edit Coupon" : "Create Coupon"}</h3>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Coupon Code</label>
                  <input
                    type="text"
                    value={formData.couponCode}
                    onChange={(e) => handleFormChange("couponCode", e.target.value)}
                    placeholder="e.g. NEWUSER50"
                    className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.couponCode ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                  />
                  {/* Validated with the rest, and it disables Create, so it must be shown too. */}
                  {errors.couponCode && <p className="mt-1 text-xs text-red-600">{errors.couponCode}</p>}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Discount Type</label>
                  <StyledSelect
                    value={formData.discountType}
                    onChange={(value) => handleFormChange("discountType", value)}
                    ariaLabel="Discount type"
                    options={[
                      { value: "percentage", label: "Percentage" },
                      { value: "flat-price", label: "Flat Amount" },
                      { value: "free_delivery", label: "Free Delivery" },
                    ]}
                  />
                </div>

                <div title={formData.discountType === "flat-price" ? "Max discount is not applicable for flat coupons" : ""}>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {formData.discountType === "percentage" ? "Discount (%)" : "Discount Amount"}
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="0.01"
                    value={formData.discountValue}
                    onChange={(e) => handleFormChange("discountValue", e.target.value)}
                    disabled={formData.discountType === "free_delivery"}
                    placeholder={formData.discountType === "free_delivery" ? "Delivery fee is waived" : formData.discountType === "percentage" ? "e.g. 20" : "e.g. 100"}
                    className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.discountValue ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                  />
                  {errors.discountValue && <p className="mt-1 text-xs text-red-600">{errors.discountValue}</p>}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Customer Scope</label>
                  <StyledSelect
                    value={formData.customerScope}
                    disabled={Boolean(formData.orderStage)}
                    onChange={(value) => handleFormChange("customerScope", value)}
                    ariaLabel="Customer scope"
                    options={[
                      { value: "all", label: "All Users" },
                      { value: "first-time", label: "First-time Users" },
                      { value: "specific", label: "Specific Customers" },
                    ]}
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Restaurant Scope</label>
                  <StyledSelect
                    value={formData.restaurantScope}
                    onChange={(value) => handleFormChange("restaurantScope", value)}
                    ariaLabel="Restaurant scope"
                    options={[
                      { value: "all", label: "All Restaurants" },
                      { value: "selected", label: "Selected Restaurants" },
                    ]}
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Start Date &amp; Time (Optional)</label>
                  <div className="flex gap-2">
                    <input
                      type="date"
                      value={formData.startDate}
                      onChange={(e) => handleFormChange("startDate", e.target.value)}
                      min={todayYMD()}
                      className={`min-w-0 flex-1 px-3 py-2.5 text-sm rounded-lg border ${errors.startDate ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                    />
                    <input
                      type="time"
                      aria-label="Start time"
                      value={formData.startTime}
                      disabled={!formData.startDate}
                      onChange={(e) => handleFormChange("startTime", e.target.value)}
                      className="w-28 px-2 py-2.5 text-sm rounded-lg border border-slate-300 bg-white disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  {errors.startDate && <p className="mt-1 text-xs text-red-600">{errors.startDate}</p>}
                </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Expiry Date &amp; Time (Optional)</label>
                <div className="flex gap-2">
                  <input
                    type="date"
                    value={formData.endDate}
                    onChange={(e) => handleFormChange("endDate", e.target.value)}
                    min={formData.startDate || todayYMD()}
                    className={`min-w-0 flex-1 px-3 py-2.5 text-sm rounded-lg border ${errors.endDate ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                  />
                  <input
                    type="time"
                    aria-label="Expiry time"
                    value={formData.endTime}
                    disabled={!formData.endDate}
                    onChange={(e) => handleFormChange("endTime", e.target.value)}
                    className="w-28 px-2 py-2.5 text-sm rounded-lg border border-slate-300 bg-white disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <p className="mt-1 text-[11px] text-slate-500">No time: starts at 00:00 and expires at 23:59.</p>
                {errors.endDate && <p className="mt-1 text-xs text-red-600">{errors.endDate}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Min Order Value (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={formData.minOrderValue}
                  onChange={(e) => handleFormChange("minOrderValue", e.target.value)}
                  placeholder="e.g. 199"
                  className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.minOrderValue ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                {errors.minOrderValue && <p className="mt-1 text-xs text-red-600">{errors.minOrderValue}</p>}
              </div>

                <div title={formData.discountType === "flat-price" ? "Max discount is not applicable for flat coupons" : ""}>
                <label className="block text-xs font-semibold text-slate-600 mb-1">{formData.discountType === "free_delivery" ? "Waive at most (₹, optional)" : "Max Discount (₹, optional)"}</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                    value={formData.maxDiscount}
                    onChange={(e) => handleFormChange("maxDiscount", e.target.value)}
                  placeholder="No limit if left empty"
                    disabled={formData.discountType === "flat-price"}
                    className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.maxDiscount ? "border-red-500" : "border-slate-300"} bg-white disabled:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                  {errors.maxDiscount && <p className="mt-1 text-xs text-red-600">{errors.maxDiscount}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Admin Bear (%)</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={formData.adminBearPercentage}
                  onChange={(e) => handleFormChange("adminBearPercentage", e.target.value)}
                  placeholder="e.g. 70"
                  className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.adminBearPercentage ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                {errors.adminBearPercentage && <p className="mt-1 text-xs text-red-600">{errors.adminBearPercentage}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Restaurant Bear (%)</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={formData.restaurantBearPercentage}
                  onChange={(e) => handleFormChange("restaurantBearPercentage", e.target.value)}
                  placeholder="e.g. 30"
                  className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.restaurantBearPercentage ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                {errors.restaurantBearPercentage && <p className="mt-1 text-xs text-red-600">{errors.restaurantBearPercentage}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Usage Limit (global)</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={formData.usageLimit}
                  onChange={(e) => handleFormChange("usageLimit", e.target.value)}
                  placeholder="e.g. 1000"
                  className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.usageLimit ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                {errors.usageLimit && <p className="mt-1 text-xs text-red-600">{errors.usageLimit}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Per User Limit</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={formData.perUserLimit}
                  onChange={(e) => handleFormChange("perUserLimit", e.target.value)}
                  placeholder="e.g. 1"
                  className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors.perUserLimit ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                />
                {errors.perUserLimit && <p className="mt-1 text-xs text-red-600">{errors.perUserLimit}</p>}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">For which order</label>
                <StyledSelect
                  value={formData.orderStage}
                  onChange={(value) => handleFormChange("orderStage", value)}
                  ariaLabel="For which order"
                  options={[
                    { value: "", label: "Any order" },
                    { value: "1", label: "First order" },
                    { value: "2", label: "Second order (after 1st is delivered)" },
                    { value: "3", label: "Third order (after 2nd is delivered)" },
                  ]}
                />
                <p className="mt-1 text-xs text-slate-500">Each customer gets it once, on that order only.</p>
              </div>

              {Number(formData.orderStage) > 1 && (
                <div className="md:col-span-2 lg:col-span-3 grid grid-cols-1 md:grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                  <label className="text-xs font-semibold text-slate-600">
                    Valid for (days after it unlocks)
                    <input type="number" min="1" max="365" value={formData.unlockValidDays} onChange={(e) => handleFormChange("unlockValidDays", e.target.value)} placeholder="Until the coupon's end date" className={STAGE_FIELD} />
                  </label>
                  <label className="text-xs font-semibold text-slate-600">
                    If the order before was fully refunded
                    <select value={formData.countRefundedOrders ? "yes" : "no"} onChange={(e) => handleFormChange("countRefundedOrders", e.target.value === "yes")} className={STAGE_FIELD}>
                      <option value="no">No offer</option>
                      <option value="yes">Still give the offer</option>
                    </select>
                  </label>
                  <label className="text-xs font-semibold text-slate-600">
                    Notification title (optional)
                    <input type="text" maxLength={120} value={formData.unlockTitle} onChange={(e) => handleFormChange("unlockTitle", e.target.value)} placeholder={formData.orderStage === "3" ? "Your Third Order Reward!" : "Your Next Order Reward!"} className={STAGE_FIELD} />
                  </label>
                  <label className="text-xs font-semibold text-slate-600">
                    Notification message (optional)
                    <textarea rows={2} maxLength={500} value={formData.unlockMessage} onChange={(e) => handleFormChange("unlockMessage", e.target.value)} placeholder="Empty = the standard message with the discount and code" className={STAGE_FIELD} />
                  </label>
                  <div className="text-xs font-semibold text-slate-600">
                    Popup picture (optional)
                    <div className="mt-1 flex items-center gap-3">
                      <input type="file" accept="image/*" aria-label="Popup picture" disabled={uploadingImage} onChange={(e) => uploadStageImage(e.target.files?.[0])} className="text-xs" />
                      {uploadingImage && <span>Uploading...</span>}
                    </div>
                    {formData.unlockImage && (
                      <div className="mt-2 flex items-end gap-2">
                        <img src={resolveMediaUrl(formData.unlockImage)} alt="Popup" className="h-20 rounded border border-slate-200" />
                        <button type="button" onClick={() => handleFormChange("unlockImage", "")} className="text-red-600">Take off</button>
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 md:col-span-2">The customer gets one push when the order before is delivered. Switching the coupon off stops new customers from getting it; those who already have it can use it until it expires.</p>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Use with other offers</label>
                <StyledSelect
                  value={formData.isExclusive ? "alone" : "combine"}
                  onChange={(value) => handleFormChange("isExclusive", value === "alone")}
                  ariaLabel="Use with other offers"
                  options={[
                    { value: "combine", label: "Can be combined (2 per order)" },
                    { value: "alone", label: "Only on its own" },
                  ]}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
                <select
                  value={formData.category}
                  onChange={(e) => handleFormChange("category", e.target.value)}
                  className="w-full px-3 py-2.5 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                >
                  {COUPON_CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-slate-500">The app's "Top Coupon Categories" chips filter by this.</p>
              </div>

                <div className="md:col-span-2 lg:col-span-3 grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">Zones (optional)</label>
                    <EntityMultiSelect
                      options={zoneOptions}
                      noun="zone"
                      value={formData.zoneIds}
                      onChange={(zoneIds) => handleFormChange("zoneIds", zoneIds)}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">Cities (optional)</label>
                    <EntityMultiSelect
                      options={cityOptions}
                      noun="city"
                      plural="cities"
                      value={formData.cityIds}
                      onChange={(cityIds) => handleFormChange("cityIds", cityIds)}
                    />
                  </div>
                  <p className="md:col-span-2 -mt-2 text-xs text-slate-500">
                    Leave both empty for everywhere. Otherwise the code only works (and is only listed)
                    for restaurants in a chosen zone or in any zone of a chosen city.
                  </p>
                </div>

                {formData.restaurantScope === "selected" && (
                  <div className="md:col-span-2 lg:col-span-3">
                    <label className="block text-xs font-semibold text-slate-600 mb-1">Select Restaurants</label>
                    <EntityMultiSelect
                      options={restaurants}
                      noun="restaurant"
                      value={formData.restaurantIds}
                      onChange={(restaurantIds) => handleFormChange("restaurantIds", restaurantIds)}
                      error={errors.restaurantIds}
                    />
                    {errors.restaurantIds && <p className="mt-1 text-xs text-red-600">{errors.restaurantIds}</p>}
                  </div>
                )}

                <div className="md:col-span-2 lg:col-span-3 grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">Applies To</label>
                    <StyledSelect
                      value={formData.dishScope}
                      onChange={(value) => handleFormChange("dishScope", value)}
                      ariaLabel="Applies to"
                      options={[
                        { value: "all", label: "All Dishes" },
                        { value: "categories", label: "Chosen Categories" },
                        { value: "items", label: "Chosen Dishes" },
                      ]}
                    />
                  </div>
                  {[
                    ["maxDiscountedQuantity", "Max Items Per Order", "No limit if left empty"],
                    ["maxQuantityPerDish", "Max Of The Same Dish", "No limit if left empty"],
                  ].map(([key, label, placeholder]) => (
                    <div key={key}>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">{label}</label>
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={formData[key]}
                        onChange={(e) => handleFormChange(key, e.target.value)}
                        placeholder={placeholder}
                        aria-label={label}
                        className={`w-full px-3 py-2.5 text-sm rounded-lg border ${errors[key] ? "border-red-500" : "border-slate-300"} bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500`}
                      />
                      {errors[key] && <p className="mt-1 text-xs text-red-600">{errors[key]}</p>}
                    </div>
                  ))}
                  <p className="md:col-span-3 -mt-1 text-xs text-slate-500">
                    Over a limit you set, the coupon is refused and the customer is told why. Only the
                    dishes it applies to are counted and discounted.
                  </p>
                  {formData.dishScope === "categories" && (
                    <div className="md:col-span-3">
                      <label className="block text-xs font-semibold text-slate-600 mb-1">Select Categories</label>
                      <EntityMultiSelect
                        options={categoryOptions}
                        noun="category"
                        plural="categories"
                        emptyText={formData.restaurantScope === "selected" && !formData.restaurantIds.length ? "Choose the restaurants first" : undefined}
                        value={formData.categoryNames}
                        onChange={(categoryNames) => handleFormChange("categoryNames", categoryNames)}
                        error={errors.categoryNames}
                      />
                      {errors.categoryNames && <p className="mt-1 text-xs text-red-600">{errors.categoryNames}</p>}
                    </div>
                  )}
                  {formData.dishScope === "items" && (
                    <div className="md:col-span-3">
                      <label className="block text-xs font-semibold text-slate-600 mb-1">Select Dishes</label>
                      <EntityMultiSelect
                        options={dishOptions}
                        noun="dish"
                        plural="dishes"
                        emptyText={!formData.restaurantIds.length ? "Choose the restaurants first" : undefined}
                        value={formData.itemIds}
                        onChange={(itemIds) => handleFormChange("itemIds", itemIds)}
                        error={errors.itemIds}
                      />
                      {errors.itemIds && <p className="mt-1 text-xs text-red-600">{errors.itemIds}</p>}
                    </div>
                  )}
                </div>

                {formData.customerScope === "specific" && (
                  <div className="md:col-span-2 lg:col-span-3">
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      Select Customers
                    </label>
                    <EntityMultiSelect
                      options={customerOptions}
                      noun="customer"
                      value={formData.customerIds}
                      onChange={(customerIds) => handleFormChange("customerIds", customerIds)}
                      error={errors.customerIds}
                    />
                    <p className="mt-1 text-xs text-slate-500">
                      Only these customers can use the code, and it is the only coupon list they
                      see it on. Anyone else entering it is refused.
                    </p>
                    {errors.customerIds && <p className="mt-1 text-xs text-red-600">{errors.customerIds}</p>}
                  </div>
                )}
              </div>

              {(submitError || submitSuccess) && (
                <div className={`mt-3 text-sm font-medium ${submitError ? "text-red-600" : "text-green-600"}`}>
                  {submitError || submitSuccess}
                </div>
              )}

              <div className="mt-4">
                <button
                  type="submit"
                  disabled={isSubmitting || Object.keys(errors).length > 0}
                  className="px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
                >
                  {isSubmitting ? "Saving..." : editingOfferId ? "Save Changes" : "Create Coupon"}
                </button>
              </div>
            </form>
          )}

          {/* Search Bar */}
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
            <input
              type="text"
              placeholder="Search by restaurant name, dish name, or coupon code..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
        </div>

        {/* Offers List */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xl font-bold text-slate-900">
              Offers List
            </h2>
            <span className="px-3 py-1 rounded-full text-sm font-semibold bg-slate-100 text-slate-700">
              {filteredOffers.length} {filteredOffers.length === 1 ? 'offer' : 'offers'}
            </span>
          </div>

          {loading ? (
            <div className="text-center py-20">
              <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
              <p className="text-sm text-slate-500 mt-4">Loading offers...</p>
            </div>
          ) : error ? (
            <div className="text-center py-20">
              <p className="text-lg font-semibold text-red-600 mb-1">Error</p>
              <p className="text-sm text-slate-500">{error}</p>
            </div>
          ) : filteredOffers.length === 0 ? (
            <div className="text-center py-20">
              <p className="text-lg font-semibold text-slate-700 mb-1">No Offers Found</p>
              <p className="text-sm text-slate-500">
                {searchQuery ? "No offers match your search criteria" : "No offers have been created yet"}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">SI</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Restaurant</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Dish</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Coupon Code</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Customer Scope</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Discount</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Bear Split</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Price</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Min Order</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Usage</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Status</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Show In Cart</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Valid Until</th>
                    <th className="px-6 py-4 text-left text-xs font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Actions</th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-slate-100">
                  {pagedRows.map((offer) => (
                    <tr key={`${offer.offerId}-${offer.dishId}`} className="hover:bg-slate-50 transition-colors">
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm font-medium text-slate-700">{offer.sl}</span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm font-medium text-slate-900">
                          {offer.restaurantScope === "all" || offer.restaurantName === "All Restaurants" ? "All Restaurants" : offer.restaurantName}
                        </span>
                        {((offer.zoneIds || []).length > 0 || (offer.cityIds || []).length > 0) && (
                          <span
                            className="block text-xs text-amber-700"
                            title={[
                              ...(offer.zoneIds || []).map((id) => zoneOptions.find((z) => z._id === id)?.name || id),
                              ...(offer.cityIds || []).map((id) => cityOptions.find((c) => c._id === id)?.name || id),
                            ].join(", ")}
                          >
                            Only in {[(offer.zoneIds || []).length && `${offer.zoneIds.length} zone${offer.zoneIds.length === 1 ? "" : "s"}`, (offer.cityIds || []).length && `${offer.cityIds.length} cit${offer.cityIds.length === 1 ? "y" : "ies"}`].filter(Boolean).join(" + ")}
                          </span>
                        )}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700">
                          {offer.dishName}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm font-mono font-semibold text-blue-600 bg-blue-50 px-2 py-1 rounded whitespace-nowrap">
                          {offer.couponCode}
                        </span>
                        <select
                          value={offer.category || ""}
                          onChange={(e) => handleCategoryChange(offer.offerId, e.target.value)}
                          title="Coupon category"
                          className="mt-1 block text-xs rounded border border-slate-200 bg-white px-1.5 py-1 text-slate-600"
                        >
                          {COUPON_CATEGORIES.map((c) => (
                            <option key={c.value} value={c.value}>{c.label}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                          offer.customerGroup === "new"
                            ? "bg-purple-100 text-purple-700"
                            : "bg-slate-100 text-slate-700"
                        }`}>
                          {offer.orderStage ? `${STAGE_LABEL[offer.orderStage]} order` : offer.customerGroup === "new" ? "First-time Users" : "All Users"}
                        </span>
                        {offer.orderStage > 1 && <p className="mt-1 text-xs text-slate-500">Unlocked by {offer.unlockedCount} {offer.unlockedCount === 1 ? "customer" : "customers"}</p>}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700 whitespace-nowrap">
                          {offer.discountType === 'free_delivery'
                            ? `Free delivery${Number(offer.maxDiscount) ? ` (up to \u20B9${Number(offer.maxDiscount)})` : ""}`
                            : offer.discountType === 'flat-price'
                            ? `\u20B9${offer.originalPrice - offer.discountedPrice} OFF`
                            : `${offer.discountPercentage}% OFF${Number(offer.maxDiscount) ? ` (up to \u20B9${Number(offer.maxDiscount)})` : ""}`}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="text-xs text-slate-700 leading-5">
                          <p>Admin: {Number(offer.adminBearPercentage ?? 100)}%</p>
                          <p>Restaurant: {Number(offer.restaurantBearPercentage ?? 0)}%</p>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700">
                          {offer.dishId === "all"
                            ? (Number(offer.minOrderValue) ? `Min \u20B9${Number(offer.minOrderValue)}` : "All Items")
                            : (
                              <div className="flex items-center gap-2">
                                <span className="text-xs text-slate-400 line-through">{"\u20B9"}{offer.originalPrice}</span>
                                <span className="text-sm font-semibold text-green-600">{"\u20B9"}{offer.discountedPrice}</span>
                              </div>
                            )}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700">
                          {Number(offer.minOrderValue) ? `\u20B9${Number(offer.minOrderValue)}` : "—"}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700">
                          {`${Number(offer.usedCount || 0)} / ${Number(offer.usageLimit || 0) > 0 ? Number(offer.usageLimit) : "∞"}`}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        {(() => {
                          const expired = offer.endDate ? (new Date(offer.endDate).getTime() < new Date(new Date().toDateString()).getTime()) : false
                          const status = expired ? 'expired' : (offer.status || 'inactive')
                          const cls =
                            status === 'active'
                              ? 'bg-green-100 text-green-700'
                              : status === 'paused'
                              ? 'bg-orange-100 text-orange-700'
                              : status === 'expired'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-gray-100 text-gray-700'
                          return (
                            <span className={`px-2 py-1 rounded-full text-xs font-medium ${cls}`}>
                              {status}
                            </span>
                          )
                        })()}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleToggleShowInCart(offer.offerId, offer.dishId, offer.showInCart !== false)}
                          disabled={!!updatingCartVisibility[`${offer.offerId}-${offer.dishId}`]}
                          className={`relative inline-flex h-6 w-12 items-center rounded-full transition-colors ${
                            offer.showInCart !== false ? "bg-green-600" : "bg-slate-300"
                          } disabled:opacity-60`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                              offer.showInCart !== false ? "translate-x-7" : "translate-x-1"
                            }`}
                          />
                        </button>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700 whitespace-nowrap">
                          {offer.endDate
                            ? (() => {
                                const d = new Date(offer.endDate)
                                const dd = String(d.getDate()).padStart(2, '0')
                                const month = d.toLocaleString('en-US', { month: 'short' })
                                const yyyy = d.getFullYear()
                                const time = toTimeInput(offer.endDate, "23:59")
                                return time ? `${dd} ${month} ${yyyy}, ${time}` : `${dd} ${month} ${yyyy}`
                              })()
                            : 'No expiry'}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap space-x-2">
                        <button
                          type="button"
                          onClick={() => startEditOffer(offer)}
                          className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleStatus(offer)}
                          disabled={!!togglingStatus[offer.offerId]}
                          className="px-3 py-1.5 rounded-lg bg-amber-100 text-amber-800 text-xs font-semibold hover:bg-amber-200 disabled:opacity-60"
                        >
                          {offer.status === "active" ? "Pause" : "Resume"}
                        </button>
                        <button
                          type="button"
                          data-admin-delete onClick={() => handleDeleteOffer(offer.offerId)}
                          disabled={!!deletingOffer[offer.offerId]}
                          className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700 disabled:opacity-60"
                        >
                          {deletingOffer[offer.offerId] ? "Deleting..." : "Delete"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {listPager}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
