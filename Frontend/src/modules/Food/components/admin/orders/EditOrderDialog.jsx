import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Loader2, Minus, Plus, Search, Trash2, X } from "lucide-react"
import { adminAPI } from "@food/api"

const money = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`
const errText = (e, f) => e?.response?.data?.message || e?.message || f
const dataOf = (res) => res?.data?.data ?? {}

const BILL = [
  ["subtotal", "Items"],
  ["discount", "Discount", true],
  ["tax", "GST"],
  ["packagingFee", "Packing"],
  ["deliveryFee", "Delivery"],
  ["platformFee", "Platform fee"],
  ["tipAmount", "Rider tip"],
  ["roundOff", "Round off", true],
]

/**
 * Change what is in a customer's order, before pickup. The server prices every
 * change (GST, offers, fees, whole-rupee total) and the bill shown here is its
 * answer; Save sends the total that was shown, so nothing can change in between.
 */
export default function EditOrderDialog({ orderId, onClose, onSaved }) {
  const [options, setOptions] = useState(null)
  const [loadError, setLoadError] = useState("")
  const [lines, setLines] = useState([]) // { key, lineId? | itemId…, name, detail, price, quantity }
  const [search, setSearch] = useState("")
  const [adding, setAdding] = useState(null) // { dish, variantId, addons: [] }
  const [reason, setReason] = useState("")
  const [preview, setPreview] = useState(null)
  const [problem, setProblem] = useState("")
  const [pricing, setPricing] = useState(false)
  const [saving, setSaving] = useState(false)
  const nextKey = useRef(0)

  useEffect(() => {
    let alive = true
    adminAPI.getOrderEditOptions(orderId)
      .then((res) => {
        if (!alive) return
        const d = dataOf(res)
        setOptions(d)
        setLines((d.lines || []).map((l) => ({
          key: l.lineId, lineId: l.lineId, name: l.name, price: l.price, quantity: l.quantity,
          detail: [l.variantName, ...(l.addons || []), l.notes].filter(Boolean).join(" · "),
        })))
      })
      .catch((e) => alive && setLoadError(errText(e, "Could not open this order")))
    return () => { alive = false }
  }, [orderId])

  const items = useMemo(() => lines.map((l) => (l.lineId
    ? { lineId: l.lineId, quantity: l.quantity }
    : { itemId: l.itemId, variantId: l.variantId, addons: l.addons, quantity: l.quantity })), [lines])

  const changed = useMemo(() => {
    const was = options?.lines || []
    return lines.length !== was.length || lines.some((l) => !l.lineId || was.find((w) => w.lineId === l.lineId)?.quantity !== l.quantity)
  }, [lines, options])

  // Priced by the server a moment after the last change.
  useEffect(() => {
    setPreview(null)
    setProblem("")
    if (!options || options.refusal || !changed) {
      setPricing(false)
      return undefined
    }
    let alive = true
    setPricing(true)
    const t = setTimeout(() => {
      adminAPI.previewOrderEdit(orderId, { items })
        .then((res) => alive && setPreview(dataOf(res)))
        .catch((e) => alive && setProblem(errText(e, "Could not work out the new bill")))
        .finally(() => alive && setPricing(false))
    }, 400)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [items, changed, options, orderId])

  const setQuantity = (key, quantity) =>
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, quantity: Math.max(1, quantity) } : l)))

  const needle = search.trim().toLowerCase()
  const found = needle
    ? (options?.dishes || []).filter((d) => `${d.name} ${d.category}`.toLowerCase().includes(needle)).slice(0, 30)
    : []

  const addLine = (dish, option, addons = []) => {
    nextKey.current += 1
    setLines((prev) => [...prev, {
      key: `new-${nextKey.current}`,
      itemId: dish.itemId,
      variantId: option.variantId,
      addons: addons.map((a) => ({ addonId: a.addonId })),
      name: dish.name,
      detail: [option.variantName, ...addons.map((a) => a.name)].filter(Boolean).join(" · "),
      price: option.price + addons.reduce((sum, a) => sum + a.price, 0),
      quantity: 1,
    }])
    setAdding(null)
    setSearch("")
  }

  const pickDish = (dish) => {
    const [first] = dish.options
    if (dish.options.length === 1 && !first.addons.length) addLine(dish, first)
    else setAdding({ dish, variantId: first.variantId, addons: [] })
  }

  const save = async () => {
    setSaving(true)
    try {
      const res = await adminAPI.editOrderItems(orderId, { items, reason: reason.trim(), expectedTotal: preview.after.total })
      toast.success(`Order updated. New total ${money(dataOf(res).after?.total)}`)
      onSaved?.()
    } catch (e) {
      toast.error(errText(e, "Could not save the changes"))
    } finally {
      setSaving(false)
    }
  }

  const option = adding?.dish.options.find((o) => o.variantId === adding.variantId)
  const before = preview?.before || options?.bill
  const after = preview?.after

  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-black/30" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Edit order" className="w-full max-w-xl h-full bg-white overflow-y-auto p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Edit order{options ? ` · #${options.displayId}` : ""}</h2>
            <p className="text-xs text-slate-500">{options?.restaurantName}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded hover:bg-slate-100"><X className="w-5 h-5" /></button>
        </div>

        {loadError || options?.refusal ? (
          <p className="text-sm text-red-600">{loadError || options.refusal}</p>
        ) : !options ? (
          <div className="flex items-center gap-2 text-slate-500 text-sm py-6"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
        ) : (
          <>
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
              {lines.length === 0 ? <p className="p-3 text-sm text-red-600">Keep at least one dish. To remove everything, cancel the order.</p> : null}
              {lines.map((l) => (
                <div key={l.key} className="p-3 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-slate-900">
                      {l.name}
                      {!l.lineId ? <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">new</span> : null}
                    </p>
                    {l.detail ? <p className="text-xs text-slate-500 break-words">{l.detail}</p> : null}
                    <p className="text-xs text-slate-500">{money(l.price)} each</p>
                  </div>
                  <div className="flex items-center border border-slate-300 rounded-lg">
                    <button type="button" aria-label={`One less ${l.name}`} disabled={l.quantity <= 1} onClick={() => setQuantity(l.key, l.quantity - 1)} className="p-1.5 disabled:opacity-30"><Minus className="w-4 h-4" /></button>
                    <span className="w-7 text-center text-sm font-medium">{l.quantity}</span>
                    <button type="button" aria-label={`One more ${l.name}`} onClick={() => setQuantity(l.key, l.quantity + 1)} className="p-1.5"><Plus className="w-4 h-4" /></button>
                  </div>
                  <button type="button" aria-label={`Remove ${l.name}`} onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))} className="p-1.5 text-red-600 hover:bg-red-50 rounded"><Trash2 className="w-4 h-4" /></button>
                </div>
              ))}
            </div>

            <div className="space-y-2">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-2.5 top-2.5" />
                <input value={search} onChange={(e) => { setSearch(e.target.value); setAdding(null) }} placeholder="Add a dish: search this restaurant's menu" className="w-full pl-8 pr-3 py-2 text-sm rounded-lg border border-slate-300" />
              </div>
              {adding ? (
                <div className="border border-blue-200 bg-blue-50/50 rounded-lg p-3 space-y-2">
                  <p className="text-sm font-medium text-slate-900">{adding.dish.name}</p>
                  {adding.dish.options.length > 1 ? (
                    <select value={adding.variantId} onChange={(e) => setAdding({ ...adding, variantId: e.target.value, addons: [] })} className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-sm bg-white">
                      {adding.dish.options.map((o) => <option key={o.variantId} value={o.variantId}>{o.variantName} · {money(o.price)}</option>)}
                    </select>
                  ) : null}
                  {option.addons.map((a) => (
                    <label key={a.addonId} className="flex items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        checked={adding.addons.includes(a.addonId)}
                        onChange={(e) => setAdding({ ...adding, addons: e.target.checked ? [...adding.addons, a.addonId] : adding.addons.filter((id) => id !== a.addonId) })}
                      />
                      {a.name} · {money(a.price)}
                    </label>
                  ))}
                  <div className="flex gap-2">
                    <button type="button" onClick={() => addLine(adding.dish, option, option.addons.filter((a) => adding.addons.includes(a.addonId)))} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium">Add to order</button>
                    <button type="button" onClick={() => setAdding(null)} className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs">Cancel</button>
                  </div>
                </div>
              ) : needle ? (
                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-60 overflow-y-auto">
                  {found.length === 0 ? <p className="p-3 text-sm text-slate-500">No available dish matches.</p> : null}
                  {found.map((d) => (
                    <button key={d.itemId} type="button" onClick={() => pickDish(d)} className="w-full text-left p-2.5 hover:bg-slate-50 flex justify-between gap-3 text-sm">
                      <span className="text-slate-900">{d.name} <span className="text-xs text-slate-500">{d.category}</span></span>
                      <span className="text-slate-600 whitespace-nowrap">{d.options.length > 1 ? "from " : ""}{money(Math.min(...d.options.map((o) => o.price)))}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="border border-slate-200 rounded-lg p-3 text-sm">
              <div className="grid grid-cols-[1fr_auto_auto] gap-x-6 gap-y-1">
                <span className="text-xs font-semibold text-slate-500">Bill</span>
                <span className="text-xs font-semibold text-slate-500 text-right">Now</span>
                <span className="text-xs font-semibold text-slate-500 text-right">After</span>
                {BILL.filter(([k]) => Number(before?.[k]) || Number(after?.[k])).map(([k, label, minus]) => (
                  <div key={k} className="contents text-slate-600">
                    <span>{label}</span>
                    <span className="text-right">{minus && Number(before[k]) ? "-" : ""}{money(before[k])}</span>
                    <span className="text-right">{after ? `${minus && Number(after[k]) ? "-" : ""}${money(after[k])}` : "…"}</span>
                  </div>
                ))}
                <span className="font-bold text-slate-900">Total</span>
                <span className="font-bold text-right">{money(before?.total)}</span>
                <span className="font-bold text-right">{after ? money(after.total) : pricing ? <Loader2 className="w-4 h-4 animate-spin inline" /> : "…"}</span>
              </div>
              {problem ? <p className="mt-2 text-red-600">{problem}</p> : null}
              {preview?.offersRemoved?.map((o) => <p key={o.code} className="mt-2 text-amber-700">Offer {o.code} comes off: {o.message}.</p>)}
              {preview?.payment?.toWallet > 0 ? <p className="mt-2 text-emerald-700">{money(preview.payment.toWallet)} goes back to the customer&rsquo;s wallet.</p> : null}
              {preview?.payment?.collect > 0 ? <p className="mt-2 text-slate-700">The rider will collect {money(preview.payment.collect)} in cash.</p> : null}
            </div>

            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="Reason (optional, kept in the order history)" className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300" />
            <button type="button" disabled={!preview || pricing || saving} onClick={save} className="w-full py-2.5 rounded-lg bg-blue-600 text-white text-sm font-medium disabled:bg-slate-300">
              {saving ? "Saving…" : "Save changes"}
            </button>
            <p className="text-xs text-slate-500">The customer, the restaurant and the rider are told at once.</p>
          </>
        )}
      </div>
    </div>
  )
}
