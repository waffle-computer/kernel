import { resolve } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { closeWithinLimit } from "../testing/browser-close.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import {
  BrowserRunnerLifecycle,
  browserBundle,
  engines,
} from "../testing/browser-runner-lifecycle.js"
import { withEngineContext } from "./fixtures/engine-context.js"
import { Errno } from "../vfs/errno.js"
import type { DeletePageApi } from "./workspace-delete-browser.js"

type EngineName = keyof typeof engines

interface PageHandle {
  readonly __waffleWorkspaceDelete: DeletePageApi
}

const PAGE_HTML =
  '<!doctype html><meta charset="utf-8"><script type="module" src="/delete-cases.js"></script>'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function openReadyPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage()
  await navigateTestPage(page, origin)
  for (let attempt = 0; attempt < 200; attempt++) {
    const ready = await page.evaluate(() =>
      Boolean((globalThis as unknown as Partial<PageHandle>).__waffleWorkspaceDelete),
    )
    if (ready) return page
    await page.waitForTimeout(10)
  }
  throw new Error("Timed out waiting for workspace-delete-browser module")
}

async function runClosedWorkerRound(
  context: BrowserContext,
  deleter: Page,
  origin: string,
  round: number,
): Promise<void> {
  const owner = await openReadyPage(context, origin)
  const id = await owner.evaluate(
    (label) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.createAndOpenWorker(label),
    `closed-worker-${round}`,
  )
  await expectOpenElsewhere(deleter, id, true)
  await closeWithinLimit(owner)

  await deleter.evaluate(
    ([targetId]) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.waitForLockFree(
        targetId!,
        15_000,
      ),
    [id],
  )
  await expectOpenElsewhere(deleter, id, false)

  const outcome = await deleter.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.removeAndInspect(targetId),
    id,
  )
  assert(outcome.status === "deleted", `Unexpected remove status: ${outcome.status}`)
  assert(!outcome.lockHeldImmediately, "Lock stayed held after OPFS remove completed")
  assert(!outcome.listedAfterRemove, "Deleted workspace remained visible in list()")
  await verifyRemovedStaysRemoved(deleter, id)
}

/** Another page's view of whether a workspace is open, through `list()` and `inspect()`. */
async function expectOpenElsewhere(page: Page, id: string, open: boolean): Promise<void> {
  const seen = await page.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.openElsewhere(targetId),
    id,
  )
  assert(
    seen.listed === open && seen.inspected === open,
    `Expected openElsewhere ${open} for ${id}, saw ${JSON.stringify(seen)}`,
  )
}

/** A stale route to a removed workspace fails to mount instead of formatting an empty one. */
async function verifyRemovedStaysRemoved(page: Page, id: string): Promise<void> {
  const stale = await page.evaluate(
    (targetId) =>
      (globalThis as unknown as PageHandle).__waffleWorkspaceDelete.mountRemoved(targetId),
    id,
  )
  assert(stale.errno === Errno.ENOENT, `Expected ENOENT mounting a removed id, got ${stale.errno}`)
  assert(!stale.recreated, "Mounting a removed workspace recreated its OPFS storage")
}

async function verifyClosedPageWorkerDelete(
  context: BrowserContext,
  origin: string,
): Promise<void> {
  const deleter = await openReadyPage(context, origin)
  try {
    for (let round = 0; round < 3; round++) {
      await runClosedWorkerRound(context, deleter, origin, round)
    }
  } finally {
    await closeWithinLimit(deleter)
  }
}

async function runBrowser(
  lifecycle: BrowserRunnerLifecycle,
  origin: string,
  engine: EngineName,
): Promise<void> {
  await withEngineContext(lifecycle, engine, "delete", async (context, browser) => {
    await verifyClosedPageWorkerDelete(context, origin)
    console.log(`PASS ${engine} ${browser.version()}: closed-page worker delete`)
  })
}

async function main(args: readonly string[]): Promise<void> {
  const selected = (args.length ? args : ["firefox"]) as EngineName[]
  for (const name of selected) {
    if (!(name in engines)) throw new Error(`Unknown browser: ${name}`)
  }
  const lifecycle = new BrowserRunnerLifecycle()
  try {
    await lifecycle.init()
    const origin = lifecycle.serve({
      "/": PAGE_HTML,
      "/delete-cases.js": await browserBundle(
        resolve(import.meta.dir, "workspace-delete-browser.ts"),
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
