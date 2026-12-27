/**
 * What a program with threads hears when it forks. Its child has its memory, and as soon as that waits the parent needs another one.
 * It can hear that there is none only before, so what it needs is kept until then.
 */
import { afterAll, expect, test } from "bun:test"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import { NONE, type Task } from "../../../kernel/core.ts"
import type { Instances } from "../../../kernel/worker/instances/instances.ts"
import { MemoryBudget } from "../../../kernel/worker/instances/memory-budget.ts"
import { Room } from "../../../kernel/worker/instances/room.ts"
import {
  makeAllowance,
  SharedAllowance,
} from "../../../kernel/worker/instances/shared-allowance.ts"
import { type Image, PAGE, type Program, type Snapshot } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { makeMemory, SharedImages } from "../../../kernel/worker/shared-images.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

const [PAGES, TABLES] = [10, 1]
/** Of a program that begins with more than others. */
const MOST = 50
const ONE = reservedFor(USUAL)
const AT = { rounds: undefined }

interface Given {
  /** So many pages of shared memory the page has room for beside those that are there. */
  readonly room?: number
  /** All shared memories may have so many pages together, and all programs. */
  readonly shared?: number
  readonly all?: number
  readonly isLarge?: boolean
  /** Another program has left a shared memory with so many pages. */
  readonly left?: number
}
/** Another Worker takes at once whatever somebody gives back. */
class Greedy extends SharedAllowance {
  override giveBack(pages: number): void {
    super.giveBack(pages)
    this.take(pages)
  }
}
/** A program that has a shared memory with `PAGES`, and what its Worker knows. */
function begin(given: Given = {}, Allowance = SharedAllowance) {
  const { room: rest = 2 ** 30, shared = Infinity, all = 2 ** 30, left, isLarge = false } = given
  const { kernel, tasks } = makeWorld()
  const [parent, child, other] = tasks as [Task, Task, Task]
  const most = isLarge ? MOST : USUAL
  const allowance = new Allowance(makeAllowance())
  allowance.allow(rest)
  const limits = { pages: all, spare: 0, small: 0, shared }
  const budget: MemoryBudget = new MemoryBudget(
    kernel,
    () => images.held,
    () => {},
    limits,
  )
  const images = new SharedImages(kernel, budget, {}, allowance)
  const number = kernel.addMemory(parent.home, most)
  images.learn({ number, memory: makeMemory(PAGES, most), most })
  if (left !== undefined) {
    const free = kernel.addMemory(other.home, most)
    images.learn({ number: free, memory: makeMemory(left, most), most })
    kernel.releaseMemory(other.slot)
  }
  const first = { pages: 1, ...(isLarge && { most }) }
  const program = { name: "threads", shared: true, first, tables: TABLES } as Program
  const place = { guest: { all: { length: PAGES * PAGE } } }
  const imageOn = (has: number): Image =>
    ({
      program,
      place,
      number: has,
      memory: images.get(has).memory,
      size: { value: PAGES },
      lenders: [],
    }) as unknown as Image
  const instances = {
    budget,
    shared: images,
    mayRefuse: () => false,
    get: (wanted: Program, { home }: Task, pages: number) =>
      imageOn(images.memoryFor(wanted, home, Math.max(pages, wanted.first.pages)).memory.number),
    give: () => {},
  } as unknown as Instances
  const room = new Room(kernel, instances, undefined)
  const image = imageOn(number)
  const savedOf = (proc: Task, isShared = false): Snapshot =>
    ({ proc, pages: PAGES, shared: isShared }) as Snapshot
  const lend = (from: Task, to: Task, isShared = false): boolean => {
    const saved = savedOf(from, isShared)
    if (!room.lendMemory(saved, to, image)) return false
    from.image = undefined
    to.image = image
    image.lenders.push(saved)
    return true
  }
  parent.image = image
  const memories = (): number[] => [parent, child, other].map(({ slot }) => kernel.memoryOf(slot))
  return { kernel, allowance, budget, room, image, number, parent, child, other, lend, memories }
}
const FORKED = 0
const BOTH = [FORKED, FORKED]
const NEITHER = [-ENOMEM, -ENOMEM]
/** What a fork answers when nobody has other threads, and when somebody has. */
const answers = (given: Given): number[] =>
  [false, true].map((isApart) => {
    const { room, parent, image } = begin(given)
    return room.toFork(parent, image, isApart)
  })

