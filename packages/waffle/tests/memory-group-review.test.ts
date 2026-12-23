import { pieCore } from "./fixtures/memory-group-pie.js"
import { expect, test } from "bun:test"
import { GroupOp, PAGE_BYTES } from "../group/protocol.js"
import { MemoryGroups } from "../group/state.js"
import { growthFree } from "../link/code.js"
import { prepareLinkPlan } from "../link/index.js"

// Regressions for memory-group boundary cases: budget bypass, wake-one starvation, failed output
// spans, and settled root leases.

const leb = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) + 128].concat(leb(Math.floor(n / 128)))
const vec = (items: readonly number[][]) => leb(items.length).concat(items.flat())
const section = (id: number, bytes: number[]) => [id].concat(leb(bytes.length), bytes)
const body = (ops: number[]) => leb(ops.length + 2).concat([0], ops, [0x0b])
const binary = (...sections: number[][]) =>
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(sections.flat()))

const plan = (source: Uint8Array) =>
  prepareLinkPlan({
    core: {
      id: "core",
      source,
      cooperative: true,
      checkpoint: { module: "env", name: "check" },
      initializeMemory: [],
      initialize: [],
    },
    libraries: [],
    reserve: "reserve",
  })

test("group images that grow or export the shared memory are refused at admission", async () => {
  await plan(pieCore([0x10, 0]))
  // i32.const 3; memory.grow 0; drop
  await expect(plan(pieCore([0x41, 3, 0x40, 0, 0x1a]))).rejects.toThrow("memory.grow")
  await expect(plan(pieCore([0x10, 0], true))).rejects.toThrow("export the shared memory")
})

test("the scan decodes immediates instead of matching a 0x40 byte", () => {
  const code = (ops: number[]) => binary(section(10, vec([body(ops)])))
  // block (void 0x40), i32.const 64, br_table, SIMD v128.const, atomic add, memory.fill, try_table
  const decoded = [0x02, 0x40, 0x41, 0xc0, 0x00, 0x1a, 0x0b]
  const table = [0x41, 0, 0x0e, 2, 0, 0, 0]
  const simd = [0xfd, 12].concat(Array(16).fill(0x40), [0x1a])
  const atomic = [0x41, 0, 0x41, 1, 0xfe, 0x1e, 2, 0, 0x1a]
  const fill = [0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 11, 0]
  const tryTable = [0x1f, 0x40, 1, 2, 0, 0x0b]
  expect(growthFree(code(decoded.concat(table, simd, atomic, fill, tryTable)), "probe")).toBe(true)
  expect(growthFree(code([0x41, 1, 0x40, 0, 0x1a]), "probe")).toBe(false)
  expect(() => growthFree(code([0xfb, 0]), "probe")).toThrow("unsupported opcode")
})

test("reference instructions without immediates cannot hide a following memory.grow", () => {
  // (func (param externref) local.get 0 ref.as_non_null ref.is_null memory.grow drop): valid
  // Wasm whose grow is at most one page. 0xd4 has no immediate, so the grow must be seen.
  const asNonNull = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 111, 0, 3, 2, 1, 0, 5, 4, 1, 3, 1, 8, 10, 11, 1, 9,
    0, 32, 0, 212, 209, 64, 0, 26, 11,
  ])
  expect(WebAssembly.validate(asNonNull)).toBe(true)
  expect(growthFree(asNonNull, "reference")).toBe(false)
  // Without the grow, the same reference sequence decodes as growth-free.
  const benign = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 111, 0, 3, 2, 1, 0, 10, 9, 1, 7, 0, 32, 0, 212,
    209, 26, 11,
  ])
  expect(WebAssembly.validate(benign)).toBe(true)
  expect(growthFree(benign, "reference")).toBe(true)
})

test("growth around the owner is charged truthfully and closes the group to growth", () => {
  const groups = new MemoryGroups({ budgetBytes: 2 * PAGE_BYTES, maximumPages: 8 })
  const lease = groups.admit(1, "d", "new")
  const { request } = lease.launch()
  request.port.close()
  const owner = groups.owner(lease.group)!
  // A trusted executor holds the Memory object; Waffle loaders never admit such an image.
  expect(request.memory.grow(3)).toBe(1)
  expect(owner.snapshot()).toMatchObject({ committedBytes: 4 * PAGE_BYTES, bypassed: true })
  expect(groups.budget.committed).toBe(4 * PAGE_BYTES)
  expect(owner.request(lease, GroupOp.GROW, 1)[0]).toBe(-48)
  expect(() => groups.admit(2, "d", lease.group)).toThrow("grew outside its owner")
  lease.stopped()
  expect(groups.budget.committed).toBe(0)
  expect(groups.snapshot()).toEqual([])
})

test("the page handle exposes shared bytes, not a growable Memory", () => {
  const groups = new MemoryGroups()
  const lease = groups.admit(1, "d", "new")
  expect(lease.group.buffer()).toBeInstanceOf(SharedArrayBuffer)
  expect("memory" in lease.group).toBe(false)
  lease.abort()
})
