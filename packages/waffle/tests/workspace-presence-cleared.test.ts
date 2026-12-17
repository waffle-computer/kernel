/**
 * The site's data is cleared while pages are open. In Chromium pages opened later get other locks
 * than the old ones, though all still hear each other, and closing a handle from before the clear
 * deletes what was written since. So the old leader steps down before a new page leads, and no
 * page from before the clear leads or follows again.
 */
import { afterEach, expect, test } from "bun:test"
import { OwnerLossReason, VfsErrorCode } from "../vfs/runtime-error.js"
import { PageSignal, StorageParkPolicy } from "../vfs/ownership/page-lifecycle.js"
import { PagePresence, PresenceRole, PresenceWait } from "../vfs/ownership/presence.js"
import {
  LeaderPhase,
  PRESENCE_REVISION,
  PresenceMessageKind,
  presenceChannelName,
  StorageVerdict,
} from "../vfs/ownership/presence-protocol.js"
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
/** Longer than a live leader's answer takes, as booting a kernel Worker is. */
const KERNEL_BOOT_MS = 200
/** Longer than a page gives a leader its locks do not show to answer. */
const PAST_SILENCE_MS = 400
/** Long enough for a message, its answer and whatever a wrong one would start to land. */
const SETTLE_MS = 60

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

/** A visible page whose runtime takes a moment to reach storage. */
function openBooting(origin: PresenceWorld, name: string, options: PageOptions = {}): TestPage {
  const page = origin.open(name, { ...options, visible: false })
  page.beforeStorage = new Promise((resolve) => setTimeout(resolve, KERNEL_BOOT_MS))
  page.page.emit(PageSignal.Visible)
  return page
}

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
}

/** Say `here` in the name of `old`, which is past saying more. */
function lastWords(origin: PresenceWorld, old: TestPage): void {
  const channel = origin.channels.open(
    { name: "echo", suspended: false, closed: false },
    presenceChannelName(WORKSPACE),
    () => {},
  )
  const rev = PRESENCE_REVISION
  channel.post({
    kind: PresenceMessageKind.Here,
    rev,
    leaderId: old.name,
    phase: LeaderPhase.Ready,
  })
  channel.close()
}

const asked = (page: TestPage): number =>
  page.world.channels.posted.filter(
    ({ page: from, message }) => from === page.name && message.kind === PresenceMessageKind.Unseen,
  ).length

const said = (page: TestPage, verdict: StorageVerdict): boolean =>
  page.world.channels.posted.some(
    ({ page: from, message }) =>
      from === page.name &&
      message.kind === PresenceMessageKind.Storage &&
      message.verdict === verdict,
  )

test("the old leader steps down, and the new page leads once its handles are closed", async () => {
  const { origin, old } = await clearedLeader()
  const next = openBooting(origin, "next")
  await leads(next)
  await outdated(old)
  expect(starts(old)).toBe(1)
  expect(old.live).toBeUndefined()
  old.close()
  expect(origin.wiped()).toEqual([])
  expect(next.states.filter((state) => state.role === PresenceRole.Follower)).toHaveLength(1)
})

test("a new page waits for as long as the old leader takes to end", async () => {
  const { origin, old } = await clearedLeader()
  const disposing = Promise.withResolvers<void>()
  old.slowDispose = disposing.promise
  const next = openBooting(origin, "next")
  await outdated(old)
  await Bun.sleep(PAST_SILENCE_MS)
  const started = starts(next)
  const late = openBooting(origin, "late")
  await follows(late, old)
  expect(next.role).toBe(PresenceRole.Follower)
  expect(next.states.map((state) => state.role)).not.toContain(PresenceRole.Leader)
  disposing.resolve()
  await until(
    () => [next, late].some((page) => page.live?.holdsStorage),
    "one of the new pages leads",
  )
  expect(starts(next) + starts(late)).toBeGreaterThan(started)
  expect(origin.wiped()).toEqual([])
})

test("several new pages at once elect one leader, and the old one is gone", async () => {
  const { origin, old } = await clearedLeader()
  const pages = ["b", "c", "d"].map((name) => openBooting(origin, name))
  await outdated(old)
  await until(
    () =>
      pages.filter((page) => page.role === PresenceRole.Leader).length === 1 &&
      pages.filter((page) => page.role === PresenceRole.Follower).length === 2,
    "one leads and two follow",
  )
  const leader = pages.find((page) => page.role === PresenceRole.Leader)!
  for (const page of pages) if (page !== leader) await follows(page, leader)
  old.close()
  expect(origin.wiped()).toEqual([])
})

