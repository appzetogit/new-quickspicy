import { Fragment, useEffect, useMemo, useState } from "react"
import { CalendarClock, ChevronDown, ChevronLeft, ChevronRight, FileSpreadsheet, FileText, Loader2 } from "lucide-react"
import { exportReportsToExcel } from "@food/components/admin/reports/reportsExportUtils"
import { adminAPI } from "@food/api"
import { toast } from "sonner"

/** Today in India, as YYYY-MM-DD. */
const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)

const plain = (n) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const money = (n) => `₹${plain(n)}`

/** "2026-03-05" -> "5 Mar 2026", as a calendar day. */
const formatDay = (day) => {
  if (!day) return ""
  const [y, m, d] = String(day).split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
}

const idOf = (x) => String(x?._id || x?.id || "")
const dataOf = (res) => res?.data?.data ?? {}

const COLUMNS = [
  { key: "sl", label: "Sl. No." },
  { key: "orderId", label: "Order ID" },
  { key: "date", label: "Date" },
  { key: "restaurantName", label: "Restaurant" },
  { key: "branch", label: "Branch" },
  { key: "items", label: "Items" },
  { key: "status", label: "Status" },
  { key: "deliveredBy", label: "Delivered By" },
  { key: "paidBy", label: "Payment" },
  { key: "restaurantAmount", label: "Restaurant Amount", money: true },
  { key: "restaurantPaid", label: "Restaurant Paid Amount", money: true },
  { key: "riderAmount", label: "DA Amount", money: true },
  { key: "commission", label: "QS Commission", money: true },
  { key: "platformFee", label: "Platform Fee", money: true },
  { key: "gst", label: "GST Collected", money: true },
  { key: "orderAmount", label: "Total Order Amount", money: true },
]

const RESTAURANT_COLUMNS = [
  { key: "restaurantName", label: "Restaurant" },
  { key: "branch", label: "Branch" },
  { key: "deliveredOrders", label: "Delivered", count: true },
  { key: "cancelledOrders", label: "Cancelled", count: true },
  { key: "restaurantAmount", label: "Restaurant Amount", money: true },
  { key: "restaurantPaid", label: "Restaurant Paid Amount", money: true },
  { key: "riderAmount", label: "DA Amount", money: true },
  { key: "commission", label: "QS Commission", money: true },
  { key: "platformFee", label: "Platform Fee", money: true },
  { key: "gst", label: "GST Collected", money: true },
  { key: "totalAmount", label: "Total Amount", money: true },
]

const text = (row, col) => {
  if (col.money) return plain(row[col.key])
  if (col.key === "date") return formatDay(row.date)
  // An order an admin closed with no rider on it.
  if (col.key === "deliveredBy") return row.deliveredBy || "-"
  // A cancelled order nobody had paid for.
  if (col.key === "paidBy") return row.paidBy || "-"
  if (col.key === "status" && row.cancelledBy) return `Cancelled by ${row.cancelledBy}`
  return String(row[col.key] ?? "")
}

const STATUS_LABEL = { delivered: "Delivered orders", cancelled: "Cancelled orders" }

/** The totals under the orders table: a cancelled order is in none of them. */
const totalRow = (s, status) => status === "cancelled" ? {
  items: "Total (cancelled orders)",
  restaurantAmount: 0,
  restaurantPaid: 0,
  riderAmount: 0,
  commission: 0,
  platformFee: 0,
  gst: 0,
  orderAmount: s.cancelledAmount,
} : ({
  items: "Total (delivered orders)",
  restaurantAmount: s.restaurantAmount,
  restaurantPaid: s.restaurantPaid,
  riderAmount: s.riderAmount,
  commission: s.commission,
  platformFee: s.platformFee,
  gst: s.gst,
  orderAmount: s.totalAmount,
})
const totalText = (s, col, status) => (col.money ? plain(totalRow(s, status)[col.key]) : totalRow(s, status)[col.key] || "")