test("it hears that the page has no room for a second memory", () => {
  expect(answers({ room: ONE - 1 })).toEqual(NEITHER)
  expect(answers({ room: ONE })).toEqual(BOTH)
  expect(answers({ room: 0, left: 1 })).toEqual(BOTH)
})
test("a large one goes on with what it has now when there is no room for its most", () => {
  expect(answers({ isLarge: true, room: reservedFor(PAGES) - 1 })).toEqual(NEITHER)
  expect(answers({ isLarge: true, room: reservedFor(PAGES) })).toEqual(BOTH)
})
test("it hears that all shared memories together have too much, also when one has to grow", () => {
  expect(answers({ shared: 2 * PAGES - 1 })).toEqual(NEITHER)
  expect(answers({ shared: 2 * PAGES })).toEqual(BOTH)
  expect(answers({ shared: 2 * PAGES - 1, left: 4 })).toEqual(NEITHER)
  expect(answers({ shared: 2 * PAGES, left: 4 })).toEqual(BOTH)
})
test("what is saved of the parent until then has to fit too", () => {
  const all = 3 * PAGES + TABLES
  expect(answers({ all })).toEqual(BOTH)
  // Without the saved parent, one that has other threads needs less.
  expect(answers({ all: all - 1 })).toEqual([-ENOMEM, FORKED])
})

