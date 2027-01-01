import { useState, useEffect } from "react"
import { useSearchParams } from "react-router-dom"
import { Search, Download, ChevronDown, ChevronLeft, ChevronRight, Calendar, Eye, FileDown, FileSpreadsheet, FileText, X, Mail, Phone, MapPin, Package, IndianRupee, Calendar as CalendarIcon, User, CheckCircle, XCircle } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@food/components/ui/dropdown-menu"
import { exportCustomersToCSV, exportCustomersToExcel, exportCustomersToPDF } from "@food/components/admin/customers/customersExportUtils"
import { adminAPI } from "@food/api"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@food/components/ui/dialog"
import { zoneLabel } from "@food/utils/entityLabels"
import { usePaginationParams } from "@food/hooks/usePaginationParams"
const debugLog = (...args) => {}
const debugWarn = (...args) => {}
const debugError = (...args) => {}

const PAGE_SIZE = 20

const EMPTY_FILTERS = {
  orderDate: "",
  joiningDate: "",
  status: "",
  sortBy: "",
  chooseFirst: "",
  orderCount: "",
  zoneId: "",
}

const BAN_REASON_MAX = 300

// Delivered-order buckets for the "Orders placed" filter.
const ORDER_COUNT_FILTERS = {
  "0": { minOrders: 0, maxOrders: 0 },
  "1": { minOrders: 1, maxOrders: 1 },
  "2": { minOrders: 2, maxOrders: 2 },
  "3": { minOrders: 3, maxOrders: 3 },
  "4-5": { minOrders: 4, maxOrders: 5 },
  "6-10": { minOrders: 6, maxOrders: 10 },
  "10+": { minOrders: 11 },
}

