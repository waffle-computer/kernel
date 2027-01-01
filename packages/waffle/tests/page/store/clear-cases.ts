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
  openPage,
  type PageCase,
  stopped,
  type StorePage,
  withVolume,
} from "./store-page.ts"
import { Deed, PLACES, type Told, Trouble } from "./trouble.ts"

/**
 * Where a start stops between a look whether the site was cleared and its next file call. That call still goes into the folder from before
 * the clear. In Chromium before 161 it can delete what a new tab has saved. Later ones may make a second file beside the new tab's.
 */
const TOO_LATE: ReadonlySet<Trouble> = new Set([
  Trouble.PAUSE_NAMES,
  Trouble.PAUSE_FILE,
  Trouble.PAUSE_OPEN,
])
/** From this version on, no call through a directory from before a clear deletes the new files. */
const FIXED_CHROMIUM = 161
const LOOK_MS = 20
/** The page is busy so long, in tasks of this length. */
const BUSY_MS = 4000
const TASK_MS = 300
const NEW = "from after the clear"
/** What a page says of a volume that it doesn't have any more. */
export const LOST = "OWNER_LOST"

export async function clear(t: Tabs): Promise<void> {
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
export async function startedOrCleared(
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
export async function expectUsable(t: Tabs, page: StorePage, volume: string): Promise<void> {
  const { call } = page
  const old = await call("read", FILE)
  t.check("the old files are gone", old === null, old)
  await call("write", FILE, NEW)
  await stopped(page)
  await expectNew(t, volume)
}
const deletesNewFiles = ({ engine, context }: Tabs): boolean =>
  engine === Engine.Chromium &&
  Number.parseInt(context.browser()?.version() ?? "", 10) < FIXED_CHROMIUM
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
  { clears = 1, isNew = false } = {},
): Promise<void> {
  if (!isNew) await (await withVolume(t, volume)).close()
  const old = await openPage(t)
  const starting = old.call("start", volume, place)
  const signed = await old.call("reached")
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
    // A known sign must stop the old Worker after the listing, even on affected versions.
    const isUnsigned = place === Trouble.PAUSE_NAMED && signed === false && lost.code === LOST
    const isExpected = deletesNewFiles(t) && (TOO_LATE.has(place) || isUnsigned)
    t.check("a start that can notice the clear costs no files", isExpected, lost)
    return expectCured(t, next, volume)
  }
  if (isFirst) {
    const names = await namesOf(next, volume)
    t.check("the end of the new tab says when its files are gone", names.length > 0, names)
    if (names.length > 0) await expectNew(t, volume)
    return
  }
  await expectUsable(t, await startedOrCleared(t, next, volume, opening), volume)
}
/** The tab couldn't save. Once it is closed and the site is cleared again, the volume works. */
async function expectCured(t: Tabs, tab: StorePage, volume: string): Promise<void> {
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
  work: (t, volume) => clearedDuring(t, volume, place),
})).concat(
  {
    name: "two clears during one start end it or give it an empty volume, and no file of a new tab is lost in silence",
    work: (t, volume) => clearedDuring(t, volume, Trouble.PAUSE_NAMES, { clears: 2 }),
  },
  // It makes its file then, and has none to find.
  [Trouble.PAUSE_FILE, Trouble.PAUSE_OPEN].map((place) => ({
    name: `a clear during the first start of a volume (${place}) ends it or gives it an empty volume, and no file of a new tab is lost in silence`,
    work: (t: Tabs, volume: string) => clearedDuring(t, volume, place, { isNew: true }),
  })),
)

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
/**
 * A start waits for the lock. Its owner gives that back after the clear, and still has the file open then. The browser does that when it
 * ends a tab. Goes on once the start may have the lock. `asks` is how the disk Worker comes by the site's sign: before the clear, or after it.
 */
