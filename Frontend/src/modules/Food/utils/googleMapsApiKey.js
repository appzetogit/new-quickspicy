/**
 * Google Maps API key, set in admin → 3rd Party → Google Maps (no rebuild
 * needed), with the key this build was made with as the fallback.
 *
 * Some maps need the key synchronously, at their first render, so the last key
 * the server gave is remembered in localStorage and used straight away; the
 * server is asked again in the background on every page load. The key stays
 * the same for a whole page visit (Google's loader refuses a second, different
 * key), so a key changed in the panel applies from the next page load.
 */
import { API_BASE_URL } from "@/services/api/config"

const STORE = "qs_google_maps_key"

function sanitizeApiKey(value) {
  if (!value) return ""
  return String(value).trim().replace(/^['"]|['"]$/g, "")
}

const buildKey = sanitizeApiKey(import.meta.env.VITE_GOOGLE_MAPS_API_KEY)

function readStored() {
  try {
    return sanitizeApiKey(window.localStorage.getItem(STORE))
  } catch {
    return ""
  }
}

// The key for this page visit.
let currentKey = readStored() || buildKey
let pending = null

/** Ask the server for the panel's key; remembers it for the next page load. */
export function refreshGoogleMapsApiKey() {
  if (pending) return pending
  pending = fetch(`${API_BASE_URL}/food/maps/config`, { credentials: "omit" })
    .then((res) => (res.ok ? res.json() : null))
    .then((json) => {
      if (!json) return currentKey
      const fresh = sanitizeApiKey(json?.data?.googleMapsApiKey)
      try {
        if (fresh) window.localStorage.setItem(STORE, fresh)
        else window.localStorage.removeItem(STORE)
      } catch {
        // Private mode: fine, the key is still used for this visit below.
      }
      // Only adopted now if no map could have loaded yet (no key at all).
      if (!currentKey) currentKey = fresh || buildKey
      return currentKey
    })
    .catch(() => currentKey)
  return pending
}

/** The key for this page visit, right now ("" only on a first visit with no build key). */
export function getGoogleMapsApiKeySync() {
  return currentKey
}

/** The key for this page visit; waits for the server only when there is none yet. */
export async function getGoogleMapsApiKey() {
  if (currentKey) {
    refreshGoogleMapsApiKey()
    return currentKey
  }
  return refreshGoogleMapsApiKey()
}

/** After the key is saved in the admin panel: fetch it again on next use. */
export function clearGoogleMapsApiKeyCache() {
  pending = null
}
