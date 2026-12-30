import { useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { Loader2, Search, Star, X } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"
import { canCurrentAdminAction } from "@food/utils/adminRbac"

/**
 * The dishes on this restaurant's Must Try strip in the customer app.
 *
 * Same switch as the star in the Foods list: each pick saves at once, and the
 * server holds the limit. Only dishes customers can see are offered. One that
 * was picked and later went out of stock stays listed, because it still takes
 * one of the places.
 */

const MUST_TRY_LIMIT = 5
const PAGE = 1000
const FOODS_PATH = "/admin/food/foods"

const isVisible = (food) => food.isAvailable !== false && food.approvalStatus === "approved"
const hiddenReason = (food) => (food.approvalStatus !== "approved" ? "not approved" : "out of stock")

const loadDishes = async (restaurantId) => {
  const all = []
  for (let page = 1; ; page += 1) {
    const res = await adminAPI.getFoods({ restaurantId, limit: PAGE, page })
    const { foods = [], total = 0 } = res?.data?.data || {}
    all.push(...foods)
    if (!foods.length || all.length >= total) return all
  }
}

export default function RestaurantMustTry({ restaurantId }) {
  const [dishes, setDishes] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [savingId, setSavingId] = useState("")
  const [query, setQuery] = useState("")
  const canEdit = canCurrentAdminAction("edit", FOODS_PATH)

  useEffect(() => {
    let alive = true
    if (!restaurantId) return undefined
    setLoading(true)
    setError("")
    setDishes([])
    loadDishes(restaurantId)
      .then((list) => { if (alive) setDishes(list) })
      .catch((e) => {
        if (!alive) return
        setError(e?.response?.status === 403
          ? "Your role cannot open the dishes, so Must Try cannot be changed here."
          : "Could not load the dishes. Refresh the page to try again.")
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [restaurantId])

  const chosen = useMemo(() => dishes.filter((d) => d.isMustTry), [dishes])
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    return dishes
      .filter((d) => isVisible(d) && !d.isMustTry)
      .filter((d) => !q || d.name.toLowerCase().includes(q) || (d.categoryName || "").toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [dishes, query])
  const full = chosen.length >= MUST_TRY_LIMIT

  const setMustTry = async (dish, isMustTry) => {
    if (savingId) return
    setSavingId(dish.id)
    try {
      await adminAPI.updateFood(dish.id, { isMustTry })
      setDishes((prev) => prev.map((d) => (d.id === dish.id ? { ...d, isMustTry } : d)))
      toast.success(isMustTry ? `${dish.name} added to Must Try` : `${dish.name} removed from Must Try`)
    } catch (e) {
      toast.error(e?.response?.data?.message || "Failed to update Must Try")
    } finally {
      setSavingId("")
    }
  }

  return (
    <section className="bg-white rounded-xl border border-slate-200 p-6">
      <h2 className="text-lg font-semibold text-slate-900">
        Must Try{loading || error ? "" : ` (${chosen.length}/${MUST_TRY_LIMIT})`}
      </h2>
      <p className="text-xs text-slate-500 mt-1 mb-4">
        Shown on this restaurant&apos;s card in the customer app. Pick up to {MUST_TRY_LIMIT} dishes; each pick saves at once.
      </p>

      {loading ? (
        <div className="flex items-center gap-2 text-slate-500 text-sm py-4">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading dishes&hellip;
        </div>
      ) : error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : !dishes.length ? (
        <p className="text-sm text-slate-500">
          This restaurant has no dishes yet. Add them in <Link to={FOODS_PATH} className="text-blue-600 hover:underline">Restaurant Foods List</Link> first.
        </p>
      ) : (
        <>
          {chosen.length ? (
            <ul className="flex flex-wrap gap-2 mb-4">
              {chosen.map((dish) => (
                <li
                  key={dish.id}
                  className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm ${isVisible(dish) ? "border-amber-300 bg-amber-50 text-slate-900" : "border-slate-200 bg-slate-50 text-slate-500"}`}
                >
                  <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-500" />
                  <span>{dish.name}</span>
                  {isVisible(dish) ? null : <span className="text-xs">({hiddenReason(dish)}, customers do not see it)</span>}
                  {canEdit ? (
                    <button
                      type="button"
                      onClick={() => setMustTry(dish, false)}
                      disabled={Boolean(savingId)}
                      aria-label={`Remove ${dish.name} from Must Try`}
                      className="text-slate-400 hover:text-red-600 disabled:opacity-50"
                    >
                      {savingId === dish.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-500 mb-4">None picked yet.</p>
          )}

          {canEdit ? (
            <>
              <label className="relative block mb-2">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search a dish or category"
                  aria-label="Search a dish or category"
                  className="w-full rounded-md border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900"
                />
              </label>
              {full ? (
                <p className="text-sm text-amber-700 mb-2">All {MUST_TRY_LIMIT} places are used. Remove one to pick another.</p>
              ) : null}
              <ul className="max-h-72 overflow-y-auto divide-y divide-slate-100 rounded-md border border-slate-200">
                {matches.map((dish) => (
                  <li key={dish.id}>
                    <button
                      type="button"
                      onClick={() => setMustTry(dish, true)}
                      disabled={full || Boolean(savingId)}
                      aria-label={`Add ${dish.name} to Must Try`}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {savingId === dish.id
                        ? <Loader2 className="w-4 h-4 shrink-0 animate-spin text-slate-400" />
                        : <Star className="w-4 h-4 shrink-0 text-slate-300" />}
                      <span className="min-w-0 flex-1 truncate text-slate-900">{dish.name}</span>
                      <span className="shrink-0 text-xs text-slate-500">{dish.categoryName}</span>
                      <span className="shrink-0 text-slate-700">₹{dish.price}</span>
                    </button>
                  </li>
                ))}
                {matches.length ? null : (
                  <li className="px-3 py-4 text-sm text-slate-500">
                    {query.trim() ? "No approved, in-stock dish matches." : "No other approved, in-stock dishes."}
                  </li>
                )}
              </ul>
            </>
          ) : (
            <p className="text-sm text-slate-500">Your role can view the dishes but not change them.</p>
          )}
        </>
      )}
    </section>
  )
}
