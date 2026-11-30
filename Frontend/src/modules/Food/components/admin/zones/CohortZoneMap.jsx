import { useEffect, useRef, useState } from "react"
import { Loader } from "@googlemaps/js-api-loader"
import { getGoogleMapsApiKey } from "@food/utils/googleMapsApiKey"
import { zoneColor } from "@food/utils/zoneColors"

/**
 * A city's zones on a map, for picking a cohort's zones by clicking them.
 * Small zones are drawn above the zone they are inside, so a click on one
 * picks the small zone.
 *
 * zones: [{ id, name, color, coordinates, selectable, reason, cohort }]
 * selected: Set of zone ids. onToggle(zone) is called for a selectable zone.
 * Picked zones are filled strongly with a thick border; zones another cohort
 * holds (or switched off) are grey and cannot be clicked.
 */
const toPath = (coords) =>
  (Array.isArray(coords) ? coords : [])
    .map((p) => {
      const lat = Number(p?.latitude ?? p?.lat)
      const lng = Number(p?.longitude ?? p?.lng)
      return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
    })
    .filter(Boolean)

async function loadGoogle() {
  if (window.google?.maps) return window.google
  const apiKey = await getGoogleMapsApiKey()
  for (let i = 0; i < 30 && !window.google?.maps; i += 1) {
    await new Promise((r) => setTimeout(r, 100))
  }
  if (window.google?.maps) return window.google
  if (!apiKey) throw new Error("No Google Maps key")
  return new Loader({ apiKey, version: "weekly", libraries: ["places", "drawing", "geometry"] }).load()
}

export default function CohortZoneMap({ zones = [], selected, onToggle, height = 360 }) {
  const boxRef = useRef(null)
  const mapRef = useRef(null)
  const shapesRef = useRef([])
  const toggleRef = useRef(onToggle)
  const fittedRef = useRef("")
  const [error, setError] = useState("")
  const [ready, setReady] = useState(false)

  toggleRef.current = onToggle

  useEffect(() => {
    let alive = true
    loadGoogle()
      .then((google) => {
        if (!alive || !boxRef.current) return
        mapRef.current = new google.maps.Map(boxRef.current, {
          center: { lat: 15.75, lng: 79.27 },
          zoom: 11,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: true,
          clickableIcons: false,
        })
        setReady(true)
      })
      .catch(() => alive && setError("The map could not be loaded. Pick the zones from the list instead."))
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    const google = window.google
    if (!ready || !map || !google?.maps) return
    shapesRef.current.forEach((s) => s.setMap(null))
    shapesRef.current = []
    const bounds = new google.maps.LatLngBounds()
    let any = false

    zones.forEach((zone, index) => {
      const path = toPath(zone.coordinates)
      if (path.length < 3) return
      const picked = selected?.has(zone.id)
      const usable = zone.selectable || picked
      const color = usable ? zoneColor(zone, index) : "#94A3B8"
      const polygon = new google.maps.Polygon({
        paths: path,
        strokeColor: picked ? "#E64100" : color,
        strokeOpacity: 0.9,
        strokeWeight: picked ? 4 : 1.5,
        fillColor: picked ? "#E64100" : color,
        fillOpacity: picked ? 0.45 : usable ? 0.18 : 0.12,
        clickable: true,
        zIndex: (zone.parentZoneId ? 10 : 0) + (picked ? 3 : usable ? 2 : 1),
      })
      polygon.setMap(map)
      const tip = new google.maps.InfoWindow()
      polygon.addListener("click", (e) => {
        if (usable) {
          toggleRef.current?.(zone)
          return
        }
        tip.setContent(
          `<div style="padding:4px 6px;font-size:13px"><b>${String(zone.name).replace(/</g, "&lt;")}</b><br/>${String(zone.reason || "Not available").replace(/</g, "&lt;")}</div>`,
        )
        tip.setPosition(e.latLng)
        tip.open(map)
      })
      shapesRef.current.push(polygon)
      path.forEach((p) => bounds.extend(p))
      any = true
    })

    // Fit once per set of zones, not on every click.
    const key = zones.map((z) => z.id).join(",")
    if (any && fittedRef.current !== key) {
      map.fitBounds(bounds, 32)
      fittedRef.current = key
    }
  }, [ready, zones, selected])

  if (error) {
    return <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{error}</div>
  }
  return (
    <div className="relative overflow-hidden rounded-lg border border-slate-200" style={{ height }}>
      <div ref={boxRef} className="absolute inset-0" />
      {!ready && (
        <div className="absolute inset-0 flex items-center justify-center bg-slate-50 text-sm text-slate-500">Loading map…</div>
      )}
    </div>
  )
}
