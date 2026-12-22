import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import { OwnerLossReason, type OwnerLoss } from "../vfs/runtime-error.js"
import { catalogMountHarness } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import type { FakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { kernelWorker } from "./fixtures/installed-kernel-worker.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

const WORKSPACE = "shared"
const LOCK = workspaceLockName(WORKSPACE)
/** The other tab, and the kernel Worker that outlives it for a moment. */
const OTHER_PAGE = "other-page"
const OTHER_KERNEL = "other-kernel"
const OTHER_EXIT_LOCK = "waffle-vfs-kernel-exit-other"

function openTab(park: "hidden" | "never" = "hidden") {
  const page = new DrivenPage()
  const fs = new SharedFilesystem(
    {
      worker: () => kernelWorker(),
      opfsIo: testOpfsWorker,
      storage: "opfs",
      name: WORKSPACE,
      workspaceOwnership: { onBusy: "error", park },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  const losses: OwnerLoss[] = []
  fs.onOwnershipLost = (loss) => losses.push(loss)
  cleanup.push(() => fs.dispose())
  return { fs, page, losses }
}

type Tab = ReturnType<typeof openTab>

/** Settles once the filesystem parked, came back or failed, whichever `done` names. */
function until({ fs }: Tab, done: (state: SharedFilesystem["state"]) => boolean): Promise<void> {
  if (done(fs.state)) return Promise.resolve()
  const reached = Promise.withResolvers<void>()
  const previous = fs.onStateChange
  fs.onStateChange = (state) => {
    void previous?.(state)
    if (done(state)) reached.resolve()
  }
  return reached.promise
}

/** A tab that saved a file and is parked behind a hidden page. */
async function parkedTab(): Promise<Tab> {
  const tab = openTab()
  await tab.fs.ready()
  await tab.fs.writeFile("/kept.txt", "kept")
  tab.page.emit(PageSignal.Hidden)
  await until(tab, (state) => state.parked === true)
  return tab
}

/**
 * Another tab's kernel Worker holds the workspace. Its page waits for the Worker's exit until the
 * tab closes, which ends the page first.
 */
function otherTab({ locks }: FakeBrowserStorage): { close(): void } {
  const kernel = locks.manager(OTHER_KERNEL)
  const forLife = () => new Promise<void>(() => {})
  void kernel.request(OTHER_EXIT_LOCK, forLife)
  void kernel.request(LOCK, forLife)
  void locks.manager(OTHER_PAGE).request(OTHER_EXIT_LOCK, () => {})
  return { close: () => locks.exit(OTHER_PAGE) }
}

const resumed = (tab: Tab) => until(tab, (state) => state.parked === false)
const failed = (tab: Tab) => until(tab, (state) => state.status === "failed")
/** The page that came back is in line for the workspace lock, and has not given up. */
async function waitsForLock({ locks }: FakeBrowserStorage, tab: Tab): Promise<void> {
  await Promise.race([locks.whenQueued(LOCK), failed(tab)])
  expect(tab.losses).toEqual([])
}

const reasons = ({ losses }: Tab) => losses.map(({ reason }) => reason)

test("a page comes back once the Worker of a tab that was just closed ended", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  otherTab(storage).close()

  tab.page.emit(PageSignal.Visible)
  await waitsForLock(storage, tab)
  expect(tab.fs.state).toMatchObject({ status: "ready", parked: true })
  storage.locks.exit(OTHER_KERNEL)

  await resumed(tab)
  expect(new TextDecoder().decode(await tab.fs.readFile("/kept.txt"))).toBe("kept")
  expect(tab.losses).toEqual([])
})

test("a page is superseded when the closed tab it waited for had written", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  const writer = openTab("never")
  await writer.fs.ready()
  await writer.fs.writeFile("/theirs.txt", "theirs")
  await writer.fs.dispose()
  otherTab(storage).close()

  tab.page.emit(PageSignal.Visible)
  await waitsForLock(storage, tab)
  storage.locks.exit(OTHER_KERNEL)

  await failed(tab)
  expect(reasons(tab)).toEqual([OwnerLossReason.Superseded])
})

test("a page is superseded when the closed tab's Worker outlives the wait", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  otherTab(storage).close()
  tab.page.emit(PageSignal.Visible)
  await failed(tab)
  expect(reasons(tab)).toEqual([OwnerLossReason.Superseded])
  expect(storage.locks.abandoned).toContain(LOCK)
})

test("a page never waits for a tab that is still open", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  const other = openTab("never")
  await other.fs.ready()

  tab.page.emit(PageSignal.Visible)
  await failed(tab)
  expect(reasons(tab)).toEqual([OwnerLossReason.Superseded])
  // A wait that ran out would have left its request behind.
  expect(storage.locks.abandoned).not.toContain(LOCK)
  await other.fs.writeFile("/theirs.txt", "theirs")
})

test("a page never waits behind another owner for a closed tab's lock", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  otherTab(storage).close()
  const next = Promise.withResolvers<void>()
  void storage.locks.manager("next-kernel").request(LOCK, () => next.promise)

  tab.page.emit(PageSignal.Visible)
  await failed(tab)
  next.resolve()
  expect(reasons(tab)).toEqual([OwnerLossReason.Superseded])
  expect(storage.locks.abandoned).not.toContain(LOCK)
})

test("a page is superseded at once when the browser does not tell who holds the lock", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  otherTab(storage).close()
  storage.locks.queryFailures = 1
  tab.page.emit(PageSignal.Visible)
  await failed(tab)
  expect(reasons(tab)).toEqual([OwnerLossReason.Superseded])
  expect(storage.locks.abandoned).not.toContain(LOCK)
})

test("a page that comes back to a free workspace asks for its lock once and for no other", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  const asked = storage.locks.requested.length
  const { queries } = storage.locks
  tab.page.emit(PageSignal.Visible)
  await resumed(tab)
  expect(storage.locks.requested.slice(asked)).toEqual([LOCK])
  expect(storage.locks.queries).toBe(queries)
})

test("disposal ends the wait for a closed tab without a loss", async () => {
  const storage = withBrowserStorage()
  const tab = await parkedTab()
  otherTab(storage).close()
  tab.page.emit(PageSignal.Visible)
  await waitsForLock(storage, tab)
  await tab.fs.dispose()
  expect(tab.losses).toEqual([])
  expect(storage.locks.queued(LOCK)).toEqual([])
})
