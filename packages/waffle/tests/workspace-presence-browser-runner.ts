import { resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { closeWithinLimit } from "./browser-close.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js"
import { withEngineContext } from "./fixtures/engine-context.js"
import { PresenceRole, PresenceWait } from "../vfs/ownership/presence.js"
import type {
  MirrorSnapshot,
  PresencePageApi,
  PresenceSnapshot,
} from "./workspace-presence-browser.js"

type EngineName = keyof typeof engines

interface PageHandle {
  readonly __waffleWorkspacePresence: PresencePageApi
}

const PAGE_HTML =
  '<!doctype html><meta charset="utf-8"><script type="module" src="/presence-cases.js"></script>'
/** Hang cap for a role change; the follower's failover includes the storage handoff budget. */
const ROLE_CAP_MS = 45_000

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function waitForModule(page: Page): Promise<Page> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const ready = await page.evaluate(() =>
      Boolean((globalThis as unknown as Partial<PageHandle>).__waffleWorkspacePresence),
    )
    if (ready) return page
    await page.waitForTimeout(10)
  }
  throw new Error("Timed out waiting for workspace-presence-browser module")
}

async function openReadyPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage()
  await navigateTestPage(page, origin)
  return waitForModule(page)
}

function join(page: Page, id: string): Promise<void> {
  return page.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.join(target),
    id,
  )
}

/** Join the workspace of a named persistent root, which needs no catalog row to outlive a clear. */
function joinNamed(page: Page, name: string): Promise<void> {
  return page.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.joinNamed(target),
    name,
  )
}

/** Join with a window for `here` that never ends during a test. */
function joinPatiently(page: Page, id: string): Promise<void> {
  return page.evaluate(
    (target) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.joinPatiently(target),
    id,
  )
}

/** Create a workspace and wait until the page that made it holds none of its locks. */
async function createFreeWorkspace(page: Page, name: string): Promise<string> {
  const id = await createWorkspace(page, name)
  await page.evaluate(
    ([target, cap]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.waitUntilFree(target, cap),
    [id, ROLE_CAP_MS] as const,
  )
  return id
}

function waitForSettled(page: Page, role: PresenceRole): Promise<PresenceSnapshot> {
  return page.evaluate(
    ([target, cap]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.waitForSettled(target, cap),
    [role, ROLE_CAP_MS] as const,
  )
}

/**
 * Wait until `page`'s runtime, which saved a file, has taken its space reserve: the last thing it
 * does to its storage by itself. The site's data cleared after that, it keeps its files open until
 * another page asks it or it closes.
 */
function waitForReserve(page: Page): Promise<void> {
  return page.evaluate(
    (cap) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.waitForReserve(cap),
    ROLE_CAP_MS,
  )
}

function snapshot(page: Page): Promise<PresenceSnapshot> {
  return page.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.snapshot(),
  )
}

function write(page: Page, path: string, text: string): Promise<void> {
  return page.evaluate(
    ([target, content]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.write(target, content),
    [path, text] as const,
  )
}

function read(page: Page, path: string): Promise<string> {
  return page.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.read(target),
    path,
  )
}

function createWorkspace(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (label) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.create(label),
    name,
  )
}

function call<Name extends "emit" | "type">(page: Page, name: Name, text: string): Promise<void> {
  return page.evaluate(
    ([method, value]) => {
      const api = (globalThis as unknown as PageHandle).__waffleWorkspacePresence
      api[method as Name](value)
    },
    [name, text] as const,
  )
}

function mirror(page: Page): Promise<MirrorSnapshot> {
  return page.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.mirror(),
  )
}

function typed(page: Page): Promise<string> {
  return page.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.typed(),
  )
}

function pauseMirror(page: Page, paused: boolean): Promise<void> {
  return page.evaluate((pause) => {
    const api = (globalThis as unknown as PageHandle).__waffleWorkspacePresence
    if (pause) api.pauseMirror()
    else api.resumeMirror()
  }, paused)
}

