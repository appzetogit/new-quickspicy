import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Suspense, lazy, useEffect, useState } from 'react'
import { AppShellSkeleton } from '@food/components/ui/loading-skeletons'
import LandingPage from './LandingPage'
import { isFeatureEnabled, loadCorePublicAppConfig } from '@food/services/publicAppConfig'

const NATIVE_LAST_ROUTE_KEY = 'native_last_route'

// Lazy load the Food service module (Quick-spicy app)
const FoodApp = lazy(() => import('../modules/Food/routes'))
const AuthApp = lazy(() => import('../modules/auth/routes'))
import ProtectedRoute from '@food/components/ProtectedRoute'
import AdminPageLoader from '@food/components/admin/AdminPageLoader'

const PageLoader = () => <AppShellSkeleton />

/**
 * FoodAppWrapper — Quick-spicy App. को /food prefix के साथ render करता है.
 * 
 * Quick-spicy की App.jsx में routes /restaurant, /usermain, /admin, /delivery
 * जैसे hain (bina /food prefix ke). Yahan hum useLocation se /food ke baad wala
 * path nikalne ke baad FoodApp render karte hain. FoodApp internally BrowserRouter
 * nahi use karta (sirf Routes use karta hai), isliye ye directly kaam karta hai.
 */
const FoodAppWrapper = () => {
  return (
    <Suspense fallback={<PageLoader />}>
      <FoodApp />
    </Suspense>
  )
}

const RedirectToFood = () => {
  const location = useLocation();
  // We safely replace the exact current pathname with a /food prefixed pathname
  // This effectively catches programmatic navigation to absolute paths like '/restaurant/login'
  // and turns them into '/food/restaurant/login'
  return <Navigate to={`/food${location.pathname}${location.search}`} replace />;
};

// Short and older addresses of the public policy pages. They landed on the home
// page, a login or a blank page, and app stores open whatever link they are given.
const POLICY_PAGES = {
  privacy: 'privacy', 'privacy-policy': 'privacy',
  terms: 'terms', 'terms-and-conditions': 'terms',
  refund: 'refund', 'refund-policy': 'refund',
  shipping: 'shipping', 'shipping-policy': 'shipping',
  cancellation: 'cancellation', 'cancellation-policy': 'cancellation',
  about: 'about', support: 'help-content', 'help-content': 'help-content',
}
const POLICY_REDIRECTS = [
  ...Object.entries(POLICY_PAGES).flatMap(([name, page]) =>
    [`/${name}`, `/profile/${name}`, `/food/profile/${name}`, `/food/user/${name}`].map((from) => [from, `/food/user/profile/${page}`])),
  ['/food/restaurant/privacy-policy', '/food/restaurant/privacy'],
  ['/food/delivery/privacy', '/food/delivery/profile/privacy'],
  ['/food/delivery/privacy-policy', '/food/delivery/profile/privacy'],
  ['/food/delivery/help-content', '/food/delivery/help/content'],
]

const RootEntryRoute = () => {
  const [loading, setLoading] = useState(true)
  const [showLandingAtRoot, setShowLandingAtRoot] = useState(true)

  useEffect(() => {
    const loadFeatureSettings = async () => {
      try {
        await loadCorePublicAppConfig()
        setShowLandingAtRoot(
          isFeatureEnabled("root_landing_and_unregistered_control", true),
        )
      } catch (_error) {
        // fallback to landing page when API is unavailable
      } finally {
        setLoading(false)
      }
    }
    loadFeatureSettings()
  }, [])

  if (loading) return <PageLoader />
  if (!showLandingAtRoot) return <Navigate to="/food/user" replace />
  return <LandingPage />
}


const AdminRouter = lazy(() => import('../modules/Food/components/admin/AdminRouter'))

const AppRoutes = () => {
  const location = useLocation()

  useEffect(() => {
    if (typeof window === 'undefined') return

    const protocol = String(window.location?.protocol || '').toLowerCase()
    const userAgent = String(window.navigator?.userAgent || '').toLowerCase()
    const isNativeLikeShell =
      Boolean(window.flutter_inappwebview) ||
      Boolean(window.ReactNativeWebView) ||
      protocol === 'file:' ||
      userAgent.includes(' wv') ||
      userAgent.includes('; wv')

    if (!isNativeLikeShell) return

    const route = `${location.pathname || ''}${location.search || ''}`
    if (route.startsWith('/food/') || route.startsWith('/admin')) {
      localStorage.setItem(NATIVE_LAST_ROUTE_KEY, route)
    }
  }, [location.pathname, location.search])

  return (
    <Routes>
      {/* Root → Master Landing Page */}
      <Route path="/" element={<RootEntryRoute />} />

      {/* Auth Module */}


      {POLICY_REDIRECTS.map(([from, to]) => (
        <Route key={from} path={from} element={<Navigate to={to} replace />} />
      ))}

      {/* Food Module */}
      <Route path="/food/*" element={<FoodAppWrapper />} />

      {/* NEW Delivery V2 (Parallel testing) */}
      {/* Global Admin Portal - wrap lazy router in Suspense to avoid blank/crash on direct admin URLs */}
      <Route
        path="/admin/*"
        element={
          <Suspense fallback={<AdminPageLoader fullScreen />}>
            <AdminRouter />
          </Suspense>
        }
      />
      
      {/* Dynamic intercept redirects for bare paths (accessed programmatically) */}
      <Route path="/user/*" element={<RedirectToFood />} />
      <Route path="/restaurant/*" element={<RedirectToFood />} />
      <Route path="/delivery/*" element={<RedirectToFood />} />
      <Route path="/usermain/*" element={<RedirectToFood />} />
      <Route path="/profile/*" element={<RedirectToFood />} />
      <Route path="/cart/*" element={<Navigate to="/food/user/cart" replace />} />
      <Route path="/orders/*" element={<RedirectToFood />} />

      {/* Fallback 404 */}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

export default AppRoutes
