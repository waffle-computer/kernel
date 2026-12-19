import {
  RunnerRequest,
  type ClearStorageTypes,
  storageWorker,
  storageCase,
  type Backend,
  type WorkerRequest,
  type ListedTests,
  type TestList,
} from "./page-runner/storage-worker.js"
import { resolve } from "node:path"
import type { Browser, BrowserContext, Page } from "playwright"
import { BrowserRunnerLifecycle, browserBundle, engines } from "./browser-runner-lifecycle.js"
import { storageRepeat, storageRunBudget } from "./storage-run-budget.js"
import { runStorageCase, StorageCaseTimeout, withStorageTeardown } from "./storage-case-deadline.js"
import {
  formatNavigationServerEvent,
  NavigationDiagnostics,
  runStoragePage,
} from "./storage-navigation-diagnostics.js"
import { forwardBrowserLog } from "./browser-log.js"
import { navigateTestPage } from "./browser-navigation.js"
import { browserNavigationTimeoutMs } from "./browser-timeouts.js"
import { FRESH_PAGE_CAP_MS, within } from "./storage-runner-request.js"

function storageCases(listed: ListedTests) {
  return listed.tests.opfs.map((label) => ({
    backend: "opfs" as const,
    label,
    profileOnDisk: listed.profileOnDisk.includes(label),
  }))
}
/**
 * WebKit writes its process and memory-pressure release log to stderr, which each case keeps:
 * a WebContent process WebKit terminates, for exceeding its memory limit for one, says why there.
 */
const webkitReleaseLog = { WEBKIT_DEBUG: "Process,MemoryPressure", WEBKIT_DEBUG_OUTPUT: "stderr" }
let lifecycle: BrowserRunnerLifecycle
let origin = "",
  activeDiagnostics: NavigationDiagnostics | undefined,
  persistentShutdownFailed = false
async function inWorker<T>(
  browser: Browser,
  request: WorkerRequest,
  persistent = false,
): Promise<T> {
  const diagnostics = new NavigationDiagnostics()
  activeDiagnostics = diagnostics
  let context: BrowserContext | undefined, profile: string | undefined
  try {
    const engine = browser.browserType().name() as keyof typeof engines
    if (persistent) {
      profile = await lifecycle.directory(lifecycle.scratch, `${engine}-storage-profile-`)
      const env = engine === "webkit" ? webkitReleaseLog : undefined
      context = await lifecycle.persistent(engine, profile, undefined, env)
    } else context = await browser.newContext()
    const page = await context.newPage()
    if (request.kind === "run" && engine === "chromium") await exposeRunnerRequests(context, page)
    const caseName =
      request.kind === "list"
        ? `${engine} list storage cases`
        : `${engine} ${request.backend}: ${request.label}`
    return await runStoragePage({
      diagnostics,
      page,
      context,
      browser: context.browser() ?? browser,
      target: origin,
      caseName,
      report: console.error,
      run: () => page.evaluate(storageCase<T>, request),
    })
  } finally {
    if (activeDiagnostics === diagnostics) activeDiagnostics = undefined
    if (context) {
      await closeStorageContext(context, persistent)
      if (profile) await lifecycle.removeDirectory(profile)
    }
  }
}
/**
 * Let a case clear the origin's storage under a live runtime, as Chromium's Clear site data does,
 * and then try OPFS from a new page. Only Chromium exposes the CDP binding
 * this runner uses to clear storage. Listing the cases runs none, so it needs no binding either.
 */
async function exposeRunnerRequests(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page)
  await page.exposeFunction(
    RunnerRequest.CLEAR_SITE_DATA,
    async (storageTypes: ClearStorageTypes) => {
      await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes })
      return true
    },
  )
  await page.exposeFunction(RunnerRequest.FRESH_PAGE_OPFS, (directory: string) =>
    inFreshPage(context, directory, createDirectory),
  )
  await page.exposeFunction(RunnerRequest.SAVE_WORKSPACE, (volume: string) =>
    inFreshPage(context, volume, saveWorkspace),
  )
}

/** Runs in a new page. Return only the directory create's error to the test. */
async function createDirectory(directory: string): Promise<string | undefined> {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(directory, { create: true }).then(
    () => undefined,
    (error: unknown) => String(error),
  )
}

/** Runs in a new page with the same test bundle as the original Worker. */
async function saveWorkspace(volume: string): Promise<string> {
  const modulePath = "/tests.js"
  const tests = (await import(modulePath)) as typeof import("./storage-browser.js")
  return tests.saveWorkspace(volume)
}

