import { useState } from "react"
import { Plus, Trash2 } from "lucide-react"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@food/components/ui/dialog"
import { FOOD_TYPES, input } from "./shared"

const onlyPrice = (value) => value.replace(/[^\d.]/g, "")

/**
 * Edits one dish of the import before it is saved to the menu. Nothing
 * changes until "Save changes". Give it a key per dish, so it opens fresh.
 */
export default function DishEditDialog({ item, sections, pureVeg, onSave, onClose }) {
  const [form, setForm] = useState(() => ({
    category: item.category,
    name: item.name,
    description: item.description || "",
    foodType: item.foodType,
    price: item.price || "",
    variants: item.variants.map((v) => ({ ...v })),
  }))
  const set = (patch) => setForm((f) => ({ ...f, ...patch }))
  const setVariant = (index, patch) => set({ variants: form.variants.map((v, i) => (i === index ? { ...v, ...patch } : v)) })

  const addSize = () =>
    set(
      form.variants.length
        ? { variants: [...form.variants, { name: "", price: "" }] }
        : { variants: [{ name: "Half", price: form.price || "" }, { name: "Full", price: "" }] },
    )
  const removeSize = (index) => {
    const variants = form.variants.filter((_, i) => i !== index)
    // One size left is just the price.
    set(variants.length === 1 ? { variants: [], price: variants[0].price } : { variants })
  }

  const submit = (e) => {
    e.preventDefault()
    onSave({
      ...form,
      category: form.category.trim(),
      name: form.name.trim(),
      description: form.description.trim(),
      price: form.variants.length ? 0 : Number(form.price) || 0,
      variants: form.variants.map((v) => ({ name: v.name.trim(), price: Number(v.price) || 0 })),
      // The reader's doubts were about the old values; whoever edits has looked.
      issues: [],
    })
  }

  const label = "block space-y-1 text-sm font-medium text-slate-700"
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg p-0" aria-describedby={undefined}>
        <DialogHeader className="border-b border-slate-200 px-5 py-4">
          <DialogTitle className="text-base font-semibold text-slate-900">Edit dish</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="max-h-[75vh] space-y-4 overflow-y-auto p-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={label}>
              <span>Category</span>
              <input className={input} list="import-dialog-sections" value={form.category} onChange={(e) => set({ category: e.target.value })} required maxLength={100} />
              <datalist id="import-dialog-sections">
                {sections.map((s) => <option key={s} value={s} />)}
              </datalist>
            </label>
            <label className={label}>
              <span>Food type</span>
              <select className={input} value={form.foodType} onChange={(e) => set({ foodType: e.target.value })}>
                {FOOD_TYPES.map((t) => <option key={t} value={t} disabled={pureVeg && t !== "Veg"}>{t}</option>)}
              </select>
            </label>
          </div>
          <label className={label}>
            <span>Dish name</span>
            <input className={input} value={form.name} onChange={(e) => set({ name: e.target.value })} required maxLength={200} />
          </label>
          <div className="space-y-1">
            <span className="text-sm font-medium text-slate-700">Price (Rs.)</span>
            {form.variants.length === 0 ? (
              <input className={input} inputMode="decimal" aria-label="Price" value={form.price} onChange={(e) => set({ price: onlyPrice(e.target.value) })} />
            ) : (
              form.variants.map((v, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input className={input} aria-label={`Size ${i + 1} name`} placeholder="Size" value={v.name} onChange={(e) => setVariant(i, { name: e.target.value })} />
                  <input className={input} aria-label={`Size ${i + 1} price`} placeholder="Price" inputMode="decimal" value={v.price || ""} onChange={(e) => setVariant(i, { price: onlyPrice(e.target.value) })} />
                  <button type="button" onClick={() => removeSize(i)} className="p-1 text-slate-400 hover:text-red-600" aria-label={`Remove size ${i + 1}`}>
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))
            )}
            <button type="button" onClick={addSize} className="inline-flex items-center gap-1 text-xs text-violet-700 hover:underline">
              <Plus className="h-3 w-3" /> {form.variants.length ? "Add size" : "Has sizes (half / full)"}
            </button>
          </div>
          <label className={label}>
            <span>Description</span>
            <textarea className={input} rows={3} maxLength={500} placeholder="Optional" value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button type="submit" className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700">Save changes</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
