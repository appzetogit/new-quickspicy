import { Link } from "react-router-dom"
import { Minus, Plus, ShoppingCart } from "lucide-react"
import { useCart } from "@food/context/CartContext"
import FoodTypeIcon from "@food/components/shared/FoodTypeIcon"

const stepButton =
  "flex h-7 w-7 items-center justify-center rounded-full text-brand-500 transition-colors hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-white/10"

/** Desktop: this restaurant's cart, beside its menu. Phones use the bar at the bottom instead. */
export default function RestaurantCartPanel({ restaurantId, disabled = false }) {
  const { getRestaurantCart, updateQuantity } = useCart()
  const entry = restaurantId ? getRestaurantCart(restaurantId) : null
  const items = entry?.items || []

  return (
    <aside
      aria-label="Cart"
      className="sticky top-[100px] hidden max-h-[calc(100vh-124px)] flex-col self-start overflow-hidden rounded-2xl border border-black/5 bg-white shadow-sm desk:flex dark:border-white/10 dark:bg-[#141414]"
    >
      <div className="flex items-center justify-between border-b border-black/5 px-5 py-4 dark:border-white/10">
        <h2 className="text-base font-semibold text-gray-900 dark:text-white">Cart</h2>
        {items.length > 0 && (
          <span className="text-sm text-gray-500 dark:text-gray-400">
            {entry.itemCount} {entry.itemCount === 1 ? "item" : "items"}
          </span>
        )}
      </div>

      {items.length === 0 ? (
        <div className="flex flex-col items-center px-6 py-12 text-center">
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-brand-50 text-brand-500 dark:bg-brand-500/15">
            <ShoppingCart className="h-6 w-6" />
          </span>
          <p className="mt-4 text-sm font-semibold text-gray-900 dark:text-white">Your cart is empty</p>
        </div>
      ) : (
        <>
          <ul className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4" data-lenis-prevent>
            {items.map((item) => (
              <li key={item.id} className="flex items-start gap-2.5">
                <FoodTypeIcon type={item.foodType} isVeg={item.isVeg} size={14} className="mt-1 shrink-0 rounded-sm border-2" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium leading-snug text-gray-800 dark:text-gray-200">{item.name}</p>
                  {item.variantName && <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{item.variantName}</p>}
                  <div className="mt-2 flex items-center justify-between">
                    <span className="flex items-center rounded-full border border-gray-200 dark:border-white/15">
                      <button
                        type="button"
                        className={stepButton}
                        onClick={() => updateQuantity(item.id, item.quantity - 1)}
                        aria-label={`Remove one ${item.name}`}
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="min-w-5 text-center text-sm font-semibold tabular-nums text-gray-900 dark:text-white">
                        {item.quantity}
                      </span>
                      <button
                        type="button"
                        className={stepButton}
                        disabled={disabled}
                        onClick={() => updateQuantity(item.id, item.quantity + 1)}
                        aria-label={`Add one ${item.name}`}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </span>
                    <span className="text-sm font-semibold tabular-nums text-gray-900 dark:text-white">
                      ₹{Math.round((Number(item.price) || 0) * (item.quantity || 0))}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <div className="border-t border-black/5 p-5 dark:border-white/10">
            <div className="flex items-center justify-between text-sm font-semibold text-gray-900 dark:text-white">
              <span>Item Total</span>
              <span className="tabular-nums">₹{Math.round(entry.subtotal || 0)}</span>
            </div>
            <Link
              to="/food/user/cart"
              className="mt-4 flex h-12 items-center justify-center gap-2 rounded-xl bg-brand-500 text-sm font-semibold text-white transition-colors hover:bg-brand-600"
            >
              View Cart
              <ShoppingCart className="h-4 w-4" />
            </Link>
          </div>
        </>
      )}
    </aside>
  )
}
