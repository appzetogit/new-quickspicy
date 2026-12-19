import { Link } from "react-router-dom"
import { useCompanyName } from "@food/hooks/useCompanyName"
import brandLogo from "@food/assets/quickspicy-logo.png"

const COLUMNS = [
  {
    title: "Order",
    links: [
      ["Delivery", "/food/user"],
      ["Switch 99", "/food/user/under-250"],
      ["Dining", "/food/user/dining"],
      ["Offers", "/food/user/offers"],
    ],
  },
  {
    title: "Your account",
    links: [
      ["Your orders", "/food/user/orders"],
      ["Wallet", "/food/user/wallet"],
      ["Your collections", "/food/user/profile/favorites"],
      ["Help & Support", "/food/user/profile/help-content"],
    ],
  },
  {
    title: "Policies",
    links: [
      ["Terms of Service", "/food/user/profile/terms"],
      ["Privacy Policy", "/food/user/profile/privacy"],
      ["Refund Policy", "/food/user/profile/refund"],
      ["Shipping Policy", "/food/user/profile/shipping"],
      ["Cancellation Policy", "/food/user/profile/cancellation"],
    ],
  },
]

export default function DesktopFooter() {
  const companyName = useCompanyName()
  return (
    <footer className="mt-16 hidden border-t border-black/5 bg-white desk:block dark:border-white/10 dark:bg-[#141414]">
      <div className="qs-container grid grid-cols-[1.6fr_1fr_1fr_1fr] gap-10 py-12">
        <div>
          <img src={brandLogo} alt={companyName} className="h-16 w-auto object-contain" />
          <p className="mt-4 max-w-xs text-sm leading-relaxed text-gray-500 dark:text-gray-400">
            Order from your favourite local restaurants. Live tracking, cash or online payment.
          </p>
        </div>
        {COLUMNS.map(({ title, links }) => (
          <nav key={title} aria-label={title}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">{title}</h2>
            <ul className="mt-4 space-y-2.5">
              {links.map(([label, to]) => (
                <li key={to}>
                  <Link to={to} className="text-sm text-gray-500 transition-colors hover:text-brand-500 dark:text-gray-400">
                    {label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="border-t border-black/5 dark:border-white/10">
        <p className="qs-container py-5 text-xs text-gray-500 dark:text-gray-400">
          © {new Date().getFullYear()} {companyName}. All rights reserved.
        </p>
      </div>
    </footer>
  )
}
