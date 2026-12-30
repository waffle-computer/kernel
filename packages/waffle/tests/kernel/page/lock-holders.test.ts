/**
 * Two may never have the lock at once, also when a Worker is ended while it has it. One thread plays the page and all Workers.
 * The lock's `chaos` runs after a look at who has it and before what follows from that look, so each test has exactly one order.
 */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Condemned } from "../../../kernel/tables/process.ts"
import { DISK_OWNER, G, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import {
  Files,
  Kernel,
  LockMisused,
  SharedStore,
  loseDisk,
  newMemory,
  formatFiles,
} from "../core.ts"
import { Head, LOCK_WAITERS, Durable } from "../../../kernel/tables/store.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

// This tries objects that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

/** Numbers of Workers. In the lock they are one more. */
const [OTHER, GONE] = [2, 3] as const
/** In the lock, as the two before are not. */
const DISK = DISK_OWNER + 1
const HALF_MADE = 77
/** No test here takes so long. */
const HANG_MS = 60_000

class Ended extends Error {}

function scene() {
  const at = kernelLayout({ pages: 512, processes: 64 })
  const memory = newMemory(at)
  formatFiles(memory, at, Durable.NO)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = page.mutex.mayPark = false
  page.handles = files
  const start = (number: number): Kernel => {
    const worker = new Kernel(memory, at, number)
    worker.begin()
    return worker
  }
  const storeOf = (number: number): Files => new Files(memory, at, number + 1)
  return { page, files, start, storeOf, other: start(OTHER), gone: start(GONE) }
}
function thrownBy(work: () => void): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  return undefined
}
/** What happens the next time that somebody has looked at `kernel`'s lock and has not yet acted on it. */
function meanwhile({ mutex }: Kernel | { mutex: Files["lock"] }, happens: () => void): void {
  mutex.chaos = () => {
    mutex.chaos = undefined
    happens()
  }
}
/** The page tells the Worker to stop, which wins the lock once more and is ended before it gives it back. */
function endWithTheLock(page: Kernel, gone: Kernel): void {
  page.condemn(gone.worker)
  meanwhile(gone, () => {
    throw new Ended()
  })
  expect(() => gone.lock()).toThrow(Ended)
  expect(page.mutex.holder).toBe(gone.worker + 1)
}
/** It has the lock and is in the middle of a change. */
function beginChange(worker: Kernel): number {
  worker.lock()
  const before = worker.words[G.Blocks]!
  worker.set(G.Blocks, HALF_MADE)
  return before
}
function endChange(worker: Kernel, before: number): void {
  expect(worker.mutex.held()).toBe(true)
  expect(worker.words[G.Blocks]).toBe(HALF_MADE)
  worker.set(G.Blocks, before)
  worker.commit()
}

test("the page buries a Worker, and somebody else takes the lock over just before the page does", async () => {
  const { page, other, gone } = scene()
  endWithTheLock(page, gone)
  let before = 0
  meanwhile(page, () => (before = beginChange(other)))
  const recovered = page.recover(GONE)
  endChange(other, before)
  expect(await recovered).toEqual({ heldLock: false, undone: 0 })
  expect(page.mutex.holder).toBe(0)
  expect(auditKernel(page)).toEqual([])
})

test("the same with the file store alone: the change of the one who is alive is not undone", () => {
  const { page, files, other, gone } = scene()
  endWithTheLock(page, gone)
  let before = 0
  meanwhile({ mutex: files.lock }, () => (before = beginChange(other)))
  // The page may not wait, so it hears that the lock is taken.
  expect(() => files.recover(GONE + 1)).toThrow("the lock is with 3")
  endChange(other, before)
  expect(files.recover(GONE + 1)).toBe(0)
  expect(page.mutex.holder).toBe(0)
})

test("a Worker waits for the lock of one that is gone, and the number belongs to a new one before it takes it", async () => {
  const { page, start, other, gone } = scene()
  endWithTheLock(page, gone)
  let next: Kernel | undefined
  let before = 0
  meanwhile(other, () => {
    // Both are over when they return, because the lock is free.
    void page.recover(GONE)
    void page.revive(GONE)
    next = start(GONE)
    before = beginChange(next)
  })
  const seen = other.whenTaken(() => other.words[G.Blocks])
  endChange(next!, before)
  expect(await seen).toBe(before)
  expect(page.mutex.holder).toBe(0)
  expect(auditKernel(page)).toEqual([])
})

