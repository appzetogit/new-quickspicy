import { useEffect, useState } from "react"
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom"
import { Bell, ChevronDown, MapPin, Search, ShoppingCart, User, X } from "lucide-react"
import { Switch } from "@food/components/ui/switch"
import { useDeliveryLocation } from "@food/context/DeliveryLocationContext"
import { useCart } from "@food/context/CartContext"
import { useProfile } from "@food/context/ProfileContext"
import { useLocationSelector } from "./UserLayout"
import { isModuleAuthenticated } from "@food/utils/auth"
import { getCachedSettings, loadBusinessSettings } from "@food/utils/businessSettings"
import { clearHomeScrollState } from "@food/utils/homeScrollRestore"
import brandLogo from "@food/assets/quickspicy-logo.png"

const SEARCH_PATH = "/food/user/search"

const NAV_ITEMS = [
  { to: "/food/user", label: "Delivery", end: true, onClick: () => clearHomeScrollState() },
  { to: "/food/user/under-250", label: "Switch 99" },
  { to: "/food/user/dining", label: "Dining" },
]

const iconLink =
  "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-700 transition-colors hover:bg-brand-50 hover:text-brand-500 dark:text-gray-200 dark:hover:bg-white/10"

function useBrand() {
  const [brand, setBrand] = useState(() => getCachedSettings() || null)
  useEffect(() => {
    const sync = () => setBrand(getCachedSettings() || null)
    if (!getCachedSettings()) loadBusinessSettings().then(sync).catch(() => {})
    window.addEventListener("businessSettingsUpdated", sync)
    return () => window.removeEventListener("businessSettingsUpdated", sync)
  }, [])
  return { logo: brand?.logo?.url || brandLogo, name: brand?.companyName || "Quick Spicy" }
}

