import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { Layers, Plus, Search, Eye, Edit, Trash2, X, Loader2, Users, MapPin, History } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"
import CohortZoneMap from "@food/components/admin/zones/CohortZoneMap"

/**
 * Cohort Management: a city's cohorts, each a group of two or more of its
 * zones -- zones drawn on their own or small zones drawn inside another. Riders mapped to a cohort get orders from every zone in it and
 * none from another cohort's zones (the server enforces this at dispatch).
 *
 * A zone is in one cohort at most, so zones already taken are greyed out when
 * picking. Switching a cohort off stops automatic offers in its zones; deleting
 * one archives it and frees its zones, once no rider is mapped to it.
 */

const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback
const idOf = (x) => String(x?.id || x?._id || "")

const ACTION_LABELS = {
  cohort_created: "Cohort created",
  cohort_renamed: "Cohort renamed",
  cohort_zones_changed: "Zones changed",
  cohort_updated: "Description changed",
  cohort_activated: "Cohort activated",
  cohort_deactivated: "Cohort deactivated",
  cohort_deleted: "Cohort deleted",
  rider_cohort_changed: "Rider cohort changed",
}

const describe = (value) => {
  if (value === null || value === undefined) return "—"
  if (typeof value !== "object") return String(value)
  if (Array.isArray(value.zones)) return value.zones.join(" + ") || "—"
  if ("name" in value) return value.name
  if ("cohort" in value) return value.cohort || "Unassigned"
  if ("isActive" in value) return value.isActive ? "Active" : "Inactive"
  if ("description" in value) return value.description || "—"
  return "—"
}

