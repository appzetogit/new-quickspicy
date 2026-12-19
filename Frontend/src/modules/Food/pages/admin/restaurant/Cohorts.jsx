import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { Layers, Plus, Search, Eye, Edit, Trash2, X, Loader2, Users, MapPin, History, RotateCcw } from "lucide-react"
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

/** City picker value that lists the cohorts of every city. */
const ALL_CITIES = "all"

const ACTION_LABELS = {
  cohort_created: "Cohort created",
  cohort_renamed: "Cohort renamed",
  cohort_zones_changed: "Zones changed",
  cohort_updated: "Description changed",
  cohort_activated: "Cohort activated",
  cohort_deactivated: "Cohort deactivated",
  cohort_deleted: "Cohort deleted",
  cohort_restored: "Cohort restored",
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

function StatusBadge({ active, archived = false }) {
  if (archived) return <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">Archived</span>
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

/**
 * Create, edit or restore one cohort. `cohort` null = create (the city is
 * picked in the form); an archived cohort = restore (its zones were freed when
 * it was archived, so they are picked again, the old ones ticked where free).
 */
function CohortForm({ city: startCity, cities = [], cohort, onClose, onSaved }) {
  const restoring = cohort?.status === "archived"
  const editing = Boolean(cohort) && !restoring
  const [city, setCity] = useState(() =>
    cohort ? { id: cohort.cityId, name: cohort.cityName } : startCity || null,
  )
  const [name, setName] = useState(cohort?.name || "")
  const [description, setDescription] = useState(cohort?.description || "")
  const [isActive, setIsActive] = useState(cohort ? (restoring ? true : cohort.isActive) : true)
  const [selected, setSelected] = useState(() => new Set(restoring ? [] : cohort?.zoneIds || []))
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
    if (!city?.id) {
      setZones([])
      setLoadingZones(false)
      return
    }
    setLoadingZones(true)
    adminAPI
      .getCohortZoneOptions({ cityId: city.id, ...(cohort ? { cohortId: idOf(cohort) } : {}) })
      .then((res) => {
        const list = res?.data?.data?.zones || []
        setZones(list)
        // Restoring: tick the zones it had, where they are still free.
        if (restoring) {
          const former = new Set((cohort.formerZoneNames || []).map((n) => String(n).trim().toLowerCase()))
          setSelected(new Set(list.filter((z) => z.selectable && former.has(String(z.name).trim().toLowerCase())).map((z) => z.id)))
        }
      })
      .catch((err) => setError(errorText(err, "Could not load the city's zones")))
      .finally(() => setLoadingZones(false))
  }, [city?.id, cohort, restoring])

  const chooseCity = (id) => {
    const next = cities.find((c) => idOf(c) === id)
    setCity(next ? { id: idOf(next), name: next.name } : null)
    setSelected(new Set())
    setError("")
  }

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
    if (!city?.id) return setError("Choose the city of the cohort.")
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
      const res = restoring
        ? await adminAPI.restoreCohort(idOf(cohort), body)
        : editing
          ? await adminAPI.updateCohort(idOf(cohort), { ...body, expectedUpdatedAt: cohort.updatedAt })
          : await adminAPI.createCohort({ ...body, cityId: city.id })
      const data = res?.data?.data || {}
      toast.success(res?.data?.message || (restoring ? "Cohort restored successfully" : editing ? "Cohort details updated" : "Cohort created successfully"))
      if (data.ridersToReassign) {
        toast.warning(`${data.ridersToReassign} rider(s) are in this inactive cohort. Move them to another cohort if they should keep getting orders.`)
      }
      setSaved(data.cohort)
      onSaved?.(data.cohort)
      if (editing || restoring) onClose()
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

  if (saved && !editing && !restoring) {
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
    <Modal
      title={restoring ? `Restore ${cohort.name}` : editing ? `Edit ${cohort.name}` : city ? `Create cohort in ${city.name}` : "Create cohort"}
      onClose={close}
      wide
    >
      {restoring && (
        <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          Its zones were freed when it was archived. Pick two or more zones again
          {cohort.formerZoneNames?.length ? ` (it had ${cohort.formerZoneNames.join(", ")}; those still free are ticked)` : ""}.
        </p>
      )}
      <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
        <div className="space-y-2">
          <p className="text-sm text-slate-600">
            Click zones on the map to add or remove them. Grey zones are in another cohort or switched off.
          </p>
          {!city?.id ? (
            <div className="flex h-[360px] items-center justify-center rounded-lg border border-dashed border-slate-300 text-sm text-slate-500">
              Choose a city to see its zones.
            </div>
          ) : loadingZones ? (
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
              <span className="font-medium text-slate-700">
                City {!cohort && <span className="text-red-500">*</span>}
              </span>
              {cohort ? (
                <input className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2" value={city?.name || ""} readOnly />
              ) : (
                <select
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2"
                  value={city?.id || ""}
                  onChange={(e) => chooseCity(e.target.value)}
                  aria-label="Cohort city"
                >
                  <option value="">Select a city…</option>
                  {cities.map((c) => (
                    <option key={idOf(c)} value={idOf(c)}>{c.name}</option>
                  ))}
                </select>
              )}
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
              {city?.id && zones.length === 0 && !loadingZones && (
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
              disabled={saving || tooFew || !name.trim() || !city?.id}
              className="inline-flex items-center gap-2 rounded-lg bg-[#E64100] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {restoring ? "Restore Cohort" : editing ? "Save Changes" : "Save Cohort"}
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
            <div><div className="text-slate-500">Riders</div><div className="font-medium">{(c.riderCount || 0) + (c.zoneRiderCount || 0)}</div></div>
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
                    <span>{r.name || "Rider"} <span className="text-slate-500">{r.phone}{r.viaZone ? ` · through ${r.viaZone}` : ""}</span></span>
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

  const allCities = cityId === ALL_CITIES
  const city = cities.find((c) => idOf(c) === cityId)

  const load = useCallback(() => {
    if (!cityId) return setData(null)
    setLoading(true)
    adminAPI
      .getCohorts({ ...(cityId === ALL_CITIES ? {} : { cityId }), ...(search.trim() ? { search: search.trim() } : {}), ...(status ? { status } : {}) })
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

  const activate = async (cohort) => {
    try {
      const res = await adminAPI.updateCohort(idOf(cohort), { isActive: true, expectedUpdatedAt: cohort.updatedAt })
      toast.success(res?.data?.message || `${cohort.name} activated`)
    } catch (err) {
      toast.error(errorText(err, "Could not activate the cohort. Nothing was changed."))
    }
    load()
  }

  const totals = data?.totals || { total: 0, active: 0, inactive: 0, archived: 0 }
  const cohorts = data?.cohorts || []

  return (
    <div className="space-y-5 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Layers className="h-6 w-6 text-[#E64100]" />
          <div>
            <h1 className="text-xl font-semibold text-slate-900">Cohort Management</h1>
            <p className="text-sm text-slate-600">Group two or more zones of a city. They become one big area: every rider in the cohort, or given any of its zones, gets orders from all of them.</p>
          </div>
        </div>
        <select
          className="min-w-[220px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          value={cityId}
          onChange={(e) => chooseCity(e.target.value)}
          aria-label="City"
        >
          <option value="">Select a city…</option>
          <option value={ALL_CITIES}>All cities</option>
          {cities.map((c) => (
            <option key={idOf(c)} value={idOf(c)}>{c.name}</option>
          ))}
        </select>
      </div>

      {!cityId ? (
        <div className="rounded-xl border border-dashed border-slate-300 p-10 text-center text-slate-600">Please select a city.</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            {[
              ["City", allCities ? "All cities" : city?.name || data?.city?.name || "…"],
              ["Total cohorts", totals.total],
              ["Active cohorts", totals.active],
              ["Inactive cohorts", totals.inactive],
              ["Archived cohorts", totals.archived ?? 0],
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
                <option value="archived">Archived</option>
              </select>
              <button
                type="button"
                onClick={() => setForm({ cohort: null })}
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
                    {allCities && <th className="px-4 py-2.5">City</th>}
                    <th className="px-4 py-2.5">Zones included</th>
                    <th className="px-4 py-2.5">Agents</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading && cohorts.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">Loading…</td></tr>
                  )}
                  {!loading && cohorts.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                      {status === "archived" ? "No archived cohorts." : search || status ? "No cohort matches." : allCities ? "No cohorts yet. Create one from two or more zones." : "No cohorts in this city yet. Create one from two or more zones."}
                    </td></tr>
                  )}
                  {cohorts.map((c) => (
                    <tr key={c.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-xs">{c.code}</td>
                      <td className="px-4 py-2.5 font-medium text-slate-900">{c.name}</td>
                      {allCities && <td className="px-4 py-2.5 text-slate-700">{c.cityName}</td>}
                      <td className="px-4 py-2.5 text-slate-700">
                        {c.status === "archived"
                          ? <span className="text-slate-500">{c.formerZoneNames?.length ? `Had ${c.formerZoneNames.join(", ")}` : "—"}</span>
                          : c.zones.map((z) => z.name).join(", ")}
                      </td>
                      <td className="px-4 py-2.5">{(c.riderCount || 0) + (c.zoneRiderCount || 0)}</td>
                      <td className="px-4 py-2.5"><StatusBadge active={c.isActive} archived={c.status === "archived"} /></td>
                      <td className="px-4 py-2.5">
                        {c.status === "archived" ? (
                          <div className="flex justify-end">
                            <button type="button" onClick={() => setForm({ cohort: c })} className="inline-flex items-center gap-1 rounded-lg border border-[#E64100] px-3 py-1 text-xs font-medium text-[#E64100] hover:bg-orange-50">
                              <RotateCcw className="h-3.5 w-3.5" /> Restore
                            </button>
                          </div>
                        ) : (
                          <div className="flex justify-end gap-1">
                            {!c.isActive && (
                              <button type="button" title="Activate" onClick={() => activate(c)} className="rounded-lg border border-green-600 px-2 py-1 text-xs font-medium text-green-700 hover:bg-green-50">Activate</button>
                            )}
                            <button type="button" title="View" onClick={() => setViewId(c.id)} className="rounded p-1.5 text-slate-600 hover:bg-slate-100"><Eye className="h-4 w-4" /></button>
                            <button type="button" title="Edit" onClick={() => setForm({ cohort: c })} className="rounded p-1.5 text-blue-600 hover:bg-blue-50"><Edit className="h-4 w-4" /></button>
                            <button type="button" title="Delete" onClick={() => remove(c)} className="rounded p-1.5 text-red-600 hover:bg-red-50"><Trash2 className="h-4 w-4" /></button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {form && (
        <CohortForm
          key={form.cohort ? form.cohort.id : "new"}
          city={city ? { id: idOf(city), name: city.name } : null}
          cities={cities}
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
