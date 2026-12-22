/**
 * Clears the site's data under open pages the way a browser does, and checks that a page loaded
 * afterwards always gets a working filesystem, without a browser restart. One profile on disk
 * carries a whole run, because Chromium keeps the locks a clear leaves behind until it restarts.
 */
import { resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js"
import { within } from "../testing/storage-runner-request.js"
import { CLEAR_SITE_DATA_PATH } from "../testing/storage-navigation-diagnostics.js"
import { DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { PresenceRole } from "../vfs/ownership/presence.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { withEngineContext } from "./fixtures/engine-context.js"
import {
  assert,
  assertOutdated,
  electedLeader,
  followBeforeClear,
  joinNamed,
  openReadyPage,
  type PageHandle,
  read,
  servePresencePages,
  snapshot,
  waitFor,
  waitForModule,
  waitForSettled,
  write,
} from "./fixtures/presence-browser-pages.js"
import { closeWithinLimit } from "./browser-close.js"
import { verifyElections } from "./fixtures/storage-root-election.js"

/** What a Chromium clear deletes, as `Storage.clearDataForOrigin` takes it. */
const CHROMIUM_CLEARS = Object.freeze({
  FILES: "file_systems",
  /** What the developer tools' "Clear site data" button sends. */
  DEVELOPER_TOOLS:
    "cookies,file_systems,indexeddb,local_storage,shader_cache,websql,service_workers,cache_storage,interest_groups,shared_storage,storage_buckets",
  EVERY_TYPE: "all",
})

/** Hang cap for one clear. */
const CLEAR_CAP_MS = 90_000

type EngineName = keyof typeof engines
type ClearCall = (context: BrowserContext, page: Page, origin: string) => Promise<void>

interface Clear {
  readonly name: string
  readonly run: ClearCall
  /** It can meet a call of the open page halfway and break the site's OPFS until another clear. */
  readonly canBreak: boolean
}

/** A clear that a response header asks for, which every engine carries out. */
const clearByHeader: ClearCall = async (_context, page) => {
  const status = await page.evaluate(
    async (path) => (await fetch(path)).status,
    CLEAR_SITE_DATA_PATH,
  )
  assert(status === 200, `The clearing response had status ${status}`)
}

const clearByDevTools =
  (storageTypes: string): ClearCall =>
  async (context, page, origin) => {
    const cdp = await context.newCDPSession(page)
    await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes })
    await cdp.detach()
  }

const HEADER_RUN: Clear = { name: "response header", run: clearByHeader, canBreak: false }

const CHROMIUM_RUNS: readonly Clear[] = [
  { ...HEADER_RUN, canBreak: true },
  { name: "files only", run: clearByDevTools(CHROMIUM_CLEARS.FILES), canBreak: false },
  {
    name: "developer tools",
    run: clearByDevTools(CHROMIUM_CLEARS.DEVELOPER_TOOLS),
    canBreak: false,
  },
  { name: "every type", run: clearByDevTools(CHROMIUM_CLEARS.EVERY_TYPE), canBreak: true },
]

/** Every case opens the same workspace, so a path left locked by one fails the next. */
const WORKSPACE = "cleared-site"

interface Site {
  readonly context: BrowserContext
  readonly origin: string
  readonly canBreak: boolean
  clear(page: Page): Promise<void>
}

/** How often a clear broke the site and a second one was needed, in this run. */
let brokenSites = 0

async function lead(page: Page): Promise<Page> {
  await joinNamed(page, WORKSPACE)
  await waitForSettled(page, PresenceRole.Leader)
  return page
}

async function openLeader({ context, origin }: Site): Promise<Page> {
  return lead(await openReadyPage(context, origin))
}

async function reload({ origin }: Site, page: Page): Promise<Page> {
  await navigateTestPage(page, origin)
  return waitForModule(page)
}

