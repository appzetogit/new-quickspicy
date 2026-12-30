import { useState, useEffect, useMemo } from "react"
import { Clock, Loader2, Radio, AlertTriangle, Search, ChevronLeft, ChevronRight } from "lucide-react"
import { adminAPI } from "@food/api"
import DutyPhotoButton from "@food/components/admin/DutyPhotoButton"
import { toDayInput } from "@food/utils/dayInput"

/**
 * When each rider went online and offline: every rider's shifts, newest first,
 * narrowed by name, dates, city and zone. One rider's shifts are also in the
 * delivery partner dialog.
 */

const PAGE_SIZE = 50

const fmt = (value) =>
  value
    ? new Date(value).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—"

const fmtDuration = (minutes) => {
  const total = Math.max(0, Number(minutes) || 0)
  const hours = Math.floor(total / 60)
  const mins = total % 60
  return hours ? `${hours}h ${mins}m` : `${mins}m`
}

const idOf = (x) => String(x?._id || x?.id || "")
const dataOf = (res) => res?.data?.data ?? {}

/** The last 7 days, in India. */
const defaultRange = () => {
  const now = Date.now()
  return { from: toDayInput(new Date(now - 6 * 86400000)), to: toDayInput(new Date(now)) }
}

const NO_DATA = { sessions: [], summary: null, pagination: { page: 1, total: 0, totalPages: 1 } }
const FIELD = "w-full text-sm rounded-lg border border-slate-300 px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"