function StatusBadge({ active }) {
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
        active ? "bg-green-100 text-green-700" : "bg-slate-200 text-slate-600"
      }`}
    >
      {active ? "Active" : "Inactive"}
    </span>
  )
}

function Modal({ title, onClose, children, wide = false }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4" role="dialog" aria-modal="true">
      <div className={`my-6 w-full ${wide ? "max-w-5xl" : "max-w-2xl"} rounded-xl bg-white shadow-xl`}>
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-slate-100" aria-label="Close">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  )
}

/** Create or edit one cohort. `cohort` null = create. */
function CohortForm({ city, cohort, onClose, onSaved }) {
  const editing = Boolean(cohort)
  const [name, setName] = useState(cohort?.name || "")
  const [description, setDescription] = useState(cohort?.description || "")
  const [isActive, setIsActive] = useState(cohort ? cohort.isActive : true)
  const [selected, setSelected] = useState(() => new Set(cohort?.zoneIds || []))
  const [zones, setZones] = useState([])
  const [loadingZones, setLoadingZones] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(null)
  const savingRef = useRef(false)

  const initial = useMemo(
    () => JSON.stringify({ n: cohort?.name || "", d: cohort?.description || "", a: cohort ? cohort.isActive : true, z: [...(cohort?.zoneIds || [])].sort() }),
    [cohort],
  )
  const dirty = !saved && JSON.stringify({ n: name, d: description, a: isActive, z: [...selected].sort() }) !== initial

  const loadZones = useCallback(() => {
    setLoadingZones(true)
    adminAPI
      .getCohortZoneOptions({ cityId: city.id, ...(cohort ? { cohortId: idOf(cohort) } : {}) })
      .then((res) => setZones(res?.data?.data?.zones || []))
      .catch((err) => setError(errorText(err, "Could not load the city's zones")))
      .finally(() => setLoadingZones(false))
  }, [city.id, cohort])

  useEffect(() => {
    loadZones()
  }, [loadZones])

  // Closing the tab with unsaved changes asks first.
  useEffect(() => {
    if (!dirty) return undefined
    const warn = (e) => {
      e.preventDefault()
      e.returnValue = ""
    }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])

  const close = () => {
    if (dirty && !window.confirm("You have unsaved changes. Close without saving?")) return
    onClose()
  }

  const toggle = (zone) => {
    if (!zone.selectable && !selected.has(zone.id)) return
    setError("")
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(zone.id)) next.delete(zone.id)
      else next.add(zone.id)
      return next
    })
  }

  const pickedZones = zones.filter((z) => selected.has(z.id))
  const tooFew = selected.size < 2

  const save = async () => {
    if (savingRef.current) return
    if (!name.trim()) return setError("Cohort name is required.")
    if (tooFew) return setError("A cohort must contain a minimum of two zones.")

    if (editing) {
      const before = new Set(cohort.zoneIds || [])
      const removed = [...before].filter((z) => !selected.has(z))
      const added = [...selected].filter((z) => !before.has(z))
      const riders = cohort.riderCount || 0
      if ((removed.length || added.length) && riders) {
        const ok = window.confirm(
          `${riders} rider(s) are in ${cohort.name}. From their next order they will get orders from ${pickedZones
            .map((z) => z.name)
            .join(", ")} only. Orders they already have are not affected, and they will be told about the change.\n\nSave the new zones?`,
        )
        if (!ok) return
      }
      if (cohort.isActive && !isActive) {
        const ok = window.confirm(
          `Deactivate ${cohort.name}?\n\nNo new orders from its zones will be offered to riders automatically until it is switched on again. Orders already given out carry on.${
            riders ? `\n\n${riders} rider(s) are in it and will get no new orders from these zones; move them to another cohort if needed.` : ""
          }`,
        )
        if (!ok) return
      }
    }

    savingRef.current = true
    setSaving(true)
    setError("")
    try {
      const body = { name: name.trim(), description, isActive, zoneIds: [...selected] }
      const res = editing
        ? await adminAPI.updateCohort(idOf(cohort), { ...body, expectedUpdatedAt: cohort.updatedAt })
        : await adminAPI.createCohort({ ...body, cityId: city.id })
      const data = res?.data?.data || {}
      toast.success(res?.data?.message || (editing ? "Cohort details updated" : "Cohort created successfully"))
      if (data.ridersToReassign) {
        toast.warning(`${data.ridersToReassign} rider(s) are in this inactive cohort. Move them to another cohort if they should keep getting orders.`)
      }
      setSaved(data.cohort)
      onSaved?.(data.cohort)
      if (editing) onClose()
    } catch (err) {
      // The form keeps everything typed, so the admin can simply retry.
      setError(errorText(err, "Could not save the cohort. Check your connection and try again."))
      if (err?.response?.status === 409) loadZones()
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const startAnother = () => {
    setSaved(null)
    setName("")
    setDescription("")
    setIsActive(true)
    setSelected(new Set())
    setError("")
    loadZones()
  }

  if (saved && !editing) {
    return (
      <Modal title="Cohort created" onClose={onClose}>
        <p className="text-sm text-slate-700">
          <b>{saved.name}</b> ({saved.code}) was created in {city.name} with {saved.zones.map((z) => z.name).join(", ")}.
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">
            Done
          </button>
          <button
            type="button"
            onClick={startAnother}
            className="inline-flex items-center gap-2 rounded-lg bg-[#E64100] px-4 py-2 text-sm font-medium text-white"
          >
            <Plus className="h-4 w-4" /> Create Another Cohort
          </button>
        </div>
      </Modal>
    )
  }

  return (
    <Modal title={editing ? `Edit ${cohort.name}` : `Create cohort in ${city.name}`} onClose={close} wide>
      <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
        <div className="space-y-2">
          <p className="text-sm text-slate-600">
            Click zones on the map to add or remove them. Small zones are drawn on top of the zone they are inside. Grey zones are in another cohort or switched off.
          </p>
          {loadingZones ? (
            <div className="flex h-[360px] items-center justify-center rounded-lg border border-slate-200 text-sm text-slate-500">
              Loading zones…
            </div>
          ) : (
            <CohortZoneMap zones={zones} selected={selected} onToggle={toggle} />
          )}
        </div>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm">
              <span className="font-medium text-slate-700">City</span>
              <input className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2" value={city.name} readOnly />
            </label>
            <label className="block text-sm">
              <span className="font-medium text-slate-700">Cohort ID</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"
                value={cohort?.code || "Given on save"}
                readOnly
              />
            </label>
          </div>
          <label className="block text-sm">
            <span className="font-medium text-slate-700">
              Cohort name <span className="text-red-500">*</span>
            </span>
            <input
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
              value={name}
              maxLength={80}
              onChange={(e) => {
                setName(e.target.value)
                setError("")
              }}
              placeholder="e.g. North-East"
            />
          </label>
          <label className="block text-sm">
            <span className="font-medium text-slate-700">Description</span>
            <textarea
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
              rows={2}
              maxLength={300}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <div>
            <div className="flex items-center justify-between text-sm">
              <span className="font-medium text-slate-700">Zones</span>
              <span className={tooFew ? "text-amber-700" : "text-slate-600"}>
                {selected.size} selected{tooFew ? " (minimum 2)" : ""}
              </span>
            </div>
            <ul className="mt-2 max-h-52 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
              {zones.length === 0 && !loadingZones && (
                <li className="p-2 text-sm text-slate-500">This city has no zones yet. Draw them in Zone Setup first.</li>
              )}
              {zones.map((z) => {
                const picked = selected.has(z.id)
                const usable = z.selectable || picked
                return (
                  <li key={z.id} className={z.parentZoneId ? "pl-5" : ""}>
                    <label className={`flex items-start gap-2 rounded px-2 py-1 text-sm ${usable ? "cursor-pointer hover:bg-slate-50" : "opacity-60"}`}>
                      <input type="checkbox" className="mt-0.5" checked={picked} disabled={!usable} onChange={() => toggle(z)} />
                      <span>
                        <span className="font-medium text-slate-800">{z.name}</span>
                        {z.parentZoneName ? <span className="text-slate-500"> · inside {z.parentZoneName}</span> : null}
                        {z.smallZoneCount ? <span className="text-slate-500"> · {z.smallZoneCount} small zone(s) inside</span> : null}
                        {!usable && z.reason ? <span className="block text-xs text-slate-500">{z.reason}</span> : null}
                        {picked && !z.isActive ? <span className="block text-xs text-amber-700">Switched off</span> : null}
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          </div>

          <label className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <span className="font-medium text-slate-700">Cohort status</span>
            <span className="flex items-center gap-2">
              <span className="text-slate-600">{isActive ? "Active" : "Inactive"}</span>
              <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} aria-label="Active" />
            </span>
          </label>

          {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">
              Cancel
            </button>
            <button
              type="button"
              onClick={save}
              disabled={saving || tooFew || !name.trim()}
              className="inline-flex items-center gap-2 rounded-lg bg-[#E64100] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {editing ? "Save Changes" : "Save Cohort"}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function CohortView({ id, onClose, onEdit }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState("")

  useEffect(() => {
    adminAPI
      .getCohort(id)
      .then((res) => setData(res?.data?.data || null))
      .catch((err) => setError(errorText(err, "Could not load the cohort")))
  }, [id])

  const c = data?.cohort
  return (
    <Modal title={c ? `${c.name} (${c.code})` : "Cohort"} onClose={onClose}>
      {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!c && !error && <div className="text-sm text-slate-500">Loading…</div>}
      {c && (
        <div className="space-y-5 text-sm">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><div className="text-slate-500">City</div><div className="font-medium">{c.cityName}</div></div>
            <div><div className="text-slate-500">Status</div><StatusBadge active={c.isActive} /></div>
            <div><div className="text-slate-500">Riders</div><div className="font-medium">{c.riderCount}</div></div>
            <div><div className="text-slate-500">Orders under way</div><div className="font-medium">{c.ongoingOrders ?? 0}</div></div>
          </div>
          {c.description && <p className="text-slate-700">{c.description}</p>}
          <div>
            <h3 className="mb-1 flex items-center gap-1 font-semibold text-slate-800"><MapPin className="h-4 w-4" /> Zones</h3>
            <div className="flex flex-wrap gap-2">
              {c.zones.map((z) => (
                <span key={z.id} className="rounded-full bg-orange-50 px-2.5 py-1 text-orange-800">
                  {z.name}{z.isActive ? "" : " (switched off)"}
                </span>
              ))}
            </div>
          </div>
          <div>
            <h3 className="mb-1 flex items-center gap-1 font-semibold text-slate-800"><Users className="h-4 w-4" /> Riders</h3>
            {c.riders.length === 0 ? (
              <p className="text-slate-500">No riders yet. Assign this cohort on a rider's Add / Edit form.</p>
            ) : (
              <ul className="max-h-48 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200">
                {c.riders.map((r) => (
                  <li key={r.id} className="flex justify-between px-3 py-1.5">
                    <span>{r.name || "Rider"} <span className="text-slate-500">{r.phone}</span></span>
                    <span className="text-slate-500">{r.availabilityStatus}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="mb-1 flex items-center gap-1 font-semibold text-slate-800"><History className="h-4 w-4" /> History</h3>
            {data.history.length === 0 ? (
              <p className="text-slate-500">No changes recorded.</p>
            ) : (
              <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr><th className="px-2 py-1.5">When</th><th className="px-2 py-1.5">Activity</th><th className="px-2 py-1.5">Previous</th><th className="px-2 py-1.5">New</th><th className="px-2 py-1.5">By</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.history.map((h) => (
                      <tr key={h.id}>
                        <td className="px-2 py-1.5 whitespace-nowrap">{new Date(h.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</td>
                        <td className="px-2 py-1.5">{ACTION_LABELS[h.action] || h.action}</td>
                        <td className="px-2 py-1.5">{describe(h.before)}</td>
                        <td className="px-2 py-1.5">{describe(h.after)}</td>
                        <td className="px-2 py-1.5">{h.adminName || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div className="flex justify-end">
            <button type="button" onClick={() => onEdit(c)} className="inline-flex items-center gap-2 rounded-lg bg-[#E64100] px-4 py-2 text-white">
              <Edit className="h-4 w-4" /> Edit
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}

export default function Cohorts() {
  const [params, setParams] = useSearchParams()
  const [cities, setCities] = useState([])
  const [cityId, setCityId] = useState(params.get("city") || "")
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("")
  const [form, setForm] = useState(null) // { cohort: null | cohort }
  const [viewId, setViewId] = useState("")

  useEffect(() => {
    adminAPI
      .getCities({ limit: 500 })
      .then((res) => {
        const list = (res?.data?.data?.cities || []).filter((c) => c.isActive !== false)
        setCities(list)
        if (!cityId && list.length === 1) setCityId(idOf(list[0]))
      })
      .catch(() => toast.error("Could not load cities"))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const city = cities.find((c) => idOf(c) === cityId)

  const load = useCallback(() => {
    if (!cityId) return setData(null)
    setLoading(true)
    adminAPI
      .getCohorts({ cityId, ...(search.trim() ? { search: search.trim() } : {}), ...(status ? { status } : {}) })
      .then((res) => setData(res?.data?.data || null))
      .catch((err) => toast.error(errorText(err, "Could not load cohorts")))
      .finally(() => setLoading(false))
  }, [cityId, search, status])

  useEffect(() => {
    const t = setTimeout(load, 250)
    return () => clearTimeout(t)
  }, [load])

  const chooseCity = (id) => {
    setCityId(id)
    const next = new URLSearchParams(params)
    if (id) next.set("city", id)
    else next.delete("city")
    setParams(next, { replace: true })
  }

  const remove = async (cohort) => {
    if (cohort.riderCount) {
      toast.error(`${cohort.riderCount} rider(s) are in ${cohort.name}. Move them to another cohort or remove their cohort first.`)
      return
    }
    if (!window.confirm(`Delete ${cohort.name} (${cohort.code})?\n\nIts zones (${cohort.zones.map((z) => z.name).join(", ")}) become free for other cohorts. Past orders keep their cohort.`)) {
      return
    }
    try {
      const res = await adminAPI.deleteCohort(idOf(cohort))
      toast.success(res?.data?.message || "Cohort archived successfully")
      load()
    } catch (err) {
      toast.error(errorText(err, "Could not delete the cohort. Nothing was changed."))
      load()
    }
  }

  const totals = data?.totals || { total: 0, active: 0, inactive: 0 }
  const cohorts = data?.cohorts || []

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Layers className="h-6 w-6 text-[#E64100]" />
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Cohort Management</h1>
            <p className="text-sm text-slate-600">Group two or more zones of a city (small zones too). Riders in a cohort get orders from its zones only.</p>
          </div>
        </div>
        <select
          className="min-w-[220px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          value={cityId}
          onChange={(e) => chooseCity(e.target.value)}
          aria-label="City"
        >
          <option value="">Select a city…</option>
          {cities.map((c) => (
            <option key={idOf(c)} value={idOf(c)}>{c.name}</option>
          ))}
        </select>
      </div>

      {!cityId ? (
        <div className="rounded-xl border border-dashed border-slate-300 p-10 text-center text-slate-600">Please select a city.</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {[
              ["City", city?.name || data?.city?.name || "…"],
              ["Total cohorts", totals.total],
              ["Active cohorts", totals.active],
              ["Inactive cohorts", totals.inactive],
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
                  placeholder="Search by cohort name or ID"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select className="rounded-lg border border-slate-300 px-3 py-2 text-sm" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
                <option value="">All statuses</option>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
              <button
                type="button"
                onClick={() => city && setForm({ cohort: null })}
                disabled={!city}
                className="inline-flex items-center gap-2 rounded-lg bg-[#E64100] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                <Plus className="h-4 w-4" /> Create Cohort
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Cohort ID</th>
                    <th className="px-4 py-2.5">Cohort name</th>
                    <th className="px-4 py-2.5">Zones included</th>
                    <th className="px-4 py-2.5">Agents</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading && cohorts.length === 0 && (
                    <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">Loading…</td></tr>
                  )}
                  {!loading && cohorts.length === 0 && (
                    <tr><td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      {search || status ? "No cohort matches." : "No cohorts in this city yet. Create one from two or more zones."}
                    </td></tr>
                  )}
                  {cohorts.map((c) => (
                    <tr key={c.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-xs">{c.code}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-900">{c.name}</td>
                      <td className="px-4 py-2.5 text-slate-700">{c.zones.map((z) => z.name).join(", ")}</td>
                      <td className="px-4 py-2.5">{c.riderCount}</td>
                      <td className="px-4 py-2.5"><StatusBadge active={c.isActive} /></td>
                      <td className="px-4 py-2.5">
                        <div className="flex justify-end gap-1">
                          <button type="button" title="View" onClick={() => setViewId(c.id)} className="rounded p-1.5 text-slate-600 hover:bg-slate-100"><Eye className="h-4 w-4" /></button>
                          <button type="button" title="Edit" onClick={() => setForm({ cohort: c })} className="rounded p-1.5 text-blue-600 hover:bg-blue-50"><Edit className="h-4 w-4" /></button>
                          <button type="button" title="Delete" onClick={() => remove(c)} className="rounded p-1.5 text-red-600 hover:bg-red-50"><Trash2 className="h-4 w-4" /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {form && city && (
        <CohortForm
          key={form.cohort ? form.cohort.id : "new"}
          city={{ id: idOf(city), name: city.name }}
          cohort={form.cohort}
          onClose={() => {
            setForm(null)
            load()
          }}
          onSaved={() => load()}
        />
      )}
      {viewId && (
        <CohortView
          id={viewId}
          onClose={() => setViewId("")}
          onEdit={(c) => {
            setViewId("")
            setForm({ cohort: c })
          }}
        />
      )}
    </div>
  )
}