/** `page` leads an empty workspace, writes to it, and a page opened later finds the file. */
async function assertUsable(site: Site, page: Page, what: string): Promise<void> {
  const left = await read(page, "/before.txt").catch(() => undefined)
  assert(left === undefined, `${what}: the cleared file is still there`)
  await write(page, "/after.txt", what)
  await closeWithinLimit(page)
  const later = await openLeader(site)
  const kept = await read(later, "/after.txt")
  assert(kept === what, `${what}: a later page read ${JSON.stringify(kept)}`)
  await closeWithinLimit(later)
}

/** The user comes back to `page` from the browser's settings or another window. */
function focus(page: Page): Promise<boolean> {
  return page.evaluate(() => dispatchEvent(new Event("focus")))
}

/**
 * The user's report: the data is cleared while the page is open and writing, then reloaded.
 * Firefox finishes the clear only once the page let its files go, which it does when focused.
 */
async function busyThenReloaded(site: Site): Promise<void> {
  const page = await openLeader(site)
  await write(page, "/before.txt", "before")
  await page.evaluate(() => (globalThis as unknown as PageHandle).__waffleWorkspacePresence.churn())
  let cleared = false
  const clearing = site.clear(page).then(() => {
    cleared = true
  })
  const focusing = waitFor(
    page,
    () => focus(page),
    () => cleared,
    "the clear ends",
  )
  await Promise.all([clearing, focusing])
  await focus(page)
  await assertOutdated(page, 1, "The busy page")
  await assertUsable(site, await leadOrClearAgain(site, page), "busy, reloaded")
}

/**
 * `page`, reloaded, leads. When a Chromium clear of every storage type met one of the old page's
 * calls halfway, the site's OPFS creates all fail afterwards, which a second clear ends. That is
 * the only failure a second clear may hide.
 */
async function leadOrClearAgain(site: Site, page: Page): Promise<Page> {
  await joinNamed(await reload(site, page), WORKSPACE)
  const { state, error, errorCode } = await waitFor(
    page,
    () => snapshot(page),
    (seen) => seen.state.role === PresenceRole.Leader || seen.state.role === PresenceRole.Ended,
    "the reloaded page leads or fails",
  )
  if (state.role === PresenceRole.Leader) return page
  assert(
    site.canBreak && errorCode === VfsErrorCode.StorageRestartRequired,
    `The reloaded page did not lead: ${error}`,
  )
  brokenSites += 1
  await site.clear(page)
  return lead(await reload(site, page))
}

/** A tab opened after the clear leads, although an idle tab from before it still led. */
async function openedBesideOldTab(site: Site): Promise<void> {
  const old = await openLeader(site)
  await write(old, "/before.txt", "before")
  await site.clear(old)
  const page = await openLeader(site)
  await assertOutdated(old, 1, "The old tab")
  await assertUsable(site, page, "beside an old tab")
  await closeWithinLimit(old)
}

async function closedThenReopened(site: Site): Promise<void> {
  const page = await openLeader(site)
  await write(page, "/before.txt", "before")
  await site.clear(page)
  await closeWithinLimit(page)
  await assertUsable(site, await openLeader(site), "closed, reopened")
}

/**
 * Both open tabs say their storage is gone and ask for a reload, the leader once its window gets
 * the focus back. Reloaded, one leads and the other follows it.
 */
async function leaderAndFollower(site: Site): Promise<void> {
  const leader = await openLeader(site)
  await write(leader, "/before.txt", "before")
  const follower = await openReadyPage(site.context, site.origin)
  await followBeforeClear(follower, leader, WORKSPACE)
  await site.clear(leader)
  await focus(leader)
  await assertOutdated(leader, 1, "The old leader")
  await assertOutdated(follower, 0, "The old follower")
  const pages = [await reload(site, leader), await reload(site, follower)]
  await Promise.all(pages.map((page) => joinNamed(page, WORKSPACE)))
  const elected = await electedLeader(pages)
  await closeWithinLimit(pages.find((page) => page !== elected)!)
  await assertUsable(site, elected, "two tabs")
}

/** What a clear did to a site, as a tab from before it can tell. */
interface Aftermath {
  /** A tab opened since sees none of the old tabs' locks. */
  readonly locksSplit: boolean
  /** The site has another OPFS root than before. */
  readonly rootReplaced: boolean
}