async function savePdf({ orders, restaurants, summary, tiles, heading, fileName, status }) {
  const { default: jsPDF } = await import("jspdf")
  const { default: autoTable } = await import("jspdf-autotable")
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" })
  const width = doc.internal.pageSize.getWidth()
  doc.setFillColor(220, 38, 38)
  doc.rect(0, 0, width, 18, "F")
  doc.setTextColor(255, 255, 255)
  doc.setFont("helvetica", "bold")
  doc.setFontSize(15)
  doc.text("Quick Spicy - Restaurant EOD Report", 12, 11.5)
  doc.setTextColor(30, 41, 59)
  doc.setFont("helvetica", "normal")
  doc.setFontSize(9)
  doc.text(heading, 12, 25)
  autoTable(doc, {
    startY: 29,
    body: [tiles.map((t) => `${t.label.toUpperCase()}\n${t.value.replace("₹", "Rs. ")}\n${t.sub.replace(/₹/g, "Rs. ")}`)],
    theme: "grid",
    styles: { fontSize: 8.5, cellPadding: 2.5, textColor: [30, 41, 59], fillColor: [248, 250, 252] },
    margin: { left: 12, right: 12 },
  })
  const table = (columns, body, foot) =>
    autoTable(doc, {
      startY: doc.lastAutoTable.finalY + 6,
      head: [columns.map((c) => c.label)],
      body,
      foot: foot ? [foot] : undefined,
      showFoot: "lastPage",
      theme: "striped",
      styles: { fontSize: 7, cellPadding: 1.5, textColor: [30, 41, 59] },
      headStyles: { fillColor: [30, 41, 59], textColor: 255 },
      footStyles: { fillColor: [226, 232, 240], textColor: [15, 23, 42], fontStyle: "bold" },
      margin: { left: 12, right: 12, bottom: 12 },
      didParseCell: (d) => {
        const col = columns[d.column.index]
        if (col?.money || col?.count) d.cell.styles.halign = "right"
      },
    })
  if (restaurants.length > 1) table(RESTAURANT_COLUMNS, restaurants.map((r) => RESTAURANT_COLUMNS.map((c) => text(r, c))))
  table(COLUMNS, orders.map((o) => COLUMNS.map((c) => text(o, c))), COLUMNS.map((c) => totalText(summary, c, status)))
  const pages = doc.internal.getNumberOfPages()
  for (let page = 1; page <= pages; page += 1) {
    doc.setPage(page)
    doc.setFontSize(7)
    doc.text(`Amounts in Rs. Page ${page} of ${pages}`, width - 12, doc.internal.pageSize.getHeight() - 5, { align: "right" })
  }
  doc.save(`${fileName}.pdf`)
}

