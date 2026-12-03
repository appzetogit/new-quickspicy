import { useState, useRef, useEffect } from "react"
import { useNavigate, useParams, useLocation } from "react-router-dom"
import useRestaurantBackNavigation from "@food/hooks/useRestaurantBackNavigation"
import { motion, AnimatePresence } from "framer-motion"
import {
  ArrowLeft,
  Trash2,
  Check,
  ChevronDown,
  Edit as EditIcon,
  Plus,
  X,
  Camera,
  ThumbsUp,
  ChevronLeft,
  ChevronRight,
  Loader2
} from "lucide-react"
import { Switch } from "@food/components/ui/switch"
// Removed getAllFoods and saveFood - now using menu API
import api from "@food/api"
import { restaurantAPI, uploadAPI } from "@food/api"
import { toast } from "sonner"
import { ImageSourcePicker } from "@food/components/ImageSourcePicker"
import { isFlutterBridgeAvailable } from "@food/utils/imageUploadUtils"
import { getFoodVariants } from "@food/utils/foodVariants"
import { normalizeFoodType } from "@food/utils/foodType"
import FoodAddonPicker, { saveFoodAddons } from "@food/components/shared/FoodAddonPicker"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}



const getUploadErrorMessage = (error, fileName = "image") => {
  const message =
    error?.response?.data?.message ||
    error?.response?.data?.error ||
    error?.message ||
    "Please try again."
  return `Failed to upload ${fileName}: ${message}`
}

