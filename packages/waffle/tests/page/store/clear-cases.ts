/**
 * The site's data are cleared, by a header of a response as `Clear-Site-Data`, while the volume is open or opened. What
 * has to hold is in `docs/storage.md`: a start ends, and what was saved after the clear stays.
 */
import { Engine } from "../../kernel/runner/names.ts"
import { CLEAR } from "../../kernel/runner/page.ts"
import type { Tab, Tabs } from "../../kernel/runner/tabs.ts"
import {
  expectFree,
  FILE,
  isKept,
  openPage,
  type PageCase,
  stopped,
  type StorePage,
  withVolume,
} from "./store-page.ts"
import { Deed, LAST_WORDS, PLACES, type Told, Trouble } from "./trouble.ts"

/**
 * Where a start stops between a look whether the site was cleared and its next file call. That call still goes into the folder from before
 * the clear, and can delete what a new tab has saved.
 */
const TOO_LATE: ReadonlySet<Trouble> = new Set([
  Trouble.PAUSE_NAMES,
  Trouble.PAUSE_FILE,
  Trouble.PAUSE_OPEN,
])
const LOOK_MS = 20
/** The page is busy so long, in tasks of this length. */
const BUSY_MS = 4000
const TASK_MS = 300
const NEW = "from after the clear"
/** What a page says of a volume that it doesn't have any more. */
const LOST = "OWNER_LOST"

async function clear(t: Tabs): Promise<void> {
  const page = await t.visit(CLEAR)
  await page.close()
}
/** Goes on once a start of `page` is over, or waits for the volume's lock. Undefined then. */
async function overOrWaiting<T>(
  { call }: StorePage,
  volume: string,
  start: Promise<T>,
): Promise<{ value: T } | undefined> {
  const over = start.then((value) => ({ value }))
  for (;;) {
    const done = await Promise.race([over, Bun.sleep(LOOK_MS)])
    if (done) return done
    if (await call("isWaiting", volume)) return undefined
  }
}

/** A tab that has the volume. An older Chromium may need a second clear, see `Deed.BREAK`. */
async function startedOrCleared(
  t: Tabs,
  page: StorePage,
  volume: string,
  starting = page.call("start", volume),
): Promise<StorePage> {
  const failed = await starting
  if (failed === null) return page
  t.check("only Chromium's storage breaks", t.engine === Engine.Chromium, failed)
  await stopped(page)
  await page.close()
  await clear(t)
  const next = await openPage(t)
  const again = await next.call("start", volume)
  t.check("a start after a second clear works", again === null, again)
  return next
}
const namesOf = async ({ call }: StorePage, volume: string): Promise<readonly string[]> =>
  (await call("order", Deed.NAMES, volume)) as readonly string[]
/** The volume is empty, and what is written now is there the next time. */
async function expectUsable(t: Tabs, page: StorePage, volume: string): Promise<void> {
  const { call } = page
  const old = await call("read", FILE)
  t.check("the old files are gone", old === null, old)
  await call("write", FILE, NEW)
  await stopped(page)
  await expectNew(t, volume)
}
async function expectNew(t: Tabs, volume: string): Promise<void> {
  const last = await openPage(t)
  const failed = await last.call("start", volume)
  const kept = failed ? failed.message : await last.call("read", FILE)
  t.check("what was written after the clear stays", kept === NEW, kept)
}

/**
 * The start of `old` went well, so its volume is empty. Its disk Worker can notice the clear at any moment after that, as in a tab that
 * has been open for long. Then the volume is lost, and the next call says so: the read or, when that one was quicker, only the end.
 */
