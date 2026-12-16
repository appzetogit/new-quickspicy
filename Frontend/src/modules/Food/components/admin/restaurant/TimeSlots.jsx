import { Plus, Trash2 } from "lucide-react"
import { Input } from "@food/components/ui/input"
import { Label } from "@food/components/ui/label"
import { parseTimeToMinutes } from "@food/utils/openingHours"

const MAX_SLOTS = 3 // the server's limit for a day

/** What is wrong with the slots ([{ open, close }]), or "". Same rules as the server. */
export function timeSlotsProblem(slots) {
  const many = slots.length > 1
  const ranges = []
  for (const [i, s] of slots.entries()) {
    const which = many ? ` in time slot ${i + 1}` : ""
    const open = parseTimeToMinutes(s.open)
    const close = parseTimeToMinutes(s.close)
    if (open === null) return `Opening time is required${which}`
    if (close === null) return `Closing time is required${which}`
    if (open === close) return `Opening time and closing time cannot be same${which}`
    // Earlier than the opening time = the next morning.
    ranges.push([open, close > open ? close : close + 1440])
  }
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      const [a1, a2] = ranges[i]
      const [b1, b2] = ranges[j]
      if ([-1440, 0, 1440].some((shift) => a1 < b2 + shift && b1 + shift < a2)) return `Time slots ${i + 1} and ${j + 1} overlap`
    }
  }
  return ""
}

/** One or more opening windows, the same on every open day. */
export default function TimeSlots({ slots, onChange }) {
  const update = (i, patch) => onChange(slots.map((s, n) => (n === i ? { ...s, ...patch } : s)))
  const complete = slots.every((s) => s.open && s.close)
  const problem = complete ? timeSlotsProblem(slots) : ""

  return (
    <div className="space-y-3">
      <Label className="text-xs text-gray-700">Outlet timings*</Label>
      {slots.map((slot, i) => {
        const open = parseTimeToMinutes(slot.open)
        const close = parseTimeToMinutes(slot.close)
        const n = slots.length > 1 ? ` ${i + 1}` : ""
        return (
          <div key={i} className="flex items-start gap-2">
            <div className="grid flex-1 grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor={`slot-open-${i}`} className="mb-1 block text-xs text-gray-700">Opening time{n}</Label>
                <Input id={`slot-open-${i}`} type="time" value={slot.open} onChange={(e) => update(i, { open: e.target.value })} autoComplete="off" className="bg-white text-sm" />
              </div>
              <div>
                <Label htmlFor={`slot-close-${i}`} className="mb-1 block text-xs text-gray-700">Closing time{n}</Label>
                <Input id={`slot-close-${i}`} type="time" value={slot.close} onChange={(e) => update(i, { close: e.target.value })} autoComplete="off" className="bg-white text-sm" />
                {open !== null && close !== null && close < open && (
                  <p className="mt-1 text-xs text-slate-500">Closes the next day (open past midnight).</p>
                )}
              </div>
            </div>
            {slots.length > 1 && (
              <button type="button" onClick={() => onChange(slots.filter((_, x) => x !== i))} className="mt-6 rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-red-600" aria-label={`Remove time slot ${i + 1}`}>
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        )
      })}
      {problem && <p role="alert" className="text-xs text-red-600">{problem}</p>}
      {slots.length < MAX_SLOTS && (
        <button type="button" onClick={() => onChange([...slots, { open: "", close: "" }])} className="inline-flex items-center gap-1 rounded-lg border border-dashed border-slate-400 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
          <Plus className="h-3.5 w-3.5" /> Add time slot
        </button>
      )}
      <p className="text-xs text-slate-500">
        Closed between lunch and dinner? Add a slot for each, up to {MAX_SLOTS}. They apply to every open day; after saving, each day can be changed on the Edit page.
      </p>
    </div>
  )
}
