import { afterEach, expect, test } from "bun:test"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PresenceRole, PresenceWait } from "../vfs/ownership/presence.js"
import {
  leaderLockName,
  PRESENCE_REVISION,
  PresenceMessageKind,
} from "../vfs/ownership/presence-protocol.js"
import {
  PresenceWorld,
  soleLeader,
  until,
  WORKSPACE,
  type TestPage,
} from "./fixtures/presence-pages.js"

const worlds: PresenceWorld[] = []

function world(): PresenceWorld {
  const created = new PresenceWorld()
  worlds.push(created)
  return created
}

afterEach(() => {
  for (const created of worlds.splice(0)) created.closeAll()
})

/** Waits until `page` leads with a ready runtime that holds the workspace's storage. */
async function leads(page: TestPage): Promise<void> {
  await until(
    () => page.role === PresenceRole.Leader && Boolean(page.live?.holdsStorage),
    `${page.name} leads`,
  )
  await until(() => announcedReady(page), `${page.name} announced ready`)
}

function announcedReady(page: TestPage): boolean {
  return page.world.channels.posted.some(
    ({ page: from, message }) =>
      from === page.name && message.kind === PresenceMessageKind.Here && message.phase === "ready",
  )
}

async function follows(page: TestPage, leader: TestPage): Promise<void> {
  await until(
    () => page.role === PresenceRole.Follower && page.presence.state.leaderId === leader.name,
    `${page.name} follows ${leader.name}`,
  )
}

/** The runtimes `page` started, aborted ones included. */
const starts = (page: TestPage) => page.runtimes.length

test("two visible pages with no leader: exactly one leads, the other follows after one aborted start", async () => {
  const origin = world()
  const a = origin.open("a")
  const b = origin.open("b")
  await until(() => Boolean(soleLeader([a, b])), "one page leads")
  const leader = soleLeader([a, b])!
  const follower = leader === a ? b : a
  await leads(leader)
  await follows(follower, leader)
  expect(origin.storageHolder()).toBe(leader.kernel)
  expect(starts(leader)).toBe(1)
  expect(starts(follower)).toBeLessThanOrEqual(1)
  expect(follower.live).toBeUndefined()
  expect(follower.states.map((state) => state.role)).not.toContain(PresenceRole.Leader)
})

test("a follower waits on the liveness lock and boots when the leader page closes", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b")
  await follows(b, a)
  expect(origin.locks.queued(leaderLockName(WORKSPACE))).toEqual(["b"])
  expect(starts(b)).toBe(0)
  a.close()
  await leads(b)
  expect(starts(b)).toBe(1)
  expect(origin.storageHolder()).toBe(b.kernel)
})

test("a follower's reload leaves the leader untouched", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const signal = a.presence.lease!.signal
  const settled = a.states.length
  const b = origin.open("b")
  await follows(b, a)
  b.close()
  const reloaded = origin.open("b-reloaded")
  await follows(reloaded, a)
  expect(a.states.length).toBe(settled)
  expect(signal.aborted).toBe(false)
  expect(starts(a)).toBe(1)
  expect(starts(reloaded)).toBe(0)
})

test("hidden pages never start a runtime; they lead once shown", async () => {
  const origin = world()
  const hidden = origin.open("hidden", { visible: false })
  await Bun.sleep(120)
  expect(hidden.role).toBe(PresenceRole.Joining)
  expect(starts(hidden)).toBe(0)
  hidden.page.emit(PageSignal.Visible)
  await leads(hidden)
  expect(starts(hidden)).toBe(1)
})

test("a hidden follower whose leader goes waits until shown before it starts", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b", { visible: false })
  await follows(b, a)
  a.close()
  await until(() => b.role === PresenceRole.Joining, "b joins again")
  await Bun.sleep(120)
  expect(b.role).toBe(PresenceRole.Joining)
  expect(starts(b)).toBe(0)
  b.page.emit(PageSignal.Visible)
  await leads(b)
})

test("only the storage holder announces: starting pages that wait on storage stay silent", async () => {
  const origin = world()
  const blocked = Promise.withResolvers<void>()
  const holder = origin.locks.as("elsewhere", () =>
    origin.locks.request(workspaceLock(), {}, () => blocked.promise),
  )
  const a = origin.open("a")
  const b = origin.open("b")
  await until(
    () => a.role === PresenceRole.Starting && b.role === PresenceRole.Starting,
    "both pages start",
  )
  await Bun.sleep(60)
  const announced = () =>
    origin.channels.posted.filter(({ message }) => message.kind === PresenceMessageKind.Here)
  expect(announced()).toEqual([])
  blocked.resolve()
  await holder
  await until(() => Boolean(soleLeader([a, b])), "one page leads")
  const leader = soleLeader([a, b])!
  await follows(leader === a ? b : a, leader)
  expect(new Set(announced().map(({ page }) => page))).toEqual(new Set([leader.name]))
})

function workspaceLock(): string {
  return `waffle-diskfs-lock-${WORKSPACE}`
}