async function endsEmptyOrLost(t: Tabs, old: StorePage): Promise<void> {
  const seen = await old.call("look", FILE)
  const isEmpty = "failed" in seen ? seen.failed.code === LOST : seen.text !== "kept"
  t.check("it shows no old files, and only the clear takes its volume away", isEmpty, seen)
  const unsaved = await old.call("stop")
  const isRight = unsaved === null || unsaved.code === LOST
  t.check("the old one ends well too, or says that its volume is lost", isRight, { seen, unsaved })
}
/** A tab from before the clear breaks Chromium's storage, and another one starts. */
async function startInBrokenSite(t: Tabs, volume: string): Promise<[Told | null, boolean]> {
  const old = await withVolume(t, volume)
  await old.call("order", Deed.STALE, volume)
  await clear(t)
  const isBroken = (await old.call("order", Deed.BREAK, volume)) as boolean
  await old.close()
  const page = await openPage(t)
  const failed = await page.call("start", volume)
  await stopped(page)
  await page.close()
  return [failed, isBroken]
}
const broken: readonly PageCase[] = [
  {
    name: "a start in a site whose storage broke in a clear ends, and works after a second clear",
    async work(t, volume) {
      const [failed, isBroken] = await startInBrokenSite(t, volume)
      t.check("it fails only when the storage is broken", (failed !== null) === isBroken, failed)
      await clear(t)
      const page = await openPage(t)
      const again = await page.call("start", volume)
      t.check("after a second clear it works", again === null, again)
      await expectUsable(t, page, volume)
    },
  },
  {
    name: "a start in a site whose storage broke in a clear says STORAGE_RESTART_REQUIRED",
    engines: [Engine.Chromium],
    async work(t, volume) {
      const [failed, isBroken] = await startInBrokenSite(t, volume)
      const code = isBroken ? "STORAGE_RESTART_REQUIRED" : undefined
      // The next case in this browser needs storage that works.
      await clear(t)
      t.check("the code", failed?.code === code, { failed, isBroken })
    },
  },
]

const live: PageCase = {
  name: "a tab that starts after a clear gets an empty volume, although another one still has the old one open",
  async work(t, volume) {
    const old = await withVolume(t, volume)
    await old.call("start", volume)
    await clear(t)
    // It still works with the old file, or knows already that this is gone.
    const late = old.call("write", FILE, "too late").catch(() => undefined)
    const page = await startedOrCleared(t, await openPage(t), volume)
    await late
    await old.close()
    await expectUsable(t, page, volume)
  },
}

/**
 * What is left when the start from before the clear goes on, beside a tab that opens after it. A start that has compared the
 * root just before the clear looks for its file through a directory that is gone. Chromium before 161 then deletes the
 * files of the new tab, which has to hear at its end that they aren't saved. Nothing else may lose them.
 */
async function clearedDuring(
  t: Tabs,
  volume: string,
  place: Trouble,
  clears: number,
): Promise<void> {
  await (await withVolume(t, volume)).close()
  const old = await openPage(t)
  const starting = old.call("start", volume, place)
  await old.call("reached")
  for (let i = 0; i < clears; i++) await clear(t)
  const fresh = await openPage(t)
  const opening = fresh.call("start", volume)
  // The old one may have the lock. Otherwise the new tab is ready first, and has a file already when the old one goes on.
  const isBefore = (await overOrWaiting(fresh, volume, opening)) !== undefined
  if (!isBefore) await old.call("go")
  // The new tab can still be the first one. Then the old one waits in line until it ends.
  const isFirst =
    isBefore || (await Promise.race([opening.then(() => true), starting.then(() => false)]))
  const next = isFirst ? await startedOrCleared(t, fresh, volume, opening) : fresh
  if (isFirst) await next.call("write", FILE, NEW)
  if (isBefore) await old.call("go")
  // Whatever it does to the new tab's files, it has done then.
  const early = await overOrWaiting(old, volume, starting)
  const lost = isFirst ? await next.call("stop") : null
  const failed = early ? early.value : await starting
  if (failed === null) await endsEmptyOrLost(t, old)
  else await stopped(old)
  await old.close()
  if (lost) {
    t.check("a start that can notice the clear costs no files", TOO_LATE.has(place), lost)
    return expectCured(t, next, volume, lost)
  }
  if (isFirst) {
    const names = await namesOf(next, volume)
    t.check("the end of the new tab says when its files are gone", names.length === 1, names)
    if (names.length > 0) await expectNew(t, volume)
    return
  }
  await expectUsable(t, await startedOrCleared(t, next, volume, opening), volume)
}
/** The tab couldn't save. Once it is closed and the site is cleared again, the volume works. */
async function expectCured(t: Tabs, tab: StorePage, volume: string, lost: Told): Promise<void> {
  t.check("only Chromium loses the files of the new tab", t.engine === Engine.Chromium, lost)
  const names = await namesOf(tab, volume)
  t.check("the browser has deleted them", names.length === 0, names)
  await tab.close()
  await clear(t)
  const page = await openPage(t)
  await expectFree(t, page)
  const failed = await page.call("start", volume)
  t.check("a start after a second clear works", failed === null, failed)
  await expectUsable(t, page, volume)
}
const during = PLACES.map((place): PageCase => ({
  name: `a clear during a start (${place}) ends it or gives it an empty volume, and no file of a new tab is lost in silence`,
  work: (t, volume) => clearedDuring(t, volume, place, 1),
})).concat({
  name: "two clears during one start end it or give it an empty volume, and no file of a new tab is lost in silence",
  work: (t, volume) => clearedDuring(t, volume, Trouble.PAUSE_NAMES, 2),
})

