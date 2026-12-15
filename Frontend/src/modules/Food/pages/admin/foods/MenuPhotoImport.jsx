import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { ArrowLeft, Camera, ExternalLink, ImageOff, Loader2, Plus, RefreshCw, Search, Sparkles, Trash2, Upload, X, CheckCircle2, AlertTriangle } from "lucide-react"
import { toast } from "sonner"
import { adminAPI, uploadAPI } from "@food/api"
import { resolveMediaUrl } from "@/shared/utils/mediaUrl"

/**
 * Menu upload by photo (client list #48).
 *
 * 1. Pick the restaurant and up to six photos of its menu.
 * 2. "Read menu": Google Gemini reads them into a draft (nothing is saved).
 * 3. Review every dish (section, name, veg / non-veg, price or sizes) and
 *    untick what should not be added.
 *    A photo is looked for each dish (Pexels, then Google), a few at a time;
 *    a Google one is only used once the admin has checked its source. Own
 *    photos can be uploaded. Add-ons read off the menu are listed below.
 * 4. "Save": the ticked dishes go live, through the same rules as the Excel
 *    bulk upload; a dish with the same name as one on the menu is updated.
 */

const MAX_PHOTOS = 6
const PHOTO_BATCH = 4
const FOOD_TYPES = ["Veg", "Egg", "Non-Veg"]

/** Shrinks a photo to 2000 px JPEG before upload: faster, and cheaper to read. */
const shrinkPhoto = (file) =>
  new Promise((resolve) => {
    if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.type)) return resolve(file)
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, 2000 / Math.max(img.width, img.height))
      if (scale === 1 && file.size < 2.5 * 1024 * 1024) {
        URL.revokeObjectURL(url)
        return resolve(file)
      }
      const canvas = document.createElement("canvas")
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#fff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      canvas.toBlob(
        (blob) => {
          URL.revokeObjectURL(url)
          resolve(blob ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file)
        },
        "image/jpeg",
        0.85,
      )
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(file)
    }
    img.src = url
  })

const errorText = (error, fallback) =>
  error?.response?.data?.message || (error?.code === "ECONNABORTED" ? "Reading took too long. Try fewer photos." : fallback)

