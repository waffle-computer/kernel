import { afterEach, expect, test } from "bun:test"
import { runtimeKernelWorker, SharedFilesystem } from "../browser/shared-fs.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { WorkerLifetimeType } from "../core/worker-exit-lock.js"
import { OpfsIoHost } from "../vfs/diskfs/opfs-io-host.js"
import { StorageCallCounts } from "../vfs/shared/storage-call-counts.js"
import { ShutdownDeadlineTracker } from "../vfs/worker/park-registry.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { FailedStartWorker } from "./fixtures/opfs-startup-stop.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"

const LIMIT_MS = 10_000

const teardown: (() => void)[] = []
afterEach(() => {
  for (const step of teardown.splice(0).toReversed()) step()
})

test("a Worker paused inside its increment cannot undo another's across a look", () => {
  const { clock, advance } = manualClock()
  const counts = new StorageCallCounts(undefined, false)
  const first = new Int32Array(counts.add().buffer)
  const second = new Int32Array(counts.add().buffer)
  let stopped = false
  const tracker = new ShutdownDeadlineTracker(LIMIT_MS, () => counts.total(), clock)

  const read = first[0]!
  second[0]!++
  tracker.arm(true, () => (stopped = true))
  advance(300)
  second[0]!++
  advance(200)
  first[0] = read + 1
  advance(500)
  // The second Worker's next call takes less than the limit.
  for (let now = 1_000; now < 10_200; now += 100) advance(100)
  second[0]!++
  advance(800)
  expect(stopped).toBe(false)
  for (let waited = 0; waited < LIMIT_MS; waited += 1_000) advance(1_000)
  // The turn that answers already queued in the page get.
  advance(0)
  expect(stopped).toBe(true)
})

/** A tracker over a count whose next read can be interrupted, as by a page that pauses there. */
function interruptedTracker() {
  const { clock, advance } = manualClock()
  const page: { calls: number; duringRead?: () => void; stopped: boolean } = {
    calls: 0,
    stopped: false,
  }
  /** Run what the next read is interrupted by, once. */
  const interrupt = () => {
    const run = page.duringRead
    page.duringRead = undefined
    run?.()
  }
  return { clock, advance, page, interrupt }
}

/** Advance in steps of the page's reads until `at`. */
function advanceTo({ clock, advance }: ReturnType<typeof interruptedTracker>, at: number): void {
  while (clock.now() < at) advance(Math.min(LIMIT_MS / 100, at - clock.now()))
}

test("a call that settles after the page read the count is not missed at the limit", () => {
  const run = interruptedTracker()
  const { clock, advance, page, interrupt } = run
  const read = () => {
    const seen = page.calls
    interrupt()
    return seen
  }
  const tracker = new ShutdownDeadlineTracker(LIMIT_MS, read, clock)
  tracker.arm(true, () => (page.stopped = true))
  advanceTo(run, 8_900)
  // The page reads 0 at 9,000, a call settles at 9,100, and the page goes on at 10,050.
  page.duringRead = () => {
    advance(100)
    page.calls++
    advance(950)
  }
  advanceTo(run, 19_000)
  expect(page.duringRead).toBeUndefined()
  expect(page.stopped).toBe(false)
  advanceTo(run, 9_100 + LIMIT_MS + 2 * LIMIT_MS)
  expect(page.stopped).toBe(true)
})

test.each([
  ["the first read", 0],
  ["a later read", 3_000],
])("the limit starts after %s, however long the page paused in it", (_read, at) => {
  const run = interruptedTracker()
  const { clock, advance, page, interrupt } = run
  const read = () => {
    interrupt()
    return page.calls
  }
  const pause = () => {
    advance(600)
    page.calls++
  }
  if (at === 0) page.duringRead = pause
  const tracker = new ShutdownDeadlineTracker(LIMIT_MS, read, clock)
  tracker.arm(true, () => (page.stopped = true))
  if (at > 0) {
    advanceTo(run, at - 100)
    page.duringRead = pause
    advanceTo(run, at)
  }
  expect(page.duringRead).toBeUndefined()
  const settled = clock.now()
  advanceTo(run, settled + LIMIT_MS - 100)
  expect(page.stopped).toBe(false)
  advanceTo(run, settled + LIMIT_MS + LIMIT_MS / 10)
  expect(page.stopped).toBe(true)
})

