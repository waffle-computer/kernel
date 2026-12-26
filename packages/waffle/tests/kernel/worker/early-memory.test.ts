/** The shared memories that a program with threads has left, which the next one on another Worker takes. */
import { afterAll, expect, test } from "bun:test"
import { type Kernel, kernelLayout, NONE, SharedStore } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker, tablesFor } from "../world.ts"

await chooseForFile(afterAll)

const SOME_PAGES = 10
const MAKER = 2

test.each([0, 1, 31, 32, 63])("Worker %i takes a memory that another one has made", (worker) => {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = tablesFor(at)
  SharedStore.format(memory, at, false)
  const kernelOf = (number: number): Kernel => newWorker(memory, at, number, []).kernel
  const maker = kernelOf(MAKER)
  const home = maker.createHost(MAKER)
  const number = maker.addMemory(home, SOME_PAGES)
  const kernel = kernelOf(worker)
  kernel.begin()
  kernel.learnMemory(number)
  const slot = kernel.createHost(worker)
  // The first program is still in it.
  expect(kernel.takeMemory(slot, 0)).toBe(NONE)
  maker.releaseMemory(home)
  expect(kernel.takeMemory(slot, 0)).toBe(number)
})