test("a leader whose storage is its own ignores a page that says it cannot see its lock", async () => {
  const origin = world()
  const a = origin.open("a")
  await leads(a)
  const changes = a.states.length
  const stranger = origin.channels.open(
    { name: "stranger", suspended: false, closed: false },
    presenceChannelName(WORKSPACE),
    () => {},
  )
  stranger.post({ kind: PresenceMessageKind.Unseen, rev: PRESENCE_REVISION, leaderId: "a" })
  stranger.post({ kind: PresenceMessageKind.Unseen, rev: PRESENCE_REVISION, leaderId: "other" })
  await until(() => said(a, StorageVerdict.Held), "a answers")
  await Bun.sleep(SETTLE_MS)
  expect(a.states).toHaveLength(changes)
  expect(a.live?.holdsStorage).toBe(true)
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
  const disposing = Promise.withResolvers<void>()
  old.slowDispose = disposing.promise
  const next = openBooting(origin, "next")
  for (const page of followers) {
    await outdated(page)
    expect(starts(page)).toBe(0)
    expect(page.presence.view).toBeUndefined()
    expect(page.lockManager.entries(page.name)).toBe(0)
  }
  disposing.resolve()
  await leads(next)
  terminal.close()
  expect(origin.wiped()).toEqual([])
})

test("an old page that meets a new leader ends, and leaves it alone", async () => {
  const origin = world()
  const old = origin.open("old", { visible: false })
  origin.clearSiteData()
  const next = origin.open("next")
  await leads(next)
  const changes = next.states.length
  await outdated(old)
  expect(starts(old)).toBe(0)
  expect(said(next, StorageVerdict.Held)).toBe(true)
  expect(next.states).toHaveLength(changes)
  expect(next.live?.holdsStorage).toBe(true)
})

test("an outdated document joins nothing again", async () => {
  const { origin, old } = await clearedLeader()
  const next = openBooting(origin, "next")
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

test("a leader parked before the clear comes back to a new leader, and ends", async () => {
  const origin = world()
  const old = origin.open("old", { park: StorageParkPolicy.Hidden })
  await leads(old)
  old.page.emit(PageSignal.Hidden)
  await until(() => old.role === PresenceRole.Parked, "old parks")
  origin.clearSiteData()
  const next = origin.open("next")
  await leads(next)
  // The new leader answers before a kernel Worker started here would boot.
  old.beforeStorage = new Promise((resolve) => setTimeout(resolve, KERNEL_BOOT_MS))
  old.page.emit(PageSignal.Visible)
  await outdated(old)
  expect(next.live?.holdsStorage).toBe(true)
  expect(origin.wiped()).toEqual([])
})

test("a superseded page whose runtime cannot start again asks for a reload", async () => {
  const { old } = await clearedLeader()
  old.live!.lose({ reason: OwnerLossReason.Superseded, message: "another page wrote the volume" })
  await until(() => old.role === PresenceRole.Ended, "old ends")
  expect(old.presence.state.error?.message).toContain("Reload the page")
  expect(old.live).toBeUndefined()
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

test("a page whose leader closes before it answers leads after the silence", async () => {
  const { origin, old } = await clearedLeader()
  old.freeze()
  const next = openBooting(origin, "next")
  lastWords(origin, old)
  await until(() => asked(next) === 1, "next asks")
  old.close()
  expect(next.role).toBe(PresenceRole.Follower)
  await leads(next)
  expect(origin.wiped()).toEqual([])
})

test("a frozen old leader is given up, and costs the new one its files once it thaws", async () => {
  const { origin, old } = await clearedLeader()
  old.freeze()
  const next = openBooting(origin, "next")
  lastWords(origin, old)
  await follows(next, old)
  await leads(next)
  expect(origin.wiped()).toEqual([])
  old.thaw()
  await outdated(old)
  await outdated(next)
})

test("a leader of another version that its locks do not show is followed without a start", async () => {
  const origin = world()
  const old = origin.open("old", { revision: PRESENCE_REVISION + 1 })
  await until(() => old.role === PresenceRole.Leader, "old leads")
  origin.clearSiteData()
  const next = openBooting(origin, "next")
  await follows(next, old)
  await until(() => asked(next) > 2, "next keeps asking")
  expect(next.presence.state.wait).toBe(PresenceWait.OtherVersion)
  expect(next.states.filter((state) => state.role === PresenceRole.Follower)).toHaveLength(1)
  expect(next.live).toBeUndefined()
})
