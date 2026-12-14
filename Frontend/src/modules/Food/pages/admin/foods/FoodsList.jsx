import { useState, useMemo, useEffect, useCallback } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { Search, Trash2, Loader2, Eye, Pencil, Plus, Save, ChevronDown, ChevronLeft, ChevronRight, FileUp, Download, X, Upload, Camera } from "lucide-react"
import { adminAPI, uploadAPI } from "@food/api"
import FoodAddonPicker, { saveFoodAddons } from "@food/components/shared/FoodAddonPicker"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@food/components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@food/components/ui/popover"
import { getFoodDisplayOtherPrice, getFoodDisplayPrice, getFoodVariants } from "@food/utils/foodVariants"
import { canCurrentAdminAction } from "@food/utils/adminRbac"
import ImageCropDialog from "@food/components/admin/ImageCropDialog"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}

const getEntityId = (value) => {
  if (!value) return ""
  if (typeof value === "string" || typeof value === "number") return String(value)
  if (typeof value === "object") {
    return String(value._id || value.id || value.restaurantId || "")
  }
  return ""
}

const getRestaurantName = (value) => {
  if (!value || typeof value !== "object") return ""
  return String(value.name || value.restaurantName || "")
}

const createFoodForm = () => ({
  restaurantId: "",
  categoryId: "",
  categoryName: "",
  name: "",
  price: "",
  otherPrice: "",
  variants: [],
  description: "",
  image: "",
  foodType: "",
  isAvailable: true,
  preparationTime: "",
  // The platform's cut on this dish. Empty means it simply follows the
  // restaurant's rate, which is what most dishes do.
  commissionType: "percentage",
  commissionValue: "",
})

