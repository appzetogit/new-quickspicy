import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from 'sonner'
import App from './app/App.jsx'
import { isModuleAuthenticated } from './modules/Food/utils/auth.js'
import './shared/styles/global.css'
import { setupSmoothScroll } from './shared/utils/smoothScroll.js'

const NATIVE_LAST_ROUTE_KEY = 'native_last_route'

// ─── Stale-deploy recovery ────────────────────────────────────────────────────
//
// The admin router lazy-loads 116 route chunks, and every build gives them new
// hashed filenames. A deploy replaces the directory, so a tab that was already
// open asks for a chunk that no longer exists: the dynamic import rejects,
// nothing catches it, and React unmounts the whole tree. The user sees the page
// go blank on the next click, with no clue that the cause was a deploy.
//
// Reloading picks up the current index.html and its current chunks. The
// sessionStorage flag is the important half -- without it, a chunk that fails
// for any OTHER reason (offline, a genuine 500) reloads into the same failure
// forever. One attempt per session, then let the error surface.
const RELOAD_FLAG = 'chunk_reload_at'
const RELOAD_COOLDOWN_MS = 15000

window.addEventListener('vite:preloadError', (event) => {
  // Time-based, not once-per-session. A single flag meant the SECOND stale
  // chunk in a session was never retried -- it fell through to an uncaught
  // error and a white page. A cooldown still refuses to loop on a chunk that
  // is failing for some reason reloading cannot fix.
  const last = Number(sessionStorage.getItem(RELOAD_FLAG) || 0)
  if (Date.now() - last < RELOAD_COOLDOWN_MS) return   // let the boundary show it
  event.preventDefault()
  sessionStorage.setItem(RELOAD_FLAG, String(Date.now()))
  window.location.reload()
})

// ─── Quick-spicy Food Module Initialization ───────────────────────────────────

// Load food module business settings (favicon, title) — non-critical
import('./modules/Food/utils/businessSettings.js')
  .then(({ loadBusinessSettings }) => loadBusinessSettings())
  .catch(() => { /* Silently fail — settings load when admin authenticates */ })

// Apply saved theme
const savedTheme = localStorage.getItem('appTheme') || 'light'
if (savedTheme === 'dark') {
  document.documentElement.classList.add('dark')
} else {
  document.documentElement.classList.remove('dark')
}

function isNativeLikeShell() {
  if (typeof window === 'undefined') return false

  const protocol = String(window.location?.protocol || '').toLowerCase()
  const userAgent = String(window.navigator?.userAgent || '').toLowerCase()
  const referrer = String(document.referrer || '').toLowerCase()

  return (
    Boolean(window.flutter_inappwebview) ||
    Boolean(window.ReactNativeWebView) ||
    userAgent.includes('flutter') ||
    userAgent.includes('inappwebview') ||
    userAgent.includes('crosswalk') ||
    referrer.startsWith('android-app://') ||
    protocol === 'file:' ||
    userAgent.includes(' wv') ||
    userAgent.includes('; wv')
  )
}

function resolveNativeInitialRoute() {
  if (typeof window === 'undefined') return '/food/user'

  const rawPathname = String(window.location?.pathname || '')
  const pathname = rawPathname.replace(/\/index\.html$/i, '') || '/'
  const storedRoute = String(localStorage.getItem(NATIVE_LAST_ROUTE_KEY) || '').trim()

  if (pathname.startsWith('/food/')) return pathname
  if (pathname.startsWith('/restaurant')) return `/food${pathname}`
  if (pathname.startsWith('/delivery')) return `/food${pathname}`
  if (pathname.startsWith('/user')) return `/food${pathname}`
  if (pathname.startsWith('/admin')) return pathname
  if (storedRoute.startsWith('/food/') || storedRoute.startsWith('/admin')) {
    return storedRoute
  }

  if (isModuleAuthenticated('restaurant')) return '/food/restaurant'
  if (isModuleAuthenticated('delivery')) return '/food/delivery'
  if (isModuleAuthenticated('admin')) return '/admin'
  if (isModuleAuthenticated('user')) return '/food/user'

  return '/food/user'
}

