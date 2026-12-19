/**
 * Presence under races between storage, the liveness lock, page visibility and teardown: a leader
 * never holds the liveness lock or says `here` while its storage is parked, real startup failures
 * survive a brief hide, a thawed leader answers, refused locks retry with a bound, and `leave()`
 * settles only after every runtime and lock request is gone.
 */
import { afterEach, expect, test } from "bun:test"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PresenceRole, type PresenceState, PresenceWait } from "../vfs/ownership/presence.js"
import {
  LeaderPhase,
  leaderLockName,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
} from "../vfs/ownership/presence-protocol.js"
import { OwnerLossReason } from "../vfs/runtime-error.js"
import {
  follows,
  leads,
  type PageLocks,
  PresenceWorld,
  starts,
  type TestPage,
  until,
  WORKSPACE,
} from "./fixtures/presence-pages.js"

const worlds: PresenceWorld[] = []
const LIVENESS = leaderLockName(WORKSPACE)
const STORAGE = workspaceLockName(WORKSPACE)
/** Hang cap for a state each case expects; a page that never gets there fails the case. */
const CAP_MS = 3_000

function world(): PresenceWorld {
  const created = new PresenceWorld()
  worlds.push(created)
  return created
}

afterEach(() => {
  for (const created of worlds.splice(0)) created.closeAll()
})

/** `client` holds `name` exclusively until released. */
function hold(origin: PresenceWorld, client: string, name: string) {
  const held = Promise.withResolvers<void>()
  const done = origin.locks.as(client, () => origin.locks.request(name, {}, () => held.promise))
  return { release: () => held.resolve(), done }
}

test("a leader that parks while its liveness request is queued never takes it nor says here", async () => {
  const origin = world()
  const ghost = hold(origin, "ghost", LIVENESS)
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await until(
    () => origin.locks.queued(LIVENESS).includes("a") && Boolean(a.live?.holdsStorage),
    "a holds storage and waits for the liveness lock",
    CAP_MS,
  )
  await Bun.sleep(10)
  const posted = origin.channels.posted.length
  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks", CAP_MS)
  ghost.release()
  await ghost.done
  await Bun.sleep(40)
  expect(a.role).toBe(PresenceRole.Parked)
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
  expect(origin.locks.queued(LIVENESS)).not.toContain("a")
  expect(a.announcedSince(posted)).toBe(false)

  a.page.emit(PageSignal.Visible)
  await leads(a)
})

test("a leader that parks after its runtime is ready but before its start returns stays parked and silent", async () => {
  const origin = world()
  const afterReady = Promise.withResolvers<void>()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  a.afterReady = afterReady.promise
  await until(() => a.role === PresenceRole.Leader, "a leads", CAP_MS)
  const posted = origin.channels.posted.length
  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks", CAP_MS)
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()

  afterReady.resolve()
  await Bun.sleep(40)
  expect(a.role).toBe(PresenceRole.Parked)
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
  expect(a.announcedSince(posted)).toBe(false)

  a.page.emit(PageSignal.Visible)
  await leads(a)
  expect(starts(a)).toBe(1)
})

test("a page that only syncs when hidden still reports a startup failure after a brief hide", async () => {
  const origin = world()
  const elsewhere = hold(origin, "elsewhere", STORAGE)
  const a = origin.open("a")
  await until(() => origin.locks.queued(STORAGE).includes(a.kernel), "a waits on storage", CAP_MS)
  a.page.emit(PageSignal.Hidden)
  a.page.emit(PageSignal.Visible)
  a.failOpen = new Error("corrupt workspace")
  elsewhere.release()
  await until(() => a.role === PresenceRole.Ended, "presence ends", CAP_MS)
  expect(a.presence.state.error?.message).toBe("corrupt workspace")
  expect(starts(a)).toBe(1)
  expect(origin.storageHolder()).toBeUndefined()
})

