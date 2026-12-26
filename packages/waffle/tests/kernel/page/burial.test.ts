/** How the page ends a Worker. One thread plays all Workers. */
import { expect, spyOn, test } from "bun:test"
import {
  auditFiles,
  Files,
  G,
  Head,
  Kernel,
  OpenFlag,
  P,
  PAGE_OWNER,
  ProcState,
  ROOT_INO,
} from "../core.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { makeWorld, newWorker, OTHER, takesPages } from "../world.ts"

const UNFINISHED = 77
const HOUR_MS = 3_600_000

/** As for a script that the Worker is about to start. No process has this file. */
function opensForItself(files: Files): void {
  files.actFor(0, 0)
  expect(files.open(ROOT_INO, "/tool", OpenFlag.CREAT, 0o755)).toBeGreaterThanOrEqual(0)
}

/** An hour passes while the page waits for the lock, and only then is it free. */
async function dropsAnHourLater(holder: Kernel, passed: { ms: number }): Promise<void> {
  await Bun.sleep(5)
  passed.ms = HOUR_MS
  await Bun.sleep(5)
  holder.mutex.drop()
}

test("a Worker ends by itself in the middle of a change, just before the page wants to end it: the page doesn't wait for its lock", async () => {
  const { kernel, files, at, tasks } = makeWorld()
  const memory = kernel.words.buffer as SharedArrayBuffer
  const there = newWorker(memory, at, OTHER, tasks)
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
  there.kernel.begin()
  const slot = there.kernel.createHost(OTHER)
  const before = page.words[G.Blocks]!
  there.kernel.lock()
  there.kernel.set(G.Blocks, UNFINISHED)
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
  expect(page.mutex.holder).toBe(0)
  expect(page.proc(slot, P.State)).not.toBe(ProcState.Running)
  expect(page.audit().concat(auditFiles(page, files))).toEqual([])
})

test("a burial ends when the system is given up while another Worker keeps the lock", async () => {
  const { kernel, at, tasks } = makeWorld()
  const memory = kernel.words.buffer as SharedArrayBuffer
  const holder = newWorker(memory, at, OTHER + 1, tasks).kernel
  holder.begin()
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const files = new Files(memory, at, PAGE_OWNER + 1)
  const undertaker = new Undertaker(page, files)
  opensForItself(newWorker(memory, at, OTHER, tasks).files)
  const orphans = files.orphansOf(OTHER)
  expect(orphans).toHaveLength(1)
  // Once the tables are whole again, and before the file and the pages of the lost Worker are free.
  const orphansOf = spyOn(files, "orphansOf").mockImplementation(() => {
    expect(holder.mutex.tryTake()).toBe(true)
    setTimeout(() => (undertaker.isOver = true), 5)
    return orphans
  })
  await undertaker.find({ number: OTHER, gone: Promise.resolve() })
  expect(orphansOf).toHaveBeenCalledTimes(1)
  expect(page.mutex.holder).toBe(OTHER + 2)
})

test("a file that a lost Worker had open for itself is closed, however long another Worker keeps the lock", async () => {
  const { kernel, at, tasks } = makeWorld()
  const memory = kernel.words.buffer as SharedArrayBuffer
  const holder = newWorker(memory, at, OTHER + 1, tasks).kernel
  holder.begin()
  opensForItself(newWorker(memory, at, OTHER, tasks).files)
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const files = new Files(memory, at, PAGE_OWNER + 1)
  const undertaker = new Undertaker(page, files)
  const orphans = files.orphansOf(OTHER)
  expect(orphans).toHaveLength(1)
  const passed = { ms: 0 }
  const now = performance.now.bind(performance)
  const clock = spyOn(performance, "now").mockImplementation(() => now() + passed.ms)
  const orphansOf = spyOn(files, "orphansOf").mockImplementation(() => {
    expect(holder.mutex.tryTake()).toBe(true)
    void dropsAnHourLater(holder, passed)
    return orphans
  })
  try {
    const { goneMs } = await undertaker.find({ number: OTHER, gone: Promise.resolve() })
    expect(goneMs).toBeGreaterThan(HOUR_MS)
    expect(orphansOf).toHaveBeenCalledTimes(1)
  } finally {
    clock.mockRestore()
    orphansOf.mockRestore()
  }
  expect(files.orphansOf(OTHER)).toEqual([])
  expect(page.audit().concat(auditFiles(page, files))).toEqual([])
})

test("pages that a lost Worker has taken for a long write are free again", async () => {
  const TAKEN = 300
  const { kernel, files, at } = makeWorld(false, 1024)
  const memory = kernel.words.buffer as SharedArrayBuffer
  const page = new Kernel(memory, at, PAGE_OWNER)
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
  const { w } = files
  const left = w[Head.PAGES_LEFT]!
  takesPages({ files, at }, OTHER, TAKEN)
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
  const { kernel, at, tasks } = makeWorld()
  const memory = kernel.words.buffer as SharedArrayBuffer
  newWorker(memory, at, OTHER, tasks).kernel.begin()
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const undertaker = new Undertaker(page, new Files(memory, at, PAGE_OWNER + 1))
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