/** Poll `read` until `done` holds for its value, or fail with `what` after the role cap. */
async function waitFor<T>(
  page: Page,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
): Promise<T> {
  const deadline = performance.now() + ROLE_CAP_MS
  let value = await read()
  while (!done(value)) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting until ${what}: ${JSON.stringify(value)}`)
    await page.waitForTimeout(20)
    value = await read()
  }
  return value
}

/** `follower` follows `leader`'s ready runtime, so it waits on nothing. */
function assertFollows(follower: PresenceSnapshot, leader: PresenceSnapshot, what: string): void {
  assert(
    follower.state.role === PresenceRole.Follower &&
      follower.state.wait === undefined &&
      follower.state.leaderId === leader.state.leaderId,
    `${what}: expected to follow ${leader.state.leaderId}, saw ${JSON.stringify(follower.state)}`,
  )
}

/**
 * A leader and a follower on one workspace: reloading the follower leaves the leader's runtime
 * untouched, and closing the leader lets the follower boot the workspace from disk with every
 * durable write the leader made.
 */
async function verifyFailover(context: BrowserContext, origin: string): Promise<number> {
  const leader = await openReadyPage(context, origin)
  const follower = await openReadyPage(context, origin)
  try {
    const id = await createWorkspace(leader, "presence-failover")
    await join(leader, id)
    const led = await waitForSettled(leader, PresenceRole.Leader)
    assert(led.starts === 1, `Leader started ${led.starts} runtimes`)
    await write(leader, "/before-reload.txt", "first")

    await join(follower, id)
    assertFollows(await waitForSettled(follower, PresenceRole.Follower), led, "follower")

    await navigateTestPage(follower, origin)
    await waitForModule(follower)
    await join(follower, id)
    const rejoined = await waitForSettled(follower, PresenceRole.Follower)
    assertFollows(rejoined, led, "reloaded follower")
    assert(rejoined.starts === 0, `Reloaded follower started ${rejoined.starts} runtimes`)
    const untouched = await snapshot(leader)
    assert(
      untouched.state.role === PresenceRole.Leader &&
        untouched.starts === 1 &&
        untouched.changes === led.changes &&
        !untouched.leaseEnded,
      `Reloading the follower disturbed the leader: ${JSON.stringify(untouched)}`,
    )
    await write(leader, "/after-reload.txt", "second")

    const closedAt = performance.now()
    await closeWithinLimit(leader)
    const took = await waitForSettled(follower, PresenceRole.Leader)
    const failoverMs = Math.round(performance.now() - closedAt)
    assert(took.starts === 1, `Follower started ${took.starts} runtimes to take over`)
    const first = await read(follower, "/before-reload.txt")
    const second = await read(follower, "/after-reload.txt")
    assert(
      first === "first" && second === "second",
      `Follower booted without the leader's writes: ${JSON.stringify([first, second])}`,
    )
    return failoverMs
  } finally {
    await closeWithinLimit(leader)
    await closeWithinLimit(follower)
  }
}

/**
 * A leader and two followers: the followers see the leader's terminal live and type into it, a
 * follower that stops reading recovers with one reset, and when the leader closes, the follower
 * that stays a follower views the new leader's terminal.
 */