/** The desktop header: one row, on every customer page except sign-in. */
export default function DesktopHeader() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { openLocationSelector } = useLocationSelector()
  const { effectiveLocation, loading: locationLoading } = useDeliveryLocation()
  const { carts = [], itemCount = 0, getCartCount } = useCart()
  const { vegMode, setVegMode, userProfile } = useProfile()
  const brand = useBrand()

  const [query, setQuery] = useState("")
  // A finished search should not linger in the box on the next page.
  useEffect(() => setQuery(""), [pathname])

  const signedIn = isModuleAuthenticated("user")
  const area = String(effectiveLocation?.area || "").trim()
  const city = String(effectiveLocation?.city || "").trim()
  const place = area || city || "Select"
  const region = area ? city : String(effectiveLocation?.state || "").trim()
  const cartCount = carts.length ? carts.reduce((sum, entry) => sum + (entry.itemCount || 0), 0) : getCartCount?.() ?? itemCount
  const firstName = String(userProfile?.name || "").trim().split(/\s+/)[0]

  const submitSearch = (event) => {
    event.preventDefault()
    const value = query.trim()
    if (value) navigate(`${SEARCH_PATH}?q=${encodeURIComponent(value)}`)
  }

  const toggleVeg = (next) => {
    // Home asks how to apply veg mode first, as the app does; it answers this
    // event. Anywhere else the switch applies at once.
    const request = new CustomEvent("qs:veg-mode-request", { detail: next, cancelable: true })
    if (window.dispatchEvent(request)) setVegMode(next)
  }

  return (
    <header className="sticky top-0 z-[55] hidden h-[76px] border-b border-black/5 bg-white/95 shadow-[0_1px_12px_rgba(31,26,23,0.05)] backdrop-blur desk:block dark:border-white/10 dark:bg-[#141414]/95">
      <div className="qs-container flex h-full items-center gap-5">
        <Link to="/food/user" onClick={() => clearHomeScrollState()} className="shrink-0 rounded-lg" aria-label={`${brand.name} home`}>
          <img
            src={brand.logo}
            alt={brand.name}
            className="h-14 w-auto object-contain"
            onError={(event) => {
              if (event.currentTarget.src !== brandLogo) event.currentTarget.src = brandLogo
            }}
          />
        </Link>

        <button
          type="button"
          onClick={openLocationSelector}
          className="flex max-w-[190px] shrink-0 items-center gap-2 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-brand-50 dark:hover:bg-white/10"
        >
          <MapPin className="h-5 w-5 shrink-0 text-brand-500" />
          <span className="min-w-0">
            <span className="flex items-center gap-1">
              <span className="truncate text-sm font-semibold text-gray-900 dark:text-white">
                {locationLoading && place === "Select" ? "Loading..." : place}
              </span>
              <ChevronDown className="h-4 w-4 shrink-0 text-gray-500" />
            </span>
            {region && <span className="block truncate text-xs text-gray-500 dark:text-gray-400">{region}</span>}
          </span>
        </button>

        <nav className="flex shrink-0 items-center gap-1" aria-label="Main">
          {NAV_ITEMS.map(({ to, label, end, onClick }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onClick={onClick}
              className={({ isActive }) =>
                `whitespace-nowrap rounded-full px-3.5 py-2 text-sm font-semibold transition-colors ${
                  isActive
                    ? "bg-brand-50 text-brand-500 dark:bg-brand-500/15"
                    : "text-gray-600 hover:text-brand-500 dark:text-gray-300"
                }`
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>

        {/* The search page has its own box, with voice and results as you type. */}
        {pathname === SEARCH_PATH && <div className="flex-1" />}
        <form
          onSubmit={submitSearch}
          role="search"
          className={`relative min-w-0 flex-1 ${pathname === SEARCH_PATH ? "hidden" : ""}`}
        >
          <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search for restaurants, food..."
            aria-label="Search for restaurants, food"
            className="h-11 w-full rounded-full border border-gray-200 bg-gray-50 pl-11 pr-10 text-sm text-gray-900 outline-none transition placeholder:text-gray-500 hover:border-gray-300 focus:border-brand-500 focus:bg-white focus:ring-4 focus:ring-brand-500/10 dark:border-white/10 dark:bg-white/5 dark:text-white dark:focus:bg-[#1a1a1a]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-gray-500 hover:bg-gray-200/70 dark:hover:bg-white/10"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </form>

        <label data-veg-toggle className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-semibold text-gray-600 dark:text-gray-300">
          Veg
          <Switch
            checked={vegMode}
            onCheckedChange={toggleVeg}
            aria-label="Veg mode"
            className="h-5 w-9 data-[state=checked]:bg-green-600 data-[state=unchecked]:bg-gray-300 dark:data-[state=unchecked]:bg-gray-600"
          />
        </label>

        <div className="flex shrink-0 items-center gap-1">
          {signedIn && (
            <Link to="/food/user/notifications" className={iconLink} title="Notifications" aria-label="Notifications">
              <Bell className="h-5 w-5" />
            </Link>
          )}
          <Link to="/food/user/cart" className={iconLink} title="Cart" aria-label={`Cart, ${cartCount} items`}>
            <ShoppingCart className="h-5 w-5" />
            {cartCount > 0 && (
              <span className="absolute right-0 top-0 flex h-5 min-w-5 items-center justify-center rounded-full bg-brand-500 px-1 text-[11px] font-bold text-white ring-2 ring-white dark:ring-[#141414]">
                {cartCount > 99 ? "99+" : cartCount}
              </span>
            )}
          </Link>
          {signedIn ? (
            <Link
              to="/food/user/profile"
              title="Profile"
              className="ml-1 flex h-11 max-w-[140px] items-center gap-2 rounded-full border border-gray-200 pl-1.5 pr-3.5 text-sm font-semibold text-gray-800 transition-colors hover:border-brand-500 hover:text-brand-500 dark:border-white/15 dark:text-gray-100"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-500 dark:bg-brand-500/15">
                <User className="h-4 w-4" />
              </span>
              <span className="truncate">{firstName || "Profile"}</span>
            </Link>
          ) : (
            <Link
              to="/food/user/auth/login"
              className="ml-1 flex h-11 items-center rounded-full bg-brand-500 px-5 text-sm font-semibold text-white transition-colors hover:bg-brand-600"
            >
              Login
            </Link>
          )}
        </div>
      </div>
    </header>
  )
}
