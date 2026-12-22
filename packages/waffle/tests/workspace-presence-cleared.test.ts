/**
 * The site's data is cleared while pages are open. In Chromium pages opened later get other locks
 * than the old ones, though all still hear each other, and closing a handle from before the clear
 * deletes what was written since. So a page that would create the workspace first listens for a
 * page its locks do not show, and waits until every such page has closed its files.
 *
 * Nothing here waits on time: messages to a page are held and let through, and a runtime's boot,
 * opening and disposal wait on promises the test settles.
 */
import { afterEach, expect, test } from "bun:test"
import { OwnerLossReason, VfsErrorCode } from "../vfs/runtime-error.js"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PagePresence, PresenceRole, PresenceWait } from "../vfs/ownership/presence.js"
import { PRESENCE_REVISION, PresenceMessageKind } from "../vfs/ownership/presence-protocol.js"
import { shareTerminal } from "../vfs/ownership/terminal-share.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { FakeTerminal } from "./fixtures/fake-terminal.js"
import { collect } from "./fixtures/mirror-views.js"
import {
  follows,
  followsIntact,
  leads,
  type PageLocks,
  type PageOptions,
  PresenceWorld,
  starts,
  type TestPage,
  until,
  WORKSPACE,
} from "./fixtures/presence-pages.js"

const worlds: PresenceWorld[] = []
/** Quiet windows a waiting page asks through: more than the page gives a silent one. */
const PATIENT_ASKS = 6

function world(options?: { readonly led?: boolean }): PresenceWorld {
  const created = new PresenceWorld(options)
  worlds.push(created)
  return created
}

afterEach(() => {
  for (const created of worlds.splice(0)) {
    created.closeAll()
    for (const page of created.pages) void page.presence.leave()
  }
})

/** A page that leads, with the site's data cleared under it. */
async function clearedLeader(options: PageOptions = {}) {
  const origin = world()
  const old = origin.open("old", options)
  await leads(old)
  origin.clearSiteData()
  return { origin, old }
}

/** Presence ended on `page` because the document is from before the clear. */
async function outdated(page: TestPage): Promise<void> {
  await until(() => page.role === PresenceRole.Ended, `${page.name} ends`)
  const { error } = page.presence.state
  expect(error).toBeInstanceOf(VfsOwnerLostError)
  expect((error as VfsOwnerLostError).code).toBe(VfsErrorCode.OwnerLost)
  expect(error?.message).toContain("data was cleared or replaced while this page was open. Reload")
  expect(page.lifecycle.outdated).toBe(true)
}

const waitedForOldPage = (page: TestPage): boolean =>
  page.states.some((state) => state.wait === PresenceWait.OldPage)

/** `page` asks again and again, or starts a runtime: whichever comes first. */
async function keepsAsking(page: TestPage): Promise<void> {
  const before = page.probes
  await until(
    () => page.probes >= before + PATIENT_ASKS || starts(page) > 0,
    `${page.name} keeps asking`,
  )
}

/** A page that led and parked when it was hidden. Its reattach waits for `reattach.resolve()`. */
async function parkedPage(origin: PresenceWorld, locks?: PageOptions["locks"]) {
  const parked = origin.open("parked", { park: StorageParkPolicy.Hidden, locks })
  await leads(parked)
  await park(parked)
  const reattach = Promise.withResolvers<void>()
  parked.beforeReattach = reattach.promise
  return { parked, reattach }
}

async function park(page: TestPage): Promise<void> {
  page.page.emit(PageSignal.Hidden)
  await until(() => page.role === PresenceRole.Parked, `${page.name} parks`)
}

/** Every message posted so far and not held was heard, and the locks looked up for it. */
async function delivered(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Bun.sleep(1)
}

/** `page` hears all that was kept from it. */
async function hearsAll(origin: PresenceWorld, page: TestPage): Promise<void> {
  origin.channels.release(page)
  await delivered()
}

/** A shown parked page hears `leader` answer, after `leader` let its lock go, and asks again. */
async function doubts(
  origin: PresenceWorld,
  parked: TestPage,
  leader: TestPage,
  gone: () => unknown,
) {
  await delivered()
  origin.channels.hold(parked)
  const answers = leader.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, `${leader.name} answers`)
  await gone()
  const asked = parked.probes
  origin.channels.release(parked)
  await until(() => parked.probes > asked, `${parked.name} asks again`)
}

test("a new page waits for the old leader to close its files, then leads", async () => {
  const { origin, old } = await clearedLeader()
  const next = origin.open("next")
  await outdated(old)
  await leads(next)
  expect(waitedForOldPage(next)).toBe(true)
  expect(next.states.map((state) => state.role)).not.toContain(PresenceRole.Follower)
  expect(starts(old)).toBe(1)
  expect(old.live).toBeUndefined()
  expect(next.lifecycle.outdated).toBe(false)
  old.close()
  expect(origin.wiped()).toEqual([])
})

