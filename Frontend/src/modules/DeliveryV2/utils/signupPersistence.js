/**
 * Keeps an in-progress rider registration alive across a WebView restart.
 *
 * QA #211: on Android, opening the camera from the KYC step can make the OS
 * destroy the app's activity. Flutter then recreates the WebView at the app's
 * start URL (/delivery), which hit ProtectedRoute and landed on the login page:
 * the registration lived only in sessionStorage and the photos only in memory,
 * so all of it was gone.
 *
 * The step and the typed details are mirrored to localStorage, the chosen
 * photos to IndexedDB, and ProtectedRoute / the login page send an
 * unauthenticated rider back to the step they were on. Everything expires after
 * RESUME_TTL_MS and is cleared on a successful registration or login.
 */

const RESUME_KEY = "deliverySignupResume"
const RESUME_TTL_MS = 6 * 60 * 60 * 1000

export const SIGNUP_DETAILS_PATH = "/food/delivery/signup/details"
export const SIGNUP_DOCUMENTS_PATH = "/food/delivery/signup/documents"
const ALLOWED_RESUME_PATHS = new Set([SIGNUP_DETAILS_PATH, SIGNUP_DOCUMENTS_PATH])

const FILES_DB = "deliveryOnboardingFiles"
const FILES_STORE = "files"

const safeParse = (raw) => {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

/** The saved progress, or null when there is none or it has expired. */
export function readSignupProgress() {
  if (typeof window === "undefined") return null
  let saved = null
  try {
    saved = safeParse(localStorage.getItem(RESUME_KEY))
  } catch {
    return null
  }
  if (!saved || typeof saved !== "object") return null
  if (!saved.savedAt || Date.now() - Number(saved.savedAt) > RESUME_TTL_MS) {
    try {
      localStorage.removeItem(RESUME_KEY)
    } catch {
      // ignore
    }
    return null
  }
  return saved
}

/** Record where the rider is in registration, and what they have typed so far. */
export function persistSignupProgress({ path, details } = {}) {
  if (typeof window === "undefined") return
  const previous = readSignupProgress() || {}
  let needsRegistration = previous.needsRegistration
  try {
    if (sessionStorage.getItem("deliveryNeedsRegistration") === "true") needsRegistration = true
  } catch {
    // ignore
  }
  const next = {
    path: ALLOWED_RESUME_PATHS.has(path) ? path : previous.path || SIGNUP_DETAILS_PATH,
    details: details && typeof details === "object" ? details : previous.details || null,
    needsRegistration: Boolean(needsRegistration),
    savedAt: Date.now(),
  }
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: registration still works, it just will not resume.
  }
}

/**
 * Put the saved details and the registration flag back into sessionStorage
 * when a restart wiped it. Returns the saved progress (or null).
 */
export function restoreSignupSession() {
  const saved = readSignupProgress()
  if (!saved) return null
  try {
    if (saved.details && !sessionStorage.getItem("deliverySignupDetails")) {
      sessionStorage.setItem("deliverySignupDetails", JSON.stringify(saved.details))
    }
    if (saved.needsRegistration && !sessionStorage.getItem("deliveryNeedsRegistration")) {
      sessionStorage.setItem("deliveryNeedsRegistration", "true")
    }
  } catch {
    // ignore
  }
  return saved
}

/** Where an unauthenticated rider should be sent to carry on registering, if anywhere. */
export function getSignupResumePath() {
  const saved = readSignupProgress()
  if (!saved || !ALLOWED_RESUME_PATHS.has(saved.path)) return null
  return saved.path
}

/** Forget the progress marker and the saved photos. */
export function clearSignupProgress() {
  try {
    localStorage.removeItem(RESUME_KEY)
  } catch {
    // ignore
  }
  void clearSignupFiles()
}

// ─── Photos (IndexedDB keeps File/Blob objects as they are) ──────────────────

const openFilesDb = () =>
  new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null)
      return
    }
    try {
      const request = indexedDB.open(FILES_DB, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(FILES_STORE)) db.createObjectStore(FILES_STORE)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })

const withStore = async (mode, work) => {
  const db = await openFilesDb()
  if (!db) return null
  try {
    return await new Promise((resolve) => {
      let result = null
      const tx = db.transaction(FILES_STORE, mode)
      const store = tx.objectStore(FILES_STORE)
      Promise.resolve(work(store, (value) => { result = value })).catch(() => {})
      tx.oncomplete = () => resolve(result)
      tx.onerror = () => resolve(null)
      tx.onabort = () => resolve(null)
    })
  } catch {
    return null
  } finally {
    // Closed after every use so the cleanup's deleteDatabase is never blocked.
    db.close()
  }
}

export async function saveSignupFile(docType, file) {
  if (!docType || !(file instanceof Blob)) return
  await withStore("readwrite", (store) => {
    store.put(
      { blob: file, name: file.name || `${docType}.jpg`, type: file.type || "image/jpeg", savedAt: Date.now() },
      docType,
    )
  })
}

export async function deleteSignupFile(docType) {
  if (!docType) return
  await withStore("readwrite", (store) => {
    store.delete(docType)
  })
}

/** { docType: File } for every saved photo (empty when progress has expired). */
export async function loadSignupFiles() {
  if (!readSignupProgress()) return {}
  const entries = await withStore("readonly", (store, setResult) => {
    const out = {}
    const request = store.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        setResult(out)
        return
      }
      out[cursor.key] = cursor.value
      cursor.continue()
    }
  })
  const files = {}
  for (const [docType, value] of Object.entries(entries || {})) {
    const blob = value?.blob
    if (!(blob instanceof Blob)) continue
    files[docType] =
      blob instanceof File
        ? blob
        : new File([blob], value.name || `${docType}.jpg`, { type: value.type || blob.type || "image/jpeg" })
  }
  return files
}

export async function clearSignupFiles() {
  await withStore("readwrite", (store) => {
    store.clear()
  })
}
