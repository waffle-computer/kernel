import { afterEach, expect, setSystemTime, test } from "bun:test"
import { Head, layoutOf } from "../../../kernel/tables/store.ts"
import { freeVolume, isVolumeWith, watchSite } from "../../../store/disk/disk-watch.ts"
import { PlayedDatabases } from "./played-databases.ts"
import { playTime } from "./played-time.ts"
import type { Sign } from "../../../store/disk/site-sign.ts"

const tables = (): Int32Array =>
  new Int32Array(
    new SharedArrayBuffer(layoutOf({ inodes: 16, dentries: 32, handles: 4, pages: 4 }).bytes),
  )

/** Shorter than any pause between two looks that follow each other for long. */
const LOOK_MS = 100
/** So often the page has told the disk Worker to look whether the file is still the site's. */
const doubts = (w: Int32Array): number => w[Head.FILE_DOUBTS]!
/** What the clock says where a test sets it. */
const NOW = 1_800_000_000_000
/** Made while a clear could be under way. That takes 20 s at most, and so much of them is left. */
const YOUTH_MS = 1000
const youngSign: Sign = { text: "young", madeAt: NOW - 20_000 + YOUTH_MS }
/** The played databases have answered by then. */
const ANSWER_MS = 10
afterEach(() => void setSystemTime())

test("a page that ends before the browser has opened its database leaves none open", async () => {
  const databases = new PlayedDatabases()
  const late = Promise.withResolvers<void>()
  databases.ready = late.promise
  const page = new AbortController()
  const watching = watchSite(tables(), page.signal, databases)
  page.abort()
  late.resolve()
  await watching
  expect([databases.opens, databases.connected]).toEqual([1, 0])
})

test("the disk Worker hears once that the page looks from now on, and then each time that the browser ends its connection", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  const late = Promise.withResolvers<void>()
  databases.ready = late.promise
  const watching = watchSite(w, page.signal, databases)
  // Only a look after the page's first one covers all that came before.
  expect(doubts(w)).toBe(0)
  late.resolve()
  await watching
  expect([databases.connected, doubts(w)]).toEqual([1, 1])
  for (const count of [2, 3]) {
    databases.failures = 2
    databases.ends()
    expect(doubts(w)).toBe(count)
    while (databases.connected === 0 || databases.unfinished > 0) await Bun.sleep(1)
    expect([databases.connected, doubts(w)]).toEqual([1, count])
  }
  page.abort()
  expect(databases.connected).toBe(0)
})

test("after a clear the page makes no database again, and has told the disk Worker", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  await watchSite(w, page.signal, databases)
  databases.lost = 1
  databases.clears()
  expect(doubts(w)).toBe(2)
  while (databases.answered === 0) await Bun.sleep(1)
  await Bun.sleep(LOOK_MS)
  expect([databases.opens, databases.connected, databases.sign]).toEqual([1, 0, undefined])
  page.abort()
})

test("a connection that ends before the page has read what is in it is a sign too", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  const watching = watchSite(w, page.signal, databases)
  while (databases.unfinished === 0) await Promise.resolve()
  databases.ends()
  await watching
  // For the end, for the next look, and after that one.
  expect([databases.connected, doubts(w)]).toEqual([1, 3])
  page.abort()
})

test("while a clear may still take the new sign away without a word, the disk Worker looks once more when that is over", async () => {
  using time = playTime()
  setSystemTime(NOW)
  const databases = new PlayedDatabases()
  databases.sign = youngSign
  const page = new AbortController()
  const w = tables()
  const watching = watchSite(w, page.signal, databases)
  await time.pass(ANSWER_MS)
  await watching
  expect(doubts(w)).toBe(1)
  await time.pass(YOUTH_MS - 2 * ANSWER_MS)
  expect(doubts(w)).toBe(1)
  await time.pass(2 * ANSWER_MS)
  expect(doubts(w)).toBe(2)
  await time.pass(YOUTH_MS)
  expect(doubts(w)).toBe(2)
  page.abort()
})