test("a start queued behind an earlier one does not run while the page is hidden", async () => {
  const origin = world()
  const elsewhere = hold(origin, "elsewhere", STORAGE)
  const slowAbort = Promise.withResolvers<void>()
  const a = origin.open("a")
  a.slowAbort = slowAbort.promise
  await until(() => origin.locks.queued(STORAGE).includes(a.kernel), "a waits on storage", CAP_MS)

  // A page that leads, announces once and is gone: `a` aborts its start, follows, then joins
  // again.
  const phantom = { name: "phantom", suspended: false, closed: false }
  const leading = hold(origin, phantom.name, LIVENESS)
  origin.channels
    .open(phantom, presenceChannelName(WORKSPACE), () => {})
    .post({
      kind: PresenceMessageKind.Here,
      rev: PRESENCE_REVISION,
      leaderId: phantom.name,
      phase: LeaderPhase.Ready,
    })
  await until(() => a.role === PresenceRole.Follower, "a follows the phantom", CAP_MS)
  leading.release()
  await until(
    () => a.states.filter(({ role }) => role === PresenceRole.Starting).length === 2,
    "a starts again behind its aborted start",
    CAP_MS,
  )
  expect(a.startSignals[0]?.reason?.message).toMatch(/Another page leads/)
  a.page.emit(PageSignal.Hidden)
  slowAbort.resolve()
  await until(() => a.role === PresenceRole.Joining, "a joins again while hidden", CAP_MS)
  await Bun.sleep(60)
  expect(starts(a)).toBe(1)

  a.page.emit(PageSignal.Visible)
  await until(() => starts(a) === 2, "a starts once shown", CAP_MS)
  elsewhere.release()
  await leads(a)
})

test("a frozen desktop leader that kept its locks says here when it thaws", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  a.freeze()
  const b = origin.open("b")
  await until(
    () => b.presence.state.wait === PresenceWait.SuspendedLeader,
    "b reports a suspended leader",
    CAP_MS,
  )
  a.thaw()
  await follows(b, a, CAP_MS)
  expect(a.role).toBe(PresenceRole.Leader)
  expect(b.live).toBeUndefined()
  expect(starts(b)).toBe(1)
})

/** A lock manager that refuses the exclusive liveness request with `AbortError` `times` times. */
function refusing(times: number, count: { refused: number }) {
  return (locks: PageLocks): PageLocks => ({
    query: () => locks.query(),
    request: ((name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
      if (name !== LIVENESS || options.mode === "shared" || count.refused >= times)
        return locks.request(name, options, callback)
      count.refused++
      return Promise.reject(new DOMException("The browsing context is going away", "AbortError"))
    }) as LockManager["request"],
  })
}

test("a liveness lock the browser keeps refusing ends presence with EIO after bounded retries", async () => {
  const origin = world()
  const count = { refused: 0 }
  const a = origin.open("a", { locks: refusing(100, count) })
  await until(() => a.role === PresenceRole.Ended, "presence ends", CAP_MS)
  const { error } = a.presence.state
  expect(error).toBeInstanceOf(VfsErrnoError)
  expect((error as VfsErrnoError).errno).toBe(Errno.EIO)
  expect(count.refused).toBeLessThan(100)
  expect(a.live).toBeUndefined()
  expect(origin.storageHolder()).toBeUndefined()
})

test("refusals before a park do not count against the liveness lock taken after it", async () => {
  const origin = world()
  const count = { refused: 0 }
  // Eight refusals in all: more than the bound, but never that many in one attempt to take it.
  const a = origin.open("a", { park: StorageParkPolicy.Hidden, locks: refusing(8, count) })
  await until(() => count.refused >= 4, "the browser refuses the lock four times", CAP_MS)
  a.page.emit(PageSignal.Hidden)
  await until(() => a.role === PresenceRole.Parked, "a parks", CAP_MS)
  a.page.emit(PageSignal.Visible)
  await leads(a)
  expect(count.refused).toBe(8)
  expect(origin.locks.holder(LIVENESS)).toBe("a")
})

test("a liveness lock refused a few times is taken on a later try", async () => {
  const origin = world()
  const count = { refused: 0 }
  const a = origin.open("a", { locks: refusing(2, count) })
  await leads(a)
  expect(count.refused).toBe(2)
  expect(origin.locks.holder(LIVENESS)).toBe("a")
})