/** Clear the site under `old`, one of whose locks is the workspace lock, and see what that did. */
async function clearUnderLock(site: Site, old: Page, what: string): Promise<Aftermath> {
  const root = await old.evaluateHandle(() => navigator.storage.getDirectory())
  await site.clear(old)
  const rootKept = await old.evaluate(
    async (before) => before.isSameEntry(await navigator.storage.getDirectory()),
    root,
  )
  const fresh = await openReadyPage(site.context, site.origin)
  const locksSplit = !(await holdsStorage(fresh))
  await closeWithinLimit(fresh)
  const found = { locksSplit, rootReplaced: !rootKept }
  console.log(`${what}: ${JSON.stringify(found)}`)
  assert(!locksSplit || !rootKept, `${what}: the locks split, but the OPFS root is the same`)
  return found
}

/**
 * `old` had a start under way when the site was cleared. A `refused` one asks for a reload. Any
 * other leads on the new files, and a new tab must see its locks and follow.
 */
async function assertStartAfterClear(site: Site, old: Page, refused: boolean): Promise<void> {
  if (refused) {
    const leader = await openLeader(site)
    await assertOutdated(old, 1, "The old tab")
    await assertUsable(site, leader, "beside an old start")
    await closeWithinLimit(old)
    return
  }
  await waitForSettled(old, PresenceRole.Leader)
  const next = await openReadyPage(site.context, site.origin)
  await joinNamed(next, WORKSPACE)
  await waitForSettled(next, PresenceRole.Follower)
  await closeWithinLimit(next)
  await assertUsable(site, old, "led by an old tab")
}

/**
 * An old tab waits for the workspace lock when the data is cleared, and then the lock's holder
 * closes. Leading on the new files, it would keep them from every tab that cannot see its lock.
 */
async function queuedThroughClear(site: Site): Promise<void> {
  const leader = await openLeader(site)
  await write(leader, "/before.txt", "before")
  await closeWithinLimit(leader)
  // Not a leader kept busy: Firefox runs both tabs on one thread, so the second would stall too.
  const holder = await openReadyPage(site.context, site.origin)
  await holdWorkspaceLock(holder)
  const queued = await openReadyPage(site.context, site.origin)
  await joinNamed(queued, WORKSPACE)
  await waitFor(queued, () => waitsForStorage(queued), Boolean, "the old tab waits for the storage")
  const seen = await clearUnderLock(site, queued, "A start that waits for the lock")
  await closeWithinLimit(holder)
  // The kernel compares a handle of its own, which tells in WebKit too, though the locks are kept.
  await assertStartAfterClear(site, queued, seen.rootReplaced)
}

/** The data is cleared once an old tab has the workspace lock, before its I/O Worker opens a file. */
async function clearedBeforeOpen(site: Site): Promise<void> {
  const leader = await openLeader(site)
  await write(leader, "/before.txt", "before")
  await closeWithinLimit(leader)
  const old = await openReadyPage(site.context, site.origin)
  await old.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.holdFiles(),
  )
  await joinNamed(old, WORKSPACE)
  await waitFor(
    old,
    () => snapshot(old),
    ({ state }) => state.role === PresenceRole.Leader,
    "the old tab has the workspace lock",
  )
  const seen = await clearUnderLock(site, old, "A start about to open its files")
  await old.evaluate(() =>
    (globalThis as unknown as PageHandle).__waffleWorkspacePresence.letFilesOpen(),
  )
  // WebKit cannot compare the I/O Worker's clone any more, and there the lock still counts.
  await assertStartAfterClear(site, old, seen.locksSplit)
}

/** `page` holds the workspace lock until it closes, as a runtime without presence does. */
function holdWorkspaceLock(page: Page): Promise<void> {
  return page.evaluate(
    (name) =>
      new Promise<void>((held, failed) => {
        const untilClosed = () => {
          held()
          return new Promise<never>(() => {})
        }
        navigator.locks.request(name, untilClosed).catch(failed)
      }),
    workspaceLockName(WORKSPACE),
  )
}