test("a page whose disposal fails goes on answering, and the new page waits for it", async () => {
  const { origin, old } = await clearedLeader()
  const failing = Promise.withResolvers<void>()
  failing.promise.catch(() => {})
  old.slowDispose = failing.promise
  failing.reject(new Error("the I/O Worker did not stop"))
  const next = origin.open("next")
  await outdated(old)
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  expect(next.presence.state).toEqual({ role: PresenceRole.Joining, wait: PresenceWait.OldPage })
  old.close()
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

/** Lock lookups whose answers the test keeps from the page between `hold()` and `release()`. */
function gatedLookups() {
  let held: PromiseWithResolvers<void> | undefined
  let looked: PromiseWithResolvers<void> | undefined
  return {
    /** Settles once the page has looked a lock up. */
    hold(): Promise<void> {
      held = Promise.withResolvers()
      looked = Promise.withResolvers()
      return looked.promise
    },
    release: () => held?.resolve(),
    gate: (locks: PageLocks): PageLocks => ({
      query: () => locks.query(),
      request: (async (name: string, options: LockOptions, run: LockGrantedCallback<unknown>) => {
        const free = await locks.request(name, options, run)
        if (!options.ifAvailable) return free
        looked?.resolve()
        await held?.promise
        return free
      }) as LockManager["request"],
    }),
  }
}

/** Lock lookups that take a while, as ones that cross processes do, and are answered in order. */
function slowLookups(locks: PageLocks): PageLocks {
  return {
    query: () => locks.query(),
    request: (async (name: string, options: LockOptions, run: LockGrantedCallback<unknown>) => {
      if (options.ifAvailable) await Bun.sleep(20)
      return locks.request(name, options, run)
    }) as LockManager["request"],
  }
}

/** Two pages split by a clear, where the old one never closes its files and `next` waits for it. */
async function waitingForOldPage(options?: PageOptions) {
  const { origin, old } = await clearedLeader()
  const failing = Promise.withResolvers<void>()
  failing.promise.catch(() => {})
  old.slowDispose = failing.promise
  failing.reject(new Error("the I/O Worker did not stop"))
  const next = origin.open("next", options)
  await until(() => waitedForOldPage(next), "next hears the old page")
  return { origin, old, next }
}

test("a waiting page that stalls past its whole wait asks before it starts", async () => {
  const { origin, old, next } = await waitingForOldPage()
  const stalled = performance.now() + next.host.suspendedLeaderMs * 2
  while (performance.now() < stalled);
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  old.close()
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a waiting page reads every answer that came before it starts", async () => {
  const { origin, old, next } = await waitingForOldPage({ locks: slowLookups })
  origin.channels.hold(next)
  const answers = old.said(PresenceMessageKind.Here)
  await until(() => old.said(PresenceMessageKind.Here) > answers, "old answers the next question")
  // The wait ends with that answer still unread.
  await Bun.sleep(next.host.suspendedLeaderMs * 2)
  expect(starts(next)).toBe(0)
  origin.channels.release(next)
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  old.close()
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a page on its first visit reads every answer that came before it starts", async () => {
  const { origin, old } = await clearedLeader()
  const failing = Promise.withResolvers<void>()
  failing.promise.catch(() => {})
  old.slowDispose = failing.promise
  failing.reject(new Error("the I/O Worker did not stop"))
  const next = origin.open("next")
  origin.channels.hold(next)
  await Bun.sleep(next.host.quietWindowMs * 4)
  expect(starts(next)).toBe(0)
  origin.channels.release(next)
  await until(() => waitedForOldPage(next), "next hears the old page")
  expect(starts(next)).toBe(0)
})

test("a page that leaves goes on answering until its runtime is disposed", async () => {
  const { origin, old } = await clearedLeader()
  const disposing = Promise.withResolvers<void>()
  old.slowDispose = disposing.promise
  const leaving = old.presence.leave()
  const next = origin.open("next")
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  expect(old.said(PresenceMessageKind.Here)).toBeGreaterThan(1)
  disposing.resolve()
  await leaving
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a start that loses its storage is aborted, and answers until its runtime is gone", async () => {
  const origin = world()
  const old = origin.open("old")
  const ready = Promise.withResolvers<void>()
  old.afterReady = ready.promise
  const failing = Promise.withResolvers<void>()
  failing.promise.catch(() => {})
  old.slowDispose = failing.promise
  await until(() => old.role === PresenceRole.Leader, "old holds storage")
  origin.clearSiteData()
  const next = origin.open("next")
  await until(() => old.startSignals[0]!.aborted, "old's start is aborted")
  failing.reject(new Error("the I/O Worker did not stop"))
  ready.resolve()
  await outdated(old)
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  old.close()
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a leader whose runtime faults while the app still starts answers until its files close", async () => {
  const origin = world()
  const old = origin.open("old")
  const ready = Promise.withResolvers<void>()
  old.afterReady = ready.promise
  await until(() => old.role === PresenceRole.Leader, "old holds storage")
  origin.clearSiteData()
  old.live!.lose({ reason: OwnerLossReason.Fault, message: "the I/O Worker failed" })
  const next = origin.open("next")
  await keepsAsking(next)
  expect(starts(next)).toBe(0)
  ready.resolve()
  await until(() => old.role === PresenceRole.Ended, "old ends")
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a waiting page says so until its start begins, also when it was hidden meanwhile", async () => {
  const { origin, old } = await clearedLeader()
  const next = origin.open("next")
  await until(() => waitedForOldPage(next), "next hears the old page")
  next.page.emit(PageSignal.Hidden)
  await outdated(old)
  // Hidden, it starts nothing once the old page was silent for long enough.
  await Bun.sleep(next.host.suspendedLeaderMs * 2)
  expect(starts(next)).toBe(0)
  next.page.emit(PageSignal.Visible)
  await leads(next)
  expect(next.states.map(({ role, wait }) => ({ role, wait }))).toEqual([
    { role: PresenceRole.Joining, wait: PresenceWait.OldPage },
    { role: PresenceRole.Starting, wait: undefined },
    { role: PresenceRole.Leader, wait: undefined },
  ])
})

test("a waiting page that is hidden and shown does not give the old page up sooner", async () => {
  const { origin, old } = await clearedLeader()
  const next = origin.open("next", { suspendedLeaderMs: 600_000 })
  await until(() => waitedForOldPage(next), "next hears the old page")
  origin.channels.hold(old)
  const asked = next.probes
  next.page.emit(PageSignal.Hidden)
  next.page.emit(PageSignal.Visible)
  await Bun.sleep(next.host.quietWindowMs * 4)
  expect(next.presence.state).toEqual({ role: PresenceRole.Joining, wait: PresenceWait.OldPage })
  expect(next.probes).toBeLessThanOrEqual(asked + 1)
  expect(starts(next)).toBe(0)
})

async function pendingCheck() {
  const origin = world()
  const old = origin.open("old")
  const check = Promise.withResolvers<void>()
  old.beforeCheck = check.promise
  await leads(old)
  const follower = origin.open("follower", { probeWindowMs: 600_000 })
  await follows(follower, old)
  expect(follower.presence.state.wait).toBeUndefined()
  expect(old.said(PresenceMessageKind.Intact)).toBe(0)
  return { origin, old, follower, check }
}

test("a follower can start if the clear keeps the locks and beats the first check", async () => {
  const { origin, old, follower, check } = await pendingCheck()
  origin.clearKeepingLocks()
  origin.led = false
  check.resolve()
  await outdated(old)
  await leads(follower)
  expect(follower.lifecycle.outdated).toBe(false)
  expect(starts(follower)).toBe(1)
})

test("a follower that received intact from its leader ends without starting after a clear", async () => {
  const { origin, old, follower, check } = await pendingCheck()
  origin.channels.hold(follower)
  check.resolve()
  await until(() => old.said(PresenceMessageKind.Intact) > 0, "the leader confirms its storage")
  expect(follower.inbox.followsIntact(follower.presence.state)).toBe(false)
  origin.channels.release(follower)
  await followsIntact(follower, old)
  expect(follower.inbox.followsIntact({ ...follower.presence.state, leaderId: "other" })).toBe(
    false,
  )
  origin.clearKeepingLocks()
  origin.led = false
  old.page.emit(PageSignal.Focused)
  await outdated(old)
  await outdated(follower)
  expect(starts(follower)).toBe(0)
})

/** The clears that leave old and new pages with the same locks. */
const KEEPING_LOCKS = [
  // Chromium, when it clears a site's files alone.
  { clears: "only the files", led: true },
  // Firefox and WebKit, and Chromium's developer tools.
  { clears: "every kind of data", led: false },
]

for (const { clears, led } of KEEPING_LOCKS)
  test(`a page opened after a clear of ${clears} that kept the locks starts once the old leader let go`, async () => {
    const origin = world()
    const old = origin.open("old")
    await leads(old)
    const follower = origin.open("follower")
    await followsIntact(follower, old)
    origin.clearKeepingLocks()
    origin.led = led
    const next = origin.open("next")
    await outdated(old)
    await outdated(follower)
    await leads(next)
    expect(next.lifecycle.outdated).toBe(false)
    expect(starts(next)).toBe(1)
    const later = origin.open("later")
    await followsIntact(later, next)
  })

const CLEARS = {
  "that split the locks": (origin: PresenceWorld) => origin.clearSiteData(),
  "that kept the locks": (origin: PresenceWorld) => origin.clearKeepingLocks(),
}

/** A leader that is busy, and a page that heard it say `intact` but got no answer to its question. */
async function lateIntact(origin: PresenceWorld, options: PageOptions = {}) {
  const old = origin.open("old", { park: StorageParkPolicy.Hidden })
  await leads(old)
  await delivered()
  const busy = Promise.withResolvers<void>()
  old.beforeCheckAnswer = busy.promise
  old.page.emit(PageSignal.Visible)
  const confirmed = old.said(PresenceMessageKind.Intact)
  await delivered()
  origin.channels.hold(old)
  const page = origin.open("page", options)
  busy.resolve()
  await until(() => old.said(PresenceMessageKind.Intact) > confirmed, "the old check answers")
  await delivered()
  expect(page.inbox.answers).toBe(0)
  return { old, page }
}

const queues = (page: TestPage) =>
  until(
    () => page.presence.state.wait === PresenceWait.SuspendedLeader,
    `${page.name} waits for the old leader's storage`,
  )

/** How the old leader comes to look at its storage after the clear. */
const LOOKS = {
  "once it thaws": {
    before: (old: TestPage) => old.suspend(),
    look: (old: TestPage) => {
      old.resume()
      old.page.emit(PageSignal.Visible)
    },
  },
  "when it gets the focus": {
    before: () => {},
    look: (old: TestPage) => old.page.emit(PageSignal.Focused),
  },
}

for (const [how, { before, look }] of Object.entries(LOOKS))
  test(`a start queued on the old locks ends if the old leader finds the loss ${how}`, async () => {
    const origin = world()
    const { old, page } = await lateIntact(origin)
    before(old)
    const check = Promise.withResolvers<void>()
    page.beforeCheck = check.promise
    await queues(page)
    origin.clearSiteData()
    look(old)
    await outdated(old)
    await outdated(page)
    const next = origin.open("next")
    await leads(next)
    check.resolve()
    await delivered()
    expect(leaders(origin)).toEqual([next])
    expect(origin.wiped()).toEqual([])
  })

const leaders = (origin: PresenceWorld): TestPage[] =>
  origin.pages.filter(({ closed, role }) => !closed && role === PresenceRole.Leader)

type Pages = { readonly old: TestPage; readonly page: TestPage }

/** The old leader parks, and `page` takes the workspace over. */
async function takesOver({ old, page }: Pages): Promise<void> {
  old.page.emit(PageSignal.Hidden)
  await until(() => page.role === PresenceRole.Leader, `${page.name} leads`)
}

async function parks({ old, page }: Pages): Promise<void> {
  await takesOver({ old, page })
  await leads(page)
  page.page.emit(PageSignal.Hidden)
  await until(() => page.role === PresenceRole.Parked, `${page.name} parks`)
}

/** What a page that launched a runtime can be doing when it hears `lost`. */
const LAUNCHED: Readonly<Record<string, (pages: Pages) => Promise<void>>> = {
  "waits for storage": ({ page }) => queues(page),
  "opens the storage it holds": async (pages) => {
    pages.page.afterReady = new Promise(() => {})
    await takesOver(pages)
  },
  leads: async (pages) => {
    await takesOver(pages)
    await leads(pages.page)
  },
  "is parked": parks,
  "comes back from the back/forward cache": async (pages) => {
    await parks(pages)
    const { page } = pages
    page.suspend()
    await delivered()
    page.beforeReattach = new Promise(() => {})
    page.resume()
    page.page.emit(PageSignal.Visible)
  },
  "follows after it led": async (pages) => {
    await parks(pages)
    const { page } = pages
    const other = page.world.open("other")
    await leads(other)
    page.page.emit(PageSignal.Visible)
    await follows(page, other)
  },
}

/** The storage of `old`'s runtime went, as any of its checks may find. */
const loses = (old: TestPage) =>
  old.live!.lose({ reason: OwnerLossReason.StorageLost, message: "The volume is gone" })

for (const [how, clear] of Object.entries(CLEARS))
  for (const [what, reach] of Object.entries(LAUNCHED))
    test(`a page that ${what} ends with a leader it heard say intact after a clear ${how}`, async () => {
      const origin = world()
      const pages = await lateIntact(origin, { park: StorageParkPolicy.Hidden })
      await reach(pages)
      clear(origin)
      loses(pages.old)
      await until(() => pages.page.role === PresenceRole.Ended, "the page ends")
      expect(pages.page.lifecycle.outdated).toBe(true)
    })

test("an old page that hears its leader's whole life only after the clear still ends", async () => {
  const origin = world()
  const busy = origin.open("busy", { visible: false })
  await delivered()
  origin.channels.hold(busy)
  const old = origin.open("old")
  await leads(old)
  await until(() => old.said(PresenceMessageKind.Intact) > 0, "the leader confirms its storage")
  origin.clearKeepingLocks()
  old.page.emit(PageSignal.Focused)
  await outdated(old)
  origin.channels.release(busy)
  await outdated(busy)
  expect(starts(busy)).toBe(0)
})

test("a page that opened before its leader and never asked it ends after a clear", async () => {
  const origin = world()
  const follower = origin.open("follower", { visible: false })
  await delivered()
  const asked = follower.probes
  const old = origin.open("old")
  await leads(old)
  await followsIntact(follower, old)
  expect(follower.probes).toBe(asked)
  origin.clearKeepingLocks()
  old.page.emit(PageSignal.Focused)
  await outdated(old)
  await outdated(follower)
  expect(starts(follower)).toBe(0)
})

/** How the storage lock of an old leader that never said `intact` comes free after a clear. */
const GOES: Readonly<Record<string, (old: TestPage) => void>> = {
  "finds the loss in its first check": loses,
  closes: (old) => old.close(),
  "is disposed by its app": (old) => void old.presence.leave(),
}

/**
 * An old leader nobody heard confirm its storage, and a page queued behind it that hears nothing,
 * as a frozen page does. Then a clear.
 */
async function queuedBehind(clear: (origin: PresenceWorld) => void) {
  const origin = world()
  const old = origin.open("old")
  old.beforeCheck = new Promise(() => {})
  await leads(old)
  origin.channels.hold(old)
  const page = origin.open("page")
  await queues(page)
  expect(old.said(PresenceMessageKind.Intact)).toBe(0)
  origin.channels.hold(page)
  clear(origin)
  return { origin, old, page }
}

for (const [how, go] of Object.entries(GOES)) {
  test(`a queued start never leads beside a new page once the old leader ${how}`, async () => {
    const { origin, old, page } = await queuedBehind(CLEARS["that split the locks"])
    const next = origin.open("next")
    await leads(next)
    go(old)
    await outdated(page)
    expect(page.states.map(({ role }) => role)).not.toContain(PresenceRole.Leader)
    expect(page.lockManager.entries(page.kernel)).toBe(0)
    expect(leaders(origin)).toEqual([next])
  })

  test(`a queued start ends before a new page opens once the old leader ${how}`, async () => {
    const { origin, old, page } = await queuedBehind(CLEARS["that split the locks"])
    go(old)
    await outdated(page)
    const next = origin.open("next")
    await leads(next)
    expect(starts(next)).toBe(1)
    expect(page.states.map(({ role }) => role)).not.toContain(PresenceRole.Leader)
    expect(origin.wiped()).toEqual([])
  })

  test(`a queued start leads alone where a clear kept the locks once the old leader ${how}`, async () => {
    const { origin, old, page } = await queuedBehind(CLEARS["that kept the locks"])
    go(old)
    await leads(page)
    origin.channels.release(page)
    const next = origin.open("next")
    await follows(next, page)
    expect(leaders(origin)).toEqual([page])
  })
}

/**
 * An old page that got the workspace lock and leads, but has not opened a file yet, and then a
 * clear that split the locks. `open` lets it go on.
 */
async function clearedBeforeFiles() {
  const origin = world()
  const old = origin.open("old", { park: StorageParkPolicy.Hidden })
  await leads(old)
  const page = origin.open("page")
  await follows(page, old)
  const files = Promise.withResolvers<void>()
  page.beforeFiles = files.promise
  old.close()
  await until(() => page.role === PresenceRole.Leader, "the page leads")
  origin.clearSiteData()
  return { origin, page, open: files.resolve }
}

test("a clear before an old leader opens its files ends it beside the new leader", async () => {
  const { origin, page, open } = await clearedBeforeFiles()
  const next = origin.open("next")
  await until(
    () => next.role !== PresenceRole.Joining || starts(next) > 0 || next.probes > 0,
    "the new page asks",
  )
  open()
  await outdated(page)
  await leads(next)
  expect(leaders(origin)).toEqual([next])
  expect(origin.wiped()).toEqual([])
  expect(page.runtimes.every((runtime) => runtime.disposed)).toBe(true)
})

test("a clear before an old leader opens its files leaves the storage to a later page", async () => {
  const { origin, page, open } = await clearedBeforeFiles()
  open()
  await outdated(page)
  const next = origin.open("next")
  await leads(next)
  expect(starts(next)).toBe(1)
  expect(leaders(origin)).toEqual([next])
})

test("every old start in the queue ends, one after the other", async () => {
  const origin = world()
  const old = origin.open("old")
  await leads(old)
  origin.channels.hold(old)
  const queue = ["b", "c", "d"].map((name) => origin.open(name))
  for (const page of queue) {
    await queues(page)
    origin.channels.hold(page)
  }
  origin.clearSiteData()
  const next = origin.open("next")
  await leads(next)
  old.close()
  for (const page of queue) await outdated(page)
  expect(leaders(origin)).toEqual([next])
})

test("old followers end with their leader and start nothing, their views with them", async () => {
  const origin = world()
  const old = origin.open("old")
  await leads(old)
  const terminal = new FakeTerminal()
  const shared = shareTerminal(terminal, { title: "console" })
  collect(shared.local.output)
  old.presence.lease!.serve(() => ({ terminals: [{ terminal: shared, writable: true }] }))
  const followers = ["b", "c"].map((name) => origin.open(name))
  for (const page of followers) {
    await followsIntact(page, old)
    await until(() => page.presence.view?.terminals.length === 1, `${page.name} views the terminal`)
  }
  origin.clearSiteData()
  const next = origin.open("next")
  for (const page of followers) {
    await outdated(page)
    expect(starts(page)).toBe(0)
    expect(page.presence.view).toBeUndefined()
    expect(page.lockManager.entries(page.name)).toBe(0)
  }
  await leads(next)
  terminal.close()
  expect(origin.wiped()).toEqual([])
})

test("an old follower granted its leader's lock before it hears the loss still ends", async () => {
  const origin = world()
  const old = origin.open("old")
  await leads(old)
  const follower = origin.open("follower")
  await followsIntact(follower, old)
  origin.clearSiteData()
  origin.channels.hold(follower)
  const next = origin.open("next")
  await until(() => follower.role === PresenceRole.Joining, "follower joins again")
  origin.channels.release(follower)
  await outdated(follower)
  expect(starts(follower)).toBe(0)
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a page still ends with a leader it followed before it followed another", async () => {
  const origin = world()
  const first = origin.open("first", { park: StorageParkPolicy.Hidden })
  await leads(first)
  const follower = origin.open("follower")
  await followsIntact(follower, first)
  follower.page.emit(PageSignal.Hidden)
  await park(first)
  const second = origin.open("second", { park: StorageParkPolicy.Hidden })
  await leads(second)
  await followsIntact(follower, second)
  await park(second)
  await until(() => follower.role === PresenceRole.Joining, "follower joins again")
  origin.clearSiteData()
  first.page.emit(PageSignal.Visible)
  await outdated(follower)
  expect(starts(follower)).toBe(0)
})

test("a page that is closing its runtime still ends with a leader it followed", async () => {
  const origin = world()
  const first = origin.open("first", { park: StorageParkPolicy.Hidden })
  await leads(first)
  const second = origin.open("second")
  await followsIntact(second, first)
  await park(first)
  await leads(second)
  const disposing = Promise.withResolvers<void>()
  second.slowDispose = disposing.promise
  const leaving = second.presence.leave()
  expect(second.role).toBe(PresenceRole.Ended)
  origin.clearSiteData()
  first.page.emit(PageSignal.Visible)
  await until(() => second.lifecycle.outdated, "second learns that it is outdated")
  disposing.resolve()
  await leaving
})

for (const { does, leave } of [
  { does: "closed", leave: (page: TestPage) => page.close() },
  { does: "parked", leave: park },
])
  test(`a parked page shown to what a leader that has ${does} said meanwhile is not outdated`, async () => {
    const origin = world()
    const { parked, reattach } = await parkedPage(origin)
    origin.channels.hold(parked)
    const leader = origin.open("leader", { park: StorageParkPolicy.Hidden })
    await leads(leader)
    await leave(leader)
    expect(leader.said(PresenceMessageKind.Here)).toBeGreaterThan(1)
    parked.page.emit(PageSignal.Visible)
    await hearsAll(origin, parked)
    expect(parked.lifecycle.outdated).toBe(false)
    reattach.resolve()
    await leads(parked)
    expect(starts(parked)).toBe(1)
  })

test("a parked page that once hears a leader its locks do not show is not outdated", async () => {
  const origin = world()
  const { parked, reattach } = await parkedPage(origin)
  const leader = origin.open("leader")
  await leads(leader)
  // WebKit suspends the leader after it answered: its page locks go, its kernel keeps storage.
  await doubts(origin, parked, leader, () => leader.suspend())
  leader.resume()
  reattach.resolve()
  await followsIntact(parked, leader)
  expect(parked.lifecycle.outdated).toBe(false)
})

test("a parked page that hears two leaders once each is not outdated", async () => {
  const origin = world()
  const { parked, reattach } = await parkedPage(origin)
  const first = origin.open("first")
  await leads(first)
  await doubts(origin, parked, first, () => first.close())
  const asked = parked.probes
  const second = origin.open("second")
  origin.channels.hold(second)
  await leads(second)
  await until(() => parked.probes > asked, "parked asks the second leader")
  await hearsAll(origin, parked)
  origin.channels.hold(parked)
  const answers = second.said(PresenceMessageKind.Here)
  origin.channels.release(second)
  const all = answers + parked.probes - asked
  await until(() => second.said(PresenceMessageKind.Here) >= all, "second answers every question")
  second.close()
  await hearsAll(origin, parked)
  expect(parked.lifecycle.outdated).toBe(false)
  reattach.resolve()
  await leads(parked)
})

test("a parked page starts over when a leader announces itself while it looks for a lock", async () => {
  const origin = world()
  const lookups = gatedLookups()
  const { parked, reattach } = await parkedPage(origin, lookups.gate)
  const first = origin.open("first")
  await leads(first)
  await delivered()
  origin.channels.hold(parked)
  const answers = first.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => first.said(PresenceMessageKind.Here) > answers, "first answers")
  first.close()
  const looked = lookups.hold()
  origin.channels.release(parked)
  await looked
  // It found the lock free, and hears of the second leader before it can act on that.
  const asked = parked.probes
  const second = origin.open("second")
  await leads(second)
  await until(() => parked.probes > asked, "parked asks the second leader")
  await hearsAll(origin, parked)
  origin.channels.hold(parked)
  lookups.release()
  await hearsAll(origin, second)
  second.close()
  await hearsAll(origin, parked)
  expect(parked.lifecycle.outdated).toBe(false)
  reattach.resolve()
  await leads(parked)
})

test("a parked page shown twice to a leader that parks each time is not outdated", async () => {
  const origin = world()
  const { parked, reattach } = await parkedPage(origin)
  const leader = origin.open("leader", { park: StorageParkPolicy.Hidden })
  await leads(leader)
  await doubts(origin, parked, leader, () => park(leader))
  parked.page.emit(PageSignal.Hidden)
  leader.page.emit(PageSignal.Visible)
  await leads(leader)
  await doubts(origin, parked, leader, () => park(leader))
  expect(parked.lifecycle.outdated).toBe(false)
  reattach.resolve()
  await leads(parked)
})

test("a parked page that leaves while it looks for a leader's lock asks nothing more", async () => {
  const origin = world()
  const lookups = gatedLookups()
  const { parked, reattach } = await parkedPage(origin, lookups.gate)
  const leader = origin.open("leader", { park: StorageParkPolicy.Hidden })
  await leads(leader)
  await delivered()
  origin.channels.hold(parked)
  const answers = leader.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, "leader answers")
  await park(leader)
  const looked = lookups.hold()
  origin.channels.release(parked)
  await looked
  const asked = parked.probes
  reattach.resolve()
  await parked.presence.leave()
  lookups.release()
  await hearsAll(origin, parked)
  expect(parked.probes).toBe(asked)
  expect(parked.lifecycle.outdated).toBe(false)
})