async function verifyMirroring(context: BrowserContext, origin: string): Promise<void> {
  const pages = await Promise.all([0, 1, 2].map(() => openReadyPage(context, origin)))
  const [leader, watcher, stalled] = pages as [Page, Page, Page]
  try {
    const id = await createWorkspace(leader, "presence-mirroring")
    await join(leader, id)
    await waitForSettled(leader, PresenceRole.Leader)
    await join(watcher, id)
    await join(stalled, id)
    await waitForSettled(watcher, PresenceRole.Follower)
    await waitForSettled(stalled, PresenceRole.Follower)

    await call(leader, "emit", "hello from the leader\n")
    for (const page of [watcher, stalled])
      await waitFor(
        page,
        () => mirror(page),
        (seen) => seen.text.includes("hello from the leader"),
        "the follower sees the leader's output",
      )
    await waitFor(
      watcher,
      () => mirror(watcher),
      (seen) => seen.resets === 1,
      "the follower attached",
    )
    await call(watcher, "type", "echo typed\n")
    await waitFor(
      leader,
      () => typed(leader),
      (text) => text === "echo typed\n",
      "the leader gets the follower's input",
    )

    await pauseMirror(stalled, true)
    const before = await mirror(stalled)
    for (let line = 0; line < 100; line++)
      await call(leader, "emit", `line ${String(line).padStart(3, "0")} ${".".repeat(90)}\n`)
    await waitFor(
      watcher,
      () => mirror(watcher),
      (seen) => seen.text.includes("line 099"),
      "the reading follower keeps up",
    )
    await pauseMirror(stalled, false)
    const recovered = await waitFor(
      stalled,
      () => mirror(stalled),
      (seen) => seen.resets === before.resets + 1,
      "the stalled follower is reset",
    )
    await call(leader, "emit", "after the stall\n")
    const after = await waitFor(
      stalled,
      () => mirror(stalled),
      (seen) => seen.text.endsWith("after the stall\n"),
      "live output follows the reset",
    )
    assert(
      after.resets === recovered.resets,
      `A stall reset the follower ${after.resets - before.resets} times`,
    )

    await closeWithinLimit(leader)
    const followers = [watcher, stalled]
    let next: Page | undefined
    const deadline = performance.now() + ROLE_CAP_MS
    while (!next && performance.now() < deadline) {
      const states = await Promise.all(followers.map(snapshot))
      next = followers.find((_, index) => states[index]!.state.role === PresenceRole.Leader)
      if (!next) await watcher.waitForTimeout(20)
    }
    assert(next, "No follower took over from the closed leader")
    await waitForSettled(next, PresenceRole.Leader)
    const other = next === watcher ? stalled : watcher
    await waitForSettled(other, PresenceRole.Follower)
    await call(next, "emit", "from the new leader\n")
    await waitFor(
      other,
      () => mirror(other),
      (seen) => seen.text.includes("from the new leader"),
      "the follower views the new leader",
    )
  } finally {
    await Promise.all(pages.map((page) => closeWithinLimit(page)))
  }
}

/**
 * With a window for `here` that never ends, a lone page starts on the browser's word that nobody
 * holds the workspace, and a page opened while it leads starts nothing and follows it. A page that
 * opens the workspace later starts at once, without listening for a page its locks do not show.
 */
async function verifyLonePage(context: BrowserContext, origin: string): Promise<void> {
  const lone = await openReadyPage(context, origin)
  const second = await openReadyPage(context, origin)
  try {
    const id = await createFreeWorkspace(lone, "presence-lone")
    await joinPatiently(lone, id)
    const led = await waitForSettled(lone, PresenceRole.Leader)
    assert(led.starts === 1, `Lone page started ${led.starts} runtimes`)
    await joinPatiently(second, id)
    const followed = await waitForSettled(second, PresenceRole.Follower)
    assertFollows(followed, led, "second page")
    assert(followed.starts === 0, `Second page started ${followed.starts} runtimes`)
    await closeWithinLimit(second)
    await closeWithinLimit(lone)
    const returning = await openReadyPage(context, origin)
    await returning.evaluate(
      (target) =>
        (globalThis as unknown as PageHandle).__waffleWorkspacePresence.joinReturning(target),
      id,
    )
    await waitForSettled(returning, PresenceRole.Leader)
    await closeWithinLimit(returning)
  } finally {
    await closeWithinLimit(lone)
    await closeWithinLimit(second)
  }
}

