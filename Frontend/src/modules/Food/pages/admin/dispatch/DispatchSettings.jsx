import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { toast } from "sonner"
import { Loader2, Save } from "lucide-react"
import { adminAPI } from "@food/api"

/**
 * Dispatch Settings: how orders get a rider.
 *
 * Automatic: offered to nearby online riders, first to accept wins.
 * Manual: nothing is offered; an admin assigns each order from Assign Rider.
 * A platform-wide default (super admin) and a per-zone override.
 */

const errText = (e, f) => e?.response?.data?.message || e?.message || f
const dataOf = (res) => res?.data?.data ?? res?.data ?? {}

const MANUAL_WARNING = (where) =>
  `New orders ${where} won't be offered to riders. Someone must assign each order from Order Management → Assign Rider, or it won't be delivered.\n\nContinue?`

const DEFAULT_OFFLINE = "23:30"
/** "23:30" -> "11:30 pm" */
const clock = (time) => {
  if (!time || time === "off") return "Off"
  const [h, m] = time.split(":").map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`
}

/** One zone's automatic offline: follow, off, or a time saved with the button. */
function ZoneOffline({ zone, platformTime, saving, onSave }) {
  const [time, setTime] = useState(zone.riderAutoOfflineTime || "")
  useEffect(() => setTime(zone.riderAutoOfflineTime || ""), [zone.riderAutoOfflineTime])
  const mode = !time ? "default" : time === "off" ? "off" : "time"
  const change = (value) => {
    if (value === "time") return setTime(zone.effectiveAutoOfflineTime === "off" ? DEFAULT_OFFLINE : zone.effectiveAutoOfflineTime)
    return onSave(zone, value === "off" ? "off" : null)
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label={`Automatic offline in ${zone.name}`}
        value={mode}
        disabled={saving}
        onChange={(e) => change(e.target.value)}
        className="px-2 py-1.5 text-sm rounded-lg border border-slate-300 bg-white"
      >
        <option value="default">{zone.parentZoneName ? "Follow the main zone" : `Platform default (${clock(platformTime)})`}</option>
        <option value="time">Own time</option>
        <option value="off">Off</option>
      </select>
      {mode === "time" && (
        <>
          <input
            type="time"
            aria-label={`Offline time in ${zone.name}`}
            value={time}
            disabled={saving}
            // An emptied box must not read as "default".
            onChange={(e) => e.target.value && setTime(e.target.value)}
            className="px-2 py-1.5 text-sm rounded-lg border border-slate-300"
          />
          {time !== zone.riderAutoOfflineTime && (
            <button type="button" disabled={saving} onClick={() => onSave(zone, time)} className="px-3 py-1.5 text-sm font-medium rounded-lg bg-blue-600 text-white disabled:opacity-60">
              Save
            </button>
          )}
        </>
      )}
    </div>
  )
}

export default function DispatchSettings() {
  const [data, setData] = useState(null)
  const [form, setForm] = useState({ dispatchMode: "auto", riderAcceptWindowSeconds: 45, manualAcceptWindowSeconds: 120, manualQueueAlertMinutes: 5, maxActiveOrdersPerRider: 1, maxRequestsPerRider: 3, retryIntervalSeconds: "", restaurantArrivalMeters: 50, customerArrivalMeters: 50, riderPhotoMode: "off", riderPhotoKeepDays: 90, riderAutoOfflineTime: DEFAULT_OFFLINE })
  const [saving, setSaving] = useState("")

  const load = async () => {
    try {
      const d = dataOf(await adminAPI.getDispatchSettings())
      setData(d)
      setForm({
        dispatchMode: d.dispatchMode || "auto",
        riderAcceptWindowSeconds: d.riderAcceptWindowSeconds || 45,
        manualAcceptWindowSeconds: d.manualAcceptWindowSeconds || 120,
        manualQueueAlertMinutes: d.manualQueueAlertMinutes || 5,
        maxActiveOrdersPerRider: d.maxActiveOrdersPerRider || 1,
        maxRequestsPerRider: d.maxRequestsPerRider || 3,
        retryIntervalSeconds: d.retryIntervalSeconds ?? "",
        restaurantArrivalMeters: d.restaurantArrivalMeters || 50,
        customerArrivalMeters: d.customerArrivalMeters || 50,
        riderPhotoMode: d.riderPhotoMode || "off",
        riderPhotoKeepDays: d.riderPhotoKeepDays || 90,
        riderAutoOfflineTime: d.riderAutoOfflineTime || DEFAULT_OFFLINE,
      })
    } catch (e) {
      toast.error(errText(e, "Could not load dispatch settings"))
    }
  }
  useEffect(() => {
    load()
  }, [])

  const saveGlobal = async () => {
    if (form.dispatchMode === "manual" && data?.dispatchMode !== "manual" && !window.confirm(MANUAL_WARNING("in every zone that follows the default"))) return
    try {
      setSaving("global")
      setData(dataOf(await adminAPI.updateDispatchSettings({
        dispatchMode: form.dispatchMode,
        riderAcceptWindowSeconds: Number(form.riderAcceptWindowSeconds),
        manualAcceptWindowSeconds: Number(form.manualAcceptWindowSeconds),
        manualQueueAlertMinutes: Number(form.manualQueueAlertMinutes),
        maxActiveOrdersPerRider: Number(form.maxActiveOrdersPerRider),
        maxRequestsPerRider: Number(form.maxRequestsPerRider),
        retryIntervalSeconds: form.retryIntervalSeconds === "" ? null : Number(form.retryIntervalSeconds),
        restaurantArrivalMeters: Number(form.restaurantArrivalMeters),
        customerArrivalMeters: Number(form.customerArrivalMeters),
        riderPhotoMode: form.riderPhotoMode,
        riderPhotoKeepDays: Number(form.riderPhotoKeepDays),
        riderAutoOfflineTime: form.riderAutoOfflineTime,
      })))
      toast.success("Dispatch settings saved")
    } catch (e) {
      toast.error(errText(e, "Could not save"))
    } finally {
      setSaving("")
    }
  }

  const setZoneOffline = async (zone, value) => {
    try {
      setSaving(zone.id)
      await adminAPI.updateZoneAutoOffline(zone.id, value)
      toast.success(`${zone.name}: automatic offline ${value === "off" ? "is off" : value ? `at ${clock(value)}` : "follows the default"}`)
      await load()
    } catch (e) {
      toast.error(errText(e, "Could not change the zone"))
    } finally {
      setSaving("")
    }
  }

  const setZone = async (zone, value) => {
    const mode = value === "default" ? null : value
    const effective = mode || data?.dispatchMode
    if (effective === "manual" && zone.effectiveMode !== "manual" && !window.confirm(MANUAL_WARNING(`in ${zone.name}`))) return
    try {
      setSaving(zone.id)
      await adminAPI.updateZoneDispatchMode(zone.id, mode)
      toast.success(`${zone.name}: ${effective === "manual" ? "manual" : "automatic"} assignment`)
      await load()
    } catch (e) {
      toast.error(errText(e, "Could not change the zone"))
    } finally {
      setSaving("")
    }
  }

  if (!data) {
    return (
      <div className="flex h-[320px] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-slate-400" />
      </div>
    )
  }

  return (
    <div className="p-3 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-4xl mx-auto space-y-4">
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h1 className="text-xl font-bold text-slate-900">Dispatch Settings</h1>
          <p className="text-sm text-slate-500 mt-1">
            <b>Automatic</b>: orders are offered to nearby online riders and the first to accept gets it.{" "}
            <b>Manual</b>: nothing is offered — an admin assigns each order from{" "}
            <Link to="/admin/food/dispatch/assign" className="text-blue-600 underline">Assign Rider</Link>.
          </p>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
          <h2 className="text-base font-semibold text-slate-900">Platform default</h2>
          <div className="flex flex-wrap gap-2">
            {["auto", "manual"].map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setForm((f) => ({ ...f, dispatchMode: m }))}
                className={`px-4 py-2 rounded-lg text-sm border ${form.dispatchMode === m ? "bg-blue-600 text-white border-blue-600" : "bg-white text-slate-700 border-slate-300"}`}
              >
                {m === "auto" ? "Automatic" : "Manual"}
              </button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm text-slate-700">
              Rider photo when going online (once a day)
              <select
                value={form.riderPhotoMode}
                onChange={(e) => setForm((f) => ({ ...f, riderPhotoMode: e.target.value }))}
                className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white"
              >
                <option value="off">Off</option>
                <option value="optional">Optional</option>
                <option value="mandatory">Mandatory</option>
              </select>
              <span className="block text-xs text-slate-400 mt-1">Mandatory: no photo, no going online. Choose it only after every rider has the app version with the camera screen. Photos are in Deliveryman, Duty Log.</span>
            </label>
            <div className="text-sm text-slate-700">
              <label htmlFor="auto-offline">Riders go offline automatically at</label>
              <div className="mt-1 flex items-center gap-3">
                <input
                  id="auto-offline"
                  type="time"
                  disabled={form.riderAutoOfflineTime === "off"}
                  value={form.riderAutoOfflineTime === "off" ? "" : form.riderAutoOfflineTime}
                  onChange={(e) => e.target.value && setForm((f) => ({ ...f, riderAutoOfflineTime: e.target.value }))}
                  className="flex-1 min-w-0 px-3 py-2 text-sm rounded-lg border border-slate-300 disabled:bg-slate-100"
                />
                <label className="inline-flex items-center gap-2 whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={form.riderAutoOfflineTime === "off"}
                    onChange={(e) => setForm((f) => ({ ...f, riderAutoOfflineTime: e.target.checked ? "off" : DEFAULT_OFFLINE }))}
                  />
                  Off
                </label>
              </div>
              <span className="block text-xs text-slate-400 mt-1">A rider with an order finishes it first. Riders can go online again at any time. Each zone can have its own time below.</span>
            </div>
            <label className="text-sm text-slate-700">
              Rider must accept an automatic offer within (seconds)
              <input
                type="number"
                min="15"
                max="300"
                value={form.riderAcceptWindowSeconds}
                onChange={(e) => setForm((f) => ({ ...f, riderAcceptWindowSeconds: e.target.value }))}
                className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300"
              />
              <span className="block text-xs text-slate-400 mt-1">Each order goes to one rider at a time, nearest first. No answer in this time and it moves to the next rider.</span>
            </label>
            <label className="text-sm text-slate-700">
              Rider must accept an admin assignment within (seconds)
              <input
                type="number"
                min="30"
                max="900"
                value={form.manualAcceptWindowSeconds}
                onChange={(e) => setForm((f) => ({ ...f, manualAcceptWindowSeconds: e.target.value }))}
                className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300"
              />
            </label>
            <label className="text-sm text-slate-700">
              Remind admins when an order waits longer than (minutes)
              <input
                type="number"
                min="1"
                max="120"
                value={form.manualQueueAlertMinutes}
                onChange={(e) => setForm((f) => ({ ...f, manualQueueAlertMinutes: e.target.value }))}
                className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300"
              />
            </label>
            <label className="text-sm text-slate-700">
              Orders one rider can carry at once
              <input
                type="number"
                min="1"
                max="5"
                value={form.maxActiveOrdersPerRider}
                onChange={(e) => setForm((f) => ({ ...f, maxActiveOrdersPerRider: e.target.value }))}
                className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300"
              />
              <span className="block text-xs text-slate-400 mt-1">1 = one order at a time. With 2 or more, a rider can take another order from the same restaurant until they leave it, never from a different restaurant.</span>
            </label>
            {[
              ["maxRequestsPerRider", "Times each rider is asked for the same order", 1, 10, "", "After this many requests with no accept, the order goes to Assign Rider for an admin."],
              ["retryIntervalSeconds", "Wait before asking the riders again (seconds)", 5, 150, "Same as the accept time", "Used once every free rider has been asked and none accepted."],
              ["restaurantArrivalMeters", "Rider can tap Reached Restaurant within (metres)", 10, 5000, "", "Checked against the restaurant's map pin by the rider's live GPS."],
              ["customerArrivalMeters", "Rider can tap Reached Customer within (metres)", 10, 5000, "", "Checked against the pin on the customer's address."],
              ["riderPhotoKeepDays", "Keep rider photos for (days)", 7, 365, "", "Older photos are deleted automatically."],
            ].map(([key, label, min, max, placeholder, help]) => (
              <label key={key} className="text-sm text-slate-700">
                {label}
                <input
                  type="number"
                  min={min}
                  max={max}
                  placeholder={placeholder}
                  value={form[key]}
                  onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300"
                />
                <span className="block text-xs text-slate-400 mt-1">{help}</span>
              </label>
            ))}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={saveGlobal}
              disabled={saving === "global"}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium inline-flex items-center gap-2 disabled:opacity-60"
            >
              {saving === "global" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save
            </button>
          </div>
          <p className="text-xs text-slate-400">Only the super admin can change the platform default. City admins can set their own zones below.</p>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h2 className="text-base font-semibold text-slate-900 mb-3">Per zone</h2>
          {data.zones?.length ? (
            <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
                  <th className="py-2 pr-3">Zone</th>
                  <th className="py-2 pr-3">City</th>
                  <th className="py-2 pr-3">Mode</th>
                  <th className="py-2 pr-3">Now</th>
                  <th className="py-2">Riders go offline at</th>
                </tr>
              </thead>
              <tbody>
                {data.zones.map((z) => (
                  <tr key={z.id} className="border-b border-slate-100 last:border-0">
                    <td className="py-2 pr-3 font-medium text-slate-900">
                      {z.name}
                      {z.parentZoneName ? (
                        <span className="block text-xs font-normal text-emerald-700">
                          Small zone in {z.parentZoneName} · own riders only
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3 text-slate-600">{z.city || "—"}</td>
                    <td className="py-2 pr-3">
                      <select
                        value={z.dispatchMode || "default"}
                        disabled={saving === z.id}
                        onChange={(e) => setZone(z, e.target.value)}
                        className="px-2 py-1.5 text-sm rounded-lg border border-slate-300 bg-white"
                      >
                        <option value="default">{z.parentZoneName ? "Follow the main zone" : "Platform default"}</option>
                        <option value="auto">Automatic</option>
                        <option value="manual">Manual</option>
                      </select>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${z.effectiveMode === "manual" ? "bg-amber-100 text-amber-700" : "bg-emerald-100 text-emerald-700"}`}>
                        {z.effectiveMode === "manual" ? "Manual" : "Automatic"}
                      </span>
                    </td>
                    <td className="py-2">
                      <ZoneOffline zone={z} platformTime={data.riderAutoOfflineTime} saving={saving === z.id} onSave={setZoneOffline} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          ) : (
            <p className="text-sm text-slate-500">No zones.</p>
          )}
        </div>
      </div>
    </div>
  )
}
