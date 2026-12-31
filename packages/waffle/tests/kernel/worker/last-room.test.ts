/** Two Workers want the last room for a memory that threads share. One of them gets it, or both hear that there is none. */
import { afterAll, expect, test } from "bun:test"
import type { WorkerKernel as Kernel } from "../../../kernel/worker/task/binding.ts"
import { MAX_MEMORIES, NONE, W, WORKER_BASE, WorkerState } from "../../../kernel/tables/layout.ts"
import type { MemoryRoom, MemoryRow } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { ALL_ROOM, giveMemory, GROWTH_LIMITS, needs, memoryCalls } from "../given-memory.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { learnMemory, limitMemories } from "./fork-scene.ts"
import { answering, GONE, makeWorld, newTask, newWorker, OTHER, USERS } from "../world.ts"
import { auditKernel } from "../audit/kernel.ts"

await chooseForFile(afterAll)

const [PAGES, MOST] = [7, 9]
interface Scarce {
  readonly room?: MemoryRoom
  /** What the page lets shared memories become. */
  readonly limit?: number
  /** So many memories somebody has already. */
  readonly used?: number
}
const SCARCE: Readonly<Record<string, Scarce>> = {
  "all shared memories": { room: { ...ALL_ROOM, shared: PAGES } },
  "all programs": { room: { ...ALL_ROOM, all: PAGES } },
  "the page": { limit: MOST },
  "the table": { used: MAX_MEMORIES - 1 },
}
/** Two processes of two Workers. `step` runs around every change that the first one makes. */
function scene({ room = ALL_ROOM, limit, used = 0 }: Scarce, step = (): void => {}) {
  const world = makeWorld()
  const { kernel, at, tasks } = world
  for (let i = 0; i < used; i++) giveMemory(kernel, newTask(world, USERS[0]!).slot, 1)
  if (limit !== undefined) limitMemories(kernel, limit)
  const { kernel: first } = newWorker(kernel.memory, at, kernel.worker, tasks, step)
  const { kernel: second } = newWorker(kernel.memory, at, OTHER, tasks)
  const [mine, others] = tasks as [Task, Task]
  const keep = (by: Kernel, { slot }: Task): boolean =>
    memoryCalls(by).keepMemory(slot, needs({ pages: PAGES, most: MOST }), room)
  return { kernel, first, second, mine, others, keep }
}
const memoriesOf = (kernel: Kernel): MemoryRow[] =>
  Array.from({ length: MAX_MEMORIES }, (_, number) => kernel.memoryAt(number))

