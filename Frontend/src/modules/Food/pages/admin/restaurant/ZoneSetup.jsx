import { useState, useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { MapPin, Plus, Search, Edit, Trash2, Eye, Map as MapIcon, Bike, Building2, ChevronRight } from "lucide-react"
import { adminAPI } from "@food/api"
import { zoneColor } from "@food/utils/zoneColors"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}


export default function ZoneSetup() {
  const navigate = useNavigate()
  const [zones, setZones] = useState([])
  const [loading, setLoading] = useState(true)
  const [searchQuery, setSearchQuery] = useState("")
  const [cityFilter, setCityFilter] = useState("")
  const [cities, setCities] = useState([])

  useEffect(() => {
    fetchZones()
  }, [])

  // Derived from the zones that exist, so a city with none is never offered.
  useEffect(() => {
    adminAPI
      .getZoneCities()
      .then((res) => setCities(res?.data?.data?.cities ?? []))
      .catch(() => setCities([]))
  }, [zones])

  const fetchZones = async () => {
    try {
      setLoading(true)
      const response = await adminAPI.getZones()
      if (response.data?.success && response.data.data?.zones) {
        setZones(response.data.data.zones)
      }
    } catch (error) {
      debugError("Error fetching zones:", error)
      setZones([])
    } finally {
      setLoading(false)
    }
  }


  const handleDeleteZone = async (zoneId) => {
    // What still depends on the zone. The server refuses the delete anyway;
    // asking first lets the admin see why before confirming.
    let deps = null
    try {
      const res = await adminAPI.getZoneDependencies(zoneId)
      deps = res?.data?.data || null
    } catch (error) {
      if (error.response?.status === 404) {
        alert("This zone is no longer available.")
        fetchZones()
        return
      }
      debugError("Error loading zone dependencies:", error)
    }
    if (deps && !deps.canDelete) {
      const reasons = []
      if (deps.smallZones) reasons.push(`${deps.smallZones} small zone(s) inside it`)
      if (deps.riders) reasons.push(`${deps.riders} rider(s) assigned to it`)
      if (deps.ongoingOrders) reasons.push(`${deps.ongoingOrders} order(s) still in progress`)
      if (deps.restaurants) reasons.push(`${deps.restaurants} restaurant(s) in it`)
      if (deps.cohort) reasons.push(`it is in cohort ${deps.cohort.name} (${deps.cohort.code})`)
      alert(`${deps.name} cannot be deleted yet:\n- ${reasons.join("\n- ")}\n\nMove or finish these first.`)
      return
    }
    const name = deps?.name || "this zone"
    if (!window.confirm(
      `Delete ${name}?\nAssigned riders: ${deps?.riders ?? 0}\n\nThis may affect rider assignments and order allocation. Past orders keep their zone.`,
    )) {
      return
    }
    try {
      await adminAPI.deleteZone(zoneId)
      alert("Zone deleted successfully!")
      fetchZones()
    } catch (error) {
      debugError("Error deleting zone:", error)
      alert(error.response?.data?.message || "Failed to delete zone")
    }
  }

  // Each main zone followed by its small zones, so they read as one group.
  const ordered = (() => {
    const idOf = (z) => String(z._id || z.id)
    const childrenOf = new Map()
    for (const z of zones) {
      if (!z.parentZoneId) continue
      const key = String(z.parentZoneId)
      if (!childrenOf.has(key)) childrenOf.set(key, [])
      childrenOf.get(key).push(z)
    }
    const out = []
    const placed = new Set()
    for (const z of zones) {
      if (z.parentZoneId) continue
      out.push(z)
      placed.add(idOf(z))
      for (const c of (childrenOf.get(idOf(z)) || []).sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
        out.push(c)
        placed.add(idOf(c))
      }
    }
    // A small zone whose main zone is filtered out or missing still shows.
    for (const z of zones) if (!placed.has(idOf(z))) out.push(z)
    return out
  })()

  const filteredZones = ordered.filter((zone) => {
    // Exact on city, because the options come from the zones themselves --
    // a loose match would make "Indore" also select "Indore Rural".
    if (cityFilter && zone.city !== cityFilter) return false
    if (!searchQuery.trim()) return true
    const q = searchQuery.toLowerCase()
    return (
      zone.name?.toLowerCase().includes(q) ||
      zone.serviceLocation?.toLowerCase().includes(q) ||
      zone.city?.toLowerCase().includes(q)
    )
  })

  // Zones grouped under their city, cities A-Z. A city is the parent of its
  // zones; a zone is never shown as if it were a city.
  const cityOf = (zone) => zone.cityRef?.name || zone.city || "No city"
  const groups = (() => {
    const byCity = new Map()
    for (const zone of filteredZones) {
      const name = cityOf(zone)
      if (!byCity.has(name)) byCity.set(name, { name, cityId: zone.cityId || zone.cityRef?.id || "", zones: [] })
      byCity.get(name).zones.push(zone)
    }
    return [...byCity.values()].sort((a, b) => a.name.localeCompare(b.name))
  })()

  // The tiles follow the city filter (not the search box): how many zones the
  // city has, and how many of them are switched on.
  const inCity = zones.filter((z) => !cityFilter || z.city === cityFilter)
  const activeCount = inCity.filter((z) => z.isActive).length
  const tiles = [
    { label: "City", value: cityFilter || `All cities (${new Set(zones.map(cityOf)).size})` },
    { label: "Total zones", value: inCity.length },
    { label: "Active", value: activeCount, tone: "text-emerald-700" },
    { label: "Inactive", value: inCity.length - activeCount, tone: "text-slate-500" },
  ]
  const formatDate = (value) =>
    value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—"

  return (
    <div className="p-2 lg:p-3 bg-slate-50 min-h-screen">
      <div className="w-full mx-auto max-w-7xl">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between mb-6">
          <div className="flex items-center gap-3 mb-4 md:mb-0">
            <div className="w-10 h-10 rounded-lg bg-red-500 flex items-center justify-center">
              <MapPin className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">Zone Setup</h1>
              <p className="text-sm text-slate-600">Delivery zones, grouped by city. A city has many zones; add cities in Cities.</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => navigate("/admin/food/cities")}
              className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 transition-colors"
            >
              <Building2 className="w-5 h-5" />
              <span>Cities</span>
            </button>
            <button
              onClick={() => navigate("/admin/food/zone-setup/delivery-boy-view")}
              className="flex items-center gap-2 px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition-colors"
            >
              <Bike className="w-5 h-5" />
              <span>Delivery Boy View</span>
            </button>
            <button
              onClick={() => navigate("/admin/food/zone-setup/map")}
              className="flex items-center gap-2 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors"
            >
              <MapIcon className="w-5 h-5" />
              <span>View Map</span>
            </button>
            <button
              onClick={() => navigate("/admin/food/zone-setup/add")}
              className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              <Plus className="w-5 h-5" />
              <span>Add Zone</span>
            </button>
          </div>
        </div>

        {/* Search Bar */}
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-4 mb-6">
          <div className="flex flex-col gap-3 sm:flex-row">
            <select
              value={cityFilter}
              onChange={(e) => setCityFilter(e.target.value)}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 sm:w-56"
              aria-label="Filter by city"
            >
              <option value="">All cities</option>
              {cities.map((c) => (
                <option key={c.city} value={c.city}>
                  {c.city} ({c.zones})
                </option>
              ))}
            </select>
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-slate-400" />
            <input
              type="text"
              placeholder="Search zones by name or location..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          </div>
        </div>

        {/* Zone counts */}
        {!loading ? (
          <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
            {tiles.map((t) => (
              <div key={t.label} className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
                <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{t.label}</p>
                <p className={`mt-1 truncate text-xl font-semibold ${t.tone || "text-slate-900"}`} title={String(t.value)}>
                  {t.value}
                </p>
              </div>
            ))}
          </div>
        ) : null}

        {/* Zones List */}
        {loading ? (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-8 text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto mb-4"></div>
            <p className="text-slate-600">Loading zones...</p>
          </div>
        ) : filteredZones.length === 0 ? (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-12 text-center">
            <MapPin className="w-16 h-16 text-slate-400 mx-auto mb-4" />
            <h3 className="text-lg font-semibold text-slate-900 mb-2">No zones found</h3>
            <p className="text-slate-600 mb-6">
              {searchQuery ? "Try adjusting your search query" : "Create your first delivery zone to get started"}
            </p>
            {!searchQuery && (
              <button
                onClick={() => navigate("/admin/food/zone-setup/add")}
                className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
              >
                <Plus className="w-5 h-5" />
                <span>Add Zone</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-6">
            {groups.map((group) => (
            <section key={group.name} className="rounded-xl border border-slate-200 bg-slate-100/60 p-3">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2">
                  <Building2 className="h-5 w-5 text-blue-600" />
                  <h2 className="text-lg font-semibold text-slate-900">{group.name}</h2>
                  <span className="rounded-full bg-white px-2 py-0.5 text-xs font-medium text-slate-600 border border-slate-200">
                    {group.zones.length} zone{group.zones.length === 1 ? "" : "s"}
                  </span>
                </div>
                {group.cityId ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => navigate(`/admin/food/zone-setup/add?cityId=${group.cityId}`)}
                      className="inline-flex items-center gap-1 rounded-lg bg-white border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
                    >
                      <Plus className="h-4 w-4" /> Add zone in {group.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate(`/admin/food/cities/${group.cityId}`)}
                      className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-blue-700 hover:bg-blue-50"
                    >
                      Open city <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {group.zones.map((zone) => (
              <div
                key={zone._id || zone.id}
                className={`bg-white rounded-lg shadow-sm border p-6 hover:shadow-md transition-shadow ${
                  zone.smallZoneCount && !zone.parentZoneId ? "border-orange-300" : "border-slate-200"
                }`}
                // The zone's colour down the left edge, as on the map.
                style={{ borderLeft: `6px solid ${zoneColor(zone, zones.indexOf(zone))}` }}
              >
                <div className="flex items-start justify-between mb-4">
                  <div className="flex-1">
                    <h3 className="text-lg font-semibold text-slate-900 mb-1 flex items-center gap-2">
                      <span
                        className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-slate-300"
                        style={{ backgroundColor: zoneColor(zone, zones.indexOf(zone)) }}
                        title={`Zone colour ${zoneColor(zone, zones.indexOf(zone))}`}
                      />
                      {zone.name || "Unnamed Zone"}
                    </h3>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => navigate(`/admin/food/zone-setup/view/${zone._id || zone.id}`)}
                      className="p-2 text-slate-600 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                      title="View"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => navigate(`/admin/food/zone-setup/edit/${zone._id || zone.id}`)}
                      className="p-2 text-slate-600 hover:text-green-600 hover:bg-green-50 rounded-lg transition-colors"
                      title="Edit"
                    >
                      <Edit className="w-4 h-4" />
                    </button>
                    <button
                      data-admin-delete onClick={() => handleDeleteZone(zone._id || zone.id)}
                      className="p-2 text-slate-600 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                      title="Delete"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <div className="space-y-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Colour:</span>
                    <span className="font-mono text-xs font-medium text-slate-900">{zoneColor(zone, zones.indexOf(zone))}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Unit:</span>
                    <span className="font-medium text-slate-900">{zone.unit || "km"}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Status:</span>
                    <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                      zone.isActive ? "bg-green-100 text-green-800" : "bg-slate-100 text-slate-800"
                    }`}>
                      {zone.isActive ? "Active" : "Inactive"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Riders:</span>
                    <span className="font-medium text-slate-900">
                      {zone.riderCount ?? 0}
                      {zone.riderCount ? (
                        <span className="ml-1 text-xs font-normal text-slate-500">({zone.activeRiderCount ?? 0} approved)</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Restaurants:</span>
                    <span className="font-medium text-slate-900">{zone.restaurantCount ?? 0}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Zone ID:</span>
                    <span className="font-mono text-xs text-slate-700" title={String(zone._id || zone.id)}>
                      {String(zone._id || zone.id).slice(-8).toUpperCase()}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Created:</span>
                    <span className="text-slate-900">{formatDate(zone.createdAt)}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Last updated:</span>
                    <span className="text-slate-900">{formatDate(zone.updatedAt)}</span>
                  </div>
                  {zone.coordinates && zone.coordinates.length > 0 && (
                    <div className="flex items-center justify-between">
                      <span className="text-slate-600">Points:</span>
                      <span className="font-medium text-slate-900">{zone.coordinates.length}</span>
                    </div>
                  )}
                </div>
              </div>
            ))}
              </div>
            </section>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