async function clearedInLine(
  t: Tabs,
  volume: string,
  asks: typeof Trouble.SIGN_FOUND | typeof Trouble.SIGN_AFTER_GO,
): Promise<{ holder: StorePage; old: StorePage; opening: Promise<Told | null> }> {
  const holder = await withVolume(t, volume)
  await holder.call("order", Deed.HOLD, volume)
  await holder.call("order", Deed.LOCK, volume)
  const old = await openPage(t)
  const opening = old.call("start", volume, asks)
  const isLate = asks === Trouble.SIGN_AFTER_GO
  if (!isLate) await old.call("reached")
  const early = await overOrWaiting(old, volume, opening)
  t.check("the start waits for the lock", early === undefined, early)
  const clearing = clear(t)
  // Firefox doesn't finish a clear while a file is open.
  if (t.engine === Engine.Firefox) await holder.call("order", Deed.RELEASE, volume)
  await clearing
  // Nobody waits for that answer: after a clear WebKit can open the new database and then never let anybody read it.
  if (isLate) await old.call("go")
  const hasWaited = await holder.call("order", Deed.UNLOCK, volume)
  t.check("the start had to wait until after the clear", hasWaited === true, hasWaited)
  return { holder, old, opening }
}
const inLine: readonly PageCase[] = [
  {
    name: "a clear while a start waits for the volume's lock doesn't break the site's files",
    async work(t, volume) {
      const { holder, old, opening } = await clearedInLine(t, volume, Trouble.SIGN_FOUND)
      await expectNoHarm(t, volume, old, opening, holder)
    },
  },
  {
    name: "a clear while a start waits for the volume's lock and doesn't know the site yet ends it or gives it an empty volume that saves",
    async work(t, volume) {
      const { holder, old, opening } = await clearedInLine(t, volume, Trouble.SIGN_AFTER_GO)
      // No sign tells it of the clear. The other browsers still have another folder after a clear, Firefox the same one.
      if (t.engine !== Engine.Firefox) return expectNoHarm(t, volume, old, opening, holder)
      const failed = await opening
      await holder.close()
      if (failed) {
        // Firefox doesn't always list a folder from before a clear. Nothing was saved then, and the next tab can start.
        await old.close()
        return expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
      }
      const kept = await old.call("read", FILE)
      t.check("the old files are gone", kept === null, kept)
      // Nothing but this save may be needed for the next tab.
      await old.call("save", FILE, NEW)
      await old.close()
      await expectNew(t, volume)
    },
  },
]

/**
 * The disk Worker of `old` stands in a call for its file, and goes on only after the clear. Firefox doesn't finish that before the Worker
 * hears of it. There the Worker goes on once the clear has reached the page.
 */
export async function clearWhileStill(
  t: Tabs,
  old: StorePage,
  before = (): Promise<unknown> => Promise.resolve(),
): Promise<void> {
  await old.call("reached")
  await old.call("listen")
  const clearing = clear(t)
  await (t.engine === Engine.Firefox ? old.call("hearsClear") : clearing)
  await before()
  await old.call("go")
  await clearing
}
/** Only Chromium gives a new tab its own volume lock while the old Worker still has the file open. */
async function saveBeforeResume(t: Tabs, old: StorePage, volume: string): Promise<StorePage> {
  await clear(t)
  const fresh = await openPage(t)
  const failed = await fresh.call("start", volume)
  if (failed) throw new Error(failed.message)
  await fresh.call("write", FILE, NEW)
  await old.call("go")
  return fresh
}
const afterOpen = (place: Trouble, beside: boolean): PageCase => ({
  name: `a clear just after the file opens (${place}, ${beside ? "a new tab saves" : "alone"}) ends the start with OWNER_LOST`,
  ...(beside ? { engines: [Engine.Chromium] } : {}),
  async work(t, volume) {
    const old = await openPage(t)
    const starting = old.call("start", volume, place)
    const signed = await old.call("reached")
    t.check("the Worker has the expected sign", signed === (place === Trouble.PAUSE_OPENED), signed)
    const fresh = beside ? await saveBeforeResume(t, old, volume) : undefined
    if (!fresh) await clearWhileStill(t, old)
    const failed = await starting
    t.check("the old start reports the clear", failed?.code === LOST, failed)
    await old.close()
    if (!fresh) return expectUsable(t, await startedOrCleared(t, await openPage(t), volume), volume)
    const lost = await fresh.call("stop")
    if (!lost) return expectNew(t, volume)
    t.check(
      "only older Chromium can lose the new files",
      deletesNewFiles(t) && lost.code === LOST,
      lost,
    )
    await expectCured(t, fresh, volume)
  },
})
/** Chromium can stay for good inside the call that closes a file from before a clear. */
const inErasure: PageCase = {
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
  [Trouble.PAUSE_OPENED, Trouble.PAUSE_OPENED_LATE].flatMap((place) => [
    afterOpen(place, false),
    afterOpen(place, true),
  ]),
  broken,
  live,
  betweenTries,
  inLine,
  inErasure,
  busy,
)
