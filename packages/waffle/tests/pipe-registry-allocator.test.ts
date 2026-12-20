import { expect, test } from "bun:test"
import { PipePublicationRegistry } from "../proc/pipes.js"

test("registry allocator receives the exact initial and maximum backing sizes", () => {
  const calls: number[][] = []
  let backing: SharedArrayBuffer | undefined
  const registry = new PipePublicationRegistry({
    allocate(length, maxByteLength) {
      calls.push([length, maxByteLength])
      backing = new SharedArrayBuffer(length, { maxByteLength })
      return backing
    },
  })
  expect(calls).toEqual([[1056792, 1056792]])
  if (!backing) throw new Error("allocator was not called")
  expect(registry.handle().buffer).toBe(backing)
  registry.registerProcess(1)
  registry.allocate(1)
  registry.collectProcess(1)
})

test("registry allocator failures propagate without constructing a registry", () => {
  const failure = new Error("memory budget denied")
  let calls = 0
  expect(
    () =>
      new PipePublicationRegistry({
        allocate() {
          calls++
          throw failure
        },
      }),
  ).toThrow(failure)
  expect(calls).toBe(1)
})

for (const [capacity, reserve] of [
  [3, 1],
  [8, 2],
  [1024, 194],
] as const) {
  test(`admission in ${capacity} cells leaves ${reserve} for renewal`, () => {
    const registry = new PipePublicationRegistry({ maxCells: capacity })
    registry.registerProcess(1)
    const ordinary = Array.from({ length: capacity - reserve }, () => registry.allocate(1))
    expect(() => registry.allocate(1)).toThrow("registry limit")
    expect(() => registry.allocateConsumption(false)).toThrow("registry limit")
    const renewing = Array.from({ length: reserve }, () => registry.allocateConsumption(true))
    expect(registry.charges).toBe(capacity)
    expect(() => registry.allocateConsumption(true)).toThrow("registry limit")
    for (const ref of ordinary.concat(renewing)) registry.leave(ref)
    expect(registry.charges).toBe(0)
    expect(registry.cellsInUse).toBe(0)
  })
}
