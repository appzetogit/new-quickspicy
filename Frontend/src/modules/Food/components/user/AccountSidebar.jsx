import { NavLink } from "react-router-dom"
import {
  AlertTriangle, Bell, Bookmark, HelpCircle, Info, LogOut, MapPin, Package, RotateCcw, Share2, Tag, User, Wallet,
} from "lucide-react"
import { useProfile } from "@food/context/ProfileContext"
import { useCompanyName } from "@food/hooks/useCompanyName"

/** Desktop menu beside every account page, with the same entries the Profile page has. */
export default function AccountSidebar() {
  const { userProfile } = useProfile()
  const companyName = useCompanyName()
  const name = String(userProfile?.name || "").trim()
  const contact = userProfile?.phone || userProfile?.mobile || userProfile?.email || ""

  const groups = [
    [
      ["Your orders", "/food/user/orders", Package],
      ["Order again", "/food/user/reorder", RotateCcw],
      ["Your collections", "/food/user/profile/favorites", Bookmark],
      ["Saved addresses", "/food/user/cart/address-selector", MapPin],
    ],
    [
      [`${companyName} Money`, "/food/user/wallet", Wallet],
      ["Your coupons", "/food/user/profile/coupons", Tag],
      ["Refer & Earn", "/food/user/profile/refer-earn", Share2],
    ],
    [
      ["Your profile", "/food/user/profile/edit", User],
      ["Notifications", "/food/user/notifications", Bell],
      ["Help & Support", "/food/user/profile/support", HelpCircle],
      ["Report a safety emergency", "/food/user/profile/report-safety-emergency", AlertTriangle],
      ["About", "/food/user/profile/about", Info],
      ["Log out", "/food/user/profile/logout", LogOut],
    ],
  ]

  return (
    <aside className="hidden self-start desk:sticky desk:top-[100px] desk:block">
      <div className="overflow-hidden rounded-2xl border border-black/5 bg-white shadow-sm dark:border-white/10 dark:bg-[#1a1a1a]">
        <NavLink
          to="/food/user/profile"
          end
          className="flex items-center gap-3 border-b border-black/5 p-4 transition-colors hover:bg-brand-50/60 dark:border-white/10 dark:hover:bg-white/5"
        >
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-500 text-base font-semibold text-white">
            {name ? name.charAt(0).toUpperCase() : <User className="h-5 w-5" />}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-gray-900 dark:text-white">{name || "Profile"}</span>
            {contact && <span className="block truncate text-xs text-gray-500 dark:text-gray-400">{contact}</span>}
          </span>
        </NavLink>
        <nav aria-label="Account" className="divide-y divide-black/5 dark:divide-white/10">
          {groups.map((links, index) => (
            <ul key={index} className="p-2">
              {links.map(([label, to, Icon]) => (
                <li key={to}>
                  <NavLink
                    to={to}
                    className={({ isActive }) =>
                      `flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition-colors ${
                        isActive
                          ? "bg-brand-50 font-semibold text-brand-500 dark:bg-brand-500/15"
                          : "font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-white/5 dark:hover:text-white"
                      }`
                    }
                  >
                    <Icon className="h-[18px] w-[18px] shrink-0" />
                    <span className="truncate">{label}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          ))}
        </nav>
      </div>
    </aside>
  )
}
