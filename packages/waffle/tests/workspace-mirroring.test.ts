import { afterEach, expect, test } from "bun:test"
import { StorageParkPolicy, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import { PresenceMessageKind, presenceChannelName } from "../vfs/ownership/presence-protocol.js"
import { PresenceRole } from "../vfs/ownership/presence.js"
import { shareTerminal } from "../vfs/ownership/terminal-share.js"
import { TERMINAL_RESET, ViewMessageKind, viewerLockName } from "../vfs/ownership/view-protocol.js"
import { ViewRevokeReason } from "../vfs/ownership/view-revoke.js"
import type { RemoteTerminal, RuntimeView } from "../vfs/public/types.js"
import { OwnerLossReason } from "../vfs/runtime-error.js"
import { FakeTerminal } from "./fixtures/fake-terminal.js"
import {
  follows,
  leads,
  type PageLocks,
  PresenceWorld,
  soleLeader,
  until,
  WORKSPACE,
  type TestPage,
} from "./fixtures/presence-pages.js"

const enc = new TextEncoder()
const dec = new TextDecoder()
const worlds: PresenceWorld[] = []
const terminals: FakeTerminal[] = []

afterEach(async () => {
  for (const terminal of terminals.splice(0)) terminal.close()
  for (const world of worlds.splice(0)) {
    await Promise.all(world.pages.map((page) => page.presence.leave()))
    world.closeAll()
  }
})

function world(): PresenceWorld {
  const created = new PresenceWorld()
  worlds.push(created)
  return created
}

/** A terminal the leader's UI reads at once, shared with followers. */
function leaderTerminal() {
  const terminal = new FakeTerminal()
  terminals.push(terminal)
  const shared = shareTerminal(terminal, { title: "console" })
  const local = shared.local.output.getReader()
  void (async () => {
    while (!(await local.read()).done);
  })()
  return { terminal, shared }
}

/** `page` leads and serves its followers one writable terminal. */
async function serving(page: TestPage) {
  await leads(page)
  const { terminal, shared } = leaderTerminal()
  page.presence.lease!.serve(() => ({ terminals: [{ terminal: shared, writable: true }] }))
  return { terminal, shared }
}

/** The view a follower page keeps of its leader. */
function viewOf(page: TestPage): RuntimeView {
  const view = page.presence.view
  if (!view) throw new Error(`${page.name} has no view`)
  return view
}

async function attached(page: TestPage): Promise<RemoteTerminal> {
  await until(
    () => (page.presence.view?.terminals.length ?? 0) === 1,
    `${page.name}'s view attaches`,
  )
  return viewOf(page).terminals[0]!
}

/** Read `terminal` until its text includes `text`, and answer everything read. */
async function readUntil(terminal: RemoteTerminal, text: string): Promise<string> {
  const reader = terminal.output.getReader()
  let seen = ""
  try {
    while (!seen.includes(text)) {
      const next = await reader.read()
      if (next.done) throw new Error(`Output ended before ${JSON.stringify(text)}: ${seen}`)
      seen += dec.decode(next.value)
    }
    return seen
  } finally {
    reader.releaseLock()
  }
}

/** The id of the view `page` said `ready` for last. */
function viewerIdOf(origin: PresenceWorld, page: TestPage): string {
  const ready = origin.channels.traffic.findLast(
    ({ page: from, message }) =>
      from === page.name && (message as { kind?: string }).kind === PresenceMessageKind.Ready,
  )
  return (ready!.message as { viewerId: string }).viewerId
}

function revocations(page: TestPage, reason: ViewRevokeReason): number {
  return page.world.channels.traffic.filter(
    ({ page: from, message }) =>
      from === page.name &&
      (message as { kind?: string }).kind === ViewMessageKind.Revoked &&
      (message as { reason?: string }).reason === reason,
  ).length
}

test("a follower sees the leader's terminal live and types into it, after it said ready", async () => {
  const origin = world()
  const leader = origin.open("a")
  const { terminal } = await serving(leader)
  terminal.emit("welcome\n")
  const follower = origin.open("b")
  await follows(follower, leader)
  const remote = await attached(follower)
  expect([remote.title, remote.readOnly]).toEqual(["console", false])

  const first = await readUntil(remote, "welcome\n")
  expect(first.startsWith(dec.decode(TERMINAL_RESET))).toBe(true)
  terminal.emit("$ ")
  await readUntil(remote, "$ ")
  remote.write(enc.encode("pwd\n"))
  await until(() => terminal.typed === "pwd\n", "the leader's terminal gets the follower's input")

  // The leader said nothing on the view's channel before the follower's `ready`.
  const { traffic } = origin.channels
  const ready = traffic.findIndex(
    ({ page, channel, message }) =>
      page === "b" &&
      channel === presenceChannelName(WORKSPACE) &&
      (message as { kind?: string }).kind === PresenceMessageKind.Ready,
  )
  const viewChannel = traffic.find(
    ({ page, channel }) => page === "a" && channel.startsWith("waffle-view:"),
  )
  expect(ready).toBeGreaterThanOrEqual(0)
  const served = traffic.findIndex(
    ({ page, channel }) => page === "a" && channel === viewChannel?.channel,
  )
  expect(served).toBeGreaterThan(ready)
  expect((traffic[served]!.message as { kind: string }).kind).toBe(ViewMessageKind.Init)
})

test("a follower that attaches before the leader serves waits, and hears the leader's state", async () => {
  const origin = world()
  const leader = origin.open("a")
  await leads(leader)
  const follower = origin.open("b")
  await follows(follower, leader)
  const view = viewOf(follower)
  const states: unknown[] = []
  view.onStateChange = (state) => states.push(state)
  leader.presence.lease!.publish({ windows: 1 })

  const { shared } = leaderTerminal()
  leader.presence.lease!.serve(() => ({ terminals: [{ terminal: shared, writable: false }] }))
  const remote = await attached(follower)
  expect(remote.readOnly).toBe(true)
  expect(view.state).toEqual({ windows: 1 })
  leader.presence.lease!.publish({ windows: 2 })
  await until(() => states.length === 2, "the follower hears the second state")
  expect(states).toEqual([{ windows: 1 }, { windows: 2 }])
})

test("parking the leader revokes its followers' views", async () => {
  const origin = world()
  const leader = origin.open("a", { park: StorageParkPolicy.Hidden })
  const { terminal } = await serving(leader)
  const follower = origin.open("b")
  await follows(follower, leader)
  const remote = await attached(follower)
  terminal.open(1)
  remote.write(enc.encode("AB"))
  await until(() => terminal.waitingWriters === 1, "the follower blocks after A")
  const lists: number[] = []
  viewOf(follower).onTerminalsChange = (list) => lists.push(list.length)

  leader.page.emit(PageSignal.Hidden)
  await until(
    () => revocations(leader, ViewRevokeReason.Parked) === 1,
    "the leader revokes for park",
  )
  await until(() => lists.includes(0), "the follower's view loses the terminal")
  terminal.open()
  // The output it had queued is still read, then the output ends.
  const reader = remote.output.getReader()
  let next = await reader.read()
  while (!next.done) next = await reader.read()
  expect(next.done).toBe(true)
  expect(terminal.typed).toBe("A")
})

test("a leader superseded while it serves revokes its followers' views", async () => {
  const origin = world()
  const leader = origin.open("a")
  const { terminal } = await serving(leader)
  const follower = origin.open("b")
  await follows(follower, leader)
  await attached(follower)

  leader.live!.lose({ reason: OwnerLossReason.Superseded, message: "Another page wrote it" })
  await until(
    () => revocations(leader, ViewRevokeReason.Superseded) === 1,
    "the leader revokes for supersession",
  )
  expect(terminal.input).toEqual([])
})

test("leaving revokes the leader's views, and a closed follower page is let go", async () => {
  const origin = world()
  const leader = origin.open("a")
  const { terminal } = await serving(leader)
  const gone = origin.open("b")
  await follows(gone, leader)
  await attached(gone)
  const kept = origin.open("c")
  await follows(kept, leader)
  await attached(kept)

  const goneId = viewerIdOf(origin, gone)
  const keptId = viewerIdOf(origin, kept)
  const lock = viewerLockName(WORKSPACE, goneId)
  gone.close()
  await until(
    () => !origin.locks.holder(lock) && origin.locks.queued(lock).length === 0,
    "the leader hears the follower went",
  )
  const sent = origin.channels.traffic.length
  terminal.emit("after b left\n")
  const sentTo = (viewerId: string) =>
    origin.channels.traffic.slice(sent).filter(({ channel }) => channel.endsWith(`:${viewerId}`))
  await until(
    () => sentTo(keptId).length > 0,
    "the leader sends the new output to the kept follower",
  )
  expect(sentTo(goneId)).toEqual([])

  await leader.presence.leave()
  expect(revocations(leader, ViewRevokeReason.Shutdown)).toBe(1)
})

test("a hidden follower detaches, and attaches again with a reset when shown", async () => {
  const origin = world()
  const leader = origin.open("a")
  const { terminal } = await serving(leader)
  terminal.emit("one\n")
  const follower = origin.open("b")
  await follows(follower, leader)
  await readUntil(await attached(follower), "one\n")

  follower.page.emit(PageSignal.Hidden)
  await until(() => viewOf(follower).terminals.length === 0, "the hidden follower detaches")
  terminal.emit("two\n")
  follower.page.emit(PageSignal.Visible)
  const again = await readUntil(await attached(follower), "two\n")
  expect(again).toBe(`${dec.decode(TERMINAL_RESET)}one\ntwo\n`)
})

test("a follower views whichever page leads after the leader closes", async () => {
  const origin = world()
  const first = origin.open("a")
  await serving(first)
  const followers = [origin.open("b"), origin.open("c")]
  for (const page of followers) await follows(page, first)
  for (const page of followers) await attached(page)

  first.close()
  await until(() => soleLeader(followers) !== undefined, "one follower takes over")
  const next = soleLeader(followers)!
  const { terminal } = await serving(next)
  const other = followers.find((page) => page !== next)!
  await follows(other, next)
  expect(other.role).toBe(PresenceRole.Follower)
  const remote = await attached(other)
  terminal.emit("from the new leader\n")
  await readUntil(remote, "from the new leader\n")
})

test("a follower of another revision gets no view", async () => {
  const origin = world()
  const leader = origin.open("a")
  await serving(leader)
  const follower = origin.open("b", { revision: 99 })
  await follows(follower, leader)
  expect(follower.presence.view).toBeUndefined()
})

test("a page hears it follows with its view already in place", async () => {
  const origin = world()
  const leader = origin.open("a")
  await serving(leader)
  const follower = origin.open("b")
  const seen: boolean[] = []
  follower.presence.onChange = (state) => {
    if (state.role === PresenceRole.Follower) seen.push(follower.presence.view !== undefined)
  }
  await follows(follower, leader)
  expect(seen).toEqual([true])
})

/** Locks for a page whose viewer locks the test can make the browser drop while held. */
function droppableViewerLocks() {
  const drops: (() => void)[] = []
  const wrap = (locks: PageLocks): PageLocks => ({
    query: () => locks.query(),
    request: ((
      name: string,
      options: LockOptions,
      callback: (lock: Lock | null) => Promise<unknown>,
    ) => {
      if (!name.startsWith("waffle-viewer-")) return locks.request(name, options, callback)
      return locks.request(name, options, (lock) => {
        const dropped = Promise.withResolvers<never>()
        drops.push(() => dropped.reject(new DOMException("The lock was dropped", "AbortError")))
        return Promise.race([callback(lock), dropped.promise])
      })
    }) as LockManager["request"],
  })
  const drop = () => {
    for (const dropHeld of drops.splice(0)) dropHeld()
  }
  return { wrap, drop }
}

test("a follower whose viewer lock the browser dropped attaches again", async () => {
  const origin = world()
  const leader = origin.open("a")
  const { terminal } = await serving(leader)
  const locks = droppableViewerLocks()
  const follower = origin.open("b", { locks: locks.wrap })
  await follows(follower, leader)
  const first = await attached(follower)

  locks.drop()
  await until(() => {
    const now = viewOf(follower).terminals[0]
    return now !== undefined && now !== first
  }, "the follower attaches a new view")
  terminal.emit("after the drop\n")
  await readUntil(viewOf(follower).terminals[0]!, "after the drop\n")
}, 20_000)
