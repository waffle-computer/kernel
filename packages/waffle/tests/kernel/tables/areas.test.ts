/** What the Workers and the page have to themselves behind the kernel's tables. */
import { expect, test } from "bun:test"
import { AREA, ROOM } from "../../../kernel/core/area.ts"
import {
  addressesOf,
  type Areas,
  areaOf,
  laneRoomOf,
  newTables,
  roomOf,
} from "../../../kernel/core/tables.ts"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import { DISK_OWNER, LANES, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"

const at = kernelLayout({ pages: 256, processes: 64 })
const WASM_PAGE = 65_536
type Place = readonly [first: number, bytes: number]

const SIZES: readonly Areas[] = [
  { workers: 1 },
  { workers: 3 },
  { workers: 8 },
  { workers: 3, hasDisk: true },
]
test.each(SIZES)("nobody shares a byte, and nothing is left over: %o", (areas) => {
  const made = newTables(at, areas)
  const { workers, hasDisk } = areas
  const own = Array.from({ length: workers }, (_, worker) => worker)
    .concat(PAGE_OWNER, LANES, hasDisk ? DISK_OWNER : [])
    .map((worker): Place => {
      const { byteOffset, byteLength } = areaOf(made, at, worker)
      return [byteOffset, byteLength]
    })
  const rooms: Place[] = [
    [roomOf(at), ROOM.BYTES],
    [laneRoomOf(at, workers), WINDOW_BYTES],
  ]
  const places = own.concat(rooms).toSorted(([one], [other]) => one - other)
  let end = at.base * Int32Array.BYTES_PER_ELEMENT + at.bytes
  for (const [first, bytes] of places) {
    expect(first).toBeGreaterThanOrEqual(end)
    expect(first % 64).toBe(0)
    end = first + bytes
  }
  expect(made.tables.buffer.byteLength - end).toBeWithin(0, WASM_PAGE)
})
test("a Worker for which there is no area gets none", () => {
  const made = newTables(at, { workers: 2 })
  expect(areaOf(made, at, 1).byteLength).toBe(AREA.BYTES)
  expect(() => areaOf(made, at, 2)).toThrow("areas for 2 Workers, and none for number 2")
  expect(() => areaOf(made, at, DISK_OWNER)).toThrow(`none for number ${DISK_OWNER}`)
})
test("a torn number of a row stays in the memory, also with small tables and one Worker", () => {
  const small = kernelLayout({ processes: 32, pipes: 16, blocks: 32, pages: 64, rows: 64 })
  const made = newTables(small, { workers: 1 })
  expect(addressesOf(made, small, 0).processes).toBe(32)
})