test("the follower of a frozen old leader follows the new one, and ends once the old one thaws", async () => {
  const origin = world()
  const old = origin.open("old")
  await leads(old)
  const follower = origin.open("follower")
  await followsIntact(follower, old)
  origin.clearSiteData()
  old.freeze()
  const next = origin.open("next")
  await leads(next)
  // The old leader still holds the lock this page sees, which cannot tell whose it is.
  await followsIntact(follower, next)
  old.thaw()
  await until(() => follower.role === PresenceRole.Ended, "the follower ends")
  expect(follower.presence.state.error?.message).toContain("Reload the page")
  expect(follower.live).toBeUndefined()
})

test("a parked page shown while another page's runtime ends is not outdated", async () => {
  const origin = world()
  const { parked, reattach } = await parkedPage(origin)
  const leader = origin.open("leader")
  await leads(leader)
  await delivered()
  // Its Workers are never proven stopped, so it goes on answering without its lock.
  const failing = Promise.withResolvers<void>()
  failing.promise.catch(() => {})
  leader.slowDispose = failing.promise
  failing.reject(new Error("the I/O Worker did not stop"))
  await leader.presence.leave()
  const answers = leader.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, "leader answers")
  await hearsAll(origin, parked)
  expect(parked.probes).toBe(2)
  expect(parked.lifecycle.outdated).toBe(false)
  leader.close()
  reattach.resolve()
  await leads(parked)
})

