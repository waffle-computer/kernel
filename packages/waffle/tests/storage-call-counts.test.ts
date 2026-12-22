import { afterEach, expect, test } from "bun:test"
import { runtimeKernelWorker, SharedFilesystem } from "../browser/shared-fs.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryLedger,
  type RuntimeReservations,
} from "../memory/reservations.js"
import { StorageCallCounts } from "../vfs/diskfs/storage-call-counts.js"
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
  expect(stopped).toBe(true)
})

test("a Worker's exit leaves the total as it was", () => {
  const counts = new StorageCallCounts(undefined, false)
  const first = counts.add()
  const second = counts.add()
  new Int32Array(first.buffer)[0] = 3
  new Int32Array(second.buffer)[0] = 4
  first.exited()
  first.exited()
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
