import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { Building2, Plus, Search, Edit, Trash2, X, Loader2, ChevronRight, MapPin } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"

/**
 * City Master: the cities the platform runs in. Each city has many zones,
 * drawn in Zone Setup (or from the city's own page). A city is made here, and
 * the zone form only picks one that exists.
 *
 * Adding, renaming, switching off and deleting are for the super admin; a
 * sub-admin sees their own cities only, read-only.
 */

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback

const isSuperAdmin = () => {
  try {
    const raw = localStorage.getItem("admin_user")
    const user = raw ? JSON.parse(raw) : null
    return String(user?.adminType || "").toLowerCase() !== "sub_admin"
  } catch {
    return true
  }
}

function CityForm({ city, onClose, onSaved }) {
  const editing = Boolean(city)
  const [name, setName] = useState(city?.name || "")
  const [state, setState] = useState(city?.state || "")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")

  const save = async (e) => {
    e.preventDefault()
    if (saving) return
    if (!name.trim()) return setError("City name is required")
    setSaving(true)
    setError("")
    try {
      const body = { name: name.trim(), state: state.trim() }
      const res = editing ? await adminAPI.updateCity(city.id, body) : await adminAPI.createCity(body)
      toast.success(res?.data?.message || (editing ? "City updated" : "City created"))
      onSaved(res?.data?.data?.city)
    } catch (err) {
      setError(errorText(err, "Could not save the city"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
      <form onSubmit={save} className="w-full max-w-md rounded-xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h2 className="text-lg font-semibold text-slate-900">{editing ? `Edit ${city.name}` : "Add city"}</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label="Close">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="space-y-4 p-5">
          <label className="block text-sm">
            <span className="font-medium text-slate-700">City name <span className="text-red-500">*</span></span>
            <input
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
              value={name}
              maxLength={80}
              autoFocus
              onChange={(e) => {
                setName(e.target.value)
                setError("")
              }}
              placeholder="e.g. Markapuram"
            />
          </label>
          <label className="block text-sm">
            <span className="font-medium text-slate-700">State</span>
            <input
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
              value={state}
              maxLength={80}
              onChange={(e) => setState(e.target.value)}
              placeholder="e.g. Andhra Pradesh"
            />
          </label>
          {editing && city.zoneCount > 0 && name.trim() && name.trim() !== city.name && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
              Its {city.zoneCount} zone(s) move with it under the new name.
            </p>
          )}
          {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">Cancel</button>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {editing ? "Save" : "Add City"}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}

export default function Cities() {
  const navigate = useNavigate()
  const canManage = isSuperAdmin()
  const [cities, setCities] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("")
  const [form, setForm] = useState(null) // { city: null | city }

  const load = useCallback(() => {
    setLoading(true)
    adminAPI
      .getCities({ limit: 500 })
      .then((res) => setCities(res?.data?.data?.cities || []))
      .catch((err) => toast.error(errorText(err, "Could not load cities")))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return cities.filter(
      (c) =>
        (!q || c.name.toLowerCase().includes(q) || String(c.state || "").toLowerCase().includes(q)) &&
        (!status || (status === "active" ? c.isActive : !c.isActive)),
    )
  }, [cities, search, status])

  const totals = useMemo(
    () => ({
      cities: cities.length,
      active: cities.filter((c) => c.isActive).length,
      zones: cities.reduce((n, c) => n + (c.zoneCount || 0), 0),
      oneZone: cities.filter((c) => c.zoneCount === 1).length,
    }),
    [cities],
  )

  const toggle = async (city) => {
    const next = !city.isActive
    if (
      !next &&
      !window.confirm(
        `Switch off ${city.name}?\n\nNo new zones or cohorts can be added to it. Its ${city.zoneCount} zone(s) keep working until you switch each zone off.`,
      )
    ) {
      return
    }
    try {
      await adminAPI.updateCity(city.id, { isActive: next })
      toast.success(next ? `${city.name} switched on` : `${city.name} switched off`)
      load()
    } catch (err) {
      toast.error(errorText(err, "Could not change the city"))
    }
  }

  const remove = async (city) => {
    if (city.zoneCount > 0) {
      toast.error(`${city.name} still has ${city.zoneCount} zone(s). Move or delete them first.`)
      return
    }
    if (!window.confirm(`Delete ${city.name}? This cannot be undone.`)) return
    try {
      await adminAPI.deleteCity(city.id)
      toast.success(`${city.name} deleted`)
      load()
    } catch (err) {
      toast.error(errorText(err, "Could not delete the city"))
    }
  }

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-600">
            <Building2 className="h-5 w-5 text-white" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Cities</h1>
            <p className="text-sm text-slate-600">Each city has its own delivery zones. Open a city to see and draw its zones.</p>
          </div>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => setForm({ city: null })}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            <Plus className="h-4 w-4" /> Add City
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          ["Cities", totals.cities],
          ["Active cities", totals.active],
          ["Zones in all cities", totals.zones],
          ["Cities with one zone", totals.oneZone],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
            <div className="mt-1 text-xl font-semibold text-slate-900">{value}</div>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <input
              className="w-full rounded-lg border border-slate-300 py-2 pl-8 pr-3 text-sm"
              placeholder="Search by city or state"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select className="rounded-lg border border-slate-300 px-3 py-2 text-sm" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-2.5">City</th>
                <th className="px-4 py-2.5">State</th>
                <th className="px-4 py-2.5">Zones</th>
                <th className="px-4 py-2.5">Cohorts</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && cities.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">Loading…</td></tr>
              )}
              {!loading && shown.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                  {cities.length ? "No city matches." : "No cities yet. Add a city, then draw its zones."}
                </td></tr>
              )}
              {shown.map((c) => (
                <tr key={c.id} className="cursor-pointer hover:bg-slate-50" onClick={() => navigate(`/admin/food/cities/${c.id}`)}>
                  <td className="px-4 py-2.5 font-medium text-slate-900">{c.name}</td>
                  <td className="px-4 py-2.5 text-slate-600">{c.state || "—"}</td>
                  <td className="px-4 py-2.5">
                    <span className="inline-flex items-center gap-1">
                      <MapPin className="h-3.5 w-3.5 text-slate-400" />
                      {c.zoneCount}
                      {c.zoneCount > 0 && c.activeZoneCount !== undefined && c.activeZoneCount !== c.zoneCount && (
                        <span className="text-xs text-slate-500">({c.activeZoneCount} on)</span>
                      )}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">{c.cohortCount || 0}</td>
                  <td className="px-4 py-2.5">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${c.isActive ? "bg-green-100 text-green-700" : "bg-slate-200 text-slate-600"}`}>
                      {c.isActive ? "Active" : "Inactive"}
                    </span>
                  </td>
                  <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      {canManage && (
                        <>
                          <button type="button" onClick={() => toggle(c)} className="rounded px-2 py-1 text-xs text-slate-700 hover:bg-slate-100">
                            {c.isActive ? "Switch off" : "Switch on"}
                          </button>
                          <button type="button" title="Edit" onClick={() => setForm({ city: c })} className="rounded p-1.5 text-blue-600 hover:bg-blue-50">
                            <Edit className="h-4 w-4" />
                          </button>
                          <button type="button" title="Delete" onClick={() => remove(c)} className="rounded p-1.5 text-red-600 hover:bg-red-50">
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </>
                      )}
                      <button type="button" title="Open" onClick={() => navigate(`/admin/food/cities/${c.id}`)} className="rounded p-1.5 text-slate-600 hover:bg-slate-100">
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {form && (
        <CityForm
          city={form.city}
          onClose={() => setForm(null)}
          onSaved={(saved) => {
            setForm(null)
            load()
            if (!form.city && saved?.id) navigate(`/admin/food/cities/${saved.id}`)
          }}
        />
      )}
    </div>
  )
}