test("a leader parked before the clear comes back to a new leader, and ends", async () => {
  const origin = world()
  const old = origin.open("old", { park: StorageParkPolicy.Hidden })
  await leads(old)
  old.page.emit(PageSignal.Hidden)
  await until(() => old.role === PresenceRole.Parked, "old parks")
  origin.clearSiteData()
  const next = origin.open("next")
  await leads(next)
  old.page.emit(PageSignal.Visible)
  await outdated(old)
  expect(next.live?.holdsStorage).toBe(true)
  expect(next.lifecycle.outdated).toBe(false)
  expect(origin.wiped()).toEqual([])
})

test("a leader parked before the clear asks again once a new leader announces itself", async () => {
  const origin = world()
  // Its volume has not answered yet that the files are other ones.
  const { parked: old } = await parkedPage(origin)
  origin.clearSiteData()
  const leading = Promise.withResolvers<void>()
  const next = origin.open("next", {
    locks: (locks) => ({
      query: () => locks.query(),
      request: (async (name: string, options: LockOptions, run: LockGrantedCallback<unknown>) => {
        if (options.mode === "exclusive") await leading.promise
        return locks.request(name, options, run)
      }) as LockManager["request"],
    }),
  })
  await until(() => origin.storageHolder() !== undefined, "next holds storage")
  // Nobody answers yet: the new leader does not hold its liveness lock.
  old.page.emit(PageSignal.Visible)
  await hearsAll(origin, old)
  expect(old.role).toBe(PresenceRole.Parked)
  leading.resolve()
  await outdated(old)
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a parked page shown to a leader of another version asks it once", async () => {
  const origin = world()
  const { parked, reattach } = await parkedPage(origin)
  const leader = origin.open("leader", { revision: PRESENCE_REVISION + 1 })
  await leads(leader)
  const asked = parked.probes
  const answers = leader.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, "leader answers")
  await hearsAll(origin, parked)
  expect(parked.probes).toBe(asked + 1)
  reattach.resolve()
  await follows(parked, leader)
  expect(parked.presence.state.wait).toBe(PresenceWait.OtherVersion)
})

