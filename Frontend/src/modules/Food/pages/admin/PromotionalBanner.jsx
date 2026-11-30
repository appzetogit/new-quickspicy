import { useEffect, useState, useCallback } from "react"
import { Edit, Upload, Info, Trash2, Plus, Calendar, Link as LinkIcon, Save, X, Loader2, Image as ImageIcon } from "lucide-react"
import api from "@food/api"
import { resolveMediaUrl } from "../../../../shared/utils/mediaUrl.js"
import ImageCropDialog from "@food/components/admin/ImageCropDialog"
import { toDayInput } from "@food/utils/dayInput"

/** The app shows promotional banners at 5:3 (promo_banner_carousel.dart). */
const BANNER_ASPECT = 5 / 3
/** Matches the server's MAX_VIDEO_BYTES (12MB). */
const MAX_VIDEO_BYTES = 12 * 1024 * 1024
/** GIFs have no limit of their own, only the server's 25MB cap on any upload. */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

const debugError = (...args) => {}

export default function PromotionalBanner() {
  const [banners, setBanners] = useState([])
  const [restaurants, setRestaurants] = useState([])
  const [zones, setZones] = useState([])
  // A city or zone picked in the header hides other cities' banners.
  const cityPicked = (() => {
    try { return Boolean(localStorage.getItem("admin_zone_filter")) } catch { return false }
  })()
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [showAddModal, setShowAddModal] = useState(false)
  const [editingBanner, setEditingBanner] = useState(null)
  // The picked image, waiting to be cropped to the banner shape.
  const [cropFile, setCropFile] = useState(null)
  // What the crop is for: the banner itself, or a video banner's poster.
  const [cropFor, setCropFor] = useState("file")

  const [formData, setFormData] = useState({
    title: "",
    ctaLink: "",
    restaurantId: "",
    zoneId: "",
    placement: "home",
    startDate: "",
    endDate: "",
    file: null,
    preview: null,
    // image | gif | video
    mediaType: "image",
    poster: null,
    posterPreview: null
  })

  // Get today's date for validation
  const today = new Date().toISOString().split('T')[0]

  const fetchZones = useCallback(async () => {
    try {
      const response = await api.get("/food/admin/zones")
      if (response.data?.success) {
        setZones(response.data.data?.zones || [])
      }
    } catch (error) {
      debugError("Failed to fetch zones:", error)
    }
  }, [])

  const fetchRestaurants = useCallback(async () => {
    try {
      const response = await api.get("/food/admin/restaurants", { params: { limit: 1000, status: 'approved' } })
      if (response.data?.success) {
        setRestaurants(response.data.data?.restaurants || [])
      }
    } catch (error) {
      debugError("Failed to fetch restaurants:", error)
    }
  }, [])

  const fetchBanners = useCallback(async () => {
    try {
      setLoading(true)
      const response = await api.get("/food/hero-banners/home-promotion")
      if (response.data?.success) {
        setBanners(response.data.banners || [])
      }
    } catch (error) {
      debugError("Failed to fetch banners:", error)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchBanners()
    fetchRestaurants()
    fetchZones()
  }, [fetchBanners, fetchRestaurants, fetchZones])

  // Still images are cropped to the shape the app shows. A GIF or a video is
  // used as it is: cropping goes through a canvas, which would flatten a GIF
  // to one frame and cannot cut a video at all.
  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    const type = String(file.type || "").toLowerCase()
    if (type === "video/mp4" || type === "video/webm") {
      if (file.size > MAX_VIDEO_BYTES) {
        alert("Video must be 12MB or less")
        return
      }
      setFormData(prev => ({ ...prev, file, mediaType: "video", poster: null, posterPreview: null, preview: URL.createObjectURL(file) }))
      return
    }
    if (type.startsWith("video/")) {
      alert("Only MP4 or WebM videos play in the app. Convert the video and try again.")
      return
    }
    if (type === "image/gif") {
      if (file.size > MAX_UPLOAD_BYTES) {
        alert("That GIF is over the 25MB upload limit")
        return
      }
      setFormData(prev => ({ ...prev, file, mediaType: "gif", poster: null, posterPreview: null, preview: URL.createObjectURL(file) }))
      return
    }
    if (!type.startsWith("image/")) {
      alert("Choose an image (JPEG, PNG, WebP), a GIF, or an MP4 / WebM video")
      return
    }
    setCropFor("file")
    setCropFile(file)
  }

  // A video banner's optional poster: the still shown before the video plays.
  const handlePosterChange = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    if (!String(file.type || "").startsWith("image/") || file.type === "image/gif") {
      alert("The poster must be a still image (JPEG, PNG or WebP)")
      return
    }
    setCropFor("poster")
    setCropFile(file)
  }

  const handleCropped = (file) => {
    setCropFile(null)
    if (file.size > 2 * 1024 * 1024) {
      alert("Image size must be 2MB or less")
      return
    }
    if (cropFor === "poster") {
      setFormData(prev => ({ ...prev, poster: file, posterPreview: URL.createObjectURL(file) }))
      return
    }
    setFormData(prev => ({
      ...prev,
      file,
      mediaType: "image",
      poster: null,
      posterPreview: null,
      preview: URL.createObjectURL(file)
    }))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!formData.file && !editingBanner) {
      alert("Please select a banner image, GIF or video")
      return
    }

    const todayAtMidnight = new Date(today)
    todayAtMidnight.setHours(0, 0, 0, 0)

    if (formData.startDate) {
      const startAt = new Date(formData.startDate)
      startAt.setHours(0, 0, 0, 0)
      if (startAt < todayAtMidnight) {
        alert("Start Date cannot be in the past")
        return
      }
    }

    if (formData.endDate) {
      const endAt = new Date(formData.endDate)
      endAt.setHours(0, 0, 0, 0)
      if (endAt < todayAtMidnight) {
        alert("End Date cannot be in the past")
        return
      }
    }

    if (formData.startDate && formData.endDate) {
      const startAt = new Date(formData.startDate)
      startAt.setHours(0, 0, 0, 0)
      const endAt = new Date(formData.endDate)
      endAt.setHours(0, 0, 0, 0)
      if (endAt < startAt) {
        alert("End Date cannot be earlier than Start Date")
        return
      }
    }

    try {
      setSubmitting(true)
      const data = new FormData()
      if (formData.file) data.append("file", formData.file)
      if (formData.mediaType === "video" && formData.poster) data.append("poster", formData.poster)
      data.append("title", formData.title)
      data.append("ctaLink", formData.ctaLink)
      // The server stores the restaurant by id and builds the link from it,
      // so renaming the restaurant cannot break the banner.
      data.append("restaurantId", formData.restaurantId || "")
      data.append("placement", formData.placement || "home")
      if (formData.zoneId) data.append("zoneId", formData.zoneId)
      if (formData.startDate) data.append("startDate", formData.startDate)
      if (formData.endDate) data.append("endDate", formData.endDate)

      let res
      if (editingBanner) {
        res = await api.patch(`/food/hero-banners/home-promotion/${editingBanner._id}`, {
          title: formData.title,
          ctaLink: formData.ctaLink,
          restaurantId: formData.restaurantId || "",
          placement: formData.placement || "home",
          zoneId: formData.zoneId || null,
          startDate: formData.startDate || null,
          endDate: formData.endDate || null
        })
      } else {
        res = await api.post("/food/hero-banners/home-promotion", data)
      }

      if (res.data?.success) {
        fetchBanners()
        resetForm()
        setShowAddModal(false)
        setEditingBanner(null)
      }
    } catch (error) {
      alert(error?.response?.data?.message || "Failed to save banner")
      debugError(error)
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleStatus = async (id, currentStatus) => {
    try {
      const res = await api.patch(`/food/hero-banners/home-promotion/${id}/status`, { isActive: !currentStatus })
      if (res.data?.success) {
        setBanners(prev => prev.map(b => b._id === id ? { ...b, isActive: !currentStatus } : b))
      }
    } catch (error) {
      debugError(error)
    }
  }

  const handleDelete = async (id) => {
    if (!window.confirm("Are you sure you want to delete this banner?")) return
    try {
      const res = await api.delete(`/food/hero-banners/home-promotion/${id}`)
      if (res.data?.success) {
        setBanners(prev => prev.filter(b => b._id !== id))
      }
    } catch (error) {
      debugError(error)
    }
  }

  const resetForm = () => {
    setFormData({
      title: "",
      ctaLink: "",
      restaurantId: "",
      zoneId: "",
      placement: "home",
      startDate: "",
      endDate: "",
      file: null,
      preview: null,
      mediaType: "image",
      poster: null,
      posterPreview: null
    })
  }

  const openEdit = (banner) => {
    setEditingBanner(banner)
    
    setFormData({
      title: banner.title || "",
      ctaLink: banner.ctaLink || "",
      restaurantId: banner.restaurantId || "",
      zoneId: banner.zoneId?._id || banner.zoneId || "",
      placement: banner.placement || "home",
      startDate: toDayInput(banner.startDate),
      endDate: toDayInput(banner.endDate),
      file: null,
      mediaType: banner.mediaType || "image",
      preview: resolveMediaUrl(banner.mediaType === "video" ? banner.videoUrl : banner.imageUrl),
      poster: null,
      posterPreview: null
    })
    setShowAddModal(true)
  }

  const handleRestaurantChange = (id) => {
    const restaurant = restaurants.find(r => r._id === id);
    
    if (restaurant) {
      // By id: a link built from the name broke when the restaurant was renamed.
      setFormData(prev => ({
        ...prev,
        restaurantId: id,
        ctaLink: `/food/user/restaurants/${id}`
      }))
    } else {
      setFormData(prev => ({...prev, restaurantId: ""}))
    }
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <ImageCropDialog
        file={cropFile}
        aspect={BANNER_ASPECT}
        title={cropFor === "poster" ? "Crop poster" : "Crop banner"}
        outputWidth={1200}
        onDone={handleCropped}
        onCancel={() => setCropFile(null)}
      />
      <div className="max-w-6xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-blue-600 rounded-xl shadow-lg shadow-blue-200">
              <Plus className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900 leading-tight">Home Promotion Banners</h1>
              <p className="text-slate-500 text-sm mt-0.5">Manage sliding banners visible below pure veg/99 options</p>
            </div>
          </div>
          <button
            onClick={() => { resetForm(); setEditingBanner(null); setShowAddModal(true); }}
            className="flex items-center justify-center gap-2 px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl transition-all shadow-md active:scale-95 font-semibold text-sm"
          >
            <Plus className="w-4 h-4" />
            <span>Add New Banner</span>
          </button>
        </div>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-20 gap-4">
            <Loader2 className="w-10 h-10 text-blue-600 animate-spin" />
            <p className="text-slate-500 font-medium">Fetching your banners...</p>
          </div>
        ) : banners.length === 0 ? (
          <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-12 text-center">
            <div className="bg-slate-50 w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-4">
              <Upload className="w-10 h-10 text-slate-300" />
            </div>
            <h3 className="text-lg font-bold text-slate-900 mb-2">{cityPicked ? "No banners for this city" : "No Banners Found"}</h3>
            <p className="text-slate-500 max-w-xs mx-auto mb-6">
              {cityPicked
                ? "Banners set to other cities are hidden by the city picked at the top. Pick All cities to see them."
                : "Create your first promotional banner to start attracting customers."}
            </p>
            <button
               onClick={() => { resetForm(); setEditingBanner(null); setShowAddModal(true); }}
               className="text-blue-600 font-bold hover:underline"
            >
              Add your first banner now
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {banners.map((banner) => (
              <div key={banner._id} className="bg-white rounded-2xl overflow-hidden border border-slate-200 shadow-sm hover:shadow-md transition-shadow group">
                <div className="relative aspect-[5/3] bg-slate-100 overflow-hidden">
                  {banner.mediaType === "video" && banner.videoUrl ? (
                    <video
                      src={resolveMediaUrl(banner.videoUrl) || undefined}
                      poster={banner.imageUrl !== banner.videoUrl ? resolveMediaUrl(banner.imageUrl) || undefined : undefined}
                      muted loop autoPlay playsInline
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <img src={resolveMediaUrl(banner.imageUrl) || undefined} alt={banner.title} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110" />
                  )}
                  {(banner.mediaType === "video" || banner.mediaType === "gif") && (
                    <span className="absolute top-2 left-2 px-2 py-0.5 rounded-md bg-black/60 text-white text-[10px] font-bold uppercase tracking-wider">
                      {banner.mediaType}
                    </span>
                  )}
                  <div className="absolute top-2 right-2 flex gap-2">
                    <button 
                      onClick={() => openEdit(banner)}
                      className="p-2 bg-white/90 backdrop-blur-md rounded-lg shadow-sm hover:bg-white text-slate-700 transition-colors"
                    >
                      <Edit className="w-4 h-4" />
                    </button>
                    <button 
                      onClick={() => handleDelete(banner._id)}
                      className="p-2 bg-red-500/90 backdrop-blur-md rounded-lg shadow-sm hover:bg-red-500 text-white transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="absolute bottom-2 left-2">
                    <button
                      onClick={() => handleToggleStatus(banner._id, banner.isActive)}
                      className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider backdrop-blur-md transition-all ${
                        banner.isActive 
                          ? "bg-green-500/90 text-white" 
                          : "bg-slate-500/90 text-white"
                      }`}
                    >
                      {banner.isActive ? "Active" : "Paused"}
                    </button>
                  </div>
                </div>
                <div className="p-4">
                  <h3 className="font-bold text-slate-900 truncate mb-1">{banner.title || "Untitled Banner"}</h3>
                  <div className="text-[11px] font-semibold text-slate-500">
                    {banner.placement === "tracking" ? "Order tracking page" : "Home"}
                    {" · "}
                    {zones.find(z => (z._id || z.id) === (banner.zoneId?._id || banner.zoneId))?.name || (banner.zoneId ? "One zone" : "Every zone")}
                  </div>
                  <div className="space-y-1.5 mt-3">
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <LinkIcon className="w-3.5 h-3.5" />
                      <span className="truncate">{banner.restaurantName || banner.ctaLink || "No link attached"}</span>
                    </div>
                    {banner.restaurantLinkBroken && (
                      <div className="text-xs font-semibold text-red-600">
                        Restaurant link is broken: that restaurant no longer exists or was renamed. Edit the banner and pick the restaurant again.
                      </div>
                    )}
                    {(banner.startDate || banner.endDate) && (
                      <div className="flex items-center gap-2 text-xs text-slate-500">
                        <Calendar className="w-3.5 h-3.5" />
                        <span>
                          {banner.startDate ? new Date(banner.startDate).toLocaleDateString() : 'Start'} 
                          {' - '} 
                          {banner.endDate ? new Date(banner.endDate).toLocaleDateString() : 'End'}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {showAddModal && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
            <div className="bg-white rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl animate-in zoom-in-95 duration-200">
              <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
                <h3 className="text-xl font-bold text-slate-900">{editingBanner ? 'Edit Banner' : 'New Promotional Banner'}</h3>
                <button onClick={() => setShowAddModal(false)} className="p-2 hover:bg-slate-100 rounded-full text-slate-400">
                  <X className="w-5 h-5" />
                </button>
              </div>
              
              <form onSubmit={handleSubmit} className="p-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-4">
                    <label className="block text-sm font-semibold text-slate-700">Banner image, GIF or video</label>
                    <div className="relative aspect-[5/3] rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50 flex flex-col items-center justify-center overflow-hidden group cursor-pointer hover:border-blue-400 transition-colors">
                      {formData.preview ? (
                        <>
                          {formData.mediaType === "video" ? (
                            <video src={formData.preview} poster={formData.posterPreview || undefined} muted loop autoPlay playsInline className="w-full h-full object-cover" />
                          ) : (
                            <img src={formData.preview} className="w-full h-full object-cover" />
                          )}
                          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                            <Upload className="w-8 h-8 text-white" />
                          </div>
                        </>
                      ) : (
                        <div className="text-center p-4">
                          <ImageIcon className="w-10 h-10 text-slate-300 mx-auto mb-2" />
                          <p className="text-[10px] text-slate-400 font-medium uppercase tracking-widest">Upload image, GIF or video · 5:3</p>
                        </div>
                      )}
                      {!editingBanner && (
                        <input type="file" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" onChange={handleFileChange} className="absolute inset-0 opacity-0 cursor-pointer" />
                      )}
                    </div>
                    <p className="text-[10px] text-slate-400">
                      {editingBanner
                        ? "To change the picture or video, add a new banner and delete this one."
                        : "Image: JPEG, PNG or WebP, max 2MB, cropped to 5:3. GIF: any size up to the 25MB upload limit. Video: MP4 or WebM, max 12MB. Make GIFs and videos 5:3 (e.g. 1200×720); they are not cropped."}
                    </p>
                    {!editingBanner && formData.mediaType === "video" && (
                      <div className="flex items-center gap-3">
                        <label className="relative px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 cursor-pointer hover:border-blue-400">
                          {formData.poster ? "Change poster image" : "Add poster image (optional)"}
                          <input type="file" accept="image/jpeg,image/png,image/webp" onChange={handlePosterChange} className="absolute inset-0 opacity-0 cursor-pointer" />
                        </label>
                        {formData.posterPreview && <img src={formData.posterPreview} className="h-10 aspect-[5/3] object-cover rounded" />}
                      </div>
                    )}
                  </div>

                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-1.5">Banner Title</label>
                      <input 
                        type="text" 
                        value={formData.title}
                        onChange={e => setFormData(p => ({...p, title: e.target.value}))}
                        placeholder="e.g. Summer Special"
                        className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-1.5">Show on</label>
                      <select
                        value={formData.placement}
                        onChange={(e) => setFormData(p => ({...p, placement: e.target.value}))}
                        className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm appearance-none"
                      >
                        <option value="home">Home</option>
                        <option value="tracking">Order tracking page (paid ad)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-1.5">Zone (blank = every zone)</label>
                      <select
                        value={formData.zoneId}
                        onChange={(e) => setFormData(p => ({...p, zoneId: e.target.value, restaurantId: ""}))}
                        className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm appearance-none"
                      >
                        <option value="">Every zone</option>
                        {zones.map(z => (
                          <option key={z._id} value={z._id}>{z.name || z.zoneName}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-1.5">Link to Restaurant (Optional)</label>
                      <select
                        value={formData.restaurantId}
                        onChange={(e) => handleRestaurantChange(e.target.value)}
                        className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm appearance-none"
                      >
                        <option value="">Select a restaurant...</option>
                        {restaurants
                          .filter(r => !formData.zoneId || (r.zoneId?._id || r.zoneId) === formData.zoneId)
                          .map(r => (
                            <option key={r._id} value={r._id}>{r.restaurantName}</option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-1.5">CTA Link / Slug</label>
                      <input 
                        type="text" 
                        value={formData.ctaLink}
                        onChange={e => setFormData(p => ({...p, ctaLink: e.target.value, restaurantId: ""}))}
                        placeholder="e.g. burgers-king or /food/offers"
                        className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm"
                      />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4 mt-6 pt-6 border-t border-slate-100">
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-1.5">Start Date</label>
                    <input
                      type="date"
                      value={formData.startDate}
                      min={today}
                      onChange={e => setFormData(p => ({...p, startDate: e.target.value, ...(e.target.value && !p.endDate) && { endDate: '' }}))}
                      className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-1.5">End Date</label>
                    <input
                      type="date"
                      value={formData.endDate}
                      min={formData.startDate || today}
                      onChange={e => setFormData(p => ({...p, endDate: e.target.value}))}
                      className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all text-sm"
                    />
                  </div>
                </div>

                <div className="flex items-center flex-col sm:flex-row justify-end gap-3 mt-8">
                  <button
                    type="button"
                    onClick={() => setShowAddModal(false)}
                    className="w-full sm:w-auto px-6 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-100 rounded-xl transition-all"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full sm:w-auto px-10 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl shadow-lg shadow-blue-200 font-bold transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {submitting ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Save className="w-4 h-4" />
                    )}
                    <span>{editingBanner ? 'Update Banner' : 'Publish Banner'}</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