test.each([{ when: "while it looks for its database" }, { when: "later", isLater: true }])(
  "a page that ends $when leaves no look for a new sign behind",
  async ({ isLater = false }) => {
    using time = playTime()
    setSystemTime(NOW)
    const databases = new PlayedDatabases()
    databases.sign = youngSign
    const page = new AbortController()
    const w = tables()
    const watching = watchSite(w, page.signal, databases)
    if (isLater) await time.pass(ANSWER_MS)
    page.abort()
    await time.pass(ANSWER_MS)
    await watching
    await time.pass(2 * YOUTH_MS)
    expect(doubts(w)).toBe(1)
  },
)

test("a first look that fails is a sign too, and there is another once the next one works", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  databases.failures = 2
  await watchSite(w, page.signal, databases)
  expect([databases.connected, doubts(w)]).toEqual([1, 2])
  page.abort()
})

/** The page tells a sleeping Worker to look this often while Firefox owes it an answer. */
const WAKE_MS = 500
test.each([
  { when: "opening the database", listing: false },
  { when: "listing databases after a close", listing: true },
])(
  "a clear can start after the disk Worker goes back to sleep while the page is $when",
  async ({ listing }) => {
    using time = playTime()
    const databases = new PlayedDatabases()
    const page = new AbortController()
    const w = tables()
    const cleared = Promise.withResolvers<void>()
    if (!listing) databases.ready = cleared.promise
    const watching = watchSite(w, page.signal, databases)
    await time.pass(ANSWER_MS)
    if (listing) {
      databases.ready = cleared.promise
      databases.ends()
    }
    const before = doubts(w)
    await time.pass(WAKE_MS)
    expect(doubts(w) - before).toBe(1)
    // The Worker went back to sleep before the clear began. Firefox needs another answer from it.
    await time.pass(WAKE_MS)
    expect(doubts(w) - before).toBe(2)
    cleared.resolve()
    await time.pass(ANSWER_MS)
    await watching
    const after = doubts(w)
    expect(databases.connected).toBe(1)
    await time.pass(2 * WAKE_MS)
    expect(doubts(w)).toBe(after)
    page.abort()
  },
)

test("the page stops waking the disk Worker even if its open never answers", async () => {
  using time = playTime()
  const databases = new PlayedDatabases()
  databases.ready = new Promise(() => {})
  const page = new AbortController()
  const w = tables()
  void watchSite(w, page.signal, databases)
  page.abort()
  await time.pass(2 * WAKE_MS)
  expect(doubts(w)).toBe(0)
})

test("once the page has its database, the disk Worker isn't woken up as if that had taken long", async () => {
  const page = new AbortController()
  const w = tables()
  await watchSite(w, page.signal, new PlayedDatabases())
  await Bun.sleep(600)
  expect(doubts(w)).toBe(1)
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

test("a page goes on looking for its database for as long as a clear or other trouble keeps it away", async () => {
  const databases = new PlayedDatabases()
  const page = new AbortController()
  const w = tables()
  await watchSite(w, page.signal, databases)
  using time = playTime()
  databases.failures = Infinity
  databases.ends()
  await time.pass(60_000)
  expect(databases.connected).toBe(0)
  databases.failures = 0
  await time.pass(1000)
  expect(databases.connected).toBe(1)
  // A wake can still be due while the last listing is pending.
  const before = doubts(w)
  await time.pass(2 * WAKE_MS)
  expect(doubts(w)).toBe(before)
  // It hears of the next clear too.
  databases.ends()
  expect(doubts(w) - before).toBe(1)
  page.abort()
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
test("a volume's lock is taken away from the page's own disk Worker, and then the one that others wait for", async () => {
  const { taken, locks } = lockManager([
    { name: "disk:other", clientId: "b" },
    { name: "turn:other", clientId: "b" },
    { name: LIFE, clientId: "a" },
    { name: "turn:mine", clientId: "a" },
    { name: VOLUME, clientId: "a" },
  ])
  await freeVolume("one", "mine", locks)
  expect(taken).toEqual([VOLUME, "turn:mine"])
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
