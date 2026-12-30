import { afterAll, expect, spyOn, test } from "bun:test"
import { MemoryState, NONE } from "../../../kernel/tables/layout.ts"
import { isInRust } from "../core/files.ts"
import {
  ALL_ROOM,
  countMemories,
  countPages,
  giveMemory,
  memoryCalls,
  needs,
} from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("the fixture distinguishes no limit, no pages and a finite allowance", () => {
  const { kernel } = makeWorld()
  expect(kernel.memoryLeft(0)).toBe(Infinity)
  kernel.changes.limitMemories(0)
  expect(kernel.memoryLeft(0)).toBe(0)
  kernel.changes.limitMemories(32)
  expect(kernel.memoryLeft(0)).toBe(32)
  kernel.changes.limitMemories(-1)
  expect(kernel.memoryLeft(0)).toBe(0)
  kernel.changes.limitMemories(Infinity)
  expect(kernel.memoryLeft(0)).toBe(0x7fff_fffe)
})

test("counting and returning the last memory and its pages can answer zero", () => {
  const { kernel } = makeWorld()
  expect(countMemories(kernel, 1)).toBe(1)
  expect(countPages(kernel, 3)).toBe(3)
  expect([kernel.memoriesHeld(), kernel.memoryHeld()]).toEqual([1, 3])
  expect(countPages(kernel, -3)).toBe(0)
  expect(countMemories(kernel, -1)).toBe(0)
  expect([kernel.memoriesHeld(), kernel.memoryHeld()]).toEqual([0, 0])
})

test("a reserved memory is made, used and released by its process", () => {
  const { kernel, seat } = makeWorld()
  const { slot } = seat.proc
  const memory = giveMemory(kernel, slot, 9, 3)
  expect(kernel.keptFor(slot)).toBe(NONE)
  expect(memory).toBe(0)
  expect(kernel.memoryOf(slot)).toBe(0)
  expect(kernel.memoryAt(memory)).toMatchObject({ state: MemoryState.Used, size: 3, most: 9 })
  const calls = memoryCalls(kernel)
  calls.setMemoryPages(memory, 4)
  expect(kernel.memoryPages(memory)).toBe(4)
  calls.releaseMemory(slot)
  expect(kernel.memoryOf(slot)).toBe(NONE)
  expect(kernel.memoryAt(memory).state).toBe(MemoryState.Free)
})

test("a reservation at the limit leaves no room for another page", () => {
  const { kernel } = makeWorld()
  const calls = memoryCalls(kernel)
  expect(calls.reserveMemory(3, 3)).toBe(true)
  expect(kernel.memoryHeld()).toBe(3)
  expect(calls.reserveMemory(1, 3)).toBe(false)
  expect(kernel.memoryHeld()).toBe(3)
})

function missing(call: () => number, message: string): void {
  try {
    call()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(message)
    return
  }
  throw new Error("the missing reply was accepted")
}

test.skipIf(!isInRust())(
  "a missing reply cannot update the counters through the other core",
  () => {
    const { kernel } = makeWorld()
    const pages = spyOn(kernel.core!, "countMemory").mockReturnValue(undefined)
    const memories = spyOn(kernel.core!, "countMemories").mockReturnValue(undefined)
    try {
      missing(() => countPages(kernel, 3), "the host did not count the pages")
      missing(() => countMemories(kernel, 1), "the host did not count the memories")
      expect(kernel.memoryHeld()).toBe(0)
      expect(kernel.memoriesHeld()).toBe(0)
    } finally {
      pages.mockRestore()
      memories.mockRestore()
    }
  },
)

test("a reservation only moves to an empty slot, and never from an empty one", () => {
  const { kernel, tasks } = makeWorld()
  const first = tasks[0]!.slot
  const second = tasks[1]!.slot
  const calls = memoryCalls(kernel)
  const kept = () => [kernel.keptFor(first), kernel.keptFor(second)]
  const moved = kernel.core && spyOn(kernel.core, "passKept")
  try {
    kernel.changes.passKept(first, second)
    if (moved) expect(moved).toHaveBeenCalledWith(first, second)
    expect(kept()).toEqual([NONE, NONE])
  } finally {
    moved?.mockRestore()
  }
  expect(calls.keepMemory(second, needs(), ALL_ROOM)).toBe(true)
  const other = kernel.keptFor(second)
  expect(other).not.toBe(NONE)
  // Invalid moves exercise the guard on the host that Workers actually use.
  kernel.changes.passKept(first, second)
  expect(kept()).toEqual([NONE, other])
  expect(kernel.sharedHeld()).toBe(1)
  expect(calls.keepMemory(first, needs(), ALL_ROOM)).toBe(true)
  const own = kernel.keptFor(first)
  expect(own).not.toBe(NONE)
  kernel.changes.passKept(first, second)
  expect(kept()).toEqual([own, other])
  expect(kernel.sharedHeld()).toBe(2)
  calls.giveUpMemory(second)
  expect(kept()).toEqual([own, NONE])
  expect(kernel.sharedHeld()).toBe(1)
  calls.passKept(first, second)
  expect(kept()).toEqual([NONE, own])
  calls.giveUpMemory(second)
  expect(kept()).toEqual([NONE, NONE])
  calls.giveUpMemory(second)
  expect(kept()).toEqual([NONE, NONE])
  expect(kernel.sharedHeld()).toBe(0)
})