/** `old` has opened nothing, because the site was cleared before. A new tab can save its files all the same. */
async function expectNoHarm(
  t: Tabs,
  volume: string,
  old: StorePage,
  opening: Promise<Told | null>,
  holder: StorePage,
): Promise<void> {
  const failed = await opening
  t.check("it says that the site was cleared", failed?.code === LOST, failed)
  await holder.close()
  await old.close()
  const next = await openPage(t)
  const again = await next.call("start", volume)
  t.check("a new tab starts", again === null, again)
  await expectUsable(t, next, volume)
}
/** Somebody has the volume's file, so whoever opens it tries again and again. The file is closed and the site cleared between two tries. */
const betweenTries = (["start", "erase"] as const).map((op): PageCase => ({
  name: `a clear between two tries of "${op}" to open a file doesn't break the site's files`,
  async work(t, volume) {
    const holder = await withVolume(t, volume)
    await holder.call("order", Deed.HOLD, volume)
    const old = await openPage(t)
    const opening = old.call(op, volume, Trouble.PAUSE_HELD)
    await old.call("reached")
    await holder.call("order", Deed.RELEASE, volume)
    await clear(t)
    await old.call("go")
    await expectNoHarm(t, volume, old, opening, holder)
  },
}))
/** Its owner gives the lock back after the clear, and still has the file open then. The browser does that when it ends a tab. */
const inLine: PageCase = {
  name: "a clear while a start waits for the volume's lock doesn't break the site's files",
  async work(t, volume) {
    const holder = await withVolume(t, volume)
    await holder.call("order", Deed.HOLD, volume)
    await holder.call("order", Deed.LOCK, volume)
    const old = await openPage(t)
    const opening = old.call("start", volume)
    await overOrWaiting(old, volume, opening)
    const clearing = clear(t)
    // Firefox doesn't finish a clear while a file is open.
    if (t.engine === Engine.Firefox) await holder.call("order", Deed.RELEASE, volume)
    await clearing
    await holder.call("order", Deed.UNLOCK, volume)
    await expectNoHarm(t, volume, old, opening, holder)
  },
}