test("a limit that passes while the page reads the count never asks for a negative delay", () => {
  const { clock, advance, page, interrupt } = interruptedTracker()
  const delays: number[] = []
  const recorded: typeof clock = {
    now: clock.now,
    after(ms, fire) {
      delays.push(ms)
      return clock.after(ms, fire)
    },
  }
  const read = () => {
    interrupt()
    return page.calls
  }
  let losses = 0
  const tracker = new ShutdownDeadlineTracker(100, read, recorded)
  tracker.arm(true, () => losses++)
  page.duringRead = () => advance(0.5)
  advance(99.75)
  expect(clock.now()).toBe(100.25)
  for (let turn = 0; turn < 5; turn++) advance(0)
  expect(delays).toEqual([10, 0, 0])
  expect(losses).toBe(1)
})

test("an answer queued while the page paused past the limit still counts", () => {
  const run = interruptedTracker()
  const { clock, advance, page } = run
  const tracker = new ShutdownDeadlineTracker(LIMIT_MS, () => page.calls, clock)
  tracker.arm(true, () => (page.stopped = true))
  advanceTo(run, 8_900)
  // The look due at 9,000 runs at 10,050, ahead of the answer that arrived at 9,500.
  advance(1_150)
  tracker.clear()
  advance(LIMIT_MS)
  expect(page.stopped).toBe(false)
})

test("a call that settles in the turn after the limit passed still counts", () => {
  const run = interruptedTracker()
  const { clock, advance, page } = run
  const tracker = new ShutdownDeadlineTracker(LIMIT_MS, () => page.calls, clock)
  tracker.arm(true, () => (page.stopped = true))
  advanceTo(run, 8_900)
  advance(1_150)
  page.calls++
  advanceTo(run, 10_050 + LIMIT_MS - 100)
  expect(page.stopped).toBe(false)
  advanceTo(run, 10_050 + LIMIT_MS + LIMIT_MS / 10)
  expect(page.stopped).toBe(true)
})

test("a Worker's exit leaves the total as it was", () => {
  const counts = new StorageCallCounts(undefined, false)
  const first = counts.add()
  const second = counts.add()
  new Int32Array(first.buffer)[0] = 3
  new Int32Array(second.buffer)[0] = 4
  first.release()
  first.release()
  expect(counts.total()).toBe(7)
})

/** A bounded ledger whose buffers never report collection, so only a refund returns a charge. */
function boundedReservations(): RuntimeReservations {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(64 * 1024 * 1024),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  })
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }))
  return ledger.openRuntime(platform)
}

/** Construct a filesystem whose kernel Worker cannot be created, after `worker` was. */
function failKernel(worker: TestOpfsWorker, opfsIo: () => Worker) {
  teardown.push(installFakeBrowserStorage().restore)
  const reservations = boundedReservations()
  const refused = new Error("no kernel Worker")
  const fs = () => {
    throw refused
  }
  expect(
    () => new SharedFilesystem({ storage: "opfs", worker: fs, opfsIo }, undefined, reservations),
  ).toThrow(refused)
  expect(worker.terminated).toBe(true)
  return reservations
}

const charged = (reservations: RuntimeReservations, { count }: TestOpfsWorker) =>
  reservations.charge("control", count!.buffer as SharedArrayBuffer)?.charged ?? false