// It may win the lock once more, and be cut off before it looks whether it may keep it.
test.each([
  ["what a host does after a throw", (worker: Kernel): void => worker.abandon()],
  ["its next change", (worker: Kernel): void => worker.lock()],
] as const)(
  "a Worker that was told to stop is cut off with the lock, and goes on with %s: it changes nothing",
  (_, goOn) => {
    const { page, other, gone } = scene()
    endWithTheLock(page, gone)
    let before = 0
    meanwhile(gone, () => (before = beginChange(other)))
    expect(() => goOn(gone)).toThrow(Condemned)
    endChange(other, before)
    expect(page.mutex.holder).toBe(0)
    expect(auditKernel(page)).toEqual([])
  },
)

test.each([
  ["the kernel", (worker: Kernel): void => worker.abandon()],
  ["the file store", (_: Kernel, files: Files): void => void files.rollback()],
] as const)(
  "a Worker that was told to stop is cut off with the lock, and somebody takes it while %s tidies up: the other change stays",
  (_, tidyUp) => {
    const { page, storeOf, other, gone } = scene()
    const files = storeOf(GONE)
    gone.handles = files
    endWithTheLock(page, gone)
    let before = 0
    for (const lock of [gone.mutex, files.lock]) {
      const held = spyOn(lock, "held").mockImplementationOnce(() => {
        held.mockRestore()
        const isHeld = lock.held()
        before = beginChange(other)
        return isHeld
      })
    }
    expect(() => tidyUp(gone, files)).toThrow(Condemned)
    endChange(other, before)
    expect(page.mutex.holder).toBe(0)
    expect(auditKernel(page)).toEqual([])
  },
)

test("a Worker that was told to stop has waited for the lock without sleeping: it changes nothing", async () => {
  const { page, other, gone } = scene()
  endWithTheLock(page, gone)
  let before = 0
  meanwhile(gone, () => (before = beginChange(other)))
  let isChanged = false
  const waited = gone.mutex.whenTaken(() => void (isChanged = true))
  endChange(other, before)
  await expect(waited).rejects.toThrow(Condemned)
  expect(isChanged).toBe(false)
  expect(page.mutex.holder).toBe(0)
})

test("a number can be used again and again, and each Worker that has it is told apart", async () => {
  const { page, start, gone } = scene()
  let before: Kernel = gone
  const words = new Set([before.mutex.mine])
  for (let turn = 1; turn <= 5; turn++) {
    // Every second one ends by itself, in the middle of a change.
    const isAsked = turn % 2 === 0
    if (isAsked) endWithTheLock(page, before)
    else beginChange(before)
    expect(await page.recover(GONE)).toEqual({ heldLock: true, undone: isAsked ? 0 : 1 })
    await page.revive(GONE)
    before = start(GONE)
    before.update(() => before.set(G.Blocks, before.words[G.Blocks]!))
    words.add(before.mutex.mine)
    expect(words.size).toBe(turn + 1)
  }
  expect(auditKernel(page)).toEqual([])
})

test("somebody notes that they wait just before the lock is taken over: they are woken afterwards", async () => {
  const { page, files, gone } = scene()
  endWithTheLock(page, gone)
  meanwhile(page, () => {
    Atomics.or(files.w, Head.LOCK, LOCK_WAITERS)
  })
  expect(await page.recover(GONE)).toEqual({ heldLock: true, undone: 0 })
  expect(page.mutex.holder).toBe(0)
})

test("the disk Worker is gone with the lock, and somebody notes that they wait: the lock is free", () => {
  const { files, page } = scene()
  const disk = new SharedStore(page.memory, page.at, DISK)
  disk.begin()
  loseDisk(files.w, files.at, DISK)
  expect(page.mutex.holder).toBe(0)
  page.update(() => page.set(G.Blocks, page.words[G.Blocks]!))
})