test("a suspended leader: starters wait, report it after the window, and yield when it returns", async () => {
  const origin = world()
  const leader = origin.open("leader")
  await leads(leader)
  const signal = leader.presence.lease!.signal
  const b = origin.open("b")
  await follows(b, leader)

  leader.suspend()
  await until(() => b.role === PresenceRole.Starting, "b starts once the liveness lock drops")
  await until(
    () => b.presence.state.wait === PresenceWait.SuspendedLeader,
    "b reports a suspended leader",
  )
  expect(origin.storageHolder()).toBe(leader.kernel)

  leader.resume()
  await follows(b, leader)
  expect(b.live).toBeUndefined()
  expect(origin.locks.holder(leaderLockName(WORKSPACE))).toBe("leader")
  expect(leader.role).toBe(PresenceRole.Leader)
  expect(signal.aborted).toBe(false)
  expect(starts(leader)).toBe(1)
})

test("a live leader whose page lock drops takes it back and keeps its followers", async () => {
  const origin = world()
  const leader = origin.open("leader")
  await leads(leader)
  const signal = leader.presence.lease!.signal
  const b = origin.open("b")
  await follows(b, leader)

  leader.suspend()
  leader.resume()
  await until(
    () => origin.locks.holder(leaderLockName(WORKSPACE)) === "leader",
    "the leader takes its liveness lock back",
  )
  await follows(b, leader)
  expect(leader.role).toBe(PresenceRole.Leader)
  expect(signal.aborted).toBe(false)
  expect(starts(leader)).toBe(1)
  expect(starts(b)).toBeLessThanOrEqual(1)
  expect(b.live).toBeUndefined()
})

test("a page waiting on a suspended leader's storage leads once that page is gone", async () => {
  const origin = world()
  const leader = origin.open("leader")
  await leads(leader)
  const b = origin.open("b")
  await follows(b, leader)
  leader.suspend()
  await until(
    () => b.presence.state.wait === PresenceWait.SuspendedLeader,
    "b reports a suspended leader",
  )
  leader.close()
  await leads(b)
  expect(starts(b)).toBe(1)
})

test("a parked leader lets go, a visible follower takes over, and the leader then follows it", async () => {
  const origin = world()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await leads(a)
  const lease = a.presence.lease!.signal
  const b = origin.open("b")
  await follows(b, a)

  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks")
  expect(lease.aborted).toBe(true)
  await leads(b)

  a.page.emit(PageSignal.Visible)
  await follows(a, b)
  expect(a.live).toBeUndefined()
  expect(starts(a)).toBe(1)
  await Bun.sleep(100)
  expect(b.role).toBe(PresenceRole.Leader)
  expect(a.role).toBe(PresenceRole.Follower)
  expect(starts(b)).toBe(1)
})

test("a parked leader nobody replaced resumes in place and its followers stay", async () => {
  const origin = world()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await leads(a)
  const runtime = a.live
  const b = origin.open("b", { visible: false })
  await follows(b, a)

  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks")
  await until(() => b.role === PresenceRole.Joining, "b hears the leader go")
  a.page.emit(PageSignal.Visible)
  await until(() => a.role === PresenceRole.Leader, "a leads again")
  expect(a.live).toBe(runtime)
  expect(a.presence.lease!.signal.aborted).toBe(false)
  await follows(b, a)
  expect(starts(b)).toBe(0)
})

test("a page on another revision follows as another version and still takes over", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b", { revision: PRESENCE_REVISION + 1 })
  await follows(b, a)
  expect(b.presence.state.wait).toBe(PresenceWait.OtherVersion)
  a.close()
  await leads(b)
})

test("three pages, the leader goes: one new leader, the other follows it, no repeated starts", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b")
  const c = origin.open("c")
  await follows(b, a)
  await follows(c, a)
  a.close()
  await until(() => Boolean(soleLeader([b, c])), "one of b and c leads")
  const leader = soleLeader([b, c])!
  const other = leader === b ? c : b
  await follows(other, leader)
  await Bun.sleep(100)
  expect(leader.role).toBe(PresenceRole.Leader)
  expect(other.role).toBe(PresenceRole.Follower)
  expect(starts(leader)).toBe(1)
  expect(starts(other)).toBeLessThanOrEqual(1)
})

test("leave() disposes the runtime before the liveness lock goes, and a follower takes over", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const runtime = a.live!
  const b = origin.open("b")
  await follows(b, a)
  await a.presence.leave()
  expect(a.role).toBe(PresenceRole.Ended)
  expect(runtime.disposed).toBe(true)
  await leads(b)
})

test("a start that fails ends presence with its error", async () => {
  const origin = world()
  const a = origin.open("a", { visible: false })
  a.failStart = new Error("corrupt workspace")
  a.page.emit(PageSignal.Visible)
  await until(() => a.role === PresenceRole.Ended, "presence ends")
  expect(a.presence.state.error?.message).toBe("corrupt workspace")
})

test("a start a parking page abandoned while hidden joins again and starts once shown", async () => {
  const origin = world()
  const blocked = Promise.withResolvers<void>()
  const holder = origin.locks.as("elsewhere", () =>
    origin.locks.request(workspaceLock(), {}, () => blocked.promise),
  )
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await until(() => a.role === PresenceRole.Starting, "a starts")
  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Joining, "a joins again")
  expect(a.live).toBeUndefined()
  blocked.resolve()
  await holder
  await Bun.sleep(60)
  expect(starts(a)).toBe(1)
  a.page.emit(PageSignal.Visible)
  await leads(a)
  expect(starts(a)).toBe(2)
})
