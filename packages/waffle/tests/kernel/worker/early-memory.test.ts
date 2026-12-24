/** The shared memories that a page makes before a program with threads asks for one. */
import { expect, test } from "bun:test"
import { Kernel, NONE, PAGE_OWNER, SharedStore, kernelLayout, newMemory } from "../core.ts"

const SOME_PAGES = 10

test.each([0, 1, 31, 32, 63])("Worker %i takes a memory that the page has made", (worker) => {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const number = page.addMemory(NONE, SOME_PAGES)
  const kernel = new Kernel(memory, at, worker)
  kernel.begin()
  kernel.learnMemory(number)
  const slot = kernel.createHost(worker)
  expect(kernel.takeMemory(slot, () => false)).toBe(number)
})