export default function Customers() {
  const [searchQuery, setSearchQuery] = useState("")
  const [searchInput, setSearchInput] = useState("")
  const [customers, setCustomers] = useState([])
  const [loading, setLoading] = useState(true)
  // A list that could not be loaded is not an empty list: say which it is.
  const [loadError, setLoadError] = useState("")
  const [totalCustomers, setTotalCustomers] = useState(0)
  // In the URL, so a reload or a shared link lands on the same page, and the
  // page size stops being a constant nobody can see.
  const { page, limit: pageSize, setPage, setLimit: setPageSize, limitOptions } =
    usePaginationParams({ defaultLimit: PAGE_SIZE })
  const [selectedCustomer, setSelectedCustomer] = useState(null)
  const [userDetails, setUserDetails] = useState(null)
  const [loadingDetails, setLoadingDetails] = useState(false)
  const [showUserDetails, setShowUserDetails] = useState(false)
  // Two copies on purpose. The controls edit `draft`; only Apply Filters copies
  // it into `filters`, which is what the fetch below watches.
  //
  // They used to be one, so every control refetched the moment it changed and
  // the button next to them -- which only ever committed the search box -- did
  // nothing at all. Pressing it after choosing a status looked broken because
  // the list had already changed on its own and the button changed nothing.
  const [draft, setDraft] = useState(EMPTY_FILTERS)
  const [filters, setFilters] = useState(EMPTY_FILTERS)
  const [zones, setZones] = useState([])
  // Deactivating asks for a reason first; the customer is shown it at login.
  const [banTarget, setBanTarget] = useState(null)
  const [banReason, setBanReason] = useState("")
  const [banSaving, setBanSaving] = useState(false)

  useEffect(() => {
    adminAPI
      .getZones()
      .then((res) => {
        const data = res?.data?.data ?? res?.data ?? {}
        setZones(Array.isArray(data.zones) ? data.zones : [])
      })
      .catch(() => setZones([]))
  }, [])

  const totalPages = Math.max(1, Math.ceil(totalCustomers / pageSize))
  const showingFrom = totalCustomers === 0 ? 0 : (page - 1) * pageSize + 1
  const showingTo = Math.min(page * pageSize, totalCustomers)

  useEffect(() => {
    if (!loading && page > totalPages) {
      setPage(totalPages)
    }
  }, [loading, page, totalPages])

  const handleFilterChange = (field, value) => {
    setDraft(prev => ({ ...prev, [field]: value }))
  }

  // Both the search box and Apply Filters land here, so either one commits
  // whatever is currently on screen.
  const handleSearch = () => {
    setPage(1)
    setSearchQuery(searchInput.trim())
    setFilters(draft)
  }

  const handleReset = () => {
    setPage(1)
    setSearchInput("")
    setSearchQuery("")
    setDraft(EMPTY_FILTERS)
    setFilters(EMPTY_FILTERS)
  }

  // Whether the button would actually change anything, so it can say so.
  const hasPendingChanges =
    JSON.stringify(draft) !== JSON.stringify(filters) || searchInput.trim() !== searchQuery

  const formatDateTime = (value) => {
    if (!value) return "-"
    try {
      const d = new Date(value)
      if (Number.isNaN(d.getTime())) return String(value)
      const day = String(d.getDate()).padStart(2, "0")
      const month = d.toLocaleString("en-GB", { month: "short" })
      const year = d.getFullYear()
      const time = d.toLocaleString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      })
      return `${day} ${month} ${year}, ${time}`
    } catch {
      return String(value)
    }
  }

  // Fetch customers from API
  useEffect(() => {
    let cancelled = false
    const fetchCustomers = async () => {
      try {
        setLoading(true)
        setLoadError("")
        const chooseFirst = parseInt(filters.chooseFirst, 10)
        const useChooseFirst = Number.isFinite(chooseFirst) && chooseFirst > 0
        const params = {
          limit: useChooseFirst ? chooseFirst : pageSize,
          page: useChooseFirst ? 1 : page,
          ...(searchQuery && { search: searchQuery }),
          ...(filters.status && { status: filters.status }),
          ...(filters.joiningDate && { joiningDate: filters.joiningDate }),
          ...(filters.orderDate && { orderDate: filters.orderDate }),
          ...(filters.sortBy && { sortBy: filters.sortBy }),
          ...(filters.zoneId && { zoneId: filters.zoneId }),
          ...(ORDER_COUNT_FILTERS[filters.orderCount] || {}),
          ...(useChooseFirst && { chooseFirst }),
        }

        const response = await adminAPI.getCustomers(params)
        const data = response?.data?.data || response?.data

        const list = data?.customers || data?.users || []
        if (!cancelled && Array.isArray(list)) {
          setCustomers(list)
          setTotalCustomers(Number(data?.total) || list.length)
        } else if (!cancelled) {
          setCustomers([])
          setTotalCustomers(0)
        }
      } catch (error) {
        debugError('Error fetching customers:', error)
        toast.error('Failed to load customers')
        if (!cancelled) {
          setCustomers([])
          setTotalCustomers(0)
          setLoadError(
            error?.response?.status === 403
              ? "Your account does not have access to the customer list. Ask the super admin."
              : "Customers could not be loaded. Please refresh the page."
          )
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    const t = setTimeout(fetchCustomers, 250)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [page, pageSize, searchQuery, filters])

  const [searchParams] = useSearchParams()
  const userIdFromUrl = searchParams.get("userId")

  useEffect(() => {
    if (userIdFromUrl) {
      handleViewDetails(userIdFromUrl)
    }
  }, [userIdFromUrl])

  const patchCustomer = (customerId, patch) => {
    setCustomers((prev) => prev.map((c) => ((c._id || c.id) === customerId ? { ...c, ...patch } : c)))
    setUserDetails((prev) => (prev && (prev._id || prev.id) === customerId ? { ...prev, ...patch } : prev))
  }

  // Deactivating opens the reason dialog; reactivating happens at once and
  // clears the reason.
  const handleToggleStatus = async (customerId) => {
    const customer = customers.find(c => (c._id || c.id) === customerId)
    if (!customer) return

    if (customer.status) {
      setBanReason("")
      setBanTarget({ id: customerId, name: customer.name })
      return
    }

    try {
      await adminAPI.updateCustomerStatus(customerId, true)
      patchCustomer(customerId, { status: true, isActive: true, banReason: null, bannedAt: null })
      toast.success('User activated successfully')
    } catch (error) {
      debugError('Error updating status:', error)
      toast.error(error?.response?.data?.message || 'Failed to update status')
    }
  }

  const handleConfirmBan = async () => {
    const reason = banReason.trim()
    if (!banTarget || !reason) return
    try {
      setBanSaving(true)
      await adminAPI.updateCustomerStatus(banTarget.id, false, reason)
      patchCustomer(banTarget.id, { status: false, isActive: false, banReason: reason, bannedAt: new Date().toISOString() })
      toast.success('User deactivated successfully')
      setBanTarget(null)
    } catch (error) {
      debugError('Error updating status:', error)
      toast.error(error?.response?.data?.message || 'Failed to update status')
    } finally {
      setBanSaving(false)
    }
  }

  const handleViewDetails = async (customerId) => {
    try {
      setLoadingDetails(true)
      setShowUserDetails(true)
      setSelectedCustomer(customerId)

      const response = await adminAPI.getCustomerById(customerId)
      const data = response?.data?.data || response?.data

      if (data?.user) {
        setUserDetails(data.user)
      } else {
        toast.error('Failed to load user details')
        setShowUserDetails(false)
      }
    } catch (error) {
      debugError('Error fetching user details:', error)
      toast.error('Failed to load user details')
      setShowUserDetails(false)
    } finally {
      setLoadingDetails(false)
    }
  }

  const handleExport = (format) => {
    if (customers.length === 0) {
      toast.error("No customers to export")
      return
    }

    const filename = "customers"
    try {
      switch (format) {
        case "csv":
          exportCustomersToCSV(customers, filename)
          toast.success("CSV export started")
          break
        case "excel":
          exportCustomersToExcel(customers, filename)
          toast.success("Excel export started")
          break
        case "pdf":
          exportCustomersToPDF(customers, filename)
          toast.success("PDF download started")
          break
        default:
          toast.error("Invalid export format")
          break
      }
    } catch (error) {
      debugError("Export error:", error)
      toast.error("Failed to export customers")
    }
  }

  const getInitials = (name) => {
    if (!name) return "NA"
    return name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || "")
      .join("") || "NA"
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-7xl mx-auto">
        {/* Filters Section */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 sm:p-6 mb-6">
          {/* Widths step up one break at a time. Going straight from one column
              to five squeezed five controls -- two of them date pickers, which
              have a fixed minimum width -- into a tablet, and the row spilled. */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Order Date
              </label>
              <div className="relative mt-auto">
                <input
                  type="date"
                  max={new Date().toISOString().split("T")[0]}
                  value={draft.orderDate}
                  onChange={(e) => handleFilterChange("orderDate", e.target.value)}
                  className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                />
              </div>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Customer Joining Date
              </label>
              <div className="relative mt-auto">
                <input
                  type="date"
                  max={new Date().toISOString().split("T")[0]}
                  value={draft.joiningDate}
                  onChange={(e) => handleFilterChange("joiningDate", e.target.value)}
                  className="w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
                />
              </div>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Customer status
              </label>
              <select
                value={draft.status}
                onChange={(e) => handleFilterChange("status", e.target.value)}
                className="mt-auto w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
              >
                <option value="">Select Status</option>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Zone
              </label>
              <select
                value={draft.zoneId}
                onChange={(e) => handleFilterChange("zoneId", e.target.value)}
                title="Customers with a saved address in the zone, or an order placed there"
                className="mt-auto w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
              >
                <option value="">All zones</option>
                {zones.map((z) => (
                  <option key={z._id || z.id} value={z._id || z.id}>
                    {zoneLabel(z, "Zone")}{z.city ? ` (${z.city})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Sort By
              </label>
              <select
                value={draft.sortBy}
                onChange={(e) => handleFilterChange("sortBy", e.target.value)}
                className="mt-auto w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
              >
                <option value="">Select Customer Sorting Order</option>
                <option value="name-asc">Name (A-Z)</option>
                <option value="name-desc">Name (Z-A)</option>
                <option value="orders-asc">Orders (Low to High)</option>
                <option value="orders-desc">Orders (High to Low)</option>
              </select>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Orders placed
              </label>
              <select
                value={draft.orderCount}
                onChange={(e) => handleFilterChange("orderCount", e.target.value)}
                className="mt-auto w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
              >
                <option value="">Any number</option>
                <option value="0">0 (never ordered)</option>
                <option value="1">1 order</option>
                <option value="2">2 orders</option>
                <option value="3">3 orders</option>
                <option value="4-5">4–5 orders</option>
                <option value="6-10">6–10 orders</option>
                <option value="10+">More than 10</option>
              </select>
            </div>

            <div className="flex flex-col">
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Choose First
              </label>
              <input
                type="number"
                value={draft.chooseFirst}
                onChange={(e) => handleFilterChange("chooseFirst", e.target.value)}
                placeholder="Ex: 100"
                className="mt-auto w-full px-4 py-2.5 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-sm"
              />
            </div>
          </div>

          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleSearch}
                className={`px-6 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white transition-all hover:bg-blue-700 ${
                  hasPendingChanges ? "ring-2 ring-blue-300 ring-offset-1" : ""
                }`}
              >
                Apply Filters
                {/* The list only moves when this is pressed, so the button has
                    to show that a choice is waiting on it. */}
                {hasPendingChanges ? (
                  <span className="ml-2 inline-block h-2 w-2 rounded-full bg-white align-middle" />
                ) : null}
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="px-6 py-2.5 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-all"
              >
                Reset Filters
              </button>
            </div>
            <div className="flex items-center gap-2 text-sm text-slate-600">
              {/* The page size was a constant in the source: nobody could see
                  what it was, let alone change it. */}
              <label className="inline-flex items-center gap-1">
                <select
                  value={pageSize}
                  onChange={(event) => setPageSize(Number(event.target.value))}
                  className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-sm text-slate-700"
                  aria-label="Rows per page"
                >
                  {limitOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
                per page
              </label>
              <span>
                {loading
                  ? "Loading..."
                  : `Showing ${showingFrom}-${showingTo} of ${totalCustomers} customers`}
              </span>
            </div>
          </div>
        </div>

        {/* Customer List Section */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-4">
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-bold text-slate-900">Customer list</h2>
              <span className="px-3 py-1 rounded-full text-sm font-semibold bg-slate-100 text-slate-700">
                {totalCustomers}
              </span>
            </div>

            <div className="flex items-center gap-3">
              <div className="relative flex-1 sm:flex-initial min-w-[200px]">
                <input
                  type="text"
                  placeholder="Ex: Search by name, email, or phone"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSearch()}
                  className="pl-10 pr-4 py-2.5 w-full text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-slate-400 focus:border-slate-400"
                />
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              </div>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="px-4 py-2.5 text-sm font-medium rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 flex items-center gap-2 transition-all">
                    <Download className="w-4 h-4" />
                    <span className="text-black font-bold">Export</span>
                    <ChevronDown className="w-3 h-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56 bg-white border border-slate-200 rounded-lg shadow-lg z-50">
                  <DropdownMenuLabel>Export Format</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => handleExport("csv")} className="cursor-pointer">
                    <FileDown className="w-4 h-4 mr-2" />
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
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px]">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Sl</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Name</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Contact Information</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Address</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Total Order</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Total Order Amount</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Joining Date</th>
                  <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">Active/Inactive</th>
                  <th className="px-6 py-4 text-center text-[10px] font-bold text-slate-700 uppercase tracking-wider">Actions</th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={9} className="px-6 py-8 text-center">
                      <div className="text-sm text-slate-500">Loading customers...</div>
                    </td>
                  </tr>
                ) : customers.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-6 py-8 text-center">
                      <div className={`text-sm ${loadError ? "font-medium text-red-600" : "text-slate-500"}`}>{loadError || "No customers found"}</div>
                    </td>
                  </tr>
                ) : (
                  customers.map((customer, index) => (
                    <tr key={customer.id || customer._id || customer.sl} className="hover:bg-slate-50 transition-colors">
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm font-medium text-slate-700">
                          {(page - 1) * pageSize + index + 1}
                        </span>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-3">
                          <div 
                            className="w-10 h-10 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center shrink-0 overflow-hidden cursor-pointer hover:opacity-80 transition-all border border-slate-100"
                            onClick={() => handleViewDetails(customer._id || customer.id || customer.sl)}
                          >
                            {customer.profileImage ? (
                              <img
                                src={customer.profileImage}
                                alt={customer.name}
                                className="w-full h-full object-cover"
                                onError={(e) => {
                                  e.currentTarget.style.display = "none"
                                }}
                              />
                            ) : (
                              <span className="text-xs font-semibold">{getInitials(customer.name)}</span>
                            )}
                          </div>
                          <span 
                            className="text-sm font-medium text-slate-900 cursor-pointer hover:text-blue-600 transition-colors"
                            onClick={() => handleViewDetails(customer._id || customer.id || customer.sl)}
                          >
                            {customer.name}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <div className="flex flex-col">
                          <span className="text-sm text-slate-700">{customer.email}</span>
                          <span className="text-xs text-slate-500">{customer.phone}</span>
                        </div>
                      </td>
                      <td className="px-6 py-4 max-w-[220px]">
                        {customer.address ? (
                          <button
                            type="button"
                            onClick={() => handleViewDetails(customer._id || customer.id || customer.sl)}
                            className="text-left"
                            title={customer.address.fullAddress}
                          >
                            <span className="block text-xs font-semibold text-slate-700">{customer.address.label}</span>
                            <span className="block text-xs text-slate-500 line-clamp-2">{customer.address.fullAddress}</span>
                            <span className="text-[11px] font-semibold text-blue-600">View full</span>
                          </button>
                        ) : (
                          <span className="text-xs text-slate-400">No address saved</span>
                        )}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700">{customer.totalOrder || 0}</span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm font-medium text-slate-900">Rs. {(customer.totalOrderAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className="text-sm text-slate-700">{formatDateTime(customer.joiningDate)}</span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <button
                          onClick={() => handleToggleStatus(customer.id || customer.sl)}
                          className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 ${customer.status ? "bg-blue-600" : "bg-slate-300"
                            }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${customer.status ? "translate-x-6" : "translate-x-1"
                              }`}
                          />
                        </button>
                        {!customer.status && customer.banReason ? (
                          <span
                            className="mt-1 block max-w-[180px] truncate text-[11px] text-red-600"
                            title={customer.banReason}
                          >
                            Banned: {customer.banReason}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-center">
                        <button
                          onClick={() => handleViewDetails(customer._id || customer.id || customer.sl)}
                          className="p-1.5 rounded text-blue-600 hover:bg-blue-50 transition-colors"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {!loading && totalCustomers > pageSize && !filters.chooseFirst ? (
            <div className="mt-6 flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-slate-200 pt-4">
              <p className="text-sm text-slate-600">
                Page {page} of {totalPages}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-slate-200 text-sm disabled:opacity-50 hover:bg-slate-50"
                >
                  <ChevronLeft className="w-4 h-4" />
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-slate-200 text-sm disabled:opacity-50 hover:bg-slate-50"
                >
                  Next
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* User Details Modal */}
      <Dialog open={showUserDetails} onOpenChange={setShowUserDetails}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto mx-auto p-0 gap-0">
          <DialogHeader className="px-6 pt-6 pb-4 border-b border-slate-200">
            <DialogTitle className="pr-12 text-xl font-bold text-slate-900">User Details</DialogTitle>
          </DialogHeader>

          {loadingDetails ? (
            <div className="px-6 py-8 text-center">
              <div className="text-sm text-slate-500">Loading user details...</div>
            </div>
          ) : userDetails ? (
            <div className="space-y-4 px-6 py-5">
              {/* Profile Section */}
              <div className="bg-slate-50 rounded-xl p-4 sm:p-5">
                <div className="flex flex-col sm:flex-row sm:items-start gap-4">
                  <div className="w-16 h-16 rounded-full bg-slate-200 flex items-center justify-center flex-shrink-0">
                    {userDetails.profileImage ? (
                      <img src={userDetails.profileImage} alt={userDetails.name} className="w-full h-full rounded-full object-cover" />
                    ) : (
                      <User className="w-8 h-8 text-slate-400" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-2">
                      <h3 className="text-lg font-bold text-slate-900">{userDetails.name}</h3>
                      {userDetails.isActive ? (
                        <span className="px-2 py-1 rounded-full text-xs font-semibold bg-green-100 text-green-700 flex items-center gap-1">
                          <CheckCircle className="w-3 h-3" />
                          Active
                        </span>
                      ) : (
                        <span className="px-2 py-1 rounded-full text-xs font-semibold bg-red-100 text-red-700 flex items-center gap-1">
                          <XCircle className="w-3 h-3" />
                          Inactive
                        </span>
                      )}
                    </div>
                    {!userDetails.isActive && userDetails.banReason ? (
                      <div className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                        <span className="font-semibold">Ban reason:</span> {userDetails.banReason}
                        {userDetails.bannedAt ? (
                          <span className="block text-xs text-red-500">Since {formatDateTime(userDetails.bannedAt)}</span>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                      <div className="flex items-center gap-2 text-sm text-slate-600 min-w-0">
                        <Mail className="w-4 h-4" />
                        <span className="truncate">{userDetails.email}</span>
                      </div>
                      <div className="flex items-center gap-2 text-sm text-slate-600 min-w-0">
                        <Phone className="w-4 h-4" />
                        <span>{userDetails.phone}</span>
                        {userDetails.phoneVerified && (
                          <CheckCircle className="w-3 h-3 text-green-600" />
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-sm text-slate-600">
                        <CalendarIcon className="w-4 h-4" />
                        <span>Joined: {formatDateTime(userDetails.joiningDate)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Statistics Section */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="bg-blue-50 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <Package className="w-4 h-4 text-blue-600" />
                    <span className="text-xs font-semibold text-slate-700">Total Orders</span>
                  </div>
                  <p className="text-xl font-bold text-blue-600">{userDetails.totalOrders || 0}</p>
                </div>
                <div className="bg-amber-50 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <IndianRupee className="w-4 h-4 text-amber-600" />
                    <span className="text-xs font-semibold text-slate-700">Wallet Balance</span>
                  </div>
                  <p className="text-xl font-bold text-amber-600">
                    Rs. {(userDetails.walletBalance || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                </div>
                <div className="bg-green-50 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <IndianRupee className="w-4 h-4 text-green-600" />
                    <span className="text-xs font-semibold text-slate-700">Total Spent</span>
                  </div>
                  <p className="text-xl font-bold text-green-600">
                    Rs. {(userDetails.totalOrderAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                </div>
                <div className="bg-purple-50 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <CalendarIcon className="w-4 h-4 text-purple-600" />
                    <span className="text-xs font-semibold text-slate-700">Member Since</span>
                  </div>
                  <p className="text-base font-bold text-purple-600">{formatDateTime(userDetails.joiningDate)}</p>
                </div>
              </div>

              {/* Addresses Section */}
              {userDetails.addresses && userDetails.addresses.length > 0 && (
                <div>
                  <h4 className="text-base font-bold text-slate-900 mb-2 flex items-center gap-2">
                    <MapPin className="w-4 h-4" />
                    Addresses
                  </h4>
                  <div className="space-y-2">
                    {userDetails.addresses.map((address, index) => (
                      <div key={index} className="bg-slate-50 rounded-lg p-3 border border-slate-200">
                        <div className="flex items-center justify-between mb-2">
                          <span className="text-sm font-semibold text-slate-700">{address.label || 'Address'}</span>
                          {address.isDefault && (
                            <span className="px-2 py-1 rounded-full text-xs font-semibold bg-blue-100 text-blue-700">
                              Default
                            </span>
                          )}
                        </div>
                        <p className="text-sm text-slate-600">
                          {address.street}
                          {address.additionalDetails && `, ${address.additionalDetails}`}
                          {address.city && `, ${address.city}`}
                          {address.state && `, ${address.state}`}
                          {address.zipCode && ` - ${address.zipCode}`}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Order history */}
              {userDetails.orders && userDetails.orders.length > 0 && (
                <div>
                  <h4 className="text-base font-bold text-slate-900 mb-2 flex items-center gap-2">
                    <Package className="w-4 h-4" />
                    Order History
                    <span className="text-xs font-medium text-slate-500">
                      ({userDetails.totalOrdersPlaced ?? userDetails.orders.length} placed
                      {userDetails.totalOrdersPlaced > userDetails.orders.length ? `, latest ${userDetails.orders.length} shown` : ""})
                    </span>
                  </h4>
                  <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                    {userDetails.orders.map((order, index) => (
                      <a
                        key={order.id || index}
                        href={`/admin/food/orders/all?orderId=${encodeURIComponent(order.id)}&search=${encodeURIComponent(order.orderId)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Open order details in a new tab"
                        className="bg-slate-50 rounded-lg p-3 border border-slate-200 flex items-center justify-between hover:bg-blue-50 hover:border-blue-300 transition-colors"
                      >
                        <div>
                          <p className="text-sm font-semibold text-slate-900">{order.orderId}</p>
                          <p className="text-xs text-slate-600">{order.restaurantName}</p>
                          {order.createdAt && (
                            <p className="text-[11px] text-slate-400">
                              {formatDateTime(order.createdAt)}
                              {order.paymentMethod ? ` · ${String(order.paymentMethod).toUpperCase()}` : ""}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          <p className="text-sm font-semibold text-slate-900">Rs. {(order.total || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                          <p className="text-xs text-slate-600 capitalize">{order.status}</p>
                        </div>
                      </a>
                    ))}
                  </div>
                </div>
              )}

              {/* Additional Info */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {userDetails.gender && (
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-xs font-semibold text-slate-700 mb-1">Gender</p>
                    <p className="text-sm text-slate-600 capitalize">{userDetails.gender}</p>
                  </div>
                )}
                {userDetails.dateOfBirth && (
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-xs font-semibold text-slate-700 mb-1">Date of Birth</p>
                    <p className="text-sm text-slate-600">
                      {new Date(userDetails.dateOfBirth).toLocaleDateString('en-GB', {
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric'
                      })}
                    </p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="py-8 text-center">
              <div className="text-sm text-slate-500">No user details available</div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Deactivate (ban) with a reason */}
      <Dialog open={Boolean(banTarget)} onOpenChange={(open) => { if (!open && !banSaving) setBanTarget(null) }}>
        <DialogContent className="max-w-md bg-white p-6">
          <DialogHeader>
            <DialogTitle>Deactivate {banTarget?.name || "customer"}?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-slate-600">
            They are signed out and cannot log in. The app shows them this reason and the support number.
          </p>
          <label className="mt-2 block text-sm font-semibold text-slate-700" htmlFor="customer-ban-reason">
            Reason <span className="text-red-500">*</span>
          </label>
          <textarea
            id="customer-ban-reason"
            rows={3}
            maxLength={BAN_REASON_MAX}
            value={banReason}
            onChange={(e) => setBanReason(e.target.value)}
            placeholder="e.g. Repeated fake orders"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <p className="text-right text-xs text-slate-400">{banReason.length}/{BAN_REASON_MAX}</p>
          <DialogFooter>
            <button
              type="button"
              onClick={() => setBanTarget(null)}
              disabled={banSaving}
              className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleConfirmBan}
              disabled={banSaving || !banReason.trim()}
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {banSaving ? "Deactivating..." : "Deactivate"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

