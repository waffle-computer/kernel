/**
 * When a joining page starts. Nobody holding the workspace or leader liveness lock ends the wait
 * for `here` at once; a held lock, or a browser that will not say, keeps the page waiting the whole
 * window. Pages here that must not wait, or must not give up waiting, get a window longer than any
 * test, so the outcome shows which of the two ended the wait.
 */
import { afterEach, expect, test } from "bun:test"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PresenceRole, PresenceWait } from "../vfs/ownership/presence.js"
import { leaderLockName, PRESENCE_REVISION } from "../vfs/ownership/presence-protocol.js"
import { OwnerLossReason } from "../vfs/runtime-error.js"
import {
  follows,
  leads,
  type PageLocks,
  PresenceWorld,
  starts,
  until,
  WORKSPACE,
} from "./fixtures/presence-pages.js"

const worlds: PresenceWorld[] = []
const LIVENESS = leaderLockName(WORKSPACE)
const STORAGE = workspaceLockName(WORKSPACE)
/** A window no test outlives. */
const ENDLESS_MS = 600_000
/** Long enough for a lock query's answer, and whatever a wrong answer would start, to land. */
const SETTLE_MS = 40

function world(): PresenceWorld {
  const created = new PresenceWorld()
  worlds.push(created)
  return created
}

afterEach(() => {
  for (const created of worlds.splice(0)) {
    created.closeAll()
    for (const page of created.pages) void page.presence.leave()
  }
})

/** `client` holds `name` until released. */
function hold(origin: PresenceWorld, client: string, name: string, mode: LockMode = "exclusive") {
  const held = Promise.withResolvers<void>()
  const done = origin.locks.as(client, () =>
    origin.locks.request(name, { mode }, () => held.promise),
  )
  return { release: () => held.resolve(), done }
}

/** Page locks whose queries answer, in order, only when the test says with what. */
function heldQueries() {
  const asked: PromiseWithResolvers<LockManagerSnapshot>[] = []
  const locks = (page: PageLocks): PageLocks => ({
    request: page.request,
    query: () => {
      const answer = Promise.withResolvers<LockManagerSnapshot>()
      asked.push(answer)
      return answer.promise
    },
  })
  return { locks, asked }
}

const NOTHING_HELD: LockManagerSnapshot = { held: [], pending: [] }

test("a lone visible page starts without waiting out the window", async () => {
  const origin = world()
  const a = origin.open("a", { probeWindowMs: ENDLESS_MS })
  await leads(a)
  expect(starts(a)).toBe(1)
})

test.each([STORAGE, LIVENESS])("a page waits for here while another holds %s", async (name) => {
  const origin = world()
  const elsewhere = hold(origin, "elsewhere", name)
  const a = origin.open("a", { probeWindowMs: ENDLESS_MS })
  await Bun.sleep(SETTLE_MS)
  expect(a.role).toBe(PresenceRole.Joining)
  expect(starts(a)).toBe(0)
  elsewhere.release()
  await elsewhere.done
})

test("a follower's passing shared hold of the liveness lock does not count as a leader", async () => {
  const origin = world()
  const follower = hold(origin, "follower", LIVENESS, "shared")
  const a = origin.open("a", { probeWindowMs: ENDLESS_MS })
  await until(() => starts(a) === 1, "a starts")
  follower.release()
  await leads(a)
})

test("a page whose browser refuses the query waits the window, then starts", async () => {
  const origin = world()
  origin.locks.queryFailures = 2
  const patient = origin.open("patient", { probeWindowMs: ENDLESS_MS })
  await Bun.sleep(SETTLE_MS)
  expect(patient.role).toBe(PresenceRole.Joining)
  await patient.presence.leave()
  const a = origin.open("a")
  await leads(a)
  expect(origin.locks.queryFailures).toBe(0)
})

