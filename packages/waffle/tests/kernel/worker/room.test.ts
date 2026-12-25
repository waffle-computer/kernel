/** A call that needs more memory than there is waits while all Workers give up what they only keep, for as long as that helps. */
import { expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { EIO, ENOMEM } from "../../../kernel/abi/wire.ts"
import { MemoryBudget, ROOM_TRIES } from "../../../kernel/worker/memory-budget.ts"
import { PAGE } from "../../../kernel/worker/program.ts"
import { Kernel, kernelLayout, newMemory, Task } from "../core.ts"

/** There is room for two that are large, but not beside what somebody keeps or for a third one. */
const [ALL, LARGE, KEPT] = [150, 60, 40]

interface Worker {
  readonly kernel: Kernel
  /** What it only keeps, and how often it was to give that up. */
  kept: number
  asked: number
}
function worker(kernel: Kernel): Worker {
  const made: Worker = { kernel, kept: 0, asked: 0 }
  kernel.onStarving = () => {
    kernel.countMemory(-made.kept)
    made.kept = 0
    made.asked++
  }
  return made
}
/** Two Workers. In the first one a large program wants to fork. */
function scene() {
  const at = kernelLayout({})
  const memory = newMemory(at)
  const [mine, other] = [0, 1].map((number) => worker(new Kernel(memory, at, number))) as [
    Worker,
    Worker,
  ]
  const budget = new MemoryBudget(mine.kernel, () => mine.kernel.onStarving?.(), {
    pages: ALL,
    spare: 0,
    small: 0,
  })
  const p = new Task(0, 1)
  mine.kernel.countMemory(LARGE)
  const fork = (): number => {
    p.deadline = Infinity
    p.needsRoom = false
    return budget.roomFor(p, p, LARGE, () => (budget.hasRoom(LARGE) ? 0 : BLOCK))
  }
  return { mine, other, budget, p, fork }
}
type Scene = ReturnType<typeof scene>
const keeps = (one: Worker): void => {
  one.kept = KEPT
  one.kernel.countMemory(KEPT)
}
const waits = ({ p, fork }: Scene): void => {
  expect(fork()).toBe(BLOCK)
  expect(p.needsRoom).toBe(true)
  expect(p.deadline).toBeLessThan(Infinity)
}
const untilOver = ({ p }: Pick<Scene, "p">): Promise<void> =>
  Bun.sleep(Math.max(0, p.deadline - performance.now()) + 1)

test("its own Worker gives up first, and nobody waits when that is enough", () => {
  const { mine, other, p, fork } = scene()
  keeps(mine)
  expect(fork()).toBe(0)
  other.kernel.helpStarving()
  expect([mine.asked, other.asked, p.rounds]).toEqual([1, 0, undefined])
})
test("then it waits for the others, and each of them gives up once", () => {
  const all = scene()
  const { mine, other, p, fork } = all
  keeps(other)
  waits(all)
  const { deadline } = p
  // Something else has woken it.
  waits(all)
  expect(p.deadline).toBe(deadline)
  for (const { kernel } of [other, mine, other]) kernel.helpStarving()
  expect([mine.asked, other.asked]).toEqual([1, 1])
  expect(fork()).toBe(0)
  expect(p.rounds).toBeUndefined()
})
test("it hears that there is no room once nobody has given up anything", async () => {
  const all = scene()
  const { mine, other, p, fork } = all
  other.kernel.countMemory(LARGE)
  waits(all)
  await untilOver(all)
  expect(fork()).toBe(-ENOMEM)
  expect([mine.asked, p.rounds]).toEqual([1, undefined])
  // Its next fork asks anew.
  waits(all)
})
test("as long as the others give up something it asks again, but not for ever", async () => {
  const all = scene()
  const { mine, other, fork } = all
  other.kernel.countMemory(LARGE)
  for (let round = 0; round < ROOM_TRIES; round++) {
    waits(all)
    await untilOver(all)
    other.kernel.countMemory(-1)
  }
  expect(fork()).toBe(-ENOMEM)
  expect(mine.asked).toBe(ROOM_TRIES)
})
test("what is larger than all together may have is refused at once", () => {
  const { mine, budget, p } = scene()
  const at = { rounds: undefined }
  expect(budget.roomFor(p, p, ALL + 1, () => 0)).toBe(-ENOMEM)
  expect(budget.hold(p, at, (ALL + 1) * PAGE)).toBe(-ENOMEM)
  expect(mine.asked).toBe(0)
})
test("the bytes of a program wait for room like a fork, and count once there is some", async () => {
  const { mine, other, budget, p } = scene()
  const at = { rounds: undefined }
  keeps(other)
  expect(budget.hold(p, at, LARGE * PAGE)).toBe(BLOCK)
  expect(at.rounds).toBeDefined()
  expect(p.rounds).toBeUndefined()
  other.kernel.helpStarving()
  const held = budget.hold(p, at, LARGE * PAGE)
  expect(mine.kernel.memoryHeld()).toBe(LARGE * 2)
  if (typeof held === "number") throw new Error(`refused: ${held}`)
  held.back()
  expect(mine.kernel.memoryHeld()).toBe(LARGE)
})
test("an engine without memory may have some after each round, though nobody has given up anything", async () => {
  const { mine, budget, p } = scene()
  const fails = (): number => budget.roomFor(p, p, LARGE, () => -ENOMEM)
  for (let round = 0; round < ROOM_TRIES; round++) {
    expect(fails()).toBe(BLOCK)
    await untilOver({ p })
  }
  expect(fails()).toBe(-ENOMEM)
  expect(mine.asked).toBe(ROOM_TRIES)
})
test("whoever would end waits longer, and then others may have ended", async () => {
  const { other, budget, p } = scene()
  other.kernel.countMemory(LARGE)
  const at = { rounds: undefined }
  const goOn = (): number =>
    budget.roomToGoOn(p, at, LARGE, () => (budget.hasRoom(LARGE) ? 0 : BLOCK))
  for (let round = 0; round <= ROOM_TRIES; round++) {
    expect(goOn()).toBe(BLOCK)
    await untilOver({ p })
  }
  other.kernel.countMemory(-LARGE)
  expect(goOn()).toBe(0)
})
test("whatever else is wrong is no reason to wait", () => {
  const { mine, budget, p } = scene()
  expect(budget.roomFor(p, p, LARGE, () => -EIO)).toBe(-EIO)
  expect([mine.asked, p.rounds]).toEqual([0, undefined])
})
