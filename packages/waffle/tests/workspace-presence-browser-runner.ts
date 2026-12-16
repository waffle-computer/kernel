import { resolve } from "node:path"
import type { Browser, BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js"
import { PresenceRole } from "../vfs/ownership/presence.js"
import type { PresencePageApi, PresenceSnapshot } from "./workspace-presence-browser.js"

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

async function closeBrowserContext(
  lifecycle: BrowserRunnerLifecycle,
  context: BrowserContext | undefined,
  persistent: boolean,
): Promise<void> {
  if (!context) return
  if (persistent) {
    await lifecycle.closeContext(context)
    return
  }
  await context.close()
}

async function runBrowser(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
): Promise<void> {
  const previousTmp = process.env.TMPDIR
  if (engine === "firefox" && process.platform === "linux") {
    process.env.TMPDIR = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      "waffle-ff-presence-",
    )
  }
  const browser: Browser = await lifecycle.launch(engine)
  let context: BrowserContext | undefined
  let profile: string | undefined
  try {
    if (engine === "webkit") {
      profile = await lifecycle.directory(lifecycle.scratch, "webkit-presence-profile-")
      context = await lifecycle.persistent("webkit", profile)
    } else {
      context = await browser.newContext()
    }
    const failoverMs = await verifyFailover(context, origin)
    await verifyColdRace(context, origin)
    console.log(
      `PASS ${engine} ${browser.version()}: follower reload leaves the leader, failover from disk in ${failoverMs} ms, cold race elects one leader`,
    )
  } finally {
    await closeBrowserContext(lifecycle, context, Boolean(profile))
    if (profile && context) await lifecycle.removeDirectory(profile)
    await lifecycle.closeBrowser(browser)
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
  }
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
