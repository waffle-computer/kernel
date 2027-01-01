/** What a page hears from its disk Worker, and how long it waits for it at the end. */
import { expect, mock, spyOn, test } from "bun:test"
import { getEventListeners } from "node:events"
import { errorOf, SavesLost } from "../../../../kernel/page/disk-errors.ts"
import { progressTeller, ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { DiskRefusal, troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { lossOf } from "../../../../kernel/page/loss.ts"
import { OtherBuild, OtherLocks } from "../../../../kernel/page/needs-reload.ts"
import { TookTooLong } from "../../../../kernel/page/start-limit.ts"
import type { StuckVolume } from "../../../../kernel/page/stuck-volume.ts"
import { Trouble, VolumeError } from "../../../../store/disk/damage.ts"
import { SiteCleared } from "../../../../store/disk/disk-file.ts"
import { hasUnsaved } from "../../../../store/disk/unsaved.ts"
import { isComingBack, letGo, setFileState, takeBack } from "../../../../store/disk/disk-hold.ts"
import { MountOver, type OpenFile } from "../../../../store/disk/disk-loop.ts"
import { Errno as PageErrno, VfsErrnoError } from "../../../../vfs/errno.ts"
import {
  OwnerLossReason,
  StorageUnavailableError,
  UnsupportedFormatError,
  type VfsError,
} from "../../../../vfs/runtime-error.ts"
import { DiskHold, Durable, FileState, Head } from "../../../../kernel/tables/store.ts"
import { formatFiles } from "../../core.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import { Errno } from "../../../../kernel/tables/files.ts"
import { memoryFor } from "../api/memory.ts"
import { LoopFile } from "../../../store/disk-day.ts"
import { playTime } from "../../../store/disk/played-time.ts"
import { HERE, mountedDisk, QuietWorker, startMounted, startQuiet } from "./quiet-worker.ts"

const NEVER = 60_000
/** Longer than the page needs to begin its wait. */
const QUIET_MS = 20
/** Long enough for a test to change something meanwhile. */
const LIMIT_MS = 1000
const DEVICE = { errno: PageErrno.EIO, message: "device" } as const
/** The browser lets others have the volume at once. */
const FREE: StuckVolume = {
  isThere: async () => true,
  free: async () => {},
}
const reasonOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )
const at = kernelLayout()
function words(): Int32Array {
  const { memory } = memoryFor(at)
  formatFiles(memory, at, Durable.NO)
  return new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
}

test("why a volume can't be had reaches the page as today's errors", () => {
  const seen = (error: unknown): Error => errorOf(troubleOf(error))
  expect(seen(new VolumeError(Trouble.FOREIGN, "not mine"))).toBeInstanceOf(UnsupportedFormatError)
  expect(seen(new VolumeError(Trouble.UNKNOWN_VERSION, "newer"))).toBeInstanceOf(
    UnsupportedFormatError,
  )
  const codeOf = (error: unknown): string => (seen(error) as VfsError).code
  expect(codeOf(new VolumeError(Trouble.DAMAGED, "torn"))).toBe("CORRUPT_DISK")
  expect(codeOf(new SiteCleared())).toBe("OWNER_LOST")
  const cleared = seen(new MountOver(FileState.CLEARED, "it was cleared"))
  expect(cleared).toMatchObject({ code: "OWNER_LOST", message: new SiteCleared().message })
  expect(codeOf(new MountOver(FileState.BROKEN, "the device fails"))).toBeUndefined()
  const detail = { name: "SecurityError", message: "no", file: "/" }
  const refused = new DiskRefusal({ code: "STORAGE_UNAVAILABLE", message: "none", detail })
  expect(seen(refused)).toMatchObject({ code: "STORAGE_UNAVAILABLE", message: "none", detail })
  expect(seen(refused)).toBeInstanceOf(StorageUnavailableError)
})
test.each(["SecurityError", "NotAllowedError"])(
  "a lock that ends in %s was denied, so there is no storage",
  (name) => {
    const error = errorOf(troubleOf(new DOMException("not here", name)))
    expect(error).toBeInstanceOf(StorageUnavailableError)
    expect(error).toMatchObject({ code: "STORAGE_UNAVAILABLE" })
    expect(error.message).toContain(`${name}: not here`)
  },
)
test.each([
  { name: "NotReadableError", errno: PageErrno.EIO },
  { name: "AbortError", errno: PageErrno.EIO },
  { name: "QuotaExceededError", errno: PageErrno.ENOSPC },
])("$name of the disk is an errno, with the volume and the browser's word", ({ name, errno }) => {
  const error = errorOf(troubleOf(new DOMException("the disk", name), "work"))
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect(error).toMatchObject({ errno })
  expect(error.message).toStartWith(`volume work: ${name}: the disk`)
})
test("an error that has no word for itself in its stack still says what it is", () => {
  class NotReadable extends Error {
    override readonly name = "NotReadableError"
    override readonly stack = "read@worker.js:1:2"
  }
  expect(troubleOf(new NotReadable("the disk")).message).toBe(
    "NotReadableError: the disk\nread@worker.js:1:2",
  )
})
test.each([
  { thrown: undefined, says: "the browser refused the site's files and gave no reason" },
  { thrown: null, says: "the browser refused the site's files and gave no reason" },
  { thrown: "no reason", says: "no reason" },
  { thrown: { stack: 1 }, says: "[object Object]" },
])("$thrown can be thrown too", ({ thrown, says }) => {
  const message = `volume work: ${says}`
  expect(troubleOf(thrown, "work")).toEqual({ errno: PageErrno.EIO, message })
})
test("a start that fails ends its Worker, whatever was wrong", async () => {
  const failed = async (fail: (worker: QuietWorker) => void): Promise<unknown> => {
    const worker = new QuietWorker()
    const starting = reasonOf(startQuiet(worker))
    fail(worker)
    const reason = await starting
    expect(worker.isEnded).toBe(true)
    return reason
  }
  const trouble = { code: "WORKSPACE_BUSY", message: "taken" } as const
  expect(await failed((worker) => worker.say({ trouble }))).toMatchObject(trouble)
  expect(await failed((worker) => worker.say({ otherLocks: true }))).toEqual(new OtherLocks())
  const old = await failed((worker) => worker.say({ otherBuild: true }))
  expect(old).toEqual(new OtherBuild("the disk Worker"))
  const broken = await failed((worker) => worker.onerror!({ message: "no script" }))
  expect(String(broken)).toBe("Error: disk Worker: no script")
})
test("whoever stops waiting ends the Worker, and leaves nothing at the signal", async () => {
  const stop = new AbortController()
  const worker = new QuietWorker()
  const starting = reasonOf(startQuiet(worker, { signal: stop.signal }))
  const reason = new Error("not now")
  stop.abort(reason)
  expect(await starting).toBe(reason)
  expect(worker.isEnded).toBe(true)
  expect(getEventListeners(stop.signal, "abort")).toHaveLength(0)
  const never = new QuietWorker()
  expect(await reasonOf(startQuiet(never, { signal: stop.signal }))).toBe(reason)
  expect(never.told).toEqual([])
})
test("a start says whether changes are missing for sure", () => {
  const since = Date.UTC(2026, 0, 2)
  expect(new SavesLost(since).message).toContain("has lost changes")
  expect(new SavesLost(since, true).message).toContain("may have lost changes")
  expect(new SavesLost(0).message).toBe("the disk has lost saved changes")
  expect(new SavesLost(0, true).message).toContain("may have lost saved changes")
})

test("the stages of the Worker and what the disk has lost are told, and the start goes on", async () => {
  const stages: unknown[] = []
  const errors: Error[] = []
  const worker = new QuietWorker()
  const { signal } = new AbortController()
  const starting = startQuiet(worker, {
    tellStage: (...all) => stages.push(all),
    onError: (error) => errors.push(error),
    signal,
  })
  worker.say({ stage: "lock-waiting" })
  worker.say({ ready: 1, lostSince: Date.UTC(2026, 0, 2) })
  await starting
  expect(stages).toEqual([["lock-waiting", undefined]])
  expect(errors).toEqual([new SavesLost(Date.UTC(2026, 0, 2))])
  expect(errors[0]!.message).toContain("2026-01-02")
  expect(getEventListeners(signal, "abort")).toHaveLength(0)
})

test("a doubt that shows only after the start is told as well", async () => {
  const errors: Error[] = []
  const worker = new QuietWorker()
  await startMounted({ onError: (error) => errors.push(error) }, worker)
  worker.say({ inDoubtSince: Date.UTC(2026, 0, 2) })
  expect(errors).toEqual([new SavesLost(Date.UTC(2026, 0, 2), true)])
  expect(errors[0]!.message).toContain("may have lost changes")
})

test("once the volume is open, the start doesn't wait for the end of its Worker any more", async () => {
  const worker = new QuietWorker()
  let over: AbortSignal | undefined
  const whenGone = (signal: AbortSignal): Promise<void> => {
    over = signal
    return new Promise(() => {})
  }
  const starting = startQuiet(worker, { whenGone })
  worker.say(HERE)
  while (!over) await Bun.sleep(1)
  expect(over.aborted).toBe(false)
  worker.say({ ready: 1, lostSince: undefined })
  await starting
  expect(over.aborted).toBe(true)
})

test("a Worker whose lock the page can't see gets no permission, and is refused once it says that it lives", async () => {
  const worker = new QuietWorker()
  const onGoAhead = mock()
  const starting = reasonOf(startQuiet(worker, { isSeen: async () => false, onGoAhead }))
  worker.say(HERE)
  while (worker.told.length < 2) await Bun.sleep(1)
  expect(worker.told.slice(1)).toEqual([{ goAhead: false }])
  expect(worker.isEnded).toBe(false)
  worker.say({ otherLocks: true })
  expect(await starting).toEqual(new OtherLocks())
  expect([worker.isEnded, onGoAhead.mock.calls]).toEqual([true, []])
})
test("one that has ended before the page looks for its lock is given up like any that says nothing", async () => {
  using time = playTime()
  const worker = new QuietWorker()
  const startLimit = { limitMs: LIMIT_MS }
  const starting = reasonOf(startQuiet(worker, { isSeen: async () => false, startLimit }))
  worker.say(HERE)
  await time.pass(2 * LIMIT_MS)
  expect(await starting).toBeInstanceOf(TookTooLong)
  expect(worker.isEnded).toBe(true)
})

test("an erasing Worker that goes silent after startup is ended", async () => {
  using time = playTime()
  const worker = new QuietWorker()
  const setup = {
    erase: true,
    name: "broken",
    life: "life",
    handoffTimeoutMs: LIMIT_MS,
    programs: [],
  } as const
  const startLimit = { limitMs: LIMIT_MS }
  const starting = reasonOf(startQuiet(worker, { startLimit }, setup))
  worker.say(HERE)
  // It takes several times the limit while the Worker is still making progress.
  const step = (3 * LIMIT_MS) / 4
  await time.pass(step)
  worker.say({ sign: { text: "one", madeAt: 0 } })
  await time.pass(step)
  worker.say({ moved: true })
  await time.pass(step)
  expect(worker.isEnded).toBe(false)
  await time.pass(step)
  expect(worker.isEnded).toBe(true)
  expect(await starting).toMatchObject({ errno: PageErrno.EIO })
  expect(worker.told).toHaveLength(2)
})

test("a disk that hangs at the end is given up, and what it did not save is said", async () => {
  const w = words()
  const disk = await mountedDisk()
  expect(await disk.close({ w, at }, 20)).toBe(false)
})
test.each([0, Errno.NOSPC])(
  "a file that only takes too long to close has its last save behind it. That save answered %p",
  async (errno) => {
    const w = words()
    const disk = await mountedDisk()
    Atomics.store(w, Head.SYNC_ERRNO, errno)
    setFileState(w, FileState.CLOSING)
    expect(await disk.close({ w, at }, 20)).toBe(errno === 0)
  },
)
test.each([
  { what: "is gone", isThere: async () => false },
  { what: "can't be looked for", isThere: () => Promise.reject(new Error("no storage")) },
  { what: "is looked for in vain", isThere: () => new Promise<boolean>(() => {}) },
])("nothing is saved when the file $what by then", async ({ isThere }) => {
  const w = words()
  const disk = await startMounted({ stuck: { ...FREE, isThere } })
  setFileState(w, FileState.CLOSING)
  expect(await disk.close({ w, at }, 20)).toBe(false)
  expect(disk.failure({ w, at }, new Int32Array(w.buffer))).toContain("closing")
})
test("a close finishing during the final file check does not imply unsaved changes", async () => {
  const w = words()
  const store = { w, at }
  const isThere = async (): Promise<boolean> => {
    setFileState(w, FileState.CLOSED)
    return false
  }
  const disk = await startMounted({ stuck: { ...FREE, isThere } })
  letGo(w)
  setFileState(w, FileState.CLOSING)
  expect(await disk.close(store, 0)).toBe(false)
  expect(w[Head.FILE_STATE]).toBe(FileState.CLOSED)
  expect(hasUnsaved(store)).toBe(false)
  expect(disk.failure(store, new Int32Array(w.buffer))).toContain(
    "confirm the file while it was closing",
  )
})
const SILENT = (): Promise<boolean> => new Promise(() => {})
const REFUSED = (): Promise<boolean> => Promise.reject(new DOMException("no", "InvalidStateError"))
test.each([
  { how: "has closed", last: FileState.CLOSED, answer: SILENT, isSaved: true },
  {
    how: "has closed while the question was refused",
    last: FileState.CLOSED,
    answer: REFUSED,
    isSaved: true,
  },
  { how: "was cleared", last: FileState.CLEARED, answer: SILENT, isSaved: false },
])(
  "when the browser doesn't say whether the file is there, one that $how by then is saved: $isSaved",
  async ({ last, answer, isSaved }) => {
    const w = words()
    const store = { w, at }
    const isThere = (): Promise<boolean> => {
      setFileState(w, last)
      return answer()
    }
    const disk = await startMounted({ stuck: { ...FREE, isThere } })
    letGo(w)
    setFileState(w, FileState.CLOSING)
    expect(await disk.close(store, 0)).toBe(isSaved)
  },
)
/** Notes each time that a page wants to let others have the volume whether its Worker was told to end by then. */
function noteFree(worker: QuietWorker) {
  const seen: boolean[] = []
  const free = async (): Promise<void> => void seen.push(worker.isEnded)
  return { seen, stuck: { ...FREE, free } }
}
test.each([
  { how: "hangs", last: FileState.OPEN, waits: true },
  { how: "never finishes closing", last: FileState.CLOSING, waits: true },
  { how: "was lost", last: FileState.CLEARED, waits: true },
  { how: "was on its way back until now", last: FileState.RETURNING, waits: true },
  { how: "is closed before it is out of the line", last: FileState.LEAVING, waits: true },
  { how: "was given to others", last: FileState.CLOSED, waits: false },
])(
  "the end of a Worker whose file $how waits only if others can't have the volume yet",
  async ({ last, waits }) => {
    const w = words()
    const worker = new QuietWorker()
    const { seen, stuck } = noteFree(worker)
    const disk = await startMounted({ stuck }, worker)
    letGo(w)
    setFileState(w, last)
    await disk.close({ w, at }, 20)
    expect(seen).toEqual([])
    await Promise.all([disk.end(), disk.end()])
    expect(worker.isEnded).toBe(true)
    expect(seen).toEqual(waits ? [true] : [])
  },
)
test("a Worker that is taking its volume back can have it at any moment, so its end waits for that too", async () => {
  const w = words()
  const worker = new QuietWorker()
  const { seen, stuck } = noteFree(worker)
  const disk = await startMounted({ stuck }, worker)
  setFileState(w, FileState.CLOSED)
  expect(await disk.close({ w, at }, 1)).toBe(true)
  await disk.end()
  expect(seen).toEqual([true])
})
test("a start fails only once others can have the volume", async () => {
  const freed = Promise.withResolvers<void>()
  const worker = new QuietWorker()
  let hasFailed = false
  const starting = reasonOf(
    startQuiet(worker, { stuck: { ...FREE, free: () => freed.promise } }),
  ).finally(() => (hasFailed = true))
  worker.say({ trouble: DEVICE })
  await Bun.sleep(QUIET_MS)
  expect([worker.isEnded, hasFailed]).toEqual([true, false])
  freed.resolve()
  expect(await starting).toMatchObject({ errno: PageErrno.EIO, message: "device" })
})
test.each([
  { how: "closes in time", last: FileState.CLOSED, isSaved: true },
  { how: "may still be written to", last: FileState.OPEN, isSaved: false },
])("nobody looks for a file that $how", async ({ last, isSaved }) => {
  const w = words()
  let asked = 0
  const isThere = async (): Promise<boolean> => ++asked < 0
  const disk = await startMounted({ stuck: { ...FREE, isThere } })
  const closing = disk.close({ w, at }, LIMIT_MS)
  await Bun.sleep(QUIET_MS)
  setFileState(w, last)
  expect(await closing).toBe(isSaved)
  expect(asked).toBe(0)
})
test.each([
  { who: "a slow disk", news: { moved: true } },
  {
    who: "a browser that has just told the site's sign",
    news: { sign: { text: "one", madeAt: 0 } },
  },
] as const)("$who has longer than that, as long as something comes", async ({ news }) => {
  const w = words()
  const worker = new QuietWorker()
  const disk = await mountedDisk(worker)
  const limitMs = 600
  const closing = disk.close({ w, at }, limitMs)
  const started = performance.now()
  while (performance.now() - started < 2 * limitMs) {
    worker.say(news)
    await Bun.sleep(20)
  }
  setFileState(w, FileState.CLOSED)
  expect(await closing).toBe(true)
})
test("so has a disk whose every call is short, when the page may wait for no longer than two of them", async () => {
  const w = words()
  const worker = new QuietWorker()
  const disk = await mountedDisk(worker)
  let ms = 0
  const clock = spyOn(performance, "now").mockImplementation(() => ms)
  try {
    const [callMs, calls] = [10, 100]
    const closing = disk.close({ w, at }, 2 * callMs)
    const moved = progressTeller(w, () => worker.say({ moved: true }))
    for (let i = 0; i < calls; i++) {
      ms += callMs
      moved()
      // The page looks at each millisecond that this clock shows.
      Atomics.notify(w, Head.FILE_STATE)
      await Bun.sleep(0)
    }
    setFileState(w, FileState.CLOSED)
    expect(await closing).toBe(true)
  } finally {
    clock.mockRestore()
  }
})
/** So much of a long limit is kept for the close. */
const CLOSE_MS = 1000
/** Plays the time for the end of a page. `isWaitingAt` goes to a moment, and answers whether the page waits then. */
async function closeInPlayedTime(limitMs: number, first = FileState.OPEN) {
  const w = words()
  setFileState(w, first)
  const disk = await mountedDisk()
  let ms = 0
  const clock = spyOn(performance, "now").mockImplementation(() => ms)
  let isOver = false
  const closing = disk.close({ w, at }, limitMs).finally(() => (isOver = true))
  const isWaitingAt = async (moment: number): Promise<boolean> => {
    ms = moment
    Atomics.notify(w, Head.FILE_STATE)
    await Bun.sleep(QUIET_MS)
    return !isOver
  }
  return { w, closing, isWaitingAt, [Symbol.dispose]: () => clock.mockRestore() }
}
test("a file that is still open once the tries are over is given up, and has time to close within the limit", async () => {
  using played = await closeInPlayedTime(NEVER)
  const { w, closing, isWaitingAt } = played
  expect(await isWaitingAt(NEVER / 2)).toBe(true)
  expect(Atomics.load(w, Head.DISK_HOLD)).toBe(DiskHold.ONCE_SAVED)
  expect(await isWaitingAt(NEVER - 1)).toBe(true)
  expect(Atomics.load(w, Head.DISK_HOLD)).toBe(DiskHold.LET_GO)
  setFileState(w, FileState.CLOSED)
  expect(await closing).toBe(true)
})
test("a page that comes to that only after its limit still says so, and waits for the close", async () => {
  using played = await closeInPlayedTime(NEVER)
  const { w, closing, isWaitingAt } = played
  expect(await isWaitingAt(2 * NEVER)).toBe(true)
  expect(Atomics.load(w, Head.DISK_HOLD)).toBe(DiskHold.LET_GO)
  setFileState(w, FileState.CLOSED)
  expect(await closing).toBe(true)
})
test.each([FileState.OPEN, FileState.CLOSING])(
  "a disk that does nothing any more is waited for exactly until the limit. Its file stays %p",
  async (state) => {
    using played = await closeInPlayedTime(NEVER)
    const { w, closing, isWaitingAt } = played
    setFileState(w, state)
    for (const moment of [NEVER / 2, NEVER - CLOSE_MS, NEVER - 1])
      expect(await isWaitingAt(moment)).toBe(true)
    expect(await isWaitingAt(NEVER)).toBe(false)
    expect(await closing).toBe(state === FileState.CLOSING)
  },
)
test("a close that blocks the return of a volume gets only one inactivity limit", async () => {
  using played = await closeInPlayedTime(NEVER, FileState.CLOSING)
  try {
    expect(await played.isWaitingAt(NEVER / 2)).toBe(true)
    expect(await played.isWaitingAt(NEVER)).toBe(false)
    expect(await played.closing).toBe(true)
  } finally {
    setFileState(played.w, FileState.CLOSED)
  }
})
test("a disk that fails at the end is not waited for", async () => {
  const w = words()
  const worker = new QuietWorker()
  const disk = await mountedDisk(worker)
  const closing = disk.close({ w, at }, NEVER)
  worker.say({ trouble: DEVICE })
  expect(await closing).toBe(false)
})
/**
 * After a clear Chromium can keep a disk Worker for good inside the call that closes its file. What a page had given away before its end
 * was saved then, as when the Worker says so itself.
 */
test.each([
  { first: FileState.OPEN, last: FileState.OPEN, isSaved: false },
  { first: FileState.OPEN, last: FileState.CLOSING, isSaved: false },
  { first: FileState.CLOSING, last: FileState.CLOSING, isSaved: true },
  { first: FileState.RETURNING, last: FileState.RETURNING, isSaved: true },
])(
  "a page that knows of a clear ends its silent disk Worker, and its end waits no longer: %p",
  async ({ first, last, isSaved }) => {
    const w = words()
    const worker = new QuietWorker()
    const disk = await mountedDisk(worker)
    setFileState(w, first)
    const closing = disk.close({ w, at }, NEVER)
    await Bun.sleep(QUIET_MS)
    setFileState(w, last)
    disk.endCleared(w)
    expect(await closing).toBe(isSaved)
    await disk.whenLost
    expect(worker.isEnded).toBe(true)
    expect(Atomics.load(w, Head.FILE_STATE)).toBe(FileState.CLEARED)
    expect(disk.trouble).toEqual(troubleOf(new SiteCleared()))
  },
)
/** Chromium lets it go on for up to two seconds. */
test.each([FileState.CLOSING, FileState.CLOSED, FileState.OPEN, FileState.CHANGED])(
  "a disk Worker that goes on after a clear has ended it changes nothing about that: %p",
  async (late) => {
    const w = words()
    const disk = await mountedDisk()
    const closing = disk.close({ w, at }, NEVER)
    await Bun.sleep(QUIET_MS)
    disk.endCleared(w)
    setFileState(w, late)
    expect(await closing).toBe(false)
    expect(lossOf(w, disk.trouble).reason).toBe(OwnerLossReason.StorageLost)
    // A start that fails in the same moment doesn't know what the Worker has said.
    expect(lossOf(w).reason).toBe(OwnerLossReason.StorageLost)
  },
)
test("what the disk Worker has said by itself stays, and one that was ended is told nothing", async () => {
  const w = words()
  const worker = new QuietWorker()
  const [told, ended] = [await mountedDisk(worker), await mountedDisk()]
  worker.say({ trouble: DEVICE })
  told.endCleared(w)
  await ended.end()
  ended.endCleared(w)
  expect([told.trouble, ended.trouble]).toEqual([DEVICE, undefined])
  expect(Atomics.load(w, Head.FILE_STATE)).toBe(FileState.OPEN)
})
/** Not told by itself: the browser has ended it. */
test.each([
  { what: "saves", first: FileState.OPEN, last: FileState.OPEN, isSaved: false },
  { what: "closes its file", first: FileState.OPEN, last: FileState.CLOSING, isSaved: true },
  { what: "opens it again", first: FileState.CLOSED, last: FileState.CLOSED, isSaved: true },
])(
  "a disk Worker that is gone while it $what is not waited for",
  async ({ first, last, isSaved }) => {
    const w = words()
    const disk = await mountedDisk()
    const gone = Promise.withResolvers<void>()
    setFileState(w, first)
    const closing = disk.close({ w, at }, NEVER, gone.promise)
    await Bun.sleep(QUIET_MS)
    setFileState(w, last)
    gone.resolve()
    expect(await closing).toBe(isSaved)
    if (!isSaved)
      expect(disk.failure({ w, at }, new Int32Array(w.buffer))).toContain("disk Worker ended")
  },
)
test.each([0, Errno.NOSPC])(
  "a page that had given its volume away ends without it, and knows whether that was saved: %p",
  async (errno) => {
    const w = words()
    const disk = await mountedDisk()
    letGo(w)
    Atomics.store(w, Head.SYNC_ERRNO, errno)
    setFileState(w, FileState.CLOSED)
    expect(await disk.close({ w, at }, NEVER)).toBe(errno === 0)
  },
)
/** Finish the close just after the page reads the file state, before it decides whether to wait. */
function closeAfterLook(first: FileState, when: (w: Int32Array) => boolean) {
  const w = words()
  setFileState(w, first)
  const load = Atomics.load.bind(Atomics)
  const observe = (words: Int32Array, at: number): number => {
    const seen = load(words, at)
    if (words === w && at === Head.FILE_STATE && when(w)) {
      spy.mockRestore()
      setFileState(w, FileState.CLOSED)
    }
    return seen
  }
  const spy = spyOn(Atomics, "load").mockImplementation(observe as typeof Atomics.load)
  return { w, [Symbol.dispose]: () => spy.mockRestore() }
}
test("the page still waits for its volume if the file finishes closing as it looks", () => {
  using close = closeAfterLook(FileState.CLOSING, () => true)
  takeBack(close.w)
  expect(isComingBack(close.w)).toBe(true)
  expect(close.w[Head.FILE_STATE]).toBe(FileState.CLOSED)
})
test("a close between the last look and the wait needs no further wake or timer", async () => {
  const disk = await mountedDisk()
  using time = playTime()
  using close = closeAfterLook(FileState.OPEN, (w) => w[Head.DISK_HOLD] === DiskHold.ONCE_SAVED)
  const saved = disk.close({ w: close.w, at }, NEVER)
  await time.pass(0)
  expect(close.w[Head.FILE_STATE]).toBe(FileState.CLOSED)
  expect(await Promise.race([saved, Promise.resolve("still waiting")])).toBe(true)
})

/** The page has asked for its volume again, and then its runtime ends. */
async function endWhileComingBack(from: FileState, limitMs = NEVER) {
  const w = words()
  const worker = new QuietWorker()
  const disk = await mountedDisk(worker)
  setFileState(w, from)
  const closing = disk.close({ w, at }, limitMs)
  await Bun.sleep(QUIET_MS)
  return { w, worker, closing }
}
test.each([FileState.CLOSED, FileState.CLOSING, FileState.RETURNING])(
  "a volume that is on its way back is waited for, and then saved. It was %p",
  async (from) => {
    const { w, closing } = await endWhileComingBack(from)
    expect(Atomics.load(w, Head.DISK_HOLD)).toBe(DiskHold.KEEP)
    setFileState(w, FileState.OPEN)
    while (Atomics.load(w, Head.DISK_HOLD) === DiskHold.KEEP) await Bun.sleep(1)
    setFileState(w, FileState.CLOSED)
    expect(await closing).toBe(true)
  },
)
test("a volume that somebody else has changed doesn't come back, and what the page had given away was saved", async () => {
  const { w, worker, closing } = await endWhileComingBack(FileState.CLOSED)
  setFileState(w, FileState.CHANGED)
  worker.say({ trouble: { code: "OWNER_LOST", message: "somebody else wrote to it" } })
  expect(await closing).toBe(true)
})
test("nobody waits for good for a volume that is on its way back", async () => {
  const { closing } = await endWhileComingBack(FileState.CLOSED, 1)
  expect(await closing).toBe(true)
})
test("a Worker tells that the disk moves only while the page waits for it, and not for each piece", () => {
  const w = words()
  let told = 0
  const moved = progressTeller(w, () => told++)
  moved()
  expect(told).toBe(0)
  letGo(w)
  for (let i = 0; i < 1000; i++) moved()
  expect(told).toBeGreaterThan(0)
  expect(told).toBeLessThan(500)
  takeBack(w)
  const before = told
  moved()
  expect(told).toBe(before)
})
test("as long as the browser owes an answer about the site's data, the file that tells the page says so too", () => {
  const looking = new Promise<void>(() => {})
  expect(new ToldFile({ looking } as OpenFile, () => {}).looking).toBe(looking)
  expect(new ToldFile({ signComing: looking } as OpenFile, () => {}).signComing).toBe(looking)
})
test("a lost volume says how it was lost", () => {
  const lossAt = (state: FileState): string => {
    const w = words()
    setFileState(w, state)
    return lossOf(w, undefined).reason
  }
  expect(lossAt(FileState.CHANGED)).toBe("superseded")
  expect(lossAt(FileState.CLEARED)).toBe("storage-lost")
  expect(lossAt(FileState.BROKEN)).toBe("fault")
  // The Worker ended without a word.
  expect(lossAt(FileState.OPEN)).toBe("fault")
  expect(lossOf(words(), DEVICE).message).toBe("device")
})
test("a disk that refuses a call has finished it, so it does not hang", () => {
  class FullFile extends LoopFile {
    override write(): never {
      throw new DOMException("no room", "QuotaExceededError")
    }
  }
  let moved = 0
  const file = new ToldFile(new FullFile(), () => void moved++)
  expect(() => file.write(new Uint8Array(1), { at: 0 })).toThrow("no room")
  expect(moved).toBe(1)
  file.flush()
  expect(moved).toBe(2)
})