test("a failed kernel start keeps an attached I/O Worker's count charged until its exit", () => {
  const worker = new TestOpfsWorker()
  worker.delayExit = true
  const reservations = failKernel(
    worker,
    runtimeKernelWorker(() => worker.asWorker()),
  )
  expect(charged(reservations, worker)).toBe(true)
  reservations.dispose()
  expect(charged(reservations, worker)).toBe(true)
  worker.exit()
  expect(charged(reservations, worker)).toBe(false)
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test.each([
  ["the runtime's own", "throws", false],
  ["an embedder's", "throws", true],
  ["the runtime's own", "reports an error and throws", false],
  ["an embedder's", "reports an error and throws", true],
])(
  "%s post that sends the count and then %s keeps it charged until the exit",
  (_who, then, embedder) => {
    teardown.push(installFakeBrowserStorage().restore)
    const worker = new TestOpfsWorker()
    worker.delayExit = true
    const send = worker.postMessage.bind(worker)
    const thrown = new Error("threw after sending")
    worker.postMessage = (message) => {
      send(message)
      // The page stops the Worker inside this event, before the post returns.
      if (then !== "throws") worker.dispatchEvent(new Event("error"))
      throw thrown
    }
    const reservations = boundedReservations()
    const source = () => worker.asWorker()
    const opfsIo = embedder ? source : runtimeKernelWorker(source)
    expect(
      () => new SharedFilesystem({ storage: "opfs", opfsIo }, undefined, reservations),
    ).toThrow(thrown)
    expect(worker.terminated).toBe(true)
    expect(charged(reservations, worker)).toBe(true)
    worker.exit()
    // An embedder can keep the buffer, so only its collection returns the charge.
    expect(charged(reservations, worker)).toBe(embedder)
  },
)

test("a count that was never sent returns even while its Worker refuses to stop", async () => {
  const storage = installFakeBrowserStorage()
  teardown.push(storage.restore)
  const reservations = boundedReservations()
  const worker = new FailedStartWorker()
  worker.failures = 1
  const owner = new OpfsIoHost().owner({
    opfsIo: () => worker.asWorker(),
    locks: navigator.locks,
    storageCalls: new StorageCallCounts(reservations, false),
  })
  await expect(owner.open()).rejects.toBe(worker.startup)
  expect(worker.posts).toEqual([WorkerLifetimeType.HOLD])
  expect(worker.terminated).toBe(false)
  expect(reservations.snapshot().reservedBytes).toBe(0)
  // The Worker itself is still there to stop.
  await owner.stop(false)
  expect(worker.terminated).toBe(true)
  expect(worker.attempts).toBe(2)
})

test("an embedder's I/O Worker may keep its count, so the exit alone returns nothing", () => {
  const worker = new TestOpfsWorker()
  const reservations = failKernel(worker, () => worker.asWorker())
  expect(charged(reservations, worker)).toBe(true)
})

test("an I/O Worker that never received its count returns it at once", () => {
  teardown.push(installFakeBrowserStorage().restore)
  const worker = new FailedStartWorker()
  worker.failures = 0
  const reservations = boundedReservations()
  const opfsIo = () => worker.asWorker()
  expect(() => new SharedFilesystem({ storage: "opfs", opfsIo }, undefined, reservations)).toThrow(
    worker.startup,
  )
  // Ends the root lane, which waits for the runtime.
  reservations.dispose()
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("an I/O Worker that cannot be created returns its count at once", () => {
  teardown.push(installFakeBrowserStorage().restore)
  const reservations = boundedReservations()
  const refused = new Error("no I/O Worker")
  const opfsIo = () => {
    throw refused
  }
  expect(() => new SharedFilesystem({ storage: "opfs", opfsIo }, undefined, reservations)).toThrow(
    refused,
  )
  // Ends the root lane, which waits for the runtime.
  reservations.dispose()
  expect(reservations.snapshot().reservedBytes).toBe(0)
})

test("a count whose Worker's exit cannot be proven stays charged as debt", () => {
  const reservations = boundedReservations()
  const count = new StorageCallCounts(reservations, false).add()
  count.posted()
  count.unproven()
  reservations.dispose()
  expect(reservations.snapshot().debtBytes).toBe(count.buffer.byteLength)
})
