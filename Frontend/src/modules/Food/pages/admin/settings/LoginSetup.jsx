import { useEffect, useRef, useState } from "react"
import { Monitor, Check, Copy, Edit, ExternalLink, Settings, ArrowUpDown, Columns, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@food/components/ui/dialog"
import { usePlatformSetting } from "@food/hooks/usePlatformSetting"

const DEFAULTS = {
  // Only an explicit false switches it off, here and on the server.
  customerOtpRequired: true,
  panelUrls: [
    { id: 1, panelName: "Admin Panel", loginUrl: "", status: "active" },
    { id: 2, panelName: "Restaurant Panel", loginUrl: "", status: "active" },
    { id: 3, panelName: "Deliveryman Panel", loginUrl: "", status: "active" },
    { id: 4, panelName: "Customer Panel", loginUrl: "", status: "active" }
  ]
}

export default function LoginSetup() {
  const { value, setValue, update, save, loading, saving } = usePlatformSetting("login_setup", DEFAULTS)
  // Last value loaded from (or saved to) the server, for Reset.
  const loadedRef = useRef(DEFAULTS)
  useEffect(() => {
    if (!loading) loadedRef.current = value
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading])

  const otpRequired = value.customerOtpRequired !== false
  const panelUrls = Array.isArray(value.panelUrls) ? value.panelUrls : DEFAULTS.panelUrls

  const [activeTab, setActiveTab] = useState("customer-login")
  const [editingId, setEditingId] = useState(null)
  const [editUrl, setEditUrl] = useState("")
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const [visibleColumns, setVisibleColumns] = useState({
    si: true,
    panelName: true,
    loginUrl: true,
    status: true,
    actions: true,
  })

  const handleSubmit = async (e) => {
    e?.preventDefault?.()
    if (!otpRequired && loadedRef.current.customerOtpRequired !== false &&
      !window.confirm("Customers will log in without an OTP, so anyone can use any phone number. Continue?")) return
    const ok = await save()
    if (ok) {
      loadedRef.current = value
      setEditingId(null)
      setEditUrl("")
    }
  }

  const handleReset = () => {
    setValue(loadedRef.current)
    setEditingId(null)
    setEditUrl("")
  }

  const handleCopyUrl = (url) => {
    if (!url) return
    navigator.clipboard.writeText(url)
      .then(() => toast.success("URL copied to clipboard"))
      .catch(() => toast.error("Could not copy the URL"))
  }

  const handleEditUrl = (id, currentUrl) => {
    setEditingId(id)
    setEditUrl(currentUrl)
  }

  const handleSaveUrl = (id) => {
    update("panelUrls", panelUrls.map(panel =>
      panel.id === id ? { ...panel, loginUrl: editUrl.trim() } : panel
    ))
    setEditingId(null)
    setEditUrl("")
  }

  const handleCancelEdit = () => {
    setEditingId(null)
    setEditUrl("")
  }

  const toggleColumn = (columnKey) => {
    setVisibleColumns(prev => ({ ...prev, [columnKey]: !prev[columnKey] }))
  }

  const resetColumns = () => {
    setVisibleColumns({
      si: true,
      panelName: true,
      loginUrl: true,
      status: true,
      actions: true,
    })
  }

  const columnsConfig = {
    si: "Serial Number",
    panelName: "Panel Name",
    loginUrl: "Login Page URL",
    status: "Status",
    actions: "Actions",
  }

  return (
    <div className="p-4 lg:p-6 bg-slate-50 min-h-screen">
      <div className="max-w-4xl mx-auto">
        {/* Page Header */}
        <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-6 mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-gradient-to-br from-orange-400 to-orange-600 flex items-center justify-center">
              <Monitor className="w-5 h-5 text-white" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900">Login Setup</h1>
            {loading && <Loader2 className="w-5 h-5 text-slate-400 animate-spin" />}
          </div>
        </div>

        {/* Tabs */}
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-2 mb-6">
          <div className="flex gap-2">
            <button
              onClick={() => setActiveTab("customer-login")}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === "customer-login"
                  ? "bg-orange-500 text-white"
                  : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              Customer Login
            </button>
            <button
              onClick={() => setActiveTab("panel-login")}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === "panel-login"
                  ? "bg-orange-500 text-white"
                  : "text-slate-600 hover:bg-slate-100"
              }`}
            >
              Panel login page Url
            </button>
          </div>
        </div>

        {/* Customer Login Content */}
        {activeTab === "customer-login" && (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6">
            <div className="flex items-start justify-between gap-6">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Ask customers for an OTP</h2>
                <p className="text-sm text-slate-600 mt-1">
                  On: a code is sent by SMS and must be entered to log in. Off: customers log in with only their
                  phone number. Restaurants and riders always need an OTP.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={otpRequired}
                aria-label="Ask customers for an OTP"
                disabled={loading}
                onClick={() => update("customerOtpRequired", !otpRequired)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-orange-500 focus:ring-offset-2 ${
                  otpRequired ? "bg-orange-500" : "bg-slate-300"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    otpRequired ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>
            {!otpRequired && (
              <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                <p className="font-semibold">While this is off, nobody's phone number is checked.</p>
                <ul className="mt-2 list-disc pl-5 space-y-1">
                  <li>Customers can order, but cannot see their wallet, saved addresses or earlier orders.</li>
                  <li>They get no app notifications, and see only the orders placed in that login.</li>
                  <li>Fake orders are possible. Call the customer before sending cash orders.</li>
                  <li>Switching it back on logs these customers out, and they log in again with an OTP.</li>
                </ul>
              </div>
            )}
          </div>
        )}

        {/* Panel Login Content */}
        {activeTab === "panel-login" && (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6">
            <div className="mb-4 flex items-center justify-between">
              <p className="text-sm text-slate-600">
                Manage login page URLs for different panels. You can edit and copy the URLs as needed.
              </p>
              <button 
                onClick={() => setIsSettingsOpen(true)}
                className="p-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 transition-all"
              >
                <Settings className="w-5 h-5" />
              </button>
            </div>

            {/* Table */}
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    {visibleColumns.si && (
                      <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                        <div className="flex items-center gap-2">
                          <span>SI</span>
                          <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                        </div>
                      </th>
                    )}
                    {visibleColumns.panelName && (
                      <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                        <div className="flex items-center gap-2">
                          <span>Panel Name</span>
                          <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                        </div>
                      </th>
                    )}
                    {visibleColumns.loginUrl && (
                      <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                        <div className="flex items-center gap-2">
                          <span>Login Page URL</span>
                          <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                        </div>
                      </th>
                    )}
                    {visibleColumns.status && (
                      <th className="px-6 py-4 text-left text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                        <div className="flex items-center gap-2">
                          <span>Status</span>
                          <ArrowUpDown className="w-3 h-3 text-slate-400 cursor-pointer hover:text-slate-600" />
                        </div>
                      </th>
                    )}
                    {visibleColumns.actions && (
                      <th className="px-6 py-4 text-center text-[10px] font-bold text-slate-700 uppercase tracking-wider">Action</th>
                    )}
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-slate-100">
                  {panelUrls.length === 0 ? (
                    <tr>
                      <td colSpan={Object.values(visibleColumns).filter(v => v).length} className="px-6 py-8 text-center text-slate-500">
                        No panels found
                      </td>
                    </tr>
                  ) : (
                    panelUrls.map((panel, index) => (
                      <tr key={panel.id} className="hover:bg-slate-50 transition-colors">
                        {visibleColumns.si && (
                          <td className="px-6 py-4 whitespace-nowrap">
                            <span className="text-sm font-medium text-slate-700">{index + 1}</span>
                          </td>
                        )}
                        {visibleColumns.panelName && (
                          <td className="px-6 py-4 whitespace-nowrap">
                            <span className="text-sm font-medium text-slate-900">{panel.panelName}</span>
                          </td>
                        )}
                        {visibleColumns.loginUrl && (
                          <td className="px-6 py-4">
                            {editingId === panel.id ? (
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  value={editUrl}
                                  onChange={(e) => setEditUrl(e.target.value)}
                                  className="flex-1 px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
                                  placeholder="Enter login URL"
                                />
                                <button
                                  onClick={() => handleSaveUrl(panel.id)}
                                  className="px-3 py-2 text-sm bg-orange-500 text-white rounded-lg hover:bg-orange-600 transition-colors"
                                >
                                  Save
                                </button>
                                <button
                                  onClick={handleCancelEdit}
                                  className="px-3 py-2 text-sm bg-slate-200 text-slate-700 rounded-lg hover:bg-slate-300 transition-colors"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-2">
                                <span className="text-sm text-slate-600 break-all">{panel.loginUrl || "Not set"}</span>
                                {panel.loginUrl && (
                                  <a
                                    href={panel.loginUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-orange-500 hover:text-orange-600"
                                    title="Open in new tab"
                                  >
                                    <ExternalLink className="w-4 h-4" />
                                  </a>
                                )}
                              </div>
                            )}
                          </td>
                        )}
                        {visibleColumns.status && (
                          <td className="px-6 py-4 whitespace-nowrap">
                            <span className="px-3 py-1 text-xs font-medium bg-green-100 text-green-700 rounded-full">
                              {panel.status}
                            </span>
                          </td>
                        )}
                        {visibleColumns.actions && (
                          <td className="px-6 py-4 whitespace-nowrap text-center">
                            <div className="flex items-center justify-center gap-2">
                              {editingId !== panel.id && (
                                <>
                                  <button
                                    onClick={() => handleEditUrl(panel.id, panel.loginUrl)}
                                    className="p-1.5 rounded text-orange-500 hover:bg-orange-50 transition-colors"
                                    title="Edit URL"
                                  >
                                    <Edit className="w-4 h-4" />
                                  </button>
                                  <button
                                    onClick={() => handleCopyUrl(panel.loginUrl)}
                                    className="p-1.5 rounded text-slate-600 hover:bg-slate-100 transition-colors"
                                    title="Copy URL"
                                  >
                                    <Copy className="w-4 h-4" />
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex justify-end gap-3 mt-6">
          <button
            type="button"
            onClick={handleReset}
            disabled={loading || saving}
            className="px-6 py-2.5 bg-white border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 transition-colors font-medium disabled:opacity-60"
          >
            Reset
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={loading || saving}
            className="px-6 py-2.5 bg-orange-500 text-white rounded-lg hover:bg-orange-600 transition-colors font-medium disabled:opacity-60"
          >
            {saving ? "Saving..." : "Submit"}
          </button>
        </div>
      </div>

      {/* Settings Dialog */}
      {activeTab === "panel-login" && (
        <Dialog open={isSettingsOpen} onOpenChange={setIsSettingsOpen}>
          <DialogContent className="max-w-md bg-white p-0 opacity-0 data-[state=open]:opacity-100 data-[state=closed]:opacity-0 transition-opacity duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 data-[state=open]:scale-100 data-[state=closed]:scale-100">
            <DialogHeader className="px-6 pt-6 pb-4">
              <DialogTitle className="flex items-center gap-2">
                <Settings className="w-5 h-5" />
                Table Settings
              </DialogTitle>
            </DialogHeader>
            <div className="px-6 pb-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-700 mb-3 flex items-center gap-2">
                  <Columns className="w-4 h-4" />
                  Visible Columns
                </h3>
                <div className="space-y-2">
                  {Object.entries(columnsConfig).map(([key, label]) => (
                    <label
                      key={key}
                      className="flex items-center gap-3 p-2 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={visibleColumns[key]}
                        onChange={() => toggleColumn(key)}
                        className="w-4 h-4 text-orange-500 border-slate-300 rounded focus:ring-orange-500"
                      />
                      <span className="text-sm text-slate-700">{label}</span>
                      {visibleColumns[key] && (
                        <Check className="w-4 h-4 text-orange-500 ml-auto" />
                      )}
                    </label>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
                <button
                  onClick={resetColumns}
                  className="px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 transition-all"
                >
                  Reset
                </button>
                <button
                  onClick={() => setIsSettingsOpen(false)}
                  className="px-4 py-2 text-sm font-medium rounded-lg bg-orange-500 text-white hover:bg-orange-600 transition-all shadow-md"
                >
                  Apply
                </button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

