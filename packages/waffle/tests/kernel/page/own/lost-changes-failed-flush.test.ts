/**
 * A flush fails for good, and then the page is closed. Nobody can say whether the disk has what that save has written. The next page finds
 * out when it opens the volume, and tells a loss only when there is one.
 */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { setFileState, takeBack } from "../../../../store/disk/disk-hold.ts"
import { FailingFile, Unflushed } from "../../../store/failing-file.ts"
import { FileState } from "../../../../kernel/tables/store.ts"
import { isDirty } from "../../../../kernel/tables/disk.ts"
import { chooseForFile } from "../../scene.ts"
import { mountedDisk } from "../disk/quiet-worker.ts"
import { NAME, type Page, type PlayedStorage, setFileTime, Site } from "./played-pages.ts"

await chooseForFile(afterAll)

const HANG_MS = 5000
const NOON = Date.UTC(2026, 11, 25, 12)
const [SAVED_AT, CHANGED_AT, LATER_AT, CLOSED_AT] = [1000, 5000, 7000, 9000].map((ms) => NOON + ms)
afterEach(() => void setSystemTime())
const lossSince = (since: number): ChangesLost => new ChangesLost(NAME, since, CLOSED_AT!)

/** The disk Worker of a page that is closed gives the file away, also after such a flush. Or the browser ends it before that. */
const ENDS = [
  { end: "has closed its file", close: (page: Page): void => page.giveAway() },
  { end: "still has its file", close: (): void => {} },
]
const CASES = ENDS.flatMap((end) => Object.values(Unflushed).map((kept) => ({ ...end, kept })))

/** A page with something saved at `SAVED_AT`. */
async function opened(): Promise<{ site: Site; file: FailingFile; page: Page }> {
  setFileTime(SAVED_AT!)
  const [site, file] = [new Site(), new FailingFile()]
  return { site, file, page: await site.open({ file }) }
}
function failToSave(page: Page, file: FailingFile, kept: Unflushed, more = 0): void {
  file.failSoon(kept, more)
  expect(() => page.save()).toThrow()
}
/** What the next page tells, and the one after it. */
async function toldAfter(site: Site, file: FailingFile, page: Page): Promise<unknown[][]> {
  setSystemTime(CLOSED_AT)
  await page.close()
  const all: unknown[][] = []
  for (let i = 0; i < 2; i++) {
    const next = await site.open({ file })
    await Bun.sleep(0)
    all.push(next.told)
    await next.close()
  }
  expect(site.storage.entries.size).toBe(0)
  return all
}

test.each(CASES)(
  "what a failed flush was for is told only when it is not there. It is $kept, and the page $end",
  async ({ close, kept }) => {
    const { site, file, page } = await opened()
    setSystemTime(CHANGED_AT)
    page.change("/last")
    failToSave(page, file, kept)
    close(page)
    const told = await toldAfter(site, file, page)
    expect(told).toEqual([kept === Unflushed.THERE ? [] : [lossSince(SAVED_AT!)], []])
    expect((await site.begin({ file })).has("/last")).toBe(kept === Unflushed.THERE)
  },
)
test.each(CASES)(
  "the same goes for the first save that a volume ever gets. It is $kept, and the page $end",
  async ({ close, kept }) => {
    const [site, file] = [new Site(), new FailingFile()]
    const page = await site.begin({ file })
    page.changes.started()
    setSystemTime(CHANGED_AT)
    page.change("/last")
    // The first one is only for the volume itself.
    failToSave(page, file, kept, 1)
    close(page)
    const told = await toldAfter(site, file, page)
    expect(told).toEqual([kept === Unflushed.THERE ? [] : [lossSince(0)], []])
  },
)
/** The change is on no list any more, and in no commit yet. */
const UNCOMMITTED = [
  { how: "was only written ahead", prepare: (page: Page): void => page.writeAhead() },
  {
    how: "was refused by a full disk",
    prepare(page: Page, file: FailingFile): void {
      file.isDiskFull = true
      expect(page.trySave()).toBe(false)
      file.isDiskFull = false
    },
  },
]
test.each(UNCOMMITTED)(
  "a change that $how before a flush failed is told, also when another page has saved something meanwhile",
  async ({ prepare }) => {
    const { site, file, page } = await opened()
    setSystemTime(CHANGED_AT)
    page.change("/last")
    prepare(page, file)
    expect([isDirty(page.w), page.hasUncommitted]).toEqual([false, true])
    page.giveAway()
    page.takeBack()
    expect(page.isStillMine()).toBe(true)
    // The first flush after that comes before any commit.
    failToSave(page, file, Unflushed.THERE)
    page.giveAway()
    setSystemTime(LATER_AT)
    const between = await site.open({ file })
    await between.close()
    expect(between.told).toEqual([])
    expect(await toldAfter(site, file, page)).toEqual([[expect.any(ChangesLost)], []])
  },
)
/** A second page has marked the loss, then saved a later change that would hide it. */
async function markedLoss() {
  const { site, file, page } = await opened()
  setSystemTime(CHANGED_AT)
  page.change("/last")
  failToSave(page, file, Unflushed.GONE)
  page.giveAway()
  page.changes.leaveNote()
  setSystemTime(LATER_AT)
  const next = await site.open({ file })
  await next.end()
  return { site, file, page, next }
}

