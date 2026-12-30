/**
 * The site's data are cleared while a disk Worker is about to close its file. Chromium can stay in that call for good, and the Worker then
 * says nothing any more. The page notices the clear itself and ends the Worker.
 */
import { OwnerLossReason } from "../../../vfs/runtime-error.ts"
import { Engine } from "../../kernel/runner/names.ts"
import type { Tabs } from "../../kernel/runner/tabs.ts"
import { clear, clearWhileStill, expectUsable, LOST, startedOrCleared } from "./clear-cases.ts"
import {
  FILE,
  isKept,
  openPage,
  type PageCase,
  stopped,
  type StorePage,
  withVolume,
} from "./store-page.ts"
import { Deed, LAST_WORDS, Trouble } from "./trouble.ts"

/** A tab whose disk Worker stands in the call that closes the file, for good, while the site is cleared. */
async function clearWhileClosing(t: Tabs, old: StorePage): Promise<void> {
  await old.call("reached")
  await clear(t)
}
/** Firefox has no such fault. It finishes the clear only once the disk Worker has closed the file, and tells the page nothing before. */
const FAULTY: readonly Engine[] = [Engine.Chromium, Engine.WebKit]
async function hearsOfClear(t: Tabs, old: StorePage): Promise<void> {
  const reason = await old.call("hearsOfLoss")
  t.check("it hears that the site was cleared", reason === OwnerLossReason.StorageLost, reason)
}
/** A little less than the page waits for the sign, because clocks are rounded. */
const LOOKS_MS = 490
const endsUnsigned = (what: string, trouble: Trouble): PageCase => ({
  name: `a runtime that is being ended hears of ${what}`,
  engines: FAULTY,
  async work(t, volume) {
    const old = await openPage(t)
    const late = trouble === Trouble.LATE_SIGN
    await old.call("holdSign", late)
    const failed = await old.call("start", volume, trouble)
    t.check("the start is well", failed === null, failed)
    const ending = old.call("stop")
    const signed = await old.call("reached")
    if (late && !signed) {
      await old.call("go")
      await old.call("showSign")
      await ending
      throw new Error("The disk Worker entered close without receiving the site sign")
    }
    await clear(t)
    await old.call("showSign")
    t.check("it says that the site was cleared", (await ending)?.code === LOST, await ending)
    await old.close()
    await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
  },
})
const inClose: readonly PageCase[] = [
  {
    name: "a hidden page whose site is cleared during its last save hears that its volume is gone once it is shown",
    async work(t, volume) {
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_SAVE)
      t.check("the start is well", failed === null, failed)
      await old.call("writeAndHide", FILE, LAST_WORDS)
      await clearWhileStill(t, old)
      // One that wants its file back before that keeps it open, and notices the clear by itself.
      await old.call("givesFileUp")
      await old.call("show")
      await hearsOfClear(t, old)
      await stopped(old)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
  {
    name: "a hidden page whose disk Worker never comes back from closing its file hears of the clear, also once it is shown",
    engines: FAULTY,
    async work(t, volume) {
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_CLOSE)
      t.check("the start is well", failed === null, failed)
      await old.call("writeAndHide", FILE, "kept")
      await clearWhileClosing(t, old)
      await old.call("show")
      await hearsOfClear(t, old)
      await stopped(old)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
  {
    name: "a page hears that its site was cleared, also when its slow disk Worker goes on after the page has ended it",
    engines: FAULTY,
    async work(t, volume) {
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_SAVE)
      t.check("the start is well", failed === null, failed)
      await old.call("writeAndHide", FILE, LAST_WORDS)
      await old.call("reached")
      await clear(t)
      // Chromium lets it go on for up to two seconds from then on, and next it would say that its last save is done.
      await old.call("endsForClear")
      await old.call("go")
      await hearsOfClear(t, old)
      await stopped(old)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
  {
    name: "a runtime that is being ended doesn't wait for a disk Worker that never comes back from a clear",
    engines: FAULTY,
    async work(t, volume) {
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_CLOSE)
      t.check("the start is well", failed === null, failed)
      const ending = old.call("stop")
      await clearWhileClosing(t, old)
      t.check("it says that the site was cleared", (await ending)?.code === LOST, await ending)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
  endsUnsigned("a clear that came before its page had read the site's sign", Trouble.PAUSE_CLOSE),
  endsUnsigned(
    "such a clear, also when the browser is slow to tell its disk Worker the sign",
    Trouble.LATE_SIGN,
  ),
  {
    name: "eraseCorrupt handles a rejected lock while the page waits for the sign",
    async work(t, volume) {
      const page = await openPage(t)
      await page.call("holdSign")
      const result = await page.call("eraseWithoutLocks", volume)
      t.check("only the caller gets the lock error", result.received && !result.escaped, result)
      await page.close()
    },
  },
  {
    name: "eraseCorrupt starts its Worker only once it has looked for the site's sign, and does without one that never comes",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      await page.call("order", Deed.TEAR, volume)
      await page.call("holdSign")
      const failed = await page.call("erase", volume)
      t.check("it erases the volume", failed === null, failed)
      const waitedMs = await page.call("waitedForSign")
      t.check("the page has looked first", waitedMs >= LOOKS_MS, waitedMs)
      const again = await page.call("start", volume)
      t.check("the volume can be made again", again === null, again)
      await expectUsable(t, page, volume)
    },
  },
  ...[false, true].map((late): PageCase => ({
    name: `eraseCorrupt ends although its Worker never comes back from closing the damaged file after a clear${late ? " before the page sees the sign" : ""}`,
    engines: FAULTY,
    async work(t, volume) {
      const old = await withVolume(t, volume)
      await old.call("order", Deed.TEAR, volume)
      if (late) await old.call("holdSign")
      const erasing = old.call("erase", volume, Trouble.PAUSE_CLOSE)
      await clearWhileClosing(t, old)
      if (late) await old.call("showSign")
      const failed = await erasing
      t.check("it says that the site was cleared", failed?.code === LOST, failed)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  })),
]

/** Longer than a page waits before it says by itself that the site was cleared. */
const NOTHING_MS = 3000
/**
 * Nothing is cleared, but all connections to the site's databases end, and its sign is only seconds old. In Chromium they outlive the
 * end of its process for storage, and Firefox has no such process.
 */
const notCleared: PageCase = {
  name: "a volume stays when the browser's process for storage starts anew",
  engines: [Engine.WebKit],
  async work(t, volume) {
    const page = await openPage(t)
    const failed = await page.call("start", volume)
    t.check("the start is well", failed === null, failed)
    await page.call("write", FILE, "kept")
    // WebKit has the site's databases in there too.
    const [pid] = await t.networkProcesses()
    if (pid === undefined) throw new Error("the browser has no process for storage")
    process.kill(pid, "SIGKILL")
    await Bun.sleep(NOTHING_MS)
    t.check("the page still has its volume", !(await page.call("isLost")), "it was told of a loss")
    t.check("the file is there", await isKept(page), await page.call("look", FILE))
    await stopped(page)
    const next = await openPage(t)
    const again = await next.call("start", volume)
    t.check("another page opens the volume", again === null, again)
    t.check("and finds the file", await isKept(next), await next.call("look", FILE))
    await stopped(next)
    await Promise.all([page.close(), next.close()])
  },
}

/** Longer than whoever waits needs to take a volume that nobody needs. */
const TAKEN_MS = 4000
/** A Worker of another page plays the one that is left. In a browser no page can make one, only a clear at the wrong moment does. */
const left: readonly PageCase[] = [
  {
    name: "a page that lost its volume to another one after a clear, while its disk Worker stood still, hears of the clear",
    async work(t, volume) {
      const other = await openPage(t)
      // In Chromium it has the same locks as the first page then, also after the clear.
      await other.call("order", Deed.LOCK, `beside-${volume}`)
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_SAVE)
      t.check("the start is well", failed === null, failed)
      await old.call("writeAndHide", FILE, LAST_WORDS)
      await clearWhileStill(t, old, () => other.call("order", Deed.TAKE, volume))
      await old.call("givesFileUp")
      await old.call("show")
      await hearsOfClear(t, old)
      await stopped(old)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, other, volume), volume)
    },
  },
  {
    name: "a page gets its volume although the disk Worker of a page from before a clear still has all its locks",
    async work(t, volume) {
      const old = await withVolume(t, volume)
      await old.call("order", Deed.LEAVE, volume)
      const page = await openPage(t)
      const failed = await page.call("start", volume)
      t.check("it starts", failed === null, failed)
      t.check("it has its files", await isKept(page), await page.call("look", FILE))
      await stopped(page)
      await Promise.all([old.close(), page.close()])
    },
  },
  {
    name: "a page waits for a disk Worker that may still save, although that one's page is gone",
    async work(t, volume) {
      const old = await withVolume(t, volume)
      await old.call("order", Deed.LEAVE_FILE, volume)
      const page = await openPage(t)
      let isReady = false
      const starting = page.call("start", volume).then((failed) => {
        isReady = true
        return failed
      })
      await Bun.sleep(TAKEN_MS)
      t.check("it waits", !isReady, isReady)
      await old.close()
      const failed = await starting
      t.check("then it starts", failed === null, failed)
      t.check("it has its files", await isKept(page), await page.call("look", FILE))
      await stopped(page)
      await page.close()
    },
  },
]

export const SILENT_CASES: readonly PageCase[] = inClose.concat(notCleared, left)