async function inFreshPage(
  context: BrowserContext,
  argument: string,
  run: (argument: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const page = await context.newPage()
  try {
    await navigateTestPage(page, origin, { timeout: browserNavigationTimeoutMs })
    return await within(page.evaluate(run, argument), FRESH_PAGE_CAP_MS, "OPFS in a new page")
  } finally {
    await page.close()
  }
}
async function closeStorageContext(context: BrowserContext, persistent: boolean): Promise<void> {
  try {
    if (persistent) await lifecycle.closeContext(context)
    else await context.close()
  } catch (error) {
    if (persistent) persistentShutdownFailed = true
    throw error
  }
}
async function runCase(
  browser: Browser,
  name: string,
  { backend, label, profileOnDisk }: { backend: Backend; label: string; profileOnDisk: boolean },
  passed: TestList,
  failures: string[],
): Promise<void> {
  // Ephemeral WebKit profiles expose getDirectory() but reject access to the OPFS root. Chromium
  // keeps an off-the-record profile's OPFS in memory, so a case about its storage on disk asks
  // for a profile there. Elsewhere such a case finds no way to clear site data.
  const persistent = name === "webkit" || (name === "chromium" && profileOnDisk)
  try {
    const returned = await runStorageCase(
      `${name} ${backend}: ${label}`,
      () => inWorker<string>(browser, { kind: "run", backend, label }, persistent),
      () => lifecycle.close(),
    )
    if (returned !== label)
      throw new Error(`Wrong Worker label: ${JSON.stringify(returned)}, expected ${label}`)
    passed[backend].push(label)
    console.log(`  PASS ${name} ${backend}: ${label}`)
  } catch (error) {
    if (error instanceof StorageCaseTimeout) throw error
    const failure = `${name} ${backend}: ${label}\n${String(error)}`
    failures.push(failure)
    console.error(`  FAIL ${failure}`)
    if (persistentShutdownFailed) throw error
  }
}
async function runBrowserCases(name: string, browser: Browser, failures: string[]): Promise<void> {
  const listed = await runStorageCase(
    `${name} storage case list`,
    () => inWorker<ListedTests>(browser, { kind: "list", canClear: name === "chromium" }),
    () => lifecycle.close(),
  )
  const passed: TestList = { opfs: [] }
  const cases = storageCases(listed).filter(
    ({ label }) =>
      !process.env.STORAGE_TEST_FILTER || label.includes(process.env.STORAGE_TEST_FILTER),
  )
  if (!cases.length)
    throw new Error(`No storage cases match ${JSON.stringify(process.env.STORAGE_TEST_FILTER)}`)
  // STORAGE_TEST_REPEAT reruns the selected cases in one browser to reproduce intermittents.
  const repeat = storageRepeat(process.env.STORAGE_TEST_REPEAT)
  for (let round = 0; round < repeat; round++)
    for (const testCase of cases) await runCase(browser, name, testCase, passed, failures)
  console.log(`${name} ${browser.version()}: ${passed.opfs.length} OPFS storage tests passed`)
}
async function runBrowser(name: string, failures: string[]): Promise<void> {
  if (!(name in engines)) throw new Error(`Unknown browser: ${name}`)
  const engine = name as keyof typeof engines
  // Firefox profiles cannot use the PC's VDO filesystem. Preserve the existing tmpfs policy.
  const previousTmp = process.env.TMPDIR
  if (name === "firefox" && process.platform === "linux")
    process.env.TMPDIR = await lifecycle.directory(
      process.env.WAFFLE_BROWSER_SHM_ROOT ?? "/dev/shm",
      "waffle-ff-",
    )
  const browser = await lifecycle.launch(engine)
  try {
    await withStorageTeardown(
      () => runBrowserCases(name, browser, failures),
      () => lifecycle.closeBrowser(browser),
    )
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
  }
}
async function runBrowsers(names: readonly string[]): Promise<void> {
  const repeat = storageRepeat(process.env.STORAGE_TEST_REPEAT)
  const timeout = storageRunBudget(names.length || 1, process.env.STORAGE_TEST_FILTER, repeat)
  lifecycle = new BrowserRunnerLifecycle(timeout)
  // Each case keeps the browser's native output and exit reports for its failure report. WebKit
  // runs every case in its own browser process, whose crash output lands here.
  const restoreBrowserLog = forwardBrowserLog((line) => activeDiagnostics?.browserLog(line))
  try {
    await runBrowsersLogged(names)
  } finally {
    restoreBrowserLog()
  }
}
async function runBrowsersLogged(names: readonly string[]): Promise<void> {
  await withStorageTeardown(
    async () => {
      await lifecycle.init()
      origin = lifecycle.serve(
        {
          "/": "<!doctype html><title>Storage tests</title>",
          "/tests.js": await browserBundle(resolve(import.meta.dir, "storage-browser.ts")),
          "/fs-worker.js": await browserBundle(resolve(import.meta.dir, "../browser/fs-worker.ts")),
          "/worker.js": `(${storageWorker.toString()})();`,
        },
        Number(process.env.STORAGE_TEST_PORT ?? 0),
        () => {
          const diagnostics = activeDiagnostics
          return (event) => diagnostics?.record(formatNavigationServerEvent(event))
        },
      )
      const failures: string[] = []
      for (const name of names.length ? names : ["chromium"]) await runBrowser(name, failures)
      if (failures.length)
        throw new AggregateError(
          failures.map((message) => new Error(message)),
          `${failures.length} storage browser test(s) failed`,
        )
    },
    () => lifecycle.close(),
  )
}

async function main(args: string[]): Promise<void> {
  if (args[0] !== "ios-safari") return runBrowsers(args)
  const { nativeMain } = await import("./page-runner/native.js")
  const { storageAdapter } = await import("./page-runner/storage-host.js")
  process.exit(
    await nativeMain(storageAdapter, args.slice(1), {
      filter: process.env.STORAGE_TEST_FILTER,
    }),
  )
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof StorageCaseTimeout)) throw error
    console.error(error)
    process.exitCode = 1
  }
}
