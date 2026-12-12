import { useEffect, useMemo, useState } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { adminAPI } from "@food/api"
import RiderCohortPicker from "@food/components/admin/zones/RiderCohortPicker"
import RiderZonePicker, { mainZoneOfRider } from "@food/components/admin/zones/RiderZonePicker"

const cityKey = (name) => String(name || "").trim().replace(/\s+/g, " ").toLowerCase()
const input = "mt-1 w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white"
const errorOf = (err, fallback) =>
  err?.response?.data?.message ?? err?.response?.data?.error ?? err?.message ?? fallback

/**
 * New Joining Request: review what the rider sent (shown above this form),
 * correct it if needed, give them a cohort or a zone, then approve. Approve
 * stays off until a cohort or a zone is chosen; it saves the form first.
 */
export default function JoinReviewForm({ details, onApproved, onSaved, onDeny }) {
  const [cities, setCities] = useState([])
  const [zones, setZones] = useState([])
  const [form, setForm] = useState(() => formOf(details))
  const [assign, setAssign] = useState(details?.cohortId ? "cohort" : "zone")
  const [mainZoneId, setMainZoneId] = useState("")
  const [busy, setBusy] = useState("")

  useEffect(() => {
    adminAPI.getCities({ limit: 500 }).then((r) => setCities(r?.data?.data?.cities || [])).catch(() => setCities([]))
    adminAPI.getZones().then((r) => {
      const data = r?.data?.data ?? r?.data ?? {}
      setZones(Array.isArray(data.zones) ? data.zones : [])
    }).catch(() => setZones([]))
  }, [])

  useEffect(() => {
    setForm(formOf(details))
    setAssign(details?.cohortId ? "cohort" : "zone")
  }, [details])

  useEffect(() => {
    if (zones.length) setMainZoneId(mainZoneOfRider(zones, { zoneId: form.zoneId, serviceZoneIds: form.serviceZoneIds }))
    // Only when the zones arrive or another rider is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zones, details])

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))

  // Cities from Admin -> Cities; the rider's own typed city is kept as an option.
  const cityKnown = cities.some((c) => cityKey(c.name) === cityKey(form.city))
  const cityOptions = useMemo(
    () => cities.filter((c) => c.isActive !== false || cityKey(c.name) === cityKey(form.city))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    [cities, form.city],
  )
  const cityZones = useMemo(() => {
    const k = cityKey(form.city)
    const city = cities.find((c) => cityKey(c.name) === k)
    const id = String(city?.id || city?._id || "")
    return zones.filter((z) =>
      (id && String(z.cityId || z.cityRef?.id || z.cityRef?._id || "") === id) || (k && cityKey(z.city || z.cityRef?.name) === k))
  }, [zones, cities, form.city])

  const switchAssign = (mode) => {
    if (mode === assign) return
    setAssign(mode)
    if (mode === "cohort") {
      setMainZoneId("")
      setForm((f) => ({ ...f, zoneId: "", serviceZoneIds: [] }))
    } else {
      setForm((f) => ({ ...f, cohortId: "" }))
    }
  }

  const assigned = assign === "cohort" ? Boolean(form.cohortId) : Boolean(form.zoneId)
  const missing = []
  if (!form.name.trim()) missing.push("name")
  if (!cityKnown) missing.push("a city from Cities")
  if (!assigned) missing.push(assign === "cohort" ? "a cohort" : "a zone")

  const payload = () => {
    const body = { expectedCohortId: details?.cohortId || "" }
    // Only what the admin changed, so the rider's own spelling, number
    // format and vehicle type are left alone otherwise.
    const before = formOf(details)
    for (const k of ["name", "phone", "payType", "vehicleType", "vehicleName", "vehicleNumber"]) {
      if (String(form[k] ?? "").trim() !== String(before[k] ?? "").trim()) body[k] = form[k]
    }
    if (cityKey(form.city) !== cityKey(before.city)) body.city = form.city
    // Only the chosen way of assigning is sent.
    return assign === "cohort"
      ? { ...body, cohortId: form.cohortId, zoneId: "", serviceZoneIds: [] }
      : { ...body, cohortId: "", zoneId: form.zoneId, serviceZoneIds: form.serviceZoneIds }
  }

  const save = async () => {
    setBusy("save")
    try {
      await adminAPI.updateDeliveryPartnerProfile(details._id || details.id, payload())
      toast.success("Details saved")
      onSaved?.()
    } catch (err) {
      toast.error(errorOf(err, "Could not save the details"))
    } finally {
      setBusy("")
    }
  }

  const approve = async () => {
    if (missing.length) return
    setBusy("approve")
    try {
      const id = details._id || details.id
      await adminAPI.updateDeliveryPartnerProfile(id, payload())
      await adminAPI.approveDeliveryPartner(id)
      toast.success(`${form.name.trim()} is approved`)
      onApproved?.()
    } catch (err) {
      toast.error(errorOf(err, "Could not approve. Please try again."))
    } finally {
      setBusy("")
    }
  }

  return (
    <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-slate-900">Edit and assign before approving</h3>
        <p className="text-xs text-slate-500">
          1. Review the details above. 2. Correct anything that is wrong. 3. Give the rider a cohort or a zone. Then approve.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium text-slate-600">
          Name
          <input className={input} value={form.name} onChange={(e) => set("name", e.target.value)} />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Phone
          <input className={input} value={form.phone} onChange={(e) => set("phone", e.target.value)} />
        </label>
        <label className="text-xs font-medium text-slate-600">
          City
          <select
            className={input}
            value={cityKnown ? cityOptions.find((c) => cityKey(c.name) === cityKey(form.city))?.name || "" : form.city}
            onChange={(e) => {
              const next = e.target.value
              setMainZoneId("")
              setForm((f) => (cityKey(next) === cityKey(f.city) ? f : { ...f, city: next, cohortId: "", zoneId: "", serviceZoneIds: [] }))
            }}
          >
            {!cityKnown ? <option value={form.city}>{form.city ? `${form.city} (not in Cities)` : "Choose a city..."}</option> : null}
            {cityOptions.map((c) => (
              <option key={c.id || c._id || c.name} value={c.name}>{c.name}</option>
            ))}
          </select>
          {!cityKnown ? (
            <span className="mt-1 block text-[11px] font-normal text-amber-700">
              The rider typed a city that is not in Cities. Choose one from the list.
            </span>
          ) : null}
        </label>
        <label className="text-xs font-medium text-slate-600">
          Payment type
          <select className={input} value={form.payType} onChange={(e) => set("payType", e.target.value)}>
            <option value="gig">Gig worker (paid per order)</option>
            <option value="salaried">Salaried</option>
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">
          Vehicle type
          <select className={input} value={form.vehicleType} onChange={(e) => set("vehicleType", e.target.value)}>
            <option value="">Choose...</option>
            {form.vehicleType && !["bike", "scooter", "electric", "bicycle"].includes(form.vehicleType) ? (
              <option value={form.vehicleType}>{form.vehicleType} (as sent)</option>
            ) : null}
            <option value="bike">Bike</option>
            <option value="scooter">Scooter</option>
            <option value="electric">Electric bike / scooter</option>
            <option value="bicycle">Bicycle</option>
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">
          Vehicle model
          <input className={input} value={form.vehicleName} onChange={(e) => set("vehicleName", e.target.value)} />
        </label>
        <label className="text-xs font-medium text-slate-600 sm:col-span-2">
          Vehicle number
          <input className={input} value={form.vehicleNumber} onChange={(e) => set("vehicleNumber", e.target.value.toUpperCase())} />
        </label>
      </div>

      <div className="text-xs font-medium text-slate-600">
        Assign by
        <div className="mt-1 flex items-center gap-3">
          <div className="inline-flex rounded-lg border border-slate-300 bg-white p-1" role="radiogroup" aria-label="Assign by">
            {[["cohort", "Cohort"], ["zone", "Zone"]].map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={assign === mode}
                onClick={() => switchAssign(mode)}
                className={`rounded-md px-4 py-1.5 text-sm font-medium ${assign === mode ? "bg-blue-600 text-white" : "text-slate-500 hover:text-slate-700"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-[11px] font-normal text-slate-400">A rider has a cohort or a zone, not both.</span>
        </div>
        <div className="mt-2 font-normal">
          {!cityKnown ? (
            <p className="text-xs text-slate-500">Choose the rider's city first.</p>
          ) : assign === "cohort" ? (
            <RiderCohortPicker
              cities={cities}
              cityName={form.city}
              value={form.cohortId || ""}
              currentCohortId={details?.cohortId || ""}
              onChange={(cohortId) => set("cohortId", cohortId)}
              inputClass="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white"
            />
          ) : cityZones.length ? (
            <RiderZonePicker
              zones={cityZones}
              mainZoneId={mainZoneId}
              onMainZoneChange={setMainZoneId}
              value={{ zoneId: form.zoneId || "", serviceZoneIds: form.serviceZoneIds || [] }}
              onChange={(v) => setForm((f) => ({ ...f, zoneId: v.zoneId, serviceZoneIds: v.serviceZoneIds }))}
              inputClass="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white"
            />
          ) : (
            <p className="text-xs text-amber-700">{form.city} has no zones yet. Add one in Zone Setup, or assign a cohort.</p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-blue-100 pt-3">
        <p className="text-xs text-slate-500">
          {missing.length ? `To approve, add ${missing.join(", ")}.` : "Ready to approve: saving these details and approving."}
        </p>
        <div className="flex gap-2">
          {onDeny ? (
            <button
              type="button"
              onClick={onDeny}
              disabled={Boolean(busy)}
              className="px-4 py-2 text-sm font-medium rounded-lg border border-red-200 bg-white text-red-600 hover:bg-red-50 disabled:opacity-50"
            >
              Deny
            </button>
          ) : null}
          <button
            type="button"
            onClick={save}
            disabled={Boolean(busy)}
            className="px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {busy === "save" ? <Loader2 className="inline w-4 h-4 animate-spin" /> : "Save changes"}
          </button>
          <button
            type="button"
            onClick={approve}
            disabled={Boolean(busy) || missing.length > 0}
            title={missing.length ? `Add ${missing.join(", ")} first` : "Save and approve"}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy === "approve" ? <Loader2 className="inline w-4 h-4 animate-spin" /> : "Save & approve"}
          </button>
        </div>
      </div>
    </div>
  )
}

function formOf(d = {}) {
  return {
    name: d?.name || "",
    phone: d?.phone || "",
    city: d?.city || "",
    payType: d?.payType || "gig",
    vehicleType: d?.vehicleType || d?.vehicle?.type || "",
    vehicleName: d?.vehicleName || d?.vehicle?.model || "",
    vehicleNumber: d?.vehicleNumber || d?.vehicle?.number || "",
    cohortId: d?.cohortId || "",
    zoneId: d?.zoneId || "",
    serviceZoneIds: Array.isArray(d?.serviceZoneIds) ? d.serviceZoneIds : [],
  }
}
