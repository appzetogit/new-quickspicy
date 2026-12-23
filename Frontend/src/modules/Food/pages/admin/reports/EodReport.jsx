import { useEffect, useMemo, useState } from "react"
import { CalendarClock, ChevronDown, FileText, FileSpreadsheet, Loader2, Calendar } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@food/components/ui/dropdown-menu"
import { exportReportsToCSV, exportReportsToExcel } from "@food/components/admin/reports/reportsExportUtils"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import exportIcon from "@food/assets/Dashboard-icons/image9.png"

/** An India calendar day, n days from today, as YYYY-MM-DD. */
const istDay = (offsetDays = 0) =>
  new Date(Date.now() + 330 * 60000 + offsetDays * 86400000).toISOString().slice(0, 10)

const money = (n) => `₹ ${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** "2026-03-05" -> "5 Mar 2026", as a calendar day. */
const formatDay = (day) => {
  if (!day) return ""
  const [y, m, d] = String(day).split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
}

const COLUMNS = [
  { key: "deliveredOrders", label: "Delivered", count: true },
  { key: "cancelledOrders", label: "Cancelled", count: true },
  { key: "grossOrderValue", label: "Gross Order Value" },
  { key: "onlinePayments", label: "Online Payments" },
  { key: "codPayments", label: "COD Payments" },
  // Only when the dates have some: with it the three add up to the gross value.
  { key: "walletPayments", label: "Paid from Wallet", onlyIfUsed: true },
  { key: "restaurantAmount", label: "Restaurant Amount" },
  { key: "restaurantPaid", label: "Paid to Restaurant" },
  { key: "restaurantBalance", label: "Balance to Pay" },
  { key: "platformCommission", label: "Commission" },
  { key: "deliveryCharges", label: "Delivery Charges" },
  { key: "platformFee", label: "Platform Fee" },
  { key: "gst", label: "GST" },
  { key: "discounts", label: "Discounts" },
  { key: "riderEarning", label: "Rider Earning" },
  { key: "adminEarning", label: "Admin Earning" },
  { key: "refunds", label: "Refunds" },
  { key: "cumulativeGrossOrderValue", label: "Cumulative Gross" },
]

const EMPTY_TOTALS = Object.fromEntries(COLUMNS.map((c) => [c.key, 0]))

const columnsFor = (totals) => COLUMNS.filter((c) => !c.onlyIfUsed || Number(totals[c.key]) > 0)
// A branch's total for the whole range has no running total.
const branchColumnsOf = (columns) => columns.filter((c) => c.key !== "cumulativeGrossOrderValue")

const DAY_TOTAL = "All zones (day total)"

/**
 * The table's rows. All Zones: each day's branch rows, then the day's total
 * when more than one branch had orders. A zone picked: the day rows, each with
 * that zone's name. `kind` is "zone" for a branch row, "day" for a day row.
 */
function eodDisplayRows(rows, zoneRows, zoneName) {
  if (!zoneRows) return rows.map((r) => ({ ...r, zoneName, kind: "day" }))
  const byDay = new Map()
  for (const z of zoneRows) {
    if (!byDay.has(z.date)) byDay.set(z.date, [])
    byDay.get(z.date).push(z)
  }
  return rows.flatMap((day) => {
    const branches = byDay.get(day.date) || []
    if (branches.length === 0) return [{ ...day, zoneName: "-", kind: "day" }]
    if (branches.length === 1) return [{ ...branches[0], cumulativeGrossOrderValue: day.cumulativeGrossOrderValue, kind: "zone" }]
    return [...branches.map((b) => ({ ...b, cumulativeGrossOrderValue: null, kind: "zone" })), { ...day, zoneName: DAY_TOTAL, kind: "day" }]
  })
}

const plain = (n) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** A clean A4 landscape PDF: heading, filters, summary, the full table. */
async function exportEodPdf({ display, branchTotals, totals, cards, fromDate, toDate, zoneLabel, fileName }) {
  const columns = columnsFor(totals)
  const branchColumns = branchColumnsOf(columns)
  const { default: jsPDF } = await import("jspdf")
  const { default: autoTable } = await import("jspdf-autotable")
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" })
  const width = doc.internal.pageSize.getWidth()
  const brand = [220, 38, 38]

  doc.setFillColor(...brand)
  doc.rect(0, 0, width, 18, "F")
  doc.setTextColor(255, 255, 255)
  doc.setFont("helvetica", "bold")
  doc.setFontSize(15)
  doc.text("Quick Spicy - EOD Cumulative Report", 12, 11.5)
  doc.setFont("helvetica", "normal")
  doc.setFontSize(8)
  doc.text(`Generated ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST`, width - 12, 11.5, { align: "right" })

  doc.setTextColor(30, 41, 59)
  doc.setFontSize(9)
  doc.setFont("helvetica", "bold")
  doc.text("Report dates:", 12, 26)
  doc.text("Zone:", 12, 31)
  doc.setFont("helvetica", "normal")
  doc.text(`${formatDay(fromDate)} to ${formatDay(toDate)} (India time, delivered orders)`, 36, 26)
  doc.text(zoneLabel, 36, 31)

  // Summary: the eight figures from the top of the page, four to a row.
  const cell = (c) => `${c.label.toUpperCase()}\n${c.value.replace("₹", "Rs.")}\n${c.sub.replace(/₹/g, "Rs.")}`
  autoTable(doc, {
    startY: 35,
    body: [cards.slice(0, 4).map(cell), cards.slice(4, 8).map(cell)],
    theme: "grid",
    styles: { fontSize: 8, cellPadding: 2.5, textColor: [30, 41, 59], lineColor: [226, 232, 240], fillColor: [248, 250, 252] },
    didParseCell: (d) => { d.cell.styles.minCellHeight = 15 },
    margin: { left: 12, right: 12 },
  })

  const table = {
    theme: "striped",
    styles: { fontSize: 6.5, cellPadding: { vertical: 1.6, horizontal: 1.1 }, halign: "right", textColor: [30, 41, 59] },
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: "bold", halign: "right", valign: "middle", fontSize: 6.2 },
    footStyles: { fillColor: [226, 232, 240], textColor: [15, 23, 42], fontStyle: "bold", halign: "right" },
    // The grand total once, at the end, not on every page.
    showFoot: "lastPage",
    margin: { left: 12, right: 12, bottom: 14 },
  }
  const heading = (text) => {
    let y = doc.lastAutoTable.finalY + 8
    // Never a heading alone at the foot of a page.
    if (y > doc.internal.pageSize.getHeight() - 40) {
      doc.addPage()
      y = 16
    }
    doc.setFont("helvetica", "bold")
    doc.setFontSize(10)
    doc.setTextColor(30, 41, 59)
    doc.text(text, 12, y)
    return y + 2.5
  }
  const head = ["Date", "Branch Name", ...columns.map((c) => c.label)]
  const value = (row, c) => (c.count ? String(row[c.key] ?? 0) : row[c.key] == null ? "-" : plain(row[c.key]))
  if (branchTotals.length) {
    autoTable(doc, {
      ...table,
      startY: heading("Branch totals for these dates"),
      head: [["Branch Name", ...branchColumns.map((c) => c.label)]],
      body: branchTotals.map((row) => [row.zoneName, ...branchColumns.map((c) => value(row, c))]),
      foot: [["Total", ...branchColumns.map((c) => value(totals, c))]],
      columnStyles: { 0: { halign: "left", cellWidth: 38 } },
      didParseCell: (d) => {
        if (d.column.index === 0) d.cell.styles.halign = "left"
      },
    })
  }
  const body = display.map((row) => [formatDay(row.date), row.zoneName || "", ...columns.map((c) => value(row, c))])
  const foot = [["Total", zoneLabel, ...columns.map((c) => value({ ...totals, cumulativeGrossOrderValue: totals.grossOrderValue }, c))]]
  autoTable(doc, {
    ...table,
    startY: heading("Day by day"),
    head: [head],
    body,
    foot,
    columnStyles: { 0: { halign: "left", cellWidth: 17 }, 1: { halign: "left", cellWidth: 32 } },
    didParseCell: (d) => {
      if (d.column.index < 2) d.cell.styles.halign = "left"
      if (d.section === "body" && display[d.row.index]?.zoneName === DAY_TOTAL) {
        d.cell.styles.fontStyle = "bold"
        d.cell.styles.fillColor = [254, 226, 226]
      }
    },
  })
  const pages = doc.internal.getNumberOfPages()
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page)
    doc.setFont("helvetica", "normal")
    doc.setFontSize(7)
    doc.setTextColor(100, 116, 139)
    const y = doc.internal.pageSize.getHeight() - 6
    doc.text("Amounts in Rs. Matches the Transaction Report for the same days and zone. Paid = orders marked settled with the restaurant. COD = cash.", 12, y)
    doc.text(`Page ${page} of ${pages}`, width - 12, y, { align: "right" })
  }
  doc.save(`${fileName}.pdf`)
}

export default function EodReport() {
  const [zones, setZones] = useState([])
  const [filters, setFilters] = useState({ fromDate: istDay(-6), toDate: istDay(0), zone: "all" })
  const [rows, setRows] = useState([])
  const [zoneRows, setZoneRows] = useState(null)
  const [zoneTotals, setZoneTotals] = useState([])
  const [totals, setTotals] = useState(EMPTY_TOTALS)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    adminAPI.getZones({ limit: 1000 })
      .then((res) => setZones(res?.data?.data?.zones || []))
      .catch(() => setZones([]))
  }, [])

  useEffect(() => {
    // A half-typed range keeps what is on screen.
    if (!filters.fromDate || !filters.toDate) return
    let stale = false
    const load = async () => {
      try {
        setRefreshing(true)
        const res = await adminAPI.getEodReport({
          fromDate: filters.fromDate,
          toDate: filters.toDate,
          zoneId: filters.zone !== "all" ? filters.zone : undefined,
        })
        if (stale) return
        const data = res?.data?.data
        setRows(data?.rows || [])
        setZoneRows(Array.isArray(data?.zoneRows) ? data.zoneRows : null)
        setZoneTotals(data?.zoneTotals || [])
        setTotals({ ...EMPTY_TOTALS, ...(data?.totals || {}) })
      } catch (error) {
        if (stale) return
        toast.error(error?.response?.data?.message || "Failed to fetch EOD report")
        setRows([])
        setZoneRows(null)
        setZoneTotals([])
        setTotals(EMPTY_TOTALS)
      } finally {
        if (!stale) {
          setRefreshing(false)
          setLoading(false)
        }
      }
    }
    load()
    return () => { stale = true }
  }, [filters, refreshTick])

  const handleReset = () => setFilters({ fromDate: istDay(-6), toDate: istDay(0), zone: "all" })

  const pickedZone = zones.find((z) => String(z._id || z.id) === String(filters.zone))
  const zoneLabel = filters.zone === "all" ? "All Zones" : (pickedZone?.zoneName || pickedZone?.name || "Selected zone")
  const display = useMemo(
    () => eodDisplayRows(rows, filters.zone === "all" ? zoneRows : null, zoneLabel),
    [rows, zoneRows, filters.zone, zoneLabel],
  )

  const branchTotals = filters.zone === "all" ? zoneTotals : []
  const columns = columnsFor(totals)
  const branchColumns = branchColumnsOf(columns)

  const handleExport = async (format) => {
    if (!rows.length) {
      toast.error("No data to export")
      return
    }
    const fileName = `eod_report_${zoneLabel.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}_${filters.fromDate}_${filters.toDate}`
    if (format === "pdf") {
      try {
        await exportEodPdf({ display, branchTotals, totals, cards, fromDate: filters.fromDate, toDate: filters.toDate, zoneLabel, fileName })
      } catch {
        toast.error("Could not make the PDF")
      }
      return
    }
    // "0" would show as blank in the shared exporters, so counts are text.
    const fmt = (row) => ({
      date: row.date ? formatDay(row.date) : row.label || "Total",
      zoneName: row.zoneName || "",
      ...Object.fromEntries(columns.map((c) => [c.key, c.count ? String(row[c.key] ?? 0) : row[c.key] == null ? "-" : Number(row[c.key] || 0).toFixed(2)])),
    })
    // All Zones: the branch totals first, then the days.
    const period = `${formatDay(filters.fromDate)} to ${formatDay(filters.toDate)}`
    const branchPart = branchTotals.length
      ? [
          { date: "BRANCH TOTALS" },
          ...branchTotals.map((row) => fmt({ ...row, label: period })),
          fmt({ ...totals, date: null, zoneName: zoneLabel }),
          {},
          { date: "DAY BY DAY" },
        ]
      : []
    const data = [...branchPart, ...display.map(fmt), fmt({ ...totals, date: null, zoneName: zoneLabel, cumulativeGrossOrderValue: totals.grossOrderValue })]
    const headers = [{ key: "date", label: "Date" }, { key: "zoneName", label: "Branch Name" }, ...columns.map((c) => ({ key: c.key, label: c.label }))]
    if (format === "csv") exportReportsToCSV(data, headers, fileName)
    else exportReportsToExcel(data, headers, fileName)
  }

  const cards = [
    { label: "Delivered orders", value: Number(totals.deliveredOrders || 0).toLocaleString("en-IN"), sub: `${totals.cancelledOrders || 0} cancelled` },
    { label: "Gross order value", value: money(totals.grossOrderValue), sub: `Item total ${money(totals.itemTotal)}` },
    { label: "Restaurant amount", value: money(totals.restaurantAmount), sub: `Paid ${money(totals.restaurantPaid)} · To pay ${money(totals.restaurantBalance)}` },
    { label: "Platform commission", value: money(totals.platformCommission), sub: `Admin earning ${money(totals.adminEarning)}` },
    { label: "Delivery charges", value: money(totals.deliveryCharges), sub: `Rider earning ${money(totals.riderEarning)}` },
    { label: "Platform fee", value: money(totals.platformFee), sub: "Charged to customers" },
    { label: "GST", value: money(totals.gst), sub: "Tax on orders" },
    { label: "Discounts", value: money(totals.discounts), sub: `Refunds ${money(totals.refunds)}` },
  ]

  if (loading) {
    return (
      <div className="p-2 lg:p-3 bg-slate-50 min-h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
          <p className="text-gray-600">Loading EOD report...</p>
        </div>
      </div>
    )
  }

  return (
    <div className="p-2 lg:p-3 bg-slate-50 min-h-screen">
      <div className="w-full mx-auto">
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-3 mb-3">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-blue-600 flex items-center justify-center">
              <CalendarClock className="w-3.5 h-3.5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900">EOD Cumulative Report</h1>
              <p className="text-[11px] text-slate-500">Day by day (India time), delivered orders. Amounts match the Transaction Report for the same days and zone.</p>
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-3 mb-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <select
                value={filters.zone}
                onChange={(e) => setFilters((prev) => ({ ...prev, zone: e.target.value }))}
                className="w-full px-2.5 py-1.5 pr-5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs appearance-none cursor-pointer"
              >
                <option value="all">All Zones</option>
                {zones.map((zone) => (
                  <option key={zone._id || zone.id} value={zone._id || zone.id}>{zone.zoneName || zone.name}</option>
                ))}
              </select>
              <ChevronDown className="absolute right-1.5 top-1/2 -translate-y-1/2 w-3 h-3 text-slate-500 pointer-events-none" />
            </div>
            <div className="relative flex-1 min-w-0">
              <Calendar className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={filters.fromDate}
                max={filters.toDate || undefined}
                onChange={(e) => setFilters((prev) => ({ ...prev, fromDate: e.target.value }))}
                className="w-full pl-8 pr-2.5 py-1.5 text-xs rounded-lg border border-slate-300 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label="From date"
              />
            </div>
            <div className="relative flex-1 min-w-0">
              <Calendar className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={filters.toDate}
                min={filters.fromDate || undefined}
                onChange={(e) => setFilters((prev) => ({ ...prev, toDate: e.target.value }))}
                className="w-full pl-8 pr-2.5 py-1.5 text-xs rounded-lg border border-slate-300 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label="To date"
              />
            </div>
            <button
              onClick={() => setRefreshTick((t) => t + 1)}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-all whitespace-nowrap"
            >
              Filter
            </button>
            <button
              onClick={handleReset}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-all whitespace-nowrap"
            >
              Reset
            </button>
          </div>
          <p className="text-[11px] text-slate-500 mt-2">Up to 92 days at a time.</p>
        </div>

        {/* Cumulative cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
          {cards.map((card) => (
            <div key={card.label} className="rounded-lg shadow-sm border border-slate-200 p-3" style={{ backgroundColor: "#f1f5f9" }}>
              <p className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">{card.label}</p>
              <p className="text-base font-bold text-slate-900 mt-1">{card.value}</p>
              <p className="text-[11px] text-slate-500 mt-0.5">{card.sub}</p>
            </div>
          ))}
        </div>

        {/* Branch totals (All Zones) */}
        {branchTotals.length > 0 && (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-3 mb-3">
            <h2 className="text-base font-bold text-slate-900">Branch totals</h2>
            <p className="text-[11px] text-slate-500 mb-3">
              Each branch for {formatDay(filters.fromDate)} to {formatDay(filters.toDate)}. Paid: orders marked settled with the restaurant. Online: paid through the gateway or a payment QR. COD: cash.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full" style={{ minWidth: "1480px" }}>
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-1.5 py-1 text-left text-[8px] font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Branch Name</th>
                    {branchColumns.map((c) => (
                      <th key={c.key} className="px-1.5 py-1 text-right text-[8px] font-bold text-slate-700 uppercase tracking-wider">{c.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-slate-100">
                  {branchTotals.map((row) => (
                    <tr key={row.zoneId || row.zoneName} className="hover:bg-slate-50 transition-colors">
                      <td className="px-1.5 py-1 text-[10px] font-medium text-slate-700 whitespace-nowrap">{row.zoneName}</td>
                      {branchColumns.map((c) => (
                        <td key={c.key} className="px-1.5 py-1 text-[10px] text-slate-700 text-right whitespace-nowrap">
                          {c.count ? row[c.key] : money(row[c.key])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-slate-100 border-t-2 border-slate-300">
                  <tr>
                    <td className="px-1.5 py-1.5 text-[10px] font-bold text-slate-900">Total</td>
                    {branchColumns.map((c) => (
                      <td key={c.key} className="px-1.5 py-1.5 text-[10px] font-bold text-slate-900 text-right whitespace-nowrap">
                        {c.count ? totals[c.key] : money(totals[c.key])}
                      </td>
                    ))}
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}

        {/* Day table */}
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3">
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              Days {rows.length}
              {refreshing && <Loader2 className="w-3 h-3 text-slate-400 animate-spin" />}
            </h2>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button className="px-2.5 py-1.5 text-[11px] font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 flex items-center gap-1 transition-all">
                  <img src={exportIcon} alt="Export" className="w-3 h-3" />
                  <span>Export</span>
                  <ChevronDown className="w-2.5 h-2.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56 bg-white border border-slate-200 rounded-lg shadow-lg z-50">
                <DropdownMenuLabel>Export Format</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => handleExport("csv")} className="cursor-pointer">
                  <FileText className="w-4 h-4 mr-2" />
                  Export as CSV
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleExport("excel")} className="cursor-pointer">
                  <FileSpreadsheet className="w-4 h-4 mr-2" />
                  Export as Excel
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => handleExport("pdf")} className="cursor-pointer">
                  <FileText className="w-4 h-4 mr-2" />
                  Export as PDF
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full" style={{ minWidth: "1580px" }}>
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-1.5 py-1 text-left text-[8px] font-bold text-slate-700 uppercase tracking-wider">Date</th>
                  <th className="px-1.5 py-1 text-left text-[8px] font-bold text-slate-700 uppercase tracking-wider whitespace-nowrap">Branch Name</th>
                  {columns.map((c) => (
                    <th key={c.key} className="px-1.5 py-1 text-right text-[8px] font-bold text-slate-700 uppercase tracking-wider">{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={columns.length + 2} className="px-6 py-20 text-center">
                      <p className="text-lg font-semibold text-slate-700 mb-1">No Data Found</p>
                      <p className="text-sm text-slate-500">Pick a date range</p>
                    </td>
                  </tr>
                ) : (
                  display.map((row) => {
                    const dayTotal = row.zoneName === DAY_TOTAL
                    return (
                      <tr
                        key={`${row.date}|${row.zoneId || row.zoneName}`}
                        className={dayTotal ? "bg-red-50 font-semibold" : "hover:bg-slate-50 transition-colors"}
                      >
                        <td className="px-1.5 py-1 text-[10px] font-medium text-slate-700 whitespace-nowrap">{formatDay(row.date)}</td>
                        <td className="px-1.5 py-1 text-[10px] font-medium text-slate-700 whitespace-nowrap">{row.zoneName}</td>
                        {columns.map((c) => (
                          <td key={c.key} className="px-1.5 py-1 text-[10px] text-slate-700 text-right whitespace-nowrap">
                            {c.count ? row[c.key] : row[c.key] == null ? "-" : money(row[c.key])}
                          </td>
                        ))}
                      </tr>
                    )
                  })
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot className="bg-slate-100 border-t-2 border-slate-300">
                  <tr>
                    <td className="px-1.5 py-1.5 text-[10px] font-bold text-slate-900">Total</td>
                    <td className="px-1.5 py-1.5 text-[10px] font-bold text-slate-900 whitespace-nowrap">{zoneLabel}</td>
                    {columns.map((c) => (
                      <td key={c.key} className="px-1.5 py-1.5 text-[10px] font-bold text-slate-900 text-right whitespace-nowrap">
                        {c.key === "cumulativeGrossOrderValue"
                          ? money(totals.grossOrderValue)
                          : c.count ? totals[c.key] : money(totals[c.key])}
                      </td>
                    ))}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