test.each(Object.entries(SCARCE))(
  "one gets the last room of %s, and the other changes nothing",
  (_, scarce) => {
    const { kernel, first, second, mine, others, keep } = scene(scarce)
    expect(keep(first, mine)).toBe(true)
    const before = memoriesOf(kernel)
    expect(keep(second, others)).toBe(false)
    expect(memoriesOf(kernel)).toEqual(before)
    expect([kernel.memoryHeld(), kernel.keptFor(others.slot)]).toEqual([0, NONE])
    memoryCalls(first).giveUpMemory(mine.slot)
    expect(keep(second, others)).toBe(true)
    expect(keep(first, mine)).toBe(false)
    expect(kernel.keptFor(mine.slot)).toBe(NONE)
    expect(auditKernel(kernel)).toEqual([])
  },
)
/** One keeps a memory, and at its step number `at` the other one asks for a page, without the lock. Whether each got it. */
function together(at: number) {
  let left = at
  let isTaken = false
  let ask = (): void => {}
  const all = PAGES
  const { kernel, first, second, mine, keep } = scene({ room: { ...ALL_ROOM, all } }, () => ask())
  ask = (): void => {
    if (left-- === 0) isTaken = memoryCalls(second).reserveMemory(1, all)
  }
  const isKept = keep(first, mine)
  const wasAsked = left < 0
  if (!wasAsked) isTaken = memoryCalls(second).reserveMemory(1, all)
  return { isKept, isTaken, wasAsked, held: kernel.memoryHeld() + kernel.sharedHeld() }
}
test(
  "one keeps the last pages, and at each of its steps another one asks for a page without the lock",
  () => {
    let steps = 0
    const winners = new Set<boolean>()
    for (; ; steps++) {
      const { isKept, isTaken, wasAsked, held } = together(steps)
      expect([isKept, held]).toEqual(isTaken ? [false, 1] : [true, PAGES])
      winners.add(isTaken)
      if (!wasAsked) break
    }
    if (answering.isStepped) {
      expect(steps).toBeGreaterThan(1)
      expect(winners).toEqual(new Set([true, false]))
    }
  },
  ALL_STEPS_HANG_MS,
)
test("nobody finds the pages of a kept memory while it is made, used and given back", () => {
  const all = PAGES
  let found = 0
  let ask = (): void => {}
  const { kernel, first, second, mine, keep } = scene({ room: { ...ALL_ROOM, all } }, () => ask())
  const { slot } = mine
  expect(keep(first, mine)).toBe(true)
  let looks = 0
  ask = (): void => {
    looks++
    found += Number(memoryCalls(second).reserveMemory(1, all))
  }
  memoryCalls(first).madeMemory(slot, PAGES)
  memoryCalls(first).useMemory(slot)
  expect(kernel.memoryOf(slot)).toBe(0)
  expect(first.changes.countGrowth(0, 1, { ...GROWTH_LIMITS, pages: all })).toBe(false)
  memoryCalls(first).releaseMemory(slot)
  expect(kernel.memoryOf(slot)).toBe(NONE)
  if (answering.isStepped) expect(looks).toBeGreaterThan(1)
  ask()
  expect(found).toBe(0)
  expect([kernel.memoryHeld(), kernel.sharedHeld()]).toEqual([0, PAGES])
})
test("a memory that grows gets the last page, or the other one does", () => {
  const all = PAGES + 1
  for (const isFirst of [true, false]) {
    const { kernel, first, second, mine, keep } = scene({ room: { ...ALL_ROOM, all } })
    expect(keep(first, mine)).toBe(true)
    memoryCalls(first).madeMemory(mine.slot, PAGES)
    memoryCalls(first).useMemory(mine.slot)
    expect(kernel.memoryOf(mine.slot)).toBe(0)
    if (!isFirst) expect(memoryCalls(second).reserveMemory(1, all)).toBe(true)
    expect(first.changes.countGrowth(0, 1, { ...GROWTH_LIMITS, pages: all })).toBe(isFirst)
    expect(memoryCalls(second).reserveMemory(1, all)).toBe(false)
    expect(kernel.memoryAt(0).size).toBe(isFirst ? all : PAGES)
  }
})
test("what a lost Worker kept is free only when that can't write there any more", async () => {
  const world = makeWorld()
  const { kernel, at, tasks } = world
  const lost = newWorker(kernel.memory, at, GONE, tasks)
  const { slot } = newTask(lost, USERS[0]!)
  const room = needs({ pages: PAGES, most: MOST })
  expect(memoryCalls(lost.kernel).keepMemory(slot, room, ALL_ROOM)).toBe(true)
  memoryCalls(lost.kernel).madeMemory(slot, PAGES)
  expect(kernel.memoryAt(0).size).toBe(PAGES)
  learnMemory(kernel, 0)
  const mine = tasks[0]!.slot
  const got = (): number => {
    memoryCalls(kernel).giveUpMemory(mine)
    expect(kernel.keptFor(mine)).toBe(NONE)
    expect(memoryCalls(kernel).keepMemory(mine, { ...room, useful: 1 }, ALL_ROOM)).toBe(true)
    return kernel.keptFor(mine)
  }
  const state = (): number => kernel.words[WORKER_BASE + GONE * W.WORDS + W.State]!
  expect(got()).toBe(1)
  expect(state()).not.toBe(WorkerState.Dead)
  kernel.condemn(GONE)
  expect(state()).toBe(WorkerState.Dead)
  expect(got()).toBe(1)
  await kernel.recover(GONE)
  expect(got()).toBe(0)
  expect(auditKernel(kernel)).toEqual([])
})
