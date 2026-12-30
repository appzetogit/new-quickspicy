import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { adminAPI, uploadAPI } from "@food/api"
import { Input } from "@food/components/ui/input"
import { Button } from "@food/components/ui/button"
import { Label } from "@food/components/ui/label"
import { getGoogleMapsApiKey } from "@food/utils/googleMapsApiKey"
import { ArrowLeft, Loader2, Trash2, Upload } from "lucide-react"
import RestaurantVideos from "@food/components/admin/restaurant/RestaurantVideos"
import RestaurantMustTry from "@food/components/admin/restaurant/RestaurantMustTry"
import RestaurantOpeningHours from "@food/components/admin/restaurant/RestaurantOpeningHours"
import RestaurantBusinessEditor from "@food/components/admin/restaurant/RestaurantBusinessEditor"
import CuisinePicker from "@food/components/admin/restaurant/CuisinePicker"
import { HighlightBadgeMultiSelect } from "@food/components/admin/restaurant/HighlightBadges"
import LocationPinMap from "@food/components/admin/restaurant/LocationPinMap"
import { PlaceAutocomplete } from "@food/utils/placesNew"

const debugError = (..._args) => {}

const toNumberOrEmpty = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : ""
}

const isNearZero = (n) => Math.abs(Number(n) || 0) < 0.000001

const normalizeRestaurantId = (r) => r?._id || r?.id || r?.restaurantId || ""

const MAX_GALLERY_IMAGES = 10

/** Image fields arrive as a bare URL or as { url }, depending on the endpoint. */
const imageUrlOf = (value) => {
  if (!value) return ""
  if (typeof value === "string") return value.trim()
  return String(value?.url || "").trim()
}

const imageUrlList = (value) =>
  (Array.isArray(value) ? value : [value]).map(imageUrlOf).filter(Boolean)

/**
 * The model carries two separate cover fields and onboarding does not consistently
 * fill the same one, so read both. coverImage is the single hero; coverImages is the
 * public page's banner array.
 */
const normalizeMediaFormFromRestaurant = (restaurant) => ({
  coverImage: imageUrlOf(restaurant?.coverImage) || imageUrlList(restaurant?.coverImages)[0] || "",
  galleryImages: imageUrlList(restaurant?.galleryImages),
  menuImages: imageUrlList(restaurant?.menuImages),
})

const normalizeZoneId = (zoneId) => {
  if (!zoneId) return ""
  if (typeof zoneId === "string") return zoneId
  return zoneId?._id || zoneId?.id || ""
}

const normalizeLocationFormFromRestaurant = (restaurant) => {
  const loc =
    restaurant?.location ||
    restaurant?.onboarding?.step1?.location ||
    {}

  const lat =
    toNumberOrEmpty(loc?.latitude ?? restaurant?.latitude)
  const lng =
    toNumberOrEmpty(loc?.longitude ?? restaurant?.longitude)

  const hasValidCoords =
    Number.isFinite(Number(lat)) &&
    Number.isFinite(Number(lng)) &&
    !isNearZero(lat) &&
    !isNearZero(lng)

  const formattedAddress =
    loc?.formattedAddress ||
    loc?.addressLine1 ||
    restaurant?.formattedAddress ||
    restaurant?.addressLine1 ||
    restaurant?.address ||
    ""

  return {
    zoneId: normalizeZoneId(restaurant?.zoneId),
    formattedAddress,
    addressLine1: loc?.addressLine1 || restaurant?.addressLine1 || formattedAddress,
    addressLine2: loc?.addressLine2 || restaurant?.addressLine2 || "",
    area: loc?.area || restaurant?.area || "",
    city: loc?.city || restaurant?.city || "",
    state: loc?.state || restaurant?.state || "",
    pincode: loc?.pincode || restaurant?.pincode || "",
    landmark: loc?.landmark || restaurant?.landmark || "",
    latitude: hasValidCoords ? lat : "",
    longitude: hasValidCoords ? lng : "",
  }
}

