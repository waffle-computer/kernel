import { expect, test } from "bun:test"
import { Head, layoutOf } from "../../kernel/core.ts"
import { freeVolume, watchSite } from "../../../store/disk/disk-watch.ts"

/** A database that the browser opens when the test says so. */
class LateDatabase {
  isOpen = false
  onsuccess: () => void = () => {}
  onupgradeneeded: () => void = () => {}
  readonly result = {
    onclose: () => {},
    close: () => void (this.isOpen = false),
  }
  open(): IDBOpenDBRequest {
    return this as unknown as IDBOpenDBRequest
  }
  comes(): void {
    this.isOpen = true
    this.onsuccess()
  }
}
const nothing = (): void => {}
const tables = (): Int32Array =>
  new Int32Array(
    new SharedArrayBuffer(layoutOf({ inodes: 16, dentries: 32, handles: 4, pages: 4 }).bytes),
  )

test("a page that ends before the browser has opened its database leaves none open", async () => {
  const database = new LateDatabase()
  const page = new AbortController()
  const watching = watchSite(tables(), page.signal, nothing, database)
  page.abort()
  database.comes()
  await watching
  expect(database.isOpen).toBe(false)
})

test("the database is open until the page ends, and its end in between is a doubt about the file", async () => {
  const database = new LateDatabase()
  const page = new AbortController()
  const w = tables()
  const watching = watchSite(w, page.signal, nothing, database)
  database.comes()
  await watching
  expect([database.isOpen, w[Head.FILE_DOUBTS]]).toEqual([true, 0])
  database.result.onclose()
  expect(w[Head.FILE_DOUBTS]).toBe(1)
  page.abort()
  expect(database.isOpen).toBe(false)
})

test("a new database is filled before anybody gets it, and one that was there is not", async () => {
  for (const isNew of [true, false]) {
    const database = new LateDatabase()
    const filled: unknown[] = []
    const fill = (site: IDBDatabase): void => void filled.push(site)
    const watching = watchSite(tables(), new AbortController().signal, fill, database)
    if (isNew) database.onupgradeneeded()
    database.comes()
    const site: unknown = await watching
    expect(site).toBe(database.result)
    expect(filled).toEqual(isNew ? [site] : [])
  }
})

test("where a page has no databases there is no such sign, and whoever starts it hears that like any other failure", async () => {
  const watching = watchSite(tables(), new AbortController().signal, nothing)
  expect(await watching.catch((error: unknown) => String(error))).toContain("indexedDB")
})

const VOLUME = "volume:one"
const LIFE = "disk:mine"
/** What the browser says of its locks, and whose it was asked to take away. */
function lockManager(held: readonly LockInfo[]) {
  const taken: string[] = []
  const request = async (name: string, { steal }: LockOptions, use: () => unknown) => {
    if (steal) taken.push(name)
    return use()
  }
  const query = async (): Promise<LockManagerSnapshot> => ({ held: held.slice() })
  return { taken, locks: { query, request } as unknown as LockManager }
}
test("a volume's lock is taken away from the page's own disk Worker", async () => {
  const { taken, locks } = lockManager([
    { name: "disk:other", clientId: "b" },
    { name: LIFE, clientId: "a" },
    { name: VOLUME, clientId: "a" },
  ])
  await freeVolume("one", "mine", locks)
  expect(taken).toEqual([VOLUME])
})
test.each([
  {
    what: "another owner",
    held: [
      { name: LIFE, clientId: "a" },
      { name: VOLUME, clientId: "b" },
    ],
  },
  { what: "another owner, and the Worker is gone", held: [{ name: VOLUME, clientId: "b" }] },
  { what: "nobody", held: [{ name: LIFE, clientId: "a" }] },
  { what: "nobody, and the Worker is gone", held: [] },
])("it is left alone when it belongs to $what", async ({ held }) => {
  const { taken, locks } = lockManager(held)
  await freeVolume("one", "mine", locks)
  expect(taken).toEqual([])
})
