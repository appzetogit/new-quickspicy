import { useEffect, useMemo, useState } from "react"
import { adminAPI } from "@food/api"

/**
 * The cohort a rider works in, on Add / Edit rider.
 *
 * Lists the active cohorts of the rider's city (plus their current cohort if
 * it was switched off since, so it still shows). Below it, read-only: the
 * cohort's ID, zones, status, and whether the rider is assigned. A rider in a
 * cohort gets orders from its zones only; a rider with none gets the
 * orders of the zone they were given.
 *
 * value: cohortId ("" for none). onChange(cohortId, cohort|null).
 * onCohorts(list) hands the loaded list to the form (to narrow its zones).
 */
const idOf = (x) => String(x?.id || x?._id || "")
const key = (s) => String(s || "").trim().toLowerCase()

// The zones a cohort rider can be given: the cohort's zones, the small zones
// inside them, and the zone a small zone of the cohort is drawn inside (so the
// rider's main-zone picker can show it).
export function zonesOfCohort(zones = [], cohort) {
  if (!cohort) return zones
  const inCohort = new Set((cohort.zoneIds || []).map(String))
  const parents = new Set(
    zones.filter((z) => inCohort.has(idOf(z)) && z.parentZoneId).map((z) => String(z.parentZoneId)),
  )
  return zones.filter(
    (z) => inCohort.has(idOf(z)) || inCohort.has(String(z.parentZoneId || "")) || parents.has(idOf(z)),
  )
}

export default function RiderCohortPicker({ cities = [], cityName, value, currentCohortId = "", onChange, onCohorts, inputClass, error }) {
  const [cohorts, setCohorts] = useState([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState("")
  const city = cities.find((c) => key(c.name) === key(cityName))
  const cityId = idOf(city)

  useEffect(() => {
    if (!cityId) {
      setCohorts([])
      onCohorts?.([])
      return undefined
    }
    let alive = true
    setLoading(true)
    setLoadError("")
    adminAPI
      .getCohorts({ cityId })
      .then((res) => {
        if (!alive) return
        const list = res?.data?.data?.cohorts || []
        setCohorts(list)
        onCohorts?.(list)
      })
      .catch(() => alive && setLoadError("Could not load this city's cohorts"))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [cityId]) // eslint-disable-line react-hooks/exhaustive-deps

  const options = useMemo(
    () => cohorts.filter((c) => c.isActive || idOf(c) === String(currentCohortId || "")),
    [cohorts, currentCohortId],
  )
  const chosen = cohorts.find((c) => idOf(c) === String(value || "")) || null

  if (!cityName) return <p className="text-xs text-slate-500">Choose the city first.</p>

  return (
    <div className="space-y-2">
      <select
        className={inputClass}
        value={value || ""}
        disabled={loading}
        onChange={(e) => {
          const next = cohorts.find((c) => idOf(c) === e.target.value) || null
          onChange(next ? idOf(next) : "", next)
        }}
      >
        <option value="">{loading ? "Loading cohorts…" : options.length ? "No cohort" : "No cohorts in this city"}</option>
        {options.map((c) => (
          <option key={idOf(c)} value={idOf(c)}>
            {c.name} ({c.code}){c.isActive ? "" : " — inactive"}
          </option>
        ))}
      </select>
      {chosen ? (
        <div className="grid gap-x-4 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 p-2 text-xs text-slate-700 sm:grid-cols-2">
          <div><span className="text-slate-500">Cohort ID: </span><span className="font-mono">{chosen.code}</span></div>
          <div>
            <span className="text-slate-500">Cohort status: </span>
            <span className={chosen.isActive ? "text-emerald-700" : "text-red-600"}>{chosen.isActive ? "Active" : "Inactive"}</span>
          </div>
          <div className="sm:col-span-2"><span className="text-slate-500">Included zones: </span>{(chosen.zones || []).map((z) => z.name).join(", ")}</div>
          <div><span className="text-slate-500">Assignment: </span><span className="text-emerald-700">Assigned</span></div>
        </div>
      ) : (
        <p className="text-xs text-amber-700">No cohort chosen: gets orders from this rider's zone. If that zone is in a cohort, from all the cohort's zones.</p>
      )}
      {loadError ? <p className="text-xs text-red-600">{loadError}</p> : null}
      {error ? <p className="text-xs text-red-600">{error}</p> : null}
    </div>
  )
}
