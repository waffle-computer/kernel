/** How the page ends a Worker. One thread plays all Workers. */
import { WorkerJobs } from "../worker-jobs.ts"
import { orphansOf } from "../audit/handles.ts"
import { createHost } from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { DISK_OWNER, G, P, PAGE_OWNER, ProcState } from "../../../kernel/tables/layout.ts"
import { Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { isInRust } from "../core/files.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { opensProgram, OTHER, takesPages } from "../world.ts"
import { workerOn } from "./beside.ts"
import { pageStore } from "./page-store.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"
import { auditFiles } from "../audit/files.ts"

await chooseForFile(afterAll)

const UNFINISHED = 77
const HOUR_MS = 3_600_000

const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** A page, and a Worker that has begun. */
function burying(lastCalls?: LastCalls) {
  const { page, files, beside } = pageStore(lastCalls)
  const worker = workerOn(page.memory, page.at, OTHER, [])
  const { kernel: there } = worker
  new WorkerJobs(there).begin()
  return {
    page,
    files,
    there,
    worker,
    beside,
    lock: new LockKeeper(page, OTHER),
    undertaker: new Undertaker(page),
  }
}

test("a Worker ends by itself in the middle of a change, just before the page wants to end it: the page doesn't wait for its lock", async () => {
  const { page, files, there, lock, undertaker } = burying()
  const slot = createHost(there, OTHER)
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
  expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
})

/** The Worker has a program open for itself. Somebody else takes the lock just before the page can close it. */
function withOpenFile(lastCalls?: LastCalls) {
  const { page, files, worker, beside, undertaker } = burying(lastCalls)
  beside.root.put("/tool", new Uint8Array(), 0o755)
  opensProgram(worker, "/tool")
  const orphans = orphansOf(files, OTHER)
  expect(orphans).toHaveLength(1)
  const holder = new LockKeeper(page, OTHER + 1)
  const { core } = page
  if (core) {
    // Rust closes the file in bury, right after takeOver has put the tables in order.
    const takeOver = core.takeOver.bind(core)
    spyOn(core, "takeOver").mockImplementationOnce((worker) => {
      const undone = takeOver(worker)
      holder.take()
      return undone
    })
  } else {
    if (files.inRust) throw new Error("missing Rust owner")
    spyOn(files, "orphansOf").mockImplementationOnce(() => {
      holder.take()
      return orphans
    })
  }
  return { page, files, undertaker, holder }
}

test("a burial ends when the system is given up while another Worker keeps the lock", async () => {
  const end = new AbortController()
  const { page, undertaker } = withOpenFile(new LastCalls(0, end.signal))
  // The system stops while recovery waits. File calls hear of the same shutdown.
  const wait = spyOn(page.mutex, "nextLook").mockImplementationOnce(async () => {
    undertaker.isEnding = true
    undertaker.stopWaiting()
    end.abort()
  })
  await undertaker.find({ number: OTHER, gone: Promise.resolve() })
  expect(wait).toHaveBeenCalled()
  expect(holderOf(page)).toBe(OTHER + 2)
})

test("a burial goes on during the last save until it gets the lock", async () => {
  const { page, undertaker, holder } = withOpenFile()
  let looks = 0
  const wait = spyOn(page.mutex, "nextLook").mockImplementation(async () => {
    undertaker.isEnding = true
    if (++looks === 2) holder.drop()
  })
  try {
    const { goneMs } = await undertaker.find({ number: OTHER, gone: Promise.resolve() })
    // Nobody uses its number again.
    expect(goneMs).toBe(Infinity)
  } finally {
    wait.mockRestore()
  }
  expect(looks).toBeGreaterThan(1)
  expect(holderOf(page)).toBe(0)
})

test("a Worker that is proven gone just as the system ends isn't buried when the last save needs nothing of it", async () => {
  const { page, undertaker } = burying()
  const { promise: gone, resolve } = Promise.withResolvers<void>()
  let isEnded = false
  const worker = { terminate: () => (isEnded = true) } as unknown as Worker
  const ending = undertaker.condemn({ worker, number: OTHER, gone })
  await until(() => isEnded)
  const recover = spyOn(page, "recover")
  undertaker.isEnding = true
  resolve()
  expect((await ending).goneMs).toBe(Infinity)
  expect(recover).not.toHaveBeenCalled()
  recover.mockRestore()
})

const REFUSED = "no locks any more"
/** A wait that ends has never looked this often. */
const MANY_LOOKS = 1000

test("the wait for a Worker that ended by itself fails when the browser refuses its proof", async () => {
  const { page, undertaker } = burying()
  const recover = spyOn(page, "recover")
  const gone = Promise.reject(new DOMException(REFUSED, "SecurityError"))
  await expect(undertaker.find({ number: OTHER, gone })).rejects.toThrow(REFUSED)
  expect(recover).not.toHaveBeenCalled()
  recover.mockRestore()
})
test.each([
  { outcome: "ends without a proof", isEnding: true, held: false },
  {
    outcome: "ends without a proof, also when the page has never got the lock",
    isEnding: true,
    held: true,
  },
  { outcome: "fails when the system goes on", isEnding: false, held: false },
])("a burial whose proof the browser refuses $outcome", async ({ isEnding, held }) => {
  const { page, undertaker, lock } = burying()
  if (held) lock.take()
  const { promise: gone, reject } = Promise.withResolvers<void>()
  let isEnded = false
  const worker = { terminate: () => (isEnded = true) } as unknown as Worker
  const ending = undertaker.condemn({ worker, number: OTHER, gone })
  if (!held) await until(() => isEnded)
  undertaker.isEnding = isEnding
  if (held) await until(() => isEnded)
  const recover = spyOn(page, "recover")
  // One that goes on in spite of the refusal would never let a timer run, not even the test's own limit.
  const now = performance.now.bind(performance)
  let looks = 0
  const clock = spyOn(performance, "now").mockImplementation(() => {
    if (++looks > MANY_LOOKS) undertaker.isEnding = true
    return now()
  })
  try {
    reject(new DOMException(REFUSED, "SecurityError"))
    if (isEnding) expect((await ending).goneMs).toBe(Infinity)
    else await expect(ending).rejects.toThrow(REFUSED)
    expect(recover).not.toHaveBeenCalled()
  } finally {
    undertaker.isEnding = true
    clock.mockRestore()
    recover.mockRestore()
  }
})

test("a file that a lost Worker had open for itself is closed, however long another Worker keeps the lock", async () => {
  const { page, files, undertaker, holder } = withOpenFile()
  let passed = 0
  const now = performance.now.bind(performance)
  const clock = spyOn(performance, "now").mockImplementation(() => now() + passed)
  const wait = spyOn(page.mutex, "nextLook")
    .mockImplementationOnce(async () => void (passed = HOUR_MS))
    .mockImplementationOnce(async () => holder.drop())
  try {
    const { goneMs } = await undertaker.find({ number: OTHER, gone: Promise.resolve() })
    expect(goneMs).toBeGreaterThan(HOUR_MS)
    expect(wait).toHaveBeenCalledTimes(2)
  } finally {
    clock.mockRestore()
    wait.mockRestore()
  }
  expect(orphansOf(files, OTHER)).toEqual([])
  expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
})

test("pages that a lost Worker has taken for a long write are free again", async () => {
  const TAKEN = 300
  const { page, files, worker, undertaker } = burying()
  const { w } = files
  const left = w[Head.PAGES_LEFT]!
  takesPages(worker, OTHER, TAKEN)
  expect(w[Head.PAGES_LEFT]).toBe(left - TAKEN)
  expect(w[Head.HELD + OTHER]).toBeGreaterThan(0)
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

test("the disk Worker ends in the middle of a change: that is undone, and whoever waits for the disk hears of it at once", async () => {
  const WANTED = 3
  const { page, files, undertaker } = burying()
  const { w } = files
  const question = Head.LOADS + OTHER * LoadField.WORDS
  w[question + LoadField.STATE] = LoadState.ASKED
  w[Head.SYNC_WANT] = WANTED
  const before = page.words[G.Blocks]!
  const lock = new LockKeeper(page, DISK_OWNER)
  lock.take()
  lock.cutOff(G.Blocks, UNFINISHED)
  const losing = undertaker.loseDisk(DISK_OWNER)
  expect(holderOf(page)).toBe(0)
  expect(page.words[G.Blocks]).toBe(before)
  expect(w[Head.DISK_GONE]).toBe(1)
  expect(w[Head.SYNC_DONE]).toBe(WANTED)
  expect(w[question + LoadField.STATE]).toBe(LoadState.DONE)
  expect(w[question + LoadField.ERRNO]).toBe(-StoreErrno.IO)
  await losing
  expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
})

// In TypeScript the disk Worker keeps nothing for itself while it doesn't have the lock.
test.skipIf(!isInRust())(
  "pages that the disk Worker had taken when it ended are free again, also when another Worker has the lock just then",
  async () => {
    const TAKEN = 20
    const { page, files, worker, undertaker } = burying()
    const { w } = files
    const left = w[Head.PAGES_LEFT]!
    takesPages(worker, DISK_OWNER, TAKEN)
    expect(w[Head.PAGES_LEFT]).toBe(left - TAKEN)
    expect(w[Head.HELD + DISK_OWNER]).toBeGreaterThan(0)
    const holder = new LockKeeper(page, OTHER + 1)
    holder.take()
    const wait = spyOn(page.mutex, "nextLook").mockImplementationOnce(async () => {
      expect(w[Head.DISK_GONE]).toBe(1)
      holder.drop()
    })
    try {
      await undertaker.loseDisk(DISK_OWNER)
      expect(wait).toHaveBeenCalledTimes(1)
    } finally {
      wait.mockRestore()
    }
    expect(w[Head.HELD + DISK_OWNER]).toBe(0)
    expect(w[Head.PAGES_LEFT]).toBe(left)
    expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
  },
)

test.skipIf(!isInRust())(
  "pages that the disk Worker had taken when it ended are free again, also when the page still has the lock from a call that was cut off",
  async () => {
    const TAKEN = 20
    const { page, files, worker, undertaker } = burying()
    const { w } = files
    const [left, before] = [w[Head.PAGES_LEFT]!, page.words[G.Blocks]!]
    takesPages(worker, DISK_OWNER, TAKEN)
    const cut = new LockKeeper(page, PAGE_OWNER)
    cut.take()
    cut.cutOff(G.Blocks, UNFINISHED)
    const losing = undertaker.loseDisk(DISK_OWNER)
    expect(w[Head.DISK_GONE]).toBe(1)
    await losing
    expect(holderOf(page)).toBe(0)
    expect(page.words[G.Blocks]).toBe(before)
    expect(w[Head.HELD + DISK_OWNER]).toBe(0)
    expect(w[Head.PAGES_LEFT]).toBe(left)
    expect(auditKernel(page).concat(auditFiles(page, files))).toEqual([])
  },
)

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
    undertaker.isEnding = ms > HOUR_MS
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