const normalizeDetailsFormFromRestaurant = (restaurant) => {
  return {
    name: restaurant?.name || restaurant?.restaurantName || "",
    pureVegRestaurant:
      typeof restaurant?.pureVegRestaurant === "boolean"
        ? restaurant.pureVegRestaurant
        : false,
    ownerName: restaurant?.ownerName || "",
    ownerEmail: restaurant?.ownerEmail || "",
    ownerPhone: restaurant?.ownerPhone || "",
    primaryContactNumber: restaurant?.primaryContactNumber || "",
    email: restaurant?.email || "",
    cuisines: Array.isArray(restaurant?.cuisines) ? restaurant.cuisines.filter(Boolean) : [],
    estimatedDeliveryTimeMinutes:
      restaurant?.estimatedDeliveryTimeMinutes ??
      restaurant?.estimatedDeliveryTime ??
      "",
    offer: restaurant?.offer || "",
    aadhaarNumber: restaurant?.aadhaarNumber || "",
    aadhaarImage: imageUrlOf(restaurant?.aadhaarImage) || "",
    // Every tag, in order; rows saved before the list existed have only the one.
    highlightBadges: Array.isArray(restaurant?.highlightBadges) && restaurant.highlightBadges.length
      ? restaurant.highlightBadges.filter(Boolean)
      : restaurant?.highlightBadge ? [restaurant.highlightBadge] : [],
    packagingCharge:
      restaurant?.packagingCharge == null || Number(restaurant.packagingCharge) === 0 ? "" : String(Number(restaurant.packagingCharge)),
    freeDeliveryAbove:
      restaurant?.freeDeliveryAbove == null ? "" : String(restaurant.freeDeliveryAbove),
    deliveryRadiusKm:
      restaurant?.deliveryRadiusKm == null ? "" : String(restaurant.deliveryRadiusKm),
    openingTime: restaurant?.openingTime || restaurant?.deliveryTimings?.openingTime || "",
    closingTime: restaurant?.closingTime || restaurant?.deliveryTimings?.closingTime || "",
    isActive: restaurant?.isActive !== false,
  }
}