test("a leader parked before the clear comes back to nothing, and ends", async () => {
  const origin = world()
  const old = origin.open("old", { park: StorageParkPolicy.Hidden })
  await leads(old)
  old.page.emit(PageSignal.Hidden)
  await until(() => old.role === PresenceRole.Parked, "old parks")
  origin.clearSiteData()
  old.page.emit(PageSignal.Visible)
  await outdated(old)
  expect(starts(old)).toBe(1)
})

test("a page creating the workspace hears an old page that answers late, and waits", async () => {
  const { origin, old } = await clearedLeader()
  origin.channels.hold(old)
  const booting = Promise.withResolvers<void>()
  const next = origin.open("next", { visible: false })
  next.beforeStorage = booting.promise
  next.page.emit(PageSignal.Visible)
  await until(() => starts(next) === 1, "next starts")
  origin.channels.release(old)
  await until(() => waitedForOldPage(next), "next hears the old page")
  expect(next.startSignals[0]!.aborted).toBe(true)
  booting.resolve()
  await outdated(old)
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a page that starts after a leader closed ignores what that leader said before", async () => {
  const origin = world()
  const leader = origin.open("leader")
  await leads(leader)
  const next = origin.open("next", { visible: false })
  const booting = Promise.withResolvers<void>()
  next.beforeStorage = booting.promise
  origin.channels.hold(next)
  const answers = leader.said(PresenceMessageKind.Here)
  next.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, "leader answers")
  leader.close()
  await until(() => starts(next) === 1, "next starts")
  await hearsAll(origin, next)
  expect(next.startSignals[0]!.aborted).toBe(false)
  booting.resolve()
  await leads(next)
  expect(waitedForOldPage(next)).toBe(false)
})

