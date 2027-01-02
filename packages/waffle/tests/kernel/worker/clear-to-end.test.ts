/** What a child of `fork` wrote behind its own end is gone once its parent goes on in the same instance. */
import { expect, test } from "bun:test"
import { NONE } from "../../../kernel/tables/layout.ts"
import { compileNow } from "../../../kernel/worker/compile.ts"
import { PAGE, PAGE_LIMIT } from "../../../kernel/worker/first-memory.ts"
import { type Exports, type Image, restore, type Snapshot } from "../../../kernel/worker/program.ts"
import { build } from "./module.ts"

const SMALL = 4
/** The function that clears is the one that every program gets. */
function clearOf(memory: WebAssembly.Memory): Exports["__waffle_clear"] {
  const { module } = compileNow(
    0,
    build({ functions: [{ export: "_start", code: [] }] }),
    undefined,
  )
  const asks = new WebAssembly.Table({ element: "anyfunc", initial: 2 })
  const env = { memory, __waffle_ask: asks }
  const { exports } = new WebAssembly.Instance(module!, { env })
  return (exports as unknown as Exports).__waffle_clear
}
test.each([
  ["small", SMALL],
  ["as large as a memory can be", PAGE_LIMIT],
])("in a memory that is %s", (_, pages) => {
  // Only one page is behind the end. Clearing fills from the first byte that is not zero, and the engine gives each page its place then.
  const ends = pages - 1
  const memory = new WebAssembly.Memory({ initial: pages })
  const all = new Uint8Array(memory.buffer)
  const exports = { __waffle_clear: clearOf(memory), __wafflify_get_i32: () => 0 }
  const image = {
    exports,
    size: { value: ends },
    number: NONE,
    place: { guest: { all, bytes: all, follow: () => {} } },
    program: { fork: {} },
  } as unknown as Image
  const places = [ends * PAGE, ends * PAGE + 777, all.length - 200, all.length - 1]
  for (const at of places) all[at] = 1
  all[ends * PAGE - 1] = 1
  const nothing = { ranges: [], bytes: new Uint8Array(), pages: ends, shared: false }
  restore(image, nothing as unknown as Snapshot)
  expect(places.map((at) => all[at])).toEqual([0, 0, 0, 0])
  expect(all[ends * PAGE - 1]).toBe(1)
})
