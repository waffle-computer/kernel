/** How the page ends a Worker. One thread plays all Workers. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { auditFiles, G, Head, P, PageField, PageState, ProcState } from "../core.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { OTHER } from "../world.ts"
import { workerOn } from "./beside.ts"
import { pageStore } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const UNFINISHED = 77
const HOUR_MS = 3_600_000

/** A page, and a Worker that has begun. */
function burying() {
  const { page, files } = pageStore()
  const there = workerOn(page.memory, page.at, OTHER, []).kernel
  there.begin()
  return {
    page,
    files,
    there,
    lock: new LockKeeper(page, OTHER),
    undertaker: new Undertaker(page, files),
  }
}

test("a Worker ends by itself in the middle of a change, just before the page wants to end it: the page doesn't wait for its lock", async () => {
  const { page, files, there, lock, undertaker } = burying()
  const slot = there.createHost(OTHER)
  const before = page.words[G.Blocks]!
  lock.take()
  lock.cutOff(G.Blocks, UNFINISHED)
  // The page asks first, and hears a moment later that the Worker is gone.
  const { promise: gone, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 5)
  const { held, undone } = await undertaker.condemn({
    worker: { terminate() {} } as unknown as Worker,
    number: OTHER,
    gone,
  })
  expect({ held, undone }).toEqual({ held: true, undone: 1 })
  expect(page.words[G.Blocks]).toBe(before)
  expect(holderOf(page)).toBe(0)
  expect(page.proc(slot, P.State)).not.toBe(ProcState.Running)
  expect(page.audit().concat(auditFiles(page, files))).toEqual([])
})

test("a burial ends when the system is given up while another Worker keeps the lock", async () => {
  const { page, files, undertaker } = burying()
  const holder = new LockKeeper(page, OTHER + 1)
  // Once the tables are whole again, and before the pages of the lost Worker are free.
  const orphansOf = spyOn(files, "orphansOf").mockImplementation(() => {
    expect(holder.tryTake()).toBe(true)
    setTimeout(() => (undertaker.isOver = true), 5)
    return []
  })
  await undertaker.find({ number: OTHER, gone: Promise.resolve() })
  expect(orphansOf).toHaveBeenCalledTimes(1)
  expect(holderOf(page)).toBe(OTHER + 2)
})

test("pages that a lost Worker has taken for a long write are free again", async () => {
  const TAKEN = 300
  const { page, files, undertaker } = burying()
  const { w, at } = files
  const left = w[Head.PAGES_LEFT]!
  for (let taken = 0; taken < TAKEN; taken++) {
    const row = at.pageTable + w[Head.PAGE_HIGH]! * PageField.WORDS
    w[row + PageField.STATE] = PageState.HELD
    w[row + PageField.AGAIN] = w[Head.HELD + OTHER]!
    w[Head.HELD + OTHER] = w[Head.PAGE_HIGH]!++
    w[Head.PAGES_LEFT]!--
  }
  expect(auditFiles(page, files)).toEqual([])
  await undertaker.condemn({
    worker: { terminate() {} } as unknown as Worker,
    number: OTHER,
    gone: Promise.resolve(),
  })
  expect(w[Head.HELD + OTHER]).toBe(0)
  expect(w[Head.PAGES_LEFT]).toBe(left)
  expect(auditFiles(page, files)).toEqual([])
})

test("the page looks less and less often for the end of a Worker that never comes", async () => {
  const { undertaker } = burying()
  let ms = 0
  const looksAt: number[] = []
  const clock = spyOn(performance, "now").mockImplementation(() => ms)
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    look: () => void,
    later = 0,
  ) => {
    ms += later
    looksAt.push(ms)
    undertaker.isOver = ms > HOUR_MS
    queueMicrotask(look)
  }) as unknown as typeof setTimeout)
  try {
    await undertaker.condemn({
      worker: { terminate() {} } as unknown as Worker,
      number: OTHER,
      gone: new Promise(() => {}),
    })
  } finally {
    clock.mockRestore()
    timers.mockRestore()
  }
  // Most Workers are gone after a few milliseconds, and may have taken the lock in that time.
  expect(looksAt.slice(0, 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(looksAt.length / (HOUR_MS / 1000)).toBeLessThan(5)
})
