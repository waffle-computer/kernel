import { afterAll, expect, spyOn, test } from "bun:test"
import { isInRust } from "../core/files.ts"
import { countMemories, countPages, setMemoryLimit } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("the fixture distinguishes no limit, no pages and a finite allowance", () => {
  const { kernel } = makeWorld()
  expect(kernel.memoryLeft(0)).toBe(Infinity)
  setMemoryLimit(kernel, 0)
  expect(kernel.memoryLeft(0)).toBe(0)
  setMemoryLimit(kernel, 32)
  expect(kernel.memoryLeft(0)).toBe(32)
  setMemoryLimit(kernel, -1)
  expect(kernel.memoryLeft(0)).toBe(0)
  setMemoryLimit(kernel, Infinity)
  expect(kernel.memoryLeft(0)).toBe(0x7fff_fffe)
})

test("counting and returning the last memory and its pages can answer zero", () => {
  const { kernel } = makeWorld()
  expect(countMemories(kernel, 1)).toBe(1)
  expect(countPages(kernel, 3)).toBe(3)
  expect(countPages(kernel, -3)).toBe(0)
  expect(countMemories(kernel, -1)).toBe(0)
})

test.skipIf(!isInRust())("a missing reply cannot update the counters through the other core", () => {
  const { kernel } = makeWorld()
  const pages = spyOn(kernel.core!, "countMemory").mockReturnValue(undefined)
  const memories = spyOn(kernel.core!, "countMemories").mockReturnValue(undefined)
  try {
    expect(() => countPages(kernel, 3)).toThrow("the host did not count the pages")
    expect(() => countMemories(kernel, 1)).toThrow("the host did not count the memories")
    expect(kernel.memoryHeld()).toBe(0)
    expect(kernel.memoriesHeld()).toBe(0)
  } finally {
    pages.mockRestore()
    memories.mockRestore()
  }
})
