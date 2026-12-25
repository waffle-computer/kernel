import { afterEach, expect, setSystemTime, test } from "bun:test"
import { type SignBook, SiteSign, youthLeft } from "../../../store/disk/site-sign.ts"
import { oldSign, PlayedDatabases } from "./played-databases.ts"

const NEVER = new Promise<never>(() => {})
/** By then a clear is over that was under way before. */
const CLEAR_MOST_MS = 20_000
afterEach(() => void setSystemTime())
const later = (ms: number): void => void setSystemTime(Date.now() + ms)

const found = async (databases: PlayedDatabases): Promise<SiteSign> => {
  const sign = await SiteSign.find(databases)
  expect(sign).toBeDefined()
  return sign!
}
/** Whether nothing has happened, and whether everything is still there. */
const says = async (sign: SiteSign): Promise<boolean[]> => [
  await sign.isUnbroken(),
  await sign.isKept(),
]

test("while nothing happens, all looks go through one connection", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  for (let i = 0; i < 3; i++) {
    expect(await says(sign)).toEqual([true, true])
    // The disk Worker may sleep from here on, and could end none.
    expect(databases.unfinished).toBe(0)
  }
  expect([databases.opens, databases.connected]).toEqual([1, 1])
})

test("a sign that was made just now is not trusted until a clear from before it must be over, and then after one more look", async () => {
  const databases = new PlayedDatabases()
  databases.sign = undefined
  // Whoever comes a moment later finds it, and knows no more about it than the one who made it.
  const signs = [await found(databases), await found(databases)]
  for (const sign of signs)
    for (const ms of [0, CLEAR_MOST_MS - 1000]) {
      later(ms)
      expect(await says(sign)).toEqual([false, true])
      expect(await says(sign)).toEqual([false, true])
      setSystemTime()
    }
  later(CLEAR_MOST_MS)
  for (const sign of signs) {
    expect(await says(sign)).toEqual([false, true])
    expect(await says(sign)).toEqual([true, true])
  }
  expect([databases.connected, databases.unfinished]).toEqual([2, 0])
})
test.each([0, CLEAR_MOST_MS])(
  "a sign that a clear takes away at its end, without ending a connection, is missed %i ms later",
  async (ms) => {
    const databases = new PlayedDatabases()
    databases.sign = undefined
    const sign = await found(databases)
    databases.sign = undefined
    later(ms)
    expect(await says(sign)).toEqual([false, false])
    expect(await says(sign)).toEqual([false, false])
  },
)
test("a clock that was set back keeps no sign young for longer than a clear can take", () => {
  expect(youthLeft({ madeAt: Date.now() + 1e9 })).toBe(CLEAR_MOST_MS)
  expect(youthLeft({ madeAt: 0 })).toBe(0)
})

test("a restart of the browser's storage is no clear, and only the first look sees it", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.ends()
  databases.failures = 2
  expect(await says(sign)).toEqual([false, true])
  expect(await says(sign)).toEqual([true, true])
  expect(databases.connected).toBe(1)
})

test.each([
  { what: "nobody came after it", next: undefined },
  { what: "a new page came at once", next: oldSign("made by a new page") },
])("a clear is seen for ever, also when $what", async ({ next }) => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.clears()
  databases.sign = next
  expect(await says(sign)).toEqual([false, false])
  expect(await says(sign)).toEqual([false, false])
})

test("a clear that ends the first look is over at the next one", async () => {
  const databases = new PlayedDatabases()
  databases.failures = 2
  expect(await says(await found(databases))).toEqual([true, true])
})

test("a clear during a look is seen at once, though Firefox never answers that look", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.ready = NEVER
  const looking = sign.isUnbroken()
  databases.clears()
  databases.ready = Promise.resolve()
  expect([await looking, await sign.isKept()]).toEqual([false, false])
})

test("two who look at once open the database once", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.ends()
  expect(await Promise.all([sign.isKept(), sign.isKept()])).toEqual([true, true])
  expect([databases.opens, databases.connected]).toEqual([2, 1])
})

const TROUBLES: Record<string, (databases: PlayedDatabases) => void> = {
  "always fail": (databases) => void (databases.failures = Infinity),
  "never answer": (databases) => void (databases.ready = NEVER),
}
test.each(Object.entries(TROUBLES))(
  "databases that %s hold up a start only for a moment, and then there is no sign",
  async (_, trouble) => {
    const databases = new PlayedDatabases()
    trouble(databases)
    expect(await SiteSign.find(databases)).toBeUndefined()
  },
)

/** So long a sign is looked for in these tests. */
const MOST_MS = 30
const gone = (): Promise<never> => Promise.reject(new Error("ended"))
test.each([
  { what: "always fail", open: gone, read: gone },
  { what: "never open", open: () => NEVER, read: gone },
  { what: "never answer a request", open: gone, read: () => NEVER },
])(
  "databases that $what after a sign keep nobody waiting for long, and only the first time",
  async ({ open, read }) => {
    let calls = 0
    const counted = <T>(work: () => T): T => {
      calls++
      return work()
    }
    const book: SignBook = { read: () => counted(read), close: () => {} }
    const sign = new SiteSign(() => counted(open), book, oldSign("one"), MOST_MS)
    expect(await sign.isKept()).toBe(true)
    const before = calls
    expect(await says(sign)).toEqual([false, true])
    expect(calls).toBe(before)
  },
)

test("when a connection stays silent, nobody waits for another one as well", async () => {
  let opens = 0
  const book: SignBook = { read: () => NEVER, close: () => {} }
  const open = async (): Promise<SignBook> => {
    opens++
    return book
  }
  expect(await new SiteSign(open, book, oldSign("one"), MOST_MS).isKept()).toBe(true)
  expect(opens).toBe(0)
})

test("when the text is another one although nothing has ended, there is still only one connection", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.sign = oldSign("somebody has deleted the first one")
  expect(await says(sign)).toEqual([false, false])
  expect(databases.connected).toBe(1)
})

test("where there are no databases there is no sign", async () => {
  expect(await SiteSign.find()).toBeUndefined()
})