const createVariantDraft = (variant = {}) => ({
  localId: String(variant?.id || variant?._id || `variant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
  persistedId: String(variant?.id || variant?._id || ""),
  name: String(variant?.name || ""),
  price: variant?.price != null ? String(variant.price) : "",
  otherPrice: variant?.otherPrice != null ? String(variant.otherPrice) : "",
})

export default function ItemDetailsPage() {
  const navigate = useNavigate()
  const goBack = useRestaurantBackNavigation()
  const { id } = useParams()
  const location = useLocation()
  const isNewItem = id === "new"
  const groupId = location.state?.groupId
  const defaultCategory = location.state?.category || "Select category"
  const defaultCategoryId = location.state?.categoryId || ""
  const fileInputRef = useRef(null)

  // Initialize state with empty values - will be populated from API
  const [itemData, setItemData] = useState(null) // Store the full item data for saving
  const [itemName, setItemName] = useState("")
  const [category, setCategory] = useState(defaultCategory)
  const [selectedCategoryId, setSelectedCategoryId] = useState(defaultCategoryId)
  const [subCategory, setSubCategory] = useState("")
  const [servesInfo, setServesInfo] = useState("")
  const [itemSizeQuantity, setItemSizeQuantity] = useState("")
  const [itemSizeUnit, setItemSizeUnit] = useState("piece")
  const [itemDescription, setItemDescription] = useState("")
  const [foodType, setFoodType] = useState("Non-Veg")
  // Add-ons picked for this item; saved (PUT /foods/:id/addons) only if changed.
  const [addonIds, setAddonIds] = useState([])
  const [addonsTouched, setAddonsTouched] = useState(false)
  const handleAddonsChange = (ids, meta = {}) => {
    setAddonIds(Array.isArray(ids) ? ids : [])
    if (!meta.initial) setAddonsTouched(true)
  }
  const [basePrice, setBasePrice] = useState("")
  const [otherPrice, setOtherPrice] = useState("")
  const [variants, setVariants] = useState([])
  const [preparationTime, setPreparationTime] = useState("")
  const [gst, setGst] = useState("5.0")
  const [isRecommended, setIsRecommended] = useState(false)
  const [isInStock, setIsInStock] = useState(true)
  const [weightPerServing, setWeightPerServing] = useState("")
  const [calorieCount, setCalorieCount] = useState("")
  const [proteinCount, setProteinCount] = useState("")
  const [carbohydrates, setCarbohydrates] = useState("")
  const [fatCount, setFatCount] = useState("")
  const [fibreCount, setFibreCount] = useState("")
  const [allergens, setAllergens] = useState("")
  const [showMoreNutrition, setShowMoreNutrition] = useState(false)
  const [selectedTags, setSelectedTags] = useState([])
  const [images, setImages] = useState([])
  const [imageFiles, setImageFiles] = useState(new Map()) // Track File objects by preview URL
  const [uploadingImages, setUploadingImages] = useState(false)
  // The dish video: {url} when saved, {file, previewUrl} when newly picked.
  const [itemVideo, setItemVideo] = useState(null)
  const videoInputRef = useRef(null)
  const [isPhotoPickerOpen, setIsPhotoPickerOpen] = useState(false)
  const [currentImageIndex, setCurrentImageIndex] = useState(0)
  const [touchStart, setTouchStart] = useState(null)
  const [touchEnd, setTouchEnd] = useState(null)
  const [direction, setDirection] = useState(0)
  const carouselRef = useRef(null)
  const [isCategoryPopupOpen, setIsCategoryPopupOpen] = useState(false)
  const [isServesPopupOpen, setIsServesPopupOpen] = useState(false)
  const [isItemSizePopupOpen, setIsItemSizePopupOpen] = useState(false)
  const [isGstPopupOpen, setIsGstPopupOpen] = useState(false)
  const [isTagsPopupOpen, setIsTagsPopupOpen] = useState(false)
  const [categories, setCategories] = useState([])
  const [loadingCategories, setLoadingCategories] = useState(true)
  const [loadingItem, setLoadingItem] = useState(false)
  const [keyboardInset, setKeyboardInset] = useState(0)
  const [isPureVegRestaurant, setIsPureVegRestaurant] = useState(false)

  const maxNameLength = 70
  const maxDescriptionLength = 1000
  const descriptionLength = itemDescription.length
  const minDescriptionLength = 5
  const nameLength = itemName.length
  const currentApprovalStatus = String(itemData?.approvalStatus || "").toLowerCase()
  const currentRejectionReason = String(itemData?.rejectionReason || "").trim()

  const populateFormFromItem = (item = {}) => {
    setItemData(item)

    setItemName(item.name || "")
    setCategory(item.category || item.categoryName || defaultCategory)
    setSelectedCategoryId(item.categoryId || "")
    setSubCategory(item.subCategory || item.category || item.categoryName || "Starters")
    setServesInfo(item.servesInfo || "")
    setItemSizeQuantity(item.itemSizeQuantity || "")
    setItemSizeUnit(item.itemSizeUnit || "piece")
    setItemDescription(item.description || "")
    // Veg | Egg | Non-Veg (the API may send NonVeg).
    setFoodType(normalizeFoodType(item.foodType))
    const itemVariants = getFoodVariants(item)
    setVariants(itemVariants.map(createVariantDraft))
    setBasePrice(itemVariants.length === 0 ? item.price?.toString() || "" : "")
    setOtherPrice(itemVariants.length === 0 ? item.otherPrice?.toString() || "" : "")
    setPreparationTime(item.preparationTime || "")
    setGst(item.gst?.toString() || "5.0")
    setIsRecommended(item.isRecommended || false)
    setIsInStock(item.isAvailable !== false)
    setSelectedTags(item.tags || [])

    const existingImages = Array.isArray(item.images) && item.images.length > 0
      ? item.images.filter(Boolean)
      : (item.image ? [item.image] : [])
    setImages(existingImages)
    setItemVideo(item.videoUrl ? { url: String(item.videoUrl) } : null)

    setWeightPerServing("")
    setCalorieCount("")
    setProteinCount("")
    setCarbohydrates("")
    setFatCount("")
    setFibreCount("")
    setAllergens("")

    if (item.nutrition && Array.isArray(item.nutrition)) {
      item.nutrition.forEach(nut => {
        if (typeof nut === 'string') {
          if (nut.includes('Weight per serving')) {
            const match = nut.match(/(\d+)\s*grams?/i)
            if (match) setWeightPerServing(match[1])
          } else if (nut.includes('Calorie count')) {
            const match = nut.match(/(\d+)\s*Kcal/i)
            if (match) setCalorieCount(match[1])
          } else if (nut.includes('Protein count')) {
            const match = nut.match(/(\d+)\s*mg/i)
            if (match) setProteinCount(match[1])
          } else if (nut.includes('Carbohydrates')) {
            const match = nut.match(/(\d+)\s*mg/i)
            if (match) setCarbohydrates(match[1])
          } else if (nut.includes('Fat count')) {
            const match = nut.match(/(\d+)\s*mg/i)
            if (match) setFatCount(match[1])
          } else if (nut.includes('Fibre count')) {
            const match = nut.match(/(\d+)\s*mg/i)
            if (match) setFibreCount(match[1])
          }
        }
      })
    }

    if (item.allergies && Array.isArray(item.allergies) && item.allergies.length > 0) {
      setAllergens(item.allergies.join(", "))
    }
  }

  // Fetch item data from menu API when editing
  useEffect(() => {
    const fetchItemData = async () => {
      if (location.state?.item) {
        populateFormFromItem(location.state.item)
      }

      if (!isNewItem && id) {
        try {
          setLoadingItem(true)
          const menuResponse = await restaurantAPI.getMenu()
          const menu = menuResponse.data?.data?.menu
          const sections = menu?.sections || []

          // Find the item across all sections
          let foundItem = null
          const searchId = String(id).trim()
          for (const section of sections) {
            // Check items in section
            const item = section.items?.find(i => {
              const itemId = String(i.id || i._id || '').trim()
              return itemId === searchId || itemId === id
            })
            if (item) {
              foundItem = item
              break
            }
            // Check items in subsections
            if (section.subsections) {
              for (const subsection of section.subsections) {
                const subItem = subsection.items?.find(i => {
                  const itemId = String(i.id || i._id || '').trim()
                  return itemId === searchId || itemId === id
                })
                if (subItem) {
                  foundItem = subItem
                  break
                }
              }
              if (foundItem) break
            }
          }

          if (foundItem) {
            populateFormFromItem(foundItem)
          } else {
            toast.error("Item not found")
          }
        } catch (error) {
          debugError('Error fetching item data:', error)
          toast.error("Failed to load item data")
        } finally {
          setLoadingItem(false)
        }
      }
    }

    fetchItemData()
  }, [id, isNewItem, location.state, defaultCategory])

  // Fetch categories from restaurant-specific API
  useEffect(() => {
    const fetchCategories = async () => {
      try {
        setLoadingCategories(true)
        try {
          const restaurantRes = await restaurantAPI.getCurrentRestaurant()
          const restaurant = restaurantRes?.data?.data?.restaurant || restaurantRes?.data?.restaurant
          setIsPureVegRestaurant(restaurant?.pureVegRestaurant === true)
        } catch {
          setIsPureVegRestaurant(false)
        }
        const response = await restaurantAPI.getCategories()
        if (response.data.success && response.data.data.categories) {
          // Format categories for the UI - flat list, no subcategories
          const formattedCategories = response.data.data.categories.map(cat => ({
            id: cat._id || cat.id,
            name: cat.name,
            foodTypeScope: cat.foodTypeScope || "Both",
          }))

          debugLog('Formatted restaurant categories:', formattedCategories)
          setCategories(formattedCategories)
          if (!selectedCategoryId && formattedCategories.length > 0) {
            const preferredName = String(category || defaultCategory || "").trim()
            const matchedByName = formattedCategories.find((cat) => cat.name === preferredName)
            const nextCategory = matchedByName || (isNewItem ? formattedCategories[0] : null)
            if (nextCategory) {
              setSelectedCategoryId(nextCategory.id)
              setCategory(nextCategory.name)
            }
          }
        } else {
          // If no categories exist, show empty array (user can add categories)
          setCategories([])
        }
      } catch (error) {
        debugError('Error fetching restaurant categories:', error)
        // Show empty array on error - user can add categories
        setCategories([])
      } finally {
        setLoadingCategories(false)
      }
    }

    fetchCategories()
  }, [category, defaultCategory, defaultCategoryId, isNewItem, selectedCategoryId])

  useEffect(() => {
    if (isPureVegRestaurant && foodType !== "Veg") {
      setFoodType("Veg")
    }
  }, [isPureVegRestaurant, foodType])

  // Keep focused form fields visible above mobile keyboard
  useEffect(() => {
    const ensureFieldVisible = (target) => {
      if (!target) return
      const isFormField = target.matches?.('input, textarea, select, [contenteditable="true"]')
      if (!isFormField) return

      window.setTimeout(() => {
        target.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" })
      }, 120)
    }

    const handleFocusIn = (event) => {
      ensureFieldVisible(event.target)
    }

    document.addEventListener("focusin", handleFocusIn, true)
    return () => {
      document.removeEventListener("focusin", handleFocusIn, true)
    }
  }, [])

  // Track virtual keyboard height and push footer above keyboard
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return

    const updateKeyboardInset = () => {
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      setKeyboardInset(inset > 60 ? inset : 0)
    }

    viewport.addEventListener("resize", updateKeyboardInset)
    viewport.addEventListener("scroll", updateKeyboardInset)
    updateKeyboardInset()

    return () => {
      viewport.removeEventListener("resize", updateKeyboardInset)
      viewport.removeEventListener("scroll", updateKeyboardInset)
    }
  }, [])

  // Serves info options
  const servesOptions = [
    "Serves eg. 1-2 people",
    "Serves eg. 2-3 people",
    "Serves eg. 3-4 people",
    "Serves eg. 4-5 people",
    "Serves eg. 5-6 people",
  ]

  // Item size unit options
  const itemSizeUnits = [
    "slices",
    "kg",
    "litre",
    "ml",
    "serves",
    "cms",
    "piece"
  ]

  // Item tags organized by categories
  const itemTagsCategories = [
    {
      category: "Speciality",
      tags: ["Freshly Frosted", "Pre Frosted", "Chef's Special"]
    },
    {
      category: "Spice Level",
      tags: ["Medium Spicy", "Very Spicy"]
    },
    {
      category: "Miscellaneous",
      tags: ["Gluten Free", "Sugar Free", "Jain"]
    },
    {
      category: "Dietary Restrictions",
      tags: ["Vegan"]
    }
  ]

  const MAX_ITEM_IMAGES = 6

  /// Appends to the gallery instead of replacing it.
  ///
  /// This used to keep only the newest file — the carousel, the index state and
  /// the delete-by-index handler were all already written for a list, so the
  /// single-image behaviour was the only thing standing in the way of galleries
  /// here. The first image stays the primary one.
  const handleImageAdd = (files) => {
    const incoming = (Array.isArray(files) ? files : [files]).filter(Boolean)
    if (incoming.length === 0) return

    const room = MAX_ITEM_IMAGES - images.length
    if (room <= 0) {
      toast.error(`You can add up to ${MAX_ITEM_IMAGES} images per item`)
      return
    }
    // Told, not silently truncated: dropping the extras without a word looks
    // like the picker failed.
    if (incoming.length > room) {
      toast.error(`Only ${room} more image${room === 1 ? "" : "s"} can be added`)
    }

    const accepted = incoming.slice(0, room)
    const newImageFilesMap = new Map(imageFiles)
    const previews = accepted.map((file) => {
      const previewUrl = URL.createObjectURL(file)
      newImageFilesMap.set(previewUrl, file)
      return previewUrl
    })

    setImages([...images, ...previews])
    setImageFiles(newImageFilesMap)
    // Jump to the first newly added image so the admin sees what they picked.
    setCurrentImageIndex(images.length)

    if (fileInputRef.current) {
      fileInputRef.current.value = ""
    }
  }

  /// Promotes an image to primary — the one used in menus, search and sharing.
  const handleMakePrimary = (index) => {
    if (index <= 0 || index >= images.length) return
    const next = [...images]
    const [picked] = next.splice(index, 1)
    setImages([picked, ...next])
    setCurrentImageIndex(0)
  }

  const handleCameraClick = () => {
    if (isFlutterBridgeAvailable()) {
      setIsPhotoPickerOpen(true)
    } else {
      fileInputRef.current?.click()
    }
  }

  const handleImageDelete = (index) => {
    if (index < 0 || index >= images.length) return

    // Confirm deletion
    if (!window.confirm('Are you sure you want to delete this image?')) {
      return
    }

    const imageToDelete = images[index]
    const newImages = images.filter((_, i) => i !== index)
    const newImageFilesMap = new Map(imageFiles)

    // Remove the file mapping and revoke the blob URL if it's a preview (new upload)
    if (imageToDelete && imageToDelete.startsWith('blob:')) {
      newImageFilesMap.delete(imageToDelete)
      URL.revokeObjectURL(imageToDelete)
      debugLog('Deleted preview image (blob URL):', imageToDelete)
    } else if (imageToDelete && (imageToDelete.startsWith('http://') || imageToDelete.startsWith('https://'))) {
      // For already uploaded images, we need to remove from imageFiles map if it exists
      // Find and remove the file entry if it exists
      for (const [previewUrl, file] of newImageFilesMap.entries()) {
        // This shouldn't happen for HTTP URLs, but just in case
        if (previewUrl === imageToDelete) {
          newImageFilesMap.delete(previewUrl)
          URL.revokeObjectURL(previewUrl)
        }
      }
      debugLog('Deleted uploaded image (HTTP URL):', imageToDelete)
    }

    setImages(newImages)
    setImageFiles(newImageFilesMap)

    // Adjust current image index after deletion
    if (newImages.length === 0) {
      setCurrentImageIndex(0)
    } else if (currentImageIndex >= newImages.length) {
      setCurrentImageIndex(newImages.length - 1)
    } else if (currentImageIndex > index) {
      // If we deleted an image before the current one, no need to change index
      // If we deleted the current one or after, index stays the same (shows next image)
    }

    toast.success('Image deleted successfully')
    debugLog(`Image deleted. Remaining images: ${newImages.length}`)
  }

  // Swipe handlers
  const minSwipeDistance = 50

  const onTouchStart = (e) => {
    setTouchEnd(null)
    setTouchStart(e.targetTouches[0].clientX)
  }

  const onTouchMove = (e) => {
    setTouchEnd(e.targetTouches[0].clientX)
  }

  const onTouchEnd = () => {
    if (!touchStart || !touchEnd) return

    const distance = touchStart - touchEnd
    const isLeftSwipe = distance > minSwipeDistance
    const isRightSwipe = distance < -minSwipeDistance

    if (isLeftSwipe && images.length > 0) {
      setDirection(1)
      setCurrentImageIndex((prev) => (prev + 1) % images.length)
    }
    if (isRightSwipe && images.length > 0) {
      setDirection(-1)
      setCurrentImageIndex((prev) => (prev - 1 + images.length) % images.length)
    }
  }

  const goToNext = () => {
    setDirection(1)
    setCurrentImageIndex((prev) => (prev + 1) % images.length)
  }

  const goToPrevious = () => {
    setDirection(-1)
    setCurrentImageIndex((prev) => (prev - 1 + images.length) % images.length)
  }

  const handleCategorySelect = (catId, subCat) => {
    const selectedCategory = categories.find(c => c.id === catId)
    setSelectedCategoryId(selectedCategory?.id || "")
    setCategory(selectedCategory?.name || "")
    setSubCategory(subCat)
    setIsCategoryPopupOpen(false)
  }

  const handleServesSelect = (option) => {
    setServesInfo(option)
    setIsServesPopupOpen(false)
  }

  const handleItemSizeUnitSelect = (unit) => {
    setItemSizeUnit(unit)
    setIsItemSizePopupOpen(false)
  }

  const handleGstSelect = (gstValue) => {
    setGst(gstValue)
    setIsGstPopupOpen(false)
  }

  const handleTagToggle = (tag) => {
    setSelectedTags(prev =>
      prev.includes(tag)
        ? prev.filter(t => t !== tag)
        : [...prev, tag]
    )
  }

  const handleSave = async () => {
    if (!itemName.trim()) {
      toast.error("Please enter an item name")
      return
    }
    if (isNewItem && images.length === 0) {
      toast.error("Please add at least one image")
      return
    }

    try {
      setUploadingImages(true)

      // Upload new images to Cloudinary
      const uploadedImageUrls = []

      // Separate existing URLs (already uploaded) from new files (blob URLs)
      const existingImageUrls = images.filter(img =>
        typeof img === 'string' &&
        (img.startsWith('http://') || img.startsWith('https://')) &&
        !img.startsWith('blob:')
      )

      debugLog('Images state:', images)
      debugLog('Existing image URLs (already uploaded):', existingImageUrls)
      debugLog('Image files map:', imageFiles)

      // Upload the newly picked files still in the gallery, remembering which
      // preview each one replaces so the saved order is the order shown.
      const pendingUploads = Array.from(imageFiles.entries()).filter(([preview]) => images.includes(preview))
      const uploadedByPreview = new Map()
      debugLog('Files to upload:', pendingUploads.length)

      if (pendingUploads.length > 0) {
        toast.info(`Uploading ${pendingUploads.length} image(s)...`)
        for (let i = 0; i < pendingUploads.length; i++) {
          const [previewUrl, file] = pendingUploads[i]
          const filesToUpload = pendingUploads
          try {
            debugLog(`Uploading image ${i + 1}/${filesToUpload.length}:`, file.name)
            let uploadResponse
            try {
              uploadResponse = await uploadAPI.uploadMedia(file, {
                folder: 'quickspicy/restaurant/menu-items'
              })
            } catch (folderUploadError) {
              // Fallback: retry without folder in case provider/account rejects custom folder.
              debugWarn(`Retrying upload without folder for ${file.name}:`, folderUploadError)
              uploadResponse = await uploadAPI.uploadMedia(file)
            }
            const imageUrl = uploadResponse?.data?.data?.url || uploadResponse?.data?.url
            if (imageUrl) {
              uploadedImageUrls.push(imageUrl)
              uploadedByPreview.set(previewUrl, imageUrl)
              debugLog(`Successfully uploaded image ${i + 1}:`, imageUrl)
            } else {
              debugError('Upload response:', uploadResponse)
              throw new Error("Failed to get uploaded image URL")
            }
          } catch (uploadError) {
            debugError(`Error uploading image ${i + 1} (${file.name}):`, uploadError)
            toast.error(getUploadErrorMessage(uploadError, file.name))
            setUploadingImages(false)
            return
          }
        }
      }

      // The whole gallery, in the order shown (primary first). This used to be
      // cut to one image with .slice(0, 1), so a restaurant could add six
      // photos and only the first was ever saved.
      const allImageUrls = images
        .map((img) => (typeof img === 'string' && img.startsWith('blob:') ? uploadedByPreview.get(img) : img))
        .filter((url, index, self) =>
          typeof url === 'string' &&
          /^https?:\/\//.test(url) &&
          self.indexOf(url) === index
        )
        .slice(0, MAX_ITEM_IMAGES)

      // The dish video: upload a newly picked file, keep a saved one, or clear it.
      let videoUrl = ""
      if (itemVideo?.file) {
        try {
          toast.info("Uploading video...")
          videoUrl = await uploadAPI.uploadVideo(itemVideo.file, { folder: 'quickspicy/restaurant/menu-videos' })
        } catch (videoError) {
          toast.error(videoError?.response?.data?.message || "The video could not be uploaded. Please try again.")
          setUploadingImages(false)
          return
        }
      } else if (itemVideo?.url) {
        videoUrl = itemVideo.url
      }

      if (isNewItem && allImageUrls.length === 0) {
        toast.error("Please add at least one image")
        setUploadingImages(false)
        return
      }

      // Debug: Log image URLs
      debugLog('=== IMAGE UPLOAD SUMMARY ===')
      debugLog('Existing image URLs:', existingImageUrls.length, existingImageUrls)
      debugLog('Newly uploaded URLs:', uploadedImageUrls.length, uploadedImageUrls)
      debugLog('Total image URLs to save:', allImageUrls.length, allImageUrls)
      debugLog('==========================')

      // Resolve categoryId from fetched categories (so FoodItem stores categoryId efficiently).
      const matchedCategory = Array.isArray(categories)
        ? categories.find((c) => String(c?.id || "") === String(selectedCategoryId || ""))
        : null
      const categoryId = matchedCategory?.id || matchedCategory?._id || null
      const categoryName = matchedCategory?.name || category || ""

      if (!categoryId) {
        toast.error("Please select an approved category first")
        setIsCategoryPopupOpen(true)
        setUploadingImages(false)
        return
      }

      if (
        matchedCategory?.foodTypeScope &&
        matchedCategory.foodTypeScope !== "Both" &&
        // Egg counts as non-veg for a category's diet scope.
        matchedCategory.foodTypeScope !== (foodType === "Veg" ? "Veg" : "Non-Veg")
      ) {
        toast.error(`This ${matchedCategory.foodTypeScope} category cannot accept ${foodType} food`)
        setUploadingImages(false)
        return
      }

      const normalizedVariants = variants
        .map((variant) => ({
          persistedId: String(variant.persistedId || "").trim(),
          name: String(variant.name || "").trim(),
          price: Number(variant.price),
          otherPrice: Number(variant.otherPrice) || 0,
        }))
        .filter((variant) => variant.name || variant.persistedId || variant.price)

      if (normalizedVariants.some((variant) => !variant.name)) {
        toast.error("Each variant must have a name")
        setUploadingImages(false)
        return
      }

      if (normalizedVariants.some((variant) => !Number.isFinite(variant.price) || variant.price <= 0)) {
        toast.error("Each variant price must be greater than 0")
        setUploadingImages(false)
        return
      }

      const hasVariants = normalizedVariants.length > 0
      const parsedBasePrice = Number(basePrice)
      if (!hasVariants && (!Number.isFinite(parsedBasePrice) || parsedBasePrice < 0)) {
        toast.error("Please enter a valid selling price")
        setUploadingImages(false)
        return
      }

      const parsedOtherPrice = Number(otherPrice) || 0
      if (
        !hasVariants &&
        Number.isFinite(parsedOtherPrice) &&
        parsedOtherPrice > 0 &&
        parsedOtherPrice <= parsedBasePrice
      ) {
        toast.error("Unit price should be greater than your selling price")
        setUploadingImages(false)
        return
      }

      const variantPayload = normalizedVariants.map((variant) => ({
        ...(variant.persistedId ? { _id: variant.persistedId } : {}),
        name: variant.name,
        price: variant.price,
        otherPrice: variant.otherPrice > 0 ? variant.otherPrice : 0,
      }))

      // Create/update FoodItem in DB (single call per explicit Save; no autosave spam)
      let itemId
      if (isNewItem) {
        const createRes = await restaurantAPI.createFood({
          name: itemName.trim(),
          description: itemDescription.trim(),
          price: hasVariants ? undefined : parsedBasePrice,
          otherPrice: hasVariants ? 0 : parsedOtherPrice,
          variants: variantPayload,
          image: allImageUrls.length > 0 ? allImageUrls[0] : "",
          // The full gallery, primary first. `image` stays as [0] so callers
          // that only read a single image are unaffected.
          images: allImageUrls,
          videoUrl,
          foodType: foodType,
          isAvailable: isInStock,
          preparationTime: preparationTime || "",
          categoryId: categoryId || undefined,
          categoryName,
          isRecommended,
        })
        const created = createRes?.data?.data?.food || createRes?.data?.food
        itemId = String(created?._id || created?.id || "")
        if (!itemId) {
          throw new Error("Failed to create item in database")
        }
      } else {
        itemId = String(itemData?.id || id || "")
        if (!itemId) {
          throw new Error("Invalid item id")
        }
        await restaurantAPI.updateFood(itemId, {
          name: itemName.trim(),
          description: itemDescription.trim(),
          price: hasVariants ? undefined : parsedBasePrice,
          otherPrice: hasVariants ? 0 : parsedOtherPrice,
          variants: variantPayload,
          image: allImageUrls.length > 0 ? allImageUrls[0] : "",
          // The full gallery, primary first. `image` stays as [0] so callers
          // that only read a single image are unaffected.
          images: allImageUrls,
          videoUrl,
          foodType: foodType,
          isAvailable: isInStock,
          preparationTime: preparationTime || "",
          categoryId: categoryId || undefined,
          categoryName,
          isRecommended,
        })
      }


      // Add-ons live on the add-ons (FoodAddon.foodIds); saved once the item
      // exists. A failure here leaves the item saved.
      if (addonsTouched && itemId) {
        try {
          await saveFoodAddons("restaurant", itemId, addonIds)
        } catch (addonError) {
          toast.error(addonError?.response?.data?.message || "Item saved, but the add-ons could not be saved")
        }
      }

      const imageCount = allImageUrls.length
      toast.success(
        isNewItem
          ? `Item created successfully with ${imageCount} image(s)`
          : `Item updated and sent for approval again with ${imageCount} image(s)`
      )
      await new Promise((resolve) => setTimeout(resolve, 200))
      leaveItemForm("/food/restaurant/inventory")
      window.dispatchEvent(new CustomEvent('foodsChanged'))
    } catch (error) {
      debugError('Error saving menu:', error)
      if (error.code === 'ERR_NETWORK') {
        toast.error('Network error. Please check if backend server is running and try again.')
      } else {
        toast.error(error.response?.data?.message || error.message || "Failed to save item. Please try again.")
      }
    } finally {
      setUploadingImages(false)
    }
  }

  const handleVariantChange = (localId, field, value) => {
    setVariants((prev) =>
      prev.map((variant) =>
        variant.localId === localId ? { ...variant, [field]: value } : variant,
      ),
    )
  }

  const handleAddVariant = () => {
    setVariants((prev) => [...prev, createVariantDraft()])
  }

  const handleRemoveVariant = (localId) => {
    setVariants((prev) => prev.filter((variant) => variant.localId !== localId))
  }

  const handleDelete = () => {
    // Delete logic here
    debugLog("Deleting item:", id)
    goBack()
  }

  // QA #26: leaving the item form asks first, then goes to the restaurant home.
  // The phone/WebView back button only fires popstate, so an extra history
  // entry with the same URL is pushed: pressing back pops it and opens the
  // confirm instead of leaving. window.confirm is not used because Flutter
  // WebViews often drop JS dialogs.
  const [showExitConfirm, setShowExitConfirm] = useState(false)
  const backGuardActiveRef = useRef(false)

  useEffect(() => {
    if (typeof window === "undefined") return undefined
    const pushGuard = () => {
      window.history.pushState({ ...(window.history.state || {}), __itemFormGuard: true }, "", window.location.href)
      backGuardActiveRef.current = true
    }
    // StrictMode mounts twice; the entry may already be ours.
    if (window.history.state?.__itemFormGuard) backGuardActiveRef.current = true
    else pushGuard()

    const onPopState = () => {
      if (!backGuardActiveRef.current) return
      backGuardActiveRef.current = false
      setShowExitConfirm(true)
    }
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [])

  // Drops the guard entry (if still there) before moving on, so the item form
  // is not left behind in history.
  const leaveItemForm = (path) => {
    setShowExitConfirm(false)
    if (backGuardActiveRef.current) {
      backGuardActiveRef.current = false
      const afterPop = () => {
        window.removeEventListener("popstate", afterPop)
        navigate(path, { replace: true })
      }
      window.addEventListener("popstate", afterPop)
      window.history.back()
      return
    }
    navigate(path, { replace: true })
  }

  const stayOnItemForm = () => {
    setShowExitConfirm(false)
    if (!backGuardActiveRef.current && typeof window !== "undefined") {
      window.history.pushState({ ...(window.history.state || {}), __itemFormGuard: true }, "", window.location.href)
      backGuardActiveRef.current = true
    }
  }

  return (
    <div className="h-screen bg-white flex flex-col overflow-hidden md:h-full md:bg-slate-50">
      <style>{`
        [data-slot="switch"][data-state="checked"] {
          background-color: #16a34a !important;
        }
        [data-slot="switch-thumb"][data-state="checked"] {
          background-color: #ffffff !important;
        }
      `}</style>
      {/* Header */}
      <div className="sticky top-0 z-40 bg-white border-b border-gray-200 flex-shrink-0 md:border-slate-200">
        <div className="px-4 py-3 flex items-center gap-3 md:max-w-6xl md:mx-auto md:px-6 md:py-4">
          <button
            onClick={() => setShowExitConfirm(true)}
            className="p-1 rounded-full hover:bg-gray-100"
            aria-label="Go back"
          >
            <ArrowLeft className="w-5 h-5 text-gray-700" />
          </button>
          <div>
            <h1 className="text-xl font-bold text-gray-900 md:text-2xl">
              {isNewItem ? "Add menu item" : "Edit menu item"}
            </h1>
            <p className="hidden md:block text-sm text-slate-500 mt-0.5">
              Photos, pricing, and availability in one place
            </p>
          </div>
        </div>
      </div>


      {/* Content */}
      <div className="flex-1 overflow-y-auto md:py-6 md:min-h-0" style={{ paddingBottom: `${96 + keyboardInset}px` }}>
        <div className="md:max-w-6xl md:mx-auto md:px-6 md:grid md:grid-cols-[minmax(300px,380px)_minmax(0,1fr)] md:gap-8 md:items-start">
        <div className="md:sticky md:top-6">
        {!isNewItem && currentApprovalStatus === "rejected" && currentRejectionReason ? (
          <div className="px-4 pt-4 md:px-0 md:mb-4">
            <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3">
              <p className="text-sm font-semibold text-red-700">Approval rejected</p>
              <p className="mt-1 text-sm leading-5 text-red-600">Reason: {currentRejectionReason}</p>
              <p className="mt-2 text-xs font-medium uppercase tracking-[0.18em] text-red-500">
                Update the dish and save to send it for approval again
              </p>
            </div>
          </div>
        ) : null}

        {/* Image Carousel */}
        <div className="relative bg-white md:rounded-2xl md:border md:border-slate-200 md:shadow-sm md:overflow-hidden">
          {images.length > 0 ? (
            <div className="relative w-full h-80 md:h-72 overflow-hidden bg-gray-100">
              {/* Image container with swipe support */}
              <div
                ref={carouselRef}
                onTouchStart={onTouchStart}
                onTouchMove={onTouchMove}
                onTouchEnd={onTouchEnd}
                className="relative w-full h-full"
              >
                <AnimatePresence mode="wait" custom={direction}>
                  <motion.div
                    key={currentImageIndex}
                    custom={direction}
                    initial={{ opacity: 0, x: direction > 0 ? 300 : -300 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: direction > 0 ? -300 : 300 }}
                    transition={{ duration: 0.3, ease: "easeInOut" }}
                    className="absolute inset-0"
                  >
                    {images[currentImageIndex] ? (
                      <img
                        src={images[currentImageIndex]}
                        alt={`${itemName} - Image ${currentImageIndex + 1}`}
                        className="w-full h-full object-cover"
                      />
                    ) : null}
                  </motion.div>
                </AnimatePresence>

                {/* Navigation arrows */}
                {images.length > 1 && (
                  <>
                    <button
                      onClick={goToPrevious}
                      className="absolute left-3 top-1/2 -translate-y-1/2 w-10 h-10 bg-white/90 backdrop-blur-sm rounded-full flex items-center justify-center shadow-lg hover:bg-white transition-all z-10"
                    >
                      <ChevronLeft className="w-5 h-5 text-gray-900" />
                    </button>
                    <button
                      onClick={goToNext}
                      className="absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 bg-white/90 backdrop-blur-sm rounded-full flex items-center justify-center shadow-lg hover:bg-white transition-all z-10"
                    >
                      <ChevronRight className="w-5 h-5 text-gray-900" />
                    </button>
                  </>
                )}

                {/* Delete image button */}
                <button
                  onClick={() => handleImageDelete(currentImageIndex)}
                  className="absolute top-4 right-4 w-10 h-10 bg-white/90 backdrop-blur-sm rounded-full flex items-center justify-center shadow-lg hover:bg-white transition-all z-10"
                >
                  <Trash2 className="w-5 h-5 text-gray-900" />
                </button>

                {/* Image counter */}
                {images.length > 1 && (
                  <div className="absolute top-4 left-4 bg-black/60 backdrop-blur-sm px-3 py-1.5 rounded-full z-10">
                    <span className="text-white text-xs font-medium">
                      {currentImageIndex + 1} / {images.length}
                    </span>
                  </div>
                )}

                {/* Which image leads everywhere else in the app. Shown as a
                    badge on the first image, and as an action on any other, so
                    the choice is visible rather than implied by ordering. */}
                {images.length > 1 && (
                  currentImageIndex === 0 ? (
                    <div className="absolute bottom-4 left-4 bg-emerald-600 px-3 py-1.5 rounded-full z-10 shadow-lg">
                      <span className="text-white text-xs font-semibold">Primary</span>
                    </div>
                  ) : (
                    <button
                      onClick={() => handleMakePrimary(currentImageIndex)}
                      className="absolute bottom-4 left-4 bg-white/90 backdrop-blur-sm px-3 py-1.5 rounded-full z-10 shadow-lg hover:bg-white transition-all"
                    >
                      <span className="text-gray-900 text-xs font-semibold">Make primary</span>
                    </button>
                  )
                )}
              </div>

              {/* Carousel dots */}
              {images.length > 1 && (
                <div className="flex items-center justify-center gap-2 py-4 bg-white">
                  {images.map((_, index) => (
                    <button
                      key={index}
                      onClick={() => {
                        setDirection(index > currentImageIndex ? 1 : -1)
                        setCurrentImageIndex(index)
                      }}
                      className={`transition-all duration-300 rounded-full ${index === currentImageIndex
                        ? "w-8 h-2 bg-gray-900"
                        : "w-2 h-2 bg-gray-300 hover:bg-gray-400"
                        }`}
                    />
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="relative w-full h-80 md:h-72 bg-gradient-to-br from-gray-100 to-gray-200 flex items-center justify-center">
              <div className="text-center">
                <div className="w-20 h-20 bg-white/80 rounded-full flex items-center justify-center mx-auto mb-3 shadow-lg">
                  <Camera className="w-10 h-10 text-gray-400" />
                </div>
                <p className="text-sm font-medium text-gray-600">No images added yet</p>
                <p className="text-xs text-gray-500 mt-1">Tap below to add photos — you can select several at once</p>
              </div>
            </div>
          )}

          {/* Add image button - redesigned */}
          <div className="px-4 py-4 bg-white border-t border-gray-100 md:px-5 md:py-5">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              onChange={(e) => handleImageAdd(Array.from(e.target.files || []))}
              className="hidden"
            />
            <button
              onClick={handleCameraClick}
              className="w-full flex items-center justify-center gap-2.5 px-6 py-3.5 bg-gradient-to-r from-gray-900 to-gray-800 text-white rounded-xl text-sm font-semibold cursor-pointer hover:from-gray-800 hover:to-gray-700 transition-all shadow-md hover:shadow-lg active:scale-95"
            >
              <div className="w-5 h-5 rounded-full bg-white/20 flex items-center justify-center">
                <Plus className="w-4 h-4" />
              </div>
              <span>Add Image</span>
            </button>

            {/* One short video of the dish, shown with the photos in the app. */}
            <input
              ref={videoInputRef}
              type="file"
              accept="video/mp4,video/webm"
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ""
                if (!file) return
                if (!["video/mp4", "video/webm"].includes(file.type)) {
                  toast.error("Only MP4 or WebM videos can be added")
                  return
                }
                if (file.size > 12 * 1024 * 1024) {
                  toast.error("The video must be 12 MB or smaller")
                  return
                }
                setItemVideo((prev) => {
                  if (prev?.file && prev.previewUrl) URL.revokeObjectURL(prev.previewUrl)
                  return { file, previewUrl: URL.createObjectURL(file) }
                })
              }}
              className="hidden"
            />
            {itemVideo ? (
              <div className="mt-3 space-y-2">
                <video
                  src={itemVideo.previewUrl || itemVideo.url}
                  controls
                  muted
                  playsInline
                  preload="metadata"
                  className="w-full max-h-56 rounded-xl bg-black object-contain"
                />
                <button
                  type="button"
                  onClick={() => setItemVideo((prev) => {
                    if (prev?.file && prev.previewUrl) URL.revokeObjectURL(prev.previewUrl)
                    return null
                  })}
                  className="w-full rounded-xl border border-gray-300 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  Remove video
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => videoInputRef.current?.click()}
                className="mt-3 w-full flex items-center justify-center gap-2 rounded-xl border border-gray-300 py-3 text-sm font-semibold text-gray-800 hover:bg-gray-50"
              >
                <Plus className="w-4 h-4" />
                <span>Add Video (optional, MP4 up to 12 MB)</span>
              </button>
            )}
          </div>
        </div>
        </div>

        {/* Form Fields */}
        <div className="p-4 space-y-3 md:p-0 md:space-y-5">
          <div className="md:bg-white md:rounded-2xl md:border md:border-slate-200 md:shadow-sm md:p-6 md:space-y-5">
          {/* Category Selector */}
          <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">
              Category
            </label>
            <button
              onClick={() => setIsCategoryPopupOpen(true)}
              className="w-full px-4 py-3 border border-gray-300 rounded-lg text-left flex items-center justify-between bg-white hover:bg-gray-50 transition-colors md:rounded-xl"
            >
              <span className="text-sm text-gray-900">
                {category || "Select category"}
              </span>
              <ChevronDown className="w-5 h-5 text-gray-500" />
            </button>
          </div>

          {/* Item Name */}
          <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">
              Item name
            </label>
            <div className="relative">
              <input
                type="text"
                value={itemName}
                onChange={(e) => setItemName(e.target.value)}
                maxLength={maxNameLength}
                className="w-full px-4 py-3 pr-12 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                placeholder="Enter item name"
              />
              <button className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-full hover:bg-gray-100">
                <EditIcon className="w-4 h-4 text-gray-500" />
              </button>
            </div>
            <div className="text-right mt-1">
              <span className="text-xs text-gray-500">
                {nameLength} / {maxNameLength}
              </span>
            </div>
          </div>


          {/* Item Description */}
          <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">
              Item description
            </label>
            <div className="relative">
              <textarea
                value={itemDescription}
                onChange={(e) => setItemDescription(e.target.value)}
                maxLength={maxDescriptionLength}
                rows={4}
                placeholder="Eg: Yummy veg paneer burger with a soft patty, veggies, cheese, and special sauce"
                className="w-full px-4 py-3 pr-12 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent resize-none"
              />
              <button className="absolute right-3 top-3 p-1 rounded-full hover:bg-gray-100">
                <EditIcon className="w-4 h-4 text-gray-500" />
              </button>
            </div>
            <div className="flex items-center justify-between mt-1">
              <span className={`text-xs ${descriptionLength < minDescriptionLength ? "text-red-500" : "text-gray-500"}`}>
                {descriptionLength < minDescriptionLength ? "Min 5 characters required" : ""}
              </span>
              <span className="text-xs text-gray-500">
                {descriptionLength} / {maxDescriptionLength}
              </span>
            </div>
            {/* Dietary Options */}
            <div className="flex gap-2 mt-3">
              <button
                onClick={() => setFoodType("Veg")}
                className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${foodType === "Veg"
                  ? "border-2"
                  : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                  }`}
                style={foodType === "Veg" ? { borderColor: "#16A34A", color: "#16A34A", backgroundColor: "#F0FDF4" } : undefined}
              >
                {foodType === "Veg" && <Check className="w-4 h-4" style={{ color: "#16A34A" }} />}
                <span>Veg</span>
              </button>
              {!isPureVegRestaurant && (
                <button
                  onClick={() => setFoodType("Egg")}
                  className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${foodType === "Egg"
                    ? "border-2"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                    }`}
                  style={foodType === "Egg" ? { borderColor: "#D97706", color: "#B45309", backgroundColor: "#FFFBEB" } : undefined}
                >
                  {foodType === "Egg" && <Check className="w-4 h-4" style={{ color: "#D97706" }} />}
                  <span>Egg</span>
                </button>
              )}
              {!isPureVegRestaurant && (
                <button
                  onClick={() => setFoodType("Non-Veg")}
                  className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${foodType === "Non-Veg"
                    ? "border-red-600 border-2 text-red-600"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                    }`}
                >
                  {foodType === "Non-Veg" && <Check className="w-4 h-4" />}
                  <span>Non-Veg</span>
                </button>
              )}
            </div>
          </div>

          {/* Add-ons shown on this item */}
          <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">Add-ons</label>
            <FoodAddonPicker
              scope="restaurant"
              foodId={!isNewItem ? String(itemData?.id || id || "") || undefined : undefined}
              value={addonIds}
              onChange={handleAddonsChange}
            />
            <p className="mt-1 text-xs text-gray-500">Only your approved add-ons are listed. Manage them from Add-ons.</p>
          </div>

          {/* Item Price */}
          <div>
            <label className="block text-sm font-medium text-gray-900 mb-2">
              Item price
            </label>
            <div className="space-y-3">
              {variants.length === 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="relative">
                    <label className="block text-xs text-gray-600 mb-1">Selling price</label>
                    <div className="relative">
                      <input
                        type="text"
                        value={basePrice}
                        onChange={(e) => {
                          const value = e.target.value.replace(/[\u20B9\s,]/g, '').replace(/[^0-9.]/g, '')
                          const parts = value.split('.')
                          const cleanedValue = parts.length > 2
                            ? parts[0] + '.' + parts.slice(1).join('')
                            : value
                          setBasePrice(cleanedValue)
                        }}
                        onFocus={(e) => {
                          if (e.target.value.startsWith('\u20B9')) {
                            e.target.value = e.target.value.replace(/[\u20B9\s]+/g, '')
                          }
                        }}
                        placeholder="Enter price"
                        className="w-full pl-8 pr-12 py-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                      />
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-600">{"\u20B9"}</span>
                      <button className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-full hover:bg-gray-100">
                        <EditIcon className="w-4 h-4 text-gray-500" />
                      </button>
                    </div>
                  </div>
                  <div className="relative">
                    <label className="block text-xs text-gray-600 mb-1">Unit price (Optional)</label>
                    <div className="relative">
                      <input
                        type="text"
                        value={otherPrice}
                        onChange={(e) => {
                          const value = e.target.value.replace(/[\u20B9\s,]/g, '').replace(/[^0-9.]/g, '')
                          const parts = value.split('.')
                          const cleanedValue = parts.length > 2
                            ? parts[0] + '.' + parts.slice(1).join('')
                            : value
                          setOtherPrice(cleanedValue)
                        }}
                        placeholder="Price on other apps"
                        className="w-full pl-8 pr-3 py-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                      />
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-600">{"\u20B9"}</span>
                    </div>
                    <p className="mt-1 text-[11px] text-gray-500">
                      Shown with a strikethrough next to your selling price when higher.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-orange-100 bg-orange-50 px-3 py-2 text-sm text-orange-700">
                  Customers will see the lowest variant price first.
                </div>
              )}

              <div className="rounded-xl border border-gray-200 bg-white p-3 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-gray-900">Variants</p>
                    <p className="text-xs text-gray-500">Optional. Add multiple names and prices like Half, Full, Small, Large.</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddVariant}
                    className="inline-flex items-center gap-1 rounded-full border border-orange-200 bg-orange-50 px-3 py-1.5 text-xs font-semibold text-orange-700 hover:bg-orange-100"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add variant
                  </button>
                </div>

                {variants.length > 0 ? (
                  <div className="space-y-3">
                    {variants.map((variant, index) => (
                      <div key={variant.localId} className="grid grid-cols-[1fr_auto] gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                          <div>
                            <label className="block text-xs text-gray-600 mb-1">Variant name</label>
                            <input
                              type="text"
                              value={variant.name}
                              onChange={(e) => handleVariantChange(variant.localId, "name", e.target.value)}
                              placeholder={index === 0 ? "Full" : "Half"}
                              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                            />
                          </div>
                          <div>
                            <label className="block text-xs text-gray-600 mb-1">Variant price</label>
                            <div className="relative">
                              <input
                                type="text"
                                value={variant.price}
                                onChange={(e) => {
                                  const value = e.target.value.replace(/[\u20B9\s,]/g, '').replace(/[^0-9.]/g, '')
                                  const parts = value.split('.')
                                  const cleanedValue = parts.length > 2
                                    ? parts[0] + '.' + parts.slice(1).join('')
                                    : value
                                  handleVariantChange(variant.localId, "price", cleanedValue)
                                }}
                                placeholder="Enter price"
                                className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                              />
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-600">{"\u20B9"}</span>
                            </div>
                          </div>
                          <div>
                            <label className="block text-xs text-gray-600 mb-1">Other price</label>
                            <div className="relative">
                              <input
                                type="text"
                                value={variant.otherPrice}
                                onChange={(e) => {
                                  const value = e.target.value.replace(/[\u20B9\s,]/g, '').replace(/[^0-9.]/g, '')
                                  const parts = value.split('.')
                                  const cleanedValue = parts.length > 2
                                    ? parts[0] + '.' + parts.slice(1).join('')
                                    : value
                                  handleVariantChange(variant.localId, "otherPrice", cleanedValue)
                                }}
                                placeholder="Optional"
                                className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                              />
                              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-600">{"\u20B9"}</span>
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveVariant(variant.localId)}
                          className="self-start rounded-full p-2 text-gray-500 hover:bg-white hover:text-red-500"
                          aria-label="Remove variant"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-gray-500">No variants added. This item will use the selling price only.</p>
                )}
              </div>

              {/* Preparation Time */}
              <div className="relative">
                <label className="block text-xs text-gray-600 mb-1">Preparation Time</label>
                <div className="relative">
                  <select
                    value={preparationTime}
                    onChange={(e) => setPreparationTime(e.target.value)}
                    className="w-full pl-4 pr-10 py-3 border border-gray-300 rounded-lg text-sm text-gray-900 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent appearance-none"
                  >
                    <option value="">Select timing</option>
                    <option value="10-20 mins">10-20 mins</option>
                    <option value="20-25 mins">20-25 mins</option>
                    <option value="25-35 mins">25-35 mins</option>
                    <option value="35-45 mins">35-45 mins</option>
                  </select>
                  <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-500 pointer-events-none" />
                </div>
              </div>
              {/* <div>
                <label className="block text-xs text-gray-600 mb-1">GST</label>
                <button
                  onClick={() => setIsGstPopupOpen(true)}
                  className="w-full px-4 py-3 border border-gray-300 rounded-lg text-left flex items-center justify-between bg-white hover:bg-gray-50 transition-colors"
                >
                  <span className="text-sm text-gray-900">GST {gst}%</span>
                  <ChevronDown className="w-5 h-5 text-gray-500" />
                </button>
              </div> */}
            </div>

          </div>

          {/* Recommend and In Stock */}
          <div className="flex items-center justify-between py-3 border-t border-gray-200 md:pt-5 md:mt-1">
            <button
              onClick={() => setIsRecommended(!isRecommended)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${isRecommended
                ? "bg-blue-100 text-blue-700"
                : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
            >
              <ThumbsUp className="w-4 h-4" />
              <span>Recommend</span>
            </button>
            <div className="flex items-center gap-2">
              <Switch
                checked={isInStock}
                onCheckedChange={setIsInStock}
                className="data-[state=unchecked]:bg-gray-300"
              />
              <span className="text-sm text-gray-700">In stock</span>
            </div>
          </div>


          </div>
        </div>
        </div>
      </div>

      {/* Category Selection Popup */}
      <AnimatePresence>
        {isCategoryPopupOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsCategoryPopupOpen(false)}
              className="fixed inset-0 bg-black/50 z-50"
            />
            {/* Mobile bottom sheet */}
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 30, stiffness: 300 }}
              className="fixed bottom-0 left-0 right-0 bg-white rounded-t-2xl shadow-2xl z-50 max-h-[85vh] flex flex-col md:hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 py-4 border-b border-gray-200">
                <h2 className="text-lg font-bold text-gray-900">Select category</h2>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      setIsCategoryPopupOpen(false)
                      navigate('/food/restaurant/menu-categories')
                    }}
                    className="p-2 rounded-lg bg-black text-white hover:bg-gray-800 transition-colors flex items-center gap-1.5"
                    title="Add Category"
                  >
                    <Plus className="w-4 h-4" />
                    <span className="text-sm font-medium">Add</span>
                  </button>
                  <button
                    onClick={() => setIsCategoryPopupOpen(false)}
                    className="p-1 rounded-full hover:bg-gray-100"
                  >
                    <X className="w-5 h-5 text-gray-600" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-2">
                {loadingCategories ? (
                  <div className="flex items-center justify-center py-12">
                    <Loader2 className="w-6 h-6 animate-spin text-gray-600" />
                  </div>
                ) : categories.length === 0 ? (
                  <div className="text-center py-12 space-y-4">
                    <p className="text-sm text-gray-500">No categories available</p>
                    <button
                      onClick={() => {
                        setIsCategoryPopupOpen(false)
                        navigate('/food/restaurant/menu-categories')
                      }}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-black text-white rounded-lg font-semibold hover:bg-gray-800 transition-colors"
                    >
                      <Plus className="w-5 h-5" />
                      Add Category
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {categories.map((cat) => (
                      <button
                        key={cat.id}
                        onClick={() => handleCategorySelect(cat.id, cat.name)}
                        className={`w-full rounded-lg px-4 py-3 text-left transition-colors ${String(selectedCategoryId || "") === String(cat.id)
                          ? "bg-gray-900 text-white"
                          : "bg-gray-50 text-gray-900 hover:bg-gray-100"
                          }`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-sm font-medium">{cat.name}</span>
                          <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${cat.foodTypeScope === "Veg"
                            ? "border-green-200 bg-green-50 text-green-700"
                            : cat.foodTypeScope === "Non-Veg"
                              ? "border-red-200 bg-red-50 text-red-700"
                              : "border-slate-200 bg-slate-100 text-slate-700"
                            }`}>
                            {cat.foodTypeScope || "Both"}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>

            {/* Desktop centered dialog */}
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 12 }}
              transition={{ duration: 0.2 }}
              className="hidden md:flex fixed inset-0 z-50 items-center justify-center p-6"
              onClick={() => setIsCategoryPopupOpen(false)}
            >
              <div
                className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[80vh] flex flex-col overflow-hidden border border-slate-200"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
                  <h2 className="text-lg font-bold text-gray-900">Select category</h2>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        setIsCategoryPopupOpen(false)
                        navigate('/food/restaurant/menu-categories')
                      }}
                      className="p-2 rounded-lg bg-black text-white hover:bg-gray-800 transition-colors flex items-center gap-1.5"
                      title="Add Category"
                    >
                      <Plus className="w-4 h-4" />
                      <span className="text-sm font-medium">Add</span>
                    </button>
                    <button
                      onClick={() => setIsCategoryPopupOpen(false)}
                      className="p-1 rounded-full hover:bg-gray-100"
                    >
                      <X className="w-5 h-5 text-gray-600" />
                    </button>
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto p-3">
                  {loadingCategories ? (
                    <div className="flex items-center justify-center py-12">
                      <Loader2 className="w-6 h-6 animate-spin text-gray-600" />
                    </div>
                  ) : categories.length === 0 ? (
                    <div className="text-center py-12 space-y-4">
                      <p className="text-sm text-gray-500">No categories available</p>
                      <button
                        onClick={() => {
                          setIsCategoryPopupOpen(false)
                          navigate('/food/restaurant/menu-categories')
                        }}
                        className="inline-flex items-center gap-2 px-4 py-2 bg-black text-white rounded-lg font-semibold hover:bg-gray-800 transition-colors"
                      >
                        <Plus className="w-5 h-5" />
                        Add Category
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {categories.map((cat) => (
                        <button
                          key={`desktop-${cat.id}`}
                          onClick={() => handleCategorySelect(cat.id, cat.name)}
                          className={`w-full rounded-xl px-4 py-3 text-left transition-colors ${String(selectedCategoryId || "") === String(cat.id)
                            ? "bg-gray-900 text-white"
                            : "bg-slate-50 text-gray-900 hover:bg-slate-100"
                            }`}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <span className="text-sm font-medium">{cat.name}</span>
                            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${cat.foodTypeScope === "Veg"
                              ? "border-green-200 bg-green-50 text-green-700"
                              : cat.foodTypeScope === "Non-Veg"
                                ? "border-red-200 bg-red-50 text-red-700"
                                : "border-slate-200 bg-slate-100 text-slate-700"
                              }`}>
                              {cat.foodTypeScope || "Both"}
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>


      {/* GST Popup */}
      {/* <AnimatePresence>
        {isGstPopupOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsGstPopupOpen(false)}
              className="fixed inset-0 bg-black/50 z-50"
            />
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 30, stiffness: 300 }}
              className="fixed bottom-0 left-0 right-0 bg-white rounded-t-2xl shadow-2xl z-50 max-h-[60vh] flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 py-4 border-b border-gray-200">
                <h2 className="text-lg font-bold text-gray-900">Select GST</h2>
                <button
                  onClick={() => setIsGstPopupOpen(false)}
                  className="p-1 rounded-full hover:bg-gray-100"
                >
                  <X className="w-5 h-5 text-gray-600"
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-4">
                <div className="space-y-2">
                  {gstOptions.map((gstValue) => (
                    <button
                      key={gstValue}
                      onClick={() => handleGstSelect(gstValue)}
                      className={`w-full text-left px-4 py-3 rounded-lg text-sm font-medium transition-colors ${
                        gst === gstValue
                          ? "bg-gray-900 text-white"
                          : "bg-gray-50 text-gray-900 hover:bg-gray-100"
                      }`}
                    >
                      {gstValue}
                    </button>
                  ))}
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence> */}


      {/* Bottom Sticky Buttons */}
      <div
        className="fixed left-0 right-0 bg-white border-t border-gray-200 z-40 md:left-64 md:bg-white/95 md:backdrop-blur md:border-slate-200"
        style={{ bottom: `${keyboardInset}px` }}
      >
        <div className={`flex gap-3 px-4 py-4 md:max-w-6xl md:mx-auto md:px-6 ${isNewItem ? 'justify-end' : ''}`}>
          {!isNewItem && (
            <button
              onClick={handleDelete}
              className="flex-1 py-3 px-4 border border-black rounded-lg text-sm font-semibold text-black bg-white hover:bg-gray-50 transition-colors md:flex-none md:min-w-[140px]"
            >
              Delete
            </button>
          )}
          <button
            onClick={handleSave}
            disabled={uploadingImages}
            className={`${isNewItem ? 'w-full' : 'flex-1'} py-3 px-4 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2 md:w-auto md:flex-none md:min-w-[220px] ${!uploadingImages
              ? "bg-black text-white hover:bg-black"
              : "bg-gray-300 text-gray-500 cursor-not-allowed"
              }`}
          >
            {uploadingImages ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Uploading...</span>
              </>
            ) : (
              "Save"
            )}
          </button>
        </div>
      </div>
      {showExitConfirm && (
        <div
          className="fixed inset-0 z-[120] flex items-end justify-center bg-black/50 p-4 sm:items-center"
          onClick={stayOnItemForm}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="item-exit-title"
            className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="item-exit-title" className="text-lg font-bold text-gray-900">
              Exit without saving?
            </h2>
            <p className="mt-1 text-sm text-gray-600">
              {isNewItem
                ? "This item has not been saved yet. You will go back to the home page."
                : "Unsaved changes to this item will be lost. You will go back to the home page."}
            </p>
            <div className="mt-5 flex gap-3">
              <button
                type="button"
                onClick={stayOnItemForm}
                className="flex-1 rounded-lg border border-gray-300 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              >
                Stay
              </button>
              <button
                type="button"
                onClick={() => leaveItemForm("/food/restaurant")}
                className="flex-1 rounded-lg bg-black py-2.5 text-sm font-semibold text-white hover:bg-gray-900"
              >
                Exit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Photo Picker */}
      <ImageSourcePicker
        isOpen={isPhotoPickerOpen}
        onClose={() => setIsPhotoPickerOpen(false)}
        onFileSelect={handleImageAdd}
        title="Item Image"
        description="Choose how to upload your item image"
        fileNamePrefix="item-photo"
        galleryInputRef={fileInputRef}
      />
    </div>
  )
}
