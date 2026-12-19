/**
 * The old store apps are only a window onto www.quickspicy.in. Once that address
 * serves this website, they show it too, so this is where their users can be
 * told to update. Switched on by the admin: App & Web Settings → Old app.
 */

/** The store page of each app; a Download URL saved by the admin wins. */
export const STORE_LINKS = {
  userAppAndroid: 'https://play.google.com/store/apps/details?id=com.quickspicy.user',
  userAppIOS: 'https://apps.apple.com/in/app/quick-spicy/id6761614047',
  restaurantAppAndroid: 'https://play.google.com/store/apps/details?id=com.quickspicy.restaurant',
  restaurantAppIOS: 'https://apps.apple.com/in/app/quick-spicy-restaurant/id6761644956',
  deliverymanAppAndroid: 'https://play.google.com/store/apps/details?id=com.quickspicy.delivery',
  deliverymanAppIOS: 'https://apps.apple.com/in/app/quick-spicy-delivery/id6761616626',
}

export const OLD_APPS = {
  user: { group: 'userApp', name: 'Quick Spicy' },
  restaurant: { group: 'restaurantApp', name: 'Quick Spicy Restaurant' },
  delivery: { group: 'deliverymanApp', name: 'Quick Spicy Delivery' },
}

/** Which app opened this address: they start at /, /restaurant/ and /delivery/. */
export const appFromAddress = (pathname = '', hash = '') => {
  const route = String(hash).startsWith('#/') ? String(hash).slice(1) : String(pathname)
  const first = route.replace(/^\/food(?=\/|$)/, '').split(/[/?]/)[1]
  return first === 'restaurant' || first === 'delivery' ? first : 'user'
}

export const isAppleDevice = (userAgent = '') => /iPhone|iPad|iPod/i.test(userAgent)

/** { name, store, url } for the update button. */
export const updateTarget = (settings, app, apple) => {
  const { group, name } = OLD_APPS[app] || OLD_APPS.user
  const key = `${group}${apple ? 'IOS' : 'Android'}`
  const saved = String(settings?.[key]?.downloadUrl || '').trim()
  return {
    name,
    store: apple ? 'App Store' : 'Play Store',
    url: /^https:\/\//i.test(saved) ? saved : STORE_LINKS[key],
  }
}

export const isUpdateRequired = (settings) => settings?.oldAppUpdate?.enabled === true

// Only the Flutter bridge marks the old apps. A link opened inside WhatsApp or
// Instagram also runs in a web view, and those visitors must not be blocked.
export const isOldApp = () => Boolean(window.flutter_inappwebview)

/** Calls `found` once if this is the old app; some phones add the bridge late. */
export const onOldApp = (found) => {
  if (isOldApp()) {
    found()
    return () => {}
  }
  const ready = () => found()
  window.addEventListener('flutterInAppWebViewPlatformReady', ready, { once: true })
  return () => window.removeEventListener('flutterInAppWebViewPlatformReady', ready)
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Opens the store from inside the old app. None of the ways reports failure, so
 * each is judged by whether the app lost the foreground (same order as the old
 * website's openExternalUrl, which is proven on riders' phones).
 */
export const openStore = async (url, { bridgeMs = 1500, graceMs = 1000 } = {}) => {
  let left = false
  const markLeft = () => { left = true }
  const markHidden = () => { if (document.visibilityState === 'hidden') left = true }
  window.addEventListener('blur', markLeft)
  window.addEventListener('pagehide', markLeft)
  document.addEventListener('visibilitychange', markHidden)
  try {
    if (typeof window.flutter_inappwebview?.callHandler === 'function') {
      const opened = await Promise.race([
        Promise.resolve(window.flutter_inappwebview.callHandler('openExternalUrl', { url })).catch(() => null),
        wait(bridgeMs),
      ])
      if (opened === true || opened?.success === true || left) return
    }
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    await wait(graceMs)
    if (!left) window.location.href = url
  } finally {
    window.removeEventListener('blur', markLeft)
    window.removeEventListener('pagehide', markLeft)
    document.removeEventListener('visibilitychange', markHidden)
  }
}