test("a second page opened before the first holds storage follows after one aborted start", async () => {
  const origin = world()
  const boot = Promise.withResolvers<void>()
  const a = origin.open("a", { visible: false, probeWindowMs: ENDLESS_MS })
  a.beforeStorage = boot.promise
  a.page.emit(PageSignal.Visible)
  await until(() => starts(a) === 1, "a starts")
  const b = origin.open("b", { visible: false, probeWindowMs: ENDLESS_MS })
  b.beforeStorage = new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
  b.page.emit(PageSignal.Visible)
  await until(() => starts(b) === 1, "b starts too")
  boot.resolve()
  await leads(a)
  await follows(b, a)
  await until(() => b.live === undefined, "b's start is disposed")
  expect(starts(a)).toBe(1)
  expect(starts(b)).toBe(1)
  expect(b.states.map((state) => state.role)).not.toContain(PresenceRole.Leader)
  expect(origin.storageHolder()).toBe(a.kernel)
})

test("a page that joins while the leader is parked leads at once", async () => {
  const origin = world()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await leads(a)
  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks")
  const b = origin.open("b", { probeWindowMs: ENDLESS_MS })
  await leads(b)
  a.page.emit(PageSignal.Visible)
  await follows(a, b)
  expect(a.live).toBeUndefined()
})

test("a parked leader that returns while a follower starts leads again, and the follower yields", async () => {
  const origin = world()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await leads(a)
  const runtime = a.live
  const boot = Promise.withResolvers<void>()
  const b = origin.open("b")
  b.beforeStorage = boot.promise
  await follows(b, a)
  a.page.emit(PageSignal.Hidden)
  await until(() => starts(b) === 1, "b starts")
  expect(a.role).toBe(PresenceRole.Parked)
  a.page.emit(PageSignal.Visible)
  await until(() => a.role === PresenceRole.Leader, "a leads again")
  await follows(b, a)
  boot.resolve()
  await until(() => b.live === undefined, "b's start is disposed")
  expect(a.live).toBe(runtime)
  expect(origin.storageHolder()).toBe(a.kernel)
  expect(starts(b)).toBe(1)
  expect(b.states.map((state) => state.role)).not.toContain(PresenceRole.Leader)
  a.close()
  await leads(b)
})

test("a suspended leader's Worker keeps a joining page waiting, and it follows the page's return", async () => {
  const origin = world()
  const leader = origin.open("leader")
  await leads(leader)
  leader.suspend()
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
  const b = origin.open("b", { probeWindowMs: ENDLESS_MS })
  await Bun.sleep(SETTLE_MS)
  expect(b.role).toBe(PresenceRole.Joining)
  leader.resume()
  await follows(b, leader)
  expect(starts(b)).toBe(0)
})

test("a follower whose closed leader still holds storage waits the window, then for the storage", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b")
  await follows(b, a)
  // The page is gone; its Worker takes a moment longer to let go.
  origin.channels.drop(a)
  origin.locks.exit(a.name)
  await until(() => origin.locks.queued(STORAGE).includes(b.kernel), "b waits for the storage")
  expect(origin.storageHolder()).toBe(a.kernel)
  a.close()
  await leads(b)
  expect(starts(b)).toBe(1)
})

test("a superseded leader disposes its runtime before it starts another", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const lost = a.live!
  const disposing = Promise.withResolvers<void>()
  a.slowDispose = disposing.promise
  lost.lose({ reason: OwnerLossReason.Superseded, message: "another page wrote the workspace" })
  await until(() => lost.disposed, "the lost runtime is disposing")
  await Bun.sleep(SETTLE_MS)
  expect(starts(a)).toBe(1)
  disposing.resolve()
  await until(() => starts(a) === 2 && Boolean(a.live?.holdsStorage), "a boots again")
  await leads(a)
})

test("a hidden page with nobody else never starts, and starts once shown", async () => {
  const origin = world()
  const a = origin.open("a", { visible: false, probeWindowMs: ENDLESS_MS })
  await Bun.sleep(SETTLE_MS)
  expect(a.role).toBe(PresenceRole.Joining)
  expect(starts(a)).toBe(0)
  a.page.emit(PageSignal.Visible)
  await leads(a)
  expect(starts(a)).toBe(1)
})

