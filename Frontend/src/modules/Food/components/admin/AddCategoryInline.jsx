import { useState } from "react"
import { Loader2, Plus } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"
import { canCurrentAdminAction } from "@food/utils/adminRbac"

/**
 * "Add category" inside a dish form: type a name and the new category is made
 * for that restaurant only and handed back to be picked. Hidden from admins
 * without the Create tick on Categories; the API refuses them too.
 */
export default function AddCategoryInline({ restaurantId, suggestedName = "", onCreated }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [saving, setSaving] = useState(false)

  if (!canCurrentAdminAction("create", "/admin/food/categories")) return null
  if (!restaurantId) {
    return <p className="px-3 py-2 text-xs text-slate-500">Select a restaurant to add a new category.</p>
  }

  const add = async () => {
    const clean = name.trim()
    if (!clean) {
      toast.error("Enter the category name")
      return
    }
    if (saving) return
    setSaving(true)
    try {
      const res = await adminAPI.createCategory({ name: clean, restaurantId })
      const category = res?.data?.data?.category
      if (!category?.id) throw new Error("No category returned")
      toast.success(`Category "${category.name}" added`)
      setOpen(false)
      setName("")
      onCreated(category)
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to add the category")
    } finally {
      setSaving(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setName(suggestedName.trim())
          setOpen(true)
        }}
        className="mt-1 inline-flex w-full items-center gap-1.5 rounded-md px-3 py-2 text-left text-sm font-medium text-blue-600 hover:bg-blue-50"
      >
        <Plus className="h-4 w-4" />
        {suggestedName.trim() ? `Add category "${suggestedName.trim()}"` : "Add category"}
      </button>
    )
  }

  return (
    <div className="mt-2">
      <div className="flex gap-2">
        <input
          type="text"
          value={name}
          maxLength={200}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return
            e.preventDefault()
            add()
          }}
          placeholder="New category name"
          className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        />
        <button
          type="button"
          onClick={add}
          disabled={saving}
          className="inline-flex items-center rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          disabled={saving}
          className="rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
      <p className="mt-1 text-xs text-slate-500">Only this restaurant can use it.</p>
    </div>
  )
}
