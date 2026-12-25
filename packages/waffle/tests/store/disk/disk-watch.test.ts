import { expect, test } from "bun:test"
import { Head, layoutOf, SiteState } from "../../kernel/core.ts"
import { siteState } from "../../../store/disk/disk-hold.ts"
import { freeVolume, isVolumeWith, watchSite } from "../../../store/disk/disk-watch.ts"

/** What the browser has for the page's one database. It answers when the test lets it. */
class PlayedDatabases {
  /** What is in the database, or nothing while there is none. */
  text: unknown
  /** So many requests fail. */
  failures = 0
  opens = 0
  /** Requests wait for this. */
  ready: Promise<void> = Promise.resolve()
  private readonly connections = new Set<{ onclose: () => void }>()
  get isOpen(): boolean {
    return this.connections.size > 0
  }
  get open(): IDBFactory["open"] {
    return () => {
      this.opens++
      return this.request(() => this.connect()) as IDBOpenDBRequest
    }
  }
  /** Ends all connections, as the browser does when its storage starts again, and in a clear. */
  ends(): void {
    const ended = Array.from(this.connections)
    this.connections.clear()
    for (const connection of ended) connection.onclose()
  }
  clears(): void {
    this.text = undefined
    this.ends()
  }
  private request<T>(work: () => T): IDBRequest<T> {
    const request = {
      result: undefined as T,
      error: new DOMException("not now", "UnknownError"),
      onsuccess: () => {},
      onerror: () => {},
      onupgradeneeded: () => {},
    }
    void this.ready.then(() => {
      if (this.failures-- > 0) return request.onerror()
      request.result = work()
      if (this.text === undefined) request.onupgradeneeded()
      request.onsuccess()
    })
    return request as unknown as IDBRequest<T>
  }
  private connect(): IDBDatabase {
    const store = {
      put: (text: unknown) => void (this.text = text),
      get: () => this.request(() => this.text),
    }
    const connection = {
      onclose: () => {},
      close: () => void this.connections.delete(connection),
      createObjectStore: () => store,
      transaction: () => ({ objectStore: () => store }),
    }
    this.connections.add(connection)
    return connection as unknown as IDBDatabase
  }
}
const tables = (): Int32Array =>
  new Int32Array(
    new SharedArrayBuffer(layoutOf({ inodes: 16, dentries: 32, handles: 4, pages: 4 }).bytes),
  )

/** What the page has told the disk Worker, once nothing is under way any more. */
const told = (w: Int32Array) => [siteState(w), w[Head.FILE_DOUBTS]]

test("a page that ends before the browser has opened its database leaves none open", async () => {
  const databases = new PlayedDatabases()
  const late = Promise.withResolvers<void>()
  databases.ready = late.promise
  const page = new AbortController()
  const watching = watchSite(tables(), page.signal, databases)
  page.abort()
  late.resolve()
  await watching
  expect([databases.opens, databases.isOpen]).toEqual([1, false])
})

test("one database is open until the page ends", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  await watchSite(w, page.signal, databases)
  expect([databases.isOpen, ...told(w)]).toEqual([true, SiteState.KEPT, 0])
  databases.ends()
  await Bun.sleep(1)
  expect(databases.isOpen).toBe(true)
  page.abort()
  expect([databases.isOpen, databases.opens]).toEqual([false, 2])
})

test.each([
  { what: "the browser's storage starts again", ends: "ends", means: SiteState.KEPT },
  { what: "the site's data is cleared", ends: "clears", means: SiteState.CLEARED },
] as const)(
  "when $what, the disk Worker hears that the page is not sure, and then what it was",
  async ({ ends, means }) => {
    const databases = new PlayedDatabases()
    const page = new AbortController()
    const w = tables()
    await watchSite(w, page.signal, databases)
    const over = Promise.withResolvers<void>()
    databases.ready = over.promise
    databases.failures = 2
    databases[ends]()
    expect(told(w)).toEqual([SiteState.UNSURE, 1])
    over.resolve()
    while (siteState(w) === SiteState.UNSURE) await Bun.sleep(1)
    expect(told(w)).toEqual([means, 2])
    page.abort()
  },
)

test("when the page's first look at its database fails, the disk Worker waits for the next one and then asks for the file", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  databases.failures = 2
  const watching = watchSite(w, page.signal, databases)
  while (siteState(w) !== SiteState.UNSURE) await Bun.sleep(1)
  await watching
  expect(told(w)).toEqual([SiteState.KEPT, 2])
  databases.clears()
  while (siteState(w) !== SiteState.CLEARED) await Bun.sleep(1)
  page.abort()
  expect(databases.isOpen).toBe(false)
})

test("a page whose databases always fail waits for them only for a moment, and then the disk Worker asks for the file", async () => {
  const databases = new PlayedDatabases()
  const w = tables()
  databases.failures = Infinity
  const watching = watchSite(w, new AbortController().signal, databases)
  expect(await watching.catch((error: Error) => error.name)).toBe("UnknownError")
  expect(told(w)).toEqual([SiteState.KEPT, 2])
})

test("after a clear a page isn't misled by the database of a new page", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  await watchSite(w, page.signal, databases)
  databases.text = "made by a new page"
  databases.ends()
  while (siteState(w) === SiteState.UNSURE) await Bun.sleep(1)
  expect(siteState(w)).toBe(SiteState.CLEARED)
  page.abort()
})

test("a page that ends while it looks for its database stops looking", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  await watchSite(tables(), page.signal, databases)
  databases.failures = Infinity
  databases.ends()
  await Bun.sleep(20)
  page.abort()
  await Bun.sleep(100)
  const { opens } = databases
  await Bun.sleep(100)
  expect(databases.opens).toBe(opens)
})

test("where a page has no databases there is no such sign, and whoever starts it hears that like any other failure", async () => {
  const watching = watchSite(tables(), new AbortController().signal)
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
  expect(await isVolumeWith("one", "mine", locks)).toBe(false)
  await freeVolume("one", "mine", locks)
  expect(taken).toEqual([])
})
test("who has a volume is asked again when the browser gives no answer", async () => {
  const { locks } = lockManager([
    { name: LIFE, clientId: "a" },
    { name: VOLUME, clientId: "a" },
  ])
  let asked = 0
  const query = async (): Promise<LockManagerSnapshot> => {
    if (asked++ === 0) throw new DOMException("the page was suspended", "AbortError")
    return locks.query()
  }
  expect(await isVolumeWith("one", "mine", { query })).toBe(true)
  expect(asked).toBe(2)
})