async function loadGooglePlaces() {
  if (window.google?.maps?.places?.Autocomplete) return true
  const apiKey = await getGoogleMapsApiKey()
  if (!apiKey) return false

  window.gm_authFailure = () => {}

  const existing = document.getElementById("admin-google-maps-script")
  if (existing) {
    await new Promise((resolve, reject) => {
      if (window.google?.maps?.places?.Autocomplete) {
        resolve()
        return
      }
      existing.addEventListener("load", resolve, { once: true })
      existing.addEventListener("error", reject, { once: true })
    })
    return !!window.google?.maps?.places?.Autocomplete
  }

  await new Promise((resolve, reject) => {
    const script = document.createElement("script")
    script.id = "admin-google-maps-script"
    script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&libraries=places&v=weekly`
    script.async = true
    script.defer = true
    script.onload = resolve
    script.onerror = reject
    document.head.appendChild(script)
  })

  return !!window.google?.maps?.places?.Autocomplete
}

export default function EditRestaurant() {
  const { id } = useParams()
  const navigate = useNavigate()

  const [loading, setLoading] = useState(true)
  const [savingDetails, setSavingDetails] = useState(false)
  const [savingLocation, setSavingLocation] = useState(false)
  const [error, setError] = useState("")

  const [restaurant, setRestaurant] = useState(null)
  const [zones, setZones] = useState([])
  const [zonesLoading, setZonesLoading] = useState(false)

  const [detailsForm, setDetailsForm] = useState(() => normalizeDetailsFormFromRestaurant(null))
  const [mediaForm, setMediaForm] = useState(() => normalizeMediaFormFromRestaurant(null))
  const [savingMedia, setSavingMedia] = useState(false)
  const [uploadingMedia, setUploadingMedia] = useState("")
  const [locationForm, setLocationForm] = useState(() => normalizeLocationFormFromRestaurant(null))
  const [locationError, setLocationError] = useState("")

  const locationSearchInputRef = useRef(null)
  const placesAutocompleteRef = useRef(null)

  const restaurantId = useMemo(() => {
    if (id) return id
    return normalizeRestaurantId(restaurant)
  }, [id, restaurant])

  useEffect(() => {
    let mounted = true
    const run = async () => {
      if (!restaurantId) return
      try {
        setLoading(true)
        setError("")

        const res = await adminAPI.getRestaurantById(restaurantId)
        const data = res?.data?.data || null
        if (!mounted) return
        if (!res?.data?.success || !data) {
          setError(res?.data?.message || "Failed to load restaurant")
          setRestaurant(null)
          return
        }

        setRestaurant(data)
        setDetailsForm(normalizeDetailsFormFromRestaurant(data))
        setLocationForm(normalizeLocationFormFromRestaurant(data))
        setMediaForm(normalizeMediaFormFromRestaurant(data))
      } catch (e) {
        debugError(e)
        if (!mounted) return
        setError(e?.response?.data?.message || "Failed to load restaurant")
      } finally {
        if (mounted) setLoading(false)
      }
    }
    run()
    return () => {
      mounted = false
    }
  }, [restaurantId])

  useEffect(() => {
    let mounted = true
    setZonesLoading(true)
    adminAPI
      .getZones({ limit: 1000 })
      .then((res) => {
        const list =
          res?.data?.data?.zones ||
          res?.data?.data?.data?.zones ||
          res?.data?.data ||
          []
        if (!mounted) return
        setZones(Array.isArray(list) ? list : [])
      })
      .catch(() => {
        if (!mounted) return
        setZones([])
      })
      .finally(() => {
        if (!mounted) return
        setZonesLoading(false)
      })

    return () => {
      mounted = false
    }
  }, [])

  useEffect(() => {
    if (!locationSearchInputRef.current) return
    if (placesAutocompleteRef.current) return

    let cancelled = false
    const init = async () => {
      setLocationError("")
      const loaded = await loadGooglePlaces()
      if (cancelled) return
      if (!loaded || !window.google?.maps?.places?.Autocomplete) {
        setLocationError("Unable to load Google Places Autocomplete.")
        return
      }

      placesAutocompleteRef.current = new PlaceAutocomplete(
        locationSearchInputRef.current,
        {
          fields: ["formatted_address", "address_components", "geometry"],
          // Omit `types: ["geocode"]` — that biases Autocomplete toward Geocoding API (geocode/json) traffic.
          componentRestrictions: { country: "in" },
        },
      )

      const parsePlace = (place) => {
        const formattedAddress = place?.formatted_address || ""
        const comps = Array.isArray(place?.address_components) ? place.address_components : []
        const get = (types) =>
          comps.find((c) => types.some((t) => c.types?.includes(t)))?.long_name || ""
        const area =
          get(["sublocality_level_1", "sublocality", "neighborhood"]) ||
          get(["locality"])
        const city =
          get(["locality"]) ||
          get(["administrative_area_level_2"])
        const state = get(["administrative_area_level_1"])
        const pincode = get(["postal_code"])
        const lat = place?.geometry?.location?.lat?.()
        const lng = place?.geometry?.location?.lng?.()

        return {
          formattedAddress,
          area,
          city,
          state,
          pincode,
          latitude: Number.isFinite(lat) ? Number(lat.toFixed(6)) : "",
          longitude: Number.isFinite(lng) ? Number(lng.toFixed(6)) : "",
        }
      }

      placesAutocompleteRef.current.addListener("place_changed", () => {
        const place = placesAutocompleteRef.current.getPlace()
        const parsed = parsePlace(place)
        setLocationForm((prev) => ({
          ...prev,
          formattedAddress: parsed.formattedAddress || prev.formattedAddress,
          addressLine1: parsed.formattedAddress || prev.addressLine1,
          area: parsed.area || prev.area,
          city: parsed.city || prev.city,
          state: parsed.state || prev.state,
          pincode: parsed.pincode || prev.pincode,
          latitude: parsed.latitude !== "" ? parsed.latitude : prev.latitude,
          longitude: parsed.longitude !== "" ? parsed.longitude : prev.longitude,
        }))
      })
    }

    requestAnimationFrame(init)
    return () => {
      cancelled = true
      placesAutocompleteRef.current = null
    }
  }, [])

  const currentZoneLabel = useMemo(() => {
    const zid = normalizeZoneId(locationForm.zoneId)
    if (!zid) return ""
    const z = zones.find((x) => normalizeZoneId(x?._id || x?.id) === zid)
    return z?.name || z?.zoneName || ""
  }, [locationForm.zoneId, zones])

  const [loggingOut, setLoggingOut] = useState(false)
  const handleLogoutAllDevices = async () => {
    if (!window.confirm("Sign this restaurant out on every phone? They will need to log in again.")) return
    try {
      setLoggingOut(true)
      const res = await adminAPI.logoutRestaurantAllDevices(restaurantId)
      const n = res?.data?.data?.loggedOutSessions ?? 0
      alert(`Logged out on all devices (${n} session${n === 1 ? "" : "s"}).`)
    } catch (e) {
      alert(e?.response?.data?.message || "Could not log the restaurant out")
    } finally {
      setLoggingOut(false)
    }
  }

  const handleSaveDetails = async () => {
    if (!restaurantId) return
    try {
      setSavingDetails(true)

      const cuisines = Array.isArray(detailsForm.cuisines) ? detailsForm.cuisines : []
      if (!cuisines.length) {
        alert("Pick at least one cuisine")
        setSavingDetails(false)
        return
      }

      const payload = {
        name: detailsForm.name,
        pureVegRestaurant: detailsForm.pureVegRestaurant === true,
        ownerName: detailsForm.ownerName,
        ownerEmail: detailsForm.ownerEmail,
        ownerPhone: detailsForm.ownerPhone,
        primaryContactNumber: detailsForm.primaryContactNumber,
        email: detailsForm.email,
        cuisines,
        estimatedDeliveryTimeMinutes:
          detailsForm.estimatedDeliveryTimeMinutes === ""
            ? undefined
            : Number(detailsForm.estimatedDeliveryTimeMinutes),
        offer: detailsForm.offer,
        highlightBadges: detailsForm.highlightBadges,
        // Blank = no packing charge.
        packagingCharge: detailsForm.packagingCharge === "" ? 0 : Number(detailsForm.packagingCharge),
        // No opening/closing time here: hours are set day by day in Opening
        // Hours below. This form used to send the old pair on every save,
        // which reset every day's hours to it.
        isActive: detailsForm.isActive !== false,
      }

      const res = await adminAPI.updateRestaurant(restaurantId, payload)
      const updated = res?.data?.data?.restaurant || res?.data?.data || null
      if (updated) {
        setRestaurant((prev) => ({ ...(prev || {}), ...updated }))
      }
      alert("Restaurant details updated successfully")
    } catch (e) {
      alert(e?.response?.data?.message || "Failed to update restaurant details")
    } finally {
      setSavingDetails(false)
    }
  }

  /**
   * Uploads go to the shared media endpoint and yield a URL; nothing is attached to
   * the restaurant until Save. That keeps a half-finished edit from mutating a live
   * restaurant, and matches how the rest of this form behaves.
   */
  const uploadOne = async (file, folder) => {
    const res = await uploadAPI.uploadMedia(file, { folder })
    const url = imageUrlOf(res?.data?.data)
    if (!url) throw new Error("Upload did not return a URL")
    return url
  }

  const handleAadhaarUpload = async (file) => {
    try {
      setUploadingMedia("aadhaar")
      const url = await uploadOne(file, "food/restaurants/aadhaar")
      setDetailsForm((p) => ({ ...p, aadhaarImage: url }))
    } catch (e) {
      alert(e?.response?.data?.message || e?.message || "Aadhaar upload failed")
    } finally {
      setUploadingMedia("")
    }
  }

  const handleCoverUpload = async (file) => {
    if (!file) return
    try {
      setUploadingMedia("cover")
      const url = await uploadOne(file, "food/restaurants/cover")
      setMediaForm((p) => ({ ...p, coverImage: url }))
    } catch (e) {
      alert(e?.response?.data?.message || e?.message || "Cover image upload failed")
    } finally {
      setUploadingMedia("")
    }
  }

  const handleGalleryUpload = async (files) => {
    const list = Array.from(files || []).filter(Boolean)
    if (list.length === 0) return

    const remaining = MAX_GALLERY_IMAGES - mediaForm.galleryImages.length
    if (remaining <= 0) {
      alert(`Gallery is limited to ${MAX_GALLERY_IMAGES} images`)
      return
    }
    // Truncating silently would look like the upload failed, so say so.
    if (list.length > remaining) {
      alert(`Only ${remaining} more image(s) can be added; the rest were skipped`)
    }

    try {
      setUploadingMedia("gallery")
      const urls = []
      for (const file of list.slice(0, remaining)) {
        urls.push(await uploadOne(file, "food/restaurants/gallery"))
      }
      setMediaForm((p) => ({ ...p, galleryImages: [...p.galleryImages, ...urls] }))
    } catch (e) {
      alert(e?.response?.data?.message || e?.message || "Gallery upload failed")
    } finally {
      setUploadingMedia("")
    }
  }

  // Removal is by URL, not index, so a concurrent upload cannot shift positions and
  // drop the wrong image.
  const handleRemoveGalleryImage = (url) => {
    setMediaForm((p) => ({ ...p, galleryImages: p.galleryImages.filter((u) => u !== url) }))
  }

  const handleSaveMedia = async () => {
    if (!restaurantId) return
    try {
      setSavingMedia(true)
      const payload = {
        coverImage: mediaForm.coverImage,
        // Kept in step with coverImage: the public restaurant page reads the array,
        // the rider's pickup screen reads the single field, and leaving them to
        // disagree is what made images appear on one surface but not the other.
        coverImages: mediaForm.coverImage ? [mediaForm.coverImage] : [],
        galleryImages: mediaForm.galleryImages,
      }
      const res = await adminAPI.updateRestaurant(restaurantId, payload)
      const updated = res?.data?.data?.restaurant || res?.data?.data || null
      if (updated) {
        setRestaurant((prev) => ({ ...(prev || {}), ...updated }))
        setMediaForm(normalizeMediaFormFromRestaurant(updated))
      }
      alert("Restaurant media updated successfully")
    } catch (e) {
      alert(e?.response?.data?.message || "Failed to update restaurant media")
    } finally {
      setSavingMedia(false)
    }
  }

  const handleSaveLocation = async () => {
    if (!restaurantId) return

    const latitude = Number(locationForm.latitude)
    const longitude = Number(locationForm.longitude)

    if (!locationForm.zoneId) {
      alert("Please select a zone")
      return
    }
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !locationForm.formattedAddress) {
      alert("Pick the location from the search dropdown or drop the pin on the map")
      return
    }

    try {
      setSavingLocation(true)
      const payload = {
        zoneId: locationForm.zoneId,
        latitude,
        longitude,
        coordinates: [longitude, latitude],
        formattedAddress: locationForm.formattedAddress || "",
        address: locationForm.formattedAddress || "",
        addressLine1: locationForm.addressLine1 || locationForm.formattedAddress || "",
        addressLine2: locationForm.addressLine2 || "",
        area: locationForm.area || "",
        city: locationForm.city || "",
        state: locationForm.state || "",
        landmark: locationForm.landmark || "",
        pincode: locationForm.pincode || "",
        zipCode: locationForm.pincode || "",
        postalCode: locationForm.pincode || "",
      }

      const res = await adminAPI.updateRestaurantLocation(restaurantId, payload)
      const updatedRestaurant = res?.data?.data?.restaurant || null
      if (updatedRestaurant) {
        setRestaurant((prev) => ({ ...(prev || {}), ...updatedRestaurant }))
      }
      alert("Restaurant location updated successfully")
    } catch (e) {
      alert(e?.response?.data?.message || "Failed to update restaurant location")
    } finally {
      setSavingLocation(false)
    }
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center justify-between gap-4 mb-6">
          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate("/admin/food/restaurants")}
              className="p-2 rounded-lg bg-white border border-slate-200 hover:bg-slate-50"
              title="Back"
            >
              <ArrowLeft className="w-4 h-4 text-slate-700" />
            </button>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">Edit Restaurant</h1>
              <p className="text-sm text-slate-500">
                {restaurant?.name || restaurant?.restaurantName || restaurantId}
              </p>
            </div>
          </div>
          {restaurantId && (
            <Button
              type="button"
              variant="outline"
              disabled={loggingOut}
              onClick={handleLogoutAllDevices}
              title="The restaurant can be signed in on up to 5 phones. This signs every one of them out."
            >
              {loggingOut ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
              Log out all devices
            </Button>
          )}
        </div>

        {loading ? (
          <div className="bg-white rounded-xl border border-slate-200 p-10 flex items-center justify-center gap-2 text-slate-600">
            <Loader2 className="w-4 h-4 animate-spin" />
            Loading...
          </div>
        ) : error ? (
          <div className="bg-white rounded-xl border border-slate-200 p-6">
            <p className="text-red-600 text-sm">{error}</p>
          </div>
        ) : (
          <div className="space-y-6">
            <section className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center justify-between gap-3 mb-4">
                <h2 className="text-lg font-semibold text-slate-900">Basic Details</h2>
                <Button onClick={handleSaveDetails} disabled={savingDetails}>
                  {savingDetails ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Saving...
                    </span>
                  ) : (
                    "Save Details"
                  )}
                </Button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <Label>Restaurant Name</Label>
                  <Input value={detailsForm.name} onChange={(e) => setDetailsForm((p) => ({ ...p, name: e.target.value }))} />
                </div>
                <div>
                  <Label>Pure Veg</Label>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailsForm((p) => ({ ...p, pureVegRestaurant: true }))}
                      className={`px-3 py-1.5 text-xs rounded-full border ${
                        detailsForm.pureVegRestaurant === true
                          ? "bg-green-600 text-white border-green-600"
                          : "bg-white text-slate-700 border-slate-300"
                      }`}
                    >
                      Yes
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailsForm((p) => ({ ...p, pureVegRestaurant: false }))}
                      className={`px-3 py-1.5 text-xs rounded-full border ${
                        detailsForm.pureVegRestaurant === false
                          ? "bg-slate-900 text-white border-slate-900"
                          : "bg-white text-slate-700 border-slate-300"
                      }`}
                    >
                      No
                    </button>
                  </div>
                </div>
                <div>
                  <Label>Primary Email</Label>
                  <Input value={detailsForm.email} onChange={(e) => setDetailsForm((p) => ({ ...p, email: e.target.value }))} />
                </div>
                <div>
                  <Label>Owner Name</Label>
                  <Input value={detailsForm.ownerName} onChange={(e) => setDetailsForm((p) => ({ ...p, ownerName: e.target.value }))} />
                </div>
                <div>
                  <Label>Owner Email</Label>
                  <Input value={detailsForm.ownerEmail} onChange={(e) => setDetailsForm((p) => ({ ...p, ownerEmail: e.target.value }))} />
                </div>
                <div>
                  <Label>Owner Phone</Label>
                  <Input inputMode="numeric" maxLength={10} value={detailsForm.ownerPhone} onChange={(e) => setDetailsForm((p) => ({ ...p, ownerPhone: e.target.value.replace(/\D/g, "").slice(0, 10) }))} />
                </div>
                <div>
                  <Label>Primary Contact Number</Label>
                  <Input inputMode="numeric" maxLength={10} value={detailsForm.primaryContactNumber} onChange={(e) => setDetailsForm((p) => ({ ...p, primaryContactNumber: e.target.value.replace(/\D/g, "").slice(0, 10) }))} />
                </div>
                <div className="md:col-span-2">
                  <Label>Cuisines (up to 3)</Label>
                  <div className="mt-1">
                    <CuisinePicker
                      value={detailsForm.cuisines}
                      onChange={(cuisines) => setDetailsForm((p) => ({ ...p, cuisines }))}
                      max={3}
                    />
                  </div>
                </div>
                <div>
                  <Label>Estimated Delivery Time (minutes)</Label>
                  <Input
                    type="number"
                    value={detailsForm.estimatedDeliveryTimeMinutes}
                    onChange={(e) => setDetailsForm((p) => ({ ...p, estimatedDeliveryTimeMinutes: e.target.value }))}
                  />
                </div>
                <div>
                  <Label>Offer</Label>
                  <Input value={detailsForm.offer} onChange={(e) => setDetailsForm((p) => ({ ...p, offer: e.target.value }))} />
                </div>
                <div>
                  <Label>Packing charge per order (₹)</Label>
                  <Input
                    type="number"
                    min="0"
                    max="500"
                    step="0.01"
                    placeholder="0"
                    value={detailsForm.packagingCharge}
                    onChange={(e) => setDetailsForm((p) => ({ ...p, packagingCharge: e.target.value }))}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Added once to every order&apos;s bill and paid to the restaurant. Blank or 0 = no packing charge.
                  </p>
                </div>
                <div className="md:col-span-2">
                  <Label>Highlight Tags</Label>
                  <HighlightBadgeMultiSelect
                    value={detailsForm.highlightBadges}
                    onChange={(keys) => setDetailsForm((p) => ({ ...p, highlightBadges: keys }))}
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Shown on the restaurant's card in the app. Manage all tags in Restaurant Settings.
                  </p>
                </div>
                <p className="md:col-span-2 text-xs text-slate-500">
                  Aadhaar, PAN, GST, FSSAI, bank details and delivery radius are in
                  &ldquo;Licences, Tax &amp; Bank Details&rdquo; below.
                </p>
              </div>
            </section>

            {/* FSSAI, PAN, GST, bank account and their documents. Was only in the
                View popup of the Restaurants list, not on this page. */}
            {restaurant ? (
              <section className="bg-white rounded-xl border border-slate-200 p-6">
                <h2 className="text-lg font-semibold text-slate-900 mb-4">Licences, Tax &amp; Bank Details</h2>
                <RestaurantBusinessEditor
                  restaurant={restaurant}
                  onSaved={(updated) => {
                    if (updated) setRestaurant((prev) => ({ ...(prev || {}), ...updated }))
                  }}
                />
              </section>
            ) : null}

            <section className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center justify-between gap-3 mb-1">
                <h2 className="text-lg font-semibold text-slate-900">Media Images</h2>
                <Button onClick={handleSaveMedia} disabled={savingMedia || Boolean(uploadingMedia)}>
                  {savingMedia ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Saving...
                    </span>
                  ) : (
                    "Save Media"
                  )}
                </Button>
              </div>
              <p className="text-sm text-slate-500 mb-4">
                Uploads are staged here &mdash; nothing changes on the restaurant until you press Save Media.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <Label>Cover Image</Label>
                  <p className="text-xs text-slate-500 mt-1">
                    The hero image on the restaurant page. Replacing it also updates the page banner.
                  </p>
                  <div className="mt-2">
                    {mediaForm.coverImage ? (
                      <div className="relative w-full h-40 rounded-lg overflow-hidden border border-slate-200 bg-slate-50">
                        <img
                          src={mediaForm.coverImage}
                          alt="Restaurant cover"
                          className="w-full h-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => setMediaForm((p) => ({ ...p, coverImage: "" }))}
                          className="absolute top-2 right-2 p-1.5 rounded-md bg-white/90 hover:bg-white border border-slate-200"
                          title="Remove cover image"
                        >
                          <Trash2 className="w-4 h-4 text-red-600" />
                        </button>
                      </div>
                    ) : (
                      <div className="w-full h-40 rounded-lg border border-dashed border-slate-300 bg-slate-50 flex items-center justify-center text-sm text-slate-400">
                        No cover image
                      </div>
                    )}
                  </div>
                  <label className="mt-3 inline-flex items-center gap-2 px-3 py-2 rounded-md border border-slate-300 text-sm cursor-pointer hover:bg-slate-50">
                    {uploadingMedia === "cover" ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    {mediaForm.coverImage ? "Replace cover image" : "Upload cover image"}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={Boolean(uploadingMedia)}
                      onChange={(e) => {
                        handleCoverUpload(e.target.files?.[0])
                        e.target.value = ""
                      }}
                    />
                  </label>
                </div>

                <div>
                  <Label>
                    Premises Gallery ({mediaForm.galleryImages.length}/{MAX_GALLERY_IMAGES})
                  </Label>
                  <p className="text-xs text-slate-500 mt-1">
                    Shown to the delivery partner at pickup so they can identify the premises.
                  </p>
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {mediaForm.galleryImages.map((url) => (
                      <div
                        key={url}
                        className="relative h-24 rounded-lg overflow-hidden border border-slate-200 bg-slate-50"
                      >
                        <img src={url} alt="Premises" className="w-full h-full object-cover" />
                        <button
                          type="button"
                          onClick={() => handleRemoveGalleryImage(url)}
                          className="absolute top-1 right-1 p-1 rounded bg-white/90 hover:bg-white border border-slate-200"
                          title="Remove image"
                        >
                          <Trash2 className="w-3.5 h-3.5 text-red-600" />
                        </button>
                      </div>
                    ))}
                    {mediaForm.galleryImages.length === 0 && (
                      <div className="col-span-3 h-24 rounded-lg border border-dashed border-slate-300 bg-slate-50 flex items-center justify-center text-sm text-slate-400">
                        No gallery images
                      </div>
                    )}
                  </div>
                  <label
                    className={`mt-3 inline-flex items-center gap-2 px-3 py-2 rounded-md border border-slate-300 text-sm ${
                      mediaForm.galleryImages.length >= MAX_GALLERY_IMAGES
                        ? "opacity-50 cursor-not-allowed"
                        : "cursor-pointer hover:bg-slate-50"
                    }`}
                  >
                    {uploadingMedia === "gallery" ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    Add gallery images
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      disabled={
                        Boolean(uploadingMedia) ||
                        mediaForm.galleryImages.length >= MAX_GALLERY_IMAGES
                      }
                      onChange={(e) => {
                        handleGalleryUpload(e.target.files)
                        e.target.value = ""
                      }}
                    />
                  </label>
                </div>
              </div>

              {mediaForm.menuImages.length > 0 && (
                <div className="mt-6">
                  <Label>Menu Photos ({mediaForm.menuImages.length})</Label>
                  <p className="text-xs text-slate-500 mt-1">
                    Uploaded during onboarding. Read-only here.
                  </p>
                  <div className="mt-2 grid grid-cols-3 md:grid-cols-6 gap-2">
                    {mediaForm.menuImages.map((url) => (
                      <div
                        key={url}
                        className="h-24 rounded-lg overflow-hidden border border-slate-200 bg-slate-50"
                      >
                        <img src={url} alt="Menu" className="w-full h-full object-cover" />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <RestaurantVideos restaurantId={restaurantId} />
            </section>

            <RestaurantMustTry restaurantId={restaurantId} />

            <RestaurantOpeningHours restaurantId={restaurantId} />

            <section className="bg-white rounded-xl border border-slate-200 p-6">
              <div className="flex items-center justify-between gap-3 mb-4">
                <div>
                  <h2 className="text-lg font-semibold text-slate-900">Location</h2>
                  {currentZoneLabel ? (
                    <p className="text-xs text-slate-500 mt-1">Current Zone: {currentZoneLabel}</p>
                  ) : null}
                </div>
                <Button onClick={handleSaveLocation} disabled={savingLocation}>
                  {savingLocation ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Saving...
                    </span>
                  ) : (
                    "Save Location"
                  )}
                </Button>
              </div>

              {locationError ? (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                  {locationError}
                </div>
              ) : null}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="md:col-span-2">
                  <Label>Service Zone</Label>
                  <select
                    value={locationForm.zoneId || ""}
                    onChange={(e) => setLocationForm((p) => ({ ...p, zoneId: e.target.value }))}
                    className="mt-1 h-10 w-full rounded-md border border-input bg-white px-3 text-sm"
                    disabled={zonesLoading}
                  >
                    <option value="">{zonesLoading ? "Loading zones..." : "Select a zone"}</option>
                    {zones.map((z) => {
                      const zid = normalizeZoneId(z?._id || z?.id)
                      const label = z?.name || z?.zoneName || zid
                      return (
                        <option key={zid} value={zid}>
                          {label}
                        </option>
                      )
                    })}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <Label>Search location</Label>
                  <Input
                    ref={locationSearchInputRef}
                    placeholder="Start typing your restaurant address..."
                    className="mt-1 bg-white text-sm text-black! dark:text-white! placeholder:text-gray-500 dark:placeholder:text-gray-400 caret-black dark:caret-white"
                    style={{ color: "#000", WebkitTextFillColor: "#000" }}
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Select a suggestion from the dropdown to fill address + coordinates, or drop the pin on the map.
                  </p>
                </div>

                <div className="md:col-span-2">
                  <LocationPinMap
                    latitude={locationForm.latitude}
                    longitude={locationForm.longitude}
                    onChange={(spot) =>
                      setLocationForm((prev) => ({
                        ...prev,
                        latitude: spot.latitude,
                        longitude: spot.longitude,
                        ...(spot.formattedAddress ? { formattedAddress: spot.formattedAddress, addressLine1: spot.formattedAddress } : {}),
                        ...(spot.area ? { area: spot.area } : {}),
                        ...(spot.city ? { city: spot.city } : {}),
                        ...(spot.state ? { state: spot.state } : {}),
                        ...(spot.pincode ? { pincode: spot.pincode } : {}),
                      }))
                    }
                  />
                </div>

                <div className="md:col-span-2">
                  <Label>Formatted Address</Label>
                  <Input value={locationForm.formattedAddress} readOnly className="mt-1 bg-slate-50" />
                </div>
                <div>
                  <Label>Area</Label>
                  <Input value={locationForm.area} readOnly className="mt-1 bg-slate-50" />
                </div>
                <div>
                  <Label>City</Label>
                  <Input value={locationForm.city} readOnly className="mt-1 bg-slate-50" />
                </div>
                <div>
                  <Label>State</Label>
                  <Input value={locationForm.state} readOnly className="mt-1 bg-slate-50" />
                </div>
                <div>
                  <Label>Pincode</Label>
                  <Input value={locationForm.pincode} readOnly className="mt-1 bg-slate-50" />
                </div>
                <div className="md:col-span-2">
                  <Label>Landmark</Label>
                  <Input
                    value={locationForm.landmark}
                    onChange={(e) => setLocationForm((p) => ({ ...p, landmark: e.target.value }))}
                    className="mt-1"
                  />
                </div>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  )
}

