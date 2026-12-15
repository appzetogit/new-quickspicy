import test from "node:test"
import assert from "node:assert/strict"

import { zoneMeasure, zoneMeasureText } from "./zoneMeasure.js"

// 0.01 degrees each way at the equator: about 1.112 km a side.
const square = [[0, 0], [0, 0.01], [0.01, 0.01], [0.01, 0]].map(([latitude, longitude]) => ({ latitude, longitude }))
const near = (a, b) => assert.ok(Math.abs(a - b) < b * 0.001, `${a} is not near ${b}`)

test("area and perimeter of a known square, whichever way it was drawn", () => {
  for (const shape of [square, [...square].reverse()]) {
    near(zoneMeasure(shape).areaKm2, 1.2364)
    near(zoneMeasure(shape).perimeterKm, 4.4478)
  }
})

test("a degree of longitude is shorter away from the equator", () => {
  const at60 = square.map((p) => ({ ...p, latitude: p.latitude + 60 }))
  near(zoneMeasure(at60).areaKm2, 1.2364 * Math.cos((60.005 * Math.PI) / 180))
})

test("shown in the zone's unit; a first point repeated at the end changes nothing", () => {
  assert.deepEqual(zoneMeasureText(square, "kilometer"), { area: "1.24 km²", perimeter: "4.45 km" })
  assert.deepEqual(zoneMeasureText(square, "miles"), { area: "0.48 mi²", perimeter: "2.76 mi" })
  assert.deepEqual(zoneMeasureText([...square, square[0]]), zoneMeasureText(square))
})

test("no size until there are three points", () => {
  assert.equal(zoneMeasure(square.slice(0, 2)), null)
  assert.equal(zoneMeasureText(undefined), null)
  assert.equal(zoneMeasure([...square.slice(0, 2), { latitude: "x", longitude: 1 }]), null)
})
