/** The shared memories that a page makes before a program with threads asks for one. */
import { afterAll, expect, test } from "bun:test"
import { type Kernel, NONE, PAGE_OWNER, SharedStore, kernelLayout } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker, tablesFor } from "../world.ts"

await chooseForFile(afterAll)

const SOME_PAGES = 10

test.each([0, 1, 31, 32, 63])("Worker %i takes a memory that the page has made", (worker) => {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = tablesFor(at)
  SharedStore.format(memory, at, false)
  const kernelOf = (owner: number): Kernel => newWorker(memory, at, owner, []).kernel
  const page = kernelOf(PAGE_OWNER)
  const number = page.addMemory(NONE, SOME_PAGES)
  const kernel = kernelOf(worker)
  kernel.begin()
  kernel.learnMemory(number)
  const slot = kernel.createHost(worker)
  expect(kernel.takeMemory(slot, 0)).toBe(number)
})
