/**
 * What a program with threads hears when it forks. Its child has its memory, and as soon as that waits the parent needs another one.
 * It can hear that there is none only before, so what it needs is kept until then.
 */
import { endProcess } from "../processes.ts"
import { ProgramStarts } from "../program-start.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { afterAll, expect, test } from "bun:test"
import { NoRoom } from "../../../kernel/worker/instances/refusal.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { ENOMEM } from "../../../kernel/abi/wire.ts"
import { Job, MAX_MEMORIES, MemoryState, NONE, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { PAGE, type Program } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { ALL_ROOM, needs, memoryCalls } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import {
  begin,
  type Given,
  LARGE,
  limitMemories,
  ONE,
  PAGES,
  Refuses,
  TABLES,
} from "./fork-scene.ts"
import { auditKernel } from "../audit/kernel.ts"

await chooseForFile(afterAll)

type Scene = ReturnType<typeof begin>
const AT = { rounds: undefined }
const LOOK_MS = 5
/** What a memory counts for a program that is not in it yet. */
const KEPT = PAGES + TABLES
const FORKED = 0
const BOTH = [FORKED, FORKED]
const NEITHER = [-ENOMEM, -ENOMEM]
/** What a fork answers in the end. While others may still give something up, it waits. */
async function forkOf({ room, parent, image }: Scene, isApart = false): Promise<number> {
  for (;;) {
    const answer = room.toFork(parent, image, isApart)
    if (answer !== BLOCK) return answer
    await Bun.sleep(LOOK_MS)
  }
}
/** That when nobody has other threads, and when somebody has. */
async function answers(given: Given): Promise<number[]> {
  const all: number[] = []
  for (const isApart of [false, true]) {
    const scene = begin(given)
    const { kernel, parent } = scene
    const answer = await forkOf(scene, isApart)
    expect(kernel.keptFor(parent.slot) !== NONE).toBe(answer === FORKED)
    expect(auditKernel(kernel)).toEqual([])
    all.push(answer)
  }
  return all
}

test("it hears that the page has no room for a second memory", async () => {
  expect(await answers({ room: ONE - 1 })).toEqual(NEITHER)
  expect(await answers({ room: ONE })).toEqual(BOTH)
  expect(await answers({ room: 0, left: 1 })).toEqual(BOTH)
})
test("a large one goes on with what it has now when there is no room for its most", async () => {
  expect(await answers({ isLarge: true, room: reservedFor(LARGE.pages) - 1 })).toEqual(NEITHER)
  expect(await answers({ isLarge: true, room: reservedFor(LARGE.pages) })).toEqual(BOTH)
})
test("it hears that all shared memories together have too much, also when one has to grow", async () => {
  expect(await answers({ shared: PAGES + KEPT - 1 })).toEqual(NEITHER)
  expect(await answers({ shared: PAGES + KEPT })).toEqual(BOTH)
  expect(await answers({ shared: PAGES + KEPT - 1, left: 4 })).toEqual(NEITHER)
  expect(await answers({ shared: PAGES + KEPT, left: 4 })).toEqual(BOTH)
})
test("it hears that there are too many programs with threads", async () => {
  expect(await answers({ rows: 0 })).toEqual(NEITHER)
  expect(await answers({ rows: 1 })).toEqual(BOTH)
  expect(await answers({ rows: 0, left: 4 })).toEqual(BOTH)
})
test("what is saved of the parent until then has to fit too", async () => {
  const all = 2 * PAGES + KEPT
  expect(await answers({ all })).toEqual(BOTH)
  // Without the saved parent, one that has other threads needs less.
  expect(await answers({ all: all - 1 })).toEqual([-ENOMEM, FORKED])
})
test("one after the other can fork until there are no more memories, and nobody loses what is kept", () => {
  const { kernel, parent, room, image, lend, others } = begin()
  // As if each child waited, and its parent had gone on in the memory that was kept.
  let forks = 0
  for (const child of others) {
    if (room.toFork(parent, image, false) !== FORKED) break
    expect(lend(parent, child)).toBe(true)
    image.lenders.pop()
    expect(room.toGoOn(parent, image.program, { ...AT }, PAGES)).toBe(0)
    parent.image = room.take(parent, image.program, PAGES)
    forks++
  }
  expect(forks).toBe(MAX_MEMORIES - 1)
  expect(kernel.memoryOf(parent.slot)).toBe(MAX_MEMORIES - 1)
  expect(auditKernel(kernel)).toEqual([])
})

test("what its parent needs is kept while the child has the memory, each time", () => {
  const { room, left, kept, parent, child, image, number, lend, memories } = begin({ room: ONE })
  for (let fork = 0; fork < 100; fork++) {
    expect(room.toFork(parent, image, false)).toBe(FORKED)
    expect(lend(parent, child)).toBe(true)
    expect(memories()).toEqual([NONE, number, NONE])
    expect([left(), kept()]).toEqual([0, KEPT])
    room.passMemory(child, image.lenders.pop()!.proc)
    expect(memories()).toEqual([number, NONE, NONE])
    expect([left(), kept()]).toEqual([ONE, 0])
  }
})
test("the competing Worker takes the last shared page and the remaining ordinary pages", () => {
  const { kernel, greedy } = begin({ shared: PAGES + 1, all: PAGES + 3 })
  expect([kernel.sharedHeld(), kernel.memoryHeld()]).toEqual([PAGES, 0])
  greedy.isAwake = true
  greedy.takeAll()
  expect([kernel.sharedHeld(), kernel.memoryHeld()]).toEqual([PAGES + 1, 2])
})

test("what is given up goes to the competing Worker before the call that gave it up returns", () => {
  const { kernel, room, parent, image, greedy, others } = begin({ rows: 1 })
  expect(room.toFork(parent, image, false)).toBe(FORKED)
  greedy.isAwake = true
  greedy.takeAll()
  expect(others.map(({ slot }) => kernel.keptFor(slot))).toEqual(others.map(() => NONE))
  room.drop(parent)
  expect(kernel.keptFor(others[0]!.slot)).not.toBe(NONE)
})

test("a thread that exits leaves the memory kept for another thread's fork", () => {
  const { kernel, room, parent, image, child, greedy } = begin({ rows: 1 })
  const jobs = new WorkerJobs(kernel)
  jobs.begin()
  const program = 0
  jobs.addModule(program, Job.Thread)
  const id = new ProgramStarts(kernel).spawnThread(parent.slot, program, 0)
  expect(id).toBeGreaterThan(0)
  const thread = makeTask(jobs.nextJob(), parent.pid, parent.home, id)
  jobs.finishJob(thread.slot)
  expect(room.toFork(parent, image, true)).toBe(FORKED)
  thread.over = THREAD_OVER
  room.drop(thread)
  endProcess(kernel, thread.slot, THREAD_OVER)
  greedy.isAwake = true
  greedy.takeAll()
  expect(room.toCopy(parent, child, image.program, PAGES)).toBeDefined()
})

test("a memory that nobody has is kept as well, and a new one isn't made for that", () => {
  const { kernel, room, parent, child, number, lend, memories } = begin({ room: 0, left: 4 })
  const free = number + 1
  expect(lend(parent, child)).toBe(true)
  expect(memories()).toEqual([NONE, number, NONE])
  expect(kernel.keptFor(parent.slot)).toBe(free)
  expect(kernel.memoryAt(free)).toMatchObject({ state: MemoryState.Kept, size: 4, counts: KEPT })
  room.passMemory(child, parent)
  expect(memories()).toEqual([number, NONE, NONE])
  expect(kernel.memoryAt(free)).toMatchObject({ state: MemoryState.Free, size: 4, counts: 4 })
})

test("a memory that another program leaves meanwhile is used, and none is made", () => {
  const scene = begin({ rows: 2 })
  const { kernel, parent, child, number, lend, leaves } = scene
  expect(lend(parent, child)).toBe(true)
  const kept = kernel.keptFor(parent.slot)
  leaves(4)
  goesOn(scene, parent)
  expect(kernel.memoryAt(kept).state).toBe(MemoryState.None)
  expect([number, kept]).not.toContain(kernel.memoryOf(parent.slot))
})

/** There is just enough for one fork. */
const SCARCE: readonly Given[] = [
  { room: ONE },
  { room: 0, left: 4 },
  { rows: 1 },
  { rows: 0, left: 4 },
  { shared: PAGES + KEPT },
  { shared: PAGES + KEPT, left: 4 },
  { all: 2 * PAGES + KEPT },
  { all: 2 * PAGES + KEPT, left: 4 },
  { isLarge: true, room: reservedFor(LARGE.most) },
  { isLarge: true, room: reservedFor(LARGE.pages) },
]
/** Nobody can tell `proc` any more that there is no memory for it. */
function goesOn({ kernel, room, program, pages }: Scene, proc: Task): void {
  expect(room.toGoOn(proc, program, { ...AT }, pages)).toBe(0)
  const number = room.take(proc, program, pages)?.number
  expect(number).toBeDefined()
  expect(kernel.memoryOf(proc.slot)).toBe(number!)
  expect(auditKernel(kernel)).toEqual([])
}
/** It has heard that it can fork, and from now on another Worker takes all that anybody gives back, between any two calls. */
function forkBeside(given: Given): Scene {
  const scene = begin(given)
  const { room, parent, image, greedy } = scene
  expect(room.toFork(parent, image, false)).toBe(FORKED)
  greedy.isAwake = true
  greedy.takeAll()
  return scene
}
test.each(SCARCE)("its parent goes on in what was kept, and nobody else gets that: %j", (given) => {
  const scene = forkBeside(given)
  expect(scene.lend(scene.parent, scene.child)).toBe(true)
  goesOn(scene, scene.parent)
})
test.each(SCARCE)(
  "so does a child that another Worker gets, or its parent when it stays: %j",
  (given) => {
    for (const isSent of [true, false]) {
      const scene = forkBeside(given)
      const { kernel, room, parent, child, lend } = scene
      const kept = kernel.keptFor(parent.slot)
      const seen: number[] = []
      const send = (): boolean => {
        seen.push(kernel.keptFor(parent.slot), kernel.keptFor(child.slot))
        return isSent
      }
      expect(room.sends(parent, child, send)).toBe(isSent)
      expect(seen).toEqual([NONE, kept])
      if (!isSent) expect(lend(parent, child)).toBe(true)
      goesOn(scene, isSent ? child : parent)
    }
  },
)
test.each(SCARCE)("it goes on although its child could not start another program: %j", (given) => {
  for (const refuses of [Refuses.Memory, Refuses.Instance]) {
    const scene = forkBeside(given)
    const { room, engine, parent, child, program, lend, number, memories } = scene
    lend(parent, child)
    engine.refuses = refuses
    expect(room.toBecome(child, { ...program } as Program, child, { ...AT })).toBe(BLOCK)
    engine.refuses = Refuses.Nothing
    // The child goes on where it was, and then it waits.
    expect(memories()).toEqual([NONE, number, NONE])
    goesOn(scene, parent)
  }
})
test("one that can't fork has all that it had, and nobody loses a memory", () => {
  for (const given of [{ room: ONE }, { room: 0, left: 4 }, { rows: 1 }]) {
    const { kernel, greedy, parent, child, lend, memories, kept } = begin(given)
    const before = memories()
    greedy.isAwake = true
    greedy.takeAll()
    const taken = [kept(), kernel.sharedHeld()]
    greedy.isAwake = false
    expect(lend(parent, child)).toBe(false)
    expect(memories()).toEqual(before)
    expect([kept(), kernel.sharedHeld()]).toEqual(taken)
    expect(kernel.keptFor(parent.slot)).toBe(NONE)
    expect(auditKernel(kernel)).toEqual([])
  }
})
test("a page that lets them have less by now takes nothing back that is kept", () => {
  const scene = begin({ room: ONE })
  const { kernel, parent, child, lend } = scene
  expect(lend(parent, child)).toBe(true)
  limitMemories(kernel, 0)
  goesOn(scene, parent)
  expect(lend(parent, child)).toBe(false)
  expect(kernel.memoryOf(parent.slot)).not.toBe(NONE)
})
test("a parent that ends meanwhile needs nothing any more, but one that waits in a vfork behind it does", () => {
  const { room, left, kept, parent, child, other, number, lend, memories } = begin({ room: ONE })
  expect(lend(parent, child, true)).toBe(true)
  expect(kept()).toBe(0)
  expect(lend(child, other)).toBe(true)
  room.inherit(child, parent)
  room.drop(child)
  expect(kept()).toBe(KEPT)
  room.drop(parent)
  expect(left()).toBe(ONE)
  expect(memories()).toEqual([NONE, NONE, number])
})
test("of two that wait behind each other each has its own", () => {
  const { room, left, kept, parent, child, other, number, lend, memories } = begin({
    room: 2 * ONE,
  })
  expect(lend(parent, child)).toBe(true)
  expect(lend(child, other)).toBe(true)
  expect(left()).toBe(0)
  room.inherit(child, parent)
  expect(kept()).toBe(2 * KEPT)
  room.drop(child)
  expect([left(), kept()]).toEqual([ONE, KEPT])
  room.passMemory(other, parent)
  expect(kept()).toBe(0)
  expect(memories()).toEqual([number, NONE, NONE])
})
test("a child that starts another program with threads gets what was kept, and its parent has its memory again", () => {
  const { room, kept, parent, child, program, number, lend, memories } = begin({ room: ONE })
  lend(parent, child)
  const first = { ...program.first, pages: 2 * USUAL, most: 2 * USUAL }
  const tooLarge = { ...program, first } as Program
  expect(room.toBecome(child, tooLarge, child, { ...AT })).toBe(BLOCK)
  expect(memories()).toEqual([NONE, number, NONE])
  expect(kept()).toBe(KEPT)
  expect(room.toBecome(child, program, child, { ...AT })).toBe(0)
  room.passMemory(child, parent)
  expect(room.take(child, program)?.number).toBe(number + 1)
  expect(memories()).toEqual([number, number + 1, NONE])
  expect(kept()).toBe(0)
})
test("a memory grows only by what is counted for it, and what the engine refuses goes back", () => {
  const { kernel, number, image, other, grow } = begin({ shared: ONE + 1 })
  const sizes = (): number[] => [
    image.memory.buffer.byteLength / PAGE,
    kernel.memoryAt(number).size,
    kernel.sharedHeld(),
  ]
  // There is room for that, but the engine lets it have only `ONE`.
  const refusedBy = (pages: number): unknown => {
    try {
      grow(pages)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return error.constructor
    }
    throw new Error(`growth to ${pages} pages succeeded`)
  }
  expect(refusedBy(ONE + 1)).toBe(RangeError)
  expect(sizes()).toEqual([PAGES, PAGES, PAGES])
  expect(memoryCalls(kernel).keepMemory(other.slot, needs({ pages: ONE - PAGES }), ALL_ROOM)).toBe(
    true,
  )
  expect(refusedBy(PAGES + 2)).toBe(NoRoom)
  expect(sizes()).toEqual([PAGES, PAGES, ONE])
  expect(grow(PAGES + 1)).toBe(PAGES)
  expect(sizes()).toEqual([PAGES + 1, PAGES + 1, ONE + 1])
})
test("a program that goes on as one of another kind or size needs another memory", () => {
  const isStarted = (room: number, pages: number, most?: number): boolean => {
    const { parent, program, room: its } = begin({ isLarge: true, room })
    const next = { ...program, first: { ...program.first, pages, most } } as Program
    return its.toBecome(parent, next, parent, { ...AT }) === 0
  }
  const { most: had } = LARGE
  expect(isStarted(0, had, had)).toBe(true)
  for (const { needed, pages, most } of [
    { needed: ONE, pages: 1 },
    { needed: reservedFor(had + 1), pages: had + 1, most: had + 1 },
  ]) {
    expect(isStarted(needed, pages, most)).toBe(true)
    expect(isStarted(needed - 1, pages, most)).toBe(false)
  }
})