/** The photo that will be saved: a Google one counts only once its licence was checked. */
const photoToSave = (it) => (it.photo && !it.photo.needsLicenceCheck ? it.photo : null)

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : word === "dish" ? "es" : "s"}`

/** One dish's photo: what was found, where it is from, and the ways to change it. */
function DishPhoto({ item, canSearch, busy, onFind, onUpload, onChange }) {
  const { photo, photoState, photoNote } = item
  const shown = photo?.url || item.existingImage
  const link = "inline-flex items-center gap-1 text-[11px] text-violet-700 hover:underline disabled:opacity-50"
  return (
    <div className="w-36 space-y-1">
      <div className={`relative flex h-20 w-28 items-center justify-center overflow-hidden rounded-md border bg-slate-50 text-slate-400 ${photo?.needsLicenceCheck ? "border-amber-400" : "border-slate-200"}`}>
        {photoState === "searching" ? (
          <Loader2 className="h-5 w-5 animate-spin" aria-label="Looking for a photo" />
        ) : shown ? (
          <img src={resolveMediaUrl(shown)} alt={item.name} className={`h-full w-full object-cover ${photo?.needsLicenceCheck ? "opacity-60" : ""}`} />
        ) : (
          <ImageOff className="h-5 w-5" aria-label="No photo" />
        )}
        {photo && (
          <button type="button" onClick={() => onChange({ photo: null, photoNote: "" })} className="absolute right-1 top-1 rounded-full bg-white/90 p-0.5 text-slate-700 shadow" aria-label={`Remove the photo of ${item.name}`}>
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      {!photo && item.existingImage && <p className="text-[11px] text-slate-400">Its current photo stays</p>}
      {photo && photo.source !== "upload" && (
        <a href={photo.pageUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-[11px] text-slate-500 hover:underline" title={photo.licence}>
          <ExternalLink className="h-3 w-3 shrink-0" />
          <span className="truncate">{photo.source === "pexels" ? `${photo.credit || "Photo"} on Pexels` : photo.credit || "Source"}</span>
        </a>
      )}
      {photo?.needsLicenceCheck && (
        <div className="space-y-1">
          <p className="text-[11px] text-amber-700">From Google. Open the source and check it may be used for business.</p>
          <button type="button" onClick={() => onChange({ photo: { ...photo, needsLicenceCheck: false } })} className="rounded bg-amber-500 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-600">
            Checked, use it
          </button>
        </div>
      )}
      {photoNote && !photo && <p className="text-[11px] text-slate-500">{photoNote}</p>}
      <div className="flex flex-wrap gap-x-2">
        {canSearch && photoState !== "searching" && (
          <button type="button" onClick={onFind} disabled={busy} className={link}>
            {photo ? <RefreshCw className="h-3 w-3" /> : <Search className="h-3 w-3" />} {photo ? "Another" : "Find"}
          </button>
        )}
        <label className={`${link} cursor-pointer`}>
          <Upload className="h-3 w-3" /> Upload
          <input type="file" accept="image/*" className="hidden" aria-label={`Upload a photo of ${item.name}`} onChange={(e) => { onUpload(e.target.files?.[0]); e.target.value = "" }} />
        </label>
      </div>
    </div>
  )
}

const input = "w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:border-violet-500 focus:outline-none"

const PlaceChip = ({ label, onRemove }) => (
  <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-xs text-violet-800">
    {label}
    <button type="button" onClick={onRemove} aria-label={`Remove ${label}`}>
      <X className="h-3 w-3" />
    </button>
  </span>
)

export default function MenuPhotoImport() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [restaurants, setRestaurants] = useState([])
  const [restaurantId, setRestaurantId] = useState(params.get("restaurantId") || "")
  const [restaurantSearch, setRestaurantSearch] = useState("")
  const [photos, setPhotos] = useState([]) // { file, url }
  const [reading, setReading] = useState(false)
  const [draft, setDraft] = useState(null) // { notes, restaurant, items: [...] }
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState(null)
  const [finding, setFinding] = useState(null) // { done, total } while photos are looked for
  const searchRun = useRef(0) // a new number stops the search in progress
  const seenPages = useRef(new Set()) // photos already offered, so none is used twice

  useEffect(() => {
    adminAPI
      .getRestaurants({ limit: 1000 })
      .then((res) => {
        const list = res?.data?.data?.restaurants || res?.data?.restaurants || []
        setRestaurants(
          list
            .map((r) => ({ id: String(r.id || r._id || ""), name: r.restaurantName || r.name || "Restaurant", pureVeg: r.pureVegRestaurant === true }))
            .filter((r) => r.id)
            .sort((a, b) => a.name.localeCompare(b.name)),
        )
      })
      .catch(() => setRestaurants([]))
  }, [])

  const stopSearch = () => {
    searchRun.current += 1
    setFinding(null)
    setDraft((d) => d && { ...d, items: d.items.map((it) => (it.photoState === "searching" ? { ...it, photoState: "" } : it)) })
  }
  useEffect(() => () => { searchRun.current += 1 }, [])

  useEffect(() => () => photos.forEach((p) => URL.revokeObjectURL(p.url)), []) // eslint-disable-line react-hooks/exhaustive-deps

  const restaurant = restaurants.find((r) => r.id === restaurantId) || null
  const shownRestaurants = useMemo(() => {
    const q = restaurantSearch.trim().toLowerCase()
    return q ? restaurants.filter((r) => r.name.toLowerCase().includes(q)) : restaurants
  }, [restaurants, restaurantSearch])

  const addPhotos = async (fileList) => {
    const picked = Array.from(fileList || []).filter((f) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name))
    if (!picked.length) return
    const room = MAX_PHOTOS - photos.length
    if (picked.length > room) toast.warning(`Up to ${MAX_PHOTOS} photos at a time`)
    const shrunk = await Promise.all(picked.slice(0, Math.max(0, room)).map(shrinkPhoto))
    setPhotos((prev) => [...prev, ...shrunk.map((file) => ({ file, url: URL.createObjectURL(file) }))])
    stopSearch()
    setDraft(null)
    setResult(null)
  }

  const removePhoto = (index) => {
    setPhotos((prev) => {
      URL.revokeObjectURL(prev[index]?.url)
      return prev.filter((_, i) => i !== index)
    })
  }

  const readMenu = async () => {
    if (!restaurantId) return toast.error("Choose the restaurant first")
    if (!photos.length) return toast.error("Add at least one photo of the menu")
    stopSearch()
    setReading(true)
    setResult(null)
    try {
      const res = await adminAPI.scanMenuPhotos(restaurantId, photos.map((p) => p.file))
      const data = res?.data?.data || {}
      const items = (data.items || []).map((it, i) => ({ ...it, key: `${i}-${it.name}`, include: true }))
      // An add-on the menu does not place is left unticked until someone says where it goes.
      const addons = (data.addons || []).map((a, i) => ({ ...a, key: `addon-${i}`, allDishes: false, include: a.sections.length > 0 || a.dishes.length > 0 }))
      seenPages.current = new Set()
      setDraft({ ...data, items, addons })
      if (!items.length && !addons.length) toast.warning(data.notes || "No dishes were found in these photos")
      else toast.success(`Read ${plural(items.length, "dish")}${addons.length ? ` and ${plural(addons.length, "add-on")}` : ""}. Check them, then save.`)
      if (data.photoSearch && items.length) void findPhotos(items.filter((it) => !it.existingImage))
    } catch (error) {
      toast.error(errorText(error, "Could not read the menu"))
    } finally {
      setReading(false)
    }
  }

  const updateItem = (key, patch) =>
    setDraft((d) => ({ ...d, items: d.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) }))
  const updateAddon = (key, patch) =>
    setDraft((d) => ({ ...d, addons: d.addons.map((a) => (a.key === key ? { ...a, ...patch } : a)) }))

  /** Looks for photos a few dishes at a time, so they show up as they are found. */
  const findPhotos = async (dishes) => {
    if (!dishes.length) return
    const run = ++searchRun.current
    const stopped = () => searchRun.current !== run
    const patchDish = (key, patch) =>
      setDraft((d) => d && { ...d, items: d.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) })
    setFinding({ done: 0, total: dishes.length })
    let found = 0
    let failure = ""
    for (let i = 0; i < dishes.length && !stopped(); i += PHOTO_BATCH) {
      const batch = dishes.slice(i, i + PHOTO_BATCH)
      batch.forEach((it) => patchDish(it.key, { photoState: "searching", photoNote: "" }))
      try {
        const res = await adminAPI.findDishPhotos(
          restaurantId,
          batch.map(({ key, name, category, foodType, description }) => ({ key, name, category, foodType, description })),
          [...seenPages.current],
        )
        if (stopped()) return
        const list = res?.data?.data?.photos || []
        list.forEach((r) => {
          if (r.photo) {
            found += 1
            seenPages.current.add(r.photo.pageUrl)
          }
          // Nothing better found: a photo it already had stays.
          patchDish(r.key, r.photo ? { photo: r.photo, photoState: "", photoNote: "" } : { photoState: "", photoNote: r.reason || "No suitable photo found" })
        })
        // Every one failed for a reason of its own (key refused, limit used up): more calls would too.
        if (list.length && list.every((r) => r.failed)) failure = list[0].reason
      } catch (error) {
        if (stopped()) return
        failure = errorText(error, "Photos could not be looked for")
        batch.forEach((it) => patchDish(it.key, { photoState: "", photoNote: "" }))
      }
      if (failure) break
      setFinding({ done: Math.min(dishes.length, i + PHOTO_BATCH), total: dishes.length })
    }
    if (stopped()) return
    setFinding(null)
    if (failure) toast.error(`Photo search stopped: ${failure}`)
    else if (dishes.length > 1) toast.success(`Found photos for ${found} of ${plural(dishes.length, "dish")}`)
    else if (!found) toast.warning("No suitable photo found")
  }

  const uploadPhoto = async (it, file) => {
    if (!file) return
    updateItem(it.key, { photoState: "searching", photoNote: "" })
    try {
      const res = await uploadAPI.uploadMedia(file, { folder: "foods" })
      const url = res?.data?.data?.url
      if (!url) throw new Error("no url")
      setDraft((d) => d && { ...d, items: d.items.map((x) => (x.key === it.key ? { ...x, photo: { url, source: "upload" }, photoState: "" } : x)) })
    } catch (error) {
      setDraft((d) => d && { ...d, items: d.items.map((x) => (x.key === it.key ? { ...x, photoState: "" } : x)) })
      toast.error(errorText(error, "The photo could not be uploaded"))
    }
  }

  const updateVariant = (key, index, patch) =>
    setDraft((d) => ({
      ...d,
      items: d.items.map((it) =>
        it.key === key ? { ...it, variants: it.variants.map((v, i) => (i === index ? { ...v, ...patch } : v)) } : it,
      ),
    }))
  const addVariant = (it) =>
    updateItem(it.key, {
      variants: it.variants.length
        ? [...it.variants, { name: "", price: "" }]
        : [{ name: "Half", price: it.price || "" }, { name: "Full", price: "" }],
      price: 0,
    })
  const removeVariant = (it, index) => {
    const variants = it.variants.filter((_, i) => i !== index)
    // One size left is just the price.
    if (variants.length === 1) updateItem(it.key, { variants: [], price: variants[0].price })
    else updateItem(it.key, { variants })
  }
  const setAll = (include) => setDraft((d) => ({ ...d, items: d.items.map((it) => ({ ...it, include })) }))

  const chosen = draft?.items.filter((it) => it.include) || []
  const chosenAddons = draft?.addons?.filter((a) => a.include) || []
  const placeable = draft ? [...draft.items, ...(draft.saved || [])] : [] // dishes an add-on can go on
  const withoutPhoto = chosen.filter((it) => !it.photo && !it.existingImage)
  const toCheck = chosen.filter((it) => it.photo?.needsLicenceCheck).length
  const sections = useMemo(() => [...new Set((draft?.items || []).map((it) => it.category).filter(Boolean))], [draft])

  const save = async () => {
    if (!chosen.length && !chosenAddons.length) return toast.error("Tick at least one dish to save")
    if (chosenAddons.some((a) => !a.allDishes && !a.sections.length && !a.dishes.length)) {
      return toast.error("Choose which dishes each ticked add-on goes with")
    }
    stopSearch()
    setSaving(true)
    try {
      const items = chosen.map((it) => ({
        category: it.category,
        name: it.name,
        description: it.description,
        foodType: it.foodType,
        price: it.variants.length ? 0 : Number(it.price) || 0,
        variants: it.variants.map((v) => ({ name: v.name, price: Number(v.price) || 0 })),
        imageUrl: photoToSave(it)?.url || "",
        imageCredit: photoToSave(it),
      }))
      const addons = chosenAddons.map(({ name, price, foodType, group, required, maxSelect, sections: inSections, dishes, allDishes }) => ({
        name, price, foodType, group, required, maxSelect, sections: inSections, dishes, allDishes,
      }))
      const res = await adminAPI.saveMenuPhotos(restaurantId, items, addons)
      const data = res?.data?.data || {}
      setResult(data)
      if (data.success) toast.success(`${data.success} dish${data.success === 1 ? "" : "es"} saved to the menu`)
      if (data.addons?.success) toast.success(`${plural(data.addons.success, "add-on")} saved`)
      const notSaved = (data.failed || 0) + (data.addons?.failed || 0)
      if (notSaved) toast.warning(`${notSaved} could not be saved; see the list`)
      // Saved dishes leave the draft; the ones that failed stay to be fixed.
      const failedNames = new Set((data.details || []).map((d) => d.item))
      const failedAddons = new Set((data.addons?.details || []).map((d) => chosenAddons[d.index]?.key))
      setDraft((d) => ({
        ...d,
        items: d.items.filter((it) => !it.include || failedNames.has(it.name)),
        // Still on the menu, so an add-on left in the list can be put on them.
        saved: [...(d.saved || []), ...d.items.filter((it) => it.include && !failedNames.has(it.name))],
        addons: d.addons.filter((a) => !a.include || failedAddons.has(a.key)),
      }))
    } catch (error) {
      toast.error(errorText(error, "Could not save the dishes"))
    } finally {
      setSaving(false)
    }
  }

  const pureVeg = draft?.restaurant?.pureVeg ?? restaurant?.pureVeg ?? false

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => navigate("/admin/food/foods")} className="rounded-lg border border-slate-200 p-2 hover:bg-slate-50" aria-label="Back to foods">
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Upload menu photos</h1>
            <p className="text-sm text-slate-500">Photos of a printed or handwritten menu are read into dishes. Check them, then save.</p>
          </div>
        </div>
      </div>

      <div className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 lg:grid-cols-[320px_1fr]">
        <div className="space-y-2">
          <label className="text-sm font-medium text-slate-700">Restaurant</label>
          <input className={input} placeholder="Search restaurants" value={restaurantSearch} onChange={(e) => setRestaurantSearch(e.target.value)} />
          <select
            className={input}
            size={6}
            value={restaurantId}
            onChange={(e) => {
              setRestaurantId(e.target.value)
              stopSearch()
              setDraft(null)
              setResult(null)
            }}
          >
            {shownRestaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.pureVeg ? " (pure veg)" : ""}
              </option>
            ))}
          </select>
          {restaurant && (
            <p className="text-xs text-slate-500">
              Adding to <strong>{restaurant.name}</strong>
              {restaurant.pureVeg ? ", a pure veg restaurant: only Veg dishes can be saved." : "."}
            </p>
          )}
        </div>

        <div className="space-y-3">
          <div className="flex flex-wrap gap-3">
            {photos.map((p, i) => (
              <div key={p.url} className="relative h-28 w-24 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                <img src={p.url} alt={`Menu photo ${i + 1}`} className="h-full w-full object-cover" />
                <button type="button" onClick={() => removePhoto(i)} className="absolute right-1 top-1 rounded-full bg-white/90 p-0.5 shadow" aria-label="Remove photo">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {photos.length < MAX_PHOTOS && (
              <label className="flex h-28 w-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-slate-300 text-xs text-slate-500 hover:border-violet-400 hover:text-violet-600">
                <Camera className="h-5 w-5" />
                Add photos
                <input type="file" accept="image/*,.heic,.heif" multiple className="hidden" onChange={(e) => { addPhotos(e.target.files); e.target.value = "" }} />
              </label>
            )}
          </div>
          <p className="text-xs text-slate-500">Up to {MAX_PHOTOS} photos, one page each, straight on and in good light. Photos are sent to Google Gemini to be read and are not kept.</p>
          <button
            type="button"
            onClick={readMenu}
            disabled={reading || !photos.length || !restaurantId}
            className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-50"
          >
            {reading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {reading ? "Reading the menu (up to a minute)..." : draft ? "Read again" : "Read menu"}
          </button>
        </div>
      </div>

      {result && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
          <p className="flex items-center gap-2 font-medium text-emerald-700">
            <CheckCircle2 className="h-4 w-4" /> {plural(result.success, "dish")}{result.addons?.success ? ` and ${plural(result.addons.success, "add-on")}` : ""} saved to the menu{result.failed || result.addons?.failed ? `, ${(result.failed || 0) + (result.addons?.failed || 0)} not saved` : ""}.
          </p>
          {[...(result.details || []), ...(result.addons?.details || [])].length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-red-700">
              {[...(result.details || []), ...(result.addons?.details || [])].map((d, i) => (
                <li key={i}>
                  <strong>{d.item}</strong>: {d.error}
                </li>
              ))}
            </ul>
          )}
          {result.success > 0 && (
            <button type="button" onClick={() => navigate(`/admin/food/foods?restaurantId=${restaurantId}`)} className="mt-2 text-violet-700 underline">
              See the restaurant's foods
            </button>
          )}
        </div>
      )}

      {draft && (draft.items.length > 0 || draft.addons.length > 0) && (
        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 p-4">
            <div>
              <h2 className="font-semibold text-slate-900">{plural(draft.items.length, "dish")}{draft.addons.length ? ` and ${plural(draft.addons.length, "add-on")}` : ""} to check</h2>
              {draft.notes && <p className="text-xs text-amber-700">Note from the reader: {draft.notes}</p>}
              {!draft.photoSearch && <p className="text-xs text-slate-500">To have dish photos found for you, add a Pexels or Serper key in 3rd Party.</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {finding ? (
                <span className="inline-flex items-center gap-2 text-slate-600">
                  <Loader2 className="h-4 w-4 animate-spin" /> Finding photos: {finding.done} of {finding.total}
                  <button type="button" onClick={stopSearch} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Stop</button>
                </span>
              ) : (
                draft.photoSearch && withoutPhoto.length > 0 && (
                  <button type="button" onClick={() => findPhotos(withoutPhoto)} className="inline-flex items-center gap-1 rounded border border-violet-300 px-2 py-1 text-violet-700 hover:bg-violet-50">
                    <Search className="h-3.5 w-3.5" /> Find {plural(withoutPhoto.length, "missing photo")}
                  </button>
                )
              )}
              <button type="button" onClick={() => setAll(true)} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Tick all</button>
              <button type="button" onClick={() => setAll(false)} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Untick all</button>
            </div>
          </div>
          <datalist id="menu-sections">
            {sections.map((s) => <option key={s} value={s} />)}
          </datalist>
          <div className={draft.items.length ? "overflow-x-auto" : "hidden"}>
            <table className="w-full min-w-[1140px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="w-10 px-3 py-2">Add</th>
                  <th className="w-40 px-3 py-2">Photo</th>
                  <th className="px-3 py-2">Section</th>
                  <th className="px-3 py-2">Dish</th>
                  <th className="w-32 px-3 py-2">Type</th>
                  <th className="w-64 px-3 py-2">Price (Rs.)</th>
                  <th className="px-3 py-2">Description</th>
                </tr>
              </thead>
              <tbody>
                {draft.items.map((it) => {
                  const nonVegInVeg = pureVeg && it.foodType !== "Veg"
                  const noPrice = it.variants.length ? it.variants.some((v) => !(Number(v.price) > 0) || !v.name) : !(Number(it.price) > 0)
                  return (
                    <tr key={it.key} className={`border-b border-slate-100 align-top ${it.include ? "" : "opacity-50"}`}>
                      <td className="px-3 py-2">
                        <input type="checkbox" checked={it.include} onChange={(e) => updateItem(it.key, { include: e.target.checked })} aria-label={`Add ${it.name}`} />
                      </td>
                      <td className="px-3 py-2">
                        <DishPhoto
                          item={it}
                          canSearch={draft.photoSearch}
                          busy={Boolean(finding)}
                          onFind={() => findPhotos([it])}
                          onUpload={(file) => uploadPhoto(it, file)}
                          onChange={(patch) => updateItem(it.key, patch)}
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input className={input} list="menu-sections" value={it.category} onChange={(e) => updateItem(it.key, { category: e.target.value })} />
                        {!it.existingCategory && <p className="mt-0.5 text-[11px] text-slate-400">New section</p>}
                      </td>
                      <td className="px-3 py-2">
                        <input className={input} value={it.name} onChange={(e) => updateItem(it.key, { name: e.target.value })} />
                        {it.existingFoodId && <p className="mt-0.5 text-[11px] text-blue-600">Already on the menu: saving updates it</p>}
                        {(it.issues || []).filter((x) => x !== "No price read").map((issue) => (
                          <p key={issue} className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-700">
                            <AlertTriangle className="h-3 w-3" /> {issue}
                          </p>
                        ))}
                      </td>
                      <td className="px-3 py-2">
                        <select className={`${input} ${nonVegInVeg ? "border-red-400" : ""}`} value={it.foodType} onChange={(e) => updateItem(it.key, { foodType: e.target.value })}>
                          {FOOD_TYPES.map((t) => (
                            <option key={t} value={t} disabled={pureVeg && t !== "Veg"}>{t}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        {it.variants.length === 0 ? (
                          <input className={`${input} ${noPrice ? "border-red-400" : ""}`} inputMode="decimal" value={it.price || ""} placeholder="Price" onChange={(e) => updateItem(it.key, { price: e.target.value.replace(/[^\d.]/g, "") })} />
                        ) : (
                          <div className="space-y-1">
                            {it.variants.map((v, i) => (
                              <div key={i} className="flex items-center gap-1">
                                <input className={`${input} w-24`} value={v.name} placeholder="Size" onChange={(e) => updateVariant(it.key, i, { name: e.target.value })} />
                                <input className={`${input} w-24 ${Number(v.price) > 0 ? "" : "border-red-400"}`} inputMode="decimal" value={v.price || ""} placeholder="Price" onChange={(e) => updateVariant(it.key, i, { price: e.target.value.replace(/[^\d.]/g, "") })} />
                                <button type="button" onClick={() => removeVariant(it, i)} className="p-1 text-slate-400 hover:text-red-600" aria-label="Remove size">
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        <button type="button" onClick={() => addVariant(it)} className="mt-1 inline-flex items-center gap-1 text-[11px] text-violet-700 hover:underline">
                          <Plus className="h-3 w-3" /> {it.variants.length ? "Add size" : "Has sizes (half / full)"}
                        </button>
                      </td>
                      <td className="px-3 py-2">
                        <input className={input} value={it.description} placeholder="Optional" onChange={(e) => updateItem(it.key, { description: e.target.value })} />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {draft.addons.length > 0 && (
            <div className="border-t border-slate-200">
              <div className="p-4 pb-2">
                <h3 className="font-semibold text-slate-900">Add-ons</h3>
                <p className="text-xs text-slate-500">Extras and choices printed on the menu. Say which dishes each goes with.</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[980px] text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                      <th className="w-10 px-3 py-2">Add</th>
                      <th className="px-3 py-2">Add-on</th>
                      <th className="w-28 px-3 py-2">Price (Rs.)</th>
                      <th className="w-32 px-3 py-2">Type</th>
                      <th className="px-3 py-2">Goes with</th>
                      <th className="w-64 px-3 py-2">Choice group</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draft.addons.map((a) => {
                      const placed = a.allDishes || a.sections.length > 0 || a.dishes.length > 0
                      const free = !(Number(a.price) > 0)
                      return (
                        <tr key={a.key} className={`border-b border-slate-100 align-top ${a.include ? "" : "opacity-60"}`}>
                          <td className="px-3 py-2">
                            <input type="checkbox" checked={a.include} onChange={(e) => updateAddon(a.key, { include: e.target.checked })} aria-label={`Add the add-on ${a.name}`} />
                          </td>
                          <td className="px-3 py-2">
                            <input className={input} value={a.name} aria-label="Add-on name" onChange={(e) => updateAddon(a.key, { name: e.target.value })} />
                            {pureVeg && a.foodType === "non-veg" && <p className="mt-0.5 text-[11px] text-amber-700">Pure veg restaurant: only veg add-ons can be saved</p>}
                          </td>
                          <td className="px-3 py-2">
                            <input className={`${input} ${free ? "border-amber-400" : ""}`} inputMode="decimal" value={a.price} aria-label={`Price of ${a.name}`} onChange={(e) => updateAddon(a.key, { price: e.target.value.replace(/[^\d.]/g, "") })} />
                            {free && <p className="mt-0.5 text-[11px] text-amber-700">Free: check the menu</p>}
                          </td>
                          <td className="px-3 py-2">
                            <select className={input} value={a.foodType} aria-label={`Type of ${a.name}`} onChange={(e) => updateAddon(a.key, { foodType: e.target.value })}>
                              <option value="veg">Veg</option>
                              <option value="non-veg" disabled={pureVeg}>Non-Veg</option>
                            </select>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex flex-wrap gap-1">
                              {a.allDishes && <PlaceChip label="Every dish on the menu" onRemove={() => updateAddon(a.key, { allDishes: false })} />}
                              {a.sections.map((s) => <PlaceChip key={`s-${s}`} label={`All ${s}`} onRemove={() => updateAddon(a.key, { sections: a.sections.filter((x) => x !== s) })} />)}
                              {a.dishes.map((s) => <PlaceChip key={`d-${s}`} label={s} onRemove={() => updateAddon(a.key, { dishes: a.dishes.filter((x) => x !== s) })} />)}
                            </div>
                            <select
                              className={`${input} mt-1 ${placed ? "" : "border-amber-400"}`}
                              value=""
                              aria-label={`Dishes ${a.name} goes with`}
                              onChange={(e) => {
                                const [kind, value] = [e.target.value.slice(0, 1), e.target.value.slice(2)]
                                if (kind === "a") updateAddon(a.key, { allDishes: true, sections: [], dishes: [], include: true })
                                if (kind === "s") updateAddon(a.key, { allDishes: false, sections: [...new Set([...a.sections, value])], include: true })
                                if (kind === "d") updateAddon(a.key, { allDishes: false, dishes: [...new Set([...a.dishes, value])], include: true })
                              }}
                            >
                              <option value="">{placed ? "Add more..." : "Choose the dishes..."}</option>
                              <optgroup label="A whole section">
                                {[...new Set(placeable.map((it) => it.category).filter(Boolean))].map((s) => <option key={s} value={`s:${s}`}>{s}</option>)}
                              </optgroup>
                              <optgroup label="One dish">
                                {[...new Set(placeable.map((it) => it.name).filter(Boolean))].map((n) => <option key={n} value={`d:${n}`}>{n}</option>)}
                              </optgroup>
                              <option value="a:">Every dish on the menu</option>
                            </select>
                            {!placed && <p className="mt-0.5 text-[11px] text-amber-700">The menu does not say which dishes take this</p>}
                          </td>
                          <td className="px-3 py-2">
                            <input className={input} value={a.group} placeholder="None (plain extra)" aria-label={`Choice group of ${a.name}`} onChange={(e) => updateAddon(a.key, { group: e.target.value, ...(e.target.value.trim() ? {} : { required: false }) })} />
                            {a.group.trim() && (
                              <div className="mt-1 flex items-center gap-3 text-xs text-slate-600">
                                {/* Rules belong to the group, so they change for all of its options. */}
                                <label className="inline-flex items-center gap-1">
                                  <input type="checkbox" checked={a.required} onChange={(e) => setDraft((d) => ({ ...d, addons: d.addons.map((x) => (x.group.trim() === a.group.trim() ? { ...x, required: e.target.checked } : x)) }))} /> Must choose
                                </label>
                                <label className="inline-flex items-center gap-1">
                                  Up to
                                  <input className="w-12 rounded border border-slate-300 px-1 py-0.5" inputMode="numeric" value={a.maxSelect || ""} placeholder={a.required ? "1" : "all"} onChange={(e) => { const maxSelect = Math.min(20, Number(e.target.value.replace(/\D/g, "")) || 0); setDraft((d) => ({ ...d, addons: d.addons.map((x) => (x.group.trim() === a.group.trim() ? { ...x, maxSelect } : x)) })) }} />
                                </label>
                              </div>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="text-xs text-slate-500">
              <p>Saved dishes and add-ons go live on the menu straight away. A dish without a photo can be given one here or from the foods list.</p>
              {toCheck > 0 && <p className="text-amber-700">{plural(toCheck, "Google photo")} not checked yet: {toCheck === 1 ? "that dish is" : "those dishes are"} saved without {toCheck === 1 ? "it" : "them"}.</p>}
            </div>
            <button
              type="button"
              onClick={save}
              disabled={saving || (!chosen.length && !chosenAddons.length)}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save {[chosen.length || !chosenAddons.length ? plural(chosen.length, "dish") : "", chosenAddons.length ? plural(chosenAddons.length, "add-on") : ""].filter(Boolean).join(" and ")} to the menu
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
