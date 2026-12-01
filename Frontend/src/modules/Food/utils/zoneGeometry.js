/**
 * Small plane-geometry checks for zone drawing, on { latitude, longitude }
 * rings. Good enough at city scale to warn while drawing; the server's PostGIS
 * check is still the one that decides on save.
 */

const pt = (c) => [Number(c?.longitude ?? c?.lng), Number(c?.latitude ?? c?.lat)]
const ringOf = (coords) => (Array.isArray(coords) ? coords.map(pt).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) : [])

/** True when the point (lat, lng) is inside the ring (ray casting). */
export function pointInZone(lat, lng, coords) {
  const ring = ringOf(coords)
  if (ring.length < 3) return false
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

/** Proper crossing of segments ab and cd (touching at an end does not count). */
function segmentsCross(a, b, c, d) {
  const d1 = cross(c, d, a)
  const d2 = cross(c, d, b)
  const d3 = cross(a, b, c)
  const d4 = cross(a, b, d)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/**
 * How close to another zone's edge a corner may sit and still count as
 * outside it, in degrees (about 5 m) -- the same leeway the server gives, so
 * two zones drawn along the same road are not called overlapping.
 */
const EDGE_TOLERANCE = 0.00005

function distanceToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/** True when the point is within EDGE_TOLERANCE of the ring's boundary. */
function onEdge(p, ring) {
  for (let i = 0; i < ring.length; i += 1) {
    if (distanceToSegment(p, ring[i], ring[(i + 1) % ring.length]) <= EDGE_TOLERANCE) return true
  }
  return false
}

/** True when the point (lat, lng) is well inside the zone, not just on its edge. */
export function pointWellInsideZone(lat, lng, coords) {
  return pointInZone(lat, lng, coords) && !onEdge([lng, lat], ringOf(coords))
}

/**
 * True when two zone shapes overlap: a corner of one well inside the other, or
 * edges crossing. Zones that only share an edge do not overlap.
 */
export function zonesOverlap(aCoords, bCoords) {
  const a = ringOf(aCoords)
  const b = ringOf(bCoords)
  if (a.length < 3 || b.length < 3) return false
  if (a.some(([x, y]) => pointWellInsideZone(y, x, bCoords))) return true
  if (b.some(([x, y]) => pointWellInsideZone(y, x, aCoords))) return true
  for (let i = 0; i < a.length; i += 1) {
    const a1 = a[i]
    const a2 = a[(i + 1) % a.length]
    for (let j = 0; j < b.length; j += 1) {
      if (segmentsCross(a1, a2, b[j], b[(j + 1) % b.length])) return true
    }
  }
  return false
}

/**
 * True when the straight line from a to b ({ latitude, longitude }) cuts
 * through the zone: crosses one of its edges, or runs through its middle.
 */
export function segmentCrossesZone(a, b, coords) {
  const ring = ringOf(coords)
  if (ring.length < 3) return false
  const p = pt(a)
  const q = pt(b)
  for (let i = 0; i < ring.length; i += 1) {
    if (segmentsCross(p, q, ring[i], ring[(i + 1) % ring.length])) return true
  }
  const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
  return pointWellInsideZone(mid[1], mid[0], coords)
}

/** True when two edges of the closed shape cross each other. */
export function shapeCrossesItself(coords) {
  const ring = ringOf(coords)
  const n = ring.length
  if (n < 4) return false
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue // neighbours through the closing edge
      if (segmentsCross(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) return true
    }
  }
  return false
}
