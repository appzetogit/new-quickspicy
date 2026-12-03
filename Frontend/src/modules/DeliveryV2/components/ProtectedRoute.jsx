import { useEffect, useState } from "react"
import { Navigate, useLocation } from "react-router-dom"
import { ensureValidAccessToken, isModuleAuthenticated } from "@food/utils/auth"
import { getSignupResumePath } from "../utils/signupPersistence"

export default function ProtectedRoute({ children }) {
  const location = useLocation()
  const [status, setStatus] = useState(() =>
    isModuleAuthenticated("delivery") ? "checking" : "deny"
  )

  useEffect(() => {
    let cancelled = false

    const hydrateSession = async () => {
      if (!isModuleAuthenticated("delivery")) {
        if (!cancelled) setStatus("deny")
        return
      }

      if (!cancelled) setStatus("checking")
      const token = await ensureValidAccessToken("delivery")
      if (cancelled) return
      setStatus(token ? "ok" : "deny")
    }

    hydrateSession()

    return () => {
      cancelled = true
    }
  }, [location.pathname])

  if (status === "checking") {
    return <div className="min-h-screen bg-slate-50" />
  }

  if (status === "deny") {
    // QA #211: a WebView restart (e.g. Android killing the app while the camera
    // is open during KYC) reopens the app at its start URL. A rider who was
    // registering goes back to their registration step, not to the login page.
    const resumePath = getSignupResumePath()
    if (resumePath) {
      return <Navigate to={resumePath} replace />
    }
    return <Navigate to="/food/delivery/login" state={{ from: location.pathname }} replace />
  }

  return children
}
