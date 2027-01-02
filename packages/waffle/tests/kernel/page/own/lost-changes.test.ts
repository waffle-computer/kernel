/** What the next page tells of one that was closed before everything was saved. The volumes are real ones, in memory. */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { Park } from "../../../../kernel/page/api/life/options.ts"
import { type PageView, Parking, Sight } from "../../../../kernel/page/api/life/parking.ts"
import { FILE_LAG_MS } from "../../../../store/clock.ts"
import { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import type { NoteStorage } from "../../../../kernel/page/own/lost-changes.ts"
import { Flag } from "../../../../store/disk/head-values.ts"
import { nsAt } from "../../../../store/time.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { until } from "../api/tabs/played-site.ts"
import { NAME, type Opening, type Page, setFileTime, Site } from "./played-pages.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const NOON = Date.UTC(2026, 11, 25, 12)
const [SAVED_AT, CHANGED_AT, CLOSED_AT] = [NOON + 1000, NOON + 5000, NOON + 9000]
const DAY_MS = 86_400_000
afterEach(() => void setSystemTime())

/** What `page` has told by now. */
async function heard({ told }: Page): Promise<unknown[]> {
  await Bun.sleep(0)
  return told
}
const loss = (since = SAVED_AT, until = CLOSED_AT): ChangesLost =>
  new ChangesLost(NAME, since, until)
const notesIn = ({ storage }: Site): string[] => Array.from(storage.entries.keys())

/** The browser says that somebody goes on to another page. This one notes what isn't saved, waits for its last save and notes it again. */
function leave({ files, changes: lostChanges }: Page): void {
  let tell = (_: Sight): void => {}
  const view: PageView = {
    isHidden: () => false,
    isStoppedWhenHidden: () => false,
    lastSaveMs: 0,
    listen(listener) {
      tell = listener
      return () => {}
    },
  }
  const parking = new Parking(view, Park.Never, NAME)
  parking.opened({ files, lostChanges })
  tell(Sight.Left)
  parking.stop()
}
interface Changed extends Opening {
  /** Before the last save. */
  readonly prepare?: (page: Page) => void
}
/** A page has saved something at `SAVED_AT` and changed something at `CHANGED_AT`, and it is about to be closed. */
async function changed({ prepare, ...opening }: Changed = {}): Promise<{ site: Site; page: Page }> {
  const site = new Site()
  setFileTime(SAVED_AT)
  const page = await site.open(opening)
  prepare?.(page)
  page.save()
  setFileTime(CHANGED_AT)
  page.change("/last")
  setSystemTime(CLOSED_AT)
  return { site, page }
}

test("the next page tells what is missing, once", async () => {
  const { site, page } = await changed()
  await page.close()
  const next = await site.open()
  expect(await heard(next)).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
  next.hearAll()
  await next.close()
  expect(await heard(await site.open())).toEqual([])
})
test("no start waits for what the browser has to read, and the page tells it a moment later", async () => {
  const { site, page } = await changed()
  await page.close()
  const { storage } = site
  storage.calls = 0
  const next = await site.begin()
  next.changes.started()
  expect(storage.calls).toBe(0)
  await until(() => next.told.length > 0, "the page tells it")
  expect(next.told).toEqual([loss()])
})
test.each([true, false])(
  "a page that has saved something and ends before that leaves it to the next one. Its start was over: %p",
  async (isStarted) => {
    const { site, page } = await changed()
    await page.close()
    const next = await site.begin()
    next.change("/start")
    next.save()
    if (isStarted) next.changes.started()
    await next.end()
    expect(next.told).toEqual([])
    expect(await heard(await site.open())).toEqual([loss()])
    expect(notesIn(site)).toEqual([])
  },
)
test("a page that is left may never go on, so it leaves that at once", async () => {
  const { site, page } = await changed()
  await page.close()
  const next = await site.begin()
  next.changes.started()
  next.change("/later")
  next.save()
  next.changes.leaveNote()
  const [note, ...others] = notesIn(site)
  expect(others).toEqual([note!.replace("waffle-unsaved:", "waffle-missing:")])
})
test("the error says which workspace, and from when to when", () => {
  const { name, workspace, since, until, message } = loss()
  expect({ name, workspace, since, until }).toEqual({
    name: "ChangesLostError",
    workspace: NAME,
    since: SAVED_AT,
    until: CLOSED_AT,
  })
  expect(message).toBe(
    'workspace "my notes": a page that was closed or hidden at 2026-12-25T12:00:09.000Z had not saved changes after 2026-12-25T12:00:01.000Z',
  )
})
test("a name that is only taken away counts too", async () => {
  const { site, page } = await changed()
  page.save()
  page.remove("/last")
  await page.close()
  expect(await heard(await site.open())).toEqual([loss(CHANGED_AT)])
})
test("a save that the disk has refused leaves a note", async () => {
  const { site, page } = await changed()
  page.file.isDiskFull = true
  expect(() => page.save()).toThrow()
  await page.close()
  page.file.isDiskFull = false
  expect(await heard(await site.open())).toEqual([loss()])
})
test.each([true, false])(
  "what a full disk refuses from `/tmp` is no loss, also when the page has given its file away: %p",
  async (isAway) => {
    const { site, page } = await changed()
    page.save()
    page.create("/tmp/saved")
    page.save()
    page.fill("/tmp/more")
    page.file.isDiskFull = true
    expect(() => page.save()).toThrow()
    if (isAway) page.giveAway()
    page.changes.leaveNote()
    expect(notesIn(site)).toEqual([])
    page.remove("/last")
    page.changes.leaveNote()
    await page.end()
    page.file.isDiskFull = false
    expect(await heard(await site.open())).toEqual([loss(CLOSED_AT - FILE_LAG_MS)])
  },
)

/** Shows what the next page would find if the disk Worker ended at one of its calls. The computer goes on, so all that is written is. */
class WatchedFile extends MemoryFile {
  onCall: (found: MemoryFile) => void = () => {}
  private show(): void {
    this.onCall(this.crashed(() => true))
  }
  override write(from: Uint8Array, place: { at: number }): number {
    this.show()
    return super.write(from, place)
  }
  override flush(): void {
    this.show()
    super.flush()
  }
}
test("a page that is left during a save has lost nothing once all of it is written, though the disk hasn't said so", async () => {
  const file = new WatchedFile()
  const { site, page } = await changed({ file })
  const ends: { found: MemoryFile; notes: [string, string][] }[] = []
  file.onCall = (found) => {
    page.changes.leaveNote()
    ends.push({ found, notes: Array.from(site.storage.entries) })
  }
  page.save()
  await page.end()
  const areThere: boolean[] = []
  for (const { found, notes } of ends) {
    expect(notes).toHaveLength(1)
    site.storage.entries.clear()
    for (const [key, note] of notes) site.storage.setItem(key, note)
    const next = await site.open({ file: found })
    const isThere = next.has("/last")
    expect(await heard(next)).toEqual(isThere ? [] : [loss()])
    areThere.push(isThere)
    await next.end()
  }
  expect(areThere[0]).toBe(false)
  expect(areThere.at(-1)).toBe(true)
})

test("a page that has saved everything leaves no note", async () => {
  const { site, page } = await changed()
  page.save()
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
})
test("what only the start has changed is no loss, and neither is a page that is left before its start is over", async () => {
  const site = new Site()
  const page = await site.begin()
  page.change("/start")
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
  page.changes.started()
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
  page.change("/own")
  page.changes.leaveNote()
  expect(notesIn(site)).toHaveLength(1)
})
test("what a start throws away from `/tmp` is no loss", async () => {
  const site = new Site()
  setFileTime(SAVED_AT)
  await (await site.open()).close()
  setFileTime(CHANGED_AT)
  const page = await site.begin()
  expect(page.has("/tmp/start1")).toBe(false)
  page.changes.started()
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
  page.create("/tmp/file")
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
})
test("neither is what a hidden page has written to `/tmp` after it has saved everything and given its file away", async () => {
  const { site, page } = await changed()
  page.save()
  page.giveAway()
  const other = await site.open()
  page.create("/tmp/file")
  await page.close()
  other.hearAll()
  expect(await heard(other)).toEqual([])
})
test("a disk Worker that finishes after its page leaves nothing to tell", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  expect(notesIn(site)).toHaveLength(1)
  page.save()
  await page.end()
  expect(await heard(await site.open())).toEqual([])
  expect(notesIn(site)).toEqual([])
})
test("a page takes its note away once everything is saved", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  expect(notesIn(site)).toHaveLength(1)
  page.save()
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
})
test("what is changed after a note is in the next one", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  page.save()
  page.change("/later")
  setSystemTime(CLOSED_AT + 1)
  page.changes.leaveNote()
  await page.end()
  expect(await heard(await site.open())).toEqual([loss(CHANGED_AT, CLOSED_AT + 1)])
})
test("a note stays when there is no room for the next one", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  const notes = notesIn(site)
  site.storage.refused = ["setItem"]
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual(notes)
  await page.end()
  expect(await heard(await site.open())).toEqual([loss()])
})

