/**
 * Area and perimeter of a zone, worked out on the globe from its points
 * ([{ latitude, longitude }]), so no Google Maps library is needed.
 */
const EARTH_KM = 6371.0088
const KM_PER_MILE = 1.609344
const rad = (deg) => (deg * Math.PI) / 180

/** null with fewer than 3 usable points. The last point joins the first. */
export function zoneMeasure(coordinates) {
  const points = (Array.isArray(coordinates) ? coordinates : [])
    .map((p) => [parseFloat(p?.latitude ?? p?.lat), parseFloat(p?.longitude ?? p?.lng)])
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng))
  if (points.length < 3) return null

  let perimeterKm = 0
  let sum = 0
  points.forEach(([lat1, lng1], i) => {
    const [lat2, lng2] = points[(i + 1) % points.length]
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2
    perimeterKm += 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)))
    sum += rad(lng2 - lng1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)))
  })
  return { areaKm2: Math.abs((sum * EARTH_KM * EARTH_KM) / 2), perimeterKm }
}

/** { area: "1.22 km²", perimeter: "4.73 km" } in the zone's unit; null as above. */
export function zoneMeasureText(coordinates, unit) {
  const m = zoneMeasure(coordinates)
  if (!m) return null
  const miles = unit === "miles"
  const show = (n) => (n > 0 && n < 0.01 ? "< 0.01" : n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
  return {
    area: `${show(miles ? m.areaKm2 / KM_PER_MILE ** 2 : m.areaKm2)} ${miles ? "mi²" : "km²"}`,
    perimeter: `${show(miles ? m.perimeterKm / KM_PER_MILE : m.perimeterKm)} ${miles ? "mi" : "km"}`,
  }
}
