import useAutoCouponEngine from "@food/hooks/useAutoCouponEngine"
import AutoCouponCelebration from "@food/components/user/AutoCouponCelebration"
import OrderRewardPopup from "@food/components/user/OrderRewardPopup"

export default function AutoCouponController() {
  useAutoCouponEngine({ enabled: true })
  return (
    <>
      <AutoCouponCelebration />
      <OrderRewardPopup />
    </>
  )
}
