import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { AlertTriangle, ArrowLeft, Camera, CheckCircle2, Download, FileSpreadsheet, FileText, FileType, Loader2, Pencil, Search, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { adminAPI, uploadAPI } from "@food/api"
import AddonsTable from "./menuImport/AddonsTable"
import DishEditDialog from "./menuImport/DishEditDialog"
import DishPhoto from "./menuImport/DishPhoto"
import { errorText, input, photoToSave, plural, shrinkPhoto } from "./menuImport/shared"

/**
 * Bulk menu upload (client list #48, and the client's "Menu Import" flow).
 *
 * 1. Upload: city, zone, restaurant, then photos, one PDF, or the Excel
 *    template.
 * 2. Extracting: photos and PDFs go to Google Gemini a page or two at a time,
 *    so the count is real. A sheet is read directly. Nothing is saved.
 * 3. Review: a card per dish, edited in a popup; untick what should not be
 *    added. Photos are looked for meanwhile (Pexels, then Google). Add-ons
 *    read off the menu are listed below.
 * 4. Importing: the ticked dishes go live a few at a time, through the same
 *    rules as the food form; one named like a dish on the menu updates it.
 * 5. The restaurant's food list. Anything that failed stays here to be fixed.
 */

const MAX_PHOTOS = 10
const PAGES_PER_READ = 2
const SAVE_BATCH = 10
const PHOTO_BATCH = 4
const ADDON_BATCH = 100

const KINDS = [
  { id: "image", label: "Photos", icon: Camera, accept: "image/*,.heic,.heif", maxMb: 10 },
  { id: "pdf", label: "PDF", icon: FileText, accept: ".pdf,application/pdf", maxMb: 14 },
  { id: "word", label: "Word", icon: FileType, accept: ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document", maxMb: 14 },
  { id: "excel", label: "Excel", icon: FileSpreadsheet, accept: ".xlsx", maxMb: 10 },
]
/** The one file a PDF, Word or Excel upload takes: its name test and what to say otherwise. */
const ONE_FILE = {
  pdf: [/\.pdf$/i, "Choose a PDF file"],
  word: [/\.docx$/i, "Choose a Word file (.docx)"],
  excel: [/\.xlsx$/i, "Choose an .xlsx file, made from the template"],
}
const TYPE_TAG = { Veg: "bg-emerald-50 text-emerald-700", Egg: "bg-amber-50 text-amber-700", "Non-Veg": "bg-red-50 text-red-700" }

const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase()
const byName = (a, b) => a.name.localeCompare(b.name)
const isPlaced = (a) => a.allDishes || a.sections.length > 0 || a.dishes.length > 0

/**
 * Puts an add-on on the dishes the menu names for it, among every page read:
 * the heading may be on one page and the extras on the next.
 */
const placeAddon = (addon, items) => {
  if (isPlaced(addon)) return addon
  const dishes = [...new Set(items.filter((it) => addon.askedDishes?.some((d) => same(d, it.name))).map((it) => it.name))]
  const sections = dishes.length ? [] : [...new Set(items.filter((it) => addon.askedSections?.some((s) => same(s, it.category))).map((it) => it.category))]
  const placed = dishes.length > 0 || sections.length > 0
  return placed ? { ...addon, dishes, sections, include: true } : addon
}

/** Adds what one read found to the draft; a dish printed on two pages is one card. */
const addToDraft = (draft, data) => {
  const id = (it) => `${it.category}|${it.name}`.toLowerCase()
  const seen = new Set(draft.items.map(id))
  const items = [...draft.items]
  for (const it of data.items || []) {
    if (seen.has(id(it))) continue
    seen.add(id(it))
    items.push({ ...it, key: `dish-${draft.nextKey + items.length}`, include: true })
  }
  const addonId = (a) => JSON.stringify([a.name.toLowerCase(), Number(a.price), a.askedSections, a.askedDishes])
  const seenAddons = new Set(draft.addons.map(addonId))
  const fresh = (data.addons || [])
    .filter((a) => !seenAddons.has(addonId(a)))
    .map((a, i) => ({ ...a, key: `addon-${draft.nextKey + i}`, allDishes: false, include: isPlaced(a) }))
  return {
    ...draft,
    nextKey: draft.nextKey + items.length + fresh.length + 1,
    items,
    addons: [...draft.addons, ...fresh].map((a) => placeAddon(a, items)),
    notes: [...draft.notes, ...(data.notes && !draft.notes.includes(data.notes) ? [data.notes] : [])],
    photoSearch: Boolean(data.photoSearch),
    skipped: [...draft.skipped, ...(data.skipped || [])],
  }
}
const emptyDraft = () => ({ items: [], addons: [], notes: [], skipped: [], saved: [], photoSearch: false, nextKey: 0 })

/** What stops a dish from being saved, or "". */
const problemOf = (it, { pureVeg, names }) => {
  if (!it.name.trim()) return "Needs a name"
  if (!it.category.trim()) return "Needs a category"
  if (it.variants.length ? it.variants.some((v) => !v.name.trim() || !(Number(v.price) > 0)) : !(Number(it.price) > 0)) return "Needs a price"
  if (pureVeg && it.foodType !== "Veg") return "Pure veg restaurant: only Veg dishes can be saved"
  // The menu knows a dish by its name, so the second would replace the first.
  if (it.include && names.get(it.name.trim()) > 1) return "Two ticked dishes have this name: rename or untick one"
  return ""
}

const ProgressScreen = ({ title, detail, done, total, onStop, stopLabel }) => (
  <div className="rounded-xl border border-slate-200 bg-white p-10 text-center" role="status" aria-live="polite">
    <Loader2 className="mx-auto h-8 w-8 animate-spin text-violet-600" />
    <h2 className="mt-4 text-lg font-semibold text-slate-900">{title}</h2>
    <p className="mt-1 text-sm text-slate-500">{detail}</p>
    <div className="mx-auto mt-5 h-2 max-w-md overflow-hidden rounded-full bg-slate-100">
      <div className="h-full rounded-full bg-violet-600 transition-all" style={{ width: `${total ? Math.max(4, Math.round((done / total) * 100)) : 4}%` }} />
    </div>
    <button type="button" onClick={onStop} className="mt-5 rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">{stopLabel}</button>
  </div>
)

export default function MenuPhotoImport() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [step, setStep] = useState("upload") // upload | reading | review | importing
  const [restaurants, setRestaurants] = useState([])
  const [cityId, setCityId] = useState("")
  const [zoneId, setZoneId] = useState("")
  const [restaurantId, setRestaurantId] = useState(params.get("restaurantId") || "")
  const [restaurantSearch, setRestaurantSearch] = useState("")
  const [kind, setKind] = useState("image")
  const [files, setFiles] = useState([]) // { file, url }
  const [progress, setProgress] = useState({ done: 0, total: 0, found: 0 })
  const [draft, setDraft] = useState(null)
  const [unread, setUnread] = useState([]) // pages that could not be read: { job, reason }
  const [categoryFilter, setCategoryFilter] = useState("")
  const [onlyProblems, setOnlyProblems] = useState(false)
  const [editing, setEditing] = useState(null) // key of the dish in the popup
  const [result, setResult] = useState(null)
  const [finding, setFinding] = useState(null) // { done, total } while photos are looked for
  const readRun = useRef(0) // a new number stops the reading in progress
  const stopImport = useRef(false)
  const searchRun = useRef(0) // the same, for the photo search
  const seenPages = useRef(new Set()) // photos already offered, so none is used twice
  const filesRef = useRef([])
  filesRef.current = files

  useEffect(() => {
    adminAPI
      .getRestaurants({ limit: 1000 })
      .then((res) => {
        const list = res?.data?.data?.restaurants || res?.data?.restaurants || []
        setRestaurants(
          list
            .map((r) => {
              const zone = r.zone || r.pendingZone
              return {
                id: String(r.id || r._id || ""),
                name: r.restaurantName || r.name || "Restaurant",
                pureVeg: r.pureVegRestaurant === true,
                cityId: String(r.cityId || ""),
                cityName: r.cityName || "",
                zoneId: String(zone?.id || ""),
                zoneName: zone?.zoneName || zone?.name || "",
              }
            })
            .filter((r) => r.id)
            .sort(byName),
        )
      })
      .catch((error) => toast.error(errorText(error, "Could not load the restaurants")))
  }, [])

  useEffect(() => () => {
    readRun.current += 1
    searchRun.current += 1
    stopImport.current = true
    filesRef.current.forEach((f) => f.url && URL.revokeObjectURL(f.url))
  }, [])

  // Closing the tab now would lose the reading or the review.
  useEffect(() => {
    if (step === "upload") return undefined
    const warn = (e) => { e.preventDefault(); e.returnValue = "" }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [step])

  // ── 1. Upload ──
  const restaurant = restaurants.find((r) => r.id === restaurantId) || null
  const cities = useMemo(
    () => [...new Map(restaurants.filter((r) => r.cityId).map((r) => [r.cityId, { id: r.cityId, name: r.cityName || "City" }])).values()].sort(byName),
    [restaurants],
  )
  const zones = useMemo(
    () => [...new Map(restaurants.filter((r) => r.zoneId && (!cityId || r.cityId === cityId)).map((r) => [r.zoneId, { id: r.zoneId, name: r.zoneName || "Zone" }])).values()].sort(byName),
    [restaurants, cityId],
  )
  const shownRestaurants = useMemo(() => {
    const q = restaurantSearch.trim().toLowerCase()
    return restaurants.filter((r) => (!cityId || r.cityId === cityId) && (!zoneId || r.zoneId === zoneId) && (!q || r.name.toLowerCase().includes(q)))
  }, [restaurants, restaurantSearch, cityId, zoneId])

  const pickCity = (id) => {
    setCityId(id)
    setZoneId("")
    if (id && restaurant && restaurant.cityId !== id) setRestaurantId("")
  }
  const pickZone = (id) => {
    setZoneId(id)
    if (id && restaurant && restaurant.zoneId !== id) setRestaurantId("")
  }

  const clearFiles = () => {
    files.forEach((f) => f.url && URL.revokeObjectURL(f.url))
    setFiles([])
  }
  const pickKind = (id) => {
    if (id === kind) return
    clearFiles()
    setKind(id)
  }
  const addFiles = async (fileList) => {
    const { maxMb } = KINDS.find((k) => k.id === kind)
    const picked = Array.from(fileList || [])
    if (kind === "image") {
      const images = picked.filter((f) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name))
      if (images.length < picked.length) toast.warning("Only photos can be added here")
      const room = MAX_PHOTOS - files.length
      if (images.length > room) toast.warning(`Up to ${MAX_PHOTOS} photos at a time`)
      const shrunk = await Promise.all(images.slice(0, Math.max(0, room)).map(shrinkPhoto))
      const fit = shrunk.filter((f) => f.size <= maxMb * 1024 * 1024)
      if (fit.length < shrunk.length) toast.warning(`A photo over ${maxMb} MB was left out`)
      setFiles((prev) => [...prev, ...fit.map((file) => ({ file, url: URL.createObjectURL(file) }))].slice(0, MAX_PHOTOS))
      return
    }
    const file = picked[0]
    if (!file) return
    if (kind === "word" && /\.doc$/i.test(file.name)) return toast.error("Old .doc files cannot be read. Open it in Word and save as .docx or PDF")
    const [pattern, wrongFile] = ONE_FILE[kind]
    if (!pattern.test(file.name)) return toast.error(wrongFile)
    if (file.size > maxMb * 1024 * 1024) return toast.error(`The file is over ${maxMb} MB`)
    setFiles([{ file, url: "" }])
  }
  const removeFile = (index) => {
    if (files[index]?.url) URL.revokeObjectURL(files[index].url)
    setFiles((prev) => prev.filter((_, i) => i !== index))
  }

  const downloadTemplate = async () => {
    try {
      const res = await adminAPI.bulkUploadTemplate()
      const url = URL.createObjectURL(new Blob([res.data]))
      const link = document.createElement("a")
      link.href = url
      link.download = "Bulk_Menu_Template.xlsx"
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      toast.error("The template could not be downloaded")
    }
  }

  // ── 2. Extracting ──
  /**
   * Reads the jobs in order into the draft. A job is { files } (photos or the
   * sheet) or { files, from, to } (pages of the PDF); the first read of a PDF
   * says how many pages it has, which adds the rest.
   */
  const read = async (jobs, start) => {
    const run = ++readRun.current
    const stopped = () => readRun.current !== run
    const queue = [...jobs]
    const size = (job) => (job.from ? job.to - job.from + 1 : job.files.length)
    let total = queue.reduce((n, job) => n + size(job), 0)
    let done = 0
    let next = start
    let failed = []
    let previousSection = ""
    setProgress({ done, total, found: next.items.length })
    setStep("reading")

    while (queue.length) {
      const job = queue.shift()
      try {
        const res = kind === "excel"
          ? await adminAPI.scanMenuSheet(restaurantId, job.files[0])
          : await adminAPI.scanMenuPhotos(restaurantId, job.files, { fromPage: job.from, toPage: job.to, previousSection })
        if (stopped()) return
        const data = res?.data?.data || {}
        next = addToDraft(next, data)
        previousSection = data.items?.at(-1)?.category || previousSection
        if (job.first) {
          const pages = data.pageCount || 0
          done = data.toPage || 1
          total = Math.max(pages, done)
          for (let from = done + 1; from <= pages; from += PAGES_PER_READ) {
            queue.push({ files: job.files, from, to: Math.min(pages, from + PAGES_PER_READ - 1) })
          }
        } else {
          done += size(job)
        }
      } catch (error) {
        if (stopped()) return
        const reason = errorText(error, "Could not be read")
        previousSection = ""
        done += size(job)
        failed = [...failed, { job, reason }]
        // Nothing read yet, or a second failure: the rest would fail the same way.
        if (!next.items.length || failed.length > 1) {
          failed = [...failed, ...queue.map((j) => ({ job: j, reason }))]
          break
        }
      }
      setProgress({ done, total, found: next.items.length })
    }

    if (!next.items.length && !next.addons.length) {
      toast.error(failed[0]?.reason || next.notes[0] || "No dishes were found")
      setStep("upload")
      return
    }
    setUnread(failed)
    setDraft(next)
    setStep("review")
    if (!failed.length) toast.success(`${plural(next.items.length, "dish")}${next.addons.length ? ` and ${plural(next.addons.length, "add-on")}` : ""} to check`)
    const known = new Set(start.items.map((it) => it.key))
    if (next.photoSearch) void findPhotos(next.items.filter((it) => !known.has(it.key) && !it.existingImage && !it.sheetImageUrl))
  }

  const startReading = () => {
    if (!restaurantId) return toast.error("Choose the restaurant first")
    if (!files.length) return toast.error("Add the menu first")
    setResult(null)
    setUnread([])
    setCategoryFilter("")
    setOnlyProblems(false)
    seenPages.current = new Set()
    const list = files.map((f) => f.file)
    let jobs = [{ files: list }]
    if (kind === "pdf") jobs = [{ files: list, from: 1, to: PAGES_PER_READ, first: true }]
    if (kind === "image") {
      jobs = []
      for (let i = 0; i < list.length; i += PAGES_PER_READ) jobs.push({ files: list.slice(i, i + PAGES_PER_READ) })
    }
    void read(jobs, emptyDraft())
  }
  const readAgain = () => {
    stopSearch()
    const jobs = unread.map((u) => u.job)
    void read(jobs, draft)
  }
  const cancelReading = () => {
    readRun.current += 1
    setStep(draft ? "review" : "upload")
  }

  const stopSearch = () => {
    searchRun.current += 1
    setFinding(null)
    setDraft((d) => d && { ...d, items: d.items.map((it) => (it.photoState === "searching" ? { ...it, photoState: "" } : it)) })
  }

  const updateItem = (key, patch) =>
    setDraft((d) => ({ ...d, items: d.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) }))
  const updateAddon = (key, patch) =>
    setDraft((d) => ({ ...d, addons: d.addons.map((a) => (a.key === key ? { ...a, ...patch } : a)) }))

  /** Looks for photos a few dishes at a time, so they show up as they are found. */
  const findPhotos = async (dishes) => {
    if (!dishes.length) return
    const run = ++searchRun.current
    const stopped = () => searchRun.current !== run
    const patchDish = (key, patch) =>
      setDraft((d) => d && { ...d, items: d.items.map((it) => (it.key === key ? { ...it, ...patch } : it)) })
    setFinding({ done: 0, total: dishes.length })
    let found = 0
    let failure = ""
    for (let i = 0; i < dishes.length && !stopped(); i += PHOTO_BATCH) {
      const batch = dishes.slice(i, i + PHOTO_BATCH)
      batch.forEach((it) => patchDish(it.key, { photoState: "searching", photoNote: "" }))
      try {
        const res = await adminAPI.findDishPhotos(
          restaurantId,
          batch.map(({ key, name, category, foodType, description }) => ({ key, name, category, foodType, description })),
          [...seenPages.current],
        )
        if (stopped()) return
        const list = res?.data?.data?.photos || []
        list.forEach((r) => {
          if (r.photo) {
            found += 1
            seenPages.current.add(r.photo.pageUrl)
          }
          // Nothing better found: a photo it already had stays.
          patchDish(r.key, r.photo ? { photo: r.photo, photoState: "", photoNote: "" } : { photoState: "", photoNote: r.reason || "No suitable photo found" })
        })
        // Every one failed for a reason of its own (key refused, limit used up): more calls would too.
        if (list.length && list.every((r) => r.failed)) failure = list[0].reason
      } catch (error) {
        if (stopped()) return
        failure = errorText(error, "Photos could not be looked for")
        batch.forEach((it) => patchDish(it.key, { photoState: "", photoNote: "" }))
      }
      if (failure) break
      setFinding({ done: Math.min(dishes.length, i + PHOTO_BATCH), total: dishes.length })
    }
    if (stopped()) return
    setFinding(null)
    if (failure) toast.error(`Photo search stopped: ${failure}`)
    else if (dishes.length > 1) toast.success(`Found photos for ${found} of ${plural(dishes.length, "dish")}`)
    else if (!found) toast.warning("No suitable photo found")
  }

  const uploadPhoto = async (it, file) => {
    if (!file) return
    updateItem(it.key, { photoState: "searching", photoNote: "" })
    try {
      const res = await uploadAPI.uploadMedia(file, { folder: "foods" })
      const url = res?.data?.data?.url
      if (!url) throw new Error("no url")
      setDraft((d) => d && { ...d, items: d.items.map((x) => (x.key === it.key ? { ...x, photo: { url, source: "upload" }, photoState: "" } : x)) })
    } catch (error) {
      setDraft((d) => d && { ...d, items: d.items.map((x) => (x.key === it.key ? { ...x, photoState: "" } : x)) })
      toast.error(errorText(error, "The photo could not be uploaded"))
    }
  }

  // ── 3. Review ──
  const pureVeg = restaurant?.pureVeg ?? false
  const nameCounts = useMemo(() => {
    const names = new Map()
    for (const it of draft?.items || []) if (it.include) names.set(it.name.trim(), (names.get(it.name.trim()) || 0) + 1)
    return names
  }, [draft])
  const problem = (it) => problemOf(it, { pureVeg, names: nameCounts })

  const items = draft?.items || []
  const chosen = items.filter((it) => it.include)
  const chosenAddons = (draft?.addons || []).filter((a) => a.include)
  const leftAddons = (draft?.addons || []).length - chosenAddons.length
  const blocked = chosen.filter((it) => problem(it))
  const sections = [...new Set(items.map((it) => it.category).filter(Boolean))]
  const showProblems = onlyProblems && blocked.length > 0
  const shown = items.filter((it) => (!categoryFilter || it.category === categoryFilter) && (!showProblems || (it.include && problem(it))))
  const allShown = shown.length > 0 && shown.every((it) => it.include)
  const placeable = draft ? [...draft.items, ...draft.saved] : [] // dishes an add-on can go on
  const withoutPhoto = chosen.filter((it) => !it.photo && !it.existingImage && !it.sheetImageUrl)
  const toCheck = chosen.filter((it) => it.photo?.needsLicenceCheck).length
  const editItem = items.find((it) => it.key === editing)

  /** Takes a dish out of this import; add-ons placed on it by name let go of it. */
  const removeItem = (it) => {
    setDraft((d) => ({
      ...d,
      items: d.items.filter((x) => x.key !== it.key),
      addons: d.items.some((x) => x.key !== it.key && x.name === it.name) ? d.addons : d.addons.map((a) => ({ ...a, dishes: a.dishes.filter((n) => n !== it.name) })),
    }))
    if (editing === it.key) setEditing(null)
  }

  const tickShown = (include) => {
    const keys = new Set(shown.map((it) => it.key))
    setDraft((d) => ({ ...d, items: d.items.map((it) => (keys.has(it.key) ? { ...it, include } : it)) }))
  }

  /** menuAddonKeys: the menu's add-ons ticked for this dish; newAddons: ones typed in for it. */
  const saveEdit = (patch, { menuAddonKeys, newAddons = [] } = {}) => {
    const before = editItem
    setDraft((d) => {
      const nextItems = d.items.map((it) => (it.key === before.key ? { ...it, ...patch, existingCategory: same(it.category, patch.category) ? it.existingCategory : true } : it))
      // An add-on placed by the old name or section follows the dish.
      const sectionGone = before.category !== patch.category && !nextItems.some((it) => it.category === before.category)
      const addons = d.addons.map((a) => {
        let dishes = a.dishes.map((n) => (n === before.name ? patch.name : n))
        if (menuAddonKeys && !a.allDishes && !a.sections.includes(before.category)) {
          const on = menuAddonKeys.has(a.key)
          dishes = on ? [...new Set([...dishes, patch.name])] : dishes.filter((n) => n !== patch.name)
          if (on && !a.include) a = { ...a, include: true }
        }
        return {
          ...a,
          dishes,
          sections: sectionGone ? [...new Set(a.sections.map((s) => (s === before.category ? patch.category : s)))] : a.sections,
        }
      })
      const typed = newAddons.map((a, i) => ({
        ...a,
        key: `addon-${d.nextKey + i}`,
        group: "",
        required: false,
        maxSelect: 0,
        sections: [],
        dishes: [patch.name],
        allDishes: false,
        include: true,
      }))
      return { ...d, items: nextItems, addons: [...addons, ...typed], nextKey: d.nextKey + typed.length + 1 }
    })
    if (categoryFilter && categoryFilter === before.category && patch.category !== before.category) setCategoryFilter("")
    setEditing(null)
  }

  const discard = () => {
    if (!window.confirm("Cancel this import? The dishes read so far are not saved.")) return
    stopSearch()
    setDraft(null)
    setUnread([])
    setResult(null)
    setStep("upload")
  }

  // ── 4. Importing ──
  const runImport = async () => {
    if (!chosen.length && !chosenAddons.length) return toast.error("Tick at least one dish to import")
    if (blocked.length) {
      setOnlyProblems(true)
      setCategoryFilter("")
      return toast.error(`${plural(blocked.length, "dish")} to fix first`)
    }
    if (chosenAddons.some((a) => !isPlaced(a))) return toast.error("Choose which dishes each ticked add-on goes with")

    stopSearch()
    stopImport.current = false
    setResult(null)
    setProgress({ done: 0, total: chosen.length + chosenAddons.length, found: 0 })
    setStep("importing")

    const saved = new Set() // keys of dishes and add-ons that are on the menu now
    const details = []
    const photosFailed = []
    let stoppedBy = ""
    const send = async (batch, dishes, addons) => {
      const res = await adminAPI.saveMenuPhotos(restaurantId, dishes, addons)
      const data = res?.data?.data || {}
      return { data, batch }
    }
    const advance = (n) => setProgress((p) => ({ ...p, done: p.done + n }))

    try {
      for (let i = 0; i < chosen.length && !stopImport.current; i += SAVE_BATCH) {
        const { data, batch } = await send(chosen.slice(i, i + SAVE_BATCH), chosen.slice(i, i + SAVE_BATCH).map((it) => ({
          category: it.category,
          name: it.name,
          description: it.description,
          foodType: it.foodType,
          price: it.variants.length ? 0 : Number(it.price) || 0,
          variants: it.variants.map((v) => ({ name: v.name, price: Number(v.price) || 0 })),
          isRecommended: it.isRecommended,
          preparationTime: it.preparationTime,
          imageUrl: photoToSave(it)?.url || "",
          imageCredit: photoToSave(it),
          sheetImageUrl: photoToSave(it) ? "" : it.sheetImageUrl,
          // From Edit dish; left out when not set there, so a dish on the menu keeps its own.
          ...(it.variants.length ? {} : it.otherPrice ? { otherPrice: Number(it.otherPrice) } : {}),
          ...(it.variants.some((v) => v.otherPrice) ? { variants: it.variants.map((v) => ({ name: v.name, price: Number(v.price) || 0, otherPrice: Number(v.otherPrice) || 0 })) } : {}),
          ...(typeof it.isAvailable === "boolean" ? { isAvailable: it.isAvailable } : {}),
          ...(it.videoUrl ? { videoUrl: it.videoUrl } : {}),
          ...(it.morePhotos?.length ? { moreImages: it.morePhotos.filter((p) => !p.needsLicenceCheck).map((p) => p.url) } : {}),
          ...(it.commission ? { commission: it.commission } : {}),
          ...(it.addonIds ? { addonIds: it.addonIds } : {}),
        })), [])
        // A row is the dish's place in the batch, from 1.
        const failedRows = new Set((data.details || []).map((d) => d.row))
        batch.forEach((it, n) => { if (!failedRows.has(n + 1)) saved.add(it.key) })
        details.push(...(data.details || []))
        photosFailed.push(...(data.photosFailed || []))
        ;(data.warnings || []).forEach((w) => toast.warning(w, { duration: 10000 }))
        advance(batch.length)
      }
      // After the dishes, so an add-on can go on one imported just now.
      for (let i = 0; i < chosenAddons.length && !stopImport.current; i += ADDON_BATCH) {
        const { data, batch } = await send(chosenAddons.slice(i, i + ADDON_BATCH), [], chosenAddons.slice(i, i + ADDON_BATCH).map((a) => ({
          name: a.name, price: a.price, foodType: a.foodType, group: a.group, required: a.required,
          maxSelect: a.maxSelect, sections: a.sections, dishes: a.dishes, allDishes: a.allDishes,
        })))
        const failedAt = new Set((data.addons?.details || []).map((d) => d.index))
        batch.forEach((a, n) => { if (!failedAt.has(n)) saved.add(a.key) })
        details.push(...(data.addons?.details || []))
        advance(batch.length)
      }
      if (stopImport.current) stoppedBy = "You stopped the import."
    } catch (error) {
      stoppedBy = errorText(error, "The import was interrupted. Check your connection and import the rest.")
    }

    const dishes = chosen.filter((it) => saved.has(it.key)).length
    const addons = chosenAddons.filter((a) => saved.has(a.key)).length
    if (!stoppedBy && !details.length && !photosFailed.length) {
      toast.success(`${[dishes ? plural(dishes, "dish") : "", addons ? plural(addons, "add-on") : ""].filter(Boolean).join(" and ")} imported`)
      navigate(`/admin/food/foods?restaurantId=${restaurantId}`)
      return
    }
    // What is on the menu leaves the review; the rest stays to be fixed.
    setDraft((d) => ({
      ...d,
      items: d.items.filter((it) => !saved.has(it.key)),
      saved: [...d.saved, ...d.items.filter((it) => saved.has(it.key))],
      addons: d.addons.filter((a) => !saved.has(a.key)),
    }))
    setCategoryFilter("")
    setOnlyProblems(false)
    setResult({ dishes, addons, details, photosFailed, stoppedBy })
    setStep("review")
  }

  const importLabel = [chosen.length || !chosenAddons.length ? plural(chosen.length, "dish") : "", chosenAddons.length ? plural(chosenAddons.length, "add-on") : ""].filter(Boolean).join(" and ")
  const pageWord = kind === "image" ? "photo" : "page"
  const kindInfo = KINDS.find((k) => k.id === kind)

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => (step === "upload" ? navigate("/admin/food/foods") : step === "review" ? discard() : undefined)} disabled={step === "reading" || step === "importing"} className="rounded-lg border border-slate-200 p-2 hover:bg-slate-50 disabled:opacity-40" aria-label="Back">
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Bulk menu upload</h1>
          <p className="text-sm text-slate-500">Photos, a PDF, a Word file or an Excel sheet are read into dishes. Check them, then import.</p>
        </div>
      </div>

      {step === "upload" && (
        <div className="space-y-5 rounded-xl border border-slate-200 bg-white p-4 lg:p-5">
          <div className="grid gap-4 md:grid-cols-3">
            <label className="space-y-1 text-sm font-medium text-slate-700">
              <span>City</span>
              <select className={input} value={cityId} onChange={(e) => pickCity(e.target.value)}>
                <option value="">All cities</option>
                {cities.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm font-medium text-slate-700">
              <span>Zone</span>
              <select className={input} value={zoneId} onChange={(e) => pickZone(e.target.value)}>
                <option value="">All zones</option>
                {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
              </select>
            </label>
            <div className="space-y-1 text-sm font-medium text-slate-700">
              <label htmlFor="import-restaurant">Restaurant</label>
              <select id="import-restaurant" className={input} value={restaurantId} onChange={(e) => setRestaurantId(e.target.value)}>
                <option value="">Select restaurant</option>
                {/* Kept in the list while a search would hide it, so the box never shows another name. */}
                {restaurant && !shownRestaurants.includes(restaurant) && <option value={restaurant.id}>{restaurant.name}</option>}
                {shownRestaurants.map((r) => <option key={r.id} value={r.id}>{r.name}{r.pureVeg ? " (pure veg)" : ""}</option>)}
              </select>
              <input className={input} placeholder="Search restaurants" aria-label="Search restaurants" value={restaurantSearch} onChange={(e) => setRestaurantSearch(e.target.value)} />
            </div>
          </div>
          {restaurant?.pureVeg && <p className="text-xs text-amber-700">{restaurant.name} is a pure veg restaurant: only Veg dishes can be imported.</p>}

          <div>
            <p className="mb-1 text-sm font-medium text-slate-700">Type of upload</p>
            <div className="inline-flex rounded-lg border border-slate-200 p-1" role="group" aria-label="Type of upload">
              {KINDS.map((k) => (
                <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => pickKind(k.id)} className={`inline-flex items-center gap-2 rounded-md px-4 py-1.5 text-sm ${kind === k.id ? "bg-violet-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}>
                  <k.icon className="h-4 w-4" /> {k.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex flex-wrap gap-3">
              {files.map((f, i) => (
                <div key={f.url || f.file.name} className="space-y-1 text-center">
                  <div className={`flex items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50 ${f.url ? "h-32 w-28" : "h-24 w-64 gap-2 px-3 text-sm text-slate-700"}`}>
                    {f.url ? <img src={f.url} alt={`Menu photo ${i + 1}`} className="h-full w-full object-cover" /> : <><kindInfo.icon className="h-5 w-5 shrink-0" /><span className="truncate">{f.file.name}</span></>}
                  </div>
                  <button type="button" onClick={() => removeFile(i)} className="text-xs text-red-600 hover:underline" aria-label={f.url ? `Remove photo ${i + 1}` : `Remove ${f.file.name}`}>Remove</button>
                </div>
              ))}
              {(kind === "image" ? files.length < MAX_PHOTOS : !files.length) && (
                <label className="flex h-32 w-56 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-slate-300 px-3 text-center text-xs text-slate-500 focus-within:border-violet-500 hover:border-violet-400 hover:text-violet-600">
                  <kindInfo.icon className="h-5 w-5" />
                  {{ image: "Add photos of the menu", pdf: "Choose the menu PDF", word: "Choose the menu Word file (.docx)", excel: "Choose the filled template (.xlsx)" }[kind]}
                  <input type="file" accept={kindInfo.accept} multiple={kind === "image"} className="sr-only" onChange={(e) => { void addFiles(e.target.files); e.target.value = "" }} />
                </label>
              )}
            </div>
            {kind === "excel" ? (
              <p className="text-xs text-slate-500">
                Fill in our template, up to 500 dishes.{" "}
                <button type="button" onClick={downloadTemplate} className="inline-flex items-center gap-1 text-violet-700 hover:underline"><Download className="h-3 w-3" /> Download template</button>
              </p>
            ) : (
              <p className="text-xs text-slate-500">
                {{ image: `Up to ${MAX_PHOTOS} photos, straight on and in good light. They are`, pdf: "One PDF, up to 40 pages and 14 MB. It is", word: "One Word file (.docx), up to 14 MB. Its text, or its pictures if it is only pictures, is" }[kind]} sent to Google Gemini to be read and not kept.
              </p>
            )}
          </div>

          <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
            <button type="button" onClick={() => navigate("/admin/food/foods")} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button type="button" onClick={startReading} disabled={!files.length || !restaurantId} className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-50">Confirm upload</button>
          </div>
        </div>
      )}

      {step === "reading" && (
        <ProgressScreen
          title="Extracting menu items... hold tight"
          detail={kind === "excel" ? "Reading the sheet" : kind === "word" ? "Reading the Word file" : `${progress.done} of ${plural(progress.total, pageWord)} read, ${plural(progress.found, "dish")} found`}
          done={progress.done}
          total={progress.total}
          onStop={cancelReading}
          stopLabel="Cancel"
        />
      )}

      {step === "importing" && (
        <ProgressScreen
          title="Importing menu items... hold tight"
          detail={`${progress.done} of ${progress.total} done`}
          done={progress.done}
          total={progress.total}
          onStop={() => { stopImport.current = true }}
          stopLabel="Stop after this batch"
        />
      )}

      {step === "review" && result && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm" role="status">
          <p className={`flex items-center gap-2 font-medium ${result.dishes || result.addons ? "text-emerald-700" : "text-red-700"}`}>
            {result.dishes || result.addons ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
            {plural(result.dishes, "dish")}{result.addons ? ` and ${plural(result.addons, "add-on")}` : ""} imported{result.details.length ? `, ${result.details.length} not` : ""}.
          </p>
          {result.stoppedBy && <p className="mt-1 text-amber-700">{result.stoppedBy} What is left is below.</p>}
          {result.details.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-red-700">
              {result.details.map((d, i) => <li key={i}><strong>{d.item}</strong>: {d.error}</li>)}
            </ul>
          )}
          {result.photosFailed.length > 0 && <p className="mt-1 text-amber-700">Imported without their photo, as the link in the sheet did not work: {result.photosFailed.join(", ")}.</p>}
          <button type="button" onClick={() => navigate(`/admin/food/foods?restaurantId=${restaurantId}`)} className="mt-2 text-violet-700 underline">See the restaurant's menu</button>
        </div>
      )}

      {step === "review" && unread.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <p>
            Part of the menu was not read ({plural(unread.reduce((n, u) => n + (u.job.from ? u.job.to - u.job.from + 1 : u.job.files.length), 0), pageWord)}
            {unread[0].job.from ? `, from page ${unread[0].job.from}` : ""}): {unread[0].reason}
          </p>
          <button type="button" onClick={readAgain} className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 font-medium hover:bg-amber-100">Read the rest again</button>
        </div>
      )}

      {step === "review" && draft && (draft.items.length > 0 || draft.addons.length > 0) && (
        <div className="rounded-xl border border-slate-200 bg-white">
          <div className="space-y-3 border-b border-slate-200 p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="font-semibold text-slate-900">{restaurant?.name}</h2>
                <p className="text-xs text-slate-500">{[restaurant?.cityName, restaurant?.zoneName].filter(Boolean).join(" · ")}</p>
                <p className="mt-1 text-sm text-slate-700">Total items: <strong>{items.length}</strong>, {chosen.length} ticked</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {finding ? (
                  <span className="inline-flex items-center gap-2 text-slate-600">
                    <Loader2 className="h-4 w-4 animate-spin" /> Finding photos: {finding.done} of {finding.total}
                    <button type="button" onClick={stopSearch} className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-50">Stop</button>
                  </span>
                ) : (
                  draft.photoSearch && withoutPhoto.length > 0 && (
                    <button type="button" onClick={() => findPhotos(withoutPhoto)} className="inline-flex items-center gap-1 rounded border border-violet-300 px-2 py-1.5 text-violet-700 hover:bg-violet-50">
                      <Search className="h-3.5 w-3.5" /> Find {plural(withoutPhoto.length, "missing photo")}
                    </button>
                  )
                )}
                {blocked.length > 0 && (
                  <button type="button" aria-pressed={showProblems} onClick={() => setOnlyProblems((v) => !v)} className={`rounded border px-2 py-1.5 ${showProblems ? "border-red-500 bg-red-50 text-red-700" : "border-red-300 text-red-700 hover:bg-red-50"}`}>
                    {blocked.length} to fix
                  </button>
                )}
                <select className="rounded border border-slate-300 px-2 py-1.5" aria-label="Category" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                  <option value="">All categories</option>
                  {sections.map((s) => <option key={s} value={s}>{s} ({items.filter((it) => it.category === s).length})</option>)}
                </select>
                <label className="inline-flex items-center gap-2 rounded border border-slate-200 px-2 py-1.5">
                  <input type="checkbox" checked={allShown} onChange={(e) => tickShown(e.target.checked)} /> Select all
                </label>
              </div>
            </div>
            {draft.notes.map((note) => <p key={note} className="text-xs text-amber-700">Note from the reader: {note}</p>)}
            {draft.skipped.length > 0 && (
              <p className="text-xs text-red-700">Left out of the sheet: {draft.skipped.slice(0, 5).map((s) => `row ${s.row} (${s.error})`).join(", ")}{draft.skipped.length > 5 ? ` and ${draft.skipped.length - 5} more` : ""}.</p>
            )}
            {!draft.photoSearch && <p className="text-xs text-slate-500">To have dish photos found for you, add a Pexels or Serper key in 3rd Party.</p>}
          </div>

          <div className="grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
            {shown.map((it) => {
              const bad = it.include ? problem(it) : ""
              return (
                <article key={it.key} aria-label={it.name} className={`flex gap-3 rounded-lg border p-3 ${bad ? "border-red-300" : "border-slate-200"} ${it.include ? "" : "opacity-50"}`}>
                  <DishPhoto
                    item={it}
                    canSearch={draft.photoSearch}
                    busy={Boolean(finding)}
                    onFind={() => findPhotos([it])}
                    onUpload={(file) => uploadPhoto(it, file)}
                    onChange={(patch) => updateItem(it.key, patch)}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-xs text-slate-500">{it.category || "No category"}{it.existingCategory ? "" : " (new)"}</p>
                      <input type="checkbox" checked={it.include} onChange={(e) => updateItem(it.key, { include: e.target.checked })} aria-label={`Import ${it.name}`} />
                    </div>
                    <h3 className="break-words text-sm font-semibold text-slate-900">{it.name || "No name"}</h3>
                    <p className="text-sm text-slate-700">
                      {it.variants.length ? it.variants.map((v) => `${v.name || "Size"} ₹${Number(v.price) || 0}`).join(" · ") : `₹${Number(it.price) || 0}`}
                    </p>
                    <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${TYPE_TAG[it.foodType] || "bg-slate-100 text-slate-700"}`}>{it.foodType}</span>
                    {it.description && <p className="line-clamp-2 text-xs text-slate-500">{it.description}</p>}
                    {it.existingFoodId && <p className="text-[11px] text-blue-600">Already on the menu: importing updates it</p>}
                    {bad && <p className="text-[11px] font-medium text-red-700">{bad}</p>}
                    {(it.issues || []).filter((x) => x !== "No price read" && !x.startsWith("Pure veg")).map((issue) => <p key={issue} className="text-[11px] text-amber-700">{issue}</p>)}
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button type="button" onClick={() => removeItem(it)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove ${it.name} from this import`} title="Remove from this import">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" onClick={() => setEditing(it.key)} className="flex items-center gap-1 rounded bg-violet-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-violet-700" aria-label={`Edit ${it.name}`}>
                        <Pencil className="h-3 w-3" /> Edit
                      </button>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>

          {draft.addons.length > 0 && (
            <div className="border-t border-slate-200">
              <div className="p-4 pb-2">
                <h3 className="font-semibold text-slate-900">Add-ons</h3>
                <p className="text-xs text-slate-500">Extras and choices printed on the menu. Say which dishes each goes with.</p>
              </div>
              <AddonsTable
                addons={draft.addons}
                placeable={placeable}
                pureVeg={pureVeg}
                onChange={updateAddon}
                onGroup={(group, patch) => setDraft((d) => ({ ...d, addons: d.addons.map((a) => (a.group.trim() === group.trim() ? { ...a, ...patch } : a)) }))}
              />
            </div>
          )}

          <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-slate-200 bg-white p-4">
            <div className="text-xs text-slate-500">
              <p>Imported dishes and add-ons go live on the menu straight away.</p>
              {leftAddons > 0 && <p className="text-amber-700">{plural(leftAddons, "add-on")} not ticked, so not imported.</p>}
              {toCheck > 0 && <p className="text-amber-700">{plural(toCheck, "Google photo")} not checked yet: {toCheck === 1 ? "that dish is" : "those dishes are"} imported without {toCheck === 1 ? "it" : "them"}.</p>}
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={discard} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
              <button type="button" onClick={runImport} disabled={!chosen.length && !chosenAddons.length} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                Approve &amp; import {importLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {editItem && (
        <DishEditDialog
          key={editItem.key}
          item={editItem}
          sections={sections}
          pureVeg={pureVeg}
          restaurantId={restaurantId}
          restaurantName={restaurant?.name}
          importAddons={draft?.addons || []}
          onSave={saveEdit}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  )
}
