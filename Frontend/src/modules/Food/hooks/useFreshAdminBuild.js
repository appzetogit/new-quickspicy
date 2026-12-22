import { useEffect, useRef } from "react"
import { useLocation } from "react-router-dom"

const CHECK_EVERY_MS = 5 * 60 * 1000
const RELOADED_AT = "admin_fresh_build_at"
const ENTRY = /\/assets\/index-[\w-]+\.js/

/** The build this tab is running, or null under the dev server. */
const runningEntry = () =>
  Array.from(document.scripts).map((s) => s.src.match(ENTRY)?.[0]).find(Boolean) || null

/**
 * An admin tab left open keeps running the version it was opened with, so a fix
 * looked as if it had not been deployed. This notices a newer build and loads
 * it when the admin next moves to another page: never in the middle of a form.
 */
export function useFreshAdminBuild() {
  const { pathname } = useLocation()
  const stale = useRef(false)
  const openedOn = useRef(pathname)

  useEffect(() => {
    const mine = runningEntry()
    if (!mine) return undefined
    let last = 0
    const check = async () => {
      if (stale.current || document.hidden || Date.now() - last < 60 * 1000) return
      last = Date.now()
      try {
        const res = await fetch("/index.html", { cache: "no-store" })
        const latest = res.ok ? (await res.text()).match(ENTRY)?.[0] : null
        if (latest && latest !== mine) stale.current = true
      } catch {
        // Offline: ask again later.
      }
    }
    check()
    const timer = setInterval(check, CHECK_EVERY_MS)
    document.addEventListener("visibilitychange", check)
    window.addEventListener("focus", check)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("focus", check)
    }
  }, [])

  useEffect(() => {
    if (pathname === openedOn.current) return
    openedOn.current = pathname
    if (!stale.current) return
    // At most once in ten minutes, so a half-finished deploy can't loop.
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) || 0) < 10 * 60 * 1000) return
      sessionStorage.setItem(RELOADED_AT, String(Date.now()))
    } catch {
      return
    }
    window.location.reload()
  }, [pathname])
}