const createVariantDraft = (variant = {}) => ({
  id: String(variant?.id || variant?._id || `variant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
  name: String(variant?.name || ""),
  price: variant?.price != null ? String(variant.price) : "",
  otherPrice: variant?.otherPrice != null ? String(variant.otherPrice) : "",
})

const FOOD_FALLBACK_IMAGE =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">
      <rect width="80" height="80" rx="12" fill="#F1F5F9"/>
      <circle cx="40" cy="30" r="12" fill="#CBD5E1"/>
      <rect x="20" y="48" width="40" height="8" rx="4" fill="#CBD5E1"/>
    </svg>`
  )

// Whether a category (by its foodTypeScope) can hold a dish of this type --
// the same rule the API enforces. An unset type fits any category.
const categoryFitsFoodType = (category, foodType) => {
  const scope = String(category?.foodTypeScope || "Both").replace(/[^a-z]/gi, "").toLowerCase()
  if (!foodType || scope === "both") return true
  return scope === String(foodType).replace(/[^a-z]/gi, "").toLowerCase()
}

export default function FoodsList() {
  // Images waiting to be cropped, one dialog at a time.
  const [cropQueue, setCropQueue] = useState([])
  const [searchQuery, setSearchQuery] = useState("")
  // Which restaurant's menu is on screen, kept in the URL.
  //
  // Held in component state it was forgotten on every reload, so working
  // through one restaurant's menu meant re-picking it after each refresh, and
  // "the menu I am looking at" could not be sent to anyone.
  const [menuParams, setMenuParams] = useSearchParams()
  const navigate = useNavigate()
  const selectedRestaurant = menuParams.get("restaurantId") || "all"
  const setSelectedRestaurant = useCallback(
    (next) => {
      setMenuParams(
        (prev) => {
          const params = new URLSearchParams(prev)
          // "all" is the absence of a filter, so the plain URL stays plain.
          if (!next || next === "all") params.delete("restaurantId")
          else params.set("restaurantId", String(next))
          // A different menu starts at its own first page.
          params.delete("page")
          return params
        },
        { replace: false },
      )
    },
    [setMenuParams],
  )
  const [foods, setFoods] = useState([])
  const [restaurantsForFilter, setRestaurantsForFilter] = useState([])
  const [loading, setLoading] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [selectedFood, setSelectedFood] = useState(null)
  const [showDetailModal, setShowDetailModal] = useState(false)
  const [showFoodFormModal, setShowFoodFormModal] = useState(false)
  const [foodFormMode, setFoodFormMode] = useState("add")
  const [foodForm, setFoodForm] = useState(createFoodForm())
  const [editingFood, setEditingFood] = useState(null)
  const [submittingFood, setSubmittingFood] = useState(false)
  // Add-ons picked for the dish in the form; saved (PUT /foods/:id/addons)
  // only when the admin changed them.
  const [foodAddonIds, setFoodAddonIds] = useState([])
  const [foodAddonsTouched, setFoodAddonsTouched] = useState(false)
  const handleFoodAddonsChange = useCallback((ids, meta = {}) => {
    setFoodAddonIds(Array.isArray(ids) ? ids : [])
    if (!meta.initial) setFoodAddonsTouched(true)
  }, [])
  const [categoryOptions, setCategoryOptions] = useState([])
  const [categorySearch, setCategorySearch] = useState("")
  const [categoryPopoverOpen, setCategoryPopoverOpen] = useState(false)
  const [selectedImageFile, setSelectedImageFile] = useState(null)
  const [imagePreviewUrl, setImagePreviewUrl] = useState("")

  /**
   * The dish's images, primary first.
   *
   * Already-saved images and newly picked files live in the same list so the
   * ordering the admin sees is the ordering that gets saved. An entry is either
   * `{url}` (already uploaded) or `{file}` (pending upload) — only the latter costs
   * an upload request on save, so re-saving a dish does not re-upload everything.
   */
  const [foodImages, setFoodImages] = useState([])

  /**
   * The dish's one video: `{url}` when already saved, `{file, previewUrl}` when
   * newly picked (uploaded on save), or null for none.
   */
  const [foodVideo, setFoodVideo] = useState(null)
  const [videoUploadPercent, setVideoUploadPercent] = useState(null)
  const MAX_VIDEO_MB = 12

  const pickVideo = (file) => {
    if (!file) return
    if (!["video/mp4", "video/webm"].includes(file.type)) {
      toast.error("Only MP4 or WebM videos can be added")
      return
    }
    if (file.size > MAX_VIDEO_MB * 1024 * 1024) {
      toast.error(`The video must be ${MAX_VIDEO_MB} MB or smaller`)
      return
    }
    setFoodVideo((prev) => {
      if (prev?.file && prev.previewUrl) URL.revokeObjectURL(prev.previewUrl)
      return { file, previewUrl: URL.createObjectURL(file) }
    })
  }

  const clearVideo = () => {
    setFoodVideo((prev) => {
      if (prev?.file && prev.previewUrl) URL.revokeObjectURL(prev.previewUrl)
      return null
    })
  }

  const addImageFiles = (files) => {
    setFoodImages((prev) => [
      ...prev,
      ...files.map((file, i) => ({
        key: `new-${Date.now()}-${i}`,
        file,
        previewUrl: URL.createObjectURL(file),
      })),
    ])
  }

  const removeImageAt = (index) => {
    setFoodImages((prev) => {
      const target = prev[index]
      // Release the blob URL, otherwise every removed pick leaks until reload.
      if (target?.file && target.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return prev.filter((_, i) => i !== index)
    })
  }

  const makePrimaryImage = (index) => {
    setFoodImages((prev) => {
      if (index <= 0 || index >= prev.length) return prev
      const next = [...prev]
      const [picked] = next.splice(index, 1)
      return [picked, ...next]
    })
  }
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalFoods, setTotalFoods] = useState(0)
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("")
  const [imageVersion, setImageVersion] = useState(Date.now())
  const [restaurantFilterSearch, setRestaurantFilterSearch] = useState("")
  const [isBulkUploadModalOpen, setIsBulkUploadModalOpen] = useState(false)
  const [bulkUploadFile, setBulkUploadFile] = useState(null)
  const [bulkUploadResults, setBulkUploadResults] = useState(null)
  const [isBulkUploading, setIsBulkUploading] = useState(false)
  const [bulkUploadRestaurantId, setBulkUploadRestaurantId] = useState("")
  const [bulkUploadRestaurantSearch, setBulkUploadRestaurantSearch] = useState("")
  const [selectedFoodIds, setSelectedFoodIds] = useState(() => new Set())
  const [selectAllForRestaurant, setSelectAllForRestaurant] = useState(false)
  const [isBulkDeleting, setIsBulkDeleting] = useState(false)
  const ensureActionAccess = (action) => {
    if (canCurrentAdminAction(action)) return true
    toast.error("Insufficient permissions for this action")
    return false
  }

  // Row-level "In stock" switch: flips isAvailable straight away through the
  // same admin PATCH the edit modal uses, optimistically, rolling back on error.
  const [stockTogglingIds, setStockTogglingIds] = useState(() => new Set())
  const handleToggleStock = async (food) => {
    if (!ensureActionAccess("edit")) return
    const foodId = food?._id || food?.id
    if (!foodId || stockTogglingIds.has(food.id)) return
    const next = food.isAvailable === false
    const applyAvailability = (value) =>
      setFoods((prev) =>
        prev.map((f) =>
          f.id === food.id
            ? {
                ...f,
                isAvailable: value,
                status: value && String(f.approvalStatus || "").toLowerCase() !== "rejected",
              }
            : f,
        ),
      )
    setStockTogglingIds((prev) => new Set(prev).add(food.id))
    applyAvailability(next)
    try {
      await adminAPI.updateFood(foodId, { isAvailable: next })
      toast.success(next ? `${food.name} is back in stock` : `${food.name} marked out of stock`)
    } catch (error) {
      applyAvailability(!next)
      toast.error(error?.response?.data?.message || "Failed to update stock")
    } finally {
      setStockTogglingIds((prev) => {
        const copy = new Set(prev)
        copy.delete(food.id)
        return copy
      })
    }
  }

  const withImageVersion = (url) => {
    if (!url || typeof url !== "string") return FOOD_FALLBACK_IMAGE
    // A signed S3 link covers every query parameter, so appending one breaks
    // the signature and S3 answers 403 -- which is why every dish showed the
    // placeholder. Signed links already change when the image does.
    if (/[?&]X-Amz-Signature=/i.test(url)) return url
    return `${url}${url.includes("?") ? "&" : "?"}v=${imageVersion}`
  }

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedSearchQuery(searchQuery.trim())
    }, 300)

    return () => window.clearTimeout(timeoutId)
  }, [searchQuery])

  const fetchRestaurantsForFilter = useCallback(async () => {
    try {
      const restaurantsResponse = await adminAPI.getRestaurants({ limit: 1000 })
      const list =
        restaurantsResponse?.data?.data?.restaurants ||
        restaurantsResponse?.data?.restaurants ||
        []

      const restaurantsMap = new Map()
      ;(Array.isArray(list) ? list : []).forEach((restaurant) => {
        const restaurantId = getEntityId(restaurant)
        if (!restaurantId || restaurantsMap.has(restaurantId)) return
        restaurantsMap.set(restaurantId, {
          id: restaurantId,
          name: getRestaurantName(restaurant) || "Unknown Restaurant",
          pureVeg: restaurant?.pureVegRestaurant === true,
        })
      })

      setRestaurantsForFilter(
        Array.from(restaurantsMap.values()).sort((a, b) => a.name.localeCompare(b.name))
      )
    } catch (error) {
      debugError("Error fetching restaurants:", error)
      setRestaurantsForFilter([])
    }
  }, [])

  useEffect(() => {
    fetchRestaurantsForFilter()
  }, [fetchRestaurantsForFilter])

  const fetchAllFoods = useCallback(async () => {
    try {
      setLoading(true)

      const params = { page: currentPage, limit: pageSize }
      if (selectedRestaurant !== "all") params.restaurantId = selectedRestaurant
      if (debouncedSearchQuery) params.search = debouncedSearchQuery

      const foodsRes = await adminAPI.getFoods(params)
      const list = foodsRes?.data?.data?.foods || []
      const total = Number(foodsRes?.data?.data?.total ?? foodsRes?.data?.total ?? 0)
      const normalizedFoods = Array.isArray(list)
        ? list.map((f) => ({
            id: String(f.id || f._id || ""),
            _id: f._id || f.id,
            name: f.name || "Unnamed Item",
            image: f.image || FOOD_FALLBACK_IMAGE,
            status: f.isAvailable !== false && String(f.approvalStatus || "").toLowerCase() !== "rejected",
            restaurantId: getEntityId(f.restaurantId || f.restaurant?._id || f.restaurant),
            restaurantName:
              f.restaurantName ||
              getRestaurantName(f.restaurant) ||
              "Unknown Restaurant",
            categoryId: String(f.categoryId || ""),
            categoryName: f.categoryName || "",
            price: getFoodDisplayPrice(f),
            otherPrice: getFoodDisplayOtherPrice(f),
            variants: getFoodVariants(f),
            foodType: f.foodType || "Non-Veg",
            approvalStatus: f.approvalStatus || "approved",
            description: f.description || "",
            preparationTime: f.preparationTime || "",
            isAvailable: f.isAvailable !== false,
            createdAt: f.createdAt,
            updatedAt: f.updatedAt,
          }))
        : []

      setFoods(normalizedFoods)
      setTotalFoods(Number.isFinite(total) ? total : normalizedFoods.length)
      setImageVersion(Date.now())
      setRestaurantsForFilter((prev) => {
        const restaurantsMap = new Map((Array.isArray(prev) ? prev : []).map((restaurant) => [restaurant.id, restaurant]))
        normalizedFoods.forEach((food) => {
          const restaurantId = getEntityId(food.restaurantId)
          if (!restaurantId || restaurantsMap.has(restaurantId)) return
          restaurantsMap.set(restaurantId, {
            id: restaurantId,
            name: food.restaurantName || "Unknown Restaurant",
          })
        })
        return Array.from(restaurantsMap.values()).sort((a, b) => a.name.localeCompare(b.name))
      })
    } catch (error) {
      debugError("Error fetching foods:", error)
      toast.error("Failed to load foods")
      setFoods([])
      setTotalFoods(0)
    } finally {
      setLoading(false)
    }
  }, [currentPage, pageSize, selectedRestaurant, debouncedSearchQuery])

  // Page 3 of one restaurant's menu is off the end of another's.
  useEffect(() => {
    setCurrentPage(1)
  }, [selectedRestaurant])

  useEffect(() => {
    fetchAllFoods()
  }, [fetchAllFoods])

  const productIdFromUrl = menuParams.get("productId")

  useEffect(() => {
    if (productIdFromUrl && foods.length > 0) {
      const food = foods.find(f => f.id === productIdFromUrl || f._id === productIdFromUrl)
      if (food) {
        handleViewDetails(food)
      }
    }
  }, [productIdFromUrl, foods])

  // Format ID to FOOD format (e.g., FOOD519399)
  const formatFoodId = (id) => {
    if (!id) return "FOOD000000"
    
    const idString = String(id)
    // Extract last 6 digits from the ID
    // Handle formats like "1768285554154-0.703896654519399" or "item-1768285554154-0.703896654519399"
    const parts = idString.split(/[-.]/)
    let lastDigits = ""
    
    // Get the last part and extract digits
    if (parts.length > 0) {
      const lastPart = parts[parts.length - 1]
      // Extract only digits from the last part
      const digits = lastPart.match(/\d+/g)
      if (digits && digits.length > 0) {
        // Get last 6 digits from all digits found
        const allDigits = digits.join("")
        lastDigits = allDigits.slice(-6).padStart(6, "0")
      }
    }
    
    // If no digits found, use a hash of the ID
    if (!lastDigits) {
      const hash = idString.split("").reduce((acc, char) => {
        return ((acc << 5) - acc) + char.charCodeAt(0) | 0
      }, 0)
      lastDigits = Math.abs(hash).toString().slice(-6).padStart(6, "0")
    }
    
    return `FOOD${lastDigits}`
  }

  const totalPages = useMemo(() => {
    if (totalFoods === 0) return 1
    return Math.ceil(totalFoods / pageSize)
  }, [totalFoods, pageSize])

  useEffect(() => {
    setCurrentPage(1)
  }, [searchQuery, selectedRestaurant, pageSize])

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages)
    }
  }, [currentPage, totalPages])

  const restaurantOptions = useMemo(() => {
    return restaurantsForFilter
  }, [restaurantsForFilter])

  const selectedRestaurantIsPureVeg = restaurantOptions.some(
    (r) => r.id === String(foodForm.restaurantId || "") && r.pureVeg,
  )

  const filteredRestaurantOptions = useMemo(() => {
    const query = restaurantFilterSearch.trim().toLowerCase()
    if (!query) return restaurantOptions
    return restaurantOptions.filter((restaurant) =>
      restaurant.name.toLowerCase().includes(query)
    )
  }, [restaurantOptions, restaurantFilterSearch])

  const filteredBulkUploadRestaurants = useMemo(() => {
    const query = bulkUploadRestaurantSearch.trim().toLowerCase()
    if (!query) return restaurantOptions
    return restaurantOptions.filter((restaurant) =>
      restaurant.name.toLowerCase().includes(query)
    )
  }, [restaurantOptions, bulkUploadRestaurantSearch])

  const isRestaurantSelected = selectedRestaurant !== "all"
  const pageFoodIds = useMemo(() => foods.map((food) => food.id), [foods])
  const allPageSelected =
    pageFoodIds.length > 0 &&
    pageFoodIds.every((id) => selectAllForRestaurant || selectedFoodIds.has(id))
  const somePageSelected =
    !selectAllForRestaurant &&
    pageFoodIds.some((id) => selectedFoodIds.has(id))
  const selectedDeleteCount = selectAllForRestaurant ? totalFoods : selectedFoodIds.size

  useEffect(() => {
    setSelectedFoodIds(new Set())
    setSelectAllForRestaurant(false)
  }, [selectedRestaurant, debouncedSearchQuery])

  useEffect(() => {
    if (!selectAllForRestaurant) return
    setSelectedFoodIds(new Set())
  }, [currentPage, selectAllForRestaurant])

  const openAddFoodModal = () => {
    if (!ensureActionAccess("create")) return
    setFoodFormMode("add")
    setEditingFood(null)
    setFoodForm({
      ...createFoodForm(),
      restaurantId: selectedRestaurant !== "all" ? selectedRestaurant : "",
      // A pure-veg restaurant's dishes can only be Veg.
      ...(restaurantOptions.some((r) => r.id === selectedRestaurant && r.pureVeg) ? { foodType: "Veg" } : {}),
    })
    setSelectedImageFile(null)
    setImagePreviewUrl("")
    setFoodImages([])
    setFoodVideo(null)
    setFoodAddonIds([])
    setFoodAddonsTouched(false)
    setCategorySearch("")
    setCategoryPopoverOpen(false)
    setShowFoodFormModal(true)
  }

  const openEditFoodModal = (food) => {
    if (!ensureActionAccess("edit")) return
    setFoodFormMode("edit")
    setEditingFood(food)
    setFoodForm({
      restaurantId: String(food.restaurantId || ""),
      categoryId: String(food.categoryId || ""),
      categoryName: String(food.categoryName || ""),
      name: String(food.name || ""),
      price: String(food.price || ""),
      otherPrice: String(food.otherPrice || ""),
      variants: getFoodVariants(food).map(createVariantDraft),
      description: String(food.description || ""),
      image: String(food.image || ""),
      foodType: ["Veg", "Egg", "Non-Veg"].includes(String(food.foodType)) ? String(food.foodType) : "Non-Veg",
      isAvailable: food.isAvailable !== false,
      preparationTime: String(food.preparationTime || ""),
      commissionType: String(food.commission?.commissionType || "percentage"),
      // Blank rather than "0" when the dish has no rate of its own: 0 is a
      // real rate meaning "we take nothing", and the two must not look alike.
      commissionValue:
        food.commission && food.commission.commissionValue !== undefined
          ? String(food.commission.commissionValue)
          : "",
    })
    setSelectedImageFile(null)
    setImagePreviewUrl(String(food.image || ""))
    setFoodVideo(food.videoUrl ? { url: String(food.videoUrl) } : null)
    // Prefer the gallery, but fall back to the single image so dishes saved
    // before galleries existed still open with their photo attached rather than
    // appearing to have none — saving would otherwise silently clear it.
    setFoodImages(
      (Array.isArray(food.images) && food.images.length
        ? food.images
        : (food.image ? [food.image] : [])
      )
        .map((url) => String(url || "").trim())
        .filter(Boolean)
        .map((url, i) => ({ key: `saved-${i}-${url}`, url, previewUrl: url })),
    )
    setFoodAddonIds([])
    setFoodAddonsTouched(false)
    setCategorySearch("")
    setCategoryPopoverOpen(false)
    setShowFoodFormModal(true)
  }

  useEffect(() => {
    if (!showFoodFormModal) {
      setCategoryOptions([])
      return
    }

    let cancelled = false

    const loadCategoryOptions = async () => {
      try {
        const res = await adminAPI.getCategories({ limit: 1000 })
        const list = res?.data?.data?.categories || []
        // Only categories a dish can actually go in: enabled and approved.
        // Disabled and rejected ones used to show too, so "Dessert" appeared
        // three times.
        const options = Array.isArray(list)
          ? list
              .filter((c) => c.isActive !== false && (c.approvalStatus || "approved") === "approved")
              .map((c) => ({
                id: String(c.id || c._id || c.name),
                name: String(c.name || "").trim(),
                restaurantId: c.restaurantId ? String(c.restaurantId) : "",
                foodTypeScope: c.foodTypeScope || "Both",
              }))
              .filter((c) => c.name)
          : []
        if (!cancelled) setCategoryOptions(options)
      } catch (error) {
        if (!cancelled) {
          setCategoryOptions([])
        }
      }
    }

    loadCategoryOptions()

    return () => {
      cancelled = true
    }
  }, [showFoodFormModal])

  const handleVariantChange = (variantId, field, value) => {
    setFoodForm((prev) => ({
      ...prev,
      variants: (Array.isArray(prev.variants) ? prev.variants : []).map((variant) =>
        variant.id === variantId ? { ...variant, [field]: value } : variant,
      ),
    }))
  }

  const handleAddVariant = () => {
    if (!ensureActionAccess(foodFormMode === "edit" ? "edit" : "create")) return
    setFoodForm((prev) => ({
      ...prev,
      variants: [...(Array.isArray(prev.variants) ? prev.variants : []), createVariantDraft()],
    }))
  }

  const handleRemoveVariant = (variantId) => {
    if (!ensureActionAccess(foodFormMode === "edit" ? "edit" : "create")) return
    setFoodForm((prev) => ({
      ...prev,
      variants: (Array.isArray(prev.variants) ? prev.variants : []).filter((variant) => variant.id !== variantId),
    }))
  }

  const handleFoodFormSubmit = async () => {
    if (!ensureActionAccess(foodFormMode === "edit" ? "edit" : "create")) return
    if (!foodForm.restaurantId) {
      toast.error("Please select a restaurant")
      return
    }
    if (!String(foodForm.categoryName || "").trim()) {
      toast.error("Please select or enter a category")
      return
    }
    if (!foodForm.name.trim()) {
      toast.error("Food name is required")
      return
    }
    // Egg is accepted only so an existing Egg dish can still be saved; new
    // dishes are Veg or Non-Veg, as in the restaurant app.
    if (!["Veg", "Egg", "Non-Veg"].includes(foodForm.foodType)) {
      toast.error("Choose Veg or Non-Veg")
      return
    }
    if (selectedRestaurantIsPureVeg && foodForm.foodType !== "Veg") {
      toast.error("This is a pure veg restaurant: the dish must be Veg")
      return
    }

    const normalizedVariants = (Array.isArray(foodForm.variants) ? foodForm.variants : [])
      .map((variant) => ({
        id: String(variant?.id || variant?._id || "").trim(),
        name: String(variant?.name || "").trim(),
        price: Number(variant?.price),
        otherPrice: Number(variant?.otherPrice) || 0,
      }))
      .filter((variant) => variant.id || variant.name || variant.price)

    const hasVariants = normalizedVariants.length > 0
    const parsedPrice = Number(foodForm.price)
    const parsedOtherPrice = Number(foodForm.otherPrice) || 0

    if (normalizedVariants.some((variant) => !variant.name)) {
      toast.error("Each variant must have a name")
      return
    }

    if (normalizedVariants.some((variant) => !Number.isFinite(variant.price) || variant.price <= 0)) {
      toast.error("Each variant price must be greater than 0")
      return
    }

    if (!hasVariants && (!Number.isFinite(parsedPrice) || parsedPrice <= 0)) {
      toast.error("Selling price must be greater than 0")
      return
    }

    if (!hasVariants && parsedOtherPrice > 0 && parsedOtherPrice <= parsedPrice) {
      toast.error("Unit price should be greater than selling price")
      return
    }

    try {
      setSubmittingFood(true)

      // Upload only the entries that are new files; already-saved URLs pass
      // straight through, so re-saving a dish does not re-upload its whole
      // gallery. Order is preserved because each slot is resolved in place.
      const uploadedUrls = await Promise.all(
        foodImages.map(async (img) => {
          if (img.url) return img.url
          const uploadResponse = await uploadAPI.uploadMedia(img.file, {
            folder: "foods",
          })
          return (
            uploadResponse?.data?.data?.url ||
            uploadResponse?.data?.url ||
            ""
          )
        }),
      )

      const imageUrls = uploadedUrls.map((u) => String(u || "").trim()).filter(Boolean)

      // A failed upload must not silently drop a photo the admin can see in the
      // form — they would save, see fewer images, and have no idea why.
      if (imageUrls.length !== foodImages.length) {
        toast.error("Some images failed to upload. Please try again.")
        return
      }

      const imageUrl = imageUrls[0] || ""

      // The video: upload a newly picked file, keep a saved one, or clear it.
      let videoUrl = ""
      if (foodVideo?.file) {
        try {
          setVideoUploadPercent(0)
          videoUrl = await uploadAPI.uploadVideo(foodVideo.file, {
            folder: "foods/videos",
            onProgress: setVideoUploadPercent,
          })
        } catch (err) {
          toast.error(err?.response?.data?.message || "The video could not be uploaded. Please try again.")
          return
        } finally {
          setVideoUploadPercent(null)
        }
        if (!videoUrl) {
          toast.error("The video could not be uploaded. Please try again.")
          return
        }
      } else if (foodVideo?.url) {
        videoUrl = foodVideo.url
      }

      const rawCommission = String(foodForm.commissionValue || "").trim()
      const commissionPayload =
        rawCommission === ""
          ? null
          : {
              commissionType: foodForm.commissionType === "amount" ? "amount" : "percentage",
              commissionValue: Number(rawCommission),
            }

      const payload = {
        restaurantId: foodForm.restaurantId,
        categoryId: foodForm.categoryId || undefined,
        categoryName: String(foodForm.categoryName || "").trim(),
        name: foodForm.name.trim(),
        price: hasVariants ? undefined : parsedPrice,
        otherPrice: hasVariants ? 0 : parsedOtherPrice,
        variants: normalizedVariants.map((variant) => ({
          ...(variant.id && !variant.id.startsWith("variant-") ? { _id: variant.id } : {}),
          name: variant.name,
          price: variant.price,
          otherPrice: variant.otherPrice > 0 ? variant.otherPrice : 0,
        })),
        description: foodForm.description.trim(),
        image: imageUrl,
        images: imageUrls,
        videoUrl,
        foodType: foodForm.foodType,
        isAvailable: foodForm.isAvailable !== false,
        preparationTime: String(foodForm.preparationTime || "").trim(),
        // null clears the dish rate back to the restaurant's; omitting the key
        // entirely would mean "leave alone", which is not what an emptied field
        // is asking for.
        commission: commissionPayload,
      }

      let savedFoodId = editingFood?._id || editingFood?.id
      if (foodFormMode === "edit") {
        await adminAPI.updateFood(savedFoodId, payload)
      } else {
        const createRes = await adminAPI.createFood(payload)
        const created = createRes?.data?.data?.food
        savedFoodId = created?._id || created?.id
      }
      // Add-ons are saved on the add-ons themselves (FoodAddon.foodIds), after
      // the dish exists. A failure here leaves the dish saved.
      if (foodAddonsTouched && savedFoodId) {
        try {
          await saveFoodAddons("admin", savedFoodId, foodAddonIds)
        } catch (addonError) {
          toast.error(addonError?.response?.data?.message || "Food saved, but the add-ons could not be saved")
        }
      }
      toast.success(foodFormMode === "edit" ? "Food updated successfully" : "Food added successfully")
      setShowFoodFormModal(false)
      setEditingFood(null)
      setFoodForm(createFoodForm())
      setSelectedImageFile(null)
      setImagePreviewUrl("")
      setFoodImages([])
      setFoodVideo(null)
      await fetchAllFoods()
    } catch (error) {
      debugError("Error saving food:", error)
      toast.error(error?.response?.data?.message || "Failed to save food")
    } finally {
      setSubmittingFood(false)
    }
  }

  const handleDelete = async (id) => {
    if (!ensureActionAccess("delete")) return
    const food = foods.find(f => f.id === id)
    if (!food) return

    if (!window.confirm(`Are you sure you want to delete "${food.name}"? This action cannot be undone.`)) {
      return
    }

    try {
      setDeleting(true)
      await adminAPI.deleteFood(food?._id || food?.id)
      await fetchAllFoods()
      toast.success("Food item deleted successfully")
    } catch (error) {
      debugError("Error deleting food:", error)
      toast.error(error?.response?.data?.message || "Failed to delete food item")
    } finally {
      setDeleting(false)
    }
  }

  const openBulkUploadModal = () => {
    if (!ensureActionAccess("create")) return
    setBulkUploadRestaurantId(selectedRestaurant !== "all" ? selectedRestaurant : "")
    setBulkUploadRestaurantSearch("")
    setBulkUploadFile(null)
    setBulkUploadResults(null)
    setIsBulkUploadModalOpen(true)
  }

  const handleDownloadBulkTemplate = async () => {
    try {
      const response = await adminAPI.bulkUploadTemplate()
      const url = window.URL.createObjectURL(new Blob([response.data]))
      const link = document.createElement("a")
      link.href = url
      link.setAttribute("download", "Bulk_Menu_Template.xlsx")
      document.body.appendChild(link)
      link.click()
      link.remove()
      toast.success("Template downloaded successfully")
    } catch (error) {
      debugError("Error downloading template:", error)
      toast.error("Failed to download template")
    }
  }

  const handleBulkUpload = async () => {
    if (!bulkUploadRestaurantId) {
      toast.error("Please select a restaurant first")
      return
    }
    if (!bulkUploadFile) {
      toast.error("Please select an Excel file first")
      return
    }

    try {
      setIsBulkUploading(true)
      const response = await adminAPI.bulkUploadFoods(bulkUploadRestaurantId, bulkUploadFile)
      if (response.data?.success) {
        const results = response.data.data || {}
        const normalizedErrors = Array.isArray(results.errors)
          ? results.errors
          : Array.isArray(results.details)
            ? results.details
            : []
        const normalizedResults = { ...results, errors: normalizedErrors }
        setBulkUploadResults(normalizedResults)
        toast.info(`Processed ${(normalizedResults.success || 0) + (normalizedResults.failed || 0)} items`)
        if (normalizedResults.success > 0) {
          await fetchAllFoods()
        }
      }
    } catch (error) {
      debugError("Error uploading menu:", error)
      toast.error(error?.response?.data?.message || "Bulk upload failed")
    } finally {
      setIsBulkUploading(false)
    }
  }

  const onBulkFileChange = (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    if (file.size > 10 * 1024 * 1024) {
      toast.error("File size exceeds 10MB limit")
      return
    }
    setBulkUploadFile(file)
  }

  const toggleFoodSelection = (foodId) => {
    if (selectAllForRestaurant) {
      setSelectAllForRestaurant(false)
      setSelectedFoodIds(new Set(pageFoodIds.filter((id) => id !== foodId)))
      return
    }
    setSelectedFoodIds((prev) => {
      const next = new Set(prev)
      if (next.has(foodId)) next.delete(foodId)
      else next.add(foodId)
      return next
    })
  }

  const toggleSelectAllPage = () => {
    if (allPageSelected) {
      setSelectAllForRestaurant(false)
      setSelectedFoodIds(new Set())
      return
    }
    setSelectAllForRestaurant(false)
    setSelectedFoodIds(new Set(pageFoodIds))
  }

  const handleSelectAllForRestaurant = () => {
    setSelectAllForRestaurant(true)
    setSelectedFoodIds(new Set())
  }

  const handleBulkDelete = async () => {
    if (!ensureActionAccess("delete")) return
    if (!isRestaurantSelected) {
      toast.error("Select a restaurant to bulk delete items")
      return
    }
    if (selectedDeleteCount === 0) {
      toast.error("Select at least one food item")
      return
    }

    const restaurantName =
      restaurantOptions.find((restaurant) => restaurant.id === selectedRestaurant)?.name ||
      "this restaurant"

    if (
      !window.confirm(
        `Delete ${selectedDeleteCount} food item(s) from ${restaurantName}? This cannot be undone.`
      )
    ) {
      return
    }

    try {
      setIsBulkDeleting(true)
      const response = await adminAPI.bulkDeleteFoods({
        restaurantId: selectedRestaurant,
        selectAll: selectAllForRestaurant,
        foodIds: selectAllForRestaurant ? [] : Array.from(selectedFoodIds),
        search: selectAllForRestaurant ? debouncedSearchQuery : undefined,
      })
      const deletedCount = response?.data?.data?.deletedCount ?? selectedDeleteCount
      toast.success(`Deleted ${deletedCount} food item(s)`)
      setSelectedFoodIds(new Set())
      setSelectAllForRestaurant(false)
      await fetchAllFoods()
    } catch (error) {
      debugError("Error bulk deleting foods:", error)
      toast.error(error?.response?.data?.message || "Failed to delete selected foods")
    } finally {
      setIsBulkDeleting(false)
    }
  }

  const handleViewDetails = (food) => {
    setSelectedFood(food)
    setShowDetailModal(true)
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <ImageCropDialog
        file={cropQueue[0] || null}
        aspect={1}
        title={cropQueue.length > 1 ? `Crop dish photo (${cropQueue.length} left)` : "Crop dish photo"}
        outputWidth={1000}
        onDone={(file) => {
          addImageFiles([file])
          setCropQueue((q) => q.slice(1))
        }}
        onCancel={() => setCropQueue((q) => q.slice(1))}
      />
      {/* Header Section */}
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
            <div className="grid grid-cols-2 gap-0.5">
              <div className="w-2 h-2 bg-white rounded-sm"></div>
              <div className="w-2 h-2 bg-white rounded-sm"></div>
              <div className="w-2 h-2 bg-white rounded-sm"></div>
              <div className="w-2 h-2 bg-white rounded-sm"></div>
            </div>
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Food</h1>
        </div>

        {/* Two rows: what this is and what you can do, then what you can filter
            by. One row could not hold five controls without the last of them
            sliding off the right edge. */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">Food List</h2>
              <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700">
                {totalFoods}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={openAddFoodModal}
                className="px-3 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 inline-flex items-center gap-2"
              >
                <Plus className="w-4 h-4" />
                <span>Add Food</span>
              </button>
              <button
                type="button"
                onClick={openBulkUploadModal}
                className="px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 inline-flex items-center gap-2"
              >
                <Upload className="w-4 h-4" />
                <span>Bulk Upload</span>
              </button>
              <button
                type="button"
                onClick={() => navigate(`/admin/food/foods/menu-photos${selectedRestaurant && selectedRestaurant !== "all" ? `?restaurantId=${selectedRestaurant}` : ""}`)}
                className="px-3 py-2 rounded-lg bg-violet-600 text-white text-sm font-medium hover:bg-violet-700 inline-flex items-center gap-2"
              >
                <Camera className="w-4 h-4" />
                <span>Upload Menu Photos</span>
              </button>
              {isRestaurantSelected && selectedDeleteCount > 0 && (
                <button
                  type="button"
                  onClick={handleBulkDelete}
                  disabled={isBulkDeleting}
                  className="px-3 py-2 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-60 inline-flex items-center gap-2"
                >
                  {isBulkDeleting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  <span>Delete Selected ({selectedDeleteCount})</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            <div className="relative">
              <input
                type="text"
                placeholder="Search food name"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 pr-3 py-2 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400 focus:border-slate-400"
              />
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            </div>

            <input
              type="text"
              placeholder="Search restaurant..."
              value={restaurantFilterSearch}
              onChange={(e) => setRestaurantFilterSearch(e.target.value)}
              className="px-3 py-2 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400 focus:border-slate-400"
            />

            <select
              value={selectedRestaurant}
              onChange={(e) => setSelectedRestaurant(e.target.value)}
              className="px-3 py-2 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400 focus:border-slate-400"
            >
              <option value="all">All Restaurants</option>
              {filteredRestaurantOptions.map((restaurant) => (
                <option key={restaurant.id} value={restaurant.id}>
                  {restaurant.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        {isRestaurantSelected && allPageSelected && totalFoods > foods.length && !selectAllForRestaurant && (
          <div className="px-6 py-3 bg-blue-50 border-b border-blue-100 text-sm text-blue-800 flex flex-wrap items-center gap-2">
            <span>All {foods.length} items on this page are selected.</span>
            <button
              type="button"
              onClick={handleSelectAllForRestaurant}
              className="font-semibold underline hover:text-blue-900"
            >
              Select all {totalFoods} items for this restaurant
              {debouncedSearchQuery ? " matching your search" : ""}
            </button>
          </div>
        )}
        {isRestaurantSelected && selectAllForRestaurant && (
          <div className="px-6 py-3 bg-blue-50 border-b border-blue-100 text-sm text-blue-800 flex flex-wrap items-center gap-2">
            <span>All {totalFoods} items are selected for bulk delete.</span>
            <button
              type="button"
              onClick={() => {
                setSelectAllForRestaurant(false)
                setSelectedFoodIds(new Set())
              }}
              className="font-semibold underline hover:text-blue-900"
            >
              Clear selection
            </button>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                {isRestaurantSelected && (
                  <th className="px-4 py-4 text-left">
                    <input
                      type="checkbox"
                      checked={allPageSelected}
                      ref={(input) => {
                        if (input) input.indeterminate = somePageSelected && !allPageSelected
                      }}
                      onChange={toggleSelectAllPage}
                      className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      aria-label="Select all on page"
                    />
                  </th>
                )}
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  SL
                </th>
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Image
                </th>
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Title
                </th>
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Restaurant
                </th>
                <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Category
                </th>
                <th className="px-6 py-4 text-center text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  In stock
                </th>
                <th className="px-6 py-4 text-center text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                  Action
                </th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={isRestaurantSelected ? 8 : 7} className="px-6 py-20 text-center">
                    <div className="flex flex-col items-center justify-center">
                      <Loader2 className="w-8 h-8 animate-spin text-blue-600 mb-2" />
                      <p className="text-sm text-slate-500">Loading foods...</p>
                    </div>
                  </td>
                </tr>
              ) : foods.length === 0 ? (
                <tr>
                  <td colSpan={isRestaurantSelected ? 8 : 7} className="px-6 py-20 text-center">
                    <div className="flex flex-col items-center justify-center">
                      <p className="text-lg font-semibold text-slate-700 mb-1">No Data Found</p>
                      <p className="text-sm text-slate-500">No food items match your search or restaurant filter</p>
                    </div>
                  </td>
                </tr>
              ) : (
                foods.map((food, index) => (
                  <tr
                    key={food.id}
                    className="hover:bg-slate-50 transition-colors"
                  >
                    {isRestaurantSelected && (
                      <td className="px-4 py-4 whitespace-nowrap">
                        <input
                          type="checkbox"
                          checked={selectAllForRestaurant || selectedFoodIds.has(food.id)}
                          onChange={() => toggleFoodSelection(food.id)}
                          className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                          aria-label={`Select ${food.name}`}
                        />
                      </td>
                    )}
                    <td className="px-6 py-4 whitespace-nowrap">
                      <span className="text-sm font-medium text-slate-700">{(currentPage - 1) * pageSize + index + 1}</span>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="w-10 h-10 rounded-full overflow-hidden bg-slate-100 flex items-center justify-center">
                        <img
                          src={withImageVersion(food.image)}
                          alt={food.name}
                          className="w-full h-full object-cover"
                          key={`${food.id}-${imageVersion}`}
                          loading="lazy"
                          onError={(e) => {
                            e.target.src = FOOD_FALLBACK_IMAGE
                          }}
                        />
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex flex-col">
                        <span className="text-sm font-medium text-slate-900">{food.name}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex flex-col">
                        <span className="text-sm font-medium text-slate-800">{food.restaurantName || "-"}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex flex-col">
                        <span className="text-sm font-medium text-slate-800">{food.categoryName || "-"}</span>
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-center">
                      <div className="flex flex-col items-center gap-1">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={food.isAvailable !== false}
                          aria-label={`${food.name} in stock`}
                          title={food.isAvailable !== false ? "In stock (click to mark out of stock)" : "Out of stock (click to mark in stock)"}
                          onClick={() => handleToggleStock(food)}
                          disabled={stockTogglingIds.has(food.id)}
                          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${
                            food.isAvailable !== false ? "bg-emerald-500" : "bg-slate-300"
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                              food.isAvailable !== false ? "translate-x-4" : "translate-x-0.5"
                            }`}
                          />
                        </button>
                        {food.isAvailable === false && (
                          <span className="text-[10px] font-semibold text-rose-600">Out of stock</span>
                        )}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-center">
                      <div className="flex items-center justify-center gap-2">
                        <button
                          onClick={() => handleViewDetails(food)}
                          className="p-1.5 rounded text-blue-600 hover:bg-blue-50 transition-colors"
                          title="View"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => openEditFoodModal(food)}
                          className="p-1.5 rounded text-amber-600 hover:bg-amber-50 transition-colors"
                          title="Edit"
                        >
                          <Pencil className="w-4 h-4" />
                        </button>
                        <button
                          onClick={() => handleDelete(food.id)}
                          disabled={deleting}
                          className="p-1.5 rounded text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          title="Delete"
                        >
                          {deleting ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Trash2 className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {!loading && totalFoods > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-t border-slate-200 bg-slate-50">
            <div className="text-sm text-slate-600">
              Showing{" "}
              <span className="font-semibold text-slate-800">{(currentPage - 1) * pageSize + 1}</span>
              {" "}to{" "}
              <span className="font-semibold text-slate-800">
                {Math.min((currentPage - 1) * pageSize + foods.length, totalFoods)}
              </span>
              {" "}of{" "}
              <span className="font-semibold text-slate-800">{totalFoods}</span>
            </div>

            <div className="flex items-center gap-2">
              <select
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                className="px-2.5 py-1.5 text-sm rounded-md border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"
              >
                <option value={10}>10 / page</option>
                <option value={20}>20 / page</option>
                <option value={50}>50 / page</option>
              </select>

              <button
                type="button"
                onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                disabled={currentPage === 1}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="w-4 h-4" />
                Prev
              </button>

              <span className="px-3 py-1.5 text-sm font-medium text-slate-700">
                {currentPage} / {totalPages}
              </span>

              <button
                type="button"
                onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
                disabled={currentPage >= totalPages}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Next
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      <Dialog open={showDetailModal} onOpenChange={setShowDetailModal}>
        <DialogContent className="max-w-xl p-0 overflow-hidden">
          <DialogHeader className="px-6 py-4 border-b border-slate-200 bg-slate-50">
            <DialogTitle className="text-lg font-semibold text-slate-900">Food Details</DialogTitle>
          </DialogHeader>
          {selectedFood && (
            <div className="p-6 space-y-5">
              <div className="flex items-center gap-4">
                <img
                          src={withImageVersion(selectedFood.image)}
                          alt={selectedFood.name}
                          className="w-20 h-20 rounded-xl object-cover border border-slate-200"
                  onError={(e) => {
                    e.target.src = FOOD_FALLBACK_IMAGE
                  }}
                />
                <div>
                  <p className="text-lg font-semibold text-slate-900">{selectedFood.name}</p>
                  <p className="text-sm text-slate-500 mt-0.5">ID #{formatFoodId(selectedFood.id)}</p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4 text-sm bg-slate-50 border border-slate-200 rounded-lg p-4">
                <p><span className="font-semibold text-slate-700">Restaurant:</span> <span className="text-slate-900">{selectedFood.restaurantName || "-"}</span></p>
                <p><span className="font-semibold text-slate-700">Price:</span> <span className="text-slate-900">{selectedFood.variants?.length ? `Starting from \u20B9${selectedFood.price}` : `\u20B9${selectedFood.price}`}</span></p>
                <p><span className="font-semibold text-slate-700">Category:</span> <span className="text-slate-900">{selectedFood.categoryName || "-"}</span></p>
                <p><span className="font-semibold text-slate-700">Food Type:</span> <span className="text-slate-900">{selectedFood.foodType || "-"}</span></p>
                <p><span className="font-semibold text-slate-700">Approval:</span> <span className="text-slate-900 capitalize">{selectedFood.approvalStatus || "-"}</span></p>
              </div>
              {selectedFood.variants?.length ? (
                <div className="rounded-lg border border-slate-200 bg-white p-4">
                  <p className="text-sm font-semibold text-slate-800 mb-2">Variants</p>
                  <div className="space-y-2">
                    {selectedFood.variants.map((variant) => (
                      <div key={variant.id || variant._id} className="flex items-center justify-between text-sm text-slate-700">
                        <span>{variant.name}</span>
                        <span className="font-semibold text-slate-900">{"\u20B9"}{variant.price}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {selectedFood.description && (
                <p className="text-sm text-slate-700 leading-relaxed">
                  <span className="font-semibold text-slate-800">Description:</span> {selectedFood.description}
                </p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={showFoodFormModal}
        onOpenChange={(open) => {
          setShowFoodFormModal(open)
          if (!open) {
            setEditingFood(null)
            setFoodForm(createFoodForm())
            setCategoryOptions([])
            setCategorySearch("")
            setCategoryPopoverOpen(false)
            setSelectedImageFile(null)
            setImagePreviewUrl("")
            setFoodImages([])
            setFoodVideo(null)
          }
        }}
      >
        <DialogContent
          className="max-w-2xl p-0 overflow-hidden"
          // A photo being cropped sits outside this popup; working in it is not "clicking outside".
          onInteractOutside={(e) => { if (cropQueue.length) e.preventDefault() }}
          onEscapeKeyDown={(e) => { if (cropQueue.length) e.preventDefault() }}
        >
          <DialogHeader className="px-6 py-4 border-b border-slate-200 bg-slate-50">
            <DialogTitle className="text-lg font-semibold text-slate-900">
              {foodFormMode === "edit" ? "Edit Food" : "Add Food"}
            </DialogTitle>
          </DialogHeader>
          <div className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Restaurant</label>
                {/* Locked while a menu is on screen. Adding a dish to the menu
                    you are looking at should not ask which menu it is, and
                    being able to change it here is how a dish ends up filed
                    under the wrong restaurant. Clear the filter to add
                    somewhere else. */}
                <select
                  value={foodForm.restaurantId}
                  onChange={(e) => {
                    const restaurantId = e.target.value
                    const pureVeg = restaurantOptions.some((r) => r.id === restaurantId && r.pureVeg)
                    setFoodForm((prev) => ({
                      ...prev,
                      restaurantId,
                      categoryId: "",
                      categoryName: "",
                      ...(pureVeg ? { foodType: "Veg" } : {}),
                    }))
                  }}
                  disabled={foodFormMode === "edit" || selectedRestaurant !== "all"}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white disabled:bg-slate-100"
                >
                  <option value="">Select restaurant</option>
                  {restaurantOptions.map((restaurant) => (
                    <option key={restaurant.id} value={restaurant.id}>
                      {restaurant.name}
                    </option>
                  ))}
                </select>
                {foodFormMode === "add" && selectedRestaurant !== "all" ? (
                  <p className="mt-1 text-xs text-slate-500">
                    Adding to the menu you have open.
                  </p>
                ) : null}
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Category</label>
                <Popover open={categoryPopoverOpen} onOpenChange={setCategoryPopoverOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white text-left flex items-center justify-between"
                    >
                      <span className={foodForm.categoryName ? "text-slate-900" : "text-slate-400"}>
                        {foodForm.categoryName || "Select category"}
                      </span>
                      <ChevronDown className="w-4 h-4 text-slate-500" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-2" align="start">
                    <input
                      type="text"
                      value={categorySearch}
                      onChange={(e) => setCategorySearch(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm bg-white mb-2"
                      placeholder="Search category..."
                      autoFocus
                    />
                    <div className="max-h-56 overflow-y-auto">
                      {categoryOptions
                        // Categories every restaurant can use, plus the
                        // chosen restaurant's own -- never another one's.
                        .filter((c) => !c.restaurantId || c.restaurantId === String(foodForm.restaurantId || ""))
                        // Pure veg: veg categories only. Otherwise the ones the chosen type fits.
                        .filter((c) => categoryFitsFoodType(c, selectedRestaurantIsPureVeg ? "Veg" : foodForm.foodType))
                        .filter((c) => {
                          const q = String(categorySearch || "").trim().toLowerCase()
                          if (!q) return true
                          return String(c.name || "").toLowerCase().includes(q)
                        })
                        .map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setFoodForm((prev) => ({ ...prev, categoryId: c.id, categoryName: c.name }))
                              setCategoryPopoverOpen(false)
                            }}
                            className={`w-full text-left px-3 py-2 rounded-md text-sm hover:bg-slate-100 ${
                              String(foodForm.categoryName || "") === String(c.name) ? "bg-slate-100 font-medium" : ""
                            }`}
                          >
                            {c.name}
                          </button>
                        ))}
                      {categoryOptions.length === 0 && (
                        <div className="px-3 py-2 text-sm text-slate-500">No categories found</div>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Food Name</label>
                <input
                  type="text"
                  value={foodForm.name}
                  onChange={(e) => setFoodForm((prev) => ({ ...prev, name: e.target.value }))}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Selling Price</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={foodForm.price}
                  onChange={(e) => setFoodForm((prev) => ({ ...prev, price: e.target.value }))}
                  disabled={(foodForm.variants || []).length > 0}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white disabled:bg-slate-100 disabled:text-slate-400"
                />
                {(foodForm.variants || []).length > 0 ? (
                  <p className="mt-1 text-xs text-slate-500">Variants are active, so customers will see the lowest variant price as the starting price.</p>
                ) : null}
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Unit Price</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={foodForm.otherPrice}
                  onChange={(e) => setFoodForm((prev) => ({ ...prev, otherPrice: e.target.value }))}
                  disabled={(foodForm.variants || []).length > 0}
                  placeholder="Optional"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white disabled:bg-slate-100 disabled:text-slate-400"
                />
                <p className="mt-1 text-xs text-slate-500">Shown with strikethrough when higher than selling price.</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Food Type</label>
                <select
                  value={foodForm.foodType}
                  onChange={(e) => {
                    const foodType = e.target.value
                    setFoodForm((prev) => {
                      // Drop a chosen category the new type cannot go in.
                      const current = categoryOptions.find((c) => c.id === String(prev.categoryId || ""))
                      const keep = !current || categoryFitsFoodType(current, foodType)
                      return { ...prev, foodType, ...(keep ? {} : { categoryId: "", categoryName: "" }) }
                    })
                  }}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white"
                >
                  <option value="" disabled>Choose Veg or Non-Veg</option>
                  <option value="Veg">Veg</option>
                  {/* Pure veg restaurant: Veg is the only type offered. */}
                  {selectedRestaurantIsPureVeg ? null : <option value="Non-Veg">Non-Veg</option>}
                  {/* The restaurant app has no Egg type; shown only for a dish that already is Egg. */}
                  {foodForm.foodType === "Egg" ? <option value="Egg" disabled={selectedRestaurantIsPureVeg}>Egg</option> : null}
                </select>
                {selectedRestaurantIsPureVeg ? (
                  <p className="mt-1 text-xs text-emerald-700">Pure veg restaurant: every dish is Veg (no egg).</p>
                ) : null}
              </div>
              <div className="md:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">Add-ons</label>
                <FoodAddonPicker
                  scope="admin"
                  foodId={foodFormMode === "edit" ? editingFood?._id || editingFood?.id : undefined}
                  restaurantId={foodForm.restaurantId}
                  value={foodAddonIds}
                  onChange={handleFoodAddonsChange}
                />
                <p className="mt-1 text-xs text-slate-500">Approved add-ons of this restaurant shown on this item.</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Upload Images</label>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={(e) => {
                    // Each picked image is cropped square (as menus show it) before it is added.
                    const files = Array.from(e.target.files || []).filter((f) => String(f.type || "").startsWith("image/"))
                    if (files.length) setCropQueue((q) => [...q, ...files])
                    // Reset so picking the same file again still fires onChange —
                    // otherwise removing an image and re-adding it does nothing.
                    e.target.value = ""
                  }}
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm"
                />
                <p className="mt-1 text-xs text-slate-500">
                  First image is the one shown in menus and search. Drag is not needed —
                  use “Make primary”.
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Timing</label>
                <div className="relative">
                  <select
                  value={foodForm.preparationTime}
                  onChange={(e) => setFoodForm((prev) => ({ ...prev, preparationTime: e.target.value }))}
                    className="w-full px-3 py-2.5 pr-10 border border-slate-300 rounded-lg text-sm bg-white appearance-none"
                  >
                    <option value="">Select timing</option>
                    <option value="10-20 mins">10-20 mins</option>
                    <option value="20-25 mins">20-25 mins</option>
                    <option value="25-35 mins">25-35 mins</option>
                    <option value="35-45 mins">35-45 mins</option>
                  </select>
                  <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 pointer-events-none" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Commission
                </label>
                <div className="flex gap-2">
                  <select
                    value={foodForm.commissionType}
                    onChange={(e) =>
                      setFoodForm((prev) => ({ ...prev, commissionType: e.target.value }))
                    }
                    className="w-32 px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white"
                  >
                    <option value="percentage">Percent</option>
                    <option value="amount">Amount</option>
                  </select>
                  <input
                    type="number"
                    min="0"
                    {...(foodForm.commissionType === "percentage" ? { max: 100 } : {})}
                    step="0.01"
                    value={foodForm.commissionValue}
                    onChange={(e) =>
                      setFoodForm((prev) => ({ ...prev, commissionValue: e.target.value }))
                    }
                    placeholder="Follows restaurant rate"
                    className="flex-1 px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
                  />
                </div>
                <p className="mt-1 text-xs text-slate-500">
                  {/* Blank and zero are different answers: zero is a real rate
                      meaning the platform takes nothing on this dish. */}
                  Leave blank to charge the restaurant&rsquo;s usual rate. Applies only
                  where the restaurant is billed per dish.
                </p>
              </div>
              {foodImages.length ? (
                <div className="md:col-span-2">
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    Images ({foodImages.length})
                  </label>
                  <div className="flex flex-wrap gap-3">
                    {foodImages.map((img, index) => (
                      <div
                        key={img.key}
                        className={`relative w-28 rounded-lg overflow-hidden border bg-slate-50 ${
                          index === 0 ? "border-emerald-500 border-2" : "border-slate-200"
                        }`}
                      >
                        <div className="w-28 h-28">
                          <img
                            src={img.previewUrl}
                            alt={`Food ${index + 1}`}
                            className="w-full h-full object-cover"
                          />
                        </div>
                        {index === 0 ? (
                          <span className="absolute top-1 left-1 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            Primary
                          </span>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => removeImageAt(index)}
                          title="Remove"
                          className="absolute top-1 right-1 rounded bg-black/60 p-1 text-white hover:bg-black/80"
                        >
                          <X className="w-3 h-3" />
                        </button>
                        {index !== 0 ? (
                          <button
                            type="button"
                            onClick={() => makePrimaryImage(index)}
                            className="w-full bg-slate-100 py-1 text-[11px] text-slate-700 hover:bg-slate-200"
                          >
                            Make primary
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="md:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1">Video (optional)</label>
                {foodVideo ? (
                  <div className="flex flex-wrap items-start gap-3">
                    <video
                      src={foodVideo.previewUrl || foodVideo.url}
                      controls
                      muted
                      playsInline
                      preload="metadata"
                      className="h-40 w-64 rounded-lg border border-slate-200 bg-black object-contain"
                    />
                    <div className="space-y-2 text-sm">
                      <button
                        type="button"
                        onClick={clearVideo}
                        className="rounded-lg border border-slate-300 px-3 py-1.5 text-slate-700 hover:bg-slate-50"
                      >
                        Remove video
                      </button>
                      {videoUploadPercent !== null ? (
                        <p className="text-xs text-slate-500">Uploading… {videoUploadPercent}%</p>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <input
                    type="file"
                    accept="video/mp4,video/webm"
                    onChange={(e) => {
                      pickVideo(e.target.files?.[0])
                      e.target.value = ""
                    }}
                    className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm"
                  />
                )}
                <p className="mt-1 text-xs text-slate-500">
                  One short clip of the dish, MP4 or WebM, up to {MAX_VIDEO_MB} MB. Shown with the images in the app.
                </p>
              </div>
              <div className="flex flex-col gap-1 pt-7">
                <label className="inline-flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={foodForm.isAvailable}
                    onChange={(e) => setFoodForm((prev) => ({ ...prev, isAvailable: e.target.checked }))}
                  />
                  In stock
                </label>
                <p className="text-xs text-slate-500">Off = shown as Out of stock</p>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Description</label>
              <textarea
                rows={4}
                value={foodForm.description}
                onChange={(e) => setFoodForm((prev) => ({ ...prev, description: e.target.value }))}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm bg-white resize-none"
              />
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">Variants</p>
                  <p className="text-xs text-slate-500">Optional. Add multiple names and prices such as Half, Full, Small, or Large.</p>
                </div>
                <button
                  type="button"
                  onClick={handleAddVariant}
                  className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-white px-3 py-1.5 text-xs font-semibold text-sky-700 hover:bg-sky-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add variant
                </button>
              </div>
              {(foodForm.variants || []).length ? (
                <div className="space-y-3">
                  {(foodForm.variants || []).map((variant, index) => (
                    <div key={variant.id} className="grid grid-cols-[1fr_auto] gap-3 rounded-lg border border-slate-200 bg-white p-3">
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-medium text-slate-600 mb-1">Variant name</label>
                          <input
                            type="text"
                            value={variant.name}
                            onChange={(e) => handleVariantChange(variant.id, "name", e.target.value)}
                            placeholder={index === 0 ? "Full" : "Half"}
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 mb-1">Variant price</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={variant.price}
                            onChange={(e) => handleVariantChange(variant.id, "price", e.target.value)}
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-600 mb-1">Other price</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={variant.otherPrice}
                            onChange={(e) => handleVariantChange(variant.id, "otherPrice", e.target.value)}
                            placeholder="Optional"
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white"
                          />
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveVariant(variant.id)}
                        className="self-start rounded-full p-2 text-slate-400 hover:bg-slate-100 hover:text-rose-500"
                        aria-label="Remove variant"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-500">No variants added. This food will use the single selling price.</p>
              )}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleFoodFormSubmit}
                disabled={submittingFood}
                className="px-4 py-2.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-60 inline-flex items-center gap-2"
              >
                {submittingFood ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                <span>{submittingFood ? "Saving..." : foodFormMode === "edit" ? "Update Food" : "Add Food"}</span>
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={isBulkUploadModalOpen} onOpenChange={(open) => {
        if (!isBulkUploading) setIsBulkUploadModalOpen(open)
      }}>
        <DialogContent className="max-w-xl p-0 overflow-hidden">
          <DialogHeader className="px-6 py-4 border-b border-slate-200 bg-slate-50">
            <DialogTitle className="text-lg font-semibold text-slate-900">Bulk Menu Upload</DialogTitle>
          </DialogHeader>
          <div className="p-6 space-y-6 max-h-[75vh] overflow-y-auto">
            {!bulkUploadResults ? (
              <>
                <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 flex items-start gap-4">
                  <div className="bg-blue-100 p-2 rounded-lg shrink-0">
                    <Download className="w-5 h-5 text-blue-600" />
                  </div>
                  <div className="flex-1">
                    <p className="text-sm font-semibold text-slate-900">Step 1: Download Template</p>
                    <p className="text-xs text-slate-600 mt-1">Use the Excel template to add menu items in bulk.</p>
                    <button
                      type="button"
                      onClick={handleDownloadBulkTemplate}
                      className="mt-3 px-3 py-2 rounded-lg bg-white border border-blue-200 text-blue-700 text-sm font-medium hover:bg-blue-100"
                    >
                      Download Template
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-900">Step 2: Select Restaurant</label>
                  <input
                    type="text"
                    placeholder="Search restaurant..."
                    value={bulkUploadRestaurantSearch}
                    onChange={(e) => setBulkUploadRestaurantSearch(e.target.value)}
                    className="w-full px-3 py-2.5 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"
                  />
                  <select
                    value={bulkUploadRestaurantId}
                    onChange={(e) => setBulkUploadRestaurantId(e.target.value)}
                    className="w-full px-3 py-2.5 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"
                  >
                    <option value="">Choose a restaurant</option>
                    {filteredBulkUploadRestaurants.map((restaurant) => (
                      <option key={restaurant.id} value={restaurant.id}>
                        {restaurant.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-slate-900">Step 3: Upload Excel File</label>
                  <label
                    className={`flex flex-col items-center justify-center w-full h-36 border-2 border-dashed rounded-xl cursor-pointer transition-colors ${
                      bulkUploadFile ? "border-emerald-400 bg-emerald-50" : "border-slate-300 hover:border-emerald-400 hover:bg-emerald-50/30"
                    }`}
                  >
                    <FileUp className={`w-8 h-8 mb-2 ${bulkUploadFile ? "text-emerald-500" : "text-slate-400"}`} />
                    <span className="text-sm text-slate-600 px-4 text-center">
                      {bulkUploadFile ? bulkUploadFile.name : "Click to select Excel file (.xlsx)"}
                    </span>
                    <input type="file" accept=".xlsx,.xls" onChange={onBulkFileChange} className="hidden" />
                  </label>
                </div>

                <div className="flex justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setIsBulkUploadModalOpen(false)}
                    disabled={isBulkUploading}
                    className="px-4 py-2.5 rounded-lg border border-slate-300 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleBulkUpload}
                    disabled={!bulkUploadRestaurantId || !bulkUploadFile || isBulkUploading}
                    className="px-4 py-2.5 rounded-lg bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 disabled:opacity-60 inline-flex items-center gap-2"
                  >
                    {isBulkUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                    <span>{isBulkUploading ? "Uploading..." : "Start Bulk Upload"}</span>
                  </button>
                </div>
              </>
            ) : (
              <div className="space-y-5">
                <div className="grid grid-cols-2 gap-4">
                  <div className="rounded-xl bg-emerald-50 border border-emerald-100 p-4 text-center">
                    <div className="text-2xl font-bold text-emerald-700">{bulkUploadResults.success || 0}</div>
                    <div className="text-sm text-emerald-600">Successful</div>
                  </div>
                  <div className="rounded-xl bg-rose-50 border border-rose-100 p-4 text-center">
                    <div className="text-2xl font-bold text-rose-700">{bulkUploadResults.failed || 0}</div>
                    <div className="text-sm text-rose-600">Failed</div>
                  </div>
                </div>

                {bulkUploadResults.errors?.length > 0 && (
                  <div className="rounded-xl border border-slate-200 overflow-hidden">
                    <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 text-sm font-semibold text-slate-700">
                      Errors
                    </div>
                    <div className="max-h-48 overflow-y-auto divide-y divide-slate-100">
                      {bulkUploadResults.errors.map((err, idx) => (
                        <div key={`${err.row}-${idx}`} className="px-4 py-2 text-sm text-slate-700">
                          <span className="font-medium">Row {err.row}:</span> {err.item ? `${err.item} - ` : ""}{err.error}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setIsBulkUploadModalOpen(false)
                      setBulkUploadFile(null)
                      setBulkUploadResults(null)
                    }}
                    className="px-4 py-2.5 rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800"
                  >
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
