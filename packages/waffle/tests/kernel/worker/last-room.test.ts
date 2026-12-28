/** Two Workers want the last room for a memory that threads share. One of them gets it, or both hear that there is none. */
import { afterAll, expect, test } from "bun:test"
import {
  type Kernel,
  MAX_MEMORIES,
  type MemoryRoom,
  type MemoryRow,
  NONE,
  type Task,
} from "../../../kernel/core.ts"
import { ALL_ROOM, giveMemory, needs } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { answering, GONE, makeWorld, newTask, newWorker, OTHER, USERS } from "../world.ts"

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
  if (limit !== undefined) kernel.limitMemories(limit)
  const { kernel: first } = newWorker(kernel.memory, at, kernel.worker, tasks, step)
  const { kernel: second } = newWorker(kernel.memory, at, OTHER, tasks)
  const [mine, others] = tasks as [Task, Task]
  const keep = (by: Kernel, { slot }: Task): boolean =>
    by.keepMemory(slot, needs({ pages: PAGES, most: MOST }), room)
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
    first.giveUpMemory(mine.slot)
    expect(keep(second, others)).toBe(true)
    expect(keep(first, mine)).toBe(false)
    expect(kernel.keptFor(mine.slot)).toBe(NONE)
    expect(kernel.audit()).toEqual([])
  },
)
test("whoever takes a page without the lock never finds more than there is, at every step of the other", () => {
  const room = { shared: PAGES + 1, all: PAGES + 1 }
  const seen = { steps: 0, taken: 0 }
  let take = (): void => {}
  const { kernel, first, second, mine, keep } = scene({ room }, () => {
    seen.steps++
    take()
  })
  const { slot } = mine
  /** `change` in one Worker, while the other one tries to get a page at every step, and once more after it. */
  const beside = (change: () => void): number => {
    seen.taken = 0
    take = () => void (seen.taken += Number(second.reserveMemory(1, room.all)))
    change()
    take()
    take = () => {}
    return seen.taken
  }
  expect(beside(() => expect(keep(first, mine)).toBe(true))).toBe(1)
  const next = [
    () => first.madeMemory(slot, PAGES),
    () => first.useMemory(slot),
    () => expect(first.sizeMemory(0, PAGES + 1, room)).toBe(false),
    () => first.releaseMemory(slot),
  ]
  expect(next.map(beside)).toEqual([0, 0, 0, 0])
  expect(kernel.memoryHeld() + kernel.sharedHeld()).toBe(PAGES + 1)
  if (answering.isStepped) expect(seen.steps).toBeGreaterThan(next.length)
})
test("a memory that grows gets the last page, or the other one does", () => {
  const all = PAGES + 1
  for (const isFirst of [true, false]) {
    const { kernel, first, second, mine, keep } = scene({ room: { ...ALL_ROOM, all } })
    keep(first, mine)
    first.madeMemory(mine.slot, PAGES)
    first.useMemory(mine.slot)
    if (!isFirst) expect(second.reserveMemory(1, all)).toBe(true)
    expect(first.sizeMemory(0, all, { ...ALL_ROOM, all })).toBe(isFirst)
    expect(second.reserveMemory(1, all)).toBe(false)
    expect(kernel.memoryAt(0).size).toBe(isFirst ? all : PAGES)
  }
})
test("what a lost Worker kept is free only when that can't write there any more", async () => {
  const world = makeWorld()
  const { kernel, at, tasks } = world
  const lost = newWorker(kernel.memory, at, GONE, tasks)
  const { slot } = newTask(lost, USERS[0]!)
  const room = needs({ pages: PAGES, most: MOST })
  lost.kernel.keepMemory(slot, room, ALL_ROOM)
  lost.kernel.madeMemory(slot, PAGES)
  kernel.learnMemory(0)
  const mine = tasks[0]!.slot
  const got = (): number => {
    kernel.giveUpMemory(mine)
    kernel.keepMemory(mine, { ...room, useful: 1 }, ALL_ROOM)
    return kernel.keptFor(mine)
  }
  expect(got()).toBe(1)
  kernel.condemn(GONE)
  expect(got()).toBe(1)
  await kernel.recover(GONE)
  expect(got()).toBe(0)
  expect(kernel.audit()).toEqual([])
})
