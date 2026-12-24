import { useCallback, useState } from "react"
import { Loader2, Plus, Trash2, X } from "lucide-react"
import { toast } from "sonner"
import { uploadAPI } from "@food/api"
import { resolveMediaUrl } from "@/shared/utils/mediaUrl"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@food/components/ui/dialog"
import ImageCropDialog from "@food/components/admin/ImageCropDialog"
import FoodAddonPicker from "@food/components/shared/FoodAddonPicker"
import { FOOD_TYPES, errorText, input } from "./shared"

const onlyPrice = (value) => value.replace(/[^\d.]/g, "")
const TIMINGS = ["10-20 mins", "20-25 mins", "25-35 mins", "35-45 mins"]
const MAX_IMAGES = 10

/**
 * Edits one dish of the import before it is saved to the menu, with the same
 * fields as the Edit Food form. Nothing changes until "Save changes". Give it
 * a key per dish, so it opens fresh.
 *
 * Add-ons: the restaurant's own (saved with the dish, exactly as ticked) and
 * the ones read off this menu, which the import saves after the dishes.
 */
export default function DishEditDialog({ item, sections, pureVeg, restaurantId, restaurantName, importAddons = [], onSave, onClose }) {
  const [form, setForm] = useState(() => ({
    category: item.category,
    name: item.name,
    description: item.description || "",
    foodType: item.foodType,
    price: item.price || "",
    otherPrice: item.otherPrice || "",
    variants: item.variants.map((v) => ({ ...v, otherPrice: v.otherPrice || "" })),
    isAvailable: item.isAvailable !== false,
    preparationTime: item.preparationTime || "",
    commissionType: item.commission?.commissionType === "amount" ? "amount" : "percentage",
    commissionValue: item.commission ? String(item.commission.commissionValue) : "",
    images: [...(item.photo ? [item.photo] : []), ...(item.morePhotos || [])],
    videoUrl: item.videoUrl || "",
  }))
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setVariant = (index, patch) => set({ variants: form.variants.map((v, i) => (i === index ? { ...v, ...patch } : v)) })

  // The restaurant's add-ons. Sent only when touched: untouched, a dish on the menu keeps its own.
  const [addonIds, setAddonIds] = useState(item.addonIds || [])
  const [addonsTouched, setAddonsTouched] = useState(Boolean(item.addonIds))
  const onAddons = useCallback((ids, meta = {}) => {
    if (meta.initial && item.addonIds) return // already picked here before: keep that
    setAddonIds(Array.isArray(ids) ? ids : [])
    if (!meta.initial) setAddonsTouched(true)
  }, [item.addonIds])

  // The add-ons read off this menu. One placed on a whole section or every dish is not changed here.
  const byPlace = (a) => a.allDishes || a.sections.includes(item.category)
  const [menuAddons, setMenuAddons] = useState(() => new Set(importAddons.filter((a) => a.dishes.includes(item.name)).map((a) => a.key)))
  const [newAddons, setNewAddons] = useState([])

  const [cropQueue, setCropQueue] = useState([])
  const [uploading, setUploading] = useState(0)
  const [videoPercent, setVideoPercent] = useState(null)

  const addSize = () =>
    set(
      form.variants.length
        ? { variants: [...form.variants, { name: "", price: "", otherPrice: "" }] }
        : { variants: [{ name: "Half", price: form.price || "", otherPrice: "" }, { name: "Full", price: "", otherPrice: "" }] },
    )
  const removeSize = (index) => {
    const variants = form.variants.filter((_, i) => i !== index)
    // One size left is just the price.
    set(variants.length === 1 ? { variants: [], price: variants[0].price, otherPrice: variants[0].otherPrice } : { variants })
  }

  const uploadImage = async (file) => {
    setUploading((n) => n + 1)
    try {
      const res = await uploadAPI.uploadMedia(file, { folder: "foods" })
      const url = res?.data?.data?.url || res?.data?.url
      if (!url) throw new Error("no url")
      setForm((f) => ({ ...f, images: [...f.images, { url, source: "upload" }].slice(0, MAX_IMAGES) }))
    } catch (error) {
      toast.error(errorText(error, "The photo could not be uploaded"))
    } finally {
      setUploading((n) => n - 1)
    }
  }
  const removeImage = (index) => set({ images: form.images.filter((_, i) => i !== index) })
  const makePrimary = (index) => set({ images: [form.images[index], ...form.images.filter((_, i) => i !== index)] })

  const pickVideo = async (file) => {
    if (!file) return
    if (!/^video\/(mp4|webm)$/i.test(file.type)) return toast.error("Choose an MP4 or WebM video")
    setVideoPercent(0)
    try {
      const url = await uploadAPI.uploadVideo(file, { folder: "foods/videos", onProgress: setVideoPercent })
      if (!url) throw new Error("no url")
      set({ videoUrl: url })
    } catch (error) {
      toast.error(errorText(error, "The video could not be uploaded. Please try again."))
    } finally {
      setVideoPercent(null)
    }
  }

  const addNewAddon = () => setNewAddons((list) => [...list, { name: "", price: "", foodType: "veg" }])
  const setNewAddon = (index, patch) => setNewAddons((list) => list.map((a, i) => (i === index ? { ...a, ...patch } : a)))

  const submit = (e) => {
    e.preventDefault()
    if (uploading || videoPercent !== null) return toast.error("Wait for the upload to finish")
    const price = Number(form.price) || 0
    const other = Number(form.otherPrice) || 0
    if (!form.variants.length && other > 0 && other <= price) return toast.error("Unit price should be greater than selling price")
    const badSize = form.variants.find((v) => Number(v.otherPrice) > 0 && Number(v.otherPrice) <= Number(v.price))
    if (badSize) return toast.error(`Unit price of "${badSize.name || "a size"}" should be greater than its price`)
    const rate = form.commissionValue.trim()
    if (rate !== "" && (!(Number(rate) >= 0) || (form.commissionType === "percentage" && Number(rate) > 100))) {
      return toast.error(form.commissionType === "percentage" ? "Commission must be 0 to 100%" : "Commission cannot be below 0")
    }
    const typed = newAddons.filter((a) => a.name.trim() || String(a.price).trim())
    for (const a of typed) {
      if (!a.name.trim()) return toast.error("Enter a name for the new add-on")
      if (!(Number(a.price) >= 0) || String(a.price).trim() === "") return toast.error(`Enter a price for "${a.name.trim()}" (0 if free)`)
      if (pureVeg && a.foodType === "non-veg") return toast.error(`"${a.name.trim()}" must be Veg: this is a pure veg restaurant`)
    }

    onSave(
      {
        category: form.category.trim(),
        name: form.name.trim(),
        description: form.description.trim(),
        foodType: form.foodType,
        price: form.variants.length ? 0 : price,
        otherPrice: form.variants.length ? 0 : other,
        variants: form.variants.map((v) => ({ name: v.name.trim(), price: Number(v.price) || 0, otherPrice: Number(v.otherPrice) || 0 })),
        isAvailable: form.isAvailable,
        preparationTime: form.preparationTime,
        commission: rate === "" ? null : { commissionType: form.commissionType, commissionValue: Number(rate) },
        photo: form.images[0] || null,
        morePhotos: form.images.slice(1),
        videoUrl: form.videoUrl,
        addonIds: addonsTouched ? addonIds : undefined,
        // The reader's doubts were about the old values; whoever edits has looked.
        issues: [],
      },
      {
        menuAddonKeys: menuAddons,
        newAddons: typed.map((a) => ({ name: a.name.trim(), price: Number(a.price) || 0, foodType: a.foodType })),
      },
    )
  }

  const label = "block space-y-1 text-sm font-medium text-slate-700"
  const hint = "text-xs font-normal text-slate-500"
  const timings = form.preparationTime && !TIMINGS.includes(form.preparationTime) ? [form.preparationTime, ...TIMINGS] : TIMINGS
  return (
    <>
      <ImageCropDialog
        file={cropQueue[0] || null}
        aspect={1}
        title={cropQueue.length > 1 ? `Crop dish photo (${cropQueue.length} left)` : "Crop dish photo"}
        outputWidth={1000}
        onDone={(file) => {
          uploadImage(file)
          setCropQueue((q) => q.slice(1))
        }}
        onCancel={() => setCropQueue((q) => q.slice(1))}
      />
      <Dialog open onOpenChange={(open) => !open && !cropQueue.length && onClose()}>
        <DialogContent className="max-w-3xl p-0" aria-describedby={undefined} onInteractOutside={(e) => { if (cropQueue.length) e.preventDefault() }}>
          <DialogHeader className="border-b border-slate-200 px-5 py-4">
            <DialogTitle className="text-base font-semibold text-slate-900">Edit dish</DialogTitle>
          </DialogHeader>
          <form onSubmit={submit} className="max-h-[78vh] space-y-4 overflow-y-auto p-5">
            <div className="grid gap-4 md:grid-cols-2">
              <label className={label}>
                <span>Restaurant</span>
                <input className={`${input} bg-slate-50`} value={restaurantName || ""} disabled />
              </label>
              <label className={label}>
                <span>Category</span>
                <input className={input} list="import-dialog-sections" value={form.category} onChange={(e) => set({ category: e.target.value })} required maxLength={100} />
                <datalist id="import-dialog-sections">
                  {sections.map((s) => <option key={s} value={s} />)}
                </datalist>
              </label>
              <label className={label}>
                <span>Food name</span>
                <input className={input} value={form.name} onChange={(e) => set({ name: e.target.value })} required maxLength={200} />
              </label>
              <label className={label}>
                <span>Selling price (Rs.)</span>
                {form.variants.length ? (
                  <input className={`${input} bg-slate-50`} value="Set by the sizes below" disabled />
                ) : (
                  <input className={input} inputMode="decimal" value={form.price} onChange={(e) => set({ price: onlyPrice(e.target.value) })} />
                )}
              </label>
              {!form.variants.length && (
                <label className={label}>
                  <span>Unit price (Rs.)</span>
                  <input className={input} inputMode="decimal" placeholder="Optional" value={form.otherPrice} onChange={(e) => set({ otherPrice: onlyPrice(e.target.value) })} />
                  <span className={hint}>Shown with strikethrough when higher than selling price.</span>
                </label>
              )}
              <label className={label}>
                <span>Food type</span>
                <select className={input} value={form.foodType} onChange={(e) => set({ foodType: e.target.value })}>
                  {FOOD_TYPES.map((t) => <option key={t} value={t} disabled={pureVeg && t !== "Veg"}>{t}</option>)}
                </select>
                {pureVeg && <span className="text-xs font-normal text-emerald-700">Pure veg restaurant: every dish is Veg (no egg).</span>}
              </label>

              <div className="space-y-2 md:col-span-2">
                <span className="text-sm font-medium text-slate-700">Add-ons</span>
                <FoodAddonPicker
                  scope="admin"
                  foodId={item.existingFoodId || undefined}
                  restaurantId={restaurantId}
                  value={addonIds}
                  onChange={onAddons}
                  pureVeg={pureVeg}
                />
                <p className={hint}>Approved add-ons of this restaurant shown on this item.</p>
                {importAddons.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-slate-600">From this menu (imported with the dishes)</p>
                    <div className="flex flex-wrap gap-2">
                      {importAddons.map((a) => {
                        const locked = byPlace(a)
                        return (
                          <label key={a.key} className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${locked ? "border-slate-200 bg-slate-50 text-slate-500" : "border-slate-300 text-slate-700"}`} title={locked ? "On a whole section or every dish: change it in the Add-ons list" : undefined}>
                            <input
                              type="checkbox"
                              disabled={locked}
                              checked={locked || menuAddons.has(a.key)}
                              onChange={(e) => setMenuAddons((s) => { const next = new Set(s); if (e.target.checked) next.add(a.key); else next.delete(a.key); return next })}
                            />
                            {a.name} <span className="text-slate-400">₹{Number(a.price) || 0}</span>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                )}
                {newAddons.map((a, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <input className={input} placeholder="New add-on name" aria-label={`New add-on ${i + 1} name`} value={a.name} maxLength={100} onChange={(e) => setNewAddon(i, { name: e.target.value })} />
                    <input className={`${input} w-24`} placeholder="Price" inputMode="decimal" aria-label={`New add-on ${i + 1} price`} value={a.price} onChange={(e) => setNewAddon(i, { price: onlyPrice(e.target.value) })} />
                    <select className={`${input} w-28`} aria-label={`New add-on ${i + 1} type`} value={a.foodType} onChange={(e) => setNewAddon(i, { foodType: e.target.value })}>
                      <option value="veg">Veg</option>
                      <option value="non-veg" disabled={pureVeg}>Non-veg</option>
                    </select>
                    <button type="button" onClick={() => setNewAddons((list) => list.filter((_, n) => n !== i))} className="p-1 text-slate-400 hover:text-red-600" aria-label={`Remove new add-on ${i + 1}`}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
                <button type="button" onClick={addNewAddon} className="inline-flex items-center gap-1 text-xs text-violet-700 hover:underline">
                  <Plus className="h-3 w-3" /> Quick add an add-on
                </button>
              </div>

              <label className={label}>
                <span>Upload images</span>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={form.images.length >= MAX_IMAGES}
                  onChange={(e) => {
                    // Each picked image is cropped square (as menus show it) before it is added.
                    const files = Array.from(e.target.files || []).filter((f) => String(f.type || "").startsWith("image/"))
                    if (files.length) setCropQueue((q) => [...q, ...files].slice(0, MAX_IMAGES - form.images.length))
                    e.target.value = ""
                  }}
                  className={`${input} bg-white file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1`}
                />
                <span className={hint}>First image is the one shown in menus and search. Use "Make primary" to change it.</span>
              </label>
              <label className={label}>
                <span>Timing</span>
                <select className={input} value={form.preparationTime} onChange={(e) => set({ preparationTime: e.target.value })}>
                  <option value="">Select timing</option>
                  {timings.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </label>
              <div className={label}>
                <span>Commission</span>
                <div className="flex gap-2">
                  <select className={`${input} w-32`} aria-label="Commission type" value={form.commissionType} onChange={(e) => set({ commissionType: e.target.value })}>
                    <option value="percentage">Percent</option>
                    <option value="amount">Amount</option>
                  </select>
                  <input className={input} inputMode="decimal" aria-label="Commission" placeholder="No rate" value={form.commissionValue} onChange={(e) => set({ commissionValue: onlyPrice(e.target.value) })} />
                </div>
                <span className={hint}>Used only where the restaurant is billed per dish, and needed there.</span>
              </div>
              <label className="inline-flex items-center gap-2 self-end pb-2 text-sm text-slate-700">
                <input type="checkbox" checked={form.isAvailable} onChange={(e) => set({ isAvailable: e.target.checked })} /> Available to order
              </label>

              {(form.images.length > 0 || uploading > 0) && (
                <div className="space-y-1 md:col-span-2">
                  <span className="text-sm font-medium text-slate-700">Images ({form.images.length})</span>
                  <div className="flex flex-wrap gap-3">
                    {form.images.map((img, index) => (
                      <div key={img.url} className={`relative w-28 overflow-hidden rounded-lg bg-slate-50 ${index === 0 ? "border-2 border-emerald-500" : "border border-slate-200"}`}>
                        <img src={resolveMediaUrl(img.url)} alt={`${form.name} ${index + 1}`} className={`h-28 w-28 object-cover ${img.needsLicenceCheck ? "opacity-60" : ""}`} />
                        {index === 0 && <span className="absolute left-1 top-1 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">Primary</span>}
                        <button type="button" onClick={() => removeImage(index)} title="Remove" aria-label={`Remove image ${index + 1}`} className="absolute right-1 top-1 rounded bg-black/60 p-1 text-white hover:bg-black/80">
                          <X className="h-3 w-3" />
                        </button>
                        {index !== 0 && (
                          <button type="button" onClick={() => makePrimary(index)} className="w-full bg-slate-100 py-1 text-[11px] text-slate-700 hover:bg-slate-200">Make primary</button>
                        )}
                        {img.needsLicenceCheck && <p className="px-1 py-0.5 text-[10px] text-amber-700">Google photo: check it on the card</p>}
                      </div>
                    ))}
                    {uploading > 0 && (
                      <div className="flex h-28 w-28 items-center justify-center rounded-lg border border-dashed border-slate-300 text-slate-400">
                        <Loader2 className="h-5 w-5 animate-spin" aria-label="Uploading" />
                      </div>
                    )}
                  </div>
                </div>
              )}
              {!form.images.length && !uploading && (item.sheetImageUrl || item.existingImage) && (
                <p className="text-xs text-slate-500 md:col-span-2">{item.sheetImageUrl ? "The photo linked in the sheet is used." : "Its current photo stays."} Images added here go behind it.</p>
              )}

              <div className="space-y-1 md:col-span-2">
                <span className="text-sm font-medium text-slate-700">Video (optional)</span>
                {form.videoUrl ? (
                  <div className="flex flex-wrap items-start gap-3">
                    <video src={resolveMediaUrl(form.videoUrl)} controls muted playsInline preload="metadata" className="h-40 w-64 rounded-lg border border-slate-200 bg-black object-contain" />
                    <button type="button" onClick={() => set({ videoUrl: "" })} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50">Remove video</button>
                  </div>
                ) : videoPercent !== null ? (
                  <p className="text-xs text-slate-500">Uploading… {videoPercent}%</p>
                ) : (
                  <input type="file" accept="video/mp4,video/webm" onChange={(e) => { pickVideo(e.target.files?.[0]); e.target.value = "" }} className={`${input} bg-white file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1`} />
                )}
              </div>

              <label className={`${label} md:col-span-2`}>
                <span>Description</span>
                <textarea className={input} rows={3} maxLength={500} placeholder="Optional" value={form.description} onChange={(e) => set({ description: e.target.value })} />
              </label>

              <div className="space-y-2 md:col-span-2">
                <span className="text-sm font-medium text-slate-700">Sizes</span>
                {form.variants.map((v, i) => (
                  <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] items-center gap-2">
                    <input className={input} aria-label={`Size ${i + 1} name`} placeholder={i === 0 ? "Half" : "Full"} value={v.name} onChange={(e) => setVariant(i, { name: e.target.value })} />
                    <input className={input} aria-label={`Size ${i + 1} price`} placeholder="Price" inputMode="decimal" value={v.price || ""} onChange={(e) => setVariant(i, { price: onlyPrice(e.target.value) })} />
                    <input className={input} aria-label={`Size ${i + 1} unit price`} placeholder="Unit price (optional)" inputMode="decimal" value={v.otherPrice || ""} onChange={(e) => setVariant(i, { otherPrice: onlyPrice(e.target.value) })} />
                    <button type="button" onClick={() => removeSize(i)} className="p-1 text-slate-400 hover:text-red-600" aria-label={`Remove size ${i + 1}`}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
                <button type="button" onClick={addSize} className="inline-flex items-center gap-1 text-xs text-violet-700 hover:underline">
                  <Plus className="h-3 w-3" /> {form.variants.length ? "Add size" : "Has sizes (half / full)"}
                </button>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 pt-4">
              <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
              <button type="submit" disabled={uploading > 0 || videoPercent !== null} className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-50">Save changes</button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