test("leave() during a superseded runtime's disposal waits for it and its liveness lock", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const runtime = a.live!
  const disposing = Promise.withResolvers<void>()
  a.slowDispose = disposing.promise
  runtime.lose({ reason: OwnerLossReason.Superseded, message: "another owner wrote it" })
  await until(() => runtime.disposed, "the runtime is disposing", CAP_MS)
  let left = false
  const leaving = a.presence.leave().then(() => {
    left = true
  })
  await Bun.sleep(40)
  expect(left).toBe(false)
  expect(origin.locks.holder(LIVENESS)).toBe("a")
  disposing.resolve()
  await leaving
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
  expect(a.role).toBe(PresenceRole.Ended)
  expect(starts(a)).toBe(1)
})

test("leave() after a fault ended presence waits for the same teardown", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const runtime = a.live!
  const disposing = Promise.withResolvers<void>()
  a.slowDispose = disposing.promise
  runtime.lose({ reason: OwnerLossReason.Fault, message: "the storage Worker failed" })
  await until(() => runtime.disposed, "the runtime is disposing", CAP_MS)
  let left = false
  const leaving = a.presence.leave().then(() => {
    left = true
  })
  await Bun.sleep(40)
  expect(left).toBe(false)
  disposing.resolve()
  await leaving
  expect(a.role).toBe(PresenceRole.Ended)
  expect(a.presence.state.error?.message).toBe("the storage Worker failed")
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
})

test("leave() from the first onChange that says a page follows leaves no lock request", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b")
  const left = Promise.withResolvers<void>()
  b.presence.onChange = ({ role }) => {
    if (role === PresenceRole.Follower) left.resolve(b.presence.leave())
  }
  await left.promise
  expect(b.role).toBe(PresenceRole.Ended)
  expect(origin.locks.entries("b")).toBe(0)
})

/** Have `page` leave from an abort listener on `signal`. Answers once it left, with the role it has. */
async function leavesOnAbort(page: TestPage, signal: AbortSignal): Promise<PresenceState["role"]> {
  const left = Promise.withResolvers<void>()
  signal.addEventListener("abort", () => left.resolve(page.presence.leave()), { once: true })
  await left.promise
  return page.role
}

test("leave() from the abort of a start another leader ended stays ended", async () => {
  const origin = world()
  const boot = Promise.withResolvers<void>()
  const b = origin.open("b")
  b.beforeStorage = boot.promise
  await until(() => starts(b) === 1, "b starts", CAP_MS)
  const left = leavesOnAbort(b, b.startSignals[0]!)
  const a = origin.open("a")
  await until(() => b.startSignals[0]!.aborted, "a's lead aborts b's start", CAP_MS)
  boot.resolve()
  expect(await left).toBe(PresenceRole.Ended)
  expect(b.states.at(-1)).toEqual({ role: PresenceRole.Ended })
  expect(origin.locks.entries("b")).toBe(0)
  expect(origin.channels.openChannels(b)).toBe(0)
  await leads(a)
})

test("leave() from the abort of a start a page from before a clear ended stays ended", async () => {
  const origin = world()
  const old = origin.open("old")
  await leads(old)
  const disposal = Promise.reject(new Error("the I/O Worker did not stop"))
  disposal.catch(() => {})
  old.slowDispose = disposal
  origin.clearSiteData()
  // It answers only once the new page has begun to start.
  origin.channels.hold(old)
  const boot = Promise.withResolvers<void>()
  const next = origin.open("next")
  next.beforeStorage = boot.promise
  await until(() => starts(next) === 1, "next starts", CAP_MS)
  const left = leavesOnAbort(next, next.startSignals[0]!)
  origin.channels.release(old)
  await until(() => next.startSignals[0]!.aborted, "the old page aborts next's start", CAP_MS)
  const asked = next.probes
  boot.resolve()
  expect(await left).toBe(PresenceRole.Ended)
  expect(next.states.at(-1)).toEqual({ role: PresenceRole.Ended })
  await Bun.sleep(next.host.quietWindowMs * 2)
  expect(next.probes).toBe(asked)
  expect(origin.channels.openChannels(next)).toBe(0)
})

