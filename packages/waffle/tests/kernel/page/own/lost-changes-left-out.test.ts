/**
 * A page is closed during a save, and the flush of that save fails. The next page finds the commit, but the device doesn't give one of
 * its blocks any more. So it writes both root records and waits for them before it saves anything, and it can be closed in the middle
 * of that too. The page after it tells what is really gone, and nothing of a commit that is there.
 */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { lostSince } from "../../../../store/disk/disk-hold.ts"
import { BadFile } from "../../../store/bad-file.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { chooseForFile } from "../../scene.ts"
import { NAME, type Page, setFileTime, Site } from "./played-pages.ts"

await chooseForFile(afterAll)

const NOON = Date.UTC(2026, 11, 25, 12)
const [SAVED_AT, CHANGED_AT, CLOSED_AT] = [NOON + 1000, NOON + 5000, NOON + 9000]
const [LATER_AT, LEFT_AT] = [NOON + 20_000, NOON + 30_000]
afterEach(() => void setSystemTime())

/** Shows what is in the file at each of its calls. */
class WatchedFile extends BadFile {
  onCall: () => void = () => {}
  /** The next flush fails, and the system forgets that the disk lacks these bytes. */
  failsOnce = false
  override write(from: Uint8Array, place: { at: number }): number {
    this.onCall()
    return super.write(from, place)
  }
  override flush(): void {
    this.onCall()
    if (!this.failsOnce) return super.flush()
    this.failsOnce = false
    this.forget()
    throw new DOMException("the device fails", "UnknownError")
  }
}
async function begin(site: Site, file: MemoryFile): Promise<Page> {
  const page = await site.begin({ file })
  page.changes.started()
  return page
}
/** `/last` is in the last commit, and the disk never got that. Its page was closed meanwhile, and the next one has begun. */
async function afterFailedSave(): Promise<{ site: Site; file: WatchedFile; next: Page }> {
  const [site, file] = [new Site(), new WatchedFile()]
  setFileTime(SAVED_AT)
  const page = await site.open({ file })
  setFileTime(CHANGED_AT)
  page.fill("/last")
  setSystemTime(CLOSED_AT)
  file.failsOnce = true
  file.onCall = () => page.changes.leaveNote()
  expect(() => page.save()).toThrow()
  file.onCall = () => {}
  await page.end()
  expect(site.storage.entries.size).toBe(1)
  setSystemTime(LATER_AT)
  const next = await begin(site, file)
  file.bad = next.blockOf("/last")
  return { site, file, next }
}

type Notes = readonly [string, string][]
interface End {
  readonly left: MemoryFile
  readonly notes: Notes
}
/** What there is when the page is closed at any call of its save, or right after it: as the system shows it, and after a power cut. */
async function endsOf({ site, file, next }: Awaited<ReturnType<typeof afterFailedSave>>) {
  const ends: End[] = []
  const show = (): void => {
    setSystemTime(LEFT_AT)
    next.changes.leaveNote()
    const notes = Array.from(site.storage.entries)
    next.changes.back()
    for (const left of [new MemoryFile(file), file.crashed(() => false)]) ends.push({ left, notes })
  }
  file.onCall = show
  next.save()
  file.onCall = () => {}
  show()
  await next.end()
  return ends
}
/** What the page after that has, and tells. */
async function lookAt(site: Site, { left, notes }: End) {
  site.storage.entries.clear()
  for (const [key, note] of notes) site.storage.setItem(key, note)
  const page = await begin(site, left)
  page.changes.look()
  await Bun.sleep(0)
  const [hasLast, hasOwn] = [page.has("/last"), page.has("/own")]
  await page.end()
  return { told: page.told, hasLast, hasOwn }
}

test("the page that finds the commit tells no loss of it, and neither does the next one, unless the commit is gone", async () => {
  const start = await afterFailedSave()
  const { site, next } = start
  const notes = Array.from(site.storage.entries)
  const found = await endsOf(start)
  // Its page hears of the block itself.
  expect([next.told, lostSince(next.w) !== undefined]).toEqual([[], true])
  // It has changed nothing, so it leaves no note.
  expect(found.flatMap((end) => end.notes)).toEqual([])
  // When it is closed before it has looked for notes, the one after it does.
  const ends = found.map(({ left }) => ({ left, notes }))
  const seen = { there: 0, gone: 0 }
  for (const end of ends) {
    const { told, hasLast } = await lookAt(site, end)
    expect(told).toEqual(hasLast ? [] : [new ChangesLost(NAME, SAVED_AT, CLOSED_AT)])
    seen[hasLast ? "there" : "gone"]++
  }
  expect([seen.there > 0, seen.gone > 0]).toEqual([true, true])
  // The sync has answered, so a power cut can't take the commit any more.
  for (const end of ends.slice(-2)) expect((await lookAt(site, end)).hasLast).toBe(true)
})

test("what the page changes itself is told when it is closed before that is saved, and not after that", async () => {
  const start = await afterFailedSave()
  start.next.fill("/own")
  const seen = { there: 0, gone: 0 }
  const ends = await endsOf(start)
  for (const end of ends) {
    const { told, hasLast, hasOwn } = await lookAt(start.site, end)
    const since = hasLast ? CHANGED_AT : SAVED_AT
    expect(told).toEqual(hasOwn ? [] : [new ChangesLost(NAME, since, LEFT_AT)])
    seen[hasOwn ? "there" : "gone"]++
  }
  expect([seen.there > 0, seen.gone > 0]).toEqual([true, true])
  for (const end of ends.slice(-2))
    expect(await lookAt(start.site, end)).toEqual({ told: [], hasLast: true, hasOwn: true })
})
