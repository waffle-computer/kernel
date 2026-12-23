import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test"
import { GroupOp } from "../group/protocol.js"
import {
  holdLifetimeArm,
  LifetimeAnchors,
  useLifetimeRecheckClock,
  type LifetimeRecheckClock,
} from "../core/lifetime.js"
import { MemoryGroups } from "../group/state.js"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"

// Plan group-futex-retirement, gap 1. Bun has no Web Locks, so these tests install an in-memory
// lock manager and check the owner's bookkeeping and its exit proof; the browser regression
// tests (tests/running-member-reuse-browser-runner.ts) check real threads and a real guest.
class FakeRecheckClock implements LifetimeRecheckClock {
  private readonly timers = new Set<() => Promise<void>>()
  readonly delays: number[] = []

  get pending(): number {
    return this.timers.size
  }

  schedule(run: () => Promise<void>, ms: number): () => void {
    this.delays.push(ms)
    this.timers.add(run)
    return () => {
      this.timers.delete(run)
    }
  }

  async tick(): Promise<void> {
    const due = Array.from(this.timers)
    this.timers.clear()
    await Promise.all(due.map((run) => run()))
  }
}

let locks: FakeLocks
let recheckClock: FakeRecheckClock
let restoreRecheckClock: (() => void) | undefined
beforeEach(() => {
  locks = new FakeLocks()
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true })
  recheckClock = new FakeRecheckClock()
  restoreRecheckClock = useLifetimeRecheckClock(locks, recheckClock)
})
/**
 * Exit waits the owner started in this case. Each one re-checks its proof every `RECHECK_MS` until
 * it ends, proven or found unprovable, and its timer would otherwise outlive the case.
 */
const exitWaits = new Set<LifetimeAnchors>()
// Installed in beforeAll, not at load: when a name filter skips every case, Bun skips afterAll
// too, and a spy installed at load would leak into later files.
let awaitExitSpy: ReturnType<typeof spyOn> | undefined
beforeAll(() => {
  const awaitExit = LifetimeAnchors.prototype.awaitExit
  awaitExitSpy = spyOn(LifetimeAnchors.prototype, "awaitExit").mockImplementation(function (
    this: LifetimeAnchors,
    ...args: Parameters<LifetimeAnchors["awaitExit"]>
  ) {
    exitWaits.add(this)
    return awaitExit.apply(this, args)
  })
})
afterAll(() => awaitExitSpy?.mockRestore())

/** Exit waits that have not ended. Private on purpose: the owner exposes no recheck state. */
const pendingExitWaits = () => Array.from(exitWaits).filter((wait) => !Reflect.get(wait, "over"))

/** Every other client exits, as at the end of a case, and each exit wait this case started ends. */
async function settleExitWaits(): Promise<void> {
  locks.exitOthers()
  await until(async () => {
    if (pendingExitWaits().length && recheckClock.pending) await recheckClock.tick()
    return !pendingExitWaits().length
  }, "every exit wait in this case ends")
  expect(recheckClock.pending).toBe(0)
  exitWaits.clear()
}

afterEach(async () => {
  await settleExitWaits()
  restoreRecheckClock?.()
  restoreRecheckClock = undefined
  Reflect.deleteProperty(globalThis.navigator, "locks")
})

/** Settles microtasks and timers until `done`; the cap only catches a hang. */
async function until(
  done: () => boolean | Promise<boolean>,
  what: string,
  capMs = 8_000,
): Promise<void> {
  const cap = Date.now() + capMs
  while (!(await done())) {
    if (Date.now() > cap) throw new Error(`timed out waiting until ${what}`)
    await Bun.sleep(1)
  }
}
/** Fires every scheduled backstop re-check and waits for each proof query to complete. */
const rechecks = () => recheckClock.tick()