function bootstrapNativeHashRoute() {
  if (!isNativeLikeShell() || typeof window === 'undefined') return

  const currentHash = String(window.location?.hash || '')
  if (currentHash.startsWith('#/')) return

  const targetPath = resolveNativeInitialRoute()
  const search = String(window.location?.search || '')
  window.history.replaceState(null, '', `#${targetPath}${search}`)
}

bootstrapNativeHashRoute()
const isEmbeddedShell = isNativeLikeShell()
if (isEmbeddedShell) {
  document.documentElement.setAttribute('data-embedded-shell', 'true')
}
const cleanupSmoothScroll = setupSmoothScroll({ disabled: isEmbeddedShell })
window.addEventListener('beforeunload', cleanupSmoothScroll)

// ─── Suppress known non-critical errors ──────────────────────────────────────

const originalError = console.error
console.error = (...args) => {
  const errorStr = args.join(' ')

  if (typeof args[0] === 'string' && (
    args[0].includes('chrome-extension://') ||
    args[0].includes('_$initialUrl') ||
    args[0].includes('_$onReInit') ||
    args[0].includes('_$bindListeners')
  )) return

  if (
    errorStr.includes('Timeout expired') ||
    errorStr.includes('GeolocationPositionError') ||
    errorStr.includes('Geolocation error') ||
    errorStr.includes('User denied Geolocation') ||
    errorStr.includes('permission denied')
  ) return

  const hasNetworkError = args.some(arg =>
    arg && typeof arg === 'object' &&
    (arg.name === 'AxiosError') &&
    (arg.code === 'ERR_NETWORK' || arg.message === 'Network Error')
  )
  if (hasNetworkError) return

  if (
    errorStr.includes('🌐 Network Error') ||
    errorStr.includes('Network Error - Backend server may not be running') ||
    (errorStr.includes('ERR_NETWORK') && errorStr.includes('AxiosError'))
  ) return

  if (
    errorStr.includes('Restaurant Socket connection error') ||
    errorStr.includes('xhr poll error') ||
    (errorStr.includes('WebSocket connection to') && errorStr.includes('socket.io') && errorStr.includes('failed'))
  ) return

  originalError.apply(console, args)
}

window.addEventListener('unhandledrejection', (event) => {
  const error = event.reason || event
  const errorMsg = error?.message || String(error) || ''
  const errorName = error?.name || ''
  if (
    errorMsg.includes('Timeout expired') ||
    errorMsg.includes('User denied Geolocation') ||
    errorMsg.includes('permission denied') ||
    errorName === 'GeolocationPositionError'
  ) {
    event.preventDefault()
    return
  }
})

// ─────────────────────────────────────────────────────────────────────────────

import { AppProviders } from './app/providers.jsx'
import AppErrorBoundary from './shared/components/AppErrorBoundary.jsx'
import { installFormValidationFeedback } from './shared/utils/formValidationFeedback.js'
import MarketingScripts from './modules/Food/components/MarketingScripts.jsx'
import { getGoogleMapsApiKeySync, refreshGoogleMapsApiKey } from './modules/Food/utils/googleMapsApiKey.js'

// One listener for the whole app: forms that rely on `required` get a styled,
// visible message instead of the browser's easily-missed native bubble.
installFormValidationFeedback()

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element not found')

// Google Maps key from admin → 3rd Party (see googleMapsApiKey.js).
const mapsKeyReady = getGoogleMapsApiKeySync()
  ? (refreshGoogleMapsApiKey(), Promise.resolve())
  : Promise.race([refreshGoogleMapsApiKey(), new Promise((r) => setTimeout(r, 2000))])

mapsKeyReady.finally(() => createRoot(rootElement).render(
  <AppErrorBoundary>
    <AppProviders>
      <App />
      {/* Analytics / ad pixels from admin → Marketing Tools; public pages only. */}
      <MarketingScripts />
    </AppProviders>
  </AppErrorBoundary>
))