/** Two pages that join one cold workspace together end with exactly one leader. */
async function verifyColdRace(context: BrowserContext, origin: string): Promise<void> {
  const first = await openReadyPage(context, origin)
  const second = await openReadyPage(context, origin)
  try {
    const id = await createWorkspace(first, "presence-race")
    await Promise.all([join(first, id), join(second, id)])
    let leaders: readonly Page[] = []
    const deadline = performance.now() + ROLE_CAP_MS
    while (leaders.length === 0 && performance.now() < deadline) {
      const states = await Promise.all([snapshot(first), snapshot(second)])
      leaders = [first, second].filter(
        (_, index) => states[index]!.state.role === PresenceRole.Leader,
      )
      if (leaders.length === 0) await first.waitForTimeout(20)
    }
    assert(leaders.length === 1, `Expected one leader, saw ${leaders.length}`)
    const leader = await snapshot(leaders[0]!)
    const other = leaders[0] === first ? second : first
    assertFollows(await waitForSettled(other, PresenceRole.Follower), leader, "cold race")
    const after = await snapshot(leaders[0]!)
    assert(
      after.state.role === PresenceRole.Leader && after.starts === 1,
      `The cold race disturbed its leader: ${JSON.stringify(after)}`,
    )
  } finally {
    await closeWithinLimit(first)
    await closeWithinLimit(second)
  }
}

/** Wait until one of `pages` leads and the others follow it, and answer the leader. */
async function electedLeader(pages: readonly Page[]): Promise<Page> {
  const [first] = pages
  assert(first, "No page to lead")
  const states = await waitFor(
    first,
    () => Promise.all(pages.map(snapshot)),
    (seen) => seen.some(({ state }) => state.role === PresenceRole.Leader),
    "one of the pages leads",
  )
  const leader = pages[states.findIndex(({ state }) => state.role === PresenceRole.Leader)]!
  const led = await waitForSettled(leader, PresenceRole.Leader)
  for (const page of pages)
    if (page !== leader)
      assertFollows(await waitForSettled(page, PresenceRole.Follower), led, "the other new page")
  return leader
}

async function assertOutdated(page: Page, starts: number, what: string): Promise<void> {
  const ended = await waitForSettled(page, PresenceRole.Ended)
  assert(
    ended.error?.includes("Reload the page") && ended.starts === starts,
    `${what} did not end for a reload: ${JSON.stringify(ended)}`,
  )
}

/** Wait until `page` has seen `wait`, which shows it heard a page its locks do not show. */
async function assertWaited(page: Page, wait: PresenceWait, what: string): Promise<void> {
  const seen = await snapshot(page)
  assert(seen.waits.includes(wait), `${what} never waited for ${wait}: ${JSON.stringify(seen)}`)
}

/**
 * The site's data is cleared while a leader and its follower are open. Two pages opened after it
 * cannot see the old leader's locks, but hear it: the old pages end and ask for a reload, the new
 * ones wait until the old leader has closed its files, then one leads, and its files outlive the
 * old pages, whose open handles Chromium would otherwise delete them with.
 */
async function verifyClearedSiteData(context: BrowserContext, origin: string): Promise<void> {
  const name = "presence-cleared"
  const old = [await openReadyPage(context, origin), await openReadyPage(context, origin)] as const
  const [leader, follower] = old
  await joinNamed(leader, name)
  await waitForSettled(leader, PresenceRole.Leader)
  await write(leader, "/old.txt", "old")
  await waitForReserve(leader)
  await joinNamed(follower, name)
  await waitForSettled(follower, PresenceRole.Follower)
  const cdp = await context.newCDPSession(leader)
  await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })

  const fresh = await Promise.all([openReadyPage(context, origin), openReadyPage(context, origin)])
  const seen = await fresh[0].evaluate(async () => (await navigator.locks.query()).held!.length)
  assert(seen === 0, `The page opened after the clear sees ${seen} of the old pages' locks`)
  await Promise.all(fresh.map((page) => joinNamed(page, name)))
  const elected = await electedLeader(fresh)
  await assertWaited(elected, PresenceWait.OldPage, "The new leader")
  await write(elected, "/new.txt", "new")
  await assertOutdated(leader, 1, "The old leader")
  await assertOutdated(follower, 0, "The old follower")
  for (const page of old) await closeWithinLimit(page)
  await write(elected, "/after.txt", "after")
  assert((await read(elected, "/new.txt")) === "new", "The new leader lost its first file")

  for (const page of fresh) await closeWithinLimit(page)
  const reopened = await openReadyPage(context, origin)
  await joinNamed(reopened, name)
  await waitForSettled(reopened, PresenceRole.Leader)
  const kept = [await read(reopened, "/new.txt"), await read(reopened, "/after.txt")]
  assert(kept.join() === "new,after", `The new storage was not kept: ${kept.join()}`)
  await closeWithinLimit(reopened)
}