test("a frozen old leader is given up, and costs the new one its files once it thaws", async () => {
  const { origin, old } = await clearedLeader()
  old.freeze()
  const next = origin.open("next")
  await leads(next)
  expect(origin.wiped()).toEqual([])
  old.thaw()
  await outdated(old)
  await until(() => origin.wiped().length === 1, "the new files are gone")
})

test("a leader of another version from before the clear is waited for, not followed", async () => {
  const origin = world()
  const old = origin.open("old", { revision: PRESENCE_REVISION + 1 })
  await leads(old)
  origin.clearSiteData()
  const next = origin.open("next")
  await until(() => old.role === PresenceRole.Ended, "old ends")
  await leads(next)
  expect(waitedForOldPage(next)).toBe(true)
  expect(next.states.map((state) => state.role)).not.toContain(PresenceRole.Follower)
  expect(origin.wiped()).toEqual([])
})

test("an outdated document joins nothing again", async () => {
  const { origin, old } = await clearedLeader()
  const next = origin.open("next")
  await outdated(old)
  await leads(next)
  const again = new PagePresence(
    WORKSPACE,
    { start: () => Promise.reject(new Error("started")) },
    old.host,
  )
  expect(again.state.role).toBe(PresenceRole.Ended)
  expect(again.state.error?.message).toContain("Reload the page")
})

test("a superseded page whose runtime cannot start again asks for a reload", async () => {
  const { old } = await clearedLeader()
  old.live!.lose({ reason: OwnerLossReason.Superseded, message: "another page wrote the volume" })
  await until(() => old.role === PresenceRole.Ended, "old ends")
  expect(old.presence.state.error?.message).toContain("Reload the page")
  expect(old.live).toBeUndefined()
})

test("two pages on a first visit elect one leader without waiting for an old page", async () => {
  const origin = world({ led: false })
  const pages = ["b", "c"].map((name) => origin.open(name))
  await until(() => pages.some((page) => page.live?.holdsStorage), "one leads")
  const leader = pages.find((page) => page.live?.holdsStorage)!
  await leads(leader)
  for (const page of pages) if (page !== leader) await followsIntact(page, leader)
  expect(pages.some(waitedForOldPage)).toBe(false)
  expect(origin.led).toBe(true)
})

test("a page starts without listening where one led since the last clear", async () => {
  const origin = world()
  const page = origin.open("page", { quietWindowMs: 600_000 })
  await leads(page)
  expect(page.probes).toBe(1)
})
