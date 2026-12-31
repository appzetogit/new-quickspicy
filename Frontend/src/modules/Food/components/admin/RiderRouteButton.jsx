import { useEffect, useRef, useState } from "react"
import { Loader } from "@googlemaps/js-api-loader"
import { Loader2, Route, X } from "lucide-react"
import { adminAPI } from "@food/api"
import { getGoogleMapsApiKey } from "@food/utils/googleMapsApiKey"

const TO_RESTAURANT = "#f97316"
const TO_CUSTOMER = "#2563eb"
const km = (v) => `${Number(v || 0).toFixed(2)} km`

/** Opens the road a rider really took with an order, on a map. */
export default function RiderRouteButton({ orderId, orderNumber }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline">
        <Route className="h-3.5 w-3.5" /> View route
      </button>
      {open && <RouteDialog orderId={orderId} orderNumber={orderNumber} onClose={() => setOpen(false)} />}
    </>
  )
}

function RouteDialog({ orderId, orderNumber, onClose }) {
  const mapBox = useRef(null)
  const [route, setRoute] = useState(null)
  const [error, setError] = useState("")
  const [mapError, setMapError] = useState("")

  useEffect(() => {
    let active = true
    adminAPI
      .getDeliveryOrderRoute(orderId)
      .then((res) => active && setRoute(res.data.data))
      .catch((e) => active && setError(e?.response?.data?.message || "Could not load the route"))
    const onKey = (e) => e.key === "Escape" && onClose()
    window.addEventListener("keydown", onKey)
    return () => {
      active = false
      window.removeEventListener("keydown", onKey)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  useEffect(() => {
    if (!route) return undefined
    let active = true
    ;(async () => {
      try {
        const google = window.google?.maps
          ? window.google
          : await new Loader({ apiKey: await getGoogleMapsApiKey(), version: "weekly", libraries: ["places"] }).load()
        if (!active || !mapBox.current) return
        const map = new google.maps.Map(mapBox.current, { zoom: 14, center: route.points[0], streetViewControl: false, clickableIcons: false })
        const bounds = new google.maps.LatLngBounds()
        // The leg to the restaurant and the leg to the customer meet at the pickup.
        const pickedUp = route.pickedUpAt ? new Date(route.pickedUpAt).getTime() : Infinity
        const split = route.points.filter((p) => new Date(p.at).getTime() <= pickedUp).length
        const line = (path, strokeColor) => path.length > 1 && new google.maps.Polyline({ map, path, strokeColor, strokeWeight: 5, strokeOpacity: 0.85 })
        line(route.points.slice(0, split), TO_RESTAURANT)
        line(route.points.slice(Math.max(split - 1, 0)), TO_CUSTOMER)
        route.points.forEach((p) => bounds.extend(p))
        for (const [position, text, title, fillColor] of [
          [route.points[0], "S", "Accepted here", "#334155"],
          [route.restaurant, "R", route.restaurantName, TO_RESTAURANT],
          [route.customer, "C", "Customer", "#16a34a"],
        ]) {
          if (!position) continue
          bounds.extend(position)
          new google.maps.Marker({
            map, position, title,
            label: { text, color: "#fff", fontWeight: "700", fontSize: "11px" },
            icon: { path: google.maps.SymbolPath.CIRCLE, scale: 10, fillColor, fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
          })
        }
        map.fitBounds(bounds, 48)
      } catch {
        if (active) setMapError("The map could not be loaded. The distances above are still correct.")
      }
    })()
    return () => {
      active = false
    }
  }, [route])

  const d = route?.distance
  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label={`Route of order ${orderNumber}`} onClick={onClose}>
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-white" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 p-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Route of order {orderNumber}</h2>
            {route && (
              <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600">
                <b className="text-slate-900">Travelled {km(route.travelledKm)}</b>
                {d && <span><Dot color={TO_RESTAURANT} /> To restaurant {km(d.toRestaurantKm)}</span>}
                {d && <span><Dot color={TO_CUSTOMER} /> To customer {km(d.toCustomerKm)}</span>}
              </p>
            )}
            {d?.gapKm > 0 && (
              <p className="mt-1 text-xs text-amber-700">
                For {km(d.gapKm)} of this the phone sent no location, so it is counted as a straight line.
              </p>
            )}
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="relative h-[60vh] min-h-[260px] bg-slate-100">
          <div ref={mapBox} className="h-full w-full" />
          {(error || mapError || !route) && (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-slate-600">
              {error || mapError || <Loader2 className="h-6 w-6 animate-spin text-slate-400" />}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const Dot = ({ color }) => <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full" style={{ background: color }} />