export default function DutyLog() {
  const [cities, setCities] = useState([])
  const [zones, setZones] = useState([])
  const [filters, setFilters] = useState(() => ({ ...defaultRange(), cityId: "", zoneId: "", search: "" }))
  const [typed, setTyped] = useState("")
  const [page, setPage] = useState(1)
  const [data, setData] = useState(NO_DATA)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState("")

  useEffect(() => {
    adminAPI.getCities().then((res) => setCities(dataOf(res).cities || [])).catch(() => setCities([]))
    adminAPI.getZones().then((res) => setZones(dataOf(res).zones || [])).catch(() => setZones([]))
  }, [])

  const change = (patch) => {
    setPage(1)
    setFilters((prev) => ({ ...prev, ...patch }))
  }

  // Search once typing pauses, not on every letter.
  useEffect(() => {
    const search = typed.trim()
    if (search === filters.search) return undefined
    const timer = setTimeout(() => change({ search }), 350)
    return () => clearTimeout(timer)
  }, [typed, filters.search])

  useEffect(() => {
    if (!filters.from || !filters.to) return undefined
    let stale = false
    setLoading(true)
    setFailed("")
    const params = Object.fromEntries(Object.entries(filters).filter(([, value]) => value))
    adminAPI.getDutySessions({ ...params, page, limit: PAGE_SIZE })
      .then((res) => { if (!stale) setData({ ...NO_DATA, ...dataOf(res) }) })
      .catch((error) => {
        if (stale) return
        // Say so rather than showing an empty log, which reads as "never online".
        setFailed(error?.response?.data?.message || "Could not load the duty log.")
        setData(NO_DATA)
      })
      .finally(() => { if (!stale) setLoading(false) })
    return () => { stale = true }
  }, [filters, page])

  const cityZones = useMemo(
    () => zones.filter((z) => !filters.cityId || String(z.cityId || idOf(z.cityRef)) === filters.cityId),
    [zones, filters.cityId],
  )

  const { sessions, summary, pagination } = data

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
          <div className="flex items-center gap-3 mb-2">
            <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-teal-500 to-teal-700 flex items-center justify-center">
              <Clock className="w-5 h-5 text-white" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900">Duty Log</h1>
          </div>
          <p className="text-sm text-slate-600">
            When each delivery partner went online and offline, and how long they were on
            shift. All delivery partners are shown; use the filters to narrow the list.
          </p>

          <div className="mt-5 pt-5 border-t border-slate-200 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <Field label="Delivery partner">
              <span className="relative block">
                <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  placeholder="Name or phone"
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  className={`${FIELD} pl-9`}
                />
              </span>
            </Field>
            <Field label="City">
              <select className={FIELD} value={filters.cityId} onChange={(e) => change({ cityId: e.target.value, zoneId: "" })}>
                <option value="">All cities</option>
                {cities.map((c) => <option key={idOf(c)} value={idOf(c)}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Zone">
              <select className={FIELD} value={filters.zoneId} onChange={(e) => change({ zoneId: e.target.value })}>
                <option value="">All zones</option>
                {cityZones.map((z) => <option key={idOf(z)} value={idOf(z)}>{z.zoneName || z.name}</option>)}
              </select>
            </Field>
            <Field label="From">
              <input type="date" className={FIELD} value={filters.from} max={filters.to || undefined} onChange={(e) => change({ from: e.target.value })} />
            </Field>
            <Field label="To">
              <input type="date" className={FIELD} value={filters.to} min={filters.from || undefined} onChange={(e) => change({ to: e.target.value })} />
            </Field>
          </div>
        </div>

        {summary && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Stat label="Shifts in range" value={summary.totalSessions ?? 0} />
            <Stat label="Delivery partners" value={summary.riders ?? 0} />
            <Stat label="Time online" value={`${summary.totalHours ?? 0}h ${summary.remainderMinutes ?? 0}m`} emphasis />
            <Stat label="Still online" value={summary.onlineNow ?? 0} highlight={summary.onlineNow > 0} />
          </div>
        )}

        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
          {loading && !sessions.length ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-8 h-8 animate-spin text-teal-600" />
            </div>
          ) : failed ? (
            <p className="flex items-center gap-2 py-8 text-sm text-amber-700">
              <AlertTriangle className="w-4 h-4" />
              {failed}
            </p>
          ) : sessions.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500">
              No shifts for these filters. Shift tracking records from the day a rider first
              goes online; there is no history from before it was switched on.
            </p>
          ) : (
            <>
              <div className={`overflow-x-auto rounded-lg border border-slate-200 ${loading ? "opacity-60" : ""}`}>
                <table className="w-full">
                  <thead className="bg-slate-50">
                    <tr>
                      <Th>Delivery partner</Th>
                      <Th>Zone</Th>
                      <Th>Went online</Th>
                      <Th>Went offline</Th>
                      <Th>Photo</Th>
                      <Th align="right">Duration</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sessions.map((session) => (
                      <tr key={session.id} className="text-sm hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            title="Show only this delivery partner"
                            onClick={() => setTyped(session.rider.phone || session.rider.name)}
                            className="text-left font-medium text-blue-700 hover:underline"
                          >
                            {session.rider.name || "Unnamed"}
                          </button>
                          <p className="text-xs text-slate-500">{session.rider.phone}</p>
                        </td>
                        <td className="px-4 py-3 text-slate-700">
                          {session.rider.zone || (session.rider.city ? `${session.rider.city} (no zone)` : "No zone")}
                        </td>
                        <td className="px-4 py-3 text-slate-900 whitespace-nowrap">{fmt(session.wentOnlineAt)}</td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          {session.isOpen ? (
                            <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                              <Radio className="w-3.5 h-3.5" />
                              Still online
                            </span>
                          ) : (
                            <span className="text-slate-700">{fmt(session.wentOfflineAt)}</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <DutyPhotoButton photo={session.photo} />
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <span className="font-semibold text-slate-900">{fmtDuration(session.durationMinutes)}</span>
                          {session.closedBySystem && (
                            // The rider never went offline -- app killed, phone died.
                            // Flagged so these are not read as real worked hours.
                            <span
                              title="The app stopped without going offline; this shift was closed automatically."
                              className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200"
                            >
                              auto
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {pagination.totalPages > 1 && (
                <div className="mt-4 flex items-center justify-end gap-3 text-sm text-slate-600">
                  <button
                    type="button"
                    aria-label="Previous page"
                    disabled={page <= 1 || loading}
                    onClick={() => setPage(page - 1)}
                    className="p-1.5 rounded-lg border border-slate-300 disabled:opacity-40"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  Page {pagination.page} of {pagination.totalPages}
                  <button
                    type="button"
                    aria-label="Next page"
                    disabled={page >= pagination.totalPages || loading}
                    onClick={() => setPage(page + 1)}
                    className="p-1.5 rounded-lg border border-slate-300 disabled:opacity-40"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

const ALIGN = { left: "text-left", right: "text-right", center: "text-center" }

const Field = ({ label, children }) => (
  <label className="block">
    <span className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1">{label}</span>
    {children}
  </label>
)

const Th = ({ children, align = "left" }) => (
  <th
    className={`px-4 py-3 ${ALIGN[align]} text-[10px] font-bold uppercase tracking-wider text-slate-600`}
  >
    {children}
  </th>
)

const Stat = ({ label, value, emphasis = false, highlight = false }) => (
  <div
    className={`rounded-xl border p-4 ${
      highlight
        ? "border-emerald-200 bg-emerald-50"
        : emphasis
          ? "border-teal-200 bg-teal-50"
          : "border-slate-200 bg-white"
    }`}
  >
    <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
    <p
      className={`mt-1 text-lg font-bold ${
        highlight ? "text-emerald-700" : emphasis ? "text-teal-800" : "text-slate-900"
      }`}
    >
      {value}
    </p>
  </div>
)
