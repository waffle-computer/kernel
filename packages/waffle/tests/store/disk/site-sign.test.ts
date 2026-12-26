import { afterEach, expect, setSystemTime, test } from "bun:test"
import { type Sign, type SignBook, SiteSign, youthLeft } from "../../../store/disk/site-sign.ts"
import { oldSign, PlayedDatabases } from "./played-databases.ts"

const NEVER = new Promise<never>(() => {})
/** By then a clear is over that was under way before. */
const CLEAR_MOST_MS = 20_000
afterEach(() => void setSystemTime())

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

test("a sign that was made just now is old only when a clear from before it must be over, also for whoever finds it", async () => {
  const databases = new PlayedDatabases()
  databases.sign = undefined
  const signs = [await found(databases), await found(databases)]
  for (const [ms, isOld] of [
    [0, false],
    [CLEAR_MOST_MS - 1000, false],
    [CLEAR_MOST_MS, true],
  ] as const) {
    setSystemTime(Date.now() + ms)
    expect(signs.map((sign) => sign.isOld)).toEqual([isOld, isOld])
    setSystemTime()
  }
  for (const sign of signs) expect(await says(sign)).toEqual([true, true])
})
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

test("after a clear nobody makes the database again, however often somebody asks", async () => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  databases.clears()
  for (let i = 0; i < 3; i++) expect(await sign.isKept()).toBe(false)
  expect([databases.opens, databases.sign]).toEqual([1, undefined])
})

test.each([
  { what: "a clear", happens: (databases: PlayedDatabases) => databases.clears(), isKept: false },
  { what: "a restart", happens: (databases: PlayedDatabases) => databases.ends(), isKept: true },
])("after $what the browser is asked again when it has lost a question", async (given) => {
  const databases = new PlayedDatabases()
  const sign = await found(databases)
  given.happens(databases)
  databases.lost = 2
  expect(await sign.isKept()).toBe(given.isKept)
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

/** What databases do while a page starts, and how that ends. */
const TROUBLES: Record<string, (databases: PlayedDatabases) => () => void> = {
  fail: (databases) => {
    databases.failures = Infinity
    return () => void (databases.failures = 0)
  },
  "don't answer": (databases) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    databases.ready = promise
    return resolve
  },
}
test.each(Object.entries(TROUBLES))(
  "databases that %s hold up a start only for a moment, and the sign counts as soon as it comes",
  async (_, trouble) => {
    const databases = new PlayedDatabases()
    const isOver = trouble(databases)
    const sign = await found(databases)
    expect(sign.isOld).toBe(false)
    const { looking } = sign
    expect(looking).toBeDefined()
    isOver()
    await looking
    expect([await says(sign), sign.isOld, sign.looking]).toEqual([[true, true], true, undefined])
    databases.clears()
    expect(await says(sign)).toEqual([false, false])
  },
)
test("whoever asks about the file right after the start waits for the first answer", async () => {
  const databases = new PlayedDatabases()
  const isOver = TROUBLES["don't answer"]!(databases)
  const sign = await found(databases)
  const asking = sign.isKept()
  isOver()
  expect([await asking, sign.isOld]).toEqual([true, true])
})

/** So long a sign is looked for in these tests. */
const MOST_MS = 30
test.each(Object.entries(TROUBLES))(
  "databases that %s for good are given up, and then nothing speaks for a clear",
  async (_, trouble) => {
    const databases = new PlayedDatabases()
    trouble(databases)
    const sign = (await SiteSign.find(databases, MOST_MS))!
    expect(sign.looking).toBeUndefined()
    expect([await says(sign), sign.isOld]).toEqual([[false, true], false])
  },
)
test("an answer that comes when nobody expects one any more still counts", async () => {
  const databases = new PlayedDatabases()
  const isOver = TROUBLES["don't answer"]!(databases)
  const sign = (await SiteSign.find(databases, MOST_MS))!
  expect([sign.looking, await sign.isKept(), sign.isOld]).toEqual([undefined, true, false])
  isOver()
  while (!sign.isOld) await Bun.sleep(1)
  expect(await says(sign)).toEqual([true, true])
  databases.clears()
  expect(await sign.isKept()).toBe(false)
})
test("nobody waits long for databases that stay silent, and only the first time", async () => {
  const databases = new PlayedDatabases()
  databases.ready = NEVER
  const sign = await found(databases)
  expect(await sign.isKept()).toBe(true)
  let turns = 0
  const counting = setInterval(() => turns++, 50)
  expect(await sign.isKept()).toBe(true)
  clearInterval(counting)
  expect(turns).toBeLessThanOrEqual(1)
  expect(sign.looking).toBeDefined()
})

test("a question without an answer may come from a clear, so the browser is listened to until that is over, and no longer", async () => {
  const databases = new PlayedDatabases()
  const isOver = TROUBLES["don't answer"]!(databases)
  const sign = (await SiteSign.find(databases, MOST_MS))!
  await sign.isKept()
  const { looking } = sign
  await Bun.sleep(MOST_MS / 2)
  const askedAt = performance.now()
  // It begins anew with each question.
  await sign.isKept()
  expect(sign.looking).toBe(looking)
  await looking
  expect([performance.now() - askedAt >= MOST_MS, sign.looking]).toEqual([true, undefined])
  isOver()
  while (!sign.isOld) await Bun.sleep(1)
  expect([await sign.isKept(), sign.looking]).toEqual([true, undefined])
})

test("the browser is also listened to beyond the end of the first look, if somebody asked shortly before that", async () => {
  const databases = new PlayedDatabases()
  databases.ready = NEVER
  // A little longer than a question waits.
  const mostMs = 1600
  const sign = (await SiteSign.find(databases, mostMs))!
  expect(await sign.isKept()).toBe(true)
  const askedAt = performance.now()
  await sign.looking
  expect(performance.now() - askedAt).toBeGreaterThan(mostMs / 2)
})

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
    const sign = new SiteSign(() => counted(open), { book, sign: oldSign("one") }, MOST_MS)
    expect(await sign.isKept()).toBe(true)
    expect(sign.looking).toBeDefined()
    const before = calls
    expect(await says(sign)).toEqual([false, true])
    expect(calls).toBe(before)
  },
)