/** `page` sees that a kernel Worker or tab of the site holds the workspace lock. */
function holdsStorage(page: Page): Promise<boolean> {
  return page.evaluate(async (name) => {
    const { held = [] } = await navigator.locks.query()
    return held.some((lock) => lock.name === name)
  }, workspaceLockName(WORKSPACE))
}

/** A kernel Worker of the site waits for the workspace lock. */
function waitsForStorage(page: Page): Promise<boolean> {
  return page.evaluate(async (name) => {
    const { pending = [] } = await navigator.locks.query()
    return pending.some((lock) => lock.name === name)
  }, workspaceLockName(WORKSPACE))
}

/** A second clear, once right after the first and once under the storage made since. */
async function clearedTwice(site: Site): Promise<void> {
  const page = await openLeader(site)
  await write(page, "/before.txt", "before")
  await site.clear(page)
  await site.clear(page)
  await lead(await reload(site, page))
  await write(page, "/before.txt", "before")
  await site.clear(page)
  await assertUsable(site, await lead(await reload(site, page)), "cleared twice")
}

const CASES = [
  busyThenReloaded,
  closedThenReopened,
  openedBesideOldTab,
  leaderAndFollower,
  queuedThroughClear,
  clearedBeforeOpen,
  clearedTwice,
]

/** Give the site the storage an earlier Waffle made, which has no suffix in its name. */
async function makeUnsuffixedRoot({ context, origin }: Site): Promise<void> {
  const page = await openReadyPage(context, origin)
  await page.evaluate(async (name) => {
    await (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true })
  }, DISKFS_OPFS_ROOT)
  await closeWithinLimit(page)
}

async function verifyClear(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
  { name, run: clear, canBreak }: Clear,
): Promise<void> {
  const profile = await lifecycle.directory(lifecycle.scratch, `${engine}-cleared-site-`)
  const context = await lifecycle.persistent(engine, profile)
  const site: Site = {
    context,
    origin,
    canBreak,
    clear: (page) => within(clear(context, page, origin), CLEAR_CAP_MS, "clearing the site"),
  }
  try {
    await makeUnsuffixedRoot(site)
    for (const run of CASES) {
      const started = performance.now()
      await run(site).catch((error: unknown) => {
        throw new Error(`${engine}, ${name}, ${run.name}`, { cause: error })
      })
      const seconds = ((performance.now() - started) / 1000).toFixed(1)
      console.log(`PASS ${engine}: cleared by ${name}, ${run.name} (${seconds} s)`)
    }
  } finally {
    await lifecycle.closeContext(context)
    await lifecycle.removeDirectory(profile)
  }
}

async function runEngine(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
): Promise<void> {
  await withEngineContext(lifecycle, engine, "election", async (context, browser) => {
    const page = await openReadyPage(context, origin)
    const elections = await verifyElections(page, ELECTION_WORKER)
    console.log(`PASS ${engine} ${browser.version()}: ${elections} storage root elections agree`)
  })
  const clears = engine === "chromium" ? CHROMIUM_RUNS : [HEADER_RUN]
  for (const clear of clears) await verifyClear(lifecycle, origin, engine, clear)
  if (engine === "chromium")
    console.log(`${engine}: ${brokenSites} of ${clears.length} busy pages needed a second clear`)
}

const ELECTION_WORKER = "/election-worker.js"

async function main(args: readonly string[]): Promise<void> {
  const selected = (args.length ? args : ["chromium"]) as EngineName[]
  for (const name of selected) if (!(name in engines)) throw new Error(`Unknown browser: ${name}`)
  const lifecycle = new BrowserRunnerLifecycle()
  try {
    await lifecycle.init()
    const worker = resolve(import.meta.dir, "storage-root-election-worker.ts")
    const origin = await servePresencePages(lifecycle, {
      [ELECTION_WORKER]: await browserBundle(worker),
    })
    for (const engine of selected) await runEngine(lifecycle, origin, engine)
  } finally {
    await lifecycle.close()
  }
}

if (import.meta.main) await main(process.argv.slice(2))