/** The page writes one more note, and never comes to take the last one away. The caller ends it. */
function stopInNote(site: Site, page: Page): void {
  const { storage } = site
  // A mark of the last one goes with the new one.
  const count = (): number =>
    notesIn(site).filter((key) => key.startsWith("waffle-unsaved:")).length
  const before = count()
  setSystemTime(CLOSED_AT + 1)
  storage.refused = ["removeItem"]
  page.changes.leaveNote()
  storage.refused = []
  expect(count()).toBe(before + 1)
}
test.each([
  ["the disk has refused its last save", true],
  ["its last save takes too long", false],
])(
  "a page that ends while it writes its note anew is told of once, wherever that is. %s",
  async (_, isRefused) => {
    const { site, page } = await changed()
    const ends: [string, string][][] = []
    site.storage.onChange = () => void ends.push(Array.from(site.storage.entries))
    page.changes.leaveNote()
    page.file.isDiskFull = isRefused
    if (isRefused) expect(() => page.save()).toThrow()
    page.file.isDiskFull = false
    setSystemTime(CLOSED_AT + 1)
    page.changes.leaveNote()
    site.storage.onChange = () => {}
    await page.end()
    expect(ends.map((notes) => notes.length)).toContain(2)
    for (const [i, notes] of ends.entries()) {
      site.storage.entries.clear()
      for (const [key, note] of notes) site.storage.setItem(key, note)
      const file = new MemoryFile(page.file)
      const next = await site.open({ file })
      expect(await heard(next)).toEqual([loss(SAVED_AT, i === 0 ? CLOSED_AT : CLOSED_AT + 1)])
      expect(notesIn(site)).toEqual([])
      await next.end()
      const last = await site.open({ file })
      expect(await heard(last)).toEqual([])
      await last.end()
    }
  },
)
test.each([true, false])(
  "a page that has the workspace already tells that once too. It hears of the later note before the other page is gone: %p",
  async (isBefore) => {
    const { site, page } = await changed()
    page.giveAway()
    page.changes.leaveNote()
    const other = await site.open()
    stopInNote(site, page)
    if (isBefore) other.hearAll()
    await page.end()
    other.hearAll()
    expect(await heard(other)).toEqual([loss(SAVED_AT, CLOSED_AT + 1)])
    expect(notesIn(site)).toEqual([])
  },
)
test("a note that arrives only after its page was told of is of the same loss", async () => {
  const { site, page } = await changed()
  page.giveAway()
  page.changes.leaveNote()
  const other = await site.open()
  const earlier = new Set(notesIn(site))
  stopInNote(site, page)
  const { entries } = site.storage
  const late = Array.from(entries).filter(([key]) => !earlier.has(key))
  for (const [key] of late) entries.delete(key)
  await page.end()
  expect(await heard(other)).toEqual([loss()])
  for (const [key, text] of late) entries.set(key, text)
  other.hearAll()
  expect(await heard(other)).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
test("what the earlier note was about may be saved, and the later one still counts", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  page.save()
  page.change("/later")
  stopInNote(site, page)
  await page.end()
  expect(await heard(await site.open())).toEqual([loss(CHANGED_AT, CLOSED_AT + 1)])
  expect(notesIn(site)).toEqual([])
})
test("whoever waits to tell of a page says nothing once that one has come back, noted something else and saved it", async () => {
  const { site, page } = await changed()
  page.giveAway()
  page.changes.leaveNote()
  const other = await site.begin()
  other.changes.started()
  other.changes.look()
  other.giveAway()
  page.takeBack()
  page.changes.back()
  page.changes.leaveNote()
  page.save()
  expect(notesIn(site)).toHaveLength(1)
  await page.end()
  expect(await heard(other)).toEqual([])
  expect(await heard(await site.open())).toEqual([])
  expect(notesIn(site)).toEqual([])
})
test("a page that notes something new just while another one takes its last note away is still told of", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  page.save()
  page.giveAway()
  page.change("/later")
  const { storage } = site
  const notesMore = [
    (): void => {
      setSystemTime(CLOSED_AT + 1)
      page.changes.leaveNote()
    },
  ]
  const others: NoteStorage = {
    get length() {
      return storage.length
    },
    key: (index) => storage.key(index),
    getItem: (key) => storage.getItem(key),
    setItem: (key, value) => storage.setItem(key, value),
    removeItem(key) {
      notesMore.pop()?.()
      storage.removeItem(key)
    },
  }
  const other = await site.open({ storage: () => others })
  expect(notesMore).toEqual([])
  other.hearAll()
  await page.end()
  expect(await heard(other)).toEqual([loss(CHANGED_AT, CLOSED_AT + 1)])
  expect(notesIn(site)).toEqual([])
})
test("a save that ends while the page writes its note makes it no loss", async () => {
  const site = new Site()
  setFileTime(SAVED_AT)
  const page = await site.open({
    whileNoting(page) {
      page.save()
      page.giveAway()
    },
  })
  page.change("/last")
  page.changes.leaveNote()
  expect(notesIn(site)).toHaveLength(1)
  await page.end()
  expect(await heard(await site.open())).toEqual([])
})
test.each([true, false])(
  "the next page waits for the volume while this one still saves. It is told of a loss unless that save has come through: %p",
  async (isSaved) => {
    const { site, page } = await changed()
    const saving = Promise.withResolvers<void>()
    void site.locks.request("volume", {}, () => saving.promise)
    page.changes.leaveNote()
    const next = Promise.withResolvers<Page>()
    void site.locks.request("volume", {}, async () => next.resolve(await site.open()))
    await Bun.sleep(0)
    if (isSaved) page.save()
    await page.end()
    saving.resolve()
    expect(await heard(await next.promise)).toEqual(isSaved ? [] : [loss()])
    expect(notesIn(site)).toEqual([])
  },
)
test("a page whose volume somebody else has now notes nothing of what that one changes", async () => {
  const { site, page } = await changed()
  page.save()
  page.giveAway()
  const other = await site.open()
  other.change("/later")
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
})
test("a page that comes back takes its note away", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  page.changes.back()
  expect(notesIn(site)).toEqual([])
})
test("a page that is left twice has one note", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  page.changes.leaveNote()
  expect(notesIn(site)).toHaveLength(1)
})

