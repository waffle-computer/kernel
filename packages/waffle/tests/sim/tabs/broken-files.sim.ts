/** Which question for a file has broken the site's files in Chromium, whether anybody could have known better, and what a tab remembers. */
import { expect, test } from "bun:test"
import type { Directory, SiteStorage } from "../../../store/disk/disk-file.ts"
import { OpfsClient, Origin } from "../engine.ts"
import type { Page } from "./browser/browser.ts"
import { type Reach, storageOf } from "./browser/files.ts"
import { type PageProgram, Tab } from "./tab.ts"

const FILE = "volume"
interface Openable {
  createSyncAccessHandle(): Promise<unknown>
}
/** What the client does with a folder that it has. Each asks the browser once. */
const QUESTIONS = {
  "for a file to make": (folder: Directory) => () => folder.getFileHandle(FILE, { create: true }),
  "to remove a file": (folder: Directory) => () => folder.removeEntry(FILE),
  "for a file to open": async (folder: Directory) => {
    const entry = (await folder.getFileHandle(FILE, { create: true })) as Openable
    return () => entry.createSyncAccessHandle()
  },
} as const
type Prepare = (typeof QUESTIONS)[keyof typeof QUESTIONS]
const nothing = (): void => {}
const reachOf = (origin: Origin, name: string, reach: Partial<Reach>): Reach => ({
  origin,
  client: new OpfsClient(name),
  answer: () => Promise.resolve(),
  breaks: nothing,
  deletes: nothing,
  refused: nothing,
  opened: nothing,
  closed: nothing,
  writes: nothing,
  ...reach,
})

/** For each question that has broken the files, whether it was asked in time. */
async function breaksOf(prepare: Prepare, before: number, meanwhile: number): Promise<boolean[]> {
  const origin = new Origin()
  const breaks: boolean[] = []
  let answer = Promise.resolve()
  const reach = { answer: () => answer, breaks: (isInTime: boolean) => void breaks.push(isInTime) }
  const storage = storageOf(reachOf(origin, "disk", reach)) as SiteStorage
  const ask = await prepare(await storage.getDirectory())
  const clear = (times: number): void => {
    for (let time = 0; time < times; time++) origin.clearSiteData()
  }
  clear(before)
  const { promise, resolve } = Promise.withResolvers<void>()
  answer = promise
  const asking = Promise.allSettled([ask()])
  clear(meanwhile)
  resolve()
  await asking
  // Once they are broken, no other question breaks them.
  await Promise.allSettled([ask()])
  expect(origin.opfs.originBroken).toBe(breaks.length > 0)
  return breaks
}

for (const [what, prepare] of Object.entries(QUESTIONS)) {
  test(`no clear: a question ${what} breaks nothing`, async () => {
    expect(await breaksOf(prepare, 0, 0)).toEqual([])
  })
  test(`a question ${what} was asked in time if the clear came before its answer`, async () => {
    expect(await breaksOf(prepare, 0, 1)).toEqual([true])
  })
  test(`a question ${what} after a clear came too late, also if another clear comes before its answer`, async () => {
    expect(await breaksOf(prepare, 1, 0)).toEqual([false])
    expect(await breaksOf(prepare, 1, 1)).toEqual([false])
  })
}

test("a question after a clear deletes what a new tab has made, and breaks nothing", async () => {
  const origin = new Origin()
  const told: string[] = []
  const reach = {
    breaks: () => void told.push("breaks"),
    deletes: (isInTime: boolean) => void told.push(isInTime ? "deletes in time" : "deletes late"),
  }
  const old = await (storageOf(reachOf(origin, "old", reach)) as SiteStorage).getDirectory()
  origin.clearSiteData()
  const fresh = storageOf(reachOf(origin, "new", {})) as SiteStorage
  await (await fresh.getDirectory()).getFileHandle(FILE, { create: true })
  await Promise.allSettled([old.getFileHandle(FILE)])
  expect(told).toEqual(["deletes late"])
  expect(origin.opfs.originBroken).toBe(false)
})

test("a listing breaks the files of a new tab that has only asked for the folder", async () => {
  for (const isInTime of [true, false]) {
    const origin = new Origin()
    const breaks: boolean[] = []
    let answer = Promise.resolve()
    const reach = { answer: () => answer, breaks: (inTime: boolean) => void breaks.push(inTime) }
    const old = await (storageOf(reachOf(origin, "old", reach)) as SiteStorage).getDirectory()
    const { promise, resolve } = Promise.withResolvers<void>()
    answer = promise
    if (!isInTime) origin.clearSiteData()
    const listing = Array.fromAsync(old.keys())
    if (isInTime) origin.clearSiteData()
    await (storageOf(reachOf(origin, "new", {})) as SiteStorage).getDirectory()
    resolve()
    expect(await listing).toEqual([])
    expect(breaks).toEqual([isInTime])
  }
})

/** A tab whose first disk Worker the page has ended, and whose second one is `disk`. */
function tabWithDisk(): Tab {
  const workers = ["ended", "disk"].map((name) => ({ actor: { name } }))
  const page = { workers } as unknown as Page<PageProgram>
  return new Tab(page, { name: "a", parks: false, isNewer: false }, false, 0)
}
test("a tab that was refused its file by chance is excused", () => {
  const tab = tabWithDisk()
  expect(tab.isRefusedByChance).toBeUndefined()
  tab.isRefused("disk", true)
  expect(tab.isRefusedByChance).toBe(true)
})
test("a tab whose files were broken by a late question is not excused, whatever comes before or after that", () => {
  const tab = tabWithDisk()
  for (const isByChance of [true, false, true]) tab.isRefused("disk", isByChance)
  expect(tab.isRefusedByChance).toBe(false)
})
test("a tab remembers nothing of a disk Worker that it has replaced", () => {
  const tab = tabWithDisk()
  tab.isRefused("ended", true)
  expect(tab.isRefusedByChance).toBeUndefined()
})

test("Firefox keeps the same root but can refuse the old listing with no error", async () => {
  const origin = new Origin()
  const firefox = { refusesListing: () => true }
  const storage = storageOf(reachOf(origin, "disk", { firefox })) as SiteStorage
  const old = await storage.getDirectory()
  const file = (await old.getFileHandle(FILE, { create: true })) as Openable
  origin.clearKeepingLocks()
  const fresh = await storage.getDirectory()
  expect(await old.isSameEntry(fresh)).toBe(true)
  await fresh.getFileHandle("new", { create: true })
  const listing = await Promise.allSettled([Array.fromAsync(old.keys())])
  expect(listing).toEqual([{ status: "rejected", reason: undefined }])
  expect(await Array.fromAsync(fresh.keys())).toEqual(["new"])
  await expect(file.createSyncAccessHandle()).rejects.toMatchObject({ name: "NotFoundError" })
})