test("leave() from the abort of the lease a park ends stays ended", async () => {
  const origin = world()
  const a = origin.open("a", { park: StorageParkPolicy.Hidden })
  await leads(a)
  const left = leavesOnAbort(a, a.presence.lease!.signal)
  a.page.emit(PageSignal.Hidden)
  expect(await left).toBe(PresenceRole.Ended)
  expect(a.states.at(-1)).toEqual({ role: PresenceRole.Ended })
  expect(a.live).toBeUndefined()
  expect(origin.locks.entries("a")).toBe(0)
  expect(origin.channels.openChannels(a)).toBe(0)
})

test("leave() withdraws a liveness request still queued", async () => {
  const origin = world()
  const ghost = hold(origin, "ghost", LIVENESS)
  const a = origin.open("a")
  await until(() => origin.locks.queued(LIVENESS).includes("a"), "a waits for liveness", CAP_MS)
  await a.presence.leave()
  expect(origin.locks.queued(LIVENESS)).not.toContain("a")
  expect(origin.storageHolder()).toBeUndefined()
  ghost.release()
  await ghost.done
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
})

test("leave() before the start returns keeps the liveness lock until that runtime is disposed", async () => {
  const origin = world()
  const afterReady = Promise.withResolvers<void>()
  const a = origin.open("a")
  a.afterReady = afterReady.promise
  await until(() => origin.locks.holder(LIVENESS) === "a", "a takes the liveness lock", CAP_MS)
  const runtime = a.runtimes[0]!
  let left = false
  const leaving = a.presence.leave().then(() => {
    left = true
  })
  await Bun.sleep(40)
  expect(left).toBe(false)
  expect(origin.locks.holder(LIVENESS)).toBe("a")
  expect(a.startSignals[0]?.reason?.message).toMatch(/left/)
  afterReady.resolve()
  await leaving
  expect(runtime.disposed).toBe(true)
  expect(origin.locks.holder(LIVENESS)).toBeUndefined()
  expect(origin.storageHolder()).toBeUndefined()
})

test("leave() waits for the runtime of a start it aborted before that start held storage", async () => {
  const origin = world()
  const answered = Promise.withResolvers<void>()
  const disposing = Promise.withResolvers<void>()
  const a = origin.open("a")
  a.silentStart = answered.promise
  a.slowDispose = disposing.promise
  await until(() => a.runtimes.length === 1, "a starts", CAP_MS)
  const runtime = a.runtimes[0]!
  let left = false
  const leaving = a.presence.leave().then(() => {
    left = true
  })
  answered.resolve()
  await until(() => runtime.disposed, "the aborted start's runtime is disposing", CAP_MS)
  await Bun.sleep(40)
  expect(left).toBe(false)
  disposing.resolve()
  await leaving
  expect(a.role).toBe(PresenceRole.Ended)
})

test("a page that is ending is not followed: a follower keeps its state, a new page waits", async () => {
  const origin = world()
  const disposing = Promise.withResolvers<void>()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b", { visible: false })
  await follows(b, a)
  a.slowDispose = disposing.promise
  const leaving = a.presence.leave()
  const followed = b.states.length
  const said = a.said(PresenceMessageKind.Here)
  const c = origin.open("c")
  await until(() => a.said(PresenceMessageKind.Here) > said, "a says it is ending", CAP_MS)
  await until(() => starts(c) === 1, "c starts", CAP_MS)
  expect(b.states.slice(followed)).toEqual([])
  expect(c.states.map((state) => state.role)).not.toContain(PresenceRole.Follower)
  disposing.resolve()
  await leaving
  await leads(c)
  expect(starts(c)).toBe(1)
})

test("a follower hears nothing new when another page probes", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const b = origin.open("b")
  await follows(b, a)
  const seen = b.states.length
  const c = origin.open("c")
  await follows(c, a)
  await Bun.sleep(20)
  expect(b.states.length).toBe(seen)
})
