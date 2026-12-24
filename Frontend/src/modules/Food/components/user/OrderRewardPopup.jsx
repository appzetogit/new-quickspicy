import { useEffect, useState } from "react"
import { useLocation } from "react-router-dom"
import { Copy, Gift, X } from "lucide-react"
import { toast } from "sonner"
import { restaurantAPI } from "@food/api"
import { isModuleAuthenticated } from "@food/utils/auth"
import { resolveMediaUrl } from "@/shared/utils/mediaUrl"

/**
 * "Your Next Order Reward!": shown once when an offer unlocks after a
 * delivered order. The server remembers it was seen, on every device.
 */
export default function OrderRewardPopup() {
  const [reward, setReward] = useState(null)
  const { pathname } = useLocation()

  // Checked on each page change, so it appears without a reload; not over the cart.
  const quiet = /\/(cart|checkout|auth)/.test(pathname)
  useEffect(() => {
    if (quiet || !isModuleAuthenticated("user")) return undefined
    let stale = false
    restaurantAPI
      .getOrderRewards()
      .then((res) => {
        if (!stale) setReward(res?.data?.data?.popup || null)
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [pathname, quiet])

  if (!reward || quiet) return null

  const close = () => {
    restaurantAPI.markOrderRewardSeen(reward.id).catch(() => {})
    setReward(null)
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(reward.couponCode)
      toast.success("Coupon copied")
    } catch {
      toast.error("Failed to copy")
    }
  }

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={reward.title}>
      <div className="relative w-full max-w-sm overflow-hidden rounded-2xl bg-white text-center shadow-xl dark:bg-[#1a1a1a]">
        <button type="button" onClick={close} aria-label="Close" className="absolute right-3 top-3 z-10 rounded-full bg-white/90 p-1.5 text-gray-700 shadow">
          <X className="h-4 w-4" />
        </button>
        {reward.image ? (
          <img src={resolveMediaUrl(reward.image)} alt="" className="max-h-56 w-full object-cover" />
        ) : (
          <div className="flex h-28 items-center justify-center bg-[#E64100] text-white"><Gift className="h-12 w-12" /></div>
        )}
        <div className="space-y-3 p-5">
          <h2 className="text-lg font-bold text-gray-900 dark:text-white">{reward.title}</h2>
          <p className="text-2xl font-extrabold text-[#E64100]">Unlocked {reward.headline}</p>
          <p className="text-sm text-gray-600 dark:text-gray-300">{reward.message}</p>
          <button type="button" onClick={copy} className="mx-auto flex items-center gap-2 rounded-xl border-2 border-dashed border-[#E64100] px-4 py-2 font-mono text-base font-bold text-gray-900 dark:text-white">
            {reward.couponCode}
            <Copy className="h-4 w-4 text-[#E64100]" />
          </button>
          <p className="text-xs text-gray-500">
            {reward.expiresAt ? `Use this code before ${new Date(reward.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}` : "Use this code on your next order"}
          </p>
        </div>
      </div>
    </div>
  )
}
