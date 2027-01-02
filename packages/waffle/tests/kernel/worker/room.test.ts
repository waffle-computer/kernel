/** A call that needs more memory than there is waits while all Workers give up what they only keep, for as long as that helps. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { EIO, ENOEXEC, ENOMEM } from "../../../kernel/abi/wire.ts"
import {
  LAST_TRIES,
  MemoryBudget,
  ROOM_TRIES,
} from "../../../kernel/worker/instances/memory-budget.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { PAGE, type Program } from "../../../kernel/worker/program.ts"
import { SharedImages, wantedBy } from "../../../kernel/worker/shared-images.ts"
import { Slots } from "../../../kernel/worker/instances/slots.ts"
import { ForRoom, type Task } from "../../../kernel/worker/task/task.ts"
import type { WorkerKernel as Kernel } from "../../../kernel/worker/task/binding.ts"
import { memoryCalls, giveMemory, countPages } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld, newWorker, OTHER } from "../world.ts"

await chooseForFile(afterAll)

/** There is room for two that are large, but not beside what somebody keeps or for a third one. */
const [ALL, LARGE, KEPT] = [150, 60, 40]
/** The most that the memories of programs with threads have together. */
const SHARED = 100

interface Worker {
  readonly kernel: Kernel
  /** What it only keeps, and how often it was to give that up. */
  kept: number
  asked: number
}
function worker(kernel: Kernel): Worker {
  const made: Worker = { kernel, kept: 0, asked: 0 }
  kernel.onStarving = () => {
    countPages(kernel, -made.kept)
    made.kept = 0
    made.asked++
  }
  return made
}
/** Two Workers. In the first one a large program wants to fork. The memories of programs with threads have `shared` pages. */
function scene(shared = 0) {
  const { kernel, at, tasks } = makeWorld()
  const mine = worker(kernel)
  const other = worker(newWorker(kernel.memory, at, OTHER, []).kernel)
  const budget = new MemoryBudget(mine.kernel, () => mine.kernel.onStarving?.(false), {
    pages: ALL,
    spare: 0,
    small: 0,
    shared: SHARED,
  })
  const p = tasks[0]!
  if (shared > 0) giveMemory(kernel, tasks[1]!.slot, shared, shared)
  countPages(mine.kernel, LARGE)
  const fork = (): number => {
    p.deadline = Infinity
    p.needsRoom = ForRoom.NO
    return budget.room(p, p, () => budget.refusal(LARGE))
  }
  return { mine, other, budget, p, fork }
}
type Scene = ReturnType<typeof scene>
const [NONE, FOR_NOW, FOR_GOOD] = ["none", "for now", "for good"]
const keeps = (one: Worker): void => {
  one.kept = KEPT
  countPages(one.kernel, KEPT)
}
const waits = ({ p, fork }: Scene): void => {
  const isFirst = p.rounds === undefined
  expect(fork()).toBe(BLOCK)
  expect(p.needsRoom).toBe(isFirst ? ForRoom.BEGINS : ForRoom.GOES_ON)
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
  countPages(other.kernel, LARGE)
  waits(all)
  await untilOver(all)
  expect(fork()).toBe(-ENOMEM)
  expect([mine.asked, p.rounds]).toEqual([2, undefined])
  // Its next fork asks anew.
  waits(all)
})
test("what its own Worker keeps only since it asked is given up as well", async () => {
  const all = scene()
  const { mine, other, fork } = all
  // A program that runs, and ends while the fork waits.
  countPages(mine.kernel, KEPT)
  waits(all)
  mine.kept = KEPT
  await untilOver(all)
  expect(fork()).toBe(0)
  expect([mine.asked, other.asked]).toEqual([2, 0])
})
test("as long as the others give up something it asks again, but not for ever", async () => {
  const all = scene()
  const { mine, other, fork } = all
  countPages(other.kernel, LARGE)
  for (let round = 0; round < ROOM_TRIES; round++) {
    waits(all)
    await untilOver(all)
    countPages(other.kernel, -1)
  }
  expect(fork()).toBe(-ENOMEM)
  expect(mine.asked).toBe(ROOM_TRIES + 1)
})
test("what is larger than all together may have is refused at once", () => {
  const { mine, budget, p } = scene()
  const at = { rounds: undefined }
  expect(budget.room(p, p, () => budget.refusal(ALL + 1))).toBe(-ENOMEM)
  expect(budget.hold(p, at, (ALL + 1) * PAGE)).toBe(-ENOMEM)
  expect(mine.asked).toBe(0)
})
test("what doesn't fit is never counted, not even for a moment, so others get what is there", () => {
  const { mine, budget, p } = scene()
  const counts = spyOn(mine.kernel.changes, "reserveMemory")
  const hold = (pages: number): unknown => budget.hold(p, { rounds: undefined }, pages * PAGE)
  expect([hold(ALL + 1), hold(ALL - LARGE + 1)]).toEqual([-ENOMEM, BLOCK])
  expect(budget.holdNow((ALL - LARGE + 1) * PAGE)).toBeUndefined()
  expect(counts).not.toHaveBeenCalled()
  expect(hold(ALL - LARGE)).toBeObject()
  expect(counts).toHaveBeenCalledTimes(1)
})
test("an empty memory for later without room is never counted either", () => {
  const { mine, other, budget } = scene()
  countPages(other.kernel, ALL - LARGE)
  const counts = spyOn(mine.kernel.changes, "reserveMemory")
  expect(budget.empty(undefined, 1)).toBeUndefined()
  expect(counts).not.toHaveBeenCalled()
  countPages(other.kernel, -1)
  expect(budget.empty(undefined, 1)).toBeInstanceOf(WebAssembly.Memory)
  expect(counts).toHaveBeenCalledTimes(1)
  expect(mine.kernel.memoryHeld()).toBe(ALL)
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
/** So often a call of `p` waits before it hears something else than `BLOCK`, but at most `most` times. */
async function rounds(p: Task, call: () => number, most: number): Promise<number> {
  for (let round = 0; round < most; round++) {
    if (call() !== BLOCK) return round
    await untilOver({ p })
  }
  return most
}
test("an engine without memory may have some after each round, though nobody has given up anything", async () => {
  const { budget, p } = scene()
  const fails = (): number => budget.room(p, p, () => new RangeError("Out of memory"))
  expect(await rounds(p, fails, Infinity)).toBe(ROOM_TRIES)
})
test("whoever would end waits longer, and then others may have ended", async () => {
  const { other, budget, p } = scene()
  countPages(other.kernel, LARGE)
  const goOn = (): number => budget.room(p, p, () => budget.refusal(LARGE), true)
  expect(await rounds(p, goOn, ROOM_TRIES + 1)).toBe(ROOM_TRIES + 1)
  expect(p.rounds?.left).toBe(LAST_TRIES - ROOM_TRIES - 1)
  countPages(other.kernel, -LARGE)
  expect(goOn()).toBe(0)
})
test("whatever else is wrong is no reason to wait", () => {
  const { mine, budget, p } = scene()
  const wrong = [new WebAssembly.LinkError("no such import"), new TypeError("no network")]
  expect(wrong.map((error) => budget.room(p, p, () => error))).toEqual([-ENOEXEC, -EIO])
  expect([mine.asked, p.rounds]).toEqual([0, undefined])
})
test("memories that threads share count for everybody", async () => {
  // Without them there would be room for the child.
  const all = scene(KEPT)
  waits(all)
  await untilOver(all)
  expect(all.fork()).toBe(-ENOMEM)
})
test("nobody waits when only they are in the way, because no engine gives one back", () => {
  const { mine, budget, p, fork } = scene(ALL - LARGE + 1)
  countPages(mine.kernel, -LARGE)
  expect(fork()).toBe(-ENOMEM)
  expect(budget.hold(p, { rounds: undefined }, LARGE * PAGE)).toBe(-ENOMEM)
  expect(mine.asked).toBe(0)
})
interface Answer {
  readonly answer: number
  readonly rounds: number
  /** So long it would have waited in all. */
  readonly ms: number
}
/** More than any wait may have. */
const TOO_MANY = 10 * LAST_TRIES
/** Asks until there is an answer. Each wait is over at once. `why` tells in each round why there is no room, if there is none. */
function answerOf({ budget, p }: Scene, why: (round: number) => unknown): Answer {
  let ms = 0
  for (let round = 1; round < TOO_MANY; round++) {
    const began = performance.now()
    const answer = budget.room(p, p, () => why(round))
    if (answer !== BLOCK) return { answer, rounds: round, ms }
    ms += p.deadline - began
    p.rounds = { ...p.rounds!, until: 0 }
  }
  throw new Error("it waits for ever")
}
const EXHAUSTED = new RangeError("Out of memory")
/** In the last one it hears that there is none. */
const MOST_ROUNDS = ROOM_TRIES + 1
/** So long Chromium keeps the memory of a Worker that stands still, after the page has ended it. */
const CHROMIUM_MS = 2000
/** The engine never has memory, and so many Workers are on their way out in each round. */
function neverWith(all: Scene, leaving: (round: number) => number): Answer {
  return answerOf(all, (round) => {
    all.mine.kernel.words[G.Leaving] = leaving(round)
    return EXHAUSTED
  })
}
test("it asks the engine until Workers that have been ended have given back their memories", () => {
  const all = scene()
  const shortly = neverWith(all, () => 0)
  expect(shortly).toMatchObject({ answer: -ENOMEM, rounds: MOST_ROUNDS })
  expect(shortly.ms).toBeLessThan(CHROMIUM_MS)
  const longer = neverWith(all, () => 1)
  expect(longer).toMatchObject({ answer: -ENOMEM, rounds: LAST_TRIES + 1 })
  expect(longer.ms).toBeGreaterThan(CHROMIUM_MS)
})
test.each([2, MOST_ROUNDS])(
  "its wait becomes a long one when they are ended only before round %d",
  (since) => {
    const { answer, rounds, ms } = neverWith(scene(), (round) => (round < since ? 0 : 1))
    expect([answer, rounds]).toEqual([-ENOMEM, since + LAST_TRIES])
    expect(ms).toBeGreaterThan(CHROMIUM_MS)
  },
)
test("that happens once in a wait, however often others are ended", () => {
  const others = (round: number): number => (round > ROOM_TRIES ? round % 2 : 0)
  const all = scene()
  const { answer, rounds } = neverWith(all, others)
  expect(answer).toBe(-ENOMEM)
  expect(rounds).toBeGreaterThan(MOST_ROUNDS)
  expect(rounds).toBeLessThanOrEqual(ROOM_TRIES + LAST_TRIES + 1)
  // The next one begins anew.
  expect(neverWith(all, () => 1).rounds).toBe(LAST_TRIES + 1)
})
test("once they are all gone it asks as often as at any other time", () => {
  const before = 2
  const { answer, rounds } = neverWith(scene(), (round) => (round > before ? 0 : 1))
  expect([answer, rounds]).toEqual([-ENOMEM, before + MOST_ROUNDS])
})
test("they change nothing when it is the programs that have what they may", () => {
  const all = scene()
  all.mine.kernel.words[G.Leaving] = 1
  countPages(all.other.kernel, LARGE)
  // Each time they give up a little, or nobody would ask again.
  const { answer, rounds } = answerOf(all, () => {
    countPages(all.other.kernel, -1)
    return all.budget.refusal(LARGE)
  })
  expect([answer, rounds]).toEqual([-ENOMEM, MOST_ROUNDS])
})
/** What takes its time, and works once `hasRoom`. It says how often it was tried. */
function making(
  hasRoom: (tries: number) => boolean,
  error: unknown = new RangeError("Out of memory"),
) {
  let tries = 0
  const make = async (): Promise<{ readonly tries: number }> => {
    if (!hasRoom(++tries)) throw error
    return { tries }
  }
  return { make, tries: () => tries }
}
const always = (): boolean => true
test("what takes its time is tried again once its own Worker has given up, and then the others do too", async () => {
  const { mine, other, budget } = scene()
  const { make } = making(() => mine.asked > 0)
  expect(await budget.roomToMake(make, always, always)).toEqual({ tries: 2 })
  // The engine of the page is at its end, and another Worker may be the next that it refuses.
  for (let i = 0; i < 2; i++) other.kernel.helpStarving()
  expect([mine.asked, other.asked]).toEqual([1, 1])
})
test("what works the first time asks nobody", async () => {
  const { mine, other, budget } = scene()
  expect(await budget.roomToMake(making(always).make, always, always)).toEqual({ tries: 1 })
  other.kernel.helpStarving()
  expect([mine.asked, other.asked]).toEqual([0, 0])
})
test("it waits for the others as often as a call does, and then says what was wrong", async () => {
  const { mine, other, budget } = scene()
  const error = new RangeError("Out of memory")
  const { make, tries } = making(() => false, error)
  let given = 0
  other.kernel.onStarving = () => given++
  const watch = setInterval(() => other.kernel.helpStarving(), 1)
  const failed = await budget.roomToMake(make, always, always).catch((thrown: unknown) => thrown)
  clearInterval(watch)
  expect(failed).toBe(error)
  expect([tries(), mine.asked]).toEqual([ROOM_TRIES + 2, ROOM_TRIES + 1])
  expect(given).toBeGreaterThan(1)
})
test("what takes its time waits longer too while Workers that have been ended have their memories", async () => {
  const { mine, budget } = scene()
  mine.kernel.words[G.Leaving] = 1
  const tries = ROOM_TRIES + 3
  const { make } = making((tried) => tried === tries)
  expect(await budget.roomToMake(make, always, always)).toEqual({ tries })
})
/** It tries once, and again when its own Worker has given up something, and then after each wait. */
const MOST_TRIES = ROOM_TRIES + 2
test("so it does when they are ended only before its last try", async () => {
  const { mine, budget } = scene()
  const { make } = making((tried) => {
    if (tried === MOST_TRIES) mine.kernel.words[G.Leaving] = 1
    return tried > MOST_TRIES
  })
  expect(await budget.roomToMake(make, always, always)).toEqual({ tries: MOST_TRIES + 1 })
})
test("it waits as often as at any other time once they are all gone", async () => {
  const { mine, budget } = scene()
  const { words } = mine.kernel
  words[G.Leaving] = 1
  const before = 2
  const { make, tries } = making((tried) => {
    if (tried > before) words[G.Leaving] = 0
    return false
  })
  const failed = budget.roomToMake(make, always, always)
  await expect(failed).rejects.toThrow("Out of memory")
  expect(tries()).toBe(before + ROOM_TRIES + 1)
})
test("it ends at once for another reason, or when nobody wants it after a wait", async () => {
  const { mine, budget } = scene()
  const { make, tries } = making(() => false)
  const ends = (isWanted: () => boolean, mayComeLater = always): Promise<unknown> =>
    budget.roomToMake(make, isWanted, mayComeLater).catch(String)
  expect(await ends(always, () => false)).toContain("Out of memory")
  expect(await ends(() => false)).toContain("Out of memory")
  expect([tries(), mine.asked]).toEqual([2, 0])
  // It is asked after each try and again after each wait, so the sixth time is after the second wait.
  let asked = 0
  expect(await ends(() => ++asked < 6)).toContain("Out of memory")
  expect(tries()).toBe(2 + 3)
})

/** Why a program with threads that begins with so many pages can't get a memory. */
function shares({ mine, budget, p }: Scene, pages: number): string {
  const images = new SharedImages(mine.kernel, budget, {})
  const program = { shared: true, first: { pages }, tables: 0 } as Program
  const why = images.keep(p.slot, wantedBy(program))
  memoryCalls(mine.kernel).giveUpMemory(p.slot)
  if (why) return why.isForGood ? FOR_GOOD : FOR_NOW
  return NONE
}
test("one more of them is refused for good when they have all that they may", () => {
  const all = scene(SHARED - 1)
  countPages(all.mine.kernel, -LARGE)
  expect([shares(all, 1), shares(all, 2)]).toEqual([NONE, FOR_GOOD])
  expect(all.mine.kernel.memoryHeld()).toBe(0)
})
test("one of them may go in later when a program is in the way", () => {
  const all = scene(KEPT)
  expect(shares(all, LARGE)).toBe(FOR_NOW)
  countPages(all.mine.kernel, -LARGE)
  expect(shares(all, LARGE)).toBe(NONE)
})

/** For a Worker that keeps nothing itself. */
const NO_BUDGET = {
  count: () => {},
  empty: () => undefined,
  emptyFor: () => {
    throw new RangeError("could not allocate memory")
  },
  gone: () => {},
  memories: 0,
}
test("the engine collects once what a Worker has let go, however often somebody asks for room", () => {
  let [gone, attempts, hasMemory] = [1, 0, true]
  const others = (): number => gone
  const slots = new Slots(NO_BUDGET, undefined, undefined, others, () => {
    attempts++
    return hasMemory
  })
  /** How often it was to collect while somebody asked again and again. */
  const asked = (isExhausted: boolean): number => {
    const before = attempts
    for (let i = 0; i < ROOM_TRIES; i++) {
      slots.makeRoom(isExhausted)
      gone = 0
    }
    return attempts - before
  }
  expect(asked(false)).toBe(1)
  // As long as it has a memory to give, it may have collected nothing. That matters to an engine that has none elsewhere.
  expect(asked(true)).toBe(ROOM_TRIES)
  hasMemory = false
  expect([asked(true), asked(true)]).toEqual([1, 0])
  gone = 1
  expect(asked(false)).toBe(1)
  // So does what a tool of this Worker had.
  expect(asked(false)).toBe(0)
  slots.leftBehind()
  expect(asked(false)).toBe(1)
})
test("the other Workers hear whether the programs have what they may, or an engine had no memory", () => {
  const { mine, other } = scene()
  const heard: boolean[] = []
  other.kernel.onStarving = (isExhausted) => heard.push(isExhausted)
  const hears = (...asked: readonly boolean[]): boolean[] => {
    heard.length = 0
    for (const isExhausted of asked) mine.kernel.starve(isExhausted)
    for (let i = 0; i < 2; i++) other.kernel.helpStarving()
    return heard.slice()
  }
  expect([hears(false), hears(true), hears()]).toEqual([[false], [true], []])
  expect(hears(true, false, false)).toEqual([true])
  // One that asks for itself still hears the others.
  mine.kernel.starve(true)
  other.kernel.starve(false)
  expect(hears()).toEqual([true])
})
