/** Two Workers with the same tables. Only a Worker that has heard of a memory can use it. */
import { dispatchJob, addProgram, beginWorker, nextJob, queuedJobs } from "../worker-jobs.ts"
import { afterAll, expect, test } from "bun:test"
import { Job } from "../../../kernel/tables/layout.ts"
import type { Kernel } from "../../../kernel/core.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { MemoryBudget } from "../../../kernel/worker/instances/memory-budget.ts"
import { PAGE, Program } from "../../../kernel/worker/program.ts"
import { makeMemory, SharedImages, wantedBy } from "../../../kernel/worker/shared-images.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { giveMemory, GROWTH_LIMITS, memoryCalls } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

await chooseForFile(afterAll)

const FIRST = 5
const MORE = 5
const PROGRAM = 0

function twoWorkers(limits = GROWTH_LIMITS) {
  const { kernel, at, tasks } = makeWorld()
  const beside = newWorker(kernel.memory, at, OTHER, tasks).kernel
  const images = (own: Kernel) => new SharedImages(own, new MemoryBudget(own, () => {}, limits), {})
  return { kernel, beside, tasks, mine: images(kernel), other: images(beside) }
}

test.each([Job.Resume, Job.ResumeWhole])(
  "a fork keeps running when the idle Worker has not received its memory (job %i)",
  (kind) => {
    const { kernel, beside, tasks, mine, other } = twoWorkers()
    const [parent, child, ended] = tasks as [Task, Task, Task]
    const program = new Program("threads", PROGRAM)
    program.shared = true
    program.tables = 1
    const number = giveMemory(kernel, ended.slot, USUAL, FIRST)
    const known = { number, memory: makeMemory(FIRST, USUAL), most: USUAL }
    mine.learn(known)
    memoryCalls(kernel).releaseMemory(ended.slot)
    expect(mine.keep(parent.slot, wantedBy(program, FIRST))).toBeUndefined()
    memoryCalls(kernel).passKept(parent.slot, child.slot)
    expect(kernel.keptFor(child.slot)).toBe(number)
    beginWorker(beside)
    addProgram(beside, PROGRAM, kind)
    const job = { kind, module: PROGRAM, block: 0, bytes: 0, value: 0, arena: 0, from: 0 }
    // The page may never deliver the message. The sender can still run the process here.
    for (const queue of [false, true]) {
      expect(dispatchJob(kernel, child.slot, job, queue)).toBe(false)
      expect(queuedJobs(kernel)).toBe(0)
      expect(mine.memoryFor(program, child.slot, FIRST).memory.number).toBe(number)
    }
    other.learn(known)
    expect(dispatchJob(kernel, child.slot, job, true)).toBe(true)
    expect(nextJob(beside)).toBe(child.slot)
    expect(other.memoryFor(program, child.slot, FIRST).memory.number).toBe(number)
  },
)

/** Stop once between counting the new pages and asking the engine for them. */
class Growing extends WebAssembly.Memory {
  before: (() => void) | undefined
  override grow(pages: number): number {
    if (pages === 0) return super.grow(0)
    const before = this.before
    this.before = undefined
    before?.()
    return super.grow(pages)
  }
}
function growing(limit = GROWTH_LIMITS) {
  const { kernel, tasks, mine, other } = twoWorkers(limit)
  const memory = new Growing({ initial: FIRST, maximum: USUAL, shared: true })
  const number = giveMemory(kernel, tasks[0]!.slot, USUAL, FIRST)
  mine.learn({ number, memory, most: USUAL })
  other.learn({ number, memory, most: USUAL })
  memoryCalls(kernel).setMemoryPages(number, FIRST)
  expect(kernel.memoryPages(number)).toBe(FIRST)
  const sizes = () => [
    memory.buffer.byteLength / PAGE,
    kernel.memoryAt(number).size,
    kernel.sharedHeld(),
  ]
  const grow = (by: SharedImages, pages = MORE) => by.get(number).grow(pages, () => {})
  return { memory, number, sizes, grow, mine, other }
}

test("two threads grow at once and the one that retries uses the pages already added", () => {
  const { memory, sizes, grow, mine, other } = growing()
  let first = 0
  memory.before = () => {
    first = grow(mine)
  }
  const second = grow(other)
  expect([first, second]).toEqual([FIRST, FIRST + MORE])
  const both = FIRST + 2 * MORE
  expect(sizes()).toEqual([both, both, both])
})
const LAST = FIRST + MORE
test.each([
  { ...GROWTH_LIMITS, shared: LAST },
  { ...GROWTH_LIMITS, pages: LAST },
  { ...GROWTH_LIMITS, pages: LAST + MORE, small: LAST, spare: MORE },
])("the last pages count before the engine grows the memory: %j", (limits) => {
  const { memory, sizes, grow, mine, other } = growing(limits)
  let refused = 0
  memory.before = () => {
    refused = grow(mine)
  }
  const first = grow(other)
  expect([first, refused]).toEqual([FIRST, -1])
  expect(sizes()).toEqual([LAST, LAST, LAST])
})
test("when the engine refuses one growth the other thread keeps its pages", () => {
  const { memory, sizes, grow, mine, other } = growing()
  let during: number[] = []
  memory.before = () => {
    grow(mine, 1)
    during = sizes()
    throw new RangeError("Out of memory")
  }
  expect(grow(other)).toBe(-1)
  const kept = FIRST + 1
  expect(sizes()).toEqual([kept, kept, kept])
  expect(during).toEqual([kept, kept + MORE, kept + MORE])
})

test("the page that tells a new WebKit instance about a growth counts too", () => {
  const { mine, other, number, grow, sizes } = growing()
  mine.get(number).makeOn(() => grow(other))
  const pages = FIRST + MORE + 1
  expect(sizes()).toEqual([pages, pages, pages])
})
