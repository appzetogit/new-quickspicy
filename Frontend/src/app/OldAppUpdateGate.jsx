import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { getPublicPlatformSetting } from '@food/utils/publicPlatformSettings'
import {
  OLD_APPS, appFromAddress, isAppleDevice, isUpdateRequired, onOldApp, openStore, updateTarget,
} from './oldAppUpdate'

// Read at start-up: opening the site later rewrites the address.
const startedAs = typeof window === 'undefined'
  ? 'user'
  : appFromAddress(window.location.pathname, window.location.hash)

/** ?update-preview=user|restaurant|delivery shows the screen in any browser. */
const previewApp = () => {
  const app = new URLSearchParams(window.location.search).get('update-preview')
  return Object.hasOwn(OLD_APPS, app ?? '') ? app : null
}

function UpdateScreen({ name, store, url }) {
  const [opening, setOpening] = useState(false)
  const open = async () => {
    setOpening(true)
    try {
      await openStore(url)
    } finally {
      setOpening(false)
    }
  }
  return (
    <main className="min-h-dvh flex flex-col items-center justify-center gap-6 bg-white px-6 py-10 text-center">
      <img src="/brand/logo-full.svg" alt="Quick Spicy" className="w-40" />
      <div className="max-w-sm space-y-2">
        <h1 className="text-2xl font-bold text-slate-900">Update the app to continue</h1>
        <p className="text-base text-slate-600">
          This version of {name} no longer works. Get the new one from the {store}, then log in with the same phone number.
        </p>
      </div>
      <button
        type="button"
        onClick={open}
        disabled={opening}
        className="flex min-h-12 w-full max-w-sm items-center justify-center gap-2 rounded-xl bg-[#E64100] px-6 text-base font-semibold text-white disabled:opacity-70"
      >
        {opening && <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />}
        Update now
      </button>
      <p className="max-w-sm text-sm text-slate-500">
        If nothing opens, search for “{name}” in the {store} and tap Update.
      </p>
    </main>
  )
}

/**
 * Replaces the website with the update screen inside the old store apps, once
 * the admin switches it on. Everyone else never waits for anything: the site
 * shows at once, and stays if the settings cannot be read.
 */
export default function OldAppUpdateGate({ children }) {
  const [target, setTarget] = useState(() => {
    const app = previewApp()
    return app ? updateTarget({}, app, isAppleDevice(navigator.userAgent)) : null
  })

  useEffect(() => {
    let cancelled = false
    const stop = onOldApp(async () => {
      const settings = await getPublicPlatformSetting('app_web')
      if (cancelled || !isUpdateRequired(settings)) return
      setTarget(updateTarget(settings, startedAs, isAppleDevice(navigator.userAgent)))
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [])

  return target ? <UpdateScreen {...target} /> : children
}
