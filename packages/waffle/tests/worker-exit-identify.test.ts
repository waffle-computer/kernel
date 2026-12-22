import { expect, jest, test } from "bun:test"
import { WorkerLifetimeType, type WorkerLifetimeReply } from "../core/worker-exit-lock.js"
import { outcomeWord } from "../proc/outcome.js"
import { WorkerExitObserver, WorkerImage } from "../browser/process-broker/worker-image.js"
import { identifyWithoutCode } from "../browser/worker/codeless-lifetime.js"
import { FakeLocks } from "./fixtures/fake-locks.js"

// Before it ends a Worker it just posted, `WorkerImage.terminate` waits, within a bound, for the
// Worker to report its lifetime: a Worker ended before it reports can never prove its exit.

/** Longer than any test may run: a wait that ends sooner ended on the report, not its bound. */
const UNREACHED_BOUND_MS = 60_000
/** How long a test lets a wait run before it calls the wait still pending. */
const HANG_CAP_MS = 2_000
const SHORT_BOUND_MS = 10
const PENDING = "pending"
const REPORTED = "reported"

function armed(observer = new WorkerExitObserver()) {
  const locks = new FakeLocks() as unknown as LockManager
  const arm = observer.armLifetime(locks)
  const report = (client?: string) =>
    observer.identify({
      type: WorkerLifetimeType.REPORT,
      name: arm.exit,
      ...(client ? { client } : {}),
    })
  return { observer, report }
}

const settledWithin = (wait: Promise<unknown>) =>
  Promise.race([wait.then(() => REPORTED), Bun.sleep(HANG_CAP_MS).then(() => PENDING)])

test("every concurrent wait for a posted Worker's lifetime ends when it reports", async () => {
  const { observer, report } = armed()
  try {
    const waits = [
      observer.awaitIdentified(UNREACHED_BOUND_MS),
      observer.awaitIdentified(UNREACHED_BOUND_MS),
    ]
    expect(await Promise.race([Promise.all(waits), Bun.sleep(1).then(() => PENDING)])).toBe(PENDING)
    report("guest-worker")
    expect(await settledWithin(Promise.all(waits))).toBe(REPORTED)
    // Once reported, there is nothing to wait for.
    expect(observer.awaitIdentified(UNREACHED_BOUND_MS)).toBeUndefined()
  } finally {
    observer.cancel()
  }
})

test("a wait for a lifetime that cannot be reported ends at once", async () => {
  const { observer, report } = armed()
  try {
    const wait = observer.awaitIdentified(UNREACHED_BOUND_MS)
    // A Worker that could not take its lifetime locks reports no client; its watch is dropped.
    report()
    expect(await settledWithin(wait!)).toBe(REPORTED)
  } finally {
    observer.cancel()
  }
})

test("a wait for a Worker that never reports ends at its bound", async () => {
  const { observer } = armed()
  try {
    expect(await settledWithin(observer.awaitIdentified(SHORT_BOUND_MS)!)).toBe(REPORTED)
  } finally {
    observer.cancel()
  }
})

test("an image with no lifetime to report never waits", () => {
  expect(new WorkerExitObserver().awaitIdentified(UNREACHED_BOUND_MS)).toBeUndefined()
})

// Arm the real image observer in Bun, where a Worker would normally use a close event.
// Nothing is launched, so detaching the observer has no ticket to settle.
function coldSibling() {
  const image = new WorkerImage(
    { pid: 3, parentPid: 1, job: 1, generation: 1, executable: "/cold", at: {} },
    new BigInt64Array(1),
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    outcomeWord(),
    { recoverReservations() {}, acknowledgeWorkerStopped() {} },
  )
  const { observer } = image.detachExitObserver()
  if (!(observer instanceof WorkerExitObserver)) throw new Error("Missing image observer")
  return { image, ...armed(observer) }
}

const AFTER_UNWIND_MS = 1_350

test("a cold sibling can report after guest unwind and settle both bootstrap callers", async () => {
  const { image, observer, report } = coldSibling()
  jest.useFakeTimers()
  try {
    const first = image.settleBootstrap()
    jest.advanceTimersByTime(AFTER_UNWIND_MS)
    expect(jest.getTimerCount()).toBe(1)
    const second = image.settleBootstrap()
    expect(jest.getTimerCount()).toBe(1)
    report("guest-worker")
    await Promise.all([first, second])
    expect(observer.awaitIdentified(SHORT_BOUND_MS)).toBeUndefined()
  } finally {
    observer.cancel()
    jest.useRealTimers()
  }
})

test("an expired bootstrap cannot restart its wait or prove an unidentified exit", async () => {
  const { image, observer } = coldSibling()
  jest.useFakeTimers()
  try {
    const wait = image.settleBootstrap()
    jest.advanceTimersByTime(UNREACHED_BOUND_MS)
    await wait
    const second = image.settleBootstrap()
    expect(jest.getTimerCount()).toBe(0)
    await second
    const exit = Promise.withResolvers<boolean>()
    observer.whenExited(exit.resolve)
    observer.expectExit(true, false)
    expect(await exit.promise).toBe(false)
  } finally {
    observer.cancel()
    jest.useRealTimers()
  }
})

const WORKER = "worker-without-code"

/** The page watches a Worker whose code never arrived, and which reports from its entry alone. */
function codeless() {
  const locks = new FakeLocks()
  const observer = new WorkerExitObserver()
  const arm = observer.armLifetime(locks.manager("page") as LockManager)
  const reports: WorkerLifetimeReply[] = []
  const identify = () =>
    identifyWithoutCode(arm, locks.manager(WORKER) as LockManager, (reply) => {
      reports.push(reply)
      observer.identify(reply)
    })
  return { locks, observer, arm, reports, identify }
}

test("a Worker whose code never arrived still proves its exit, and only once it ended", async () => {
  const { locks, observer, arm, reports, identify } = codeless()
  try {
    await identify()
    expect(reports).toEqual([{ type: WorkerLifetimeType.REPORT, name: arm.exit, client: WORKER }])
    expect(observer.provable).toBe(true)
    const exit = Promise.withResolvers<boolean>()
    observer.whenExited(exit.resolve)
    observer.expectExit(true, false)
    expect(await Promise.race([exit.promise, Bun.sleep(1).then(() => PENDING)])).toBe(PENDING)
    locks.exit(WORKER)
    expect(await exit.promise).toBe(true)
  } finally {
    observer.cancel()
  }
})

test("a Worker without code reports nothing when the manager refuses an anchor", async () => {
  const { locks, observer, arm, reports, identify } = codeless()
  try {
    locks.refuse = (name) => name === arm.anchors[0]
    await identify()
    expect(reports).toEqual([])
  } finally {
    observer.cancel()
  }
})