const when = (at) => at ? new Date(at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "-"

/** One order opened up: its dishes, the bill, and who gets what. */
function OrderDetail({ order }) {
  const d = order.detail || {}
  const line = (label, value, sign = "") => (
    <div key={label} className="flex justify-between gap-4"><span>{label}</span><span className="whitespace-nowrap">{sign}{money(value)}</span></div>
  )
  return (
    <div className="grid gap-6 p-3 text-xs text-slate-700 md:grid-cols-3">
      <div className="space-y-1">
        <p className="font-bold text-slate-900">Dishes</p>
        {(d.lines || []).map((l, i) => <Fragment key={i}>{line(`${l.quantity} x ${l.name}`, l.amount)}</Fragment>)}
      </div>
      <div className="space-y-1">
        <p className="font-bold text-slate-900">Customer's bill</p>
        {line("Item total", d.itemTotal)}
        {d.packagingFee > 0 && line("Packaging", d.packagingFee)}
        {line("Delivery charge", d.deliveryFee)}
        {line("Platform fee", d.platformFee)}
        {line("GST", d.gst)}
        {(d.offers || []).map((o) => o.deliveryDiscount > 0
          ? <p key={o.code}>Free delivery ({o.code}): {money(o.deliveryDiscount)} waived</p>
          : line(`Discount (${o.code})`, o.discount, "-"))}
        {!d.offers?.length && d.discount > 0 && line("Discount", d.discount, "-")}
        {d.roundOff > 0 && line("Round off", d.roundOff, "-")}
        <div className="border-t border-slate-200 pt-1 font-bold">{line("Total", order.orderAmount)}</div>
        {d.refunded > 0 && line("Refunded", d.refunded)}
      </div>
      <div className="space-y-1">
        <p className="font-bold text-slate-900">Order</p>
        <p>Placed: {when(order.createdAt)}</p>
        <p>Delivered: {when(d.deliveredAt)}</p>
        <p>Customer: {d.customer || "-"}</p>
        <p>Delivery agent: {d.rider || "-"}</p>
        <p>Payment: {String(d.paymentMethod || "-").replace(/_/g, " ")}</p>
        <p>Paid to restaurant: {d.settledAt ? when(d.settledAt) : order.restaurantPaid > 0 ? "Yes" : "Not yet"}</p>
      </div>
    </div>
  )
}

const NO_SUMMARY = { totalOrders: 0, deliveredOrders: 0, cancelledOrders: 0, totalAmount: 0, cancelledAmount: 0, restaurantAmount: 0, restaurantPaid: 0, riderAmount: 0, commission: 0, platformFee: 0, gst: 0, onlineAmount: 0, offlineAmount: 0, walletAmount: 0 }
const NO_DATA = { summary: NO_SUMMARY, orders: [], restaurants: [], riders: [], pagination: { page: 1, total: 0, totalPages: 1 } }
const field = "w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500"

export default function RestaurantEodReport() {
  const [cities, setCities] = useState([])
  const [zones, setZones] = useState([])
  const [restaurants, setRestaurants] = useState([])
  const [filters, setFilters] = useState({ cityId: "", zoneId: "", restaurantId: "", deliveryPartnerId: "", status: "", fromDate: istToday(), toDate: istToday() })
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(50)
  const [report, setReport] = useState(NO_DATA)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [openId, setOpenId] = useState(null)

  useEffect(() => {
    adminAPI.getCities().then((res) => setCities(dataOf(res).cities || [])).catch(() => setCities([]))
    adminAPI.getZones().then((res) => setZones(dataOf(res).zones || [])).catch(() => setZones([]))
    adminAPI.getRestaurants().then((res) => setRestaurants(dataOf(res).restaurants || [])).catch(() => setRestaurants([]))
  }, [])

  // City -> its zones -> their restaurants. A main zone includes its small zones.
  const cityZones = useMemo(() => zones.filter((z) => !filters.cityId || String(z.cityId || idOf(z.cityRef)) === filters.cityId), [zones, filters.cityId])
  const pickable = useMemo(() => {
    const within = filters.zoneId
      ? zones.filter((z) => idOf(z) === filters.zoneId || String(z.parentZoneId || "") === filters.zoneId)
      : filters.cityId ? cityZones : null
    const ids = within && new Set(within.map(idOf))
    return restaurants
      .filter((r) => !ids || ids.has(String(r.zoneId?._id || r.zoneId?.id || r.zoneId || "")))
      .map((r) => ({ id: idOf(r), name: r.restaurantName || r.name || "Restaurant" }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [zones, cityZones, restaurants, filters.zoneId, filters.cityId])

  const params = useMemo(
    () => Object.fromEntries(Object.entries(filters).filter(([, value]) => value)),
    [filters],
  )

  const change = (patch) => {
    setPage(1)
    setFilters((prev) => ({ ...prev, ...patch }))
  }

  useEffect(() => {
    if (!filters.fromDate || !filters.toDate) return undefined
    let stale = false
    setLoading(true)
    adminAPI.getRestaurantEodReport({ ...params, page, limit })
      .then((res) => { if (!stale) setReport({ ...NO_DATA, ...dataOf(res) }) })
      .catch((error) => {
        if (stale) return
        toast.error(error?.response?.data?.message || "Could not load the report")
        setReport(NO_DATA)
      })
      .finally(() => { if (!stale) setLoading(false) })
    return () => { stale = true }
  }, [params, page, limit, filters.fromDate, filters.toDate])

  const { summary, orders, pagination, riders } = report
  // The picked rider stays in the list even when the dates no longer include them.
  const [pickedRider, setPickedRider] = useState(null)
  const riderOptions = pickedRider && filters.deliveryPartnerId && !riders.some((r) => r.id === pickedRider.id) ? [pickedRider, ...riders] : riders
  const tiles = [
    { label: "Total orders", value: Number(summary.totalOrders).toLocaleString("en-IN"), sub: `${summary.deliveredOrders} delivered + ${summary.cancelledOrders} cancelled` },
    { label: "Total amount", value: money(summary.totalAmount), sub: `Delivered orders. Cancelled: ${money(summary.cancelledAmount)}` },
    { label: "GST collected", value: money(summary.gst), sub: "Delivered orders" },
    { label: "Paid online", value: money(summary.onlineAmount), sub: `Offline (cash) ${money(summary.offlineAmount)}. Wallet ${money(summary.walletAmount)}` },
    { label: "Restaurant amount", value: money(summary.restaurantAmount), sub: `Paid ${money(summary.restaurantPaid)}` },
    { label: "QS commission", value: money(summary.commission), sub: `DA amount ${money(summary.riderAmount)}. Platform fee ${money(summary.platformFee)}` },
  ]

  const nameOf = (list, id, fallback) => {
    const found = list.find((x) => idOf(x) === id)
    return found ? found.zoneName || found.restaurantName || found.name : fallback
  }

  const handleExport = async (format) => {
    if (!pagination.total) {
      toast.error("No orders to export")
      return
    }
    setExporting(true)
    try {
      // Every order of the filters, not only the page on screen.
      const all = []
      let data
      for (let p = 1; !data || p <= data.pagination.totalPages; p += 1) {
        data = dataOf(await adminAPI.getRestaurantEodReport({ ...params, page: p, limit: 1000 }))
        all.push(...data.orders)
      }
      const heading = [
        filters.fromDate === filters.toDate ? formatDay(filters.fromDate) : `${formatDay(filters.fromDate)} to ${formatDay(filters.toDate)}`,
        nameOf(cities, filters.cityId, "All cities"),
        nameOf(zones, filters.zoneId, "All branches"),
        nameOf(restaurants, filters.restaurantId, "All restaurants"),
        filters.deliveryPartnerId ? `Delivery agent: ${pickedRider?.name || "Unnamed"}` : "All delivery agents",
        `${STATUS_LABEL[filters.status] || "All orders"}: ${summary.deliveredOrders} delivered, ${summary.cancelledOrders} cancelled`,
      ].join("  |  ")
      const fileName = `restaurant_eod_${filters.fromDate}_${filters.toDate}${filters.status ? `_${filters.status}` : ""}`
      if (format === "pdf") {
        await savePdf({ orders: all, restaurants: data.restaurants, summary: data.summary, tiles, heading, fileName, status: filters.status })
        return
      }
      const rows = all.map((o) => Object.fromEntries(COLUMNS.map((c) => [c.key, c.money ? Number(o[c.key] || 0).toFixed(2) : text(o, c)])))
      const sums = totalRow(data.summary, filters.status)
      const totals = Object.fromEntries(COLUMNS.map((c) => [c.key, c.money ? Number(sums[c.key] || 0).toFixed(2) : sums[c.key] || ""]))
      exportReportsToExcel([...rows, totals], COLUMNS, fileName)
    } catch (error) {
      toast.error(error?.response?.data?.message || "Could not export the report")
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="p-3 lg:p-4 bg-slate-50 min-h-screen space-y-3">
      <div className="bg-white rounded-lg border border-slate-200 p-4 flex items-center gap-3">
        <CalendarClock className="w-5 h-5 text-blue-600" />
        <div>
          <h1 className="text-lg font-bold text-slate-900">Restaurant EOD Report</h1>
          <p className="text-xs text-slate-500">Every delivered and cancelled order by the day it was placed (India time). Cancelled orders are listed but not counted in the amounts.</p>
        </div>
      </div>

      <div className="bg-white rounded-lg border border-slate-200 p-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        <label className="text-xs font-semibold text-slate-600">
          City
          <select className={field} value={filters.cityId} onChange={(e) => change({ cityId: e.target.value, zoneId: "", restaurantId: "" })}>
            <option value="">All cities</option>
            {cities.map((c) => <option key={idOf(c)} value={idOf(c)}>{c.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Zone / Branch
          <select className={field} value={filters.zoneId} onChange={(e) => change({ zoneId: e.target.value, restaurantId: "" })}>
            <option value="">All zones</option>
            {cityZones.map((z) => <option key={idOf(z)} value={idOf(z)}>{z.zoneName || z.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Restaurant
          <select className={field} value={filters.restaurantId} onChange={(e) => change({ restaurantId: e.target.value })}>
            <option value="">All restaurants</option>
            {pickable.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Delivery agent
          <select
            className={field}
            value={filters.deliveryPartnerId}
            onChange={(e) => {
              setPickedRider(riderOptions.find((r) => r.id === e.target.value) || null)
              change({ deliveryPartnerId: e.target.value })
            }}
          >
            <option value="">All delivery agents</option>
            {riderOptions.map((r) => <option key={r.id} value={r.id}>{r.name || "Unnamed"} · {r.phone}</option>)}
          </select>
        </label>
        <label className="text-xs font-semibold text-slate-600">
          From date
          <input type="date" className={field} value={filters.fromDate} max={filters.toDate || undefined} onChange={(e) => change({ fromDate: e.target.value })} />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          To date
          <input type="date" className={field} value={filters.toDate} min={filters.fromDate || undefined} onChange={(e) => change({ toDate: e.target.value })} />
        </label>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3">
        {tiles.map((t) => (
          <div key={t.label} className="bg-white rounded-lg border border-slate-200 p-4">
            <p className="text-xs font-semibold text-slate-500">{t.label}</p>
            <p className="text-xl font-bold text-slate-900 mt-1">{t.value}</p>
            <p className="text-[11px] text-slate-500 mt-0.5">{t.sub}</p>
          </div>
        ))}
      </div>

      {report.restaurants.length > 1 && (
        <details className="bg-white rounded-lg border border-slate-200 p-4">
          <summary className="cursor-pointer text-sm font-bold text-slate-900">Restaurant totals ({report.restaurants.length})</summary>
          <div className="overflow-x-auto mt-3">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  {RESTAURANT_COLUMNS.map((c) => <th key={c.key} className={`px-2 py-2 font-bold text-slate-700 ${c.money || c.count ? "text-right" : "text-left"}`}>{c.label}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {report.restaurants.map((r) => (
                  <tr key={r.restaurantId} className="hover:bg-slate-50">
                    {RESTAURANT_COLUMNS.map((c) => (
                      <td key={c.key} className={`px-2 py-2 text-slate-700 whitespace-nowrap ${c.money || c.count ? "text-right" : "text-left"}`}>
                        {c.key === "restaurantName" ? (
                          <button type="button" className="text-blue-600 hover:underline" onClick={() => change({ restaurantId: r.restaurantId })}>{r.restaurantName || "Restaurant"}</button>
                        ) : text(r, c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <div className="bg-white rounded-lg border border-slate-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            Orders {pagination.total}
            {loading && <Loader2 className="w-4 h-4 animate-spin text-slate-400" />}
          </h2>
          <div className="flex rounded-lg border border-slate-300 overflow-hidden mr-auto" role="group" aria-label="Order status">
            {[["", "All", summary.totalOrders], ["delivered", "Delivered", summary.deliveredOrders], ["cancelled", "Cancelled", summary.cancelledOrders]].map(([value, label, count]) => (
              <button
                key={label}
                type="button"
                aria-pressed={filters.status === value}
                onClick={() => change({ status: value })}
                className={`px-3 py-1.5 text-xs font-medium border-r border-slate-300 last:border-r-0 ${filters.status === value ? "bg-blue-600 text-white" : "bg-white text-slate-700 hover:bg-slate-50"}`}
              >
                {label} ({Number(count || 0).toLocaleString("en-IN")})
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <button type="button" disabled={exporting} onClick={() => handleExport("excel")} className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 inline-flex items-center gap-1.5 disabled:opacity-60">
              <FileSpreadsheet className="w-4 h-4" /> Excel
            </button>
            <button type="button" disabled={exporting} onClick={() => handleExport("pdf")} className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 inline-flex items-center gap-1.5 disabled:opacity-60">
              <FileText className="w-4 h-4" /> PDF
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs" style={{ minWidth: "1520px" }}>
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                {COLUMNS.map((c) => <th key={c.key} className={`px-2 py-2 font-bold text-slate-700 ${c.money ? "text-right" : "text-left"}`}>{c.label}</th>)}
                <th className="px-2 py-2 font-bold text-slate-700">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {orders.map((o) => {
                const cancelled = o.status === "Cancelled"
                const open = openId === o.id
                return (
                  <Fragment key={o.id}>
                  <tr className={cancelled ? "bg-red-50/50 text-slate-500" : "text-slate-700 hover:bg-slate-50"}>
                    {COLUMNS.map((c) => (
                      <td key={c.key} className={`px-2 py-2 align-top ${c.money ? "text-right whitespace-nowrap" : ""} ${c.key === "items" ? "min-w-[220px]" : ""}`}>
                        {c.key === "status" ? (
                          <span className={`px-2 py-0.5 rounded-full font-semibold whitespace-nowrap ${cancelled ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700"}`} title={text(o, c)}>{o.status}</span>
                        ) : c.key === "orderAmount" && cancelled ? <s title="Not counted: the order was cancelled">{money(o.orderAmount)}</s>
                          : c.money ? money(o[c.key]) : text(o, c)}
                      </td>
                    ))}
                    <td className="px-2 py-2 text-center">
                      <button type="button" aria-expanded={open} aria-label={`Details of order ${o.orderId}`} onClick={() => setOpenId(open ? null : o.id)} className="p-1 rounded text-blue-600 hover:bg-blue-50">
                        <ChevronDown className={`w-4 h-4 transition-transform ${open ? "rotate-180" : ""}`} />
                      </button>
                    </td>
                  </tr>
                  {open && <tr className="bg-slate-50"><td colSpan={COLUMNS.length + 1}><OrderDetail order={o} /></td></tr>}
                  </Fragment>
                )
              })}
              {!loading && orders.length === 0 && (
                <tr><td colSpan={COLUMNS.length + 1} className="px-2 py-10 text-center text-slate-500">No delivered or cancelled orders for these filters.</td></tr>
              )}
            </tbody>
            {orders.length > 0 && (
              <tfoot className="bg-slate-100 border-t-2 border-slate-300 font-bold text-slate-900">
                <tr>
                  {COLUMNS.map((c) => <td key={c.key} className={`px-2 py-2 ${c.money ? "text-right whitespace-nowrap" : ""}`}>{c.money ? `₹${totalText(summary, c, filters.status)}` : totalText(summary, c, filters.status)}</td>)}
                  <td />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 mt-3 text-xs text-slate-600">
          <label className="inline-flex items-center gap-2">
            Rows
            <select value={limit} onChange={(e) => { setPage(1); setLimit(Number(e.target.value)) }} className="border border-slate-300 rounded px-2 py-1 bg-white">
              {[25, 50, 100, 200].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <div className="inline-flex items-center gap-2">
            <button type="button" aria-label="Previous page" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)} className="p-1.5 rounded border border-slate-300 disabled:opacity-40"><ChevronLeft className="w-4 h-4" /></button>
            Page {pagination.page} of {pagination.totalPages}
            <button type="button" aria-label="Next page" disabled={page >= pagination.totalPages || loading} onClick={() => setPage((p) => p + 1)} className="p-1.5 rounded border border-slate-300 disabled:opacity-40"><ChevronRight className="w-4 h-4" /></button>
          </div>
        </div>
      </div>
    </div>
  )
}