/** Firefox finishes a clear only once the disk Worker hears of it. The others need far less. */
const CLEAR_MS = 1000
/** The disk Worker of `old` stands in a call for its file, and goes on only after the clear. */
async function clearWhileStill(t: Tabs, old: StorePage): Promise<void> {
  await old.call("reached")
  const clearing = clear(t)
  await Promise.race([clearing, Bun.sleep(CLEAR_MS)])
  await old.call("go")
  await clearing
}
/** Chromium can stay inside the call that closes a file from before a clear, and its Worker then says nothing more. */
const beforeClose: readonly PageCase[] = [
  {
    name: "a hidden page whose site is cleared during its last save hears that its volume is gone",
    async work(t, volume) {
      const old = await openPage(t)
      const failed = await old.call("start", volume, Trouble.PAUSE_SAVE)
      t.check("the start is well", failed === null, failed)
      await old.call("writeAndHide", FILE, LAST_WORDS)
      await clearWhileStill(t, old)
      t.check("it hears of it", await old.call("hearsOfLoss"), "nothing in all that time")
      await stopped(old)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
  {
    name: "eraseCorrupt ends when the site is cleared while it reads the volume, and removes nothing",
    async work(t, volume) {
      const old = await withVolume(t, volume)
      await old.call("order", Deed.TEAR, volume)
      const erasing = old.call("erase", volume, Trouble.PAUSE_READ)
      await clearWhileStill(t, old)
      const failed = await erasing
      t.check("it says that the site was cleared", failed?.code === LOST, failed)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
]

/** A tab whose disk Worker stands in the call that closes the file, for good, while the site is cleared. */
async function clearWhileClosing(t: Tabs, old: StorePage): Promise<void> {
  await old.call("reached")
  await clear(t)
}
/** Firefox has no such fault. It finishes the clear only once the disk Worker has closed the file, and tells the page nothing before. */
const FAULTY: readonly Engine[] = [Engine.Chromium, Engine.WebKit]
/** The look before the close can't help when the clear comes between the two. Then the page ends the silent Worker. */
const inClose: readonly PageCase[] = [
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
      t.check("it hears of it", await old.call("hearsOfLoss"), "nothing in all that time")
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
  {
    name: "eraseCorrupt ends although its Worker never comes back from closing the damaged file after a clear",
    engines: FAULTY,
    async work(t, volume) {
      const old = await withVolume(t, volume)
      await old.call("order", Deed.TEAR, volume)
      const erasing = old.call("erase", volume, Trouble.PAUSE_CLOSE)
      await clearWhileClosing(t, old)
      const failed = await erasing
      t.check("it says that the site was cleared", failed?.code === LOST, failed)
      await old.close()
      await expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    },
  },
]

/** Longer than a page waits before it says by itself that the site was cleared. */
const NOTHING_MS = 3000
/** Nothing is cleared, but all connections to the site's databases end, and its sign is only seconds old. */
const notCleared: PageCase = {
  name: "a volume stays when the browser's process for storage starts anew",
  engines: FAULTY,
  async work(t, volume) {
    const page = await openPage(t)
    const failed = await page.call("start", volume)
    t.check("the start is well", failed === null, failed)
    await page.call("write", FILE, "kept")
    const [pid] = await t.storageProcesses()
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

/** The page answers late, in tasks that are long one by one. */
const keepBusy = ({ page }: Tab): Promise<void> =>
  page.evaluate(
    ([total, task]) => {
      const end = performance.now() + total
      const step = (): void => {
        const until = performance.now() + task
        while (performance.now() < until);
        if (until < end) setTimeout(step)
      }
      setTimeout(step)
    },
    [BUSY_MS, TASK_MS] as const,
  )
async function openAgain(t: Tabs, tab: Tab, volume: string): Promise<string> {
  await tab.page.reload()
  await t.ready(tab.page)
  await t.inTime("open again", tab.call("open", volume))
  return t.until(tab, "leading", "following")
}
const busy: PageCase = {
  name: "a clear while the leading tab is busy brings no old files back, and one of the two tabs leads afterwards",
  async work(t, volume) {
    const [first, second] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    await keepBusy(first)
    await clear(t)
    await t.until(second, "cleared")
    if (t.engine === Engine.Chromium) {
      // An older one may be broken by the first tab until it is cleared again.
      await t.until(first, "cleared")
      await clear(t)
    }
    await openAgain(t, second, volume)
    await t.until(second, "leading")
    const { out } = await t.sh(second, "ls /work; echo new >/work/new; sync")
    t.check("the volume is empty", out === "", out)
    await t.until(first, "cleared")
    const state = await openAgain(t, first, volume)
    t.check("the first one follows", state === "following", state)
    await second.page.close()
    await t.until(first, "leading")
    const kept = await t.sh(first, "ls /work; cat /work/new")
    t.check("what was written after the clear stays", kept.out === "new\nnew\n", kept)
  },
}
export const CLEAR_CASES: readonly PageCase[] = during.concat(
  broken,
  live,
  betweenTries,
  inLine,
  beforeClose,
  inClose,
  notCleared,
  busy,
)
