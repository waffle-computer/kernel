import { expect, test } from "bun:test"
import { MemoryPlaces } from "../../../store/cache/memory-places.ts"
import { PAGE } from "../../../kernel/tables/store.ts"

test("a stretch without a page gives its memory back at once", () => {
  const stretch = 256
  const places = new MemoryPlaces(2 * stretch)
  const page = new Uint8Array(PAGE)
  const all = Array.from({ length: stretch }, (_, index) => places.put(1, index, page))
  const { buffer } = places.page(all[0]!)
  for (const place of all.slice(1)) places.free(place)
  expect(buffer.byteLength).toBe(stretch * PAGE)
  places.free(all[0]!)
  expect([buffer.byteLength, places.used]).toEqual([0, 0])
})