/** Hide or show a page that parks whenever it is hidden. */
function show(page: Page, visible: boolean): Promise<void> {
  return page.evaluate((shown) => {
    const pageApi = (globalThis as unknown as PageHandle).__waffleWorkspacePresence
    pageApi.parkWhenHidden()
    pageApi.show(shown)
  }, visible)
}

/**
 * The site's data is cleared while a leader is parked. It let go of its files, so a new page leads
 * at once. Shown again, the old page ends for a reload and the new one keeps its files.
 */
async function verifyClearedWhileParked(context: BrowserContext, origin: string): Promise<void> {
  const name = "presence-cleared-parked"
  const old = await openReadyPage(context, origin)
  await show(old, true)
  await joinNamed(old, name)
  await waitForSettled(old, PresenceRole.Leader)
  await show(old, false)
  await waitForSettled(old, PresenceRole.Parked)
  const cdp = await context.newCDPSession(old)
  await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })

  const next = await openReadyPage(context, origin)
  await joinNamed(next, name)
  await waitForSettled(next, PresenceRole.Leader)
  await write(next, "/new.txt", "new")
  await show(old, true)
  await assertOutdated(old, 1, "The parked leader")
  await closeWithinLimit(old)
  await closeWithinLimit(next)
  const reopened = await openReadyPage(context, origin)
  await joinNamed(reopened, name)
  await waitForSettled(reopened, PresenceRole.Leader)
  assert((await read(reopened, "/new.txt")) === "new", "The parked page cost the new one its file")
  await closeWithinLimit(reopened)
}

