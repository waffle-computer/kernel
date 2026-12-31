/** The shared memories that a program with threads has left, which the next one on another Worker takes. */
import { WorkerJobs } from "../worker-jobs.ts"
import { createHost } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { ALL_ROOM, giveMemory, needs, memoryCalls } from "../given-memory.ts"
import { newTables } from "../../../kernel/core/tables.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { formatFiles } from "../core.ts"
import type { WorkerKernel as Kernel } from "../../../kernel/worker/task/binding.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { LANES } from "../../../kernel/tables/layout.ts"
import { Core } from "../core/builds.ts"
import { memories } from "../core/version.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker, tablesFor } from "../world.ts"
import { learnMemory } from "./fork-scene.ts"

const core = await chooseForFile(afterAll)

const SOME_PAGES = 10
const MAKER = 2

/** The usual tables of a test have no place for Workers with such high numbers. */
function tablesForAll(at: KernelLayout): SharedArrayBuffer {
  if (core === Core.TYPESCRIPT) return tablesFor(at)
  const all = newTables(at, { workers: LANES })
  const memory = all.tables.buffer as unknown as SharedArrayBuffer
  memories.set(memory, all)
  return memory
}

test.each([0, 1, 31, 32, 63])("Worker %i takes a memory that another one has made", (worker) => {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = tablesForAll(at)
  formatFiles(memory, at, Durable.NO)
  const kernelOf = (number: number): Kernel => newWorker(memory, at, number, []).kernel
  const maker = kernelOf(MAKER)
  const home = createHost(maker, MAKER)
  const number = giveMemory(maker, home, SOME_PAGES)
  const kernel = kernelOf(worker)
  new WorkerJobs(kernel).begin()
  learnMemory(kernel, number)
  const slot = createHost(kernel, worker)
  const kept = (): number => {
    memoryCalls(kernel).giveUpMemory(slot)
    expect(memoryCalls(kernel).keepMemory(slot, needs({ useful: 1 << number }), ALL_ROOM)).toBe(
      true,
    )
    return kernel.keptFor(slot)
  }
  // The first program is still in it.
  expect(kept()).not.toBe(number)
  memoryCalls(maker).releaseMemory(home)
  expect(kept()).toBe(number)
})