test("what its parent needs is kept while the child has the memory, each time", () => {
  const { room, allowance, parent, child, image, number, lend, memories } = begin({ room: ONE })
  for (let fork = 0; fork < 100; fork++) {
    expect(room.toFork(parent, image, false)).toBe(FORKED)
    expect(lend(parent, child)).toBe(true)
    expect(memories()).toEqual([NONE, number, NONE])
    expect(allowance.has(1)).toBe(false)
    room.passMemory(child, image.lenders.pop()!.proc)
    expect(memories()).toEqual([number, NONE, NONE])
    expect(allowance.has(ONE)).toBe(true)
  }
  expect(allowance.kept).toBe(0)
})
test("a memory that nobody has is kept as well, and a new one isn't made for that", () => {
  const { kernel, room, parent, child, number, lend, memories } = begin({ room: 0, left: 4 })
  const free = number + 1
  expect(kernel.isFreeMemory(free)).toBe(true)
  expect(lend(parent, child)).toBe(true)
  expect(memories()).toEqual([free, number, NONE])
  room.passMemory(child, parent)
  expect(memories()).toEqual([number, NONE, NONE])
  expect(kernel.isFreeMemory(free)).toBe(true)
})
test.each<Given>([
  { room: ONE },
  { room: 0, left: 4 },
  { shared: 2 * PAGES },
  { shared: 2 * PAGES, left: 4 },
  { room: ONE, shared: 2 * PAGES },
  { isLarge: true, room: reservedFor(MOST) },
  { isLarge: true, room: reservedFor(PAGES) },
])("its parent goes on in what was kept, and nobody else gets that: %j", (given) => {
  for (const Allowance of [SharedAllowance, Greedy]) {
    const { room, allowance, parent, child, other, image, number, lend } = begin(given, Allowance)
    expect(lend(parent, child)).toBe(true)
    const { program } = image
    const hungry = given.isLarge ? { ...program, first: { pages: MOST, most: MOST } } : program
    expect(room.toBecomeElsewhere(other, hungry as Program, other, { ...AT })).not.toBe(0)
    expect(room.toGoOn(parent, program, { ...AT }, PAGES)).toBe(0)
    expect(room.take(parent, program, PAGES)?.number).toBe(number + 1)
    expect(allowance.kept).toBe(0)
    expect(allowance.has(1)).toBe(given.room === undefined)
  }
})
test("a parent hears it when somebody else was faster, and has all that it had", () => {
  const all = 2 * PAGES + TABLES
  const { allowance, budget, parent, child, lend, memories } = begin({ room: ONE, all })
  const before = memories()
  expect(allowance.take(1)).toBe(true)
  expect(lend(parent, child)).toBe(false)
  allowance.giveBack(1)
  budget.count(1)
  expect(lend(parent, child)).toBe(false)
  budget.count(-1)
  expect(memories()).toEqual(before)
  expect(allowance.kept).toBe(0)
  expect(lend(parent, child)).toBe(true)
})
test("a parent that ends meanwhile needs nothing any more, but one that waits in a vfork behind it does", () => {
  const { room, allowance, parent, child, other, number, lend, memories } = begin({ room: ONE })
  expect(lend(parent, child, true)).toBe(true)
  expect(allowance.kept).toBe(0)
  expect(lend(child, other)).toBe(true)
  room.inherit(child, parent)
  room.drop(child)
  expect(allowance.kept).toBe(PAGES)
  room.drop(parent)
  expect(allowance.has(ONE)).toBe(true)
  expect(memories()).toEqual([NONE, NONE, number])
})
test("of two that wait behind each other each has its own", () => {
  const { room, allowance, parent, child, other, number, lend, memories } = begin({ room: 2 * ONE })
  expect(lend(parent, child)).toBe(true)
  expect(lend(child, other)).toBe(true)
  expect(allowance.has(1)).toBe(false)
  room.inherit(child, parent)
  expect(allowance.kept).toBe(PAGES)
  room.passMemory(other, parent)
  expect(allowance.kept).toBe(0)
  expect(memories()).toEqual([number, NONE, NONE])
})
test("a child that starts another program with threads gets what was kept, and its parent has its memory again", () => {
  const { room, allowance, parent, child, image, number, lend, memories } = begin({ room: ONE })
  lend(parent, child)
  const first = { ...image.program.first, pages: 2 * USUAL, most: 2 * USUAL }
  const tooLarge = { ...image.program, first } as Program
  expect(room.toBecome(child, tooLarge, child, { ...AT })).not.toBe(0)
  expect(memories()).toEqual([NONE, number, NONE])
  expect(allowance.kept).toBe(PAGES)
  expect(room.toBecome(child, image.program, child, { ...AT })).toBe(0)
  expect(memories()).toEqual([number, number + 1, NONE])
  expect(allowance.kept).toBe(0)
})
test("a program that goes on as one of another kind or size needs another memory", () => {
  const isStarted = (room: number, pages: number, most?: number): boolean => {
    const { parent, image, room: its } = begin({ isLarge: true, room })
    const first = { ...image.program.first, pages, most }
    const program = { ...image.program, first } as Program
    return its.toBecome(parent, program, parent, { ...AT }) === 0
  }
  // It has one that may have `MOST`.
  expect(isStarted(0, MOST, MOST)).toBe(true)
  for (const { needed, pages, most } of [
    { needed: ONE, pages: 1 },
    { needed: reservedFor(MOST + 1), pages: MOST + 1, most: MOST + 1 },
  ]) {
    expect(isStarted(needed, pages, most)).toBe(true)
    expect(isStarted(needed - 1, pages, most)).toBe(false)
  }
})
test("a parent leaves for another Worker only when there is room for one more, and takes nothing along", () => {
  for (const [rest, isSent] of [
    [ONE, false],
    [2 * ONE, true],
    [2 * ONE, false],
  ] as const) {
    const { room, allowance, parent, child, image, lend } = begin({ room: rest })
    lend(parent, child)
    const kept: number[] = []
    const send = (): boolean => {
      kept.push(allowance.kept)
      return isSent
    }
    expect(room.sends(image.lenders[0]!, image, send)).toBe(isSent)
    expect(kept).toEqual(rest > ONE ? [0] : [])
    expect(allowance.kept).toBe(isSent ? 0 : PAGES)
  }
})