test("nothing is told as long as somebody can come back to the page", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  const next = await site.open()
  expect(await heard(next)).toEqual([])
  await page.end()
  expect(await heard(next)).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
test("nothing is told of a page to which somebody has come back", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  const next = await site.open()
  page.changes.back()
  await page.end()
  expect(await heard(next)).toEqual([])
})
test("when the next page ends before it could tell it, the one after it does, though the volume has later changes", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  const next = await site.open()
  await next.end()
  await page.end()
  expect(await heard(next)).toEqual([])
  expect(await heard(await site.open())).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
test("of two pages that wait for the same one, only one tells it", async () => {
  const { site, page } = await changed()
  page.changes.leaveNote()
  const pages = [await site.open(), await site.open()]
  await page.end()
  expect((await Promise.all(pages.map(heard))).flat()).toEqual([loss()])
})
test("a page that has the workspace already hears it too", async () => {
  const { site, page } = await changed()
  // This one has given its file away, and the other one goes on with the volume.
  page.giveAway()
  const other = await site.open()
  expect(await heard(other)).toEqual([])
  await page.close()
  other.hearAll()
  expect(await heard(other)).toEqual([loss()])
})
test("a page that has given its file away says nothing of others until it has it again", async () => {
  const site = new Site()
  setFileTime(SAVED_AT)
  const page = await site.open()
  page.giveAway()
  const other = await site.begin()
  other.changes.started()
  setFileTime(CHANGED_AT)
  other.change("/last")
  setSystemTime(CLOSED_AT)
  other.changes.leaveNote()
  page.hearAll()
  await other.end()
  // The other one's disk Worker could have saved it after all.
  expect(await heard(page)).toEqual([])
  page.takeBack()
  page.changes.reopened()
  // It has not looked at the volume again, and only knows what was there when it was opened itself.
  expect(await heard(page)).toEqual([loss(0)])
})
test("what a page had that gave its file away before anything was ever saved is told, though others have made the volume meanwhile", async () => {
  const site = new Site()
  const page = await site.begin()
  page.changes.started()
  page.change("/last")
  page.giveAway()
  await (await site.open()).close()
  const other = await site.open()
  setSystemTime(CLOSED_AT)
  await page.close()
  other.hearAll()
  expect(await heard(other)).toEqual([loss(0)])
})
test.each([
  ["has given its file away", FileState.CLOSED],
  ["leaves the line for it", FileState.LEAVING],
  ["is in line for it once more", FileState.RETURNING],
])(
  "a page that %s knows that nobody saves its changes, whatever others write",
  async (_, state) => {
    const { site, page } = await changed()
    page.giveAway(state)
    await (await site.open()).end()
    await page.close()
    expect(await heard(await site.open())).toEqual([loss()])
  },
)
test.each([
  ["had given its file away", FileState.CLOSED],
  ["left the line for it", FileState.LEAVING],
  ["was in line for it once more", FileState.RETURNING],
])(
  "what a page noted that %s is missing, also when somebody else saves only then and ends without a word",
  async (_, state) => {
    const { site, page } = await changed()
    page.giveAway(state)
    page.changes.leaveNote()
    const other = await site.begin()
    other.change("/start")
    other.save()
    await page.end()
    const next = await site.open()
    expect(next.has("/last")).toBe(false)
    expect(await heard(next)).toEqual([loss()])
  },
)
test("a page that has saved nothing itself knows since when its changes are missing, though others have saved more", async () => {
  const site = new Site()
  setFileTime(SAVED_AT)
  await (await site.open()).end()
  const page = await site.begin()
  page.changes.started()
  setFileTime(CHANGED_AT)
  page.change("/last")
  page.giveAway()
  await (await site.open()).end()
  setSystemTime(CLOSED_AT)
  await page.close()
  expect(await heard(await site.open())).toEqual([loss()])
})
test("what a page without its file has changed is told, also when another page has changed the volume at the same time, once the clock was set back", async () => {
  const { site, page } = await changed()
  page.giveAway()
  setFileTime(SAVED_AT)
  const other = await site.begin()
  setFileTime(CHANGED_AT)
  other.change("/other")
  other.save()
  // It ends before there is a note that it could look at.
  await other.end()
  setSystemTime(CLOSED_AT)
  page.changes.leaveNote()
  const [[, note]] = Array.from(site.storage.entries) as [[string, string]]
  expect(JSON.parse(note).last).toBe(String(nsAt(other.w, Head.LATEST_SAVED)))
  await page.end()
  expect(await heard(await site.open())).toEqual([loss()])
})
/** The last change of all, which no start keeps. */
const LATER: Readonly<Record<string, (page: Page) => void>> = {
  "in /tmp": (page) => page.create("/tmp/later"),
  "in a file whose name is gone": (page) => page.writeNameless("/tmp/later", false),
  "in a file that is gone": (page) => page.writeNameless("/tmp/later", true),
  "in a volume in memory": (page) => page.create("/m/later"),
}
test.each(
  Object.keys(LATER).flatMap((where) => [
    [where, FileState.LEAVING] as const,
    [where, FileState.RETURNING] as const,
  ]),
)(
  "a save that comes through after all is no loss, though the last change of all was %s. The file was on its way: %p",
  async (where, state) => {
    const { site, page } = await changed({ prepare: (page) => page.mountMemory("/m") })
    LATER[where]!(page)
    page.giveAway(state)
    page.changes.leaveNote()
    page.save()
    await page.end()
    const next = await site.open()
    expect(next.has("/last")).toBe(true)
    expect(await heard(next)).toEqual([])
  },
)
test.each([
  ["leaves the line for its file", FileState.LEAVING, true],
  ["leaves the line for its file", FileState.LEAVING, false],
  ["is in line for its file once more", FileState.RETURNING, true],
  ["is in line for its file once more", FileState.RETURNING, false],
])(
  "a page that %s (%p) may still get it, and save. It is told of only if it doesn't: %p",
  async (_, state, isSaved) => {
    const { site, page } = await changed()
    // Each start empties that, but a save has it.
    page.create("/tmp/later")
    page.giveAway(state)
    page.changes.leaveNote()
    if (isSaved) page.save()
    await page.end()
    const next = await site.open()
    expect(next.has("/last")).toBe(isSaved)
    expect(await heard(next)).toEqual(isSaved ? [] : [loss()])
    expect(notesIn(site)).toEqual([])
  },
)

/** It fails, or finds that somebody else has written to the volume, or its file ends again and again. */
const ENDS = [FileState.OPEN, FileState.CHANGED, FileState.BROKEN]
test.each(ENDS)(
  "a page that is left has no time to tell its app that its disk has ended in the last save (%p). The next page tells what is lost",
  async (why) => {
    const { site, page } = await changed()
    page.changes.leaveNote()
    page.endDisk(why)
    page.changes.leaveNote()
    await page.end()
    expect(await heard(await site.open())).toEqual([loss()])
    expect(notesIn(site)).toEqual([])
  },
)
test.each(ENDS)(
  "the note from the beginning of the last save isn't taken away after it, when the disk has ended in it (%p)",
  async (why) => {
    const { site, page } = await changed()
    const { storage } = site
    const written: string[] = []
    storage.beforeWriting = (key) => void written.push(key)
    // The disk Worker ends while the page waits for it.
    storage.onChange = () => {
      storage.onChange = () => {}
      page.endDisk(why)
    }
    leave(page)
    expect(written).toHaveLength(2)
    expect(notesIn(site)).toEqual(written.slice(1))
    // It is told also when others have saved more before somebody looks.
    const other = await site.begin()
    other.change("/start")
    other.save()
    await page.end()
    expect(await heard(await site.open())).toEqual([loss()])
  },
)
test.each([
  ...ENDS.map((why) => [why, "has ended"] as const),
  [FileState.CHANGED, "has only said why it ends"] as const,
  [FileState.BROKEN, "has only said why it ends"] as const,
])(
  "that is told also when somebody else has saved more (%p). The disk Worker %s when the page looks",
  async (why, how) => {
    const { site, page } = await changed()
    if (how === "has ended") page.endDisk(why)
    else page.beginDiskEnd(why)
    const other = await site.begin()
    other.change("/start")
    other.save()
    page.changes.leaveNote()
    await page.end()
    expect(await heard(await site.open())).toEqual([loss()])
  },
)
test.each(ENDS)(
  "a disk that ends (%p) just after its last save has reached the volume has lost nothing",
  async (why) => {
    const { site, page } = await changed()
    const { w } = page
    const before = w.slice(Head.LATEST_SAVED, Head.LATEST_SAVED + 2)
    page.save()
    w.set(before, Head.LATEST_SAVED)
    w[Head.COMMITTING] = Flag.UP
    page.endDisk(why)
    page.changes.leaveNote()
    expect(notesIn(site)).toHaveLength(1)
    await page.end()
    expect(await heard(await site.open())).toEqual([])
  },
)
test.each(ENDS)(
  "an app that has heard that its volume is lost (%p) doesn't hear once more, from the next page, what was not saved",
  async (why) => {
    const { site, page } = await changed()
    page.changes.leaveNote()
    page.endDisk(why)
    page.changes.leaveNote()
    expect(notesIn(site)).toHaveLength(1)
    page.tellApp()
    expect(notesIn(site)).toEqual([])
    page.changes.leaveNote()
    expect(notesIn(site)).toEqual([])
  },
)
test("a page left during disposal still reports a disk that ends in the last save", async () => {
  const { site, page } = await changed()
  page.changes.end()
  site.storage.onChange = () => {
    site.storage.onChange = () => {}
    page.endDisk()
  }
  leave(page)
  await page.end()
  expect(await heard(await site.open())).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
test("a page whose site was cleared leaves no note", async () => {
  const { site, page } = await changed()
  page.endDisk(FileState.CLEARED)
  page.changes.leaveNote()
  expect(notesIn(site)).toEqual([])
})
test("a page that takes its note away just before another one marks it leaves no mark behind", async () => {
  const { site, page } = await changed()
  page.giveAway()
  page.changes.leaveNote()
  const { storage } = site
  storage.beforeWriting = () => {
    storage.beforeWriting = () => {}
    page.changes.leaveNote()
  }
  const other = await site.open()
  other.hearAll()
  await page.end()
  expect(await heard(other)).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
test("a site that was cleared has lost nothing that anybody has to tell", async () => {
  const { site, page } = await changed()
  await page.close()
  expect(await heard(await site.open({ file: new MemoryFile() }))).toEqual([])
  expect(notesIn(site)).toEqual([])
})
test("a volume that was never saved is told as a loss of everything", async () => {
  const site = new Site()
  const page = await site.begin({ file: new MemoryFile() })
  page.changes.started()
  setFileTime(CHANGED_AT)
  page.change("/first")
  setSystemTime(CLOSED_AT)
  await page.close()
  const next = await site.begin()
  next.changes.look()
  expect(await heard(next)).toEqual([loss(0)])
  expect(String((await heard(next))[0])).toContain("had not saved its changes")
})
test("notes of another workspace stay where they are", async () => {
  const { site, page } = await changed()
  await page.close()
  const [note] = notesIn(site)
  expect(await heard(await site.open({ name: "other", file: new MemoryFile() }))).toEqual([])
  expect(notesIn(site)).toEqual([note!])
})
test("with a clock that was set back, a loss doesn't begin after it has ended", async () => {
  const { site, page } = await changed()
  setSystemTime(CLOSED_AT - DAY_MS)
  await page.close()
  expect(await heard(await site.open())).toEqual([loss(CLOSED_AT - DAY_MS, CLOSED_AT - DAY_MS)])
})

test.each(["length", "key", "getItem", "setItem", "removeItem"] as const)(
  "a browser that refuses `%s` stops nothing",
  async (call) => {
    const { site, page } = await changed()
    await page.close()
    site.storage.refused = [call]
    const next = await site.open()
    next.change("/later")
    next.changes.leaveNote()
    next.changes.back()
    next.changes.end()
  },
)
test.each([
  ["has none", () => null],
  [
    "forbids it",
    () => {
      throw new DOMException("no", "SecurityError")
    },
  ],
])(
  "a page to which the browser gives no `localStorage` because it %s goes on without",
  async (_, storage) => {
    const { page } = await changed({ storage })
    page.changes.leaveNote()
    page.changes.back()
    expect(await heard(page)).toEqual([])
  },
)
/** More than a `Date` can hold. */
const NO_TIME = 1e300
const noteWith =
  (part: object) =>
  (note: string): string =>
    JSON.stringify({ ...JSON.parse(note), ...part })
test.each<[string, (note: string) => string]>([
  ["nothing", () => ""],
  ["an empty object", () => "{}"],
  ["null", () => "null"],
  ["no JSON", () => "no JSON"],
  ["a word for the last change", noteWith({ last: "x" })],
  ["no time at which it was left", noteWith({ left: NO_TIME })],
  ["a word for the time at which it was left", noteWith({ left: "2026" })],
  ["no time until which all is saved", noteWith({ since: NO_TIME })],
])("a note that nobody can read, with %s, goes away", async (_, change) => {
  const { site, page } = await changed()
  // So the note's own time would count.
  page.giveAway()
  await page.close()
  const [[note, text]] = Array.from(site.storage.entries) as [[string, string]]
  site.storage.entries.set(note, change(text))
  expect(await heard(await site.open())).toEqual([])
  expect(notesIn(site)).toEqual([])
})
test("a mark that is no time doesn't count, and the note does", async () => {
  const { site, page } = await changed()
  await page.close()
  const [note] = notesIn(site)
  site.storage.entries.set(note!.replace("waffle-unsaved:", "waffle-missing:"), String(NO_TIME))
  expect(await heard(await site.open())).toEqual([loss()])
  expect(notesIn(site)).toEqual([])
})
