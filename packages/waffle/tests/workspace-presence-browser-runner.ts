import { resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js"
import { withEngineContext } from "./fixtures/engine-context.js"
import { PresenceRole } from "../vfs/ownership/presence.js"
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
    await leader.close()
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
    await leader.close()
    await follower.close()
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

    await leader.close()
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
    await Promise.all(pages.map((page) => page.close()))
  }
}

/**
 * With a window for `here` that never ends, a lone page starts on the browser's word that nobody
 * holds the workspace, and a page opened while it leads starts nothing and follows it.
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
  } finally {
    await lone.close()
    await second.close()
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
    await first.close()
    await second.close()
  }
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
    console.log(
      `PASS ${engine} ${browser.version()}: follower reload leaves the leader, failover from disk in ${failoverMs} ms, a lone page starts without waiting and the next follows it, cold race elects one leader, followers mirror the leader's terminal through a stall and a failover`,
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
