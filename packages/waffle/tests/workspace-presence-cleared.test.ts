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
  leads,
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

function world(options?: { readonly stored?: boolean }): PresenceWorld {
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
    await follows(page, old)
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
  await follows(follower, old)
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

test("a parked page that once hears a leader its locks do not show is not outdated", async () => {
  const origin = world()
  const parked = origin.open("parked", { park: StorageParkPolicy.Hidden })
  await leads(parked)
  parked.page.emit(PageSignal.Hidden)
  await until(() => parked.role === PresenceRole.Parked, "parked parks")
  const leader = origin.open("leader")
  await leads(leader)
  const reattaching = Promise.withResolvers<void>()
  parked.beforeReattach = reattaching.promise
  origin.channels.hold(parked)
  const answers = leader.said(PresenceMessageKind.Here)
  parked.page.emit(PageSignal.Visible)
  await until(() => leader.said(PresenceMessageKind.Here) > answers, "leader answers")
  // WebKit suspends the leader after it answered: its page locks go, its kernel keeps storage.
  leader.suspend()
  const asked = parked.probes
  origin.channels.release(parked)
  await until(() => parked.probes > asked, "parked asks again")
  leader.resume()
  reattaching.resolve()
  await follows(parked, leader)
  expect(parked.lifecycle.outdated).toBe(false)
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
  const origin = world({ stored: false })
  const pages = ["b", "c"].map((name) => origin.open(name))
  await until(() => pages.some((page) => page.live?.holdsStorage), "one leads")
  const leader = pages.find((page) => page.live?.holdsStorage)!
  await leads(leader)
  for (const page of pages) if (page !== leader) await follows(page, leader)
  expect(pages.some(waitedForOldPage)).toBe(false)
  expect(origin.stored).toBe(true)
})

test("a page whose workspace exists starts without listening for old pages", async () => {
  const origin = world()
  const page = origin.open("page", { quietWindowMs: 600_000 })
  await leads(page)
  expect(page.probes).toBe(1)
})

test("a workspace removed on purpose is created again after the quiet window", async () => {
  const origin = world()
  const first = origin.open("first")
  await leads(first)
  await first.presence.leave()
  origin.stored = false
  const again = origin.open("again")
  await leads(again)
  expect(waitedForOldPage(again)).toBe(false)
  expect(origin.stored).toBe(true)
})