test("nobody is told to stop in the middle of a change when the page gives everything up", async () => {
  const { page, files, other } = scene()
  const before = beginChange(other)
  const mark = Head.RETIRED + OTHER + 1
  const stopped = page.whenFree(() => page.dismissAll())
  expect(files.w[mark]).toBe(other.mutex.alive)
  endChange(other, before)
  await stopped
  expect(files.w[mark]).not.toBe(other.mutex.alive)
  expect(other.mutex.tryTake()).toBe(false)
})

// What the checks of the lock find. Each fault is made by hand, as it was before the lock compared.
const pretend = ({ files }: ReturnType<typeof scene>, owner: number): void => {
  Atomics.store(files.w, Head.LOCK, owner)
}

test("two at work: the second one is found as soon as it begins", () => {
  const all = scene()
  const { files, other, gone } = all
  beginChange(other)
  pretend(all, 0)
  expect(() => gone.lock()).toThrow("4 has the lock, and 3 is at work under it")
  expect(files.w[Head.UNDO]).toBe(1)
})

test("two at work: the message says what became of the first one, and who took the lock from it", async () => {
  const { page, start, other } = scene()
  const early = start(GONE + 1)
  page.condemn(GONE + 1)
  // Nobody gives the lock back at the end. A recovery that isn't over by then would ask for it during all later tests.
  await page.recover(GONE + 1)
  await page.revive(GONE + 1)
  const late = start(GONE + 1)
  beginChange(late)
  // As if the first one, which was thought to be gone, gave back what it took for its own.
  early.mutex.releaseFor(early.mutex.owner)
  const error = thrownBy(() => other.lock())
  expect(error).toBeInstanceOf(LockMisused)
  const [what, numbers = "", ...stacks] = String(error).split("\n")
  expect(what).toBe("Error: lock misused: 3 has the lock, and 5 is at work under it")
  const [word, mark, entries, now, began, told, lostBy, lostTo, lostAt] = numbers
    .split(/[ ,]/)
    .map(Number)
  expect({ word, mark, entries }).toEqual({
    word: late.mutex.mine,
    mark: late.mutex.alive,
    entries: 1,
  })
  expect({ lostBy, lostTo }).toEqual({ lostBy: late.mutex.mine, lostTo: early.mutex.mine })
  for (const time of [began, told, lostAt]) expect((now! - time!) | 0).toBeWithin(0, HANG_MS)
  const found = stacks.findIndex((line) => line.startsWith("now: "))
  expect(stacks.slice(0, found).join("\n")).toContain("releaseFor")
  expect(stacks.slice(found).join("\n")).toContain("thrownBy")
})

test("a lock that was taken from somebody at work is found when that one gives it back, also when it has it again by then", () => {
  const all = scene()
  const { files, other } = all
  beginChange(other)
  const word = files.w[Head.LOCK]!
  Atomics.store(files.w, Head.AT_WORK, 0)
  pretend(all, word)
  expect(() => other.commit()).toThrow("3 gives the lock back, and 0 is at work under it")
})

test("a full stack cuts a call short when it has the lock and hasn't noted its work: the next one goes on and frees the lock", () => {
  const all = scene()
  const { files, other } = all
  // It is the same when the end is noted already, and the lock not yet given back.
  pretend(all, other.mutex.mine)
  expect(files.w[Head.AT_WORK]).toBe(0)
  other.update(() => other.set(G.Blocks, other.words[G.Blocks]!))
  expect(other.mutex.holder).toBe(0)
  expect(files.w[Head.AT_WORK]).toBe(0)
})

test("whoever tells a Worker to stop must have the lock", () => {
  const { page, other } = scene()
  beginChange(other)
  expect(() => page.mutex.retire(1)).toThrow("tells 1 to stop, and 3 has the lock")
})

test("whoever gives a Worker's number free must have the lock", () => {
  const { page, files, other } = scene()
  page.condemn(GONE)
  const mark = Head.RETIRED + GONE + 1
  const before = files.w[mark]
  beginChange(other)
  expect(() => page.mutex.admit(GONE + 1)).toThrow("lets 4 begin again, and 3 has the lock")
  expect(files.w[mark]).toBe(before)
})