test("without a lock manager the owner issues no lifetime locks and reuses at stop", () => {
  Reflect.deleteProperty(globalThis.navigator, "locks")
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 })
  const leader = groups.admit(1, "d", "new")
  leader.launch().request.port.close()
  const owner = groups.owner(leader.group)!
  const join = (pid: number) => {
    const lease = groups.admit(pid, "d", leader.group)
    const { request } = lease.launch()
    request.port.close()
    return { lease, request }
  }
  const busy = join(2),
    keeper = join(3)
  expect(busy.request.lifetime).toBeUndefined()
  const [page] = owner.request(busy.lease, GroupOp.GROW, 1)
  busy.lease.stopRequested()
  busy.lease.stopped()
  expect(owner.snapshot()).toMatchObject({ exiting: 0, quarantinedBytes: 0 })
  expect(owner.request(keeper.lease, GroupOp.GROW, 1)[0]).toBe(page!)
})

// The process owner and the filesystem kernel wait on their Worker's lifetime for its whole
// life, with the backstop deferred until a stop is requested or a grant hints at an exit.
async function longLived() {
  const anchors = new LifetimeAnchors(locks, "waffle-test-worker")
  const client = await locks.as("worker", () => holdLifetimeArm(anchors.arm, () => false))
  if (!client) throw new Error("The Worker did not hold its lifetime")
  anchors.identify(client)
  const outcome: { exited?: boolean } = {}
  anchors.awaitExit(
    () => (outcome.exited = true),
    () => (outcome.exited = false),
    false,
  )
  return { anchors, outcome }
}

/** A same-origin script takes the exit lock and keeps it, so no grant reaches the page. */
function keepExitLock(anchors: LifetimeAnchors): void {
  void locks.as("guest", () =>
    locks.request(anchors.arm.exit, { steal: true }, () => new Promise(() => {})),
  )
}

test("a live Worker's wait reads no proof until its stop is requested", async () => {
  const { anchors, outcome } = await longLived()
  const queries = locks.queries
  expect(recheckClock.pending).toBe(0)
  await rechecks()
  expect(locks.queries).toBe(queries)

  keepExitLock(anchors)
  locks.exit("worker")
  anchors.expectExit()
  expect(recheckClock.pending).toBe(1)
  await rechecks()
  await until(() => outcome.exited !== undefined, "the backstop proves the exit")
  expect(outcome.exited).toBe(true)
  expect(recheckClock.pending).toBe(0)
})

test("a grant whose check finds the Worker still live keeps re-reading the proof", async () => {
  const { anchors, outcome } = await longLived()
  // A forged hint: the page is granted the exit lock while the Worker still queues on its anchors.
  await locks.as("guest", () => locks.request(anchors.arm.exit, { steal: true }, () => {}))
  await until(() => locks.holder(anchors.arm.exit) === "page", "the page holds the exit lock")
  const queries = locks.queries
  expect(recheckClock.pending).toBe(1)
  await rechecks()
  expect(locks.queries).toBeGreaterThan(queries)
  expect(outcome.exited).toBeUndefined()

  // The page keeps the exit lock, so the Worker's later exit sends no grant.
  locks.exit("worker")
  await rechecks()
  await until(() => outcome.exited !== undefined, "the backstop proves the exit")
  expect(outcome.exited).toBe(true)
  expect(recheckClock.pending).toBe(0)
})

// A root admission that fails after launch() never posts the request, so no agent can ever hold
// its locks. Its rollback must not wait for an exit proof: on Node no thread would report one.
test("a launched request that never left the page is reclaimed without an exit wait", () => {
  const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 })
  const stoppedLease = groups.admit(1, "d", "new")
  stoppedLease.launch().request.port.close()
  stoppedLease.stopped()
  expect(groups.snapshot()).toMatchObject([{ ended: true, exiting: 1 }])

  const lease = groups.admit(2, "d", "new")
  const { request } = lease.launch()
  request.port.close()
  const queries = locks.queries
  lease.unpublished()
  expect(locks.queries).toBe(queries)
  expect(groups.snapshot().filter((snapshot) => snapshot.id === lease.group.id)).toEqual([])
  expect(groups.unended()).toBe(0)
})