test("a leader on another revision is followed without a start", async () => {
  const origin = world()
  const a = origin.open("a", { revision: PRESENCE_REVISION + 1 })
  await until(() => a.role === PresenceRole.Leader, "a leads")
  const b = origin.open("b", { probeWindowMs: ENDLESS_MS })
  await follows(b, a)
  expect(b.presence.state.wait).toBe(PresenceWait.OtherVersion)
  expect(starts(b)).toBe(0)
})

test("a page whose lock query misses a live leader yields to its here after one aborted start", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b", {
    locks: (page) => ({ request: page.request, query: async () => NOTHING_HELD }),
  })
  await follows(b, a)
  await until(() => b.live === undefined, "b's start is disposed")
  expect(starts(b)).toBeLessThanOrEqual(1)
  expect(a.role).toBe(PresenceRole.Leader)
  expect(origin.storageHolder()).toBe(a.kernel)
})

test("a first visit whose query answers after its last probe went out sends no second one", async () => {
  const origin = new PresenceWorld({ led: false })
  worlds.push(origin)
  const { locks, asked } = heldQueries()
  const a = origin.open("a", { locks })
  origin.channels.hold(a)
  await until(() => a.probes === 2, "a sends its last probe")
  asked[0]!.resolve(NOTHING_HELD)
  await Bun.sleep(SETTLE_MS)
  expect(a.probes).toBe(2)
  origin.channels.release(a)
  await leads(a)
  expect(origin.channels.openChannels(a)).toBe(1)
})

test("leave() while the query is pending: its answer starts nothing", async () => {
  const origin = world()
  const { locks, asked } = heldQueries()
  const a = origin.open("a", { locks, probeWindowMs: ENDLESS_MS })
  await a.presence.leave()
  asked[0]!.resolve(NOTHING_HELD)
  await Bun.sleep(SETTLE_MS)
  expect(a.role).toBe(PresenceRole.Ended)
  expect(starts(a)).toBe(0)
})

test("a here while the query is pending: its answer starts nothing, then or after joining again", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const { locks, asked } = heldQueries()
  const b = origin.open("b", { locks, probeWindowMs: ENDLESS_MS })
  await follows(b, a)
  a.close()
  await until(() => b.role === PresenceRole.Joining, "b joins again")
  expect(asked).toHaveLength(2)
  asked[0]!.resolve(NOTHING_HELD)
  await Bun.sleep(SETTLE_MS)
  expect(b.role).toBe(PresenceRole.Joining)
  expect(starts(b)).toBe(0)
  asked[1]!.resolve(NOTHING_HELD)
  await leads(b)
  expect(starts(b)).toBe(1)
})

test("the window ending while the query is pending: its answer starts nothing more", async () => {
  const origin = world()
  const { locks, asked } = heldQueries()
  const a = origin.open("a", { locks })
  await leads(a)
  asked[0]!.resolve(NOTHING_HELD)
  await Bun.sleep(SETTLE_MS)
  expect(starts(a)).toBe(1)
  expect(a.role).toBe(PresenceRole.Leader)
})

test("a page hidden while the query is pending starts only once shown", async () => {
  const origin = world()
  const { locks, asked } = heldQueries()
  const a = origin.open("a", { locks, probeWindowMs: ENDLESS_MS })
  a.page.emit(PageSignal.Hidden)
  asked[0]!.resolve(NOTHING_HELD)
  await Bun.sleep(SETTLE_MS)
  expect(a.role).toBe(PresenceRole.Joining)
  expect(starts(a)).toBe(0)
  a.page.emit(PageSignal.Visible)
  await until(() => asked.length === 2, "a asks again")
  asked[1]!.resolve(NOTHING_HELD)
  await leads(a)
  expect(starts(a)).toBe(1)
})

test("a page hidden and shown while the query is pending starts once", async () => {
  const origin = world()
  const { locks, asked } = heldQueries()
  const a = origin.open("a", { locks, probeWindowMs: ENDLESS_MS })
  a.page.emit(PageSignal.Hidden)
  a.page.emit(PageSignal.Visible)
  asked[0]!.resolve(NOTHING_HELD)
  await leads(a)
  expect(asked).toHaveLength(1)
  expect(starts(a)).toBe(1)
})
