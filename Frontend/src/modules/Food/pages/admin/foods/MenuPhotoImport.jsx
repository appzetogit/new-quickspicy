import { useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { ArrowLeft, Camera, Loader2, Plus, Sparkles, Trash2, X, CheckCircle2, AlertTriangle } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"

/**
 * Menu upload by photo (client list #48).
 *
 * 1. Pick the restaurant and up to six photos of its menu.
 * 2. "Read menu": Google Gemini reads them into a draft (nothing is saved).
 * 3. Review every dish (section, name, veg / non-veg, price or sizes) and
 *    untick what should not be added.
 * 4. "Save": the ticked dishes go live, through the same rules as the Excel
 *    bulk upload; a dish with the same name as one on the menu is updated.
 */

const MAX_PHOTOS = 6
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

const input = "w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:border-violet-500 focus:outline-none"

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
    setReading(true)
    setResult(null)
    try {
      const res = await adminAPI.scanMenuPhotos(restaurantId, photos.map((p) => p.file))
      const data = res?.data?.data || {}
      const items = (data.items || []).map((it, i) => ({ ...it, key: `${i}-${it.name}`, include: true }))
      setDraft({ ...data, items })
      if (!items.length) toast.warning(data.notes || "No dishes were found in these photos")
      else toast.success(`Read ${items.length} dishes. Check them, then save.`)
    } catch (error) {
      toast.error(errorText(error, "Could not read the menu"))
    } finally {
      setReading(false)
    }
  }

  const updateItem = (key, patch) =>
    setDraft((d) => ({ ...d, items: d.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) }))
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
  const sections = useMemo(() => [...new Set((draft?.items || []).map((it) => it.category).filter(Boolean))], [draft])

  const save = async () => {
    if (!chosen.length) return toast.error("Tick at least one dish to save")
    setSaving(true)
    try {
      const items = chosen.map((it) => ({
        category: it.category,
        name: it.name,
        description: it.description,
        foodType: it.foodType,
        price: it.variants.length ? 0 : Number(it.price) || 0,
        variants: it.variants.map((v) => ({ name: v.name, price: Number(v.price) || 0 })),
      }))
      const res = await adminAPI.saveMenuPhotos(restaurantId, items)
      const data = res?.data?.data || {}
      setResult(data)
      if (data.success) toast.success(`${data.success} dish${data.success === 1 ? "" : "es"} saved to the menu`)
      if (data.failed) toast.warning(`${data.failed} could not be saved; see the list`)
      // Saved dishes leave the draft; the ones that failed stay to be fixed.
      const failedNames = new Set((data.details || []).map((d) => d.item))
      setDraft((d) => ({ ...d, items: d.items.filter((it) => !it.include || failedNames.has(it.name)) }))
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
            <CheckCircle2 className="h-4 w-4" /> {result.success} saved to the menu{result.failed ? `, ${result.failed} not saved` : ""}.
          </p>
          {result.details?.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-red-700">
              {result.details.map((d, i) => (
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

      {draft && draft.items.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 p-4">
            <div>
              <h2 className="font-semibold text-slate-900">{draft.items.length} dishes read</h2>
              {draft.notes && <p className="text-xs text-amber-700">Note from the reader: {draft.notes}</p>}
            </div>
            <div className="flex items-center gap-2 text-sm">
              <button type="button" onClick={() => setAll(true)} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Tick all</button>
              <button type="button" onClick={() => setAll(false)} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Untick all</button>
            </div>
          </div>
          <datalist id="menu-sections">
            {sections.map((s) => <option key={s} value={s} />)}
          </datalist>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="w-10 px-3 py-2">Add</th>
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
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <p className="text-xs text-slate-500">Saved dishes go live on the menu straight away. Add pictures and add-ons from the foods list afterwards.</p>
            <button
              type="button"
              onClick={save}
              disabled={saving || !chosen.length}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              Save {chosen.length} dish{chosen.length === 1 ? "" : "es"} to the menu
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
