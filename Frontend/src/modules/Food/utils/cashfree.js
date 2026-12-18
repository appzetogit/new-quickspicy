/**
 * Cashfree checkout on the website, used when the backend answers with
 * paymentGateway "cashfree" (admin → 3rd Party). Opens Cashfree's own popup
 * (JS SDK v3). Its answer is only a hint: callers always ask our backend,
 * which asks Cashfree, whether the money arrived.
 */

let sdkPromise = null

const loadCashfreeSdk = () => {
  if (typeof window !== "undefined" && window.Cashfree) return Promise.resolve(window.Cashfree)
  if (sdkPromise) return sdkPromise
  sdkPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script")
    script.src = "https://sdk.cashfree.com/js/v3/cashfree.js"
    script.async = true
    const timeout = setTimeout(() => reject(new Error("Cashfree could not be loaded")), 15000)
    script.onload = () => {
      clearTimeout(timeout)
      window.Cashfree ? resolve(window.Cashfree) : reject(new Error("Cashfree could not be loaded"))
    }
    script.onerror = () => {
      clearTimeout(timeout)
      sdkPromise = null
      reject(new Error("Cashfree could not be loaded"))
    }
    document.body.appendChild(script)
  })
  return sdkPromise
}

/**
 * Opens the payment popup for a backend `cashfree` payload
 * ({ paymentSessionId, environment }). Resolves "completed", "cancelled" or
 * "failed" (with a message); never throws.
 */
export async function openCashfreeCheckout(cashfree) {
  if (!cashfree?.paymentSessionId) return { result: "failed", message: "Online payment is not available right now." }
  try {
    const Cashfree = await loadCashfreeSdk()
    const cf = Cashfree({ mode: cashfree.environment === "production" ? "production" : "sandbox" })
    const r = await cf.checkout({ paymentSessionId: cashfree.paymentSessionId, redirectTarget: "_modal" })
    if (r?.error) {
      const message = r.error.message || "Payment failed"
      return { result: /cancel|closed|dropped/i.test(message) ? "cancelled" : "failed", message }
    }
    return { result: "completed" }
  } catch (e) {
    return { result: "failed", message: e?.message || "Payment failed" }
  }
}
