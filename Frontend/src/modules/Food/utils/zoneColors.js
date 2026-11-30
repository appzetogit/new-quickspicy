/**
 * Zone colours, the same palette the server gives new zones
 * (Backend/src/modules/food/shared/zoneColors.js).
 */
export const ZONE_PALETTE = [
  { name: "Orange", hex: "#FF6B00" },
  { name: "Blue", hex: "#2878D0" },
  { name: "Green", hex: "#2E9D58" },
  { name: "Purple", hex: "#8755B5" },
  { name: "Red", hex: "#E74C3C" },
  { name: "Teal", hex: "#0E9F9A" },
  { name: "Mustard", hex: "#D4A017" },
  { name: "Pink", hex: "#D63384" },
  { name: "Indigo", hex: "#4F46E5" },
  { name: "Olive", hex: "#6B8E23" },
]

/** "#RRGGBB" in capitals, or null when it is not a HEX colour. Accepts "#abc". */
export function normalizeHex(value) {
  let raw = String(value ?? "").trim().replace(/^#/, "")
  if (/^[0-9a-fA-F]{3}$/.test(raw)) raw = raw.split("").map((c) => c + c).join("")
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw.toUpperCase()}` : null
}

/** A zone's colour; zones saved before colours existed fall back to the palette by position. */
export function zoneColor(zone, index = 0) {
  return normalizeHex(zone?.color) || ZONE_PALETTE[Math.abs(index) % ZONE_PALETTE.length].hex
}

/** Black or white, whichever reads better on the colour. */
export function textOn(hex) {
  const h = normalizeHex(hex) || "#000000"
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  return luminance > 0.4 ? "#111827" : "#FFFFFF"
}