test.each([
  { what: "nothing happens", happens: () => {}, isCleared: false },
  {
    what: "the browser's storage starts again",
    happens: (all: PlayedDatabases) => all.ends(),
    isCleared: false,
  },
  {
    what: "the site is cleared",
    happens: (all: PlayedDatabases) => all.clears(),
    isCleared: true,
  },
  {
    what: "a new page came right after a clear",
    happens(all: PlayedDatabases) {
      all.clears()
      all.sign = oldSign("made by a new page")
    },
    isCleared: true,
  },
])(
  "whoever is about to close a file hears of a clear and of nothing else, when $what",
  async ({ happens, isCleared }) => {
    const databases = new PlayedDatabases()
    const sign = await found(databases)
    happens(databases)
    expect(await sign.isCleared()).toBe(isCleared)
    expect(databases.unfinished).toBe(0)
  },
)

test("whoever is about to close a file waits for no sign that is late, and for no database that has ended and stays silent", async () => {
  const databases = new PlayedDatabases()
  databases.ready = NEVER
  const late = (await SiteSign.find(databases))!
  const book: SignBook = { read: gone, close: () => {} }
  const ended = new SiteSign(() => NEVER, { book, sign: oldSign("one") })
  for (const sign of [late, ended]) {
    const usual = sign.isKept().then(() => "the usual question")
    const first = await Promise.race([sign.isCleared(), usual])
    expect(first).toBe(false)
  }
})

test("a connection that is silent only while a page is left tells of a clear afterwards", async () => {
  let isLeft = true
  const read = async (): Promise<Sign> => (isLeft ? NEVER : oldSign("one"))
  const sign = new SiteSign(gone, { book: { read, close() {} }, sign: oldSign("one") }, MOST_MS)
  expect(await sign.isCleared()).toBe(false)
  isLeft = false
  // The disk Worker sleeps for longer than any question may take.
  await Bun.sleep(2 * MOST_MS)
  expect(await says(sign)).toEqual([true, true])
})

test("when a connection stays silent, nobody waits for another one as well", async () => {
  let opens = 0
  const book: SignBook = { read: () => NEVER, close: () => {} }
  const open = async (): Promise<SignBook> => {
    opens++
    return book
  }
  expect(await new SiteSign(open, { book, sign: oldSign("one") }, MOST_MS).isKept()).toBe(true)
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
