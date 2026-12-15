import { X } from "lucide-react"
import { input } from "./shared"

const PlaceChip = ({ label, onRemove }) => (
  <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-xs text-violet-800">
    {label}
    <button type="button" onClick={onRemove} aria-label={`Remove ${label}`}>
      <X className="h-3 w-3" />
    </button>
  </span>
)

/**
 * Add-ons read off the menu, and which dishes each goes with. placeable: the
 * dishes of this import, saved already or not.
 */
export default function AddonsTable({ addons, placeable, pureVeg, onChange, onGroup }) {
  return (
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
            {addons.map((a) => {
              const placed = a.allDishes || a.sections.length > 0 || a.dishes.length > 0
              const free = !(Number(a.price) > 0)
              return (
                <tr key={a.key} className={`border-b border-slate-100 align-top ${a.include ? "" : "opacity-60"}`}>
                  <td className="px-3 py-2">
                    <input type="checkbox" checked={a.include} onChange={(e) => onChange(a.key, { include: e.target.checked })} aria-label={`Add the add-on ${a.name}`} />
                  </td>
                  <td className="px-3 py-2">
                    <input className={input} value={a.name} aria-label="Add-on name" onChange={(e) => onChange(a.key, { name: e.target.value })} />
                    {pureVeg && a.foodType === "non-veg" && <p className="mt-0.5 text-[11px] text-amber-700">Pure veg restaurant: only veg add-ons can be saved</p>}
                  </td>
                  <td className="px-3 py-2">
                    <input className={`${input} ${free ? "border-amber-400" : ""}`} inputMode="decimal" value={a.price} aria-label={`Price of ${a.name}`} onChange={(e) => onChange(a.key, { price: e.target.value.replace(/[^\d.]/g, "") })} />
                    {free && <p className="mt-0.5 text-[11px] text-amber-700">Free: check the menu</p>}
                  </td>
                  <td className="px-3 py-2">
                    <select className={input} value={a.foodType} aria-label={`Type of ${a.name}`} onChange={(e) => onChange(a.key, { foodType: e.target.value })}>
                      <option value="veg">Veg</option>
                      <option value="non-veg" disabled={pureVeg}>Non-Veg</option>
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {a.allDishes && <PlaceChip label="Every dish on the menu" onRemove={() => onChange(a.key, { allDishes: false })} />}
                      {a.sections.map((s) => <PlaceChip key={`s-${s}`} label={`All ${s}`} onRemove={() => onChange(a.key, { sections: a.sections.filter((x) => x !== s) })} />)}
                      {a.dishes.map((s) => <PlaceChip key={`d-${s}`} label={s} onRemove={() => onChange(a.key, { dishes: a.dishes.filter((x) => x !== s) })} />)}
                    </div>
                    <select
                      className={`${input} mt-1 ${placed ? "" : "border-amber-400"}`}
                      value=""
                      aria-label={`Dishes ${a.name} goes with`}
                      onChange={(e) => {
                        const [kind, value] = [e.target.value.slice(0, 1), e.target.value.slice(2)]
                        if (kind === "a") onChange(a.key, { allDishes: true, sections: [], dishes: [], include: true })
                        if (kind === "s") onChange(a.key, { allDishes: false, sections: [...new Set([...a.sections, value])], include: true })
                        if (kind === "d") onChange(a.key, { allDishes: false, dishes: [...new Set([...a.dishes, value])], include: true })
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
                    <input className={input} value={a.group} placeholder="None (plain extra)" aria-label={`Choice group of ${a.name}`} onChange={(e) => onChange(a.key, { group: e.target.value, ...(e.target.value.trim() ? {} : { required: false }) })} />
                    {a.group.trim() && (
                      <div className="mt-1 flex items-center gap-3 text-xs text-slate-600">
                        {/* Rules belong to the group, so they change for all of its options. */}
                        <label className="inline-flex items-center gap-1">
                          <input type="checkbox" checked={a.required} onChange={(e) => onGroup(a.group, { required: e.target.checked })} /> Must choose
                        </label>
                        <label className="inline-flex items-center gap-1">
                          Up to
                          <input className="w-12 rounded border border-slate-300 px-1 py-0.5" inputMode="numeric" value={a.maxSelect || ""} placeholder={a.required ? "1" : "all"} onChange={(e) => { const maxSelect = Math.min(20, Number(e.target.value.replace(/\D/g, "")) || 0); onGroup(a.group, { maxSelect }) }} />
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
  )
}