test("the old note stays when the new one fits but there is no room for its mark", async () => {
  const { site, file, page } = await markedLoss()
  const { storage } = site
  const before = new Map(storage.entries)
  setSystemTime(CLOSED_AT)
  storage.beforeWriting = (key) => {
    if (key.startsWith("waffle-missing:")) throw new DOMException("full", "QuotaExceededError")
  }
  page.changes.leaveNote()
  storage.beforeWriting = () => {}
  expect(storage.entries).toEqual(before)
  await page.end()
  const last = await site.open({ file })
  await Bun.sleep(0)
  expect(last.told).toEqual([new ChangesLost(NAME, SAVED_AT!, CHANGED_AT!)])
  expect(storage.entries.size).toBe(0)
})

/** The browser can end a page between any two of its calls. The rest of them does nothing then. */
const NOTED_ANEW: Readonly<Record<string, (storage: PlayedStorage) => void>> = {
  "has noted it anew": () => {},
  "ended after the second storage change, before the old note could be removed": (storage) => {
    let changes = 0
    storage.onChange = () => {
      if (++changes === 2) storage.refused = ["setItem", "removeItem"]
    }
  },
  "ended before it could take its first note away": (storage) => {
    storage.refused = ["removeItem"]
  },
  "ended as soon as its new note was there": (storage) => {
    storage.onChange = () => {
      storage.refused = ["setItem", "removeItem"]
    }
  },
}
test.each(Object.keys(NOTED_ANEW))(
  "what was missing when the next page looked is told, although that one has saved more, and the page %s",
  async (how) => {
    const { site, file, page, next } = await markedLoss()
    setSystemTime(CLOSED_AT)
    NOTED_ANEW[how]!(site.storage)
    page.changes.leaveNote()
    site.storage.refused = []
    site.storage.onChange = () => {}
    await page.end()
    const last = await site.open({ file })
    await Bun.sleep(0)
    expect([next.told, last.told]).toEqual([[], [lossSince(SAVED_AT!)]])
    expect(site.storage.entries.size).toBe(0)
  },
)
test.each(CASES)(
  "what a page changes after a failed flush is told, also when that save is $kept. The page $end",
  async ({ close, kept }) => {
    const { site, file, page } = await opened()
    setSystemTime(CHANGED_AT)
    page.change("/last")
    failToSave(page, file, kept)
    setSystemTime(LATER_AT)
    page.remove("/last")
    close(page)
    expect(await toldAfter(site, file, page)).toEqual([[expect.any(ChangesLost)], []])
  },
)
test.each(CASES)(
  "a page that had saved everything before a flush failed has lost nothing. The page $end, and the rest is $kept",
  async ({ close, kept }) => {
    const { site, file, page } = await opened()
    setSystemTime(CHANGED_AT)
    page.change("/last")
    page.save()
    // Somebody has looked at another tab meanwhile. The first save after that writes the last one again, and here that is as far as it
    // gets. What is new doesn't count.
    page.giveAway()
    page.takeBack()
    expect(page.isStillMine()).toBe(true)
    page.create("/tmp/scratch")
    failToSave(page, file, kept)
    close(page)
    expect(await toldAfter(site, file, page)).toEqual([[], []])
  },
)
test("a page that is closed while its file was on its way back doesn't say that all is saved when the last save fails in its flush", async () => {
  const { file, page } = await opened()
  page.giveAway()
  const disk = await mountedDisk()
  takeBack(page.w)
  const closing = disk.close(page.files, HANG_MS)
  // All of it happens before the page looks again.
  setFileState(page.w, FileState.OPEN)
  page.change("/last")
  failToSave(page, file, Unflushed.GONE)
  page.giveAway()
  expect(await closing).toBe(false)
  await page.end()
})
