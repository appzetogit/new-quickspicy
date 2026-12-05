import { useEffect, useMemo, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { ArrowLeft, Building2, Plus, Edit, Eye, Layers, MapPin } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"
import { zoneColor } from "@food/utils/zoneColors"
import CohortZoneMap from "@food/components/admin/zones/CohortZoneMap"

/**
 * One city: all of its zones on one map and in a list, with Add Zone (the city
 * already chosen) and a link to the city's cohorts. Clicking a zone on the map
 * opens it for editing.
 */
const errorText = (err, fallback) => err?.response?.data?.message || err?.message || fallback

export default function CityDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [city, setCity] = useState(null)
  const [error, setError] = useState("")

  useEffect(() => {
    let alive = true
    adminAPI
      .getCity(id)
      .then((res) => alive && setCity(res?.data?.data?.city || null))
      .catch((err) => alive && setError(errorText(err, "Could not load the city")))
    return () => {
      alive = false
    }
  }, [id])

  const zones = city?.zones || []
  // Every zone clickable on the map (CohortZoneMap greys out the rest).
  const mapZones = useMemo(() => zones.map((z) => ({ ...z, selectable: true })), [zones])
  const noneSelected = useMemo(() => new Set(), [])

  const addZone = () => {
    if (!city.isActive) {
      toast.error(`${city.name} is switched off. Switch it on in Cities before adding zones.`)
      return
    }
    navigate(`/admin/food/zone-setup/add?cityId=${city.id}`)
  }

  return (
    <div className="space-y-5 p-4 md:p-6">
      <button type="button" onClick={() => navigate("/admin/food/cities")} className="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900">
        <ArrowLeft className="h-4 w-4" /> All cities
      </button>

      {error && <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!city && !error && <div className="text-sm text-slate-500">Loading…</div>}

      {city && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-600">
                <Building2 className="h-5 w-5 text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-bold text-slate-900">
                  {city.name}
                  {!city.isActive && <span className="ml-2 rounded-full bg-slate-200 px-2 py-0.5 align-middle text-xs font-medium text-slate-600">Inactive</span>}
                </h1>
                <p className="text-sm text-slate-600">{city.state || "City"} · {zones.length} zone(s)</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => navigate(`/admin/food/cohorts?city=${city.id}`)}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                <Layers className="h-4 w-4" /> Cohorts ({city.cohortCount || 0})
              </button>
              <button
                type="button"
                onClick={addZone}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
              >
                <Plus className="h-4 w-4" /> Add Zone in {city.name}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {[
              ["Zones", zones.length],
              ["Active zones", city.activeZoneCount ?? zones.filter((z) => z.isActive).length],
              ["Restaurants", zones.reduce((n, z) => n + (z.restaurantCount || 0), 0)],
              ["Riders", zones.reduce((n, z) => n + (z.riderCount || 0), 0)],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
                <div className="mt-1 text-xl font-semibold text-slate-900">{value}</div>
              </div>
            ))}
          </div>

          {zones.length === 1 && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
              {city.name} has one zone covering it. To split the city into several zones, edit that zone's boundary to cover one area, then add zones for the other areas.
            </p>
          )}

          {zones.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-10 text-center text-slate-600">
              <MapPin className="mx-auto mb-2 h-8 w-8 text-slate-400" />
              No zones in {city.name} yet. Add its first zone.
            </div>
          ) : (
            <div className="grid gap-5 lg:grid-cols-[1fr_380px]">
              <div>
                <p className="mb-2 text-sm text-slate-600">Click a zone to edit it.</p>
                <CohortZoneMap
                  zones={mapZones}
                  selected={noneSelected}
                  onToggle={(z) => navigate(`/admin/food/zone-setup/edit/${z.id}`)}
                  height={440}
                />
              </div>
              <div className="rounded-xl border border-slate-200 bg-white">
                <div className="border-b border-slate-200 px-4 py-3 text-sm font-semibold text-slate-800">Zones in {city.name}</div>
                <ul className="max-h-[440px] divide-y divide-slate-100 overflow-y-auto">
                  {zones.map((z, i) => (
                    <li key={z.id} className="flex items-start justify-between gap-2 px-4 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-medium text-slate-900">
                          <span className="inline-block h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: zoneColor(z, i) }} />
                          <span className="truncate">{z.name}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500">
                          {z.isActive ? "Active" : "Inactive"} · {z.restaurantCount} restaurant(s) · {z.riderCount} rider(s)
                          {z.cohort ? ` · ${z.cohort.name} (${z.cohort.code})` : ""}
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <button type="button" title="View" onClick={() => navigate(`/admin/food/zone-setup/view/${z.id}`)} className="rounded p-1.5 text-slate-600 hover:bg-slate-100">
                          <Eye className="h-4 w-4" />
                        </button>
                        <button type="button" title="Edit" onClick={() => navigate(`/admin/food/zone-setup/edit/${z.id}`)} className="rounded p-1.5 text-blue-600 hover:bg-blue-50">
                          <Edit className="h-4 w-4" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