/** Answers `GET /` from any origin only once `open` is called. */
function stallServer() {
  const asked = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch() {
      asked.resolve()
      await opened.promise
      return new Response("", { headers: { "access-control-allow-origin": "*" } })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/`,
    /** A page asked, so its main thread is stalled. */
    asked: asked.promise,
    open: () => opened.resolve(),
    stop: () => server.stop(true),
  }
}

/** What the page that led meanwhile did before the stalled page heard anything. */
const Meanwhile = Object.freeze({ Closed: "closed", Parked: "parked" } as const)
type Meanwhile = (typeof Meanwhile)[keyof typeof Meanwhile]

/**
 * A parked page's main thread stalls while another page leads and then closes or parks. Shown, it
 * hears all the other page said at once. Nothing was cleared, so it goes on, with that page's file.
 */
async function verifyStalledWhileParked(
  context: BrowserContext,
  origin: string,
  meanwhile: Meanwhile,
): Promise<void> {
  const name = `presence-stalled-${meanwhile}`
  const parked = await openReadyPage(context, origin)
  const other = await openReadyPage(context, origin)
  const stall = stallServer()
  try {
    await show(parked, true)
    await joinNamed(parked, name)
    await waitForSettled(parked, PresenceRole.Leader)
    await show(parked, false)
    await waitForSettled(parked, PresenceRole.Parked)
    const stalled = parked.evaluate(
      (url) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.stallThenShow(url),
      stall.url,
    )
    await Promise.race([stall.asked, stalled])
    await show(other, true)
    await joinNamed(other, name)
    await waitForSettled(other, PresenceRole.Leader)
    await write(other, "/meanwhile.txt", "kept")
    if (meanwhile === Meanwhile.Closed) await closeWithinLimit(other)
    else {
      await show(other, false)
      await waitForSettled(other, PresenceRole.Parked)
    }
    stall.open()
    await stalled
    // The other page wrote, so this page's runtime is superseded and it starts another.
    const back = await waitFor(
      parked,
      () => snapshot(parked),
      ({ state, starts }) =>
        state.role === PresenceRole.Ended || (state.role === PresenceRole.Leader && starts === 2),
      "the stalled page leads again",
    )
    assert(!back.error, `A page that stalled while parked ended: ${back.error}`)
    await waitForSettled(parked, PresenceRole.Leader)
    assert((await read(parked, "/meanwhile.txt")) === "kept", "The stalled page misses a file")
  } finally {
    stall.open()
    await closeWithinLimit(parked)
    await closeWithinLimit(other)
    await stall.stop()
  }
}

/** Long enough for a new page to join, hear and wait, in tasks under the quiet window. */
const BUSY_MS = 4_000
const BUSY_TASK_MS = 300

/**
 * The site's data is cleared while a leader is busy with long tasks, so it answers late. The new
 * page still hears it within the quiet window before it creates the workspace, and its files
 * outlive the old page.
 */
async function verifyClearedBusyLeader(context: BrowserContext, origin: string): Promise<void> {
  const name = "presence-cleared-busy"
  const old = await openReadyPage(context, origin)
  await joinNamed(old, name)
  await waitForSettled(old, PresenceRole.Leader)
  await write(old, "/old.txt", "old")
  await waitForReserve(old)
  const cdp = await context.newCDPSession(old)
  await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
  await old.evaluate(
    ([total, task]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspacePresence.busy(total, task),
    [BUSY_MS, BUSY_TASK_MS] as const,
  )

  const next = await openReadyPage(context, origin)
  await joinNamed(next, name)
  await waitForSettled(next, PresenceRole.Leader)
  await assertWaited(next, PresenceWait.OldPage, "The new page")
  await write(next, "/new.txt", "new")
  await assertOutdated(old, 1, "The busy old leader")
  await closeWithinLimit(old)
  await write(next, "/after.txt", "after")
  await closeWithinLimit(next)
  const reopened = await openReadyPage(context, origin)
  await joinNamed(reopened, name)
  await waitForSettled(reopened, PresenceRole.Leader)
  const kept = [await read(reopened, "/new.txt"), await read(reopened, "/after.txt")]
  assert(
    kept.join() === "new,after",
    `The busy old page cost the new one its files: ${kept.join()}`,
  )
  await closeWithinLimit(reopened)
}

/** One task longer than a new page waits for an old one to go silent. */
const STALL_MS = 6_500
/** Long enough for an old page to stay busy through the stall and the answers after it. */
const OLD_BUSY_MS = 30_000

/**
 * A new page that waits for an old one stalls for longer than its whole wait. The old page never
 * closed its files, so the new page has to hear it again before it may start.
 */
async function verifyClearedStalledWait(context: BrowserContext, origin: string): Promise<void> {
  const name = "presence-cleared-stalled"
  const old = await openReadyPage(context, origin)
  await old.evaluate(
    (target) => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.joinUnaware(target),
    name,
  )
  await waitForSettled(old, PresenceRole.Leader)
  await write(old, "/old.txt", "old")
  await waitForReserve(old)
  const cdp = await context.newCDPSession(old)
  await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
  const busy = (page: Page, totalMs: number, taskMs: number) =>
    page.evaluate(
      ([total, task]) =>
        (globalThis as unknown as PageHandle).__waffleWorkspacePresence.busy(total, task),
      [totalMs, taskMs] as const,
    )
  await busy(old, OLD_BUSY_MS, BUSY_TASK_MS)

  const next = await openReadyPage(context, origin)
  await joinNamed(next, name)
  const waiting = await waitFor(
    next,
    () => snapshot(next),
    ({ waits }) => waits.includes(PresenceWait.OldPage),
    "the new page waits for the old one",
  )
  await busy(next, STALL_MS, STALL_MS)
  // Two answers later, the page has asked again after its stall, or it has started.
  const after = await waitFor(
    next,
    () => snapshot(next),
    ({ starts, answers }) => starts > 0 || answers >= waiting.answers + 2,
    "the new page hears the old one again",
  )
  const { state } = await snapshot(old)
  assert(state.role === PresenceRole.Leader, `The old page let go of its files: ${state.role}`)
  assert(after.starts === 0, `A stalled page started beside an old one: ${JSON.stringify(after)}`)
  await closeWithinLimit(old)
  await waitForSettled(next, PresenceRole.Leader)
  await write(next, "/new.txt", "new")
  await closeWithinLimit(next)
  const reopened = await openReadyPage(context, origin)
  await joinNamed(reopened, name)
  await waitForSettled(reopened, PresenceRole.Leader)
  assert((await read(reopened, "/new.txt")) === "new", "The stalled page lost its file")
  await closeWithinLimit(reopened)
}

/** Only Chromium lets a test clear the site's data, and only a profile on disk loses files to it. */
async function verifyClearedProfiles(
  lifecycle: BrowserRunnerLifecycle,
  context: BrowserContext,
  origin: string,
): Promise<void> {
  await verifyClearedSiteData(context, origin)
  await verifyClearedWhileParked(context, origin)
  const profile = await lifecycle.directory(lifecycle.scratch, "chromium-cleared-profile-")
  const onDisk = await lifecycle.persistent("chromium", profile)
  try {
    await verifyClearedSiteData(onDisk, origin)
    await verifyClearedWhileParked(onDisk, origin)
    await verifyClearedBusyLeader(onDisk, origin)
    await verifyClearedStalledWait(onDisk, origin)
  } finally {
    await lifecycle.closeContext(onDisk)
    await lifecycle.removeDirectory(profile)
  }
  console.log(
    "PASS chromium: after the site's data is cleared the old pages end, parked, busy or not, and a new page leads once the old files are closed, in memory and on disk",
  )
}

async function runBrowser(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
): Promise<void> {
  await withEngineContext(lifecycle, engine, "presence", async (context, browser) => {
    const failoverMs = await verifyFailover(context, origin)
    await verifyLonePage(context, origin)
    await verifyColdRace(context, origin)
    await verifyMirroring(context, origin)
    for (const meanwhile of Object.values(Meanwhile))
      await verifyStalledWhileParked(context, origin, meanwhile)
    if (engine === "chromium") await verifyClearedProfiles(lifecycle, context, origin)
    console.log(
      `PASS ${engine} ${browser.version()}: follower reload leaves the leader, failover from disk in ${failoverMs} ms, a lone page starts without waiting and the next follows it, cold race elects one leader, followers mirror the leader's terminal through a stall and a failover, a page that stalled while parked leads again`,
    )
  })
}

async function main(args: readonly string[]): Promise<void> {
  const selected = (args.length ? args : ["chromium"]) as EngineName[]
  for (const name of selected) {
    if (!(name in engines)) throw new Error(`Unknown browser: ${name}`)
  }
  const lifecycle = new BrowserRunnerLifecycle()
  try {
    await lifecycle.init()
    const origin = lifecycle.serve({
      "/": PAGE_HTML,
      "/presence-cases.js": await browserBundle(
        resolve(import.meta.dir, "workspace-presence-browser.ts"),
      ),
      "/fs-worker.js": await browserBundle(resolve(import.meta.dir, "../browser/fs-worker.ts")),
      "/browser/opfs-io-worker.ts": await browserBundle(
        resolve(import.meta.dir, "../browser/opfs-io-worker.ts"),
      ),
    })
    for (const engine of selected) {
      await runBrowser(lifecycle, origin, engine)
    }
  } finally {
    await lifecycle.close()
  }
}

if (import.meta.main) await main(process.argv.slice(2))
